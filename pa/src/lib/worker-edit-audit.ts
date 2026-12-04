/**
 * AI-175 — dispatch-scoped before/after `git status` snapshot, reconciled at
 * dispatch end, to detect a worker editing tracked paths it never claimed.
 * Design: the AI-175 worker-edit-enforcement spec (2026-09-01).
 *
 * Detection only. Nothing here blocks a dispatch, refuses an edit, or
 * mutates the tree — consistent with Rule 3 (reservations are advisory) and
 * Rule 9 (never destroy what you do not own).
 *
 * CommonJS module (pa/ has no "type":"module") — __filename, never the ESM
 * meta-url form (root CLAUDE.md, the 2026-08-23 live outage).
 *
 * `openWindow`/`closeWindow` never throw: they sit on the bot's live reply
 * path, and an audit that can break a user's dispatch is worse than no
 * audit at all.
 */

import { randomBytes, createHash } from 'crypto';
import { spawn } from 'child_process';
import { mkdir, readdir, readFile, stat, unlink } from 'fs/promises';
import { join } from 'path';
import { defaultGitRunner, type GitRunner } from './tree-drift.js';
import { parsePorcelainEntries } from './git-status.js';
import { pathsOverlap, readActive, readReleasedSince } from './reservations.js';
import type { Reservation, ReleasedReservation } from './reservations.js';
import { mergeRepoSnapshots, resolveRepos, type RepoEntry } from './git-repo-set.js';
import { appendOrphanRecord } from './orphan-ledger.js';
import { notifyUser } from './notify.js';
import { log } from './log.js';
import { writeJsonAtomic } from './atomic-write.js';
import { paHome } from '../paths.js';
import {
  appendObservation,
  writerForDispatch,
  observationFilePath,
  dispatchIdentityPath,
  foldObservationLines,
  readObservationFile,
  readObservationFileStrict,
  readObserved,
  OBSERVATION_REFRESH_MS,
  AWARENESS_WINDOW_MS,
} from './observations.js';

// ---- Types (frozen — §3.1) ----

export interface TreeEntry {
  xy: string;
  mtimeMs: number;
  size: number;
}

export interface TreeSnapshot {
  /** `git rev-parse HEAD`; '' when unavailable. */
  headSha: string;
  /** key = repo-relative path with forward slashes, as git emits it. */
  entries: Record<string, TreeEntry>;
}

export type EditFindingKind = 'appeared' | 'modified' | 'vanished';
export interface EditFinding {
  path: string;
  kind: EditFindingKind;
}

export interface DispatchWindow {
  /** "w-" + 12 hex. Also the window file's basename stem. */
  id: string;
  /** the bot's `resource`, e.g. "topic-123_456". */
  resource: string;
  /** null until closeWindow supplies it — the failover cascade picks the worker
   *  after the window opens, and the sweeper never learns it at all. */
  worker: string | null;
  startedAt: number;
  botPid: number;
  before: TreeSnapshot;
  /** normalized paths of every reservation active when the window opened. */
  reservedAtStart: string[];
  /** Phase-1 awareness publication (§4.5): present iff this window publishes
   *  observations. `worker-exec.ts`'s dispatch id or `run.ts`'s `cmd:` id. */
  dispatchId?: string;
  /** window = `worker.name`, or `'shell'` on the `cmd:` path. */
  provider?: string;
  /** `'<chatId>_<threadId>'`, or null when the dispatch has no topic. */
  ownerTopic?: string | null;
}

export interface CloseResult {
  findings: EditFinding[];
  notified: boolean;
  /** other windows whose [startedAt, now] span overlapped this one (C8). */
  concurrentWindows: number;
  /** set when nothing was evaluated: 'disabled' | 'no-window' | 'git-failed' | 'alert-cap'. */
  skipped?: 'disabled' | 'no-window' | 'git-failed' | 'alert-cap';
}

// ---- Environment knobs (frozen names and defaults — §3.6) ----

const DEFAULT_MAX_ALERTS_PER_DAY = 10;

/** Phase-1 awareness publication (§4.5): window tick cadence, shared-snapshot
 *  TTL, and the slow-snapshot warn threshold. */
export const WINDOW_TICK_MS = 60_000;
export const WINDOW_SNAPSHOT_TTL_MS = 55_000;
export const SLOW_SNAPSHOT_WARN_MS = 2_000;

/**
 * Class-B review follow-up (2026-09-25, item 1): the window's own `git
 * status --porcelain` probe (open/tick/close) had no timeout — a wedged git
 * process would hang the probe forever, delaying every worker spawn, every
 * `cmd:` skill and every close that holds a worker slot. 10s hard cap;
 * timing out fails open (no throw, no delay past the cap) and is logged with
 * a phase-tagged "window snapshot timeout" warning.
 */
export const WINDOW_GIT_STATUS_TIMEOUT_MS = 10_000;

export function isAuditEnabled(): boolean {
  return process.env.PA_WORKER_EDIT_AUDIT !== '0';
}

export type AuditMode = 'off' | 'attribute' | 'alert';

/** `'0'` → off; `'alert'` → alert; anything else (unset, `'1'`) → attribute (§C4). */
export function auditMode(): AuditMode {
  const raw = process.env.PA_WORKER_EDIT_AUDIT;
  if (raw === '0') return 'off';
  if (raw === 'alert') return 'alert';
  return 'attribute';
}

/** Re-export of `observations.dispatchIdentityPath` under the name the
 *  window lifecycle uses. */
export function windowIdentityPath(resource: string): string {
  return dispatchIdentityPath(resource);
}

function maxAlertsPerDay(): number {
  const raw = Number(process.env.PA_WORKER_EDIT_AUDIT_MAX_ALERTS_PER_DAY);
  return Number.isFinite(raw) && raw > 0 ? raw : DEFAULT_MAX_ALERTS_PER_DAY;
}

/** Splits PA_WORKER_EDIT_AUDIT_IGNORE on ',', trims, drops empties, normalises
 *  backslashes to forward slashes. Empty/unset ⇒ []. */
export function readIgnorePrefixes(): string[] {
  const raw = process.env.PA_WORKER_EDIT_AUDIT_IGNORE ?? '';
  return raw
    .split(',')
    .map((p) => p.trim().replace(/\\/g, '/'))
    .filter((p) => p.length > 0);
}

export function windowDir(): string {
  return join(paHome(), 'worker-edit-audit');
}

function windowFilePath(id: string): string {
  return join(windowDir(), `${id}.json`);
}

function alertCountPath(): string {
  return join(windowDir(), 'alert-count.json');
}

function refId(): string {
  return `s-${randomBytes(6).toString('hex')}`;
}

// ---- Snapshot ----

export interface SnapshotTreeOptions {
  gitRunner?: GitRunner;
  statFn?: (absPath: string) => Promise<{ mtimeMs: number; size: number }>;
  /** Set only by the window lifecycle (open/tick/close) — bounds the initial
   *  `git status --porcelain` call; unset preserves snapshotTree's original
   *  unbounded behavior for its other callers (brain-sweep, orphan-watch,
   *  backlog-fragments-drain). See WINDOW_GIT_STATUS_TIMEOUT_MS. */
  statusTimeoutMs?: number;
}

const defaultStatFn = async (absPath: string): Promise<{ mtimeMs: number; size: number }> => {
  const s = await stat(absPath);
  return { mtimeMs: s.mtimeMs, size: s.size };
};

/** Thrown by {@link runGitStatusWithTimeout} when the timeout fires — lets
 *  callers distinguish "git status timed out" from any other snapshot
 *  failure so they can log the phase-tagged "window snapshot timeout"
 *  warning required by the window lifecycle's fail-open contract. */
export class GitStatusTimeoutError extends Error {
  constructor(timeoutMs: number) {
    super(`git status --porcelain timed out after ${timeoutMs}ms`);
    this.name = 'GitStatusTimeoutError';
  }
}

/**
 * Real `git status --porcelain` spawn with a hard timeout that kills ONLY
 * the spawned child's own PID (never any other process, never by image
 * name) when the timeout fires. Bypasses the injected/default `GitRunner`
 * abstraction on purpose — that interface returns an opaque Promise with no
 * child reference, so it cannot be used to kill anything. Used for the
 * window lifecycle's own status probe when the caller is running the real
 * `defaultGitRunner` (production path).
 */
function spawnGitStatusWithTimeout(repoRoot: string, timeoutMs: number): Promise<GitRunResultLike> {
  return new Promise((resolve, reject) => {
    const child = spawn('git', ['status', '--porcelain'], {
      cwd: repoRoot,
      stdio: ['ignore', 'pipe', 'pipe'],
      windowsHide: true,
    });
    const stdoutChunks: Buffer[] = [];
    const stderrChunks: Buffer[] = [];
    let settled = false;
    const timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      const pid = child.pid;
      if (pid !== undefined) {
        try {
          process.kill(pid);
        } catch {
          // already exited — nothing to kill
        }
      }
      reject(new GitStatusTimeoutError(timeoutMs));
    }, timeoutMs);
    child.stdout.on('data', (d: Buffer) => stdoutChunks.push(d));
    child.stderr.on('data', (d: Buffer) => stderrChunks.push(d));
    child.on('error', (err) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      reject(err);
    });
    child.on('close', (code) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve({ stdout: Buffer.concat(stdoutChunks), stderr: Buffer.concat(stderrChunks), code: code ?? -1 });
    });
  });
}

/** Structurally identical to tree-drift.ts's (unexported-from-here) GitRunResult —
 *  named locally so spawnGitStatusWithTimeout doesn't need to import a type
 *  this module doesn't otherwise use by that name. */
type GitRunResultLike = { stdout: Buffer; stderr: Buffer; code: number };

/**
 * Runs `git status --porcelain` with a hard `timeoutMs` cap. When `gitRunner`
 * is the real `defaultGitRunner`, spawns git directly so the timed-out
 * child's own PID can be killed. Any other (injected/fake) runner — the
 * shape every test uses, including a runner that hangs forever — times out
 * through a generic `Promise.race`: there is no real child process behind a
 * fake runner to kill, so none is attempted. Either path rejects with
 * {@link GitStatusTimeoutError} on timeout; never throws past `timeoutMs`.
 */
async function runGitStatusWithTimeout(
  gitRunner: GitRunner,
  repoRoot: string,
  timeoutMs: number,
): Promise<GitRunResultLike> {
  if (gitRunner === defaultGitRunner) {
    return spawnGitStatusWithTimeout(repoRoot, timeoutMs);
  }
  return new Promise((resolve, reject) => {
    let settled = false;
    const timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      reject(new GitStatusTimeoutError(timeoutMs));
    }, timeoutMs);
    gitRunner(repoRoot, ['status', '--porcelain']).then(
      (res) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        resolve(res);
      },
      (err) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        reject(err);
      },
    );
  });
}

/**
 * One `git status --porcelain`, one `git rev-parse HEAD`, one `fs.stat` per
 * dirty entry. Sequential — never `Promise.all`: D: is a 5400rpm HDD and
 * subprocess/disk-heavy concurrent code has caused real timeouts before
 * (tree-drift.ts's detectDrift carries the same comment for the same reason).
 * A failed `git status` must never read as a clean scan — throw loudly.
 * A failed `git rev-parse HEAD` degrades to headSha:'' rather than a throw
 * (C5's vanished-suppression guard treats an all-empty headSha pair as equal,
 * which is the safest available fallback when HEAD cannot be resolved at all).
 */
export async function snapshotTree(repoRoot: string, opts: SnapshotTreeOptions = {}): Promise<TreeSnapshot> {
  const gitRunner = opts.gitRunner ?? defaultGitRunner;
  const statFn = opts.statFn ?? defaultStatFn;

  const statusRes =
    opts.statusTimeoutMs !== undefined
      ? await runGitStatusWithTimeout(gitRunner, repoRoot, opts.statusTimeoutMs)
      : await gitRunner(repoRoot, ['status', '--porcelain']);
  if (statusRes.code !== 0) {
    throw new Error(`git status failed (exit ${statusRes.code}): ${statusRes.stderr.toString('utf8').trim()}`);
  }
  const porcelainEntries = parsePorcelainEntries(statusRes.stdout.toString('utf8'));

  const headRes = await gitRunner(repoRoot, ['rev-parse', 'HEAD']);
  const headSha = headRes.code === 0 ? headRes.stdout.toString('utf8').trim() : '';

  const entries: Record<string, TreeEntry> = {};
  for (const entry of porcelainEntries) {
    const xy = entry.x + entry.y;
    try {
      const s = await statFn(join(repoRoot, entry.path));
      entries[entry.path] = { xy, mtimeMs: s.mtimeMs, size: s.size };
    } catch {
      entries[entry.path] = { xy, mtimeMs: 0, size: -1 };
    }
  }

  return { headSha, entries };
}

// ---- Diff (frozen — §3.4) ----

export function diffSnapshots(before: TreeSnapshot, after: TreeSnapshot): EditFinding[] {
  const findings: EditFinding[] = [];
  const beforeKeys = Object.keys(before.entries);
  const afterKeys = Object.keys(after.entries);
  const beforeSet = new Set(beforeKeys);
  const afterSet = new Set(afterKeys);

  for (const path of afterKeys) {
    if (!beforeSet.has(path)) {
      findings.push({ path, kind: 'appeared' });
      continue;
    }
    const b = before.entries[path];
    const a = after.entries[path];
    if (b.xy !== a.xy || b.mtimeMs !== a.mtimeMs || b.size !== a.size) {
      findings.push({ path, kind: 'modified' });
    }
  }

  // A commit landing inside the window moves tracked files out of the dirty
  // set with no worker action at all — suppress `vanished` wholesale rather
  // than misreport every file the `commit` skill just committed (C5).
  if (before.headSha === after.headSha) {
    for (const path of beforeKeys) {
      if (!afterSet.has(path)) {
        findings.push({ path, kind: 'vanished' });
      }
    }
  }

  return findings;
}

// ---- Filters ----

/** Drops a finding when `pathsOverlap(finding.path, c)` is true for any `c`
 *  in `coveredPaths`. Reuses reservations.ts's boundary-aware overlap check —
 *  never a raw string-prefix comparison. */
export function filterUnreserved(findings: EditFinding[], coveredPaths: string[]): EditFinding[] {
  return findings.filter((f) => !coveredPaths.some((c) => pathsOverlap(f.path, c)));
}

/** Drops a finding whose path equals an ignore prefix or starts with
 *  `prefix + '/'` — the same boundary rule as pathsOverlap; a bare string
 *  prefix would wrongly drop `plansmith/x.md` for an ignore prefix `plans`. */
export function applyIgnoreList(findings: EditFinding[], prefixes: string[]): EditFinding[] {
  if (prefixes.length === 0) return findings;
  return findings.filter((f) => !prefixes.some((p) => f.path === p || f.path.startsWith(p + '/')));
}

/** `'worker-edit-audit:' + sha1(sorted "<kind>:<path>" lines joined by '\n').slice(0,12)`.
 *  Content-hashed, never topic-keyed (root CLAUDE.md alert-substrate rule:
 *  dedup keys never embed PIDs, topic ids or counts). */
export function findingsDedupKey(findings: EditFinding[]): string {
  const lines = findings.map((f) => `${f.kind}:${f.path}`).sort();
  const hash = createHash('sha1').update(lines.join('\n')).digest('hex').slice(0, 12);
  return `worker-edit-audit:${hash}`;
}

// ---- Day-counter (delivered-alert cap, C7) ----

interface AlertCountState {
  day: string;
  count: number;
}

function todayKeyUTC(): string {
  const d = new Date();
  const y = d.getUTCFullYear();
  const m = String(d.getUTCMonth() + 1).padStart(2, '0');
  const dd = String(d.getUTCDate()).padStart(2, '0');
  return `${y}-${m}-${dd}`;
}

/** A malformed or missing file resets to zero for today. */
async function readAlertCount(): Promise<AlertCountState> {
  const today = todayKeyUTC();
  try {
    const raw = await readFile(alertCountPath(), 'utf8');
    const parsed = JSON.parse(raw);
    if (parsed && typeof parsed.day === 'string' && typeof parsed.count === 'number' && parsed.day === today) {
      return { day: today, count: parsed.count };
    }
  } catch {
    // missing or malformed — treat as zero for today
  }
  return { day: today, count: 0 };
}

/** Returns whether this reconcile may still send today, and bumps the
 *  counter when it may. Counts every attempted reconcile with non-empty
 *  findings, not just confirmed deliveries — a thrashing worker producing a
 *  new path set every dispatch would otherwise never trip the cap at all
 *  (each content-hashed dedupKey looks "new" to notify.ts's own dedup). */
async function checkAndBumpAlertCount(): Promise<{ allowed: boolean }> {
  const state = await readAlertCount();
  if (state.count >= maxAlertsPerDay()) {
    return { allowed: false };
  }
  await mkdir(windowDir(), { recursive: true });
  await writeJsonAtomic(alertCountPath(), { day: state.day, count: state.count + 1 }).catch(() => {});
  return { allowed: true };
}

// ---- Alert body (frozen format — §3.3) ----

function buildAlertBody(
  win: DispatchWindow,
  worker: string | null,
  findings: EditFinding[],
  concurrentWindows: number,
  closedAt: Date,
  ref: string,
): string {
  const workerLabel = worker ?? 'unknown (bot restarted mid-dispatch)';
  const lines = findings.map((f) => `  - \`${f.path}\` (${f.kind})`);
  const shown = lines.slice(0, 15);
  const extra = lines.length - shown.length;

  const parts: string[] = [
    '**Unreserved edits during a worker dispatch**',
    '',
    `Topic: \`${win.resource}\` — worker: \`${workerLabel}\``,
    `Window: ${new Date(win.startedAt).toISOString()} → ${closedAt.toISOString()}`,
    '',
    ...shown,
  ];
  if (extra > 0) {
    parts.push(`  - …and ${extra} more`);
  }
  parts.push(
    '',
    'None of these paths was covered by a reservation active at either end of the window, or ' +
      'claimed and released inside it. Worker edits are published automatically as awareness ' +
      '(`pa claims` lists them), so no claim is required; coordinate over the bus ' +
      '(`pa bus send <addr>`) when another agent is on the same paths.',
  );
  if (concurrentWindows > 0) {
    parts.push(
      `${concurrentWindows} other dispatch(es) were in flight during this window, so attribution to this topic is not certain.`,
    );
  }
  parts.push('', `_Ref: ${ref}_`);

  return parts.join('\n');
}

// ---- Orphan ledger (Wave 2 WP-C, AI-189) ----

export interface OrphanLedgerLaneInput {
  /** Findings after the ignore list — the pool both lanes draw from. */
  ignored: EditFinding[];
  /** Normalized paths covered by a reservation (reservedAtStart + active +
   *  released), exactly what filterUnreserved consumed. */
  coveredPaths: string[];
  /** filterUnreserved's output — the alerted (uncovered) lane. */
  unreservedFindings: EditFinding[];
  after: TreeSnapshot;
  active: Reservation[];
  released: ReleasedReservation[];
  /** Paths covered when the window OPENED — paths only, no session label. */
  reservedAtStart: string[];
  topic?: { chatId: number; threadId: number };
}

/** A finding is still dirty when its path remains in the after-snapshot.
 *  `vanished` findings left the dirty set (committed or deleted mid-window)
 *  and would make the sweep file a land-or-discard task for a clean path. */
function isStillDirty(f: EditFinding, after: TreeSnapshot): boolean {
  return after.entries[f.path] !== undefined;
}

/**
 * Write the close's orphan-ledger records: at most TWO lines — one for the
 * covered-but-still-dirty lane (owner_session = the first covering
 * reservation's session label, active first, then released-during-window;
 * paths covered only by reservedAtStart carry no label anywhere and read as
 * null), one for the uncovered lane (owner_session null). Returns lines
 * written. Throws on write failure; closeWindow wraps the call in try/catch
 * so a ledger failure can never break a reply-path close.
 */
export async function writeOrphanLedgerRecords(input: OrphanLedgerLaneInput): Promise<number> {
  const ts = new Date().toISOString();
  const ownerTopic = input.topic ? `${input.topic.chatId}_${input.topic.threadId}` : null;

  const covered = input.ignored.filter(
    (f) => input.coveredPaths.some((c) => pathsOverlap(f.path, c)) && isStillDirty(f, input.after),
  );
  const unowned = input.unreservedFindings.filter((f) => isStillDirty(f, input.after));

  const coveringReservation = (p: string): { session: string | null; releasedAt: string | null } | null => {
    const a = input.active.find((r) => r.paths.some((rp) => pathsOverlap(p, rp)));
    if (a) return { session: a.session, releasedAt: a.expiresAt };
    const r = input.released.find((rr) => rr.paths.some((rp) => pathsOverlap(p, rp)));
    if (r) return { session: r.session, releasedAt: r.releasedAt };
    if (input.reservedAtStart.some((rp) => pathsOverlap(p, rp))) return { session: null, releasedAt: null };
    return null;
  };

  let written = 0;
  if (covered.length > 0) {
    const first = covered
      .map((f) => coveringReservation(f.path))
      .find((a) => a !== undefined && a !== null) ?? null;
    written += await appendOrphanRecord({
      ts,
      paths: covered.map((f) => f.path),
      owner_session: first ? first.session : null,
      owner_topic: ownerTopic,
      source: 'dispatch-close',
      released_at: first ? first.releasedAt : null,
      kind: 'dispatch-close',
    });
  }
  if (unowned.length > 0) {
    written += await appendOrphanRecord({
      ts,
      paths: unowned.map((f) => f.path),
      owner_session: null,
      owner_topic: ownerTopic,
      source: 'dispatch-close',
      released_at: null,
      kind: 'dispatch-close',
    });
  }
  return written;
}

// ---- Window lifecycle ----

export interface OpenWindowOptions {
  resource: string;
  gitRunner?: GitRunner;
  /** Phase-1 awareness publication (§4.5): set only on the worker-exec and
   *  `cmd:` paths — a window without it publishes no observations. */
  dispatchId?: string;
  provider?: string;
  topic?: { chatId: number; threadId: number };
}

// ---- Phase-1 awareness publication state (§4.5) ----

interface PublishEntry {
  sig: string;
  at: number;
}
/** module-level; keyed by windowId. The identity path is tracked under
 *  IDENTITY_KEY, initialized at open. */
const publishState = new Map<string, Map<string, PublishEntry>>();
const IDENTITY_KEY = '@identity';

interface SharedSnapshotEntry {
  promise: Promise<TreeSnapshot>;
  at: number;
}
/** module-level cache per repo root (TTL WINDOW_SNAPSHOT_TTL_MS); concurrent
 *  tickWindow callers share one in-flight promise. Used by tickWindow only. */
const sharedSnapshotCache = new Map<string, SharedSnapshotEntry>();

/** Set for the duration of a tick; checked again after the tick's own
 *  snapshot resolves, and by closeWindow to await a race with an in-flight
 *  tick before it settles the window (§4.5 tick/close race guard). */
const inFlightTicks = new Map<string, Promise<unknown>>();
/** Windows whose closeWindow has started — a tick finishing after close must
 *  not recreate the dispatch file. */
const closedWindows = new Set<string>();

interface WindowTestDeps {
  gitRunner?: GitRunner;
  snapshotTtlMs?: number;
  /** Overrides WINDOW_GIT_STATUS_TIMEOUT_MS for the window's own git-status
   *  probe (item 1, 2026-09-25) — tests use a small value so a hanging
   *  injected gitRunner proves the fail-open contract without a real 10s
   *  wait. Production never sets this. */
  statusTimeoutMs?: number;
  /** Test seam for excludeForeignlyObserved's reservations.json read (item
   *  2, 2026-09-25) — lets a test force the fail-open branch (a reservation
   *  read failure) deterministically, since reservations.ts's own readStore
   *  already catches and swallows a malformed store rather than throwing.
   *  Defaults to the real `readActive`. */
  readActiveFn?: (now?: number) => Promise<Reservation[]>;
  /** WP-13: replaces the repo set the window audits (two-root tests). */
  repoSetFn?: () => Promise<RepoEntry[]>;
}
let _windowTestDeps: WindowTestDeps | null = null;

/** Test-only injection point. Also clears the shared snapshot cache and
 *  publish state (§4.3's `_setWindowTestDeps` contract). */
export function _setWindowTestDeps(deps: WindowTestDeps | null): void {
  _windowTestDeps = deps;
  sharedSnapshotCache.clear();
  publishState.clear();
  inFlightTicks.clear();
  closedWindows.clear();
}

/** The repos a window audits: F, plus P in two-root mode (merged snapshot keys
 *  qualify P paths as `profile::<path>`; single mode is today's one snapshot). */
async function windowRepos(): Promise<RepoEntry[]> {
  return resolveRepos(__filename, { repoSetFn: _windowTestDeps?.repoSetFn });
}

function resolveStatusTimeoutMs(): number {
  return _windowTestDeps?.statusTimeoutMs ?? WINDOW_GIT_STATUS_TIMEOUT_MS;
}

function resolveGitRunner(opts: { gitRunner?: GitRunner } = {}): GitRunner {
  return opts.gitRunner ?? _windowTestDeps?.gitRunner ?? defaultGitRunner;
}

/** EVERY appendObservation a window makes (open, tick, close step 6) uses
 *  exactly this field set (§4.5 window append record). Best-effort: never
 *  throws, logs warn on failure. No-op on a non-publishing window. */
async function appendWindowObservation(win: DispatchWindow, paths: string[]): Promise<void> {
  if (!win.dispatchId || paths.length === 0) return;
  try {
    await appendObservation(writerForDispatch(win.dispatchId), {
      source: 'window',
      provider: win.provider ?? 'unknown',
      session: `dispatch:${win.resource}`,
      pid: win.botPid,
      dispatchId: win.dispatchId,
      paths,
    });
  } catch (err) {
    log('warn', 'worker-edit-audit', 'window observation append failed', {
      refId: refId(),
      windowId: win.id,
      resource: win.resource,
      error: String(err),
    });
  }
}

/**
 * OQ1 window exclusion (arch-foundations phase-1, 2026-09-25): a window's
 * diff-based attribution is blind to *who* touched a path, so it otherwise
 * publishes/attributes any tracked path another live session's hook has
 * already published under its own identity. Drops a candidate path when the
 * observation store holds a line for it from a DIFFERENT, non-window source
 * (hook or plugin — the only sources `readObserved` ever returns besides
 * `window`) whose `touchedAt` is at or after the window's own open time; a
 * foreign line from before the window opened, or from another window's own
 * publish, leaves the path attributed as today. Read failures fail OPEN
 * (attribute/publish everything, today's behavior) — never throws.
 *
 * Class-B review follow-up (2026-09-25, item 2): also excludes a path
 * covered by an ACTIVE `reservations.json` claim held by a DIFFERENT owner —
 * live incident: the `cmd:` window of `skill-reminders` attributed another
 * session's reserved `projects/telegram-bot/src/thread-executor.ts`, which
 * the observation-store carve-out above never catches (a reservation has no
 * observation-store line of its own). "Owner identity" is compared the way
 * `claim()` does — `Reservation.session` — against the identity string this
 * window itself publishes under (`dispatch:<resource>`, the same value
 * `appendWindowObservation` uses). A reservation read failure fails open
 * (today's behavior, i.e. no reservation-based exclusion) and warns,
 * independently of the observation-store read above.
 */
async function excludeForeignlyObserved(paths: string[], win: DispatchWindow, now: number): Promise<string[]> {
  if (paths.length === 0) return paths;

  let remaining = paths;
  try {
    const sinceMs = win.startedAt;
    const windowMs = Math.max(AWARENESS_WINDOW_MS, now - sinceMs + 60_000);
    const observed = await readObserved(now, { windowMs });
    const foreign = new Set<string>();
    for (const e of observed) {
      if (e.owner.source === 'window') continue;
      if (e.ts < sinceMs) continue;
      foreign.add(e.path);
    }
    if (foreign.size > 0) remaining = remaining.filter((p) => !foreign.has(p));
  } catch (err) {
    log('warn', 'worker-edit-audit', 'foreign-observation read failed; publishing/folding without exclusion (OQ1 fail-open)', {
      refId: refId(),
      windowId: win.id,
      resource: win.resource,
      error: String(err),
    });
  }

  if (remaining.length === 0) return remaining;

  try {
    const ownIdentity = `dispatch:${win.resource}`;
    const readActiveFn = _windowTestDeps?.readActiveFn ?? readActive;
    const active = await readActiveFn(now);
    const foreignReservedPaths = active.filter((r) => r.session !== ownIdentity);
    if (foreignReservedPaths.length > 0) {
      remaining = remaining.filter((p) => !foreignReservedPaths.some((r) => r.paths.some((rp) => pathsOverlap(p, rp))));
    }
  } catch (err) {
    log('warn', 'worker-edit-audit', 'foreign-reservation read failed; publishing/folding without exclusion (fail-open)', {
      refId: refId(),
      windowId: win.id,
      resource: win.resource,
      error: String(err),
    });
  }

  return remaining;
}

function entrySig(snap: TreeSnapshot, path: string): string {
  const e = snap.entries[path];
  return e ? `${e.xy}|${e.mtimeMs}|${e.size}` : '';
}

/**
 * Never throws. Returns null when disabled, when the repo root or `git
 * status` fails, or on any write error.
 */
export async function openWindow(opts: OpenWindowOptions): Promise<DispatchWindow | null> {
  if (!isAuditEnabled()) return null;

  try {
    const gitRunner = resolveGitRunner(opts);
    const repos = await windowRepos();
    const startedAt = Date.now();
    const before = mergeRepoSnapshots(await Promise.all(repos.map(async (repo) => ({
      repo,
      snap: await snapshotTree(repo.root, { gitRunner, statusTimeoutMs: resolveStatusTimeoutMs() }),
    }))));
    const openSnapshotMs = Date.now() - startedAt;
    if (opts.dispatchId !== undefined && openSnapshotMs >= SLOW_SNAPSHOT_WARN_MS) {
      log('warn', 'worker-edit-audit', 'window snapshot slow', {
        refId: refId(),
        resource: opts.resource,
        phase: 'open',
        durationMs: openSnapshotMs,
      });
    }
    const reservedAtStart = (await readActive()).flatMap((r) => r.paths);

    const win: DispatchWindow = {
      id: `w-${randomBytes(6).toString('hex')}`,
      resource: opts.resource,
      worker: null,
      startedAt,
      botPid: process.pid,
      before,
      reservedAtStart,
      ...(opts.dispatchId !== undefined ? { dispatchId: opts.dispatchId } : {}),
      ...(opts.dispatchId !== undefined ? { provider: opts.provider ?? 'unknown' } : {}),
      ...(opts.dispatchId !== undefined
        ? { ownerTopic: opts.topic ? `${opts.topic.chatId}_${opts.topic.threadId}` : null }
        : {}),
    };

    await mkdir(windowDir(), { recursive: true });
    await writeJsonAtomic(windowFilePath(win.id), win);

    if (win.dispatchId) {
      publishState.set(win.id, new Map([[IDENTITY_KEY, { sig: 'identity', at: startedAt }]]));
      await appendWindowObservation(win, [windowIdentityPath(win.resource)]);
    }

    return win;
  } catch (err) {
    if (err instanceof GitStatusTimeoutError) {
      log('warn', 'worker-edit-audit', 'window snapshot timeout', {
        refId: refId(),
        resource: opts.resource,
        phase: 'open',
        error: String(err),
      });
    } else {
      log('warn', 'worker-edit-audit', 'openWindow failed; dispatch will not be audited', {
        refId: refId(),
        resource: opts.resource,
        error: String(err),
      });
    }
    return null;
  }
}

/** Shared, TTL-cached `git status` snapshot per repo root; concurrent
 *  tickWindow callers share one in-flight promise. Logs a slow-snapshot warn
 *  (phase:'tick') when the underlying scan is slower than SLOW_SNAPSHOT_WARN_MS. */
async function sharedTickSnapshot(win: DispatchWindow, gitRunner: GitRunner, now: number): Promise<TreeSnapshot> {
  const repos = await windowRepos();
  return mergeRepoSnapshots(await Promise.all(repos.map(async (repo) => ({
    repo,
    snap: await sharedRepoSnapshot(repo.root, win, gitRunner, now),
  }))));
}

async function sharedRepoSnapshot(repoRoot: string, win: DispatchWindow, gitRunner: GitRunner, now: number): Promise<TreeSnapshot> {
  const ttlMs = _windowTestDeps?.snapshotTtlMs ?? WINDOW_SNAPSHOT_TTL_MS;
  const cached = sharedSnapshotCache.get(repoRoot);
  if (cached && now - cached.at < ttlMs) {
    return cached.promise;
  }
  const startedAt = Date.now();
  const promise = snapshotTree(repoRoot, { gitRunner, statusTimeoutMs: resolveStatusTimeoutMs() }).then((snap) => {
    const durationMs = Date.now() - startedAt;
    if (durationMs >= SLOW_SNAPSHOT_WARN_MS) {
      log('warn', 'worker-edit-audit', 'window snapshot slow', {
        refId: refId(),
        resource: win.resource,
        phase: 'tick',
        durationMs,
      });
    }
    return snap;
  });
  sharedSnapshotCache.set(repoRoot, { promise, at: now });
  return promise;
}

export interface TickWindowResult {
  published: number;
  skipped?: 'disabled' | 'no-owner' | 'git-failed';
}

/**
 * Never throws. Publishes still-dirty findings (and, past the refresh
 * interval, the identity line) as one window observation batch. No-op on a
 * non-publishing window (no `dispatchId`).
 */
export async function tickWindow(
  win: DispatchWindow,
  opts: { gitRunner?: GitRunner; now?: number } = {},
): Promise<TickWindowResult> {
  if (!isAuditEnabled()) return { published: 0, skipped: 'disabled' };
  if (!win.dispatchId) return { published: 0, skipped: 'no-owner' };

  const now = opts.now ?? Date.now();
  const gitRunner = resolveGitRunner(opts);

  const run = async (): Promise<TickWindowResult> => {
    let snap: TreeSnapshot;
    try {
      snap = await sharedTickSnapshot(win, gitRunner, now);
    } catch (err) {
      if (err instanceof GitStatusTimeoutError) {
        log('warn', 'worker-edit-audit', 'window snapshot timeout', {
          refId: refId(),
          windowId: win.id,
          resource: win.resource,
          phase: 'tick',
          error: String(err),
        });
      } else {
        log('warn', 'worker-edit-audit', 'tick snapshot failed', {
          refId: refId(),
          windowId: win.id,
          resource: win.resource,
          error: String(err),
        });
      }
      return { published: 0, skipped: 'git-failed' };
    }

    if (closedWindows.has(win.id)) return { published: 0 };

    const rawFindings = diffSnapshots(win.before, snap);
    const ignored = applyIgnoreList(rawFindings, readIgnorePrefixes());
    const stillDirtyAll = ignored.filter((f) => isStillDirty(f, snap));
    const keptPaths = new Set(await excludeForeignlyObserved(stillDirtyAll.map((f) => f.path), win, now));
    const stillDirty = stillDirtyAll.filter((f) => keptPaths.has(f.path));

    const state = publishState.get(win.id) ?? new Map<string, PublishEntry>();
    publishState.set(win.id, state);

    const toPublish: string[] = [];
    for (const f of stillDirty) {
      const sig = entrySig(snap, f.path);
      const prev = state.get(f.path);
      if (!prev || prev.sig !== sig || now - prev.at >= OBSERVATION_REFRESH_MS) {
        toPublish.push(f.path);
        state.set(f.path, { sig, at: now });
      }
    }
    const identityPrev = state.get(IDENTITY_KEY);
    if (identityPrev && now - identityPrev.at >= OBSERVATION_REFRESH_MS) {
      toPublish.push(windowIdentityPath(win.resource));
      state.set(IDENTITY_KEY, { sig: 'identity', at: now });
    }

    if (closedWindows.has(win.id)) return { published: 0 };

    if (toPublish.length > 0) {
      await appendWindowObservation(win, toPublish);
    }
    return { published: toPublish.length };
  };

  const promise = run();
  inFlightTicks.set(win.id, promise);
  try {
    return await promise;
  } finally {
    if (inFlightTicks.get(win.id) === promise) inFlightTicks.delete(win.id);
  }
}

/**
 * Deliberately narrower than notify.ts's own (unexported) NotifyOpts/NotifyResult —
 * referencing those directly via `typeof notifyUser` in this EXPORTED interface
 * would make tsc's declaration emit fail ("has or is using private name"), since
 * neither type is exported from notify.ts and this module does not own that file.
 * The real `notifyUser` is structurally assignable to this narrower shape.
 */
interface WorkerEditNotifyOpts {
  dedupKey?: string;
  dedupWindowMs?: number;
  severity?: 'info' | 'warn' | 'error';
}
type NotifyFn = (subject: string, body: string, opts?: WorkerEditNotifyOpts) => Promise<unknown>;

export interface CloseWindowOptions {
  worker: string | null;
  /** Wave 2 WP-C (AI-189): the dispatching topic, when the caller knows it —
   *  written into the orphan ledger record so the daily-recon sweep can file
   *  a land-or-discard task back to the owning topic. The sweeper never has
   *  one (its bot is gone by definition), so it stays optional. */
  topic?: { chatId: number; threadId: number };
  gitRunner?: GitRunner;
  /** Test-only injection point — the real notifyUser can never be relied on
   *  to throw (it documents "never throws"), so exercising closeWindow's own
   *  throw-safety needs a double. Defaults to the real notifyUser. */
  notifyFn?: NotifyFn;
  /** Phase-1 awareness publication (§4.5): whether a publishing window's
   *  observations are folded into the orphan ledger on close. Defaults true. */
  foldObservations?: boolean;
}

/** Reads a publishing window's dispatch file and folds every line into an
 *  orphan-ledger `attribution` record, then unlinks the file. Best-effort:
 *  fold failure keeps the file (the prune job retries) and logs warn. No-op
 *  on a non-publishing window or when the caller disabled folding. */
async function foldDispatchFile(win: DispatchWindow): Promise<void> {
  if (!win.dispatchId) return;
  const file = observationFilePath(writerForDispatch(win.dispatchId));
  try {
    // Strict read: an unreadable file must be kept, never folded as empty and unlinked.
    const lines = await readObservationFileStrict(file);
    await foldObservationLines(lines, {
      source: 'window-fold',
      ts: new Date().toISOString(),
      ownerTopic: win.ownerTopic ?? null,
    });
    await unlink(file).catch(() => {});
  } catch (err) {
    log('warn', 'worker-edit-audit', 'window fold failed; dispatch file kept', {
      refId: refId(),
      windowId: win.id,
      resource: win.resource,
      error: String(err),
    });
  }
}

/**
 * Never throws. The window file is deleted on every path (a `finally`, so a
 * throw inside notifyUser cannot leak it).
 */
export async function closeWindow(win: DispatchWindow | null, opts: CloseWindowOptions): Promise<CloseResult> {
  if (win === null) {
    return { findings: [], notified: false, concurrentWindows: 0, skipped: 'no-window' };
  }

  // Tick/close race guard (§4.5): await any tick still in flight for this
  // window before settling it, so a tick finishing after the fold cannot
  // recreate the dispatch file under a now-settled dispatch's id.
  if (win.dispatchId) {
    await inFlightTicks.get(win.id)?.catch(() => {});
    closedWindows.add(win.id);
  }

  try {
    if (!isAuditEnabled()) {
      if (win.dispatchId && opts.foldObservations !== false) {
        await foldDispatchFile(win);
      }
      return { findings: [], notified: false, concurrentWindows: 0, skipped: 'disabled' };
    }

    const gitRunner = resolveGitRunner(opts);
    const notifyFn = opts.notifyFn ?? notifyUser;

    let after: TreeSnapshot;
    try {
      const repos = await windowRepos();
      after = mergeRepoSnapshots(await Promise.all(repos.map(async (repo) => ({
        repo,
        snap: await snapshotTree(repo.root, { gitRunner, statusTimeoutMs: resolveStatusTimeoutMs() }),
      }))));
    } catch (err) {
      if (err instanceof GitStatusTimeoutError) {
        log('warn', 'worker-edit-audit', 'window snapshot timeout', {
          refId: refId(),
          windowId: win.id,
          resource: win.resource,
          phase: 'close',
          error: String(err),
        });
      } else {
        log('warn', 'worker-edit-audit', 'after-snapshot failed; window closed without evaluation', {
          refId: refId(),
          windowId: win.id,
          resource: win.resource,
          error: String(err),
        });
      }
      if (win.dispatchId && opts.foldObservations !== false) {
        await foldDispatchFile(win);
      }
      return { findings: [], notified: false, concurrentWindows: 0, skipped: 'git-failed' };
    }

    const rawFindings = diffSnapshots(win.before, after);
    const ignored = applyIgnoreList(rawFindings, readIgnorePrefixes());

    const active = await readActive();
    const released = await readReleasedSince(win.startedAt);
    const coveredPaths = [
      ...win.reservedAtStart,
      ...active.flatMap((r) => r.paths),
      ...released.flatMap((r) => r.paths),
    ];
    const findings = filterUnreserved(ignored, coveredPaths);

    // Orphan ledger (Wave 2 WP-C, AI-189) — written BEFORE the empty-findings
    // early return, the alert-cap gate and the notify path: a covered-only
    // close (findings empty after filtering) still needs its owned record,
    // and the cap gates only the ALERT, never the sweep's input. Ledger
    // failure logs and continues — the audit sits on the live reply path.
    try {
      await writeOrphanLedgerRecords({
        ignored,
        coveredPaths,
        unreservedFindings: findings,
        after,
        active,
        released,
        reservedAtStart: win.reservedAtStart,
        topic: opts.topic,
      });
    } catch (err) {
      log('warn', 'worker-edit-audit', 'orphan ledger write failed; continuing', {
        refId: refId(),
        windowId: win.id,
        resource: win.resource,
        error: String(err),
      });
    }

    // Step 6 (§4.5): a publishing window's final publish — still-dirty
    // `ignored` findings minus paths already published with the same sig —
    // then read its own observed paths (used by the attribute-mode
    // unpublished computation below) BEFORE folding.
    let ownObserved: string[] = [];
    if (win.dispatchId) {
      const closeNow = Date.now();
      const stillDirtyAll = ignored.filter((f) => isStillDirty(f, after));
      const keptClosePaths = new Set(
        await excludeForeignlyObserved(stillDirtyAll.map((f) => f.path), win, closeNow),
      );
      const stillDirty = stillDirtyAll.filter((f) => keptClosePaths.has(f.path));
      const state = publishState.get(win.id) ?? new Map<string, PublishEntry>();
      const toPublish: string[] = [];
      for (const f of stillDirty) {
        const sig = entrySig(after, f.path);
        const prev = state.get(f.path);
        if (!prev || prev.sig !== sig) {
          toPublish.push(f.path);
        }
      }
      if (toPublish.length > 0) {
        await appendWindowObservation(win, toPublish);
      }
      const dispatchFile = observationFilePath(writerForDispatch(win.dispatchId));
      const dispatchLines = await readObservationFile(dispatchFile);
      ownObserved = [...new Set(dispatchLines.flatMap((l) => l.paths).filter((p) => !p.startsWith('@')))];
    }

    // Step 7 (§4.5): fold the publishing window's observations (including
    // the final publish just appended above) into the orphan ledger.
    if (win.dispatchId && opts.foldObservations !== false) {
      await foldDispatchFile(win);
    }

    if (findings.length === 0) {
      return { findings: [], notified: false, concurrentWindows: 0 };
    }

    const openWindows = await listOpenWindows();
    const concurrentWindows = openWindows.filter((w) => w.id !== win.id).length;

    if (auditMode() !== 'alert') {
      const unpublished = filterUnreserved(findings, ownObserved);
      log('info', 'worker-edit-audit', 'worker edits attributed (awareness mode)', {
        refId: refId(),
        windowId: win.id,
        resource: win.resource,
        dispatchId: win.dispatchId,
        worker: opts.worker,
        findings: findings.length,
        unpublished: unpublished.map((f) => f.path).slice(0, 20),
        concurrentWindows,
      });
      return { findings, notified: false, concurrentWindows };
    }

    const { allowed } = await checkAndBumpAlertCount();
    if (!allowed) {
      log('warn', 'worker-edit-audit', 'unreserved edits found but day-cap exceeded; logging only', {
        refId: refId(),
        windowId: win.id,
        resource: win.resource,
        findings,
      });
      return { findings, notified: false, concurrentWindows, skipped: 'alert-cap' };
    }

    const closedAt = new Date();
    const ref = refId();
    const dedupKey = findingsDedupKey(findings);
    const subject = `Unreserved worker edits: ${findings.length} path(s)`;
    const body = buildAlertBody(win, opts.worker, findings, concurrentWindows, closedAt, ref);

    let notified = false;
    try {
      await notifyFn(subject, body, {
        dedupKey,
        dedupWindowMs: 3_600_000,
        severity: 'warn',
      });
      notified = true;
    } catch (err) {
      log('error', 'worker-edit-audit', 'notifyUser threw while closing a window', {
        refId: ref,
        windowId: win.id,
        resource: win.resource,
        error: String(err),
      });
    }

    return { findings, notified, concurrentWindows };
  } finally {
    await unlink(windowFilePath(win.id)).catch(() => {});
    if (win.dispatchId) {
      publishState.delete(win.id);
      closedWindows.delete(win.id);
    }
  }
}

/** Reads windowDir(), skips unparseable files (logs at warn with a ref-ID,
 *  does not delete them — the sweeper's retention target does that on age). */
export async function listOpenWindows(): Promise<DispatchWindow[]> {
  let files: string[];
  try {
    files = await readdir(windowDir());
  } catch {
    return [];
  }

  const windows: DispatchWindow[] = [];
  for (const file of files) {
    if (!/^w-[0-9a-f]{12}\.json$/.test(file)) continue;
    try {
      const raw = await readFile(join(windowDir(), file), 'utf8');
      windows.push(JSON.parse(raw) as DispatchWindow);
    } catch (err) {
      log('warn', 'worker-edit-audit', 'unparseable window file skipped', {
        refId: refId(),
        file,
        error: String(err),
      });
    }
  }
  return windows;
}
