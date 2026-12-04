/**
 * orchestration-turn-close tests (async-work-visibility WP-2, SPEC 2026-10-28
 * §2.5 + §2.7; REATTACHED 2026-10-28).
 *
 * The dedicated orchestration turn retired the same day it shipped: a free
 * stack waterfall run is an internal construct of the OPERATOR turn it serves
 * (row.taskId = LANE_TASK_ID = the voice task id this work belongs to), so
 * this job's close and stop bindings now attach to that operator turn. The
 * centrepiece is unchanged — the SPEC's can-fail proof 3: a registry row
 * reading `live: false` on two consecutive passes at least DEAD_GRACE_MS
 * apart closes the turn it names; a row that is dead on ONE pass (or on two
 * passes closer than the grace window, or on two passes with a live reading
 * between them) does NOT. Then the cancel binding: a turn whose ledger state
 * is already `cancelled` is the app's stop request — the job kills the row's
 * pid (only while the registry still proves it live) and never re-closes.
 *
 * §2.7's can-fail proof 4 stands as a RETIRED-VOCABULARY guard:
 * `selectRunningWithoutDispatch` still excludes HISTORIC `origin:
 * "orchestration"` rows (no writer mints them anymore) so a still-live legacy
 * row is never mistaken for an orphaned dispatch.
 *
 * Everything is injected: the registry read, the close seam, the kill seam,
 * the state file and the ledger path. No real run, no real spawn.
 */

import './test-env-guard.js';
import { describe, it, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync } from 'node:fs';
import { dirname, join } from 'node:path';
import Database from 'better-sqlite3';
import { createTempPaHome, cleanup } from './helpers.js';
import { flushLog } from '../src/lib/log.js';
import {
  runOrchestrationTurnClose,
  deriveCloseText,
  laneBriefDisplayName,
  readCloseState,
  DEAD_GRACE_MS,
  VOICE_TASK_ID_RE,
  orchestrationTurnCloseJob,
  type CloseText,
} from '../src/lib/maintenance/jobs/orchestration-turn-close.js';
import { readCompletionDedup } from '../src/lib/maintenance/jobs/orchestration-turn-complete-state.js';
import type { AsyncWorkRow } from '../src/lib/observations.js';
import { selectRunningWithoutDispatch } from '../src/lib/maintenance/jobs/voice-inbox-fallback.js';
import { findJob } from '../src/lib/maintenance/registry.js';

let tempDir: string;

beforeEach(async () => {
  tempDir = await createTempPaHome();
});

afterEach(async () => {
  flushLog();
  await cleanup(tempDir);
});

const T0 = Date.parse('2026-10-28T18:00:00.000Z');
const TASK = 'vi-abcdef123456';
const LANE = 'urb-logs';
const BRIEF = '14-lane-filelock';

/** The result detail's array fields, narrowed once. */
interface CloseDetail {
  lanes?: number;
  closed?: string[];
  killed?: number[];
  waiting?: string[];
  skipped?: string[];
  pruned?: string[];
  stateWritten?: boolean;
  queued?: string[];
  completionSkipped?: string[];
  completionStateFile?: string;
  completionStateWritten?: boolean;
}

const detailOf = (res: { detail?: Record<string, unknown> }): CloseDetail => res.detail as CloseDetail;

/** One registry row (§1.3's shape). Dead by default — the live branch clears
 *  the grace window, which is its own test. */
function row(over: Partial<AsyncWorkRow> = {}): AsyncWorkRow {
  return {
    laneId: LANE,
    taskId: TASK,
    brief: BRIEF,
    state: 'running',
    startedAt: '2026-10-28T17:47:05.123Z',
    lastTransitionAt: '2026-10-28T17:55:00.000Z',
    pid: 4242,
    live: false,
    note: 'running::14-lane-filelock',
    ...over,
  };
}

// --- the fixture ledger ----------------------------------------------------------

interface FixtureTask {
  taskId: string;
  state: string;
  /** `undefined` = a plain operator task (no origin key on task.received);
   *  `null` = NO task.received event at all. */
  origin?: string | null;
  updatedAt?: string;
  conversationId?: string;
}

/** The columns the two readers touch (selectRunningWithoutDispatch's SELECT
 *  list and readTurnStates's task columns). No CHECKs — these
 *  fixtures never exercise the transition gate. */
function seedLedger(dbPath: string, tasks: FixtureTask[]): void {
  mkdirSync(dirname(dbPath), { recursive: true });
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
    device_os TEXT, device_install TEXT, device_timezone TEXT, device_locale TEXT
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
    const updatedAt = t.updatedAt ?? '2026-10-28T17:00:00.000Z';
    db.prepare(
      `INSERT INTO tasks (task_id, tenant_id, conversation_id, routed_to, request_text, state, updated_at, created_at)
       VALUES (?, 't-1', ?, NULL, 'the request', ?, ?, ?)`
    ).run(t.taskId, t.conversationId ?? 'vi-000000000000', t.state, updatedAt, updatedAt);
    if (t.origin !== null) {
      const payload = t.origin === undefined ? JSON.stringify({ source: 'text' }) : JSON.stringify({ source: 'text', origin: t.origin });
      db.prepare(
        `INSERT INTO events (tenant_id, task_id, kind, payload_json, ts) VALUES ('t-1', ?, 'task.received', ?, ?)`
      ).run(t.taskId, payload, updatedAt);
    }
  }
  db.close();
}

interface Harness {
  statePath: string;
  ledgerPath: string;
  closeCalls: Array<{ taskId: string; text: CloseText }>;
  queueCalls: Array<{ taskId: string; prompt: string; origin: 'system' | 'operator' }>;
  killCalls: number[];
  run: (nowMs: number, rows: AsyncWorkRow[]) => Promise<{ touched: number; detail?: Record<string, unknown> }>;
}

function makeHarness(tasks: FixtureTask[]): Harness {
  const ledgerPath = join(tempDir, 'voice-inbox', 'ledger.sqlite');
  seedLedger(ledgerPath, tasks);
  const statePath = join(tempDir, 'orchestration-turn-close-state.json');
  const closeCalls: Array<{ taskId: string; text: CloseText }> = [];
  const queueCalls: Array<{ taskId: string; prompt: string; origin: 'system' | 'operator' }> = [];
  const killCalls: number[] = [];
  const run = async (nowMs: number, rows: AsyncWorkRow[]) =>
    runOrchestrationTurnClose(nowMs, {
      readLiveAsyncWork: async () => rows,
      closeTask: async (taskId, text) => {
        closeCalls.push({ taskId, text });
        return true;
      },
      queueVerificationTurn: async (taskId, prompt, origin) => {
        queueCalls.push({ taskId, prompt, origin });
        return true;
      },
      killTree: (pid) => {
        killCalls.push(pid);
      },
      statePath: () => statePath,
      ledgerPath: () => ledgerPath,
    });
  return { statePath, ledgerPath, closeCalls, queueCalls, killCalls, run };
}

// --- the registry row -> close pipeline (§2.5) ------------------------------------

describe('orchestration-turn-close: registry pins', () => {
  it('declared for host pa, 5-minute cadence, non-destructive, no targets', () => {
    const job = findJob('orchestration-turn-close');
    assert.ok(job, 'orchestration-turn-close should exist');
    assert.equal(job!.host, 'pa');
    assert.equal(job!.everyMs, DEAD_GRACE_MS);
    assert.equal(job!.destructive, false);
    assert.deepEqual(job!.targets, []);
    assert.equal(orchestrationTurnCloseJob.name, 'orchestration-turn-close');
  });

  it('the task-id grammar refuses anything that is not vi-<12 hex>', () => {
    assert.ok(VOICE_TASK_ID_RE.test('vi-abcdef123456'));
    assert.ok(!VOICE_TASK_ID_RE.test('vi-ABCDEF123456'));
    assert.ok(!VOICE_TASK_ID_RE.test('lane-01'));
    assert.ok(!VOICE_TASK_ID_RE.test('vi-short'));
  });
});

describe('orchestration-turn-close: the close text (§2.5)', () => {
  it('done / escalated / stopped-before-it-finished, from the ROW alone', () => {
    assert.equal(deriveCloseText({ state: 'done', brief: null }).summary, 'The background work finished.');
    assert.equal(
      deriveCloseText({ state: 'escalated', brief: null }).summary,
      'The background work finished, but some of it was escalated.'
    );
    const stopped = deriveCloseText({ state: 'running', brief: '14-lane-filelock' });
    assert.equal(stopped.summary, 'The background work stopped before it finished. It was working on lane filelock.');
    assert.equal(stopped.summary, stopped.short, 'the whole message IS the short one');
    assert.equal(
      deriveCloseText({ state: 'failed', brief: '09-quota-parse' }).summary,
      'The background work stopped before it finished. It was working on quota parse.',
      'a HALTed lane (last token failed) takes the stopped sentence with the brief name'
    );
    assert.equal(
      deriveCloseText({ state: 'blocked', brief: null }).summary,
      'The background work stopped before it finished.',
      'no brief -> no name clause'
    );
  });

  it('the brief display name is the lane display-name rule, not the raw basename', () => {
    assert.equal(laneBriefDisplayName('14-lane-filelock'), 'lane filelock');
    assert.equal(laneBriefDisplayName('01_alpha_beta'), 'alpha beta');
  });
});

describe('orchestration-turn-close: the grace window (§2.5, can-fail proof 3)', () => {
  it('closes only after live:false holds across two passes >= DEAD_GRACE_MS apart', async () => {
    const h = makeHarness([{ taskId: TASK, state: 'running' }]);

    // Pass 1 (t0): first dead reading — recorded, nothing closed.
    let res = await h.run(T0, [row()]);
    assert.deepEqual(detailOf(res).closed, []);
    assert.deepEqual(detailOf(res).waiting, [TASK]);
    assert.equal(h.closeCalls.length, 0);
    const after1 = readCloseState(h.statePath);
    assert.ok(after1.deadSince[TASK], 'the first dead reading is recorded');

    // Pass 2 (t0 + grace - 1min): still inside the window — no close.
    res = await h.run(T0 + DEAD_GRACE_MS - 60_000, [row()]);
    assert.deepEqual(detailOf(res).closed, []);
    assert.equal(h.closeCalls.length, 0);

    // Pass 3 (t0 + grace): the window has held — close, once.
    res = await h.run(T0 + DEAD_GRACE_MS, [row()]);
    assert.deepEqual(detailOf(res).closed, [TASK]);
    const close0: { taskId: string; text: CloseText } | undefined = h.closeCalls[0];
    assert.ok(close0, 'exactly one close call was made');
    assert.equal(close0.taskId, TASK);
    assert.match(
      close0.text.summary,
      /^The background work stopped before it finished\. It was working on lane filelock\.$/
    );

    // Pass 4: the closed turn is remembered — never re-closed.
    res = await h.run(T0 + DEAD_GRACE_MS + 60_000, [row()]);
    assert.deepEqual(detailOf(res).closed, []);
    assert.equal(h.closeCalls.length, 1);
  });

  it('a live reading between two dead ones RESTARTS the window (two CONSECUTIVE passes)', async () => {
    const h = makeHarness([{ taskId: TASK, state: 'running' }]);

    // Dead, then ALIVE again (the lane-silence-watchdog relaunch): the window
    // clears — the lane came back, exactly what the grace window protects.
    await h.run(T0, [row()]);
    let res = await h.run(T0 + 60_000, [row({ live: true })]);
    assert.deepEqual(detailOf(res).waiting, []);
    assert.equal(readCloseState(h.statePath).deadSince[TASK], undefined);

    // Dead again past the original t0 + grace: a FRESH window starts — no
    // close, because the two dead readings were not consecutive.
    res = await h.run(T0 + DEAD_GRACE_MS + 60_000, [row()]);
    assert.deepEqual(detailOf(res).closed, []);
    assert.deepEqual(detailOf(res).waiting, [TASK]);
    assert.equal(h.closeCalls.length, 0);
  });

  it('the turn state finished by its executor is left alone; the pid kill waits for a cancelled turn', async () => {
    const h = makeHarness([{ taskId: TASK, state: 'done' }]);
    const res = await h.run(T0 + DEAD_GRACE_MS, [row()]);
    assert.deepEqual(detailOf(res).closed, []);
    assert.equal(h.closeCalls.length, 0);
    assert.equal(h.killCalls.length, 0);
  });

  it('an ORIGIN-LESS (operator) turn named by a dead row IS closed — the reattachment pin', async () => {
    // The 2026-10-28 reattachment: the served turn is the operator's own
    // (a plain task.received with no origin key). The old origin gate would
    // have skipped it as `not-orchestration`; the job must close it across
    // the same two-pass grace window.
    const h = makeHarness([{ taskId: TASK, state: 'running' }]);
    await h.run(T0, [row()]);
    const res = await h.run(T0 + DEAD_GRACE_MS, [row()]);
    assert.deepEqual(detailOf(res).closed, [TASK]);
    assert.equal(h.closeCalls.length, 1);
  });

  it('a lane with no task id, or an unknown turn, is skipped; a system turn gets the same window', async () => {
    const h = makeHarness([
      { taskId: TASK, state: 'running', origin: 'system' }, // a handoff turn the run is serving
    ]);
    const res = await h.run(T0, [
      row({ taskId: null, laneId: 'bare' }),
      row({ taskId: 'vi-000000000000', laneId: 'ghost' }), // not in the ledger
      row(), // the system turn
    ]);
    assert.deepEqual(detailOf(res).closed, []);
    assert.equal(h.closeCalls.length, 0);
    assert.equal(h.killCalls.length, 0);
    const skipped: string[] = detailOf(res).skipped ?? [];
    assert.ok(skipped.some((s) => s.endsWith('=no-task')));
    assert.ok(skipped.some((s) => s.endsWith('=unknown-task')));
    // The system turn is NOT origin-gated anymore: it takes its first dead
    // reading like any served turn (asserted via the waiting list).
    assert.deepEqual(detailOf(res).waiting, [TASK]);
  });

  it('an unreadable registry read leaves everything alone (fail-open, nothing closed)', async () => {
    const ledgerPath = join(tempDir, 'voice-inbox', 'ledger.sqlite');
    seedLedger(ledgerPath, [{ taskId: TASK, state: 'running' }]);
    const res = await runOrchestrationTurnClose(T0, {
      readLiveAsyncWork: async () => {
        throw new Error('registry boom');
      },
      statePath: () => join(tempDir, 'state.json'),
      ledgerPath: () => ledgerPath,
    });
    assert.equal(res.touched, 0);
    assert.deepEqual(detailOf(res).closed, undefined);
  });
});

describe('orchestration-turn-close: the cancel binding (§2.5)', () => {
  it('a cancelled operator turn is a STOP request: the live row pid is killed, the turn never re-closed', async () => {
    const h = makeHarness([{ taskId: TASK, state: 'cancelled' }]);
    const res = await h.run(T0, [row({ live: true, pid: 4242, state: 'running' })]);
    assert.equal(h.killCalls.length, 1);
    assert.equal(h.killCalls[0], 4242);
    assert.deepEqual(h.closeCalls, [], 'a stop request is not a close');
    assert.equal(res.touched, 1, 'the kill counts as the pass touch');
  });

  it('a cancelled turn whose row reads dead kills NOTHING (a stale row recycled pid)', async () => {
    const h = makeHarness([{ taskId: TASK, state: 'cancelled' }]);
    await h.run(T0, [row({ live: false, pid: 4242, state: 'running' })]);
    assert.equal(h.killCalls.length, 0);
  });

  it('a cancelled turn with no pid to kill is a silent no-op', async () => {
    const h = makeHarness([{ taskId: TASK, state: 'cancelled' }]);
    await h.run(T0, [row({ live: true, pid: null, state: 'running' })]);
    assert.equal(h.killCalls.length, 0);
    assert.equal(h.closeCalls.length, 0);
  });
});

// --- Completion arm (WP-2) can-fail proofs ---

describe('orchestration-turn-close: completion arm (WP-2, brief 02b can-fail proofs)', () => {
  // Proof 1: Live-row completion queues the wake; no row, no wake.
  it('proof 1: done row + running turn queues verification; remove row -> zero calls', async () => {
    const h = makeHarness([{ taskId: TASK, state: 'running' }]);
    const doneRow = row({ state: 'done', live: false, brief: '14-lane-filelock' });

    // First pass: live row (state done) + running turn -> queues verification
    let res = await h.run(T0, [doneRow]);
    assert.equal(h.queueCalls.length, 1, 'exactly one queueVerificationTurn call');
    assert.equal(h.queueCalls[0].taskId, TASK);
    assert.match(h.queueCalls[0].prompt, /The background work you started has finished/);
    assert.equal(h.queueCalls[0].origin, 'system');
    assert.deepEqual(detailOf(res).queued, [TASK]);
    assert.deepEqual(detailOf(res).closed, [], 'completion arm skips dead-run close');

    // Verify dedup file has the stamp
    const dedup = readCompletionDedup(join(tempDir, 'orchestration-turn-complete-state.json'));
    assert.ok(dedup.entries[TASK], 'dedup file stamped with taskId');

    // Second pass: remove the row (empty array) -> zero calls
    h.queueCalls.length = 0;
    res = await h.run(T0 + 60_000, []);
    assert.equal(h.queueCalls.length, 0, 'no row -> no queue call');
    assert.deepEqual(detailOf(res).queued, []);
  });

  // Proof 2: Terminal-both still wakes; taskless row does nothing.
  it('proof 2: terminal turn (done) + done row still queues wake (holding-note repair); taskless row no-op', async () => {
    const h = makeHarness([{ taskId: TASK, state: 'done' }]);
    const doneRow = row({ state: 'done', live: false, brief: '14-lane-filelock' });

    // Terminal turn + done row -> STILL queues (holding-note repair)
    let res = await h.run(T0, [doneRow]);
    assert.equal(h.queueCalls.length, 1, 'terminal turn still queues wake');
    assert.equal(h.queueCalls[0].taskId, TASK);
    assert.match(h.queueCalls[0].prompt, /Your earlier reply on this task was a holding note/);
    assert.equal(h.queueCalls[0].origin, 'system');
    assert.deepEqual(detailOf(res).queued, [TASK]);

    // Pair assertion: row with taskId: null -> no call, no close, nothing in dedup
    h.queueCalls.length = 0;
    res = await h.run(T0 + 60_000, [row({ taskId: null, state: 'done', live: false, laneId: 'bare' })]);
    assert.equal(h.queueCalls.length, 0, 'taskless row -> no queue call');
    assert.deepEqual(detailOf(res).queued, []);
    assert.deepEqual(detailOf(res).closed, []);
    const dedup2 = readCompletionDedup(join(tempDir, 'orchestration-turn-complete-state.json'));
    assert.equal(Object.keys(dedup2.entries).length, 1, 'dedup unchanged (only TASK from first call)');
  });

  // Proof 3: Dedup: second pass over the same row queues nothing.
  it('proof 3: dedup - second pass over same row queues zero and skips dead-run close', async () => {
    const h = makeHarness([{ taskId: TASK, state: 'running' }]);
    const doneRow = row({ state: 'done', live: false, brief: '14-lane-filelock' });

    // Pass 1: queues once
    let res = await h.run(T0, [doneRow]);
    assert.equal(h.queueCalls.length, 1);
    assert.deepEqual(detailOf(res).queued, [TASK]);
    assert.deepEqual(detailOf(res).closed, []);

    // Pass 2: same row again -> zero queues, zero closes
    h.queueCalls.length = 0;
    h.closeCalls.length = 0;
    res = await h.run(T0 + 60_000, [doneRow]);
    assert.equal(h.queueCalls.length, 0, 'dedup blocks second queue');
    assert.deepEqual(detailOf(res).queued, []);
    assert.deepEqual(detailOf(res).closed, [], 'dead-run close also skipped on pass 2');
    assert.deepEqual(detailOf(res).completionSkipped, [TASK], 'completionSkipped surfaces the dedup hit');
  });
});

// --- §2.7: the voice-inbox-fallback exclusion (can-fail proof 4) ------------------

describe('selectRunningWithoutDispatch: the orchestration exclusion (§2.7, can-fail proof 4)', () => {
  const dbPath = () => join(tempDir, 'voice-inbox', 'ledger-27.sqlite');
  const CUTOFF = '2026-10-28T18:30:00.000Z';

  function seedOne(origin: string | null | undefined): void {
    seedLedger(dbPath(), [
      {
        taskId: TASK,
        state: 'running',
        origin,
        updatedAt: '2026-10-28T17:00:00.000Z', // well past any running cutoff
        conversationId: 'vi-1234567890ab',
      },
    ]);
  }

  it('an aged orchestration turn is NOT selected; the same fixture without the marker IS', () => {
    seedOne('orchestration');
    assert.deepEqual(selectRunningWithoutDispatch(dbPath(), CUTOFF), [], 'the exclusion holds at the SELECT');

    // The mutation: the marker removed (a plain operator running row) -> the
    // select fires. Same db shape, same age, one row.
    const db = new Database(dbPath());
    db.prepare('DELETE FROM events').run();
    db.close();
    const rows = selectRunningWithoutDispatch(dbPath(), CUTOFF);
    assert.equal(rows.length, 1, 'without the marker the row is selected');
    assert.equal(rows[0].task_id, TASK);
    assert.equal(rows[0].worker_dispatch_id, '', 'dispatch-id machinery never engages');
  });

  it('a SYSTEM-origin running row is still selected — only orchestration is excluded', () => {
    seedOne('system');
    const rows = selectRunningWithoutDispatch(dbPath(), CUTOFF);
    assert.equal(rows.length, 1, 'the exclusion is the orchestration origin, not "any machine origin"');
  });

  it('a young orchestration turn is excluded by the origin, the cutoff untouched', () => {
    seedOne('orchestration');
    const rows = selectRunningWithoutDispatch(dbPath(), '2026-10-28T16:30:00.000Z');
    assert.deepEqual(rows, [], 'nothing past the cutoff either way');
  });
});
