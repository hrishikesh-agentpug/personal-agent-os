/**
 * In-server PWA lane reconciler (dispatch-durability 2026-10-22, WP-9b).
 *
 * PWA lane records (`0_*` keys, the server-owned store) are reconciled ONLY
 * in-server, riding the channel engine's existing tick (SPEC §3 D5). The step
 * owns four actions over the live records of every store key:
 *
 *   A1 all-terminal close  — a record whose voice tasks have ALL finished is
 *      closed at once when queued, and after LANE_TERMINAL_CLOSE_GRACE_MS of
 *      being continuously all-terminal when running (the t-440 hostage: a
 *      lingering worker idling 43+ min while the next message waited). The
 *      interrupt is signalled and a worker verified in THIS pass's process
 *      snapshot is stopped by its own dispatch id.
 *   A2 duplicate groups    — a voice task id lives in at most one non-terminal
 *      lane record per key (SPEC D6). pickTaskOwner picks the owner; every
 *      other record is superseded (queued → cancel, running DEAD/UNDECIDED →
 *      settle) with a lastError naming the winner. Two LIVE workers on one
 *      task are only warned about — never killed.
 *   A3 orphan re-dispatch  — a running record with no executor in this process
 *      and no worker process is cancelled and re-queued in-store from its own
 *      goal (seconds, no ledger flip, no 20-minute fallback window; OD-6).
 *   A4 overdue (in flight) — `start-overdue` with a live executor is logged
 *      once per run and left alone (OD-3).
 *
 * Then it publishes the per-task lane statuses (`lane-status.ts`) computed
 * from the snapshot as read at the START of the pass, so WP-10's
 * `status_detail` never derives a reason client-side.
 *
 * Fail-open doctrine: an absent task id (or an empty map — a failed ledger
 * read) is NOT terminal, so a broken read closes nothing. Which pid is alive
 * is decided only by `findLiveWorkerPid` over the one process snapshot
 * (empty snapshot ⇒ undefined ⇒ never a DEAD verdict from that input).
 */

import { publishLaneStatuses, computeLaneTaskStatuses } from './lane-status.js';
import { TERMINAL_TASK_STATES } from './ledger.js';
import { redispatchLaneRecord } from './restart-adoption.js';

type ThreadStoreModule = typeof import('../../../pa/dist/src/lib/lane-engine/thread-store.js');
type ThreadRecord = import('../../../pa/dist/src/lib/lane-engine/thread-store.js').ThreadRecord;
type LaneRunVerdict = import('../../../pa/dist/src/lib/lane-engine/lane-liveness.js').LaneRunVerdict;
type LaneLivenessModule = typeof import('../../../pa/dist/src/lib/lane-engine/lane-liveness.js');
type WorkerPidEntry = import('../../../pa/dist/src/worker-pids.js').WorkerPidEntry;
type ProcessRecord = import('../../../pa/dist/src/process-tree.js').ProcessRecord;
type LaneLog = (level: 'info' | 'warn' | 'error', line: string, detail?: Record<string, unknown>) => void;

/** A running record is closed only after this long CONTINUOUSLY all-terminal (OD-4). */
export const LANE_TERMINAL_CLOSE_GRACE_MS = 180_000;
/** The reconciler rides the engine tick; this floor keeps it off the hot path. */
export const LANE_RECONCILE_MIN_INTERVAL_MS = 5_000;

/** Pinned lastError strings (§4.8). */
export const CLOSED_ALL_TERMINAL = 'closed: every task in this record had already finished';
export const CLOSED_ALL_TERMINAL_RUNNING = `${CLOSED_ALL_TERMINAL} — the lingering worker was stopped`;

export interface LaneReconcileDeps {
  store: ThreadStoreModule;
  /** In-server executor truth + the interrupt signal (the executor module). */
  laneEngine: Pick<
    typeof import('../../../pa/dist/src/lib/lane-engine/executor.js'),
    'isThreadExecutionInFlight' | 'signalThreadInterrupt'
  >;
  laneLiveness: LaneLivenessModule;
  listWorkerPids: () => Promise<WorkerPidEntry[]>;
  getProcessSnapshot: () => Promise<ReadonlyMap<number, ProcessRecord>>;
  stopWorkerByResource: (resource: string, deps: undefined, expectedDispatchId?: string) => Promise<number>;
  voiceInboxTaskStates: (taskIds: readonly string[]) => Map<string, { state: string }>;
  conversationOf: (rec: ThreadRecord) => string | undefined;
  isAdoptionWatched: (key: string, id: string) => boolean;
  log: LaneLog;
  now: () => number;
}

export interface LaneReconcileReport {
  closed: number;
  superseded: number;
  redispatched: number;
  overdue: number;
}

/**
 * Can-fail neuter flag (the brief's proof recipe): set to false, rebuild and
 * LR1 goes red because A1 never closes the all-terminal running record. Keep
 * the const non-foldable (a runtime read in the condition).
 */
const CANFAIL_TERMINAL_CLOSE = true;

const LIVE_VERDICTS = new Set(['worker-live', 'working', 'finishing', 'waiting', 'starting']);

let lastRunAt: number | undefined;
/** `${key}/${id}/${runSeq}` → the first pass (epoch ms) that saw it all-terminal. */
const firstAllTerminalSeen = new Map<string, number>();
/** `${key}/${id}/${runSeq}` already warned as start-overdue. */
const overdueWarned = new Set<string>();

export function _resetLaneReconcileForTest(): void {
  lastRunAt = undefined;
  firstAllTerminalSeen.clear();
  overdueWarned.clear();
}

interface KeyPass {
  key: string;
  recs: ThreadRecord[];
  live: ThreadRecord[];
  states: Map<string, { state: string }>;
  inFlight: Map<string, boolean>;
}

function isLiveRecord(rec: ThreadRecord): boolean {
  return (rec.status === 'running' || rec.status === 'queued') && rec.lane !== 'chat';
}

/** Non-empty voiceTaskIds AND every id present with a terminal state. An
 *  absent id or an empty map (failed read) is NOT terminal — fail open. */
function isAllTerminal(rec: ThreadRecord, states: ReadonlyMap<string, { state: string }>): boolean {
  // Follow-ups v2: a follow-up item's tasks count too (their ids join
  // voiceTaskIds only when a dispatch takes them) — a waiting message is live
  // work, while a stale item whose task already closed never pins the record.
  const ids = [...(rec.voiceTaskIds ?? []), ...(rec.pendingItems ?? []).flatMap((i) => i.taskIds)];
  if (ids.length === 0) return false;
  for (const id of ids) {
    const st = states.get(id);
    if (!st || !TERMINAL_TASK_STATES.has(st.state)) return false;
  }
  return true;
}

function isLiveVerdict(verdict: LaneRunVerdict | undefined): boolean {
  return verdict !== undefined && LIVE_VERDICTS.has(verdict.kind);
}

function errorMessage(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

/**
 * Duplicate-task ownership (§4.8 WP-9b contract). Over the live (running or
 * queued, non-chat) records that cover a task id together:
 *   owner  = the lowest-`n` RUNNING record whose verdict is LIVE; if none,
 *            the highest-`n` record of the group.
 *   losers = every other record covering that id, with the owner named.
 */
export function pickTaskOwner(
  records: ThreadRecord[],
  verdicts: ReadonlyMap<string, LaneRunVerdict>
): { owner: Map<string, string>; losers: Array<{ id: string; winner: string }> } {
  const byTask = new Map<string, ThreadRecord[]>();
  for (const rec of records) {
    if (!isLiveRecord(rec)) continue;
    for (const taskId of rec.voiceTaskIds ?? []) {
      const group = byTask.get(taskId);
      if (group === undefined) byTask.set(taskId, [rec]);
      else group.push(rec);
    }
  }
  const owner = new Map<string, string>();
  const loserWinners = new Map<string, string>();
  for (const [taskId, group] of byTask) {
    if (group.length < 2) continue;
    const liveRunning = group
      .filter((r) => r.status === 'running' && isLiveVerdict(verdicts.get(r.id)))
      .sort((a, b) => a.n - b.n);
    const winner =
      liveRunning.length > 0
        ? liveRunning[0]
        : [...group].sort((a, b) => b.n - a.n)[0];
    owner.set(taskId, winner.id);
    for (const rec of group) {
      if (rec.id === winner.id) continue;
      if (!loserWinners.has(rec.id)) loserWinners.set(rec.id, winner.id);
    }
  }
  return {
    owner,
    losers: [...loserWinners].map(([id, winner]) => ({ id, winner })),
  };
}

/**
 * One pass over every PWA lane store key. Returns immediately (and does no
 * I/O) when the previous pass is younger than LANE_RECONCILE_MIN_INTERVAL_MS.
 */
export async function reconcilePwaLanes(deps: LaneReconcileDeps): Promise<LaneReconcileReport> {
  const report: LaneReconcileReport = { closed: 0, superseded: 0, redispatched: 0, overdue: 0 };
  const nowMs = deps.now();
  if (lastRunAt !== undefined && nowMs - lastRunAt < LANE_RECONCILE_MIN_INTERVAL_MS) return report;
  lastRunAt = nowMs;

  let keys: string[];
  try {
    keys = await deps.store.listStoreKeys();
  } catch (err) {
    deps.log('warn', `lane reconcile: store keys unreadable: ${errorMessage(err)}`);
    return report;
  }

  // Phase 1: snapshot every key's live records, their task states and the
  // in-server executor truth. No store writes here.
  const passes: KeyPass[] = [];
  for (const key of keys) {
    let recs: ThreadRecord[];
    try {
      recs = await deps.store.readThreadsSnapshot(key);
    } catch (err) {
      deps.log('warn', `lane reconcile: unreadable lane store ${key}: ${errorMessage(err)}`, { key });
      continue;
    }
    const live = recs.filter(isLiveRecord);
    if (live.length === 0) {
      // Clear this key's published statuses: a key whose last live record
      // ended is otherwise never republished, and `laneStatusFor` would keep
      // serving its last slice to a task that has since moved on (a
      // re-routed or retried task would read a dead lane's wait reason).
      try {
        publishLaneStatuses(key, new Map());
      } catch {
        /* advisory */
      }
      continue;
    }
    const ids = live.flatMap((rec) => [...(rec.voiceTaskIds ?? []), ...(rec.pendingItems ?? []).flatMap((i) => i.taskIds)]);
    let states: Map<string, { state: string }>;
    try {
      states = ids.length > 0 ? deps.voiceInboxTaskStates(ids) : new Map();
    } catch (err) {
      deps.log('warn', `lane reconcile: task states unreadable for ${key}: ${errorMessage(err)}`, { key });
      states = new Map();
    }
    const inFlight = new Map<string, boolean>();
    for (const rec of live) {
      if (rec.status !== 'running') continue;
      try {
        inFlight.set(rec.id, deps.laneEngine.isThreadExecutionInFlight(key, rec.id));
      } catch {
        inFlight.set(rec.id, false);
      }
    }
    passes.push({ key, recs, live, states, inFlight });
  }
  if (passes.length === 0) return report;

  // Phase 2: worker evidence — ONE process snapshot for the whole pass, and
  // only when some running record has no executor or is all-terminal.
  const needEvidence = passes.some((p) =>
    p.live.some((rec) => rec.status === 'running' && (p.inFlight.get(rec.id) !== true || isAllTerminal(rec, p.states)))
  );
  let entries: WorkerPidEntry[] | undefined;
  let snapshot: ReadonlyMap<number, ProcessRecord> | undefined;
  if (needEvidence) {
    try {
      entries = await deps.listWorkerPids();
      snapshot = await deps.getProcessSnapshot();
    } catch (err) {
      deps.log('warn', `lane reconcile: worker evidence unavailable: ${errorMessage(err)}`);
      entries = undefined;
      snapshot = undefined;
    }
  }

  for (const pass of passes) {
    await reconcileKey(deps, pass, entries, snapshot, nowMs, report);
  }
  return report;
}

async function reconcileKey(
  deps: LaneReconcileDeps,
  pass: KeyPass,
  entries: readonly WorkerPidEntry[] | undefined,
  snapshot: ReadonlyMap<number, ProcessRecord> | undefined,
  nowMs: number,
  report: LaneReconcileReport
): Promise<void> {
  const { key, recs, live, states, inFlight } = pass;
  const hasEvidence = entries !== undefined && snapshot !== undefined;

  let startDeadlineMs = 0;
  try {
    startDeadlineMs = deps.laneLiveness.resolveWorkerStartDeadlineMs();
  } catch {
    startDeadlineMs = 0;
  }

  const verdicts = new Map<string, LaneRunVerdict>();
  const livePid = new Map<string, number>();
  for (const rec of live) {
    if (rec.status !== 'running') continue;
    const resource = deps.laneLiveness.laneResourceFor(key, rec.n);
    let pid: number | null | undefined;
    if (hasEvidence) {
      try {
        pid = deps.laneLiveness.findLiveWorkerPid(resource, rec.runState?.dispatchId, entries, snapshot);
      } catch {
        pid = undefined;
      }
      if (typeof pid === 'number') livePid.set(rec.id, pid);
    }
    try {
      verdicts.set(
        rec.id,
        deps.laneLiveness.classifyLaneRun({
          rec,
          resource,
          nowMs,
          startDeadlineMs,
          inFlight: inFlight.get(rec.id),
          liveWorkerPid: pid,
        })
      );
    } catch (err) {
      deps.log('warn', `lane reconcile: verdict failed for ${key}/${rec.id}: ${errorMessage(err)}`, { key, id: rec.id });
      verdicts.set(rec.id, { kind: 'unknown' });
    }
  }

  const handled = new Set<string>();
  const terminalRunning = new Set<string>();

  // --- A1: all-terminal close ------------------------------------------------
  for (const rec of live) {
    try {
      if (!CANFAIL_TERMINAL_CLOSE || !isAllTerminal(rec, states)) {
        // The grace is CONTINUOUS: a running record that stops being
        // all-terminal (a follow-up task joined, a task was reopened, or the
        // state read failed) restarts its clock, so a later all-terminal
        // stretch earns the full grace again instead of closing at once.
        if (rec.status === 'running') firstAllTerminalSeen.delete(`${key}/${rec.id}/${rec.runSeq}`);
        continue;
      }
      const resource = deps.laneLiveness.laneResourceFor(key, rec.n);
      if (rec.status === 'queued') {
        const wrote = await deps.store.cancelOneThread(key, rec.id);
        if (wrote) {
          await deps.store.updateThread(key, rec.id, { lastError: CLOSED_ALL_TERMINAL });
          report.closed++;
          handled.add(rec.id);
        }
        continue;
      }
      // Running: the grace clock starts at the first pass that saw it.
      terminalRunning.add(rec.id);
      const runKey = `${key}/${rec.id}/${rec.runSeq}`;
      const firstSeen = firstAllTerminalSeen.get(runKey);
      if (firstSeen === undefined) {
        firstAllTerminalSeen.set(runKey, nowMs);
        continue;
      }
      if (nowMs - firstSeen < LANE_TERMINAL_CLOSE_GRACE_MS) continue;
      const wrote = await deps.store.settleOrphanedThread(key, rec.id, rec.runSeq, {
        status: 'cancelled',
        lastError: CLOSED_ALL_TERMINAL_RUNNING,
      });
      if (!wrote) continue;
      firstAllTerminalSeen.delete(runKey);
      handled.add(rec.id);
      report.closed++;
      // Settle FIRST so the executor discards the run instead of retrying,
      // then signal it and stop a worker verified in this pass's snapshot.
      try {
        deps.laneEngine.signalThreadInterrupt(resource, rec.runSeq);
      } catch {
        /* advisory */
      }
      let killed = false;
      if (typeof livePid.get(rec.id) === 'number') {
        try {
          await deps.stopWorkerByResource(resource, undefined, rec.runState?.dispatchId);
          killed = true;
        } catch (err) {
          deps.log('warn', `lane reconcile: stop failed for ${resource}: ${errorMessage(err)}`, {
            key,
            id: rec.id,
          });
        }
      }
      deps.log('info', 'lane record closed: every task already finished', {
        key,
        id: rec.id,
        resource,
        killed,
      });
    } catch (err) {
      deps.log('warn', `lane reconcile: all-terminal close failed for ${key}/${rec.id}: ${errorMessage(err)}`, {
        key,
        id: rec.id,
      });
    }
  }

  // --- A2: duplicate task groups --------------------------------------------
  const duplicateInput = live.filter((rec) => !handled.has(rec.id) && !terminalRunning.has(rec.id));
  const { losers } = pickTaskOwner(duplicateInput, verdicts);
  const loserIds = new Set(losers.map((l) => l.id));
  for (const loser of losers) {
    const rec = live.find((r) => r.id === loser.id);
    if (rec === undefined) continue;
    try {
      const lastError = `superseded-duplicate: ${loser.winner} carries the same task`;
      if (rec.status === 'queued') {
        const wrote = await deps.store.cancelOneThread(key, rec.id);
        if (wrote) {
          await deps.store.updateThread(key, rec.id, { lastError });
          report.superseded++;
          handled.add(rec.id);
        }
        continue;
      }
      const verdict = verdicts.get(rec.id);
      if (isLiveVerdict(verdict)) {
        // Two demonstrably live workers on one task: never kill either —
        // surface the anomaly for the operator.
        deps.log('warn', 'duplicate live lane records for one task', {
          key,
          ids: [loser.winner, rec.id],
        });
        continue;
      }
      const wrote = await deps.store.settleOrphanedThread(key, rec.id, rec.runSeq, {
        status: 'cancelled',
        lastError,
      });
      if (!wrote) continue;
      report.superseded++;
      handled.add(rec.id);
      try {
        deps.laneEngine.signalThreadInterrupt(deps.laneLiveness.laneResourceFor(key, rec.n), rec.runSeq);
      } catch {
        /* advisory */
      }
    } catch (err) {
      deps.log('warn', `lane reconcile: duplicate settle failed for ${key}/${rec.id}: ${errorMessage(err)}`, {
        key,
        id: rec.id,
      });
    }
  }

  // --- A3: orphan re-dispatch ------------------------------------------------
  for (const rec of live) {
    if (rec.status !== 'running' || handled.has(rec.id) || loserIds.has(rec.id) || terminalRunning.has(rec.id)) {
      continue;
    }
    const verdict = verdicts.get(rec.id);
    if (verdict?.kind !== 'orphan') continue;
    // Freshness floor: in-server the orphan verdict rests on `inFlight` alone,
    // and a record is `running` without an executor for the claim→fire window
    // (claimThreadStarts persists `running` + a fresh updatedAt, then the
    // claim-time continuation and same-job guard await before fireLaneThread
    // registers the execution). Re-dispatching there cancels a healthy claim
    // and, for a woken record holding pendingInput, runs it twice. A real
    // orphan stops being touched by any pump, so it ages past the grace and is
    // re-dispatched on a later pass (predeploy deep-recheck 2, 2026-10-23).
    const touchedMs = Date.parse(rec.updatedAt);
    if (Number.isFinite(touchedMs) && nowMs - touchedMs < deps.laneLiveness.LANE_LIVENESS_GRACE_MS) continue;
    let watched = false;
    try {
      watched = deps.isAdoptionWatched(key, rec.id);
    } catch {
      watched = false;
    }
    if (watched) continue;
    try {
      const result = await redispatchLaneRecord(deps.store, deps.log, key, rec, {
        cause: 'no worker process and no executor',
        titlePrefix: 're-dispatch: ',
      });
      if (result.ok) {
        report.redispatched++;
        handled.add(rec.id);
      }
    } catch (err) {
      deps.log('warn', `lane reconcile: re-dispatch failed for ${key}/${rec.id}: ${errorMessage(err)}`, {
        key,
        id: rec.id,
      });
    }
  }

  // --- A4: overdue (in flight) ----------------------------------------------
  for (const rec of live) {
    if (rec.status !== 'running') continue;
    const verdict = verdicts.get(rec.id);
    if (verdict?.kind !== 'start-overdue') continue;
    if (inFlight.get(rec.id) !== true) continue;
    const runKey = `${key}/${rec.id}/${rec.runSeq}`;
    if (overdueWarned.has(runKey)) continue;
    overdueWarned.add(runKey);
    report.overdue++;
    deps.log('warn', 'lane dispatch start overdue', {
      key,
      id: rec.id,
      resource: deps.laneLiveness.laneResourceFor(key, rec.n),
      sinceMs: verdict.sinceMs,
    });
  }

  // Prune per-run state for records that are no longer running this pass.
  const runningKeys = new Set(
    live.filter((rec) => rec.status === 'running').map((rec) => `${key}/${rec.id}/${rec.runSeq}`)
  );
  const prefix = `${key}/`;
  for (const runKey of [...firstAllTerminalSeen.keys()]) {
    if (runKey.startsWith(prefix) && !runningKeys.has(runKey)) firstAllTerminalSeen.delete(runKey);
  }
  for (const runKey of [...overdueWarned]) {
    if (runKey.startsWith(prefix) && !runningKeys.has(runKey)) overdueWarned.delete(runKey);
  }

  // --- Publish the per-task lane statuses (from the start-of-pass snapshot) --
  try {
    publishLaneStatuses(
      key,
      computeLaneTaskStatuses({
        records: recs,
        verdicts,
        conversationOf: deps.conversationOf,
        maxRunning: deps.store.threadStoreConfig().maxRunning,
        nowMs,
        startDeadlinePrefix: deps.laneLiveness.WORKER_START_DEADLINE_ERROR,
      })
    );
  } catch (err) {
    deps.log('warn', `lane reconcile: status publish failed for ${key}: ${errorMessage(err)}`, { key });
  }
}
