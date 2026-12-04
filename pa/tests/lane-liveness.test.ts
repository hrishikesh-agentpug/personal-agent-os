import './test-env-guard.js';

import { describe, it, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import {
  classifyLaneRun,
  findLiveWorkerPid,
  laneResourceFor,
  LANE_LIVENESS_GRACE_MS,
  WORKER_START_DEADLINE_ERROR,
  resolveWorkerStartDeadlineMs,
} from '../src/lib/lane-engine/lane-liveness.js';
import type { ThreadRecord } from '../src/lib/lane-engine/thread-store.js';
import type { WorkerPidEntry } from '../src/worker-pids.js';
import type { ProcessRecord } from '../src/process-tree.js';

function makeRec(overrides: Partial<ThreadRecord> = {}): ThreadRecord {
  const now = new Date().toISOString();
  return {
    id: 't-1',
    n: 1,
    title: 'test',
    goal: 'test goal',
    status: 'running',
    createdAt: now,
    updatedAt: now,
    workdir: '/tmp',
    runSeq: 1,
    attempts: 0,
    pendingInput: [],
    ...overrides,
  };
}

function makeEntry(pid: number, overrides: Partial<WorkerPidEntry> = {}): WorkerPidEntry {
  return {
    pid,
    spawnedBy: 1,
    worker: 'claude',
    skill: 'pwa-0_5-th1',
    startedAt: new Date(Date.now() - 1000).toISOString(),
    descendants: [],
    ...overrides,
  };
}

function makeProc(pid: number, overrides: Partial<ProcessRecord> = {}): ProcessRecord {
  return {
    parentPid: 1,
    cmdline: 'claude.exe ...',
    createdMs: Date.now() - 1000,
    ...overrides,
  };
}

const G = LANE_LIVENESS_GRACE_MS;

describe('laneResourceFor', () => {
  it('0_0 key maps to pwa resource', () => {
    assert.equal(laneResourceFor('0_0', 7), 'pwa-0_0-th7');
  });

  it('telegram key maps to topic resource', () => {
    assert.equal(laneResourceFor('-1000000000000_20670', 5), 'topic--1000000000000_20670-th5');
  });

  // WP-2 (member-tenant leak fence, 2026-11-18): a member lane's store key
  // `0_<n>.t-<tenantId>` composes the SAME pwa resource template with the
  // suffixed key in place — worker-pids registry, liveness and kill all key
  // off the resource string (spec §3.6: the resource STRING carries the
  // suffix; only its parsers widen).
  it('member-suffixed inbox key maps to a suffixed pwa resource (WP-2)', () => {
    assert.equal(laneResourceFor('0_0.t-1700000000001', 3), 'pwa-0_0.t-1700000000001-th3');
    assert.equal(laneResourceFor('0_5.t-1650000001449', 1), 'pwa-0_5.t-1650000001449-th1');
  });

  it('suffixed non-inbox (negative chat) key still maps to a topic resource', () => {
    assert.equal(laneResourceFor('-100123_45.t-1650000001450', 2), 'topic--100123_45.t-1650000001450-th2');
  });
});

describe('findLiveWorkerPid', () => {
  const entries = [makeEntry(100)];
  const snapshot = new Map<number, ProcessRecord>([[100, makeProc(100)]]);

  it('returns pid when entry pid is live in snapshot', () => {
    const pid = findLiveWorkerPid('pwa-0_5-th1', undefined, entries, snapshot);
    assert.equal(pid, 100);
  });

  it('returns descendant pid when entry pid not live but descendant is', () => {
    const entriesWithDesc = [makeEntry(100, { descendants: [101] })];
    const snapshotWithDesc = new Map<number, ProcessRecord>([[101, makeProc(101)]]);
    const pid = findLiveWorkerPid('pwa-0_5-th1', undefined, entriesWithDesc, snapshotWithDesc);
    assert.equal(pid, 101);
  });

  it('returns null when pid present but createdMs older than startedAt - 5s', () => {
    const oldEntry = makeEntry(100, { startedAt: new Date(Date.now() + 10000).toISOString() });
    const oldProc = makeProc(100, { createdMs: Date.now() - 20000 });
    const snapshotOld = new Map<number, ProcessRecord>([[100, oldProc]]);
    const pid = findLiveWorkerPid('pwa-0_5-th1', undefined, [oldEntry], snapshotOld);
    assert.equal(pid, null);
  });

  it('returns null when dispatchId mismatches', () => {
    const entryWithId = makeEntry(100, { dispatchId: 'abc' });
    const pid = findLiveWorkerPid('pwa-0_5-th1', 'different-id', [entryWithId], snapshot);
    assert.equal(pid, null);
  });

  it('returns undefined when snapshot is empty', () => {
    const emptySnapshot = new Map<number, ProcessRecord>();
    const pid = findLiveWorkerPid('pwa-0_5-th1', undefined, entries, emptySnapshot);
    assert.equal(pid, undefined);
  });

  it('skips entry with different skill', () => {
    const otherEntry = makeEntry(100, { skill: 'topic-foo-th1' });
    const pid = findLiveWorkerPid('pwa-0_5-th1', undefined, [otherEntry], snapshot);
    assert.equal(pid, null);
  });
});

describe('classifyLaneRun', () => {
  const nowMs = Date.now();
  const startDeadlineMs = 90_000;

  it('#1: not-running when status !== running', () => {
    const rec = makeRec({ status: 'queued' });
    const verdict = classifyLaneRun({ rec, resource: 'pwa-0_5-th1', nowMs, startDeadlineMs });
    assert.deepEqual(verdict, { kind: 'not-running' });
  });

  it('#2: worker-live when liveWorkerPid is a number', () => {
    const rec = makeRec({ runState: { runSeq: 1, phase: 'starting', since: new Date(nowMs - 1000).toISOString() } });
    const verdict = classifyLaneRun({ rec, resource: 'pwa-0_5-th1', nowMs, startDeadlineMs, liveWorkerPid: 123 });
    assert.equal(verdict.kind, 'worker-live');
    assert.equal((verdict as any).pid, 123);
  });

  it('#3: orphan when executor not alive and no inFlight', () => {
    const rec = makeRec({
      updatedAt: new Date(nowMs - G - 1000).toISOString(),
      runState: { runSeq: 1, phase: 'worker-started', since: new Date(nowMs - 1000).toISOString() },
    });
    const verdict = classifyLaneRun({ rec, resource: 'pwa-0_5-th1', nowMs, startDeadlineMs, inFlight: false, liveWorkerPid: null });
    assert.deepEqual(verdict, { kind: 'orphan', sinceMs: Date.parse(rec.updatedAt) });
  });

  it('#4: unknown when no current phase (runState runSeq mismatch)', () => {
    const rec = makeRec({
      runSeq: 2,
      runState: { runSeq: 1, phase: 'starting', since: new Date(nowMs - 1000).toISOString() },
    });
    const verdict = classifyLaneRun({ rec, resource: 'pwa-0_5-th1', nowMs, startDeadlineMs, liveWorkerPid: null });
    assert.deepEqual(verdict, { kind: 'unknown' });
  });

  it('#5: waiting-memory when phase is waiting-memory', () => {
    const rec = makeRec({
      runState: { runSeq: 1, phase: 'waiting-memory', since: new Date(nowMs - 1000).toISOString(), commitFreeMb: 500 },
    });
    const verdict = classifyLaneRun({ rec, resource: 'pwa-0_5-th1', nowMs, startDeadlineMs, liveWorkerPid: null });
    assert.deepEqual(verdict, { kind: 'waiting', cause: 'memory', sinceMs: Date.parse(rec.runState!.since), commitFreeMb: 500 });
  });

  it('#5: waiting-slot when phase is waiting-slot', () => {
    const rec = makeRec({
      runState: { runSeq: 1, phase: 'waiting-slot', since: new Date(nowMs - 1000).toISOString() },
    });
    const verdict = classifyLaneRun({ rec, resource: 'pwa-0_5-th1', nowMs, startDeadlineMs, liveWorkerPid: null });
    assert.deepEqual(verdict, { kind: 'waiting', cause: 'slot', sinceMs: Date.parse(rec.runState!.since) });
  });

  it('#6: starting when phase starting and age < deadline + grace', () => {
    const rec = makeRec({
      runState: { runSeq: 1, phase: 'starting', since: new Date(nowMs - 1000).toISOString() },
    });
    const verdict = classifyLaneRun({ rec, resource: 'pwa-0_5-th1', nowMs, startDeadlineMs, liveWorkerPid: null });
    assert.deepEqual(verdict, { kind: 'starting', sinceMs: Date.parse(rec.runState!.since) });
  });

  it('#6: starting when startDeadlineMs is 0 (disabled)', () => {
    const rec = makeRec({
      runState: { runSeq: 1, phase: 'starting', since: new Date(nowMs - 200_000).toISOString() },
    });
    const verdict = classifyLaneRun({ rec, resource: 'pwa-0_5-th1', nowMs, startDeadlineMs: 0, liveWorkerPid: null });
    assert.deepEqual(verdict, { kind: 'starting', sinceMs: Date.parse(rec.runState!.since) });
  });

  it('#7: start-overdue when phase starting and age >= deadline + grace', () => {
    const rec = makeRec({
      runState: { runSeq: 1, phase: 'starting', since: new Date(nowMs - startDeadlineMs - G - 1000).toISOString() },
    });
    const verdict = classifyLaneRun({ rec, resource: 'pwa-0_5-th1', nowMs, startDeadlineMs, liveWorkerPid: null });
    assert.deepEqual(verdict, { kind: 'start-overdue', sinceMs: Date.parse(rec.runState!.since) });
  });

  it('#8: finishing when worker-started, liveWorkerPid null, age >= grace', () => {
    const rec = makeRec({
      runState: { runSeq: 1, phase: 'worker-started', since: new Date(nowMs - G - 1000).toISOString() },
    });
    const verdict = classifyLaneRun({ rec, resource: 'pwa-0_5-th1', nowMs, startDeadlineMs, liveWorkerPid: null });
    assert.deepEqual(verdict, { kind: 'finishing', sinceMs: Date.parse(rec.runState!.since) });
  });

  it('#9: working when worker-started and not finishing', () => {
    const rec = makeRec({
      runState: { runSeq: 1, phase: 'worker-started', since: new Date(nowMs - 1000).toISOString() },
    });
    const verdict = classifyLaneRun({ rec, resource: 'pwa-0_5-th1', nowMs, startDeadlineMs, liveWorkerPid: null });
    assert.deepEqual(verdict, { kind: 'working', sinceMs: Date.parse(rec.runState!.since) });
  });

  it('resolveWorkerStartDeadlineMs returns default when unset', () => {
    delete process.env.PA_WORKER_START_DEADLINE_MS;
    assert.equal(resolveWorkerStartDeadlineMs(), 90_000);
  });

  it('resolveWorkerStartDeadlineMs returns 0 when env is "0"', () => {
    process.env.PA_WORKER_START_DEADLINE_MS = '0';
    assert.equal(resolveWorkerStartDeadlineMs(), 0);
  });

  it('resolveWorkerStartDeadlineMs returns default when env is invalid', () => {
    process.env.PA_WORKER_START_DEADLINE_MS = 'abc';
    assert.equal(resolveWorkerStartDeadlineMs(), 90_000);
  });

  it('resolveWorkerStartDeadlineMs returns parsed value when valid', () => {
    process.env.PA_WORKER_START_DEADLINE_MS = '1500';
    assert.equal(resolveWorkerStartDeadlineMs(), 1500);
  });

  it('WORKER_START_DEADLINE_ERROR constant is correct', () => {
    assert.equal(WORKER_START_DEADLINE_ERROR, 'worker start deadline exceeded');
  });
});