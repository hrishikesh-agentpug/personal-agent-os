/**
 * Orphan ledger — topic-task handover Wave 2, WP-C (AI-189). SPEC §3.3,
 * the WAVE2 spec (2026-09-02). Extended phase-1 awareness-publication wave
 * (2026-09-25, WP-A): a second record `kind` ('attribution'), a time-windowed
 * reader used by `readLiveOwners`, and a declared 90-day prune.
 *
 * Append-only `~/.pa/orphan-ledger.jsonl`, one JSON line per record, UTF-8 —
 * the topic-events.ts discipline: each line is a single `appendFile` of
 * `JSON.stringify(...) + '\n'` capped at 4 KB, so appends never interleave
 * mid-line. A record whose path list would push the line past the cap is
 * CHUNKED into multiple records sharing the same metadata (never split a
 * path, never drop one).
 *
 * Writers: `closeWindow` ('dispatch-close' + 'window-fold' attribution),
 * `observations-prune` ('observation-fold' / 'window-fold' attribution).
 * Readers: the daily-recon maintenance job's orphan sweep (dispatch-close
 * kind, newest record per path wins), `readLiveOwners` (attribution kind,
 * only when its window exceeds the 2 h awareness window).
 *
 * Retention: the `orphan-ledger-prune` maintenance job drops records older
 * than 90 days (`ORPHAN_LEDGER_RETAIN_MS`); readers default to a 30-day
 * window (`ORPHAN_LEDGER_READ_WINDOW_MS`). Pruning is rename-first (never an
 * in-place rewrite) so a concurrent appender's line is never lost mid-prune.
 */
import { appendFile, mkdir, readdir, readFile, rename, stat, unlink } from 'fs/promises';
import { dirname, join } from 'path';
import { paHome } from '../paths.js';
import { log } from './log.js';

/** A chunked line, including its trailing newline, never exceeds this. */
export const ORPHAN_LEDGER_MAX_LINE_BYTES = 4096;

/** Readers default to the last 30 days. */
export const ORPHAN_LEDGER_READ_WINDOW_MS = 2_592_000_000;
/** The declared prune job drops records older than 90 days. */
export const ORPHAN_LEDGER_RETAIN_MS = 7_776_000_000;

// Local mirrors of observations.ts's prune constants (§4.1) — kept private
// here rather than imported, because observations.ts imports THIS module
// (§4.3 import rules) and a back-import would be a cycle.
const LOCAL_PRUNE_LEFTOVER_MS = 600_000;
const LOCAL_PRUNE_RENAME_RETRIES = 3;
const LOCAL_PRUNE_RENAME_RETRY_MS = 100;

export type OrphanLedgerKind = 'dispatch-close' | 'attribution';

export interface OrphanLedgerRecord {
  /** ISO 8601 — when the record was written. */
  ts: string;
  /** Repo-relative paths (forward slashes) — the dirty finding set. */
  paths: string[];
  /** Covering reservation's session label; null when unowned or unknowable. */
  owner_session: string | null;
  /** "<chatId>_<threadId>" of the dispatching topic; null when the caller
   *  did not know it or the finding had no topic. */
  owner_topic: string | null;
  /** Which producer wrote the record. */
  source: string;
  /** Covering reservation's expiry ISO (still active) or release ISO
   *  (released mid-window); null when unowned. */
  released_at: string | null;
  /** Writers always set it; the reader normalizes an absent value to
   *  'dispatch-close' (pre-existing records never had this field). */
  kind?: OrphanLedgerKind;
  owner_bus?: string | null;
  owner_pid?: number | null;
  owner_dispatch_id?: string | null;
  owner_provider?: string | null;
}

export interface ReadOrphanLedgerOptions {
  windowMs?: number;
  now?: number;
  kinds?: OrphanLedgerKind[];
}

export function orphanLedgerPath(): string {
  return join(paHome(), 'orphan-ledger.jsonl');
}

function isRetryableFsError(err: unknown): boolean {
  const code = (err as NodeJS.ErrnoException | undefined)?.code;
  return code === 'EPERM' || code === 'EBUSY' || code === 'EACCES';
}

function delay(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/**
 * Split `meta` + `paths` into one or more ≤`maxBytes` serialized JSON lines
 * (each already `\n`-terminated), never splitting or dropping a path. `meta`
 * must not itself contain a `paths` key — it is always appended last so a
 * chunked line keeps its metadata even when truncated by a naive reader.
 */
export function chunkRecordLines(
  meta: Record<string, unknown>,
  paths: string[],
  maxBytes = ORPHAN_LEDGER_MAX_LINE_BYTES,
): string[] {
  const lineFor = (ps: string[]): string => JSON.stringify({ ...meta, paths: ps }) + '\n';
  const chunks: string[][] = [];
  let current: string[] = [];
  for (const p of paths) {
    if (current.length > 0 && Buffer.byteLength(lineFor([...current, p]), 'utf8') > maxBytes) {
      chunks.push(current);
      current = [];
    }
    current.push(p);
  }
  if (current.length > 0 || chunks.length === 0) chunks.push(current);
  return chunks.map(lineFor);
}

/**
 * Append one record as one or more ≤4 KB JSON lines. Returns the number of
 * lines written. Throws on write failure — callers on a close path wrap this
 * in their own try/catch (closeWindow must never throw). Optional fields are
 * serialized only when `!== undefined` (old-shape records stay byte-compatible).
 */
export async function appendOrphanRecord(rec: OrphanLedgerRecord): Promise<number> {
  const meta: Record<string, unknown> = {
    ts: rec.ts,
    owner_session: rec.owner_session,
    owner_topic: rec.owner_topic,
    source: rec.source,
    released_at: rec.released_at,
  };
  if (rec.kind !== undefined) meta.kind = rec.kind;
  if (rec.owner_bus !== undefined) meta.owner_bus = rec.owner_bus;
  if (rec.owner_pid !== undefined) meta.owner_pid = rec.owner_pid;
  if (rec.owner_dispatch_id !== undefined) meta.owner_dispatch_id = rec.owner_dispatch_id;
  if (rec.owner_provider !== undefined) meta.owner_provider = rec.owner_provider;

  const lines = chunkRecordLines(meta, rec.paths);
  const path = orphanLedgerPath();
  await mkdir(dirname(path), { recursive: true });
  for (const line of lines) {
    await appendFile(path, line, 'utf8');
  }
  return lines.length;
}

// Tolerant reader (topic-events.ts pattern): blank/malformed lines are
// skipped, warned about ONCE per process, never thrown.
let warnedMalformedLine = false;

function warnOnceMalformed(path: string): void {
  if (warnedMalformedLine) return;
  warnedMalformedLine = true;
  log('warn', 'orphan-ledger', 'skipped blank/malformed line(s) in the orphan ledger (warn-once per process)', { path });
}

function isOrphanLedgerRecord(obj: Record<string, unknown>): boolean {
  return (
    typeof obj.ts === 'string' &&
    typeof obj.source === 'string' &&
    Array.isArray(obj.paths) &&
    obj.paths.every((p) => typeof p === 'string')
  );
}

function normalizeKind(k: unknown): OrphanLedgerKind {
  return k === 'attribution' ? 'attribution' : 'dispatch-close';
}

function nullableString(v: unknown): string | null | undefined {
  if (v === undefined) return undefined;
  return v == null ? null : String(v);
}

function nullableNumber(v: unknown): number | null | undefined {
  if (v === undefined) return undefined;
  if (v === null) return null;
  return typeof v === 'number' ? v : undefined;
}

function parseRecordLine(obj: Record<string, unknown>): OrphanLedgerRecord {
  const rec: OrphanLedgerRecord = {
    ts: obj.ts as string,
    paths: obj.paths as string[],
    owner_session: obj.owner_session == null ? null : String(obj.owner_session),
    owner_topic: obj.owner_topic == null ? null : String(obj.owner_topic),
    source: obj.source as string,
    released_at: obj.released_at == null ? null : String(obj.released_at),
    kind: normalizeKind(obj.kind),
  };
  const bus = nullableString(obj.owner_bus);
  if (bus !== undefined) rec.owner_bus = bus;
  const pid = nullableNumber(obj.owner_pid);
  if (pid !== undefined) rec.owner_pid = pid;
  const dispatchId = nullableString(obj.owner_dispatch_id);
  if (dispatchId !== undefined) rec.owner_dispatch_id = dispatchId;
  const provider = nullableString(obj.owner_provider);
  if (provider !== undefined) rec.owner_provider = provider;
  return rec;
}

async function listPruneSiblings(path: string): Promise<string[]> {
  const dir = dirname(path);
  const base = path.slice(dir.length + 1);
  const re = new RegExp(`^${base.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}\\.prune-\\d+$`);
  try {
    const entries = await readdir(dir);
    return entries.filter((e) => re.test(e)).map((e) => join(dir, e));
  } catch {
    return [];
  }
}

/**
 * Read the ledger within `windowMs` (default 30 days) of `now`, plus any
 * sibling `orphan-ledger.jsonl.prune-<digits>` file mid-prune (exact-
 * duplicate lines across main + sibling deduped). `windowMs <= 0` ⇒ [].
 * Malformed lines (parse failure, wrong shape, unparseable `ts`) are
 * skipped with a warn-once. Any `readFile` failure on a given file reads as
 * that file being absent (OQ3: kept unchanged in phase 1 — a real read
 * failure silently returns fewer records than exist). Returns records
 * sorted ascending by `ts` (stable) — file order is no longer chronological
 * once rename-first pruning can reorder lines (C13).
 */
export async function readOrphanLedger(opts: ReadOrphanLedgerOptions = {}): Promise<OrphanLedgerRecord[]> {
  const windowMs = opts.windowMs ?? ORPHAN_LEDGER_READ_WINDOW_MS;
  const now = opts.now ?? Date.now();
  if (windowMs <= 0) return [];

  const path = orphanLedgerPath();
  const siblings = await listPruneSiblings(path);
  const files = [path, ...siblings];

  const seenLines = new Set<string>();
  const withOrder: Array<{ rec: OrphanLedgerRecord; t: number }> = [];
  for (const file of files) {
    let raw: string;
    try {
      raw = await readFile(file, 'utf8');
    } catch {
      continue;
    }
    for (const line of raw.split('\n')) {
      const trimmed = line.trim();
      if (!trimmed) continue;
      if (seenLines.has(trimmed)) continue;
      let obj: Record<string, unknown>;
      try {
        obj = JSON.parse(trimmed) as Record<string, unknown>;
      } catch {
        warnOnceMalformed(path);
        continue;
      }
      if (!isOrphanLedgerRecord(obj)) {
        warnOnceMalformed(path);
        continue;
      }
      const t = Date.parse(obj.ts as string);
      if (!Number.isFinite(t)) {
        warnOnceMalformed(path);
        continue;
      }
      seenLines.add(trimmed);
      if (now - t > windowMs) continue;
      const rec = parseRecordLine(obj);
      if (opts.kinds && !opts.kinds.includes(rec.kind as OrphanLedgerKind)) continue;
      withOrder.push({ rec, t });
    }
  }

  withOrder.sort((a, b) => a.t - b.t);
  return withOrder.map((w) => w.rec);
}

/** Filter+re-append `renamedPath`'s lines into `orphanLedgerPath()`, dropping
 *  anything older than `retainMs` (malformed lines included). Returns the
 *  kept/dropped counts and unlinks `renamedPath` when done (best-effort)
 *  unless `keepRenamed` — the main prune path unlinks only AFTER its tail
 *  re-check, which cannot see a mid-prune append once the file is gone. */
async function foldRenamedIntoLedger(
  renamedPath: string,
  now: number,
  retainMs: number,
  preReadRaw?: string,
  keepRenamed = false,
): Promise<{ kept: number; dropped: number }> {
  let raw: string;
  if (preReadRaw !== undefined) {
    raw = preReadRaw;
  } else {
    try {
      raw = await readFile(renamedPath, 'utf8');
    } catch {
      return { kept: 0, dropped: 0 };
    }
  }
  const lines = raw.split('\n').filter((l) => l.trim());
  const keptLines: string[] = [];
  let dropped = 0;
  for (const line of lines) {
    try {
      const obj = JSON.parse(line) as Record<string, unknown>;
      if (!isOrphanLedgerRecord(obj)) {
        dropped++;
        continue;
      }
      const t = Date.parse(obj.ts as string);
      if (!Number.isFinite(t) || now - t > retainMs) {
        dropped++;
        continue;
      }
      keptLines.push(line);
    } catch {
      dropped++;
    }
  }
  if (keptLines.length > 0) {
    const path = orphanLedgerPath();
    await mkdir(dirname(path), { recursive: true });
    await appendFile(path, keptLines.map((l) => l + '\n').join(''), 'utf8');
  }
  if (!keepRenamed) {
    try {
      await unlink(renamedPath);
    } catch {
      // best-effort
    }
  }
  return { kept: keptLines.length, dropped };
}

/**
 * Drop ledger records older than `retainMs` (default 90 days), rename-first
 * so a concurrent appender's line is never lost mid-prune. Any leftover
 * `orphan-ledger.jsonl.prune-<ms>` older than 10 minutes (a crashed prior
 * run) is folded back first. Rename failure after retries ⇒
 * `{ kept: 0, dropped: 0, skippedBusy: true }`. Missing ledger ⇒ zeros.
 */
export async function pruneOrphanLedger(opts: {
  now: number;
  retainMs?: number;
  deps?: { renameFn?: typeof rename };
}): Promise<{ kept: number; dropped: number; skippedBusy: boolean }> {
  const now = opts.now;
  const retainMs = opts.retainMs ?? ORPHAN_LEDGER_RETAIN_MS;
  const path = orphanLedgerPath();
  const renameFn = opts.deps?.renameFn ?? rename;

  // Leftovers from a crashed prior run, older than 10 minutes.
  let totalKept = 0;
  let totalDropped = 0;
  // Age comes from the `.prune-<ms>` suffix (the rename time), never the
  // file's mtime: rename preserves mtime, so an idle ledger's FRESH working
  // copy from a concurrent run would otherwise read as a crashed leftover
  // and be re-appended twice (§4.3 step 1's rule, which §4.4 reuses).
  for (const sibling of await listPruneSiblings(path)) {
    try {
      const ms = Number(/\.prune-(\d+)$/.exec(sibling)?.[1]);
      if (Number.isFinite(ms) && now - ms > LOCAL_PRUNE_LEFTOVER_MS) {
        const r = await foldRenamedIntoLedger(sibling, now, retainMs);
        totalKept += r.kept;
        totalDropped += r.dropped;
      }
    } catch {
      // vanished between listing and stat — ignore
    }
  }

  let existedBeforeRename = true;
  try {
    await stat(path);
  } catch {
    existedBeforeRename = false;
  }
  if (!existedBeforeRename) {
    return { kept: totalKept, dropped: totalDropped, skippedBusy: false };
  }

  const renamed = `${path}.prune-${now}`;
  let renameOk = false;
  let lastErr: unknown;
  for (let attempt = 0; attempt < LOCAL_PRUNE_RENAME_RETRIES; attempt++) {
    try {
      await renameFn(path, renamed);
      renameOk = true;
      break;
    } catch (err) {
      lastErr = err;
      if (!isRetryableFsError(err)) {
        // A non-retryable rename failure (e.g. ENOENT — vanished under us)
        // reads as "nothing to prune".
        return { kept: totalKept, dropped: totalDropped, skippedBusy: false };
      }
      await delay(LOCAL_PRUNE_RENAME_RETRY_MS);
    }
  }
  if (!renameOk) {
    log('warn', 'orphan-ledger', 'prune rename kept failing; deferring to the next run', {
      error: String(lastErr),
    });
    return { kept: 0, dropped: 0, skippedBusy: true };
  }

  let s1 = 0;
  try {
    s1 = (await stat(renamed)).size;
  } catch {
    s1 = 0;
  }
  let rawAtFold: string;
  try {
    rawAtFold = await readFile(renamed, 'utf8');
  } catch (err) {
    // Never fold an unreadable working copy as empty — the unlink below
    // would drop the whole ledger. Leave it: readers still read the
    // `.prune-<ms>` sibling, and the next run's leftover pass re-processes it.
    log('warn', 'orphan-ledger', 'renamed ledger copy unreadable; left for the leftover pass', {
      file: renamed,
      error: String(err),
    });
    return { kept: totalKept, dropped: totalDropped, skippedBusy: false };
  }
  const r = await foldRenamedIntoLedger(renamed, now, retainMs, rawAtFold, true);
  totalKept += r.kept;
  totalDropped += r.dropped;

  // Tail re-check BEFORE the unlink (§4.4 "re-appends kept lines; tail
  // re-check; unlink"): a writer whose handle outlived the rename (POSIX fd,
  // or a Windows FILE_SHARE_DELETE handle opened just before it) may append
  // more bytes to the renamed file after our read above. Those bytes are
  // unconditionally fresh (a mid-prune append), never subject to retention.
  // Residual µs gap between this check and the unlink is accepted (R10).
  try {
    const s2 = await stat(renamed).then((st) => st.size).catch(() => -1);
    if (s2 > s1) {
      const raw2 = await readFile(renamed, 'utf8').catch(() => '');
      if (raw2.length > rawAtFold.length) {
        const extra = raw2.slice(rawAtFold.length);
        const extraLines = extra.split('\n').filter((l) => l.trim());
        if (extraLines.length > 0) {
          const path2 = orphanLedgerPath();
          await mkdir(dirname(path2), { recursive: true });
          await appendFile(path2, extraLines.map((l) => l + '\n').join(''), 'utf8');
          totalKept += extraLines.length;
        }
      }
    }
  } catch {
    // best-effort
  }
  await unlink(renamed).catch(() => {});

  return { kept: totalKept, dropped: totalDropped, skippedBusy: false };
}
