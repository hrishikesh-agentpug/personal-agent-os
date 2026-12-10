/**
 * Conversation Notes + Ask side thread engine (2026-11-30, spec §C8).
 *
 * Two jobs, both off the request path:
 *   notes  — a finished turn marks its conversation "due"; after a quiet
 *            period one cheap model call turns the new turns into note edits
 *            (applied to AUTOMATIC notes only — the store enforces that);
 *   asks   — a side-thread question is answered from the whole conversation
 *            record, never entering the conversation itself.
 *
 * Every external effect arrives through `ThreadNotesEngineDeps` (the model
 * calls, the running-session history, the attention alert, the clock), so the
 * tests drive the real logic with fakes. This module imports nothing from
 * pa/dist: the channel engine binds the pa functions.
 */

import type Database from 'better-sqlite3';
import {
  renderConversationHistory,
  renderTurnsSince,
  runningWorkSummary,
  hasClosedTurnsAfter,
  deepSourceLine,
} from './conversation-context.js';
import type { EvidenceAnswerInputLike, EvidenceAnswerLike } from './ask-evidence.js';
import {
  hiddenTurnSql,
  getConversationMeta,
  listPendingRecapRefreshes,
  clearRecapRefresh,
  deferRecapRefresh,
  writeRefreshedRecap,
} from './ledger.js';
import {
  addHintNotes,
  applyAutoOps,
  autoNotesForPrompt,
  completeAsk,
  createAsk,
  failAsk,
  failRefresh,
  finishRefreshNoChange,
  leaseAsk,
  leaseRefresh,
  listDueRefreshes,
  listNotes,
  markRefreshDue,
  nextPendingAsks,
  NotesError,
  priorQa,
  recordBusyAsk as storeRecordBusyAsk,
  retryAsk as storeRetryAsk,
  type AutoOp,
  type NotesStateWord,
  type PublicAsk,
} from './thread-notes-store.js';

export interface ConversationContextLike { history: string; historyShortened?: boolean; notes?: readonly string[]; prior?: ReadonlyArray<{ question: string; answer: string }> }
export interface UsageLike { inputTokens: number; cacheReadTokens: number; cacheWriteTokens: number; outputTokens: number; costUsd?: number }
export interface ThreadAskEvidenceLike {
  question: string; conversation: ConversationContextLike;
  running?: { request: string; state: string; steps: readonly string[]; waitingFor?: string };
  sessionHistory?: string; sessionSource?: string;
  deep?: { text: string };
}
export type ThreadAskResultLike = { ok: true; answer: string; by: string; model?: string; usage?: UsageLike; notFound: boolean } | { ok: false; reason: string };
export interface NotesRefreshInputLike { protectedNotes: readonly string[]; autoNotes: ReadonlyArray<{ alias: string; text: string }>; dismissed: readonly string[]; turns: string; spokenSave: boolean }
export type NotesRefreshResultLike = { ok: true; ops: AutoOp[]; by: string; usage?: UsageLike } | { ok: false; reason: string };
export interface SummaryRefreshInputLike { title: string; currentRecap: string; notes: readonly string[]; turns: string; forkedFrom?: string }
export type SummaryRefreshResultLike = { ok: true; recap: string | null; by: string; usage?: UsageLike } | { ok: false; reason: string };

export interface ThreadNotesEngineDeps {
  db: Database.Database;
  /** Reading agent for Notes-panel Asks (2026-11-30, slice B). Absent = today's answerer. */
  reader?: {
    evidence: (tenantId: string, conversationId: string, question: string) => Promise<{ evidence: { dir: string; readRoots: string[]; stepCount: number }; role: 'operator' | 'member' } | undefined>;
    release: (dir: string) => Promise<void>;
    answer: (input: EvidenceAnswerInputLike) => Promise<EvidenceAnswerLike>;
    budgetMs: number;
  };
  answerThread: (ev: ThreadAskEvidenceLike, budgetMs: number) => Promise<ThreadAskResultLike>;
  refreshNotes: (input: NotesRefreshInputLike, budgetMs: number) => Promise<NotesRefreshResultLike>;
  /** Schema v30 (2026-12-07): rewrites the recap to fit a new title. Absent = no summary refresh runs. */
  refreshSummary?: (input: SummaryRefreshInputLike, budgetMs: number) => Promise<SummaryRefreshResultLike>;
  /** Tier 3: excerpts from the conversation's full history and every CLI session of it. */
  deepSearch?: (tenantId: string, conversationId: string, question: string, askTaskId?: string) => Promise<{ text: string; topKind: 'conversation' | 'session'; excerpts: number } | undefined>;
  readRunningHistory?: (tenantId: string, conversationId: string) => Promise<{ digest: string; source: string } | undefined>;
  raiseAttention?: (key: string, subject: string, body: string) => void;
  spokenSave: boolean; historyMaxChars: number;
  quietMs: number; answerBudgetMs: number; refreshBudgetMs: number; dailyCap: number;
  startWatermark?: number;
  now?: () => number;
  log: (level: 'info' | 'warn' | 'error', line: string, detail?: Record<string, unknown>) => void;
}

export interface ThreadNotesEngine {
  tick(): Promise<void>;
  idle(): Promise<void>;
  submitAsk(tenantId: string, conversationId: string, input: { question: unknown; source?: unknown; clientRequestId?: unknown }): { ask: PublicAsk; created: boolean };
  retryAsk(tenantId: string, conversationId: string, askId: string): PublicAsk;
  requestRefresh(tenantId: string, conversationId: string): NotesStateWord;
  /** A rename just marked a conversation: true when a refresh is pending (and a tick is scheduled). */
  requestSummaryRefresh(tenantId: string, conversationId: string): boolean;
  busyContext(tenantId: string, conversationId: string): ConversationContextLike | undefined;
  recordBusyAsk(input: { tenantId: string; conversationId: string; taskId: string; question: string; answer: string; ack: boolean; answeredBy: string; sourceLine: string }): void;
  stop(): void;
}

export const MODEL_CALLS_IN_FLIGHT = 2;
export const ASK_LEASE_MARGIN_MS = 30000;
/** The least time left that a tier-3 second pass is worth. */
export const ASK_DEEP_MIN_MS = 10_000;
export const REFRESH_LEASE_MARGIN_MS = 60000;
export const TURN_TEXT_PER_CALL = 60000;
export const REFRESH_MAX_ATTEMPTS = 3;
export const REFRESH_RETRY_BASE_MS = 60000;
export const SUMMARY_MAX_ATTEMPTS = 3;
export const SUMMARY_RETRY_BASE_MS = 60_000;
const SUMMARY_BATCH = 5;
export const PAUSE_AFTER_FAILURES = 5;
export const PAUSE_MS = 900000;
export const ASK_RATE_MAX = 20;
export const ASK_RATE_WINDOW_MS = 600000;
export const NOTE_PROMPT_LINE_MAX = 300;
export const NOTE_PROMPT_TOTAL_MAX = 6000;
export const ASK_FAIL_MESSAGE = "I couldn't answer that just now. Try again in a moment.";
export const ASK_SOURCE_LINE = 'From this conversation';
export const ATTENTION_KEY = 'thread-notes-paused';
export const ATTENTION_SUBJECT = 'Conversation notes paused';
export const ATTENTION_BODY = 'Automatic notes failed five times in a row, so updates are paused for 15 minutes. Asking questions still works.';

const ASK_MAX_ATTEMPTS = 3;
const ASK_BATCH = 10;
const REFRESH_BATCH = 5;

export function createThreadNotesEngine(deps: ThreadNotesEngineDeps): ThreadNotesEngine {
  const db = deps.db;
  const clock = deps.now ?? Date.now;
  const log = deps.log;
  const iso = (ms: number): string => new Date(ms).toISOString();
  const nowIso = (): string => iso(clock());
  const nowDate = (): Date => new Date(clock());
  const key = (t: string, c: string): string => `${t}\u0000${c}`;

  let stopped = false;
  let active = 0; // model calls in flight (server-wide)
  const inflight = new Set<Promise<void>>();
  const busyConversations = new Set<string>();
  let consecutiveFailures = 0;
  let pausedUntil = 0;
  let callsToday = 0;
  let callsDay = new Date(clock()).toISOString().slice(0, 10);
  let capWarnedDay = '';
  const askTimes = new Map<string, number[]>();

  let watermark = deps.startWatermark ?? maxEventId();

  function maxEventId(): number {
    const row = db.prepare('SELECT COALESCE(MAX(event_id), 0) AS m FROM events').get() as { m: number };
    return row.m;
  }

  // --- catch-up at construction ------------------------------------------------

  try {
    const rows = db
      .prepare("SELECT tenant_id, conversation_id, cursor_event_id FROM conversation_notes_state WHERE refresh_state IN ('idle','failed')")
      .all() as Array<{ tenant_id: string; conversation_id: string; cursor_event_id: number }>;
    for (const r of rows) {
      if (hasClosedTurnsAfter(db, r.tenant_id, r.conversation_id, r.cursor_event_id)) {
        markRefreshDue(db, r.tenant_id, r.conversation_id, iso(clock() + deps.quietMs));
      }
    }
  } catch (err) {
    log('warn', `conversation notes catch-up failed: ${(err as Error).message}`);
  }

  // --- context -----------------------------------------------------------------

  function noteLines(tenantId: string, conversationId: string): string[] {
    const out: string[] = [];
    let total = 0;
    for (const n of listNotes(db, tenantId, conversationId)) {
      const line = n.text.replace(/\s+/g, ' ').trim().slice(0, NOTE_PROMPT_LINE_MAX);
      if (line === '') continue;
      if (total + line.length > NOTE_PROMPT_TOTAL_MAX) break;
      out.push(line);
      total += line.length;
    }
    return out;
  }

  function buildContext(tenantId: string, conversationId: string, beforeSeq: number): ConversationContextLike {
    const h = renderConversationHistory(db, tenantId, conversationId, deps.historyMaxChars);
    const notes = noteLines(tenantId, conversationId);
    // `prior` is always an array ([] before the first answered ask) so every
    // ask carries the same prompt layout (orchestrator ruling, spec §5 E3).
    const prior = priorQa(db, tenantId, conversationId, beforeSeq);
    return {
      history: h.text,
      ...(h.shortened ? { historyShortened: true } : {}),
      ...(notes.length > 0 ? { notes } : {}),
      prior,
    };
  }

  // --- tick ----------------------------------------------------------------------

  let running: Promise<void> | undefined;
  let again = false;

  function tick(): Promise<void> {
    if (stopped) return Promise.resolve();
    if (running !== undefined) {
      again = true;
      return running;
    }
    running = (async () => {
      do {
        again = false;
        try {
          tickOnce();
        } catch (err) {
          log('warn', `thread notes tick failed: ${(err as Error).message}`);
        }
      } while (again && !stopped);
    })().finally(() => {
      running = undefined;
    });
    return running;
  }

  function scheduleTick(): void {
    void tick().catch(() => undefined);
  }

  function tickOnce(): void {
    scan();
    startAsks();
    if (clock() >= pausedUntil) startRefreshes();
    startSummaryRefreshes();
  }

  function scan(): void {
    const maxId = maxEventId();
    if (maxId <= watermark) return;
    const rows = db
      .prepare(
        `SELECT e.event_id AS event_id, e.tenant_id AS tenant_id, t.conversation_id AS conversation_id
           FROM events e JOIN tasks t ON t.task_id = e.task_id AND t.tenant_id = e.tenant_id
          WHERE e.event_id > ? AND e.event_id <= ? AND e.kind = 'task.completed' AND t.state = 'done'
            AND NOT ${hiddenTurnSql('t')}
          ORDER BY e.event_id`,
      )
      .all(watermark, maxId) as Array<{ event_id: number; tenant_id: string; conversation_id: string | null }>;
    const seen = new Set<string>();
    for (const r of rows) {
      if (typeof r.conversation_id !== 'string' || r.conversation_id === '') continue;
      const k = key(r.tenant_id, r.conversation_id);
      if (seen.has(k)) continue;
      seen.add(k);
      markRefreshDue(db, r.tenant_id, r.conversation_id, iso(clock() + deps.quietMs));
    }
    watermark = maxId;
  }

  function launch(k: string, job: () => Promise<void>): void {
    busyConversations.add(k);
    active++;
    const p: Promise<void> = job()
      .catch((err: unknown) => log('warn', `thread notes call failed: ${(err as Error).message}`))
      .finally(() => {
        active--;
        busyConversations.delete(k);
        inflight.delete(p);
        scheduleTick();
      });
    inflight.add(p);
  }

  // --- asks ------------------------------------------------------------------------

  function startAsks(): void {
    if (stopped) return;
    for (const row of nextPendingAsks(db, nowIso(), ASK_BATCH)) {
      if (active >= MODEL_CALLS_IN_FLIGHT) return;
      const k = key(row.tenant_id, row.conversation_id);
      if (busyConversations.has(k)) continue;
      if (row.attempts >= ASK_MAX_ATTEMPTS) {
        failAsk(db, row.tenant_id, row.ask_id, ASK_FAIL_MESSAGE, nowDate());
        continue;
      }
      const askMs = Math.max(deps.reader?.budgetMs ?? 0, deps.answerBudgetMs * (deps.deepSearch ? 2 : 1));
      const leaseUntil = iso(clock() + askMs + ASK_LEASE_MARGIN_MS);
      if (!leaseAsk(db, row.tenant_id, row.ask_id, leaseUntil, nowIso())) continue;
      launch(k, () => runAsk(row));
    }
  }

  /** 'done' = the ask is completed or failed here; 'legacy' = no folder, use today's path. */
  async function runReaderAsk(
    row: { tenant_id: string; conversation_id: string; ask_id: string; seq: number; question: string },
    startedAt: number,
  ): Promise<'done' | 'legacy'> {
    const reader = deps.reader!;
    const t = row.tenant_id;
    const c = row.conversation_id;
    let got: Awaited<ReturnType<typeof reader.evidence>>;
    try {
      got = await reader.evidence(t, c, row.question);
    } catch (err) {
      log('warn', `ask evidence threw: ${(err as Error).message}`);
      return 'legacy';
    }
    if (got === undefined) return 'legacy';
    let out: EvidenceAnswerLike | undefined;
    try {
      const running = runningWorkSummary(db, t, c);
      const live: EvidenceAnswerInputLike['live'] = {
        now: nowIso(),
        ...(running !== undefined ? { request: running.request, state: running.state, recentSteps: running.steps.slice(-5), ...(running.waitingFor !== undefined ? { waitingFor: running.waitingFor } : {}) } : {}),
        recentAsks: priorQa(db, t, c, row.seq, 3, 6000),
        totalSteps: got.evidence.stepCount,
      };
      out = await reader.answer({
        question: row.question, live, evidenceDir: got.evidence.dir, readRoots: got.evidence.readRoots, role: got.role,
        // The budget is the whole ask (ask_reader_seconds), so the time spent
        // building the evidence comes off it and the lease margin holds.
        budgetMs: Math.max(1, reader.budgetMs - (clock() - startedAt)), purpose: 'thread-ask',
      });
    } catch (err) {
      log('warn', `reader ask threw: ${(err as Error).message}`);
      out = undefined;
    } finally {
      await reader.release(got.evidence.dir).catch(() => undefined);
    }
    if (out === undefined) return 'legacy';
    const usage: Record<string, number> = { latencyMs: clock() - startedAt };
    if (out.usage !== undefined) {
      for (const [name, value] of Object.entries(out.usage)) if (typeof value === 'number') usage[name] = value;
    }
    const answer = out.outcome === 'ack' ? 'Acknowledged.' : out.text;
    completeAsk(db, t, row.ask_id, { answer, answeredBy: out.by, sourceLine: out.sourceLine, usage }, nowDate());
    return 'done';
  }

  async function runAsk(row: { tenant_id: string; conversation_id: string; ask_id: string; seq: number; question: string }): Promise<void> {
    const t = row.tenant_id;
    const c = row.conversation_id;
    const startedAt = clock();
    if (deps.reader !== undefined && (await runReaderAsk(row, startedAt)) === 'done') return;
    let res: ThreadAskResultLike;
    let sourceLine = ASK_SOURCE_LINE;
    try {
      const conversation = buildContext(t, c, row.seq);
      const running = runningWorkSummary(db, t, c);
      let session: { digest: string; source: string } | undefined;
      try {
        session = await deps.readRunningHistory?.(t, c);
      } catch {
        session = undefined;
      }
      const ev: ThreadAskEvidenceLike = {
        question: row.question,
        conversation,
        ...(running !== undefined ? { running } : {}),
        ...(session !== undefined ? { sessionHistory: session.digest, sessionSource: session.source } : {}),
      };
      res = await deps.answerThread(ev, deps.answerBudgetMs);
      if (res.ok && res.notFound && deps.deepSearch) {
        try {
          const deep = await deps.deepSearch(t, c, row.question);
          const remaining = startedAt + 2 * deps.answerBudgetMs - clock();
          if (deep !== undefined && remaining >= ASK_DEEP_MIN_MS) {
            const second = await deps.answerThread({ ...ev, deep: { text: deep.text } }, Math.min(deps.answerBudgetMs, remaining));
            if (second.ok && !second.notFound && second.answer.trim() !== '') {
              res = second;
              sourceLine = deepSourceLine(deep.topKind);
            }
          }
        } catch (err) {
          log('warn', `ask deep search failed: ${(err as Error).message}`);
        }
      }
    } catch (err) {
      log('warn', `ask answer threw: ${(err as Error).message}`);
      res = { ok: false, reason: 'threw' };
    }
    if (res.ok) {
      const usage: Record<string, number> = { latencyMs: clock() - startedAt };
      if (res.usage !== undefined) {
        for (const [name, value] of Object.entries(res.usage)) {
          if (typeof value === 'number') usage[name] = value;
        }
      }
      completeAsk(db, t, row.ask_id, { answer: res.answer, answeredBy: res.by, sourceLine, usage }, nowDate());
    } else {
      failAsk(db, t, row.ask_id, ASK_FAIL_MESSAGE, nowDate());
    }
  }

  // --- refreshes ---------------------------------------------------------------------

  function startRefreshes(): void {
    if (stopped) return;
    const today = new Date(clock()).toISOString().slice(0, 10);
    if (today !== callsDay) {
      callsDay = today;
      callsToday = 0;
    }
    if (callsToday >= deps.dailyCap) {
      if (capWarnedDay !== today) {
        capWarnedDay = today;
        log('warn', `conversation notes: the daily limit of ${deps.dailyCap} calls is used up; updates resume tomorrow`);
      }
      return;
    }
    for (const row of listDueRefreshes(db, nowIso(), REFRESH_BATCH)) {
      if (active >= MODEL_CALLS_IN_FLIGHT) return;
      if (callsToday >= deps.dailyCap) return;
      const k = key(row.tenant_id, row.conversation_id);
      if (busyConversations.has(k)) continue;
      const leased = leaseRefresh(db, row.tenant_id, row.conversation_id, iso(clock() + deps.refreshBudgetMs + REFRESH_LEASE_MARGIN_MS), nowIso());
      if (leased === undefined) continue;
      // callsToday counts a call only once it is about to be made (no-change
      // refreshes cost nothing); reserve the slot synchronously below.
      launch(k, () => runRefresh(leased.tenant_id, leased.conversation_id, leased.cursor_event_id, leased.attempts));
    }
  }

  async function runRefresh(t: string, c: string, cursor: number, attempts: number): Promise<void> {
    const batch = renderTurnsSince(db, t, c, cursor, TURN_TEXT_PER_CALL);
    if (batch.turns.length === 0) {
      finishRefreshNoChange(db, t, c, nowIso());
      return;
    }
    const hints: Array<{ text: string; taskId: string }> = [];
    for (const turn of batch.turns) for (const text of turn.keepNotes) hints.push({ text, taskId: turn.taskId });
    if (hints.length > 0) addHintNotes(db, t, c, hints, nowDate());
    const p = autoNotesForPrompt(db, t, c);
    callsToday++;
    let res: NotesRefreshResultLike;
    try {
      res = await deps.refreshNotes(
        { protectedNotes: p.protectedNotes, autoNotes: p.autoNotes, dismissed: p.dismissed, turns: batch.text, spokenSave: deps.spokenSave },
        deps.refreshBudgetMs,
      );
    } catch (err) {
      log('warn', `notes refresh threw: ${(err as Error).message}`);
      res = { ok: false, reason: 'threw' };
    }
    if (res.ok) {
      const turnTaskIds = new Map<number, string>();
      for (const turn of batch.turns) turnTaskIds.set(turn.number, turn.taskId);
      const last = batch.turns[batch.turns.length - 1];
      applyAutoOps(
        db,
        t,
        c,
        {
          ops: res.ops,
          aliasMap: p.aliasMap,
          turnTaskIds,
          defaultTaskId: last !== undefined ? last.taskId : null,
          newCursorEventId: batch.lastEventId,
          spokenSave: deps.spokenSave,
        },
        nowDate(),
      );
      consecutiveFailures = 0;
      if (batch.more) markRefreshDue(db, t, c, nowIso());
      else if (hasClosedTurnsAfter(db, t, c, batch.lastEventId)) markRefreshDue(db, t, c, iso(clock() + deps.quietMs));
      return;
    }
    failRefresh(db, t, c, res.reason, iso(clock() + REFRESH_RETRY_BASE_MS * attempts), REFRESH_MAX_ATTEMPTS);
    consecutiveFailures++;
    if (consecutiveFailures >= PAUSE_AFTER_FAILURES) {
      pausedUntil = clock() + PAUSE_MS;
      consecutiveFailures = 0;
      try {
        deps.raiseAttention?.(ATTENTION_KEY, ATTENTION_SUBJECT, ATTENTION_BODY);
      } catch {
        /* the alert is best-effort */
      }
      log('warn', 'conversation notes paused for 15 minutes after five failures in a row');
    }
  }

  // --- summary-line refresh (schema v30, 2026-12-07) ------------------------------
  // The operator renamed a conversation, or opened a fork under a new title:
  // conversation_meta.recap_refresh_at is the durable marker the writer set, and
  // one cheap call rewrites the recap to fit the title. Shares the notes jobs'
  // bounds (model calls in flight, one job per conversation, the daily cap).
  const summaryBusy = new Set<string>();
  const summaryAttempts = new Map<string, number>();

  function startSummaryRefreshes(): void {
    if (stopped || deps.refreshSummary === undefined) return;
    const today = new Date(clock()).toISOString().slice(0, 10);
    if (today !== callsDay) {
      callsDay = today;
      callsToday = 0;
    }
    let rows: Array<{ tenant_id: string; conversation_id: string }>;
    try {
      rows = listPendingRecapRefreshes(db, nowIso(), SUMMARY_BATCH);
    } catch {
      return;
    }
    for (const row of rows) {
      if (active >= MODEL_CALLS_IN_FLIGHT || callsToday >= deps.dailyCap) return;
      const k = key(row.tenant_id, row.conversation_id);
      if (summaryBusy.has(k) || busyConversations.has(k)) continue;
      summaryBusy.add(k);
      launch(k, () => runSummaryRefresh(row.tenant_id, row.conversation_id));
    }
  }

  async function runSummaryRefresh(t: string, c: string): Promise<void> {
    const k = key(t, c);
    try {
      const meta = getConversationMeta(db, t, c);
      if (meta === undefined || meta.recap_refresh_at === null) return;
      // A fresh fork has no finished turn of its own: its shared history is the parent's.
      const parent = meta.forked_from;
      const source = parent !== null && !hasClosedTurnsAfter(db, t, c, -1) ? parent : c;
      let history = '';
      let notes: string[] = [];
      try {
        history = renderConversationHistory(db, t, source, TURN_TEXT_PER_CALL).text;
        notes = noteLines(t, c);
      } catch (err) {
        log('warn', `summary refresh context failed: ${(err as Error).message}`);
      }
      callsToday++;
      let res: SummaryRefreshResultLike;
      try {
        res = await deps.refreshSummary!(
          {
            title: meta.title ?? '',
            currentRecap: meta.recap ?? '',
            notes,
            turns: history,
            ...(source !== c ? { forkedFrom: source } : {}),
          },
          deps.refreshBudgetMs,
        );
      } catch (err) {
        log('warn', `summary refresh threw: ${(err as Error).message}`);
        res = { ok: false, reason: 'threw' };
      }
      let failure: string | null = null;
      if (res.ok) {
        try {
          if (res.recap === null) clearRecapRefresh(db, t, c);
          else writeRefreshedRecap(db, t, c, res.recap, nowIso());
        } catch {
          failure = 'unusable-recap';
        }
      } else {
        failure = res.reason;
      }
      if (failure === null) {
        summaryAttempts.delete(k);
        return;
      }
      const attempts = (summaryAttempts.get(k) ?? 0) + 1;
      if (attempts >= SUMMARY_MAX_ATTEMPTS) {
        // Give up quietly: the old recap stays, and the next answer rewrites it as usual.
        summaryAttempts.delete(k);
        clearRecapRefresh(db, t, c);
        log('warn', `conversation summary refresh gave up after ${attempts} attempts (${failure})`);
      } else {
        summaryAttempts.set(k, attempts);
        deferRecapRefresh(db, t, c, iso(clock() + SUMMARY_RETRY_BASE_MS * attempts));
      }
    } catch (err) {
      log('warn', `summary refresh failed: ${(err as Error).message}`);
    } finally {
      summaryBusy.delete(k);
    }
  }

  // --- public surface --------------------------------------------------------------------

  function submitAsk(
    tenantId: string,
    conversationId: string,
    input: { question: unknown; source?: unknown; clientRequestId?: unknown },
  ): { ask: PublicAsk; created: boolean } {
    const t = clock();
    const recent = (askTimes.get(tenantId) ?? []).filter((x) => t - x < ASK_RATE_WINDOW_MS);
    if (recent.length >= ASK_RATE_MAX) {
      askTimes.set(tenantId, recent);
      throw new NotesError(429, 'Too many questions in a short time. Try again in a few minutes.');
    }
    const out = createAsk(db, tenantId, conversationId, input, nowDate());
    if (out.created) recent.push(t);
    askTimes.set(tenantId, recent);
    scheduleTick();
    return out;
  }

  function retryAsk(tenantId: string, conversationId: string, askId: string): PublicAsk {
    const ask = storeRetryAsk(db, tenantId, conversationId, askId);
    scheduleTick();
    return ask;
  }

  function requestRefresh(tenantId: string, conversationId: string): NotesStateWord {
    markRefreshDue(db, tenantId, conversationId, nowIso());
    scheduleTick();
    return 'updating';
  }

  function busyContext(tenantId: string, conversationId: string): ConversationContextLike | undefined {
    try {
      return buildContext(tenantId, conversationId, Number.MAX_SAFE_INTEGER);
    } catch {
      return undefined;
    }
  }

  function recordBusyAsk(input: { tenantId: string; conversationId: string; taskId: string; question: string; answer: string; ack: boolean; answeredBy: string; sourceLine: string }): void {
    try {
      storeRecordBusyAsk(
        db,
        input.tenantId,
        input.conversationId,
        { taskId: input.taskId, question: input.question, answer: input.answer, ack: input.ack, answeredBy: input.answeredBy, sourceLine: input.sourceLine },
        nowDate(),
      );
    } catch (err) {
      log('warn', `could not record a busy-time question in the side thread: ${(err as Error).message}`);
    }
  }

  function requestSummaryRefresh(tenantId: string, conversationId: string): boolean {
    const pending = getConversationMeta(db, tenantId, conversationId)?.recap_refresh_at ?? null;
    if (pending !== null) scheduleTick();
    return pending !== null;
  }

  async function idle(): Promise<void> {
    for (;;) {
      if (running !== undefined) {
        await running;
        continue;
      }
      if (inflight.size > 0) {
        await Promise.allSettled([...inflight]);
        continue;
      }
      return;
    }
  }

  return {
    tick,
    idle,
    submitAsk,
    retryAsk,
    requestRefresh,
    requestSummaryRefresh,
    busyContext,
    recordBusyAsk,
    stop: () => {
      stopped = true;
    },
  };
}
