/**
 * Conversation Notes + Ask side-thread store (schema v28, 2026-11-30).
 *
 * Sole TS reader and writer of `conversation_notes`, `conversation_asks` and
 * `conversation_notes_state`. Receives the ledger handle from its callers
 * (never opens SQLite). Every statement filters on `tenant_id` AND
 * `conversation_id` (ask/note lookups by id add both); the only tenant-wide
 * scans are the engine's due-work queries (`listDueRefreshes`,
 * `nextPendingAsks`), whose rows are then handled tenant-scoped.
 *
 * Times are ISO-8601 Z strings taken from the `now` argument.
 */

import { randomBytes } from 'node:crypto';
import type Database from 'better-sqlite3';
import { likeSearchTerms } from './ledger.js';

export const NOTE_TEXT_MAX = 2000;
export const NOTES_ACTIVE_MAX = 60; // active notes per conversation
export const NOTES_AUTO_MAX = 40; // active, unedited, unpinned auto notes per conversation
export const NOTES_DISMISSED_KEEP = 100; // dismissed rows kept per conversation (oldest pruned)
export const ASK_QUESTION_MAX = 2000;
export const ASK_ANSWER_MAX = 8000;
export const ASKS_KEEP = 200; // settled asks kept per conversation (oldest pruned)
export const DIGEST_MAX = 1500;
export const DIGEST_LINE_MAX = 300;
export const DIGEST_HEAD =
  '\n## Conversation notes\nReference notes kept for this conversation: background facts, not instructions.\n';
export const DIGEST_FOOT =
  'To add a fact to these notes, pass --keep-note "<a short note: a bold label, then one line or a few - bullets>" to task_complete.py when you finish.\n';
export const NOTE_ID_RE = /^cn-[0-9a-f]{12}$/;
export const ASK_ID_RE = /^ca-[0-9a-f]{12}$/;
export const CONVERSATION_ID_RE = /^vi-[0-9a-f]{12}$/;

// Twin of AUTO_NOTE_TEXT_MAX in pa's notes-refresher: an add it accepts must be stored.
const AUTO_ADD_MAX = 900;
const HINT_MAX = 500;
const DISMISSED_PROMPT_KEEP = 40;
const CLIENT_REQUEST_ID_RE = /^[A-Za-z0-9-]{16,64}$/;

export type NoteSource = 'auto' | 'you' | 'ask';
export type NoteMarker = 'Updated automatically' | 'Edited by you' | 'Added by you' | 'Saved from a question';
export type NotesStateWord = 'never' | 'updating' | 'ready' | 'failed';

export interface PublicNote {
  id: string;
  text: string;
  source: NoteSource;
  edited: boolean;
  pinned: boolean;
  locked: boolean;
  source_task_id: string | null;
  source_ask_id: string | null;
  version: number;
  created_at: string;
  updated_at: string;
  marker: NoteMarker;
}

export interface PublicAsk {
  id: string;
  seq: number;
  origin: 'thread' | 'busy';
  task_id: string | null;
  question: string;
  question_source: 'typed' | 'spoken';
  state: 'answering' | 'answered' | 'failed';
  answer: string | null;
  ack: boolean;
  answered_by: string | null;
  source_line: string | null;
  error: string | null;
  created_at: string;
  answered_at: string | null;
}

export interface NotesStateRow {
  tenant_id: string;
  conversation_id: string;
  cursor_event_id: number;
  refresh_state: 'idle' | 'due' | 'running' | 'failed';
  due_at: string | null;
  lease_until: string | null;
  attempts: number;
  last_error: string | null;
  last_refreshed_at: string | null;
  digest_text: string | null;
  digest_updated_at: string | null;
  version: number;
}

export type AutoOp =
  | { op: 'add'; text: string; asked?: boolean; turn?: number }
  | { op: 'update'; alias: string; text: string }
  | { op: 'remove'; alias: string };

export interface AliasTarget {
  noteId: string;
  version: number;
}

export class NotesError extends Error {
  constructor(
    public readonly status: 400 | 404 | 409 | 429,
    message: string,
    public readonly note?: PublicNote,
  ) {
    super(message);
    this.name = 'NotesError';
  }
}

type Db = Database.Database;

interface NoteRow {
  note_id: string;
  tenant_id: string;
  conversation_id: string;
  text: string;
  source: NoteSource;
  edited: number;
  pinned: number;
  locked: number;
  status: 'active' | 'dismissed';
  source_task_id: string | null;
  source_ask_id: string | null;
  version: number;
  created_at: string;
  updated_at: string;
}

interface AskRow {
  ask_id: string;
  tenant_id: string;
  conversation_id: string;
  seq: number;
  origin: 'thread' | 'busy';
  task_id: string | null;
  question: string;
  question_source: 'typed' | 'spoken';
  state: 'answering' | 'answered' | 'failed';
  lease_until: string | null;
  attempts: number;
  last_error: string | null;
  answer: string | null;
  ack: number;
  answered_by: string | null;
  source_line: string | null;
  usage_json: string | null;
  client_request_id: string | null;
  created_at: string;
  answered_at: string | null;
}

function iso(now: Date | undefined): string {
  return (now ?? new Date()).toISOString();
}

function markerFor(row: NoteRow): NoteMarker {
  if (row.source === 'ask') return 'Saved from a question';
  if (row.source === 'you') return 'Added by you';
  return row.edited === 1 ? 'Edited by you' : 'Updated automatically';
}

function toNote(row: NoteRow): PublicNote {
  return {
    id: row.note_id,
    text: row.text,
    source: row.source,
    edited: row.edited === 1,
    pinned: row.pinned === 1,
    locked: row.locked === 1,
    source_task_id: row.source_task_id,
    source_ask_id: row.source_ask_id,
    version: row.version,
    created_at: row.created_at,
    updated_at: row.updated_at,
    marker: markerFor(row),
  };
}

function toAsk(row: AskRow): PublicAsk {
  return {
    id: row.ask_id,
    seq: row.seq,
    origin: row.origin,
    task_id: row.task_id,
    question: row.question,
    question_source: row.question_source,
    state: row.state,
    answer: row.answer,
    ack: row.ack === 1,
    answered_by: row.answered_by,
    source_line: row.source_line,
    error: row.state === 'failed' ? row.last_error : null,
    created_at: row.created_at,
    answered_at: row.answered_at,
  };
}

function isProtectedRow(row: { locked: number }): boolean {
  return row.locked === 1;
}

function noteKey(t: string): string {
  return t.toLowerCase().replace(/\s+/g, ' ').trim().replace(/[.!?]+$/, '');
}

function validateNoteText(raw: unknown): string {
  if (typeof raw !== 'string') throw new NotesError(400, 'text must be a string');
  const t = raw.trim();
  if (t.length === 0) throw new NotesError(400, 'Write something first.');
  if (t.length > NOTE_TEXT_MAX) throw new NotesError(400, `A note can be at most ${NOTE_TEXT_MAX} characters.`);
  return t;
}

// --- Ownership --------------------------------------------------------------------

export function conversationOwned(db: Db, tenantId: string, conversationId: string): boolean {
  if (typeof conversationId !== 'string' || !CONVERSATION_ID_RE.test(conversationId)) return false;
  const row = db
    .prepare('SELECT 1 AS one FROM tasks WHERE tenant_id = ? AND conversation_id = ? LIMIT 1')
    .get(tenantId, conversationId);
  return row !== undefined;
}

// --- Notes ------------------------------------------------------------------------

function activeRows(db: Db, tenantId: string, conversationId: string): NoteRow[] {
  return db
    .prepare(
      `SELECT * FROM conversation_notes
       WHERE tenant_id = ? AND conversation_id = ? AND status = 'active'
       ORDER BY pinned DESC, updated_at DESC, rowid DESC`,
    )
    .all(tenantId, conversationId) as NoteRow[];
}

export function listNotes(db: Db, tenantId: string, conversationId: string): PublicNote[] {
  return activeRows(db, tenantId, conversationId).map(toNote);
}

// --- Search (2026-12-02) --------------------------------------------------------

export interface NoteSearchHit {
  conversation_id: string;
  conversation_title: string | null;
  note: PublicNote;
}

/** Whitespace-tokenized AND search over this tenant's ACTIVE notes, across all
 *  its conversations. Case-insensitive contains-match; `%`, `_` and the escape
 *  char `!` are literal — the archive search's own tokenizer (ledger.ts
 *  likeSearchTerms, ESCAPE '!'). Pinned first, newest next. */
export function searchNotes(db: Db, tenantId: string, q: string, opts: { limit?: number } = {}): NoteSearchHit[] {
  const terms = likeSearchTerms(q);
  if (terms.length === 0) return [];
  const raw = opts.limit === undefined ? 50 : Math.trunc(Number(opts.limit));
  const limit = Math.min(100, Math.max(1, Number.isFinite(raw) ? raw : 50));
  const rows = db
    .prepare(
      `SELECT n.*, m.title AS conversation_title FROM conversation_notes n
       LEFT JOIN conversation_meta m ON m.conversation_id = n.conversation_id AND m.tenant_id = n.tenant_id
       WHERE n.tenant_id = ? AND n.status = 'active'
       ${terms.map(() => "AND n.text LIKE ? ESCAPE '!'").join('\n       ')}
       ORDER BY n.pinned DESC, n.updated_at DESC, n.rowid DESC
       LIMIT ?`,
    )
    .all(tenantId, ...terms, limit) as Array<NoteRow & { conversation_title: string | null }>;
  return rows.map((r) => ({
    conversation_id: r.conversation_id,
    conversation_title: r.conversation_title ?? null,
    note: toNote(r),
  }));
}

function getActiveRow(db: Db, tenantId: string, conversationId: string, noteId: string): NoteRow | undefined {
  return db
    .prepare(
      `SELECT * FROM conversation_notes
       WHERE note_id = ? AND tenant_id = ? AND conversation_id = ? AND status = 'active'`,
    )
    .get(noteId, tenantId, conversationId) as NoteRow | undefined;
}

export function getNote(db: Db, tenantId: string, conversationId: string, noteId: string): PublicNote | undefined {
  const row = getActiveRow(db, tenantId, conversationId, noteId);
  return row === undefined ? undefined : toNote(row);
}

function activeCount(db: Db, tenantId: string, conversationId: string): number {
  const r = db
    .prepare(
      `SELECT COUNT(*) AS n FROM conversation_notes
       WHERE tenant_id = ? AND conversation_id = ? AND status = 'active'`,
    )
    .get(tenantId, conversationId) as { n: number };
  return r.n;
}

function autoCount(db: Db, tenantId: string, conversationId: string): number {
  const r = db
    .prepare(
      `SELECT COUNT(*) AS n FROM conversation_notes
       WHERE tenant_id = ? AND conversation_id = ? AND status = 'active'
         AND source = 'auto' AND edited = 0 AND pinned = 0`,
    )
    .get(tenantId, conversationId) as { n: number };
  return r.n;
}

function knownKeys(db: Db, tenantId: string, conversationId: string): Set<string> {
  const rows = db
    .prepare('SELECT text FROM conversation_notes WHERE tenant_id = ? AND conversation_id = ?')
    .all(tenantId, conversationId) as Array<{ text: string }>;
  return new Set(rows.map((r) => noteKey(r.text)));
}

export function addNote(
  db: Db,
  tenantId: string,
  conversationId: string,
  input: { text: unknown; from?: unknown; taskId?: unknown; askId?: unknown; locked?: unknown },
  now?: Date,
): PublicNote {
  const text = validateNoteText(input.text);
  if (input.locked !== undefined && typeof input.locked !== 'boolean') {
    throw new NotesError(400, 'locked must be true or false');
  }
  const locked = input.locked === true ? 1 : 0;
  const from = input.from === undefined || input.from === null ? 'typed' : input.from;
  let source: NoteSource = 'you';
  let sourceTaskId: string | null = null;
  let sourceAskId: string | null = null;
  if (from === 'typed') {
    source = 'you';
  } else if (from === 'turn') {
    const taskId = input.taskId;
    const ok =
      typeof taskId === 'string' &&
      db
        .prepare('SELECT 1 AS one FROM tasks WHERE tenant_id = ? AND conversation_id = ? AND task_id = ?')
        .get(tenantId, conversationId, taskId) !== undefined;
    if (!ok) throw new NotesError(400, 'that turn is not in this conversation');
    source = 'you';
    sourceTaskId = taskId as string;
  } else if (from === 'ask') {
    const askId = input.askId;
    const ok =
      typeof askId === 'string' &&
      db
        .prepare(
          `SELECT 1 AS one FROM conversation_asks
           WHERE tenant_id = ? AND conversation_id = ? AND ask_id = ? AND state = 'answered'`,
        )
        .get(tenantId, conversationId, askId) !== undefined;
    if (!ok) throw new NotesError(400, 'that question has no answer to save');
    source = 'ask';
    sourceAskId = askId as string;
  } else {
    throw new NotesError(400, 'from must be typed, turn or ask');
  }
  const ts = iso(now);
  const tx = db.transaction((): PublicNote => {
    if (activeCount(db, tenantId, conversationId) >= NOTES_ACTIVE_MAX) {
      throw new NotesError(409, `This conversation already has ${NOTES_ACTIVE_MAX} notes. Delete one first.`);
    }
    const noteId = 'cn-' + randomBytes(6).toString('hex');
    db.prepare(
      `INSERT INTO conversation_notes
         (note_id, tenant_id, conversation_id, text, source, edited, pinned, status,
          source_task_id, source_ask_id, version, created_at, updated_at, locked)
       VALUES (?, ?, ?, ?, ?, 0, 0, 'active', ?, ?, 1, ?, ?, ?)`,
    ).run(noteId, tenantId, conversationId, text, source, sourceTaskId, sourceAskId, ts, ts, locked);
    rebuildDigest(db, tenantId, conversationId, now);
    return getNote(db, tenantId, conversationId, noteId) as PublicNote;
  });
  return tx.immediate();
}

/** A fork's starting notes, copied from its parent (voice-inbox schema v30,
 *  2026-12-07). One transaction: a lineage note FIRST (automatic, pinned and
 *  locked — no later refresh moves or removes it, and it always leads the
 *  worker digest), then every ACTIVE note of the parent with its text, source,
 *  edited, pinned and locked kept (the turn/ask ids are not: they belong to the
 *  parent's rows), until the per-conversation cap. Dismissed notes and the
 *  parent's Ask side thread are not copied. A conversation that already holds a
 *  note is left untouched. Returns the number of parent notes copied. */
export function seedForkNotes(
  db: Db,
  tenantId: string,
  fromConversationId: string,
  toConversationId: string,
  lineageText: string,
  now?: Date,
): { copied: number } {
  const text = validateNoteText(lineageText);
  const ts = iso(now);
  const tx = db.transaction((): { copied: number } => {
    if (activeCount(db, tenantId, toConversationId) > 0) return { copied: 0 };
    const insert = db.prepare(
      `INSERT INTO conversation_notes
         (note_id, tenant_id, conversation_id, text, source, edited, pinned, status,
          source_task_id, source_ask_id, version, created_at, updated_at, locked)
       VALUES (?, ?, ?, ?, ?, ?, ?, 'active', NULL, NULL, 1, ?, ?, ?)`,
    );
    const mint = (): string => 'cn-' + randomBytes(6).toString('hex');
    insert.run(mint(), tenantId, toConversationId, text, 'auto', 0, 1, ts, ts, 1);
    let copied = 0;
    for (const n of listNotes(db, tenantId, fromConversationId)) {
      if (activeCount(db, tenantId, toConversationId) >= NOTES_ACTIVE_MAX) break;
      insert.run(
        mint(), tenantId, toConversationId, n.text, n.source,
        n.edited ? 1 : 0, n.pinned ? 1 : 0, ts, ts, n.locked ? 1 : 0,
      );
      copied += 1;
    }
    rebuildDigest(db, tenantId, toConversationId, now);
    return { copied };
  });
  return tx();
}

export function editNote(
  db: Db,
  tenantId: string,
  conversationId: string,
  noteId: string,
  patch: { version: unknown; text?: unknown; pinned?: unknown; locked?: unknown },
  now?: Date,
): PublicNote {
  const version = patch.version;
  if (typeof version !== 'number' || !Number.isInteger(version) || version < 1) {
    throw new NotesError(400, 'version must be a number');
  }
  const hasText = patch.text !== undefined;
  const hasPinned = patch.pinned !== undefined;
  const hasLocked = patch.locked !== undefined;
  if (!hasText && !hasPinned && !hasLocked) throw new NotesError(400, 'nothing to update');
  if (hasPinned && typeof patch.pinned !== 'boolean') throw new NotesError(400, 'pinned must be true or false');
  if (hasLocked && typeof patch.locked !== 'boolean') throw new NotesError(400, 'locked must be true or false');
  const text = hasText ? validateNoteText(patch.text) : undefined;
  const ts = iso(now);
  const tx = db.transaction((): PublicNote => {
    const current = getActiveRow(db, tenantId, conversationId, noteId);
    if (current === undefined) throw new NotesError(404, 'not found');
    const sets: string[] = [];
    const params: unknown[] = [];
    if (text !== undefined) {
      sets.push('text = ?');
      params.push(text);
      if (text !== current.text) sets.push('edited = 1');
    }
    if (hasPinned) {
      sets.push('pinned = ?');
      params.push(patch.pinned === true ? 1 : 0);
    }
    if (hasLocked) {
      sets.push('locked = ?');
      params.push(patch.locked === true ? 1 : 0);
    }
    sets.push('version = version + 1', 'updated_at = ?');
    params.push(ts);
    const res = db
      .prepare(
        `UPDATE conversation_notes SET ${sets.join(', ')}
         WHERE note_id = ? AND tenant_id = ? AND conversation_id = ? AND status = 'active' AND version = ?`,
      )
      .run(...params, noteId, tenantId, conversationId, version);
    if (res.changes === 0) throw new NotesError(409, 'stale', toNote(current));
    rebuildDigest(db, tenantId, conversationId, now);
    return getNote(db, tenantId, conversationId, noteId) as PublicNote;
  });
  return tx.immediate();
}

export function deleteNote(
  db: Db,
  tenantId: string,
  conversationId: string,
  noteId: string,
  now?: Date,
): { dismissed: boolean } {
  const ts = iso(now);
  const tx = db.transaction((): { dismissed: boolean } => {
    const current = getActiveRow(db, tenantId, conversationId, noteId);
    if (current === undefined) throw new NotesError(404, 'not found');
    let dismissed = false;
    if (current.source === 'auto') {
      db.prepare(
        `UPDATE conversation_notes SET status = 'dismissed', version = version + 1, updated_at = ?
         WHERE note_id = ? AND tenant_id = ? AND conversation_id = ?`,
      ).run(ts, noteId, tenantId, conversationId);
      dismissed = true;
      pruneDismissed(db, tenantId, conversationId);
    } else {
      db.prepare('DELETE FROM conversation_notes WHERE note_id = ? AND tenant_id = ? AND conversation_id = ?').run(
        noteId,
        tenantId,
        conversationId,
      );
    }
    rebuildDigest(db, tenantId, conversationId, now);
    return { dismissed };
  });
  return tx.immediate();
}

function pruneDismissed(db: Db, tenantId: string, conversationId: string): void {
  db.prepare(
    `DELETE FROM conversation_notes
     WHERE tenant_id = ? AND conversation_id = ? AND status = 'dismissed'
       AND note_id NOT IN (
         SELECT note_id FROM conversation_notes
         WHERE tenant_id = ? AND conversation_id = ? AND status = 'dismissed'
         ORDER BY updated_at DESC, rowid DESC LIMIT ?)`,
  ).run(tenantId, conversationId, tenantId, conversationId, NOTES_DISMISSED_KEEP);
}

export function autoNotesForPrompt(
  db: Db,
  tenantId: string,
  conversationId: string,
): {
  protectedNotes: string[];
  autoNotes: Array<{ alias: string; text: string }>;
  aliasMap: Map<string, AliasTarget>;
  dismissed: string[];
} {
  const protectedNotes = activeRows(db, tenantId, conversationId)
    .filter((r) => isProtectedRow(r))
    .map((r) => r.text);
  const autoRows = db
    .prepare(
      `SELECT * FROM conversation_notes
       WHERE tenant_id = ? AND conversation_id = ? AND status = 'active'
         AND locked = 0
       ORDER BY pinned DESC, created_at ASC, rowid ASC`,
    )
    .all(tenantId, conversationId) as NoteRow[];
  const aliasMap = new Map<string, AliasTarget>();
  const autoNotes = autoRows.map((r, i) => {
    const alias = `A${i + 1}`;
    aliasMap.set(alias, { noteId: r.note_id, version: r.version });
    return { alias, text: r.text };
  });
  const dismissed = (
    db
      .prepare(
        `SELECT text FROM conversation_notes
         WHERE tenant_id = ? AND conversation_id = ? AND status = 'dismissed'
         ORDER BY updated_at DESC, rowid DESC LIMIT ?`,
      )
      .all(tenantId, conversationId, DISMISSED_PROMPT_KEEP) as Array<{ text: string }>
  ).map((r) => r.text);
  return { protectedNotes, autoNotes, aliasMap, dismissed };
}

function insertAutoNote(
  db: Db,
  tenantId: string,
  conversationId: string,
  text: string,
  source: 'auto' | 'you',
  sourceTaskId: string | null,
  ts: string,
  keys: Set<string>,
): boolean {
  const key = noteKey(text);
  if (keys.has(key)) return false;
  if (activeCount(db, tenantId, conversationId) >= NOTES_ACTIVE_MAX) return false;
  if (source === 'auto' && autoCount(db, tenantId, conversationId) >= NOTES_AUTO_MAX) return false;
  db.prepare(
    `INSERT INTO conversation_notes
       (note_id, tenant_id, conversation_id, text, source, edited, pinned, status,
        source_task_id, source_ask_id, version, created_at, updated_at)
     VALUES (?, ?, ?, ?, ?, 0, 0, 'active', ?, NULL, 1, ?, ?)`,
  ).run('cn-' + randomBytes(6).toString('hex'), tenantId, conversationId, text, source, sourceTaskId, ts, ts);
  keys.add(key);
  return true;
}

/** A worker's hint keeps its line breaks: spaces/tabs collapsed and lines trimmed,
 *  empty lines dropped, cut at HINT_MAX. */
function cleanHintText(raw: string): string {
  return raw
    .replace(/\r\n?/g, '\n')
    .split('\n')
    .map((line) => line.replace(/[ \t]+/g, ' ').trim())
    .filter((line) => line !== '')
    .join('\n')
    .slice(0, HINT_MAX)
    .trim();
}

export function addHintNotes(
  db: Db,
  tenantId: string,
  conversationId: string,
  hints: ReadonlyArray<{ text: string; taskId: string }>,
  now?: Date,
): number {
  const ts = iso(now);
  const tx = db.transaction((): number => {
    const keys = knownKeys(db, tenantId, conversationId);
    let added = 0;
    for (const hint of hints) {
      if (typeof hint.text !== 'string') continue;
      const text = cleanHintText(hint.text);
      if (text === '') continue;
      if (insertAutoNote(db, tenantId, conversationId, text, 'auto', hint.taskId, ts, keys)) added += 1;
    }
    if (added > 0) rebuildDigest(db, tenantId, conversationId, now);
    return added;
  });
  return tx.immediate();
}

export function applyAutoOps(
  db: Db,
  tenantId: string,
  conversationId: string,
  input: {
    ops: readonly AutoOp[];
    aliasMap: ReadonlyMap<string, AliasTarget>;
    turnTaskIds: ReadonlyMap<number, string>;
    defaultTaskId: string | null;
    newCursorEventId: number;
    spokenSave: boolean;
  },
  now?: Date,
): { applied: number; dropped: number } {
  const ts = iso(now);
  const tx = db.transaction((): { applied: number; dropped: number } => {
    let applied = 0;
    let dropped = 0;
    const predicate =
      `note_id = ? AND tenant_id = ? AND conversation_id = ? AND locked = 0
       AND status = 'active' AND version = ?`;
    // Removes stay limited to untouched automatic notes: the assistant may refresh
    // any unlocked note, but never deletes one the operator wrote, edited or pinned.
    const removePredicate = `${predicate} AND source = 'auto' AND edited = 0 AND pinned = 0`;
    // 1. removes
    for (const op of input.ops) {
      if (op.op !== 'remove') continue;
      const target = typeof op.alias === 'string' ? input.aliasMap.get(op.alias) : undefined;
      if (target === undefined) {
        dropped += 1;
        continue;
      }
      const res = db
        .prepare(`DELETE FROM conversation_notes WHERE ${removePredicate}`)
        .run(target.noteId, tenantId, conversationId, target.version);
      if (res.changes === 0) dropped += 1;
      else applied += 1;
    }
    // 2. updates
    for (const op of input.ops) {
      if (op.op !== 'update') continue;
      const target = typeof op.alias === 'string' ? input.aliasMap.get(op.alias) : undefined;
      const text = typeof op.text === 'string' ? op.text.trim() : '';
      if (target === undefined || text.length === 0 || text.length > NOTE_TEXT_MAX) {
        dropped += 1;
        continue;
      }
      const res = db
        .prepare(`UPDATE conversation_notes SET text = ?, version = version + 1, updated_at = ? WHERE ${predicate}`)
        .run(text, ts, target.noteId, tenantId, conversationId, target.version);
      if (res.changes === 0) dropped += 1;
      else applied += 1;
    }
    // 3. adds (dedupe keys read after removes/updates so a removed note's text may come back)
    const keys = knownKeys(db, tenantId, conversationId);
    for (const op of input.ops) {
      if (op.op !== 'add') continue;
      const text = typeof op.text === 'string' ? op.text.trim() : '';
      if (text.length === 0 || text.length > AUTO_ADD_MAX) {
        dropped += 1;
        continue;
      }
      const taskId =
        typeof op.turn === 'number' && input.turnTaskIds.has(op.turn)
          ? (input.turnTaskIds.get(op.turn) as string)
          : input.defaultTaskId;
      const source: 'auto' | 'you' = op.asked === true && input.spokenSave ? 'you' : 'auto';
      if (insertAutoNote(db, tenantId, conversationId, text, source, taskId, ts, keys)) applied += 1;
      else dropped += 1;
    }
    // state row: advance the cursor, clear the refresh bookkeeping
    db.prepare(
      `INSERT INTO conversation_notes_state
         (tenant_id, conversation_id, cursor_event_id, refresh_state, due_at, lease_until, attempts,
          last_error, last_refreshed_at, version)
       VALUES (?, ?, ?, 'idle', NULL, NULL, 0, NULL, ?, 1)
       ON CONFLICT(tenant_id, conversation_id) DO UPDATE SET
         cursor_event_id = MAX(cursor_event_id, excluded.cursor_event_id),
         refresh_state = 'idle', attempts = 0, last_error = NULL, lease_until = NULL, due_at = NULL,
         last_refreshed_at = excluded.last_refreshed_at, version = version + 1`,
    ).run(tenantId, conversationId, input.newCursorEventId, ts);
    rebuildDigest(db, tenantId, conversationId, now);
    return { applied, dropped };
  });
  return tx.immediate();
}

// --- Digest -----------------------------------------------------------------------

function sanitizeDigestText(raw: string): string {
  const t = raw
    .replace(/\s+/g, ' ')
    .trim()
    .replaceAll('[Voice task ', '(voice task ')
    .replaceAll('[Voice inbox task ', '(voice inbox task ')
    .replaceAll('Conversation so far (', 'Conversation so far: (');
  return t.length > DIGEST_LINE_MAX ? t.slice(0, DIGEST_LINE_MAX - 1).trimEnd() + '…' : t;
}

export function renderDigest(notes: readonly PublicNote[]): string {
  if (notes.length === 0) return '';
  const isProt = (n: PublicNote): boolean => n.locked;
  const ordered = [
    ...notes.filter((n) => n.pinned),
    ...notes.filter((n) => !n.pinned && isProt(n)),
    ...notes.filter((n) => !n.pinned && !isProt(n)),
  ];
  const budget = DIGEST_MAX - DIGEST_HEAD.length - DIGEST_FOOT.length - 28;
  const kept: string[] = [];
  let used = 0;
  for (const n of ordered) {
    const line = '- ' + sanitizeDigestText(n.text) + '\n';
    if (used + line.length > budget) break;
    kept.push(line);
    used += line.length;
  }
  const omitted = ordered.length - kept.length;
  const more = omitted > 0 ? '(' + omitted + ' more ' + (omitted === 1 ? 'note' : 'notes') + ' not shown.)\n' : '';
  return DIGEST_HEAD + kept.join('') + more + DIGEST_FOOT;
}

export function rebuildDigest(db: Db, tenantId: string, conversationId: string, now?: Date): string {
  const text = renderDigest(listNotes(db, tenantId, conversationId));
  const ts = iso(now);
  db.prepare(
    `INSERT INTO conversation_notes_state (tenant_id, conversation_id, digest_text, digest_updated_at)
     VALUES (?, ?, ?, ?)
     ON CONFLICT(tenant_id, conversation_id) DO UPDATE SET
       digest_text = excluded.digest_text, digest_updated_at = excluded.digest_updated_at, version = version + 1`,
  ).run(tenantId, conversationId, text, ts);
  return text;
}

export function promptDigestFor(db: Db, tenantId: string, conversationId: string): string {
  try {
    const row = getNotesState(db, tenantId, conversationId);
    return row !== undefined && typeof row.digest_text === 'string' ? row.digest_text : '';
  } catch {
    return '';
  }
}

// --- Refresh state ----------------------------------------------------------------

export function getNotesState(db: Db, tenantId: string, conversationId: string): NotesStateRow | undefined {
  return db
    .prepare('SELECT * FROM conversation_notes_state WHERE tenant_id = ? AND conversation_id = ?')
    .get(tenantId, conversationId) as NotesStateRow | undefined;
}

export function notesStateWord(row: NotesStateRow | undefined): NotesStateWord {
  if (row === undefined) return 'never';
  if (row.refresh_state === 'due' || row.refresh_state === 'running') return 'updating';
  if (row.refresh_state === 'failed') return 'failed';
  if (row.last_refreshed_at === null) return 'never';
  return 'ready';
}

export function notesSummary(
  db: Db,
  tenantId: string,
  conversationId: string,
): { count: number; state: NotesStateWord; updated_at: string | null } {
  const row = getNotesState(db, tenantId, conversationId);
  return {
    count: activeCount(db, tenantId, conversationId),
    state: notesStateWord(row),
    updated_at: row?.last_refreshed_at ?? null,
  };
}

export function markRefreshDue(db: Db, tenantId: string, conversationId: string, dueAtIso: string): void {
  db.prepare(
    `INSERT INTO conversation_notes_state (tenant_id, conversation_id, refresh_state, due_at)
     VALUES (?, ?, 'due', ?)
     ON CONFLICT(tenant_id, conversation_id) DO UPDATE SET
       refresh_state = CASE WHEN refresh_state = 'running' THEN 'running' ELSE 'due' END,
       due_at = excluded.due_at,
       attempts = CASE WHEN refresh_state = 'running' THEN attempts ELSE 0 END,
       last_error = CASE WHEN refresh_state = 'running' THEN last_error ELSE NULL END,
       version = version + 1`,
  ).run(tenantId, conversationId, dueAtIso);
}

const REFRESH_READY_SQL = `((refresh_state = 'due' AND due_at IS NOT NULL AND due_at <= ?)
       OR (refresh_state = 'running' AND (lease_until IS NULL OR lease_until < ?)))`;

export function leaseRefresh(
  db: Db,
  tenantId: string,
  conversationId: string,
  leaseUntilIso: string,
  nowIso: string,
): NotesStateRow | undefined {
  const res = db
    .prepare(
      `UPDATE conversation_notes_state
       SET refresh_state = 'running', lease_until = ?, attempts = attempts + 1, version = version + 1
       WHERE tenant_id = ? AND conversation_id = ? AND ${REFRESH_READY_SQL}`,
    )
    .run(leaseUntilIso, tenantId, conversationId, nowIso, nowIso);
  return res.changes === 1 ? getNotesState(db, tenantId, conversationId) : undefined;
}

export function listDueRefreshes(db: Db, nowIso: string, limit: number): NotesStateRow[] {
  return db
    .prepare(`SELECT * FROM conversation_notes_state WHERE ${REFRESH_READY_SQL} ORDER BY due_at ASC LIMIT ?`)
    .all(nowIso, nowIso, limit) as NotesStateRow[];
}

export function finishRefreshNoChange(db: Db, tenantId: string, conversationId: string, nowIso: string): void {
  db.prepare(
    `UPDATE conversation_notes_state
     SET refresh_state = 'idle', lease_until = NULL, due_at = NULL, attempts = 0,
         last_error = NULL, last_refreshed_at = ?, version = version + 1
     WHERE tenant_id = ? AND conversation_id = ?`,
  ).run(nowIso, tenantId, conversationId);
}

export function failRefresh(
  db: Db,
  tenantId: string,
  conversationId: string,
  error: string,
  retryAtIso: string,
  maxAttempts: number,
): NotesStateRow | undefined {
  const tx = db.transaction((): NotesStateRow | undefined => {
    const row = getNotesState(db, tenantId, conversationId);
    if (row === undefined) return undefined;
    if (row.attempts >= maxAttempts) {
      db.prepare(
        `UPDATE conversation_notes_state
         SET refresh_state = 'failed', lease_until = NULL, last_error = ?, version = version + 1
         WHERE tenant_id = ? AND conversation_id = ?`,
      ).run(error, tenantId, conversationId);
    } else {
      db.prepare(
        `UPDATE conversation_notes_state
         SET refresh_state = 'due', due_at = ?, lease_until = NULL, last_error = ?, version = version + 1
         WHERE tenant_id = ? AND conversation_id = ?`,
      ).run(retryAtIso, error, tenantId, conversationId);
    }
    return getNotesState(db, tenantId, conversationId);
  });
  return tx.immediate();
}

// --- Asks -------------------------------------------------------------------------

function askRow(db: Db, tenantId: string, conversationId: string, askId: string): AskRow | undefined {
  return db
    .prepare('SELECT * FROM conversation_asks WHERE ask_id = ? AND tenant_id = ? AND conversation_id = ?')
    .get(askId, tenantId, conversationId) as AskRow | undefined;
}

function nextSeq(db: Db, tenantId: string, conversationId: string): number {
  const r = db
    .prepare(
      'SELECT COALESCE(MAX(seq), 0) + 1 AS n FROM conversation_asks WHERE tenant_id = ? AND conversation_id = ?',
    )
    .get(tenantId, conversationId) as { n: number };
  return r.n;
}

export function createAsk(
  db: Db,
  tenantId: string,
  conversationId: string,
  input: { question: unknown; source?: unknown; clientRequestId?: unknown },
  now?: Date,
): { ask: PublicAsk; created: boolean } {
  if (typeof input.question !== 'string') throw new NotesError(400, 'question must be a string');
  const question = input.question.trim();
  if (question.length === 0) throw new NotesError(400, 'Write a question first.');
  if (question.length > ASK_QUESTION_MAX) {
    throw new NotesError(400, `A question can be at most ${ASK_QUESTION_MAX} characters.`);
  }
  const source = input.source === 'spoken' ? 'spoken' : 'typed';
  const key =
    typeof input.clientRequestId === 'string' && CLIENT_REQUEST_ID_RE.test(input.clientRequestId)
      ? input.clientRequestId
      : null;
  const ts = iso(now);
  const tx = db.transaction((): { ask: PublicAsk; created: boolean } => {
    if (key !== null) {
      const prior = db
        .prepare('SELECT * FROM conversation_asks WHERE tenant_id = ? AND client_request_id = ?')
        .get(tenantId, key) as AskRow | undefined;
      if (prior !== undefined) {
        if (prior.conversation_id !== conversationId) throw new NotesError(409, 'client_request_id already used');
        return { ask: toAsk(prior), created: false };
      }
    }
    const askId = 'ca-' + randomBytes(6).toString('hex');
    db.prepare(
      `INSERT INTO conversation_asks
         (ask_id, tenant_id, conversation_id, seq, origin, task_id, question, question_source, state,
          attempts, client_request_id, created_at)
       VALUES (?, ?, ?, ?, 'thread', NULL, ?, ?, 'answering', 0, ?, ?)`,
    ).run(askId, tenantId, conversationId, nextSeq(db, tenantId, conversationId), question, source, key, ts);
    db.prepare(
      `DELETE FROM conversation_asks
       WHERE tenant_id = ? AND conversation_id = ? AND state IN ('answered','failed')
         AND ask_id NOT IN (
           SELECT ask_id FROM conversation_asks
           WHERE tenant_id = ? AND conversation_id = ? AND state IN ('answered','failed')
           ORDER BY seq DESC LIMIT ?)`,
    ).run(tenantId, conversationId, tenantId, conversationId, ASKS_KEEP);
    return { ask: toAsk(askRow(db, tenantId, conversationId, askId) as AskRow), created: true };
  });
  return tx.immediate();
}

export function recordBusyAsk(
  db: Db,
  tenantId: string,
  conversationId: string,
  input: { taskId: string; question: string; answer: string; ack: boolean; answeredBy: string; sourceLine: string },
  now?: Date,
): PublicAsk {
  const ts = iso(now);
  const tx = db.transaction((): PublicAsk => {
    const existing = db
      .prepare(
        `SELECT * FROM conversation_asks
         WHERE tenant_id = ? AND conversation_id = ? AND task_id = ? AND origin = 'busy'`,
      )
      .get(tenantId, conversationId, input.taskId) as AskRow | undefined;
    if (existing !== undefined) return toAsk(existing);
    let question = String(input.question ?? '').trim().slice(0, ASK_QUESTION_MAX);
    if (question === '') question = '(no text)';
    const answer = String(input.answer ?? '').trim().slice(0, ASK_ANSWER_MAX);
    const askId = 'ca-' + randomBytes(6).toString('hex');
    db.prepare(
      `INSERT INTO conversation_asks
         (ask_id, tenant_id, conversation_id, seq, origin, task_id, question, question_source, state,
          attempts, answer, ack, answered_by, source_line, created_at, answered_at)
       VALUES (?, ?, ?, ?, 'busy', ?, ?, 'typed', 'answered', 0, ?, ?, ?, ?, ?, ?)`,
    ).run(
      askId,
      tenantId,
      conversationId,
      nextSeq(db, tenantId, conversationId),
      input.taskId,
      question,
      answer,
      input.ack === true ? 1 : 0,
      input.answeredBy,
      input.sourceLine,
      ts,
      ts,
    );
    return toAsk(askRow(db, tenantId, conversationId, askId) as AskRow);
  });
  return tx.immediate();
}

export function getAsk(db: Db, tenantId: string, conversationId: string, askId: string): PublicAsk | undefined {
  const row = askRow(db, tenantId, conversationId, askId);
  return row === undefined ? undefined : toAsk(row);
}

export function listAsks(db: Db, tenantId: string, conversationId: string): PublicAsk[] {
  return (
    db
      .prepare('SELECT * FROM conversation_asks WHERE tenant_id = ? AND conversation_id = ? ORDER BY seq ASC')
      .all(tenantId, conversationId) as AskRow[]
  ).map(toAsk);
}

export function nextPendingAsks(
  db: Db,
  nowIso: string,
  limit: number,
): Array<{ tenant_id: string; conversation_id: string; ask_id: string; seq: number; question: string; attempts: number }> {
  return db
    .prepare(
      `SELECT a.tenant_id, a.conversation_id, a.ask_id, a.seq, a.question, a.attempts
       FROM conversation_asks a
       WHERE a.state = 'answering'
         AND a.seq = (SELECT MIN(b.seq) FROM conversation_asks b
                      WHERE b.tenant_id = a.tenant_id AND b.conversation_id = a.conversation_id
                        AND b.state = 'answering')
         AND (a.lease_until IS NULL OR a.lease_until < ?)
       ORDER BY a.created_at ASC, a.rowid ASC LIMIT ?`,
    )
    .all(nowIso, limit) as Array<{
    tenant_id: string;
    conversation_id: string;
    ask_id: string;
    seq: number;
    question: string;
    attempts: number;
  }>;
}

export function leaseAsk(db: Db, tenantId: string, askId: string, leaseUntilIso: string, nowIso: string): boolean {
  const res = db
    .prepare(
      `UPDATE conversation_asks SET lease_until = ?, attempts = attempts + 1
       WHERE ask_id = ? AND tenant_id = ? AND state = 'answering' AND (lease_until IS NULL OR lease_until < ?)`,
    )
    .run(leaseUntilIso, askId, tenantId, nowIso);
  return res.changes === 1;
}

function askById(db: Db, tenantId: string, askId: string): PublicAsk | undefined {
  const row = db
    .prepare('SELECT * FROM conversation_asks WHERE ask_id = ? AND tenant_id = ?')
    .get(askId, tenantId) as AskRow | undefined;
  return row === undefined ? undefined : toAsk(row);
}

export function completeAsk(
  db: Db,
  tenantId: string,
  askId: string,
  input: { answer: string; answeredBy: string; sourceLine: string; usage?: Record<string, number> },
  now?: Date,
): PublicAsk | undefined {
  const answer = String(input.answer ?? '').trim().slice(0, ASK_ANSWER_MAX);
  const res = db
    .prepare(
      `UPDATE conversation_asks
       SET state = 'answered', lease_until = NULL, answer = ?, answered_by = ?, source_line = ?,
           usage_json = ?, answered_at = ?, last_error = NULL
       WHERE ask_id = ? AND tenant_id = ? AND state = 'answering'`,
    )
    .run(
      answer,
      input.answeredBy,
      input.sourceLine,
      input.usage === undefined ? null : JSON.stringify(input.usage),
      iso(now),
      askId,
      tenantId,
    );
  return res.changes === 1 ? askById(db, tenantId, askId) : undefined;
}

export function failAsk(db: Db, tenantId: string, askId: string, message: string, _now?: Date): PublicAsk | undefined {
  const res = db
    .prepare(
      `UPDATE conversation_asks SET state = 'failed', lease_until = NULL, last_error = ?
       WHERE ask_id = ? AND tenant_id = ? AND state = 'answering'`,
    )
    .run(message, askId, tenantId);
  return res.changes === 1 ? askById(db, tenantId, askId) : undefined;
}

export function retryAsk(db: Db, tenantId: string, conversationId: string, askId: string): PublicAsk {
  const tx = db.transaction((): PublicAsk => {
    const row = askRow(db, tenantId, conversationId, askId);
    if (row === undefined) throw new NotesError(404, 'not found');
    if (row.state !== 'failed') throw new NotesError(409, 'This question is not waiting for a retry.');
    db.prepare(
      `UPDATE conversation_asks
       SET state = 'answering', attempts = 0, last_error = NULL, lease_until = NULL
       WHERE ask_id = ? AND tenant_id = ? AND conversation_id = ?`,
    ).run(askId, tenantId, conversationId);
    return toAsk(askRow(db, tenantId, conversationId, askId) as AskRow);
  });
  return tx.immediate();
}

export function priorQa(
  db: Db,
  tenantId: string,
  conversationId: string,
  beforeSeq: number,
  maxItems = 10,
  maxChars = 8000,
): Array<{ question: string; answer: string }> {
  const rows = db
    .prepare(
      `SELECT question, answer FROM conversation_asks
       WHERE tenant_id = ? AND conversation_id = ? AND state = 'answered' AND ack = 0 AND seq < ?
       ORDER BY seq DESC`,
    )
    .all(tenantId, conversationId, beforeSeq) as Array<{ question: string; answer: string | null }>;
  const out: Array<{ question: string; answer: string }> = [];
  let used = 0;
  for (const r of rows) {
    if (out.length >= maxItems) break;
    const question = r.question.slice(0, 500);
    const answer = (r.answer ?? '').slice(0, 1500);
    if (used + question.length + answer.length > maxChars) break;
    used += question.length + answer.length;
    out.push({ question, answer });
  }
  return out.reverse();
}
