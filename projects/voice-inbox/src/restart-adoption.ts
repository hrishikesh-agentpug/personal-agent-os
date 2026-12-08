/**
 * Restart adoption for the unified pwa lane store (operator-approved
 * vi-ccef30fbacac, restart-survival INTENT WP2, 2026-10-18; intent:
 * plans/2026-10-18-restart-survival-INTENT.md — that plan's arm (a)
 * in-process transcript harvest is DELIBERATELY simplified, see "Why no
 * harvest" below).
 *
 * The blanket drop (dropRunningPwaThreads, below) cancels
 * EVERY running record with RESTART_DROP_REASON regardless of worker
 * liveness, and the deterministic fallback re-delivers 20+ minutes later.
 * This module replaces that blanket drop with three arms, so a server
 * restart is invisible to running conversations:
 *
 *   (a) dispatch ALIVE  → leave the record running; watch its pid. On pid
 *       exit (or a 2 h deadline) re-decide that ONE record through arms
 *       (b)/(c). The surviving worker self-closes its ledger task through
 *       task_complete.py — the ledger, not the server process, is the
 *       delivery surface — so no in-process completion is needed.
 *   (b) dispatch DEAD + captured session → cancel the dead record and
 *       enqueue ONE fresh queued record whose goal names the restart and
 *       carries the resume pointer (session id + worker); the engine's
 *       normal startup pump claims it. The resumed worker continues its own
 *       prior run instead of the fallback's minutes-long wait.
 *   (c) dispatch DEAD + no session → today's path: cancel with
 *       RESTART_DROP_REASON; the fallback re-delivers.
 *
 * Why no harvest: every pwa lane worker gets task_complete.py in its
 * contract and closes its own tasks; a worker that finished without closing
 * is covered by arm (b)'s resume (the pointer tells the worker its prior run
 * was captured mid-work), so an in-process transcript harvest would
 * duplicate a mechanism the ledger contract already provides. Fail-open
 * doctrine (INTENT): ANY error in the scan or the watcher falls back to
 * today's blanket drop — a misfire must never be worse than status quo.
 *
 * Liveness join: a record is alive iff `readLiveDispatches()` (pa
 * observations — the same per-dispatch registry the `pa claims` "Dispatches
 * in flight" lines render, already OS-verified per AI-380) has a live entry
 * whose resource equals the record's dispatch resource (`laneResource(key,
 * rec.n)` — jobFromRecord's own builder). A record the registry never saw
 * (an unregistered terminal-session worker) reads as DEAD and takes the
 * resume arm — its captured session is exactly what makes that safe.
 */

import { laneResource } from './channel-engine-lanes.js';
import { TERMINAL_TASK_STATES } from './ledger.js';
// The reboot-fact helpers live in pa (pa/src/lib/reboot-note.ts) — pa's
// voice-inbox-fallback replay arms consume the same note, so the text has ONE
// home. This module imports them through pa/dist and re-exports the four
// public ones (the followup-engine lane-key precedent — a vi src file
// consuming pa/dist values), so the existing exports and tests keep working
// unchanged. extractRebootNote stays here: scanning THIS module's restart
// heads is vi-side; it reads the note's lead/tail fragments from the same
// module so the text cannot drift.
import {
  machineBootTimeMs,
  ONE_SHOT_GUARD,
  REBOOT_DONE_MARKER,
  REBOOT_NOTE_LEAD,
  REBOOT_NOTE_TAIL,
  rebootNote,
} from '../../../pa/dist/src/lib/reboot-note.js';

export { machineBootTimeMs, ONE_SHOT_GUARD, REBOOT_DONE_MARKER, rebootNote };

type ThreadStoreModule = typeof import('../../../pa/dist/src/lib/lane-engine/thread-store.js');
type ThreadRecord = import('../../../pa/dist/src/lib/lane-engine/thread-store.js').ThreadRecord;
type LaneLog = (level: 'info' | 'warn' | 'error', line: string, detail?: Record<string, unknown>) => void;

/** T1's reason (the store prefixes `restart-dropped: `). */
export const RESTART_DROP_REASON = 'voice-inbox server restarted mid-run — the placement fallback re-delivers';

/** Restart adoption's last resort: every running pwa record → cancelled (T1). */
export async function dropRunningPwaThreads(d: { store: ThreadStoreModule; log: LaneLog }): Promise<number> {
  let total = 0;
  for (const key of await d.store.listStoreKeys()) {
    try {
      const dropped = await d.store.dropRunningThreads(key, RESTART_DROP_REASON);
      for (const r of dropped) {
        d.log('warn', `adopting restart: dropping orphaned running record ${laneResource(key, r.n)} (fallback re-delivers)`, { key, id: r.id, n: r.n });
      }
      total += dropped.length;
    } catch (err) {
      d.log('warn', `restart adoption failed for lane ${key}: ${(err as Error).message}`, { key });
    }
  }
  return total;
}

/** The registry reader seam (tests inject a fake; production passes pa
 *  observations' readLiveDispatches). */
export type LiveDispatchReader = () => Promise<Array<{ resource: string; pid?: number }>>;

export interface RestartAdoptionDeps {
  store: ThreadStoreModule;
  log: LaneLog;
  /** Production: pa observations' readLiveDispatches. */
  readLive: LiveDispatchReader;
  /** Injectable clock + pid probe (tests fake both). */
  now?: () => number;
  pidAlive?: (pid: number) => boolean;
  /** Watchdog poll cadence (default 30 s) and the arm-(a) deadline (default 2 h). */
  pollIntervalMs?: number;
  watchDeadlineMs?: number;
  /** Set false by the engine's dispose path; a false tick self-stops. */
  isActive?: () => boolean;
  /** Optional: resolve voice task ids to their ledger states (terminal = done/failed/cancelled/transcribe_failed). */
  taskStates?: (ids: readonly string[]) => Promise<Map<string, { state: string }>>;
  /** Optional: find a live worker pid for a lane resource + dispatchId (worker-pids + process snapshot). */
  liveWorkerPid?: (resource: string, dispatchId: string | undefined) => Promise<number | null | undefined>;
  /** Optional: stop a worker by resource + dispatchId. */
  stopWorker?: (resource: string, dispatchId: string | undefined) => Promise<number>;
  /** Optional: the machine's boot instant in ms (tests inject a fixed value;
   *  production leaves it undefined → machineBootTimeMs() at compose time). */
  bootTimeMs?: number;
}

export interface RestartAdoptionOutcome {
  /** Running records found at scan time. */
  scanned: number;
  /** Arm (a): left running, pid-watched. */
  watched: number;
  /** Arm (b): cancelled + resume record enqueued. */
  resumed: number;
  /** Arm (c): cancelled for the fallback (no session). */
  dropped: number;
  /** Arm (d): cancelled — every task in the record had already finished. */
  closed: number;
}

const DEFAULT_POLL_MS = 30_000;
const DEFAULT_WATCH_DEADLINE_MS = 2 * 60 * 60 * 1000;

// The four reboot-fact helpers (machineBootTimeMs, REBOOT_DONE_MARKER,
// rebootNote, ONE_SHOT_GUARD) and the note's lead/tail fragments moved to
// pa/src/lib/reboot-note.ts (wave 2, 2026-11-29) — imported and re-exported
// at the top of this file. Their behavior and strings are byte-identical to
// wave 1 (commit 0667a62).

/** Scan the leading restart-head lines of `goal` — exactly the lines
 *  stripRestartHead strips — for a carried reboot note. Returns the note text
 *  verbatim (the EARLIEST reboot timestamp wins when several heads carry one)
 *  or undefined when no head line carries the marker. Sibling helper to
 *  stripRestartHead by design: that function's signature/return are pinned by
 *  existing tests and must not change. */
export function extractRebootNote(goal: string): string | undefined {
  let g = goal;
  let best: string | undefined;
  let bestTs = Number.POSITIVE_INFINITY;
  while (true) {
    const nl = g.indexOf('\n');
    const line = nl === -1 ? g : g.slice(0, nl);
    if (!line.startsWith('The app server restarted while this run was in flight')) break;
    if (line.includes(REBOOT_DONE_MARKER)) {
      const start = line.indexOf(REBOOT_NOTE_LEAD);
      const end = start === -1 ? -1 : line.indexOf(REBOOT_NOTE_TAIL, start);
      if (start !== -1 && end !== -1) {
        const note = line.slice(start, end + REBOOT_NOTE_TAIL.length);
        const ts = Date.parse(note.slice(REBOOT_NOTE_LEAD.length, note.indexOf(',')));
        const rank = Number.isFinite(ts) ? ts : Number.POSITIVE_INFINITY;
        if (best === undefined || rank < bestTs) {
          best = note;
          bestTs = rank;
        }
      }
    }
    if (nl === -1) break;
    g = g.slice(nl + 1);
  }
  return best;
}

/** The reboot note a resume/re-dispatch head carries for `rec`, or undefined.
 *  The reboot applies when the boot instant is strictly after the run's
 *  createdAt (both finite), or when an earlier head line already carried a
 *  note — the carried text then wins VERBATIM so a second server restart
 *  without a machine reboot never loses the earliest reboot timestamp. */
function rebootNoteForRecord(rec: ThreadRecord, bootTimeMs: number): string | undefined {
  const carried = extractRebootNote(rec.goal);
  if (carried !== undefined) return carried;
  const runStart = Date.parse(rec.createdAt);
  if (Number.isFinite(bootTimeMs) && Number.isFinite(runStart) && bootTimeMs > runStart) {
    return rebootNote(bootTimeMs);
  }
  return undefined;
}

/** The resume record's goal: the restart fact, the resume pointer (the same
 *  phrasing composeBatchRecoveryGoal uses for recovery goals), the reboot fact
 *  when the run spans the machine's current boot, and the one-shot guard —
 *  then the original goal. The worker continues its prior run, or runs the
 *  original prompt fresh if the resume cannot land. Goal budget is the store's
 *  own maxGoalChars; truncation cuts the TAIL (the head leads because it is
 *  the part the fresh worker cannot reconstruct). The head stays ONE line so
 *  stripRestartHead keeps stripping it on nesting. */
export function composeResumeGoal(rec: ThreadRecord, opts?: { bootTimeMs?: number }): string {
  const session = rec.session;
  const pointer =
    session !== undefined
      ? `This task's earlier run was captured as CLI session ${session.session_id} (${session.worker}) — resume that run as a child session (${session.worker} --resume ${session.session_id} "...") instead of starting over.`
      : '';
  const bootTimeMs = opts?.bootTimeMs ?? machineBootTimeMs();
  const note = rebootNoteForRecord(rec, bootTimeMs);
  const head =
    'The app server restarted while this run was in flight and its worker process is gone. ' +
    pointer +
    (note !== undefined ? ` ${note}` : '') +
    ` ${ONE_SHOT_GUARD}`;
  const budget = 4000 - head.length - 1;
  const goal = stripRestartHead(rec.goal);
  const truncatedGoal = goal.length > budget ? goal.slice(0, Math.max(0, budget)) : goal;
  return `${head}\n${truncatedGoal}`;
}

/** OS pid liveness: signal 0 — ESRCH means dead, EPERM means alive-but-foreign. */
function defaultPidAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (err: any) {
    return err?.code === 'EPERM';
  }
}

/** Strip leading repetitions of 'restart resume: ' and 're-dispatch: ' from a title. */
export function stripTitlePrefixes(title: string): string {
  let t = title;
  const prefixes = ['restart resume: ', 're-dispatch: '];
  let changed = true;
  while (changed) {
    changed = false;
    for (const p of prefixes) {
      if (t.startsWith(p)) {
        t = t.slice(p.length);
        changed = true;
        break;
      }
    }
  }
  return t;
}

/** Strip repeated restart head lines from a goal. Removes any first line that starts with
 *  'The app server restarted while this run was in flight' (through the first '\n'). */
export function stripRestartHead(goal: string): string {
  let g = goal;
  while (true) {
    const nl = g.indexOf('\n');
    const firstLine = nl === -1 ? g : g.slice(0, nl);
    if (firstLine.startsWith('The app server restarted while this run was in flight')) {
      g = nl === -1 ? '' : g.slice(nl + 1);
      continue;
    }
    break;
  }
  return g;
}

/**
 * Shared re-dispatch helper (arm (b) and the live reconciler).
 * Cancels the record and enqueues a new queued record from the record's own goal.
 * With a session: composeResumeGoal (restart resume: prefix).
 * Without a session: stripRestartHead(goal) (re-dispatch: prefix) — plus ONE
 * restart head line carrying the reboot note + one-shot guard when the run
 * spans the machine's current boot (same rule as composeResumeGoal); with no
 * reboot the goal is unchanged from before the reboot note existed.
 * opts.bootTimeMs overrides the OS boot instant (tests inject a fixed value).
 */
export async function redispatchLaneRecord(
  store: ThreadStoreModule,
  log: LaneLog,
  key: string,
  rec: ThreadRecord,
  opts: { cause: string; titlePrefix: 'restart resume: ' | 're-dispatch: '; bootTimeMs?: number }
): Promise<{ ok: true; newId: string } | { ok: false; reason: string }> {
  const cancelled = await store.settleOrphanedThread(key, rec.id, rec.runSeq, {
    status: 'cancelled',
    lastError: `superseded: ${opts.cause} — re-dispatch pending`,
  });
  if (!cancelled) return { ok: false, reason: 'raced' };

  // WP2c F1 (2026-12-07): the successor record carries NO `session` field, so
  // the executor's first turn is mode='fresh' and the dispatch-time attach
  // gate (lane-executor's validSessions consult) NEVER arms for it — a resume
  // instruction composed here would re-drive a benched worker with nothing
  // downstream to catch it. So the availability consult happens HERE, at the
  // composition source: when the captured session's worker has an active
  // bench, the successor is FORKED (the fresh-goal arm — same shape as a
  // no-session record) and the worker pin is dropped, so fresh-dispatch
  // routing (which honors benches) picks a healthy hop. Fail-open: a thrown
  // check (or a failed pa/dist import) reads as not-cooling — today's resume
  // goal, byte-identical.
  let sessionWorkerCooling = false;
  if (rec.session !== undefined) {
    try {
      const { isWorkerCoolingDown } = await import('../../../pa/dist/src/rate-limits.js');
      sessionWorkerCooling = await isWorkerCoolingDown(rec.session.worker);
    } catch {
      sessionWorkerCooling = false;
    }
  }
  if (sessionWorkerCooling) {
    log('info', `restart re-dispatch: ${rec.session?.worker} has an active bench — the successor forks fresh, no resume pointer (WP2c F1)`, { key, id: rec.id, worker: rec.session?.worker });
  }
  const hasSession = rec.session !== undefined && !sessionWorkerCooling;
  const bootTimeMs = opts.bootTimeMs ?? machineBootTimeMs();
  let goal: string;
  if (hasSession) {
    goal = composeResumeGoal(rec, { bootTimeMs });
  } else {
    const base = stripRestartHead(rec.goal);
    const note = rebootNoteForRecord(rec, bootTimeMs);
    goal =
      note !== undefined
        ? `The app server restarted while this run was in flight. ${note} ${ONE_SHOT_GUARD}\n${base}`
        : base;
  }
  const title = stripTitlePrefixes(rec.title);
  const newTitle = (opts.titlePrefix + title).slice(0, 80);

  const created = await store.createThread(key, {
    title: newTitle,
    goal,
    workdir: rec.workdir,
    ...(rec.voiceTaskIds !== undefined ? { voiceTaskIds: rec.voiceTaskIds } : {}),
    ...(rec.conversationId !== undefined ? { conversationId: rec.conversationId } : {}),
    // WP2c F1: a cooling captured session drops the pin too — the successor
    // must go through fresh-dispatch routing, not ride a benched worker's pin
    // (rec.worker is the serving CLI of the run the session was captured
    // from; dropping a rare healthy-different pin only loses a preference).
    ...(rec.worker !== undefined && !sessionWorkerCooling ? { worker: rec.worker } : {}),
    ...(rec.model !== undefined ? { model: rec.model } : {}),
    ...(rec.routing !== undefined ? { routing: rec.routing } : {}),
    ...(rec.dispatch !== undefined ? { dispatch: rec.dispatch } : {}),
    redispatchOf: rec.id,
    startQueued: true,
  });
  if (!created.ok) {
    log('warn', `restart adoption: re-dispatch record refused for ${key}/${rec.id} (${created.reason}) — the cancelled record's tasks stay with the fallback`, { key, id: rec.id });
    return { ok: false, reason: created.reason };
  }
  await store
    .updateThread(key, rec.id, {
      lastError: `superseded: ${opts.cause} — re-dispatched as ${created.thread.id}`.slice(0, 300),
    })
    .catch(() => {});
  // Follow-ups v2: the operator's waiting follow-up items and the CLI session
  // lineage move with the work — a re-dispatch must never strand a queued
  // message on the cancelled record. Taken items keep their stamp: the new
  // record's START take re-delivers them while their tasks are still open.
  if ((rec.pendingItems ?? []).length > 0 || (rec.lineage ?? []).length > 0) {
    await store
      .updateThread(key, created.thread.id, {
        ...((rec.pendingItems ?? []).length > 0 ? { pendingItems: rec.pendingItems } : {}),
        ...((rec.lineage ?? []).length > 0 ? { lineage: rec.lineage } : {}),
      })
      .catch((err: unknown) => log('warn', `restart adoption: could not carry follow-up items to ${created.thread.id}: ${(err as Error).message}`, { key, id: rec.id }));
    await store.updateThread(key, rec.id, { pendingItems: [] }).catch(() => {});
  }
  return { ok: true, newId: created.thread.id };
}

interface WatchEntry {
  key: string;
  recId: string;
  pid?: number;
  deadlineAt: number;
}

/** The ONE startup entry point: scan every store key's running records and
 *  apply arms (a)/(b)/(c)/(d). Any throw in the scan itself lands in the
 *  caller's fail-open (channel-engine keeps dropRunningPwaThreads as the
 *  blanket fallback on rejection). */
export async function scanRunningPwaThreads(deps: RestartAdoptionDeps): Promise<RestartAdoptionOutcome> {
  const now = deps.now ?? Date.now;
  const pidAlive = deps.pidAlive ?? defaultPidAlive;
  const outcome: RestartAdoptionOutcome = { scanned: 0, watched: 0, resumed: 0, dropped: 0, closed: 0 };
  let live: Array<{ resource: string; pid?: number }>;
  try {
    live = await deps.readLive();
  } catch (err) {
    // Fail-open: an unreadable registry means NO record can be proven alive;
    // rethrow so the caller takes today's blanket drop for everything.
    throw err;
  }
  const liveByResource = new Map(live.map((d) => [d.resource, d.pid]));
  for (const key of await deps.store.listStoreKeys()) {
    let records: ThreadRecord[];
    try {
      records = await deps.store.listThreads(key);
    } catch (err) {
      deps.log('warn', `restart adoption: unreadable lane store ${key}, leaving its records to today's path: ${(err as Error).message}`, { key });
      continue;
    }
    for (const rec of records) {
      if (rec.status !== 'running' || rec.lane === 'chat') continue;
      outcome.scanned++;
      const resource = laneResource(key, rec.n);
      const pid = liveByResource.get(resource);

      // Arm (d): all-terminal close — BEFORE today's arms.
      // When taskStates is given, rec.voiceTaskIds is non-empty and every id is
      // present with a state in {done, failed, cancelled, transcribe_failed}:
      // cancel the record, stamp the exact restart-closed lastError, and if
      // liveWorkerPid returns a number, stop that worker. No resume, no drop warn.
      // Follow-ups v2: a waiting follow-up item's tasks count as the record's.
      const carriedIds = [...(rec.voiceTaskIds ?? []), ...(rec.pendingItems ?? []).flatMap((i) => i.taskIds)];
      if (deps.taskStates && carriedIds.length > 0 && rec.voiceTaskIds !== undefined && rec.voiceTaskIds.length > 0) {
        const states = await deps.taskStates(carriedIds);
        let allTerminal = true;
        for (const tid of carriedIds) {
          const st = states.get(tid);
          if (!st || !TERMINAL_TASK_STATES.has(st.state)) {
            allTerminal = false;
            break;
          }
        }
        if (allTerminal) {
          await deps.store.cancelOneThread(key, rec.id);
          await deps.store.updateThread(key, rec.id, {
            lastError: 'restart-closed: every task in this record had already finished',
          });
          if (deps.liveWorkerPid) {
            const wp = await deps.liveWorkerPid(resource, rec.runState?.dispatchId);
            if (typeof wp === 'number') {
              await deps.stopWorker?.(resource, rec.runState?.dispatchId);
            }
          }
          deps.log('info', `restart adoption: ${resource} closed — every task in it had already finished`, { key, id: rec.id });
          outcome.closed++;
          continue;
        }
      }

      // Arm (a): alive test becomes observation pid alive OR liveWorkerPid returns a number.
      // A throwing probe fails open to the DEAD arms: a resume (arm b) costs
      // at most duplicate work; treating an unknown as alive stalls the
      // conversation forever — the one outcome worse than status quo.
      let alive = false;
      // The pid the watcher polls. The observation pid is the SUPERVISING
      // server's (dispatch-durability SPEC C6), so when only the WORKER
      // evidence proves the run alive, the watcher must poll that worker pid:
      // with the observation pid (dead, or absent) it re-decided the record as
      // dead on its first tick and resumed a second worker beside the live one
      // (predeploy deep-recheck 2, 2026-10-23).
      let watchPid = pid;
      if (pid !== undefined) {
        try {
          alive = pidAlive(pid);
        } catch {
          alive = false;
        }
      }
      if (!alive && deps.liveWorkerPid) {
        try {
          const wp = await deps.liveWorkerPid(resource, rec.runState?.dispatchId);
          if (typeof wp === 'number') {
            alive = true;
            watchPid = wp;
          }
        } catch {
          alive = false;
        }
      }
      if (alive) {
        outcome.watched++;
        watchEntry(deps, { key, recId: rec.id, pid: watchPid, deadlineAt: now() + (deps.watchDeadlineMs ?? DEFAULT_WATCH_DEADLINE_MS) });
        deps.log('info', `restart adoption: dispatch for ${resource} is still alive — leaving it running and watching (pid ${watchPid ?? '?'})`, { key, id: rec.id });
        continue;
      }
      const acted = await decideDeadRecord(deps, key, rec);
      if (acted === 'resumed') outcome.resumed++;
      else outcome.dropped++;
    }
  }
  return outcome;
}

/** Arms (b)/(c) for ONE dead record. Returns 'resumed' | 'dropped'; never
 *  throws (an error downgrades to arm (c) — fail-open per record). */
async function decideDeadRecord(
  deps: RestartAdoptionDeps,
  key: string,
  rec: ThreadRecord
): Promise<'resumed' | 'dropped'> {
  const resumed = await resumeDeadRecord(deps, key, rec);
  if (resumed) return 'resumed';
  try {
    // Stamp the SAME T1 reason dropRunningThreads writes — the record's
    // lastError is part of the restart contract (U5 pins it byte-exact).
    await deps.store.updateThread(key, rec.id, {
      lastError: `restart-dropped: ${RESTART_DROP_REASON}`.slice(0, 300),
    });
  } catch (err) {
    deps.log('warn', `restart adoption: reason stamp failed for ${key}/${rec.id} (continuing to cancel): ${(err as Error).message}`, { key, id: rec.id });
  }
  try {
    await deps.store.cancelOneThread(key, rec.id);
    // The legacy drop path's warn phrasing is an operator-facing contract
    // (U5 pins it): same event, same words, whichever arm took the record.
    deps.log('warn', `adopting restart: dropping orphaned running record ${laneResource(key, rec.n)} (fallback re-delivers)`, {
      key,
      id: rec.id,
    });
  } catch (err) {
    deps.log('warn', `restart adoption: cancel failed for ${key}/${rec.id} — the record stays for the OS-dead fallback: ${(err as Error).message}`, {
      key,
      id: rec.id,
    });
  }
  return 'dropped';
}

/** Arm (b): cancel the dead record, enqueue its resume record. False when the
 *  resume could not be composed or landed (caller falls to arm (c)). */
async function resumeDeadRecord(deps: RestartAdoptionDeps, key: string, rec: ThreadRecord): Promise<boolean> {
  if (rec.session === undefined) return false;
  try {
    // Re-read: only a STILL-running record may be adopted (a watcher fire or a
    // second scan must never double-enqueue a terminal record).
    const cur = await deps.store.getThread(key, rec.id).catch(() => undefined);
    if (cur === undefined || cur.status !== 'running') return false;
    const result = await redispatchLaneRecord(deps.store, deps.log, key, cur, {
      cause: 'voice-inbox server restarted mid-run',
      titlePrefix: 'restart resume: ',
      bootTimeMs: deps.bootTimeMs,
    });
    if (!result.ok) return false;
    // Arm (b) still requires rec.session (unchanged gate) — the helper's
    // no-session goal branch serves the live reconciler only.
    // The superseded record's final lastError for arm (b) stays byte-identical
    // to today's: `restart-dropped: ${RESTART_DROP_REASON} — superseded by resume record ${id}`
    await deps.store
      .updateThread(key, cur.id, {
        lastError: `restart-dropped: ${RESTART_DROP_REASON} — superseded by resume record ${result.newId}`.slice(0, 300),
      })
      .catch(() => {});
    deps.log('info', `restart adoption: dead dispatch had a captured session — resume record ${result.newId} enqueued (was ${laneResource(key, rec.n)})`, {
      key,
      was: rec.id,
      now: result.newId,
    });
    return true;
  } catch (err) {
    deps.log('warn', `restart adoption: resume failed for ${key}/${rec.id}, falling to today's path: ${(err as Error).message}`, { key, id: rec.id });
    return false;
  }
}

// --- Arm (a) watcher ----------------------------------------------------------------

const watching = new Map<string, WatchEntry>();
let watcherTimer: ReturnType<typeof setTimeout> | null = null;
let watcherPidAlive: (pid: number) => boolean = defaultPidAlive;

function watchEntry(deps: RestartAdoptionDeps, entry: WatchEntry): void {
  watcherPidAlive = deps.pidAlive ?? defaultPidAlive;
  watching.set(`${entry.key}/${entry.recId}`, entry);
  if (watcherTimer === null) {
    watcherTimer = setTimeout(() => void watchTick(deps), deps.pollIntervalMs ?? DEFAULT_POLL_MS);
    watcherTimer.unref?.();
  }
}

/** exported for tests: no pending watcher state survives between cases */
export function resetRestartAdoptionWatcherForTests(): void {
  if (watcherTimer !== null) clearTimeout(watcherTimer);
  watcherTimer = null;
  watching.clear();
}

export function watchedCountForTests(): number {
  return watching.size;
}

/** Exported for the live reconciler: true when arm (a) is currently watching this record. */
export function isAdoptionWatched(key: string, id: string): boolean {
  return watching.has(`${key}/${id}`);
}

/** The watched records whose process is alive right now (the watcher itself
 *  only re-decides every poll) — the server's liveness sweep beats these. */
export function listAdoptionWatched(): Array<{ key: string; recId: string }> {
  return [...watching.values()]
    .filter((e) => e.pid !== undefined && watcherPidAlive(e.pid))
    .map(({ key, recId }) => ({ key, recId }));
}

async function watchTick(deps: RestartAdoptionDeps): Promise<void> {
  watcherTimer = null;
  if (deps.isActive !== undefined && !deps.isActive()) {
    watching.clear();
    return;
  }
  const now = deps.now ?? Date.now;
  const pidAlive = deps.pidAlive ?? defaultPidAlive;
  const entries = [...watching.values()];
  watching.clear();
  for (const entry of entries) {
    try {
      const rec = await deps.store.getThread(entry.key, entry.recId).catch(() => undefined);
      if (rec === undefined || rec.status !== 'running') continue; // settled elsewhere — nothing to do
      const timedOut = now() >= entry.deadlineAt;
      const alive = entry.pid !== undefined && pidAlive(entry.pid);
      if (alive && !timedOut) {
        watching.set(`${entry.key}/${entry.recId}`, entry); // keep watching
        continue;
      }
      deps.log(
        'info',
        timedOut
          ? `restart adoption: watched dispatch ${entry.key}/${entry.recId} passed the watch deadline — re-deciding`
          : `restart adoption: watched dispatch for ${entry.key}/${entry.recId} exited — re-deciding`,
        { key: entry.key, id: entry.recId }
      );
      await decideDeadRecord(deps, entry.key, rec);
    } catch (err) {
      // Fail-open per entry: a broken re-decision leaves the record running
      // for the OS-dead fallback, never crashes the tick.
      deps.log('warn', `restart adoption: watcher re-decision failed for ${entry.key}/${entry.recId}: ${(err as Error).message}`, {
        key: entry.key,
        id: entry.recId,
      });
    }
  }
  if (watching.size > 0) {
    watcherTimer = setTimeout(() => void watchTick(deps), deps.pollIntervalMs ?? DEFAULT_POLL_MS);
    watcherTimer.unref?.();
  }
}
