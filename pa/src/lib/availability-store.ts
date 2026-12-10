/**
 * availability-store — state-file I/O + key grammar for worker availability
 * (extracted verbatim from pa/src/rate-limits.ts, availability-unification WP-A
 * 2026-11-13; ZERO behavior change).
 *
 * Owns the on-disk state of two stores:
 * - `rate-limit-state.json` — `Record<string, WorkerCooldown>`; bare worker
 *   keys + `<cli>::<model>` bench keys.
 * - `worker-fault-streaks.json` — per-worker fault-streak / last-outcome
 *   memory (`FaultStreakState`).
 *
 * Cross-process contract: lock-free mtime-cached reads (`loadState`,
 * `peekActiveBenches`) + atomic unique-tmp + rename writes (`saveState`,
 * `saveFaultStreaks`); writers serialize through the bounded in-process queue
 * + cross-process file lock (`withRateLimitStoreLock`).
 *
 * Key-grammar rule (moved verbatim from rate-limits.ts): keys containing `::`
 * are model benches and are invisible to every worker-name reader (exact-key
 * lookups); the bot's poll-tick expiry evictor iterates ALL entries, so
 * expired model benches are swept like any other.
 *
 * Leaf module — imports ONLY fs/path/crypto/proper-lockfile, lib/safe-lock,
 * lib/stall and paths. It must NEVER import the rate-limit classifier module,
 * the slot governor, the model concurrency governor, or anything under the
 * model router (enforced by tests/rate-limits-store-split.test.ts).
 */
import { mkdir, readFile, rename, stat, writeFile } from 'fs/promises';
import { readFileSync } from 'fs';
import { basename, dirname, join } from 'path';
import { randomBytes } from 'crypto';
import lockfile from 'proper-lockfile';
import { safeLockOptions } from './safe-lock.js';
import { withBoundedQueue } from './stall.js';
import { paHome } from '../paths.js';

export type RateLimitClassification =
  | 'quota-daily'
  | 'quota-per-minute'
  | 'quota-exhausted'
  | 'server-overload'
  | 'usage-limit-session'
  | 'auth-error'
  // Terminal provider-side BILLING fault (e.g. Zhipu 1113 "Insufficient balance
  // or no resource package") delivered over HTTP 429. Not a rate limit: it never
  // self-heals, so it earns a long cooldown plus a user alert, not a 2-minute rest.
  | 'account-exhausted'
  // opencode's free-model allowance (shared by every `-free` model, per
  // account/workspace/network). Not a provider rate limit: it does not clear
  // on a retry cadence, so it earns a bounded re-probe window, not 2 minutes.
  | 'free-tier-exhausted'
  | 'unknown';

export interface WorkerCooldown {
  cooldown_until: string;
  last_event: string;
  reason: string;
  classification?: RateLimitClassification;
}

/** Per-worker fault-streak record — lives in worker-fault-streaks.json, NOT on
 *  the cooldown entry: the bot's poll-tick cooldown-expiry evictor
 *  (clearWorkerCooldown) deletes expired cooldown entries every drain, so a
 *  streak stored on the entry would be wiped exactly when the next kill needs
 *  it. The streak is a different fact — fault memory, not provider state. */
export interface WorkerFaultStreak {
  /** Consecutive fault kills. 0 on an outcome-only record (a quota
   *  classification, or a post-success record with no live fault run). */
  streak: number;
  last_event: string;
  /** Exact reason of the last fault kill (e.g. `[worker-fault] Killed: ...`).
   *  Absent on records written before 2026-10-23 (tolerated: no outcome). */
  last_reason?: string;
  /** The worker's last recorded OUTCOME, for the operator-turn skip. Lives in
   *  this record, not on the cooldown entry, because the bot's poll-tick
   *  evictor deletes expired entries: the incident was a worker re-probed
   *  exactly after its quota cooldown aged out. `other` = a later non-quota
   *  classification superseded it. A TARGETED quota clear removes it. */
  last_outcome?: WorkerLastOutcome;
  /** ISO time of the worker's last successful run (stamped by
   *  `clearWorkerFaultStreak`, which every success calls). The outcome counts
   *  only while this is older than `last_outcome.at`. */
  last_success_at?: string;
}

export interface WorkerLastOutcome {
  kind: 'quota-exhausted' | 'first-output-deadline' | 'other';
  at: string;
}

export type RateLimitState = Record<string, WorkerCooldown>;

export function statePath(): string {
  return join(paHome(), 'rate-limit-state.json');
}

let cache: RateLimitState | null = null;
let cacheMtimeMs = 0;

export async function ensureStateFile(): Promise<void> {
  const path = statePath();
  await mkdir(dirname(path), { recursive: true });
  await writeFile(path, '{}', { flag: 'wx' }).catch((err: any) => {
    if (err.code !== 'EEXIST') throw err;
  });
}

// In-process bounded queue (lib/stall.ts, key 'rate-limits'): serialize same-process callers BEFORE the cross-process
// file lock. Without this, many concurrent same-process calls stampede the file
// lock — proper-lockfile's synchronized retry backoff then lets only ~1 acquirer
// through per round, so high concurrency exhausts retries ("Lock file is already
// being held"). Queuing in-process means only one file-lock acquisition is ever
// in flight per process; the file lock still guards against OTHER processes.

export async function withRateLimitStoreLock<T>(fn: () => Promise<T>): Promise<T> {
  // withBoundedQueue records this caller as the queue tail synchronously
  // (before any await), so callers still serialize in call order (FIFO) and
  // back-to-back records of the same worker keep last-write-wins.
  return withBoundedQueue('rate-limits', async () => {
    const path = statePath();
    await ensureStateFile();
    const release = await lockfile.lock(path, safeLockOptions('rate-limits', { retries: 10, realpath: false }));
    try {
      return await fn();
    } finally {
      await release();
    }
  }, { store: 'rate-limits', target: basename(statePath()) });
}

export async function loadState(): Promise<RateLimitState> {
  const path = statePath();

  if (cache !== null) {
    try {
      const info = await stat(path);
      if (info.mtimeMs === cacheMtimeMs) return cache;
    } catch {
      // Fall through to a disk read.
    }
  }

  try {
    const raw = await readFile(path, 'utf8');
    cache = JSON.parse(raw) as RateLimitState;
  } catch {
    cache = {};
  }
  try {
    cacheMtimeMs = (await stat(path)).mtimeMs;
  } catch {
    cacheMtimeMs = 0;
  }
  return cache;
}

export async function saveState(state: RateLimitState): Promise<void> {
  const path = statePath();
  // Unique per-write tmp name: a FIXED tmp path races under concurrent
  // writers (writer A renames while writer B is mid-writeFile into the same
  // tmp → EPERM on Windows). Same fix class as logger.ts's pointer writes.
  const tmp = `${path}.${process.pid.toString(36)}-${randomBytes(3).toString('hex')}.tmp`;
  await writeFile(tmp, JSON.stringify(state, null, 2), 'utf8');
  await rename(tmp, path);
  cache = state;
  try {
    cacheMtimeMs = (await stat(path)).mtimeMs;
  } catch {
    cacheMtimeMs = 0;
  }
}

export function faultStreakPath(): string {
  return join(paHome(), 'worker-fault-streaks.json');
}

export type FaultStreakState = Record<string, WorkerFaultStreak>;

/** Read-only streak snapshot — callers must already hold withRateLimitLock. */
export async function loadFaultStreaks(): Promise<FaultStreakState> {
  try {
    const raw = await readFile(faultStreakPath(), 'utf8');
    const parsed = JSON.parse(raw) as FaultStreakState;
    return parsed && typeof parsed === 'object' ? parsed : {};
  } catch {
    return {};
  }
}

export async function saveFaultStreaks(state: FaultStreakState): Promise<void> {
  const path = faultStreakPath();
  await mkdir(dirname(path), { recursive: true });
  const tmp = `${path}.${process.pid.toString(36)}-${randomBytes(3).toString('hex')}.tmp`;
  await writeFile(tmp, JSON.stringify(state, null, 2), 'utf8');
  await rename(tmp, path);
}

// ── Model-granularity benches (devin quota hotfix, operator-directed
// 2026-11-12) ────────────────────────────────────────────────────────────────
// A classified exhaustion benches the worker-name key and usually the claimed
// `<cli>::<model>` key. Devin is the exception: a positively-paid credit
// refusal benches the shared paid-model pool key instead of the worker, so
// free rows stay dispatchable while paid rows leave the router pool. The write happens in recordRateLimit (the ONE
// cooldown writer); reads go through getModelCooldown (async) and
// peekActiveBenches (sync, fail-open — the router seam). Keys containing
// `::` are model benches and are invisible to every worker-name reader
// (exact-key lookups); the bot's poll-tick expiry evictor iterates ALL
// entries, so expired model benches are swept like any other.

/** The state-file key for a model-granularity bench. */
export function modelCooldownKey(cli: string, model: string): string {
  return `${cli}::${model}`;
}

/** Devin's paid allowance is shared by every paid model. A positive paid-model
 *  exhaustion therefore benches this pool key, never the whole CLI: free SWE
 *  rows remain dispatchable while every positively-paid catalog row drops. */
export const PAID_MODEL_BENCH_TOKEN = '__paid__';
export function paidModelCooldownKey(cli: string): string {
  return modelCooldownKey(cli, PAID_MODEL_BENCH_TOKEN);
}
/** The governor-tag spelling `peekActiveBenches` derives for the paid pool. */
export function paidModelBenchTag(cli: string): string {
  return `${cli}-${PAID_MODEL_BENCH_TOKEN}`;
}

/**
 * The model a dispatch CLAIMED, derived from its governor tag
 * (`CommandResult.modelCapTag` = `modelTag(cli, model)`). `default` tags and
 * foreign tags carry no model bench. The suffix is already in modelTag's
 * sanitized form, so it matches `modelTag(cli, id)` comparisons on the read
 * side without a catalog lookup.
 */
export function benchModelFromCapTag(worker: string, capTag?: string): string | undefined {
  if (!capTag) return undefined;
  const prefix = `${worker}-`;
  if (!capTag.startsWith(prefix)) return undefined;
  const model = capTag.slice(prefix.length);
  return model === '' || model === 'default' ? undefined : model;
}

/** Active bench snapshot for the router's candidate pool. Empty sets = no
 *  bench knowledge (fail-open = today's behavior). */
export interface ActiveBenches {
  /** Worker names carrying a live cooldown. */
  cli: ReadonlySet<string>;
  /** Governor tags (`modelTag(cli, model)`) carrying a live cooldown. */
  models: ReadonlySet<string>;
}

/**
 * Synchronous, lock-free, best-effort read of active benches for ONE PA_HOME.
 * Built for `loadModelResolutionDeps` (sync): the file is tiny and written
 * tmp+rename, so a plain read cannot see a torn state. ANY failure (absent
 * file, corrupt JSON, unreadable) returns empty sets — the router then
 * filters nothing, byte-identical to pre-hotfix behavior.
 */
export function peekActiveBenches(home?: string): ActiveBenches {
  try {
    const homeDir = home ?? paHome();
    const raw = readFileSync(join(homeDir, 'rate-limit-state.json'), 'utf8');
    const parsed = JSON.parse(raw) as Record<string, WorkerCooldown>;
    if (!parsed || typeof parsed !== 'object') return { cli: new Set(), models: new Set() };
    const cli = new Set<string>();
    const models = new Set<string>();
    const nowMs = Date.now();
    for (const [key, entry] of Object.entries(parsed)) {
      if (!entry || typeof entry.cooldown_until !== 'string') continue;
      const untilMs = new Date(entry.cooldown_until).getTime();
      if (!Number.isFinite(untilMs) || untilMs <= nowMs) continue;
      const sep = key.indexOf('::');
      if (sep === -1) {
        cli.add(key);
      } else {
        models.add(`${key.slice(0, sep)}-${key.slice(sep + 2)}`);
      }
    }
    return { cli, models };
  } catch {
    return { cli: new Set(), models: new Set() };
  }
}

/** Clear the in-memory cache — for testing only. */
export function clearRateLimitCache(): void {
  cache = null;
  cacheMtimeMs = 0;
}
