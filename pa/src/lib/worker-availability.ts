/**
 * worker-availability — the availability SEAM (availability-unification wave,
 * WP-B 2026-11-13).
 *
 * The ONE owner of:
 * (a) the verdict ladder — ban (manual_only / cli-disabled) > live negative
 *     record (cooldown / bench) > default-available, with READ-time expiry
 *     evaluation (an expired entry answers as absent; physical eviction is the
 *     retirement paths' job, never a read side-effect);
 * (b) the retirement authority `retireNegative` — the single funnel every
 *     clear path (success close, probe, measured consult, expiry sweeps,
 *     operator/auth clears) goes through, gated by (c);
 * (c) the class taxonomy — SELF_HEALING | TERMINAL | UNKNOWN over the
 *     classification strings (single-sources the former probe-job and
 *     normalize class sets);
 * (d) measured retirement — a FRESH quota measurement with recovered headroom
 *     retires a SELF_HEALING negative record older than the measurement, no
 *     probe spent (D3: the shared scoring min_headroom knob, default 0.10);
 * (e) the display snapshot for the vi Model Settings page (DISPLAY-ONLY —
 *     never a dispatch-verdict input; D4/D6).
 *
 * Fault postures are pinned per consumer (SPEC P6): the verdict envelope
 * carries `fault: 'store-unreadable'` and CONSUMERS CHECK `fault` FIRST for
 * the fail-closed gate decision (dispatch gate, router cache, compat
 * isWorkerCoolingDown); the model-pool path keeps its own sync fail-open
 * reader (`peekActiveBenches`, in the store module). One posture silently
 * eating the other is the regression this module exists to prevent.
 *
 * Imports `./availability-store.js` for state I/O + key grammar and NOTHING
 * from `../rate-limits.ts` — rate-limits' reader exports delegate HERE (compat
 * wrapper rule, SPEC P1: never two implementations, never the reverse edge).
 * The D3 threshold resolves through a DYNAMIC `model-router/scoring` import
 * (no static model-router edge into the module graph beyond the acyclic
 * quota-headroom leaf); `model-router/scoring` reads config already loaded by
 * the caller when one is supplied, else `loadConfig()` fail-closed.
 */
import { readFileSync } from 'fs';
import { readFile } from 'fs/promises';
import { join } from 'path';
import { log } from './log.js';
import { paHome } from '../paths.js';
import { loadConfig } from '../config.js';
import type { PaConfig } from '../types.js';
import {
  benchModelFromCapTag,
  loadFaultStreaks,
  loadState,
  modelCooldownKey,
  saveFaultStreaks,
  saveState,
  statePath,
  withRateLimitStoreLock,
} from './availability-store.js';
import type { RateLimitClassification, RateLimitState, WorkerCooldown } from './availability-store.js';
import { computeHeadroom, quotaFileFresh, readQuotaStates } from './model-router/quota-headroom.js';
import type { QuotaStateFile, QuotaWindow } from './model-router/quota-headroom.js';

// ── (c) the class taxonomy ──────────────────────────────────────────────────

export type AvailabilityClass = 'SELF_HEALING' | 'TERMINAL' | 'UNKNOWN';
export type AvailabilityReason = 'manual_only' | 'cli-disabled' | 'cooldown' | 'bench' | 'default';

/** Classes that self-heal with a dated reset (quota windows/bursts, server
 *  overload, usage-limit windows), plus the two bounded-recovery classes
 *  (quota-exhausted's stated reset; opencode's free-tier re-probe window).
 *  The probe job's former PROBE_SAFE_CLASSIFICATIONS, single-sourced here. */
export const SELF_HEALING_CLASSIFICATIONS: ReadonlySet<RateLimitClassification> = new Set([
  'quota-daily',
  'quota-per-minute',
  'quota-exhausted',
  'server-overload',
  'usage-limit-session',
  'free-tier-exhausted',
]);

/** Classes only a REAL success or an operator action may retire: auth/billing
 *  terminal faults. `unknown` (and any unrecognized string) classifies as
 *  UNKNOWN — fail-closed for probe/measured retirement, but verdict-inert
 *  once the entry itself expires (read-time expiry never gates on class). */
export const TERMINAL_CLASSIFICATIONS: ReadonlySet<RateLimitClassification> = new Set([
  'auth-error',
  'account-exhausted',
]);

/** Absent/undefined classification → SELF_HEALING: an ordinary cooldown
 *  without a recorded class (normalize's former unclassified rule). */
export function classifyCooldownClass(c?: RateLimitClassification | string): AvailabilityClass {
  if (c === undefined || c === null) return 'SELF_HEALING';
  if (SELF_HEALING_CLASSIFICATIONS.has(c as RateLimitClassification)) return 'SELF_HEALING';
  if (TERMINAL_CLASSIFICATIONS.has(c as RateLimitClassification)) return 'TERMINAL';
  return 'UNKNOWN';
}

// ── (a) the verdict ladder ──────────────────────────────────────────────────

export interface AvailabilityVerdict {
  available: boolean;
  reason: AvailabilityReason;
  /** Set ONLY when the store could not be read — fail-closed signal. The
   *  `reason` word stays 'default' (no evidence was evaluated; never fabricate
   *  a 'cooldown' word without evidence). Consumers check `fault` FIRST. */
  fault?: 'store-unreadable';
  evidence?: { key: string; until?: string; classification?: string };
  health: { consecutiveFailures: number };
}

interface LiveRecord {
  key: string;
  until: string;
  classification?: string;
}

function isLive(entry: { cooldown_until: string } | undefined, nowMs: number): entry is { cooldown_until: string } {
  if (!entry || typeof entry.cooldown_until !== 'string') return false;
  const untilMs = Date.parse(entry.cooldown_until);
  return Number.isFinite(untilMs) && untilMs > nowMs;
}

/**
 * The pure verdict core — no IO, fully injected, never throws. Precedence:
 * ban (manualOnly, then cliEnabled=false) > live negative record (cooldown,
 * then bench) > default-available. An expired record evaluates as absent.
 */
export function evaluateAvailability(input: {
  manualOnly?: boolean;
  cliEnabled?: boolean;
  cooldown?: LiveRecord | null;
  bench?: LiveRecord | null;
  consecutiveFailures?: number;
  nowMs: number;
}): AvailabilityVerdict {
  const health = { consecutiveFailures: input.consecutiveFailures ?? 0 };
  if (input.manualOnly === true) {
    return { available: false, reason: 'manual_only', health };
  }
  if (input.cliEnabled === false) {
    return { available: false, reason: 'cli-disabled', health };
  }
  if (input.cooldown && isLive({ cooldown_until: input.cooldown.until }, input.nowMs)) {
    return {
      available: false,
      reason: 'cooldown',
      evidence: { key: input.cooldown.key, until: input.cooldown.until, ...(input.cooldown.classification !== undefined ? { classification: input.cooldown.classification } : {}) },
      health,
    };
  }
  if (input.bench && isLive({ cooldown_until: input.bench.until }, input.nowMs)) {
    return {
      available: false,
      reason: 'bench',
      evidence: { key: input.bench.key, until: input.bench.until, ...(input.bench.classification !== undefined ? { classification: input.bench.classification } : {}) },
      health,
    };
  }
  return { available: true, reason: 'default', health };
}

/**
 * Lock-free state read that CAN fail: a corrupt/unreadable store throws so
 * the verdict can carry `fault: 'store-unreadable'` (the gate's fail-closed
 * signal). A MISSING file is normal emptiness, never a fault. The store's
 * tmp+rename writers make a plain read torn-state-safe; `loadState`'s
 * mtime cache stays the writers' concern. (The sync fail-open pool reader,
 * `peekActiveBenches`, lives in the store module — the two postures diverge
 * HERE, deliberately.)
 */
async function readStateStrict(): Promise<RateLimitState> {
  let raw: string;
  try {
    raw = await readFile(statePath(), 'utf8');
  } catch (err) {
    if ((err as NodeJS.ErrnoException)?.code === 'ENOENT') return {};
    throw err;
  }
  const parsed = JSON.parse(raw) as unknown;
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new Error('malformed rate-limit-state');
  }
  return parsed as RateLimitState;
}

/**
 * The verdict's fault envelope — a store read fault reads as UNAVAILABLE with
 * `fault: 'store-unreadable'` and reason 'default' (fail-closed gate posture).
 */
function unreadableVerdict(): AvailabilityVerdict {
  return { available: false, reason: 'default', fault: 'store-unreadable', health: { consecutiveFailures: 0 } };
}

/** Lock-free live streak for one worker — `getWorkerFaultStreak`'s body moved
 *  here (streak READS no longer serialize behind the write lock; rate-limits'
 *  compat export re-wraps THIS in the lock so fault-streak WRITES keep
 *  serializing against it). Same 24 h window as rate-limits'
 *  WORKER_FAULT_STREAK_WINDOW_MS (moved with the body; the window is data —
 *  a drift would surface in the health pins). */
const FAULT_STREAK_WINDOW_MS = 24 * 60 * 60 * 1000;

export async function consecutiveFailuresFor(worker: string): Promise<number> {
  const state = await loadFaultStreaks();
  const rec = state[worker];
  if (!rec) return 0;
  const lastMs = new Date(rec.last_event).getTime();
  if (!Number.isFinite(lastMs) || Date.now() - lastMs >= FAULT_STREAK_WINDOW_MS) return 0;
  return rec.streak;
}

// ── (a2) measured exhaustion — a spent provider window IS a bench ───────────

/** A spent window with NO stated reset (a rolling window) benches the worker
 *  for this long; the next measurement then re-decides. Never a guessed
 *  multi-day window. */
const NO_RESET_BENCH_MS = 60 * 60 * 1000;

/**
 * The provider's own "this allowance is spent" fact, as an until-stamp.
 *
 * Trusting rule (operator directive 2026-12-04, voice task vi-5de933ec161e): a
 * FRESH measurement is the authority — a live window at usedPct >= 100 benches
 * the worker until that window resets, instead of only demoting it in scoring
 * (the demote-only rule let a 100%-spent worker stay in every failover chain).
 * Freshness (`quotaFileFresh`) is the guard against a stale read; no other
 * paranoia is layered on top.
 *
 * POOLED files (agy: gemini + claude/gpt) bench only when EVERY pool with a
 * live window is spent — one exhausted pool must not bench a worker whose
 * other pool has room. `scope: 'paid'` windows are ignored: a spent plan quota
 * does not mean the worker's free models cannot answer (devin's ruling).
 */
export function measuredExhaustion(file: QuotaStateFile | undefined, nowMs: number): string | undefined {
  if (!file || !quotaFileFresh(file, nowMs)) return undefined;
  const live = (Array.isArray(file.windows) ? file.windows : []).filter(
    (w) => w && typeof w.usedPct === 'number' && w.scope !== 'paid'
      && (w.resetsAt == null || Date.parse(w.resetsAt) > nowMs),
  );
  if (live.length === 0) return undefined;
  const untilOf = (w: QuotaWindow): number => {
    const at = w.resetsAt == null ? Number.NaN : Date.parse(w.resetsAt);
    return Number.isFinite(at) ? at : nowMs + NO_RESET_BENCH_MS;
  };
  const pooled = live.every((w) => w.pool === 'gemini' || w.pool === '3p');
  if (pooled) {
    const perPool = new Map<string, { spent: boolean; until: number }>();
    for (const w of live) {
      const pool = w.pool as string;
      const prev = perPool.get(pool);
      perPool.set(pool, {
        spent: (prev?.spent ?? false) || w.usedPct >= 100,
        until: Math.max(prev?.until ?? 0, w.usedPct >= 100 ? untilOf(w) : 0),
      });
    }
    if ([...perPool.values()].some((p) => !p.spent)) return undefined;
    return new Date(Math.max(...[...perPool.values()].map((p) => p.until))).toISOString();
  }
  const spent = live.filter((w) => w.usedPct >= 100);
  if (spent.length === 0) return undefined;
  return new Date(Math.max(...spent.map(untilOf))).toISOString();
}

/** One worker's measured bench as a live-record shape, or undefined. Faults
 *  read as no bench (an unreadable quota dir never invents one). */
async function measuredBench(worker: string, nowMs: number): Promise<LiveRecord | undefined> {
  try {
    const files = await readQuotaStates();
    const until = measuredExhaustion(files[worker], nowMs);
    return until === undefined ? undefined : { key: worker, until, classification: 'quota-exhausted' };
  } catch {
    return undefined;
  }
}

export interface WorkerVerdictOpts {
  preferredWorker?: string;
  workerPin?: string;
  /** Callers' own exclusion bookkeeping — handled by callers, never a verdict
   *  word ('excluded' stays the compat wrapper's word). Accepted for shape
   *  compatibility; ignored here. */
  excluded?: boolean;
  manualOnly?: boolean;
}

/**
 * The IO verdict for one worker: ban (with the manual_only pin exemption
 * copied verbatim from autoDispatchEligibility — the preferred worker/pin
 * may pick a manual_only worker) > live bare-key record > default. Reads the
 * state WITHOUT the write lock; ALL read faults (corrupt/unreadable store)
 * return the fail-closed fault envelope. A `<cli>::<model>` bench key is
 * NEVER consulted here — worker-name readers see worker keys only (exact-key
 * rule); the router pool path uses the store's peekActiveBenches instead.
 */
export async function workerVerdict(worker: string, opts: WorkerVerdictOpts = {}): Promise<AvailabilityVerdict> {
  let state: RateLimitState;
  try {
    state = await readStateStrict();
  } catch {
    return unreadableVerdict();
  }
  // Verbatim autoDispatchEligibility semantics: manual_only is skipped when
  // this IS the preferred worker or carries the operator's pin.
  const manualOnlyBan = opts.manualOnly === true
    && opts.preferredWorker !== worker
    && opts.workerPin !== worker;
  const entry: WorkerCooldown | undefined = state[worker];
  const nowMs = Date.now();
  // A live cooldown outranks a measured bench; with no cooldown, the provider's
  // own spent window is the bench (2026-12-04 trusting rule).
  const record = entry
    ? { key: worker, until: entry.cooldown_until, ...(entry.classification !== undefined ? { classification: entry.classification } : {}) }
    : await measuredBench(worker, nowMs);
  return evaluateAvailability({
    manualOnly: manualOnlyBan,
    ...(record ? { cooldown: record } : {}),
    consecutiveFailures: await consecutiveFailuresFor(worker),
    nowMs,
  });
}

/**
 * Behavior-identical successor of rate-limits' getWorkerHealthSnapshot:
 * lock-free reads (isCoolingDown = entry exists && until > now — no delete;
 * streak lock-free). A store read fault reads as no-cooldown here (the
 * snapshot's consumers demote, never gate — the gate's own fail-closed
 * posture is workerVerdict's), matching today's swallow-to-empty behavior.
 */
export async function availabilityHealthSnapshot(
  workerNames: string[],
): Promise<Map<string, { isCoolingDown: boolean; consecutiveFailures: number }>> {
  const result = new Map<string, { isCoolingDown: boolean; consecutiveFailures: number }>();
  let state: RateLimitState;
  try {
    state = await readStateStrict();
  } catch {
    state = {};
  }
  const nowMs = Date.now();
  // One quota read for the whole snapshot: a measured spent window is cooling
  // in every consumer that demotes on this map (the rung-3 floor, the router's
  // health view), so a 100%-spent worker cannot head a chain.
  const quotaFiles = await readQuotaStates().catch(() => ({} as Record<string, QuotaStateFile>));
  for (const name of workerNames) {
    result.set(name, {
      isCoolingDown: isLive(state[name], nowMs) || measuredExhaustion(quotaFiles[name], nowMs) !== undefined,
      consecutiveFailures: await consecutiveFailuresFor(name),
    });
  }
  return result;
}

// ── (b) the retirement authority ────────────────────────────────────────────

export type RetirementKind = 'success' | 'probe' | 'measured' | 'expiry' | 'operator';

export interface RetireResult {
  retired: string[];
  kept: string[];
}

export type RetireTarget =
  | { worker: string; capTag?: string; onlyClassification?: RateLimitClassification }
  | { key: string; onlyClassification?: RateLimitClassification };

/**
 * The ONE retirement funnel. Runs inside the store's write lock (retirement
 * is a WRITE). Per key:
 *  - absent → kept;
 *  - kind 'expiry' refuses LIVE entries (that would bypass the taxonomy) and
 *    unparseable timestamps (fail closed) — other kinds have no expiry guard;
 *  - `onlyClassification` clears only entries of that class (the targeted
 *    clear contract, verbatim incl. the 'cooldown kept' log);
 *  - `onlyClassification === 'quota-exhausted'` ALSO forgets the streak
 *    outcome memory — the ONLY outcome-touching path (preserved exactly as
 *    clearWorkerCooldown did it; untargeted clears never forget, WP-16).
 * One audit log line per retirement call: worker, keys, kind, priors, source.
 */
export async function retireNegative(
  target: RetireTarget,
  kind: RetirementKind,
  detail?: { source?: string },
): Promise<RetireResult> {
  const nowMs = Date.now();
  return withRateLimitStoreLock(async () => {
    const worker = 'worker' in target ? target.worker : undefined;
    const keys: string[] = [];
    if (worker !== undefined) {
      keys.push(worker);
      const benchModel = benchModelFromCapTag(worker, 'capTag' in target ? target.capTag : undefined);
      if (benchModel) keys.push(modelCooldownKey(worker, benchModel));
    } else {
      keys.push((target as { key: string }).key);
    }
    const onlyClassification = target.onlyClassification;

    const state = await loadState();
    const retiredKeys: string[] = [];
    const keptKeys: string[] = [];
    const priorUntils: string[] = [];
    let streaksTouched = false;
    let streaks: Awaited<ReturnType<typeof loadFaultStreaks>> | null = null;

    for (const key of keys) {
      const entry = state[key];
      if (!entry) {
        keptKeys.push(key);
        continue;
      }
      if (kind === 'expiry') {
        const untilMs = Date.parse(entry.cooldown_until);
        if (!Number.isFinite(untilMs) || untilMs > nowMs) {
          keptKeys.push(key);
          continue;
        }
      }
      if (onlyClassification !== undefined && entry.classification !== onlyClassification) {
        log('info', 'rate-limits', `cooldown kept: ${key}`, {
          worker: key,
          classification: entry.classification,
          required: onlyClassification,
        });
        keptKeys.push(key);
        continue;
      }
      priorUntils.push(entry.cooldown_until);
      delete state[key];
      retiredKeys.push(key);
      if (onlyClassification === 'quota-exhausted') {
        if (streaks === null) streaks = await loadFaultStreaks();
        if (streaks[key]?.last_outcome?.kind === 'quota-exhausted') {
          delete streaks[key].last_outcome;
          streaksTouched = true;
        }
      }
    }

    if (retiredKeys.length > 0) {
      await saveState(state);
      if (streaksTouched && streaks !== null) await saveFaultStreaks(streaks);
      log('info', 'rate-limits', `retired (${kind}): ${retiredKeys.join(', ')} (prior until ${priorUntils.join(', ')})`, {
        worker: worker ?? retiredKeys[0],
        keys: retiredKeys,
        kind,
        prior_untils: priorUntils,
        source: detail?.source,
      });
    }
    return { retired: retiredKeys, kept: keptKeys };
  });
}

/** One-key expiry retirement — WP-D's bot evictor seam. */
export async function retireExpiredKey(key: string): Promise<boolean> {
  const r = await retireNegative({ key }, 'expiry');
  return r.retired.includes(key);
}

/** Lock-free read: every key whose cooldown_until is at-or-before nowMs.
 *  Unparseable timestamps are skipped (fail closed — the sweep never guesses). */
export async function expiredCooldownKeys(nowMs: number): Promise<string[]> {
  const state = await loadState();
  const out: string[] = [];
  for (const [key, entry] of Object.entries(state)) {
    if (!entry || typeof entry.cooldown_until !== 'string') continue;
    const untilMs = Date.parse(entry.cooldown_until);
    if (!Number.isFinite(untilMs)) continue;
    if (untilMs <= nowMs) out.push(key);
  }
  return out;
}

// ── (d) measured retirement ─────────────────────────────────────────────────

export interface ConsultMeasuredOpts {
  config?: PaConfig;
  nowMs?: number;
  quotaDir?: string;
}

/**
 * The measured-retirement consult: does a FRESH quota measurement retire this
 * worker's live negative records — no probe spent? Per key, ALL of:
 *  - the measurement is fresh (computeHeadroom returns a NUMBER — it already
 *    freshness-gates per source; stale/none/unparseable → 'unknown');
 *  - headroom ≥ the shared min_headroom threshold (D3: scoring's
 *    `min_headroom[worker] ?? default ?? 0.10`, resolved DYNAMICALLY — never
 *    a static model-router/scoring edge);
 *  - the state entry is LIVE (until > now);
 *  - the entry classifies SELF_HEALING (TERMINAL/UNKNOWN never measured-retired);
 *  - the entry is OLDER than the measurement (recency gate).
 * Pooled files require the BEST pool recovered (computeHeadroom's pooled
 * rule reports the best pool's headroom — the agy merged-worker ruling) AND
 * a worst-pool live-window check inside this consult, so one exhausted
 * sibling pool never shadows a healthy pool's recovery. Never throws; any
 * fault reads as no retirement.
 */
export async function consultMeasuredRetirement(
  worker: string,
  opts: ConsultMeasuredOpts = {},
): Promise<RetireResult> {
  try {
    const nowMs = opts.nowMs ?? Date.now();
    const config = opts.config ?? (await loadConfig().catch(() => undefined));
    if (!config) return { retired: [], kept: [] };
    let threshold: number;
    try {
      const { resolveScoring } = await import('./model-router/scoring.js');
      threshold = resolveScoring(config.model_router?.scoring).minHeadroom(worker);
    } catch {
      return { retired: [], kept: [] }; // scoring seam unreadable — fail closed
    }
    const files = await readQuotaStates(opts.quotaDir);
    const file: QuotaStateFile | undefined = files[worker];
    if (!file) return { retired: [], kept: [] };
    const measuredAtMs = Date.parse(typeof file.at === 'string' ? file.at : '');
    if (!Number.isFinite(measuredAtMs)) return { retired: [], kept: [] };

    const state = await readStateStrict().catch(() => null);
    if (state === null) return { retired: [], kept: [] };

    const eligible: string[] = [];
    const kept: string[] = [];
    for (const [key, entry] of Object.entries(state)) {
      const isWorkerKey = key === worker;
      const isBenchKey = key.startsWith(`${worker}::`);
      if (!isWorkerKey && !isBenchKey) continue;
      if (!isLive(entry, nowMs)) continue; // expired entries are not the consult's business
      if (classifyCooldownClass(entry?.classification) !== 'SELF_HEALING') {
        kept.push(key);
        continue;
      }
      const lastEventMs = Date.parse(entry?.last_event ?? '');
      if (!Number.isFinite(lastEventMs) || lastEventMs >= measuredAtMs) {
        kept.push(key); // record is newer than (or as new as) the measurement
        continue;
      }
      eligible.push(key);
    }

    const headroom = computeHeadroom(file, nowMs);
    if (typeof headroom !== 'number' || headroom < threshold) return { retired: [], kept: [...kept, ...eligible] };
    // Every-pool gate (SPEC R3 intent): a MERGED worker's exhausted pool must
    // never be measured-retired off the OTHER pool's recovery. computeHeadroom's
    // pooled rule deliberately reports the BEST pool (the agy merged-worker
    // ruling — right for demotion ordering, not for retirement), so the consult
    // adds its own worst-pool check over the same live windows. Unpooled files
    // take computeHeadroom's plain max as-is.
    const live = (Array.isArray(file.windows) ? file.windows : []).filter(
      (w) => w && typeof w.usedPct === 'number' && (w.resetsAt == null || Date.parse(w.resetsAt) > nowMs),
    );
    const pooled = live.length > 0 && live.every((w) => w.pool === 'gemini' || w.pool === '3p');
    if (pooled) {
      const perPool = new Map<string, number>();
      for (const w of live) {
        const pool = w.pool as string;
        const prev = perPool.get(pool);
        perPool.set(pool, prev === undefined ? w.usedPct : Math.max(prev, w.usedPct));
      }
      const worstHeadroom = Math.min(...[...perPool.values()].map((pct) => 1 - pct / 100));
      if (worstHeadroom < threshold) return { retired: [], kept: [...kept, ...eligible] };
    }

    const retired: string[] = [];
    for (const key of eligible) {
      try {
        const r = await retireNegative({ key }, 'measured', { source: 'measured-quota' });
        if (r.retired.includes(key)) retired.push(key);
        else kept.push(key);
      } catch {
        kept.push(key); // lock contention — the entry stands, next consult retries
      }
    }
    return { retired, kept };
  } catch {
    return { retired: [], kept: [] }; // never throws — the consult never fails its caller
  }
}

// ── (e) the display snapshot (DISPLAY-ONLY, D4/D6) ──────────────────────────

export interface AvailabilityDisplayRow {
  key: string;
  worker: string;
  model?: string;
  kind: 'worker' | 'bench';
  available: boolean;
  reason: AvailabilityReason;
  until?: string;
  classification?: string;
}

export interface OpencodeHealth {
  limitedUntil: Record<string, string>;
  catalog: string[];
}

/** The opencode free-model health reader, moved verbatim from vi's
 *  readModelHealth (settings-models.ts): `models.<key>.nextOkAt` → ISO limit,
 *  plus the raw catalog array. Writer: pa/scripts/opencode-free-models.js
 *  (untouched). Absent/corrupt file → empty (fail-open display). */
function readOpencodeHealth(home: string, nowMs: number): OpencodeHealth {
  const limitedUntil: Record<string, string> = {};
  const catalog: string[] = [];
  let parsed: unknown;
  try {
    // Synchronous here is fine: the snapshot is a small display read.
    parsed = JSON.parse(readFileSync(join(home, 'opencode-model-health.json'), 'utf8'));
  } catch {
    return { limitedUntil, catalog };
  }
  if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) {
    return { limitedUntil, catalog };
  }
  const obj = parsed as Record<string, unknown>;
  const models = obj['models'];
  if (models !== null && typeof models === 'object' && !Array.isArray(models)) {
    for (const [key, raw] of Object.entries(models as Record<string, unknown>)) {
      if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) continue;
      const nextOkAt = (raw as Record<string, unknown>)['nextOkAt'];
      if (typeof nextOkAt !== 'number' || !Number.isFinite(nextOkAt) || nextOkAt <= nowMs) continue;
      limitedUntil[key] = new Date(nextOkAt).toISOString();
    }
  }
  if (Array.isArray(obj['catalog'])) {
    for (const v of obj['catalog'] as unknown[]) {
      if (typeof v === 'string' && v.length > 0) catalog.push(v);
    }
  }
  return { limitedUntil, catalog };
}

/**
 * Every live negative record as a display row (worker keys AND `<cli>::<model>`
 * bench keys — the Models page's per-model visibility, D6), plus the opencode
 * free-model health (D4: display + verdict INPUT material for the page, never
 * a dispatch filter). Fail-open on unreadable stores: empty rows.
 */
export async function readAvailabilityDisplaySnapshot(
  opts: { home?: string; nowMs?: number } = {},
): Promise<{ rows: AvailabilityDisplayRow[]; opencodeHealth: OpencodeHealth }> {
  const home = opts.home ?? paHome();
  const nowMs = opts.nowMs ?? Date.now();
  const rows: AvailabilityDisplayRow[] = [];
  let state: RateLimitState;
  try {
    state = await readStateStrict();
  } catch {
    state = {};
  }
  for (const [key, entry] of Object.entries(state)) {
    if (!entry || !isLive(entry, nowMs)) continue;
    const sep = key.indexOf('::');
    if (sep === -1) {
      rows.push({
        key,
        worker: key,
        kind: 'worker',
        available: false,
        reason: 'cooldown',
        until: entry.cooldown_until,
        ...(entry.classification !== undefined ? { classification: entry.classification } : {}),
      });
    } else {
      rows.push({
        key,
        worker: key.slice(0, sep),
        model: key.slice(sep + 2),
        kind: 'bench',
        available: false,
        reason: 'bench',
        until: entry.cooldown_until,
        ...(entry.classification !== undefined ? { classification: entry.classification } : {}),
      });
    }
  }
  // A measured spent window shows as a bench row even though nothing was
  // written to the store — the page must not say "Ready" about a worker every
  // dispatch already skips (2026-12-04).
  const seen = new Set(rows.map((r) => r.worker));
  const quotaFiles = await readQuotaStates().catch(() => ({} as Record<string, QuotaStateFile>));
  for (const [worker, file] of Object.entries(quotaFiles)) {
    if (seen.has(worker)) continue;
    const until = measuredExhaustion(file, nowMs);
    if (until === undefined) continue;
    rows.push({ key: worker, worker, kind: 'worker', available: false, reason: 'cooldown', until, classification: 'quota-exhausted' });
  }
  return { rows, opencodeHealth: readOpencodeHealth(home, nowMs) };
}
