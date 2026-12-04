/**
 * Thread status derivation (thread lifecycle, schema v14, 2026-09-17): the ONE
 * rule that turns a thread's tasks, its server-recorded view time, its pending
 * ask count and the clock into a status token, rank and band.
 */

import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import {
  bandForRank,
  deriveThreadStatus,
  THREAD_STATUS_RANK,
  THREAD_STATUS_TOKENS,
  THREAD_STATUS_WORDS,
  type ThreadStatusTask,
} from '../thread-status.js';
import type { TaskState } from '../ledger.js';

const NOW = new Date('2026-09-17T12:00:00.000Z');
const at = (hhmm: string, day = '2026-09-17'): string => `${day}T${hhmm}:00.000Z`;

function task(id: string, state: TaskState, created: string, extra: Partial<ThreadStatusTask> = {}): ThreadStatusTask {
  return {
    task_id: id,
    state,
    created_at: created,
    updated_at: created,
    retried_by: null,
    failure_code: null,
    completed_at: null,
    ...extra,
  };
}

describe('deriveThreadStatus (v14)', () => {
  it('a pre-running task outranks everything but needs_you and the newest one names the stage', () => {
    const answered = task('t1', 'done', at('09:00'), { completed_at: at('09:30') });
    // Fresh (inside the 15-min DELAYED_WINDOW_MS vs NOW at 12:00): a stale
    // pre-running member is Delayed by the scheduled-visibility rule.
    const routed = task('t2', 'routed', at('11:50'));
    const s = deriveThreadStatus([answered, routed], null, 0, NOW);
    assert.equal(s.status, 'routed');
    assert.equal(s.status_rank, 2);
    assert.equal(s.band, 'live');
    assert.equal(deriveThreadStatus([task('t3', 'received', at('11:50'))], null, 0, NOW).status, 'recorded');
    const newer = task('t4', 'transcribing', at('11:55'));
    // Pending-ask count stays 0: a real pending ask (needs_you, rank 1) now
    // outranks every pre-running stage, so this fixture isolates stage-vs-stage.
    assert.equal(deriveThreadStatus([routed, newer], null, 0, NOW).status, 'transcribing');
  });

  it('needs_you comes from an asking task or from a pending ask count', () => {
    assert.equal(deriveThreadStatus([task('t1', 'awaiting_input', at('10:00'))], null, 0, NOW).status, 'needs_you');
    const answered = task('t2', 'done', at('10:00'), { completed_at: at('10:10') });
    const s = deriveThreadStatus([answered], null, 1, NOW);
    assert.equal(s.status, 'needs_you');
    assert.equal(s.status_rank, 1);
  });

  it('t-3: nextActionPending overrides ready/viewed/concluded/done with needs_you, but a live member owns the chip', () => {
    const answered = task('t1', 'done', at('09:00'), { completed_at: at('09:30') });
    const freshAction = { nextActionPending: true };
    const unviewed = deriveThreadStatus([answered], null, 0, NOW, freshAction);
    assert.equal(unviewed.status, 'needs_you');
    assert.equal(unviewed.status_rank, 1);
    const viewedRecently = deriveThreadStatus([answered], at('09:35'), 0, NOW, freshAction);
    assert.equal(viewedRecently.status, 'needs_you', 'would otherwise be viewed');
    const nextDay = new Date('2026-09-18T11:01:00.000Z');
    const wouldBeDone = deriveThreadStatus([answered], at('09:35'), 0, nextDay, freshAction);
    assert.equal(wouldBeDone.status, 'needs_you', 'would otherwise have degraded to concluded/done');
    // false (the default) reproduces today's unmodified behavior exactly.
    assert.equal(deriveThreadStatus([answered], null, 0, NOW).status, 'ready');
    assert.equal(deriveThreadStatus([answered], null, 0, NOW, {}).status, 'ready');
    // A non-live failed member does not outrank the note: needs_you (rank 1)
    // still wins that pick — the same precedence needs_you already has from
    // awaiting_input/pendingInputCount (see the 'needs_you comes from an
    // asking task' test above).
    const failed = task('t2', 'failed', at('09:40'));
    assert.equal(deriveThreadStatus([answered, failed], null, 0, NOW, freshAction).status, 'needs_you');
    // 2026-09-24 operator correction (vi-4e5f6a7b8c9d): a live member owns the
    // chip — a stored note must not paint Needs You while work is in flight
    // ("work is already running on this but the chip still says needs you —
    // that is not correct"). It yields to running AND to every
    // pre-running stage.
    const running = task('t3', 'running', at('09:40'));
    assert.equal(deriveThreadStatus([answered, running], null, 0, NOW, freshAction).status, 'running');
    // Fresh inside DELAYED_WINDOW_MS: a stale routed member reads Delayed.
    const routed = task('t4', 'routed', at('11:50'));
    assert.equal(deriveThreadStatus([answered, routed], null, 0, NOW, freshAction).status, 'routed');
  });

  it('WP-8: needs-you signals decay to waiting past the stale window', () => {
    // A parked awaiting_input member fresh → needs_you; aged past staleMs → waiting.
    const asking = task('t1', 'awaiting_input', at('10:00'));
    assert.equal(deriveThreadStatus([asking], null, 0, NOW).status, 'needs_you');
    const parked = task('t2', 'awaiting_input', at('10:00'), { updated_at: at('10:00', '2026-09-15') });
    const decayed = deriveThreadStatus([parked], null, 0, NOW);
    assert.equal(decayed.status, 'waiting');
    assert.equal(decayed.status_rank, 7);
    assert.equal(decayed.band, 'live', 'a parked ask is still open business — live band, bottom');
    // A pending ask decays on ITS OWN created_at, passed by the caller. The
    // answer is already viewed so the parked ask — not ready — names the chip.
    const answered = task('t3', 'done', at('09:00'), { completed_at: at('09:10') });
    const freshAsk = deriveThreadStatus([answered], at('09:15'), 1, NOW, { newestPendingAskMs: Date.parse(at('10:00')) });
    assert.equal(freshAsk.status, 'needs_you');
    const staleAsk = deriveThreadStatus(
      [answered], at('09:15'), 1, NOW, { newestPendingAskMs: Date.parse(at('10:00', '2026-09-15')) });
    assert.equal(staleAsk.status, 'waiting', 'a days-old pending ask is parked, not live');
    // The newest signal wins: a stale parked member + a fresh stored action stays needs_you.
    const mixed = deriveThreadStatus(
      [parked, answered], null, 0, NOW,
      { nextActionPending: true, nextActionWrittenMs: Date.parse(at('11:00')) });
    assert.equal(mixed.status, 'needs_you');
    // A stale stored action on a viewed answer reads waiting, never needs_you
    // (an unviewed one reads ready — the answer lifecycle outranks the parked ask).
    const staleAction = deriveThreadStatus(
      [answered], at('09:15'), 0, NOW,
      { nextActionPending: true, nextActionWrittenMs: Date.parse(at('10:00', '2026-09-15')) });
    assert.equal(staleAction.status, 'waiting');
    // Undatable signals stay fresh — a caller that can't timestamp a real ask
    // must not silently demote it.
    assert.equal(
      deriveThreadStatus([answered], null, 1, NOW, { newestPendingAskMs: null }).status,
      'needs_you'
    );
    // staleMs is caller-tunable (config needs_you_stale_ms).
    assert.equal(
      deriveThreadStatus([parked], null, 0, NOW, { staleMs: 90 * 24 * 60 * 60 * 1000 }).status,
      'needs_you',
      'a wider configured window keeps the same parked member live'
    );
  });

  it('WP-8: a parked-stale member stops counting live, so a fresh answer behind it reads ready', () => {
    const parked = task('t1', 'awaiting_input', at('09:00'), { updated_at: at('09:00', '2026-09-15') });
    const answered = task('t2', 'done', at('10:00'), { completed_at: at('10:10') });
    const s = deriveThreadStatus([parked, answered], null, 0, NOW);
    assert.equal(s.status, 'ready', 'ready (rank 5) outranks the parked ask waiting (6)');
    assert.equal(s.band, 'live');
    // A fresh parked member still suppresses ready the same way (needs_you 1 < 5).
    const fresh = task('t3', 'awaiting_input', at('11:50'));
    assert.equal(deriveThreadStatus([fresh, answered], null, 0, NOW).status, 'needs_you');
  });

  it('ready holds while the newest answer is unviewed, at any age', () => {
    const old = task('t1', 'done', at('08:00', '2026-09-10'), { completed_at: at('08:05', '2026-09-10') });
    const s = deriveThreadStatus([old], null, 0, NOW);
    assert.equal(s.status, 'ready');
    assert.equal(s.band, 'live');
    assert.equal(s.answer_landed_at, at('08:05', '2026-09-10'));
    assert.equal(
      deriveThreadStatus([old], at('08:00', '2026-09-10'), 0, NOW).status,
      'ready',
      'a view before the answer landed does not count'
    );
  });

  it('viewed lasts one hour from the view, then concluded within 24 hours, then done', () => {
    const answered = task('t1', 'done', at('10:00'), { completed_at: at('11:00'), updated_at: at('11:00') });
    const viewed = deriveThreadStatus([answered], at('11:15'), 0, NOW);
    assert.equal(viewed.status, 'viewed');
    assert.equal(viewed.band, 'live', 'a viewed answer stays in the Ready section for its hour');
    assert.equal(viewed.status_rank, 6);
    assert.equal(
      deriveThreadStatus([answered], at('11:00'), 0, NOW).status,
      'concluded',
      'the Viewed hour is over at exactly one hour'
    );
    const nextDay = new Date('2026-09-18T11:01:00.000Z');
    const done = deriveThreadStatus([answered], at('11:15'), 0, nextDay);
    assert.equal(done.status, 'done');
    assert.equal(done.band, 'older');
    assert.equal(done.status_rank, 10);
  });

  it('only the newest done task drives the answer lifecycle', () => {
    const first = task('t1', 'done', at('09:00'), { completed_at: at('09:05') });
    const second = task('t2', 'done', at('10:00'), { completed_at: at('10:30') });
    assert.equal(deriveThreadStatus([first, second], at('10:10'), 0, NOW).status, 'ready');
    assert.equal(deriveThreadStatus([first, second], at('11:30'), 0, NOW).status, 'viewed');
  });

  it('failed counts unresolved failures only: never too_short, never a retried failure', () => {
    const failed = task('t1', 'failed', at('10:00'));
    const s = deriveThreadStatus([failed], null, 0, NOW);
    assert.equal(s.status, 'failed');
    assert.equal(s.status_rank, 3);
    assert.equal(s.failed_unresolved, 1);
    const retried = task('t1', 'failed', at('10:00'), { retried_by: 't2' });
    // Fresh inside DELAYED_WINDOW_MS: a stale received member reads Delayed.
    const retry = task('t2', 'received', at('11:50'));
    const r = deriveThreadStatus([retried, retry], null, 0, NOW);
    assert.equal(r.status, 'recorded');
    assert.equal(r.failed_unresolved, 0);
    const tooShort = task('t3', 'transcribe_failed', at('10:00'), { failure_code: 'too_short' });
    const hidden = deriveThreadStatus([tooShort], null, 0, NOW);
    assert.equal(hidden.status, null);
    assert.equal(hidden.band, null);
    assert.equal(hidden.failed_unresolved, 0);
    const infra = task('t4', 'transcribe_failed', at('10:00'), { failure_code: 'infra' });
    assert.equal(deriveThreadStatus([infra], null, 0, NOW).status, 'failed');
  });

  it('a newer live member supersedes the failed chip; a newer failure still outranks running', () => {
    // Superseded-failure rule (2026-10-19, live incident vi-4fb97cfcee27):
    // the older failure no longer drives the chip while newer work is live.
    const failed = task('t1', 'failed', at('09:00'));
    const running = task('t2', 'running', at('10:00'));
    assert.equal(deriveThreadStatus([failed, running], null, 0, NOW).status, 'running');
    // No supersession: the failure is the NEWEST task — it still outranks running.
    const newerFailed = task('t3', 'failed', at('11:00'));
    assert.equal(deriveThreadStatus([running, newerFailed], null, 0, NOW).status, 'failed');
    const answered = task('t4', 'done', at('08:00'), { completed_at: at('08:30') });
    assert.equal(deriveThreadStatus([answered, running], at('11:50'), 0, NOW).status, 'running');
  });

  it('cancelled shows within 24 hours, then reads done', () => {
    const recent = task('t1', 'cancelled', at('09:00'), { updated_at: at('11:00') });
    const s = deriveThreadStatus([recent], null, 0, NOW);
    assert.equal(s.status, 'cancelled');
    assert.equal(s.band, 'history');
    const old = task('t2', 'cancelled', at('09:00', '2026-09-15'));
    const o = deriveThreadStatus([old], null, 0, NOW);
    assert.equal(o.status, 'done');
    assert.equal(o.band, 'older');
  });

  it('answer_landed_at is the completion event time, never a later updated_at', () => {
    const answered = task('t1', 'done', at('09:00'), { completed_at: at('10:00'), updated_at: at('11:50') });
    const s = deriveThreadStatus([answered], at('11:30'), 0, NOW);
    assert.equal(s.answer_landed_at, at('10:00'));
    assert.equal(s.status, 'viewed', 'a metadata write after the view must not make the answer Ready again');
    const legacy = task('t2', 'done', at('09:00'), { updated_at: at('09:10') });
    assert.equal(
      deriveThreadStatus([legacy], null, 0, NOW).answer_landed_at,
      at('09:10'),
      'no completion event: updated_at is the fallback'
    );
  });

  it('the vocabulary: every token has a word, ranks follow the lifecycle order (viewed sits right after ready), bands split at 7 and 9', () => {
    assert.deepEqual(Object.keys(THREAD_STATUS_WORDS), [...THREAD_STATUS_TOKENS]);
    assert.deepEqual(Object.keys(THREAD_STATUS_RANK), [...THREAD_STATUS_TOKENS]);
    assert.deepEqual(THREAD_STATUS_TOKENS.map((t) => THREAD_STATUS_RANK[t]), [1, 2, 2, 2, 2, 3, 4, 5, 6, 7, 7, 8, 9, 10]);
    assert.equal(THREAD_STATUS_WORDS.needs_you, 'Needs You');
    assert.equal(THREAD_STATUS_WORDS.waiting, 'Waiting');
    assert.deepEqual([1, 6, 7, 8, 9, 10].map(bandForRank), ['live', 'live', 'live', 'history', 'history', 'older']);
  });

  it('a thread with no contributing task is hidden', () => {
    assert.deepEqual(deriveThreadStatus([], null, 0, NOW), {
      status: null,
      status_rank: null,
      band: null,
      answer_landed_at: null,
      failed_unresolved: 0,
      queued_count: 0,
      scheduled_count: 0,
      delayed_count: 0,
    });
  });
});
