/**
 * Tenant-partitioned lane thread-store keys (member-tenant leak-fence wave,
 * WP-2, 2026-11-18; spec `plans/2026-11-18-member-tenant-leak-SPEC.md` §3.1).
 *
 * ONE pure helper applied at every site that turns a routing key into a
 * thread-store key:
 *
 * - Operator-class turns keep the bare `0_<seq>` key BYTE-IDENTICAL — store
 *   file, workdir, resource, env, prompt sections are all unchanged.
 * - Member-class turns derive `0_<seq>.t-<tenantId>`: own store file, own
 *   workdir, own sessions/lineage/steer/followups.
 * - The suffixed key IS the downstream role marker (`isMemberLaneStoreKey`) —
 *   no tenant threading through dispatch bags.
 * - Ledger `routed_to` is NEVER suffixed (digest queries, decision lines and
 *   the topic-names registry keep the raw routing key).
 */

/** The routing-key grammar (`<chatId>_<threadId>`); a suffixed store key is
 *  NOT a routing key. This is the parse grammar for every ledger
 *  `routed_to`-shaped value — unchanged by this wave. */
export const LANE_ROUTING_KEY_RE = /^-?\d+_\d+$/;

/** The store-key grammar: a routing key with an OPTIONAL member suffix
 *  (`0_5.t-1700000000001`). Consumers that parse lane STORE keys widen to
 *  this; consumers that parse `routed_to` stay on LANE_ROUTING_KEY_RE. */
export const PWA_LANE_STORE_KEY_RE = /^-?\d+_\d+(\.t-\d+)?$/;

/** The INBOX-lane store-key grammar: chat-0 anchored. The fallback's
 *  lane-owned guard and the lane-threads store-path guard are chat-0 checks
 *  (`/^0_\d+$/` at HEAD) — widening them to the full PWA_LANE_STORE_KEY_RE
 *  would also route negative-chat TELEGRAM topics (a real grammar shape) into
 *  the pwa-lane branch. The spec's `:1216` widening is chat-0 anchored
 *  (`/^(0_\d+)(\.t-\d+)?$/`); this constant is that shape, shared by both
 *  guards so the two never drift. */
export const PWA_INBOX_LANE_STORE_KEY_RE = /^0_\d+(\.t-\d+)?$/;

export function isLaneRoutingKey(key: string): boolean {
  return LANE_ROUTING_KEY_RE.test(key);
}

/** `0_5` + `t-1700000000001` → `0_5.t-1700000000001`. Plain concatenation —
 *  the tenant id carries its own `t-` prefix. */
export function memberLaneStoreKey(routingKey: string, tenantId: string): string {
  return `${routingKey}.${tenantId}`;
}

export function isMemberLaneStoreKey(key: string): boolean {
  return /^-?\d+_\d+\.t-\d+$/.test(key);
}

/** Strips a `.t-<id>` suffix; identity when the key is unsuffixed. */
export function routingKeyOfStoreKey(storeKey: string): string {
  const m = /^(-?\d+_\d+)\.t-\d+$/.exec(storeKey);
  return m ? m[1] : storeKey;
}

/** The ONE derivation: a truthy tenant id on a non-operator turn derives the
 *  member store key; EVERYTHING else (operator role, absent tenant id — the
 *  legacy/operator default) returns the routing key UNCHANGED. */
export function laneStoreKeyFor(
  routingKey: string,
  tenantId: string | null | undefined,
  isOperatorRole: boolean
): string {
  if (tenantId && !isOperatorRole) return memberLaneStoreKey(routingKey, tenantId);
  return routingKey;
}
