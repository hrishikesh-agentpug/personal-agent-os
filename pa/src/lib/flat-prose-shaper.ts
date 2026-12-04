/**
 * Flat-prose reshaper for the pwa card transport (2026-09-28, DLQ-storm
 * follow-up, incident: `~/.pa/voice-inbox/delivery-dlq.jsonl` "Account
 * transfers" card).
 *
 * `projects/voice-inbox/scripts/task_complete.py`'s `flat_prose_refusal`
 * guard refuses a long `--summary`/`--long` body that carries no blank-line
 * paragraph break, heading, bullet, bold, table line, or >=2 numbered items
 * (`FLAT_PROSE_MAX_CHARS` = 300; see that file's own comment for the full
 * rationale). `defaultPwaCardTransport`'s old retry wrapped every line with
 * `> ` — that adds NO blank line, so a genuinely one-paragraph body could
 * NEVER pass the guard and just quarantined forever (the 2026-09-28 storm
 * incident's root cause for the example-work-platform/Account-transfers cards).
 *
 * `shapeFlatProseBody` is the fix: when (and only when) a body would fail
 * the guard, it reflows the SAME text into multiple paragraphs separated by
 * blank lines, breaking at the strongest available natural boundary
 * (sentence end, clause dash/semicolon, else a word boundary near the
 * midpoint as a last resort that still never touches a word). It never
 * deletes or rewrites a word, and it is a no-op whenever the body already
 * passes the guard (short bodies, and bodies that already carry structure —
 * lists, headings, bold, tables — are returned byte-identical).
 *
 * `needsFlatProseShaping` mirrors `task_complete.py`'s `flat_prose_refusal`
 * predicate byte-for-byte in spirit (same threshold, same structural
 * markers). Python owns the canonical rule — `FLAT_PROSE_MAX_CHARS` here is
 * a pinned copy, not a re-derivation; `pa/tests/flat-prose-shaper.test.ts`'s
 * parity case runs the REAL task_complete.py against real DLQ bodies to
 * catch drift between the two copies.
 */

/** Pinned copy of task_complete.py's FLAT_PROSE_MAX_CHARS — keep byte-equal
 *  to that file's constant; the parity test in
 *  pa/tests/flat-prose-shaper.test.ts fails if the two ever diverge. */
export const FLAT_PROSE_MAX_CHARS = 300;

// Mirrors task_complete.py's _LINE_START_RICH_RE / _LINE_START_TABLE_RE.
const LINE_START_RICH_RE = /^(?:#{1,6}\s|[-*•]\s|\d{1,3}[.)]\s)/;
const LINE_START_TABLE_RE = /^\|.*\|\s*$/;
const NUMBERED_ITEM_RE = /^\d{1,3}[.)]\s/;

/**
 * True when `text` would trip task_complete.py's flat-prose guard (i.e. the
 * card transport must reshape it before handing it to `--long`/`--summary`).
 * Mirrors `flat_prose_refusal`'s control flow exactly, minus the message.
 */
export function needsFlatProseShaping(text: string | null | undefined): boolean {
  const raw = text ?? '';
  if (raw.length <= FLAT_PROSE_MAX_CHARS) return false;
  const normalized = raw.replace(/\r\n/g, '\n');
  // The renderer's own paragraph rule is /\n\s*\n/ — whitespace-only
  // separator lines count as structure here too.
  if (/\n\s*\n/.test(normalized)) return false;
  let numberedMarks = 0;
  for (const line of normalized.split('\n')) {
    const stripped = line.trim();
    if (LINE_START_RICH_RE.test(stripped)) {
      if (NUMBERED_ITEM_RE.test(stripped)) {
        numberedMarks++;
        if (numberedMarks >= 2) return false;
      } else {
        return false;
      }
    } else if (LINE_START_TABLE_RE.test(stripped) || stripped.includes('**')) {
      return false;
    }
  }
  return true;
}

/** Split `text` right after every match of `breakRe` (a regex matching a
 *  run of whitespace to collapse into a paragraph break), keeping every
 *  non-whitespace character — only whitespace is ever removed/replaced. */
function splitAtWhitespaceBreaks(text: string, breakRe: RegExp): string[] {
  const parts = text.split(breakRe).map((p) => p.trim()).filter((p) => p.length > 0);
  return parts;
}

/** Clause-level fallback: break at a semicolon or an em/en-dash-delimited
 *  clause boundary, re-attaching the dash to the FOLLOWING paragraph so no
 *  character is dropped (only the surrounding whitespace is reflowed). */
function splitAtClauseBreaks(text: string): string[] {
  const pieces = text.split(/\s+([—–]|--)\s+/);
  if (pieces.length < 2) return [text];
  const paragraphs: string[] = [];
  let i = 0;
  while (i < pieces.length) {
    const piece = pieces[i].trim();
    if (i === 0) {
      paragraphs.push(piece);
    } else {
      // pieces[i] here is the captured dash from the split above; the actual
      // clause text is pieces[i + 1].
      const dash = piece;
      const clause = (pieces[i + 1] ?? '').trim();
      paragraphs.push(clause.length > 0 ? `${dash} ${clause}` : dash);
      i++; // consume the clause piece too
    }
    i++;
  }
  return paragraphs.filter((p) => p.length > 0);
}

/** Last-resort fallback: split once at the whitespace nearest the string's
 *  midpoint. Never touches a word — it only turns one space into a blank
 *  line — so it is always available and always word-preserving. Returns the
 *  original single-element array when there is no whitespace to split on
 *  (a single unbroken token, which no real card body is). */
function splitAtMidpoint(text: string): string[] {
  const mid = Math.floor(text.length / 2);
  let best = -1;
  let bestDist = Infinity;
  for (let i = 0; i < text.length; i++) {
    if (/\s/.test(text[i])) {
      const dist = Math.abs(i - mid);
      if (dist < bestDist) {
        bestDist = dist;
        best = i;
      }
    }
  }
  if (best === -1) return [text];
  return [text.slice(0, best).trim(), text.slice(best + 1).trim()].filter((p) => p.length > 0);
}

/**
 * Reshape `body` into blank-line-separated paragraphs so it satisfies
 * task_complete.py's flat-prose guard, preserving every word (and any
 * existing list/markdown — those bodies already pass the guard and come
 * back byte-identical, untouched). No-op when the guard already passes.
 */
export function shapeFlatProseBody(body: string): string {
  if (!needsFlatProseShaping(body)) return body;

  // Tier 1: sentence-ending punctuation (., !, ?, ;) followed by whitespace.
  let paragraphs = splitAtWhitespaceBreaks(body, /(?<=[.!?;])\s+(?=\S)/g);
  // Tier 2: clause-level dash/semicolon breaks, when sentence breaks alone
  // did not produce more than one paragraph (e.g. one long single-sentence
  // body joined by an em dash — the real "Account transfers" card).
  if (paragraphs.length < 2) {
    paragraphs = splitAtClauseBreaks(body);
  }
  // Tier 3: guaranteed midpoint split — always available, never touches a
  // word, used only when neither natural boundary above applied.
  if (paragraphs.length < 2) {
    paragraphs = splitAtMidpoint(body);
  }

  let shaped = paragraphs.join('\n\n');
  // Defensive re-check: if the shaped text still somehow trips the guard
  // (e.g. an already-blank-line-joined tier produced a run that itself
  // reads as >300 chars with a stray rich marker upstream), fall back to
  // the guaranteed midpoint split of the ORIGINAL body one more time.
  if (needsFlatProseShaping(shaped)) {
    shaped = splitAtMidpoint(body).join('\n\n');
  }
  return shaped;
}
