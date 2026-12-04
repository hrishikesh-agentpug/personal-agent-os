// Scoring stage (routing-policy-as-prose SPEC §2.11 "Scoring (RP8, pure)",
// WP-RP8). PURE: no IO, no clock, no logger — every input is injected (the
// merged profiles as a MergedProfiles, headroom as a ReadonlyMap), so the
// module is unit-testable and does no IO of its own.
// §4.11 Edit 1: the only imports are TIER_ORDER plus types.

import { TIER_ORDER } from './policy-table.js';
import type { CapabilityTier, EffortScore, ModelRouterPolicyRow, ModelRouterScoringConfig } from '../../types.js';
import type { MeasuredStats, MergedProfiles, StrengthKey } from './profiles.js';
import type { CostBasis } from './metadata.js';

/** A strength field that is absent (or not a finite number) reads as neutral. */
const NEUTRAL_STRENGTH = 0.5;
/** §2.18: lambda = min(MEASURED_BLEND_CAP, n / (n + MEASURED_BLEND_K)). */
const MEASURED_BLEND_K = 50;
const MEASURED_BLEND_CAP = 0.5;
/** The `standard` tier's mean runs over these keys only (not speed, not tool_use). */
const STANDARD_KEYS: readonly StrengthKey[] = ['coding', 'agentic', 'reasoning', 'writing', 'research'];
const DEFAULT_WEIGHTS = { fit: 0.25, p: 0.35, headroom: 0.15, rank: 0.25 };
const DEFAULT_MIN_HEADROOM = 0.1;
const DEFAULT_UNKNOWN_HEADROOM = 0.5;
const DEFAULT_PREFER_BIAS = 0.15;
/** The min-fit floor default: below it a row is not a candidate at all
 *  (operator decision 2026-11-11 — data-driven, no model names in code). */
const DEFAULT_MIN_FIT = 0.35;
/** Score distance under which two rows count as tied, so cost (then rank)
 *  decides (operator decision 2026-11-11). */
const TIE_BAND = 0.02;

/** A numeric field of a config map, or undefined — a prototype key such as
 *  `constructor` must not be mistaken for a configured value. */
function num(map: Record<string, number> | undefined, key: string): number | undefined {
  const v = map?.[key];
  return typeof v === 'number' && Number.isFinite(v) ? v : undefined;
}

export interface ResolvedScoring {
  weights: { fit: number; p: number; headroom: number; rank: number };
  minHeadroom(worker: string): number;
  unknownHeadroom: number;
  prefer: Array<{ worker: string; tiers?: CapabilityTier[]; bias: number }>;
  minFit(tier: CapabilityTier): number;
}

/**
 * Resolve `model_router.scoring` into the shape every scoring consumer reads.
 * An absent block takes every default (scoring always runs). Defaults: weights 0.25/0.35/0.15/0.25,
 * `min_headroom[worker] ?? min_headroom.default ?? 0.10`, unknownHeadroom 0.5,
 * prefer bias 0.15, `min_fit[tier] ?? min_fit.default ?? 0.35`.
 */
export function resolveScoring(cfg: ModelRouterScoringConfig | undefined): ResolvedScoring {
  const min = cfg?.min_headroom;
  const minFit = cfg?.min_fit;
  return {
    weights: {
      fit: num(cfg?.weights, 'fit') ?? DEFAULT_WEIGHTS.fit,
      p: num(cfg?.weights, 'p') ?? DEFAULT_WEIGHTS.p,
      headroom: num(cfg?.weights, 'headroom') ?? DEFAULT_WEIGHTS.headroom,
      rank: num(cfg?.weights, 'rank') ?? DEFAULT_WEIGHTS.rank,
    },
    minHeadroom: (worker: string) => num(min, worker) ?? num(min, 'default') ?? DEFAULT_MIN_HEADROOM,
    unknownHeadroom: cfg?.unknown_headroom ?? DEFAULT_UNKNOWN_HEADROOM,
    prefer: (cfg?.prefer ?? []).map((entry) => ({
      worker: entry.worker,
      ...(entry.tiers ? { tiers: entry.tiers } : {}),
      bias: entry.bias ?? DEFAULT_PREFER_BIAS,
    })),
    minFit: (tier: CapabilityTier) => num(minFit, tier) ?? num(minFit, 'default') ?? DEFAULT_MIN_FIT,
  };
}

/**
 * How well a profile suits a tier (SPEC §2.11): `quick_lookup` → speed,
 * `standard` → the mean of the PRESENT values among coding/agentic/reasoning/
 * writing/research (0.5 when none is present), `deep_reasoning` → reasoning,
 * `rich_toolchain` → 0.5·agentic + 0.5·tool_use. Any missing single field reads
 * 0.5. Measured stats then blend in: `q = successRate × (1 − earlyQuitRate)`,
 * `λ = min(0.5, n / (n + 50))`, `fit = (1 − λ)·fit + λ·q`.
 */
export function profileFit(
  tier: CapabilityTier,
  profile: { strengths: Partial<Record<StrengthKey, number>>; measured?: MeasuredStats },
): number {
  const s = profile.strengths;
  let base: number;
  if (tier === 'quick_lookup') {
    base = num(s, 'speed') ?? NEUTRAL_STRENGTH;
  } else if (tier === 'deep_reasoning') {
    base = num(s, 'reasoning') ?? NEUTRAL_STRENGTH;
  } else if (tier === 'rich_toolchain') {
    const agentic = num(s, 'agentic');
    const toolUse = num(s, 'tool_use');
    base = agentic !== undefined && toolUse !== undefined ? 0.5 * agentic + 0.5 * toolUse : NEUTRAL_STRENGTH;
  } else {
    const present: number[] = [];
    for (const key of STANDARD_KEYS) {
      const v = num(s, key);
      if (v !== undefined) present.push(v);
    }
    base = present.length > 0 ? present.reduce((a, b) => a + b, 0) / present.length : NEUTRAL_STRENGTH;
  }
  const measured = profile.measured;
  if (!measured) return base;
  const q = measured.successRate * (1 - measured.earlyQuitRate);
  const lambda = Math.min(MEASURED_BLEND_CAP, measured.n / (measured.n + MEASURED_BLEND_K));
  return (1 - lambda) * base + lambda * q;
}

export interface ScoredRow {
  row: ModelRouterPolicyRow;
  rank: number;
  s: number;
  fit: number;
  p: number;
  h: number;
  rankPrior: number;
  bias: number;
  /** The cost tiebreak key from the profile's cost basis: per-token →
   *  `inputPerM + 2 * outputPerM`; flat-with-credits →
   *  `credits.input + 2 * credits.output`; flat/absent → null (never
   *  cost-ranked). */
  costRank: number | null;
  /** Comparability class of `costRank`. Cost is compared only between rows in
   *  the SAME class — 'per-token' (dollars) or 'credits' (plan multipliers).
   *  null means no usable cost facts, so the row is never cost-reordered. */
  costClass: 'per-token' | 'credits' | null;
}

/** The tiebreak key from a profile's cost basis (RC3): a per-token basis
 *  reads `inputPerM + 2 * outputPerM` (output weighted 2x); a flat basis or
 *  no cost data at all reads null — the tiebreak never punishes a row it
 *  cannot price. */
function costRankOf(cost: CostBasis | undefined): number | null {
  if (!cost || cost.kind !== 'per-token') return null;
  const i = cost.inputPerM;
  const o = cost.outputPerM;
  if (typeof i !== 'number' || !Number.isFinite(i) || typeof o !== 'number' || !Number.isFinite(o)) return null;
  return i + 2 * o;
}

/** The tiebreak key for a flat/quota basis carrying absolute plan credits:
 *  `credits.input + 2 * credits.output` (same 2× output blend as dollars).
 *  All three credit numbers must be present and finite; a flat row WITHOUT a
 *  complete credits object reads null and is never cost-reordered. Credits
 *  and dollars are different units — classes are never cross-compared. */
function quotaCostRankOf(cost: CostBasis | undefined): number | null {
  if (!cost || cost.kind !== 'flat' || !cost.credits) return null;
  const { input, cachedInput, output } = cost.credits;
  if (
    typeof input !== 'number' || !Number.isFinite(input) ||
    typeof cachedInput !== 'number' || !Number.isFinite(cachedInput) ||
    typeof output !== 'number' || !Number.isFinite(output)
  ) return null;
  return input + 2 * output;
}

/**
 * Score every table row that SATISFIES the need (`max_tier` at or above the
 * need's tier, `max_score` at or above the need's score) — the same
 * satisfiability rule `orderCandidateChain` applies, so the two agree on the
 * candidate set. `s = wf·fit + wp·p + wh·h + wr·rankPrior + bias` with
 * `rankPrior = (N − rank) / N` over the WHOLE table length N (the table's rank
 * is the tiebreak and the rank prior, so a later row is never merely absent).
 * The min-fit floor runs first: a row whose profile fit is below
 * `scoring.minFit(tier)` is NOT a candidate at all (absent from `scored`, so
 * absent from the chain) — neutral 0.5 fit passes the 0.35 default, so
 * unscored models are never excluded, only scored-low ones.
 * Sorted by `s` desc; within the TIE_BAND the score counts as tied and cost is
 * a tiebreak, never a dollar optimizer (metadata.ts §0.1.8). Two per-token
 * rows order by their dollar costRank; two flat-with-credits rows order by
 * their credit costRank. The two classes are NEVER cross-compared, and a
 * flat/absent row (null costRank) is never reordered by cost — rank decides.
 */
export function scoreCandidates(a: {
  needs: { tier: CapabilityTier; score: EffortScore };
  table: ModelRouterPolicyRow[];
  chainP: Record<string, number>;
  profiles: MergedProfiles;
  headroom: ReadonlyMap<string, number | 'unknown'>;
  scoring: ResolvedScoring;
}): ScoredRow[] {
  const n = a.table.length;
  const scored: ScoredRow[] = [];
  for (let rank = 0; rank < n; rank++) {
    const row = a.table[rank];
    if (TIER_ORDER[a.needs.tier] > TIER_ORDER[row.max_tier]) continue;
    if (a.needs.score > row.max_score) continue;
    const profile = a.profiles.lookup(row.worker, row.model);
    const fit = profileFit(a.needs.tier, profile);
    if (fit < a.scoring.minFit(a.needs.tier)) continue;
    const p = num(a.chainP, row.worker) ?? 0;
    // The two bases are mutually exclusive: read both keys, then remember the
    // class so the tiebreak compares only like with like (dollars vs dollars,
    // credits vs credits) — never across units.
    const dollarRank = costRankOf(profile.cost);
    const creditRank = quotaCostRankOf(profile.cost);
    const costRank = dollarRank ?? creditRank;
    const costClass: ScoredRow['costClass'] =
      dollarRank !== null ? 'per-token' : creditRank !== null ? 'credits' : null;
    const raw = a.headroom.get(row.worker);
    const h = typeof raw === 'number' && Number.isFinite(raw) ? raw : a.scoring.unknownHeadroom;
    const rankPrior = n === 0 ? 0 : (n - rank) / n;
    let bias = 0;
    for (const entry of a.scoring.prefer) {
      if (entry.worker !== row.worker) continue;
      if (entry.tiers === undefined || entry.tiers.includes(a.needs.tier)) bias += entry.bias;
    }
    const w = a.scoring.weights;
    scored.push({
      row,
      rank,
      s: w.fit * fit + w.p * p + w.headroom * h + w.rank * rankPrior + bias,
      fit,
      p,
      h,
      rankPrior,
      bias,
      costRank,
      costClass,
    });
  }
  return scored.sort((x, y) => {
    if (Math.abs(x.s - y.s) > TIE_BAND) return y.s - x.s;
    // Cost is a within-class tiebreak only: both per-token or both flat-with-
    // credits. A mixed pair (or any missing data) keeps score order — credits
    // and dollars are never cross-compared, and flat-without-credits rows are
    // never cost-reordered.
    if (
      x.costClass !== null && x.costClass === y.costClass &&
      x.costRank !== null && y.costRank !== null && x.costRank !== y.costRank
    ) return x.costRank - y.costRank;
    return x.rank - y.rank;
  });
}

/** Stable partition: rows whose worker is not demoted keep the scored order,
 *  demoted rows move to the tail (stable within the group). */
export function orderScoredChain(scored: ScoredRow[], demoted: ReadonlySet<string>): ModelRouterPolicyRow[] {
  const keep: ModelRouterPolicyRow[] = [];
  const tail: ModelRouterPolicyRow[] = [];
  for (const entry of scored) (demoted.has(entry.row.worker) ? tail : keep).push(entry.row);
  return keep.concat(tail);
}

/** Workers whose NUMERIC headroom sits under their floor. `'unknown'` never
 *  demotes (an unreadable quota source must not take a worker out of the
 *  chain), and a missing snapshot demotes nothing at all. */
export function headroomDemotions(
  workers: readonly string[],
  headroom: ReadonlyMap<string, number | 'unknown'> | undefined,
  scoring: ResolvedScoring,
): Set<string> {
  const out = new Set<string>();
  if (!headroom) return out;
  for (const worker of workers) {
    const raw = headroom.get(worker);
    if (typeof raw === 'number' && Number.isFinite(raw) && raw < scoring.minHeadroom(worker)) out.add(worker);
  }
  return out;
}

/** THE selection judgment seam. Deterministic today; designed so a TypeSafe
 *  Jev judgment (typed candidates in, ranked judgment + rationale out — the
 *  jev-browser-wingman pattern) can replace/augment this implementation
 *  without touching callers. Deterministic code keeps the provable parts:
 *  data assembly, price arithmetic, availability, measured stats. */
export interface SelectionInput {
  needs: { tier: CapabilityTier; score: EffortScore };
  table: ModelRouterPolicyRow[];
  chainP: Record<string, number>;
  profiles: MergedProfiles;
  headroom: ReadonlyMap<string, number | 'unknown'>;
  scoring: ResolvedScoring;
  demoted: ReadonlySet<string>;
}
export interface SelectionJudgment { ordered: ModelRouterPolicyRow[]; scored: ScoredRow[] }
export type SelectionJudge = (input: SelectionInput) => SelectionJudgment;
export const deterministicJudge: SelectionJudge = (input) => {
  const scored = scoreCandidates(input);
  return { ordered: orderScoredChain(scored, input.demoted), scored };
};