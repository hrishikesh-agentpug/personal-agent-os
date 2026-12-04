/**
 * Durable incremental-run state for the failure analyzer (operator directive 2026-10-28):
 * the watermark ("process only failures recorded after the last SUCCESSFUL run") and the
 * accumulating notes store ("what earlier runs saw, tried, or had rejected").
 *
 * Two files under `<paHome>`:
 * - `failure-analyzer-state.json` — the watermark. Mirrors systemic-findings.json's
 *   `lastWindowUntil` discipline: it advances ONLY after a run fully processed its window;
 *   a failed or interrupted run leaves it untouched (losing activity is worse than
 *   re-processing it). There is NO day-count anywhere in this contract.
 * - `self-improver-notes.md` — human-readable markdown, one dated entry per run, appended
 *   by the CODE from the run's own outcome (never by the LLM — a malformed LLM field can
 *   then never corrupt the store). Newest entries are injected into the analyzer prompt,
 *   capped; the file keeps more than the prompt sees.
 */
import { readFile } from 'fs/promises';
import { join } from 'path';
import { writeFile } from 'fs/promises';
import { writeJsonAtomic } from './atomic-write.js';

// --- Watermark state -------------------------------------------------------

export const FAILURE_ANALYZER_STATE_FILE = 'failure-analyzer-state.json';

export interface FailureAnalyzerState {
  version: 1;
  /** ISO timestamp: failures STRICTLY AFTER this are processed by the next run.
   *  Absent ⇒ first run (bootstrapped by the caller — see failure-analyzer.ts). */
  watermark?: string;
  /** ISO timestamp of the last attempt (informational only — the watermark, not
   *  this field, gates the window). */
  lastRunAt?: string;
}

export function emptyFailureAnalyzerState(): FailureAnalyzerState {
  return { version: 1 };
}

function statePath(ph: string): string {
  return join(ph, FAILURE_ANALYZER_STATE_FILE);
}

/** Missing file ⇒ empty, corrupt:false. Unparseable/non-object/bad version ⇒ empty,
 *  corrupt:true. Never throws — a corrupt state file must not take down the run
 *  (same contract as readSystemicState). */
export async function readFailureAnalyzerState(ph: string): Promise<{ state: FailureAnalyzerState; corrupt: boolean }> {
  let raw: string;
  try {
    raw = await readFile(statePath(ph), 'utf8');
  } catch {
    return { state: emptyFailureAnalyzerState(), corrupt: false };
  }
  try {
    const parsed = JSON.parse(raw);
    if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed) || parsed.version !== 1) {
      return { state: emptyFailureAnalyzerState(), corrupt: true };
    }
    return {
      state: {
        version: 1,
        watermark: typeof parsed.watermark === 'string' ? parsed.watermark : undefined,
        lastRunAt: typeof parsed.lastRunAt === 'string' ? parsed.lastRunAt : undefined,
      },
      corrupt: false,
    };
  } catch {
    return { state: emptyFailureAnalyzerState(), corrupt: true };
  }
}

export async function writeFailureAnalyzerState(ph: string, state: FailureAnalyzerState): Promise<void> {
  await writeJsonAtomic(statePath(ph), state);
}

// --- Notes store -----------------------------------------------------------

export const SELF_IMPROVER_NOTES_FILE = 'self-improver-notes.md';

/** Bound what one prompt injection carries: newest N entries, each trimmed. */
export const PROMPT_NOTE_CAP = 8;
export const NOTE_ENTRY_MAX_CHARS = 600;
/** Bound the file itself: the newest N entries survive an append; older ones drop. */
export const MAX_NOTES_IN_FILE = 120;

export interface RunNote {
  /** ISO timestamp of the run start. */
  at: string;
  outcome: 'ok' | 'failed';
  /** The watermark this run processed from (null on a fresh install). */
  windowSince?: string | null;
  /** Per-skill failure counts seen this window, rendered "name ×N", capped. */
  patterns: string[];
  /** Proposals that survived dedup (what this run TRIED — future runs must know). */
  proposals: Array<{ name: string; target_skill?: string }>;
  /** Bounded detail on a failed run (redacted by the caller). */
  detail?: string;
  /** Pointer at the run transcript — see failure-analyzer.ts for the path shape. */
  transcript?: string;
}

function notesPath(ph: string): string {
  return join(ph, SELF_IMPROVER_NOTES_FILE);
}

/** Renders one entry as markdown lines (no trailing blank line — the append adds it). */
export function renderNoteEntry(note: RunNote): string {
  const lines: string[] = [];
  lines.push(`## ${note.at} (${note.outcome})`);
  if (note.windowSince) lines.push(`window since: ${note.windowSince}`);
  if (note.patterns.length > 0) lines.push(`patterns: ${note.patterns.join(', ')}`);
  if (note.proposals.length > 0) {
    lines.push(
      `proposed: ${note.proposals
        .map((p) => (p.target_skill ? `${p.name} -> ${p.target_skill}` : p.name))
        .join(', ')}`,
    );
  }
  if (note.transcript) lines.push(`transcript: ${note.transcript}`);
  if (note.detail) lines.push(`detail: ${note.detail}`);
  return lines.join('\n');
}

/** Parses one `## <iso> (<outcome>)` entry block. Returns undefined for a block that
 *  does not match the header shape — the caller drops it, never fails. */
function parseNoteEntry(block: string): RunNote | undefined {
  const lines = block.split('\n');
  const header = /^## (\S+) \((ok|failed)\)\s*$/.exec(lines[0] ?? '');
  if (!header) return undefined;
  const note: RunNote = { at: header[1], outcome: header[2] as RunNote['outcome'], patterns: [], proposals: [] };
  for (const line of lines.slice(1)) {
    let m: RegExpExecArray | null;
    if ((m = /^window since: (.+)$/i.exec(line))) {
      note.windowSince = m[1].trim();
    } else if ((m = /^patterns: (.+)$/i.exec(line))) {
      note.patterns = m[1].split(',').map((s) => s.trim()).filter(Boolean);
    } else if ((m = /^proposed: (.+)$/i.exec(line))) {
      note.proposals = m[1]
        .split(', ')
        .map((s) => s.trim())
        .filter(Boolean)
        .map((s) => {
          const arrow = s.indexOf(' -> ');
          return arrow === -1 ? { name: s } : { name: s.slice(0, arrow), target_skill: s.slice(arrow + 4) };
        });
    } else if ((m = /^transcript: (.+)$/i.exec(line))) {
      note.transcript = m[1].trim();
    } else if ((m = /^detail: (.+)$/i.exec(line))) {
      note.detail = m[1].trim();
    }
  }
  if (Number.isNaN(Date.parse(note.at))) return undefined;
  return note;
}

/** Reads every parseable note, oldest first. Missing/corrupt file ⇒ [] — a malformed
 *  notes store is skipped, never fatal. Individually malformed entries are dropped. */
export async function readNotes(ph: string): Promise<RunNote[]> {
  let raw: string;
  try {
    raw = await readFile(notesPath(ph), 'utf8');
  } catch {
    return [];
  }
  const blocks = raw.split(/\n(?=^## )/m).map((b) => b.replace(/^\n+/, '').trim()).filter(Boolean);
  const notes: RunNote[] = [];
  for (const block of blocks) {
    const note = parseNoteEntry(block);
    if (note) notes.push(note);
  }
  return notes;
}

/** Appends one entry and prunes the file to the newest MAX_NOTES_IN_FILE entries.
 *  NEVER throws and NEVER corrupts the store: every failure mode (unwritable dir,
 *  bad input) degrades to "this note was not recorded". */
export async function appendRunNote(ph: string, note: RunNote): Promise<boolean> {
  try {
    if (!note || typeof note.at !== 'string' || Number.isNaN(Date.parse(note.at))) return false;
    const existing = await readNotes(ph);
    const next = [...existing, note].slice(-MAX_NOTES_IN_FILE);
    const body = next.map((n) => renderNoteEntry(n)).join('\n\n') + '\n';
    await writeFile(notesPath(ph), body, 'utf8');
    return true;
  } catch {
    return false;
  }
}

/** The prompt-facing view: the NEWEST `max` entries, newest first, each entry's
 *  rendered text trimmed to NOTE_ENTRY_MAX_CHARS. Pure. */
export function renderNotesForPrompt(notes: RunNote[], max: number = PROMPT_NOTE_CAP): string {
  return notes
    .slice(-max)
    .reverse()
    .map((n) => renderNoteEntry(n).slice(0, NOTE_ENTRY_MAX_CHARS))
    .join('\n\n');
}
