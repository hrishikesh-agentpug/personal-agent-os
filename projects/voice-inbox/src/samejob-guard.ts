// Same-job guard (duplicate-goal refusal across pwa lane stores, 2026-10-18):
// pure duplicate-goal detection mirroring the telegram-bot's thread-dedup.ts
// (AI-232) exactly — same normalization, same minimum-containment length, and
// the same doctrine: no I/O, no module-level state, no fuzzy/semantic
// matching. A false positive here silently cancels legitimate parallel work
// (the caller cancels the NEW record on a match), so containment is trusted
// only above SAME_JOB_MIN_NORMALIZED_CHARS and everything else fails toward
// "not the same job".

/** Minimum normalized length before a containment (substring) match is
 *  allowed. Mirrors the bot module's DEDUP_MIN_NORMALIZED_CHARS (24) so the
 *  two guards stay equally conservative. */
export const SAME_JOB_MIN_NORMALIZED_CHARS = 24;

/** Lowercase, drop every character outside [a-z0-9 ], collapse runs of
 *  whitespace to one space, trim. Deterministic and punctuation-insensitive;
 *  never fuzzy. Same normalization as thread-dedup.ts. */
export function normalizeGoal(goal: string): string {
  return goal
    .toLowerCase()
    .replace(/[^a-z0-9\s]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

/** Conservative same-job check between two goals. Pass 1: normalized
 *  equality. Pass 2 (only if pass 1 missed): one normalized string contains
 *  the other AND the SHORTER of the two is >= SAME_JOB_MIN_NORMALIZED_CHARS.
 *  Empty normalized input on either side returns false (an empty goal is
 *  never "the same job" as anything). Never throws. */
export function isSameJobGoal(a: string, b: string): boolean {
  const normalizedA = normalizeGoal(a);
  const normalizedB = normalizeGoal(b);
  if (normalizedA === '' || normalizedB === '') return false;
  if (normalizedA === normalizedB) return true;
  const shorter = Math.min(normalizedA.length, normalizedB.length);
  if (shorter < SAME_JOB_MIN_NORMALIZED_CHARS) return false;
  return normalizedA.includes(normalizedB) || normalizedB.includes(normalizedA);
}
