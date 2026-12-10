import { spawn } from 'child_process';
import { loadConfig } from './config.js';
import { loadSecrets } from './secrets.js';
import type { WorkerConfig, CommandResult, RunOptions, FailoverNotifyPayload } from './types.js';
import { notifyUser } from './lib/notify.js';
import { blackboard } from './blackboard.js';
import { logger } from './lib/log.js';
import { constraintSetsAt, resolveConstraintRules, partitionDemoted } from './lib/constraint-rules.js';
import { admissionClassFor } from './lib/dynamic-slots.js';
import { isWorkerCoolingDown, recordRateLimit, parseRateLimitDuration, classifyRateLimit, workerRateLimitFamily, getCooldownStatus, getWorkerCooldown, clearRateLimitCache, autoDispatchEligibility, recordWorkerFault, clearWorkerFaultStreak, isWorkerQuotaExhaustedWithNoSuccess } from './rate-limits.js';
import type { AutoDispatchEligibilityOpts, AutoDispatchIneligibility } from './rate-limits.js';
import { stopWorkerByResource } from './lib/worker-stop-core.js';
import { voiceInboxTaskStates } from './lib/voice-inbox-ledger.js';
import { resolveProfileCliEnvSync } from './lib/profiles.js';
// Local binding for the concurrent-dispatch hold (the re-export below keeps
// the public import path stable for existing consumers).
import { WORKER_ALREADY_ACTIVE_ERROR } from './worker-exec.js';

// Re-exports for backward compatibility — all existing imports from workers.js continue to work
export { executeWorker, collectBgAlerts, selectKillTargets, _setOrphanSweepDepsForTest, WORKER_ALREADY_ACTIVE_ERROR } from './worker-exec.js';
export type { BgEntry, BgAlertEntry } from './worker-exec.js';
export { readStateTail } from './state-monitor.js';
export { isWorkerCoolingDown, recordRateLimit, parseRateLimitDuration, classifyRateLimit, getCooldownStatus, getWorkerCooldown, clearRateLimitCache, autoDispatchEligibility, recordWorkerFault, clearWorkerFaultStreak, isWorkerQuotaExhaustedWithNoSuccess };
export type { AutoDispatchEligibilityOpts, AutoDispatchIneligibility };

// --- Worker availability ---

export interface WorkerCheckDetail {
  ok: boolean;
  reason: 'ok' | 'timeout' | 'spawn-error' | 'nonzero-exit';
  exitCode: number | null;
  signal: NodeJS.Signals | null;
  elapsedMs: number;
  stderrSnippet: string;
  attempts: 1 | 2;
}

export async function checkWorkerDetailed(worker: WorkerConfig, env?: Record<string, string>): Promise<WorkerCheckDetail> {
  const timeoutMs = (worker.check_timeout || 30) * 1000;
  // Raw spawn-error message, captured for the FINAL-result warn (a spawn error
  // never retries, so the final result is always this probe's — but the log is
  // emitted at final-result level like every other classification, not here).
  let spawnErrorMessage = '';
  const runProbe = (): Promise<WorkerCheckDetail> => {
    return new Promise((resolve) => {
      let stderr = '';
      const start = Date.now();
      const child = spawn(worker.check, {
        shell: true,
        stdio: ['ignore', 'ignore', 'pipe'],
        timeout: timeoutMs,
        // Profiles phase 2 follow-up: this install's profile.cli_env —
        // per-profile CLI config dirs (e.g. CLAUDE_CONFIG_DIR). Same merge
        // position as worker-exec's mergedEnv: above ambient process.env,
        // below caller-supplied env (secrets). Fail-open: invalid ⇒ {}.
        env: { ...process.env, ...resolveProfileCliEnvSync(), ...env },
        windowsHide: true,
      });
      child.stderr?.on('data', (d: Buffer) => { stderr += d.toString(); });
      child.on('error', (err) => {
        spawnErrorMessage = err.message;
        resolve({
          ok: false,
          reason: 'spawn-error',
          exitCode: null,
          signal: null,
          elapsedMs: Date.now() - start,
          stderrSnippet: err.message.trim().slice(0, 200),
          attempts: 1,
        });
      });
      // Resolve on 'exit', not 'close': under shell:true the direct child is
      // cmd.exe, and `timeout` kills only IT — a grandchild the check command
      // left behind inherits the stdio pipes and keeps 'close' pending until it
      // exits on its own, so a 'close'-based resolve pays the grandchild's full
      // lifetime and check_timeout is defeated (observed 60s wall for
      // check_timeout: 1, full-suite profile 2026-10-30). stderr read here may
      // miss tail bytes still in flight at exit — acceptable for a bounded
      // health check that logs only the failure path.
      child.on('exit', (code, signal) => {
        const elapsedMs = Date.now() - start;
        const stderrTrimmed = stderr.trim();
        const stderrSnippet = stderrTrimmed.slice(0, 200);

        if (code === 0) {
          resolve({
            ok: true,
            reason: 'ok',
            exitCode: 0,
            signal: signal,
            elapsedMs,
            stderrSnippet: '',
            attempts: 1,
          });
          return;
        }

        if (code === null) {
          resolve({
            ok: false,
            reason: 'timeout',
            exitCode: null,
            signal: signal ?? 'SIGTERM',
            elapsedMs,
            stderrSnippet,
            attempts: 1,
          });
          return;
        }

        resolve({
          ok: false,
          reason: 'nonzero-exit',
          exitCode: code,
          signal: signal,
          elapsedMs,
          stderrSnippet,
          attempts: 1,
        });
      });
    });
  };

  const first = await runProbe();
  let detail: WorkerCheckDetail;
  if (first.reason === 'timeout') {
    const retry = await runProbe();
    if (retry.ok) {
      detail = {
        ...retry,
        ok: true,
        reason: 'ok',
        attempts: 2,
      };
    } else {
      detail = {
        ...retry,
        attempts: 2,
      };
    }
  } else {
    detail = first;
  }

  // LOG RULE: one warn per unhealthy FINAL result, classified off the final
  // detail (so a timeout that recovered on retry stays silent and a retried
  // timeout logs its true attempt count). Healthy results stay silent.
  if (!detail.ok) {
    if (detail.reason === 'timeout') {
      logger.warn('workers', `check timed out: ${worker.name} after ${detail.elapsedMs}ms (${detail.attempts} attempt(s), check_timeout ${worker.check_timeout || 30}s) — CLI may be slow under load, not missing`);
    } else if (detail.reason === 'spawn-error') {
      logger.warn('workers', `check error: ${worker.name} — ${spawnErrorMessage}`);
    } else {
      logger.warn('workers', `check failed: ${worker.name} (exit:${detail.exitCode}) — ${detail.stderrSnippet}`);
    }
  }
  return detail;
}

export async function checkWorker(worker: WorkerConfig, env?: Record<string, string>): Promise<boolean> {
  const detail = await checkWorkerDetailed(worker, env);
  return detail.ok;
}

/** Exact error string the zero-attempt cascade returns when every candidate worker is skipped (cooling/unavailable/excluded) — consumers match on this constant (never a re-typed literal) to classify "wall" outcomes. Exported single source. */
export const NO_WORKERS_AVAILABLE_ERROR = 'No workers available';

/**
 * True when at least one configured worker can currently receive an automatic
 * dispatch — i.e. exists, is not manual_only-ineligible, and is not cooling.
 * Deliberately does NOT run checkWorker (a spawn per worker): this is the
 * lightweight "is the fleet dead" question maintenance jobs and replay arms
 * ask before re-injecting work. THROWS on a config read error — callers decide
 * their own fail direction (the voice-inbox replay gate fails open; a strict
 * capability check should see the failure).
 */
export async function anyAutoDispatchableWorker(opts: AutoDispatchEligibilityOpts = {}): Promise<boolean> {
  const config = await loadConfig();
  for (const w of config.workers) {
    const eligibility = await autoDispatchEligibility(w, {
      preferredWorker: opts.preferredWorker,
      workerPin: opts.workerPin ?? config.worker_pin,
      excludeWorkers: opts.excludeWorkers,
    });
    if (eligibility.eligible) return true;
  }
  return false;
}

/** Collapse an unbounded resource id (topic key, task id) to its stable
 *  family for alert dedup keys — alert-substrate rule: dedup keys never
 *  embed topic ids or counts. 'skill-<name>' resources are already bounded
 *  (skill names), so they keep their identity. */
function resourceFamilyKey(resourceKey: string): string {
  if (resourceKey.startsWith('skill-')) return resourceKey;
  if (resourceKey.startsWith('topic-')) return 'topic-turn';
  if (resourceKey.startsWith('task-')) return 'task-turn';
  return 'turn';
}

// --- Registration-window stop race (AI-263, 2026-10-10) ----------------------

/** Watcher poll cadence. */
const STOP_RACE_POLL_MS_DEFAULT = 50;
/** How long from attempt start the watcher stays armed. The race window it
 *  owns is [the per-candidate cancelled() poll → the child's worker-pids
 *  registration]; its length is dominated by the availability probe
 *  (checkWorker, up to check_timeout — 30s default), so the default window
 *  covers a full probe plus spawn slack. */
const STOP_RACE_WINDOW_MS_DEFAULT = 35_000;

function stopRaceEnvMs(name: string, fallback: number): number {
  const v = Number(process.env[name]);
  return Number.isFinite(v) && v > 0 ? v : fallback;
}

const stopRaceSleep = (ms: number): Promise<void> => new Promise<void>((r) => setTimeout(r, ms));

// Concurrent-dispatch hold (2026-11-02, background-handoff-audit incident 2):
// a dispatch at a conversation resource whose PREVIOUS worker is still live
// hits the DDS-C deterministic refusal (WORKER_ALREADY_ACTIVE_ERROR) inside
// executeWorker. The refusal is RESOURCE-scoped — no other ladder candidate
// can win it — so the ladder must not treat it as a worker failure: it holds
// behind the live dispatch (bounded retry with backoff on the SAME worker)
// and only gives up after the budget. The incident class: both ladder
// attempts burned on the refusal in ~4s and the operator's follow-up died
// with an empty result.
const CONCURRENT_HOLD_MAX_MS_DEFAULT = 120_000;
const CONCURRENT_HOLD_BACKOFF_MS_DEFAULT = 5_000;
const CONCURRENT_HOLD_BACKOFF_CAP_MS = 30_000;

function concurrentHoldEnvMs(name: string, fallback: number, min: number): number {
  const v = Number(process.env[name]);
  return Number.isFinite(v) && v >= min ? v : fallback;
}

/**
 * Hold behind a live same-resource dispatch: retry THIS worker with backoff
 * until the DDS-C refusal clears or the hold budget expires. Caller
 * cancellation and noFallback are honored (a cancelled or single-shot
 * dispatch never waits). The returned result is the LAST attempt's — the
 * caller decides the give-up shape.
 */
async function holdBehindLiveDispatch(args: {
  worker: WorkerConfig;
  prompt: string;
  attemptOpts: RunOptions;
  current: CommandResult;
  resource: string;
  cancelled: () => boolean;
  // WP1 (2026-11-24): the work can be abandoned out-of-band mid-hold (every
  // served voice task already terminal in the ledger). A hold that keeps
  // spawning attempts for a cancelled task is exactly the failover hop this
  // gate exists to prevent — polled alongside `cancelled`, fail-open.
  abandoned?: () => Promise<boolean> | boolean;
  ctx: Record<string, unknown>;
}): Promise<CommandResult> {
  const { executeWorker, WORKER_ALREADY_ACTIVE_ERROR } = await import('./worker-exec.js');
  const isAbandoned = async (): Promise<boolean> => (await args.abandoned?.()) === true;
  const maxMs = concurrentHoldEnvMs('PA_CONCURRENT_HOLD_MAX_MS', CONCURRENT_HOLD_MAX_MS_DEFAULT, 0);
  const backoffStartMs = concurrentHoldEnvMs('PA_CONCURRENT_HOLD_BACKOFF_MS', CONCURRENT_HOLD_BACKOFF_MS_DEFAULT, 1);
  const deadline = Date.now() + maxMs;
  let backoffMs = backoffStartMs;
  let result = args.current;
  let attempt = 0;
  while (result.error === WORKER_ALREADY_ACTIVE_ERROR && !args.cancelled() && !(await isAbandoned()) && Date.now() < deadline) {
    attempt++;
    const remaining = deadline - Date.now();
    const waitMs = Math.min(backoffMs, Math.max(remaining, 0));
    logger.warn('workers', `concurrent hold: ${args.worker.name} waiting behind the live dispatch on ${args.resource} (attempt ${attempt}, waiting ${waitMs}ms, ${remaining}ms budget left)`, args.ctx);
    if (waitMs > 0) await stopRaceSleep(waitMs);
    if (args.cancelled() || (await isAbandoned())) break;
    result = await executeWorker(args.worker, args.prompt, args.attemptOpts);
    backoffMs = Math.min(backoffMs * 2, CONCURRENT_HOLD_BACKOFF_CAP_MS);
  }
  if (result.error === WORKER_ALREADY_ACTIVE_ERROR && attempt > 0) {
    logger.warn('workers', `concurrent hold expired: ${args.worker.name} still refused on ${args.resource} after ${attempt} hold attempt(s) — giving up without failing over (no other candidate can win a resource-scoped refusal)`, args.ctx);
  }
  return result;
}

// Host-spawn hold (2026-11-03, landed with tests/host-spawn-hold.test.ts): a
// HOST-scoped spawn failure — the OS could not start the child shell at all
// (spawn cmd.exe ENOENT/EACCES, or the libuv negated code) — is not a worker
// failure. Every ladder candidate spawns through the same cmd.exe, so treating
// it as one worker's failure burns the whole ladder on a transient host
// condition (the incident class: "Failed to start agy: spawn
// C:\WINDOWS\system32\cmd.exe ENOENT"). The hold retries the SAME worker with
// backoff, bounded by PA_HOST_SPAWN_HOLD_MAX_MS; on expiry it falls through to
// the normal ladder (unlike the resource-scoped concurrent hold, which returns
// without failing over — here the next candidate may genuinely be configured
// to spawn differently).
const HOST_SPAWN_HOLD_MAX_MS_DEFAULT = 120_000;
const HOST_SPAWN_HOLD_BACKOFF_MS_DEFAULT = 10_000;
const HOST_SPAWN_HOLD_BACKOFF_CAP_MS = 30_000;

/**
 * True when a CommandResult is a host-scoped spawn failure: the worker process
 * was never started by the OS. Two shapes qualify — executeWorker's
 * child.on('error') path (exitCode -1 + "Failed to start <worker>: ..." with
 * ENOENT/EACCES in the message) and the libuv negated ENOENT code (-4058) some
 * Windows paths surface. An ordinary CLI failure (exit 1, module-not-found, a
 * worker script's own ENOENT in its output) must NOT match: only the
 * "Failed to start" prefix produced by the spawn layer counts.
 */
export function isHostSpawnFailureResult(
  result: Pick<CommandResult, 'exitCode' | 'error'> & { success?: boolean },
): boolean {
  if (result.success) return false;
  if (result.exitCode === -4058) return true;
  return (
    result.exitCode === -1 &&
    typeof result.error === 'string' &&
    result.error.startsWith('Failed to start ') &&
    /ENOENT|EACCES/i.test(result.error)
  );
}

/**
 * Hold through a host-scoped spawn failure: retry THIS worker with backoff
 * until the host condition clears or the hold budget expires. Caller
 * cancellation is honored (a cancelled dispatch never waits). The returned
 * result is the LAST attempt's — on expiry the caller falls through to the
 * normal ladder. `execOverride` exists only for the test seam below.
 */
async function holdThroughHostSpawnFailure(args: {
  worker: WorkerConfig;
  prompt: string;
  attemptOpts: RunOptions;
  current: CommandResult;
  resource: string;
  cancelled: () => boolean;
  // WP1 (2026-11-24): same abandonment stop as the DDS-C hold — never keep
  // spawning attempts for work the ledger already closed.
  abandoned?: () => Promise<boolean> | boolean;
  ctx: Record<string, unknown>;
}): Promise<CommandResult> {
  const { executeWorker } = await import('./worker-exec.js');
  const isAbandoned = async (): Promise<boolean> => (await args.abandoned?.()) === true;
  const maxMs = concurrentHoldEnvMs('PA_HOST_SPAWN_HOLD_MAX_MS', HOST_SPAWN_HOLD_MAX_MS_DEFAULT, 0);
  const backoffStartMs = concurrentHoldEnvMs('PA_HOST_SPAWN_HOLD_BACKOFF_MS', HOST_SPAWN_HOLD_BACKOFF_MS_DEFAULT, 1);
  const deadline = Date.now() + maxMs;
  let backoffMs = backoffStartMs;
  let result = args.current;
  let attempt = 0;
  const exec = hostSpawnHoldExecOverride ?? executeWorker;
  while (isHostSpawnFailureResult(result) && !args.cancelled() && !(await isAbandoned()) && Date.now() < deadline) {
    attempt++;
    const remaining = deadline - Date.now();
    const waitMs = Math.min(backoffMs, Math.max(remaining, 0));
    logger.warn('workers', `host-spawn hold: ${args.worker.name} spawn failed at the host level — holding on the same worker (attempt ${attempt}, waiting ${waitMs}ms, ${remaining}ms budget left)`, args.ctx);
    if (waitMs > 0) await stopRaceSleep(waitMs);
    if (args.cancelled() || (await isAbandoned())) break;
    result = await exec(args.worker, args.prompt, args.attemptOpts);
    backoffMs = Math.min(backoffMs * 2, HOST_SPAWN_HOLD_BACKOFF_CAP_MS);
  }
  if (isHostSpawnFailureResult(result) && attempt > 0) {
    logger.warn('workers', `host-spawn hold expired: ${args.worker.name} still failing at the host level after ${attempt} hold attempt(s) — falling through to the next ladder candidate`, args.ctx);
  }
  return result;
}

// Test seam (same pattern as worker-exec's _setOrphanSweepDepsForTest): a real
// host-spawn ENOENT is not reachable in-process — checkWorker's availability
// probe also spawns through cmd.exe, so breaking ComSpec in a test marks every
// candidate unavailable BEFORE the ladder reaches executeWorker. Tests swap the
// hold loop's execute function instead; null restores production behavior.
let hostSpawnHoldExecOverride: typeof import('./worker-exec.js').executeWorker | null = null;
export function _setHostSpawnHoldExecForTest(
  fn: typeof import('./worker-exec.js').executeWorker | null,
): void {
  hostSpawnHoldExecOverride = fn;
}

// Model-cap busy hold (2026-11-04 fleet-recovery WP-D): a per-model
// concurrency-cap refusal (`model-cap busy: <tag>`, worker-exec's bounded
// claimModelSlot wait exhausted) is RESOURCE-scoped unavailability on the
// CLAIMED TAG — the live holder is another run of the same model group, and no
// amount of ladder attempts makes the slot free sooner. Treating it as a
// worker failure burns a hop per refusal and, with no candidates left, flips
// the TASK to terminal failed while its conversation showed live work seconds
// earlier (the 2026-11-04 incident discarded a finished verification step
// 4s after it posted). The hold mirrors the DDS-C concurrent-dispatch hold
// (bounded budget, 5s→30s backoff) under a SEPARATE PA_MODEL_CAP_HOLD_* knob
// family, but on expiry it falls through to the normal ladder — unlike the
// DDS-C refusal, a different-tag candidate can genuinely win. The governor's
// caps themselves are never touched here (operator-owned state).
const MODEL_CAP_HOLD_MAX_MS_DEFAULT = 120_000;
const MODEL_CAP_HOLD_BACKOFF_MS_DEFAULT = 5_000;
const MODEL_CAP_HOLD_BACKOFF_CAP_MS = 30_000;
const MODEL_CAP_BUSY_ERROR_PREFIX = 'model-cap busy: ';

/**
 * True when a CommandResult is the per-model governor's cap refusal: the
 * worker was never spawned because the tag's concurrency cap was exhausted
 * (worker-exec's bounded claimModelSlot wait ran out).
 */
export function isModelCapBusyResult(
  result: Pick<CommandResult, 'success' | 'error'>,
): boolean {
  return (
    !result.success &&
    typeof result.error === 'string' &&
    result.error.startsWith(MODEL_CAP_BUSY_ERROR_PREFIX)
  );
}

/**
 * Hold behind a busy per-model slot: retry THIS worker with backoff until the
 * cap refusal clears or the hold budget expires. Caller cancellation is
 * honored (a cancelled dispatch never waits). The returned result is the LAST
 * attempt's — on expiry the caller falls through to the normal ladder AND
 * stamps `modelCapHoldExpired` so the lane executor parks the task instead of
 * closing it failed. `execOverride` exists only for the test seam below.
 */
async function holdBehindModelCapRefusal(args: {
  worker: WorkerConfig;
  prompt: string;
  attemptOpts: RunOptions;
  current: CommandResult;
  resource: string;
  cancelled: () => boolean;
  // WP1 (2026-11-24): same abandonment stop as the other holds — a cap wait
  // must never end in a spawn for work the ledger already closed.
  abandoned?: () => Promise<boolean> | boolean;
  ctx: Record<string, unknown>;
}): Promise<CommandResult> {
  const { executeWorker } = await import('./worker-exec.js');
  const isAbandoned = async (): Promise<boolean> => (await args.abandoned?.()) === true;
  const maxMs = concurrentHoldEnvMs('PA_MODEL_CAP_HOLD_MAX_MS', MODEL_CAP_HOLD_MAX_MS_DEFAULT, 0);
  const backoffStartMs = concurrentHoldEnvMs('PA_MODEL_CAP_HOLD_BACKOFF_MS', MODEL_CAP_HOLD_BACKOFF_MS_DEFAULT, 1);
  const deadline = Date.now() + maxMs;
  let backoffMs = backoffStartMs;
  let result = args.current;
  let attempt = 0;
  while (isModelCapBusyResult(result) && !args.cancelled() && !(await isAbandoned()) && Date.now() < deadline) {
    attempt++;
    const remaining = deadline - Date.now();
    const waitMs = Math.min(backoffMs, Math.max(remaining, 0));
    logger.warn('workers', `model-cap hold: ${args.worker.name} waiting for a free slot on ${args.current.error} (attempt ${attempt}, waiting ${waitMs}ms, ${remaining}ms budget left)`, args.ctx);
    if (waitMs > 0) await stopRaceSleep(waitMs);
    if (args.cancelled() || (await isAbandoned())) break;
    result = await executeWorker(args.worker, args.prompt, args.attemptOpts);
    backoffMs = Math.min(backoffMs * 2, MODEL_CAP_HOLD_BACKOFF_CAP_MS);
  }
  if (isModelCapBusyResult(result) && attempt > 0) {
    logger.warn('workers', `model-cap hold expired: ${args.worker.name} still refused on ${args.resource} after ${attempt} hold attempt(s) — falling through to the next ladder candidate (a different-tag candidate can win); the task layer parks on the stamped result`, args.ctx);
  }
  return result;
}

/**
 * Arm the stop-race watcher for ONE candidate attempt.
 *
 * The per-candidate `cancelled()` poll runs BEFORE the availability probe and
 * the spawn; the stopper's own kill-by-resource snapshots the worker-pids
 * registry BEFORE the child registers. A stop landing between the two points
 * (the check→register window) was invisible to every in-cascade check: the
 * kill found nothing (killed=0) and the freshly-spawned worker ran to
 * completion — the clean-finishing escapee. This watcher closes it: when the
 * caller's cancellation flips inside the window, kill the registered worker
 * tree as soon as the registration is visible, before first output.
 *
 * Scoped to one in-flight attempt (ends when the attempt's executeWorker
 * resolves or the window expires — never a background schedule); its only
 * durable effect is the same registry removal the /stop kill path itself
 * performs. Post-registration flips are NOT this watcher's job — the
 * stopper's own kill finds the registered tree from then on, and a worker
 * that still finishes cleanly is handled by the caller's reply path
 * (the bot's shouldSwapToStopped discards the answer).
 *
 * Armed only when the dispatch carries BOTH a cancellation predicate and a
 * resource (the registry key the kill needs). All failures fail open toward
 * "not cancelled" — a watcher defect must never take the dispatch down.
 */
function startStopRaceWatch(
  resource: string,
  cancelled: () => boolean,
  ctx: Record<string, unknown>,
): { finished: Promise<void>; signalSettled: () => void } {
  const pollMs = stopRaceEnvMs('PA_STOP_RACE_POLL_MS', STOP_RACE_POLL_MS_DEFAULT);
  const windowMs = stopRaceEnvMs('PA_STOP_RACE_WINDOW_MS', STOP_RACE_WINDOW_MS_DEFAULT);
  let stopped = false;
  const finished = (async () => {
    const start = Date.now();
    while (!stopped && Date.now() - start < windowMs) {
      await stopRaceSleep(pollMs);
      if (stopped || !cancelled()) continue;
      // The stop landed inside the window. Kill as soon as this dispatch's
      // registration is visible — stopWorkerByResource returns 0 both when
      // the child has not registered yet and when it already exited, so the
      // retry is what makes the kill registration-gated without guessing.
      while (!stopped && Date.now() - start < windowMs) {
        let killed = 0;
        try {
          killed = await stopWorkerByResource(resource);
        } catch (err) {
          logger.warn('workers', `stop-race kill threw — retrying: ${(err as Error).message}`, ctx);
        }
        if (killed > 0) {
          logger.info('workers', 'stop-race: killed the registered worker tree after the caller stop landed mid-window', ctx);
          return;
        }
        if (stopped) return;
        await stopRaceSleep(pollMs);
      }
      if (!stopped) {
        logger.warn('workers', 'stop-race: caller stop landed but no registered worker was killable in the window (escaped or already finished — the reply path discards a clean answer)', ctx);
      }
      return;
    }
  })();
  return {
    finished,
    // The main flow calls this the moment the attempt settles so the watcher
    // never outlives its attempt.
    signalSettled: () => { stopped = true; },
  };
}

// --- Rate limit detection ---

export interface RateLimitCheck {
  hit: boolean;
  pattern?: string;
  snippet?: string;  // ~120 char window around the match in combined output
}

export function isRateLimited(worker: WorkerConfig, result: CommandResult): RateLimitCheck {
  // codex/agy/devin: API/quota errors come from stderr/NDJSON (result.error), a clean error channel
  //                  separate from agent text — never scan output for these.
  // claude/zclaude: rate-limit text can appear in the stream output, so scan both; but patterns
  //                 must be specific phrases seen in real errors, not broad heuristics.
  const combined = (worker.name === 'codex' || worker.name === 'agy' || worker.name === 'devin')
    ? (result.error || '')
    : `${result.output}\n${result.error || ''}`;
  const lower = combined.toLowerCase();
  for (const pattern of worker.rate_limit_patterns) {
    const idx = lower.indexOf(pattern.toLowerCase());
    if (idx !== -1) {
      const start = Math.max(0, idx - 40);
      const end = Math.min(combined.length, idx + pattern.length + 80);
      return { hit: true, pattern, snippet: combined.slice(start, end).replace(/\n/g, ' ') };
    }
  }
  return { hit: false };
}

/**
 * Auth-refusal gate (2026-10-16, infra-sweep finding 1): identical channel
 * rules and matching mechanics to isRateLimited, but over the per-worker
 * `auth_patterns` list. A hit is a REQUEST for an auth bench, never the
 * verdict — the runWithFailover loop benches only on the classifier's
 * 'auth-error' confirmation; the pattern alone never does.
 */
export function isAuthRefusal(worker: WorkerConfig, result: CommandResult): RateLimitCheck {
  const patterns = worker.auth_patterns ?? [];
  if (patterns.length === 0) return { hit: false };
  // Same channel selection as isRateLimited: codex/agy/devin keep a clean
  // error channel — agent output text is never scanned for auth evidence.
  const combined = (worker.name === 'codex' || worker.name === 'agy' || worker.name === 'devin')
    ? (result.error || '')
    : `${result.output}\n${result.error || ''}`;
  const lower = combined.toLowerCase();
  for (const pattern of patterns) {
    const idx = lower.indexOf(pattern.toLowerCase());
    if (idx !== -1) {
      const start = Math.max(0, idx - 40);
      const end = Math.min(combined.length, idx + pattern.length + 80);
      return { hit: true, pattern, snippet: combined.slice(start, end).replace(/\n/g, ' ') };
    }
  }
  return { hit: false };
}

// --- Public API ---

export async function getAvailableWorkers(): Promise<Array<WorkerConfig & { available: boolean }>> {
  const secrets = await loadSecrets();
  const config = await loadConfig();
  const results = await Promise.all(
    config.workers.map(async (w) => ({
      ...w,
      available: await checkWorker(w, secrets),
    }))
  );
  return results;
}

/**
 * Filter secrets for a worker based on its secret_allowlist.
 *
 * If the worker has no secret_allowlist, return all secrets unchanged (backward compatible).
 * If the worker has a secret_allowlist, return only the named secrets that exist.
 * Warn about any names in the allowlist that don't exist in secrets.env.
 */
export function filterSecretsForWorker(
  allSecrets: Record<string, string>,
  worker: WorkerConfig
): Record<string, string> {
  // No allowlist = receive all secrets (current behavior, backward compatible)
  if (!worker.secret_allowlist || worker.secret_allowlist.length === 0) {
    return allSecrets;
  }

  const filtered: Record<string, string> = {};
  const missing: string[] = [];

  for (const name of worker.secret_allowlist) {
    if (allSecrets[name] !== undefined) {
      filtered[name] = allSecrets[name];
    } else {
      missing.push(name);
    }
  }

  // Fail-soft on unknown names: warn but continue with the subset that exists
  if (missing.length > 0) {
    const missingStr = missing.join(', ');
    console.warn(`[workers] Worker '${worker.name}' secret_allowlist references missing secrets: ${missingStr}. These will be omitted.`);
    logger.warn('workers', 'secret_allowlist missing secrets', { worker: worker.name, missing });
  }

  return filtered;
}

export async function runWithFailover(
  prompt: string,
  options: RunOptions
): Promise<{ result: CommandResult; worker: string }> {
  const { executeWorker, filterDispatchCandidates } = await import('./worker-exec.js');
  // Test seam (see _setHostSpawnHoldExecForTest): null in production, so this
  // is the real executeWorker on every non-test path.
  const exec = hostSpawnHoldExecOverride ?? executeWorker;
  const config = await loadConfig();
  // Constraint rules (unified-routing-brain phase A): resolved ONCE per
  // dispatch and applied at every seam below — the candidate reorder, the
  // per-candidate ban, and each "is there another hop?" scan. A ban outranks
  // preferredWorker, worker_pin and manual_only: an operator who bans a worker
  // for a window means it, and a demote is the softer form (reorder only).
  const constraint = constraintSetsAt(resolveConstraintRules(config), new Date());
  const allSecrets = options.env || await loadSecrets();

  // Use injected notifyUser if available (for testing), otherwise use default
  const notify = options._bgTaskHooks?.notifyUser || notifyUser;

  // Reorder workers based on config and health state.
  // Model prefs (settings-models WP2, 2026-10-25): a CLI switched off in
  // Settings → Models is dropped from the POOL here, before every reorder —
  // so neither the router's candidateOrder nor a pin/preferredWorker can put it
  // back, and the failover ladder never sees it as a hop.
  let workers = filterDispatchCandidates(config.workers);

  // Apply worker_pin override if set (always first regardless of health).
  // ignoreWorkerPin (2026-09-19 router-as-orchestrator decision 25) skips
  // this reorder on router-decided turns — the deprecated operator pin must
  // not outrank the router's chain.
  if (config.worker_pin && !options.ignoreWorkerPin) {
    const pinned = workers.find((w) => w.name === config.worker_pin);
    const others = workers.filter((w) => w.name !== config.worker_pin);
    workers = pinned ? [pinned, ...others] : workers;
  }

  // candidateOrder (2026-09-19 decision 20): routed turns — stable-reorder so
  // the named candidates come first in the router's probability order;
  // unnamed workers keep the static order after them. The chain itself is
  // never narrowed: every configured worker still trails as failover.
  if (options.candidateOrder && options.candidateOrder.length > 0) {
    const order = new Map(options.candidateOrder.map((name, i) => [name, i]));
    const named = workers.filter((w) => order.has(w.name)).sort((a, b) => order.get(a.name)! - order.get(b.name)!);
    const rest = workers.filter((w) => !order.has(w.name));
    workers = [...named, ...rest];
  }

  // Constraint demote (phase A): a stable partition to the tail, applied
  // AFTER the router's candidateOrder (a demote is the operator overriding the
  // order) and BEFORE preferredWorker (a pin still goes first — a demote only
  // reorders, it never removes).
  if (constraint.demoted.size > 0) workers = partitionDemoted(workers, constraint.demoted);

  // Apply preferredWorker if set (higher priority than pin for this dispatch only)
  if (options.preferredWorker) {
    const preferred = workers.find((w) => w.name === options.preferredWorker);
    const others = workers.filter((w) => w.name !== options.preferredWorker);
    workers = preferred ? [preferred, ...others] : workers;
  }

  // Apply quota-aware failover ordering if enabled (opt-in, default OFF)
  if (config.quota_aware_failover) {
    const { availabilityHealthSnapshot } = await import('./lib/worker-availability.js');
    const healthMap = await availabilityHealthSnapshot(workers.map((w) => w.name));

    // Split into healthy and demoted workers
    const healthy: typeof workers = [];
    const demoted: typeof workers = [];

    for (const w of workers) {
      const health = healthMap.get(w.name) || { isCoolingDown: false, consecutiveFailures: 0 };
      // Demote if cooling down OR 3+ consecutive failures
      if (health.isCoolingDown || health.consecutiveFailures >= 3) {
        demoted.push(w);
      } else {
        healthy.push(w);
      }
    }

    // Preserve priority order within each group, demoted workers go to tail
    workers = [...healthy, ...demoted];
  }

  const ctx: Record<string, unknown> = {};
  if (options.resource) ctx['topic'] = options.resource;
  if (options.updateId !== undefined) ctx['update_id'] = options.updateId;

  // Local state for exhaustion tracking
  const attemptedWorkers: string[] = options.priorAttempts ? [...options.priorAttempts] : [];
  const switchEvents: Array<{ from: string; to: string; reason: string }> = [];
  // If priorAttempts exist, synthesize an initial switch event
  if (options.priorAttempts && options.priorAttempts.length > 0) {
    let firstNonExcluded: WorkerConfig | undefined;
    for (const w of workers) {
      if (constraint.banned.has(w.name)) continue;
      if (!options.excludeWorkers?.has(w.name) && !(await isWorkerCoolingDown(w.name))) {
        firstNonExcluded = w;
        break;
      }
    }
    if (firstNonExcluded) {
      switchEvents.push({
        from: options.priorAttempts[options.priorAttempts.length - 1],
        to: firstNonExcluded.name,
        reason: 'pinned-failure-fallback',
      });
    }
  }

  let finalResult: CommandResult = { success: false, output: '', error: NO_WORKERS_AVAILABLE_ERROR, exitCode: -1 };
  let finalWorkerName = 'none';
  let anyAttempted = false;

  // AI-092 gap, closed 2026-08-02. A Telegram /stop kills the worker that is
  // running RIGHT NOW, which surfaces here as an ordinary non-zero exit. The
  // callers' own stop checks all sit OUTSIDE this loop, so a kill landing
  // mid-cascade used to read as "that worker failed" and roll on to the next
  // one: the cancelled request got answered anyway (2026-08-02, thread 29 —
  // gemini killed at 21:59:22, claude answered at 22:02), plus a false
  // worker-exit page to pa-alerts and a "switching to" card for a request
  // nobody was waiting on. Cancellation is therefore polled per candidate,
  // and again immediately after a failed attempt — the kill almost always
  // lands mid-run, i.e. between those two points.
  // A caller-supplied predicate that throws must not take the dispatch down
  // with it: fail toward "not cancelled" (the behaviour callers get when they
  // pass nothing at all) rather than rejecting mid-cascade.
  // WP1 (2026-11-24): a task whose ledger row is terminal `cancelled` spawns
  // nothing — at dispatch or at any failover hop (a cancelled task was once
  // dispatched as a hop 90 s after its cancel). Probed read-only, fail-open,
  // cached ~500 ms so the per-candidate polls stay cheap. Every carried task
  // must be cancelled: a record that still carries a live task keeps running.
  let ledgerProbe: { at: number; cancelled: boolean } | undefined;
  const ledgerCancelled = (): boolean => {
    const ids = options.voiceTaskIds;
    if (!ids || ids.length === 0) return false;
    const now = Date.now();
    if (ledgerProbe && now - ledgerProbe.at < 500) return ledgerProbe.cancelled;
    let all = false;
    try {
      const states = voiceInboxTaskStates(ids);
      all = ids.every((id) => states.get(id)?.state === 'cancelled');
    } catch {
      all = false;
    }
    ledgerProbe = { at: now, cancelled: all };
    return all;
  };
  const cancelled = () => {
    try {
      if (options.isCancelled?.() === true) return true;
    } catch (err) {
      logger.warn('workers', `isCancelled threw — treating as not cancelled: ${(err as Error).message}`, ctx);
    }
    return ledgerCancelled();
  };

  // WP1 (2026-11-24): work abandoned out-of-band — e.g. every voice task this
  // dispatch serves is already terminal in the ledger (the operator cancelled
  // the task while a worker ran). Polled at the loop top BEFORE each candidate
  // spawn (plus a post-probe re-poll) and again right after a worker exits, so
  // a row cancelled mid-run stops the next hop before any switch card or
  // cooldown trip in the ordinary path; a kill landing inside a classification
  // await can still write (same window as `cancelled`). Same fail-open
  // contract as `cancelled`: a throwing probe must not take the dispatch down.
  const workAbandoned = async (): Promise<boolean> => {
    if (!options.isAbandoned) return false;
    try {
      return (await options.isAbandoned()) === true;
    } catch (err) {
      logger.warn('workers', `isAbandoned threw — treating as not abandoned: ${(err as Error).message}`, ctx);
      return false;
    }
  };

  // True when a LATER candidate could still be tried, so this hop's non-zero
  // exit is not the run's verdict. Deliberately cheap — it repeats the loop's
  // own manual_only/excluded/cooling filters but NOT checkWorker(), which
  // spawns a process per candidate. Over-optimism is safe: if every remaining
  // candidate turns out unavailable, the loop still ends at the
  // `Skill exhausted: <resource>` page below, so the failure is never silent.
  // Under noFallback there is no next hop by definition.
  // Why this exists: an intermediate failover hop paged
  // "Worker exited with code 1: <worker>" even when the next worker answered
  // (the 2026-08-23 alerts-week review §5.3).
  const hasEligibleCandidateAfter = async (index: number): Promise<boolean> => {
    if (options.noFallback) return false;
    for (let j = index + 1; j < workers.length; j++) {
      const w = workers[j];
      if (constraint.banned.has(w.name)) continue;
      const eligibility = await autoDispatchEligibility(w, {
        preferredWorker: options.preferredWorker,
        workerPin: config.worker_pin,
        excludeWorkers: options.excludeWorkers,
      });
      if (!eligibility.eligible) continue;
      return true;
    }
    return false;
  };

  // The next candidate after index `from` that could actually be tried: not
  // banned, not cooling, check script passes. Used only to NAME the hop target
  // in switch notices (one copy; the unfiltered failure-path scans differ).
  const nextProbeableWorker = async (from: number): Promise<WorkerConfig | undefined> => {
    for (let j = from + 1; j < workers.length; j++) {
      const w = workers[j];
      if (constraint.banned.has(w.name)) continue;
      if (!(await isWorkerCoolingDown(w.name)) && (await checkWorker(w, allSecrets)) && (options.checkAvailable ? await options.checkAvailable(w) : true)) {
        return w;
      }
    }
    return undefined;
  };

  for (let i = 0; i < workers.length; i++) {
    const worker = workers[i];

    // 0. Automatic-dispatch eligibility (manual_only / excluded / cooling) —
    // single predicate shared with the evaluator chain. Runs FIRST per
    // candidate, before the cancelled check (outcome table proven equivalent:
    // only skip-log vs abort interleaving changes when the first candidate is
    // ineligible AND cancelled — log-only, immaterial).
    const eligibility = await autoDispatchEligibility(worker, {
      preferredWorker: options.preferredWorker,
      workerPin: config.worker_pin,
      excludeWorkers: options.excludeWorkers,
    });
    if (!eligibility.eligible) {
      // manual_only workers never receive automatic failover traffic — they
      // run only when this dispatch EXPLICITLY names them (preferredWorker from
      // a bot /agent pick or a skill's `worker:` frontmatter, or a global
      // worker_pin). (2026-08-21, operator directive.)
      if (eligibility.reason === 'manual_only') {
        logger.info('workers', `skip: ${worker.name} — manual_only (not explicitly selected)`, ctx);
      } else if (eligibility.reason === 'excluded') {
        logger.info('workers', `skip: ${worker.name} — excluded (already failed)`, ctx);
      } else {
        logger.info('workers', `skip: ${worker.name} — cooling down`, ctx);
      }
      continue;
    }

    // 0b. Constraint ban (phase A). Deliberately AFTER the eligibility block
    // (so a banned manual_only worker still logs its manual_only skip first,
    // the pre-existing line callers grep for) and BEFORE the cancelled() check
    // — a ban is a pool fact, not a caller fact, so a cancelled request must
    // not be routed past it.
    if (constraint.banned.has(worker.name)) {
      logger.info('workers', `skip: ${worker.name} — banned by constraint rule`, ctx);
      continue;
    }

    // 0. Work abandoned out-of-band (WP1, 2026-11-24): the record's served
    // voice tasks are ALL terminal in the ledger (e.g. the operator cancelled
    // the task while a worker was running). Stop before spawning this
    // candidate — first try or failover hop — and skip the exhaustion /
    // rate-limit-wall alerts: nothing is wrong with the pool. Fail open: a
    // probe that throws must not abort a dispatch that would proceed.
    if (await workAbandoned()) {
      logger.info('workers', `abort: work abandoned before ${worker.name} — served voice tasks are already terminal`, ctx);
      return { result: finalResult, worker: finalWorkerName };
    }

    // 0a. Caller abandoned the request — stop, do NOT hand it to another worker.
    // Returns the last real result so the caller still sees a failed dispatch
    // (its own reply path swaps in the cancellation confirmation), and skips
    // the exhaustion/rate-limit-wall alerts below: nothing is wrong with the pool.
    if (cancelled()) {
      logger.info('workers', `abort: cancelled by caller before ${worker.name}`, ctx);
      return { result: finalResult, worker: finalWorkerName };
    }

    // 1. No blind re-probe (WP-16 §16(b) + its 18:57 follow-up). Operator-facing
    // turns skip a worker whose LAST classification/outcome was quota exhaustion
    // with no success since — before the availability probe, because a
    // `where agy.cmd`-style check says nothing about quota (18:35 incident: agy
    // passed every check, then sat silent for 14 minutes). The class comes from
    // the same derivation the memory gate uses, so topic/pwa turns are operator
    // turns here too. Background turns still probe; a successful probe clears
    // the fault streak, which is how the worker becomes eligible again.
    const admissionClass = admissionClassFor(options.resource, options.slotPriority, options.admissionClass);
    let quotaSkip = false;
    if (admissionClass === 'operator') {
      try {
        quotaSkip = await isWorkerQuotaExhaustedWithNoSuccess(worker.name);
      } catch (err) {
        // Fail open: a lock timeout must not abort a dispatch that would proceed.
        logger.warn('workers', `isWorkerQuotaExhaustedWithNoSuccess threw for ${worker.name} — no skip: ${(err as Error).message}`, ctx);
      }
    }
    if (quotaSkip) {
      logger.info('workers', `skip: ${worker.name} — quota-exhausted with no success since; operator turn skips blind re-probe`, ctx);
      if (options.onWorkerSwitch) {
        const nextWorker = await nextProbeableWorker(i);
        const payload: FailoverNotifyPayload = {
          from: worker.name,
          to: nextWorker?.name ?? null,
          kind: 'failure',
          reasonText: `${worker.name} quota-exhausted with no success since — skipped on operator turn`,
        };
        await options.onWorkerSwitch(payload);
        switchEvents.push({ from: worker.name, to: nextWorker?.name ?? 'none', reason: payload.reasonText });
      }
      continue;
    }

    // 2. Check script availability
    const available = (await checkWorker(worker, allSecrets)) && (options.checkAvailable ? await options.checkAvailable(worker) : true);
    if (!available) {
      logger.info('workers', `skip: ${worker.name} — not available`, ctx);
      if (options.onWorkerSwitch) {
        const nextWorker = await nextProbeableWorker(i);
        const payload: FailoverNotifyPayload = {
          from: worker.name,
          to: nextWorker?.name ?? null,
          kind: 'unavailable',
          reasonText: `${worker.name} check failed or script missing`,
        };
        await options.onWorkerSwitch(payload);
        switchEvents.push({ from: worker.name, to: nextWorker?.name ?? 'none', reason: payload.reasonText });
      }
      continue;
    }

    // WP1 verify (2026-11-24): the availability probe above can take seconds —
    // a caller cancel or a ledger abandonment landing inside it must not spawn
    // this candidate. Re-poll at the last point before exec.
    if (cancelled()) {
      logger.info('workers', `abort: cancelled by caller before ${worker.name} (post-probe re-poll)`, ctx);
      return { result: finalResult, worker: finalWorkerName };
    }
    if (await workAbandoned()) {
      logger.info('workers', `abort: work abandoned before ${worker.name} (post-probe re-poll)`, ctx);
      return { result: finalResult, worker: finalWorkerName };
    }

    logger.info('workers', `try: ${worker.name}`, ctx);
    attemptedWorkers.push(worker.name);
    anyAttempted = true;

    // Filter secrets for this worker based on its secret_allowlist (defense-in-depth)
    const workerSecrets = filterSecretsForWorker(allSecrets, worker);

    const workerExtraArgs = options.getExtraArgs ? options.getExtraArgs(worker) : options.extraArgs;
    const nextHopExists = await hasEligibleCandidateAfter(i);
    // AI-263: arm the registration-window stop watcher for THIS attempt. It
    // sits quiet (one cheap in-memory poll per tick) unless the caller's
    // cancellation flips during the check→register window above.
    const stopRace = options.isCancelled && options.resource
      ? startStopRaceWatch(options.resource, cancelled, ctx)
      : null;
    let result = await exec(worker, prompt, {
      ...options,
      extraArgs: workerExtraArgs,
      env: workerSecrets,
      agentName: worker.name,
      bgTasksConfig: options.bgTasksConfig ?? config.bg_tasks,
      suppressExitAlert: nextHopExists ? true : options.suppressExitAlert,
    });
    stopRace?.signalSettled();
    await (stopRace?.finished ?? Promise.resolve());

    // Concurrent-dispatch hold (2026-11-02, incident 2 of the background-
    // handoff audit): the DDS-C refusal is deterministic and RESOURCE-scoped
    // — every later ladder candidate would hit the exact same refusal, so
    // failing over on it is pure waste (the incident burned both attempts in
    // ~4s). Hold behind the live dispatch instead, bounded by
    // PA_CONCURRENT_HOLD_MAX_MS. On expiry, return the refusal from THIS
    // worker directly: no hop, no exhaustion page (a busy resource is not a
    // fleet outage — the caller's own failure surface covers visibility).
    // noFallback keeps the deterministic immediate refusal.
    if (!result.success && result.error === WORKER_ALREADY_ACTIVE_ERROR && !options.noFallback) {
      result = await holdBehindLiveDispatch({
        worker,
        prompt,
        attemptOpts: {
          ...options,
          extraArgs: workerExtraArgs,
          env: workerSecrets,
          agentName: worker.name,
          bgTasksConfig: options.bgTasksConfig ?? config.bg_tasks,
          suppressExitAlert: nextHopExists ? true : options.suppressExitAlert,
        },
        current: result,
        resource: options.resource || worker.name,
        cancelled,
        abandoned: workAbandoned,
        ctx,
      });
      if (!result.success && result.error === WORKER_ALREADY_ACTIVE_ERROR) {
        // Post-hold still-refused (WL-3, 2026-11-11): the hold budget expired
        // with another dispatch still holding the resource. Stamp it so the
        // lane executor PARKS the task on the revival ladder instead of
        // closing it failed — a busy resource is contention, never a worker
        // fault (mirror of the model-cap stamp below; noFallback dispatches
        // never reach this block).
        return { result: { ...result, workerHoldExpired: true }, worker: worker.name };
      }
    }
    // Host-spawn hold (see isHostSpawnFailureResult above): a host-scoped
    // spawn failure is the OS refusing to start ANY child shell, not this
    // worker's fault — hold on the same worker (bounded, cancellable, skipped
    // under noFallback) instead of burning every ladder candidate on it. On
    // expiry, fall through to the normal ladder path below.
    if (!result.success && isHostSpawnFailureResult(result) && !options.noFallback) {
      result = await holdThroughHostSpawnFailure({
        worker,
        prompt,
        attemptOpts: {
          ...options,
          extraArgs: workerExtraArgs,
          env: workerSecrets,
          agentName: worker.name,
          bgTasksConfig: options.bgTasksConfig ?? config.bg_tasks,
          suppressExitAlert: nextHopExists ? true : options.suppressExitAlert,
        },
        current: result,
        resource: options.resource || worker.name,
        cancelled,
        abandoned: workAbandoned,
        ctx,
      });
    }
    // Model-cap busy hold (see holdBehindModelCapRefusal above): a cap refusal
    // is unavailability of the tag's slot, not this worker's fault — hold on
    // the same worker (bounded, cancellable, skipped under noFallback and
    // never for evaluators, which skip the slot) instead of burning a hop per
    // refusal. Unlike the DDS-C hold, expiry falls through to the normal
    // ladder (a different-tag candidate can win), but the refusal comes back
    // stamped `modelCapHoldExpired` so the lane executor PARKS the task on the
    // revival ladder instead of closing it failed over possibly-finished work
    // (the 2026-11-04 incident).
    if (!result.success && isModelCapBusyResult(result) && !options.noFallback) {
      result = await holdBehindModelCapRefusal({
        worker,
        prompt,
        attemptOpts: {
          ...options,
          extraArgs: workerExtraArgs,
          env: workerSecrets,
          agentName: worker.name,
          bgTasksConfig: options.bgTasksConfig ?? config.bg_tasks,
          suppressExitAlert: nextHopExists ? true : options.suppressExitAlert,
        },
        current: result,
        resource: options.resource || worker.name,
        cancelled,
        abandoned: workAbandoned,
        ctx,
      });
      if (!result.success && isModelCapBusyResult(result)) {
        result = { ...result, modelCapHoldExpired: true };
      }
    }
    finalResult = result;
    finalWorkerName = worker.name;

    // WP-1-park: parked-behind-tracked-run logic (after concurrent-dispatch hold).
    // WP1 (2026-11-24): an abandoned dispatch must never take the park arm — it
    // would return `parkedBehindTrackedRun` before the post-exit abandonment
    // poll, and the lane executor would record a bogus retry for a row whose
    // every served task is already terminal. The poll here also refreshes the
    // executor's own abandonment cache before its post-run gate reads it.
    if (!result.success && options.voiceTaskIds?.length && !cancelled() && !(await workAbandoned())) {
      try {
        const { readLiveAsyncWork } = await import('./lib/observations.js');
        const liveRows = await readLiveAsyncWork();
        const matchingRow = liveRows.find(
          r => r.live === true && r.taskId && options.voiceTaskIds!.includes(r.taskId) &&
               ['started', 'running', 'blocked'].includes(r.state)
        );
        if (matchingRow) {
          logger.info('workers', `${matchingRow.taskId}'s tracked background run is live — parking this dispatch behind it; the registry wake owns the next step`, ctx);
          result = { ...result, parkedBehindTrackedRun: true };
          return { result, worker: worker.name };
        }
      } catch (err) {
        logger.warn('workers', `park consult threw — fail-open: ${(err as Error).message}`, ctx);
      }
    }

    if (result.success) {
      // Silent no-op failover (2026-08-21): a dispatch that MUST deliver
      // (requireNonEmptyOutput — run.ts sets it for operator_output skills)
      // treats exit-0-with-empty-output as a failure of THIS worker and moves
      // on, instead of returning a "success" that run.ts can only reclassify
      // after the cascade has already ended. The NO_OUTPUT sentinel is
      // non-empty and passes.
      if (options.requireNonEmptyOutput && (!result.output || !result.output.trim())) {
        logger.warn('workers', `silent no-op: ${worker.name} exited 0 with empty output — failing over`, ctx);
        if (options.onWorkerSwitch) {
          let nextWorker: WorkerConfig | undefined;
          for (let j = i + 1; j < workers.length; j++) {
            const w = workers[j];
            if (!(await isWorkerCoolingDown(w.name)) && (await checkWorker(w, allSecrets)) && (options.checkAvailable ? await options.checkAvailable(w) : true)) {
              nextWorker = w;
              break;
            }
          }
          const payload: FailoverNotifyPayload = {
            from: worker.name,
            to: nextWorker?.name ?? null,
            kind: 'failure',
            reasonText: 'exit:0 — empty output (silent no-op)',
          };
          await options.onWorkerSwitch(payload);
          switchEvents.push({ from: worker.name, to: nextWorker?.name ?? 'none', reason: payload.reasonText });
        }
        continue;
      }
      return { result, worker: worker.name };
    }

    // Cancelled while this worker was running: the non-zero exit IS the kill.
    // Return before classification so a killed run can neither record a bogus
    // rate-limit cooldown nor emit a failover card.
    if (cancelled()) {
      logger.info('workers', `abort: ${worker.name} exited ${result.exitCode} after caller cancellation — not failing over`, ctx);
      return { result, worker: worker.name };
    }
    // Same stop, different source (WP1): the served voice tasks went terminal
    // while this worker ran (no lane-level signal). Return before the
    // classification/switch-card block so the cancelled row neither pages a
    // hop nor benches a worker. Residual window: a kill landing DURING a
    // classification await can still write a cooldown or switch card before
    // the loop-top abort — the same window the caller-cancellation poll above
    // has always had (WP1 verify, 2026-11-24).
    if (await workAbandoned()) {
      logger.info('workers', `abort: ${worker.name} exited ${result.exitCode} after the work was abandoned — not failing over`, ctx);
      return { result, worker: worker.name };
    }

    // claude/zclaude: bypass text-pattern gate entirely.
    // Session JSONL (exact 429 api_error events) is the only authoritative mechanism.
    // null → no rate-limit evidence → treat as regular failure.
    if (worker.name === 'claude' || worker.name === 'zclaude') {
      const cls = await classifyRateLimit(
        worker.name,
        result.output,
        result.error ?? '',
        result.sessionId,
        worker.state_dir,
        worker.state_pattern,
      );

      if (cls === null) {
        // No session evidence of a rate limit — this is a regular execution failure.
        logger.warn('workers', `failure: ${worker.name} (exit:${result.exitCode}) — no rate-limit evidence`, ctx);
        if (options.onWorkerSwitch) {
          let nextWorker: WorkerConfig | undefined;
          for (let j = i + 1; j < workers.length; j++) {
            const w = workers[j];
            if (!(await isWorkerCoolingDown(w.name)) && (await checkWorker(w, allSecrets)) && (options.checkAvailable ? await options.checkAvailable(w) : true)) {
              nextWorker = w;
              break;
            }
          }
          const payload: FailoverNotifyPayload = {
            from: worker.name,
            to: nextWorker?.name ?? null,
            kind: 'failure',
            reasonText: `exit:${result.exitCode} — ${result.error ?? 'unknown'}`,
          };
          await options.onWorkerSwitch(payload);
          switchEvents.push({ from: worker.name, to: nextWorker?.name ?? 'none', reason: payload.reasonText });
        }
        if (options.noFallback) {
          return { result, worker: worker.name };
        }
        continue;
      }

      if (cls.minutes === 0) {
        logger.info('workers', `skip: ${worker.name} transient retry in progress`, ctx);
        const { appendUnparseableRateLimit } = await import('./rate-limit-unparseable-log.js');
        await appendUnparseableRateLimit({ timestamp: new Date().toISOString(), worker: worker.name, raw: cls.raw ?? result.error ?? '', session_id: result.sessionId, classification: cls.classification, reason: 'minutes-zero' });
        continue;
      }

      logger.warn('workers', `rate limited: ${worker.name} — session confirms 429 (${cls.source})`, ctx);
      const reason = `[${cls.classification}] ${cls.source} — ${cls.raw ?? ''}`;
      await recordRateLimit(worker.name, cls.minutes, reason, cls.classification, result.modelCapTag, { modelOnly: cls.modelOnly === true });

      if (options.onWorkerSwitch) {
        let nextWorker: WorkerConfig | undefined;
        for (let j = i + 1; j < workers.length; j++) {
          const w = workers[j];
          if (!(await isWorkerCoolingDown(w.name)) && (await checkWorker(w, allSecrets)) && (options.checkAvailable ? await options.checkAvailable(w) : true)) {
            nextWorker = w;
            break;
          }
        }
        const payload: FailoverNotifyPayload = {
          from: worker.name,
          to: nextWorker?.name ?? null,
          kind: 'rate-limit',
          reasonText: cls.raw ?? cls.source,
          minutes: cls.minutes,
          classification: cls.classification,
          source: cls.source,
          resetsAtIST: cls.resetsAtIST,
          raw: cls.raw,
        };
        await options.onWorkerSwitch(payload);
        switchEvents.push({ from: worker.name, to: nextWorker?.name ?? 'none', reason: `rate-limit: ${cls.raw ?? cls.source}` });
      }
      continue;
    }

    // All other workers: use text-pattern gate (isRateLimited) first, then classify.
    // Auth-failure auto-bench (2026-10-16, infra-sweep finding 1) runs FIRST: an
    // auth-class refusal is terminal, not self-healing, so it benches the worker
    // exactly like the quota bench — recordRateLimit into rate-limit-state.json,
    // same cooling-skip demotion, self-expiring — instead of re-burning a retry
    // on every dispatch (codex's auth died ~2026-10-10 and hourly dispatches
    // kept failing over to it for days). Benching needs BOTH the auth-pattern
    // gate hit AND the classifier's 'auth-error' confirmation; a pattern hit
    // without confirmation falls through to the ordinary paths below untouched.
    const auth = isAuthRefusal(worker, result);
    if (auth.hit) {
      const cls = await classifyRateLimit(
        worker.name,
        result.output,
        result.error ?? '',
        result.sessionId,
        worker.state_dir,
        worker.state_pattern,
      );
      if (cls !== null && cls.classification === 'auth-error' && cls.minutes > 0) {
        logger.warn('workers', `auth bench${cls.modelOnly ? ' (model only)' : ''}: ${worker.name} — pattern "${auth.pattern}" matched, classifier confirms auth-error; ${cls.modelOnly ? 'model benched' : 'benched'} ${cls.minutes}m`, ctx);
        await recordRateLimit(worker.name, cls.minutes, `[${cls.classification}] ${cls.source} — ${cls.raw ?? auth.snippet ?? ''}`, cls.classification, result.modelCapTag, { modelOnly: cls.modelOnly === true });
        if (options.onWorkerSwitch) {
          let nextWorker: WorkerConfig | undefined;
          for (let j = i + 1; j < workers.length; j++) {
            const w = workers[j];
            if (!(await isWorkerCoolingDown(w.name)) && (await checkWorker(w, allSecrets)) && (options.checkAvailable ? await options.checkAvailable(w) : true)) {
              nextWorker = w;
              break;
            }
          }
          const payload: FailoverNotifyPayload = {
            from: worker.name,
            to: nextWorker?.name ?? null,
            kind: 'rate-limit',
            reasonText: `auth refusal${cls.modelOnly ? ' (model benched)' : ''} — ${cls.raw ?? auth.snippet ?? cls.source}`,
            minutes: cls.minutes,
            classification: cls.classification,
            source: cls.source,
            raw: cls.raw,
          };
          await options.onWorkerSwitch(payload);
          switchEvents.push({ from: worker.name, to: nextWorker?.name ?? 'none', reason: `auth bench: ${cls.raw ?? cls.source}` });
        }
        continue;
      }
      logger.info('workers', `auth pattern matched on ${worker.name} but classifier did not confirm auth-error — not benching`, ctx);
    }

    const rl = isRateLimited(worker, result);
    if (rl.hit) {
      const cls = await classifyRateLimit(
        worker.name,
        result.output,
        result.error ?? '',
        result.sessionId,
        worker.state_dir,
        worker.state_pattern,
        result.modelCapTag,
      );
      logger.warn('workers', `rate limited: ${worker.name} — pattern "${rl.pattern}" matched: ${rl.snippet}`, ctx);

      if (cls === null) {
        // Pattern fired but classifier found no rate-limit structure — treat as regular failure.
        logger.warn('workers', `failure: ${worker.name} — rate-limit pattern matched but classifier returned null`, ctx);
        if (options.onWorkerSwitch) {
          let nextWorker: WorkerConfig | undefined;
          for (let j = i + 1; j < workers.length; j++) {
            const w = workers[j];
            if (!(await isWorkerCoolingDown(w.name)) && (await checkWorker(w, allSecrets)) && (options.checkAvailable ? await options.checkAvailable(w) : true)) {
              nextWorker = w;
              break;
            }
          }
          const payload: FailoverNotifyPayload = {
            from: worker.name,
            to: nextWorker?.name ?? null,
            kind: 'failure',
            reasonText: `exit:${result.exitCode} — pattern matched but not a rate limit`,
          };
          await options.onWorkerSwitch(payload);
          switchEvents.push({ from: worker.name, to: nextWorker?.name ?? 'none', reason: payload.reasonText });
        }
        if (options.noFallback) {
          return { result, worker: worker.name };
        }
        continue;
      }

      if (cls.minutes <= 0) {
        logger.info('workers', `skip: ${worker.name} transient retry in progress`, ctx);
        const { appendUnparseableRateLimit } = await import('./rate-limit-unparseable-log.js');
        await appendUnparseableRateLimit({ timestamp: new Date().toISOString(), worker: worker.name, raw: cls.raw ?? result.error ?? '', session_id: result.sessionId, classification: cls.classification, reason: 'minutes-zero' });
        continue;
      }

      // Devin paid-quota scope (operator correction 2026-12-08): a positive
      // paid-model refusal is still a real bench — never the retired WP-S
      // no-bench exemption — but `recordRateLimit` scopes it to the shared
      // paid-model pool plus the claimed model. Free rows remain dispatchable;
      // free/default/unknown refusals keep the worker-wide bench.

      const reason = `[${cls.classification}] ${cls.source} — ${cls.raw ?? rl.snippet ?? ''}`;
      await recordRateLimit(worker.name, cls.minutes, reason, cls.classification, result.modelCapTag, { modelOnly: cls.modelOnly === true });

      if (options.onWorkerSwitch) {
        let nextWorker: WorkerConfig | undefined;
        for (let j = i + 1; j < workers.length; j++) {
          const w = workers[j];
          if (!(await isWorkerCoolingDown(w.name)) && (await checkWorker(w, allSecrets)) && (options.checkAvailable ? await options.checkAvailable(w) : true)) {
            nextWorker = w;
            break;
          }
        }
        const payload: FailoverNotifyPayload = {
          from: worker.name,
          to: nextWorker?.name ?? null,
          kind: 'rate-limit',
          reasonText: cls.raw ?? rl.snippet ?? cls.source,
          minutes: cls.minutes,
          classification: cls.classification,
          source: cls.source,
          resetsAtIST: cls.resetsAtIST,
          raw: cls.raw,
        };
        await options.onWorkerSwitch(payload);
        switchEvents.push({ from: worker.name, to: nextWorker?.name ?? 'none', reason: `rate-limit: ${cls.raw ?? rl.snippet ?? cls.source}` });
      }
      continue;
    }

    // Plain execution failure (not rate-limit, not unavailable)
    logger.warn('workers', `failure: ${worker.name} (exit:${result.exitCode})`, ctx);
    if (options.onWorkerSwitch) {
      const nextWorker = await nextProbeableWorker(i);
      const payload: FailoverNotifyPayload = {
        from: worker.name,
        to: nextWorker?.name ?? null,
        kind: 'failure',
        reasonText: `exit:${result.exitCode} — ${result.error ?? 'unknown'}`,
      };
      await options.onWorkerSwitch(payload);
      switchEvents.push({ from: worker.name, to: nextWorker?.name ?? 'none', reason: payload.reasonText });
    }
    if (options.noFallback) {
      return { result, worker: worker.name };
    }
    // P2-1: Backoff before next attempt to avoid rapid-fire failures across workers
    // Skip if this is the last worker (no next attempt) to avoid pointless delay
    if (i < workers.length - 1) {
      await new Promise(r => setTimeout(r, 2000));
    }
    continue;
  }

  // Loop exhausted — all workers tried or skipped.
  // Branch on exhaustion vs rate-limit-wall vs no-dispatchable-candidate.
  const resourceKey = options.resource ?? 'unknown';
  const familyKey = resourceFamilyKey(resourceKey);

  // Fleet-wall alerts (P2-2, reworked 2026-09-21 for the recurring
  // NO_WORKERS_AVAILABLE outages): re-evaluate the same per-candidate gate the
  // loop ran to learn WHY nothing was attempted. manual_only workers are never
  // auto-dispatchable, so they must NOT count toward "still available" — the
  // old `allCooling` test counted them, which kept an all-cooling fleet silent
  // whenever a manual-only worker was not itself cooling. Dedup keys
  // are family-level (substrate rule: no topic/task ids in keys).
  // Banned workers are excluded for the same reason: a banned pool is a
  // deliberate operator state, not a fleet outage — counting one as eligible
  // fired the "NOT a rate-limit wall, check worker CLI installs" page for a
  // ban the operator wrote.
  const skippedCooling: string[] = [];
  let eligibleCandidates = 0;
  for (const w of workers) {
    if (constraint.banned.has(w.name)) continue;
    const eligibility = await autoDispatchEligibility(w, {
      preferredWorker: options.preferredWorker,
      workerPin: config.worker_pin,
      excludeWorkers: options.excludeWorkers,
    });
    if (eligibility.eligible) {
      eligibleCandidates += 1;
    } else if (eligibility.reason === 'cooling') {
      skippedCooling.push(w.name);
    }
  }
  const coolingState = await getCooldownStatus();
  const coolingDetail = skippedCooling
    .map((name) => `${name} (until ${coolingState[name]?.cooldown_until ?? '?'})`);

  // All-cooling wall: every auto-dispatchable candidate is cooling — page once
  // per dedup window even when noFallback is set (the operator should see why
  // no workers are available).
  if (skippedCooling.length > 0 && eligibleCandidates === 0) {
    const body =
      `Every auto-dispatchable worker for ${resourceKey} is in cooldown.\n` +
      `Cooling: ${coolingDetail.join(', ')}\n` +
      `Dispatches will keep failing until a cooldown expires or an account is recharged.`;
    notify(
      `All workers rate-limited (cooldown wall)`,
      body.slice(0, 3500),
      { dedupKey: `all-workers-rate-limited`, severity: 'warn' },
    ).catch(() => {});
    finalResult.alreadyAlertedPaSupport = true;
  } else if (!anyAttempted && eligibleCandidates > 0) {
    // Zero attempts with eligible candidates: every remaining worker passed
    // the eligibility gate but failed checkWorker()/checkAvailable — an
    // unavailabile-fleet outage (dead shims, PATH breakage) that used to be
    // completely silent. One deduplicated warn, distinct family from the
    // cooldown wall.
    const body =
      `No worker for ${resourceKey} could be dispatched: every eligible candidate failed its availability check.\n` +
      `Candidates checked: ${workers.filter((w) => !options.excludeWorkers?.has(w.name) && !constraint.banned.has(w.name)).map((w) => w.name).join(', ')}\n` +
      `This is NOT a rate-limit wall — check worker CLI installs and check: commands.`;
    notify(
      `No dispatchable workers (availability check failed)`,
      body.slice(0, 3500),
      { dedupKey: `no-workers-dispatchable`, severity: 'warn' },
    ).catch(() => {});
    finalResult.alreadyAlertedPaSupport = true;
  }

  if (!options.noFallback) {
    if (anyAttempted) {
      // Exhaustion: ≥1 worker attempted, none succeeded
      const body =
        `Skill/resource ${resourceKey} exhausted all fallback workers.\n` +
        `Attempted: ${attemptedWorkers.join(', ')}\n` +
        `Last error: ${finalResult.error ?? '<no message>'}\n` +
        `Last worker: ${finalWorkerName}\n` +
        `Failover log:\n` +
        switchEvents.map(e => `  ${e.from} → ${e.to}: ${e.reason}`).join('\n');
      notify(
        `Skill exhausted: ${resourceKey}`,
        body.slice(0, 3500),
        { dedupKey: `skill-exhausted-${familyKey}`, severity: 'error' },
      ).catch(() => {});
      finalResult.alreadyAlertedPaSupport = true;
    } else if (skippedCooling.length === 0 && eligibleCandidates === 0) {
      // Zero attempts, nothing cooling, no eligible candidate — pool fully
      // excluded or empty. The caller excluded these workers deliberately
      // (its own failure alert covers the story), so this stays a log line.
      logger.warn('workers', `no candidates for ${resourceKey} — pool fully excluded or empty`, ctx);
    }
  }

  return { result: finalResult, worker: finalWorkerName };
}
