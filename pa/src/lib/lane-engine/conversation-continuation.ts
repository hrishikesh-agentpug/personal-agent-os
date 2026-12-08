/**
 * WP-1 (PWA continuation + batch semantics spec §2.1/§2.2/§2.3) — conversation
 * continuation for the unified lane engine. Port of the Telegram bot's
 * `conversation-continuation.ts` (the CF fix) with four deliberate deltas
 * (spec §0/§1): the settle fence is the REAL in-flight fence
 * (`isThreadExecutionInFlight`, not an age gate); the CLI check DELEGATES to
 * dispatch time when the turn's chain is unknown; the serial-fold text-loss
 * hole is closed with an `append` arm; and the wake patches the record
 * through the pa-core thread store (`queueThreadInput` + park) instead of a
 * steer footer.
 *
 * TWIN-GONE (AI-425, 2026-10-10): the bot's own copy of this decision table
 * was DELETED with the re-point — the bot's `lane-continuation.ts` adapter
 * consumes THIS module through `pa/dist`, so a change here (resume
 * compatibility, the 24 h TTL, the decision table) lands ONCE and moves every
 * consumer same-build. The bot keeps only the facts derivation and its own
 * wake mechanics; the append arm is exercised pa-side only.
 *
 * `decideLaneContinuation` is PURE — every fact is passed in, so the whole
 * decision table is unit-testable without a store, a ledger or a worker.
 * `readLaneConversation` is the only I/O (read-only `sqliteQuery` on the
 * voice-inbox ledger) and is FAIL-OPEN: an unreadable ledger is `undefined`,
 * which the caller treats as "spawn exactly as today". No runtime LLM, no
 * worker spawns, no ledger writes (standing constraint). Nothing here imports
 * the voice-inbox server; the only consumer seam is `continueLaneConversation`,
 * which the server's adapter calls through its optional pa surface. Import
 * direction stays acyclic: continuation -> executor -> thread-store; nothing
 * imports continuation.
 */

import { logger } from '../log.js';
import { sqliteQuery } from '../db.js';
import { voiceInboxLedgerPath, VOICE_INBOX_TERMINAL_STATES } from '../voice-inbox-ledger.js';
import { isWorkerCoolingDown } from '../../rate-limits.js';
import { parseBrainCarry } from '../model-router/brain.js';
import { listThreads, updateThread, queueThreadInput, MAX_PENDING_INPUT_PER_THREAD, threadStoreConfig, type ThreadRecord } from './thread-store.js';
import { isThreadExecutionInFlight } from './executor.js';
import { isLaneSessionExpired, isLaneSessionValid, laneSessionTranscriptPath, RESUME_COMPATIBLE } from './session-resume.js';

/** Why a turn spawned a fresh record instead of continuing the conversation.
 *  CF's vocabulary with the spec §2.3 deltas: `incumbent-settling` is RENAMED
 *  `incumbent-in-flight` (the fence replaces the 30 s age gate);
 *  `no-incumbent-in-topic` becomes `no-incumbent-in-lane`; ADD
 *  `pending-input-full` (the append arm's cap residual); `worker-pinned` is
 *  kept defensively (pwa records never set pins today but the store shape
 *  allows them); `no-dispatch-bag` is kept in the vocabulary though the
 *  unified table never emits it (an unknown chain defers to dispatch time
 *  instead — §2.1). Every arm is a no-op diff versus HEAD: the reason exists
 *  for the operator-facing log line and the tests — never to change
 *  behaviour. */
export type LaneContinuationSpawnReason =
  | 'no-voice-ids'            // operator-typed / non-voice turn: the ledger is never opened
  | 'worker-pinned'           // an explicit per-record worker pin (defensive; pwa records never pin today)
  | 'no-dispatch-bag'         // never emitted on the unified path (unknown chain defers to dispatch time)
  | 'ledger-unreadable'       // ledger missing/locked, task unknown, or no conversation id
  | 'no-incumbent-in-lane'    // the conversation has no sibling record in THIS lane's store
  | 'incumbent-not-done'      // not-done with NO captured session
  | 'pending-input-full'      // the append arm's cap is reached (MAX_PENDING_INPUT_PER_THREAD); bounded residual, spec §9
  | 'incumbent-pinned'        // the record carries its own worker/model pin, which outranks the refreshed bag
  | 'incumbent-dependent'     // the record has dependsOn: parking it queued re-runs the dependency cascade
  | 'incumbent-in-flight'     // the executor fence says a dispatch for this record is still alive
  | 'fallback-redelivery'     // the incumbent already carries one of this turn's task ids
  | 'workdir-mismatch'        // Claude transcripts are keyed by cwd, so another cwd has no session
  | 'session-unusable'        // absent, past the 24h TTL, or the transcript is gone
  | 'cli-changed'             // first hop is neither the session's CLI nor its sibling
  | 'worker-cooling'          // WP2c (2026-12-07): the captured session's worker has an ACTIVE bench — resuming would re-drive a quota-dead CLI; the fresh-dispatch routing honors benches
  | 'brain-fresh';            // routing-brain-owns-dispatch §0.5: the intake brain's resume answer was 'fresh'

export type LaneContinuationDecision =
  | { kind: 'wake'; thread: ThreadRecord; nextVoiceTaskIds: string[] }
  | { kind: 'append'; thread: ThreadRecord }
  | { kind: 'spawn'; reason: LaneContinuationSpawnReason };

/** Everything the pure decider needs. The caller resolves the async parts
 *  (ledger read, session validity, the fence) and passes the results in, so
 *  the table below has no I/O of its own. */
export interface LaneContinuationFacts {
  /** THIS lane's records, any order (`listThreads`). */
  threads: readonly ThreadRecord[];
  /** The new turn's own voice task ids. */
  voiceTaskIds: readonly string[] | undefined;
  /** The brain carry's first hop (`BrainCarry.chain[0]`) when a VALIDATED
   *  carry exists; `undefined` when the turn's chain is unknown (§2.1: defer
   *  to the dispatch-time gate). */
  chainHead: string | undefined;
  /** The workdir this turn would run in. */
  workdir: string;
  /** The turn's conversation root, or `undefined` when the ledger could not say. */
  conversationId: string | undefined;
  /** The conversation's OTHER task ids (this turn's own ids excluded). */
  siblingTaskIds: readonly string[];
  /** Which of those ids are still non-terminal in the ledger. */
  openTaskIds: ReadonlySet<string>;
  /** `isLaneSessionValid(incumbent.session, incumbent.workdir)` — resolved by the caller. */
  sessionUsable: boolean;
  /** `isThreadExecutionInFlight(key, incumbent.id)` — the executor fence. */
  inFlight: boolean;
  /** `MAX_PENDING_INPUT_PER_THREAD` at the call site (kept a fact so the table stays pure). */
  pendingInputCap: number;
  /** routing-brain-owns-dispatch §0.5: the intake brain's resume answer.
   *  Checked ONLY at the wake return — AFTER every guard above — so a
   *  'fresh' answer can never override a guard arm (a not-done incumbent with
   *  no captured session still spawns 'incumbent-not-done', a busy fence
   *  still 'incumbent-in-flight'); it only redirects a WOULD-BE wake to
   *  'brain-fresh'. 'resume'/absent ⇒ today's wake, byte-identical. */
  brainResume?: 'resume' | 'fresh';
  /** WP2c (2026-12-07): `isWorkerCoolingDown(incumbent.session.worker)` — the
   *  captured run's worker has an ACTIVE bench. A guard like the CLI check,
   *  resolved by the caller and FAIL-OPEN there (a thrown check reads as not
   *  cooling — byte-identical resume). Absent/false ⇒ today's wake,
   *  byte-identical; true declines the wake ('worker-cooling') so the turn
   *  spawns through the fresh-dispatch routing, which honors benches. */
  sessionWorkerCooling?: boolean;
}

/** The conversation's incumbent in this lane: the NEWEST record carrying one
 *  of the conversation's other task ids. TWIN of the bot's `pickIncumbent`.
 *  Terminal-only is a DECISION, not a filter here — a running incumbent must
 *  still be FOUND so the decider can say `incumbent-not-done` rather than
 *  silently reporting "no sibling" (both spawn, but the log line would lie).
 *
 *  WP2 (2026-11-24): the CURRENT-ID CARRIER is preferred — when
 *  `currentTaskIds` is non-empty, the newest record carrying one of THIS
 *  turn's own ids wins outright (that record IS the thread that asked; an
 *  answer must resume it, not an older sibling). Sibling matching is only the
 *  FALLBACK, byte-identical to the pre-WP2 body below. Incident
 *  vi-8d4bc6e282ea: the asking record carried ONLY the current id, so sibling
 *  matching could not see it and a 12h-old sibling was woken instead. */
export function pickLaneIncumbent(
  threads: readonly ThreadRecord[],
  siblingTaskIds: readonly string[],
  currentTaskIds?: readonly string[],
): ThreadRecord | undefined {
  if (currentTaskIds !== undefined && currentTaskIds.length > 0) {
    const current = new Set(currentTaskIds);
    let own: ThreadRecord | undefined;
    for (const rec of threads) {
      if (!rec.voiceTaskIds?.some((id) => current.has(id))) continue;
      if (!own || rec.n > own.n) own = rec;
    }
    if (own) return own;
  }
  if (siblingTaskIds.length === 0) return undefined;
  const wanted = new Set(siblingTaskIds);
  let best: ThreadRecord | undefined;
  for (const rec of threads) {
    if (!rec.voiceTaskIds?.some((id) => wanted.has(id))) continue;
    if (!best || rec.n > best.n) best = rec;
  }
  return best;
}

/** The voice ids the record should carry after this turn: the new ids, plus
 *  any prior carried id that the ledger still has OPEN. Terminal prior ids
 *  are dropped on purpose — a later ask mirror or failure mark must never
 *  land on a finished task. New ids FIRST and kept at the HEAD of the list
 *  (the store's own sanitize keeps the head too), never the tail. Port of the
 *  bot's `nextVoiceTaskIds` with the cap passed in — the call site reads
 *  `threadStoreConfig().maxVoiceTaskIds`. */
export function nextVoiceTaskIds(
  newIds: readonly string[],
  priorIds: readonly string[] | undefined,
  openTaskIds: ReadonlySet<string>,
  cap: number,
): string[] {
  const seen = new Set<string>();
  for (const id of [...newIds, ...(priorIds ?? []).filter((id) => openTaskIds.has(id))]) seen.add(id);
  return [...seen].slice(0, cap);
}

/**
 * The decision, in the spec §2.3 table's order. The CLI check is LAST and the
 * guard checks come first because they are the ones that keep every other
 * lane byte-identical to HEAD.
 */
export function decideLaneContinuation(facts: LaneContinuationFacts): LaneContinuationDecision {
  const spawn = (reason: LaneContinuationSpawnReason): LaneContinuationDecision => ({ kind: 'spawn', reason });
  if (!facts.voiceTaskIds?.length) return spawn('no-voice-ids');
  if (!facts.conversationId) return spawn('ledger-unreadable');

  const incumbent = pickLaneIncumbent(facts.threads, facts.siblingTaskIds, facts.voiceTaskIds);
  if (!incumbent) return spawn('no-incumbent-in-lane');

  // WP2 (2026-11-24): a record chosen BECAUSE it carries a current id IS the
  // turn's own thread. The redelivery arm below exists to stop a
  // sibling-matched record from double-queuing this turn's ids; it is
  // unreachable on the fallback path post-WP2 (a fallback pick exists only
  // when no record carries a current id) and is kept defensively.
  const viaCurrentId = (facts.voiceTaskIds ?? []).some((id) => incumbent.voiceTaskIds?.includes(id));

  // §2.2 — the serial-fold text-loss guard. A woken record runs its new turn
  // from pendingInput (drained text), not from its goal; a second queued
  // record claimed TOGETHER with it would fold into the GOAL a resumed turn
  // never reads. So when the incumbent is queued and already holds a wake in
  // flight, the new text APPENDS (the executor joins ALL pending input into
  // one resumed turn) instead of minting a record. Appending only queues
  // input — it never re-fires the executor — so it is safe ahead of the
  // fence. At cap the queue would refuse, so spawn today: the theoretical
  // fold-loss window is a documented bounded residual (spec §9).
  if (incumbent.status === 'queued' && incumbent.pendingInput.length > 0) {
    if (incumbent.pendingInput.length >= facts.pendingInputCap) return spawn('pending-input-full');
    return { kind: 'append', thread: incumbent };
  }

  if (incumbent.status !== 'done') {
    // Capture-at-spawn resume arm (operator directive 2026-10-17, extended
    // 2026-10-24): a record whose CLI session was captured from the run's OWN
    // stream events is resumable even when the run did not complete cleanly
    // (linger-kill, idle-kill, crash, operator-CANCEL — the resuming worker
    // continues the half-done state). The guard chain below still gates the
    // wake: the fence (a genuinely running execution), redelivery, workdir,
    // session validity (24 h TTL + transcript on disk) and the CLI check. An
    // operator-CANCELLED record WITH a captured session RESUMES — cancel
    // withdraws that turn, not the conversation (operator directive
    // 2026-10-24); only a not-done record with NO captured session spawns
    // exactly as today.
    if (!incumbent.session) return spawn('incumbent-not-done');
  }
  if (incumbent.worker !== undefined || incumbent.model !== undefined) return spawn('incumbent-pinned');
  // A woken record is parked `queued` and `claimThreadStarts` first runs
  // `cascadeUnsatisfiable`, which CANCELS a queued record whose dependency
  // ended failed/cancelled or was pruned. A twin-queued incumbent (dependsOn
  // is set by the duplicate-goal scan) would be cancelled by its own wake:
  // the record says "queued" and the turn never runs. Spawn instead (CF P1-2).
  if (incumbent.dependsOn?.length) return spawn('incumbent-dependent');
  // The executor fence (`isThreadExecutionInFlight`), replacing CF's interim
  // 30 s age gate (spec §0 correction 4). Sound ONLY because the executors
  // run in this process (the voice-inbox server); a future cross-process
  // waker must restore an age gate here.
  if (facts.inFlight === true) return spawn('incumbent-in-flight');

  const newIds = new Set(facts.voiceTaskIds);
  if (!viaCurrentId && incumbent.voiceTaskIds?.some((id) => newIds.has(id))) return spawn('fallback-redelivery');
  if (incumbent.workdir !== facts.workdir) return spawn('workdir-mismatch');
  // WP2 requirement 2 (2026-11-24): a FALLBACK sibling whose own session is
  // past LANE_SESSION_TTL_MS (the TTL isLaneSessionValid enforces) is never
  // woken, independent of the caller's `sessionUsable` fact — pre-WP2 that
  // fact was computed for whatever the OLD pick returned, so with the pick
  // changed it can describe the wrong record. Byte-identical for callers
  // whose facts describe the picked record.
  if (!incumbent.session || !facts.sessionUsable || (!viaCurrentId && isLaneSessionExpired(incumbent.session))) return spawn('session-unusable');

  // §2.1 step 1 — the CLI check at decide time. A KNOWN chain head gates the
  // wake: head must be the session's CLI or its RESUME_COMPATIBLE sibling
  // (model/effort never consulted — a tier change still resumes). An UNKNOWN
  // chain (no validated carry on the line) CONTINUES: the dispatch will ask
  // the brain anyway, and the dispatch-time gate re-checks the head hop
  // before attaching resume args — the fork outcome with no contextless
  // "resumed" prompt.
  if (facts.chainHead !== undefined) {
    const sessionCli = incumbent.session.worker;
    if (facts.chainHead !== sessionCli && RESUME_COMPATIBLE[sessionCli] !== facts.chainHead) return spawn('cli-changed');
  }

  // WP2c (2026-12-07) — the availability guard. The CLI check above asks
  // whether the head COULD resume; this asks whether the captured run's OWN
  // worker is ALLOWED to run at all: an active bench (quota window, provider
  // outage rest) means the resume would re-drive a dead CLI. Declining spawns —
  // the caller's fresh-dispatch routing honors benches and picks a healthy
  // worker. A guard like the CLI check: it sits BEFORE the brain's resume
  // answer (a bench is an availability fact, not a preference — the brain's
  // 'fresh' answer and the bench both decline, and the bench is the honest
  // reason word). A resume-compatible sibling head does NOT escape it:
  // whether a sibling may take the work at all is the fresh chain's per-hop
  // eligibility decision (autoDispatchEligibility), never this table's.
  if (facts.sessionWorkerCooling === true) return spawn('worker-cooling');

  // §0.5 — the brain's resume answer, applied AT the wake return only: every
  // guard above keeps its own arm (a 'fresh' answer never overrides a live
  // fence or a workdir/CLI mismatch), it only stops the wake itself —
  // including a would-be wake of a cancelled incumbent, which a 'fresh'
  // answer redirects to 'brain-fresh'. 'resume' or an ABSENT answer (no ask,
  // a lenient-parse miss) is today's deterministic wake,
  // byte-identical.
  if (facts.brainResume === 'fresh') return spawn('brain-fresh');

  return {
    kind: 'wake',
    thread: incumbent,
    nextVoiceTaskIds: nextVoiceTaskIds(facts.voiceTaskIds, incumbent.voiceTaskIds, facts.openTaskIds, threadStoreConfig().maxVoiceTaskIds),
  };
}

// --- Ledger read ---

/** The conversation the turn's tasks belong to, and the state of every task
 *  in it. TWIN of the bot's `ConversationFacts`. */
export interface LaneConversationFacts {
  conversationId: string;
  /** Every task id in that conversation, this turn's own ids included. */
  taskIds: string[];
  /** Of those, the ones that are NOT terminal in the ledger. */
  openTaskIds: Set<string>;
}

type LaneLedgerReader = (voiceTaskIds: readonly string[]) => LaneConversationFacts | undefined;

let laneLedgerReader: LaneLedgerReader | undefined;

type LaneRecordWriter = typeof updateThread;

let laneRecordWriter: LaneRecordWriter | undefined;

/** Test seam: substitute the RECORD-WRITE the append/wake arms use, so a test
 *  can make one chosen write of the sequence throw (the store's own persist
 *  failure cannot be aimed at one call — a broken store dir makes `load`
 *  fail-to-empty, so `updateThread` NO-OPS instead of throwing). `queueThreadInput`
 *  is never substituted, so the "the input really is queued" half of both
 *  recovery arms is proven against the real store. `undefined` restores the
 *  real writer. Same precedent as `_setLaneLedgerReaderForTest` below and the
 *  executor's `_setPumpTouchFnForTest`. */
export function _setLaneUpdateThreadForTest(fn: LaneRecordWriter | undefined): void {
  laneRecordWriter = fn;
}

/** The record-write, through the test seam when one is installed. */
function writeRecord(...args: Parameters<LaneRecordWriter>): Promise<void> {
  return (laneRecordWriter ?? updateThread)(...args);
}

/** Test seam: inject a reader (and count the calls, which is how the tests
 *  prove guards fire BEFORE any I/O happens). `undefined` restores the real
 *  read-only ledger query. TWIN of the bot's `_setLedgerReaderForTest`. */
export function _setLaneLedgerReaderForTest(fn: LaneLedgerReader | undefined): void {
  laneLedgerReader = fn;
}

/** Read-only, fail-open conversation lookup. TWIN of the bot's
 *  `readConversationFromLedger`. Two queries, one connection each: the
 *  conversation of EVERY voice id the turn carries (all must resolve, and to
 *  ONE conversation — a steer-folded or batched turn can carry ids from
 *  different conversations, and resuming one conversation's CLI session with
 *  another's text would cross them), then every task in that conversation
 *  with its state. ANY failure (no ledger, a locked db, a missing `tasks`
 *  table, a malformed or unknown id, two conversations) returns `undefined`
 *  — which the caller reads as "spawn exactly as today". A sqlite hiccup
 *  must never change what the lane does with a turn. */
function readLaneConversationFromLedger(voiceTaskIds: readonly string[]): LaneConversationFacts | undefined {
  const ids = [...new Set(voiceTaskIds)];
  if (ids.length === 0 || !ids.every((id) => /^vi-[0-9a-f]{12}$/.test(id))) return undefined;
  try {
    const dbPath = voiceInboxLedgerPath();
    const convRows = sqliteQuery<{ task_id: string; conversation_id: string }>(
      dbPath,
      `SELECT task_id, conversation_id FROM tasks WHERE task_id IN (${ids.map(() => '?').join(',')})`,
      ids,
    );
    if (convRows.length !== ids.length) return undefined; // an unknown id: the ledger cannot vouch for the turn
    const conversations = new Set(convRows.map((r) => r.conversation_id));
    if (conversations.size !== 1) return undefined;
    const conversationId = convRows[0]?.conversation_id;
    if (!conversationId) return undefined;
    const rows = sqliteQuery<{ task_id: string; state: string }>(
      dbPath,
      'SELECT task_id, state FROM tasks WHERE conversation_id = ?',
      [conversationId],
    );
    if (rows.length === 0) return undefined;
    const openTaskIds = new Set(
      rows.filter((r) => !VOICE_INBOX_TERMINAL_STATES.has(r.state)).map((r) => r.task_id),
    );
    return { conversationId, taskIds: rows.map((r) => r.task_id), openTaskIds };
  } catch (err) {
    logger.info('conversation-continuation', `ledger read failed, spawning as today: ${(err as Error).message}`);
    return undefined;
  }
}

/** Read the turn's conversation through the (injectable) reader. */
export function readLaneConversation(voiceTaskIds: readonly string[]): LaneConversationFacts | undefined {
  return laneLedgerReader ? laneLedgerReader(voiceTaskIds) : readLaneConversationFromLedger(voiceTaskIds);
}

/** The incumbent's transcript path for a turn that is about to SPAWN (the
 *  caller reached createThread because continuation declined). Read-only:
 *  readLaneConversation + listThreads + pickLaneIncumbent + the record's
 *  own session/workdir. undefined when the ledger cannot vouch for the
 *  turn, no incumbent carries a session, or (agy only — the claude/codex
 *  arms return the pointer unverified) the artifact is gone. The
 *  extra listThreads on the spawn path is a small JSON read — accepted.
 *  Never throws (fail-open: no pointer, spawn exactly as today). */
export async function laneIncumbentSessionPath(
  key: string,
  voiceTaskIds: readonly string[],
): Promise<string | undefined> {
  try {
    const conversation = readLaneConversation(voiceTaskIds);
    if (!conversation) return undefined;
    const siblings = conversation.taskIds.filter((id) => !voiceTaskIds.includes(id));
    const threads = await listThreads(key);
    const incumbent = pickLaneIncumbent(threads, siblings);
    if (!incumbent || !incumbent.session) return undefined;
    return await laneSessionTranscriptPath(incumbent.session, incumbent.workdir);
  } catch {
    return undefined;
  }
}

// --- Orchestration ---

export interface ContinueLaneConversationArgs {
  /** The lane key (`<chatId>_<threadId>`). */
  key: string;
  /** The turn's own voice task ids. */
  taskIds: readonly string[];
  /** The turn text (queued verbatim as the woken/continued record's input). */
  text: string;
  /** The raw brain carry from the route line, when a validated one exists
   *  (`entry.decision` as parsed by the caller). Rides the wake's `pwa.decision`
   *  patch; its `chain[0]` is the decide-time chain head when `chainHead` is absent. */
  carry?: Record<string, unknown>;
  /** The brain carry's first hop when the caller already parsed it. */
  chainHead?: string;
  /** The workdir this turn would run in. */
  workdir: string;
  /** The route-queue line's q_id (claims log), when the caller has one. */
  qId?: string;
  /** The route-queue line's append ts, when the caller has one. */
  queuedTs?: string;
  /** routing-brain-owns-dispatch §0.5: the intake brain's resume answer from
   *  the route line's `resume` key. Forwarded into the decider's
   *  `brainResume` ('fresh' redirects a would-be wake to a 'brain-fresh'
   *  spawn) and patched onto the woken record's `pwa.resume` alongside
   *  `decision`. Absent = no answer: today's table decides. */
  resumeAnswer?: 'resume' | 'fresh';
}

/** `threadN` (WP2 2026-11-24): the woken/appended record's own `n`, so the
 *  caller's settle bookkeeping can name the record's `pwa-<key>-th<n>`
 *  resource instead of a stale conversation-level one. */
export type ContinueLaneConversationResult = { ok: true; threadId: string; mode: 'wake' | 'append'; threadN?: number };

/** The validated carry's first hop (`chain[0]`), or `undefined`. §2.1: an
 *  unknown chain defers the CLI decision to the dispatch-time gate. */
function parseCarryChain(carry: Record<string, unknown> | undefined): string | undefined {
  return parseBrainCarry(carry)?.chain?.[0];
}

/**
 * The ONE continuation entry the voice-inbox surface exposes. Returns a
 * result when the conversation CONTINUED (wake or append — the caller then
 * pumps instead of minting), or `undefined` to fall through to today's
 * `createThread` (every spawn arm, every refusal, and any throw anywhere in
 * the path — fail-open with revert, CF P1-1).
 *
 * No second session store, no ledger writes, no worker spawns.
 */
export async function continueLaneConversation(args: ContinueLaneConversationArgs): Promise<ContinueLaneConversationResult | undefined> {
  try {
    const conversation = readLaneConversation(args.taskIds);
    if (!conversation) return undefined;
    const siblingTaskIds = conversation.taskIds.filter((id) => !args.taskIds.includes(id));
    const threads = await listThreads(args.key);
    // WP2 (2026-11-24): the current ids ride the pick, so the incumbent here —
    // and the sessionUsable/inFlight facts computed from it below — describe
    // the SAME record the decision table picks.
    const incumbent = pickLaneIncumbent(threads, siblingTaskIds, args.taskIds);
    const sessionUsable = incumbent?.session
      ? await isLaneSessionValid(incumbent.session, incumbent.workdir).catch(() => false)
      : false;
    // WP2c (2026-12-07): is the captured run's worker allowed to run at all?
    // The ONE availability seam every dispatch consumer already uses
    // (autoDispatchEligibility's cooling arm). FAIL-OPEN: a thrown check reads
    // as not-cooling — today's wake, byte-identical — the consult must never
    // cost the turn. (A store-unreadable fault inside the seam itself reads as
    // cooling, the seam's own fail-closed-per-worker posture — the same
    // posture the fresh dispatch applies, so both paths agree on unknown.)
    const sessionWorkerCooling = incumbent?.session !== undefined
      ? await isWorkerCoolingDown(incumbent.session.worker).catch(() => false)
      : false;
    const inFlight = incumbent !== undefined && isThreadExecutionInFlight(args.key, incumbent.id);
    const decision = decideLaneContinuation({
      threads,
      voiceTaskIds: args.taskIds,
      chainHead: args.chainHead ?? parseCarryChain(args.carry),
      workdir: args.workdir,
      conversationId: conversation.conversationId,
      siblingTaskIds,
      openTaskIds: conversation.openTaskIds,
      sessionUsable,
      inFlight,
      pendingInputCap: MAX_PENDING_INPUT_PER_THREAD,
      ...(sessionWorkerCooling ? { sessionWorkerCooling: true } : {}),
      ...(args.resumeAnswer !== undefined ? { brainResume: args.resumeAnswer } : {}),
    });
    if (decision.kind === 'spawn') {
      logger.info('conversation-continuation', `spawning as today: ${decision.reason}`, {
        key: args.key,
        voiceTaskIds: [...args.taskIds],
      });
      return undefined;
    }
    if (decision.kind === 'append') {
      // Nothing patched yet — a refusal costs nothing and spawns today (the
      // cap raced between the decision and the queue).
      const queued = await queueThreadInput(args.key, decision.thread.id, args.text);
      if (!queued.ok) {
        logger.info('conversation-continuation', `append refused (${queued.reason}), spawning as today`, {
          key: args.key,
          thread: decision.thread.id,
        });
        return undefined;
      }
      // Record the appended ids. The fallback sweep's coverage check
      // (`liveThreadCoversTask`) reads voiceTaskIds, so an appended-but-unrecorded
      // id reads UNCOVERED and gets replayed onto the lane — the answer lands
      // twice. Same shape and cap as the wake arm's below.
      try {
        await writeRecord(args.key, decision.thread.id, {
          voiceTaskIds: nextVoiceTaskIds(args.taskIds, decision.thread.voiceTaskIds, conversation.openTaskIds, threadStoreConfig().maxVoiceTaskIds),
        });
      } catch (err) {
        // A failed patch is a warn, NOT a fall-through: the input is ALREADY
        // queued on the record, so reporting `undefined` would make the caller
        // mint a second record and duplicate the turn.
        logger.warn('conversation-continuation', `append id patch failed; the input is queued anyway: ${(err as Error).message}`, {
          key: args.key,
          thread: decision.thread.id,
          voiceTaskIds: [...args.taskIds],
        });
      }
      return { ok: true, threadId: decision.thread.id, mode: 'append', threadN: decision.thread.n };
    }
    // kind 'wake'. Patch FIRST, input second, park last — INPUT-BEFORE-PARK
    // is deliberate (spec §2.3 step 5g): a crash between the input and the
    // park strands readable input on a done record and the next follow-up's
    // append arm drains it; the reverse order could re-run turn 1's GOAL.
    const prior = decision.thread;
    const revert = async (): Promise<void> => {
      await writeRecord(args.key, prior.id, {
        attempts: prior.attempts,
        unavailableParks: prior.unavailableParks,
        parkKind: prior.parkKind,
        voiceTaskIds: prior.voiceTaskIds,
        pwa: prior.pwa,
      }).catch((err) => logger.warn('conversation-continuation', `revert of the record patch failed: ${(err as Error).message}`, {
        key: args.key,
        thread: prior.id,
      }));
    };
    let inputQueued = false;
    try {
      await writeRecord(args.key, prior.id, {
        attempts: 0, // closes CF residual "attempts never reset"
        unavailableParks: 0, // a new operator turn starts a fresh availability episode
        parkKind: undefined,
        voiceTaskIds: decision.nextVoiceTaskIds,
        pwa: {
          ...(prior.pwa ?? {}),
          ...(args.carry !== undefined ? { decision: args.carry } : {}),
          ...(args.resumeAnswer !== undefined ? { resume: args.resumeAnswer } : {}),
          ...(args.qId !== undefined ? { qId: args.qId } : {}),
          ...(args.queuedTs !== undefined ? { queuedTs: args.queuedTs } : {}),
        },
      });
      const queued = await queueThreadInput(args.key, prior.id, args.text);
      if (!queued.ok) {
        logger.warn('conversation-continuation', `wake input refused (${queued.reason}), spawning as today`, {
          key: args.key,
          thread: prior.id,
        });
        await revert();
        return undefined;
      }
      inputQueued = true;
      // Park LAST, and retry the park once. Once the input is queued the record
      // IS the answer's home: reverting strands the text on a `done` record
      // while a caller-minted record would answer it again (the next follow-up's
      // append arm drains the stranded text into a second turn). So the park is
      // the only thing worth retrying, and a second failure keeps the record.
      try {
        await writeRecord(args.key, prior.id, { status: 'queued' });
      } catch (err) {
        logger.warn('conversation-continuation', `park failed once, retrying: ${(err as Error).message}`, {
          key: args.key,
          thread: prior.id,
        });
        await writeRecord(args.key, prior.id, { status: 'queued' });
      }
    } catch (err) {
      if (!inputQueued) {
        logger.warn('conversation-continuation', `wake patch failed, spawning as today: ${(err as Error).message}`, {
          key: args.key,
          thread: prior.id,
        });
        await revert();
        return undefined;
      }
      // The input is queued and the ids are patched, so this record is COVERED:
      // the fallback sweep sees the new id and the next follow-up appends to
      // this record. Report the continuation and let those two own recovery —
      // reverting here would be the duplicate.
      logger.error('conversation-continuation', `park failed twice after the input was queued; keeping the record: ${(err as Error).message}`, {
        key: args.key,
        thread: prior.id,
        mode: 'wake',
      });
      return { ok: true, threadId: prior.id, mode: 'wake', threadN: prior.n };
    }
    logger.info('conversation-continuation', 'continued the lane conversation', {
      key: args.key,
      thread: prior.id,
      mode: 'wake',
      session: prior.session?.session_id,
    });
    return { ok: true, threadId: prior.id, mode: 'wake', threadN: prior.n };
  } catch (err) {
    // The decision is advisory: a store/ledger hiccup while LOOKING must
    // never cost the turn.
    logger.warn('conversation-continuation', `continuation failed, spawning as today: ${(err as Error).message}`, {
      key: args.key,
    });
    return undefined;
  }
}
