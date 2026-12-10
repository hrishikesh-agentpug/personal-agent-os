import type { RateLimitClassification, RateLimitSource } from './rate-limits.js';
import type { SystemicConfigInput } from './lib/systemic-types.js';

export type FailoverKind = 'rate-limit' | 'unavailable' | 'failure' | 'proactive-warning';

export interface FailoverNotifyPayload {
  from: string;
  to: string | null;
  kind: FailoverKind;
  reasonText: string;
  minutes?: number;
  classification?: RateLimitClassification;
  source?: RateLimitSource;
  resetsAtIST?: string;
  usedPercent?: number;
  raw?: string;   // unfiltered error text for cases where parsing was partial
  /** Expected per-dispatch failover (no bench recorded, e.g. devin paid-model
   *  credit refusal): hop provenance still records it, but operator-facing
   *  notifiers must log only, never page. */
  silent?: boolean;
}

/**
 * Declared values for one tunable — a HINT LIST FOR DISPLAY, NEVER A GATE.
 *
 *  - string[]                : the canonical words pass through to the CLI unchanged.
 *  - Record<canon, native>   : canonical-to-native map, for a CLI whose vocabulary
 *                              differs (e.g. high -> "3"), so one bot-level word
 *                              keeps one meaning across every worker.
 *
 * A value OUTSIDE this list is still accepted and passed through; the bot may
 * merely note "not a known value for <worker>". See TunableSpec.
 */
export type TunableValues = string[] | Record<string, string>;

/**
 * One user-settable knob a worker's CLI exposes (e.g. model, reasoning effort),
 * declared per worker under `tunables:` in config.yaml.
 *
 * DECLARING A FLAG A CLI DOES NOT HAVE BREAKS EVERY DISPATCH TO THAT WORKER —
 * an invalid flag is rejected by the CLI itself, so it looks like a worker
 * outage, not a settings error (this exact bug shipped in the agy scaffold with
 * --yolo/--output-format and went unnoticed). Declare only flags verified
 * against that CLI's own --help. Under-declaring is safe; over-declaring is not.
 *
 * Contract: STRICT ON THE KNOB, FREE ON THE VALUE. The setting NAME and its arg
 * template are validated against this declaration at command time; the VALUE
 * never is. Model names move fast (agy self-updated from "Gemini 3.5 Flash" to
 * "Gemini 3.6 Flash" within one afternoon), so any allowlist of values would
 * ship stale. A bad value fails visibly at the CLI with the CLI's own error.
 *
 * `args` IS AN ARG TEMPLATE, NOT flag+value. A flag/value pair cannot express
 * codex, which has no --effort flag and spells the same concept as a config
 * override: ["-c", "model_reasoning_effort={value}"]. Every occurrence of the
 * literal "{value}" in any element is replaced with the (native-mapped) value;
 * at least one element must contain it, or the user's value would be silently
 * dropped.
 */
export interface TunableSpec {
  args: string[];          // arg template appended when the setting is SET, e.g. ["--model", "{value}"]
  default?: string;        // worker-level default (cascade tier 3); omit to fall through to the CLI's own default
  description?: string;    // human-readable help text (bot + dashboard print it)
  values?: TunableValues;  // declared values — display hint only, never validated against
  /**
   * Settings this one SUPERSEDES: when this setting resolves to a value, each
   * named setting contributes NO ARGS for that dispatch, even though it is set.
   *
   * Knobs are independent for most CLIs, but not all — and where they are not,
   * emitting both is the worst possible failure: the CLI rejects the command
   * line, so EVERY dispatch in that topic dies and reads as a worker outage
   * rather than a settings mistake. Which pairs conflict is CLI knowledge, and
   * CLI knowledge belongs in config (hardcoding worker names in TypeScript is
   * exactly what rotted before), so the conflict is declared here rather than
   * detected in code. Motivating case (agy v1.1.5, verified live 2026-07-22):
   * its reasoning effort is EMBEDDED in the model name
   * (gemini-3.6-flash-high), and its Claude-family models reject --effort
   * outright — so `model: {supersedes: [effort]}`.
   *
   * Deliberately tier-INDEPENDENT: a model set at ANY tier supersedes an effort
   * set at any other. The rule states that the two cannot go on the command line
   * together at all, which is not a question of who set what more recently.
   *
   * The superseded setting keeps its stored value and is still reported to the
   * user (flagged as superseded) — suppression applies to the ARGS only, so
   * clearing the winner brings it straight back.
   */
  supersedes?: string[];
}

export interface WorkerConfig {
  name: string;
  command: string;
  args: string[];
  check: string;
  rate_limit_patterns: string[];

  /**
   * Auth-refusal patterns (2026-10-16): error-channel phrases (case-insensitive
   * substring, same mechanics as `rate_limit_patterns`) whose match routes a
   * failed dispatch to the auth classifier. A classifier-confirmed
   * 'auth-error' AUTO-BENCHES the worker — same rate-limit-state.json store and
   * cooling-skip demotion as the quota bench — until expiry or a signed-in
   * relogin clears it (`clearWorkerCooldown(onlyClassification: 'auth-error')`).
   * The pattern hit alone never benches. Absent = no auth scan (backward
   * compatible).
   */
  auth_patterns?: string[];
  priority: number;
  state_dir?: string;      // where this CLI writes conversation state
  state_pattern?: string;  // glob pattern for state files (e.g. "*.jsonl")
  input_mode?: 'arg' | 'stdin-json' | 'stdin-text';  // how to pass prompt: CLI arg (default), stdin stream-json, or stdin plain text
  output_format?: string;  // e.g. "stream-json" for NDJSON output
  check_timeout?: number;  // seconds to wait for version check (default 30)
  /**
   * Per-worker override for the first-stdout deadline (ms). Stream-JSON workers
   * that can answer on stderr and then hang — opencode's free-limit path — die
   * here instead of at the 120 s global default. Absent = the global default
   * (`PA_WORKER_FIRST_OUTPUT_MS`, 120 s); 0 disables the deadline for the worker.
   */
  first_output_ms?: number;
  /**
   * Stream-dialect opt-in for a renamed-but-compatible worker (cli-fleet WP-C):
   * `'agy'` / `'kilo'` makes `isAgyStreamWorker` / `isKiloStreamWorker` true for
   * this row even when its name is not in the exported name Sets. Absent/null =
   * today's name-Set behavior, byte-identical.
   */
  stream_dialect?: 'agy' | 'kilo' | null;
  tunables?: Record<string, TunableSpec>;  // per-worker settable knobs (see TunableSpec); absent = worker has none, behaves exactly as before
  /**
   * Optional allowlist of secret names this LLM worker receives.
   *
   * SEMANTICS (backward compatible):
   * - Field ABSENT: worker receives ALL secrets (current behavior).
   * - Field PRESENT: worker receives ONLY the named secrets.
   *
   * LLM workers (agy, claude, codex, zclaude): this field controls which secrets
   * from secrets.env are injected into the worker's environment.
   *
   * Shell skills (cmd: skills): these keep their existing frontmatter `secrets:`
   * filtering, which already default-denies — this field does not affect them.
   *
   * Secret names must match the pattern [A-Z0-9_]+ (uppercase alphanumeric + underscore).
   * Unknown names (not present in secrets.env) warn but don't block dispatch —
   * the worker receives the subset that exists.
   *
   * MOTIVATION: Defense-in-depth. A worker compromised (exploit, leaked token in logs,
   * or supply-chain backdoor) can only access secrets it was explicitly granted.
   */
  secret_allowlist?: string[];

  /**
   * When true, this worker is EXCLUDED from automatic failover ordering —
   * runWithFailover skips it unless the dispatch EXPLICITLY names it
   * (options.preferredWorker or config.worker_pin). For workers that are
   * manually selectable (bot /agent, skill `worker:` frontmatter) but should
   * never receive another worker's spilled-over traffic. (Added 2026-08-21
   * after a worker silently swallowed failover runs while its stream dialect
   * was unparsed — the worker itself is fine for manual use, but the operator
   * wants it out of every automatic chain.)
   */
  manual_only?: boolean;

  /** Quota accounting for this worker (plans/2026-09-30-routing-policy-as-prose-SPEC.md §2.1). Absent = source 'none', headroom 'unknown'. */
  quota?: WorkerQuotaConfig;
}

export interface EvaluatorConfig {
  worker: string;    // which CLI evaluates (default: "claude")
  timeout: number;   // max seconds for evaluator (default: 60)
}

export interface BgTasksConfig {
  alert_seconds: number;
  alert_repeat_seconds: number;
}

/** Operator override for one declared maintenance job (see
 *  pa/src/lib/maintenance/types.ts). May only DISABLE a job or CHANGE its
 *  cadence — never add or widen a target, flip `destructive`, or clear
 *  `shedWhenDegraded: false`. */
export interface MaintenanceConfig { enabled?: boolean; everyMs?: number; }

/**
 * Deployment policy for the Telegram voice-transcription feature (see
 * plans/2026-08-04-telegram-voice-transcription.md, D1/D2). Lives in
 * config.yaml, not secrets.env: these are choices an operator makes once —
 * which engine family, which cloud provider order, which local execution
 * mode — not operational tuning like timeouts, which are PA_VOICE_* env
 * vars (D1's hard split: a knob with two homes is a knob nobody can predict
 * the effective value of).
 *
 * `phonon` = local Phonon-2 only: audio never leaves the machine and cloud is
 * never attempted.
 */
export type TranscriptionEnginePreference = 'auto' | 'cloud' | 'local' | 'phonon';
export type TranscriptionWorkerMode = 'spawn' | 'persistent';

/**
 * `worker_mode` applies to the LOCAL engine only — cloud calls have no model
 * to load, so there is nothing for a persistent process to amortise.
 *
 * Mode switching is a static config edit. No code may choose a mode
 * per-message based on load, frequency, or recent latency: that would
 * introduce nondeterminism into a path whose failure modes are already hard
 * to reproduce, and runs against this repo's move toward declared,
 * observable configuration over hidden-timer/heuristic behaviour (AI-100).
 *
 * `cloud_order` is a config field rather than a hard-coded constant because
 * which cloud ASR provider to prefer is deployment knowledge, and this
 * repo's standing discipline is that CLI/provider knowledge lives in
 * config, not in TypeScript (see the `TunableSpec` doc comment above).
 */
export interface TranscriptionConfig {
  engine_preference: TranscriptionEnginePreference;
  worker_mode: TranscriptionWorkerMode;
  cloud_order: string[];
  /**
   * ISO 639-1 language code, optionally region-qualified (e.g. "en" or
   * "en-US") — threaded into every cloud provider call and the local
   * engine's language hint. `null`/absent means auto-detect (the default).
   *
   * Config-load-time validation warns (falls back to auto-detect) on a
   * malformed value, and separately warns — but still accepts — a
   * non-English value combined with `engine_preference: 'local'` or
   * `'phonon'`: the local engines (Whisper `small.en` and Phonon-2) are both
   * English-only and will silently mistranscribe or transliterate
   * non-English audio rather than error.
   */
  language?: string | null;
}

  /**
   * The optional `browser:` block (AI-246 WP-D). Always resolved to defaults in
   * loadConfig — like bg_tasks — so consumers read a concrete port. `cdp_port`
   * is the Chrome DevTools port PA launches its headed browser-session Chrome
   * with; Playwright MCP attaches to it via PLAYWRIGHT_MCP_CDP_ENDPOINT instead
   * of launching its own Chrome.
   */
export interface BrowserConfig {
  cdp_port: number;  // 1024..65535, default 9222
}

/**
 * `slotPriority` is documented inline in `RunOptions`:
 *   - 'routing' : 'admission' waiters poll for a freed worker slot every 250ms
 *     instead of the 5s normal cadence, set ONLY for short-lived routing dispatches
 *     (the bot's voice-routed thread executor does). 
 *     Forwarded by runWithFailover's options spread; deliberately NOT set by commands/run.ts's
 *     preferred-worker path.
 *   - 'normal' : (default) normal cadence.
 *   - Absence is backwards compatible.
 */

/**
 * PA's typed view of the optional `voice_inbox:` config block — only the keys
 * PA itself consumes. The voice-inbox app reads the same config.yaml keys
 * through its own loader (projects/voice-inbox/src/config.ts); the fallback
 * maintenance job reads inbox_topic/keyword_topics raw. This is NOT a
 * duplicate loader — one YAML file, two typed views.
 */
export interface VoiceInboxConfig {
  port?: number;                    // voice_inbox.port — app server bind port; consumers default to 8787
  screencast_ingest_token?: string; // voice_inbox.screencast_ingest_token — shared Bearer secret injected as PA_SCREENCAST_INGEST_TOKEN (AI-246)
  idle_restart?: boolean;           // voice_inbox.idle_restart — restart when dist is newer than the server and no build or test is running (default false)
}

export interface PaConfig {
  workers: WorkerConfig[];
  evaluator?: EvaluatorConfig;
  topic_defaults?: Record<string, string>;  // topicKey ("chatId_threadId") → worker name
  bg_tasks: BgTasksConfig;
  concurrency_limit?: number; // max parallel skills in catchup; undefined = follow the dynamic worker-slot cap
  maintenance?: Record<string, MaintenanceConfig>;
  transcription?: TranscriptionConfig;
  usage?: UsageConfig;
  cost_tier?: CostTierConfig;  // optional cost-tier window configuration
  idle?: IdleConfig;  // optional idle gate (absent = defaults; docs/idle-gate.md)
  model_router?: ModelRouterConfig;  // optional model router (block absent = no router, the deterministic floor serves; block present = the router decides)
  bus_delivery?: BusDeliveryConfig;  // optional bus-delivery daemon (always on; only opencode.endpoint_pins is configurable); loopback-only opencode injection
  quota_aware_failover?: boolean;  // opt-in flag for health-score-based worker ordering (default false)
  worker_pin?: string;  // persisted override for 'pa worker pin <name>'
  git_workflow?: GitWorkflowConfig;  // absent = auto-resolved; see GitWorkflowConfig
  browser: BrowserConfig;          // always resolved (default cdp_port 9222), like bg_tasks
  voice_inbox?: VoiceInboxConfig;  // absent = the app is not configured; block is optional
  self_improver?: { systemic?: SystemicConfigInput };  // optional systemic-failure detector config (2026-09-28)
  channels?: ChannelsConfig;       // optional channels: block — parsed inert (no consumer branches on it, channel wave W1)
  topics?: TopicsConfig;           // optional topics: block (fixed taxonomy) — absent fields take the defaults
}

export interface UsageConfig {
  budget_monthly_usd?: number;  // optional monthly budget in USD; parsed but alerting is not implemented yet — reserved for future budget alerts
}

export type GitCommitCadence = 'end_of_day' | 'manual' | 'off';
export type GitReportLevel = 'quiet' | 'summary' | 'full';

/** Git-workflow cadence (phase 3, docs/deployment.md § pa update). `enabled`:
 *  explicit false always wins; explicit true wins; ABSENT = auto — true only
 *  when the normalized origin URL differs from the canonical framework repo
 *  (resolveGitWorkflowEnabled, lib/git-cadence.ts). */
export interface GitWorkflowConfig {
  enabled: boolean;
  commit?: GitCommitCadence; // default 'end_of_day' when enabled
  report?: GitReportLevel; // default 'quiet' (failures only)
  push?: boolean; // default false — the nightly push arm is opt-in (resolveGitWorkflowCadence)
  /** Branch-merge-flow ref map (build-spec 2.1); absent keys resolve in resolveTrunkRefs. */
  refs?: Partial<TrunkRefs>;
  /** Branch-merge-flow block (build-spec 2.1); resolved by resolveFlow. */
  flow?: FlowConfig;
}
/** Resolved ref map: every key present. */
export interface TrunkRefs {
  machine: string;
  private_remote: string;
  machine_branch: string;
  public_remote: string;
  merge_branch: string;
  release_branch: string;
}
/** `git_workflow.flow` as parsed; every key optional. */
export interface FlowConfig {
  role?: 'publisher' | 'peer';
  public_repo?: string;
  private_repo?: string;
  publisher_clone?: string;
  publisher_push_url?: string;
  public_identity?: { name: string; email: string };
  machines?: string[];
  /** Machines whose nightly backup the morning check expects (default: every machine). A machine left out
   *  shares its branch through the 15-minute exchange only, with no nightly push of its own. */
  backup_machines?: string[];
  publisher_machine?: string;
  scan?: { engine?: 'agy' | 'zclaude'; engine_cmd?: string; jobs?: number };
  disk_floor_gb?: number;
  gh_bin?: string;
  python_bin?: string;
  caps?: Record<string, number>;
  nightly?: { start: string; deadline: string };
}
// Push cadence: (re-)implemented 2026-11-18 (pushcad wave) per operator directive
// 2026-11-12 — the daily end-of-day-commit job's push arm is the only scheduled
// pusher. `push` defaults to false (a fresh install never auto-pushes; commits
// stay auto per the `enabled` doctrine). The arm dispatches the detached
// pa/scripts/push-cadence.mjs wrapper, which runs the push skill only when
// origin/main differs from local HEAD.
// RETIRED 2026-11-18 (strays wave): `GitWorkflowConfig.report_thread` was deleted —
// the summary/full report thread id was a telegram-era routing artifact, and the
// report now posts to the resolved alerts surface with no thread override. A legacy
// `git_workflow.report_thread:` key in a config is ignored.

/** The optional `channels:` block (telegram-optional-channel program, W1
 *  2026-09-25). Mint-channel resolution is LIVE: `pa conversation mint` and
 *  route_task.py's `--create-topic` resolve their mint target through it;
 *  the engine flags beyond the mint gate stay inert until W2+. Absent
 *  resolves to telegram-on/pwa-off, zero behavior change on upgrade.
 *  `enabled`/`control` accept booleans only; `default_mint_channel`
 *  accepts 'telegram'|'pwa'; `default_conversation` matches /^-?\d+_\d+$/ —
 *  anything else warn-and-drops that field; a block parsing to no valid
 *  fields is dropped entirely (drop-empty doctrine, same as parseTopics). */
export interface ChannelsConfig {
  default_mint_channel?: 'telegram' | 'pwa';
  telegram?: {
    enabled?: boolean;
    /** absent ⇒ mirrors telegram.enabled at resolve time */
    control?: boolean;
    default_conversation?: string;
  };
  pwa?: {
    enabled?: boolean;
    default_conversation?: string;
  };
}

/** Optional `topics:` block (fixed taxonomy, docs/topics-taxonomy.md). Absent fields take the
 *  defaults; an ABSENT block means mint_policy 'fixed' (runtime never mints standing areas). */
export interface TopicsConsolidationConfig {
  add_min_conversations?: number;    // default 5
  add_window_days?: number;          // default 14
  split_min_conversations?: number;  // default 5  (per sub-cluster)
  split_traffic_days?: number;       // default 30
  split_min_brain_bytes?: number;    // default 8192
  merge_overlap?: number;            // default 0.5
  retire_days?: number;              // default 90
  hide_days?: number;                // default 90
  max_decisions_per_run?: number;    // default 3
  cooldown_days?: number;            // default 14
  reversal_guard_days?: number;      // default 90
  immunity_days?: number;            // default 30
}
export interface TopicsConfig {
  mint_policy?: 'fixed' | 'open';    // default 'fixed'
  hidden_areas?: string[];           // seed_ids forced hidden (or visible with "!" prefix)
  consolidation?: TopicsConsolidationConfig;
}

export interface CostTierPeakWindowUtc {
  days?: number[];      // 0-6 (0=Sunday) — days of week treated as peak; default [1,2,3,4,5]
  start_hour?: number;  // 0-23 UTC — start of peak window; default 6
  end_hour?: number;    // 0-23 UTC — end of peak window; default 10 (must be > start_hour for v1)
}

/** What an active rule does to a named worker at the dispatch seam. `demote`
 *  only reorders (the worker is still tried, last); `ban` removes it from
 *  automatic dispatch entirely and outranks any explicit pin. */
export type ConstraintAction = 'demote' | 'ban';

/** A rule's UTC window. `days` is 0-6 (0 = Sunday) and `end_hour` is EXCLUSIVE
 *  and may be 24 — so `{ days: [0..6], start_hour: 0, end_hour: 24 }` is the
 *  always-open shape (peak_window_utc caps end_hour at 23 and cannot express
 *  it; a rule window can). */
export interface ConstraintRuleWindow {
  days: number[];      // 0-6 (0 = Sunday)
  start_hour: number;  // 0-23 inclusive
  end_hour: number;    // 1-24 inclusive, EXCLUSIVE as a bound (h < end_hour)
}

export interface ConstraintRule {
  workers: string[];
  window: ConstraintRuleWindow;
  action: ConstraintAction;
}

export interface CostTierConfig {
  peak_window_utc?: CostTierPeakWindowUtc;  // optional peak window override; default Mon-Fri 06:00-10:00 UTC
  /** Deterministic worker rules applied at every dispatch seam, with no model
   *  call. PRESENT — even as `[]` — REPLACES the legacy rule (a model_router
   *  block demoting its zai_workers inside peak_window_utc); absent keeps
   *  that legacy rule. Rules apply from deploy. */
  rules?: ConstraintRule[];
}


/**
 * Model router (2026-09-18, plans/2026-09-18-model-router-SPEC.md). Absent
 * block = no router: the deterministic floor (plus lane pins) serves. A
 * present block is configuration data, not a switch: the router decides on
 * every surface and channel and logs each decision. Worker names in table/effort_projection are NOT validated at load —
 * the router's availability layer re-checks fleet membership at resolve time
 * and fails open.
 */
export type CapabilityTier = 'quick_lookup' | 'standard' | 'deep_reasoning' | 'rich_toolchain';
export type EffortScore = 1 | 2 | 3 | 4 | 5;
export interface ModelRouterPolicyRow {
  worker: string;
  model?: string;            // omitted = the worker's configured default model
  max_tier: CapabilityTier;  // highest tier this row satisfies
  max_score: EffortScore;    // highest effort Score this row can express
}
export interface ModelRouterEffortProjection {
  tunable: 'effort' | 'none' | 'model-suffix'; // 'model-suffix' = effort encoded in model id suffix
  map?: Partial<Record<EffortScore, string>>; // when tunable === 'effort' or 'model-suffix'
}
/** Unified routing brain phase C (K-C1..K-C4): rung 2 of the fallback ladder —
 *  ONE fleet worker answers the routing classifier's question set when
 *  TypeSafe cannot. Always configured when the `model_router` block exists;
 *  parsed with defaults filled (timeout_ms 90000, max_concurrent 2). */
export interface JudgeFallbackConfig {
  /** Optional pin naming a configured worker; absent = the cheapest healthy
   *  worker from the rung-3 floor picker. */
  worker?: string;
  timeout_ms: number;
  max_concurrent: number;
}

export interface ModelRouterConfig {
  judge?: 'typesafe';            // only value this wave; reserved
  state_max_chars?: number;      // default 4000
  context_max_chars?: number;    // default 2000
  topic_max_chars?: number;      // default 300
  zai_workers?: string[];        // default ['zclaude']
  /** Conversation stickiness (intent decision 19): absent = ON when the block
   *  exists — keep the incumbent worker while the turn's needs stay inside its
   *  capability envelope; escapes are capability-UP/unavailable/peak-zai-last
   *  only. `sticky: false` opts out and every turn resolves fresh. */
  sticky?: boolean;
  /** Effort stickiness (plans/2026-09-22-effort-stickiness-SPEC.md): ratchet the
   *  needs score per thread — up on any higher turn, down only after
   *  `down_after_consecutive_lows` consecutive prior turns each scoring below
   *  the held level (current turn must also be below). Always on. */
  effort_ratchet?: {
    down_after_consecutive_lows?: number; // default 2, clamped 1..10
  };
  table?: ModelRouterPolicyRow[];
  effort_projection?: Record<string, ModelRouterEffortProjection>;
  shadow_path?: string;          // default paHome()/model-router-shadow.jsonl
  /** Availability cache TTL in ms (decision 27), default 5000; `0` disables
   *  the cache (always fresh). Env override PA_MODEL_ROUTER_AVAILABILITY_TTL_MS. */
  availability_ttl_ms?: number;
  /** Placement candidate caps (decision 21): reader list cap, per-candidate
   *  goal cap, and the classifier's prompt-assembly section cap. */
  placement?: {
    candidate_cap?: number;   // default 25
    goal_chars?: number;      // default 80
    section_chars?: number;   // default 2400
    area_section_chars?: number; // default 3000 — unified routing brain phase B: the area-candidate section cap
  };
  /** Phase B (K3): placement-confidence floor, a LABEL only — an answer below
   *  it is stamped PA_ROUTING_CONFIDENCE=low and still acted on (INTENT
   *  decision 5). Absent = 0.9. */
  confidence_floor?: number;
  /** Unified routing brain phase C: the fallback ladder. The backup judge is
   *  always configured when the block exists (defaults filled by the parser). */
  ladder?: {
    judge_fallback?: JudgeFallbackConfig;
  };
  /** Routing policy as prose (plans/2026-09-30-routing-policy-as-prose-SPEC.md §2.1): absent block or enabled !== true = the cycle job no-ops. */
  policy?: ModelRouterPolicyConfig;
  /** Scoring stage (same spec §2.1): the scored order always drives the candidate chain. */
  scoring?: ModelRouterScoringConfig;
  /** Model profiles (same spec §2.1): cadence knobs for the weekly LLM research job; recalibration always runs. */
  profiles?: ModelRouterProfilesConfig;
}

/** Tap classes the operator may require a manual confirmation tap for (routing-policy-as-prose SPEC §2.1/§2.4). */
export type RoutingPolicyTapClass = 'ban' | 'manual_only' | 'priority' | 'demote' | 'table' | 'scoring' | 'effort' | 'zai_workers' | 'peak_window';
/** `model_router.policy` knobs (routing-policy-as-prose SPEC §2.1); every field optional, defaults resolved by the consuming module. */
export interface ModelRouterPolicyConfig { enabled?: boolean; path?: string; auto_apply?: boolean; tap_required?: RoutingPolicyTapClass[]; undo_retention_days?: number; compile_worker?: string; compile_timeout_minutes?: number; }
/** `model_router.scoring` knobs (routing-policy-as-prose SPEC §2.1); `min_headroom` is stored normalized — a bare number `n` parses to `{ default: n }`. `min_fit` keys are a `CapabilityTier` name or `'default'`, values 0..1 — the data-driven capability floor below which a row is not a candidate at all (no model names in code). */
export interface ModelRouterScoringConfig { weights?: { fit?: number; p?: number; headroom?: number; rank?: number }; min_headroom?: Record<string, number>; unknown_headroom?: number; prefer?: Array<{ worker: string; tiers?: CapabilityTier[]; bias?: number }>; min_fit?: Record<string, number>; }
/** `model_router.profiles` knobs (routing-policy-as-prose SPEC §2.1). */
export interface ModelRouterProfilesConfig { research_weekday?: number; research_every_days?: number; max_age_days?: number; min_samples?: number; window_days?: number; }
/** Where a worker's quota state comes from (routing-policy-as-prose SPEC §2.1). */
/** `devin-usage` spawns the operator-configured `quota.command` and reads the Devin CLI's usage status line (`<Plan> · <N>% remaining (resets in …)`); it has NO default command — see quota-sources.ts `pollDevinUsage`. */
export type QuotaSourceKind = 'zai' | 'claude-oauth' | 'agy-usage' | 'devin-usage' | 'codex-stream' | 'codex-app-server' | 'estimate' | 'none';
/** One plan window of a worker's `quota.plan` (routing-policy-as-prose SPEC §2.1). */
export interface WorkerQuotaPlanEntry { window: string; limit: number; unit: 'dispatches' | 'wall_minutes' | 'tokens'; reset: string; }
/** `workers[].quota` knobs (routing-policy-as-prose SPEC §2.1); absent = source 'none', headroom 'unknown'. */
export interface WorkerQuotaConfig { enabled?: boolean; source: QuotaSourceKind; poll_every_minutes?: number; credential_env?: string; command?: string[]; plan?: WorkerQuotaPlanEntry[]; pool?: 'gemini' | '3p'; }

/**
 * Bus delivery (2026-09-26, plans/2026-09-26-bus-delivery-SPEC.md §4.9). Delivery
 * is always on; the only knob is `opencode.endpoint_pins`, loopback URLs
 * only — a non-loopback pin is RETAINED here and refused at delivery time (the
 * parse/delivery split is deliberate: config parsing never validates reachability).
 */
export interface BusDeliveryConfig {
  opencode?: { endpoint_pins?: string[] }; // loopback URLs only; non-loopback refused at delivery time
}

export interface WorkerHealthState {
  workerName: string;
  isCoolingDown: boolean;
  consecutiveFailures: number;  // from logs/latest.json
  cooldownUntil?: string;       // ISO timestamp if cooling
}

export const DEFAULT_TIMEOUT = 3600;       // max total seconds
export const DEFAULT_IDLE_TIMEOUT = 300;   // max seconds of silence before kill

export const DEFAULT_IDLE_AFTER_MINUTES = 30;
export const MIN_IDLE_AFTER_MINUTES = 5;
export const MAX_IDLE_AFTER_MINUTES = 720;
export const DEFAULT_IDLE_DEADLINE_HOURS = 6;
export const MAX_IDLE_DEADLINE_HOURS = 24;

/** Dispatch start phases (dispatch-durability 2026-10-22). */
export type DispatchPhase = 'waiting-slot' | 'waiting-memory' | 'starting' | 'worker-started';
export interface DispatchPhaseEvent {
  phase: DispatchPhase;
  /** epoch ms the phase began */
  at: number;
  /** this hop's worker name */
  worker: string;
  /** present from 'starting' on (minted after the slot is acquired) */
  dispatchId?: string;
  /** present on 'worker-started' — the spawned shell pid */
  pid?: number;
  /** present on 'waiting-memory' */
  commitFreeMb?: number;
  floorMb?: number;
}
export type AdmissionClass = 'operator' | 'background';

export interface RunOptions {
  cwd?: string;
  env?: Record<string, string>;
  timeout?: number;
  idleTimeout?: number;
  extraArgs?: string[];
  resource?: string;   // unique identifier for the task (e.g. topicId, skillName)
  agentName?: string;  // name of the agent (e.g. agy, claude)
  isEvaluator?: boolean; // prevents recursive LLM evaluation of the evaluator itself
  // Admission-control slot priority (2026-09-11): 'routing' waiters poll for a freed
  // worker slot every 250ms instead of the 5s normal cadence. Set ONLY for short-lived
  // routing dispatches (the bot's voice-routed thread executor does); skill and
  // conversation dispatches stay unset. Forwarded by runWithFailover's options spread;
  // // deliberately NOT set by commands/run.ts's preferred-worker path.
  slotPriority?: 'routing' | 'normal';
  voiceTaskIds?: string[]; // voice-inbox task ids this dispatch serves; presence arms the park consult
  // WP1 (2026-11-24): consulted by runWithFailover before EVERY candidate
  // spawn (first try and each failover hop). True = the work was abandoned
  // out-of-band (its served voice tasks are already terminal in the ledger),
  // so no worker must be spawned: return without a hop, a card, or a cooldown
  // trip. Fail-open by contract — a probe that cannot read its source returns
  // false and changes nothing. Synchronous probes are accepted.
  isAbandoned?: () => Promise<boolean> | boolean;
  onWorkerSwitch?: (payload: FailoverNotifyPayload) => Promise<void>;
  // Capture-at-spawn (2026-10-17): fired by executeWorker the moment the
  // worker's own stream events reveal a session id (every claude stream event
  // carries session_id; codex thread.started; agy conversation_id) — long
  // before completion. Lets a lane executor land the id on its record even if
  // this run is later killed mid-work (linger-kill, idle-kill, crash), so the
  // next follow-up can RESUME the half-done session. Advisory only: never
  // called after the stream ends (the result's sessionId owns that path), and
  // a throwing callback must never break the stream.
  onSessionId?: (sessionId: string, worker: string) => void;
  // Served model (2026-10-30, provenance honesty D12): fired by executeWorker
  // once per DISTINCT value per attempt when the worker's stream reports the
  // model it is serving (claude-family init line
  // {"type":"system","subtype":"init","model":…}). The value is passed RAW
  // (e.g. 'glm-5.3-flash[1m]'), never normalised. Advisory: a throwing
  // callback never breaks the stream; never called after the stream ends.
  onServedModel?: (model: string, info: { worker: string; dispatchId: string }) => void;
  // Worker-run ceiling (2026-10-18, lane watchdog open-bugs P2): armed ONCE
  // per executeWorker attempt, right after spawn. The lane watchdog's
  // exemptWorker ceiling timer calls `kill(reason)` on breach, landing in the
  // runner's OWN kill family (killWithMessage) — so a lane-side ceiling kill
  // is a normal runner kill: runnerKillNote names the breach on the close row,
  // the tree is killed, and the cascade sees a plain worker failure. Advisory:
  // never effective after the run settles (done()'s resolved guard makes a
  // late call a no-op); each failover hop re-arms and the caller keeps only
  // the latest handle. Reasons must not start with 'Killed: agy-' (those
  // prefixes record a worker fault + cooldown — a lane ceiling is not one).
  onCeilingArm?: (kill: (reason: string) => void, info: { worker: string }) => void;
  checkAvailable?: (worker: WorkerConfig) => Promise<boolean>;
  preferredWorker?: string;  // preferred worker name (e.g. "codex") to try first
  candidateOrder?: string[];  // decision 20: routed turns — replaces the static priority order
  ignoreWorkerPin?: boolean;  // decision 25: skip config.worker_pin reordering on this dispatch
  excludeWorkers?: Set<string>; // workers to skip (already failed in earlier dispatch phases)
  updateId?: number; // Telegram update_id for log correlation
  suppressExitAlert?: boolean; // suppress worker-exit notify for intermediate failover attempts
  // Caller-side cancellation probe, polled by runWithFailover before every
  // attempt and again after a failed one, and by executeWorker's exit-alert
  // path. Returns true once the CALLER has abandoned this request (Telegram
  // /stop, /steer) — distinct from the worker failing on its own. Synchronous
  // by design: it is read inside the child's close handler.
  isCancelled?: () => boolean;
  noFallback?: boolean; // when true, stop on first failure instead of continuing to next worker
  // When true, a worker that exits 0 with empty/whitespace-only output is
  // treated as FAILED inside the failover loop (log + continue to the next
  // worker) instead of being returned as success. Set by callers whose
  // dispatch MUST produce output (run.ts sets it for skills declaring
  // operator_output — the isSilentNoOp class, moved up from post-run
  // reclassification so a silent worker fails over instead of ending the
  // cascade. 2026-08-21.) The NO_OUTPUT sentinel is non-empty output and
  // passes this check.
  requireNonEmptyOutput?: boolean;
  priorAttempts?: string[]; // workers that already failed before runWithFailover was invoked
  contextId?: string; // execution-context UUID; allows nested same-context blackboard lock re-entrancy
  getExtraArgs?: (worker: WorkerConfig) => string[] | undefined; // dynamic extraArgs resolver per failover candidate
  /** Per-hop env keys, evaluated per failover hop with that hop's WorkerConfig —
   *  merged AFTER `env` so the hop's own identity wins over any static value.
   *  This is ALSO the only place non-secret dispatch env survives: runWithFailover
   *  replaces `env` with the hop's secret_allowlist-filtered subset, which drops
   *  every non-allowlisted key before it reaches the child. Semantics mirror
   *  getExtraArgs (WS3 answer provenance, 2026-09-18). */
  getEnv?: (worker: WorkerConfig) => Record<string, string> | undefined;
  // Flag names removed from the worker's CONFIGURED args for THIS run only
  // (stripConfiguredArgs in worker-exec.ts). Bare form ('--flag value') drops
  // the flag AND its following token unconditionally; '--flag=value' drops the
  // token; repeated occurrences all drop; a stripped flag at the end of args
  // drops itself. Unset/empty ⇒ args pass through byte-identical. NEVER touches
  // extraArgs/getExtraArgs output — those are appended AFTER stripping. Applied
  // at executeWorker's single args-assembly site; runWithFailover candidates
  // inherit it through the options spread. Consumer (2026-09-06): the bot's
  // spawned-thread dispatches strip '--append-system-prompt-file' from
  // claude/zclaude so a thread does not receive the operator's static
  // bot-instructions file.
  stripArgs?: string[];
  // AI-114: when set, stamps a harvestUntil deadline (now + this) onto the
  // worker-pids registry entry, protecting it from cleanupOrphanedWorkers'
  // periodic sweep (every 60s via `pa catchup`, no excludeSkills of its own)
  // for as long as a tracked pid stays alive. Tie this to the caller's own
  // harvest budget (e.g. the bot's orphan-dispatch reaper's REAP_MAX_WAIT_MS)
  // plus slack — `pa run` skill dispatches leave it unset, keeping today's
  // kill-within-60s hygiene.
  harvestWindowMs?: number;
  bgTasksConfig?: BgTasksConfig; // BG-task alert thresholds; defaults to 300s/1800s if absent
  _bgTaskHooks?: { // injectable for tests
    getDescendantPids?: (pid: number) => Promise<Array<{ pid: number; parentPid: number }>>;
    getCommandLines?: (pids: number[]) => Promise<Map<number, string>>;
    areProcessesAlive?: (pids: number[]) => Promise<Map<number, boolean>>;
    notifyUser?: (subject: string, body: string, opts?: { dedupKey?: string }) => Promise<{ sent: boolean; suppressed: boolean }>;
    heartbeatIntervalMs?: number;
  };
  /** Fired by executeWorker at each start phase. Advisory: a throwing callback is caught and logged. */
  onDispatchPhase?: (ev: DispatchPhaseEvent) => void;
  /** Memory-admission class override; absent = derived (admissionClassFor). */
  admissionClass?: AdmissionClass;
}

/** The retired `telegram_output` contract shape (WP-04, 2026-11-14) and the
 *  `TelegramOutput` interface died with the bot tree at WP-12 (the skill
 *  delivery declaration is `operator_output?: boolean`). */

/** Optional `idle:` block (idle gate, docs/idle-gate.md). Absent fields take the defaults. */
export interface IdleConfig {
  idle_after_minutes?: number;   // MIN..MAX_IDLE_AFTER_MINUTES, default 30
  deadline_hours?: number;       // (0, MAX_IDLE_DEADLINE_HOURS], default 6
  input_source?: 'auto' | 'off'; // default 'auto'
}

export interface SkillFrontmatter {
  cron?: string;
  on_missed?: 'latest' | 'all' | 'skip';
  cwd?: string;
  secrets?: string[];
  timeout?: number;       // max total seconds (default DEFAULT_TIMEOUT)
  idle_timeout?: number;  // max seconds of silence before kill (default DEFAULT_IDLE_TIMEOUT)
  trigger_description?: string;  // LLM-readable description of when to fire this skill from a brief
  description?: string;         // Human-readable one-liner shown in /skills and pa surfaces
  inject_triggers?: boolean;     // if true, inject all other skills' trigger_descriptions into this skill's prompt
  worker?: string;               // preferred worker for this skill (e.g. "claude", "agy", "zclaude")
  worker_pin?: 'hard' | 'hint';  // unified-routing-brain WP-A7: 'hard' = worker: decides outright (no routing ask, never re-routed — capability pins); 'hint'/absent = with a model_router block, worker: is only the incumbent hint the router keeps while it fits. loadSkill stores only these two values.
  no_fallback?: boolean;         // when true, don't failover to other workers on failure
  cmd?: string;                  // direct shell command to execute (bypasses LLM if set)
  topic?: string;                // optional custom topic name for partitioning (replaces queue/priority)
  operator_output?: boolean;     // if true, pa run delivers the run's output as a pwa app card to the operator's default pwa conversation (deliverOperatorOutput's pwa leg — the task_complete.py --create card door). WP-04: replaced the retired `telegram_output` destination-object declaration; a skill still declaring telegram_output parses NO delivery declaration (one parse-time warn, delivers nothing, no fallback).
  operator_output_receipts?: 'never';  // 'never' = the skill's SUCCESS output is NEVER delivered as a card (run.ts's delivery arm skips the deliverOperatorOutput call with a debug log); failure paging, the run record and console output are unchanged, so calling sessions still read the sha/verdict (card-noise Fix A, 2026-11-17). loadSkill stores only 'never' — any other value warns and is ignored.
  critical?: boolean;            // informational risk flag: the self-improver records 'critical-skill' in an applied change's risk_flags when the change targets this skill; it never blocks autonomous approval (full-autonomy regime since 2026-07-11)
  worker_args?: string[];        // extra CLI args appended to the worker command for THIS skill only (e.g. agy --include-directories to widen its file-tool workspace beyond the shim-forced repo cwd). Merged ahead of run-time extraArgs.
  exclusive_resource?: string;   // when set, pa run serializes this skill against every OTHER skill declaring the same resource name via a blackboard lock (e.g. "git-workflow" for commit/push/push-public/investigate-flagged, which all mutate the same working tree). Do NOT set this on a skill that itself invokes `pa run` on another skill declaring the same resource — the child would deadlock waiting for the parent's own lock.
  worktree_cwd?: boolean;        // when true, pa run lets a caller inside a LINKED WORKTREE of the declared cwd's repo redirect the worker into the caller's own toplevel (resolveWorkerTreeRoot; AI-320). Off by default: skills that push refs or inspect main-branch state (push/push-public) must stay pinned to the declared checkout until their branch semantics are reviewed.
  cost_tier?: 'off_peak' | 'anytime';  // default 'anytime'; off_peak skills run only during z.ai off-peak window (19:30-11:30 local). Periodic off_peak skills are deferred during peak hours with once-daily logging.
  run_when?: 'idle' | 'always';  // 'idle' = catchup defers an overdue run while the operator is active and runs it anyway once idle_deadline_hours have passed since it fell due (docs/idle-gate.md); absent/'always' = unchanged. loadSkill stores only 'idle'.
  idle_deadline_hours?: number;  // (0, 24]; default idle.deadline_hours (6). Only read when run_when is 'idle'.
  holds?: string[];              // what the skill writes; named in the bus message a gated run sends to live agent sessions. Default: [cwd].
  requires?: string[];           // integration requirements ('integration:<name>'); pa run refuses the skill unless each is installed and healthy (phase-5 integrations layer)
  inbox_delivery?: boolean;      // when true, this skill's real answer lands via task_complete.py --create; the other delivery declaration (operator_output) is a best-effort courtesy copy of the same text — a delivery failure is logged (still 'warn', still appended to result.error) but does NOT set result.success = false, so catchup's overdue scan does not re-fire the skill on a delivery-only hiccup (unified-routing-brain WP-0G, G4). A skill sets exactly ONE of the two declarations.
  strict_output?: boolean;       // AI-323 (WP13): when true, an exit-0 run is successful ONLY if the worker's output carries a verdict marker (run.ts STRICT_OUTPUT_VERDICT_MARKERS); narration-only output downgrades to the honest "no actionable output" failure. Default OFF — absent/false keeps today's behavior byte-identically.
}

export interface Skill {
  name: string;
  path: string;
  frontmatter: SkillFrontmatter;
  prompt: string;
}

export interface DraftMeta {
  proposed_at: string;
  reason: string;
  source_turns: string[];
  // 'rejected_stale' (2026-07-11): pending >14 days, reaped by the staleness sweep.
  // 'rejected_auto' (2026-07-11): cmd-based fix target — prompt fixes are no-ops for it,
  // auto-rejected immediately rather than left pending.
  status: 'pending' | 'approved' | 'rejected' | 'rejected_post_rollback' | 'rejected_stale' | 'rejected_auto';
  fingerprint: string;
  source_type: 'conversation' | 'failure' | 'feedback';
  reviewed_at?: string;
  target_skill?: string;          // for fix/reinforce drafts: which existing skill this targets
  approved_autonomously?: boolean; // true if self-improver approved/applied this without human review
  applied_in_place?: boolean;      // true if this was applied via applyFix() (overwrote target_skill's skill.md) rather than approveDraft() (deployed as its own new skill)
  risk_flags?: string[];          // 'critical-skill' | 'declares-secrets' — recorded at gate time (2026-07-11), no longer blocks
}

export interface DraftProposal {
  name: string;
  reason: string;
  source_message_ids: string[];
  frontmatter: Partial<SkillFrontmatter>;
  prompt: string;
  target_skill?: string; // set by failure-analyzer.ts/feedback-analyzer.ts for fix/reinforce proposals — the existing skill this proposal targets. Proposal-authoring metadata, NOT part of SkillFrontmatter (never written into a deployed skill.md).
  code_target?: string;  // set by failure-analyzer.ts (2026-07-11) when its evidence names a specific source file likely causing the failure — a relative repo path (e.g. "projects/daily-mail-brief/scripts/run_brief.py"), validated in analyzer.ts's parseProposalResponse. A hint for code-fixer.ts's attemptCodeFix(), not authoritative on its own — the coding worker still explores the project itself.
  // 2026-08-23 (alert-census wave, plans/2026-08-23-alerts-wave-SPEC.md): what `target_skill`
  // names. Default/undefined = 'skill' (a ~/.pa/skills entry). 'maintenance-job' = a declared
  // maintenance job (pa/src/lib/maintenance/registry.ts) whose name is in `target_skill` and
  // whose source file is in `code_target` — routed straight to code-fixer.ts (no skill.md exists
  // to prompt-fix), verified by the pa build+suite, rolled back on the job's ledger failures.
  // 2026-09-28 (systemic-failure spec): 'subsystem' = a self-improver systemic-detector
  // finding routed straight to code-fixer.ts via the report-only-path/cooldown gates
  // (pa/src/lib/report-only-paths.ts); `target_skill` names a SubsystemOwner and
  // `family` names the census family key the fix was proposed for.
  target_kind?: 'skill' | 'maintenance-job' | 'subsystem';
  family?: string;  // set for target_kind:'subsystem' proposals — the census family key
}

export interface RunMeta {
  worker: string;
  status: 'success' | 'error' | 'rate_limited';
  exitCode: number | null;
  duration: number;
  timestamp: string;
  error?: string;
  extraArgs?: string[];
}

export interface CommandResult {
  success: boolean;
  output: string;
  error?: string;
  exitCode: number | null;
  sessionId?: string; // CLI session ID (Claude: from NDJSON stream; agy: undefined, discovered from disk)
  evaluatorSummary?: string; // user-facing summary from LLM evaluator (set on both kill and done verdicts)
  alreadyAlertedPaSupport?: boolean; // true when runWithFailover already emitted exhaustion/wall alert
  rateLimitTelemetry?: {
    usedPercent: number;
    windowMinutes: number;
    resetsAt: number; // unix seconds
  };
  /** Path to the tee file capturing this dispatch's stdout (for crash
   * recovery). Undefined when no tee was set up. */
  teePath?: string;
  /** Per-execution uuid minted by executeWorker. Joins this run to its line in
   * ~/.pa/turn-traces.jsonl and to the archive row the bot writes for the turn
   * (2026-08-24, plans/2026-08-24-recall-traces-wave-SPEC.md). Present on every
   * executeWorker return, including failures. */
  runId?: string;
  /** Raw-send guard (2026-09-04, plans/2026-09-04-raw-send-guard-SPEC.md): tool
   * commands from this run that hit the Telegram Bot API directly
   * (api.telegram.org / telegramFetch). Present only when the detector matched
   * — the bot turns this into one best-effort pa-support alert and never
   * blocks the reply on it. */
  rawTelegramSends?: string[];
  /** Auth-shaped lines in this run's output (auth broker Phase A, 2026-09-10).
   *  Present only when the detector matched — the bot turns this into ONE
   *  best-effort nudge and never blocks the reply on it. */
  authPrompts?: string[];
  /** Per-model governor tag this dispatch CLAIMED (cli-fleet WP-C; set by
   *  executeWorker only when a model-cap claim was taken). A recorded rate
   *  limit for this result must penalize THIS tag — recordRateLimit's 5th
   *  argument — or the cap the dispatch was admitted under never shrinks
   *  (deep-recheck 2026-10-30). */
  modelCapTag?: string;
  /** When runWithFailover parks a dispatch behind a live tracked run (WP-1-park), this flag
   *  is set on the result to signal the lane executor that the dispatch was parked. */
  parkedBehindTrackedRun?: boolean;
  /** Model-cap busy hold expiry (2026-11-04 fleet-recovery WP-D): runWithFailover held
   *  behind a busy per-model slot (its `PA_MODEL_CAP_HOLD_*` budget) and the slot never
   *  freed. The refusal is resource unavailability, never a worker fault — the lane
   *  executor parks the task on the revival ladder instead of closing it failed. Not set
   *  when the hold succeeded, on the noFallback immediate-refusal path, or for an
   *  unstamped refusal (an ordinary worker fault). */
  modelCapHoldExpired?: boolean;
  /** Concurrent-dispatch (DDS-C) hold expiry (2026-11-11 dispatch-self-adoption
   *  wave WL-3): runWithFailover held behind a live dispatch on the same
   *  resource (its `PA_CONCURRENT_HOLD_*` budget) and another dispatch still
   *  held the resource when the budget ran out. Resource contention, never a
   *  worker fault — the lane executor parks the task on the revival ladder
   *  instead of closing it failed. Not set when the hold succeeded, on the
   *  noFallback immediate-refusal path, or for an unstamped refusal (an
   *  ordinary worker fault). */
  workerHoldExpired?: boolean;
}
