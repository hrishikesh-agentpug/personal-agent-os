/**
 * Lane executor (channel wave W2 WP-4, frozen contract §1.6 + §1.8) — the
 * dispatch-preparation half of the voice-inbox PWA channel engine.
 *
 * The thread adapter (pwa-thread-adapter.ts) owns admission, claiming and
 * settling; this module turns one `LaneDispatch` into the prompt and the
 * `runWithFailover` options of a single dispatch on its own
 * `pwa-<key>-th<n>` resource, writes the claims-log line, and harvests the
 * worker's PA_META envelope (§1.8):
 *
 *   prepareLaneDispatch(job) → runWithFailover(buildPwaPrompt(...)) →
 *   runPwaMetaActions.
 *
 * Dispatch contract (frozen §1.6): fresh headless turns — no CLI session
 * resume (the conversation briefing inside the injection text carries the
 * context; D-session). `harvestWindowMs` is deliberately unset: server death
 * ⇒ spawnedBy-dead ⇒ orphan reaper kills the tree ⇒ the fallback's
 * dead-dispatch arm redelivers (the thin-engine doctrine).
 *
 * Who runs is NOT decided here (unified-routing-brain phase A, WP-A4a):
 * `decideLaneDispatch` (pa core) answers once per dispatch, and this file only
 * FORWARDS the answer — the router's `candidateOrder` + per-hop model/effort,
 * and one provenance word from the single pa-core stamp producer. Tunables
 * still ride `topic_defaults[key]`, but their role changed: a `worker` there
 * is a DEPRECATED PIN (it reaches the brain as `lanePin`; whether it steers
 * dispatch is the brain's call), and `model`/`effort` are the env-provenance
 * stamps used only when the router did not hand this hop its own. A surface
 * without the decision seam dispatches the static worker order.
 *
 * This module is pa-free at import time: every pa/dist symbol arrives through
 * the `pa` field of `LaneExecutorDeps` (the engine's lazily-imported
 * PaSurface), so `server --check` and the unit tests never need pa built.
 */

import { appendFileSync, existsSync, mkdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { randomUUID } from 'node:crypto';
import { spawn as nodeSpawn } from 'node:child_process';
import { paHome, voiceInboxDir } from './config.js';
import { resolvePythonCommand } from './python-command.js';
import type { LaneSteerKind } from './channel-engine-lanes.js';
import { repoRootFromModule } from './repo-root.js';

const MODULE = 'channel-engine';

/** One dispatch's job record — the §1.5 LaneDispatch shape (q_id rides along
 *  for audit). */
export interface LaneDispatch {
  key: string;
  th: number;
  resource: string;
  task_ids: string[];
  text: string;
  q_id: string;
  started_at: string;
  /** W4 (§1.9): the queued row's append ts — the claims log's queue-delay
   *  input. Claim-object only. */
  queued_ts?: string;
  /** W4 (§1.10): the steer-arm marker — when set the dispatch stamps
   *  PA_ROUTING_STEER/PA_ROUTING_STEER_BY into the worker env. */
  steer?: LaneSteerKind;
  /** Phase B (WP-B9): the brain carry that rode the route line, re-validated
   *  here at dispatch — a carried turn is applied, not asked about. */
  decision?: Record<string, unknown>;
  /** Set on a turn that applies a redirect: the routing brain is asked afresh
   *  and `decision` is only the fallback. `drained` = the queued words this
   *  turn delivers, when they are not already in `text`. */
  redirect?: { drained?: string };
  /** Answer turn (operator, 2026-12-09): the turn resumes a task with the
   *  operator's answer, so the routing brain is asked afresh with the answer
   *  and its question leading the text. Set per dispatch by the adapter
   *  (`readAnswerTurn`); never stored. */
  answer?: { leadText: string };
  /** Phase B (serial claims): the conversation this dispatch serves. */
  conversation_id?: string;
  /** Phase B: set when 2+ queued rows were folded into this dispatch. */
  batch_task_ids?: string[];
  /** SR-WP-D: the record's advisory briefing pointer (the prior CLI session's
   *  transcript path) forwarded from `pwa.priorSessionPath`. Rendered as the
   *  fresh base briefing's `## Previous session log` section; never serialized
   *  into the claims log. The resume-refused fork re-resolves its own path
   *  from the captured session instead. */
  prior_session_path?: string;
  /** §0.5: the intake brain's resume answer, from `pwa.resume`. With a wake
   *  it picks the provenance word ('router-resume' attached / 'premise-failed'
   *  refused); 'fresh' NEVER re-attaches a session (the wake arm already
   *  spawned instead — the word is 'router-fresh'); absent ⇒ the floor words. */
  resume?: 'resume' | 'fresh';
}

/** The pa/dist surface the executor consumes — a structural subset of
 *  channel-engine.ts's `PaSurface` (that interface IS the resolved-module
 *  set; this field stays minimal so the executor's seam is auditable). */
export interface LaneExecutorPa {
  runWithFailover: (
    prompt: string,
    options: Record<string, unknown>,
  ) => Promise<{ result: { output: string; parkedBehindTrackedRun?: boolean }; worker: string }>;
  loadSecrets: () => Promise<Record<string, string>>;
  listWorkerPids: () => Promise<Array<{ skill: string; dispatchId?: string }>>;
  parsePaMeta: (output: string) => { cleaned: string; meta: unknown };
  PA_META_PROTECTED_SKILLS: ReadonlySet<string>;
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  validateWatchInput: (input: any) => { ok: true } | { ok: false; error: string };
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  addWatchJob: (input: any) => Promise<{ ok: true; watch?: { id?: string } } | { ok: false; error: string }>;
  appendKbNote: (domain: string, note: string) => Promise<boolean>;
  readTopicRegistry: () => Array<{ key: string; name: string; description?: string }>;
  extractVoiceInboxTaskIds: (text: string) => string[];
  PWA_WORKER_RULES: string;
  // --- unified-routing-brain phase A (WP-A4a) — the dispatch decision seam ---
  //
  // All FOUR are OPTIONAL, and that is the whole point: every stub in every
  // existing test keeps compiling untouched, and a surface that carries none
  // of them dispatches exactly as it did before phase A. Type-only specifiers
  // (`typeof import('...')`) vanish at emit, so the module stays pa-free at
  // import time and `server --check` still runs without pa built.
  //
  // `loadDispatchConfig` is a NEW field, NOT `loadConfig`: the engine's narrow
  // `PaSurface.loadConfig` returns only `{channels, topic_defaults}` and test
  // stubs depend on that shape, while the router needs the WHOLE config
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
   *  hop, else 'overridden' (all-or-nothing; WP-A owns the computation).
   *  OPTIONAL like every seam — absent, no operator-select env key is ever
   *  stamped. */
  operatorSelectEnv?: typeof import('../../../pa/dist/src/lib/routing-provenance.js').operatorSelectEnv;
  /** prompt-model-steering WP2 (2026-12-06, §2.6/§3.2 edit 4): the bare-pick
   *  model-source word producer (PA_ROUTING_MODEL_SOURCE — 'prefs-row' |
   *  'worker-default'). OPTIONAL like every seam — absent, the key is never
   *  stamped and every dispatch stays byte-identical. */
  modelSourceEnv?: typeof import('../../../pa/dist/src/lib/routing-provenance.js').modelSourceEnv;
  /** prompt-model-steering WP2 (2026-12-06): pa's ONE governing-pick rule —
   *  the newest parseable envelope across the fold (by the ledger created_at
   *  clock when taskCreatedAt is supplied, else by position). The executor
   *  calls it on the SAME map it hands decideLaneDispatch, so the RAW
   *  envelope the operatorSelectEnv stamp receives governs exactly the ask
   *  the decision answered. OPTIONAL like every seam — absent, the stamp's
   *  `picked` arg stays undefined (today's two-arg shape). */
  firstManualSelect?: typeof import('../../../pa/dist/src/lib/model-router/dispatch-decision.js').firstManualSelect;
  /** Phase B (WP-B9): the brain-carry validator, so the lane can APPLY a
   *  decision it was handed instead of asking again. Optional like the four
   *  above — absent, a lane behaves exactly as phase A left it. */
  parseBrainCarry?: typeof import('../../../pa/dist/src/lib/model-router/brain.js').parseBrainCarry;
  /** Phase B (optional: the unit tests' pa-free surfaces omit it). */
  voiceInboxTaskConversationIds?: typeof import('../../../pa/dist/src/lib/voice-inbox-ledger.js').voiceInboxTaskConversationIds;
  /** Answer/redirect fresh asks (2026-12-09): the running turn's newest
   *  work-step progress lines (pa's ONE reader). Dead until `loadEnginePa`
   *  whitelists it. */
  voiceInboxProgressLog?: typeof import('../../../pa/dist/src/lib/voice-inbox-ledger.js').voiceInboxProgressLog;
  recordConversationOps?: typeof import('../../../pa/dist/src/lib/conversation-events.js').recordConversationOps;
  /** Annotation-comments WP-B4 (D7): the ONE-turn worker contract, appended to a resumed multi-id turn. OPTIONAL: absent, no contract. */
  oneTurnContract?: (ids: readonly string[]) => string;
  /** PWA conversation continuation (WP-2, 2026-10-06): the pa-core session +
   *  decider modules, OPTIONAL like the seams above — absent, every lane turn
   *  is the fresh headless dispatch it was before continuation existed. */
  captureLaneSession?: typeof import('../../../pa/dist/src/lib/lane-engine/session-resume.js').captureLaneSession;
  isLaneSessionValid?: typeof import('../../../pa/dist/src/lib/lane-engine/session-resume.js').isLaneSessionValid;
  laneResumeArgsFor?: typeof import('../../../pa/dist/src/lib/lane-engine/session-resume.js').resumeArgsForWorker;
  /** WP2c (2026-12-07): pa's ONE worker-cooldown reader — the availability
   *  seam the failover cascade's own eligibility already consults
   *  (rate-limits.ts isWorkerCoolingDown, re-exported from workers.ts).
   *  OPTIONAL like every seam — absent, captured-session resumes never
   *  consult availability (today's pre-WP2c behavior, byte-identical). When
   *  present, a captured session whose worker carries an ACTIVE bench is
   *  never resumed: the dispatch forks to the fresh prompt (prior result +
   *  session list) and the fresh-dispatch routing — which honors benches —
   *  picks the worker. */
  workerCoolingDown?: typeof import('../../../pa/dist/src/rate-limits.js').isWorkerCoolingDown;
  continueLaneConversation?: typeof import('../../../pa/dist/src/lib/lane-engine/conversation-continuation.js').continueLaneConversation;
  /** SR-WP-D briefing pointer, OPTIONAL like the seams above — absent, no
   *  pointer line is ever added and every spawn stays byte-identical. */
  laneSessionTranscriptPath?: typeof import('../../../pa/dist/src/lib/lane-engine/session-resume.js').laneSessionTranscriptPath;
  laneIncumbentSessionPath?: typeof import('../../../pa/dist/src/lib/lane-engine/conversation-continuation.js').laneIncumbentSessionPath;
  /** Follow-ups v2 (2026-11-15): where a session's history can be read — the
   *  CLI's own file when it is text, else the run-output log. OPTIONAL: absent,
   *  the session list falls back to laneSessionTranscriptPath, then no hint. */
  historyPathHint?: typeof import('../../../pa/dist/src/lib/session-history.js').historyPathHint;
  /** Follow-ups v2: what another CLI's session did (since a time, when its
   *  history is dated), digested from its own history file or pa's output
   *  log. OPTIONAL: absent, the prompt lists the sessions and their files only. */
  sessionDigest?: typeof import('../../../pa/dist/src/lib/session-history.js').digestSessionSince;
  /** Follow-ups v2 (r8): sessions the operator NAMES in a message ("continue
   *  from codex session 0199…") — found and read from the best source
   *  (the CLI's own file → pa's copy → pa's run summaries). OPTIONAL pair:
   *  absent, the message reaches the worker as written and nothing is read. */
  findSessionReferences?: typeof import('../../../pa/dist/src/lib/session-history.js').findSessionReferences;
  /** pa's own copy of a session (its durable session copy, else its latest
   *  run log) — named beside the CLI's own history. OPTIONAL: absent, the
   *  lineage's run log is named when it exists. */
  paCopyPath?: typeof import('../../../pa/dist/src/lib/session-history.js').paCopyPath;
  readReferencedSession?: typeof import('../../../pa/dist/src/lib/session-history.js').readReferencedSession;
  /** AI-426 claim-time continuation (WP7, 2026-10-17): the steer prefix
   *  composer, so a claimed queued-steer record's goal can be stripped back to
   *  the raw operator text the continuation decider is handed (steer-time arm 1
   *  passes raw text; the claim arm matches that contract). OPTIONAL like the
   *  seams above — absent, the claim gate passes the goal verbatim (documented
   *  residual, semantically harmless: the queue-prefix sentence is accurate in
   *  a resumed context too). */
  steerPrefixFor?: (mode: 'queue' | 'interrupt') => string;
  /** Answer-provenance fallback (2026-10-06): the worker's REAL model/effort
   *  (args pin → tunable default → known CLI default), the same resolvers the
   *  Telegram dispatch stamps with. Optional like the seams above — absent, a
   *  hop with no explicit model records none, exactly as before. */
  resolveWorkerLlm?: typeof import('../../../pa/dist/src/lib/tunables.js').resolveWorkerLlm;
  resolveWorkerEffort?: typeof import('../../../pa/dist/src/lib/tunables.js').resolveWorkerEffort;
  /** Failover-worker-attribution WP-4 (2026-10-30, D12): the PIN-ONLY
   *  provenance resolvers — what the run itself will actually be passed.
   *  Lane provenance uses THESE, never the display resolvers above (a
   *  catalog/known default is display-only, never a claim). The display
   *  pair stays on the surface for settings. OPTIONAL like every seam. */
  resolveWorkerPinnedLlm?: typeof import('../../../pa/dist/src/lib/tunables.js').resolveWorkerPinnedLlm;
  resolveWorkerPinnedEffort?: typeof import('../../../pa/dist/src/lib/tunables.js').resolveWorkerPinnedEffort;
  /** Failover-worker-attribution WP-4 (D10, Q3): the deterministic
   *  routed→running stamp hook — on every hop's `starting` it flips the
   *  dispatch's owned voice tasks running with that hop's dispatch id and
   *  env, the same pa-core hook the Telegram threads use. OPTIONAL —
   *  absent, no stamp (the worker's own telemetry call remains). */
  makeVoiceRunningStampHook?: typeof import('../../../pa/dist/src/lib/voice-running-stamp.js').makeVoiceRunningStampHook;
  /** WP-1-park (2026-11-03): pa-core's shared voice-ledger writer and script
   *  resolver — the SAME transport makeVoiceRunningStampHook drives. The parked
   *  dispatch posts its one quiet progress line through it. OPTIONAL like every
   *  seam; absent, the module is loaded lazily at the use-site (guarded), so a
   *  surface that injects neither still posts in production. */
  runVoiceLedgerScript?: typeof import('../../../pa/dist/src/lib/voice-running-stamp.js').runVoiceLedgerScript;
  voiceInboxWorkerScriptPath?: typeof import('../../../pa/dist/src/lib/voice-running-stamp.js').voiceInboxWorkerScriptPath;
  /** Promise critic (2026-10-16, moved into pa): the vi-side unarmed_promise
   *  detector, run at the PA_META harvest seam (the ONE place the server sees
   *  the reply text). Optional like every seam — absent, the lane harvests
   *  exactly as before (no violation rows). */
  runPromiseCritic?: typeof import('../../../pa/dist/src/lib/promise-critic.js').runPromiseCritic;
  /** WP-J build-tier deferral policy (2026-11-05): the ONE ambiguous-deferral
   *  violations writer (the critic pattern, ONE rules-violations.jsonl writer
   *  in pa). Optional like every seam — absent, an ambiguous shape still fails
   *  open, just without the weekly-review row. */
  logAmbiguousDeferral?: typeof import('../../../pa/dist/src/lib/build-tier-deferral.js').logAmbiguousDeferral;
  /** Standing-rules injection (2026-11-12 worker-surface unification): the
   *  operator-confirmed feedback-rules section for a lane key, rendered by pa's
   *  ONE renderer (`renderStandingRulesSection` — the same section the bot's
   *  prompt carries). OPTIONAL like every seam — absent, or returning '', the
   *  prompt stays byte-identical to the pre-seam skeleton (the red/green
   *  contract). loadEnginePa always fills it, fail-open (any error → ''). */
  standingRulesSection?: (threadKey: string) => string;
  /** Member-tenant leak fence (WP-5, 2026-11-18): the member-variant worker
   *  rules — PWA_WORKER_RULES with ONLY the named-entity recall bullet
   *  replaced by the Ecosystem-KB pointer + the out-of-bounds line (WP-4's
   *  export). OPTIONAL like every seam: absent, a member turn falls back to
   *  PWA_WORKER_RULES (loadEnginePa always fills it; the pa-surface guard
   *  asserts presence — a whitelist miss would ship the operator bullet into
   *  her prompt DEAD-seam style). */
  PWA_WORKER_RULES_MEMBER?: string;
  /** The tenant-partitioned lane-key helpers (pa `lane-engine/lane-key.ts`,
   *  WP-2's export). OPTIONAL like every seam — absent, every store key is
   *  the bare routing key (the pre-wave behavior; loadEnginePa always fills
   *  them and the pa-surface guard asserts presence). */
  laneStoreKeyFor?: typeof import('../../../pa/dist/src/lib/lane-engine/lane-key.js').laneStoreKeyFor;
  routingKeyOfStoreKey?: typeof import('../../../pa/dist/src/lib/lane-engine/lane-key.js').routingKeyOfStoreKey;
  isMemberLaneStoreKey?: typeof import('../../../pa/dist/src/lib/lane-engine/lane-key.js').isMemberLaneStoreKey;
  /** Member gates (2026-11-23): default-deny secret allowlist + base-env blanker
   *  (pa `member-env.ts`). A member lane with `filterSecretsForMember` absent
   *  dispatches with NO secrets (fail closed, never the operator's map). */
  filterSecretsForMember?: typeof import('../../../pa/dist/src/lib/member-env.js').filterSecretsForMember;
  memberEnvBlanks?: typeof import('../../../pa/dist/src/lib/member-env.js').memberEnvBlanks;
  /** Account-isolation W4 (WP-5, SPEC §3.2): the member reach-stamp producer
   *  (pa `knowledge-spaces.ts` — the two space env keys, her dir created,
   *  common never). OPTIONAL like every seam: absent, a member lane is
   *  REFUSED (fail closed — never dispatch with no space pointers;
   *  loadEnginePa always fills it and the pa-surface guard asserts it). */
  memberReachEnv?: typeof import('../../../pa/dist/src/lib/knowledge-spaces.js').memberReachEnv;
  /** Account-isolation W4 (WP-5, SPEC §3.6): the member KB-note writer — a
   *  member lane's kb_note lands in HER space's Sources.md, never the
   *  operator's Ecosystem KB. OPTIONAL like every seam: absent, the member
   *  note is refused (fail closed, the plain action notice). */
  appendMemberKbNote?: typeof import('../../../pa/dist/src/lib/kb-note.js').appendMemberKbNote;
  /** The operator writer's own configured-or-not check: it returns false both
   *  for an unset path and for a failed write. Absent, every false is a failure. */
  kbSourcesPath?: typeof import('../../../pa/dist/src/lib/kb-note.js').kbSourcesPath;
}

/** The worker shape `buildHopExtraArgs` is declared over — derived from the
 *  injected function's OWN signature so this module adds no pa import. */
type PaWorkerConfig = Parameters<NonNullable<LaneExecutorPa['buildHopExtraArgs']>>[0];

/** The lane decision's return shape, read off the injected decider. */
type PaLaneDecision = Awaited<ReturnType<NonNullable<LaneExecutorPa['decideLaneDispatch']>>>;
type PaRoutingEnvBuilder = NonNullable<LaneExecutorPa['buildRoutingProvenanceEnv']>;
/** The meta shape the stamp producer consumes (typed off the real builder, so
 *  this module adds no pa import — type-only specifiers vanish at emit). */
type PaRoutingEnvMeta = Parameters<PaRoutingEnvBuilder>[0];

export interface LaneExecutorDeps {
  pa: LaneExecutorPa;
  /** `~/.pa/voice-inbox` override for tests (the claims log lives under it). */
  voiceInboxDir?: string;
  /** `~/.pa` override for the topic-brains workdir + PA_META script paths. */
  paHomeDir?: string;
  /** Repo root for `pa run` and the task_input.py subprocess. */
  repoRoot?: string;
  /** voice_inbox.inbox_topic — the lane that gets slotPriority 'routing'. */
  inboxTopic?: string;
  /** pa config topic_defaults map (tolerant shape — see preferredWorker). */
  topicDefaults?: Record<string, unknown>;
  maxConcurrentPerLane?: number;
  /** Test seam replacing the whole dispatch (prompt build + failover). The
   *  optional `parkedBehindTrackedRun` is the WP-1-park flag a stub may omit —
   *  existing stubs keep their exact shape. */
  runTurnFn?: (job: LaneDispatch) => Promise<{ output: string; worker: string; parkedBehindTrackedRun?: boolean }>;
  /** Test seam for the question/run_skill subprocesses. */
  spawnFn?: typeof nodeSpawn;
  /** Test seam: one reply's kb_note wait budget (default KB_NOTE_WAIT_BUDGET_MS). */
  kbNoteTimeoutMs?: number;
  nowFn?: () => number;
  logFn?: (level: 'info' | 'warn' | 'error', msg: string, ctx?: Record<string, unknown>) => void;
  /** Returns false once the engine is stopping — new claims stop dispatching. */
  isActiveFn?: () => boolean;
  /** Operator model select (2026-11-13, SPEC §1.10): raw JSON-TEXT pick per
   *  task id, read from the vi ledger's tasks.manual_select column (schema
   *  v24; the engine wires it from manualSelectsForTasks + the tenant taken
   *  off the row). OPTIONAL like every seam — absent, no pick is ever read
   *  and every dispatch is byte-identical. */
  readManualSelects?: (taskIds: readonly string[]) => Promise<Record<string, string | null>>;
  /** prompt-model-steering WP2 (2026-12-06): ledger `created_at` per task id
   *  (ISO string or epoch-ms), read from the SAME vi ledger read that
   *  supplies readManualSelects. decideLaneDispatch uses it as the fold's
   *  newest-task clock (verifier F1: landed list order is NOT canonical —
   *  steer folds file ids newest-first, joins oldest-first — so the position
   *  fallback silently mis-picks the governing pick on those paths). THE
   *  WIRING MANDATE: without a caller that supplies this, WP1's clock-driven
   *  fold governance is dead code in production — every steer fold stays on
   *  the position fallback. OPTIONAL like every seam — absent, the ask
   *  carries no taskCreatedAt and the dispatch is byte-identical. */
  readTaskCreatedAt?: (taskIds: readonly string[]) => Promise<Record<string, string | number>>;
}

export type LaneLog = (level: 'info' | 'warn' | 'error', msg: string, ctx?: Record<string, unknown>) => void;

// --- buildPwaPrompt (frozen §1.6 skeleton) ------------------------------------

function istNow(now: number): { date: string; time: string } {
  const d = new Date(now);
  const date = new Intl.DateTimeFormat('en-CA', {
    timeZone: 'Asia/Kolkata', year: 'numeric', month: '2-digit', day: '2-digit',
  }).format(d);
  const time = new Intl.DateTimeFormat('en-GB', {
    timeZone: 'Asia/Kolkata', hour: '2-digit', minute: '2-digit', hour12: false,
  }).format(d);
  return { date, time };
}

/**
 * The frozen prompt skeleton (§1.6 — reproduce this layout exactly):

 *   You are executing a turn in conversation lane "<laneName>" (<key>) on the voice-inbox PWA channel.
 *   Today is <YYYY-MM-DD>. Current time (IST): <HH:MM>.
 *
 *   ## Lane
 *   <laneDescription when present, else omitted>
 *   <brain excerpt: ~/.pa/topic-brains/<key>/BRAIN.md first ~2000 chars when present, else omitted>
 *
 *   [## Previous session log — ONLY when a priorSessionPath is handed in
 *   (SR-WP-D): an advisory pointer at the prior CLI session's transcript,
 *   never its contents]
 *
 *   ## Your turn
 *   <entry.text verbatim>
 *
 *   ## Rules
 *   <PWA_WORKER_RULES>
 */
export function buildPwaPrompt(input: {
  key: string;
  laneName: string;
  laneDescription?: string;
  brainExcerpt?: string;
  priorSessionPath?: string;
  /** Follow-ups v2: a rendered `## Conversation sessions` section
   *  (buildSessionsSection) — the forked turn's list of every session that
   *  worked on the conversation. Takes the prior-session-log slot. */
  sessionsSection?: string;
  /** Follow-ups v2 (r8): buildNamedSessionsSection output, placed right
   *  before `## Your turn`. Absent/empty ⇒ byte-identical prompt. */
  namedSessionsSection?: string;
  /** F2 (2026-10-19 context-block wave): the conversation this turn is bound
   *  to, when the dispatched record carries one. Renders ONE clarifying line
   *  at the end of the ## Lane section — the shared lane's brain excerpt mixes
   *  ALL conversations' work summaries (the verified misdirection vector) —
   *  and absent conversationId the prompt is byte-identical to the legacy
   *  §1.6 skeleton. */
  conversationId?: string;
  text: string;
  rules: string;
  /** 2026-11-12 unification: the standing-rules section (pa's shared
   *  renderer output) placed immediately BEFORE the ## Rules block so the
   *  operator's confirmed behavioral rules read first. Absent/empty ⇒ the
   *  prompt is byte-identical to the legacy §1.6 skeleton. */
  standingRulesSection?: string;
  now?: number;
}): string {
  const { date, time } = istNow(input.now ?? Date.now());
  const laneLines: string[] = [];
  if (input.laneDescription !== undefined && input.laneDescription !== '') {
    laneLines.push(input.laneDescription);
  }
  if (input.brainExcerpt !== undefined && input.brainExcerpt !== '') {
    laneLines.push(input.brainExcerpt);
  }
  if (input.conversationId !== undefined && input.conversationId !== '') {
    laneLines.push(
      'The entries above are lane-wide recent history and may describe OTHER conversations. '
      + `Your turn below is bound to conversation ${input.conversationId} — treat only its own record as this task's context.`,
    );
  }
  const priorSessionSection =
    input.priorSessionPath !== undefined && input.priorSessionPath !== ''
      ? `## Previous session log\n` +
        `The earlier turns of this conversation ran on another CLI session; its transcript is at:\n` +
        `${input.priorSessionPath}\n` +
        `Read it only if you need the exact prior wording. Never assume its contents.\n\n`
      : '';
  return (
    `You are executing a turn in conversation lane "${input.laneName}" (${input.key}) on the voice-inbox PWA channel.\n` +
    `Today is ${date}. Current time (IST): ${time}.\n\n` +
    `## Lane\n` +
    `${laneLines.join('\n\n')}\n\n` +
    (input.sessionsSection ?? priorSessionSection) +
    (input.namedSessionsSection ?? '') +
    `## Your turn\n` +
    `${input.text}\n\n` +
    (input.standingRulesSection ?? '') +
    `## Rules\n` +
    `${input.rules}`
  );
}

// --- topic_defaults[ key ] tolerant shape ------------------------------------
// pa's PaConfig types topic_defaults as Record<string,string> (key → worker
// name); deployments may carry a richer {worker,model,effort} object (the
// spec's `.worker`/`.model`/`.effort` reads). Tolerate both.

interface LaneTunables { worker?: string; model?: string; effort?: string }

function laneTunables(deps: LaneExecutorDeps, key: string): LaneTunables {
  const raw = deps.topicDefaults?.[key];
  if (typeof raw === 'string') return raw === '' ? {} : { worker: raw };
  if (raw !== null && typeof raw === 'object' && !Array.isArray(raw)) {
    const o = raw as Record<string, unknown>;
    return {
      ...(typeof o.worker === 'string' && o.worker !== '' ? { worker: o.worker } : {}),
      ...(typeof o.model === 'string' && o.model !== '' ? { model: o.model } : {}),
      ...(typeof o.effort === 'string' && o.effort !== '' ? { effort: o.effort } : {}),
    };
  }
  return {};
}

// --- lane-claims log (W4, frozen §1.9) ---------------------------------------
// One JSONL line per claimed turn at `<voiceInboxDir>/logs/lane-claims.jsonl` —
// the durable create→dispatch latency record. Appended by the thread adapter
// once a claim is durable (the write never holds a store lock). A claims-log failure warns
// and never stalls a dispatch.

export interface LaneClaimRecord {
  /** ISO claim time. */
  ts: string;
  /** Lane key e.g. '0_5'. */
  key: string;
  /** Minted thread ordinal. */
  th: number;
  q_id: string;
  /** The route-queue line's append ts when known. */
  queued_ts?: string;
  /** `max(0, claimMs - Date.parse(queued_ts))` — ABSENT when queued_ts is
   *  missing or unparseable (honest absence, never a 0 that lies). */
  queue_delay_ms?: number;
}

/** Build the claim line for one accepted claim — pure; exported for tests
 *  (the no-queued_ts arm is the honest seam for a record without an
 *  append ts). */
export function laneClaimRecord(job: LaneDispatch, claimMs: number): LaneClaimRecord {
  const line: LaneClaimRecord = {
    ts: new Date(claimMs).toISOString(),
    key: job.key,
    th: job.th,
    q_id: job.q_id,
    ...(job.queued_ts !== undefined ? { queued_ts: job.queued_ts } : {}),
  };
  if (job.queued_ts !== undefined) {
    const queuedMs = Date.parse(job.queued_ts);
    if (Number.isFinite(queuedMs)) {
      line.queue_delay_ms = Math.max(0, claimMs - queuedMs);
    }
  }
  return line;
}

/** Append one claim line; never throws — a claims-log failure warns and the
 *  dispatch proceeds (same never-throw doctrine as the request logger). */
export function appendLaneClaim(job: LaneDispatch, deps: LaneExecutorDeps, log: LaneLog): void {
  try {
    const logsDir = join(deps.voiceInboxDir ?? voiceInboxDir(), 'logs');
    mkdirSync(logsDir, { recursive: true });
    const line = laneClaimRecord(job, deps.nowFn?.() ?? Date.now());
    appendFileSync(join(logsDir, 'lane-claims.jsonl'), `${JSON.stringify(line)}\n`, 'utf8');
  } catch (err) {
    log('warn', `lane-claims append failed for ${job.resource}: ${(err as Error).message}`, { resource: job.resource });
  }
}

/** The route-entry fields the executor consumes (structural — pa's
 *  RouteQueueEntry is assignable to this). */
export interface ExecutorRouteEntry {
  q_id?: string;
  task_id?: string;
  chat_id: number;
  thread_id: number;
  text: string;
  /** W4 (§1.10): the route-queue line's append ts — carried into the lane
   *  store so a claim measures queue delay from append time, not enqueue. */
  ts?: string;
  /** W4 (§1.10): the deadline arm's steer_mode survives kind-deletion —
   *  its presence marks the queued row 'deadline'. */
  steer_mode?: string;
  /** Phase B (SPEC §2.2): the brain carry the intake arm wrote on the
   *  route-queue line. Validated here, never trusted. */
  decision?: unknown;
  /** §0.5 (routing-brain-owns-dispatch, 2026-10-19): the intake brain's
   *  resume answer (`--resume-answer`), written
   *  by route_task.py for non-steer entries. Forwarded to the continuation
   *  consult and stamped on the created record. */
  resume?: 'resume' | 'fresh';
  /** Contract v8 (unified-lean-resumes, 2026-10-21): the lean payload for a
   *  continued turn (task header + request + attachments + device segment).
   *  Absent on legacy lines; `text` keeps the full cold-start template. */
  lean_text?: string;
  /** Route-queue contract (frozen 8-key prefix, position 4): the tenant the
   *  task belongs to — stamped by EVERY route-line writer (route_task.py
   *  QUEUE_FIELDS, bridge-writer + its callers; pinned by the writer sweep
   *  in member-tenant-isolation.test.ts). The member-tenant leak fence
   *  derives the tenant-partitioned STORE key from it (WP-5). */
  tenant_id?: string;
}

/** A resumed lane turn's inputs (WP-2): the record's captured CLI session and
 *  the drained follow-up text. `lastResult` (the record's turn-1 answer) feeds
 *  the fresh-fallback's `## Prior result` when the session cannot be resumed. */
export interface LaneResume {
  session: { session_id: string; worker: string; started_at: string };
  drainedText: string;
  lastResult?: string;
  /** Follow-ups v2: every CLI session that worked on this record, newest
   *  first (the record's lineage). Absent = just `session`. Each failover hop
   *  resumes its OWN entry; the prompt lists them all. */
  lineage?: ReadonlyArray<LaneSessionEntry>;
}

/** One CLI session of a record's lineage (the pa LineageEntry shape). */
export interface LaneSessionEntry {
  worker: string;
  session_id: string;
  started_at: string;
  last_run_at?: string;
  output_log?: string;
}

/** Follow-ups v2: the session list every resumed/forked turn carries, newest
 *  first. `hint` = where its history can be read, when known; `paLog` = pa's
 *  own copy of the session's latest run output, when that is a different file. */
interface ListedSession { worker: string; session_id: string; hint?: string; paLog?: string }

function sessionLines(sessions: readonly ListedSession[]): string {
  return sessions
    .map((s) => {
      const where = [
        s.hint ? `history probably at ${s.hint}` : '',
        s.paLog ? `pa's copy: ${s.paLog}` : '',
      ].filter((x) => x !== '').join('; ');
      return `- ${s.worker} session ${s.session_id}${where !== '' ? ` (${where})` : ''}`;
    })
    .join('\n');
}

/** One other session's digest for the prompt. */
interface DigestedSession {
  worker: string;
  session_id: string;
  text: string;
  sinceApplied: boolean;
  /** Which source it was read from (session-history.ts HistorySource). */
  source: 'native' | 'output-log' | 'trace';
}

/** How a digest's source reads in a heading ('' = the CLI's own history). */
function sourceNote(source: 'native' | 'output-log' | 'trace'): string {
  if (source === 'output-log') return ", from pa's copy of its output";
  if (source === 'trace') return ", from pa's run summaries only (neither its history nor pa's copy could be read)";
  return '';
}

/** Total digest budget across sessions, and the most one session may take. */
const SESSION_DIGEST_TOTAL_CHARS = 2400;
const SESSION_DIGEST_MAX_CHARS = 1400;

/** Follow-ups v2: what the other CLI sessions did, read from their history,
 *  so a CLI resuming its own thread (or starting fresh) sees the work done
 *  elsewhere without having to open a file. '' when nothing was readable. */
export function buildSessionDigestSection(items: readonly DigestedSession[], mode: 'since' | 'all'): string {
  if (items.length === 0) return '';
  const head = mode === 'since'
    ? '## What the other sessions did since your last turn\n'
    : '## What happened in those sessions\n';
  const blocks = items.map((d) => {
    const scope = mode === 'since' && d.sinceApplied ? 'since your last turn' : 'its latest activity';
    return `### ${d.worker} session ${d.session_id} — ${scope}${sourceNote(d.source)}\n${d.text}`;
  });
  return head
    + 'Read from their history, oldest first. It is a summary: open the files listed above for the full record.\n'
    + `${blocks.join('\n')}\n\n`;
}

/** The fresh (forked) prompt's section: this CLI has none of the history. */
export function buildSessionsSection(sessions: readonly ListedSession[]): string {
  if (sessions.length === 0) return '';
  return '## Conversation sessions\n'
    + "This conversation's earlier turns ran in these CLI sessions, newest first:\n"
    + `${sessionLines(sessions)}\n`
    + 'Find and read their history before you continue. Never assume its contents.\n\n';
}

/** A session the operator named, as read (pa readReferencedSession's shape). */
interface NamedSession {
  id: string;
  worker?: string;
  source: 'native' | 'output-log' | 'trace' | 'none';
  path?: string;
  nativePath?: string;
  text: string;
}

/** Follow-ups v2 (r8): the sessions the operator's message names, read for
 *  the worker — best source first — so "continue from codex session …"
 *  works without the worker having to find the file. '' when none named. */
export function buildNamedSessionsSection(items: readonly NamedSession[]): string {
  if (items.length === 0) return '';
  const blocks = items.map((r) => {
    const who = r.worker !== undefined ? `${r.worker} session ${r.id}` : `session ${r.id}`;
    if (r.source === 'none') {
      return `### ${who} — not found: no CLI history on this machine has it, and pa holds no copy or summary of it`
        + (r.nativePath !== undefined ? ` (its file exists but could not be read: ${r.nativePath})` : '');
    }
    const where = r.source === 'native'
      ? `from its own history (${r.path})`
      : r.source === 'output-log'
        ? `from pa's copy of its output (${r.path})${r.nativePath === undefined ? '; its own history file was not found' : `; its own file (${r.nativePath}) is not readable text`}`
        : `from pa's run summaries only (${r.path}); neither its history nor pa's copy could be read`;
    return `### ${who} — ${where}\n${r.text}`;
  });
  return '## Sessions named in the message\n'
    + "The operator's message refers to these CLI sessions. pa read them for you, oldest first; open the files for the full record.\n"
    + `${blocks.join('\n')}\n\n`;
}

/** Per named session / in total, the characters of digest a prompt carries. */
const NAMED_SESSION_MAX_CHARS = 3000;
const NAMED_SESSIONS_TOTAL_CHARS = 6000;

/** The fresh-fallback's `## Prior result` excerpt cap (the bot's THREAD_RESULT_EXCERPT_CHARS). */
const LANE_RESULT_EXCERPT_CHARS = 400;

/** The resumed turn's prompt (spec §2.4 step 5): no `## Lane` section, no
 *  brain excerpt, and no static rules block — the session carries the context
 *  and rules, so adding them would double-inject it. */
function buildPwaResumedPrompt(input: {
  key: string;
  laneName: string;
  sessions: readonly ListedSession[];
  text: string;
  /** buildSessionDigestSection output ('' = none). */
  digestSection?: string;
  rules?: string;
  now?: number;
}): string {
  const { date, time } = istNow(input.now ?? Date.now());
  // Follow-ups v2 (D4): ONE prompt for every hop of the failover chain. A hop
  // resuming its own session already holds its part of the history; any
  // other hop is told which sessions to read — the old wording claimed the
  // history was already loaded, which left a failed-over CLI blind.
  return (
    `You are continuing a conversation lane "${input.laneName}" (${input.key}) on the voice-inbox PWA channel.\n` +
    `This conversation's CLI sessions, newest first:\n` +
    `${sessionLines(input.sessions)}\n` +
    `If you are running inside one of these sessions, continue from it and read only what the others did since; ` +
    `otherwise find and read their history before you continue.\n` +
    (input.digestSection ? `\n${input.digestSection}` : '') +
    `Today is ${date}. Current time (IST): ${time}.\n\n` +
    `## Your turn\n` +
    `${input.text}`
  );
}

/**
/** Try-again wave: the hops to avoid on this dispatch and the seam that rewrites the bag. */
export interface LaneRetry {
  excluded: ReadonlyArray<{ worker: string; model?: string }>;
  apply: (
    bag: NonNullable<PaLaneDecision['bag']>,
    excluded: ReadonlyArray<{ worker: string; model?: string }>,
  ) => { bag: NonNullable<PaLaneDecision['bag']>; changed: boolean; exhaustedAll: boolean; head?: { worker: string; model?: string } };
  onApplied?: (r: { changed: boolean; exhaustedAll: boolean; head?: { worker: string; model?: string } }) => void;
}

/**
 * Phase D (unified lane engine): the prompt and the COMPLETE runWithFailover
 * options of one lane dispatch — everything the dispatch computes before its
 * runWithFailover call — consumed by the engine's pwa adapter
 * (pwa-thread-adapter.ts).
 */
export async function prepareLaneDispatch(
  job: LaneDispatch,
  deps: LaneExecutorDeps,
  log: LaneLog,
  resume?: LaneResume,
  retry?: LaneRetry,
): Promise<{ prompt: string; options: Record<string, unknown> }> {
  const home = deps.paHomeDir ?? paHome();
  const workdir = join(home, 'topic-brains', job.key);
  mkdirSync(workdir, { recursive: true });
  // Member-tenant leak fence (WP-5, 2026-11-18): the suffixed store key IS
  // the member marker — every member fence below branches on it.
  const memberLane = deps.pa.isMemberLaneStoreKey?.(job.key) === true;
  // Member gates (2026-11-23, item 2e): a member lane FAILS CLOSED when the
  // member-rules seam is absent — never dispatch with the operator's rules.
  if (memberLane && deps.pa.PWA_WORKER_RULES_MEMBER === undefined) {
    throw new Error('member lane refused: the member rules are not loaded');
  }
  // Account-isolation W4 (WP-5, SPEC §3.2): the member reach stamp — the two
  // space env keys her worker is pointed at. The tenant id is derived EXACTLY
  // as the PA_VOICE_INBOX_TENANT stamp derives it (the store key's own
  // suffix). Unavailable reach (the seam absent, a malformed tenant id, an
  // uncreatable member dir) refuses the dispatch on the SAME refusal path as
  // the absent member rules above (C18). Operator lanes never call the seam —
  // an operator dispatch gains nothing (byte-identity).
  const reach = memberLane
    ? (deps.pa.memberReachEnv?.(job.key.slice(job.key.indexOf('.') + 1)) ?? null)
    : null;
  if (memberLane && reach === null) {
    throw new Error('member lane refused: the member space is not available');
  }

  // Lane context: registry name + description, topic-brain excerpt (the
  // read-before-assuming doctrine generalizes to `0_x` keys — the dir
  // convention is key-shaped). A member key MISSES this lookup BY DESIGN
  // (WP-5): the entry is keyed on the operator's bare routing key, and
  // widening the lookup to the routing key would surface the operator's
  // registry name + description into HER prompt — pinned in the E2E.
  let laneName = job.key;
  let laneDescription: string | undefined;
  try {
    const entry = deps.pa.readTopicRegistry().find((e) => e.key === job.key);
    if (entry !== undefined) {
      laneName = entry.name || job.key;
      laneDescription = entry.description;
    }
  } catch {
    /* registry read is best-effort context, never a dispatch gate */
  }
  let brainExcerpt: string | undefined;
  try {
    const brainPath = join(workdir, 'BRAIN.md');
    if (existsSync(brainPath)) {
      const excerpt = readFileSync(brainPath, 'utf8').slice(0, 2000).trim();
      if (excerpt !== '') brainExcerpt = excerpt;
    }
  } catch {
    /* brain excerpt is context, never a dispatch gate */
  }

  // 2026-11-12 unification: the operator's standing rules ride every fresh
  // buildPwaPrompt dispatch (both call sites below), fetched once through the
  // optional seam. Absent seam / empty string / a throwing seam ⇒ '' (the
  // production seam is fail-open by contract) ⇒ byte-identical prompt.
  // WP-5 member fence: a member lane NEVER reads them — the section is the
  // operator's confirmed behavioral rules (spec §3.2 A5).
  let standingRulesSection = '';
  try {
    standingRulesSection = memberLane ? '' : (deps.pa.standingRulesSection?.(job.key) ?? '');
  } catch { /* fail-open: no section, never a dispatch gate */ }

  // Follow-ups v2 (r8): sessions the operator names in this turn's text,
  // read for the worker. The conversation's own sessions are covered by the
  // session list below, so they are not repeated here.
  const lineageIds = new Set((resume?.lineage ?? []).map((e) => e.session_id).concat(resume !== undefined ? [resume.session.session_id] : []));
  // Leak-fence code recheck (2026-11-23): a MEMBER lane never reads named
  // sessions. readReferencedSession searches every CLI store on the machine
  // (~/.claude/projects, codex, agy, pa's tees and session copies) — the
  // operator's transcripts — server-side, where the worker's read-guard hook
  // never sees it. Her own conversation's sessions still ride the session
  // list (her store's lineage).
  let namedSessionsSection = '';
  try {
    if (!memberLane && deps.pa.findSessionReferences !== undefined && deps.pa.readReferencedSession !== undefined) {
      const refs = deps.pa.findSessionReferences(resume?.drainedText ?? job.text).filter((r) => !lineageIds.has(r.id));
      const read: NamedSession[] = [];
      let left = NAMED_SESSIONS_TOTAL_CHARS;
      for (const ref of refs) {
        if (left < 300) break;
        const r = deps.pa.readReferencedSession(ref, { maxChars: Math.min(NAMED_SESSION_MAX_CHARS, left) });
        // A bare id found nowhere is most likely not a session at all (an
        // order number, a request id): say nothing. "Not found" is reported
        // only when the operator named a CLI beside it.
        if (r.source === 'none' && ref.worker === undefined) continue;
        read.push(r);
        left -= r.text.length;
      }
      namedSessionsSection = buildNamedSessionsSection(read);
    }
  } catch {
    namedSessionsSection = ''; // context, never a dispatch gate
  }

  let prompt = buildPwaPrompt({
    key: job.key,
    laneName,
    laneDescription,
    brainExcerpt,
    ...(namedSessionsSection !== '' ? { namedSessionsSection } : {}),
    // SR-WP-D: a continuation-declined record's stamped pointer rides its FIRST
    // (fresh, sessionless) dispatch's base briefing — the case the helper's doc
    // names ("a turn that is about to SPAWN").
    ...(job.prior_session_path !== undefined ? { priorSessionPath: job.prior_session_path } : {}),
    // F2 (2026-10-19): a conversation-bound turn labels the lane context.
    ...(job.conversation_id !== undefined ? { conversationId: job.conversation_id } : {}),
    text: job.text,
    // WP-5 member fence (§3.2 A6): a member lane carries the member rules
    // variant (recall bullet → Ecosystem-KB pointer + out-of-bounds line).
    // Absent seam falls back to the operator rules (loadEnginePa always
    // fills it; the pa-surface guard asserts presence).
    rules: memberLane ? (deps.pa.PWA_WORKER_RULES_MEMBER ?? '') : deps.pa.PWA_WORKER_RULES,
    ...(standingRulesSection !== '' ? { standingRulesSection } : {}),
    now: deps.nowFn?.(),
  });

  const secrets = await deps.pa.loadSecrets();
  const tunables = laneTunables(deps, job.key);
  const resource = job.resource;

  // Unified-routing-brain phase A (WP-A4a, SPEC §4.5): the lane asks the brain
  // ONCE per dispatch, and the brain's answer — not a second ladder — decides
  // who runs, with what per-hop tunables, and which word the ledger records.
  //
  // The ask is SKIPPED unless BOTH the decider and a full-config loader are on
  // the surface: a partial seam cannot answer honestly, and a lane that cannot
  // be decided must still be SERVED (never-throw doctrine). A throwing decider
  // degrades to no decision — today's floor — never to a dead lane.
  let decision: PaLaneDecision | undefined;
  let dispatchConfig: Awaited<ReturnType<NonNullable<LaneExecutorPa['loadDispatchConfig']>>> | undefined;
  const carry = job.decision !== undefined && deps.pa.parseBrainCarry ? deps.pa.parseBrainCarry(job.decision) : undefined;
  // Operator model select (SPEC §1.10): the raw per-task pick map, read ONCE
  // through the seam BEFORE the ask and forwarded into it (WP-C's
  // firstManualSelect picks the carrier). Fail-open: a throwing read is a
  // no-pick turn — today's dispatch — never a dead lane.
  let manualSelects: Record<string, string | null> | undefined;
  if (deps.readManualSelects !== undefined && job.task_ids.length > 0) {
    try {
      manualSelects = await deps.readManualSelects(job.task_ids);
    } catch (err) {
      log('warn', `manual-select read failed for ${resource}: ${(err as Error).message}`, { resource, key: job.key });
      manualSelects = undefined;
    }
  }
  // prompt-model-steering WP2 (2026-12-06): the fold's newest-task clock, from
  // the SAME ledger read family as the pick map above (same open/read/close,
  // same tenant resolution, same fail-open posture — a throwing read is a
  // clock-less ask, which is exactly the position fallback WP1 documented).
  let taskCreatedAt: Record<string, string | number> | undefined;
  if (deps.readTaskCreatedAt !== undefined && job.task_ids.length > 0) {
    try {
      taskCreatedAt = await deps.readTaskCreatedAt(job.task_ids);
    } catch (err) {
      log('warn', `task created_at read failed for ${resource}: ${(err as Error).message}`, { resource, key: job.key });
      taskCreatedAt = undefined;
    }
  }
  // A redirect or an answer routes like a regular prompt (operator,
  // 2026-12-09): the stored carry answered the OLD words, so it is only the
  // fallback. A redirect's new words lead the ask text when they ride
  // pendingInput and not the goal; an answer turn's answer and question lead
  // through `leadText`.
  const redirected = job.redirect !== undefined;
  const answered = job.answer !== undefined;
  const freshAsk = redirected || answered;
  const drained = job.redirect?.drained?.trim() ?? '';
  const laneText = drained !== '' && !job.text.includes(drained) ? `${drained}\n\n${job.text}` : job.text;
  if (deps.pa.decideLaneDispatch !== undefined && deps.pa.loadDispatchConfig !== undefined) {
    const decide = deps.pa.decideLaneDispatch;
    // D4: a fresh ask also reads what the running turn has done so far.
    let progressLog: string[] = [];
    if (freshAsk && deps.pa.voiceInboxProgressLog !== undefined) {
      try {
        progressLog = deps.pa.voiceInboxProgressLog(
          { anchorTaskId: job.task_ids[0] ?? '', taskIds: job.task_ids },
          join(deps.voiceInboxDir ?? voiceInboxDir(), 'ledger.sqlite'),
        );
      } catch {
        progressLog = [];
      }
    }
    const ask = async (stored: typeof carry, fresh: boolean): Promise<PaLaneDecision | undefined> => {
      try {
        dispatchConfig = await deps.pa.loadDispatchConfig!();
        return await decide({
          laneKey: job.key,
          taskIds: job.task_ids,
          laneText,
          config: dispatchConfig,
          // Operator model select (SPEC §1.9): the raw JSON-TEXT map — WP-C's
          // first-seen carrier rule decides which pick governs the folded group.
          ...(manualSelects !== undefined ? { manualSelects } : {}),
          // prompt-model-steering WP2 (2026-12-06): the ledger created_at clock
          // for the same ids — the newest-task clock when present, else the
          // position fallback. THE LIVE-WIRING LINE for WP1's fold governance.
          ...(taskCreatedAt !== undefined && Object.keys(taskCreatedAt).length > 0
            ? { taskCreatedAt }
            : {}),
          // Phase B: a validated carry REPLACES the ask — one work item, one
          // classification. An unusable carry (validator returned undefined)
          // simply leaves it off, and the lane asks exactly as before.
          ...(stored ? { carry: stored } : {}),
          // A `topic_defaults[key]` worker is a DEPRECATED pin: it reaches the
          // brain as `lanePin`, and whether it still steers dispatch is the
          // brain's call, not this file's.
          ...(tunables.worker !== undefined ? { lanePin: tunables.worker } : {}),
          topic: { name: laneName, description: laneDescription },
          ...(fresh && job.answer !== undefined ? { leadText: job.answer.leadText } : {}),
          ...(fresh && progressLog.length > 0 ? { progressLog } : {}),
        });
      } catch (err) {
        log('warn', `lane dispatch decision failed for ${resource}: ${(err as Error).message}`, { resource, key: job.key });
        return undefined;
      }
    };
    decision = await ask(freshAsk ? undefined : carry, freshAsk);
    // The decider fails open (a floor answer, not a throw), so "no answer" is
    // read off its reason. 'no-block' = there is no brain to ask at all.
    if (freshAsk && carry && decision?.reason !== 'dispatch-live' && decision?.reason !== 'no-block') {
      log('warn', `${redirected ? 'redirect' : 'answer'} routing ask gave no answer for ${resource} (${decision?.reason ?? 'failed'}); using the stored decision`, { resource, key: job.key });
      decision = (await ask(carry, false)) ?? decision;
    }
  }

  // The router's dispatch bag (S17). `candidateOrder` is the DEDUPED chain
  // order the decider produced; `hops` carries one entry per distinct chain
  // worker, so `hops.find(h => h.worker === w.name)` is this hop's tunables.
  let bag = decision?.bag;
  // Try-again wave (2026-11-08): a retry after the exhausted ask re-dispatches
  // on a DIFFERENT hop — the next catalog model for the same CLI, else the next
  // helper in the chain. Applied to the bag BEFORE the resume premise gate so
  // the gate's head hop is the hop that will actually run.
  if (retry !== undefined && retry.excluded.length > 0 && bag !== undefined) {
    const applied = retry.apply(bag, retry.excluded);
    bag = applied.bag;
    retry.onApplied?.(applied);
  }
  const hopFor = (w: { name: string }) => bag?.hops.find((h) => h.worker === w.name);
  // Operator model select (SPEC §1.9/§1.10): the RESOLVED pick the decision
  // carried — the pin-path tunable source AND the carrier for the per-hop
  // operatorSelect word. Undefined on every no-pick row, so everything below
  // stays byte-identical.
  const pickApplied = decision?.manualSelect;
  // prompt-model-steering WP2 (2026-12-06, §3.2 edit 4): the GOVERNING RAW
  // envelope — pa's firstManualSelect run over the SAME map + clock the ask
  // received, so the provenance stamp's `picked` arg is exactly the pick the
  // decision governed (never a sibling's). Undefined when no map/clock seam
  // exists, the fold had no parseable pick, or the pa seam is absent — in
  // every case the stamp below degrades to today's two-arg shape.
  const governingRaw =
    manualSelects !== undefined && deps.pa.firstManualSelect !== undefined
      ? deps.pa.firstManualSelect(manualSelects, job.task_ids, taskCreatedAt)
      : undefined;
  // The decision owns `preferredWorker` when it exists (`rule` = a pin served);
  // without a decision the lane keeps today's `topic_defaults[key]` rule.
  // Operator model select (SPEC §1.10, Correction 6): the CHAIN path's pick
  // rides preferredWorker too — runWithFailover's manual_only eligibility
  // names only preferredWorker/workerPin (rate-limits.ts), so an explicit pick
  // is what releases a manual_only worker.
  // An operator pick is an exact instruction, not a reorderable preference.
  // Use the governing RAW cli as well as the resolved pick: a cooling worker
  // can fail resolution before the bag is built, but that must still not turn
  // the turn into a silent answer from another assistant. Unknown/removed
  // workers keep the old posture because there is no configured worker to
  // dispatch exactly.
  const exactPickCli = pickApplied?.cli ?? governingRaw?.cli;
  const exactPickKnown = exactPickCli !== undefined
    && (dispatchConfig?.workers ?? []).some((w) => w.name === exactPickCli);
  const preferredWorker = exactPickKnown
    ? exactPickCli
    : (decision !== undefined ? (decision.preferredWorker ?? pickApplied?.cli) : tunables.worker);
  const strictOperatorPick = exactPickKnown;
  // Correction 5 (the stamp must not lie): the pin-path pick's argv hop — the
  // pick's model/effort as a buildHopExtraArgs input, ONLY for the picked
  // worker. On the chain path the bag's own hop covers it; every other hop's
  // hop-less call is undefined and the command line stays byte-identical.
  const pickHopFor = (w: { name: string }) => {
    if (bag !== undefined || pickApplied === undefined || w.name !== pickApplied.cli) return undefined;
    return {
      worker: w.name,
      ...(pickApplied.model !== undefined ? { model: pickApplied.model } : {}),
      ...(pickApplied.effort !== undefined ? { effort: pickApplied.effort } : {}),
    };
  };

  // An unresolved exact pick still carries the operator's raw model/effort.
  // This matters when resolution rejected the pick because the worker/model is
  // cooling: without it, noFallback would make the worker exact but silently
  // run its DEFAULT model. The raw envelope is the exact instruction; the CLI
  // itself must either serve that model or fail visibly.
  const unresolvedExactHopFor = (w: { name: string }) => {
    if (pickApplied !== undefined || governingRaw === undefined || w.name !== governingRaw.cli) return undefined;
    return {
      worker: w.name,
      ...(governingRaw.model !== undefined ? { model: governingRaw.model } : {}),
      ...(governingRaw.effort !== undefined ? { effort: governingRaw.effort } : {}),
    };
  };
  const effectiveHopFor = (w: { name: string }) =>
    unresolvedExactHopFor(w) ?? (bag !== undefined ? hopFor(w) : pickHopFor(w));

  // §0.5 (routing-brain-owns-dispatch, 2026-10-19): the application-time
  // provenance word. Decided in two halves — the non-gate cases here, the
  // two gate-dependent words finalized after the premise gate below (the env
  // build itself moved after the gate for the same reason):
  //   'router-fresh'   — the brain answered 'fresh' (never upgraded back, even
  //                      if a session somehow reached this dispatch);
  //   'premise-failed' — a continuation was intended and no session survived
  //                      to this dispatch to attach (the wake happened; the
  //                      premise failed);
  //   'router-resume' / 'floor-resume' — attached wake, with/without an answer;
  //   'floor-fresh'    — no answer, spawn: today's fresh dispatch by default.
  // This ladder IS pa core's `deriveResumeWord` table (2026-10-26 lane parity —
  // the topic lane's thread dispatch calls it directly so both surfaces record
  // the same word). It stays inline here only because this file must stay
  // pa-free at import time; if the two ever disagree, the pa-core table wins.
  let resumeWord: PaRoutingEnvMeta['resume'];
  if (job.resume === 'fresh') resumeWord = 'router-fresh';
  else if (job.resume === 'resume') {
    if (resume === undefined) resumeWord = 'premise-failed';
  } else if (resume === undefined) {
    resumeWord = 'floor-fresh';
  }

  // PWA conversation continuation (WP-2, spec §2.1/§2.4): a resumed turn is
  // gated ONCE, here, on this dispatch's own head hop — the resume args AND the
  // prompt both follow that one verdict, so a "resumed" prompt can never reach a
  // CLI that has no history. Absent resume (or absent session seams on the
  // surface) this block is skipped and the build above is today's, byte for byte.
  let resumeSession: LaneResume['session'] | undefined;
  // Follow-ups v2: each CLI resumes its OWN thread — the valid lineage
  // sessions, one per worker, newest first; a failover hop attaches the
  // session of its own CLI (or a resume-compatible sibling's), never another's.
  let validSessions: Array<LaneResume['session']> = [];
  if (resume !== undefined && deps.pa.isLaneSessionValid !== undefined && deps.pa.laneResumeArgsFor !== undefined) {
    const isValid = deps.pa.isLaneSessionValid;
    const resumeArgsFor = deps.pa.laneResumeArgsFor;
    const lineage: LaneSessionEntry[] = resume.lineage !== undefined && resume.lineage.length > 0
      ? [...resume.lineage]
      : [{ worker: resume.session.worker, session_id: resume.session.session_id, started_at: resume.session.started_at }];
    const seenWorkers = new Set<string>();
    const listed: ListedSession[] = [];
    // WP2c F3 (2026-12-07): the sessions the bench dropped from the attach
    // set, for the truthful outcome line after headOwn resolves.
    const coolingSkipped: Array<{ worker: string; session_id: string }> = [];
    for (const e of lineage) {
      if (seenWorkers.has(e.worker)) continue;
      seenWorkers.add(e.worker);
      const session = { session_id: e.session_id, worker: e.worker, started_at: e.started_at };
      let hint: string | undefined;
      try {
        hint = deps.pa.historyPathHint !== undefined
          ? deps.pa.historyPathHint({ worker: e.worker, session_id: e.session_id, cwd: workdir, ...(e.output_log ? { outputLog: e.output_log } : {}) })
          : deps.pa.laneSessionTranscriptPath !== undefined
            ? await deps.pa.laneSessionTranscriptPath(session, workdir).catch(() => undefined)
            : undefined;
      } catch {
        hint = undefined;
      }
      // pa tracks each run's output independently (the worker tee): name it
      // too when it is a different, existing file.
      let copy: string | undefined;
      try {
        copy = deps.pa.paCopyPath !== undefined
          ? deps.pa.paCopyPath({ worker: e.worker, session_id: e.session_id, ...(e.output_log ? { outputLog: e.output_log } : {}) })
          : e.output_log !== undefined && existsSync(e.output_log) ? e.output_log : undefined;
      } catch {
        copy = undefined;
      }
      const paLog = copy !== undefined && copy !== hint ? copy : undefined;
      listed.push({ worker: e.worker, session_id: e.session_id, ...(hint ? { hint } : {}), ...(paLog ? { paLog } : {}) });
      if (await isValid(session, workdir).catch(() => false)) {
        // WP2c (2026-12-07): a captured session whose OWN worker carries an
        // active bench is never RESUMED — resuming is what re-drove a
        // quota-benched worker (operator-observed: a 7-day-window claude
        // bench kept being retried through its captured session, because a
        // session's existence was the only resume gate). The entry STAYS in
        // `listed` (the prompt's reading list and digests are unaffected) and
        // only drops from the resume-args attach set: with the head's own
        // session gone the dispatch forks to the fresh prompt (prior result +
        // the session list), and the fresh-dispatch routing — which honors
        // benches via runWithFailover's eligibility — picks the worker.
        // Fail-open: a thrown check reads as not-cooling (byte-identical
        // resume); a store-unreadable fault inside the seam itself reads as
        // cooling, the seam's own fail-closed-per-worker posture — the same
        // posture the fresh dispatch applies, so both paths agree on unknown.
        let cooling = false;
        if (deps.pa.workerCoolingDown !== undefined) {
          try {
            cooling = await deps.pa.workerCoolingDown(e.worker);
          } catch {
            cooling = false;
          }
        }
        if (cooling) {
          // F3 (2026-12-07): the prompt outcome is not yet known here — a
          // lineage sibling may still be attached (the dispatch stays on the
          // resumed-prompt path). The FACT is logged now; the outcome word
          // rides the summary line after headOwn resolves below.
          coolingSkipped.push({ worker: e.worker, session_id: e.session_id });
        } else {
          validSessions.push(session);
        }
      }
    }
    // No decision (or no chain) = the ask never happened, so the router's order
    // is unknown: the pin, else the session's own CLI, is the only honest head.
    const head = bag?.candidateOrder[0] ?? preferredWorker ?? resume.session.worker;
    // A session is a CLI's "own" only when that CLI can actually resume it
    // (its own worker first, else a resume-compatible sibling's).
    const ownFor = (worker: string): LaneResume['session'] | undefined =>
      validSessions.find((s) => s.worker === worker && resumeArgsFor(s, worker) !== undefined)
        ?? validSessions.find((s) => resumeArgsFor(s, worker) !== undefined);
    const headOwn = ownFor(head);
    // WP2c F3: the ONE truthful outcome line — which captured sessions the
    // bench dropped from the attach set, and what the dispatch actually does
    // about it (a sibling attached and the resumed prompt stays, or no
    // sibling and the turn forks to the fresh prompt). Never claims "forks
    // fresh" when the prompt did not fork.
    if (coolingSkipped.length > 0) {
      const skipped = coolingSkipped.map((s) => `${s.worker} session ${s.session_id}`).join(', ');
      log('info', headOwn !== undefined
        ? `resume attach skipped for ${skipped} (active bench) — ${headOwn.worker} session ${headOwn.session_id} stays attached (WP2c)`
        : `resume attach skipped for ${skipped} (active bench) — no resumable sibling stays, the turn forks to the fresh prompt (WP2c)`,
      { resource, key: job.key, skipped: coolingSkipped, attached: headOwn ?? undefined });
    }
    // Follow-ups v2: digest other sessions' history into the prompt — newest
    // first within the budget. `since` = only what happened after the given
    // time (the resuming CLI's own last run), when the history is dated.
    const uniqueEntries = lineage.filter((e, i) => lineage.findIndex((x) => x.worker === e.worker) === i);
    const digestOf = (entries: readonly LaneSessionEntry[], since: string | undefined): DigestedSession[] => {
      const out: DigestedSession[] = [];
      if (deps.pa.sessionDigest === undefined) return out;
      let left = SESSION_DIGEST_TOTAL_CHARS;
      for (const e of entries) {
        if (left < 200) break;
        const d = deps.pa.sessionDigest(
          { worker: e.worker, session_id: e.session_id, cwd: workdir, started_at: e.started_at, ...(e.output_log ? { outputLog: e.output_log } : {}) },
          since,
          { maxChars: Math.min(SESSION_DIGEST_MAX_CHARS, left) },
        );
        if (d === undefined) continue;
        out.push({ worker: e.worker, session_id: e.session_id, text: d.text, sinceApplied: d.sinceApplied, source: d.source });
        left -= d.text.length;
      }
      return out;
    };
    if (headOwn !== undefined) {
      resumeSession = headOwn;
      const ownEntry = uniqueEntries.find((e) => e.session_id === headOwn.session_id);
      const ownLast = ownEntry?.last_run_at ?? ownEntry?.started_at ?? headOwn.started_at;
      // The sessions that ran after this CLI's own last turn.
      const newer = uniqueEntries.filter((e) => e.session_id !== headOwn.session_id
        && (e.last_run_at ?? e.started_at) > ownLast);
      prompt = buildPwaResumedPrompt({
        key: job.key,
        laneName,
        sessions: listed,
        text: resume.drainedText,
        digestSection: buildSessionDigestSection(digestOf(newer, ownLast), 'since') + namedSessionsSection,
        now: deps.nowFn?.(),
      });
    } else {
      // Fork: the head CLI has no thread of its own here — today's fresh
      // dispatch carrying the turn-1 answer as the honest floor, plus the
      // conversation's session list (D5: every session, where to read it).
      const prior = (resume.lastResult ?? '').slice(0, LANE_RESULT_EXCERPT_CHARS);
      const sessionsSection = buildSessionsSection(listed) + buildSessionDigestSection(digestOf(uniqueEntries, undefined), 'all');
      prompt = buildPwaPrompt({
        key: job.key,
        laneName,
        laneDescription,
        brainExcerpt,
        ...(sessionsSection !== '' ? { sessionsSection } : {}),
        ...(namedSessionsSection !== '' ? { namedSessionsSection } : {}),
        ...(job.conversation_id !== undefined ? { conversationId: job.conversation_id } : {}),
        text: `## Goal
${job.text}

## Prior result
${prior !== '' ? prior : '(none)'}

## New message
${resume.drainedText}`,
        // Leak-fence code recheck (2026-11-23): the fork arm is a FRESH
        // build like the one above, so a member lane carries the member rules
        // variant here too — the operator rules' recall bullet points a
        // member worker at the operator's memory and profile.
        rules: memberLane ? (deps.pa.PWA_WORKER_RULES_MEMBER ?? '') : deps.pa.PWA_WORKER_RULES,
        ...(standingRulesSection !== '' ? { standingRulesSection } : {}),
        now: deps.nowFn?.(),
      });
    }
  }
  const hopSession = (name: string): LaneResume['session'] | undefined =>
    validSessions.find((s) => s.worker === name && deps.pa.laneResumeArgsFor?.(s, name) !== undefined)
      ?? validSessions.find((s) => deps.pa.laneResumeArgsFor?.(s, name) !== undefined);

  // §0.5 finalize: the two gate-dependent words (reached only when resume !==
  // undefined). 'router-resume' needs BOTH the brain's answer and an attached
  // session; a gate refusal with an answer is the honest premise failure; a
  // wake without an answer stayed on the deterministic table ('floor-resume').
  if (resumeWord === undefined) {
    resumeWord = job.resume === 'resume'
      ? (resumeSession !== undefined ? 'router-resume' : 'premise-failed')
      : 'floor-resume';
  }

  // The one stamp producer (S16), so the PWA lane and the Telegram thread
  // record the SAME word for the same routing outcome. HONEST ABSENCE: with no
  // producer or no decision there is no PA_ROUTING_* key at all — the retired
  // pre-phase-A literal is gone, and a fabricated word is worse than none.
  // (Moved after the resume premise gate: the §0.5 resume word is finalized by
  // that gate, and the env bag is consumed only by `options` below.)
  const routingEnv: Record<string, string> =
    deps.pa.buildRoutingProvenanceEnv !== undefined && decision !== undefined
      ? deps.pa.buildRoutingProvenanceEnv({
          decision: decision.decision,
          ...(decision.effortProj !== undefined ? { effortProj: decision.effortProj } : {}),
          // Phase B: the carry's placement-confidence label, so the ledger row
          // and the app chip can say the placement was a close call.
          ...(decision.confidence ? { confidence: decision.confidence } : {}),
          // Together-or-absent, and operator-only: a lane steer is always the
          // operator's (the router never steers a lane — there is no in-flight
          // thread view to steer).
          ...(job.steer !== undefined ? { steer: 'steer' as const, steerBy: 'operator' as const } : {}),
          // §0.5: how this turn's resume/fresh decision was made.
          ...(resumeWord !== undefined ? { resume: resumeWord } : {}),
          // WP-J (2026-11-05): the classified need tier rides the same bag
          // (PA_ROUTING_TIER) so the serving turn's deferral-arming seams can
          // bind the build-tier deferral policy.
          ...(decision.tier !== undefined ? { tier: decision.tier } : {}),
        } satisfies PaRoutingEnvMeta)
      : {};

  const failoverHops = deps.pa.createFailoverHopTracker?.();
  // WP-5 (R1): the running stamp's topicKey stays the ROUTING key — the
  // ledger's routed_to is NEVER suffixed, so a suffixed topicKey would never
  // match ownership and member rows would never flip routed→running.
  const stampTopicKey = deps.pa.routingKeyOfStoreKey ? deps.pa.routingKeyOfStoreKey(job.key) : job.key;
  const stampHook = job.task_ids.length > 0
    ? deps.pa.makeVoiceRunningStampHook?.(job.task_ids, job.resource, stampTopicKey)
    : undefined;
  const fullWorker = async (name: string): Promise<PaWorkerConfig> => {
    const cfg = deps.pa.loadDispatchConfig
      ? await deps.pa.loadDispatchConfig().catch(() => undefined)
      : undefined;
    const found = (cfg?.workers ?? []).find((x: { name: string }) => x.name === name);
    return (found ?? { name }) as PaWorkerConfig;
  };

  const options: Record<string, unknown> = {
      cwd: workdir,
      // Member gates (2026-11-23): a member lane gets ONLY the AI-CLI login keys;
      // no filter seam on a member lane = no secrets at all (fail closed).
      env: memberLane ? (deps.pa.filterSecretsForMember?.(secrets) ?? {}) : { ...secrets },
      resource,
      contextId: `pwa-lane-${randomUUID()}`,
      getEnv: (w: { name: string }) => {
        const hop = hopFor(w);
        // Under a bag the HOP is the authority for this hop's model/effort and
        // the lane's topic_defaults step aside — the router's decision replaced
        // them. A hop carrying neither falls back to what the worker will
        // actually be PASSED — a pin only (D12: a tunable/catalog default is
        // display-only, never a provenance claim); a worker with no model knob
        // resolves to nothing and stays empty.
        const worker = w as PaWorkerConfig;
        // Item 1 (2026-12-07) + follow-up: the decision marks a RESOLVED pick
        // whose worker was UNAVAILABLE at decision time (cooling per the
        // cascade gate, constraint ban) — the honor stamp must say
        // 'unavailable', which is exactly what operatorSelectEnv produces
        // when the carrier is absent but the raw envelope is present. But the
        // marker is DECISION-time truth: a cooldown expiring between the
        // consult and the cascade attempt makes the pick's worker
        // legitimately SERVED after all. The serving hop that IS the pick's
        // worker therefore prefers the honor comparison — actual == pick
        // stamps 'operator' — and the marker only wins on a hop that is NOT
        // the pick's worker. The cleared carrier changes ONLY the provenance
        // word: pickApplied still drives the pin-path tunables/argv/
        // preferredWorker below, byte-identical.
        const pickUnavailableHere =
          decision?.manualSelectUnavailable === true
          && pickApplied !== undefined
          && w.name !== pickApplied.cli;
        const pickForStamp = pickUnavailableHere ? undefined : pickApplied;
        // Operator model select (SPEC §1.10): on the pin path the pick's
        // model/effort ride ahead of the lane's topic_defaults; under a bag
        // the HOP stays the authority for this hop's model/effort.
        const model = (bag ? hop?.model : (pickApplied?.model ?? tunables.model)) ?? deps.pa.resolveWorkerPinnedLlm?.(worker);
        const effort = (bag ? hop?.effort : (pickApplied?.effort ?? tunables.effort)) ?? deps.pa.resolveWorkerPinnedEffort?.(worker);
        return {
          PA_WORKER_CLI: w.name,
          ...(model !== undefined ? { PA_WORKER_MODEL: model } : {}),
          ...(effort !== undefined ? { PA_WORKER_EFFORT: effort } : {}),
          ...routingEnv,
          // bus-unify P9: an operator conversation turn reads and sends bus
          // mail as the conversation. Never on a member lane, never on the
          // inbox lane, never on a malformed id.
          ...(!memberLane &&
          !(deps.inboxTopic !== undefined && job.key === deps.inboxTopic) &&
          job.conversation_id !== undefined &&
          /^vi-[0-9a-f]{12}$/.test(job.conversation_id)
            ? { PA_BUS_ADDRESS: `conv:${job.conversation_id}` }
            : {}),
          // Operator model select (SPEC §1.10): the PER-HOP word — a failed
          // hop-1 stamp cannot survive a serving hop-2 (last-event-wins lands
          // the SERVING hop's word). prompt-model-steering WP2 (2026-12-06):
          // the governing RAW envelope rides as the third arg, so a parseable
          // pick that did not RESOLVE stamps 'unavailable' — the honest
          // why-not — instead of nothing. The gate admits the unresolved case
          // (pickApplied undefined, governingRaw present); both absent keeps
          // today's no-key shape. Item 1 (2026-12-07): a pick the decision
          // marked UNAVAILABLE (resolved, but the cascade/router cannot serve
          // its worker — cooling, ban) clears the carrier, so the word is
          // 'unavailable', never the lying 'overridden'.
          ...(deps.pa.operatorSelectEnv !== undefined &&
          (pickForStamp !== undefined || governingRaw !== undefined)
            ? deps.pa.operatorSelectEnv(pickForStamp, { worker: w.name, model, effort }, governingRaw)
            : {}),
          // prompt-model-steering WP2 (2026-12-06, §2.6): the BARE-pick
          // model-source word — why the model on a pick that named no model is
          // what it is ('prefs-row' | 'worker-default'). Rides ONLY bare picks
          // (a named model is its own source, covered by the word above), and
          // only on a hop the pick governed (follow-up: a hop the marker
          // cleared is not such a hop). Absent seam ⇒ no key, byte-identical.
          ...(pickForStamp !== undefined &&
          governingRaw !== undefined &&
          governingRaw.model === undefined &&
          deps.pa.modelSourceEnv !== undefined
            ? deps.pa.modelSourceEnv(pickForStamp.modelSource)
            : {}),
          // WP-5 member stamps (spec §3.3 stamp site; §6 WP-5 item 3): on a
          // member dispatch ONLY — the tenant id (the WP-8/WP-9 fence
          // discriminators key on it), the role word the tenant-read-guard
          // hook arms on, and the lane's own task ids (its files/answers
          // allow-exception). The tenant id is derived from the store key's
          // own suffix (`0_5.t-<id>` → `t-<id>`); an operator dispatch gains
          // NOTHING (byte-identity).
          ...(memberLane
            ? {
                PA_VOICE_INBOX_TENANT: job.key.slice(job.key.indexOf('.') + 1),
                PA_WORKER_TENANT_ROLE: 'member',
                PA_VOICE_INBOX_TASK_IDS: job.task_ids.join(','),
                // W4 WP-5 reach stamp (SPEC §3.2): the two worker-facing space
                // pointers from memberReachEnv — the rules text and the
                // contract name them; the guard never reads them for allow
                // decisions (C2). Exactly two keys; the unavailable case never
                // reaches this spread (the dispatch was refused above).
                ...(reach ?? {}),
                // Ambient personal secrets in the server's own env are blanked.
                ...(deps.pa.memberEnvBlanks?.(secrets) ?? {}),
              }
            : {}),
          // WP-4 (2026-10-30): the hop tracker's cascade facts, LAST so the
          // count and the hop-from/reason words ride every hop's own stamp env.
          ...(failoverHops?.envFor(w.name) ?? {}),
        };
      },
      // Failover-worker-attribution WP-4 (2026-10-30): the phase hook feeds the
      // tracker EVERY hop and stamps the carried voice tasks at `starting`
      // (D10); `onWorkerSwitch` gives the tracker the closed reason word, so
      // the SURVIVING hop's env carries PA_ROUTING_HOP_FROM/_HOP_REASON. The
      // callback reads `options` lazily (declared below in this scope — it
      // only runs once runWithFailover has the bag).
      ...(failoverHops !== undefined || stampHook !== undefined ? {
        onDispatchPhase: (ev: { phase: string; worker: string; dispatchId?: string; at: number }) => {
          failoverHops?.onPhase(ev);
          stampHook?.(ev as never, async (name: string) => (options.getEnv as (w: unknown) => Record<string, string>)(await fullWorker(name)));
        },
      } : {}),
      // Failover-worker-attribution WP-7 (2026-10-30, D12): the served-model
      // stamp rides the SAME hook instance (one pending chain with the
      // hop-start stamp), resolving the hop env through options.getEnv — the
      // same env bag the phase stamp uses.
      ...(stampHook !== undefined ? {
        onServedModel: (model: string, info: { worker: string; dispatchId: string }) =>
          stampHook.served(model, info, async (name: string) => (options.getEnv as (w: unknown) => Record<string, string>)(await fullWorker(name))),
      } : {}),
      ...(failoverHops !== undefined ? {
        onWorkerSwitch: async (p: { from: string; kind: string; classification?: string }) => { failoverHops.onWorkerSwitch(p); },
      } : {}),
      ...(preferredWorker !== undefined ? { preferredWorker } : {}),
      ...(strictOperatorPick ? { noFallback: true } : {}),
      // Apply the router's decision. `ignoreWorkerPin` is required, not
      // optional: without it `runWithFailover` would treat a deprecated
      // `worker_pin` as a preference and put it back at the head of the order
      // the router just chose against. The returned list REPLACES the base args
      // (`buildHopExtraArgs` already includes them), and a hop-less call is
      // undefined so the command line stays byte-identical.
      ...(bag
        ? {
            candidateOrder: bag.candidateOrder,
            ignoreWorkerPin: true,
            getExtraArgs: (w: PaWorkerConfig) => deps.pa.buildHopExtraArgs?.(w, effectiveHopFor(w)),
          }
        : pickApplied !== undefined || governingRaw !== undefined
          ? {
              // Correction 5 (SPEC §1.10): a pin-path pick stamps argv beside
              // preferredWorker — only the PICKED hop gets the pick's
              // model/effort on its command line (pickHopFor is undefined for
              // every other worker, so their command line stays byte-identical).
              getExtraArgs: (w: PaWorkerConfig) => deps.pa.buildHopExtraArgs?.(w, effectiveHopFor(w)),
            }
          : {}),
      // A resumed turn REPLACES the slot above with the composed closure (it
      // subsumes the hop-args call): the session's resume args PREPEND — they
      // are baseArgs, the bot's proven order — and the hop's model/effort
      // append, last-wins. Only the session's own CLI or its resume-compatible
      // sibling gets them; every other hop starts fresh (vi-2638f25056ba).
      // Operator model select (SPEC §1.10): the pick composes the SAME shape —
      // under a bag the bag hop, else the pin-path pick hop (pickHopFor).
      ...(validSessions.length > 0
        ? {
            getExtraArgs: (w: PaWorkerConfig) => {
              const own = hopSession(w.name);
              const ra = own !== undefined ? deps.pa.laneResumeArgsFor?.(own, w.name) : undefined;
              const hop = deps.pa.buildHopExtraArgs?.(w, effectiveHopFor(w));
              return ra ? [...ra, ...(hop ?? [])] : hop;
            },
          }
        : {}),
      // 'routing' ONLY on the inbox lane — every other lane stays unset
      // (RunOptions: routing priority is for short-lived routing dispatches).
      ...(deps.inboxTopic !== undefined && job.key === deps.inboxTopic ? { slotPriority: 'routing' as const } : {}),
      // WP-1-park: pass voiceTaskIds to the underlying runWithFailover so the park
      // consult in workers.ts can consult the async-work registry when this dispatch
      // is a voice-inbox task.
      ...(job.task_ids?.length ? { voiceTaskIds: job.task_ids } : {}),
      // harvestWindowMs deliberately UNSET (§5.2 thin-engine doctrine): server
      // death ⇒ spawnedBy-dead ⇒ orphan reaper ⇒ fallback's dead-dispatch arm.
    };
    return { prompt, options };
  }

// --- PA_META harvest (frozen §1.8) ----------------------------------------------

/** The PWA lane's accepted action vocabulary (§1.8 — the task-lane set). */
export const PWA_LANE_PA_META_TYPES = ['question', 'watch_job', 'kb_note', 'run_skill'] as const;

/** The member-facing refusal notice (member-day wording rule, 2026-11-23):
 *  one plain sentence — no action names, ids or account internals. Text twin
 *  of pa `member-gate.ts` MEMBER_REFUSAL_TEXT (pinned equal in
 *  member-tenant-isolation.test.ts); the greppable marker rides the log line. */
export const MEMBER_LANE_REFUSAL_NOTICE = "_(That isn't available from this account.)_";

function noticeFor(type: string): string {
  return `_(action '${type}' is not available on this lane)_`;
}

/** Plain wording shared by both lanes: no action names, ids or paths, and
 *  never the note text. */
export const KB_NOTE_FAILED_NOTICE = '_(The note could not be saved.)_';

/** How long the actions step waits for kb_note writes, all of one reply's
 *  notes together, so a stuck disk cannot stack one wait per note. The pa
 *  writer's lock retries back off for about 31 s before it gives up on its
 *  own, so the bound sits above that and the turn's completion is never held
 *  indefinitely. */
const KB_NOTE_WAIT_BUDGET_MS = 45_000;
const KB_NOTE_TIMED_OUT = 'the write timed out';
const KB_NOTE_REPORTED_FAILURE = 'the writer reported failure';

/** Set once the unconfigured operator KB has been logged: it is a setting, so
 *  one line per process says all there is to say. */
let kbNotesOffLogged = false;

/** Await one kb_note write. Returns null when saved, else a fixed reason word
 *  for the log (an error message could echo the note). Never throws. With no
 *  time left the write still starts but is not awaited. An abandoned write is
 *  not cancelled, so it may still land late. */
async function kbNoteWriteFailure(write: () => Promise<boolean>, timeoutMs: number): Promise<string | null> {
  let timer: NodeJS.Timeout | undefined;
  try {
    if (timeoutMs <= 0) {
      write().catch(() => {});
      return KB_NOTE_TIMED_OUT;
    }
    return await Promise.race([
      write().then((saved) => (saved ? null : KB_NOTE_REPORTED_FAILURE)),
      new Promise<string>((resolvePromise) => {
        timer = setTimeout(() => resolvePromise(KB_NOTE_TIMED_OUT), timeoutMs);
      }),
    ]);
  } catch {
    return 'the writer threw';
  } finally {
    clearTimeout(timer);
  }
}

/**
 * Parse + execute a lane turn's terminal PA_META envelope. Accepted types run
 * through the SAME machinery the task lane uses; every other type produces
 * one rejection notice into the turn log (task-executor's doctrine). The
 * turn log is the lane workdir's `turns.log` — the lane-side record the
 * notices land in (PWA lanes have no FYI; the ledger is the transport).
 */
export async function runPwaMetaActions(
  job: LaneDispatch,
  output: string,
  deps: LaneExecutorDeps,
  log: LaneLog,
): Promise<string[]> {
  const parsed = deps.pa.parsePaMeta(output);
  const notices: string[] = [];
  // Promise critic (vi side, 2026-10-16): follow-up mechanisms armed THIS turn,
  // computed while the accepted actions run (registered watch_job, delivered
  // question, fired run_skill — the run_skill arming the bot's reply-send seam
  // cannot see is visible here).
  let followUpArmed = false;
  // Only time spent waiting on kb_note writes counts against it.
  let kbNoteBudgetMs = deps.kbNoteTimeoutMs ?? KB_NOTE_WAIT_BUDGET_MS;
  const home = deps.paHomeDir ?? paHome();
  const repo = deps.repoRoot ?? repoRootFromModule(import.meta.url);
  // The workdir stays the STORE key (suffixed — the member brain dir is
  // correct); the chat/thread split below feeds ROUTING compositions, so it
  // derives from the ROUTING key: a suffixed key split on '_' yields the
  // malformed thread id `0.t-<id>` (WP-5).
  const workdir = join(home, 'topic-brains', job.key);
  const spawnFn = deps.spawnFn ?? nodeSpawn;
  // Member gates (2026-11-23, item 2d): the server env carries no member stamp,
  // so the member marker is the lane's suffixed store key.
  const memberLane = deps.pa.isMemberLaneStoreKey?.(job.key) === true;
  const [chatIdStr, threadIdStr] = (deps.pa.routingKeyOfStoreKey
    ? deps.pa.routingKeyOfStoreKey(job.key)
    : job.key
  ).split('_');

  const actions =
    parsed.meta !== null && typeof parsed.meta === 'object' && Array.isArray((parsed.meta as { actions?: unknown }).actions)
      ? ((parsed.meta as { actions: Array<Record<string, unknown> & { type?: string }> }).actions)
      : [];
  for (const action of actions) {
    const type = typeof action.type === 'string' ? action.type : '';
    // Acceptance gate is the frozen vocabulary itself — every other type,
    // including a missing/empty one, produces the single rejection notice.
    if (!(PWA_LANE_PA_META_TYPES as readonly string[]).includes(type)) {
      notices.push(noticeFor(type === '' ? 'unknown' : type));
      continue;
    }
    if (type === 'question') {
      const taskId = typeof action.task_id === 'string' ? action.task_id : job.task_ids[0];
      const qText = typeof action.text === 'string' ? action.text.trim() : '';
      const rawOptions = Array.isArray(action.options) ? action.options : [];
      if (taskId === undefined || taskId === '') {
        notices.push("_(question rejected: no task to attach it to)_");
      } else if (memberLane && !job.task_ids.includes(taskId)) {
        // Member gates (verifier 2026-11-23): `task_id` is worker output and
        // task_input.py resolves the tenant from the task row itself — a member
        // lane may only ask on the tasks this dispatch serves, never on the
        // operator's or another member's task.
        log('warn', 'question refused: member lane named a task it does not serve', { key: job.key, resource: job.resource });
        notices.push(MEMBER_LANE_REFUSAL_NOTICE);
      } else if (qText.length < 1 || qText.length > 500) {
        notices.push('_(question rejected: text must be 1..500 chars)_');
      } else if (
        rawOptions.length < 1 || rawOptions.length > 4 ||
        !rawOptions.every((o) => typeof o === 'string' && o.trim().length >= 1 && o.trim().length <= 40)
      ) {
        notices.push('_(question rejected: options must be 1..4 strings of 1..40 chars)_');
      } else {
        // The voice-inbox question primitive: transitions the task to
        // awaiting_input and pages the operator; the answer lands through
        // answerAndResume's steer entry — the resume path already exists.
        const script = join(repo, 'projects', 'voice-inbox', 'scripts', 'task_input.py');
        const child = spawnFn(resolvePythonCommand(), [
          script, 'create', '--task', taskId, '--kind', 'choice',
          '--prompt', qText, '--param', `options=${JSON.stringify(rawOptions.map((o) => String(o).trim()))}`,
        ], { cwd: repo, windowsHide: true });
        let stderr = '';
        child.stderr?.on('data', (d: Buffer) => { stderr += d.toString(); });
        const code = await new Promise<number | null>((resolvePromise) => {
          child.on('error', () => resolvePromise(null));
          child.on('close', (c) => resolvePromise(c));
        });
        if (code !== 0) {
          log('warn', `question action for ${taskId} failed (exit ${String(code)}): ${stderr.trim().slice(0, 200)}`, { task_id: taskId, resource: job.resource });
          notices.push('_(question could not be delivered)_');
        } else {
          followUpArmed = true;
        }
      }
      continue;
    }
    if (type === 'watch_job' && memberLane) {
      // Member gates (verifier 2026-11-23): a member lane never registers a
      // watch — a watch reads any absolute path server-side, outside the worker
      // read-guard, and reports to the operator's surfaces.
      log('warn', `${type} refused: member lane`, { action: type, key: job.key, resource: job.resource });
      notices.push(MEMBER_LANE_REFUSAL_NOTICE);
      continue;
    }
    if (type === 'watch_job') {
      // WP-J (2026-11-05): the serving turn's tier rides the route carry
      // (`pwa.decision` — the validated BrainCarry shape). The build-tier
      // deferral policy lives INSIDE validateWatchInput; this seam only hands
      // it the tier and logs the ambiguous fail-open verdict it returns.
      const servingTier =
        typeof job.decision?.tier === 'string' && job.decision.tier.length > 0
          ? job.decision.tier
          : undefined;
      const check = (action.check ?? {}) as { type?: string; path?: string; pattern?: string; since_iso?: string; pid?: number };
      const candidate = {
        description: typeof action.description === 'string' ? action.description.trim() : '',
        check: {
          type: check.type ?? '',
          path: check.path,
          pattern: check.pattern,
          sinceIso: check.since_iso,
          pid: check.pid,
        },
        intervalSeconds: typeof action.interval_seconds === 'number' ? action.interval_seconds : undefined,
        deadlineMinutes: typeof action.deadline_minutes === 'number' ? action.deadline_minutes : undefined,
        source: { kind: 'pa_meta' as const, chatId: chatIdStr, threadId: Number(threadIdStr), refId: null },
        ...(servingTier !== undefined ? { servingTier } : {}),
      };
      const validation = deps.pa.validateWatchInput(candidate);
      if (!validation.ok) {
        notices.push(`_(watch_job rejected: ${validation.error})_`);
      } else {
        if ((validation as { ambiguousDeferral?: boolean }).ambiguousDeferral === true && servingTier !== undefined) {
          deps.pa.logAmbiguousDeferral?.({
            seam: 'watch_job',
            tier: servingTier,
            text: candidate.description,
            chatId: chatIdStr,
            threadId: Number(threadIdStr),
          });
        }
        try {
          const reg = await deps.pa.addWatchJob(candidate);
          if (reg.ok) followUpArmed = true;
          notices.push(
            reg.ok
              ? `_(Watch registered: ${reg.watch?.id ?? ''} — I'll report here when it completes.)_`
              : `_(watch_job rejected: ${reg.error})_`,
          );
        } catch (err) {
          notices.push(`_(watch_job rejected: ${(err as Error).message})_`);
        }
      }
      continue;
    }
    if (type === 'run_skill' && memberLane) {
      // Deterministic member refusal (the P4 gate, narrowed to run_skill by
      // W4 WP-5): a member lane never fires a skill. kb_note no longer lands
      // here — the branch below writes it to HER space.
      log('warn', `${type} refused: member lane`, { action: type, key: job.key, resource: job.resource });
      notices.push(MEMBER_LANE_REFUSAL_NOTICE);
      continue;
    }
    if (type === 'kb_note') {
      const domain = typeof action.domain === 'string' ? action.domain.trim() : '';
      const note = typeof action.note === 'string' ? action.note.trim() : '';
      if (domain !== '' && note !== '' && domain.length <= 100 && note.length <= 300) {
        let write: (() => Promise<boolean>) | undefined;
        if (memberLane) {
          // W4 WP-5 (SPEC §3.6, E9): a member note lands in HER space via the
          // member writer — never the operator's Ecosystem KB. The tenant id
          // is derived exactly as the member env stamp derives
          // PA_VOICE_INBOX_TENANT (the store key's own suffix). The writer
          // seam absent is a fail-closed refusal (the plain action notice).
          const appendMember = deps.pa.appendMemberKbNote;
          if (appendMember === undefined) {
            log('warn', 'kb_note refused: member lane has no member space writer', { key: job.key, resource: job.resource });
            notices.push(noticeFor('kb_note'));
          } else {
            const tenantId = job.key.slice(job.key.indexOf('.') + 1);
            write = () => appendMember(tenantId, domain, note);
          }
        } else {
          write = () => deps.pa.appendKbNote(domain, note);
        }
        // Awaited so the turn does not complete ahead of the note, and a lost
        // note is never silent.
        if (write !== undefined) {
          const waitedFrom = performance.now();
          const failure = await kbNoteWriteFailure(write, kbNoteBudgetMs);
          // A timer can fire a fraction early; a timeout spends the whole budget.
          kbNoteBudgetMs = failure === KB_NOTE_TIMED_OUT ? 0 : kbNoteBudgetMs - (performance.now() - waitedFrom);
          if (failure !== null) {
            const notesOff = !memberLane && failure === KB_NOTE_REPORTED_FAILURE
              && deps.pa.kbSourcesPath !== undefined && !deps.pa.kbSourcesPath();
            if (!notesOff) {
              log('warn', `kb_note not saved: ${failure}`, { action: type, key: job.key, resource: job.resource });
            } else if (!kbNotesOffLogged) {
              kbNotesOffLogged = true;
              log('info', 'kb_note: notes are off (no knowledge-base path is configured)', { action: type, key: job.key, resource: job.resource });
            }
            notices.push(KB_NOTE_FAILED_NOTICE);
          }
        }
      }
      continue;
    }
    if (type === 'run_skill') {
      const skillName = typeof action.skill === 'string' ? action.skill : '';
      if (/^[a-zA-Z0-9_-]+$/.test(skillName) && !deps.pa.PA_META_PROTECTED_SKILLS.has(skillName)) {
        followUpArmed = true;
        // Operator decision A4 (2026-12-07): the spawned `pa run` is a
        // conversation deliverable — the governing operator pick (the fold's
        // newest, pa's firstManualSelect rule over the SAME tasks.manual_select
        // snapshots the lane dispatch itself used) rides PA_MANUAL_SELECT, so
        // run.ts forwards it into decideSkillDispatch and stamps the same
        // provenance vocabulary a lane turn stamps. Child-spawn env rule
        // (2026-11-01): with NO pick the key is DELETED from the child env, so
        // a stale outer pick (this process's own env) can never leak into a
        // run it does not govern. Fail-open: a throwing read is a no-pick
        // spawn — today's env.
        let skillPickEnv: string | undefined;
        try {
          const picks = await deps.readManualSelects?.(job.task_ids);
          if (picks !== undefined && deps.pa.firstManualSelect !== undefined) {
            let clock: Record<string, string | number> | undefined;
            try {
              clock = await deps.readTaskCreatedAt?.(job.task_ids);
            } catch {
              clock = undefined;
            }
            const gov = deps.pa.firstManualSelect(picks, job.task_ids, clock);
            if (gov !== undefined) skillPickEnv = JSON.stringify(gov);
          }
        } catch {
          skillPickEnv = undefined;
        }
        const childEnv: Record<string, string | undefined> = { ...process.env };
        if (skillPickEnv !== undefined) childEnv.PA_MANUAL_SELECT = skillPickEnv;
        else delete childEnv.PA_MANUAL_SELECT;
        // task-executor's fire-and-forget spawn shape: a spawned skill is a
        // fresh dispatch on the default cascade — the lane's own pin already
        // rode THIS dispatch; the conversation's operator pick rides with it
        // (A4).
        spawnFn('pa', ['run', skillName], {
          cwd: repo,
          detached: true,
          stdio: 'ignore',
          shell: true,
          windowsHide: true,
          env: childEnv,
        })
          .on('error', (err: Error) => {
            log('warn', `fire-and-forget pa run failed: ${err.message}`, { skill: skillName, resource: job.resource });
          })
          .unref();
      } else {
        notices.push(noticeFor('run_skill'));
      }
      continue;
    }
  }

  // Promise critic (vi side, 2026-10-16): the lane dispatch IS the async job,
  // so a promise-shaped reply that armed no follow-up this turn is the same
  // unarmed_promise violation the bot logs from its reply-send seam — logged to
  // the SAME rules-violations.jsonl in the AI-165 record shape (refId null: a
  // PWA lane mints none). Log-only; the critic never throws and an absent seam
  // (pa-free test stubs) skips silently. The unified pwa adapter harvests through
  // this one function, so this is the single vi call site.
  deps.pa.runPromiseCritic?.({
      text: parsed.cleaned,
      chatId: Number(chatIdStr),
      threadId: Number(threadIdStr),
      refId: null,
      asyncJobDispatched: true,
      followUpArmed,
    });

  // Turn log (§1.8's "into the turn log"): the stripped reply plus every
  // notice, appended under the lane workdir — the lane's own audit record.
  try {
    mkdirSync(workdir, { recursive: true });
    const lines = [
      `\n===== ${job.resource} ${new Date().toISOString()} =====`,
      parsed.cleaned,
      ...notices,
      '',
    ].join('\n');
    appendFileSync(join(workdir, 'turns.log'), lines, 'utf8');
  } catch (err) {
    log('warn', `turn log write failed for ${job.resource}: ${(err as Error).message}`, { resource: job.resource });
  }
  return notices;
}
