// Scoring-stage tests (routing-policy-as-prose WP-RP8, SPEC §2.11 "Scoring
// (RP8, pure)" + §4.11 rows SC1-SC7). Pure module: no IO, no clock, no live
// state — every input is injected (profiles as a fake MergedProfiles, headroom
// as a literal Map), so nothing here touches ~/.pa.
//
// Note for the next WP on this file: RP-U (§4.26 RP-U5) supersedes the four
// weight defaults and OWNS the SC1 weight pin; SC1 is collateral for it.

import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import * as scoringModule from '../src/lib/model-router/scoring.js';
import {
  resolveScoring,
  profileFit,
  scoreCandidates,
  orderScoredChain,
  headroomDemotions,
  type ScoredRow,
} from '../src/lib/model-router/scoring.js';
import type { MergedProfiles, MeasuredStats } from '../src/lib/model-router/profiles.js';
import type { StrengthKey } from '../src/lib/model-router/profiles-shipped.js';
import type { CostBasis } from '../src/lib/model-router/metadata.js';
import type { CapabilityTier, EffortScore, ModelRouterPolicyRow, ModelRouterScoringConfig } from '../src/types.js';

/** §1 fixtures: worker names wa/wb/wc, synthetic rows only. */
function row(worker: string, max_tier: CapabilityTier = 'rich_toolchain', max_score: EffortScore = 5): ModelRouterPolicyRow {
  return { worker, max_tier, max_score };
}

const TABLE: ModelRouterPolicyRow[] = [row('wa'), row('wb'), row('wc')];

type FakeEntry = { strengths: Partial<Record<StrengthKey, number>>; measured?: MeasuredStats; cost?: CostBasis };

/** A fake MergedProfiles: a literal lookup table, no store, no shipped layer. */
function fakeProfiles(entries: Record<string, FakeEntry>): MergedProfiles {
  return {
    lookup(worker: string) {
      return entries[worker] ?? { strengths: {} };
    },
  };
}

const NO_MEASURED: MeasuredStats = { n: 50, successRate: 0.5, earlyQuitRate: 0, p50Ms: 0, p90Ms: 0, tokensPerTurn: null };

/** 1e-9 comparison — the spec's SC3 tolerance. */
function close(actual: number, expected: number, label: string): void {
  assert.ok(Math.abs(actual - expected) < 1e-9, `${label}: expected ${expected}, actual ${actual}`);
}

function byWorker(scored: ScoredRow[], worker: string): ScoredRow {
  const hit = scored.find((e) => e.row.worker === worker);
  assert.ok(hit, `no scored row for ${worker}`);
  return hit;
}

function order(scored: ScoredRow[]): string[] {
  return scored.map((e) => e.row.worker);
}

describe('model-router scoring (WP-RP8, SPEC §2.11)', () => {
  it('SC1: resolveScoring(undefined) carries the pinned defaults; per-worker min_headroom overrides the default', () => {
    const r = resolveScoring(undefined);
    assert.deepEqual(r.weights, { fit: 0.25, p: 0.35, headroom: 0.15, rank: 0.25 });
    assert.equal(r.minHeadroom('x'), 0.1);
    assert.equal(r.unknownHeadroom, 0.5);
    assert.deepEqual(r.prefer, []);

    // The `min_headroom[worker] ?? min_headroom.default ?? 0.10` chain, and the
    // prefer bias default (0.15) with an omitted tiers list.
    const cfg = resolveScoring({ min_headroom: { wa: 0.3 }, prefer: [{ worker: 'wb' }] });
    assert.equal(cfg.minHeadroom('wa'), 0.3);
    assert.equal(cfg.minHeadroom('wb'), 0.1);
    assert.deepEqual(cfg.prefer, [{ worker: 'wb', bias: 0.15 }]);

    // `unknown_headroom` override, and an explicit per-entry bias.
    const cfg2 = resolveScoring({ unknown_headroom: 0, prefer: [{ worker: 'wa', tiers: ['standard'], bias: 0.4 }] });
    assert.equal(cfg2.unknownHeadroom, 0);
    assert.deepEqual(cfg2.prefer, [{ worker: 'wa', tiers: ['standard'], bias: 0.4 }]);
  });

  it('SC2: equal fit, equal headroom, neutral p → the table rank decides; an exact s tie breaks by rank too', () => {
    const scored = scoreCandidates({
      needs: { tier: 'deep_reasoning', score: 3 },
      table: TABLE,
      chainP: {},
      profiles: fakeProfiles({}),
      headroom: new Map(),
      scoring: resolveScoring({ }),
    });
    // Every worker reads 0.5 (no strengths present) and h = unknownHeadroom 0.5,
    // so s differs ONLY through rankPrior = (N - rank) / N with N = 3.
    close(byWorker(scored, 'wa').s, 0.25 * 0.5 + 0.15 * 0.5 + 0.25 * (3 / 3), 'SC2 wa s');
    close(byWorker(scored, 'wb').s, 0.25 * 0.5 + 0.15 * 0.5 + 0.25 * (2 / 3), 'SC2 wb s');
    close(byWorker(scored, 'wc').s, 0.25 * 0.5 + 0.15 * 0.5 + 0.25 * (1 / 3), 'SC2 wc s');
    assert.deepEqual(order(scored), ['wa', 'wb', 'wc']);
    assert.deepEqual(scored.map((e) => e.rank), [0, 1, 2]);

    // Same inputs with the rank weight zeroed: s ties exactly, and the tie
    // breaks on rank ascending (a reversed tiebreak goes red here).
    const tied = scoreCandidates({
      needs: { tier: 'deep_reasoning', score: 3 },
      table: TABLE,
      chainP: {},
      profiles: fakeProfiles({}),
      headroom: new Map(),
      scoring: resolveScoring({ weights: { rank: 0 } }),
    });
    assert.equal(byWorker(tied, 'wa').s, byWorker(tied, 'wc').s);
    assert.deepEqual(order(tied), ['wa', 'wb', 'wc']);
  });

  it('SC3: a deep_reasoning need scores wb (reasoning 0.9) above wa (0.4) at neutral p, to the hand-computed s', () => {
    // RC3: wa's fit was 0.3 before the min-fit floor; 0.3 < the 0.35 default
    // would exclude wa from the candidate set, so the fixture rides at 0.4 and
    // the hand-computed s moves with it. The below-floor exclusion itself is
    // pinned by T1 (fit 0.2) — this row keeps testing the s formula for a
    // scored-below-neutral candidate.
    const scored = scoreCandidates({
      needs: { tier: 'deep_reasoning', score: 3 },
      table: TABLE,
      chainP: {},
      profiles: fakeProfiles({ wa: { strengths: { reasoning: 0.4 } }, wb: { strengths: { reasoning: 0.9 } } }),
      headroom: new Map(),
      scoring: resolveScoring({ }),
    });
    // s = wf·fit + wp·p + wh·h + wr·rankPrior + bias, with p 0, h = unknownHeadroom
    // 0.5, bias 0 and rankPrior (N - rank) / N over N = 3.
    close(byWorker(scored, 'wa').s, 0.25 * 0.4 + 0.35 * 0 + 0.15 * 0.5 + 0.25 * (3 / 3), 'SC3 wa s');
    close(byWorker(scored, 'wb').s, 0.25 * 0.9 + 0.35 * 0 + 0.15 * 0.5 + 0.25 * (2 / 3), 'SC3 wb s');
    close(byWorker(scored, 'wc').s, 0.25 * 0.5 + 0.35 * 0 + 0.15 * 0.5 + 0.25 * (1 / 3), 'SC3 wc s');
    assert.deepEqual(order(scored), ['wb', 'wa', 'wc']);
    // The decomposed fields are the same numbers the caller reports downstream.
    assert.deepEqual(
      scored.map((e) => [e.row.worker, e.fit, e.p, e.h, e.rankPrior, e.bias]),
      [
        ['wb', 0.9, 0, 0.5, 2 / 3, 0],
        ['wa', 0.4, 0, 0.5, 1, 0],
        ['wc', 0.5, 0, 0.5, 1 / 3, 0],
      ],
    );
  });

  it('SC4: measured stats blend in with lambda = min(0.5, n / (n + 50))', () => {
    // n = 50, successRate 0.5, earlyQuitRate 0 → q = 0.5, lambda = 50/100 = 0.5,
    // fit = 0.5·0.3 + 0.5·0.5 = 0.4.
    close(profileFit('deep_reasoning', { strengths: { reasoning: 0.3 }, measured: NO_MEASURED }), 0.4, 'SC4 n=50 blend');

    // The cap holds above the knee: n = 200 → lambda would be 0.8, capped to 0.5.
    close(
      profileFit('deep_reasoning', {
        strengths: { reasoning: 0.3 },
        measured: { ...NO_MEASURED, n: 200 },
      }),
      0.4,
      'SC4 n=200 blend cap',
    );
    // Below the knee the blend is proportional: n = 10 → lambda = 1/6,
    // q = 0.8 → (5/6)·0.3 + (1/6)·0.8.
    close(
      profileFit('deep_reasoning', {
        strengths: { reasoning: 0.3 },
        measured: { ...NO_MEASURED, n: 10, successRate: 0.8 },
      }),
      (5 / 6) * 0.3 + (1 / 6) * 0.8,
      'SC4 n=10 blend knee',
    );
    // q carries (1 - earlyQuitRate): successRate 0.6, earlyQuitRate 0.5 → q = 0.3.
    close(
      profileFit('deep_reasoning', {
        strengths: { reasoning: 0.3 },
        measured: { ...NO_MEASURED, successRate: 0.6, earlyQuitRate: 0.5 },
      }),
      0.5 * 0.3 + 0.5 * 0.3,
      'SC4 early-quit term',
    );
    // Without measured stats the shipped/researched value stands unchanged.
    close(profileFit('deep_reasoning', { strengths: { reasoning: 0.3 } }), 0.3, 'SC4 unmeasured');
  });

  it('SC7: rows failing the need are excluded by max_tier and max_score', () => {
    const mixed: ModelRouterPolicyRow[] = [
      row('wa', 'rich_toolchain', 5),
      row('wb', 'quick_lookup', 1),
      row('wc', 'rich_toolchain', 2),
    ];
    const deep = scoreCandidates({
      needs: { tier: 'deep_reasoning', score: 3 },
      table: mixed,
      chainP: {},
      profiles: fakeProfiles({}),
      headroom: new Map(),
      scoring: resolveScoring({ }),
    });
    // wb fails on BOTH the tier gate (quick_lookup < deep_reasoning) and the
    // score gate; wc satisfies the tier but not max_score 2 < 3.
    assert.deepEqual(order(deep), ['wa']);
    // rankPrior still divides by the TABLE length (3), not the candidate count.
    close(byWorker(deep, 'wa').rankPrior, (3 - 0) / 3, 'SC7 rankPrior uses table length');

    const quick = scoreCandidates({
      needs: { tier: 'quick_lookup', score: 1 },
      table: mixed,
      chainP: {},
      profiles: fakeProfiles({}),
      headroom: new Map(),
      scoring: resolveScoring({ }),
    });
    assert.deepEqual(order(quick), ['wa', 'wb', 'wc']);

    // Score 5 on the same table excludes wc (max_score 2) as well as wb.
    const score5 = scoreCandidates({
      needs: { tier: 'quick_lookup', score: 5 },
      table: mixed,
      chainP: {},
      profiles: fakeProfiles({}),
      headroom: new Map(),
      scoring: resolveScoring({ }),
    });
    assert.deepEqual(order(score5), ['wa']);
  });
});

describe('model-router scoring — headroom demotions and chain order', () => {
  const HEADROOM = new Map<string, number | 'unknown'>([
    ['wa', 0.05],
    ['wb', 0.5],
    ['wc', 'unknown'],
  ]);

  it('SC5: a numeric headroom under min_headroom demotes; unknown never demotes; demoted rows go to the tail, stable', () => {
    const scoring = resolveScoring({ min_headroom: { default: 0.1 } });
    assert.deepEqual([...headroomDemotions(['wa', 'wb', 'wc'], HEADROOM, scoring)].sort(), ['wa']);
    // 'unknown' is never a demotion; a missing worker is not either.
    assert.deepEqual([...headroomDemotions(['wc'], HEADROOM, scoring)], []);
    assert.deepEqual([...headroomDemotions(['wa', 'wb', 'wc', 'wd'], HEADROOM, scoring)].sort(), ['wa']);
    // No snapshot at all (scoring-off install) demotes nothing.
    assert.deepEqual([...headroomDemotions(['wa', 'wb', 'wc'], undefined, scoring)], []);
    // A per-worker floor is honoured over the default.
    const perWorker = resolveScoring({ min_headroom: { default: 0.1, wb: 0.9 } });
    assert.deepEqual([...headroomDemotions(['wa', 'wb', 'wc'], HEADROOM, perWorker)].sort(), ['wa', 'wb']);
    // Equality with the floor is NOT a demotion (strict <).
    assert.deepEqual(
      [...headroomDemotions(['wa'], new Map([['wa', 0.1]]), resolveScoring({ }))],
      [],
    );

    const scored = scoreCandidates({
      needs: { tier: 'deep_reasoning', score: 3 },
      table: TABLE,
      chainP: {},
      profiles: fakeProfiles({}),
      headroom: HEADROOM,
      scoring,
    });
    // 'unknown' reads as unknownHeadroom, a numeric entry reads as itself.
    assert.deepEqual(
      scored.map((e) => [e.row.worker, e.h]),
      [
        ['wa', 0.05],
        ['wb', 0.5],
        ['wc', 0.5],
      ],
    );
    assert.deepEqual(order(scored), ['wa', 'wb', 'wc']);

    const chained = orderScoredChain(scored, headroomDemotions(['wa', 'wb', 'wc'], HEADROOM, scoring));
    assert.deepEqual(chained.map((r) => r.worker), ['wb', 'wc', 'wa']);
    // No demotions → the scored order is returned unchanged.
    assert.deepEqual(orderScoredChain(scored, new Set<string>()).map((r) => r.worker), ['wa', 'wb', 'wc']);
  });

  it('SC6: a prefer entry raises its worker only for the tiers it names', () => {
    const two: ModelRouterPolicyRow[] = [row('wa'), row('wc')];
    const base = { chainP: {}, profiles: fakeProfiles({}), headroom: new Map<string, number | 'unknown'>() };
    const prefer = resolveScoring({ prefer: [{ worker: 'wc', tiers: ['quick_lookup'], bias: 0.15 }] });
    const plain = resolveScoring({ });

    // quick_lookup: the bias lifts wc past wa (0.45 vs 0.325 + 0.15 = 0.475).
    const quickWith = scoreCandidates({ needs: { tier: 'quick_lookup', score: 1 }, table: two, ...base, scoring: prefer });
    const quickWithout = scoreCandidates({ needs: { tier: 'quick_lookup', score: 1 }, table: two, ...base, scoring: plain });
    close(byWorker(quickWith, 'wc').bias, 0.15, 'SC6 wc bias');
    close(byWorker(quickWith, 'wc').s - byWorker(quickWithout, 'wc').s, 0.15, 'SC6 wc s delta');
    close(byWorker(quickWith, 'wa').s - byWorker(quickWithout, 'wa').s, 0, 'SC6 wa s delta');
    assert.deepEqual(order(quickWithout), ['wa', 'wc']);
    assert.deepEqual(order(quickWith), ['wc', 'wa']);

    // standard: the entry names quick_lookup only, so nothing moves.
    const stdWith = scoreCandidates({ needs: { tier: 'standard', score: 2 }, table: two, ...base, scoring: prefer });
    const stdWithout = scoreCandidates({ needs: { tier: 'standard', score: 2 }, table: two, ...base, scoring: plain });
    assert.deepEqual(stdWith.map((e) => [e.row.worker, e.bias]), stdWithout.map((e) => [e.row.worker, e.bias]));
    assert.deepEqual(stdWith.map((e) => e.bias), [0, 0]);
    assert.deepEqual(order(stdWith), order(stdWithout));

    // A prefer entry with no tiers list applies to every tier.
    const anyTier = resolveScoring({ prefer: [{ worker: 'wc', bias: 0.15 }] });
    const stdAny = scoreCandidates({ needs: { tier: 'standard', score: 2 }, table: two, ...base, scoring: anyTier });
    assert.deepEqual(
      stdAny.map((e) => [e.row.worker, e.bias]),
      [
        ['wc', 0.15],
        ['wa', 0],
      ],
    );
  });
});

// Beyond the §4.11 table (documented in scratch/rp-logs/RP8-build-REPORT.md,
// and the RP8-verify REPORT for the second block): §2.11's s-formula has
// branches no SC row reaches, so an implementation that dropped them would
// pass SC1-SC7 green. These pins are additive, not replacements.
describe('model-router scoring — profileFit tier mapping', () => {
  it('SC-MAP: each tier reads its own strength keys, and a missing single field reads 0.5', () => {
    close(profileFit('quick_lookup', { strengths: { speed: 0.9 } }), 0.9, 'quick_lookup → speed');
    close(profileFit('quick_lookup', { strengths: { coding: 0.9 } }), 0.5, 'quick_lookup ignores coding');
    close(profileFit('deep_reasoning', { strengths: { reasoning: 0.8 } }), 0.8, 'deep_reasoning → reasoning');
    close(profileFit('deep_reasoning', { strengths: { agentic: 0.8 } }), 0.5, 'deep_reasoning ignores agentic');

    // standard: the mean of the PRESENT values among coding, agentic, reasoning,
    // writing, research — speed and tool_use are not in the set.
    close(profileFit('standard', { strengths: { coding: 0.4, agentic: 0.6, reasoning: 0.8, writing: 0.2, research: 1 } }), 0.6, 'standard mean of all five');
    close(profileFit('standard', { strengths: { coding: 0.4, research: 0.8 } }), 0.6, 'standard mean of present subset');
    close(profileFit('standard', { strengths: { speed: 1, tool_use: 0.2 } }), 0.5, 'standard none present → 0.5');

    // rich_toolchain: 0.5·agentic + 0.5·tool_use, and EITHER field missing
    // collapses the whole value to 0.5 (not a half-weighted 0.5).
    close(profileFit('rich_toolchain', { strengths: { agentic: 0.8, tool_use: 0.6 } }), 0.5 * 0.8 + 0.5 * 0.6, 'rich_toolchain mean');
    close(profileFit('rich_toolchain', { strengths: { agentic: 0.8 } }), 0.5, 'rich_toolchain tool_use missing');
    close(profileFit('rich_toolchain', { strengths: { tool_use: 0.8 } }), 0.5, 'rich_toolchain agentic missing');
    close(profileFit('rich_toolchain', { strengths: { reasoning: 0.9 } }), 0.5, 'rich_toolchain both missing');
  });
});

// The SC rows all pass `chainP: {}` (so p = 0 everywhere) and a SINGLE-entry
// prefer list, which left two §2.11 branches undiscoverable: `s`'s wp·p term
// (the largest default weight) and the Σ over matching prefer entries. A
// scorer that read no chainP, or that assigned the bias instead of summing
// it, was green on all eight tests above.
describe('model-router scoring — the p term and the prefer sum', () => {
  it('SC-SUM: p = chainP[worker] ?? 0 feeds wp·p, and matching prefer entries add up', () => {
    const table: ModelRouterPolicyRow[] = [row('wa'), row('wb')];
    const base: {
      needs: { tier: CapabilityTier; score: EffortScore };
      table: ModelRouterPolicyRow[];
      profiles: MergedProfiles;
      headroom: Map<string, number | 'unknown'>;
    } = {
      needs: { tier: 'quick_lookup', score: 1 },
      table,
      profiles: fakeProfiles({}),
      headroom: new Map<string, number | 'unknown'>(),
    };
    const plain = resolveScoring({ });

    // p = chainP[worker] ?? 0, and s carries wp·p (wp = 0.35 by default).
    const neutral = scoreCandidates({ ...base, chainP: {}, scoring: plain });
    const weighted = scoreCandidates({ ...base, chainP: { wa: 0.4 }, scoring: plain });
    assert.deepEqual(neutral.map((e) => e.p), [0, 0]);
    assert.deepEqual(weighted.map((e) => e.p), [0.4, 0]);
    close(byWorker(weighted, 'wa').s - byWorker(neutral, 'wa').s, 0.35 * 0.4, 'SC-SUM wp·p term');
    close(byWorker(weighted, 'wb').s - byWorker(neutral, 'wb').s, 0, 'SC-SUM unranked worker untouched');
    // The probability is a RANK input too: 0.4 outranks wa's rank prior.
    assert.deepEqual(order(weighted), ['wa', 'wb']);

    // bias = Σ over the prefer entries naming the worker — one tier-scoped
    // (quick_lookup matches) plus one unscoped, so an assignment instead of an
    // accumulation loses 0.15 and a tiers-blind read is still caught by SC6.
    const summed = resolveScoring({
      prefer: [
        { worker: 'wb', tiers: ['quick_lookup'], bias: 0.15 },
        { worker: 'wb', bias: 0.2 },
      ],
    });
    const withBias = scoreCandidates({ ...base, chainP: {}, scoring: summed });
    close(byWorker(withBias, 'wb').bias, 0.15 + 0.2, 'SC-SUM bias accumulates (0.15 + 0.2 is not exact in binary)');
    close(
      byWorker(withBias, 'wb').s - byWorker(neutral, 'wb').s,
      0.35,
      'SC-SUM bias sum reaches s',
    );
    // A worker no entry names keeps bias 0.
    assert.deepEqual(byWorker(withBias, 'wa').bias, 0);
  });
});

// RC3 (2026-11-11, operator decisions): the min-fit capability floor and the
// cost tiebreak live inside scoreCandidates, and the whole selection judgment
// is ONE seam (deterministicJudge) that a TypeSafe Jev judgment replaces later
// without touching callers. Fixtures stay synthetic (workers wf/wn/wp/wz) and
// costs are injected through the profiles fake — no model names anywhere.
describe('model-router scoring — min-fit floor, cost tiebreak, selection seam (RC3)', () => {
  it('T1: a row whose profile fit 0.2 is ABSENT below the default 0.35 floor; a neutral 0.5 twin stays', () => {
    const table = [row('wf', 'standard', 5), row('wn', 'standard', 5)];
    const scored = scoreCandidates({
      needs: { tier: 'standard', score: 3 },
      table,
      chainP: {},
      profiles: fakeProfiles({ wf: { strengths: { coding: 0.2 } }, wn: { strengths: {} } }),
      headroom: new Map(),
      scoring: resolveScoring({ }),
    });
    // wf fit = 0.2 (standard mean over the PRESENT standard keys) < 0.35 floor →
    // not a candidate at all; wn fit = 0.5 (neutral) passes the same floor.
    assert.equal(scored.find((e) => e.row.worker === 'wf'), undefined, 'T1 below-floor row is absent');
    assert.deepEqual(order(scored), ['wn'], 'T1 neutral twin is present');
  });

  it('T2: min_fit { standard: 0.6 } drops the neutral 0.5 row too; the default key and other tiers fall back', () => {
    const table = [row('wf', 'standard', 5), row('wn', 'standard', 5)];
    const inputs = {
      needs: { tier: 'standard' as CapabilityTier, score: 3 as EffortScore },
      table,
      chainP: {},
      profiles: fakeProfiles({ wf: { strengths: { coding: 0.2 } }, wn: { strengths: {} } }),
      headroom: new Map<string, number | 'unknown'>(),
    };
    // Per-tier floor 0.6 excludes BOTH the 0.2 row and the neutral 0.5 row.
    assert.deepEqual(
      order(scoreCandidates({ ...inputs, scoring: resolveScoring({ min_fit: { standard: 0.6 } } as unknown as ModelRouterScoringConfig) })),
      [],
      'T2 per-tier 0.6 floor excludes both',
    );
    // The 'default' key covers every tier; a tier key only covers that tier.
    assert.deepEqual(
      order(scoreCandidates({ ...inputs, scoring: resolveScoring({ min_fit: { default: 0.6 } } as unknown as ModelRouterScoringConfig) })),
      [],
      'T2 default-key floor excludes both',
    );
    assert.deepEqual(
      order(scoreCandidates({ ...inputs, scoring: resolveScoring({ min_fit: { quick_lookup: 0.9 } } as unknown as ModelRouterScoringConfig) })),
      ['wn'],
      'T2 a foreign-tier floor leaves the standard rows on the 0.35 default',
    );
  });

  it('T3: equal s within the band — the $0 per-token row sorts first, regardless of rank order', () => {
    // rank weight 0 makes s identical (fit 0.5, p 0, h 0.5 for both); the PAID
    // row sits at the better table rank so today's rank tiebreak would pick it.
    const table = [row('wp', 'quick_lookup', 1), row('wf', 'quick_lookup', 1)];
    const scored = scoreCandidates({
      needs: { tier: 'quick_lookup', score: 1 },
      table,
      chainP: {},
      profiles: fakeProfiles({
        wp: { strengths: {}, cost: { kind: 'per-token', inputPerM: 1, outputPerM: 5 } },
        wf: { strengths: {}, cost: { kind: 'per-token', inputPerM: 0, outputPerM: 0 } },
      }),
      headroom: new Map(),
      scoring: resolveScoring({ weights: { rank: 0 } }),
    });
    // costRank = inputPerM + 2 * outputPerM: wf = 0, wp = 1 + 2*5 = 11.
    assert.deepEqual(scored.map((e) => costRankOf(e)), [0, 11], 'T3 costRanks');
    assert.deepEqual(order(scored), ['wf', 'wp'], 'T3 free row first despite worse rank');
  });

  it('T4: the band holds — an s gap of 0.03 keeps the higher-s row first even though it is costlier', () => {
    // rank weight 0; quick_lookup fit = speed. 0.25 * (0.72 - 0.6) = 0.03 > 0.02.
    const table = [row('wp', 'quick_lookup', 1), row('wf', 'quick_lookup', 1)];
    const scored = scoreCandidates({
      needs: { tier: 'quick_lookup', score: 1 },
      table,
      chainP: {},
      profiles: fakeProfiles({
        wp: { strengths: { speed: 0.72 }, cost: { kind: 'per-token', inputPerM: 1, outputPerM: 5 } },
        wf: { strengths: { speed: 0.6 }, cost: { kind: 'per-token', inputPerM: 0, outputPerM: 0 } },
      }),
      headroom: new Map(),
      scoring: resolveScoring({ weights: { rank: 0 } }),
    });
    assert.ok(Math.abs(byWorker(scored, 'wp').s - byWorker(scored, 'wf').s) > 0.02, 'T4 gap is outside the band');
    assert.deepEqual(order(scored), ['wp', 'wf'], 'T4 higher s beats lower costRank outside the band');
  });

  it('T5: a flat row is never reordered by cost — within the band, rank decides (costRank null vs 0)', () => {
    // rank weight 0 → equal s; the FLAT row sits at the better rank and must stay
    // first: rule 2 needs BOTH costRanks numeric, so the $0 per-token row cannot
    // leapfrog it.
    const table = [row('wz', 'quick_lookup', 1), row('wf', 'quick_lookup', 1)];
    const scored = scoreCandidates({
      needs: { tier: 'quick_lookup', score: 1 },
      table,
      chainP: {},
      profiles: fakeProfiles({
        wz: { strengths: {}, cost: { kind: 'flat', basis: 'subscription' } },
        wf: { strengths: {}, cost: { kind: 'per-token', inputPerM: 0, outputPerM: 0 } },
      }),
      headroom: new Map(),
      scoring: resolveScoring({ weights: { rank: 0 } }),
    });
    assert.deepEqual(scored.map((e) => costRankOf(e)), [null, 0], 'T5 flat row reads costRank null');
    assert.deepEqual(order(scored), ['wz', 'wf'], 'T5 flat row keeps its rank lead');
  });

  it('T6: deterministicJudge returns exactly scoreCandidates → orderScoredChain on the same inputs and demoted set', () => {
    const judge = (scoringModule as unknown as Record<string, unknown>)['deterministicJudge'] as
      | ((input: T6Input) => { ordered: ModelRouterPolicyRow[]; scored: ScoredRow[] })
      | undefined;
    assert.equal(typeof judge, 'function', 'T6 deterministicJudge export exists');
    if (!judge) return;
    const table = [
      row('wf', 'quick_lookup', 5),
      row('wz', 'quick_lookup', 5),
      row('wn', 'standard', 5),
    ];
    const input: T6Input = {
      needs: { tier: 'quick_lookup', score: 1 },
      table,
      chainP: { wz: 0.4 },
      profiles: fakeProfiles({
        wf: { strengths: { speed: 0.2 }, cost: { kind: 'per-token', inputPerM: 0, outputPerM: 0 } },
        wz: { strengths: {}, cost: { kind: 'per-token', inputPerM: 1, outputPerM: 5 } },
        wn: { strengths: {} },
      }),
      headroom: new Map<string, number | 'unknown'>([['wz', 0.05]]),
      scoring: resolveScoring({ min_headroom: { default: 0.1 }, prefer: [{ worker: 'wn' }] }),
      demoted: new Set<string>(['wz']),
    };
    const judged = judge(input);
    const manual = orderScoredChain(scoreCandidates(input), input.demoted);
    assert.deepEqual(judged.ordered, manual, 'T6 ordered matches the manual chain');
    assert.deepEqual(judged.scored, scoreCandidates(input), 'T6 scored matches scoreCandidates');
    // The demoted partition actually fired (the fixture is not vacuous).
    assert.deepEqual(judged.ordered.map((r) => r.worker), manual.map((r) => r.worker));
  });

  it('T7: two flat-with-credits rows in the band order by blended credit multiplier; strip the credits and score order holds', () => {
    // Blend = input + 2*output: glm-5.4 = 4.6 + 32 = 36.6, glm-5.3 = 6.9 + 48
    // = 54.9. The cheaper row sits at the WORSE table rank, so the reorder is
    // caused by the credits alone (rank weight 0 makes s identical).
    const table = [row('g53', 'quick_lookup', 1), row('g54', 'quick_lookup', 1)];
    const base = {
      needs: { tier: 'quick_lookup' as CapabilityTier, score: 1 as EffortScore },
      table,
      chainP: {},
      headroom: new Map<string, number | 'unknown'>(),
      scoring: resolveScoring({ weights: { rank: 0 } }),
    };
    const withCredits = scoreCandidates({
      ...base,
      profiles: fakeProfiles({
        g53: { strengths: {}, cost: { kind: 'flat', basis: 'quota', credits: { input: 6.9, cachedInput: 1.7, output: 24 } } },
        g54: { strengths: {}, cost: { kind: 'flat', basis: 'quota', credits: { input: 4.6, cachedInput: 1.1, output: 16 } } },
      }),
    });
    assert.deepEqual(withCredits.map((e) => costRankOf(e)), [36.6, 54.9], 'T7 credit blends (sorted)');
    assert.deepEqual(withCredits.map((e) => e.costClass), ['credits', 'credits']);
    assert.deepEqual(order(withCredits), ['g54', 'g53'], 'T7 lower blended multiplier wins inside the band');

    // KNOWN-BAD discrimination: remove the credits, both rows are flat without
    // credits, so the tiebreak cannot fire and rank keeps g53 first.
    const noCredits = scoreCandidates({
      ...base,
      profiles: fakeProfiles({
        g53: { strengths: {}, cost: { kind: 'flat', basis: 'quota' } },
        g54: { strengths: {}, cost: { kind: 'flat', basis: 'quota' } },
      }),
    });
    assert.deepEqual(noCredits.map((e) => costRankOf(e)), [null, null], 'T7 no credits -> null rank');
    assert.deepEqual(order(noCredits), ['g53', 'g54'], 'T7 without credits the score/rank order holds');
  });

  it('T8: a per-token row and a flat-with-credits row in the band keep score order — units are never mixed', () => {
    // The dollar row is expensive (rank 100) at the better table rank; the
    // credits row is cheap (blend 1). Cross-comparing would flip them.
    const scored = scoreCandidates({
      needs: { tier: 'quick_lookup', score: 1 },
      table: [row('wd'), row('wc')],
      chainP: {},
      profiles: fakeProfiles({
        wd: { strengths: {}, cost: { kind: 'per-token', inputPerM: 50, outputPerM: 25 } },
        wc: { strengths: {}, cost: { kind: 'flat', basis: 'quota', credits: { input: 1, cachedInput: 1, output: 0 } } },
      }),
      headroom: new Map(),
      scoring: resolveScoring({ weights: { rank: 0 } }),
    });
    assert.deepEqual(scored.map((e) => e.costClass), ['per-token', 'credits'], 'T8 two distinct classes');
    assert.deepEqual(scored.map((e) => costRankOf(e)), [100, 1]);
    assert.deepEqual(order(scored), ['wd', 'wc'], 'T8 mixed units never reorder — score/rank decides');
  });

  it('T9: incomplete credits (output missing) are treated as flat-without-credits', () => {
    const scored = scoreCandidates({
      needs: { tier: 'quick_lookup', score: 1 },
      table: [row('wi'), row('wf')],
      chainP: {},
      profiles: fakeProfiles({
        wi: {
          strengths: {},
          cost: {
            kind: 'flat',
            basis: 'quota',
            credits: { input: 1, cachedInput: 1 } as unknown as { input: number; cachedInput: number; output: number },
          },
        },
        wf: { strengths: {}, cost: { kind: 'per-token', inputPerM: 0, outputPerM: 0 } },
      }),
      headroom: new Map(),
      scoring: resolveScoring({ weights: { rank: 0 } }),
    });
    assert.deepEqual(scored.map((e) => costRankOf(e)), [null, 0], 'T9 partial credits read as null');
    assert.deepEqual(scored.map((e) => e.costClass), [null, 'per-token']);
    assert.deepEqual(order(scored), ['wi', 'wf'], 'T9 incomplete credits keep rank lead');
  });
});

/** RC3 red-first shims: the fields below do not exist until the production
 *  edits land; the casts keep the test file compiling in BOTH phases (WP rules
 *  5-6) and stay valid after the fields exist. */
function costRankOf(e: ScoredRow): number | null {
  return (e as { costRank?: number | null }).costRank ?? null;
}
interface T6Input {
  needs: { tier: CapabilityTier; score: EffortScore };
  table: ModelRouterPolicyRow[];
  chainP: Record<string, number>;
  profiles: MergedProfiles;
  headroom: ReadonlyMap<string, number | 'unknown'>;
  scoring: ReturnType<typeof resolveScoring>;
  demoted: ReadonlySet<string>;
}