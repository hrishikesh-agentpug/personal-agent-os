/**
 * Unified routing brain (phase B) — the ONE decision entry point both channels
 * call for a new work item (PLAN §1/§2). It generalizes routeTurn, never
 * duplicates it: one TypeSafe ask (tier, score, chain, and — when asked — the
 * union placement question and steer/wait), then a Decision the realizers
 * apply. No side effects: no ledger writes, no queue appends, no sends.
 *
 * Phase C: the brain climbs the fallback ladder (ladder.ts). Rung 1 is the
 * TypeSafe ask; rung 2 (intake only, when the backup judge is enabled) asks
 * one fleet worker the same questions; when neither answers the brain returns
 * undefined and the CALLER applies rung 3 — its deterministic floor placement
 * (the default place for a voice-inbox root) and, at dispatch, the floor chain.
 *
 * The BrainCarry is the decision that rides a route-queue line to the
 * destination (phase-B spec §2.2) so the destination never re-asks. Its
 * python twin validator is projects/voice-inbox/scripts/route_task.py
 * parse_decision_json — the two must accept exactly the same shape.
 */
import type { CapabilityTier, CostTierConfig, EffortScore, ModelRouterConfig } from '../../types.js';
import { routeTurn } from './router.js';
import type { RouteTurnInput, RouteTurnResult } from './router.js';
import type { ContextStore } from './context-reader.js';
import type { AreaCandidateView, ClassifiedUnionPlacement, InflightRunView, ResumeAsk } from './needs-classifier.js';
import type { DispatchHop } from './dispatch-hops.js';
import { conversationCandidateViews, resolveBrainPlacement } from './brain-placement.js';
import type { BrainPlacement, ConversationCandidate } from './brain-placement.js';
import type { RoutingDeclineCause } from '../routing-provenance.js';
import { routeTurnWithJudge } from './ladder.js';
import type { LadderDeps, LadderMode } from './ladder.js';

export const DEFAULT_CONFIDENCE_FLOOR = 0.9;
export const BRAIN_CARRY_VERSION = 1;
export const BRAIN_CARRY_MAX_CHARS = 2000;
const CARRY_TIERS: readonly string[] = ['quick_lookup', 'standard', 'deep_reasoning', 'rich_toolchain'];
const CARRY_KEYS: readonly string[] = ['v', 'tier', 'score', 'chain', 'hops', 'confidence', 'effort_proj', 'rung'];
const WORKER_NAME_RE = /^[A-Za-z0-9._-]{1,64}$/;

export interface BrainCarry {
  v: 1;
  tier: CapabilityTier;
  score: EffortScore;
  chain: string[];
  hops: DispatchHop[];
  confidence?: 'high' | 'low';
  effort_proj?: 'applied' | 'nearest' | 'recategorize';
  /** Phase C: 2 = the backup judge (rung 2) decided; absent = rung 1. */
  rung?: 2;
}

export interface WorkItem {
  /** Realizer-minted id: the ledger task id (PWA) or `tg-<topicKey>-<updateId>` (Telegram). */
  id: string;
  kind: 'operator-turn' | 'filing';
  origin: { channel: 'telegram' | 'pwa'; key?: string; conversationId?: string };
  /** Classification text: the ledger request for a task, the turn text otherwise. */
  text: string;
  textSource: 'ledger-request' | 'turn-text';
  /** false = a pre-ask rule already placed the item; the union question is not asked (B-D5). */
  askPlacement: boolean;
  /** true = the item came from a conversation/topic; `current` is offered. */
  hasOrigin: boolean;
  candidates: { conversations: ConversationCandidate[]; areas: AreaCandidateView[] };
  inflight?: InflightRunView[];
  /** routing-brain-owns-dispatch §0.1: present ⇒ the ask gains
   *  resume_mode/resume_health with the mechanical facts block as state.
   *  The caller omits it when the capture is missing or CLI-incompatible —
   *  impossibility is never asked. */
  resumeAsk?: ResumeAsk;
  /** Today's deterministic table's verdict on the same facts — the shadow
   *  comparison baseline (disagreement = baseline !== choice). */
  resumeBaseline?: 'resume' | 'fresh';
  topic?: { name?: string; description?: string };
  store: ContextStore;
  topicKey: string;
  threadId: string;
  conversationKey: string;
  baselineWorker: string;
  now: Date;
  /** Phase C: 'full' (default) = intake, rung 2 may run; 'no-judge' = a
   *  shadow ask or a backstop — rungs 1 and 3 only. */
  ladderMode?: LadderMode;
}

export interface BrainConfig {
  model_router: ModelRouterConfig;
  cost_tier?: CostTierConfig;
  workers?: ReadonlyArray<{ name: string; manual_only?: boolean }>;
}

export interface BrainDeps {
  routeTurnFn?: typeof routeTurn;
  ask?: RouteTurnInput['ask'];
  availability?: RouteTurnInput['availability'];
  readContext?: RouteTurnInput['readContext'];
  readEffortHistory?: RouteTurnInput['readEffortHistory'];
  /** Phase C: ladder seams (judge ask, health, judge slot, race budget). */
  ladder?: LadderDeps;
}

export interface BrainDecision {
  rung: 1 | 2;
  needs: { tier: CapabilityTier; score: EffortScore };
  /** The union placement answer's confidence; absent when askPlacement was false. */
  confidence?: number;
  confidenceLabel?: 'high' | 'low';
  placement: BrainPlacement;
  union?: ClassifiedUnionPlacement;
  steer?: 'steer' | 'wait';
  /** routing-brain-owns-dispatch §0.1: the resume answer (present iff
   *  resumeAsk was asked and the resume_mode answer was valid). */
  resume?: { choice: 'resume' | 'fresh'; health?: number };
  chosen: { worker: string; model?: string; effort?: string; outcome?: string };
  carry: BrainCarry;
}

/** K3: the label for a placement confidence (undefined when nothing was asked). */
export function confidenceLabel(confidence: number | undefined, floor: number | undefined): 'high' | 'low' | undefined {
  if (confidence === undefined || !Number.isFinite(confidence)) return undefined;
  const f = floor !== undefined && Number.isFinite(floor) && floor > 0 && floor <= 1 ? floor : DEFAULT_CONFIDENCE_FLOOR;
  return confidence < f ? 'low' : 'high';
}

/** The ONE carry producer (both channels): a routed result → BrainCarry.
 *  A carry that would serialize over BRAIN_CARRY_MAX_CHARS is REFUSED here, not
 *  on arrival: §2.2's 2000-character bound is a property of the value, so the
 *  reader's check can never be the only one — an over-cap carry would otherwise
 *  be built, shipped, and silently dropped by every consumer (fail-open with no
 *  log). Both channels then keep today's path, which is the doctrine. */
export function carryFromRouteTurnResult(routed: RouteTurnResult, confidenceFloor: number | undefined, rung: 1 | 2 = 1): BrainCarry | undefined {
  if (routed.outcome !== 'routed' || routed.tier === undefined || routed.score === undefined) return undefined;
  if (!routed.chain || routed.chain.length === 0) return undefined;
  const chain = [...new Set(routed.chain.map((c) => c.worker))].filter((w) => WORKER_NAME_RE.test(w)).slice(0, 16);
  if (chain.length === 0) return undefined;
  const hops: DispatchHop[] = (routed.hops ?? [])
    .filter((h) => WORKER_NAME_RE.test(h.worker))
    .slice(0, 16)
    .map((h) => ({
      worker: h.worker,
      ...(h.model !== undefined && h.model.length >= 1 && h.model.length <= 128 ? { model: h.model } : {}),
      ...(h.effort !== undefined && h.effort.length >= 1 && h.effort.length <= 128 ? { effort: h.effort } : {}),
    }));
  const label = routed.union ? confidenceLabel(routed.union.confidence, confidenceFloor) : undefined;
  const proj = routed.chosen?.outcome;
  const carry: BrainCarry = {
    v: 1,
    tier: routed.tier,
    score: routed.score,
    chain,
    hops,
    ...(label !== undefined ? { confidence: label } : {}),
    ...(proj === 'applied' || proj === 'nearest' || proj === 'recategorize' ? { effort_proj: proj } : {}),
    ...(rung === 2 ? { rung: 2 as const } : {}),
  };
  return serializeBrainCarry(carry).length > BRAIN_CARRY_MAX_CHARS ? undefined : carry;
}

/** Canonical JSON (key order v, tier, score, chain, hops, confidence, effort_proj, rung). */
export function serializeBrainCarry(c: BrainCarry): string {
  const out: Record<string, unknown> = { v: 1, tier: c.tier, score: c.score, chain: [...c.chain], hops: c.hops.map((h) => ({ ...h })) };
  if (c.confidence !== undefined) out.confidence = c.confidence;
  if (c.effort_proj !== undefined) out.effort_proj = c.effort_proj;
  if (c.rung !== undefined) out.rung = c.rung;
  return JSON.stringify(out);
}

/** Strict validation of a carry read off a route line (python twin:
 *  route_task.py parse_decision_json). Any violation → undefined (the
 *  consumer then routes as today — fail-open). */
export function parseBrainCarry(raw: unknown): BrainCarry | undefined {
  try {
    if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) return undefined;
    if (JSON.stringify(raw).length > BRAIN_CARRY_MAX_CHARS) return undefined;
    const r = raw as Record<string, unknown>;
    for (const k of Object.keys(r)) if (!CARRY_KEYS.includes(k)) return undefined;
    if (r.v !== 1) return undefined;
    if (typeof r.tier !== 'string' || !CARRY_TIERS.includes(r.tier)) return undefined;
    if (typeof r.score !== 'number' || !Number.isInteger(r.score) || r.score < 1 || r.score > 5) return undefined;
    if (!Array.isArray(r.chain) || r.chain.length < 1 || r.chain.length > 16) return undefined;
    if (!r.chain.every((w) => typeof w === 'string' && WORKER_NAME_RE.test(w))) return undefined;
    if (new Set(r.chain).size !== r.chain.length) return undefined;
    if (!Array.isArray(r.hops) || r.hops.length > 16) return undefined;
    const hops: DispatchHop[] = [];
    for (const h of r.hops) {
      if (h === null || typeof h !== 'object' || Array.isArray(h)) return undefined;
      const hh = h as Record<string, unknown>;
      for (const k of Object.keys(hh)) if (k !== 'worker' && k !== 'model' && k !== 'effort') return undefined;
      if (typeof hh.worker !== 'string' || !WORKER_NAME_RE.test(hh.worker)) return undefined;
      for (const opt of ['model', 'effort'] as const) {
        const v = hh[opt];
        if (v !== undefined && (typeof v !== 'string' || v.length < 1 || v.length > 128)) return undefined;
      }
      hops.push({
        worker: hh.worker,
        ...(typeof hh.model === 'string' ? { model: hh.model } : {}),
        ...(typeof hh.effort === 'string' ? { effort: hh.effort } : {}),
      });
    }
    if (r.confidence !== undefined && r.confidence !== 'high' && r.confidence !== 'low') return undefined;
    if (r.effort_proj !== undefined && r.effort_proj !== 'applied' && r.effort_proj !== 'nearest' && r.effort_proj !== 'recategorize') return undefined;
    if (r.rung !== undefined && r.rung !== 2) return undefined;
    return {
      v: 1,
      tier: r.tier as CapabilityTier,
      score: r.score as EffortScore,
      chain: [...(r.chain as string[])],
      hops,
      ...(r.confidence !== undefined ? { confidence: r.confidence as 'high' | 'low' } : {}),
      ...(r.effort_proj !== undefined ? { effort_proj: r.effort_proj as 'applied' | 'nearest' | 'recategorize' } : {}),
      ...(r.rung === 2 ? { rung: 2 as const } : {}),
    };
  } catch {
    return undefined;
  }
}

/** A carry seen as a routed router result — consumers that already speak
 *  RouteTurnResult (phase A's decideLaneDispatch) reuse it without asking. */
export function routeTurnResultFromCarry(c: BrainCarry): RouteTurnResult {
  return {
    tier: c.tier,
    score: c.score,
    chosen: {
      worker: c.chain[0],
      ...(c.hops[0]?.model !== undefined ? { model: c.hops[0].model } : {}),
      ...(c.hops[0]?.effort !== undefined ? { effort: c.hops[0].effort } : {}),
      ...(c.effort_proj !== undefined ? { outcome: c.effort_proj } : {}),
    },
    chain: c.chain.map((worker) => ({ worker })),
    hops: c.hops.map((h) => ({ ...h })),
    outcome: 'routed',
    reason: 'brain-carry',
  };
}

/** The brain: one ask for one work item. undefined = fail-open (caller keeps today's path).
 *  The decline-aware variant is `routeWorkItemDetailed`. */
export async function routeWorkItem(item: WorkItem, config: BrainConfig, deps: BrainDeps = {}): Promise<BrainDecision | undefined> {
  return (await routeWorkItemDetailed(item, config, deps)).decision;
}

/** routeWorkItem plus WHY it failed open (router-decline logging, 2026-10-16):
 *  `decision` is undefined exactly when the brain produced no usable judgment,
 *  and `decline` names the cause when knowable. A decision that ANSWERED but
 *  placed nowhere carries no decline — the caller maps that arm
 *  ('below-confidence') itself. */
export async function routeWorkItemDetailed(
  item: WorkItem,
  config: BrainConfig,
  deps: BrainDeps = {},
): Promise<{ decision?: BrainDecision; decline?: RoutingDeclineCause }> {
  const mr = config.model_router;
  const goalChars = mr.placement?.goal_chars ?? 80;
  const input: RouteTurnInput = {
    topicKey: item.topicKey,
    store: item.store,
    threadId: item.threadId,
    conversationKey: item.conversationKey,
    text: item.text,
    textSource: item.textSource,
    ...(item.topic ? { topic: item.topic } : {}),
    pinPresent: false,
    baselineWorker: item.baselineWorker,
    config: mr,
    ...(config.cost_tier ? { costTier: config.cost_tier } : {}),
    workerNames: (config.workers ?? []).map((w) => w.name),
    ...(item.askPlacement
      ? {
          union: {
            conversations: conversationCandidateViews(item.candidates.conversations, goalChars),
            areas: item.candidates.areas,
            hasOrigin: item.hasOrigin,
          },
        }
      : {}),
    ...(item.inflight && item.inflight.length > 0 ? { currentInflight: item.inflight } : {}),
    // §0.1 (WP-A): threaded into the RouteTurnInput the brain builds. The
    // conditional spreads keep this compiling against the RouteTurnInput
    // interface as it stands; the fields become live when router.ts (WP-E)
    // adds resumeAsk/operatorSteerPick to RouteTurnInput and passes them to
    // classifyNeedsDetailed.
    ...(item.resumeAsk !== undefined ? { resumeAsk: item.resumeAsk } : {}),
    ...(item.resumeBaseline !== undefined ? { resumeBaseline: item.resumeBaseline } : {}),
    now: item.now,
    ...(deps.ask ? { ask: deps.ask } : {}),
    ...(deps.availability ? { availability: deps.availability } : {}),
    ...(deps.readContext ? { readContext: deps.readContext } : {}),
    ...(deps.readEffortHistory ? { readEffortHistory: deps.readEffortHistory } : {}),
  };
  // Phase C: rung 1 (TypeSafe) then — at intake, when the backup judge is
  // enabled — rung 2 (one fleet worker judging the same questions).
  // routeTurnWithJudge never throws; a result that is still not routed
  // returns undefined and the caller applies rung 3 (its floor placement).
  const judged = await routeTurnWithJudge(
    input,
    { model_router: mr, ...(config.cost_tier ? { cost_tier: config.cost_tier } : {}), workers: config.workers ?? [] },
    item.ladderMode ?? 'full',
    { ...(deps.routeTurnFn ? { routeTurnFn: deps.routeTurnFn } : {}), ...(deps.ladder ?? {}) },
  );
  const routed: RouteTurnResult = judged.result;
  const rung: 1 | 2 = judged.rung;
  const carry = carryFromRouteTurnResult(routed, mr.confidence_floor, rung);
  if (!carry || !routed.chosen || routed.tier === undefined || routed.score === undefined) {
    return routed.outcome !== 'routed' ? { decline: routed.decline ?? 'unavailable' } : {};
  }
  const placement: BrainPlacement = item.askPlacement
    ? resolveBrainPlacement(routed.union, {
        conversations: item.candidates.conversations,
        areaKeys: new Set(item.candidates.areas.map((a) => a.id)),
        hasOrigin: item.hasOrigin,
        ...(item.origin.key !== undefined ? { originKey: item.origin.key } : {}),
        ...(item.origin.conversationId !== undefined ? { originConversationId: item.origin.conversationId } : {}),
      })
    : { kind: 'none' };
  const label = routed.union ? confidenceLabel(routed.union.confidence, mr.confidence_floor) : undefined;
  return {
    decision: {
      rung,
      needs: { tier: routed.tier, score: routed.score },
      ...(routed.union ? { confidence: routed.union.confidence } : {}),
      ...(label !== undefined ? { confidenceLabel: label } : {}),
      placement,
      ...(routed.union ? { union: routed.union } : {}),
      ...(routed.steerWait?.decision ? { steer: routed.steerWait.decision } : {}),
      // §0.1 (WP-A integration fix, 2026-10-20): the router's resume answer
      // must reach the BrainDecision or the resume ask chain never yields an
      // answer to the consumer (--resume-answer never fires).
      ...(routed.resume ? { resume: routed.resume } : {}),
      chosen: routed.chosen,
      carry,
    },
  };
}
