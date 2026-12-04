// Chase-up detector (WP-3, vi-visibility wave 2026-10-15; filler tolerance
// WP-G8, 2026-11-10): a status-shaped turn ("status", "any update", ...) joins
// a conversation and forces a progress report - it never supersedes-cancels
// anything. The match is exact after normalization (lowercase, punctuation
// stripped, whitespace collapsed) against the pinned list below, OR exact
// after dropping the filler words in CHASE_FILLER_RE ("Where are we on this
// now?"). NEVER substring matching ("update my calendar" must not match).
// Bare "update"/"updates" count only when sent exactly that way: with filler
// stripped, "Update now" is an instruction, not a chase. Matching normalizes
// BOTH sides, so the apostrophe spellings stay honest. The twins are python
// is_status_chase_text in scripts/route_task.py and pa
// src/lib/model-router/glance.ts; they are held to one set by
// chase-twins.test.ts (shared fixture tests/fixtures/status-chase-cases.json)
// and the phrase list by sync-twins.test.ts. Extend all copies in one commit.
export const STATUS_CHASE_PHRASES: readonly string[] = [
  "status",
  "status update",
  "any update",
  "any updates",
  "update",
  "updates",
  "progress",
  "progress report",
  "where are we",
  "where are we on this",
  "what is happening",
  "what's happening",
  "whats happening",
  "whats the status",
  "what's the status",
  "is it stuck",
  "is it still running",
  "stuck",
  "still working",
  "still running",
  "still there",
  "you there",
  "hello",
  "how is it going",
  "how's it going",
];

const STATUS_CHASE_PHRASES_NORMALIZED: ReadonlySet<string> = new Set(
  STATUS_CHASE_PHRASES.map((phrase) => normalizeChaseText(phrase)),
);

function normalizeChaseText(text: string): string {
  return text.toLowerCase().replace(/[^a-z0-9\s]/g, "").trim().replace(/\s+/g, " ");
}

/** Filler words dropped before the second match attempt. ONE text across the
 *  twins (chase-twins.test.ts CT3). Carries the g flag: only ever .replace. */
export const CHASE_FILLER_RE = /\b(?:by the way|right now|now|btw|then|again|currently|please|so|ok|okay|hey|just)\b/g;
/** Phrases that match ONLY exactly (never after filler stripping). */
export const CHASE_EXACT_ONLY: readonly string[] = ["update", "updates"];

export function isStatusChaseText(text: string | null | undefined): boolean {
  if (!text) return false;
  const norm = normalizeChaseText(text);
  if (STATUS_CHASE_PHRASES_NORMALIZED.has(norm)) return true;
  const stripped = norm.replace(CHASE_FILLER_RE, " ").replace(/\s+/g, " ").trim();
  return stripped !== "" && !CHASE_EXACT_ONLY.includes(stripped) && STATUS_CHASE_PHRASES_NORMALIZED.has(stripped);
}
