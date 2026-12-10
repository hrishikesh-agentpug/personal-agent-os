/**
 * WP-D16a unified-engine E2E (phase-D spec §4.19, cases U1–U5) — the WHOLE
 * wired pwa chain on the unified lane engine: the real pa-core thread store
 * (`<viDir>/lane-threads/<key>.json`), the real pwa-thread adapter + steer +
 * migration, the real ledger and the real python worker scripts on a hermetic
 * scratch PA_HOME. Only the LLM
 * worker is faked — a subprocess driver that runs the REAL route_task.py /
 * task_telemetry.py / task_complete.py scripts the injection text names.
 *
 * Harness copied from channel-engine-e2e.test.ts (makeFixture, pinEnv — with
 * the unified env added, writeConfig, MAIN_CHANNELS, writeRegistry, queueLines,
 * waitFor, runPy, expectPyOk, makeSurface, engineDeps, jobText, taskState);
 * makeDriver is a driver WITH the killed-never-completes guard, per-resource
 * holds and the live census that U2/U3 need.
 *
 *   U1  arm-1 steps a–b of channel-engine-e2e (create → the drain's route
 *       gate places it on 0_5 → complete) — the records live in lane-threads/,
 *       the legacy lane store never appears, the claims log sees the claim;
 *   U2  CS2 (serial; root R held running; F1, F2 routed) — ONE batched dispatch
 *       after R completes, both follow-ups carrying the landing marker;
 *   U3  CS3 (serial; R running with its ledger dispatch id; F `interrupt`) —
 *       never two live driver jobs for the conversation, the restart rides the
 *       SAME resource `pwa-0_5-th1`, R ends `cancelled` with `redirected_by`;
 *   U4  a queued record cancelled by a `kind:"cancel"` line with NO
 *       worker_resource — purge only, the driver never saw the job;
 *   U5  seeded `lane-threads/0_5.json` (running t-1 + queued t-2) — restart
 *       adoption: t-1 cancelled with the §2.5 T1 lastError, t-2 dispatched on
 *       pwa-0_5-th2, the adoption warn names the dropped record.
 *
 * Hermeticity: process.env.PA_HOME is pinned to the scratch dir, so every REAL
 * pa/dist module reads the scratch home. stopWorkerByResource/listWorkerPids
 * are spied (the real ones read the live worker-pids registry and could kill
 * real processes); loadSecrets is stubbed to {}. The thread store's module
 * config and lock chains are reset in every test's finally.
 */

// Bind the process-wide SQLite driver BEFORE any pa module loads (side-effect import, first in the file, so it
// evaluates first). This suite mixes the vi ledger (fx.db) with pa modules and python helpers on one WAL file;
// two better-sqlite3 copies in one process split the WAL on POSIX (macOS/Linux) because a close by one copy drops
// the other's locks. Without the runner's --import preload (a bare `node --test dist/tests/<file>`) the helpers
// then stop seeing fx.db's writes. See src/sqlite-driver.ts and src/tests/test-env-setup.ts.
import './test-env-setup.js';
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import Database from 'better-sqlite3';
import { execFile } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { startChannelEngine, loadEnginePa, type PaSurface } from '../channel-engine.js';
import type { FollowupEngine } from '../followup-engine.js';
import type { LaneDispatch } from '../lane-executor.js';
import { appendRouteEntry } from '../bridge-writer.js';
import { openLedger, upsertTenant, createTask, tenantIdForTelegramUser } from '../ledger.js';
import {
  STEER_PREFIX_INTERRUPT,
} from '../../../../pa/dist/src/lib/voice-inbox-entries.js';
import {
  drainRouteQueue,
  type RouteQueueEntry,
} from '../../../../pa/dist/src/lib/route-queue-drain.js';

const threadStore = await import('../../../../pa/dist/src/lib/lane-engine/thread-store.js');
const laneExecutor = await import('../../../../pa/dist/src/lib/lane-engine/executor.js');

// dist/tests/<file>.js → repo root is four segments up (same result under
// src/tests/ for a source-run suite).
const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..', '..', '..', '..');
const SCRIPTS_DIR = join(REPO_ROOT, 'projects', 'voice-inbox', 'scripts');
const TENANT_ID = tenantIdForTelegramUser(42);
const LANE = '0_5';

/** §2.5 T1 — the pwa restart-drop `lastError` (byte-exact). */
const T1_LAST_ERROR =
  'restart-dropped: voice-inbox server restarted mid-run — the placement fallback re-delivers';

// ---------------------------------------------------------------------------
// Fixture + env helpers (copied from channel-engine-e2e.test.ts; pinEnv gains
// the unified engine env)
// ---------------------------------------------------------------------------

interface Fixture {
  dir: string;
  viDir: string;
  tgQueue: string;
  pwaQueue: string;
  db: Database.Database;
  cleanup: () => void;
}

function makeFixture(): Fixture {
  const dir = mkdtempSync(join(tmpdir(), 'vi-unified-e2e-'));
  const viDir = join(dir, 'voice-inbox');
  mkdirSync(viDir, { recursive: true });
  const db = openLedger(join(viDir, 'ledger.sqlite'));
  upsertTenant(db, { telegramUserId: 42, telegramChatId: 0, displayName: 'Operator' });
  return {
    dir,
    viDir,
    tgQueue: join(viDir, 'route-queue.jsonl'),
    pwaQueue: join(viDir, 'route-queue-pwa.jsonl'),
    db,
    cleanup: () => {
      try { db.close(); } catch { /* already closed */ }
      rmSync(dir, { recursive: true, force: true });
    },
  };
}

function pinEnv(dir: string, extra: Record<string, string | undefined> = {}): () => void {
  const names: Record<string, string | undefined> = {
    PA_HOME: dir,
    PA_VOICE_INBOX_ENGINE: undefined,
    TYPESAFE_API_KEY: undefined,
    PA_NOTIFY_DISABLED: '1',
    PA_VOICE_INBOX_PWA_LANE_MAX_RUNNING: undefined,
    PA_MAX_RUNNING_THREADS_PER_TOPIC: undefined,
    ...extra,
  };
  const prev = new Map<string, string | undefined>();
  for (const [k, v] of Object.entries(names)) {
    prev.set(k, process.env[k]);
    if (v === undefined) delete process.env[k];
    else process.env[k] = v;
  }
  return () => {
    for (const [k, v] of prev) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
  };
}

/** A conversation is always serial, so the config carries no mode line. */
function writeConfig(fx: Fixture, channelsYaml: string, extraYaml = ''): void {
  writeFileSync(
    join(fx.dir, 'config.yaml'),
    'workers:\n' +
    '  - name: e2e-fake\n    command: node\n    args: []\n    check: "node --version"\n' +
    `voice_inbox:\n  inbox_topic: "0_0"\nchannels:\n${channelsYaml}` +
    'topics:\n  mint_policy: open\n' + extraYaml,
    'utf8',
  );
}

const MAIN_CHANNELS =
  '  default_mint_channel: pwa\n' +
  '  telegram:\n    enabled: true\n' +
  '  pwa:\n    enabled: true\n    default_conversation: "0_0"\n';

/** 0_0 inbox (ops) + filler 0_1..0_4 so the REAL mint allocates exactly 0_5. */
function writeRegistry(fx: Fixture): void {
  const chat0: Record<string, unknown> = {
    '0': { name: 'Inbox', channel: 'pwa', kind: 'ops', description: 'PWA inbox lane' },
    '1': { name: 'Home Ops', channel: 'pwa', description: 'filler lane' },
    '2': { name: 'Money Desk', channel: 'pwa', description: 'filler lane' },
    '3': { name: 'Reading Shelf', channel: 'pwa', description: 'filler lane' },
    '4': { name: 'Travel Desk', channel: 'pwa', description: 'filler lane' },
  };
  writeFileSync(
    join(fx.dir, 'telegram-topic-names.json'),
    JSON.stringify({ '0': chat0, '-100111': { '0': 'Telegram Default' } }),
    'utf8',
  );
}

function queueLines(path: string): string[] {
  if (!existsSync(path)) return [];
  return readFileSync(path, 'utf8').split('\n').filter((l) => l.trim() !== '');
}

async function waitFor(cond: () => boolean | Promise<boolean>, what: string, timeoutMs = 45_000): Promise<void> {
  const start = Date.now();
  for (;;) {
    if (await cond()) return;
    if (Date.now() - start > timeoutMs) throw new Error(`waitFor timed out after ${timeoutMs}ms waiting for: ${what}`);
    await new Promise((r) => setTimeout(r, 25));
  }
}

interface PyResult { code: number; stdout: string; stderr: string }

function runPy(script: string, args: string[], paHomeDir: string, extraEnv: Record<string, string> = {}): Promise<PyResult> {
  return new Promise((resolvePromise) => {
    execFile(
      'python',
      [join(SCRIPTS_DIR, script), ...args],
      { env: { ...process.env, PA_HOME: paHomeDir, PA_NOTIFY_DISABLED: '1', ...extraEnv }, timeout: 60_000 },
      (err, stdout, stderr) => {
        const code = err === null ? 0 : typeof (err as { code?: unknown }).code === 'number' ? (err as { code: number }).code : 1;
        resolvePromise({ code, stdout: String(stdout), stderr: String(stderr) });
      },
    );
  });
}

async function expectPyOk(script: string, args: string[], paHomeDir: string, extraEnv?: Record<string, string>): Promise<string> {
  const r = await runPy(script, args, paHomeDir, extraEnv);
  assert.equal(r.code, 0, `${script} ${args.join(' ')} exited ${r.code}: stderr=${r.stderr} stdout=${r.stdout}`);
  return r.stdout;
}

// ---------------------------------------------------------------------------
// The REAL pa surface, hermetically bounded (copied from channel-engine-e2e)
// ---------------------------------------------------------------------------

interface KillRecord { resource: string; dispatchId?: string }

interface SurfaceHarness {
  pa: PaSurface;
  kills: KillRecord[];
  liveDispatches: Map<string, string>;
  /** Resources a proven kill took down — a killed worker never completes. */
  killed: Set<string>;
  /** Wired by the driver: a proven kill terminates THAT dispatch (the tree is
   *  gone immediately) — U3's restart shares the resource with its victim. */
  onKilled?: (resource: string) => void;
  loadPaCalls: number;
}

async function makeSurface(): Promise<SurfaceHarness> {
  const real = await loadEnginePa();
  const kills: KillRecord[] = [];
  const liveDispatches = new Map<string, string>();
  const killed = new Set<string>();
  const h: SurfaceHarness = { pa: real, kills, liveDispatches, killed, loadPaCalls: 0 };
  h.pa = {
    ...real,
    loadSecrets: async () => ({}),
    runWithFailover: async () => {
      throw new Error('runWithFailover must never run in the hermetic suite — runTurnFn owns dispatch');
    },
    listWorkerPids: async () => [],
    // WP-9b: the reconciler and restart adoption read ONE process snapshot;
    // never the live process table here (a WMI read reshapes the timing).
    getProcessSnapshot: async () => new Map(),
    stopWorkerByResource: async (resource: string, _deps?: unknown, expectedDispatchId?: string) => {
      kills.push({ resource, dispatchId: expectedDispatchId });
      if (expectedDispatchId === undefined) return 0;
      if (h.liveDispatches.get(resource) !== expectedDispatchId) return 0;
      killed.add(resource);
      h.onKilled?.(resource);
      return 1;
    },
    isProcessAlive: () => false,
    killProcessTree: () => {
      throw new Error('killProcessTree must never run in the hermetic suite');
    },
  };
  return h;
}

function engineDeps(fx: Fixture, h: SurfaceHarness, over: Partial<Parameters<typeof startChannelEngine>[0]> = {}) {
  return {
    voiceInboxDirPath: fx.viDir,
    paHomeDir: fx.dir,
    pwaQueuePath: fx.pwaQueue,
    configPath: join(fx.dir, 'config.yaml'),
    sweepMs: 3_600_000,
    kickMinIntervalMs: 0,
    loadPa: async () => {
      h.loadPaCalls += 1;
      return h.pa;
    },
    logFn: () => {},
    ...over,
  };
}

/** A stand-in follow-up engine for U9: every member a harmless stub — the
 *  channel engine touches `tick` (its sweep kick), `askEvidence`/
 *  `releaseEvidence`/`sessionHistory`/`deepSearch` (the notes wiring) and
 *  hands the object to the routes (`act`, never reached in this flow) — and
 *  `settleRecord` records every call. */
function standinFollowups(settleCalls: Array<{ key: string; recId: string; conv?: string }>): FollowupEngine {
  const never = (() => Promise.resolve()) as (...a: never[]) => Promise<unknown>;
  return {
    tick: never,
    act: never,
    register: () => {
      throw new Error('stand-in engine: register must not be reached in U9');
    },
    sessionHistory: never,
    deepSearch: never,
    askEvidence: never,
    releaseEvidence: never,
    settleRecord: async (key, rec) => {
      settleCalls.push({ key, recId: rec.id, conv: rec.conversationId });
    },
    idle: never,
  } as unknown as FollowupEngine;
}

// ---------------------------------------------------------------------------
// The fake worker (with channel-engine-
// e2e's inbox playbook and a per-dispatch kill semantic): records every job,
// holds it until the test releases it, and a KILLED dispatch terminates at the
// kill — U3's restart shares the victim's resource, so the guard is per
// dispatch (token), never per resource.
// ---------------------------------------------------------------------------

interface DriverHarness {
  jobs: LaneDispatch[];
  /** Resource → held-until-released gate. Every job waits on its own gate. */
  holds: Map<string, { promise: Promise<void>; release: () => void }>;
  liveDispatches: Map<string, string>;
  /** Resources whose dispatch is currently inside runTurnFn. */
  live: Set<string>;
  /** Conversation id → dispatches currently live for it (U3's 50 ms census). */
  liveConversations: Map<string, number>;
  hold: (resource: string) => void;
  release: (resource: string) => void;
  /** The kill seam: terminate the dispatch currently holding `resource`. */
  onKilled: (resource: string) => void;
  runTurnFn: (job: LaneDispatch) => Promise<{ output: string; worker: string }>;
}

function makeDriver(fx: Fixture, liveDispatches: Map<string, string>, _killed: Set<string>): DriverHarness {
  const jobs: LaneDispatch[] = [];
  const holds = new Map<string, { promise: Promise<void>; release: () => void }>();
  const live = new Set<string>();
  const liveConversations = new Map<string, number>();
  /** resource → the dispatch currently holding it (per-dispatch kill target). */
  const holderOf = new Map<string, { conv: string | undefined; token: object; counted: boolean }>();
  const terminated = new Set<object>();
  const countLive = (conv: string | undefined, delta: 1 | -1): void => {
    if (conv === undefined) return;
    const n = (liveConversations.get(conv) ?? 0) + delta;
    if (n <= 0) liveConversations.delete(conv);
    else liveConversations.set(conv, n);
  };
  const hold = (resource: string): void => {
    if (holds.has(resource)) return;
    let release!: () => void;
    const promise = new Promise<void>((r) => { release = r; });
    holds.set(resource, { promise, release });
  };
  const release = (resource: string): void => { holds.get(resource)?.release(); };
  /** The killed run's staleness probe: the record's runSeq (best-effort — an
   *  unreadable store yields undefined, which differs from any entry value). */
  const runSeqOf = (job: LaneDispatch): unknown => {
    try {
      return records(fx, job.key)?.[`t-${job.th}`]?.runSeq;
    } catch {
      return undefined;
    }
  };
  const onKilled = (resource: string): void => {
    const holder = holderOf.get(resource);
    if (holder !== undefined) {
      terminated.add(holder.token);
      // The kill takes the dispatch's liveness with it — the census must
      // never read the dead dispatch plus its restart as two live jobs.
      if (holder.counted) countLive(holder.conv, -1);
      holder.counted = false;
    }
    holds.get(resource)?.release();
  };
  const runTurnFn = async (job: LaneDispatch): Promise<{ output: string; worker: string }> => {
    const token: object = {};
    jobs.push(job);
    live.add(job.resource);
    if (job.conversation_id !== undefined) countLive(job.conversation_id, 1);
    holderOf.set(job.resource, { conv: job.conversation_id, token, counted: true });
    const dispatchId = `disp-${job.resource}`;
    liveDispatches.set(job.resource, dispatchId);
    try {
      const taskId = job.task_ids[0];
      // A routed work turn's playbook leads with `[Voice task <id>`; a batched
      // release leads with the batch header, and a redirect resume leads with
      // its origin turn's text. Only the plain work turn owns its task's
      // telemetry/completion lifecycle in this harness; an inbox turn runs the
      // REAL route_task.py the injection text names.
      const isWorkPlaybook = job.text.startsWith('[Voice task ') || job.text.includes('task_telemetry.py');
      const isInboxPlaybook = job.text.startsWith('[Voice inbox task ');
      if (isWorkPlaybook && !isInboxPlaybook) {
        await expectPyOk('task_telemetry.py', ['start', '--task', taskId], fx.dir, {
          PA_WORKER_RESOURCE: job.resource,
          PA_WORKER_DISPATCH_ID: dispatchId,
        });
      }
      await holds.get(job.resource)?.promise;
      // A killed dispatch is dead at the kill — the tree is gone; the
      // restarted dispatch (a new token on the same resource) runs on. The
      // dead run FAILS like a killed worker's run does in production, but
      // only once the steer's bump has made its captured runSeq stale —
      // otherwise the executor would read the fake's instant return as a
      // real completion of the pre-steer goal.
      if (terminated.has(token)) {
        const runSeqAtEntry = runSeqOf(job);
        await waitFor(
          () => runSeqOf(job) !== runSeqAtEntry,
          'the steer bump to stale the killed run',
          5_000,
        );
        throw new Error('dispatch killed (worker tree gone)');
      }
      if (isWorkPlaybook && !isInboxPlaybook) {
        await expectPyOk('task_complete.py', ['--task', taskId, '--summary', 'done'], fx.dir);
      }
      if (isInboxPlaybook) {
        // The route_task.py command the injection text embeds, run verbatim
        // with the lane minted for this suite (the fake's routing decision).
        const m = /--task (\S+) --topic <chatId>_<threadId>/.exec(job.text);
        assert.ok(m !== null, `inbox playbook carried no route_task.py template: ${job.text.slice(0, 200)}`);
        await expectPyOk(
          'route_task.py',
          ['--task', m[1], '--topic', LANE, '--reason', 'e2e', '--title', 'e2e'],
          fx.dir,
        );
      }
      return { output: 'turn done', worker: 'e2e-fake' };
    } finally {
      live.delete(job.resource);
      liveDispatches.delete(job.resource);
      const holder = holderOf.get(job.resource);
      if (holder?.token === token) {
        if (holder.counted) countLive(holder.conv, -1);
        holderOf.delete(job.resource);
      }
    }
  };
  return { jobs, holds, liveDispatches, live, liveConversations, hold, release, onKilled, runTurnFn };
}

function jobText(taskId: string, _requestText?: string): string {
  // Phase E: the inbox entry is a marker the drain's route gate places — it
  // carries no instructions and is never dispatched as a turn.
  return `[Voice inbox task ${taskId}] awaiting placement`;
}

/** The unified thread store file for one lane: an object keyed by record id. */
function records(fx: Fixture, key: string): Record<string, Record<string, unknown>> {
  return JSON.parse(readFileSync(join(fx.viDir, 'lane-threads', `${key}.json`), 'utf8')) as Record<string, Record<string, unknown>>;
}

function taskState(fx: Fixture, taskId: string): string {
  const row = fx.db.prepare('SELECT state FROM tasks WHERE task_id = ?').get(taskId) as { state: string } | undefined;
  return row?.state ?? '<absent>';
}

/** The task's newest steer/landing marker payload (task_steer.py's rule). */
function newestMarker(fx: Fixture, taskId: string): Record<string, unknown> | undefined {
  const rows = fx.db
    .prepare("SELECT payload_json FROM events WHERE task_id = ? AND kind = 'task.progress'"
      + " AND (payload_json LIKE '%\"steer_outcome\"%' OR payload_json LIKE '%\"landed\"%') ORDER BY event_id DESC")
    .all(taskId) as Array<{ payload_json: string }>;
  for (const r of rows) {
    try {
      const p = JSON.parse(r.payload_json) as Record<string, unknown>;
      if (typeof p.steer_outcome === 'string' || p.landed === true) return p;
    } catch { /* keep scanning */ }
  }
  return undefined;
}

function cancelPayload(fx: Fixture, taskId: string): Record<string, unknown> | undefined {
  const row = fx.db
    .prepare("SELECT payload_json FROM events WHERE task_id = ? AND kind = 'task.cancelled' ORDER BY event_id DESC")
    .get(taskId) as { payload_json: string } | undefined;
  if (row === undefined) return undefined;
  return JSON.parse(row.payload_json) as Record<string, unknown>;
}

/** Fire-and-forget task_steer.py spawns (landings, outcomes) need a beat
 *  inside the fixture's lifetime — else teardown deletes the ledger under
 *  them and the suite prints a spurious nonzero exit. */
async function settleFireAndForgetRecords(): Promise<void> {
  await new Promise((r) => setTimeout(r, 1_500));
}

/** Route a task into lane 0_5 with the REAL route_task.py, then kick the
 *  engine once its cross-process queue line has landed. */
async function routeIntoLane(
  fx: Fixture,
  engine: { kick: () => void },
  taskId: string,
  opts: { continues?: string } = {},
): Promise<void> {
  await expectPyOk(
    'route_task.py',
    ['--task', taskId, '--topic', LANE, '--reason', 'unified e2e',
      ...(opts.continues !== undefined ? ['--continues', opts.continues] : [])],
    fx.dir,
  );
  await waitFor(
    () => queueLines(fx.pwaQueue).some((l) => (JSON.parse(l) as RouteQueueEntry).task_id === taskId),
    `route_task.py line for ${taskId} to land in the pwa file`,
  );
  engine.kick();
}

/** Boot: registry + config, mint lane 0_5 for real, pre-drain
 *  its line. Call BEFORE startChannelEngine. */
async function bootWithLane(fx: Fixture, extraYaml = ''): Promise<void> {
  writeRegistry(fx);
  writeConfig(fx, MAIN_CHANNELS, extraYaml);
  const mintTask = createTask(fx.db, TENANT_ID, { source: 'text', requestText: 'seed lane' });
  await expectPyOk(
    'route_task.py',
    ['--task', mintTask.task_id, '--topic', '0_0', '--reason', 'seed unified lane',
      '--create-topic', '--topic-name', 'Unified Lane', '--channel', 'pwa'],
    fx.dir,
  );
  assert.ok(queueLines(fx.pwaQueue).length >= 1, 'the mint entry landed in the pwa file');
  await drainRouteQueue({ queuePath: fx.pwaQueue, injectFn: () => {}, channelPolicy: { own: 'pwa' } });
  assert.equal(queueLines(fx.pwaQueue).length, 0, 'pre-drain consumed the mint entry');
}

/** Dispatch the conversation root into lane 0_5 and hold it running. */
async function dispatchRootAndHold(
  fx: Fixture,
  engine: { kick: () => void },
  driver: DriverHarness,
): Promise<string> {
  const root = createTask(fx.db, TENANT_ID, { source: 'text', requestText: 'the unified root' });
  driver.hold(`pwa-${LANE}-th1`);
  await routeIntoLane(fx, engine, root.task_id);
  await waitFor(
    () => driver.jobs.some((j) => j.resource === `pwa-${LANE}-th1`),
    'the root dispatch on pwa-0_5-th1',
  );
  await waitFor(
    () => taskState(fx, root.task_id) === 'running',
    'the root task to reach running (telemetry stamped inside the held turn)',
  );
  return root.task_id;
}

/** Every engine-owned teardown step, in the spec's order. */
async function teardown(
  engine: { stop: () => Promise<void> },
  driver: DriverHarness,
  restore: () => void,
  fx: Fixture,
  settled = false,
): Promise<void> {
  if (settled) await settleFireAndForgetRecords();
  for (const hnd of driver.holds.values()) hnd.release();
  await engine.stop();
  // A released held turn keeps its executor running past stop(); let it
  // settle BEFORE the store is reset, or its next loop iteration reads the
  // NEXT test's store (same lane key, same record ids — U4's root executor
  // re-ran U5's seeded t-1 under full-suite load, 2026-10-23).
  await laneExecutor._waitForThreadExecutionsForTest();
  threadStore._resetThreadStoreConfigForTest();
  threadStore._clearThreadsForTest();
  restore();
  fx.cleanup();
}

// ===========================================================================

describe('WP-D16a unified pwa lane engine E2E', () => {
  it('U1: create → the gate places → route to 0_5 → complete, on the thread store — no legacy lane file, one claim logged', async () => {
    const fx = makeFixture();
    const restore = pinEnv(fx.dir);
    const h = await makeSurface();
    const driver = makeDriver(fx, h.liveDispatches, h.killed);
    h.onKilled = driver.onKilled;
    await bootWithLane(fx, 'voice_inbox_fallback:\n  keyword_topics:\n    e2e: "0_5"\n');
    const engine = await startChannelEngine(engineDeps(fx, h, { runTurnFn: driver.runTurnFn }));
    try {
      // (a) Phase E: create task → the inbox entry is NEVER dispatched as a
      // turn — the drain's route gate places the task itself (the keyword
      // rule e2e → 0_5, the floor's keyword rung) through the REAL
      // route_task.py; its target entry lands on EXACTLY pwa-0_5-th1. The
      // placement is CROSS-PROCESS, so each poll kicks the engine.
      const t1 = createTask(fx.db, TENANT_ID, { source: 'text', requestText: 'route this e2e request' });
      await appendRouteEntry(fx.tgQueue, {
        taskId: t1.task_id, tenantId: TENANT_ID, chatId: 0, threadId: 0,
        text: jobText(t1.task_id),
      });
      assert.equal(queueLines(fx.tgQueue).length, 0, 'the create append wrote ZERO telegram-file lines');
      await waitFor(
        () => {
          engine.kick();
          return driver.jobs.some((j) => j.resource === 'pwa-0_5-th1');
        },
        'routed turn dispatch on pwa-0_5-th1',
      );
      assert.equal(driver.jobs.some((j) => j.key === '0_0'), false, 'no lane 0_0 dispatch: an inbox entry is never a turn');

      // The driver ran EXACTLY this one job — the inbox entry itself was
      // never dispatched as a turn.
      assert.deepEqual(
        driver.jobs.map((j) => j.resource),
        ['pwa-0_5-th1'],
        'the driver ran exactly pwa-0_5-th1 (one job)',
      );

      // (b) the fake's playbook completed the task inside the 0_5 turn
      // (task_complete.py — the ledger is the transport).
      await waitFor(() => taskState(fx, t1.task_id) === 'done', 'the task to end done');

      // The placed record lives in the unified thread store, done (the
      // executor writes the record status after the dispatch returns — the
      // ledger task completes first, inside the playbook).
      await waitFor(
        () => records(fx, LANE)['t-1']?.status === 'done',
        `records(fx,'0_5')['t-1'].status === 'done'`,
      );
      assert.equal(records(fx, LANE)['t-1']?.status, 'done', `records(fx,'0_5')['t-1'].status === 'done'`);
      // The lane store is one file per lane — under the unified engine
      // `<viDir>/lane-threads/<key>.json` (the store `records()` reads; the
      // legacy lanes/ store never appears) — so the inbox lane having NO file
      // is the whole claim. The sibling assertion is what makes this one able
      // to FAIL: without it, a wrong path here reads `false` for any
      // directory that does not exist.
      assert.equal(existsSync(join(fx.viDir, 'lane-threads', '0_0.json')), false, 'no record on the inbox lane');
      assert.equal(existsSync(join(fx.viDir, 'lane-threads', '0_5.json')), true, 'the placed lane has its record');

      // The claims log saw the claim.
      const claimsPath = join(fx.viDir, 'logs', 'lane-claims.jsonl');
      await waitFor(() => existsSync(claimsPath), 'lane-claims.jsonl to exist');
      await waitFor(
        () => queueLines(claimsPath).length === 1,
        'lane-claims.jsonl to hold exactly 1 line',
      );
      assert.equal(queueLines(claimsPath).length, 1, 'logs/lane-claims.jsonl has 1 line');

      // The legacy lane store never appeared.
      assert.equal(
        existsSync(join(join(fx.viDir, 'lanes'), `${LANE}.json`)),
        false,
        'lanes/ holds NO 0_5.json',
      );
    } finally {
      await teardown(engine, driver, restore, fx);
    }
  });

  it('U9: when a record settles, the channel engine hands the follow-up engine that record', async () => {
    const fx = makeFixture();
    const restore = pinEnv(fx.dir);
    const h = await makeSurface();
    const driver = makeDriver(fx, h.liveDispatches, h.killed);
    h.onKilled = driver.onKilled;
    await bootWithLane(fx, 'voice_inbox_fallback:\n  keyword_topics:\n    e2e: "0_5"\n');
    const settleCalls: Array<{ key: string; recId: string; conv?: string }> = [];
    const engine = await startChannelEngine(engineDeps(fx, h, {
      runTurnFn: driver.runTurnFn,
      createFollowupEngineFn: () => standinFollowups(settleCalls),
    }));
    try {
      // The U1 flow: create → the route gate places it on 0_5 → the fake's
      // playbook completes it → the record settles done. The settle must reach
      // the follow-up engine exactly once, as { key, rec } with THAT record —
      // the answered-while-parked hand-off (2026-12-01) that takes a waiting
      // message the finished reply answered off the record before the drain.
      const t1 = createTask(fx.db, TENANT_ID, { source: 'text', requestText: 'route this e2e request' });
      await appendRouteEntry(fx.tgQueue, {
        taskId: t1.task_id, tenantId: TENANT_ID, chatId: 0, threadId: 0,
        text: jobText(t1.task_id),
      });
      await waitFor(
        () => {
          engine.kick();
          return driver.jobs.some((j) => j.resource === 'pwa-0_5-th1');
        },
        'routed turn dispatch on pwa-0_5-th1',
      );
      await waitFor(() => taskState(fx, t1.task_id) === 'done', 'the task to end done');
      await waitFor(
        () => records(fx, LANE)['t-1']?.status === 'done',
        `records(fx,'0_5')['t-1'].status === 'done'`,
      );
      await waitFor(() => settleCalls.length === 1, 'settleRecord to be called exactly once');
      assert.deepEqual(
        settleCalls,
        [{ key: LANE, recId: 't-1', conv: t1.task_id }],
        'exactly one settle call: the lane key and the record that settled',
      );
    } finally {
      await teardown(engine, driver, restore, fx);
    }
  });

  it('U2 (CS2, serial): two follow-ups on one held conversation release as ONE batched dispatch, both marked', async () => {
    const fx = makeFixture();
    const restore = pinEnv(fx.dir);
    const h = await makeSurface();
    const driver = makeDriver(fx, h.liveDispatches, h.killed);
    h.onKilled = driver.onKilled;
    await bootWithLane(fx);
    const engine = await startChannelEngine(engineDeps(fx, h, { runTurnFn: driver.runTurnFn, maxConcurrentPerLane: 1 }));
    try {
      const rootId = await dispatchRootAndHold(fx, engine, driver);

      const f1 = createTask(fx.db, TENANT_ID, {
        source: 'text', requestText: 'first follow-up', conversationId: rootId, supersedeAtJoin: false,
      });
      const f2 = createTask(fx.db, TENANT_ID, {
        source: 'text', requestText: 'second follow-up', conversationId: rootId, supersedeAtJoin: false,
      });
      await routeIntoLane(fx, engine, f1.task_id, { continues: rootId });
      await routeIntoLane(fx, engine, f2.task_id, { continues: rootId });
      await waitFor(
        () => newestMarker(fx, f1.task_id)?.steer_outcome === 'queued'
          && newestMarker(fx, f2.task_id)?.steer_outcome === 'queued',
        'both follow-ups to carry a queued marker',
      );
      assert.equal(driver.jobs.length, 1, 'neither follow-up ran while the root held the conversation');

      // Hold the batch turn: the landing markers are fire-and-forget
      // task_steer.py runs that only write while the tasks are still live.
      // A fake worker that finished instantly would close both tasks first
      // and the markers would never land (a load-dependent race, not a
      // behaviour). The batch turn is released after the markers are read.
      driver.hold(`pwa-${LANE}-th2`);
      driver.release(`pwa-${LANE}-th1`);
      await waitFor(() => taskState(fx, rootId) === 'done', 'the root to reach done');
      engine.kick();
      await waitFor(
        () => driver.jobs.some((j) => j.resource === `pwa-${LANE}-th2`),
        'the batched release to dispatch on the unified engine',
      );

      const after = driver.jobs.filter((j) => j.resource !== `pwa-${LANE}-th1`);
      assert.equal(after.length, 1, 'exactly ONE driver job after R completes');
      const batch = after[0];
      assert.ok(
        batch.text.startsWith('[Batched: 2 messages, in the order they were sent]'),
        `the batch leads with the header, got: ${batch.text.slice(0, 80)}`,
      );
      assert.ok(batch.text.includes(f1.task_id), 'the batch names the first follow-up');
      assert.ok(batch.text.includes(f2.task_id), 'the batch names the second follow-up');
      assert.ok(
        batch.text.indexOf(f1.task_id) < batch.text.indexOf(f2.task_id),
        'the batch preserves send order',
      );

      await waitFor(
        () => newestMarker(fx, f1.task_id)?.landed === true
          && newestMarker(fx, f2.task_id)?.landed === true,
        'both follow-ups to carry the batched-landing marker',
      );
      for (const id of [f1.task_id, f2.task_id]) {
        const row = fx.db
          // The landing marker's OWN row: other progress rows can be newest (the
          // worker's own step row, which has no summary, or the later turn marker).
          .prepare("SELECT summary FROM events WHERE task_id = ? AND kind = 'task.progress' AND payload_json LIKE '%\"landed\"%' ORDER BY event_id DESC")
          .get(id) as { summary: string };
        assert.equal(row.summary, 'Picked up together with your other messages',
          'the batched landing marker rides both follow-ups');
      }
      driver.release(`pwa-${LANE}-th2`);
    } finally {
      await teardown(engine, driver, restore, fx, true);
    }
  });

  it('U3 (CS3, serial): an interrupt steer restarts the SAME record on pwa-0_5-th1 — never two live dispatches, R ends cancelled with redirected_by', async () => {
    const fx = makeFixture();
    const restore = pinEnv(fx.dir);
    const h = await makeSurface();
    const driver = makeDriver(fx, h.liveDispatches, h.killed);
    h.onKilled = driver.onKilled;
    await bootWithLane(fx);
    const engine = await startChannelEngine(engineDeps(fx, h, { runTurnFn: driver.runTurnFn, maxConcurrentPerLane: 1 }));
    let sampler: NodeJS.Timeout | undefined;
    try {
      const rootId = await dispatchRootAndHold(fx, engine, driver);
      // The ledger's worker identity for the running record (task_telemetry.py
      // stamped it inside the held turn) — R's dispatch id proof input.
      const ident = fx.db.prepare('SELECT worker_resource, worker_dispatch_id FROM tasks WHERE task_id = ?')
        .get(rootId) as { worker_resource: string; worker_dispatch_id: string };
      assert.equal(ident.worker_resource, `pwa-${LANE}-th1`);
      assert.equal(ident.worker_dispatch_id, `disp-pwa-${LANE}-th1`);

      // Sample the driver's live census every 50 ms: never two live driver
      // jobs for the conversation.
      let maxLiveForConv = 0;
      let samples = 0;
      sampler = setInterval(() => {
        const n = driver.liveConversations.get(rootId) ?? 0;
        if (n > maxLiveForConv) maxLiveForConv = n;
        samples += 1;
      }, 50);

      const follow = createTask(fx.db, TENANT_ID, {
        source: 'text', requestText: 'interrupt the running turn',
        conversationId: rootId, supersedeAtJoin: false, steerMode: 'interrupt',
      });
      // The steer entry is written in-process (no writer-kick hook is
      // registered here, so the test kicks explicitly).
      await appendRouteEntry(fx.tgQueue, {
        taskId: follow.task_id, tenantId: TENANT_ID, chatId: 0, threadId: 5,
        text: 'interrupt the running turn',
        kind: 'steer', steerMode: 'interrupt', steerConversation: rootId,
      });
      engine.kick();

      await waitFor(() => h.kills.length === 1, 'the interrupt kill to be recorded');
      assert.deepEqual(
        h.kills[0],
        { resource: `pwa-${LANE}-th1`, dispatchId: `disp-pwa-${LANE}-th1` },
        'the kill named EXACTLY the running record with the ledger dispatch id',
      );
      // Release the shared hold so both the dying run and the restart settle.
      driver.release(`pwa-${LANE}-th1`);
      await waitFor(
        () => newestMarker(fx, follow.task_id)?.steer_outcome === 'redirected',
        'the redirect outcome to be recorded (the phase-B redirect writer)',
      );
      await waitFor(
        () => taskState(fx, rootId) === 'cancelled',
        'the redirected task to end cancelled',
      );
      assert.deepEqual(
        cancelPayload(fx, rootId),
        { redirected_by: follow.task_id },
        'R ends cancelled with payload redirected_by = F',
      );

      // The restart is a job on the SAME resource — never a new dispatch
      // number.
      await waitFor(() => driver.jobs.length === 2, 'the restarted job to enter the driver');
      const restart = driver.jobs[1];
      assert.equal(restart.resource, `pwa-${LANE}-th1`,
        'the restarted job rides R\'s first job\'s resource pwa-0_5-th1');
      assert.ok(
        restart.text.startsWith(driver.jobs[0].text),
        'the restarted goal leads with the origin turn text',
      );
      assert.ok(
        restart.text.includes(`\n\n${STEER_PREFIX_INTERRUPT}interrupt the running turn`),
        'the restarted goal carries the framed correction',
      );

      await waitFor(() => taskState(fx, follow.task_id) === 'done', 'the new instruction to complete');
      clearInterval(sampler);
      sampler = undefined;
      assert.ok(samples > 0, 'the sampler ran');
      assert.equal(maxLiveForConv, 1,
        `never two live driver jobs for the conversation (max concurrent: ${maxLiveForConv})`);
    } finally {
      if (sampler !== undefined) clearInterval(sampler);
      await teardown(engine, driver, restore, fx, true);
    }
  });

  it('U4: a queued record cancelled by a kind:"cancel" line with NO worker_resource — purge only, the driver never saw the job', async () => {
    const fx = makeFixture();
    const restore = pinEnv(fx.dir);
    const h = await makeSurface();
    const driver = makeDriver(fx, h.liveDispatches, h.killed);
    h.onKilled = driver.onKilled;
    await bootWithLane(fx);
    const engine = await startChannelEngine(engineDeps(fx, h, { runTurnFn: driver.runTurnFn, maxConcurrentPerLane: 1 }));
    try {
      const rootId = await dispatchRootAndHold(fx, engine, driver);

      // A turn of ANOTHER conversation queued behind the running root (cap 1). A follow-up into
      // the root's own conversation is HELD in the queue file until the root finishes (a conversation
      // is always serial now), so it never becomes a queued record.
      const follow = createTask(fx.db, TENANT_ID, { source: 'text', requestText: 'a queued turn on another conversation' });
      await routeIntoLane(fx, engine, follow.task_id);
      await waitFor(
        () => queueLines(fx.pwaQueue).length === 0,
        'the follow-up queue line to be consumed',
      );
      const queuedRecords = records(fx, LANE);
      const followRec = Object.values(queuedRecords).find((r) => r.status === 'queued');
      assert.ok(followRec !== undefined, 'the follow-up sits as a queued record');
      assert.equal(driver.jobs.length, 1, 'the follow-up never dispatched');

      // Cancel it: a kind:"cancel" line naming the task, NO worker_resource.
      await appendRouteEntry(fx.tgQueue, {
        taskId: follow.task_id, tenantId: TENANT_ID, chatId: 0, threadId: 5,
        text: 'cancel the queued follow-up',
        kind: 'cancel',
      });
      engine.kick();
      // The record is cancelled in the unified store (the ledger task itself
      // stays with the placement fallback — neither engine marks it).
      await waitFor(() => {
        try {
          const rec = Object.values(records(fx, LANE)).find((r) =>
            JSON.stringify(r.voiceTaskIds ?? []).includes(follow.task_id));
          return rec !== undefined && rec.status === 'cancelled';
        } catch { return false; }
      }, 'the queued record to be cancelled in the thread store');
      {
        const after = records(fx, LANE);
        const purged = Object.values(after).filter((r) =>
          r.status === 'cancelled' && JSON.stringify(r.voiceTaskIds ?? []).includes(follow.task_id));
        assert.equal(purged.length, 1, 'exactly the follow-up record is cancelled in the store');
        assert.equal(driver.jobs.length, 1, 'the driver never saw the cancelled job');
        assert.equal(driver.jobs[0].task_ids[0], rootId, 'the only dispatch is still the root');
      }
    } finally {
      await teardown(engine, driver, restore, fx);
    }
  });

  it('U5: restart adoption on the unified store — running t-1 dropped with the T1 lastError, queued t-2 dispatched on pwa-0_5-th2', async () => {
    const fx = makeFixture();
    const restore = pinEnv(fx.dir);
    const h = await makeSurface();
    const warnings: string[] = [];
    const jobs: LaneDispatch[] = [];
    writeConfig(fx, MAIN_CHANNELS);
    // Seed the unified store by hand: a running t-1 (orphaned by the "restart")
    // and a queued t-2 carrying its injection text.
    const threadsDir = join(fx.viDir, 'lane-threads');
    mkdirSync(threadsDir, { recursive: true });
    const nowIso = new Date().toISOString();
    const workdir = join(fx.dir, 'topic-brains', LANE);
    writeFileSync(
      join(threadsDir, `${LANE}.json`),
      JSON.stringify({
        't-1': {
          id: 't-1', n: 1, title: 'orphaned turn', goal: 'orphaned running turn',
          status: 'running', createdAt: nowIso, updatedAt: nowIso, workdir,
          runSeq: 1, attempts: 0, pendingInput: [], voiceTaskIds: ['vi-0000000000a1'],
        },
        't-2': {
          id: 't-2', n: 2, title: 'queued turn', goal: jobText('vi-0000000000a2', 'the seeded queued turn'),
          status: 'queued', createdAt: nowIso, updatedAt: nowIso, workdir,
          runSeq: 0, attempts: 0, pendingInput: [], voiceTaskIds: ['vi-0000000000a2'],
        },
      }, null, 2),
      'utf8',
    );
    const engine = await startChannelEngine(
      engineDeps(fx, h, {
        runTurnFn: async (job) => {
          jobs.push(job);
          return { output: 'turn done', worker: 'e2e-fake' };
        },
        logFn: (level, msg) => { if (level === 'warn') warnings.push(msg); },
      }),
    );
    try {
      // The running record was dropped with the T1 lastError.
      const t1 = records(fx, LANE)['t-1'] as { status?: string; lastError?: string };
      assert.equal(t1.status, 'cancelled', 't-1 is cancelled by restart adoption');
      assert.equal(t1.lastError, T1_LAST_ERROR, 't-1 lastError is the §2.5 T1 text byte-exact');
      assert.ok(
        warnings.some((w) => w.includes('adopting restart: dropping orphaned running record pwa-0_5-th1')),
        `the adoption warn names the dropped record, got: ${warnings.join('|')}`,
      );

      // The queued record dispatched on the NEXT th — never a reuse.
      await waitFor(() => jobs.length === 1, 'the adopted queued record to dispatch');
      assert.equal(jobs[0].resource, 'pwa-0_5-th2', 't-2 dispatched on pwa-0_5-th2');
      await waitFor(
        () => (records(fx, LANE)['t-2'] as { status?: string } | undefined)?.status === 'done',
        't-2 to settle done',
      );
    } finally {
      await teardown(
        engine,
        { holds: new Map(), release: () => {}, runTurnFn: async () => ({ output: '', worker: '' }) } as unknown as DriverHarness,
        restore,
        fx,
      );
    }
  });
});
