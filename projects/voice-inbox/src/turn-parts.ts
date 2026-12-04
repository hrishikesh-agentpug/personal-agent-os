/**
 * Turn parts (2026-11-30; plans/2026-11-30-turn-parts-briefs/): a turn's
 * answer is an ordered list of parts, then the final (result_summary). Pure
 * projection over rows the conversation detail already reads — no table, no
 * event kind, no schema change. Contract: CONTRACTS.md "Follow-ups v2" →
 * Turn parts.
 */
import type { GlanceLine, LedgerEventRow, TaskRow } from './ledger.js';
import type { PublicFollowup } from './followups.js';
import { TURN_PART_KEY_RE } from './contracts.js';

export interface AnswerPart {
  /** 'ask-<ask task id>' | 'w-<turn task id>-<key>' */
  id: string;
  origin: 'ask' | 'worker';
  /** event_id of the event that FIRST published the part. */
  order: number;
  /** ts of that event. */
  at: string;
  /** ask: 1; worker: the winning rev. */
  rev: number;
  /** Full text (markdown); travels ONLY here. */
  text: string;
  /** Worker only, when a non-empty string (trimmed, ≤ 200 chars). */
  title?: string;
  /** Ask only (the glance line's trimmed question). */
  question?: string;
  /** Ask only, when answer.source is non-empty. */
  source_line?: string;
  ask_task_id?: string;
  /** Worker only, when it matches /^vi-[0-9a-f]{12}$/. */
  for_task?: string;
  /** Worker part, turn state 'done', order < final order. */
  folded: boolean;
  /** A final order exists AND order > final order. */
  after_final: boolean;
}

const TASK_ID_RE = /^vi-[0-9a-f]{12}$/;
const PART_TITLE_MAX = 200;

/** A follow-up glance line renders as a part unless it is an acknowledgement
 *  or a status line. Legacy Glance lines (no follow-up) stay lines; a row
 *  without `channel` (answered before turn parts) or not yet written reads
 *  as a part. */
export function askLineIsPart(f: PublicFollowup | undefined): boolean {
  if (f === undefined || f.kind !== 'ask') return false;
  if (f.answer === null) return true;
  if (f.answer.ack) return false;
  return f.answer.channel !== 'line';
}

function isPlainObject(v: unknown): v is Record<string, unknown> {
  return v !== null && typeof v === 'object' && !Array.isArray(v);
}

export function projectTurnParts(input: {
  turn: Pick<TaskRow, 'task_id' | 'state'>;
  glanceLines: readonly GlanceLine[];
  followupByTask: ReadonlyMap<string, PublicFollowup>;
  events: readonly Pick<LedgerEventRow, 'event_id' | 'kind' | 'payload_json' | 'ts'>[];
}): AnswerPart[] {
  const { turn, glanceLines, followupByTask, events } = input;
  let finalOrder: number | null = null;
  for (const e of events) {
    if (e.kind === 'task.completed' && (finalOrder === null || e.event_id > finalOrder)) finalOrder = e.event_id;
  }
  const folding = turn.state === 'done' && finalOrder !== null;
  const place = (order: number): { after_final: boolean } => ({ after_final: finalOrder !== null && order > finalOrder });
  const parts: AnswerPart[] = [];

  for (const g of glanceLines) {
    const f = followupByTask.get(g.task_id);
    if (!askLineIsPart(f)) continue;
    const text = g.answer.trim();
    if (text === '') continue;
    const source = f?.answer?.source ?? '';
    parts.push({
      id: `ask-${g.task_id}`,
      origin: 'ask',
      order: g.event_id,
      at: g.at,
      rev: 1,
      text: g.answer,
      question: g.question.trim(),
      ...(source !== '' ? { source_line: source } : {}),
      ask_task_id: g.task_id,
      folded: false,
      ...place(g.event_id),
    });
  }

  interface Cand { event_id: number; ts: string; rev: number; text: string; title: string; forTask: string }
  const byKey = new Map<string, { first: { event_id: number; ts: string }; win: Cand }>();
  for (const e of events) {
    if (e.kind !== 'task.result_ready') continue;
    let payload: unknown;
    try {
      payload = JSON.parse(e.payload_json);
    } catch {
      continue;
    }
    if (!isPlainObject(payload) || !isPlainObject(payload.part)) continue;
    const p = payload.part;
    if (typeof p.key !== 'string' || !TURN_PART_KEY_RE.test(p.key)) continue;
    if (typeof p.text !== 'string' || p.text.trim() === '') continue;
    const rev = typeof p.rev === 'number' && Number.isInteger(p.rev) && p.rev >= 1 ? p.rev : 1;
    const cand: Cand = {
      event_id: e.event_id,
      ts: e.ts,
      rev,
      text: p.text,
      title: typeof p.title === 'string' ? p.title.trim().slice(0, PART_TITLE_MAX) : '',
      forTask: typeof p.for_task === 'string' && TASK_ID_RE.test(p.for_task) ? p.for_task : '',
    };
    const cur = byKey.get(p.key);
    if (cur === undefined) {
      byKey.set(p.key, { first: { event_id: e.event_id, ts: e.ts }, win: cand });
      continue;
    }
    if (e.event_id < cur.first.event_id) cur.first = { event_id: e.event_id, ts: e.ts };
    if (rev > cur.win.rev || (rev === cur.win.rev && e.event_id > cur.win.event_id)) cur.win = cand;
  }
  for (const [key, { first, win }] of byKey) {
    parts.push({
      id: `w-${turn.task_id}-${key}`,
      origin: 'worker',
      order: first.event_id,
      at: first.ts,
      rev: win.rev,
      text: win.text,
      ...(win.title !== '' ? { title: win.title } : {}),
      ...(win.forTask !== '' ? { for_task: win.forTask } : {}),
      folded: folding && finalOrder !== null && first.event_id < finalOrder,
      ...place(first.event_id),
    });
  }

  parts.sort((a, b) => a.order - b.order || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
  return parts;
}
