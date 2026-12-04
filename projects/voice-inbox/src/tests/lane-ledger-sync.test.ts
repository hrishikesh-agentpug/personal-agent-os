/**
 * WP-1 (vi operator-visibility wave, 2026-10-15) — lane-ledger-sync:
 * the server-side routed→running stamp a wake/append continuation accept
 * applies to the follow-up turn's ledger task rows.
 *
 *   LS1. a `routed` row is marked `running` with `worker_resource` set, one
 *        `task.progress` event whose payload carries the resource; count 1;
 *   LS2. rows already `running`/`done` are untouched (idempotency: count 0,
 *        no state change, no worker_resource, no new events);
 *   LS3. a malformed id and a missing task id are skipped without throwing;
 *   LS4. mixed batch: only the `routed` rows move, the count counts stamps.
 *
 * Harness: a temp-dir ledger built from the REAL LEDGER_SCHEMA_SQL import
 * (openLedger, in-package — no hand-copied fixture). The module's ledger-path
 * test seam points the sync's own connection at the temp file; the seeding
 * connection is closed before cleanup (EBUSY rule).
 */
import { describe, it, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import Database from 'better-sqlite3';
import {
  createTask,
  getTask,
  listEvents,
  openLedger,
  tenantIdForTelegramUser,
  transitionTask,
  upsertTenant,
} from '../ledger.js';
import {
  markLaneTasksRunning,
  markLaneTasksParked,
  markTasksFailed,
  selectNonTerminalTaskIds,
  selectResumableTaskIds,
  _setLaneLedgerSyncLedgerPathForTest,
} from '../lane-ledger-sync.js';

const TENANT = tenantIdForTelegramUser(111);
const RESOURCE = 'pwa-0_0-th173';

let DIR = '';
let DB_PATH = '';
let db: Database.Database;

function seedTask(
  state: 'routed' | 'running' | 'done' | 'awaiting_input' | 'failed' | 'cancelled' | 'transcribe_failed',
  text = 'follow-up request',
): string {
  // The transcription lane is born `transcribing` (INSERT-time state —
  // `received → transcribing` is not a legal move) and dies transcribe_failed.
  const taskId =
    state === 'transcribe_failed'
      ? createTask(db, TENANT, { source: 'text', requestText: text, initialState: 'transcribing' }).task_id
      : createTask(db, TENANT, { source: 'text', requestText: text }).task_id;
  const path: Array<{
    to: 'routed' | 'running' | 'done' | 'awaiting_input' | 'failed' | 'cancelled' | 'transcribe_failed';
    kind: 'task.routed' | 'task.progress' | 'task.completed' | 'task.failed' | 'task.cancelled' | 'task.input_needed';
  }> = [];
  if (state !== 'transcribe_failed') path.push({ to: 'routed', kind: 'task.routed' });
  if (state === 'running' || state === 'done' || state === 'awaiting_input' || state === 'failed') {
    path.push({ to: 'running', kind: 'task.progress' });
  }
  if (state === 'awaiting_input') path.push({ to: 'awaiting_input', kind: 'task.input_needed' });
  if (state === 'done') path.push({ to: 'done', kind: 'task.completed' });
  if (state === 'failed') path.push({ to: 'failed', kind: 'task.failed' });
  if (state === 'cancelled') path.push({ to: 'cancelled', kind: 'task.cancelled' });
  if (state === 'transcribe_failed') path.push({ to: 'transcribe_failed', kind: 'task.failed' });
  for (const step of path) {
    transitionTask(db, TENANT, taskId, step.to, { eventKind: step.kind });
  }
  return taskId;
}

beforeEach(() => {
  DIR = mkdtempSync(join(tmpdir(), 'lane-ledger-sync-'));
  DB_PATH = join(DIR, 'ledger.sqlite');
  db = openLedger(DB_PATH);
  upsertTenant(db, { telegramUserId: 111, telegramChatId: -100111, displayName: 'Tenant A' });
  // Exercise the seam itself: the sync opens its own short-lived connection,
  // pointed at this test's temp ledger for the duration of the test.
  _setLaneLedgerSyncLedgerPathForTest(DB_PATH);
});

afterEach(() => {
  _setLaneLedgerSyncLedgerPathForTest(undefined);
  try {
    db.close();
  } catch {
    /* already closed */
  }
  rmSync(DIR, { recursive: true, force: true });
});

describe('lane-ledger-sync: markLaneTasksRunning (WP-1)', () => {
  it('LS1: marks a routed row running with worker_resource and a task.progress event carrying the resource', () => {
    const taskId = seedTask('routed');

    const marked = markLaneTasksRunning([taskId], RESOURCE);

    assert.equal(marked, 1, `one row stamped, got ${marked}`);
    const row = getTask(db, TENANT, taskId);
    assert.ok(row, 'row exists');
    assert.equal(row!.state, 'running', `state: ${row!.state}`);
    assert.equal(row!.worker_resource, RESOURCE, `worker_resource: ${row!.worker_resource}`);
    assert.equal(row!.worker_dispatch_id, null, 'worker_dispatch_id stays NULL (no dispatch exists at accept time)');
    const events = listEvents(db, TENANT, taskId);
    const progress = events.filter((e) => e.kind === 'task.progress');
    assert.equal(progress.length, 1, `exactly one task.progress event, got ${JSON.stringify(events.map((e) => e.kind))}`);
    assert.equal(progress[0]!.summary, "Picked up by the conversation's lane session");
    const payload = JSON.parse(progress[0]!.payload_json) as { worker_resource?: string };
    assert.equal(
      payload.worker_resource,
      RESOURCE,
      `payload carries the resource: ${progress[0]!.payload_json}`,
    );
  });

  it('LS5: opts.from received moves a received follow-up row to running; the default still leaves it untouched', () => {
    const taskId = createTask(db, TENANT, { source: 'text', requestText: 'follow-up request' }).task_id;
    assert.equal(markLaneTasksRunning([taskId], RESOURCE), 0);
    assert.equal(getTask(db, TENANT, taskId)!.state, 'received');
    assert.equal(markLaneTasksRunning([taskId], RESOURCE, undefined, { from: ['received', 'routed'] }), 1);
    const row = getTask(db, TENANT, taskId)!;
    assert.equal(row.state, 'running');
    assert.equal(row.worker_resource, RESOURCE);
  });

  it('LS2: a row already running or done is untouched (idempotent no-op, count 0)', () => {
    const runningId = seedTask('running');
    const doneId = seedTask('done');
    const runningEventsBefore = listEvents(db, TENANT, runningId).length;
    const doneEventsBefore = listEvents(db, TENANT, doneId).length;

    const marked = markLaneTasksRunning([runningId, doneId], RESOURCE);

    assert.equal(marked, 0, `nothing stamped, got ${marked}`);
    const running = getTask(db, TENANT, runningId);
    const done = getTask(db, TENANT, doneId);
    assert.equal(running!.state, 'running', 'running row keeps its state');
    assert.equal(done!.state, 'done', 'done row keeps its state');
    assert.equal(running!.worker_resource, null, 'running row gains no worker_resource from the sync');
    assert.equal(done!.worker_resource, null, 'done row gains no worker_resource from the sync');
    assert.equal(listEvents(db, TENANT, runningId).length, runningEventsBefore, 'no new event on the running row');
    assert.equal(listEvents(db, TENANT, doneId).length, doneEventsBefore, 'no new event on the done row');
  });

  it('LS3: a malformed id and a missing task id are skipped without throwing', () => {
    const taskId = seedTask('routed');

    const marked = markLaneTasksRunning(['garbage', 'vi-0000000000ff', taskId], RESOURCE);

    assert.equal(marked, 1, `only the real routed row stamped, got ${marked}`);
    assert.equal(getTask(db, TENANT, taskId)!.state, 'running');
  });

  it('LS4: a mixed batch stamps only the routed rows and counts stamps', () => {
    const routedId = seedTask('routed');
    const runningId = seedTask('running');
    const awaitingId = seedTask('awaiting_input');

    const marked = markLaneTasksRunning([routedId, runningId, awaitingId], RESOURCE);

    assert.equal(marked, 1, `only the routed row stamped, got ${marked}`);
    assert.equal(getTask(db, TENANT, routedId)!.state, 'running');
    assert.equal(getTask(db, TENANT, routedId)!.worker_resource, RESOURCE);
    assert.equal(getTask(db, TENANT, runningId)!.state, 'running', 'already-running row untouched');
    assert.equal(getTask(db, TENANT, runningId)!.worker_resource, null, 'already-running row keeps its identity field');
    assert.equal(getTask(db, TENANT, awaitingId)!.state, 'awaiting_input', 'awaiting row untouched');
    assert.equal(getTask(db, TENANT, awaitingId)!.worker_resource, null, 'awaiting row gains no identity');
  });
});

/**
 * WP-4 — the completion arm's ledger primitives:
 *
 *   WF1. markTasksFailed moves `running` and `routed` rows to `failed` with
 *        the reason as the paired `task.failed` event summary;
 *   WF2. terminal rows (done/failed/cancelled/transcribe_failed) are untouched
 *        — the selection is the dedup, no double-close, no new events;
 *   WF3. malformed and missing ids are skipped without throwing;
 *   WF4. selectNonTerminalTaskIds returns exactly the non-terminal rows (the
 *        arm's idempotency) in input order, malformed/missing/terminal never.
 */
describe('lane-ledger-sync: WP-4 failure arm + non-terminal selection', () => {
  it('WF1: marks running and routed rows failed with the reason as the task.failed summary', () => {
    const routedId = seedTask('routed');
    const runningId = seedTask('running');

    const marked = markTasksFailed([routedId, runningId], 'worker crashed: boom');

    assert.equal(marked, 2, `both open rows marked, got ${marked}`);
    for (const taskId of [routedId, runningId]) {
      const row = getTask(db, TENANT, taskId);
      assert.equal(row!.state, 'failed', `state: ${row!.state}`);
      const failed = listEvents(db, TENANT, taskId).filter((e) => e.kind === 'task.failed');
      assert.equal(failed.length, 1, `exactly one task.failed on ${taskId}`);
      assert.equal(failed[0]!.summary, 'worker crashed: boom');
    }
  });

  it('WF2: terminal rows are untouched (idempotent no-op, count 0)', () => {
    const doneId = seedTask('done');
    const failedId = seedTask('failed');
    const cancelledId = seedTask('cancelled');
    const transcribeFailedId = seedTask('transcribe_failed');
    const ids = [doneId, failedId, cancelledId, transcribeFailedId];
    const countsBefore = ids.map((id) => listEvents(db, TENANT, id).length);

    const marked = markTasksFailed(ids, 'late arm');

    assert.equal(marked, 0, `nothing marked, got ${marked}`);
    assert.equal(getTask(db, TENANT, doneId)!.state, 'done');
    assert.equal(getTask(db, TENANT, failedId)!.state, 'failed');
    assert.equal(getTask(db, TENANT, cancelledId)!.state, 'cancelled');
    assert.equal(getTask(db, TENANT, transcribeFailedId)!.state, 'transcribe_failed');
    for (const [i, id] of ids.entries()) {
      assert.equal(listEvents(db, TENANT, id).length, countsBefore[i], `no new event on ${id}`);
    }
  });

  it('WF3: malformed and missing ids are skipped without throwing', () => {
    const routedId = seedTask('routed');

    const marked = markTasksFailed(['garbage', 'vi-0000000000ff', routedId], 'boom');

    assert.equal(marked, 1, `only the real row marked, got ${marked}`);
    assert.equal(getTask(db, TENANT, routedId)!.state, 'failed');
  });

  it('WF4: selectNonTerminalTaskIds returns exactly the open rows, in input order', () => {
    const routedId = seedTask('routed');
    const runningId = seedTask('running');
    const awaitingId = seedTask('awaiting_input');
    const doneId = seedTask('done');
    const cancelledId = seedTask('cancelled');
    const transcribeFailedId = seedTask('transcribe_failed');

    const open = selectNonTerminalTaskIds([
      cancelledId,
      'garbage',
      routedId,
      doneId,
      'vi-0000000000ff',
      runningId,
      transcribeFailedId,
      awaitingId,
    ]);

    assert.deepEqual(open, [routedId, runningId, awaitingId], `open rows: ${JSON.stringify(open)}`);
    assert.deepEqual(selectNonTerminalTaskIds([]), [], 'empty input selects nothing (no ledger open)');
  });
});

/**
 * answer-completeness WP-D (2026-10-30) — the resume-on-close selection:
 * `selectResumableTaskIds` is `selectNonTerminalTaskIds` minus ids sitting at
 * `awaiting_input` (an open ask owns the task; the arm must never resume over
 * it). Same ledger reader, one pass, never throws.
 *
 *   LS-R1. routed/running selected in input order; awaiting_input, every
 *          terminal state, malformed and missing ids never selected.
 */
describe('lane-ledger-sync: selectResumableTaskIds (answer-completeness WP-D)', () => {
  it('LS-R1: non-terminal minus awaiting_input, in input order', () => {
    const routedId = seedTask('routed');
    const runningId = seedTask('running');
    const awaitingId = seedTask('awaiting_input');
    const doneId = seedTask('done');
    const failedId = seedTask('failed');

    const resumable = selectResumableTaskIds([
      doneId,
      'garbage',
      routedId,
      awaitingId,
      'vi-0000000000ff',
      failedId,
      runningId,
    ]);

    assert.deepEqual(resumable, [routedId, runningId], `resumable rows: ${JSON.stringify(resumable)}`);
assert.deepEqual(selectResumableTaskIds([]), [], 'empty input selects nothing (no ledger open)');
});

/**
 * WP-P1 — a parked lane task must leave `running` in the ledger
 *
 *   PA1. a running task on a thread that parks -> ledger state `routed`,
 *        worker_resource null, a parked-event exists.
 *   PA2. a task already `done` / `awaiting_input` on the same thread ->
 *        state unchanged.
 *   PA3. markLaneTasksParked with unknown or malformed ids -> returns 0, no throw.
 *   PA4 (refute-check): after parking then re-running markLaneTasksRunning ->
 *        state back to `running`.
 */
describe('lane-ledger-sync: markLaneTasksParked (WP-P1)', () => {
  beforeEach(() => {
    _setLaneLedgerSyncLedgerPathForTest(DB_PATH);
  });

  afterEach(() => {
    _setLaneLedgerSyncLedgerPathForTest(undefined);
  });

  it('PA1: a running task on a thread that parks -> ledger state `routed`, worker_resource null', () => {
    const runningId = seedTask('running');
    const marked = markLaneTasksParked([runningId]);
    assert.equal(marked, 1, `one row moved, got ${marked}`);
    const row = getTask(db, TENANT, runningId);
    assert.equal(row!.state, 'routed', `state: ${row!.state}`);
    assert.equal(row!.worker_resource, null, `worker_resource: ${row!.worker_resource}`);
    const events = listEvents(db, TENANT, runningId);
    const parkedEvents = events.filter((e) => e.kind === 'task.progress');
    assert.ok(parkedEvents.length > 0, `parked event exists, got ${JSON.stringify(events.map((e) => e.kind))}`);
  });

  it('PA2: a task already `done` / `awaiting_input` on the same thread -> state unchanged', () => {
    const doneId = seedTask('done');
    const awaitingId = seedTask('awaiting_input');
    const marked = markLaneTasksParked([doneId, awaitingId]);
    assert.equal(marked, 0, `nothing moved, got ${marked}`);
    assert.equal(getTask(db, TENANT, doneId)!.state, 'done', 'done row keeps its state');
    assert.equal(getTask(db, TENANT, awaitingId)!.state, 'awaiting_input', 'awaiting row keeps its state');
  });

  it('PA3: markLaneTasksParked with unknown or malformed ids -> returns 0, no throw', () => {
    const marked = markLaneTasksParked(['garbage', 'vi-0000000000ff', 'vi-invalid']);
    assert.equal(marked, 0, `zero moved, got ${marked}`);
  });

  it('PA4 (refute-check): after parking then re-running markLaneTasksRunning -> state back to `running`', () => {
    const runningId = seedTask('running');
    markLaneTasksParked([runningId]);
    const runningAfterPark = getTask(db, TENANT, runningId);
    assert.equal(runningAfterPark!.state, 'routed', 'state is routed after park');
    const reMarked = markLaneTasksRunning([runningId], RESOURCE);
    assert.equal(reMarked, 1, `re-mark succeeds, got ${reMarked}`);
    const row = getTask(db, TENANT, runningId);
    assert.equal(row!.state, 'running', `state back to running: ${row!.state}`);
  });
});
});
