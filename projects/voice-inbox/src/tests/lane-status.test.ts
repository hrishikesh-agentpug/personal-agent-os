/**
 * lane-status (WP-9a): status vocabulary + lane status cache + derivation.
 */

import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import {
  STATUS_DETAIL_TEXT,
  _resetLaneStatusesForTest,
  publishLaneStatuses,
  laneStatusFor,
  deriveStatusDetail,
  computeLaneTaskStatuses,
  type StatusDetailKind,
} from '../lane-status.js';
type ThreadRecord = any;
type LaneRunVerdict = any;

const NOW = Date.parse('2026-10-22T12:00:00.000Z');
const PREFIX = 'worker start deadline exceeded';

function rec(overrides: Partial<ThreadRecord> & { id: string; n: number }): ThreadRecord {
  const base: ThreadRecord = {
    id: overrides.id,
    n: overrides.n,
    title: overrides.title ?? `t-${overrides.id}`,
    goal: overrides.goal ?? 'goal',
    status: overrides.status ?? 'queued',
    createdAt: overrides.createdAt ?? '2026-10-22T11:50:00.000Z',
    updatedAt: overrides.updatedAt ?? '2026-10-22T11:55:00.000Z',
    workdir: overrides.workdir ?? '/tmp',
    runSeq: overrides.runSeq ?? 1,
    attempts: overrides.attempts ?? 0,
    pendingInput: overrides.pendingInput ?? [],
  };
  return { ...base, ...overrides } as ThreadRecord;
}

function futureIso(ms: number): string {
  return new Date(NOW + ms).toISOString();
}

describe('STATUS_DETAIL_TEXT (pinned)', () => {
  it('byte-exact vocabulary', () => {
    assert.deepEqual(STATUS_DETAIL_TEXT, {
      'received': 'Received — deciding where it goes',
      'transcribing': 'Turning your recording into text',
      'handed-off': 'Handed off — waiting to start',
      'queued-behind-conversation': 'Waiting for your earlier message in this conversation to finish',
      'queued-lane-full': 'Waiting for a free spot — other requests are running',
      'parked-no-workers': 'Waiting to start: no assistant is available right now',
      'recovering': 'Recovering after an interruption',
      'waiting-memory': 'Waiting to start: the computer is short on memory',
      'waiting-slot': 'Waiting to start: other tasks are using every worker',
      'starting': 'Starting',
      'starting-slow': 'Starting is taking longer than usual',
      'retrying-after-failed-start': 'Starting again after a failed start',
      'redispatched': 'Starting again after the earlier run stopped',
      'working': 'Working on it',
      'finishing': 'Finishing up',
      'awaiting-answer': 'Waiting for your answer',
    });
  });
});

describe('publishLaneStatuses / laneStatusFor', () => {
  it('newest publish wins on clash', () => {
    _resetLaneStatusesForTest();
    publishLaneStatuses('a', new Map([['t1', { kind: 'working', since: '2026-10-22T11:59:00.000Z' }]]));
    publishLaneStatuses('b', new Map([['t1', { kind: 'finishing', since: '2026-10-22T11:59:30.000Z' }]]));
    assert.equal(laneStatusFor('t1')?.kind, 'finishing');
    _resetLaneStatusesForTest();
  });
  it('replaced key keeps newest content', () => {
    _resetLaneStatusesForTest();
    publishLaneStatuses('a', new Map([['t2', { kind: 'starting', since: '2026-10-22T11:59:00.000Z' }]]));
    publishLaneStatuses('a', new Map([['t2', { kind: 'working', since: '2026-10-22T11:59:10.000Z' }]]));
    assert.equal(laneStatusFor('t2')?.kind, 'working');
    _resetLaneStatusesForTest();
  });
});

describe('deriveStatusDetail', () => {
  it('terminal -> null', () => {
    for (const s of ['done', 'failed', 'cancelled', 'transcribe_failed']) {
      assert.equal(deriveStatusDetail({ state: s, updated_at: '2026-10-22T11:59:00.000Z' }, undefined), null);
    }
  });
  it('awaiting_input -> awaiting-answer (ledger wins)', () => {
    const d = deriveStatusDetail({ state: 'awaiting_input', updated_at: '2026-10-22T11:59:00.000Z' }, undefined);
    assert.equal(d?.kind, 'awaiting-answer');
    assert.equal(d?.since, '2026-10-22T11:59:00.000Z');
  });
  it('lane present wins', () => {
    const d = deriveStatusDetail({ state: 'running', updated_at: '2026-10-22T11:59:00.000Z' }, { kind: 'waiting-memory', since: '2026-10-22T11:58:00.000Z' });
    assert.equal(d?.kind, 'waiting-memory');
    assert.equal(d?.text, STATUS_DETAIL_TEXT['waiting-memory']);
    assert.equal(d?.since, '2026-10-22T11:58:00.000Z');
  });
  it('state mapping without lane', () => {
    const cases: Array<[string, StatusDetailKind]> = [
      ['received', 'received'],
      ['transcribing', 'transcribing'],
      ['routed', 'handed-off'],
      ['running', 'working'],
    ];
    for (const [state, kind] of cases) {
      const d = deriveStatusDetail({ state, updated_at: '2026-10-22T11:59:00.000Z' }, undefined);
      assert.equal(d?.kind, kind);
      assert.equal(d?.since, '2026-10-22T11:59:00.000Z');
    }
  });
  it('unknown state -> null', () => {
    assert.equal(deriveStatusDetail({ state: 'weird', updated_at: '2026-10-22T11:59:00.000Z' }, undefined), null);
  });
});

describe('computeLaneTaskStatuses', () => {
  const convOf = (r: ThreadRecord) => (r as any).conv;
  const input = (records: ThreadRecord[], verdicts = new Map<string, LaneRunVerdict>(), maxRunning = 2, convFn = convOf) => ({
    records,
    verdicts,
    conversationOf: convFn,
    maxRunning,
    nowMs: NOW,
    startDeadlinePrefix: PREFIX,
  });

  it('queued: parked-no-workers', () => {
    const r = rec({ id: 'q1', n: 1, status: 'queued', parkedUntil: futureIso(60_000), unavailableParks: 2, voiceTaskIds: ['T1'] });
    (r as any).conv = 'c1';
    const out = computeLaneTaskStatuses(input([r]));
    assert.equal(out.get('T1')?.kind, 'parked-no-workers');
  });

  const CAP_REASON = 'The chosen helper was busy on other runs — the task will retry automatically';
  const CONTENTION_REASON = 'Another job was still running on this thread — the task will retry automatically';
  const parked = (id: string, task: string, extra: Record<string, unknown>) => {
    const r = rec({ id, n: 1, status: 'queued', parkedUntil: futureIso(60_000), unavailableParks: 1, voiceTaskIds: [task], ...extra } as any);
    (r as any).conv = id;
    return computeLaneTaskStatuses(input([r])).get(task)?.kind;
  };

  it('queued: cap-parked reads waiting-slot, not no-assistant (live incident 2026-11-29)', () => {
    assert.equal(parked('p1', 'TP1', { parkKind: 'cap', lastError: CAP_REASON }), 'waiting-slot');
  });
  it('queued: contention-parked reads waiting-slot', () => {
    assert.equal(parked('p2', 'TP2', { parkKind: 'contention', lastError: CONTENTION_REASON }), 'waiting-slot');
  });
  it('queued: wall-parked still reads no-assistant', () => {
    assert.equal(parked('p3', 'TP3', { parkKind: 'wall', lastError: 'no workers available' }), 'parked-no-workers');
  });
  it('queued: parkKind wins over a contradicting lastError', () => {
    assert.equal(parked('p4', 'TP4', { parkKind: 'wall', lastError: CAP_REASON }), 'parked-no-workers');
  });
  it('queued: legacy record (no parkKind) with the cap or contention reason reads waiting-slot', () => {
    assert.equal(parked('p5', 'TP5', { lastError: CAP_REASON }), 'waiting-slot');
    assert.equal(parked('p6', 'TP6', { lastError: CONTENTION_REASON }), 'waiting-slot');
  });
  it('queued: legacy record with any other lastError (or none) still reads no-assistant', () => {
    assert.equal(parked('p7', 'TP7', { lastError: 'no workers available' }), 'parked-no-workers');
    assert.equal(parked('p8', 'TP8', {}), 'parked-no-workers');
  });
  it('queued: a parkKind label never applies once the park window has passed or the park count is zero', () => {
    const past = rec({ id: 'p9', n: 1, status: 'queued', parkedUntil: new Date(NOW - 1000).toISOString(), unavailableParks: 1, voiceTaskIds: ['TP9'], parkKind: 'cap' } as any);
    (past as any).conv = 'p9';
    assert.notEqual(computeLaneTaskStatuses(input([past])).get('TP9')?.kind, 'waiting-slot');
  });

  it('queued: recovering (restart-parked)', () => {
    const r = rec({ id: 'q2', n: 1, status: 'queued', parkedUntil: futureIso(60_000), lastError: 'restart-parked: x', voiceTaskIds: ['T2'] });
    (r as any).conv = 'c2';
    const out = computeLaneTaskStatuses(input([r]));
    assert.equal(out.get('T2')?.kind, 'recovering');
  });

  it('queued: queued-behind-conversation', () => {
    const running = rec({ id: 'r1', n: 1, status: 'running', voiceTaskIds: ['X'], updatedAt: '2026-10-22T11:59:00.000Z' });
    const queued = rec({ id: 'q3', n: 2, status: 'queued', createdAt: '2026-10-22T11:58:00.000Z', voiceTaskIds: ['T3'] });
    (running as any).conv = 'c3';
    (queued as any).conv = 'c3';
    const out = computeLaneTaskStatuses(input([running, queued]));
    assert.equal(out.get('T3')?.kind, 'queued-behind-conversation');
    assert.equal(out.get('T3')?.since, '2026-10-22T11:58:00.000Z');
  });

  it('queued: redispatched', () => {
    const r = rec({ id: 'q4', n: 1, status: 'queued', redispatchOf: 'old', voiceTaskIds: ['T4'] });
    (r as any).conv = 'c4';
    const out = computeLaneTaskStatuses(input([r]));
    assert.equal(out.get('T4')?.kind, 'redispatched');
  });

  it('queued: retrying-after-failed-start', () => {
    const r = rec({ id: 'q5', n: 1, status: 'queued', attempts: 1, lastError: `${PREFIX}: no worker`, voiceTaskIds: ['T5'] });
    (r as any).conv = 'c5';
    const out = computeLaneTaskStatuses(input([r]));
    assert.equal(out.get('T5')?.kind, 'retrying-after-failed-start');
  });

  it('queued: queued-lane-full', () => {
    const r1 = rec({ id: 'r2', n: 1, status: 'running', voiceTaskIds: ['X2'] });
    const r2 = rec({ id: 'r3', n: 2, status: 'running', voiceTaskIds: ['X3'] });
    const q = rec({ id: 'q6', n: 3, status: 'queued', voiceTaskIds: ['T6'] });
    (r1 as any).conv = 'c6a';
    (r2 as any).conv = 'c6b';
    (q as any).conv = 'c6c';
    const out = computeLaneTaskStatuses(input([r1, r2, q], new Map(), 2));
    assert.equal(out.get('T6')?.kind, 'queued-lane-full');
  });

  it('queued: starting (default)', () => {
    const r = rec({ id: 'q7', n: 1, status: 'queued', voiceTaskIds: ['T7'] });
    (r as any).conv = 'c7';
    const out = computeLaneTaskStatuses(input([r], new Map(), 5));
    assert.equal(out.get('T7')?.kind, 'starting');
  });

  it('running: verdict worker-live/working -> working', () => {
    const r = rec({ id: 'r10', n: 1, status: 'running', voiceTaskIds: ['T10'], updatedAt: '2026-10-22T11:55:00.000Z' });
    (r as any).conv = 'c10';
    const v = new Map<string, LaneRunVerdict>([['r10', { kind: 'worker-live', pid: 42, sinceMs: NOW - 1000 } as any]]);
    const out = computeLaneTaskStatuses(input([r], v));
    assert.equal(out.get('T10')?.kind, 'working');
  });

  it('running: finishing', () => {
    const r = rec({ id: 'r11', n: 1, status: 'running', voiceTaskIds: ['T11'] });
    (r as any).conv = 'c11';
    const v = new Map<string, LaneRunVerdict>([['r11', { kind: 'finishing', sinceMs: NOW - 500 } as any]]);
    const out = computeLaneTaskStatuses(input([r], v));
    assert.equal(out.get('T11')?.kind, 'finishing');
  });

  it('running: waiting memory/slot', () => {
    const r1 = rec({ id: 'r12', n: 1, status: 'running', voiceTaskIds: ['T12'] });
    const r2 = rec({ id: 'r13', n: 2, status: 'running', voiceTaskIds: ['T13'] });
    (r1 as any).conv = 'c12';
    (r2 as any).conv = 'c13';
    const v = new Map<string, LaneRunVerdict>([
      ['r12', { kind: 'waiting', cause: 'memory', sinceMs: NOW - 100, commitFreeMb: 500 } as any],
      ['r13', { kind: 'waiting', cause: 'slot', sinceMs: NOW - 200 } as any],
    ]);
    const out = computeLaneTaskStatuses(input([r1, r2], v));
    assert.equal(out.get('T12')?.kind, 'waiting-memory');
    assert.equal(out.get('T13')?.kind, 'waiting-slot');
  });

  it('running: starting variants', () => {
    const r1 = rec({ id: 'r14', n: 1, status: 'running', attempts: 1, lastError: `${PREFIX}: x`, voiceTaskIds: ['T14'] });
    const r2 = rec({ id: 'r15', n: 2, status: 'running', redispatchOf: 'old', voiceTaskIds: ['T15'] });
    const r3 = rec({ id: 'r16', n: 3, status: 'running', voiceTaskIds: ['T16'] });
    (r1 as any).conv = 'a'; (r2 as any).conv = 'b'; (r3 as any).conv = 'c';
    const v = new Map<string, LaneRunVerdict>([
      ['r14', { kind: 'starting', sinceMs: NOW - 10 } as any],
      ['r15', { kind: 'starting', sinceMs: NOW - 20 } as any],
      ['r16', { kind: 'starting', sinceMs: NOW - 30 } as any],
    ]);
    const out = computeLaneTaskStatuses(input([r1, r2, r3], v));
    assert.equal(out.get('T14')?.kind, 'retrying-after-failed-start');
    assert.equal(out.get('T15')?.kind, 'redispatched');
    assert.equal(out.get('T16')?.kind, 'starting');
  });

  it('running: start-overdue -> starting-slow', () => {
    const r = rec({ id: 'r17', n: 1, status: 'running', voiceTaskIds: ['T17'] });
    (r as any).conv = 'c17';
    const v = new Map<string, LaneRunVerdict>([['r17', { kind: 'start-overdue', sinceMs: NOW - 1000 } as any]]);
    const out = computeLaneTaskStatuses(input([r], v));
    assert.equal(out.get('T17')?.kind, 'starting-slow');
  });

  it('running: orphan -> recovering', () => {
    const r = rec({ id: 'r18', n: 1, status: 'running', voiceTaskIds: ['T18'] });
    (r as any).conv = 'c18';
    const v = new Map<string, LaneRunVerdict>([['r18', { kind: 'orphan', sinceMs: NOW - 1000 } as any]]);
    const out = computeLaneTaskStatuses(input([r], v));
    assert.equal(out.get('T18')?.kind, 'recovering');
  });

  it('running: unknown/absent -> working', () => {
    const r1 = rec({ id: 'r19', n: 1, status: 'running', voiceTaskIds: ['T19'] });
    const r2 = rec({ id: 'r20', n: 2, status: 'running', voiceTaskIds: ['T20'] });
    (r1 as any).conv = 'c19'; (r2 as any).conv = 'c20';
    const v = new Map<string, LaneRunVerdict>([['r19', { kind: 'unknown' } as any]]);
    const out = computeLaneTaskStatuses(input([r1, r2], v));
    assert.equal(out.get('T19')?.kind, 'working');
    assert.equal(out.get('T20')?.kind, 'working');
  });

  it('vi-d9e30c29f0a6: no stored conversationId, both resolve to same conv, older running -> queued-behind-conversation', () => {
    const running = rec({ id: 'r-old', n: 1, status: 'running', createdAt: '2026-10-22T11:40:00.000Z', updatedAt: '2026-10-22T11:50:00.000Z', voiceTaskIds: ['X'] });
    const queued = rec({ id: 'q-old', n: 2, status: 'queued', createdAt: '2026-10-22T11:52:00.000Z', voiceTaskIds: ['T'] });
    // no stored conversationId on either
    const convFn = (r: ThreadRecord) => 'vi-adea4aa72b7b';
    const out = computeLaneTaskStatuses(input([running, queued], new Map(), 5, convFn));
    assert.equal(out.get('T')?.kind, 'queued-behind-conversation');
  });

  it('task covered by two records takes higher n', () => {
    const low = rec({ id: 'low', n: 1, status: 'running', voiceTaskIds: ['SHARED'] });
    const high = rec({ id: 'high', n: 5, status: 'queued', voiceTaskIds: ['SHARED'] });
    (low as any).conv = 'c'; (high as any).conv = 'c';
    const out = computeLaneTaskStatuses(input([low, high], new Map(), 5));
    // higher n (queued) processed first -> covered by queued branch; with no running same conv? low is running same conv -> queued-behind-conversation
    assert.equal(out.get('SHARED')?.kind, 'queued-behind-conversation');
  });

  it('non-terminal filter excludes transcribe_failed', () => {
    const r = rec({ id: 'tf', n: 1, status: 'transcribe_failed' as any, voiceTaskIds: ['T'] });
    (r as any).conv = 'c';
    const out = computeLaneTaskStatuses(input([r]));
    assert.equal(out.has('T'), false);
  });
});
