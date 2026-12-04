/**
 * WP-9b — in-server reconcile step (the PWA lane reconciler).
 *
 * Harness: the REAL pa lane-thread store in a temp dir (so `settleOrphanedThread`
 * runSeq gates, cancellation and the claim path are the shipped ones), real
 * `lane-liveness` predicates, and INJECTED verdict inputs (task states, in-flight
 * set, worker-pids entries, process snapshot) plus a fake clock. Nothing here
 * reads the live process table or the live `~/.pa` store.
 */

import { describe, it, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  reconcilePwaLanes,
  pickTaskOwner,
  _resetLaneReconcileForTest,
  LANE_TERMINAL_CLOSE_GRACE_MS,
  CLOSED_ALL_TERMINAL,
  CLOSED_ALL_TERMINAL_RUNNING,
  type LaneReconcileDeps,
} from '../lane-reconcile.js';
import { _resetLaneStatusesForTest, laneStatusFor } from '../lane-status.js';
import * as store from '../../../../pa/dist/src/lib/lane-engine/thread-store.js';
import * as laneLiveness from '../../../../pa/dist/src/lib/lane-engine/lane-liveness.js';

type ThreadRecord = import('../../../../pa/dist/src/lib/lane-engine/thread-store.js').ThreadRecord;
type LaneRunVerdict = import('../../../../pa/dist/src/lib/lane-engine/lane-liveness.js').LaneRunVerdict;
type WorkerPidEntry = import('../../../../pa/dist/src/worker-pids.js').WorkerPidEntry;
type ProcessRecord = import('../../../../pa/dist/src/process-tree.js').ProcessRecord;

const KEY = '0_5';
const RESOURCE = 'pwa-0_5-th1';
const T0 = Date.parse('2026-10-23T01:00:00Z');
const iso = (ms: number) => new Date(ms).toISOString();

let dir: string;

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'vi-lane-reconcile-'));
  store.configureThreadStore({
    channel: 'pwa',
    rootDir: () => dir,
    maxRunning: 10,
    maxGoalChars: 20_000,
    maxVoiceTaskIds: 5,
    emitTopicEvents: false,
  });
  _resetLaneReconcileForTest();
  _resetLaneStatusesForTest();
});

afterEach(() => {
  rmSync(dir, { recursive: true, force: true });
  store._resetThreadStoreConfigForTest();
});

async function addRec(opts: {
  n?: number;
  queued?: boolean;
  taskIds?: string[];
  conversationId?: string;
  title?: string;
  goal?: string;
  runState?: ThreadRecord['runState'];
}): Promise<ThreadRecord> {
  const created = await store.createThread(KEY, {
    title: opts.title ?? 'work the thing',
    goal: opts.goal ?? 'do the original task thoroughly',
    workdir: 'D:/work',
    ...(opts.taskIds !== undefined ? { voiceTaskIds: opts.taskIds } : {}),
    ...(opts.conversationId !== undefined ? { conversationId: opts.conversationId } : {}),
    startQueued: opts.queued === true,
  });
  assert.ok(created.ok, `createThread refused: ${!created.ok ? created.reason : ''}`);
  if (opts.runState !== undefined) {
    await store.updateThread(KEY, created.thread.id, { runState: opts.runState });
    return (await store.readThreadsSnapshot(KEY)).find((r) => r.id === created.thread.id)!;
  }
  return created.thread;
}

interface Harness {
  clock: number;
  states: Map<string, { state: string }>;
  inFlight: Set<string>;
  entries: WorkerPidEntry[];
  snapshot: Map<number, ProcessRecord>;
  kills: Array<{ resource: string; dispatchId: string | undefined }>;
  signals: string[];
  logs: Array<{ level: string; line: string; detail?: Record<string, unknown> }>;
  watched: (key: string, id: string) => boolean;
}

function harness(): Harness {
  return {
    clock: T0,
    states: new Map(),
    inFlight: new Set(),
    entries: [],
    snapshot: new Map(),
    kills: [],
    signals: [],
    logs: [],
    watched: () => false,
  };
}

function deps(h: Harness): LaneReconcileDeps {
  return {
    store,
    laneEngine: {
      isThreadExecutionInFlight: (_key: string, id: string) => h.inFlight.has(id),
      signalThreadInterrupt: (resource: string, runSeq: number) => {
        h.signals.push(`${resource}:${runSeq}`);
      },
    },
    laneLiveness: { ...laneLiveness, resolveWorkerStartDeadlineMs: () => 90_000 },
    listWorkerPids: async () => h.entries,
    getProcessSnapshot: async () => h.snapshot,
    stopWorkerByResource: async (resource: string, _deps: undefined, dispatchId?: string) => {
      h.kills.push({ resource, dispatchId });
      return 1;
    },
    voiceInboxTaskStates: (ids: readonly string[]) => {
      const m = new Map<string, { state: string }>();
      for (const id of ids) {
        const s = h.states.get(id);
        if (s !== undefined) m.set(id, s);
      }
      return m;
    },
    conversationOf: (rec: ThreadRecord) => rec.conversationId,
    isAdoptionWatched: h.watched,
    log: (level, line, detail) => h.logs.push({ level, line, detail }),
    now: () => h.clock,
  };
}

function liveWorker(pid: number): { entries: WorkerPidEntry[]; snapshot: Map<number, ProcessRecord> } {
  return {
    entries: [{ pid, spawnedBy: 1, worker: 'claude', skill: RESOURCE, startedAt: iso(T0 - 60_000) }],
    snapshot: new Map([[pid, { parentPid: 1, cmdline: 'claude', createdMs: T0 - 60_000 }]]),
  };
}

/** A non-empty snapshot with NO live worker for the resource: findLiveWorkerPid → null. */
function emptyEvidence(): Map<number, ProcessRecord> {
  return new Map([[999_999, { parentPid: 1, cmdline: 'unrelated', createdMs: T0 }]]);
}

const warnLines = (h: Harness) => h.logs.filter((l) => l.level === 'warn').map((l) => l.line);

describe('lane reconcile — A1 all-terminal close', () => {
  it('LR1 (serial hostage): running record with a live worker is closed after the grace, worker stopped, the queued record then claims', async () => {
    const h = harness();
    const t1 = await addRec({
      taskIds: ['vi-aaaaaaaaaaaa'],
      conversationId: 'vi-aaaaaaaaaaaa',
      runState: { runSeq: 0, phase: 'worker-started', since: iso(T0), dispatchId: 'disp-1' },
    });
    const t2 = await addRec({
      queued: true,
      taskIds: ['vi-bbbbbbbbbbbb'],
      conversationId: 'vi-aaaaaaaaaaaa',
    });
    h.states.set('vi-aaaaaaaaaaaa', { state: 'done' });
    h.states.set('vi-bbbbbbbbbbbb', { state: 'routed' });
    h.inFlight.add(t1.id);
    const live = liveWorker(4242);
    h.entries = live.entries;
    h.snapshot = live.snapshot as Map<number, ProcessRecord>;

    const first = await reconcilePwaLanes(deps(h));
    assert.equal(first.closed, 0, 'first pass only starts the grace clock');
    assert.equal((await store.readThreadsSnapshot(KEY)).find((r) => r.id === t1.id)!.status, 'running');

    // LR8: the status published from that first pass explains the wait.
    assert.equal(
      laneStatusFor('vi-bbbbbbbbbbbb')?.kind,
      'queued-behind-conversation',
      'queued task behind a running record in the same conversation'
    );

    h.clock = T0 + LANE_TERMINAL_CLOSE_GRACE_MS;
    const second = await reconcilePwaLanes(deps(h));
    assert.equal(second.closed, 1);
    const closed = (await store.readThreadsSnapshot(KEY)).find((r) => r.id === t1.id)!;
    assert.equal(closed.status, 'cancelled');
    assert.equal(closed.lastError, CLOSED_ALL_TERMINAL_RUNNING);
    assert.deepEqual(h.signals, [`${RESOURCE}:0`], 'interrupt signalled for the closed run');
    assert.deepEqual(h.kills, [{ resource: RESOURCE, dispatchId: 'disp-1' }], 'worker stopped by dispatch id');
    const log = h.logs.find((l) => l.line === 'lane record closed: every task already finished');
    assert.ok(log, 'close logged');
    assert.equal(log!.detail?.killed, true);

    // The serial slot is free: the queued follower claims.
    const claimed = await store.claimThreadStarts(KEY, {
      serial: true,
      conversationKeyFor: (r: ThreadRecord) => r.conversationId,
    });
    assert.deepEqual(claimed.map((r) => r.id), [t2.id]);
    assert.equal((await store.readThreadsSnapshot(KEY)).find((r) => r.id === t2.id)!.status, 'running');
  });

  it('LR1b (t-440 shape): no runState, not in flight, live worker pid 17552 → closed + stopped; A3 never re-dispatches it', async () => {
    const h = harness();
    const t1 = await addRec({ taskIds: ['vi-aaaaaaaaaaaa'], conversationId: 'vi-aaaaaaaaaaaa' });
    h.states.set('vi-aaaaaaaaaaaa', { state: 'done' });
    const live = liveWorker(17552);
    h.entries = live.entries;
    h.snapshot = live.snapshot as Map<number, ProcessRecord>;

    await reconcilePwaLanes(deps(h));
    h.clock = T0 + LANE_TERMINAL_CLOSE_GRACE_MS;
    const report = await reconcilePwaLanes(deps(h));

    assert.equal(report.closed, 1);
    assert.equal(report.redispatched, 0, 'all-terminal short-circuits A3');
    const recs = await store.readThreadsSnapshot(KEY);
    assert.equal(recs.length, 1, 'no re-dispatched record');
    assert.equal(recs[0].status, 'cancelled');
    assert.equal(recs[0].lastError, CLOSED_ALL_TERMINAL_RUNNING);
    assert.equal(h.kills.length, 1);
  });

  it('LR2: a QUEUED all-terminal record is cancelled on the first pass', async () => {
    const h = harness();
    await addRec({ queued: true, taskIds: ['vi-cccccccccccc'], conversationId: 'vi-cccccccccccc' });
    h.states.set('vi-cccccccccccc', { state: 'failed' });

    const report = await reconcilePwaLanes(deps(h));
    assert.equal(report.closed, 1);
    const rec = (await store.readThreadsSnapshot(KEY))[0];
    assert.equal(rec.status, 'cancelled');
    assert.equal(rec.lastError, CLOSED_ALL_TERMINAL);
    assert.equal(h.kills.length, 0, 'a queued record has no worker to stop');
  });
});

describe('lane reconcile — follow-ups v2 items on a record', () => {
  it('LR12: a queued record whose own tasks finished but which holds a waiting follow-up item is live work — never closed', async () => {
    const h = harness();
    const rec = await addRec({ queued: true, taskIds: ['vi-dddddddddddd'], conversationId: 'vi-dddddddddddd' });
    await store.addPendingItem(KEY, rec.id, { id: 'vi-eeeeeeeeeeee', kind: 'queue', text: 'and then the summary', taskIds: ['vi-eeeeeeeeeeee'] });
    h.states.set('vi-dddddddddddd', { state: 'done' });
    h.states.set('vi-eeeeeeeeeeee', { state: 'received' });
    const report = await reconcilePwaLanes(deps(h));
    assert.equal(report.closed, 0);
    assert.equal((await store.readThreadsSnapshot(KEY))[0].status, 'queued');
  });

  it('LR13: an item whose task already closed does not pin the record open', async () => {
    const h = harness();
    const rec = await addRec({ queued: true, taskIds: ['vi-dddddddddddd'], conversationId: 'vi-dddddddddddd' });
    await store.addPendingItem(KEY, rec.id, { id: 'vi-eeeeeeeeeeee', kind: 'queue', text: 'stale', taskIds: ['vi-eeeeeeeeeeee'] });
    h.states.set('vi-dddddddddddd', { state: 'done' });
    h.states.set('vi-eeeeeeeeeeee', { state: 'cancelled' });
    const report = await reconcilePwaLanes(deps(h));
    assert.equal(report.closed, 1);
  });
});

describe('lane reconcile — A2 duplicates', () => {
  it('LR3 (t-434/t-435): a DEAD running duplicate loses to the queued re-delivery; no re-dispatch of the loser', async () => {
    const h = harness();
    const t1 = await addRec({ taskIds: ['vi-dddddddddddd'], conversationId: 'vi-dddddddddddd' });
    const t2 = await addRec({ queued: true, taskIds: ['vi-dddddddddddd'], conversationId: 'vi-dddddddddddd' });
    h.states.set('vi-dddddddddddd', { state: 'routed' });
    h.snapshot = emptyEvidence();

    const report = await reconcilePwaLanes(deps(h));
    assert.equal(report.superseded, 1);
    const recs = await store.readThreadsSnapshot(KEY);
    const loser = recs.find((r) => r.id === t1.id)!;
    assert.equal(loser.status, 'cancelled');
    assert.equal(loser.lastError, `superseded-duplicate: ${t2.id} carries the same task`);
    assert.equal(recs.find((r) => r.id === t2.id)!.status, 'queued');
    assert.equal(recs.length, 2, 'A3 must not re-dispatch a loser');
    assert.equal(report.redispatched, 0);
    assert.deepEqual(h.signals, [`${RESOURCE}:0`]);
  });

  it('LR4: a LIVE running record keeps the task; the queued duplicate is cancelled', async () => {
    const h = harness();
    const t1 = await addRec({
      taskIds: ['vi-eeeeeeeeeeee'],
      conversationId: 'vi-eeeeeeeeeeee',
      runState: { runSeq: 0, phase: 'worker-started', since: iso(T0) },
    });
    const t2 = await addRec({
      queued: true,
      taskIds: ['vi-eeeeeeeeeeee'],
      conversationId: 'vi-eeeeeeeeeeee',
    });
    h.states.set('vi-eeeeeeeeeeee', { state: 'running' });
    h.inFlight.add(t1.id);
    const live = liveWorker(4242);
    h.entries = live.entries;
    h.snapshot = live.snapshot as Map<number, ProcessRecord>;

    const report = await reconcilePwaLanes(deps(h));
    assert.equal(report.superseded, 1);
    const recs = await store.readThreadsSnapshot(KEY);
    assert.equal(recs.find((r) => r.id === t1.id)!.status, 'running');
    const dup = recs.find((r) => r.id === t2.id)!;
    assert.equal(dup.status, 'cancelled');
    assert.equal(dup.lastError, `superseded-duplicate: ${t1.id} carries the same task`);
    assert.deepEqual(h.kills, [], 'a live worker is never killed for a duplicate');
  });
});

describe('lane reconcile — A3/A4', () => {
  it('LR5: an orphan record is re-dispatched from its own goal', async () => {
    const h = harness();
    const t1 = await addRec({ taskIds: ['vi-ffffffffffff'], conversationId: 'vi-ffffffffffff' });
    h.states.set('vi-ffffffffffff', { state: 'routed' });
    h.snapshot = emptyEvidence();
    // An orphan is a record no pump has touched for the liveness grace
    // (the A3 freshness floor; LR9 pins the young side).
    h.clock = Date.parse(t1.updatedAt) + laneLiveness.LANE_LIVENESS_GRACE_MS;

    const report = await reconcilePwaLanes(deps(h));
    assert.equal(report.redispatched, 1);
    const recs = await store.readThreadsSnapshot(KEY);
    const old = recs.find((r) => r.id === t1.id)!;
    assert.equal(old.status, 'cancelled');
    const fresh = recs.find((r) => r.id !== t1.id)!;
    assert.equal(fresh.status, 'queued');
    assert.equal(fresh.redispatchOf, t1.id);
    assert.equal(fresh.title, 're-dispatch: work the thing');
    assert.deepEqual(fresh.voiceTaskIds, ['vi-ffffffffffff']);
  });

  it('LR9: a record claimed moments ago whose executor has not registered yet is NOT re-dispatched; it is once it ages past the grace', async () => {
    // The claim→fire window: claimThreadStarts persists `running` + a fresh
    // updatedAt, then claim-time continuation and the same-job guard await
    // before fireLaneThread registers the execution. A pass inside that
    // window sees running + !inFlight + no worker — not an orphan.
    const h = harness();
    const t1 = await addRec({ taskIds: ['vi-999999999999'], conversationId: 'vi-999999999999' });
    h.states.set('vi-999999999999', { state: 'routed' });
    h.snapshot = emptyEvidence();
    const touched = Date.parse(t1.updatedAt);

    h.clock = touched + 2_000;
    const young = await reconcilePwaLanes(deps(h));
    assert.equal(young.redispatched, 0, 'a fresh claim is never re-dispatched');
    let recs = await store.readThreadsSnapshot(KEY);
    assert.equal(recs.length, 1, 'no re-dispatch record minted');
    assert.equal(recs[0].status, 'running', 'the claim is left for its executor');

    h.clock = touched + laneLiveness.LANE_LIVENESS_GRACE_MS + 1_000;
    const aged = await reconcilePwaLanes(deps(h));
    assert.equal(aged.redispatched, 1, 'an untouched record past the grace is a real orphan');
    recs = await store.readThreadsSnapshot(KEY);
    assert.equal(recs.find((r) => r.id === t1.id)!.status, 'cancelled');
    assert.equal(recs.find((r) => r.id !== t1.id)!.redispatchOf, t1.id);
  });

  it('LR10: the all-terminal grace is continuous — a non-terminal interlude restarts the clock', async () => {
    const h = harness();
    const t1 = await addRec({
      taskIds: ['vi-abababababab'],
      conversationId: 'vi-abababababab',
      runState: { runSeq: 0, phase: 'worker-started', since: iso(T0), dispatchId: 'disp-1' },
    });
    h.inFlight.add(t1.id);
    const live = liveWorker(4242);
    h.entries = live.entries;
    h.snapshot = live.snapshot as Map<number, ProcessRecord>;

    h.states.set('vi-abababababab', { state: 'done' });
    await reconcilePwaLanes(deps(h)); // clock starts at T0
    h.clock = T0 + 60_000;
    h.states.set('vi-abababababab', { state: 'routed' }); // reopened / not terminal
    await reconcilePwaLanes(deps(h));
    h.clock = T0 + LANE_TERMINAL_CLOSE_GRACE_MS + 10_000;
    h.states.set('vi-abababababab', { state: 'done' }); // terminal again
    const restarted = await reconcilePwaLanes(deps(h));
    assert.equal(restarted.closed, 0, 'the new all-terminal stretch starts a fresh grace');
    assert.equal((await store.readThreadsSnapshot(KEY)).find((r) => r.id === t1.id)!.status, 'running');
    assert.deepEqual(h.kills, [], 'no worker stopped before the fresh grace elapses');

    h.clock = T0 + 2 * LANE_TERMINAL_CLOSE_GRACE_MS + 10_000;
    const closed = await reconcilePwaLanes(deps(h));
    assert.equal(closed.closed, 1, 'closed once the fresh stretch has lasted the full grace');
  });

  it('LR11: a key whose last live record ended stops publishing its old statuses', async () => {
    const h = harness();
    const t1 = await addRec({ queued: true, taskIds: ['vi-cdcdcdcdcdcd'] });
    h.states.set('vi-cdcdcdcdcdcd', { state: 'routed' });
    await reconcilePwaLanes(deps(h));
    assert.ok(laneStatusFor('vi-cdcdcdcdcdcd'), 'the queued record publishes a status');

    // The record ends (cancelled elsewhere); the task itself lives on, e.g.
    // re-routed by the fallback, so its ledger state stays non-terminal.
    assert.equal(await store.cancelOneThread(KEY, t1.id), true);
    h.clock = T0 + 10_000;
    await reconcilePwaLanes(deps(h));
    assert.equal(laneStatusFor('vi-cdcdcdcdcdcd'), undefined, 'no stale lane status for a task the lane no longer holds');
  });

  it('LR6: start-overdue in flight warns once across two passes and writes nothing', async () => {
    const h = harness();
    const t1 = await addRec({
      taskIds: ['vi-111111111111'],
      conversationId: 'vi-111111111111',
      runState: { runSeq: 0, phase: 'starting', since: iso(T0 - 200_000), dispatchId: 'disp-1' },
    });
    h.states.set('vi-111111111111', { state: 'routed' });
    h.inFlight.add(t1.id);

    const first = await reconcilePwaLanes(deps(h));
    h.clock = T0 + 10_000;
    const second = await reconcilePwaLanes(deps(h));

    assert.equal(first.overdue, 1);
    assert.equal(second.overdue, 0, 'warned once per run');
    assert.equal(warnLines(h).filter((l) => l === 'lane dispatch start overdue').length, 1);
    const recs = await store.readThreadsSnapshot(KEY);
    assert.equal(recs.length, 1);
    assert.equal(recs[0].status, 'running', 'no action on an overdue but live dispatch (OD-3)');
    assert.equal(h.kills.length + h.signals.length, 0);
  });

  it('LR7: an empty task-states map (failed read) closes nothing', async () => {
    const h = harness();
    const t1 = await addRec({ taskIds: ['vi-222222222222'], conversationId: 'vi-222222222222' });
    h.inFlight.add(t1.id);
    // states intentionally left empty — a failed ledger read is NOT evidence
    // that anything finished, so A1 must not close the record.
    const report = await reconcilePwaLanes(deps(h));
    assert.equal(report.closed, 0);
    assert.equal(report.redispatched, 0);
    assert.equal((await store.readThreadsSnapshot(KEY))[0].status, 'running');
  });
});

describe('pickTaskOwner', () => {
  it('prefers the lowest-n LIVE running record, else the highest-n record', () => {
    const recs = [
      { id: 't-1', n: 1, status: 'running', voiceTaskIds: ['vi-aaaaaaaaaaaa'], lane: undefined },
      { id: 't-2', n: 2, status: 'running', voiceTaskIds: ['vi-aaaaaaaaaaaa'], lane: undefined },
      { id: 't-3', n: 3, status: 'queued', voiceTaskIds: ['vi-aaaaaaaaaaaa'], lane: undefined },
    ] as unknown as ThreadRecord[];
    const liveA: LaneRunVerdict = { kind: 'worker-live', pid: 1, sinceMs: T0 };
    const liveB: LaneRunVerdict = { kind: 'working', sinceMs: T0 };
    const verdicts = new Map<string, LaneRunVerdict>([
      ['t-1', liveA],
      ['t-2', liveB],
    ]);
    const live = pickTaskOwner(recs, verdicts);
    assert.equal(live.owner.get('vi-aaaaaaaaaaaa'), 't-1');
    assert.deepEqual(live.losers.map((l) => l.id).sort(), ['t-2', 't-3']);

    const allDead = new Map<string, LaneRunVerdict>([
      ['t-1', { kind: 'orphan', sinceMs: T0 }],
      ['t-2', { kind: 'unknown' }],
    ]);
    const none = pickTaskOwner(recs, allDead);
    assert.equal(none.owner.get('vi-aaaaaaaaaaaa'), 't-3');
  });
});
