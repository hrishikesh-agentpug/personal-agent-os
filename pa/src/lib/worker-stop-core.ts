/**
 * worker-stop-core (channel wave W2, 2026-09-26) — the pa-side home of
 * `stopWorkerByResource`, extracted verbatim from the telegram bot's
 * `worker-stop.ts:115-151` (+ its `StopDeps`). Any process that dispatches
 * pa workers on `skill`-keyed resources (the bot, the voice-inbox channel
 * engine's pwa lanes) needs the same kill-by-resource primitive; the marker
 * bookkeeping (`markTopicStopped`/`STOP_MARKER_TTL_MS`), `stopTopicWorkers`,
 * `stopThreadWorker` and /stop|/steer command parsing stay bot-side — the
 * bot's `worker-stop.ts` re-exports this core.
 *
 * AI-328 fix (2026-10-23, wp-risk4 R2): before killing, pids are verified
 * against the process snapshot using `partitionVerifiedTreeMembers` so a
 * reused pid (created before the worker's startedAt) is never killed.
 */
import { listWorkerPids, removeWorkerPid, isProcessAlive } from '../worker-pids.js';
import { killProcessTree, getProcessSnapshot, partitionVerifiedTreeMembers } from '../process-tree.js';
import { logger } from './log.js';
import type { WorkerPidEntry } from '../worker-pids.js';
import type { ProcessRecord } from '../process-tree.js';

export interface StopDeps {
  list: typeof listWorkerPids;
  alive: (pid: number) => boolean;
  kill: (pid: number) => void;
  removeEntry: (pid: number) => Promise<void>;
  /** AI-328 verification source. The default deps use the shared process
   *  snapshot. A caller-built deps object WITHOUT this field skips the
   *  membership verification (legacy alive-filter kill) — injected test deps
   *  carry fake pids that a real OS snapshot can never contain. Every
   *  production caller passes the default deps. */
  snapshot?: () => Promise<ReadonlyMap<number, ProcessRecord>>;
}

const defaultDeps: StopDeps = {
  list: listWorkerPids,
  alive: isProcessAlive,
  kill: killProcessTree,
  removeEntry: removeWorkerPid,
  snapshot: getProcessSnapshot,
};

/**
 * Kill every live worker (wrapper + descendants) registered under EXACTLY this
 * worker-pids `skill` key. Exact equality, never a prefix: `topic-<key>`,
 * `topic-<key>-th<n>`, `pwa-<key>-th<n>`, task-lane resources and every
 * unrelated dispatch are structurally unreachable from one another. Returns
 * the number of PIDs killed; 0 means nothing was registered.
 *
 * `expectedDispatchId`, when given, additionally requires the registered
 * entry's `dispatchId` to match (WP-5 D12): a `skill` names a LANE, and a bare
 * topic resource is reused by every message in that topic, so a caller that
 * knows WHICH dispatch it meant must be able to prove the registry still
 * holds that exact dispatch before this kills anything. Omitting it keeps
 * today's behaviour (a thread resource is already one-per-dispatch).
 *
 * Before killing, each pid is verified via `partitionVerifiedTreeMembers`
 * (createdMs ≥ startedAt − 5s AND no live ancestor outside the tracked family)
 * to prevent pid-reuse mis-attribution (AI-328).
 */
export async function stopWorkerByResource(
  resource: string,
  deps: StopDeps = defaultDeps,
  expectedDispatchId?: string,
): Promise<number> {
  if (resource === '') return 0;
  let killed = 0;
  let entries: WorkerPidEntry[];
  try {
    entries = await deps.list();
  } catch {
    return 0;
  }
  for (const entry of entries) {
    if (entry.skill !== resource) continue;
    // WP-5 D12. `skill` names a LANE. A bare topic resource is reused by every
    // message in that topic, so a caller that recorded WHICH dispatch it meant
    // must be able to prove the registry still holds that dispatch — otherwise
    // this kill lands on a stranger's worker. A caller that passes no id keeps
    // today's behaviour (a thread resource is already one-per-dispatch).
    if (expectedDispatchId !== undefined && entry.dispatchId !== expectedDispatchId) continue;
    const pids = [entry.pid, ...(entry.descendants ?? [])];
    // AI-328: verify pids against the process snapshot before killing.
    // A process created before the worker's startedAt cannot be its descendant.
    // The snapshot is fetched once per resource if needed.
    let snapshot: ReadonlyMap<number, ProcessRecord> | undefined;
    const alivePids = pids.filter(deps.alive);
    if (alivePids.length > 0 && deps.snapshot !== undefined) {
      try {
        snapshot = await deps.snapshot();
      } catch {
        snapshot = undefined;
      }
    }
    let killable = alivePids;
    if (snapshot !== undefined && snapshot.size > 0 && alivePids.length > 0) {
      // The family is EVERY registered pid, dead ones included: a live
      // grandchild whose intermediate parent already exited must still verify
      // (its walk ends at a dead in-family ancestor). An alive-only family
      // rejects it as foreign and leaves the orphan running.
      const trackedPids = new Set(pids);
      const notBeforeMs = Date.parse(entry.startedAt) - 5_000;
      const { verified } = partitionVerifiedTreeMembers(
        alivePids,
        entry.pid,
        trackedPids,
        snapshot,
        notBeforeMs
      );
      killable = verified;
      if (verified.length < alivePids.length) {
        logger.warn('worker-stop', 'Skipping stale-PPID phantoms in stopWorkerByResource (predate worker start or foreign ancestor)', {
          resource,
          entryPid: entry.pid,
          worker: entry.worker,
          skill: entry.skill,
          alive: alivePids,
          verified,
        });
      }
    }
    for (const pid of killable) {
      try {
        deps.kill(pid);
        killed++;
      } catch { /* already gone */ }
    }
    await deps.removeEntry(entry.pid).catch(() => {});
  }
  if (killed > 0) {
    logger.info('worker-stop', `killed ${killed} pid(s) for ${resource}`, { resource });
  }
  return killed;
}
