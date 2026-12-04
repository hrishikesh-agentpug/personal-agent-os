import { mkdirSync, writeFileSync, rmSync, readFileSync, renameSync } from 'node:fs';
import { extname } from 'node:path';
import { randomUUID } from 'node:crypto';

export { generateId };
export const DICTATION_RECORD_KEYS = ["v","id","tenant_id","state","created_at","updated_at","audio_ext","duration_ms","target_app","text","error"];
export const DICTATION_STATES = ["pending","transcribing","done","failed"];

export interface DictationRecord {
  v: number;
  id: string;
  tenant_id: string;
  state: string;
  created_at: string;
  updated_at: string;
  audio_ext: string;
  duration_ms: number | null;
  target_app: string | null;
  text: string | null;
  error: string | null;
}

function generateId(): string {
  const chars = '0123456789abcdef';
  let result = 'dic-';
  for (let i = 0; i < 12; i++) {
    result += chars[Math.floor(Math.random() * 16)];
  }
  return result;
}

export function createDictation(dictationDir: string, tenantId: string, audioExt: string, durationMs: number | null, explicitId?: string, targetApp?: string | null): DictationRecord {
  // When explicitId is provided, use it instead of generating a new one (for id/dir coherence)
  // When omitted, behavior is byte-identical to previous version
  // targetApp is the phone's foreground package at mic-press (2026-11-06), already
  // sanitized by the route (full-match [A-Za-z0-9._]{1,120}); it is stored VERBATIM
  // here (the store does not re-sanitize) and written as null when absent.
  // Validate audio extension
  const knownExtensions = ['.m4a', '.mp3', '.wav', '.ogg', '.oga', '.webm', '.aac', '.flac'];
  const lowerExt = audioExt.toLowerCase();
  if (!knownExtensions.includes(lowerExt)) {
    throw new Error(`Unknown audio extension: ${audioExt}. Known: ${knownExtensions.join(', ')}`);
  }

  // Generate id (or use explicit)
  const id = explicitId !== undefined ? explicitId : generateId();
  const idRegex = /^dic-[0-9a-f]{12}$/;
  if (!idRegex.test(id)) {
    throw new Error(`Generated id does not match expected format`);
  }

  const isoNow = new Date().toISOString();
  const record: DictationRecord = {
    v: 1,
    id,
    tenant_id: tenantId,
    state: 'pending',
    created_at: isoNow,
    updated_at: isoNow,
    audio_ext: lowerExt,
    duration_ms: durationMs,
    target_app: targetApp ?? null,
    text: null,
    error: null,
  };

  // Write atomically (temp file + rename)
  const recordPath = `${dictationDir}/record.json`;
  const tempPath = `${recordPath}.tmp`;
  try {
    // Ensure directory exists
    mkdirSync(dictationDir, { recursive: true });
    writeFileSync(tempPath, JSON.stringify(record));
    // Remove the final record if it exists, then rename temp to final
    try { rmSync(recordPath, { recursive: true, force: true }); } catch {}
    renameSync(tempPath, recordPath);
  } catch (err) {
    // Clean up temp file if it exists
    try { rmSync(tempPath, { force: true }); } catch {}
    throw err;
  }

  return record;
}

export function readDictation(dir: string, id: string): DictationRecord | undefined {
  // Validate id format
  const idRegex = /^dic-[0-9a-f]{12}$/;
  if (!idRegex.test(id)) {
    return undefined;
  }

  const recordPath = `${dir}/record.json`;
  try {
    const content = readFileSync(recordPath, 'utf8');
    const record: DictationRecord = JSON.parse(content);

    // Validate key order and presence
    const expectedKeys = DICTATION_RECORD_KEYS;
    const actualKeys = Object.keys(record);
    if (actualKeys.length !== expectedKeys.length) return undefined;
    for (let i = 0; i < expectedKeys.length; i++) {
      if (actualKeys[i] !== expectedKeys[i]) return undefined;
    }

    // Validate state is in known states
    if (!DICTATION_STATES.includes(record.state)) return undefined;

    return record;
  } catch {
    return undefined;
  }
}