/**
 * The alert dedup store — path, record format and escalation math.
 *
 * Extracted (2026-11-17, operator card-noise wave Fix B) from the mechanics
 * notify.ts has owned since 2026-08-23 so the PWA card door
 * (deliverOperatorOutput) can consult the SAME store without importing the
 * notify module (notify → operator-output is already an import edge; a
 * reverse edge would close a cycle). One store, one format, one escalation
 * ladder for BOTH legs:
 *
 *   ~/.pa/alert-state/<sha1(key).slice(0,16)>.json
 *   { "timestamp": "<ISO>", "key": "<raw>", "windowMs": <number>,
 *     "count": <number>, "bodyHash": "<sha1(normalizeAlertBodyForDedup(body)).slice(0,16)>" }
 *   (+ optional notify-only breaker fields `day` / `deliveredToday`, carried
 *   through unchanged by card-door writes — never clobbered.)
 *
 * Escalation: a confirmed repeat of an UNCHANGED body (same bodyHash) doubles
 * the dedup window per occurrence (base → 2x → 4x → … capped at
 * ESCALATION_CAP_MS/24h), tracked via `count`. A CHANGED body resets count to
 * 1 and the window to the caller's base. `timestamp` is anchored to the last
 * CONFIRMED delivery — suppression occurrences advance `count`/`windowMs`
 * (the card door counts them, Fix B) but never slide the anchor.
 *
 * RIDER (applied 2026-11-17, telegram-residue sweep item 5): notify.ts
 * re-points at these exports and deletes its private copies; the constants
 * are re-exported from notify for its existing importers. GC_MAX_AGE_MS (the
 * legacy-record GC fallback) also lives here now — it is a store-format
 * property (a file without windowMs lives at most this long), and the
 * alert-state-gc job reads it from this module directly.
 */

import { createHash } from 'crypto';
import { join } from 'path';
import { paHome } from '../paths.js';

export const DEFAULT_DEDUP_WINDOW_MS = 3_600_000; // 1 hour
export const ESCALATION_CAP_MS = 24 * 3_600_000;  // an unchanged alert never waits longer than a day
/** GC fallback for legacy store files that carry no `windowMs` (notify.ts
 *  gcAlertState reads it through the store; the alert-state-gc job imports
 *  it from here directly). */
export const GC_MAX_AGE_MS = 86_400_000; // 24 hours

export function alertStateDir(home: string = paHome()): string {
  return join(home, 'alert-state');
}

export function dedupFilePath(key: string, home: string = paHome()): string {
  const hash = createHash('sha1').update(key).digest('hex').slice(0, 16);
  return join(alertStateDir(home), `${hash}.json`);
}

/**
 * Strips per-run volatile fragments so a repeat failure whose body differs only
 * by run detail hashes identically (2026-11-17, WP-N: `Duration: 6.4s` made
 * every repeat of "Skill failed: reminders" look like a changed body). Removes:
 * `Duration: <n>(ms|s|m|min)` tokens, `_Ref: s-<12hex>_` ref lines, ISO-8601
 * timestamps, `pid[ =:]<digits>` / `PID <digits>`; then collapses whitespace.
 * Changed error text survives untouched, so it still hashes differently.
 */
export function normalizeAlertBodyForDedup(body: string): string {
  return String(body ?? '')
    .replace(/_Ref:\s*s-[0-9a-f]{12}_/gi, ' ')
    .replace(/\bDuration:\s*\d+(?:\.\d+)?\s*(?:ms|min|m|s)\b/gi, ' ')
    .replace(/\d{4}-\d{2}-\d{2}[T ]\d{2}:\d{2}(?::\d{2}(?:\.\d+)?)?(?:Z|[+-]\d{2}:?\d{2})?/g, ' ')
    .replace(/\bpid[ =:]\s*\d+/gi, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

export function bodyHashOf(body: string): string {
  return createHash('sha1').update(normalizeAlertBodyForDedup(body)).digest('hex').slice(0, 16);
}

/** Doubles baseMs per confirmed repeat of an unchanged body (count-1 doublings),
 *  capped at ESCALATION_CAP_MS so no dedup record outlives its GC entitlement. */
export function escalatedWindowMs(baseMs: number, count: number): number {
  return Math.min(baseMs * Math.pow(2, Math.max(0, count - 1)), ESCALATION_CAP_MS);
}
