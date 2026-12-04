/**
 * lane-progress-watch — the durable 30-min "is anything on track" heartbeat
 * (operator directive 2026-10-14: "every half an hour scheduler wake up to
 * ensure things are on track" — a layer that survives any Claude session
 * dying).
 *
 * Two checks, both OBSERVE-ONLY; the only write this job ever makes outside
 * its own state file is a quiet voice-inbox card per finding (one per check
 * per UTC day):
 *
 *  1. Stalled lane tasks: voice-inbox ledger tasks sitting in a live-ish
 *     state (running/dispatched/routed/transcribing — `dispatched` is not in
 *     the live schema's CHECK set today but is kept in the IN list per the
 *     directive, so a future state rename cannot silently blind this check)
 *     with an `updated_at` older than PA_LANE_PROGRESS_STALL_MIN (default
 *     45). The ledger is opened READ-ONLY (openReadonly, the same helper the
 *     other ledger readers use) and never written. A task whose destination
 *     topic has an ACTIVE lane stall (topic-lane-health.json) is EXCLUDED —
 *     the bot's own lane watchdog already owns that stall, and this job only
 *     fires when nobody else is handling it.
 *
 *  2. Open promises with no live orchestrator: when ~/.claude/open-promises.json
 *     carries `status: "open"` entries, liveness is read from the
 *     per-writer observations JSONL (~/.pa/observations/*.jsonl, last line's
 *     `ts` per file, corrupt lines tolerated). If the newest observation is
 *     older than 2 h (or there is none at all — no observation evidence IS
 *     no live orchestrator) AND at least one open promise's `armed_via`
 *     mentions neither "condition-resume" nor "reminder" (only the ledger
 *     holds it — nothing durable will fire), the promise set is orphaned.
 *
 * Cards go out through task_complete.py --create --quiet (plain operator
 * language; no restart, no kill, no ledger write — this job only observes
 * and cards). Dedup state lives in ~/.pa/lane-progress-watch.json
 * (`{lastCarded: {<checkKey>: isoDate}}`); a HEALTHY run writes nothing at
 * all. A card-attempt failure still stamps the day: the directive is one
 * card per check per day, never a 30-min retry storm when the card
 * transport is down (the next UTC day retries naturally).
 */

import { existsSync, readFileSync, readdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { homedir } from 'node:os';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import Database from 'better-sqlite3';
import { paHome } from '../../../paths.js';
import { repoRootFromModule } from '../../git-root.js';
import { resolvePythonCommand } from '../../python.js';
import { log } from '../../log.js';
import { voiceInboxLedgerPath } from '../../voice-inbox-ledger.js';
import { openReadonly } from '../../voice-inbox-transcribe.js';
import {
  readTopicLaneHealth,
  activeLaneStall,
  DEFAULT_LANE_STALL_HOLD_MS,
  topicLaneHealthPath,
  type TopicLaneStall,
} from '../../topic-lane-health.js';
import type { MaintenanceJob, MaintenanceJobContext, MaintenanceJobResult } from '../types.js';

const MODULE = 'lane-progress-watch';
const MINUTE = 60_000;

export const JOB_EVERY_MS = 30 * MINUTE;
export const DEFAULT_STALL_MINUTES = 45;
export const DEFAULT_OBSERVATION_STALE_MS = 2 * 60 * MINUTE;
export const CHECK_STALLED_LANES = 'stalled-lane-tasks';
export const CHECK_PROMISE_ORPHANS = 'open-promise-orphan';

const STALLED_STATES = ['running', 'dispatched', 'routed', 'transcribing'];
/** armed_via markers that mean a durable mechanism (not just the ledger)
 *  will fire the promise even with no live orchestrator. */
const GUARDED_VIA_MARKERS = ['condition-resume', 'reminder'];

export interface StalledLaneRow {
  task_id: string;
  state: string;
  updated_at: string;
  conversation_id: string;
  routed_to: string | null;
  request_text: string;
}

/** Stall window from the env, in minutes; invalid/absent reads as the default. */
export function stallWindowMsFromEnv(): number {
  const raw = process.env.PA_LANE_PROGRESS_STALL_MIN;
  if (raw !== undefined && raw !== '') {
    const n = Number(raw);
    if (Number.isFinite(n) && n > 0) return n * MINUTE;
  }
  return DEFAULT_STALL_MINUTES * MINUTE;
}

export interface SelectStalledOpts {
  /** Lane-stall lookup (topic key -> active stall). Default: the bot-written
   *  topic-lane-health.json, read once per call. A throw reads as "no stall"
   *  (fail open — a health-file fault must not blind the check). */
  laneStallFor?: (topic: string, nowMs: number) => TopicLaneStall | undefined;
}

/** Select ledger tasks in a live-ish state with no update for `stallMs`,
 *  oldest first. Excludes tasks whose destination lane is under an active
 *  watchdog stall (that lane's own watchdog owns it). READ-ONLY; any read
 *  failure fails open to []. */
export function selectStalledLanes(
  dbPath: string,
  now: number,
  stallMs: number,
  opts?: SelectStalledOpts
): StalledLaneRow[] {
  const laneStallFor =
    opts?.laneStallFor ??
    ((topic: string, nowMs: number) => {
      try {
        return activeLaneStall(readTopicLaneHealth(topicLaneHealthPath()), topic, nowMs, DEFAULT_LANE_STALL_HOLD_MS);
      } catch {
        return undefined;
      }
    });
  if (!existsSync(dbPath)) return [];
  let db: Database.Database | undefined;
  try {
    db = openReadonly(dbPath);
    const cutoff = new Date(now - stallMs).toISOString();
    // julianday() normalizes every live timestamp shape (microsecond ISO-Z,
    // "+00:00" offsets, sqlite's space-separated datetime('now') output,
    // "+HH:MM"-style offsets) onto one numeric scale. A raw string compare
    // missed "+HH:MM" rows (their text sorts after the cutoff) and matched
    // space-separated rows spuriously (" " sorts before "T"). An unparseable
    // updated_at yields NULL and is excluded — never a false stall.
    const rows = db
      .prepare(
        `SELECT task_id, state, updated_at, conversation_id, routed_to, request_text FROM tasks
         WHERE state IN (${STALLED_STATES.map(() => '?').join(',')})
           AND julianday(updated_at) IS NOT NULL
           AND julianday(updated_at) <= julianday(?)
         ORDER BY julianday(updated_at) ASC`
      )
      .all(...STALLED_STATES, cutoff) as StalledLaneRow[];
    return rows.filter((r) => {
      if (!r.routed_to) return true;
      return laneStallFor(r.routed_to, now) === undefined;
    });
  } catch (err) {
    log('warn', MODULE, 'failed to read the voice-inbox ledger; failing open', {
      error: err instanceof Error ? err.message : String(err),
    });
    return [];
  } finally {
    try {
      db?.close();
    } catch {
      /* already closed or never opened */
    }
  }
}

/** Newest `ts` (ms) across the per-writer observations JSONL files — read
 *  from each file's LAST non-empty line only; corrupt files/lines are
 *  skipped. Undefined when nothing parseable exists (no evidence of any
 *  live writer). */
export function newestObservationMs(dir: string, _now?: number): number | undefined {
  let files: string[];
  try {
    files = readdirSync(dir).filter((f) => f.endsWith('.jsonl'));
  } catch {
    return undefined;
  }
  let newest: number | undefined;
  for (const f of files) {
    try {
      const text = readFileSync(join(dir, f), 'utf8');
      const lines = text.split(/\r?\n/).filter((l) => l.trim() !== '');
      if (lines.length === 0) continue;
      const parsed: unknown = JSON.parse(lines[lines.length - 1]);
      const ts = Date.parse(String((parsed as { ts?: unknown })?.ts ?? ''));
      if (Number.isFinite(ts) && (newest === undefined || ts > newest)) newest = ts;
    } catch {
      /* corrupt file/line — tolerated, never fatal */
    }
  }
  return newest;
}

export interface OpenPromiseEntry {
  id?: string;
  status?: string;
  armed_via?: unknown;
  unguarded: boolean;
}

/** Read `status: "open"` promises out of open-promises.json (the
 *  `{promises: [...]}` shape). `unguarded` = the promise's `armed_via`
 *  mentions neither GUARDED_VIA_MARKERS (string or array form; a missing
 *  armed_via is unguarded — nothing but the ledger holds it). Missing or
 *  corrupt file -> []. */
export function readOpenPromises(path: string): OpenPromiseEntry[] {
  if (!existsSync(path)) return [];
  let entries: unknown;
  try {
    const parsed: unknown = JSON.parse(readFileSync(path, 'utf8'));
    const list = (parsed as { promises?: unknown } | null)?.promises;
    if (!Array.isArray(list)) return [];
    entries = list;
  } catch {
    return [];
  }
  const out: OpenPromiseEntry[] = [];
  for (const raw of entries as Array<Record<string, unknown>>) {
    if (typeof raw !== 'object' || raw === null) continue;
    if (raw.status !== 'open') continue;
    const via = raw.armed_via;
    const viaText = Array.isArray(via) ? via.join(' ') : typeof via === 'string' ? via : '';
    const unguarded = !GUARDED_VIA_MARKERS.some((m) => viaText.includes(m));
    out.push({
      id: typeof raw.id === 'string' ? raw.id : undefined,
      status: 'open',
      armed_via: via,
      unguarded,
    });
  }
  return out;
}

export interface WatchState {
  lastCarded: Record<string, string>;
}

function defaultStatePath(): string {
  return join(paHome(), 'lane-progress-watch.json');
}

function defaultOpenPromisesPath(): string {
  return join(homedir(), '.claude', 'open-promises.json');
}

function defaultObservationsDir(): string {
  return join(paHome(), 'observations');
}

function readWatchState(path: string): WatchState {
  try {
    const parsed: unknown = JSON.parse(readFileSync(path, 'utf8'));
    const lastCarded = (parsed as { lastCarded?: unknown } | null)?.lastCarded;
    if (lastCarded && typeof lastCarded === 'object' && !Array.isArray(lastCarded)) {
      return { lastCarded: lastCarded as Record<string, string> };
    }
  } catch {
    /* missing/corrupt -> empty */
  }
  return { lastCarded: {} };
}

function utcDayOf(now: number): string {
  return new Date(now).toISOString().slice(0, 10);
}

export interface CardRequest {
  title: string;
  short: string;
  /** Plain-language card body. task_complete.py --create REFUSES to run
   *  without --long/--long-file ("--create requires --long or --long-file"),
   *  so a card without a body can never be created — and the failed attempt
   *  still stamps the day-dedup, silencing the job for that day. */
  long: string;
}

export type CardFn = (req: CardRequest, machineTurn?: boolean, execFn?: CardExecFn, triggerSummary?: string) => Promise<boolean>;

/** Injectable execFile shape (args-contract tests); mirrors the callback
 *  convention promisify() wraps. */
export type CardExecFn = (
  file: string,
  args: string[],
  opts: Record<string, unknown>,
  cb: (err: unknown, stdout?: unknown, stderr?: unknown) => void
) => unknown;

/** Default card transport: task_complete.py --create --quiet (absolute
 *  paths, windowsHide; a transport failure is logged and reported false —
 *  never thrown into the maintenance runner). `execFn` is injectable for
 *  the args-contract test; production omits it. */
export async function defaultCardFn(req: CardRequest, machineTurn?: boolean, execFn?: CardExecFn, triggerSummary?: string): Promise<boolean> {
  try {
    const repoRoot = await repoRootFromModule(__filename);
    const script = join(repoRoot, 'projects', 'voice-inbox', 'scripts', 'task_complete.py');
    const argv: string[] = [
      script,
      '--create',
      '--skill',
      MODULE,
      '--quiet',
      '--title',
      req.title,
      '--short',
      req.short,
      '--long',
      req.long,
    ];
    if (machineTurn) argv.push('--machine-turn');
    // WP-L (2026-11-06): the card's user-readable trigger — its title is
    // already the plain one-line summary of what this follow-up is. The
    // writer refuses --trigger-summary without --machine-turn.
    if (machineTurn && triggerSummary) argv.push('--trigger-summary', triggerSummary);
    await promisify(execFn ?? execFile)(
      process.env.PA_PYTHON?.trim() || resolvePythonCommand(),
      argv,
      { windowsHide: true, timeout: 120_000 }
    );
    return true;
  } catch (err) {
    log('warn', MODULE, 'failed to create the voice-inbox card', {
      title: req.title,
      error: err instanceof Error ? err.message : String(err),
    });
    return false;
  }
}

export interface LaneProgressWatchDeps {
  ledgerPathFn?: () => string;
  openPromisesPathFn?: () => string;
  observationsDirFn?: () => string;
  statePathFn?: () => string;
  cardFn?: CardFn;
}

function hoursText(ms: number): string {
  return (ms / (60 * MINUTE)).toFixed(1);
}

/** Parse a ledger `updated_at` for DISPLAY (card ages). The space-separated
 *  sqlite `datetime('now')` shape is UTC, but Date.parse reads it as LOCAL
 *  time — normalize that one shape to ISO-T+Z first; everything else (the
 *  ISO-Z, +offset shapes) Date.parse handles. */
export function parseLedgerTs(value: string): number {
  const m = /^(\d{4}-\d{2}-\d{2}) (\d{2}:\d{2}(?::\d{2}(?:\.\d+)?)?)$/.exec(value.trim());
  if (m) return Date.parse(`${m[1]}T${m[2]}Z`);
  return Date.parse(value);
}

export async function runLaneProgressWatch(
  ctx: MaintenanceJobContext,
  deps: LaneProgressWatchDeps = {}
): Promise<MaintenanceJobResult> {
  const now = ctx.now;
  const ledgerPath = deps.ledgerPathFn?.() ?? voiceInboxLedgerPath();
  const promisesPath = deps.openPromisesPathFn?.() ?? defaultOpenPromisesPath();
  const observationsDir = deps.observationsDirFn?.() ?? defaultObservationsDir();
  const statePath = deps.statePathFn?.() ?? defaultStatePath();
  const cardFn = deps.cardFn ?? defaultCardFn;

  // Check 1 — stalled lane tasks.
  const stalled = selectStalledLanes(ledgerPath, now, stallWindowMsFromEnv());
  const findings = new Map<string, CardRequest>();

  if (stalled.length > 0) {
    const oldest = stalled[0];
    const oldestAgeMs = now - (parseLedgerTs(oldest.updated_at) || now);
    const windowMin = Math.round(stallWindowMsFromEnv() / MINUTE);
    const listed = stalled.slice(0, 10);
    const listText = listed
      .map((r) => `- ${r.task_id} (${r.state}, ${hoursText(now - (parseLedgerTs(r.updated_at) || now))} hours in its current step)`)
      .join('\n');
    findings.set(
      CHECK_STALLED_LANES,
      {
        title: `Some background tasks are stalled`,
        short:
          `Some background requests haven't moved in a while. The oldest has been stuck for ${hoursText(oldestAgeMs)} hours. ` +
          `Nothing was changed — this is only a heads-up. Resend a request or restart the assistant if any of them stays stuck.`,
        long:
          `These ${stalled.length} request(s) in your assistant's work queue have not moved for over ` +
          `${windowMin} minutes:\n${listText}` +
          (stalled.length > listed.length ? `\n- …and ${stalled.length - listed.length} more` : '') +
          `\nNothing was changed — this is only a heads-up. Resend a request or restart the assistant if any of them stays stuck.`,
      }
    );
  }

  // Check 2 — open promises with no live orchestrator.
  const openPromises = readOpenPromises(promisesPath);
  const unguarded = openPromises.filter((p) => p.unguarded);
  if (unguarded.length > 0) {
    const newestObs = newestObservationMs(observationsDir, now);
    const obsStale = newestObs === undefined || now - newestObs >= DEFAULT_OBSERVATION_STALE_MS;
    if (obsStale) {
      findings.set(
        CHECK_PROMISE_ORPHANS,
        {
          title: 'Open promises with no live orchestrator',
          short:
            `${unguarded.length} promised follow-up(s) are recorded, but no assistant session has shown ` +
            `any activity for over 2 hours — so nothing will act on them on its own. ` +
            `Reopen a session, or handle them yourself if they still matter.`,
          long:
            `${unguarded.length} promised follow-up(s) are recorded (${unguarded
              .map((p) => p.id ?? '(unnamed)')
              .join(', ')}), but no assistant session has shown any activity for over 2 hours — ` +
            `so nothing will act on them on its own. Reopen a session, or handle them yourself if they still matter.`,
        }
      );
    }
  }

  if (findings.size === 0) {
    // Healthy pass: write NOTHING anywhere.
    return { touched: 0, detail: { stalled: stalled.length, promiseOrphans: 0 } };
  }

  const state = readWatchState(statePath);
  const today = utcDayOf(now);
  let fired = 0;
  const firedChecks: string[] = [];
  for (const [checkKey, card] of findings) {
    if (state.lastCarded[checkKey] === today) continue;
    state.lastCarded[checkKey] = today;
    firedChecks.push(checkKey);
    try {
      const ok = await cardFn(card, true, undefined, card.title);
      if (ok) fired += 1;
    } catch (err) {
      log('warn', MODULE, 'card fn threw', {
        checkKey,
        error: err instanceof Error ? err.message : String(err),
      });
    }
  }
  if (firedChecks.length > 0) {
    try {
      writeFileSync(statePath, `${JSON.stringify(state, null, 2)}\n`, 'utf8');
    } catch (err) {
      log('warn', MODULE, 'failed to write the dedup state file', {
        error: err instanceof Error ? err.message : String(err),
      });
    }
  }
  return {
    touched: fired,
    detail: {
      stalled: stalled.length,
      promiseOrphans: findings.has(CHECK_PROMISE_ORPHANS) ? unguarded.length : 0,
      cardsFired: fired,
      checks: firedChecks,
    },
  };
}

export const laneProgressWatchJob: MaintenanceJob = {
  name: 'lane-progress-watch',
  host: 'pa',
  everyMs: JOB_EVERY_MS,
  description:
    'Durable 30-min on-track heartbeat (operator directive 2026-10-14): every 30 min, READ-ONLY over ' +
    '(1) the voice-inbox ledger — tasks sitting in running/dispatched/routed/transcribing past ' +
    'PA_LANE_PROGRESS_STALL_MIN (default 45 min by updated_at), excluding any whose destination lane is ' +
    'under the bot lane watchdogs own active stall (topic-lane-health.json), and (2) open-promises ' +
    'liveness — when ~/.claude/open-promises.json has status:"open" entries whose armed_via names no ' +
    'durable mechanism (no "condition-resume"/"reminder") and the newest ~/.pa/observations/*.jsonl ts ' +
    'is older than 2 h (or absent — no observation evidence IS no live orchestrator), the promise set is ' +
    'orphaned. On a finding it creates ONE quiet voice-inbox card per check (task_complete.py --create ' +
    '--quiet, plain operator language); dedup is ~/.pa/lane-progress-watch.json, at most one card per ' +
    'check per UTC day — a healthy pass writes NOTHING anywhere, and a card-attempt failure still stamps ' +
    'the day (never a 30-min retry storm). Never restarts, never kills, never writes the ledger — it only ' +
    'observes and cards. Non-destructive, sheddable.',
  destructive: false,
  shedWhenDegraded: true,
  targets: [],
  async run(ctx: MaintenanceJobContext): Promise<MaintenanceJobResult> {
    return runLaneProgressWatch(ctx, {});
  },
};
