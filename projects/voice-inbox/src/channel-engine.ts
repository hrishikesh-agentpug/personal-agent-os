/**
 * Channel engine (channel wave W2 WP-4, frozen contract §1.5) — the
 * voice-inbox PWA channel's conversation engine, living INSIDE the
 * voice-inbox server process (plan §5.1 — NOT a pa catchup lane).
 *
 *   startChannelEngine()
 *    ├─ pwa route-queue drain   (~/.pa/voice-inbox/route-queue-pwa.jsonl —
 *    │                          event kick + change-watcher kick + ≤5s sweep)
 *    ├─ transcribe drain kick   (createVoiceInboxTranscribeDrain — third
 *    │                          caller, claim-safe beside bot + fallback)
 *    ├─ unified lane engine     (thread records → buildPwaPrompt → runWithFailover)
 *    └─ restart adoption        (running[] reaped, queued[] repumped — §1.4)
 *
 * Gate (frozen): the engine is ON iff `PA_VOICE_INBOX_ENGINE !== '0'` AND
 * `resolveChannels(loadConfig().channels).pwa.enabled` is truthy — absent
 * `channels:`/`pwa:`/`enabled` ⇒ OFF (deliberately NOT the literal-false
 * doctrine: the upgrade-safe default for a NEW component is off).
 * Failure to resolve pa/dist ⇒ engine disabled + warn, the server is
 * unaffected.
 *
 * pa import doctrine (frozen): EVERY pa/dist import is a lazy dynamic import
 * inside `loadEnginePa` — module top-levels stay pa-free so `server --check`
 * and fresh-worktree gates compile without pa built (config.ts's invariant
 * carried at the import-surface level). `PaSurface` is the exact
 * resolved-module set; `deps.loadPa` is the test seam.
 */

import { join } from 'node:path';
import { loadConfig as loadVoiceInboxConfig, paHome, voiceInboxDir } from './config.js';
import { laneConcurrency } from './channel-engine-lanes.js';
import type { LaneExecutorDeps } from './lane-executor.js';
import {
  startLivenessSweep,
  type LivenessSweepConfig,
  claimConversationKeyFor,
  enqueueRouteRecord,
  firePwaRecords,
  pumpAllPwaThreads,
  pumpPwaThreads,
  wakePwaParkedOnFleetReturn,
  type FleetWakeState,
  type PwaThreadDeps,
} from './pwa-thread-adapter.js';
import { handlePwaThreadCancel, steerIntoPwaThreads, type PwaThreadSteerDeps } from './pwa-thread-steer.js';
import { manualSelectsForTasks, openLedger, tenantRoleCached, type TenantRole } from './ledger.js';
import { briefingForReleasedSteer } from './conversation-briefing.js';
import { buildTargetInjectionText, type DeviceMetaInput } from './bridge-writer.js';
import { dropRunningPwaThreads, isAdoptionWatched, listAdoptionWatched, scanRunningPwaThreads, type RestartAdoptionDeps } from './restart-adoption.js';
import { reconcilePwaLanes, type LaneReconcileDeps } from './lane-reconcile.js';
import { createFollowupEngine, type FollowupEngine } from './followup-engine.js';
import { createThreadNotesEngine, type ThreadNotesEngine } from './thread-notes-engine.js';
import { evidenceAnswerLike, followupEngineDeps, followupStoreHooks, releaseUndecidedFollowups } from './followup-wiring.js';
import type Database from 'better-sqlite3';
import { repoRootFromModule } from './repo-root.js';

type ThreadRecord = import('../../../pa/dist/src/lib/lane-engine/thread-store.js').ThreadRecord;

const MODULE = 'channel-engine';

/**
 * The exact resolved-module set — ONE dynamic-import surface, resolved once
 * inside `startChannelEngine`. A failure to resolve disables the engine
 * (warn) and never stops the server. Type-only `typeof import(...)` specifiers
 * vanish at emit; the values below arrive through `deps.loadPa` or the
 * default lazy loader.
 */
export interface PaSurface {
  loadConfig: () => Promise<{ channels?: import('../../../pa/dist/src/types.js').ChannelsConfig; topic_defaults?: Record<string, unknown> }>;
  resolveChannels: (block?: import('../../../pa/dist/src/types.js').ChannelsConfig) => { pwa: { enabled: boolean } };
  drainRouteQueue: typeof import('../../../pa/dist/src/lib/route-queue-drain.js').drainRouteQueue;
  createRouteQueueDrain: typeof import('../../../pa/dist/src/lib/route-queue-drain.js').createRouteQueueDrain;
  voiceInboxRouteHoldStates: typeof import('../../../pa/dist/src/lib/voice-inbox-transcribe-drain.js').voiceInboxRouteHoldStates;
  voiceInboxConversationState: typeof import('../../../pa/dist/src/lib/voice-inbox-ledger.js').voiceInboxConversationState;
  /** Ungated ledger read for the steer `routed_to` arm (see pwa-thread-steer.ts —
   *  voiceInboxRouteHoldStates is drain-gate-wrapped and would silently
   *  break lane resolution with the transcribe drain disabled). */
  voiceInboxTaskStates: typeof import('../../../pa/dist/src/lib/voice-inbox-ledger.js').voiceInboxTaskStates;
  /** Carrier self-heal (brief-04 WP-F): read a single task row from the ledger
   *  for the drain's give-up arm. Fail-open (null): no self-heal, marker drops. */
  voiceInboxTaskRow: typeof import('../../../pa/dist/src/lib/voice-inbox-ledger.js').voiceInboxTaskRow;
  createVoiceInboxTypedRouteDrain: typeof import('../../../pa/dist/src/lib/voice-inbox-typed-route-drain.js').createVoiceInboxTypedRouteDrain;
  /** Local shape on purpose (audit-fix wave AF-12): kick's optional
   *  bypassScanThrottle argument is declared here rather than taken from
   *  pa/dist's type, so this file compiles against a pa dist built before or
   *  after the option landed (a drain without it ignores the argument and
   *  stays throttled). */
  createVoiceInboxTranscribeDrain: () => {
    kick(opts?: { bypassScanThrottle?: boolean }): number;
    inFlightCount(): number;
  };
  runWithFailover: typeof import('../../../pa/dist/src/workers.js').runWithFailover;
  listWorkerPids: typeof import('../../../pa/dist/src/worker-pids.js').listWorkerPids;
  stopWorkerByResource: typeof import('../../../pa/dist/src/lib/worker-stop-core.js').stopWorkerByResource;
  isProcessAlive: typeof import('../../../pa/dist/src/worker-pids.js').isProcessAlive;
  killProcessTree: typeof import('../../../pa/dist/src/process-tree.js').killProcessTree;
  parsePaMeta: typeof import('../../../pa/dist/src/lib/pa-meta.js').parsePaMeta;
  PA_META_PROTECTED_SKILLS: typeof import('../../../pa/dist/src/lib/pa-meta.js').PA_META_PROTECTED_SKILLS;
  validateWatchInput: typeof import('../../../pa/dist/src/lib/watch-jobs.js').validateWatchInput;
  addWatchJob: typeof import('../../../pa/dist/src/lib/watch-jobs.js').addWatchJob;
  /** WP-J (2026-11-05): the ambiguous-deferral violations writer, re-exported
   *  through watch-jobs — the ONE rules-violations.jsonl writer in pa.
   *  OPTIONAL like the other executor seams (stub PaSurface literals omit
   *  it); loadEnginePa always fills it. */
  logAmbiguousDeferral?: typeof import('../../../pa/dist/src/lib/watch-jobs.js').logAmbiguousDeferral;
  appendKbNote: typeof import('../../../pa/dist/src/lib/kb-note.js').appendKbNote;
  kbSourcesPath?: typeof import('../../../pa/dist/src/lib/kb-note.js').kbSourcesPath;
  readTopicRegistry: typeof import('../../../pa/dist/src/lib/topic-registry.js').readTopicRegistry;
  /** Secrets bag for the dispatch env + the TYPESAFE_API_KEY merge
   *  (§0 D-typeface — the spec table's `env: secrets?` arm). */
  loadSecrets: () => Promise<Record<string, string>>;
  extractVoiceInboxTaskIds: typeof import('../../../pa/dist/src/lib/voice-inbox-entries.js').extractVoiceInboxTaskIds;
  VOICE_INBOX_ENTRY_PREFIX: string;
  PWA_LANE_RESOURCE_RE: RegExp;
  PWA_WORKER_RULES: typeof import('../../../pa/dist/src/lib/pwa-worker-rules.js').PWA_WORKER_RULES;
  /** Member-tenant leak fence (WP-5, 2026-11-18): the member-variant rules
   *  (WP-4's export) + the tenant-partitioned lane-key helpers (pa
   *  `lane-engine/lane-key.ts`, WP-2's module). OPTIONAL like the other
   *  executor seams (the hand-built stub PaSurface literals in the engine
   *  suites omit them); loadEnginePa ALWAYS fills them and the pa-surface
   *  guard asserts presence — a whitelist miss would ship the operator
   *  recall bullet into member prompts and dispatch member turns
   *  unsuffixed, dead-seam style. */
  PWA_WORKER_RULES_MEMBER?: typeof import('../../../pa/dist/src/lib/pwa-worker-rules.js').PWA_WORKER_RULES_MEMBER;
  laneStoreKeyFor?: typeof import('../../../pa/dist/src/lib/lane-engine/lane-key.js').laneStoreKeyFor;
  routingKeyOfStoreKey?: typeof import('../../../pa/dist/src/lib/lane-engine/lane-key.js').routingKeyOfStoreKey;
  isMemberLaneStoreKey?: typeof import('../../../pa/dist/src/lib/lane-engine/lane-key.js').isMemberLaneStoreKey;
  /** Member gates (2026-11-23): default-deny secret allowlist + base-env blanker
   *  (pa `member-env.ts`). OPTIONAL for hand-built stubs; a member lane with the
   *  filter absent gets NO secrets (fail closed). */
  filterSecretsForMember?: typeof import('../../../pa/dist/src/lib/member-env.js').filterSecretsForMember;
  memberEnvBlanks?: typeof import('../../../pa/dist/src/lib/member-env.js').memberEnvBlanks;
  /** Account-isolation W4 (WP-5, SPEC §3.2/§3.6): the member reach-stamp
   *  producer (the two space env keys, pa `knowledge-spaces.ts`) + the member
   *  KB-note writer (her own Sources.md, pa `kb-note.ts`). OPTIONAL for
   *  hand-built stubs like the other executor seams; loadEnginePa ALWAYS fills
   *  them — a member lane whose reach seam is absent is refused at dispatch. */
  memberReachEnv?: typeof import('../../../pa/dist/src/lib/knowledge-spaces.js').memberReachEnv;
  appendMemberKbNote?: typeof import('../../../pa/dist/src/lib/kb-note.js').appendMemberKbNote;
  STEER_PREFIX_QUEUE: string;
  STEER_PREFIX_INTERRUPT: string;
  STEER_PREFIX_FOLD: string;
  STEER_MESSAGE_MAX: number;
  steerPrefixFor: (m: 'queue' | 'interrupt') => string;
  isPastSteerDeadline: (ts?: string) => boolean;
  // --- unified-routing-brain phase A (WP-A4a) — the lane decision seam -----
  //
  // OPTIONAL, with the identical types lane-executor's `LaneExecutorPa`
  // declares, so `execDeps.pa = pa` stays assignable. All four are filled by
  // `loadEnginePa`; a test surface that omits them simply dispatches as it did
  // before phase A. `loadDispatchConfig` is a NEW field, NOT the narrow
  // `loadConfig` above — that one returns only `{channels, topic_defaults}`
  // (test stubs depend on that shape) while the router needs the whole config
  // (`workers` + `model_router` + `cost_tier`).
  loadDispatchConfig?: typeof import('../../../pa/dist/src/config.js').loadConfig;
  decideLaneDispatch?: typeof import('../../../pa/dist/src/lib/model-router/dispatch-decision.js').decideLaneDispatch;
  buildHopExtraArgs?: typeof import('../../../pa/dist/src/lib/model-router/dispatch-hops.js').buildHopExtraArgs;
  buildRoutingProvenanceEnv?: typeof import('../../../pa/dist/src/lib/routing-provenance.js').buildRoutingProvenanceEnv;
  /** Failover-worker-attribution WP-4 (2026-10-30): the per-cascade hop
   *  tracker — PA_ROUTING_FAILOVERS/_HOP_FROM/_HOP_REASON per hop. OPTIONAL
   *  like the seams above — absent, getEnv stamps no hop facts. */
  createFailoverHopTracker?: typeof import('../../../pa/dist/src/lib/routing-provenance.js').createFailoverHopTracker;
  /** Operator model select (2026-11-13, SPEC §1.10): the per-hop provenance
   *  word — 'operator' iff EVERY constrained pick level was honored on THIS
   *  hop, else 'overridden'. OPTIONAL like the seams above; loadEnginePa
   *  always fills it. DEAD IN PRODUCTION until whitelisted there. */
  operatorSelectEnv?: typeof import('../../../pa/dist/src/lib/routing-provenance.js').operatorSelectEnv;
  /** prompt-model-steering WP2 (2026-12-06): the bare-pick model-source word
   *  producer + pa's governing-pick rule — the whitelist lines that arm the
   *  executor's raw-envelope and PA_ROUTING_MODEL_SOURCE seams. */
  modelSourceEnv?: typeof import('../../../pa/dist/src/lib/routing-provenance.js').modelSourceEnv;
  firstManualSelect?: typeof import('../../../pa/dist/src/lib/model-router/dispatch-decision.js').firstManualSelect;
  /** Phase B (WP-B9): the brain-carry validator. Optional like the phase-A
   *  seams — absent, the lane asks as it did before phase B. */
  parseBrainCarry?: typeof import('../../../pa/dist/src/lib/model-router/brain.js').parseBrainCarry;
  /** Answer-provenance fallback: the worker's real model/effort (optional like the seams above). */
  resolveWorkerLlm?: typeof import('../../../pa/dist/src/lib/tunables.js').resolveWorkerLlm;
  resolveWorkerEffort?: typeof import('../../../pa/dist/src/lib/tunables.js').resolveWorkerEffort;
  /** Failover-worker-attribution WP-4 (2026-10-30, D12): the PIN-ONLY
   *  provenance resolvers — what the run itself will actually be passed.
   *  Lane provenance uses THESE, never the display resolvers above; the
   *  display pair stays wired for settings. OPTIONAL like every seam. */
  resolveWorkerPinnedLlm?: typeof import('../../../pa/dist/src/lib/tunables.js').resolveWorkerPinnedLlm;
  resolveWorkerPinnedEffort?: typeof import('../../../pa/dist/src/lib/tunables.js').resolveWorkerPinnedEffort;
  /** Failover-worker-attribution WP-4 (D10, Q3): the deterministic
   *  routed→running stamp hook — on every hop's `starting` it flips the
   *  dispatch's owned voice tasks running with that hop's dispatch id and
   *  env, the same pa-core hook the Telegram threads use. OPTIONAL —
   *  absent, no stamp (the worker's own telemetry call remains). */
  makeVoiceRunningStampHook?: typeof import('../../../pa/dist/src/lib/voice-running-stamp.js').makeVoiceRunningStampHook;
  /** Promise critic (2026-10-16): the vi-side unarmed_promise detector at the
   *  PA_META harvest seam. Optional like the seams above; loadEnginePa always
   *  fills it. */
  runPromiseCritic?: typeof import('../../../pa/dist/src/lib/promise-critic.js').runPromiseCritic;
  voiceInboxConversationAdmission: typeof import('../../../pa/dist/src/lib/voice-inbox-ledger.js').voiceInboxConversationAdmission;
  voiceInboxTaskConversationIds: typeof import('../../../pa/dist/src/lib/voice-inbox-ledger.js').voiceInboxTaskConversationIds;
  /** Optional so hand-built test surfaces compile; `loadEnginePa` always sets it (pin: channel-engine-pa-surface). */
  voiceInboxProgressLog?: typeof import('../../../pa/dist/src/lib/voice-inbox-ledger.js').voiceInboxProgressLog;
  recordConversationOps: typeof import('../../../pa/dist/src/lib/conversation-events.js').recordConversationOps;
  /** Annotation-comments WP-B4: OPTIONAL like its neighbours (stub PaSurface literals omit it). */
  oneTurnContract?: typeof import('../../../pa/dist/src/lib/steer-compose.js').oneTurnContract;
  /** AI-431 SR-WPB (`voice_inbox.steer_resume`): OPTIONAL, unlike its
   *  neighbour — the channel-engine test stubs build full PaSurface literals
   *  and are not this wave's files. loadEnginePa always fills it; a stub that
   *  omits it reads flag-off (today's cancel arm) at the one call site. */
  readSteerResumeCached?: typeof import('../../../pa/dist/src/lib/voice-inbox-routing-config.js').readSteerResumeCached;
  /** The unified lane engine's modules — required: an older pa/dist without
   *  them fails the `loadEnginePa` resolution and the engine stays disabled. */
  threadStore: typeof import('../../../pa/dist/src/lib/lane-engine/thread-store.js');
  laneEngine: typeof import('../../../pa/dist/src/lib/lane-engine/executor.js');
  pwaLanes: typeof import('../../../pa/dist/src/lib/lane-engine/pwa-lanes.js');
  /** Restart adoption (vi-ccef30fbacac WP2, 2026-10-18): the per-dispatch
   *  liveness registry (OS-verified). Optional like the phase-D modules —
   *  absent, the adoption scan throws its fail-open and the startup takes
   *  today's blanket drop. */
  observations?: typeof import('../../../pa/dist/src/lib/observations.js');
  anyAutoDispatchableWorker?: typeof import('../../../pa/dist/src/workers.js').anyAutoDispatchableWorker;
  composeInterruptPrompt: typeof import('../../../pa/dist/src/lib/steer-compose.js').composeInterruptPrompt;
  // PWA conversation continuation (WP-2) — optional like the phase-D modules; the
  // identical types `LaneExecutorPa` declares.
  captureLaneSession?: typeof import('../../../pa/dist/src/lib/lane-engine/session-resume.js').captureLaneSession;
  isLaneSessionValid?: typeof import('../../../pa/dist/src/lib/lane-engine/session-resume.js').isLaneSessionValid;
  laneResumeArgsFor?: typeof import('../../../pa/dist/src/lib/lane-engine/session-resume.js').resumeArgsForWorker;
  /** WP2c (2026-12-07): the resume-attach gate's availability seam — pa's ONE
   *  worker-cooldown reader (identical type `LaneExecutorPa` declares).
   *  loadEnginePa always fills it (workers.js re-export); channel-engine-pa-
   *  surface.test.ts asserts it — a whitelist miss leaves captured-session
   *  resumes availability-blind in production while stubbed tests stay green
   *  (the AI-431 dead-seam trap's exact shape). */
  workerCoolingDown?: typeof import('../../../pa/dist/src/rate-limits.js').isWorkerCoolingDown;
  /** AI-431 SR-WP-D: the advisory transcript-pointer seam (the fork branch's
   *  `## Previous session log` line). Optional like its siblings — the
   *  identical type `LaneExecutorPa` declares. */
  laneSessionTranscriptPath?: typeof import('../../../pa/dist/src/lib/lane-engine/session-resume.js').laneSessionTranscriptPath;
  continueLaneConversation?: typeof import('../../../pa/dist/src/lib/lane-engine/conversation-continuation.js').continueLaneConversation;
  /** AI-431 SR-WP-D: the continuation-declined spawn's incumbent-pointer seam
   *  (stamps `pwa.priorSessionPath`). Optional like its siblings. */
  laneIncumbentSessionPath?: typeof import('../../../pa/dist/src/lib/lane-engine/conversation-continuation.js').laneIncumbentSessionPath;
  /** routing-brain-owns-dispatch (2026-10-19): the drain's steer ask —
   *  settles a `steer_mode: 'auto'` steer entry. Optional like the seams
   *  above; loadEnginePa always fills it. DEAD IN PRODUCTION until
   *  whitelisted here (the channel-engine-pa-surface.test.ts guard carries
   *  the assertion). */
  resolveSteerAuto?: typeof import('../../../pa/dist/src/lib/model-router/steer-resolve.js').resolveSteerAuto;
  /** Follow-ups v2 (2026-11-15): the routing brain's follow-up question, the
   *  Ask answer writer and the session-history reader. OPTIONAL like the
   *  seams above — absent, a v2 follow-up falls back to After this / the
   *  progress-log template and no history is read. loadEnginePa fills them. */
  followupClassify?: typeof import('../../../pa/dist/src/lib/model-router/followup-classify.js');
  followupAnswer?: typeof import('../../../pa/dist/src/lib/model-router/followup-answer.js');
  /** Conversation Notes (2026-11-30): the notes refresher and the infra-alert
   *  store the paused-notes alert is written through. OPTIONAL like the
   *  seams above; loadEnginePa fills both (channel-engine-pa-surface.test.ts
   *  asserts them — a whitelist miss leaves the feature dead in production). */
  notesRefresher?: typeof import('../../../pa/dist/src/lib/model-router/notes-refresher.js');
  infraAlerts?: Pick<typeof import('../../../pa/dist/src/lib/maintenance/jobs/async-escalation-router.js'), 'infraAlertsPath' | 'readInfraAlerts' | 'pruneInfraAlerts' | 'writeInfraAlerts'>;
  sessionHistory?: typeof import('../../../pa/dist/src/lib/session-history.js');
  /** The continuation prompt's history hint (lane-executor's optional seam). */
  historyPathHint?: typeof import('../../../pa/dist/src/lib/session-history.js').historyPathHint;
  /** The continuation prompt's digest of other CLI sessions (lane-executor's optional seam). */
  sessionDigest?: typeof import('../../../pa/dist/src/lib/session-history.js').digestSessionSince;
  /** Sessions the operator names in a message (lane-executor's optional pair). */
  findSessionReferences?: typeof import('../../../pa/dist/src/lib/session-history.js').findSessionReferences;
  readReferencedSession?: typeof import('../../../pa/dist/src/lib/session-history.js').readReferencedSession;
  paCopyPath?: typeof import('../../../pa/dist/src/lib/session-history.js').paCopyPath;
  /** Dispatch-durability WP-9b (2026-10-22): the ONE lane liveness predicate
   *  (`classifyLaneRun`/`findLiveWorkerPid`). Optional like the phase-D
   *  modules — absent, the reconcile step is skipped (a stub surface that
   *  never dispatches lane work has nothing to reconcile). */
  laneLiveness?: typeof import('../../../pa/dist/src/lib/lane-engine/lane-liveness.js');
  /** Dispatch-durability WP-9b: the one process snapshot for worker evidence
   *  (empty snapshot = unknown = never a DEAD verdict from that input). */
  getProcessSnapshot?: typeof import('../../../pa/dist/src/process-tree.js').getProcessSnapshot;
  /** Standing-rules injection (2026-11-12 worker-surface unification): the
   *  operator-confirmed feedback-rules section for a lane key, rendered by pa's
   *  ONE renderer (`renderStandingRulesSection` — the same section the bot's
   *  prompt carries). Optional like the seams above; loadEnginePa always fills
   *  it, fail-open (any error → ''). Absent ⇒ the PWA prompt is byte-identical
   *  to the pre-seam skeleton. */
  standingRulesSection?: (threadKey: string) => string;
}

export interface ChannelEngineDeps {
  paHomeDir?: string;
  voiceInboxDirPath?: string;
  pwaQueuePath?: string;
  /** The engine's core loop (NOT a maintenance job — same class as the
   *  bot's poll tick; the declared-timer allowlist row names it). */
  sweepMs?: number;
  /** Event-kick cadence cap — the sweep timer bypasses this (it IS the floor). */
  kickMinIntervalMs?: number;
  maxConcurrentPerLane?: number;
  configPath?: string;
  runTurnFn?: LaneExecutorDeps['runTurnFn'];
  loadPa?: () => Promise<PaSurface>;
  nowFn?: () => number;
  logFn?: (level: 'info' | 'warn' | 'error', msg: string, ctx?: Record<string, unknown>) => void;
  /** Follow-ups v2: the server's ledger handle (absent = the engine opens its
   *  own connection to `<voiceInboxDir>/ledger.sqlite`). */
  ledgerDb?: Database.Database;
  /** Test seam: the server liveness sweep's interval, clock and registry read. */
  livenessSweep?: LivenessSweepConfig;
  /** Test seam: builds the follow-up engine (default `createFollowupEngine`). */
  createFollowupEngineFn?: typeof createFollowupEngine;
}

export interface ChannelEngine {
  /** Schedule a drain tick (append-signal / change-watcher / sweep funnel). */
  kick(): void;
  /** Clear the sweep timer; in-flight dispatches complete (v1: no mid-run
   *  cancel — the orphan reaper owns server-death semantics). */
  stop(): Promise<void>;
  enabled(): boolean;
  runningCount(): number;
  /** Follow-ups v2: present whenever the follow-up engine started — the routes
   *  hand it busy-conversation sends and operator taps. */
  followups?: FollowupEngine;
  /** Conversation Notes + Ask side thread engine: present unless the pa
   *  assistant modules are missing or its construction threw — the routes hand
   *  it note/ask requests (late-bound by server.ts). */
  notesEngine?: ThreadNotesEngine;
}

function consoleLog(level: 'info' | 'warn' | 'error', msg: string, ctx?: Record<string, unknown>): void {
  const line = `[${MODULE}] ${msg}${ctx !== undefined ? ` ${JSON.stringify(ctx)}` : ''}`;
  if (level === 'error') console.error(line);
  else if (level === 'warn') console.warn(line);
  else console.log(line);
}

/** The ONE lazy-import site: every pa/dist module the engine needs, resolved
 *  inside this function — never at module scope. A rejection here disables
 *  the engine (the caller warns); it never propagates into server start. */
export async function loadEnginePa(): Promise<PaSurface> {
  const [
    config, channels, drain, transcribeDrain, ledger, typedDrain,
    workers, workerPids, stopCore, processTree, paMeta, watchJobs,
    kbNote, registry, entries, rules, secrets,
    dispatchDecision, dispatchHops, routingProvenance, brain,
    conversationEvents, routingConfig,
    threadStoreMod, laneEngineMod, pwaLanesMod, steerComposeMod, laneKeyMod,
    sessionResumeMod, continuationMod, tunablesMod, promiseCritic,
    observationsMod, steerResolveMod, laneLivenessMod, modelCatalogMod,
    voiceRunningStampMod, feedbackRulesMod,
    followupClassifyMod, followupAnswerMod, sessionHistoryMod, memberEnvMod,
    knowledgeSpacesMod, notesRefresherMod, infraAlertsMod,
  ] = await Promise.all([
    import('../../../pa/dist/src/config.js'),
    import('../../../pa/dist/src/lib/channels.js'),
    import('../../../pa/dist/src/lib/route-queue-drain.js'),
    import('../../../pa/dist/src/lib/voice-inbox-transcribe-drain.js'),
    import('../../../pa/dist/src/lib/voice-inbox-ledger.js'),
    import('../../../pa/dist/src/lib/voice-inbox-typed-route-drain.js'),
    import('../../../pa/dist/src/workers.js'),
    import('../../../pa/dist/src/worker-pids.js'),
    import('../../../pa/dist/src/lib/worker-stop-core.js'),
    import('../../../pa/dist/src/process-tree.js'),
    import('../../../pa/dist/src/lib/pa-meta.js'),
    import('../../../pa/dist/src/lib/watch-jobs.js'),
    import('../../../pa/dist/src/lib/kb-note.js'),
    import('../../../pa/dist/src/lib/topic-registry.js'),
    import('../../../pa/dist/src/lib/voice-inbox-entries.js'),
    import('../../../pa/dist/src/lib/pwa-worker-rules.js'),
    import('../../../pa/dist/src/secrets.js'),
    // Phase A: the one lane decision + the hop args + the one stamp producer.
    // Still lazy dynamic imports — the pa-free-at-import-time doctrine holds.
    import('../../../pa/dist/src/lib/model-router/dispatch-decision.js'),
    import('../../../pa/dist/src/lib/model-router/dispatch-hops.js'),
    import('../../../pa/dist/src/lib/routing-provenance.js'),
    // Phase B: the brain-carry validator (the decision the lane consumes).
    import('../../../pa/dist/src/lib/model-router/brain.js'),
    import('../../../pa/dist/src/lib/conversation-events.js'),
    import('../../../pa/dist/src/lib/voice-inbox-routing-config.js'),
    import('../../../pa/dist/src/lib/lane-engine/thread-store.js'),
    import('../../../pa/dist/src/lib/lane-engine/executor.js'),
    import('../../../pa/dist/src/lib/lane-engine/pwa-lanes.js'),
    import('../../../pa/dist/src/lib/steer-compose.js'),
    // Member-tenant leak fence (WP-5, 2026-11-18): the tenant-partitioned
    // lane-key helpers (destructured as laneKeyMod AFTER steerComposeMod).
    // Committed in pa (WP-2); a required import — an older pa/dist disables
    // the engine (the caller warns), never a half-armed member fence.
    import('../../../pa/dist/src/lib/lane-engine/lane-key.js'),
    // Continuation modules (WP-2): an absent module leaves its fields unset and
    // the engine dispatches fresh turns as before — never an import failure.
    import('../../../pa/dist/src/lib/lane-engine/session-resume.js').catch(() => undefined),
    import('../../../pa/dist/src/lib/lane-engine/conversation-continuation.js').catch(() => undefined),
    import('../../../pa/dist/src/lib/tunables.js').catch(() => undefined),
    // Promise critic (2026-10-16): still a lazy dynamic import — the
    // pa-free-at-import-time doctrine holds.
    import('../../../pa/dist/src/lib/promise-critic.js'),
    // Restart adoption liveness (vi-ccef30fbacac): absent module = the scan
    // fail-opens to today's blanket drop, never an import failure.
    import('../../../pa/dist/src/lib/observations.js').catch(() => undefined),
    // Steer ask (routing-brain-owns-dispatch, 2026-10-19): an older pa/dist
    // leaves the field unset — 'auto' steer entries hold and settle queue at
    // their deadline exactly as before this wave.
    import('../../../pa/dist/src/lib/model-router/steer-resolve.js').catch(() => undefined),
    // Dispatch-durability WP-9b: the ONE lane liveness predicate. An older
    // pa/dist leaves the field unset — the reconcile step is skipped, never an
    // import failure.
    import('../../../pa/dist/src/lib/lane-engine/lane-liveness.js').catch(() => undefined),
    // Model-catalog roster authority (model-SOT WP-4): the default-model
    // provider's source. Absent module = no provider injection, never an
    // import failure.
    import('../../../pa/dist/src/lib/model-catalog.js').catch(() => undefined),
    // Failover-worker-attribution WP-4 (D10): the deterministic running-stamp
    // hook's module. An older pa/dist leaves the field unset — no stamp,
    // never an import failure.
    import('../../../pa/dist/src/lib/voice-running-stamp.js').catch(() => undefined),
    // Standing-rules injection (2026-11-12 unification): the ONE renderer +
    // rules reader. An older pa/dist leaves the seam unset — prompts stay
    // byte-identical, never an import failure.
    import('../../../pa/dist/src/lib/feedback-rules.js').catch(() => undefined),
    // Follow-ups v2 (2026-11-15): an older pa/dist leaves the fields unset —
    // a v2 follow-up then falls back to After this, never an import failure.
    import('../../../pa/dist/src/lib/model-router/followup-classify.js').catch(() => undefined),
    import('../../../pa/dist/src/lib/model-router/followup-answer.js').catch(() => undefined),
    import('../../../pa/dist/src/lib/session-history.js').catch(() => undefined),
    // Member gates (2026-11-23): the member secret allowlist + ambient-env
    // blanker. A REQUIRED import — an older pa/dist disables the engine rather
    // than dispatching member turns with the operator's secrets.
    import('../../../pa/dist/src/lib/member-env.js'),
    // Account-isolation W4 (WP-5): the spaces resolver — the reach stamp's
    // producer (her member dir + the common dir pointers). A REQUIRED import
    // like member-env: an older pa/dist disables the engine rather than
    // dispatching member turns without their space pointers.
    import('../../../pa/dist/src/lib/knowledge-spaces.js'),
    // Conversation Notes (2026-11-30): an older pa/dist leaves the fields unset —
    // the notes engine then stays off with one warn line, never an import failure.
    import('../../../pa/dist/src/lib/model-router/notes-refresher.js').catch(() => undefined),
    import('../../../pa/dist/src/lib/maintenance/jobs/async-escalation-router.js').catch(() => undefined),
  ]);
  // Model-SOT WP-4: inject the default-model provider next to the
  // resolveWorkerLlm wiring so lane-executor's optional seam call inherits the
  // model-catalog-backed resolution (module-level provider state in tunables).
  if (tunablesMod !== undefined && modelCatalogMod !== undefined) {
    tunablesMod.setKnownCliDefaultModelsProvider(() => modelCatalogMod.readDefaultModels());
  }
  return {
    loadConfig: config.loadConfig,
    resolveChannels: channels.resolveChannels,
    drainRouteQueue: drain.drainRouteQueue,
    createRouteQueueDrain: drain.createRouteQueueDrain,
    voiceInboxRouteHoldStates: transcribeDrain.voiceInboxRouteHoldStates,
    voiceInboxConversationState: ledger.voiceInboxConversationState,
    voiceInboxTaskStates: ledger.voiceInboxTaskStates,
    voiceInboxTaskRow: ledger.voiceInboxTaskRow,
    createVoiceInboxTypedRouteDrain: typedDrain.createVoiceInboxTypedRouteDrain,
    createVoiceInboxTranscribeDrain: transcribeDrain.createVoiceInboxTranscribeDrain,
    runWithFailover: workers.runWithFailover,
    listWorkerPids: workerPids.listWorkerPids,
    stopWorkerByResource: stopCore.stopWorkerByResource,
    isProcessAlive: workerPids.isProcessAlive,
    killProcessTree: processTree.killProcessTree,
    parsePaMeta: paMeta.parsePaMeta,
    PA_META_PROTECTED_SKILLS: paMeta.PA_META_PROTECTED_SKILLS,
    validateWatchInput: watchJobs.validateWatchInput,
    addWatchJob: watchJobs.addWatchJob,
    logAmbiguousDeferral: watchJobs.logAmbiguousDeferral,
    appendKbNote: kbNote.appendKbNote,
    kbSourcesPath: kbNote.kbSourcesPath,
    readTopicRegistry: registry.readTopicRegistry,
    loadSecrets: secrets.loadSecrets,
    extractVoiceInboxTaskIds: entries.extractVoiceInboxTaskIds,
    VOICE_INBOX_ENTRY_PREFIX: drain.VOICE_INBOX_ENTRY_PREFIX,
    PWA_LANE_RESOURCE_RE: entries.PWA_LANE_RESOURCE_RE,
    PWA_WORKER_RULES: rules.PWA_WORKER_RULES,
    // Member-tenant leak fence (WP-5, 2026-11-18): the member-variant rules
    // (WP-4's export) + the tenant-partitioned lane-key helpers (WP-2's
    // module) — the ONE production arming path for every member fence seam
    // the executor and the adapter consume.
    PWA_WORKER_RULES_MEMBER: rules.PWA_WORKER_RULES_MEMBER,
    laneStoreKeyFor: laneKeyMod.laneStoreKeyFor,
    routingKeyOfStoreKey: laneKeyMod.routingKeyOfStoreKey,
    isMemberLaneStoreKey: laneKeyMod.isMemberLaneStoreKey,
    filterSecretsForMember: memberEnvMod.filterSecretsForMember,
    memberEnvBlanks: memberEnvMod.memberEnvBlanks,
    // Account-isolation W4 (WP-5): the reach stamp's producer + the member
    // KB-note writer (appendMemberKbNote rides the kb-note module already
    // imported above as `kbNote`). The ONE production arming path for the
    // member space seams.
    memberReachEnv: knowledgeSpacesMod.memberReachEnv,
    appendMemberKbNote: kbNote.appendMemberKbNote,
    STEER_PREFIX_QUEUE: entries.STEER_PREFIX_QUEUE,
    STEER_PREFIX_INTERRUPT: entries.STEER_PREFIX_INTERRUPT,
    STEER_PREFIX_FOLD: entries.STEER_PREFIX_FOLD,
    STEER_MESSAGE_MAX: entries.STEER_MESSAGE_MAX,
    steerPrefixFor: entries.steerPrefixFor,
    isPastSteerDeadline: entries.isPastSteerDeadline,
    // Phase A lane decision seam. `loadDispatchConfig` is pa's FULL loadConfig
    // — the same module the engine already imported as `config`; the narrow
    // `loadConfig` field above keeps its own return shape for test stubs.
    loadDispatchConfig: config.loadConfig,
    decideLaneDispatch: dispatchDecision.decideLaneDispatch,
    buildHopExtraArgs: dispatchHops.buildHopExtraArgs,
    buildRoutingProvenanceEnv: routingProvenance.buildRoutingProvenanceEnv,
    parseBrainCarry: brain.parseBrainCarry,
    voiceInboxConversationAdmission: ledger.voiceInboxConversationAdmission,
    voiceInboxTaskConversationIds: ledger.voiceInboxTaskConversationIds,
    voiceInboxProgressLog: ledger.voiceInboxProgressLog,
    recordConversationOps: conversationEvents.recordConversationOps,
    readSteerResumeCached: routingConfig.readSteerResumeCached,
    threadStore: threadStoreMod,
    laneEngine: laneEngineMod,
    pwaLanes: pwaLanesMod,
    anyAutoDispatchableWorker: workers.anyAutoDispatchableWorker,
    composeInterruptPrompt: steerComposeMod.composeInterruptPrompt,
    oneTurnContract: steerComposeMod.oneTurnContract,
    ...(sessionResumeMod !== undefined
      ? {
          captureLaneSession: sessionResumeMod.captureLaneSession,
          isLaneSessionValid: sessionResumeMod.isLaneSessionValid,
          laneResumeArgsFor: sessionResumeMod.resumeArgsForWorker,
          // AI-431 SR-WPB (WP-D verify finding 1): the whitelist missed this
          // NEW export — without it the fork branch's briefing pointer was
          // dead in production while both test harnesses passed (they inject
          // the seam by hand).
          laneSessionTranscriptPath: sessionResumeMod.laneSessionTranscriptPath,
        }
      : {}),
    // WP2c (2026-12-07): the resume-attach gate's availability seam — pa's ONE
    // worker-cooldown reader, off the ALREADY-IMPORTED workers module (its
    // re-export of rate-limits.isWorkerCoolingDown; the same function the
    // failover cascade's autoDispatchEligibility consults). Whitelist line
    // asserted by channel-engine-pa-surface.test.ts.
    workerCoolingDown: workers.isWorkerCoolingDown,
    ...(continuationMod !== undefined
      ? {
          continueLaneConversation: continuationMod.continueLaneConversation,
          // Same finding: the continuation-declined spawn's incumbent pointer.
          laneIncumbentSessionPath: continuationMod.laneIncumbentSessionPath,
        }
      : {}),
    ...(tunablesMod !== undefined
      ? {
          resolveWorkerLlm: tunablesMod.resolveWorkerLlm,
          resolveWorkerEffort: tunablesMod.resolveWorkerEffort,
          // Failover-worker-attribution WP-4 (D12): the PIN-ONLY resolvers —
          // lane provenance uses these, never the display pair above.
          resolveWorkerPinnedLlm: tunablesMod.resolveWorkerPinnedLlm,
          resolveWorkerPinnedEffort: tunablesMod.resolveWorkerPinnedEffort,
        }
      : {}),
    // Failover-worker-attribution WP-4 (2026-10-30): the hop tracker (same
    // module as buildRoutingProvenanceEnv above) + the D10 deterministic
    // running stamp.
    createFailoverHopTracker: routingProvenance.createFailoverHopTracker,
    // Operator model select (2026-11-13): the per-hop word producer (same
    // module) — the whitelist line that arms the lane executor's optional
    // operatorSelectEnv seam (channel-engine-pa-surface.test.ts asserts it).
    operatorSelectEnv: routingProvenance.operatorSelectEnv,
    // prompt-model-steering WP2 (2026-12-06): the bare-pick model-source word
    // producer (same module) + pa's governing-pick rule (the dispatch-decision
    // module already imported for decideLaneDispatch) — the whitelist lines
    // that arm the executor's raw-envelope and PA_ROUTING_MODEL_SOURCE seams.
    modelSourceEnv: routingProvenance.modelSourceEnv,
    firstManualSelect: dispatchDecision.firstManualSelect,
    ...(voiceRunningStampMod !== undefined
      ? { makeVoiceRunningStampHook: voiceRunningStampMod.makeVoiceRunningStampHook }
      : {}),
    // Promise critic (2026-10-16): pa's ONE critic, shared with the bot lane.
    runPromiseCritic: promiseCritic.runPromiseCritic,
    ...(observationsMod !== undefined ? { observations: observationsMod } : {}),
    ...(steerResolveMod !== undefined ? { resolveSteerAuto: steerResolveMod.resolveSteerAuto } : {}),
    ...(followupClassifyMod !== undefined ? { followupClassify: followupClassifyMod } : {}),
    ...(followupAnswerMod !== undefined ? { followupAnswer: followupAnswerMod } : {}),
    ...(notesRefresherMod !== undefined ? { notesRefresher: notesRefresherMod } : {}),
    ...(infraAlertsMod !== undefined
      ? {
          infraAlerts: {
            infraAlertsPath: infraAlertsMod.infraAlertsPath,
            readInfraAlerts: infraAlertsMod.readInfraAlerts,
            pruneInfraAlerts: infraAlertsMod.pruneInfraAlerts,
            writeInfraAlerts: infraAlertsMod.writeInfraAlerts,
          },
        }
      : {}),
    ...(sessionHistoryMod !== undefined ? { sessionHistory: sessionHistoryMod, historyPathHint: sessionHistoryMod.historyPathHint, sessionDigest: sessionHistoryMod.digestSessionSince, findSessionReferences: sessionHistoryMod.findSessionReferences, readReferencedSession: sessionHistoryMod.readReferencedSession, paCopyPath: sessionHistoryMod.paCopyPath } : {}),
    ...(laneLivenessMod !== undefined ? { laneLiveness: laneLivenessMod } : {}),
    getProcessSnapshot: processTree.getProcessSnapshot,
    // Standing-rules injection (2026-11-12 unification; WP-04 profiles phase 2):
    // pa's COMPOSED seam — confirmed feedback rules + the attributed
    // shared-allowlist section — fail-open to '' (never a dispatch gate). The
    // lane key is `<chatId>_<threadId>`; the scope's numeric thread id
    // (`topic:${n}`) is what scopes a topic-scoped rule — global rules flow
    // for every key.
    ...(feedbackRulesMod !== undefined
      ? {
          standingRulesSection: (key: string) => {
            try {
              const suffix = Number(key.slice(key.lastIndexOf('_') + 1));
              return feedbackRulesMod.standingRulesSectionFor(
                { threadId: Number.isFinite(suffix) ? suffix : undefined },
              );
            } catch { return ''; }
          },
        }
      : {}),
  };
}

function disabledEngine(): ChannelEngine {
  return {
    kick: () => {},
    stop: async () => {},
    enabled: () => false,
    runningCount: () => 0,
  };
}

/**
 * Operator model select (2026-11-13, SPEC §1.10): the raw JSON-TEXT pick per
 * task id, read from vi's OWN ledger (`tasks.manual_select`, schema v24 — the
 * per-turn snapshot WP-D's createTask writes). This is the production body of
 * `LaneExecutorDeps.readManualSelects`; the tenant is taken OFF the task row
 * (lane-ledger-sync's established pattern — task-id-keyed read), and ids
 * across tenants each read under their own tenant. Fail-open: a missing row
 * contributes nothing, and ANY fault (missing ledger, schema, read error)
 * returns {} — a no-pick turn is today's byte-identical dispatch, never a
 * dead lane. Exported for the pa-surface guard's functional assertion.
 */
/**
 * WP-7 (member-tenant leak fence, 2026-11-18): the tenant role for one task
 * row's tenant_id, resolved off vi's OWN ledger (the established
 * `readManualSelectsFromLedger` pattern — open, read, close). The carrier
 * self-heal's injection text is role-conditional (`buildTargetInjectionText`
 * `role`/`tenantId`), and an unwired caller renders the OPERATOR frame for a
 * member task — the leak. Fail-closed: `tenantRoleCached` reads 'member' on a
 * missing row and ANY throw answers 'member' here (the inverse failure is a
 * leak); a falsy tenant id keeps the legacy/operator default. Exported for
 * the pa-surface guard's functional assertion.
 */
export function tenantRoleForTask(
  tenantId: string | null | undefined,
  viDir: string = voiceInboxDir()
): TenantRole {
  if (!tenantId) return 'operator';
  let db: ReturnType<typeof openLedger> | undefined;
  try {
    db = openLedger(join(viDir, 'ledger.sqlite'));
    return tenantRoleCached(db, tenantId);
  } catch {
    return 'member';
  } finally {
    try { db?.close(); } catch { /* already closed */ }
  }
}

export async function readManualSelectsFromLedger(
  viDir: string,
  taskIds: readonly string[],
): Promise<Record<string, string | null>> {
  if (taskIds.length === 0) return {};
  let db: ReturnType<typeof openLedger> | undefined;
  try {
    db = openLedger(join(viDir, 'ledger.sqlite'));
    const out: Record<string, string | null> = {};
    const byTenant = new Map<string, string[]>();
    const seen = new Set<string>();
    for (const id of taskIds) {
      if (seen.has(id)) continue;
      seen.add(id);
      const row = db
        .prepare('SELECT tenant_id FROM tasks WHERE task_id = ?')
        .get(id) as { tenant_id: string } | undefined;
      if (!row) continue;
      const list = byTenant.get(row.tenant_id) ?? [];
      list.push(id);
      byTenant.set(row.tenant_id, list);
    }
    for (const [tenant, ids] of byTenant) {
      for (const [k, v] of manualSelectsForTasks(db, tenant, ids)) out[k] = v;
    }
    return out;
  } catch {
    return {};
  } finally {
    try { db?.close(); } catch { /* already closed */ }
  }
}

/**
 * prompt-model-steering WP2 (2026-12-06): the ledger `created_at` per task id
 * (ISO-8601 Z strings — the vi ledger's uniform created_at shape), the
 * production body of `LaneExecutorDeps.readTaskCreatedAt` and the SAME
 * open/read/close fail-open pattern as readManualSelectsFromLedger above.
 * decideLaneDispatch consumes this as the fold's newest-task clock; without a
 * caller that supplies it WP1's clock-driven fold governance stays on the
 * position fallback (dead code on steer-folded paths). Fail-open: a missing
 * row contributes nothing, and ANY fault returns {} — a clock-less ask is
 * exactly the documented position fallback, never a dead lane. Exported for
 * the pa-surface guard's functional assertion.
 */
export async function readTaskCreatedAtFromLedger(
  viDir: string,
  taskIds: readonly string[],
): Promise<Record<string, string | number>> {
  if (taskIds.length === 0) return {};
  let db: ReturnType<typeof openLedger> | undefined;
  try {
    db = openLedger(join(viDir, 'ledger.sqlite'));
    const out: Record<string, string | number> = {};
    const seen = new Set<string>();
    for (const id of taskIds) {
      if (seen.has(id)) continue;
      seen.add(id);
      // created_at is a plain ledger column, so one id-keyed probe per id is
      // the whole read — no per-tenant grouping like the pick map above needs.
      const row = db
        .prepare('SELECT created_at FROM tasks WHERE task_id = ?')
        .get(id) as { created_at: string } | undefined;
      if (!row) continue;
      out[id] = row.created_at;
    }
    return out;
  } catch {
    return {};
  } finally {
    try { db?.close(); } catch { /* already closed */ }
  }
}

/** N-D1 / N-D2: the pwa thread store's caps (phase-D spec D-D4). */
export const PWA_MAX_GOAL_CHARS = 1_000_000;
export const PWA_MAX_VOICE_TASK_IDS = 200;

export async function startChannelEngine(deps: ChannelEngineDeps = {}): Promise<ChannelEngine> {
  const log = deps.logFn ?? consoleLog;

  // Gate arm 1 (frozen): the rollback env kills the engine BEFORE any pa
  // import — a disabled engine touches nothing (the G4.2 zero-file-access
  // contract: no pa surface is ever resolved on this path).
  if (process.env.PA_VOICE_INBOX_ENGINE === '0') {
    log('info', 'pwa channel engine disabled via PA_VOICE_INBOX_ENGINE=0');
    return disabledEngine();
  }

  // Resolve the pa surface ONCE — a resolution failure disables the engine
  // (warn) and never stops the server.
  let pa: PaSurface;
  try {
    pa = await (deps.loadPa ?? loadEnginePa)();
  } catch (err) {
    log('warn', `pwa channel engine disabled — pa/dist could not be resolved: ${(err as Error).message}`);
    return disabledEngine();
  }

  // Gate arm 2 (frozen): resolveChannels(loadConfig().channels).pwa.enabled
  // truthy — absent channels:/pwa:/enabled ⇒ OFF. Deliberately NOT the
  // literal-false rule: the upgrade-safe default for a NEW component is off.
  let paConfig: Awaited<ReturnType<PaSurface['loadConfig']>>;
  try {
    paConfig = await pa.loadConfig();
  } catch (err) {
    log('warn', `pwa channel engine disabled — config could not be loaded: ${(err as Error).message}`);
    return disabledEngine();
  }
  if (!pa.resolveChannels(paConfig.channels).pwa.enabled) {
    log('info', 'pwa channel engine disabled — channels.pwa.enabled is not set');
    return disabledEngine();
  }

  // D-typeface (frozen): the typed-route drain needs TYPESAFE_API_KEY and the
  // server process may not carry it — merge from the secrets bag, mirroring
  // main.ts's loopRuntimeEnv doctrine (same effect the bot's drain gets).
  let secrets: Record<string, string> = {};
  try {
    secrets = await pa.loadSecrets();
  } catch {
    /* an unreadable secrets file degrades like the bot's: no keys to merge */
  }
  if (process.env.TYPESAFE_API_KEY === undefined && typeof secrets.TYPESAFE_API_KEY === 'string') {
    process.env.TYPESAFE_API_KEY = secrets.TYPESAFE_API_KEY;
  }

  const viDir = deps.voiceInboxDirPath ?? voiceInboxDir();
  const pwaQueue = deps.pwaQueuePath ?? join(viDir, 'route-queue-pwa.jsonl');
  const sweepMs = deps.sweepMs ?? 5000;
  const kickMinIntervalMs = deps.kickMinIntervalMs ?? 1000;
  const now = deps.nowFn ?? Date.now;

  // The pwa thread store's root and caps, and the follow-up / notes / reader
  // knobs (read once — a change is a server restart). On a config load error
  // the notes engine and the reader use their defaults.
  let followupsUndoMs = 10_000;
  let followupsDecideMs: number | undefined;
  let followupsAnswerMs: number | undefined;
  let threadNotesCfg: Partial<ReturnType<typeof loadVoiceInboxConfig>> = {};
  let askReaderCfg: { budgetMs: number; maxRounds: number; maxBudgetUsd: number; maxConcurrent: number; evidenceMb: number } = {
    budgetMs: 300 * 1000,
    maxRounds: 24,
    maxBudgetUsd: 1,
    maxConcurrent: 3,
    evidenceMb: 64,
  };
  try {
    const vi = loadVoiceInboxConfig(deps.configPath);
    threadNotesCfg = vi;
    followupsUndoMs = (vi.followupsUndoSeconds ?? 10) * 1000;
    if (vi.followupsDecideSeconds !== undefined) followupsDecideMs = vi.followupsDecideSeconds * 1000;
    if (vi.followupsAnswerSeconds !== undefined) followupsAnswerMs = vi.followupsAnswerSeconds * 1000;
    askReaderCfg = {
      budgetMs: (vi.askReaderSeconds ?? 300) * 1000,
      maxRounds: vi.askReaderRounds ?? 24,
      maxBudgetUsd: (vi.askReaderMaxCents ?? 100) / 100,
      maxConcurrent: vi.askReaderConcurrency ?? 3,
      evidenceMb: vi.askReaderEvidenceMb ?? 64,
    };
  } catch {
    /* defaults above */
  }
  pa.threadStore.configureThreadStore({
    channel: 'pwa',
    rootDir: () => join(viDir, 'lane-threads'),
    maxRunning: deps.maxConcurrentPerLane ?? laneConcurrency(),
    maxGoalChars: PWA_MAX_GOAL_CHARS,
    maxVoiceTaskIds: PWA_MAX_VOICE_TASK_IDS,
    emitTopicEvents: false,
    // Follow-ups v2: how taken follow-up items read to the worker (the
    // correction first) and whether a taken item is still unanswered. Set
    // even when the follow-up engine failed to start: items already on
    // records are still delivered, and an answered one is never re-delivered.
    ...followupStoreHooks(pa),
  });

  // voice_inbox.inbox_topic — the ONE lane admitted with slotPriority
  // 'routing' (§1.6). The engine tolerates an absent/invalid config here
  // (server.ts already hard-fails before reaching the engine; tests run
  // without voice_inbox config at all).
  let inboxTopic: string | undefined;
  try {
    inboxTopic = loadVoiceInboxConfig(deps.configPath).inboxTopic;
  } catch {
    inboxTopic = undefined;
  }

  // --- Executor + steer wiring ------------------------------------------------
  const execDeps: LaneExecutorDeps = {
    pa,
    voiceInboxDir: viDir,
    paHomeDir: deps.paHomeDir,
    repoRoot: repoRootFromModule(import.meta.url),
    inboxTopic,
    topicDefaults: paConfig.topic_defaults,
    maxConcurrentPerLane: deps.maxConcurrentPerLane,
    runTurnFn: deps.runTurnFn,
    nowFn: deps.nowFn,
    logFn: log,
    isActiveFn: () => active,
    // Operator model select (2026-11-13, SPEC §1.10): the raw per-task pick
    // map, read from vi's own ledger right before each dispatch's brain ask.
    readManualSelects: (taskIds) => readManualSelectsFromLedger(viDir, taskIds),
    // prompt-model-steering WP2 (2026-12-06): the fold's newest-task clock —
    // the same ledger, the same ids, wired beside the pick map so
    // decideLaneDispatch's clock-driven fold governance is LIVE (without
    // this line the WP1 fix is dead code on steer-folded paths).
    readTaskCreatedAt: (taskIds) => readTaskCreatedAtFromLedger(viDir, taskIds),
  };
  const threadDeps: PwaThreadDeps = {
    laneDeps: execDeps,
    store: pa.threadStore,
    engine: pa.laneEngine,
    pwaLanes: pa.pwaLanes,
    log,
    durability: pa.laneLiveness !== undefined
      ? { laneLiveness: pa.laneLiveness, taskStates: (ids: readonly string[]) => pa.voiceInboxTaskStates(ids) }
      : undefined,
    // Follow-ups v2, answered-while-parked (2026-12-01): at a record's settle,
    // a follow-up the finished (or failed) reply answered is taken off the
    // record before the executor decides whether queued input becomes the next
    // turn. `followups` (declared below) is read when called, never earlier.
    settleFollowups: (input) => followups?.settleRecord(input.key, input.rec) ?? Promise.resolve(),
  };
  const threadSteerDeps: PwaThreadSteerDeps = {
    pa: { ...pa, composeInterruptPrompt: pa.composeInterruptPrompt },
    thread: threadDeps,
    // `voice_inbox.steer_resume` (5 s-cached). Fail-open `?? false` for a test
    // surface that omits the optional PaSurface field.
    steerResume: () => pa.readSteerResumeCached?.() ?? false,
  };

  // Follow-ups v2: the follow-up engine (its items live on thread records).
  // Absent only when its construction threw — see the failure arm below.
  let followups: FollowupEngine | undefined;
  // Conversation Notes + Ask side thread (always on; tuning: `thread_notes_*`).
  // Built BEFORE the follow-ups block so a
  // busy-time Ask lands in the same side thread.
  let notesEngine: ThreadNotesEngine | undefined;
  // Ledger connections this engine opened itself (a caller-supplied `ledgerDb` stays the caller's);
  // stop() closes them so a Windows temp-dir cleanup is not blocked by a held sqlite file.
  const ownedLedgerDbs: Array<ReturnType<typeof openLedger>> = [];
  // One System-surface Attention write (the infra-alerts store) for engine-level
  // alerts: the notes-paused alert and a failed follow-up start.
  const raiseEngineAlert = (key: string, subject: string, body: string): void => {
    const infraAlerts = pa.infraAlerts;
    if (infraAlerts === undefined) return;
    try {
      const path = infraAlerts.infraAlertsPath();
      const at = new Date(now()).toISOString();
      const kept = infraAlerts.pruneInfraAlerts(infraAlerts.readInfraAlerts(path), now()).entries;
      kept[key] = { key, subject, body, refId: '', laneId: '', brief: '', taskId: null, at };
      infraAlerts.writeInfraAlerts(path, kept);
    } catch (err) {
      log('warn', `could not raise the ${key} alert: ${(err as Error).message}`);
    }
  };
  const cfg = threadNotesCfg;
  const answerer = pa.followupAnswer;
  const refresher = pa.notesRefresher;
  if (answerer?.answerThreadQuestion === undefined || refresher === undefined) {
    log('warn', 'the pa assistant modules are missing — conversation notes stay off');
  } else {
    try {
      const db = deps.ledgerDb ?? openLedger(join(viDir, 'ledger.sqlite'));
      if (deps.ledgerDb === undefined) ownedLedgerDbs.push(db);
      const groq = cfg.threadNotesGroqFallback === true;
      const fa = answerer;
      const rd = askReaderCfg;
      notesEngine = createThreadNotesEngine({
        db,
        ...(fa.answerFromEvidence !== undefined
          ? {
              reader: {
                evidence: (t: string, c: string, q: string) => followups?.askEvidence({ tenantId: t, conversationId: c, question: q, kind: 'notes' }) ?? Promise.resolve(undefined),
                release: (d: string) => followups?.releaseEvidence(d) ?? Promise.resolve(),
                answer: async (i: Parameters<NonNullable<typeof fa.answerFromEvidence>>[0]) => evidenceAnswerLike(await fa.answerFromEvidence!({
                  ...i,
                  limits: { maxRounds: rd.maxRounds, maxBudgetUsd: rd.maxBudgetUsd },
                  maxConcurrent: rd.maxConcurrent,
                  allowGroq: groq,
                })),
                budgetMs: rd.budgetMs,
              },
            }
          : {}),
        answerThread: (ev, ms) => answerer.answerThreadQuestion(ev, { budgetMs: ms, allowGroq: groq }),
        refreshNotes: (input, ms) => refresher.refreshConversationNotes(input, { budgetMs: ms, allowGroq: groq }),
        // Schema v30 (2026-12-07): the summary-line refresh rides the same pa module.
        ...(typeof refresher.refreshConversationSummary === 'function'
          ? { refreshSummary: (input: Parameters<typeof refresher.refreshConversationSummary>[0], ms: number) => refresher.refreshConversationSummary(input, { budgetMs: ms, allowGroq: groq }) }
          : {}),
        readRunningHistory: (t, c) => followups?.sessionHistory(t, c) ?? Promise.resolve(undefined),
        deepSearch: (t, c, q, a) => followups?.deepSearch(t, c, q, a) ?? Promise.resolve(undefined),
        raiseAttention: raiseEngineAlert,
        spokenSave: cfg.threadNotesSpokenSave !== false,
        historyMaxChars: cfg.threadNotesHistoryMaxChars ?? 800000,
        quietMs: (cfg.threadNotesQuietSeconds ?? 45) * 1000,
        answerBudgetMs: (cfg.threadNotesAnswerSeconds ?? 30) * 1000,
        refreshBudgetMs: 60000,
        dailyCap: cfg.threadNotesDailyCalls ?? 400,
        now,
        log,
      });
      log('info', 'conversation notes on');
    } catch (err) {
      log('warn', `conversation notes could not start: ${(err as Error).message}`);
      notesEngine = undefined;
    }
  }
  try {
    const db = deps.ledgerDb ?? openLedger(join(viDir, 'ledger.sqlite'));
    if (deps.ledgerDb === undefined) ownedLedgerDbs.push(db);
    const fDeps = followupEngineDeps({
      pa,
      db,
      voiceInboxDir: viDir,
      paHomeDir: deps.paHomeDir ?? paHome(),
      repoRoot: repoRootFromModule(import.meta.url),
      inboxTopic,
      undoMs: followupsUndoMs,
      ...(followupsDecideMs !== undefined ? { decideBudgetMs: followupsDecideMs } : {}),
      ...(followupsAnswerMs !== undefined ? { answerBudgetMs: followupsAnswerMs } : {}),
      pump: (key) => pumpPwaThreads(key, threadDeps),
      fire: (key, recs) => firePwaRecords(key, recs, threadDeps),
      isWatched: (key, id) => isAdoptionWatched(key, id),
      // One owner per orphan: the lane reconciler's A3 (it carries the
      // follow-up items to its re-dispatch) when it is wired — the same
      // condition reconcileDeps is built under below — else this engine.
      ownsOrphans: () => !(pa.laneLiveness !== undefined && pa.getProcessSnapshot !== undefined),
      reader: askReaderCfg,
      ...(notesEngine !== undefined
        ? {
            askThread: {
              context: (t: string, c: string) => notesEngine!.busyContext(t, c),
              record: (i: Parameters<ThreadNotesEngine['recordBusyAsk']>[0]) => notesEngine!.recordBusyAsk(i),
            },
          }
        : {}),
      log,
    });
    followups = (deps.createFollowupEngineFn ?? createFollowupEngine)(fDeps);
    if (fDeps.reader !== undefined) {
      try { pa.followupAnswer?.warmReader?.(); } catch { /* best-effort */ }
      log('info', `ask reader on (budget ${Math.round(fDeps.reader.budgetMs / 1000)} s)`);
      log('info', 'follow-ups: widened routing on (ask reads existing material; redirect also takes additions)');
    }
    log('info', `follow-ups v2 on (undo window ${Math.round(followupsUndoMs / 1000)} s)`);
  } catch (err) {
    // Fail loud: the server keeps serving, busy-conversation messages queue
    // as plain turns until a clean restart, and the operator is paged.
    const message = (err as Error).message;
    log('error', `follow-ups could not start: ${message}`);
    raiseEngineAlert(
      'followups-start-failed',
      'Follow-ups could not start',
      `The app server started without the follow-up engine: ${message}. Messages sent into a busy conversation queue as plain turns until the server restarts cleanly.`,
    );
    followups = undefined;
  }
  if (followups === undefined && deps.ledgerDb !== undefined) {
    // No follow-up engine this run (a failed start): follow-ups it had not
    // decided yet would otherwise wait forever — send them down the ordinary
    // placement path. Ones already on a lane record are delivered by the record.
    void releaseUndecidedFollowups(deps.ledgerDb, {
      voiceInboxDir: viDir,
      inboxTopic,
      log,
    }).catch((err: unknown) => log('warn', `follow-up release failed: ${(err as Error).message}`));
  }
  const fleetWake: FleetWakeState = { dispatchable: false };

  // Dispatch-durability WP-9b: the in-server lane reconciler, riding the
  // existing tick (no new timer). `conversationOf` is the claim-time resolver
  // (records with no stored conversationId still fold correctly) falling back
  // to the record's own id. Absent seams (an older pa/dist, or a hand-built
  // test surface) skip the step entirely.
  const claimConversationKey = claimConversationKeyFor(threadDeps);
  const reconcileDeps: LaneReconcileDeps | undefined =
    pa.laneLiveness !== undefined && pa.getProcessSnapshot !== undefined
      ? {
          store: pa.threadStore,
          laneEngine: pa.laneEngine,
          laneLiveness: pa.laneLiveness,
          listWorkerPids: pa.listWorkerPids,
          getProcessSnapshot: pa.getProcessSnapshot,
          stopWorkerByResource: pa.stopWorkerByResource,
          voiceInboxTaskStates: (ids) => pa.voiceInboxTaskStates(ids),
          conversationOf: (rec: ThreadRecord) => claimConversationKey?.(rec) ?? rec.conversationId,
          isAdoptionWatched,
          log,
          now,
        }
      : undefined;

  // --- Drains (frozen wiring §1.5) ---------------------------------------------
  const typedRouteDrain = pa.createVoiceInboxTypedRouteDrain();
  const routeDrain = pa.createRouteQueueDrain({
    injectFn: (entry) => enqueueRouteRecord(entry, threadDeps),
    cancelFn: (entry) => handlePwaThreadCancel(entry, threadSteerDeps),
    steerFn: (entry) => steerIntoPwaThreads(entry, threadSteerDeps),
    // routing-brain-owns-dispatch (2026-10-19): an 'auto' steer entry — the
    // client did not pick a mode — is settled by the routing brain, at most
    // once per entry, inside the queue-file lock. Absent seam (an older
    // pa/dist): the entries hold and settle queue at their deadline, exactly
    // as before this wave.
    ...(pa.resolveSteerAuto !== undefined
      ? { steerResolveFn: (entry: Parameters<NonNullable<PaSurface['resolveSteerAuto']>>[0]) => pa.resolveSteerAuto!(entry) }
      : {}),
    channelPolicy: {
      own: 'pwa',
      // Second moat on the pwa file: a foreign (telegram) line in the pwa
      // queue is consumed with a drop-warn — the engine owns no telegram
      // handoff path (the bot drain's heal direction, inverted).
      onForeign: (entry, _raw) => {
        log('warn', 'dropping a telegram-channel line found in the pwa route queue', {
          q_id: String(entry.q_id), chat_id: entry.chat_id, thread_id: entry.thread_id,
        });
        return 'handled';
      },
    },
    taskStatesFn: pa.voiceInboxRouteHoldStates,
    typedRouteFn: (taskId, state) => typedRouteDrain.gate(taskId, state),
    conversationTaskIdsFn: (conv) => pa.voiceInboxConversationState(conv).taskIds,
    foldPrefix: pa.STEER_PREFIX_FOLD,
    lateSteerPrefixFor: (mode) => pa.steerPrefixFor(mode === 'interrupt' ? 'interrupt' : 'queue'),
    isPastDeadline: (ts) => pa.isPastSteerDeadline(ts),
    admissionFn: (taskIds) => pa.voiceInboxConversationAdmission(taskIds),
    recordFn: (ops) => { void pa.recordConversationOps(ops); },
    // Hold-release briefing (AI-459 follow-up, 2026-10-17): a held steer the
    // drain releases as a fresh turn reaches a worker that holds nothing —
    // hand it the same conversation briefing the route-built entries carry.
    // The ledger is opened per release (releases are rare) and always closed;
    // a failure here is the drain seam's own fail-open (warn + inject without
    // the briefing), never a dropped turn.
    releasedSteerBriefingFn: (entry) => {
      let db: ReturnType<typeof openLedger> | undefined;
      try {
        db = openLedger(join(viDir, 'ledger.sqlite'));
        return briefingForReleasedSteer(db, entry);
      } finally {
        try { db?.close(); } catch { /* already closed */ }
      }
    },
    // Carrier self-heal (brief-04 WP-F): wire readTaskRowFn + composeCarrierEntryFn
    // so a stranded routed marker repairs within ~2 min via the drain's give-up
    // arm. readTaskRowFn reads the task row from the ledger (fail-open);
    // composeCarrierEntryFn mirrors bridgeWriter.buildTargetInjectionText.
    readTaskRowFn: (taskId) => Promise.resolve(pa.voiceInboxTaskRow(taskId)),
    composeCarrierEntryFn: (task) => {
      const allNull =
        (task.device_os ?? '') === '' &&
        (task.device_install ?? '') === '' &&
        (task.device_timezone ?? '') === '' &&
        (task.device_locale ?? '') === '';
      const device: DeviceMetaInput | undefined = allNull ? undefined : {
        device_os: task.device_os || null,
        device_install: task.device_install || null,
        device_timezone: task.device_timezone || null,
        device_locale: task.device_locale || null,
      };
      return buildTargetInjectionText({
        taskId: task.task_id,
        requestText: task.request_text,
        reason: task.reason,
        repoRoot: repoRootFromModule(import.meta.url),
        device,
        // WP-7 (member-tenant leak fence): the carrier self-heal is one of the
        // replay paths — a member task must never receive the operator frame.
        role: tenantRoleForTask(task.tenant_id),
        tenantId: task.tenant_id,
      });
    },
    // WP-2 self-heal dedup (2026-11-03 seamless supervision): proof-of-delivery
    // probe for the drain's hold-expiry arm — true iff the destination topic's
    // thread store holds a thread record whose voiceTaskIds include the task
    // with a NON-terminal status ('queued'/'running'; done/failed/cancelled are
    // terminal). A live thread record proves the carrier LANDED, independent of
    // worker start, so the stale marker drops without a duplicate rescue
    // carrier. ANY throw → warn + resolve false (fail-open = today's append).
    destinationThreadProbeFn: async (destKey: string, taskId: string): Promise<boolean> => {
      try {
        const threads = await pa.threadStore.listThreads(destKey);
        return threads.some(
          (rec) =>
            (rec.voiceTaskIds ?? []).includes(taskId) &&
            rec.status !== 'done' &&
            rec.status !== 'failed' &&
            rec.status !== 'cancelled',
        );
      } catch (err) {
        log('warn', `destination thread probe failed; treating as not-proven (the self-heal may re-deliver): ${(err as Error).message}`, {
          destKey,
          taskId,
        });
        return false;
      }
    },
  });
  const transcribeDrain = pa.createVoiceInboxTranscribeDrain();

  // Restart adoption of the unified store. vi-ccef30fbacac (2026-10-18):
  // the blanket drop became the three-arm adoption — a dispatch the OS
  // still proves alive is left running and watched (it self-closes its
  // ledger task); a dead dispatch with a captured session resumes straight
  // away (one queued record carrying the resume pointer); only a dead
  // dispatch with no session takes today's drop. Fail-open doctrine: ANY
  // adoption error — including the observations seam being absent — takes
  // today's blanket drop. A misfire must never be worse than status quo.
  try {
    if (pa.observations === undefined) throw new Error('observations seam absent');
    // Dispatch-durability WP-9c/9b: arm (d) needs ledger task states, and arm
    // (a) needs WORKER evidence (worker-pids + one process snapshot) beside
    // the observation pid — ONE read of each per adoption scan, memoized.
    let workerEvidence:
      | Promise<{
          entries: import('../../../pa/dist/src/worker-pids.js').WorkerPidEntry[];
          snapshot: ReadonlyMap<number, import('../../../pa/dist/src/process-tree.js').ProcessRecord>;
        }>
      | undefined;
    const readWorkerEvidence = () => {
      if (workerEvidence === undefined) {
        const snapshotFn = pa.getProcessSnapshot;
        if (snapshotFn === undefined) return undefined;
        workerEvidence = Promise.all([pa.listWorkerPids(), snapshotFn()]).then(([entries, snapshot]) => ({
          entries,
          snapshot,
        }));
      }
      return workerEvidence;
    };
    const adoptionDeps: RestartAdoptionDeps = {
      store: pa.threadStore,
      log,
      readLive: () => pa.observations!.readLiveDispatches(),
      taskStates: async (ids) => pa.voiceInboxTaskStates(ids),
      ...(pa.laneLiveness !== undefined && pa.getProcessSnapshot !== undefined
        ? {
            liveWorkerPid: async (resource: string, dispatchId: string | undefined) => {
              const evidence = await readWorkerEvidence();
              if (evidence === undefined) return undefined;
              return pa.laneLiveness!.findLiveWorkerPid(resource, dispatchId, evidence.entries, evidence.snapshot);
            },
            stopWorker: (resource: string, dispatchId: string | undefined) =>
              pa.stopWorkerByResource(resource, undefined, dispatchId),
          }
        : {}),
    };
    const outcome = await scanRunningPwaThreads(adoptionDeps);
    log(
      'info',
      `restart adoption: ${outcome.scanned} running record(s) — ${outcome.watched} watched (alive), ${outcome.resumed} resumed, ${outcome.dropped} dropped to the fallback, ${outcome.closed} closed (every task already finished)`,
      {}
    );
  } catch (err) {
    log('warn', `restart adoption scan failed, taking today's blanket drop: ${(err as Error).message}`, {});
    await dropRunningPwaThreads({ store: pa.threadStore, log });
  }

  // --- Tick loop -----------------------------------------------------------------
  let active = true;
  let tickInFlight: Promise<void> | null = null;
  let tickScheduled: NodeJS.Timeout | null = null;
  let lastTickAt = 0; // the sweep's own event-kick cadence tracker (allowlisted)

  // Audit-fix wave AF-12: a tick that a kick() scheduled (a route-queue append
  // — a voice upload's own inbox entry among them — or the change watcher)
  // lets the transcribe drain scan at once; sweep ticks keep its throttle.
  let kickPending = false;

  async function tick(): Promise<void> {
    if (!active) return;
    lastTickAt = now();
    const freshKick = kickPending;
    kickPending = false;
    // Transcribe kick BEFORE the route drain — bot parity, claim-safe
    // (acquireTranscribeClaim skips a busy claim; the kick itself is
    // synchronous and never throws).
    try {
      transcribeDrain.kick({ bypassScanThrottle: freshKick });
    } catch (err) {
      log('warn', `transcribe drain kick failed: ${(err as Error).message}`);
    }
    try {
      await routeDrain(pwaQueue);
    } catch (err) {
      log('warn', `route queue drain failed: ${(err as Error).message}`, { queuePath: pwaQueue });
    }
    try {
      if (pa.anyAutoDispatchableWorker !== undefined) {
        await wakePwaParkedOnFleetReturn(threadDeps, fleetWake, pa.anyAutoDispatchableWorker);
      }
      await pumpAllPwaThreads(threadDeps);
    } catch (err) {
      log('warn', `lane pump sweep failed: ${(err as Error).message}`);
    }
    // Dispatch-durability WP-9b: reconcile the PWA lane store AFTER the pump —
    // all-terminal close, duplicate supersede, orphan re-dispatch, overdue
    // warn, then the per-task lane statuses. Unified engine only (D5).
    if (reconcileDeps !== undefined) {
      await reconcilePwaLanes(reconcileDeps).catch((err) =>
        log('warn', `lane reconcile failed: ${(err as Error).message}`)
      );
    }
    // Follow-ups v2: decide / act / repair — NOT awaited (a brain ask may take
    // seconds; the pump and the drains never wait on it). Single-flight inside.
    if (followups !== undefined) {
      void followups.tick().catch((err: unknown) => log('warn', `follow-up tick failed: ${(err as Error).message}`));
    }
    if (notesEngine !== undefined) void notesEngine.tick().catch((err: unknown) => log('warn', `thread notes tick failed: ${(err as Error).message}`));
  }

  function scheduleTick(): void {
    if (!active || tickScheduled !== null) return;
    const delay = Math.max(0, kickMinIntervalMs - (now() - lastTickAt));
    tickScheduled = setTimeout(() => {
      tickScheduled = null;
      if (!active || tickInFlight !== null) {
        // A kick landing while a tick is in flight must not be lost — re-arm
        // so the work waits for the in-flight tick instead of the sweep
        // (≤1 s live cadence; a bounded ms-scale retry at 0). scheduleTick's
        // own active guard makes the !active arm a no-op.
        scheduleTick();
        return;
      }
      tickInFlight = tick().finally(() => {
        tickInFlight = null;
      });
      void tickInFlight;
    }, delay);
    tickScheduled.unref?.();
  }

  const sweep = setInterval(() => {
    if (tickInFlight !== null) return;
    tickInFlight = tick().finally(() => {
      tickInFlight = null;
    });
    void tickInFlight;
  }, sweepMs);
  sweep.unref?.();

  // Heartbeats for adopted workers and live tracked runs (no dispatch await).
  const liveness = startLivenessSweep(
    { store: pa.threadStore, log, watched: listAdoptionWatched, isActive: () => active },
    deps.livenessSweep,
  );

  void pumpAllPwaThreads(threadDeps).catch(() => {});

  return {
    kick: () => { kickPending = true; scheduleTick(); },
    stop: async () => {
      active = false;
      if (tickScheduled !== null) {
        clearTimeout(tickScheduled);
        tickScheduled = null;
      }
      clearInterval(sweep);
      liveness.stop();
      notesEngine?.stop();
      if (tickInFlight !== null) await tickInFlight.catch(() => {});
      for (const owned of ownedLedgerDbs.splice(0)) { try { owned.close(); } catch { /* already closed */ } }
      // In-flight dispatches are LEFT RUNNING (v1: no mid-run cancel) — they
      // complete and settle on their own; on process death the orphan reaper
      // owns them (spawnedBy-dead ⇒ reaped ⇒ fallback re-delivers). stop()
      // deliberately does NOT await them — a hung worker would otherwise hold
      // shutdown open for the whole worker timeout.
    },
    enabled: () => true,
    runningCount: () => pa.laneEngine.activeThreadExecutions.size,
    ...(followups !== undefined ? { followups } : {}),
    ...(notesEngine !== undefined ? { notesEngine } : {}),
  };
}
