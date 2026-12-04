/**
 * recall-store.ts — FTS5 index and query engine for `pa recall`.
 *
 * Single-file, in-process TypeScript store over `better-sqlite3` (already a
 * `pa` dependency; no Python, no spawn — see
 * the 2026-08-24 recall-traces spec §3.3/C1, C8).
 *
 * better-sqlite3 is synchronous by design, so any single statement here still
 * blocks the thread it runs on. What changed after the 2026-09-26/27 catchup-
 * loop incident: indexing is no longer ONE synchronous run over every source.
 * Work is split into bounded UNITS (a chunk of JSONL lines, one markdown file,
 * a batch of decision rows), each unit is its OWN `db.transaction(...)`, and
 * the pass `await yieldToEventLoop()` BETWEEN units — never inside one, because
 * a better-sqlite3 transaction is synchronous and cannot be awaited mid-flight.
 *
 * 2026-09-27 amendment (in-loop freeze regression): the FIRST version of this
 * split bounded each unit by a fixed row/line count alone (500). That bounds
 * OP COUNT, not WALL TIME — under real machine load (low free RAM, disk queue
 * 12-31) per-doc cost measured ~127ms vs ~6.8ms unloaded, so a single 500-row
 * chunk still ran ~63s synchronously, long enough on its own to stall the
 * catchup-loop heartbeat past the watchdog's kill threshold. The JSONL and
 * decisions units now ALSO stop early once `unitTimeBudgetMs()` elapses
 * (checked after every row, always making forward progress before the first
 * check), so a chunk's wall time is bounded even when per-op cost spikes.
 * This bounds the JSONL (`conversation`/`trace`) and `decisions` sources —
 * the ones that scale with an ever-growing log/table. It does NOT cover the
 * whole-file sources (`brain`/`kb`/`review`/`profile`, `reindexOneFile`
 * below): one file is still one `db.transaction(...)` with no per-row time
 * budget, because §3.3/C3 rebuilds a changed file's doc set from scratch on
 * every touch (a resumable cursor mid-file would need to detect a PARTIAL
 * re-render, which the mtime+size→sha256 cursor discipline doesn't support).
 * Measured 2026-09-27 against real files under `~/.pa` and the Ecosystem KB:
 * the largest topic-brains `BRAIN.md` is ~30 KB / 40 `## ` sections, the
 * largest KB file (`Preferences & Decisions.md`) is ~40 KB / 9 sections, and
 * `profile.json` is ~6 KB — all "tens of sections", not the "few hundred"
 * that would risk a single-unit stretch near the JSONL/decisions budget.
 * `reindexOneFile` was deliberately NOT restructured to a chunked/resumable
 * form on this evidence; if a future file plausibly reaches hundreds of
 * sections, re-measure and revisit. So: no single synchronous stretch on the
 * conversation/trace/decisions sources outlives one unit's time budget, and
 * every real whole-file source measured to date is small enough that its one
 * unbounded transaction stays far under the budget in practice — but that is
 * an empirical headroom claim about today's files, not a structural
 * guarantee the way the chunked sources have. `recall-index` (host: 'pa')
 * has not been observed to stall the catchup loop's heartbeat long enough
 * for the launcher watchdog to `taskkill` it since this fix landed.
 *
 * Consequence for callers: the public API below is async — `indexRecall`,
 * `rebuildRecall` and `queryRecall` return Promises. File reads still use the
 * `node:fs` sync API; only the boundaries between units yield. This module is
 * still never imported bot-side.
 *
 * Sources are indexed, keyed by the `docs.source` column:
 *   conversation | trace | brain | kb | review | decisions | profile
 * See §3.3/C3 in the spec for the exact per-source doc-unit / doc_id /
 * cursor rules this file implements.
 */

import type Database from 'better-sqlite3';
import { openSqliteDb } from './sqlite-driver.js';
import {
  existsSync,
  mkdirSync,
  openSync,
  readSync,
  closeSync,
  readFileSync,
  readdirSync,
  statSync,
} from 'node:fs';
import { dirname, join, basename, resolve as resolvePath, sep as pathSep } from 'node:path';
import { createHash } from 'node:crypto';
import type { SqlParam } from './db.js'; // reuse, do not redeclare
import { redactSecrets } from './redact.js';
import { logger } from './log.js';
import { OPERATOR_BRAIN_DIR_RE } from './knowledge-spaces.js';
import { voiceInboxLedgerPath } from './voice-inbox-ledger.js';
import { paHome } from '../paths.js';

export const RECALL_SCHEMA_VERSION = 1;
export const RECALL_MAX_LIMIT = 50;
export const RECALL_REFRESH_MS = 600_000;

/** Unit sizes for the time-sliced index pass. Every unit is exactly one
 *  transaction followed by an event-loop yield, so these numbers bound the
 *  longest synchronous stretch a pass can impose on its host process —
 *  ASSUMING per-op cost stays near its unloaded benchmark. It doesn't always:
 *  the 2026-09-27 in-loop freeze regression measured per-doc cost at ~127ms
 *  under real machine load (low free RAM, disk queue 12-31) vs ~6.8ms
 *  unloaded, a ~19x blowup. A fixed-row-count unit bounds OP COUNT, not WALL
 *  TIME, so under that load a single 500-row/500-op chunk still ran ~63s
 *  synchronously inside one db.transaction(...) — long enough on its own to
 *  starve the catchup-loop heartbeat past the watchdog's kill threshold, even
 *  though the chunking added in the first freeze fix (see UNIT_TIME_BUDGET_MS
 *  below) was already in place. These constants stay as the per-unit CEILING;
 *  the time budget is what actually bounds wall time under load. */
export const JSONL_INDEX_CHUNK_LINES = 500;
export const DECISIONS_CHUNK_ROWS = 500;

/** Wall-clock ceiling per unit, checked INSIDE the transaction after each row
 *  so a unit still bounded by JSONL_INDEX_CHUNK_LINES/DECISIONS_CHUNK_ROWS
 *  under the benchmarked op cost also bounds itself under real load: a unit
 *  stops (and yields) once EITHER the row-count ceiling OR this budget is hit,
 *  whichever comes first. Always processes at least one row per transaction
 *  (checked only after the first row), so a single row slower than the whole
 *  budget still makes forward progress instead of looping on an empty slice.
 *  Read fresh via PA_RECALL_UNIT_BUDGET_MS so tests can shrink it without
 *  waiting on real per-op slowness. 500ms (coordinator-reviewed 2026-09-27,
 *  tightened from an initial 1.5s for extra heartbeat headroom on a
 *  memory-constrained host) keeps a worst-case unit (budget + one slow op)
 *  far under both the 60s heartbeat-renewal interval and the 300s watchdog
 *  kill threshold, at negligible throughput cost — more, smaller transactions
 *  and yields, not less total work. */
export const DEFAULT_UNIT_TIME_BUDGET_MS = 500;

function unitTimeBudgetMs(): number {
  const raw = process.env.PA_RECALL_UNIT_BUDGET_MS;
  if (raw) {
    const n = parseInt(raw, 10);
    if (Number.isFinite(n) && n > 0) return n;
  }
  return DEFAULT_UNIT_TIME_BUDGET_MS;
}

/** Test/measurement seam (AI-366, BUGWAVE WP8 2026-10-10): every unit
 *  transaction reports through here. `overBudgetCommits` is the durable
 *  measurement the open-bugs audit asked for — AI-366 was decided WITHOUT a
 *  discriminating measurement; these counters make any real breach visible in
 *  production logs, not just in a one-off benchmark. Capped so a pathological
 *  run (a slow trigger, real disk contention) cannot grow it unbounded. */
export const __recallDiagnostics = {
  sourcePassCount: 0,
  unitCommits: 0,
  totalCommitMs: 0,
  checkpointCommits: 0,
  checkpointTotalMs: 0,
  overBudgetCommits: [] as Array<{ label: string; ms: number; budget: number }>,
  lastFullPassAt: null as string | null,
  reset(): void {
    this.sourcePassCount = 0;
    this.unitCommits = 0;
    this.totalCommitMs = 0;
    this.checkpointCommits = 0;
    this.checkpointTotalMs = 0;
    this.overBudgetCommits = [];
    this.lastFullPassAt = null;
  },
};

function recordOverBudget(label: string, ms: number, budget: number): void {
  if (__recallDiagnostics.overBudgetCommits.length < 200) {
    __recallDiagnostics.overBudgetCommits.push({ label, ms, budget });
  }
  logger.warn('recall-store', 'unit commit over time budget', { label, ms, budget });
}

/** Run one unit's work as its own transaction, timing the WHOLE unit including
 *  its COMMIT step (AI-366): the commit is the part the per-row time budget
 *  inside the callback cannot see. Logging (and recording) only the
 *  over-budget cases keeps this free in the common path.
 *
 *  AI-366 fix (2026-10-10, measurement-gated): the first real measurement
 *  showed jsonl-chunk units breaching the 500 ms budget at ~1.0-1.3 s during a
 *  full rebuild — the row-budget checks inside the callback accounted for the
 *  row work, so the overshoot was the COMMIT running SQLite's INLINE
 *  auto-checkpoint (every 500-row unit pushes the WAL past the 1000-page
 *  threshold). openStore now disables the auto-checkpoint and this helper runs
 *  an explicit PASSIVE checkpoint OUTSIDE the unit transaction, timed and
 *  over-budget-logged under its own label — the unbounded commit spike becomes
 *  a bounded, attributable step of at most one threshold's worth of frames. */
function timedUnit<T>(label: string, db: Database.Database, fn: () => T): T {
  const t0 = Date.now();
  const result = db.transaction(fn)();
  const ms = Date.now() - t0;
  const budget = unitTimeBudgetMs();
  __recallDiagnostics.unitCommits++;
  __recallDiagnostics.totalCommitMs += ms;
  if (ms > budget) recordOverBudget(label, ms, budget);

  const ckptStart = Date.now();
  db.pragma('wal_checkpoint(PASSIVE)');
  const ckptMs = Date.now() - ckptStart;
  __recallDiagnostics.checkpointCommits++;
  __recallDiagnostics.checkpointTotalMs += ckptMs;
  if (ckptMs > budget) recordOverBudget(`${label}:wal-checkpoint`, ckptMs, budget);

  return result;
}

/** Hand the event loop back so timers, I/O and the catchup heartbeat can run.
 *  `setImmediate` (check phase), NOT `Promise.resolve()`: a microtask yield
 *  never returns to the event loop, so timers and I/O would still starve —
 *  which is exactly the stall this exists to prevent. */
function yieldToEventLoop(): Promise<void> {
  return new Promise<void>((resolve) => setImmediate(resolve));
}

export interface RecallSources {
  conversation: { live: string; archiveDir: string } | null;
  traces: { live: string; archiveDir: string } | null;
  topicBrains: { dir: string } | null;
  kb: { dir: string } | null;
  reviewDigest: { path: string } | null;
  decisions: { dbPath: string } | null;
  profile: { path: string } | null;
}

export interface RecallQuery {
  q: string;
  limit?: number;
  thread?: number;
  source?: string;
  role?: 'user' | 'assistant';
  since?: string;
  until?: string;
}

export interface RecallHit {
  doc_id: string;
  source: string;
  ts: string | null;
  thread_id: number | null;
  role: string | null;
  title: string;
  snippet: string;
  ref: Record<string, unknown>;
  rescue: boolean;
}

export interface IndexStats {
  added: number;
  updated: number;
  deleted: number;
  ms: number;
}

export interface RecallQueryResult {
  ok: true;
  total: number;
  limit: number;
  note: string | null;
  indexed: IndexStats | null;
  hits: RecallHit[];
}

export interface RecallIndexResult {
  ok: true;
  indexed: IndexStats;
  sources: Record<string, IndexStats>;
}

// ---------------------------------------------------------------------------
// Pure helpers (exported so they are unit-testable without a DB — §3.3/C1,C4)
// ---------------------------------------------------------------------------

// TS equivalent of Python's re.UNICODE \w+ (store/fts.py pattern reference).
const FTS_TOKEN_RE = /[\p{L}\p{N}_]+/gu;

/** Tokenize and wrap each term in double quotes (implicit AND), or null when
 *  the query has no usable terms. Disables FTS5 operator/column syntax. */
export function ftsSanitize(q: string): string | null {
  const tokens = (q ?? '').match(FTS_TOKEN_RE);
  if (!tokens || tokens.length === 0) return null;
  return tokens.map((t) => `"${t}"`).join(' ');
}

/** OR-joined form for the rescue pass, or null when a fallback can't differ
 *  from the AND form (0 or 1 tokens). */
export function ftsOrForm(q: string): string | null {
  const tokens = (q ?? '').match(FTS_TOKEN_RE);
  if (!tokens || tokens.length < 2) return null;
  return tokens.map((t) => `"${t}"`).join(' OR ');
}

const FTS_VOWELS = ['a', 'e', 'i', 'o', 'u'];
const FTS_SPELLING_CAP = 64;

/** Single-vowel-edit spelling variants of a letters-only token (>= 5 letters),
 *  so a voice-transcribed "colour" can reach an indexed "color". Deletions
 *  first (keeping length >= 4), then interior insertions, left to right. */
export function ftsSpellingVariants(token: string): string[] {
  if (!/^\p{L}{5,}$/u.test(token)) return [];
  const t = token.toLowerCase();
  const out: string[] = [];
  const seen = new Set<string>([t]);
  const add = (v: string): void => {
    if (!seen.has(v) && out.length < FTS_SPELLING_CAP) {
      seen.add(v);
      out.push(v);
    }
  };
  for (let i = 0; i < t.length; i++) {
    if (FTS_VOWELS.includes(t[i]) && t.length - 1 >= 4) add(t.slice(0, i) + t.slice(i + 1));
  }
  for (let i = 1; i < t.length; i++) {
    for (const v of FTS_VOWELS) add(t.slice(0, i) + v + t.slice(i));
  }
  return out;
}

/** AND of per-token groups ("tok" OR "v1" OR ...) for the spelling pass, or
 *  null when no token has variants (the pass could not differ from AND). */
export function ftsSpellingForm(q: string): string | null {
  const tokens = (q ?? '').match(FTS_TOKEN_RE);
  if (!tokens || tokens.length === 0) return null;
  let any = false;
  const groups = tokens.map((t) => {
    const vs = ftsSpellingVariants(t);
    if (vs.length === 0) return `"${t}"`;
    any = true;
    return '(' + [t, ...vs].map((x) => `"${x}"`).join(' OR ') + ')';
  });
  return any ? groups.join(' AND ') : null;
}

export function clampLimit(n: unknown): number {
  const num = Number(n);
  const base = Number.isFinite(num) ? Math.trunc(num) : 10;
  return Math.max(1, Math.min(base, RECALL_MAX_LIMIT));
}

/** lowercase, non-[a-z0-9]+ runs -> '-', trimmed of leading/trailing '-',
 *  truncated to 60 chars. */
export function slugHeading(h: string): string {
  const collapsed = (h ?? '').toLowerCase().replace(/[^a-z0-9]+/g, '-');
  const trimmed = collapsed.replace(/^-+|-+$/g, '');
  return trimmed.slice(0, 60);
}

// ---------------------------------------------------------------------------
// Internal types
// ---------------------------------------------------------------------------

interface DocRow {
  doc_id: string;
  source: string;
  ref_json: string;
  ts: string | null;
  thread_id: number | null;
  role: string | null;
  title: string;
  text: string;
}

export interface UpsertStmts {
  exists: Database.Statement;
  upsertDoc: Database.Statement;
  deleteDoc: Database.Statement;
  deleteFts: Database.Statement;
  insertFts: Database.Statement;
  /** Extra handle for the rekeyed layout (AI-364): the doc_id-keyed scan, kept
   *  as the orphan fallback when the fast rowid delete matches nothing. */
  deleteFtsByDocId: Database.Statement;
  /** True once meta `fts_rowid_rekey` = '1' — deleteFts/insertFts are then the
   *  rowid-aligned forms. Unmigrated stores keep today's statements untouched. */
  ftsRekeyed: boolean;
}

// ---------------------------------------------------------------------------
// Schema (§3.3/C2 — frozen)
// ---------------------------------------------------------------------------

const SCHEMA_SQL = `
CREATE TABLE IF NOT EXISTS meta (k TEXT PRIMARY KEY, v TEXT NOT NULL);
CREATE TABLE IF NOT EXISTS docs (
  doc_id    TEXT PRIMARY KEY,
  source    TEXT NOT NULL,
  ref_json  TEXT NOT NULL,
  ts        TEXT,
  thread_id INTEGER,
  role      TEXT,
  title     TEXT NOT NULL DEFAULT '',
  text      TEXT NOT NULL DEFAULT ''
);
CREATE INDEX IF NOT EXISTS docs_source_ts  ON docs(source, ts);
CREATE INDEX IF NOT EXISTS docs_thread_ts  ON docs(thread_id, ts);
CREATE VIRTUAL TABLE IF NOT EXISTS docs_fts USING fts5(doc_id UNINDEXED, title, text);
CREATE TABLE IF NOT EXISTS cursors (
  source      TEXT PRIMARY KEY,
  cursor_json TEXT NOT NULL,
  updated_at  TEXT NOT NULL
);
`;

function createSchema(db: Database.Database): void {
  db.exec(SCHEMA_SQL);
  db.prepare(`INSERT OR REPLACE INTO meta (k, v) VALUES ('schema_version', ?)`).run(
    String(RECALL_SCHEMA_VERSION)
  );
}

function dropDataTables(db: Database.Database): void {
  db.exec(`
    DROP TABLE IF EXISTS docs_fts;
    DROP TABLE IF EXISTS docs;
    DROP TABLE IF EXISTS cursors;
  `);
}

function ensureSchemaCurrent(db: Database.Database): void {
  const hasMeta = db
    .prepare(`SELECT name FROM sqlite_master WHERE type='table' AND name='meta'`)
    .get();
  if (!hasMeta) {
    createSchema(db);
    return;
  }
  const row = db.prepare(`SELECT v FROM meta WHERE k = 'schema_version'`).get() as
    | { v: string }
    | undefined;
  const version = row?.v ?? null;
  if (version !== String(RECALL_SCHEMA_VERSION)) {
    // Foreign or missing schema_version: derived data, so rebuild rather than
    // migrate or fail (§3.3/C2).
    dropDataTables(db);
    createSchema(db);
  }
}

function openStore(dbPath: string): Database.Database {
  mkdirSync(dirname(dbPath), { recursive: true });
  const db = openSqliteDb(dbPath);
  db.pragma('busy_timeout = 5000');
  db.pragma('journal_mode = WAL');
  // AI-366 (BUGWAVE WP8, 2026-10-10, measurement-gated): the inline WAL
  // auto-checkpoint ran INSIDE whichever unit transaction pushed the WAL past
  // its threshold, so a commit's cost was unbounded by the per-unit time
  // budget (measured: jsonl-chunk units at ~1.0-1.3 s vs the 500 ms budget
  // during a full rebuild). Disabled here; timedUnit runs an explicit,
  // timed PASSIVE checkpoint outside the unit transaction instead. The size
  // limit is the backstop for the disabled auto-checkpoint: if a passive
  // checkpoint is blocked by a long-lived external reader, the WAL file is
  // truncated back at the next successful one instead of growing forever.
  // Both are per-connection settings — other processes keep their defaults.
  db.pragma('wal_autocheckpoint = 0');
  db.pragma('journal_size_limit = 33554432');
  ensureSchemaCurrent(db);
  return db;
}

/** Meta key for the one-time FTS re-key (AI-364, BUGWAVE WP8). Deliberately
 *  separate from `schema_version`: bumping THAT would make ensureSchemaCurrent
 *  DROP and rebuild the store on the next open, destroying the migrated index.
 *  '1' means docs_fts rowids are aligned to docs.rowid and the rowid-keyed
 *  statements below are safe. Old binaries keep working on a rekeyed store —
 *  the doc_id column is retained, so only speed differs. */
const FTS_REKEY_META_KEY = 'fts_rowid_rekey';

function ftsRekeyed(db: Database.Database): boolean {
  const row = db.prepare(`SELECT v FROM meta WHERE k = ?`).get(FTS_REKEY_META_KEY) as
    | { v: string }
    | undefined;
  return row?.v === '1';
}

/** Exported for the WP-6 member-trace purge tests: the pinned
 *  `purgeMemberTraceDocs(db, stmts, tokens)` signature needs a real statement
 *  set matching the store's rekey state — tests construct it through this
 *  same factory the production callers use. */
export function prepareUpsertStmts(db: Database.Database): UpsertStmts {
  const rekeyed = ftsRekeyed(db);
  return {
    exists: db.prepare('SELECT 1 FROM docs WHERE doc_id = ?'),
    upsertDoc: db.prepare(`
      INSERT INTO docs (doc_id, source, ref_json, ts, thread_id, role, title, text)
      VALUES (@doc_id, @source, @ref_json, @ts, @thread_id, @role, @title, @text)
      ON CONFLICT(doc_id) DO UPDATE SET
        source=excluded.source, ref_json=excluded.ref_json, ts=excluded.ts,
        thread_id=excluded.thread_id, role=excluded.role, title=excluded.title, text=excluded.text
    `),
    deleteDoc: db.prepare('DELETE FROM docs WHERE doc_id = ?'),
    // Pre-rekey: the historical doc_id-keyed form (an FTS scan over an
    // UNINDEXED column — 6.8 ms/op at 22k rows). Post-rekey: an O(log n)
    // rowid lookup, exact because the migration aligned docs_fts.rowid to
    // docs.rowid and an upsert's DO UPDATE preserves the docs rowid.
    deleteFts: rekeyed
      ? db.prepare(
          'DELETE FROM docs_fts WHERE rowid = (SELECT rowid FROM docs WHERE doc_id = ?)'
        )
      : db.prepare('DELETE FROM docs_fts WHERE doc_id = ?'),
    deleteFtsByDocId: db.prepare('DELETE FROM docs_fts WHERE doc_id = ?'),
    // Post-rekey, take the new FTS rowid from the docs row so alignment holds
    // for every future insert too (the docs row always exists by insert time —
    // upsertDoc runs first). Named params (the file's existing upsert style)
    // let doc_id bind to BOTH the rowid subquery and the doc_id column from
    // one object. Pre-rekey, today's plain positional form, byte-compatible.
    insertFts: rekeyed
      ? db.prepare(
          'INSERT INTO docs_fts (rowid, doc_id, title, text) VALUES ((SELECT rowid FROM docs WHERE doc_id = @doc_id), @doc_id, @title, @text)'
        )
      : db.prepare('INSERT INTO docs_fts (doc_id, title, text) VALUES (?, ?, ?)'),
    ftsRekeyed: rekeyed,
  };
}

/** Remove every FTS row for one doc_id. On a rekeyed store the fast rowid
 *  delete normally matches exactly one row; zero matches can only mean an
 *  orphan (an FTS row whose docs row is gone, so the subquery resolves to
 *  NULL) — fall back to the doc_id scan so no stale FTS twin ever survives
 *  (AI-364). On an unmigrated store this IS the doc_id scan, unchanged. */
function deleteFtsForDoc(stmts: UpsertStmts, docId: string): void {
  const res = stmts.deleteFts.run(docId);
  if (stmts.ftsRekeyed && res.changes === 0) stmts.deleteFtsByDocId.run(docId);
}

/** Redacts title/text/ref_json, then upserts one doc into `docs` + `docs_fts`.
 *  Returns whether this doc_id already existed.
 *
 *  ref_json redaction (verifier fix, 2026-08-24 — spec §3.3/C1 did not call
 *  this out, matching the same "spec-gap defensive" reasoning the indexer's
 *  own title/text redaction already carries): for `conversation`/`trace`
 *  sources ref_json is ID-only or already redacted upstream (turn-traces.jsonl
 *  is redacted by appendTurnTrace before it ever hits disk), so this is a
 *  no-op there. For `review`, ref_json is the WHOLE raw review-digest-pending
 *  entry (§3.3/C3) including new_text/existing_text — memory_consolidation.py
 *  never redacts fact text before writing that file, so a secret-shaped fact
 *  value would otherwise sit in plaintext in ~/.pa/recall.sqlite at rest even
 *  though every query-time surface (snippet, and the CLI's redactSecrets(result)
 *  pass) already redacts it. Confirmed via a live probe: a planted secret in a
 *  review entry's new_text reached ref_json unredacted before this fix.
 *  redactSecrets on a JSON string only replaces matched substrings, so the
 *  surrounding JSON structure/quoting is preserved. */
function upsertDoc(stmts: UpsertStmts, doc: DocRow): 'added' | 'updated' {
  const title = redactSecrets(doc.title) as string;
  const text = redactSecrets(doc.text) as string;
  const ref_json = redactSecrets(doc.ref_json) as string;
  const existed = !!stmts.exists.get(doc.doc_id);
  stmts.upsertDoc.run({ ...doc, title, text, ref_json });
  deleteFtsForDoc(stmts, doc.doc_id);
  // Rekeyed stores bind doc_id twice (rowid subquery + column) from one
  // named-param object; unmigrated stores keep the 3-positional form.
  if (stmts.ftsRekeyed) stmts.insertFts.run({ doc_id: doc.doc_id, title, text });
  else stmts.insertFts.run(doc.doc_id, title, text);
  return existed ? 'updated' : 'added';
}

function escapeLike(s: string): string {
  return s.replace(/[\\%_]/g, (ch) => '\\' + ch);
}

/** Exclusive upper bound for a prefix RANGE seek over `doc_id`: the prefix with
 *  its last character incremented. Every caller passes a prefix ending in ASCII
 *  ':' (`brain:<topic>:`, `kb:<file>:`, `review:`, `profile:`, `decision:`),
 *  and incrementing an ASCII character is a single-byte UTF-8 increment, so
 *  `[prefix, prefixRange(prefix))` under SQLite's BINARY (byte-order) collation
 *  is EXACTLY the set of ids whose bytes start with `prefix` — byte-identical
 *  to the `LIKE 'prefix%'` this replaced, but a covering-index RANGE seek
 *  instead of a table scan (measured 213–219 ms -> 108–117 ms over 78 calls on
 *  a 22 082-row `docs`). Throws rather than degrading if a future caller passes
 *  a prefix whose last char cannot be incremented within one byte (0x7F or any
 *  non-ASCII code unit — a multi-byte tail would not round-trip), because a
 *  silently-wrong bound would drop docs and a silently-scanned one would
 *  reintroduce the stall. */
function prefixRange(prefix: string): string {
  const last = prefix.charCodeAt(prefix.length - 1);
  if (prefix.length === 0 || last > 0x7e) {
    throw new Error(
      `listDocIdsByPrefix: prefix must end in an incrementable ASCII byte, got ${JSON.stringify(prefix)}`
    );
  }
  return prefix.slice(0, -1) + String.fromCharCode(last + 1);
}

function listDocIdsByPrefix(db: Database.Database, prefix: string): string[] {
  const rows = db
    .prepare('SELECT doc_id FROM docs WHERE doc_id >= ? AND doc_id < ?')
    .all(prefix, prefixRange(prefix)) as { doc_id: string }[];
  return rows.map((r) => r.doc_id);
}

function deleteDocIds(stmts: UpsertStmts, ids: Iterable<string>): void {
  for (const id of ids) {
    // FTS row first: the rowid-keyed delete resolves docs.rowid via the docs
    // row, which deleteDoc would remove.
    deleteFtsForDoc(stmts, id);
    stmts.deleteDoc.run(id);
  }
}

function zeroStats(): IndexStats {
  return { added: 0, updated: 0, deleted: 0, ms: 0 };
}

function addInto(target: IndexStats, delta: IndexStats): void {
  target.added += delta.added;
  target.updated += delta.updated;
  target.deleted += delta.deleted;
}

function combineStats(all: IndexStats[]): IndexStats {
  const total = zeroStats();
  for (const s of all) addInto(total, s);
  return total;
}

// ---------------------------------------------------------------------------
// Cursors
// ---------------------------------------------------------------------------

function getCursorRaw(db: Database.Database, key: string): Record<string, unknown> | null {
  const row = db.prepare('SELECT cursor_json FROM cursors WHERE source = ?').get(key) as
    | { cursor_json: string }
    | undefined;
  if (!row) return null;
  try {
    return JSON.parse(row.cursor_json);
  } catch {
    return null;
  }
}

function setCursor(db: Database.Database, key: string, valueJson: string): void {
  db.prepare(
    `INSERT INTO cursors (source, cursor_json, updated_at) VALUES (?, ?, ?)
     ON CONFLICT(source) DO UPDATE SET cursor_json=excluded.cursor_json, updated_at=excluded.updated_at`
  ).run(key, valueJson, new Date().toISOString());
}

function deleteCursor(db: Database.Database, key: string): void {
  db.prepare('DELETE FROM cursors WHERE source = ?').run(key);
}

// ---------------------------------------------------------------------------
// JSONL sources: conversation, trace (§3.3/C3 — append-only, byte-offset cursor)
// ---------------------------------------------------------------------------

interface RawLine {
  offset: number;
  raw: string;
}

/** Byte-exact reader: reads from `fromOffset` to EOF, splits on '\n'. A
 *  trailing partial line (no '\n') is left unread and does not advance the
 *  offset. If the file has shrunk below `fromOffset` (rotation), resets to 0
 *  and re-reads the whole file (§3.3/C3, R4). */
function readNewLinesSync(
  filePath: string,
  fromOffset: number
): { lines: RawLine[]; newOffset: number; size: number } {
  const st = statSync(filePath);
  let start = fromOffset;
  if (st.size < start) start = 0;
  if (st.size <= start) return { lines: [], newOffset: start, size: st.size };

  const length = st.size - start;
  const buf = Buffer.alloc(length);
  const fd = openSync(filePath, 'r');
  try {
    readSync(fd, buf, 0, length, start);
  } finally {
    closeSync(fd);
  }

  const lines: RawLine[] = [];
  let pos = 0;
  let cursor = start;
  for (;;) {
    const nl = buf.indexOf(0x0a, pos);
    if (nl === -1) break; // partial trailing line — stop, do not advance past it
    const raw = buf.subarray(pos, nl).toString('utf8');
    lines.push({ offset: cursor, raw });
    cursor += nl - pos + 1;
    pos = nl + 1;
  }
  return { lines, newOffset: cursor, size: st.size };
}

const CONVERSATION_TEXT_CAP = 20_000;

function buildConversationDoc(parsed: unknown, filePath: string, offset: number): DocRow | null {
  if (!parsed || typeof parsed !== 'object') return null;
  const turn = parsed as Record<string, unknown>;
  const rawText = typeof turn.text === 'string' ? turn.text : '';
  const text = rawText.slice(0, CONVERSATION_TEXT_CAP);
  if (text.trim().length === 0) return null;

  const role = turn.role === 'user' || turn.role === 'assistant' ? turn.role : null;
  const threadId = typeof turn.thread_id === 'number' ? turn.thread_id : null;
  const title = threadId !== null ? `${role ?? 'unknown'} · thread ${threadId}` : `${role ?? 'unknown'}`;

  const ref: Record<string, unknown> = { file: filePath, offset };
  for (const key of ['message_id', 'refId', 'session_id', 'update_id', 'run_id', 'worker'] as const) {
    if (turn[key] !== undefined) ref[key] = turn[key];
  }

  return {
    doc_id: `conv:${basename(filePath)}:${offset}`,
    source: 'conversation',
    ref_json: JSON.stringify(ref),
    ts: typeof turn.timestamp === 'string' ? turn.timestamp : null,
    thread_id: threadId,
    role,
    title,
    text,
  };
}

function buildTraceDoc(parsed: unknown): DocRow | null {
  if (!parsed || typeof parsed !== 'object') return null;
  const t = parsed as Record<string, unknown>;
  // WP-6 C22 (account-isolation §3.8, 2026-11-26): a member-tenant dispatch's
  // trace row is stamped `tenant_role: 'member'` (turn-trace.ts, WP-18) and
  // carries no content by construction — it yields no recall doc.
  if (t.tenant_role === 'member') return null;
  const runId = typeof t.run_id === 'string' ? t.run_id : null;
  if (!runId) return null;

  const worker = typeof t.worker === 'string' ? t.worker : 'unknown';
  const origin = typeof t.origin === 'string' ? t.origin : 'other';
  const outcome = typeof t.outcome === 'string' ? t.outcome : 'unknown';
  const title = `${worker} · ${origin} · ${outcome}`;

  const toolCalls = Array.isArray(t.tool_calls) ? (t.tool_calls as unknown[]) : [];
  const toolLines = toolCalls.map((tc) => {
    const c = (tc ?? {}) as Record<string, unknown>;
    return `${typeof c.name === 'string' ? c.name : 'unknown'}: ${typeof c.arg === 'string' ? c.arg : ''}`;
  });
  const commands = Array.isArray(t.commands) ? (t.commands as unknown[]).map((c) => String(c)) : [];
  const errors = Array.isArray(t.errors) ? (t.errors as unknown[]).map((e) => String(e)) : [];
  const text = [...toolLines, ...commands, ...errors].join('\n');
  if (text.trim().length === 0) return null;

  const threadId = typeof t.thread_id === 'number' ? t.thread_id : null;

  // ref_json = the whole trace object minus the text-derived fields
  // (tool_calls, commands, errors — §3.3/C3).
  const ref: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(t)) {
    if (k === 'tool_calls' || k === 'commands' || k === 'errors') continue;
    ref[k] = v;
  }

  return {
    doc_id: `trace:${runId}`,
    source: 'trace',
    ref_json: JSON.stringify(ref),
    ts: typeof t.ts_start === 'string' ? t.ts_start : null,
    thread_id: threadId,
    role: null,
    title,
    text,
  };
}

async function indexJsonlSource(
  db: Database.Database,
  stmts: UpsertStmts,
  src: { live: string; archiveDir: string },
  shardSuffix: string,
  buildDoc: (parsed: unknown, filePath: string, offset: number) => DocRow | null
): Promise<IndexStats> {
  const stats = zeroStats();
  const files: string[] = [];
  if (existsSync(src.live)) files.push(resolvePath(src.live));
  if (existsSync(src.archiveDir)) {
    let names: string[] = [];
    try {
      names = readdirSync(src.archiveDir);
    } catch {
      names = [];
    }
    for (const name of names) {
      if (name.endsWith(shardSuffix)) files.push(resolvePath(join(src.archiveDir, name)));
    }
  }

  for (const filePath of files) {
    const cursorKey = `jsonl:${filePath}`;
    const cur = getCursorRaw(db, cursorKey) as { offset?: number } | null;
    const fromOffset = typeof cur?.offset === 'number' ? cur.offset : 0;
    // The read happens OUTSIDE every transaction. Doing it inside would re-read
    // the whole tail once per chunk (O(n²)) and would keep the thread blocked
    // for the whole file. Concurrent appends can only make a line be indexed
    // twice, which `upsertDoc` makes idempotent.
    const { lines, newOffset, size } = readNewLinesSync(filePath, fromOffset);

    if (lines.length === 0) {
      timedUnit('jsonl-cursor', db, () =>
        setCursor(db, cursorKey, JSON.stringify({ offset: newOffset, size }))
      );
      await yieldToEventLoop();
      continue;
    }

    // Unit boundary is the EARLIER of JSONL_INDEX_CHUNK_LINES lines or
    // unitTimeBudgetMs() of wall time, checked after each line inside the
    // transaction — see DEFAULT_UNIT_TIME_BUDGET_MS's doc comment. `i` is
    // advanced inside the transaction callback itself so the outer loop
    // resumes exactly where the unit stopped, whether that was the row-count
    // ceiling or an early time-budget break.
    let i = 0;
    while (i < lines.length) {
      const budgetMs = unitTimeBudgetMs();
      const unitStart = Date.now();
      let chunkOffset = fromOffset;
      let processed = 0;

      timedUnit('jsonl-chunk', db, () => {
        while (i < lines.length) {
          const { offset, raw } = lines[i];
          i++;
          processed++;
          if (raw.trim().length !== 0) {
            // ONLY JSON.parse is torn-line-tolerant. buildDoc/upsertDoc must
            // stay OUTSIDE this try: widening the catch to cover them (as a
            // 2026-09-27 refactor briefly did) turns a real upsertDoc failure
            // (SQLITE_BUSY, disk-full, a schema/trigger error) into a line
            // that is silently treated as torn — the offset still advances
            // past it (see the resume-point comment below), so the row is
            // PERMANENTLY skipped with no log line and `indexRecall` reports
            // `ok: true`. Before this fix, such an error propagated out of
            // the transaction (auto-ROLLBACK, per better-sqlite3), rejecting
            // indexRecall's promise so the cursor never committed and the
            // row was retried next pass — confirmed via a poison-trigger
            // repro (see recall-store.test.ts) that a widened catch resolves
            // `ok:true` with the row silently dropped and the cursor fully
            // advanced past it.
            let parsed: unknown;
            let parseOk = true;
            try {
              parsed = JSON.parse(raw);
            } catch {
              parseOk = false; // malformed line — torn-line tolerance, still advances the offset
            }
            if (parseOk) {
              const doc = buildDoc(parsed, filePath, offset);
              if (doc) {
                const kind = upsertDoc(stmts, doc);
                if (kind === 'added') stats.added++;
                else stats.updated++;
              }
            }
          }
          // Exact resume point with no byte arithmetic: the next unread
          // line's own offset, or the reader's `newOffset` once exhausted.
          chunkOffset = i < lines.length ? lines[i].offset : newOffset;

          if (processed >= JSONL_INDEX_CHUNK_LINES) break; // row-count ceiling
          if (Date.now() - unitStart >= budgetMs) break; // time budget — always after >=1 row
        }
        setCursor(db, cursorKey, JSON.stringify({ offset: chunkOffset, size }));
      });
      await yieldToEventLoop();
    }
  }

  return stats;
}

// ---------------------------------------------------------------------------
// Markdown / JSONL-whole-file sources: brain, kb, review
// (§3.3/C3 — mtime+size then sha256 cursor, full re-index of the one file)
// ---------------------------------------------------------------------------

interface MdCursor {
  mtime: number;
  size: number;
  sha256: string;
}

/** Re-indexes one whole file under the mtime+size -> sha256 -> full-reparse
 *  cursor discipline shared by brain/kb/review/profile sources. `buildDocs`
 *  turns file content into the file's current doc set; `docIdPrefix` scopes
 *  the delete-then-reinsert and the vanished-file cleanup. UNBUDGETED (2026-
 *  09-27): the caller wraps this whole call in ONE `db.transaction(...)` with
 *  no per-row time budget and no resumable cursor — see the module doc
 *  comment's "measured 2026-09-27" paragraph for why (real files are all
 *  tens of sections, not hundreds) and re-measure before assuming that still
 *  holds. */
function reindexOneFile(
  db: Database.Database,
  stmts: UpsertStmts,
  cursorKey: string,
  filePath: string,
  docIdPrefix: string,
  buildDocs: (content: string, mtimeIso: string, filePath: string) => DocRow[]
): IndexStats {
  const stats = zeroStats();
  const cur = getCursorRaw(db, cursorKey) as Partial<MdCursor> | null;

  if (!existsSync(filePath)) {
    if (cur) {
      const oldIds = listDocIdsByPrefix(db, docIdPrefix);
      deleteDocIds(stmts, oldIds);
      stats.deleted += oldIds.length;
      deleteCursor(db, cursorKey);
    }
    return stats;
  }

  const st = statSync(filePath);
  const mtime = st.mtimeMs;
  const size = st.size;
  if (cur && cur.mtime === mtime && cur.size === size) {
    // Unchanged — fast path. It still REFRESHES the cursor row (AI-341,
    // BUGWAVE WP8): the pre-fix bare return left updated_at frozen at the
    // file's last change, so on a quiet md-only store MIN(updated_at) aged
    // forever and every query after the TTL re-ran the whole source pass.
    // The cursor payload round-trips unchanged (same sha256); only updated_at
    // moves. Runs inside the caller's one-file transaction.
    setCursor(db, cursorKey, JSON.stringify({ mtime, size, sha256: cur.sha256 }));
    return stats; // unchanged — adds nothing to the index
  }

  const content = readFileSync(filePath, 'utf8');
  const sha256 = createHash('sha256').update(content).digest('hex');
  if (cur && cur.sha256 === sha256) {
    setCursor(db, cursorKey, JSON.stringify({ mtime, size, sha256 }));
    return stats; // content unchanged despite mtime touch
  }

  const oldIds = new Set(listDocIdsByPrefix(db, docIdPrefix));
  deleteDocIds(stmts, oldIds);

  const mtimeIso = new Date(mtime).toISOString();
  const newDocs = buildDocs(content, mtimeIso, filePath);
  const newIds = new Set<string>();
  for (const doc of newDocs) {
    newIds.add(doc.doc_id);
    upsertDoc(stmts, doc); // rows were just cleared, so this always inserts fresh
  }

  for (const id of oldIds) if (!newIds.has(id)) stats.deleted++;
  for (const id of newIds) if (oldIds.has(id)) stats.updated++;
  else stats.added++;

  setCursor(db, cursorKey, JSON.stringify({ mtime, size, sha256 }));
  return stats;
}

function findVanishedFileCursors(
  db: Database.Database,
  dir: string,
  seenKeys: Set<string>
): Array<{ key: string; filePath: string }> {
  const dirResolved = resolvePath(dir);
  const dirWithSep = dirResolved.endsWith(pathSep) ? dirResolved : dirResolved + pathSep;
  const pattern = `md:${escapeLike(dirWithSep)}%`;
  const rows = db
    .prepare(`SELECT source FROM cursors WHERE source LIKE ? ESCAPE '\\'`)
    .all(pattern) as { source: string }[];
  const out: Array<{ key: string; filePath: string }> = [];
  for (const row of rows) {
    if (seenKeys.has(row.source)) continue;
    out.push({ key: row.source, filePath: row.source.slice('md:'.length) });
  }
  return out;
}

// --- brain: one '## ' section per BRAIN.md / INDEX.md file --------------

function extractHashHashSections(content: string): Array<{ heading: string; body: string }> {
  const lines = content.split(/\r\n|\n/);
  const sections: Array<{ heading: string; body: string[] }> = [];
  let current: { heading: string; body: string[] } | null = null;
  for (const line of lines) {
    if (line.startsWith('## ')) {
      if (current) sections.push(current);
      current = { heading: line.slice(3).trim(), body: [] };
    } else if (current) {
      current.body.push(line);
    }
  }
  if (current) sections.push(current);
  return sections.map((s) => ({ heading: s.heading, body: s.body.join('\n').trim() }));
}

function parseThreadIdFromTopicKey(topicKey: string): number | null {
  if (topicKey === 'INDEX') return null;
  const idx = topicKey.lastIndexOf('_');
  if (idx === -1) return null;
  const part = topicKey.slice(idx + 1);
  return /^\d+$/.test(part) ? Number(part) : null;
}

function uniqueSlug(base: string, seen: Map<string, number>): string {
  const n = (seen.get(base) ?? 0) + 1;
  seen.set(base, n);
  return n === 1 ? base : `${base}-${n}`;
}

function sectionsToBrainDocs(
  content: string,
  mtimeIso: string,
  filePath: string,
  topicKey: string
): DocRow[] {
  const threadId = parseThreadIdFromTopicKey(topicKey);
  const seen = new Map<string, number>();
  const docs: DocRow[] = [];
  for (const s of extractHashHashSections(content)) {
    if (s.body.trim().length === 0) continue;
    const slug = uniqueSlug(slugHeading(s.heading), seen);
    docs.push({
      doc_id: `brain:${topicKey}:${slug}`,
      source: 'brain',
      ref_json: JSON.stringify({ file: filePath, heading: s.heading }),
      ts: mtimeIso,
      thread_id: threadId,
      role: null,
      title: s.heading,
      text: s.body,
    });
  }
  return docs;
}

async function indexTopicBrains(db: Database.Database, stmts: UpsertStmts, dir: string): Promise<IndexStats> {
  const total = zeroStats();
  if (!existsSync(dir)) return total;
  let entries: import('node:fs').Dirent[] = [];
  try {
    entries = readdirSync(dir, { withFileTypes: true });
  } catch {
    return total;
  }

  const discovered: Array<{ filePath: string; topicKey: string }> = [];
  for (const e of entries) {
    if (e.isFile() && e.name === 'INDEX.md') {
      discovered.push({ filePath: resolvePath(join(dir, e.name)), topicKey: 'INDEX' });
    } else if (e.isDirectory()) {
      // WP-6 C20 (account-isolation §3.8, 2026-11-26): ONLY operator-grammar
      // topic dirs are discovered — `knowledge-spaces.ts`
      // OPERATOR_BRAIN_DIR_RE, the fail-closed twin of topic_brains.py's
      // `_OPERATOR_BRAIN_KEY_RE`. A member lane dir (`0_9.t-200`) or any
      // unknown shape (`0_9.bak`) is never indexed; because it never enters
      // `seen`, the vanished-cursor sweep below also deletes anything a
      // pre-WP-6 build already indexed for it (C13 — the sweep keys on
      // `seen` only, never on file existence).
      if (!OPERATOR_BRAIN_DIR_RE.test(e.name)) continue;
      const brainPath = join(dir, e.name, 'BRAIN.md');
      if (existsSync(brainPath)) {
        discovered.push({ filePath: resolvePath(brainPath), topicKey: e.name });
      }
    }
  }

  const seen = new Set<string>();
  // One file = one transaction = one yield. A topic brain is a handful of
  // sections, so this unit is bounded well under the watchdog threshold.
  for (const { filePath, topicKey } of discovered) {
    const cursorKey = `md:${filePath}`;
    seen.add(cursorKey);
    const prefix = `brain:${topicKey}:`;
    const stats = timedUnit('brain-file', db, () =>
      reindexOneFile(db, stmts, cursorKey, filePath, prefix, (content, mtimeIso, fp) =>
        sectionsToBrainDocs(content, mtimeIso, fp, topicKey)
      )
    );
    addInto(total, stats);
    await yieldToEventLoop();
  }

  for (const { key, filePath } of findVanishedFileCursors(db, dir, seen)) {
    const fileBase = basename(filePath);
    const topicKey = fileBase === 'INDEX.md' ? 'INDEX' : basename(dirname(filePath));
    const prefix = `brain:${topicKey}:`;
    db.transaction(() => {
      const oldIds = listDocIdsByPrefix(db, prefix);
      deleteDocIds(stmts, oldIds);
      total.deleted += oldIds.length;
      deleteCursor(db, key);
    })();
    await yieldToEventLoop();
  }

  return total;
}

// --- kb: one '## ' section per *.md file in a flat directory ------------

function sectionsToKbDocs(content: string, mtimeIso: string, filePath: string, filename: string): DocRow[] {
  const seen = new Map<string, number>();
  const docs: DocRow[] = [];
  for (const s of extractHashHashSections(content)) {
    if (s.body.trim().length === 0) continue;
    const slug = uniqueSlug(slugHeading(s.heading), seen);
    docs.push({
      doc_id: `kb:${filename}:${slug}`,
      source: 'kb',
      ref_json: JSON.stringify({ file: filePath, heading: s.heading }),
      ts: mtimeIso,
      thread_id: null,
      role: null,
      title: s.heading,
      text: s.body,
    });
  }
  return docs;
}

async function indexKbDir(db: Database.Database, stmts: UpsertStmts, dir: string): Promise<IndexStats> {
  const total = zeroStats();
  if (!existsSync(dir)) return total;
  let entries: import('node:fs').Dirent[] = [];
  try {
    entries = readdirSync(dir, { withFileTypes: true });
  } catch {
    return total;
  }

  const seen = new Set<string>();
  for (const e of entries) {
    if (!e.isFile() || !e.name.toLowerCase().endsWith('.md')) continue;
    const filePath = resolvePath(join(dir, e.name));
    const cursorKey = `md:${filePath}`;
    seen.add(cursorKey);
    const prefix = `kb:${e.name}:`;
    const stats = timedUnit('kb-file', db, () =>
      reindexOneFile(db, stmts, cursorKey, filePath, prefix, (content, mtimeIso, fp) =>
        sectionsToKbDocs(content, mtimeIso, fp, e.name)
      )
    );
    addInto(total, stats);
    await yieldToEventLoop();
  }

  for (const { key, filePath } of findVanishedFileCursors(db, dir, seen)) {
    const filename = basename(filePath);
    const prefix = `kb:${filename}:`;
    db.transaction(() => {
      const oldIds = listDocIdsByPrefix(db, prefix);
      deleteDocIds(stmts, oldIds);
      total.deleted += oldIds.length;
      deleteCursor(db, key);
    })();
    await yieldToEventLoop();
  }

  return total;
}

// --- review: one doc per review-digest-pending.jsonl entry --------------

function contentToReviewDocs(content: string): DocRow[] {
  const docs: DocRow[] = [];
  for (const raw of content.split(/\r\n|\n/)) {
    if (raw.trim().length === 0) continue;
    let entry: unknown;
    try {
      entry = JSON.parse(raw);
    } catch {
      continue;
    }
    if (!entry || typeof entry !== 'object') continue;
    const e = entry as Record<string, unknown>;
    if (typeof e.id !== 'string') continue;
    const newText = typeof e.new_text === 'string' ? e.new_text : '';
    const existingText = typeof e.existing_text === 'string' ? e.existing_text : '';
    const text = `${newText}\n${existingText}`;
    if (text.trim().length === 0) continue;
    const key = typeof e.key === 'string' ? e.key : 'unknown';
    docs.push({
      doc_id: `review:${e.id}`,
      source: 'review',
      ref_json: JSON.stringify(e),
      ts: typeof e.created_at === 'string' ? e.created_at : null,
      thread_id: null,
      role: null,
      title: `conflict ${key}`,
      text,
    });
  }
  return docs;
}

async function indexReviewDigest(db: Database.Database, stmts: UpsertStmts, path: string): Promise<IndexStats> {
  const filePath = resolvePath(path);
  const cursorKey = `md:${filePath}`;
  // One whole-file source = one transaction = one yield. The digest is a
  // pending-conflicts queue, so it stays small by construction.
  const stats = timedUnit('review-file', db, () =>
    reindexOneFile(db, stmts, cursorKey, filePath, 'review:', (content) => contentToReviewDocs(content))
  );
  await yieldToEventLoop();
  return stats;
}

// --- profile: one doc per interest / preference key / live history row ------
// (WP-8, OD-3: ~/.pa/data/profile.json becomes a `pa recall` source so the
// pointer-based prompts reach operator facts at zero prompt cost. Whole-file
// source like review — the file is ~5 KB, no incremental cursor.)

/** Build profile docs. interests[] → profile:interest:<i>; each top-level
 *  preferences key → profile:preference:<key> (value JSON-serialized — it is
 *  nested, not flat); history[] rows WITHOUT superseded_by →
 *  profile:history:<i> carrying valid_from as ts and the whole entry as ref
 *  (valid_until/key/source ride it). Malformed JSON or a missing field yields
 *  zero docs — the source is optional state, never a failure. */
function contentToProfileDocs(content: string, mtimeIso: string, filePath: string): DocRow[] {
  let parsed: unknown;
  try {
    parsed = JSON.parse(content);
  } catch {
    return [];
  }
  if (!parsed || typeof parsed !== 'object') return [];
  const profile = parsed as Record<string, unknown>;
  const docs: DocRow[] = [];

  if (Array.isArray(profile.interests)) {
    profile.interests.forEach((interest, i) => {
      if (typeof interest !== 'string' || interest.trim().length === 0) return;
      docs.push({
        doc_id: `profile:interest:${i}`,
        source: 'profile',
        ref_json: JSON.stringify({ file: filePath, kind: 'interest', index: i }),
        ts: mtimeIso,
        thread_id: null,
        role: null,
        title: 'profile interest',
        text: interest,
      });
    });
  }

  if (profile.preferences && typeof profile.preferences === 'object' && !Array.isArray(profile.preferences)) {
    for (const [key, value] of Object.entries(profile.preferences as Record<string, unknown>)) {
      const valueText = typeof value === 'string' ? value : JSON.stringify(value);
      const text = `${key}: ${valueText}`;
      if (text.trim().length === 0) continue;
      docs.push({
        doc_id: `profile:preference:${key}`,
        source: 'profile',
        ref_json: JSON.stringify({ file: filePath, kind: 'preference', key }),
        ts: mtimeIso,
        thread_id: null,
        role: null,
        title: `preference ${key}`,
        text,
      });
    }
  }

  if (Array.isArray(profile.history)) {
    profile.history.forEach((entry, i) => {
      if (!entry || typeof entry !== 'object') return;
      const e = entry as Record<string, unknown>;
      if (e.superseded_by != null) return; // superseded rows are dead facts — skip
      const update = typeof e.update === 'string' ? e.update : '';
      if (update.trim().length === 0) return;
      docs.push({
        doc_id: `profile:history:${i}`,
        source: 'profile',
        ref_json: JSON.stringify({ file: filePath, kind: 'history', index: i, ...e }),
        ts: typeof e.valid_from === 'string' ? e.valid_from : (typeof e.timestamp === 'string' ? e.timestamp : mtimeIso),
        thread_id: null,
        role: null,
        title: `profile history ${typeof e.key === 'string' ? e.key : i}`,
        text: update,
      });
    });
  }

  return docs;
}

async function indexProfileSource(db: Database.Database, stmts: UpsertStmts, path: string): Promise<IndexStats> {
  const filePath = resolvePath(path);
  const cursorKey = `md:${filePath}`;
  // reindexOneFile's missing-file branch already does the right thing: a
  // vanished profile deletes its indexed docs (or no-ops when never indexed).
  const stats = timedUnit('profile-file', db, () =>
    reindexOneFile(db, stmts, cursorKey, filePath, 'profile:', (content, mtimeIso, fp) =>
      contentToProfileDocs(content, mtimeIso, fp)
    )
  );
  await yieldToEventLoop();
  return stats;
}

// --- decisions: one doc per decision row (AI-164) -------------------------

/** Build one recall doc from a decisions.sqlite row.
 *  The doc text deliberately EXCLUDES outcome/reaction (immutable fields only —
 *  no re-index needed when those mutable columns are filled).
 *  ref_json captures the full first-index snapshot for future consumers.
 *  §3.3/C2, §2.5 */
function buildDecisionDoc(parsed: unknown): DocRow | null {
  if (!parsed || typeof parsed !== 'object') return null;
  const row = parsed as Record<string, unknown>;

  // Defensive parsing: decision_id is required and must be a string
  const decisionId = typeof row.decision_id === 'string' ? row.decision_id : null;
  if (!decisionId) return null;

  const skill = typeof row.skill === 'string' ? row.skill : 'bot';
  const decision = typeof row.decision === 'string' ? row.decision : '';
  const source = typeof row.source === 'string' ? row.source : 'bot';

  // Title: "<skill or source> · <decision.slice(0,60)>"
  const title = `${skill} · ${decision.slice(0, 60)}`;

  // Text: request_excerpt + decision + rationale + all alternatives (newline-joined)
  const requestExcerpt = typeof row.request_excerpt === 'string' ? row.request_excerpt : '';
  const rationale = typeof row.rationale === 'string' ? row.rationale : '';
  // alternatives arrives from the raw SQL SELECT as a JSON TEXT string
  // ('["a","b"]'), not an array — parse it (integrator fix 2026-08-27: the
  // original Array.isArray-only check silently dropped every alternative from
  // the doc text while fixtures only asserted rationale, so gates stayed green).
  let alternatives: string[] = [];
  if (typeof row.alternatives === 'string' && row.alternatives.trim() !== '') {
    try {
      const parsed = JSON.parse(row.alternatives);
      if (Array.isArray(parsed)) alternatives = parsed.filter((x): x is string => typeof x === 'string');
    } catch {
      // malformed JSON column value — keep []
    }
  } else if (Array.isArray(row.alternatives)) {
    alternatives = (row.alternatives as unknown[]).filter((x): x is string => typeof x === 'string');
  }
  const text = [requestExcerpt, decision, rationale, ...alternatives].join('\n').trim();

  // Empty text after trim ⇒ skip this row
  if (text.length === 0) return null;

  const threadId = typeof row.thread_id === 'number' ? row.thread_id : null;

  // ref_json: first-index snapshot of mutable fields (outcome/reaction) —
  // per spec §2.5, these are NULL at first index even if the decisions row
  // already has values (AI-165/AI-168 read live values from decisions.sqlite,
  // not from recall).
  const refJson: Record<string, unknown> = {
    decision_id: decisionId,
    skill,
    source,
    refId: typeof row.refId === 'string' ? row.refId : null,
    session_id: typeof row.session_id === 'string' ? row.session_id : null,
    thread_id: threadId,
    chat_id: typeof row.chat_id === 'number' ? row.chat_id : null,
    message_id: typeof row.message_id === 'number' ? row.message_id : null,
    outcome: null,  // First-index snapshot: always NULL (consumer reads live from decisions.sqlite)
    reaction: null,  // First-index snapshot: always NULL (consumer reads live from decisions.sqlite)
  };

  return {
    doc_id: `decision:${decisionId}`,
    source: 'decisions',
    ref_json: JSON.stringify(refJson),
    ts: typeof row.ts === 'string' ? row.ts : null,
    thread_id: threadId,
    role: null,
    title,
    text,
  };
}

/** Stable-column fingerprint of one decisions row, used by the reset rule
 *  (2026-09-27, decisions-churn fix) to tell a genuinely caught-up cursor from
 *  one whose underlying store was recreated with a coincidentally-matching
 *  rowid. Decisions rows are immutable except outcome/reaction/message fills
 *  (chat_id/message_id get filled in after a reply is sent) — those columns
 *  are deliberately EXCLUDED so a fill never trips a false reset. `ts` is the
 *  creation timestamp and does not change on a fill, so it is safe to include. */
function fingerprintDecisionRow(row: Record<string, unknown>): string {
  const parts = [
    row.decision_id,
    row.source,
    row.skill,
    row.request_excerpt,
    row.context_refs,
    row.decision,
    row.rationale,
    row.alternatives,
    row.thread_id,
    row.ts,
    row.refId,
    row.session_id,
  ];
  return createHash('sha1').update(JSON.stringify(parts)).digest('hex');
}

/** Index the decisions.sqlite source (rowid watermark cursor + content
 *  fingerprint, reset rule). §3.3/C3. Reads are chunked separately from
 *  writes: the SELECT still returns at most 5000 rows per pass (a backlog
 *  drains 5000 per pass, unchanged), but the writes are applied in
 *  DECISIONS_CHUNK_ROWS units, each its own transaction followed by a yield.
 *
 *  Reset detection (2026-09-27, decisions-churn fix): the OLD rule
 *  (`MAX(rowid) <= cursor.rowid`) treats "caught up" and "recreated with the
 *  same or fewer rows" as indistinguishable, so a caught-up store paid a full
 *  delete+reindex sweep EVERY pass (~985 added/~985 deleted per live run).
 *  The cursor now also stores a content fingerprint
 *  (`fingerprintDecisionRow`) of the row AT the watermark rowid. Each pass
 *  re-reads that one row by rowid and compares hashes: match ⇒ genuinely
 *  caught up (or simply advanced — index only `rowid > watermark`, no
 *  sweep); the watermark row is gone or its hash differs ⇒ the store was
 *  recreated — take the full reset path. A cursor written before this change
 *  carries no hash, so it cannot be trusted either way; it takes the reset
 *  path exactly once (indistinguishable from `hash === null`), and the pass
 *  stores a hash going forward so every subsequent pass is stable. */
async function indexDecisionsSource(
  db: Database.Database,
  stmts: UpsertStmts,
  src: { dbPath: string }
): Promise<IndexStats> {
  const dbPath = resolvePath(src.dbPath);

  // Absent file is a skip, not a failure
  if (!existsSync(dbPath)) {
    return zeroStats();
  }

  const stats = zeroStats();
  const cursorKey = `rowid:${dbPath}`;

  try {
    // Open SECOND connection readonly (decisions.sqlite is external, may be locked by bot)
    const decisionsDb = openSqliteDb(dbPath, { readonly: true });
    decisionsDb.pragma('busy_timeout = 3000');

    try {
      const cur = getCursorRaw(db, cursorKey) as { rowid?: number; hash?: string } | null;
      let startRowid = typeof cur?.rowid === 'number' ? cur.rowid : 0;
      const storedHash = typeof cur?.hash === 'string' ? cur.hash : null;

      // Reset rule (2026-09-27, decisions-churn fix — see the fingerprint doc
      // comment above indexDecisionsSource): a cursor is trustworthy only if
      // the row it points at still exists with unchanged (stable-column)
      // content. No cursor yet, or cursor at rowid 0 ⇒ nothing to verify,
      // proceed as a normal from-scratch/incremental read.
      let needsReset = false;
      if (cur && startRowid > 0) {
        if (!storedHash) {
          // Legacy cursor from before fingerprinting: cannot be trusted
          // either way — take the reset path exactly once, then a hash gets
          // stored and every later pass is verified properly.
          needsReset = true;
        } else {
          const watermarkRow = decisionsDb
            .prepare(
              'SELECT decision_id, refId, session_id, thread_id, source, skill, request_excerpt, context_refs, decision, rationale, alternatives, ts FROM decisions WHERE rowid = ?'
            )
            .get(startRowid) as Record<string, unknown> | undefined;
          if (!watermarkRow || fingerprintDecisionRow(watermarkRow) !== storedHash) {
            needsReset = true;
          }
        }
      }

      // watermarkHash tracks the fingerprint of the row currently at
      // `startRowid`/`watermark` — updated as rows are processed below, and
      // written into the cursor alongside the rowid so the NEXT pass can
      // re-verify it.
      let watermarkHash: string | null = needsReset ? null : storedHash;

      if (needsReset) {
        // Delete all existing decision docs (DB was recreated, start fresh).
        // Unit boundary is DECISIONS_CHUNK_ROWS rows OR unitTimeBudgetMs() of
        // wall time, whichever comes first — see DEFAULT_UNIT_TIME_BUDGET_MS's
        // doc comment: a fixed row count alone cannot bound wall time once
        // deleteDoc/deleteFts cost rises under load (measured ~127ms/op live
        // vs ~6.8ms unloaded, 2026-09-27 in-loop freeze).
        const oldDocIds = listDocIdsByPrefix(db, 'decision:');
        let j = 0;
        while (j < oldDocIds.length) {
          const budgetMs = unitTimeBudgetMs();
          const unitStart = Date.now();
          let processed = 0;
          timedUnit('decisions-delete-sweep', db, () => {
            while (j < oldDocIds.length) {
              const docId = oldDocIds[j];
              j++;
              processed++;
              // FTS row FIRST: the rekeyed rowid delete resolves docs.rowid
              // via the docs row, which deleteDoc below removes (AI-364).
              deleteFtsForDoc(stmts, docId);
              stmts.deleteDoc.run(docId);
              if (processed >= DECISIONS_CHUNK_ROWS) break;
              if (Date.now() - unitStart >= budgetMs) break;
            }
          });
          stats.deleted += processed;
          await yieldToEventLoop();
        }
        startRowid = 0;
      }

      // Batch read: 5000 rows per SELECT (unchanged — see doc comment).
      const rows = decisionsDb.prepare(
        'SELECT rowid AS _rowid, decision_id, refId, session_id, thread_id, source, skill, request_excerpt, context_refs, decision, rationale, alternatives, outcome, reaction, chat_id, message_id, ts FROM decisions WHERE rowid > ? ORDER BY rowid LIMIT 5000'
      ).all(startRowid) as Array<{
        _rowid: number;
        [key: string]: unknown;
      }>;

      if (rows.length === 0) {
        // Preserve the original always-advance of the cursor: an empty read
        // still refreshes updated_at, keeping the cursor row's freshness
        // signal honest for a caught-up store.
        // watermarkHash is unchanged (still verified, or null if there was
        // never a row to fingerprint).
        timedUnit('decisions-cursor', db, () =>
          setCursor(db, cursorKey, JSON.stringify({ rowid: startRowid, hash: watermarkHash }))
        );
        await yieldToEventLoop();
      }

      // Unit boundary is DECISIONS_CHUNK_ROWS rows OR unitTimeBudgetMs() of
      // wall time, whichever comes first (same rationale as the delete sweep
      // above) — checked after each row, always inside the SAME transaction
      // that writes the cursor, so a partial unit still commits atomically.
      let k = 0;
      while (k < rows.length) {
        const budgetMs = unitTimeBudgetMs();
        const unitStart = Date.now();
        let watermark = startRowid;
        let watermarkHashLocal = watermarkHash;
        let processed = 0;

        timedUnit('decisions-chunk', db, () => {
          while (k < rows.length) {
            const row = rows[k];
            k++;
            processed++;
            const rowid = typeof row._rowid === 'number' ? row._rowid : 0;
            if (rowid > watermark) watermark = rowid;
            watermarkHashLocal = fingerprintDecisionRow(row);
            const doc = buildDecisionDoc(row);
            if (doc) {
              const existed = upsertDoc(stmts, doc);
              if (existed === 'added') stats.added++;
              else stats.updated++;
            }
            if (processed >= DECISIONS_CHUNK_ROWS) break;
            if (Date.now() - unitStart >= budgetMs) break;
          }
          setCursor(db, cursorKey, JSON.stringify({ rowid: watermark, hash: watermarkHashLocal }));
        });
        startRowid = watermark;
        watermarkHash = watermarkHashLocal;
        await yieldToEventLoop();
      }
    } finally {
      decisionsDb.close();
    }
  } catch (error) {
    // A broken decisions.sqlite must never kill the whole index pass
    logger.warn('recall-store', 'decisions source unreadable', {
      dbPath,
      error: (error as Error).message,
    });
    return zeroStats();
  }

  return stats;
}

// ---------------------------------------------------------------------------
// Full source pass (shared by indexRecall / rebuildRecall / queryRecall's
// incremental refresh). Each source function owns its OWN bounded-unit
// transactions and yields between them. There is deliberately NO enclosing
// transaction here (§3.3's "one db.transaction(...) per source" became "one per
// UNIT"): a pass-wide or source-wide transaction cannot yield at all, because
// better-sqlite3 runs the callback synchronously to completion — that is the
// exact shape that starved the catchup heartbeat on 2026-09-26/27.
// ---------------------------------------------------------------------------

async function runFullSourcePass(
  db: Database.Database,
  sources: RecallSources
): Promise<Record<string, IndexStats>> {
  const stmts = prepareUpsertStmts(db);
  __recallDiagnostics.sourcePassCount++;
  const result: Record<string, IndexStats> = {};

  if (sources.conversation) {
    const t0 = Date.now();
    const s = await indexJsonlSource(
      db,
      stmts,
      sources.conversation,
      '-conversation-history.jsonl',
      buildConversationDoc
    );
    s.ms = Date.now() - t0;
    result.conversation = s;
    await yieldToEventLoop();
  }
  if (sources.traces) {
    const t0 = Date.now();
    const s = await indexJsonlSource(db, stmts, sources.traces, '-turn-traces.jsonl', buildTraceDoc);
    s.ms = Date.now() - t0;
    result.trace = s;
    await yieldToEventLoop();
  }
  if (sources.topicBrains) {
    const t0 = Date.now();
    const s = await indexTopicBrains(db, stmts, sources.topicBrains.dir);
    s.ms = Date.now() - t0;
    result.brain = s;
    await yieldToEventLoop();
  }
  if (sources.kb) {
    const t0 = Date.now();
    const s = await indexKbDir(db, stmts, sources.kb.dir);
    s.ms = Date.now() - t0;
    result.kb = s;
    await yieldToEventLoop();
  }
  if (sources.reviewDigest) {
    const t0 = Date.now();
    const s = await indexReviewDigest(db, stmts, sources.reviewDigest.path);
    s.ms = Date.now() - t0;
    result.review = s;
    await yieldToEventLoop();
  }
  if (sources.decisions) {
    const t0 = Date.now();
    const s = await indexDecisionsSource(db, stmts, sources.decisions);
    s.ms = Date.now() - t0;
    result.decisions = s;
    await yieldToEventLoop();
  }
  if (sources.profile) {
    const t0 = Date.now();
    const s = await indexProfileSource(db, stmts, sources.profile.path);
    s.ms = Date.now() - t0;
    result.profile = s;
    await yieldToEventLoop();
  }

  // Stamp the marker LAST (AI-341): everything the pass observed is at or
  // before this moment on the same clock the mtime comparison uses, so a
  // later query can trust "no source newer than the marker" as "no source
  // changed since this pass".
  const stampIso = new Date().toISOString();
  db.transaction(() => {
    db.prepare('INSERT OR REPLACE INTO meta (k, v) VALUES (?, ?)').run(
      LAST_FULL_PASS_META_KEY,
      stampIso
    );
  })();
  __recallDiagnostics.lastFullPassAt = stampIso;
  await yieldToEventLoop();

  return result;
}

// --- AI-341 refresh gate (BUGWAVE WP8, 2026-10-10) -------------------------
//
// The old gate keyed on MIN(updated_at) over the cursors table, but the
// unchanged-file fast path in reindexOneFile returned WITHOUT refreshing its
// cursor, so on a store whose md sources had gone quiet, MIN(updated_at) froze
// at the files' last change and EVERY query past the TTL re-ran a full source
// pass (the ~105s class) — a pass that itself stamped nothing and cured
// nothing. The gate now keys on an explicit `last_full_pass_at` meta row
// stamped at the end of every pass, combined with a content-free stat scan so
// freshness is not traded away:
//   needsRefresh = marker missing/garbled
//               OR marker older than the TTL
//               OR any configured source's mtime newer than the marker.
// A false "newer" (a touch without a change) costs one fast-path pass that
// re-stamps the marker and converges; a false "not newer" is impossible for
// real writes, which always move mtime forward on the same clock as the
// marker. Data written mid-pass AFTER its own source ran is detected by the
// next pass or the TTL — the same exposure the offset-cursor discipline has
// always had, now bounded by the TTL instead of being unbounded.

const LAST_FULL_PASS_META_KEY = 'last_full_pass_at';

function getLastFullPassAt(db: Database.Database): number | null {
  const row = db.prepare('SELECT v FROM meta WHERE k = ?').get(LAST_FULL_PASS_META_KEY) as
    | { v: string }
    | undefined;
  if (!row) return null;
  const ms = Date.parse(row.v);
  return Number.isFinite(ms) ? ms : null;
}

function statMtimeNewerThan(p: string, markerMs: number): boolean {
  try {
    return statSync(p).mtimeMs > markerMs;
  } catch (err) {
    // A missing artifact is "not newer" — absent-but-configured sources are
    // normal and must not defeat the quiet-store fast path. Any OTHER stat
    // failure is unknowable, so fail safe toward running a pass.
    return (err as NodeJS.ErrnoException)?.code !== 'ENOENT';
  }
}

function dirEntriesNewerThan(dir: string, markerMs: number, perEntry: (p: string) => boolean): boolean {
  if (statMtimeNewerThan(dir, markerMs)) return true;
  let names: string[] = [];
  try {
    names = readdirSync(dir);
  } catch (err) {
    return (err as NodeJS.ErrnoException)?.code !== 'ENOENT';
  }
  for (const name of names) {
    if (perEntry(join(dir, name))) return true;
  }
  return false;
}

/** Content-free freshness probe: does ANY configured source look newer than
 *  the last full pass? Mirrors each source's discovery shape (same rules the
 *  pass itself uses to find files) but only stats — never reads content. The
 *  TTL is the backstop if discovery rules ever drift. */
function anySourceNewerThan(sources: RecallSources, markerMs: number): boolean {
  if (sources.conversation) {
    if (statMtimeNewerThan(sources.conversation.live, markerMs)) return true;
    if (
      dirEntriesNewerThan(sources.conversation.archiveDir, markerMs, (p) =>
        p.endsWith('-conversation-history.jsonl') && statMtimeNewerThan(p, markerMs)
      )
    )
      return true;
  }
  if (sources.traces) {
    if (statMtimeNewerThan(sources.traces.live, markerMs)) return true;
    if (
      dirEntriesNewerThan(sources.traces.archiveDir, markerMs, (p) =>
        p.endsWith('-turn-traces.jsonl') && statMtimeNewerThan(p, markerMs)
      )
    )
      return true;
  }
  if (sources.topicBrains) {
    // Same discovery as indexTopicBrains: INDEX.md at the root, or a topic
    // directory holding a BRAIN.md.
    if (
      dirEntriesNewerThan(sources.topicBrains.dir, markerMs, (p) => {
        try {
          const st = statSync(p);
          if (st.isFile()) return p.endsWith('INDEX.md') && st.mtimeMs > markerMs;
          const brain = join(p, 'BRAIN.md');
          if (!existsSync(brain)) return false;
          return statSync(brain).mtimeMs > markerMs;
        } catch (err) {
          return (err as NodeJS.ErrnoException)?.code !== 'ENOENT';
        }
      })
    )
      return true;
  }
  if (sources.kb) {
    if (
      dirEntriesNewerThan(sources.kb.dir, markerMs, (p) => {
        try {
          const st = statSync(p);
          return st.isFile() && p.toLowerCase().endsWith('.md') && st.mtimeMs > markerMs;
        } catch (err) {
          return (err as NodeJS.ErrnoException)?.code !== 'ENOENT';
        }
      })
    )
      return true;
  }
  if (sources.reviewDigest && statMtimeNewerThan(sources.reviewDigest.path, markerMs)) return true;
  if (sources.decisions && statMtimeNewerThan(sources.decisions.dbPath, markerMs)) return true;
  if (sources.profile && statMtimeNewerThan(sources.profile.path, markerMs)) return true;
  return false;
}

function needsRefresh(
  db: Database.Database,
  sources: RecallSources,
  refreshIfOlderThanMs: number
): boolean {
  const markerMs = getLastFullPassAt(db);
  if (markerMs === null) return true; // never ran a pass on this store
  if (Date.now() - markerMs >= refreshIfOlderThanMs) return true; // TTL, same >= boundary as before
  return anySourceNewerThan(sources, markerMs);
}

// ---------------------------------------------------------------------------
// Query (§3.3/C4 — ported literally from store/fts.py)
// ---------------------------------------------------------------------------

interface RawHitRow {
  doc_id: string;
  source: string;
  ts: string | null;
  thread_id: number | null;
  role: string | null;
  title: string;
  ref_json: string;
  snippet: string;
}

function buildFilters(query: RecallQuery): { clauses: string[]; params: SqlParam[] } {
  const clauses: string[] = [];
  const params: SqlParam[] = [];
  if (query.thread !== undefined) {
    clauses.push('d.thread_id = ?');
    params.push(query.thread);
  }
  if (query.source !== undefined) {
    clauses.push('d.source = ?');
    params.push(query.source);
  }
  if (query.role !== undefined) {
    clauses.push('d.role = ?');
    params.push(query.role);
  }
  if (query.since !== undefined) {
    clauses.push('d.ts >= ?');
    params.push(query.since);
  }
  if (query.until !== undefined) {
    clauses.push("d.ts <= ? || 'T99'");
    params.push(query.until);
  }
  return { clauses, params };
}

function toHit(r: RawHitRow, rescue: boolean): RecallHit {
  let ref: Record<string, unknown> = {};
  try {
    ref = JSON.parse(r.ref_json);
  } catch {
    ref = {};
  }
  return {
    doc_id: r.doc_id,
    source: r.source,
    ts: r.ts,
    thread_id: r.thread_id,
    role: r.role,
    title: r.title,
    snippet: r.snippet,
    ref,
    rescue,
  };
}

const SELECT_COLS = `d.doc_id, d.source, d.ts, d.thread_id, d.role, d.title, d.ref_json,
      snippet(docs_fts, 2, '[', ']', ' … ', 12) AS snippet`;

function runQuery(db: Database.Database, query: RecallQuery, indexed: IndexStats | null): RecallQueryResult {
  const limit = clampLimit(query.limit);
  try {
    const safe = ftsSanitize(query.q);
    if (safe === null) {
      return { ok: true, total: 0, limit, note: null, indexed, hits: [] };
    }

    const { clauses, params } = buildFilters(query);
    const whereExtra = clauses.length ? ' AND ' + clauses.join(' AND ') : '';

    const andSql = `SELECT ${SELECT_COLS} FROM docs_fts f JOIN docs d ON d.doc_id = f.doc_id
      WHERE docs_fts MATCH ?${whereExtra} ORDER BY bm25(docs_fts) LIMIT ?`;
    const andRows = db.prepare(andSql).all(safe, ...params, limit) as RawHitRow[];

    const totalSql = `SELECT COUNT(*) as c FROM docs_fts f JOIN docs d ON d.doc_id = f.doc_id
      WHERE docs_fts MATCH ?${whereExtra}`;
    const total = (db.prepare(totalSql).get(safe, ...params) as { c: number }).c;

    const notInClause = (ids: string[]): string =>
      ids.length ? ` AND d.doc_id NOT IN (${ids.map(() => '?').join(',')})` : '';

    let spellRows: RawHitRow[] = [];
    const spellForm = ftsSpellingForm(query.q);
    if (andRows.length < limit && spellForm !== null) {
      const remaining = limit - andRows.length;
      const excludeIds = andRows.map((r) => r.doc_id);
      const spellSql = `SELECT ${SELECT_COLS} FROM docs_fts f JOIN docs d ON d.doc_id = f.doc_id
        WHERE docs_fts MATCH ?${whereExtra}${notInClause(excludeIds)} ORDER BY bm25(docs_fts) LIMIT ?`;
      spellRows = db.prepare(spellSql).all(spellForm, ...params, ...excludeIds, remaining) as RawHitRow[];
    }

    let orRows: RawHitRow[] = [];
    const orForm = ftsOrForm(query.q);
    const foundCount = andRows.length + spellRows.length;
    if (foundCount < limit && orForm !== null) {
      const remaining = limit - foundCount;
      const excludeIds = [...andRows, ...spellRows].map((r) => r.doc_id);
      const orSql = `SELECT ${SELECT_COLS} FROM docs_fts f JOIN docs d ON d.doc_id = f.doc_id
        WHERE docs_fts MATCH ?${whereExtra}${notInClause(excludeIds)} ORDER BY bm25(docs_fts) LIMIT ?`;
      orRows = db.prepare(orSql).all(orForm, ...params, ...excludeIds, remaining) as RawHitRow[];
    }

    const hits: RecallHit[] = [
      ...andRows.map((r) => toHit(r, false)),
      ...spellRows.map((r) => toHit(r, true)),
      ...orRows.map((r) => toHit(r, true)),
    ];
    const noteParts: string[] = [];
    if (spellRows.length > 0) noteParts.push(`${spellRows.length} spelling-variant matches`);
    if (orRows.length > 0) {
      noteParts.push(`${orRows.length} of ${hits.length} rows are OR-rescue matches (fewer than ${limit} rows matched all terms)`);
    }
    const note = noteParts.length > 0 ? noteParts.join('; ') : null;

    return { ok: true, total, limit, note, indexed, hits };
  } catch (err) {
    logger.warn('recall-store', 'fts query failed', { error: String(err) });
    return { ok: true, total: 0, limit, note: null, indexed, hits: [] };
  }
}

// ---------------------------------------------------------------------------
// Member-trace purge (account-isolation W3, WP-6 — SPEC §3.8/X10, 2026-11-26)
// ---------------------------------------------------------------------------

/** Whole-token boundary IDENTICAL to scripts/hooks/tenant-read-guard.py's
 *  `_has_token`: the token matches only when NOT immediately preceded or
 *  followed by `[A-Za-z0-9_-]` — a `.t-<id>/` lane-dir path matches,
 *  `t-<id>0` does not. Regexes are cached per token (the token set is a few
 *  entries; the doc scan is per-doc, so per-(doc, token) compiles would
 *  dominate), bounded so a pathological caller cannot grow the cache. */
const MEMBER_TOKEN_RE_CACHE = new Map<string, RegExp>();

function memberTokenRegex(token: string): RegExp {
  let re = MEMBER_TOKEN_RE_CACHE.get(token);
  if (!re) {
    if (MEMBER_TOKEN_RE_CACHE.size > 512) MEMBER_TOKEN_RE_CACHE.clear();
    re = new RegExp(
      `(?<![A-Za-z0-9_-])${token.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}(?![A-Za-z0-9_-])`
    );
    MEMBER_TOKEN_RE_CACHE.set(token, re);
  }
  return re;
}

/** Deletes every `trace:%` doc whose `text` or `ref_json` contains any listed
 *  token as a WHOLE token (the guard's `_has_token` boundary above). The
 *  WP-18 member stamp postdates the historical rows it must remove, so those
 *  rows cannot be told apart by shape — the purge keys on content, and
 *  over-deleting an operator trace is the safe direction (§3.8). The doc
 *  scan runs OUTSIDE every transaction (this file's reads-outside
 *  discipline); the deletes are ONE unit transaction via `timedUnit`, so the
 *  purge is its own unit and a crash mid-delete rolls back cleanly (a run
 *  cut short resumes on the next run — the purge is idempotent). Returns the
 *  deleted count. */
export function purgeMemberTraceDocs(
  db: Database.Database,
  stmts: UpsertStmts,
  memberTokens: string[]
): number {
  const tokens = (memberTokens ?? []).filter((t) => typeof t === 'string' && t.length > 0);
  if (tokens.length === 0) return 0;
  const docIds = listDocIdsByPrefix(db, 'trace:');
  if (docIds.length === 0) return 0;
  const select = db.prepare('SELECT text, ref_json FROM docs WHERE doc_id = ?');
  const victims: string[] = [];
  for (const docId of docIds) {
    const row = select.get(docId) as { text: string | null; ref_json: string | null } | undefined;
    if (!row) continue;
    const hay = `${row.text ?? ''}\n${row.ref_json ?? ''}`;
    if (tokens.some((tok) => memberTokenRegex(tok).test(hay))) victims.push(docId);
  }
  if (victims.length === 0) return 0;
  timedUnit('member-trace-purge', db, () => {
    deleteDocIds(stmts, victims);
  });
  return victims.length;
}

/** The ledger's non-operator tenant ids plus every task id those tenants own
 *  — the §3.8 token set: a member trace rarely names her tenant id, but its
 *  commands name her task ids. Ledger read via the S18 seam ONLY
 *  (`openSqliteDb(voiceInboxLedgerPath(), { readonly, fileMustExist })`).
 *  Returns null when the ledger is unreadable or its `tenants` table has no
 *  `role` column — the caller SKIPS the purge that run (warn logged here).
 *  `role IS NOT 'operator'` (never `!=`) so a NULL role counts as
 *  non-operator: the over-deletion-safe direction. */
export function collectMemberTracePurgeTokens(): string[] | null {
  let ledger: Database.Database;
  try {
    ledger = openSqliteDb(voiceInboxLedgerPath(), { readonly: true, fileMustExist: true });
  } catch (err) {
    logger.warn('recall-store', 'member-trace purge: ledger unreadable, skipping purge this run', {
      error: (err as Error).message,
    });
    return null;
  }
  try {
    const tenantRows = ledger
      .prepare(`SELECT tenant_id FROM tenants WHERE role IS NOT 'operator'`)
      .all() as Array<{ tenant_id: unknown }>;
    const tenants = tenantRows
      .map((r) => r.tenant_id)
      .filter((t): t is string => typeof t === 'string' && t.length > 0);
    const tokens = new Set<string>(tenants);
    // Chunks of 400 mirror voice-inbox-ledger.ts ID_CHUNK_SIZE (999-param
    // limit headroom). An empty tenant set skips the task query — `IN ()`
    // is a SQLite syntax error, and there is nothing to collect anyway.
    for (let i = 0; i < tenants.length; i += 400) {
      const chunk = tenants.slice(i, i + 400);
      const rows = ledger
        .prepare(`SELECT task_id FROM tasks WHERE tenant_id IN (${chunk.map(() => '?').join(',')})`)
        .all(...chunk) as Array<{ task_id: unknown }>;
      for (const r of rows) {
        if (typeof r.task_id === 'string' && r.task_id.length > 0) tokens.add(r.task_id);
      }
    }
    return [...tokens];
  } catch (err) {
    logger.warn('recall-store', 'member-trace purge: ledger schema unreadable, skipping purge this run', {
      error: (err as Error).message,
    });
    return null;
  } finally {
    try {
      ledger.close();
    } catch {
      // closed on the open-failure skip path only
    }
  }
}

/** The `recall-index` job's purge entry (§3.8): called ONCE per job run, its
 *  OWN unit, never inside the engine's other units' transactions. Opens the
 *  recall store the way the engine does (`openStore` over
 *  `<PA_HOME>/recall.sqlite`), collects the ledger tokens, purges. A skipped
 *  token read (unreadable/role-less ledger) deletes nothing and returns 0 —
 *  the warn is logged by the collector; the run stays ok. */
export function purgeMemberTracesForRecallIndex(): number {
  const tokens = collectMemberTracePurgeTokens();
  if (tokens === null || tokens.length === 0) return 0;
  const db = openStore(join(paHome(), 'recall.sqlite'));
  try {
    return purgeMemberTraceDocs(db, prepareUpsertStmts(db), tokens);
  } finally {
    db.close();
  }
}

// ---------------------------------------------------------------------------
// Public API (§3.3/C1 — frozen). Result SHAPE is unchanged; the return type is
// a Promise as of 2026-09-27 so the time-sliced pass can yield between units
// (the sync->async amendment to C1 — see the module header).
// ---------------------------------------------------------------------------

/** Incremental pass over every non-null source. Opens, indexes, closes. */
export async function indexRecall(dbPath: string, sources: RecallSources): Promise<RecallIndexResult> {
  const db = openStore(dbPath);
  try {
    const t0 = Date.now();
    const perSource = await runFullSourcePass(db, sources);
    const indexed = combineStats(Object.values(perSource));
    indexed.ms = Date.now() - t0;
    return { ok: true, indexed, sources: perSource };
  } finally {
    db.close();
  }
}

/** Drops docs/docs_fts/cursors, recreates the schema, then indexes everything. */
export async function rebuildRecall(dbPath: string, sources: RecallSources): Promise<RecallIndexResult> {
  const db = openStore(dbPath);
  try {
    dropDataTables(db);
    createSchema(db);
    const t0 = Date.now();
    const perSource = await runFullSourcePass(db, sources);
    const indexed = combineStats(Object.values(perSource));
    indexed.ms = Date.now() - t0;
    return { ok: true, indexed, sources: perSource };
  } finally {
    db.close();
  }
}

/** Query. Runs an incremental pass FIRST when the last full pass is older than
 *  `refreshIfOlderThanMs` or any non-null source is newer than that pass
 *  (AI-341 marker gate); `indexed` reports it. */
export async function queryRecall(
  dbPath: string,
  sources: RecallSources,
  query: RecallQuery,
  refreshIfOlderThanMs: number = RECALL_REFRESH_MS
): Promise<RecallQueryResult> {
  const db = openStore(dbPath);
  try {
    let indexed: IndexStats | null = null;
    if (needsRefresh(db, sources, refreshIfOlderThanMs)) {
      const t0 = Date.now();
      const perSource = await runFullSourcePass(db, sources);
      indexed = combineStats(Object.values(perSource));
      indexed.ms = Date.now() - t0;
    }
    return runQuery(db, query, indexed);
  } finally {
    db.close();
  }
}
