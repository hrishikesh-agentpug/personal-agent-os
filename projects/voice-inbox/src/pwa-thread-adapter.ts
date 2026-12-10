/**
 * PWA lanes on the unified lane engine (unified routing brain phase D) — the
 * pa-core thread store + executor (pa/src/lib/lane-engine/) run the pwa
 * channel's lane turns; this module is the pwa side: the adapter (prompt and
 * options from lane-executor.ts's own builder, no FYI surface, PA_META
 * through the lane vocabulary), the claim steps (landing record, claims log),
 * the route-entry enqueue and the fleet-return wake.
 *
 * Thin-engine failure doctrine kept (phase-D spec D-D2): a failed or dropped
 * run leaves its ledger task to the placement fallback — it never marks it.
 * pa-free at import time: every pa/dist symbol arrives through PwaThreadDeps
 * (type-only `typeof import(...)` specifiers vanish at emit).
 */
import { mkdirSync } from 'node:fs';
import { spawn } from 'node:child_process';
import { createRequire } from 'node:module';
import { join } from 'node:path';
import { paHome, voiceInboxDir } from './config.js';
import { TERMINAL_TASK_STATES, openLedger, tenantRoleCached } from './ledger.js';
import { laneResource } from './channel-engine-lanes.js';
import { answerTurnPaths, readAnswerTurn } from './answer-resume.js';
import { isSameJobGoal } from './samejob-guard.js';
import { repoRootFromModule } from './repo-root.js';
import { resolvePythonCommand } from './python-command.js';
import {
  markLaneTasksRunning,
  markLaneTasksParked,
  markTasksFailed,
  selectNonTerminalTaskIds,
  selectResumableTaskIds,
} from './lane-ledger-sync.js';
import {
  appendLaneClaim,
  prepareLaneDispatch,
  runPwaMetaActions,
  type ExecutorRouteEntry,
  type LaneDispatch,
  type LaneExecutorDeps,
  type LaneLog,
} from './lane-executor.js';

type ThreadStoreModule = typeof import('../../../pa/dist/src/lib/lane-engine/thread-store.js');
type LaneEngineModule = typeof import('../../../pa/dist/src/lib/lane-engine/executor.js');
type PwaLanesModule = typeof import('../../../pa/dist/src/lib/lane-engine/pwa-lanes.js');
type ThreadRecord = import('../../../pa/dist/src/lib/lane-engine/thread-store.js').ThreadRecord;
type LaneThreadAdapter = import('../../../pa/dist/src/lib/lane-engine/executor.js').LaneThreadAdapter;
type LaneDispatchFn = import('../../../pa/dist/src/lib/lane-engine/executor.js').LaneDispatchFn;
type RunOptions = import('../../../pa/dist/src/types.js').RunOptions;
type CommandResult = import('../../../pa/dist/src/types.js').CommandResult;

export interface PwaThreadDeps {
  /** The legacy executor deps (pa surface, dirs, runTurnFn seam, active flag). */
  laneDeps: LaneExecutorDeps;
  store: ThreadStoreModule;
  engine: LaneEngineModule;
  pwaLanes: PwaLanesModule;
  log: LaneLog;
  /** Dispatch-durability WP-8: lane liveness predicate and ledger task states for enqueue/fire idempotency. */
  durability?: {
    laneLiveness: typeof import('../../../pa/dist/src/lib/lane-engine/lane-liveness.js');
    taskStates: (ids: readonly string[]) => Map<string, { state: string }>;
  };
  /** Follow-ups v2, answered-while-parked (2026-12-01): called first when a
   *  record's run settles (done or failed), before the executor decides whether
   *  queued input becomes the next turn. */
  settleFollowups?: (input: { key: string; rec: ThreadRecord }) => Promise<void>;
}

/** A record → the legacy dispatch job shape (claims log, PA_META, runTurnFn). */
export function jobFromRecord(key: string, rec: ThreadRecord): LaneDispatch {
  return {
    key,
    th: rec.n,
    resource: laneResource(key, rec.n),
    task_ids: [...(rec.voiceTaskIds ?? [])],
    text: rec.goal,
    q_id: rec.pwa?.qId ?? '',
    started_at: rec.updatedAt,
    ...(rec.pwa?.queuedTs !== undefined ? { queued_ts: rec.pwa.queuedTs } : {}),
    ...(rec.pwa?.steer !== undefined ? { steer: rec.pwa.steer } : {}),
    ...(rec.pwa?.decision !== undefined ? { decision: rec.pwa.decision } : {}),
    ...(rec.pwa?.priorSessionPath !== undefined ? { prior_session_path: rec.pwa.priorSessionPath } : {}),
    // §0.5 (routing-brain-owns-dispatch, 2026-10-19): the intake brain's
    // resume answer becomes the dispatch's PA_ROUTING_RESUME word input
    // (lane-executor's premise gate).
    ...(rec.pwa?.resume !== undefined ? { resume: rec.pwa.resume } : {}),
    ...(rec.conversationId !== undefined ? { conversation_id: rec.conversationId } : {}),
  };
}

type PwaFields = NonNullable<ThreadRecord['pwa']>;

/** Redirect task ids kept on a record (rapid redirects merge into one turn). */
const REDIRECT_IDS_KEPT = 10;

function redirectIdsOf(pwa: ThreadRecord['pwa']): string[] {
  const ids = (pwa as { redirectTaskIds?: unknown } | undefined)?.redirectTaskIds;
  return Array.isArray(ids) ? ids.filter((id): id is string => typeof id === 'string') : [];
}

/** `pwa` with one more redirect task id. `pwa.steer` cannot mark the turn: it
 *  is never cleared, so later ordinary turns of the record still carry it. */
export function withRedirect(pwa: ThreadRecord['pwa'], taskId: unknown): PwaFields {
  if (typeof taskId !== 'string' || taskId === '') return pwa ?? {};
  const redirectTaskIds = [...redirectIdsOf(pwa).filter((id) => id !== taskId), taskId].slice(-REDIRECT_IDS_KEPT);
  return { ...(pwa ?? {}), redirectTaskIds } as PwaFields;
}

/** Stamp the redirect onto an existing record. Never throws: a failed stamp
 *  only means the turn reuses the stored routing decision. */
export async function markRedirect(d: PwaThreadDeps, key: string, recId: string, taskId: unknown): Promise<void> {
  try {
    const rec = await d.store.getThread(key, recId);
    if (rec !== undefined) await d.store.updateThread(key, recId, { pwa: withRedirect(rec.pwa, taskId) });
  } catch (err) {
    d.log('warn', `redirect mark failed: ${(err as Error).message}`, { key, thread: recId });
  }
}

/** True while this dispatch applies a redirect: it takes a redirect item, or a
 *  redirect task the record holds is still open (so a retry stays a redirect
 *  and a turn after its answer does not). A redirect task waiting on its own
 *  question is not open here: a later ordinary turn of the record (a new
 *  prompt with its own route-line carry) must keep that carry. */
function isRedirectTurn(rec: ThreadRecord): boolean {
  const items = (rec.pendingItems ?? []).filter((i) => i.kind === 'redirect' && i.takenRunSeq !== undefined);
  if (items.some((i) => i.takenRunSeq === rec.runSeq)) return true;
  const held = new Set(rec.voiceTaskIds ?? []);
  const ids = [...redirectIdsOf(rec.pwa).filter((id) => held.has(id)), ...items.flatMap((i) => i.taskIds)];
  return selectResumableTaskIds(ids).length > 0;
}

/** Follow-ups v2: the turn text for follow-up items on a record with no
 *  session to resume — the goal, its answer so far (or that it has not run
 *  yet), then the messages. */
export function composeSessionlessTurn(goal: string, lastResult: string | undefined, drained: string): string {
  const prior = (lastResult ?? '').trim().slice(0, 400);
  return `## Goal
${goal}

## Prior result
${prior !== '' ? prior : '(none yet — the goal has not been answered: do it first, then the new message)'}

## New message
${drained}`;
}

/** The pwa adapter for one lane key. */

// --- answer-completeness WP-D (2026-10-30): resume-on-close at settle --------
// A dispatched lane record that settles DONE while any of its ledger task rows
// is still open used to have those rows closed with the worker's last text
// (the WP-4 completion arm: `task_complete.py --summary <reply> --short
// <first sentence>`). That retired arm was the PWA twin of the bot's
// salvage-close sweep (answer-completeness SPEC C7): a holding note became the
// answer card. The replacement, mirroring the bot's settle arm (WP-C): onDone
// selects the RESUMABLE rows (`selectResumableTaskIds` — non-terminal minus
// awaiting_input, lane-ledger-sync.ts) minus the live async-work tracked ids
// (`liveTrackedTaskIds` — a tracked run owns its own turn), and arms pa-core's
// close-resume primitive through the engine module: ONE bound nudge
// (`ThreadRecord.closeResumes`, CLOSE_RESUME_MAX) queued into the record's
// pendingInput, which the executor core drains as a RESUMED turn carrying the
// captured session; one task_telemetry.py progress post per resumed task; on
// the spent bound ('exhausted') a task_input.py choice ask per task. Outcomes
// that are neither 'queued' nor 'exhausted' are logged and left to the next
// settle pass — never treated as a permanent give-up. A SESSIONLESS record
// (capture-at-spawn makes those rare) re-runs its whole goal fresh with the
// nudge dropped (prepareDispatch's resume arm passes `resume: undefined`);
// carrying the nudge would mean editing lane-executor.ts prepareLaneDispatch,
// which is out of this wave's scope (SPEC R4). onFailed still marks a FAILED
// record's still-open rows `failed` through the TS transition gate (WP-4).

/** WP-4 can-fail neuter flag (vi can-fail neuter technique): a runtime flag
 *  the compiler cannot fold. true ONLY for the WP-4 can-fail proof — it
 *  disables the child-env scrub so the adapter env assertion goes red.
 *  Shipped value false; never true outside the proof. */
const CANFAIL_KEEP_WORKER_ENV = false;

/** The child env: a copy of process.env with the worker-identity and routing
 *  provenance keys DELETED — the loopback guard in task_complete.py reads
 *  `PA_WORKER_DISPATCH_ID` from the env it is handed and must fail open
 *  honestly (absent = no identity), and provenance stamping must never
 *  inherit the server's stale worker identity. The prefix scrub covers the
 *  pinned five (`PA_WORKER_DISPATCH_ID`/`_RESOURCE`/`_CLI`/`_MODEL`/
 *  `_EFFORT`) plus every `PA_ROUTING_*` key. Pin: adapter test PA11b (never
 *  remove it — wave spec R7). */
function armChildEnv(): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = {};
  for (const [k, v] of Object.entries(process.env)) {
    if (v === undefined) continue;
    if (!CANFAIL_KEEP_WORKER_ENV && (k.startsWith('PA_WORKER_') || k.startsWith('PA_ROUTING_'))) continue;
    env[k] = v;
  }
  return env;
}

/** A wedged ledger script must never hold the settle hook: the spawn's kill
 *  timer (child.kill() + warn) fires at this age. */
const RESUME_SPAWN_KILL_MS = 30_000;

/** Task ids named by LIVE, working-state async-work registry rows. The one
 *  row filter of this module (settle arm + liveness sweep); throws when the
 *  reader does. */
async function liveRowTaskIds(now: number = Date.now(), windowMs?: number): Promise<Set<string>> {
  const req = createRequire(import.meta.url);
  const mod = req('../../../pa/dist/src/lib/observations.js') as {
    readLiveAsyncWork?: (now?: number, opts?: { windowMs?: number }) => Promise<unknown>;
  };
  const out = new Set<string>();
  if (typeof mod.readLiveAsyncWork !== 'function') return out;
  const rows = await mod.readLiveAsyncWork(now, windowMs !== undefined ? { windowMs } : {});
  if (!Array.isArray(rows)) return out;
  for (const row of rows) {
    if (!row || typeof row !== 'object') continue;
    const o = row as Record<string, unknown>;
    if (o.live !== true) continue;
    const state = String(o.state ?? '');
    if (state !== 'started' && state !== 'running' && state !== 'blocked') continue;
    if (typeof o.taskId === 'string' && o.taskId !== '') out.add(o.taskId);
  }
  return out;
}

/** Live task ids in the async-work registry (`readLiveAsyncWork`, lazily
 *  required from pa/dist — the system-surface.ts reader pattern, so this
 *  module stays pa-free at import time). A row that is live, in a working
 *  state (started/running/blocked) and names a task means a tracked run owns
 *  that turn: the resume arm must exclude it. ALSO excludes tasks whose
 *  tracked run ENDED within the last 30 minutes — the completion wake owns
 *  those turns (WP-1, 2026-11-09). Fail-open: any failure (or an old pa build
 *  without the seam) reads as an empty set — the same no-restriction rule as
 *  the other ledger readers. */
async function liveTrackedTaskIds(): Promise<Set<string>> {
  try {
    const req = createRequire(import.meta.url);
    const mod = req('../../../pa/dist/src/lib/observations.js') as {
      recentlyEndedTrackedTaskIds?: (now?: number, windowMs?: number) => Promise<Set<string>>;
    };
    const out = await liveRowTaskIds();
    // Also exclude recently-ended tracked runs — the completion wake owns them.
    if (typeof mod.recentlyEndedTrackedTaskIds === 'function') {
      const recentlyEnded = await mod.recentlyEndedTrackedTaskIds(Date.now());
      for (const id of recentlyEnded) out.add(id);
    }
    return out;
  } catch {
    return new Set<string>();
  }
}

let liveTrackedImpl: () => Promise<Set<string>> = liveTrackedTaskIds;

/** Test seam: the settle arm's tracked-ids read (the adapter tests must never
 *  scan the real registry); undefined restores the production impl. */
export function _setPwaThreadAdapterLiveTrackedForTest(fn: (() => Promise<Set<string>>) | undefined): void {
  liveTrackedImpl = fn ?? liveTrackedTaskIds;
}

type SpawnImpl = typeof spawn;

let spawnImpl: SpawnImpl = spawn;

/** WP-4 test seam, reused by WP-D: the settle arm's ledger-script spawn
 *  (adapter tests never run a real subprocess — the file's established
 *  module-seam pattern); undefined restores node's spawn. */
export function _setPwaThreadAdapterSpawnForTest(fn: SpawnImpl | undefined): void {
  spawnImpl = fn ?? spawn;
}

/** One ledger-script spawn for the settle arm (the WP-4 completion-arm spawn
 *  shape, reused): absolute script path, armChildEnv() (no worker-identity or
 *  routing provenance), windowsHide, captured stderr, non-zero exit warned —
 *  no retry, no fallback write. A wedged script is killed at 30 s so it can
 *  never hold onDone past the lane watchdog. */
async function spawnLedgerScript(
  script: string,
  args: readonly string[],
  what: string,
  taskId: string,
  resource: string,
  log: (level: 'info' | 'warn' | 'error', msg: string, ctx?: Record<string, unknown>) => void,
): Promise<boolean> {
  const repo = repoRootFromModule(import.meta.url);
  try {
    const child = spawnImpl(
      resolvePythonCommand(),
      [join(repo, 'projects', 'voice-inbox', 'scripts', script), ...args],
      { cwd: repo, env: armChildEnv(), windowsHide: true },
    );
    let stderr = '';
    child.stderr?.on('data', (chunk: Buffer) => {
      stderr += chunk.toString();
    });
    let timedOut = false;
    const timer = setTimeout(() => {
      timedOut = true;
      try {
        child.kill();
      } catch {
        /* already dead */
      }
      log('warn', `${what} for ${taskId} wedged past 30s — killed`, { task_id: taskId, resource, phase: 'ledger-write' });
    }, RESUME_SPAWN_KILL_MS);
    timer.unref?.();
    try {
      const code = await new Promise<number | null>((resolvePromise) => {
        child.on('error', () => resolvePromise(null));
        child.on('close', (c) => resolvePromise(c));
      });
      if (!timedOut && code !== 0) {
        log('warn', `${what} for ${taskId} failed (exit ${String(code)}): ${stderr.trim().slice(0, 200)}`, {
          task_id: taskId,
          resource,
        });
      }
      return !timedOut && code === 0;
    } finally {
      clearTimeout(timer);
    }
  } catch (err) {
    log('warn', `${what} for ${taskId} failed: ${(err as Error).message}`, { task_id: taskId, resource });
    return false;
  }
}
// --- end resume-on-close helpers ---------------------------------------------

// --- run heartbeat (2026-12-04) -----------------------------------------------
// While a PWA lane dispatch is in flight, the ADAPTER stamps
// tasks.last_heartbeat_at for every task the dispatch owns. No event row is
// written, so the "last progress" clock silence watchers read stays truthful.

/** Injectable heartbeat config. Sourced from `d.laneDeps.runHeartbeat` when
 *  present; read STRUCTURALLY there because `LaneExecutorDeps` lives in
 *  lane-executor.ts (the field is optional and absent in production). */
export interface RunHeartbeatConfig {
  /** Tick cadence while a dispatch is in flight (default 60_000 ms). */
  intervalMs?: number;
}

const RUN_HEARTBEAT_INTERVAL_MS = 60_000;
/** Consecutive failing ticks after which the timer stops (circuit breaker:
 *  a broken ledger write must not warn forever). */
const RUN_HEARTBEAT_MAX_FAILURES = 5;

/** Start the run heartbeat for one in-flight dispatch; returns `undefined` (no
 *  timer at all) for a record carrying no voice task ids. Beats once at once,
 *  then every interval, re-reading the record's ids each time. `stop()` is
 *  idempotent and is called from a `finally` around the dispatch await. The
 *  writer itself ignores unknown and terminal tasks. The interval is
 *  `unref`'d — it must never keep the process alive. */
function startRunHeartbeat(key: string, rec: ThreadRecord, d: PwaThreadDeps): { stop: () => void } | undefined {
  const taskIds = (rec.voiceTaskIds ?? []).filter((id) => typeof id === 'string' && id !== '');
  if (taskIds.length === 0) return undefined;
  const cfg = (d.laneDeps as LaneExecutorDeps & { runHeartbeat?: RunHeartbeatConfig }).runHeartbeat;
  const intervalMs = cfg?.intervalMs ?? RUN_HEARTBEAT_INTERVAL_MS;
  const resource = laneResource(key, rec.n);

  // The ids at start plus any a mid-run steer appended to the stored record
  // since (appendVoiceTaskIds). A failed read falls back to the start set.
  const ownedIds = async (): Promise<string[]> => {
    try {
      const cur = await d.store.getThread(key, rec.id);
      return [...new Set([...taskIds, ...(cur?.voiceTaskIds ?? []).filter((id) => typeof id === 'string' && id !== '')])];
    } catch {
      return taskIds;
    }
  };

  return startBeatLoop({
    name: 'run heartbeat',
    scope: resource,
    ctx: { resource, key },
    intervalMs,
    log: d.log,
    targets: async () => (await ownedIds()).map((id) => ({ id, resource })),
  });
}

/** The one heartbeat timer: beats once at once, then every interval, through
 *  `task_telemetry.py heartbeat`; stops after RUN_HEARTBEAT_MAX_FAILURES
 *  consecutive failed ticks or when `isActive` turns false. */
function startBeatLoop(o: {
  name: string;
  scope: string;
  ctx: Record<string, unknown>;
  intervalMs: number;
  log: LaneLog;
  targets: () => Promise<Array<{ id: string; resource: string }>>;
  isActive?: () => boolean;
}): { stop: () => void } {
  let settled = false;
  let failures = 0;
  let timer: ReturnType<typeof setInterval> | undefined;

  const stop = (): void => {
    if (settled) return;
    settled = true;
    if (timer !== undefined) clearInterval(timer);
  };

  const fail = (): void => {
    failures += 1;
    o.log('warn', `${o.name} tick failed (${o.scope}, ${failures}/${RUN_HEARTBEAT_MAX_FAILURES})`, o.ctx);
    if (failures >= RUN_HEARTBEAT_MAX_FAILURES) {
      o.log('warn', `${o.name} stopped after ${failures} consecutive failed ticks (${o.scope})`, o.ctx);
      stop();
    }
  };

  const tick = (): void => {
    if (o.isActive !== undefined && !o.isActive()) stop();
    if (settled) return;
    void o
      .targets()
      .then(async (targets) => {
        if (settled) return;
        const results = await Promise.all(
          targets.map(({ id, resource }) =>
            spawnLedgerScript('task_telemetry.py', ['heartbeat', '--task', id], o.name, id, resource, o.log),
          ),
        );
        if (settled) return;
        if (results.every(Boolean)) failures = 0;
        else fail();
      })
      .catch(() => {
        if (!settled) fail();
      });
  };

  timer = setInterval(tick, o.intervalMs);
  timer.unref?.();
  tick();
  return { stop };
}

/** Seams of the server-wide liveness sweep (all absent in production). */
export interface LivenessSweepConfig {
  intervalMs?: number;
  now?: () => number;
  /** The live tracked-run task ids (default: the async-work registry). */
  trackedIds?: (now: number) => Promise<Set<string>>;
}

/** Registry window of the sweep: a tracked run writes no row between start and
 *  exit, so the reader's default window would drop a long run. The reader's own
 *  pid + file-freshness liveness rule still decides. */
const SWEEP_REGISTRY_WINDOW_MS = 24 * 60 * 60 * 1000;

/** The server-side liveness sweep: beats the work no in-process dispatch await
 *  covers — records restart adoption is watching, and tasks named by live
 *  tracked background runs. One per server; the writer skips terminal tasks. */
export function startLivenessSweep(
  d: Pick<PwaThreadDeps, 'store' | 'log'> & {
    watched: () => Array<{ key: string; recId: string }>;
    isActive?: () => boolean;
  },
  cfg: LivenessSweepConfig = {},
): { stop: () => void } {
  const now = cfg.now ?? Date.now;
  const trackedIds = cfg.trackedIds ?? ((at: number) => liveRowTaskIds(at, SWEEP_REGISTRY_WINDOW_MS));
  let registryDown = false; // warn once per outage, not every tick
  return startBeatLoop({
    name: 'liveness sweep',
    scope: 'server',
    ctx: {},
    intervalMs: cfg.intervalMs ?? RUN_HEARTBEAT_INTERVAL_MS,
    log: d.log,
    isActive: d.isActive,
    targets: async () => {
      const byId = new Map<string, string>();
      for (const { key, recId } of d.watched()) {
        const rec = await d.store.getThread(key, recId).catch(() => undefined);
        if (rec === undefined || rec.status !== 'running') continue;
        for (const id of rec.voiceTaskIds ?? []) {
          if (typeof id === 'string' && id !== '') byId.set(id, laneResource(key, rec.n));
        }
      }
      // An unreadable registry must not stop the adopted records' beats.
      let tracked = new Set<string>();
      try {
        tracked = await trackedIds(now());
        registryDown = false;
      } catch (err) {
        if (!registryDown) {
          d.log('warn', `liveness sweep: async-work registry unreadable, tracked runs are not beaten: ${(err as Error).message}`);
        }
        registryDown = true;
      }
      for (const id of tracked) {
        if (!byId.has(id)) byId.set(id, 'tracked-run');
      }
      return [...byId].map(([id, resource]) => ({ id, resource }));
    },
  });
}
// --- end run heartbeat --------------------------------------------------------

/** Wake-arm batch recovery (operator design ruling 2026-10-17, AI-480): the
 *  ledger conversation of a lane record that carries NO stored
 *  `conversationId` — inbox-lane records store none by the continuation-only
 *  exclusion (BUGWAVE-CONTINUATION), which left the serial claim fold inert
 *  there and fanned a same-conversation batch out as parallel lane threads
 *  (vi-128e8a362144: three 'running' rows in one conversation). Resolved from
 *  the record's own voice task ids through the pa surface's ledger reader.
 *  Fail-open: no seam, no ids, or a throw all read as undefined — a resolver
 *  fault must never change what claims. Returned only for serial lanes: the
 *  fold stays serial-gated exactly as before. */
export function claimConversationKeyFor(d: PwaThreadDeps): ((rec: ThreadRecord) => string | undefined) | undefined {
  const resolve = d.laneDeps.pa.voiceInboxTaskConversationIds;
  if (resolve === undefined) return undefined;
  return (rec) => {
    const ids = (rec.voiceTaskIds ?? []).filter((id) => typeof id === 'string' && id !== '');
    if (ids.length === 0) return undefined;
    const conversations = resolve(ids);
    for (const id of ids) {
      const conversationId = conversations.get(id);
      if (conversationId !== undefined) return conversationId;
    }
    return undefined;
  };
}

/** The claim options of one lane: serial mode (a conversation is always one
 *  line of work), plus the conversation resolver the serial fold uses. */
function claimOptionsFor(d: PwaThreadDeps): { serial: boolean; conversationKeyFor?: (rec: ThreadRecord) => string | undefined } {
  const serial = true;
  const conversationKeyFor = claimConversationKeyFor(d);
  return conversationKeyFor !== undefined ? { serial, conversationKeyFor } : { serial };
}
export function makePwaThreadAdapter(key: string, d: PwaThreadDeps): LaneThreadAdapter {
  const { laneDeps, log } = d;
  // The settle arm's ledger-script spawns (WP-D): the argv shapes are WP-C
  // item 2's; the constants come from the engine module (pa close-resume.ts
  // is the single source — never restate the strings here).
  const progressTask = (taskId: string, step: string): Promise<unknown> =>
    spawnLedgerScript(
      'task_telemetry.py',
      ['--event', 'task.progress', '--task', taskId, '--step', step],
      'resume progress post',
      taskId,
      laneResource(key, 0),
      log,
    );
  const askTask = (taskId: string): Promise<unknown> =>
    spawnLedgerScript(
      'task_input.py',
      [
        'create',
        '--task',
        taskId,
        '--kind',
        'choice',
        '--prompt',
        d.engine.CLOSE_RESUME_EXHAUSTED_PROMPT,
        '--param',
        `options=${JSON.stringify(d.engine.CLOSE_RESUME_EXHAUSTED_OPTIONS)}`,
      ],
      'resume exhausted ask',
      taskId,
      laneResource(key, 0),
      log,
    );
  return {
    logModule: 'channel-engine',
    resourceFor: (n) => laneResource(key, n),
    onStart: async () => {},
    prepareDispatch: async (input) => {
      // Annotation-comments WP-B4 (D6/D7): the turn marker is written at
      // DISPATCH, before the test-seam branch so the unified E2Es see it.
      const drainedIds = input.mode === 'resumed' && input.drainedText !== ''
        ? laneDeps.pa.extractVoiceInboxTaskIds(input.drainedText)
        : undefined;
      // Turn parts slice C (2026-11-30): a dispatch that delivers a redirect
      // item continues the work it changes — the stopped turn's live tasks
      // (resumable: not terminal, not awaiting an answer) join the item ids,
      // stopped turn first, so the change or addition and the work are ONE
      // turn: one marker, one log, one close (--covers). The item tasks are
      // still `received` here and task_steer.py marks only routed/running
      // members, so they are stamped running first (synchronous). Only the
      // taken items' own ids are stamped: the drained text also carries the
      // operator's words, and an id quoted there must never move a row.
      const takenThisRun = (input.rec.pendingItems ?? []).filter((i) => i.takenRunSeq === input.rec.runSeq);
      const redirectTurn = drainedIds !== undefined && takenThisRun.some((i) => i.kind === 'redirect');
      const takenIds = new Set(takenThisRun.flatMap((i) => i.taskIds));
      const carried = redirectTurn
        ? selectResumableTaskIds((input.rec.voiceTaskIds ?? []).filter((id) => !takenIds.has(id) && !drainedIds!.includes(id)))
        : [];
      if (carried.length > 0) markLaneTasksRunning(drainedIds!.filter((id) => takenIds.has(id)), input.resource, undefined, { from: ['received', 'routed'] });
      const turnIds = selectNonTerminalTaskIds(
        drainedIds !== undefined ? [...carried, ...drainedIds] : input.rec.voiceTaskIds ?? [],
      );
      if (turnIds.length >= 2 && laneDeps.pa.recordConversationOps) {
        void Promise.resolve(
          laneDeps.pa.recordConversationOps([{ op: 'turn', taskIds: turnIds, turnId: `${input.resource}@${new Date().toISOString()}` }]),
        ).catch(() => {});
      }
      if (laneDeps.runTurnFn !== undefined) {
        // Test seam parity: runTurnFn replaces the whole dispatch (pwaDispatchFn).
        return { prompt: input.rec.goal, options: { resource: input.resource, isCancelled: input.isCancelled } as unknown as RunOptions };
      }
      // A woken record's turn is the DRAINED text, not its goal (executor core:
      // `mode:'resumed'`) — handed to the resume arm with the captured session.
      // No session or no drained text = today's fresh build.
      // Follow-ups v2: a record with any captured CLI session (its lineage,
      // else the single legacy `session`) resumes; each hop picks its own.
      const resumeBase = input.rec.session
        ?? (input.rec.lineage !== undefined && input.rec.lineage.length > 0
          ? { session_id: input.rec.lineage[0].session_id, worker: input.rec.lineage[0].worker, started_at: input.rec.lineage[0].started_at }
          : undefined);
      const resume =
        input.mode === 'resumed' && input.drainedText !== '' && resumeBase !== undefined
          ? {
              session: resumeBase,
              ...(input.rec.lineage !== undefined && input.rec.lineage.length > 0 ? { lineage: input.rec.lineage } : {}),
              drainedText:
                turnIds.length >= 2 && laneDeps.pa.oneTurnContract
                  ? `${input.drainedText}

${laneDeps.pa.oneTurnContract(turnIds)}`
                  : input.drainedText,
              ...(input.rec.lastResult !== undefined ? { lastResult: input.rec.lastResult } : {}),
            }
          : undefined;
      // Try-again wave (2026-11-08): a resumed turn carrying the operator's
      // "Try again" answer re-dispatches on a hop that has not already stopped
      // before answering; the progress line names the model it moved to.
      const excluded = await d.engine.retryExcludedHops(key, input.rec, input.mode, input.drainedText);
      const retry =
        excluded.length > 0
          ? {
              excluded,
              apply: d.engine.applyRetryExclusions,
              onApplied: (r: { changed: boolean; exhaustedAll: boolean; head?: { worker: string; model?: string } }) => {
                if (r.exhaustedAll) {
                  log('warn', `try-again for ${input.resource}: every helper already stopped here; keeping the original order`, { resource: input.resource, key });
                  return;
                }
                if (!r.changed) return;
                for (const vt of turnIds) void progressTask(vt, d.engine.buildRetryProgressNote(r.head));
              },
            }
          : undefined;
      // Follow-ups v2: a turn carrying follow-up items on a record with NO
      // captured session (a CLI that never reports one, or a record whose
      // first run has not happened yet) has no thread to resume — the fresh
      // build below would run the goal alone and the messages would be lost.
      // The turn instead carries the goal, what the record already answered,
      // and the messages, in order (the lane executor's fork shape).
      let job = jobFromRecord(key, input.rec);
      const itemsThisTurn = (input.rec.pendingItems ?? []).some((i) => i.takenRunSeq === input.rec.runSeq);
      if (input.mode === 'resumed' && input.drainedText !== '' && resume === undefined && itemsThisTurn) {
        job = { ...job, text: composeSessionlessTurn(input.rec.goal, input.rec.lastResult, input.drainedText) };
      }
      if (isRedirectTurn(input.rec)) {
        job = { ...job, redirect: input.mode === 'resumed' ? { drained: input.drainedText } : {} };
      }
      // Answer turns re-route like redirects (operator, 2026-12-09): the
      // signal is read from THIS turn's own text — the drained input when
      // resumed, the goal when fresh — so it cannot outlive the turn.
      const answerTurn = readAnswerTurn(
        input.mode === 'resumed' ? input.drainedText : input.rec.goal,
        input.rec.voiceTaskIds ?? [],
        answerTurnPaths(laneDeps.voiceInboxDir ?? voiceInboxDir()),
      );
      if (answerTurn?.kind === 'answer') {
        job = { ...job, answer: { leadText: answerTurn.leadText } };
        log('info', `answer turn asks the routing brain afresh for ${key} (${answerTurn.requestIds.length} answer(s))`, { key });
      } else if (answerTurn?.kind === 'auth') {
        log('info', `answer turn keeps the stored decision for ${key} (a sign-in or secret answer)`, { key });
      }
      const prepared = await prepareLaneDispatch(job, laneDeps, log, resume, retry);
      const preparedGetEnv = prepared.options.getEnv as ((w: { name: string }) => Record<string, string | undefined> | undefined) | undefined;
      const observedGetEnv = d.engine.observeHopEnv(key, input.rec.id, preparedGetEnv);
      return {
        prompt: prepared.prompt,
        options: {
          ...prepared.options,
          ...(observedGetEnv !== undefined ? { getEnv: observedGetEnv } : {}),
          resource: input.resource,
          isCancelled: input.isCancelled,
        } as unknown as RunOptions,
      };
    },
    parseOutput: (output) => {
      const parsed = laneDeps.pa.parsePaMeta(output);
      return { cleaned: parsed.cleaned, meta: parsed.meta, premature: false };
    },
    emptyOutputIsFailure: false,
    onParked: async (after) => {
      const voiceTaskIds = (after && typeof after === 'object' && 'voiceTaskIds' in after)
        ? (after as { voiceTaskIds: readonly string[] }).voiceTaskIds
        : [];
      const marked = markLaneTasksParked(voiceTaskIds as readonly string[]);
      if (marked > 0) {
        log('info', `parked lane turned ${marked} task(s) to routed`, { voiceTaskIds });
      }
    },
    onRetry: async () => {},
    onFailed: async (rec, info) => {
      // Follow-ups v2, answered-while-parked (2026-12-01): FIRST statement — a
      // follow-up the failed run answered is taken off the record before the
      // executor decides anything about its queued input.
      try {
        await d.settleFollowups?.({ key, rec });
      } catch (err) {
        log('warn', `follow-up settle failed for ${laneResource(key, rec.n)}: ${(err as Error).message}`, { key });
      }
      const resource = laneResource(key, rec.n);
      log('warn', `lane dispatch ${resource} failed: ${info.reason}`, { resource, key });
      // WP-4: the record settled failed — its still-open ledger tasks get
      // marked failed through the TS transition gate (`task_complete.py
      // --failed` is --create-only). The reason arrives redacted+clamped from
      // the executor. Residual (accepted, wave spec R8): the thin gate path
      // skips the script's pending-ask expiry; transitionTask's awaiting→X
      // expiry covers awaiting_input rows.
      try {
        const ids = rec.voiceTaskIds ?? [];
        const marked = markTasksFailed(ids, info.reason);
        if (marked > 0) {
          log('info', `completion arm marked ${marked} task(s) failed (${resource})`, { resource, key });
        } else if (ids.length > 0) {
          // AI-469: the dispatch failed AFTER its ledger task(s) were already
          // closed (or the gate could not reach them) — the rows read done while
          // their worker died. No row transition here (a done row stays done,
          // H2a); the surface is this error-level line — audit/log lanes only.
          log(
            'error',
            `lane dispatch ${resource} failed but its ledger task(s) ${ids.join(',')} were already closed — no failed-state trace was recorded (reason: ${info.reason})`,
            { resource, key, task_ids: ids.slice() },
          );
        }
      } catch (err) {
        log('warn', `failure arm failed for ${resource}: ${(err as Error).message}`, { resource, key });
      }
    },
    // Fail-open to today: no surface = no session = the decider always spawns.
    captureSession: async (worker, result, resource) =>
      laneDeps.pa.captureLaneSession ? laneDeps.pa.captureLaneSession(worker, result, resource) : undefined,
    onDone: async (rec, info) => {
      // Follow-ups v2, answered-while-parked (2026-12-01): FIRST statement — a
      // follow-up the finished reply answered is taken off the record before
      // the executor drains its queued input as the next turn.
      try {
        await d.settleFollowups?.({ key, rec });
      } catch (err) {
        log('warn', `follow-up settle failed for ${laneResource(key, rec.n)}: ${(err as Error).message}`, { key });
      }
      const resource = laneResource(key, rec.n);
      try {
        await runPwaMetaActions(jobFromRecord(key, rec), info.output, laneDeps, log);
      } catch (err) {
        log('warn', `PA_META harvest failed for ${resource}: ${(err as Error).message}`, { resource });
      }
      // WP-D (resume-on-close): after the PA_META harvest — the record
      // settled done, but its still-open ledger tasks are NEVER closed with
      // the reply. The resumable selection (open minus awaiting_input, minus
      // live tracked runs) arms pa-core's close-resume; the executor core
      // drains the queued nudge as the next resumed turn. The arm never
      // throws into the lifecycle; per-spawn failures warn inside the arm.
      try {
        const open = selectResumableTaskIds(rec.voiceTaskIds ?? []);
        const tracked = await liveTrackedImpl();
        const resumable = open.filter((id) => !tracked.has(id));
        if (resumable.length > 0) {
          const out = await d.engine.armCloseResume({ key, id: rec.id, openTaskIds: resumable, postProgress: progressTask, servedWorker: info.worker });
          if (out === 'exhausted') {
            for (const vt of resumable) await askTask(vt);
          }
          log('info', `resume-on-close for ${resource}: ${out} (${resumable.length} task(s))`, {
            resource,
            key,
            outcome: out,
            task_ids: resumable.slice(),
          });
        }
      } catch (err) {
        log('warn', `resume-on-close arm failed for ${resource}: ${(err as Error).message}`, { resource });
      }
    },
    fire: (claimed) => firePwaRecords(key, claimed, d),
    claimOptions: () => claimOptionsFor(d),
    canClaim: () => laneDeps.isActiveFn === undefined || laneDeps.isActiveFn(),
    releaseReservationsOnTerminal: false,
  };
}

/** The dispatch seam for one record: the test runTurnFn when set (the legacy
 *  engine's seam), else the pa surface's runWithFailover. A stub result with
 *  no `success` field counts as success — legacy lanes never read it.
 *
 *  Progress-cadence brief B: BOTH branches bracket the dispatch with the
 *  engine-side run heartbeat (`startRunHeartbeat`), stopped in a `finally` so a
 *  settled dispatch can never leave a ticking timer behind. */
export function pwaDispatchFn(key: string, rec: ThreadRecord, d: PwaThreadDeps): LaneDispatchFn {
  const { laneDeps } = d;
  const runTurnFn = laneDeps.runTurnFn;
  if (runTurnFn !== undefined) {
    return async () => {
      const cur = (await d.store.getThread(key, rec.id).catch(() => undefined)) ?? rec;
      const heartbeat = startRunHeartbeat(key, cur, d);
      try {
        const out = await runTurnFn(jobFromRecord(key, cur));
        return { worker: out.worker, result: { success: true, output: out.output, exitCode: 0 } as CommandResult };
      } finally {
        heartbeat?.stop();
      }
    };
  }
  return async (prompt: string, opts: RunOptions) => {
    const heartbeat = startRunHeartbeat(key, rec, d);
    try {
      const run = await laneDeps.pa.runWithFailover(prompt, opts as unknown as Record<string, unknown>);
      const r = run.result as Partial<CommandResult> & { output: string };
      return {
        worker: run.worker,
        result: { ...r, success: r.success !== false, output: r.output ?? '', exitCode: r.exitCode ?? null } as CommandResult,
      };
    } finally {
      heartbeat?.stop();
    }
  };
}

/** The lane store's per-input band (`queueThreadInput`, pa thread-store.ts:
 *  trimmed 1..4000 chars). A wake/append text above it is refused there. */
const PWA_LANE_INPUT_MAX = 4000;

/** Contract v8 (deep-recheck-2, 2026-10-22): the route line's `lean_text` when
 *  the lane store can carry it, else undefined. The writer sends the
 *  UNCLAMPED request in lean (G3), so a long request can exceed the store's
 *  input band; using it would make every wake/append refuse and spawn a fresh
 *  session. Above the band the caller falls back to `text` (clamped request +
 *  read-in-full pointer + briefing), which keeps the resume. */
export function pwaLeanText(entry: { lean_text?: unknown }): string | undefined {
  const lean = entry.lean_text;
  if (typeof lean !== 'string') return undefined;
  const len = lean.trim().length;
  return len >= 1 && len <= PWA_LANE_INPUT_MAX ? lean : undefined;
}

/** WP7 can-fail neuter flag (vi can-fail neuter technique): a runtime flag the
 *  compiler cannot fold. true ONLY for the WP7 can-fail proof — it widens the
 *  claim-time continuation gate to EVERY record so the route-created pin
 *  (pwa-claim-continuation T3) goes red. Shipped value false; never true
 *  outside the proof. */
const CANFAIL_CLAIM_GATE_ALL = false;

/** The claim-time continuation gate (AI-426, WP7, 2026-10-17): a queued steer
 *  record that fell through the steer-time continuation (the seam was absent,
 *  or the conversation unresolvable then) is retried HERE, at claim, before
 *  the fire. Enters ONLY for `pwa.steer === 'queue'` records with a
 *  conversation id and a present seam — route-created records, interrupts and
 *  conversation-less records never consult it (zero behavior change).
 *
 *  Wake FIRST, cancel second: a failed cancel risks a duplicated answer
 *  (visible, annoying); a wake after a cancel would lose the follow-up
 *  (silent — worse). Once the decider has ACCEPTED, the text is already
 *  durable in the woken incumbent, so neither a failed cancel nor a failed
 *  pump may fall through to the fire (the append arm's id-patch precedent,
 *  pwa-thread-steer.ts) — a fall-through would answer the same text twice.
 *  Returns true when the record was handled by the gate (the caller skips the
 *  fire); false = fire exactly as today. */
async function claimTimeContinuation(key: string, rec: ThreadRecord, d: PwaThreadDeps): Promise<boolean> {
  const { laneDeps, log } = d;
  const cont = laneDeps.pa.continueLaneConversation;
  if (
    !(CANFAIL_CLAIM_GATE_ALL || rec.pwa?.steer === 'queue') ||
    rec.conversationId === undefined ||
    cont === undefined
  ) {
    return false;
  }
  // A record holding pending input was already CONTINUED (a conversation wake
  // keeps the record's `pwa.steer`): its turn is that input, while its goal and
  // leanGoal describe an EARLIER turn. Waking another incumbent with them and
  // cancelling this record would lose the new turn and re-answer the old one.
  // Follow-ups v2: the same holds for waiting follow-up items.
  if (rec.pendingInput.length > 0 || (rec.pendingItems ?? []).length > 0) return false;
  // Arm 1 at steer time passes RAW text; the claim arm matches that contract —
  // strip the queue prefix when the goal still carries it. Absent seam → the
  // goal verbatim (documented residual, lane-executor.ts).
  const prefix = laneDeps.pa.steerPrefixFor ? laneDeps.pa.steerPrefixFor('queue') : '';
  const stripped = prefix !== '' && rec.goal.startsWith(prefix) ? rec.goal.slice(prefix.length) : rec.goal;
  let woke: Awaited<ReturnType<NonNullable<typeof cont>>>;
  try {
    woke = await cont({ key, taskIds: rec.voiceTaskIds ?? [], text: rec.pwa?.leanGoal ?? stripped, workdir: rec.workdir });
  } catch (err) {
    log('warn', `claim-time continuation failed, firing as today: ${(err as Error).message}`, { key, thread: rec.id });
    return false;
  }
  if (woke === undefined) return false;
  for (const id of redirectIdsOf(rec.pwa)) await markRedirect(d, key, woke.threadId, id);
  log('info', `claim-time continuation woke ${woke.threadId} (${woke.mode})`, {
    key,
    thread: woke.threadId,
    mode: woke.mode,
  });
  let cancelled = false;
  try {
    cancelled = await d.store.cancelOneThread(key, rec.id);
  } catch (err) {
    log('warn', `claim-time continuation cancel failed — fire skipped, the text is durable in the woken incumbent: ${(err as Error).message}`, {
      key,
      thread: rec.id,
    });
  }
  if (!cancelled) {
    log('warn', `claim-time continuation cancel refused — fire skipped, the text is durable in the woken incumbent`, {
      key,
      thread: rec.id,
    });
  }
  void pumpPwaThreads(key, d).catch((err: unknown) => {
    log('warn', `claim-time continuation pump failed: ${(err as Error).message}`, { key, thread: woke.threadId });
  });
  return true;
}

/** Same-job guard can-fail neuter flag (vi can-fail neuter technique): a
 *  runtime flag the compiler cannot fold. true ONLY for the guard's can-fail
 *  proof — it disables the guard so the same-job tests go red. Shipped value
 *  false; never true outside the proof. */
const CANFAIL_SAMEJOB_GUARD_OFF = false;

/** Same-job guard (2026-10-18, duplicate-dispatch incident): before a claimed
 *  record fires, scan every pwa store's RUNNING records (the record's own
 *  key+id skipped) for a goal that isSameJobGoal matches this record's. On a
 *  match the NEW record is cancelled (lastError
 *  `same-job: <running resource> is already running this goal`) and the fire
 *  is skipped — the already-running record is never touched. Exemption: a
 *  same-conversation running record does NOT trip the guard (the
 *  serial-conversation fold owns same-conversation serialization; the guard
 *  must not double-cancel queued siblings it already holds).
 *  Fail-open doctrine: any error anywhere in the scan warns and returns
 *  false — the guard must never be able to stop legitimate work. */
async function sameJobGuardBlocks(key: string, rec: ThreadRecord, d: PwaThreadDeps): Promise<boolean> {
  if (CANFAIL_SAMEJOB_GUARD_OFF) return false;
  try {
    for (const storeKey of await d.store.listStoreKeys()) {
      const threads = await d.store.listThreads(storeKey);
      for (const running of threads) {
        if (running.status !== 'running') continue;
        if (storeKey === key && running.id === rec.id) continue;
        if (rec.conversationId !== undefined && running.conversationId === rec.conversationId) continue;
        if (!isSameJobGoal(rec.goal, running.goal)) continue;
        const resource = laneResource(key, rec.n);
        const runningResource = laneResource(storeKey, running.n);
        const reason = `same-job: ${runningResource} is already running this goal`.slice(0, 300);
        try {
          const cancelled = await d.store.cancelOneThread(key, rec.id);
          await d.store.updateThread(key, rec.id, { lastError: reason });
          d.log('warn', `same-job guard: ${resource} cancelled — ${runningResource} is already running this goal`, {
            key,
            thread: rec.id,
            running: runningResource,
            cancelled,
          });
        } catch (err) {
          d.log('warn', `same-job guard cancel failed for ${resource}: ${(err as Error).message}`, {
            key,
            thread: rec.id,
            running: runningResource,
          });
        }
        return true;
      }
    }
    return false;
  } catch (err) {
    d.log('warn', `same-job guard scan failed, firing as today: ${(err as Error).message}`, { key, thread: rec.id });
    return false;
  }
}

/** The claim steps of claimed records, then fire each: the serial landing record (task_steer.py land), the
 *  claims-log line, and the executor. AI-426 (WP7): each record first runs the
 *  claim-time continuation gate — a woken record is cancelled and skipped
 *  here, never fired. The loop body is per-record try/caught (the function is
 *  now async, so a throw would surface as a floating rejection at the
 *  fire-and-forget call sites, not the old synchronous propagation) — one bad
 *  record never starves its siblings. */
const pendingFires = new Set<Promise<void>>();

/** Test-isolation seam (mirrors the engine's `_waitForThreadExecutionsForTest`):
 *  the steer refire sites call `firePwaRecords` fire-and-forget, and its
 *  pre-execution async (claim-time continuation, same-job guard) can outlive
 *  the test that started it — a late-fired execution then lands on the NEXT
 *  test's store (same lane key, same record ids). Teardown awaits this BEFORE
 *  removing the fixture dir. */
export function _waitForPwaFiresForTest(): Promise<unknown> {
  return Promise.allSettled([...pendingFires]);
}

export async function firePwaRecords(key: string, claimed: readonly ThreadRecord[], d: PwaThreadDeps): Promise<void> {
  const tracked = firePwaRecordsInner(key, claimed, d).finally(() => {
    pendingFires.delete(tracked);
  });
  pendingFires.add(tracked);
  return tracked;
}

async function firePwaRecordsInner(key: string, claimed: readonly ThreadRecord[], d: PwaThreadDeps): Promise<void> {
  const serial = true;
  for (const rec of claimed) {
    try {
      if (await claimTimeContinuation(key, rec, d)) continue;
    } catch (err) {
      d.log('warn', `claim-time continuation gate failed, firing as today: ${(err as Error).message}`, { key, thread: rec.id });
    }
    // Same-job guard (fails open): a cancelled-and-stamped record never fires.
    if (await sameJobGuardBlocks(key, rec, d)) continue;
    // Dispatch-durability WP-8: skip-and-cancel claimed records whose tasks are all terminal.
    // Follow-ups v2: a follow-up item's tasks count as the record's too (their
    // ids join voiceTaskIds only when taken): a waiting message keeps it live.
    const carriedIds = [...(rec.voiceTaskIds ?? []), ...(rec.pendingItems ?? []).flatMap((i) => i.taskIds)];
    if (d.durability && carriedIds.length > 0) {
      try {
        const states = d.durability.taskStates(carriedIds);
        // EVERY carried id must be present AND terminal. An absent id (or an
        // empty map from a failed ledger read) is NOT terminal — the fail-open
        // rule the reconciler's isAllTerminal follows. Iterating the map's own
        // values made an empty read "all terminal" and cancelled live work
        // (predeploy deep-recheck 2, 2026-10-23).
        const allTerminal = carriedIds.every((id) => {
          const s = states.get(id);
          return s !== undefined &&
            TERMINAL_TASK_STATES.has(s.state);
        });
        if (allTerminal) {
          const resource = laneResource(key, rec.n);
          await d.store.cancelOneThread(key, rec.id);
          await d.store.updateThread(key, rec.id, { lastError: 'closed: every task in this record had already finished' });
          d.log('warn', `fire skipped: every task in ${resource} already finished`, { key, thread: rec.id, resource });
          continue;
        }
      } catch {
        // Empty/failed read or durability absent → fire as today
      }
    }
    try {
      const job = jobFromRecord(key, rec);
      // Phase B (serial): a conversation claim is a landing — served markers +
      // supersede of stale asks — EXCEPT a LONE ROOT (a lone ROOT task has
      // nothing to land): the root is the conversation's first task, so an
      // awaiting_input sibling can only have been created AFTER this dispatch
      // started — a fire-and-forget land settling late would supersede that
      // live ask (the CS1 full-suite race, 2026-10-02 phase-B deep-recheck).
      // AI-475: the land carries the claim stamp (started_at = rec.updatedAt,
      // stamped by selectThreadClaims at claim time) — batch members parked at
      // awaiting_input supersede when their ask predates the claim.
      const isLoneRootClaim = job.task_ids.length === 1 && job.task_ids[0] === rec.conversationId;
      if (serial && rec.conversationId !== undefined && !isLoneRootClaim && d.laneDeps.pa.recordConversationOps) {
        void Promise.resolve(d.laneDeps.pa.recordConversationOps([{ op: 'land', taskIds: job.task_ids, claimedAt: job.started_at }])).catch(() => {});
      }
      appendLaneClaim(job, d.laneDeps, d.log);
      d.engine.fireLaneThread({ key, thread: rec, adapter: makePwaThreadAdapter(key, d), dispatch: pwaDispatchFn(key, rec, d) });
    } catch (err) {
      d.log('warn', `lane fire failed for ${key} (thread ${rec.id}): ${(err as Error).message}`, { key, thread: rec.id });
    }
  }
}

/** Claim + fire one lane. */
export async function pumpPwaThreads(key: string, d: PwaThreadDeps): Promise<void> {
  if (d.laneDeps.isActiveFn !== undefined && !d.laneDeps.isActiveFn()) return;
  const claimed = await d.store.claimThreadStarts(key, claimOptionsFor(d));
  // Awaited (same-job guard, 2026-10-18): the guard's store scan sits between
  // the claim and the fireLaneThread call, and the engine registers an
  // execution only INSIDE fireLaneThread — an unawaited fire loop would let a
  // caller observe (and test drains resolve past) a claimed-but-never-fired
  // window. Awaiting keeps claim → fire atomic to every pump caller; the
  // loop body stays per-record try/caught, so a rejection here is the pump's,
  // not one record's.
  if (claimed.length > 0) await firePwaRecords(key, claimed, d);
}

/** Claim + fire every lane with a store file (one pass over the thread store). */
export async function pumpAllPwaThreads(d: PwaThreadDeps): Promise<void> {
  for (const key of await d.store.listStoreKeys()) {
    try {
      await pumpPwaThreads(key, d);
    } catch (err) {
      d.log('warn', `lane pump failed for ${key}: ${(err as Error).message}`, { key });
    }
  }
}

/** One drained route entry → a queued lane record, then pump
 *  (same task ids, carry, conversation and steer marker).
 *
 * Member-tenant leak fence (WP-5, 2026-11-18): `key` here is the
 * TENANT-PARTITIONED STORE key, derived once via pa's `laneStoreKeyFor`
 * (routing key + the entry's tenant, suffixed `0_0.t-<id>` for a member)
 * and fed to EVERY thread-store call below — workdir, continuation consult,
 * createThread, claims, supersede, pumps. The ledger's `routed_to` and the
 * topic registry are NEVER suffixed. The tenant resolves from the line
 * field (`tenant_id`, stamped by every writer — the writer sweep pins it)
 * and falls back to the ledger task row; a present row with an unreadable
 * role fails CLOSED to member (the inverse failure is a leak); a MISSING
 * row AND missing line field stays unsuffixed with a loud warn (the
 * legacy/operator default the writer-sweep pin backs). */
export async function enqueueRouteRecord(entry: ExecutorRouteEntry, d: PwaThreadDeps): Promise<void> {
  const { laneDeps, log } = d;
  const routingKey = `${entry.chat_id}_${entry.thread_id}`;
  // Tenant resolution: line field → ledger task row (fail-closed to member
  // on an unreadable role via vi's tenantRoleCached; both sources missing →
  // undefined → unsuffixed + loud warn).
  let tenantId: string | undefined;
  try {
    if (typeof entry.tenant_id === 'string' && entry.tenant_id !== '') {
      tenantId = entry.tenant_id;
    } else if (typeof entry.task_id === 'string' && entry.task_id !== '') {
      let db: ReturnType<typeof openLedger> | undefined;
      try {
        db = openLedger(join(laneDeps.voiceInboxDir ?? voiceInboxDir(), 'ledger.sqlite'));
        const row = db
          .prepare('SELECT tenant_id FROM tasks WHERE task_id = ?')
          .get(entry.task_id) as { tenant_id?: unknown } | undefined;
        if (row && typeof row.tenant_id === 'string' && row.tenant_id !== '') tenantId = row.tenant_id;
      } finally {
        try { db?.close(); } catch { /* already closed */ }
      }
    }
  } catch (err) {
    log('warn', `route-entry tenant read failed — dispatching unsuffixed (legacy/operator default): ${(err as Error).message}`, { key: routingKey });
    tenantId = undefined;
  }
  let isOperatorRole = true;
  if (tenantId !== undefined) {
    try {
      let db: ReturnType<typeof openLedger> | undefined;
      try {
        db = openLedger(join(laneDeps.voiceInboxDir ?? voiceInboxDir(), 'ledger.sqlite'));
        isOperatorRole = tenantRoleCached(db, tenantId) === 'operator';
      } finally {
        try { db?.close(); } catch { /* already closed */ }
      }
    } catch (err) {
      // tenantRoleCached itself fails CLOSED to member on a ledger fault;
      // an open failure here reads member too (the leak-safe direction).
      log('warn', `route-entry role read failed — treating the turn member (fail-closed): ${(err as Error).message}`, { key: routingKey, tenant: tenantId });
      isOperatorRole = false;
    }
  } else {
    log('warn', 'route entry carried no tenant (no line field, no ledger row) — dispatching unsuffixed (legacy/operator default)', { key: routingKey, task: String(entry.task_id) });
  }
  const key = laneDeps.pa.laneStoreKeyFor
    ? laneDeps.pa.laneStoreKeyFor(routingKey, tenantId, isOperatorRole)
    : routingKey;
  const taskIds = [String(entry.task_id), ...laneDeps.pa.extractVoiceInboxTaskIds(entry.text)];
  const deduped = [...new Set(taskIds.filter((t) => typeof t === 'string' && t !== ''))];
  const carry = entry.decision !== undefined && laneDeps.pa.parseBrainCarry ? laneDeps.pa.parseBrainCarry(entry.decision) : undefined;
  let conversationId: string | undefined;
  // Continuation-ONLY conversation id (BUGWAVE-CONTINUATION, 2026-10-11): the
  // inbox-lane exclusion below is a phase-B serial-claims rule ("inbox-lane
  // routing turns carry none", a18e6cc) — it must not silence the continuation
  // consult. The decider keys on the LEDGER conversation id, so consulting it
  // for `key === inboxTopic` stays conversation-scoped; the RECORD's stored
  // conversationId keeps today's exact semantics (serial landing, lone-root
  // skip, steer matching all unchanged). With `inbox_topic: "0_0"` (this
  // deployment) the exclusion otherwise meant a route-delivered follow-up
  // NEVER reached `continueLaneConversation` and always minted a fresh,
  // contextless record (incident vi-bd75c5fa1afa turns t-78/t-82).
  let continuationConversationId: string | undefined;
  if (laneDeps.pa.voiceInboxTaskConversationIds && typeof entry.task_id === 'string') {
    try {
      continuationConversationId = laneDeps.pa.voiceInboxTaskConversationIds([entry.task_id]).get(entry.task_id);
      // WP-5: the exclusion compares the ROUTING key, never the (possibly
      // suffixed) store key — a member turn into the inbox lane keeps the
      // exclusion (no stored conversationId; serial-landing semantics
      // unchanged) while the continuation consult still runs below.
      const routingOfKey = laneDeps.pa.routingKeyOfStoreKey ? laneDeps.pa.routingKeyOfStoreKey(key) : key;
      if (!(laneDeps.inboxTopic !== undefined && routingOfKey === laneDeps.inboxTopic)) {
        conversationId = continuationConversationId;
      }
    } catch {
      conversationId = undefined;
      continuationConversationId = undefined;
    }
  }
  const workdir = join(laneDeps.paHomeDir ?? paHome(), 'topic-brains', key);
  // Conversation continuation (WP-2): a follow-up into a finished conversation
  // wakes/appends to its record instead of minting one. ONLY a carry that
  // parseBrainCarry accepted is handed on (the decider stores it verbatim);
  // every refusal or throw falls through to today's createThread.
  if (continuationConversationId !== undefined && laneDeps.pa.continueLaneConversation) {
    try {
      const cont = await laneDeps.pa.continueLaneConversation({
        key,
        taskIds: deduped,
        text: pwaLeanText(entry) ?? entry.text,
        ...(carry !== undefined
          ? { carry: carry as unknown as Record<string, unknown>, chainHead: carry.chain?.[0] }
          : {}),
        workdir,
        // §0.5: the route line's `resume` key — the intake brain's answer.
        // 'fresh' redirects a would-be wake to a brain-fresh spawn; absent =
        // today's table.
        ...(entry.resume !== undefined ? { resumeAnswer: entry.resume } : {}),
        ...(entry.q_id !== undefined ? { qId: String(entry.q_id) } : {}),
        ...(entry.ts !== undefined ? { queuedTs: entry.ts } : {}),
      });
      if (cont !== undefined) {
        if (entry.steer_mode !== undefined && entry.steer_mode !== 'answer') await markRedirect(d, key, cont.threadId, entry.task_id);
        d.log('info', `conversation continued into ${cont.threadId} (${cont.mode})`, {
          key,
          thread: cont.threadId,
          mode: cont.mode,
        });
        // WP-1 (vi operator-visibility wave, 2026-10-15): the follow-up's
        // ledger task rows sit at `routed` while the woken session already
        // works — stamp them `running` with the incumbent's lane resource at
        // accept time (wake AND append: both mean "this turn runs inside the
        // incumbent's session"). Server-side on purpose (pa-core's lane engine
        // stays ledger-write-free); narrow + idempotent (only `routed` rows
        // move); a failure warns and the continuation returns exactly as
        // today. The worker's own telemetry/complete still owns the row after.
        const incumbent = await d.store.getThread(key, cont.threadId).catch(() => undefined);
        if (incumbent) {
          const resource = laneResource(key, incumbent.n);
          try {
            const marked = markLaneTasksRunning(deduped, resource);
            d.log('info', `wake-inject marked ${marked} task(s) running (${resource})`, {
              key,
              thread: cont.threadId,
              mode: cont.mode,
              marked,
            });
          } catch (err) {
            d.log('warn', `wake-inject running stamp failed: ${(err as Error).message}`, {
              key,
              thread: cont.threadId,
            });
          }
        }
        await pumpPwaThreads(key, d);
        return;
      }
    } catch (err) {
      d.log('warn', `continuation failed, creating as today: ${(err as Error).message}`, { key });
    }
  }
  // Briefing pointer (SR-WP-D): on the continuation-declined path, ask the
  // pa-core helper for the incumbent's transcript PATH — an advisory pointer
  // only (the transcript is never pasted). Absent seam, refusal or throw
  // spawns exactly as today.
  const priorSessionPath = laneDeps.pa.laneIncumbentSessionPath ? await laneDeps.pa.laneIncumbentSessionPath(key, deduped).catch(() => undefined) : undefined;
  // Dispatch-durability WP-8: enqueue + fire idempotency — absorb or supersede
  // covering non-terminal records for the same task id.
if (d.durability) {
      const covering = (await d.store.readThreadsSnapshot(key)).filter((r) =>
        (r.status === 'running' || r.status === 'queued') &&
        r.lane !== 'chat' &&
        (r.voiceTaskIds ?? []).includes(String(entry.task_id))
      );
      if (covering.length > 0) {
      const laneLiveness = d.durability.laneLiveness;
      let hasLiveCovering = false;
      for (const r of covering) {
        if (r.status === 'queued') {
          hasLiveCovering = true;
          break;
        }
        if (r.status === 'running') {
          const resource = laneResource(key, r.n);
          const verdict = laneLiveness.classifyLaneRun({
            rec: r,
            resource,
            nowMs: Date.now(),
            startDeadlineMs: laneLiveness.resolveWorkerStartDeadlineMs(),
            inFlight: d.engine.isThreadExecutionInFlight(key, r.id),
          });
          // Freshness floor (same rule as the reconciler's A3): in-server the
          // orphan verdict rests on `inFlight` alone, and a just-claimed record
          // is `running` with no executor until fireLaneThread registers it.
          // A record touched within the liveness grace is never superseded;
          // a real orphan ages past it and the reconciler re-dispatches it.
          const touchedMs = Date.parse(r.updatedAt);
          const fresh = Number.isFinite(touchedMs) && Date.now() - touchedMs < laneLiveness.LANE_LIVENESS_GRACE_MS;
          const isLive = fresh ||
                         verdict.kind === 'worker-live' ||
                         verdict.kind === 'working' ||
                         verdict.kind === 'finishing' ||
                         verdict.kind === 'waiting' ||
                         verdict.kind === 'starting';
          if (isLive) {
            hasLiveCovering = true;
            break;
          }
        }
      }
      if (hasLiveCovering) {
        const r = covering[0]; // any covering record for logging
        d.log('info', `re-delivery absorbed by ${r.id} (same task already in this lane)`, {
          key,
          thread: r.id,
          task: entry.task_id,
        });
        await pumpPwaThreads(key, d);
        return;
      }
      // Supersede: every covering record is running and DEAD/UNDECIDED.
      // The workdir is created here too: this arm returns before the
      // create-as-today path's mkdirSync below.
      mkdirSync(workdir, { recursive: true });
      const created = await d.store.createThread(key, {
        title: d.pwaLanes.laneTurnTitle(entry.q_id !== undefined ? String(entry.q_id) : undefined),
        goal: entry.text,
        workdir,
        voiceTaskIds: deduped,
        ...(conversationId !== undefined ? { conversationId } : {}),
        startQueued: true,
        pwa: withRedirect({
          ...(entry.q_id !== undefined ? { qId: String(entry.q_id) } : {}),
          ...(entry.ts !== undefined ? { queuedTs: entry.ts } : {}),
          ...(entry.steer_mode !== undefined ? { steer: 'deadline' as const } : {}),
          ...(carry ? { decision: carry as unknown as Record<string, unknown> } : {}),
          ...(priorSessionPath !== undefined ? { priorSessionPath } : undefined),
          ...(entry.resume !== undefined ? { resume: entry.resume } : {}),
          ...(pwaLeanText(entry) !== undefined ? { leanGoal: pwaLeanText(entry) } : {}),
        }, entry.steer_mode !== 'answer' && entry.steer_mode !== undefined ? entry.task_id : undefined),
      });
      if (!created.ok) throw new Error(`lane record rejected for ${key}: ${created.reason}`);
      // Cancel covering records and signal interrupt. Signal only a record the
      // settle actually flipped (still `running` at this runSeq): anything else
      // has no live cascade to consume the token, and an unowned token only
      // leaks (WP1 verify, 2026-11-24; matches the reconcile arms' `wrote`
      // guard).
      for (const r of covering) {
        const settled = await d.store.settleOrphanedThread(key, r.id, r.runSeq, {
          status: 'cancelled',
          lastError: `superseded-duplicate: ${created.thread.id} carries the same task`,
        });
        if (settled) d.engine.signalThreadInterrupt(laneResource(key, r.n), r.runSeq);
      }
      d.log('warn', `superseded-duplicate: ${created.thread.id} carries the same task`, {
        key,
        superseded: covering.map(r => r.id),
        newThread: created.thread.id,
      });
      await pumpPwaThreads(key, d);
      return;
    }
  }
  mkdirSync(workdir, { recursive: true });
  const created = await d.store.createThread(key, {
    title: d.pwaLanes.laneTurnTitle(entry.q_id !== undefined ? String(entry.q_id) : undefined),
    goal: entry.text,
    workdir,
    voiceTaskIds: deduped,
    ...(conversationId !== undefined ? { conversationId } : {}),
    startQueued: true,
    pwa: withRedirect({
      ...(entry.q_id !== undefined ? { qId: String(entry.q_id) } : {}),
      ...(entry.ts !== undefined ? { queuedTs: entry.ts } : {}),
      ...(entry.steer_mode !== undefined ? { steer: 'deadline' as const } : {}),
      ...(carry ? { decision: carry as unknown as Record<string, unknown> } : {}),
      ...(priorSessionPath !== undefined ? { priorSessionPath } : {}),
      // §0.5: the entry's resume answer stamps the fresh-spawned record too —
      // the brain-fresh spawn path lands here (a 'resume' answer wakes the
      // incumbent instead, so its stamp rides the wake arm's patch).
      ...(entry.resume !== undefined ? { resume: entry.resume } : {}),
      ...(pwaLeanText(entry) !== undefined ? { leanGoal: pwaLeanText(entry) } : {}),
    }, entry.steer_mode !== 'answer' && entry.steer_mode !== undefined ? entry.task_id : undefined),
  });
  if (!created.ok) throw new Error(`lane record rejected for ${key}: ${created.reason}`);
  await pumpPwaThreads(key, d);
}

/** Fleet-return wake state (the pwa twin of the bot's cooldown-expiry wake,
 *  without evicting the shared cooldown ledger the bot's wake owns). */
export interface FleetWakeState {
  dispatchable: boolean;
}

/** On the tick where the fleet turns dispatchable again, rewind every
 *  wall-parked pwa record's park stamp so the same tick's pump re-claims it. */
export async function wakePwaParkedOnFleetReturn(
  d: PwaThreadDeps,
  state: FleetWakeState,
  anyDispatchable: () => Promise<boolean>,
): Promise<number> {
  let now: boolean;
  try {
    now = await anyDispatchable();
  } catch {
    return 0;
  }
  const was = state.dispatchable;
  state.dispatchable = now;
  if (!now || was) return 0;
  const woken = await d.store.wakeWallParked();
  if (woken > 0) d.log('info', `fleet returned — woke ${woken} wall-parked lane record(s)`, { woken });
  return woken;
}
