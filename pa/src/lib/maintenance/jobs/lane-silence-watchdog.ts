/**
 * lane-silence-watchdog — durable silence detector for DETACHED free-stack
 * lanes (operator directive 2026-10-25).
 *
 * The 24 Oct 2026 stall: a lane launch died having written ZERO bytes to
 * `lane.status` and nobody noticed for ~18 h; separately, the worker quota
 * files went 14 h stale when the scheduler itself died. Both are silent
 * failures of a detached process — the calling session has no handle on it,
 * so only a declared maintenance job can see them.
 *
 * Three checks, each independently guarded (one check faulting never blinds
 * the other two):
 *
 *  (a) LAUNCH SILENCE + DEAD RUNNERS (`launch-silent`): `launch-lane.ps1` and,
 *      since 2026-11-09, the runners themselves (`lane.sh`/`lane-v2.sh`
 *      self-register; `QUEUE DONE` marks the record 'done', terminal) record
 *      every detached launch into `paHome()/lane-launches.json` (state 'pending',
 *      the status-file line count at launch time). A pending record whose
 *      status file has gained a line is 'healthy' — no ping. A pending record
 *      still sitting at (or below) its launch-time line count 10+ min after
 *      `launchedAt` is SILENT: the recorded pid is killed and the lane is
 *      relaunched (up to MAX_RELAUNCH_COUNT attempts, one System-surface
 *      attention record each); after the third attempt the record becomes
 *      'exhausted_retries' and its record says so. A relaunch that THROWS
 *      leaves the record pending (the next pass retries) — it never escapes
 *      the job. A record whose bound `laneTaskId` is a vi- task in a TERMINAL
 *      ledger state is marked 'done' and never relaunched — the operator
 *      ended the task (2026-11-11 operator ruling, second recurrence of the
 *      infra junk-thread class); tt- ids are not in the vi ledger and keep
 *      the current relaunch behavior.
 *
 *  (b) INCOMPLETE WAVE (`incomplete-wave-silent`): for every status file (the
 *      two known lane-log locations plus every non-exhausted launch record's
 *      statusFile) whose LAST non-empty line is not the lane's completion
 *      line (`QUEUE DONE …`, bare or with the log's `HH:MM:SS` prefix —
 *      see isQueueDoneLine), a file untouched for 60+ min means a wave was
 *      left unfinished. One `notifyUser` per status file (dedup instance =
 *      the path).
 *
 *  (c) QUOTA FRESHNESS (`quota-state-stale`): per-worker quota state files
 *      carry their own `at` timestamp + `source`. 'provider-api' and
 *      'estimate' may be 60 min old, 'stream' 7 days; 'none' is exempt. An
 *      unparseable `at` is skipped, never read as infinitely stale (NaN
 *      comparisons are always false in the wrong direction). All stale
 *      workers are reported in ONE message.
 *
 * Everything the job touches — clock, filesystem, process liveness/kill, the
 * relaunch spawn, quota reads, the notifyUser surface, the terminal-task
 * ledger seam and the System-surface infra-alerts store — is injectable via
 * LaneSilenceWatchdogDeps, so the whole job is testable with no real lane, no
 * real process and no real send. `run()` always uses `ctx.now` (never
 * `Date.now()`); nothing here ever throws to the maintenance runner.
 *
 * Relaunch/exhaustion/stopped notices go to the System surface
 * (`~/.pa/infra-alerts.json`, the attention feed) — never to a minted inbox
 * thread (2026-11-11 operator ruling: the watchdog minted four separate inbox
 * conversations for one lane death; infra visibility lives on the System
 * surface only).
 *
 * `touched` counts what the pass ACTED on: pending records marked healthy,
 * relaunches, exhaustion markings, lanes stopped by an ended task, wave alerts
 * and the (single) quota alert. A quiet, healthy pass returns `touched: 0`
 * with the per-check counts in `detail`.
 *
 * Distinct from `lane-progress-watch` (ledger tasks + open promises, 30 min)
 * and `staleness-check` (file ages): this job owns the DETACHED-lane launch
 * and status-file lifecycle and is the only writer of lane-launches.json.
 */

import { execFile, execFileSync } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import {
  existsSync,
  mkdirSync,
  readFileSync,
  renameSync,
  statSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs';
import { basename, dirname, join } from 'node:path';
import { promisify } from 'node:util';
import { paHome } from '../../../paths.js';
import { isProcessAlive } from '../../../worker-pids.js';
import { killProcessTree } from '../../../process-tree.js';
import { log } from '../../log.js';
import { notifyUser } from '../../notify.js';
import { voiceInboxTerminalTaskIds } from '../../voice-inbox-ledger.js';
import {
  infraAlertsPath,
  readInfraAlerts,
  pruneInfraAlerts,
  writeInfraAlerts,
  type InfraAlertRecord,
} from './async-escalation-router.js';
import {
  readQuotaStates as readQuotaStateFiles,
  type QuotaStateFile,
} from '../../model-router/quota-headroom.js';
import { walkUpToRepoRoot } from '../../git-root.js';
import type { MaintenanceJob, MaintenanceJobContext, MaintenanceJobResult } from '../types.js';

const MODULE = 'lane-silence-watchdog';
const MINUTE = 60_000;

/** Check (a): a launch that has gained no status line after this long is dead. */
export const LANE_SILENCE_LIMIT_MS = 10 * MINUTE;
/** Check (b): a status file untouched this long with an unfinished wave is stalled. */
export const WAVE_STALL_LIMIT_MS = 60 * MINUTE;
/** Check (b): run log mtime within this window means the run is alive. */
export const RUN_LOG_ALIVE_MS = 15 * MINUTE;
/** Check (a): relaunch attempts before a launch is declared exhausted. */
export const MAX_RELAUNCH_COUNT = 3;
/** Check (a): a registered run whose pid is dead is only judged dead this long after
 *  `launchedAt` (the launcher records its own row a moment after the runner starts). */
export const DEAD_PID_GRACE_MS = 2 * MINUTE;
/** A live pid whose process started more than this after the record's `launchedAt` is NOT the
 *  recorded run (the runner registers itself AFTER it starts, a watchdog relaunch stamps `now`
 *  before the new process exists): the pid was recycled by an unrelated process (after a reboot). */
export const PID_START_SLACK_MS = 5 * MINUTE;

/** Repo root resolved from this module's own location — never process.cwd()
 *  (a Task-Scheduler launcher's cwd is System32) and never a machine literal.
 *  `walkUpToRepoRoot` is the sync, git-free resolver (pa/package.json walk-up);
 *  null degrades each consumer the safe way named below. */
const LANE_REPO_ROOT: string | null = (() => {
  try {
    return walkUpToRepoRoot(__dirname).replace(/\\/g, '/');
  } catch {
    return null;
  }
})();

/** The status dir `launch-lane.ps1` uses when it is not told another (`-LogDir`).
 *  An empty constant never equals a real logDir, so a relaunch always passes
 *  `-LogDir` explicitly — strictly safer than a wrong default. */
const LAUNCHER_DEFAULT_LOG_DIR = LANE_REPO_ROOT ? `${LANE_REPO_ROOT}/scratch/urb-logs` : '';

/** Status files every lane is expected to write (spec §2 check b). An empty
 *  list means check (b) guards only launch-record statusFiles — no blind
 *  literals. */
export const DEFAULT_STATUS_FILES: readonly string[] = LANE_REPO_ROOT
  ? [
      `${LANE_REPO_ROOT}/scratch/urb-logs/lane.status`,
      `${LANE_REPO_ROOT}/scratch/lane-logs/lane.status`,
    ]
  : [];

export const CHECK_LAUNCH = 'launch-silent';
export const CHECK_WAVE = 'incomplete-wave-silent';
export const CHECK_QUOTA = 'quota-state-stale';

/** Per-source freshness limits (spec §2 check c). 'none' is exempt. */
export const QUOTA_FRESHNESS_LIMITS_MS: Record<QuotaStateFile['source'], number> = {
  'provider-api': 60 * MINUTE,
  estimate: 60 * MINUTE,
  stream: 7 * 24 * 60 * MINUTE,
  none: 0,
};

/** `launch-lane.ps1` lives in the repo this job is compiled into; the root is
 *  derived via `walkUpToRepoRoot(__dirname)` — null yields a safe degraded
 *  empty path (the relaunch execFile throws inside `defaultRelaunch`, caught
 *  at the call site: the record stays pending and the warn is loud). */
const LAUNCH_LANE_SCRIPT = LANE_REPO_ROOT
  ? `${LANE_REPO_ROOT}/pa/scripts/free-stack/launch-lane.ps1`
  : '';

/** Windows PowerShell 5.1, matching the rest of the repo's Windows spawns. */
const POWERSHELL_EXE = process.env.WINDIR
  ? `${process.env.WINDIR}\\System32\\WindowsPowerShell\\v1.0\\powershell.exe`
  : 'powershell.exe';

/**
 * One recorded detached launch, written by `launch-lane.ps1` and mutated by
 * check (a). `initialLines` is the status file's line count at launch time
 * (the ps1's Get-Content|Measure-Object semantics) — a launch is only
 * "healthy" once the file has GROWN past it.
 */
export interface LaneLaunchRecord {
  label: string;
  briefs: string;
  queue: string;
  pid: number;
  statusFile: string;
  initialLines: number;
  launchedAt: string;
  relaunchCount: number;
  /** 'done' = the runner reached QUEUE DONE (terminal, never relaunched);
   *  'exhausted_retries' = given up; 'cancelled' = the runner was stopped by a signal.
   *  All three are terminal. */
  state: 'pending' | 'healthy' | 'done' | 'exhausted_retries' | 'cancelled';
  /** The voice task the run's progress posts into; a relaunch reuses it. */
  laneTaskId?: string;
  conversationId?: string;
  finishedAt?: string;
}

/** What the relaunch seam is asked to run (the ps1's own parameter set). */
export interface LaneRelaunchRequest {
  briefs: string;
  queue: string;
  label: string;
  /** The recorded voice task id (omitted when the record has none): the relaunch keeps the SAME operator turn. */
  laneTaskId?: string;
  /** Status/log dir of the original run, passed only when it is not the launcher's default. */
  logDir?: string;
  /** Skip the briefs the dead run already completed (launcher `-Resume` -> runner LANE_RESUME=1). */
  resume?: boolean;
}

/** Structural view of `NotifyOpts` (that type is not exported by notify.ts,
 *  and TS structural typing accepts this shape at the call site). */
export interface LaneAlertOpts {
  dedupKey?: string;
  dedupInstance?: string;
  severity?: 'info' | 'warn' | 'error';
}

/**
 * Every external effect, injectable. All fields optional: a caller (or a test)
 * names only what it cares about and `defaultLaneSilenceDeps()` supplies the
 * rest. Keep this to plain I/O primitives — no domain helpers here, or a test
 * fake stops being ~10 lines.
 */
export interface LaneSilenceWatchdogDeps {
  /** Fallback clock when `runLaneSilenceWatchdog` is called without nowMs.
   *  `run()` always passes `ctx.now` instead. */
  now?: () => number;
  launchesFile?: () => string;
  statusFiles?: () => readonly string[];
  exists?: (path: string) => boolean;
  /** File text, or null when missing/unreadable — never throws. */
  readText?: (path: string) => string | null;
  /** mtime in ms, 0 when missing/unreadable. */
  mtimeMs?: (path: string) => number;
  /** Atomic write of lane-launches.json (temp sibling + rename). */
  writeText?: (path: string, text: string) => void;
  isPidAlive?: (pid: number) => boolean;
  /** Process start time (epoch ms) of a LIVE pid, or null when unknown/unavailable. Guards pid recycling:
   *  after a reboot an unrelated process can hold the dead lane's pid and read as "alive". Optional. */
  pidStartMs?: (pid: number) => number | null;
  killPid?: (pid: number) => boolean;
  /** Relaunch one lane; resolves the NEW bash pid, throws on failure. */
  relaunch?: (req: LaneRelaunchRequest) => Promise<number>;
  readQuotaStates?: () => Promise<Record<string, QuotaStateFile>>;
  notifyUser?: (subject: string, body: string, opts?: LaneAlertOpts) => Promise<unknown>;
  /** The terminal vi- task ids among `taskIds` (voice-inbox ledger). A lane whose
   *  bound task is terminal is marked done, never relaunched. Throws fail OPEN:
   *  the record is treated as not-terminal (current relaunch behavior). */
  terminalTaskIds?: (taskIds: readonly string[]) => Set<string>;
  log?: (level: 'debug' | 'info' | 'warn' | 'error', message: string, ctx?: Record<string, unknown>) => void;
  /** For check (b): directory of a status file's lane log dir (where run-*.log lives). */
  statusFileLogDir?: (statusFilePath: string) => string;
  /** For check (b): mtime of a run log file, 0 when missing/unreadable. */
  runLogMtimeMs?: (path: string) => number;
}

type ResolvedDeps = { [K in keyof LaneSilenceWatchdogDeps]-?: NonNullable<LaneSilenceWatchdogDeps[K]> };

/** `paHome()/lane-launches.json` — resolved at CALL time (PA_HOME is a
 *  per-test/per-process override; never capture it at import time). */
export function laneLaunchesPath(): string {
  return join(paHome(), 'lane-launches.json');
}

/** Launches file → `{ [label]: LaneLaunchRecord }`. Tolerant by contract:
 *  a missing file reads as `{}` with no complaint; a corrupt one reads as `{}`
 *  plus a warning and is then LEFT UNTOUCHED (nothing to rewrite means no
 *  rewrite, so a corrupt file is never overwritten with an empty object). */
function readLaunches(path: string, d: ResolvedDeps): {
  records: Record<string, LaneLaunchRecord>;
  corrupt: boolean;
} {
  let text: string | null;
  try {
    text = d.readText(path);
  } catch (err) {
    d.log('warn', 'lane-launches.json could not be read; treating as empty', {
      path,
      error: err instanceof Error ? err.message : String(err),
    });
    return { records: {}, corrupt: true };
  }
  if (text === null || text.trim() === '') return { records: {}, corrupt: false };
  // A hand-written/PS-5.1-written file may carry a UTF-8 BOM; JSON.parse
  // rejects it as a leading character, which would read as "corrupt" and
  // silently blind the whole launch check.
  const body = text.replace(/^\uFEFF/, '');
  try {
    const parsed: unknown = JSON.parse(body);
    if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) {
      d.log('warn', 'lane-launches.json is not a JSON object; treating as empty (left untouched)', { path });
      return { records: {}, corrupt: true };
    }
    return { records: parsed as Record<string, LaneLaunchRecord>, corrupt: false };
  } catch (err) {
    d.log('warn', 'lane-launches.json is corrupt; treating as empty (left untouched)', {
      path,
      error: err instanceof Error ? err.message : String(err),
    });
    return { records: {}, corrupt: true };
  }
}

/** Line count with the ps1's `(Get-Content | Measure-Object).Count`
 *  semantics: a trailing newline does not add a line, blank lines in the
 *  middle do, an empty/missing file is 0. */
function statusLineCount(text: string | null): number {
  if (text === null || text === '') return 0;
  const lines = text.split(/\r?\n/);
  if (lines.length > 0 && lines[lines.length - 1] === '') lines.pop();
  return lines.length;
}

/** Last non-blank line, trimmed — the lane's current verdict line. */
function lastNonEmptyLine(text: string | null): string | undefined {
  if (text === null) return undefined;
  const lines = text.split(/\r?\n/).map((l) => l.trim()).filter((l) => l !== '');
  return lines.length === 0 ? undefined : lines[lines.length - 1];
}

/**
 * Is this the lane's completion line?
 *
 * The spec says "the last non-empty line starts with `QUEUE DONE`", but the
 * lane log's own lines are timestamp-prefixed (`22:29:16 QUEUE DONE
 * plans/foo/queue.txt` — every real occurrence in
 * scratch/urb-logs/lane.status looks like this), and the spec's own
 * acceptance case for the completed wave (brief §6 test 6) uses exactly that
 * timestamped form. A literal `startsWith` therefore matches nothing in
 * production and would page on every completed wave, forever. So accept both:
 * the bare form and the timestamped form (an optional leading `HH:MM:SS`).
 */
function isQueueDoneLine(line: string): boolean {
  return /^(?:\d{1,2}:\d{2}:\d{2}\s+)?QUEUE DONE/.test(line);
}

/**
 * Parse a START line from lane.status to extract brief and tag.
 * Expected format: `[HH:MM:SS ]START <brief> (<cli> <model>) ...`
 * Returns { brief, tag } where tag = cli-model with '/' and ':' replaced by '__'.
 */
function parseStartLine(line: string): { brief: string; tag: string } | null {
  // Strip optional timestamp prefix
  const withoutTimestamp = line.replace(/^\d{1,2}:\d{2}:\d{2}\s+/, '');
  const startMatch = withoutTimestamp.match(/^START\s+(\S+)\s+\((\S+)\s+(\S+)\)/);
  if (!startMatch) return null;
  const brief = startMatch[1];
  const cli = startMatch[2];
  const model = startMatch[3];
  const cliPart = cli.split(':')[0];
  const modelPart = model;
  const tag = `${cliPart}-${modelPart}`.replace(/[\/:]/g, '__');
  return { brief, tag };
}

/**
 * Check if a line is a WAIT holding line.
 */
function isWaitHoldingLine(line: string): boolean {
  return /^(?:\d{1,2}:\d{2}:\d{2}\s+)?WAIT\s+.*\bholding\b/.test(line);
}

/**
 * Find the launch record matching a status file from the launches map.
 */
function findLaunchRecordForStatusFile(
  statusFile: string,
  launches: Record<string, LaneLaunchRecord>
): LaneLaunchRecord | undefined {
  for (const rec of Object.values(launches)) {
    if (rec === null || typeof rec !== 'object') continue;
    if (rec.statusFile === statusFile) return rec;
  }
  return undefined;
}

/** Is `pid` alive AND still the recorded run (not an unrelated process that recycled the pid)? */
function ownsLivePid(d: ResolvedDeps, pid: number, launchedMs: number): boolean {
  if (pid <= 0 || !d.isPidAlive(pid)) return false;
  const startMs = d.pidStartMs(pid);
  if (startMs !== null && Number.isFinite(startMs) && startMs > launchedMs + PID_START_SLACK_MS) return false;
  return true;
}

/** Does a `QUEUE DONE <queue>` status line name this record's queue (compared by file name, case-insensitive;
 *  a record with no queue recorded matches any line)? */
function queueDoneNamesQueue(line: string, queue: string): boolean {
  if (!queue) return true;
  const name = basename(queue.replace(/\\/g, '/')).toLowerCase();
  return name === '' || line.replace(/\\/g, '/').toLowerCase().includes(name);
}

function errorText(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

/** Relaunch through the ps1's own WMI launch path; stdout's last line is the
 *  new bash pid (the ps1 prints the pid and nothing else on stdout). */
async function defaultRelaunch(req: LaneRelaunchRequest): Promise<number> {
  const { stdout } = await promisify(execFile)(
    POWERSHELL_EXE,
    [
      '-NoProfile',
      '-NonInteractive',
      '-ExecutionPolicy',
      'Bypass',
      '-File',
      LAUNCH_LANE_SCRIPT,
      '-Briefs',
      req.briefs,
      '-Queue',
      req.queue,
      '-Label',
      req.label,
      ...(req.laneTaskId ? ['-LaneTaskId', req.laneTaskId] : []),
      ...(req.logDir ? ['-LogDir', req.logDir] : []),
      ...(req.resume ? ['-Resume'] : []),
    ],
    { windowsHide: true, timeout: 60_000 }
  );
  const lines = String(stdout ?? '')
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter((l) => l !== '');
  const raw = lines.length > 0 ? lines[lines.length - 1] : '';
  const pid = Number(raw);
  if (!Number.isInteger(pid) || pid <= 0) {
    throw new Error(`launch-lane.ps1 printed no pid (stdout: ${String(stdout ?? '').slice(0, 200)})`);
  }
  return pid;
}

/** Start time of a live Windows pid via one hidden PowerShell call; null on any failure (fail open:
 *  an unknown start time means "trust the pid-alive answer"). */
function processStartMs(pid: number): number | null {
  if (process.platform !== 'win32' || !Number.isInteger(pid) || pid <= 0) return null;
  try {
    const out = execFileSync(
      POWERSHELL_EXE,
      [
        '-NoProfile',
        '-NonInteractive',
        '-Command',
        `(Get-Process -Id ${pid} -ErrorAction Stop).StartTime.ToUniversalTime().ToString('o')`,
      ],
      { windowsHide: true, timeout: 15_000, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }
    );
    const ms = Date.parse(String(out).trim());
    return Number.isFinite(ms) ? ms : null;
  } catch {
    return null;
  }
}

export function defaultLaneSilenceDeps(): LaneSilenceWatchdogDeps {
  return {
    now: () => Date.now(),
    launchesFile: () => laneLaunchesPath(),
    statusFiles: () => DEFAULT_STATUS_FILES,
    exists: (path) => {
      try {
        return existsSync(path);
      } catch {
        return false;
      }
    },
    readText: (path) => {
      try {
        return readFileSync(path, 'utf8');
      } catch {
        return null;
      }
    },
    mtimeMs: (path) => {
      try {
        return statSync(path).mtimeMs;
      } catch {
        return 0;
      }
    },
    writeText: (path, text) => {
      mkdirSync(dirname(path), { recursive: true });
      const tmp = `${path}.${process.pid.toString(36)}-${randomBytes(3).toString('hex')}.tmp`;
      try {
        writeFileSync(tmp, text, 'utf8');
        renameSync(tmp, path);
      } catch (err) {
        try {
          unlinkSync(tmp);
        } catch {
          /* the tmp never existed, or is already gone */
        }
        throw err;
      }
    },
    isPidAlive: (pid) => isProcessAlive(pid),
    pidStartMs: (pid) => processStartMs(pid),
    killPid: (pid) => {
      try {
        killProcessTree(pid);
        return true;
      } catch {
        return false;
      }
    },
    relaunch: (req) => defaultRelaunch(req),
    readQuotaStates: () => readQuotaStateFiles(),
    notifyUser: (subject, body, opts) => notifyUser(subject, body, opts),
    terminalTaskIds: (taskIds) => voiceInboxTerminalTaskIds(taskIds),
    log: (level, message, ctx) => log(level, MODULE, message, ctx),
    statusFileLogDir: (statusFilePath) => dirname(statusFilePath),
    runLogMtimeMs: (path) => {
      try {
        return statSync(path).mtimeMs;
      } catch {
        return 0;
      }
    },
  };
}

/** Defaults, overridden field-by-field by anything the caller actually set.
 *  Explicit `undefined` values are ignored so a partially-built fake never
 *  erases a working default (`{ ...defaults, ...deps }` would). */
function resolveDeps(overrides?: LaneSilenceWatchdogDeps): ResolvedDeps {
  const base = defaultLaneSilenceDeps() as ResolvedDeps;
  if (!overrides) return base;
  const target = base as unknown as Record<string, unknown>;
  for (const key of Object.keys(overrides) as Array<keyof LaneSilenceWatchdogDeps>) {
    const value = overrides[key];
    if (value !== undefined) target[key] = value;
  }
  return base;
}

/** Write one lane-watchdog notice to the System-surface attention store
 *  (`~/.pa/infra-alerts.json`, the same primitives the async-escalation
 *  router uses — one writer, one reader format). Best-effort exactly like the
 *  old attention ping: a throw is logged (warn) and never aborts the sweep —
 *  the state change already happened and the remaining records still need
 *  judging. */
function writeLaneAlert(
  d: ResolvedDeps,
  now: number,
  key: string,
  subject: string,
  body: string,
  rec: LaneLaunchRecord
): void {
  try {
    const path = infraAlertsPath();
    const entries = pruneInfraAlerts(readInfraAlerts(path), now).entries;
    const record: InfraAlertRecord = {
      key,
      subject,
      body,
      refId: '',
      laneId: typeof rec.label === 'string' && rec.label ? rec.label : key,
      brief: '',
      taskId: typeof rec.laneTaskId === 'string' && rec.laneTaskId ? rec.laneTaskId : null,
      at: new Date(now).toISOString(),
    };
    entries[key] = record;
    writeInfraAlerts(path, entries);
  } catch (err) {
    d.log('warn', 'infra-alert write failed', { key, subject, error: errorText(err) });
  }
}

async function safeNotifyUser(
  d: ResolvedDeps,
  subject: string,
  body: string,
  opts: LaneAlertOpts
): Promise<boolean> {
  try {
    await d.notifyUser(subject, body, opts);
    return true;
  } catch (err) {
    d.log('warn', 'alert failed', { subject, dedupKey: opts.dedupKey, error: errorText(err) });
    return false;
  }
}

/**
 * One watchdog pass. `nowMs` is the pass clock (`ctx.now` from the job);
 * omit it only in tests/tools, where the injected `now()` (or the wall clock)
 * supplies it.
 */
export async function runLaneSilenceWatchdog(
  nowMs?: number,
  deps?: LaneSilenceWatchdogDeps
): Promise<MaintenanceJobResult> {
  const d = resolveDeps(deps);
  const now = nowMs ?? d.now();
  const detail: Record<string, unknown> = {};
  let touched = 0;

  // The launches file is read ONCE and shared by checks (a) and (b); a read
  // fault leaves `launches` empty so (b) still guards the default status files.
  let launches: Record<string, LaneLaunchRecord> = {};
  let launchesPath = '';
  let launchesCorrupt = false;
  try {
    launchesPath = d.launchesFile();
    const read = readLaunches(launchesPath, d);
    launches = read.records;
    launchesCorrupt = read.corrupt;
  } catch (err) {
    d.log('warn', 'could not resolve/read lane-launches.json', { error: errorText(err) });
  }

  // ---- Check (a): a pending launch that gained no line by now is dead; a registered
  // (pending/healthy) run whose pid is gone before QUEUE DONE is relaunched; a run that reached
  // QUEUE DONE is marked terminal. ----
  let pending = 0;
  let healthy = 0;
  let relaunched = 0;
  let exhausted = 0;
  let died = 0;
  let finished = 0;
  let stoppedByTask = 0;
  let launchesWritten = false;
  try {
    const changed = new Set<string>();
    for (const key of Object.keys(launches).sort()) {
      const rec = launches[key];
      if (rec === null || typeof rec !== 'object') continue;
      // 'done', 'exhausted_retries' and 'cancelled' are terminal: such a run is never relaunched.
      if (rec.state !== 'pending' && rec.state !== 'healthy') continue;
      // A lane whose bound vi- task is in a TERMINAL ledger state is dead by
      // operator decision: mark it done and never resurrect it (2026-11-11
      // ruling — the router-cost lane was relaunched 3x after its task was
      // cancelled). tt- ids are not in the vi ledger and keep the old
      // behavior. A ledger read failure fails OPEN: the record is treated as
      // not-terminal and judged as before.
      if (typeof rec.laneTaskId === 'string' && /^vi-/.test(rec.laneTaskId)) {
        let terminal = false;
        try {
          terminal = d.terminalTaskIds([rec.laneTaskId]).has(rec.laneTaskId);
        } catch (err) {
          d.log('warn', 'terminal-task check failed; treating the task as live (fail open)', {
            label: typeof rec.label === 'string' && rec.label ? rec.label : key,
            laneTaskId: rec.laneTaskId,
            error: errorText(err),
          });
        }
        if (terminal) {
          const stopLabel = typeof rec.label === 'string' && rec.label ? rec.label : key;
          rec.state = 'done';
          changed.add(key);
          stoppedByTask += 1;
          writeLaneAlert(
            d,
            now,
            `lane-watchdog:${stopLabel}:stopped`,
            'Background lane stopped: its task was ended by the operator',
            'The lane for task ' + rec.laneTaskId + ' was not relaunched — the task it served is finished. No action needed.',
            rec
          );
          continue;
        }
      }
      const isPending = rec.state === 'pending';
      if (isPending) pending += 1;
      const label = typeof rec.label === 'string' && rec.label ? rec.label : key;
      const statusFile = typeof rec.statusFile === 'string' ? rec.statusFile : '';
      const initialLines =
        typeof rec.initialLines === 'number' && Number.isFinite(rec.initialLines) ? rec.initialLines : 0;
      const statusText = statusFile && d.exists(statusFile) ? d.readText(statusFile) : null;
      const currentLines = statusLineCount(statusText);
      const grew = currentLines > initialLines;
      if (isPending && grew) {
        // The lane is writing status: it is alive, whatever it is doing.
        rec.state = 'healthy';
        changed.add(key);
        healthy += 1;
        continue;
      }
      const launchedMs = Date.parse(String(rec.launchedAt ?? ''));
      if (!Number.isFinite(launchedMs)) {
        d.log('warn', 'launch record has an unparseable launchedAt; leaving it as is', {
          label,
          launchedAt: rec.launchedAt,
        });
        continue;
      }
      const oldPid = typeof rec.pid === 'number' && Number.isFinite(rec.pid) ? rec.pid : 0;
      let mode: 'silent' | 'died';
      if (isPending) {
        if (now - launchedMs < LANE_SILENCE_LIMIT_MS) continue; // still inside the grace window
        mode = 'silent';
      } else {
        // healthy: the run proved itself alive once. QUEUE DONE as the last line of a status file that
        // grew since registration means it ended cleanly -> terminal. Otherwise a dead pid (reboot,
        // crash) is a death mid-queue, whatever the status file's line count says.
        const lastLine = lastNonEmptyLine(statusText);
        const pidLive = ownsLivePid(d, oldPid, launchedMs);
        // The status file is SHARED by every lane that uses the same log dir: a QUEUE DONE line only
        // closes THIS run when it names this run's queue, and only when the runner is gone (a live
        // run is still working, whatever another lane wrote last).
        if (
          grew &&
          !pidLive &&
          lastLine !== undefined &&
          isQueueDoneLine(lastLine) &&
          queueDoneNamesQueue(lastLine, typeof rec.queue === 'string' ? rec.queue : '')
        ) {
          rec.state = 'done';
          changed.add(key);
          finished += 1;
          continue;
        }
        // pid 0 (unknown) is never judged dead: nothing to compare against.
        if (oldPid <= 0 || pidLive) continue;
        if (now - launchedMs < DEAD_PID_GRACE_MS) continue;
        mode = 'died';
      }
      // pid 0 must never reach kill: process.kill(0, 0) probes the whole
      // process GROUP, so a missing pid would read as "alive" and be killed.
      if (mode === 'silent' && oldPid > 0 && ownsLivePid(d, oldPid, launchedMs)) {
        if (!d.killPid(oldPid)) {
          d.log('warn', 'could not kill the silent lane pid; relaunching anyway', { label, pid: oldPid });
        }
      }
      const relaunchCount =
        typeof rec.relaunchCount === 'number' && Number.isFinite(rec.relaunchCount) ? rec.relaunchCount : 0;
      if (relaunchCount >= MAX_RELAUNCH_COUNT) {
        rec.state = 'exhausted_retries';
        changed.add(key);
        exhausted += 1;
        // Fires once: the record is terminal and never re-enters the loop.
        writeLaneAlert(
          d,
          now,
          `lane-watchdog:${label}:exhausted`,
          'Lane launch failed · ' + label,
          mode === 'died'
            ? 'Lane process died and stayed down after 3 relaunch attempts.'
            : 'Lane launch failed to gain a line after 3 relaunch attempts.',
          rec
        );
        continue;
      }
      try {
        const logDir = dirname(statusFile).replace(/\\/g, '/');
        const newPid = await d.relaunch({
          briefs: typeof rec.briefs === 'string' ? rec.briefs : '',
          queue: typeof rec.queue === 'string' ? rec.queue : '',
          label,
          ...(typeof rec.laneTaskId === 'string' && rec.laneTaskId ? { laneTaskId: rec.laneTaskId } : {}),
          ...(statusFile && logDir !== LAUNCHER_DEFAULT_LOG_DIR ? { logDir } : {}),
          // a run that DIED mid-queue must not redo the briefs it already completed
          ...(mode === 'died' ? { resume: true } : {}),
        });
        rec.launchedAt = new Date(now).toISOString();
        rec.relaunchCount = relaunchCount + 1;
        rec.pid = newPid;
        if (mode === 'died') {
          // judge the new life afresh: pending until its status file grows past today's count
          rec.state = 'pending';
          rec.initialLines = currentLines;
          died += 1;
        }
        changed.add(key);
        relaunched += 1;
        // The body names the KILLED pid (the record's pre-relaunch pid) and
        // the attempt number just made (post-increment): "attempt 0/3" would
        // be nonsense, and so would the pid we just replaced. The key embeds
        // the just re-stamped launchedAt — unique per attempt, so each
        // relaunch alerts once and a re-run of the same pass is idempotent.
        writeLaneAlert(
          d,
          now,
          `lane-watchdog:${label}:relaunch:${rec.launchedAt}`,
          (mode === 'died' ? 'Lane died · relaunching ' : 'Lane launch silent · relaunching ') + label,
          mode === 'died'
            ? 'Lane process PID ' +
                oldPid +
                ' is gone before QUEUE DONE (reboot or crash). Relaunched (attempt ' +
                rec.relaunchCount +
                '/3), same operator turn.'
            : 'lane.status gained no lines within 10 min of launch. Killed PID ' +
                oldPid +
                ' and relaunched (attempt ' +
                rec.relaunchCount +
                '/3).',
          rec
        );
      } catch (err) {
        // Leave it as is: the next pass re-enters this branch (still silent/dead,
        // still under the relaunch cap) and tries again.
        d.log('warn', 'relaunch failed; launch record left as is', {
          label,
          error: errorText(err),
        });
      }
    }
    if (changed.size > 0) {
      try {
        // Merge onto a FRESH read: lane runners write this file too (self-registration, QUEUE DONE),
        // and a whole-map write of the pass-start snapshot would erase their changes made meanwhile.
        // Only the keys THIS pass changed are overlaid; an unreadable re-read aborts the write.
        const fresh = readLaunches(launchesPath, d);
        if (fresh.corrupt) {
          d.log('warn', 'lane-launches.json became unreadable before the write; not overwriting', {
            path: launchesPath,
          });
        } else {
          const merged: Record<string, LaneLaunchRecord> = { ...fresh.records };
          for (const k of changed) merged[k] = launches[k]!;
          d.writeText(launchesPath, `${JSON.stringify(merged, null, 2)}\n`);
          launchesWritten = true;
        }
      } catch (err) {
        d.log('warn', 'failed to persist lane-launches.json', {
          path: launchesPath,
          error: errorText(err),
        });
      }
    }
  } catch (err) {
    d.log('warn', `${CHECK_LAUNCH} check failed`, { error: errorText(err) });
  }
  touched += healthy + relaunched + exhausted + finished + stoppedByTask;
  detail[CHECK_LAUNCH] = {
    pending,
    healthy,
    relaunched,
    exhausted,
    died,
    finished,
    stoppedByTask,
    launchesFile: launchesPath,
    launchesCorrupt,
    launchesWritten,
  };

  // ---- Check (b): a status file silent 60+ min whose wave never finished. ----
  let waveAlerts = 0;
  const waveSilent: string[] = [];
  const statusFilesChecked: string[] = [];
  try {
    const paths = new Set<string>();
    for (const p of d.statusFiles()) if (typeof p === 'string' && p !== '') paths.add(p);
    for (const rec of Object.values(launches)) {
      if (rec === null || typeof rec !== 'object') continue;
      if (rec.state === 'exhausted_retries') continue;
      if (typeof rec.statusFile === 'string' && rec.statusFile !== '') paths.add(rec.statusFile);
    }
    for (const statusPath of [...paths].sort()) {
      const text = d.readText(statusPath);
      const lastLine = lastNonEmptyLine(text);
      if (lastLine === undefined) continue; // missing file, or a file with no non-empty line yet
      statusFilesChecked.push(statusPath);
      if (isQueueDoneLine(lastLine)) continue; // the wave finished

      // Check if last line is a START line (run in flight)
      const startParse = parseStartLine(lastLine);
      if (startParse) {
        // Derive the run log path from the status file's log dir
        const logDir = d.statusFileLogDir(statusPath);
        const runLogPath = join(logDir, `run-${startParse.brief}-${startParse.tag}.log`);
        const runLogMtime = d.runLogMtimeMs(runLogPath);
        if (runLogMtime > 0) {
          const runLogAgeMs = now - runLogMtime;
          if (runLogAgeMs <= RUN_LOG_ALIVE_MS) {
            // Run log is fresh - the run is alive and writing output; no alert
            continue;
          }
          // Run log exists but is stale - alert on hung run
          const fired = await safeNotifyUser(
            d,
            'Lane silent · run log stale 15+ min (hung run)',
            'Free-stack lane run log at ' +
              runLogPath +
              ' has been silent for ' +
              Math.round(runLogAgeMs / MINUTE) +
              ' minutes.\n\nLast status line: ' +
              lastLine,
            {
              dedupKey: 'lane-silence:hung-run',
              dedupInstance: statusPath,
              severity: 'warn',
            }
          );
          if (fired) {
            waveAlerts += 1;
            waveSilent.push(statusPath);
          }
          continue;
        }
        // Run log does not exist - fall back to status file mtime behavior
      }

      // Check if last line is a WAIT holding line
      if (isWaitHoldingLine(lastLine)) {
        const launchRec = findLaunchRecordForStatusFile(statusPath, launches);
        if (launchRec && typeof launchRec.pid === 'number' && launchRec.pid > 0 && d.isPidAlive(launchRec.pid)) {
          // Live pid holding for memory headroom - no alert
          continue;
        }
        // No launch record or dead pid - fall through to mtime check
      }

      // For any other last line (END, SKIP, RATELIMIT, EXHAUSTED, INCOMPLETE, HALT, START without run log, WAIT without live pid)
      // mtimeMs 0 is the deps contract's "missing/unreadable" value (the file
      // can vanish between the read above and the stat). No mtime is no
      // evidence of silence — skipping beats paging on a garbage 0 (which
      // would read as infinitely stale).
      const mtime = d.mtimeMs(statusPath);
      if (mtime <= 0) continue;
      const silenceMs = now - mtime;
      if (silenceMs < WAVE_STALL_LIMIT_MS) continue; // still moving
      const fired = await safeNotifyUser(
        d,
        'Lane silent · 60+ min with wave incomplete',
        'Free-stack lane status at ' +
          statusPath +
          ' has been silent for ' +
          Math.round(silenceMs / MINUTE) +
          ' minutes with wave incomplete.\n\nLast line: ' +
          lastLine,
        {
          dedupKey: 'lane-silence:incomplete-wave',
          dedupInstance: statusPath,
          severity: 'warn',
        }
      );
      if (fired) {
        waveAlerts += 1;
        waveSilent.push(statusPath);
      }
    }
  } catch (err) {
    d.log('warn', `${CHECK_WAVE} check failed`, { error: errorText(err) });
  }
  touched += waveAlerts;
  detail[CHECK_WAVE] = { statusFilesChecked, alerts: waveAlerts, silent: waveSilent };

  // ---- Check (c): a quota-state file past its source's freshness limit. ----
  interface StaleWorker {
    worker: string;
    source: QuotaStateFile['source'];
    ageMs: number;
    limitMs: number;
  }
  let quotaFilesChecked = 0;
  let quotaAlert = 0;
  const staleWorkers: StaleWorker[] = [];
  try {
    const states = await d.readQuotaStates();
    for (const key of Object.keys(states).sort()) {
      const file = states[key];
      if (file === null || typeof file !== 'object') continue;
      quotaFilesChecked += 1;
      const source = file.source;
      if (source === 'none') continue; // explicitly exempt
      const limitMs = QUOTA_FRESHNESS_LIMITS_MS[source];
      if (limitMs === undefined) continue; // unknown source — never freshness-exempt AND never guessed
      const atMs = Date.parse(String(file.at ?? ''));
      // An unparseable `at` is skipped: `now - NaN > limit` is false, so a
      // NaN never reads as stale, but skipping says so out loud.
      if (!Number.isFinite(atMs)) {
        d.log('warn', 'quota-state file has an unparseable `at`; skipping', { worker: key, at: file.at });
        continue;
      }
      const ageMs = now - atMs;
      if (ageMs <= limitMs) continue;
      staleWorkers.push({
        worker: typeof file.worker === 'string' && file.worker ? file.worker : key,
        source,
        ageMs,
        limitMs,
      });
    }
    if (staleWorkers.length > 0) {
      const subject = 'Quota state stale · ' + staleWorkers.map((w) => w.worker).join(', ');
      const body =
        'Quota-state file(s) exceeded freshness limits:\n' +
        staleWorkers
          .map(
            (w) =>
              '• ' +
              w.worker +
              ' (' +
              w.source +
              '): ' +
              Math.round(w.ageMs / MINUTE) +
              ' min old (limit: ' +
              Math.round(w.limitMs / MINUTE) +
              ' min)'
          )
          .join('\n') +
        '\n\nThe scheduler or quota-poll may be down.';
      const fired = await safeNotifyUser(d, subject, body, {
        dedupKey: 'quota-state-stale:' + staleWorkers.map((w) => w.worker).sort().join(','),
        severity: 'warn',
      });
      if (fired) quotaAlert = 1;
    }
  } catch (err) {
    d.log('warn', `${CHECK_QUOTA} check failed`, { error: errorText(err) });
  }
  touched += quotaAlert;
  detail[CHECK_QUOTA] = {
    filesChecked: quotaFilesChecked,
    stale: staleWorkers.map((w) => ({ worker: w.worker, source: w.source, ageMs: w.ageMs, limitMs: w.limitMs })),
    alerts: quotaAlert,
  };

  return { touched, detail };
}

export const laneSilenceWatchdogJob: MaintenanceJob = {
  name: 'lane-silence-watchdog',
  host: 'pa',
  everyMs: 2 * 60_000,
  description:
    'Silence watchdog for DETACHED free-stack lanes (operator directive 2026-10-25: a lane launch died writing ' +
    'zero log bytes and went unnoticed ~18 h; quota files went stale when the scheduler died). Every 2 min, three ' +
    'independent checks: (a) launch-silent — a pending lane-launches.json record (written by launch-lane.ps1 with ' +
    'the status file, its line count at launch time, the bash pid and launchedAt) whose status file has gained no ' +
    'line 10 min after launch has its pid killed and the lane relaunched (max 3 attempts; every relaunch/exhaustion ' +
    'notice is a System-surface attention record in ~/.pa/infra-alerts.json, never a minted inbox thread — 2026-11-11 ' +
    'operator ruling after the watchdog minted four separate conversations for one lane death; after that the record ' +
    'becomes exhausted_retries and its alert says so). A registered (healthy) record whose pid died before ' +
    'QUEUE DONE (reboot, crash) is relaunched the same way with its recorded task id — unless that task is a vi- id in a ' +
    'terminal ledger state: an ended task is never resurrected, the record is marked done and ONE System-surface alert ' +
    'says so (fail-open on ledger errors); runners self-register and mark ' +
    'their record done at QUEUE DONE. (b) incomplete-wave-silent — a lane.status ' +
    'file (the two known lane-log locations plus every live launch record s statusFile) whose LAST non-empty line ' +
    'is not QUEUE DONE and which has not been touched for 60 min pages once per file (dedup instance = the path). ' +
    '(c) quota-state-stale — every ~/.pa/quota-state/*.json past its source freshness limit (provider-api/estimate ' +
    '60 min, stream 7 days, none exempt) is reported in one message. Every check is independently guarded and the ' +
    'job never throws; it is the only writer of lane-launches.json. Non-destructive, sheddable.',
  destructive: false,
  shedWhenDegraded: true,
  targets: [],
  async run(ctx: MaintenanceJobContext): Promise<MaintenanceJobResult> {
    return runLaneSilenceWatchdog(ctx.now, {});
  },
};
