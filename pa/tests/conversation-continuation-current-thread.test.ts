/**
 * WP2 (2026-11-24): an answer-resume must resume the thread that ASKED (the
 * record carrying the current turn's own voice task id), never an older
 * sibling thread. New in the public (scrubbed) tree — no prior test file
 * existed to extend.
 *
 * Incident vi-8d4bc6e282ea (2026-11-24 ~00:07 UTC): one lane store held t-24
 * (n=24, voiceTaskIds = ONLY the current turn's own id vi-6e367763dba8 — the
 * thread that asked the operator a question) and t-20 (n=20, 12h older,
 * terminal sibling vi-87fdb8f0a353). When the operator's answer arrived,
 * `pickLaneIncumbent(threads, siblingTaskIds)` matched only t-20 (t-24's only
 * id IS the current id, so sibling matching cannot see it) and the answer woke
 * the 12h-old t-20 with its 12h-old session, silently moving the lane
 * th24→th20 and re-running the stale queued row.
 *
 * Can-fail: on the pre-WP2 decider, WP2-a, WP2-b and WP2-d are RED (a wakes
 * t-20; b wakes t-20 past the resume TTL on a stale sessionUsable fact; d
 * spawns 'no-incumbent-in-lane'). WP2-b2 and WP2-c are regression pins that
 * are GREEN both pre- and post-fix (an honest sessionUsable=false still
 * spawns 'session-unusable'; a single-record conversation reached via sibling
 * matching is byte-identical).
 *
 * Pure-decider tests: no store, no ledger, no worker — every fact is a
 * literal (the same shape `dispatch-facts.ts` composes).
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';

import { decideLaneContinuation, type LaneContinuationFacts } from '../src/lib/lane-engine/conversation-continuation.js';
import type { ThreadRecord } from '../src/lib/lane-engine/thread-store.js';

const WORKDIR = '/tmp/wp2-current-thread-workdir';

/** Full ThreadRecord literal; every required field defaulted, overrides win. */
function rec(overrides: Partial<ThreadRecord> & { id: string; n: number }): ThreadRecord {
  const now = new Date().toISOString();
  return {
    title: 'wp2 fixture record',
    goal: 'prove the answer resumes the asking thread',
    status: 'done',
    createdAt: now,
    updatedAt: now,
    workdir: WORKDIR,
    runSeq: 1,
    attempts: 0,
    pendingInput: [],
    ...overrides,
  };
}

/** A deterministically usable session (started now — inside the 24h TTL). */
function freshSession(): NonNullable<ThreadRecord['session']> {
  return { session_id: 'wp2-fresh-session', worker: 'claude', started_at: new Date().toISOString() };
}

/** A deterministically expired session (25h old — past LANE_SESSION_TTL_MS). */
function staleSession(): NonNullable<ThreadRecord['session']> {
  return { session_id: 'wp2-stale-session', worker: 'claude', started_at: new Date(Date.now() - 25 * 60 * 60 * 1000).toISOString() };
}

/** Full LaneContinuationFacts literal; conversationId is any truthy string. */
function facts(overrides: Partial<LaneContinuationFacts>): LaneContinuationFacts {
  return {
    conversationId: 'vi-8d4bc6e282ea',
    chainHead: undefined,
    inFlight: false,
    pendingInputCap: 10,
    openTaskIds: new Set<string>(),
    voiceTaskIds: [],
    siblingTaskIds: [],
    threads: [],
    workdir: WORKDIR,
    sessionUsable: true,
    ...overrides,
  };
}

test('WP2-a: current-id carrier wins over the older sibling carrier', () => {
  const t20 = rec({ id: 't-20', n: 20, voiceTaskIds: ['vi-87fdb8f0a353'], session: freshSession() });
  const t24 = rec({ id: 't-24', n: 24, voiceTaskIds: ['vi-6e367763dba8'], session: freshSession() });
  const decision = decideLaneContinuation(facts({
    threads: [t20, t24],
    voiceTaskIds: ['vi-6e367763dba8'],
    siblingTaskIds: ['vi-87fdb8f0a353'],
  }));
  assert.equal(decision.kind, 'wake');
  assert.ok(decision.kind === 'wake');
  assert.equal(decision.thread.id, 't-24');
});

test('WP2-b: a fallback sibling whose session is past the resume TTL is never woken, even when the caller said sessionUsable', () => {
  // The caller's sessionUsable=true described a DIFFERENT record (the pre-WP2
  // facts hazard): the only record in the lane carries a 25h-old session.
  const t20 = rec({ id: 't-20', n: 20, voiceTaskIds: ['vi-87fdb8f0a353'], session: staleSession() });
  const decision = decideLaneContinuation(facts({
    threads: [t20],
    voiceTaskIds: ['vi-6e367763dba8'],
    siblingTaskIds: ['vi-87fdb8f0a353'],
    sessionUsable: true,
  }));
  assert.equal(decision.kind, 'spawn');
  assert.ok(decision.kind === 'spawn');
  assert.equal(decision.reason, 'session-unusable');
});

test('WP2-b2: same shape with an honest sessionUsable=false still spawns session-unusable (regression)', () => {
  const t20 = rec({ id: 't-20', n: 20, voiceTaskIds: ['vi-87fdb8f0a353'], session: staleSession() });
  const decision = decideLaneContinuation(facts({
    threads: [t20],
    voiceTaskIds: ['vi-6e367763dba8'],
    siblingTaskIds: ['vi-87fdb8f0a353'],
    sessionUsable: false,
  }));
  assert.equal(decision.kind, 'spawn');
  assert.ok(decision.kind === 'spawn');
  assert.equal(decision.reason, 'session-unusable');
});

test('WP2-c: single-record conversation reached via sibling matching is unchanged (regression)', () => {
  // One record, reached because it carries the sibling id; the new turn's own
  // id ('vi-0000000000ab') is carried by NO record — today's fallback path,
  // byte-identical.
  const t30 = rec({ id: 't-30', n: 30, voiceTaskIds: ['vi-87fdb8f0a353'], session: freshSession() });
  const decision = decideLaneContinuation(facts({
    threads: [t30],
    voiceTaskIds: ['vi-0000000000ab'],
    siblingTaskIds: ['vi-87fdb8f0a353'],
    sessionUsable: true,
  }));
  assert.equal(decision.kind, 'wake');
  assert.ok(decision.kind === 'wake');
  assert.equal(decision.thread.id, 't-30');
});

test('WP2-d: the current-id carrier wins even when NO record carries a sibling id', () => {
  // The ledger still lists the terminal sibling, but the lane store holds only
  // t-24 — pre-WP2 this spawned 'no-incumbent-in-lane' and the answer minted a
  // contextless sibling record.
  const t24 = rec({ id: 't-24', n: 24, voiceTaskIds: ['vi-6e367763dba8'], session: freshSession() });
  const decision = decideLaneContinuation(facts({
    threads: [t24],
    voiceTaskIds: ['vi-6e367763dba8'],
    siblingTaskIds: ['vi-87fdb8f0a353'],
  }));
  assert.equal(decision.kind, 'wake');
  assert.ok(decision.kind === 'wake');
  assert.equal(decision.thread.id, 't-24');
});
