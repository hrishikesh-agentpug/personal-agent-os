// @ts-ignore: WP-RP9 — pre-edit, RouteTurnInput/shadow.ts lack scoring fields.
// Tests exercise seam keys added by this WP; they compile clean post-edit.
// Tests SR1..SR8: real routeTurn with extAsk, shadowSink collector, temp PA_HOME.
// Seams: availability=true, readContext=undefined, readEffortHistory=[],
// ask=extAsk-style, fleet=stub, shadowSink=collector, no live state.

import { describe, it, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, readFileSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { routeTurn } from '../src/lib/model-router/router.js';
import type { RouteTurnInput, RouteTurnResult } from '../src/lib/model-router/router.js';
import type { ModelRouterConfig, ModelRouterPolicyRow } from '../src/types.js';
import type { TypeSafeRequest, TypeSafeResult, AskOptions, TypeSafeAnswer } from '../src/lib/typesafe-client.js';
import { resolveScoring, scoreCandidates, orderScoredChain, headroomDemotions } from '../src/lib/model-router/scoring.js';
import type { ResolvedScoring, ScoredRow } from '../src/lib/model-router/scoring.js';
import { shippedOnlyProfiles } from '../src/lib/model-router/profiles.js';
import type { MergedProfiles } from '../src/lib/model-router/profiles.js';
import type { ShadowRecord } from '../src/lib/model-router/shadow.js';
import { createTempPaHome, cleanup } from './helpers.js';

process.env.PA_NOTIFY_DISABLED = '1';

let home = '';
beforeEach(async () => {
  home = await createTempPaHome();
});
afterEach(async () => {
  if (home) await cleanup(home);
});

const NOW = new Date('2026-01-07T07:00:00Z');

// ─── Table ────────────────────────────────────────────────────────────────────
// 6 workers: wa=quick_lookup, wb=standard, wc=deep_reasoning, wd=rich_toolchain,
// we=standard, wf=quick_lookup.

const TABLE: ModelRouterPolicyRow[] = [
  { worker: 'wa', max_tier: 'quick_lookup',  max_score: 2, model: 'ma' },
  { worker: 'wb', max_tier: 'standard',       max_score: 3, model: 'mb' },
  { worker: 'wc', max_tier: 'deep_reasoning',  max_score: 5, model: 'mc' },
  { worker: 'wd', max_tier: 'rich_toolchain',  max_score: 5, model: 'md' },
  { worker: 'we', max_tier: 'standard',        max_score: 5, model: 'me' },
  { worker: 'wf', max_tier: 'quick_lookup',    max_score: 5, model: 'mf' },
];

const WORKER_NAMES = TABLE.map((r) => r.worker);

function baseConfig(over: Partial<ModelRouterConfig> = {}): ModelRouterConfig {
  return {
    table: TABLE,
    shadow_path: join(home, 'shadow.jsonl'),
    sticky: true,
    ...over,
  } as ModelRouterConfig;
}

// baseInput accepts WP-RP9 seam keys (fleet, shadowSink, candidates, union,
// currentInflight) — not present on RouteTurnInput pre-edit.
function baseInput(over: Partial<RouteTurnInput> & Record<string, unknown> = {}): RouteTurnInput {
  return {
    topicKey: '-1001234567890_5001',
    store: 'telegram',
    threadId: '5001',
    conversationKey: '-1001234567890_5001',
    text: 'a routing question',
    textSource: 'turn-text',
    pinPresent: false,
    baselineWorker: 'wa',
    config: baseConfig(),
    workerNames: WORKER_NAMES,
    now: NOW,
    availability: async () => true,
    readContext: () => undefined,
    readEffortHistory: () => [],
    ...over,
  } as unknown as RouteTurnInput;
}

// ─── extAsk helper ────────────────────────────────────────────────────────────
// The `extra` type is widened below with `targets` fields used in placement
// answers — pre-edit these keys are not in the TypeSafe answer types.
// Every extra answer is stamped with `type: 'choice'` (the classifier's parser
// gate — `chainAns.type === 'choice'`, `swAns.type === 'choice'`) unless the
// answer declares its own type. Without that stamp the chain probabilities are
// parsed away and EVERY fixture silently runs on the rank-order chain.
function extAsk(
  extra: Record<string, unknown> = {},
): (req: TypeSafeRequest, opts: AskOptions) => Promise<TypeSafeResult> {
  return async (): Promise<TypeSafeResult> => {
    const answers: Record<string, TypeSafeAnswer> = {
      tier: { type: 'choice', choice: 'standard', probabilities: {}, confidence: 0.9 },
      score: { type: 'choice', choice: '3', probabilities: {}, confidence: 0.9 },
      ...Object.fromEntries(
        Object.entries(extra).map(([id, a]) => [
          id,
          { type: 'choice', ...(a as Record<string, unknown>) } as TypeSafeAnswer,
        ]),
      ),
    };
    return { ok: true, answers, usage: { inputTokens: 10, outputTokens: 5 }, latencyMs: 1, status: 200, retries: 0 };
  };
}

// ─── shadowSink collector ─────────────────────────────────────────────────────
interface SinkEntry {
  record: ShadowRecord;
}
function makeSink(): { sink: (rec: ShadowRecord) => void; entries: () => SinkEntry[]; last: () => ShadowRecord | undefined } {
  const entries: SinkEntry[] = [];
  return {
    sink: (rec: ShadowRecord) => {
      entries.push({ record: rec });
    },
    entries: () => entries,
    last: () => entries[entries.length - 1]?.record,
  };
}

// ─── fleet stub ──────────────────────────────────────────────────────────────
function fleetStub(
  headroom: Record<string, number | 'unknown'> = {},
  profiles = shippedOnlyProfiles(),
): { atMs: number; headroom: Map<string, number | 'unknown'>; profiles: MergedProfiles } {
  return {
    atMs: NOW.getTime(),
    headroom: new Map(Object.entries(headroom)),
    profiles,
  };
}

// A profiles layer whose numbers are pinned here, so a scored-order assertion
// is hand-computable instead of depending on whatever the shipped table ships.
// standard-tier fit = mean of the PRESENT values among coding/agentic/reasoning/
// writing/research: wb = 0.9, wc = 0.2 (only reasoning present), rest = 0.5.
function pinnedProfiles(): MergedProfiles {
  return {
    lookup: (worker: string) => {
      if (worker === 'wb') {
        return { strengths: { coding: 0.9, agentic: 0.9, reasoning: 0.9, writing: 0.9, research: 0.9 } };
      }
      if (worker === 'wc') return { strengths: { reasoning: 0.2 } };
      return { strengths: {} };
    },
  };
}

// ─── scoring config helper ───────────────────────────────────────────────────
function scoringCfg(
  extra: Record<string, unknown> = {},
): ModelRouterConfig['scoring'] {
  return {
    weights: { fit: 0.25, p: 0.35, headroom: 0.15, rank: 0.25 },
    min_headroom: { default: 0.1 },
    unknown_headroom: 0.5,
    prefer: [],
    ...extra,
  } as ModelRouterConfig['scoring'];
}

// ─── shadow line helpers ──────────────────────────────────────────────────────
function lastShadowLine(): ShadowRecord | undefined {
  const p = join(home, 'shadow.jsonl');
  if (!existsSync(p)) return undefined;
  const lines = readFileSync(p, 'utf8').trim().split('\n');
  if (lines.length === 0) return undefined;
  return JSON.parse(lines[lines.length - 1]) as ShadowRecord;
}

// ─── deep equal ──────────────────────────────────────────────────────────────
function deepEqual(a: unknown, b: unknown): boolean {
  return JSON.stringify(a) === JSON.stringify(b);
}

// ══════════════════════════════════════════════════════════════════════════════
// SR1 — scoring block absent: scoring still runs live (defaults); shadowSink receives record
// ══════════════════════════════════════════════════════════════════════════════
describe('SR1 — scoring absent (no scoring block)', () => {
  it('a config with no scoring block still scores live (fleet seam called once) and matches the file-sink run', async () => {
    const sink = makeSink();
    let fleetCalls = 0;
    const noScoreInput = baseInput({
      config: baseConfig(),
      ask: extAsk({ chain: { choice: 'wb', probabilities: { wb: 0.7, wc: 0.2, wa: 0.1 } } }),
      // WP-RP9 seam fields — ignored pre-edit, consumed post-edit:
      shadowSink: sink.sink,
      fleet: async () => { fleetCalls++; throw new Error('fleet unreadable'); },
    });

    const result = await routeTurn(noScoreInput);
    assert.equal(result.outcome, 'routed');

    const sinkLast = sink.last();
    // Post-edit: sinkLast is defined (shadowSink receives record).
    // Pre-edit: sinkLast is undefined (shadowSink ignored, file used).
    assert.ok(sinkLast, 'shadowSink must receive the shadow record');
    assert.equal(fleetCalls, 1, 'the fleet seam is always read; a throw degrades to unknown headroom');
    assert.equal(sinkLast!.scoring, 'live', 'no scoring block => defaults, scoring live');

    // Run with NO scoring block, writing to temp shadow file
    const fileInput = baseInput({
      config: baseConfig(),
      ask: extAsk({ chain: { choice: 'wb', probabilities: { wb: 0.7, wc: 0.2, wa: 0.1 } } }),
    });
    const fileResult = await routeTurn(fileInput);
    const fileRec = lastShadowLine();
    assert.ok(fileRec, 'file shadow line must be written');

    assert.equal(result.outcome, fileResult.outcome);
    assert.ok(deepEqual(result.chain, fileResult.chain));
    assert.ok(deepEqual(result.chosen, fileResult.chosen));
    assert.equal(result.reason, fileResult.reason);
  });
});

// ══════════════════════════════════════════════════════════════════════════════
// SR2 — live scoring with chainP favouring wb → wb chosen, scoring fields present
// ══════════════════════════════════════════════════════════════════════════════
describe('SR2 — scoring live, chainP favours wb, wb chosen', () => {
  it('orders chain by score and records scoring fields', async () => {
    const sink = makeSink();
    const cfg = baseConfig({ scoring: scoringCfg() });
    const inp = baseInput({
      config: cfg,
      ask: extAsk({
        chain: { choice: 'wb', probabilities: { wb: 0.6, wc: 0.4, wa: 0.0 } },
      }),
      shadowSink: sink.sink,
      fleet: async () => fleetStub(
        { wa: 'unknown', wb: 'unknown', wc: 'unknown', wd: 'unknown', we: 'unknown', wf: 'unknown' },
        pinnedProfiles(),
      ),
    });

    const result = await routeTurn(inp);
    assert.equal(result.outcome, 'routed');

    const rec = sink.last();
    assert.ok(rec, 'shadowSink must receive the scoring record');

    const rAny = rec as ShadowRecord & Record<string, unknown>;
    assert.equal(rAny.scoring, 'live');
    const scores = rAny.scores as Array<{ worker: string; s: number }> | undefined;
    assert.ok(Array.isArray(scores), 'scores must be present');
    assert.ok(scores!.length > 0, 'scores must be non-empty');

    // Hand-computed, default weights fit .25 / p .35 / headroom .15 / rank .25,
    // N = 6 table rows, h = unknownHeadroom 0.5 for every worker:
    //   wb: .25·0.9 + .35·0.6 + .15·0.5 + .25·(5/6) = 0.225 + 0.21 + 0.075 + 0.20833… = 0.71833…
    //   wc: .25·0.2 + .35·0.4 + .15·0.5 + .25·(4/6) = 0.05  + 0.14 + 0.075 + 0.16666… = 0.43166…
    //   wd: .25·0.5 + 0      + .15·0.5 + .25·(3/6) = 0.125           + 0.075 + 0.125    = 0.325
    //   we: .25·0.5 + 0      + .15·0.5 + .25·(2/6) = 0.125           + 0.075 + 0.08333… = 0.28333…
    // `scores` is rounded to 3 decimals on the record.
    assert.equal(scores![0].worker, 'wb', 'top-scored worker must be wb (fit and chainP favour it)');
    assert.ok(Math.abs(scores![0].s - 0.718) < 1e-9, `wb s must be 0.718 (3dp); got ${scores![0].s}`);
    const byWorker = new Map(scores!.map((e) => [e.worker, e.s]));
    // RC3: wc's profile fit is 0.2, below the 0.35 default min-fit floor, so it
    // is NOT a candidate and must be absent from the recorded scores entirely
    // (the 0.432 pre-floor expectation is re-pinned as absence — operator/
    // orchestrator ruling 2026-11-11; the below-neutral s formula stays covered
    // by SC3 at unit level).
    assert.equal(byWorker.get('wc'), undefined, 'wc is below the 0.35 default min-fit floor and must be absent from scores');
    assert.ok(Math.abs(byWorker.get('wd')! - 0.325) < 1e-9, `wd s must be 0.325; got ${byWorker.get('wd')}`);
    assert.ok(Math.abs(byWorker.get('we')! - 0.283) < 1e-9, `we s must be 0.283; got ${byWorker.get('we')}`);
    assert.equal(result.chosen?.worker, 'wb');
  });
});

// ══════════════════════════════════════════════════════════════════════════════
// SR3 — live, wa headroom 0.05 < min_headroom 0.1, wa incumbent → demoted
// Scenario per SPEC §4.12 SR3: wa is the incumbent AND satisfying, so the need
// is quick_lookup/2 (wa = quick_lookup, max_score 2). Under a standard/3 need wa
// cannot satisfy at all and the break would be `unsatisfiable`, which is a
// different (and already-shipped) escape.
// ══════════════════════════════════════════════════════════════════════════════
describe('SR3 — live, low headroom demotes incumbent wa', () => {
  it('breaks sticky keep and records headroomDemoted', async () => {
    const cfg = baseConfig({ scoring: scoringCfg() });
    const inp = baseInput({
      config: cfg,
      now: NOW,
      baselineWorker: 'wa',
      incumbentWorker: 'wa',
      ask: extAsk({
        // wa must satisfy: quick_lookup tier, score 2.
        tier: { type: 'choice', choice: 'quick_lookup', probabilities: {}, confidence: 0.9 },
        score: { type: 'choice', choice: '2', probabilities: {}, confidence: 0.9 },
        chain: { choice: 'wa', probabilities: { wa: 0.9, wb: 0.1 } },
      }),
      fleet: async () => fleetStub(
        { wa: 0.05, wb: 'unknown', wc: 'unknown', wd: 'unknown', we: 'unknown', wf: 'unknown' },
      ),
    });

    const result = await routeTurn(inp);
    assert.equal(result.outcome, 'routed');

    const rec = lastShadowLine();
    assert.ok(rec, 'shadow line must be written');

    const rAny = rec as ShadowRecord & Record<string, unknown>;
    // low-headroom demotion breaks sticky keep with peak-zai-last
    assert.equal(rAny.sticky, false, 'sticky must be false (low-headroom demotion)');
    assert.equal(rAny.stickBreakReason, 'peak-zai-last', 'break reason must be peak-zai-last');

    // SPEC SR3: wa is demoted, so it must sort LAST in the chain.
    const chain = result.chain ?? [];
    assert.ok(chain.length > 1, 'chain must hold more than the demoted worker');
    assert.equal(chain[chain.length - 1].worker, 'wa', 'wa must be last in chain');

    const hd = rAny.headroomDemoted as string[] | undefined;
    assert.ok(Array.isArray(hd), 'headroomDemoted must be present');
    assert.ok(hd!.includes('wa'), 'wa must be in headroomDemoted');
  });
});

// ══════════════════════════════════════════════════════════════════════════════
// SR5 — fleet stub throws, live: routes with shipped profiles + unknown headroom
// ══════════════════════════════════════════════════════════════════════════════
describe('SR5 — fleet stub throws in live mode, no fail-open', () => {
  it('routes with shipped profiles and unknown headroom; no fail-open', async () => {
    const cfg = baseConfig({ scoring: scoringCfg() });
    const inp = baseInput({
      config: cfg,
      ask: extAsk({ chain: { choice: 'wd', probabilities: { wd: 0.5, we: 0.3, wf: 0.2 } } }),
      fleet: async () => { throw new Error('quota read failed'); },
    });

    const result = await routeTurn(inp);
    assert.equal(result.outcome, 'routed', 'must not fail-open on fleet error');
    assert.ok(result.chosen, 'chosen must be set');

    const rec = lastShadowLine();
    assert.ok(rec, 'shadow line must be written');
    assert.equal((rec as ShadowRecord & Record<string, unknown>).scoring, 'live');

    const hr = (rec as ShadowRecord & Record<string, unknown>).headroom as Record<string, number | string> | undefined;
    assert.ok(hr, 'headroom must be present');
    for (const [, v] of Object.entries(hr!)) {
      assert.equal(v, 'unknown', 'headroom must be unknown when fleet throws');
    }
  });
});

// ══════════════════════════════════════════════════════════════════════════════
// SR6 — requirement 3: placement/union/steerWait deep-equal, default vs explicit scoring config
// ══════════════════════════════════════════════════════════════════════════════
describe('SR6 — requirement 3: placement/union unchanged by an explicit scoring block', () => {
  it('placement and steerWait are deep-equal between default and explicit scoring config', async () => {
    const placementAnswer = {
      choice: 'split2',
      targets: ['vi-0123456789ab', 'vi-0123456789ac'],
    };

    const askOff = extAsk({
      placement: placementAnswer,
      union: { choice: 'split2', targets: ['convA', 'convB'] },
      steer_wait: { choice: 'wait' },
      chain: { choice: 'we', probabilities: { we: 0.6, wf: 0.4 } },
    });

    const offResult = await routeTurn(baseInput({
      config: baseConfig(),
      ask: askOff,
      candidates: [
        { id: 'vi-0123456789ab', goal: 'first part', status: 'pending', inflight: false },
        { id: 'vi-0123456789ac', goal: 'second part', status: 'pending', inflight: false },
      ],
      union: { conversations: [{ id: 'convA', goal: 'conv', status: 'active', inflight: false }], areas: [{ id: 'area1', name: 'Area 1' }], hasOrigin: false },
      currentInflight: [],
    }));

    const askLive = extAsk({
      placement: placementAnswer,
      union: { choice: 'split2', targets: ['convA', 'convB'] },
      steer_wait: { choice: 'wait' },
      chain: { choice: 'we', probabilities: { we: 0.6, wf: 0.4 } },
    });

    const liveResult = await routeTurn(baseInput({
      config: baseConfig({ scoring: scoringCfg() }),
      ask: askLive,
      fleet: async () => fleetStub(),
      candidates: [
        { id: 'vi-0123456789ab', goal: 'first part', status: 'pending', inflight: false },
        { id: 'vi-0123456789ac', goal: 'second part', status: 'pending', inflight: false },
      ],
      union: { conversations: [{ id: 'convA', goal: 'conv', status: 'active', inflight: false }], areas: [{ id: 'area1', name: 'Area 1' }], hasOrigin: false },
      currentInflight: [],
    }));

    assert.ok(deepEqual(offResult.placement, liveResult.placement), 'placement must be identical default vs explicit scoring');
    assert.ok(deepEqual(offResult.steerWait, liveResult.steerWait), 'steerWait must be identical default vs explicit scoring');
    assert.ok(deepEqual(offResult.union, liveResult.union), 'union must be identical default vs explicit scoring');
  });
});

// ══════════════════════════════════════════════════════════════════════════════
// SR7 — maximal record: 8 workers, live, union placement, steerWait, line < 1500
// ══════════════════════════════════════════════════════════════════════════════
describe('SR7 — maximal shadow record stays under 1500 chars', () => {
  it('serializes a full record under 1500 chars', async () => {
    const bigTable: ModelRouterPolicyRow[] = [
      ...TABLE,
      { worker: 'wg', max_tier: 'standard', max_score: 5, model: 'mg' },
      { worker: 'wh', max_tier: 'quick_lookup', max_score: 5, model: 'mh' },
    ];
    const bigWorkers = bigTable.map((r) => r.worker);

    const cfg = baseConfig({
      table: bigTable,
      scoring: scoringCfg(),
    });

    const askFn = extAsk({
      placement: { choice: 'other', targets: ['vi-000000000001'] },
      union: { choice: 'new', targets: ['newArea'] },
      steer_wait: { choice: 'steer' },
      chain: { choice: 'wc', probabilities: { wc: 0.4, wd: 0.3, we: 0.3 } },
    });

    const sink = makeSink();
    const inp = baseInput({
      config: cfg,
      workerNames: bigWorkers,
      ask: askFn,
      shadowSink: sink.sink,
      fleet: async () => fleetStub(),
    });

    const result = await routeTurn(inp);
    assert.equal(result.outcome, 'routed');

    const lastRec = sink.last();
    assert.ok(lastRec, 'sink record must be present');

    const serialized = JSON.stringify(lastRec);
    assert.ok(serialized.length < 1500, `shadow record must be <1500 chars; got ${serialized.length}`);
  });
});

// ══════════════════════════════════════════════════════════════════════════════
// SR8 — shadowSink given: no file appended at shadow_path
// ══════════════════════════════════════════════════════════════════════════════
describe('SR8 — shadowSink captures records; no file written', () => {
  it('appends zero bytes to shadow_path when shadowSink is given', async () => {
    const sink = makeSink();
    const cfg = baseConfig({ scoring: scoringCfg() });
    const inp = baseInput({
      config: cfg,
      ask: extAsk({ chain: { choice: 'wb', probabilities: { wb: 0.5, wc: 0.5 } } }),
      shadowSink: sink.sink,
      fleet: async () => fleetStub(),
    });

    await routeTurn(inp);

    const p = join(home, 'shadow.jsonl');
    assert.ok(!existsSync(p), 'shadow file must NOT be created when shadowSink is given');
    assert.ok(sink.entries().length > 0, 'sink must have captured at least one record');
  });

  // The routed path is not the only shadow writer: routeTurn's catch path
  // writes a second fail-open line on an internal fault. It must honour the
  // sink too, otherwise a fault is the one event that still appends to the real
  // shadow file. The fault is forced with a config getter that throws on the
  // SECOND effort_projection read (buildDispatchHops, then projectEffort) —
  // neither reader is on the catch path, so the throw always lands there.
  it('routes the catch-path error line to the sink and writes no file', async () => {
    const sink = makeSink();
    const cfg = baseConfig({ scoring: scoringCfg() });
    let reads = 0;
    Object.defineProperty(cfg, 'effort_projection', {
      get() {
        reads += 1;
        if (reads > 1) throw new Error('forced post-resolve fault');
        return undefined;
      },
      enumerable: true,
      configurable: true,
    });
    const inp = baseInput({
      config: cfg,
      ask: extAsk({ chain: { choice: 'wb', probabilities: { wb: 0.5, wc: 0.5 } } }),
      shadowSink: sink.sink,
      fleet: async () => fleetStub(),
    });

    const result = await routeTurn(inp);
    assert.equal(result.outcome, 'fail-open', 'the forced fault must fail open');
    assert.equal(result.reason, 'error');

    const rec = sink.last();
    assert.ok(rec, 'the catch-path line must reach the sink');
    assert.equal(rec!.reason, 'error');
    assert.ok(!existsSync(join(home, 'shadow.jsonl')), 'shadow file must NOT be created on the catch path');
  });
});

// ══════════════════════════════════════════════════════════════════════════════
// SR9 — sticky keep vs the min-fit floor (incident 2026-11-29): live scoring's
// fit floor dropped the sticky incumbent from `orderedRows`, so chain/hops lost
// it while `chosen` stayed the incumbent and dispatch (built from chain/hops,
// never chosen) ran a different worker. The keep must re-insert it at the head.
// ══════════════════════════════════════════════════════════════════════════════
describe('SR9 — sticky keep vs the min-fit floor', () => {
  it('sticky keep re-inserts an incumbent the scoring floor dropped', async () => {
    const sink = makeSink();
    const cfg = baseConfig({ scoring: scoringCfg() });
    const inp = baseInput({
      config: cfg,
      baselineWorker: 'wc',
      incumbentWorker: 'wc',
      ask: extAsk({
        chain: { choice: 'wb', probabilities: { wb: 0.6, wc: 0.4 } },
      }),
      shadowSink: sink.sink,
      fleet: async () => fleetStub(
        { wa: 'unknown', wb: 'unknown', wc: 'unknown', wd: 'unknown', we: 'unknown', wf: 'unknown' },
        pinnedProfiles(),
      ),
    });

    const result = await routeTurn(inp);
    assert.equal(result.outcome, 'routed');

    const chain = result.chain ?? [];
    const hops = result.hops ?? [];

    // wc's standard-tier fit is 0.2 (pinnedProfiles: only reasoning present),
    // below the 0.35 default min-fit floor, so deterministicJudge drops it
    // from the scored order — yet the sticky keep still names it chosen AND
    // re-inserts it at the chain head.
    assert.equal(result.chosen?.worker, 'wc', 'sticky keep must keep wc as chosen');
    assert.ok(chain.length > 0, 'chain must be populated');
    assert.ok(deepEqual(chain[0], { worker: 'wc', p: 0.4 }),
      'chain head must be the floor-dropped incumbent, carrying its chainP p');
    assert.equal(hops[0]?.worker, 'wc', 'hops[0] must be exactly the chosen worker');

    // Nothing dropped: every tier-satisfying survivor follows the head in
    // scored order (hand-computed, weights .25/.35/.15/.25, h=0.5, N=6:
    // wb .718 > wd .325 > we .283; wa/wf are quick_lookup rows that cannot
    // serve a standard need at all — skipped before scoring, not dropped
    // here — and wc alone is floor-dropped, then re-inserted).
    assert.ok(deepEqual(
      chain.map((e) => e.worker),
      ['wc', 'wb', 'wd', 'we'],
    ), `chain must be incumbent-first then the scored survivors; got ${
      JSON.stringify(chain.map((e) => e.worker))}`);
    assert.equal(hops.length, chain.length, 'hops stay parallel to the chain');
  });
});
