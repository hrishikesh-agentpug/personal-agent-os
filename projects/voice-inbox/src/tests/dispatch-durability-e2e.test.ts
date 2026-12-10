/**
 * WP-12b — vi E2E: duplicate, hostage, honest status (dispatch-durability 2026-10-22).
 *
 * Harness copied from pwa-unified-engine-e2e.test.ts (makeFixture, pinEnv,
 * writeConfig, writeRegistry, queueLines, waitFor, runPy, expectPyOk,
 * makeSurface, makeDriver, jobText, records, taskState, teardown) plus the
 * routes harness for DD5.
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
import { execFile, spawn } from 'node:child_process';
import { appendFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { startChannelEngine, loadEnginePa, type PaSurface } from '../channel-engine.js';
import type { LaneDispatch } from '../lane-executor.js';
import { openLedger, upsertTenant, createTask, tenantIdForTelegramUser, transitionTask } from '../ledger.js';
import { createSession } from '../identity.js';
import { createRouter, type RouteDeps } from '../routes.js';
import {
  STEER_PREFIX_INTERRUPT,
} from '../../../../pa/dist/src/lib/voice-inbox-entries.js';
import {
  drainRouteQueue,
  type RouteQueueEntry,
} from '../../../../pa/dist/src/lib/route-queue-drain.js';
import { publishLaneStatuses, _resetLaneStatusesForTest } from '../lane-status.js';
import { _setPwaThreadAdapterSpawnForTest } from '../pwa-thread-adapter.js';

const threadStore = await import('../../../../pa/dist/src/lib/lane-engine/thread-store.js');
const laneExecutor = await import('../../../../pa/dist/src/lib/lane-engine/executor.js');
const conversationEvents = await import('../../../../pa/dist/src/lib/conversation-events.js');
const laneReconcileMod = await import('../../../../pa/dist/src/lib/lane-engine/lane-liveness.js');
// lane-reconcile lives in projects/voice-inbox/src, not pa/dist; import via relative
import * as laneReconcileSrc from '../lane-reconcile.js';
const LANE_TERMINAL_CLOSE_GRACE_MS = laneReconcileSrc.LANE_TERMINAL_CLOSE_GRACE_MS;

const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..', '..', '..', '..');
const SCRIPTS_DIR = join(REPO_ROOT, 'projects', 'voice-inbox', 'scripts');
const TENANT_ID = tenantIdForTelegramUser(42);
const LANE = '0_5';

const T1_LAST_ERROR =
  'restart-dropped: voice-inbox server restarted mid-run — the placement fallback re-delivers';

// The adapter's ledger scripts include heartbeats whose timer stop does not wait for
// a spawn in flight, so teardown tracks each child to its close.
const adapterChildren: Promise<unknown>[] = [];
_setPwaThreadAdapterSpawnForTest(((...args: Parameters<typeof spawn>) => {
  const child = spawn(...args);
  adapterChildren.push(new Promise((r) => child.once('close', r)));
  return child;
}) as typeof spawn);

interface Fixture {
  dir: string;
  viDir: string;
  tgQueue: string;
  pwaQueue: string;
  db: Database.Database;
  cleanup: () => void;
}

function makeFixture(): Fixture {
  const dir = mkdtempSync(join(tmpdir(), 'vi-dd-e2e-'));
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
      // Windows can release an exited child's file handles slightly late.
      rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
    },
  };
}

function pinEnv(dir: string, extra: Record<string, string | undefined> = {}): () => void {
  const names: Record<string, string | undefined> = {
    PA_HOME: dir,
    PA_VOICE_INBOX_ENGINE: undefined,
    TYPESAFE_API_KEY: undefined,
    PA_NOTIFY_DISABLED: '1',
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

interface SurfaceHarness {
  pa: PaSurface;
  kills: { resource: string; dispatchId?: string }[];
  liveDispatches: Map<string, string>;
  killed: Set<string>;
  onKilled?: (resource: string) => void;
  loadPaCalls: number;
}

async function makeSurface(): Promise<SurfaceHarness> {
  const real = await loadEnginePa();
  const kills: { resource: string; dispatchId?: string }[] = [];
  const liveDispatches = new Map<string, string>();
  const killed = new Set<string>();
  const h: SurfaceHarness = { pa: real, kills, liveDispatches, killed, loadPaCalls: 0 };
  h.pa = {
    ...real,
    loadSecrets: async () => ({}),
    runWithFailover: async () => {
      throw new Error('runWithFailover must never run in the hermetic suite');
    },
    listWorkerPids: async () => [],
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
  // Surface rule (spec): add laneLiveness (real dist module) + getProcessSnapshot.
  // DD_CANFAIL=no-taskstates: the ledger task-state read returns nothing, so no record
  // can be proven all-terminal (restart arm (d) and the live close both go blind).
  if (process.env.DD_CANFAIL === 'no-taskstates') {
    h.pa.voiceInboxTaskStates = (() => new Map()) as unknown as PaSurface['voiceInboxTaskStates'];
  }
  // Can-fail knob (test-local, no source mutant): DD_CANFAIL=no-liveness omits the
  // laneLiveness surface, which the spec names as the known-bad case (the reconcile
  // step and the durability seams are absent; every scenario must go red).
  if (process.env.DD_CANFAIL === 'no-liveness') {
    h.pa.laneLiveness = undefined; // loadEnginePa already carries the real module: drop it
  } else {
    h.pa.laneLiveness = await import('../../../../pa/dist/src/lib/lane-engine/lane-liveness.js') as unknown as PaSurface['laneLiveness'];
  }
  return h;
}

const ddLogs: string[] = [];

function engineDeps(fx: Fixture, h: SurfaceHarness, over: Partial<Parameters<typeof startChannelEngine>[0]> = {}, nowFn?: () => number) {
  return {
    voiceInboxDirPath: fx.viDir,
    paHomeDir: fx.dir,
    pwaQueuePath: fx.pwaQueue,
    configPath: join(fx.dir, 'config.yaml'),
    sweepMs: 3_600_000,
    kickMinIntervalMs: 0,
    ...(nowFn ? { nowFn } : {}),
    loadPa: async () => {
      h.loadPaCalls += 1;
      return h.pa;
    },
    logFn: (level: string, msg: string) => { ddLogs.push(`${level}: ${msg}`); },
    ...over,
  };
}

interface DriverHarness {
  jobs: LaneDispatch[];
  holds: Map<string, { promise: Promise<void>; release: () => void }>;
  liveDispatches: Map<string, string>;
  live: Set<string>;
  liveConversations: Map<string, number>;
  hold: (resource: string) => void;
  release: (resource: string) => void;
  onKilled: (resource: string) => void;
  runTurnFn: (job: LaneDispatch) => Promise<{ output: string; worker: string }>;
}

function makeDriver(fx: Fixture, liveDispatches: Map<string, string>, _killed: Set<string>): DriverHarness {
  const jobs: LaneDispatch[] = [];
  const holds = new Map<string, { promise: Promise<void>; release: () => void }>();
  const live = new Set<string>();
  const liveConversations = new Map<string, number>();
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
  const runSeqOf = (job: LaneDispatch): unknown => {
    try {
      const recs = JSON.parse(readFileSync(join(fx.viDir, 'lane-threads', `${job.key}.json`), 'utf8')) as Record<string, { runSeq?: unknown }>;
      return recs[`t-${job.th}`]?.runSeq;
    } catch {
      return undefined;
    }
  };
  const onKilled = (resource: string): void => {
    const holder = holderOf.get(resource);
    if (holder !== undefined) {
      terminated.add(holder.token);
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
      const isWorkPlaybook = job.text.startsWith('[Voice task ') || job.text.includes('task_telemetry.py');
      const isInboxPlaybook = job.text.startsWith('[Voice inbox task ');
      if (isWorkPlaybook && !isInboxPlaybook) {
        await expectPyOk('task_telemetry.py', ['start', '--task', taskId], fx.dir, {
          PA_WORKER_RESOURCE: job.resource,
          PA_WORKER_DISPATCH_ID: dispatchId,
        });
      }
      await holds.get(job.resource)?.promise;
      if (terminated.has(token)) {
        const runSeqAtEntry = runSeqOf(job);
        await waitFor(() => runSeqOf(job) !== runSeqAtEntry, 'steer bump', 5_000);
        throw new Error('dispatch killed');
      }
      if (isWorkPlaybook && !isInboxPlaybook) {
        await expectPyOk('task_complete.py', ['--task', taskId, '--summary', 'done'], fx.dir);
      }
      if (isInboxPlaybook) {
        const m = /--task (\S+) --topic <chatId>_<threadId>/.exec(job.text);
        if (m) {
          await expectPyOk('route_task.py', ['--task', m[1], '--topic', LANE, '--reason', 'e2e', '--title', 'e2e'], fx.dir);
        }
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

function jobText(taskId: string): string {
  return `[Voice inbox task ${taskId}] awaiting placement`;
}

function records(fx: Fixture, key: string): Record<string, Record<string, unknown>> {
  return JSON.parse(readFileSync(join(fx.viDir, 'lane-threads', `${key}.json`), 'utf8')) as Record<string, Record<string, unknown>>;
}

function taskState(fx: Fixture, taskId: string): string {
  const row = fx.db.prepare('SELECT state FROM tasks WHERE task_id = ?').get(taskId) as { state: string } | undefined;
  return row?.state ?? '<absent>';
}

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
  await drainRouteQueue({ queuePath: fx.pwaQueue, injectFn: () => {}, channelPolicy: { own: 'pwa' } });
}

let originalRouteLine = '';

async function dispatchRootAndHold(
  fx: Fixture,
  engine: { kick: () => void },
  driver: DriverHarness,
): Promise<string> {
  const root = createTask(fx.db, TENANT_ID, { source: 'text', requestText: 'the unified root' });
  driver.hold(`pwa-${LANE}-th1`);
  await (async () => {
    await expectPyOk(
      'route_task.py',
      ['--task', root.task_id, '--topic', LANE, '--reason', 'unified e2e'],
      fx.dir,
    );
    await waitFor(
      () => queueLines(fx.pwaQueue).some((l) => (JSON.parse(l) as RouteQueueEntry).task_id === root.task_id),
      'route line',
    );
    // Keep the carrier line verbatim: the fallback re-delivers exactly this line.
    originalRouteLine = queueLines(fx.pwaQueue).find((l) => (JSON.parse(l) as RouteQueueEntry).task_id === root.task_id) ?? '';
    engine.kick();
  })();
  await waitFor(() => driver.jobs.some((j) => j.resource === `pwa-${LANE}-th1`), 'root dispatch');
  await waitFor(() => taskState(fx, root.task_id) === 'running', 'root running');
  return root.task_id;
}

async function teardown(
  engine: { stop: () => Promise<void> },
  driver: DriverHarness | null,
  restore: () => void,
  fx: Fixture,
): Promise<void> {
  if (driver) {
    for (const hnd of driver.holds.values()) hnd.release();
  }
  await engine.stop();
  // stop() leaves dispatches running, and they spawn python scripts that hold the
  // ledger open; Windows cannot unlink an open file. Executions settle first because
  // they queue record ops; an empty op list returns the tail of the task_steer.py chain.
  await laneExecutor._waitForThreadExecutionsForTest();
  await conversationEvents.recordConversationOps([]);
  // Bounded: the adapter kills a wedged script.
  await Promise.all(adapterChildren.splice(0));
  threadStore._resetThreadStoreConfigForTest();
  threadStore._clearThreadsForTest();
  restore();
  fx.cleanup();
}

// ===========================================================================

describe('WP-12b dispatch-durability E2E', () => {
  it('DD1: re-delivery of a held root is absorbed (no t-2 ever)', async () => {
    const fx = makeFixture();
    const restore = pinEnv(fx.dir);
    const h = await makeSurface();
    const driver = makeDriver(fx, h.liveDispatches, h.killed);
    h.onKilled = driver.onKilled;
    await bootWithLane(fx);
    const engine = await startChannelEngine(engineDeps(fx, h, { runTurnFn: driver.runTurnFn }));
    try {
      const rootId = await dispatchRootAndHold(fx, engine, driver);

      // Re-deliver R's route line again (as the fallback would). The absorb
      // path keeps a single non-terminal record (no t-2 ever).
      assert.ok(originalRouteLine.length > 0, 'captured the original carrier line');
      appendFileSync(fx.pwaQueue, `${originalRouteLine}
`, 'utf8');
      ddLogs.length = 0;
      // Three engine ticks: assert on EVERY tick that no t-2 key ever exists.
      for (let tick = 0; tick < 3; tick++) {
        engine.kick();
        await new Promise((r) => setTimeout(r, 250));
        let hasT2 = false;
        try { hasT2 = Object.prototype.hasOwnProperty.call(records(fx, LANE), 't-2'); } catch { hasT2 = false; }
        assert.equal(hasT2, false, `no t-2 on tick ${tick + 1}`);
      }
      assert.ok(
        ddLogs.some((l) => l.includes('re-delivery absorbed by t-1')),
        `absorb log line present (got: ${ddLogs.slice(-8).join(' | ')})`,
      );
      driver.release(`pwa-${LANE}-th1`);
      await waitFor(() => taskState(fx, rootId) === 'done', 'root done', 20_000);
    } finally {
      await teardown(engine, driver, restore, fx);
    }
  });

  it('DD2: orphan supersede re-dispatches in-store', async () => {
    const fx = makeFixture();
    const restore = pinEnv(fx.dir);
    const h = await makeSurface();
    await bootWithLane(fx);
    const engine = await startChannelEngine(engineDeps(fx, h, {
      runTurnFn: async (job) => {
        const tid = job.task_ids[0];
        await expectPyOk('task_telemetry.py', ['start', '--task', tid], fx.dir, {
          PA_WORKER_RESOURCE: job.resource,
          PA_WORKER_DISPATCH_ID: `disp-${job.resource}`,
        });
        await expectPyOk('task_complete.py', ['--task', tid, '--summary', 'done'], fx.dir);
        return { output: 'turn done', worker: 'e2e-fake' };
      },
    }));
    try {
      // Seed a running record (old updatedAt) after boot, so adoption doesn't drop it.
      const threadsDir = join(fx.viDir, 'lane-threads');
      mkdirSync(threadsDir, { recursive: true });
      const oldIso = new Date(Date.now() - 10 * 60 * 1000).toISOString();
      const workdir = join(fx.dir, 'topic-brains', LANE);
      mkdirSync(workdir, { recursive: true });
      const t = createTask(fx.db, TENANT_ID, { source: 'text', requestText: 'orphan task' });
      const realTaskId = t.task_id;
      transitionTask(fx.db, TENANT_ID, realTaskId, 'routed', { eventKind: 'task.routed', routedTo: LANE });
      // write seed file
      writeFileSync(
        join(threadsDir, `${LANE}.json`),
        JSON.stringify({
          't-1': {
            id: 't-1', n: 1, title: 'orphaned turn', goal: 'orphaned running turn',
            status: 'running', createdAt: oldIso, updatedAt: oldIso, workdir,
            runSeq: 1, attempts: 0, pendingInput: [], voiceTaskIds: [realTaskId],
          },
        }, null, 2),
        'utf8',
      );
      laneReconcileSrc._resetLaneReconcileForTest();
      engine.kick();
      await waitFor(() => {
        try {
          const rec = records(fx, LANE)['t-1'] as { status?: string; lastError?: string } | undefined;
          // The helper first writes '... — re-dispatch pending', then the final
          // '... — re-dispatched as t-2'; wait for the FINAL spec text, not the prefix.
          return rec?.status === 'cancelled' && (rec.lastError ?? '') === 'superseded: no worker process and no executor — re-dispatched as t-2';
        } catch { return false; }
      }, 't-1 cancelled superseded and re-dispatched as t-2', 10_000);
      const t1 = records(fx, LANE)['t-1'] as { lastError?: string; status?: string };
      assert.equal(t1.lastError, 'superseded: no worker process and no executor — re-dispatched as t-2');
      await waitFor(() => Object.prototype.hasOwnProperty.call(records(fx, LANE), 't-2'), 't-2 created', 10_000);
      const t2 = records(fx, LANE)['t-2'] as { redispatchOf?: string };
      assert.equal(t2.redispatchOf, 't-1', 'redispatchOf t-1');
      engine.kick();
      await waitFor(() => taskState(fx, realTaskId) === 'done', 'T done', 15_000);
    } finally {
      await teardown(engine, null, restore, fx);
    }
  });

  it('DD3: hostage — all-terminal close frees the slot after 3 min', async () => {
    const fx = makeFixture();
    let nowMs = Date.now();
    const restore = pinEnv(fx.dir);
    const h = await makeSurface();
    const driver = makeDriver(fx, h.liveDispatches, h.killed);
    h.onKilled = driver.onKilled;
    await bootWithLane(fx);
    const engine = await startChannelEngine(engineDeps(fx, h, { runTurnFn: driver.runTurnFn, maxConcurrentPerLane: 1 }, () => nowMs));
    try {
      const rootId = await dispatchRootAndHold(fx, engine, driver);
      // Complete R in the ledger while the driver keeps the job held.
      transitionTask(fx.db, TENANT_ID, rootId, 'done', { eventKind: 'task.completed', resultSummary: 'done' });
      // First reconcile pass records firstAllTerminalSeen (nowMs = original).
      laneReconcileSrc._resetLaneReconcileForTest();
      engine.kick();
      await new Promise((r) => setTimeout(r, 100));
      // Follow-up F routed into the same conversation → queued (serial).
      const fTask = createTask(fx.db, TENANT_ID, { source: 'text', requestText: 'follow-up', conversationId: rootId, supersedeAtJoin: false });
      await (async () => {
        await expectPyOk('route_task.py', ['--task', fTask.task_id, '--topic', LANE, '--reason', 'e2e', '--continues', rootId], fx.dir);
        await waitFor(() => queueLines(fx.pwaQueue).some((l) => (JSON.parse(l) as RouteQueueEntry).task_id === fTask.task_id), 'route line F');
        engine.kick();
      })();
      await waitFor(() => {
        try {
          const recs = records(fx, LANE);
          return Object.values(recs).some((r) => r.status === 'queued' && (r.voiceTaskIds as string[] | undefined)?.includes(fTask.task_id));
        } catch { return false; }
      }, 'F queued', 10_000);

      // Advance reconcile clock 3 min (keep firstAllTerminalSeen from the pass above).
      nowMs += LANE_TERMINAL_CLOSE_GRACE_MS + 5_000;
      await waitFor(() => {
        engine.kick();
        try {
          const recs = records(fx, LANE);
          const th1 = recs['t-1'] as { status?: string; lastError?: string } | undefined;
          return th1?.status === 'cancelled' && (th1.lastError ?? '').includes('every task in this record had already finished');
        } catch { return false; }
      }, 'th1 closed', 10_000);
      // F dispatched within one tick.
      await waitFor(() => { engine.kick(); return driver.jobs.some((j) => (j.task_ids ?? []).includes(fTask.task_id)); }, 'F dispatched', 10_000);
    } finally {
      driver.release(`pwa-${LANE}-th1`);
      await teardown(engine, driver, restore, fx);
    }
  });

  it('DD4: restart closes all-terminal running record', async () => {
    const fx = makeFixture();
    const restore = pinEnv(fx.dir);
    const h = await makeSurface();
    writeConfig(fx, MAIN_CHANNELS);
    const threadsDir = join(fx.viDir, 'lane-threads');
    mkdirSync(threadsDir, { recursive: true });
    const nowIso = new Date().toISOString();
    const workdir = join(fx.dir, 'topic-brains', LANE);
    mkdirSync(workdir, { recursive: true });
    const doneTask = createTask(fx.db, TENANT_ID, { source: 'text', requestText: 'done task' });
    transitionTask(fx.db, TENANT_ID, doneTask.task_id, 'routed', { eventKind: 'task.routed', routedTo: LANE });
    transitionTask(fx.db, TENANT_ID, doneTask.task_id, 'done', { eventKind: 'task.completed', resultSummary: 'done' });
    const queuedTask = createTask(fx.db, TENANT_ID, { source: 'text', requestText: 'queued task' });
    transitionTask(fx.db, TENANT_ID, queuedTask.task_id, 'routed', { eventKind: 'task.routed', routedTo: LANE });
    writeFileSync(
      join(threadsDir, `${LANE}.json`),
      JSON.stringify({
        't-1': {
          id: 't-1', n: 1, title: 'all-terminal', goal: 'all terminal turn',
          status: 'running', createdAt: nowIso, updatedAt: nowIso, workdir,
          runSeq: 1, attempts: 0, pendingInput: [], voiceTaskIds: [doneTask.task_id],
        },
        't-2': {
          id: 't-2', n: 2, title: 'queued turn', goal: jobText(queuedTask.task_id),
          status: 'queued', createdAt: nowIso, updatedAt: nowIso, workdir,
          runSeq: 0, attempts: 0, pendingInput: [], voiceTaskIds: [queuedTask.task_id],
        },
      }, null, 2),
      'utf8',
    );
    const jobs: LaneDispatch[] = [];
    const engine = await startChannelEngine(engineDeps(fx, h, {
      runTurnFn: async (job) => {
        jobs.push(job);
        const tid = job.task_ids[0];
        await expectPyOk('task_telemetry.py', ['start', '--task', tid], fx.dir, {
          PA_WORKER_RESOURCE: job.resource,
          PA_WORKER_DISPATCH_ID: `disp-${job.resource}`,
        }).catch(() => {});
        await expectPyOk('task_complete.py', ['--task', tid, '--summary', 'done'], fx.dir).catch(() => {});
        return { output: 'turn done', worker: 'e2e-fake' };
      },
    }));
    try {
      await waitFor(() => {
        try {
          const rec = records(fx, LANE)['t-1'] as { status?: string; lastError?: string } | undefined;
          return rec?.status === 'cancelled' && (rec.lastError ?? '').startsWith('restart-closed:');
        } catch { return false; }
      }, 't-1 restart-closed', 10_000);
      // no restart resume record
      const recs = records(fx, LANE);
      assert.ok(!Object.keys(recs).some((k) => k.includes('resume')), 'no resume record');
      // queued record dispatches
      await waitFor(() => jobs.length >= 1, 'queued dispatches', 10_000);
    } finally {
      await teardown(engine, null, restore, fx);
    }
  });

  it('DD5: honest status text during hostage', async () => {
    const fx = makeFixture();
    const restore = pinEnv(fx.dir, { VOICE_INBOX_JWT_SECRET: 'vi-dd-e2e-jwt-secret' });
    _resetLaneStatusesForTest();
    const h = await makeSurface();
    const driver = makeDriver(fx, h.liveDispatches, h.killed);
    h.onKilled = driver.onKilled;
    await bootWithLane(fx);
    const engine = await startChannelEngine(engineDeps(fx, h, { runTurnFn: driver.runTurnFn, maxConcurrentPerLane: 1 }));
    try {
      const rootId = await dispatchRootAndHold(fx, engine, driver);
      // R finished in the ledger while its job is still held (the hostage).
      transitionTask(fx.db, TENANT_ID, rootId, 'done', { eventKind: 'task.completed', resultSummary: 'done' });
      const fTask = createTask(fx.db, TENANT_ID, { source: 'text', requestText: 'follow-up', conversationId: rootId, supersedeAtJoin: false });
      await expectPyOk('route_task.py', ['--task', fTask.task_id, '--topic', LANE, '--reason', 'e2e', '--continues', rootId], fx.dir);
      await waitFor(() => queueLines(fx.pwaQueue).some((l) => (JSON.parse(l) as RouteQueueEntry).task_id === fTask.task_id), 'route line F');
      engine.kick();
      await waitFor(() => {
        try {
          return Object.values(records(fx, LANE)).some((r) => r.status === 'queued' && (r.voiceTaskIds as string[] | undefined)?.includes(fTask.task_id));
        } catch { return false; }
      }, 'F queued', 10_000);

      const router = createRouter({
        db: fx.db,
        config: { port: 8787, inboxTopic: '0_0', sessionTtlHours: 168, pairingTtlMinutes: 10, minAudioBytes: 8192 },
        repoRoot: REPO_ROOT,
        pairingCodesPath: join(fx.dir, 'pairing-codes.json'),
        routeQueuePath: fx.tgQueue,
        topicNamesPath: join(fx.dir, 'telegram-topic-names.json'),
        answersDir: join(fx.dir, 'answers'),
        filesDir: join(fx.dir, 'files'),
        pushStorageDir: join(fx.dir, 'push-storage'),
      } as RouteDeps);
      const { token } = createSession(fx.db, TENANT_ID, 168);
      const EXPECTED = 'Waiting for your earlier message in this conversation to finish';
      let lastSeen = '<no row>';
      laneReconcileSrc._resetLaneReconcileForTest(); // defeat the 5 s pass floor: publish with F queued
      try { await waitFor(async () => {
        engine.kick();
        const res = await router({
          method: 'GET', pathname: '/api/v1/conversations', query: new URLSearchParams('view=recent'),
          headers: { authorization: `Bearer ${token}` }, body: Buffer.alloc(0), remoteAddress: '203.0.113.9',
        });
        if (res.status !== 200) { lastSeen = `HTTP ${res.status}`; return false; }
        const rows = (res.body as { conversations: Array<{ conversation_id: string; status_detail?: { kind: string; text: string } | null }> }).conversations;
        const row = rows.find((r) => r.conversation_id === rootId);
        lastSeen = row ? JSON.stringify(row.status_detail ?? null) : `<no row> have=${rows.map((r) => r.conversation_id).join(',')} want=${rootId}`;
        return row?.status_detail?.text === EXPECTED;
      }, 'status_detail.text', 10_000); } catch (e) { throw new Error(`${(e as Error).message}; expected "${EXPECTED}", last seen: ${lastSeen}`); }
      const finalRes = await router({
        method: 'GET', pathname: '/api/v1/conversations', query: new URLSearchParams('view=recent'),
        headers: { authorization: `Bearer ${token}` }, body: Buffer.alloc(0), remoteAddress: '203.0.113.9',
      });
      const row = (finalRes.body as { conversations: Array<{ conversation_id: string; status_detail?: { kind: string; text: string } }> })
        .conversations.find((r) => r.conversation_id === rootId);
      assert.equal(row?.status_detail?.kind, 'queued-behind-conversation');
      assert.equal(row?.status_detail?.text, EXPECTED);
    } finally {
      driver.release(`pwa-${LANE}-th1`);
      _resetLaneStatusesForTest();
      await teardown(engine, driver, restore, fx);
    }
  });
});
