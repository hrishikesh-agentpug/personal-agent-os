/**
 * Lane thread store — the ONE record store of the unified lane engine (unified
 * routing brain phase D). Moved from the Telegram bot's topic-threads.ts; the
 * bot re-exports it under its historical path. One record per unit of lane
 * work (`t-<n>`, n per key, monotonic, never reused), one JSON map per
 * registry key: `<root>/<key>.json`.
 *
 * Channel partition (phase-D spec D-D1): each process configures its own
 * channel once — the bot keeps the telegram defaults
 * (`<paHome>/topic-threads/`), the voice-inbox server configures 'pwa'
 * (`<paHome>/voice-inbox/lane-threads/`). Each process is the SINGLE writer of
 * its own root; every read-modify-write for one key serializes through
 * withBoundedQueue (stall.ts — keyed, bounded, stall-recorded); writes are
 * atomic renames; corrupt or
 * unreadable files fail to empty with a warning.
 *
 * The two phase-A/B type-only imports (TurnRoutingMeta, DispatchBag) stay
 * type-only: this store persists what it is handed and never calls back into
 * the router, so no import cycle exists even at type level.
 */
import { mkdir, readdir, readFile } from 'fs/promises';
import { join } from 'path';
import { paHome } from '../../paths.js';
import { appendTopicEvent } from '../topic-events.js';
import { writeFileAtomic } from '../atomic-write.js';
import { withBoundedQueue, _resetBoundedQueueForTest } from '../stall.js';
import { logger } from '../log.js';
import { batchHeader, oneTurnContract } from '../steer-compose.js';
import type { TurnRoutingMeta } from '../routing-provenance.js';
import type { DispatchBag, ExcludedHop } from '../model-router/dispatch-hops.js';
import type { DispatchPhase } from '../../types.js';
import type { ParkKind } from './park-reasons.js';

/** Lane run state (dispatch-durability 2026-10-22, WP-6). */
export interface LaneRunState {
  runSeq: number;
  phase: DispatchPhase;
  since: string;
  dispatchId?: string;
  workerPid?: number;
  worker?: string;
  commitFreeMb?: number;
}

// Machine-profile tunables (big machines raise; see pa doctor): parsed once at
// module load; a missing, non-numeric, or < 1 value falls back to the default.
function intEnv(name: string, fallback: number): number {
  const n = parseInt(process.env[name] ?? '', 10);
  return Number.isFinite(n) && n >= 1 ? n : fallback;
}

// increment 4: overflow queues (createThread parks as 'queued'); the claim is the only queued→running transition
export const MAX_RUNNING_THREADS_PER_TOPIC = intEnv('PA_MAX_RUNNING_THREADS_PER_TOPIC', 10);
export const MAX_THREADS_PER_TOPIC = intEnv('PA_MAX_THREADS_PER_TOPIC', 20); // prune oldest terminal at create; never prune running
export const MAX_PENDING_INPUT_PER_THREAD = 5;
export const TOPIC_THREAD_STALE_MS = 30 * 60 * 1000; // lazy demotion on read
export const THREAD_ACTIVITY_THROTTLE_MS = 10_000; // executor pump write throttle
// AI-232: cap on how many dependencies a single record may name at creation.
export const MAX_DEPENDS_ON_PER_THREAD = 5;

/** A captured CLI session (structurally identical to the bot's SessionInfo). */
export interface ThreadSessionInfo {
  session_id: string;
  worker: string;
  started_at: string;
}

/** Follow-ups v2 (2026-11-15): one operator follow-up waiting on a record. */
export interface PendingItem {
  /** The follow-up's own voice task id — the idempotency key. */
  id: string;
  /** 'redirect' items are delivered first (a correction to the current work);
   *  'queue' items ride the same turn after them, or the next turn. */
  kind: 'queue' | 'redirect';
  /** Delivery-ready text (1..4000 chars), composed per item by the channel. */
  text: string;
  /** Voice task ids this item closes; they join `voiceTaskIds` when taken. */
  taskIds: string[];
  /** ISO time the item was added (send order within a kind). */
  at: string;
  /** The follow-up's per-conversation send sequence; breaks an exact-ms `at` tie. */
  seq?: number;
  /** The runSeq of the dispatch that took it; absent = not yet delivered. */
  takenRunSeq?: number;
}

/** Follow-ups v2: one CLI session that worked on a record. */
export interface LineageEntry {
  worker: string;
  session_id: string;
  started_at: string;
  last_run_at: string;
  /** The run-output log of that session's latest dispatch, when known. */
  output_log?: string;
}

/** Cap on waiting follow-up items per record (a bound, not a queue limit the
 *  operator should ever meet: items beyond the per-turn batch wait their turn). */
export const MAX_PENDING_ITEMS_PER_THREAD = 50;
/** Queue items delivered in ONE turn; the rest wait for the next turn (never
 *  a separate record). Redirect items are never split. */
export const PENDING_ITEMS_PER_TURN = 5;
/** Follow-ups v2: the most correction (redirect) items one turn takes. */
export const REDIRECT_ITEMS_PER_TURN = 10;

/** Frozen record shape (AI-203 spec §4.3). */
export interface ThreadRecord {
  id: string; // `t-<n>`; n is per-topic, monotonically increasing, never reused
  n: number;
  title: string; // 1..80 chars
  goal: string; // the original spawn prompt, 1..4000 chars (re-spawn after session expiry/restart)
  status: 'running' | 'queued' | 'done' | 'failed' | 'cancelled'; // queued = record exists, executor not fired, waiting for a free slot (FIFO by n)
  createdAt: string; // ISO
  updatedAt: string; // ISO — bumped by the activity pump; drives lazy stale demotion
  workdir: string; // absolute; resolved topic workdir captured at spawn
  session?: ThreadSessionInfo; // captured on first successful run
  runSeq: number; // bumped at every dispatch start; executor's ownership gate
  attempts: number; // failed attempts on the current goal
  lastError?: string; // redactSecrets'd, <=300 chars
  lastResult?: string; // redactSecrets'd, uncapped (since 2026-09-13), set on done
  pendingInput: string[]; // steer messages awaiting delivery, each 1..4000 chars
  voiceTaskIds?: string[]; // voice-inbox task ids (vi-...) this spawn is routed from — the ask-mirroring stamp; best-effort, additive (old stores load fine)
  /** AI-232: ids of threads in THIS topic that must reach 'done' before this record
   *  may start. Optional and additive (old stores load fine). Written only at
   *  createThread time and never mutated. Shaped for generalization: the predicate
   *  below takes a lookup function, not this store's Map, so a future
   *  backlog-item-keyed scheduler reuses it verbatim with a different lookup. */
  dependsOn?: string[];
  /** Parked-wait stamp (ISO): a queued record waits out a future stamp before
   *  it may claim. Writers: the wall-park (worker-unavailability backoff ladder,
   *  2026-09-12) and demoteStale's restart-requeue (5-minute grace, 2026-09-13).
   *  claimThreadStarts skips a queued record whose stamp is in the future.
   *  Absent/past/unparseable = claimable. Additive (old stores load fine). Never
   *  cleared by code — a terminal record's stamp is always past by construction
   *  (a terminal outcome requires a claim, which requires the stamp to have
   *  passed); the claim filter is its only reader. */
  parkedUntil?: string;
  /** Wall-park (2026-09-12): consecutive availability parks in the CURRENT
   *  episode; reset to 0 by every outcome write in the executor (done/retry/
   *  failed patches). Drives the executor's backoff ladder and its terminal
   *  valve. Additive. */
  unavailableParks?: number;
  /** Which availability park the record is waiting out (2026-11-29): `wall` (no
   *  worker), `cap` (per-model cap full) or `contention` (resource held by
   *  another dispatch). Stamped with every park write; cleared wherever
   *  `unavailableParks` resets. Label only — the valve counts all kinds via
   *  `unavailableParks`. Absent on legacy records (readers fall back to
   *  `lastError`). Additive. */
  parkKind?: ParkKind;
  /** AI-203 WP-2 (item 4): optional per-thread worker pin (claude/zclaude/agy/
   *  codex). Set at createThread time from the orchestrator's validated
   *  spawn_thread.worker. The executor passes it as dispatchOpts.preferredWorker
   *  so the thread runs on the pinned worker instead of the cascade default.
   *  Additive (old stores load fine — absent = cascade default). */
  worker?: string;
  /** Evangelism WP-7 (OD-4, 2026-09-16): optional per-thread MODEL pin. Set at
   *  createThread time from the orchestrator's validated spawn_thread.model
   *  (grammar /^[a-zA-Z0-9._-]{1,64}$/). The executor folds it into
   *  buildTopicTierExtraArgs' overrides slot — highest precedence, last-wins
   *  over topic tunable_defaults and the worker's static model arg. Additive
   *  (old stores load fine — absent = no pin). */
  model?: string;
  /** AI-203 WP-2 (item 2): a pending clarifying question a NON-voice thread
   *  emitted via a PA_META `question` action. Set by setPendingQuestion (only
   *  while status is running/done), cleared by takePendingQuestion when the
   *  operator presses an `rq:` option button (WP-3's callback handler). The
   *  thread is NOT blocked by a pending question — it continues to done; this
   *  is passive state the callback resolves. Additive (old stores load fine). */
  pendingQuestion?: { text: string; options: string[] };
  /** Router-metadata wave (2026-09-20, §1.2): the ORIGIN turn's routing
   *  provenance (TurnRoutingMeta), stamped into every dispatch's env by the
   *  executor's getEnv (buildRoutingProvenanceEnv). Persisted — NOT a closure —
   *  because a queued/parked thread may start minutes after the origin turn.
   *  Set at createThread time from the spawn's HandleSpawnArgs.routing;
   *  old stores load fine (additive — the dependsOn precedent), absent = no
   *  PA_ROUTING_* keys on the thread's dispatches. */
  routing?: TurnRoutingMeta;
  /** Unified-routing-brain phase A (S17): the router's dispatch decision for
   *  this thread — the candidate ORDER to try and the per-candidate model/effort
   *  that ride it. Persisted — NOT a closure — for the same reason `routing` is:
   *  a queued or parked thread may START MINUTES LATER, so the decision has to
   *  outlive the turn that made it. Set at createThread time from the spawn's
   *  HandleSpawnArgs.dispatch; old stores load fine (additive), absent = the
   *  frozen pre-router dispatch shape. An explicit `worker` pin WINS over the
   *  bag (the executor checks it first) — that is R4's surviving thread pin. */
  dispatch?: DispatchBag;
  /** Phase D: the channel this record's store serves; absent ⇒ 'telegram' (only pwa stores stamp it). */
  channel?: ThreadStoreChannel;
  /** Phase D (topic-chat lane): 'chat' = the topic's ONE persistent chat record — never 'done',
   *  cap-exempt both ways, startable only while it holds pendingInput. Absent = a work thread. */
  lane?: 'chat';
  /** Phase D (pwa serial conversations): the ledger conversation this record serves. Absent on
   *  inbox-lane routing turns and on every telegram record. */
  conversationId?: string;
  /** Phase D (pwa lanes only): per-turn data carried from the route-queue line. */
  pwa?: PwaRecordFields;
  /** Dispatch-durability 2026-10-22 (WP-6): the current dispatch phase and metadata. Optional — old stores load fine. */
  runState?: LaneRunState;
  /** Dispatch-durability 2026-10-22 (WP-6): id of the record this one re-dispatches (set by redispatchLaneRecord). Optional — old stores load fine. */
  redispatchOf?: string;
  /** resume-on-close attempts queued for this record (answer-completeness 2026-10-30); additive, old stores load fine. */
  closeResumes?: number;
  /** auto-rescue inputs queued for this record after the nudge was spent (auto-rescue wave 2026-11-13); additive, old stores load fine. */
  autoRescues?: number;
  /** Follow-ups v2 (2026-11-15): operator follow-ups waiting on this record
   *  (After this / Redirect), each keyed by its own voice task id. Delivered by
   *  the executor's input takes beside `pendingInput`; a taken item stays here
   *  (stamped `takenRunSeq`) until that run settles, so a run that dies
   *  mid-turn never loses it. Additive — old stores load fine; telegram
   *  records never carry it. */
  pendingItems?: PendingItem[];
  /** Follow-ups v2: one entry per CLI session that has worked on this record,
   *  newest `last_run_at` first. A CLI has at most one entry (its newest
   *  session). Resume picks the dispatching CLI's OWN entry; the continuation
   *  prompt lists them all. Additive. */
  lineage?: LineageEntry[];
  /** Follow-ups v2: the current/last dispatch's raw output log (pa's worker
   *  tee, `<paHome>/logs/worker-tee/<contextId>.out`) — readable for every
   *  CLI. Additive. */
  outputLog?: string;
  /** Try-again wave (2026-11-08): the hops (worker + model) that stopped before answering on this turn. A "Try again" answer to the exhausted ask re-dispatches on a hop NOT listed here; a further exhaustion appends, so the next Try again keeps stepping. `model` absent = the worker has no model knob, so the whole worker is excluded. Additive, old stores load fine. */
  excludedHops?: ExcludedHop[];
}

export type { ExcludedHop };

/** The channel a thread store serves (phase D). */
export type ThreadStoreChannel = 'telegram' | 'pwa';

export interface PwaRecordFields {
  /** The route-queue line's q_id (claims log). */
  qId?: string;
  /** The route-queue line's append ts (claims-log queue delay). */
  queuedTs?: string;
  /** Which steer arm wrote this turn; absent on plain turns. */
  steer?: 'queue' | 'interrupt' | 'deadline';
  /** The phase-B brain carry from the route line (re-validated at dispatch). */
  decision?: Record<string, unknown>;
  /** Advisory briefing pointer stamped at createThread on continuation-declined
   *  spawns: the prior CLI session's transcript path, so a cross-CLI spawn's
   *  briefing can point at it (never paste the transcript). The adapter
   *  forwards it onto the dispatch job (prior_session_path) and the executor
   *  renders it as the `## Previous session log` section of the fresh base
   *  briefing; the resume-refused fork re-resolves its own path from the
   *  captured session. Additive. */
  priorSessionPath?: string;
  /** routing-brain-owns-dispatch §0.5 (2026-10-19): the intake brain's
   *  resume answer for this continuation turn. Stamped by the wake arm
   *  (alongside `decision`) and by the continuation-declined createThread
   *  from the route line's `resume` key; absent = the deterministic table
   *  decided (never stored — only the ASK's answer rides this key). At
   *  dispatch it becomes the PA_ROUTING_RESUME provenance word ('router-*';
   *  the floor words stamp when this field is ABSENT). Additive. */
  resume?: 'resume' | 'fresh';
  /** Contract v8 (unified-lean-resumes): the route line's lean payload, kept
   *  so a claim-time continuation wakes the incumbent with it, not the full goal. */
  leanGoal?: string;
}

let storeDirOverride: string | undefined;

function storeDir(): string {
  return storeConfig.rootDir();
}

function storePath(key: string): string {
  return join(storeDir(), `${key}.json`);
}

/**
 * Per-key serialization — all read-modify-write cycles for one topic run
 * through withBoundedQueue (stall.ts, the WP-A convention). The old shape was
 * a hand-rolled promise chain that awaited its
 * predecessor FOREVER — the pattern this store inherited verbatim from the
 * bot's topic-threads.ts and the last offender the bounded-serializers scanner
 * flagged. Now FIFO per namespaced key, with the stall.ts semantics: a
 * predecessor unsettled past PA_STORE_WAIT_MAX_MS (default 180 s) detaches
 * with a stall record (store label 'lane-thread-store') and this caller
 * proceeds; AI-315 keeps the whole wedged chain at ~one bound. The detach
 * tradeoff here: two overlapping read-modify-write cycles on one key can lose
 * the earlier one's persist (whole-map last-writer-wins) — surfaced as a stall
 * record rather than an unbounded queue wait.
 */
const LOCK_QUEUE_PREFIX = 'lane-thread-store:';
const lockedKeys = new Set<string>();

function withKeyLock<T>(key: string, fn: () => Promise<T>): Promise<T> {
  lockedKeys.add(key);
  return withBoundedQueue(`${LOCK_QUEUE_PREFIX}${key}`, fn, {
    store: 'lane-thread-store',
    target: key,
  });
}

/**
 * Load one topic's records. Absent file ⇒ empty (normal). Corrupt/unreadable
 * ⇒ fail-to-empty + warn — never a throw into the dispatch path.
 */
async function load(key: string): Promise<Map<string, ThreadRecord>> {
  // Windows refuses to rename over a file another handle has open for reading
  // (EPERM). The store's lock-free readers poll constantly, so an unguarded
  // persist loses its rename after the retries run out — and callers swallow
  // that failure, leaving the record stuck at its older state. Same-process
  // readers therefore wait out a rename in progress, and persist waits for
  // reads already open (measured: 17 of 400 renames failed under a 10 ms
  // reader, 0 without one, on C: and D: alike).
  let gate: Promise<void> | undefined;
  while ((gate = renameGates.get(key)) !== undefined) await gate;
  const read = loadFromDisk(key);
  let reads = openReads.get(key);
  if (!reads) openReads.set(key, (reads = new Set()));
  const tracked = read.then(() => undefined, () => undefined);
  reads.add(tracked);
  try {
    return await read;
  } finally {
    reads.delete(tracked);
    if (reads.size === 0 && openReads.get(key) === reads) openReads.delete(key);
  }
}

const renameGates = new Map<string, Promise<void>>();
const openReads = new Map<string, Set<Promise<void>>>();

async function loadFromDisk(key: string): Promise<Map<string, ThreadRecord>> {
  const map = new Map<string, ThreadRecord>();
  let raw: string;
  try {
    raw = await readFile(storePath(key), 'utf8');
  } catch (err) {
    if ((err as NodeJS.ErrnoException)?.code !== 'ENOENT') {
      logger.warn('topic-threads', 'store unreadable, treating as empty', {
        key,
        error: (err as Error).message,
      });
    }
    return map;
  }
  try {
    const obj = JSON.parse(raw) as Record<string, ThreadRecord>;
    for (const [id, rec] of Object.entries(obj)) map.set(id, rec);
  } catch (err) {
    logger.warn('topic-threads', 'store corrupt, treating as empty', {
      key,
      error: (err as Error).message,
    });
  }
  return map;
}

async function persist(key: string, map: Map<string, ThreadRecord>): Promise<void> {
  // Resolve the directory and path once, before any await: a persist delayed
  // behind a gate or an open read must write where it was called, never into
  // whatever the store root has become by then.
  const dir = storeDir();
  const path = storePath(key);
  await mkdir(dir, { recursive: true });
  const data = JSON.stringify(Object.fromEntries(map), null, 2);
  let release!: () => void;
  const gate = new Promise<void>((resolve) => { release = resolve; });
  let prior: Promise<void> | undefined;
  while ((prior = renameGates.get(key)) !== undefined) await prior;
  renameGates.set(key, gate);
  try {
    // Readers that opened the file before the gate closed finish first, but a
    // hung read must not block writes forever: bounded wait, then write (the
    // atomic writer's own retry still applies).
    const pending = [...(openReads.get(key) ?? [])];
    if (pending.length > 0) {
      let timer: ReturnType<typeof setTimeout> | undefined;
      const timeout = new Promise<void>((resolve) => {
        timer = setTimeout(resolve, OPEN_READ_WAIT_MS);
        timer.unref?.();
      });
      try {
        await Promise.race([Promise.all(pending), timeout]);
      } finally {
        if (timer !== undefined) clearTimeout(timer);
      }
    }
    await writeFileAtomic(path, data);
  } finally {
    if (renameGates.get(key) === gate) renameGates.delete(key);
    release();
  }
}

/** Longest persist waits for already-open reads of its key before writing anyway. */
const OPEN_READ_WAIT_MS = 5000;

/** Restart-requeue grace: a record demoted back to `queued` waits this long
 *  before the claim funnel may pick it up — one gentle cycle of separation
 *  between the demotion and the re-dispatch (2026-09-13). */
export const RESTART_PARK_GRACE_MS = 5 * 60 * 1000;

/**
 * The restart-park field shape — SINGLE SOURCE for every writer that requeues
 * a crashed/restarted run (`demoteStale`'s lazy sweep and the orphan-reaper's
 * settleOrphanedThread demote, AI-228). A crash is not an attempt outcome:
 * `attempts`/`unavailableParks`/`pendingInput` are deliberately NOT in this
 * shape — callers must not add them (the requeue preserves queued steer input
 * and the wall-park episode counters verbatim). `reason` is the only
 * writer-specific part: name the evidence, never a duration you did not
 * measure.
 */
export function restartParkFields(
  nowMs: number,
  reason: string,
): Pick<ThreadRecord, 'status' | 'lastError' | 'parkedUntil' | 'updatedAt'> {
  return {
    status: 'queued',
    lastError: `restart-parked: ${reason} — auto-requeued`.slice(0, 300),
    parkedUntil: new Date(nowMs + RESTART_PARK_GRACE_MS).toISOString(),
    updatedAt: new Date(nowMs).toISOString(),
  };
}

/**
 * Running records wedged past TOPIC_THREAD_STALE_MS REQUEUE instead of failing
 * (lazy, on read). The executor lives in this process, so a 30-min-silent run
 * means the bot restarted or crashed under it — the work itself is still
 * wanted. The record goes back to `queued` with a restart-parked lastError and
 * a 5-minute parkedUntil, so the claim pass that did the demotion skips it for
 * one gentle cycle before re-claiming; the re-claim's own thread FYI is the
 * visibility (no separate notification). Queued records are exempt — no
 * executor means no pump, and a healthy queued record is revived by the
 * reconcile drain (increment 4), never demoted.
 */
function demoteStale(map: Map<string, ThreadRecord>): boolean {
  const now = Date.now();
  let changed = false;
  for (const rec of map.values()) {
    if (rec.status !== 'running') continue;
    const updated = Date.parse(rec.updatedAt);
    if (!Number.isFinite(updated) || now - updated < TOPIC_THREAD_STALE_MS) continue;
    // The park stamp and gate already exist (wall-park); unavailableParks is
    // the worker-unavailability counter and is deliberately untouched here.
    Object.assign(rec, restartParkFields(
      now,
      `no activity for ${Math.round(TOPIC_THREAD_STALE_MS / 60000)}m (bot restart or crash)`,
    ));
    changed = true;
  }
  return changed;
}

export type CreateThreadResult =
  | { ok: true; thread: ThreadRecord }
  | { ok: false; reason: string };

export type DependencyState = 'satisfied' | 'blocked' | 'unsatisfiable';

/** Pure. 'satisfied' when every id resolves to status 'done' (or the list is
 *  empty); 'unsatisfiable' when any id resolves to 'failed'/'cancelled' or does
 *  not resolve at all (a dependency referenced by a live record is prune-protected,
 *  so an unresolvable id means a corrupt/hand-edited store — never an infinite wait);
 *  'blocked' otherwise. 'unsatisfiable' outranks 'blocked'. */
export function resolveDependencyState(
  dependsOn: string[] | undefined,
  lookup: (id: string) => { status: ThreadRecord['status'] } | undefined,
): DependencyState {
  if (!dependsOn || dependsOn.length === 0) return 'satisfied';
  let blocked = false;
  for (const id of dependsOn) {
    const resolved = lookup(id);
    if (!resolved || resolved.status === 'failed' || resolved.status === 'cancelled') {
      return 'unsatisfiable';
    }
    if (resolved.status !== 'done') blocked = true;
  }
  return blocked ? 'blocked' : 'satisfied';
}

/** The first id whose resolution made the state 'unsatisfiable', with the status it
 *  resolved to ('missing' when it did not resolve). Used for the cancel reason. */
export function firstUnsatisfiableDependency(
  dependsOn: string[] | undefined,
  lookup: (id: string) => { status: ThreadRecord['status'] } | undefined,
): { id: string; status: ThreadRecord['status'] | 'missing' } | null {
  if (!dependsOn) return null;
  for (const id of dependsOn) {
    const resolved = lookup(id);
    if (!resolved) return { id, status: 'missing' };
    if (resolved.status === 'failed' || resolved.status === 'cancelled') {
      return { id, status: resolved.status };
    }
  }
  return null;
}

/** The vi- id shape the voice-inbox bridge stamps into injection texts. */
export const VOICE_TASK_ID_RE = /^vi-[0-9a-f]{12}$/;
/** Mirror stamp cap: a batched spawn names at most this many voice tasks. */
export const MAX_VOICE_TASK_IDS = 5;

/**
 * Fail-open sanitation of the ask-mirroring stamp: keep only well-formed,
 * de-duplicated ids (cap 5); drop everything else silently with a logged
 * count. The mirror is best-effort — a malformed stamp must never reject a
 * spawn that would otherwise run.
 */
function sanitizeVoiceTaskIds(raw: string[] | undefined): string[] | undefined {
  if (!raw) return undefined;
  const seen = new Set<string>();
  for (const id of raw) {
    if (typeof id === 'string' && VOICE_TASK_ID_RE.test(id) && !seen.has(id)) {
      seen.add(id);
      if (seen.size >= storeConfig.maxVoiceTaskIds) break;
    }
  }
  const dropped = raw.length - seen.size;
  if (dropped > 0) {
    logger.info('topic-threads', `dropped ${dropped} invalid/duplicate voice task id(s) from the spawn stamp; ask mirroring is best-effort`);
  }
  return seen.size > 0 ? [...seen] : undefined;
}

/**
 * Fail-open sanitation of a spawn's `dependsOn`: keep only well-formed
 * `t-<n>` ids that EXIST in the loaded map, de-duplicated, capped at
 * MAX_DEPENDS_ON_PER_THREAD; drop the rest with one logged count. Modelled
 * line-for-line on sanitizeVoiceTaskIds — a bad dependsOn must never reject a
 * spawn that would otherwise run, it degrades to no dependsOn instead.
 */
function sanitizeDependsOn(raw: string[] | undefined, map: Map<string, ThreadRecord>): string[] | undefined {
  if (!raw) return undefined;
  const seen = new Set<string>();
  for (const id of raw) {
    if (typeof id === 'string' && /^t-\d+$/.test(id) && map.has(id) && !seen.has(id)) {
      seen.add(id);
      if (seen.size >= MAX_DEPENDS_ON_PER_THREAD) break;
    }
  }
  const dropped = raw.length - seen.size;
  if (dropped > 0) {
    logger.info('topic-threads', `dropped ${dropped} invalid/duplicate/unknown dependsOn id(s) from the spawn`);
  }
  return seen.size > 0 ? [...seen] : undefined;
}

/** Per-process store configuration (phase D, spec §2.8). */
export interface ThreadStoreConfig {
  channel: ThreadStoreChannel;
  /** Directory holding `<key>.json`; called on every access so test overrides stay live. */
  rootDir: () => string;
  /** Work-record running cap per key (chat records are exempt). */
  maxRunning: number;
  /** Largest accepted `goal` (telegram 4000; pwa injection texts are larger). */
  maxGoalChars: number;
  /** Largest kept `voiceTaskIds` list (telegram 5; pwa batches carry more). */
  maxVoiceTaskIds: number;
  /** false = never append topic events (pwa lanes have no topic-events consumer). */
  emitTopicEvents: boolean;
  /** Follow-ups v2: renders the items ONE dispatch takes into one turn text.
   *  Default: the item texts joined by blank lines. */
  composePendingItems?: (items: readonly PendingItem[]) => string;
  /** Follow-ups v2: whether a TAKEN item's work is still unanswered — true =
   *  deliver it again to the next dispatch (the run that took it never
   *  settled). Default: true. */
  pendingItemLive?: (item: PendingItem) => boolean;
}

function defaultStoreConfig(): ThreadStoreConfig {
  return {
    channel: 'telegram',
    rootDir: () => storeDirOverride ?? join(paHome(), 'topic-threads'),
    maxRunning: MAX_RUNNING_THREADS_PER_TOPIC,
    maxGoalChars: 4000,
    maxVoiceTaskIds: MAX_VOICE_TASK_IDS,
    emitTopicEvents: true,
  };
}

let storeConfig: ThreadStoreConfig = defaultStoreConfig();

/** Configure this process's thread store (phase D). The Telegram bot never
 *  calls it — the defaults ARE the telegram store. The voice-inbox channel
 *  engine calls it once at start with channel 'pwa' and its own root. */
export function configureThreadStore(cfg: Partial<ThreadStoreConfig> & { channel: ThreadStoreChannel }): void {
  storeConfig = { ...defaultStoreConfig(), ...cfg };
}

/** The active store configuration (read-only view). */
export function threadStoreConfig(): Readonly<ThreadStoreConfig> {
  return storeConfig;
}

/** Test seam: back to the telegram defaults. */
export function _resetThreadStoreConfigForTest(): void {
  storeConfig = defaultStoreConfig();
}

export async function createThread(
  key: string,
  init: { title: string; goal: string; workdir: string; voiceTaskIds?: string[]; dependsOn?: string[]; worker?: string; model?: string; routing?: TurnRoutingMeta; dispatch?: DispatchBag; lane?: 'chat'; conversationId?: string; pwa?: PwaRecordFields; startQueued?: boolean; redispatchOf?: string },
): Promise<CreateThreadResult> {
  const title = init.title.trim();
  const goal = init.goal.trim();
  if (title.length < 1 || title.length > 80) return { ok: false, reason: 'title must be 1..80 chars' };
  if (goal.length < 1 || goal.length > storeConfig.maxGoalChars) return { ok: false, reason: `goal must be 1..${storeConfig.maxGoalChars} chars` };
  if (!init.workdir.trim()) return { ok: false, reason: 'workdir is required' };
  return withKeyLock(key, async () => {
    const map = await load(key);
    let running = 0;
    for (const rec of map.values()) if (rec.status === 'running' && rec.lane !== 'chat') running++;
    // increment 4: the cap parks instead of rejecting ("no rejections, ever") —
    // claimThreadStarts is the only path that flips a parked record to running.
    // AI-232: an unmet dependency parks the record too, via the same funnel.
    const deps = sanitizeDependsOn(init.dependsOn, map);
    const depState = resolveDependencyState(deps, (id) => map.get(id));
    const status: ThreadRecord['status'] =
      (init.lane !== 'chat' && running >= storeConfig.maxRunning) || depState !== 'satisfied' || init.startQueued === true
        ? 'queued'
        : 'running';
    let maxN = 0;
    for (const rec of map.values()) if (rec.n > maxN) maxN = rec.n;
    const n = maxN + 1;
    const now = new Date().toISOString();
    const voiceTaskIds = sanitizeVoiceTaskIds(init.voiceTaskIds);
    // AI-203 WP-2 (item 4): store the validated worker pin on the record.
    // The orchestrator's validateSpawnThreadAction already checked the shape
    // (≤16 chars, /^[a-z0-9_-]+$/i); a non-string/empty value degrades to no
    // pin (cascade default) rather than rejecting an otherwise-valid spawn.
    const worker = typeof init.worker === 'string' && init.worker.trim().length >= 1
      ? init.worker.trim()
      : undefined;
    // WP-7: same degrade-to-absent treatment for the model pin — the
    // orchestrator already grammar-checked it; a non-string/empty value just
    // means no pin.
    const model = typeof init.model === 'string' && init.model.trim().length >= 1
      ? init.model.trim()
      : undefined;
    // S17: the dispatch bag is stored as a COPY, and only when it actually
    // names a candidate. An empty `candidateOrder` is not a decision — storing
    // it would put an empty-order key on the record and make the executor take
    // its "has a bag" branch with nothing to dispatch from, which is a
    // different shape from a record that never got a decision at all. Copying
    // (rather than storing the caller's object) keeps the persisted record from
    // aliasing the spawn's bag, which outlives neither the store write nor a
    // later in-process mutation.
    const dispatch = init.dispatch && Array.isArray(init.dispatch.candidateOrder) && init.dispatch.candidateOrder.length > 0
      ? { candidateOrder: [...init.dispatch.candidateOrder], hops: [...(init.dispatch.hops ?? [])] }
      : undefined;
    const thread: ThreadRecord = {
      id: `t-${n}`,
      n,
      title,
      goal,
      status,
      createdAt: now,
      updatedAt: now,
      workdir: init.workdir,
      runSeq: 0,
      attempts: 0,
      pendingInput: [],
      ...(voiceTaskIds ? { voiceTaskIds } : {}),
      ...(deps ? { dependsOn: deps } : {}),
      ...(worker ? { worker } : {}),
      ...(model ? { model } : {}),
      ...(init.routing ? { routing: init.routing } : {}),
      ...(dispatch ? { dispatch } : {}),
      ...(init.lane === 'chat' ? { lane: 'chat' as const } : {}),
      ...(storeConfig.channel === 'pwa' ? { channel: 'pwa' as const } : {}),
      ...(typeof init.conversationId === 'string' && /^vi-[0-9a-f]{12}$/.test(init.conversationId)
        ? { conversationId: init.conversationId }
        : {}),
      ...(init.pwa !== undefined ? { pwa: { ...init.pwa } } : {}),
      ...(typeof init.redispatchOf === 'string' && init.redispatchOf.length > 0
        ? { redispatchOf: init.redispatchOf }
        : {}),
    };
    map.set(thread.id, thread);
    // Cap total records: prune lowest-n terminal first (n is per-topic
    // monotonic, so lowest n = oldest); running and queued records are never
    // pruned (queued is waiting work — increment 4).
    // AI-232 (C-4): also protect any terminal record still referenced by a
    // live (running/queued) record's dependsOn — pruning it would leave the
    // dependent parked forever (or, under a naive rule, wrongly cancelled).
    while (map.size > MAX_THREADS_PER_TOPIC) {
      const referenced = new Set<string>();
      for (const rec of map.values()) {
        if (rec.status !== 'running' && rec.status !== 'queued') continue;
        for (const dep of rec.dependsOn ?? []) referenced.add(dep);
      }
      let victim: ThreadRecord | null = null;
      for (const rec of map.values()) {
        if (rec.status === 'running') continue;
        if (rec.status === 'queued') continue;
        if (referenced.has(rec.id)) continue;
        if (!victim || rec.n < victim.n) victim = rec;
      }
      if (!victim) break; // no terminal victim (all running/queued/referenced) — keep the store oversize, never delete waiting work
      map.delete(victim.id);
    }
    await persist(key, map);
    return { ok: true, thread };
  });
}

/** All records for the topic, after lazy stale demotion (persisted so the running cap frees up). */
export async function listThreads(key: string): Promise<ThreadRecord[]> {
  return withKeyLock(key, async () => {
    const map = await load(key);
    if (demoteStale(map)) await persist(key, map);
    return [...map.values()];
  });
}

/** Single record, as stored (no demotion — lifecycle transitions belong to the executor). */
export async function getThread(key: string, id: string): Promise<ThreadRecord | undefined> {
  return (await load(key)).get(id);
}

/** Lock-free read of every record of one key: NO demotion, NO persist (getThread's semantics for the whole map). */
export async function readThreadsSnapshot(key: string): Promise<ThreadRecord[]> {
  return [...(await load(key)).values()];
}

/** Serving-incumbent stamp (sticky-incumbent wave 2026-10-26): who served a
 *  topic's newest thread turn — captured at spawn (`session`), never who asked
 *  or routed it. `startedAt` carries the serving time so the router's consumer
 *  can TTL-gate stickiness against the same 24 h window the resume wake arm
 *  uses; `n` rides along for diagnostics. */
export interface ServingIncumbent {
  worker: string;
  startedAt: string;
  n: number;
}

/** Pure picker: the highest-`n` record carrying a captured `session` — no
 *  other filter. Status-independent by design: a cancelled record's session
 *  was a real serve; a sessionless record never served one. */
export function newestServingSession(records: readonly ThreadRecord[]): ServingIncumbent | undefined {
  let best: ServingIncumbent | undefined;
  for (const rec of records) {
    if (!rec.session) continue;
    if (best === undefined || rec.n > best.n) {
      best = { worker: rec.session.worker, startedAt: rec.session.started_at, n: rec.n };
    }
  }
  return best;
}

/** Fail-open read of one topic's serving incumbent: one lock-free snapshot
 *  read through `newestServingSession`; ANY failure returns undefined — an
 *  incumbent hiccup must never block a routing decision. */
export async function readTopicServingIncumbent(key: string): Promise<ServingIncumbent | undefined> {
  try {
    return newestServingSession(await readThreadsSnapshot(key));
  } catch {
    return undefined;
  }
}

export type QueueInputResult = { ok: true } | { ok: false; reason: string };

/**
 * Queue a steer message for delivery by the executor. Does NOT flip a
 * terminal thread back to running — the executor owns status transitions.
 */
export async function queueThreadInput(key: string, id: string, text: string): Promise<QueueInputResult> {
  const trimmed = text.trim();
  if (trimmed.length < 1 || trimmed.length > 4000) {
    return { ok: false, reason: 'message must be 1..4000 chars' };
  }
  return withKeyLock(key, async () => {
    const map = await load(key);
    const rec = map.get(id);
    if (!rec) return { ok: false, reason: `unknown thread ${id}` };
    if (rec.pendingInput.length >= MAX_PENDING_INPUT_PER_THREAD) {
      return { ok: false, reason: `pending input is full (${MAX_PENDING_INPUT_PER_THREAD} max)` };
    }
    rec.pendingInput.push(trimmed);
    rec.updatedAt = new Date().toISOString();
    await persist(key, map);
    return { ok: true };
  });
}

// --- Follow-ups v2: pending items ------------------------------------------------

/** Untaken items, redirects first (send order), then queue items (send order).
 *  `at` is a millisecond timestamp, so messages sent in the same millisecond
 *  tie on it; a tie falls to the follow-up's send `seq` when both items
 *  carry one, else keeps array order (Array.sort is stable) — never the random
 *  task id. */
function orderedItems(items: readonly PendingItem[]): PendingItem[] {
  const byAt = (a: PendingItem, b: PendingItem) => (a.at < b.at ? -1 : a.at > b.at ? 1 : a.seq !== undefined && b.seq !== undefined ? a.seq - b.seq : 0);
  return [...items.filter((i) => i.kind === 'redirect').sort(byAt), ...items.filter((i) => i.kind === 'queue').sort(byAt)];
}

/** Items waiting for a dispatch (not yet taken). */
export function untakenPendingItems(rec: Pick<ThreadRecord, 'pendingItems'>): PendingItem[] {
  return orderedItems((rec.pendingItems ?? []).filter((i) => i.takenRunSeq === undefined));
}

/** True when the record holds anything a dispatch would deliver: legacy
 *  steer input or an untaken follow-up item. */
export function hasPendingWork(rec: Pick<ThreadRecord, 'pendingInput' | 'pendingItems'>): boolean {
  return rec.pendingInput.length > 0 || untakenPendingItems(rec).length > 0;
}

export type AddPendingItemResult = { ok: true; added: boolean } | { ok: false; reason: string };

/** Add one follow-up item. Idempotent by `item.id` (a repeat reports
 *  added:false and changes nothing). Refused on an unknown or cancelled
 *  record, an empty/oversize text, or a full record. Never flips status —
 *  the caller parks/pumps. */
export async function addPendingItem(
  key: string,
  id: string,
  item: { id: string; kind: PendingItem['kind']; text: string; taskIds: readonly string[]; at?: string; seq?: number },
): Promise<AddPendingItemResult> {
  const text = item.text.trim();
  if (text.length < 1 || text.length > 4000) return { ok: false, reason: 'item text must be 1..4000 chars' };
  return withKeyLock(key, async () => {
    const map = await load(key);
    const rec = map.get(id);
    if (!rec) return { ok: false, reason: `unknown thread ${id}` };
    if (rec.status === 'cancelled') return { ok: false, reason: `thread ${id} is cancelled` };
    const items = rec.pendingItems ?? [];
    if (items.some((i) => i.id === item.id)) return { ok: true, added: false };
    if (items.length >= MAX_PENDING_ITEMS_PER_THREAD) return { ok: false, reason: `pending items are full (${MAX_PENDING_ITEMS_PER_THREAD} max)` };
    rec.pendingItems = [...items, {
      id: item.id,
      kind: item.kind,
      text,
      taskIds: [...new Set(item.taskIds.filter((t) => VOICE_TASK_ID_RE.test(t)))],
      at: item.at ?? new Date().toISOString(),
      ...(item.seq !== undefined ? { seq: item.seq } : {}),
    }];
    rec.updatedAt = new Date().toISOString();
    await persist(key, map);
    return { ok: true, added: true };
  });
}

export type PendingItemEditResult = 'done' | 'taken' | 'absent' | 'invalid';

/** Remove one UNTAKEN item. A taken item is already with a worker and stays
 *  ('taken'). Never touches the record's status or voiceTaskIds. */
export async function removePendingItem(key: string, id: string, itemId: string): Promise<PendingItemEditResult> {
  return withKeyLock(key, async () => {
    const map = await load(key);
    const rec = map.get(id);
    const found = rec?.pendingItems?.find((i) => i.id === itemId);
    if (!rec || !found) return 'absent';
    if (found.takenRunSeq !== undefined) return 'taken';
    rec.pendingItems = (rec.pendingItems ?? []).filter((i) => i.id !== itemId);
    rec.updatedAt = new Date().toISOString();
    await persist(key, map);
    return 'done';
  });
}

/** Edit an UNTAKEN item's text and/or kind (e.g. After this → Redirect). */
export async function updatePendingItem(
  key: string,
  id: string,
  itemId: string,
  patch: { text?: string; kind?: PendingItem['kind'] },
): Promise<PendingItemEditResult> {
  const text = patch.text?.trim();
  if (text !== undefined && (text.length < 1 || text.length > 4000)) return 'invalid';
  return withKeyLock(key, async () => {
    const map = await load(key);
    const rec = map.get(id);
    const found = rec?.pendingItems?.find((i) => i.id === itemId);
    if (!rec || !found) return 'absent';
    if (found.takenRunSeq !== undefined) return 'taken';
    rec.pendingItems = (rec.pendingItems ?? []).map((i) => (i.id === itemId
      ? { ...i, ...(text !== undefined ? { text } : {}), ...(patch.kind !== undefined ? { kind: patch.kind } : {}) }
      : i));
    rec.updatedAt = new Date().toISOString();
    await persist(key, map);
    return 'done';
  });
}

/** Drop the items a settled run took (`takenRunSeq <= runSeq`): they were
 *  delivered in a turn that finished (done or failed). Returns the dropped
 *  item ids. Never throws past the store's own persist. */
export async function settleTakenItems(key: string, id: string, runSeq: number): Promise<string[]> {
  return withKeyLock(key, async () => {
    const map = await load(key);
    const rec = map.get(id);
    if (!rec || !rec.pendingItems || rec.pendingItems.length === 0) return [];
    const dropped = rec.pendingItems.filter((i) => i.takenRunSeq !== undefined && i.takenRunSeq <= runSeq);
    if (dropped.length === 0) return [];
    rec.pendingItems = rec.pendingItems.filter((i) => !dropped.includes(i));
    await persist(key, map);
    return dropped.map((i) => i.id);
  });
}

function defaultComposePendingItems(items: readonly PendingItem[]): string {
  return items.map((i) => i.text).join('\n\n');
}

/**
 * The selection ONE dispatch takes (mutates `rec`). `redeliver` = also take
 * items a previous run took but never settled, while their work is still
 * live (the executor's START take — no run of this record is in flight).
 * Redirect items (up to REDIRECT_ITEMS_PER_TURN) come first and the queue
 * items ride along after them (one combined turn, correction first); queue
 * items are taken up to PENDING_ITEMS_PER_TURN either way, the rest wait for
 * the next turn. Stale taken items (work no longer live) are dropped.
 * Returns the composed text, or undefined when nothing was taken.
 */
function takeItems(rec: ThreadRecord, nextRunSeq: number, redeliver: boolean): { text: string; hasRedirect: boolean } | undefined {
  const items = rec.pendingItems ?? [];
  if (items.length === 0) return undefined;
  const live = storeConfig.pendingItemLive ?? (() => true);
  const keep: PendingItem[] = [];
  const eligible: PendingItem[] = [];
  for (const it of items) {
    if (it.takenRunSeq === undefined) { eligible.push(it); keep.push(it); continue; }
    let stillLive = true;
    try { stillLive = live(it); } catch { stillLive = true; }
    if (!stillLive) continue; // answered — drop
    keep.push(it);
    if (redeliver) eligible.push({ ...it, takenRunSeq: undefined });
  }
  rec.pendingItems = keep;
  const ordered = orderedItems(eligible);
  if (ordered.length === 0) return undefined;
  const redirects = ordered.filter((i) => i.kind === 'redirect');
  const queues = ordered.filter((i) => i.kind === 'queue');
  // A redirect turn carries its corrections (up to REDIRECT_ITEMS_PER_TURN —
  // rapid corrections merge into one turn) plus the queued items behind them,
  // which ride along under the same per-turn cap as a queue-only turn; the
  // rest wait for the next turn, in order.
  const selected = [...redirects.slice(0, REDIRECT_ITEMS_PER_TURN), ...queues.slice(0, PENDING_ITEMS_PER_TURN)];
  const ids = new Set(selected.map((i) => i.id));
  // A re-delivering take un-marks what it did not re-select, so a later
  // settle can never drop an item that was not actually delivered.
  rec.pendingItems = keep.map((i) => (ids.has(i.id)
    ? { ...i, takenRunSeq: nextRunSeq }
    : redeliver && i.takenRunSeq !== undefined ? { ...i, takenRunSeq: undefined } : i));
  // The taken items' task ids join the record (newest first, capped) so the
  // dispatch stamps, covers and closes them.
  const incoming = [...new Set(selected.flatMap((i) => i.taskIds))];
  const have = rec.voiceTaskIds ?? [];
  rec.voiceTaskIds = [...incoming, ...have.filter((t) => !incoming.includes(t))].slice(0, storeConfig.maxVoiceTaskIds);
  const compose = storeConfig.composePendingItems ?? defaultComposePendingItems;
  let text: string;
  try {
    text = compose(selected);
  } catch {
    text = defaultComposePendingItems(selected);
  }
  return { text, hasRedirect: redirects.length > 0 };
}

/** Legacy steer input + the items' composed text, in delivery order: a
 *  correction (redirect item) reads FIRST; otherwise legacy input first. */
function mergeTaken(legacy: string[], items: { text: string; hasRedirect: boolean } | undefined): string[] {
  if (items === undefined) return legacy;
  return items.hasRedirect ? [items.text, ...legacy] : [...legacy, items.text];
}

// --- Follow-ups v2: lineage ------------------------------------------------------------

/** Pure: the lineage after `session` ran (now). A new session for a worker
 *  replaces that worker's entry; the same session just refreshes
 *  `last_run_at`. Newest first. */
export function withLineage(
  lineage: readonly LineageEntry[] | undefined,
  session: ThreadSessionInfo,
  extra: { output_log?: string; nowIso?: string } = {},
): LineageEntry[] {
  const now = extra.nowIso ?? new Date().toISOString();
  const prior = (lineage ?? []).find((e) => e.worker === session.worker);
  const entry: LineageEntry = prior !== undefined && prior.session_id === session.session_id
    ? { ...prior, last_run_at: now, ...(extra.output_log !== undefined ? { output_log: extra.output_log } : {}) }
    : {
        worker: session.worker,
        session_id: session.session_id,
        started_at: session.started_at,
        last_run_at: now,
        ...(extra.output_log !== undefined ? { output_log: extra.output_log } : {}),
      };
  return [entry, ...(lineage ?? []).filter((e) => e.worker !== session.worker)]
    .sort((a, b) => (a.last_run_at < b.last_run_at ? 1 : a.last_run_at > b.last_run_at ? -1 : 0));
}

export type QueueCloseResumeResult = 'queued' | 'exhausted' | 'skipped-pending-input' | 'missing' | 'invalid';

/**
 * Resume-on-close (answer-completeness 2026-10-30): queue ONE nudge and bump
 * `closeResumes` atomically under the key lock. A record already holding steer
 * input is left alone (the steer drains first); a record at `max` is
 * exhausted. Never throws past the store's own persist.
 */
export async function queueCloseResumeInput(key: string, id: string, text: string, max: number): Promise<QueueCloseResumeResult> {
  return withKeyLock(key, async () => {
    const map = await load(key);
    const rec = map.get(id);
    if (!rec) return 'missing';
    if (rec.pendingInput.length > 0) return 'skipped-pending-input';
    if ((rec.closeResumes ?? 0) >= max) return 'exhausted';
    const trimmed = text.trim();
    if (trimmed.length < 1 || trimmed.length > 4000) return 'invalid';
    rec.pendingInput.push(trimmed);
    rec.closeResumes = (rec.closeResumes ?? 0) + 1;
    rec.updatedAt = new Date().toISOString();
    await persist(key, map);
    return 'queued';
  });
}

/**
 * Auto-rescue (2026-11-13): queue ONE rescue input and bump `autoRescues`
 * atomically under the key lock — the exact discipline of
 * queueCloseResumeInput, counted on its own additive field so the nudge bound
 * and the rescue bound stay independent. A record already holding steer input
 * is left alone (the steer drains first; the next exhaustion retries the
 * rescue); a record at `max` is exhausted. Never throws past the store's own
 * persist.
 */
export async function queueAutoRescueInput(key: string, id: string, text: string, max: number): Promise<QueueCloseResumeResult> {
  return withKeyLock(key, async () => {
    const map = await load(key);
    const rec = map.get(id);
    if (!rec) return 'missing';
    if (rec.pendingInput.length > 0) return 'skipped-pending-input';
    if ((rec.autoRescues ?? 0) >= max) return 'exhausted';
    const trimmed = text.trim();
    if (trimmed.length < 1 || trimmed.length > 4000) return 'invalid';
    rec.pendingInput.push(trimmed);
    rec.autoRescues = (rec.autoRescues ?? 0) + 1;
    rec.updatedAt = new Date().toISOString();
    await persist(key, map);
    return 'queued';
  });
}

/** Append a hop to the record's excluded set (deduped by worker+model). No-op for an unknown record. Never throws past the store's own persist. */
export async function addExcludedHop(key: string, id: string, hop: ExcludedHop): Promise<void> {
  await withKeyLock(key, async () => {
    const map = await load(key);
    const rec = map.get(id);
    if (!rec) return;
    const list = rec.excludedHops ?? [];
    if (list.some((h) => h.worker === hop.worker && h.model === hop.model)) return;
    rec.excludedHops = [...list, hop.model !== undefined ? { worker: hop.worker, model: hop.model } : { worker: hop.worker }];
    rec.updatedAt = new Date().toISOString();
    await persist(key, map);
  });
}

/**
 * ATOMIC take: read + clear one thread's pendingInput under the same per-key
 * lock queueThreadInput writes under, and return the cleared array (order
 * preserved). [] when the thread is unknown or has nothing queued. Stamps
 * updatedAt when it took ≥1 input (a thread receiving steer input is alive —
 * keeps the stale-demotion clock honest); no write when it took none. Never
 * throws. Closes the lost-input window the executor's 3-pass re-read loop
 * could only narrow.
 */
export async function takePendingInput(key: string, id: string): Promise<string[]> {
  return withKeyLock(key, async () => {
    const map = await load(key);
    const rec = map.get(id);
    if (!rec || (rec.pendingInput.length === 0 && (rec.pendingItems ?? []).length === 0)) return [];
    // Follow-ups v2: the START take re-delivers items a dead run took.
    const before = JSON.stringify(rec.pendingItems ?? []);
    const taken = mergeTaken(rec.pendingInput, takeItems(rec, rec.runSeq + 1, true));
    if (taken.length === 0) {
      if (JSON.stringify(rec.pendingItems ?? []) !== before) await persist(key, map).catch(() => {});
      return [];
    }
    rec.pendingInput = [];
    rec.updatedAt = new Date().toISOString();
    try {
      await persist(key, map);
    } catch (err) {
      // The clear did not land — the inputs are still durably queued, so the
      // honest answer is "nothing was taken" (load()'s fail-to-empty
      // precedent); the next take picks them up.
      logger.warn('topic-threads', `takePendingInput persist failed; inputs stay queued: ${(err as Error).message}`, { key, id });
      return [];
    }
    return taken;
  });
}

/**
 * AI-203 WP-2 (item 2): set a pending clarifying question on a NON-voice
 * thread's record. Under the per-key lock: only when the record exists AND
 * its status is `running` or `done` (a question on a queued/cancelled/failed
 * record has no live executor to receive the answer); stamps `updatedAt`.
 * Returns false when the record is absent or not in a question-accepting
 * state. Never throws. The question is passive state — the thread continues
 * to `done` regardless; `takePendingQuestion` (WP-3's callback handler) is
 * the only reader that clears it.
 */
export async function setPendingQuestion(
  key: string,
  id: string,
  question: { text: string; options: string[] },
): Promise<boolean> {
  return withKeyLock(key, async () => {
    const map = await load(key);
    const rec = map.get(id);
    if (!rec) return false;
    if (rec.status !== 'running' && rec.status !== 'done') return false;
    rec.pendingQuestion = question;
    rec.updatedAt = new Date().toISOString();
    try {
      await persist(key, map);
    } catch (err) {
      logger.warn('topic-threads', `setPendingQuestion persist failed: ${(err as Error).message}`, { key, id });
      return false;
    }
    return true;
  });
}

/**
 * AI-203 WP-2 (item 2): atomic read-and-clear of a thread's pendingQuestion
 * under the same per-key lock setPendingQuestion writes under. Returns the
 * question when one was set, undefined when absent or already answered (the
 * idempotent no-op that makes a stale `rq:` button press graceful). Stamps
 * `updatedAt` when it took a question (the record is alive — an answer is
 * steer input). Never throws.
 */
export async function takePendingQuestion(
  key: string,
  id: string,
): Promise<{ text: string; options: string[] } | undefined> {
  return withKeyLock(key, async () => {
    const map = await load(key);
    const rec = map.get(id);
    if (!rec || !rec.pendingQuestion) return undefined;
    const taken = rec.pendingQuestion;
    rec.pendingQuestion = undefined;
    rec.updatedAt = new Date().toISOString();
    try {
      await persist(key, map);
    } catch (err) {
      // The clear did not land — the question is still set, so the honest
      // answer is "nothing was taken" (takePendingInput's precedent); the
      // next take picks it up.
      logger.warn('topic-threads', `takePendingQuestion persist failed; question stays set: ${(err as Error).message}`, { key, id });
      return undefined;
    }
    return taken;
  });
}

/**
 * Bump the ownership gate and return the new value so the executor can
 * capture it atomically with the bump (capture-then-dispatch ownership).
 * Undefined when the record is gone.
 */
export async function bumpRunSeq(key: string, id: string): Promise<number | undefined> {
  return withKeyLock(key, async () => {
    const map = await load(key);
    const rec = map.get(id);
    if (!rec) return undefined;
    rec.runSeq += 1;
    rec.updatedAt = new Date().toISOString();
    await persist(key, map);
    return rec.runSeq;
  });
}

/** Shallow-merge a patch onto the record and stamp updatedAt. No-op when absent. */
export async function updateThread(key: string, id: string, patch: Partial<ThreadRecord>): Promise<void> {
  await withKeyLock(key, async () => {
    const map = await load(key);
    const rec = map.get(id);
    if (!rec) return;
    Object.assign(rec, patch);
    rec.updatedAt = new Date().toISOString();
    await persist(key, map);
  });
}

/**
 * Owned-run guarded write (audit-fix wave AF-08, race 1b). Under the per-key
 * lock the record is re-loaded fresh and the patch is applied ONLY while it is
 * not `cancelled` AND still on the runSeq the caller's run captured. A stop
 * (cancelOneThread, cancelRunningThreads) or a newer run's bumpRunSeq that
 * landed during the caller's last await wins: nothing is written and false is
 * returned, so the caller drops its finished result instead of overwriting
 * the stop. False when the record is absent. Stamps updatedAt on a write
 * (updateThread's shape). It does not require `running`, unlike
 * settleOrphanedThread: a record demoteStale requeued mid-run keeps today's
 * outcome (the finished result lands).
 */
export async function updateThreadIfActive(
  key: string,
  id: string,
  expectedRunSeq: number,
  patch: Partial<ThreadRecord>,
): Promise<boolean> {
  return withKeyLock(key, async () => {
    const map = await load(key);
    const rec = map.get(id);
    if (!rec) return false;
    if (rec.status === 'cancelled' || rec.runSeq !== expectedRunSeq) return false;
    Object.assign(rec, patch);
    rec.updatedAt = new Date().toISOString();
    await persist(key, map);
    return true;
  });
}

/**
 * Owned-run drain take (audit-fix wave AF-19, race 1). Under the per-key lock
 * the record is re-loaded fresh. When it is `cancelled`, or no longer on the
 * runSeq the caller's run captured, nothing is taken and null is returned:
 * the queued input stays on the record, so a stop never drops it and a
 * stopped record never runs it (a newer run drains it at its own end).
 * Otherwise the queued input is taken AND the record is set `running` in ONE
 * write, and the taken array is returned (order preserved). [] when nothing
 * is queued (no write) or when the persist failed (the inputs stay durably
 * queued, takePendingInput's rule). Null when the record is absent.
 */
export async function takePendingInputIfActive(
  key: string,
  id: string,
  expectedRunSeq: number,
): Promise<string[] | null> {
  return withKeyLock(key, async () => {
    const map = await load(key);
    const rec = map.get(id);
    if (!rec) return null;
    if (rec.status === 'cancelled' || rec.runSeq !== expectedRunSeq) return null;
    // Follow-ups v2: the run that just settled delivered the items it took.
    if (rec.pendingItems !== undefined) {
      rec.pendingItems = rec.pendingItems.filter((i) => i.takenRunSeq === undefined || i.takenRunSeq > expectedRunSeq);
    }
    const items = takeItems(rec, expectedRunSeq + 1, false);
    if (rec.pendingInput.length === 0 && items === undefined) return [];
    const taken = mergeTaken(rec.pendingInput, items);
    rec.pendingInput = [];
    rec.status = 'running';
    rec.updatedAt = new Date().toISOString();
    try {
      await persist(key, map);
    } catch (err) {
      logger.warn('topic-threads', `takePendingInputIfActive persist failed; inputs stay queued: ${(err as Error).message}`, { key, id });
      return [];
    }
    return taken;
  });
}

/**
 * ATOMIC union-append of voice task ids onto the record's CURRENT `voiceTaskIds`.
 * Under the per-key lock the record is re-loaded fresh and each id absent from it
 * is appended at the tail (or the HEAD with `newFirst`, the lane-continuation
 * convention; existing ids keep their relative order, none dropped), so a
 * concurrent writer's ids (the steer/wake itself, a parallel dispatch,
 * resume-on-close) survive. This replaces the read-modify-write
 * `updateThread(key, id, { voiceTaskIds: [...staleRec.voiceTaskIds, x] })`, which
 * overwrote whatever landed between the caller's read and its write (2026-11-09,
 * steer-queue audit). `cap` (optional) evicts the OLDEST ids, never the
 * newly added ones (tail-append keeps the last `cap`, `newFirst` keeps the first
 * `cap`); omitted = unbounded. (`opts` = { cap?, newFirst? }.) Only well-formed ids
 * (`VOICE_TASK_ID_RE`) are appended. Returns the resulting list, or undefined
 * when the record is absent. Stamps updatedAt only when it appended something.
 */
export async function appendVoiceTaskIds(key: string, id: string, ids: readonly string[], opts: { cap?: number; newFirst?: boolean } = {}): Promise<string[] | undefined> {
  const { cap, newFirst } = opts;
  return withKeyLock(key, async () => {
    const map = await load(key);
    const rec = map.get(id);
    if (!rec) return undefined;
    const have = rec.voiceTaskIds ?? [];
    const seen = new Set(have);
    const added: string[] = [];
    for (const v of ids) {
      if (typeof v === 'string' && VOICE_TASK_ID_RE.test(v) && !seen.has(v)) {
        seen.add(v);
        added.push(v);
      }
    }
    if (added.length === 0) return [...have];
    const merged = newFirst ? [...added, ...have] : [...have, ...added];
    // Cap evicts the OLDEST ids and never the ones just added: newFirst keeps the head
    // (oldest sit at the tail), a tail-append keeps the tail (oldest sit at the head).
    rec.voiceTaskIds = cap !== undefined && cap > 0 ? (newFirst ? merged.slice(0, cap) : merged.slice(-cap)) : merged;
    rec.updatedAt = new Date().toISOString();
    await persist(key, map);
    return [...rec.voiceTaskIds];
  });
}

/** Throttled activity pump target: bump updatedAt only when it has aged past the throttle. */
export async function touchThread(key: string, id: string): Promise<void> {
  await withKeyLock(key, async () => {
    const map = await load(key);
    const rec = map.get(id);
    if (!rec) return;
    const updated = Date.parse(rec.updatedAt);
    if (Number.isFinite(updated) && Date.now() - updated < THREAD_ACTIVITY_THROTTLE_MS) return;
    rec.updatedAt = new Date().toISOString();
    await persist(key, map);
  });
}

/**
 * Conditional settle for the startup orphan-thread reaper (AI-228). Under the
 * per-key lock the record is re-loaded fresh (bumpRunSeq's pattern, not the
 * caller's stale copy) and the patch is applied ONLY while the record is still
 * `running` AND still on the runSeq the reaper adopted — the idempotency
 * primitive: a settle racing a claim, a /stop cancel, a demoteStale requeue or
 * a terminal settle is a clean no-op, and a second reaper pass over an
 * already-settled store writes nothing. Returns whether it wrote. Stamps
 * updatedAt on a write (last like updateThread — the settle time feeds the
 * late voice-closure sweep's grace clock). Does NOT emit topic events — the
 * caller owns visibility, matching cancelOneThread's split.
 */
export async function settleOrphanedThread(
  key: string,
  id: string,
  expectedRunSeq: number,
  patch: Partial<ThreadRecord>,
): Promise<boolean> {
  return withKeyLock(key, async () => {
    const map = await load(key);
    const rec = map.get(id);
    if (!rec) return false;
    if (rec.status !== 'running' || rec.runSeq !== expectedRunSeq) return false;
    Object.assign(rec, patch);
    rec.updatedAt = new Date().toISOString();
    await persist(key, map);
    return true;
  });
}

/**
 * AI-232 cascade: cancel every live record whose dependencies can never be met.
 * Ascending `n` in ONE pass is transitively complete: `dependsOn` is written only at
 * creation and a new record has no dependents, so every edge points to a lower `n`.
 * Returns the records it flipped (for event emission by the caller). Mutates `map`;
 * the caller persists.
 */
function cascadeUnsatisfiable(map: Map<string, ThreadRecord>): Array<{ rec: ThreadRecord; dep: { id: string; status: string } }> {
  const flipped: Array<{ rec: ThreadRecord; dep: { id: string; status: string } }> = [];
  const now = new Date().toISOString();
  for (const rec of [...map.values()].sort((a, b) => a.n - b.n)) {
    if (rec.status !== 'queued') continue;
    if (!rec.dependsOn || rec.dependsOn.length === 0) continue;
    const state = resolveDependencyState(rec.dependsOn, (id) => map.get(id));
    if (state !== 'unsatisfiable') continue;
    const dep = firstUnsatisfiableDependency(rec.dependsOn, (id) => map.get(id));
    if (!dep) continue; // unreachable given state === 'unsatisfiable', kept defensive
    rec.status = 'cancelled';
    rec.lastError = `dependency ${dep.id} ended ${dep.status}; cancelled instead of waiting (AI-232)`.slice(0, 300);
    rec.updatedAt = now;
    flipped.push({ rec, dep });
  }
  return flipped;
}

/** Claim-selection options (phase D). */
export interface ThreadClaimOptions {
  /** Work-record running cap (chat records never count and are never capped). */
  maxRunning: number;
  /** pwa serial conversations: one running record per conversationId; a claimed
   *  record folds every other startable record of its conversation. */
  serial: boolean;
  nowMs: number;
  /** Wake-arm batch recovery (operator design ruling 2026-10-17, AI-480):
   *  the LEDGER conversation of a record that carries NO stored
   *  `conversationId` (inbox-lane records store none by the continuation-only
   *  exclusion). Consulted ONLY as a fallback — a stored id always wins, so
   *  every pre-existing caller is byte-identical. With it, the serial fold
   *  groups queued records of ONE conversation into ONE claimed turn (the
   *  ruling: one conversation, one live turn) instead of fanning them out as
   *  parallel lane threads; records of DIFFERENT conversations still claim
   *  separately. A throw reads as undefined (fail-open — a resolver fault
   *  must never change what claims). */
  conversationKeyFor?: (rec: ThreadRecord) => string | undefined;
  /** WP2c F2 (2026-12-07): session workers with an ACTIVE bench, resolved by
   *  the async caller (claimThreadStarts, lazy dynamic import of rate-limits —
   *  no module-cycle edge) with the fail-open posture (a thrown check reads
   *  as not-cooling). A grouped record whose captured session's worker is in
   *  the set contributes NO child-resume pointer to the composed batch goal —
   *  the successor goes through fresh-dispatch routing, which honors benches.
   *  Absent/empty ⇒ byte-identical composition. */
  coolingSessionWorkers?: ReadonlySet<string>;
}

export interface ThreadClaimSelection {
  claimed: ThreadRecord[];
  /** Records folded into a claimed one (serial only). */
  folded: Array<{ id: string; into: string }>;
}

/**
 * The ONE claim predicate set (AI-203 increment 4 + AI-232 + phase D) as a pure
 * function over a loaded store map: claimThreadStarts runs it under the per-key
 * lock. MUTATES the records it claims (status 'running') and folds (status
 * 'cancelled', lastError `folded into <id>`); never persists.
 *
 * Startable: status 'queued', dependencies satisfied, park stamp past, and for
 * a chat record pendingInput non-empty (an idle parked chat record is
 * reserved, never waiting work). Lowest n first. A WORK record waits once the
 * work running count reaches maxRunning (chat records are cap-exempt both
 * ways). Serial: a record whose conversation already has a running record
 * waits; a claimed conversation record takes every other startable record of
 * that conversation with it — goal = the batch recovery composition
 * (`composeBatchRecoveryGoal`: batchHeader(k) + one task block per queued
 * turn, each with its captured-session resume pointer where one exists, plus
 * the per-task progress/completion contract), voiceTaskIds united, the
 * per-row brain carry dropped (the dispatch decides again). The conversation
 * of a record without a stored `conversationId` comes from
 * `conversationKeyFor` when the caller supplies one (AI-480: inbox-lane
 * records store none, so without the resolver same-conversation batches
 * fanned out as parallel lane threads); records of different conversations
 * claim separately. Telegram records never carry conversationId, so the fold
 * is inert there.
 */
export function selectThreadClaims(map: Map<string, ThreadRecord>, opts: ThreadClaimOptions): ThreadClaimSelection {
  const nowIso = new Date(opts.nowMs).toISOString();
  // Can-fail neuter flag (pa can-fail technique): a runtime flag the compiler
  // cannot fold. true ONLY for the AI-480 can-fail proof — it makes the
  // resolver path dead so the S17-S21 pins go red. Shipped value false; never
  // true outside the proof.
  const CANFAIL_SKIP_RESOLVER = false;
  /** The record's conversation key: the stored id when present (it always
   *  wins), else the injected ledger resolver; a resolver throw reads as
   *  undefined — fail-open, the record simply never folds. */
  const conversationKeyOf = (rec: ThreadRecord): string | undefined => {
    if (rec.conversationId !== undefined) return rec.conversationId;
    if (CANFAIL_SKIP_RESOLVER || opts.conversationKeyFor === undefined) return undefined;
    try {
      return opts.conversationKeyFor(rec);
    } catch {
      return undefined;
    }
  };
  let running = 0;
  const busy = new Set<string>();
  for (const rec of map.values()) {
    if (rec.status !== 'running') continue;
    if (rec.lane !== 'chat') running++;
    const key = conversationKeyOf(rec);
    if (key !== undefined) busy.add(key);
  }
  const startable = [...map.values()]
    .filter((rec) => rec.status === 'queued'
      && resolveDependencyState(rec.dependsOn, (id) => map.get(id)) === 'satisfied'
      && !(rec.parkedUntil !== undefined && Date.parse(rec.parkedUntil) > opts.nowMs)
      && (rec.lane !== 'chat' || rec.pendingInput.length > 0))
    .sort((a, b) => a.n - b.n);
  const claimed: ThreadRecord[] = [];
  const folded: Array<{ id: string; into: string }> = [];
  const taken = new Set<string>();
  for (const rec of startable) {
    if (taken.has(rec.id)) continue;
    if (rec.lane !== 'chat' && running >= opts.maxRunning) continue;
    const convKey = conversationKeyOf(rec);
    if (opts.serial && convKey !== undefined) {
      if (busy.has(convKey)) continue;
      const group = startable.filter((r) => r !== rec && !taken.has(r.id) && conversationKeyOf(r) === convKey);
      if (group.length > 0) {
        const all = [rec, ...group];
        rec.goal = composeBatchRecoveryGoal(all, opts.coolingSessionWorkers !== undefined && opts.coolingSessionWorkers.size > 0 ? { coolingSessionWorkers: opts.coolingSessionWorkers } : undefined);
        rec.voiceTaskIds = [...new Set(all.flatMap((r) => r.voiceTaskIds ?? []))];
        if (rec.pwa !== undefined) {
          delete rec.pwa.decision;
          // The lean payload describes ONE turn; the batch goal now holds all
          // of them, so a claim-time wake must not resume with the stale lean.
          delete rec.pwa.leanGoal;
        }
        for (const r of group) {
          r.status = 'cancelled';
          r.lastError = `folded into ${rec.id}`;
          r.updatedAt = nowIso;
          taken.add(r.id);
          folded.push({ id: r.id, into: rec.id });
        }
      }
      busy.add(convKey);
    }
    rec.status = 'running';
    rec.updatedAt = nowIso;
    if (rec.lane !== 'chat') running++;
    taken.add(rec.id);
    claimed.push(rec);
  }
  return { claimed, folded };
}

/** Wake-arm batch recovery composition (operator design ruling 2026-10-17,
 *  AI-480): ONE conversation turn whose worker handles the queued tasks.
 *  The header stays the ONE batch header (steer-compose's batchHeader); the
 *  body becomes the task list — one `[Queued task k — <task id>]` block per
 *  queued turn in n order — and every block whose record carries a captured
 *  CLI session gains a resume pointer (the worker resumes that run as a child
 *  session instead of redoing the half-done work; resume-all's capture at
 *  spawn is what makes the pointer exist). The closing contract tells the
 *  worker the three ruling behaviors the dispatch machinery already supports:
 *  per-task progress events, per-task completion (`task_complete.py --task`),
 *  and parallel-subagent-vs-sequential by independence — the worker decides
 *  by reading the tasks. Pure; exported for the claim pins.
 *
 *  WP2c F2 (2026-12-07): `coolingSessionWorkers` — session workers with an
 *  ACTIVE bench (resolved fail-open by the async caller; this function stays
 *  pure and sync). A record whose captured session's worker is in the set
 *  contributes NO resume pointer: resuming would re-drive a benched CLI, and
 *  the fresh dispatch (which honors benches) must own the pick. The record's
 *  task block itself survives — the work is still queued, only the child-run
 *  pointer is withheld. Absent/empty ⇒ byte-identical to the pre-WP2c goal
 *  (pinned by lane-batch-recovery-cooling.test.ts BR-C2 beside S19). */
export function composeBatchRecoveryGoal(all: readonly ThreadRecord[], opts?: { coolingSessionWorkers?: ReadonlySet<string> }): string {
  const cooling = opts?.coolingSessionWorkers;
  const blocks = all.map((r, i) => {
    const pointer = r.session !== undefined && cooling?.has(r.session.worker) !== true
      ? `\n(Recovery: this task's earlier run was captured mid-work as CLI session ${r.session.session_id} (${r.session.worker}) — if its work was already underway, resume that run as a child session (${r.session.worker} --resume ${r.session.session_id} "...") instead of starting over.)`
      : '';
    const ids = (r.voiceTaskIds ?? []).join(', ');
    return `[Queued task ${i + 1}${ids !== '' ? ` — ${ids}` : ''}]\n${r.goal.trim()}${pointer}`;
  });
  const allIds = [...new Set(all.flatMap((r) => r.voiceTaskIds ?? []))];
  // One-turn contract (annotation-comments D7): with >=2 distinct ids the
  // closing is the shared contract (one answer, one completion the ledger
  // propagates to the other members); otherwise the single-task closing. The
  // parallel-subagent sentence stays verbatim, before the contract.
  const closing = allIds.length >= 2
    ? `Run independent tasks as parallel subagents; run tasks that share state in order.\n\n${oneTurnContract(allIds)}`
    : 'Handle the queued task above and close it with `task_complete.py --task <id> --summary <its answer> --short <its verdict>` when its answer is final.';
  return `${batchHeader(all.length)}\n\n${blocks.join('\n\n')}\n\n${closing}`;
}

/**
 * FIFO spawn-queue claim (AI-203 increment 4; phase D: `opts.serial` for pwa
 * conversations). Under the per-key lock: lazy stale demotion, the AI-232
 * unsatisfiable cascade, then selectThreadClaims. The ONLY queued→running
 * transition in the system — every start path goes through here.
 */
export async function claimThreadStarts(key: string, opts: { serial?: boolean; conversationKeyFor?: (rec: ThreadRecord) => string | undefined } = {}): Promise<ThreadRecord[]> {
  return withKeyLock(key, async () => {
    const map = await load(key);
    if (demoteStale(map)) await persist(key, map);
    const cascaded = cascadeUnsatisfiable(map);
    if (cascaded.length > 0) {
      const parsed = /^(-?\d+)_(\d+)$/.exec(key);
      for (const { rec, dep } of cascaded) {
        if (!parsed || !storeConfig.emitTopicEvents) continue;
        try {
          await appendTopicEvent(Number(parsed[1]), Number(parsed[2]), {
            kind: 'thread_cancelled',
            ref: rec.id,
            detail: `dependency ${dep.id} ${dep.status}`,
          });
        } catch (err) {
          logger.warn('topic-threads', `thread_cancelled event failed: ${(err as Error).message}`, {
            key,
            id: rec.id,
          });
        }
      }
      await persist(key, map);
    }
    // WP2c F2 (2026-12-07): resolve the captured-session workers' bench state
    // ONCE per claim, before composition. Lazy dynamic import — thread-store
    // gains NO module-cycle edge (rate-limits never imports this file).
    // Fail-open twice over: a failed import or a thrown per-worker check
    // reads as not-cooling (byte-identical composition); a store fault INSIDE
    // the seam reads as cooling, the seam's own fail-closed-per-worker
    // posture — the same posture the fresh dispatch applies.
    let coolingSessionWorkers: ReadonlySet<string> | undefined;
    const sessionWorkers = new Set<string>();
    for (const r of map.values()) {
      if (r.session !== undefined) sessionWorkers.add(r.session.worker);
    }
    if (sessionWorkers.size > 0) {
      const cooled = new Set<string>();
      try {
        const { isWorkerCoolingDown } = await import('../../rate-limits.js');
        for (const w of sessionWorkers) {
          try {
            if (await isWorkerCoolingDown(w)) cooled.add(w);
          } catch {
            /* this worker reads not-cooling — byte-identical */
          }
        }
      } catch {
        /* rate-limits unavailable — every session reads not-cooling */
      }
      if (cooled.size > 0) {
        coolingSessionWorkers = cooled;
        logger.info('topic-threads', 'batch recovery: benched session worker(s) contribute no resume pointer (WP2c F2)', {
          key,
          workers: [...cooled],
        });
      }
    }
    const sel = selectThreadClaims(map, {
      maxRunning: storeConfig.maxRunning,
      serial: opts.serial === true,
      nowMs: Date.now(),
      ...(opts.conversationKeyFor !== undefined ? { conversationKeyFor: opts.conversationKeyFor } : {}),
      ...(coolingSessionWorkers !== undefined ? { coolingSessionWorkers } : {}),
    });
    if (sel.claimed.length > 0 || sel.folded.length > 0) await persist(key, map);
    return sel.claimed;
  });
}

/**
 * Mark every running or queued thread `cancelled`; returns how many flipped.
 * Queued records cancel too — they never started, so no topic event is
 * emitted for them.
 */
export async function cancelRunningThreads(key: string): Promise<number> {
  return withKeyLock(key, async () => {
    const map = await load(key);
    let count = 0;
    const now = new Date().toISOString();
    // Parsed ONCE: some test store dirs use keys the topic-events path cannot
    // address — a non-matching key skips emission silently (the flip and the
    // count are unaffected).
    const parsed = /^(-?\d+)_(\d+)$/.exec(key);
    for (const rec of map.values()) {
      if (rec.status !== 'running' && rec.status !== 'queued') continue;
      const wasRunning = rec.status === 'running';
      rec.status = 'cancelled';
      rec.updatedAt = now;
      count++;
      if (!parsed || !wasRunning || !storeConfig.emitTopicEvents) continue;
      try {
        await appendTopicEvent(Number(parsed[1]), Number(parsed[2]), {
          kind: 'thread_cancelled',
          ref: rec.id,
          detail: rec.title,
        });
      } catch (err) {
        logger.warn('topic-threads', `thread_cancelled event failed: ${(err as Error).message}`, {
          key,
          id: rec.id,
        });
      }
    }
    if (count > 0) await persist(key, map);
    return count;
  });
}

/**
 * Mark ONE thread `cancelled` — the per-task cancel path. Unlike
 * cancelRunningThreads (which flips every running/queued record in the topic
 * and is the blast radius a per-task button must not have), this touches only
 * the named record, and only when it is running or queued. Returns true when
 * it flipped. Emits thread_cancelled only for a record that was running.
 */
export async function cancelOneThread(key: string, id: string): Promise<boolean> {
  return withKeyLock(key, async () => {
    const map = await load(key);
    const rec = map.get(id);
    if (!rec) return false;
    if (rec.status !== 'running' && rec.status !== 'queued') return false;
    const wasRunning = rec.status === 'running';
    rec.status = 'cancelled';
    rec.updatedAt = new Date().toISOString();
    // AI-232: a /stop on a dependency must cascade its dependents right away —
    // otherwise they park until the 60s reconcile backstop, which is correct
    // but defeats the point of event-driven resumption.
    const cascaded = cascadeUnsatisfiable(map);
    await persist(key, map);
    const parsed = /^(-?\d+)_(\d+)$/.exec(key);
    if (parsed && wasRunning && storeConfig.emitTopicEvents) {
      try {
        await appendTopicEvent(Number(parsed[1]), Number(parsed[2]), {
          kind: 'thread_cancelled',
          ref: rec.id,
          detail: rec.title,
        });
      } catch (err) {
        logger.warn('topic-threads', `thread_cancelled event failed: ${(err as Error).message}`, {
          key,
          id: rec.id,
        });
      }
    }
    for (const { rec: depRec, dep } of cascaded) {
      if (!parsed || !storeConfig.emitTopicEvents) continue;
      try {
        await appendTopicEvent(Number(parsed[1]), Number(parsed[2]), {
          kind: 'thread_cancelled',
          ref: depRec.id,
          detail: `dependency ${dep.id} ${dep.status}`,
        });
      } catch (err) {
        logger.warn('topic-threads', `thread_cancelled event failed: ${(err as Error).message}`, {
          key,
          id: depRec.id,
        });
      }
    }
    return true;
  });
}

/** How many threads are currently `running` for the topic. */
export async function activeThreadCount(key: string): Promise<number> {
  const map = await load(key);
  let count = 0;
  for (const rec of map.values()) if (rec.status === 'running') count++;
  return count;
}

export interface ThreadCounts {
  running: number;
  queued: number;
  done: number;
  failed: number;
  cancelled: number;
}

/**
 * Tally one topic's thread records by status. Reads through listThreads, so
 * the lazy stale-demotion side effect runs first — a count is also a keep-alive
 * for the demotion clock. Fail-to-empty (unknown key, unreadable file) via the
 * same path listThreads uses; never throws.
 */
export async function countThreads(key: string): Promise<ThreadCounts> {
  const threads = await listThreads(key);
  const counts: ThreadCounts = { running: 0, queued: 0, done: 0, failed: 0, cancelled: 0 };
  for (const t of threads) counts[t.status]++;
  return counts;
}

/**
 * Every topic key with a store file (`.json` stripped), for the poll-tick
 * reconcile drain. Absent dir ⇒ []. Never throws.
 */
export async function listStoreKeys(): Promise<string[]> {
  try {
    const files = await readdir(storeDir());
    return files.filter((f) => f.endsWith('.json')).map((f) => f.slice(0, -5));
  } catch (err) {
    if ((err as NodeJS.ErrnoException)?.code !== 'ENOENT') {
      logger.warn('topic-threads', `listStoreKeys failed: ${(err as Error).message}`);
    }
    return [];
  }
}

/**
 * Cooldown-expiry wake (2026-09-13): rewind every wall-parked record's
 * `parkedUntil` to now so the same tick's reconcile drain re-claims it
 * immediately. A record is wall-parked when it is `queued` with
 * `unavailableParks > 0` and a future stamp — exactly what the wall-park write
 * produces; past/absent stamps are already claimable and are left untouched.
 * One store pass per key under that key's lock; returns the count rewound.
 */
export async function wakeWallParked(): Promise<number> {
  const keys = await listStoreKeys();
  let woken = 0;
  for (const key of keys) {
    woken += await withKeyLock(key, async () => {
      const map = await load(key);
      const now = Date.now();
      let changed = 0;
      for (const rec of map.values()) {
        if (rec.status !== 'queued') continue;
        if ((rec.unavailableParks ?? 0) <= 0) continue;
        const until = Date.parse(rec.parkedUntil ?? '');
        if (!Number.isFinite(until) || until <= now) continue;
        rec.parkedUntil = new Date(now).toISOString();
        rec.updatedAt = new Date().toISOString();
        changed++;
      }
      if (changed > 0) await persist(key, map);
      return changed;
    });
  }
  return woken;
}

/** Phase D (pwa restart adoption, spec D-D3): flip every `running` record to
 *  `cancelled` with `lastError` `restart-dropped: <reason>`. A pwa worker dies
 *  with the server (no harvest window) and the placement fallback re-delivers
 *  the task; queued records are untouched. Returns the dropped records. Never
 *  runs the lazy stale pass. */
export async function dropRunningThreads(key: string, reason: string): Promise<ThreadRecord[]> {
  return withKeyLock(key, async () => {
    const map = await load(key);
    const dropped: ThreadRecord[] = [];
    const now = new Date().toISOString();
    for (const rec of map.values()) {
      if (rec.status !== 'running') continue;
      rec.status = 'cancelled';
      rec.lastError = `restart-dropped: ${reason}`.slice(0, 300);
      rec.updatedAt = now;
      dropped.push(rec);
    }
    if (dropped.length > 0) await persist(key, map);
    return dropped;
  });
}

/** Flip the named records to `cancelled` with `lastError`, only while they are
 *  still `queued` (a record a claim already started is left alone). */
export async function cancelQueuedRecords(key: string, ids: readonly string[], lastError: string): Promise<number> {
  return withKeyLock(key, async () => {
    const map = await load(key);
    let flipped = 0;
    const now = new Date().toISOString();
    for (const id of ids) {
      const rec = map.get(id);
      if (!rec || rec.status !== 'queued') continue;
      rec.status = 'cancelled';
      rec.lastError = lastError.slice(0, 300);
      rec.updatedAt = now;
      flipped++;
    }
    if (flipped > 0) await persist(key, map);
    return flipped;
  });
}

/** Test hook: drop the per-key mutex queues so a test starts with no inherited serialization. */
export function _clearThreadsForTest(): void {
  for (const key of lockedKeys) _resetBoundedQueueForTest(`${LOCK_QUEUE_PREFIX}${key}`);
  lockedKeys.clear();
}

/** Test hook: point the store at a temp dir (files land directly in it), independent of PA_HOME. */
export function _setStoreDirForTest(dir: string | undefined): void {
  storeDirOverride = dir;
}
