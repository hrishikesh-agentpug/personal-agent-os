/**
 * Run heartbeat (2026-12-04): while a PWA lane dispatch is IN FLIGHT the
 * adapter spawns `task_telemetry.py heartbeat` for every task it owns — at
 * once and then every tick, silent or not — and never posts a task.progress.
 *
 * Hermetic: scratch ledger, every spawn intercepted (no real subprocess),
 * millisecond intervals through the config seam.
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
  _setPwaThreadAdapterSpawnForTest,
  pwaDispatchFn,
  type PwaThreadDeps,
  type RunHeartbeatConfig,
} from '../pwa-thread-adapter.js';
import type { LaneExecutorDeps } from '../lane-executor.js';
import { resolvePythonCommand } from '../python-command.js';

type ThreadRecord = import('../../../../pa/dist/src/lib/lane-engine/thread-store.js').ThreadRecord;
type ThreadStoreModule = typeof import('../../../../pa/dist/src/lib/lane-engine/thread-store.js');

// --- fixtures ----------------------------------------------------------------

const KEY = '0_0';
const T_A = 't-111';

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
function stubSpawn(calls: SpawnCall[], exitCode = 0): void {
  _setPwaThreadAdapterSpawnForTest(((cmd: string, args: readonly string[], opts: SpawnCall['opts']) => {
    calls.push({ cmd, args: [...args], opts });
    const fake = new EventEmitter() as ChildProcess;
    (fake as unknown as { stderr: EventEmitter | null }).stderr = new EventEmitter();
    queueMicrotask(() => fake.emit('close', exitCode));
    return fake;
  }) as unknown as typeof import('node:child_process').spawn);
}

const sleep = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

interface Dispatch {
  done: Promise<unknown>;
  release: () => void;
  spawns: SpawnCall[];
  logs: LogLine[];
  /** The stored record: a mid-run steer append patches its voiceTaskIds. */
  rec: ThreadRecord;
}

/** Start one dispatch through `pwaDispatchFn`'s runTurnFn seam. The dispatch
 *  stays PENDING until `release()` — the window in which the heartbeat ticks. */
function startDispatch(taskIds: string[], cfg: RunHeartbeatConfig, exitCode = 0): Dispatch {
  const spawns: SpawnCall[] = [];
  const logs: LogLine[] = [];
  stubSpawn(spawns, exitCode);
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
  return { done, release, spawns, logs, rec };
}

/** Wait (bounded) until `predicate()` holds — keeps timing assertions robust
 *  under a loaded machine without making the suite slow when it is idle. */
async function until(predicate: () => boolean, budgetMs = 1000): Promise<void> {
  const deadline = Date.now() + budgetMs;
  while (!predicate() && Date.now() < deadline) await sleep(5);
}

// --- cases -------------------------------------------------------------------

describe('run heartbeat — liveness stamps for in-flight lane dispatches', () => {
  let fixture: Fixture | undefined;

  afterEach(() => {
    _setPwaThreadAdapterSpawnForTest(undefined);
    fixture?.cleanup();
    fixture = undefined;
  });

  const idOf = (s: SpawnCall): string => s.args[s.args.indexOf('--task') + 1] ?? '';

  it('beats at once for every owned task, with the heartbeat command and no task.progress', async () => {
    const f = (fixture = makeLedger());
    const fresh = runningTask(f); // progressed just now: not silent, still beaten
    const other = runningTask(f);
    const count = (): number =>
      (f.db.prepare("SELECT COUNT(*) AS n FROM events WHERE kind = 'task.progress'").get() as { n: number }).n;
    const before = count();
    const h = startDispatch([fresh, other], { intervalMs: 60_000 });
    try {
      await until(() => h.spawns.length >= 2);
      assert.deepEqual(h.spawns.map(idOf).sort(), [fresh, other].sort(), 'one immediate beat per owned id');
      for (const s of h.spawns) {
        assert.equal(s.cmd, resolvePythonCommand());
        assert.ok(s.args[0]!.endsWith('task_telemetry.py'), s.args[0]);
        assert.deepEqual(s.args.slice(1), ['heartbeat', '--task', idOf(s)]);
      }
      assert.equal(count(), before, 'no task.progress event is written');
    } finally {
      h.release();
      await h.done;
    }
  });

  it('keeps beating every tick, and settle stops it', async () => {
    const h = startDispatch(['vi-0000000000aa'], { intervalMs: 5 });
    await until(() => h.spawns.length >= 3);
    assert.ok(h.spawns.length >= 3);
    h.release();
    await h.done;
    const atSettle = h.spawns.length;
    await sleep(60);
    assert.equal(h.spawns.length, atSettle);
  });

  it('an id appended to the running record mid-dispatch is beaten too', async () => {
    const h = startDispatch(['vi-0000000000aa'], { intervalMs: 5 });
    const beaten = (id: string): boolean => h.spawns.some((s) => idOf(s) === id);
    try {
      await until(() => beaten('vi-0000000000aa'));
      // What appendVoiceTaskIds does when a follow-up joins the live session.
      h.rec.voiceTaskIds = ['vi-0000000000bb', 'vi-0000000000aa'];
      await until(() => beaten('vi-0000000000bb'));
      assert.ok(beaten('vi-0000000000bb'));
    } finally {
      h.release();
      await h.done;
    }
  });

  it('circuit breaker: 5 consecutive failing ticks stop the timer', async () => {
    const h = startDispatch(['vi-0000000000aa'], { intervalMs: 20 }, 1);
    const stopped = (): boolean =>
      h.logs.some((l) => l.msg.includes('run heartbeat stopped after 5 consecutive failed ticks'));
    try {
      await until(stopped, 3000);
      assert.ok(stopped());
      const total = h.spawns.length;
      await sleep(100);
      assert.equal(h.spawns.length, total, 'no beat after the breaker');
    } finally {
      h.release();
      await h.done;
    }
  });

  it('no voice task ids: no timer at all', async () => {
    const h = startDispatch([], { intervalMs: 5 });
    try {
      await sleep(40);
      assert.equal(h.spawns.length, 0);
      assert.equal(h.logs.length, 0);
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
