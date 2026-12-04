/**
 * `~/.pa/auth/relogin-runs.json` — run singularity for `pa auth relogin`
 * (agy phone-reauth wave, 2026-09-28 spec §2f + F7/F8). At most ONE live
 * relogin run per provider across ALL entry points — the manual arm and the
 * auto-triggered spawned `pa auth relogin --source auto` share this lock, so
 * a second run exits 3 `busy` instead of fighting the first over a challenge
 * binding (C4: a pasted code only resolves the child that printed its URL).
 *
 * Every read-modify-write runs under proper-lockfile +
 * `safeLockOptions('relogin-run-state')` on `<file>.lock`, queued in-process
 * by `withBoundedQueue` (the rate-limit-state pattern — a same-process
 * stampede would exhaust proper-lockfile's retry budget). `active[provider]`
 * is a {pid, started_at, source, request_id?} holder record; liveness =
 * `isProcessAlive(pid)` AND age ≤ `RUN_MAX_AGE_MS`, cross-checked against a
 * process-tree snapshot by `verifyRunLive` (AI-380 pid-reuse reap — an
 * `acquireRun` finding a live-looking record whose cmdline is not a
 * `pa auth relogin` child reaps it and proceeds). `runs` is an append-only
 * history pruned to the last 50 on every write.
 *
 * `noteAutoSpawn` stamps `last_auto_spawn_at` for the auto spacing gate and
 * deliberately does NOT write `active` — a half-record with an unknown pid
 * would busy-block the real spawned child's own `acquireRun` (spec §2f note).
 *
 * `publishRunLink` stamps the live holder's `auth_url`/`link_rotated_at` on
 * `active[provider]` (2026-09-28 evergreen sign-in card): the phone card's
 * tap-time reader must read the URL belonging to the run that is ALREADY
 * LIVE, because only the login child holding that run's PKCE verifier can
 * redeem the code the operator pastes back.
 *
 * `noteMint` stamps `minted` on the live holder (2026-10-05 silent-death wave)
 * so the terminal row can answer "did this run ever show the operator a card?"
 * — the question whose unanswered NO left 2026-10-04's two runs invisible.
 */

import { mkdir, readFile, rename, stat, writeFile } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import { basename, dirname, join } from 'node:path';
import { randomBytes } from 'node:crypto';
import lockfile from 'proper-lockfile';
import { paHome } from '../../paths.js';
import { safeLockOptions } from '../safe-lock.js';
import { withBoundedQueue } from '../stall.js';
import { isProcessAlive } from '../../worker-pids.js';
import { getProcessSnapshot, type ProcessRecord } from '../../process-tree.js';
import { log } from '../log.js';

/** > the 20-min relogin watchdog + slack: a dead-pid record this old is stale
 *  regardless of what a pid-reuse accident says. */
export const RUN_MAX_AGE_MS = 45 * 60 * 1000;

const RUNS_KEEP = 50;
const LOCK_KEY = 'relogin-run-state';

export interface ReloginRunRecord {
  provider: string;
  pid: number;
  source: 'manual' | 'auto';
  started_at: string; // ISO
  ended_at?: string;
  status?: string; // ReloginStatus at finish
  request_id?: string;
  /** The URL the LIVE holder's current login child published (evergreen
   *  sign-in card, 2026-09-28 spec). A pasted code can only be redeemed by
   *  the child that generated the PKCE `code_verifier`, so a tap-time reader
   *  must read the URL belonging to the ALREADY-LIVE run — never one minted
   *  by a server-spawned child, which could never complete consent. */
  auth_url?: string;
  /** ISO stamp of the last `publishRunLink` write for this run. */
  link_rotated_at?: string;
  /** The triggering member when it is NOT the driver itself (2026-09-30
   *  credential-family wave): a family member's relogin request drives the
   *  driver's (agy's) run, and the terminal row must name who asked. Dropped
   *  when the requester IS the driver key. */
  requested_by?: string;
  /** Epoch-ms estimate of when the holder PROCESS started (now − uptime), so
   *  `verifyRunLive` can detect pid reuse even when the OS snapshot carries no
   *  usable cmdline: a snapshot `createdMs` far from this value means the pid
   *  now belongs to a different process. */
  holder_start_ms?: number;
  /** The holder minted at least one sign-in card (2026-10-05 silent-death
   *  wave). A run that reaches a terminal failure WITHOUT this stamp showed the
   *  operator nothing at all — the 2026-10-04 incident — so its absence on the
   *  terminal row is the load-bearing signal. Absence is never written as
   *  `false`. */
  minted?: boolean;
}

export interface RunState {
  active: Record<string, ReloginRunRecord>;
  runs: ReloginRunRecord[]; // pruned to last 50 on every write
  last_auto_spawn_at?: string;
}

export function reloginRunsPath(): string {
  return join(paHome(), 'auth', 'relogin-runs.json');
}

function emptyState(): RunState {
  return { active: {}, runs: [] };
}

function normalizeState(parsed: unknown): RunState {
  const state = emptyState();
  if (parsed !== null && typeof parsed === 'object' && !Array.isArray(parsed)) {
    const o = parsed as Record<string, unknown>;
    if (o.active !== null && typeof o.active === 'object' && !Array.isArray(o.active)) {
      state.active = o.active as Record<string, ReloginRunRecord>;
    }
    if (Array.isArray(o.runs)) {
      state.runs = o.runs.filter(
        (r): r is ReloginRunRecord => r !== null && typeof r === 'object'
      );
    }
    if (typeof o.last_auto_spawn_at === 'string') {
      state.last_auto_spawn_at = o.last_auto_spawn_at;
    }
  }
  return state;
}

async function ensureStateFile(path: string): Promise<void> {
  await mkdir(dirname(path), { recursive: true });
  // mode 0600, same as store.ts's atomicWriteSync: this file now parks a LIVE
  // OAuth authorization URL (publishRunLink), which is a bearer-grade secret
  // until it dies (~60 s). 0600 is a no-op on Windows (read-only bit only) —
  // it matters on the POSIX public mirror, where the mode is preserved
  // through the tmp+rename.
  await writeFile(path, JSON.stringify(emptyState()), { flag: 'wx', encoding: 'utf8', mode: 0o600 }).catch(
    (err: NodeJS.ErrnoException) => {
      if (err.code !== 'EEXIST') throw err;
    }
  );
}

/** Missing/corrupt file ⇒ empty state — never throws (T-B8). */
async function loadState(path: string): Promise<RunState> {
  try {
    return normalizeState(JSON.parse(await readFile(path, 'utf8')));
  } catch {
    return emptyState();
  }
}

async function saveState(path: string, state: RunState): Promise<void> {
  // Unique per-write tmp name (the rate-limits fix class — a fixed tmp path
  // races concurrent writers under Windows rename semantics). Mode 0600 for
  // the reason `ensureStateFile` documents: the file carries a live OAuth
  // URL, and rename preserves the tmp file's mode.
  const tmp = `${path}.${process.pid.toString(36)}-${randomBytes(3).toString('hex')}.tmp`;
  await writeFile(tmp, JSON.stringify(state, null, 2), { encoding: 'utf8', mode: 0o600 });
  await rename(tmp, path);
}

async function withRunStateLock<T>(fn: () => Promise<T>): Promise<T> {
  return withBoundedQueue(
    LOCK_KEY,
    async () => {
      const path = reloginRunsPath();
      await ensureStateFile(path);
      const release = await lockfile.lock(path, safeLockOptions(LOCK_KEY, { retries: 10, realpath: false }));
      try {
        return await fn();
      } finally {
        await release();
      }
    },
    { store: 'relogin-run-state', target: basename(reloginRunsPath()) }
  );
}

/** The single shared liveness predicate: the holder's pid is alive AND the
 *  run is younger than RUN_MAX_AGE_MS. Both `acquireRun` and the auto-trigger
 *  evaluate through here so the rule exists exactly once. */
export function isRunLive(
  rec: ReloginRunRecord | undefined,
  opts: { isAlive?: (pid: number) => boolean; now?: number } = {}
): boolean {
  if (!rec) return false;
  const alive = opts.isAlive ?? isProcessAlive;
  if (!alive(rec.pid)) return false;
  const started = Date.parse(rec.started_at);
  if (Number.isFinite(started) && (opts.now ?? Date.now()) - started > RUN_MAX_AGE_MS) return false;
  return true;
}

/**
 * A pid→process snapshot reader. Production resolves to `getProcessSnapshot`
 * (one OS query, TTL-cached); tests inject a synthetic map. Returns a
 * ReadonlyMap so consumers can never mutate the shared cache.
 */
export type RunSnapshotFn = () => Promise<ReadonlyMap<number, ProcessRecord>>;

/** AI-380 pid-reuse signature: a `pa auth relogin` child on a console host.
 *  The cmdline is authoritative on BOTH match and mismatch — the plan's bare
 *  `|relogin` alternative was dropped because it would match e.g. the
 *  `node --test relogin-…` test runner itself (spec deviation D8). */
const RELOGIN_CMDLINE_RE = /\bpa(?:\.js|\.cmd|\.bat)?\b[^\n]{0,160}\bauth\s+relogin\b/i;

/**
 * Second-stage liveness: `isRunLive` pre-filter, then a process-tree
 * snapshot cross-check (AI-380 — a Windows pid-reuse accident must not let
 * a dead run's record busy-block, nor let a live foreign process hold the
 * slot). Decision ladder:
 *
 *  1. `isRunLive` false (dead pid or past RUN_MAX_AGE_MS) → `false`.
 *  2. Snapshot throws, or the pid is absent from it → `true` (fail-open:
 *     no data never reaps — a kill-signal-0 truthy plus a torn/absent row
 *     is exactly the no-evidence case).
 *  3. Non-empty cmdline → the regex above decides, authoritatively both
 *     ways (Windows snapshots always carry cmdlines).
 *  4. Empty/absent cmdline (POSIX snapshot) → `createdMs` slack check:
 *     >120 s from `holder_start_ms` (when the record carries it), else
 *     >300 s from `started_at` → `false`; otherwise → `true`. An absent
 *     `createdMs` proves nothing — never excludes (the ProcessRecord
 *     contract).
 *
 * NEVER throws: every failure mode above fail-opens to the live answer,
 * because reaping a genuinely-live relogin child (whose PKCE verifier holds
 * the consent state) is the expensive mistake.
 */
export async function verifyRunLive(
  rec: ReloginRunRecord | undefined,
  opts: { isAlive?: (pid: number) => boolean; now?: number; snapshotFn?: RunSnapshotFn } = {}
): Promise<boolean> {
  try {
    if (!rec || !isRunLive(rec, opts)) return false;
    let snap: ReadonlyMap<number, ProcessRecord>;
    try {
      snap = await (opts.snapshotFn ?? getProcessSnapshot)();
    } catch {
      return true; // no snapshot data — fail open
    }
    const prec = snap.get(rec.pid);
    if (!prec) return true; // pid absent from the snapshot — fail open
    if (typeof prec.cmdline === 'string' && prec.cmdline.trim() !== '') {
      return RELOGIN_CMDLINE_RE.test(prec.cmdline);
    }
    // POSIX-shaped record: no usable cmdline — decide on process age.
    const created = prec.createdMs;
    if (rec.holder_start_ms !== undefined) {
      if (created !== undefined && Math.abs(created - rec.holder_start_ms) > 120_000) return false;
    } else {
      const started = Date.parse(rec.started_at);
      if (created !== undefined && Number.isFinite(started) && Math.abs(created - started) > 300_000) {
        return false;
      }
    }
    return true;
  } catch {
    return true;
  }
}

/**
 * Acquire the provider's run slot. A live `active[provider]` refuses
 * `{ok:false, reason:'busy', holder}` (warn-logged with the named holder);
 * a dead-or-stale record is REPLACED, never merged.
 *
 * A live-looking existing record is cross-checked with `verifyRunLive`
 * (AI-380): a snapshot whose cmdline is not a `pa auth relogin` child means
 * the pid was REUSED — the stale record is reaped (deleted + warn-logged)
 * and the acquire proceeds. The snapshot query runs INSIDE the lock on
 * purpose: the reap decision must be atomic with the write, and
 * `safeLockOptions`' retry budget tolerates the ~1 s hold.
 *
 * `requestedBy` names the triggering member when it is NOT the driver key
 * (`undefined` is not stored); `holder_start_ms` records when the holder
 * PROCESS started so `verifyRunLive` can detect later pid reuse.
 */
export async function acquireRun(
  provider: string,
  holder: { pid: number; source: 'manual' | 'auto' },
  opts: { isAlive?: (pid: number) => boolean; now?: number; requestedBy?: string; snapshotFn?: RunSnapshotFn } = {}
): Promise<{ ok: true } | { ok: false; reason: 'busy'; holder: ReloginRunRecord }> {
  const now = opts.now ?? Date.now();
  return withRunStateLock(async () => {
    const path = reloginRunsPath();
    const state = await loadState(path);
    const existing = state.active[provider];
    if (existing !== undefined) {
      const stillLive = await verifyRunLive(existing, opts);
      if (stillLive) {
        log('warn', 'relogin-run-state', `relogin run refused — ${provider} already held by pid ${existing.pid} (since ${existing.started_at})`, {
          provider,
          holder_pid: existing.pid,
          holder_started_at: existing.started_at,
          refused_pid: holder.pid,
        });
        return { ok: false as const, reason: 'busy' as const, holder: existing };
      }
      delete state.active[provider];
      log('warn', 'relogin-run-state', 'reaped stale relogin run record', {
        provider,
        dead_pid: existing.pid,
      });
    }
    const record: ReloginRunRecord = {
      provider,
      pid: holder.pid,
      source: holder.source,
      started_at: new Date(now).toISOString(),
      holder_start_ms: now - Math.round(process.uptime() * 1000),
    };
    if (opts.requestedBy !== undefined) record.requested_by = opts.requestedBy;
    state.active[provider] = record;
    await saveState(path, state);
    return { ok: true as const };
  });
}

/**
 * Append the terminal run record and release the slot. `active[provider]`
 * clears ONLY when its pid still matches — a foreign wedged record is left
 * for its own expiry path, but the run row is appended regardless (T-B6).
 *
 * `minted` rides the same holder-copy path as `holder_start_ms` (2026-10-05):
 * the terminal row is the only record anyone reads after the fact, so "this run
 * never showed a card" has to survive here.
 */
export async function finishRun(
  provider: string,
  pid: number,
  outcome: { status: string; request_id?: string }
): Promise<void> {
  await withRunStateLock(async () => {
    const path = reloginRunsPath();
    const state = await loadState(path);
    const held = state.active[provider];
    const isHolder = held !== undefined && held.pid === pid;
    const record: ReloginRunRecord = {
      provider,
      pid,
      source: isHolder ? held.source : 'manual',
      started_at: isHolder ? held.started_at : new Date().toISOString(),
      ended_at: new Date().toISOString(),
      status: outcome.status,
    };
    if (outcome.request_id !== undefined) record.request_id = outcome.request_id;
    if (isHolder) {
      // family-wave correlation: the terminal row the E2E greps carries the
      // triggering member and the holder's process-start estimate (D10).
      if (held.requested_by !== undefined) record.requested_by = held.requested_by;
      if (held.holder_start_ms !== undefined) record.holder_start_ms = held.holder_start_ms;
      if (held.minted !== undefined) record.minted = held.minted;
    }
    state.runs.push(record);
    if (state.runs.length > RUNS_KEEP) state.runs = state.runs.slice(-RUNS_KEEP);
    if (isHolder) delete state.active[provider];
    await saveState(path, state);
  });
}

/** Lock-free read (rate-limit loadState precedent) — diagnostics and the
 *  auto-trigger's dedup view. Writers always lock; readers see the last
 *  committed write. */
export async function readRunState(): Promise<RunState> {
  const path = reloginRunsPath();
  if (!existsSync(path)) return emptyState();
  return loadState(path);
}

/**
 * Publish the live holder's current authorization URL onto
 * `active[provider]` (evergreen sign-in card, 2026-09-28 spec). The phone
 * card's tap-time reader (`link-refresh.ts`) resolves the URL from HERE
 * rather than from the card's own `params.auth_url`, because the re-drive
 * loop kills the login child and spawns a fresh one whose PKCE verifier
 * invalidates every previously printed URL — the card survives, its link
 * does not.
 *
 * Holder-only, exactly like `finishRun`: the write lands ONLY when
 * `active[provider]` exists AND its pid is the publisher's. A foreign or
 * absent holder is a SILENT no-op — a run that has already been replaced or
 * finished must never have its dead URL handed to an operator.
 *
 * NEVER throws: a link that fails to publish is a card whose link goes
 * stale, which is a far smaller failure than a sign-in that dies because
 * its state write hiccuped.
 */
export async function publishRunLink(provider: string, pid: number, url: string): Promise<void> {
  try {
    await withRunStateLock(async () => {
      const path = reloginRunsPath();
      const state = await loadState(path);
      const held = state.active[provider];
      if (held === undefined || held.pid !== pid) return; // foreign/absent holder — no-op
      held.auth_url = url;
      held.link_rotated_at = new Date().toISOString();
      await saveState(path, state);
    });
  } catch {
    // publishing a link must never fail a sign-in
  }
}

/**
 * Clear the live holder's published `auth_url`/`link_rotated_at`
 * (2026-09-30 tap-gap: the re-drive loop must un-publish the previous
 * iteration's URL BEFORE spawning the next login child, whose fresh PKCE
 * verifier invalidates it — a reader tapping in between must never be
 * handed a dead link). Structural sibling of `publishRunLink`:
 *
 * Holder-only (`active[provider]`'s pid must match), saves only when it
 * actually changed something, and NEVER throws — the next iteration
 * proceeds regardless of whether the un-publish landed.
 */
export async function clearRunLink(provider: string, pid: number): Promise<void> {
  try {
    await withRunStateLock(async () => {
      const path = reloginRunsPath();
      const state = await loadState(path);
      const held = state.active[provider];
      if (held === undefined || held.pid !== pid) return; // foreign/absent holder — no-op
      if (held.auth_url === undefined && held.link_rotated_at === undefined) return; // nothing published — no rewrite
      delete held.auth_url;
      delete held.link_rotated_at;
      await saveState(path, state);
    });
  } catch {
    // un-publishing a link must never fail the re-drive
  }
}

/**
 * Stamp `minted` on the live holder (2026-10-05 silent-death wave). A successful
 * card mint is the ONLY evidence the operator ever saw anything: 2026-10-04's two
 * auto runs printed no OAuth URL, so no card, no push, and the sole trace was a
 * `failed` row nobody reads. This stamp is what turns "the run died" into
 * "the run died having shown the operator nothing".
 *
 * Holder-only and NEVER throws, exactly like `publishRunLink`/`clearRunLink`: a
 * foreign or already-finished holder is a silent no-op (a replaced run must never
 * stamp the record that replaced it), and a state write that hiccups is a lost
 * annotation, never a failed sign-in. Saves only when it actually changes
 * something, so repeated mints inside one run (the re-drive loop rotates the ONE
 * card) do not rewrite the file.
 */
export async function noteMint(provider: string, pid: number): Promise<void> {
  try {
    await withRunStateLock(async () => {
      const path = reloginRunsPath();
      const state = await loadState(path);
      const held = state.active[provider];
      if (held === undefined || held.pid !== pid) return; // foreign/absent holder — no-op
      if (held.minted === true) return; // already stamped — no rewrite
      held.minted = true;
      await saveState(path, state);
    });
  } catch {
    // annotating a run must never fail the mint that produced the card
  }
}

/**
 * Stamp the auto-spawn spacing mark (AUTO_SPACING_MS counts from this).
 * Called BEFORE the detached spawn: `active` is seeded by the spawned
 * child's own acquireRun, never here — a half-record with an unknown pid
 * would busy-block the real child (spec §2f note). The pid argument is
 * accepted for signature parity only and is not persisted.
 */
export async function noteAutoSpawn(_provider: string, _pid: number | undefined): Promise<void> {
  await withRunStateLock(async () => {
    const path = reloginRunsPath();
    const state = await loadState(path);
    state.last_auto_spawn_at = new Date().toISOString();
    await saveState(path, state);
  });
}
