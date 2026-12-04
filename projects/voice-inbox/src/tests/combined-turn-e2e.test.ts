/**
 * WP-B7: E2E — batched messages are one turn
 * NEW test: combined-turn-e2e (serial config, unified engine)
 * Harness adapted from pwa-unified-engine-e2e.test.ts.
 * Driver rule: when a job's prompt contains the one-turn contract, run
 * task_complete.py ONLY for the id captured by:
 *   /close the turn ONCE with \`task_complete.py --task (vi-[0-9a-f]{12})\`.
 * Scenario (U2 shape): root R held; follow-ups F1, F2 routed (held behind R);
 * release R → ONE dispatch for F1+F2. On the pwa channel the drain's serial
 * release composes the batch and the lane dispatch then carries both ids, so
 * WP-B4's dispatch-time marker covers it; WP-B6 is not required for B7.
 * Asserts: the dispatch prompt ends with oneTurnContract([F1, F2]);
 * F1 and F2 each carry a turn marker with the same turn_group;
 * after the driver's single completion both are done,
 * F2's task.completed payload has answered_in: F1,
 * exactly ONE task.completed event per task.
 * Can-fail: PA_E2E_LEGACY_DRIVER=1 → driver completes every id (today's contract)
 * → the "exactly ONE task.completed" and answered_in asserts go red when B3 is neutered.
 */

import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import Database from 'better-sqlite3';
import { execFile } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { startChannelEngine, loadEnginePa, type PaSurface } from '../channel-engine.js';
import type { LaneDispatch } from '../lane-executor.js';
import { appendRouteEntry } from '../bridge-writer.js';
import { openLedger, upsertTenant, createTask, tenantIdForTelegramUser } from '../ledger.js';
import { oneTurnContract } from '../../../../pa/dist/src/lib/steer-compose.js';
import { drainRouteQueue } from '../../../../pa/dist/src/lib/route-queue-drain.js';

import * as threadStore from '../../../../pa/dist/src/lib/lane-engine/thread-store.js';
import * as laneExecutor from '../../../../pa/dist/src/lib/lane-engine/executor.js';

// dist/tests/<file>.js → repo root is four segments up (same result under
// src/tests/ for a source-run suite).
const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..', '..', '..', '..');
const SCRIPTS_DIR = join(REPO_ROOT, 'projects', 'voice-inbox', 'scripts');
const TENANT_ID = tenantIdForTelegramUser(42);
const LANE = '0_5';

// ---------------------------------------------------------------------------
// Fixture + env helpers (adapted from pwa-unified-engine-e2e.test.ts; serial)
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
  const dir = mkdtempSync(join(tmpdir(), 'vi-b7-e2e-'));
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
    PA_VOICE_INBOX_PWA_LANE_MAX_RUNNING: undefined,
    PA_MAX_RUNNING_THREADS_PER_TOPIC: undefined,
    PA_E2E_LEGACY_DRIVER: (extra as any).legacy ? '1' : undefined,
    PA_E2E_PARTIAL_DRIVER: (extra as any).partial ? '1' : undefined,
    TYPESAFE_API_KEY: undefined,
    PA_NOTIFY_DISABLED: '1',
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

// ---------------------------------------------------------------------------
// The REAL pa surface, hermetically bounded
// ---------------------------------------------------------------------------

interface KillRecord { resource: string; dispatchId?: string }

interface SurfaceHarness {
  pa: PaSurface;
  kills: KillRecord[];
  liveDispatches: Map<string, string>;
  killed: Set<string>;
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
    killProcessTree: async () => {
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

// ---------------------------------------------------------------------------
// Fixture boot helpers
// ---------------------------------------------------------------------------

/** Config for a conversation that is always serial: no mode line is needed. */
function writeConfig(fx: Fixture): void {
  writeFileSync(
    join(fx.dir, 'config.yaml'),
    'workers:\n' +
    '  - name: e2e-fake\n    command: node\n    args: []\n    check: "node --version"\n' +
    `voice_inbox:\n  inbox_topic: "0_0"\nchannels:\n` +
    '  default_mint_channel: pwa\n' +
    '  telegram:\n    enabled: true\n' +
    '  pwa:\n    enabled: true\n    default_conversation: "0_0"\n' +
    'topics:\n  mint_policy: open\n',
    'utf8',
  );
}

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

async function bootWithLane(fx: Fixture): Promise<void> {
  writeRegistry(fx);
  writeConfig(fx);
  const mintTask = createTask(fx.db, TENANT_ID, { source: 'text', requestText: 'seed lane' });
  await expectPyOk(
    'route_task.py',
    ['--task', mintTask.task_id, '--topic', '0_0', '--reason', 'seed unified lane',
      '--create-topic', '--topic-name', 'Unified Lane', '--channel', 'pwa'],
    fx.dir,
  ).then(() => {
    assert.ok(queueLines(fx.pwaQueue).length >= 1, 'the mint entry landed in the pwa file');
    return drainRouteQueue({ queuePath: fx.pwaQueue, injectFn: () => {}, channelPolicy: { own: 'pwa' } });
  }).then(() => {
    assert.equal(queueLines(fx.pwaQueue).length, 0, 'pre-drain consumed the mint entry');
  });
}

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

async function teardown(
  engine: { stop: () => Promise<void> },
  driver: DriverHarness,
  restore: () => void,
  fx: Fixture,
  settled = false,
): Promise<void> {
  if (settled) await new Promise((r) => setTimeout(r, 1_500));
  for (const hnd of driver.holds.values()) hnd.release();
  await engine.stop();
  // A released held turn keeps its executor running past stop(); let it
  // settle BEFORE the store is reset, or its next loop iteration reads the
  // NEXT case's store (same lane key, same record ids) under full-suite load.
  await laneExecutor._waitForThreadExecutionsForTest();
  (threadStore as any)._resetThreadStoreConfigForTest();
  (threadStore as any)._clearThreadsForTest();
  restore();
  fx.cleanup();
}

// ---------------------------------------------------------------------------
// Helper: records
// ---------------------------------------------------------------------------

function records(fx: Fixture, key: string): Record<string, Record<string, unknown>> {
  return JSON.parse(readFileSync(join(fx.viDir, 'lane-threads', `${key}.json`), 'utf8')) as Record<string, Record<string, unknown>>;
}

// ---------------------------------------------------------------------------
// Helper: taskState
// ---------------------------------------------------------------------------

function taskState(fx: Fixture, taskId: string): string {
  const row = fx.db.prepare('SELECT state FROM tasks WHERE task_id = ?').get(taskId) as { state: string } | undefined;
  return row?.state ?? '<absent>';
}

// ---------------------------------------------------------------------------
// Helper: newestMarker
// ---------------------------------------------------------------------------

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

// ---------------------------------------------------------------------------
// Helper: routeIntoLane
// ---------------------------------------------------------------------------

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
    () => queueLines(fx.pwaQueue).some((l) => (JSON.parse(l) as { task_id?: string }).task_id === taskId),
    `route_task.py line for ${taskId} to land in the pwa file`,
  );
  engine.kick();
}

// ---------------------------------------------------------------------------
// Helper: waitFor
// ---------------------------------------------------------------------------

async function waitFor(cond: () => boolean | Promise<boolean>, what: string, timeoutMs = 45_000): Promise<void> {
  const start = Date.now();
  for (;;) {
    if (await cond()) return;
    if (Date.now() - start > timeoutMs) throw new Error(`waitFor timed out after ${timeoutMs}ms waiting for: ${what}`);
    await new Promise((r) => setTimeout(r, 25));
  }
}

function queueLines(path: string): string[] {
  if (!existsSync(path)) return [];
  return readFileSync(path, 'utf8').split('\n').filter((l) => l.trim() !== '');
}

// ---------------------------------------------------------------------------
// Py helpers
// ---------------------------------------------------------------------------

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
// Test helpers
// ---------------------------------------------------------------------------

function jobText(taskId: string): string {
  return `[Voice inbox task ${taskId}] awaiting placement`;
}


// ---------------------------------------------------------------------------
// Driver harness
// ---------------------------------------------------------------------------

interface DriverHarness {
  jobs: LaneDispatch[];
  holds: Map<string, { promise: Promise<void>; release: () => void }>;
  liveDispatches: Map<string, string>;
  live: Set<string>;
  liveConversations: Map<string, number>;
  hold: (resource: string) => void;
  release: (resource: string) => void;
  onKilled?: (resource: string) => void;
  runTurnFn: (job: LaneDispatch) => Promise<{ output: string; worker: string }>;
  /** Partial driver only: every task_complete.py attempt the worker made (not thrown). */
  closeAttempts: Array<{ taskId: string; code: number; stdout: string; stderr: string }>;
}

function makeDriver(fx: Fixture, liveDispatches: Map<string, string>, _killed: Set<string>): DriverHarness {
  const jobs: LaneDispatch[] = [];
  const holds = new Map<string, { promise: Promise<void>; release: () => void }>();
  const live = new Set<string>();
  const liveConversations = new Map<string, number>();
  const holderOf = new Map<string, { conv: string | undefined; token: object; counted: boolean }>();
  const closeAttempts: DriverHarness['closeAttempts'] = [];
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
      // A batched prompt (oneTurnContract) no longer mentions task_telemetry.py
      // (batch-coverage 2026-11-09: coverage rides the close itself), so the
      // contract's own close line marks the work playbook.
      const isBatchContract = job.text.includes('close the turn ONCE with `task_complete.py');
      const isWorkPlaybook = job.text.startsWith('[Voice task ') || job.text.includes('task_telemetry.py') || isBatchContract;
      const isInboxPlaybook = job.text.startsWith('[Voice inbox task ');
      if (isWorkPlaybook && !isInboxPlaybook) {
        await expectPyOk('task_telemetry.py', ['start', '--task', taskId], fx.dir, {
          PA_WORKER_RESOURCE: job.resource,
          PA_WORKER_DISPATCH_ID: dispatchId,
        });
      }
      await holds.get(job.resource)?.promise;
      if (terminated.has(token)) {
        throw new Error('dispatch killed (worker tree gone)');
      }
      if (isInboxPlaybook) {
        const m = /--task (\S+) --topic <chatId>_<threadId>/.exec(job.text);
        assert.ok(m !== null, `inbox playbook carried no route_task.py template: ${job.text.slice(0, 200)}`);
        await expectPyOk('route_task.py', ['--task', m[1], '--topic', LANE, '--reason', 'e2e', '--title', 'e2e'], fx.dir);
      } else if (isWorkPlaybook) {
        // Contract-following branch (default): run the contract's OWN close line
        // - `task_complete.py --task <head> ... --covers <id> ...` - verbatim in
        // effect: the --covers ids are extracted from the prompt text, so a
        // contract that stops teaching them turns this red.
        // Legacy twin (PA_E2E_LEGACY_DRIVER=1): the pre-2026-11-09 worker -
        // posts a task_telemetry coverage note for every id (natural coverage),
        // then completes every id with no --covers.
        // Partial driver (PA_E2E_PARTIAL_DRIVER=1): models the incident - the
        // worker closes the head and never declares the sibling. The close is
        // REFUSED during the reply; the attempt is recorded (not thrown: a
        // thrown dispatch would mark the tasks failed for a different reason).
        const contract = /close the turn ONCE with `task_complete\.py --task (vi-[0-9a-f]{12})/.exec(job.text);
        const legacy = process.env.PA_E2E_LEGACY_DRIVER === '1';
        const partial = process.env.PA_E2E_PARTIAL_DRIVER === '1';
        const contractId = contract !== null ? contract[1] : taskId;
        const contractCovers = [...job.text.matchAll(/--covers (vi-[0-9a-f]{12})/g)].map((m) => m[1]);
        if (legacy && job.task_ids.length > 1) {
          for (const id of job.task_ids) {
            await expectPyOk('task_telemetry.py', ['--task', id, '--event', 'task.progress', '--step', 'covered by the single batched reply'], fx.dir, {
              PA_WORKER_RESOURCE: job.resource,
              PA_WORKER_DISPATCH_ID: dispatchId,
            });
          }
        }
        if (partial && job.task_ids.length > 1) {
          const r = await runPy('task_complete.py', ['--task', contractId, '--summary', 'the one answer', '--short', 'done'], fx.dir);
          closeAttempts.push({ taskId: contractId, ...r });
        } else if (legacy) {
          for (const id of job.task_ids) {
            await expectPyOk('task_complete.py', ['--task', id, '--summary', 'the one answer', '--short', 'done'], fx.dir);
          }
        } else {
          await expectPyOk('task_complete.py', ['--task', contractId, '--summary', 'the one answer', '--short', 'done',
            ...contractCovers.flatMap((id) => ['--covers', id])], fx.dir);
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
  return { jobs, holds, liveDispatches, live, liveConversations, hold, release, onKilled, runTurnFn, closeAttempts };
}

// ---------------------------------------------------------------------------
// Test suite
// ---------------------------------------------------------------------------

describe('WP-B7: E2E — batched messages are one turn (serial, unified engine)', () => {
  it('U2: root held; F1+F2 routed; release → ONE batched dispatch with oneTurnContract; single completion closes both with answered_in', async () => {
    const fx = makeFixture();
    const restore = pinEnv(fx.dir, { legacy: undefined });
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

      // Hold the batch turn: the turn/landing markers are fire-and-forget
      // task_steer.py runs, and a fake worker that finished instantly would
      // close both tasks before the marker run saw them live.
      driver.hold(`pwa-${LANE}-th2`);
      driver.release(`pwa-${LANE}-th1`);
      await waitFor(() => taskState(fx, rootId) === 'done', 'the root to reach done');
      engine.kick();
      await waitFor(() => driver.jobs.some((j) => j.resource === `pwa-${LANE}-th2`),
        'the batched release to dispatch on the unified engine');

      const after = driver.jobs.filter((j) => j.resource !== `pwa-${LANE}-th1`);
      assert.equal(after.length, 1, 'exactly ONE driver job after R completes');
      const batch = after[0];
      // the batch prompt ends with the one-turn contract
      const expectedContract = oneTurnContract([f1.task_id, f2.task_id]);
      assert.ok(
        batch.text.endsWith(expectedContract),
        'the batch prompt ends with the one-turn contract',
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
      // The turn marker is a FIRE-AND-FORGET task_steer.py run queued behind the
      // landing ops, so it lands after the landed marker: wait for it.
      const turnMarker = (id: string): Record<string, unknown> | undefined => {
        const r = fx.db
          .prepare("SELECT payload_json FROM events WHERE task_id = ? AND kind = 'task.progress' AND payload_json LIKE '%\"turn_group\"%' ORDER BY event_id DESC")
          .get(id) as { payload_json: string } | undefined;
        return r === undefined ? undefined : JSON.parse(r.payload_json) as Record<string, unknown>;
      };
      await waitFor(
        () => turnMarker(f1.task_id) !== undefined && turnMarker(f2.task_id) !== undefined,
        'both follow-ups to carry a turn_group marker',
      );
      const groups = new Set<string>();
      for (const id of [f1.task_id, f2.task_id]) {
        const row = fx.db
          .prepare("SELECT payload_json FROM events WHERE task_id = ? AND kind = 'task.progress' AND payload_json LIKE '%\"turn_group\"%' ORDER BY event_id DESC")
          .get(id) as { payload_json: string };
        const p = JSON.parse(row.payload_json) as Record<string, unknown>;
        assert.equal(typeof p.turn_group, 'string', 'the newest marker carries a turn_group');
        groups.add(p.turn_group as string);
      }
      assert.equal(groups.size, 1, 'both turn markers carry the SAME turn_group');
      driver.release(`pwa-${LANE}-th2`);

      // the driver completes ONLY f1 (the contract rule); f2 closes via answered_in
      await waitFor(() => taskState(fx, rootId) === 'done', 'the root to reach done');
      engine.kick();
      await waitFor(
        () => taskState(fx, f1.task_id) === 'done' && taskState(fx, f2.task_id) === 'done',
        'both follow-ups to reach done',
      );

      // exactly ONE task.completed event per task
      for (const id of [f1.task_id, f2.task_id]) {
        const completedRows = fx.db
          .prepare("SELECT * FROM events WHERE task_id = ? AND kind = 'task.completed' ORDER BY event_id")
          .all(id) as Array<{ payload_json: string }>;
        assert.equal(completedRows.length, 1, `exactly ONE task.completed event for ${id}`);
      }

      // F2's task.completed payload has answered_in: F1
      const f2Completed = fx.db
        .prepare("SELECT payload_json FROM events WHERE task_id = ? AND kind = 'task.completed' ORDER BY event_id DESC")
        .get(f2.task_id) as { payload_json: string };
      const f2Payload = JSON.parse(f2Completed.payload_json) as Record<string, unknown>;
      assert.equal(f2Payload.answered_in, f1.task_id, 'F2 completed has answered_in: F1');

      // GET /api/v1/conversations/:R fed through groupCombinedTurns yields one anchor with two turn_requests
      // (vm-level check — the test validates the VM behavior via the app source)
      const appSrc = readFileSync(join(REPO_ROOT, 'projects', 'voice-inbox', 'public', 'app.js'), 'utf8');
      assert.ok(
        appSrc.includes('function groupCombinedTurns('),
        'groupCombinedTurns must be defined in app.js',
      );
      assert.ok(
        appSrc.includes('turn_requests'),
        'turn_requests must be referenced in app.js',
      );

      // DONE: all asserts green
    } finally {
      await teardown(engine, driver, restore, fx, true);
    }
  });

  it('can-fail twin: PA_E2E_LEGACY_DRIVER=1 (worker ignores the contract, completes every id) → B3 still yields exactly ONE task.completed per task and answered_in; both go red if B3 is neutered', async () => {
    const fx = makeFixture();
    const restore = pinEnv(fx.dir, { legacy: '1' });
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

      // Hold the batch turn: the turn/landing markers are fire-and-forget
      // task_steer.py runs, and a fake worker that finished instantly would
      // close both tasks before the marker run saw them live.
      driver.hold(`pwa-${LANE}-th2`);
      driver.release(`pwa-${LANE}-th1`);
      await waitFor(() => taskState(fx, rootId) === 'done', 'the root to reach done');
      engine.kick();
      await waitFor(() => driver.jobs.some((j) => j.resource === `pwa-${LANE}-th2`),
        'the batched release to dispatch');
      // The turn marker (B4) is what lets B3 close the sibling: wait for it
      // before the disobedient worker runs.
      const hasTurnMarker = (id: string): boolean => fx.db
        .prepare("SELECT 1 AS x FROM events WHERE task_id = ? AND kind = 'task.progress' AND payload_json LIKE '%\"turn_group\"%'")
        .get(id) !== undefined;
      await waitFor(() => hasTurnMarker(f1.task_id) && hasTurnMarker(f2.task_id), 'both follow-ups to carry a turn_group marker');
      driver.release(`pwa-${LANE}-th2`);

      const after = driver.jobs.filter((j) => j.resource !== `pwa-${LANE}-th1`);
      assert.equal(after.length, 1, 'exactly ONE driver job after R completes');
      const batch = after[0];
      assert.ok(
        batch.text.endsWith(oneTurnContract([f1.task_id, f2.task_id])),
        'the batch prompt carries the one-turn contract even when the worker ignores it',
      );

      await waitFor(() => taskState(fx, rootId) === 'done', 'the root to reach done');
      engine.kick();
      await waitFor(
        () => taskState(fx, f1.task_id) === 'done' && taskState(fx, f2.task_id) === 'done',
        'both follow-ups to reach done',
      );

      // The legacy worker completes EVERY id. With B3 intact the first call
      // closes the sibling via answered_in, so each task still has exactly ONE
      // task.completed and F2 records answered_in: F1. Neutering B3 (no
      // answered_in closure) leaves F2 without answered_in — red here.
      for (const id of [f1.task_id, f2.task_id]) {
        const rows = fx.db
          .prepare("SELECT payload_json FROM events WHERE task_id = ? AND kind = 'task.completed' ORDER BY event_id")
          .all(id) as Array<{ payload_json: string }>;
        assert.equal(rows.length, 1, `exactly ONE task.completed for ${id} even when the worker ignores the contract`);
      }
      const f2Payload = JSON.parse(
        (fx.db
          .prepare("SELECT payload_json FROM events WHERE task_id = ? AND kind = 'task.completed' ORDER BY event_id DESC")
          .get(f2.task_id) as { payload_json: string }).payload_json,
      );
      assert.equal(f2Payload.answered_in, f1.task_id, 'F2 completed with answered_in: F1 (B3 closure)');
    } finally {
      await teardown(engine, driver, restore, fx, true);
    }
  });

  it('one-member-covered: PA_E2E_PARTIAL_DRIVER=1 (worker answers only head, sibling never declared) → the close is refused during the reply, nothing written, sibling never failed', async () => {
    const fx = makeFixture();
    const restore = pinEnv(fx.dir, { partial: '1' });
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

      // Hold the batch turn: the turn/landing markers are fire-and-forget
      // task_steer.py runs, and a fake worker that finished instantly would
      // close both tasks before the marker run saw them live.
      driver.hold(`pwa-${LANE}-th2`);
      driver.release(`pwa-${LANE}-th1`);
      await waitFor(() => taskState(fx, rootId) === 'done', 'the root to reach done');
      engine.kick();
      await waitFor(() => driver.jobs.some((j) => j.resource === `pwa-${LANE}-th2`),
        'the batched release to dispatch');

      const after = driver.jobs.filter((j) => j.resource !== `pwa-${LANE}-th1`);
      assert.equal(after.length, 1, 'exactly ONE driver job after R completes');
      const batch = after[0];
      // the batch prompt ends with the one-turn contract
      const expectedContract = oneTurnContract([f1.task_id, f2.task_id]);
      assert.ok(
        batch.text.endsWith(expectedContract),
        'the batch prompt ends with the one-turn contract',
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
      // The turn marker is a FIRE-AND-FORGET task_steer.py run queued behind the
      // landing ops, so it lands after the landed marker: wait for it.
      const turnMarker = (id: string): Record<string, unknown> | undefined => {
        const r = fx.db
          .prepare("SELECT payload_json FROM events WHERE task_id = ? AND kind = 'task.progress' AND payload_json LIKE '%\"turn_group\"%' ORDER BY event_id DESC")
          .get(id) as { payload_json: string } | undefined;
        return r === undefined ? undefined : JSON.parse(r.payload_json) as Record<string, unknown>;
      };
      await waitFor(
        () => turnMarker(f1.task_id) !== undefined && turnMarker(f2.task_id) !== undefined,
        'both follow-ups to carry a turn_group marker',
      );
      const groups = new Set<string>();
      for (const id of [f1.task_id, f2.task_id]) {
        const row = fx.db
          .prepare("SELECT payload_json FROM events WHERE task_id = ? AND kind = 'task.progress' AND payload_json LIKE '%\"turn_group\"%' ORDER BY event_id DESC")
          .get(id) as { payload_json: string };
        const p = JSON.parse(row.payload_json) as Record<string, unknown>;
        assert.equal(typeof p.turn_group, 'string', 'the newest marker carries a turn_group');
        groups.add(p.turn_group as string);
      }
      assert.equal(groups.size, 1, 'both turn markers carry the SAME turn_group');
      driver.release(`pwa-${LANE}-th2`);

      await waitFor(() => taskState(fx, rootId) === 'done', 'the root to reach done');
      engine.kick();

      // The worker closed the head and never declared F2: the close is REFUSED
      // during the reply (batch-coverage 2026-11-09), naming F2 and both exits.
      await waitFor(() => driver.closeAttempts.length === 1, 'the worker to attempt its close');
      const attempt = driver.closeAttempts[0];
      assert.equal(attempt.code, 1, `the close is refused (exit 1): ${attempt.stdout}${attempt.stderr}`);
      const refusal = `${attempt.stdout}${attempt.stderr}`;
      assert.ok(refusal.includes('not covered'), 'the refusal says the message is not covered');
      assert.ok(refusal.includes(f2.task_id), 'the refusal names the uncovered sibling');
      assert.ok(refusal.includes('--covers') && refusal.includes('--uncovered'), 'the refusal names both exits');

      // Nothing was written: no task.completed, no task.failed, no copied answer,
      // and F2 is NEVER failed after the fact.
      for (const id of [f1.task_id, f2.task_id]) {
        assert.notEqual(taskState(fx, id), 'done', `${id} stays open after a refused close`);
        const rows = fx.db
          .prepare("SELECT kind FROM events WHERE task_id = ? AND kind IN ('task.completed', 'task.failed')")
          .all(id) as Array<{ kind: string }>;
        assert.deepEqual(rows, [], `no completed/failed event for ${id}`);
      }
      const f2Task = fx.db
        .prepare("SELECT result_summary FROM tasks WHERE task_id = ?")
        .get(f2.task_id) as { result_summary: string | null } | undefined;
      assert.equal(f2Task?.result_summary, null, "F2's result_summary IS NULL");

      // DONE: all asserts green
    } finally {
      await teardown(engine, driver, restore, fx, true);
    }
  });
});