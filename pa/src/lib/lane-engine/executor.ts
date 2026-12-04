/**
 * The unified lane engine's executor core (unified routing brain phase D) —
 * the channel-neutral lifecycle both channels run over the pa-core thread
 * store (./thread-store.ts): the claim-driven wake, the runSeq ownership
 * gate, the executor-lifetime activity pump, the 2-attempt ladder, the
 * wall-park ladder and the pending-input drain. Every channel side effect
 * (FYIs, prompts, PA_META, voice-task surfacing, archive) sits behind a
 * LaneThreadAdapter: the Telegram adapter lives in the bot's
 * thread-executor.ts, the pwa adapter in the voice-inbox server's
 * pwa-thread-adapter.ts.
 *
 * This module also owns the executor state the bot's legacy loop and this
 * core share (one registry per process): the in-flight execution set and
 * per-record counter, the resource-keyed interrupt signals, and the activity
 * pump's interval and touch seams. Scalars are read through getters — an ESM
 * import of a CommonJS export is a snapshot, never a live binding.
 */
import {
  bumpRunSeq,
  cancelOneThread,
  claimThreadStarts,
  getThread,
  takePendingInput,
  takePendingInputIfActive,
  touchThread,
  updateThread,
  updateThreadIfActive,
  THREAD_ACTIVITY_THROTTLE_MS,
  type ThreadRecord,
  type ThreadSessionInfo,
  hasPendingWork,
  settleTakenItems,
  withLineage,
} from './thread-store.js';
import { CAP_BUSY_PARK_REASON, CONTENTION_PARK_REASON, type ParkKind } from './park-reasons.js';
import { voiceInboxTerminalTaskIds } from '../voice-inbox-ledger.js';
import { join } from 'path';
import { statSync } from 'node:fs';
import { paHome } from '../../paths.js';
import { laneResourceFor } from './lane-liveness.js';
import { runWithFailover, NO_WORKERS_AVAILABLE_ERROR } from '../../workers.js';
import { envCount } from '../voice-inbox-transcribe.js';
import { redactSecrets } from '../redact.js';
import { release as releaseReservations } from '../reservations.js';
import { logger } from '../log.js';
import type { CommandResult, RunOptions } from '../../types.js';

/** Per-chain chunk bound: an over-cap backlog parks the record as 'queued';
 *  the next wake restarts a fresh chain. */
export const MAX_AUTO_RESUMES_PER_CHAIN = 5;
/** Excerpt cap for results rendered into prompts. */
export const THREAD_RESULT_EXCERPT_CHARS = 400;
/** Failed attempts on one goal before the record fails. */
export const TOPIC_THREAD_MAX_ATTEMPTS = 2;
/** Wall-park backoff ladder, MINUTES, indexed by parks-so-far BEFORE the
 *  current park: 0→5, 1→15, 2→30, 3+→60 (cap). */
export const THREAD_PARK_LADDER_MINUTES: readonly number[] = [5, 15, 30, 60];
/** Wall-park terminal valve: after this many availability parks in one
 *  episode, the next wall outcome fails. */
export const THREAD_PARK_VALVE = 6;
// CAP_BUSY_PARK_REASON / CONTENTION_PARK_REASON live in the zero-import leaf
// park-reasons.ts (the voice-inbox status mapper reads them for legacy
// records); re-exported here so existing importers keep working.
export { CAP_BUSY_PARK_REASON, CONTENTION_PARK_REASON };
/** Consecutive activity-pump tick failures that trip ONE warn. */
export const LANE_PUMP_FAILURE_WARN_AT = 5;

/** Worker-run ceiling, PWA arm (2026-10-18, open-bugs P2; idle semantics
 *  2026-11-25, incident vi-7c448f6c0f2b): a PWA lane worker that is alive but
 *  HUNG (silent) previously ran forever — the deterministic fallback only
 *  requeues when the process is provably dead. Every unified-core dispatch on
 *  a `pwa-` resource runs under a finite ceiling, measured as an IDLE timeout
 *  from the run's LAST heartbeat (incident ruling 2026-11-25: a run that was
 *  posting progress steadily was wall-killed at 45 min; "as long as the run
 *  is heartbeating don't touch it; keep the timeout from the last
 *  heartbeat"). The heartbeat is the dispatch's worker tee file
 *  (`<paHome>/logs/worker-tee/<contextId>.out`) AND every progress event the
 *  worker posts: the dispatch hands the tee path to the worker as
 *  PA_LANE_HEARTBEAT_FILE, and `task_telemetry.py` touches it on every
 *  invocation — so a worker whose CLI does not stream to the tee (devin in
 *  ACP mode) still heartbeats through its progress events. A fire while the
 *  tee is younger than the ceiling DEFERS — the same check re-arms for the
 *  remaining silence budget, so the kill lands exactly ceilingMs after the
 *  last heartbeat. No heartbeat file at all = never heartbeated = killed at
 *  the first fire. At the breach the dispatch's armed kill handle
 *  (RunOptions.onCeilingArm -> worker-exec killWithMessage) ends the worker
 *  run with a runnerKillNote naming the breach, and the run flows through the
 *  EXISTING failure path (the 2-attempt ladder / wall-park / resume) — no
 *  bespoke second path. The idle ceiling is the run's LIVENESS guard; the
 *  wall clock is NOT a cap (operator ruling 2026-11-26: "The one hour limit
 *  should be indefinitely extendable if shown signs of life"): worker-exec's
 *  hard max re-arms itself indefinitely while the run shows signs of life —
 *  child output OR this dispatch's heartbeat file within the last window —
 *  and only a run silent on both channels reaches worker-exec's evaluator /
 *  2-extension ladder. The lane never touches dispatchOptions.timeout.
 *  Precedent: the bot lane
 *  watchdog's ceiling (telegram lane-watchdog exemptWorker). 0 disables;
 *  envCount semantics keep "0 = off" distinguishable from an unset env
 *  (= default). */
export const PWA_LANE_WORKER_CEILING_ENV = 'PA_PWA_LANE_WORKER_CEILING_MS';
export const DEFAULT_PWA_LANE_WORKER_CEILING_MS = 45 * 60 * 1000;
/** Resolve this dispatch's ceiling: envCount(env, default 45 min). The value
 *  is the allowed SILENCE since the run's last output (see the comment above),
 *  not a wall-clock dispatch cap. */
export function resolvePwaLaneWorkerCeilingMs(): number {
  return envCount(PWA_LANE_WORKER_CEILING_ENV, DEFAULT_PWA_LANE_WORKER_CEILING_MS);
}

/** The run's heartbeat age in ms: now minus the worker tee file's mtime
 *  (clamped ≥ 0 — a future mtime is a fresh heartbeat, not a negative age).
 *  `undefined` when there is no outputLog (no contextId) or the file cannot
 *  be stat'd — i.e. the run has NEVER heartbeated, which the ceiling treats
 *  as already-idle. Pure over the filesystem; exported for the ceiling tests. */
export function laneRunHeartbeatAgeMs(outputLog: string | undefined, nowMs = Date.now()): number | undefined {
  if (outputLog === undefined) return undefined;
  try {
    return Math.max(0, nowMs - statSync(outputLog).mtimeMs);
  } catch {
    return undefined;
  }
}

/** WP can-fail neuter flag (vi can-fail neuter technique): a runtime flag the
 *  compiler cannot fold. Shipped value true — flipping it to false neuters
 *  the ceiling arming for the can-fail proof (lane-turn-ceiling goes red);
 *  it is never false outside the proof. */
const CANFAIL_CEIL = true;

/** AI-232: the dependency handoff. One line per dependency, in `dependsOn`
 *  order, each `lastResult` clamped to THREAD_RESULT_EXCERPT_CHARS. '' when
 *  there is nothing to say, which renders no section at all. Pure. */
export function renderUpstreamResults(
  deps: Array<{ id: string; title: string; status: ThreadRecord['status']; lastResult?: string }>
): string {
  if (deps.length === 0) return '';
  const lines = deps.map((d) => {
    const result = d.lastResult ? d.lastResult.slice(0, THREAD_RESULT_EXCERPT_CHARS) : '(no result recorded)';
    return `${d.id} — ${d.title} (${d.status}): ${result}`;
  });
  return `## Upstream results\n${lines.join('\n')}`;
}

/** In-flight executor promises (callers fire NOT awaited; this Set keeps them
 *  referenced and gives tests a drain point). */
export const activeThreadExecutions = new Set<Promise<unknown>>();

/** Executors in flight per record (`<key>/<id>` → count). */
export const inFlightThreadExecutions = new Map<string, number>();
export function isThreadExecutionInFlight(key: string, id: string): boolean {
  return (inFlightThreadExecutions.get(`${key}/${id}`) ?? 0) > 0;
}

let activityPumpIntervalMs = THREAD_ACTIVITY_THROTTLE_MS;
export function getLaneActivityPumpIntervalMs(): number {
  return activityPumpIntervalMs;
}
/** Test seam: the activity pump's interval period. */
export function _setActivityPumpIntervalForTest(ms: number): void {
  activityPumpIntervalMs = ms;
}

let pumpTouchFn: (key: string, id: string) => Promise<void> = touchThread;
export function getLanePumpTouchFn(): (key: string, id: string) => Promise<void> {
  return pumpTouchFn;
}
/** Test seam: the pump tick's touch target (default touchThread). */
export function _setPumpTouchFnForTest(fn: (key: string, id: string) => Promise<void>): void {
  pumpTouchFn = fn;
}

/** Test drain point: resolves once every in-flight execution has settled. */
export async function _waitForThreadExecutionsForTest(): Promise<void> {
  while (activeThreadExecutions.size > 0) {
    await Promise.allSettled([...activeThreadExecutions]);
  }
}

/**
 * PER-DISPATCH interrupt tokens (`<resource>#<runSeq>`), not resource-keyed
 * signals. A steer-interrupt or cancel names the runSeq of the run it kills;
 * the dying run's isCancelled compares its OWN captured token, so a redirect
 * that reuses the same resource (the unified engine reuses the thread record,
 * hence the same `pwa-<key>-th<n>`) can neither clear nor re-point it.
 *
 * This was a `Map<resource, runSeq>` until WP1 (2026-11-24): a redirect's
 * loop-start stale-signal sweep deleted the dying run's entry before its
 * cascade polled isCancelled, so the killed run failed over onto codex/devin
 * on a dead prompt and held the resource lock for minutes. A token belongs to
 * exactly one dispatch and is only removed by that dispatch (or an explicit
 * withdraw naming the same runSeq).
 */
export function dispatchCancelToken(resource: string, runSeq: number): string {
  return `${resource}#${runSeq}`;
}
export const cancelledDispatchTokens: Set<string> = new Set();
let interruptHook: ((resource: string, runSeq: number) => void) | undefined;
export function signalThreadInterrupt(resource: string, runSeq: number): void {
  cancelledDispatchTokens.add(dispatchCancelToken(resource, runSeq));
  interruptHook?.(resource, runSeq);
}
/** True when THIS dispatch (resource + its captured runSeq) was interrupted.
 *  A different runSeq on the same resource — a redirect — never matches. */
export function isDispatchInterrupted(resource: string, runSeq: number): boolean {
  return cancelledDispatchTokens.has(dispatchCancelToken(resource, runSeq));
}
/** Follow-ups v2 (2026-11-15): withdraw an interrupt token that turned out
 *  to stop nothing (the stop found no matching dispatch). Exact-token only,
 *  so a newer dispatch's token is never cleared. */
export function clearThreadInterrupt(resource: string, runSeq: number): void {
  cancelledDispatchTokens.delete(dispatchCancelToken(resource, runSeq));
}
/** Test seam: observe signals at call time. */
export function _setThreadInterruptHookForTest(fn: ((resource: string, runSeq: number) => void) | undefined): void {
  interruptHook = fn;
}
/** Test hook: clear all interrupt tokens. */
export function _resetThreadInterruptsForTest(): void {
  cancelledDispatchTokens.clear();
}

export interface LaneDispatchRun { worker: string; result: CommandResult }
export type LaneDispatchFn = (prompt: string, opts: RunOptions) => Promise<LaneDispatchRun>;

export interface PrepareDispatchInput {
  rec: ThreadRecord;
  mode: 'fresh' | 'resumed';
  drainedText: string;
  upstream: string;
  resource: string;
  isCancelled: () => boolean;
}

export interface LaneDoneInfo {
  cleaned: string;
  meta: unknown;
  lastResult: string;
  worker: string;
  output: string;
}

export interface LaneThreadAdapter {
  /** Logger module for every core log line (telegram 'thread-executor', pwa 'channel-engine'). */
  logModule: string;
  /** Dispatch resource for record n (telegram `topic-<key>-th<n>`, pwa `pwa-<key>-th<n>`). */
  resourceFor(n: number): string;
  /** Once per executor invocation, before the first input take. */
  onStart(rec: ThreadRecord): Promise<void>;
  /** This dispatch's prompt + COMPLETE RunOptions; the core passes them to the dispatch unchanged.
   *  `input.resource` and `input.isCancelled` must be the options' `resource` / `isCancelled`. */
  prepareDispatch(input: PrepareDispatchInput): Promise<{ prompt: string; options: RunOptions }>;
  /** Split a worker's stdout: reply text, PA_META, and whether it is a contentless premature reply. */
  parseOutput(output: string): { cleaned: string; meta: unknown; premature: boolean };
  /** true = an empty trimmed stdout is a failed attempt (telegram); false = success (pwa). */
  emptyOutputIsFailure: boolean;
  onParked(rec: ThreadRecord, info: { parkedUntil: string; firstPark: boolean }): Promise<void>;
  onRetry(rec: ThreadRecord): Promise<void>;
  onFailed(rec: ThreadRecord, info: { reason: string; worker: string }): Promise<void>;
  captureSession(worker: string, result: CommandResult, resource: string): Promise<ThreadSessionInfo | undefined>;
  onDone(rec: ThreadRecord, info: LaneDoneInfo): Promise<void>;
  /** Fire records the wake claimed (fire-and-forget). */
  fire(claimed: ThreadRecord[]): void;
  /** Options for the wake's claim (pwa: serial from the conversation mode). */
  claimOptions(): { serial?: boolean };
  /** false once the host is stopping — the wake claims nothing. */
  canClaim(): boolean;
  /** Release `taskId`-tagged reservations when the record ends terminal (telegram true). */
  releaseReservationsOnTerminal: boolean;
}

export interface ExecuteLaneThreadArgs {
  key: string;
  thread: ThreadRecord;
  adapter: LaneThreadAdapter;
  /** Dispatch seam; absent = pa's runWithFailover. */
  dispatch?: LaneDispatchFn;
}

/** Fire-and-forget executor start, tracked in activeThreadExecutions. */
export function fireLaneThread(args: ExecuteLaneThreadArgs): void {
  const exec = executeLaneThread(args);
  activeThreadExecutions.add(exec);
  void exec.finally(() => activeThreadExecutions.delete(exec));
}

/**
 * Execute one lane thread end-to-end (the Telegram thread lifecycle, AI-203 +
 * WP-H + wall-park + AI-232, transplanted with every channel side effect
 * behind the adapter). This wrapper owns the executor-lifetime activity pump
 * and the in-flight counter; the body below re-derives its own locals.
 */
export async function executeLaneThread(args: ExecuteLaneThreadArgs): Promise<void> {
  const { key } = args;
  const id = args.thread.id;
  const log = args.adapter.logModule;
  const mirror: { status: ThreadRecord['status'] } = { status: args.thread.status };
  let pumpFailures = 0;
  const activityPump = setInterval(() => {
    void getLanePumpTouchFn()(key, id)
      .then(() => getThread(key, id))
      .then((cur) => {
        if (cur) mirror.status = cur.status;
        pumpFailures = 0;
      })
      .catch(() => {
        pumpFailures++;
        if (pumpFailures === LANE_PUMP_FAILURE_WARN_AT) {
          logger.warn(log, 'activity pump failing', { id, key, failures: pumpFailures });
        }
      });
  }, getLaneActivityPumpIntervalMs());
  // Never the exit-blocking handle (the WP-H lesson).
  activityPump.unref();
  const flightKey = `${key}/${id}`;
  inFlightThreadExecutions.set(flightKey, (inFlightThreadExecutions.get(flightKey) ?? 0) + 1);
  try {
    return await executeLaneThreadLifecycle(args, mirror);
  } finally {
    clearInterval(activityPump);
    const left = (inFlightThreadExecutions.get(flightKey) ?? 1) - 1;
    if (left > 0) inFlightThreadExecutions.set(flightKey, left);
    else inFlightThreadExecutions.delete(flightKey);
    if (args.adapter.releaseReservationsOnTerminal) {
      await getThread(key, id)
        .then((rec) => {
          if (rec && (rec.status === 'done' || rec.status === 'failed' || rec.status === 'cancelled')) {
            return releaseReservations({ taskId: id });
          }
        })
        .catch((err) =>
          logger.warn(log, `taskId reservation release failed: ${(err as Error).message}`, { id, key }));
    }
  }
}

async function executeLaneThreadLifecycle(
  args: ExecuteLaneThreadArgs,
  mirror: { status: ThreadRecord['status'] },
): Promise<void> {
  const { key, adapter } = args;
  const id = args.thread.id;
  const log = adapter.logModule;

  async function withHeartbeat<T>(phase: Promise<T>): Promise<T> {
    void touchThread(key, id).catch(() => {}); // fire-and-forget
    const out = await phase;
    void touchThread(key, id).catch(() => {}); // fire-and-forget
    return out;
  }

  // Queue wake: a terminal settle freed a slot — claim the next startable
  // records and hand them to the adapter to fire.
  async function wakeQueue(): Promise<void> {
    if (!adapter.canClaim()) return;
    try {
      const claimed = await withHeartbeat(claimThreadStarts(key, adapter.claimOptions()));
      if (claimed.length > 0) adapter.fire(claimed);
    } catch (err) {
      logger.warn(log, `queue wake failed: ${(err as Error).message}`, { id, key });
    }
  }

  await adapter.onStart(args.thread);

  // Wake entry: queued input arrives as pendingInput, so the FIRST turn is the
  // drained message, not the goal again.
  let mode: 'fresh' | 'resumed' = 'fresh';
  let drainedText = '';
  const initial = await takePendingInput(key, id);
  if (initial.length > 0) {
    drainedText = initial.join('\n\n');
    mode = 'resumed';
    await updateThread(key, id, { status: 'running' }).catch(() => {});
  }

  // AI-232: a dependency-parked record starts FRESH with the upstream handoff.
  let upstream = '';
  if (args.thread.dependsOn?.length) {
    const deps = await Promise.all(args.thread.dependsOn.map((depId) => getThread(key, depId).catch(() => undefined)));
    upstream = renderUpstreamResults(
      deps.flatMap((d) => (d ? [{ id: d.id, title: d.title, status: d.status, lastResult: d.lastResult }] : [])),
    );
  }

  let autoResumes = 0;
  const resource = adapter.resourceFor(args.thread.n);

  for (;;) {
    let rec = await getThread(key, id).catch(() => undefined);
    if (!rec || rec.status === 'cancelled') {
      logger.warn(log, 'stale run discarded', { id, key, phase: 'pre-dispatch', status: rec?.status ?? 'absent' });
      return;
    }

    // Abandonment gate (WP1, 2026-11-24): a record whose EVERY served voice
    // task is already terminal in the ledger has nothing to do — never spawn a
    // worker (or a failover hop) for it. The same probe is handed to the
    // dispatch as `isAbandoned`, so a row cancelled WHILE a worker runs stops
    // the next hop too. Fail-open by the ledger owner: an unreadable ledger
    // yields no terminal ids and changes nothing.
    let abandoned = false;
    const checkAbandoned = async (): Promise<boolean> => {
      if (abandoned) return true;
      const ids = rec?.voiceTaskIds ?? [];
      if (ids.length === 0) return false;
      const terminal = voiceInboxTerminalTaskIds(ids);
      if (terminal.size > 0 && terminal.size === ids.length) {
        abandoned = true;
        logger.info(log, 'dispatch abandoned: every served voice task is already terminal', { id, key, ids });
      }
      return abandoned;
    };
    if (await checkAbandoned()) {
      // A task can join a live record between the probe's snapshot and this
      // close-out (the steer queue arm appends to running records) — re-read
      // before cancelling anything, mirroring the post-run settlement guard:
      // a joined non-terminal task means the record has work again.
      const freshRec = await getThread(key, id).catch(() => undefined);
      const servedIds = freshRec?.voiceTaskIds ?? rec?.voiceTaskIds ?? [];
      const stillAllTerminal =
        servedIds.length > 0 && voiceInboxTerminalTaskIds(servedIds).size === servedIds.length;
      if (stillAllTerminal) {
        await cancelOneThread(key, id).catch(() => false);
        await wakeQueue();
        return;
      }
      abandoned = false;
    }

    // Ownership capture: bumpRunSeq returns the new value atomically with the bump.
    const capturedRunSeq = await bumpRunSeq(key, id).catch(() => undefined);
    if (capturedRunSeq === undefined) {
      logger.warn(log, 'stale run discarded', { id, key, phase: 'bump' });
      return;
    }
    // Persist starting phase for this dispatch (dispatch-durability 2026-10-22, WP-6).
    await updateThread(key, id, { runState: { runSeq: capturedRunSeq, phase: 'starting', since: new Date().toISOString() } }).catch(() => {});
    rec = (await getThread(key, id).catch(() => undefined)) ?? rec;

    // WP1 (2026-11-24): a throw here aborts the lifecycle before the release
    // line below — release this dispatch's own token on the way out, or it
    // outlives its run with no cleaner (the pre-WP1 loop-start sweep was the
    // only orphan cleaner, and it is gone).
    let prepared: Awaited<ReturnType<typeof adapter.prepareDispatch>>;
    try {
      prepared = await adapter.prepareDispatch({
        rec,
        mode,
        drainedText,
        upstream,
        resource,
        isCancelled: () => mirror.status !== 'running' || abandoned || isDispatchInterrupted(resource, capturedRunSeq),
      });
    } catch (err) {
      // The dispatch never started — no cascade can poll this token again.
      clearThreadInterrupt(resource, capturedRunSeq);
      throw err;
    }
    const { prompt, options } = prepared;
    mirror.status = rec.status;

    // Follow-ups v2 (2026-11-15): where THIS dispatch's raw output lands — pa's
    // worker tee (`<paHome>/logs/worker-tee/<contextId>.out`, every CLI). Read
    // by Ask answers and named in the continuation prompt; advisory only.
    const outputLog = typeof options.contextId === 'string' && options.contextId !== ''
      ? join(paHome(), 'logs', 'worker-tee', `${options.contextId}.out`)
      : undefined;
    if (outputLog !== undefined) {
      await updateThread(key, id, { outputLog }).catch(() => {});
    }

    // Capture-at-spawn (operator directive 2026-10-17): the dispatch's CLI
    // session id lands on the record the moment the worker's stream reveals
    // it (every claude event carries session_id), so a run killed mid-work
    // (linger-kill, idle-kill, crash) still leaves a RESUMABLE session for
    // the next follow-up (decideLaneContinuation's resume arm). The clean
    // path's completion capture below is unchanged and stays the last write.
    // The write is ownership-guarded: a run that lost its runSeq (superseded)
    // or an operator-cancelled record never takes a mid-run session.
    let midRunSessionId: string | undefined;
    // ONE serialized store-write chain per dispatch attempt (CI 41530173420,
    // macos+windows 2026-11-02): every mid-run store write is a detached
    // read-check-write whose FINAL state depends on write-completion order —
    // independent promise chains complete in fs order, which inverts on
    // macos/windows threadpools (runState settled back at 'starting' after
    // worker-started; a later hop's session id lost to an earlier hop's late
    // write). Serializing phases + session captures onto ONE chain pins the
    // final state to EVENT order on every platform; the settle path drains
    // the chain (below the dispatch call) so the record never settles, and
    // is never read, ahead of its last mid-run write.
    let storeWriteChain: Promise<void> = Promise.resolve();
    const enqueueStoreWrite = (fn: () => Promise<void>): void => {
      storeWriteChain = storeWriteChain.then(fn).catch(() => {});
    };
    const dispatchOptions: RunOptions = {
      ...options,
      // WP1: the per-hop abandonment probe — workers.ts consults it before
      // every candidate spawn, so a ledger-cancelled row stops the failover
      // cascade mid-chain (the task-cancel incident, 2026-11-24).
      isAbandoned: checkAbandoned,
      onSessionId: (sessionId, worker) => {
        if (sessionId === midRunSessionId) return;
        midRunSessionId = sessionId;
        enqueueStoreWrite(async () => {
          const cur = await getThread(key, id).catch(() => undefined);
          if (!cur || cur.runSeq !== capturedRunSeq || cur.status === 'cancelled') return;
          const session = { session_id: sessionId, worker, started_at: new Date().toISOString() };
          await updateThread(key, id, {
            session,
            // Follow-ups v2: each CLI keeps its own thread entry (D6).
            lineage: withLineage(cur.lineage, session, outputLog !== undefined ? { output_log: outputLog } : {}),
          }).catch(() => {});
          logger.info(log, "lane session captured from the run's stream events", { id, key, worker, session: sessionId });
        });
      },
      // Phase emission (dispatch-durability 2026-10-22, WP-6): persist runState on each phase.
      onDispatchPhase: (ev) => {
        enqueueStoreWrite(async () => {
          const cur = await getThread(key, id).catch(() => undefined);
          if (!cur || cur.runSeq !== capturedRunSeq || cur.status !== 'running') return;
          await updateThread(key, id, {
            runState: {
              runSeq: capturedRunSeq,
              phase: ev.phase,
              since: new Date(ev.at).toISOString(),
              ...(ev.dispatchId ? { dispatchId: ev.dispatchId } : {}),
              ...(ev.pid ? { workerPid: ev.pid } : {}),
              worker: ev.worker,
              ...(ev.commitFreeMb !== undefined ? { commitFreeMb: ev.commitFreeMb } : {}),
            },
          }).catch(() => {});
        });
        // Preserve any caller-supplied onDispatchPhase
        options.onDispatchPhase?.(ev);
      },
    };

    // Worker-run ceiling, PWA arm (2026-10-18, open-bugs P2; idle-from-last-
    // heartbeat ruling 2026-11-25, incident vi-7c448f6c0f2b): a per-dispatch
    // timer bounds the dispatch's IDLE time (armed at dispatch start; the
    // latest hop's armed handle wins — the RunOptions contract). At each fire
    // the run's heartbeat is the worker tee file's mtime (outputLog above):
    // a tee younger than the ceiling means the run is ALIVE AND PRODUCING
    // OUTPUT — it is NOT killed; the same check re-arms itself for the
    // remaining silence budget (ceilingMs - heartbeatAge, floored at 1 ms),
    // so the kill lands exactly ceilingMs after the last heartbeat. A run
    // with no heartbeat file at all has never produced output — killed at the
    // first fire (unchanged from the wall-clock behaviour). At the breach the
    // armed kill handle (worker-exec's killWithMessage via
    // RunOptions.onCeilingArm) ends the run with a runnerKillNote naming the
    // breach and the run lands in the EXISTING failure path below — nothing
    // bespoke. Telegram resources (`topic-*`) are untouched: the bot lane
    // watchdog ceilings its own dispatches with per-class hints (push/build
    // 90 min) this core must not undercut. Fail-open: any arming/clearing
    // error warns and disables the ceiling for THIS dispatch — a broken
    // ceiling never breaks dispatching.
    const ceilingMs = CANFAIL_CEIL && resource.startsWith('pwa-') ? resolvePwaLaneWorkerCeilingMs() : 0;
    let ceilingKill: ((reason: string) => void) | undefined;
    let ceilingTimer: NodeJS.Timeout | undefined;
    let ceilingDone = false;
    const clearCeilingTimer = (): void => {
      ceilingDone = true;
      if (ceilingTimer !== undefined) {
        try { clearTimeout(ceilingTimer); } catch { /* fail-open: a dead timer handle never breaks dispatching */ }
        ceilingTimer = undefined;
      }
    };
    // The ceiling check, named so it can re-arm ITSELF on a deferral. Every
    // timer this arms is unref'd and stored in ceilingTimer, so
    // clearCeilingTimer clears whichever fire is pending, and a fire after
    // the run ended is a no-op on ceilingDone.
    const ceilingCheck = (): void => {
      ceilingTimer = undefined;
      if (ceilingDone) return; // a late fire after the run ended is a no-op
      if (ceilingKill === undefined) {
        logger.warn(log, 'lane worker ceiling breached with no armed kill handle; the run continues kill-less', { id, key, ceilingMs });
        return;
      }
      const heartbeatAgeMs = laneRunHeartbeatAgeMs(outputLog);
      if (heartbeatAgeMs !== undefined && heartbeatAgeMs < ceilingMs) {
        // Heartbeating: never touch the run — re-check when its silence
        // budget would actually expire (exactly ceilingMs after the last
        // heartbeat).
        logger.info(log, 'lane worker ceiling deferred: the run is heartbeating', { id, key, ceilingMs, heartbeatAgeMs });
        ceilingTimer = setTimeout(ceilingCheck, Math.max(1, ceilingMs - heartbeatAgeMs));
        // Never hold the process open for a ceiling tick.
        ceilingTimer.unref?.();
        return;
      }
      logger.warn(log, 'lane worker ceiling breached; killing the worker run', { id, key, ceilingMs, heartbeatAgeMs });
      try {
        ceilingKill(`lane worker idle ceiling - no output for ${ceilingMs}ms (${PWA_LANE_WORKER_CEILING_ENV})`);
      } catch (err) {
        logger.warn(log, `lane ceiling kill handle threw: ${(err as Error).message}`, { id, key });
      }
    };
    if (ceilingMs > 0) {
      try {
        // Progress events ARE heartbeats: the tee path rides to the worker
        // CLI (and everything it runs) so `task_telemetry.py` invocations
        // touch the tee — a worker whose CLI never streams to it (devin/ACP)
        // still heartbeats the idle ceiling through its progress events.
        // Channel is RunOptions.getEnv, NEVER options.env: runWithFailover
        // replaces options.env with the secret_allowlist-filtered subset (and
        // merely making options.env truthy disables secret loading entirely),
        // so a framework-stamped key must ride the post-filter getEnv hook —
        // the same channel worker-exec stamps PA_WORKER_CLI through. The wrap
        // spreads any prior hook first and stamps the heartbeat key LAST, so
        // it composes with other getEnv wrappers in either order (a later
        // wrapper that captures this one as its inner passes the key through).
        if (outputLog !== undefined) {
          const priorGetEnv = dispatchOptions.getEnv;
          dispatchOptions.getEnv = (w) => ({ ...(priorGetEnv?.(w) ?? {}), PA_LANE_HEARTBEAT_FILE: outputLog });
        }
        const priorCeilingArm = dispatchOptions.onCeilingArm;
        dispatchOptions.onCeilingArm = (kill, info) => {
          try {
            priorCeilingArm?.(kill, info); // chain (none today on the pwa path)
            ceilingKill = kill; // every failover hop re-arms; the LATEST handle wins
          } catch (err) {
            ceilingKill = undefined;
            clearCeilingTimer();
            logger.warn(log, 'lane worker ceiling arm failed; ceiling disabled for this dispatch', { id, key, error: err instanceof Error ? err.message : String(err) });
          }
        };
        ceilingTimer = setTimeout(ceilingCheck, ceilingMs);
        // Never hold the process open for a ceiling tick.
        ceilingTimer.unref?.();
      } catch (err) {
        clearCeilingTimer();
        ceilingKill = undefined;
        logger.warn(log, 'lane worker ceiling setup failed; ceiling disabled for this dispatch', { id, key, error: err instanceof Error ? err.message : String(err) });
      }
    }

    let run: LaneDispatchRun;
    try {
      run = args.dispatch ? await args.dispatch(prompt, dispatchOptions) : await runWithFailover(prompt, dispatchOptions);
    } catch (err) {
      run = { worker: 'unknown', result: { success: false, output: '', error: (err as Error).message, exitCode: null } };
    } finally {
      clearCeilingTimer(); // every exit path: success, fail, cancel, supersede, throw
    }

    // Drain the serialized mid-run write chain: the settle path's ownership
    // read and every store write below must observe (and follow) the run's
    // final phase/session state, never race it. The chain never rejects —
    // each link is caught in enqueueStoreWrite.
    await storeWriteChain;

    // This dispatch's own cancellation token, read ONCE and released here:
    // its cascade has fully returned, so no further isCancelled poll can
    // matter, and a token must never outlive its run. Reading it from the
    // per-dispatch token set (not a shared resource slot) is what makes a
    // redirect on the same resource unable to un-cancel this run.
    const interrupted = isDispatchInterrupted(resource, capturedRunSeq);
    clearThreadInterrupt(resource, capturedRunSeq);

    // Ownership gate BEFORE any side effect or store write.
    const after = await getThread(key, id).catch(() => undefined);
    // An interrupted (or abandoned) run that did NOT succeed writes nothing
    // and never retries: whoever signalled it owns what happens next. Without
    // this, a killed run that returned before the interrupter bumped runSeq
    // read as a failed attempt and re-dispatched the OLD turn beside the
    // redirect's refire. A run that finished successfully despite the signal
    // (the stop came too late) is still honoured below (T-SIG1). An abandoned
    // run (every served voice task already terminal) must not record a bogus
    // failure or retry either.
    // Abandoned work is discarded regardless of the outcome: a cancelled
    // task's answer has nowhere to land (task_complete refuses
    // `cancelled -> done`). An interrupted run keeps the T-SIG1 doctrine —
    // only a non-success is discarded; a late success is still honoured.
    if (abandoned || (interrupted && run.result.success !== true)) {
      logger.info(log, 'interrupted run discarded', { id, key, capturedRunSeq, ...(abandoned ? { abandoned: true } : {}) });
      // Abandoned (WP1, 2026-11-24): a ledger-only cancel leaves NO other
      // owner for this record — settle it here or it sits `running` on a
      // maxRunning slot until reconcile's grace closes it. Re-read first: a
      // task that joined mid-run (the steer queue arm appends to a live
      // record) means the record is not all-terminal anymore — leave it for
      // that refire instead of closing it out from under the joined task.
      if (abandoned) {
        const freshRec = await getThread(key, id).catch(() => undefined);
        const servedIds = freshRec?.voiceTaskIds ?? rec?.voiceTaskIds ?? [];
        const stillAllTerminal =
          servedIds.length > 0 && voiceInboxTerminalTaskIds(servedIds).size === servedIds.length;
        if (stillAllTerminal) {
          await cancelOneThread(key, id).catch(() => false);
          await wakeQueue();
        }
      }
      return;
    }
    if (!after || after.runSeq !== capturedRunSeq || after.status === 'cancelled') {
      logger.warn(log, 'stale run discarded', {
        id,
        key,
        capturedRunSeq,
        currentRunSeq: after?.runSeq ?? null,
        status: after?.status ?? 'absent',
      });
      return;
    }

    const parsed = adapter.parseOutput(run.result.output);
    const emptyFailure = adapter.emptyOutputIsFailure && run.result.output.trim() === '';
    if (!run.result.success || emptyFailure || parsed.premature) {
      if (parsed.premature) {
        logger.warn(log, 'premature-async-reply suppressed into retry ladder', { id, key, chars: parsed.cleaned.length, excerpt: parsed.cleaned.slice(0, 120) });
      }
      const wallUnavailable = !run.result.success && run.result.error === NO_WORKERS_AVAILABLE_ERROR;
      // Model-cap hold expiry (2026-11-04 fleet-recovery WP-D): runWithFailover
      // stamped the result when its bounded hold behind a busy per-model slot
      // expired. A busy slot is resource unavailability, never a worker fault —
      // the task parks on the SAME revival ladder as a workers wall instead of
      // closing failed over work that may already be done (the incident failed
      // a task 4s after it posted its finished verification step). An UNstamped
      // refusal (noFallback / a genuinely faulting worker) keeps the failure
      // path — the stamp is the discriminator, and M6-style controls pin it.
      const capBusyExpiry = !run.result.success && run.result.modelCapHoldExpired === true;
      // Concurrent-dispatch contention (WL-3, 2026-11-11 incident): runWithFailover
      // stamped the result when its bounded DDS-C hold behind a live dispatch on
      // the same resource expired with the resource STILL busy. A busy resource
      // is resource unavailability, never a worker fault — the task parks on the
      // SAME revival ladder as a workers wall instead of closing failed over work
      // that may already be done (the incident closed three voice tasks FAILED
      // with "worker already active on this resource" minutes after the bot
      // restart). The stamp is the discriminator; an unstamped refusal keeps the
      // failure path.
      const contentionHoldExpiry = !run.result.success && run.result.workerHoldExpired === true;
      const resourceUnavailable = wallUnavailable || capBusyExpiry || contentionHoldExpiry;
      if (resourceUnavailable) {
        const parksSoFar = after.unavailableParks ?? 0;
        if (parksSoFar < THREAD_PARK_VALVE) {
          const delayMin = THREAD_PARK_LADDER_MINUTES[Math.min(parksSoFar, THREAD_PARK_LADDER_MINUTES.length - 1)];
          const parkedUntil = new Date(Date.now() + delayMin * 60_000).toISOString();
          await withHeartbeat(updateThread(key, id, {
            status: 'queued',
            parkedUntil,
            unavailableParks: parksSoFar + 1,
            parkKind: (contentionHoldExpiry ? 'contention' : capBusyExpiry ? 'cap' : 'wall') as ParkKind,
            lastError: (redactSecrets(contentionHoldExpiry ? CONTENTION_PARK_REASON : capBusyExpiry ? CAP_BUSY_PARK_REASON : run.result.error as string) as string).slice(0, 300),
          }).catch(() => {}));
          await adapter.onParked(after, { parkedUntil, firstPark: parksSoFar === 0 });
          logger.info(log, contentionHoldExpiry
            ? `contention-park: another dispatch still holds the resource past the hold budget; revival no earlier than ${parkedUntil}`
            : capBusyExpiry
              ? `cap-park: the helper's slot stayed busy past the hold budget; revival no earlier than ${parkedUntil}`
              : `wall-park: all workers unavailable; revival no earlier than ${parkedUntil}`, { id, key, parksSoFar, delayMinutes: delayMin });
          return;
        }
        logger.warn(log, `wall-park valve: giving up after ${parksSoFar} availability parks`, { id, key });
      }
      // Brief 01 (2026-11-03, item 4): the reason lands on the operator's task
      // card — plain language, no raw error tokens standing alone. A raw
      // run.result.error stays as DETAIL after a plain prefix, clipped to 160
      // chars on a whitespace boundary; the NO_WORKERS_AVAILABLE_ERROR
      // constant itself and the equality test above are machine-side wiring
      // and stay untouched.
      const clipDetail = (raw: string): string => {
        if (raw.length <= 160) return raw;
        const cut = raw.slice(0, 160);
        // Back to the last whitespace so no partial token rides (spec: clip
        // to 160 chars on a whitespace boundary).
        const lastSpace = /\s\S*$/.exec(cut);
        return (lastSpace ? cut.slice(0, lastSpace.index) : cut).trimEnd();
      };
      const unavailableGiveUpReason = capBusyExpiry
        ? 'The helper stayed busy on other runs'
        : 'Every helper was busy or unavailable';
      const rawReason = resourceUnavailable
        ? (after.unavailableParks ?? 0) > 0
          ? `${unavailableGiveUpReason} — it will not auto-retry this time (parked ${after.unavailableParks ?? 0} times)`
          : `${unavailableGiveUpReason} — it will not auto-retry this time`
        : run.result.error
          ? `The helper run failed: ${clipDetail(run.result.error)}`
          : (!run.result.success ? 'A helper run stopped unexpectedly'
            : parsed.premature ? 'premature async reply (contentless launched/waiting promise)'
            : 'The helper returned nothing usable');
      const reason = (redactSecrets(rawReason) as string).slice(0, 300);
      if (after.lane === 'chat') {
        // Topic-chat lane: a failed chat turn never retries and never fails —
        // it parks idle with the error; the next operator turn re-drives it.
        await withHeartbeat(updateThread(key, id, { status: 'queued', lastError: reason }).catch(() => {}));
        logger.warn(log, 'chat lane turn failed; the record parks idle until the next operator turn', { id, key, reason });
        await wakeQueue();
        return;
      }
      const newAttempts = after.attempts + 1;
      if (newAttempts < TOPIC_THREAD_MAX_ATTEMPTS && !resourceUnavailable) {
        await withHeartbeat(updateThread(key, id, { attempts: newAttempts, lastError: reason, unavailableParks: 0, parkKind: undefined }).catch(() => {}));
        await adapter.onRetry(after);
        continue; // same turn, rebuilt prompt (now attempt 2)
      }
      await withHeartbeat(updateThread(key, id, { attempts: newAttempts, lastError: reason, status: 'failed', ...(resourceUnavailable ? {} : { unavailableParks: 0, parkKind: undefined }) }).catch(() => {}));
      // Follow-ups v2: the items this run took were delivered to a turn that
      // failed (their tasks fail with it) — never re-deliver them.
      await withHeartbeat(settleTakenItems(key, id, capturedRunSeq).catch(() => [] as string[]));
      await adapter.onFailed(after, { reason, worker: run.worker });
      await wakeQueue();
      return;
    }

    // Success.
    const captured = await withHeartbeat(adapter.captureSession(run.worker, run.result, resource));
    const lastResult = redactSecrets(parsed.cleaned) as string;
    // A chat record never reaches 'done': idle (no queued input) it parks
    // 'queued'; with input waiting it stays 'running' and drains below.
    const chatIdle = after.lane === 'chat'
      && ((await getThread(key, id).catch(() => undefined))?.pendingInput.length ?? 0) === 0;
    // Race 1b (audit-fix wave AF-08): a stop, or a newer run's bumpRunSeq,
    // that landed during the awaits since the ownership gate wins. The write
    // applies only while the record is not cancelled and still on this run's
    // runSeq; otherwise the finished result is stale and nothing is delivered
    // (no reply, no PA_META harvest, no close-resume arm). A store error keeps
    // today's behaviour: the result is still delivered.
    const wrote = await withHeartbeat(updateThreadIfActive(key, id, capturedRunSeq, {
      ...(after.lane === 'chat' ? (chatIdle ? { status: 'queued' as const } : {}) : { status: 'done' as const }),
      lastResult,
      unavailableParks: 0,
      parkKind: undefined,
      ...(captured
        ? {
            session: captured,
            // Follow-ups v2: the serving CLI's own thread entry (D6).
            lineage: withLineage(
              ((await getThread(key, id).catch(() => undefined)) ?? after).lineage,
              captured,
              outputLog !== undefined ? { output_log: outputLog } : {},
            ),
          }
        : {}),
    }).catch(() => true));
    if (!wrote) {
      logger.warn(log, 'stale run discarded', { id, key, capturedRunSeq, stage: 'done-write' });
      return;
    }
    // Follow-ups v2: the items this run took were answered in this turn.
    await withHeartbeat(settleTakenItems(key, id, capturedRunSeq).catch(() => [] as string[]));
    await adapter.onDone(after, { cleaned: parsed.cleaned, meta: parsed.meta, lastResult, worker: run.worker, output: run.result.output });
    if (chatIdle) {
      await wakeQueue();
      return;
    }

    // Pending-input drain: queued input becomes the next resumed turn; over
    // MAX_AUTO_RESUMES_PER_CHAIN the record parks 'queued' and wakes the queue.
    const afterRun = await getThread(key, id).catch(() => undefined);
    if (!afterRun || afterRun.status === 'cancelled') return;
    if (hasPendingWork(afterRun) && autoResumes < MAX_AUTO_RESUMES_PER_CHAIN) {
      autoResumes++;
      // Race 1 (audit-fix wave AF-19): the take and the `running` write are ONE
      // locked step that refuses a record a stop (or a newer run's bumpRunSeq)
      // took since the read above. The queued input then stays on the record and
      // nothing runs. A store error keeps today's outcome (nothing taken, the
      // run ends).
      const taken = await withHeartbeat(takePendingInputIfActive(key, id, capturedRunSeq).catch(() => [] as string[]));
      if (taken === null) {
        logger.warn(log, 'stale run discarded', { id, key, capturedRunSeq, stage: 'drain' });
        return;
      }
      drainedText = taken.join('\n\n');
      if (!drainedText) return;
      mode = 'resumed';
      continue;
    }
    if (hasPendingWork(afterRun)) {
      await withHeartbeat(updateThread(key, id, { status: 'queued' }).catch(() => {}));
      logger.warn(log, 'auto-resume cap reached; steer inputs left queued; record parked as queued for the next wake', {
        id,
        key,
        queued: afterRun.pendingInput.length,
        cap: MAX_AUTO_RESUMES_PER_CHAIN,
      });
      await wakeQueue();
      return;
    }
    await wakeQueue();
    return;
  }
}

export * from './close-resume.js';
