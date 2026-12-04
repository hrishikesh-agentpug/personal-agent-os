/**
 * `pa auth relogin` tests (auth-broker Phase B, 2026-09-23 spec WP-2) —
 * provider-registry completeness/precedence, and the relogin driver flows
 * over a fake `ReloginIO` (no real spawns, no real ledger).
 *
 * SEAM (pinned via orchestrator, 2026-09-23 — wp2a): the driver module is
 * `pa/src/lib/auth/relogin-driver.ts` (WP-2b, lands after this file) and must
 * export `runRelogin(profile, io, opts)` where `io` is:
 *
 *   spawnInteractive(argv, opts?) -> ReloginChild
 *     ReloginChild: { pid?, stdout: AsyncIterable<string> (line-buffered,
 *     ANSI intact — driver strips), writeStdin(text), wait() -> {code,signal},
 *     kill() }
 *   mintRequest(input) -> { requestId, taskId, tenantId, expiresAt }
 *   waitRequest(requestId, timeoutSeconds) ->
 *     { status:'answered'|'expired'|'timeout', kind?, value?, approved?, pointer? }
 *   deliverAnswer(requestId, value)
 *   closeRequest(requestId, 'answered'|'expired')
 *   readSecretAnswer(pointerPath) -> string
 *   setEnvSecret(key, value)
 *   notifyAttention(title, body, opts?) -> Promise
 *   now() -> number (ms)
 *
 * and returns an outcome `{ ok, status, provider, error? }` where status ∈
 * 'completed'|'already_logged_in'|'local_only'|'failed'|'timeout'|'expired'.
 * The driver is loaded by COMPUTED specifier so this file compiles before the
 * module exists; driver-flow tests fail loudly with 'not landed' until WP-2b
 * ships it — that is the expected pre-landing state, not a defect here.
 */

import { describe, it, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { EventEmitter } from 'node:events';
import { PassThrough } from 'node:stream';
import { join } from 'node:path';
import { stringify as yamlStringify } from 'yaml';
import Database from 'better-sqlite3';
import { createTempPaHome, cleanup } from './helpers.js';
import {
  CLI_AUTH_PROFILES,
  resolveCliAuthProfile,
  type CliAuthProfile,
} from '../src/lib/auth/provider-registry.js';
import { upsertProfile } from '../src/lib/auth/profiles.js';
import { authCommand } from '../src/commands/auth.js';
import { waitRequest, closeRequest, type BrokerDeps } from '../src/lib/auth/broker-api.js';
import { evaluateAutoRelogin } from '../src/lib/auth/auto-relogin.js';
import { readRow, writeRow, type AuthRequestRow } from '../src/lib/auth/store.js';

const DRIVER_SPEC = '../src/lib/auth/relogin-driver.js';

let runRelogin: any = undefined;
let driverLoadError: string | undefined;
let driverLoadTried = false;

async function requireDriver(): Promise<any> {
  if (!driverLoadTried) {
    driverLoadTried = true;
    try {
      const mod: any = await import(DRIVER_SPEC);
      runRelogin = mod.runRelogin;
    } catch (err) {
      driverLoadError = err instanceof Error ? err.message : String(err);
    }
  }
  assert.ok(
    runRelogin,
    `relogin-driver.ts not landed or missing runRelogin export (WP-2b): ${driverLoadError ?? 'no runRelogin export'}`
  );
  return runRelogin;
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
  /** 2026-09-28 evergreen card: recorded rotations of the run's ONE card. */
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
 * Monotonic per-io call sequencer (2026-09-28 spec §7 T-A): every recorded
 * call gets a `seq` stamped as a NON-ENUMERABLE own property — new tests
 * assert cross-call ordering (F4's close-before-mint) while existing
 * `assert.deepEqual` literals keep comparing only enumerable fields, so
 * tests 1–14 stay byte-untouched.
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
      const scripted = queue.shift() ?? (io as any)._nextChild as FakeChild | undefined;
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
    /**
     * Evergreen sign-in card (2026-09-28 spec). `changed: false` is a REAL
     * return of `updateRequestAuthUrl` — the card is already resolved — and
     * the driver's documented response to it is to fall back to a fresh
     * mint. That is exactly the arm this file's 23 pinned tests describe,
     * so they stay green and stay meaningful. The rotation arm
     * (`changed: true` ⇒ the SAME request id is re-driven with a new link,
     * no second mint, no close) is pinned in `auth-link-refresh.test.ts`,
     * which also drives the real `broker-api` writer.
     */
    async updateRequestAuthUrl(requestId: string, url: string, opts?: any) {
      io.calls.urlUpdates.push(stampSeq(io, { requestId, url, opts }));
      return { status: 'answered', changed: false };
    },
    async publishRunLink(provider: string, pid: number, url: string) {
      io.calls.publishedLinks.push({ provider, pid, url });
    },
    async waitRequest(requestId: string, timeoutSeconds?: number) {
      io.calls.waits.push(stampSeq(io, { requestId, timeoutSeconds }));
      // Scripted replies win and may be a promise (T-A6 answers AFTER the
      // child dies). The default is no longer an instant 'timeout' — an
      // unresolved wait must lose Promise.race to a child exit so re-drive
      // iterations can fire (2026-09-28 wave); it resolves 'timeout' only
      // after the scripted window elapses, unref'd so it never holds the
      // test process open.
      const scripted = io.waitReplies[requestId];
      if (scripted !== undefined) return scripted;
      // Unscripted default: 'timeout' on a SHORT ref'd timer — late enough
      // that a scripted child exit (setImmediate ≈ 1 ms) always wins the
      // driver's Promise.race, soon enough that tests never hang, and ref'd
      // so the pending wait keeps the event loop alive while the driver
      // awaits it (a bare promise gives the loop nothing to hold).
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

/* --------------------------------- tests --------------------------------- */

let dir: string;
let logs: string[];
let errs: string[];
let originalLog: typeof console.log;
let originalError: typeof console.error;

describe('provider-registry', () => {
  beforeEach(async () => {
    dir = await createTempPaHome();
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
    await cleanup(dir);
  });

  it('1. registry contains exactly the verified six providers with the right drivers', () => {
    assert.deepEqual(
      Object.keys(CLI_AUTH_PROFILES).sort(),
       ['agy', 'claude', 'codex', 'devin', 'zclaude']
     );
    assert.equal(CLI_AUTH_PROFILES['agy'].driver, 'stdin-answer'); // flipped 2026-09-28 — hosted oauth-callback specimen
    // 2026-09-28 agy row pins (spec §2b). 2026-10-06: agy keeps its sign-in in the OS
    // keyring, so the dead ~/.gemini/oauth_creds.json probe is gone from the row.
    assert.equal(CLI_AUTH_PROFILES['agy'].cred_file, undefined);
    assert.equal(CLI_AUTH_PROFILES['agy'].redrive_max, 8);
    assert.equal(CLI_AUTH_PROFILES['agy'].stderr_capture, true);
    // 2026-09-29 E2E: agy's paste prompt reads the console input buffer, not
    // the stdin pipe — pipe writes are silently ignored.
    assert.equal(CLI_AUTH_PROFILES['agy'].input_channel, 'console');
    assert.equal(CLI_AUTH_PROFILES['agy'].widget_expires_seconds, 900);
    assert.deepEqual(CLI_AUTH_PROFILES['agy'].clears_cooldown_for, ['agy']);
    assert.equal(CLI_AUTH_PROFILES['claude'].driver, 'stdin-answer');
    assert.equal(CLI_AUTH_PROFILES['codex'].driver, 'device-flow');
    assert.equal(CLI_AUTH_PROFILES['devin'].driver, 'stdin-answer');
    assert.equal(CLI_AUTH_PROFILES['zclaude'].driver, 'token-env');
    assert.equal(CLI_AUTH_PROFILES['zclaude'].env_var, 'ZHIPU_API_KEY');
    for (const p of ['claude', 'codex', 'devin']) {
      assert.ok(
        Array.isArray(CLI_AUTH_PROFILES[p].argv) && (CLI_AUTH_PROFILES[p].argv as string[]).length > 0,
        `${p} must carry a login argv`
      );
    }
    assert.equal(CLI_AUTH_PROFILES['kgclaude'], undefined);
    assert.equal(CLI_AUTH_PROFILES['opencode'], undefined);
    // verified argv pins (spec table)
    assert.deepEqual(CLI_AUTH_PROFILES['claude'].argv, ['claude', 'auth', 'login']);
    assert.deepEqual(CLI_AUTH_PROFILES['codex'].argv, ['codex', 'login', '--device-auth']);
    assert.deepEqual(CLI_AUTH_PROFILES['devin'].argv, ['devin', 'auth', 'login', '--force-manual-token-flow']);
  });

  it('2. a learned row in auth-profiles.yaml wins over the seed', () => {
    upsertProfile('claude', {
      shape: 'S4',
      command: 'echo hi',
      driver: 'token-env',
      env_var: 'CUSTOM_KEY',
      learned_at: new Date().toISOString(),
    });
    const resolved = resolveCliAuthProfile('claude');
    assert.equal(resolved?.driver, 'token-env');
    assert.equal(resolved?.env_var, 'CUSTOM_KEY');
    // unknown provider resolves nothing
    assert.equal(resolveCliAuthProfile('does-not-exist'), undefined);
    // untouched seed still resolves
    assert.equal(resolveCliAuthProfile('codex')?.driver, 'device-flow');
  });
});

describe('relogin driver flows (WP-2b seam — fail with "not landed" until it ships)', () => {
  beforeEach(async () => {
    dir = await createTempPaHome();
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
    await cleanup(dir);
  });

  it('3. device-flow happy path: codex transcript → S2 mint with code+url, closeRequest(answered), completed', async () => {
    const fn = await requireDriver();
    const io = makeFakeIo();
    const profile = CLI_AUTH_PROFILES['codex'];
    const child = makeFakeChild({
      lines: [
        'Codex device authorization',
        'Open this URL in your browser:',
        'https://auth.openai.com/codex/device',
        'And enter the code: TOHS-6LVK1',
      ],
      autoExit: true,
      exitCode: 0,
    });
    scriptNextChild(io, child);

    const outcome = await fn(profile, io, {});
    assert.equal(outcome.status, 'completed');
    assert.equal(outcome.ok, true);
    assert.equal(io.calls.mints.length, 1);
    assert.equal(io.calls.mints[0].shape, 'S2');
    assert.equal(io.calls.mints[0].userCode, 'TOHS-6LVK1');
    const mintedUrl = io.calls.mints[0].url ?? io.calls.mints[0].auth_url;
    assert.equal(mintedUrl, 'https://auth.openai.com/codex/device');
    assert.equal(io.calls.waits.length, 0, 'display-only widget — no broker wait poll');
    assert.deepEqual(io.calls.closes, [{ requestId: 'ir-fake0001', mark: 'answered' }]);
  });

  it('4. stdin-answer happy path: OSC-8 claude URL → S3 mint, secret typed to stdin, never in logs/result', async () => {
    const fn = await requireDriver();
    const io = makeFakeIo();
    const profile = CLI_AUTH_PROFILES['claude'];
    const SECRET = 'test-scrubbed-value';
    const child = makeFakeChild({
      lines: [
        '\x1b]8;;https://claude.com/cai/oauth/authorize?code_challenge=x&redirect_uri=https%3A%2F%2Fplatform.claude.com%2Foauth%2Fcode%2Fcallback\x07https://claude.com/cai/oauth/authorize?code_challenge=x&redirect_uri=https%3A%2F%2Fplatform.claude.com%2Foauth%2Fcode%2Fcallback\x1b]8;;\x07',
        'Paste code here if prompted >',
      ],
      exitOnWrite: true,
      exitCode: 0,
    });
    scriptNextChild(io, child);
    // the first minted request id is deterministic ('ir-fake0001')
    io.waitReplies['ir-fake0001'] = { status: 'answered', kind: 'secret', pointer: 'ptr-1' };
    io.secretValues['ptr-1'] = SECRET;

    const outcome = await fn(profile, io, {});
    assert.equal(outcome.status, 'completed');
    assert.equal(io.calls.mints.length, 1);
    assert.equal(io.calls.mints[0].shape, 'S3');
    // {url} interpolated in the prompt the operator sees
    assert.match(io.calls.mints[0].prompt ?? '', /claude\.com\/cai\/oauth\/authorize/);
    assert.ok(!io.calls.mints[0].prompt.includes('\x1b'), 'ANSI escapes must be stripped before interpolation');
    // answer delivered via waitRequest pointer → readSecretAnswer → child stdin
    assert.equal(io.calls.waits.length, 1);
    assert.equal(io.calls.waits[0].requestId, 'ir-fake0001');
    assert.equal(child.stdinWrites.length, 1);
    assert.equal(child.stdinWrites[0], SECRET + '\n');
    // C7: the secret value must never appear in any logged line or the result JSON
    const allOut = logs.join('\n') + errs.join('\n') + JSON.stringify(outcome);
    assert.ok(!allOut.includes(SECRET), 'secret value leaked into logs/result');
  });

  it('5. status_probe short-circuit: probe ok → already_logged_in, zero spawn/mint calls', async () => {
    const fn = await requireDriver();
    const io = makeFakeIo();
    const profile = CLI_AUTH_PROFILES['claude'];
    // probe argv: claude auth status → stdout contains loggedIn true JSON
    const probe = makeFakeChild({ lines: ['{"loggedIn":true,"email":"x@y.z"}'], autoExit: true, exitCode: 0 });
    scriptNextChild(io, probe);
    const outcome = await fn(profile, io, {});
    assert.equal(outcome.status, 'already_logged_in');
    assert.equal(outcome.ok, true);
    assert.equal(io.calls.mints.length, 0);
    // the probe spawn itself is allowed; the LOGIN argv must never run
    const loginSpawns = io.calls.spawns.filter((s) => s.argv.includes('login'));
    assert.equal(loginSpawns.length, 0, 'login command must not run when already logged in');
  });

  it('6. local-only: no widget, no spawn, notifyAttention fired, local_only outcome (exit-3 class)', async () => {
    const fn = await requireDriver();
    const io = makeFakeIo();
    const localOnlyProf: CliAuthProfile = { provider: 'local-test', driver: 'local-only', shape: 'S4' };
    const outcome = await fn(localOnlyProf, io, {});
    assert.equal(outcome.status, 'local_only');
    assert.equal(outcome.ok, false);
    assert.equal(io.calls.mints.length, 0);
    assert.equal(io.calls.spawns.length, 0);
    assert.ok(io.calls.notifies.length >= 1, 'local-only must page the operator');
    // 2026-09-28: no completable widget exists on the local-only path, so the
    // attention call must pass pwaCard:false — a born-done card in the app
    // inbox is junk (the webpush/telegram legs still carry the notice).
    assert.equal(
      io.calls.notifies[0].opts?.pwaCard,
      false,
      'local-only attention call must suppress the born-done pwaCard leg'
    );
  });

  it('7. child exit nonzero → closeRequest(expired), failed outcome (exit-4 class)', async () => {
    const fn = await requireDriver();
    const io = makeFakeIo();
    const child = makeFakeChild({
      lines: ['https://auth.openai.com/codex/device', 'TOHS-6LVK1'],
      autoExit: true,
      exitCode: 1,
    });
    scriptNextChild(io, child);
    const outcome = await fn(CLI_AUTH_PROFILES['codex'], io, {});
    assert.equal(outcome.ok, false);
    assert.ok(['failed', 'expired'].includes(outcome.status), `expected failed/expired, got ${outcome.status}`);
    assert.deepEqual(io.calls.closes, [{ requestId: 'ir-fake0001', mark: 'expired' }]);
  });

  it('8. wait timeout → child killed, closeRequest(expired), exit-4-class outcome', async () => {
    const fn = await requireDriver();
    const io = makeFakeIo();
    const profile = CLI_AUTH_PROFILES['claude'];
    const child = makeFakeChild({
      lines: [
        'https://claude.com/cai/oauth/authorize?x=1',
        'Paste code here if prompted >',
      ],
      // never exits on its own — the driver's watchdog/wait must kill it
    });
    scriptNextChild(io, child);
    // waitRequest default reply is {status:'timeout'}
    const outcome = await fn(profile, io, { timeoutSeconds: 0.01 });
    assert.equal(outcome.ok, false);
    assert.ok(['timeout', 'expired', 'failed'].includes(outcome.status), `got ${outcome.status}`);
    assert.equal(child.killed, true, 'a timed-out login child must be killed, never left running');
    assert.equal(io.calls.closes[0]?.mark, 'expired');
  });

  it('9. unknown provider → resolveCliAuthProfile returns undefined (arm maps to exit 3)', () => {
    assert.equal(resolveCliAuthProfile('nonexistent-provider'), undefined);
    assert.equal(resolveCliAuthProfile('kgclaude'), undefined);
  });

  it('10. token-env happy path: S4 minted, pointer read, setEnvSecret invoked, no spawn', async () => {
    const fn = await requireDriver();
    const io = makeFakeIo();
    io.waitReplies['ir-fake0001'] = { status: 'answered', kind: 'secret', pointer: 'ptr-z' };
    io.secretValues['ptr-z'] = 'zhipu-key-CANARY-9x';
    const outcome = await fn(CLI_AUTH_PROFILES['zclaude'], io, {});
    assert.equal(outcome.status, 'completed');
    assert.equal(io.calls.mints.length, 1);
    assert.equal(io.calls.mints[0].shape, 'S4');
    assert.ok(!('freshConversation' in io.calls.mints[0]), 'token-env mint must not force a fresh conversation (AI-386)');
    assert.ok(!('conversationId' in io.calls.mints[0]), 'token-env mint must not pin a conversation (AI-386)');
    assert.equal(io.calls.spawns.length, 0, 'token-env spawns no child');
    assert.deepEqual(io.calls.envWrites, [{ key: 'ZHIPU_API_KEY', value: 'zhipu-key-CANARY-9x' }]);
    assert.ok(!JSON.stringify(outcome).includes('zhipu-key-CANARY-9x'), 'key value leaked into result');
  });

  it('11. OSC-8/ANSI strip: verified claude URL line decodes to a clean authorize URL', async () => {
    const fn = await requireDriver();
    const io = makeFakeIo();
    const raw =
      '\x1b]8;;https://claude.com/cai/oauth/authorize?code_challenge=abc&redirect_uri=https%3A%2F%2Fplatform.claude.com%2Foauth%2Fcode%2Fcallback\x07' +
      'https://claude.com/cai/oauth/authorize?code_challenge=abc&redirect_uri=https%3A%2F%2Fplatform.claude.com%2Foauth%2Fcode%2Fcallback' +
      '\x1b]8;;\x07';
    const child = makeFakeChild({ lines: [raw, 'Paste code here if prompted >'], autoExit: true, exitCode: 0 });
    scriptNextChild(io, child);
    io.waitReplies['ir-fake0001'] = { status: 'answered', kind: 'secret', pointer: 'p' };
    io.secretValues['p'] = 'x';
    const outcome = await fn(CLI_AUTH_PROFILES['claude'], io, {});
    assert.equal(outcome.status, 'completed');
    const prompt = io.calls.mints[0]?.prompt ?? '';
    assert.match(prompt, /https:\/\/claude\.com\/cai\/oauth\/authorize\?code_challenge=abc/);
    assert.ok(!prompt.includes('\x1b'), 'ANSI escapes must be stripped before interpolation');
    assert.ok(!prompt.includes(']8;;'), 'OSC-8 framing must be stripped, not left in the URL');
  });

  it('12. probe→login respawn: probe exit must not mask the login child — the secret still reaches ITS stdin', async () => {
    // Production refinement path (verifier pin): a real `auth status` probe
    // prints "not logged in" and EXITS — the driver must respawn argv and
    // carry the flow on the second child. Pre-fix the shared exitBox kept the
    // probe's exit-0, the write guard saw a "dead" child, the secret was
    // never typed, and the run reported completed while abandoning the login.
    const fn = await requireDriver();
    const io = makeFakeIo();
    const profile = CLI_AUTH_PROFILES['claude'];
    const probe = makeFakeChild({ lines: ['{"loggedIn":false}'], autoExit: true, exitCode: 0 });
    const login = makeFakeChild({
      lines: ['https://claude.com/cai/oauth/authorize?x=1'],
      exitOnWrite: true,
      exitCode: 0,
    });
    scriptNextChild(io, probe);
    scriptNextChild(io, login);
    const SECRET = 'test-scrubbed-value';
    io.waitReplies['ir-fake0001'] = { status: 'answered', kind: 'secret', pointer: 'ptr-r' };
    io.secretValues['ptr-r'] = SECRET;

    const outcome = await fn(profile, io, {});
    assert.equal(outcome.status, 'completed');
    assert.equal(io.calls.spawns.length, 2, 'probe then login argv must both spawn');
    assert.deepEqual(io.calls.spawns[0].argv, ['claude', 'auth', 'status']);
    assert.deepEqual(io.calls.spawns[1].argv, ['claude', 'auth', 'login']);
    assert.equal(probe.stdinWrites.length, 0);
    assert.equal(login.stdinWrites.length, 1, 'the answer must reach the LOGIN child');
    assert.equal(login.stdinWrites[0], SECRET + '\n');
    const allOut = logs.join('\n') + errs.join('\n') + JSON.stringify(outcome);
    assert.ok(!allOut.includes(SECRET), 'secret value leaked into logs/result');
  });

  it('13. prompt_re is warn-only: a child that never prints the prompt line still gets minted + answered', async () => {
    // The real `Paste code here if prompted >` prompt has NO trailing newline
    // (the child waits on stdin), so it never completes a buffered line —
    // gating the mint on promptSeen hangs to the watchdog (verifier finding).
    const fn = await requireDriver();
    const io = makeFakeIo();
    const SECRET = 'test-scrubbed-value';
    let releaseOnWrite: (() => void) | undefined;
    const writeGate = new Promise<void>((res) => {
      releaseOnWrite = res;
    });
    const stdinWrites: string[] = [];
    let waitResolve: ((v: { code: number | null; signal: string | null }) => void) | undefined;
    const waitP = new Promise<{ code: number | null; signal: string | null }>((res) => {
      waitResolve = res;
    });
    const child: FakeChild = {
      pid: ++childPid,
      stdinWrites,
      killed: false,
      // emits the URL line, then holds the stream OPEN (never EOF, no more
      // lines) until the stdin write arrives — the production shape
      stdout: (async function* () {
        yield 'https://claude.com/cai/oauth/authorize?x=1';
        await writeGate;
      })(),
      writeStdin(text: string) {
        stdinWrites.push(text);
        releaseOnWrite?.();
        setImmediate(() => waitResolve?.({ code: 0, signal: null }));
      },
      wait() {
        return waitP;
      },
      kill() {
        waitResolve?.({ code: null, signal: 'SIGTERM' });
      },
    };
    scriptNextChild(io, child);
    io.waitReplies['ir-fake0001'] = { status: 'answered', kind: 'secret', pointer: 'ptr-np' };
    io.secretValues['ptr-np'] = SECRET;

    const outcome = await fn(CLI_AUTH_PROFILES['claude'], io, {});
    assert.equal(outcome.status, 'completed', 'mint+answer must not wait on prompt_re matching');
    assert.equal(io.calls.mints.length, 1);
    assert.equal(stdinWrites[0], SECRET + '\n');
    assert.ok(
      errs.some((l) => l.includes('prompt pattern never matched')),
      'warn-only line must fire when prompt_re never matched'
    );
  });

  it('14. device-flow: a post-login "Logged in" banner is NOT the probe — completed, closeRequest(answered)', async () => {
    // `codex login --device-auth` prints its own success line AFTER the device
    // URL+code. Evaluating ok_re on that line reports already_logged_in and
    // closes the widget `expired` (verifier finding) — the probe verdict only
    // counts before the first login capture.
    const fn = await requireDriver();
    const io = makeFakeIo();
    const child = makeFakeChild({
      lines: [
        'Codex device authorization',
        'https://auth.openai.com/codex/device',
        'And enter the code: TOHS-6LVK1',
        'Logged in using ChatGPT',
      ],
      autoExit: true,
      exitCode: 0,
    });
    scriptNextChild(io, child);
    const outcome = await fn(CLI_AUTH_PROFILES['codex'], io, {});
    assert.equal(outcome.status, 'completed');
    assert.deepEqual(io.calls.closes, [{ requestId: 'ir-fake0001', mark: 'answered' }]);
  });

  /* ------------------- T-A: agy phone-reauth wave (2026-09-28 spec §7) ------------------- */

  const AGY_URL =
    'https://accounts.google.com/o/oauth2/auth?client_id=abc&redirect_uri=https%3A%2F%2Fantigravity.google%2Foauth-callback';
  const AGY_PROMPT_LINE = 'Or, paste the authorization code here and press Enter';

  /** agy seed minus cred_file — driver tests never read the real
   *  ~/.gemini/oauth_creds.json. Optional overrides for the test under hand. */
  function agyProfile(overrides: Record<string, unknown> = {}): any {
    return { ...CLI_AUTH_PROFILES['agy'], cred_file: undefined, ...overrides };
  }

  it('15. T-A1 fresh creds → already_logged_in with ZERO spawns/mints; stale and --force both spawn', async () => {
    const fn = await requireDriver();
    const credsPath = join(dir, 'oauth_creds.json');
    writeFileSync(credsPath, JSON.stringify({ expiry_date: Date.now() + 600_000 }), 'utf8');
    const profile = agyProfile({ cred_file: { path: credsPath, expiry_field: 'expiry_date' }, redrive_max: 0 });

    const io = makeFakeIo();
    const outcome = await fn(profile, io, {});
    assert.equal(outcome.status, 'already_logged_in');
    assert.equal(outcome.ok, true);
    assert.equal(io.calls.spawns.length, 0, 'fresh creds must short-circuit before any spawn (C7)');
    assert.equal(io.calls.mints.length, 0);

    // Known-bad twin 1 — stale expiry: the probe must NOT block; a spawn
    // must occur (single-shot profile keeps it to exactly one).
    writeFileSync(credsPath, JSON.stringify({ expiry_date: Date.now() - 1000 }), 'utf8');
    const io2 = makeFakeIo();
    const outcome2 = await fn(profile, io2, {});
    assert.equal(io2.calls.spawns.length, 1, 'stale creds must proceed to spawn');
    assert.equal(io2.calls.mints.length, 0, 'a no-URL iteration never mints');
    assert.notEqual(outcome2.status, 'already_logged_in');

    // Known-bad twin 2 — --force bypasses even a FRESH probe.
    writeFileSync(credsPath, JSON.stringify({ expiry_date: Date.now() + 600_000 }), 'utf8');
    const io3 = makeFakeIo();
    const outcome3 = await fn(profile, io3, { force: true });
    assert.equal(io3.calls.spawns.length, 1, '--force must bypass the cred_file probe');
    assert.notEqual(outcome3.status, 'already_logged_in');
  });

  it('16. T-A2 corrupt creds file → probe stale, spawn proceeds (ruling 4)', async () => {
    const fn = await requireDriver();
    const credsPath = join(dir, 'oauth_creds.json');
    writeFileSync(credsPath, 'not json{', 'utf8');
    const profile = agyProfile({ cred_file: { path: credsPath, expiry_field: 'expiry_date' }, redrive_max: 0 });
    const io = makeFakeIo();
    const outcome = await fn(profile, io, {});
    assert.equal(io.calls.spawns.length, 1, 'unparseable creds must proceed to spawn');
    assert.notEqual(outcome.status, 'already_logged_in');
  });

  it('17. T-A3 re-drive N=2: the run\'s card is NOT closed on the re-drive; answer reaches the LIVE child', async () => {
    const fn = await requireDriver();
    const io = makeFakeIo();
    const SECRET = 'agy-oauth-code-CANARY-r3driv3';
    const child1 = makeFakeChild({
      lines: [AGY_URL, AGY_PROMPT_LINE, 'Waiting for authentication (timeout 60s)'],
      autoExit: true,
      exitCode: 1,
    });
    const child2 = makeFakeChild({
      lines: [AGY_URL + '&retry=2', AGY_PROMPT_LINE],
      exitOnWrite: true,
      exitCode: 0,
    });
    scriptNextChild(io, child1);
    scriptNextChild(io, child2);
    io.waitReplies['ir-fake0002'] = { status: 'answered', kind: 'secret', pointer: 'ptr-a3' };
    io.secretValues['ptr-a3'] = SECRET;

    const outcome = await fn(agyProfile(), io, {});
    assert.equal(outcome.status, 'completed');
    assert.equal(outcome.iterations, 2);
    assert.equal(io.calls.spawns.length, 2);
    // This fake's card refuses rotation (see makeFakeIo), so the driver
    // takes the documented fallback: a fresh mint per iteration.
    assert.equal(io.calls.mints.length, 2);
    // Evergreen card (2026-09-28 spec, superseding F4's close-before-mint):
    // a re-drive must NOT close the run's card — closing it is exactly what
    // rendered 29 of 30 agy cards as a bare "This question expired." with
    // the link stripped. A run that completes closes nothing.
    assert.equal(io.calls.closes.length, 0, 'the re-drive path must not expire the operator\'s card');
    // Every mint published the live child's URL for the phone's tap-time read.
    assert.equal(io.calls.publishedLinks.length, 2);
    assert.equal(io.calls.publishedLinks[0].url, AGY_URL);
    assert.equal(io.calls.publishedLinks[1].url, AGY_URL + '&retry=2');
    assert.equal(io.calls.publishedLinks[0].provider, 'agy');
    // Challenge binding: the answer reaches ONLY the live child — a write
    // into the dead child must never happen (the exitBox guard).
    assert.equal(child1.stdinWrites.length, 0, 'no write into the dead child');
    assert.equal(child2.stdinWrites.length, 1);
    assert.equal(child2.stdinWrites[0], SECRET + '\n');
    // C7: the secret never reaches logs/outcome.
    const allOut = logs.join('\n') + errs.join('\n') + JSON.stringify(outcome);
    assert.ok(!allOut.includes(SECRET), 'secret value leaked into logs/result');
  });

  it('18. T-A4 budget exhaustion: redrive_max 2 ⇒ 3 spawns, exactly one terminal close, failed names 3 attempts', async () => {
    const fn = await requireDriver();
    const io = makeFakeIo();
    for (let i = 0; i < 3; i++) {
      scriptNextChild(
        io,
        makeFakeChild({ lines: [AGY_URL + `&i=${i}`, AGY_PROMPT_LINE], autoExit: true, exitCode: 1 })
      );
    }
    const outcome = await fn(agyProfile({ redrive_max: 2 }), io, {});
    assert.equal(outcome.status, 'failed');
    assert.equal(io.calls.spawns.length, 3, 'budget bounds total spawns to 1 + redrive_max');
    assert.equal(io.calls.mints.length, 3);
    // Evergreen card (2026-09-28 spec): the two re-drives close NOTHING, so
    // exactly one close remains — the terminal failure's. A dead run still
    // expires its widget, which is why this is 1 and not 0.
    assert.equal(io.calls.closes.length, 1, 'only the terminal branch closes the card');
    for (const c of io.calls.closes) assert.equal(c.mark, 'expired');
    assert.equal(io.calls.publishedLinks.length, 3, 'every iteration published its live child\'s URL');
    assert.ok(
      (outcome.error ?? '').includes('3 attempt'),
      `error must name the attempt count, got: ${outcome.error}`
    );
    assert.equal(outcome.iterations, 3);
  });

  it('19. T-A5 silent-death: two no-URL iterations ⇒ failed silent-death, zero mints/closes', async () => {
    const fn = await requireDriver();
    const io = makeFakeIo();
    scriptNextChild(io, makeFakeChild({ lines: [], autoExit: true, exitCode: 1 }));
    scriptNextChild(io, makeFakeChild({ lines: [], autoExit: true, exitCode: 1 }));
    const outcome = await fn(agyProfile(), io, {});
    assert.equal(outcome.status, 'failed');
    assert.ok(
      (outcome.error ?? '').includes('silent-death'),
      `error must carry the silent-death signature, got: ${outcome.error}`
    );
    assert.equal(io.calls.mints.length, 0, 'a no-URL iteration mints nothing (F5)');
    assert.equal(io.calls.closes.length, 0, 'a mint-less run closes nothing');
    assert.equal(io.calls.spawns.length, 2);
  });

  it('20. T-A6 answered-after-death: the late answer is never written into the dead child', async () => {
    const fn = await requireDriver();
    const io = makeFakeIo();
    scriptNextChild(
      io,
      makeFakeChild({ lines: [AGY_URL, AGY_PROMPT_LINE], autoExit: true, exitCode: 1 })
    );
    // The mint's answer resolves only AFTER the child has exited — the exit
    // wins the race, the stale answer must be dropped or skipped cleanly.
    io.waitReplies['ir-fake0001'] = new Promise((r) =>
      setTimeout(() => r({ status: 'answered', kind: 'secret', pointer: 'ptr-late' }), 25)
    );
    io.secretValues['ptr-late'] = 'late-secret-canary';
    const outcome = await fn(agyProfile(), io, {});
    const spawned = io.calls.spawns[0].child;
    assert.equal(spawned.stdinWrites.length, 0, 'the late answer must never reach the dead child');
    assert.ok(
      outcome.status === 'failed' || outcome.status === 'completed',
      `either a re-drive or a clean terminal status — got ${outcome.status}`
    );
    assert.ok(!JSON.stringify(outcome).includes('late-secret-canary'));
  });

  it('21. T-A7 secret hygiene across re-drive iterations (repeat of T-A3 shapes)', async () => {
    const fn = await requireDriver();
    const io = makeFakeIo();
    const SECRET = 'agy-oauth-code-CANARY-hygiene';
    scriptNextChild(
      io,
      makeFakeChild({ lines: [AGY_URL, AGY_PROMPT_LINE], autoExit: true, exitCode: 1 })
    );
    scriptNextChild(
      io,
      makeFakeChild({ lines: [AGY_URL + '&n=2', AGY_PROMPT_LINE], exitOnWrite: true, exitCode: 0 })
    );
    io.waitReplies['ir-fake0002'] = { status: 'answered', kind: 'secret', pointer: 'ptr-h' };
    io.secretValues['ptr-h'] = SECRET;
    const outcome = await fn(agyProfile(), io, {});
    assert.equal(outcome.status, 'completed');
    const allOut = logs.join('\n') + errs.join('\n') + JSON.stringify(outcome);
    assert.ok(!allOut.includes(SECRET), 'secret value leaked into logs/result across iterations');
  });

  it('22. T-A8 stderr_capture pass-through: agy spawns merge stderr, claude does not', async () => {
    const fn = await requireDriver();
    const ioAgy = makeFakeIo();
    scriptNextChild(ioAgy, makeFakeChild({ lines: [], autoExit: true, exitCode: 1 }));
    scriptNextChild(ioAgy, makeFakeChild({ lines: [], autoExit: true, exitCode: 1 }));
    await fn(agyProfile(), ioAgy, {});
    assert.equal(ioAgy.calls.spawns[0].opts?.mergeStderr, true, 'agy profile must merge stderr into the line queue');

    const ioClaude = makeFakeIo();
    scriptNextChild(ioClaude, makeFakeChild({ lines: ['{"loggedIn":true}'], autoExit: true, exitCode: 0 }));
    await fn(CLI_AUTH_PROFILES['claude'], ioClaude, {});
    assert.notEqual(
      ioClaude.calls.spawns[0].opts?.mergeStderr,
      true,
      'claude profile must not merge stderr'
    );
  });

  it('22b. T-A8b consoleInput pass-through: agy spawns carry consoleInput, claude does not', async () => {
    const fn = await requireDriver();
    const ioAgy = makeFakeIo();
    scriptNextChild(ioAgy, makeFakeChild({ lines: [], autoExit: true, exitCode: 1 }));
    scriptNextChild(ioAgy, makeFakeChild({ lines: [], autoExit: true, exitCode: 1 }));
    await fn(agyProfile(), ioAgy, {});
    assert.equal(
      ioAgy.calls.spawns[0].opts?.consoleInput,
      true,
      'agy profile (input_channel=console) must spawn with consoleInput so writeStdin injects console keys'
    );

    const ioClaude = makeFakeIo();
    scriptNextChild(ioClaude, makeFakeChild({ lines: ['{"loggedIn":true}'], autoExit: true, exitCode: 0 }));
    await fn(CLI_AUTH_PROFILES['claude'], ioClaude, {});
    assert.notEqual(
      ioClaude.calls.spawns[0].opts?.consoleInput,
      true,
      'claude profile (stdin channel) must not spawn with consoleInput'
    );
  });

  it('23. T-A9 dead_re exit-0: `authentication timed out` then exit 0 ⇒ NOT completed', async () => {
    const fn = await requireDriver();
    const io = makeFakeIo();
    scriptNextChild(
      io,
      makeFakeChild({ lines: ['Waiting for authentication timed out'], autoExit: true, exitCode: 0 })
    );
    scriptNextChild(io, makeFakeChild({ lines: [], autoExit: true, exitCode: 1 }));
    const outcome = await fn(agyProfile(), io, {});
    assert.notEqual(
      outcome.status,
      'completed',
      'a dead_re-matched exit-0 child must never report completed — that is the bug dead_re exists to catch'
    );
    assert.equal(outcome.status, 'failed');

    // Known-bad twin: drop dead_re and the identical transcript DOES report
    // completed (spec §2i "(dead_re absent and no url: today's semantics —
    // keep)") — proving the assertion discriminates on the field, not luck.
    const io2 = makeFakeIo();
    scriptNextChild(
      io2,
      makeFakeChild({ lines: ['Waiting for authentication timed out'], autoExit: true, exitCode: 0 })
    );
    const outcome2 = await fn(agyProfile({ dead_re: undefined }), io2, {});
    assert.equal(outcome2.status, 'completed');
  });

  it('24. T-A10 probe parity: no pre-wave profile carries cred_file (the short-circuit is inert for them)', () => {
    for (const p of ['claude', 'codex', 'devin', 'zclaude']) {
      assert.equal(
        CLI_AUTH_PROFILES[p].cred_file,
        undefined,
        `${p} must not carry cred_file — its spawn-probe path is unchanged`
      );
    }
  });
});

/* ------------------- 2026-09-29 churn fix: verified defects ---------------- */
/**
 * The 2026-09-29 agy incident: `pa auth relogin --provider agy` re-drove its
 * console-reading login child many times. Each fix below has a test that
 * fails against the pre-fix code:
 *   FIX 1: spawnInteractive().kill() tree-kills with `taskkill /PID <pid>
 *          /T /F` (commands/auth.ts, injected spawn seam) BEFORE the cmd.exe
 *          shell dies. child.kill() is only the fallback when taskkill
 *          fails, and an already-exited child is never touched.
 *   FIX 3: a store row leaves `pending` when it resolves. waitRequest's
 *          answered result and closeRequest (broker-api.ts) both transition
 *          it, because the auto-relogin live-request gate reads the store row.
 *   O1:    a card minted after a rejected code is closed when the run ends
 *          without an answer (relogin-driver.ts).
 *   FRESH: a re-drive after a consent that already wrote fresh creds ends
 *          the run `completed` instead of spawning a new Google auth request.
 */
describe('2026-09-29 churn fixes (tree-kill, store-row transition, card orphaning, fresh creds)', () => {
  const AGY_URL =
    'https://accounts.google.com/o/oauth2/auth?client_id=abc&redirect_uri=https%3A%2F%2Fantigravity.google%2Foauth-callback';
  const AGY_PROMPT_LINE = 'Or, paste the authorization code here and press Enter';

  let ledgerFile: string;

  function agyTestProfile(overrides: Record<string, unknown> = {}): any {
    return { ...CLI_AUTH_PROFILES['agy'], cred_file: undefined, ...overrides };
  }

  beforeEach(async () => {
    dir = await createTempPaHome();
    ledgerFile = join(dir, 'ledger.sqlite');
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
    await cleanup(dir);
  });

  /* ------------------------- FIX 1: the tree-kill ------------------------- */

  /**
   * Drives the REAL spawnInteractive().kill() through authCommand's spawn
   * seam. The first captured spawn is the login child; any second spawn is
   * taskkill, whose exit/error the test fires by hand AFTER kill() returns.
   * `killsBeforeTk` is the load-bearing number: the pre-fix code called
   * child.kill() synchronously, which killed cmd.exe before taskkill could
   * walk its tree.
   */
  async function driveKill(opts: {
    loginExited?: boolean;
    tk?: { event: 'exit'; code: number } | { event: 'error' };
  }): Promise<{ captured: { file: string; args: string[]; opts: any }[]; killsBeforeTk: number; kills: number }> {
    const captured: { file: string; args: string[]; opts: any }[] = [];
    let kills = 0;
    const tkListeners: Record<string, ((...a: any[]) => void)[]> = {};
    const spawnFn = ((file: string, args: string[], spawnOpts: any) => {
      captured.push({ file, args, opts: spawnOpts });
      if (captured.length === 1) {
        return {
          pid: 4242,
          exitCode: opts.loginExited ? 0 : null,
          signalCode: null,
          stdout: undefined,
          stderr: undefined,
          stdin: undefined,
          once: () => {},
          on: () => {},
          kill: () => {
            kills++;
            return true;
          },
        } as any;
      }
      return {
        on: (ev: string, cb: (...a: any[]) => void) => {
          (tkListeners[ev] ??= []).push(cb);
        },
        unref: () => {},
      } as any;
    }) as any;

    let killsBeforeTk = -1;
    const code = await authCommand(['relogin', '--provider', 'claude'], {
      acquireRunFn: (async () => ({ ok: true })) as any,
      finishRunFn: async () => {},
      clearCooldownFn: async () => ({}),
      runReloginFn: (async (_profile: unknown, io: unknown) => {
        const child = (io as any).spawnInteractive(['fake-login-cmd']);
        assert.equal(child.pid, 4242);
        child.kill();
        killsBeforeTk = kills;
        if (opts.tk?.event === 'exit') for (const cb of tkListeners['exit'] ?? []) cb(opts.tk.code, null);
        if (opts.tk?.event === 'error') for (const cb of tkListeners['error'] ?? []) cb(new Error('ENOENT'));
        return { status: 'completed' };
      }) as any,
      spawnFn,
    });
    assert.equal(code, 0);
    return { captured, killsBeforeTk, kills };
  }

  it('T1a: kill() runs taskkill /PID <pid> /T /F first; a clean taskkill exit never calls child.kill()', async () => {
    if (process.platform !== 'win32') return; // the tree-kill is the win32 arm
    const r = await driveKill({ tk: { event: 'exit', code: 0 } });
    assert.equal(r.captured.length, 2, `login child + taskkill must both ride the seam: ${JSON.stringify(r.captured)}`);
    // Captured-spawn seam: the executable is `file`, args[0] its first argument.
    assert.equal(r.captured[0].file, 'fake-login-cmd');
    const tk = r.captured[1];
    assert.equal(tk.file, 'taskkill');
    assert.deepEqual(tk.args, ['/PID', '4242', '/T', '/F']);
    assert.equal(tk.opts?.windowsHide, true, 'repo invariant: no console window flash');
    assert.equal(tk.opts?.stdio, 'ignore');
    assert.equal(r.killsBeforeTk, 0, 'child.kill() before taskkill finishes kills cmd.exe and orphans the tree');
    assert.equal(r.kills, 0, 'taskkill exited 0, so the tree is gone and no fallback is needed');
  });

  it('T1b: a failed taskkill (exit 128) or a spawn error falls back to exactly one child.kill()', async () => {
    if (process.platform !== 'win32') return;
    const failed = await driveKill({ tk: { event: 'exit', code: 128 } });
    assert.equal(failed.killsBeforeTk, 0);
    assert.equal(failed.kills, 1, 'non-zero taskkill exit must fall back to child.kill()');
    const errored = await driveKill({ tk: { event: 'error' } });
    assert.equal(errored.killsBeforeTk, 0);
    assert.equal(errored.kills, 1, "taskkill 'error' must fall back to child.kill()");
  });

  it('T1c: an already-exited child gets no taskkill (its pid may be reused)', async () => {
    if (process.platform !== 'win32') return;
    const r = await driveKill({ loginExited: true });
    assert.equal(r.captured.length, 1, `no taskkill for an exited child: ${JSON.stringify(r.captured)}`);
    assert.equal(r.kills, 0);
  });

  /* ----------------- FIX 3: the store-row transition ---------------------- */
  // A real broker row under the temp PA_HOME plus a real (file-backed
  // sqlite) ledger row — waitRequest drives the REAL read → read-modify-write
  // (store.writeRow) path over both. No fixture stands in for the store
  // write, because the store row IS what the auto-relogin live-request gate
  // reads.

  function openLedgerDb(): any {
    const db = new Database(ledgerFile);
    db.exec(`CREATE TABLE IF NOT EXISTS input_requests (
      request_id TEXT PRIMARY KEY,
      task_id TEXT NOT NULL,
      tenant_id TEXT NOT NULL,
      kind TEXT NOT NULL,
      prompt TEXT NOT NULL,
      params_json TEXT NOT NULL,
      status TEXT NOT NULL,
      answer_pointer TEXT,
      created_at TEXT NOT NULL,
      answered_at TEXT
    );`);
    return db;
  }

  function seedAnsweredLedgerRow(requestId: string, answerPointer: string | null): void {
    const db = openLedgerDb();
    try {
      db.prepare(
        'INSERT INTO input_requests (request_id, task_id, tenant_id, kind, prompt, params_json, status, answer_pointer, created_at) VALUES (?,?,?,?,?,?,?,?,?)'
      ).run(
        requestId,
        'vi-task-store',
        't-store01',
        'secret',
        'Re-login needed for agy.',
        '{}',
        'answered',
        answerPointer,
        new Date().toISOString()
      );
    } finally {
      db.close();
    }
  }

  function storeDeps(): BrokerDeps {
    return {
      repoRootFn: async () => '/fake/repo',
      loadVoiceInboxModules: (async () => ({
        ledger: {
          openLedger: (p: string) => openLedgerDb(),
          getInputRequest: (db: any, tenantId: string, taskId: string, requestId: string) =>
            db
              .prepare('SELECT * FROM input_requests WHERE request_id = ? AND task_id = ? AND tenant_id = ?')
              .get(requestId, taskId, tenantId),
        },
        config: { ledgerPath: () => ledgerFile },
      })) as any,
    };
  }

  function seedStoreRow(requestId: string): AuthRequestRow {
    const row: AuthRequestRow = {
      request_id: requestId,
      task_id: 'vi-task-store',
      tenant_id: 't-store01',
      shape: 'S3',
      provider: 'agy',
      kind: 'secret',
      status: 'pending',
      created_at: new Date().toISOString(),
      expires_at: new Date(Date.now() + 900_000).toISOString(),
      state: 'st-nonce',
      code_verifier: 'cv-secret',
      redirect_uri: 'https://redirect',
      auth_id: 'auth-1',
      answer_pointer: null,
      delivered_at: null,
    };
    writeRow(row);
    return row;
  }

  it('FIX 3a: waitRequest answered transitions the STORE row — status answered + ledger pointer, fields preserved', async () => {
    const requestId = 'ir-store0001';
    const before = seedStoreRow(requestId);
    seedAnsweredLedgerRow(requestId, 'D:/ptr/ir-store0001');

    const res = await waitRequest(requestId, 300, storeDeps());
    assert.equal(res.status, 'answered');

    const updated = readRow(requestId);
    assert.ok(updated);
    assert.equal(updated!.status, 'answered', 'the store row must leave pending — the auto-relogin live gate reads it');
    assert.equal(updated!.answer_pointer, 'D:/ptr/ir-store0001', "the ledger row's pointer rides along");
    // Read-modify-write: every other field survives.
    assert.equal(updated!.request_id, before.request_id);
    assert.equal(updated!.task_id, before.task_id);
    assert.equal(updated!.tenant_id, before.tenant_id);
    assert.equal(updated!.shape, before.shape);
    assert.equal(updated!.provider, before.provider);
    assert.equal(updated!.kind, before.kind);
    assert.equal(updated!.created_at, before.created_at);
    assert.equal(updated!.expires_at, before.expires_at);
    assert.equal(updated!.state, 'st-nonce');
    assert.equal(updated!.code_verifier, 'cv-secret');
    assert.equal(updated!.redirect_uri, 'https://redirect');
    assert.equal(updated!.auth_id, 'auth-1');
    assert.ok(updated!.delivered_at, 'delivered_at stamped');
  });

  it('FIX 3b: an answered ledger row with NO pointer sets status only — never fabricates one', async () => {
    const requestId = 'ir-store0002';
    seedStoreRow(requestId);
    seedAnsweredLedgerRow(requestId, null);

    const res = await waitRequest(requestId, 300, storeDeps());
    assert.equal(res.status, 'answered');
    const updated = readRow(requestId);
    assert.ok(updated);
    assert.equal(updated!.status, 'answered');
    assert.equal(updated!.answer_pointer, null, 'never fabricate a pointer');
  });

  it('T3: closeRequest(expired) transitions the STORE row, so the auto-relogin live-request gate lets a spawn through', async () => {
    const requestId = 'ir-store0003';
    seedStoreRow(requestId);
    const db = openLedgerDb();
    try {
      db.prepare(
        'INSERT INTO input_requests (request_id, task_id, tenant_id, kind, prompt, params_json, status, answer_pointer, created_at) VALUES (?,?,?,?,?,?,?,?,?)'
      ).run(requestId, 'vi-task-store', 't-store01', 'secret', 'Re-login needed for agy.', '{}', 'pending', null, new Date().toISOString());
    } finally {
      db.close();
    }
    const gateCtx = (row: AuthRequestRow) => ({
      env: {},
      now: Date.now(),
      hour: 12,
      state: { active: {}, runs: [] },
      pending: [row],
      credFresh: false,
      profileOk: true,
      provider: 'agy',
      autoEligible: true,
    });
    // Discriminating twin: the same row while still pending IS vetoed.
    assert.equal((evaluateAutoRelogin('agy', gateCtx(readRow(requestId)!) as any) as any).reason, 'live-request');

    await closeRequest(requestId, 'expired', storeDeps());

    const closed = readRow(requestId);
    assert.ok(closed);
    assert.equal(closed!.status, 'expired', 'the store row must leave pending on close');
    assert.ok(closed!.delivered_at, 'delivered_at stamped');
    assert.equal(closed!.code_verifier, 'cv-secret', 'read-modify-write keeps every other field');
    const verdict: any = evaluateAutoRelogin('agy', gateCtx(closed!) as any);
    assert.notEqual(verdict.reason, 'live-request', `a closed card must not block auto-relogin: ${JSON.stringify(verdict)}`);
  });

  /* -------------- O1: a card minted after a rejected code ---------------- */

  it('T4: a rejected code re-drives onto a NEW card, and the run ending unanswered closes that card expired', async () => {
    const fn = await requireDriver();
    const io = makeFakeIo();
    // Iteration 1: the operator answers, the code is rejected (exit 1).
    scriptNextChild(io, makeFakeChild({ lines: [AGY_URL, AGY_PROMPT_LINE], exitOnWrite: true, exitCode: 1 }));
    io.waitReplies['ir-fake0001'] = { status: 'answered', kind: 'secret', value: 'rejected-code' };
    // Iteration 2: the answered card refuses rotation (the fake's default), so
    // a new card is minted; the child dies before any answer.
    scriptNextChild(io, makeFakeChild({ lines: [AGY_URL + '&i=2', AGY_PROMPT_LINE], autoExit: true, exitCode: 1 }));
    // Iterations 3-4: unscripted children surface no URL, so the run ends
    // `failed` on the silent-death streak, a branch that closes nothing itself.

    const outcome = await fn(agyTestProfile(), io, {});
    assert.equal(outcome.status, 'failed', `errs: ${errs.join('\n')}`);
    assert.equal(io.calls.mints.length, 2, 'the rejected-code re-drive minted a second card');
    assert.ok(
      io.calls.closes.some((c) => c.requestId === 'ir-fake0002' && c.mark === 'expired'),
      `the new card must be closed expired, got closes: ${JSON.stringify(io.calls.closes)}`
    );
    assert.ok(
      !io.calls.closes.some((c) => c.requestId === 'ir-fake0001'),
      'the answered card is history and must not be rewritten'
    );
  });

  /* ------------- FRESH: creds written by a consent that exited non-zero ------------- */

  it('T5a: an answered child exits non-zero but wrote NEW fresh creds, so the run completes with no second spawn', async () => {
    const fn = await requireDriver();
    const io = makeFakeIo();
    const probes: number[] = [];
    // Baseline (before the first spawn): stale, old mtime. Afterwards: fresh, newer mtime.
    (io as any).credProbe = () => {
      probes.push(probes.length);
      return probes.length === 1 ? { fresh: false, mtimeMs: 1_000 } : { fresh: true, mtimeMs: 2_000 };
    };
    scriptNextChild(io, makeFakeChild({ lines: [AGY_URL, AGY_PROMPT_LINE], exitOnWrite: true, exitCode: 1 }));
    io.waitReplies['ir-fake0001'] = { status: 'answered', kind: 'secret', value: 'good-code' };

    // cred_file points at a missing file so runRelogin's own pre-check says stale.
    const outcome = await fn(agyTestProfile({ cred_file: { path: join(dir, 'no-such-creds.json') } }), io, {});
    assert.equal(outcome.status, 'completed', `errs: ${errs.join('\n')}`);
    assert.equal(io.calls.spawns.length, 1, 'a re-drive would issue a new Google auth request and can revoke the grant');
    assert.ok(
      !io.calls.closes.some((c) => c.requestId === 'ir-fake0001'),
      'the answered card is already resolved and must not be rewritten'
    );
  });

  it('T5b: a --force run over already-fresh creds whose mtime never changes does NOT complete from the cred check', async () => {
    const fn = await requireDriver();
    const io = makeFakeIo();
    // Revoked-but-unexpired: fresh by expiry the whole time, never rewritten.
    (io as any).credProbe = () => ({ fresh: true, mtimeMs: 1_000 });
    scriptNextChild(io, makeFakeChild({ lines: [AGY_URL, AGY_PROMPT_LINE], exitOnWrite: true, exitCode: 1 }));
    io.waitReplies['ir-fake0001'] = { status: 'answered', kind: 'secret', value: 'rejected-code' };

    const outcome = await fn(agyTestProfile({ cred_file: { path: join(dir, 'no-such-creds.json') } }), io, { force: true });
    assert.notEqual(outcome.status, 'completed', 'an unchanged cred file is not proof of a new login');
    assert.ok(io.calls.spawns.length >= 2, `the rejected code must re-drive, spawns: ${io.calls.spawns.length}`);
  });

  it('T5c: an UNANSWERED card whose child exits non-zero after fresh creds landed is closed answered, with no second spawn', async () => {
    const fn = await requireDriver();
    const io = makeFakeIo();
    let n = 0;
    (io as any).credProbe = () => (++n === 1 ? { fresh: false, mtimeMs: 1_000 } : { fresh: true, mtimeMs: 2_000 });
    // The consent completed in the browser without a paste; the child still exits 1.
    scriptNextChild(io, makeFakeChild({ lines: [AGY_URL, AGY_PROMPT_LINE], autoExit: true, exitCode: 1 }));

    const outcome = await fn(agyTestProfile({ cred_file: { path: join(dir, 'no-such-creds.json') } }), io, {});
    assert.equal(outcome.status, 'completed', `errs: ${errs.join('\n')}`);
    assert.equal(io.calls.spawns.length, 1);
    assert.deepEqual(io.calls.closes, [{ requestId: 'ir-fake0001', mark: 'answered' }]);
  });

  /* ---- AI-397: the LAST permitted iteration is where a landed grant died ----
   *
   * T5a/T5b/T5c all reach the loop-top check because a re-drive follows. With
   * `redrive_max: 0` (or a budget spent by earlier attempts) the final
   * iteration exits non-zero AFTER the consent wrote creds, and there is NO
   * next loop-top to run the check — the run returned `failed` on a valid
   * grant and `commands/auth.ts` never cleared the worker cooldown. */
  it('T5d: budget 0 — the only iteration exits non-zero after fresh creds landed, so the run still completes', async () => {
    const fn = await requireDriver();
    const io = makeFakeIo();
    let n = 0;
    (io as any).credProbe = () => (++n === 1 ? { fresh: false, mtimeMs: 1_000 } : { fresh: true, mtimeMs: 2_000 });
    // The operator answered, the browser consent wrote the grant, the child
    // rejected the pasted code and exited 1 — with redrive_max 0 there is no
    // second iteration, so this is the budget-exhausted `failed` return.
    scriptNextChild(io, makeFakeChild({ lines: [AGY_URL, AGY_PROMPT_LINE], exitOnWrite: true, exitCode: 1 }));
    io.waitReplies['ir-fake0001'] = { status: 'answered', kind: 'secret', value: 'good-code' };

    const outcome = await fn(
      agyTestProfile({ cred_file: { path: join(dir, 'no-such-creds.json') }, redrive_max: 0 }),
      io,
      {}
    );
    assert.equal(
      outcome.status,
      'completed',
      `a grant that landed must not be reported failed just because the budget ran out: ${JSON.stringify(outcome)}`
    );
    assert.equal(outcome.ok, true, 'ok must follow completed — the arm maps this to exit 0');
    assert.equal(io.calls.spawns.length, 1);
    // The card was already `answered` on the ledger, so the run must not
    // rewrite it — neither `expired` (the pre-fix closeQuiet) nor `answered`.
    assert.deepEqual(io.calls.closes, [], 'the answered card is history and must not be rewritten');
  });

  it('T5e: budget 0 — an UNANSWERED card whose child exits non-zero after fresh creds landed completes, closing the card answered', async () => {
    const fn = await requireDriver();
    const io = makeFakeIo();
    let n = 0;
    (io as any).credProbe = () => (++n === 1 ? { fresh: false, mtimeMs: 1_000 } : { fresh: true, mtimeMs: 2_000 });
    // Consent completed in the browser without a paste; the child still exits 1
    // and the broker wait never resolves, so the exit-race budget-end return
    // (a DIFFERENT `failed` site than T5d's) is the one under test.
    scriptNextChild(io, makeFakeChild({ lines: [AGY_URL, AGY_PROMPT_LINE], autoExit: true, exitCode: 1 }));

    const outcome = await fn(
      agyTestProfile({ cred_file: { path: join(dir, 'no-such-creds.json') }, redrive_max: 0 }),
      io,
      {}
    );
    assert.equal(
      outcome.status,
      'completed',
      `the consent completed in the browser; a spent budget must not override it: ${JSON.stringify(outcome)}`
    );
    assert.equal(io.calls.spawns.length, 1);
    assert.deepEqual(
      io.calls.closes,
      [{ requestId: 'ir-fake0001', mark: 'answered' }],
      'the pending card closes answered — the pre-fix path closed it expired'
    );
  });

  it('T5f: budget 0 and NO fresh creds — a genuinely failed consent still returns failed (the fix is not a blanket pass)', async () => {
    const fn = await requireDriver();
    const io = makeFakeIo();
    // Nothing ever wrote the cred file: stale, unchanged mtime throughout.
    (io as any).credProbe = () => ({ fresh: false, mtimeMs: 1_000 });
    scriptNextChild(io, makeFakeChild({ lines: [AGY_URL, AGY_PROMPT_LINE], exitOnWrite: true, exitCode: 1 }));
    io.waitReplies['ir-fake0001'] = { status: 'answered', kind: 'secret', value: 'rejected-code' };

    const outcome = await fn(
      agyTestProfile({ cred_file: { path: join(dir, 'no-such-creds.json') }, redrive_max: 0 }),
      io,
      {}
    );
    assert.equal(outcome.status, 'failed', 'a rejected code with no new grant is still a failure');
    assert.equal(outcome.ok, false);
    assert.match(outcome.error ?? '', /exited after answer/, 'the original failure reason is preserved');
  });

  it('T5g: budget 0, --force, and an UNCHANGED mtime — the revoked-but-unexpired window is not mistaken for a new grant', async () => {
    const fn = await requireDriver();
    const io = makeFakeIo();
    // Fresh by expiry the whole time, never rewritten — a background process
    // or a stale file must not pass the mtime test.
    (io as any).credProbe = () => ({ fresh: true, mtimeMs: 1_000 });
    scriptNextChild(io, makeFakeChild({ lines: [AGY_URL, AGY_PROMPT_LINE], exitOnWrite: true, exitCode: 1 }));
    io.waitReplies['ir-fake0001'] = { status: 'answered', kind: 'secret', value: 'rejected-code' };

    const outcome = await fn(
      agyTestProfile({ cred_file: { path: join(dir, 'no-such-creds.json') }, redrive_max: 0 }),
      io,
      { force: true }
    );
    assert.equal(
      outcome.status,
      'failed',
      'an unchanged cred file is not proof of a new login, even when it reads fresh'
    );
    assert.equal(io.calls.spawns.length, 1, 'one iteration, budget 0 — no re-drive either way');
  });

  it('T5h: the arm consequence — a budget-exhausted run whose grant landed exits 0 AND clears the agy cooldown', async () => {
    const fn = await requireDriver();
    // The REAL driver produces the outcome object, over the fake io only.
    const io = makeFakeIo();
    let n = 0;
    (io as any).credProbe = () => (++n === 1 ? { fresh: false, mtimeMs: 1_000 } : { fresh: true, mtimeMs: 2_000 });
    scriptNextChild(io, makeFakeChild({ lines: [AGY_URL, AGY_PROMPT_LINE], exitOnWrite: true, exitCode: 1 }));
    io.waitReplies['ir-fake0001'] = { status: 'answered', kind: 'secret', value: 'good-code' };
    const driverOutcome = await fn(
      agyTestProfile({ cred_file: { path: join(dir, 'no-such-creds.json') }, redrive_max: 0 }),
      io,
      {}
    );
    assert.equal(driverOutcome.status, 'completed', 'precondition: the driver reports the landed grant');

    // …and the REAL arm consumes that exact object: status → exit code, and
    // `RELOGIN_SUCCESS_STATUSES` → the `clears_cooldown_for` loop. This is the
    // operator-visible half of the bug — the worker stayed benched for an
    // `auth-error` that the sign-in had already fixed.
    const cleared: string[] = [];
    const code = await authCommand(['relogin', '--provider', 'agy'], {
      acquireRunFn: (async () => ({ ok: true })) as any,
      finishRunFn: async () => {},
      clearCooldownFn: async (w: string) => {
        cleared.push(w);
        return {};
      },
      runReloginFn: (async () => driverOutcome) as any,
    });
    assert.equal(code, 0, 'a landed grant must exit 0, not 4');
    assert.deepEqual(cleared, ['agy'], "the profile's clears_cooldown_for list is the exact set");
  });
});

describe('2026-09-30 relogin debug log (child lines + injector result, redacted)', () => {
  const SECRET = 'test-scrubbed-value';

  beforeEach(async () => {
    dir = await createTempPaHome();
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
    await cleanup(dir);
  });

  const debugDir = () => join(dir, 'auth', 'relogin-debug');
  const tick = () => new Promise<void>((r) => setImmediate(r));

  /** A spawn-seam child with REAL streams, so the real spawnInteractive's
   *  line iterators (and the debug tee on them) run unmodified. */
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

  function readOnlyLog(): string {
    const files = readdirSync(debugDir()).filter((f) => f.endsWith('.log'));
    const mine = files.filter((f) => f.endsWith(`-${process.pid}.log`));
    assert.equal(mine.length, 1, `exactly one debug log for this run: ${files.join(', ')}`);
    return readFileSync(join(debugDir(), mine[0]), 'utf8');
  }

  it('D1: every child line lands in ~/.pa/auth/relogin-debug with iteration + timestamp; code/state and the answer are redacted; newest 20 kept', async () => {
    // 25 stale logs from earlier runs — the run must prune to the newest 20.
    mkdirSync(debugDir(), { recursive: true });
    for (let i = 0; i < 25; i++) {
      writeFileSync(join(debugDir(), `2020-01-${String(i + 1).padStart(2, '0')}T00-00-00.000Z-1.log`), 'old\n');
    }
    const children: any[] = [];
    const spawnFn = ((file: string) => {
      const c = fakeStreamChild(5000 + children.length);
      c.file = file;
      children.push(c);
      return c;
    }) as any;

    const code = await authCommand(['relogin', '--provider', 'agy'], {
      acquireRunFn: (async () => ({ ok: true })) as any,
      finishRunFn: async () => {},
      clearCooldownFn: async () => ({}),
      spawnFn,
      runReloginFn: (async (_profile: unknown, io: any) => {
        const c1 = io.spawnInteractive(['agy', '-p', 'ok'], { mergeStderr: true });
        children[0].stdout.write(
          'Open https://accounts.google.com/o/oauth2/auth?client_id=abc&code_challenge=CHAL123&state=ST456&x=1\n'
        );
        children[0].stderr.write('Waiting for authentication (timeout 60s)\n');
        await tick();
        c1.writeStdin(SECRET + '\n'); // stdin channel (no consoleInput) — registers the answer
        children[0].stdout.write(`Invalid authorization code: ${SECRET}\n`);
        children[0].stdout.write('callback?code=4/0AbCdEf&scope=x\n');
        await tick();
        const c2 = io.spawnInteractive(['agy', '-p', 'ok'], { mergeStderr: true });
        children[1].stdout.write('Print mode: auth timed out\n');
        await tick();
        void c2;
        return { status: 'failed' };
      }) as any,
    });
    assert.equal(code, 4);

    const text = readOnlyLog();
    assert.ok(!text.includes(SECRET), `the pasted answer must never be written:\n${text}`);
    assert.ok(!text.includes('CHAL123') && !text.includes('ST456') && !text.includes('4/0AbCdEf'), text);
    assert.match(text, /code_challenge=<redacted>/);
    assert.match(text, /state=<redacted>/);
    assert.match(text, /\?code=<redacted>/);
    assert.match(text, /Invalid authorization code: <redacted>/);
    assert.match(text, /^\d{4}-\d{2}-\d{2}T[\d:.]+Z \[iter 1\] .*Waiting for authentication/m);
    assert.match(text, /^\d{4}-\d{2}-\d{2}T[\d:.]+Z \[iter 2\] Print mode: auth timed out$/m);

    const remaining = readdirSync(debugDir()).filter((f) => f.endsWith('.log'));
    assert.equal(remaining.length, 20, `keep only the newest 20: ${remaining.join(', ')}`);
    assert.ok(!remaining.includes('2020-01-01T00-00-00.000Z-1.log'), 'the oldest logs are pruned');
  });

  it('D2: the console injector\'s result line and the expected event count reach the debug log', async () => {
    if (process.platform !== 'win32') return; // the console channel is the win32 arm
    const captured: { file: string; args: string[]; opts: any; child: any }[] = [];
    const spawnFn = ((file: string, args: string[], opts: any) => {
      const c = fakeStreamChild(6000 + captured.length);
      captured.push({ file, args, opts, child: c });
      return c;
    }) as any;

    const code = await authCommand(['relogin', '--provider', 'agy'], {
      acquireRunFn: (async () => ({ ok: true })) as any,
      finishRunFn: async () => {},
      clearCooldownFn: async () => ({}),
      spawnFn,
      runReloginFn: (async (_profile: unknown, io: any) => {
        const child = io.spawnInteractive(['agy', '-p', 'ok'], { mergeStderr: true, consoleInput: true });
        child.writeStdin(SECRET + '\n');
        assert.equal(captured.length, 2, 'the injector must ride the spawn seam');
        const inj = captured[1].child;
        inj.stdout.write('wrote 12 events\r\n');
        inj.stdout.end();
        inj.stderr.end();
        await tick();
        inj.emit('close', 0, null);
        await tick();
        return { status: 'completed' };
      }) as any,
    });
    assert.equal(code, 0);

    const inj = captured[1];
    assert.equal(inj.file, 'powershell.exe');
    assert.equal(inj.opts?.windowsHide, true, 'repo invariant: no console window flash');
    // detached:true makes powershell exit ~160ms WITHOUT running the script (2026-09-30 live E2E)
    assert.notEqual(inj.opts?.detached, true, "injector must never be spawned detached");
    assert.ok(Array.isArray(inj.opts?.stdio) && inj.opts.stdio[1] === 'pipe', `stdout must be captured: ${JSON.stringify(inj.opts?.stdio)}`);

    const text = readOnlyLog();
    const expected = 2 * (SECRET.length + 1); // key down+up per char, incl. the \r
    assert.match(text, new RegExp(`\[iter 1\] .*inject.*expected ${expected} events`));
    assert.match(text, /\[iter 1\] .*inject.*result: wrote 12 events/);
    assert.ok(!text.includes(SECRET), `the pasted answer must never be written:\n${text}`);
  });
});
