// Operational switch kept on purpose (operator 2026-12-01): PA_MODEL_CONCURRENCY. Only rollout safety switches are retired.
import { mkdir, readdir, readFile, rename, rm, stat, writeFile } from 'fs/promises';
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
  readdir: (path: string) => Promise<{ name: string; isDirectory: () => boolean }[] | null>;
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
  readdir: async (path) => {
    try { return await readdir(path, { withFileTypes: true }); } catch { return null; }
  },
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

/** How old a no-pid slot dir must be before the claim path may treat it as an
 *  abandoned mid-creation orphan (D1, 2026-12-07). Since WP2e the claim itself
 *  is staged-then-renamed (tryStageClaim), so a same-binary claimant NEVER
 *  leaves a pid-less dir at the final path — the grace now guards only
 *  foreign/legacy dirs (an older binary mid mkdir→pid, or a crashed foreign
 *  writer). The bound must safely exceed such a gap (normally microseconds)
 *  while staying far below the stale window. Deliberately not an env knob:
 *  nobody tunes a race guard. */
const CLAIM_CREATION_GRACE_MS = 30_000;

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
    void (async () => {
      // WP2e: write only into a dir whose `pid` still names us. A reaper that
      // relocated our claim and lost the restore race leaves a successor's
      // claim at the path — refreshing ITS ts would hold the slot open after
      // our own death.
      const pid = await readSlotHolderPid(dir);
      if (pid !== null && pid !== process.pid) { stopSlotHeartbeat(dir); return; }
      await writeSlotTsAtomic(dir, String(Math.floor(deps.clock() / 1000)));
    })().catch(() => { });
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

/** Unique sibling name for transient dirs (`.staging` claims, `.reaping`
 *  move-verify victims) — collision-free across processes and re-entries. */
function uniqueSibling(dir: string, suffix: string): string {
  return `${dir}.${process.pid.toString(36)}-${Math.random().toString(36).slice(2, 8)}.${suffix}`;
}

/**
 * Staging-dir-then-rename claim creation (WP2e, 2026-12-07). The claim is
 * built COMPLETE in a unique `.staging` sibling (pid → ts → writer) and
 * atomically renamed onto the final `<tag>.<k>` path, so a dir observable at
 * the final path ALWAYS carries a readable pid — the mkdir → pid gap D1's
 * grace bound had to guard is unobservable by construction, which closes the
 * two-reapers residual (a reaper re-reads a dead pid, another claimant's
 * rename lands in the gap, and the reaper's own rename moved that LIVE dir
 * away; with a complete dir there is a pid to move-verify against).
 *
 * Exclusivity needs only mkdir-exclusivity on the unique staging name plus a
 * rename onto a path that read ABSENT moments before — never rename-onto-
 * existing. If a target appears inside the stat→rename gap it is another
 * claimant's complete staging product (non-empty), and POSIX answers ENOTEMPTY
 * (Windows fails any dir rename onto an existing path): a clean, exclusive
 * loss. POSIX's silent REPLACE of an EMPTY target dir is deliberately never
 * relied on — an empty dir at the final path routes through holder inspection
 * (the grace rules), never through this rename.
 */
async function tryStageClaim(dir: string, writer: string, heartbeat: boolean): Promise<boolean> {
  const staging = uniqueSibling(dir, 'staging');
  try {
    await deps.mkdirExclusive(staging);
    // Inside the staging dir atomicity is irrelevant — a kill here discards a
    // private orphan dir the reapers collect; the ts.tmp dance is only load-
    // bearing for a LIVE dir's heartbeat writes.
    await deps.writeFile(join(staging, 'pid'), String(process.pid));
    await deps.writeFile(join(staging, 'ts'), String(Math.floor(deps.clock() / 1000)));
    await deps.writeFile(join(staging, 'writer'), writer);
    await deps.rename(staging, dir);
  } catch {
    try { await deps.rm(staging, { recursive: true, force: true }); } catch { }
    return false;
  }
  if (heartbeat) startSlotHeartbeat(dir);
  return true;
}

/**
 * Move-verify reap (WP2e). Renaming is the EXCLUSIVE act — the one reaper
 * whose rename succeeds owns the victim, and every other reaper's rename
 * fails ENOENT (verdict `lost`). The moved COPY is exactly the bytes the
 * authorization read saw, so the holder check runs at the MOVED path: a pid
 * that is ALIVE there means the dir was replaced by a fresh claim inside the
 * read→rename gap and we just moved a LIVE claim — restore it and stand down
 * (verdict `restored`; when the restore itself loses its microsecond race —
 * a third claimant took the vacated path — the orphan is kept and the verdict
 * is `restore-lost`). Either way the orphan/live claim is never destroyed:
 * pid-verified release + heartbeat keep the relocated holder from harming
 * the successor, and the generic reaper collects the orphan once that
 * process dies.
 */
async function moveVerifyReap(
  dir: string,
  isAlive: (pid: number) => boolean = defaultAlive
): Promise<'reaped' | 'lost' | 'restored' | 'restore-lost'> {
  const deadPath = uniqueSibling(dir, 'reaping');
  try {
    await deps.rename(dir, deadPath);
  } catch {
    return 'lost'; // dir already gone — another actor owns the path now
  }
  const movedPid = await readSlotHolderPid(deadPath);
  if (movedPid !== null && isAlive(movedPid)) {
    // Put the live claim back where it was. If the restore loses its own
    // microsecond race (a third claimant took the vacated path) the orphan is
    // KEPT, never destroyed: pid-verified heartbeat + release keep the
    // relocated holder from harming the successor, and the generic reaper
    // collects the orphan once that process dies.
    try {
      await deps.rename(deadPath, dir);
      return 'restored';
    } catch {
      return 'restore-lost'; // live claim orphaned at deadPath — single holder preserved
    }
  }
  try {
    await deps.rm(deadPath, { recursive: true, force: true });
  } catch { /* the leftover .reaping sibling is itself dead; nothing wedges */ }
  return 'reaped';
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
      if ((await deps.stat(dir)) === null) {
        // Absent — the staging rename onto the absent path IS the exclusive
        // claim (WP2e); a dir observable at the final path always carries a
        // complete pid, so the mid-creation window below cannot arise for a
        // same-binary claimant.
        if (await tryStageClaim(dir, writer, opts?.heartbeat === true)) return { tag, dir };
        continue; // lost the rename race — the winner's claim is there now
      }
      // Slot dir exists. Holder state decides (D1 rule, 2026-12-07) — a dir
      // that may be MID-CREATION must never be reaped. Same-binary claimants
      // never leave a pid-less dir at the final path (staged-then-renamed),
      // so a pid-less dir is foreign/legacy (an older binary between mkdir
      // and pid write) and keeps the grace protection:
      //   pid PRESENT + ALIVE            -> held (stale-window path below)
      //   pid PRESENT + DEAD             -> never legitimately held: reap
      //                                     inline and retry (a server
      //                                     restart orphans every slot its
      //                                     pid names; 2026-12-07 incident)
      //   pid MISSING/unparseable        -> ambiguous (foreign mid-creation):
      //                                     reap only past
      //                                     CLAIM_CREATION_GRACE_MS (dir
      //                                     mtime) with the pid STILL
      //                                     missing on a second read.
      const holderPid = await readSlotHolderPid(dir);
      if (holderPid !== null && defaultAlive(holderPid)) {
        // LIVE holder — reclaim only when its ts (epoch SECONDS) is
        // older than PA_MODEL_CAP_STALE_SLOT_MS; otherwise move to next k.
        // KNOWN RACE (2026-12-06 verifier audit, unchanged by WP2e): this
        // staleness-read → rm spans any concurrent claimant's full claim, so
        // two re-claimers can strip each other's fresh claims (+1 holder past
        // cap until release). The same shape exists, narrower, in
        // reapStaleModelSlots — if this class ever bites, fix BOTH at this
        // seam with the move-verify idiom, not just one.
        const lastTouchMs = await readSlotLastTouchMs(dir);
        if (lastTouchMs === null) continue; // age unknowable (dir vanished) — treat as held
        if (deps.clock() - lastTouchMs <= getStaleSlotMs()) {
          continue;
        }
        try {
          await deps.rm(dir);
        } catch {
          continue;
        }
        if (await tryStageClaim(dir, writer, opts?.heartbeat === true)) return { tag, dir };
        continue;
      } else {
        let deadHolder: boolean;
        if (holderPid !== null) {
          // PRESENT + DEAD. TOCTOU: re-read right before the rename — only
          // a STILL-present, STILL-dead pid authorizes it (a pid that
          // vanished means a fresh claimant is mid-creation on this path).
          const freshPid = await readSlotHolderPid(dir);
          deadHolder = freshPid !== null && !defaultAlive(freshPid);
        } else {
          // MISSING/unparseable: demonstrably not mid-creation? Dir mtime
          // older than the grace bound AND the pid STILL missing after it.
          const dirStat = await deps.stat(dir);
          deadHolder =
            dirStat !== null &&
            deps.clock() - dirStat.mtimeMs > CLAIM_CREATION_GRACE_MS &&
            (await readSlotHolderPid(dir)) === null;
        }
        if (!deadHolder) continue; // held: mid-creation, or lost the re-read race
        // Move-verify reap (WP2e): the rename is the exclusive act, and the
        // moved copy's pid is re-checked AT THE MOVED PATH — a pid that
        // turned up alive there means a fresh claim landed inside the
        // read→rename gap and was moved; it is restored, never destroyed
        // (closes the two-reapers residual the rename-then-rm idiom left).
        const verdict = await moveVerifyReap(dir);
        if (verdict !== 'reaped') continue; // lost/lost-restore/restored* — all mean stand down, held or orphaned
        if (await tryStageClaim(dir, writer, opts?.heartbeat === true)) return { tag, dir };
        continue;
      }
    }
    await new Promise((r) => setTimeout(r, 50));
  }
  return null;
}

/** Shared body of both releases (WP2e): pid-verified rm. If a reaper
 *  relocated our claim and a successor re-took the path, an unconditional rm
 *  would destroy the SUCCESSOR's live claim (double-booking) — rm only when
 *  the dir still names us. A missing pid (dir gone) rm's harmlessly. */
async function releaseVerified(claim: ModelSlotClaim): Promise<void> {
  stopSlotHeartbeat(claim.dir);
  try {
    const pid = await readSlotHolderPid(claim.dir);
    if (pid !== null && pid !== process.pid) return;
    await deps.rm(claim.dir);
  } catch { }
}

export function releaseModelSlot(claim: ModelSlotClaim): void {
  if (isKillSwitch() || !claim.dir) return;
  void releaseVerified(claim);
}

/** Awaited release: resolves once the slot dir is removed (best-effort, never throws). */
export async function releaseModelSlotAsync(claim: ModelSlotClaim): Promise<void> {
  if (isKillSwitch() || !claim.dir) return;
  await releaseVerified(claim);
}

/** The claim path's exact last-touch read, shared with reapStaleModelSlots so
 *  the two stale predicates can never drift. `ts` is epoch SECONDS; blank,
 *  missing or unparseable `ts` falls back to file age — the `ts` mtime when
 *  that file exists (a holder killed mid-write must not wedge the slot
 *  forever), otherwise the slot dir's own mtime. Returns null when the age is
 *  unknowable (the dir vanished mid-read) — callers treat that as held/skip. */
async function readSlotLastTouchMs(dir: string): Promise<number | null> {
  const tsPath = join(dir, 'ts');
  const tsRaw = await deps.readFile(tsPath);
  const tsSecs = tsRaw ? parseInt(tsRaw.trim(), 10) : NaN;
  if (Number.isFinite(tsSecs)) return tsSecs * 1000;
  const tsStat = await deps.stat(tsPath);
  const fallbackStat = tsStat ?? await deps.stat(dir);
  if (!fallbackStat) return null;
  return fallbackStat.mtimeMs;
}

/** A slot dir's holder pid, or null when the `pid` file is missing or
 *  unparseable — the same DEAD convention both consumers apply: a dir with
 *  no readable pid has no holder whose liveness could protect it. */
async function readSlotHolderPid(dir: string): Promise<number | null> {
  const pidRaw = await deps.readFile(join(dir, 'pid'));
  const pid = pidRaw ? parseInt(pidRaw.trim(), 10) : NaN;
  return Number.isFinite(pid) ? pid : null;
}

/** Liveness probe for a slot's holder pid: ESRCH → dead; EPERM → alive
 *  (exists, we merely may not signal it); any other failure → treat as dead. */
function defaultAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return (err as NodeJS.ErrnoException).code === 'EPERM';
  }
}

export interface ReapStaleModelSlotsOpts {
  nowMs?: number;
  home?: string;
  isAlive?: (pid: number) => boolean;
}

/**
 * Reap model-concurrency slot-claim dirs whose holder process is DEAD and
 * whose last touch is STALE. The claim loop reaps stale slots lazily — only
 * when a new claim for the SAME tag comes in — so a killed worker or an
 * idle-restarted app server otherwise leaks its `<tag>.<k>/` dir forever
 * (model-slot-reap maintenance job, 2026-12-06). Returns the reaped DIRECTORY
 * NAMES (e.g. `some-tag.1`), never full paths. A missing/unreadable slots dir
 * is a no-op ([]).
 */
export async function reapStaleModelSlots(opts?: ReapStaleModelSlotsOpts): Promise<string[]> {
  const root = slotsDir(opts?.home);
  let entries: Awaited<ReturnType<typeof deps.readdir>>;
  try {
    entries = await deps.readdir(root);
  } catch {
    return []; // never created / unreadable — nothing to reap
  }
  if (!entries) return [];
  const now = opts?.nowMs ?? deps.clock();
  const staleMs = getStaleSlotMs();
  const isAlive = (pid: number): boolean => (opts?.isAlive ? opts.isAlive(pid) : defaultAlive(pid));
  const reaped: string[] = [];
  for (const entry of entries) {
    if (!entry.isDirectory()) continue;
    const name = entry.name;
    const dir = join(root, name);
    try {
      // Holder liveness. A missing/unparseable `pid` file counts as DEAD:
      // `pid` is non-atomic by contract and a dir without a readable one has
      // no holder whose liveness could protect it.
      const pid = await readSlotHolderPid(dir);
      if (pid !== null && isAlive(pid)) continue;
      // Staleness: EXACTLY the claim path's predicate (readSlotLastTouchMs).
      const lastTouchMs = await readSlotLastTouchMs(dir);
      if (lastTouchMs === null || now - lastTouchMs <= staleMs) continue;
      // TOCTOU guard: re-read right before removal — a holder that was alive
      // moments ago may have re-touched `ts` (or a claimer may have recreated
      // the dir with a fresh ts). If it is no longer stale now, skip.
      const freshTouchMs = await readSlotLastTouchMs(dir);
      if (freshTouchMs === null || now - freshTouchMs <= staleMs) continue;
      // Move-verify reap (WP2e): the rename is the exclusive act, and the
      // moved copy's pid is re-checked AT THE MOVED PATH — a claim whose
      // staging rename landed inside this re-read→rename gap would otherwise
      // be moved away and rm'd while its holder phantom-holds the slot.
      const verdict = await moveVerifyReap(dir, isAlive);
      if (verdict !== 'reaped') continue; // lost/lost-restore/restored* — a live claim is never counted as reaped
      reaped.push(name);
    } catch {
      continue; // any per-dir error skips that dir
    }
  }
  return reaped;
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
    // Quiet window measured from the last penalty OR the last raise: a tag
    // never penalized (and never raised) is eligible immediately once
    // RAISE_MIN_RUNS successes accrue — without the `?? lastRaiseAtMs ?? 0`
    // fallback a healthy tag could never grow (2026-12-05 wave,
    // plans/2026-12-05-autonomous-cap-raise-rule.md).
    const refMs = r.lastRateLimitedAtMs ?? r.lastRaiseAtMs ?? 0;
    if (
      now - refMs >= getRaiseQuietMs() &&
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