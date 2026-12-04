/**
 * Credential-family relogin runs — the CROSS-CUTTING witness suite
 * (`plans/2026-09-30-signin-notify-family-SPEC.md` §1 WP6, F1-F13).
 *
 * WP1-WP5 each proved their own subsystem from inside its own test file.
 * Everything they changed is a CROSS-cutting contract though — one run per
 * credential FAMILY (agy holds one OS-keyring sign-in), the
 * pid-identity reap at all three readers, a proactive phone push that fires
 * exactly once, the re-drive tap-gap, and the opt-in `--wait` join — and a
 * contract that only any ONE subsystem can see is a contract nobody sees.
 * That is what this file is for: the family resolution, the arm, the
 * auto-trigger, the run-state lock, the tap-time reader and the driver, all
 * driven against each other in one file, so no other file had to be touched
 * to witness the integration.
 *
 * NO LIVE STATE: `createTempPaHome()` per test, so the real run-state file,
 * auth-profiles.yaml, broker rows and relogin-debug log never exist here. The
 * suite preload (`tests/test-env-setup.ts`) additionally pins `PA_HOME`
 * globally, so even a window between `cleanup()` and the next `beforeEach`
 * cannot resolve `paHome()` to the production `~/.pa`.
 *
 * Scaffolding is COPIED, never retyped and never imported across test files
 * (a shared fixture is a shared blind spot): `openFakeLedger`/`seedCard`/
 * `testDeps`/`readLedgerRow`/`fakeRunState`/`liveRun`/`selfReliveSnap` from
 * `auth-link-refresh.test.ts`, its `scriptedChild`/`driverIo`/`AGY_*`
 * constants from the same file, the console-capture hooks from
 * `auth-relogin.test.ts`, `createTempPaHome`/`cleanup` from `./helpers.js`,
 * and `passDeps` from `auth-auto-relogin.test.ts`.
 *
 * CAN-FAIL (the discipline this repo holds every witness to — a check never
 * seen to fail is a certificate, not a check). Every test below names the
 * failure it would have shown against the pre-wave tree, in its own comment:
 *
  *   F1  `familyDriverFor`/`runKeyFor` did not exist (the file would not load)
  *   F5  `--requested-by` absent from the spawn argv
 *   F6  `acquireRun` returns `{reason:'busy'}` (no reap arm existed)
 *   F7  pass-2 used the bare `isRunLive` ⇒ `{spawned:false, reason:'run-active'}`
 *   F8  bare `isRunLive` says live ⇒ `refreshed` WITH the reused run's dead URL
 *   F9  ZERO `notifyAttention` calls on the mint paths (no push existed)
 *   F10 `clearRunLink` is never called (no clear event) and `refreshAuthLink`
 *       calls the spawner
 *   F11 the three `learn` flags are unknown ⇒ exit 2
 *   F12 `--wait` is an unknown flag ⇒ exit 2, both arms
 *   F13 `quiet:false` ⇒ `notifyAttention`'s info result line lands on the
 *       driver's one-JSON-line stdout
 *
 * Where the discriminating assertion is an ABSENCE (`spawns === 0`), the same
 * test proves the positive arm too, so an inert implementation cannot fake it.
 */

import { describe, it, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync } from 'node:fs';
import { join } from 'node:path';
import Database from 'better-sqlite3';
import { createTempPaHome, cleanup } from './helpers.js';
import type { CliAuthProfile } from '../src/lib/auth/provider-registry.js';
import { CLI_AUTH_PROFILES, familyDriverFor, resolveCliAuthProfile, runKeyFor } from '../src/lib/auth/provider-registry.js';
import { loadProfiles, upsertProfile } from '../src/lib/auth/profiles.js';
import { authCommand, type AuthCommandDeps } from '../src/commands/auth.js';
import type { BrokerDeps } from '../src/lib/auth/broker-api.js';
import { maybeAutoRelogin, type AutoReloginDeps } from '../src/lib/auth/auto-relogin.js';
import { refreshAuthLink } from '../src/lib/auth/link-refresh.js';
import { runRelogin, type ReloginChild, type ReloginIO } from '../src/lib/auth/relogin-driver.js';
import {
  acquireRun,
  readRunState,
  type RunSnapshotFn,
  type RunState,
} from '../src/lib/auth/relogin-run-state.js';
import { writeRow, type AuthRequestRow } from '../src/lib/auth/store.js';

/* ------------------------- fake voice-inbox ledger ----------------------- */
/* copied from pa/tests/auth-link-refresh.test.ts (lines ~51-204) */

function openFakeLedger(path: string): any {
  const db = new Database(path);
  db.exec(`
    CREATE TABLE IF NOT EXISTS tenants (tenant_id TEXT PRIMARY KEY);
    CREATE TABLE IF NOT EXISTS tasks (
      task_id TEXT PRIMARY KEY,
      tenant_id TEXT NOT NULL,
      state TEXT NOT NULL,
      conversation_id TEXT NOT NULL,
      routed_to TEXT,
      worker_resource TEXT
    );
    CREATE TABLE IF NOT EXISTS input_requests (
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
    );
  `);
  return db;
}

function getInputRequest(db: any, tenantId: string, taskId: string, requestId: string): any {
  return db
    .prepare('SELECT * FROM input_requests WHERE request_id = ? AND task_id = ? AND tenant_id = ?')
    .get(requestId, taskId, tenantId);
}

/** File-backed ledger: every call opens and closes its OWN connection,
 *  exactly as production does. */
let ledgerFile: string;

let mintTaskSeq = 0;
let mintRequestSeq = 0;

function fakeLedgerModules() {
  return {
    ledger: {
      openLedger: (p: string) => openFakeLedger(p),
      getInputRequest,
      createTask(db: any, tenantId: string, opts: { conversationId?: string }) {
        const taskId = `vi-mint${String(++mintTaskSeq).padStart(4, '0')}`;
        const conversationId = opts.conversationId ?? `cv-${taskId}`;
        db.prepare('INSERT OR IGNORE INTO tenants (tenant_id) VALUES (?)').run(tenantId);
        db.prepare('INSERT INTO tasks (task_id, tenant_id, state, conversation_id) VALUES (?,?,?,?)').run(
          taskId,
          tenantId,
          'running',
          conversationId
        );
        return { task_id: taskId, conversation_id: conversationId };
      },
      transitionTask() {},
      createInputRequest(db: any, tenantId: string, taskId: string, opts: any) {
        const requestId = `ir-mint${String(++mintRequestSeq).padStart(4, '0')}`;
        const params = JSON.stringify(opts.params ?? {});
        db.prepare(
          "INSERT INTO input_requests (request_id, task_id, tenant_id, kind, prompt, params_json, status, created_at) VALUES (?,?,?,?,?,?,?,?)"
        ).run(requestId, taskId, tenantId, opts.kind, opts.prompt, params, 'pending', new Date().toISOString());
        return { request: { request_id: requestId, params_json: params, created_at: new Date().toISOString() } };
      },
    },
    config: { ledgerPath: () => ledgerFile },
    bridgeWriter: {},
    answerResume: {},
  } as any;
}

function testDeps(): BrokerDeps {
  return {
    repoRootFn: async () => '/fake/repo',
    loadVoiceInboxModules: async () => fakeLedgerModules(),
  };
}

/** Direct read of the real ledger row — the artifact the phone renders. */
function readLedgerRow(requestId: string): any {
  const db = openFakeLedger(ledgerFile);
  try {
    return db.prepare('SELECT * FROM input_requests WHERE request_id = ?').get(requestId);
  } finally {
    db.close();
  }
}

let requestCounter = 0;

/** Mint a broker row AND its ledger row, both real, under the temp PA_HOME. */
function seedCard(opts: {
  tenantId?: string;
  provider?: string;
  status?: string;
  params?: Record<string, unknown>;
  expiresAt?: string;
} = {}): { requestId: string; taskId: string; tenantId: string } {
  const tenantId = opts.tenantId ?? 't-tenant01';
  const provider = opts.provider ?? 'agy';
  const taskId = `vi-task${String(++requestCounter).padStart(6, '0')}`;
  const requestId = `ir-link${String(requestCounter).padStart(6, '0')}`;
  const db = openFakeLedger(ledgerFile);
  try {
    db.prepare('INSERT OR IGNORE INTO tenants (tenant_id) VALUES (?)').run(tenantId);
    db.prepare('INSERT INTO tasks (task_id, tenant_id, state, conversation_id) VALUES (?,?,?,?)').run(
      taskId,
      tenantId,
      'awaiting_input',
      `cv-${taskId}`
    );
    db.prepare(
      "INSERT INTO input_requests (request_id, task_id, tenant_id, kind, prompt, params_json, status, created_at) VALUES (?,?,?,?,?,?,?,?)"
    ).run(
      requestId,
      taskId,
      tenantId,
      'secret',
      'Re-login needed for agy.',
      JSON.stringify(opts.params ?? {}),
      opts.status ?? 'pending',
      new Date().toISOString()
    );
  } finally {
    db.close();
  }
  const row: AuthRequestRow = {
    request_id: requestId,
    task_id: taskId,
    tenant_id: tenantId,
    shape: 'S3',
    provider,
    kind: 'secret',
    status: 'pending',
    created_at: new Date().toISOString(),
    expires_at: opts.expiresAt ?? new Date(Date.now() + 900_000).toISOString(),
    state: null,
    code_verifier: null,
    redirect_uri: null,
    auth_id: null,
    answer_pointer: null,
    delivered_at: null,
  };
  writeRow(row);
  return { requestId, taskId, tenantId };
}

/* ------------------------- run-state read helpers ------------------------ */
/* copied from pa/tests/auth-link-refresh.test.ts (lines ~206-236) */

/** Run-state reader reporting `active[provider]` exactly as given. */
function fakeRunState(active: RunState['active']): () => Promise<RunState> {
  return async () => ({ active, runs: [] });
}

/** A self-reliving snapshot: a record whose pid is THIS test process goes
 *  through the REAL `verifyRunLive`, whose second stage cross-checks the
 *  process tree. `process.pid` in the real snapshot carries the
 *  `node --test …` cmdline, which is NOT a `pa auth relogin` child — so an
 *  un-injected "live" record reads as a reused pid and every live case would
 *  fall to `starting`. Same pattern `auth-run-state.test.ts` uses. */
function selfReliveSnap(): RunSnapshotFn {
  return async () => new Map([[process.pid, { parentPid: 0, cmdline: 'node pa.js auth relogin --provider agy' }]]);
}

/** A snapshot that positively identifies pid `pid` as a foreign process — the
 *  AI-380 pid-reuse signature. `isAlive` is always told `true` alongside it. */
function foreignPidSnap(pid: number): RunSnapshotFn {
  return async () => new Map([[pid, { parentPid: 0, cmdline: 'svchost.exe' }]]);
}

/** …and the positive control for the same shape: the pid really IS a live
 *  `pa auth relogin` child, so the same `isAlive: () => true` must NOT reap. */
function reloginPidSnap(pid: number): RunSnapshotFn {
  return async () =>
    new Map([[pid, { parentPid: 0, cmdline: 'node pa.js auth relogin --provider agy' }]]);
}

const LIVE_URL = 'https://accounts.google.com/o/oauth2/auth?state=ROTATED-1&client_id=1';
const ROTATED_AT = '2026-09-29T00:00:00.000Z';

function liveRun(overrides: Partial<RunState['active'][string]> = {}): RunState['active'][string] {
  return {
    provider: 'agy',
    pid: process.pid,
    source: 'manual',
    started_at: new Date().toISOString(),
    auth_url: LIVE_URL,
    link_rotated_at: ROTATED_AT,
    ...overrides,
  };
}

/* ------------------------- scripted child + driver io -------------------- */
/* copied from pa/tests/auth-link-refresh.test.ts (lines ~583-714), with the
 * WP5 `clearRunLink`/`events` fields and ONE addition this file needs: the
 * copied fake had a no-op `notifyAttention`, so the push would have had to be
 * INFERRED from silence. The `notifies` array makes it observable. */

interface ScriptedChild extends ReloginChild {
  stdinWrites: string[];
}

function scriptedChild(opts: {
  lines: string[];
  exitCode?: number;
  exitOnWrite?: boolean;
}): ScriptedChild {
  const stdinWrites: string[] = [];
  let resolveWait: ((v: { code: number | null; signal: string | null }) => void) | undefined;
  const waitP = new Promise<{ code: number | null; signal: string | null }>((res) => {
    resolveWait = res;
  });
  return {
    stdinWrites,
    kill() {
      resolveWait?.({ code: null, signal: 'SIGTERM' });
    },
    writeStdin(text: string) {
      stdinWrites.push(text);
      if (opts.exitOnWrite) setImmediate(() => resolveWait?.({ code: opts.exitCode ?? 0, signal: null }));
    },
    wait: () => waitP,
    stdout: (async function* () {
      for (const l of opts.lines) {
        yield l;
        if (opts.exitOnWrite !== true) {
          setImmediate(() => resolveWait?.({ code: opts.exitCode ?? 0, signal: null }));
        }
      }
    })(),
  };
}

interface DriverIo extends ReloginIO {
  mints: any[];
  rotations: { requestId: string; url: string }[];
  closes: { requestId: string; mark: string }[];
  published: { provider: string; pid: number; url: string }[];
  /** Every `clearRunLink` the driver issued — the re-drive gap's un-publish,
   *  one per iteration. */
  clearedLinks: { provider: string; pid: number }[];
  /** Interleaving of the run's link lifecycle: `'publish'` per publishRunLink,
   *  `'clear'` per clearRunLink. The ORDER is the contract (a clear must land
   *  BETWEEN the previous publish and the next one), which separate counters
   *  cannot show. */
  events: string[];
  /** Every `notifyAttention` call the driver made — this file's push witness
   *  (F9). The copied fake had a no-op here, so without the recording the
   *  "fires exactly once" claim could only be inferred from silence. */
  notifies: { title: string; body: string; opts?: Record<string, unknown> }[];
  /** Every `signal` the driver handed to `waitRequest`, one per call. */
  waitSignals: (AbortSignal | undefined)[];
  /** Per-requestId queue of scripted `waitRequest` replies — the evergreen
   *  card is the SAME request id on every iteration, so "unanswered then
   *  answered" is expressible only as a sequence. */
  waitQueue: Record<string, any[]>;
}

const AGY_URL = 'https://accounts.google.com/o/oauth2/auth?client_id=abc';
const AGY_PROMPT = 'Or, paste the authorization code here and press Enter';

const AGY_PROFILE = {
  provider: 'agy',
  driver: 'stdin-answer' as const,
  shape: 'S3' as const,
  argv: ['agy'],
  url_re: 'https://[^\\s]+',
  prompt_re: 'paste the authorization code',
  redrive_max: 2,
};

/** Deps that pass every `maybeAutoRelogin` gate — each test overrides the one
 *  knob it flips (copied from `auth-auto-relogin.test.ts`). */
function passDeps(overrides: Partial<AutoReloginDeps> = {}): AutoReloginDeps {
  return {
    env: {},
    now: () => Date.now(),
    hour: () => 12,
    readState: async () => ({ active: {}, runs: [] }),
    pendingRequests: () => [],
    credProbe: () => 'stale',
    isAlive: () => false,
    repoRootFn: async () => 'C:/example repo',
    ...overrides,
  };
}

function driverIo(opts: { rotate: boolean }): DriverIo {
  const io: DriverIo = {
    mints: [],
    rotations: [],
    closes: [],
    published: [],
    clearedLinks: [],
    events: [],
    notifies: [],
    waitSignals: [],
    waitQueue: {},
    now: () => Date.now(),
    async notifyAttention(title: string, body: string, notifyOpts?: Record<string, unknown>) {
      io.notifies.push({ title, body, opts: notifyOpts });
      return { ok: true };
    },
    readSecretAnswer: () => '',
    setEnvSecret: () => {},
    deliverAnswer: async () => {},
    spawnInteractive: () => {
      throw new Error('spawnInteractive is replaced per-test');
    },
    async mintRequest(input: any) {
      io.mints.push(input);
      return {
        requestId: `ir-drv${String(io.mints.length).padStart(4, '0')}`,
        taskId: 'vi-task-drv',
        tenantId: 't-tenant01',
        expiresAt: new Date(Date.now() + 900_000).toISOString(),
        conversationId: 'cv-drv',
      };
    },
    async updateRequestAuthUrl(requestId: string, url: string) {
      io.rotations.push({ requestId, url });
      return { status: 'pending', changed: opts.rotate };
    },
    async publishRunLink(provider: string, pid: number, url: string) {
      io.published.push({ provider, pid, url });
      io.events.push('publish');
    },
    async clearRunLink(provider: string, pid: number) {
      io.clearedLinks.push({ provider, pid });
      io.events.push('clear');
    },
    async waitRequest(requestId: string, _timeoutSeconds?: number, waitOpts?: { signal?: AbortSignal }) {
      io.waitSignals.push(waitOpts?.signal);
      const queued = io.waitQueue[requestId];
      if (queued !== undefined && queued.length > 0) return queued.shift();
      // Unscripted: a SHORT ref'd timer, so a child that exits on its own
      // (setImmediate ≈ 0 ms) always wins the driver's Promise.race.
      return new Promise((res) => {
        setTimeout(() => res({ status: 'timeout' }), 15);
      });
    },
    async closeRequest(requestId: string, mark: 'answered' | 'expired') {
      io.closes.push({ requestId, mark });
    },
  } as unknown as DriverIo;
  return io;
}

/* ------------------------- console capture + temp home ------------------- */
/* console-capture hooks copied from pa/tests/auth-relogin.test.ts */

let dir: string;
let logs: string[];
let errs: string[];
let originalLog: typeof console.log;
let originalError: typeof console.error;

beforeEach(async () => {
  dir = await createTempPaHome();
  mkdirSync(join(dir, 'voice-inbox'), { recursive: true });
  ledgerFile = join(dir, 'voice-inbox', 'ledger.sqlite');
  requestCounter = 0;
  mintTaskSeq = 0;
  mintRequestSeq = 0;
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

/* ============================ F1 — family resolution ====================== */

describe('F1 — credential-family resolution is the single run-key source', () => {
  it('the seeded gemini family resolves each member onto itself, and a familyless CLI onto itself', () => {
    // CAN-FAIL: `familyDriverFor`/`runKeyFor` did not exist pre-wave — this
    // file would not even load.
    assert.equal(familyDriverFor('agy'), 'agy', 'the driver resolves to itself (the idempotent case)');
    assert.equal(runKeyFor('agy'), 'agy');
    // claude has NO credential_family: it keeps member behavior unchanged.
    assert.equal(familyDriverFor('claude'), undefined);
    assert.equal(runKeyFor('claude'), 'claude');
    // Every other seed is familyless too — one family, two members.
    assert.equal(familyDriverFor('codex'), undefined);
    assert.equal(familyDriverFor('devin'), undefined);
    assert.equal(familyDriverFor('zclaude'), undefined);
    // An unknown provider has no family either — `runKeyFor` still returns a
    // usable key so a caller can never end up with `undefined` as a map key.
    assert.equal(runKeyFor('nosuchcli'), 'nosuchcli');
  });

  it('a LEARNED row can drive its family, and a learned local-only driver row cannot', () => {
    const learnedAt = new Date().toISOString();
    // `famx`: `myx` is a plain member, `mydrv` is the family driver. Both are
    // real `upsertProfile` round-trips, so the merge direction
    // (`row.x ?? seed?.x`) is exercised through the production writer.
    upsertProfile('myx', {
      shape: 'S3',
      command: 'x',
      driver: 'stdin-answer',
      credential_family: 'famx',
      learned_at: learnedAt,
    });
    upsertProfile('mydrv', {
      shape: 'S3',
      command: 'x',
      driver: 'stdin-answer',
      credential_family: 'famx',
      family_driver: true,
      learned_at: learnedAt,
    });
    assert.equal(familyDriverFor('myx'), 'mydrv', 'the learned driver row drives the learned family');
    assert.equal(runKeyFor('myx'), 'mydrv');

    // `famx2`: the ONLY row flagged `family_driver` is `local-only`, so the
    // family is undrivable and every caller must fall back to member
    // behavior rather than rewrite onto a flow that cannot run.
    upsertProfile('myx2', {
      shape: 'S3',
      command: 'x',
      driver: 'stdin-answer',
      credential_family: 'famx2',
      learned_at: learnedAt,
    });
    upsertProfile('mydrv2', {
      shape: 'S4',
      command: 'x',
      driver: 'local-only',
      credential_family: 'famx2',
      family_driver: true,
      learned_at: learnedAt,
    });
    assert.equal(familyDriverFor('myx2'), undefined, 'a local-only driver row is not drivable');
    assert.equal(runKeyFor('myx2'), 'myx2', 'so the member keys its own run');

    // The learned `driver` makes the row RESOLVABLE at all (a driverless
    // learned row with no seed resolves to `undefined`), which is why the
    // resolvers above see the family fields rather than nothing.
    assert.equal(resolveCliAuthProfile('myx')?.credential_family, 'famx');
    assert.equal(resolveCliAuthProfile('mydrv')?.family_driver, true);
  });
});

/* ================= F5 — the auto-trigger spawns agy, names the worker ======== */

describe('F5 — the auto-trigger spawns ONE agy run, and names the worker', () => {
  it('a live agy run refuses a second auto spawn', async () => {
    const liveRec = {
      provider: 'agy',
      pid: 60_001,
      source: 'auto' as const,
      started_at: new Date().toISOString(),
    };
    const liveState: RunState = { active: { agy: liveRec }, runs: [] };
    // The holder is positively identified as a `pa auth relogin` child, so
    // this is a real `run-active`, not a reap.
    const deps = () =>
      passDeps({ readState: async () => liveState, isAlive: () => true, snapshotFn: reloginPidSnap(60_001) });

    const res = await maybeAutoRelogin('agy', deps());
    assert.deepEqual(res, { spawned: false, reason: 'run-active' });
  });

  it('a dead holder releases the gate, and the spawn argv names the driver', async () => {
    const captured: string[][] = [];
    const deps = passDeps({
      readState: async () => ({
        active: {
          agy: {
            provider: 'agy',
            pid: 60_001,
            source: 'auto' as const,
            started_at: new Date().toISOString(),
          },
        },
        runs: [],
      }),
      isAlive: () => false,
      spawnFn: (_0: string, argv: string[]) => {
        captured.push(argv);
        return { pid: 4242, unref() {} };
      },
    });

    const res = await maybeAutoRelogin('agy', deps);
    assert.equal(res.spawned, true, 'a dead holder never holds the family slot');
    const argv = captured[0] ?? [];
    // CAN-FAIL: `--requested-by` did not exist pre-wave — argv.indexOf is -1
    // and the run record could never name who asked.
    const requestedByIdx = argv.indexOf('--requested-by');
    assert.notEqual(requestedByIdx, -1, `argv missing --requested-by: ${JSON.stringify(argv)}`);
    assert.equal(argv[requestedByIdx + 1], 'agy', 'the triggering worker is recorded');
    const providerIdx = argv.indexOf('--provider');
    assert.notEqual(providerIdx, -1, `argv missing --provider: ${JSON.stringify(argv)}`);
    assert.equal(argv[providerIdx + 1], 'agy', 'the spawned child runs the FAMILY DRIVER');
    assert.equal(argv[argv.indexOf('--source') + 1], 'auto');
  });
});

/* ============ F6/F7/F8 — the AI-380 reap at all THREE readers ============= */

describe('F6/F7/F8 — a REUSED pid is reaped at acquire, auto and tap-time', () => {
  it('F6 acquireRun reaps a live-looking record whose pid is a foreign process', async () => {
    // Seed a record whose pid is 60_001 with a FRESH started_at. The seed
    // acquire cannot verify anything (no existing record), so this is the
    // production shape of the stale `active` entry AI-380 is about.
    const seeded = await acquireRun('agy', { pid: 60_001, source: 'manual' });
    assert.equal(seeded.ok, true);
    assert.equal((await readRunState()).active['agy']?.pid, 60_001);

    const res = await acquireRun(
      'agy',
      { pid: process.pid, source: 'manual' },
      { isAlive: () => true, snapshotFn: foreignPidSnap(60_001) }
    );

    // CAN-FAIL: pre-wave `acquireRun` had no reap arm — it returned
    // `{ok:false, reason:'busy'}` and a `svchost.exe` inherited pid held the
    // gemini family's only sign-in slot forever.
    assert.equal(res.ok, true, 'a reused pid must not hold the slot');
    const rec = (await readRunState()).active['agy'];
    assert.equal(rec?.pid, process.pid, 'the record is REPLACED by the real holder, not merged');
  });

  it('F6b the reap needs positive evidence — a genuine relogin child still refuses', async () => {
    // The control that proves F6 is a check and not a certificate: identical
    // `isAlive: () => true`, identical fresh record, only the snapshot differs.
    const seeded = await acquireRun('agy', { pid: 60_002, source: 'manual' });
    assert.equal(seeded.ok, true);

    const res = await acquireRun(
      'agy',
      { pid: process.pid, source: 'manual' },
      { isAlive: () => true, snapshotFn: reloginPidSnap(60_002) }
    );
    assert.equal(res.ok, false, 'a real pa auth relogin child is NOT reaped');
    assert.equal((res as { reason: string }).reason, 'busy');
    assert.equal((await readRunState()).active['agy']?.pid, 60_002, 'the live holder record survives intact');
  });

  it('F7 the auto-trigger pass-2 filter reaps the same reused pid and spawns', async () => {
    const captured: string[][] = [];
    const res = await maybeAutoRelogin(
      'agy',
      passDeps({
        isAlive: () => true,
        readState: async () => ({
          active: {
            agy: {
              provider: 'agy',
              pid: 60_001,
              source: 'auto' as const,
              started_at: new Date().toISOString(),
            },
          },
          runs: [],
        }),
        snapshotFn: foreignPidSnap(60_001),
        spawnFn: (_0: string, argv: string[]) => {
          captured.push(argv);
          return { pid: 4242, unref() {} };
        },
      })
    );

    // CAN-FAIL: pass-2 used the bare `isRunLive`, which sees `isAlive: true`
    // and a fresh `started_at` ⇒ `{spawned:false, reason:'run-active'}`.
    assert.equal(res.spawned, true, 'a reused pid must not hold the auto gate either');
    assert.equal(captured.length, 1);
  });

  it('F8 the tap-time reader never serves a reused run’s URL', async () => {
    const { requestId } = seedCard({ provider: 'agy' });
    const spawns: string[] = [];
    const res = await refreshAuthLink(
      requestId,
      {
        readRunState: fakeRunState({ agy: liveRun({ pid: 60_001, auth_url: LIVE_URL }) }),
        isAlive: () => true,
        snapshotFn: foreignPidSnap(60_001),
        spawnAutoRelogin: async (p) => {
          spawns.push(p);
          return true;
        },
      },
      testDeps()
    );

    // CAN-FAIL: the bare `isRunLive` said live, so the reader answered
    // `refreshed` WITH `LIVE_URL` — a link bound to a PKCE verifier whose child
    // died with the run, rotated into the operator's card. `starting` is the
    // honest answer and `params_json` must never gain the URL.
    assert.deepEqual(res, { ok: true, status: 'starting' });
    assert.deepEqual(spawns, ['agy'], "a reused pid releases the slot, so the card's own provider restarts");
    assert.equal(
      JSON.parse(readLedgerRow(requestId).params_json).auth_url,
      undefined,
      "the dead run's link never reaches the card"
    );
  });
});

/* ========================== F9 — the proactive push ====================== */

describe('F9 — the first completable card fires exactly ONE phone push', () => {
  it('a two-iteration stdin-answer run pushes once, with the push opts pinned', async () => {
    const io = driverIo({ rotate: true });
    const child1 = scriptedChild({ lines: [AGY_URL, AGY_PROMPT, 'timed out'], exitCode: 1 });
    const child2 = scriptedChild({ lines: [AGY_URL + '&i=2', AGY_PROMPT], exitOnWrite: true, exitCode: 0 });
    const queue = [child1, child2];
    io.spawnInteractive = (() => queue.shift()) as ReloginIO['spawnInteractive'];
    // WP12 (AI-390) poll cadence: after the expiry beats the race, the
    // driver's re-drive hold polls the live card TWICE (code-window
    // remainder, then the backoff step) before iteration 2's race. The two
    // immediate 'timeout' entries are those hold slots — an immediate reply
    // in a race slot would win the race and end the run, so a driver that
    // loses the hold (reverts to immediate respawn) goes red here.
    io.waitQueue['ir-drv0001'] = [
      new Promise((res) => setTimeout(() => res({ status: 'expired' }), 40)),
      { status: 'timeout' },
      { status: 'timeout' },
      { status: 'answered', kind: 'secret', value: 'pasted-code' },
    ];

    const outcome = await runRelogin(AGY_PROFILE as any, io, {});

    assert.equal(outcome.status, 'completed', `errs: ${errs.join('\n')}`);
    assert.equal(io.mints.length, 1, 'ONE card for the whole run — the rotation never re-mints');

    // CAN-FAIL: pre-wave there were ZERO notifyAttention calls on this path;
    // the card existed and nothing ever woke the phone.
    assert.equal(io.notifies.length, 1, 'the push is ONCE per run, not once per iteration');
    assert.equal(io.notifies[0].title, 'Sign-in needed — agy');
    assert.equal(io.notifies[0].body, 'Tap to open the sign-in card and finish it.');
    assert.equal(io.notifies[0].opts?.webPush, true, 'the whole point is the phone push');
    assert.equal(io.notifies[0].opts?.pwaCard, false, 'the input_request row IS the card — a pwa card is duplicate inbox junk');
    assert.equal(io.notifies[0].opts?.quiet, true, 'quiet keeps notifyAttention’s result line off the one-JSON-line stdout');
    assert.equal(io.notifies[0].opts?.pushUrl, './#c=cv-drv', 'the tap deep-links the card’s own conversation');

    // The D1 half: the BROKER’s own per-mint notify is suppressed on every
    // mint, or the push above would double-fire (and every fallback remint
    // would re-push).
    assert.ok(io.mints.length > 0, 'a mint really happened');
    for (const [i, mint] of io.mints.entries()) {
      assert.equal(mint.notify, false, `mint ${i} must carry the suppression flag`);
    }
    // `source` is never consulted: a manual run pushes. The auto arm is the
    // same code path (asserted by the argv witness in F5 plus this file's
    // shared driver call), so an automated run pushes too.
  });

  it('a token-env run pushes once too, titled for its own provider', async () => {
    const io = driverIo({ rotate: true });
    io.waitQueue['ir-drv0001'] = [{ status: 'answered', kind: 'secret', value: 'zhipu-key' }];
    const zclaude = {
      provider: 'zclaude',
      driver: 'token-env' as const,
      shape: 'S4' as const,
      env_var: 'ZHIPU_API_KEY',
    };

    const outcome = await runRelogin(zclaude as any, io, {});

    assert.equal(outcome.status, 'completed', `errs: ${errs.join('\n')}`);
    assert.equal(io.notifies.length, 1);
    assert.equal(io.notifies[0].title, 'Sign-in needed — zclaude', 'the title is per-provider, never hardcoded to agy');
    assert.equal(io.notifies[0].opts?.pushUrl, './#c=cv-drv');
    assert.equal(io.mints[0].notify, false);
    // The positive arm of "exactly once": a SECOND, independent run pushes
    // again — the dedup key is the RUN, not some global one-shot.
    const io2 = driverIo({ rotate: true });
    io2.waitQueue['ir-drv0001'] = [{ status: 'answered', kind: 'secret', value: 'zhipu-key-2' }];
    const second = await runRelogin(zclaude as any, io2, {});
    assert.equal(second.status, 'completed');
    assert.equal(io2.notifies.length, 1, 'a second run pushes its own once');
  });

  it('a device-flow run pushes once, from inside the re-entry-guarded mint', async () => {
    const io = driverIo({ rotate: true });
    const child = scriptedChild({
      lines: ['https://auth.openai.com/codex/device', 'OpenAI device code: TOHS-6LVK1'],
      exitCode: 0,
    });
    io.spawnInteractive = (() => child) as ReloginIO['spawnInteractive'];
    const codex = {
      provider: 'codex',
      driver: 'device-flow' as const,
      shape: 'S2' as const,
      argv: ['codex', 'login', '--device-auth'],
      url_re: 'https://auth\\.openai\\.com/codex/device',
      code_re: '\\b[A-Z0-9]{4}-[A-Z0-9]{5}\\b',
    };

    const outcome = await runRelogin(codex as any, io, {});

    assert.equal(outcome.status, 'completed', `errs: ${errs.join('\n')}`);
    assert.equal(io.mints.length, 1);
    assert.equal(io.notifies.length, 1, 'mintOnce is re-entry-guarded, so the push is once by construction');
    assert.equal(io.notifies[0].title, 'Sign-in needed — codex');
    assert.equal(io.mints[0].notify, false);
  });
});

/* ============================ F10 — the tap gap ========================= */

describe('F10 — the re-drive gap: clear lands between two publishes', () => {
  it('a clearRunLink lands after publish 1 and before publish 2, and the gap answers `starting`', async () => {
    const io = driverIo({ rotate: true });
    const child1 = scriptedChild({ lines: [AGY_URL, AGY_PROMPT, 'timed out'], exitCode: 1 });
    const child2 = scriptedChild({ lines: [AGY_URL + '&i=2', AGY_PROMPT], exitOnWrite: true, exitCode: 0 });
    const queue = [child1, child2];
    io.spawnInteractive = (() => queue.shift()) as ReloginIO['spawnInteractive'];
    // WP12 (AI-390) poll cadence: the re-drive hold polls the card twice
    // (window remainder + backoff) between the expiry and iteration 2's
    // race — see the pushes-once test above for the discrimination note.
    io.waitQueue['ir-drv0001'] = [
      new Promise((res) => setTimeout(() => res({ status: 'expired' }), 40)),
      { status: 'timeout' },
      { status: 'timeout' },
      { status: 'answered', kind: 'secret', value: 'pasted-code' },
    ];

    const outcome = await runRelogin(AGY_PROFILE as any, io, {});

    assert.equal(outcome.status, 'completed', `errs: ${errs.join('\n')}`);
    assert.deepEqual(io.events.filter((e) => e === 'publish').length, 2, 'two iterations, two published URLs');
    assert.ok(io.clearedLinks.length >= 1, 'the driver un-publishes before re-spawning');

    // CAN-FAIL: pre-wave `clearRunLink` did not exist on the seam, so there
    // is NO clear event at all and a tap in the gap is handed iteration 1's
    // dead URL.
    //
    // DEVIATION from the spec's literal text, deliberately: spec §1 WP6 F10
    // reads `io.events.indexOf('publish') < io.events.indexOf('clear')`, which
    // is UNSATISFIABLE against the landed driver. The clear is issued at the
    // LOOP TOP (spec deviation D9, so one site covers every re-drive path),
    // which means iteration 0's defined no-op clear is the FIRST event —
    // before any publish. `auth-link-refresh.test.ts` pins exactly this
    // semantic shape for exactly this reason and says so in-file. The
    // contract that actually matters is "a clear lands BETWEEN publish 1 and
    // publish 2", asserted below; the next assertion pins the loop-top fact
    // so the offset can never silently change.
    const firstPublish = io.events.indexOf('publish');
    const clearAfterFirst = io.events.indexOf('clear', firstPublish);
    assert.ok(
      firstPublish !== -1 && clearAfterFirst !== -1 && clearAfterFirst < io.events.lastIndexOf('publish'),
      `a clear must land between publish 1 and publish 2 — got ${JSON.stringify(io.events)}`
    );
    assert.equal(io.events[0], 'clear', "iteration 0's defined no-op clear really does come first (loop-top placement)");
    assert.deepEqual(
      io.clearedLinks.map((c) => [c.provider, c.pid]),
      [
        ['agy', process.pid],
        ['agy', process.pid],
      ],
      'one un-publish per iteration, holder-only'
    );

    // The CONSUMER half: the state a reader sees in the gap. The driver's io
    // is a fake (its publish/clear do not touch the run-state file), so the
    // gap is reproduced exactly as `clearRunLink` leaves it — `active['agy']`
    // present and live, with no `auth_url`/`link_rotated_at`.
    const { requestId } = seedCard({ provider: 'agy' });
    const spawns: string[] = [];
    const res = await refreshAuthLink(
      requestId,
      {
        readRunState: fakeRunState({ agy: liveRun({ auth_url: undefined, link_rotated_at: undefined }) }),
        snapshotFn: selfReliveSnap(),
        spawnAutoRelogin: async (p) => {
          spawns.push(p);
          return true;
        },
      },
      testDeps()
    );

    assert.deepEqual(res, { ok: true, status: 'starting' });
    assert.deepEqual(spawns, [], 'the gap must never start a SECOND run over the live one');
    assert.equal(readLedgerRow(requestId).status, 'pending', 'the card is untouched while the gap closes');
    assert.equal(JSON.parse(readLedgerRow(requestId).params_json).auth_url, undefined);
  });
});

/* ========================= F11 — the learn round-trip =================== */

describe('F11 — `pa auth learn` learns a family, driver flag and auto flag', () => {
  it('the three family flags round-trip through the store AND the resolver', async () => {
    const code = await authCommand(
      [
        'learn',
        '--provider', 'famprobe',
        '--shape', 'S3',
        '--command', 'x',
        '--credential-family', 'famz',
        '--family-driver',
        '--auto-relogin',
      ],
      testDeps()
    );

    // CAN-FAIL: the three flags did not exist pre-wave, so
    // `parseFlags` reported them as unknown ⇒ exit 2.
    assert.equal(code, 0, `errs: ${errs.join('\n')}`);

    const row = loadProfiles()['famprobe'];
    assert.ok(row, 'the row was written');
    assert.equal(row.credential_family, 'famz');
    assert.equal(row.family_driver, true);
    assert.equal(row.auto_relogin, true);

    // The resolver half needs a row that describes a DRIVER: `resolveCliAuthProfile`
    // returns `undefined` for a driverless learned row with no seed, so the
    // merge direction (`row.x ?? seed?.x`) is only observable on a driver row.
    assert.equal(
      resolveCliAuthProfile('famprobe'),
      undefined,
      'a driverless learned row with no seed resolves to nothing — that is why the driver rows below exist'
    );
    const drv = await authCommand(
      [
        'learn',
        '--provider', 'famdrv',
        '--shape', 'S3',
        '--command', 'y',
        '--driver', 'stdin-answer',
        '--credential-family', 'famz',
        '--auto-relogin',
      ],
      testDeps()
    );
    assert.equal(drv, 0, `errs: ${errs.join('\n')}`);
    const resolved = resolveCliAuthProfile('famdrv');
    assert.equal(resolved?.credential_family, 'famz', 'the resolved row exposes the family');
    assert.equal(resolved?.auto_relogin, true, 'and the auto flag');
    assert.equal(resolved?.family_driver, undefined, 'a non-driver row carries no driver flag');
    // `famdrv` is not yet drivable: the only `family_driver: true` row in famz
    // is `famprobe`, which is driverless and therefore undrivable.
    assert.equal(familyDriverFor('famdrv'), undefined, 'a driverless `family_driver` row cannot drive');

    // Promote `famprobe` to a real driver row (`upsertProfile` supersedes whole
    // rows, so the family flags are re-declared on the promoting learn).
    const promote = await authCommand(
      [
        'learn',
        '--provider', 'famprobe',
        '--shape', 'S3',
        '--command', 'x',
        '--driver', 'stdin-answer',
        '--credential-family', 'famz',
        '--family-driver',
        '--auto-relogin',
      ],
      testDeps()
    );
    assert.equal(promote, 0, `errs: ${errs.join('\n')}`);
    const promoted = resolveCliAuthProfile('famprobe');
    assert.equal(promoted?.credential_family, 'famz', 'the resolved row exposes the family');
    assert.equal(promoted?.family_driver, true, 'and the driver flag');
    assert.equal(promoted?.auto_relogin, true, 'and the auto flag');
    assert.equal(promoted?.driver, 'stdin-answer');
    // …and the learned family is now drivable, end-to-end through `learn`.
    assert.equal(familyDriverFor('famdrv'), 'famprobe');
    assert.equal(runKeyFor('famdrv'), 'famprobe');
  });

  it('a bad family name and an orphan --family-driver are both exit 2', async () => {
    const orphan = await authCommand(
      ['learn', '--provider', 'badorphan', '--shape', 'S3', '--command', 'x', '--family-driver'],
      testDeps()
    );
    assert.equal(orphan, 2);
    assert.ok(
      errs.some((l) => l.includes('--family-driver requires --credential-family')),
      `stderr: ${JSON.stringify(errs)}`
    );
    // Nothing was written — a rejected learn must not leave a half row.
    assert.equal(loadProfiles()['badorphan'], undefined);

    errs.length = 0;
    const upper = await authCommand(
      ['learn', '--provider', 'badupper', '--shape', 'S3', '--command', 'x', '--credential-family', 'FAMZ'],
      testDeps()
    );
    assert.equal(upper, 2);
    assert.ok(
      errs.some((l) => l.includes('--credential-family')),
      `stderr: ${JSON.stringify(errs)}`
    );
    assert.equal(loadProfiles()['badupper'], undefined);
  });
});

/* ============================ F12 — the --wait join ===================== */

describe('F12 — `--wait` joins the live family run instead of exiting 3', () => {
  it('joins, waits out one poll, and reports the holder’s OWN terminal row with exit 0', async () => {
    const pid = 5150;
    const holder = holderStub(pid);
    // A SIBLING run's terminal row sits in the same state file, on the same
    // poll — reading it instead of the joined holder's would report a
    // perfectly-plausible wrong outcome (D10).
    const sibling: RunState['runs'][number] = { ...holderStub(9999), status: 'failed' };
    const state0: RunState = { active: { agy: holder }, runs: [sibling] };
    const state1: RunState = {
      active: {},
      runs: [sibling, { ...holder, status: 'completed', ended_at: new Date().toISOString() }],
    };
    let calls = 0;

    let driverCalls = 0;
    const deps: Partial<AuthCommandDeps> = {
      ...testDeps(),
      acquireRunFn: async () => ({ ok: false as const, reason: 'busy' as const, holder }),
      readRunStateFn: async () => (calls++ === 0 ? state0 : state1),
      isAlive: () => true,
      snapshotFn: reloginPidSnap(pid),
      runReloginFn: async () => {
        driverCalls++;
        return { status: 'completed' } as Record<string, unknown>;
      },
      finishRunFn: async () => {},
    };

    const code = await authCommand(['relogin', '--provider', 'agy', '--wait'], deps);

    // CAN-FAIL: `--wait` is an unknown flag pre-wave ⇒ `parseFlags` rejects it
    // ⇒ exit 2 with a usage block, no polling at all.
    assert.equal(code, 0, `errs: ${JSON.stringify(errs)}`);
    assert.equal(calls, 2, 'the join polled once, found it still live, then found it over');
    assert.equal(driverCalls, 0, 'the join runs NO driver — it took no slot and started nothing');
    assert.equal(logs.length, 1, 'exactly ONE JSON line on stdout (the one-line contract holds on the join too)');
    const parsed = JSON.parse(logs[0]);
    assert.equal(parsed.status, 'completed', 'the joined holder’s own row, not the sibling’s `failed`');
    assert.equal(parsed.ok, true);
    assert.equal(parsed.joined, true);
    assert.equal(parsed.provider, 'agy');
    assert.ok(
      errs.some((l) => l.includes('another relogin run is active for agy')),
      'the busy line still prints — the join is an addition, not a replacement'
    );
  });

  it('a holder that never ends times out on its own deadline, exit 4', async () => {
    const pid = 5150;
    const holder: RunState['active'][string] = {
      provider: 'agy',
      pid,
      source: 'manual',
      started_at: new Date().toISOString(),
    };
    let polls = 0;
    const deps: Partial<AuthCommandDeps> = {
      ...testDeps(),
      acquireRunFn: async () => ({ ok: false as const, reason: 'busy' as const, holder }),
      readRunStateFn: async () => {
        polls++;
        return { active: { agy: holder }, runs: [] };
      },
      isAlive: () => true,
      snapshotFn: reloginPidSnap(pid),
      finishRunFn: async () => {},
    };

    const code = await authCommand(
      ['relogin', '--provider', 'agy', '--wait', '--timeout', '0.05'],
      deps
    );

    // CAN-FAIL: same unknown flag ⇒ exit 2, and with `--timeout 0.05` reaching
    // the driver it would have meant something else entirely.
    assert.equal(code, 4, `errs: ${JSON.stringify(errs)}`);
    assert.ok(polls >= 2, `the deadline is checked AFTER a poll, not before the first one (polls=${polls})`);
    assert.equal(logs.length, 1);
    assert.deepEqual(JSON.parse(logs[0]), {
      ok: false,
      status: 'timeout',
      provider: 'agy',
      joined: true,
    });
  });

  it('a holder that dies without a terminal row is reported honestly, not as someone else’s outcome', async () => {
    const pid = 5150;
    const holder: RunState['active'][string] = {
      provider: 'agy',
      pid,
      source: 'manual',
      started_at: new Date().toISOString(),
    };
    const other = { provider: 'agy', pid: 4242, source: 'manual' as const, started_at: new Date().toISOString(), status: 'completed' };
    let calls = 0;
    const deps: Partial<AuthCommandDeps> = {
      ...testDeps(),
      acquireRunFn: async () => ({ ok: false as const, reason: 'busy' as const, holder }),
      readRunStateFn: async (): Promise<RunState> =>
        calls++ === 0 ? { active: { agy: holder }, runs: [other] } : { active: {}, runs: [other] },
      isAlive: () => true,
      snapshotFn: reloginPidSnap(pid),
      finishRunFn: async () => {},
    };

    const code = await authCommand(['relogin', '--provider', 'agy', '--wait'], deps);

    assert.equal(code, 4);
    assert.deepEqual(JSON.parse(logs[0]), {
      ok: false,
      status: 'failed',
      error: 'holder exited without finishing',
      provider: 'agy',
      joined: true,
    });
  });
});

/** A holder record stub for the join tests (id-free, so it can be spread). */
function holderStub(pid: number): RunState['active'][string] {
  return {
    provider: 'agy',
    pid,
    source: 'manual',
    started_at: new Date().toISOString(),
  };
}

/* =================== F13 — the quiet / stdout discipline ================== */

describe('F13 — the local-only arm keeps the one-JSON-line stdout contract', () => {
  it('runLocalOnly prints exactly one JSON line and notifies quietly', async () => {
    const io = driverIo({ rotate: true });

    // mock a non-registry local-only profile row inline.
    const localOnlyProf: CliAuthProfile = {
      provider: 'local-test',
      driver: 'local-only',
      shape: 'S4',
      argv: undefined,
      notes: 'local-test: no OS keyring credential in this deployment',
    };
    const outcome = await runRelogin(localOnlyProf, io, {});

    assert.equal(outcome.status, 'local_only');
    // CAN-FAIL: the inner notify opts carried `quiet: false`, and
    // `notifyAttention` prints its own info result line under it — a SECOND
    // stdout line on a path whose contract is exactly one JSON line. (On this
    // fake the call does not print, so the pinning assertion is the recorded
    // `opts.quiet` below; the pollution it prevents is real-path behaviour.)
    assert.equal(logs.length, 1, `stdout must be the outcome line and nothing else: ${JSON.stringify(logs)}`);
    assert.equal(JSON.parse(logs[0]).status, 'local_only');
    for (const line of logs) {
      assert.ok(!line.includes('[INFO]'), `no notify result line may reach stdout: ${line}`);
      assert.doesNotThrow(() => JSON.parse(line), `every stdout line must be the JSON contract: ${line}`);
    }

    assert.equal(io.notifies.length, 1, 'the operator is still told (the OUTER opts.quiet gate decides that)');
    assert.equal(io.notifies[0].opts?.quiet, true);
    assert.equal(io.notifies[0].opts?.pwaCard, false, 'no completable widget exists on this path');
    assert.match(io.notifies[0].title, /local-test/);
    // The positive arm of "no push on the local-only path": the proactive
    // sign-in push belongs to the completable flows only, and this run minted
    // nothing.
    assert.deepEqual(io.mints, []);
    assert.equal(io.notifies[0].title.startsWith('Sign-in needed'), false, 'local-only is not a completable sign-in');
  });
});
