/**
 * Unified routing brain phase B — the PURE realization of the union placement
 * answer (PLAN §2.2/§2.4). No I/O. Realizers (the Telegram main lane and the
 * voice-inbox intake adapter) turn a BrainPlacement into side effects; this
 * module only decides what the answer MEANS against the candidates that were
 * offered, and builds the candidate lists both channels offer.
 */
import type { TopicRegistryEntry } from '../topic-registry.js';
import { isRouteCandidateEntry, resolveConversationChannel } from '../topic-registry.js';
import type { AreaCandidateView, ClassifiedUnionPlacement, PlacementCandidateView } from './needs-classifier.js';

/** T3: the reason half of an area proposal's detail. */
export const AREA_PROPOSAL_REASON = 'brain new_area';
const AREA_PROPOSAL_EXCERPT_CHARS = 120;
const TOPIC_KEY_RE = /^-?\d+_\d+$/;

/** A ledger conversation as the brain offers it; `routedTo` is what a join realizes into. */
export interface ConversationCandidate {
  id: string;
  goal: string;
  status: string;
  inflight: boolean;
  routedTo: string | null;
}

export type BrainPlacementPart =
  | { kind: 'join'; conversationId: string; routedTo: string }
  | { kind: 'place'; areaKey: string }
  | { kind: 'bucket' };

export type BrainPlacement =
  | { kind: 'none' }
  | { kind: 'current' }
  | BrainPlacementPart
  | { kind: 'split'; parts: BrainPlacementPart[] };

export interface ResolveBrainPlacementCtx {
  conversations: readonly ConversationCandidate[];
  areaKeys: ReadonlySet<string>;
  /** true = the item has an origin conversation/topic (a `current` fallback exists). */
  hasOrigin: boolean;
  /** The origin topic/lane key (a `place` into it means in place). */
  originKey?: string;
  /** The origin ledger conversation (a `join` into it means in place). */
  originConversationId?: string;
}

/**
 * Area candidates (phase-B spec B-D4/B-D7). Keeps route candidates only
 * (isRouteCandidateEntry — ops/hidden excluded) minus `excludeKeys`. A
 * Telegram origin keeps rows of its own chat on the telegram channel; a PWA
 * origin keeps every channel. Order: kind standing/bucket first, then the
 * rest, each in REGISTRY order (= parseTopicRegistryJson output order, in
 * which the chat key '0' enumerates BEFORE the negative telegram chat ids
 * because it is a JS array-index key — so a PWA list reads
 * standing/bucket, then 0_* lanes, then the telegram chats. See the ordering
 * note under the test table; do not "tidy" this into a different order).
 */
export function buildAreaCandidates(
  entries: readonly TopicRegistryEntry[],
  opts: { originChannel: 'telegram' | 'pwa'; originChatId?: string; excludeKeys: readonly string[] },
): AreaCandidateView[] {
  const exclude = new Set(opts.excludeKeys);
  const all = [...entries];
  const keep = all.filter((e) => {
    if (!isRouteCandidateEntry(e) || exclude.has(e.key)) return false;
    if (opts.originChannel === 'telegram') {
      return e.chatId === opts.originChatId && resolveConversationChannel(e.key, all).channel === 'telegram';
    }
    return true;
  });
  const first = keep.filter((e) => e.kind === 'standing' || e.kind === 'bucket');
  const rest = keep.filter((e) => !(e.kind === 'standing' || e.kind === 'bucket'));
  return [...first, ...rest].map((e) => {
    const description = e.description?.trim();
    return description ? { id: e.key, name: e.name, description } : { id: e.key, name: e.name };
  });
}

/** Ledger placement candidates → brain conversation candidates, minus one id. */
export function conversationCandidatesFromLedger(
  rows: ReadonlyArray<{ conversationId: string; goal: string; status: string; inflight: boolean; routedTo: string | null }>,
  excludeConversationId?: string,
): ConversationCandidate[] {
  return rows
    .filter((r) => r.conversationId !== excludeConversationId)
    .map((r) => ({ id: r.conversationId, goal: r.goal, status: r.status, inflight: r.inflight, routedTo: r.routedTo }));
}

/** The classifier's view of conversation candidates (goal capped). */
export function conversationCandidateViews(rows: readonly ConversationCandidate[], goalChars: number): PlacementCandidateView[] {
  return rows.map((r) => ({ id: r.id, goal: r.goal.slice(0, goalChars), status: r.status, inflight: r.inflight }));
}

/** T4: `<excerpt> | brain new_area` — evidence FIRST (consolidation tokenizes
 *  the first `|` segment), never a name (operator decision (c)). */
export function buildAreaProposalDetail(text: string): string {
  const excerpt = text.replace(/\s+/g, ' ').replace(/\|/g, '/').trim().slice(0, AREA_PROPOSAL_EXCERPT_CHARS);
  return `${excerpt} | ${AREA_PROPOSAL_REASON}`;
}

/**
 * The union answer → a realizable placement. Absent answer → none. A degraded
 * answer (absent choice / invalid target) or `current` → current when the item
 * has an origin, else none (the caller keeps its legacy path). A join/place
 * that points back at the origin is `current`. Splits validate, dedupe
 * (join by conversation, place by area, one bucket) and degrade below two.
 */
export function resolveBrainPlacement(
  answer: ClassifiedUnionPlacement | undefined,
  ctx: ResolveBrainPlacementCtx,
): BrainPlacement {
  if (answer === undefined) return { kind: 'none' };
  const fallback: BrainPlacement = ctx.hasOrigin ? { kind: 'current' } : { kind: 'none' };
  if (answer.absentChoice || answer.invalidTarget) return fallback;
  const byId = new Map(ctx.conversations.map((c) => [c.id, c] as const));
  const joinPart = (id: string): BrainPlacementPart | 'self' | undefined => {
    const c = byId.get(id);
    if (!c || c.routedTo === null || !TOPIC_KEY_RE.test(c.routedTo)) return undefined;
    if (id === ctx.originConversationId) return 'self';
    return { kind: 'join', conversationId: c.id, routedTo: c.routedTo };
  };
  const placePart = (key: string): BrainPlacementPart | 'self' | undefined => {
    if (!ctx.areaKeys.has(key)) return undefined;
    if (key === ctx.originKey) return 'self';
    return { kind: 'place', areaKey: key };
  };
  switch (answer.choice) {
    case 'current':
      return fallback;
    case 'new_area':
      return { kind: 'bucket' };
    case 'join': {
      const p = joinPart(answer.targets[0] ?? '');
      return p === undefined || p === 'self' ? fallback : p;
    }
    case 'place': {
      const p = placePart(answer.targets[0] ?? '');
      return p === undefined || p === 'self' ? fallback : p;
    }
    case 'split2':
    case 'split3': {
      const parts: BrainPlacementPart[] = [];
      const seen = new Set<string>();
      for (const t of answer.targets) {
        const p = t === 'new_area' ? ({ kind: 'bucket' } as const) : byId.has(t) ? joinPart(t) : placePart(t);
        if (p === undefined || p === 'self') continue;
        const key = p.kind === 'join' ? `join:${p.conversationId}` : p.kind === 'place' ? `place:${p.areaKey}` : 'bucket';
        if (seen.has(key)) continue;
        seen.add(key);
        parts.push(p);
      }
      if (parts.length === 0) return fallback;
      if (parts.length === 1) return parts[0];
      return { kind: 'split', parts };
    }
    default:
      return fallback;
  }
}
