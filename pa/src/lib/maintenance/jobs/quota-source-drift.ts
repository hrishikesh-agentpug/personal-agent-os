/**
 * quota-source-drift — WP-1 of the quota contract-drift self-heal SPEC
 * (plans/2026-10-05-quota-contract-drift-selfheal-SPEC.md; AI-413 wave,
 * built 2026-10-30).
 *
 * The quota pollers degrade fail-closed: a provider contract change lands as
 * persistent per-source poll errors and headroom reads 'unknown' — safe, but
 * silent. This job is the loud half: it counts CONSECUTIVE failed quota-poll
 * polls per worker and files the alert family `quota-source-drift` at >=3
 * consecutive failures inside a 30-min window (id-free dedupKey,
 * `dedupInstance` = worker, per docs/alert-substrate.md). Report-only: it
 * pages, it never writes a cooldown, never demotes, never bans (SPEC D3/D9 —
 * until a fix is validated the degraded posture is correct).
 *
 * Where the streak comes from — a SPEC-wording divergence, recorded here so
 * nobody "fixes" it back: SPEC WP-1 names the quota-state files' `error`
 * fields, but quota-poll's kept-last-good durability rule (2026-10-26, the
 * agy /usage incident) never writes an error file over a good one — a worker
 * that ever polled clean keeps its good file forever while the source is
 * down, so a state-file-only counter can NEVER reach 3. The complete per-tick
 * failure record is quota-poll's own result detail (`polled`/`errors` maps),
 * which the maintenance runner logs to `~/.pa/app.log.jsonl` on every tick
 * that polled something — including kept-last-good ticks. This job reads
 * those run lines (module 'maintenance', job 'quota-poll'), the same
 * log-tail pattern the systemic detectors use.
 *
 * Semantics:
 *  - A worker's streak = failed polls since its most recent clean poll,
 *    counted only inside the window. A clean poll resets the count to 0 no
 *    matter its age; failures older than the window do not count.
 *  - Error code 'not-implemented' (codex-app-server, RP-C9's honest record)
 *    is NEUTRAL: it neither counts nor breaks a streak — SPEC non-goal.
 *  - The alert fires on the rising edge only; `wasAlerting` persists in
 *    `~/.pa/quota-source-drift-state.json`. It clears ONLY on a real clean
 *    poll (the newest line for the worker), never on a streak aging out of
 *    the window — an outage must not page twice, nor record a fake recovery.
 *  - Recovery appends a fix-ledger record (family `quota-source-drift`) so
 *    the alert census suppresses the recovered family — the SPEC's
 *    regressedAfterFix semantics via the existing path.
 */

import { readFile, stat, open } from 'fs/promises';
import { join } from 'path';
import { paHome } from '../../../paths.js';
import { notifyUser } from '../../notify.js';
import { log } from '../../log.js';
import { appendFixRecord } from '../../fix-ledger.js';
import type { FixRecord } from '../../fix-ledger.js';
import { writeJsonAtomic } from '../../atomic-write.js';
import type { MaintenanceJob, MaintenanceJobContext, MaintenanceJobResult } from '../types.js';

const FIVE_MIN_MS = 5 * 60_000;

/** SPEC WP-1's window: >=3 consecutive failures for one source across it. */
export const DEFAULT_WINDOW_MS = 30 * 60_000;
/** SPEC WP-1's threshold. */
export const DEFAULT_MIN_FAILURES = 3;
/** Log tail read — the same bound the systemic detectors' shadow reads use. */
const LOG_TAIL_BYTES = 4 * 1024 * 1024;

export const QUOTA_SOURCE_DRIFT_FAMILY = 'quota-source-drift';
/** RP-C9's deliberate permanent error for the unwired codex-app-server
 *  source — an honest record, never a drift signal (SPEC non-goal). */
export const NOT_IMPLEMENTED_ERROR = 'not-implemented';

export interface QuotaSourceDriftWorkerState {
  wasAlerting: boolean;
  lastAlertedAt?: string;
}

export interface QuotaSourceDriftState {
  workers: Record<string, QuotaSourceDriftWorkerState>;
}

/** One parsed quota-poll run line from app.log.jsonl (the maintenance
 *  runner's `log('info', 'maintenance', '<job>: N item(s)', {...detail})`
 *  shape, with detail = { polled, errors } spread at the top level). */
export interface QuotaPollRunEntry {
  timestamp: string;
  timestampMs: number;
  /** worker -> source ('<source>' on a written poll, '<source>-kept-last-good'
   *  when the poll failed but the last-good file was kept). */
  polled: Record<string, string>;
  /** worker -> error text, present iff that worker's poll failed this tick. */
  errors: Record<string, string>;
}

/** Per-worker drift evaluation over one window. */
export interface WorkerDrift {
  worker: string;
  /** Failed polls since the last clean poll, inside the window. */
  consecutive: number;
  lastError: string;
  firstFailureMs: number;
  lastFailureMs: number;
  /** Outcome of the worker's NEWEST line in the whole tail — 'clean' is the
   *  only recovery evidence; 'neutral' is a not-implemented-only worker. */
  newestOutcome: 'clean' | 'failed' | 'neutral';
}

export function quotaSourceDriftStatePath(): string {
  return join(paHome(), 'quota-source-drift-state.json');
}

function logPath(): string {
  return join(paHome(), 'app.log.jsonl');
}

/** Reads the final maxBytes of the app log (first partial line dropped —
 *  the systemic-log-detectors readMaybeTail pattern; not exported there, so
 *  mirrored here). A missing file reads as empty. Never locks. */
async function readLogTail(path: string, maxBytes: number): Promise<string> {
  let st;
  try {
    st = await stat(path);
  } catch {
    return '';
  }
  if (st.size <= maxBytes) {
    try {
      return await readFile(path, 'utf8');
    } catch {
      return '';
    }
  }
  try {
    const fh = await open(path, 'r');
    try {
      const buf = Buffer.alloc(maxBytes);
      await fh.read(buf, 0, maxBytes, st.size - maxBytes);
      const text = buf.toString('utf8');
      const nl = text.indexOf('\n');
      return nl >= 0 ? text.slice(nl + 1) : '';
    } finally {
      await fh.close();
    }
  } catch {
    return '';
  }
}

/** Parses the tail text into quota-poll run entries, ascending by timestamp.
 *  Malformed lines and other jobs' lines are skipped, never thrown. */
export function parseQuotaPollRunLines(text: string): QuotaPollRunEntry[] {
  const out: QuotaPollRunEntry[] = [];
  for (const line of text.split('\n')) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    let parsed: any;
    try {
      parsed = JSON.parse(trimmed);
    } catch {
      continue;
    }
    if (!parsed || typeof parsed !== 'object') continue;
    if (parsed.module !== 'maintenance' || parsed.job !== 'quota-poll') continue;
    if (typeof parsed.timestamp !== 'string') continue;
    const timestampMs = Date.parse(parsed.timestamp);
    if (!Number.isFinite(timestampMs)) continue;
    const isMap = (v: unknown): v is Record<string, string> =>
      v !== null && typeof v === 'object' && !Array.isArray(v);
    const polled = isMap(parsed.polled) ? parsed.polled : {};
    const errors = isMap(parsed.errors) ? parsed.errors : {};
    if (Object.keys(polled).length === 0 && Object.keys(errors).length === 0) continue;
    out.push({ timestamp: parsed.timestamp, timestampMs, polled, errors });
  }
  out.sort((a, b) => a.timestampMs - b.timestampMs);
  return out;
}

function outcomeFor(entry: QuotaPollRunEntry, worker: string): 'clean' | 'failed' | 'neutral' | undefined {
  const inPolled = Object.prototype.hasOwnProperty.call(entry.polled, worker);
  const error = entry.errors[worker];
  if (typeof error === 'string' && error !== '' && error !== NOT_IMPLEMENTED_ERROR) return 'failed';
  if (error === NOT_IMPLEMENTED_ERROR) return 'neutral';
  if (inPolled) return 'clean';
  return undefined;
}

/** PURE. Per-worker consecutive failure counts over the window. Failures
 *  count only inside `[nowMs - windowMs, nowMs]`; a clean poll at ANY age in
 *  the tail resets the worker's count (a streak is "failures since the last
 *  clean poll", window-bounded). `newestOutcome` reads the whole tail so a
 *  genuine recovery is recognized even after the streak's failures aged out
 *  of the window. */
export function evaluateQuotaSourceDrift(
  entries: QuotaPollRunEntry[],
  opts: { nowMs: number; windowMs: number; minFailures: number },
): WorkerDrift[] {
  const windowStart = opts.nowMs - opts.windowMs;
  const acc = new Map<string, WorkerDrift & { cleanAtMs?: number }>();

  for (const entry of entries) {
    const workers = new Set([...Object.keys(entry.polled), ...Object.keys(entry.errors)]);
    for (const worker of workers) {
      const outcome = outcomeFor(entry, worker);
      if (outcome === undefined) continue;
      let cur = acc.get(worker);
      if (cur === undefined) {
        cur = {
          worker,
          consecutive: 0,
          lastError: '',
          firstFailureMs: Number.NaN,
          lastFailureMs: Number.NaN,
          newestOutcome: outcome,
        };
        acc.set(worker, cur);
      }
      cur.newestOutcome = outcome;

      if (outcome === 'clean') {
        // A clean poll ends the streak, whatever its age.
        cur.consecutive = 0;
        cur.lastError = '';
        cur.firstFailureMs = Number.NaN;
        cur.lastFailureMs = Number.NaN;
      } else if (outcome === 'failed' && entry.timestampMs >= windowStart) {
        cur.consecutive += 1;
        cur.lastError = entry.errors[worker];
        if (Number.isNaN(cur.firstFailureMs)) cur.firstFailureMs = entry.timestampMs;
        cur.lastFailureMs = entry.timestampMs;
      }
      // 'neutral' (not-implemented) and out-of-window failures: no count,
      // no reset — the streak continues across ticks the worker was not
      // really polled (or was not due).
    }
  }

  return [...acc.values()];
}

async function defaultReadState(): Promise<QuotaSourceDriftState | null> {
  try {
    const parsed = JSON.parse(await readFile(quotaSourceDriftStatePath(), 'utf8'));
    if (parsed && typeof parsed === 'object' && parsed.workers && typeof parsed.workers === 'object') {
      return parsed as QuotaSourceDriftState;
    }
    return null;
  } catch {
    return null; // missing or corrupt — nobody was alerting (safe direction)
  }
}

/** Injectable dependencies (the maintenance-jobs DI pattern). */
export interface QuotaSourceDriftDeps {
  notifyFn?: typeof notifyUser;
  /** Defaults to the real app.log.jsonl tail under PA_HOME. */
  readLogLinesFn?: () => Promise<QuotaPollRunEntry[]>;
  readStateFn?: () => Promise<QuotaSourceDriftState | null>;
  writeStateFn?: (state: QuotaSourceDriftState) => Promise<void>;
  appendFixRecordFn?: (rec: FixRecord) => Promise<void>;
}

export async function runQuotaSourceDrift(
  ctx: MaintenanceJobContext,
  deps: QuotaSourceDriftDeps = {},
): Promise<MaintenanceJobResult> {
  const windowMsRaw = Number(process.env.PA_QUOTA_SOURCE_DRIFT_WINDOW_MS);
  const windowMs = Number.isFinite(windowMsRaw) && windowMsRaw > 0 ? windowMsRaw : DEFAULT_WINDOW_MS;
  const minFailuresRaw = Number(process.env.PA_QUOTA_SOURCE_DRIFT_MIN_FAILURES);
  const minFailures = Number.isFinite(minFailuresRaw) && minFailuresRaw > 0
    ? Math.trunc(minFailuresRaw)
    : DEFAULT_MIN_FAILURES;

  const notifyFn = deps.notifyFn ?? notifyUser;
  const readLinesFn =
    deps.readLogLinesFn ?? (async () => parseQuotaPollRunLines(await readLogTail(logPath(), LOG_TAIL_BYTES)));
  const readStateFn = deps.readStateFn ?? defaultReadState;
  const writeStateFn =
    deps.writeStateFn ?? ((state: QuotaSourceDriftState) => writeJsonAtomic(quotaSourceDriftStatePath(), state));
  const appendFixFn =
    deps.appendFixRecordFn ?? ((rec: FixRecord) => appendFixRecord(paHome(), rec));

  const entries = await readLinesFn();
  const evals = evaluateQuotaSourceDrift(entries, { nowMs: ctx.now, windowMs, minFailures });
  const prev = await readStateFn();
  const workers: Record<string, QuotaSourceDriftWorkerState> = { ...(prev?.workers ?? {}) };
  const nowIso = new Date(ctx.now).toISOString();
  const drifted: string[] = [];
  const recovered: string[] = [];
  let touched = 0;

  for (const e of evals) {
    const prevWorker = workers[e.worker];
    if (e.consecutive >= minFailures) {
      if (prevWorker?.wasAlerting !== true) {
        const minutesIn = Math.max(1, Math.round((e.lastFailureMs - e.firstFailureMs) / 60_000));
        const body =
          `Worker: ${e.worker}\n` +
          `Consecutive failed quota polls: ${e.consecutive} (threshold ${minFailures}, window ${Math.round(windowMs / 60_000)} min)\n` +
          `Last error: ${e.lastError}\n` +
          `Streak span: ${minutesIn} min, last failure ${new Date(e.lastFailureMs).toISOString()}\n` +
          `The provider contract likely drifted (field rename, body reshape, auth change); ` +
          `headroom for this worker reads 'unknown' until a poll succeeds. Diagnosis is ` +
          `the quota-contract-drift RCA path; this alert is report-only.`;
        log('warn', 'maintenance', 'quota-source-drift: worker crossed the consecutive-failure threshold', {
          job: quotaSourceDriftJob.name,
          worker: e.worker,
          consecutive: e.consecutive,
          minFailures,
          windowMs,
          lastError: e.lastError,
        });
        await notifyFn(`Quota source drift: ${e.worker}`, body, {
          dedupKey: QUOTA_SOURCE_DRIFT_FAMILY,
          dedupInstance: e.worker,
          severity: 'warn',
        });
        drifted.push(e.worker);
        touched += 1;
      }
      workers[e.worker] = {
        wasAlerting: true,
        ...(prevWorker?.lastAlertedAt && prevWorker.wasAlerting
          ? { lastAlertedAt: prevWorker.lastAlertedAt }
          : { lastAlertedAt: nowIso }),
      };
    } else if (prevWorker?.wasAlerting === true && e.newestOutcome === 'clean') {
      // Recovery is a REAL clean poll only — a streak aging out of the
      // window is not a recovery and must neither clear the flag nor file
      // a fix record.
      await appendFixFn({
        family: QUOTA_SOURCE_DRIFT_FAMILY,
        fixedAt: nowIso,
        note: `${e.worker}: quota poll succeeded after the contract-drift alert streak (consecutive failures cleared)`,
        source: 'quota-source-drift',
      });
      workers[e.worker] = { wasAlerting: false };
      recovered.push(e.worker);
      touched += 1;
    }
  }

  await writeStateFn({ workers }).catch((err: any) => {
    // Non-fatal (next tick re-reads; the notify dedup key covers the gap),
    // but never silent — the rising-edge gate depends on this state.
    log('warn', 'maintenance', 'quota-source-drift: state write failed', {
      job: quotaSourceDriftJob.name,
      error: err?.message ?? String(err),
    });
  });

  return {
    touched,
    detail: {
      windowMs,
      minFailures,
      evaluatedWorkers: evals.length,
      drifted,
      recovered,
    },
  };
}

export const quotaSourceDriftJob: MaintenanceJob = {
  name: 'quota-source-drift',
  host: 'pa',
  everyMs: FIVE_MIN_MS,
  description:
    'Every 5 min: count consecutive failed quota-poll polls per worker from quota-poll\'s own per-tick error ' +
    'records in ~/.pa/app.log.jsonl (the 2026-10-26 kept-last-good durability rule never writes an error file ' +
    'over a good one, so the quota-state files alone cannot count a streak); at >=3 consecutive failures inside ' +
    'a 30-min window file the id-free alert family quota-source-drift (dedupInstance = worker) on the rising ' +
    'edge. Report-only — never a cooldown, demotion or ban (SPEC D3/D9). A clean poll ends the streak, clears ' +
    'the flag and appends a fix-ledger record so the census suppresses the recovered family. Error code ' +
    "'not-implemented' (codex-app-server, RP-C9) is neutral, never a signal. Dated evidence: quota " +
    'contract-drift self-heal SPEC queued 2026-10-05 (AI-413); the agy /usage regression of 2026-10-26 degraded ' +
    'its poll fail-closed with headroom \'unknown\' and NO alert at all — this job is the loud half of that gap. ' +
    'Non-destructive, no retention targets.',
  destructive: false,
  shedWhenDegraded: true,
  targets: [],
  async run(ctx: MaintenanceJobContext): Promise<MaintenanceJobResult> {
    return runQuotaSourceDrift(ctx);
  },
};
