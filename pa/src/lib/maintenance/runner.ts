import { readdir, stat } from 'fs/promises';
import { join } from 'path';
import { idleGateEnabled, loadResolvedIdleConfig, announceGatedStart, IDLE_PAGE_SLACK_MS, DEFAULT_IDLE_DEADLINE_MS } from '../idle-gate.js';
import type { ResolvedIdleConfig, IdleRunGate, GatedStartAnnouncement } from '../idle-gate.js';
import type { OperatorActivityFn } from '../operator-activity.js';
import { log } from '../log.js';
import { notifyUser } from '../notify.js';
import { validateRegistry } from './policy.js';
import { readLedger, updateJobState, updateJobsState, migrateLastLearnState } from './state.js';
import type { MaintenanceJobState } from './state.js';
import type {
  JobOutcome,
  JobRunRecord,
  MaintenanceHost,
  MaintenanceJob,
  MaintenanceOverrides,
  RetentionPreview,
  SkipReason,
} from './types.js';

// Typed off notifyUser's own third parameter (rather than a hand-copied opts shape)
// so this can never drift from NotifyOpts again.
type NotifyFn = (
  subject: string,
  body: string,
  opts?: Parameters<typeof notifyUser>[2],
) => Promise<{ sent: boolean; suppressed: boolean }>;

/** Retry pacing after a FAILED maintenance run, indexed by consecutiveFailures-1
 *  (last value repeats). Mirrors the skill-side AI-098 ladder
 *  (scheduler.ts:142) with one extra rung, so a permanently broken job retries
 *  DAILY instead of every tick: restore-drill failed 11,228 times and sent 180
 *  alerts in 7 days because decideJob treats lastRunAt === null as "always due"
 *  and the failure branch never recorded an attempt
 *  (the 2026-08-23 alerts-week review §5.2). This ladder can only DELAY a
 *  run — the everyMs/lastRunAt rule still applies after it clears. */
export const MAINTENANCE_FAILURE_BACKOFF_MS = [0, 30 * 60_000, 2 * 3_600_000, 8 * 3_600_000, 24 * 3_600_000];

export function failureBackoffMs(consecutiveFailures: number): number {
  if (consecutiveFailures <= 0) return 0;
  return MAINTENANCE_FAILURE_BACKOFF_MS[Math.min(consecutiveFailures - 1, MAINTENANCE_FAILURE_BACKOFF_MS.length - 1)];
}

/** PURE decision function — no I/O, unit-tested directly. */
export function decideJob(args: {
  everyMs: number;
  lastRunAtMs: number | null;
  nowMs: number;
  enabled: boolean;
  degraded: boolean;
  shedWhenDegraded: boolean;
  inFlight: boolean;
  force: boolean;
  lastAttemptAtMs?: number | null;
  consecutiveFailures?: number;
  idle?: { dueAtMs: number; deadlineMs: number; operatorActive: boolean | null };
}): { action: 'run'; gate?: IdleRunGate } | { action: 'skip'; skipReason: SkipReason } {
  const {
    everyMs, lastRunAtMs, nowMs, enabled, degraded, shedWhenDegraded, inFlight, force,
    lastAttemptAtMs = null, consecutiveFailures = 0, idle,
  } = args;

  if (inFlight) return { action: 'skip', skipReason: 'in-flight' };
  if (force) return { action: 'run' };
  if (!enabled) return { action: 'skip', skipReason: 'disabled' };
  if (degraded && shedWhenDegraded) return { action: 'skip', skipReason: 'degraded' };
  if (consecutiveFailures > 0 && lastAttemptAtMs !== null
      && nowMs - lastAttemptAtMs < failureBackoffMs(consecutiveFailures)) {
    return { action: 'skip', skipReason: 'failure-backoff' };
  }
  const due = lastRunAtMs === null || nowMs - lastRunAtMs >= everyMs;
  if (!due) return { action: 'skip', skipReason: 'not-due' };
  if (idle) {
    if (nowMs - idle.dueAtMs >= idle.deadlineMs) return { action: 'run', gate: 'deadline' };
    if (idle.operatorActive !== false) return { action: 'skip', skipReason: 'operator-active' };
    return { action: 'run', gate: 'idle' };
  }
  return { action: 'run' };
}

/** When an idle-gated job's current episode "fell due" (idle gate, phase 2):
 *  the last successful run plus one cadence, else the ledger's first-seen
 *  time, else now. */
export function idleDueAtMs(a: { lastRunAtMs: number | null; everyMs: number; firstSeenAtMs: number | null; nowMs: number }): number {
  return a.lastRunAtMs !== null ? a.lastRunAtMs + a.everyMs : (a.firstSeenAtMs ?? a.nowMs);
}

/** Next machine-local occurrence of 'HH:MM' strictly after `afterMs`. Throws
 *  on a malformed clock (validated at registry load; a throw here is a bug). */
export function nextClockOccurrenceMs(clock: string, afterMs: number, nowMs: number): number {
  const m = /^([01]\d|2[0-3]):([0-5]\d)$/.exec(clock);
  if (!m) throw new Error(`malformed clock '${clock}' (expected HH:MM)`);
  const h = Number(m[1]); const min = Number(m[2]);
  const after = new Date(afterMs);
  const cand = new Date(after.getFullYear(), after.getMonth(), after.getDate(), h, min, 0, 0);
  if (cand.getTime() > afterMs) return cand.getTime();
  const nextDay = new Date(after.getFullYear(), after.getMonth(), after.getDate() + 1, h, min, 0, 0);
  return nextDay.getTime();
}

/**
 * Resolved cadence after applying an override. A bad override (non-positive,
 * NaN) warns and falls back to the declared cadence rather than throwing —
 * a malformed config.yaml entry must not take the job out of rotation.
 */
export function resolveEveryMs(job: MaintenanceJob, override?: { everyMs?: number }): number {
  const declared = typeof job.everyMs === 'function' ? job.everyMs() : job.everyMs;
  const o = override?.everyMs;
  if (o === undefined) return declared;
  if (!Number.isFinite(o) || o <= 0) {
    console.warn(`[maintenance] config.maintenance.${job.name}.every is not a positive duration; using the declared cadence (${declared}ms)`);
    return declared;
  }
  return o;
}

// Per-process in-flight guard (AI-196 adjudication, 2026-09-03). It can only
// fire skip:in-flight when two overlapping runDueJobs passes share ONE process.
// The pa host never overlaps in-process: each pa-host process makes exactly one
// awaited pass — `pa catchup` (which holds its blackboard lock around the call)
// or `pa maintenance run` (one forced, lock-free pass in its own process) — so
// on pa this set is empty at every production decision and the guard is purely
// a same-process backstop, exercised by tests and held ready for any future
// in-process caller. The bot host IS a multi-pass process; it queues passes
// behind each other in bot main.ts (140db6d). Cross-process overlap (a catchup
// tick × `pa maintenance run`) is possible and invisible here — that is a
// caller-level mutual-exclusion question, not a due-check-loss risk, because
// with no shared set no skip:in-flight is ever recorded.
const IN_FLIGHT = new Set<string>();

export interface RunDueJobsOptions {
  now?: number;                     // default Date.now()
  degraded?: boolean;               // default false (the `pa` host has no DEGRADED signal)
  overrides?: MaintenanceOverrides; // from config.maintenance
  onlyJob?: string;                 // `pa maintenance run <job>`
  force?: boolean;                  // set by `pa maintenance run` — see decideJob
  /** Injectable for tests; defaults to lib/notify.js's notifyUser. */
  notify?: NotifyFn;
  /** Opt-in (2026-09-11, S8): when true, due jobs on this pass are STARTED
   *  without being awaited — each returns a 'started' JobRunRecord immediately
   *  and its real terminal outcome is written to the ledger by a detached
   *  completion handler. Default false so every existing awaited caller
   *  (including `pa maintenance run`, which reads records[0] synchronously) is
   *  unaffected. pa-host only: the bot's own maintenance-jobs.ts documents its
   *  dlq queue chain as order-load-bearing and must stay serial, so its call
   *  site never sets this. */
  parallel?: boolean;
  /** Called synchronously once per target job, right after its run-or-skip
   *  decision and before any await for that job (catchup-lane-wedge wave,
   *  2026-09-16): the catchup loop's maintenance lane stamps its lane progress
   *  file here. A throwing callback is ignored. */
  onJobDecision?: (jobName: string, action: 'run' | 'skip') => void;
  /** Tests inject: resolved idle-gate thresholds; default loadResolvedIdleConfig(). */
  idle?: ResolvedIdleConfig;
  /** Tests inject: operator-activity reader; default the lib/operator-activity module. */
  activityFn?: OperatorActivityFn;
  /** Tests inject: gated-start envelope sender; default announceGatedStart. */
  announceFn?: (a: GatedStartAnnouncement) => Promise<unknown>;
}

// Floored at 15 min: for a 60s job (model-override-sweep) the old bare 3x was
// 3 minutes, and the bot's degraded-mode detector flaps every 30-90s,
// producing 85 "Maintenance job suppressed" pages in a week
// (the 2026-08-23 alerts-week review §5.2).
function skippedTooLongThreshold(everyMs: number): number {
  return Math.max(3 * everyMs, 15 * 60_000);
}

async function maybePageSkippedTooLong(
  job: MaintenanceJob,
  host: MaintenanceHost,
  everyMs: number,
  skipReason: SkipReason,
  nowMs: number,
  lastRunAt: string | undefined,
  firstSeenAt: string,
  consecutiveSkips: number,
  notify: NotifyFn,
  idleDeadlineMs?: number,
): Promise<void> {
  if (skipReason !== 'degraded' && skipReason !== 'in-flight' && skipReason !== 'operator-active') return;

  const sinceMs = lastRunAt ? nowMs - new Date(lastRunAt).getTime() : nowMs - new Date(firstSeenAt).getTime();
  // operator-active (idle gate, phase 2) widens the threshold by the job's idle
  // deadline plus 1 h: the deadline release fires at due + deadline, strictly
  // before this threshold, so the page can only ever fire if the deadline
  // logic regresses — a normal deferral must never page (C4).
  const threshold = skipReason === 'operator-active'
    ? Math.max(skippedTooLongThreshold(everyMs), everyMs + (idleDeadlineMs ?? DEFAULT_IDLE_DEADLINE_MS) + IDLE_PAGE_SLACK_MS)
    : skippedTooLongThreshold(everyMs);
  if (sinceMs <= threshold) return;

  const hoursSince = (sinceMs / 3_600_000).toFixed(1);
  const body =
    `Job: ${job.name}\nHost: ${host}\nReason: ${skipReason}\n` +
    `Resolved cadence: ${everyMs}ms\nHours since last run: ${hoursSince}\n` +
    `Consecutive suppressing skips: ${consecutiveSkips}` +
    (skipReason === 'operator-active'
      ? `\nIdle deadline: ${((idleDeadlineMs ?? DEFAULT_IDLE_DEADLINE_MS) / 3_600_000).toFixed(1)}h`
      : '');

  await notify(`Maintenance job suppressed: ${job.name}`, body, {
    dedupKey: `maintenance-skipped-${job.name}`,
    severity: 'warn',
    dedupWindowMs: 24 * 3_600_000,
  }).catch(() => {});
}

/**
 * Executes one job's `run()` to completion: ledger write (success or
 * failure), the touched-item log line, the failure notify, and the
 * IN_FLIGHT release — the entire "the job actually ran" body, unchanged
 * from the pre-S8 shape below. A serial pass awaits this inline; a
 * parallel pass (S8, 2026-09-11) starts it and lets it settle in the
 * background, so the completion handling here is what performs the REAL
 * terminal ledger write no matter which mode dispatched it.
 */
async function runJobToCompletion(
  job: MaintenanceJob,
  host: MaintenanceHost,
  now: number,
  everyMs: number,
  notify: NotifyFn,
  gate?: IdleRunGate,
): Promise<JobRunRecord> {
  const t0 = Date.now();
  try {
    const result = await job.run({ now, everyMs });
    const nowIso = new Date(now).toISOString();

    await updateJobState(job.name, (prev) => {
      // A run clears the idle-gate deferral marker (idle gate, phase 2) and
      // records which gate arm released it.
      const { idleDeferredSince: _deferred, lastRunGate: _gate, ...rest } = prev;
      return {
        ...rest,
        lastRunAt: nowIso,
        lastAttemptAt: nowIso,
        lastOutcome: 'ran' as JobOutcome,
        lastTouched: result.touched,
        consecutiveFailures: 0,
        consecutiveSkips: 0,
        lastError: undefined,
        // Backlog P3 (2026-10-16): a job's own result.detail from every
        // successful run — a zero-touch no-op ("examined 64, deleted 0")
        // must be distinguishable from a silent failure (the auth-answer-reap
        // misdiagnosis). Originally persisted for destructive jobs only;
        // extended 2026-10-17 (the fallback-sweep P1's "runner touched-0
        // gap") to EVERY job: the detail is the run's own examined/skipped
        // evidence, and a detail-less run clears the field (JSON.stringify
        // drops the undefined key), so lastDetail can never outlive the run
        // that produced it — whatever the job's destructiveness.
        lastDetail: result.detail,
        // A run resets the "first skip after a run" clock so the next skip
        // (even with the same reason as before this run) is logged once.
        lastLoggedSkipReason: undefined,
        ...(gate ? { lastRunGate: gate } : {}),
      };
    }, now);

    // A run with touched items always logs. A DESTRUCTIVE job's zero-touch
    // run ALSO logs (backlog P3, 2026-10-16): "examined 64, deleted 0, kept 8"
    // must be distinguishable from a silent failure — the bare no-log-line
    // behavior is what misdiagnosed auth-answer-reap as dead (WP5 report
    // addendum, 2026-10-15). Non-destructive jobs keep the old silent-at-0
    // contract byte-identical. The counts come from the job's own
    // result.detail (each job defines its own examined/deleted/kept keys).
    if (result.touched > 0 || job.destructive) {
      log('info', 'maintenance', `${job.name}: ${result.touched} item(s)`, {
        job: job.name,
        host,
        touched: result.touched,
        durationMs: Date.now() - t0,
        ...result.detail,
      });
    }

    return {
      name: job.name,
      outcome: 'ran',
      touched: result.touched,
      durationMs: Date.now() - t0,
      ...(result.detail ? { detail: result.detail } : {}),
      ...(gate ? { gate } : {}),
    };
  } catch (err: any) {
    const errorMessage = err?.message ?? String(err);
    const persisted = await updateJobState(job.name, (prev) => ({
      ...prev,
      lastAttemptAt: new Date(now).toISOString(),
      lastOutcome: 'failed' as JobOutcome,
      lastError: errorMessage,
      consecutiveFailures: prev.consecutiveFailures + 1,
    }), now);

    log('error', 'maintenance', `${job.name} failed`, {
      job: job.name,
      host,
      error: errorMessage,
      consecutiveFailures: persisted.consecutiveFailures,
    });

    await notify(`Maintenance job failed: ${job.name}`, errorMessage, {
      dedupKey: `maintenance-failed-${job.name}`,
      severity: 'error',
    }).catch(() => {});

    return {
      name: job.name,
      outcome: 'failed',
      error: errorMessage,
      durationMs: Date.now() - t0,
      ...(gate ? { gate } : {}),
    };
  } finally {
    IN_FLIGHT.delete(job.name);
  }
}

/**
 * Runs every due job for `host`. SEQUENTIALLY by default (D: is a 5400rpm
 * HDD; parallel fs sweeps starve each other) — never throws: a job that
 * throws is recorded as `failed` and the remaining jobs still run. With
 * `opts.parallel` (S8, 2026-09-11, pa-host opt-in) due jobs are STARTED
 * without being awaited: each returns immediately with a 'started' record
 * and `runJobToCompletion`'s detached promise performs the real ledger
 * write once the job actually finishes.
 */
export async function runDueJobs(
  host: MaintenanceHost,
  jobs: MaintenanceJob[],
  opts: RunDueJobsOptions = {},
): Promise<JobRunRecord[]> {
  validateRegistry(jobs);

  for (const job of jobs) {
    if (job.host !== host) {
      throw new Error(`[maintenance] job '${job.name}' declares host '${job.host}' but was passed to the '${host}' runner`);
    }
  }

  const now = opts.now ?? Date.now();
  const degraded = opts.degraded ?? false;
  const overrides = opts.overrides ?? {};
  const notify: NotifyFn = opts.notify ?? notifyUser;

  if (jobs.some((j) => j.name === 'weekly-learn')) {
    await migrateLastLearnState();
  }

  const jobNames = new Set(jobs.map((j) => j.name));
  for (const key of Object.keys(overrides)) {
    if (!jobNames.has(key)) {
      console.warn(`[maintenance] config.maintenance: unknown job '${key}'; ignoring`);
    }
  }

  // Single snapshot for the whole pass — each job's decision is made against
  // the same read, not re-read per job.
  const ledger = await readLedger();

  const records: JobRunRecord[] = [];
  const targetJobs = opts.onlyJob ? jobs.filter((j) => j.name === opts.onlyJob) : jobs;

  // Per-job decision arguments, extracted verbatim from the loop below (idle
  // gate, phase 2): the pre-pass re-decides gated jobs to know whether an
  // activity read is required at all. `inFlight` stays IN_FLIGHT.has(job.name)
  // read at call time — the loop's no-await rule between the in-flight check
  // and IN_FLIGHT.add is untouched.
  const baseDecisionArgs = (job: MaintenanceJob) => {
    const override = overrides[job.name];
    const state = ledger.jobs[job.name];
    return {
      everyMs: resolveEveryMs(job, override),
      lastRunAtMs: state?.lastRunAt ? new Date(state.lastRunAt).getTime() : null,
      nowMs: now,
      enabled: override?.enabled ?? true,
      degraded,
      shedWhenDegraded: job.shedWhenDegraded,
      inFlight: IN_FLIGHT.has(job.name),
      force: opts.force ?? false,
      lastAttemptAtMs: state?.lastAttemptAt ? new Date(state.lastAttemptAt).getTime() : null,
      consecutiveFailures: state?.consecutiveFailures ?? 0,
    };
  };

  // Idle gate (phase 2, C5): the activity read is async and the decision loop
  // must stay synchronous (no await between decideJob and IN_FLIGHT.add), so
  // it runs ONCE here, before the loop, and only when a gated job would
  // otherwise run and is still before its deadline. decideJob stays pure and
  // receives the verdict as an argument.
  const gateOn = idleGateEnabled() && !(opts.force ?? false);
  let idleCfg: ResolvedIdleConfig | null = null;
  let operatorActive: boolean | null = null;
  let activityReason: string | undefined;
  const idleArgs = (job: MaintenanceJob, active: boolean | null) => {
    const st = ledger.jobs[job.name];
    const everyMs = resolveEveryMs(job, overrides[job.name]);
    const lastRunMs = st?.lastRunAt ? new Date(st.lastRunAt).getTime() : null;
    const firstSeenMs = st?.firstSeenAt ? new Date(st.firstSeenAt).getTime() : null;
    const dueAtMs = job.dueAtClock
      ? nextClockOccurrenceMs(job.dueAtClock, lastRunMs ?? firstSeenMs ?? now - 86_400_000, now)
      : idleDueAtMs({ lastRunAtMs: lastRunMs, everyMs, firstSeenAtMs: firstSeenMs, nowMs: now });
    const deadlineMs = job.deadlineClock
      ? nextClockOccurrenceMs(job.deadlineClock, dueAtMs, now) - dueAtMs
      : (job.idleDeadlineMs ?? idleCfg!.deadlineMs);
    return { dueAtMs, deadlineMs, operatorActive: active };
  };
  if (gateOn && targetJobs.some((j) => j.runWhen === 'idle')) {
    idleCfg = opts.idle ?? await loadResolvedIdleConfig();
    const needsActivity = targetJobs.some((j) => {
      if (j.runWhen !== 'idle') return false;
      const d = decideJob({ ...baseDecisionArgs(j), idle: idleArgs(j, null) });
      return d.action === 'skip' && d.skipReason === 'operator-active';
    });
    if (needsActivity) {
      try {
        const fn: OperatorActivityFn = opts.activityFn
          ?? (async (o) => (await import('../operator-activity.js')).operatorActivity(o));
        const a = await fn({ now, idleAfterMs: idleCfg.idleAfterMs, inputSource: idleCfg.inputSource });
        operatorActive = a.active;
        activityReason = a.reason;
      } catch (err: any) {
        operatorActive = null;
        activityReason = `unknown: activity evaluation failed (${err?.message ?? String(err)})`;
        log('warn', 'maintenance', 'idle gate: activity evaluation failed; gated jobs treated as operator-active', { host, error: err?.message ?? String(err) });
      }
    }
  }

  // AI-315: skip bookkeeping is collected here and written as ONE ledger
  // transaction after the loop. Awaiting updateJobState per skipped job let a
  // single wedged maintenance-state queue charge ~one store-bound per job
  // (and a throwing write aborted the pass mid-list) — on 2026-09-17 the
  // tail jobs backlog-fragments-drain and bus-drain starved ~3.5 h that way.
  const skipBookkeeping = new Map<string, (prev: MaintenanceJobState) => MaintenanceJobState>();

  for (const job of targetJobs) {
    const everyMs = resolveEveryMs(job, overrides[job.name]);

    const state = ledger.jobs[job.name];

    // The inFlight check and the IN_FLIGHT claim below must happen with no
    // `await` between them — otherwise a concurrent runDueJobs() call for the
    // same job can interleave in the gap and both decide 'run' before either
    // claims the slot (JS only guarantees atomicity across synchronous spans).
    const decision = decideJob({ ...baseDecisionArgs(job), idle: gateOn && job.runWhen === 'idle' ? idleArgs(job, operatorActive) : undefined });
    if (decision.action === 'run') {
      IN_FLIGHT.add(job.name);
    }
    if (opts.onJobDecision) {
      try {
        opts.onJobDecision(job.name, decision.action);
      } catch {
        /* progress reporting never breaks a pass */
      }
    }

    const t0 = Date.now();

    if (decision.action === 'skip') {
      const skipReason = decision.skipReason;
      const nowIso = new Date(now).toISOString();

      // Deferred to the single batched write after the loop (AI-315). The
      // mutate recomputes against the CURRENT entry at write time; the log
      // line and skip-too-long page below read the pass snapshot, matching
      // the values the old inline write persisted.
      skipBookkeeping.set(job.name, (prev) => ({
        ...prev,
        ...(skipReason === 'operator-active' ? { idleDeferredSince: prev.idleDeferredSince ?? nowIso } : {}),
        lastSkipAt: nowIso,
        lastSkipReason: skipReason,
        lastOutcome: 'skipped' as JobOutcome,
        consecutiveSkips: skipReason === 'not-due' ? 0 : prev.consecutiveSkips + 1,
        lastLoggedSkipReason: prev.lastLoggedSkipReason !== skipReason ? skipReason : prev.lastLoggedSkipReason,
      }));

      if (state?.lastLoggedSkipReason !== skipReason) {
        const level = skipReason === 'not-due' || skipReason === 'operator-active' ? 'info' : 'warn';
        log(level, 'maintenance', `${job.name}: skipped (${skipReason})`, {
          job: job.name,
          host,
          skipReason,
          ...(skipReason === 'operator-active' ? { reason: activityReason } : {}),
        });
      }

      await maybePageSkippedTooLong(
        job,
        host,
        everyMs,
        skipReason,
        now,
        state?.lastRunAt,
        state?.firstSeenAt ?? nowIso,
        skipReason === 'not-due' ? 0 : (state?.consecutiveSkips ?? 0) + 1,
        notify,
        job.idleDeadlineMs ?? idleCfg?.deadlineMs,
      );

      records.push({
        name: job.name,
        outcome: 'skipped',
        skipReason,
        durationMs: Date.now() - t0,
      });
      continue;
    }

    // action === 'run' — the slot was already claimed above, synchronously
    // with the decision.
    const gate = decision.gate;
    if (gate) {
      if (gate === 'deadline') log('info', 'maintenance', `${job.name}: running at idle deadline`, { job: job.name, host });
      const holds = job.holds ?? job.targets.map((t) => { try { return t.resolve(); } catch { return '(unresolvable target)'; } });
      void (opts.announceFn ?? announceGatedStart)({ kind: 'job', name: job.name, gate, holds, now }).catch(() => {});
    }
    if (opts.parallel) {
      // S8 (2026-09-11): started, not awaited. runJobToCompletion's own
      // completion handling performs the REAL ledger write, notify and
      // IN_FLIGHT release once the job actually finishes. Terminal .catch
      // (E19) so a throwing job can never surface as an unhandled rejection
      // and take the loop process down — runJobToCompletion itself already
      // turns job.run() throwing into a 'failed' ledger write, so this only
      // guards against updateJobState/log/notify themselves throwing
      // synchronously.
      runJobToCompletion(job, host, now, everyMs, notify, gate).catch((err) => {
        log('error', 'maintenance', `${job.name}: detached parallel run rejected unexpectedly`, {
          job: job.name,
          host,
          error: err?.message ?? String(err),
        });
      });
      records.push({
        name: job.name,
        outcome: 'started',
        durationMs: 0,
        ...(gate ? { gate } : {}),
      });
    } else {
      records.push(await runJobToCompletion(job, host, now, everyMs, notify, gate));
    }
  }

  if (skipBookkeeping.size > 0) {
    try {
      await updateJobsState(skipBookkeeping, now);
    } catch (err: any) {
      // Bookkeeping failure never aborts the pass — the records above are
      // already produced and the skips re-record next pass (AI-315).
      log('warn', 'maintenance', `skip bookkeeping write failed for ${skipBookkeeping.size} job(s)`, {
        host,
        jobs: skipBookkeeping.size,
        error: err?.message ?? String(err),
      });
    }
  }

  return records;
}

/** Read-only dry run. NEVER invokes job.run(). */
export async function previewJob(job: MaintenanceJob, nowMs: number = Date.now()): Promise<RetentionPreview[]> {
  const previews: RetentionPreview[] = [];

  for (const target of job.targets) {
    const resolvedPath = target.resolve();

    let dirStat;
    try {
      dirStat = await stat(resolvedPath);
    } catch {
      previews.push({ target, resolvedPath, exists: false, candidates: [] });
      continue;
    }

    if (!dirStat.isDirectory()) {
      previews.push({
        target,
        resolvedPath,
        exists: true,
        candidates: [],
        note: 'target is a file; contents are not enumerable by readdir (e.g. SQLite rows) — the job archives in place',
      });
      continue;
    }

    let entries: string[];
    try {
      entries = await readdir(resolvedPath);
    } catch (err: any) {
      previews.push({
        target,
        resolvedPath,
        exists: true,
        candidates: [],
        note: `unreadable: ${err?.code ?? 'unknown'}`,
      });
      continue;
    }

    const cutoff = nowMs - target.maxAgeMs;
    const matched = entries.filter((name) => target.match.test(name));
    const candidates: { path: string; mtimeMs: number }[] = [];
    for (const name of matched) {
      const fullPath = join(resolvedPath, name);
      try {
        const s = await stat(fullPath);
        if (s.mtimeMs < cutoff) {
          candidates.push({ path: fullPath, mtimeMs: s.mtimeMs });
        }
      } catch {
        // vanished between readdir and stat — skip
      }
    }
    candidates.sort((a, b) => a.mtimeMs - b.mtimeMs);

    previews.push({
      target,
      resolvedPath,
      exists: true,
      candidates: candidates.map((c) => c.path),
    });
  }

  return previews;
}
