// Operational switch kept on purpose (operator 2026-12-01): PA_MODEL_CONCURRENCY. Only rollout safety switches are retired.
/**
 * Worker rate-limit classification + write-side behavior (recordRateLimit,
 * recordWorkerFault, alerts). State I/O lives in lib/availability-store.ts
 * (single owner). This module keeps the classifiers + write-side behavior;
 * its reader exports are the compat surface (worker-availability.ts is the
 * seam as of WP-B).
 */
import { log } from './lib/log.js';
import { noteQuotaBurst } from './lib/dynamic-slots.js';
import { noteRateLimitClassification } from './lib/quota-contract-drift-hook.js';
import { modelTag, noteModelRateLimit } from './lib/model-concurrency.js';
import type { WorkerConfig } from './types.js';
import {
  benchModelFromCapTag,
  paidModelCooldownKey,
  loadFaultStreaks,
  loadState,
  modelCooldownKey,
  saveFaultStreaks,
  saveState,
  withRateLimitStoreLock,
} from './lib/availability-store.js';
import type {
  RateLimitClassification,
  RateLimitState,
  WorkerCooldown,
  WorkerLastOutcome,
} from './lib/availability-store.js';
// Compat delegations (availability-unification WP-B): the reader exports below
// are thin wrappers over the availability SEAM — never a second implementation.
import {
  availabilityHealthSnapshot,
  consecutiveFailuresFor,
  retireNegative,
  workerVerdict,
} from './lib/worker-availability.js';

export type {
  ActiveBenches,
  FaultStreakState,
  RateLimitClassification,
  RateLimitState,
  WorkerCooldown,
  WorkerFaultStreak,
  WorkerLastOutcome,
} from './lib/availability-store.js';
export {
  benchModelFromCapTag,
  clearRateLimitCache,
  modelCooldownKey,
  paidModelCooldownKey,
  peekActiveBenches,
} from './lib/availability-store.js';

// Moved to lib/availability-store.ts (WP-A): the name is internal to this
// module's callers, so the alias keeps every internal call site unchanged.
const withRateLimitLock = withRateLimitStoreLock;

export type RateLimitSource =
  | 'claude-session'
  | 'claude-text'
  // The CLI's pre-request subscription rejection in stream-json stdout
  // (rate_limit_event, status "rejected") — no session-JSONL evidence exists
  // for it (2026-12-06 Mac incident).
  | 'claude-rate-limit-event'
  | 'zhipu-text'
  | 'gemini-stderr'
  // agy's own CLI-level text ("Individual quota reached...") — a terminal
  // subscription fault, distinct from the JSON API 429 blobs 'gemini-stderr'
  // covers (some of which, e.g. Rule 4's server-granted retryDelay, ARE
  // self-healing and must not trigger the terminal-fault alert below).
  | 'gemini-cli-text'
  | 'codex-telemetry'
  | 'codex-stderr'
  // Devin CLI / Codeium cloud quota and rate-limit text on stderr/stdout.
  | 'devin-text'
  // opencode's own stderr (via --print-logs): free-tier and rate-limit text.
  | 'opencode-text'
  // The rate-limit-interpreter maintenance job's TypeSafe verdict on an
  // unparseable-ledger entry (WP-B1, 2026-09-21).
  | 'llm-interpret'
  | 'generic-retry'
  | 'default';

export interface RateLimitParseResult {
  minutes: number;
  classification: RateLimitClassification;
  source: RateLimitSource;
  resetsAtIST?: string;
  raw?: string;
  /** Set by classifyRateLimit (the ONE decision) when the refusal must fail
   *  over for this dispatch only: NO worker-wide cooldown, NO bench page.
   *  Today: a devin credit refusal from a catalog-PAID model (WP-S). */
  benchExempt?: boolean;
  /** Bench only the claimed model (`<cli>::<model>`), never the helper-wide key. Today: an opencode provider billing/permission refusal (2026-12-08). */
  modelOnly?: boolean;
}

export const DEFAULT_COOLDOWN_MINUTES = 2;

/**
 * Cooldown for a BURST-shaped rate limit (operator ruling 2026-09-13,
 * superseding the same-day 30m quota-window cap it replaced). Two classes of
 * 429, two correct responses:
 * - The message CLEARLY states an end time ("resets 6pm", "until <datetime>",
 *   "rate limited till X"): TRUST it — the parsed duration is recorded
 *   verbatim, no cap. Waiting until the stated reset is the correct response.
 * - The limit is burst-shaped ('quota-per-minute': per-request-rate /
 *   too-many-requests limits with no parseable end): retrying shortly IS the
 *   correct response, so the event records this short cooldown instead of its
 *   nominal minutes, and the slot governor sheds capacity (noteQuotaBurst) —
 *   the concurrency causing the burst is reduced there, not by parking the
 *   worker.
 */
export const BURST_RETRY_COOLDOWN_S = 90;

/**
 * Worker name → rate-limit family classification table (AI-280, 2026-10-10).
 * The per-worker literals that used to guard parseRateLimitDuration's claude
 * arm and classifyRateLimit's four classifier arms live here instead, so a
 * renamed worker is ONE table line, never a code edit across two functions.
 * The defaults are exactly today's names — behavior is byte-identical until a
 * deployment adds a line. A name absent from every entry falls through to the
 * unknown-worker default cooldown, exactly as the old literal ladder did.
 */
export type WorkerRateLimitFamily = 'claude' | 'gemini' | 'codex' | 'devin' | 'opencode';

export interface WorkerRateLimitFamilyEntry {
  names: string[];
  family: WorkerRateLimitFamily;
}

export const WORKER_RATE_LIMIT_FAMILIES: WorkerRateLimitFamilyEntry[] = [
  { names: ['claude', 'zclaude'], family: 'claude' },
  { names: ['agy'], family: 'gemini' },
  { names: ['codex'], family: 'codex' },
  { names: ['devin'], family: 'devin' },
  { names: ['opencode'], family: 'opencode' },
];

/** The worker's family, or null when no table entry claims the name. */
export function workerRateLimitFamily(worker: string | undefined): WorkerRateLimitFamily | null {
  if (!worker) return null;
  for (const entry of WORKER_RATE_LIMIT_FAMILIES) {
    if (entry.names.includes(worker)) return entry.family;
  }
  return null;
}

export function parseRateLimitDuration(output: string, worker?: string): number {
  const now = new Date();

  if (workerRateLimitFamily(worker) === 'claude') {
    const resetMatch = output.match(/resets\s+(\d+):(\d+)(am|pm)/i);
    if (resetMatch) {
      const [_, hStr, mStr, ampm] = resetMatch;
      let targetH = parseInt(hStr, 10);
      const targetM = parseInt(mStr, 10);

      if (ampm.toLowerCase() === 'pm' && targetH < 12) targetH += 12;
      if (ampm.toLowerCase() === 'am' && targetH === 12) targetH = 0;

      const target = new Date(now);
      target.setHours(targetH, targetM, 0, 0);

      if (target <= now) {
        target.setDate(target.getDate() + 1);
      }

      const diffMs = target.getTime() - now.getTime();
      return Math.ceil(diffMs / (60 * 1000));
    }
  }

  const hourMatch = output.match(/for\s+(\d+)\s+hour/i);
  if (hourMatch) return parseInt(hourMatch[1], 10) * 60;

  const minMatch = output.match(/retry.{0,20}after\s+(\d+)\s+min/i);
  if (minMatch) return parseInt(minMatch[1], 10);

  return DEFAULT_COOLDOWN_MINUTES;
}

/**
 * A dead priority-1 worker is exactly the class of thing the user must be told
 * about — failover keeps the fleet working, which is precisely why nobody
 * noticed zclaude was dead for eight days. Alerts once per cooldown window via a
 * stable dedupKey (so a genuinely dead account nags at the cooldown cadence, not
 * on every dispatch) and never throws: notification failure must not change
 * dispatch behaviour.
 */
export async function alertAccountExhausted(worker: string, result: RateLimitParseResult): Promise<void> {
  log('warn', 'rate-limits', `terminal account fault: ${worker} benched`, {
    worker,
    classification: result.classification,
    minutes: result.minutes,
    source: result.source,
    raw: result.raw?.slice(0, 300),
  });
  // Provider-aware action line (2026-09-21): the body used to name Zhipu
  // verbatim for EVERY worker, which would have told the operator to recharge
  // z.ai when devin's weekly quota or agy's subscription died.
  const actionByWorker: Record<string, string> = {
    zclaude: 'Recharge the Zhipu (z.ai) account.',
    claude: 'Check the Claude plan/usage page and renew or wait for the reset.',
    agy: 'Check the Antigravity account: if the message names quota, renew or wait for the reset; if it names Authentication required / oauth-callback, re-auth in your own terminal (`pa auth relogin --provider agy` (phone) or interactive `agy` on the PC).',
    devin: 'Check the Devin (Codeium) account usage page — the weekly quota resets on its own schedule.',
    codex: 'Check the Codex plan/usage page and renew or wait for the reset.',
  };
  const action = actionByWorker[worker] ?? 'Check the provider account/billing page and renew or wait for the reset.';
  try {
    const { notifyUser } = await import('./lib/notify.js');
    await notifyUser(
      `Worker ${worker} benched — account quota/balance exhausted`,
      [
        `${worker} is returning a terminal account fault (${result.classification}${result.source ? `, source ${result.source}` : ''}). This is NOT a self-healing rate limit.`,
        '',
        `Action required: ${action} Until then ${worker} is benched for ${result.minutes} minutes and every dispatch fails over to the next worker.`,
        '',
        `Raw: ${(result.raw ?? '').slice(0, 300)}`,
      ].join('\n'),
      {
        dedupKey: `worker-account-exhausted:${worker}`,
        dedupWindowMs: result.minutes * 60 * 1000,
        severity: 'error',
        runbook: 'runbooks/machine-hang.md',
      },
    );
  } catch (err: any) {
    log('warn', 'rate-limits', 'account-exhausted alert failed', { worker, error: err?.message });
  }
}

/**
 * Auth-failure bench alert (2026-10-16, infra-sweep finding 1): mirror of
 * alertAccountExhausted for the auth class. The account needs re-auth, and the
 * repair path is self-service: a signed-in relogin (`pa auth relogin`) clears
 * the bench itself via clearWorkerCooldown(onlyClassification 'auth-error').
 * Fired from the classifier arm (once per bench window via dedupKey), never
 * from the dispatch loop.
 */
export async function alertWorkerAuthBench(worker: string, result: RateLimitParseResult): Promise<void> {
  log('warn', 'rate-limits', `auth refusal: ${worker} benched`, {
    worker,
    classification: result.classification,
    minutes: result.minutes,
    source: result.source,
    raw: result.raw?.slice(0, 300),
  });
  const actionByWorker: Record<string, string> = {
    codex: 'Run `pa auth relogin --provider codex` (phone-completable) or `codex login --device-auth` in a terminal; a signed-in run clears this bench automatically.',
  };
  const action = actionByWorker[worker]
    ?? `Re-authenticate ${worker} in your terminal; a signed-in run clears this bench automatically.`;
  try {
    const { notifyUser } = await import('./lib/notify.js');
    await notifyUser(
      `Worker ${worker} benched — authentication failure`,
      [
        `${worker} is refusing authentication (${result.classification}${result.source ? `, source ${result.source}` : ''}). This is NOT a self-healing rate limit.`,
        '',
        `Action required: ${action} Until then ${worker} is benched for ${result.minutes} minutes and every dispatch fails over to the next worker.`,
        '',
        `Raw: ${(result.raw ?? '').slice(0, 300)}`,
      ].join('\n'),
      {
        dedupKey: `worker-auth-bench:${worker}`,
        dedupWindowMs: result.minutes * 60 * 1000,
        severity: 'error',
        runbook: 'runbooks/machine-hang.md',
      },
    );
  } catch (err: any) {
    log('warn', 'rate-limits', 'auth-bench alert failed', { worker, error: err?.message });
  }
}

/**
 * Worker-aware rate-limit classifier. Dispatches to per-worker sub-classifiers
 * that live in rate-limits-{google,codex,claude}.ts (rate-limits-google.ts is the file
 * rate-limits-gemini.ts; name kept for git-history continuity — it classifies the
 * Google-API error family agy emits).
 *
 * Returns null when there is no evidence of a rate limit — the caller should
 * treat the failure as a regular (non-rate-limit) error and stop, not failover.
 *
 * Returns { minutes: 0 } when a rate limit is confirmed but the worker is still
 * within its internal retry budget — caller should skip to the next worker.
 *
 * Returns { minutes > 0 } for a confirmed, exhausted rate limit — caller should
 * record the cooldown and failover. 'account-exhausted' is the terminal variant:
 * same shape, long cooldown, and the user has already been alerted here.
 */
export async function classifyRateLimit(
  worker: string,
  stdout: string,
  stderr: string,
  sessionId?: string,
  stateDir?: string,
  statePattern?: string,
  modelCapTag?: string,
): Promise<RateLimitParseResult | null> {
  const result = await classifyRateLimitInner(worker, stdout, stderr, sessionId, stateDir, statePattern, modelCapTag);
  // AI-413 quota contract-drift baseline: every REAL classification refreshes
  // the worker's catalog entry, so the D11 detector can tell "never classified"
  // from "classified until the provider's contract drifted". Best-effort, never
  // throws; misses are already ledgered by the appendUnparseableRateLimit arms
  // inside the classifier bodies and are the drift evidence D11 reads.
  await noteRateLimitClassification(worker, result);
  return result;
}

async function classifyRateLimitInner(
  worker: string,
  stdout: string,
  stderr: string,
  sessionId?: string,
  stateDir?: string,
  statePattern?: string,
  modelCapTag?: string,
): Promise<RateLimitParseResult | null> {
  if (workerRateLimitFamily(worker) === 'claude') {
    // Session JSONL is the authoritative mechanism: exact 429 api_error events written by the CLI.
    // No text heuristics. Returns null when no session evidence (= not a rate limit).
    // (Dynamic import kept: rate-limits-claude.ts statically imports this
    // module's constants, so a static edge back would close a require cycle.)
    const { readClaudeSessionErrors, classifyClaudeErrors, classifyZhipuAccountExhausted, isProxyBannerNoise, hasTimeHint } = await import('./rate-limits-claude.js');

    // Terminal billing faults are checked on the RAW output first, ahead of the
    // session-JSONL path. The 2026-07 zclaude incident produced no session
    // evidence at all — the 1113 error landed in stdout only, so the session
    // classifier returned null, the failure was logged as 'no-session-evidence'
    // and NO cooldown was ever written. Text heuristics stay banned for ordinary
    // rate limits; this narrow, unambiguous signature is the sole exception,
    // because the cost of missing it is an unbounded per-dispatch retry loop.
    const terminal = classifyZhipuAccountExhausted(`${stdout}\n${stderr}`);
    if (terminal) {
      await alertAccountExhausted(worker, terminal);
      return terminal;
    }

    // Pre-request subscription rejection (rate_limit_event, stdout): no
    // session-JSONL evidence exists for it — check BEFORE the session path.
    const { classifyClaudeRateLimitEvent } = await import('./rate-limits-claude.js');
    const rlEvent = classifyClaudeRateLimitEvent(stdout);
    if (rlEvent) {
      await alertAccountExhausted(worker, rlEvent);
      return rlEvent;
    }

    const errors = stateDir && statePattern
      ? await readClaudeSessionErrors(sessionId, stateDir, statePattern)
      : [];
    const result = classifyClaudeErrors(errors, worker);
    if (result?.classification === 'account-exhausted') {
      await alertAccountExhausted(worker, result);
      return result;
    }
    if (result === null && isProxyBannerNoise(`${stdout}\n${stderr}`)) {
      // Proxy-banner noise rode along in the worker stream — not rate-limit
      // evidence, and not digest material either (2026-09-13).
      return null;
    }
    if (result === null && /429|rate limit|quota/i.test(stdout + stderr)) {
      const { appendUnparseableRateLimit } = await import('./rate-limit-unparseable-log.js');
      const combined = (stdout + stderr).slice(0, 100);
      await appendUnparseableRateLimit({ timestamp: new Date().toISOString(), worker, raw: combined, session_id: sessionId, reason: 'no-session-evidence' });
    }
    if (result && result.minutes > 0 && result.classification === 'unknown' && result.source === 'claude-session') {
      // Absence-ladder loud-failure row (2026-09-13): the probe cooldown is
      // recorded, but the miss must also reach the hourly retrospective
      // digest — time-hinted raws feed the parser self-heal, timeless raws
      // are plain unknown-pattern misses. Transient (minutes 0) no-ops,
      // stated-time and burst classifications never land here.
      const { appendUnparseableRateLimit } = await import('./rate-limit-unparseable-log.js');
      await appendUnparseableRateLimit({
        timestamp: new Date().toISOString(),
        worker,
        raw: (result.raw ?? '').slice(0, 100),
        session_id: sessionId,
        classification: result.classification,
        reason: hasTimeHint(result.raw ?? '') ? 'time-hint-unparsed' : 'unknown-pattern',
      });
    }
    return result;
  }

  if (workerRateLimitFamily(worker) === 'gemini') {
    // Google API 429 / RESOURCE_EXHAUSTED in stderr, or agy's own CLI-level
    // terminal quota-exhaustion text (source 'gemini-cli-text' — see
    // rate-limits-gemini.ts). Returns null for non-rate-limit stderr.
    const { classifyGeminiError } = await import('./rate-limits-gemini.js');
    const result = classifyGeminiError(stderr) ?? null;
    if (result?.source === 'gemini-cli-text') {
      // Terminal, subscription-level fault — same alert path as zclaude's
      // Zhipu 1113 balance fault above. Covers BOTH quota-exhausted AND
      // auth-error (agy Antigravity Google OAuth expiry, 2026-09-27 — its
      // source is also gemini-cli-text, so it lands here; deliberately no
      // second call below: one alert + one return). Unlike the JSON API 429
      // shapes 'gemini-stderr' covers, this does not self-heal on a schedule
      // the server already told us, so the operator needs to be told.
      await alertAccountExhausted(worker, result);
      return result;
    }
    if (result === null && /rate limit|quota/i.test(stderr)) {
      const { appendUnparseableRateLimit } = await import('./rate-limit-unparseable-log.js');
      await appendUnparseableRateLimit({ timestamp: new Date().toISOString(), worker, raw: stderr.slice(0, 100), session_id: sessionId, reason: 'no-session-evidence' });
    }
    return result;
  }

  if (workerRateLimitFamily(worker) === 'codex') {
    // Exact usage-limit message captured from NDJSON error events into result.error.
    // Returns null for unrecognized errors.
    const { classifyCodexError } = await import('./rate-limits-codex.js');
    const result = classifyCodexError(stdout, stderr) ?? null;
    if (result?.classification === 'auth-error') {
      // Rule A1 (2026-10-16): terminal auth refusal — same alert path shape as
      // the terminal-fault arms above; the operator needs the repair line.
      await alertWorkerAuthBench(worker, result);
      return result;
    }
    if (result === null && /rate limit|quota|usage limit/i.test(stdout + stderr)) {
      const { appendUnparseableRateLimit } = await import('./rate-limit-unparseable-log.js');
      const combined = (stdout + stderr).slice(0, 100);
      await appendUnparseableRateLimit({ timestamp: new Date().toISOString(), worker, raw: combined, session_id: sessionId, reason: 'no-session-evidence' });
    }
    return result;
  }

  if (workerRateLimitFamily(worker) === 'devin') {
    // Devin prints Codeium cloud quota/rate-limit text on stderr. Only the
    // error channel is authoritative; do not scan agent output text.
    const { classifyDevinError, isDevinPaidModelRefusal } = await import('./rate-limits-devin.js');
    const result = classifyDevinError(stderr) ?? null;
    if (result?.classification === 'account-exhausted') {
      // Devin quota scope (operator correction 2026-12-08): a positively-paid
      // exhaustion benches the shared paid-model pool, never the whole CLI —
      // Free rows still answer. This is not the retired WP-S no-bench
      // exemption: the paid pool bench keeps the router from re-picking paid
      // rows. Free/default/unknown refusals keep the worker-wide bench.
      const paid = isDevinPaidModelRefusal(modelCapTag);
      log('warn', 'rate-limits', `devin credit exhaustion (${modelCapTag ?? 'no cap tag'}, ${paid ? 'paid' : 'free/default'} model) — benching ${paid ? 'paid pool + model' : 'cli + model'}`, { worker, raw: result.raw?.slice(0, 300) });
      await alertAccountExhausted(worker, result);
      return result;
    }
    if (result === null && /rate limit|quota|credits/i.test(stderr)) {
      const { appendUnparseableRateLimit } = await import('./rate-limit-unparseable-log.js');
      await appendUnparseableRateLimit({ timestamp: new Date().toISOString(), worker, raw: stderr.slice(0, 100), session_id: sessionId, reason: 'no-session-evidence' });
    }
    return result;
  }

  if (workerRateLimitFamily(worker) === 'opencode') {
    // opencode's free-tier / rate-limit text arrives on stderr because the
    // worker runs with `--print-logs --log-level ERROR` (its stdout is the JSON
    // stream, and a free-limit error produces NO stdout at all).
    const { classifyOpencodeError } = await import('./rate-limits-opencode.js');
    const result = classifyOpencodeError(stderr);
    if (result === null && /rate limit|quota|free usage/i.test(stderr)) {
      const { appendUnparseableRateLimit } = await import('./rate-limit-unparseable-log.js');
      await appendUnparseableRateLimit({ timestamp: new Date().toISOString(), worker, raw: stderr.slice(0, 100), session_id: sessionId, reason: 'no-session-evidence' });
    }
    return result;
  }

  // Unknown/custom worker: isRateLimited already confirmed a pattern match before
  // classifyRateLimit is called for these workers. Return a default short cooldown
  // so the worker gets a brief rest and we fail over to the next one.
  return { minutes: DEFAULT_COOLDOWN_MINUTES, classification: 'unknown', source: 'default' };
}

export async function recordRateLimit(
  worker: string,
  durationMinutes: number = DEFAULT_COOLDOWN_MINUTES,
  reason: string = 'rate limit detected',
  classification?: RateLimitClassification,
  /** The governor tag the rate-limited dispatch CLAIMED (`CommandResult.modelCapTag`).
   *  Absent (the interpreter job, callers with no dispatch result) ⇒ `<worker>-default`. */
  modelCapTag?: string,
  opts: { modelOnly?: boolean } = {},
): Promise<void> {
  if (durationMinutes <= 0) {
    console.log(`[rate-limit] skip: ${worker} transient retry in progress`);
    return;
  }
  if (opts.modelOnly) {
    const modelOnlyBench = benchModelFromCapTag(worker, modelCapTag);
    if (!modelOnlyBench) {
      log('warn', 'rate-limits', `model-only bench for ${worker} had no claimed model — nothing written`, { worker, classification, modelCapTag });
      return;
    }
    await withRateLimitLock(async () => {
      const state = await loadState();
      const cooldownUntil = new Date(Date.now() + durationMinutes * 60 * 1000).toISOString();
      state[modelCooldownKey(worker, modelOnlyBench)] = {
        cooldown_until: cooldownUntil,
        last_event: new Date().toISOString(),
        reason,
        ...(classification ? { classification } : {}),
      };
      console.log(`[rate-limit] ${worker}::${modelOnlyBench} (model only) cooling down until ${cooldownUntil} (${reason})`);
      await saveState(state);
    });
    // No fault streaks, no noteQuotaBurst, no governor penalize: a model-only
    // refusal is not over-concurrency evidence (same as the auth-error skip).
    return;
  }
  let effectiveMinutes = durationMinutes;
  let burst = false;
  if (classification === 'quota-per-minute') {
    burst = true;
    effectiveMinutes = BURST_RETRY_COOLDOWN_S / 60;
    log('info', 'rate-limits', `burst 429: ${worker} records a ${BURST_RETRY_COOLDOWN_S}s retry cooldown (${durationMinutes} min parsed, overridden)`, {
      worker,
      classification,
      parsed_minutes: durationMinutes,
      burst_cooldown_s: BURST_RETRY_COOLDOWN_S,
    });
  }
  await withRateLimitLock(async () => {
    const state = await loadState();
    const cooldownUntil = new Date(Date.now() + effectiveMinutes * 60 * 1000).toISOString();
    const entry = {
      cooldown_until: cooldownUntil,
      last_event: new Date().toISOString(),
      reason,
      ...(classification ? { classification } : {}),
    };
    // Devin's paid allowance is a shared paid-model pool, not a worker-wide
    // outage: a positively-paid refusal benches that pool while Free rows
    // remain dispatchable. Free/default/unknown refusals keep the worker-wide
    // bench because there is no evidence the free path still serves.
    let paidPoolScoped = false;
    if (workerRateLimitFamily(worker) === 'devin' && classification === 'account-exhausted') {
      const { isDevinPaidModelRefusal } = await import('./rate-limits-devin.js');
      paidPoolScoped = isDevinPaidModelRefusal(modelCapTag);
    }
    if (paidPoolScoped) {
      state[paidModelCooldownKey(worker)] = entry;
    } else {
      state[worker] = entry;
    }
    // The claimed model also carries its own bench. On a paid-pool bench this
    // is redundant but forensic; on every other bench it lets the router drop
    // the refused model even where only that model is blocked. Exact-`::` keys
    // are invisible to every worker-name reader.
    const benchModel = benchModelFromCapTag(worker, modelCapTag);
    if (benchModel) state[modelCooldownKey(worker, benchModel)] = entry;
    console.log(`[rate-limit] ${worker}${paidPoolScoped ? ' paid-model pool' : ''} cooling down until ${cooldownUntil} (${reason})`);
    await saveState(state);
    // Last-outcome memory for the operator-turn skip (survives cooldown
    // eviction). A quota-exhausted classification creates/refreshes it; any
    // other classification supersedes an existing one so the LAST outcome wins.
    const streaks = await loadFaultStreaks();
    const rec = streaks[worker];
    const nowIso = new Date().toISOString();
    if (classification === 'quota-exhausted') {
      streaks[worker] = rec
        ? { ...rec, last_outcome: { kind: 'quota-exhausted', at: nowIso } }
        : { streak: 0, last_event: nowIso, last_outcome: { kind: 'quota-exhausted', at: nowIso } };
      await saveFaultStreaks(streaks);
    } else if (rec?.last_outcome && rec.last_outcome.kind !== 'other') {
      streaks[worker] = { ...rec, last_outcome: { kind: 'other', at: nowIso } };
      await saveFaultStreaks(streaks);
    }
  });
  if (burst) {
    // Fired only after the cooldown is actually recorded. A burst 429 is
    // evidence of over-concurrency, so the governor sheds capacity; a
    // stated-end-time quota event (usage-limit-session, quota-daily, …)
    // never sheds — waiting is the correct response there, not shedding.
    noteQuotaBurst();
  }

  // WP-B governor learning (2026-10-30): a recorded rate limit is evidence the
  // per-model concurrency cap should shed capacity. The drop lands on the tag
  // the dispatch CLAIMED (`modelCapTag`, stamped by executeWorker) — penalizing
  // any other tag leaves the admitted cap untouched (deep-recheck 2026-10-30:
  // model-pinned dispatches claimed `<cli>-<model>` while this hook penalized
  // `<cli>-default`). No claimed tag ⇒ `<cli>-default`. Best-effort and
  // fail-open: the governor must never wedge rate-limit recording. resetSecs
  // is parsed from the recorded cooldown duration (advisory; the drop itself is
  // event-driven per the governor state machine).
  // An auth-error bench (the auth auto-bench reuses this store) is a refusal,
  // not over-concurrency evidence — it never sheds capacity.
  try {
    if (process.env.PA_MODEL_CONCURRENCY !== '0' && classification !== 'auth-error') {
      const resetSecs = effectiveMinutes > 0 ? Math.round(effectiveMinutes * 60) : undefined;
      void noteModelRateLimit(modelCapTag ?? modelTag(worker, undefined), resetSecs).catch(() => { });
    }
  } catch {
    // governor fail-open
  }
}

/**
 * Worker-fault escalation (2026-09-21): a worker killed by the error-loop /
 * no-progress guards is stamped with a cooldown that DOUBLES per consecutive
 * kill (base × 2^(streak-1), capped at WORKER_FAULT_MAX_COOLDOWN_MINUTES) instead
 * of re-stamping the same flat cooldown. The old flat stamp re-tried the dead
 * worker every ~10 min during a multi-hour account outage — each retry died the
 * same way and ground the failover ladder for hours (two multi-hour
 * NO_WORKERS_AVAILABLE windows, 2026-09-14 / 2026-09-19).
 * The streak lives in its OWN ledger (~/.pa/worker-fault-streaks.json), not on
 * the cooldown entry: the bot's poll-tick cooldown-expiry evictor
 * (clearWorkerCooldown) deletes expired cooldown entries every drain and would
 * wipe the streak exactly when the next kill needs it. All streak I/O runs
 * inside withRateLimitLock — the streak file never needs its own lock.
 * The streak decays after WORKER_FAULT_STREAK_WINDOW_MS without a fault and
 * resets outright on a successful run (clearWorkerFaultStreak, called from
 * worker-exec's success path).
 */
export const WORKER_FAULT_STREAK_WINDOW_MS = 24 * 60 * 60 * 1000;
export const WORKER_FAULT_MAX_COOLDOWN_MINUTES = 4 * 60;
const DEFAULT_WORKER_FAULT_BASE_COOLDOWN_MINUTES = 10;

/**
 * Maximum age for a first-output-deadline outcome to trigger the operator skip.
 * Default 30 minutes (1800000 ms). Set to 0 to disable the first-output skip entirely.
 */
export function resolveFirstOutputSkipWindowMs(): number {
  const n = parseInt(process.env.PA_FIRST_OUTPUT_SKIP_MS ?? '', 10);
  return Number.isFinite(n) && n >= 0 ? n : 1_800_000;
}

/**
 * Pinned §4.8 kill string (`FIRST_OUTPUT_DEADLINE_ERROR` in worker-exec.ts) as it
 * appears inside a recorded fault reason. Duplicated rather than imported:
 * worker-exec.ts imports this module, so importing back would be a cycle. The
 * string is a contract, not a convention — change both or neither.
 */
export const FIRST_OUTPUT_DEADLINE_OUTCOME_MARKER = 'worker first-output deadline exceeded';

function workerFaultBaseCooldownMinutes(): number {
  const n = parseInt(process.env.PA_WORKER_FAULT_COOLDOWN_MS ?? '', 10);
  const ms = Number.isFinite(n) && n > 0 ? n : DEFAULT_WORKER_FAULT_BASE_COOLDOWN_MINUTES * 60_000;
  return Math.max(1, Math.round(ms / 60_000));
}

/** Escalated cooldown minutes for fault-streak N (1-based). Exported for tests. */
export function workerFaultCooldownForStreak(streak: number): number {
  const base = workerFaultBaseCooldownMinutes();
  const minutes = base * Math.pow(2, Math.max(0, streak - 1));
  return Math.min(minutes, WORKER_FAULT_MAX_COOLDOWN_MINUTES);
}

/** Live streak for one worker (0 when absent or past the streak window).
 *  Lock-wrapped delegation to the module's lock-free read — fault-streak
 *  WRITES keep serializing against this read. */
export async function getWorkerFaultStreak(worker: string): Promise<number> {
  return withRateLimitLock(async () => consecutiveFailuresFor(worker));
}

/**
 * Record a worker-fault kill (agy-error-loop / agy-no-progress and any future
 * guard of the same class) with an escalating cooldown. Returns the applied
 * cooldown minutes so the caller can log them.
 */
export async function recordWorkerFault(worker: string, reason: string): Promise<number> {
  let appliedMinutes = 0;
  await withRateLimitLock(async () => {
    const streaks = await loadFaultStreaks();
    const prior = streaks[worker];
    const lastFaultMs = prior ? new Date(prior.last_event).getTime() : NaN;
    const streakLive = Number.isFinite(lastFaultMs) && Date.now() - lastFaultMs < WORKER_FAULT_STREAK_WINDOW_MS;
    const streak = streakLive ? prior!.streak + 1 : 1;
    const state = await loadState();
    const existing = state[worker];
    // A first-output-deadline kill is an outcome of its own (the worker wrote
    // no byte, so no classifier ran). Any other fault leaves the recorded
    // outcome untouched: a generic fault is not a classification.
    const nowIso = new Date().toISOString();
    const lastOutcome: WorkerLastOutcome | undefined = reason.includes(FIRST_OUTPUT_DEADLINE_OUTCOME_MARKER)
      ? { kind: 'first-output-deadline', at: nowIso }
      : prior?.last_outcome;
    streaks[worker] = {
      streak,
      last_event: nowIso,
      last_reason: reason,
      ...(lastOutcome ? { last_outcome: lastOutcome } : {}),
      ...(prior?.last_success_at ? { last_success_at: prior.last_success_at } : {}),
    };
    await saveFaultStreaks(streaks);

    appliedMinutes = workerFaultCooldownForStreak(streak);
    // Preserve quota-exhausted/account-exhausted classification on the cooldown
    // entry too: the ledger's readers must see what benched the worker, and
    // normalize's terminal-class rule depends on it.
    const preservedClassification = (existing?.classification === 'quota-exhausted' || existing?.classification === 'account-exhausted')
      ? existing.classification
      : undefined;
    const cooldownUntil = new Date(Date.now() + appliedMinutes * 60 * 1000).toISOString();
    state[worker] = {
      cooldown_until: cooldownUntil,
      last_event: new Date().toISOString(),
      reason,
      ...(preservedClassification ? { classification: preservedClassification } : {}),
    };
    console.log(`[rate-limit] ${worker} fault cooldown until ${cooldownUntil} (streak ${streak}: ${reason})`);
    await saveState(state);
  });
  return appliedMinutes;
}

/**
 * Reset a worker's fault streak — called on every successful execution. A
 * success is proof the fault class is gone; it deliberately does NOT touch a
 * live cooldown (a worker that succeeded while still inside an unrelated quota
 * cooldown keeps that stamp — clearWorkerCooldown owns entry removal).
 */
export async function clearWorkerFaultStreak(worker: string): Promise<boolean> {
  return withRateLimitLock(async () => {
    const state = await loadFaultStreaks();
    const rec = state[worker];
    if (!rec) return false;
    const hadStreak = rec.streak > 0;
    if (rec.last_outcome) {
      // Keep the outcome and stamp the success: "no success since" is
      // success_at < outcome.at, so the memory must outlive the streak.
      state[worker] = { ...rec, streak: 0, last_success_at: new Date().toISOString() };
    } else {
      delete state[worker];
    }
    await saveFaultStreaks(state);
    if (hadStreak) log('info', 'rate-limits', `fault streak cleared: ${worker}`, { worker });
    return hadStreak;
  });
}

/**
 * Drop a worker's cooldown outright. A successful run is the strongest possible
 * evidence that the fault is gone, and it must be able to override a cooldown
 * that outlives it — notably 'account-exhausted', whose deliberately long window
 * would otherwise keep a freshly recharged account benched for hours.
 * Returns true when an entry was actually removed.
 *
 * `opts.onlyClassification` (2026-10-06): clear only a cooldown of that class —
 * a successful sign-in proves auth, not quota. A TARGETED clear also forgets
 * that class in the fault-streak record (the durable "last classification"
 * memory `isWorkerQuotaExhaustedWithNoSuccess` reads): the caller is stating the
 * class is resolved. An UNTARGETED clear is the bot's poll-tick expiry evictor
 * and must NOT forget it — the incident this guards against is precisely a
 * known-exhausted worker re-probed once its cooldown aged out (WP-16 18:57).
 */
export async function clearWorkerCooldown(
  worker: string,
  opts: { onlyClassification?: RateLimitClassification } = {}
): Promise<boolean> {
  // Compat delegation (availability-unification WP-B): the retirement
  // authority is the ONE clear funnel. A plain clear maps to kind 'probe'
  // semantics (named key, any class, no expiry guard); a targeted clear maps
  // to kind 'operator' with onlyClassification passed through (the targeted
  // class gate + the quota-exhausted outcome forget live in the authority).
  const result = await retireNegative(
    worker.includes('::')
      ? { key: worker, ...(opts.onlyClassification !== undefined ? { onlyClassification: opts.onlyClassification } : {}) }
      : { worker, ...(opts.onlyClassification !== undefined ? { onlyClassification: opts.onlyClassification } : {}) },
    opts.onlyClassification !== undefined ? 'operator' : 'probe',
    { source: 'compat-clearWorkerCooldown' },
  );
  return result.retired.length > 0;
}

/**
 * Compat delegation to workerVerdict (the seam). Read-time expiry: an expired
 * entry answers false WITHOUT deleting it — physical eviction is the
 * retirement paths' job (the bot evictor + the normalize sweep). No write
 * lock on this path anymore. Store read faults map to TRUE (cooling):
 * fail-closed per-worker — the worker is skipped, "unknown never auto-picks"
 * holds, and failover proceeds to the next candidate (SPEC §2.9; today's
 * swallow-to-empty behavior silently read as not-cooling, which this
 * deliberately replaces).
 */
export async function isWorkerCoolingDown(worker: string): Promise<boolean> {
  const v = await workerVerdict(worker);
  if (v.fault === 'store-unreadable') return true;
  return !v.available && v.reason === 'cooldown';
}

export type AutoDispatchIneligibility = 'manual_only' | 'excluded' | 'cooling';

export interface AutoDispatchEligibilityOpts {
  preferredWorker?: string;
  workerPin?: string;
  excludeWorkers?: Set<string>;
}

/**
 * Single automatic-dispatch eligibility predicate shared by the failover
 * cascade and the evaluator chain. Pure reader of cooldown state — never
 * writes it. Returns the ineligibility reason so callers can log the same
 * skip strings the inline filters historically emitted.
 */
export async function autoDispatchEligibility(
  worker: WorkerConfig,
  opts: AutoDispatchEligibilityOpts = {},
): Promise<{ eligible: true } | { eligible: false; reason: AutoDispatchIneligibility }> {
  if (worker.manual_only && opts.preferredWorker !== worker.name && opts.workerPin !== worker.name) {
    return { eligible: false, reason: 'manual_only' };
  }
  if (opts.excludeWorkers?.has(worker.name)) {
    return { eligible: false, reason: 'excluded' };
  }
  // The cooling arm consults workerVerdict (the seam) instead of
  // isWorkerCoolingDown; a store fault reads as cooling — fail-closed
  // per-worker, the skip strings below stay byte-identical.
  const v = await workerVerdict(worker.name);
  if (v.fault === 'store-unreadable' || (!v.available && v.reason === 'cooldown')) {
    return { eligible: false, reason: 'cooling' };
  }
  return { eligible: true };
}

export async function getCooldownStatus(): Promise<RateLimitState> {
  return withRateLimitLock(async () => {
    // Filter expired entries at the snapshot seam (2026-11-23 push-gate
    // repair). The pre-unification isWorkerCoolingDown evicted expired
    // entries on read and the bot's poll-tick evictor swept the rest — both
    // are gone (readers are pure since ad64e62; the bot since WP-12), so
    // without this filter stale expired benches surface as ACTIVE cooldowns
    // to every snapshot consumer (the model-router availability snapshot, the
    // cooldown-recovery-probe job). Consistent with getWorkerCooldown/
    // getModelCooldown, which already null out expired entries.
    const state = await loadState();
    const now = Date.now();
    const active: RateLimitState = {};
    for (const [k, v] of Object.entries(state)) {
      if (v && typeof v.cooldown_until === 'string' && new Date(v.cooldown_until).getTime() > now) {
        active[k] = v;
      }
    }
    return active;
  });
}

/**
 * Return the cooldown entry for a single worker (or null). Does not mutate state.
 */
export async function getWorkerCooldown(worker: string): Promise<WorkerCooldown | null> {
  return withRateLimitLock(async () => {
    const state = await loadState();
    const entry = state[worker];
    if (!entry) return null;
    if (new Date(entry.cooldown_until) <= new Date()) return null;
    return structuredClone(entry);
  });
}

/** Active (unexpired) model-granularity bench for one cli+model, or null. */
export async function getModelCooldown(cli: string, model: string): Promise<WorkerCooldown | null> {
  return withRateLimitLock(async () => {
    const state = await loadState();
    const entry = state[modelCooldownKey(cli, model)];
    if (!entry) return null;
    if (new Date(entry.cooldown_until) <= new Date()) return null;
    return structuredClone(entry);
  });
}

/**
 * True when a worker's LAST recorded outcome was quota exhaustion (a
 * `quota-exhausted` classification) or a first-output-deadline kill, and it has
 * had no successful run since: the operator-turn skip predicate (WP-16
 * section 16(b) and its 18:57 follow-up; repaired 2026-10-23 wp-risk4 R1).
 *
 * The outcome lives in worker-fault-streaks.json (`last_outcome`), written by
 * `recordRateLimit` (quota class; any other class supersedes it) and
 * `recordWorkerFault` (deadline kill; a generic fault leaves it alone). It is
 * independent of the cooldown entry, which the bot's poll-tick evictor deletes.
 * "No success since" is `last_success_at` (stamped by `clearWorkerFaultStreak`,
 * called on every success) not being at-or-after the outcome. A quota-exhausted
 * outcome older than WORKER_FAULT_STREAK_WINDOW_MS (24 h) no longer counts; a
 * first-output-deadline outcome older than PA_FIRST_OUTPUT_SKIP_MS (default 30 min)
 * no longer counts. Usage-limit and other classifications, generic fault streaks
 * and cleared cooldowns never trigger it.
 *
 * Read-only. Callers gate it on the operator admission class; background
 * turns keep probing, and a successful run un-skips the worker.
 */
export async function isWorkerQuotaExhaustedWithNoSuccess(worker: string): Promise<boolean> {
  return withRateLimitLock(async () => {
    const rec = (await loadFaultStreaks())[worker];
    const outcome = rec?.last_outcome;
    if (!outcome || (outcome.kind !== 'quota-exhausted' && outcome.kind !== 'first-output-deadline')) return false;
    const outcomeMs = new Date(outcome.at).getTime();
    if (!Number.isFinite(outcomeMs)) return false;
    const windowMs = outcome.kind === 'first-output-deadline'
      ? resolveFirstOutputSkipWindowMs()
      : WORKER_FAULT_STREAK_WINDOW_MS;
    if (Date.now() - outcomeMs >= windowMs) return false;
    const successMs = rec.last_success_at ? new Date(rec.last_success_at).getTime() : NaN;
    if (Number.isFinite(successMs) && successMs >= outcomeMs) return false;
    return true;
  });
}

/**
 * Compute a health score for each worker based on rate-limit state and recent failures.
 * Returns a map from worker name to health info.
 *
 * Health demotion criteria (proposal #17):
 * - cooling-down → demote to tail
 * - 3+ consecutive recent failures → demote to tail
 * - stable ordering otherwise (priority order preserved among healthy workers)
 */
export async function getWorkerHealthSnapshot(workerNames: string[]): Promise<Map<string, { isCoolingDown: boolean; consecutiveFailures: number }>> {
  return availabilityHealthSnapshot(workerNames);
}
