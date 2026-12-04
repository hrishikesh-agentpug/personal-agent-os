/**
 * voice-inbox-entries (channel wave W2, 2026-09-26) — the pa-side home of
 * the shared route-entry constants the voice-inbox drains and steer paths on
 * BOTH channels need: the task-id extractor (moved from the bot's
 * `pending-dispatches.ts`), the steer prefixes/deadline (moved from the
 * bot's `voice-inbox-steer.ts`), the inbox-entry prefix (re-exported from
 * `route-queue-drain.ts`, its new owner), and the closed pwa-lane resource
 * grammar. The bot modules re-export from here so every existing import
 * path keeps working unchanged.
 */

export { VOICE_INBOX_ENTRY_PREFIX } from './route-queue-drain.js';

/** Task ids named by an injection text. Both inbox texts open
 *  `[Voice inbox task vi-…]` and the target text `[Voice task vi-… routed …]`;
 *  a batched prompt can name several. */
export const VOICE_INBOX_TASK_RE = /\[Voice(?: inbox)? task (vi-[0-9a-f]{12})(?=[\]\s])/g;

/** De-duplicated task ids named by an injection text, in first-seen order. */
export function extractVoiceInboxTaskIds(text: string): string[] {
  const seen = new Set<string>();
  const out: string[] = [];
  for (const m of text.matchAll(VOICE_INBOX_TASK_RE)) {
    const id = m[1];
    if (!seen.has(id)) {
      seen.add(id);
      out.push(id);
    }
  }
  return out;
}

/** De-duplicated task ids named by an injection text, in first-seen order —
 *  the bot's `taskIdsInText` twin (defensive lastIndex reset before a
 *  stateful matchAll scan; verbatim from voice-inbox-steer.ts). */
export function taskIdsInText(text: string): string[] {
  VOICE_INBOX_TASK_RE.lastIndex = 0;
  const seen = new Set<string>();
  const out: string[] = [];
  for (const m of text.matchAll(VOICE_INBOX_TASK_RE)) {
    const id = m[1];
    if (!seen.has(id)) {
      seen.add(id);
      out.push(id);
    }
  }
  return out;
}

export const STEER_PREFIX_INTERRUPT =
  '[Course correction from the operator. This supersedes the instruction you are working on wherever the two conflict; keep whatever you have already finished that still applies.] ';
export const STEER_PREFIX_QUEUE =
  '[Additional instruction from the operator. Finish the step you are on, then handle this as well.] ';
export const STEER_PREFIX_FOLD =
  '[The operator added this to the same request before it started. Do both, in this order.] ';

export const STEER_MESSAGE_MAX = 4000;
export const VOICE_INBOX_STEER_DEADLINE_MS = 10 * 60 * 1000;
export const STEER_REJECTED_PREFIX = '\n\n_(steer rejected:';

export function steerPrefixFor(mode: 'queue' | 'interrupt'): string {
  return mode === 'interrupt' ? STEER_PREFIX_INTERRUPT : STEER_PREFIX_QUEUE;
}

/** Contract v8 (lean steer admission, 2026-11-08): the steer line's `lean_text`
 *  when it can ride ONE queued input, else undefined. The real consumer limit
 *  is `queueThreadInput` (thread-store.ts: trimmed 1..4000 chars), which every
 *  resume arm (telegram thread lane, pwa thread-store append / wake / resume
 *  fold) goes through; `STEER_MESSAGE_MAX` mirrors it. */
export function steerLeanText(entry: { lean_text?: unknown }): string | undefined {
  const lean = entry.lean_text;
  if (typeof lean !== 'string') return undefined;
  const len = lean.trim().length;
  return len >= 1 && len <= STEER_MESSAGE_MAX ? lean : undefined;
}

/** The framed payload a queued-input steer really delivers: the steer prefix +
 *  the lean payload (resuming an existing session never needs the cold
 *  packaging), else the cold `text`. Admission measures THIS, never the cold
 *  `entry.text` alone. */
export function steerQueuedText(mode: 'queue' | 'interrupt', entry: { text: string; lean_text?: unknown }): string {
  const prefix = steerPrefixFor(mode);
  const lean = steerLeanText(entry);
  // The cap applies to the FRAMED message (prefix + payload), so a lean that
  // fits the band alone but not once prefixed must not displace a cold text
  // that does fit (the writer sizes the cold steer text for prefix + text <=
  // STEER_MESSAGE_MAX; the lean carries the UNCLAMPED request, 2026-11-09).
  if (lean !== undefined && prefix.length + lean.length <= STEER_MESSAGE_MAX) return prefix + lean;
  return prefix + entry.text;
}

/** A line whose age cannot be known (absent/unparseable `ts`) must not be
 *  held forever, so it counts as past the deadline (D10). */
export function isPastSteerDeadline(entryTs: string | undefined, now: number = Date.now()): boolean {
  if (!entryTs) return true;
  const ts = Date.parse(entryTs);
  if (Number.isNaN(ts)) return true;
  return now - ts > VOICE_INBOX_STEER_DEADLINE_MS;
}

/** Closed pwa-lane resource grammar (channel wave W2): `pwa-<chatId>_<threadId>-th<n>` —
 *  the voice-inbox engine's per-lane dispatch resources. Exact-shape match,
 *  never a prefix, so `pwa-<key>` bookkeeping resources and `topic-*`
 *  telegram resources are structurally unreachable from a lane match.
 *  member-tenant leak fence (WP-3, 2026-11-18, spec §6 WP-3.4 / §3.6): the
 *  key group gains the OPTIONAL member suffix (`0_5.t-<tenantId>`) with
 *  capture arity UNCHANGED — `${m[1]}_${m[2]}` compositions still yield the
 *  (now store) key. Without the widening a suffixed member resource never
 *  parses and every resource-derived path (steer-by-resource, kill) silently
 *  degrades. */
export const PWA_LANE_RESOURCE_RE = /^pwa-(-?\d+)_(\d+(?:\.t-\d+)?)-th(\d+)$/;
