/**
 * Thread status — the ONE derivation of a voice-inbox conversation's status
 * (thread lifecycle, schema v14, 2026-09-17). Pure: no database handle and no
 * clock of its own; the caller passes `now`. summarizeConversation (ledger.ts)
 * calls it for every list, detail and router-offer row, and nothing else maps
 * a thread's tasks to a status. The PWA maps the token to a word through
 * THREAD_STATUS_TEXT, pinned to THREAD_STATUS_WORDS by sync-twins.test.ts.
 *
 * Rule: every task contributes at most one rank and the thread shows the
 * lowest rank present. A `failed` member is SUPERSEDED — it no longer drives
 * the chip — once a strictly newer task in the same thread (newestFirst
 * order) is done or live (LIVE_MEMBER_STATES; a WAITING member counts, a
 * later cancelled/failed task does not); `failed_unresolved` stays the full
 * unretried count. The answer lifecycle (ready -> viewed -> concluded ->
 * done) follows the thread's NEWEST done task by created_at (the operator's
 * send time); older done tasks contribute nothing. An answer's landed time is
 * its task.completed event time, which never moves: a later metadata write
 * that bumps updated_at (the Telegram message id capture) must not make a
 * viewed answer Ready again. Clock-only moves (viewed -> concluded at 1 h,
 * -> done past 24 h) write nothing: every read recomputes.
 *
 * t-3 (2026-09-18; live-member gate added 2026-09-24, operator report
 * vi-4e5f6a7b8c9d): `nextActionPending` overrides that ready/viewed/concluded
 * clock with a needs-you-family token wherever the clock would otherwise have
 * picked ready, viewed, concluded or done — the worker's own answer (its stored
 * `conversation_meta.next_action`, written from a "NEXT ACTIONS" block's
 * first "You" step, see task_complete.py's `--next`) said the operator still
 * has to do something. It never overrides a LIVE member: while any member is
 * running (or pre-running / freshly parked), the live work owns the chip and
 * the stored note yields — the operator's correction: "work is already
 * running on this but the chip still says needs you — that is not
 * correct". A non-live `failed` member does not outrank the note (needs_you
 * rank 1 still wins that pick).
 *
 * WP-7/WP-8 (2026-09-22): the needs-you FAMILY is now freshness-gated and the
 * chip vocabulary gained `waiting`. Every needs-you signal — a pending
 * input_request, an awaiting_input member, the stored next_action — contributes
 * `needs_you` while it is fresh and `waiting` once the freshest signal is older
 * than `needsYou.staleMs` (default NEEDS_YOU_STALE_MS, 24 h): an
 * awaiting-decision ask idling for days is a parked decision, not a live ask,
 * and it must never outrank fresh ready/work rows (the operator's "rows all
 * Needs You, most idle for days" rejection). A parked-stale awaiting_input member
 * also stops counting as live: it can no longer suppress a ready answer behind
 * it. Residue is handled one level up — summarizeConversation drops a stored
 * next_action on an all-terminal thread whose newest member died (cancelled /
 * failed), so this function's `needsYou.nextActionPending` never describes a
 * dead thread's stale instruction.
 */

import type { TaskState } from './ledger.js';
import { isWaitingTaskState } from './contracts.js';

export const THREAD_STATUS_TOKENS = [
  'needs_you',
  'recorded',
  'transcribing',
  'routed',
  'delayed',
  'failed',
  'running',
  'ready',
  'viewed',
  'waiting',
  'scheduled',
  'concluded',
  'cancelled',
  'done',
] as const;

export type ThreadStatusToken = (typeof THREAD_STATUS_TOKENS)[number];

export type ThreadBand = 'live' | 'history' | 'older';

/** The word per token. The router offer renders these; the PWA's
 *  THREAD_STATUS_TEXT must equal this map byte for byte. */
export const THREAD_STATUS_WORDS: Readonly<Record<ThreadStatusToken, string>> = {
  needs_you: 'Needs You',
  recorded: 'Recorded',
  transcribing: 'Transcribing',
  routed: 'Routed',
  delayed: 'Delayed',
  failed: 'Failed',
  running: 'Running',
  ready: 'Ready',
  viewed: 'Viewed',
  waiting: 'Waiting',
  scheduled: 'Scheduled',
  concluded: 'Concluded',
  cancelled: 'Cancelled',
  done: 'Done',
};

/** WP-8 (2026-09-22): the operator-facing order is needs-you(live) > working >
 *  ready > waiting(stale) > finished — a fresh actionable ask heads the list,
 *  genuinely in-progress threads come next, an unanswered answer is above any
 *  parked decision, and parked asks still sit above finished threads so they
 *  stay findable.
 *  Scheduled-visibility (2026-11-04): delayed (rank 2) outranks fresh pre-running
 *  on tie (push order); scheduled (rank 7) beside waiting; existing candidates
 *  win ties — scheduled is pushed last. */
export const THREAD_STATUS_RANK: Readonly<Record<ThreadStatusToken, number>> = {
  needs_you: 1,
  recorded: 2,
  transcribing: 2,
  routed: 2,
  delayed: 2,
  failed: 3,
  running: 4,
  ready: 5,
  viewed: 6,
  waiting: 7,
  scheduled: 7,
  concluded: 8,
  cancelled: 9,
  done: 10,
};

/** Viewed lasts this long from the operator's first view of the answer. */
export const VIEWED_WINDOW_MS = 60 * 60 * 1000;
/** Concluded and Cancelled (the history band) and the router offer cover
 *  threads updated within this window; older finished threads read Done. */
export const RECENT_WINDOW_MS = 24 * 60 * 60 * 1000;
/** WP-8: an awaiting-decision signal (a pending input request, a parked
 *  awaiting_input member, the stored next_action) older than this reads
 *  Waiting, not Needs You. The server config's needs_you_stale_ms overrides. */
export const NEEDS_YOU_STALE_MS = 24 * 60 * 60 * 1000;
/** Scheduled-visibility (2026-11-04): a stale pre-running member
 *  (received/transcribing/routed, waiting-marked included) with no busy
 *  sibling member becomes Delayed after this window; so does an armed
 *  scheduled callback whose next check is this far overdue. Twin const in
 *  public/app.js (pinned 900000 by steer-queue-ui test). */
export const DELAYED_WINDOW_MS = 15 * 60 * 1000;

/** S2 can-fail neuter flag (the lane-ledger-sync.ts:77-88 technique): a
 *  runtime flag the compiler cannot fold. true ONLY for the S2 can-fail
 *  proof — it bypasses the delayed MEMBER rule below (the S2-1/3/4/9/10
 *  member-delayed tests go red; the overdue-arm path is a separate rule and
 *  stays live). Shipped value false; never true outside the proof. */
const CANFAIL_S2_DELAYED_MEMBER_NEUTER = false;

export function bandForRank(rank: number): ThreadBand {
  // Viewed (rank 6) stays in the live band, right after Ready, for its one-hour
  // window (operator, vi-7f76710736d0, 2026-10-21): a seen answer must not drop
  // below the Ready section the moment it is opened.
  if (rank <= 7) return 'live';
  if (rank <= 9) return 'history';
  return 'older';
}

/** The per-task inputs the rule reads. */
export interface ThreadStatusTask {
  task_id: string;
  state: TaskState;
  created_at: string;
  updated_at: string;
  /** The retry task's id once the operator retried this failure; else null. */
  retried_by: string | null;
  /** payload.code of the task's newest task.failed event; else null. */
  failure_code: string | null;
  /** ts of the task's newest task.completed event; else null. */
  completed_at: string | null;
  /** Phase B (§2.3 WAITING rule): true when this received/routed task's newest
   *  steer marker says queued / queued-instead — it waits behind the
   *  conversation's running work. Absent = false. */
  waiting?: boolean;
  /** Scheduled-visibility (2026-11-04): armed scheduled callback for this task. */
  scheduled?: { armed: boolean; next_check_ms: number | null };
}

export interface ThreadStatus {
  /** null = the thread contributes nothing and is hidden. */
  status: ThreadStatusToken | null;
  status_rank: number | null;
  band: ThreadBand | null;
  /** The newest done task's completion time (its updated_at when it has no
   *  task.completed event); null when no task is done. */
  answer_landed_at: string | null;
  /** failed / transcribe_failed tasks not retried and not too_short. */
  failed_unresolved: number;
  /** Phase B: members that are WAITING (ThreadStatusTask.waiting on a received/routed task). */
  queued_count: number;
  /** Scheduled-visibility (2026-11-04): deriveThreadStatus OUTPUT ONLY —
   *  never copied onto ConversationSummaryRow. */
  scheduled_count: number;
  /** Scheduled-visibility (2026-11-04): deriveThreadStatus OUTPUT ONLY —
   *  never copied onto ConversationSummaryRow. */
  delayed_count: number;
}

const PRE_RUNNING_TOKENS: ReadonlyMap<TaskState, ThreadStatusToken> = new Map<TaskState, ThreadStatusToken>([
  ['received', 'recorded'],
  ['transcribing', 'transcribing'],
  ['routed', 'routed'],
]);

/** WP-6 (2026-09-22): the member states that make a conversation LIVE — the
 *  same five RECENT_CANDIDATES_SQL's live_n counts. While any member is live,
 *  a landed answer's lifecycle (ready/viewed/concluded/done) and a cancelled
 *  member must not paint the thread's chip: the live member owns it.
 *  It stays a literal: ledger.ts imports this module's values, so a value
 *  import back would be a load-order cycle. src/tests/task-state-spec.test.ts
 *  pins it equal to ledger.ts LIVE_TASK_STATES. */
export const LIVE_MEMBER_STATES: ReadonlySet<TaskState> = new Set<TaskState>([
  'received',
  'transcribing',
  'routed',
  'running',
  'awaiting_input',
]);

/** The needs-you signal set a caller can date (WP-8, 2026-09-22). Every field
 *  defaults to the pre-decay behavior — `nextActionPending` false, freshness
 *  unknown (treated as fresh), staleMs NEEDS_YOU_STALE_MS. */
export interface NeedsYouSignals {
  /** t-3 (2026-09-18): true when the thread's stored `next_action` (the
   *  worker's own "NEXT ACTIONS" You-step, task_complete.py's `--next`) is
   *  still set — the LLM's answer itself said the operator has to do
   *  something. summarizeConversation suppresses it on an all-terminal thread
   *  whose newest member died, so callers never pass dead-thread residue. */
  nextActionPending?: boolean;
  /** Epoch-ms of the newest PENDING input request's created_at — null when the
   *  caller counted pending asks without timestamps. */
  newestPendingAskMs?: number | null;
  /** Epoch-ms of the stored next_action's last meta write — null when the
   *  caller can't date it (meta.updated_at is the only proxy; schema has no
   *  per-field timestamp). */
  nextActionWrittenMs?: number | null;
  /** The decay window (default NEEDS_YOU_STALE_MS — config needs_you_stale_ms). */
  staleMs?: number;
}

/** Newest first by (created_at DESC, task_id DESC), the ledger's "newest". */
function newestFirst(a: ThreadStatusTask, b: ThreadStatusTask): number {
  if (a.created_at !== b.created_at) return a.created_at > b.created_at ? -1 : 1;
  if (a.task_id === b.task_id) return 0;
  return a.task_id > b.task_id ? -1 : 1;
}

/** A failure nothing has resolved: not retried, and not a too_short
 *  recording (audio-unusable, hidden by design). */
export function isUnresolvedFailure(task: Pick<ThreadStatusTask, 'state' | 'retried_by' | 'failure_code'>): boolean {
  return (
    (task.state === 'failed' || task.state === 'transcribe_failed') &&
    task.retried_by === null &&
    task.failure_code !== 'too_short'
  );
}

export function deriveThreadStatus(
  tasks: readonly ThreadStatusTask[],
  threadViewedAt: string | null,
  pendingInputCount: number,
  now: Date,
  /** The needs-you signal set (see NeedsYouSignals). Omitted = the pre-WP-8
   *  behavior: no next_action override and every needs-you signal fresh. */
  needsYou: NeedsYouSignals = {},
  /** Scheduled-visibility (2026-11-04): FS-sourced arms for this conversation.
   *  Undefined = none; existing callers unchanged. */
  scheduledArms?: ReadonlyArray<{ armed: boolean; next_check_ms: number | null }>
): ThreadStatus {
  const nowMs = now.getTime();
  const nextActionPending = needsYou.nextActionPending === true;
  const staleMs = needsYou.staleMs ?? NEEDS_YOU_STALE_MS;
  const sorted = [...tasks].sort(newestFirst);
  // Phase B: a WAITING member (queued behind running work) neither owns the
  // chip nor keeps the thread live — the running member or the landed answer
  // does; the list row shows the count instead (gate UI-5).
  const isWaiting = (t: ThreadStatusTask): boolean =>
    isWaitingTaskState(t.state, t.waiting);
  const queuedCount = tasks.filter(isWaiting).length;
  let lastUpdateMs = Number.NEGATIVE_INFINITY;
  let newestAwaitingMs = Number.NEGATIVE_INFINITY;
  for (const t of tasks) {
    const u = Date.parse(t.updated_at);
    if (u > lastUpdateMs) lastUpdateMs = u;
    if (t.state === 'awaiting_input' && u > newestAwaitingMs) newestAwaitingMs = u;
  }
  // WP-8: the needs-you family's freshness is the NEWEST signal that can
  // drive it — a pending ask's created_at, else a parked member's last
  // update, else the stored next_action's write time. Undatable signals
  // count fresh (a caller that can't timestamp a real ask must not silently
  // demote it).
  let freshestNeedsYouMs = Number.NEGATIVE_INFINITY;
  if (pendingInputCount > 0) {
    const v = needsYou.newestPendingAskMs;
    freshestNeedsYouMs = Math.max(freshestNeedsYouMs, v === null || v === undefined ? Number.POSITIVE_INFINITY : v);
  } else if (newestAwaitingMs !== Number.NEGATIVE_INFINITY) {
    freshestNeedsYouMs = Math.max(freshestNeedsYouMs, newestAwaitingMs);
  }
  if (nextActionPending) {
    const v = needsYou.nextActionWrittenMs;
    freshestNeedsYouMs = Math.max(freshestNeedsYouMs, v === null || v === undefined ? Number.POSITIVE_INFINITY : v);
  }
  const needsYouStale =
    freshestNeedsYouMs !== Number.NEGATIVE_INFINITY &&
    freshestNeedsYouMs !== Number.POSITIVE_INFINITY &&
    nowMs - freshestNeedsYouMs > staleMs;
  const needsYouToken: ThreadStatusToken = needsYouStale ? 'waiting' : 'needs_you';
  const recent = nowMs - lastUpdateMs <= RECENT_WINDOW_MS;
  const newestDone = sorted.find((t) => t.state === 'done');
  const answerLandedAt = newestDone === undefined ? null : (newestDone.completed_at ?? newestDone.updated_at);
  const viewedMs = threadViewedAt === null ? Number.NaN : Date.parse(threadViewedAt);
  const viewed = answerLandedAt !== null && !Number.isNaN(viewedMs) && viewedMs >= Date.parse(answerLandedAt);
  const failedUnresolved = tasks.filter((t) => isUnresolvedFailure(t)).length;
  // Superseded-failure rule (2026-10-19; live incident vi-4fb97cfcee27): a
  // failure stops driving the chip once a strictly newer task in the same
  // thread (newestFirst order) is done or live (LIVE_MEMBER_STATES — a
  // WAITING member counts; a later cancelled/failed task does not).
  // failed_unresolved above stays the full unretried count (it feeds the
  // Retry affordance and a cache key); only the `failed` candidate below
  // uses this superseded-aware count.
  let failedUnresolvedCurrent = 0;
  let newerDoneOrLive = false;
  for (const t of sorted) {
    if (isUnresolvedFailure(t) && !newerDoneOrLive) failedUnresolvedCurrent++;
    if (t.state === 'done' || LIVE_MEMBER_STATES.has(t.state)) newerDoneOrLive = true;
  }

  // Scheduled-visibility (2026-11-04): delayed member rule and scheduled candidates.
  // Delayed: state ∈ {received, transcribing, routed} AND now - updated_at > DELAYED_WINDOW_MS
  // AND no SIBLING member is running, transcribing, or awaiting_input (busy set =
  // the byte-twin of app.js waitingActions' busy set). "Sibling" excludes the
  // candidate itself — a lone stale transcribing member must alarm, not count
  // itself as the blocker. A waiting-marked member follows the same rule —
  // stale + no live blocker = the waiting sweep failed → alarm. Fresh
  // pre-running members and members behind live work are NOT delayed.
  const busyStates = new Set<TaskState>(['running', 'transcribing', 'awaiting_input']);
  const busySiblingOf = (t: ThreadStatusTask): boolean =>
    tasks.some((s) => s !== t && busyStates.has(s.state));
  let delayedCount = 0;
  if (!CANFAIL_S2_DELAYED_MEMBER_NEUTER) {
    const preRunningCandidates = sorted.filter((t) => PRE_RUNNING_TOKENS.has(t.state) && !isWaiting(t));
    for (const t of preRunningCandidates) {
      const ageMs = nowMs - Date.parse(t.updated_at);
      if (ageMs > DELAYED_WINDOW_MS && !busySiblingOf(t)) {
        delayedCount++;
      }
    }
    // Also check waiting-marked members for delayed
    const waitingMarked = sorted.filter(isWaiting);
    for (const t of waitingMarked) {
      const ageMs = nowMs - Date.parse(t.updated_at);
      if (ageMs > DELAYED_WINDOW_MS && !busySiblingOf(t)) {
        delayedCount++;
      }
    }
  }

  // Scheduled candidates: any member with scheduled.armed === true, or any FS-reader arm
  // -> candidate 'scheduled'. An arm whose next_check_ms + DELAYED_WINDOW_MS < now
  // (still armed) contributes 'delayed' instead (the reminders chain missed its fire).
  let scheduledCount = 0;
  for (const t of tasks) {
    if (t.scheduled?.armed === true) {
      const nextCheck = t.scheduled.next_check_ms;
      if (nextCheck !== null && nextCheck + DELAYED_WINDOW_MS < nowMs) {
        delayedCount++;
      } else {
        scheduledCount++;
      }
    }
  }
  if (scheduledArms !== undefined) {
    for (const arm of scheduledArms) {
      if (arm.armed === true) {
        const nextCheck = arm.next_check_ms;
        if (nextCheck !== null && nextCheck + DELAYED_WINDOW_MS < nowMs) {
          delayedCount++;
        } else {
          scheduledCount++;
        }
      }
    }
  }

  const candidates: ThreadStatusToken[] = [];
  // delayed pushed BEFORE the preRunning pick (rank-2 tie -> delayed wins).
  // The pick itself is the pre-wave pick: a stale member behind live work is
  // NOT delayed (the busy sibling exempts it — §0) but still names its stage;
  // a lone stale member IS delayed and 'delayed' wins the rank-2 tie over the
  // stage token this same member produces.
  if (delayedCount > 0) candidates.push('delayed');
  const preRunning = sorted.find((t) => PRE_RUNNING_TOKENS.has(t.state) && !isWaiting(t));
  if (preRunning !== undefined) candidates.push(PRE_RUNNING_TOKENS.get(preRunning.state) as ThreadStatusToken);
  if (pendingInputCount > 0 || tasks.some((t) => t.state === 'awaiting_input')) candidates.push(needsYouToken);
  if (failedUnresolvedCurrent > 0) candidates.push('failed');
  if (tasks.some((t) => t.state === 'running')) candidates.push('running');
  // t-3: the answer-landed lifecycle (ready -> viewed -> concluded -> done)
  // is overridden to the needs-you family at every stage while the worker's
  // own answer says the operator still has to act — it must never silently
  // degrade to Concluded/Done while that stands. Only takes over the exact
  // branches the clock would otherwise have decided (an answer must have
  // landed, and — 2026-09-24 — no live member may own the chip). needs_you
  // (rank 1) still wins the final min-rank pick over a simultaneous `failed`
  // (3) candidate — the same precedence needs_you already has from
  // awaiting_input/pendingInputCount.
  // WP-6 (2026-09-22): while any member task is non-terminal the thread is
  // live — a landed answer's lifecycle (ready → viewed → concluded → done)
  // and a cancelled member must not paint the chip. The pending-ask pushes
  // (a real input_request / parked member) stay OUTSIDE the gate: needs-you
  // still beats working (rank 1 < 4). t-3's nextActionPending override is
  // gated ON !anyLive (2026-09-24): the stored note fires exactly where the
  // suppressed clock branches would have decided — a live member owns the
  // chip over it.
  // WP-8 (2026-09-22): a member parked at awaiting_input past the decay
  // window is itself a stale needs-you signal — it stops counting live, so
  // it cannot suppress the ready answer that outranks its parked ask.
  const parkedLive: ReadonlySet<TaskState> = needsYouStale
    ? new Set([...LIVE_MEMBER_STATES].filter((s) => s !== 'awaiting_input'))
    : LIVE_MEMBER_STATES;
  const anyLive = tasks.some((t) => parkedLive.has(t.state) && !isWaiting(t));
  if (answerLandedAt !== null && !viewed) {
    if (nextActionPending && !anyLive) candidates.push(needsYouToken);
    else if (!anyLive) candidates.push('ready');
  }
  if (answerLandedAt !== null && viewed) {
    if (nextActionPending && !anyLive) candidates.push(needsYouToken);
    else if (!anyLive && nowMs - viewedMs < VIEWED_WINDOW_MS) candidates.push('viewed');
    else if (!anyLive) candidates.push(recent ? 'concluded' : 'done');
  }
  if (!anyLive && tasks.some((t) => t.state === 'cancelled')) candidates.push(recent ? 'cancelled' : 'done');

  // Phase B + dead-air fix (2026-11-12): waiting work ahead outranks the
  // HISTORY band — a cancelled/concluded/done elder must never paint the chip
  // while a member still waits for a worker (the cancelled elder's rank-9
  // candidate otherwise wins and a live queued turn reads Cancelled, the
  // vi-b53eb978834b chip regression). Live candidates (rank ≤ 7 — delayed's
  // alarm, waiting's stale-ask demote, scheduled) keep their precedence.
  if (queuedCount > 0 && candidates.every((c) => THREAD_STATUS_RANK[c] >= 8)) candidates.push('routed');

  // Scheduled-visibility: the scheduled candidate is pushed AFTER all existing
  // candidates (SPEC §0 candidates order) — ties therefore resolve to the
  // existing candidate (waiting, rank 7), never to scheduled. The empty-candidates
  // fallback below still routes through here when nothing else produced a
  // candidate (empty tasks + an armed arm → 'scheduled').
  if (scheduledCount > 0) candidates.push('scheduled');

  if (candidates.length === 0) {
    return { status: null, status_rank: null, band: null, answer_landed_at: answerLandedAt, failed_unresolved: failedUnresolved, queued_count: queuedCount, scheduled_count: scheduledCount, delayed_count: delayedCount };
  }
  let best = candidates[0];
  for (const c of candidates) {
    if (THREAD_STATUS_RANK[c] < THREAD_STATUS_RANK[best]) best = c;
  }
  const rank = THREAD_STATUS_RANK[best];
  return { status: best, status_rank: rank, band: bandForRank(rank), answer_landed_at: answerLandedAt, failed_unresolved: failedUnresolved, queued_count: queuedCount, scheduled_count: scheduledCount, delayed_count: delayedCount };
}
