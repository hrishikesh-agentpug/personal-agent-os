/**
 * Turn-level routing provenance (router-metadata wave, 2026-09-20, decision 31;
 * unified-routing-brain phase A WP-A2 moves it into pa core, S16): what a
 * serving turn knows about HOW it was routed. `buildRoutingProvenanceEnv` is the
 * vocabulary's ONE producer — the thirteen PA_ROUTING_* env keys after the
 * operator-select key (2026-11-13) the ledger's router_* columns read via
 * task_telemetry.py (WP-J, 2026-11-05, adds PA_ROUTING_TIER; the ledger has no
 * tier column — the key serves the worker-turn deferral seams). The
 * operator-select family is produced by its OWN single producers beside it —
 * `operatorSelectEnv` (PA_ROUTING_OPERATOR_SELECT) and, since the
 * 2026-12-06 prompt-model-steering wave, `modelSourceEnv`
 * (PA_ROUTING_MODEL_SOURCE); ONE producer per word, and the realizer never
 * spells either env key. Closed
 * vocabulary per key; an
 * optional fact is simply absent when it doesn't apply. NO turn text may ride
 * any field — ids only in `target` (a ledger conversation id), enum words
 * everywhere else (the mapping test guards this structurally).
 *
 * WHY it lives here (S16): the Telegram thread executor and the PWA lane
 * executor must stamp the SAME word for the same routing outcome. Two producers
 * on two realizers is how the ledger ends up with two vocabularies — the bug
 * this move closes. `'ladder'` is RETIRED as a producer word: it is read-only
 * legacy in whatever already landed, and `deriveRoutingDecision` maps the
 * no-brain case onto the honest `floor`.
 */

/**
 * The closed decision vocabulary (S16), in that exact order.
 * `'ladder'` is deliberately absent: it is legacy-read-only, never produced.
 */
export const ROUTING_DECISION_WORDS = [
  'router',
  'rung2',
  'floor',
  'rule',
  'command',
  'origin',
] as const;

export type RoutingDecisionWord = (typeof ROUTING_DECISION_WORDS)[number];

/**
 * The closed decline-cause vocabulary (2026-10-16, backlog P3): WHY the routing
 * brain produced no usable judgment and the deterministic floor placed the
 * item. Produced in needs-classifier (from the ask's error kind and the
 * tier/score gate) and carried on RouteTurnResult / routeWorkItemDetailed to
 * the placement site, which records it on the ledger row
 * (`tasks.router_decline`, schema v21) via route_task.py --router-decline.
 * This is a PLACEMENT-time fact, deliberately NOT part of the serving-turn
 * PA_ROUTING_* env bag — the serving dispatch runs after placement and cannot
 * know it.
 */
export const ROUTING_DECLINE_CAUSES = ['timeout', 'schema-reject', 'below-confidence', 'unavailable'] as const;

export type RoutingDeclineCause = (typeof ROUTING_DECLINE_CAUSES)[number];

/**
 * The closed resume-provenance vocabulary (routing-brain-owns-dispatch SPEC
 * §0.5/§0.6, 2026-10-19), in that exact order — how the resume/fresh decision
 * behind a serving turn was made. Producer: the ONE table below,
 * `deriveResumeWord`, called by every realizer at its own premise gate
 * (lane-executor's application-time gate for a PWA lane, the thread executor's
 * session gate for a topic turn). `router-*` = the intake brain answered;
 * `floor-*` = the deterministic table decided (no answer); `premise-failed` =
 * a continuation was intended and no session survived the premise gate.
 * Stamped via PA_ROUTING_RESUME (ledger v22 `router_resume`).
 */
export const ROUTING_RESUME_WORDS = [
  'router-resume',
  'router-fresh',
  'floor-resume',
  'floor-fresh',
  'premise-failed',
] as const;

export type RoutingResumeWord = (typeof ROUTING_RESUME_WORDS)[number];

/**
 * The closed operator-select honor vocabulary (operator model-select wave,
 * 2026-11-13, SPEC §1.3; `unavailable` added 2026-12-06 prompt-model-steering
 * §2.5), in that exact order — how a serving hop answered an operator's model
 * pick. `operator` = every constrained level (worker, model, effort) was
 * honored on THAT hop; `overridden` = any level missed (all-or-nothing — a
 * cli honored but a drifted model is `overridden`); `unavailable` = a
 * parseable pick existed on the governing task but did NOT resolve (ban,
 * bench, prefs-disabled, catalog-less model) — the honest why-not, so the
 * panel can say why the pick was not honored instead of stamping nothing.
 * Produced by `operatorSelectEnv` per hop; the lane executor spreads it
 * beside the other PA_ROUTING_* env so last-event-wins lands the SERVING
 * hop's word (PA_ROUTING_OPERATOR_SELECT, ledger column
 * `router_operator_select`).
 */
export const ROUTING_OPERATOR_SELECT_WORDS = ['operator', 'overridden', 'unavailable'] as const;

export type RoutingOperatorSelectWord = (typeof ROUTING_OPERATOR_SELECT_WORDS)[number];

/**
 * The closed model-source vocabulary (2026-12-06 prompt-model-steering §2.6),
 * in that exact order — WHY a bare pick's model serves. `prefs-row` = an
 * explicit non-false prefs row exists for the resolved id; `worker-default` =
 * the worker's own default filled the pick (or the worker is catalog-less and
 * the executor's config floor supplies the model). The word rides ONLY bare
 * picks — a pick that names a model is its own source, covered by
 * `router_operator_select`. Produced by `modelSourceEnv` (the ONE producer —
 * the realizer never spells the env key, PA_ROUTING_MODEL_SOURCE, ledger
 * column `tasks.router_model_source`).
 */
export const ROUTING_MODEL_SOURCE_WORDS = ['prefs-row', 'worker-default'] as const;

export type RoutingModelSourceWord = (typeof ROUTING_MODEL_SOURCE_WORDS)[number];

/** The per-hop env record for a bare pick's model-source word. source absent
 *  => {} (no key — a named pick has no model source to stamp). Pure. */
export function modelSourceEnv(source?: RoutingModelSourceWord): Record<string, string> {
  return source !== undefined ? { PA_ROUTING_MODEL_SOURCE: source } : {};
}

import type { CapabilityTier } from '../types.js';
import { SUFFIX_EFFORT_WORKERS, splitSuffixEffort } from './model-router/suffix-effort.js';
import type { ManualSelectEnvelope, ManualSelectResolved } from './model-router/manual-select.js';

/** What a serving turn knows about HOW it was routed. */
export interface TurnRoutingMeta {
  decision: RoutingDecisionWord;
  placement?: 'continued-here' | 'diverted' | 'new-conversation' | 'split';
  /** A ledger conversation id (vi-<12 hex>) — never a topic name, never text. */
  target?: string;
  steer?: 'steer' | 'wait';
  /** Who decided the steer/wait (decision 30). Together-or-absent with `steer`:
   *  the builder emits the steer keys ONLY when BOTH are set. */
  steerBy?: 'router' | 'operator';
  effortProj?: 'applied' | 'nearest' | 'recategorize';
  /** Unified routing brain phase B: the brain's placement-confidence label
   *  (PA_ROUTING_CONFIDENCE). Present only when a placement question was asked. */
  confidence?: 'high' | 'low';
  /** routing-brain-owns-dispatch §0.5: how the resume/fresh decision was made
   *  (PA_ROUTING_RESUME). Absent when the turn never rode a continuation
   *  context the producer knows about. */
  resume?: RoutingResumeWord;
  /** WP-J (2026-11-05): the intake ask's CLASSIFIED NEED TIER
   *  (PA_ROUTING_TIER) — what the work is, independent of which worker won
   *  dispatch. Stamped so the serving turn's deferral-arming seams
   *  (condition_resume.py arm, the lane watch_job validation) can bind the
   *  build-tier deferral policy. Absent when nothing classified the turn
   *  (no block, no ask) — the policy fails open on an unknown tier. */
  tier?: CapabilityTier;
  /** Operator model-select (2026-11-13, PA_ROUTING_OPERATOR_SELECT): how the
   *  SERVING hop answered the conversation's operator pick — every
   *  constrained level honored (`operator`) or any level missed
   *  (`overridden`, all-or-nothing). Absent when the conversation carries no
   *  pick (Auto) — present-or-absent like every optional fact here. The word
   *  is derived at serving time by `operatorSelectEnv`; the realizer never
   *  spells the env key. */
  operatorSelect?: RoutingOperatorSelectWord;
}

/**
 * The ONE resume-word table (2026-10-26, lane parity): how a dispatch's
 * resume/fresh decision maps onto the closed vocabulary above. `answer` is the
 * intake brain's answer when the resume question was actually asked; absent =
 * the deterministic table decided. `attached` = the dispatch's premise gate
 * attached an existing session to THIS dispatch — the premise, never "the run
 * succeeded" (a premise that holds and then fails still held). `intended` =
 * the dispatch was itself a continuation turn (a topic thread's resumed mode);
 * it only matters when no brain answer exists and the session did not survive,
 * where the honest word is `premise-failed`, not `floor-fresh` — the card must
 * not claim a deliberate fresh start when the earlier session was simply gone.
 *
 * WHY here: the same decision is made by two realizers on two surfaces — the
 * PWA lane's application-time gate and the topic lane's thread session gate —
 * and an operator reading the answer card must see the same word either way.
 * A second copy of this table is how the two surfaces drift apart.
 */
export function deriveResumeWord(f: { answer?: 'resume' | 'fresh'; attached: boolean; intended?: boolean }): RoutingResumeWord {
  if (f.answer === 'fresh') return 'router-fresh';
  if (f.answer === 'resume') return f.attached ? 'router-resume' : 'premise-failed';
  if (f.intended === true && !f.attached) return 'premise-failed';
  return f.attached ? 'floor-resume' : 'floor-fresh';
}

/** The turn-level env bag. Pure: optional facts omit their key; never an
 * empty string, never an out-of-vocabulary value. `PA_ROUTING_FAILOVERS` is
 * NOT produced by this function: every realizer gets it (with `PA_ROUTING_HOP_FROM`/`_HOP_REASON`) from its per-cascade `createFailoverHopTracker` below. */
export function buildRoutingProvenanceEnv(m: TurnRoutingMeta): Record<string, string> {
  const env: Record<string, string> = { PA_ROUTING_DECISION: m.decision };
  if (m.placement) env.PA_ROUTING_PLACEMENT = m.placement;
  if (m.target) env.PA_ROUTING_TARGET = m.target;
  // Together-or-absent (§1.1): a steer fact is stamped only when BOTH the
  // steer word and its decider are present.
  if (m.steer && m.steerBy) {
    env.PA_ROUTING_STEER = m.steer;
    env.PA_ROUTING_STEER_BY = m.steerBy;
  }
  if (m.effortProj) env.PA_ROUTING_EFFORT_PROJ = m.effortProj;
  if (m.confidence) env.PA_ROUTING_CONFIDENCE = m.confidence;
  // §0.5: the resume word rides alone — present ⇒ stamped, absent ⇒ no key.
  if (m.resume) env.PA_ROUTING_RESUME = m.resume;
  // WP-J: the classified need tier rides alone — same rule.
  if (m.tier) env.PA_ROUTING_TIER = m.tier;
  // Operator model-select (2026-11-13): the serving-hop honor word rides
  // alone, beside the tier — same present-or-absent rule.
  if (m.operatorSelect) env.PA_ROUTING_OPERATOR_SELECT = m.operatorSelect;
  return env;
}

/**
 * The serving-hop word + env record for the operator's model pick (SPEC §1.3;
 * the optional `picked` arg is the 2026-12-06 prompt-model-steering §2.5
 * honesty extension). The lane executor calls this PER HOP and spreads the
 * result after the other PA_ROUTING_* env — last-event-wins lands the SERVING
 * hop's word, so a failed hop-1 stamp cannot survive a serving hop-2. pick
 * absent => {} (no key — Auto is silent) UNLESS the caller hands the raw
 * governing envelope as `picked`: a parseable pick that did not RESOLVE
 * (ban, bench, prefs-disabled, catalog-less model) stamps 'unavailable' —
 * the honest why-not — instead of nothing. The word is 'operator' iff EVERY
 * CONSTRAINED level was honored on the hop: worker === resolved.cli;
 * resolved.model pinned — the OPERATOR named it (a DEFAULT-FILLED model,
 * modelSource set, is not a pin and is never compared) — => actual model ===
 * resolved.model; resolved.effort
 * pinned => on a SUFFIX_EFFORT_WORKERS worker,
 * splitSuffixEffort(actualModel).effort === resolved.effort, else
 * actualEffort === resolved.effort. Any miss => 'overridden'. All-or-
 * nothing. Pure. The env-key literal exists ONLY here — the executor spreads
 * this record, it never spells the key.
 */
export function operatorSelectEnv(
  pick: ManualSelectResolved | undefined,
  actual: { worker: string; model?: string; effort?: string },
  picked?: ManualSelectEnvelope,
): Record<string, string> {
  if (pick === undefined) {
    // A parseable pick existed on the governing task but did not resolve =>
    // 'unavailable' (§2.5). Both absent => today's silence (Auto).
    return picked !== undefined ? { PA_ROUTING_OPERATOR_SELECT: 'unavailable' } : {};
  }
  if (typeof pick.cli !== 'string' || pick.cli.length === 0) return {};
  let honored = actual.worker === pick.cli;
  // The model level is constrained only when the OPERATOR named it: a
  // DEFAULT-FILLED model (bare pick — modelSource set, §2.6 fill-when-missing)
  // is not a pin, so comparing it would stamp `overridden` on a worker pick
  // the operator made without naming a model (the incident's stamp lie).
  const modelPinned = pick.model !== undefined && pick.modelSource === undefined;
  if (honored && modelPinned) honored = actual.model === pick.model;
  if (honored && pick.effort !== undefined) {
    if (SUFFIX_EFFORT_WORKERS.has(pick.cli)) {
      honored = typeof actual.model === 'string' && splitSuffixEffort(actual.model).effort === pick.effort;
    } else {
      honored = actual.effort === pick.effort;
    }
  }
  return honored
    ? { PA_ROUTING_OPERATOR_SELECT: 'operator' }
    : { PA_ROUTING_OPERATOR_SELECT: 'overridden' };
}

/** The ONE place a `RoutingDecisionWord` is chosen from routing facts (SPEC §4.3).
 *  First matching rule wins:
 *
 *    command                — the operator wrote a command; no routing ran.
 *    rung 3                 — the deterministic floor decided, whatever ran.
 *    routed && applied      — the brain answered AND the realizer was allowed
 *                             to act on it: `router` (rung 1) or `rung2` (the
 *                             backup judge).
 *    pinned                 — a rule/pin decided the worker outright.
 *    else                   — 'floor': static order, nothing above applied.
 *
 *  The two booleans stay deliberately SEPARATE inputs: `routed` says the brain
 *  answered, `applied` says the surface was live enough to act. Under a shadow
 *  surface the answer exists but was not acted on, and stamping `router` there
 *  would be a lie — the turn ran the floor, so it stamps `floor`.
 */
export function deriveRoutingDecision(f: { command: boolean; routed: boolean; applied: boolean; pinned?: boolean; rung?: 1 | 2 | 3 }): RoutingDecisionWord {
  if (f.command) return 'command';
  if (f.rung === 3) return 'floor';
  if (f.routed && f.applied) return f.rung === 2 ? 'rung2' : 'router';
  if (f.pinned) return 'rule';
  return 'floor';
}

/** Failover reason words (2026-10-30, operator Q4): a CLOSED vocabulary over
 *  failure classes pa already detects structurally (RateLimitClassification,
 *  pa/src/rate-limits.ts). Anything else — a plain failure, `unknown`, a class
 *  added later — has NO reason; the UI shows none rather than a guess. */
export const HOP_REASON_WORDS = ['limit', 'signin', 'credit', 'busy'] as const;
export type HopReasonWord = (typeof HOP_REASON_WORDS)[number];

export function hopReasonFor(kind: string, classification?: string): HopReasonWord | undefined {
  if (kind !== 'rate-limit' || typeof classification !== 'string') return undefined;
  switch (classification) {
    case 'quota-daily':
    case 'quota-per-minute':
    case 'quota-exhausted':
    case 'usage-limit-session':
    case 'free-tier-exhausted':
      return 'limit';
    case 'auth-error':
      return 'signin';
    case 'account-exhausted':
      return 'credit';
    case 'server-overload':
      return 'busy';
    default:
      return undefined;
  }
}

/**
 * Failover hop facts (failover-worker-attribution, 2026-10-30). ONE tracker per
 * cascade, fed by RunOptions.onDispatchPhase (`starting`) and
 * RunOptions.onWorkerSwitch, in every realizer (Telegram thread executor, the
 * human-lane dispatch, the PWA lane executor). Per hop it produces:
 *   PA_ROUTING_FAILOVERS  — hops of this cascade that reached `starting`
 *                           before this one (decimal >= 1; absent on hop 1)
 *   PA_ROUTING_HOP_FROM   — the previous started hop's worker (absent on hop 1)
 *   PA_ROUTING_HOP_REASON — hopReasonFor() of that hop's failure (absent when
 *                           unknown)
 * Facts are FROZEN per worker name at that worker's `starting`; a worker
 * appears at most once per cascade, so a lazily evaluated getEnv or ledger
 * stamp for an earlier hop never reads a later hop's facts. Switch payloads
 * for workers that never started (skips) never attach to anything. Pure.
 */
export interface FailoverHopTracker {
  onPhase(ev: { phase: string; worker: string }): void;
  onWorkerSwitch(p: { from: string; kind: string; classification?: string }): void;
  envFor(worker: string): Record<string, string>;
}

export function createFailoverHopTracker(): FailoverHopTracker {
  const started: string[] = [];
  const facts = new Map<string, Record<string, string>>();
  const reasons = new Map<string, HopReasonWord>();
  return {
    onPhase(ev) {
      if (!ev || ev.phase !== 'starting' || typeof ev.worker !== 'string' || ev.worker === '') return;
      if (facts.has(ev.worker)) return;
      const env: Record<string, string> = {};
      if (started.length > 0) {
        const prev = started[started.length - 1];
        env.PA_ROUTING_FAILOVERS = String(started.length);
        env.PA_ROUTING_HOP_FROM = prev;
        const reason = reasons.get(prev);
        if (reason) env.PA_ROUTING_HOP_REASON = reason;
      }
      started.push(ev.worker);
      facts.set(ev.worker, env);
    },
    onWorkerSwitch(p) {
      if (!p || typeof p.from !== 'string' || p.from === '') return;
      const reason = hopReasonFor(p.kind, p.classification);
      if (reason) reasons.set(p.from, reason);
      else reasons.delete(p.from);
    },
    envFor(worker) {
      return { ...(facts.get(worker) ?? {}) };
    },
  };
}
