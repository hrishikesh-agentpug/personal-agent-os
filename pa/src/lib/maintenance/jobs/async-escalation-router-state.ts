/**
 * async-escalation-router-state — the escalation router's dedup store
 * (async-work-visibility WP-4, SPEC §5.4).
 *
 * `~/.pa/async-escalation-router-state.json`, one flat map:
 *
 *     { "01-lane-filelock:14-transcription-resilience": "2026-10-28T17:47:05.000Z" }
 *
 * Key = the escalation's dedup key (SPEC §5.2 step 3); value = the ISO instant
 * the delivery was ATTEMPTED. A re-escalation of the same key inside the 24 h
 * window is a no-op; past it the key has been pruned and the escalation
 * delivers again.
 *
 * Why this is its own module (the SPEC leaves the choice to the builder): the
 * tolerant read / windowed prune / atomic rewrite triple is the part worth
 * testing on its own — a corrupt or half-written dedup store must degrade to
 * "deliver again", never to "suppress forever" — and the router job's own
 * tests stay about routing, not about JSON parsing. The repo's convention for
 * a small single-purpose state file with its own read/write/prune cycle is a
 * sibling module (delivery-dlq.ts, rate-limits.ts), not an inline block.
 *
 * Frozen behaviours:
 *  - A missing file reads as empty, never an error (the first run of a fresh
 *    install).
 *  - A corrupt file reads as empty + `corrupt: true`, and the caller then
 *    REWRITES it — the dedup store holds only delivery timestamps, so the
 *    worst case of losing it is one duplicate card, while the worst case of
 *    trusting a half-parsed one is a permanently suppressed escalation.
 *  - An entry whose value is not a parseable timestamp is DROPPED, for the
 *    same reason and in the same direction: `now - NaN > retention` is false,
 *    so keeping it would suppress that escalation forever.
 *  - Writes are atomic (unique tmp sibling + rename), the repo's idiom — a
 *    fixed tmp path races a concurrent writer on Windows.
 */

import { randomBytes } from 'node:crypto';
import { mkdirSync, readFileSync, renameSync, unlinkSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { paHome } from '../../../paths.js';

/** SPEC §5.4: 24 h. Past it a re-escalation is a new delivery. */
export const ESCALATION_DEDUP_RETENTION_MS = 24 * 60 * 60 * 1000;

export interface EscalationDedupRead {
  /** dedup key -> ISO instant of the delivery attempt. */
  entries: Record<string, string>;
  /** True when the file existed but could not be read as a JSON object. */
  corrupt: boolean;
}

/** Resolved at CALL time, never import time — PA_HOME is a per-test/per-process
 *  override (the RetentionTarget convention in ../types.ts). */
export function escalationStatePath(): string {
  return join(paHome(), 'async-escalation-router-state.json');
}

function isPlainRecord(v: unknown): v is Record<string, unknown> {
  return typeof v === 'object' && v !== null && !Array.isArray(v);
}

/** Tolerant read. Never throws. See the header for the two fail-open rules. */
export function readEscalationDedup(path: string): EscalationDedupRead {
  let text: string;
  try {
    text = readFileSync(path, 'utf8');
  } catch {
    return { entries: {}, corrupt: false }; // missing/unreadable — first run
  }
  if (text.trim() === '') return { entries: {}, corrupt: false };
  // A hand-edited or PowerShell-written file may carry a UTF-8 BOM, which
  // JSON.parse rejects as a leading character — that would read as corrupt and
  // re-deliver every live escalation on a file that is actually fine.
  const body = text.replace(/^﻿/, '');
  let parsed: unknown;
  try {
    parsed = JSON.parse(body);
  } catch {
    return { entries: {}, corrupt: true };
  }
  if (!isPlainRecord(parsed)) return { entries: {}, corrupt: true };
  const entries: Record<string, string> = {};
  for (const [key, value] of Object.entries(parsed)) {
    if (key === '' || typeof value !== 'string') continue;
    if (!Number.isFinite(Date.parse(value))) continue; // see header: dropped, never kept
    entries[key] = value;
  }
  return { entries, corrupt: false };
}

/**
 * Drop entries older than `retentionMs`. Pure — returns a new map plus the keys
 * it removed, so the caller decides whether the file needs rewriting.
 */
export function pruneEscalationDedup(
  entries: Record<string, string>,
  now: number,
  retentionMs: number = ESCALATION_DEDUP_RETENTION_MS,
): { entries: Record<string, string>; pruned: string[] } {
  const kept: Record<string, string> = {};
  const pruned: string[] = [];
  for (const [key, value] of Object.entries(entries)) {
    const at = Date.parse(value);
    // Unparseable values cannot reach here (readEscalationDedup drops them),
    // but this function is exported and may be handed a hand-built map.
    if (!Number.isFinite(at) || now - at > retentionMs) {
      pruned.push(key);
      continue;
    }
    kept[key] = value;
  }
  return { entries: kept, pruned };
}

/** Atomic whole-file write (unique tmp sibling + rename). Throws on failure —
 *  the caller logs and leaves the previous file in place. */
export function writeEscalationDedup(path: string, entries: Record<string, string>): void {
  mkdirSync(dirname(path), { recursive: true });
  const tmp = `${path}.${process.pid.toString(36)}-${randomBytes(3).toString('hex')}.tmp`;
  try {
    writeFileSync(tmp, `${JSON.stringify(entries, null, 2)}\n`, 'utf8');
    renameSync(tmp, path);
  } catch (err) {
    try {
      unlinkSync(tmp);
    } catch {
      /* the tmp never existed, or is already gone */
    }
    throw err;
  }
}
