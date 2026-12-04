/**
 * run-tracked tests (brief 05, 2026-10-29).
 *
 * Can-fail proofs:
 * 1. runTracked writes a `started` row naming the task; readLiveAsyncWork sees
 *    it as live (pid alive) — the close seam (task_complete.py) refuses a `done`
 *    close while it is live. After the terminal `done` row + dead pid, the row
 *    reads terminal. Removing the lane file → no row at all.
 *
 * 2. After runTracked writes a `done` terminal row, runOrchestrationTurnClose
 *    (the completion arm) queues a wake/verification turn for the served task.
 *    Without the registration row → zero queue calls.
 *
 * 3. No runTracked call → readLiveAsyncWork returns no row for the task —
 *    untracked closes behave exactly as before (no new refusals).
 *
 * All proofs exercise the REAL appendObservation / readLiveAsyncWork /
 * runOrchestrationTurnClose seams against a temp PA_HOME. The child process is
 * a mock EventEmitter whose exit we control, so timing is deterministic.
 */
import './test-env-guard.js';
import { describe, it, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { createTempPaHome, cleanup } from './helpers.js';
import { flushLog } from '../src/lib/log.js';
import { runTracked, runTrackedCommand, parseRunTrackedArgs, type RunTrackedDeps } from '../src/commands/run-tracked.js';
import {
  readLiveAsyncWork,
  type AsyncWorkRow,
} from '../src/lib/observations.js';
import {
  runOrchestrationTurnClose,
  VOICE_TASK_ID_RE,
} from '../src/lib/maintenance/jobs/orchestration-turn-close.js';
import { join } from 'node:path';
import { mkdirSync, readdirSync, readFileSync, rmSync } from 'node:fs';
import type { ChildProcess } from 'node:child_process';
import { EventEmitter } from 'node:events';
import Database from 'better-sqlite3';
import { paHome } from '../src/paths.js';

let tempDir: string;

beforeEach(async () => {
  tempDir = await createTempPaHome();
  mkdirSync(join(paHome(), 'voice-inbox'), { recursive: true });
});

afterEach(async () => {
  flushLog();
  await cleanup(tempDir);
});

const TASK_ID = 'vi-aabbccddeeff';

// ---------------------------------------------------------------------------
// Mock child process — an EventEmitter cast as ChildProcess. The pid is a
// sentinel we control; readLiveAsyncWork's isProcessAliveFn injects liveness.
// ---------------------------------------------------------------------------

function makeMockChild(pid: number): { child: ChildProcess; emitExit: (code: number) => void } {
  const child = new EventEmitter() as unknown as ChildProcess;
  (child as any).pid = pid;
  (child as any).kill = () => true;
  return {
    child,
    emitExit: (code: number) => {
      // ChildProcess emits 'exit' with (code, signal). code=0, signal=null
      // means a clean exit.
      child.emit('exit', code, code === 0 ? null : null);
    },
  };
}

/** Poll readLiveAsyncWork until a row for taskId appears (or timeout). */
async function waitForTaskRow(
  taskId: string,
  isAlivePid: number | null,
  timeoutMs = 2000,
): Promise<AsyncWorkRow | undefined> {
  const start = Date.now();
  while (Date.now() - start < timeoutMs) {
    const rows = await readLiveAsyncWork(Date.now(), {
      deps: { isProcessAliveFn: (pid) => isAlivePid !== null && pid === isAlivePid },
    });
    const found = rows.find((r) => r.taskId === taskId);
    if (found) return found;
    await new Promise((r) => setTimeout(r, 10));
  }
  return undefined;
}

/** Seed a ledger with tasks in the given states. */
function seedLedger(dbPath: string, tasks: Array<{ taskId: string; state: string }>): void {
  mkdirSync(join(dbPath, '..'), { recursive: true });
  const db = new Database(dbPath);
  db.pragma('journal_mode = WAL');
  db.exec(`CREATE TABLE IF NOT EXISTS tasks (
    task_id TEXT PRIMARY KEY,
    tenant_id TEXT NOT NULL,
    conversation_id TEXT NOT NULL DEFAULT '',
    routed_to TEXT,
    request_text TEXT NOT NULL DEFAULT '',
    state TEXT NOT NULL,
    updated_at TEXT NOT NULL,
    created_at TEXT NOT NULL,
    worker_dispatch_id TEXT,
    worker_resource TEXT
  );
  CREATE TABLE IF NOT EXISTS events (
    event_id INTEGER PRIMARY KEY AUTOINCREMENT,
    tenant_id TEXT NOT NULL,
    task_id TEXT NOT NULL,
    kind TEXT NOT NULL,
    payload_json TEXT NOT NULL DEFAULT '{}',
    ts TEXT NOT NULL
  );`);
  for (const t of tasks) {
    const now = '2026-10-29T18:00:00.000Z';
    db.prepare(
      `INSERT INTO tasks (task_id, tenant_id, conversation_id, routed_to, request_text, state, updated_at, created_at)
       VALUES (?, 't-1', 'vi-000000000000', NULL, 'test request', ?, ?, ?)`
    ).run(t.taskId, t.state, now, now);
  }
  db.close();
}

// ---------------------------------------------------------------------------
// Proof 1: started row is seen live; terminal row settles; row removal drops it.
// ---------------------------------------------------------------------------

describe('run-tracked: proof 1 — registry row visible as live, then terminal', () => {
  it('started row: readLiveAsyncWork reports provider=lane, state=started, live=true', async () => {
    const MOCK_PID = 998877;
    const { child, emitExit } = makeMockChild(MOCK_PID);

    const p = runTracked(TASK_ID, 'node', ['-e', 'console.log("hello")'], tempDir, {
      spawnFn: () => child,
      pidOf: () => MOCK_PID,
    });

    const row = await waitForTaskRow(TASK_ID, MOCK_PID, 1000);
    assert.ok(row, 'readLiveAsyncWork must see the started row');
    assert.equal(row!.state, 'started');
    assert.equal(row!.taskId, TASK_ID);
    assert.equal(row!.live, true, 'injected isProcessAlive=true → live');

    emitExit(0);
    await p;
  });

  it('after completion: readLiveAsyncWork reports state=done, live=false (dead pid)', async () => {
    const MOCK_PID = 998873;
    const { child, emitExit } = makeMockChild(MOCK_PID);

    const p = runTracked(TASK_ID, 'node', ['-e', 'console.log("ok")'], tempDir, {
      spawnFn: () => child,
      pidOf: () => MOCK_PID,
    });
    emitExit(0);
    await p;

    // Wait for the terminal row to be flushed.
    const row = await waitForTaskRow(TASK_ID, null, 1000);
    assert.ok(row, 'readLiveAsyncWork must still see the lane after completion');
    assert.equal(row!.state, 'done', 'the terminal state token is done');
    assert.equal(row!.live, false, 'the mock pid is not a real process → dead');
  });

  it('failed exit writes state=failed', async () => {
    const MOCK_PID = 998871;
    const { child, emitExit } = makeMockChild(MOCK_PID);

    const p = runTracked(TASK_ID, 'node', ['-e', 'process.exit(1)'], tempDir, {
      spawnFn: () => child,
      pidOf: () => MOCK_PID,
    });
    emitExit(1);
    const res = await p;
    assert.equal(res.exitCode, 1);

    const row = await waitForTaskRow(TASK_ID, null, 1000);
    assert.ok(row, 'readLiveAsyncWork must see the lane after failure');
    assert.equal(row!.state, 'failed', 'the terminal state token is failed');
  });
});

// ---------------------------------------------------------------------------
// Proof 1b: removing the lane file → readLiveAsyncWork sees no row.
// ---------------------------------------------------------------------------

describe('run-tracked: row removal → no row seen', () => {
  it('deleting the observation file makes the task invisible to readLiveAsyncWork', async () => {
    const MOCK_PID = 998876;
    const { child, emitExit } = makeMockChild(MOCK_PID);

    const p = runTracked(TASK_ID, 'node', ['-e', 'console.log("x")'], tempDir, {
      spawnFn: () => child,
      pidOf: () => MOCK_PID,
    });
    emitExit(0);
    await p;
    await new Promise((r) => setTimeout(r, 30));

    // Verify the row IS visible before removal.
    const before = await readLiveAsyncWork(Date.now(), {
      deps: { isProcessAliveFn: () => false },
    });
    assert.ok(before.find((r) => r.taskId === TASK_ID), 'row exists before removal');

    // Remove all lane observation files.
    const fs = await import('node:fs');
    const obsDir = join(paHome(), 'observations');
    for (const name of fs.readdirSync(obsDir)) {
      if (name.startsWith('dispatch-lane-')) {
        rmSync(join(obsDir, name));
      }
    }

    const after = await readLiveAsyncWork(Date.now(), {
      deps: { isProcessAliveFn: () => false },
    });
    assert.equal(after.find((r) => r.taskId === TASK_ID), undefined, 'row gone after file removal');
  });
});

// ---------------------------------------------------------------------------
// Proof 2: terminal row triggers the completion arm; no row → no wake.
// ---------------------------------------------------------------------------

describe('run-tracked: proof 2 — completion arm fires on a done terminal row', () => {
  const ledgerPath = () => join(paHome(), 'voice-inbox', 'ledger.sqlite');

  it('done row + running turn → completion arm queues a verification turn', async () => {
    const DONE_TASK = 'vi-bb1122334455';
    seedLedger(ledgerPath(), [{ taskId: DONE_TASK, state: 'running' }]);

    const MOCK_PID = 998875;
    const { child, emitExit } = makeMockChild(MOCK_PID);
    const p = runTracked(DONE_TASK, 'node', ['-e', 'console.log("done")'], tempDir, {
      spawnFn: () => child,
      pidOf: () => MOCK_PID,
    });
    emitExit(0);
    await p;
    await new Promise((r) => setTimeout(r, 30));

    const queued: Array<{ taskId: string; prompt: string; origin: 'system' | 'operator' }> = [];
    const res = await runOrchestrationTurnClose(Date.now(), {
      ledgerPath: () => ledgerPath(),
      statePath: () => join(tempDir, 'orchestration-turn-close-state.json'),
      completionStatePath: () => join(tempDir, 'orchestration-turn-complete-state.json'),
      queueVerificationTurn: async (taskId, prompt, origin) => {
        queued.push({ taskId, prompt, origin });
        return true;
      },
      closeTask: async () => true,
      killTree: () => {},
    });

    assert.equal(queued.length, 1, 'exactly one verification turn queued');
    assert.equal(queued[0].taskId, DONE_TASK);
    assert.match(queued[0].prompt, /The background work you started has finished/);
    assert.equal(queued[0].origin, 'system');
    const detail = res.detail as Record<string, unknown>;
    assert.ok(
      (detail['queued'] as string[] | undefined ?? []).includes(DONE_TASK),
      'the result detail lists the queued task',
    );
  });

  it('done row + done turn (holding-note repair) → still queues the wake', async () => {
    const DONE_TASK2 = 'vi-cc3344556677';
    seedLedger(ledgerPath(), [{ taskId: DONE_TASK2, state: 'done' }]);

    const MOCK_PID = 998874;
    const { child, emitExit } = makeMockChild(MOCK_PID);
    const p = runTracked(DONE_TASK2, 'node', ['-e', 'console.log("ok")'], tempDir, {
      spawnFn: () => child,
      pidOf: () => MOCK_PID,
    });
    emitExit(0);
    await p;
    await new Promise((r) => setTimeout(r, 30));

    const queued: Array<{ taskId: string; prompt: string; origin: 'system' | 'operator' }> = [];
    await runOrchestrationTurnClose(Date.now(), {
      ledgerPath: () => ledgerPath(),
      statePath: () => join(tempDir, 'orchestration-turn-close-state.json'),
      completionStatePath: () => join(tempDir, 'orchestration-turn-complete-state.json'),
      queueVerificationTurn: async (taskId, prompt, origin) => {
        queued.push({ taskId, prompt, origin });
        return true;
      },
      closeTask: async () => true,
      killTree: () => {},
    });

    assert.equal(queued.length, 1, 'a terminal turn + done row still queues the wake');
    assert.equal(queued[0].taskId, DONE_TASK2);
    assert.match(queued[0].prompt, /Your earlier reply on this task was a holding note/);
  });

  it('without the registration row → readLiveAsyncWork sees nothing, completion arm queues nothing', async () => {
    const NO_ROW_TASK = 'vi-dd5566778899';
    seedLedger(ledgerPath(), [{ taskId: NO_ROW_TASK, state: 'running' }]);

    const queued: Array<{ taskId: string; prompt: string; origin: 'system' | 'operator' }> = [];
    const res = await runOrchestrationTurnClose(Date.now(), {
      ledgerPath: () => ledgerPath(),
      statePath: () => join(tempDir, 'orchestration-turn-close-state.json'),
      completionStatePath: () => join(tempDir, 'orchestration-turn-complete-state.json'),
      queueVerificationTurn: async (taskId, prompt, origin) => {
        queued.push({ taskId, prompt, origin });
        return true;
      },
      closeTask: async () => true,
      killTree: () => {},
    });

    assert.equal(queued.length, 0, 'no row → no wake queued');
    const detail = res.detail as Record<string, unknown>;
    assert.equal(detail['lanes'], 0, 'the reader sees zero lane rows');
  });

  it('dedup: second pass over the same done row queues nothing', async () => {
    const DEDUP_TASK = 'vi-ee7788990011';
    seedLedger(ledgerPath(), [{ taskId: DEDUP_TASK, state: 'running' }]);

    const MOCK_PID = 998872;
    const { child, emitExit } = makeMockChild(MOCK_PID);
    const p = runTracked(DEDUP_TASK, 'node', ['-e', 'console.log("ok")'], tempDir, {
      spawnFn: () => child,
      pidOf: () => MOCK_PID,
    });
    emitExit(0);
    await p;
    await new Promise((r) => setTimeout(r, 30));

    const queued: Array<{ taskId: string; prompt: string; origin: 'system' | 'operator' }> = [];
    const run = async () =>
      runOrchestrationTurnClose(Date.now(), {
        ledgerPath: () => ledgerPath(),
        statePath: () => join(tempDir, 'orchestration-turn-close-state.json'),
        completionStatePath: () => join(tempDir, 'orchestration-turn-complete-state.json'),
        queueVerificationTurn: async (taskId, prompt, origin) => {
          queued.push({ taskId, prompt, origin });
          return true;
        },
        closeTask: async () => true,
        killTree: () => {},
      });

    await run();
    assert.equal(queued.length, 1, 'first pass queues the wake');

    queued.length = 0;
    await run();
    assert.equal(queued.length, 0, 'dedup blocks the second pass');
  });
});

// ---------------------------------------------------------------------------
// Proof 3: untracked behavior is byte-identical — no rows, no refusals.
// ---------------------------------------------------------------------------

describe('run-tracked: proof 3 — untracked behavior unchanged', () => {
  it('readLiveAsyncWork returns no row for a task with no registration', async () => {
    const rows = await readLiveAsyncWork(Date.now(), {
      deps: { isProcessAliveFn: () => true },
    });
    assert.equal(rows.find((r) => r.taskId === TASK_ID), undefined, 'no row for an unregistered task');
    assert.ok(Array.isArray(rows), 'readLiveAsyncWork always returns an array');
  });

  it('the task-id grammar used by runTracked matches the seam validator', () => {
    assert.ok(VOICE_TASK_ID_RE.test(TASK_ID));
    assert.equal(VOICE_TASK_ID_RE.test(TASK_ID.replace(/f$/, 'z')), false, 'non-hex rejected');
    assert.equal(VOICE_TASK_ID_RE.test('lane-run-01'), false, 'non-vi id rejected');
  });
});

// ---------------------------------------------------------------------------
// CLI parsing
// ---------------------------------------------------------------------------

describe('run-tracked: CLI parsing', () => {
  it('refuses a missing --task', async () => {
    const rc = await runTrackedCommand(['--', 'echo', 'hello']);
    assert.equal(rc, 2);
  });

  it('refuses a non-vi task id', async () => {
    const rc = await runTrackedCommand(['--task', 'not-a-vi-id', '--', 'echo', 'hello']);
    assert.equal(rc, 2);
  });

  it('refuses a missing command', async () => {
    const rc = await runTrackedCommand(['--task', TASK_ID]);
    assert.equal(rc, 2);
  });

  it('refuses unknown flags', async () => {
    const rc = await runTrackedCommand(['--bogus', '--task', TASK_ID, '--', 'echo', 'hello']);
    assert.equal(rc, 2);
  });
});

// ---------------------------------------------------------------------------
// WP-3 launcher pin (brief plans/2026-11-03-seamless-supervision-briefs/
// WP-3-launcher-pin.md): --launched-by / PA_WORKER_CLI → the started row.
// These drive the REAL command + REAL appendObservation against the temp
// PA_HOME and assert the RAW row bytes, so a dropped or renamed field fails.
// ---------------------------------------------------------------------------

/** The raw `started:` observation lines written for a task's run, parsed. */
function startedLinesFor(taskId: string): Array<Record<string, unknown>> {
  const obsDir = join(paHome(), 'observations');
  const lines: Array<Record<string, unknown>> = [];
  let names: string[];
  try {
    names = readdirSync(obsDir);
  } catch {
    // No observations dir = no row was ever written (e.g. a usage error that
    // exits before any append) — exactly what the caller asserts on.
    return lines;
  }
  for (const name of names) {
    // writerForDispatch(`lane-${laneId}`) → `dispatch-lane-<laneId>.jsonl`,
    // laneId = `run-<taskId>-...`.
    if (!name.startsWith(`dispatch-lane-run-${taskId}-`)) continue;
    for (const line of readFileSync(join(obsDir, name), 'utf8').split('\n')) {
      if (!line.trim()) continue;
      const obj = JSON.parse(line) as Record<string, unknown>;
      if (typeof obj.note === 'string' && obj.note.startsWith('started:')) lines.push(obj);
    }
  }
  return lines;
}

describe('run-tracked: WP-3 launcher pin', () => {
  it('--launched-by lands on the started row, and the flag beats the env default', async () => {
    process.env.PA_WORKER_CLI = 'agy';
    try {
      const rc = await runTrackedCommand([
        '--task', TASK_ID, '--launched-by', 'zclaude', 'bash', '-c', 'exit 0',
      ]);
      assert.equal(rc, 0);
      const lines = startedLinesFor(TASK_ID);
      assert.equal(lines.length, 1, 'exactly one started row');
      assert.equal(lines[0]!.launchedBy, 'zclaude', 'the flag wins over the env default');
    } finally {
      delete process.env.PA_WORKER_CLI;
    }
  });

  it('absent flag + PA_WORKER_CLI env → the env worker is the default', async () => {
    process.env.PA_WORKER_CLI = 'zclaude';
    try {
      const rc = await runTrackedCommand(['--task', TASK_ID, 'bash', '-c', 'exit 0']);
      assert.equal(rc, 0);
      const lines = startedLinesFor(TASK_ID);
      assert.equal(lines.length, 1);
      assert.equal(lines[0]!.launchedBy, 'zclaude', 'the env default applies');
    } finally {
      delete process.env.PA_WORKER_CLI;
    }
  });

  it('absent flag + absent env → byte-shape: the started row has NO launchedBy key', async () => {
    delete process.env.PA_WORKER_CLI;
    const rc = await runTrackedCommand(['--task', TASK_ID, 'bash', '-c', 'exit 0']);
    assert.equal(rc, 0);
    const lines = startedLinesFor(TASK_ID);
    assert.equal(lines.length, 1);
    assert.ok(
      !('launchedBy' in lines[0]!),
      `the row must stay byte-identical to the pre-WP-3 shape, got keys: ${Object.keys(lines[0]!).join(',')}`,
    );
  });

  it('an invalid --launched-by is a usage error (exit 2) and spawns nothing', async () => {
    const rc = await runTrackedCommand([
      '--task', TASK_ID, '--launched-by', 'bad name!', 'bash', '-c', 'exit 0',
    ]);
    assert.equal(rc, 2);
    assert.equal(startedLinesFor(TASK_ID).length, 0, 'no registry row is written for a rejected value');
  });
});

// ---------------------------------------------------------------------------
// WP2 (2026-11-24): `pa run-tracked --task X -- <command> [args]` must work
// as documented (the file's own header + USAGE text spell the double-dash
// form). Pins the CLI-arg parser contract (carried from pa-work-public;
// merged into this canonical file — the public scrub tree had no pa/tests to
// extend, so the WP2 file was standalone there):
//  - the documented double-dash form routes the FIRST arg after `--` to
//    `command` and the rest to `commandArgs`
//  - the positional form (no `--`) is unchanged
//  - a `-h` AFTER `--` is a child arg, never the wrapper's help flag
//  - `--help`/`-h` BEFORE `--` still mean help
//  - `--` with nothing after it still leaves `command` unset (usage error)

// ---------------------------------------------------------------------------
// Inbox progress posts (2026-11-25 operator feedback, "Is conversation turn
// moving?"): the wrapper posts ONE `task.progress` event into the served
// voice-inbox task right after the started registry row, and ONE on exit —
// via the injectable `postProgress` seam (production default reuses the
// existing `task_telemetry.py` writer through voice-running-stamp).
// ---------------------------------------------------------------------------

interface ProgressCall { taskId: string; step: string; }

describe('run-tracked: inbox progress posts', () => {
  function makeProgressSpy(): {
    calls: ProgressCall[];
    postProgress: (taskId: string, step: string) => Promise<void>;
  } {
    const calls: ProgressCall[] = [];
    return {
      calls,
      postProgress: async (taskId, step) => {
        calls.push({ taskId, step });
      },
    };
  }

  it('(a) start + success exit posts exactly two steps in order with the label text', async () => {
    const MOCK_PID = 998869;
    const { child, emitExit } = makeMockChild(MOCK_PID);
    const spy = makeProgressSpy();

    const p = runTracked(TASK_ID, 'node', ['-e', 'x'], tempDir, {
      spawnFn: () => child,
      pidOf: () => MOCK_PID,
      postProgress: spy.postProgress,
    }, undefined, 'the T5 and T7 model runs');
    emitExit(0);
    const res = await p;

    assert.equal(res.exitCode, 0);
    assert.equal(spy.calls.length, 2, 'exactly one start post + one exit post');
    assert.deepEqual(spy.calls, [
      {
        taskId: TASK_ID,
        step: 'Started the T5 and T7 model runs. It keeps running after this turn; the conversation picks up again when it finishes.',
      },
      { taskId: TASK_ID, step: 'Finished the T5 and T7 model runs.' },
    ]);
  });

  it('(b) non-zero exit posts the error step and the wrapper still returns the child code', async () => {
    const MOCK_PID = 998868;
    const { child, emitExit } = makeMockChild(MOCK_PID);
    const spy = makeProgressSpy();

    const p = runTracked(TASK_ID, 'node', ['-e', 'x'], tempDir, {
      spawnFn: () => child,
      pidOf: () => MOCK_PID,
      postProgress: spy.postProgress,
    }, undefined, 'the nightly model sweep');
    emitExit(3);
    const res = await p;

    assert.equal(res.exitCode, 3, "the wrapper returns the child's exit code");
    assert.equal(spy.calls.length, 2);
    assert.equal(
      spy.calls[1]!.step,
      'The nightly model sweep stopped with an error (exit code is in the job log).',
    );
  });

  it('(c) a rejecting postProgress never changes the exit code', async () => {
    const rejecting = async (): Promise<void> => {
      throw new Error('boom');
    };

    const MOCK_PID_A = 998867;
    const { child: childA, emitExit: emitExitA } = makeMockChild(MOCK_PID_A);
    const pA = runTracked(TASK_ID, 'node', ['-e', 'x'], tempDir, {
      spawnFn: () => childA,
      pidOf: () => MOCK_PID_A,
      postProgress: rejecting,
    });
    emitExitA(0);
    assert.equal((await pA).exitCode, 0, 'a failing start/exit post must not change a clean exit');

    const MOCK_PID_B = 998866;
    const { child: childB, emitExit: emitExitB } = makeMockChild(MOCK_PID_B);
    const pB = runTracked(TASK_ID, 'node', ['-e', 'x'], tempDir, {
      spawnFn: () => childB,
      pidOf: () => MOCK_PID_B,
      postProgress: rejecting,
    });
    emitExitB(5);
    assert.equal((await pB).exitCode, 5, "a failing post must not mask the child's code");
  });

  it('(d) default label is used when the label is absent', async () => {
    const MOCK_PID = 998865;
    const { child, emitExit } = makeMockChild(MOCK_PID);
    const spy = makeProgressSpy();

    const p = runTracked(TASK_ID, 'node', ['-e', 'x'], tempDir, {
      spawnFn: () => child,
      pidOf: () => MOCK_PID,
      postProgress: spy.postProgress,
    });
    emitExit(0);
    await p;

    assert.deepEqual(spy.calls, [
      {
        taskId: TASK_ID,
        step: 'Started a background job. It keeps running after this turn; the conversation picks up again when it finishes.',
      },
      { taskId: TASK_ID, step: 'Finished a background job.' },
    ]);
  });

  it('--label parses; an out-of-range length is a usage error (exit 2, nothing spawned)', async () => {
    const parsed = parseRunTrackedArgs(['--task', TASK_ID, '--label', 'a plain job', 'bash', '-c', 'exit 0']);
    assert.equal(parsed.label, 'a plain job');

    const long = await runTrackedCommand([
      '--task', TASK_ID, '--label', 'x'.repeat(121), 'bash', '-c', 'exit 0',
    ]);
    assert.equal(long, 2, 'a 121-char label is refused');

    const empty = await runTrackedCommand([
      '--task', TASK_ID, '--label', '', 'bash', '-c', 'exit 0',
    ]);
    assert.equal(empty, 2, 'an empty label is refused');

    assert.equal(startedLinesFor(TASK_ID).length, 0, 'no registry row for a rejected label');
  });
});

describe('run-tracked: WP2 double-dash parser contract', () => {
  const TASK = 'vi-aaaaaaaaaaaa'; // `vi-` + 12 a's — matches the id grammar

  it('double-dash form: first arg after `--` is the command, rest are its args', () => {
    const parsed = parseRunTrackedArgs(['--task', TASK, '--', 'bash', 'x.sh', 'a', 'b']);
    assert.equal(parsed.taskId, TASK);
    assert.equal(parsed.command, 'bash');
    assert.deepEqual(parsed.commandArgs, ['x.sh', 'a', 'b']);
    assert.equal(parsed.help, false);
  });

  it('positional form (no `--`): unchanged — first bare arg is the command', () => {
    const parsed = parseRunTrackedArgs(['--task', TASK, 'bash', 'x.sh', 'a', 'b']);
    assert.equal(parsed.taskId, TASK);
    assert.equal(parsed.command, 'bash');
    assert.deepEqual(parsed.commandArgs, ['x.sh', 'a', 'b']);
  });

  it('`-h` after `--` stays a child arg (never swallowed as help)', () => {
    const parsed = parseRunTrackedArgs(['--task', TASK, '--', 'grep', '-h', 'foo']);
    assert.equal(parsed.command, 'grep');
    assert.deepEqual(parsed.commandArgs, ['-h', 'foo']);
    assert.equal(parsed.help, false);
  });

  it('`--help`/`-h` before `--` still mean help', () => {
    assert.equal(parseRunTrackedArgs(['--help']).help, true);
    assert.equal(parseRunTrackedArgs(['-h']).help, true);
  });

  it('`--` with no command after it leaves command unset (usage-error path intact)', () => {
    const parsed = parseRunTrackedArgs(['--task', TASK, '--']);
    assert.equal(parsed.taskId, TASK);
    assert.equal(parsed.command, undefined);
    assert.deepEqual(parsed.commandArgs, []);
  });
});
