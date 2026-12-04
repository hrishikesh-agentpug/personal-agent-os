/**
 * Deterministic voice-inbox placement fallback (AI-214 follow-up F-A,
 * 2026-09-09 live incident).
 *
 * The promise of the voice-inbox app is that a recorded message gets PLACED
 * (transcribed and routed to a topic) — never silently stuck. On
 * 2026-09-09 that promise broke three separate times in one day: the
 * inbox-topic worker was quota-exhausted, cooling, or answered in chat
 * instead of running the routing script, and six voice notes sat untouched
 * until a human ran `transcribe_voice.py` / `task_transcribe.py` /
 * `route_task.py` by hand. This job automates exactly that hand
 * resolution — no LLM, no chat, deterministic scripts only — so placement
 * never depends on an LLM worker being healthy.
 *
 * Three independent actions, one per stuck shape:
 *  1. `transcribing` stuck  -> run transcribe_voice.py, then
 *     task_transcribe.py --transcript or --fail. AI-239: a failed envelope is
 *     classified by error_code — audio-side codes (missing-file, oversize)
 *     stay terminal immediately, while infra codes (no-engine, cloud-auth,
 *     ffmpeg-missing, other) record a NON-TERMINAL task.failed marker
 *     (payload.code 'infra', no state change, via the ledger's own
 *     appendEvent) and leave the task in `transcribing` for the next tick's
 *     retry. The bound: PA_VOICE_INBOX_FALLBACK_TRANSCRIBE_INFRA_ATTEMPTS
 *     markers (default 8), or a task with >=1 recorded marker outliving
 *     PA_VOICE_INBOX_FALLBACK_TRANSCRIBE_INFRA_WINDOW_MS (default 3 h,
 *     by created_at) — a task that merely SAT past the window with no
 *     recorded failure still gets its first real attempt; when the marker
 *     channel itself is broken (voice-inbox package not built) an over-age
 *     task terminates instead of retrying forever -> terminal
 *     --fail --code infra + an operator page. Audio-unusable shapes
 *     (sub-floor/empty/near-silence, code too_short) stay terminal as before.
 *     The transcription body now lives in the shared action
 *     (pa/src/lib/voice-inbox-transcribe.ts), built 2026-09-16 for a second,
 *     faster caller (the telegram bot's poll-tick drain) that is not wired
 *     up yet — until it lands and is verified live, this job remains the
 *     only caller of that action.
 *  2. `received` stuck (transcribed, never routed) -> the shared placement
 *     action (the routing brain when a model_router block exists, else the
 *     deterministic floor: continuation topic, keyword pin, default place).
 *  3. `routed` stuck (routed but no worker ever picked it up) -> replay the
 *     SAME mechanism the operator reroute endpoint uses (transitionTask +
 *     appendRouteEntry, both loaded from the voice-inbox package itself —
 *     never hand-built) to the same topic, so the injected line resends.
 *     Skipped when a sibling task of the same conversation is LIVE —
 *     carries a worker_resource AND is in state `running` or
 *     `awaiting_input`: workers claim one task row but work the whole
 *     conversation, so re-injecting a routed sibling of a live conversation
 *     double-delivers into a topic the conversation's worker is already
 *     handling (2026-09-11 triple-reroute incident, conversation
 *     vi-1415efecbf6b). A sibling blocks re-injection ONLY while it is in
 *     that live dispatch state — a terminal sibling (done/failed/cancelled/
 *     transcribe_failed) keeps its worker_resource as history and must
 *     never block, or every conversation that ever finished a task would be
 *     blocked forever (same-day incident, conversation vi-ce98d47bdfc7:
 *     routed 2+ hours with two DONE siblings, silently starved before this
 *     state restriction was added). A running sibling whose worker has
 *     since died is recovered by this job's own dead-dispatch action below
 *     — once that recovery moves its state, the routed sibling here
 *     unblocks on the next pass.
 *
 * Every action is read-driven off the ledger the app itself owns
 * (~/.pa/voice-inbox/ledger.sqlite) and mutates it ONLY through the same
 * surfaces a real worker or the app server would use: the worker scripts as
 * subprocesses, or voice-inbox's own compiled ledger/bridge-writer/
 * conversation-briefing functions (dynamically imported — voice-inbox ships
 * no `.d.ts`, and pa's strict tsconfig has no override for that package, so
 * a literal static import would fail to compile; a computed specifier is
 * untyped by design and skips module resolution at compile time — see
 * loadVoiceInboxModules). This job NEVER hand-builds a ledger write or a
 * route-queue line itself. The stale-routed and dead-dispatch replays
 * (action 3 and its running-task extension below) also thread a bounded
 * conversation briefing into the replayed injection text — same contract as
 * `projects/voice-inbox/CONTRACTS.md` § "Conversation briefing
 * (2026-09-10)" — so a follow-up re-injected by this job still carries the
 * conversation's prior turns, never an empty briefing.
 *
 * Every action is logged with a freshly minted ref-id
 * (`voice-inbox-fallback` module) naming which task/action/reason fired;
 * the worker-script `--reason` arguments (already required by the scripts'
 * own CLIs) are where "this was the deterministic fallback" surfaces inside
 * the ledger's own event payloads and the operator-visible injected text.
 * The actions themselves still write NO task.progress event: through
 * transitionTask it is only a legal event kind from state `routed` (where it
 * transitions the task to `running`) or `running` itself, and forcing one
 * would either violate the state gate or falsely claim a worker picked the
 * task up. The ONE exception is the 2026-11-05 collapse marker (WP-E): when
 * an arm defers because NO worker is dispatchable, it writes a plain-language
 * task.progress via the ledger's own appendEvent — a NON-TRANSITIONAL event
 * that changes no state and claims no pickup ("Every helper is out of quota
 * right now — your request keeps its place…"), once per collapse episode per
 * task, so a multi-hour outage is visible on the task the operator is
 * watching instead of a frozen conversation (incident vi-b5c19b8d086e).
 *
 * Orphaned-running class + sweep verdicts (2026-10-17 P1, vi-1932eb9b4919):
 * a `running` row whose worker_dispatch_id is NULL/empty was invisible to
 * every action above (the C4 clause keeps dispatch-less rows out of the
 * dead-dispatch arm because they may be the auth broker's standing tasks),
 * so when the lane engine closed the turn without the worker ever stamping
 * the ledger row, the row sat `running` forever — no log line, no detail,
 * no re-dispatch. The dead-dispatch pass now also examines this class
 * (selectRunningWithoutDispatch, same fresh-window pre-filter) and decides
 * it from the destination lane's OWN thread record: live record → quiet,
 * not dead; no record covering the task → death cannot be verified (the
 * standing auth tasks stay excluded); a covering record that is not live
 * (terminal, or a stale crashed-leftover running record) proves nothing is
 * driving the row → re-dispatch through the same converge arm. The
 * captured session on a closed record is deliberately not carried —
 * decideLaneContinuation resumes only a NOT-DONE incumbent; a closed
 * record spawns fresh (resume-all doctrine), the correct recovery here.
 * Every dead-dispatch candidate (both classes, running and awaiting) also
 * emits exactly ONE `running-verdict`/`awaiting-verdict` line per pass
 * naming the branch taken (redispatched | young-grace | cannot-verify-death
 * | other), and the job's result carries per-state
 * examined/skipped/redispatched counts in its detail — persisted as the
 * maintenance state's lastDetail — so a zero-touch sweep that examined
 * rows is distinguishable from one that saw nothing.
 */

import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { randomBytes } from 'node:crypto';
import Database from 'better-sqlite3';
import { parse as parseYaml } from 'yaml';
import { paHome } from '../../../paths.js';
import { configPath } from '../../../paths.js';
import { loadSecrets } from '../../../secrets.js';
import { repoRootFromModule } from '../../git-root.js';
import { notifyUser } from '../../notify.js';
import { log } from '../../log.js';
import {
  machineBootTimeMs,
  ONE_SHOT_GUARD,
  REBOOT_DONE_MARKER,
  rebootAppliesSince,
  rebootNote,
} from '../../reboot-note.js';
// WP-N (2026-11-06): readLiveAsyncWork is the async-work registry reader —
// the authoritative liveness source for lane/resumed runs (skip branch below).
import { readLiveDispatches, readLiveAsyncWork, type AsyncWorkRow } from '../../observations.js';
import {
  readTopicLaneHealth, activeLaneStall, DEFAULT_LANE_STALL_HOLD_MS,
  type TopicLaneHealth, type TopicLaneStall,
} from '../../topic-lane-health.js';
// WP-C (telegram-rehome wave, 2026-11-16): the dead-target guard's registry
// reader — parseTopicRegistryJson's typed entries + the W1 channel classifier.
import { readTopicRegistry, resolveConversationChannel, topicOwnershipAllows, type TopicRegistryEntry } from '../../topic-registry.js';
import {
  voiceInboxLedgerPath,
  voiceInboxTaskSteerMode,
  voiceInboxTenantRole,
  operatorFacingRequest,
  VOICE_INBOX_TERMINAL_STATES,
  voiceInboxRunningWithDispatch,
  voiceInboxAwaitingWithDispatch,
  type RunningDispatchRow,
  type AwaitingDispatchRow,
  type VoiceInboxTenantRole,
} from '../../voice-inbox-ledger.js';
import { VOICE_ROUTE_RETRY_REASON, voiceInboxRouteRetryPendingIds } from '../../voice-inbox-route-retry.js';
import { queueLinesForTask, STEER_REBUILD_MODES, ROUTE_QUEUE_PWA_FILENAME } from '../../route-queue-drain.js';
import { extractVoiceInboxTaskIds } from '../../voice-inbox-entries.js';
import {
  readVoiceInboxRoutingFileConfig,
  resolveVoiceInboxDefaultTopic,
  type DefaultTopicSource,
} from '../../voice-inbox-routing-config.js';
import { routeVoiceInboxTaskTyped, type TypedRouteContext, type TypedRouteOutcome } from '../../voice-inbox-typed-route-action.js';
import {
  listWorkerPids,
  removeWorkerPid,
  type WorkerPidEntry,
} from '../../../worker-pids.js';
import {
  areProcessesAlive,
  findProcessesByCommandLine,
  killProcessTree,
  getProcessSnapshot,
  type ProcessRecord,
} from '../../../process-tree.js';
import {
  laneResourceFor,
  classifyLaneRun,
  findLiveWorkerPid,
  type LaneRunVerdict,
  resolveWorkerStartDeadlineMs,
} from '../../../lib/lane-engine/lane-liveness.js';
// WP-2 (member-tenant leak fence, 2026-11-18): the lane store-key derivation
// helper + the chat-0-anchored store-key guard. Ledger `routed_to` parsing
// stays on the raw routing-key grammar (spec §3.1 no-change list) — only the
// thread-store reads derive the store key.
import {
  laneStoreKeyFor,
  PWA_INBOX_LANE_STORE_KEY_RE,
} from '../../lane-engine/lane-key.js';
import type { ThreadRecord } from '../../../lib/lane-engine/thread-store.js';
import type { MaintenanceJob, MaintenanceJobContext, MaintenanceJobResult } from '../types.js';
import type { ChannelsConfig } from '../../../types.js';
import { flushDeliveryDlq, type FlushDeliveryDlqOpts, type FlushDeliveryDlqResult } from '../../delivery-dlq.js';
import {
  DEFAULT_TRANSCRIBE_INFRA_MAX_ATTEMPTS,
  DEFAULT_TRANSCRIBE_INFRA_WINDOW_MS,
  DEFAULT_TRANSCRIBE_TIMEOUT_MS,
  envMs,
  envCount,
  openReadonly,
  openLedgerForWrite,
  ageMinutes,
  findAudioFile,
  fileSize,
  defaultRunScript,
  defaultTranscribe,
  defaultLoadVoiceInboxModules,
  acquireTranscribeClaim,
  transcribeVoiceInboxTask,
  type RunScriptFn,
  type TranscribeFn,
  type TranscribeClaim,
  type VoiceInboxModules,
  type VoiceInboxBriefingModule,
  type VoiceInboxBridgeWriterModule,
  type VoiceInboxLedgerModule,
  type DeviceMetaInput,
} from '../../voice-inbox-transcribe.js';
export {
  DEFAULT_MIN_AUDIO_BYTES,
  DEFAULT_TRANSCRIBE_INFRA_MAX_ATTEMPTS,
  DEFAULT_TRANSCRIBE_INFRA_WINDOW_MS,
  countInfraFailureMarkers,
  defaultLoadVoiceInboxModules,
} from '../../voice-inbox-transcribe.js';
export type {
  ExecResult,
  RunScriptFn,
  TranscribeEnvelope,
  TranscribeFn,
  DeviceMetaInput,
  VoiceInboxLedgerModule,
  VoiceInboxBridgeWriterModule,
  VoiceInboxBriefingModule,
  VoiceInboxModules,
} from '../../voice-inbox-transcribe.js';

const MODULE = 'voice-inbox-fallback';
const MINUTE = 60_000;

/** Dropped to 2 min (WP-F, 2026-09-16): WP-3a and WP-4 are both live and
 *  verified, so the bot's poll-tick drain now finishes a healthy
 *  transcription well inside 2 min and the routing worker itself no longer
 *  transcribes first. Two minutes is more than one idle poll tick (30 s
 *  long poll) plus a healthy cloud transcription (tens of seconds at
 *  most), so in a healthy system the drain finishes first — lowering it
 *  further would not add resilience, only tighten this job's own retry
 *  cadence, since the claim (not this timer) is what prevents a double
 *  attempt. */
export const DEFAULT_TRANSCRIBING_STALE_MS = 2 * MINUTE;
/** The received arm's own threshold (split from the transcribing arm
 *  2026-09-16): deterministic routing must not race the LLM routing worker
 *  any earlier than it did before the split. */
export const DEFAULT_RECEIVED_STALE_MS = 6 * MINUTE;
export const DEFAULT_ROUTED_STALE_MS = 2 * MINUTE;
export const DEFAULT_RUNNING_DEAD_DISPATCH_STALE_MS = 20 * MINUTE;
/** The awaiting_input dead-dispatch arm's own staleness pre-filter (2026-09-22,
 *  lost-followup incident): an awaiting task legitimately waits on the operator,
 *  so 20 min is only a pre-filter — liveness (the same OS-truth machinery the
 *  running arm uses) is the real discriminator. */
export const DEFAULT_AWAITING_DEAD_DISPATCH_STALE_MS = 20 * MINUTE;
/** WP-C (2026-09-25 dead-run restart wave): the fresh window a dispatch is
 *  replayed at when its death is OS-VERIFIABLE — the worker-pids registry
 *  still carries the dispatch id AND the OS snapshot confirms nothing alive
 *  backs it. The 20-min windows above now protect only live-but-quiet
 *  (kill-before-replay) or unverifiable runs; a run with registry evidence the
 *  OS confirms dead has nothing driving it and never waits for the backstop
 *  (operator directive 2026-09-25). */
export const DEFAULT_DEAD_DISPATCH_FRESH_MS = 3 * MINUTE;
/** Mirror of telegram-bot topic-threads' TOPIC_THREAD_STALE_MS (30 min, the
 *  lazy-demotion window): a 'running' record no fresher than this is treated
 *  as a crashed-bot leftover, not a live thread. */
export const DEFAULT_THREAD_LIVE_STALE_MS = 30 * MINUTE;
/** T1 (open-bugs WP1fix, 2026-10-10): how fresh the destination lane's
 *  ACTIVITY signal must be for a covering queued record to block the
 *  stale-routed replay. Deliberately SHORT and independent of the
 *  routed-stale window: the bot leg reads the topic blackboard lock, whose
 *  holder renews its heartbeat on a ~60 s cadence, so 5 min is ~5 missed
 *  renewals — a crashed holder goes inert well inside it. */
export const DEFAULT_LANE_ACTIVE_MS = 5 * MINUTE;
/** T1: outer age bound on a covering queued record — the mirror of the bot's
 *  own pending-dispatches store TTL (PENDING_DISPATCH_MAX_AGE_MS, 24 h): the
 *  bot's own load() drops records older than this, so an older record in the
 *  file is dead to its writer and must never block a replay. The
 *  crashed-leftover bound is OWNED by the store TTL + the bot's boot reaper,
 *  never by the routed-stale window (the verifier's F1: the first cut reused
 *  the routed-stale window here and was structurally inert — the covering
 *  record anchors within seconds of the task's updated_at, so at every lap
 *  the arm may act, the record was already outside that window). */
export const DEFAULT_PENDING_DISPATCH_MAX_AGE_MS = 24 * 60 * 60 * 1000;
/** T3 (open-bugs WP1fix): how long a PENDING ask counts as a live operator
 *  card for the awaiting arm's ask-freshness gate. The input_requests schema
 *  has NO expiry field (status/created_at/answered_at only — verified against
 *  LEDGER_SCHEMA_SQL), so the ask's OWN TTL is its age. Default 7 days: a
 *  card unanswered for a week is dead in practice, and past it the arm
 *  resumes the normal converge path (expire-and-requeue → lap-cap park →
 *  page) instead of skipping silently forever (the verifier's F2
 *  unanswerable-card corner). 0 disables the bound — the arm then never
 *  expires a pending ask (the pure never-expire behavior). Deliberately NOT
 *  read via envMs(): envMs maps 0 to the default, the inverse of the
 *  0-disables semantics this knob needs. */
export const DEFAULT_OPEN_ASK_TTL_MS = 7 * 24 * 60 * 60 * 1000;
/** 10× the 30-s executor heartbeat cadence (the worker-pids entry file's
 *  mtime), margin for WMI-stall tick skipping; an executor wedge longer than
 *  this falls back to kill-before-replay. */
export const DEFAULT_SUPERVISION_STALE_MS = 5 * MINUTE;
/** Bounded-noise stuck-placement alert (2026-09-12 dispatch-reliability
 *  incident, thread t-58): when a task already carries this many prior
 *  task.rerouted events, the replay pages the operator before re-injecting
 *  again — unbounded silent retries were the diagnosed gap (task
 *  vi-7ab45f7bd3b7: four re-injections over 95 minutes, no pickup, no alert).
 *  0 disables the alert entirely; retries continue either way — the alert
 *  NEVER gates the replay (a voice note's content is irreplaceable and the
 *  incident itself proved recovery happens once a worker returns). */
/** The failure reason a never-routed task gets when no deterministic target
 *  exists (no inbox_topic, no keyword match, no override). Plain language —
 *  it renders on the operator's card (answer register). ≤300 chars
 *  (TaskFailedPayload). */
export const NEVER_ROUTED_FAILED_REASON =
  'This request stopped before it was passed on to anyone, so nothing was done. Send it again to retry.';

export const DEFAULT_REROUTE_ALERT_AFTER = 3;
/** Consecutive system-replay cap for the stale-routed arm (2026-09-24
 *  7-lap re-injection incident: an unclaimed routed task was re-injected 7+
 *  times in 25 min — every replay stamps task.rerouted, stays routed, and is
 *  re-selected stale 20 min later, so the loop is unbounded while nothing
 *  picks the task up). After this many task.rerouted events in a row with no
 *  other-kind event in between, the arm writes one parked task.rerouted and
 *  STOPS re-injecting; any newer non-parked event lifts the park, and if the
 *  task is still at cap it re-parks WITHOUT re-injecting (the manual reroute
 *  that lifted the park already WAS the one injection). 0 disables —
 *  re-injection then stays unbounded like before. */
export const DEFAULT_REROUTE_MAX_LAPS = 5;
/** WP-E (2026-11-05 silent-park-page briefs, incident 1 — vi-b5c19b8d086e sat
 *  `routed` 09:49Z–15:28Z through a total fleet collapse with no park and no
 *  page): while the fleet has NO dispatchable worker, the replay is deferred
 *  every tick and a deferral never stamps task.rerouted — so the calendar cap
 *  above can never be reached and the park+page never fires. During a
 *  collapse the PARK+PAGE cap therefore tightens to this many CONSECUTIVE
 *  collapse deferrals of one task (each job tick ≈ one lap; the default parks
 *  after two ticks through a collapse instead of never). `fleetDispatchable`
 *  returning true ends the episode and reverts to the standard cap.
 *  PA_VOICE_INBOX_FALLBACK_COLLAPSE_LAP_CAP overrides; 0 = the collapse cap
 *  is off (parking is governed by the standard cap alone). Read via
 *  envCount, so 0 is a real value, not the default. */
export const DEFAULT_COLLAPSE_LAP_CAP = 2;
/** The operator-facing text of the once-per-episode collapse progress marker
 *  (WP-E incident 1). Plain register per brief 01 (2026-11-03): no machinery
 *  words; "out of quota" and "keeps its place" are sanctioned by the brief.
 *  Written via ledger appendEvent (a non-transitional event — the task's
 *  state never changes), payload {step} per the telemetry contract. */
export const COLLAPSE_PROGRESS_STEP =
  'Every helper is out of quota right now — your request keeps its place and runs the moment one frees up.';
const JOB_EVERY_MS = 5 * MINUTE;

// --- collapse episode state (WP-E, 2026-11-05) --------------------------------
//
// One collapse EPISODE = the span of job ticks during which the fleet gate
// answers false without an intervening true. Module-level state is the right
// home for the episode token: the production runner is the catchup loop, which
// imports modules once and calls this job per tick in ONE process, so the
// token is stable across ticks and a fleet-recovery tick clears it. A runner
// restart mid-collapse mints a new token — the cost is ONE extra progress
// line per task, never a lost park (the park rides the ledger, not this
// state). Each task gets ONE progress marker per episode, keyed by task id in
// the deferral map; the map also IS the consecutive-collapse-deferral counter
// the collapse lap cap parks on.

interface CollapseEpisode {
  token: string;
  /** task_id -> consecutive collapse deferrals in this episode. */
  deferrals: Map<string, number>;
}

let collapseEpisode: CollapseEpisode | undefined;

/** Test seam: clears the episode so a fresh test starts a fresh one. In
 *  production the reset happens when the fleet gate answers true (see the
 *  memoized fleetDispatchableFn wrapper in runVoiceInboxFallback). */
export function resetCollapseEpisodeForTest(): void {
  collapseEpisode = undefined;
}

function ensureCollapseEpisode(): CollapseEpisode {
  if (!collapseEpisode) {
    collapseEpisode = {
      token: `c-${Date.now().toString(36)}-${randomBytes(3).toString('hex')}`,
      deferrals: new Map(),
    };
  }
  return collapseEpisode;
}

/** Records one collapse deferral for the task on the ALREADY-OPEN ledger
 *  write connection, and on the FIRST deferral of the episode for this task
 *  writes the once-per-episode plain-language progress marker (WP-E contract
 *  1). The marker is a NON-TRANSITIONAL task.progress event via the ledger's
 *  own appendEvent — the task's state never changes, so this is not the
 *  "falsely claim a worker picked the task up" shape the header warns about:
 *  the text says explicitly that nothing is running it. Throws on ledger
 *  errors — the caller owns the failure isolation (a marker failure must
 *  never change the deferral itself). Returns the consecutive-deferral count
 *  INCLUDING this one, the collapse lap cap's park input. */
function noteCollapseDeferral(
  db: Database.Database,
  ledgerModule: VoiceInboxLedgerModule,
  task: { task_id: string; tenant_id: string }
): number {
  const episode = ensureCollapseEpisode();
  const count = (episode.deferrals.get(task.task_id) ?? 0) + 1;
  episode.deferrals.set(task.task_id, count);
  if (count === 1) {
    ledgerModule.appendEvent(db, task.tenant_id, task.task_id, 'task.progress', {
      payload: { step: COLLAPSE_PROGRESS_STEP },
    });
    logAction(task.task_id, 'collapse-progress', { episode: episode.token });
  }
  return count;
}

/** The ONE park+page transition, shared by the standard lap cap and the WP-E
 *  collapse lap cap (2026-09-24 lap-cap wave shape, extracted unchanged
 *  2026-11-05): ONE parked task.rerouted (payload {parked: true, laps}) plus
 *  ONE error page (dedup key per task id — the reroute-parked family stays
 *  per-id by design), then the arm stops acting while that event stays the
 *  task's newest. `collapse` only rewords the page body: a collapse park's
 *  deferrals are silent gates, never re-sends, so "re-sent N times" would
 *  be false — the collapse body names the real cause instead. The notify is
 *  the caller's failure-isolation concern here too: a notify fault logs
 *  park-alert-failed and the park still stands. */
async function parkAndPageReroute(
  db: Database.Database,
  ledgerModule: VoiceInboxLedgerModule,
  notifyFn: typeof notifyUser,
  // Widened (WP-C, 2026-11-16): the dead-dispatch arm's dead-target park
  // passes a RunningDispatchRow — the park body reads only these three fields.
  task: Pick<StuckTaskRow, 'task_id' | 'tenant_id' | 'request_text'>,
  topic: string,
  laps: number,
  collapse: boolean,
  // Account-isolation W3 (WP-8, Q2/S15): this helper has no deps object, so
  // its caller hands the role reader down — the ONE added parameter — and the
  // park page quotes the request through operatorFacingRequest (a member's
  // request text never reaches the operator page).
  tenantRoleFn: (tenantId: string) => VoiceInboxTenantRole
): Promise<void> {
  ledgerModule.transitionTask(db, task.tenant_id, task.task_id, 'routed', {
    eventKind: 'task.rerouted',
    routedTo: topic,
    routingReason: 'Re-sent too many times with no helper picking it up — parked for your attention',
    eventPayload: { parked: true, laps },
  });
  try {
    await notifyFn(
      collapse
        ? `Voice-inbox task parked: ${task.task_id}`
        : `Voice-inbox task parked after ${laps} re-routes: ${task.task_id}`,
      collapse
        ? `No helper has been available to take this for a while, so it could not be passed on — ` +
          `it is parked for your attention.\n` +
          `Target topic: ${topic}\n` +
          `Request: ${excerptOf(operatorFacingRequest(task.tenant_id ? tenantRoleFn(task.tenant_id) : 'operator', task.task_id, task.request_text))}\n` +
          `A manual reroute (operator or the next external touch) un-parks it.`
        : `This has been waiting and re-sent ${laps} times in a row without a helper picking it up — ` +
          `it is parked for your attention.\n` +
          `Target topic: ${topic}\n` +
          `Request: ${excerptOf(operatorFacingRequest(task.tenant_id ? tenantRoleFn(task.tenant_id) : 'operator', task.task_id, task.request_text))}\n` +
          `A manual reroute (operator or the next external touch) un-parks it.`,
      { dedupKey: `voice-inbox-reroute-parked:${task.task_id}`, severity: 'error' }
    );
  } catch (err) {
    logWarnAction(task.task_id, 'park-alert-failed', {
      error: err instanceof Error ? err.message : String(err),
    });
  }
  logAction(task.task_id, 'reroute-parked', { topic, laps, ...(collapse ? { collapse: true } : {}) });
}

// --- WP-C: dead-target classification + successor lookup ---------------------
// (telegram-rehome wave, 2026-11-16, incident vi-51d188bc3d73)

/**
 * The wave's dead-row rule (SPEC §1, byte-consistent with WP-B's
 * `remap_dead_destination` in projects/voice-inbox/scripts/route_task.py): a
 * key OUTSIDE chat `0` whose resolved channel is 'telegram' (an explicit
 * stamp, or an absent one — absent channel on a non-zero scope classifies
 * telegram), or whose entry carries `hidden: true`. Chat-`0` rows are never
 * dead; a malformed key is never dead. Pure — no reads, never throws.
 */
export function isDeadTopicKey(topic: string, entries: TopicRegistryEntry[]): boolean {
  const m = /^(-?\d+)_(\d+)$/.exec(topic);
  if (!m) return false;
  if (m[1] === '0') return false;
  const { channel, entry } = resolveConversationChannel(topic, entries);
  return channel === 'telegram' || entry?.hidden === true;
}

/** How a dead topic's successor was resolved (lane librarian libn SPEC §2.1).
 *  'merged-into' = arm 0 (the dead row's own `merged_into` stamp — the wave's
 *  merges); 'link' = arms (a)/(b) (area_id / lineage.parent); 'name' = arm (c)
 *  (case-insensitive name match). Only an arm-0 delivery carries the one-time
 *  merge note — the 2026-11-16 rehome's legacy arms stay silent. */
export type DeadTopicSuccessorHow = 'merged-into' | 'link' | 'name';

export interface DeadTopicSuccessor {
  /** the live successor key */
  key: string;
  /** the arm that resolved it */
  how: DeadTopicSuccessorHow;
}

/** Shared core of the successor lookup (libn SPEC §2.1) — the arm order all
 *  THREE twins pin (`remap_dead_destination` in route_task.py,
 *  `successor_for_dead_topic` in topic_consolidation.py; the integration
 *  verifier diffs them): (0) the dead row's own `merged_into`, when it
 *  matches `^0_\d+$`, names an EXISTING chat-`0` row that is NOT hidden, and
 *  is not the dead key itself; else among chat-`0` entries that are NOT
 *  hidden, (a) `area_id == <oldKey>`; else (b) `lineage.parent == <oldKey>`
 *  (newest `splitAt` wins); else (c) case-insensitive `name` equal to the
 *  dead row's name (first match). Tolerant by construction: a missing,
 *  malformed, self-referencing, or dead-targeting `merged_into` falls
 *  through to (a)/(b)/(c), never raises. No match — including a non-dead or
 *  malformed topic, which the caller screens with {@link isDeadTopicKey}
 *  first — reads as undefined. Pure.
 */
function lookupDeadSuccessorDetailed(topic: string, entries: TopicRegistryEntry[]): DeadTopicSuccessor | undefined {
  const deadEntry = entries.find((e) => e.key === topic);
  // (0) merged-into: the librarian mapping pass's stamp on the dead row.
  const mergedInto = deadEntry?.mergedInto;
  if (typeof mergedInto === 'string' && mergedInto !== topic && /^0_\d+$/.test(mergedInto)) {
    const target = entries.find((e) => e.key === mergedInto);
    if (target !== undefined && target.chatId === '0' && target.hidden !== true) {
      return { key: mergedInto, how: 'merged-into' };
    }
  }
  const deadName = deadEntry?.name;
  let lineageKey: string | undefined;
  // The newest-seen splitAt; only meaningful while lineageKey is set (the
  // first lineage match always overwrites the '' initial).
  let lineageSplit = '';
  let nameKey: string | undefined;
  for (const e of entries) {
    if (e.chatId !== '0' || e.hidden === true) continue;
    if (e.areaId === topic) return { key: e.key, how: 'link' };
    if (e.lineage?.parent === topic) {
      const split = typeof e.lineage.splitAt === 'string' ? e.lineage.splitAt : '';
      if (lineageKey === undefined || split > lineageSplit) {
        lineageKey = e.key;
        lineageSplit = split;
      }
      continue;
    }
    if (
      nameKey === undefined &&
      deadName !== undefined &&
      deadName !== '' &&
      e.name.toLowerCase() === deadName.toLowerCase()
    ) {
      nameKey = e.key;
    }
  }
  if (lineageKey !== undefined) return { key: lineageKey, how: 'link' };
  if (nameKey !== undefined) return { key: nameKey, how: 'name' };
  return undefined;
}

/**
 * The dead-topic successor lookup with its resolution arm (libn SPEC §2.1) —
 * the detailed view the delivery seam needs to tell the wave's arm-0 merges
 * apart from the rehome's legacy mechanical arms. Order + twins: see
 * {@link lookupDeadSuccessorDetailed}. Pure.
 */
export function successorForDeadTopicDetailed(topic: string, entries: TopicRegistryEntry[]): DeadTopicSuccessor | undefined {
  return lookupDeadSuccessorDetailed(topic, entries);
}

/**
 * The successor lookup for a dead topic (simple key view, unchanged public
 * signature) — identical order to WP-B's `remap_dead_destination` and
 * topic_consolidation.py's `successor_for_dead_topic`. No match — including
 * a non-dead or malformed topic, which the caller screens with
 * {@link isDeadTopicKey} first — reads as undefined. Pure.
 */
export function successorForDeadTopic(topic: string, entries: TopicRegistryEntry[]): string | undefined {
  return lookupDeadSuccessorDetailed(topic, entries)?.key;
}

// --- ledger row shape (only the columns this job reads) ---------------------

export interface StuckTaskRow {
  task_id: string;
  tenant_id: string;
  state: string;
  request_text: string;
  transcript: string | null;
  routed_to: string | null;
  conversation_id: string;
  created_at: string;
  updated_at: string;
  /** v19 device metadata (AI-404) — NULL on every pre-v19 row; threaded into
   *  the replayed injection text, never a routing or content decision. */
  device_os: string | null;
  device_install: 'app' | 'browser' | null;
  device_timezone: string | null;
  device_locale: string | null;
  /** The dispatch id stamped on the row at scan time (2026-11-14 incident
   *  gap, 2026-11-14 00:13–00:33Z: four tasks sat `routed` with this NULL ~20 min
   *  while the consumer was down and NOTHING paged). The routed arm's
   *  dispatch-less pager keys on it — NULL/'' selects the page. Optional so
   *  test fixtures constructing a StuckTaskRow literal keep compiling. */
  worker_dispatch_id?: string | null;
}

/** The row's device metadata as the builder's `device` field, or undefined when
 *  every column is absent (AI-404). Omitting the field entirely is the
 *  pre-v19 shape: the real builder renders `''` for it, so a metadata-less
 *  task's injection bytes are unchanged. An all-empty-string row is treated as
 *  absent for the same reason — the segment would render empty anyway. */
export function deviceMetaOf(task: {
  device_os: string | null;
  device_install: 'app' | 'browser' | null;
  device_timezone: string | null;
  device_locale: string | null;
}): DeviceMetaInput | undefined {
  const device = {
    device_os: task.device_os || null,
    device_install: task.device_install || null,
    device_timezone: task.device_timezone || null,
    device_locale: task.device_locale || null,
  };
  const absent =
    device.device_os === null &&
    device.device_install === null &&
    device.device_timezone === null &&
    device.device_locale === null;
  return absent ? undefined : device;
}

/** Select every task this job might act on: transcribing tasks stale by
 *  created_at past transcribingStaleMs, received tasks past receivedStaleMs,
 *  and routed tasks stale by updated_at (time since
 *  routing, not original creation — a task can sit in transcribing for a
 *  long time before finally routing). The transcribing/received arms share
 *  a no-worker_resource filter — once a real worker claims a task, this job
 *  leaves it alone. The routed arm needs no such filter: entering `routed`
 *  clears worker identity (2026-09-12), so a routed row with identity is a
 *  legacy pre-fix leftover this scan heals (see the comment at the query).
 *  The routed half additionally requires that NO task of the same conversation is
 *  currently LIVE — has a worker_resource AND is in state `running` or
 *  `awaiting_input`: workers claim one task row but work the whole
 *  conversation, so an unclaimed routed sibling is left to that worker
 *  while it is active, rather than re-injected into a topic the worker is
 *  already delivering into (2026-09-11 triple-reroute incident,
 *  conversation vi-1415efecbf6b). A sibling blocks ONLY while live: once a
 *  task reaches a terminal state (done/failed/cancelled/transcribe_failed)
 *  its worker_resource survives forever as history and must not keep
 *  blocking — an earlier version of this guard tested worker_resource
 *  presence alone (any state) and so starved every later routed sibling of
 *  a conversation that had ever finished a task (same-day incident,
 *  conversation vi-ce98d47bdfc7: routed 2+ hours with two DONE siblings).
 *  This deliberately reads narrower than voice-inbox's own
 *  conversationWorkerResource (any state, any worker_resource) — that
 *  reader answers "who last touched this conversation", this one answers
 *  "is anyone working it right now". A running sibling whose worker has
 *  since died is not left blocking forever either: this job's own
 *  dead-dispatch action (below) recovers it, and once that recovery moves
 *  its state off `running`, the routed sibling here unblocks on the job's
 *  next pass. Early-stage placement stays per-task: a new note recorded
 *  into a busy conversation still gets transcribed/routed.
 *  Fail-open: any read failure (missing ledger, missing table) returns []. */
export function selectStuckTasks(
  dbPath: string,
  now: number,
  transcribingStaleMs: number,
  routedStaleMs: number,
  receivedStaleMs: number
): StuckTaskRow[] {
  if (!existsSync(dbPath)) return [];
  let db: Database.Database | undefined;
  try {
    db = openReadonly(dbPath);
    const cols =
      'task_id, tenant_id, state, request_text, transcript, routed_to, conversation_id, created_at, updated_at, ' +
      'device_os, device_install, device_timezone, device_locale, worker_dispatch_id';
    const transcribingCutoff = new Date(now - transcribingStaleMs).toISOString();
    const routedCutoff = new Date(now - routedStaleMs).toISOString();
    const receivedCutoff = new Date(now - receivedStaleMs).toISOString();

    // Follow-ups v2 (2026-11-15): a message sent into a BUSY conversation is
    // owned by the voice-inbox server's follow-up engine (ledger v26
    // `followups`) and may wait `received` behind long work by design —
    // never PLACE it here (that would deliver it twice). Only a follow-up the
    // engine released to placement, or one it gave up on (failed), stays
    // eligible for the received arm. The transcribing arm still recovers a
    // stuck voice follow-up: it only transcribes (→ received), and the engine
    // decides it from there. Guarded so an older ledger without the table
    // scans as before.
    const hasFollowups = db
      .prepare(`SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'followups'`)
      .get() !== undefined;
    const followupGuard = hasFollowups
      ? `AND NOT EXISTS (SELECT 1 FROM followups f WHERE f.task_id = tasks.task_id AND f.state NOT IN ('released', 'failed'))`
      : '';
    const earlyStage = db
      .prepare(
        `SELECT ${cols} FROM tasks
         WHERE (worker_resource IS NULL OR worker_resource = '')
           AND ((state = 'transcribing' AND created_at <= ?) OR (state = 'received' AND created_at <= ? ${followupGuard}))
         ORDER BY created_at ASC`
      )
      .all(transcribingCutoff, receivedCutoff) as StuckTaskRow[];

    // The routed arm deliberately does NOT filter on worker_resource. Since
    // 2026-09-12, entering `routed` clears worker identity (voice-inbox
    // transitionTask), so a routed row carrying a worker_resource is
    // impossible-by-construction for anything written after that fix: the
    // only matches are legacy pre-fix replay leftovers — a dead worker's
    // identity the old replay never cleared — which this scan previously
    // EXCLUDED, orphaning them between this arm and the dead-dispatch
    // selector (2026-09-12 dispatch-reliability incident: task
    // vi-c1f51a157e11 silent 10:03-11:05; task vi-35a4487d5c04 silent
    // >30 h). One replay normalizes such a row: the replay's own
    // transitionTask clears the stale identity. The live-sibling NOT EXISTS
    // guard below remains the real "is anyone working this conversation"
    // protection and applies to these rows exactly as to fresh ones.
    const staleRouted = db
      .prepare(
        `SELECT ${cols} FROM tasks
         WHERE state = 'routed'
           AND updated_at <= ?
           AND NOT EXISTS (
             SELECT 1 FROM tasks AS claimed
             WHERE claimed.tenant_id = tasks.tenant_id
               AND claimed.conversation_id = tasks.conversation_id
               AND claimed.worker_resource IS NOT NULL
               AND claimed.worker_resource != ''
               AND claimed.state IN ('running', 'awaiting_input')
           )
         ORDER BY updated_at ASC`
      )
      .all(routedCutoff) as StuckTaskRow[];

    return [...earlyStage, ...staleRouted];
  } catch (err) {
    log('warn', MODULE, 'failed to read voice-inbox ledger; failing open', {
      error: err instanceof Error ? err.message : String(err),
    });
    return [];
  } finally {
    try {
      db?.close();
    } catch {
      /* already closed or never opened */
    }
  }
}

/** The orphaned-running class (2026-10-17 P1, vi-1932eb9b4919): `running` rows
 *  past `updatedBefore` whose worker_dispatch_id is NULL/empty — the class the
 *  C4 clause in voiceInboxRunningWithDispatch deliberately excludes because a
 *  dispatch-less row may be the auth broker's standing task. Excluded from the
 *  dead-dispatch arm entirely, such a row was never examined at all: when the
 *  lane engine closed its turn (crash, supersede, idle-kill) without the
 *  worker ever stamping the ledger row, the row sat `running` forever — no
 *  log line, no detail, no re-dispatch. Selected here with its OWN evidence
 *  rule in the caller (the lane record verdict below); candidacy is by age
 *  only. `worker_dispatch_id` is returned as '' (never truthy — the caller's
 *  dispatch-id machinery must never engage on it). Read-only, fail-open like
 *  selectStuckTasks. Only state='running' is selected: awaiting_input rows
 *  with no dispatch id stay with the ask-freshness machinery, which already
 *  owns their decision space.
 *
 *  Async-work visibility (2026-10-28, SPEC §2.7; retired-vocabulary guard
 *  after the 2026-10-28 reattachment): a HISTORIC orchestration turn — the
 *  dedicated ledger row a detached free stack waterfall run was launched
 *  with, minted by create_conversation_task.py until the origin retired the
 *  same day — is a `running` row with no `worker_dispatch_id` and no
 *  `routed_to`: exactly this class's shape, but NOT orphaned (its executor is
 *  the detached run, whose death `orchestration-turn-close` proves from the
 *  async-work registry, never from this select). No writer mints the marker
 *  anymore, so this exclusion guards only rows that already exist: without it
 *  a still-live legacy row would be selected and acted on every pass once
 *  older than the running cutoff. Retire the NOT EXISTS clause when no
 *  `origin: "orchestration"` rows remain non-terminal in the ledger
 *  (`json_valid` guards `json_extract` — the CASE branch inside
 *  orchestration-turn-close.ts's history documents why the guard is not
 *  optional). This select's existing skip (`running-skipped-cannot-verify`)
 *  remains the backstop if the exclusion is ever lost. */
export function selectRunningWithoutDispatch(
  dbPath: string,
  updatedBefore: string
): RunningDispatchRow[] {
  if (!existsSync(dbPath)) return [];
  let db: Database.Database | undefined;
  try {
    db = openReadonly(dbPath);
    return db
      .prepare(
        `SELECT task_id, tenant_id, conversation_id, routed_to, request_text, updated_at,
                '' AS worker_dispatch_id,
                device_os, device_install, device_timezone, device_locale
         FROM tasks
         WHERE state = 'running'
           AND (worker_dispatch_id IS NULL OR worker_dispatch_id = '')
           AND updated_at <= ?
           AND NOT EXISTS (
             SELECT 1 FROM events e
              WHERE e.tenant_id = tasks.tenant_id AND e.task_id = tasks.task_id
                AND e.kind = 'task.received'
                AND CASE WHEN json_valid(e.payload_json)
                         THEN json_extract(e.payload_json, '$.origin') = 'orchestration'
                         ELSE 0 END
           )
         ORDER BY updated_at ASC`
      )
      .all(updatedBefore) as RunningDispatchRow[];
  } catch (err) {
    log('warn', MODULE, 'failed to read orphaned running rows; failing open', {
      error: err instanceof Error ? err.message : String(err),
    });
    return [];
  } finally {
    try {
      db?.close();
    } catch {
      /* already closed or never opened */
    }
  }
}

// --- config (read directly from ~/.pa/config.yaml; no PaConfig schema change) --

export interface FallbackAppConfig {
  inboxTopic?: string;
  keywordTopics: Record<string, string>;
  /** voice_inbox.default_topic (2026-09-17). */
  defaultTopic?: string;
  /** K1: 'live' whenever the `model_router` block is a mapping; absent = this
   *  arm never consults the brain. */
  pwaBrain?: 'live';
  /** The raw `channels:` block — read verbatim (literal-false doctrine), not
   *  through parseChannels: a malformed block reads as absent either way.
   *  It feeds typed routing; the delivery-DLQ flush arm no longer consults it
   *  (unconditional since 2026-11-17). Omitted when absent/malformed — same
   *  fail-soft convention as every other field. */
  channels?: ChannelsConfig;
}

/** Reads voice_inbox.inbox_topic / default_topic, voice_inbox_fallback.keyword_topics,
 *  the brain intake flag and the raw `channels:` block off the shared config.yaml,
 *  independent of pa's typed loadConfig() (which requires `workers:`). The typed
 *  blocks go through the one raw reader (voice-inbox-routing-config.ts); `channels`
 *  is read verbatim from the same file — fail-soft like everything else here: a
 *  missing file or malformed block leaves the field omitted. */
export function readFallbackAppConfig(): FallbackAppConfig {
  const file = readVoiceInboxRoutingFileConfig();
  const out: FallbackAppConfig = { keywordTopics: file.keywordTopics };
  if (file.inboxTopic !== undefined) out.inboxTopic = file.inboxTopic;
  if (file.defaultTopic !== undefined) out.defaultTopic = file.defaultTopic;
  if (file.pwaBrain !== undefined) out.pwaBrain = file.pwaBrain;
  try {
    const parsed = parseYaml(readFileSync(configPath(), 'utf8'));
    const channels = parsed?.channels;
    if (channels && typeof channels === 'object' && !Array.isArray(channels)) {
      out.channels = channels as ChannelsConfig;
    }
  } catch {
    /* missing/unparsable config — channels stays omitted (absent-block doctrine) */
  }
  return out;
}

/** Why resolveTargetDetailed picked a target — 'keyword' is a real bucket fit
 *  (a table entry matched), 'override' is the PA_VOICE_INBOX_FALLBACK_DEFAULT_TOPIC
 *  env pin (an explicit operator "route everything unmatched HERE"), and
 *  'general-knowledge' is the generic bucket the fallback falls through to. */
export type FallbackTargetBasis = 'keyword' | 'override' | 'general-knowledge';

/** Deterministic target topic for a `received` task, with the decision's
 *  basis. The basis is what the route-stage topic-creation decision reads
 *  (2026-09-14 operator feature): a task whose target basis is
 *  'general-knowledge' fit NO bucket, so the fallback asks route_task.py to
 *  form a topic instead of forcing the generic bucket — an 'override' target
 *  is an explicit operator choice of bucket and suppresses creation. */
export function resolveTargetDetailed(
  requestText: string,
  cfg: FallbackAppConfig
): { topic: string; basis: FallbackTargetBasis } | undefined {
  const lower = requestText.toLowerCase();

  for (const [keyword, topic] of Object.entries(cfg.keywordTopics)) {
    if (keyword && lower.includes(keyword)) return { topic, basis: 'keyword' };
  }
  // The one default-topic resolver (2026-09-17): env PA_VOICE_INBOX_FALLBACK_DEFAULT_TOPIC,
  // then voice_inbox.default_topic — both explicit operator pins ('override') —
  // then thread 0 of the inbox chat ('general-knowledge'). (The
  // channels.telegram.default_conversation 'telegram-default' rung — 2026-10-27
  // directive, 'override' basis — died with the bot at WP-12.)
  const resolved = resolveVoiceInboxDefaultTopic({ inboxTopic: cfg.inboxTopic, configDefault: cfg.defaultTopic });
  if (!resolved) return undefined;
  // Explicit per-source map — a new DefaultTopicSource must name its basis,
  // never fall through a silent default branch. ('telegram-default' died with
  // the bot at WP-12.)
  const basisBySource: Record<DefaultTopicSource, FallbackTargetBasis> = {
    env: 'override',
    config: 'override',
    'inbox-chat': 'general-knowledge',
  };
  return { topic: resolved.topic, basis: basisBySource[resolved.source] };
}

/** Deterministic target topic for a `received` task: the first keyword table
 *  entry whose key appears (case-insensitively) in the transcript, else the
 *  inbox chat's general-knowledge topic (thread 0) — the same chat the
 *  voice-inbox app's own inbox_topic uses, per the 2026-09-09 incident
 *  resolution. Returns undefined only when no inbox_topic is configured at
 *  all AND no keyword matched (nothing deterministic to route to). */
export function resolveTarget(requestText: string, cfg: FallbackAppConfig): string | undefined {
  return resolveTargetDetailed(requestText, cfg)?.topic;
}

function routeQueuePath(): string {
  return join(paHome(), 'voice-inbox', 'route-queue.jsonl');
}

/** First ~140 chars of the request text for the stuck-placement alert body. */
function excerptOf(text: string): string {
  return text.length > 140 ? `${text.slice(0, 140)}...` : text;
}

/** Prior task.rerouted event count for one task — the replay counter the
 *  stuck-placement threshold reads. Tenant-scoped like the ledger's own
 *  listEvents reader. */
function countReroutes(db: Database.Database, tenantId: string, taskId: string): number {
  const row = db
    .prepare(
      `SELECT COUNT(*) AS n FROM events WHERE tenant_id = ? AND task_id = ? AND kind = 'task.rerouted'`
    )
    .get(tenantId, taskId) as { n: number };
  return row.n;
}

/** The task's newest ledger event (kind + parsed payload), ordered by
 *  event_id — the AUTOINCREMENT insertion order, which is the reliable
 *  "newest" when several events share a millisecond ts. The lap cap's
 *  un-park rule reads this: a parked task.rerouted holds the park ONLY while
 *  it is this row. A corrupt payload_json reads as {} (never parked — the
 *  safe direction: an unreadable newest event is treated as a live touch,
 *  and the lap count below still governs). */
function newestTaskEvent(
  db: Database.Database,
  tenantId: string,
  taskId: string
): { kind: string; payload: Record<string, unknown> } | undefined {
  const row = db
    .prepare(
      `SELECT kind, payload_json FROM events WHERE tenant_id = ? AND task_id = ?
       ORDER BY event_id DESC LIMIT 1`
    )
    .get(tenantId, taskId) as { kind: string; payload_json: string } | undefined;
  if (!row) return undefined;
  let payload: Record<string, unknown> = {};
  try {
    const parsed: unknown = JSON.parse(row.payload_json);
    if (typeof parsed === 'object' && parsed !== null) payload = parsed as Record<string, unknown>;
  } catch {
    /* unreadable payload reads as not-parked — laps still govern */
  }
  return { kind: row.kind, payload };
}

/** Consecutive-replay count for the lap cap: task.rerouted events newer than
 *  the task's newest OTHER-kind event — i.e. the run of system replays since
 *  the last external touch (a claim, progress, an operator write, anything
 *  that isn't this arm's own re-injection stamp). "Newer" is by event_id, the
 *  AUTOINCREMENT insertion order — a ts comparison silently undercounts when
 *  a replay and the touch before it share a millisecond. Two indexed probes
 *  (the max other-kind id, then the count) on events_task_ts's (task_id)
 *  prefix — no scan, no new index. */
function countConsecutiveRerouteLaps(db: Database.Database, tenantId: string, taskId: string): number {
  const bound = db
    .prepare(
      `SELECT MAX(event_id) AS id FROM events WHERE tenant_id = ? AND task_id = ? AND kind != 'task.rerouted'`
    )
    .get(tenantId, taskId) as { id: number | null };
  const row = (
    bound.id === null
      ? db
          .prepare(
            `SELECT COUNT(*) AS n FROM events WHERE tenant_id = ? AND task_id = ? AND kind = 'task.rerouted'`
          )
          .get(tenantId, taskId)
      : db
          .prepare(
            `SELECT COUNT(*) AS n FROM events WHERE tenant_id = ? AND task_id = ? AND kind = 'task.rerouted' AND event_id > ?`
          )
          .get(tenantId, taskId, bound.id)
  ) as { n: number };
  return row.n;
}

/** created_at for the alert's age line. StuckTaskRow carries it, but the
 *  dead-dispatch selector (RunningDispatchRow in pa/src/lib/voice-inbox-ledger.ts)
 *  does not — read it off the already-open handle rather than widening that
 *  selector's column list for an alert-only field. */
function readCreatedAt(db: Database.Database, tenantId: string, taskId: string): string | undefined {
  const row = db
    .prepare('SELECT created_at FROM tasks WHERE tenant_id = ? AND task_id = ?')
    .get(tenantId, taskId) as { created_at: string } | undefined;
  return row?.created_at;
}

/** Wave 2 capture (2026-11-10): what a rebuilt delivery replaces - the task's
 *  stored steer mode and whether either queue file already holds a line for it. */
function rebuildCapture(taskId: string, ledgerPath: string): { steerMode: string | null; queueHadTaskLine: boolean } {
  const steerMode = voiceInboxTaskSteerMode(taskId, ledgerPath);
  const queueHadTaskLine =
    queueLinesForTask(routeQueuePath(), taskId).count > 0 ||
    queueLinesForTask(join(paHome(), 'voice-inbox', ROUTE_QUEUE_PWA_FILENAME), taskId).count > 0;
  return { steerMode, queueHadTaskLine };
}

function logAction(taskId: string, action: string, detail: Record<string, unknown>): void {
  const refId = `s-${randomBytes(6).toString('hex')}`;
  log('info', MODULE, `deterministic fallback: ${action}`, { refId, taskId, action, ...detail });
}

/** Increment one per-state count bucket (2026-10-17 P1 detail counts). The
 *  buckets are keyed by the detail's own vocabulary (`awaiting`, not
 *  `awaiting_input`); a state outside the buckets is never incremented. */
function bump(map: Record<string, number>, state: string): void {
  const key = state === 'awaiting_input' ? 'awaiting' : state;
  if (key in map) map[key] += 1;
}

/** Same ref-id-minting convention as logAction, at 'warn' level — for
 *  environment/infra faults (a missing build artifact), never for ordinary
 *  no-target-configured skip decisions (those stay 'info' via logAction). */
function logWarnAction(taskId: string, action: string, detail: Record<string, unknown>): void {
  const refId = `s-${randomBytes(6).toString('hex')}`;
  log('warn', MODULE, `deterministic fallback: ${action}`, { refId, taskId, action, ...detail });
}

/** Account-isolation W3 (WP-8, SPEC §3.9.6): the ONE ownership check every
 *  'routed' transition write passes immediately before it lands. The task's
 *  owner is null for an operator-class task (the fail-closed role reader's
 *  operator answer; an absent tenant id keeps the operator default), else her
 *  tenant id. A write of `routed_to = K` is allowed iff K is the inbox key or
 *  `registryRowOwner(row(K))` IS the task owner ({@link topicOwnershipAllows});
 *  a disallowed target is replaced by the inbox key (`cfg.inboxTopic ??
 *  '0_0'`) — never an error (a refusal would loop the fallback) — and ONE
 *  `ownership-retargeted` line records from → to. A registry-read THROW reads
 *  as no rows: operator writes (owner null) stay allowed (the dead-target
 *  guard's fail-open doctrine — a registry glitch must not strand deliverable
 *  operator tasks), member writes floor to her inbox (the leak-proof
 *  direction). Callers run this at the LAST point the target is still
 *  mutable-before-parse, so the ledger row, the injected queue line and every
 *  page's `Target topic` line all carry the allowed key. */
function ownershipRetargetTopic(
  task: Pick<StuckTaskRow, 'task_id' | 'tenant_id'>,
  topic: string,
  cfg: FallbackAppConfig,
  tenantRoleFn: (tenantId: string) => VoiceInboxTenantRole,
  topicEntriesFn: () => TopicRegistryEntry[]
): string {
  const inboxKey = cfg.inboxTopic ?? '0_0';
  const role = task.tenant_id ? tenantRoleFn(task.tenant_id) : 'operator';
  const taskOwner = role === 'operator' ? null : task.tenant_id;
  let entries: TopicRegistryEntry[];
  try {
    entries = topicEntriesFn();
  } catch {
    entries = [];
  }
  if (topicOwnershipAllows(entries, topic, taskOwner, inboxKey)) return topic;
  logAction(task.task_id, 'ownership-retargeted', { from: topic, to: inboxKey });
  return inboxKey;
}

/** The typed received-arm route (2026-09-17): the shared typed action as the
 *  LAST resort — acts on the top destination at any confidence. */
function defaultTypedRouteFn(runScript: RunScriptFn): NonNullable<VoiceInboxFallbackDeps['typedRouteFn']> {
  return (task, c) => routeVoiceInboxTaskTyped(task.task_id, fallbackTypedRouteContext(c), { runScript });
}

/** The fallback's typed-route context (2026-09-17; phase C adds the brain
 *  intake). The backstop never spawns a backup judge: ladderMode 'no-judge'
 *  (phase-C spec C-D8). Exported for its test. */
export function fallbackTypedRouteContext(c: {
  repoRoot: string;
  ledgerPath: string;
  cfg: FallbackAppConfig;
  minutes: number;
}): TypedRouteContext {
  return {
    caller: MODULE,
    repoRoot: c.repoRoot,
    ledgerPath: c.ledgerPath,
    fileConfig: {
      keywordTopics: c.cfg.keywordTopics,
      ...(c.cfg.inboxTopic !== undefined ? { inboxTopic: c.cfg.inboxTopic } : {}),
      ...(c.cfg.defaultTopic !== undefined ? { defaultTopic: c.cfg.defaultTopic } : {}),
      ...(c.cfg.pwaBrain !== undefined ? { pwaBrain: c.cfg.pwaBrain } : {}),
      ...(c.cfg.channels !== undefined ? { channels: c.cfg.channels } : {}),
    },
    reasonSuffix: ` It waited ${c.minutes} minutes for a worker first.`,
    ladderMode: 'no-judge',
  };
}

// --- injectable dependencies -------------------------------------------------

export interface VoiceInboxFallbackDeps {
  nowFn?: () => number;
  /** The machine's boot instant in ms (2026-11-29 incident, wave 2). Tests
   *  inject a fixed value; production leaves it undefined → machineBootTimeMs()
   *  resolved ONCE per pass. A replay whose task predates the boot re-delivers
   *  the reboot-once note with the ORIGINAL request text. */
  bootTimeMs?: number;
  runScript?: RunScriptFn;
  transcribeFn?: TranscribeFn;
  loadSecretsFn?: typeof loadSecrets;
  loadVoiceInboxModules?: (repoRoot: string) => Promise<VoiceInboxModules>;
  repoRootFn?: () => Promise<string>;
  findAudioFileFn?: (taskId: string) => string | undefined;
  fileSizeFn?: (path: string) => number | undefined;
  readConfigFn?: () => FallbackAppConfig;
  ledgerPathFn?: () => string;
  listWorkerPidsFn?: () => Promise<WorkerPidEntry[]>;
  /** OS-truth readers for the dead-dispatch decision (t-31 fix 1, 2026-09-13).
   *  Defaults are process-tree's snapshot-backed exports (ONE cached OS query,
   *  never per-PID CIM); tests inject canned maps/scans. Same hook shape as
   *  bgtasks.ts / worker-edit-audit-sweep.ts. */
  areProcessesAliveFn?: (pids: number[]) => Promise<Map<number, boolean>>;
  findProcessesByCommandLineFn?: (
    needle: string
  ) => Promise<Array<{ pid: number; cmdline: string }>>;
  /** Kill-path doubles for kill-before-replay (t-32 fix 2, 2026-09-13). Defaults
   *  are the same pa modules /stop uses (process-tree.killProcessTree,
   *  worker-pids.removeWorkerPid); tests MUST inject recorders — the defaults
   *  fire a REAL OS taskkill and delete real registry files. */
  killProcessFn?: (pid: number) => void;
  removeWorkerPidFn?: (pid: number) => Promise<void>;
  /** Operator alert channel. Default notifyUser; tests inject a recorder.
   *  Same injectable-dep precedent as c-disk-floor-watchdog. */
  notifyFn?: typeof notifyUser;
  /** Transcription claim (2026-09-16). Default acquireTranscribeClaim (the
   *  blackboard); tests inject a double. */
  claimFn?: (taskId: string) => Promise<TranscribeClaim | null>;
  /** The received arm's placement (2026-09-17; phase E: the only one).
   *  Default: the shared placement action as the backstop. */
  typedRouteFn?: (
    task: StuckTaskRow,
    ctx: { repoRoot: string; ledgerPath: string; cfg: FallbackAppConfig; minutes: number }
  ) => Promise<TypedRouteOutcome>;
  /** Fleet-dispatchability gate (2026-09-21 NO_WORKERS_AVAILABLE fix): the
   *  replay arms consult this before re-injecting into the route queue —
   *  during an all-cooling fleet window a re-injected line spawns a worker
   *  dispatch that dies instantly, so the job used to re-arm the same dead
   *  pool every 5 minutes. false = every auto worker cooling/ineligible →
   *  the replay is deferred (the task stays queued, never dropped). Default
   *  reads pa's config + cooldown ledger; tests inject a flag. Fail-open on
   *  read errors (a config read fault must not strand placement). */
  fleetDispatchableFn?: () => Promise<boolean>;
  /** Lane-stall gate (2026-09-27): the bot-written stall for a destination topic, or
   *  undefined. Default reads ~/.pa/topic-lane-health.json ONCE per tick through
   *  pa/src/lib/topic-lane-health.ts (the only parser of that file). Tests inject. A throw
   *  reads as "no stall" (fail open, like the fleet-wall gate). */
  laneStallFn?: (topic: string, nowMs: number) => TopicLaneStall | undefined;
  /** Live-dispatch ids (2026-10-15): dispatch ids of workers whose supervising
   *  process is alive right now, from the observation layer (pid check + dispatch
   *  file freshness — works on Windows, where the command-line scan is inert and
   *  pwa-lane dispatches DO carry worker-pids entries keyed by their lane resource;
   *  what the ledger's worker_dispatch_id can miss is a re-dispatch's NEW id).
   *  The dead-dispatch arm never replays a dispatch listed here: a long-quiet but
   *  live worker (one waiting on a builder subagent) was declared dead after 20 min
   *  and re-queued. Default readLiveDispatches; a throw reads as "none live" (fail
   *  open to today's behavior). Tests inject. */
  liveDispatchIdsFn?: () => Promise<Set<string>>;
  /** Live tracked-run task ids (WP-N, 2026-11-06 AI-221 false-reroute
   *  incident): ids of tasks a LIVE detached run (async-work registry,
   *  `dispatch-lane-*` rows) is serving right now — the authoritative
   *  liveness source for a conversation turn that delegated to a background
   *  lane and legitimately outlived its own helper dispatch (the helper CLI
   *  exits, done() removes its worker-pids entry, and every OS prong goes
   *  empty while the detached run continues the work). The dead-dispatch arm
   *  never replays a task named here: the 2026-11-06 morning incident
   *  rerouted exactly such tasks every ~20-25 min, restarting in-flight work
   *  (vi-f3f855d81f78 rerouted 03:06/03:40/04:18Z while lane
   *  wp-a-summary-wall-guard carried `running:vi-f3f855d81f78:…`;
   *  vi-1f4eeca9b85b rerouted 04:24Z while lane-lane-logs carried
   *  `running:vi-1f4eeca9b85b:WP-1`). Default derives from readLiveAsyncWork
   *  (live rows, in-flight state token, task named) — the same view the
   *  bot's own resume sweep consults before resuming a turn; a throw reads
   *  as "none live" (fail open to the OS-truth prongs). Tests inject. */
  liveTrackedTaskIdsFn?: () => Promise<Set<string>>;
  /** Process-tree snapshot for the lane gate (WP-7): the fallback uses
   *  classifyLaneRun cross-process, which needs the process snapshot.
   *  Default: process-tree.getProcessSnapshot (one cached OS query, 300 ms TTL);
   *  tests inject a canned map. A throw reads as an empty snapshot
   *  (fail open to today's behavior). */
  getProcessSnapshotFn?: () => Promise<Map<number, ProcessRecord>>;
  /** Delivery-DLQ flush: this job runs the flush on every pass,
   *  unconditionally (since 2026-11-17 — the bot's queue-drain `pwa-dlq`
   *  source no longer exists). Default pa's flushDeliveryDlq; tests inject a
   *  spy or a wrapping seam. */
  flushDeliveryDlqFn?: (opts?: FlushDeliveryDlqOpts) => Promise<FlushDeliveryDlqResult>;
  /** Dead-target guard (telegram-rehome wave WP-C, 2026-11-16): the parsed
   *  topic registry the replay/placement arms consult before they re-inject
   *  or place — a destination that classifies dead per isDeadTopicKey
   *  (telegram-stamped / absent-channel outside chat `0`, or hidden) is
   *  remapped to its live pwa successor, or, with no successor, parks+pages
   *  immediately instead of burning every replay lap into a transport with
   *  no consumer (incident vi-51d188bc3d73: four laps into
   *  route-queue.jsonl after the bot excision). Default readTopicRegistry;
   *  tests inject canned entries. A THROW reads as fail-open — no remap, no
   *  park, today's behavior (SPEC §1 D2: a registry glitch must not strand
   *  or park deliverable tasks). An EMPTY read is treated the same way,
   *  because a missing/corrupt registry is indistinguishable from a genuinely
   *  empty one through the tolerant parser and must never mass-park every
   *  non-zero-scope destination. */
  topicEntriesFn?: () => TopicRegistryEntry[];
  /** Tenant-role resolution (WP-2, member-tenant leak fence, 2026-11-18): a
   *  member-class task's lane gates must derive the lane STORE key
   *  (`<routed_to>.t-<tenantId>`) so her covering records are read from HER
   *  store file — a gate reading the bare routed_to consults the OPERATOR's
   *  `0_0.json`, where they are invisible (fallback replay loop +
   *  double-delivery risk). Default: `voiceInboxTenantRole` over the job's
   *  ledger path (fail-closed: a missing row/corrupt ledger reads 'member').
   *  Tests inject a canned answer. */
  tenantRoleFn?: (tenantId: string) => VoiceInboxTenantRole;
}

// --- per-shape actions --------------------------------------------------------

/** Default fleet-dispatchability probe for the replay arms: true when at least
 *  one configured worker could take an automatic dispatch right now (not
 *  manual_only-ineligible, not cooling). Fail-open on any read error — the
 *  gate exists to stop amplifying a PROVEN dead pool, not to strand placement
 *  on a config read fault. */
export async function defaultFleetDispatchable(): Promise<boolean> {
  try {
    const { anyAutoDispatchableWorker } = await import('../../../workers.js');
    return await anyAutoDispatchableWorker();
  } catch {
    return true;
  }
}

/** Lane-stall gate helper (2026-09-27): a throw from the injected/default
 *  laneStallFn reads as "no stall" — fail open, like the fleet-wall gate. */
function laneStallFor(
  fn: (topic: string, nowMs: number) => TopicLaneStall | undefined,
  topic: string,
  now: number,
): TopicLaneStall | undefined {
  try { return fn(topic, now); } catch { return undefined; }
}

export async function handleReceived(
  task: StuckTaskRow,
  now: number,
  repoRoot: string,
  ledgerPath: string,
  cfg: FallbackAppConfig,
  deps: Required<Pick<VoiceInboxFallbackDeps, 'runScript' | 'typedRouteFn'>>
): Promise<boolean> {
  const minutes = ageMinutes(task.created_at, now);

  // Unified routing brain phase E (E-D10): this arm places ONLY through the
  // shared placement action the route drains use — the routing brain under
  // model_router block (rungs 1 and 3, never the backup judge),
  // else the deterministic floor (continuation topic, keyword pin, default
  // place). The keyword-table + fuzzy-merge + --create-topic arm is retired.
  // A race or a busy claim leaves the task for the next pass; any other
  // non-placement logs typed-route-fell-back (the systemic D4 detector reads
  // that word) and leaves the task for the next pass too.
  const outcome = await deps.typedRouteFn(task, { repoRoot, ledgerPath, cfg, minutes });
  if (outcome.kind === 'placed') {
    if (outcome.noRoute) {
      logAction(task.task_id, 'glance-answered', {
        reason: outcome.noRoute.reason,
        ageMinutes: minutes,
      });
      return true;
    }
    logAction(task.task_id, 'route', {
      target: outcome.action.topicKey,
      basis: 'typed',
      typedBasis: outcome.action.basis,
      ageMinutes: minutes,
      continues: outcome.action.kind === 'route' && outcome.action.continues !== undefined,
      scriptExit: 0,
    });
    return true;
  }
  if (outcome.kind === 'raced' || outcome.kind === 'claim-busy') {
    logAction(task.task_id, 'route-skipped', { reason: `typed routing did not place it (${outcome.kind})` });
    return false;
  }
  logAction(task.task_id, 'typed-route-fell-back', {
    why: outcome.kind === 'escalated' ? outcome.why : `script-exit-${outcome.scriptExit}`,
  });
  return false;
}

// --- live destination-thread guard (AI-221, 2026-09-23) ----------------------

/** The ThreadRecord subset the live-thread guard reads (telegram-bot
 *  topic-threads store; extra fields tolerated). pa does not depend on
 *  telegram-bot — the JSON store file is read directly, never imported. */
export interface TopicThreadSnapshot {
  status?: string;
  updatedAt?: string;
  parkedUntil?: string;
  session?: { started_at?: string };
  voiceTaskIds?: string[];
  id?: string;
  n?: number;
  runSeq?: number;
  runState?: { runSeq?: number; phase: string; since: string; dispatchId?: string; workerPid?: number; worker?: string; commitFreeMb?: number };
  lane?: 'chat';
}

/** Path of one lane's thread store file. Phase D (unified lane engine): a pwa
 *  lane key (chat 0) keeps its records in the voice-inbox engine's own root
 *  `<paHome>/voice-inbox/lane-threads/<key>.json`; every other key is the
 *  telegram bot's `<paHome>/topic-threads/<chatId>_<threadId>.json`.
 *  WP-2 (member-tenant leak fence, 2026-11-18): a member lane's store key
 *  `0_<n>.t-<tenantId>` resolves to HER store file (the suffix rides the
 *  filename) — a member task's gate readers must never land on the
 *  operator's `0_0.json`. Guard is chat-0 anchored (PWA_INBOX_LANE_STORE_KEY_RE). */
export function topicThreadsStorePath(topic: string): string {
  if (PWA_INBOX_LANE_STORE_KEY_RE.test(topic)) return join(paHome(), 'voice-inbox', 'lane-threads', `${topic}.json`);
  return join(paHome(), 'topic-threads', `${topic}.json`);
}

/** Reads one lane's thread store file as snapshots (the path comes from
 *  topicThreadsStorePath, so a pwa `0_*` key reads the voice-inbox engine's
 *  root and every other key the bot's). A missing file is the normal case for
 *  lanes that never spawned a record — no warn, just []. Unreadable/corrupt/
 *  non-object JSON fails OPEN ([] + one warn line naming the path): a wedged
 *  store must never strand placement — same idiom as selectStuckTasks' catch. */
export function readTopicThreadsFile(storePath: string): TopicThreadSnapshot[] {
  if (!existsSync(storePath)) return [];
  try {
    const parsed: unknown = JSON.parse(readFileSync(storePath, 'utf8'));
    if (typeof parsed !== 'object' || parsed === null) {
      throw new Error('thread store JSON is not an object');
    }
    return Object.values(parsed).filter(
      (v): v is TopicThreadSnapshot => typeof v === 'object' && v !== null && !Array.isArray(v)
    );
  } catch (err) {
    log('warn', MODULE, 'failed to read the telegram-bot topic thread store; failing open', {
      storePath,
      error: err instanceof Error ? err.message : String(err),
    });
    return [];
  }
}

/** Pure verdict: does any snapshot in `threads` belong to a LIVE thread
 *  working `taskId` (the thread store's ask-mirroring voiceTaskIds array)?
 *  A 'queued' covering thread is live (pending execution — it will claim, and
 *  a replay now would double-deliver once it does; parkedUntil does not
 *  matter — a parked thread is still pending, and the bot's own demotion owns
 *  dead queued records). A 'running' thread is live while fresh: the max of
 *  its parseable [updatedAt, session.started_at] stamps against `now` with
 *  `liveStaleMs` as the strict bound (a crashed bot's forever-running record
 *  must not starve placement forever); a running record with NO parseable
 *  stamp reads live — a malformed record must never be read as
 *  safe-to-duplicate. Any other status (done/failed/cancelled/unknown/absent)
 *  is not live. */
export function liveThreadCoversTask(
  threads: TopicThreadSnapshot[],
  taskId: string,
  now: number,
  liveStaleMs: number
): boolean {
  for (const thread of threads) {
    if (!Array.isArray(thread.voiceTaskIds) || !thread.voiceTaskIds.includes(taskId)) continue;
    if (thread.status === 'queued') return true;
    if (thread.status === 'running') {
      const stamps = [thread.updatedAt, thread.session?.started_at]
        .map((s) => (typeof s === 'string' ? Date.parse(s) : NaN))
        .filter((t) => Number.isFinite(t));
      if (stamps.length === 0) return true;
      if (now - Math.max(...stamps) < liveStaleMs) return true;
    }
  }
  return false;
}

/** Lane cover decision for the fallback lane gate (dispatch-durability 2026-10-22, WP-7).
 *  Determines whether a destination lane's own thread record covers `taskId` and
 *  whether that record is alive, dead, or undecided.
 *  Covering = status 'running' or 'queued', lane !== 'chat', voiceTaskIds includes taskId.
 *  Topic matching the inbox-lane store-key grammar (0_<n>, WP-2: or member
 *  `0_<n>.t-<id>`) → lane-owned (the voice-inbox engine reconciles it).
 *  Telegram: any covering 'queued' → lane-live; else each covering running record
 *  → classifyLaneRun({ rec, resource: laneResourceFor(topic, rec.n), nowMs, startDeadlineMs,
 *  liveWorkerPid: findLiveWorkerPid(resource, rec.runState?.dispatchId, entries, snapshot) })
 *  (no inFlight — cross-process); any LIVE → lane-live; else any DEAD → lane-dead;
 *  else lane-undecided. When the decision is lane-live, `cover` names which
 *  sub-branch proved it — 'queued' (the evidence-free branch: a queued record
 *  is live by definition, no process evidence consulted) or 'running' (a
 *  classifyLaneRun LIVE verdict). The dead-dispatch arm reads that to let the
 *  OS-truth override a queued-cover veto (WP-E 2026-11-05) — and reads
 *  `coverAnchor` (the covering queued record's own updatedAt stamp, the
 *  enqueue anchor) to bound that override to records that predate the dead
 *  dispatch (WP-E2 2026-11-05: a FRESH lane-watchdog re-queued turn anchors
 *  at-or-after the dispatch stamp and keeps its veto). */
export type LaneCoverDecision = 'no-record' | 'lane-owned' | 'lane-live' | 'lane-dead' | 'lane-undecided';

export interface LaneCoverDecisionEvidence {
  nowMs: number;
  startDeadlineMs: number;
  entries: WorkerPidEntry[];
  snapshot: ReadonlyMap<number, ProcessRecord>;
}

export function laneCoverDecision(
  topic: string,
  threads: TopicThreadSnapshot[],
  taskId: string,
  ev: LaneCoverDecisionEvidence
): {
  decision: LaneCoverDecision;
  recordId?: string;
  verdict?: string;
  cover?: 'queued' | 'running';
  /** The covering queued record's enqueue anchor (its updatedAt), set only on
   *  the queued branch. The dead-dispatch arm compares it against the ledger
   *  row's dispatch stamp before overriding the veto (WP-E2). */
  coverAnchor?: string;
} {
  // Find covering records: status 'running' or 'queued', lane !== 'chat', voiceTaskIds includes taskId
  const covering = threads.filter(
    (t) =>
      (t.status === 'running' || t.status === 'queued') &&
      t.lane !== 'chat' &&
      Array.isArray(t.voiceTaskIds) &&
      t.voiceTaskIds.includes(taskId)
  );

  if (covering.length === 0) {
    return { decision: 'no-record' };
  }

  // PWA lane (0_<n>, WP-2: or its member-suffixed store key `0_<n>.t-<id>`)
  // → lane-owned (voice-inbox engine reconciles it). Chat-0 anchored — a
  // negative-chat telegram topic keeps the telegram branch even when a
  // future grammar suffix appears on it.
  if (PWA_INBOX_LANE_STORE_KEY_RE.test(topic)) {
    return { decision: 'lane-owned', recordId: covering[0].id };
  }

  // Telegram topic: check each covering record
  let anyDead = false;
  let deadVerdict: string | undefined;
  for (const rec of covering) {
    if (rec.status === 'queued') {
      return { decision: 'lane-live', recordId: rec.id, cover: 'queued', coverAnchor: rec.updatedAt };
    }
    // running record: classify with lane-liveness (cross-process, no inFlight)
    const resource = laneResourceFor(topic, rec.n ?? 0);
    const threadRec: ThreadRecord = rec as unknown as ThreadRecord;
    const laneEvidence = {
      rec: threadRec,
      resource,
      nowMs: ev.nowMs,
      startDeadlineMs: ev.startDeadlineMs,
      liveWorkerPid: findLiveWorkerPid(
        resource,
        rec.runState?.dispatchId,
        ev.entries,
        ev.snapshot
      ),
    };
    const verdict = classifyLaneRun(laneEvidence);
    const verdictKind = verdict.kind;
    // LIVE = worker-live, working, finishing, waiting, starting
    if (
      verdictKind === 'worker-live' ||
      verdictKind === 'working' ||
      verdictKind === 'finishing' ||
      verdictKind === 'waiting' ||
      verdictKind === 'starting'
    ) {
      return { decision: 'lane-live', recordId: rec.id, verdict: verdictKind, cover: 'running' };
    }
    // DEAD = start-overdue, orphan
    if (verdictKind === 'start-overdue' || verdictKind === 'orphan') {
      anyDead = true;
      if (deadVerdict === undefined) deadVerdict = verdictKind;
    }
  }
  if (anyDead) {
    return { decision: 'lane-dead', recordId: covering[0].id, verdict: deadVerdict };
  }
  return { decision: 'lane-undecided', recordId: covering[0].id };
}

/** WP-E2 (2026-11-05): may the dead-dispatch arm's queued-cover override fire
 *  for this covering record? TRUE only when the record's enqueue anchor
 *  (`coverAnchor`, its updatedAt) strictly PREDATES the dead dispatch's
 *  reference stamp (the ledger row's updated_at — the dispatch's spawn/failure
 *  instant). A record anchored at-or-after the dispatch stamp is FRESH
 *  evidence — a lane-watchdog re-queued turn that will itself deliver — and a
 *  replay beside it would double-deliver; the veto stands. Equal or missing
 *  stamps fail SAFE (veto stands): a stale task waits one more pass, a fresh
 *  turn is never double-delivered. Timestamps compare as parsed instants, in
 *  the ledger's parse idiom (microsecond `+00:00` ISO — Date.parse handles it,
 *  truncating to ms) — never a raw string compare. */
export function queuedCoverPredatesDispatch(anchorIso: string | undefined, dispatchIso: string): boolean {
  const anchorMs = typeof anchorIso === 'string' ? Date.parse(anchorIso) : NaN;
  const dispatchMs = Date.parse(dispatchIso);
  return Number.isFinite(anchorMs) && Number.isFinite(dispatchMs) && anchorMs < dispatchMs;
}

// --- T1: destination-queue awareness (open-bugs WP1fix, 2026-10-10) ---------
// The bot's pending-dispatches store and the blackboard lane locks are the
// destination states neither the ledger scan nor the thread guard can see.
// Both are read here as raw JSON snapshots (pa does not depend on
// telegram-bot) — same idiom as readTopicThreadsFile above.

/** The PendingDispatch fields the queue guard reads (extra fields tolerated). */
export interface PendingDispatchSnapshot {
  userText?: string;
  startedAt?: string;
}

export function pendingDispatchesStorePath(): string {
  return join(paHome(), 'telegram-pending-dispatches.json');
}

/** Reads the bot's pending-dispatches store as snapshots. A missing file is
 *  the normal case — no warn, just []. Unreadable/corrupt/non-object JSON
 *  fails OPEN ([] + one warn line naming the path): a wedged store must never
 *  strand placement — same idiom as readTopicThreadsFile. */
export function readPendingDispatchesFile(path: string): PendingDispatchSnapshot[] {
  if (!existsSync(path)) return [];
  try {
    const parsed: unknown = JSON.parse(readFileSync(path, 'utf8'));
    if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) {
      throw new Error('pending-dispatches store JSON is not an object');
    }
    return Object.values(parsed).filter(
      (v): v is PendingDispatchSnapshot => typeof v === 'object' && v !== null && !Array.isArray(v)
    );
  } catch (err) {
    log('warn', MODULE, 'failed to read the telegram-bot pending-dispatches store; failing open', {
      path,
      error: err instanceof Error ? err.message : String(err),
    });
    return [];
  }
}

/** Pure verdict: does any record in `records` name `taskId` in its injection
 *  text while younger than `maxAgeMs`? The bound is the bot store's OWN TTL
 *  (DEFAULT_PENDING_DISPATCH_MAX_AGE_MS, 24 h) — deliberately NOT the
 *  routed-stale window: a covering record anchors within seconds of the
 *  task's updated_at, so at every lap the arm may act the record is already
 *  older than that window, and the record's age carries no liveness meaning.
 *  The TTL is the crashed-leftover bound its writer already enforces (the
 *  bot's own load() drops older records — an older record in the file is
 *  dead to the bot and must never block). Task ids are extracted with the
 *  shared `extractVoiceInboxTaskIds` join (both inbox injection texts carry
 *  the bracketed `[Voice task vi-…]` prefix). */
export function queuedRecordCoversTask(
  records: PendingDispatchSnapshot[],
  taskId: string,
  now: number,
  maxAgeMs: number
): boolean {
  for (const rec of records) {
    const started = typeof rec.startedAt === 'string' ? Date.parse(rec.startedAt) : NaN;
    if (!Number.isFinite(started) || now - started >= maxAgeMs) continue;
    const text = typeof rec.userText === 'string' ? rec.userText : '';
    if (extractVoiceInboxTaskIds(text).includes(taskId)) return true;
  }
  return false;
}

// --- T1 activity signal: is the destination LANE alive and still draining? --

export interface QueuedDestinationGuard {
  /** Worker-pids registry snapshot (fetched once per pass; shared with the
   *  dead-dispatch arm). */
  registeredEntries: WorkerPidEntry[];
  areAliveFn: (pids: number[]) => Promise<Map<number, boolean>>;
  scanCmdlinesFn: (needle: string) => Promise<Array<{ pid: number; cmdline: string }>>;
  laneActiveMs: number;
}

export function blackboardLocksPath(): string {
  return join(paHome(), 'blackboard.json');
}

/** The blackboard lock fields the activity signal reads (extra tolerated). */
export interface BlackboardLockSnapshot {
  resource?: unknown;
  agent?: unknown;
  pid?: unknown;
  heartbeat?: unknown;
}

/** Reads the shared blackboard's active locks. Missing file → [] (no locks —
 *  the normal case for an idle install); unreadable/corrupt → [] + one warn
 *  (fail open: the guard can only fall back to today's replay behavior, it
 *  can never wedge the arm). */
export function readBlackboardLocksFile(path: string): BlackboardLockSnapshot[] {
  if (!existsSync(path)) return [];
  try {
    const parsed: unknown = JSON.parse(readFileSync(path, 'utf8'));
    const locks = (parsed as { active_locks?: unknown } | null)?.active_locks;
    if (!Array.isArray(locks)) return [];
    return locks.filter(
      (v): v is BlackboardLockSnapshot => typeof v === 'object' && v !== null && !Array.isArray(v)
    );
  } catch (err) {
    log('warn', MODULE, 'failed to read the blackboard lock file; failing open', {
      path,
      error: err instanceof Error ? err.message : String(err),
    });
    return [];
  }
}

/** Pure verdict: is the topic's lane lock (`topic-<key>` — held for the whole
 *  turn by the bot's processUpdate) present with a heartbeat fresher than
 *  `activeMs`? A held, freshly-renewed lock IS the bot leg's liveness signal:
 *  the head turn renews it every ~60 s, so a turn queued behind a busy lane
 *  sits under a live lock, while a crashed bot's row stops renewing and goes
 *  inert well inside the 5-min default window. */
export function freshLockCoversTopic(
  locks: BlackboardLockSnapshot[],
  topic: string,
  now: number,
  activeMs: number
): boolean {
  const want = `topic-${topic}`;
  for (const lock of locks) {
    if (lock.resource !== want) continue;
    const hb = typeof lock.heartbeat === 'string' ? Date.parse(lock.heartbeat) : NaN;
    if (!Number.isFinite(hb)) continue;
    if (now - hb < activeMs) return true;
  }
  return false;
}

/** Combined destination-queue verdict for one routed task (T1): TRUE when the
 *  destination still holds the turn (a covering queued record in the bot's
 *  pending-dispatches store) AND the destination LANE shows live activity. The two halves answer
 *  different questions and both must hold: the record proves "the turn was
 *  enqueued and not consumed"; the activity proves "the lane is alive and
 *  will still drain it" — a queued-behind-busy-lane task skips while a
 *  genuinely lost route (no record, or a dead lane with a stale leftover)
 *  replays. Read-only; every read fails open toward replay. */
export async function queuedDestinationCoversTask(
  topic: string,
  taskId: string,
  now: number,
  guard: QueuedDestinationGuard
): Promise<boolean> {
  // pwa turns live in the thread store, which this guard does not read.
  if (/^0_\d+$/.test(topic)) return false;
  if (!queuedRecordCoversTask(readPendingDispatchesFile(pendingDispatchesStorePath()), taskId, now, DEFAULT_PENDING_DISPATCH_MAX_AGE_MS)) {
    return false;
  }
  return freshLockCoversTopic(readBlackboardLocksFile(blackboardLocksPath()), topic, now, guard.laneActiveMs);
}

// --- T3: ask-freshness discriminator (open-bugs WP1fix, 2026-10-10) ---------

/** The task's NEWEST input_requests row (by created_at), read-only, own
 *  connection. `status` is undefined when the task has no ask; `createdAtMs`
 *  is the ask's own age anchor (the input_requests schema has NO expiry
 *  field, so the ask's TTL is its age — see DEFAULT_OPEN_ASK_TTL_MS).
 *
 *  The read ERRORS toward `{ status: 'pending', createdAtMs: NaN }`
 *  (fail-SAFE, deliberately asymmetric with the queue guards): an unreadable
 *  ledger means we cannot PROVE the ask is dead, and this arm's next step
 *  after the discriminator is the destructive one — expire-and-requeue
 *  (vi-3e9a25949d7f: five live operator cards expired by this arm, the task
 *  parked 11 days). A NaN age reads as "within any TTL" → skip. A ledger too
 *  broken to read would fail the requeue's own write anyway, so the skip is
 *  self-limiting, never a wedge. */
export function newestInputRequest(
  dbPath: string,
  tenantId: string,
  taskId: string
): { status: string | undefined; createdAtMs: number } {
  if (!existsSync(dbPath)) return { status: 'pending', createdAtMs: NaN };
  let db: Database.Database | undefined;
  try {
    db = openReadonly(dbPath);
    const row = db
      .prepare(
        `SELECT status, created_at FROM input_requests
         WHERE tenant_id = ? AND task_id = ?
         ORDER BY created_at DESC, rowid DESC
         LIMIT 1`
      )
      .get(tenantId, taskId) as { status?: string; created_at?: string } | undefined;
    return {
      status: row?.status ?? undefined,
      createdAtMs: row?.created_at !== undefined ? Date.parse(row.created_at) : NaN,
    };
  } catch (err) {
    log('warn', MODULE, 'failed to read input_requests for the ask-freshness guard; failing safe (treated as an open ask)', {
      taskId,
      error: err instanceof Error ? err.message : String(err),
    });
    return { status: 'pending', createdAtMs: NaN };
  } finally {
    try {
      db?.close();
    } catch {
      /* already closed or never opened */
    }
  }
}

/** The head prefix of the producer's rendered briefing block
 *  (conversation-briefing.ts `briefingHead`, python twin `_BRIEFING_HEAD` in
 *  route_task.py — both byte-pinned in vi's own suites). A literal here on
 *  purpose: the template itself is private to the producers; this file only
 *  scans for the stable prefix. The same literal lives in
 *  route-queue-drain.ts's released-steer arm — move the two together. */
const CONVERSATION_SO_FAR_HEAD = 'Conversation so far (';

/** WP3 (2026-10-19 context-block wave): the composed-entry gate's presence
 *  predicate — the FULL briefing head line for the task's OWN conversation
 *  id, including its trailing newline, over the composed text:
 *
 *  `Conversation so far \\(<own id>\\): \\d+ earlier turn\\(s\\), oldest first\\.\\n`
 *
 *  Never the bare literal: text merely QUOTING `Conversation so far (` (wrong
 *  or no id, or a wrong turn-count shape) is treated as ABSENT and the gate
 *  follows its own refuse/refresh semantics (WP2 verifier finding 1). NOTE
 *  (spec deviation, WP3 report): the WP3 brief specified a line-start anchor,
 *  but the producer renders the block INLINE after `] {request}. ` in
 *  TARGET_INJECTION_TEMPLATE — a `^` anchor refuses every REAL continuation
 *  (proven: FB1/FB3/FB4 red under the anchored form), so the anchor is
 *  relaxed to the full head line + its trailing newline. Python twin:
 *  `carries_own_briefing_head` in route_task.py; the drain's released-steer
 *  arm holds the third copy — move all three together. */
function carriesOwnBriefingHead(entryText: string, conversationId: string): boolean {
  const escape = (s: string): string => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  return new RegExp(
    `${escape(CONVERSATION_SO_FAR_HEAD)}${escape(conversationId)}\\): \\d+ earlier turn\\(s\\), oldest first\\.\\n`
  ).test(entryText);
}

/**
 * WP2 follow-up (2026-10-19): the briefing for a re-dispatched continuation,
 * composed the WP-2 way. Both re-dispatch composer sites (handleStaleRouted,
 * handleDeadDispatch) previously built the base from the VERBATIM request and
 * gated on CONVERSATION_BRIEFING_MIN (200) — a budget between 200 and the
 * builder's real floor passed the gate while `buildConversationBriefing`
 * still returned '', and a long unclamped request dropped the budget below
 * even that, re-dispatching a continuation with NO conversation block (the
 * vi-f297dc3cd5f6 incident shape). Now:
 *  - the gate keys on `conversationBriefingFloor` (never
 *    CONVERSATION_BRIEFING_MIN), so a passing gate always yields a block;
 *  - when the unclamped budget sits below the floor, the request is clamped
 *    exactly like `buildTargetInjectionTextWithBriefing` (word-boundary
 *    truncate + the task_request.py pointer), restoring the budget to the
 *    floor — a request whose briefing already fits is never truncated;
 *  - the degenerate corner (even the pointer cannot fit) degrades to '' and
 *    the composed-entry gate at the append site REFUSES the continuation
 *    loudly. The fallback composes without an attachments segment
 *    (attachments stay in the ledger), so route_task.py's
 *    attachments-degradation rung has nothing to drop here — the request
 *    degrades to the pointer instead, never the block.
 * This replicates the WP-2 clamp (brief-sanctioned) rather than calling
 * `buildTargetInjectionTextWithBriefing` so pa's tests keep driving the faked
 * producer seam and the block builder stays injectable.
 * `continuationHasHistory` mirrors route_task.py's continuation gate: the
 * briefed conversation has prior turns excluding this task — the only shape
 * the composed-entry gate may refuse on (a conversation root has none, and
 * its briefing legitimately renders '').
 */
function buildRedispatchBriefing(
  db: Database.Database,
  briefing: VoiceInboxBriefingModule,
  bridgeWriter: VoiceInboxBridgeWriterModule,
  task: Pick<
    StuckTaskRow,
    | 'task_id'
    | 'tenant_id'
    | 'conversation_id'
    | 'request_text'
    | 'device_os'
    | 'device_install'
    | 'device_timezone'
    | 'device_locale'
  >,
  reason: string,
  repoRoot: string,
  /** WP-7 (member-tenant leak fence): the task's tenant role — 'member'
   *  renders the pinned §3.2 requester frame + member wording in the
   *  re-dispatched injection text (an unwired caller would render the
   *  OPERATOR frame for a member task: the leak through replay). Resolved by
   *  the caller off `deps.tenantRoleFn` (fail-closed to member). */
  role: VoiceInboxTenantRole = 'operator'
): { entryText: string; continuationHasHistory: boolean } {
  const ledgerPath = briefing.ledgerPathOf(db);
  const render = (requestText: string, conversationBriefing: string): string =>
    bridgeWriter.buildTargetInjectionText({
      taskId: task.task_id,
      requestText,
      reason,
      repoRoot,
      conversationBriefing,
      device: deviceMetaOf(task),
      ...(role === 'member'
        ? { role, tenantId: task.tenant_id || '' }
        : {}),
    });
  const floor = briefing.conversationBriefingFloor(
    task.conversation_id,
    ledgerPath,
    role,
    task.tenant_id || ''
  );
  const rendered = render(task.request_text, '');
  let budget = briefing.briefingBudget(rendered.length);
  let requestText = task.request_text;
  if (budget < floor) {
    const pointer = briefing.steerRequestPointer(repoRoot, task.task_id);
    const keep =
      briefing.ROUTE_TEXT_MAX - floor - (rendered.length - requestText.length) - pointer.length - 1;
    if (keep < 1) {
      requestText = pointer;
    } else {
      let clamped = requestText.slice(0, keep).replace(/\s+$/, '');
      const cut = clamped.lastIndexOf(' ');
      if (cut > 0) clamped = clamped.slice(0, cut);
      requestText = clamped + ' ' + pointer;
    }
    budget = briefing.briefingBudget(render(requestText, '').length);
  }
  const conversationBriefing =
    budget >= floor
      ? briefing.buildConversationBriefing(db, task.tenant_id, {
          conversationId: task.conversation_id,
          excludeTaskId: task.task_id,
          ledgerPath,
          maxChars: budget,
          ...(role === 'member' ? { role } : {}),
        })
      : '';
  // The CLAMPED request is what gets delivered — the final render carries it,
  // never the verbatim original, or the clamp would recover the budget for a
  // text that is then thrown away (the delivered entry would re-overflow).
  const entryText = render(requestText, conversationBriefing);
  const continuationHasHistory =
    (
      db
        .prepare('SELECT COUNT(*) AS n FROM tasks WHERE tenant_id = ? AND conversation_id = ? AND task_id <> ?')
        .get(task.tenant_id, task.conversation_id, task.task_id) as { n: number }
    ).n > 0;
  return { entryText, continuationHasHistory };
}

async function handleStaleRouted(
  task: StuckTaskRow,
  now: number,
  repoRoot: string,
  ledgerPath: string,
  cfg: FallbackAppConfig,
  deps: Required<Pick<VoiceInboxFallbackDeps, 'loadVoiceInboxModules' | 'notifyFn' | 'fleetDispatchableFn' | 'laneStallFn' | 'topicEntriesFn' | 'tenantRoleFn' | 'bootTimeMs'>>,
  rerouteAlertAfter: number,
  rerouteMaxLaps: number,
  collapseLapCap: number,
  queueGuard: QueuedDestinationGuard,
  registeredEntries: WorkerPidEntry[],
  getProcessSnapshotFn: () => Promise<Map<number, ProcessRecord>>,
  startDeadlineMs: number
): Promise<boolean> {
  // WP-C dead-target guard (telegram-rehome wave, 2026-11-16) — at the arm's
  // HEAD, before the WP-7 lane gate, the live-thread guard and the
  // destination-queue guard, so every downstream gate evaluates the LIVE
  // successor target, never the dead key (incident vi-51d188bc3d73: the
  // fallback re-placed a telegram-stamped topic into route-queue.jsonl — a
  // transport with no consumer since the bot excision — every 5 min until
  // the lap cap parked it). Registry-read failure (a throw, or an empty
  // read — indistinguishable from missing/corrupt through the tolerant
  // parser) fails OPEN: no remap, no park; today's behavior stands.
  let topic: string | null = task.routed_to;
  let rePlacedFrom: string | undefined;
  if (topic && /^-?\d+_\d+$/.test(topic)) {
    let entries: TopicRegistryEntry[] | undefined;
    try {
      entries = deps.topicEntriesFn();
    } catch {
      entries = undefined;
    }
    if (entries !== undefined && entries.length > 0 && isDeadTopicKey(topic, entries)) {
      const successor = successorForDeadTopic(topic, entries);
      if (successor !== undefined) {
        logAction(task.task_id, 'reroute-replaced-dead-topic', { deadTopic: topic, successor });
        rePlacedFrom = topic;
        topic = successor;
      } else if (
        entries.some((e) => e.key === topic && (e.channel === 'telegram' || e.hidden === true))
      ) {
        // Dead ROW with NO successor: park+page NOW through the ONE shared park
        // path (payload {parked: true, laps}, per-task dedup family
        // voice-inbox-reroute-parked) instead of burning every lap into the
        // dead transport. laps = the standard consecutive-reroute count;
        // `collapse: false` — this is a dead-target park, not a
        // fleet-collapse deferral. A package/ledger fault skips the tick
        // (retry next pass) — it never degrades into a replay into the dead
        // key. Returns false like the calendar-cap park: the arm's pass is
        // accounted as skipped, never as a redispatch.
        let parkModules: VoiceInboxModules;
        try {
          parkModules = await deps.loadVoiceInboxModules(repoRoot);
        } catch (err) {
          logWarnAction(task.task_id, 'reroute-skipped-package-not-built', {
            reason: 'voice-inbox package is not built; skipping the dead-topic park until it is',
            error: err instanceof Error ? err.message : String(err),
          });
          return false;
        }
        let parkDb: Database.Database | undefined;
        try {
          parkDb = openLedgerForWrite(ledgerPath);
          const newest = newestTaskEvent(parkDb, task.tenant_id, task.task_id);
          if (newest?.kind === 'task.rerouted' && newest.payload.parked === true) {
            logAction(task.task_id, 'reroute-skipped-parked', { topic });
            return false;
          }
          const laps = countConsecutiveRerouteLaps(parkDb, task.tenant_id, task.task_id);
          // §3.9.6 (WP-8): this park writes routed_to too — a member task's
          // parked target must never be a foreign (operator) row, dead or
          // not, so the write passes the ownership floor first.
          topic = ownershipRetargetTopic(task, topic, cfg, deps.tenantRoleFn, deps.topicEntriesFn);
          await parkAndPageReroute(parkDb, parkModules.ledger, deps.notifyFn, task, topic, laps, false, deps.tenantRoleFn);
        } catch (err) {
          logAction(task.task_id, 'dead-topic-park-failed', {
            error: err instanceof Error ? err.message : String(err),
          });
        } finally {
          try {
            parkDb?.close();
          } catch {
            /* already closed or never opened */
          }
        }
        return false;
      }
      // else: dead only by the scope rule with NO registry row behind it (an
      // unregistered key) — fail-open to today's behavior: the park targets a
      // re-homed-but-unresolvable REAL row (SPEC §1's rule speaks of row
      // attributes); parking a key the registry does not know would strand
      // deliverable tasks.
    }
  }

  // WP-7 (dispatch-durability 2026-10-22): fallback lane gate — check if a lane record covers this task FIRST.
  // WP-2 (member-tenant leak fence, 2026-11-18): a member task's covering
  // records live in HER store file — derive the lane STORE key from
  // (routed_to, tenant_id, role) via the §3.1 helper. An operator role (or an
  // absent tenant id — the legacy/operator default) keeps the bare routing
  // key, byte-identical to HEAD. Non-routing topics keep the raw key (no
  // derivation ever suffixes them).
  let laneDecision: string | undefined;
  let laneStoreKey: string | undefined;
  if (topic && /^-?\d+_\d+$/.test(topic)) {
    laneStoreKey = laneStoreKeyFor(
      topic,
      task.tenant_id,
      task.tenant_id ? deps.tenantRoleFn(task.tenant_id) === 'operator' : false
    );
    const snapshot = await getProcessSnapshotFn();
    const lane = laneCoverDecision(laneStoreKey, readTopicThreadsFile(topicThreadsStorePath(laneStoreKey)), task.task_id, {
      nowMs: now,
      startDeadlineMs,
      entries: registeredEntries,
      snapshot,
    });
    laneDecision = lane.decision;
    if (lane.decision === 'lane-owned') {
      logAction(task.task_id, 'routed-skipped-lane-owned', {
        topic,
        recordId: lane.recordId,
        reason: 'a PWA lane record covers this task; the voice-inbox engine reconciles it',
      });
      return false;
    }
    if (lane.decision === 'lane-live') {
      logAction(task.task_id, 'routed-skipped-lane-live', {
        topic,
        recordId: lane.recordId,
        verdict: lane.verdict,
      });
      return false;
    }
    // lane-dead, lane-undecided, no-record fall through to today's path
  }

  // Live destination-thread guard (AI-221, 2026-09-23 double-delivery
  // incident): the ledger-only live-sibling guard in selectStuckTasks can't
  // see a thread-lane worker that hasn't stamped the ledger task row yet
  // (only its inner worker dispatch stamps `running`, possibly long after
  // route time) — so a live destination thread is invisible to that guard.
  // Check the bot's own thread store directly before EITHER replay path
  // below (the routing-retry delegation and the plain stale-routed replay
  // both re-inject into the same destination topic): a 'running' or
  // 'queued' record carrying this task id means a live destination thread
  // already has it, and re-injecting would double-deliver.
  if (topic) {
    // WP-2: same derived store key as the lane gate above — her covering
    // records, HER store. A non-routing topic (no derivation ran) stays raw.
    const threads = readTopicThreadsFile(topicThreadsStorePath(laneStoreKey ?? topic));
    if (laneDecision !== 'lane-dead' && liveThreadCoversTask(threads, task.task_id, now, DEFAULT_THREAD_LIVE_STALE_MS)) {
      logAction(task.task_id, 'reroute-skipped', {
        reason: 'a live destination thread already covers this task',
        topic,
      });
      return false;
    }
    // Destination-queue guard (T1, open-bugs WP1fix 2026-10-10; AI-339's
    // recorded fix direction applied to the queued-not-running class): the
    // thread guard above cannot see a turn queued in the bot's
    // pending-dispatches store or the pwa channel engine's lane queue —
    // neither carries a ledger row nor a thread record, so to the arm it was
    // indistinguishable from a route nothing ever consumed, and each
    // ~20-min lap ADDED another queued copy (vi-4e5f6a7b8c9d: 8 laps,
    // 3 h 20 m to pickup). Two conditions TOGETHER mean the destination
    // still holds the turn and will still drain it: a covering queued
    // record, AND the destination lane showing live activity (bot leg: the
    // topic blackboard lock held with a fresh heartbeat; pwa leg: a running
    // lane entry freshly claimed or OS-alive). The record alone proves
    // nothing — it anchors within seconds of this task's own updated_at, so
    // its AGE carries no liveness meaning (the verifier's F1); the lane's
    // ACTIVITY is the liveness signal.
    if (await queuedDestinationCoversTask(topic, task.task_id, now, queueGuard)) {
      logAction(task.task_id, 'routed-replay-skipped-queued-record', {
        reason: 'a queued destination record covers this task and its lane is alive (fresh lock heartbeat) — re-injecting would double-queue',
        topic,
      });
      return false;
    }
  }

  // Routing-retry placement (2026-09-16): a task the bot returned to its
  // routing thread's topic whose retry ALSO ended unrouted is placed through
  // the dead-dispatch arm's never-routed branch (same recheck, target, event
  // and failure path) — never replayed into the routing thread's topic.
  if (task.routed_to && voiceInboxRouteRetryPendingIds([task.task_id], ledgerPath).has(task.task_id)) {
    return handleDeadDispatch(
      {
        task_id: task.task_id,
        tenant_id: task.tenant_id,
        conversation_id: task.conversation_id,
        routed_to: task.routed_to,
        request_text: task.request_text,
        worker_dispatch_id: '',
        updated_at: task.updated_at,
        device_os: task.device_os,
        device_install: task.device_install,
        device_timezone: task.device_timezone,
        device_locale: task.device_locale,
      },
      now,
      repoRoot,
      ledgerPath,
      cfg,
      deps,
      rerouteAlertAfter,
      undefined,
      'routed'
    );
  }
  if (!topic || !/^-?\d+_\d+$/.test(topic)) {
    logAction(task.task_id, 'reroute-skipped', { reason: 'routed_to is missing or malformed', routedTo: task.routed_to });
    return false;
  }
  // Account-isolation W3 (WP-8, SPEC §3.9.6): the replay write's ownership
  // floor — BEFORE the target parses into the queue line, so the ledger row,
  // the injected line and every page's `Target topic` line all carry the
  // allowed topic (her inbox when the routed_to was a foreign area).
  topic = ownershipRetargetTopic(task, topic, cfg, deps.tenantRoleFn, deps.topicEntriesFn);
  const match = /^(-?\d+)_(\d+)$/.exec(topic)!;
  const chatId = Number(match[1]);
  const threadId = Number(match[2]);
  const minutes = ageMinutes(task.updated_at, now);
  const reason = `No helper picked this up for ${minutes} minutes, so it was placed here automatically`;

  const laneStall = laneStallFor(deps.laneStallFn, topic, now);
  if (laneStall) {
    logAction(task.task_id, 'reroute-deferred-lane-stalled', {
      reason: 'destination topic lane stalled recently — replay deferred, task stays routed, no reroute lap spent',
      topic,
      laneStage: laneStall.stage,
      laneStalledAt: laneStall.stalledAt,
    });
    return false;
  }

  // Fleet-wall gate (2026-09-21): re-injecting while every auto-dispatchable
  // worker is cooling just re-arms a dispatch that dies instantly — the
  // re-injection is DEFERRED (task stays `routed`, retried next tick), never
  // dropped. The kill/cleanup work above is unaffected; only the queue write
  // is gated.
  //
  // Collapse handling (WP-E, 2026-11-05 incident 1 — vi-b5c19b8d086e sat
  // `routed` 5.5 h through a total fleet collapse): a deferral never stamps
  // task.rerouted, so the calendar lap cap could never park the task and the
  // operator saw a frozen conversation with no notice for the whole outage.
  // During a collapse this arm therefore (a) writes ONE plain-language
  // task.progress marker per collapse episode, and (b) parks+pages at the
  // collapse lap cap (DEFAULT_COLLAPSE_LAP_CAP, default 2 consecutive
  // deferrals) through the same park path the calendar cap uses. A
  // dispatchable tick ends the episode (the memoized fleet wrapper resets it)
  // and the standard cap governs again.
  let fleetDispatchable = true;
  try {
    fleetDispatchable = await deps.fleetDispatchableFn();
  } catch {
    // Gate read failure — fail open to the replay (a gate that strands
    // placement on its own error is worse than a wasted re-injection).
  }
  if (!fleetDispatchable) {
    let collapseModules: VoiceInboxModules;
    try {
      collapseModules = await deps.loadVoiceInboxModules(repoRoot);
    } catch (err) {
      logWarnAction(task.task_id, 'reroute-skipped-package-not-built', {
        reason: 'voice-inbox package is not built; skipping the stale-routed replay until it is',
        error: err instanceof Error ? err.message : String(err),
      });
      return false;
    }
    let db: Database.Database | undefined;
    let deferrals = 0;
    try {
      db = openLedgerForWrite(ledgerPath);
      // The park holds while the parked event is NEWEST — same un-park rule
      // as the calendar cap below. Checked before the deferral is counted so
      // a parked task neither pages again nor accumulates collapse laps.
      const newest = newestTaskEvent(db, task.tenant_id, task.task_id);
      if (newest?.kind === 'task.rerouted' && newest.payload.parked === true) {
        logAction(task.task_id, 'reroute-skipped-parked', { topic });
        return false;
      }
      deferrals = noteCollapseDeferral(db, collapseModules.ledger, task);
      if (collapseLapCap > 0 && deferrals >= collapseLapCap) {
        await parkAndPageReroute(db, collapseModules.ledger, deps.notifyFn, task, topic, deferrals, true, deps.tenantRoleFn);
        return false;
      }
    } catch (err) {
      // Collapse bookkeeping failure — log and still defer exactly as before;
      // a marker or park fault must never turn a deferral into a re-injection.
      logAction(task.task_id, 'collapse-note-failed', { error: err instanceof Error ? err.message : String(err) });
      deferrals = 0;
    } finally {
      try {
        db?.close();
      } catch {
        /* already closed or never opened */
      }
    }
    logAction(task.task_id, 'reroute-deferred', {
      reason: 'no auto-dispatchable worker (fleet cooling/ineligible) — replay deferred, task stays routed',
      topic,
      ...(deferrals > 0 ? { collapseDeferral: deferrals } : {}),
    });
    return false;
  }

  // Fails open when the voice-inbox package has never been built (fresh
  // clone, CI, a worktree that never ran its build) — this dynamic import is
  // an environment precondition, not a per-task decision, so it gets its own
  // catch (never the generic per-task catch in the caller) with a dedicated
  // warn line naming the missing module. Never throws into catchup, never
  // retries in a tight loop: the next tick's stale-routed scan tries again.
  let modules: VoiceInboxModules;
  try {
    modules = await deps.loadVoiceInboxModules(repoRoot);
  } catch (err) {
    logWarnAction(task.task_id, 'reroute-skipped-package-not-built', {
      reason: 'voice-inbox package is not built; skipping the stale-routed replay until it is',
      error: err instanceof Error ? err.message : String(err),
    });
    return false;
  }
  const { ledger, bridgeWriter, briefing } = modules;

  let entryText: string | undefined;
  let continuationHasHistory = false;
  let db: Database.Database | undefined;
  try {
    db = openLedgerForWrite(ledgerPath);
    // Bounded-noise stuck-placement alert: count PRIOR re-routes (before this
    // replay adds its own event); past the threshold, notify the operator
    // BEFORE re-injecting. The notify is in its own try/catch and the replay
    // ALWAYS proceeds — an alert failure must never block a delivery that
    // would otherwise land (same rule as the briefing failure below).
    const rerouteCount = countReroutes(db, task.tenant_id, task.task_id);
    // Reroute lap cap (2026-09-24 7-lap incident): the replay above is a
    // closed loop — it stamps task.rerouted, the task stays routed, and the
    // scan re-selects it stale 20 min later — so an unclaimed task was
    // re-injected 7+ times in 25 min with nothing bounding it. A "lap" is a
    // task.rerouted newer than the newest OTHER-kind event (consecutive
    // system replays since the last external touch). Two checks, in order:
    //  1. Newest event is the parked task.rerouted -> the park holds, skip
    //     outright (no event, no page — the one park page already fired).
    //  2. laps >= cap -> park: ONE real task.rerouted carrying
    //     { parked: true, laps } plus ONE error page (dedup owns repeat
    //     suppression), then stop — no appendRouteEntry.
    // The un-park rule lives in check 1's ordering: park holds only while the
    // parked event is NEWEST. A manual reroute (task.rerouted without parked)
    // or any other-kind event lifts it — and since the manual reroute IS the
    // one re-injection the lift buys, a still-at-cap task re-parks WITHOUT
    // injecting. Both checks sit inside this open-ledger block so the parked
    // probe, the lap count and the parked transition share one connection.
    const newest = newestTaskEvent(db, task.tenant_id, task.task_id);
    if (newest?.kind === 'task.rerouted' && newest.payload.parked === true) {
      logAction(task.task_id, 'reroute-skipped-parked', { topic });
      return false;
    }
    const laps = countConsecutiveRerouteLaps(db, task.tenant_id, task.task_id);
    if (rerouteMaxLaps > 0 && laps >= rerouteMaxLaps) {
      await parkAndPageReroute(db, ledger, deps.notifyFn, task, topic, laps, false, deps.tenantRoleFn);
      return false;
    }
    if (rerouteAlertAfter > 0 && rerouteCount >= rerouteAlertAfter) {
      try {
        const createdAt = readCreatedAt(db, task.tenant_id, task.task_id) ?? task.updated_at;
        await deps.notifyFn(
          `Voice-inbox task stuck: ${task.task_id}`,
          `Re-sent ${rerouteCount} times, still no helper picked it up — flagging for attention ` +
            `(age ${ageMinutes(createdAt, now)} min).\n` +
            `Target topic: ${topic}\n` +
            `Request: ${excerptOf(operatorFacingRequest(task.tenant_id ? deps.tenantRoleFn(task.tenant_id) : 'operator', task.task_id, task.request_text))}\n` +
            `Re-injecting now; if this keeps repeating, check worker fleet health.`,
          { dedupKey: 'voice-inbox-stuck', dedupInstance: task.task_id, severity: 'warn' }
        );
      } catch (err) {
        logWarnAction(task.task_id, 'stuck-alert-failed', {
          error: err instanceof Error ? err.message : String(err),
        });
      }
    }
    // WP-1 (2026-11-14 recovery-fixes wave, 00:13–00:33Z incident): a
    // `routed` row whose worker_dispatch_id is NULL/empty used to have NO page
    // in this arm — the threshold alert above fires only at rerouteAlertAfter
    // re-routes, and during the incident the row sat dispatch-less ~20 min
    // with nothing paging the operator. On a RECOVERY ATTEMPT (this replay's
    // commit — every skip/deferred pass above returns before reaching here), a
    // row that is still dispatch-less AND still `routed` at page time (fresh
    // read on the open connection, not the scan snapshot) pages through the
    // EXISTING stuck family (`voice-inbox-stuck` — never a new family; the
    // census collapses instances at read time). The dedup instance reuses the
    // lap count this replay is about to add to (`attempt-<laps>`, read
    // pre-increment exactly like rerouteCount above) — ONE page per recovery
    // attempt, never once per 5-min pass; a row that leaves `routed` stops
    // paging, and one that comes back selects again on a later lap and pages
    // again. Notify failure is isolated (same rule as the threshold alert
    // above): the replay always proceeds.
    const stillRouted =
      (
        db
          .prepare('SELECT state FROM tasks WHERE tenant_id = ? AND task_id = ?')
          .get(task.tenant_id, task.task_id) as { state: string } | undefined
      )?.state === 'routed';
    if (!task.worker_dispatch_id && stillRouted) {
      try {
        await deps.notifyFn(
          `Voice-inbox request waiting: ${task.task_id}`,
          `A request has been waiting about ${minutes} minutes without starting — ` +
            `nothing has picked it up yet.\n` +
            `Target topic: ${topic}\n` +
            `Request: ${excerptOf(operatorFacingRequest(task.tenant_id ? deps.tenantRoleFn(task.tenant_id) : 'operator', task.task_id, task.request_text))}\n` +
            `It is being sent again now; if nothing picks it up, it parks for your attention.`,
          { dedupKey: 'voice-inbox-stuck', dedupInstance: `${task.task_id}:attempt-${laps}`, severity: 'warn' }
        );
      } catch (err) {
        logWarnAction(task.task_id, 'routed-stale-page-failed', {
          error: err instanceof Error ? err.message : String(err),
        });
      }
    }
    ledger.transitionTask(db, task.tenant_id, task.task_id, 'routed', {
      eventKind: 'task.rerouted',
      routedTo: topic,
      routingReason: reason,
      eventPayload: { from: rePlacedFrom ?? topic, to: topic, reason },
    });
    // A briefing failure must never abort a replay that would otherwise
    // deliver (§6.3 E32) — its own try/catch, db still open, transitionTask
    // already committed. WP2 2026-10-19: the compose is the WP-2 clamp
    // (floor-keyed, long request clamped to the pointer) and it renders the
    // FINAL entry text, plus the continuation-history probe the composed-
    // entry gate below keys on.
    try {
      const composed = buildRedispatchBriefing(
        db, briefing, bridgeWriter, task, reason, repoRoot,
        task.tenant_id ? deps.tenantRoleFn(task.tenant_id) : 'operator');
      entryText = composed.entryText;
      continuationHasHistory = composed.continuationHasHistory;
    } catch (err) {
      logAction(task.task_id, 'briefing-skipped', { error: err instanceof Error ? err.message : String(err) });
    }
  } catch (err) {
    logAction(task.task_id, 'reroute-failed', { error: err instanceof Error ? err.message : String(err) });
    return false;
  } finally {
    try {
      db?.close();
    } catch {
      /* already closed or never opened */
    }
  }

  if (entryText === undefined) {
    // The composer itself threw (a briefing FAILURE, not an empty briefing):
    // E32 — fall back to the plain unbriefed render so a delivery that would
    // otherwise land still does; the composed-entry gate below still refuses
    // a CONTINUATION whose text carries no block.
    entryText = bridgeWriter.buildTargetInjectionText({
      taskId: task.task_id,
      requestText: task.request_text,
      reason,
      repoRoot,
      device: deviceMetaOf(task),
      // WP-7 (member-tenant leak fence): the replay path is role-conditional.
      ...(task.tenant_id && deps.tenantRoleFn(task.tenant_id) === 'member'
        ? { role: 'member' as const, tenantId: task.tenant_id }
        : {}),
    });
  }

  // WP2 2026-10-19 composed-entry gate: a re-delivery that CONTINUES a
  // conversation must carry the briefing block. If the composed text still
  // lacks it (briefing build failed, or the degenerate corner left no room),
  // do NOT silently send it contextless — that shape IS the 2026-10-19
  // cross-thread misdirection. WP3: presence = a full head line for the
  // task's OWN conversation id (carriesOwnBriefingHead), never the bare
  // literal. Surface = the fallback's existing ladder: ONE
  // error page (id-free family key + per-task dedupInstance), the task left
  // routed, the next pass retries composition; if it keeps failing, the
  // existing reroute lap cap parks and pages
  // (voice-inbox-reroute-parked). The transition above already landed, so
  // the retry loop is live either way.
  if (continuationHasHistory && !carriesOwnBriefingHead(entryText, task.conversation_id)) {
    logAction(task.task_id, 'reroute-refused-contextless', {
      topic,
      reason: 'the composed continuation re-delivery carries no Conversation-so-far block — refusing to deliver it contextless; the task stays routed',
    });
    try {
      await deps.notifyFn(
        `Voice-inbox continuation re-dispatch refused: ${task.task_id}`,
        `Rebuilt this reply's delivery after its conversation moved, so nothing was lost — but its ` +
          `conversation context could not be attached, so it was not sent that way (a contextless ` +
          `follow-up is how the 2026-10-19 cross-thread misdirection happened).\n` +
          `Target topic: ${topic}\n` +
          `Request: ${excerptOf(operatorFacingRequest(task.tenant_id ? deps.tenantRoleFn(task.tenant_id) : 'operator', task.task_id, task.request_text))}\n` +
          `The task stays routed and this retries automatically; if it keeps failing it parks for your attention.`,
        { dedupKey: 'voice-inbox-briefing-missing', dedupInstance: task.task_id, severity: 'error' }
      );
    } catch (err) {
      logWarnAction(task.task_id, 'briefing-missing-alert-failed', {
        error: err instanceof Error ? err.message : String(err),
      });
    }
    return false;
  }
  // Reboot-once note (2026-11-29 incident, wave 2): this replay re-injects the
  // LEDGER row's ORIGINAL request text, so "Restart the machine" can arrive
  // AFTER the reboot it caused (the arm-(c) shape: a session-less dead record
  // is dropped by vi's restart adoption and re-delivered here, one server
  // generation later). When the task predates the machine's current boot and
  // the text does not already carry a note, ONE line is appended: the reboot
  // fact + the one-shot guard. Placement is deliberately AFTER the composed-
  // entry gate — appending a tail line cannot remove the briefing head line
  // the gate keys on, and a refused (never-delivered) entry is not decorated.
  // No reboot, or a text that already carries the note → entryText stays
  // byte-identical to the pre-wave-2 render.
  if (rebootAppliesSince(task.created_at, deps.bootTimeMs) && !entryText.includes(REBOOT_DONE_MARKER)) {
    entryText = `${entryText}\n${rebootNote(deps.bootTimeMs)} ${ONE_SHOT_GUARD}`;
  }
  const capture = rebuildCapture(task.task_id, ledgerPath);
  try {
    await bridgeWriter.appendRouteEntry(routeQueuePath(), {
      taskId: task.task_id,
      tenantId: task.tenant_id,
      chatId,
      threadId,
      text: entryText,
    });
  } catch (err) {
    // State + event already landed (matches routes.ts's own rerouteHandler
    // tolerance for a lost append: visible, re-routable next tick).
    logAction(task.task_id, 'reroute-append-failed', { error: err instanceof Error ? err.message : String(err) });
    return true;
  }

  logAction(task.task_id, 'reroute', {
    topic,
    ageMinutes: minutes,
    steerMode: capture.steerMode,
    queueHadTaskLine: capture.queueHadTaskLine,
    ...(rePlacedFrom !== undefined ? { rePlacedFrom } : {}),
  });
  if (STEER_REBUILD_MODES.has(capture.steerMode ?? '')) {
    logWarnAction(task.task_id, 'reroute-replaced-steer-with-plain', { topic, steerMode: capture.steerMode, queueHadTaskLine: capture.queueHadTaskLine, arm: 'stale-routed' });
  }
  return true;
}

/** Default for VoiceInboxFallbackDeps.liveDispatchIdsFn: ids of every dispatch the
 *  observation layer reports live (pid alive + dispatch file fresh). */
async function defaultLiveDispatchIds(): Promise<Set<string>> {
  return new Set((await readLiveDispatches()).map((d) => d.dispatchId));
}

/** WP-N (2026-11-06 AI-221 false-reroute incident): task ids a LIVE detached
 *  run is serving, from the async-work registry — readLiveAsyncWork rows
 *  filtered to live rows whose state token is still in-flight and that name
 *  a task. Twin of the bot's own resume sweep (thread-executor.ts
 *  defaultReadLiveTrackedTaskIds; pa never imports the bot, so the 3-line
 *  filter is mirrored here — keep the two in step). Pure over the rows so
 *  tests drive it without the filesystem. */
export function liveTrackedTaskIdsOf(rows: readonly AsyncWorkRow[]): Set<string> {
  const ids = new Set<string>();
  for (const row of rows ?? []) {
    if (row.live && ['started', 'running', 'blocked'].includes(row.state) && row.taskId) {
      ids.add(row.taskId);
    }
  }
  return ids;
}

/** Default for VoiceInboxFallbackDeps.liveTrackedTaskIdsFn: the ONE async-work
 *  registry view (readLiveAsyncWork) through the WP-N filter. No catch here —
 *  the fetch site owns fail-open (same shape as defaultLiveDispatchIds). */
async function defaultLiveTrackedTaskIds(): Promise<Set<string>> {
  return liveTrackedTaskIdsOf(await readLiveAsyncWork());
}

/** t-31 fix 1 (2026-09-13) + t-32 fix 2 (2026-09-13): OS-truth evidence for ONE
 *  dispatch, returned as the set of pids that are ALIVE on this machine. Empty
 *  set = no live process found = the only basis on which the dead-dispatch arm
 *  may conclude "dead". Two prongs, in fixed order:
 *   1. Registry pids resolved against the OS: the worker-pids entries matching
 *      this dispatch id contribute their wrapper pid plus every recorded
 *      descendant (the wrapper can die while the real CLI child lives —
 *      worker-pids.ts's own doc), and process-tree's snapshot answers alive/dead.
 *      A registry entry alone is a HINT: a registry that can silently lose or
 *      outlive its entries (bot restarts) must never be load-bearing here.
 *   2. Command-line scan by dispatch id, reached ONLY when prong 1 found
 *      nothing alive: scan the snapshot's command lines for the dispatch id
 *      itself — catches the live-but-unregistered process. On POSIX the shared
 *      snapshot carries no command lines, so prong 2 finds no scan evidence
 *      there (a miss is never positive evidence of death — an empty set is the
 *      correct "no evidence" answer). On Windows the dispatch id is env-only
 *      (PA_WORKER_DISPATCH_ID, in no command line), so prong 2 is inert in
 *      production today — kept correct-by-construction, NOT "fixed" (t-31
 *      residual, operator-acknowledged).
 *  A dispatch id is 12 hex chars; a substring hit inside an unrelated longer id
 *  is astronomically unlikely and the design pins the scan to the id as-is.
 *  Pure decision over injected reads: no logging, no policy, no kills. The
 *  returned set IS the kill-before-replay target set, so the alive decision and
 *  the kill collection cannot drift apart. */
export async function collectDispatchAliveTargets(
  dispatchId: string,
  registeredEntries: WorkerPidEntry[],
  areProcessesAliveFn: (pids: number[]) => Promise<Map<number, boolean>>,
  scanCommandLines: (needle: string) => Promise<Array<{ pid: number; cmdline: string }>>
): Promise<Set<number>> {
  const targets = new Set<number>();
  if (!dispatchId) return targets;
  const candidates = new Set<number>();
  for (const entry of registeredEntries) {
    if (entry.dispatchId !== dispatchId) continue;
    candidates.add(entry.pid);
    for (const pid of entry.descendants ?? []) candidates.add(pid);
  }
  if (candidates.size > 0) {
    const aliveByPid = await areProcessesAliveFn([...candidates]);
    for (const [pid, alive] of aliveByPid) {
      if (alive) targets.add(pid);
    }
    if (targets.size > 0) return targets;
  }
  const matches = await scanCommandLines(dispatchId);
  for (const match of matches) targets.add(match.pid);
  return targets;
}

/** Boolean wrapper over collectDispatchAliveTargets — the t-31 fix-1 API,
 *  unchanged in meaning: true iff at least one live process backs this
 *  dispatch. Kept exported (pa/CLAUDE.md documents it) so the alive DECISION
 *  and the kill TARGET collection stay one implementation. */
export async function isDispatchAliveOnMachine(
  dispatchId: string,
  registeredEntries: WorkerPidEntry[],
  areProcessesAliveFn: (pids: number[]) => Promise<Map<number, boolean>>,
  scanCommandLines: (needle: string) => Promise<Array<{ pid: number; cmdline: string }>>
): Promise<boolean> {
  const targets = await collectDispatchAliveTargets(
    dispatchId,
    registeredEntries,
    areProcessesAliveFn,
    scanCommandLines
  );
  return targets.size > 0;
}

/** Age of the freshest executor heartbeat among registry entries for ONE
 *  dispatch, in ms — undefined when no entry carries a heartbeatAt (no
 *  registry entry, pre-change entry file, or stat failure): the caller
 *  treats undefined as stale. */
export function freshestSupervisionAgeMs(
  dispatchId: string,
  registeredEntries: WorkerPidEntry[],
  now: number
): number | undefined {
  let freshest: number | undefined;
  for (const entry of registeredEntries) {
    if (entry.dispatchId !== dispatchId) continue;
    if (typeof entry.heartbeatAt !== 'number' || !Number.isFinite(entry.heartbeatAt)) continue;
    const age = now - entry.heartbeatAt;
    if (freshest === undefined || age < freshest) freshest = age;
  }
  return freshest;
}

/** One kill attempt's outcome. `attempted` = at least one live target was found
 *  and kill attempts were issued; `allDead` = every target confirmed dead after
 *  the attempts (vacuously true when nothing was alive). */
interface KillAttempt {
  attempted: boolean;
  allDead: boolean;
  killedPids: number[];
  survivors: number[];
}

/** t-32 fix 2: the pa-side mirror of /stop's kill mechanism, for ONE dispatch.
 *  Kills every alive target (wrapper + descendants — D5), logs heartbeat age
 *  and the pid list, then re-checks. Registry entries are removed ONLY on a
 *  confirmed-clean kill (D4): a surviving pid must keep its registry evidence
 *  so the next pass can find and re-kill it — removing it earlier would let the
 *  next pass judge the (still-alive) dispatch dead and double-dispatch around
 *  the survivor. All failures are isolated per pid / per entry; the recheck is
 *  the only call allowed to throw (into the caller's per-candidate catch —
 *  kills issued + unknown liveness must never lead to a replay). */
async function attemptKillBeforeReplay(
  task: RunningDispatchRow,
  aliveTargets: Set<number>,
  registeredEntries: WorkerPidEntry[],
  now: number,
  deps: Required<Pick<VoiceInboxFallbackDeps, 'areProcessesAliveFn' | 'killProcessFn' | 'removeWorkerPidFn'>>
): Promise<KillAttempt> {
  if (aliveTargets.size === 0) {
    return { attempted: false, allDead: true, killedPids: [], survivors: [] };
  }
  const targets = [...aliveTargets].sort((a, b) => a - b);
  logAction(task.task_id, 'kill-before-replay', {
    dispatchId: task.worker_dispatch_id,
    heartbeatAgeMinutes: ageMinutes(task.updated_at, now),
    killTargets: targets,
  });
  const killedPids: number[] = [];
  for (const pid of targets) {
    try {
      deps.killProcessFn(pid);
      killedPids.push(pid);
    } catch (err) {
      logWarnAction(task.task_id, 'kill-error', {
        pid,
        error: err instanceof Error ? err.message : String(err),
      });
    }
  }
  const after = await deps.areProcessesAliveFn(targets);
  const survivors = targets.filter((pid) => after.get(pid) === true);
  if (survivors.length > 0) {
    // Deliberately NO entry removal here (D4). Safe direction on a stale read:
    // a fresh kill read as a survivor only delays the replay to the next pass.
    logAction(task.task_id, 'kill-incomplete', { survivors, killedPids });
    return { attempted: true, allDead: false, killedPids, survivors };
  }
  for (const entry of registeredEntries) {
    if (entry.dispatchId !== task.worker_dispatch_id) continue;
    try {
      await deps.removeWorkerPidFn(entry.pid);
    } catch (err) {
      logWarnAction(task.task_id, 'registry-remove-error', {
        pid: entry.pid,
        error: err instanceof Error ? err.message : String(err),
      });
    }
  }
  logAction(task.task_id, 'kill-complete', { killedPids });
  return { attempted: true, allDead: true, killedPids, survivors: [] };
}

/** Never-routed placement's honest end: no deterministic target exists, so
 *  the task fails with NEVER_ROUTED_FAILED_REASON and one pa-alerts page
 *  instead of hanging open. Same live recheck as the placement (fail-closed):
 *  only a task still in the expected state and routed_to — and, for a
 *  routing-retry task, still carrying VOICE_ROUTE_RETRY_REASON — is failed. */
async function failNeverRoutedTask(
  task: RunningDispatchRow,
  repoRoot: string,
  ledgerPath: string,
  deps: Required<Pick<VoiceInboxFallbackDeps, 'loadVoiceInboxModules' | 'notifyFn'>>,
  expected: { state: string; routedTo: string | null; retried: boolean },
  // Account-isolation W3 (WP-8, Q2/S15): no deps.tenantRoleFn in this helper's
  // Pick — the caller hands the role reader down (the ONE added parameter) and
  // the page quotes the request through operatorFacingRequest.
  tenantRoleFn: (tenantId: string) => VoiceInboxTenantRole
): Promise<boolean> {
  let modules: VoiceInboxModules;
  try {
    modules = await deps.loadVoiceInboxModules(repoRoot);
  } catch (err) {
    logWarnAction(task.task_id, `${expected.state === 'awaiting_input' ? 'awaiting' : 'running'}-skipped-package-not-built`, {
      reason: 'voice-inbox package is not built; skipping the never-routed failure until it is',
      error: err instanceof Error ? err.message : String(err),
    });
    return false;
  }
  let db: Database.Database | undefined;
  try {
    db = openLedgerForWrite(ledgerPath);
    const current = db
      .prepare('SELECT state, routed_to, routing_reason FROM tasks WHERE tenant_id = ? AND task_id = ?')
      .get(task.tenant_id, task.task_id) as
      | { state: string; routed_to: string | null; routing_reason: string | null }
      | undefined;
    if (
      !current ||
      current.state !== expected.state ||
      (current.routed_to ?? null) !== expected.routedTo ||
      (expected.retried && current.routing_reason !== VOICE_ROUTE_RETRY_REASON)
    ) {
      logAction(task.task_id, 'never-routed-fail-skipped', {
        state: current?.state ?? 'row-vanished',
        routedTo: current?.routed_to ?? null,
      });
      return false;
    }
    modules.ledger.transitionTask(db, task.tenant_id, task.task_id, 'failed', {
      eventKind: 'task.failed',
      eventPayload: { reason: NEVER_ROUTED_FAILED_REASON },
    });
  } catch (err) {
    logAction(task.task_id, 'never-routed-fail-failed', { error: err instanceof Error ? err.message : String(err) });
    return false;
  } finally {
    try {
      db?.close();
    } catch {
      /* already closed or never opened */
    }
  }
  try {
    await deps.notifyFn(
      `Voice-inbox request could not be placed: ${task.task_id}`,
      `A request stopped in the inbox without being routed, and no fallback target is configured ` +
        `(voice_inbox.inbox_topic, voice_inbox_fallback.keyword_topics, PA_VOICE_INBOX_FALLBACK_DEFAULT_TOPIC). ` +
        `It was marked failed.\nRequest: ${excerptOf(operatorFacingRequest(task.tenant_id ? tenantRoleFn(task.tenant_id) : 'operator', task.task_id, task.request_text))}`,
      { dedupKey: 'voice-inbox-never-routed-failed', dedupInstance: task.task_id, severity: 'warn' }
    );
  } catch (err) {
    logWarnAction(task.task_id, 'never-routed-alert-failed', {
      error: err instanceof Error ? err.message : String(err),
    });
  }
  logAction(task.task_id, 'never-routed-failed', {});
  return true;
}

/** AI-221 fallback extension (C4/C5): a `running` task whose dispatch shows NO
 *  live process on the machine (t-31 fix 1: decided by `isDispatchAliveOnMachine`
 *  — registry pids against the OS snapshot plus a command-line scan — never by
 *  registry membership alone, which bot restarts turned into a silent
 *  never-replayed drop) has nothing left driving it — its
 *  spawner is gone and no future orphan-reap cycle will ever revive it, so
 *  it replays the SAME mechanism as a stale-routed task
 *  (transitionTask + appendRouteEntry). `voiceInboxRunningWithDispatch`'s own
 *  `worker_dispatch_id IS NOT NULL AND != ''` clause (C4) is what keeps this
 *  from ever seeing the broker's own standing auth tasks — this function
 *  only ever runs on a row that already carries a real dispatch id. */
async function handleDeadDispatch(
  task: RunningDispatchRow,
  now: number,
  repoRoot: string,
  ledgerPath: string,
  cfg: FallbackAppConfig,
  deps: Required<Pick<VoiceInboxFallbackDeps, 'loadVoiceInboxModules' | 'notifyFn' | 'fleetDispatchableFn' | 'laneStallFn' | 'topicEntriesFn' | 'tenantRoleFn' | 'bootTimeMs'>>,
  rerouteAlertAfter: number,
  kill?: { killedPids: number[] },
  expectedState: 'running' | 'routed' | 'awaiting_input' = 'running'
): Promise<boolean> {
  // WP-2 (2026-09-22): the awaiting_input dead-dispatch class reuses this whole
  // path. Its log-action names carry the awaiting- prefix so the ledger of one
  // tick's log lines distinguishes which candidate class fired; 'routed' (the
  // routing-retry caller) keeps the historical running- names.
  const lp = expectedState === 'awaiting_input' ? 'awaiting' : 'running';
  // Never-routed placement (2026-09-16, vi-d79c09c5eb37): an inbox routing
  // run moved the task to running (task_telemetry.py stamps its dispatch) and
  // ended without route_task.py, so routed_to is NULL. There is no topic to
  // replay to — the task is placed ONCE, as a first routing, to the received
  // arm's deterministic target over the already-legal running -> routed edge.
  // routed_to is never cleared afterwards, so this branch cannot recur.
  // Routing-retry placement (2026-09-16): the bot returned this task to its
  // routing thread's topic once (routing_reason = VOICE_ROUTE_RETRY_REASON) and
  // that retry ALSO ended unrouted — placed like a never-routed task, never
  // replayed into the routing thread's topic.
  const retried = !!task.routed_to && voiceInboxRouteRetryPendingIds([task.task_id], ledgerPath).has(task.task_id);
  const neverRouted = !task.routed_to || retried;
  let topic: string | null = task.routed_to;
  if (neverRouted) {
    // Member gates (2026-11-23, item 3): a member's never-routed task is never
    // placed by the operator's keyword pins or configured default — it goes to
    // her inbox lane (tenant role fails closed to member).
    const memberTask = task.tenant_id ? deps.tenantRoleFn(task.tenant_id) !== 'operator' : false;
    const target = memberTask
      ? (cfg.inboxTopic ? { topic: cfg.inboxTopic, basis: 'override' as const } : undefined)
      : resolveTargetDetailed(task.request_text, cfg);
    if (!target) {
      return failNeverRoutedTask(task, repoRoot, ledgerPath, deps, {
        state: expectedState,
        routedTo: task.routed_to,
        retried,
      }, deps.tenantRoleFn);
    }
    topic = target.topic;
  }
  if (!topic || !/^-?\d+_\d+$/.test(topic)) {
    logAction(task.task_id, `${lp}-skipped`, { reason: 'routed_to is missing or malformed', routedTo: task.routed_to });
    return false;
  }
  // WP-C dead-target guard (telegram-rehome wave, 2026-11-16) — same rule as
  // handleStaleRouted's head guard, applied to the SETTLED target whatever
  // seam produced it: the routed_to replay key AND the never-routed
  // placement's resolveTargetDetailed result (new work never lands on a dead
  // key). Fail-open on a registry read throw/empty-read, same as there; a
  // dead target with no successor parks+pages immediately through the ONE
  // shared park path (running/awaiting -> routed is the already-legal replay
  // edge this arm itself uses).
  let rePlacedFrom: string | undefined;
  {
    let entries: TopicRegistryEntry[] | undefined;
    try {
      entries = deps.topicEntriesFn();
    } catch {
      entries = undefined;
    }
    if (entries !== undefined && entries.length > 0 && isDeadTopicKey(topic, entries)) {
      const successor = successorForDeadTopic(topic, entries);
      if (successor !== undefined) {
        logAction(task.task_id, `${lp}-replaced-dead-topic`, { deadTopic: topic, successor });
        rePlacedFrom = topic;
        topic = successor;
      } else if (
        entries.some((e) => e.key === topic && (e.channel === 'telegram' || e.hidden === true))
      ) {
        // Dead ROW with NO successor: park+page immediately through the ONE
        // shared park path (running/awaiting -> routed is the already-legal
        // replay edge this arm itself uses). An unregistered key — dead only
        // by the scope rule, no row behind it — fails open to today's
        // behavior (never park a key the registry does not know).
        let parkModules: VoiceInboxModules;
        try {
          parkModules = await deps.loadVoiceInboxModules(repoRoot);
        } catch (err) {
          logWarnAction(task.task_id, `${lp}-skipped-package-not-built`, {
            reason: 'voice-inbox package is not built; skipping the dead-topic park until it is',
            error: err instanceof Error ? err.message : String(err),
          });
          return false;
        }
        let parkDb: Database.Database | undefined;
        try {
          parkDb = openLedgerForWrite(ledgerPath);
          const newest = newestTaskEvent(parkDb, task.tenant_id, task.task_id);
          if (newest?.kind === 'task.rerouted' && newest.payload.parked === true) {
            logAction(task.task_id, `${lp}-skipped-parked`, { topic });
            return false;
          }
          const laps = countConsecutiveRerouteLaps(parkDb, task.tenant_id, task.task_id);
          // §3.9.6 (WP-8): this park writes routed_to too — a member task's
          // parked target must never be a foreign (operator) row, dead or
          // not, so the write passes the ownership floor first.
          topic = ownershipRetargetTopic(task, topic, cfg, deps.tenantRoleFn, deps.topicEntriesFn);
          await parkAndPageReroute(parkDb, parkModules.ledger, deps.notifyFn, task, topic, laps, false, deps.tenantRoleFn);
        } catch (err) {
          logAction(task.task_id, 'dead-topic-park-failed', {
            error: err instanceof Error ? err.message : String(err),
          });
        } finally {
          try {
            parkDb?.close();
          } catch {
            /* already closed or never opened */
          }
        }
        return false;
      }
    }
  }
  // Account-isolation W3 (WP-8, SPEC §3.9.6): the replay/placement write's
  // ownership floor — BEFORE the target parses into the queue line, so the
  // ledger row, the injected line and every page's `Target topic` line all
  // carry the allowed topic. An operator task routed to a MEMBER row (owner
  // mismatch the other way) floors to the configured inbox by the same rule.
  topic = ownershipRetargetTopic(task, topic, cfg, deps.tenantRoleFn, deps.topicEntriesFn);
  const match = /^(-?\d+)_(\d+)$/.exec(topic)!;
  const chatId = Number(match[1]);
  const threadId = Number(match[2]);
  const minutes = ageMinutes(task.updated_at, now);
  // AI-221 (2026-09-14): the kill path previously wrote "no live worker
  // process" over a 15-process live tree — the mislabel misdirected the
  // operator report. Killed vs never-alive now carry distinct reasons; the
  // trailing guidance is byte-identical on both branches. An awaiting_input
  // replay names the ask expiry instead — its pending input request can never
  // be answered once the dispatch is dead (2026-09-22).
  const reason = neverRouted
    ? `Nothing was passed on for ${minutes} minutes, so it was placed here automatically`
    : expectedState === 'awaiting_input'
      ? `Re-sent after ${minutes} minutes waiting for input with no helper process left running for its dispatch (AI-221) — its pending question was expired by this requeue; the helper asks again if the question still stands`
      : ((kill !== undefined
        ? `Re-sent after the previous run's helper processes were killed — no progress for ${minutes} minutes and no live helper run for its dispatch (AI-221)`
        : `Re-sent after ${minutes} minutes running with no live helper process for its dispatch (AI-221)`) +
      ' — if a prior pass of this task left a yes/no confirmation pending in chat, claim the task and raise the app card with task_input.py (kind confirm); never gate the decision in chat');

  const laneStall = laneStallFor(deps.laneStallFn, topic, now);
  if (laneStall) {
    logAction(task.task_id, `${lp}-replay-deferred-lane-stalled`, {
      reason: 'destination topic lane stalled recently — replay deferred, task stays queued',
      topic,
      laneStage: laneStall.stage,
      laneStalledAt: laneStall.stalledAt,
    });
    return false;
  }

  // Fleet-wall gate (2026-09-21, same rule as handleStaleRouted): during an
  // all-cooling worker window this replay re-injected into a queue whose only
  // consumer dies on dispatch — observed amplifying the 2026-09-19 outage
  // (the job re-armed the dead pool every 5 min). Deferring leaves the task
  // queued in its current state; the next tick replays it once a worker is
  // dispatchable again. Gate AFTER neverRouted resolution: the
  // failNeverRoutedTask path above is a placement failure, not a dispatch.
  try {
    if (!(await deps.fleetDispatchableFn())) {
      // Collapse deferral (WP-E, 2026-11-05): write the once-per-episode
      // plain-language progress marker so a collapse is visible on the task
      // the operator is watching, then defer exactly as before. The marker is
      // a NON-TRANSITIONAL task.progress via the ledger's own appendEvent —
      // legal from `running` and `awaiting_input` alike (the state never
      // changes). A package-not-built or marker fault never changes the
      // deferral; the park+page ladder lives on the stale-routed arm only
      // (this arm has no lap accounting), so the collapse cap does not apply
      // here.
      try {
        const collapseModules = await deps.loadVoiceInboxModules(repoRoot);
        let collapseDb: Database.Database | undefined;
        try {
          collapseDb = openLedgerForWrite(ledgerPath);
          noteCollapseDeferral(collapseDb, collapseModules.ledger, task);
        } finally {
          try {
            collapseDb?.close();
          } catch {
            /* already closed or never opened */
          }
        }
      } catch (err) {
        logWarnAction(task.task_id, `${lp}-collapse-progress-failed`, {
          error: err instanceof Error ? err.message : String(err),
        });
      }
      logAction(task.task_id, `${lp}-replay-deferred`, {
        reason: 'no auto-dispatchable worker (fleet cooling/ineligible) — replay deferred, task stays queued',
        topic,
      });
      return false;
    }
  } catch {
    // Fail open to the replay on a gate read fault. (A fault INSIDE the
    // collapse note above is caught at its own level and never reaches here —
    // the gate answer itself is already false by then.)
  }

  // Same environment-precondition catch as handleStaleRouted: the
  // voice-inbox package not being built is an infra fault, not a per-task
  // decision, so it gets its own catch with a dedicated warn line.
  let modules: VoiceInboxModules;
  try {
    modules = await deps.loadVoiceInboxModules(repoRoot);
  } catch (err) {
    logWarnAction(task.task_id, `${lp}-skipped-package-not-built`, {
      reason: 'voice-inbox package is not built; skipping the dead-dispatch replay until it is',
      error: err instanceof Error ? err.message : String(err),
    });
    return false;
  }
  const { ledger, bridgeWriter, briefing } = modules;

  let entryText: string | undefined;
  let continuationHasHistory = false;
  // The row's created_at, for the reboot-once rule below. RunningDispatchRow
  // deliberately does not select created_at (the selector-widening note on
  // readCreatedAt), so it is read off the ALREADY-OPEN handle inside the try —
  // the db is closed by the time the note is appended. An undefined read (a
  // vanished row) simply reads as "the reboot does not apply".
  let taskCreatedAt: string | undefined;
  let db: Database.Database | undefined;
  try {
    db = openLedgerForWrite(ledgerPath);
    // t-32 fix 2: a task that already reached a terminal state is never redone.
    // Single-row re-read on the ALREADY-OPEN write connection, as late as
    // possible before the write (same live-recheck idiom as the typed action's raced recheck
    // above): between voiceInboxRunningWithDispatch's scan and this moment the
    // task can finish through its own worker's late telemetry, and a replay
    // would redo finished work. Deliberately fail-CLOSED — a read error throws
    // into the catch below and skips this tick's replay. This is the opposite
    // of voiceInboxTerminalTaskIds's fail-open contract, which serves the bot's
    // non-blocking lookups and is wrong for gating a destructive redo (D3).
    // A vanished row skips too: there is nothing left to re-dispatch.
    const current = db
      .prepare('SELECT state, routed_to, routing_reason FROM tasks WHERE tenant_id = ? AND task_id = ?')
      .get(task.tenant_id, task.task_id) as
      | { state: string; routed_to: string | null; routing_reason: string | null }
      | undefined;
    if (!current || VOICE_INBOX_TERMINAL_STATES.has(current.state)) {
      logAction(task.task_id, `${lp}-skip-terminal`, {
        state: current?.state ?? 'row-vanished',
      });
      return false;
    }
    // Universal state recheck (2026-09-22, WP-2): whatever the sweep selected
    // this row as, it must still BE that at write time — an awaiting task that
    // just moved to running (a late answer) must not be replayed as
    // awaiting_input, and a running task that moved must not be replayed as
    // running. The awaiting class spells it awaiting-skip-state-moved; the
    // running/routed classes get the new replay- name (they never had one).
    if (current.state !== expectedState) {
      logAction(task.task_id, expectedState === 'awaiting_input' ? 'awaiting-skip-state-moved' : 'replay-skip-state-moved', { expected: expectedState, actual: current.state });
      return false;
    }
    // A never-routed (or routing-retry) task that anyone moved since the scan
    // is theirs: someone routed it (the operator's reroute endpoint, or the
    // retry run's own route_task.py), or a worker picked it up (state
    // changed) — transitionTask's COALESCE would otherwise overwrite that
    // routing with this job's generic target.
    if (
      neverRouted &&
      (current.state !== expectedState ||
        (current.routed_to ?? null) !== (task.routed_to ?? null) ||
        (retried && current.routing_reason !== VOICE_ROUTE_RETRY_REASON))
    ) {
      logAction(task.task_id, 'running-skip-routed-meanwhile', { routedTo: current.routed_to, state: current.state });
      return false;
    }
    // Bounded-noise stuck-placement alert: count PRIOR re-routes (before this
    // replay adds its own event); past the threshold, notify the operator
    // BEFORE re-injecting. The notify is in its own try/catch and the replay
    // ALWAYS proceeds — an alert failure must never block a delivery that
    // would otherwise land (same rule as the briefing failure below).
    const rerouteCount = countReroutes(db, task.tenant_id, task.task_id);
    taskCreatedAt = readCreatedAt(db, task.tenant_id, task.task_id);
    if (rerouteAlertAfter > 0 && rerouteCount >= rerouteAlertAfter) {
      try {
        const createdAt = readCreatedAt(db, task.tenant_id, task.task_id) ?? task.updated_at;
        await deps.notifyFn(
          `Voice-inbox task stuck: ${task.task_id}`,
          `Re-sent ${rerouteCount} times, still no helper picked it up — flagging for attention ` +
            `(age ${ageMinutes(createdAt, now)} min).\n` +
            `Target topic: ${topic}\n` +
            `Request: ${excerptOf(operatorFacingRequest(task.tenant_id ? deps.tenantRoleFn(task.tenant_id) : 'operator', task.task_id, task.request_text))}\n` +
            `Re-injecting now; if this keeps repeating, check worker fleet health.`,
          { dedupKey: 'voice-inbox-stuck', dedupInstance: task.task_id, severity: 'warn' }
        );
      } catch (err) {
        logWarnAction(task.task_id, 'stuck-alert-failed', {
          error: err instanceof Error ? err.message : String(err),
        });
      }
    }
    // No thread post (operator directive 2026-10-15: "the thread should never
    // be updated for stuff like this"). Until then a re-dispatch posted a
    // system line into the target thread (t-32 fix 3, reworded 2026-10-14);
    // internal recovery is plumbing, not conversation. The replay is recorded
    // in the ledger (task.rerouted event + the log line below) and reaches the
    // fresh worker through the injected `reason`; a stuck loop still pages
    // pa-alerts via the stuck alert above.
    ledger.transitionTask(db, task.tenant_id, task.task_id, 'routed', neverRouted && !retried
      ? {
          eventKind: 'task.routed',
          routedTo: topic,
          routingReason: reason,
          eventPayload: { routed_to: topic, reason },
        }
      : {
          eventKind: 'task.rerouted',
          routedTo: topic,
          routingReason: reason,
          eventPayload: { from: task.routed_to ?? topic, to: topic, reason },
        });
    // A briefing failure must never abort a replay that would otherwise
    // deliver (§6.3 E33, mirroring E32). `RunningDispatchRow` now selects
    // `conversation_id` (pa/src/lib/voice-inbox-ledger.ts, E34 fix closing
    // the gap the WP-3 report flagged) — read the same way handleStaleRouted
    // reads it off StuckTaskRow, no defensive cast needed. WP2 2026-10-19:
    // the compose is the WP-2 clamp (floor-keyed, long request clamped to
    // the pointer) and it renders the FINAL entry text, plus the
    // continuation-history probe the composed-entry gate below keys on.
    try {
      const composed = buildRedispatchBriefing(
        db, briefing, bridgeWriter, task, reason, repoRoot,
        task.tenant_id ? deps.tenantRoleFn(task.tenant_id) : 'operator');
      entryText = composed.entryText;
      continuationHasHistory = composed.continuationHasHistory;
    } catch (err) {
      logAction(task.task_id, 'briefing-skipped', { error: err instanceof Error ? err.message : String(err) });
    }
  } catch (err) {
    logAction(task.task_id, `${lp}-reroute-failed`, { error: err instanceof Error ? err.message : String(err) });
    return false;
  } finally {
    try {
      db?.close();
    } catch {
      /* already closed or never opened */
    }
  }

  if (entryText === undefined) {
    // The composer itself threw (a briefing FAILURE, not an empty briefing):
    // E33 — fall back to the plain unbriefed render; the composed-entry gate
    // below still refuses a CONTINUATION whose text carries no block.
    entryText = bridgeWriter.buildTargetInjectionText({
      taskId: task.task_id,
      requestText: task.request_text,
      reason,
      repoRoot,
      device: deviceMetaOf(task),
      // WP-7 (member-tenant leak fence): the replay path is role-conditional.
      ...(task.tenant_id && deps.tenantRoleFn(task.tenant_id) === 'member'
        ? { role: 'member' as const, tenantId: task.tenant_id }
        : {}),
    });
  }

  // WP2 2026-10-19 composed-entry gate — same contract as handleStaleRouted's:
  // a re-dispatch that CONTINUES a conversation must carry the block, or it is
  // refused (ONE error page, task stays routed for the retry/lap-cap ladder),
  // never silently sent contextless. WP3: presence = the task's OWN
  // conversation head line, never the bare literal.
  if (continuationHasHistory && !carriesOwnBriefingHead(entryText, task.conversation_id)) {
    logAction(task.task_id, `${lp}-refused-contextless`, {
      topic,
      reason: 'the composed continuation re-delivery carries no Conversation-so-far block — refusing to deliver it contextless; the task stays routed',
    });
    try {
      await deps.notifyFn(
        `Voice-inbox continuation re-dispatch refused: ${task.task_id}`,
        `Rebuilt this reply's delivery after its conversation moved, so nothing was lost — but its ` +
          `conversation context could not be attached, so it was not sent that way (a contextless ` +
          `follow-up is how the 2026-10-19 cross-thread misdirection happened).\n` +
          `Target topic: ${topic}\n` +
          `Request: ${excerptOf(operatorFacingRequest(task.tenant_id ? deps.tenantRoleFn(task.tenant_id) : 'operator', task.task_id, task.request_text))}\n` +
          `The task stays routed and this retries automatically; if it keeps failing it parks for your attention.`,
        { dedupKey: 'voice-inbox-briefing-missing', dedupInstance: task.task_id, severity: 'error' }
      );
    } catch (err) {
      logWarnAction(task.task_id, 'briefing-missing-alert-failed', {
        error: err instanceof Error ? err.message : String(err),
      });
    }
    return false;
  }
  // Reboot-once note (2026-11-29 incident, wave 2) — same rule and placement
  // as handleStaleRouted's, on the dead-dispatch replay: the task's created_at
  // (read off the open handle above) predating the boot means the ORIGINAL
  // request this row re-injects may itself have been the restart request, so
  // ONE note line is appended unless the text already carries one. No reboot,
  // or a carried note → entryText stays byte-identical to the pre-wave-2
  // render.
  if (rebootAppliesSince(taskCreatedAt, deps.bootTimeMs) && !entryText.includes(REBOOT_DONE_MARKER)) {
    entryText = `${entryText}\n${rebootNote(deps.bootTimeMs)} ${ONE_SHOT_GUARD}`;
  }
  const capture = rebuildCapture(task.task_id, ledgerPath);
  try {
    await bridgeWriter.appendRouteEntry(routeQueuePath(), {
      taskId: task.task_id,
      tenantId: task.tenant_id,
      chatId,
      threadId,
      text: entryText,
    });
  } catch (err) {
    // State + event already landed (matches handleStaleRouted's own
    // tolerance for a lost append: visible, re-routable next tick).
    logAction(task.task_id, `${lp}-reroute-append-failed`, { error: err instanceof Error ? err.message : String(err) });
    return true;
  }

  logAction(task.task_id, neverRouted ? 'never-routed-placed' : `${lp}-reroute`, {
    topic,
    ageMinutes: minutes,
    dispatchId: task.worker_dispatch_id,
    ...(retried ? { retried: true } : {}),
    steerMode: capture.steerMode,
    queueHadTaskLine: capture.queueHadTaskLine,
    ...(rePlacedFrom !== undefined ? { rePlacedFrom } : {}),
  });
  // A never-routed task had no steer line to lose, so only the routed path warns.
  if (!neverRouted && STEER_REBUILD_MODES.has(capture.steerMode ?? '')) {
    logWarnAction(task.task_id, 'reroute-replaced-steer-with-plain', { topic, steerMode: capture.steerMode, queueHadTaskLine: capture.queueHadTaskLine, arm: 'dead-dispatch' });
  }
  return true;
}

// --- job entry point ----------------------------------------------------------

export async function runVoiceInboxFallback(
  ctx: MaintenanceJobContext,
  deps: VoiceInboxFallbackDeps = {}
): Promise<MaintenanceJobResult> {
  const nowFn = deps.nowFn ?? (() => ctx.now);
  const now = nowFn();
  const repoRootFn = deps.repoRootFn ?? (() => repoRootFromModule(__filename));
  const ledgerPathFn = deps.ledgerPathFn ?? voiceInboxLedgerPath;
  const readConfigFn = deps.readConfigFn ?? readFallbackAppConfig;
  const runScript = deps.runScript ?? defaultRunScript;
  const loadVoiceInboxModules = deps.loadVoiceInboxModules ?? defaultLoadVoiceInboxModules;
  const loadSecretsFn = deps.loadSecretsFn ?? loadSecrets;
  const findAudioFileFn = deps.findAudioFileFn ?? findAudioFile;
  const fileSizeFn = deps.fileSizeFn ?? fileSize;
  const listWorkerPidsFn = deps.listWorkerPidsFn ?? listWorkerPids;
  const killProcessFn = deps.killProcessFn ?? killProcessTree;
  const removeWorkerPidFn = deps.removeWorkerPidFn ?? removeWorkerPid;
  const notifyFn = deps.notifyFn ?? notifyUser;
  // WP-C dead-target guard: one fresh tolerant registry read per arm
  // invocation (never memoized — a re-home can apply mid-pass and the
  // successor must be visible on the next lap).
  const topicEntriesFn: NonNullable<VoiceInboxFallbackDeps['topicEntriesFn']> =
    deps.topicEntriesFn ?? (() => readTopicRegistry());
  // WP-2 (member-tenant leak fence, 2026-11-18): the lane gates derive the
  // lane STORE key from (routed_to, tenant_id, role) — the default resolves
  // the role fail-closed over the job's own ledger path (the pa-side seam in
  // voice-inbox-ledger.ts, cache-first across passes).
  const tenantRoleFn: NonNullable<VoiceInboxFallbackDeps['tenantRoleFn']> =
    deps.tenantRoleFn ?? ((tenantId: string) => voiceInboxTenantRole(ledgerPathFn(), tenantId));
  // Reboot-once (2026-11-29 incident, wave 2): ONE boot instant per pass —
  // the OS value in production (deps.bootTimeMs undefined), the injected one
  // in tests — so every replay arm in this pass reasons about the same boot.
  const bootTimeMs = deps.bootTimeMs ?? machineBootTimeMs();
  const claimFn = deps.claimFn ?? acquireTranscribeClaim;
  const typedRouteFn = deps.typedRouteFn ?? defaultTypedRouteFn(runScript);
  // One fleet answer per job tick: the cooldown snapshot is the same for every
  // task in this pass, and memoizing keeps an outage tick to ONE config+ledger
  // read instead of one per candidate.
  let fleetAnswer: Promise<boolean> | undefined;
  const fleetDispatchableFn: NonNullable<VoiceInboxFallbackDeps['fleetDispatchableFn']> = () => {
    if (!fleetAnswer) {
      fleetAnswer = (deps.fleetDispatchableFn ?? defaultFleetDispatchable)().then((dispatchable) => {
        // A dispatchable tick ENDS the collapse episode (WP-E): the next
        // collapse mints a fresh token, so each episode gets one new progress
        // line per task and the collapse lap counter starts at zero.
        if (dispatchable) resetCollapseEpisodeForTest();
        return dispatchable;
      });
    }
    return fleetAnswer;
  };
  const laneStallHoldMs = envCount('PA_VOICE_INBOX_FALLBACK_LANE_STALL_HOLD_MS', DEFAULT_LANE_STALL_HOLD_MS);
  let laneHealth: TopicLaneHealth | undefined;
  const laneStallFn: NonNullable<VoiceInboxFallbackDeps['laneStallFn']> =
    deps.laneStallFn ??
    ((topic, nowMs) => {
      if (laneStallHoldMs <= 0) return undefined;
      laneHealth ??= readTopicLaneHealth();
      return activeLaneStall(laneHealth, topic, nowMs, laneStallHoldMs);
    });

  const ledgerPath = ledgerPathFn();
  const transcribingStaleMs = envMs('PA_VOICE_INBOX_FALLBACK_TRANSCRIBING_STALE_MS', DEFAULT_TRANSCRIBING_STALE_MS);
  const routedStaleMs = envMs('PA_VOICE_INBOX_FALLBACK_ROUTED_STALE_MS', DEFAULT_ROUTED_STALE_MS);
  const receivedStaleMs = envMs('PA_VOICE_INBOX_FALLBACK_RECEIVED_STALE_MS', DEFAULT_RECEIVED_STALE_MS);
  const runningStaleMs = envMs('PA_VOICE_INBOX_FALLBACK_RUNNING_STALE_MS', DEFAULT_RUNNING_DEAD_DISPATCH_STALE_MS);
  const awaitingStaleMs = envMs('PA_VOICE_INBOX_FALLBACK_AWAITING_STALE_MS', DEFAULT_AWAITING_DEAD_DISPATCH_STALE_MS);
  // WP-C (2026-09-25): the scan pre-filter drops to the fresh window — a
  // verifiably OS-dead dispatch must be replayed in minutes, not after 20.
  // The 20-min values above remain the ALIVE-BUT-SILENT / unverifiable-death
  // threshold, enforced per-candidate in the loop below.
  const deadFreshMs = envMs('PA_VOICE_INBOX_FALLBACK_DEAD_FRESH_MS', DEFAULT_DEAD_DISPATCH_FRESH_MS);
  const supervisionStaleMs = envMs('PA_VOICE_INBOX_FALLBACK_SUPERVISION_STALE_MS', DEFAULT_SUPERVISION_STALE_MS);
  const rerouteAlertAfter = envCount('PA_VOICE_INBOX_FALLBACK_REROUTE_ALERT_AFTER', DEFAULT_REROUTE_ALERT_AFTER);
  const rerouteMaxLaps = envCount('PA_VOICE_INBOX_FALLBACK_REROUTE_MAX_LAPS', DEFAULT_REROUTE_MAX_LAPS);
  // WP-E collapse lap cap: 0 is a REAL value (collapse cap off — parking then
  // rides the standard cap alone), which is exactly envCount's semantics.
  const collapseLapCap = envCount('PA_VOICE_INBOX_FALLBACK_COLLAPSE_LAP_CAP', DEFAULT_COLLAPSE_LAP_CAP);
  const infraMaxAttempts = envCount('PA_VOICE_INBOX_FALLBACK_TRANSCRIBE_INFRA_ATTEMPTS', DEFAULT_TRANSCRIBE_INFRA_MAX_ATTEMPTS);
  const infraWindowMs = envMs('PA_VOICE_INBOX_FALLBACK_TRANSCRIBE_INFRA_WINDOW_MS', DEFAULT_TRANSCRIBE_INFRA_WINDOW_MS);
  // T1: how fresh the destination lane's activity signal must be for a
  // covering queued record to block the stale-routed replay.
  const laneActiveMs = envMs('PA_VOICE_INBOX_FALLBACK_LANE_ACTIVE_MS', DEFAULT_LANE_ACTIVE_MS);
  // T3: the open-ask TTL — hand-parsed, NOT envMs(): envMs maps 0 to the
  // default, and this knob needs 0 = unbounded (never expire a pending ask).
  const openAskTtlMs = (() => {
    const raw = process.env.PA_VOICE_INBOX_FALLBACK_OPEN_ASK_TTL_MS;
    if (raw === undefined || raw.trim() === '') return DEFAULT_OPEN_ASK_TTL_MS;
    const n = Number(raw.trim());
    if (!Number.isFinite(n) || n < 0) return DEFAULT_OPEN_ASK_TTL_MS;
    return Math.floor(n);
  })();

  // Delivery-DLQ coverage arm: unconditional since 2026-11-17 (the bot's
  // queue-drain `pwa-dlq` source no longer exists), so this pa-host job is the
  // only flusher. Runs after the job's passes on EVERY exit path (including
  // the no-candidates early return — the DLQ still needs draining when
  // nothing is stuck). Returns the delivered count; a flush fault is
  // logged and reads as 0, never thrown into the job result.
  const pwaDlqCoverage = async (): Promise<number> => {
    try {
      const flush = deps.flushDeliveryDlqFn ?? flushDeliveryDlq;
      const res = await flush();
      return res.delivered;
    } catch (err) {
      log('warn', MODULE, 'delivery-DLQ coverage arm failed; continuing', {
        error: err instanceof Error ? err.message : String(err),
      });
      return 0;
    }
  };

  const stuck = selectStuckTasks(ledgerPath, now, transcribingStaleMs, routedStaleMs, receivedStaleMs);
  const runningCutoff = new Date(now - deadFreshMs).toISOString();
  const runningCandidates = voiceInboxRunningWithDispatch(runningCutoff);
  const awaitingCutoff = new Date(now - deadFreshMs).toISOString();
  const awaitingCandidates = voiceInboxAwaitingWithDispatch(awaitingCutoff);
  // Orphaned-running class (2026-10-17 P1): the same fresh-window pre-filter —
  // a row whose lane record is provably closed is as dead as a
  // registry-confirmed dead dispatch and never waits for the 20-min backstop.
  const orphanedCandidates = selectRunningWithoutDispatch(ledgerPath, runningCutoff);

  if (stuck.length === 0 && runningCandidates.length === 0 && awaitingCandidates.length === 0 && orphanedCandidates.length === 0) {
    const detail: Record<string, unknown> = {
      transcribing: 0, received: 0, routed: 0, running: 0, awaiting: 0,
      examined: {}, skipped: {}, redispatched: {},
    };
    const pwaDlq = await pwaDlqCoverage();
    if (pwaDlq > 0) detail.pwaDlq = pwaDlq;
    return { touched: pwaDlq, detail };
  }

  const repoRoot = await repoRootFn();
  const transcribeFn: TranscribeFn =
    deps.transcribeFn ??
    ((audioPath, cloudOrder, env) => defaultTranscribe(audioPath, cloudOrder, env, repoRoot, runScript, DEFAULT_TRANSCRIBE_TIMEOUT_MS));

  let touched = 0;
  const counts = { transcribing: 0, received: 0, routed: 0, running: 0, awaiting: 0 };
  // 2026-10-17 P1 part 2: per-state examined/skipped/redispatched counts — a
  // zero-touch sweep that EXAMINED rows must be distinguishable from one that
  // saw nothing (the runner's lastDetail now persists this job's detail).
  const examined = { transcribing: 0, received: 0, routed: 0, running: 0, awaiting: 0 };
  const skippedCounts = { transcribing: 0, received: 0, routed: 0, running: 0, awaiting: 0 };
  const redispatched = { running: 0, awaiting: 0 };

  // T1 + the dead-dispatch arm share ONE worker-pids snapshot and ONE pair of
  // OS-truth read doubles per pass (fetched once, reused; hoisted from the
  // dead-dispatch section so the stale-routed queue guard can use them too).
  const registeredEntries = await listWorkerPidsFn();
  const areAliveFn = deps.areProcessesAliveFn ?? areProcessesAlive;
  const scanCmdlinesFn = deps.findProcessesByCommandLineFn ?? findProcessesByCommandLine;
  const liveDispatchIdsFn = deps.liveDispatchIdsFn ?? defaultLiveDispatchIds;
  // WP-N seam: the async-work registry read (the authoritative liveness source
  // for lane/resumed runs), fetched once per pass like the dispatch ids above.
  const liveTrackedTaskIdsFn = deps.liveTrackedTaskIdsFn ?? defaultLiveTrackedTaskIds;
  const queueGuard: QueuedDestinationGuard = {
    registeredEntries,
    areAliveFn,
    scanCmdlinesFn,
    laneActiveMs,
  };

  // WP-7: process snapshot for the lane gate (fetched once per pass, lazily)
  const getProcessSnapshotFn = deps.getProcessSnapshotFn ?? getProcessSnapshot;
  let processSnapshot: Map<number, ProcessRecord> | undefined;
  async function getProcessSnapshotOnce(): Promise<Map<number, ProcessRecord>> {
    if (processSnapshot !== undefined) return processSnapshot;
    try {
      processSnapshot = await getProcessSnapshotFn();
    } catch {
      processSnapshot = new Map();
    }
    return processSnapshot;
  }
  const startDeadlineMs = resolveWorkerStartDeadlineMs();

  for (const task of stuck) {
    bump(examined, task.state);
    try {
      let acted = false;
      if (task.state === 'transcribing') {
        const outcome = await transcribeVoiceInboxTask(
          task,
          { caller: 'voice-inbox-fallback', now, repoRoot, ledgerPath, infraMaxAttempts, infraWindowMs },
          { runScript, transcribeFn, loadSecretsFn, findAudioFileFn, fileSizeFn, loadVoiceInboxModules, notifyFn, claimFn }
        );
        acted = outcome.acted;
        if (acted) counts.transcribing += 1;
      } else if (task.state === 'received') {
        acted = await handleReceived(task, now, repoRoot, ledgerPath, readConfigFn(), { runScript, typedRouteFn });
        if (acted) counts.received += 1;
      } else if (task.state === 'routed') {
        acted = await handleStaleRouted(task, now, repoRoot, ledgerPath, readConfigFn(), { loadVoiceInboxModules, notifyFn, fleetDispatchableFn, laneStallFn, topicEntriesFn, tenantRoleFn, bootTimeMs }, rerouteAlertAfter, rerouteMaxLaps, collapseLapCap, queueGuard, registeredEntries, getProcessSnapshotOnce, startDeadlineMs);
        if (acted) counts.routed += 1;
      }
      if (acted) touched += 1;
      else bump(skippedCounts, task.state);
    } catch (err) {
      // Per-task isolation (the queue-drain per-source idiom): one task's
      // unexpected failure must never stop the rest of the batch.
      bump(skippedCounts, task.state);
      log('warn', MODULE, 'action failed for one task; continuing with the rest', {
        taskId: task.task_id,
        state: task.state,
        error: err instanceof Error ? err.message : String(err),
      });
    }
  }

  // WP-2 (2026-09-22): the awaiting_input dead-dispatch class rides the SAME
  // machinery — collectDispatchAliveTargets, attemptKillBeforeReplay,
  // handleDeadDispatch — with expectedState 'awaiting_input'. A stale awaiting
  // task whose dispatch is OS-dead is replayed to `routed`; transitionTask's
  // awaiting->non-running cleanup expires its pending asks (they can never be
  // answered once the worker is gone; the fresh dispatch re-asks what stands).
  const deadDispatchCandidates: Array<{
    task: RunningDispatchRow;
    expectedState: 'running' | 'awaiting_input';
    /** True for the orphaned-running class (worker_dispatch_id NULL/empty —
     *  selectRunningWithoutDispatch): decided by the lane-record verdict, not
     *  by the dispatch-id OS machinery. */
    orphaned: boolean;
  }> = [
    ...runningCandidates.map((task) => ({ task, expectedState: 'running' as const, orphaned: false })),
    ...awaitingCandidates.map((task) => ({ task, expectedState: 'awaiting_input' as const, orphaned: false })),
    ...orphanedCandidates.map((task) => ({ task, expectedState: 'running' as const, orphaned: true })),
  ];
  if (deadDispatchCandidates.length > 0) {
    // The worker-pids registry is a HINT (candidate pids + descendants); the
    // DECISION is OS truth (t-31 fix 1): a registered-but-dead pid must not
    // keep a task unserved forever, and an unregistered-but-alive worker must
    // not be double-dispatched. Fetched once per pass, not per-row (hoisted
    // above the stuck loop — the T1 queue guard shares this snapshot): the
    // registry read and the ONE OS snapshot both serve every candidate in
    // this tick (process-tree's 300ms TTL cache makes the second prong free).
    // Since t-32, an OS-alive dispatch is first kill-before-replay'd
    // (attemptKillBeforeReplay), not skipped.
    // Third liveness source (2026-10-15): the observation layer's live dispatches
    // (supervising pid alive + dispatch file fresh). Both prongs inside
    // collectDispatchAliveTargets are blind to a pwa-lane worker on Windows (no
    // worker-pids entry; dispatch id env-only), so a run quiet for 20+ min while
    // a long builder subagent works was declared dead, re-queued and the
    // operator saw a phantom stall. Read once per pass; a fault reads as none
    // live (today's behavior).
    let liveDispatchIds = new Set<string>();
    try {
      liveDispatchIds = await liveDispatchIdsFn();
    } catch (err) {
      log('warn', MODULE, 'failed to read live dispatches; failing open to the pid/registry prongs only', {
        error: err instanceof Error ? err.message : String(err),
      });
    }
    // WP-N (2026-11-06): the same fail-open fetch for the async-work registry —
    // a read fault must never wedge recovery (an unreadable registry reads as
    // "none tracked", today's behavior).
    let liveTrackedTaskIds = new Set<string>();
    try {
      liveTrackedTaskIds = await liveTrackedTaskIdsFn();
    } catch (err) {
      log('warn', MODULE, 'failed to read the async-work registry; failing open to the OS-truth prongs only', {
        error: err instanceof Error ? err.message : String(err),
      });
    }
    for (const { task, expectedState, orphaned } of deadDispatchCandidates) {
      const lp = expectedState === 'awaiting_input' ? 'awaiting' : 'running';
      // 2026-10-17 P1 part 1: every evaluated row gets ONE verdict line naming
      // the branch taken (redispatched | young-grace | cannot-verify-death |
      // other) — the vi-1932eb9b4919 sweep left server.log silent on a row it
      // should at least have examined. The detailed logAction lines below stay.
      const dispatchAgeMs = now - Date.parse(task.updated_at);
      let branch: 'redispatched' | 'young-grace' | 'cannot-verify-death' | 'other' = 'other';
      bump(examined, expectedState);
      try {
        // WP-7: fallback lane gate — check if a lane record covers this task FIRST.
        // Applies to all candidates with a parseable routed_to (all three classes).
        // WP-2 (member-tenant leak fence, 2026-11-18): the gate derives the
        // lane STORE key from (routed_to, tenant_id, role) — a member task's
        // covering records live in HER suffixed store file, never the
        // operator's `0_0.json`.
        const topic = task.routed_to;
        if (topic && /^-?\d+_\d+$/.test(topic)) {
          const storeKey = laneStoreKeyFor(
            topic,
            task.tenant_id,
            task.tenant_id ? tenantRoleFn(task.tenant_id) === 'operator' : false
          );
          const snapshot = await getProcessSnapshotOnce();
          const lane = laneCoverDecision(storeKey, readTopicThreadsFile(topicThreadsStorePath(storeKey)), task.task_id, {
            nowMs: now,
            startDeadlineMs,
            entries: registeredEntries,
            snapshot,
          });
          if (lane.decision === 'lane-owned') {
            logAction(task.task_id, `${lp}-skipped-lane-owned`, {
              topic,
              recordId: lane.recordId,
              reason: 'a PWA lane record covers this task; the voice-inbox engine reconciles it',
            });
            branch = 'other';
            continue;
          }
          if (lane.decision === 'lane-live') {
            // WP-E (2026-11-05 incident 2 — vi-55ef53e3e256 ran on a
            // spawn-failed devin dispatch for 2h17m while the sibling was
            // rerouted): a QUEUED covering record's liveness is evidence-free —
            // laneCoverDecision returns lane-live with no process check at all.
            // For a ROUTED task that is correct (the record will claim soon;
            // re-injecting would double-deliver), but this candidate carries a
            // dispatch id: the task was already dispatched and the ledger says
            // so. When OS truth shows NOTHING is driving that dispatch (no
            // live pid/descendant, no command-line hit, the observation
            // layer does not list it, and — WP-N 2026-11-06 — no live
            // detached run in the async-work registry serves the task) a
            // queued record is stale evidence of an
            // already-consumed claim — the veto is overridden and the
            // dead-dispatch path below decides (its own fresh window,
            // supervision check, kill-before-replay and state recheck all
            // still apply). A running-record cover keeps its veto: its
            // classifyLaneRun verdict already consults process evidence, and
            // the record could be mid-takeover on a NEWER dispatch. Fail-safe
            // on any OS-read fault: the veto stands.
            // WP-E2 (2026-11-05 wave-recheck issue 1): the override ALSO
            // requires the queued record's enqueue anchor to strictly predate
            // the dispatch stamp. A record anchored at-or-after the stamp is a
            // FRESH lane-watchdog re-queued turn (same voiceTaskId, will
            // itself deliver when the lane drains) — a replay beside it would
            // double-deliver, so the veto stands. Equal/missing stamps fail
            // safe: a stale task waits one more pass.
            let osOverridesLaneLive = false;
            if (
              lane.cover === 'queued' &&
              task.worker_dispatch_id &&
              queuedCoverPredatesDispatch(lane.coverAnchor, task.updated_at)
            ) {
              try {
                const overrideTargets = await collectDispatchAliveTargets(
                  task.worker_dispatch_id,
                  registeredEntries,
                  areAliveFn,
                  scanCmdlinesFn
                );
                osOverridesLaneLive =
                  overrideTargets.size === 0 &&
                  !liveDispatchIds.has(task.worker_dispatch_id) &&
                  // WP-N (2026-11-06): a live detached run serving the task is
                  // exactly the "something is driving it" evidence the
                  // override must respect — the queued-cover veto stands, the
                  // dead-dispatch path below never sees the row.
                  !liveTrackedTaskIds.has(task.task_id);
              } catch {
                osOverridesLaneLive = false;
              }
            }
            if (!osOverridesLaneLive) {
              logAction(task.task_id, `${lp}-skipped-lane-live`, {
                topic,
                recordId: lane.recordId,
                verdict: lane.verdict,
              });
              branch = 'other';
              continue;
            }
            logAction(task.task_id, `${lp}-lane-live-overridden`, {
              topic,
              recordId: lane.recordId,
              reason: 'the covering lane record is queued, but nothing on the machine is driving the task\'s dispatch — OS truth overrides the lane gate; the dead-dispatch path decides below',
              dispatchId: task.worker_dispatch_id,
            });
            // Deliberately NO __laneVerifiedDead flag here: the path below
            // re-derives liveness from the same OS evidence and applies its
            // own windows — this override only removes the lane veto.
          }
          if (lane.decision === 'lane-dead') {
            // laneVerifiedDead = true; continue down today's path where verifiableDead becomes verifiableDead || laneVerifiedDead
            // The 20-min young-grace no longer applies; kill-before-replay still runs for any live ledger-dispatch targets.
            // We set a flag on the task object to pass this through (using a Symbol to avoid collision).
            (task as any).__laneVerifiedDead = true;
            // Continue down to the existing logic, but note that verifiableDead should include this
          }
          // lane-undecided and no-record fall through to today's path unchanged
        }
        if (orphaned) {
          // Orphaned-running evidence rule (2026-10-17 P1): no dispatch id
          // means no OS process is keyed to this row, so liveness is decided
          // by the destination lane's own thread store — the engine's record
          // of the turn, ask-mirrored via voiceTaskIds. Live record → quiet,
          // not dead; NO record covering the task → death CANNOT be verified
          // (the auth broker's standing tasks have no lane turn at all and
          // must stay excluded); a record that covers the task and is NOT
          // live (terminal, or a stale crashed-leftover running record) is
          // the engine saying the turn ended — nothing is driving the row,
          // so it re-dispatches through the same converge arm the
          // dispatch-id class uses. The captured session, if any, is
          // deliberately not carried: decideLaneContinuation resumes a
          // captured session only for a NOT-DONE incumbent — a closed
          // (cancelled/done/failed) record spawns fresh by design (resume-all
          // doctrine, 2026-10-17), which is the correct recovery here.
          const topic = task.routed_to;
          if (!topic || !/^-?\d+_\d+$/.test(topic)) {
            logAction(task.task_id, `${lp}-skipped-cannot-verify`, {
              reason: 'no dispatch id and no routable topic — liveness cannot be verified',
              routedTo: task.routed_to,
            });
            branch = 'cannot-verify-death';
            continue;
          }
          // WP-2 (member-tenant leak fence, 2026-11-18): the coverage read
          // derives the lane STORE key from (routed_to, tenant_id, role) — a
          // member row's engine record sits in HER suffixed store file;
          // reading the bare routed_to would consult the operator's
          // `0_0.json`, find nothing of hers, and mark the death
          // unverifiable forever (the row never converges).
          const storeKey = laneStoreKeyFor(
            topic,
            task.tenant_id,
            task.tenant_id ? tenantRoleFn(task.tenant_id) === 'operator' : false
          );
          const threads = readTopicThreadsFile(topicThreadsStorePath(storeKey));
          if (liveThreadCoversTask(threads, task.task_id, now, DEFAULT_THREAD_LIVE_STALE_MS)) {
            logAction(task.task_id, `${lp}-skipped-live-lane-record`, {
              topic,
              reason: 'a live lane record covers this task (queued, or running with a fresh stamp) — quiet, not dead',
            });
            branch = 'other';
            continue;
          }
          const covered = threads.some(
            (t) => Array.isArray(t.voiceTaskIds) && t.voiceTaskIds.includes(task.task_id)
          );
          if (!covered) {
            logAction(task.task_id, `${lp}-skipped-cannot-verify`, {
              reason: 'no dispatch id and no lane record covers this task — liveness cannot be verified (standing auth tasks stay excluded)',
              topic,
            });
            branch = 'cannot-verify-death';
            continue;
          }
          const acted = await handleDeadDispatch(
            task,
            now,
            repoRoot,
            ledgerPath,
            readConfigFn(),
            { loadVoiceInboxModules, notifyFn, fleetDispatchableFn, laneStallFn, topicEntriesFn, tenantRoleFn, bootTimeMs },
            rerouteAlertAfter,
            undefined,
            expectedState
          );
          branch = acted ? 'redispatched' : 'other';
          if (acted) {
            if (expectedState === 'awaiting_input') counts.awaiting += 1;
            else counts.running += 1;
            touched += 1;
          }
          continue;
        }
        const aliveTargets = await collectDispatchAliveTargets(
          task.worker_dispatch_id,
          registeredEntries,
          areAliveFn,
          scanCmdlinesFn
        );
        // A dispatch the observation layer shows live is NOT dead: no kill, no
        // replay. Hang recovery stays with the executor's own idle/no-progress
        // ladder (same rule as the supervised-heartbeat skip below); when that
        // ladder kills the run the dispatch leaves the live set and the next
        // pass replays it.
        if (aliveTargets.size === 0 && task.worker_dispatch_id && liveDispatchIds.has(task.worker_dispatch_id)) {
          logAction(task.task_id, `${lp}-skipped-live-dispatch`, {
            dispatchId: task.worker_dispatch_id,
            reason: 'observation layer shows the dispatch live (supervising pid alive, dispatch file fresh) — quiet, not dead',
          });
          continue;
        }
        // WP-N (2026-11-06 AI-221 false-reroute incident): a live detached run
        // in the async-work registry IS the work continuing — the helper
        // dispatch legitimately ended (worker-pids entry removed at done(),
        // every OS prong empty) while the turn it delegated keeps building in
        // a `lane-*` registry row naming the task. Replaying here restarted
        // in-flight work every ~20-25 min (vi-f3f855d81f78: three reroutes at
        // 03:06/03:40/04:18Z while lane wp-a-summary-wall-guard carried
        // `running:vi-f3f855d81f78:…`; vi-1f4eeca9b85b rerouted 04:24Z while
        // lane-lane-logs carried `running:vi-1f4eeca9b85b:WP-1`). Checked
        // BEFORE the verifiable-dead shortcut below — a registry-cleaned
        // dispatch is OS-verifiably dead, and without this guard the 3-min
        // fresh window would replay fastest of all — and before the
        // kill-before-replay path: the detached lane run was spawned by the
        // helper and can sit in its recorded descendant pids, so a kill here
        // would murder live work. Genuinely-dead detection is untouched: no
        // registry row naming the task and every prong below behaves exactly
        // as before (the 2026-11-05 vi-55ef53e3e256 spawn-failed shape stays
        // detected — its reroute saved the operator 2h17m of a dead devin
        // dispatch, and nothing in that shape produces a lane row).
        if (liveTrackedTaskIds.has(task.task_id)) {
          logAction(task.task_id, `${lp}-skipped-live-tracked-run`, {
            reason: 'a live detached run in the async-work registry is serving this task — quiet, not dead',
          });
          continue;
        }
        // WP-C (2026-09-25 dead-run restart wave): the 20-min windows no longer
        // gate the whole arm — they protect only LIVE-BUT-QUIET runs
        // (kill-before-replay) and runs whose death is UNVERIFIABLE (no
        // registry evidence, or processes still alive). A dispatch the registry
        // still lists AND the OS confirms has nothing alive backing it has
        // nothing driving the task: it is replayed at the fresh window
        // (PA_VOICE_INBOX_FALLBACK_DEAD_FRESH_MS, default 3 min) — never wait
        // for the backstop when death is verifiable (operator directive
        // 2026-09-25). Placed BEFORE the supervision/kill logic so a fresh
        // unverifiable candidate never reaches either.
        const ageMs = now - Date.parse(task.updated_at);
        const hasRegistry = registeredEntries.some((e) => e.dispatchId === task.worker_dispatch_id);
        const laneVerifiedDead = (task as any).__laneVerifiedDead === true;
        const verifiableDead = aliveTargets.size === 0 && hasRegistry || laneVerifiedDead;
        // Ask-freshness discriminator (T3, open-bugs WP1fix 2026-10-10 RCA:
        // Mechanism A2). For an awaiting_input task, "no live worker process
        // and no registry entry" is the NORMAL state of a waiting ask — the
        // worker raises the card and ends its turn, and done() cleans the
        // registry. The old premise ("the ask can never be answered once the
        // dispatch is dead") was wrong: answerAndResume's steer path re-
        // resolves the lane from a parseable routed_to alone, so a pending
        // card stays answerable with the dispatch gone. The arm must not
        // expire-and-requeue (transitionTask's awaiting→routed cleanup
        // expires every pending ask) while the task's newest ask is itself
        // still pending AND within its card TTL — that is a LIVE operator
        // card (vi-3e9a25949d7f: five cards expired, none answered, parked
        // 11 days). The TTL bounds the skip (verifier F2: the gate removed
        // the last machine backstop for this class): an ask past
        // DEFAULT_OPEN_ASK_TTL_MS (7 days; the input_requests schema has no
        // expiry field, so the ask's age IS its TTL) no longer blocks, and
        // the arm converges the normal way — expire-and-requeue → lap-cap
        // park → page. openAskTtlMs 0 disables the bound (pure
        // never-expire). A NaN age (unreadable created_at, or the fail-safe
        // error path) reads as within-TTL → skip. Gated to
        // aliveTargets.size === 0 && !hasRegistry exactly: live processes
        // (kill-before-replay) and OS-verifiable-dead dispatches keep their
        // unchanged paths below.
        if (expectedState === 'awaiting_input' && aliveTargets.size === 0 && !hasRegistry) {
          const ask = newestInputRequest(ledgerPath, task.tenant_id, task.task_id);
          const askAgeMs = now - ask.createdAtMs;
          const askWithinTtl = openAskTtlMs === 0 || !Number.isFinite(askAgeMs) || askAgeMs < openAskTtlMs;
          if (ask.status === 'pending' && askWithinTtl) {
            logAction(task.task_id, 'awaiting-skipped-open-ask', {
              reason: 'the newest input_request is still pending and within its card TTL — a live operator card is never expired by the fallback',
              dispatchId: task.worker_dispatch_id,
              ...(Number.isFinite(askAgeMs) ? { askAgeSeconds: Math.round(askAgeMs / 1000) } : {}),
            });
            continue;
          }
        }
        // Per-branch bound: each class keeps its OWN staleness threshold as the
        // fresh-guard bound, so PA_VOICE_INBOX_FALLBACK_AWAITING_STALE_MS stays
        // a live knob for the awaiting arm.
        const staleMs = expectedState === 'awaiting_input' ? awaitingStaleMs : runningStaleMs;
        if (ageMs < staleMs && !verifiableDead) {
          logAction(task.task_id, `${lp}-skipped-fresh`, {
            dispatchId: task.worker_dispatch_id,
            reason: 'dispatch younger than the staleness window and not OS-verifiably dead (no registry evidence or processes alive)',
            ageSeconds: Math.round(ageMs / 1000),
            livePids: aliveTargets.size,
          });
          branch = 'young-grace';
          continue;
        }
        let killContext: { killedPids: number[] } | undefined;
        if (aliveTargets.size > 0) {
          // AI-221 (2026-09-14, task vi-7790f35108f8): a FRESH executor
          // heartbeat proves the dispatch is alive AND supervised — the
          // executor's own idle/no-progress/evaluator/absolute-timeout ladder
          // owns hang recovery (it correctly killed the dead agy attempt in
          // 23 s that day); killing here duplicated a healthy streaming run
          // that was 21 min between voluntary telemetry emissions. When that
          // ladder finally kills a hung run, done() removes the registry
          // entry and the next 5-min pass sees a genuinely dead dispatch and
          // replays — recovery is delayed, never lost. Same gates for an
          // awaiting_input task: a live supervised dispatch is never touched.
          const supervisionAgeMs = freshestSupervisionAgeMs(task.worker_dispatch_id, registeredEntries, now);
          if (supervisionAgeMs !== undefined && supervisionAgeMs < supervisionStaleMs) {
            logAction(task.task_id, `${lp}-skipped-supervised`, {
              dispatchId: task.worker_dispatch_id,
              heartbeatAgeSeconds: Math.round(supervisionAgeMs / 1000),
              livePids: aliveTargets.size,
            });
            continue;
          }
          // Alive-but-silent past the staleness window: kill through the /stop
          // mechanism's pa-side mirror (t-32 fix 2), then replay only on a
          // confirmed-clean kill. A surviving pid aborts this pass — the next
          // 5-min pass retries the kill (its registry evidence was kept, D4);
          // never knowingly double-dispatch.
          const kill = await attemptKillBeforeReplay(task, aliveTargets, registeredEntries, now, {
            areProcessesAliveFn: areAliveFn,
            killProcessFn,
            removeWorkerPidFn,
          });
          if (!kill.allDead) continue;
          killContext = { killedPids: kill.killedPids };
        }
        const acted = await handleDeadDispatch(
          task,
          now,
          repoRoot,
          ledgerPath,
          readConfigFn(),
          { loadVoiceInboxModules, notifyFn, fleetDispatchableFn, laneStallFn, topicEntriesFn, tenantRoleFn, bootTimeMs },
          rerouteAlertAfter,
          killContext,
          expectedState
        );
        branch = acted ? 'redispatched' : 'other';
        if (acted) {
          if (expectedState === 'awaiting_input') counts.awaiting += 1;
          else counts.running += 1;
          touched += 1;
        }
      } catch (err) {
        branch = 'other';
        log('warn', MODULE, 'action failed for one task; continuing with the rest', {
          taskId: task.task_id,
          state: expectedState,
          error: err instanceof Error ? err.message : String(err),
        });
      } finally {
        // 2026-10-17 P1 parts 1+2: exactly ONE verdict line per evaluated row
        // (on every path — act, skip, throw) naming the branch taken, and the
        // branch drives the per-state examined/skipped/redispatched counts.
        if (branch === 'redispatched') bump(redispatched, expectedState);
        else bump(skippedCounts, expectedState);
        logAction(task.task_id, `${lp}-verdict`, {
          state: expectedState,
          dispatchAgeSeconds: Math.round(dispatchAgeMs / 1000),
          branch,
        });
      }
    }
  }

  // W3 WP-4: the delivery-DLQ coverage arm runs last — after every existing
  // pass — so a telegram-less install still drains `delivery-dlq.jsonl` even
  // on ticks that touched nothing.
  // 2026-10-17 P1 part 2: the examined/skipped/redispatched counts ride the
  // job's own result.detail — the runner persists it as lastDetail, so a
  // zero-touch sweep that examined rows is distinguishable in the maintenance
  // state from one that saw nothing (vi-1932eb9b4919's `detail: None`).
  if (examined.transcribing + examined.received + examined.routed + examined.running + examined.awaiting > 0) {
    log('info', MODULE, 'sweep summary', {
      examined: { ...examined },
      skipped: { ...skippedCounts },
      redispatched: { ...redispatched },
      touched,
    });
  }
  const detail: Record<string, unknown> = {
    ...counts,
    examined: { ...examined },
    skipped: { ...skippedCounts },
    redispatched: { ...redispatched },
  };
  const pwaDlq = await pwaDlqCoverage();
  if (pwaDlq > 0) detail.pwaDlq = pwaDlq;
  return { touched: touched + pwaDlq, detail };
}

export const voiceInboxFallbackJob: MaintenanceJob = {
  name: 'voice-inbox-fallback',
  host: 'pa',
  everyMs: JOB_EVERY_MS,
  description:
    'Deterministic voice-inbox placement fallback (AI-214 follow-up F-A, 2026-09-09 incident): every 5 min, ' +
    'selects tasks stuck in transcribing past PA_VOICE_INBOX_FALLBACK_TRANSCRIBING_STALE_MS (default 2 min) ' +
    'or received past PA_VOICE_INBOX_FALLBACK_RECEIVED_STALE_MS (default 6 min), both by created_at with no ' +
    'worker_resource, or stuck routed past PA_VOICE_INBOX_FALLBACK_ROUTED_STALE_MS (default 2 min, by ' +
    'updated_at), and does exactly what the operator did by hand: runs ' +
    'transcribe_voice.py + task_transcribe.py (failing sub-floor/empty/near-silence-artefact audio honestly ' +
    'via PA_VOICE_INBOX_FALLBACK_MIN_AUDIO_BYTES, default 8 KB), places received tasks through the shared ' +
    'placement action (the routing brain, else the deterministic floor: continuation topic, keyword pin, ' +
    'default place), and replays a stale routed task\'s queue injection via voice-inbox\'s own ' +
    'transitionTask + appendRouteEntry (never hand-built) — except when a task of the same conversation is ' +
    'LIVE (carries a worker_resource AND is state running/awaiting_input): workers claim one task row but ' +
    'work the whole conversation, so an unclaimed routed sibling is left to them instead of re-injected while ' +
    'they are active; a sibling whose worker_resource is left over from a terminal state does not block ' +
    '(2026-09-11 double-routing fix, narrowed same-day to live states only after it starved a conversation ' +
    'with a finished sibling). ' +
    'Transcription failures are classified (AI-239, 2026-09-13 stranding incident): audio-side envelope codes ' +
    '(missing-file, oversize) and the sub-floor/empty/near-silence shapes (code too_short) fail terminally as ' +
    'before, while infra codes (no-engine, cloud-auth, ffmpeg-missing, other) write a NON-TERMINAL task.failed ' +
    'marker (payload code infra, no state change, via ledger appendEvent) and stay in transcribing for the next ' +
    'tick\u2019s retry; past PA_VOICE_INBOX_FALLBACK_TRANSCRIBE_INFRA_ATTEMPTS (default 8) recorded markers, or ' +
    'with \u22651 marker past PA_VOICE_INBOX_FALLBACK_TRANSCRIBE_INFRA_WINDOW_MS (default 3 h, by created_at — ' +
    'a never-attempted task still gets its first real try; an unrecordable over-age attempt terminates ' +
    'instead), the task goes terminally transcribe_failed with code infra and pa-alerts is paged once (dedup ' +
    'voice-inbox-transcribe-failed, id-free since the 2026-09-28 systemic-failure spec). ' +
    'A fourth action (AI-221 extension, auth broker ' +
    'Phase A, 2026-09-10; OS-truth decision since 2026-09-13) re-dispatches running tasks whose dispatch shows ' +
    'no live process on the machine — the worker-pids registry\'s pids+descendants checked against the OS ' +
    'process snapshot, plus a command-line scan by dispatch id, never registry membership alone (t-31) — ' +
    'past PA_VOICE_INBOX_FALLBACK_RUNNING_STALE_MS (default 20 min, by updated_at) via the same ' +
    'transitionTask + appendRouteEntry replay — excluding, by construction, any running task with a NULL or ' +
    'empty worker_dispatch_id (a standing auth-broker task was never dispatched to begin with). ' +
    'Since 2026-09-22 (lost-followup incident) the same dead-dispatch machinery also covers awaiting_input ' +
    'tasks past PA_VOICE_INBOX_FALLBACK_AWAITING_STALE_MS (default 20 min): a dead dispatch’s pending ask ' +
    'can never be answered, so the replay expires it (the fresh dispatch re-asks what still stands); an ' +
    'awaiting task with a live or supervised dispatch is never touched. Since 2026-09-25 (dead-run restart ' +
    'wave) a dead dispatch the worker-pids registry still lists and the OS confirms has nothing alive backing ' +
    'it is replayed after PA_VOICE_INBOX_FALLBACK_DEAD_FRESH_MS (default 3 min) — the 20-min windows keep ' +
    'protecting only live-but-quiet and unverifiable-death runs. Before every dead-dispatch replay ' +
    'the task’s live state is re-read against the class it was selected as — a row that moved off that ' +
    'state since the scan is skipped, never replayed under the wrong expectation. ' +
    'When such a dispatch IS alive but silent past the staleness window, the job kills it ' +
    'first through the same mechanism /stop uses — every live pid+descendant registered under ' +
    'the dispatch id is process-tree-killed, heartbeat age and pid list logged, registry ' +
    'entries removed only after a confirmed-clean kill — and a surviving pid aborts the pass ' +
    '(retried next tick; never knowingly double-dispatched). A dispatch whose executor heartbeat is fresh ' +
    '(the registry entry file\'s mtime, younger than PA_VOICE_INBOX_FALLBACK_SUPERVISION_STALE_MS, default ' +
    '5 min) is supervised and is never killed — its own executor timeout ladder owns hang recovery. Before every dead-dispatch replay ' +
    'the task is re-read on the open ledger connection and a task already terminal ' +
    '(done/failed/cancelled) is never redone. On every kill+replay or ' +
    'dead-dispatch replay the job posts NOTHING into the target thread (operator directive ' +
    '2026-10-15: internal recovery is plumbing, not conversation); the replay is recorded in ' +
    'the ledger (task.rerouted) and reaches the fresh worker through the injected reason. ' +
    'A dispatch the observation layer shows live (supervising pid alive, dispatch file ' +
    'fresh) is never killed or replayed by the dead-dispatch arm, however quiet — ' +
    'pwa-lane workers carry no worker-pids entry and no command-line dispatch id on Windows. ' +
    'When a stale-routed or dead-dispatch replay target already carries PA_VOICE_INBOX_FALLBACK_REROUTE_ALERT_AFTER ' +
    '(default 3, 0 disables) prior task.rerouted events, the job pages pa-alerts before re-injecting (notify dedup ' +
    "key 'voice-inbox-stuck', id-free since the 2026-09-28 systemic-failure spec, severity warn) — the alert never gates the replay. " +
    'Fleet-wall gate (2026-09-21): before any stale-routed or dead-dispatch replay the job checks that at ' +
    'least one configured worker is auto-dispatchable (not manual_only-ineligible, not cooling); when the ' +
    'whole fleet is cooling the replay is DEFERRED — the task stays queued, never dropped, and the next ' +
    'tick retries — instead of re-injecting into a dispatch pool that dies instantly. ' +
    'Collapse handling (2026-11-05, silent-park-page wave): during such a collapse a deferral never stamps ' +
    'task.rerouted, so the calendar lap cap could never park the task; the arm therefore writes ONE ' +
    'plain-language task.progress marker per collapse episode (ledger appendEvent, non-transitional, plain ' +
    'register — no machinery words) and parks+pages at PA_VOICE_INBOX_FALLBACK_COLLAPSE_LAP_CAP (default 2, ' +
    '0 = the standard cap governs alone) consecutive collapse deferrals through the same park path and ' +
    'dedup family (voice-inbox-reroute-parked:<task_id>) as the calendar cap; a dispatchable tick ends the ' +
    'episode, resets the counter, and the standard cap governs again. ' +
    'Live destination-thread guard (AI-221, 2026-09-23): before either stale-routed replay path the job ' +
    'reads the telegram-bot thread store for the routed-to topic and skips the replay entirely when a ' +
    "'running' or 'queued' thread record already carries the task id — the ledger-only live-sibling " +
    'guard cannot see a thread-lane worker that has not stamped the task row yet. ' +
    'Dead-dispatch lane-live override (2026-11-05, incident vi-55ef53e3e256 — a spawn-failed dispatch sat ' +
    '`running` 2h17m behind a queued lane record while its sibling was rerouted): on the dead-dispatch arm ' +
    'a QUEUED covering record no longer vetoes when OS truth shows nothing is driving the ledger row\'s ' +
    'dispatch (no live pid/descendant, no command-line hit, and the observation layer does not list it) — ' +
    'the row falls through to the normal dead-dispatch path with its own windows and state rechecks; a ' +
    'running-record cover keeps its veto (its verdict already consults process evidence, and the record ' +
    'could be mid-takeover on a newer dispatch). ' +
    'Reroute lap cap (2026-09-24): after PA_VOICE_INBOX_FALLBACK_REROUTE_MAX_LAPS (default 5, 0 disables) ' +
    'consecutive task.rerouted events with no other-kind event in between, the stale-routed arm parks — ' +
    'one parked task.rerouted event plus one error page (dedup voice-inbox-reroute-parked:<task_id>), no ' +
    're-injection — and stays parked while that event is the task\'s newest; any newer event lifts the ' +
    'park, and a still-at-cap task re-parks without re-injecting. ' +
    'Lane-stall gate (2026-09-27): before any stale-routed or dead-dispatch replay the job reads the ' +
    'bot-written topic lane health file (~/.pa/topic-lane-health.json via pa/src/lib/topic-lane-health.ts); ' +
    'while the destination topic lane stalled within PA_VOICE_INBOX_FALLBACK_LANE_STALL_HOLD_MS (default ' +
    '30 min, 0 disables) and has not completed a turn since, the replay is DEFERRED — no re-injection and no ' +
    'task.rerouted event, so no reroute lap is spent; the bot lane watchdog pages the stall itself, and a ' +
    'read error fails OPEN to the replay. ' +
    'No LLM ' +
    'involved anywhere in this job.',
  destructive: false,
  shedWhenDegraded: false, // placement IS the product here, not housekeeping — never shed (watch-jobs-runner precedent)
  targets: [],
  async run(ctx: MaintenanceJobContext): Promise<MaintenanceJobResult> {
    return runVoiceInboxFallback(ctx);
  },
};
