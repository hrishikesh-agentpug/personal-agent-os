import './test-env-guard.js';

/**
 * agy relogin truth (2026-10-06): witness transcripts through the REAL relogin
 * driver and the REAL `pa auth relogin` arm.
 *
 * agy keeps its sign-in in the OS keyring and authenticates from it silently at
 * every boot. A relogin child that is already signed in answers the relogin
 * prompt `ok` like any model call: it prints a normal reply (or the CLI's own
 * quota error) and exits, with no OAuth URL. The driver used to read that as a
 * dead child (`failed` plus a "produced no card" page). These tests replay the
 * recorded child transcripts (secrets, URLs, ids redacted) and pin the verdicts:
 * `already_logged_in` for a clean URL-less exit, `quota_exhausted` for the quota
 * error, and the unchanged path for every genuine challenge.
 *
 * Exit codes the fakes use: signed-in 0 (ASSUMED, not yet observed live), quota
 * 3 (bench-seeded, not from a live worker run) and 0, challenge timeout 1 (an agy
 * worker run) and 0, network error 0 (the hostile case: an error reported with a
 * clean exit).
 */

import { describe, it, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { readdirSync, readFileSync } from 'node:fs';
import { EventEmitter } from 'node:events';
import { PassThrough } from 'node:stream';
import { join } from 'node:path';
import { createTempPaHome, cleanup } from './helpers.js';
import { CLI_AUTH_PROFILES, resolveCliAuthProfile } from '../src/lib/auth/provider-registry.js';
import { loadProfiles, upsertProfile } from '../src/lib/auth/profiles.js';
import { authCommand } from '../src/commands/auth.js';
import { runRelogin } from '../src/lib/auth/relogin-driver.js';
import { evaluateAutoRelogin } from '../src/lib/auth/auto-relogin.js';
import { readRunState } from '../src/lib/auth/relogin-run-state.js';
import {
  clearRateLimitCache,
  clearWorkerCooldown,
  getWorkerCooldown,
  recordRateLimit,
} from '../src/rate-limits.js';
import { classifyGeminiError } from '../src/rate-limits-gemini.js';

const fn = runRelogin as unknown as (p: any, io: any, o?: any) => Promise<any>;

/* --------------------------------- fixtures -------------------------------- */

// relogin-debug 2026-10-05T10-06-52Z (pid 8480), iterations 1 and 2; the children's own agy
// boot logs (cli-20261005_153653 / _153733) record `Print mode: silent auth succeeded`.
const W_SIGNED_IN = ['Ready when you are.'];
// relogin-debug 2026-09-30T20-46-16Z (pid 21728), iteration 1.
const W_SIGNED_IN_TAIL = ['Ready when you are. What would you like to work on?'];
// relogin-debug 2026-09-30T16-26-14Z (pid 28436), iteration 1; error_id replaced.
const W_QUOTA = [
  'error: Individual quota reached. Please upgrade your subscription to increase your limits. Resets in 3h51m5s.',
  'AGY_ERROR: {"short_error":"RESOURCE_EXHAUSTED (code 429): Individual quota reached. Please upgrade your subscription to increase your limits. Resets in 3h51m5s.","status":"RESOURCE_EXHAUSTED","error_code":429,"code_kind":"http","retryable":true,"error_id":"00000000-0000-4000-8000-000000000000-1"}',
];
// relogin-debug 2026-09-30T10-13-05Z (pid 14316), iterations 3-4; URL replaced by a fixture URL.
const W_CHALLENGE_URL =
  'https://accounts.google.com/o/oauth2/auth?client_id=fixture.apps.googleusercontent.com&redirect_uri=https%3A%2F%2Fantigravity.google%2Foauth-callback&response_type=code';
const W_CHALLENGE = [
  'Authentication required. Please visit the URL to log in:',
  '  ' + W_CHALLENGE_URL,
  '',
  'Waiting for authentication (timeout 60s)...',
  'Or, paste the authorization code here and press Enter:',
];
const W_CHALLENGE_TIMEOUT = ['Error: authentication timed out.', 'error: authentication failed or timed out'];
// Same log, iteration 1: a rejected code.
const W_INVALID_GRANT = [
  'Error: authentication failed: token exchange failed: oauth2: "invalid_grant" "Bad Request"',
  'error: authentication failed or timed out',
];
// agy worker stderr, app.log 2026-09-25T06:40:16Z: agy's error channel on a non-auth failure.
const W_NETWORK_ERROR = [
  'There was a network issue connecting to the server, please try again.',
  'error: There was a network issue connecting to the server, please try again.',
];

function agySeed(overrides: Record<string, unknown> = {}): any {
  return { ...CLI_AUTH_PROFILES['agy'], ...overrides } as any;
}

/* ----------------------------- fake ReloginIO ----------------------------- */

interface FakeChild {
  pid: number;
  stdout: AsyncIterable<string>;
  stdinWrites: string[];
  writeStdin(text: string): void;
  wait(): Promise<{ code: number | null; signal: string | null }>;
  kill(): void;
  killed: boolean;
}

let childPid = 1000;

function makeFakeChild(opts: {
  lines: string[];
  exitCode?: number | null;
  exitOnWrite?: boolean; // resolve wait() after first writeStdin (stdin-answer flows)
  autoExit?: boolean; // resolve wait() once all lines emitted (device-flow happy path)
}): FakeChild {
  const stdinWrites: string[] = [];
  let killed = false;
  let waitResolve: ((v: { code: number | null; signal: string | null }) => void) | undefined;
  const waitP = new Promise<{ code: number | null; signal: string | null }>((res) => {
    waitResolve = res;
  });
  let emitted = 0;

  const child: FakeChild = {
    pid: ++childPid,
    stdinWrites,
    killed: false,
    stdout: (async function* () {
      for (const l of opts.lines) {
        yield l;
        emitted++;
      }
      if (opts.autoExit && waitResolve) {
        // flush loop, then report exit
        setImmediate(() => waitResolve?.({ code: opts.exitCode ?? 0, signal: null }));
      }
    })(),
    writeStdin(text: string) {
      stdinWrites.push(text);
      if (opts.exitOnWrite) {
        setImmediate(() => waitResolve?.({ code: opts.exitCode ?? 0, signal: null }));
      }
    },
    wait() {
      return waitP;
    },
    kill() {
      killed = true;
      waitResolve?.({ code: null, signal: 'SIGTERM' });
    },
  };
  Object.defineProperty(child, 'killed', { get: () => killed });
  return child;
}

interface FakeIo {
  spawnInteractive(argv: string[], opts?: any): FakeChild;
  mintRequest(input: any): Promise<any>;
  updateRequestAuthUrl(requestId: string, url: string, opts?: any): Promise<{ status: string; changed: boolean }>;
  waitRequest(requestId: string, timeoutSeconds?: number): Promise<any>;
  deliverAnswer(requestId: string, value: string): Promise<void>;
  closeRequest(requestId: string, mark: 'answered' | 'expired'): Promise<void>;
  readSecretAnswer(pointerPath: string): string;
  setEnvSecret(key: string, value: string): void;
  notifyAttention(title: string, body: string, opts?: any): Promise<any>;
  now(): number;
  publishRunLink?(provider: string, pid: number, url: string): Promise<void>;
  calls: {
    spawns: { argv: string[]; opts?: any; child: FakeChild; seq?: number }[];
    mints: any[];
    urlUpdates: { requestId: string; url: string; opts?: any; seq?: number }[];
    publishedLinks: { provider: string; pid: number; url: string }[];
    waits: { requestId: string; timeoutSeconds?: number; seq?: number }[];
    closes: { requestId: string; mark: string; seq?: number }[];
    envWrites: { key: string; value: string; seq?: number }[];
    notifies: { title: string; body: string; opts?: any; seq?: number }[];
  };
  /** script waitRequest replies by requestId — a value OR a promise of one */
  waitReplies: Record<string, any>;
  /** pointer → value read back by readSecretAnswer */
  secretValues: Record<string, string>;
  children: FakeChild[];
}

/**
 * Monotonic per-io call sequencer: every recorded call gets a `seq` stamped as a
 * NON-ENUMERABLE own property, so `assert.deepEqual` literals keep comparing
 * only the enumerable fields.
 */
function stampSeq<T extends object>(io: FakeIo, obj: T): T {
  const seq = ((io as any)._seq = ((io as any)._seq ?? 0) + 1);
  Object.defineProperty(obj, 'seq', {
    value: seq,
    enumerable: false,
    writable: true,
    configurable: true,
  });
  return obj;
}

function makeFakeIo(): FakeIo {
  const io: FakeIo = {
    calls: { spawns: [], mints: [], urlUpdates: [], publishedLinks: [], waits: [], closes: [], envWrites: [], notifies: [] },
    waitReplies: {},
    secretValues: {},
    children: [],
    spawnInteractive(argv: string[], opts?: any): FakeChild {
      const queue = ((io as any)._childQueue ??= []) as FakeChild[];
      const scripted = queue.shift() ?? ((io as any)._nextChild as FakeChild | undefined);
      (io as any)._nextChild = undefined;
      const child = scripted ?? makeFakeChild({ lines: [] });
      io.calls.spawns.push(stampSeq(io, { argv, opts, child }));
      io.children.push(child);
      return child;
    },
    async mintRequest(input: any) {
      io.calls.mints.push(stampSeq(io, input));
      return {
        requestId: `ir-fake${String(io.calls.mints.length).padStart(4, '0')}`,
        taskId: 'vi-task-fake',
        tenantId: 't-fake',
        expiresAt: new Date(Date.now() + 3600_000).toISOString(),
        conversationId: 'cv-fake',
      };
    },
    async updateRequestAuthUrl(requestId: string, url: string, opts?: any) {
      io.calls.urlUpdates.push(stampSeq(io, { requestId, url, opts }));
      return { status: 'answered', changed: false };
    },
    async publishRunLink(provider: string, pid: number, url: string) {
      io.calls.publishedLinks.push({ provider, pid, url });
    },
    async waitRequest(requestId: string, timeoutSeconds?: number) {
      io.calls.waits.push(stampSeq(io, { requestId, timeoutSeconds }));
      const scripted = io.waitReplies[requestId];
      if (scripted !== undefined) return scripted;
      // Unscripted default: 'timeout' on a SHORT ref'd timer — late enough that a
      // scripted child exit (setImmediate) always wins the driver's race, soon
      // enough that tests never hang.
      const ms = Math.min(Math.max(0, (timeoutSeconds ?? 300) * 1000), 15);
      return new Promise((resolve) => {
        setTimeout(() => resolve({ status: 'timeout' }), ms);
      });
    },
    async deliverAnswer() {},
    async closeRequest(requestId: string, mark: 'answered' | 'expired') {
      io.calls.closes.push(stampSeq(io, { requestId, mark }));
    },
    readSecretAnswer(pointerPath: string) {
      return io.secretValues[pointerPath] ?? '';
    },
    setEnvSecret(key: string, value: string) {
      io.calls.envWrites.push(stampSeq(io, { key, value }));
    },
    async notifyAttention(title: string, body: string, opts?: any) {
      io.calls.notifies.push(stampSeq(io, { title, body, opts }));
      return { ok: true };
    },
    now() {
      return Date.now();
    },
  };
  return io;
}

function scriptNextChild(io: FakeIo, child: FakeChild): void {
  ((io as any)._childQueue ??= []).push(child);
}

/** A driver-level child that prints `lines` then exits with `code`. */
function exitingChild(lines: string[], code: number | null): FakeChild {
  return makeFakeChild({ lines, exitCode: code, autoExit: true });
}

/* ------------------------- spawn-seam child (arm level) ------------------------- */

/** A spawn-seam child with REAL streams, so the real spawnInteractive's line
 *  iterators (and the debug tee on them) run unmodified. */
function fakeStreamChild(pid: number): any {
  const c: any = new EventEmitter();
  c.pid = pid;
  c.exitCode = null;
  c.signalCode = null;
  c.stdout = new PassThrough();
  c.stderr = new PassThrough();
  c.stdin = new PassThrough();
  c.kill = () => true;
  c.unref = () => {};
  return c;
}

/** A scripted agy child: on setImmediate after spawn it writes its lines,
 *  records the exit code, emits 'exit', then ends both streams. */
function scriptedAgyChild(pid: number, lines: string[], code: number): any {
  const c = fakeStreamChild(pid);
  setImmediate(() => {
    for (const l of lines) c.stdout.write(l + '\n');
    c.exitCode = code;
    c.emit('exit', code, null);
    c.stdout.end();
    c.stderr.end();
  });
  return c;
}

/* --------------------------------- harness --------------------------------- */

let dir: string;
let logs: string[];
let errs: string[];
let originalLog: typeof console.log;
let originalError: typeof console.error;
let originalHome: string | undefined;
let originalUserProfile: string | undefined;

beforeEach(async () => {
  dir = await createTempPaHome();
  originalHome = process.env.HOME;
  originalUserProfile = process.env.USERPROFILE;
  process.env.HOME = dir;
  process.env.USERPROFILE = dir;
  clearRateLimitCache();
  logs = [];
  errs = [];
  originalLog = console.log;
  originalError = console.error;
  console.log = (...a: unknown[]) => logs.push(a.map(String).join(' '));
  console.error = (...a: unknown[]) => errs.push(a.map(String).join(' '));
});

afterEach(async () => {
  console.log = originalLog;
  console.error = originalError;
  if (originalHome === undefined) delete process.env.HOME;
  else process.env.HOME = originalHome;
  if (originalUserProfile === undefined) delete process.env.USERPROFILE;
  else process.env.USERPROFILE = originalUserProfile;
  clearRateLimitCache();
  await cleanup(dir);
});

function outcomeLine(): any {
  const line = logs.find((l) => l.startsWith('{"ok"'));
  assert.ok(line, `no outcome JSON line printed:\n${logs.join('\n')}`);
  return JSON.parse(line as string);
}

function debugLogText(): string {
  const debugDir = join(dir, 'auth', 'relogin-debug');
  const files = readdirSync(debugDir).filter((f) => f.endsWith(`-${process.pid}.log`));
  assert.equal(files.length, 1, `exactly one debug log for this run: ${files.join(', ')}`);
  return readFileSync(join(debugDir, files[0]), 'utf8');
}

/* ------------------------------ arm-level E2E ------------------------------ */

describe('agy witness transcripts through the real relogin arm', () => {
  async function runArm(scripts: { lines: string[]; code: number }[]) {
    const spawns: { file: string; args: string[] }[] = [];
    const pages: { subject: string; body: string }[] = [];
    let mints = 0;
    let n = 0;
    const spawnFn = ((file: string, args: string[]) => {
      spawns.push({ file, args });
      if (file === 'agy') {
        const s = scripts.shift();
        if (s) return scriptedAgyChild(7000 + n++, s.lines, s.code);
      }
      return fakeStreamChild(7000 + n++);
    }) as any;
    const code = await authCommand(['relogin', '--provider', 'agy'], {
      spawnFn,
      notifyFn: (async (subject: string, body: string) => {
        pages.push({ subject, body });
        return {};
      }) as any,
      mintRequestFn: (async () => {
        mints++;
        return {
          requestId: 'ir-wit00001',
          taskId: 'vi-wit00001',
          tenantId: 't-wit00001',
          expiresAt: '',
          conversationId: 'vi-wit00001',
        };
      }) as any,
    });
    return { code, spawns, pages, mints: () => mints, outcome: outcomeLine() };
  }

  async function seedBenches() {
    await recordRateLimit('agy', 360, 'auth expired', 'auth-error');
    // ctrl is a CONTROL worker name here — a sibling of agy for testing.
    // Seeding it proves the agy run does NOT clear an arbitrary other worker's bench.
    await recordRateLimit('ctrl', 600, 'quota', 'quota-exhausted');
    clearRateLimitCache();
  }

  it('E1: a signed-in child (normal reply, exit 0) ends already_logged_in with no card and no page', async () => {
    await seedBenches();
    const r = await runArm([
      { lines: W_SIGNED_IN, code: 0 },
      { lines: W_SIGNED_IN, code: 0 },
    ]);
    assert.equal(r.code, 0);
    assert.deepEqual(r.outcome, { ok: true, status: 'already_logged_in', provider: 'agy', iterations: 1 });
    const agySpawns = r.spawns.filter((s) => s.file === 'agy');
    assert.equal(agySpawns.length, 1);
    assert.deepEqual(agySpawns[0].args, ['-p', 'ok']);
    assert.equal(r.mints(), 0);
    assert.equal(r.pages.length, 0);
    clearRateLimitCache();
    assert.equal(await getWorkerCooldown('agy'), null);
    assert.equal((await getWorkerCooldown('ctrl'))?.classification, 'quota-exhausted');
    const state = await readRunState();
    assert.equal(state.runs.at(-1)?.status, 'already_logged_in');
    const text = debugLogText();
    assert.match(text, /\[iter 1\] Ready when you are\.$/m);
    assert.match(text, /\[iter 1\] child exit: code 0 signal none$/m);
  });

  it('E2: a quota error in the child ends quota_exhausted (exit 0, no page), clearing only the auth bench', async () => {
    await seedBenches();
    const r = await runArm([
      { lines: W_QUOTA, code: 3 },
      { lines: W_QUOTA, code: 3 },
    ]);
    assert.equal(r.code, 0);
    assert.equal(r.outcome.ok, true);
    assert.equal(r.outcome.status, 'quota_exhausted');
    assert.ok(String(r.outcome.note).startsWith('error: Individual quota reached'), String(r.outcome.note));
    assert.ok(String(r.outcome.note).length <= 300);
    assert.equal(r.spawns.filter((s) => s.file === 'agy').length, 1);
    assert.equal(r.mints(), 0);
    assert.equal(r.pages.length, 0);
    clearRateLimitCache();
    assert.equal(await getWorkerCooldown('agy'), null);
    assert.equal((await getWorkerCooldown('ctrl'))?.classification, 'quota-exhausted');
  });

  it('E3: a silent child (no output) still fails and pages, naming the exit code', async () => {
    const r = await runArm([
      { lines: [], code: 0 },
      { lines: [], code: 0 },
    ]);
    assert.equal(r.code, 4);
    assert.equal(r.outcome.status, 'failed');
    assert.ok(String(r.outcome.error).includes('silent-death'), String(r.outcome.error));
    assert.ok(String(r.outcome.error).includes('last exit code 0'), String(r.outcome.error));
    assert.equal(r.spawns.filter((s) => s.file === 'agy').length, 2);
    assert.equal(r.pages.length, 1);
    assert.equal(r.pages[0].subject, 'agy sign-in produced no card');
  });
});

/* ------------------------------ driver verdicts ------------------------------ */

describe('agy relogin truth — driver verdicts', () => {
  it('DT1: a real challenge still reaches the card (regression guard)', async () => {
    // (a) challenge, paste answered, signed in afterwards: one card, one push, the code typed.
    const io = makeFakeIo();
    const c1 = makeFakeChild({
      lines: [...W_CHALLENGE, ...W_SIGNED_IN],
      exitCode: 0,
      exitOnWrite: true,
    });
    scriptNextChild(io, c1);
    io.waitReplies['ir-fake0001'] = { status: 'answered', kind: 'secret', pointer: 'ptr-w' };
    io.secretValues['ptr-w'] = 'fixture-code';
    const a = await fn(agySeed(), io, {});
    assert.equal(a.status, 'completed');
    assert.equal(io.calls.mints.length, 1);
    assert.equal(io.calls.notifies.length, 1);
    assert.deepEqual(c1.stdinWrites, ['fixture-code\n']);

    // (b) twin: the URL pattern no longer matches. Minting depends on the URL, and the
    // prompt/dead text still block any signed-in verdict.
    const io2 = makeFakeIo();
    scriptNextChild(io2, exitingChild([...W_CHALLENGE, ...W_CHALLENGE_TIMEOUT], 0));
    scriptNextChild(io2, exitingChild([...W_CHALLENGE, ...W_CHALLENGE_TIMEOUT], 0));
    const b = await fn(agySeed({ url_re: 'https://never\\.example/\\S+', redrive_max: 1 }), io2, {});
    assert.equal(b.status, 'failed');
    assert.equal(io2.calls.mints.length, 0);
    assert.notEqual(b.status, 'already_logged_in');
  });

  it('DT1h-a: challenge text with a URL that does not match url_re, exit 0, is NOT signed in', async () => {
    const io = makeFakeIo();
    const lines = ['Authentication required. Please visit the URL to log in:', '  https://example.invalid/oauth'];
    scriptNextChild(io, exitingChild(lines, 0));
    scriptNextChild(io, exitingChild(lines, 0));
    const r = await fn(agySeed(), io, {});
    assert.notEqual(r.status, 'already_logged_in');
    assert.equal(r.status, 'failed');
    assert.equal(io.calls.mints.length, 0);
  });

  it('DT1h-b: "not logged in" text alone, exit 0, is NOT signed in', async () => {
    const io = makeFakeIo();
    scriptNextChild(io, exitingChild(['not logged in and no controlling terminal'], 0));
    scriptNextChild(io, exitingChild(['not logged in and no controlling terminal'], 0));
    const r = await fn(agySeed(), io, {});
    assert.notEqual(r.status, 'already_logged_in');
    assert.equal(r.status, 'failed');
  });

  it('DT1h-c: a normal reply line, exit 0, is still already_logged_in (regression guard)', async () => {
    const io = makeFakeIo();
    scriptNextChild(io, exitingChild(['Ready when you are.'], 0));
    const r = await fn(agySeed(), io, {});
    assert.equal(r.status, 'already_logged_in');
  });

  it('DT2: a transient challenge inside the run, then a signed-in child, ends already_logged_in', async () => {
    const io = makeFakeIo();
    scriptNextChild(io, exitingChild([...W_CHALLENGE, ...W_CHALLENGE_TIMEOUT], 1));
    scriptNextChild(io, exitingChild(W_SIGNED_IN, 0));
    const out = await fn(agySeed(), io, {});
    assert.equal(out.status, 'already_logged_in');
    assert.equal(out.iterations, 2);
    assert.equal(io.calls.mints.length, 1);
    assert.deepEqual(io.calls.closes, [{ requestId: 'ir-fake0001', mark: 'expired' }]);
    assert.equal(io.calls.notifies.length, 1);
  });

  it('DT3: an answered card followed by a signed-in child reports completed', async () => {
    const io = makeFakeIo();
    scriptNextChild(
      io,
      makeFakeChild({ lines: [...W_CHALLENGE, ...W_INVALID_GRANT], exitCode: 1, exitOnWrite: true })
    );
    scriptNextChild(io, exitingChild(W_SIGNED_IN, 0));
    io.waitReplies['ir-fake0001'] = { status: 'answered', kind: 'secret', value: 'rejected-code' };
    const out = await fn(agySeed(), io, {});
    assert.equal(out.status, 'completed');
    assert.equal(out.iterations, 2);
    assert.equal(io.calls.spawns.length, 2);
    assert.equal(io.calls.mints.length, 1);
    assert.deepEqual(io.calls.closes, []);
  });

  it('DT4: a quota line is terminal whatever the exit code', async () => {
    for (const code of [3, 0]) {
      const io = makeFakeIo();
      scriptNextChild(io, exitingChild(W_QUOTA, code));
      const out = await fn(agySeed(), io, {});
      assert.equal(out.status, 'quota_exhausted', `exit ${code}`);
      assert.equal(out.ok, true);
      assert.equal(io.calls.spawns.length, 1);
      assert.equal(io.calls.mints.length, 0);
      assert.equal(io.calls.closes.length, 0);
      assert.match(String(out.note), /^error: Individual quota reached/);
    }
  });

  it('DT5: the verdict is opt-in and inert without dead_re', async () => {
    // (a) flag absent: the pre-wave verdict.
    const a = makeFakeIo();
    scriptNextChild(a, exitingChild(W_SIGNED_IN, 0));
    scriptNextChild(a, exitingChild(W_SIGNED_IN, 0));
    const outA = await fn(agySeed({ clean_exit_authed: undefined }), a, {});
    assert.equal(outA.status, 'failed');

    // (b) dead_re absent: the pre-existing clause reports completed; the flag changes nothing.
    const b = makeFakeIo();
    scriptNextChild(b, exitingChild(W_SIGNED_IN, 0));
    const outB = await fn(agySeed({ dead_re: undefined }), b, {});
    assert.equal(outB.status, 'completed');

    // (c) the shipped row.
    const c = makeFakeIo();
    scriptNextChild(c, exitingChild(W_SIGNED_IN_TAIL, 0));
    const outC = await fn(agySeed(), c, {});
    assert.equal(outC.status, 'already_logged_in');
  });

  it('DT6: a non-zero exit is never signed in', async () => {
    const a = makeFakeIo();
    scriptNextChild(a, exitingChild(W_SIGNED_IN, 1));
    scriptNextChild(a, exitingChild(W_SIGNED_IN, 1));
    const outA = await fn(agySeed(), a, {});
    assert.equal(outA.status, 'failed');
    assert.ok(String(outA.error).includes('last exit code 1'), String(outA.error));

    const b = makeFakeIo();
    scriptNextChild(b, exitingChild(W_SIGNED_IN, 0));
    const outB = await fn(agySeed(), b, {});
    assert.equal(outB.status, 'already_logged_in');
  });

  it('DT7: a silent child proves nothing', async () => {
    const a = makeFakeIo();
    scriptNextChild(a, exitingChild([], 0));
    scriptNextChild(a, exitingChild([], 0));
    const outA = await fn(agySeed(), a, {});
    assert.equal(outA.status, 'failed');

    const b = makeFakeIo();
    scriptNextChild(b, exitingChild(W_SIGNED_IN, 0));
    const outB = await fn(agySeed(), b, {});
    assert.equal(outB.status, 'already_logged_in');
  });

  it('DT8: dead text alone blocks the verdict', async () => {
    const a = makeFakeIo();
    scriptNextChild(a, exitingChild(W_CHALLENGE_TIMEOUT, 0));
    scriptNextChild(a, exitingChild(W_CHALLENGE_TIMEOUT, 0));
    const outA = await fn(agySeed(), a, {});
    assert.equal(outA.status, 'failed');
    assert.notEqual(outA.status, 'already_logged_in');

    const b = makeFakeIo();
    scriptNextChild(b, exitingChild(W_SIGNED_IN, 0));
    const outB = await fn(agySeed(), b, {});
    assert.equal(outB.status, 'already_logged_in');
  });

  it('DT9: the paste prompt alone blocks the verdict', async () => {
    const prompt = ['Or, paste the authorization code here and press Enter:'];
    const a = makeFakeIo();
    scriptNextChild(a, exitingChild(prompt, 0));
    scriptNextChild(a, exitingChild(prompt, 0));
    const outA = await fn(agySeed(), a, {});
    assert.equal(outA.status, 'failed');
    assert.equal(a.calls.mints.length, 0);

    const b = makeFakeIo();
    scriptNextChild(b, exitingChild(W_SIGNED_IN, 0));
    const outB = await fn(agySeed(), b, {});
    assert.equal(outB.status, 'already_logged_in');
  });

  it("DT18: agy's own error line blocks the verdict even on exit 0", async () => {
    const a = makeFakeIo();
    scriptNextChild(a, exitingChild(W_NETWORK_ERROR, 0));
    scriptNextChild(a, exitingChild(W_NETWORK_ERROR, 0));
    const outA = await fn(agySeed(), a, {});
    assert.equal(outA.status, 'failed');
    assert.notEqual(outA.status, 'already_logged_in');

    const b = makeFakeIo();
    scriptNextChild(b, exitingChild(W_SIGNED_IN, 0));
    const outB = await fn(agySeed(), b, {});
    assert.equal(outB.status, 'already_logged_in');
  });
});

/* -------------------------------- contracts -------------------------------- */

describe('agy relogin truth — contracts', () => {
  it('DT10: the agy registry row', () => {
    const row = CLI_AUTH_PROFILES['agy'] as unknown as Record<string, any>;
    assert.equal(row['cred_file'], undefined);
    assert.equal(row['clean_exit_authed'], true);
    assert.equal(row['quota_re'], 'Individual quota reached');
    assert.equal(
      row['dead_re'],
      'authentication (?:timed out|failed or timed out)|Print mode: auth timed out|^[Ee]rror: |^AGY_ERROR:'
    );
    const dead = new RegExp(row['dead_re']);
    assert.ok(dead.test(W_NETWORK_ERROR[1]));
    assert.ok(dead.test(W_QUOTA[1]));
    assert.ok(dead.test(W_CHALLENGE_TIMEOUT[0]));
    assert.ok(!dead.test(W_SIGNED_IN[0]));
    assert.deepEqual(row['argv'], ['agy', '-p', 'ok']);
    assert.ok(new RegExp(row['quota_re']).test(W_QUOTA[0]));
    // The quota phrase exists twice by design (registry quota_re and Rule -1): one witness line pins both.
    assert.equal(classifyGeminiError(W_QUOTA.join('\n'))?.classification, 'quota-exhausted');
  });

  it('DT11: a learned row inherits the seed fields and overrides them field by field', () => {
    upsertProfile('agy', {
      shape: 'S3',
      command: 'agy -p ok',
      driver: 'stdin-answer',
      learned_at: new Date().toISOString(),
    } as any);
    const inherited = resolveCliAuthProfile('agy') as unknown as Record<string, unknown>;
    assert.equal(inherited['clean_exit_authed'], true);
    assert.equal(inherited['quota_re'], 'Individual quota reached');

    upsertProfile('agy', {
      shape: 'S3',
      command: 'agy -p ok',
      driver: 'stdin-answer',
      learned_at: new Date().toISOString(),
      clean_exit_authed: false,
      quota_re: 'X',
    } as any);
    const overridden = resolveCliAuthProfile('agy') as unknown as Record<string, unknown>;
    assert.equal(overridden['clean_exit_authed'], false);
    assert.equal(overridden['quota_re'], 'X');
  });

  it('DT12: pa auth learn records --quota-re and --clean-exit-authed', async () => {
    const code = await authCommand(
      [
        'learn',
        '--provider',
        'custom-wit',
        '--shape',
        'S3',
        '--command',
        'c',
        '--driver',
        'stdin-answer',
        '--dead-re',
        'dead',
        '--clean-exit-authed',
        '--quota-re',
        'Individual quota reached',
      ],
      {}
    );
    assert.equal(code, 0);
    const row = loadProfiles()['custom-wit'] as unknown as Record<string, unknown>;
    assert.equal(row['clean_exit_authed'], true);
    assert.equal(row['quota_re'], 'Individual quota reached');
  });

  it('DT13: clearWorkerCooldown can be restricted to one classification', async () => {
    await recordRateLimit('agy', 360, 'auth expired', 'auth-error');
    await recordRateLimit('ctrl', 600, 'quota', 'quota-exhausted');
    clearRateLimitCache();
    const clear = clearWorkerCooldown as unknown as (w: string, o?: unknown) => Promise<boolean>;
    assert.equal(await clear('ctrl', { onlyClassification: 'auth-error' }), false);
    assert.equal((await getWorkerCooldown('ctrl'))?.classification, 'quota-exhausted');
    assert.equal(await clear('agy', { onlyClassification: 'auth-error' }), true);
    assert.equal(await getWorkerCooldown('agy'), null);
    assert.equal(await clear('ctrl'), true); // legacy semantics unchanged
    assert.equal(await getWorkerCooldown('ctrl'), null);
  });

  it('DT14: quota_exhausted and already_logged_in do not count toward the unanswered-24h cap', () => {
    const now = Date.now();
    const hourAgo = new Date(now - 3600_000).toISOString();
    for (const status of ['quota_exhausted', 'already_logged_in']) {
      const ctx = {
        env: {},
        now,
        hour: 12,
        state: {
          active: {},
          runs: [
            { provider: 'agy', pid: 1, source: 'auto', started_at: hourAgo, status },
            { provider: 'agy', pid: 2, source: 'auto', started_at: hourAgo, status },
          ],
        },
        pending: [],
        credFresh: false,
        profileOk: true,
        provider: 'agy',
        autoEligible: true,
      } as any;
      assert.deepEqual(evaluateAutoRelogin('agy', ctx), { spawned: true }, status);
    }
  });

  it('DT15: a --wait joiner reports a quota_exhausted run as ok', async () => {
    const nowIso = new Date().toISOString();
    const code = await authCommand(['relogin', '--provider', 'agy', '--wait'], {
      acquireRunFn: (async () => ({ ok: false, reason: 'busy', holder: { pid: 4242, started_at: nowIso } })) as any,
      readRunStateFn: async () => ({
        active: {},
        runs: [{ provider: 'agy', pid: 4242, source: 'auto', started_at: nowIso, status: 'quota_exhausted' }],
      }),
      isAlive: () => false,
    } as any);
    assert.equal(code, 0);
    const printed = outcomeLine();
    assert.equal(printed.ok, true);
    assert.equal(printed.status, 'quota_exhausted');
    assert.equal(printed.joined, true);
  });

  it('DT16: the arm maps quota_exhausted to exit 0, no page, and clears the profile benches', async () => {
    const cleared: string[] = [];
    const pages: string[] = [];
    const code = await authCommand(['relogin', '--provider', 'agy'], {
      acquireRunFn: (async () => ({ ok: true })) as any,
      finishRunFn: async () => {},
      clearCooldownFn: (async (w: string) => {
        cleared.push(w);
        return {};
      }) as any,
      notifyFn: (async (subject: string) => {
        pages.push(subject);
        return {};
      }) as any,
      runReloginFn: (async () => ({ status: 'quota_exhausted' })) as any,
    });
    assert.equal(code, 0);
    assert.equal(pages.length, 0);
    assert.deepEqual([...cleared].sort(), ['agy']);
  });

  it('DT17: the debug log records the child exit code', async () => {
    const children: any[] = [];
    const spawnFn = (() => {
      const c = fakeStreamChild(8000 + children.length);
      children.push(c);
      return c;
    }) as any;
    const code = await authCommand(['relogin', '--provider', 'agy'], {
      acquireRunFn: (async () => ({ ok: true })) as any,
      finishRunFn: async () => {},
      clearCooldownFn: async () => ({}),
      spawnFn,
      runReloginFn: (async (_profile: unknown, io: any) => {
        const child = io.spawnInteractive(['agy', '-p', 'ok'], { mergeStderr: true });
        children[0].exitCode = 0;
        children[0].emit('exit', 0, null);
        children[0].stdout.end();
        children[0].stderr.end();
        await child.wait();
        return { status: 'already_logged_in' };
      }) as any,
    });
    assert.equal(code, 0);
    assert.match(debugLogText(), /\[iter 1\] child exit: code 0 signal none$/m);
  });
});
