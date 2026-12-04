/**
 * Doctor health check (wp2-doctor-ui, 2026-10-26).
 *
 * Spawns the pa doctor engine (`bash pa/scripts/doctor/doctor.sh --app-json
 * --report-dir <repoRoot>/scratch/doctor` — bash because a bare `.sh` under
 * shell:true reaches cmd.exe on Windows) with a single-flight lock and a
 * background watcher that polls for the markdown report. When the report
 * appears with a VERDICT line, the watcher delivers an inbox card via
 * task_complete.py --create and clears the lock.
 *
 * Files (all under the voice-inbox runtime dir):
 *   doctor-run.json   — single-flight lock {startedAt, reportDir} (45-min window)
 *
 * The report directory (`<repoRoot>/scratch/doctor`) holds `report-*.md` files
 * written by the engine. The watcher parses the newest one for a VERDICT line
 * and plainSummary heading.
 *
 * Endpoints:
 *   POST /api/v1/doctor/run    → 202 {ok:true, startedAt} | 409 {running,startedAt} | 503
 *   GET  /api/v1/doctor/status  → {ok, running, startedAt, lastRun:{finishedAt,verdict,plainSummary}|null}
 *
 * Spawn seams:
 *   spawnFn     — drives doctor.sh (tests never fork a real shell)
 *   cardSpawnFn — drives task_complete.py for card delivery (tests capture, never deliver)
 */
import { spawn, type SpawnOptions, type ChildProcess } from 'node:child_process';
import {
  mkdirSync,
  readFileSync,
  statSync,
  rmSync,
  writeFileSync,
  existsSync,
  readdirSync,
  openSync,
  closeSync,
} from 'node:fs';
import { join, dirname } from 'node:path';
import type { VoiceInboxConfig } from './config.js';
import { voiceInboxDir } from './config.js';
import { resolvePythonCommand } from './python-command.js';

/** Stale lock threshold — a lock older than this is considered abandoned/timed out. */
const LOCK_STALE_MS = 45 * 60_000; // 45 minutes

/** Watcher poll interval. */
const WATCHER_INTERVAL_MS = 30_000;

const VERDICT_PATTERN = /VERDICT:\s+(HEALTHY|FIXED|DEGRADED|BLOCKED)/;
const REPORT_PREFIX = 'report-';
const REPORT_SUFFIX = '.md';

type DoctorResponse = { status: number; body: unknown };

export type DoctorVerdict = 'HEALTHY' | 'FIXED' | 'DEGRADED' | 'BLOCKED';

export interface DoctorReport {
  finishedAt: string;
  /** The report's final VERDICT line verbatim ("VERDICT: DEGRADED — …") — the
   *  PWA's doctorVerdictKey re-extracts the word from the line, so the wire
   *  value must keep the `VERDICT:` prefix. */
  verdict: string;
  /** The machine word inside the verdict line — drives the card's short. */
  key: DoctorVerdict;
  plainSummary: string;
}

export interface DoctorStatus {
  ok: true;
  running: boolean;
  startedAt: string | null;
  lastRun: { finishedAt: string; verdict: string; key: DoctorVerdict; plainSummary: string } | null;
  /** Set when the newest run died without leaving a report: a plain-language
   *  "Doctor couldn't run: <reason>" message. Cleared by the next run start or
   *  by a later report. Additive: clients that ignore it still work. */
  failure: { at: string; message: string } | null;
}

export interface DoctorDeps {
  config: VoiceInboxConfig;
  repoRoot: string;
  pushStorageDir?: string;
  spawnFn?: typeof spawn;
  cardSpawnFn?: typeof spawn;
  now?: () => Date;
}

// --- Paths -----------------------------------------------------------------------

function resolveStorageDir(deps: DoctorDeps): string {
  return deps.pushStorageDir ?? voiceInboxDir();
}

export function doctorLockPath(deps: DoctorDeps): string {
  return join(resolveStorageDir(deps), 'doctor-run.json');
}

export function doctorScriptPath(repoRoot: string): string {
  return join(repoRoot, 'pa', 'scripts', 'doctor', 'doctor.sh');
}

export function doctorFailurePath(deps: DoctorDeps): string {
  return join(resolveStorageDir(deps), 'doctor-failure.json');
}

export function doctorRunLogPath(deps: DoctorDeps): string {
  return join(resolveStorageDir(deps), 'doctor-last-run.log');
}

/** The shell the engine runs under. The engine is a bash script, so it must
 *  reach a real bash, never the WSL stub that can sit first on a Windows PATH.
 *  PA_BASH wins, then Git for Windows' bash, then plain `bash`. */
export function doctorBashCommand(): string {
  const pinned = process.env.PA_BASH?.trim();
  if (pinned) return pinned;
  if (process.platform === 'win32') {
    const candidates = [
      join(process.env.ProgramFiles ?? 'C:/Program Files', 'Git', 'usr', 'bin', 'bash.exe'),
      'D:/Program Files/Git/usr/bin/bash.exe',
      'C:/Program Files/Git/usr/bin/bash.exe',
    ];
    for (const c of candidates) {
      try { if (existsSync(c)) return c; } catch {}
    }
  }
  return 'bash';
}

export function doctorReportDir(repoRoot: string): string {
  return join(repoRoot, 'scratch', 'doctor');
}

export function taskCompletePath(repoRoot: string): string {
  return join(repoRoot, 'projects', 'voice-inbox', 'scripts', 'task_complete.py');
}

// --- Lock file I/O ---------------------------------------------------------------

interface DoctorLockFile {
  startedAt: string;
  reportDir: string;
}

/** Read the lock file without staleness check (the watcher needs raw access to
 *  detect the 45-min timeout case). */
function readLockRaw(deps: DoctorDeps): DoctorLockFile | null {
  try {
    const raw = readFileSync(doctorLockPath(deps), 'utf8');
    const parsed: unknown = JSON.parse(raw);
    if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) return null;
    const obj = parsed as Record<string, unknown>;
    if (typeof obj.startedAt !== 'string' || typeof obj.reportDir !== 'string') return null;
    if (Number.isNaN(Date.parse(obj.startedAt))) return null;
    return { startedAt: obj.startedAt, reportDir: obj.reportDir };
  } catch {
    return null;
  }
}

/** Read the lock only if it exists and is fresh (not stale — younger than 45 min). */
function readLock(deps: DoctorDeps, now: () => Date): DoctorLockFile | null {
  const lock = readLockRaw(deps);
  if (!lock) return null;
  const startedMs = Date.parse(lock.startedAt);
  if (now().getTime() - startedMs > LOCK_STALE_MS) return null;
  return lock;
}

function writeLock(deps: DoctorDeps, now: () => Date): void {
  const dir = dirname(doctorLockPath(deps));
  mkdirSync(dir, { recursive: true });
  const lock: DoctorLockFile = {
    startedAt: now().toISOString(),
    reportDir: doctorReportDir(deps.repoRoot),
  };
  writeFileSync(doctorLockPath(deps), JSON.stringify(lock), 'utf8');
}

function clearLock(deps: DoctorDeps): void {
  try { rmSync(doctorLockPath(deps), { force: true }); } catch {}
}

function readFailure(deps: DoctorDeps): { at: string; message: string } | null {
  try {
    const parsed: unknown = JSON.parse(readFileSync(doctorFailurePath(deps), 'utf8'));
    if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) return null;
    const o = parsed as Record<string, unknown>;
    if (typeof o.at !== 'string' || typeof o.message !== 'string') return null;
    return { at: o.at, message: o.message };
  } catch {
    return null;
  }
}

function clearFailure(deps: DoctorDeps): void {
  try { rmSync(doctorFailurePath(deps), { force: true }); } catch {}
}

/** A run that ended without a report: record the plain reason (status endpoint)
 *  and tell the operator through the inbox card. Never silent. */
function failRun(deps: DoctorDeps, now: () => Date, reason: string): void {
  clearLock(deps);
  const message = `Doctor couldn't run: ${reason}`;
  try {
    mkdirSync(dirname(doctorFailurePath(deps)), { recursive: true });
    writeFileSync(doctorFailurePath(deps), JSON.stringify({ at: now().toISOString(), message }), 'utf8');
  } catch {}
  spawnDoctorCard(deps, VERDICT_SHORT.BLOCKED, message, CARD_TITLE_FAILED);
}

// --- Report parsing --------------------------------------------------------------

/** Newest report-*.md first (mtime, then name tiebreak) — a mid-write newest
 *  report must never hide an older finished one, so callers walk the list
 *  until one parses. */
function listReportsNewestFirst(reportDir: string): string[] {
  try {
    const entries = readdirSync(reportDir);
    const reports = entries
      .filter(f => f.startsWith(REPORT_PREFIX) && f.endsWith(REPORT_SUFFIX));
    const withMtime: { path: string; mtimeMs: number }[] = [];
    for (const f of reports) {
      const path = join(reportDir, f);
      try {
        withMtime.push({ path, mtimeMs: statSync(path).mtimeMs });
      } catch {
        /* vanished between readdir and stat — skip */
      }
    }
    withMtime.sort((a, b) => b.mtimeMs - a.mtimeMs || b.path.localeCompare(a.path));
    return withMtime.map(r => r.path);
  } catch {
    return [];
  }
}

function parseReport(content: string, mtimeMs: number): DoctorReport | null {
  const lines = content.split('\n');

  let verdictLine: string | null = null;
  for (let i = lines.length - 1; i >= 0; i--) {
    if (lines[i].startsWith('VERDICT:')) {
      verdictLine = lines[i];
      break;
    }
  }
  if (!verdictLine) return null;

  const match = verdictLine.match(VERDICT_PATTERN);
  if (!match) return null;
  const key = match[1] as DoctorVerdict;

  let inSummary = false;
  const parts: string[] = [];
  for (const line of lines) {
    if (line.startsWith('## PLAIN SUMMARY')) {
      inSummary = true;
      continue;
    }
    if (inSummary) {
      if (line.startsWith('## ') || line.startsWith('VERDICT:')) break;
      parts.push(line);
    }
  }
  const plainSummary = parts.join('\n').trim();

  // verdict goes out as the VERDICT line verbatim — the PWA regex extracts
  // the word itself ("VERDICT: DEGRADED — …" → DEGRADED).
  return { finishedAt: new Date(mtimeMs).toISOString(), verdict: verdictLine, key, plainSummary };
}

/** Read the newest report-*.md in the report dir that PARSES, newest first.
 *  When minMtime is set, only reports written at/after that instant are
 *  considered (used by the watcher to reject a stale report from a prior run). */
function readNewestReport(reportDir: string, minMtime?: number): DoctorReport | null {
  for (const reportPath of listReportsNewestFirst(reportDir)) {
    try {
      const stat = statSync(reportPath);
      if (minMtime !== undefined && stat.mtimeMs < minMtime) continue;
      const content = readFileSync(reportPath, 'utf8');
      const parsed = parseReport(content, stat.mtimeMs);
      if (parsed !== null) return parsed;
    } catch {
      /* unreadable — try the next older report */
    }
  }
  return null;
}

// --- Status -----------------------------------------------------------------------

function buildDoctorStatus(deps: DoctorDeps, now: () => Date): DoctorStatus {
  const lock = readLock(deps, now);
  const reportDir = lock?.reportDir ?? doctorReportDir(deps.repoRoot);
  const lastRun = readNewestReport(reportDir);

  if (lock) {
    return { ok: true, running: true, startedAt: lock.startedAt, lastRun, failure: null };
  }
  // A failure only counts while no report is newer than it.
  let failure = readFailure(deps);
  if (failure && lastRun && Date.parse(lastRun.finishedAt) >= Date.parse(failure.at)) failure = null;
  return { ok: true, running: false, startedAt: null, lastRun, failure };
}

// --- Card delivery ---------------------------------------------------------------

const VERDICT_SHORT: Record<DoctorVerdict, string> = {
  HEALTHY: 'All clear',
  FIXED: 'Fixed automatically',
  DEGRADED: 'Needs your decision',
  BLOCKED: 'Could not finish',
};

const CARD_TITLE_OK = 'Doctor finished — what it found';
const CARD_TITLE_FAILED = "Doctor couldn't run";

function spawnDoctorCard(deps: DoctorDeps, short: string, long: string, title: string = CARD_TITLE_OK): void {
  const cardSpawn = deps.cardSpawnFn ?? spawn;
  const script = taskCompletePath(deps.repoRoot);
  const args = [
    script,
    '--create',
    '--skill', 'doctor',
    '--title', title,
    '--short', short,
    '--long', long,
    '--home-topic', deps.config.inboxTopic,
    '--quiet',
  ];
  const opts: SpawnOptions = {
    cwd: deps.repoRoot,
    windowsHide: true,
    detached: true,
    stdio: ['ignore', 'ignore', 'ignore'],
    // No shell: node joins argv with spaces under shell:true, splitting the
    // space-containing repo path (2026-11-07 recheck: no card was ever created).
    shell: false,
  };
  try {
    // The shared resolver honours PA_PYTHON/PYTHON (like auth-callback.ts) and
    // never returns a bare Store alias on this platform.
    const pythonCmd = resolvePythonCommand();
    const child = cardSpawn(pythonCmd, args, opts);
    child.on('error', () => {});
    try { child.unref(); } catch {}
  } catch {}
}

// --- Watcher (singleton) ---------------------------------------------------------

let watcherTimer: ReturnType<typeof setInterval> | null = null;
let watcherDeps: DoctorDeps | null = null;

export function __resetDoctorForTests(): void {
  if (watcherTimer !== null) {
    clearInterval(watcherTimer);
    watcherTimer = null;
  }
  watcherDeps = null;
}

/** Exported for direct testing of the watcher tick. */
export function _checkDoctorRun(deps: DoctorDeps, now: () => Date): void {
  checkDoctorRun(deps, now);
}

/** One watcher tick: check for a completed doctor run.
 *
 *  While a lock exists and is fresh, poll the report dir. When a report with
 *  a VERDICT line appears, deliver a card and clear the lock. A lock file that
 *  exists but no longer parses is a crashed run — clear it and tell the
 *  operator instead of spinning silently forever. If the lock is older than
 *  45 min with no report, deliver a timeout card and clear the lock. */
function checkDoctorRun(deps: DoctorDeps, now: () => Date): void {
  const lock = readLockRaw(deps);
  if (!lock) {
    if (existsSync(doctorLockPath(deps))) {
      // Lock file exists but is corrupt — the run that wrote it is gone.
      failRun(deps, now, 'the check stopped unexpectedly before it could finish. Please try again.');
    }
    return;
  }

  const startedMs = Date.parse(lock.startedAt);

  // 5 s slack: the engine can write its report inside the lock's own second,
  // and filesystem mtimes are second-granular on some paths.
  const report = readNewestReport(lock.reportDir, startedMs - 5000);
  if (report) {
    clearLock(deps);
    clearFailure(deps);
    spawnDoctorCard(deps, VERDICT_SHORT[report.key], report.plainSummary);
    return;
  }

  if (now().getTime() - startedMs > LOCK_STALE_MS) {
    failRun(deps, now, 'the check ran for longer than 45 minutes without finishing. Please try again.');
  }
}

export function startDoctorWatcher(deps: DoctorDeps): void {
  if (watcherTimer !== null) return;
  watcherDeps = deps;

  const now = deps.now ?? (() => new Date());
  watcherTimer = setInterval(() => {
    if (watcherDeps) _checkDoctorRun(watcherDeps, now);
  }, WATCHER_INTERVAL_MS);
  watcherTimer.unref();
}

export function stopDoctorWatcher(): void {
  if (watcherTimer !== null) {
    clearInterval(watcherTimer);
    watcherTimer = null;
  }
  watcherDeps = null;
}

// --- Handlers --------------------------------------------------------------------

/**
 * Handle POST /api/v1/doctor/run.
 *
 * If doctor.sh does not exist, 503 {error:"doctor-not-installed"} (writes nothing).
 * If a fresh single-flight lock exists, 409 {running:true, startedAt}.
 * Otherwise, writes the lock, spawns doctor.sh detached, and returns 202. */
export async function handleDoctorRun(
  deps: DoctorDeps,
  ctx: { tenant_id: string },
): Promise<DoctorResponse> {
  void ctx;
  const now = deps.now ?? (() => new Date());

  const script = doctorScriptPath(deps.repoRoot);
  if (!existsSync(script)) {
    return { status: 503, body: { error: 'doctor-not-installed' } };
  }

  const existing = readLock(deps, now);
  if (existing !== null) {
    return { status: 409, body: { running: true, startedAt: existing.startedAt } };
  }

  const reportDir = doctorReportDir(deps.repoRoot);
  mkdirSync(reportDir, { recursive: true });

  writeLock(deps, now);
  const startedAt = now().toISOString();

  const spawnImpl = deps.spawnFn ?? spawn;

  // --- PATH fix for coreutils (doctor PATH defect, 2026-12-01) ---
  // When the resolved bash path is absolute (Git for Windows, PA_BASH, or
  // the candidates), prepend that bash's directory to the child process PATH
  // so coreutils (dirname, mkdir, sed, tr, date, mv) are on PATH.  On
  // Windows process.env keys are case-insensitive; find the exact PATH key
  // name and reuse it — do not create a second key differing only by case.
  const spawnEnv: NodeJS.ProcessEnv = { ...process.env };
  if (process.platform === 'win32') {
    const pathKey = Object.keys(process.env).find(k => k.toLowerCase() === 'path');
    const bashCmd = doctorBashCommand();
    if (pathKey && bashCmd !== 'bash') {
      const bashDir = dirname(bashCmd);
      const existingPath = process.env[pathKey];
      spawnEnv[pathKey] = `${bashDir};${existingPath}`;
    }
  }
  // ------------------------------------------------------------

  // Run bash DIRECTLY (no shell:true). With shell:true node joins argv with
  // bare spaces, so the repo path "C:/example repo/..." was split at the
  // space and bash died on "C:/example", silently (stdio ignored, lock left
  // behind). 2026-11-07 root cause: no report was written after 2026-10-26.
  const args = [script, '--app-json', '--report-dir', reportDir];
  // stderr goes to a log file so a dead run is diagnosable; fail-open.
  let errFd: number | null = null;
  try {
    mkdirSync(dirname(doctorRunLogPath(deps)), { recursive: true });
    errFd = openSync(doctorRunLogPath(deps), 'w');
  } catch { errFd = null; }
  clearFailure(deps);
  const opts: SpawnOptions = {
    cwd: deps.repoRoot,
    windowsHide: true,
    detached: true,
    stdio: ['ignore', 'ignore', errFd ?? 'ignore'],
    shell: false,
    env: spawnEnv,
  };

  let child: ChildProcess;
  try {
    child = spawnImpl(doctorBashCommand(), args, opts);
  } catch {
    if (errFd !== null) { try { closeSync(errFd); } catch {} }
    clearLock(deps);
    return { status: 503, body: { error: 'doctor-not-installed' } };
  }
  if (errFd !== null) { try { closeSync(errFd); } catch {} }

  child.on('error', () => {
    // Spawn failed asynchronously (e.g. bash missing): the run never started.
    // Free the lock and tell the operator rather than waiting out 45 minutes.
    failRun(deps, now, 'the health check could not be started on this computer. Please try again.');
  });
  child.on('exit', (code: number | null) => {
    // The engine is done. A report is delivered by the normal tick; if the
    // lock is still held after it, the run produced nothing: say so.
    if (readLockRaw(deps) === null) return;
    checkDoctorRun(deps, now);
    if (readLockRaw(deps) === null) return;
    failRun(
      deps,
      now,
      code === 0 || code === null
        ? 'the check finished but did not leave a result. Please try again.'
        : 'the check stopped partway through. Please try again.',
    );
  });
  try { child.unref(); } catch {}

  // Re-arm the watcher: the engine can outlive a single tick's interest and the
  // watcher is idempotent, so arming here covers hosts that never called
  // startDoctorWatcher at boot.
  startDoctorWatcher(deps);

  return { status: 202, body: { ok: true, startedAt } };
}

/**
 * Handle GET /api/v1/doctor/status.
 *
 * Reads the lock (for running/startedAt) and the newest report-*.md in the
 * report dir (for lastRun). Bearer-gated by the router before reaching here. */
export function handleDoctorStatus(deps: DoctorDeps): DoctorResponse {
  const now = deps.now ?? (() => new Date());
  return { status: 200, body: buildDoctorStatus(deps, now) };
}
