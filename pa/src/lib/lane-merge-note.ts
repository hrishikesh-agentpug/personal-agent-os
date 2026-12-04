/**
 * One-time lane merge note (lane librarian wave `libn`, WP-L1, SPEC §2.2,
 * 2026-11-18): when a dead topic key delivers through its arm-0
 * `merged_into` successor, the card body carries ONE suffix line naming the
 * dead lane, and a per-dead-key marker in
 * `<paHome>/voice-inbox/lane-merge-notes.json` (`{"version":1,"noted":{<deadKey>:
 * <iso8601>}}`) keeps it one-time. The marker is written only after a
 * confirmed card (sent OR duplicate-deliverable) — a failed card writes
 * nothing, so the next delivery re-attaches the note. All reads/writes are
 * tolerant and never throw: a missing or corrupt store reads as an empty
 * noted-set (a lost marker costs one repeated note — harmless), and a
 * failed write logs a warn.
 */
import { readFileSync } from 'node:fs';
import { mkdir, readFile, rename, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { paHome } from '../paths.js';
import { log } from './log.js';

const MODULE = 'lane-merge-note';

/** The exact one-time note text (SPEC §2.2 single source). `<deadName>` is
 *  the dead row's frozen name. */
export function mergeNoteSuffix(deadName: string): string {
  return `\n\nThis lane now also receives messages that were previously filed under "${deadName}".`;
}

/** The dedup store path: `<paHome>/voice-inbox/lane-merge-notes.json`. */
export function laneMergeNotePath(paHomeDir?: string): string {
  return join(paHomeDir ?? paHome(), 'voice-inbox', 'lane-merge-notes.json');
}

function parseNoted(raw: string): Record<string, string> {
  try {
    const doc = JSON.parse(raw) as { noted?: unknown };
    const noted = doc?.noted;
    if (!noted || typeof noted !== 'object' || Array.isArray(noted)) return {};
    return noted as Record<string, string>;
  } catch {
    return {};
  }
}

/** The noted dead-key set (tolerant: missing/corrupt store ⇒ empty set).
 *  Synchronous — the delivery hot path consults it inline; the writer below
 *  stays async (tmp+rename). */
export function readNotedKeys(paHomeDir?: string): Set<string> {
  try {
    return new Set(Object.keys(parseNoted(readFileSync(laneMergeNotePath(paHomeDir), 'utf8'))));
  } catch {
    return new Set();
  }
}

/** Mark a dead key as noted (read-merge-write, tmp+rename, never throws).
 *  Call only after a confirmed card — the marker must never precede the
 *  delivery it certifies. */
export async function markNoted(deadKey: string, paHomeDir?: string, nowIso?: string): Promise<void> {
  try {
    const path = laneMergeNotePath(paHomeDir);
    let noted: Record<string, string>;
    try {
      noted = parseNoted(await readFile(path, 'utf8'));
    } catch {
      noted = {};
    }
    noted[deadKey] = nowIso ?? new Date().toISOString();
    await mkdir(join(path, '..'), { recursive: true });
    const tmp = `${path}.${process.pid}.${Date.now()}.tmp`;
    await writeFile(tmp, JSON.stringify({ version: 1, noted }), 'utf8');
    await rename(tmp, path);
  } catch (e) {
    // Never-throws door contract: a store write failure costs at most one
    // repeated note on the next delivery — log and move on.
    log('warn', MODULE, 'lane merge-note store write failed', { error: (e as Error).message });
  }
}
