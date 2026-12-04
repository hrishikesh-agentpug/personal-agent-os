// Effort stickiness — score ratchet + hysteresis (SPEC
// plans/2026-09-22-effort-stickiness-SPEC.md). Effort behaves like the worker
// stickiness the router already has: hold the current level unless a change is
// genuinely required, because every effort change re-renders the worker's
// effort config into the prompt and busts the Anthropic prompt cache.
//
//   - Ratchet UP freely: high effort is a capability superset (a high-effort
//     worker can do easy work; going up is never wrong).
//   - Ratchet DOWN only on sustained evidence: `down_after_consecutive_lows`
//     consecutive prior raw needs-scores below the held level, then drop
//     DIRECTLY to the current need — one-level stepping was rejected because
//     each intermediate effort value is a different rendered config = a cache
//     bust per step.
//   - The ratcheted value is the SCORE (1-5), never the projected effort
//     string: strings differ per worker, the score is portable across worker
//     switches and re-projects onto the new worker's map.
//   - State = the shadow log (model-router-shadow.jsonl): already written per
//     routed turn with topicKey/store/score; the routed record also carries
//     `effortScore` (the score actually projected). Pre-feature lines lack
//     `effortScore` — their applied score is their raw `score`.
//
// Both exports are fail-open: the fold is pure, and the tail-reader NEVER
// throws — any I/O or parse failure yields [] which resolves 'fresh'
// (today's pre-feature behavior).

import { openSync, readSync, closeSync, fstatSync, type Stats } from 'node:fs';
import type { EffortScore } from '../../types.js';
import type { ContextStore } from './context-reader.js';

export type EffortMove = 'fresh' | 'up' | 'held' | 'down';

/** One prior shadow record as the fold consumes it: the raw needs `score`
 *  and (post-feature) the `effortScore` actually projected. */
export interface EffortHistoryEntry {
  score?: EffortScore;
  effortScore?: EffortScore;
}

/** Default tail-read budget: 256 KiB of the shadow log. */
const DEFAULT_TAIL_BYTES = 256 * 1024;

function asScore(v: unknown): EffortScore | undefined {
  return typeof v === 'number' && Number.isInteger(v) && v >= 1 && v <= 5
    ? (v as EffortScore)
    : undefined;
}

/**
 * Pure fold. `history` = newest-first prior records for this thread.
 *
 * Rule (exact, spec §Contract):
 *   h = history[0].effortScore ?? history[0].score  (the held level)
 *   no history            -> {effective: need, move 'fresh'}
 *   need > h              -> {effective: need, move 'up'}
 *   need < h AND >= k prior records AND each of the newest k prior raw
 *     `score`s is < h    -> {effective: need, move 'down'}  (straight to need)
 *   otherwise             -> {effective: h, move 'held'}   (need === h included)
 *
 * A score-less entry inside the newest k can never satisfy the down test —
 * fail-safe toward holding (over-provision beats thrash). An entry with no
 * usable score at all in position 0 yields no held level -> 'fresh'.
 */
export function resolveEffortMove(
  need: EffortScore,
  history: ReadonlyArray<EffortHistoryEntry>,
  downAfterConsecutiveLows: number,
): { effective: EffortScore; move: EffortMove } {
  const k = Math.max(1, Math.trunc(downAfterConsecutiveLows) || 1);
  const newest = history[0];
  if (!newest) return { effective: need, move: 'fresh' };
  const h = newest.effortScore ?? newest.score;
  if (h === undefined) return { effective: need, move: 'fresh' };
  if (need > h) return { effective: need, move: 'up' };
  if (need < h && history.length >= k) {
    let allLow = true;
    for (let i = 0; i < k; i++) {
      const s = history[i].score;
      if (s === undefined || s >= h) {
        allLow = false;
        break;
      }
    }
    if (allLow) return { effective: need, move: 'down' };
  }
  return { effective: h, move: 'held' };
}

/**
 * Tail-reader. Returns newest-first usable prior records for this thread —
 * at most `needLines` of them. A "usable" line parses, matches {topicKey,
 * store}, and carries a `score` in 1..5; `effortScore` is surfaced when
 * present and valid. NEVER throws: missing file, unreadable log, torn last
 * line or any parse failure degrade to [] / fewer records. Reads only the
 * last `tailBytes` of the file; a short tail is accepted as-is (no whole-file
 * rescan — the fail-open direction is 'fresh'/hold, never wrong).
 */
export function readEffortHistory(
  shadowPath: string,
  topicKey: string,
  store: ContextStore,
  needLines: number,
  tailBytes: number = DEFAULT_TAIL_BYTES,
): EffortHistoryEntry[] {
  try {
    if (!Number.isFinite(needLines) || needLines <= 0) return [];
    let fd: number | undefined;
    try {
      fd = openSync(shadowPath, 'r');
      const stats: Stats = fstatSync(fd);
      if (stats.size === 0) return [];
      const start = Math.max(0, stats.size - Math.max(0, Math.trunc(tailBytes)));
      const length = stats.size - start;
      const buf = Buffer.alloc(length);
      let off = 0;
      while (off < length) {
        const n = readSync(fd, buf, off, length - off, start + off);
        if (n <= 0) break;
        off += n;
      }
      const lines = buf.toString('utf8', 0, off).split('\n');
      // A mid-file slice usually starts inside a line — drop the partial
      // first line. But when start lands exactly on a line start (the byte
      // before it is '\n'), the first slice line is complete and stays.
      if (start > 0) {
        const prev = Buffer.alloc(1);
        const n = readSync(fd, prev, 0, 1, start - 1);
        if (!(n === 1 && prev[0] === 0x0a)) lines.shift();
      }
      const out: EffortHistoryEntry[] = [];
      for (let i = lines.length - 1; i >= 0 && out.length < needLines; i--) {
        const line = lines[i];
        if (line.trim() === '') continue;
        const rec = parseUsableLine(line, topicKey, store);
        if (rec) out.push(rec);
      }
      return out;
    } finally {
      try {
        if (fd !== undefined) closeSync(fd);
      } catch {
        /* already closed or never opened */
      }
    }
  } catch {
    return [];
  }
}

/** Parse one shadow line; undefined when unusable (unparseable, wrong
 *  thread, or no valid `score`). */
function parseUsableLine(
  line: string,
  topicKey: string,
  store: ContextStore,
): EffortHistoryEntry | undefined {
  try {
    const rec = JSON.parse(line) as { topicKey?: unknown; store?: unknown; score?: unknown; effortScore?: unknown };
    if (rec.topicKey !== topicKey || rec.store !== store) return undefined;
    const score = asScore(rec.score);
    if (score === undefined) return undefined;
    const effortScore = asScore(rec.effortScore);
    return effortScore !== undefined ? { score, effortScore } : { score };
  } catch {
    return undefined;
  }
}
