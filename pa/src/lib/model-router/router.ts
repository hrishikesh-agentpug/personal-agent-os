// Router orchestration (spec 0.1.7 + stickiness, intent decision 19). Fail-open
// on ANY error: the whole body is wrapped; one warn on entry to the fail path;
// returns the baseline-safe 'fail-open' outcome. The router runs whenever the
// config block exists (spec 0.7) and decides. Every
// early return ALSO writes its shadow line with the fail-open reason, so the
// would-have-been data accrues even on turns the router could not classify or
// resolve.

import { join } from 'node:path';
import type { CapabilityTier, EffortScore, ModelRouterConfig, ModelRouterPolicyRow } from '../../types.js';
import type { TypeSafeRequest, TypeSafeResult, AskOptions } from '../typesafe-client.js';
import { paHome } from '../../paths.js';
import { logger } from '../log.js';
import { readTurnContext, isIncumbentFresh } from './context-reader.js';
import type { ContextStore } from './context-reader.js';
import { classifyNeedsDetailed } from './needs-classifier.js';
import type { ClassifiedTurn, ClassifiedTurnPlacement, ClassifiedUnionPlacement, InflightRunView, NeedsProfile, PlacementCandidateView, SessionFacts, UnionPlacementInput } from './needs-classifier.js';
import type { RoutingDeclineCause } from '../routing-provenance.js';
import { resolveFromTable, TIER_ORDER } from './policy-table.js';
import { projectEffort } from './effort-projection.js';
import { resolveEffortMove, readEffortHistory } from './effort-ratchet.js';
import type { EffortMove } from './effort-ratchet.js';
import { appendShadowRecord } from './shadow.js';
import type { ShadowRecord } from './shadow.js';
import { getCachedAvailability, type FleetSnapshot } from './availability.js';
import { validateTable } from './metadata.js';
import { isPeakWindow, resolvePeakWindowUtc } from '../peak-window.js';
import { constraintSetsAt } from '../constraint-rules.js';
import { buildDispatchHops } from './dispatch-hops.js';
import type { DispatchHop } from './dispatch-hops.js';
import type { CostTierConfig } from '../../types.js';
import { resolveScoring, scoreCandidates, orderScoredChain, headroomDemotions, deterministicJudge } from './scoring.js';
import { shippedOnlyProfiles } from './profiles.js';
import { loadModelResolutionDeps, resolveHopModel } from './model-resolution.js';
import { isCliEnabled } from '../../model-prefs.js';
import { resolveManualSelect, applyManualSelect } from './manual-select.js';
import type { ManualSelectEnvelope } from './manual-select.js';

export interface RouteTurnInput {
  topicKey: string;
  store: ContextStore;
  threadId: string;
  conversationKey: string;
  text: string;
  textSource: 'ledger-request' | 'turn-text';
  topic?: { name?: string; description?: string };
  pinPresent: boolean;
  baselineWorker: string;
  config: ModelRouterConfig;
  costTier?: CostTierConfig;
  workerNames: string[];
  /** Placement candidate views (§3.1) — computed by the caller (bot main).
   *  When present, the ask gains the placement+target questions. */
  candidates?: PlacementCandidateView[];
  /** In-flight run views (§4.1) — when non-empty, the ask gains steer_wait. */
  currentInflight?: InflightRunView[];
  /** D4 (2026-12-09): the running turn's newest work-step progress lines,
   *  oldest first. Non-empty only on answer/redirect fresh asks. */
  progressLog?: readonly string[];
  /** Unified routing brain phase B: the union placement question (brain.ts).
   *  When present the R1 `candidates` question is not asked. */
  union?: UnionPlacementInput;
  now: Date;
  readContext?: typeof readTurnContext;
  /** Effort-ratchet history seam (2026-09-22 effort-stickiness SPEC) — same
   *  pattern as `readContext`: tests inject a stub, production defaults to the
   *  real shadow-log tail reader. */
  readEffortHistory?: typeof readEffortHistory;
  ask?: (req: TypeSafeRequest, opts: AskOptions) => Promise<TypeSafeResult>;
  /** Test/legacy seam; when absent the TTL-cached availability (§7) serves. */
  availability?: (worker: string) => Promise<boolean>;
  /** WP-A7 (S28): a caller-known incumbent — a skill's frontmatter
   *  `worker:`. When set it REPLACES the context-read incumbent, so
   *  stickiness keeps it only while it fits the classified need, is
   *  available and is not demoted: a hint, never the decider. */
  incumbentWorker?: string;
  /** Sticky-incumbent wave (2026-10-26): the serving time of
   *  `incumbentWorker` — replaced TOGETHER with it (an override with no `at`
   *  is an ageless hint: no TTL fires). The context-read path surfaces the
   *  winning stamp's row time here; the TTL is applied at this consumer
   *  (step 2), never inside the reader. */
  incumbentWorkerAt?: string;
  nowPeak?: (now: Date) => boolean;
  /** Unified routing brain phase C: prefixed to every shadow `reason` and to
   *  the returned `reason` — the ladder passes 'rung2:' so a backup-judge
   *  decision is countable apart from a TypeSafe one. Absent = unchanged. */
  reasonPrefix?: string;
  /** Scoring stage (SPEC §2.11): fleet snapshot source. Absent = the real
   *  `getFleetSnapshot` (quota+profile reads, TTL-cached). */
  fleet?: (workerNames: string[]) => Promise<FleetSnapshot>;
  /** Scoring stage (SPEC §2.11): shadow record sink. When present, every
   *  shadow write routes here instead of to the file — tests and the grid
   *  use it to avoid file IO. */
  shadowSink?: (rec: ShadowRecord) => void;
  /** routing-brain-owns-dispatch §0.1: the resume ask (WP-A schema). Present
   *  ⇒ the ask gains resume_mode + resume_health + the session_facts state
   *  block. The CALLER omits it when the ask is impossible (no capture /
   *  CLI-incompatible) — impossibility is never asked. */
  resumeAsk?: { facts: SessionFacts };
  /** §0.6: today's deterministic table's verdict on the SAME facts — the
   *  shadow comparison baseline. Absent = no baseline pair for this turn. */
  resumeBaseline?: 'resume' | 'fresh';
  /** Operator model-select pick (2026-11-13 wave, SPEC §1.8): the
   *  conversation's `manual_select` envelope, fed by the lane decision seam
   *  (dispatch-decision, WP-C) this wave; `routeWorkItem` callers stay UNFED —
   *  the field is routeTurn-level so the later Telegram wave wires its own
   *  feeder without pa changes (the BrainCarry and route-queue v8 contract are
   *  untouched; the pick never rides the carry). Absent or NOT resolvable ⇒
   *  byte-identical routing (the chain serves; the ledger word is
   *  `overridden`). */
  manualSelect?: ManualSelectEnvelope;
}

export interface RouteTurnResult {
  tier?: CapabilityTier;
  score?: EffortScore;
  confidence?: number;
  chosen?: { worker: string; model?: string; effort?: string; outcome?: string };
  /** Decision 20: probability-ordered, availability-filtered at resolve time
   *  (sticky keep reorders to incumbent-first, never drops the rest). */
  chain?: Array<{ worker: string; p?: number }>;
  /** Decisions 22/23. `focus` is filled only for split targets that map to
   *  an existing candidate; `directive` is the deterministic I-2 composition. */
  placement?: { choice: 'direct' | 'current' | 'other' | 'new' | 'split2' | 'split3'; targets: string[]; focus: Array<{ conversationId: string; directive: string }> };
  /** Decision 24. */
  steerWait?: { inflight: boolean; decision?: 'steer' | 'wait' };
  /** Phase B: the union placement answer (present iff `union` was passed and tier/score classified). */
  union?: ClassifiedUnionPlacement;
  /** Phase A (unified-routing-brain WP-A2, S17): one entry per DISTINCT chain
   *  worker, in chain order, carrying that candidate's per-hop model/effort.
   *  Present exactly when `chain` is. A PARALLEL array, not an extension of
   *  `chain` — the shadow record's chain field shape is pinned (D8). */
  hops?: DispatchHop[];
  /** routing-brain-owns-dispatch §0.6: the resume/fresh answer — present iff
   *  `resumeAsk` was passed AND the resume_mode answer was valid. When absent
   *  the consumer runs today's deterministic wake table. */
  resume?: { choice: 'resume' | 'fresh'; health?: number };
  outcome: 'routed' | 'fail-open';
  reason: string;
  /** Router-decline logging (2026-10-16): WHY a fail-open happened, when
   *  knowable (undefined = honestly unknown). Absent on 'routed'. */
  decline?: RoutingDeclineCause;
}

// Availability default (spec §7, decision 27): the TTL-cached reader — fleet
// member AND NOT manual_only auto-ineligible AND NOT cooling down, evaluated
// from ONE config parse + ONE cooldown snapshot per refresh window. Fault
// semantics unchanged (decision 2): a read fault records the worker
// unavailable, never guessed-available. runWithFailover's per-attempt checks
// stay uncached (correctness — the stale-probability guard).

function capStr(v: string | undefined, max: number): string {
  if (!v) return '';
  return v.length > max ? v.slice(0, max) : v;
}

// Table-vs-metadata validation warns ONCE per process (spec 0.1.8): the
// router runs per-turn, so the warn cannot ride the call path unguarded.
let tableWarned = false;

// emitShadow: every shadow write in routeTurn routes through this helper —
// the try body AND the catch path. When input.shadowSink is present the record
// goes to the sink (no file IO); otherwise appendShadowRecord writes to the
// resolved shadow path. Declared before the try so the catch can reach it, and
// it takes the path as a parameter because `shadowPath` is try-scoped.
export async function routeTurn(input: RouteTurnInput): Promise<RouteTurnResult> {
  const emitShadow = (path: string, rec: ShadowRecord): void => {
    if (input.shadowSink) { input.shadowSink(rec); return; }
    appendShadowRecord(path, rec);
  };

  try {
    // 0. Policy-table sanity warns, first routed turn only; never throws.
    if (!tableWarned) {
      tableWarned = true;
      try {
        for (const issue of validateTable(input.config.table ?? [])) console.warn(issue);
      } catch {
        // validation is advisory — never blocks a routing decision
      }
    }

    // Shadow path is resolved once and shared by every return below —
    // each early return writes its own line with the fail-open reason.
    const shadowPath = input.config.shadow_path ?? join(paHome(), 'model-router-shadow.jsonl');
    const writeShadow = (
      reason: string,
      needs?: NeedsProfile,
      stickBreakReason?: ShadowRecord['stickBreakReason'],
      extras?: Pick<ShadowRecord, 'chain' | 'placement' | 'steerWait' | 'resume' | 'effortScore' | 'effortMove' | 'progressLines'>,
    ): void => {
      try {
        emitShadow(shadowPath, {
          at: input.now.toISOString(),
          topicKey: input.topicKey,
          store: input.store,
          textSource: input.textSource,
          tier: needs?.tier,
          score: needs?.score,
          confidence: needs?.confidence,
          chosen: undefined,
          baseline: { worker: input.baselineWorker },
          pinPresent: input.pinPresent,
          disagreement: false,
          sticky: false, // fail-open records always resolve fresh — no keep
          stickBreakReason,
          ...extras,
          reason: `${input.reasonPrefix ?? ''}${reason}`,
        });
      } catch {
        // never throws — a shadow hiccup must never break the fail-open path
      }
    };

    // 1. No table -> fail-open.
    if (!input.config.table || input.config.table.length === 0) {
      writeShadow('no-table');
      return { outcome: 'fail-open', reason: `${input.reasonPrefix ?? ''}no-table`, decline: 'unavailable' };
    }

    // §9.2 shadow additions builder — ids/enums/counts only, never turn text
    // or candidate content. `placement` rides only on a classified placement
    // answer; `steerWait.inflight` records that an in-flight view was offered
    // even when the ask failed open (the would-have-been data accrues).
    const hadInflight = (input.currentInflight?.length ?? 0) > 0;
    const shadowExtras = (
      classified?: ClassifiedTurn,
      chain?: Array<{ worker: string; p?: number }>,
    ): Pick<ShadowRecord, 'chain' | 'placement' | 'steerWait' | 'resume' | 'progressLines'> => {
      const extras: Pick<ShadowRecord, 'chain' | 'placement' | 'steerWait' | 'resume' | 'progressLines'> = {};
      const p = classified?.placement;
      if (p) {
        extras.placement = {
          choice: p.choice,
          targets: p.targets,
          candidates: input.candidates?.length,
          ...(p.truncated ? { truncated: true } : {}),
        };
      }
      const u = classified?.union;
      if (!p && u) {
        extras.placement = {
          choice: u.choice,
          targets: u.targets,
          candidates: (input.union?.conversations.length ?? 0) + (input.union?.areas.length ?? 0),
          ...(u.truncated ? { truncated: true } : {}),
        };
      }
      if (hadInflight) {
        extras.steerWait = { inflight: true, ...(classified?.steerWait ? { decision: classified.steerWait } : {}) };
      }
      // §0.6: the resume answer rides with its facts block and the
      // deterministic-table baseline. Present ONLY when asked AND answered;
      // disagreement = a baseline exists and chose the other word.
      const r = classified?.resume;
      if (r && input.resumeAsk) {
        const f = input.resumeAsk.facts;
        extras.resume = {
          choice: r.choice,
          ...(r.health !== undefined ? { health: r.health } : {}),
          facts: {
            capture: f.capture_exists,
            ...(f.cli_compatible !== undefined ? { cli: f.cli_compatible } : {}),
            inflight: f.in_flight,
            mismatch: f.completion_mismatch,
            retries: f.retry_count,
          },
          ...(input.resumeBaseline !== undefined ? { baseline: input.resumeBaseline } : {}),
          disagreement: input.resumeBaseline !== undefined && input.resumeBaseline !== r.choice,
        };
      }
      if (chain) extras.chain = chain;
      if (input.progressLog !== undefined && input.progressLog.length > 0) extras.progressLines = input.progressLog.length;
      return extras;
    };

    // 2. Context digest (fail-open to empty; NEVER blocks). The same context
    // read also yields the SERVING incumbent (sticky-incumbent wave
    // 2026-10-26): who served the thread's last turn — assistant-role archive
    // row / thread-store session / vi worker_cli — never who asked or routed
    // it, plus `incumbentWorkerAt`, the winning stamp's row time. The TTL is
    // applied HERE (the consumer): a stamp older than LANE_SESSION_TTL_MS
    // (24 h — the resume wake arm's window, so sticky can never pin a session
    // the wake would refuse) releases the incumbent with an info log and no
    // stickBreakReason word (a TTL drop is a silent release; resolve runs
    // fresh below). Absent and unparseable stamps are never TTL'd. The
    // caller-known override replaces BOTH fields together.
    let digest = '';
    let incumbentWorker: string | undefined;
    let incumbentAt: string | undefined;
    try {
      const reader = input.readContext ?? readTurnContext;
      const key = input.store === 'telegram' ? input.threadId : input.conversationKey;
      const ctx = reader(input.store, key, { context_max_chars: input.config.context_max_chars ?? 2000 });
      if (ctx && ctx.priorTurns.length) {
        digest = ctx.priorTurns.map((t) => capStr(t.text, 400)).join('\n');
      }
      incumbentWorker = ctx?.incumbentWorker;
      incumbentAt = ctx?.incumbentWorkerAt;
    } catch {
      digest = '';
      incumbentWorker = undefined;
      incumbentAt = undefined;
    }
    if (input.incumbentWorker !== undefined) {
      incumbentWorker = input.incumbentWorker;
      incumbentAt = input.incumbentWorkerAt;
    }
    if (incumbentWorker !== undefined && !isIncumbentFresh(incumbentAt, input.now.getTime())) {
      logger.info('model-router/router', `sticky incumbent ${incumbentWorker} stamp expired; sticky released`, {
        topicKey: input.topicKey,
        store: input.store,
      });
      incumbentWorker = undefined;
      incumbentAt = undefined;
    }

    // 3. Classify — ONE ask (decision 26): tier+score plus the new
    // placement/target/steer_wait/chain questions in the SAME request when
    // their inputs are present. chainWorkers = the distinct table workers in
    // config order.
    const chainWorkers = Array.from(new Set(input.config.table.map((r) => r.worker)));
    const { needs, decline } = await classifyNeedsDetailed({
      text: input.text,
      contextDigest: digest,
      topic: input.topic ?? {},
      caps: {
        state_max_chars: input.config.state_max_chars ?? 4000,
        topic_max_chars: input.config.topic_max_chars ?? 300,
      },
      candidates: input.candidates,
      currentInflight: input.currentInflight,
      ...(input.progressLog !== undefined && input.progressLog.length > 0 ? { progressLog: input.progressLog } : {}),
      union: input.union,
      chainWorkers,
      ...(input.resumeAsk !== undefined ? { resumeAsk: input.resumeAsk } : {}),
      placement: {
        goal_chars: input.config.placement?.goal_chars,
        section_chars: input.config.placement?.section_chars,
        area_section_chars: input.config.placement?.area_section_chars,
      },
      ask: input.ask,
    });
    if (!needs) {
      writeShadow('classify-failed', undefined, undefined, shadowExtras(undefined));
      return { outcome: 'fail-open', reason: `${input.reasonPrefix ?? ''}classify-failed`, ...(decline !== undefined ? { decline } : {}) };
    }

    // 3b. Constraint rules (WP-A2): ONE resolution, BEFORE availability, so a
    // BANNED worker is never even probed — it cannot be chosen, cannot enter
    // the chain, and therefore cannot reach a realizer as a hop. An explicit
    // `cost_tier.rules` REPLACES the legacy z.ai-peak demotion (even as `[]`,
    // which turns every rule off); with no explicit rules this branch is
    // byte-identical to the pre-rules behavior — the router has always demoted
    // its zai workers in the peak window.
    const explicitRules = input.costTier?.rules !== undefined;
    const legacyPeak = input.nowPeak
      ? input.nowPeak(input.now)
      : isPeakWindow(input.now, resolvePeakWindowUtc(input.costTier?.peak_window_utc));
    const cs = explicitRules
      ? constraintSetsAt(input.costTier!.rules!, input.now)
      : { demoted: new Set<string>(legacyPeak ? (input.config.zai_workers ?? ['zclaude']) : []), banned: new Set<string>() };

    // 4. Availability for each DISTINCT worker in table rows — the TTL cache
    // serves unless the caller injected the test/legacy seam (§7). Banned
    // workers AND catalog-all-disabled workers are skipped BEFORE any probe —
    // the seam (SPEC 2026-10-29 WP1) makes a prefs-disabled worker ineligible
    // for new routing just like a ban.
    const deps = loadModelResolutionDeps();
    // Operator model-select seam (SPEC §1.8): resolve the pick ONCE, right
    // after deps load. undefined = absent or NOT resolvable — every later
    // read (the stickiness displacement, the result application) keys on it,
    // and a not-resolvable pick is byte-identical to a no-pick turn.
    const sel = resolveManualSelect(input.manualSelect, deps, {
      workerNames: input.workerNames,
      effortProjection: input.config.effort_projection,
    });
    const distinct = Array.from(new Set(input.config.table.map((r) => r.worker)));
    const av = new Set<string>();
    let cliDisabledSkipped = false;
    let allDisabledSkipped = false;
    for (const w of distinct) {
      if (cs.banned.has(w)) continue;
      // CLI-level Model Settings toggle (WP-B, 2026-11-04 incident): a worker
      // whose CLI is switched off in model-prefs.json is skipped BEFORE the
      // availability probe, exactly like a banned worker — it cannot be
      // chosen, cannot enter the chain, and cannot reach a realizer as a hop.
      // SEPARATE from (and earlier than) the MODEL-level allDisabled gate
      // below; deps already carries prefs, so no second config read.
      if (!isCliEnabled(w, deps.prefs)) {
        cliDisabledSkipped = true;
        continue;
      }
      if (resolveHopModel(w, needs, deps).allDisabled) {
        allDisabledSkipped = true;
        continue;
      }
      if (input.availability) {
        if (await input.availability(w)) av.add(w);
      } else if (await getCachedAvailability(w, input.workerNames)) {
        av.add(w);
      }
    }

    // 4b. Scoring stage (SPEC §2.11, WP-RP9): after availability, before
    // stickiness. Scoring always runs: low-headroom workers join the demoted
    // set and the scored order drives the chain.
    const scoring = resolveScoring(input.config.scoring);
    let fleet: FleetSnapshot | undefined;
    try {
      fleet = await (input.fleet ?? (async () => {
        const { getFleetSnapshot } = await import('./availability.js');
        return getFleetSnapshot(input.workerNames);
      }))(input.workerNames);
    } catch {
      fleet = undefined; // fault → shipped profiles + unknown headroom
    }
    const lowHeadroom = headroomDemotions([...av], fleet?.headroom, scoring);
    const demotedAll = new Set([...cs.demoted, ...lowHeadroom]);

    // 5. Conversation stickiness (intent decision 19, `sticky` knob default
    // ON): while a thread's incumbent worker exists and stays inside its
    // capability envelope, KEEP it — a resumed worker session keeps its
    // prompt-cache prefix. Escapes are capability-UP only; there is no
    // downward path. Break order: unsatisfiable → unavailable → peak-zai-last.
    // `zai`/`peak` are now the resolved constraint sets, not hardcoded z.ai
    // constants: an explicit demote rule moves its workers to the tail
    // exactly the way the peak window used to, and an explicit `rules: []`
    // turns that grouping off.
    const zai = demotedAll;
    const peak = demotedAll.size > 0;
    const satisfies = (row: ModelRouterPolicyRow): boolean =>
      TIER_ORDER[row.max_tier] >= TIER_ORDER[needs.tier] && row.max_score >= needs.score;

    // Effort stickiness (2026-09-22 SPEC): the score is ratcheted per thread —
    // up on any higher need, down only after k consecutive prior lows, held
    // otherwise — because every effort change re-renders the worker's effort
    // config and busts the prompt cache. Computed BEFORE the nothing-available
    // early return so that fail-open record carries the ratcheted effortScore:
    // otherwise its bare `score` would read back as "applied" (the `?? score`
    // fallback) and silently re-anchor the held level with zero hysteresis.
    // The ratchet touches ONLY projection: satisfies()/resolveFromTable keep
    // the raw needs.score, so a held-high score can never shrink the
    // incumbent's capability envelope or break worker stickiness.
    const ratchetCfg = input.config.effort_ratchet;
    const kRaw = ratchetCfg?.down_after_consecutive_lows;
    const k = Math.min(10, Math.max(1, Number.isFinite(kRaw) ? Math.trunc(kRaw as number) : 2));
    const history = (input.readEffortHistory ?? readEffortHistory)(
      shadowPath, input.topicKey, input.store, k);
    const ratchet = resolveEffortMove(needs.score, history, k);
    const effectiveScore = ratchet.effective;
    const move: EffortMove = ratchet.move;

    let sticky = false;
    let stickBreakReason: ShadowRecord['stickBreakReason'];
    let chosenRow: ModelRouterPolicyRow | undefined;
    const stickyOn = input.config.sticky !== false;
    if (stickyOn && incumbentWorker !== undefined) {
      // Break order is unsatisfiable -> unavailable -> peak-zai-last, exactly as
      // before the scoring stage. What the stage changes is only WHICH set those
      // two demotion reads consult: `zai`/`peak` now carry the low-headroom
      // demotions, so a worker demoted for running out of allowance
      // is escaped the same way a peak-window z.ai worker is.
      const incumbentRows = input.config.table.filter((row) => row.worker === incumbentWorker && satisfies(row));
      if (incumbentRows.length === 0) {
        stickBreakReason = 'unsatisfiable';
      } else if (!av.has(incumbentWorker)) {
        stickBreakReason = 'unavailable';
      } else if (
        peak &&
        zai.has(incumbentWorker) &&
        input.config.table.some((row) => row.worker !== incumbentWorker && !zai.has(row.worker) && satisfies(row))
      ) {
        // Peak-window z.ai-last (decision 10) outranks continuity. The escape
        // records even when the alternative cannot serve — normal resolve
        // then picks the incumbent again anyway; the break reason marks that
        // the keep was rejected by peak policy, not by the envelope.
        stickBreakReason = 'peak-zai-last';
      } else {
        // STICK: earliest satisfying incumbent row re-picks the model inside
        // that worker; effort still re-projects per turn below.
        sticky = true;
        chosenRow = incumbentRows[0];
      }
    }

    // Operator model-select displacement (SPEC §1.8 + §2 Correction 8): a
    // resolvable pick displaces a live incumbent AT the stickiness step.
    // Correction 8: the break word stamps ONLY on a displaced stick —
    // `sel.cli === incumbentWorker` keeps sticky true (the operator picked the
    // incumbent; the hop tunables are overridden at the result below). No
    // incumbent / a not-kept stick ⇒ no break word (nothing broke).
    if (sel !== undefined && sticky && incumbentWorker !== sel.cli) {
      sticky = false;
      stickBreakReason = 'manual-select';
    }

    // 6. Table resolve on escape (or when sticky is off / no incumbent).
    // Decision 20: the chain is ordered by the ask's probabilities (satisfies
    // need → probability → rank tiebreak → z.ai-last at peak, grouped by
    // orderCandidateChain) and resolve scans THAT order for the first
    // AVAILABLE row — the chain is never pre-filtered to one.
    // The scored order replaces the probability order.
    // The selection judgment seam (RC3): ONE call turns the candidate set
    // into the ordered chain — deterministicJudge today, a Jev judgment
    // later, without touching this caller. Same inputs, same order.
    const orderedRows: ModelRouterPolicyRow[] = deterministicJudge({
      needs,
      table: input.config.table,
      chainP: needs.chainP ?? {},
      profiles: fleet?.profiles ?? shippedOnlyProfiles(),
      headroom: fleet?.headroom ?? new Map(),
      scoring,
      demoted: demotedAll,
    }).ordered;
    let chain: Array<{ worker: string; p?: number }> = orderedRows
      .filter((row) => av.has(row.worker))
      .map((row) => {
        const p = needs.chainP?.[row.worker];
        return p !== undefined ? { worker: row.worker, p } : { worker: row.worker };
      });
    if (sticky && incumbentWorker !== undefined) {
      // A sticky keep REORDERS the chain to put the incumbent first, never
      // drops the rest (§2.1). A floor-dropped incumbent re-inserts at the
      // head: the keep already proved it available (`av.has`) and inside its
      // envelope (`incumbentRows`), so the floor must not silently override
      // it — otherwise chain/hops diverge from `chosen`.
      const first = chain.filter((e) => e.worker === incumbentWorker);
      const rest = chain.filter((e) => e.worker !== incumbentWorker);
      if (first.length > 0) {
        chain = [...first, ...rest];
      } else {
        const p = needs.chainP?.[incumbentWorker];
        chain = [
          p !== undefined ? { worker: incumbentWorker, p } : { worker: incumbentWorker },
          ...rest,
        ];
      }
    }
    // Per-hop tunables (WP-A2, S17/D8): built from the FINAL chain order, so
    // `hops[0]` is exactly the `chosen` worker/model/effort computed below and
    // a realizer's candidateOrder[N] and hops[N] name the same worker. The
    // shadow record below is NOT changed — its `chain` field keeps its pinned
    // shape.
    const hops = buildDispatchHops(
      chain.map((c) => c.worker),
      input.config.table,
      needs,
      effectiveScore,
      input.config.effort_projection,
      deps,
    );
    if (!sticky) {
      chosenRow = resolveFromTable(needs, input.config.table, av, [...demotedAll], peak, orderedRows);
       if (!chosenRow) {
         // The ratcheted effortScore rides this fail-open record too — see the
         // ratchet block above: the reader's `?? score` fallback would
         // otherwise treat the raw need as "applied" and re-anchor the held
         // level bypassing hysteresis.
         const disabledMarkers = [
           ...(cliDisabledSkipped ? ['cli-disabled'] : []),
           ...(allDisabledSkipped ? ['models-disabled'] : []),
         ];
         const disabledSuffix = disabledMarkers.length > 0 ? `+${disabledMarkers.join('+')}` : '';
         writeShadow('nothing-available' + disabledSuffix, needs, stickBreakReason, {
           effortScore: effectiveScore,
           effortMove: move,
           ...shadowExtras(needs, chain),
         });
         return { outcome: 'fail-open', reason: `${input.reasonPrefix ?? ''}nothing-available${disabledSuffix}`, decline: 'unavailable' };
       }
    }

    // 7. Effort projection (the ratchet ran above; here the held score is
    // the ONLY input that changes — worker/model/envelope all resolved on
    // the raw needs.score).
    const proj = projectEffort(effectiveScore, chosenRow!.worker, input.config.effort_projection);
    const chosen = {
      worker: chosenRow!.worker,
      model: resolveHopModel(chosenRow!.worker, needs, deps, effectiveScore).model ??
        (deps?.catalog?.workers[chosenRow!.worker] ? undefined : chosenRow!.model),
      effort: proj.applied && proj.tunable === 'effort' ? proj.value : undefined,
      outcome: proj.applied ? 'applied' : proj.outcome,
    };
    const baseReason = sticky ? 'sticky-keep' : 'table-rank';
    // Placement degrade markers (§1.1 + adjudication 2026-09-19), mutually
    // exclusive by construction: '+invalid-target' = a target answer failed
    // VALIDATION; '+absent-placement' = the placement CHOICE was
    // absent/garbage — a COMPLETENESS failure decision 17(c) exists to make
    // countable in the flip review. The shadow reason keeps the resolve
    // outcome AND the degrade class.
    const degrade =
      needs.placement?.absentChoice || needs.union?.absentChoice ? '+absent-placement'
      : needs.placement?.invalidTarget || needs.union?.invalidTarget ? '+invalid-target'
      : '';
    const reason = `${input.reasonPrefix ?? ''}${baseReason}${degrade}`;

    // Placement result (decisions 22/23). `focus` is filled only for split
    // targets that map to an existing candidate; the directive is the
    // deterministic I-2 composition (title — the model never authors goals).
    const placement = needs.placement
      ? {
          choice: needs.placement.choice,
          targets: needs.placement.targets,
          focus:
            needs.placement.choice === 'split2' || needs.placement.choice === 'split3'
              ? needs.placement.targets
                  .map((t) => input.candidates?.find((c) => c.id === t))
                  .filter((c): c is PlacementCandidateView => !!c)
                  .map((c) => ({
                    conversationId: c.id,
                    directive: `Focus on the part belonging to "${c.goal}". The whole message is delivered for context.`,
                  }))
              : [],
        }
      : undefined;
    const steerWait = hadInflight
      ? { inflight: true, ...(needs.steerWait ? { decision: needs.steerWait } : {}) }
      : undefined;

    // 8. Decision log record (block present -> always).
    const scoringExtras: Pick<ShadowRecord, 'scoring' | 'scores' | 'headroom' | 'headroomDemoted'> = {};
    scoringExtras.scoring = 'live';
    // scores: always computed from the fleet (or shipped profiles when fleet unavailable)
    const scoreProfiles = fleet?.profiles ?? shippedOnlyProfiles();
    const scoreHeadroom = fleet?.headroom ?? new Map();
    const entries = scoreCandidates({
      needs,
      table: input.config.table,
      chainP: needs.chainP ?? {},
      profiles: scoreProfiles,
      headroom: scoreHeadroom,
      scoring,
    });
    const seen = new Set<string>();
    scoringExtras.scores = entries
      .filter((e) => { const s = seen.has(e.row.worker); seen.add(e.row.worker); return !s; })
      .slice(0, 8)
      .map((e) => ({ worker: e.row.worker, s: Math.round(e.s * 1000) / 1000 }));
    // headroom: one key per distinct TABLE worker (SPEC §2.11), numeric
    // rounded to 2 dp, 'unknown' for a worker the fleet could not measure
    // (fleet threw, no quota file, unknown by definition).
    const hrEntries: Record<string, number | 'unknown'> = {};
    for (const w of distinct) {
      const raw = scoreHeadroom.get(w);
      hrEntries[w] = typeof raw === 'number' && Number.isFinite(raw) ? Math.round(raw * 100) / 100 : 'unknown';
    }
    scoringExtras.headroom = hrEntries;
    if (lowHeadroom.size > 0) scoringExtras.headroomDemoted = [...lowHeadroom];
    emitShadow(shadowPath, {
      at: input.now.toISOString(),
      topicKey: input.topicKey,
      store: input.store,
      textSource: input.textSource,
      tier: needs.tier,
      score: needs.score,
      confidence: needs.confidence,
      chosen,
      baseline: { worker: input.baselineWorker },
      pinPresent: input.pinPresent,
      disagreement: chosen.worker !== input.baselineWorker && !input.pinPresent,
      sticky,
      stickBreakReason,
      effortScore: effectiveScore,
      effortMove: move,
      ...shadowExtras(needs, chain),
      ...scoringExtras,
      reason,
    });

    // 8b. Operator model-select application (SPEC §1.8): the pick applies to
    // the RESULT only — the shadow record above and `chosen` stay the BRAIN's
    // order/choice (shadow remains the brain's counterfactual;
    // effortScore/effortMove are untouched). The return carries the applied
    // order/hops: each chain entry keeps its worker and optional p, a pick
    // added-if-absent carries no p, and the picked worker's hop carries the
    // resolved model/effort overrides. A not-resolvable pick returns the
    // brain's arrays unchanged (applyManualSelect honored:false).
    let resultChain = chain;
    let resultHops = hops;
    if (sel !== undefined) {
      const applied = applyManualSelect(
        chain.map((c) => c.worker),
        hops,
        input.manualSelect,
        deps,
        { workerNames: input.workerNames, effortProjection: input.config.effort_projection },
      );
      const byWorker = new Map(chain.map((c) => [c.worker, c]));
      resultChain = applied.order.map((w) => byWorker.get(w) ?? { worker: w });
      resultHops = applied.hops;
    }

    // 9. Return.
    return {
      tier: needs.tier,
      score: needs.score,
      confidence: needs.confidence,
      chosen,
      chain: resultChain,
      hops: resultHops,
      ...(placement ? { placement } : {}),
      ...(needs.union ? { union: needs.union } : {}),
      ...(steerWait ? { steerWait } : {}),
      ...(needs.resume ? { resume: needs.resume } : {}),
      outcome: 'routed',
      reason,
    };
  } catch (err) {
    try {
      const msg = err instanceof Error ? err.message : String(err);
      console.warn('model-router: routeTurn failed open: ' + msg);
    } catch {
      // never throws
    }
    // Even the catch path records its fail-open line (best-effort; the
    // inner writer swallows its own failures so this can never re-throw).
    // It routes through emitShadow too, so a supplied sink captures the error
    // line instead of the real shadow file.
    try {
      emitShadow(input.config.shadow_path ?? join(paHome(), 'model-router-shadow.jsonl'), {
        at: input.now.toISOString(),
        topicKey: input.topicKey,
        store: input.store,
        textSource: input.textSource,
        chosen: undefined,
        baseline: { worker: input.baselineWorker },
        pinPresent: input.pinPresent,
        disagreement: false,
        sticky: false,
        reason: `${input.reasonPrefix ?? ''}error`,
      });
    } catch {
      // never throws
    }
    return { outcome: 'fail-open', reason: `${input.reasonPrefix ?? ''}error`, decline: 'unavailable' };
  }
}
