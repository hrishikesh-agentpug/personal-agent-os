/**
 * Dynamic worker-slot governor, simplified (2026-09-11). The whole module in
 * one sentence: run up to the ceiling; if the machine is visibly struggling,
 * cut the pool by a quarter per pressured minute; once it has been clean for
 * two minutes, climb back one slot per clean sample, held below the level that
 * hurt until it has stayed clean for PA_SLOTS_HURT_MEMORY_MS. Dispatches alive
 * but silent (>= PA_SLOTS_STALL_BRAKE past PA_SLOTS_STALL_MS) count as pressure.
 *
 * The ceiling derives from cores when PA_MAX_CONCURRENT_WORKERS is unset
 * (resolveCeiling below). Sizing has no memory input; ADMISSION has one
 * floor on commit headroom (pagefile counted), see memoryAdmission. ZERO
 * timers of any kind.
 */

import { readPressureSampleCached, type PressureSample } from './pressure-sample.js';
import { cpus } from 'os';
import { readFileSync, writeFileSync, renameSync } from 'fs';
import { join } from 'path';
import { logger } from './log.js';
import type { AdmissionClass } from '../types.js';

const LOG_MIN_INTERVAL_MS = 60000; // log rate limit: >=60s between change logs

const DEFAULT_SLOTS_MIN = 3;
export const DEFAULT_PHYSICAL_BRAKE_MB = 400;
export const DEFAULT_CPU_BRAKE_PCT = 90;
export const DEFAULT_DISK_QUEUE_BRAKE = 8;
export const DEFAULT_STALL_BRAKE = 2;                 // 2026-11-08: >= N stalled dispatches = pressured; 0 = off
export const DEFAULT_HURT_MEMORY_MS = 1_800_000;      // 2026-11-08: clean time before climbing past hurtLevel - 1
const CUT_DIVISOR = 4;          // a quarter, constant (S4)
const RECOVERY_SAMPLES = 2;     // two clean samples, constant (S4)
const DERIVED_CEILING_MIN = 4;
const DERIVED_CEILING_MAX = 64;
const DERIVED_CEILING_PER_CORE = 4;

export type CeilingOrigin = 'env' | 'derived';

// Memory admission rule (2026-10-28, supersedes the 2026-10-23 interim 512/0
// policy): the floors live ONLY here. On a healthy machine (no pressure
// episode active) background never waits — floor 0 — and operator keeps a
// 512 MB emergency brake. While a pressure episode IS active (episodeActive,
// this module's governor state) the floors rise to the per-run footprint
// PA_ADMIT_RUN_FOOTPRINT_MB (default 800) and max(512, that footprint)
// respectively. An explicit PA_ADMIT_COMMIT_FLOOR_BACKGROUND_MB /
// _OPERATOR_MB always wins verbatim, including 0 (= gate off). Free-stack
// lane scripts carry NO gate of their own; before each candidate run they
// ask this control via the `pa admit` command (commands/admit.ts).
export const DEFAULT_ADMIT_RUN_FOOTPRINT_MB = 800;
export const DEFAULT_ADMIT_OPERATOR_FLOOR_MB = 512;

/** A commit reading older than this is treated as unknown (admit). 5 × the
 *  pressure sample's 60 s TTL: one or two failed WMI refreshes keep the gate,
 *  a sustained WMI outage stops it denying on a dead number. */
export const COMMIT_SAMPLE_MAX_AGE_MS = 300_000;

export type MemoryAdmission = { admit: true } | { admit: false; commitFreeMb: number; floorMb: number };

/** What the bot persists for out-of-process consumers (`pa admit`): the two
 *  admission inputs a fresh CLI process cannot measure for itself — the
 *  governor's episode flag and the last commit reading. The bot is the single
 *  source of truth for both; the CLI is a reader. */
export type PersistedAdmissionState = {
  savedAtMs: number;
  episodeActive: boolean;
  commitFreeMb: number | null;
  commitSampledAtMs: number | null;
};

/** Explicit inputs for an admission decision made OUTSIDE this process
 *  (`pa admit`): the CLI hands in the persisted state instead of letting the
 *  module sample or read its own episode flag. Passing `over` at all means
 *  CLI path — nothing is sampled, nothing is persisted. */
export type AdmissionOverrides = { sample?: PressureSample | null; episodeActive?: boolean };

const ADMISSION_STATE_FILE = 'pressure-admission-state.json';
const PERSIST_MIN_INTERVAL_MS = 15_000; // unchanged values re-write at most every 15 s

/** Admission class: operator-triggered (conversations, routing) vs background. */
export function admissionClassFor(resource: string | undefined, slotPriority?: 'routing' | 'normal',
  explicit?: AdmissionClass): AdmissionClass {
  return explicit ?? ((slotPriority === 'routing' || /^(pwa|topic)-/.test(resource ?? '')) ? 'operator' : 'background');
}

/** Floor-knob reader: the var PRESENT with an integer >= 0 is an explicit
 *  operator override returned verbatim — 0 is a real value (gate off), not
 *  "unset" (the pre-2026-10-28 `envIntZeroOk(...) !== 0` guard conflated the
 *  two and silently dropped explicit 0). Absent or garbage returns null. */
function explicitFloorMb(name: string): number | null {
  const raw = process.env[name];
  if (raw === undefined || raw === '') return null;
  const n = parseInt(raw, 10);
  return Number.isFinite(n) && n >= 0 ? n : null;
}

/** Commit-headroom floor for an admission class. Explicit env overrides
 *  always win (including 0 = gate off); otherwise the floor is episode-gated:
 *  healthy — background 0, operator 512; pressure episode — the run footprint
 *  and max(512, that footprint). `episodeOverride` (CLI path) supplies the
 *  episode state read from the persisted file; omitting it uses this
 *  process's governor state exactly as before. */
export function commitFloorMb(cls: AdmissionClass, episodeOverride?: boolean): number {
  const explicit = explicitFloorMb(cls === 'operator'
    ? 'PA_ADMIT_COMMIT_FLOOR_OPERATOR_MB'
    : 'PA_ADMIT_COMMIT_FLOOR_BACKGROUND_MB');
  if (explicit !== null) return explicit;
  const inEpisode = episodeOverride ?? episodeActive;
  if (!inEpisode) {
    return cls === 'operator' ? DEFAULT_ADMIT_OPERATOR_FLOOR_MB : 0;
  }
  const footprint = explicitFloorMb('PA_ADMIT_RUN_FOOTPRINT_MB') ?? DEFAULT_ADMIT_RUN_FOOTPRINT_MB;
  return cls === 'operator' ? Math.max(DEFAULT_ADMIT_OPERATOR_FLOOR_MB, footprint) : footprint;
}

/** Memory admission: deny only on MEASURED shortfall (free sample). */
// admit when: floor===0 | sample null | commitFreeMb null/undefined | commitFreeMb >= floor
export function memoryAdmission(cls: AdmissionClass, over?: AdmissionOverrides): MemoryAdmission {
  // `over` PRESENT = CLI path: the caller supplies the persisted bot state, so
  // nothing is sampled here and nothing is persisted (a one-shot CLI has no
  // measurement and must never clobber the bot's state with nulls).
  const cliPath = over !== undefined;
  const sample = cliPath ? (over.sample ?? null) : readSample();
  const effEpisode = over?.episodeActive ?? episodeActive;
  const decision = decideAdmission(cls, sample, effEpisode);
  if (!cliPath) persistAdmissionState(sample, effEpisode);
  return decision;
}

function decideAdmission(cls: AdmissionClass, sample: PressureSample | null, effEpisode: boolean): MemoryAdmission {
  const floor = commitFloorMb(cls, effEpisode);
  if (floor === 0) return { admit: true };
  if (sample === null) return { admit: true };
  const commitFreeMb = sample.commitFreeMb;
  if (commitFreeMb === null || commitFreeMb === undefined) return { admit: true };
  // A stale reading is an unknown one: the WMI leg can time out for as long
  // as the machine is starved, and without this bound the last low value
  // would deny every dispatch until a WMI query succeeds again, long after
  // memory recovered (predeploy deep-recheck 2026-10-22).
  const measuredAt = sample.commitSampledAtMs;
  if (typeof measuredAt === 'number' && clock() - measuredAt > COMMIT_SAMPLE_MAX_AGE_MS) return { admit: true };
  if (commitFreeMb >= floor) return { admit: true };
  return { admit: false, commitFreeMb, floorMb: floor };
}

// --- Persisted admission state (bot writes; `pa admit` reads) -----------------
// The bot (long-running) is the only process that can measure memory and know
// the episode state. It throttled-writes both after every bot-path admission;
// a fresh CLI process reads the file instead of sampling (where it would get
// nulls and — worse — a false "healthy"). Fail-open everywhere: missing,
// stale, corrupt or unwritable state must never wedge dispatch (the existing
// unknown-means-admit rule).

let lastPersistMs: number | null = null;
let lastPersisted: PersistedAdmissionState | null = null;

function persistAdmissionState(sample: PressureSample | null, effEpisode: boolean): void {
  const state: PersistedAdmissionState = {
    savedAtMs: clock(),
    episodeActive: effEpisode,
    commitFreeMb: sample?.commitFreeMb ?? null,
    commitSampledAtMs: sample?.commitSampledAtMs ?? null,
  };
  const unchanged = lastPersisted !== null
    && lastPersisted.episodeActive === state.episodeActive
    && lastPersisted.commitFreeMb === state.commitFreeMb
    && lastPersisted.commitSampledAtMs === state.commitSampledAtMs;
  if (unchanged && lastPersistMs !== null && state.savedAtMs - lastPersistMs < PERSIST_MIN_INTERVAL_MS) return;
  lastPersistMs = state.savedAtMs;
  lastPersisted = state;
  try {
    persistAdmissionStateDep(state);
  } catch (error) {
    // A failed persist must never break the admission call itself.
    log(`dynamic-slots: persisting admission state failed: ${error instanceof Error ? error.message : String(error)}`);
  }
}

// Default writer: atomic (tmp + rename) into an EXPLICIT PA_HOME only — no
// PA_HOME means this is not the bot deployment, so stay silent. Swallows its
// own errors; the caller try/catches too so injected writers can't throw in.
function defaultPersistAdmissionState(state: PersistedAdmissionState): void {
  const home = process.env.PA_HOME;
  if (home === undefined || home === '') return;
  try {
    const file = join(home, ADMISSION_STATE_FILE);
    const tmp = `${file}.tmp`;
    writeFileSync(tmp, JSON.stringify(state));
    renameSync(tmp, file);
  } catch (error) {
    log(`dynamic-slots: writing admission state failed: ${error instanceof Error ? error.message : String(error)}`);
  }
}

// Default raw reader: null when PA_HOME is unset (nothing was ever persisted)
// or the file is unreadable.
function defaultReadAdmissionStateFile(): string | null {
  const home = process.env.PA_HOME;
  if (home === undefined || home === '') return null;
  try {
    return readFileSync(join(home, ADMISSION_STATE_FILE), 'utf8');
  } catch {
    return null;
  }
}

let persistAdmissionStateDep: (state: PersistedAdmissionState) => void = defaultPersistAdmissionState;

let readAdmissionStateFile: () => string | null = defaultReadAdmissionStateFile;

/** Reader for out-of-process consumers: parse + type-check + age-check the
 *  persisted state. Returns null on missing/corrupt/wrong-typed state or a
 *  savedAtMs older than maxAgeMs — the caller then fails OPEN. */
export function readPersistedAdmissionState(maxAgeMs: number): PersistedAdmissionState | null {
  const raw = readAdmissionStateFile();
  if (raw === null) return null;
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return null;
  }
  if (parsed === null || typeof parsed !== 'object') return null;
  const s = parsed as Record<string, unknown>;
  const { savedAtMs, episodeActive, commitFreeMb, commitSampledAtMs } = s;
  if (typeof savedAtMs !== 'number' || !Number.isFinite(savedAtMs)) return null;
  if (typeof episodeActive !== 'boolean') return null;
  if (commitFreeMb !== null && typeof commitFreeMb !== 'number') return null;
  if (commitSampledAtMs !== null && typeof commitSampledAtMs !== 'number') return null;
  if (clock() - savedAtMs > maxAgeMs) return null;
  return { savedAtMs, episodeActive, commitFreeMb, commitSampledAtMs };
}

// Injected deps — production defaults; tests override via _setDepsForTest.
let clock: () => number = Date.now;
let log: (msg: string) => void = (msg) => logger.info('worker-exec', msg);
let readSample: () => PressureSample | null = readPressureSampleCached;
let cpuCount: () => number = () => cpus().length;
// Stall provider (2026-11-08): worker-exec registers the live-dispatch registry
// reader at its load; a setter, not an import, because worker-exec imports this
// module. Default 0 = no stall signal.
let stallCount: () => number = () => 0;
export function setStallCountProvider(fn: (() => number) | null): void {
  stallCount = fn ?? (() => 0);
}
function readStalled(): number {
  try {
    const n = stallCount();
    return Number.isFinite(n) && n > 0 ? n : 0;
  } catch {
    return 0; // fail-open: a throwing provider counts as zero stalled
  }
}

// Module-scope state.
let currentEffective: number | null = null;
let episodeActive = false;
let lastCut: number | null = null;
let hurtLevel: number | null = null;       // effective count at the episode's first pressured sample; lowered only by pressure after a climb
let lastPressuredMs = 0;
let cleanCount = 0;
let lastEvaluatedSampleMs: number | null = null;
let lastLoggedEffective: number | null = null;
let lastLogMs = 0;

// Numeric knob reader mirroring workerSlotCount's Number.isFinite idiom:
// any non-finite or <= 0 value falls back to its default.
function envInt(name: string, fallback: number): number {
  const n = parseInt(process.env[name] ?? '', 10);
  return Number.isFinite(n) && n > 0 ? n : fallback;
}

// Zero-meaningful knob reader: unlike envInt, 0 is a VALUE -- it disables
// that pressure input (S3) -- so the accept test is >= 0, not > 0.
function envIntZeroOk(name: string, fallback: number): number {
  const n = parseInt(process.env[name] ?? '', 10);
  return Number.isFinite(n) && n >= 0 ? n : fallback;
}

export function resolveCeiling(): { ceiling: number; origin: CeilingOrigin } {
  const raw = process.env.PA_MAX_CONCURRENT_WORKERS;
  const n = parseInt(raw ?? '', 10);
  // An explicit operator number always wins, including <= 0 which means disabled.
  if (raw !== undefined && raw !== '' && Number.isFinite(n)) return { ceiling: n, origin: 'env' };
  // Unset or garbage: the ceiling derives from cores.
  const derived = Math.min(
    DERIVED_CEILING_MAX,
    Math.max(DERIVED_CEILING_MIN, cpuCount() * DERIVED_CEILING_PER_CORE),
  );
  return { ceiling: derived, origin: 'derived' };
}

function isPressured(s: PressureSample): boolean {
  const brakeMb  = envIntZeroOk('PA_SLOTS_PHYSICAL_BRAKE_MB', DEFAULT_PHYSICAL_BRAKE_MB);
  const cpuBrake = envIntZeroOk('PA_SLOTS_CPU_BRAKE_PCT', DEFAULT_CPU_BRAKE_PCT);
  const dqBrake  = envIntZeroOk('PA_SLOTS_DISK_QUEUE_BRAKE', DEFAULT_DISK_QUEUE_BRAKE);
  return (brakeMb  > 0 && s.physFreeMb !== null && s.physFreeMb <  brakeMb)
      || (cpuBrake > 0 && s.cpuPct     !== null && s.cpuPct     >= cpuBrake)
      || (dqBrake  > 0 && s.diskQueue  !== null && s.diskQueue  >= dqBrake);
}

function pressuredSuffix(sample: PressureSample, stalled = 0): string {
  const p = sample.physFreeMb !== null ? String(sample.physFreeMb) : 'n/a';
  const cpuText = sample.cpuPct !== null ? `${sample.cpuPct}%` : 'n/a';
  const dqText = sample.diskQueue !== null ? String(sample.diskQueue) : 'n/a';
  return `pressured: physFreeMB ${p}, cpu ${cpuText}, diskQ ${dqText}${stalled > 0 ? `, stalled ${stalled}` : ''}`;
}

// First emitted line always logs (seeding lastLoggedEffective); afterwards
// only when the effective changed AND at least LOG_MIN_INTERVAL_MS passed
// since the last log line.
function maybeLog(effective: number, ceiling: number, suffix: string, now: number): void {
  if (lastLoggedEffective !== null) {
    if (effective === lastLoggedEffective) return;
    if (now - lastLogMs < LOG_MIN_INTERVAL_MS) return;
  }
  lastLoggedEffective = effective;
  lastLogMs = now;
  log(`dynamic-slots: effective ${effective}/${ceiling} (${suffix})`);
}

export function effectiveSlotCount(ceiling: number, origin: CeilingOrigin = 'env'): number {
  if (ceiling <= 0) return ceiling;                          // disabled passthrough
  const now = clock();
  const floor = Math.min(envInt('PA_SLOTS_MIN', DEFAULT_SLOTS_MIN), ceiling);

  // No episode in progress means the pool sits at the ceiling (S4 line 1).
  let effective = episodeActive ? (currentEffective ?? ceiling) : ceiling;

  const sample = readSample();
  if (sample !== null && sample.sampledAtMs !== lastEvaluatedSampleMs) {
    lastEvaluatedSampleMs = sample.sampledAtMs;                        // A1: once per sample
    const stalled = readStalled();
    const stallBrake = envIntZeroOk('PA_SLOTS_STALL_BRAKE', DEFAULT_STALL_BRAKE);
    const stallTripped = stallBrake > 0 && stalled >= stallBrake;
    if (isPressured(sample) || stallTripped) {
      const from = effective;
      const wasClimbing = episodeActive && cleanCount >= RECOVERY_SAMPLES; // the pool had climbed above its cut level
      cleanCount = 0;
      if (!episodeActive || hurtLevel === null) hurtLevel = from;      // remember the level that hurt
      else if (wasClimbing) hurtLevel = Math.min(hurtLevel, from);     // pressure after a climb: the climbed level hurt too (lingering pressure right after a cut is not new evidence)
      episodeActive = true;
      lastPressuredMs = now;
      lastCut = from;                                                  // A4
      effective = Math.max(floor, from - Math.max(1, Math.ceil(from / CUT_DIVISOR)));
      maybeLog(effective, ceiling, pressuredSuffix(sample, stallTripped ? stalled : 0), now);
    } else if (episodeActive) {
      cleanCount += 1;
      if (cleanCount >= RECOVERY_SAMPLES) {
        // Sticky recovery (2026-11-08): +1 per clean sample, held at
        // hurtLevel - 1 until the hurt memory of consecutive clean time passes.
        const memoryMs = envIntZeroOk('PA_SLOTS_HURT_MEMORY_MS', DEFAULT_HURT_MEMORY_MS);
        const memoryOver = now - lastPressuredMs >= memoryMs;
        const cap = memoryOver || hurtLevel === null ? ceiling : Math.max(floor, hurtLevel - 1);
        effective = Math.min(effective + 1, Math.max(cap, effective));
      }
      if (cleanCount >= RECOVERY_SAMPLES) {
        if (effective >= ceiling) {
          effective = ceiling;
          episodeActive = false;
          lastCut = null;
          hurtLevel = null;
          cleanCount = 0;
          maybeLog(effective, ceiling, 'clear', now);
        } else {
          maybeLog(effective, ceiling, 'recovering', now);
        }
      }
    }
  }

  effective = Math.max(floor, Math.min(ceiling, effective));
  currentEffective = effective;
  return effective;
}

/**
 * Quota-burst shed (operator ruling 2026-09-13): a burst-shaped 429
 * ('quota-per-minute', recorded by rate-limits.ts) is evidence the fleet is
 * over-running the provider's per-request rate, so capacity is cut — one
 * quarter of the CURRENT pool per burst event, same shape as a pressured
 * sample. Stated-end-time quota events never call this: waiting out a stated
 * reset is the correct response, not shedding. The burst event is
 * sample-independent (it fires between sampler ticks), so it drives the same
 * episode state directly; recovery is then the existing rule — two clean
 * samples return the pool to lastCut - 1 and each further clean sample
 * climbs a quarter. Floor: the existing PA_SLOTS_MIN floor (default 3),
 * never below 2. No-op under a disabled (<= 0) ceiling.
 */
export function noteQuotaBurst(): void {
  const { ceiling } = resolveCeiling();
  if (ceiling <= 0) return;
  const burstFloor = Math.max(2, Math.min(envInt('PA_SLOTS_MIN', DEFAULT_SLOTS_MIN), ceiling));
  const from = episodeActive ? (currentEffective ?? ceiling) : ceiling;
  if (!episodeActive || hurtLevel === null) hurtLevel = from;
  else if (cleanCount >= RECOVERY_SAMPLES) hurtLevel = Math.min(hurtLevel, from);
  cleanCount = 0;
  episodeActive = true;
  lastPressuredMs = clock();
  lastCut = from;
  const effective = Math.max(burstFloor, from - Math.max(1, Math.ceil(from / CUT_DIVISOR)));
  currentEffective = effective;
  maybeLog(effective, ceiling, 'quota-burst', clock());
}

export function _setDepsForTest(deps: { clock?: () => number; log?: (msg: string) => void; readSample?: () => PressureSample | null; cpuCount?: () => number; persistAdmissionState?: (state: PersistedAdmissionState) => void; readAdmissionStateFile?: () => string | null }): void {
  if (deps.clock !== undefined) clock = deps.clock;
  if (deps.log !== undefined) log = deps.log;
  if (deps.readSample !== undefined) readSample = deps.readSample;
  if (deps.cpuCount !== undefined) cpuCount = deps.cpuCount;
  if (deps.persistAdmissionState !== undefined) persistAdmissionStateDep = deps.persistAdmissionState;
  if (deps.readAdmissionStateFile !== undefined) readAdmissionStateFile = deps.readAdmissionStateFile;
}

export function _governorForTest(): { episodeActive: boolean; lastCut: number | null; cleanCount: number; currentEffective: number | null } {
  return { episodeActive, lastCut, cleanCount, currentEffective };
}

/** Test seam: force the episode state commitFloorMb reads (the real one is
 *  driven by effectiveSlotCount/noteQuotaBurst). _resetForTest clears it. */
export function _setEpisodeForTest(active: boolean): void {
  episodeActive = active;
}

export function _resetForTest(): void {
  clock = Date.now;
  log = (msg) => logger.info('worker-exec', msg);
  readSample = readPressureSampleCached;
  cpuCount = () => cpus().length;
  stallCount = () => 0;
  persistAdmissionStateDep = defaultPersistAdmissionState;
  readAdmissionStateFile = defaultReadAdmissionStateFile;
  lastPersistMs = null;
  lastPersisted = null;
  currentEffective = null;
  episodeActive = false;
  lastCut = null;
  hurtLevel = null;
  lastPressuredMs = 0;
  cleanCount = 0;
  lastEvaluatedSampleMs = null;
  lastLoggedEffective = null;
  lastLogMs = 0;
}
