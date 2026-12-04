/**
 * Progress-cadence brief B (operator feedback vi-39e193f4c0a8, 2026-11-26) —
 * the engine-side "Still working" heartbeat.
 *
 * While a PWA lane dispatch is IN FLIGHT, a task it owns that has posted no
 * `task.progress` event for >= 4 minutes gets a plain progress line from the
 * ADAPTER itself (through the sanctioned `spawnLedgerScript` write), on a
 * bounded cadence, until the dispatch settles. Prompt text cannot guarantee
 * cadence — the agy run behind the operator's report made zero telemetry calls
 * for ~12 minutes — so this is the deterministic net.
 *
 * Cases (brief C3):
 *   HB1 fresh-update suppression — a recent progress event keeps the tick silent;
 *   HB2 silence fires            — one `Still working — ...` post, both minute
 *                                  counts present, and the NEXT window's text
 *                                  differs (B8 dedup safety);
 *   HB3 settle stops             — the dispatch's `finally` kills the timer;
 *   HB4 terminal immunity        — `done` / absent rows never spawn or throw;
 *   HB5 circuit breaker          — 5 consecutive failing ticks stop the timer;
 *   HB6 no voice task ids        — no timer at all.
 *
 * Hermetic by construction: the ledger is a scratch sqlite file routed through
 * `_setLaneLedgerSyncLedgerPathForTest`, every spawn is intercepted via
 * `_setPwaThreadAdapterSpawnForTest` (NO real subprocess), and time is driven
 * through the injectable `now`/`intervalMs` seam — no timer longer than a few
 * milliseconds. The dispatch is driven through `pwaDispatchFn`'s `runTurnFn`
 * seam with a controllable pending promise, so both the start and the
 * `finally` stop are exercised.
 */

import { describe, it, after, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { ChildProcess } from 'node:child_process';
import { createTask, openLedger, transitionTask, upsertTenant } from '../ledger.js';
import {
  _setPwaThreadAdapterHeartbeatCandidatesForTest,
  _setPwaThreadAdapterSpawnForTest,
  pwaDispatchFn,
  type PwaThreadDeps,
  type RunHeartbeatConfig,
} from '../pwa-thread-adapter.js';
import { _setLaneLedgerSyncLedgerPathForTest } from '../lane-ledger-sync.js';
import type { LaneExecutorDeps } from '../lane-executor.js';
import { resolvePythonCommand } from '../python-command.js';

type ThreadRecord = import('../../../../pa/dist/src/lib/lane-engine/thread-store.js').ThreadRecord;
type ThreadStoreModule = typeof import('../../../../pa/dist/src/lib/lane-engine/thread-store.js');

// --- fixtures ----------------------------------------------------------------

const KEY = '0_0';
const T_A = 't-111';
/** The fake clock's epoch — every silence window is measured against it. */
const NOW0 = Date.parse('2026-11-26T08:00:00.000Z');

// PA_HOME pinned to a scratch dir so nothing in this suite can read the real
// ~/.pa (the ledger path itself is overridden explicitly below).
const PA_HOME_DIR = mkdtempSync(join(tmpdir(), 'vi-lane-heartbeat-pahome-'));
process.env.PA_HOME = PA_HOME_DIR;

interface Fixture {
  dir: string;
  ledger: string;
  db: ReturnType<typeof openLedger>;
  cleanup: () => void;
}

function makeLedger(): Fixture {
  const dir = mkdtempSync(join(tmpdir(), 'vi-lane-heartbeat-'));
  const ledger = join(dir, 'ledger.sqlite');
  const db = openLedger(ledger);
  upsertTenant(db, { telegramUserId: 111, telegramChatId: -100111, displayName: 'Tenant A' });
  return {
    dir,
    ledger,
    db,
    cleanup: () => {
      try {
        db.close();
      } catch {
        /* already closed */
      }
      rmSync(dir, { recursive: true, force: true });
    },
  };
}

/** A `running` ledger task (routed → running through the TS transition gate). */
function runningTask(f: Fixture): string {
  const t = createTask(f.db, T_A, { source: 'text', requestText: 'work the thing' });
  transitionTask(f.db, T_A, t.task_id, 'routed', { eventKind: 'task.routed', routedTo: '0_0_32' });
  transitionTask(f.db, T_A, t.task_id, 'running', { eventKind: 'task.progress' });
  return t.task_id;
}

/** Replace the task's progress history with ONE row at `tsMs` (null = none),
 *  so the heartbeat's silence measurement is fully controlled. */
function setLastProgress(f: Fixture, taskId: string, tsMs: number | null): void {
  f.db.prepare("DELETE FROM events WHERE task_id = ? AND kind = 'task.progress'").run(taskId);
  if (tsMs === null) return;
  f.db
    .prepare(
      `INSERT INTO events (tenant_id, task_id, ref_id, kind, summary, payload_json, ts)
       VALUES (?, ?, ?, 'task.progress', NULL, ?, ?)`
    )
    .run(T_A, taskId, 's-0123456789ab', JSON.stringify({ step: 'prior step' }), new Date(tsMs).toISOString());
}

interface SpawnCall {
  cmd: string;
  args: string[];
  opts: { cwd?: string; env?: NodeJS.ProcessEnv; windowsHide?: boolean };
}

interface LogLine {
  level: string;
  msg: string;
}

function makeRec(taskIds: string[]): ThreadRecord {
  return {
    id: 't-7',
    n: 7,
    title: 'work the thing',
    goal: 'do the original task thoroughly',
    status: 'running',
    createdAt: '2026-11-26T07:50:00.000Z',
    updatedAt: '2026-11-26T07:50:00.000Z',
    workdir: 'D:/work',
    runSeq: 1,
    attempts: 0,
    pendingInput: [],
    voiceTaskIds: taskIds,
  } as unknown as ThreadRecord;
}

function fakeStore(rec: ThreadRecord): ThreadStoreModule {
  return {
    async getThread(): Promise<ThreadRecord> {
      return rec;
    },
  } as unknown as ThreadStoreModule;
}

/** A spawn recorder: captures every call, answers exit 0 without running a real
 *  subprocess (EventEmitter carrying a stderr stream) — the adapter-test shape. */
function stubSpawn(calls: SpawnCall[]): void {
  _setPwaThreadAdapterSpawnForTest(((cmd: string, args: readonly string[], opts: SpawnCall['opts']) => {
    calls.push({ cmd, args: [...args], opts });
    const fake = new EventEmitter() as ChildProcess;
    (fake as unknown as { stderr: EventEmitter | null }).stderr = new EventEmitter();
    queueMicrotask(() => fake.emit('close', 0));
    return fake;
  }) as unknown as typeof import('node:child_process').spawn);
}

const sleep = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

const stepOf = (s: SpawnCall): string => s.args[s.args.indexOf('--step') + 1] ?? '';

interface Dispatch {
  done: Promise<unknown>;
  release: () => void;
  spawns: SpawnCall[];
  logs: LogLine[];
}

/** Start one dispatch through `pwaDispatchFn`'s runTurnFn seam. The dispatch
 *  stays PENDING until `release()` — the window in which the heartbeat ticks. */
function startDispatch(f: Fixture, taskIds: string[], cfg: RunHeartbeatConfig): Dispatch {
  const spawns: SpawnCall[] = [];
  const logs: LogLine[] = [];
  stubSpawn(spawns);
  let release!: () => void;
  const gate = new Promise<void>((resolve) => {
    release = resolve;
  });
  const rec = makeRec(taskIds);
  const laneDeps = {
    pa: {},
    runHeartbeat: cfg,
    runTurnFn: async (): Promise<{ output: string; worker: string }> => {
      await gate;
      return { output: 'ok', worker: 'fake' };
    },
  } as unknown as LaneExecutorDeps & { runHeartbeat: RunHeartbeatConfig };
  const d: PwaThreadDeps = {
    laneDeps,
    store: fakeStore(rec),
    engine: {} as unknown as PwaThreadDeps['engine'],
    pwaLanes: {} as unknown as PwaThreadDeps['pwaLanes'],
    log: (level: 'info' | 'warn' | 'error', msg: string) => {
      logs.push({ level, msg });
    },
  };
  const dispatch = pwaDispatchFn(KEY, rec, d);
  const done = dispatch('', {});
  return { done, release, spawns, logs };
}

/** Wait (bounded) until `predicate()` holds — keeps timing assertions robust
 *  under a loaded machine without making the suite slow when it is idle. */
async function until(predicate: () => boolean, budgetMs = 1000): Promise<void> {
  const deadline = Date.now() + budgetMs;
  while (!predicate() && Date.now() < deadline) await sleep(5);
}

// --- cases -------------------------------------------------------------------

describe('run heartbeat — engine-side "Still working" on live lane dispatches (brief B)', () => {
  let fixture: Fixture | undefined;

  afterEach(() => {
    _setPwaThreadAdapterSpawnForTest(undefined);
    _setPwaThreadAdapterHeartbeatCandidatesForTest(undefined);
    _setLaneLedgerSyncLedgerPathForTest(undefined);
    fixture?.cleanup();
    fixture = undefined;
  });

  function setup(): Fixture {
    const f = makeLedger();
    fixture = f;
    _setLaneLedgerSyncLedgerPathForTest(f.ledger);
    return f;
  }

  it('HB1 fresh-update suppression: a progress event 1 min ago keeps every tick silent', async () => {
    const f = setup();
    const clock = { t: NOW0 };
    const id = runningTask(f);
    setLastProgress(f, id, NOW0 - 60_000);
    const h = startDispatch(f, [id], { intervalMs: 5, silenceMs: 240_000, now: () => clock.t });
    try {
      for (let i = 0; i < 8; i += 1) {
        clock.t += 1_000; // 8 s of run time; silence stays far below 4 min
        await sleep(12);
      }
      assert.equal(h.spawns.length, 0, 'a recently-updated task is never heartbeated');
      assert.equal(h.logs.length, 0, 'and nothing warns');
    } finally {
      h.release();
      await h.done;
    }
  });

  it('HB2 silence fires: one Still-working post with both minute counts, and the next window differs', async () => {
    const f = setup();
    const clock = { t: NOW0 };
    const id = runningTask(f);
    setLastProgress(f, id, NOW0 - 300_000); // 5 min of silence
    const h = startDispatch(f, [id], { intervalMs: 5, silenceMs: 240_000, now: () => clock.t });
    try {
      await until(() => h.spawns.length > 0);
      assert.ok(h.spawns.length > 0, 'a silent task fires on the first eligible tick');

      // Window 1: the clock is frozen, so every tick in it posts the SAME text
      // (the minute counts are stable inside a window).
      const texts1 = new Set(h.spawns.map(stepOf));
      assert.equal(texts1.size, 1, 'one distinct step text per silence window');
      const first = [...texts1][0]!;
      assert.ok(first.startsWith('Still working — '), `the step carries the prefix: ${first}`);
      assert.ok(first.includes('about 1 minutes'), `the run-age minute count is present: ${first}`);
      assert.ok(first.includes('in 5 minutes'), `the silence minute count is present: ${first}`);
      assert.ok(first.includes('the run is alive'), `the reassurance clause is present: ${first}`);
      for (const s of h.spawns) {
        assert.equal(s.cmd, resolvePythonCommand(), 'the sanctioned ledger script spawn');
        assert.ok(s.args[0]!.endsWith('task_telemetry.py'), `the telemetry script: ${s.args[0]}`);
        assert.ok(s.args[1] === '--event' && s.args[2] === 'task.progress', 'a task.progress event');
        assert.equal(s.args[s.args.indexOf('--task') + 1], id, 'posted against the silent task');
      }

      // Window 2: another silence window, and the minute counts MOVED — the B8
      // dedup can never swallow two consecutive heartbeats.
      const afterFirstWindow = h.spawns.length;
      clock.t += 120_000;
      await until(() => h.spawns.length > afterFirstWindow);
      assert.ok(h.spawns.length > afterFirstWindow, 'a further window fires again');
      const texts2 = new Set(h.spawns.slice(afterFirstWindow).map(stepOf));
      assert.equal(texts2.size, 1, 'still one distinct text per window');
      const second = [...texts2][0]!;
      assert.notEqual(second, first, 'the second window\'s step text differs (dedup safety)');
      assert.ok(second.includes('about 2 minutes'), `run age advanced: ${second}`);
      assert.ok(second.includes('in 7 minutes'), `silence advanced: ${second}`);
    } finally {
      h.release();
      await h.done;
    }
  });

  it('HB3 settle stops: the dispatch\'s finally kills the timer — nothing spawns afterwards', async () => {
    const f = setup();
    const clock = { t: NOW0 };
    const id = runningTask(f);
    setLastProgress(f, id, NOW0 - 600_000);
    const h = startDispatch(f, [id], { intervalMs: 5, silenceMs: 240_000, now: () => clock.t });
    await until(() => h.spawns.length > 0);
    assert.ok(h.spawns.length > 0, 'the heartbeat ran while the dispatch was in flight');

    h.release();
    await h.done;
    const atSettle = h.spawns.length;
    clock.t += 120_000;
    await sleep(60); // several interval periods
    assert.equal(h.spawns.length, atSettle, 'a settled dispatch leaves no ticking timer');
  });

  it('HB4 terminal immunity: a done task and an absent id spawn nothing and throw nothing', async () => {
    const f = setup();
    const clock = { t: NOW0 };
    const done = createTask(f.db, T_A, { source: 'text', requestText: 'finished work' });
    transitionTask(f.db, T_A, done.task_id, 'routed', { eventKind: 'task.routed', routedTo: '0_0_32' });
    transitionTask(f.db, T_A, done.task_id, 'running', { eventKind: 'task.progress' });
    transitionTask(f.db, T_A, done.task_id, 'done', { eventKind: 'task.completed' });
    setLastProgress(f, done.task_id, NOW0 - 600_000);

    const h = startDispatch(f, [done.task_id, 'vi-0000000000ff'], {
      intervalMs: 5,
      silenceMs: 240_000,
      now: () => clock.t,
    });
    try {
      await sleep(60);
      assert.equal(h.spawns.length, 0, 'only RUNNING rows are heartbeated');
      assert.equal(h.logs.length, 0, 'a terminal/absent row is not an error');
    } finally {
      h.release();
      await h.done; // resolving, not rejecting — the tick never threw
    }
  });

  it('HB5 circuit breaker: 5 consecutive failing ticks stop the timer (no 6th log)', async () => {
    const f = setup();
    const clock = { t: NOW0 };
    const id = runningTask(f);
    setLastProgress(f, id, NOW0 - 600_000);
    _setPwaThreadAdapterHeartbeatCandidatesForTest(() => {
      throw new Error('ledger gone');
    });
    const h = startDispatch(f, [id], { intervalMs: 5, silenceMs: 240_000, now: () => clock.t });
    const failures = (): number => h.logs.filter((l) => l.msg.startsWith('run heartbeat tick failed')).length;
    try {
      await until(() => failures() >= 5);
      assert.equal(failures(), 5, 'exactly five failing ticks were logged');
      assert.ok(
        h.logs.some((l) => l.msg.includes('run heartbeat stopped after 5 consecutive failed ticks')),
        'the breaker announces its stop',
      );
      const total = h.logs.length;
      clock.t += 120_000;
      await sleep(80); // many interval periods — none may log
      assert.equal(h.logs.length, total, 'the 6th tick never even logs');
      assert.equal(h.spawns.length, 0, 'a failing read never posts');
    } finally {
      h.release();
      await h.done;
    }
  });

  it('HB6 no voice task ids: no timer at all — nothing ticks, nothing spawns', async () => {
    const f = setup();
    const clock = { t: NOW0 };
    const h = startDispatch(f, [], { intervalMs: 5, silenceMs: 0, now: () => clock.t });
    try {
      clock.t += 600_000;
      await sleep(40);
      assert.equal(h.spawns.length, 0);
      assert.equal(h.logs.length, 0);
    } finally {
      h.release();
      await h.done;
    }
  });

  it('HB7 a broken ledger read degrades to no candidates — no spawn, no throw into the tick', async () => {
    const f = setup();
    const clock = { t: NOW0 };
    const id = runningTask(f);
    setLastProgress(f, id, NOW0 - 600_000);
    // Route the reader at an UNOPENABLE path (a directory): openLedger throws,
    // and laneHeartbeatCandidates' never-throw contract swallows it as [].
    _setLaneLedgerSyncLedgerPathForTest(f.dir);
    const h = startDispatch(f, [id], { intervalMs: 5, silenceMs: 240_000, now: () => clock.t });
    try {
      await sleep(60);
      assert.equal(h.spawns.length, 0, 'a broken ledger never posts');
      assert.equal(
        h.logs.filter((l) => l.msg.startsWith('run heartbeat tick failed')).length,
        0,
        'the reader fails OPEN — it never throws into the tick',
      );
    } finally {
      h.release();
      await h.done;
    }
  });
});

after(() => {
  try {
    rmSync(PA_HOME_DIR, { recursive: true, force: true });
  } catch {
    /* best-effort */
  }
});
