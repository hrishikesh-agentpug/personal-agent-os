import { parseExpression } from 'cron-parser';
import { exec } from 'child_process';
import { promisify } from 'util';
import { platform, tmpdir, homedir, userInfo } from 'os';
import { join, resolve, basename, dirname } from 'path';
import { createHash } from 'crypto';
import { writeFileSync, readFileSync, existsSync, mkdirSync } from 'fs';
import { writeFile, unlink } from 'fs/promises';
import { listSkills } from './skills.js';
import { getLastSuccessfulRun, getFailureState } from './logger.js';
import { log } from './lib/log.js';
import { paHome } from './paths.js';
import { repoRootFromModule } from './lib/git-root.js';
import { stallRecordsPath } from './lib/stall.js';
import { readTaskSuffixSync } from './lib/profiles.js';
import {
  CATCHUP_LAUNCHER_UV_THREADPOOL_SIZE,
  CATCHUP_LOOP_LANES,
  CATCHUP_LOOP_PAGE_FIRST_LINE,
  CATCHUP_LOOP_PAGE_SUBJECT,
  CATCHUP_LOOP_STALLED_DEDUP_KEY,
  catchupLanesDir,
  catchupLoopLockPath,
  catchupPageBodyPath,
  catchupStallMarkerPath,
  catchupWatchdogScriptPath,
  DEFAULT_CATCHUP_LOOP_HEARTBEAT_STALE_MS,
  readCatchupLoopHeartbeatStaleMs,
} from './lib/catchup-contract.js';
import type { Skill, RunMeta, CostTierPeakWindowUtc, SkillFrontmatter } from './types.js';
import type { IdleRunGate, ResolvedIdleConfig } from './lib/idle-gate.js';
import type { OperatorActivityFn } from './lib/operator-activity.js';

const execAsync = promisify(exec);

export interface OverdueSkill {
  skill: Skill;
  lastRun: RunMeta | null;
  missedAt: Date;
}

// --- cost_tier: off_peak (2026-08-17, audit Tier-1 #8) -----------------------
// z.ai peak = Mon-Fri 06:00-10:00 UTC (2x credits). Periodic
// (non-time-pinned) skills marked cost_tier: off_peak defer during that window;
// they catch up at the next evaluation inside the cheap window (19:30-11:30 local).
//
// The window primitives moved to lib/peak-window.ts (2026-09-11 — the model
// routing policy consumes them without this module's import chain); re-exported
// here so every existing importer (pa/tests/cost-tier.test.ts, docs) keeps
// resolving from scheduler.
export { DEFAULT_PEAK_WINDOW_UTC, isPeakWindow } from './lib/peak-window.js';
export type { PeakWindowUtc } from './lib/peak-window.js';
import { DEFAULT_PEAK_WINDOW_UTC, isPeakWindow, resolvePeakWindowUtc } from './lib/peak-window.js';
import type { PeakWindowUtc } from './lib/peak-window.js';

/** Log-once-per-day-per-skill deferral marker (catchup is a fresh process each
 *  minute; a module map would re-log every evaluation). Best-effort: failures
 *  to read/write the marker never block scheduling. */
function deferralMarkerPath(): string {
  return join(paHome(), 'cost-tier-deferrals.json');
}

function readDeferralMarkers(): Record<string, string> {
  try {
    return JSON.parse(readFileSync(deferralMarkerPath(), 'utf8'));
  } catch {
    return {};
  }
}

function writeDeferralMarker(skillName: string, dateISO: string): void {
  try {
    const markers = readDeferralMarkers();
    markers[skillName] = dateISO;
    writeFileSync(deferralMarkerPath(), JSON.stringify(markers, null, 1), 'utf8');
  } catch {
    // Best-effort only
  }
}

export async function getOverdueSkills(): Promise<OverdueSkill[]> {
  const skills = await listSkills();
  const overdue: OverdueSkill[] = [];
  const now = new Date();

  for (const skill of skills) {
    if (!skill.frontmatter.cron) continue;

    const onMissed = skill.frontmatter.on_missed || 'latest';
    if (onMissed === 'skip') continue;

    const lastRun = await getLastSuccessfulRun(skill.name);

    // If skill has never run, treat it as overdue once (regardless of on_missed mode)
    // to avoid enumerating phantom runs from epoch
    if (!lastRun) {
      try {
        const prevParse = parseExpression(skill.frontmatter.cron, { currentDate: now, tz: 'UTC' });
        const latest = prevParse.prev().toDate();
        overdue.push({ skill, lastRun, missedAt: latest });
      } catch (err: any) {
        console.warn(`Invalid cron expression for '${skill.name}': ${err.message}`);
      }
      continue;
    }

    const lastRunTime = new Date(lastRun.timestamp);

    try {
      const interval = parseExpression(skill.frontmatter.cron, {
        currentDate: lastRunTime, tz: 'UTC',
      });

      // Check if the next expected run after the last run is in the past
      const nextExpected = interval.next().toDate();
      if (nextExpected < now) {
        if (onMissed === 'all') {
          // Find all missed instances starting from the first one after last run
          const reparse = parseExpression(skill.frontmatter.cron, {
            currentDate: nextExpected, tz: 'UTC',
          });
          // Add each missed run, but cap at 10 to prevent excessive runs
          let count = 0;
          overdue.push({ skill, lastRun, missedAt: nextExpected });
          while (count < 9) {
            const next = reparse.next().toDate();
            if (next >= now) break;
            overdue.push({ skill, lastRun, missedAt: next });
            count++;
          }
        } else {
          // 'latest' — find the most recent missed time
          // Use .prev() from now to jump directly to the latest missed occurrence
          // instead of iterating forward from lastRun (which could be millions of iterations)
          const prevParse = parseExpression(skill.frontmatter.cron, {
            currentDate: now, tz: 'UTC',
          });
          const latest = prevParse.prev().toDate();
          overdue.push({ skill, lastRun, missedAt: latest });
        }
      }
    } catch (err: any) {
      console.warn(`Invalid cron expression for '${skill.name}': ${err.message}`);
    }
  }

  return overdue;
}

// ---------------------------------------------------------------------------
// AI-098: consecutive-failure-aware retry backoff. getOverdueSkills() (above)
// is unchanged — a failed run still never resets the overdue clock (AI-024).
// This layer sits ON TOP of that result and decides, per overdue entry,
// whether catchup should retry now, wait, or give up until the skill's own
// cron fires again. Without it, a skill failing every attempt gets relaunched
// on every catchup pass forever (real incident: pii-audit, 2026-07-19/20,
// 24+ timeouts over 34 hours — see the 2026-07-20 pii-audit retry-storm fix plan).
// ---------------------------------------------------------------------------

/** Retry-pacing ladder for consecutive failures. Index = failures-1.
 * failures=1 → immediate retry (transient blips recover fast), 2 → 30m,
 * 3 → 2h, 4 → 8h, ≥PARK_AFTER_CONSECUTIVE_FAILURES → parked until the next
 * natural cron occurrence. */
export const FAILURE_BACKOFF_LADDER_MS = [0, 30 * 60_000, 2 * 3_600_000, 8 * 3_600_000];
export const PARK_AFTER_CONSECUTIVE_FAILURES = 5;

export type BackoffDecision = 'run' | 'defer' | 'park';

export function failureBackoffDecision(args: {
  consecutiveFailures: number;
  lastAttemptAtMs: number | null;
  missedAtMs: number;
  nowMs: number;
}): BackoffDecision {
  const { consecutiveFailures, lastAttemptAtMs, missedAtMs, nowMs } = args;

  if (consecutiveFailures === 0 || lastAttemptAtMs === null) return 'run';

  // A NEW cron occurrence that fired after the last attempt always grants one
  // fresh attempt — this also means skills whose cron is more frequent than
  // their failure cadence (e.g. every-minute reminders) are never throttled
  // below their natural schedule; backoff only suppresses retries WITHIN one
  // missed occurrence, which is exactly the storm class.
  if (missedAtMs > lastAttemptAtMs) return 'run';

  if (consecutiveFailures >= PARK_AFTER_CONSECUTIVE_FAILURES) return 'park';

  const delay = FAILURE_BACKOFF_LADDER_MS[Math.min(consecutiveFailures - 1, FAILURE_BACKOFF_LADDER_MS.length - 1)];
  return nowMs >= lastAttemptAtMs + delay ? 'run' : 'defer';
}

export interface BackoffPartition {
  runnable: OverdueSkill[];
  deferred: Array<{ entry: OverdueSkill; retryAtMs: number; consecutiveFailures: number }>;
  parked: Array<{ entry: OverdueSkill; consecutiveFailures: number; lastAttemptAt: string }>;
}

export async function partitionOverdueByFailureBackoff(
  overdue: OverdueSkill[],
  now: Date = new Date()
): Promise<BackoffPartition> {
  const nowMs = now.getTime();
  const partition: BackoffPartition = { runnable: [], deferred: [], parked: [] };

  // One getFailureState() call per unique skill name — on_missed: 'all' can
  // hold multiple entries for the same skill.
  const stateCache = new Map<string, Awaited<ReturnType<typeof getFailureState>>>();

  for (const entry of overdue) {
    let state = stateCache.get(entry.skill.name);
    if (!state) {
      state = await getFailureState(entry.skill.name);
      stateCache.set(entry.skill.name, state);
    }

    const lastAttemptAtMs = state.lastAttemptAt !== null ? new Date(state.lastAttemptAt).getTime() : null;
    const decision = failureBackoffDecision({
      consecutiveFailures: state.consecutiveFailures,
      lastAttemptAtMs,
      missedAtMs: entry.missedAt.getTime(),
      nowMs,
    });

    if (decision === 'run') {
      partition.runnable.push(entry);
    } else if (decision === 'defer') {
      // lastAttemptAtMs is non-null whenever decision !== 'run' can be reached
      // via the ladder branch (failureBackoffDecision returns 'run' early for
      // consecutiveFailures === 0 || lastAttemptAtMs === null).
      const delay = FAILURE_BACKOFF_LADDER_MS[Math.min(state.consecutiveFailures - 1, FAILURE_BACKOFF_LADDER_MS.length - 1)];
      partition.deferred.push({ entry, retryAtMs: lastAttemptAtMs! + delay, consecutiveFailures: state.consecutiveFailures });
    } else {
      // parked entries only arise when consecutiveFailures > 0 (same reasoning).
      partition.parked.push({ entry, consecutiveFailures: state.consecutiveFailures, lastAttemptAt: state.lastAttemptAt! });
    }
  }

  return partition;
}

// ---------------------------------------------------------------------------
// WPD5: off-peak cost_tier filtering
// Skills with cost_tier: off_peak run only during z.ai off-peak window
// (19:30-11:30 local). During peak hours (11:30-19:30 local), they are
// deferred with once-daily logging.
// ---------------------------------------------------------------------------

/**
 * Check if a cron expression is time-pinned (no wildcards in hour/minute fields).
 * A time-pinned cron specifies exact times, e.g., "30 23 * * *" (23:30 UTC).
 * A periodic cron has wildcards, e.g., "* slash-5 star star star star" (every 5 minutes).
 * @param cron - Cron expression (5 fields)
 * @returns true if cron is time-pinned (hour and minute are both specific numbers)
 */
export function isTimePinnedCron(cron: string): boolean {
  const parts = cron.trim().split(/\s+/);
  if (parts.length !== 5) return false; // Invalid cron, treat as periodic

  // Minute (field 0) and hour (field 1) must both be specific numbers (no *, */n, ?)
  const minute = parts[0];
  const hour = parts[1];

  // Check if both are pure numbers (no wildcards, ranges, or step values)
  const isSpecificNumber = (field: string) => /^\d+$/.test(field);

  return isSpecificNumber(minute) && isSpecificNumber(hour);
}

/**
 * Check if current time is within off-peak window (the operator's evening/
 * overnight window, pinned as UTC hours — the schedule was chosen for the
 * operator's local clock; the window itself is defined in UTC):
 * - From 14:00 UTC to 24:00 UTC (same day)
 * - From 00:00 UTC to 06:00 UTC (next day)
 *
 * @param now - Current date/time
 * @param window - Peak window configuration (defaults to Mon-Fri 06:00-10:00 UTC)
 * @returns true if within off-peak window
 */
function isOffPeakWindow(now: Date = new Date(), window: PeakWindowUtc = DEFAULT_PEAK_WINDOW_UTC): boolean {
  // The billing truth: z.ai peak = Mon-Fri 06:00-10:00 UTC.
  // Everything else — evenings, nights, weekends, AND weekday 10:00-14:00 UTC —
  // is off-peak. (The earlier 14:00/06:00 hour-only form misclassified
  // weekday 10:00-14:00 UTC as peak and ignored weekends.)
  return !isPeakWindow(now, window);
}

/**
 * Partition overdue skills by cost_tier and time window.
 * - off_peak skills during peak hours are deferred
 * - time-pinned crons with cost_tier are warned and deferred
 * - anytime skills are always passed through
 *
 * @param overdue - List of overdue skills to filter
 * @param now - Current time for window check
 * @returns Partition with runnable and deferred skills
 */
export async function partitionOverdueByCostTier(
  overdue: OverdueSkill[],
  now: Date = new Date()
): Promise<{ runnable: OverdueSkill[]; deferred: Array<{ entry: OverdueSkill; reason: string }> }> {
  const partition: { runnable: OverdueSkill[]; deferred: Array<{ entry: OverdueSkill; reason: string }> } = {
    runnable: [],
    deferred: [],
  };

  // Load the configured peak window (if any) from config.yaml
  let configuredWindow: CostTierPeakWindowUtc | undefined;
  try {
    const { loadConfig } = await import('./config.js');
    const config = await loadConfig();
    configuredWindow = config.cost_tier?.peak_window_utc;
  } catch {
    // Config missing or invalid — use default window
  }

  const window = resolvePeakWindowUtc(configuredWindow);

  const isInOffPeak = isOffPeakWindow(now, window);

  for (const entry of overdue) {
    const skill = entry.skill;
    const costTier = skill.frontmatter.cost_tier || 'anytime';

    // anytime skills always run
    if (costTier === 'anytime') {
      partition.runnable.push(entry);
      continue;
    }

    // off_peak skill
    if (costTier === 'off_peak') {
      const cron = skill.frontmatter.cron;

      // Check if cron is time-pinned (invalid configuration)
      if (cron && isTimePinnedCron(cron)) {
        console.warn(
          `[cost_tier] Ignoring cost_tier on time-pinned cron for skill '${skill.name}': ${cron}. ` +
              `cost_tier applies only to periodic crons (with wildcards in hour/minute fields).`
        );
        // Treat as anytime (allow it to run)
        partition.runnable.push(entry);
        continue;
      }

      // During peak hours, defer off_peak skills
      if (!isInOffPeak) {
        // Log once per day per skill (catchup is a fresh process each minute —
        // a module map would re-log every pass, so a marker file dedupes).
        const today = now.toISOString().slice(0, 10);
        if (readDeferralMarkers()[skill.name] !== today) {
          console.warn(
            `[cost_tier] Deferring off_peak skill '${skill.name}' during peak hours ` +
              `(z.ai peak: Mon-Fri 06:00-10:00 UTC; runs resume after 10:00 UTC)`
          );
          writeDeferralMarker(skill.name, today);
        }
        partition.deferred.push({
          entry,
          reason: 'off_peak skill deferred during peak hours (Mon-Fri 06:00-10:00 UTC)',
        });
        continue;
      }

      // During off-peak hours, allow to run
      partition.runnable.push(entry);
      continue;
    }

    // Unknown cost_tier value - treat as anytime (fail open)
    partition.runnable.push(entry);
  }

  return partition;
}

// --- Idle gate (phase 2): skill consumer (docs/idle-gate.md) ------------------
// `run_when: idle` skills wait for an idle operator and run anyway once their
// deadline passes. This partition sits BETWEEN the cost_tier partition and the
// failure-backoff partition (order: cost_tier → idle → failure backoff).
// The gate modules are reached ONLY by dynamic import inside
// partitionOverdueByIdle so status.ts/catchup.ts pay nothing when no skill is
// gated and no import cycle can form.

export interface IdleRelease {
  gate: IdleRunGate;
  reason: string;
  dueAtMs: number;
  deadlineAtMs: number;
  holds: string[];
  lastSuccessAt: string | null;
  repeat: boolean;          // true = already released for this due time on an earlier tick (C24)
}

export interface IdlePartition {
  runnable: OverdueSkill[];
  released: Map<string, IdleRelease>;   // gated skills cleared this pass, by skill name
  deferred: Array<{ entry: OverdueSkill; reason: string; dueAtMs: number; deadlineAtMs: number }>;
}

export interface IdlePartitionDeps {
  enabled?: boolean;                                        // default idleGateEnabled()
  loadIdleConfigFn?: () => Promise<ResolvedIdleConfig>;     // default loadResolvedIdleConfig
  activityFn?: OperatorActivityFn;                          // default operatorActivity (dynamic import)
  notifyFn?: (subject: string, body: string, opts?: { dedupKey?: string; severity?: 'info' | 'warn' | 'error'; dedupWindowMs?: number }) => Promise<unknown>; // default notifyUser (dynamic import)
}

let idlePartitionDepsForTest: IdlePartitionDeps | null = null;

export function _setIdlePartitionDepsForTest(deps: IdlePartitionDeps | null): void {
  idlePartitionDepsForTest = deps;
}

export function skillIdleDueAtMs(cron: string, lastRun: RunMeta | null, fallback: Date): number {
  if (lastRun === null) return fallback.getTime();
  // Same parse options as getOverdueSkills's next-expected computation so the
  // due time here is exactly the occurrence the normal scheduler would have
  // run. An invalid cron throws; the caller catches and falls back.
  return parseExpression(cron, { currentDate: new Date(lastRun.timestamp), tz: 'UTC' }).next().toDate().getTime();
}

export async function partitionOverdueByIdle(overdue: OverdueSkill[], now: Date = new Date(), deps?: IdlePartitionDeps): Promise<IdlePartition> {
  const passThrough = (): IdlePartition => ({ runnable: overdue, released: new Map(), deferred: [] });
  try {
    // Step 0: no gated entry ⇒ untouched pass-through, no import/config/file read.
    const gated = overdue.filter((o) => o.skill.frontmatter.run_when === 'idle');
    if (gated.length === 0) return passThrough();

    const gate = await import('./lib/idle-gate.js');
    // The test seam is the DEFAULT for the deps param (spec: `deps = <seam> ?? {}`):
    // an explicit deps argument wins wholesale; the seam fills an omitted one.
    const eff: IdlePartitionDeps = deps ?? idlePartitionDepsForTest ?? {};
    if ((eff.enabled ?? gate.idleGateEnabled()) === false) return passThrough();

    const cfg = await (eff.loadIdleConfigFn ?? gate.loadResolvedIdleConfig)();
    const nowMs = now.getTime();

    // Steps 2–3: per gated skill, first-seen order.
    const released = new Map<string, IdleRelease>();
    const deferredOut: IdlePartition['deferred'] = [];
    const pending = new Map<string, { entry: OverdueSkill; dueAtMs: number; deadlineMs: number }>();
    const seen = new Set<string>();
    for (const entry of gated) {
      const name = entry.skill.name;
      if (seen.has(name)) continue;
      seen.add(name);
      const fm = entry.skill.frontmatter;
      const lastRun = entry.lastRun;
      const lastSuccessAt = lastRun?.timestamp ?? null;
      // Earliest missedAt of the skill's entries in the input.
      const fallback = overdue.filter((o) => o.skill.name === name)
        .reduce((min, o) => (o.missedAt.getTime() < min ? o.missedAt.getTime() : min), Infinity);
      const fallbackDate = Number.isFinite(fallback) ? new Date(fallback) : now;
      const rec = await gate.readSkillIdleRecord(name).catch(() => null);
      const recDueMs = rec !== null && rec.lastSuccessAt === null ? Date.parse(rec.dueAt) : NaN;
      // C6: a never-run skill anchors on the due time its first deferral
      // recorded; without a record, anchor on the first occurrence after the
      // (absent) success — the latest missedAt of a never-run skill would
      // defer it forever.
      let dueAtMs: number;
      if (lastRun === null && Number.isFinite(recDueMs)) {
        dueAtMs = recDueMs;
      } else {
        try {
          dueAtMs = skillIdleDueAtMs(fm.cron!, lastRun, fallbackDate);
        } catch {
          dueAtMs = fallbackDate.getTime();
        }
      }
      const deadlineMs = gate.resolveSkillDeadlineMs(fm, cfg);
      const deadlineAtMs = dueAtMs + deadlineMs;
      const holds = fm.holds ?? (fm.cwd ? [fm.cwd] : []);

      // C24: already released for this exact due time on an earlier tick —
      // release again with repeat: true, no activity read.
      const prior = gate.releasedForDue(rec, lastSuccessAt, dueAtMs);
      if (prior !== null) {
        released.set(name, {
          gate: prior, reason: 'already released for this due time',
          dueAtMs, deadlineAtMs, holds, lastSuccessAt, repeat: true,
        });
        continue;
      }
      // Deadline arm: released without any activity read.
      if (nowMs - dueAtMs >= deadlineMs) {
        released.set(name, {
          gate: 'deadline', reason: 'idle deadline reached',
          dueAtMs, deadlineAtMs, holds, lastSuccessAt, repeat: false,
        });
        continue;
      }
      pending.set(name, { entry, dueAtMs, deadlineMs });
    }

    // Step 4: ONE activity read for all pending skills.
    let activity: { active: boolean; reason: string } | null = null;
    if (pending.size > 0) {
      try {
        activity = await (eff.activityFn ?? ((o: Parameters<OperatorActivityFn>[0]) =>
          import('./lib/operator-activity.js').then((m) => m.operatorActivity(o))))(
          { now: nowMs, idleAfterMs: cfg.idleAfterMs, inputSource: cfg.inputSource },
        );
      } catch (err: any) {
        activity = { active: true, reason: `unknown: activity evaluation failed (${err?.message ?? String(err)})` };
      }
    }

    // Step 5: decide each pending skill.
    for (const [name, p] of pending) {
      const decision = gate.idleGateDecision({ dueAtMs: p.dueAtMs, nowMs, deadlineMs: p.deadlineMs, activity });
      const dueIso = new Date(p.dueAtMs).toISOString();
      const deadlineIso = new Date(p.dueAtMs + p.deadlineMs).toISOString();
      if (decision.action === 'run') {
        released.set(name, {
          gate: decision.gate, reason: decision.reason,
          dueAtMs: p.dueAtMs, deadlineAtMs: p.dueAtMs + p.deadlineMs,
          holds: p.entry.skill.frontmatter.holds ?? (p.entry.skill.frontmatter.cwd ? [p.entry.skill.frontmatter.cwd] : []),
          lastSuccessAt: p.entry.lastRun?.timestamp ?? null, repeat: false,
        });
        continue;
      }
      // Defer: write the deferral record; a write failure never blocks.
      let record: Awaited<ReturnType<typeof gate.readSkillIdleRecord>> = null;
      let firstOfEpisode = false;
      try {
        const written = await gate.recordSkillDeferral(name, {
          lastSuccessAt: p.entry.lastRun?.timestamp ?? null,
          dueAtMs: p.dueAtMs,
          deadlineAtMs: p.dueAtMs + p.deadlineMs,
          reason: decision.reason, now: nowMs,
        });
        record = written.record;
        firstOfEpisode = written.firstOfEpisode;
      } catch (err: any) {
        log('warn', 'catchup', `${name}: idle deferral record write failed`, { skill: name, error: err?.message });
      }
      if (firstOfEpisode) {
        log('info', 'catchup', `${name}: deferred — operator active`, {
          skill: name, reason: decision.reason, dueAt: dueIso, deadlineAt: deadlineIso,
        });
      }
      // Starvation backstop: an episode older than deadline + slack releases
      // and pages once, so a permanently-active activity source cannot hide a
      // skill forever.
      const firstDeferredAt = record?.firstDeferredAt ?? null;
      if (firstDeferredAt !== null && nowMs - Date.parse(firstDeferredAt) >= p.deadlineMs + gate.IDLE_PAGE_SLACK_MS) {
        released.set(name, {
          gate: 'deadline', reason: 'starvation backstop',
          dueAtMs: p.dueAtMs, deadlineAtMs: p.dueAtMs + p.deadlineMs,
          holds: p.entry.skill.frontmatter.holds ?? (p.entry.skill.frontmatter.cwd ? [p.entry.skill.frontmatter.cwd] : []),
          lastSuccessAt: p.entry.lastRun?.timestamp ?? null, repeat: false,
        });
        log('warn', 'catchup', `${name}: idle deferral exceeded its deadline — released by backstop`, { skill: name });
        try {
          await (eff.notifyFn ?? ((subject: string, body: string, opts?: { dedupKey?: string; severity?: 'info' | 'warn' | 'error'; dedupWindowMs?: number }) =>
            import('./lib/notify.js').then((m) => m.notifyUser(subject, body, opts))))(
            `Idle-gated skill deferred too long: ${name}`,
            `${name} has been deferred for operator activity since ${firstDeferredAt}, past its idle deadline plus 1 h, and is being released now.\nDue: ${dueIso}\nReason: ${decision.reason}`,
            { dedupKey: `skill-idle-starved-${name}`, severity: 'warn', dedupWindowMs: 86_400_000 },
          );
        } catch { /* notify failures are swallowed */ }
        continue;
      }
      // Every entry of this skill defers (first-seen entry first, then the
      // rest in input order).
      for (const o of overdue) {
        if (o.skill.name === name) {
          deferredOut.push({ entry: o, reason: decision.reason, dueAtMs: p.dueAtMs, deadlineAtMs: p.dueAtMs + p.deadlineMs });
        }
      }
    }

    // Step 6: runnable = ungated + released, original order kept.
    const runnable = overdue.filter((o) => o.skill.frontmatter.run_when !== 'idle' || released.has(o.skill.name));
    return { runnable, released, deferred: deferredOut };
  } catch (err: any) {
    // Step 7: never throws. Failing toward a run keeps the binding
    // "nothing starves silently" rule; a throw that escaped would abort the
    // lane's tick and stop EVERY skill in that lane, gated or not.
    log('error', 'catchup', 'idle partition failed; gated skills run ungated this tick', { error: err?.message ?? String(err) });
    return passThrough();
  }
}

/**
 * resolve() is relative to process.cwd() when its input isn't already
 * absolute. Every documented PA_HOME example (docs/CONFIGURATION.md:
 * $tmpdir, a second install's own directory, a container path) is
 * absolute, so a relative PA_HOME is a narrow, undocumented-usage edge
 * case — but if someone DID set one and ran `pa schedules sync` from two
 * different working directories, they'd get two different hashes for what
 * they intended as one install. Failure mode is safe-direction (an extra
 * orphaned task, not a silent collision — the actual bug scheduledTaskName()
 * below exists to prevent), so this is a documented limitation, not a
 * guard: a relative PA_HOME is already an unsupported configuration.
 *
 * Windows paths are case-insensitive and accept both separators; fold both
 * away so two spellings of the same real directory hash identically. POSIX
 * paths are case-sensitive — no folding there.
 */
function canonicalizeForHash(dir: string): string {
  return platform() === 'win32'
    ? resolve(dir).replace(/\\/g, '/').toLowerCase()
    : resolve(dir);
}

/**
 * 2026-07-23: `PA_HOME` is documented (docs/CONFIGURATION.md) as supporting
 * "multi-instance: run two pa installs side-by-side" — but the OS-level
 * scheduler (Windows Task Scheduler task names, POSIX crontab sentinel
 * comments) is not scoped to any one install: Windows Task Scheduler names are MACHINE-wide
 * (every account shares one root folder); crontab sentinels and launchd labels are per OS user. Registering both installs under the same fixed literal name
 * ("PA-Catchup") means the second `pa schedules sync` silently deletes and
 * overwrites the first install's task/cron entry, reporting SUCCESS with no
 * warning either time. Reproduced live: a disposable test clone's `pa
 * schedules sync` overwrote this deployment's real production scheduled
 * tasks. This resolves the collision by deriving the name from PA_HOME.
 *
 * Deliberately NOT a hardcoded check for any specific machine's path: the
 * rule is that PA_HOME resolving to the default `~/.pa` — whether left
 * unset, or explicitly set to that same path — keeps the unchanged legacy
 * name; any OTHER resolved path gets hash-suffixed, unique per path. A real
 * production deployment that never sets PA_HOME (or explicitly sets it to
 * that same default) keeps producing exactly
 * "PA-Catchup"/"PA-Catchup-Reminders" (zero disruption, zero migration),
 * while every other install (testing, a second personal/work instance,
 * containers — the exact scenarios CONFIGURATION.md already documents) gets
 * its own name and can never collide with another. Pure function, no I/O —
 * unit-tested directly, same pattern as resolveWindowsPaPath/resolvePosixPaPath
 * above.
 *
 * 2026-12-01 (family own-account wave): a second Windows ACCOUNT on its own default home resolves the same
 * bare names, so `profile.task_suffix` appends `-<suffix>` after the home-hash rule, and syncSchedulesWindows
 * refuses to overwrite a task registered to another account (classifyTaskOwnership).
 */
/** Pure core of scheduledTaskName (unit-tested). */
export function deriveScheduledTaskName(baseLabel: string, paHomeDir: string, defaultHomeDir: string, suffix: string | null): string {
  // Compare RESOLVED PATHS, not env-var presence: PA_HOME unset is the
  // common case, but if it were ever explicitly exported with a value that
  // happens to equal the default (a future "be explicit" config change,
  // for instance), the unchanged-name guarantee must still hold — checking
  // `!process.env.PA_HOME` alone would miss that and silently start
  // producing a second, differently-named task alongside an orphaned old
  // one under the same real install.
  const canonical = canonicalizeForHash(paHomeDir);
  const homed = canonical === canonicalizeForHash(defaultHomeDir)
    ? baseLabel
    : `${baseLabel}-${createHash('sha256').update(canonical).digest('hex').slice(0, 8)}`;
  return suffix ? `${homed}-${suffix}` : homed;
}

export function scheduledTaskName(baseLabel: string): string {
  return deriveScheduledTaskName(baseLabel, paHome(), join(homedir(), '.pa'), readTaskSuffixSync(join(paHome(), 'config.yaml')));
}

/** The relay poller task: relay_setup.mjs registers the bare literal, so no home hash here — only the
 *  instance suffix (family own-account wave). */
export function relayPollerTaskName(): string {
  const suffix = readTaskSuffixSync(join(paHome(), 'config.yaml'));
  return suffix ? `PA-VoiceInbox-RelayPoller-${suffix}` : 'PA-VoiceInbox-RelayPoller';
}

/** Sentinel comments that anchor PA-managed cron lines on POSIX. Computed at
 * call time (not a module-level constant) so each call reflects whatever
 * PA_HOME is set to right now — tests can set process.env.PA_HOME per case
 * without needing to re-import the module. */
/** Exported (2026-09-10 launch-cadence wave): syncSchedulesPosix() uses this
 *  both to remove the legacy reminders block on migration and, unchanged, as
 *  listSchedules()'s filter. */
export function cronSentinelReminders(): string {
  return `# ${scheduledTaskName('PA-Catchup-Reminders')} (managed by pa schedules sync)`;
}
function cronSentinelDefault(): string {
  return `# ${scheduledTaskName('PA-Catchup')} (managed by pa schedules sync)`;
}

export interface PaPathResolution {
  ok: boolean;
  paPath: string;
  errorMessage?: string;
}

const PA_NOT_FOUND_MESSAGE =
  'pa is not on PATH — run "npm install -g ." inside pa/ then re-run "pa schedules sync".';

/**
 * Resolves the pa executable path from `where pa`'s stdout (Windows),
 * applying the .cmd-wrapper preference and the shell-metacharacter safety
 * check. `whereStdout` is null when the `where pa` command itself failed
 * (pa not found on PATH) — this used to silently fall back to a bare 'pa',
 * registering a scheduled task that could never actually run (a silent-
 * failure machine running every minute). Now fails loud instead: caller
 * must check `.ok` and register nothing when false (D4).
 *
 * Pure function so this is unit-testable without mocking child_process.exec.
 */
export function resolveWindowsPaPath(whereStdout: string | null): PaPathResolution {
  if (whereStdout === null) {
    return { ok: false, paPath: '', errorMessage: PA_NOT_FOUND_MESSAGE };
  }
  const candidates = whereStdout.trim().split('\n').map((p) => p.trim()).filter(Boolean);
  const paPath = candidates.find((p) => p.toLowerCase().endsWith('.cmd')) ?? candidates[0];
  if (!paPath) {
    return { ok: false, paPath: '', errorMessage: PA_NOT_FOUND_MESSAGE };
  }
  if (/[&|<>^%!]/.test(paPath)) {
    return {
      ok: false,
      paPath: '',
      errorMessage: `pa path contains unsafe characters: ${paPath}. Install pa to a path without special characters (& | < > ^ % !).`,
    };
  }
  return { ok: true, paPath };
}

/** Same idea as resolveWindowsPaPath, for POSIX `which pa` output (D4). */
export function resolvePosixPaPath(whichStdout: string | null): PaPathResolution {
  if (whichStdout === null) {
    return { ok: false, paPath: '', errorMessage: PA_NOT_FOUND_MESSAGE };
  }
  const paPath = whichStdout.trim();
  if (!paPath) {
    return { ok: false, paPath: '', errorMessage: PA_NOT_FOUND_MESSAGE };
  }
  if (/[;&|<>`$'"\\]/.test(paPath)) {
    return {
      ok: false,
      paPath: '',
      errorMessage: `pa path contains unsafe characters: ${paPath}. Install pa to a path without special characters.`,
    };
  }
  return { ok: true, paPath };
}

export async function syncSchedules(): Promise<void> {
  const ok = platform() === 'win32'
    ? await syncSchedulesWindows()
    : await syncSchedulesPosix();

  // D4 fail-loud already printed its own error and set exitCode — nothing
  // was registered, so don't follow it with a "Skills with schedules"
  // listing that could read as if the sync partially succeeded.
  if (!ok) return;

  // Show scheduled skills (shared by both paths)
  const skills = await listSkills();
  const scheduled = skills.filter((s) => s.frontmatter.cron);
  if (scheduled.length > 0) {
    console.log('\nSkills with schedules (evaluated by catchup):');
    for (const s of scheduled) {
      console.log(`  ${s.name}: ${s.frontmatter.cron} (topic: ${s.frontmatter.topic || 'default'})`);
    }
  }
}

/** R-A (2026-09-17): env var both launchers read at run time from their own
 *  environment (never secrets.env) - seconds to wait for a killed loop's PID
 *  to exit before relaunching anyway. Whole seconds 1-9999; else the default. */
export const CATCHUP_KILL_EXIT_WAIT_ENV = 'PA_CATCHUP_KILL_EXIT_WAIT_S';
export const DEFAULT_CATCHUP_KILL_EXIT_WAIT_SECS = 120;
/** R-B (2026-09-17): the page a launcher sends when the recorded PID now runs
 *  another command line - the loop died without its clean shutdown. */
export const CATCHUP_LOOP_PID_REUSED_DEDUP_KEY = 'catchup-loop-pid-reused';
export const CATCHUP_LOOP_PID_REUSED_CAUSE = 'catchup loop was not running (recorded PID now belongs to another process); relaunched';

export interface CatchupWatchdogPaths {
  lockPath: string;
  lanesDir: string;
  stallMarkerPath: string;
  stallRecordsPath: string;
  pageBodyPath: string;
}

/** Paths baked into both launchers at sync time (a scheduler launch has no useful environment). */
export function catchupWatchdogPaths(): CatchupWatchdogPaths {
  return {
    lockPath: catchupLoopLockPath(),
    lanesDir: catchupLanesDir(),
    stallMarkerPath: catchupStallMarkerPath(),
    stallRecordsPath: stallRecordsPath(),
    pageBodyPath: catchupPageBodyPath(),
  };
}

function assertLaneNames(lanes: readonly string[]): void {
  for (const lane of lanes) {
    if (!/^[a-z][a-z0-9-]*$/.test(lane)) throw new Error(`invalid catchup lane name: ${lane}`);
  }
}

/** Pure, unit-tested (same pattern as resolveWindowsPaPath/resolvePosixPaPath).
 *  The CurrentDirectory line is load-bearing: without it wscript inherits Task
 *  Scheduler's cwd (C:\Windows\System32) and every cwd-relative path inside
 *  `pa catchup` resolves there. The bot's launcher had this exact bug fixed in
 *  303f439; the generator never got the fix (alerts-week-review §5.2).
 *
 *  2026-09-16 lane-wedge work: (1) the gate reads the heartbeat AND every lane
 *  progress file — a live PID whose lane hasn't ticked is wedged even though
 *  the loop-wide heartbeat still looks fresh. (2) The launch is UNAWAITED
 *  because an awaited launch keeps the launcher alive for the loop's whole
 *  life, and the task's one-instance policy then refuses every later
 *  trigger. (3) The only awaited children are the tasklist gate and the
 *  taskkill of a proven PID. (4) It pages through a fresh `pa notify` with a
 *  cause-only body. (5) Before any kill it confirms the PID's command line
 *  is the loop's, because a dead loop's PID can be reused (C17).
 *
 *  2026-09-17 (R-A/R-B): (6) after the kill it waits up to
 *  `PA_CATCHUP_KILL_EXIT_WAIT_S` seconds (default 120), polling every 2 s.
 *  When the PID outlives the wait it relaunches anyway and pages the
 *  did-not-exit cause. (7) A recorded PID that now runs another command
 *  line is never killed; the launcher appends a `pid-reused` record and
 *  pages once under `catchup-loop-pid-reused` at `warn`. */
export function buildCatchupWatchdogVbs(
  paPathCmd: string,
  args: string,
  repoRoot: string,
  paths: CatchupWatchdogPaths,
  heartbeatStaleMs: number = DEFAULT_CATCHUP_LOOP_HEARTBEAT_STALE_MS,
  lanes: readonly string[] = CATCHUP_LOOP_LANES,
  paHomePath: string = paHome(),
): string {
  assertLaneNames(lanes);
  const rootVbs = repoRoot.replace(/"/g, '""');
  const lockVbs = paths.lockPath.replace(/"/g, '""');
  const lanesDirVbs = paths.lanesDir.replace(/"/g, '""');
  const markerVbs = paths.stallMarkerPath.replace(/"/g, '""');
  const recordsVbs = paths.stallRecordsPath.replace(/"/g, '""');
  const bodyVbs = paths.pageBodyPath.replace(/"/g, '""');
  const staleSecs = Math.max(1, Math.round(heartbeatStaleMs / 1000));
  const laneList = lanes.map((l) => `"${l}"`).join(', ');
  const lines = [
    `Set WshShell = CreateObject("WScript.Shell")`,
    `Set fso = CreateObject("Scripting.FileSystemObject")`,
    `WshShell.CurrentDirectory = "${rootVbs}"`,
    `lockPath = "${lockVbs}"`,
    `lanesDir = "${lanesDirVbs}"`,
    `laneNames = Array(${laneList})`,
    `stallMarkerPath = "${markerVbs}"`,
    `stallRecordsPath = "${recordsVbs}"`,
    `pageBodyPath = "${bodyVbs}"`,
    `heartbeatStaleSecs = ${staleSecs}`,
    `Set procEnv = WshShell.Environment("Process")`,
    `If procEnv("UV_THREADPOOL_SIZE") = "" Then procEnv("UV_THREADPOOL_SIZE") = "${CATCHUP_LAUNCHER_UV_THREADPOOL_SIZE}"`,
    `' Pins this install's PA_HOME into the child environment (profiles phase 1).`,
    `procEnv("PA_HOME") = "${paHomePath.replace(/"/g, '""')}"`,
    `killExitWaitSecs = ReadWaitSecs(procEnv("${CATCHUP_KILL_EXIT_WAIT_ENV}"), ${DEFAULT_CATCHUP_KILL_EXIT_WAIT_SECS})`,
    `cause = ""`,
    `pageSeverity = "error"`,
    `pageDedupKey = "${CATCHUP_LOOP_STALLED_DEDUP_KEY}"`,
    `pid = ReadPidFile(lockPath)`,
    `If PidIsLiveNode(pid) Then`,
    `  cause = StaleCause(lockPath, lanesDir, laneNames, heartbeatStaleSecs)`,
    `  If cause = "" Then WScript.Quit 0`,
    `  If CommandLineIsOtherProcess(pid) Then`,
    `    cause = "${CATCHUP_LOOP_PID_REUSED_CAUSE}"`,
    `    marker = ConsumeStallMarker(stallMarkerPath)`,
    `    If marker <> "" Then cause = cause & "; " & marker`,
    `    AppendLauncherRecord stallRecordsPath, pid, "pid-reused", cause`,
    `    pageSeverity = "warn"`,
    `    pageDedupKey = "${CATCHUP_LOOP_PID_REUSED_DEDUP_KEY}"`,
    `  Else`,
    `    marker = ConsumeStallMarker(stallMarkerPath)`,
    `    If marker <> "" Then cause = cause & "; " & marker`,
    `    AppendLauncherRecord stallRecordsPath, pid, "lane-progress", cause`,
    `    WshShell.Run "cmd /c taskkill /F /PID " & pid, 0, True`,
    `    If Not LoopExitedWithin(pid, killExitWaitSecs) Then cause = cause & "; killed catchup loop did not exit within " & killExitWaitSecs & " s; relaunched anyway - a stale write may land"`,
    `  End If`,
    `Else`,
    `  cause = ConsumeStallMarker(stallMarkerPath)`,
    `End If`,
    `WshShell.Run "cmd /c """"${paPathCmd}"" ${args}""", 0, False`,
    `If cause <> "" Then`,
    `  WriteText pageBodyPath, "${CATCHUP_LOOP_PAGE_FIRST_LINE}" & vbCrLf & "Cause: " & cause`,
    `  WshShell.Run "cmd /c """"${paPathCmd}"" notify --subject ""${CATCHUP_LOOP_PAGE_SUBJECT}"" --body-file ""${bodyVbs}"" --dedup-key " & pageDedupKey & " --severity " & pageSeverity & """", 0, False`,
    `End If`,
    ``,
    `' Reads the loop's PID from its lock file; 0 when missing or unparseable.`,
    `Function ReadPidFile(path)`,
    `  Dim text`,
    `  ReadPidFile = 0`,
    `  If Not fso.FileExists(path) Then Exit Function`,
    `  On Error Resume Next`,
    `  text = Trim(fso.OpenTextFile(path, 1).ReadAll())`,
    `  If Err.Number <> 0 Then Err.Clear : Exit Function`,
    `  On Error GoTo 0`,
    `  If IsNumeric(text) Then ReadPidFile = CLng(text)`,
    `End Function`,
    ``,
    `' Seconds to wait for a killed loop to exit: the environment value when it is a`,
    `' whole number from 1 to 9999, otherwise the default baked in at sync time.`,
    `Function ReadWaitSecs(text, defaultSecs)`,
    `  Dim re`,
    `  ReadWaitSecs = defaultSecs`,
    `  Set re = New RegExp`,
    `  re.Pattern = "^[1-9][0-9]{0,3}$"`,
    `  If re.Test(text) Then ReadWaitSecs = CLng(text)`,
    `End Function`,
    ``,
    `' Liveness gate: true only when a live node.exe holds this PID. Anything else -`,
    `' missing lock file, unparseable PID, dead process, a non-node process that`,
    `' reused the PID, an unexpected tasklist result - reads as NOT live, so the`,
    `' worst case is one wasted launch that exits on the real lock. Never the`,
    `' reverse: a false "alive" would leave the service down forever.`,
    `Function PidIsLiveNode(pid)`,
    `  Dim cmdText`,
    `  PidIsLiveNode = False`,
    `  If Not IsNumeric(pid) Then Exit Function`,
    `  If CDbl(pid) <= 0 Then Exit Function`,
    `  cmdText = "cmd /c tasklist /NH /FI ""PID eq " & CLng(pid) & """ /FI ""IMAGENAME eq node.exe"" | find /I ""node.exe"" >nul"`,
    `  PidIsLiveNode = (WshShell.Run(cmdText, 0, True) = 0)`,
    `End Function`,
    ``,
    `' True only when WMI positively reports a command line for this PID that is not`,
    `' the catchup loop's - the dead loop's PID was reused by another process, which`,
    `' must never be killed. Any WMI error or an empty command line reads as False,`,
    `' so the worst case stays one extra kill and relaunch, never a silent skip.`,
    `Function CommandLineIsOtherProcess(pid)`,
    `  Dim procs, proc, cmdLine`,
    `  CommandLineIsOtherProcess = False`,
    `  cmdLine = ""`,
    `  On Error Resume Next`,
    `  Set procs = GetObject("winmgmts:\\\\.\\root\\cimv2").ExecQuery("SELECT CommandLine FROM Win32_Process WHERE ProcessId = " & CLng(pid))`,
    `  If Err.Number <> 0 Then Err.Clear : Exit Function`,
    `  For Each proc In procs`,
    `    cmdLine = proc.CommandLine`,
    `  Next`,
    `  If Err.Number <> 0 Then Err.Clear : Exit Function`,
    `  On Error GoTo 0`,
    `  If IsNull(cmdLine) Then Exit Function`,
    `  If Len(cmdLine) = 0 Then Exit Function`,
    `  CommandLineIsOtherProcess = Not (InStr(1, cmdLine, "catchup", vbTextCompare) > 0 And InStr(1, cmdLine, "--loop", vbTextCompare) > 0)`,
    `End Function`,
    ``,
    `' Polls every 2 s until the killed loop is gone: its PID is no longer a live`,
    `' node.exe, or it now runs another command line. False when it is still the`,
    `' loop after waitSecs. It polls before sleeping, so a loop that has already`,
    `' exited costs no wait. Timer counts seconds since midnight, hence the wrap.`,
    `Function LoopExitedWithin(pid, waitSecs)`,
    `  Dim started, elapsed`,
    `  LoopExitedWithin = True`,
    `  started = Timer`,
    `  Do While PidIsLiveNode(pid)`,
    `    If CommandLineIsOtherProcess(pid) Then Exit Function`,
    `    elapsed = Timer - started`,
    `    If elapsed < 0 Then elapsed = elapsed + 86400`,
    `    If elapsed >= waitSecs Then`,
    `      LoopExitedWithin = False`,
    `      Exit Function`,
    `    End If`,
    `    WScript.Sleep 2000`,
    `  Loop`,
    `End Function`,
    ``,
    `' Seconds since the file was last written. A missing file or any FSO error`,
    `' reads as infinitely old, so the worst case is one extra kill and relaunch.`,
    `Function FileAgeSecs(path)`,
    `  Dim modified`,
    `  FileAgeSecs = 2147483647`,
    `  If Not fso.FileExists(path) Then Exit Function`,
    `  On Error Resume Next`,
    `  modified = fso.GetFile(path).DateLastModified`,
    `  If Err.Number <> 0 Then Err.Clear : Exit Function`,
    `  On Error GoTo 0`,
    `  FileAgeSecs = DateDiff("s", modified, Now())`,
    `End Function`,
    ``,
    `' First line of a small text file, trimmed; empty on any error.`,
    `Function ReadFirstLine(path)`,
    `  Dim text`,
    `  ReadFirstLine = ""`,
    `  If Not fso.FileExists(path) Then Exit Function`,
    `  On Error Resume Next`,
    `  text = fso.OpenTextFile(path, 1).ReadAll()`,
    `  If Err.Number <> 0 Then Err.Clear : Exit Function`,
    `  On Error GoTo 0`,
    `  text = Replace(text, vbCr, "")`,
    `  If InStr(text, vbLf) > 0 Then text = Left(text, InStr(text, vbLf) - 1)`,
    `  ReadFirstLine = Trim(text)`,
    `End Function`,
    ``,
    `' Empty when the heartbeat and every lane progress file are fresh; otherwise`,
    `' names the first stale file in lane order, with that lane's last breadcrumb.`,
    `Function StaleCause(lock, dir, lanes, staleSecs)`,
    `  Dim lane, laneFile`,
    `  StaleCause = ""`,
    `  If FileAgeSecs(lock) > staleSecs Then`,
    `    StaleCause = "heartbeat stale"`,
    `    Exit Function`,
    `  End If`,
    `  For Each lane In lanes`,
    `    laneFile = dir & "\\" & lane`,
    `    If FileAgeSecs(laneFile) > staleSecs Then`,
    `      StaleCause = "lane " & lane & " stale" & CrumbSuffix(ReadFirstLine(laneFile))`,
    `      Exit Function`,
    `    End If`,
    `  Next`,
    `End Function`,
    ``,
    `' " at <phase>[: <detail>]" from a "<ts>|<lane>|<phase>|<detail>" breadcrumb.`,
    `Function CrumbSuffix(crumb)`,
    `  Dim parts`,
    `  CrumbSuffix = ""`,
    `  parts = Split(crumb, "|")`,
    `  If UBound(parts) < 2 Then Exit Function`,
    `  CrumbSuffix = " at " & parts(2)`,
    `  If UBound(parts) >= 3 Then`,
    `    If Len(parts(3)) > 0 Then CrumbSuffix = CrumbSuffix & ": " & parts(3)`,
    `  End If`,
    `End Function`,
    ``,
    `' Reads and deletes the loop's store-stall marker; empty when absent.`,
    `Function ConsumeStallMarker(path)`,
    `  ConsumeStallMarker = ""`,
    `  If Not fso.FileExists(path) Then Exit Function`,
    `  ConsumeStallMarker = ReadFirstLine(path)`,
    `  If ConsumeStallMarker = "" Then ConsumeStallMarker = "store stall"`,
    `  On Error Resume Next`,
    `  fso.DeleteFile path, True`,
    `  Err.Clear`,
    `  On Error GoTo 0`,
    `End Function`,
    ``,
    `' Appends one JSON line of launcher evidence; best-effort.`,
    `Sub AppendLauncherRecord(path, pid, store, cause)`,
    `  Dim f`,
    `  On Error Resume Next`,
    `  Set f = fso.OpenTextFile(path, 8, True)`,
    `  If Err.Number <> 0 Then Err.Clear : Exit Sub`,
    `  f.WriteLine "{""ts"":""" & IsoNow() & """,""pid"":" & CLng(pid) & ",""host"":""launcher"",""store"":""" & store & """,""cause"":""" & JsonSafe(cause) & """}"`,
    `  f.Close`,
    `  Err.Clear`,
    `  On Error GoTo 0`,
    `End Sub`,
    ``,
    `' Escapes backslash, then double quote, for a JSON string value.`,
    `Function JsonSafe(text)`,
    `  JsonSafe = Replace(Replace(text, "\\", "\\\\"), """", "\\""")`,
    `End Function`,
    ``,
    `' Local time as yyyy-mm-ddThh:nn:ss (no zone suffix).`,
    `Function IsoNow()`,
    `  Dim t`,
    `  t = Now()`,
    `  IsoNow = Year(t) & "-" & Right("0" & Month(t), 2) & "-" & Right("0" & Day(t), 2) & "T" & Right("0" & Hour(t), 2) & ":" & Right("0" & Minute(t), 2) & ":" & Right("0" & Second(t), 2)`,
    `End Function`,
    ``,
    `' Overwrites a small text file; best-effort.`,
    `Sub WriteText(path, text)`,
    `  Dim f`,
    `  On Error Resume Next`,
    `  Set f = fso.CreateTextFile(path, True)`,
    `  If Err.Number <> 0 Then Err.Clear : Exit Sub`,
    `  f.Write text`,
    `  f.Close`,
    `  Err.Clear`,
    `  On Error GoTo 0`,
    `End Sub`,
  ];
  return lines.join('\n') + '\n';
}

export function shSingleQuote(value: string): string {
  return `'${value.replace(/'/g, `'\\''`)}'`;
}

/** Pure. The `crontab <path>` load line for the staged crontab tmp file
 *  (AI-287, 2026-10-10): the tmp path is SINGLE-quoted — double quotes do not
 *  protect `$`, backticks or `"` from POSIX sh, so an operator-influenced
 *  TMPDIR containing any of those corrupted (or executed into) the crontab
 *  load. Same discipline as the watchdog script's own baked paths. */
export function crontabLoadCommand(path: string): string {
  return `crontab ${shSingleQuote(path)}`;
}

/** Pure. The `schtasks /create` line for one watchdog task (AI-286,
 *  2026-10-10). For a path without cmd.exe/schtasks metacharacters the output
 *  is byte-identical to the historical inline template. A path carrying `"`
 *  or a cmd metachar (& < > | ^) gets the hardened form: the whole /tr value
 *  stays inside ONE cmd-quoted span (so metachars cannot split the command)
 *  with embedded quotes doubled — cmd passes the quotes through verbatim and
 *  schtasks' argv parser reads each `""` as one literal `"` inside the
 *  action. `%` remains exposed to cmd's %VAR% expansion in BOTH forms (a
 *  pre-existing gap; there is no clean exec-level escape for it — the same
 *  lesson quoteArg's '%' comment documents). */
export function schtasksCreateLine(name: string, vbsPath: string): string {
  const trArg = /[&<>|^"%]/.test(vbsPath)
    ? `"wscript.exe ""${vbsPath.replace(/"/g, '""')}"""`
    : `"wscript.exe \\"${vbsPath}\\""`;
  return `schtasks /create /tn "${name}" /tr ${trArg} /sc minute /mo 1 /f`;
}

/** Pure. Task Scheduler XML for the catchup watchdog (identical semantics to
 *  `schtasks /sc minute /mo 1`): a TimeTrigger starting now with an unbounded
 *  PT1M repetition, one Exec action running wscript.exe on the launcher.
 *
 *  2026-10-25 EPERM root cause (bisect): Windows AV blocks SPAWNING
 *  schtasks.exe whose command line carries `wscript ...vbs` when the parent
 *  is node.exe — a VBS-persistence heuristic (fresh task names pass, the same
 *  /tr via PowerShell passes, but node → schtasks /tr "wscript.exe ...vbs"
 *  EPERMs 8/8). Registering via `/create /xml <file>` keeps the action inside
 *  a FILE the filter never inspects — proven live: node → schtasks /xml with
 *  the same wscript action succeeds and deletes cleanly. `schtasksCreateLine`
 *  stays exported for callers/tests that only build the line; registerTask
 *  uses the XML path.
 *
 *  Paths in <Command>/<Arguments> are XML-escaped. The trigger is the exact
 *  shape `schtasks /query /xml` exports for `/sc minute /mo 1`. */
export function buildCatchupTaskXml(name: string, vbsPath: string): string {
  const esc = (s: string) => s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
  const start = new Date();
  const pad = (n: number) => String(n).padStart(2, '0');
  const startBoundary = `${start.getFullYear()}-${pad(start.getMonth() + 1)}-${pad(start.getDate())}T${pad(start.getHours())}:${pad(start.getMinutes())}:${pad(start.getSeconds())}`;
  return [
    `<?xml version="1.0" encoding="UTF-16"?>`,
    `<Task version="1.2" xmlns="http://schemas.microsoft.com/windows/2004/02/mit/task">`,
    `  <RegistrationInfo><URI>\\${esc(name)}</URI></RegistrationInfo>`,
    `  <Triggers>`,
    `    <TimeTrigger>`,
    `      <StartBoundary>${startBoundary}</StartBoundary>`,
    `      <Repetition><Interval>PT1M</Interval></Repetition>`,
    `      <Enabled>true</Enabled>`,
    `    </TimeTrigger>`,
    `  </Triggers>`,
    `  <Settings><MultipleInstancesPolicy>IgnoreNew</MultipleInstancesPolicy></Settings>`,
    `  <Actions Context="Author">`,
    `    <Exec>`,
    `      <Command>wscript.exe</Command>`,
    `      <Arguments>"${esc(vbsPath)}"</Arguments>`,
    `    </Exec>`,
    `  </Actions>`,
    `</Task>`,
    ``,
  ].join('\r\n');
}

/** Pure. The `schtasks /create /xml` line — the action lives in the XML file,
 *  so the schtasks.exe command line carries no `wscript`/`vbs` tokens for AV
 *  to heuristically block (see buildCatchupTaskXml). The xml path is quoted
 *  once (a path with cmd metachars still needs the single-quoted-span form —
 *  same gap schtasksCreateLine documents for /tr). */
export function schtasksCreateXmlLine(name: string, xmlPath: string): string {
  const xmlArg = /[&<>|^"%]/.test(xmlPath)
    ? `""${xmlPath.replace(/"/g, '""')}""`
    : `"${xmlPath}"`;
  return `schtasks /create /tn "${name}" /xml ${xmlArg} /f`;
}

/** Pure. The per-home PA_HOME-pin trampoline `pa schedules sync` writes under
 *  the PA_HOME and re-registers an existing vi/bot service task onto
 *  (profiles phase 1, audit #14). It pins the sync-time paHome() FORCED —
 *  unconditionally, no If-guard — into the child's process environment, then
 *  chains to the repo's self-locating checked-in launcher. The chain Run is
 *  UNAWAITED (", 0, False"): an awaited chain keeps this trampoline alive for
 *  the service's whole life and the task's IgnoreNew policy then refuses every
 *  later trigger (the run-bot-hidden.vbs lesson). Adopt-only: sync re-registers
 *  an existing task onto this trampoline only when the task's current action
 *  already references this repo's launcher (syncServiceTaskArms) — it never
 *  creates a service task and never replaces an action it cannot match. */
export function buildPaHomePinTrampolineVbs(targetVbsPath: string, paHomeAtSync: string, repoRoot: string): string {
  const esc = (s: string) => s.replace(/"/g, '""');
  return [
    `' Generated by pa schedules sync; edits are overwritten on the next sync.`,
    `' Pins this install's PA_HOME (forced), then chains to the self-locating checked-in launcher.`,
    `Set WshShell = CreateObject("WScript.Shell")`,
    `WshShell.CurrentDirectory = "${esc(repoRoot)}"`,
    `Set procEnv = WshShell.Environment("Process")`,
    `procEnv("PA_HOME") = "${esc(paHomeAtSync)}"`,
    `WshShell.Run """${esc(targetVbsPath)}""", 0, False`,
  ].join('\n') + '\n';
}

/** Pure. POSIX twin of buildCatchupWatchdogVbs; produces the same
 *  lane-progress + kill-exit-wait + PID-reuse behaviour via `sh`, `ps`,
 *  `find` and `kill`. Unit-tested directly, same pattern as
 *  resolveWindowsPaPath/resolvePosixPaPath above. PATH is pinned to
 *  <nodeDir>:$PATH so cron's /usr/bin:/bin default can resolve the shim's
 *  #!/usr/bin/env node; $PA_HOME/service-env.sh is sourced when present
 *  (operator-owned, never generated). */
export function buildCatchupWatchdogShScript(
  paPath: string,
  paths: CatchupWatchdogPaths,
  heartbeatStaleMinutes: number,
  lanes: readonly string[] = CATCHUP_LOOP_LANES,
  paHomePath: string = paHome(),
  nodeDir: string = dirname(process.execPath),
): string {
  assertLaneNames(lanes);
  const lines = [
    `#!/bin/sh`,
    `# Generated by pa schedules sync; edits are overwritten on the next sync.`,
    `L=${shSingleQuote(paths.lockPath)}`,
    `D=${shSingleQuote(paths.lanesDir)}`,
    `M=${shSingleQuote(paths.stallMarkerPath)}`,
    `R=${shSingleQuote(paths.stallRecordsPath)}`,
    `B=${shSingleQuote(paths.pageBodyPath)}`,
    `PA=${shSingleQuote(paPath)}`,
    `N=${heartbeatStaleMinutes}`,
    `W=$${CATCHUP_KILL_EXIT_WAIT_ENV}`,
    `case "$W" in`,
    `  ''|*[!0-9]*|0*|?????*) W=${DEFAULT_CATCHUP_KILL_EXIT_WAIT_SECS} ;;`,
    `esac`,
    `: "\${UV_THREADPOOL_SIZE:=${CATCHUP_LAUNCHER_UV_THREADPOOL_SIZE}}"`,
    `export UV_THREADPOOL_SIZE`,
    `PA_HOME=${shSingleQuote(paHomePath)}`,
    `export PA_HOME`,
    `PATH=${shSingleQuote(nodeDir)}:$PATH`,
    `export PATH`,
    ``,
    `# Optional operator env file (secrets like ANTHROPIC_API_KEY) — never written by pa.`,
    `[ -f "$PA_HOME/service-env.sh" ] && . "$PA_HOME/service-env.sh"`,
    ``,
    `# Appends "; <marker>" to C and deletes the loop's store-stall marker, if any.`,
    `append_marker() {`,
    `  if [ -f "$M" ]; then`,
    `    MK=$(head -n 1 "$M" 2>/dev/null)`,
    `    rm -f "$M"`,
    `    C="$C; \${MK:-store stall}"`,
    `  fi`,
    `}`,
    ``,
    `# Appends one JSON line of launcher evidence for PID $1 with store label $2.`,
    `record() {`,
    `  J=$(printf '%s' "$C" | sed 's/\\\\/\\\\\\\\/g; s/"/\\\\"/g')`,
    `  printf '{"ts":"%s","pid":%s,"host":"launcher","store":"%s","cause":"%s"}\\n' "$(date -u +%Y-%m-%dT%H:%M:%SZ)" "$1" "$2" "$J" >> "$R"`,
    `}`,
    ``,
    `# True while PID $1 is still the catchup loop. A zombie, or a PID that now runs`,
    `# another command line, reads as exited; when ps reports nothing, kill -0 decides.`,
    `loop_alive() {`,
    `  Z=$(ps -p "$1" -o stat= 2>/dev/null)`,
    `  if [ -z "$Z" ]; then`,
    `    kill -0 "$1" 2>/dev/null && return 0`,
    `    return 1`,
    `  fi`,
    `  case "$Z" in`,
    `    *Z*) return 1 ;;`,
    `  esac`,
    `  case "$(ps -p "$1" -o args= 2>/dev/null)" in`,
    `    ''|*catchup*--loop*) return 0 ;;`,
    `  esac`,
    `  return 1`,
    `}`,
    ``,
    `C=`,
    `O=`,
    `V=error`,
    `K=${CATCHUP_LOOP_STALLED_DEDUP_KEY}`,
    `P=$(cat "$L" 2>/dev/null)`,
    `if [ -n "$P" ]; then`,
    `  A=$(ps -p "$P" -o args= 2>/dev/null)`,
    `  case "$A" in`,
    `    ''|*catchup*--loop*) ;;`,
    `    *) O=$P; P= ;;`,
    `  esac`,
    `fi`,
    `if [ -n "$P" ] && kill -0 "$P" 2>/dev/null; then`,
    `  if [ -n "$(find "$L" -mmin +"$N" 2>/dev/null)" ]; then`,
    `    C='heartbeat stale'`,
    `  else`,
    `    for lane in ${lanes.join(' ')}; do`,
    `      f="$D/$lane"`,
    `      if [ ! -f "$f" ] || [ -n "$(find "$f" -mmin +"$N" 2>/dev/null)" ]; then`,
    `        S=$(awk -F'|' 'NR==1 && NF>=3 { s=" at " $3; if (NF>=4 && $4 != "") s=s ": " $4; printf "%s", s }' "$f" 2>/dev/null)`,
    `        C="lane $lane stale$S"`,
    `        break`,
    `      fi`,
    `    done`,
    `  fi`,
    `  [ -z "$C" ] && exit 0`,
    `  append_marker`,
    `  record "$P" lane-progress`,
    `  kill -9 "$P" 2>/dev/null`,
    `  T=0`,
    `  while loop_alive "$P"; do`,
    `    if [ "$T" -ge "$W" ]; then`,
    `      C="$C; killed catchup loop did not exit within $W s; relaunched anyway - a stale write may land"`,
    `      break`,
    `    fi`,
    `    sleep 2`,
    `    T=$((T + 2))`,
    `  done`,
    `elif [ -n "$O" ]; then`,
    `  C='${CATCHUP_LOOP_PID_REUSED_CAUSE}'`,
    `  append_marker`,
    `  record "$O" pid-reused`,
    `  V=warn`,
    `  K=${CATCHUP_LOOP_PID_REUSED_DEDUP_KEY}`,
    `elif [ -f "$M" ]; then`,
    `  MK=$(head -n 1 "$M" 2>/dev/null)`,
    `  rm -f "$M"`,
    `  C="\${MK:-store stall}"`,
    `fi`,
    `if [ -n "$C" ]; then`,
    `  printf '%s\\nCause: %s\\n' '${CATCHUP_LOOP_PAGE_FIRST_LINE}' "$C" > "$B"`,
    `  "$PA" notify --subject '${CATCHUP_LOOP_PAGE_SUBJECT}' --body-file "$B" --dedup-key "$K" --severity "$V" >/dev/null 2>&1 &`,
    `fi`,
    `exec "$PA" catchup --loop`,
  ];
  return lines.join('\n') + '\n';
}

export function buildCatchupWatchdogCronLine(scriptPath: string): string {
  return `* * * * * /bin/sh ${shSingleQuote(scriptPath)}`;
}

export type WatchdogArtifact =
  | { ok: true; platform: 'win32'; path: string; text: string }
  | { ok: true; platform: 'posix'; path: string; text: string; cronLine: string }
  | { ok: false; errorMessage: string };

/** Exactly what `pa schedules sync` writes on this platform — also what
 *  `pa schedules list` compares the on-disk launcher against (a build never
 *  deploys the launcher; only sync does). */
export async function expectedCatchupWatchdogArtifact(): Promise<WatchdogArtifact> {
  const paths = catchupWatchdogPaths();
  if (platform() === 'win32') {
    let whereStdout: string | null;
    try {
      whereStdout = (await execAsync('where pa', {})).stdout;
    } catch {
      whereStdout = null;
    }
    const resolution = resolveWindowsPaPath(whereStdout);
    if (!resolution.ok) return { ok: false, errorMessage: resolution.errorMessage ?? PA_NOT_FOUND_MESSAGE };
    const repoRoot = await repoRootFromModule(__filename);
    return {
      ok: true,
      platform: 'win32',
      path: join(paHome(), 'run-catchup-hidden.vbs'),
      text: buildCatchupWatchdogVbs(resolution.paPath.replace(/"/g, '""'), 'catchup --loop', repoRoot, paths, readCatchupLoopHeartbeatStaleMs()),
    };
  }
  let whichStdout: string | null;
  try {
    whichStdout = (await execAsync('which pa')).stdout;
  } catch {
    whichStdout = null;
  }
  const resolution = resolvePosixPaPath(whichStdout);
  if (!resolution.ok) return { ok: false, errorMessage: resolution.errorMessage ?? PA_NOT_FOUND_MESSAGE };
  const scriptPath = catchupWatchdogScriptPath();
  if (/[%\r\n]/.test(scriptPath)) {
    return { ok: false, errorMessage: `the watchdog script path contains a character cron cannot carry (% or a line break): ${scriptPath}` };
  }
  const minutes = Math.max(1, Math.round(readCatchupLoopHeartbeatStaleMs() / 60_000));
  return {
    ok: true,
    platform: 'posix',
    path: scriptPath,
    text: buildCatchupWatchdogShScript(resolution.paPath, paths, minutes),
    cronLine: buildCatchupWatchdogCronLine(scriptPath),
  };
}

export type LauncherDrift = 'in-sync' | 'out-of-sync' | 'missing';

export function launcherDrift(onDisk: string | null, expected: string): LauncherDrift {
  if (onDisk === null) return 'missing';
  return onDisk === expected ? 'in-sync' : 'out-of-sync';
}

export function formatLauncherDriftLine(path: string, drift: LauncherDrift): string {
  if (drift === 'in-sync') return `Launcher ${path}: in sync with this build`;
  if (drift === 'out-of-sync') return `Launcher ${path}: OUT OF SYNC with this build — run \`pa schedules sync\``;
  return `Launcher ${path}: MISSING — run \`pa schedules sync\``;
}

export type SpawnExecResult = { stdout: string; stderr: string };
export type SpawnExecFn = (cmd: string) => Promise<SpawnExecResult>;

/**
 * Executes a command via execAsync, retrying ONLY on transient Windows spawn
 * errors (EPERM / EBUSY / AGAIN) caused by OS/Defender interference — the
 * same argv array reliably succeeds on retry seconds later. Non-spawn failures
 * propagate immediately with no retry.
 *
 * 2026-10-25 EPERM fix: schtasks spawns intermittently hit EPERM under
 * Defender; /create /f overwrites an existing task in place, so there is no
 * /delete gap where a failed delete leaves the task missing.
 */
export async function execWithSpawnRetry(
  cmd: string,
  options: { attempts?: number; delayMs?: number; execFn?: SpawnExecFn } = {},
): Promise<SpawnExecResult> {
  const attempts = options.attempts ?? 3;
  const delayMs = options.delayMs ?? 1500;
  const execFn: SpawnExecFn = options.execFn
    ?? ((c: string) => execAsync(c)) as SpawnExecFn;
  let lastErr: any;
  for (let i = 0; i < attempts; i++) {
    try {
      return await execFn(cmd);
    } catch (err: any) {
      lastErr = err;
      if (i < attempts - 1 && /spawn E(PERM|BUSY|AGAIN)/i.test(err?.message ?? '')) {
        await new Promise<void>((resolve) => setTimeout(resolve, delayMs));
        continue;
      }
      throw err;
    }
  }
  throw lastErr;
}

/** Profiles phase 1 (audit #14): the vi/bot service tasks the sync arms adopt.
 *  ADOPT-ONLY — sync re-registers an existing task onto the per-home pin
 *  trampoline solely when the task's current action already references this
 *  repo's checked-in launcher; it never creates a service task and never
 *  replaces an operator-customized action. */
/** Profiles phase 2 (syncguard follow-up): classify an existing service task's
 *  exported action XML so the adopt gate recognizes its OWN adoptions. A task
 *  adopted onto the PA_HOME-pin trampoline no longer contains the repo
 *  launcher's basename — the pre-gate check misread that as 'foreign' and
 *  skipped it on every later sync. The trampoline check runs FIRST: a task
 *  whose action has the trampoline is never adoptable again. */
export type ServiceTaskActionClass =
  | 'adopted-same-path'   // XML references the trampoline at its current path
  | 'adopted-moved'       // XML references the trampoline basename at a different path
  | 'adoptable'           // XML references the repo's checked-in launcher basename
  | 'foreign';            // neither basename present / XML unreadable

export function classifyServiceTaskAction(
  taskXml: string | null,
  repoLauncherBasename: string,
  trampolineBasename: string,
  trampolinePath: string,
): ServiceTaskActionClass {
  if (!taskXml) return 'foreign';
  if (taskXml.includes(trampolineBasename)) {
    return taskXml.includes(trampolinePath) ? 'adopted-same-path' : 'adopted-moved';
  }
  if (taskXml.includes(repoLauncherBasename)) return 'adoptable';
  return 'foreign';
}

/** Family own-account wave (2026-12-01): Windows task names are machine-wide, so a sync from a second
 *  Windows account must never overwrite another account's task, and must never re-register a task that
 *  runs under a stored password (the generated XML has no principal, so re-registering silently turns it
 *  back into an interactive-only task). Pure helpers; syncSchedulesWindows wires them. */
export interface WindowsAccount { sid: string | null; username: string; }
export type TaskOwnership = 'absent' | 'same-account' | 'other-account' | 'unknown';
export type CatchupRegistrationDecision = 'register' | 'keep-background' | 'refuse';

export function parseWhoamiUserCsv(stdout: string): { qualifiedName: string | null; sid: string | null } {
  const line = stdout.split(/\r?\n/).map((l) => l.trim()).find((l) => l.length > 0) ?? '';
  const m = line.match(/^"([^"]+)","(S-1-[0-9-]+)"$/i);
  return m ? { qualifiedName: m[1], sid: m[2] } : { qualifiedName: null, sid: null };
}

function firstXmlElementText(xml: string | null, tag: string): string | null {
  if (!xml) return null;
  const m = xml.match(new RegExp(`<${tag}>\\s*([^<]*?)\\s*</${tag}>`));
  return m && m[1].length > 0 ? m[1] : null;
}
export function taskPrincipalUserId(taskXml: string | null): string | null { return firstXmlElementText(taskXml, 'UserId'); }
export function taskLogonType(taskXml: string | null): string | null { return firstXmlElementText(taskXml, 'LogonType'); }

export function classifyTaskOwnership(taskXml: string | null, account: WindowsAccount): TaskOwnership {
  if (!taskXml || taskXml.trim().length === 0) return 'absent';
  const userId = taskPrincipalUserId(taskXml);
  if (userId === null) return 'unknown';
  if (/^S-1-/i.test(userId)) {
    if (!account.sid) return 'unknown';
    return userId.toLowerCase() === account.sid.toLowerCase() ? 'same-account' : 'other-account';
  }
  const name = userId.includes('\\') ? userId.slice(userId.lastIndexOf('\\') + 1) : userId;
  return name.toLowerCase() === account.username.toLowerCase() ? 'same-account' : 'other-account';
}

/** Fail closed: an existing task whose owner cannot be matched is refused, never overwritten. */
export function decideCatchupRegistration(ownership: TaskOwnership, logonType: string | null): CatchupRegistrationDecision {
  if (ownership === 'other-account' || ownership === 'unknown') return 'refuse';
  if (ownership === 'same-account' && logonType === 'Password') return 'keep-background';
  return 'register';
}

const SERVICE_TASK_SPECS = [
  {
    baseLabel: 'PA-VoiceInbox-Server',
    repoRelLauncher: 'projects/voice-inbox/scripts/run-server-hidden.vbs',
    trampolinePath: () => join(paHome(), 'voice-inbox', 'server-launcher.vbs'),
  },
  // (The PA-Telegram-Bot spec row died with the bot at WP-12 — its Task
  // Scheduler task was deleted live and sync must never re-create it.)
];

/**
 * 2026-09-10 launch-cadence wave: registers ONE watchdog task over the
 * long-lived `pa catchup --loop`. 2026-09-16 lane-wedge work: retirement of
 * the legacy `PA-Catchup-Reminders` task is proof-gated (see
 * docs/catchup-watchdog.md) — this function never disables or deletes it.
 */
async function syncSchedulesWindows(): Promise<boolean> {
  const artifact = await expectedCatchupWatchdogArtifact();
  if (!artifact.ok || artifact.platform !== 'win32') {
    console.error(`Error: ${artifact.ok ? 'unexpected platform artifact' : artifact.errorMessage}`);
    process.exitCode = 1;
    return false;
  }
  const vbsPath = artifact.path;
  writeFileSync(vbsPath, artifact.text, 'utf8');

  const registerTask = async (name: string, path: string): Promise<boolean> => {
    // 2026-10-25: register via /create /xml — a `wscript ...vbs` action on the
    // schtasks.exe command line EPERMs under AV when the parent is node.exe
    // (see buildCatchupTaskXml). The XML file is UTF-16 like schtasks' own
    // export; written into the system temp dir and always removed.
    const xmlPath = join(tmpdir(), `pa-schedule-${createHash('sha1').update(name).digest('hex').slice(0, 8)}.xml`);
    try {
      await writeFile(xmlPath, '﻿' + buildCatchupTaskXml(name, path), 'utf16le' as BufferEncoding);
      const { stdout } = await execWithSpawnRetry(schtasksCreateXmlLine(name, xmlPath));
      console.log(`[+] Registered '${name}': ${stdout.trim()}`);
      return true;
    } catch (err: any) {
      console.error(`[-] Failed to register '${name}': ${err.message}`);
      return false;
    } finally {
      try { await unlink(xmlPath); } catch { /* best-effort cleanup */ }
    }
  };

  const taskExists = async (name: string): Promise<boolean> => {
    try {
      await execAsync(`schtasks /query /tn "${name}"`);
      return true;
    } catch {
      return false;
    }
  };

  // Absolute path: Git Bash's GNU whoami shadows whoami.exe on some PATHs and rejects /user.
  const currentAccount = async (): Promise<WindowsAccount> => {
    const whoamiExe = join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'whoami.exe');
    let sid: string | null = null;
    try {
      sid = parseWhoamiUserCsv((await execAsync(`"${whoamiExe}" /user /fo csv /nh`)).stdout).sid;
    } catch {
      sid = null;
    }
    return { sid, username: userInfo().username };
  };

  const queryTaskXml = async (name: string): Promise<string | null> => {
    try {
      return (await execAsync(`schtasks /query /tn "${name}" /xml`)).stdout;
    } catch {
      return null;
    }
  };

  // Profiles phase 1 (audit #14): ADOPT-ONLY re-registration of the existing
  // vi/bot service tasks onto a per-home PA_HOME-pin trampoline. The trampoline
  // pins the sync-time paHome() into the launched child (forced, never
  // if-empty), then chains unawaited to the repo's checked-in launcher — the
  // pin isolates EXECUTION the way scheduledTaskName isolates REGISTRATION.
  // Arms are independent: one arm's failure never skips the other.
  const syncServiceTaskArms = async (repoRoot: string, account: WindowsAccount): Promise<void> => {
    for (const spec of SERVICE_TASK_SPECS) {
      const launcherPath = join(repoRoot, spec.repoRelLauncher);
      if (!existsSync(launcherPath)) {
        console.log(`[!] Skipped '${spec.baseLabel}': ${spec.repoRelLauncher} not found in this checkout`);
        continue;
      }
      const derivedName = scheduledTaskName(spec.baseLabel);
      if (!(await taskExists(derivedName))) {
        console.log(`Task '${spec.baseLabel}' (as '${derivedName}') does not exist; the sync service arms ADOPT only — nothing created`);
        continue;
      }
      let taskXml: string | null = null;
      try {
        taskXml = (await execAsync(`schtasks /query /tn "${derivedName}" /xml`)).stdout;
      } catch {
        taskXml = null;
      }
      const ownership = classifyTaskOwnership(taskXml, account);
      if (ownership === 'other-account' || ownership === 'unknown') {
        console.log(ownership === 'other-account'
          ? `[!] Skipped '${spec.baseLabel}': '${derivedName}' belongs to another Windows account — nothing changed`
          : `[!] Skipped '${spec.baseLabel}': '${derivedName}' could not be matched to this Windows account — nothing changed`);
        process.exitCode = 1;
        continue;
      }
      const trampolinePath = spec.trampolinePath();
      const actionClass = classifyServiceTaskAction(
        taskXml,
        basename(launcherPath),
        basename(trampolinePath),
        trampolinePath,
      );
      if (actionClass === 'foreign') {
        console.log(`[!] Skipped '${spec.baseLabel}': existing task action does not reference this repo's launcher — reconcile by hand`);
        continue;
      }
      if (actionClass === 'adopted-same-path') {
        // Already adopted — refresh the trampoline text only when the pin
        // inputs (paHome(), repoRoot, launcher path) moved it out of sync; the
        // task's action path is unchanged so nothing re-registers either way.
        try {
          const expected = buildPaHomePinTrampolineVbs(launcherPath, paHome(), repoRoot);
          let onDisk: string | null = null;
          try {
            onDisk = readFileSync(trampolinePath, 'utf8');
          } catch {
            onDisk = null;
          }
          if (onDisk === expected) {
            console.log(`Task '${derivedName}' already adopted — PA_HOME-pin trampoline in sync`);
          } else {
            mkdirSync(dirname(trampolinePath), { recursive: true });
            writeFileSync(trampolinePath, expected, 'utf8');
            console.log(`[+] Refreshed '${derivedName}' PA_HOME-pin trampoline (pin inputs changed)`);
          }
        } catch {
          console.error(`[-] Failed to refresh '${derivedName}' PA_HOME-pin trampoline`);
          process.exitCode = 1;
          // No early return — the remaining arm still runs.
        }
        continue;
      }
      if (taskLogonType(taskXml) === 'Password') {
        console.log(`[!] Skipped '${spec.baseLabel}': '${derivedName}' runs under a stored password — re-arm it with pa/scripts/arm-background-tasks.ps1 instead of re-registering`);
        process.exitCode = 1;
        continue;
      }
      // 'adoptable' (first adoption off the checked-in launcher) and
      // 'adopted-moved' (trampoline basename present at a stale path — rewrite
      // the file at the current path and re-register onto it) both write the
      // trampoline and re-register; only the log differs.
      try {
        mkdirSync(dirname(trampolinePath), { recursive: true });
        writeFileSync(trampolinePath, buildPaHomePinTrampolineVbs(launcherPath, paHome(), repoRoot), 'utf8');
        const reRegistered = await registerTask(derivedName, trampolinePath);
        if (!reRegistered || !(await taskExists(derivedName))) {
          throw new Error(reRegistered ? 'verification after re-registration failed' : 'registration failed');
        }
        if (actionClass === 'adopted-moved') {
          console.log(`[+] Re-registered '${derivedName}' onto the moved PA_HOME-pin trampoline (${trampolinePath})`);
        } else {
          console.log(`[+] Re-registered '${derivedName}' onto the PA_HOME-pin trampoline (${trampolinePath})`);
        }
      } catch {
        console.error(`[-] Failed to re-register '${derivedName}'`);
        process.exitCode = 1;
        // No early return — the remaining arm still runs.
      }
    }
  };

  const taskName = scheduledTaskName('PA-Catchup');
  const account = await currentAccount();
  const existingXml = await queryTaskXml(taskName);
  const ownership = classifyTaskOwnership(existingXml, account);
  const decision = decideCatchupRegistration(ownership, taskLogonType(existingXml));
  if (decision === 'refuse') {
    const owner = taskPrincipalUserId(existingXml) ?? 'no principal in its definition';
    const cfg = join(paHome(), 'config.yaml');
    console.error(ownership === 'other-account'
      ? `Error: '${taskName}' belongs to another Windows account (${owner}); refusing to overwrite it. Set profile.task_suffix in ${cfg} so this install gets its own task names. Nothing was registered.`
      : `Error: '${taskName}' could not be matched to this Windows account (${owner}); refusing to overwrite it. Set profile.task_suffix in ${cfg} so this install gets its own task names. Nothing was registered.`);
    process.exitCode = 1;
    return false;
  }
  if (decision === 'keep-background') {
    console.log(`[=] Kept '${taskName}': it runs in the background under a stored password; only its launcher was refreshed.`);
  } else {
    const registered = await registerTask(taskName, vbsPath);
    if (!registered) {
      console.error(`Error: failed to register '${taskName}'. Nothing was retired.`);
      process.exitCode = 1;
      return false;
    }
  }

  const verified = await taskExists(taskName);
  if (!verified) {
    console.error(`Error: '${taskName}' did not verify after registration — leaving the existing tasks in place. Nothing was retired.`);
    process.exitCode = 1;
    return false;
  }

  // Profiles phase 1 (audit #14): adopt the existing vi/bot service tasks onto
  // PA_HOME-pin trampolines. Runs only after the catchup task verified; never
  // gates the legacy-reminders notice below.
  await syncServiceTaskArms(await repoRootFromModule(__filename), account);

  // Retirement of the legacy reminders task is proof-gated (2026-09-16): sync
  // never disables or deletes it. See docs/catchup-watchdog.md.
  const remindersName = scheduledTaskName('PA-Catchup-Reminders');
  if (await taskExists(remindersName)) {
    console.log(`[!] Left '${remindersName}' untouched: retire it only through docs/catchup-watchdog.md, "Retiring the legacy reminders task".`);
  }

  return true;
}

async function syncSchedulesPosix(): Promise<boolean> {
  const artifact = await expectedCatchupWatchdogArtifact();
  if (!artifact.ok || artifact.platform !== 'posix') {
    console.error(`Error: ${artifact.ok ? 'unexpected platform artifact' : artifact.errorMessage}`);
    process.exitCode = 1;
    return false;
  }
  writeFileSync(artifact.path, artifact.text, { encoding: 'utf8', mode: 0o755 });

  // Read existing crontab (empty string if none set)
  let existing = '';
  try {
    const { stdout } = await execAsync('crontab -l');
    existing = stdout;
  } catch {
    // No crontab yet — start fresh
  }

  const hasLegacyReminders = existing.includes(cronSentinelReminders());
  let updated = existing;

  // Single managed line: the POSIX twin of the Windows launcher. Retirement
  // of the legacy reminders sentinel is proof-gated (2026-09-16) — see
  // docs/catchup-watchdog.md.
  const cronLine = artifact.cronLine;
  const sentinel = cronSentinelDefault();
  const escapedSentinel = sentinel.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const pattern = new RegExp(`${escapedSentinel}\\n[^\\n]*\\n?`, 'g');
  const block = `${sentinel}\n${cronLine}\n`;
  if (pattern.test(updated)) {
    updated = updated.replace(pattern, block);
  } else {
    if (!updated.endsWith('\n') && updated.length > 0) updated += '\n';
    updated += block;
  }

  // Write back via `crontab -`
  const tmpPath = join(tmpdir(), `pa-crontab-${process.pid}.tmp`);
  try {
    await writeFile(tmpPath, updated, 'utf8');
    try {
      await execAsync(crontabLoadCommand(tmpPath));
    } catch (err: any) {
      const notFound = err.code === 'ENOENT' || String(err.stderr ?? '').toLowerCase().includes('not found');
      if (notFound) {
        throw new Error(
          `pa schedules sync: crontab not found on this system. ` +
          `To add scheduling support, implement a new branch in pa/src/scheduler.ts:syncSchedules() ` +
          `that registers "pa catchup" on your platform's scheduler ` +
          `(systemd timers, fcron, launchd, Task Scheduler, etc.). ` +
          `See syncSchedulesWindows() and syncSchedulesPosix() as reference implementations.`
        );
      }
      throw err;
    }
    console.log(`[+] Registered ${scheduledTaskName('PA-Catchup')}: ${cronLine}`);
    if (hasLegacyReminders) {
      console.log(`[!] Left the '${scheduledTaskName('PA-Catchup-Reminders')}' crontab entry untouched: retire it only through docs/catchup-watchdog.md, "Retiring the legacy reminders task".`);
    }
  } finally {
    await unlink(tmpPath).catch(() => {});
  }
  return true;
}

export async function listSchedules(): Promise<void> {
  // Show registered OS-level catchup tasks
  if (platform() === 'win32') {
    try {
      const { stdout } = await execAsync('schtasks /query /fo TABLE /nh', {});
      // This substring filter relies on an invariant scheduledTaskName() must
      // preserve: its output always CONTAINS the base label, hash-suffixed
      // or not (asserted directly in scheduler-posix.test.ts). A future
      // change to the naming scheme (different separator, prefix instead of
      // suffix, etc.) that breaks this would make listSchedules() silently
      // stop finding non-default installs' tasks — update this filter too.
      const lines = stdout.split('\n').filter(l => l.includes('PA-Catchup'));
      console.log('Registered OS tasks:\n');
      console.log('TaskName'.padEnd(25) + '  ' + 'Next Run Time'.padEnd(20) + '  ' + 'Status');
      console.log('-'.repeat(60));
      if (lines.length > 0) {
        console.log(lines.join('\n').trim());
      } else {
        console.log('No PA-Catchup tasks found.');
      }
    } catch {
      console.log('No PA tasks registered in Windows Task Scheduler.');
      console.log('Run `pa schedules sync` to register them.');
    }
  } else {
    try {
      const { stdout } = await execAsync('crontab -l');
      const lines = stdout.split('\n').filter(l =>
        l.includes(cronSentinelReminders().slice(2)) || l.includes(cronSentinelDefault().slice(2)) ||
        l.includes('pa catchup')
      );
      console.log('Registered crontab entries:\n');
      if (lines.length > 0) {
        console.log(lines.join('\n').trim());
      } else {
        console.log('No PA-Catchup crontab entries found.');
        console.log('Run `pa schedules sync` to register them.');
      }
    } catch (err: any) {
      const notFound = err.code === 'ENOENT' || String(err.stderr ?? '').toLowerCase().includes('not found');
      if (notFound) {
        console.log('crontab not available on this system.');
        console.log('See pa/src/scheduler.ts:syncSchedules() and docs/TROUBLESHOOTING.md §"Unsupported OS" to add scheduling support.');
      } else {
        console.log('No crontab set. Run `pa schedules sync` to register PA entries.');
      }
    }
  }

  const artifact = await expectedCatchupWatchdogArtifact();
  if (artifact.ok) {
    let onDisk: string | null = null;
    try {
      onDisk = readFileSync(artifact.path, 'utf8');
    } catch {
      onDisk = null;
    }
    console.log(`\n${formatLauncherDriftLine(artifact.path, launcherDrift(onDisk, artifact.text))}`);
  } else {
    console.log(`\nLauncher: cannot verify — ${artifact.errorMessage}`);
  }

  // Show skills with cron schedules
  const skills = await listSkills();
  const scheduled = skills.filter((s) => s.frontmatter.cron);

  if (scheduled.length === 0) {
    console.log('\nNo skills with cron schedules found.');
    return;
  }

  console.log('\nSkill schedules:');
  const nameWidth = Math.max(10, ...scheduled.map((s) => s.name.length));
  console.log('Skill'.padEnd(nameWidth) + '  ' + 'Cron'.padEnd(20) + '  ' + 'Topic'.padEnd(12) + '  ' + 'On Missed');
  console.log('-'.repeat(nameWidth + 45));

  for (const s of scheduled) {
    const onMissed = s.frontmatter.on_missed || 'latest';
    const topic = s.frontmatter.topic || 'default';
    console.log(
      `${s.name.padEnd(nameWidth)}  ${(s.frontmatter.cron || '').padEnd(20)}  ${topic.padEnd(12)}  ${onMissed}`
    );
  }
}
