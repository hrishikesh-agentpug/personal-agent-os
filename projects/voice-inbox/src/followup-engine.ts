/**
 * Follow-ups v2 engine (2026-11-15) — a message the operator sends into a BUSY
 * PWA conversation is handled here, start to finish, inside the server:
 *
 *   decide once  — the operator's pick, else the routing brain (forced
 *                  choice; After this only when no model answers);
 *   act once     — After this: an item on the conversation's lane record,
 *                  delivered at the next turn boundary (with any others);
 *                  Redirect: a 10 s undo window when automatic, then a
 *                  dispatch-id-proven stop and the same thread continues with
 *                  the correction first; Ask: answered from the running
 *                  session's history, the run untouched; Answer: the worker's
 *                  pending text question answered;
 *   repair       — every tick re-checks each open follow-up and finishes
 *                  whatever a crash or race left half-done.
 *
 * No route queue, no placement pass, no hold/fold/10-minute release, no second
 * opinion. A conversation that is NOT busy by the time a message is looked at
 * releases it to the ordinary placement path. Every external effect arrives
 * through `FollowupEngineDeps`, so the scenario harness drives the real logic
 * with fake CLIs, a fake brain and a fake clock.
 * Design: projects/voice-inbox/docs/followups-v2-design.md.
 */

import { appendFileSync, mkdirSync, readdirSync } from 'node:fs';
import { dirname, join } from 'node:path';
import type Database from 'better-sqlite3';
import {
  acquireFollowupLease,
  createFollowup,
  findFollowupAction,
  FOLLOWUP_TERMINAL_STATES,
  getFollowup,
  listConversationFollowups,
  listOpenFollowups,
  publicFollowup,
  recordFollowupAction,
  transitionFollowup,
  type AskChannel,
  type FollowupKind,
  type FollowupRequested,
  type FollowupRow,
  type FollowupState,
  type PublicFollowup,
} from './followups.js';
import {
  getTask,
  listConversationTasks,
  listInputRequests,
  tenantRoleCached,
  transitionTask,
  TERMINAL_TASK_STATES,
  type TaskRow,
} from './ledger.js';
import {
  materializeAskEvidence,
  releaseAskEvidence,
  sweepAskEvidence,
  type AnswerOutcomeLike,
  type AskEvidence,
  type AskEvidenceDeps,
  type AskRole,
  type EvidenceAnswerInputLike,
  type EvidenceAnswerLike,
} from './ask-evidence.js';
import { buildLeanEntryText } from './bridge-writer.js';
import { isStatusChaseText } from './status-chase.js';
import {
  conversationSearchChunks,
  deepSourceLine,
  relevantExcerpts,
  workLogSteps,
  type DeepExcerpts,
  type SearchChunk,
} from './conversation-context.js';
// Member-tenant leak fence WP-6 (2026-11-18, spec §6 WP-6): the routed_to
// derivation below must yield the tenant-partitioned STORE key, so her
// follow-up records land in HER lane store. pa's lane-key helper is imported
// directly (the bridge-writer precedent — a vi src file consuming pa/dist
// values); the role resolution rides vi's own fail-closed `tenantRoleCached`.
import { laneStoreKeyFor } from '../../../pa/dist/src/lib/lane-engine/lane-key.js';

type ThreadStoreModule = typeof import('../../../pa/dist/src/lib/lane-engine/thread-store.js');
type ThreadRecord = import('../../../pa/dist/src/lib/lane-engine/thread-store.js').ThreadRecord;
type PendingItem = import('../../../pa/dist/src/lib/lane-engine/thread-store.js').PendingItem;

/** Mirrors pa `FollowupEvidence` / `FollowupDecision` (model-router/followup-classify.ts). */
export interface FollowupEvidence {
  message: string;
  running?: { request: string; elapsedMinutes?: number; steps?: readonly string[]; history?: string };
  queued?: readonly string[];
  waitingQuestion?: { prompt: string; answerable: boolean };
  /** Mirrors pa FollowupEvidence.widened (turn parts slice C). */
  widened?: boolean;
}
export interface FollowupDecision {
  kind: FollowupKind;
  by: 'brain' | 'fallback';
  rung?: string;
  confidence?: number;
  reason: string;
}
/** Mirrors pa `FollowupAnswerEvidence` / `FollowupAnswer` (model-router/followup-answer.ts). */
export interface FollowupAnswerEvidence {
  question: string;
  running?: { request: string; state: string; elapsedMinutes?: number; steps: readonly string[]; waitingFor?: string };
  history?: string;
  historySource?: string;
  queued?: readonly string[];
  /** Conversation Notes + Ask side thread (2026-11-30): the whole conversation record. */
  conversation?: { history: string; historyShortened?: boolean; notes?: readonly string[]; prior?: ReadonlyArray<{ question: string; answer: string }> };
  /** Tier-3 excerpts from the deep search (the engine computes them). */
  deep?: { text: string };
}
export interface FollowupAnswer {
  ack: boolean;
  summary: string;
  short: string;
  by: string;
  source: string;
  /** true only when the model returned the not-found sentinel. */
  notFound?: boolean;
}
export type DeepSearchResult = DeepExcerpts;

export type FollowupStore = Pick<
  ThreadStoreModule,
  'listThreads' | 'getThread' | 'addPendingItem' | 'removePendingItem' | 'updatePendingItem' | 'updateThread' | 'bumpRunSeq' | 'createThread'
>;

export type FollowupLog = (level: 'info' | 'warn' | 'error', line: string, detail?: Record<string, unknown>) => void;

export interface FollowupEngineDeps {
  db: Database.Database;
  store: FollowupStore;
  /** Signal the dying run's executor (pa laneEngine.signalThreadInterrupt):
   *  a signalled run writes nothing and never retries. */
  signalInterrupt: (resource: string, runSeq: number) => void;
  /** Withdraw a signal that stopped nothing (pa laneEngine.clearThreadInterrupt). */
  clearInterrupt: (resource: string, runSeq: number) => void;
  /** Whether an executor of this record is still alive in this process. */
  isInFlight: (key: string, recId: string) => boolean;
  /** Whether restart adoption is watching this record (its worker outlived a
   *  server restart and runs detached; the adoption watcher continues or
   *  re-dispatches it when that worker exits). Absent = never watched. */
  isWatched?: (key: string, recId: string) => boolean;
  /** Whether this engine continues orphaned records itself. False when the
   *  lane reconciler's orphan re-dispatch (lane-reconcile.ts A3, which carries
   *  follow-up items to the new record) is wired — one owner per orphan.
   *  Absent = true. */
  ownsOrphans?: () => boolean;
  /** Stop the run ONLY when its dispatch id still matches (pa stopWorkerByResource). */
  stopWorker: (resource: string, dispatchId: string) => Promise<number>;
  /** Claim + fire a lane's startable records (pumpPwaThreads). */
  pump: (key: string) => Promise<void>;
  /** Fire already-running records (firePwaRecords) — the redirect refire. */
  fire: (key: string, recs: ThreadRecord[]) => Promise<void>;
  /** Decide what a message is within `budgetMs` (the routing brain's ladder). */
  classify: (ev: FollowupEvidence, budgetMs: number) => Promise<FollowupDecision>;
  /** Write an Ask answer within `budgetMs`. */
  answer: (ev: FollowupAnswerEvidence, budgetMs: number) => Promise<FollowupAnswer>;
  /** The brain's whole decision budget (default 30 s). */
  decideBudgetMs?: number;
  /** The Ask answer writer's budget (default 60 s). */
  answerBudgetMs?: number;
  /** Follow-ups v2 (r8): sessions an Ask names ("what did codex session …
   *  do?"), read best source first and digested. undefined = none named. */
  readNamedSessions?: (text: string) => string | undefined;
  /** The running session's recent history, digested (session-history.ts). */
  readHistory?: (s: { worker: string; session_id?: string; cwd: string; outputLog?: string }) => { digest: string; source: string } | undefined;
  /** Conversation Notes + Ask side thread: the shared record context for a busy-time
   *  Ask, and where its answered Q/A lands in the same side thread. Absent = today's behaviour. */
  askThread?: {
    context: (tenantId: string, conversationId: string) => FollowupAnswerEvidence['conversation'] | undefined;
    record: (input: { tenantId: string; conversationId: string; taskId: string; question: string; answer: string; ack: boolean; answeredBy: string; sourceLine: string }) => void;
  };
  /** Tier-3 deep search: a session's WHOLE readable history (bounded), as digest lines
   *  ("- ran: npm test"), plus a plain label ("Codex session"). undefined = unreadable. */
  readSessionFull?: (s: { worker: string; session_id?: string; cwd: string; outputLog?: string }) => { lines: string[]; label: string } | undefined;
  /** Reading agent for Asks (2026-11-30, slice B): present = a busy-time Ask is
   *  answered by reading a per-ask evidence folder, detached from the tick.
   *  With a reader the routing brain gets the widened criteria (`widened:
   *  true`): ask = anything the existing material answers (a needs_work
   *  answer comes back as After this), redirect = also additions to the
   *  running work's result. Absent = the legacy answerer, no widening. */
  reader?: {
    answer: (input: EvidenceAnswerInputLike) => Promise<EvidenceAnswerLike>;
    evidence: Omit<AskEvidenceDeps, 'db' | 'workdirFor'>;
    budgetMs: number;
  };
  /** Complete an Ask through task_complete.py --glance. true = the task is done. */
  completeGlance: (input: { taskId: string; summary: string; short: string; glanceFor?: string }) => Promise<boolean>;
  /** Answer the worker's pending text question (answerAndResume). */
  answerInput: (tenantId: string, taskId: string, requestId: string, text: string) => Promise<boolean>;
  /** Send a no-longer-busy follow-up down the ordinary placement path. */
  releaseToPlacement: (tenantId: string, taskId: string) => Promise<boolean>;
  repoRoot: string;
  /** The lane workdir (`<paHome>/topic-brains/<key>`). */
  workdirFor: (key: string) => string;
  /** Task attachment root (`files/<task_id>/…`), for item texts. */
  filesDir?: string;
  /** The automatic-redirect undo window. */
  undoMs: number;
  /** How long a redirect waits for a stopped run's executor to exit before it
   *  continues the thread (default 30 s). */
  stopSettleMs?: number;
  sleep?: (ms: number) => Promise<void>;
  /** Where operator corrections are logged (the eval set's labels). */
  correctionsPath?: string;
  now?: () => number;
  log: FollowupLog;
}

export type FollowupActionName = 'undo' | 'redirect_now' | 'remove' | 'make' | 'edit' | 'retry';

export interface FollowupActionRequest {
  actionId: string;
  action: FollowupActionName;
  to?: FollowupKind;
  text?: string;
}

export interface FollowupActionResult {
  ok: boolean;
  status: number;
  error?: string;
  followup?: PublicFollowup;
  /** Set when "Ask the worker instead" minted a new follow-up task. */
  task_id?: string;
}

/** Default budgets (generous: real model calls stall, cold-start and retry).
 *  A lease outlives its budget by a margin, so a slow-but-alive decider or
 *  answer writer is never taken over mid-call. */
export const DEFAULT_DECIDE_BUDGET_MS = 30_000;
export const DEFAULT_ANSWER_BUDGET_MS = 60_000;
/** Beyond the decide budget before a crashed decider's claim expires. */
const DECIDE_LEASE_MARGIN_MS = 30_000;
/** Beyond the answer budget: the completion script (≤ 60 s) and slack. */
const ANSWER_LEASE_MARGIN_MS = 90_000;
/** How long a redirect waits for a run to report its dispatch id before it
 *  settles for "next turn" (the run is starting; a blind kill is never done). */
const REDIRECT_IDENTITY_WAIT_MS = 60_000;
/** How long a redirect waits for a stopped run's executor to exit. */
const DEFAULT_STOP_SETTLE_MS = 30_000;
/** Redirect stop attempts before settling for "next turn". */
const REDIRECT_MAX_STOP_ATTEMPTS = 3;
/** Follow-up item text budget (the thread store accepts 1..4000). */
const ITEM_TEXT_MAX = 3900;
/** Concurrent brain asks per tick. */
const DECIDE_CONCURRENCY = 4;
/** A `running` record with waiting items, no executor in this process and no
 *  activity for this long is an orphan (the server died between a redirect's
 *  stop and its refire): the engine continues it. */
const ORPHAN_REFIRE_MS = 30_000;
/** Tier-3 deep search: sessions read, the least time a second pass is worth, and the busy Ask's progress steps. */
const DEEP_MAX_SESSIONS = 16;
const DEEP_MIN_MS = 10_000;
const ASK_STEPS = 12;

const PWA_LANE_KEY_RE = /^0_\d+$/;

/** States a follow-up's item sits on a lane record in (not yet picked up). */
const ITEM_STATES: ReadonlySet<FollowupState> = new Set<FollowupState>(['queued', 'redirect_waiting', 'redirecting', 'redirected']);

/** Answered while parked (2026-12-01): the states a waiting message can be
 *  taken off the queue from. `redirecting` / `redirected` are left out on
 *  purpose — a stop-and-continue is in flight there. */
const COVERED_FROM: ReadonlySet<FollowupState> = new Set<FollowupState>([
  'new', 'deciding', 'decided', 'queued', 'redirect_waiting', 'answering',
]);

const STATES_OWNING_TASK: ReadonlySet<FollowupState> = new Set<FollowupState>([
  'new', 'deciding', 'decided', 'queued', 'redirect_waiting', 'redirecting', 'redirected', 'answering',
]);
/** Follow-ups not yet acting: their task does not make a conversation busy.
 *  (A queued/redirecting one IS pending work — a later message must line up
 *  behind it, never overtake it as an ordinary turn.) */
const STATES_UNDECIDED: ReadonlySet<FollowupState> = new Set<FollowupState>(['new', 'deciding', 'decided', 'answering']);

// --- pure helpers -------------------------------------------------------------

/** The frame a redirect item carries (turn parts slice C): ONE neutral text
 *  for a change and for an addition. */
export const FOLLOWUP_REDIRECT_FRAME =
  '[From the operator, about the work in progress — apply it now. It may change the work, add to it, or both: ' +
  'where it conflicts with the earlier instruction it wins, and what it adds belongs in this same turn and its one answer. ' +
  'Keep finished work that still applies. If you were stopped mid-step, pick up from where the work actually is. ' +
  'When an added item is finished before the rest of the work, share it as a part of this turn (task_complete.py --part, as the rules describe) and keep going.]';

/** Follow-ups v2: render the items ONE dispatch takes into one turn text —
 *  the change or addition first (framed so the worker knows it changes or adds
 *  to the work in progress and may have stopped it mid-step), then the queued
 *  messages in send order. Wired as the pwa thread store's `composePendingItems`. */
export function composeFollowupItems(items: readonly Pick<PendingItem, 'kind' | 'text'>[]): string {
  const redirects = items.filter((i) => i.kind === 'redirect');
  const queued = items.filter((i) => i.kind === 'queue');
  const parts: string[] = [];
  if (redirects.length > 0) {
    parts.push(`${FOLLOWUP_REDIRECT_FRAME}\nChange or addition:\n${redirects.map((r) => r.text).join('\n\n')}`);
  }
  if (queued.length > 0) {
    const head = redirects.length > 0
      ? '[Also queued for after this work — handle these next, in the order they were sent:]'
      : '[Sent by the operator while you were working — handle these now, in the order they were sent:]';
    parts.push(`${head}\n${queued.map((q, i) => `${i + 1}. ${q.text}`).join('\n\n')}`);
  }
  return parts.join('\n\n');
}

/** The lane a conversation runs on: the root's pwa `routed_to`, else the
 *  newest pwa-routed task's. undefined = not placed yet (or not a pwa lane).
 *
 * WP-6 (member-tenant leak fence): the RETURN value is the thread-store KEY,
 * so with an `isOperatorRoleFor` resolver a member tenant's `routed_to`
 * derives the suffixed store key `0_<n>.t-<tenant>` (pa `laneStoreKeyFor`)
 * and her follow-up records land in HER lane store. `routed_to` itself is
 * never suffixed (the ledger stays untouched). Callers WITHOUT a role
 * resolver keep the legacy unsuffixed derivation byte-identical (the
 * presence-only reads, e.g. routes.ts); the engine always passes one
 * (fail-closed via `tenantRoleCached`). */
export function conversationLaneKey(
  tasks: readonly TaskRow[],
  conversationId: string,
  opts?: { isOperatorRoleFor?: (tenantId: string) => boolean },
): string | undefined {
  const keyOf = (routedTo: string, tenantId: string | null | undefined): string => {
    if (opts?.isOperatorRoleFor === undefined || !tenantId) return routedTo;
    return laneStoreKeyFor(routedTo, tenantId, opts.isOperatorRoleFor(tenantId));
  };
  const root = tasks.find((t) => t.task_id === conversationId);
  if (root?.routed_to && PWA_LANE_KEY_RE.test(root.routed_to)) return keyOf(root.routed_to, root.tenant_id);
  for (let i = tasks.length - 1; i >= 0; i--) {
    const r = tasks[i].routed_to;
    if (r && PWA_LANE_KEY_RE.test(r)) return keyOf(r, tasks[i].tenant_id);
  }
  return undefined;
}

/** Every lane store key a conversation has run on: the primary key first, then
 *  each other pwa-routed task's key, newest task first, de-duplicated. */
export function conversationLaneKeys(
  tasks: readonly TaskRow[],
  conversationId: string,
  opts?: { isOperatorRoleFor?: (tenantId: string) => boolean },
): string[] {
  const keyOf = (routedTo: string, tenantId: string | null | undefined): string => {
    if (opts?.isOperatorRoleFor === undefined || !tenantId) return routedTo;
    return laneStoreKeyFor(routedTo, tenantId, opts.isOperatorRoleFor(tenantId));
  };
  const out: string[] = [];
  const add = (k: string | undefined): void => {
    if (k !== undefined && !out.includes(k)) out.push(k);
  };
  add(conversationLaneKey(tasks, conversationId, opts));
  for (let i = tasks.length - 1; i >= 0; i--) {
    const r = tasks[i].routed_to;
    if (r && PWA_LANE_KEY_RE.test(r)) add(keyOf(r, tasks[i].tenant_id));
  }
  return out;
}

/** Task ids of this conversation's follow-ups in `states`. */
function followupIdsIn(db: Database.Database, tenantId: string, conversationId: string, states: ReadonlySet<FollowupState>): Set<string> {
  return new Set(
    listConversationFollowups(db, tenantId, conversationId)
      .filter((f) => states.has(f.state))
      .map((f) => f.task_id),
  );
}

/** Task ids owned by open follow-ups (excluded from "the work in progress"). */
function followupOwnedIds(db: Database.Database, tenantId: string, conversationId: string): Set<string> {
  return followupIdsIn(db, tenantId, conversationId, STATES_OWNING_TASK);
}

/** The conversation's work in progress: newest running, else awaiting the
 *  operator, else routed/received/transcribing — follow-up-owned tasks and
 *  `excludeTaskId` excluded. */
export function runningWorkTask(tasks: readonly TaskRow[], exclude: ReadonlySet<string>): TaskRow | undefined {
  const candidates = tasks.filter((t) => !exclude.has(t.task_id));
  for (const states of [['running'], ['awaiting_input'], ['routed', 'received', 'transcribing']]) {
    for (let i = candidates.length - 1; i >= 0; i--) {
      if (states.includes(candidates[i].state)) return candidates[i];
    }
  }
  return undefined;
}

/** Busy = some non-follow-up task of the conversation is still live. Used by
 *  POST /tasks (v2 path or not) and by the engine (release when no longer busy). */
export function conversationIsBusy(db: Database.Database, tenantId: string, conversationId: string, excludeTaskId?: string): boolean {
  const tasks = listConversationTasks(db, tenantId, conversationId);
  const exclude = followupIdsIn(db, tenantId, conversationId, STATES_UNDECIDED);
  if (excludeTaskId !== undefined) exclude.add(excludeTaskId);
  return runningWorkTask(tasks, exclude) !== undefined;
}

function progressSteps(db: Database.Database, tenantId: string, taskId: string): { steps: string[]; firstAt?: string } {
  return workLogSteps(db, tenantId, taskId);
}

/** The longest a fallback close may be; past it the answer ends at a sentence. */
export const LEAD_SENTENCE_MAX_CHARS = 600;

/**
 * The fallback close text (2026-12-01, incident vi-a22d5deef5eb): a reader
 * answer the glance close refused used to be retried with `short` — a
 * newline-flattened 199-char cut ending "…" — so a mid-sentence fragment was
 * stored as the operator's answer. A fallback must read as a shorter ANSWER,
 * not a cut copy: the full text when it fits, else the text up to the last
 * sentence end within the cap (newlines preserved, no "…" added). Only when no
 * sentence ends that early does it cut at the last whitespace and say so.
 */
export function leadSentences(fullText: string): string {
  if (fullText.length <= LEAD_SENTENCE_MAX_CHARS) return fullText;
  const ends = [...fullText.matchAll(/[.!?](?=\s|$)/g)]
    .filter((m) => (m.index ?? Number.MAX_SAFE_INTEGER) < LEAD_SENTENCE_MAX_CHARS);
  const last = ends[ends.length - 1];
  if (last?.index !== undefined) return fullText.slice(0, last.index + 1);
  const head = fullText.slice(0, LEAD_SENTENCE_MAX_CHARS);
  const whole = head.replace(/\s+\S*$/, '');
  return `${(whole === '' ? head : whole).trimEnd()}…`;
}

/** Turn parts (2026-11-30, slice A — interim until the reading agent returns
 *  its own outcome in slice B): where an Ask's answer renders. A status check
 *  (the shared chase vocabulary, or any Ask the routing brain chose — its
 *  criteria admit only progress checks today) answered in at most two
 *  sentences on one line is a work-log `line`; anything longer is promoted to
 *  a `part`, never cut. An operator-picked Ask is a part. */
export const ASK_LINE_MAX_CHARS = 300;
export const ASK_LINE_MAX_SENTENCES = 2;
export function askChannel(input: {
  question: string;
  decidedBy: FollowupRow['decided_by'];
  answer: Pick<FollowupAnswer, 'ack' | 'summary' | 'notFound'>;
  /** Slice B: the reading agent's own outcome. When present it decides the
   *  channel (one write path): status that is short and one line is a `line`,
   *  anything longer a `part` (promoted, never cut). */
  outcome?: AnswerOutcomeLike;
}): AskChannel | undefined {
  if (input.outcome !== undefined) {
    if (input.outcome === 'ack') return 'ack';
    if (input.outcome === 'not_found') return 'not_found';
    if (input.outcome === 'needs_work') return undefined;
    if (input.outcome === 'status') {
      const t = input.answer.summary.trim();
      const n = (t.match(/[.!?…](?:\s|$)/g) ?? []).length;
      return t !== '' && t.length <= 280 && !t.includes('\n') && n <= 2 ? 'line' : 'part';
    }
    return 'part';
  }
  if (input.answer.ack) return 'ack';
  if (input.answer.notFound === true) return 'not_found';
  const statusCheck = input.decidedBy === 'brain' || isStatusChaseText(input.question);
  const text = input.answer.summary.trim();
  const sentences = (text.match(/[.!?…](?=\s|$)/g) ?? []).length;
  const short = text !== '' && !text.includes('\n') && text.length <= ASK_LINE_MAX_CHARS && sentences <= ASK_LINE_MAX_SENTENCES;
  return statusCheck && short ? 'line' : 'part';
}

function messageText(task: TaskRow): string {
  return (task.request_text ?? '').trim();
}

/** The "sessions the question names" context for an ask follow-up. A MEMBER
 *  tenant's question never reads named sessions (leak-fence code recheck,
 *  2026-11-23): the reader searches every CLI store on the machine — the
 *  operator's own transcripts — and its digest would ride the answer straight
 *  back to her. Her own running work still reaches the answer through the
 *  lane-history read. A throwing reader reads as none. */
export function followupNamedSessions(
  read: ((text: string) => string | undefined) | undefined,
  text: string,
  role: 'operator' | 'member',
): string | undefined {
  if (role === 'member' || read === undefined) return undefined;
  try {
    return read(text);
  } catch {
    return undefined;
  }
}

// --- the engine ----------------------------------------------------------------------

export interface FollowupEngine {
  /** One repair/advance pass over every open follow-up. Single-flight. */
  tick(): Promise<void>;
  /** An operator tap (idempotent by actionId). */
  act(tenantId: string, taskId: string, req: FollowupActionRequest): Promise<FollowupActionResult>;
  /** Register a new follow-up (POST /tasks). */
  register(input: { tenantId: string; taskId: string; conversationId: string; requested: FollowupRequested }): FollowupRow;
  /** The conversation's running-lane session history, digested (side-thread Ask). */
  sessionHistory(tenantId: string, conversationId: string): Promise<{ digest: string; source: string } | undefined>;
  /** Tier 3: search the conversation's full ledger record and every CLI session of every
   *  lane record it owns (any status, any worker), within the excerpt budget. Never throws. */
  deepSearch(tenantId: string, conversationId: string, question: string, askTaskId?: string): Promise<DeepSearchResult | undefined>;
  /** Slice B: materialize the evidence folder for one Ask (undefined when the reader is absent or on failure). */
  askEvidence(input: { tenantId: string; conversationId: string; question: string; kind: 'busy' | 'notes'; askTaskId?: string }): Promise<{ evidence: AskEvidence; role: AskRole } | undefined>;
  releaseEvidence(dir: string): Promise<void>;
  /** Follow-ups v2, answered-while-parked (2026-12-01): Run at a record's
   *  settle, BEFORE the executor decides whether queued input becomes the next
   *  turn — a follow-up the finished reply answered is taken off the record
   *  first. Never throws. */
  settleRecord(key: string, rec: { id: string; conversationId?: string; pendingItems?: readonly PendingItem[] }): Promise<void>;
  /** Resolves when every detached reader ask has settled. */
  idle(): Promise<void>;
}

export function createFollowupEngine(deps: FollowupEngineDeps): FollowupEngine {
  const now = deps.now ?? Date.now;
  const db = deps.db;
  const decideBudgetMs = deps.decideBudgetMs ?? DEFAULT_DECIDE_BUDGET_MS;
  const answerBudgetMs = deps.answerBudgetMs ?? DEFAULT_ANSWER_BUDGET_MS;
  const widened = deps.reader !== undefined;
  const log = deps.log;
  // WP-6: every conversationLaneKey call below resolves the role fail-closed
  // (tenantRoleCached returns 'member' on any ledger fault) so a member
  // tenant's derivation suffixes and her follow-ups land in HER store.
  const laneKeyOpts = { isOperatorRoleFor: (tenantId: string) => tenantRoleCached(db, tenantId) === 'operator' };
  let inFlight: Promise<void> | null = null;
  let again = false;
  /** Records a redirect is stopping/continuing right now (`key/id`). A second
   *  performRedirect on the same record (the tick meeting an operator tap, or
   *  two corrections) waits for the next tick: run concurrently, its stop would
   *  find nothing and withdraw the first one's interrupt signal while the
   *  stopped run is still exiting — which would let that run retry its old
   *  turn. */
  const redirectsInFlight = new Set<string>();
  const watched = (key: string, recId: string): boolean => {
    try { return deps.isWatched?.(key, recId) === true; } catch { return false; }
  };

  const isoNow = (): string => new Date(now()).toISOString();

  function logCorrection(row: FollowupRow, to: FollowupKind | 'removed', text: string): void {
    if (deps.correctionsPath === undefined || row.decided_by === 'operator') return;
    try {
      mkdirSync(dirname(deps.correctionsPath), { recursive: true });
      appendFileSync(
        deps.correctionsPath,
        `${JSON.stringify({ at: isoNow(), task_id: row.task_id, text: text.slice(0, 1500), decided: row.kind, by: row.decided_by, rung: row.rung, corrected_to: to })}\n`,
        'utf8',
      );
    } catch { /* the eval log never blocks an action */ }
  }

  function attachmentPaths(taskId: string): string[] {
    if (deps.filesDir === undefined) return [];
    try {
      return readdirSync(join(deps.filesDir, taskId), { withFileTypes: true })
        .filter((e) => e.isFile() && !e.name.startsWith('audio.'))
        .map((e) => join(deps.filesDir as string, taskId, e.name).replace(/\\/g, '/'));
    } catch {
      return [];
    }
  }

  /** The delivery-ready text of one follow-up (≤ ITEM_TEXT_MAX). */
  function itemText(task: TaskRow, overrideText?: string): string {
    const raw = (overrideText ?? messageText(task)).trim();
    const device = {
      device_os: task.device_os,
      device_install: task.device_install,
      device_timezone: task.device_timezone,
      device_locale: task.device_locale,
    };
    const hasDevice = Object.values(device).some((v) => v !== null && v !== undefined && v !== '');
    // Leak-fence code recheck (2026-11-23): a member task's follow-up text
    // names "the requester's device", never the operator's (spec §3.2 A1).
    // Fail-closed via tenantRoleCached; operator renders byte-identical.
    const memberTask = tenantRoleCached(db, task.tenant_id) === 'member';
    const build = (req: string): string =>
      buildLeanEntryText({
        taskId: task.task_id,
        requestText: req,
        repoRoot: deps.repoRoot,
        attachments: attachmentPaths(task.task_id),
        ...(hasDevice ? { device } : {}),
        ...(memberTask ? { role: 'member' as const } : {}),
      });
    let text = build(raw);
    if (text.length > ITEM_TEXT_MAX) {
      const over = text.length - ITEM_TEXT_MAX + 80;
      text = build(`${raw.slice(0, Math.max(200, raw.length - over)).trimEnd()} … (message shortened — the full text is in voice task ${task.task_id})`);
      if (text.length > ITEM_TEXT_MAX) text = text.slice(0, ITEM_TEXT_MAX);
    }
    return text;
  }

  /** The conversation's lane records that are its own (by conversation id or
   *  a shared task id), chat records excluded. */
  async function conversationRecords(key: string, conversationId: string, taskIds: ReadonlySet<string>): Promise<ThreadRecord[]> {
    const all = await deps.store.listThreads(key);
    return all.filter((r) => r.lane !== 'chat'
      && (r.conversationId === conversationId || (r.voiceTaskIds ?? []).some((id) => taskIds.has(id))));
  }

  /** The record a follow-up joins: running, else queued, else the newest
   *  finished one (its session is resumed); cancelled records never. */
  async function homeRecord(key: string, conversationId: string, taskIds: ReadonlySet<string>): Promise<ThreadRecord | undefined> {
    const recs = (await conversationRecords(key, conversationId, taskIds)).filter((r) => r.status !== 'cancelled');
    const newest = (status: ThreadRecord['status'][]) =>
      recs.filter((r) => status.includes(r.status)).sort((a, b) => b.n - a.n)[0];
    return newest(['running']) ?? newest(['queued']) ?? newest(['done', 'failed']);
  }

  /** A done/failed record holding work is parked `queued` and pumped; a
   *  queued one is pumped; a running one delivers at its turn boundary. */
  async function ensureDelivery(key: string, recId: string): Promise<void> {
    const rec = await deps.store.getThread(key, recId);
    if (rec === undefined) return;
    if (rec.status === 'done' || rec.status === 'failed') {
      await deps.store.updateThread(key, recId, { status: 'queued', attempts: 0 });
      await deps.pump(key).catch((err: unknown) => log('warn', `follow-up pump failed: ${(err as Error).message}`, { key }));
    } else if (rec.status === 'queued') {
      await deps.pump(key).catch((err: unknown) => log('warn', `follow-up pump failed: ${(err as Error).message}`, { key }));
    }
  }

  /** Put the follow-up's item on the conversation's home record (idempotent
   *  by the task id); mint a record when the conversation has none left. */
  async function placeItem(row: FollowupRow, task: TaskRow, kind: 'queue' | 'redirect'): Promise<{ key: string; recId: string } | undefined> {
    const tasks = listConversationTasks(db, row.tenant_id, row.conversation_id);
    const key = row.target_key ?? conversationLaneKey(tasks, row.conversation_id, laneKeyOpts);
    if (key === undefined) return undefined;
    const ids = new Set(tasks.map((t) => t.task_id));
    // Already on a live record? (a repeat after a crash, or the kind changed
    // since it was placed — an untaken item takes the kind asked for now)
    for (const r of await conversationRecords(key, row.conversation_id, ids)) {
      const existing = r.status !== 'cancelled' ? (r.pendingItems ?? []).find((i) => i.id === task.task_id) : undefined;
      if (existing === undefined) continue;
      if (existing.kind !== kind && existing.takenRunSeq === undefined) {
        await deps.store.updatePendingItem(key, r.id, task.task_id, { kind }).catch(() => 'absent');
      }
      return { key, recId: r.id };
    }
    const home = await homeRecord(key, row.conversation_id, ids);
    const text = itemText(task);
    if (home !== undefined) {
      const added = await deps.store.addPendingItem(key, home.id, { id: task.task_id, kind, text, taskIds: [task.task_id], at: task.created_at, seq: row.seq });
      if (added.ok) return { key, recId: home.id };
      log('warn', `follow-up item refused by ${key}/${home.id}: ${added.reason}; starting a record`, { task_id: task.task_id });
    }
    const created = await deps.store.createThread(key, {
      title: messageText(task).replace(/\s+/g, ' ').slice(0, 60) || 'Follow-up',
      goal: text,
      workdir: deps.workdirFor(key),
      voiceTaskIds: [task.task_id],
      conversationId: row.conversation_id,
      startQueued: true,
      pwa: { queuedTs: task.created_at },
    });
    if (!created.ok) {
      log('warn', `follow-up record refused for ${key}: ${created.reason}`, { task_id: task.task_id });
      return undefined;
    }
    return { key, recId: created.thread.id };
  }

  /** Where the follow-up's item is now: [record holding it, the item]. */
  async function locateItem(row: FollowupRow): Promise<{ rec: ThreadRecord; item?: PendingItem } | undefined> {
    if (row.target_key === null) return undefined;
    const tasks = listConversationTasks(db, row.tenant_id, row.conversation_id);
    const ids = new Set(tasks.map((t) => t.task_id));
    const recs = await conversationRecords(row.target_key, row.conversation_id, ids);
    for (const r of recs) {
      const item = (r.pendingItems ?? []).find((i) => i.id === row.task_id);
      if (item !== undefined) return { rec: r, item };
    }
    const byGoal = recs.find((r) => r.id === row.target_record);
    return byGoal !== undefined ? { rec: byGoal } : undefined;
  }

  // --- evidence ----------------------------------------------------------------------

  /** The lane session's recent history, digested (shared by `gather` and the side-thread Ask). */
  async function laneSessionHistory(
    tenantId: string,
    conversationId: string,
    tasks: readonly TaskRow[],
    targetKey?: string | null,
  ): Promise<{ digest: string; source: string } | undefined> {
    let history: { digest: string; source: string } | undefined;
    const key = targetKey ?? conversationLaneKey(tasks, conversationId, laneKeyOpts);
    if (deps.readHistory !== undefined && key !== undefined) {
      try {
        const home = await homeRecord(key, conversationId, new Set(tasks.map((t) => t.task_id)));
        // The session of the CLI running NOW: right after a switch its lineage
        // entry may not be captured yet, and the newest entry would then be
        // another CLI's older session — read only the current run's output
        // log in that moment rather than describe the wrong session.
        const runningWorker = home?.status === 'running' && home.runState?.runSeq === home.runSeq ? home.runState?.worker : undefined;
        const lineage = home?.lineage ?? [];
        const entry = runningWorker !== undefined
          ? lineage.find((e) => e.worker === runningWorker)
            ?? (home?.session?.worker === runningWorker ? { worker: runningWorker, session_id: home.session.session_id } : undefined)
          : lineage[0] ?? (home?.session ? { worker: home.session.worker, session_id: home.session.session_id } : undefined);
        if (home !== undefined && (entry !== undefined || home.outputLog !== undefined)) {
          history = deps.readHistory({
            worker: entry?.worker ?? runningWorker ?? home.runState?.worker ?? 'unknown',
            ...(entry?.session_id ? { session_id: entry.session_id } : {}),
            cwd: home.workdir,
            ...(home.outputLog ? { outputLog: home.outputLog } : {}),
          });
        }
      } catch {
        history = undefined;
      }
    }
    return history;
  }

  async function gather(row: FollowupRow, task: TaskRow): Promise<{
    running?: TaskRow;
    steps: string[];
    elapsedMinutes?: number;
    queued: string[];
    waiting?: { prompt: string; answerable: boolean; taskId: string; requestId: string };
    history?: { digest: string; source: string };
  }> {
    const tasks = listConversationTasks(db, row.tenant_id, row.conversation_id);
    const owned = followupOwnedIds(db, row.tenant_id, row.conversation_id);
    owned.add(task.task_id);
    const running = runningWorkTask(tasks, owned);
    let steps: string[] = [];
    let elapsedMinutes: number | undefined;
    if (running !== undefined) {
      const p = progressSteps(db, row.tenant_id, running.task_id);
      steps = p.steps;
      const start = Date.parse(p.firstAt ?? running.created_at);
      if (Number.isFinite(start)) elapsedMinutes = Math.max(0, Math.round((now() - start) / 60000));
    }
    const queued = listConversationFollowups(db, row.tenant_id, row.conversation_id)
      .filter((f) => f.task_id !== row.task_id && (f.state === 'queued' || f.state === 'redirect_waiting'))
      .map((f) => messageText(getTask(db, row.tenant_id, f.task_id) ?? task))
      .filter((t) => t !== '');
    let waiting: { prompt: string; answerable: boolean; taskId: string; requestId: string } | undefined;
    for (const t of tasks) {
      if (t.state !== 'awaiting_input') continue;
      const pending = listInputRequests(db, row.tenant_id, t.task_id).find((r) => r.status === 'pending');
      if (pending) waiting = { prompt: pending.prompt, answerable: pending.kind === 'text', taskId: t.task_id, requestId: pending.request_id };
    }
    const history = await laneSessionHistory(row.tenant_id, row.conversation_id, tasks, row.target_key);
    return {
      ...(running !== undefined ? { running } : {}),
      steps,
      ...(elapsedMinutes !== undefined ? { elapsedMinutes } : {}),
      queued,
      ...(waiting !== undefined ? { waiting } : {}),
      ...(history !== undefined ? { history } : {}),
    };
  }

  // --- decide ----------------------------------------------------------------------------

  /** new/deciding → decided (or released / removed / failed). */
  async function decide(row: FollowupRow): Promise<void> {
    const answeredIn = answeredWhileParked(row.task_id);
    if (answeredIn !== undefined) return retireCovered(row, answeredIn);
    const task = getTask(db, row.tenant_id, row.task_id);
    if (task === undefined) {
      transitionFollowup(db, row.tenant_id, row.task_id, ['new', 'deciding'], { state: 'failed', last_error: 'task missing' });
      return;
    }
    if (task.state === 'transcribing') return; // decided once the words exist
    if (task.state === 'transcribe_failed') {
      transitionFollowup(db, row.tenant_id, row.task_id, ['new', 'deciding'], { state: 'failed', last_error: "couldn't hear that" });
      return;
    }
    if (TERMINAL_TASK_STATES.has(task.state)) {
      transitionFollowup(db, row.tenant_id, row.task_id, ['new', 'deciding'], { state: 'removed' });
      return;
    }
    const tasks = listConversationTasks(db, row.tenant_id, row.conversation_id);
    const key = conversationLaneKey(tasks, row.conversation_id, laneKeyOpts);
    // Still busy? A message whose work finished meanwhile is an ordinary next turn.
    if (!conversationIsBusy(db, row.tenant_id, row.conversation_id, row.task_id)) {
      const released = transitionFollowup(db, row.tenant_id, row.task_id, ['new', 'deciding'], { state: 'released', lease_until: null });
      if (released !== undefined) {
        const ok = await deps.releaseToPlacement(row.tenant_id, row.task_id).catch(() => false);
        log('info', `follow-up released to placement (the conversation is no longer busy)`, { task_id: row.task_id, ok });
      }
      return;
    }
    if (key === undefined) {
      // Placed, but not on a pwa lane (a multi-channel install routed it to
      // another channel's topic): v2 does not own it — ordinary placement.
      if (tasks.some((t) => t.routed_to !== null && t.routed_to !== '' && !PWA_LANE_KEY_RE.test(t.routed_to))) {
        const released = transitionFollowup(db, row.tenant_id, row.task_id, ['new', 'deciding'], { state: 'released', lease_until: null });
        if (released !== undefined) await deps.releaseToPlacement(row.tenant_id, row.task_id).catch(() => false);
      }
      return; // otherwise not placed yet — decide once it is
    }
    if (row.requested !== 'auto') {
      transitionFollowup(db, row.tenant_id, row.task_id, ['new', 'deciding'], {
        state: 'decided', kind: row.requested, decided_by: 'operator', reason: null, target_key: key, lease_until: null,
      });
      return;
    }
    const leased = acquireFollowupLease(db, row.tenant_id, row.task_id, ['new'], 'deciding', decideBudgetMs + DECIDE_LEASE_MARGIN_MS, now());
    if (leased === undefined) return;
    const ev = await gather(leased, task);
    const evidence: FollowupEvidence = {
      message: messageText(task),
      ...(ev.running !== undefined
        ? {
            running: {
              request: messageText(ev.running),
              ...(ev.elapsedMinutes !== undefined ? { elapsedMinutes: ev.elapsedMinutes } : {}),
              steps: ev.steps,
              ...(ev.history ? { history: ev.history.digest } : {}),
            },
          }
        : {}),
      queued: ev.queued,
      ...(ev.waiting ? { waitingQuestion: { prompt: ev.waiting.prompt, answerable: ev.waiting.answerable } } : {}),
      ...(widened ? { widened: true } : {}),
    };
    let decision: FollowupDecision;
    try {
      decision = await deps.classify(evidence, decideBudgetMs);
    } catch (err) {
      log('warn', `follow-up classify threw; After this: ${(err as Error).message}`, { task_id: row.task_id });
      decision = { kind: 'queue', by: 'fallback', reason: 'assistant unavailable' };
    }
    // An 'answer' needs a pending free-text question to answer.
    if (decision.kind === 'answer' && !ev.waiting?.answerable) decision = { ...decision, kind: 'queue' };
    const decided = transitionFollowup(db, row.tenant_id, row.task_id, ['deciding'], {
      state: 'decided',
      // The deciding lease counted as an attempt; acting starts its own count
      // (an Ask's answer gets its full three tries).
      attempts: 0,
      kind: decision.kind,
      decided_by: decision.by,
      rung: decision.rung ?? null,
      confidence: decision.confidence ?? null,
      reason: decision.reason,
      target_key: key,
      lease_until: null,
    });
    log('info', `follow-up decided: ${decision.kind} (${decision.by}${decision.rung ? `/${decision.rung}` : ''})`, {
      task_id: row.task_id,
      conversation_id: row.conversation_id,
      kind: decision.kind,
      by: decision.by,
      applied: decided !== undefined,
    });
  }

  // --- act ---------------------------------------------------------------------------------

  async function applyDecided(row: FollowupRow): Promise<void> {
    const task = getTask(db, row.tenant_id, row.task_id);
    if (task === undefined) return;
    if (TERMINAL_TASK_STATES.has(task.state)) {
      transitionFollowup(db, row.tenant_id, row.task_id, ['decided'], { state: 'removed' });
      return;
    }
    if (row.kind === 'ask') return answerAsk(row, task);
    if (row.kind === 'answer') return answerPending(row, task);
    const kind: 'queue' | 'redirect' = row.kind === 'redirect' ? 'redirect' : 'queue';
    const placed = await placeItem(row, task, kind);
    if (placed === undefined) return; // retried next tick
    // Every write below requires the row as read here (its version): an
    // operator tap that re-decided it meanwhile (Ask instead, Remove) wins,
    // and the item placed for the old decision is taken back off.
    const lost = async (): Promise<void> => {
      const cur = getFollowup(db, row.tenant_id, row.task_id);
      const stillItem = cur !== undefined && (ITEM_STATES.has(cur.state) || (cur.state === 'decided' && (cur.kind === 'queue' || cur.kind === 'redirect')));
      if (!stillItem) await deps.store.removePendingItem(placed.key, placed.recId, row.task_id).catch(() => 'absent');
    };
    if (kind === 'queue') {
      const moved = transitionFollowup(db, row.tenant_id, row.task_id, ['decided'], {
        state: 'queued', target_key: placed.key, target_record: placed.recId,
      }, row.version);
      if (moved !== undefined) await ensureDelivery(placed.key, placed.recId);
      else await lost();
      return;
    }
    const rec = await deps.store.getThread(placed.key, placed.recId);
    const from = rec?.lineage?.[0]?.worker ?? rec?.session?.worker ?? null;
    if (row.decided_by === 'operator') {
      const moved = transitionFollowup(db, row.tenant_id, row.task_id, ['decided'], {
        state: 'redirecting', target_key: placed.key, target_record: placed.recId,
        continued_on: from !== null ? JSON.stringify({ from }) : null,
      }, row.version);
      if (moved !== undefined) await performRedirect(moved);
      else await lost();
      return;
    }
    const waiting = transitionFollowup(db, row.tenant_id, row.task_id, ['decided'], {
      state: 'redirect_waiting', target_key: placed.key, target_record: placed.recId,
      undo_until: new Date(now() + deps.undoMs).toISOString(),
      continued_on: from !== null ? JSON.stringify({ from }) : null,
    }, row.version);
    if (waiting === undefined) await lost();
  }

  /** Stop the run (dispatch-id-proven) so its record continues with the
   *  correction; a run that already ended just takes it as its next turn. */
  async function performRedirect(row: FollowupRow): Promise<void> {
    const guardKey = `${row.target_key ?? ''}/${row.target_record ?? ''}`;
    if (redirectsInFlight.has(guardKey)) return; // the next tick sees its outcome
    redirectsInFlight.add(guardKey);
    try {
      await performRedirectInner(row);
    } finally {
      redirectsInFlight.delete(guardKey);
    }
  }

  async function performRedirectInner(row: FollowupRow): Promise<void> {
    const where = await locateItem(row);
    if (where === undefined || where.rec.status === 'cancelled') {
      const task = getTask(db, row.tenant_id, row.task_id);
      if (task !== undefined) await placeItem({ ...row, target_record: null }, task, 'redirect');
      return; // next tick stops the (new) home record's run
    }
    const { rec, item } = where;
    const key = row.target_key as string;
    if (item === undefined || item.takenRunSeq !== undefined) {
      // Already with a worker: the run ended and drained it, a refire took it,
      // or the record was minted with this message as its goal — the record
      // IS the correction, so nothing is stopped (a minted one still queued
      // is started; a finished record is never re-run for a delivered item).
      if (rec.status === 'queued') await deps.pump(key).catch((err: unknown) => log('warn', `follow-up pump failed: ${(err as Error).message}`, { key }));
      transitionFollowup(db, row.tenant_id, row.task_id, ['redirecting'], { state: 'redirected', target_record: rec.id });
      return;
    }
    if (rec.status !== 'running') {
      await ensureDelivery(key, rec.id);
      transitionFollowup(db, row.tenant_id, row.task_id, ['redirecting'], { state: 'redirected', target_record: rec.id });
      return;
    }
    const dispatchId = rec.runState?.runSeq === rec.runSeq ? rec.runState?.dispatchId : undefined;
    const waitedMs = now() - Date.parse(row.updated_at);
    if (dispatchId === undefined || dispatchId === '') {
      // The run has not reported its identity yet (still starting): never a
      // blind kill. Wait a little; past that, the correction is the next turn.
      if (waitedMs > REDIRECT_IDENTITY_WAIT_MS) {
        transitionFollowup(db, row.tenant_id, row.task_id, ['redirecting'], {
          state: 'redirected', target_record: rec.id, last_error: 'the run never reported its identity — applied as the next step',
        });
      }
      return;
    }
    const resource = `pwa-${key}-th${rec.n}`;
    // Signal BEFORE the stop: the dying run must neither fail over to the next
    // CLI with the old prompt nor retry it — it writes nothing at all.
    try {
      deps.signalInterrupt(resource, rec.runSeq);
    } catch { /* advisory */ }
    let killed = 0;
    try {
      killed = await deps.stopWorker(resource, dispatchId);
    } catch (err) {
      log('warn', `redirect stop threw: ${(err as Error).message}`, { resource, task_id: row.task_id });
    }
    if (killed > 0 && watched(key, rec.id) && !deps.isInFlight(key, rec.id)) {
      // A worker that outlived a server restart (no executor here): the
      // adoption watcher sees it exit and re-dispatches the record — carrying
      // its follow-up items, the correction first. Continuing it here as well
      // would run the thread twice.
      // No executor of this record runs here to read the signal; drop it.
      try {
        deps.clearInterrupt(resource, rec.runSeq);
      } catch { /* advisory */ }
      transitionFollowup(db, row.tenant_id, row.task_id, ['redirecting'], {
        state: 'redirected', target_record: rec.id, target_run_seq: rec.runSeq, target_dispatch: dispatchId,
      });
      log('info', `redirect: stopped ${resource} (a run adopted after a restart) — the restart watcher continues it with the correction`, { task_id: row.task_id, resource });
      return;
    }
    if (killed === 0) {
      // Nothing stopped (the run already ended, or its identity no longer
      // matches). A stopped-nothing kill does NOT imply the run's executor has
      // settled — its cascade can still be classifying or holding (WP1 verify,
      // 2026-11-24: an immediate withdraw here un-cancelled a still-returning
      // run and let it fail over on the old prompt). Wait (bounded) for the
      // executor to exit before withdrawing; past the budget, LEAVE the token
      // — the owning dispatch clears it at its own lifecycle end.
      const sleep = deps.sleep ?? ((ms: number) => new Promise<void>((r) => setTimeout(r, ms)));
      const until = now() + (deps.stopSettleMs ?? DEFAULT_STOP_SETTLE_MS);
      while (deps.isInFlight(key, rec.id) && now() < until) await sleep(50);
      if (!deps.isInFlight(key, rec.id)) {
        try {
          deps.clearInterrupt(resource, rec.runSeq);
        } catch { /* advisory */ }
      }
    } else {
      // Let the stopped run's executor exit before the thread continues.
      const sleep = deps.sleep ?? ((ms: number) => new Promise<void>((r) => setTimeout(r, ms)));
      const until = now() + (deps.stopSettleMs ?? DEFAULT_STOP_SETTLE_MS);
      while (deps.isInFlight(key, rec.id) && now() < until) await sleep(50);
    }
    const fresh = await deps.store.getThread(key, rec.id);
    const executorGone = !deps.isInFlight(key, rec.id);
    if (killed > 0 || executorGone) {
      if (fresh !== undefined && fresh.status === 'running' && fresh.runSeq === rec.runSeq) {
        // Continue the SAME record: a new run number (the old run, if it ever
        // reports, is stale) and a refire — its start take delivers the
        // correction first, then anything queued behind it.
        await deps.store.bumpRunSeq(key, rec.id);
        const refire = await deps.store.getThread(key, rec.id);
        if (refire !== undefined && refire.status === 'running') {
          await deps.fire(key, [refire]).catch((err: unknown) => log('warn', `redirect refire failed: ${(err as Error).message}`, { key, id: rec.id }));
        }
      } else if (fresh !== undefined) {
        await ensureDelivery(key, rec.id);
      }
      transitionFollowup(db, row.tenant_id, row.task_id, ['redirecting'], {
        state: 'redirected', target_record: rec.id, target_run_seq: rec.runSeq, target_dispatch: dispatchId,
      });
      log('info', killed > 0
        ? `redirect: stopped ${resource} and continued it with the correction`
        : `redirect: ${resource} had already ended — the correction is its next turn`, { task_id: row.task_id, resource, dispatch: dispatchId });
      return;
    }
    // The stop found nothing while an executor is still alive: retry next
    // tick; after a few tries the correction waits for the turn boundary.
    const bumped = transitionFollowup(db, row.tenant_id, row.task_id, ['redirecting'], { attempts: row.attempts + 1 });
    if (bumped !== undefined && bumped.attempts >= REDIRECT_MAX_STOP_ATTEMPTS) {
      transitionFollowup(db, row.tenant_id, row.task_id, ['redirecting'], {
        state: 'redirected', target_record: rec.id, last_error: 'the run could not be stopped — applied as the next step',
      });
    }
  }

  /** Tier 3: the first pass found nothing — search the whole conversation and ask once more. */
  async function deepen(ev1: FollowupAnswerEvidence, first: FollowupAnswer, t0: number, row: FollowupRow): Promise<FollowupAnswer> {
    try {
      const deep = await deepSearch(row.tenant_id, row.conversation_id, ev1.question, row.task_id);
      if (deep === undefined) return first;
      const remaining = answerBudgetMs - (now() - t0);
      if (remaining < DEEP_MIN_MS) return first;
      
      const second = await deps.answer({ ...ev1, deep: { text: deep.text } }, remaining);
      if (second.ack || second.notFound === true || second.by === 'template' || second.summary.trim() === '') return first;
      return { ...second, source: deepSourceLine(deep.topKind) };
    } catch (err) {
      log('warn', `ask deep search failed: ${(err as Error).message}`, { task_id: row.task_id });
      return first;
    }
  }

  // --- reading agent (slice B) -------------------------------------------------------------

  /** Detached reader asks of this process, by ask task id. */
  const readerAsks = new Map<string, Promise<void>>();

  async function conversationSessionReads(
    tenantId: string,
    conversationId: string,
    maxSessions: number,
  ): Promise<Array<{ label: string; lines: string[] }>> {
    const out: Array<{ label: string; lines: string[] }> = [];
    if (deps.readSessionFull === undefined) return out;
    const tasks = listConversationTasks(db, tenantId, conversationId);
    const ids = new Set(tasks.map((t) => t.task_id));
    const seen = new Set<string>();
    let count = 0;
    for (const key of conversationLaneKeys(tasks, conversationId, laneKeyOpts)) {
      let recs: ThreadRecord[];
      try {
        recs = (await conversationRecords(key, conversationId, ids)).sort((a, b) => b.n - a.n);
      } catch {
        continue;
      }
      for (const rec of recs) {
        const cands: Array<{ worker: string; session_id?: string; outputLog?: string; started?: string }> = [];
        for (const e of rec.lineage ?? []) cands.push({ worker: e.worker, session_id: e.session_id, ...(e.output_log ? { outputLog: e.output_log } : {}), started: e.started_at });
        if (rec.session && !cands.some((c) => c.session_id === rec.session!.session_id)) {
          cands.push({ worker: rec.session.worker, session_id: rec.session.session_id, started: rec.session.started_at });
        }
        if (cands.length === 0 && rec.outputLog) cands.push({ worker: rec.runState?.worker ?? rec.worker ?? 'unknown', outputLog: rec.outputLog });
        for (const c of cands) {
          if (count >= maxSessions) break;
          const dedupe = c.session_id ?? c.outputLog;
          if (dedupe !== undefined) {
            if (seen.has(dedupe)) continue;
            seen.add(dedupe);
          }
          count += 1;
          try {
            const read = deps.readSessionFull({
              worker: c.worker,
              ...(c.session_id ? { session_id: c.session_id } : {}),
              cwd: rec.workdir,
              ...(c.outputLog ? { outputLog: c.outputLog } : {}),
            });
            if (read === undefined) continue;
            const label = `${read.label} (work "${rec.title.slice(0, 60)}"${c.started ? `, started ${c.started.slice(0, 10)}` : ''})`;
            out.push({ label, lines: read.lines });
          } catch {
            /* an unreadable session is skipped */
          }
        }
      }
    }
    return out;
  }

  async function askEvidence(input: {
    tenantId: string; conversationId: string; question: string; kind: 'busy' | 'notes'; askTaskId?: string;
  }): Promise<{ evidence: AskEvidence; role: AskRole } | undefined> {
    const reader = deps.reader;
    if (reader === undefined) return undefined;
    try {
      const role: AskRole = tenantRoleCached(db, input.tenantId) === 'operator' ? 'operator' : 'member';
      const tasks = listConversationTasks(db, input.tenantId, input.conversationId);
      const owned = followupOwnedIds(db, input.tenantId, input.conversationId);
      if (input.askTaskId !== undefined) owned.add(input.askTaskId);
      const running = runningWorkTask(tasks, owned);
      const laneKeys = conversationLaneKeys(tasks, input.conversationId, laneKeyOpts);
      const sessions = await conversationSessionReads(input.tenantId, input.conversationId, reader.evidence.limits?.maxSessions ?? 200);
      const named = followupNamedSessions(deps.readNamedSessions, input.question, role);
      const evidence = await materializeAskEvidence(
        { ...reader.evidence, db, workdirFor: deps.workdirFor },
        {
          kind: input.kind, tenantId: input.tenantId, conversationId: input.conversationId, role, question: input.question,
          ...(input.askTaskId !== undefined ? { askTaskId: input.askTaskId } : {}),
          ...(running !== undefined ? { runningTaskId: running.task_id } : {}),
          laneKeys, sessions,
          ...(named !== undefined ? { namedSessions: named } : {}),
        },
      );
      return evidence === undefined ? undefined : { evidence, role };
    } catch (err) {
      log('warn', `ask evidence failed: ${(err as Error).message}`);
      return undefined;
    }
  }

  async function releaseEvidence(dir: string): Promise<void> {
    await releaseAskEvidence(dir);
  }

  async function idle(): Promise<void> {
    while (readerAsks.size > 0) await Promise.allSettled([...readerAsks.values()]);
  }

  /** Turn parts slice C guard: a widened, brain-routed Ask whose reader fell
   *  back to the legacy answerer (which has no needs_work) re-queues as After
   *  this when that answerer cannot answer it. */
  function widenedFallback(leased: FollowupRow): boolean {
    return widened && leased.decided_by === 'brain';
  }

  async function runReaderAsk(leased: FollowupRow, task: TaskRow): Promise<void> {
    const reader = deps.reader!;
    const t0 = now();
    const question = messageText(task);
    const ev = await gather(leased, task);
    const got = await askEvidence({ tenantId: leased.tenant_id, conversationId: leased.conversation_id, question, kind: 'busy', askTaskId: leased.task_id });
    if (got === undefined) return answerAskLegacy(leased, task, widenedFallback(leased));
    const running = ev.running;
    let out: EvidenceAnswerLike;
    try {
      const live: EvidenceAnswerInputLike['live'] = {
        now: isoNow(),
        ...(running !== undefined ? { request: messageText(running), state: running.state } : {}),
        ...(ev.elapsedMinutes !== undefined ? { elapsedMinutes: ev.elapsedMinutes } : {}),
        recentSteps: ev.steps.slice(-5),
        totalSteps: got.evidence.stepCount,
        ...(ev.waiting ? { waitingFor: ev.waiting.prompt } : {}),
        queued: ev.queued,
      };
      out = await reader.answer({
        question, live, evidenceDir: got.evidence.dir, readRoots: got.evidence.readRoots, role: got.role,
        budgetMs: Math.max(1, reader.budgetMs - (now() - t0)), purpose: 'followup-answer',
      });
    } catch (err) {
      log('warn', `reader answer threw: ${(err as Error).message}`, { task_id: leased.task_id });
      await releaseAskEvidence(got.evidence.dir);
      return answerAskLegacy(leased, task, widenedFallback(leased));
    } finally {
      await releaseAskEvidence(got.evidence.dir);
    }
    if (out.outcome === 'needs_work') {
      const moved = transitionFollowup(db, leased.tenant_id, leased.task_id, ['answering'], {
        state: 'decided', kind: 'queue', decided_by: 'brain', reason: 'needs work', lease_until: null,
      });
      if (moved !== undefined) await applyDecided(moved);
      return;
    }
    const isAck = out.outcome === 'ack';
    const summary = isAck ? 'Acknowledged.' : out.text;
    const short = isAck ? 'Acknowledged.' : out.short;
    const glanceFor = running?.task_id;
    let done = await deps.completeGlance({ taskId: leased.task_id, summary, short, ...(glanceFor ? { glanceFor } : {}) }).catch(() => false);
    // The fallback is the answer's lead SENTENCES, never `short`'s cut copy
    // (2026-12-01, vi-a22d5deef5eb: a refused full close stored a 199-char
    // fragment ending "expired at…" as the operator's answer).
    if (!done && !isAck) done = await deps.completeGlance({ taskId: leased.task_id, summary: leadSentences(summary), short, ...(glanceFor ? { glanceFor } : {}) }).catch(() => false);
    const fresh = getTask(db, leased.tenant_id, leased.task_id);
    if (done || fresh?.state === 'done') {
      const channel = askChannel({
        question, decidedBy: leased.decided_by,
        answer: { ack: isAck, summary, notFound: out.outcome === 'not_found' },
        outcome: out.outcome,
      });
      transitionFollowup(db, leased.tenant_id, leased.task_id, ['answering'], {
        state: 'answered',
        lease_until: null,
        target_task: glanceFor ?? null,
        answer_json: JSON.stringify({
          ack: isAck, source: out.sourceLine, by: out.by, outcome: out.outcome,
          ...(channel !== undefined ? { channel } : {}),
          sources: out.sources,
          ...(out.model !== undefined ? { model: out.model } : {}),
        }),
      });
      if (deps.askThread !== undefined) {
        try {
          deps.askThread.record({
            tenantId: leased.tenant_id, conversationId: leased.conversation_id, taskId: leased.task_id,
            question, answer: summary, ack: isAck, answeredBy: out.by, sourceLine: out.sourceLine,
          });
        } catch { /* the side thread is best-effort */ }
      }
      return;
    }
    if (leased.attempts >= 3) {
      transitionFollowup(db, leased.tenant_id, leased.task_id, ['answering'], { state: 'failed', lease_until: null, last_error: 'the answer could not be delivered' });
    }
  }

  async function answerAsk(row: FollowupRow, task: TaskRow): Promise<void> {
    const reader = deps.reader;
    if (reader !== undefined && readerAsks.has(row.task_id)) return;
    const leased = acquireFollowupLease(db, row.tenant_id, row.task_id, ['decided'], 'answering', (reader?.budgetMs ?? answerBudgetMs) + ANSWER_LEASE_MARGIN_MS, now());
    if (leased === undefined) return;
    if (reader === undefined) return answerAskLegacy(leased, task);
    // A reader ask runs detached: a five-minute read never stalls the tick.
    const p: Promise<void> = runReaderAsk(leased, task)
      .catch((err: unknown) => log('warn', `reader ask failed: ${(err as Error).message}`, { task_id: row.task_id }))
      .finally(() => {
        readerAsks.delete(row.task_id);
      });
    readerAsks.set(row.task_id, p);
  }

  /** Today's Ask answerer, on a lease the caller already holds. */
  async function answerAskLegacy(leased: FollowupRow, task: TaskRow, requeueUnanswered = false): Promise<void> {
    const row = leased;
    const ev = await gather(leased, task);
    const t0 = now();
    const running = ev.running;
    let conversation: FollowupAnswerEvidence['conversation'] | undefined;
    if (deps.askThread !== undefined) {
      try {
        conversation = deps.askThread.context(row.tenant_id, row.conversation_id);
      } catch {
        conversation = undefined;
      }
    }
    const ev1: FollowupAnswerEvidence = {
      question: messageText(task),
      ...(conversation !== undefined ? { conversation } : {}),
      ...(running !== undefined
        ? {
            running: {
              request: messageText(running),
              state: running.state,
              ...(ev.elapsedMinutes !== undefined ? { elapsedMinutes: ev.elapsedMinutes } : {}),
              steps: workLogSteps(db, row.tenant_id, running.task_id, { maxSteps: ASK_STEPS }).steps,
              ...(ev.waiting ? { waitingFor: ev.waiting.prompt } : {}),
            },
          }
        : {}),
      ...(() => {
        const named = followupNamedSessions(deps.readNamedSessions, messageText(task), tenantRoleCached(db, row.tenant_id));
        const parts = [ev.history?.digest, named !== undefined ? `Sessions the question names:\n${named}` : undefined].filter((x): x is string => !!x);
        return parts.length > 0
          ? { history: parts.join('\n'), historySource: ev.history?.source ?? 'the session you named' }
          : {};
      })(),
      queued: ev.queued,
    };
    let answer = await deps.answer(ev1, Math.floor(answerBudgetMs / 2)).catch((err: unknown): FollowupAnswer => {
      log('warn', `ask answer threw: ${(err as Error).message}`, { task_id: row.task_id });
      return { ack: false, summary: "I couldn't read the work's progress just now.", short: "I couldn't read the work's progress just now.", by: 'template', source: 'From the progress log' };
    });
    if (answer.notFound === true && !answer.ack) answer = await deepen(ev1, answer, t0, row);
    if (requeueUnanswered && answer.notFound === true && !answer.ack) {
      const moved = transitionFollowup(db, row.tenant_id, row.task_id, ['answering'], {
        state: 'decided', kind: 'queue', decided_by: 'brain', reason: 'needs work', lease_until: null,
      });
      if (moved !== undefined) await applyDecided(moved);
      return;
    }
    const glanceFor = running?.task_id;
    const isAck = answer.ack;
    let done = await deps.completeGlance({ taskId: row.task_id, summary: answer.summary, short: answer.short, ...(glanceFor ? { glanceFor } : {}) })
      .catch(() => false);
    // Same fallback rule as runReaderAsk (2026-12-01, vi-a22d5deef5eb): a
    // refused full close is retried with the answer's lead sentences, never
    // with `short`'s cut copy.
    if (!done && !isAck) done = await deps.completeGlance({ taskId: row.task_id, summary: leadSentences(answer.summary), short: answer.short, ...(glanceFor ? { glanceFor } : {}) }).catch(() => false);
    const fresh = getTask(db, row.tenant_id, row.task_id);
    if (done || fresh?.state === 'done') {
      transitionFollowup(db, row.tenant_id, row.task_id, ['answering'], {
        state: 'answered',
        lease_until: null,
        target_task: glanceFor ?? null,
        answer_json: JSON.stringify({ ack: answer.ack, source: answer.source, by: answer.by, channel: askChannel({ question: messageText(task), decidedBy: leased.decided_by, answer }) }),
      });
      if (deps.askThread !== undefined) {
        try {
          deps.askThread.record({
            tenantId: row.tenant_id, conversationId: row.conversation_id, taskId: row.task_id,
            question: messageText(task), answer: answer.summary, ack: answer.ack, answeredBy: answer.by, sourceLine: answer.source,
          });
        } catch { /* the side thread is best-effort */ }
      }
      return;
    }
    if (leased.attempts >= 3) {
      transitionFollowup(db, row.tenant_id, row.task_id, ['answering'], { state: 'failed', lease_until: null, last_error: 'the answer could not be delivered' });
    }
    // else: the lease expires and a later tick retries.
  }

  async function answerPending(row: FollowupRow, task: TaskRow): Promise<void> {
    const ev = await gather(row, task);
    if (!ev.waiting?.answerable) {
      // The question was answered or withdrawn meanwhile: it is ordinary work now.
      transitionFollowup(db, row.tenant_id, row.task_id, ['decided'], { kind: 'queue' });
      return;
    }
    const ok = await deps.answerInput(row.tenant_id, ev.waiting.taskId, ev.waiting.requestId, messageText(task)).catch(() => false);
    if (!ok) return; // retried next tick
    try {
      transitionTask(db, row.tenant_id, row.task_id, 'cancelled', {
        eventKind: 'task.cancelled',
        eventSummary: 'Sent as your answer to the open question.',
        eventPayload: { by: 'followup', answered_request: ev.waiting.requestId, answered_task: ev.waiting.taskId },
      });
    } catch { /* already closed */ }
    transitionFollowup(db, row.tenant_id, row.task_id, ['decided'], { state: 'answered_input', target_task: ev.waiting.taskId });
  }

  // --- repair / advance -------------------------------------------------------------------

  /** An item-holding follow-up: picked up once its task started (the stamp
   *  hook flips it running when a dispatch took the item); otherwise make
   *  sure the item still sits on a live record that will deliver it. */
  async function advanceItem(row: FollowupRow): Promise<void> {
    const task = getTask(db, row.tenant_id, row.task_id);
    if (task === undefined) return;
    if (['running', 'awaiting_input', 'done', 'failed'].includes(task.state)) {
      const cont = row.continued_on ? (JSON.parse(row.continued_on) as { from?: string }) : {};
      const to = task.worker_cli ?? undefined;
      transitionFollowup(db, row.tenant_id, row.task_id, [...ITEM_STATES], {
        state: 'picked_up',
        continued_on: cont.from && to && cont.from !== to ? JSON.stringify({ from: cont.from, to }) : null,
      });
      return;
    }
    if (task.state === 'cancelled') {
      const where = await locateItem(row);
      if (where?.item !== undefined) await deps.store.removePendingItem(row.target_key as string, where.rec.id, row.task_id).catch(() => 'absent');
      transitionFollowup(db, row.tenant_id, row.task_id, [...ITEM_STATES], { state: 'removed' });
      return;
    }
    if (row.state === 'redirect_waiting' && row.undo_until !== null && now() >= Date.parse(row.undo_until)) {
      const moved = transitionFollowup(db, row.tenant_id, row.task_id, ['redirect_waiting'], { state: 'redirecting' });
      if (moved !== undefined) await performRedirect(moved);
      return;
    }
    if (row.state === 'redirecting') {
      await performRedirect(row);
      return;
    }
    const where = await locateItem(row);
    // Delivered even though the task never showed as started (its running
    // stamp failed): the item left the record through a take — the only way
    // its id joins voiceTaskIds — or the record was minted for it, and that
    // record has run. It is with the worker; never re-home (deliver twice).
    if (where !== undefined && where.item === undefined && where.rec.status !== 'cancelled' && where.rec.status !== 'queued'
      && (where.rec.voiceTaskIds ?? []).includes(row.task_id) && row.state !== 'redirect_waiting') {
      transitionFollowup(db, row.tenant_id, row.task_id, ['queued', 'redirected'], { state: 'picked_up' });
      return;
    }
    if (where === undefined || where.rec.status === 'cancelled' || (where.item === undefined && !(where.rec.voiceTaskIds ?? []).includes(row.task_id))) {
      // The item went missing (its record was cancelled/pruned): re-home it.
      const placed = await placeItem({ ...row, target_record: null }, task, row.state === 'queued' ? 'queue' : 'redirect');
      if (placed !== undefined) {
        transitionFollowup(db, row.tenant_id, row.task_id, [row.state], { target_record: placed.recId });
        await ensureDelivery(placed.key, placed.recId);
        log('warn', 'follow-up item re-homed after its record went away', { task_id: row.task_id, record: placed.recId });
      }
      return;
    }
    // A record that finished with the item still waiting must deliver it.
    if (where.item !== undefined && where.item.takenRunSeq === undefined && (where.rec.status === 'done' || where.rec.status === 'failed')) {
      await ensureDelivery(row.target_key as string, where.rec.id);
      return;
    }
    // An orphaned running record (no executor here, silent) holding the item:
    // continue it — a new run number and a refire whose start take delivers.
    if (where.item !== undefined && where.rec.status === 'running'
      && (deps.ownsOrphans?.() ?? true)
      && !deps.isInFlight(row.target_key as string, where.rec.id)
      && !watched(row.target_key as string, where.rec.id)
      && now() - Date.parse(where.rec.updatedAt) > ORPHAN_REFIRE_MS) {
      const key = row.target_key as string;
      await deps.store.bumpRunSeq(key, where.rec.id);
      const refire = await deps.store.getThread(key, where.rec.id);
      if (refire !== undefined && refire.status === 'running') {
        log('warn', 'follow-up: continuing an orphaned record that holds a waiting item', { task_id: row.task_id, record: where.rec.id });
        await deps.fire(key, [refire]).catch((err: unknown) => log('warn', `orphan refire failed: ${(err as Error).message}`, { key }));
      }
    }
  }

  async function advance(row: FollowupRow): Promise<void> {
    switch (row.state) {
      case 'decided':
        return applyDecided(row);
      case 'queued':
      case 'redirect_waiting':
      case 'redirecting':
      case 'redirected':
        return advanceItem(row);
      case 'answering': {
        const task = getTask(db, row.tenant_id, row.task_id);
        if (task?.state === 'done') {
          transitionFollowup(db, row.tenant_id, row.task_id, ['answering'], { state: 'answered', lease_until: null });
          return;
        }
        if (readerAsks.has(row.task_id)) return;
        if (row.lease_until !== null && now() > Date.parse(row.lease_until) && task !== undefined) {
          const back = transitionFollowup(db, row.tenant_id, row.task_id, ['answering'], { state: 'decided', lease_until: null });
          if (back !== undefined) await answerAsk(back, task);
        }
        return;
      }
      default:
        return;
    }
  }

  // --- answered while parked (2026-12-01) -------------------------------------------------

  /** The `answered_in` task id when this message was answered by the reply that
   *  was running when it arrived: its task is `done` and its NEWEST
   *  `task.completed` payload says so (`task_complete.py --covers` writes
   *  `{ answered_in, covered_while_parked: true }`). A batch member carries
   *  `answered_in` + `turn_group` and no marker — that is NOT this. */
  function answeredWhileParked(taskId: string): string | undefined {
    try {
      const t = db.prepare('SELECT state FROM tasks WHERE task_id = ?').get(taskId) as { state: string } | undefined;
      if (t?.state !== 'done') return undefined;
      const ev = db
        .prepare("SELECT payload_json FROM events WHERE task_id = ? AND kind = 'task.completed' ORDER BY event_id DESC LIMIT 1")
        .get(taskId) as { payload_json: string | null } | undefined;
      if (ev === undefined || ev.payload_json === null) return undefined;
      const payload: unknown = JSON.parse(ev.payload_json);
      if (payload === null || typeof payload !== 'object') return undefined;
      const p = payload as { answered_in?: unknown; covered_while_parked?: unknown };
      if (typeof p.answered_in !== 'string' || p.covered_while_parked !== true) return undefined;
      return p.answered_in;
    } catch {
      return undefined;
    }
  }

  /** Take a message the running reply answered off the queue for good: its
   *  waiting item leaves the lane record, the row becomes terminal `covered`
   *  and names the reply that answered it. */
  async function retireCovered(row: FollowupRow, answeredIn: string): Promise<void> {
    const item = await removeItemIfPresent(row).catch(() => 'absent');
    const moved = transitionFollowup(db, row.tenant_id, row.task_id, [...COVERED_FROM], {
      state: 'covered', target_task: answeredIn, lease_until: null, undo_until: null,
    });
    if (moved !== undefined) {
      log('info', 'follow-up answered by the running reply; taken off the queue', {
        task_id: row.task_id, answered_in: answeredIn, item,
      });
    }
  }

  /** Every open row that passes `filter` and was answered while parked is
   *  retired. Never throws. */
  async function retireCoveredOpen(filter?: (row: FollowupRow) => boolean): Promise<void> {
    try {
      for (const row of listOpenFollowups(db)) {
        if (!COVERED_FROM.has(row.state)) continue;
        if (filter !== undefined && !filter(row)) continue;
        const answeredIn = answeredWhileParked(row.task_id);
        if (answeredIn === undefined) continue;
        try {
          await retireCovered(row, answeredIn);
        } catch (err) {
          log('warn', `follow-up could not be taken off the queue: ${(err as Error).message}`, { task_id: row.task_id });
        }
      }
    } catch (err) {
      log('warn', `could not check for answered-while-parked follow-ups: ${(err as Error).message}`);
    }
  }

  /** Run at a record's settle, BEFORE the executor decides whether queued input
   *  becomes the next turn. Also self-heals the mixed-version window: an OLD
   *  engine marked such a row `picked_up` and left the item on the record, and
   *  a `picked_up` row is terminal, so the open-row sweep above never sees it.
   *  Bounded: only the items still waiting on the one record that just settled. */
  async function settleRecord(
    key: string,
    rec: { id: string; conversationId?: string; pendingItems?: readonly PendingItem[] },
  ): Promise<void> {
    await retireCoveredOpen((row) => row.target_record === rec.id
      || row.target_key === key
      || (rec.conversationId !== undefined && row.conversation_id === rec.conversationId));
    for (const item of rec.pendingItems ?? []) {
      if (item.takenRunSeq !== undefined) continue;
      try {
        const answeredIn = answeredWhileParked(item.id);
        if (answeredIn === undefined) continue;
        await deps.store.removePendingItem(key, rec.id, item.id);
        const rows = db.prepare('SELECT * FROM followups WHERE task_id = ?').all(item.id) as FollowupRow[];
        for (const row of rows) {
          if (row.state !== 'picked_up') continue;
          transitionFollowup(db, row.tenant_id, row.task_id, ['picked_up'], { state: 'covered', target_task: answeredIn });
        }
      } catch (err) {
        log('warn', `follow-up item could not be taken off the settled record: ${(err as Error).message}`, {
          task_id: item.id, record: rec.id,
        });
      }
    }
  }

  /** Rows of one conversation act in send order: a row waits while an
   *  earlier non-Ask row is still undecided (Asks never wait, never block). */
  function blockedByEarlier(row: FollowupRow, group: readonly FollowupRow[]): boolean {
    if (row.kind === 'ask') return false;
    return group.some((o) => o.seq < row.seq && o.kind !== 'ask' && (o.state === 'new' || o.state === 'deciding' || o.state === 'decided'));
  }

  let lastSweepAt = 0;
  async function sweepEvidence(): Promise<void> {
    const reader = deps.reader;
    if (reader === undefined) return;
    const t = now();
    if (lastSweepAt !== 0 && t - lastSweepAt < 600_000) return;
    lastSweepAt = t;
    try {
      const n = await sweepAskEvidence(reader.evidence.rootDir, 2 * reader.budgetMs + 600_000, t);
      if (n > 0) log('info', `swept ${n} leftover ask evidence folder(s)`);
    } catch { /* best-effort */ }
  }

  async function tickInner(): Promise<void> {
    await sweepEvidence();
    const open = listOpenFollowups(db);
    if (open.length === 0) return;
    // 0. A reply that answered a waiting message while it ran closes it here:
    //    the row leaves the queue before anything decides or advances it, and
    //    the decide/act steps below read the queue FRESH so a retired row is
    //    never decided or advanced in the same tick.
    await retireCoveredOpen();
    // 1. Decisions (parallel, bounded): new rows, and deciding rows whose
    //    decider's lease expired.
    const nowIsoStr = isoNow();
    const toDecide = listOpenFollowups(db).filter((r) => r.state === 'new' || (r.state === 'deciding' && (r.lease_until === null || r.lease_until < nowIsoStr)));
    for (let i = 0; i < toDecide.length; i += DECIDE_CONCURRENCY) {
      await Promise.all(toDecide.slice(i, i + DECIDE_CONCURRENCY).map((r) => {
        const recovered = r.state === 'deciding' ? transitionFollowup(db, r.tenant_id, r.task_id, ['deciding'], { state: 'new', lease_until: null }) : r;
        return recovered === undefined ? Promise.resolve() : decide(recovered).catch((err: unknown) => {
          log('warn', `follow-up decide failed: ${(err as Error).message}`, { task_id: r.task_id });
        });
      }));
    }
    // 2. Act / repair, conversation by conversation, in send order.
    const fresh = listOpenFollowups(db);
    const byConv = new Map<string, FollowupRow[]>();
    for (const r of fresh) {
      const k = `${r.tenant_id}\u0000${r.conversation_id}`;
      const list = byConv.get(k) ?? [];
      list.push(r);
      byConv.set(k, list);
    }
    for (const group of byConv.values()) {
      group.sort((a, b) => a.seq - b.seq);
      for (const row of group) {
        const current = getFollowup(db, row.tenant_id, row.task_id);
        if (current === undefined || FOLLOWUP_TERMINAL_STATES.has(current.state)) continue;
        if (current.state === 'decided' && blockedByEarlier(current, listConversationFollowups(db, row.tenant_id, row.conversation_id))) continue;
        try {
          await advance(current);
        } catch (err) {
          log('warn', `follow-up advance failed: ${(err as Error).message}`, { task_id: row.task_id, state: current.state });
        }
      }
    }
  }

  async function tick(): Promise<void> {
    if (inFlight !== null) {
      again = true;
      return inFlight;
    }
    inFlight = (async () => {
      do {
        again = false;
        await tickInner();
      } while (again);
    })().finally(() => {
      inFlight = null;
    });
    return inFlight;
  }

  // --- operator actions ---------------------------------------------------------------------

  function result(row: FollowupRow | undefined, extra: Partial<FollowupActionResult> = {}): FollowupActionResult {
    return { ok: true, status: 200, ...(row ? { followup: publicFollowup(row) } : {}), ...extra };
  }
  function refusal(status: number, error: string, row: FollowupRow | undefined): FollowupActionResult {
    return { ok: false, status, error, ...(row ? { followup: publicFollowup(row) } : {}) };
  }

  async function removeItemIfPresent(row: FollowupRow): Promise<'done' | 'taken' | 'absent'> {
    if (row.target_key === null) return 'absent';
    const where = await locateItem(row);
    if (where?.item === undefined) return 'absent';
    const res = await deps.store.removePendingItem(row.target_key, where.rec.id, row.task_id);
    return res === 'done' ? 'done' : res === 'taken' ? 'taken' : 'absent';
  }

  async function setItemKind(row: FollowupRow, kind: 'queue' | 'redirect'): Promise<'done' | 'taken' | 'absent'> {
    if (row.target_key === null) return 'absent';
    const where = await locateItem(row);
    if (where?.item === undefined) return 'absent';
    const res = await deps.store.updatePendingItem(row.target_key, where.rec.id, row.task_id, { kind });
    return res === 'done' ? 'done' : res === 'taken' ? 'taken' : 'absent';
  }

  function cancelTask(row: FollowupRow): void {
    try {
      transitionTask(db, row.tenant_id, row.task_id, 'cancelled', {
        eventKind: 'task.cancelled',
        eventPayload: { by: 'operator', followup: 'removed' },
      });
    } catch { /* already terminal */ }
  }

  async function doAct(tenantId: string, taskId: string, req: FollowupActionRequest): Promise<FollowupActionResult> {
    const row = getFollowup(db, tenantId, taskId);
    if (row === undefined) return refusal(404, 'not found', undefined);
    // A message the running reply answered is terminal: nothing acts on it.
    if (row.state === 'covered') return refusal(409, 'already answered with the reply above', row);
    const task = getTask(db, tenantId, taskId);
    const text = task ? messageText(task) : '';
    switch (req.action) {
      case 'undo': {
        if (row.state !== 'redirect_waiting') return refusal(409, row.state === 'redirecting' || row.state === 'redirected' || row.state === 'picked_up' ? 'already redirected' : 'nothing to undo', row);
        // The state moves FIRST (compare-and-set): once it is `queued` the undo
        // timer can no longer start the redirect; only then does the item lose
        // its correction framing. The reverse order let a stop already under
        // way deliver the correction framed as an after-this message.
        const moved = transitionFollowup(db, tenantId, taskId, ['redirect_waiting'], { state: 'queued', kind: 'queue', decided_by: 'operator', undo_until: null });
        if (moved === undefined) return refusal(409, 'already redirected', getFollowup(db, tenantId, taskId));
        // 'taken' = the run ended on its own and already took it as a
        // correction: it is with the worker either way.
        await setItemKind(moved, 'queue');
        logCorrection(row, 'queue', text);
        return result(getFollowup(db, tenantId, taskId));
      }
      case 'redirect_now': {
        if (!['queued', 'redirect_waiting', 'decided'].includes(row.state)) {
          return refusal(409, row.state === 'picked_up' ? 'already picked up' : `cannot redirect a follow-up that is ${row.state}`, row);
        }
        if (row.state === 'decided') {
          const moved = transitionFollowup(db, tenantId, taskId, ['decided'], { kind: 'redirect', decided_by: 'operator' });
          if (moved === undefined) return refusal(409, 'changed meanwhile', getFollowup(db, tenantId, taskId));
          if (row.kind !== 'redirect') logCorrection(row, 'redirect', text);
          // The stop can take seconds (the stopped run must exit before the
          // thread continues): the tap returns at once, the engine finishes it.
          void applyDecided(moved).catch((err: unknown) => log('warn', `redirect failed: ${(err as Error).message}`, { task_id: taskId }));
          return result(getFollowup(db, tenantId, taskId));
        }
        const moved = transitionFollowup(db, tenantId, taskId, ['queued', 'redirect_waiting'], {
          state: 'redirecting', kind: 'redirect', decided_by: 'operator', undo_until: null,
        });
        if (moved === undefined) return refusal(409, 'changed meanwhile', getFollowup(db, tenantId, taskId));
        // 'taken' = the run ended and took it as an after-this message: it is
        // with the worker already, and performRedirect records that.
        await setItemKind(moved, 'redirect');
        if (row.kind !== 'redirect') logCorrection(row, 'redirect', text);
        void performRedirect(moved).catch((err: unknown) => log('warn', `redirect failed: ${(err as Error).message}`, { task_id: taskId }));
        return result(getFollowup(db, tenantId, taskId));
      }
      case 'remove': {
        if (!['new', 'deciding', 'decided', 'queued', 'redirect_waiting'].includes(row.state)) {
          return refusal(409, row.state === 'picked_up' || row.state === 'redirecting' || row.state === 'redirected' ? 'already picked up' : `cannot remove a follow-up that is ${row.state}`, row);
        }
        const k = await removeItemIfPresent(row);
        if (k === 'taken') return refusal(409, 'already picked up', getFollowup(db, tenantId, taskId));
        const moved = transitionFollowup(db, tenantId, taskId, ['new', 'deciding', 'decided', 'queued', 'redirect_waiting'], { state: 'removed', lease_until: null });
        if (moved === undefined) return refusal(409, 'changed meanwhile', getFollowup(db, tenantId, taskId));
        cancelTask(row);
        logCorrection(row, 'removed', text);
        return result(moved);
      }
      case 'make': {
        const to = req.to;
        if (to === 'redirect') return doAct(tenantId, taskId, { ...req, action: 'redirect_now' });
        if (to === 'queue') {
          if (row.state === 'redirect_waiting') return doAct(tenantId, taskId, { ...req, action: 'undo' });
          if (row.state === 'decided') {
            const moved = transitionFollowup(db, tenantId, taskId, ['decided'], { kind: 'queue', decided_by: 'operator' });
            if (moved === undefined) return refusal(409, 'changed meanwhile', getFollowup(db, tenantId, taskId));
            await applyDecided(moved);
            return result(getFollowup(db, tenantId, taskId));
          }
          if (row.state === 'answered' && task !== undefined) {
            // "Ask the worker instead": the quick answer stays; the question is
            // sent again as After this (a new task in the same conversation).
            return refusal(409, 'clone-required', row);
          }
          return refusal(409, `cannot make a follow-up that is ${row.state} into After this`, row);
        }
        if (to === 'ask') {
          if (!['decided', 'queued', 'redirect_waiting'].includes(row.state)) return refusal(409, `cannot make a follow-up that is ${row.state} into Ask`, row);
          const k = await removeItemIfPresent(row);
          if (k === 'taken') return refusal(409, 'already picked up', getFollowup(db, tenantId, taskId));
          const moved = transitionFollowup(db, tenantId, taskId, ['decided', 'queued', 'redirect_waiting'], {
            state: 'decided', kind: 'ask', decided_by: 'operator', undo_until: null,
          });
          if (moved === undefined) return refusal(409, 'changed meanwhile', getFollowup(db, tenantId, taskId));
          logCorrection(row, 'ask', text);
          // Writing the answer takes seconds: the tap returns at once.
          if (task !== undefined) void answerAsk(moved, task).catch((err: unknown) => log('warn', `ask failed: ${(err as Error).message}`, { task_id: taskId }));
          return result(getFollowup(db, tenantId, taskId));
        }
        return refusal(400, 'to must be queue, redirect or ask', row);
      }
      case 'edit': {
        const newText = (req.text ?? '').trim();
        if (newText.length < 1 || newText.length > 3000) return refusal(400, 'text must be 1..3000 chars', row);
        if (!['queued', 'redirect_waiting'].includes(row.state) || task === undefined || row.target_key === null) {
          return refusal(409, 'only a waiting follow-up can be edited', row);
        }
        const where = await locateItem(row);
        if (where?.item === undefined) return refusal(409, 'already picked up', row);
        const res = await deps.store.updatePendingItem(row.target_key, where.rec.id, taskId, { text: itemText(task, newText) });
        if (res !== 'done') return refusal(409, res === 'taken' ? 'already picked up' : 'could not edit', getFollowup(db, tenantId, taskId));
        db.prepare('UPDATE tasks SET request_text = ?, updated_at = ? WHERE tenant_id = ? AND task_id = ?')
          .run(newText, isoNow(), tenantId, taskId);
        return result(transitionFollowup(db, tenantId, taskId, ['queued', 'redirect_waiting'], {}) ?? getFollowup(db, tenantId, taskId));
      }
      case 'retry': {
        if (row.state !== 'failed' || row.kind === null) return refusal(409, 'only a failed follow-up can be retried', row);
        if (task === undefined || TERMINAL_TASK_STATES.has(task.state)) return refusal(409, 'the message is closed', row);
        const moved = transitionFollowup(db, tenantId, taskId, ['failed'], { state: 'decided', attempts: 0, last_error: null, lease_until: null });
        if (moved === undefined) return refusal(409, 'changed meanwhile', getFollowup(db, tenantId, taskId));
        void applyDecided(moved).catch((err: unknown) => log('warn', `retry failed: ${(err as Error).message}`, { task_id: taskId }));
        return result(getFollowup(db, tenantId, taskId));
      }
      default:
        return refusal(400, 'unknown action', row);
    }
  }

  async function act(tenantId: string, taskId: string, req: FollowupActionRequest): Promise<FollowupActionResult> {
    const prior = findFollowupAction(db, tenantId, req.actionId);
    if (prior !== undefined) return prior.result as FollowupActionResult;
    const out = await doAct(tenantId, taskId, req);
    // Only a settled answer is remembered: a 409 "changed meanwhile" is also
    // settled (the tap lost a race) — remembering it keeps a retry honest.
    if (out.status !== 404 && !(out.status === 409 && out.error === 'clone-required')) {
      recordFollowupAction(db, { tenantId, actionId: req.actionId, taskId, action: req.action, result: out });
    }
    return out;
  }

  function register(input: { tenantId: string; taskId: string; conversationId: string; requested: FollowupRequested }): FollowupRow {
    return createFollowup(db, { tenantId: input.tenantId, taskId: input.taskId, conversationId: input.conversationId, requested: input.requested });
  }

  async function sessionHistory(tenantId: string, conversationId: string): Promise<{ digest: string; source: string } | undefined> {
    const tasks = listConversationTasks(db, tenantId, conversationId);
    return laneSessionHistory(tenantId, conversationId, tasks);
  }

  async function deepSearch(tenantId: string, conversationId: string, question: string, askTaskId?: string): Promise<DeepSearchResult | undefined> {
    try {
      const tasks = listConversationTasks(db, tenantId, conversationId);
      const sessionChunks: SearchChunk[] = [];
      for (const read of await conversationSessionReads(tenantId, conversationId, DEEP_MAX_SESSIONS)) {
        read.lines.forEach((line, j) => sessionChunks.push({ kind: 'session', label: read.label, order: j, text: line.replace(/^- /, '') }));
      }
      // The asking message is itself a turn of the conversation: leave it out, or it matches its own words.
      // By the ask's own task id when known; matching the question text is only the fallback.
      const asking = askTaskId !== undefined
        ? new Set([askTaskId])
        : new Set(tasks.filter((t) => messageText(t).trim() === question.trim()).map((t) => t.task_id));
      return relevantExcerpts(question, [...conversationSearchChunks(db, tenantId, conversationId, asking), ...sessionChunks]);
    } catch {
      return undefined;
    }
  }

  void sweepEvidence();

  return { tick, act, register, sessionHistory, deepSearch, askEvidence, releaseEvidence, idle, settleRecord };
}
