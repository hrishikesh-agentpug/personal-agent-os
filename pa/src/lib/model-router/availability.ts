// Availability cache (2026-09-19 router-as-orchestrator SPEC §7, intent
// decision 27). One TTL cache entry over the TWO expensive reads in the
// router's default availability: the `loadConfig()` parse and the cooldown
// snapshot (ONE getCooldownStatus() read serving ALL workers per refresh,
// instead of a lock+read per worker). Fault semantics unchanged: unknown =
// unavailable, never guessed-available (decision 2). What stays uncached:
// runWithFailover's per-attempt autoDispatchEligibility + checkWorker (the
// stale-probability guard) and the stickiness/peak-window evaluation (pure).
// This cache is consumed ONLY by the router's resolve path.
//
// TWO slots, one TTL resolution (SPEC §2.11): the availability cache below, and
// the fleet snapshot (quota headroom + merged profiles) that getFleetSnapshot
// fills. The availability slot now also reads the small quota-state files: a
// FRESH provider-measured spent window is an availability fact (2026-12-04
// trusting rule), not only a scoring demote — without it a 100%-spent worker
// stayed eligible and headed chains.

import type { WorkerConfig } from '../../types.js';
import type { ModelPrefs } from '../../model-prefs.js';
import type { MergedProfiles, ProfileStoreFile } from './profiles.js';
import type { QuotaStateFile } from './quota-headroom.js';
import { readModelCatalogFile } from '../model-catalog.js';
// Static on purpose (WP-C1): worker-availability → model-router/quota-headroom
// has no back-edge into this file, so the import is acyclic-safe. If tsc ever
// surfaces a cycle in the CJS build, fall back to the productionIo dynamic
// import pattern and say so in the wave report.
import { evaluateAvailability, measuredExhaustion } from '../worker-availability.js';

export const DEFAULT_AVAILABILITY_TTL_MS = 5000;

/** Injectable IO — tests stub this wholesale; production builds the real
 *  reader lazily via dynamic imports (kept next to the cache so the router's
 *  resolve path stays a single `getCachedAvailability` call). */
export interface AvailabilityIo {
  loadConfig: () => Promise<{ workers?: Array<Partial<WorkerConfig>>; model_router?: { availability_ttl_ms?: number } }>;
  /** ONE cooldown snapshot per refresh — read-only, no lock+write cleanup. */
  cooldown: () => Promise<Record<string, { cooldown_until?: string }>>;
  now?: () => number;
  /** Fleet-snapshot reads (SPEC §2.11, WP-RP7). OPTIONAL so every existing
   *  literal stub stays valid, and ABSENT means "not available here": the
   *  snapshot degrades to all-'unknown' headroom + shipped profiles instead of
   *  reaching for a file another way. Only `getFleetSnapshot` calls these. */
  quota?: () => Promise<Record<string, QuotaStateFile>>;
  profiles?: () => Promise<ProfileStoreFile | undefined>;
  profileCfg?: () => Promise<{ max_age_days?: number }>;
  /** Operator model prefs (the ONE reader, model-prefs.ts) — feeds the
   *  paid-scope headroom flag: a spent `scope:'paid'` window stops binding
   *  only when a catalog free model is actually switched on. OPTIONAL: absent
   *  or throwing = the flag reads false = the plain max (fail-open, the
   *  pre-2026-11-16 behavior). */
  prefs?: () => Promise<ModelPrefs | undefined>;
}

/** Quota headroom + merged model profiles for a fleet, on the availability
 *  cache's TTL but in its OWN slot (SPEC §2.11). `headroom` is per worker:
 *  a number from PT7, or 'unknown' (unknown never demotes, never blocks). */
export interface FleetSnapshot {
  atMs: number;
  headroom: Map<string, number | 'unknown'>;
  profiles: MergedProfiles;
}

interface CacheEntry {
  atMs: number;
  values: Map<string, boolean>;
}

let cache: CacheEntry | undefined;
let inflight: Promise<CacheEntry> | undefined;
/** The fleet slot (SPEC §2.11): its own cache and its own in-flight promise,
 *  resolved on the SAME TTL as the availability cache. Two slots, so
 *  `getCachedAvailability` never triggers a profile read; its only quota
 *  read is its own ONE per refresh (the 2026-12-04 trusting rule). */
let fleetCache: FleetSnapshot | undefined;
let fleetInflight: Promise<FleetSnapshot> | undefined;
let ttlFromConfig: number | undefined;
let io: AvailabilityIo | undefined;

/** Test seam: replace the production IO (undefined restores it). */
export function setAvailabilityIoForTests(override: AvailabilityIo | undefined): void {
  io = override;
}

/** Test seam: forget the cache, the in-flight refresh and the config TTL. */
export function resetAvailabilityCacheForTests(): void {
  cache = undefined;
  inflight = undefined;
  fleetCache = undefined;
  fleetInflight = undefined;
  ttlFromConfig = undefined;
}

function nowMs(): number {
  try {
    return io?.now ? io.now() : Date.now();
  } catch {
    return Date.now();
  }
}

function envTtl(): number | undefined {
  const raw = Number(process.env.PA_MODEL_ROUTER_AVAILABILITY_TTL_MS);
  return Number.isFinite(raw) && raw >= 0 ? raw : undefined;
}

function resolveTtlMs(): number {
  const env = envTtl();
  if (env !== undefined) return env;
  if (ttlFromConfig !== undefined) return ttlFromConfig;
  return DEFAULT_AVAILABILITY_TTL_MS;
}

// The eligibility predicate IS the availability module's ONE verdict
// (evaluateAvailability — availability-unification WP-C1), evaluated against
// the SNAPSHOT so a refresh stays one config read + one cooldown read total.
// manual_only workers stay auto-ineligible; a live (unexpired) cooldown entry
// is unavailable; an expired entry evaluates as ABSENT (read-time expiry —
// the cached path is read-only, it never deletes; the retirement authority's
// expiry paths evict). The cache answers a BOOLEAN, so unavailable-vs-fault
// is not distinguishable here (deliberate); the module's fault flag must
// never leak INTO the cached boolean as true — doRefresh's catch (below)
// owns the cache's own fail-closed fault semantics.
// cli-disabled is unreachable IN THIS CACHE, by design: the router checks
// isCliEnabled BEFORE the availability probe (router.ts step-4, outside the
// cache), so evaluate passes NO cliEnabled — the word exists in the module's
// reason vocabulary but cannot fire here. Byte-identical to the pre-wave
// predicate; a config-absent worker stays unavailable (the `!wc` arm).
function evaluate(
  wc: Partial<WorkerConfig> | undefined,
  cooldownUntil: string | undefined,
  quotaFile: QuotaStateFile | undefined,
  atMs: number,
  worker: string,
): boolean {
  if (!wc) return false;
  // A live cooldown outranks the measurement; with none, a fresh spent window
  // benches the worker until its reset (the 2026-12-04 trusting rule).
  const measured = cooldownUntil === undefined ? measuredExhaustion(quotaFile, atMs) : undefined;
  const until = cooldownUntil ?? measured;
  const v = evaluateAvailability({
    manualOnly: wc.manual_only === true,
    cooldown: until !== undefined
      ? { key: worker, until, ...(measured !== undefined ? { classification: 'quota-exhausted' } : {}) }
      : null,
    nowMs: atMs,
  });
  return v.available && v.fault === undefined;
}

async function doRefresh(workerNames: string[]): Promise<CacheEntry> {
  const reader = io ?? productionIo();
  const values = new Map<string, boolean>();
  let cfg: Awaited<ReturnType<AvailabilityIo['loadConfig']>> | undefined;
  let cooldown: Record<string, { cooldown_until?: string }> | undefined;
  try {
    [cfg, cooldown] = await Promise.all([reader.loadConfig(), reader.cooldown()]);
    // Adopt the config TTL for subsequent windows (env override keeps
    // precedence; a bad value falls back to the default at resolve time).
    const cfgTtl = Number(cfg?.model_router?.availability_ttl_ms);
    if (Number.isFinite(cfgTtl) && cfgTtl >= 0) ttlFromConfig = cfgTtl;
  } catch {
    // A config/cooldown read fault means EVERY queried worker's availability
    // is UNKNOWN, and unknown never auto-picks — recorded unavailable, never
    // guessed available (decision 2). Pin dispatch is unaffected (the pin
    // path never consults this predicate).
    for (const w of workerNames) values.set(w, false);
    return { atMs: nowMs(), values };
  }
  // Quota reads sit OUTSIDE the fail-closed pair above: an unreadable quota
  // dir means "no measurement", never "every worker unavailable".
  let quotaFiles: Record<string, QuotaStateFile> = {};
  try {
    quotaFiles = reader.quota ? await reader.quota() : {};
  } catch {
    quotaFiles = {};
  }
  const atMs = nowMs();
  for (const w of workerNames) {
    try {
      const wc = cfg?.workers?.find((x) => x?.name === w);
      const entry = cooldown?.[w];
      values.set(w, evaluate(wc, entry?.cooldown_until, quotaFiles[w], atMs, w));
    } catch {
      values.set(w, false);
    }
  }
  return { atMs, values };
}

function productionIo(): AvailabilityIo {
  return {
    loadConfig: async () => {
      const { loadConfig } = await import('../../config.js');
      return loadConfig();
    },
    cooldown: async () => {
      const rl = await import('../../rate-limits.js');
      return rl.getCooldownStatus();
    },
    quota: async () => {
      const { readQuotaStates } = await import('./quota-headroom.js');
      return readQuotaStates();
    },
    profiles: async () => {
      const { readProfileStore } = await import('./profiles.js');
      return readProfileStore();
    },
    profileCfg: async () => {
      const { loadConfig } = await import('../../config.js');
      return (await loadConfig()).model_router?.profiles ?? {};
    },
    prefs: async () => {
      const { loadModelPrefs } = await import('../../model-prefs.js');
      return loadModelPrefs();
    },
  };
}

/**
 * Cached availability for one worker. `workerNames` bounds the fleet: a
 * worker outside it is unavailable without any I/O. TTL =
 * PA_MODEL_ROUTER_AVAILABILITY_TTL_MS env, else
 * model_router.availability_ttl_ms from the (cached) config read, else
 * 5000 ms; `0` disables caching (always fresh, still one refresh per call
 * wave via coalescing). Concurrent refreshes share one in-flight promise.
 */
export async function getCachedAvailability(worker: string, workerNames: string[]): Promise<boolean> {
  if (!workerNames.includes(worker)) return false;
  const ttl = resolveTtlMs();
  const now = nowMs();
  if (ttl > 0 && cache && now - cache.atMs < ttl) {
    return cache.values.get(worker) ?? false;
  }
  if (!inflight) {
    inflight = doRefresh(workerNames).then((entry) => {
      cache = entry;
      return entry;
    }).finally(() => {
      inflight = undefined;
    });
  }
  const entry = await inflight;
  return entry.values.get(worker) ?? false;
}

// Fleet refresh (SPEC §2.11). ONE quota read + ONE profile-store read + ONE
// config read for the profiles block, each through the injected IO; a member
// that is absent reads as an empty map / undefined rather than reaching for a
// file another way. headroom is per worker: computeHeadroom of that worker's
// PT7 file, 'unknown' when there is no file. The profile modules load lazily
// (the same pattern productionIo uses), so the router's import graph
// stays free of them until the snapshot is actually asked for.
/** The paid-scope flag for one worker: the catalog knows a free model for it
 *  (in the live list) and prefs leave it on (only a literal `false` disables —
 *  the model-prefs doctrine). No catalog entry, no details, or a prefs read
 *  that failed ⇒ false ⇒ computeHeadroom keeps the plain max (zero guesses,
 *  fail-open). */
function freeModelsOnFor(
  worker: string,
  catalogFile: ReturnType<typeof readModelCatalogFile>,
  prefs: ModelPrefs | undefined,
): boolean {
  const entry = catalogFile?.workers?.[worker];
  if (!entry || !entry.details || typeof entry.details !== 'object') return false;
  if (prefs?.cli?.[worker] === false) return false;
  for (const [id, d] of Object.entries(entry.details)) {
    if (!d || d.free !== true) continue;
    if (Array.isArray(entry.live) && !entry.live.includes(id)) continue;
    if (prefs?.model?.[`${worker}/${id}`] === false) continue;
    return true;
  }
  return false;
}

async function doFleetRefresh(workerNames: string[]): Promise<FleetSnapshot> {
  const reader = io ?? productionIo();
  const atMs = nowMs();
  const profilesMod = await import('./profiles.js');
  try {
    const { computeHeadroom } = await import('./quota-headroom.js');
    const noQuota: Record<string, QuotaStateFile> = {};
    const [quota, store, profileCfg] = await Promise.all([
      reader.quota ? reader.quota() : Promise.resolve(noQuota),
      reader.profiles ? reader.profiles() : Promise.resolve(undefined),
      reader.profileCfg ? reader.profileCfg() : Promise.resolve(undefined),
    ]);
    // Prefs get their OWN fault boundary: a failed read fail-opens to
    // `undefined` (the paid-scope flag reads false = plain max) instead of
    // degrading the whole snapshot to unknown — headroom staying numeric is
    // worth more than the scope discount.
    let prefs: ModelPrefs | undefined;
    try {
      prefs = reader.prefs ? await reader.prefs() : undefined;
    } catch {
      prefs = undefined;
    }
    const catalogFile = readModelCatalogFile();
    const headroom = new Map<string, number | 'unknown'>();
    for (const w of workerNames) {
      const file = quota[w];
      headroom.set(w, file ? computeHeadroom(file, atMs, { freeModelsOn: freeModelsOnFor(w, catalogFile, prefs) }) : 'unknown');
    }
    return { atMs, headroom, profiles: profilesMod.mergeProfiles(store, atMs, { max_age_days: profileCfg?.max_age_days ?? 45, catalog: catalogFile }) };
  } catch {
    // Any read or compute fault degrades the WHOLE snapshot: every headroom
    // 'unknown' (unknown never demotes, never blocks) and the shipped profile
    // layer. Quota state and profiles are never load-bearing, so a fault here
    // is swallowed rather than thrown into the router's resolve path.
    const headroom = new Map<string, number | 'unknown'>();
    for (const w of workerNames) headroom.set(w, 'unknown');
    return { atMs, headroom, profiles: profilesMod.shippedOnlyProfiles() };
  }
}

/**
 * Cached fleet snapshot (SPEC §2.11): quota headroom + merged profiles for
 * `workerNames`, resolved on the SAME TTL as the availability cache
 * (resolveTtlMs — env, else the cached config value, else 5000 ms; `0`
 * disables caching) but in its OWN slot, so `getCachedAvailability` never
 * triggers a quota or profile read and vice versa. Like the availability
 * cache, the fleet is the one the caller passes and a worker outside the
 * refreshed set reads as 'unknown' rather than forcing a new window.
 * Concurrent callers share one in-flight refresh.
 */
export async function getFleetSnapshot(workerNames: string[]): Promise<FleetSnapshot> {
  const ttl = resolveTtlMs();
  const now = nowMs();
  if (ttl > 0 && fleetCache && now - fleetCache.atMs < ttl) return fleetCache;
  if (!fleetInflight) {
    fleetInflight = doFleetRefresh(workerNames).then((snap) => {
      fleetCache = snap;
      return snap;
    }).finally(() => {
      fleetInflight = undefined;
    });
  }
  return fleetInflight;
}
