// Operational switch kept on purpose (operator 2026-12-01): PA_MODEL_CONCURRENCY. Only rollout safety switches are retired.
import { mkdir, readFile, rename, rm, stat, writeFile } from 'fs/promises';
import { homedir } from 'os';
import { dirname, join } from 'path';

export function modelTag(cli: string, model?: string | null): string {
  const m = model ?? 'default';
  return `${cli}-${m}`.replace(/[/:]/g, '_');
}

export interface ModelCapRow {
  cap: number;
  source: 'operator' | 'learned';
  lastRateLimitedAtMs: number | null;
  lastRaiseAtMs: number | null;
  successSinceDrop: number;
  events: number;
}

export interface ModelConcurrencyState {
  version: 1;
  savedAtMs: number;
  groups: Record<string, ModelCapRow>;
}

export interface ModelSlotClaim {
  tag: string;
  dir: string;
}

interface Deps {
  clock: () => number;
  readFile: (path: string) => Promise<string | null>;
  writeFile: (path: string, data: string) => Promise<void>;
  mkdir: (path: string, options?: { recursive?: boolean }) => Promise<void>;
  mkdirExclusive: (path: string) => Promise<void>;
  stat: (path: string) => Promise<{ mtimeMs: number } | null>;
  rm: (path: string, options?: { recursive?: boolean; force?: boolean }) => Promise<void>;
  rename: (from: string, to: string) => Promise<void>;
  getEnv: (name: string) => string | undefined;
}

const defaultDeps: Deps = {
  clock: () => Date.now(),
  readFile: async (path) => {
    try { return await readFile(path, 'utf8'); } catch { return null; }
  },
  writeFile: async (path, data) => { await writeFile(path, data, 'utf8'); },
  mkdir: async (path) => { await mkdir(path, { recursive: true }); },
  mkdirExclusive: async (path) => { await mkdir(path); },
  stat: async (path) => { try { return await stat(path); } catch { return null; } },
  rm: async (path) => { await rm(path, { recursive: true, force: true }); },
  rename: async (from, to) => { await rename(from, to); },
  getEnv: (name) => process.env[name],
};

let deps: Deps = defaultDeps;

export function _setDepsForTest(newDeps: Partial<Deps>): void {
  deps = { ...deps, ...newDeps };
}

export function _resetForTest(): void {
  deps = defaultDeps;
}

function parseEnvInt(name: string, fallback: number): number {
  const v = deps.getEnv(name);
  if (v === undefined) return fallback;
  const n = parseInt(v, 10);
  return Number.isFinite(n) ? n : fallback;
}

function isKillSwitch(): boolean {
  return deps.getEnv('PA_MODEL_CONCURRENCY') === '0';
}

function getDefaultCap(): number { return parseEnvInt('PA_MODEL_CAP_DEFAULT', 3); }
function getMaxCap(): number { return parseEnvInt('PA_MODEL_CAP_MAX', 6); }
function getWaitMs(): number { return parseEnvInt('PA_MODEL_CAP_WAIT_MS', 120000); }
function getRaiseQuietMs(): number { return parseEnvInt('PA_MODEL_CAP_RAISE_QUIET_MS', 1800000); }
function getRaiseMinRuns(): number { return parseEnvInt('PA_MODEL_CAP_RAISE_MIN_RUNS', 2); }
function getLearnTtlMs(): number { return parseEnvInt('PA_MODEL_CAP_LEARN_TTL_MS', 604800000); }
function getStaleSlotMs(): number { return parseEnvInt('PA_MODEL_CAP_STALE_SLOT_MS', 600000); }

function paHome(home?: string): string {
  return home ?? (deps.getEnv('PA_HOME') || join(homedir(), '.pa'));
}

function statePath(home?: string): string {
  return join(paHome(home), 'model-concurrency.json');
}

function slotsDir(home?: string): string {
  return join(paHome(home), 'model-concurrency-slots');
}

function slotDir(tag: string, k: number, home?: string): string {
  return join(slotsDir(home), `${tag}.${k}`);
}

async function readState(home?: string): Promise<ModelConcurrencyState> {
  if (isKillSwitch()) return { version: 1, savedAtMs: deps.clock(), groups: {} };
  const path = statePath(home);
  const raw = await deps.readFile(path);
  if (!raw) return { version: 1, savedAtMs: deps.clock(), groups: {} };
  try {
    const parsed = JSON.parse(raw) as ModelConcurrencyState;
    if (parsed.version === 1 && parsed.groups && typeof parsed.groups === 'object') return parsed;
  } catch { }
  return { version: 1, savedAtMs: deps.clock(), groups: {} };
}

async function writeState(state: ModelConcurrencyState, home?: string): Promise<void> {
  if (isKillSwitch()) return;
  const path = statePath(home);
  await deps.mkdir(dirname(path), { recursive: true });
  const tmp = `${path}.${process.pid.toString(36)}-${Math.random().toString(36).slice(2, 8)}.tmp`;
  await deps.writeFile(tmp, JSON.stringify(state, null, 2));
  await rename(tmp, path);
}

export async function readModelConcurrency(home?: string): Promise<ModelConcurrencyState> {
  return readState(home);
}

// Inheritance rule: a tag with NO row of its own inherits the CLI's operator
// row — the longest `<cli>-default` row with source 'operator' whose prefix
// (`<cli>-`) the tag starts with. Existing rows (operator or learned) always
// win over inheritance; with nothing to inherit the default cap applies.
export function inheritedOperatorRow(
  state: ModelConcurrencyState,
  tag: string
): ModelCapRow | undefined {
  let best: ModelCapRow | undefined;
  let bestLen = -1;
  for (const [key, row] of Object.entries(state.groups)) {
    if (!key.endsWith('-default') || row.source !== 'operator') continue;
    if (tag === key) continue;
    const prefix = key.slice(0, -'default'.length); // 'claude-default' -> 'claude-'
    if (!tag.startsWith(prefix)) continue;
    if (key.length > bestLen) {
      best = row;
      bestLen = key.length;
    }
  }
  return best;
}

export function effectiveCap(state: ModelConcurrencyState, tag: string, nowMs?: number): number {
  const now = nowMs ?? deps.clock();
  const row = state.groups[tag];
  if (!row) {
    const inherited = inheritedOperatorRow(state, tag);
    if (inherited) return inherited.cap;
    return getDefaultCap();
  }
  if (row.source === 'operator') return row.cap;
  if (row.lastRateLimitedAtMs !== null && now - row.lastRateLimitedAtMs >= getLearnTtlMs()) {
    return getDefaultCap();
  }
  return row.cap;
}

async function ensureSlotsDir(home?: string): Promise<void> {
  await deps.mkdir(slotsDir(home));
}

// Live-claim heartbeats, keyed by slot dir. A claim that outlives
// PA_MODEL_CAP_STALE_SLOT_MS without a refresh is indistinguishable from an
// abandoned one and the next claimer reclaims it (2026-11-08 devin incident:
// a >10 min run lost its slot to a second run, breaking operator cap 1).
const heartbeats = new Map<string, ReturnType<typeof setInterval>>();

function startSlotHeartbeat(dir: string): void {
  const everyMs = Math.max(100, Math.min(60000, Math.floor(getStaleSlotMs() / 4)));
  const t = setInterval(() => {
    writeSlotTsAtomic(dir, String(Math.floor(deps.clock() / 1000))).catch(() => { });
  }, everyMs);
  if (typeof t.unref === 'function') t.unref();
  heartbeats.set(dir, t);
}

function stopSlotHeartbeat(dir: string): void {
  const t = heartbeats.get(dir);
  if (t) { clearInterval(t); heartbeats.delete(dir); }
}

/** Atomic `ts` write: stage to `ts.tmp` in the same slot dir, then rename over
 *  `ts`. A kill can never leave a truncated/empty `ts` that wedges the slot
 *  forever (WP1, 2026-11-25). `pid`/`writer` stay non-atomic by contract. */
async function writeSlotTsAtomic(dir: string, value: string): Promise<void> {
  const finalPath = join(dir, 'ts');
  const tmpPath = join(dir, 'ts.tmp');
  await deps.writeFile(tmpPath, value);
  await deps.rename(tmpPath, finalPath);
}

/**
 * CLI-wide scope: an OPERATOR row keyed by the bare CLI name (e.g. `devin`)
 * caps ALL runs of that CLI regardless of model. Without such a row this is a
 * no-op ({dir:''} claim) — learned/default caps stay per-model only.
 */
export async function claimCliScopeSlot(
  cli: string,
  opts?: { writer?: string; waitMs?: number; home?: string; heartbeat?: boolean }
): Promise<ModelSlotClaim | null> {
  if (isKillSwitch()) return { tag: cli, dir: '' };
  const state = await readState(opts?.home);
  if (state.groups[cli]?.source !== 'operator') return { tag: cli, dir: '' };
  return claimModelSlot(cli, opts);
}

export async function claimModelSlot(
  tag: string,
  opts?: { writer?: string; waitMs?: number; nowMs?: number; home?: string; heartbeat?: boolean }
): Promise<ModelSlotClaim | null> {
  if (isKillSwitch()) return { tag, dir: '' };
  const state = await readState(opts?.home);
  const cap = effectiveCap(state, tag);
  const waitMs = opts?.waitMs ?? getWaitMs();
  const startMs = deps.clock();
  const deadline = startMs + waitMs;
  const writer = opts?.writer ?? 'unknown';
  const home = opts?.home;

  await ensureSlotsDir(home);

  while (deps.clock() < deadline) {
    for (let k = 1; k <= cap; k++) {
      const dir = slotDir(tag, k, home);
      try {
        await deps.mkdirExclusive(dir);
      } catch {
        // Slot dir exists — reclaim only when its ts (epoch SECONDS) is
        // older than PA_MODEL_CAP_STALE_SLOT_MS; otherwise move to next k.
        const tsPath = join(dir, 'ts');
        const tsRaw = await deps.readFile(tsPath);
        const tsSecs = tsRaw ? parseInt(tsRaw.trim(), 10) : NaN;
        let lastTouchMs: number;
        if (Number.isFinite(tsSecs)) {
          lastTouchMs = tsSecs * 1000;
        } else {
          // Blank, missing or unparseable `ts`: a holder killed mid-write must
          // not wedge the slot forever. Fall back to file age — the `ts` mtime
          // when that file exists, otherwise the slot dir's own mtime.
          const tsStat = await deps.stat(tsPath);
          const fallbackStat = tsStat ?? await deps.stat(dir);
          if (!fallbackStat) continue; // age unknowable (dir vanished) — treat as held
          lastTouchMs = fallbackStat.mtimeMs;
        }
        if (deps.clock() - lastTouchMs <= getStaleSlotMs()) {
          continue;
        }
        try {
          await deps.rm(dir);
          await deps.mkdirExclusive(dir);
        } catch {
          continue;
        }
      }
      try {
        await deps.writeFile(join(dir, 'pid'), String(process.pid));
        await writeSlotTsAtomic(dir, String(Math.floor(deps.clock() / 1000)));
        await deps.writeFile(join(dir, 'writer'), writer);
        if (opts?.heartbeat) startSlotHeartbeat(dir);
        return { tag, dir };
      } catch { }
    }
    await new Promise((r) => setTimeout(r, 50));
  }
  return null;
}

export function releaseModelSlot(claim: ModelSlotClaim): void {
  if (isKillSwitch() || !claim.dir) return;
  stopSlotHeartbeat(claim.dir);
  deps.rm(claim.dir).catch(() => { });
}

/** Awaited release: resolves once the slot dir is removed (best-effort, never throws). */
export async function releaseModelSlotAsync(claim: ModelSlotClaim): Promise<void> {
  if (isKillSwitch() || !claim.dir) return;
  stopSlotHeartbeat(claim.dir);
  try { await deps.rm(claim.dir); } catch { }
}

function mutateGroup(
  state: ModelConcurrencyState,
  tag: string,
  mutator: (row: ModelCapRow) => void
): ModelConcurrencyState {
  const newState = { ...state, savedAtMs: deps.clock(), groups: { ...state.groups } };
  let row = newState.groups[tag];
  if (!row) {
    // A new group under a CLI the operator pinned via `<cli>-default` starts
    // as an OPERATOR row at the inherited cap (operator rows never learn);
    // anything else starts as today's learned default.
    const inherited = inheritedOperatorRow(state, tag);
    row = inherited
      ? {
          cap: inherited.cap,
          source: 'operator',
          lastRateLimitedAtMs: null,
          lastRaiseAtMs: null,
          successSinceDrop: 0,
          events: 0,
        }
      : {
          cap: getDefaultCap(),
          source: 'learned',
          lastRateLimitedAtMs: null,
          lastRaiseAtMs: null,
          successSinceDrop: 0,
          events: 0,
        };
    newState.groups[tag] = row;
  }
  mutator(row);
  return newState;
}

export async function noteModelRateLimit(tag: string, resetSecs?: number | null, home?: string): Promise<void> {
  if (isKillSwitch()) return;
  const now = deps.clock();
  const state = await readState(home);
  // Spec S4: an operator row returns its cap verbatim and never learns. A drop
  // here was a one-way ratchet (an operator row never re-raises and never
  // ages), so one penalize halved an operator pin until a manual --set
  // (deep-recheck 2026-10-30). Mirrors noteModelRunSuccess's guard.
  const existing = state.groups[tag];
  if (existing && existing.source === 'operator') return;
  // A tag inheriting an operator row never learns either: without this guard
  // mutateGroup would materialize the inherited operator row and then halve
  // it (the one-way ratchet this guard exists for, deep-recheck 2026-10-30).
  if (!existing && inheritedOperatorRow(state, tag)) return;
  const newState = mutateGroup(state, tag, (row) => {
    row.cap = Math.max(1, Math.floor(row.cap / 2));
    row.lastRateLimitedAtMs = now;
    row.successSinceDrop = 0;
    row.events += 1;
  });
  await writeState(newState, home);
}

export async function noteModelRunSuccess(tag: string, home?: string): Promise<void> {
  if (isKillSwitch()) return;
  const now = deps.clock();
  const state = await readState(home);
  const row = state.groups[tag];
  if (row && row.source === 'operator') return;
  const newState = mutateGroup(state, tag, (r) => {
    r.successSinceDrop += 1;
    if (
      r.lastRateLimitedAtMs !== null &&
      now - r.lastRateLimitedAtMs >= getRaiseQuietMs() &&
      r.successSinceDrop >= getRaiseMinRuns() &&
      r.cap < getMaxCap()
    ) {
      r.cap += 1;
      r.successSinceDrop = 0;
      r.lastRaiseAtMs = now;
    }
  });
  await writeState(newState, home);
}

export async function setOperatorCap(tag: string, cap: number, home?: string): Promise<void> {
  if (isKillSwitch()) return;
  const state = await readState(home);
  const newState = mutateGroup(state, tag, (row) => {
    row.cap = Math.max(1, Math.min(cap, getMaxCap()));
    row.source = 'operator';
    row.lastRateLimitedAtMs = null;
    row.lastRaiseAtMs = null;
    row.successSinceDrop = 0;
    row.events = 0;
  });
  await writeState(newState, home);
}

export function modelFromArgs(
  tunableFlagArgs: readonly string[] | undefined,
  args: readonly string[]
): string | undefined {
  if (!tunableFlagArgs || tunableFlagArgs.length === 0) return undefined;
  const flag = tunableFlagArgs[0];
  let lastIndex = -1;
  for (let i = 0; i < args.length; i++) {
    if (args[i] === flag && i + 1 < args.length) {
      lastIndex = i + 1;
    }
  }
  if (lastIndex === -1) return undefined;
  return args[lastIndex];
}