/**
 * Voice-inbox placement shape (2026-09-17; unified routing brain phase E,
 * 2026-09-29). The TypeSafe typed routing judgment (voice_inbox_routing) that
 * lived here is retired: a received task is placed by the routing brain under
 * model_router block, else by the deterministic floor, both in
 * voice-inbox-typed-route-action.ts. What remains is the placement the action
 * hands route_task.py, the keyword-pin match and the reason cap. Reasons are
 * plain language (they render on the operator's card and in the destination's
 * injected `reason:`), name the topic, and stay within 300 chars.
 */

import type { RoutingDeclineCause } from './routing-provenance.js';

export const TYPED_ROUTING_REASON_MAX_CHARS = 300;

export type TypedRoutingRouteBasis =
  | 'keyword'
  | 'continuation-known'
  | 'brain-join'
  | 'brain-place'
  | 'brain-bucket'
  | 'brain-continuation'
  | 'brain-keyword'
  | 'brain-floor'
  | 'fork'
  | 'brain-fork';

/** Every placement is a route (phase E: the placement path never asks
 *  route_task.py to mint a topic). A Glance-answered ping never reaches this
 *  type at all: the continuation-arm hook completes it and returns before a
 *  placement is consulted (brief 01-glance-core). */
export interface TypedRoutingPlacement {
  kind: 'route';
  topicKey: string;
  continues?: string;
  reason: string;
  basis: TypedRoutingRouteBasis;
  /** Unified routing brain phase B: the serialized BrainCarry handed to
   *  route_task.py --decision-json (the destination then never re-asks). */
  carryJson?: string;
  /** Router-decline logging (2026-10-16): when the floor placed this item
   *  because the brain produced no judgment, WHY — handed to route_task.py
   *  --router-decline and recorded on the ledger row (tasks.router_decline). */
  decline?: RoutingDeclineCause;
  /** D2 (2026-10-25): a close-call brain-join that placed as a NEW conversation
   *  rather than rebinding the existing one — handed to route_task.py --close-call. */
  closeCall?: boolean;
}

/** First keyword-table entry contained (case-insensitively) in the request. */
export function matchKeywordPin(
  requestText: string,
  keywordTopics: Record<string, string>
): { keyword: string; topicKey: string } | undefined {
  const lower = requestText.toLowerCase();
  for (const [keyword, topicKey] of Object.entries(keywordTopics)) {
    if (keyword && lower.includes(keyword)) return { keyword, topicKey };
  }
  return undefined;
}

export function capReason(text: string): string {
  return text.length > TYPED_ROUTING_REASON_MAX_CHARS ? `${text.slice(0, TYPED_ROUTING_REASON_MAX_CHARS - 1)}…` : text;
}
