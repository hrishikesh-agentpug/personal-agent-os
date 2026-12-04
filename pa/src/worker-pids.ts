import { writeFile, readFile, readdir, unlink, mkdir, rename, stat } from 'fs/promises';
import { join } from 'path';
import { paHome } from './paths.js';
import { killProcessTree, getProcessSnapshot } from './process-tree.js';
import type { ProcessRecord } from './process-tree.js';
import { log } from './lib/log.js';
import { isSupervisorCmdline, isVerifiedWorkerCmdline } from './lib/worker-liveness.js';

export interface WorkerPidEntry {
  pid: number;
  spawnedBy: number;   // PID of the process that spawned this worker (bot or catchup)
  worker: string;
  skill: string;
  /** Identity of THIS dispatch, not of the lane. `skill` is a RESOURCE and a
   * bare topic resource is reused by every message in that topic, so a kill
   * that matches on `skill` alone can take down an unrelated dispatch that
   * started after the intended one ended. The worker carries the same value
   * in PA_WORKER_DISPATCH_ID, so any consumer that recorded it can prove the
   * registry still holds the dispatch it meant before acting. */
  dispatchId?: string;
  startedAt: string;
  /** Live descendant PIDs, refreshed each executeWorker heartbeat. Needed because
   * `pid` is the shell wrapper (spawn shell:true) — the wrapper can die with the
   * spawner while the real CLI child keeps running (observed 2026-07-04: cmd
   * wrapper 35304 dead, claude 27220 alive → reaper false-negatived liveness). */
  descendants?: number[];
  /** AI-114: ISO deadline (set via RunOptions.harvestWindowMs at registration
   * time) protecting this entry from cleanupOrphanedWorkers even when the
   * spawner has died, as long as a tracked pid is still alive — lets a
   * crashed-instance dispatch finish so its reply can be harvested instead of
   * being killed by the next per-minute `pa catchup` sweep. */
  harvestUntil?: string;
  /** ISO time of the FIRST re-adoption by a new supervisor (adoptOrphanedWorkers).
   * Presence marks the entry as adopted: its `spawnedBy` is then the adopter,
   * and cleanupOrphanedWorkers stops trusting that live spawner once the
   * adoption lapses (no tracked pid alive, or past ADOPTED_WORKER_MAX_AGE_MS). */
  adoptedAt?: string;
  /** Path to the tee-captured stdout file for this dispatch (set by
   * worker-exec for agy only; undefined for all other workers and when
   * AGY_TEE_OUT was externally set). Read by the orphan reaper to recover
   * sessionless workers' replies. */
  teePath?: string;
  /** Epoch-ms of the last executor heartbeat, stamped by listWorkerPids from
   * the entry file's mtime — NOT persisted in the JSON. The file is
   * atomically rewritten at spawn (addWorkerPid) and on every executeWorker
   * heartbeat (updateWorkerPidDescendants, 30 s cadence), so its mtime IS
   * the executor's liveness clock. Consumers deciding kill/replay semantics
   * use it to tell "alive and supervised" from "processes linger but nobody
   * is driving" (2026-09-14 AI-221 incident: a healthy streaming run was
   * killed off ledger-telemetry staleness alone). Absent on stat failure —
   * treat as stale. */
  heartbeatAt?: number;
  /** Member-tenant dispatch identity (member ancestry fence, 2026-11-23):
   * stamped from the spawn env's PA_WORKER_TENANT_ROLE / PA_VOICE_INBOX_TENANT
   * so a script can prove it descends from a member worker even with its own
   * env stripped. Omitted for operator / unset-role dispatches. */
  tenantRole?: string;
  tenantId?: string;
}

function pidsDir(): string {
  return join(paHome(), 'worker-pids');
}

export async function addWorkerPid(entry: WorkerPidEntry): Promise<void> {
  const dir = pidsDir();
  await mkdir(dir, { recursive: true });
  const tmp = join(dir, `${entry.pid}.json.tmp`);
  const target = join(dir, `${entry.pid}.json`);
  await writeFile(tmp, JSON.stringify(entry), 'utf8');
  await rename(tmp, target);
  // Note: `.json.tmp` files left on crash are ignored by cleanupOrphanedWorkers
  // because the filter `file.endsWith('.json')` skips files ending in `.tmp`.
}

/**
 * Refresh the live-descendants list on a registered worker's pid file.
 * Best-effort: called from executeWorker's heartbeat so a crash leaves the
 * last-known worker tree on disk for the orphan reaper's liveness check.
 */
export async function updateWorkerPidDescendants(pid: number, descendants: number[]): Promise<void> {
  const target = join(pidsDir(), `${pid}.json`);
  try {
    const entry: WorkerPidEntry = JSON.parse(await readFile(target, 'utf8'));
    entry.descendants = descendants;
    const tmp = join(pidsDir(), `${pid}.json.tmp`);
    await writeFile(tmp, JSON.stringify(entry), 'utf8');
    await rename(tmp, target);
  } catch (err: unknown) {
    // ENOENT (entry already removed — worker finished) is normal and silent.
    // Anything else is the write that *creates* the data /stop depends on
    // (AI-112) — a silent failure here reproduces the same bug by a different
    // route, so it must be logged, not swallowed.
    if ((err as NodeJS.ErrnoException)?.code !== 'ENOENT') {
      log('warn', 'worker-pids', 'Failed to update worker pid descendants', { pid, error: String(err) });
    }
  }
}

export async function removeWorkerPid(pid: number): Promise<void> {
  try {
    await unlink(join(pidsDir(), `${pid}.json`));
  } catch (err: unknown) {
    // ENOENT means already deleted — normal and silent. Anything else is
    // logged rather than swallowed (AI-112); other errors are still handled
    // by startup cleanup as a backstop.
    if ((err as NodeJS.ErrnoException)?.code !== 'ENOENT') {
      log('warn', 'worker-pids', 'Failed to remove worker pid entry', { pid, error: String(err) });
    }
  }
}

export function isProcessAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (err: unknown) {
    // EPERM = process exists but we lack permission → treat as alive
    // ESRCH = process does not exist → treat as dead
    return (err as NodeJS.ErrnoException).code === 'EPERM';
  }
}

/** All currently registered worker PID entries (corrupt files skipped). */
export async function listWorkerPids(): Promise<WorkerPidEntry[]> {
  const dir = pidsDir();
  let files: string[];
  try {
    files = await readdir(dir);
  } catch {
    return [];
  }
  const entries: WorkerPidEntry[] = [];
  for (const file of files) {
    if (!file.endsWith('.json')) continue;
    try {
      const entry = JSON.parse(await readFile(join(dir, file), 'utf8')) as WorkerPidEntry;
      try {
        entry.heartbeatAt = (await stat(join(dir, file))).mtimeMs;
      } catch {
        /* absent → stale */
      }
      entries.push(entry);
    } catch {
      /* corrupt file — cleanupOrphanedWorkers handles removal */
    }
  }
  return entries;
}

/** How long a `.json.tmp` may linger before it's treated as a crash artifact.
 * A live write→rename replaces it in ~1ms, so anything older is orphaned. */
const TMP_STALE_MS = 5 * 60 * 1000;

/**
 * Reap orphaned `<pid>.json.tmp` files left when a spawner crashed between the
 * write and the rename in addWorkerPid/updateWorkerPidDescendants. These are
 * structurally invisible to the `.json` reaping paths (the `endsWith('.json')`
 * filter skips them), so without this they accumulate forever. Returns count removed.
 */
export async function reapStaleWorkerPidTmps(): Promise<number> {
  const dir = pidsDir();
  let files: string[];
  try {
    files = await readdir(dir);
  } catch {
    return 0;
  }
  const now = Date.now();
  let removed = 0;
  for (const file of files) {
    if (!file.endsWith('.json.tmp')) continue;
    const fp = join(dir, file);
    try {
      const s = await stat(fp);
      if (now - s.mtimeMs > TMP_STALE_MS) {
        await unlink(fp);
        removed++; // count only files actually removed
      }
    } catch {
      /* already gone or undeletable — either way, not removed by us */
    }
  }
  return removed;
}

/** Hard bound on a re-adopted worker's life, measured from its `startedAt`.
 *  Adoption replaces the dead spawner with a live one, which removes the
 *  50-min harvestUntil kill that used to bound an orphan; without a bound a
 *  genuinely hung worker (or a recycled pid mistaken for one) would be kept
 *  "supervised" for as long as the bot lives. 2 h = twice the executor's own
 *  absolute run timeout (DEFAULT_TIMEOUT, 1 h) and the same horizon
 *  topic-tasks treats a heartbeat as supervised. Past it adoption stops and
 *  cleanupOrphanedWorkers treats the entry as an orphan again. */
export const ADOPTED_WORKER_MAX_AGE_MS = 2 * 60 * 60 * 1000;

/** The orphan HARVEST window the dispatch lanes grant a worker whose spawner
 *  died — pa-side mirror of the bot's ORPHAN_HARVEST_WINDOW_MS
 *  (projects/telegram-bot/src/task-executor.ts). pa cannot import the bot
 *  (the bot imports pa/dist), so the mirror is structural BY NECESSITY, not
 *  by accident: if the bot's window is ever tuned, this is the one number
 *  here that must move with it, and the re-arm below derives from it rather
 *  than restating a second independent 50-minute literal. */
const ORPHAN_HARVEST_WINDOW_MS = 50 * 60 * 1000;

/** WP-7 (2026-11-14, vi-9af0f04e5658): adoption RE-ARMS the entry's harvest
 *  window to this long past the FIRST adoption, so a legitimately adopted
 *  live-wrapper orphan gets a full fresh window (its original one may be
 *  nearly spent — an expired window must never instantly kill a just-adopted
 *  live run) while the adopter's per-round re-adoption never silently extends
 *  it. cleanupOrphanedWorkers enforces expiry for adopted entries too.
 *  DERIVES from ORPHAN_HARVEST_WINDOW_MS: the re-arm exists to grant a fresh
 *  window of the SAME length the dispatch stamped at registration — any other
 *  value would give adopted entries a different orphan budget than the one
 *  the dispatcher itself uses (deep-recheck F7, 2026-11-14). */
export const ADOPTION_HARVEST_REARM_MS = ORPHAN_HARVEST_WINDOW_MS;

/** The wrapper pid is created BEFORE its entry is registered, so a process
 *  holding `entry.pid` that was created later than `startedAt` + this slack
 *  is a recycled pid, not the worker. */
const WRAPPER_CREATED_SLACK_MS = 2 * 60 * 1000;

/** Tracked pids (wrapper + recorded descendants) that are alive AND plausibly
 *  still the worker's own: a recycled wrapper pid (created well after
 *  startedAt) or a pre-start phantom descendant (AI-328) does not count.
 *  Missing snapshot / createdMs proves nothing and never excludes.
 *  Supervisor exclusion (2026-11-11 incident): any pid in `opts.supervisorPids`
 *  (the adopter/spawner) and any pid whose snapshot cmdline is supervisor-shaped
 *  NEVER counts — Windows pid recycling can put the new bot's own pid inside a
 *  stale entry's descendants, and a supervisor is not a live worker.
 *  `opts.requireVerifiedWorker` (adoption): a DESCENDANT pid additionally needs
 *  a worker-executable cmdline (WORKER_IMAGE_RE, shells/system images excluded);
 *  a pid with no snapshot record does not count in this mode. `entry.pid` itself
 *  keeps today's rules — it is the shell wrapper, trusted by registration. */
function liveTrackedPids(
  entry: WorkerPidEntry,
  snapshot: ReadonlyMap<number, ProcessRecord> | null,
  opts?: { supervisorPids?: readonly number[]; requireVerifiedWorker?: boolean }
): number[] {
  const startedMs = Date.parse(entry.startedAt);
  const supervisors = new Set<number>(opts?.supervisorPids ?? []);
  const requireVerified = opts?.requireVerifiedWorker === true;
  return [entry.pid, ...(entry.descendants ?? [])].filter((pid) => {
    if (supervisors.has(pid)) return false;
    if (!isProcessAlive(pid)) return false;
    const rec = snapshot?.get(pid);
    if (isSupervisorCmdline(rec?.cmdline)) return false;
    if (requireVerified && pid !== entry.pid && !isVerifiedWorkerCmdline(rec?.cmdline)) return false;
    const created = rec?.createdMs;
    if (created === undefined || Number.isNaN(startedMs)) return true;
    if (created < startedMs - 5_000) return false;
    if (pid === entry.pid && created > startedMs + WRAPPER_CREATED_SLACK_MS) return false;
    return true;
  });
}

/**
 * Re-adoption (2026-11-09, vi-7122501dee84): hand a live worker whose spawner
 * died (a bot restart) to a new supervisor. Workers are detached and survive
 * `pa bot restart` by design, but the registry entry the dead bot left behind
 * reads as "orphaned and unsupervised" to two killers: `cleanupOrphanedWorkers`
 * (spawnedBy dead + harvestUntil expired -> kill) and the voice-inbox fallback
 * job (the entry file's mtime is the executor-heartbeat clock; 5 min stale +
 * a 20-min-old task row -> kill-before-replay and re-send). Adoption rewrites
 * the entry with `spawnedBy` = the adopter (alive -> the orphan sweep skips it)
 * and a fresh mtime (the heartbeat clock). The caller (the bot's thread-reaper)
 * repeats it every round while the worker lives; if the adopter itself dies
 * the entry orphans again and the next bot adopts it.
 *
 * Matches by registry `skill` (the lane resource) and, when given, by
 * `dispatchId` (a resource is reused by later dispatches; never adopt one the
 * record does not own). Only entries with a live tracked pid whose recorded
 * spawner is DEAD (or is already the adopter) are touched - a live foreign
 * supervisor keeps its worker. Adoption is BOUNDED: an entry older than
 * ADOPTED_WORKER_MAX_AGE_MS is never adopted/refreshed, and
 * cleanupOrphanedWorkers reaps adopted entries past that age or with no live
 * tracked pid (the adopter is not the worker's executor, so nobody else
 * removes the entry when the worker exits). Returns the number adopted.
 */
export async function adoptOrphanedWorkers(
  resource: string,
  opts: {
    adopterPid?: number;
    dispatchId?: string;
    now?: number;
    snapshot?: ReadonlyMap<number, ProcessRecord>;
  } = {}
): Promise<number> {
  const adopterPid = opts.adopterPid ?? process.pid;
  const now = opts.now ?? Date.now();
  const dir = pidsDir();
  let files: string[];
  try {
    files = await readdir(dir);
  } catch {
    return 0;
  }
  // Lazily fetched once per call (cached 300 ms by process-tree); null = unavailable.
  let snapshot: ReadonlyMap<number, ProcessRecord> | null | undefined = opts.snapshot;
  let adopted = 0;
  for (const file of files) {
    if (!file.endsWith('.json')) continue;
    try {
      const target = join(dir, file);
      const entry: WorkerPidEntry = JSON.parse(await readFile(target, 'utf8'));
      if (entry.skill !== resource) continue;
      if (opts.dispatchId !== undefined && entry.dispatchId !== opts.dispatchId) continue;
      if (entry.spawnedBy !== adopterPid && isProcessAlive(entry.spawnedBy)) continue; // a live supervisor owns it
      const startedMs = Date.parse(entry.startedAt);
      if (!Number.isNaN(startedMs) && now - startedMs > ADOPTED_WORKER_MAX_AGE_MS) continue; // bounded: no eternal adoption
      if (snapshot === undefined) snapshot = await getProcessSnapshot().catch(() => null);
      // Verified-worker liveness (2026-11-11 incident): exclude the adopter's
      // own pid and any supervisor-shaped process; descendants must be a
      // worker-executable image. An entry whose only "live" tracked pid is the
      // adopter itself, the new bot, or a shell-survivor is NOT adoptable —
      // adoption needs a live WORKER to supervise, not a supervisor wearing
      // the entry's descendants list (the ~50-minute phantom dispatch lock).
      if (liveTrackedPids(entry, snapshot, { supervisorPids: [adopterPid], requireVerifiedWorker: true }).length === 0) continue; // nothing to supervise
      // WP-7 (2026-11-14, vi-9af0f04e5658): adoption is LIVE worker evidence
      // only when the entry's wrapper pid is still alive. A dead wrapper with
      // a live CLI descendant is an output-dead orphan — the descendant is
      // blocked on its dead sub-pipes and emits nothing, so re-adopting it
      // every round kept a zombie holding the lane for 57 minutes (187
      // adoption events) while every deadline treated it as live evidence.
      // Refuse WITHOUT rewriting: the entry stays in the orphan pool where
      // cleanupOrphanedWorkers' harvest-expiry kill and the fallback job's
      // staleness arm own it — the lane re-dispatch arm takes over.
      if (!isProcessAlive(entry.pid)) {
        log('info', 'worker-pids', 'Skipping dead-wrapper orphaned worker — recorded as dead-run evidence', {
          resource, pid: entry.pid, worker: entry.worker, skill: entry.skill,
        });
        continue;
      }
      // WP-7 fix 2: the harvest window may be re-armed by a NEW adoption
      // (first adoption only); the same supervisor's per-round re-adoption
      // never silently extends it.
      const firstAdoption = entry.adoptedAt === undefined;
      const tmp = join(dir, `${entry.pid}.json.tmp`);
      await writeFile(
        tmp,
        JSON.stringify({
          ...entry,
          spawnedBy: adopterPid,
          adoptedAt: entry.adoptedAt ?? new Date(now).toISOString(),
          ...(firstAdoption ? { harvestUntil: new Date(now + ADOPTION_HARVEST_REARM_MS).toISOString() } : {}),
        }),
        'utf8'
      );
      await rename(tmp, target); // fresh mtime = the supervision heartbeat
      adopted++;
    } catch {
      /* unreadable/racing entry: best-effort, never throws into the reaper */
    }
  }
  if (adopted > 0) {
    log('info', 'worker-pids', 'Adopted live orphaned worker(s) after a spawner restart', { resource, adopterPid, adopted });
  }
  return adopted;
}

/**
 * Kill workers whose spawner died. `excludeSkills` protects entries (by their
 * `skill`/resource key) from both the kill and the registry removal — used by
 * the bot's orphan-dispatch reaper (AI-095), which wants crashed-instance
 * dispatch workers to finish so their reply can be harvested, not killed.
 *
 * Orphaned entries without recorded descendants now attempt to find unrecorded
 * children from the OS process tree (parentPid + createdMs vs startedAt guard).
 * Discovered live children are killed; only when no children are found does the
 * entry get removed. The "structurally-unfixable leak window" paragraph now
 * describes only the snapshot-unavailable fallback where the old remove-
 * behavior applies.
 */
export async function cleanupOrphanedWorkers(
  excludeSkills?: Set<string>,
  opts?: { now?: number; snapshot?: ReadonlyMap<number, ProcessRecord> }
): Promise<number> {
  const dir = pidsDir();
  let files: string[];
  try {
    files = await readdir(dir);
  } catch {
    return 0; // No dir = no orphans
  }

  const now = opts?.now ?? Date.now();
  // Lazily fetched on first survivors-bearing entry — one OS query for the
  // whole sweep, skipped entirely when nothing needs killing.
  let snapshot: ReadonlyMap<number, ProcessRecord> | null | undefined;
  let killed = 0;
  for (const file of files) {
    if (!file.endsWith('.json')) continue;  // skips .json.tmp crash artifacts
    try {
      const raw = await readFile(join(dir, file), 'utf8');
      const entry: WorkerPidEntry = JSON.parse(raw);
      if (excludeSkills?.has(entry.skill)) continue; // reaper-protected (AI-095)
      // Only act if the spawning process is dead. If the spawner is alive, the
      // worker is still actively managed — leave the file alone so it can be
      // cleaned up when the spawner eventually exits normally or crashes.
      // An ADOPTED entry's live spawner is not its executor (adoptOrphanedWorkers),
      // so it never removes the entry when the worker exits and is no bound on
      // a hung worker: once no tracked pid is alive, or the worker is past
      // ADOPTED_WORKER_MAX_AGE_MS, the entry is an orphan again.
      const adoptStartedMs = Date.parse(entry.startedAt);
      let adoptionLapsed = false;
      let adoptedHarvestExpired = false;
      if (entry.adoptedAt !== undefined && isProcessAlive(entry.spawnedBy)) {
        // Verified liveness for adopted entries (2026-11-11 incident): the
        // adopter itself (entry.spawnedBy) and any supervisor-shaped pid never
        // count as the worker; when the wrapper is dead only a verified-worker
        // descendant keeps the entry. Snapshot unavailable/empty → fall back
        // to today's raw isProcessAlive check, but the adopter-pid exclusion
        // still applies (a pid comparison needs no snapshot — the incident's
        // phantom clears even blind).
        if (snapshot === undefined) snapshot = opts?.snapshot ?? (await getProcessSnapshot(undefined, true).catch(() => null));
        const blind = !snapshot || snapshot.size === 0;
        const adoptedAlive = blind
          ? [entry.pid, ...(entry.descendants ?? [])].some((pid) => pid !== entry.spawnedBy && isProcessAlive(pid))
          : liveTrackedPids(entry, snapshot, { supervisorPids: [entry.spawnedBy], requireVerifiedWorker: true }).length > 0;
        if (!adoptedAlive) {
          // The adopted worker exited (or its only "live" pid was the
          // supervisor): just drop the leftover entry (no child hunt - a dead
          // wrapper pid may already belong to someone else).
          await unlink(join(dir, file)).catch(() => {});
          continue;
        }
        adoptionLapsed = !Number.isNaN(adoptStartedMs) && now - adoptStartedMs > ADOPTED_WORKER_MAX_AGE_MS;
        // WP-7 fix 2 (2026-11-14, vi-9af0f04e5658): the harvest window binds
        // adopted entries too. First adoption re-armed it
        // (ADOPTION_HARVEST_REARM_MS); once past, the per-round re-adoption
        // must not keep the entry out of the kill — past the window the
        // survivors are killed (membership-verified below) and the lane's
        // re-dispatch arm takes over. Entries with no harvestUntil fail open
        // to the age cap above.
        const adoptedHarvest = entry.harvestUntil ? Date.parse(entry.harvestUntil) : NaN;
        adoptedHarvestExpired = !Number.isNaN(adoptedHarvest) && adoptedHarvest <= now;
      }
      if (!isProcessAlive(entry.spawnedBy) || adoptionLapsed || adoptedHarvestExpired) {
        // Check descendants too, not just the shell wrapper: the wrapper can die
        // while its CLI child lives (2026-07-04), and taskkill /T on a dead pid
        // reaches nothing. A dead intermediate also breaks taskkill's tree walk
        // even when the wrapper is alive, so kill each surviving pid's subtree
        // individually rather than relying on one walk from the wrapper.
        const survivors = [entry.pid, ...(entry.descendants ?? [])].filter(isProcessAlive);

        // Stale-PPID guard (AI-328): `descendants` was enumerated while the
        // worker lived, but Windows ParentProcessId is immutable — pid reuse
        // can mis-attribute foreign/system processes into the persisted list
        // (observed: svchost/services in a 211-pid descendant set). A process
        // created BEFORE this worker's startedAt cannot be its descendant —
        // exclude those from the kill set. The registry entry stays the
        // membership authority (no ancestry re-walk here): the recorded
        // descendants were verified by their own spawner's enumeration, and
        // post-hoc ancestry is ambiguous once intermediates die. Snapshot
        // unavailable/empty → kill survivors as before (degraded > blind).
        let killable = survivors;
        if (survivors.length > 0) {
          if (snapshot === undefined) {
            snapshot = opts?.snapshot ?? (await getProcessSnapshot(undefined, true).catch(() => null));
          }
          if (snapshot && snapshot.size > 0) {
            const notBefore = Date.parse(entry.startedAt) - 5_000;
            killable = survivors.filter(pid => {
              const rec = snapshot!.get(pid);
              // Recycled wrapper pid: the wrapper is created before its entry
              // is registered, so one created well AFTER startedAt is not it.
              if (pid === entry.pid && rec?.createdMs !== undefined && rec.createdMs > notBefore + 5_000 + WRAPPER_CREATED_SLACK_MS) {
                log('warn', 'worker-pids', 'Skipping recycled wrapper pid in orphan reap (created after worker start)', {
                  pid, worker: entry.worker, skill: entry.skill,
                });
                return false;
              }
              if (rec?.createdMs !== undefined && rec.createdMs < notBefore) {
                log('warn', 'worker-pids', 'Skipping stale-PPID phantom in orphan reap (predates worker start)', {
                  pid, entryPid: entry.pid, worker: entry.worker, skill: entry.skill,
                });
                return false;
              }
              return true;
            });
          }
        }

        // AI-114: a caller may have stamped a harvest deadline (RunOptions'
        // harvestWindowMs) so a still-replying dispatch survives the periodic
        // `pa catchup` sweep (which runs every 60s with no excludeSkills of
        // its own). Corrupt/expired/no-survivors all fail closed to today's
        // behavior — only a valid future deadline with a live survivor
        // protects the entry, and only until the deadline or until every
        // known pid is confirmed dead, whichever comes first.
        const harvestDeadline = entry.harvestUntil ? Date.parse(entry.harvestUntil) : NaN;
        if (!Number.isNaN(harvestDeadline) && harvestDeadline > now && survivors.length > 0) {
          log('info', 'worker-pids', 'Skipping orphaned worker within harvest window', {
            pid: entry.pid, worker: entry.worker, skill: entry.skill,
            harvestUntil: entry.harvestUntil, survivors,
          });
          continue;
        }

        if (killable.length > 0) {
          log('warn', 'worker-pids', 'Killing orphaned worker', {
            pid: entry.pid, worker: entry.worker, skill: entry.skill,
            spawnedBy: entry.spawnedBy, survivors: killable,
          });
          for (const pid of killable) killProcessTree(pid);
          killed++;
        }

        // When descendants were never recorded, try to find unrecorded children
        // from the OS process tree before falling back to entry removal.
        if (entry.descendants === undefined) {
          // Attempt to fetch the snapshot if not already available; the
          // no-descendants branch now gets a chance to request it too.
          if (snapshot === undefined || snapshot === null) {
            snapshot = opts?.snapshot ?? (await getProcessSnapshot(undefined, true).catch(() => null));
          }
          let childKilled = false;
          if (snapshot && snapshot.size > 0) {
            const notBefore = Date.parse(entry.startedAt) - 5_000;
            const childPids: number[] = [];
            for (const [pid, rec] of snapshot) {
              if (rec.parentPid === entry.pid && isProcessAlive(pid) &&
                  (rec.createdMs === undefined || rec.createdMs >= notBefore)) {
                childPids.push(pid);
              }
            }
            if (childPids.length > 0) {
              childKilled = true;
              log('warn', 'worker-pids', 'Killing unrecorded orphan child (spawner died before first heartbeat)', {
                pid: entry.pid, childPids, worker: entry.worker, skill: entry.skill,
              });
              for (const pid of childPids) killProcessTree(pid);
              killed++;
            }
          }
          // When children were found, skip the "possible leaked CLI child" log
          // (it would be a lie — the child was found and killed).
          if (!childKilled) {
            const ageMs = now - Date.parse(entry.startedAt);
            if (!Number.isNaN(ageMs) && ageMs >= 0 && ageMs < 30_000) {
              log('warn', 'worker-pids', 'Removing worker-pid entry with no recorded descendants — possible leaked CLI child', {
                pid: entry.pid, worker: entry.worker, skill: entry.skill, startedAt: entry.startedAt,
              });
            }
          }
        }
        // Spawner is dead — remove the file whether or not the worker was alive
        await unlink(join(dir, file)).catch(() => {});
      }
      // If spawner is alive: skip this file entirely (worker is still managed)
    } catch {
      // Corrupt file — remove it unconditionally
      await unlink(join(dir, file)).catch(() => {});
    }
  }

  const tmpReaped = await reapStaleWorkerPidTmps();

  if (killed > 0 || tmpReaped > 0) {
    log('info', 'worker-pids', `Cleaned up ${killed} orphaned worker(s), ${tmpReaped} stale tmp file(s)`);
  }
  return killed;
}
