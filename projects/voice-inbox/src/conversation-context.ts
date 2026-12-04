/**
 * The ONE renderer of a conversation's history for model prompts
 * (conversation Notes + Ask side thread, 2026-11-30).
 *
 * Reads finished turns from the ledger (tenant-scoped, visible turns only —
 * housekeeping cards and Glance-answered tasks never count) and renders them
 * as plain text. Output is deterministic: absolute ISO times only, no
 * relative times and no clock reads, so the stable prompt part is
 * byte-identical between calls.
 */

import type Database from 'better-sqlite3';
import { listEvents, listInputRequests, listVisibleConversationTasks, type TaskRow } from './ledger.js';

export const TURN_ANSWER_MAX = 20000;

const TRIMMED_SUFFIX = ' [trimmed]';
const SHORTENED_SUFFIX = ' [shortened]';
const OLD_ANSWER_MAX = 600;
const RECENT_TURNS = 3;

export interface ClosedTurn {
  number: number;
  taskId: string;
  completedEventId: number;
  createdAt: string;
  request: string;
  steps: string[];
  answer: string;
  files: string[];
  keepNotes: string[];
}

type Db = Database.Database;

function parseObject(json: string): Record<string, unknown> {
  try {
    const p = JSON.parse(json) as unknown;
    if (p !== null && typeof p === 'object' && !Array.isArray(p)) return p as Record<string, unknown>;
  } catch {
    /* bad payload: empty */
  }
  return {};
}

function stringsOf(value: unknown): string[] {
  return Array.isArray(value) ? value.filter((v): v is string => typeof v === 'string') : [];
}

/** The ONE step extractor. With the defaults this is the work-log rule the
 *  Ask engine has always used: progress events minus steer/landed/turn-group
 *  markers, the `started` placeholder replaced by the event summary. */
export function workLogSteps(
  db: Db,
  tenantId: string,
  taskId: string,
  opts: { maxSteps?: number; stepMax?: number } = {},
): { steps: string[]; firstAt?: string } {
  const maxSteps = opts.maxSteps ?? 5;
  const stepMax = opts.stepMax ?? 300;
  const steps: string[] = [];
  let firstAt: string | undefined;
  for (const ev of listEvents(db, tenantId, taskId)) {
    if (ev.kind !== 'task.progress') continue;
    const payload = parseObject(ev.payload_json);
    if (typeof payload.steer_outcome === 'string' || payload.landed === true || typeof payload.turn_group === 'string') {
      continue;
    }
    const step =
      typeof payload.step === 'string' && payload.step !== '' && payload.step !== 'started'
        ? payload.step
        : typeof ev.summary === 'string'
          ? ev.summary
          : '';
    if (firstAt === undefined) firstAt = ev.ts;
    if (step.trim() !== '') steps.push(step.trim().slice(0, stepMax));
  }
  return { steps: steps.slice(-maxSteps), ...(firstAt !== undefined ? { firstAt } : {}) };
}

function requestLabel(db: Db, tenantId: string, task: TaskRow): string {
  const received = listEvents(db, tenantId, task.task_id).filter((e) => e.kind === 'task.received');
  const newest = received.length > 0 ? received[received.length - 1] : undefined;
  if (newest !== undefined) {
    const payload = parseObject(newest.payload_json);
    if (payload.origin === 'system') {
      const trigger = typeof payload.trigger === 'string' ? payload.trigger.trim() : '';
      return trigger !== '' ? trigger : 'Automatic follow-up';
    }
  }
  return (task.request_text ?? '').trim();
}

export function closedTurns(
  db: Db,
  tenantId: string,
  conversationId: string,
  opts: { maxSteps?: number; stepMax?: number; answerMax?: number } = {},
): ClosedTurn[] {
  const maxSteps = opts.maxSteps ?? 12;
  const stepMax = opts.stepMax ?? 300;
  const answerMax = opts.answerMax ?? TURN_ANSWER_MAX;
  const tasks = listVisibleConversationTasks(db, tenantId, conversationId);
  const out: ClosedTurn[] = [];
  tasks.forEach((task, index) => {
    if (task.state !== 'done') return;
    const completed = listEvents(db, tenantId, task.task_id).filter((e) => e.kind === 'task.completed');
    if (completed.length === 0) return;
    const newest = completed[completed.length - 1];
    const completedEventId = Math.max(...completed.map((e) => e.event_id));
    const payload = parseObject(newest.payload_json);
    let answer = (task.result_summary ?? task.result_short ?? '').trim();
    if (answer.length > answerMax) answer = answer.slice(0, answerMax) + TRIMMED_SUFFIX;
    out.push({
      number: index + 1,
      taskId: task.task_id,
      completedEventId,
      createdAt: task.created_at,
      request: requestLabel(db, tenantId, task),
      steps: workLogSteps(db, tenantId, task.task_id, { maxSteps, stepMax }).steps,
      answer,
      files: stringsOf(payload.attachments),
      keepNotes: stringsOf(payload.keep_notes),
    });
  });
  return out;
}

export function renderTurn(t: ClosedTurn, opts: { withSteps?: boolean; answerMax?: number } = {}): string {
  const withSteps = opts.withSteps !== false;
  let answer = t.answer;
  if (opts.answerMax !== undefined && answer.length > opts.answerMax) {
    answer = answer.slice(0, opts.answerMax) + SHORTENED_SUFFIX;
  }
  const lines: string[] = [`### Turn ${t.number} · ${t.createdAt}`];
  if (t.request !== '') lines.push(`Request: ${t.request}`);
  if (withSteps && t.steps.length > 0) {
    lines.push('Work log:');
    for (const s of t.steps) lines.push(`- ${s}`);
  }
  if (answer !== '') lines.push('Answer:', answer);
  if (t.files.length > 0) lines.push(`Files: ${t.files.join(', ')}`);
  return lines.join('\n');
}

function renderAll(turns: readonly ClosedTurn[], stepsFrom: number, shortenBefore: number): string {
  return turns
    .map((t, i) =>
      renderTurn(t, {
        withSteps: i >= stepsFrom,
        ...(i < shortenBefore ? { answerMax: OLD_ANSWER_MAX } : {}),
      }),
    )
    .join('\n\n');
}

export function renderConversationHistory(
  db: Db,
  tenantId: string,
  conversationId: string,
  maxChars: number,
): { text: string; shortened: boolean; turns: number } {
  const turns = closedTurns(db, tenantId, conversationId);
  if (turns.length === 0) return { text: '', shortened: false, turns: 0 };
  let text = renderAll(turns, 0, 0);
  if (text.length <= maxChars) return { text, shortened: false, turns: turns.length };
  // 1. steps only for the last 3 turns
  const recentFrom = Math.max(0, turns.length - RECENT_TURNS);
  text = renderAll(turns, recentFrom, 0);
  if (text.length <= maxChars) return { text, shortened: true, turns: turns.length };
  // 2. clamp the answers of the older turns
  text = renderAll(turns, recentFrom, recentFrom);
  if (text.length <= maxChars) return { text, shortened: true, turns: turns.length };
  // 3. drop the oldest turns one by one (always keep the newest)
  for (let drop = 1; drop < turns.length; drop += 1) {
    const kept = turns.slice(drop);
    const keptRecentFrom = Math.max(0, kept.length - RECENT_TURNS);
    const prefix = `(${drop} earlier turns left out.)\n\n`;
    text = prefix + renderAll(kept, keptRecentFrom, keptRecentFrom);
    if (text.length <= maxChars || drop === turns.length - 1) {
      return { text, shortened: true, turns: kept.length };
    }
  }
  return { text, shortened: true, turns: 1 };
}

export function renderTurnsSince(
  db: Db,
  tenantId: string,
  conversationId: string,
  afterEventId: number,
  maxChars: number,
): { text: string; turns: ClosedTurn[]; lastEventId: number; more: boolean } {
  const pending = closedTurns(db, tenantId, conversationId)
    .filter((t) => t.completedEventId > afterEventId)
    .sort((a, b) => a.completedEventId - b.completedEventId);
  const included: ClosedTurn[] = [];
  const parts: string[] = [];
  let total = 0;
  for (const t of pending) {
    const rendered = renderTurn(t);
    const add = rendered.length + (parts.length > 0 ? 2 : 0);
    if (parts.length > 0 && total + add > maxChars) break;
    parts.push(rendered);
    included.push(t);
    total += add;
  }
  let text = parts.join('\n\n');
  if (included.length === 1 && text.length > maxChars) text = text.slice(0, maxChars);
  return {
    text,
    turns: included,
    lastEventId: included.length > 0 ? included[included.length - 1].completedEventId : afterEventId,
    more: included.length < pending.length,
  };
}

export function hasClosedTurnsAfter(db: Db, tenantId: string, conversationId: string, afterEventId: number): boolean {
  return closedTurns(db, tenantId, conversationId).some((t) => t.completedEventId > afterEventId);
}

export function runningWorkSummary(
  db: Db,
  tenantId: string,
  conversationId: string,
): { request: string; state: string; steps: string[]; waitingFor?: string } | undefined {
  const newestFirst = listVisibleConversationTasks(db, tenantId, conversationId).reverse();
  const task =
    newestFirst.find((t) => t.state === 'running') ??
    newestFirst.find((t) => t.state === 'awaiting_input') ??
    newestFirst.find((t) => t.state === 'routed' || t.state === 'received' || t.state === 'transcribing');
  if (task === undefined) return undefined;
  let waitingFor: string | undefined;
  if (task.state === 'awaiting_input') {
    const pending = listInputRequests(db, tenantId, task.task_id).find((r) => r.status === 'pending');
    if (pending !== undefined) waitingFor = pending.prompt;
  }
  return {
    request: requestLabel(db, tenantId, task),
    state: task.state,
    steps: workLogSteps(db, tenantId, task.task_id).steps,
    ...(waitingFor !== undefined ? { waitingFor } : {}),
  };
}

// ── Tier-3 deep search (busy-time Ask and Notes Ask, 2026-11-30) ─────────────
// The ONE home of the keyword/idf excerpt search over a conversation's full
// ledger record and the CLI sessions that worked on it. Pure; never throws.

export interface SearchChunk {
  kind: 'conversation' | 'session';
  label: string;
  order: number;
  text: string;
}
export interface DeepExcerpts {
  text: string;
  topKind: 'conversation' | 'session';
  excerpts: number;
}

export const DEEP_EXCERPTS_MAX_CHARS = 12_000;
export const DEEP_KIND_MAX_CHARS = 8_000;
export const DEEP_EXCERPT_MAX = 1_200;
export const DEEP_MAX_EXCERPTS = 40;
export const DEEP_SOURCE_SESSIONS = 'From the earlier sessions of this conversation';
export const DEEP_SOURCE_HISTORY = "From this conversation's full history";

export function deepSourceLine(topKind: 'conversation' | 'session'): string {
  return topKind === 'session' ? DEEP_SOURCE_SESSIONS : DEEP_SOURCE_HISTORY;
}

const STOPWORDS: ReadonlySet<string> = new Set(
  (
    'the and but for from with without into onto about above below over under again further once here there when where why how what which who whom whose ' +
    'this that these those are was were been being have has had having does did doing done can could should would will shall may might must not nor only own same than too very ' +
    'just also any all both each few more most other some such its itself you your yours him his she her hers they them their theirs please tell know say said ask asked earlier ' +
    'before after now still yet ever let get got make made want need like thing things something anything way much many one ones yes okay hey thanks thank'
  ).split(' '),
);

function stem(t: string): string {
  if (t.length >= 6 && /ing$/.test(t)) return t.slice(0, -3);
  if (t.length >= 5 && /(ed|es)$/.test(t)) return t.slice(0, -2);
  if (t.length >= 4 && /s$/.test(t) && !/ss$/.test(t)) return t.slice(0, -1);
  return t;
}

export function searchTerms(text: string): string[] {
  const out: string[] = [];
  const seen = new Set<string>();
  for (const tok of text.toLowerCase().split(/[^\p{L}\p{N}]+/u)) {
    if (tok === '') continue;
    if (!(tok.length >= 3 || (/^\d+$/.test(tok) && tok.length >= 2))) continue;
    if (STOPWORDS.has(tok)) continue;
    const s = stem(tok);
    if (!seen.has(s)) {
      seen.add(s);
      out.push(s);
    }
  }
  return out;
}

/** `excludeTaskIds`: turns left out of the search (the asking message itself, which would match its own words). */
export function conversationSearchChunks(db: Db, tenantId: string, conversationId: string, excludeTaskIds?: ReadonlySet<string>): SearchChunk[] {
  try {
    const out: SearchChunk[] = [];
    listVisibleConversationTasks(db, tenantId, conversationId).forEach((task, i) => {
      if (excludeTaskIds?.has(task.task_id)) return;
      const label = `Turn ${i + 1} (${task.created_at.slice(0, 10)}${task.state === 'done' ? '' : `, ${task.state}`})`;
      let order = 0;
      const push = (text: string): void => {
        out.push({ kind: 'conversation', label, order: order++, text });
      };
      const request = requestLabel(db, tenantId, task);
      if (request !== '') push(`Request: ${request}`);
      for (const step of workLogSteps(db, tenantId, task.task_id, { maxSteps: 10_000, stepMax: DEEP_EXCERPT_MAX }).steps) {
        push(`Step: ${step}`);
      }
      const answer = (task.result_summary ?? task.result_short ?? '').trim();
      for (const para of answer.split(/\n\s*\n/)) {
        if (para.trim() === '') continue;
        for (let at = 0; at < para.length; at += DEEP_EXCERPT_MAX) push(`Answer: ${para.slice(at, at + DEEP_EXCERPT_MAX)}`);
      }
    });
    return out;
  } catch {
    return [];
  }
}

export function relevantExcerpts(
  question: string,
  chunks: readonly SearchChunk[],
  opts: { maxChars?: number; kindMaxChars?: number; excerptMax?: number; maxExcerpts?: number } = {},
): DeepExcerpts | undefined {
  try {
    const maxChars = opts.maxChars ?? DEEP_EXCERPTS_MAX_CHARS;
    const kindMax = opts.kindMaxChars ?? DEEP_KIND_MAX_CHARS;
    const excerptMax = opts.excerptMax ?? DEEP_EXCERPT_MAX;
    const maxExcerpts = opts.maxExcerpts ?? DEEP_MAX_EXCERPTS;
    const terms = searchTerms(question);
    if (terms.length === 0) return undefined;
    const sets = chunks.map((c) => new Set(searchTerms(c.text)));
    const n = chunks.length;
    const idf = new Map<string, number>();
    for (const t of terms) {
      let df = 0;
      for (const s of sets) if (s.has(t)) df += 1;
      idf.set(t, Math.log(1 + n / (1 + df)));
    }
    const scored: Array<{ index: number; score: number }> = [];
    sets.forEach((s, index) => {
      let score = 0;
      let matched = 0;
      for (const t of terms) {
        if (s.has(t)) {
          score += idf.get(t) ?? 0;
          matched += 1;
        }
      }
      if (matched >= 2) score += 0.5 * (matched - 1);
      if (score > 0) scored.push({ index, score });
    });
    scored.sort((a, b) => b.score - a.score || a.index - b.index);
    const kept: Array<{ index: number; text: string }> = [];
    const labels = new Set<string>();
    const kindTotal: Record<string, number> = {};
    let total = 0;
    let topKind: 'conversation' | 'session' | undefined;
    for (const cand of scored) {
      if (kept.length >= maxExcerpts) break;
      const c = chunks[cand.index];
      const text = c.text.length > excerptMax ? `${c.text.slice(0, excerptMax - 1)}…` : c.text;
      const cost = text.length + 1 + (labels.has(c.label) ? 0 : `--- ${c.label} ---`.length + 1);
      if ((kindTotal[c.kind] ?? 0) + cost > kindMax || total + cost > maxChars) continue;
      kindTotal[c.kind] = (kindTotal[c.kind] ?? 0) + cost;
      total += cost;
      labels.add(c.label);
      if (topKind === undefined) topKind = c.kind;
      kept.push({ index: cand.index, text });
    }
    if (kept.length === 0 || topKind === undefined) return undefined;
    const firstIndex = new Map<string, number>();
    chunks.forEach((c, i) => {
      if (!firstIndex.has(c.label)) firstIndex.set(c.label, i);
    });
    const groups = new Map<string, Array<{ order: number; text: string }>>();
    for (const k of kept) {
      const c = chunks[k.index];
      const g = groups.get(c.label) ?? [];
      g.push({ order: c.order, text: k.text });
      groups.set(c.label, g);
    }
    const body = [...groups.keys()]
      .sort((a, b) => (firstIndex.get(a) ?? 0) - (firstIndex.get(b) ?? 0))
      .map((label) => [`--- ${label} ---`, ...(groups.get(label) ?? []).sort((a, b) => a.order - b.order).map((e) => e.text)].join('\n'))
      .join('\n');
    return { text: body, topKind, excerpts: kept.length };
  } catch {
    return undefined;
  }
}
