/**
 * Orphan attribution (AI-214 v2 §1.8, 2026-09-08) — who owns a dirty path and
 * are they still working?
 *
 * C1: there is no path→session registry in pa. The pinned liveness source is
 * the owner's Claude Code TRANSCRIPT file mtime within LIVE_ACTIVITY_MS — a
 * live session appends to its transcript on every turn, so file mtime is a
 * claim-independent activity signal. Reservations are NOT a liveness source;
 * an ACTIVE reservation is its own 'reserved' verdict (a live claim is a live
 * claim).
 *
 * The PURE core (`attributePath`) decides over pre-fetched data; the I/O
 * wrapper (`scanTranscriptsForPaths`) scans Claude transcripts under
 * `~/.claude/projects/<derived>` (PA_CLAUDE_PROJECTS_DIR env override for
 * portability/tests), time-boxed — a shortfall reads as unattributed, the
 * fail-safe direction: no false auto-dispatch. CommonJS module —
 * __filename, never the ESM meta-url form.
 */
import { createReadStream } from 'fs';
import { readdir, readFile, stat } from 'fs/promises';
import { createInterface } from 'readline';
import { homedir } from 'os';
import { join } from 'path';
import { pathsOverlap } from './reservations.js';
import { log } from './log.js';

/** transcript-mtime liveness window (C1). */
export const LIVE_ACTIVITY_MS = 15 * 60 * 1000;
/** Only transcripts with mtime within this window are scanned at all. */
export const TRANSCRIPT_SCAN_DAYS = 7;
/** Whole-scan time box (D: is a 5400rpm HDD — machine notes § Disk). */
export const TRANSCRIPT_SCAN_BUDGET_MS = 5000;

export interface TranscriptHit {
  file: string;
  fileMtimeMs: number;
  newestMatchTs: number;
}

export interface AttributionInput {
  path: string;
  pathMtimeMs: number;
  now: number;
  activeReservations: Array<{ paths: string[]; session: string }>;
  /** Pre-scanned by the wrapper — attributePath itself does no I/O. */
  transcriptHits: TranscriptHit[];
}

export type Attribution =
  | { status: 'reserved'; session: string }
  | { status: 'owned'; ownerFile: string; alive: boolean; lastActivityMs: number }
  | { status: 'unattributed' };

/**
 * Pure. Priority (the operator's directive): reservation overlap →
 * 'reserved'; else the newest transcript hit (max newestMatchTs) → 'owned'
 * with alive = now - fileMtimeMs <= LIVE_ACTIVITY_MS; else 'unattributed'.
 */
export function attributePath(input: AttributionInput): Attribution {
  const covering = input.activeReservations.find((r) =>
    r.paths.some((rp) => pathsOverlap(input.path, rp)),
  );
  if (covering) {
    return { status: 'reserved', session: covering.session };
  }

  let newest: TranscriptHit | null = null;
  for (const hit of input.transcriptHits) {
    if (!newest || hit.newestMatchTs > newest.newestMatchTs) newest = hit;
  }
  if (newest) {
    return {
      status: 'owned',
      ownerFile: newest.file,
      alive: input.now - newest.fileMtimeMs <= LIVE_ACTIVITY_MS,
      lastActivityMs: newest.newestMatchTs,
    };
  }
  return { status: 'unattributed' };
}

// ---- I/O wrapper ----

export interface ScanTranscriptsResult {
  /** Per scanned path: the matching transcript hits found. */
  hitsByPath: Map<string, TranscriptHit[]>;
  /** True when the time box ran out before every candidate file was read —
   *  the shortfall belongs to paths with no hits (unattributed). */
  budgetExhausted: boolean;
  scannedFiles: number;
}

export interface ScanTranscriptsDeps {
  now?: number;
  /** Overrides the whole projects root (tests); default honors
   *  PA_CLAUDE_PROJECTS_DIR, else ~/.claude/projects. */
  projectsDirFn?: () => string;
  /** Lines of one transcript file, in order. Default streams via readline —
   *  transcripts are MBs, never read whole into memory. */
  lineReaderFn?: (file: string) => AsyncIterable<string>;
  budgetMs?: number;
}

function defaultProjectsDir(): string {
  const override = process.env.PA_CLAUDE_PROJECTS_DIR;
  if (override && override.trim()) return override.trim();
  return join(homedir(), '.claude', 'projects');
}

/** `C:/path/to/repo` → `C--path-to-repo` — every non-alphanumeric
 *  char replaced by `-` (Claude Code's own project-dir derivation, verified
 *  live against this machine's real transcript dirs). */
export function deriveTranscriptDirName(repoRoot: string): string {
  return repoRoot.replace(/[^A-Za-z0-9]/g, '-');
}

function defaultLineReader(file: string): AsyncIterable<string> {
  const rl = createInterface({ input: createReadStream(file, { encoding: 'utf8' }), crlfDelay: Infinity });
  return rl;
}

/** The needle set one dirty path can appear as inside a transcript line:
 *  repo-relative and absolute, both slash directions, PLUS the JSON-escaped
 *  backslash forms (transcript lines are JSON — real Windows paths appear
 *  with doubled backslashes there). */
function needlesFor(repoRoot: string, p: string): string[] {
  const fwd = p.replace(/\\/g, '/');
  const back = p.replace(/\//g, '\\');
  const rootFwd = repoRoot.replace(/\\/g, '/').replace(/\/$/, '');
  const rootBack = repoRoot.replace(/\//g, '\\').replace(/\\$/, '');
  const raw = [
    fwd,
    back,
    `${rootFwd}/${fwd}`,
    `${rootBack}${rootBack.endsWith('\\') ? '' : '\\'}${back}`,
  ];
  return [...raw, ...raw.map((n) => n.replace(/\\/g, '\\\\'))];
}

/**
 * Scan the repo's transcript directory for recent files naming any of
 * `paths`. Serialized reads, line-streamed; a matching line is the only line
 * that gets JSON-parsed (its `timestamp` feeds newestMatchTs; missing/invalid
 * ts falls back to the file mtime). Time-boxed: on exhaustion, return what
 * was found — callers must treat the shortfall as unattributed.
 */
export async function scanTranscriptsForPaths(
  repoRoot: string,
  paths: string[],
  deps: ScanTranscriptsDeps = {},
): Promise<ScanTranscriptsResult> {
  const now = deps.now ?? Date.now();
  const projectsDir = deps.projectsDirFn ? deps.projectsDirFn() : defaultProjectsDir();
  const lineReader = deps.lineReaderFn ?? defaultLineReader;
  const budgetMs = deps.budgetMs ?? TRANSCRIPT_SCAN_BUDGET_MS;
  const dir = join(projectsDir, deriveTranscriptDirName(repoRoot));
  const result: ScanTranscriptsResult = { hitsByPath: new Map(), budgetExhausted: false, scannedFiles: 0 };
  if (paths.length === 0) return result;

  let files: string[];
  try {
    files = (await readdir(dir)).filter((f) => f.endsWith('.jsonl'));
  } catch {
    return result; // no transcript dir for this repo — nothing is attributed from transcripts
  }

  // Scan-window filter needs mtimes — stat first, serialized (D: HDD rule).
  const recent: Array<{ file: string; mtimeMs: number }> = [];
  for (const f of files) {
    const full = join(dir, f);
    try {
      const s = await stat(full);
      if (now - s.mtimeMs <= TRANSCRIPT_SCAN_DAYS * 24 * 60 * 60 * 1000) {
        recent.push({ file: full, mtimeMs: s.mtimeMs });
      }
    } catch {
      // vanished mid-scan — skip
    }
  }

  const started = Date.now();
  const needleLists = paths.map((p) => ({ path: p, needles: needlesFor(repoRoot, p) }));

  for (const { file, mtimeMs } of recent) {
    if (Date.now() - started >= budgetMs) {
      result.budgetExhausted = true;
      break;
    }
    result.scannedFiles++;
    try {
      for await (const line of lineReader(file)) {
        if (!line) continue;
        for (const { path, needles } of needleLists) {
          if (!needles.some((n) => n.length > 0 && line.includes(n))) continue;
          let ts = mtimeMs;
          try {
            const parsed = JSON.parse(line) as { timestamp?: unknown };
            const t = typeof parsed.timestamp === 'string' ? Date.parse(parsed.timestamp) : NaN;
            if (Number.isFinite(t)) ts = t;
          } catch {
            // non-JSON matching line — file-mtime fallback stands
          }
          const hits = result.hitsByPath.get(path) ?? [];
          const existing = hits.find((h) => h.file === file);
          if (existing) {
            existing.newestMatchTs = Math.max(existing.newestMatchTs, ts);
          } else {
            hits.push({ file, fileMtimeMs: mtimeMs, newestMatchTs: ts });
          }
          result.hitsByPath.set(path, hits);
        }
      }
    } catch (err) {
      log('warn', 'orphan-attribution', 'transcript read failed mid-scan; continuing', {
        file,
        error: String(err),
      });
    }
  }
  return result;
}

// ---------------------------------------------------------------------------
// Codex rollout reader (phase-1 awareness-publication wave, 2026-09-25, C8/C9).
// Codex has no user-level hooks, so its liveness evidence for `readLiveOwners`
// comes from parsing its own interactive-session transcripts ("rollouts")
// under `~/.codex/sessions/<YYYY>/<MM>/<DD>/rollout-*.jsonl` (local-date
// directories; `PA_CODEX_SESSIONS_DIR` overrides the root for tests/portability).
//
// Two verified record shapes are parsed (C9); a third, unverified shape
// (September 2026 `custom_tool_call name:"exec"`) records no file edit at
// all in any sample seen, so a missed attribution — never a false one — is
// the fail-safe direction here (risk R5).
// ---------------------------------------------------------------------------

/** Codex rollout scan time box. */
export const CODEX_SCAN_BUDGET_MS = 5_000;
/** How many local-date directories back (inclusive of today) to look in. */
export const CODEX_DAY_DIRS_BACK = 7;

export interface CodexEdit {
  path: string;
  ts: number;
  sessionId: string;
  rolloutFile: string;
  rolloutMtimeMs: number;
}

export interface ScanCodexResult {
  edits: CodexEdit[];
  budgetExhausted: boolean;
  scannedFiles: number;
}

export interface ScanCodexDeps {
  now?: number;
  sessionsDirFn?: () => string;
  lineReaderFn?: (file: string) => AsyncIterable<string>;
  budgetMs?: number;
}

/** Honors `PA_CODEX_SESSIONS_DIR` (trimmed, non-empty), else `~/.codex/sessions`. */
export function defaultCodexSessionsDir(): string {
  const override = process.env.PA_CODEX_SESSIONS_DIR;
  if (override && override.trim()) return override.trim();
  return join(homedir(), '.codex', 'sessions');
}

/**
 * Extract file targets from an `apply_patch` unified-diff-like patch body:
 * `*** Add/Update/Delete File: <path>` and `*** Move to: <path>`, trimmed.
 */
export function parseApplyPatchPaths(patch: string): string[] {
  const lines = patch.split(/\r?\n/);
  const addRe = /^\*\*\* (?:Add|Update|Delete) File: (.+)$/;
  const moveRe = /^\*\*\* Move to: (.+)$/;
  const paths: string[] = [];
  for (const line of lines) {
    const m1 = addRe.exec(line);
    if (m1) {
      paths.push(m1[1].trim());
      continue;
    }
    const m2 = moveRe.exec(line);
    if (m2) paths.push(m2[1].trim());
  }
  return paths;
}

/**
 * Class-B review follow-up (2026-09-25, item 5): `readSessionMeta` below
 * breaks out of its `for await` loop after 5 lines whenever `session_meta`
 * isn't among them, abandoning the rest of the file. A bare readline
 * `Interface` returned as the AsyncIterable does NOT close its underlying
 * `createReadStream` deterministically on early termination — `rl.close()`
 * only emits readline's own `'close'` event; the fd is destroyed later,
 * asynchronously, by whatever (if anything) is listening for it, which is
 * not "closes deterministically" (verified live: a `for await` `break` over
 * a bare `rl` leaves `stream.destroyed === false` for several ticks).
 * Wrapping the read in an async generator with `try { yield* rl } finally`
 * fixes this: closing the generator (via `IteratorClose`, which every
 * `break`/early `return` on the consuming side triggers) runs the `finally`
 * synchronously as part of that close, so `stream.destroy()` has already run
 * by the time the consumer's `break` resolves — deterministic regardless of
 * whether the file was exhausted or abandoned mid-read.
 */
async function* codexDefaultLineReader(file: string): AsyncGenerator<string> {
  const stream = createReadStream(file, { encoding: 'utf8' });
  const rl = createInterface({ input: stream, crlfDelay: Infinity });
  try {
    for await (const line of rl) {
      yield line;
    }
  } finally {
    rl.close();
    stream.destroy();
  }
}

function normSlashes(p: string): string {
  let n = p.replace(/\\/g, '/');
  if (n.length > 1 && n.endsWith('/')) n = n.slice(0, -1);
  return n;
}

function normCase(p: string): string {
  return process.platform === 'win32' ? p.toLowerCase() : p;
}

function isUnderRepo(cwd: string | undefined, repoRoot: string): boolean {
  if (!cwd) return false;
  const c = normCase(normSlashes(cwd));
  const r = normCase(normSlashes(repoRoot));
  return c === r || c.startsWith(r + '/');
}

function isAbsoluteRawPath(p: string): boolean {
  return /^[A-Za-z]:[\\/]/.test(p) || p.startsWith('/');
}

/** Resolves a raw patch-reported path against `cwd` (or `repoRoot` when
 *  `cwd` is unknown), returning the repo-relative path (original casing) or
 *  `undefined` when it falls outside `repoRoot`. */
function resolveUnderRepo(raw: string, cwd: string | undefined, repoRoot: string): string | undefined {
  const base = cwd ?? repoRoot;
  const origAbs = normSlashes(isAbsoluteRawPath(raw) ? raw : join(base, raw));
  const cmpAbs = normCase(origAbs);
  const cmpRoot = normCase(normSlashes(repoRoot));
  if (cmpAbs === cmpRoot) return undefined;
  if (!cmpAbs.startsWith(cmpRoot + '/')) return undefined;
  return origAbs.slice(cmpRoot.length + 1);
}

interface SessionMeta {
  cwd?: string;
  originator?: string;
  sessionId?: string;
}

/** Scans the first 5 lines for a `session_meta` record; `undefined` when
 *  none was found (the file is then skipped entirely). */
async function readSessionMeta(
  file: string,
  lineReader: (file: string) => AsyncIterable<string>,
): Promise<SessionMeta | undefined> {
  let idx = 0;
  for await (const line of lineReader(file)) {
    idx++;
    if (idx > 5) break;
    if (!line) continue;
    try {
      const obj = JSON.parse(line) as { type?: unknown; payload?: Record<string, unknown> };
      if (obj && obj.type === 'session_meta' && obj.payload && typeof obj.payload === 'object') {
        const payload = obj.payload;
        return {
          cwd: typeof payload.cwd === 'string' ? payload.cwd : undefined,
          originator: typeof payload.originator === 'string' ? payload.originator : undefined,
          sessionId:
            typeof payload.session_id === 'string'
              ? payload.session_id
              : typeof payload.id === 'string'
                ? payload.id
                : undefined,
        };
      }
    } catch {
      // not this line
    }
  }
  return undefined;
}

function extractPatchPaths(obj: { type?: unknown; payload?: Record<string, unknown> }): string[] {
  const payload = obj.payload;
  if (!payload || typeof payload !== 'object') return [];
  if (
    obj.type === 'event_msg' &&
    payload.type === 'patch_apply_end' &&
    payload.success === true &&
    payload.changes &&
    typeof payload.changes === 'object' &&
    !Array.isArray(payload.changes)
  ) {
    return Object.keys(payload.changes as Record<string, unknown>);
  }
  if (
    obj.type === 'response_item' &&
    (payload.type === 'custom_tool_call' || payload.type === 'function_call') &&
    payload.name === 'apply_patch'
  ) {
    let input: string;
    if (typeof payload.input === 'string') {
      input = payload.input;
    } else {
      try {
        const argsParsed =
          typeof payload.arguments === 'string' ? (JSON.parse(payload.arguments) as { input?: unknown }) : payload.arguments;
        const argsObj = argsParsed as { input?: unknown } | undefined;
        input = typeof argsObj?.input === 'string' ? argsObj.input : String(payload.arguments ?? '');
      } catch {
        input = String(payload.arguments ?? '');
      }
    }
    return parseApplyPatchPaths(input);
  }
  return [];
}

async function scanOneRollout(
  file: string,
  mtimeMs: number,
  repoRoot: string,
  windowMs: number,
  now: number,
  lineReader: (file: string) => AsyncIterable<string>,
): Promise<CodexEdit[]> {
  const meta = await readSessionMeta(file, lineReader);
  if (!meta) return [];
  if (meta.originator && meta.originator.startsWith('codex_exec')) return [];
  if (!isUnderRepo(meta.cwd, repoRoot)) return [];

  const edits: CodexEdit[] = [];
  for await (const line of lineReader(file)) {
    if (!line) continue;
    if (!line.includes('patch_apply_end') && !line.includes('apply_patch')) continue;
    let obj: { type?: unknown; payload?: Record<string, unknown>; timestamp?: unknown };
    try {
      obj = JSON.parse(line) as typeof obj;
    } catch {
      continue;
    }
    const paths = extractPatchPaths(obj);
    if (paths.length === 0) continue;
    const parsedTs = typeof obj.timestamp === 'string' ? Date.parse(obj.timestamp) : NaN;
    const ts = Number.isFinite(parsedTs) ? parsedTs : mtimeMs;
    if (now - ts > windowMs) continue;
    for (const raw of paths) {
      const rel = resolveUnderRepo(raw, meta.cwd, repoRoot);
      if (rel === undefined) continue;
      edits.push({ path: rel, ts, sessionId: meta.sessionId ?? 'unknown', rolloutFile: file, rolloutMtimeMs: mtimeMs });
    }
  }
  return edits;
}

/**
 * Scan Codex interactive-session rollouts for recent `apply_patch` edits
 * inside `repoRoot`, time-boxed. `codex_exec` (headless) sessions are
 * skipped — the reader targets interactive liveness only (C8 caveat).
 */
export async function scanCodexRollouts(
  repoRoot: string,
  windowMs: number,
  deps: ScanCodexDeps = {},
): Promise<ScanCodexResult> {
  const now = deps.now ?? Date.now();
  const sessionsDir = (deps.sessionsDirFn ?? defaultCodexSessionsDir)();
  const lineReader = deps.lineReaderFn ?? codexDefaultLineReader;
  const budgetMs = deps.budgetMs ?? CODEX_SCAN_BUDGET_MS;
  const result: ScanCodexResult = { edits: [], budgetExhausted: false, scannedFiles: 0 };

  const dayDirs: string[] = [];
  for (let d = 0; d <= CODEX_DAY_DIRS_BACK; d++) {
    const dt = new Date(now - d * 86_400_000);
    const y = dt.getFullYear();
    const m = String(dt.getMonth() + 1).padStart(2, '0');
    const day = String(dt.getDate()).padStart(2, '0');
    dayDirs.push(join(sessionsDir, String(y), m, day));
  }

  const candidates: Array<{ file: string; mtimeMs: number }> = [];
  for (const dir of dayDirs) {
    let entries: string[];
    try {
      entries = await readdir(dir);
    } catch {
      continue;
    }
    for (const f of entries) {
      if (!/^rollout-.*\.jsonl$/.test(f)) continue;
      const full = join(dir, f);
      try {
        const st = await stat(full);
        if (now - st.mtimeMs > windowMs) continue;
        candidates.push({ file: full, mtimeMs: st.mtimeMs });
      } catch {
        // vanished mid-scan — skip
      }
    }
  }
  candidates.sort((a, b) => b.mtimeMs - a.mtimeMs);

  const started = Date.now();
  for (const { file, mtimeMs } of candidates) {
    if (Date.now() - started >= budgetMs) {
      result.budgetExhausted = true;
      break;
    }
    result.scannedFiles++;
    try {
      const edits = await scanOneRollout(file, mtimeMs, repoRoot, windowMs, now, lineReader);
      result.edits.push(...edits);
    } catch (err) {
      log('warn', 'orphan-attribution', 'codex rollout read failed mid-scan; continuing', {
        file,
        error: String(err),
      });
    }
  }
  return result;
}
