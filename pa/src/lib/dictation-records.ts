/**
 * Dictation record IO (dictation-bubble wave, WP-2, 2026-11-02).
 *
 * Dictation is NOT a task: the phone uploads a clip, the server mints one
 * state-dir record, the transcription drain (voice-inbox-transcribe-drain.ts)
 * turns it into text, and the phone reads the text back. No ledger row, no
 * queue entry, no conversation, no topic thread — 30 utterances leave 30
 * short-lived objects, not 30 turns.
 *
 * The record contract (SPEC §2 D1) is the ONLY thing both packages share:
 *
 *   <PA_HOME>/voice-inbox/files/dictation/<id>/record.json   the record
 *   <PA_HOME>/voice-inbox/files/dictation/<id>/audio<ext>    the clip
 *
 * Key ORDER is pinned (sync-twin T-PIN with projects/voice-inbox's
 * src/dictation-store.ts): both sides write the same eleven keys in the same
 * order, and both test suites assert the literal list against the other's
 * source. States: pending -> transcribing -> done | failed. `failed` is legal
 * from `pending` or `transcribing`; terminal states are final. Writes are
 * atomic (temp sibling + rename in the same dir), so a record is never
 * observed half-written.
 *
 * The claim (SPEC §2 D3) IS the state flip pending -> transcribing: at v1
 * volume one record has exactly one writer per transition and the flip is
 * atomic, so no separate lock file is needed here. The drain additionally
 * takes the shared blackboard claim `voice-inbox-transcribe:dictation:<id>`
 * before flipping, which is what keeps two processes from racing the flip
 * for the same record across processes.
 *
 * WHO WRITES WHAT: the vi server mints the `pending` record (WP-1). This
 * module is the pa side — the drain's read scan, the claim flip and the
 * terminal write. The prune job (maintenance/registry.ts `dictation-prune`)
 * deletes terminal dirs after 24 h; that is the ONLY other writer, and it
 * never touches a non-terminal record.
 */

import {
  existsSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  renameSync,
  statSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs';
import { randomBytes } from 'node:crypto';
import { join } from 'node:path';
import { paHome } from '../paths.js';
import { log } from './log.js';

const MODULE = 'dictation-records';

/** The pinned record key ORDER (SPEC §2 D1 / T-PIN). Never reorder, never
 *  rename: projects/voice-inbox/src/dictation-store.ts carries the identical
 *  literal and both suites assert it against the other's source. */
export const DICTATION_RECORD_KEYS = ["v","id","tenant_id","state","created_at","updated_at","audio_ext","duration_ms","target_app","text","error"] as const;

/** The pinned state words (SPEC §2 D1 / T-PIN). One forward arrow per
 *  transition: pending -> transcribing -> done | failed. */
export const DICTATION_STATES = ["pending","transcribing","done","failed"] as const;

export type DictationState = (typeof DICTATION_STATES)[number];

export interface DictationRecord {
  v: 1;
  id: string;
  tenant_id: string;
  state: DictationState;
  created_at: string;
  updated_at: string;
  audio_ext: string;
  duration_ms: number | null;
  target_app: string | null;
  text: string | null;
  error: string | null;
}

/** One pending record a drain tick may attempt. */
export interface PendingDictation {
  id: string;
  created_at: string;
  audio_ext: string;
  target_app: string | null;
}

/** The dictation state dir. Resolved per call — PA_HOME is read at RUN time,
 *  never at import time (tests override it). */
export function dictationRoot(): string {
  return join(paHome(), 'voice-inbox', 'files', 'dictation');
}

export function dictationDir(dictationRootDir: string, id: string): string {
  return join(dictationRootDir, id);
}

export function dictationRecordPath(dictationRootDir: string, id: string): string {
  return join(dictationRootDir, id, 'record.json');
}

/** The audio file for a record: `audio<ext>` inside the record's own dir. */
export function dictationAudioPath(dictationRootDir: string, id: string, audioExt: string): string {
  return join(dictationRootDir, id, `audio${audioExt}`);
}

function errText(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

/** The record serializer. Builds the object in DICTATION_RECORD_KEYS order by
 *  construction, so the on-disk key order can never drift from the pin. */
function serializeRecord(rec: DictationRecord): string {
  return JSON.stringify({
    v: rec.v,
    id: rec.id,
    tenant_id: rec.tenant_id,
    state: rec.state,
    created_at: rec.created_at,
    updated_at: rec.updated_at,
    audio_ext: rec.audio_ext,
    duration_ms: rec.duration_ms,
    target_app: rec.target_app ?? null,
    text: rec.text,
    error: rec.error,
  });
}

/** Atomic same-dir write: temp sibling, then rename over the record. A crash
 *  mid-write leaves only a `*.tmp` stray, never a partial record; the `.tmp`
 *  suffix rides the repo's existing stale-tmp sweep convention. */
function writeRecordAtomic(path: string, rec: DictationRecord): void {
  const tmp = `${path}.${process.pid.toString(36)}-${randomBytes(3).toString('hex')}.tmp`;
  try {
    writeFileSync(tmp, `${serializeRecord(rec)}\n`, 'utf8');
    renameSync(tmp, path);
  } catch (err) {
    try {
      unlinkSync(tmp);
    } catch {
      /* nothing to clean up */
    }
    throw err;
  }
}

/** Shape validation for a parsed record. Returns undefined for anything that
 *  is not a well-formed D1 record — a wrong-shape file is NEVER claimed,
 *  completed or deleted (fail closed). */
export function parseDictationRecord(value: unknown): DictationRecord | undefined {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) return undefined;
  const o = value as Record<string, unknown>;
  if (o['v'] !== 1) return undefined;
  if (typeof o['id'] !== 'string' || o['id'].length === 0) return undefined;
  if (typeof o['tenant_id'] !== 'string') return undefined;
  if (typeof o['state'] !== 'string' || !(DICTATION_STATES as readonly string[]).includes(o['state'])) return undefined;
  if (typeof o['created_at'] !== 'string' || Number.isNaN(Date.parse(o['created_at']))) return undefined;
  if (typeof o['updated_at'] !== 'string' || Number.isNaN(Date.parse(o['updated_at']))) return undefined;
  if (typeof o['audio_ext'] !== 'string' || o['audio_ext'].length === 0) return undefined;
  const duration = o['duration_ms'];
  if (duration !== null && (typeof duration !== 'number' || !Number.isFinite(duration) || duration < 0)) return undefined;
  const targetApp = o['target_app'];
  if (targetApp !== undefined && targetApp !== null && typeof targetApp !== 'string') return undefined;
  const text = o['text'];
  if (text !== null && typeof text !== 'string') return undefined;
  const error = o['error'];
  if (error !== null && typeof error !== 'string') return undefined;
  // OLD records predate the key (2026-11-06 contract extension): a missing
  // target_app reads as null, never undefined, so downstream code is uniform.
  return { ...(o as unknown as DictationRecord), target_app: (targetApp ?? null) as string | null };
}

/** Read one record. undefined on a missing dir/file, a read error or a
 *  wrong-shape body (never throws). */
export function readDictationRecord(dictationRootDir: string, id: string): DictationRecord | undefined {
  let raw: string;
  try {
    raw = readFileSync(dictationRecordPath(dictationRootDir, id), 'utf8');
  } catch {
    return undefined;
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return undefined;
  }
  return parseDictationRecord(parsed);
}

/** Pending dictations, oldest `created_at` first, capped at `limit`. A
 *  corrupt or unreadable record is SKIPPED with a warn — one bad file can
 *  never crash a drain tick or hide the healthy records beside it. An absent
 *  dictation dir is silently empty (dictation is an optional feature). */
export function scanPendingDictations(dictationRootDir: string, limit: number): PendingDictation[] {
  let entries: string[];
  try {
    entries = readdirSync(dictationRootDir);
  } catch {
    return [];
  }

  const pending: PendingDictation[] = [];
  for (const id of entries) {
    const dir = join(dictationRootDir, id);
    try {
      if (!statSync(dir).isDirectory()) continue;
    } catch {
      continue; // vanished between readdir and stat
    }
    let raw: string;
    try {
      raw = readFileSync(join(dir, 'record.json'), 'utf8');
    } catch (err) {
      // No record.json is not corruption (a dir mid-upload, or a stray); a
      // readable-looking dir that fails to read IS worth a warn.
      if (existsSync(join(dir, 'record.json'))) {
        log('warn', MODULE, 'dictation-record-unreadable; skipped', { dictationId: id, error: errText(err) });
      }
      continue;
    }
    let parsed: unknown;
    try {
      parsed = JSON.parse(raw);
    } catch (err) {
      log('warn', MODULE, 'dictation-record-corrupt; skipped', { dictationId: id, error: errText(err) });
      continue;
    }
    const rec = parseDictationRecord(parsed);
    if (rec === undefined) {
      log('warn', MODULE, 'dictation-record-wrong-shape; skipped', { dictationId: id });
      continue;
    }
    if (rec.state !== 'pending') continue;
    pending.push({
      id: rec.id,
      created_at: rec.created_at,
      audio_ext: rec.audio_ext,
      target_app: rec['target_app'] ?? null,
    });
  }

  pending.sort((a, b) => {
    const delta = Date.parse(a.created_at) - Date.parse(b.created_at);
    return delta !== 0 ? delta : a.id.localeCompare(b.id);
  });
  return pending.slice(0, Math.max(0, limit));
}

/** The claim IS the state flip (SPEC §2 D3): pending -> transcribing, atomic.
 *  false when the record is gone, wrong-shaped, or already left `pending` —
 *  the drain then defers instead of double-transcribing. */
export function claimDictation(dictationRootDir: string, id: string, now: number = Date.now()): boolean {
  const rec = readDictationRecord(dictationRootDir, id);
  if (rec === undefined || rec.state !== 'pending') return false;
  try {
    writeRecordAtomic(dictationRecordPath(dictationRootDir, id), {
      ...rec,
      state: 'transcribing',
      updated_at: new Date(now).toISOString(),
    });
    return true;
  } catch (err) {
    log('warn', MODULE, 'dictation-claim-write-failed', { dictationId: id, error: errText(err) });
    return false;
  }
}

/** Write the terminal record. `{text}` => done + text; `{error}` => failed +
 *  error. Legal from `pending` or `transcribing`; a terminal record is final,
 *  so a second call returns false and changes nothing. */
export function completeDictation(
  dictationRootDir: string,
  id: string,
  result: { text: string } | { error: string },
  now: number = Date.now()
): boolean {
  const rec = readDictationRecord(dictationRootDir, id);
  if (rec === undefined) return false;
  if (rec.state !== 'pending' && rec.state !== 'transcribing') return false;
  const done = 'text' in result;
  try {
    writeRecordAtomic(dictationRecordPath(dictationRootDir, id), {
      ...rec,
      state: done ? 'done' : 'failed',
      updated_at: new Date(now).toISOString(),
      text: done ? result.text : null,
      error: done ? null : result.error,
    });
    return true;
  } catch (err) {
    log('warn', MODULE, 'dictation-complete-write-failed', { dictationId: id, error: errText(err) });
    return false;
  }
}

/** Ensure a record dir exists (the vi server's write shape, mirrored for
 *  tests and for any pa-side fixture). Not used by the drain. */
export function ensureDictationDir(dictationRootDir: string, id: string): string {
  const dir = dictationDir(dictationRootDir, id);
  mkdirSync(dir, { recursive: true });
  return dir;
}

/** Strip a leading literal "message" prefix (the pre-1.3.2 phone build glues it
 *  onto every delivered dictation — operator report 2026-11-04 08:32Z).
 *  Case-insensitive; "message" must NOT be followed by another lowercase ASCII
 *  letter, so real words that merely START with "message" ("messages",
 *  "messagehello") are left alone, while the observed shapes are stripped:
 *    "messageTesting if it works" -> "Testing if it works"   (no space — the reported shape)
 *    "MESSAGE hello world"        -> "hello world"           (case-insensitive + trim)
 *    "message, please call back"  -> "please call back"      (separator after the word)
 *    "messages from today"        -> unchanged               (different word — kept)
 *  If stripping would leave nothing, the trimmed original is returned. */
export function stripDictationDeliveryPrefix(text: string): string {
  const trimmed = text.trim();
  const lower = trimmed.toLowerCase();
  if (!lower.startsWith('message')) return trimmed;
  if (trimmed.length > 7) {
    const nextChar = trimmed[7];
    // Strip if next character is NOT a lowercase letter.
    // "messageWhy" -> strip (uppercase = reported shape "messageTesting")
    // "messagewhy" -> keep (lowercase = could be a word like "messagewhy")
    // "messages" -> keep (lowercase = different word)
    // "message Why" / "message,Why" -> strip (space/punctuation)
    if (nextChar >= 'a' && nextChar <= 'z') return trimmed;
  }
  const stripped = trimmed.slice(7);
  const result = stripped.replace(/^[\s,:;.\-]+/, '').trim();
  return result.length > 0 ? result : trimmed;
}
