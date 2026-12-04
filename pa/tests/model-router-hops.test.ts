// Per-hop dispatch tunables + constraint rules inside routeTurn
// (unified-routing-brain phase A, WP-A2, SPEC §4.3).
//
// Every case names the case it discriminates. The two marked KNOWN-BAD fail on
// the pre-change tree: H1 because `hops` did not exist on the result, H2
// because a ban rule had no effect inside the router at all (WP-A1 enforced
// rules at the pa dispatch seam only). H4 is the regression guard in the other
// direction: with NO explicit rules the chain must be byte-identical to what
// the pre-change code produced, or every untouched deployment changes behavior.

import { describe, it, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, readFileSync, existsSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { routeTurn } from '../src/lib/model-router/router.js';
import type { RouteTurnInput, RouteTurnResult } from '../src/lib/model-router/router.js';
import { buildDispatchHops, buildHopExtraArgs } from '../src/lib/model-router/dispatch-hops.js';
import type { ConstraintRule, EffortScore, ModelRouterConfig, WorkerConfig } from '../src/types.js';
import type { ModelCatalogFile } from '../src/lib/model-catalog.js';
import type { ModelPrefs } from '../src/model-prefs.js';
import { loadModelResolutionDeps } from '../src/lib/model-router/model-resolution.js';

let home = '';
beforeEach(() => {
  home = mkdtempSync(join(tmpdir(), 'mr-hops-'));
  process.env.PA_HOME = home;
});
afterEach(() => {
  try { rmSync(home, { recursive: true, force: true }); } catch { /* scratch */ }
  delete process.env.PA_HOME;
});

// A table with a worker on TWO rows, so "the FIRST row satisfying the need" is
// a real choice and not an accident of a one-row-per-worker fixture.
const TABLE = [
  { worker: 'agy', model: 'm-agy', max_tier: 'rich_toolchain' as const, max_score: 5 as const },
  { worker: 'codex', model: 'gpt-fast', max_tier: 'deep_reasoning' as const, max_score: 4 as const },
  { worker: 'codex', model: 'gpt-cheap', max_tier: 'quick_lookup' as const, max_score: 2 as const },
  { worker: 'zclaude', max_tier: 'rich_toolchain' as const, max_score: 5 as const },
];

// A rule window that is always open (D14): end_hour 24 is exclusive, so
// 0..24 covers every UTC hour including 23.
const ALWAYS = { days: [0, 1, 2, 3, 4, 5, 6], start_hour: 0, end_hour: 24 };
const rule = (worker: string, action: ConstraintRule['action']): ConstraintRule => ({
  workers: [worker],
  window: ALWAYS,
  action,
});

function shadowPath(name = 'shadow'): string {
  return join(home, `${name}.jsonl`);
}

function shadowLines(name = 'shadow'): any[] {
  const p = shadowPath(name);
  if (!existsSync(p)) return [];
  return readFileSync(p, 'utf8')
    .split('\n')
    .filter((l) => l.trim().length > 0)
    .map((l) => JSON.parse(l));
}

function askFor(
  tier: 'quick_lookup' | 'standard' | 'deep_reasoning' | 'rich_toolchain',
  score: EffortScore,
  chainP?: Record<string, number>,
) {
  return async () => ({
    ok: true as const,
    answers: {
      tier: { type: 'choice' as const, choice: tier, probabilities: {}, confidence: 0.9 },
      score: { type: 'choice' as const, choice: String(score), probabilities: {}, confidence: 0.8 },
      ...(chainP
        ? { chain: { type: 'choice' as const, choice: Object.keys(chainP)[0], probabilities: chainP, confidence: 0.7 } }
        : {}),
    },
    usage: { inputTokens: 1, outputTokens: 1 },
    latencyMs: 1,
    status: 200,
    retries: 0,
  });
}

function routerInput(
  over: Partial<RouteTurnInput>,
  config: Partial<ModelRouterConfig> = {},
): RouteTurnInput {
  return {
    topicKey: '-1001234567890_5001',
    store: 'telegram',
    threadId: '5001',
    conversationKey: 'conv-1',
    text: 'please do the thing',
    textSource: 'turn-text',
    pinPresent: false,
    baselineWorker: 'agy',
    workerNames: ['agy', 'codex', 'zclaude'],
    now: new Date('2026-09-29T00:00:00Z'),
    nowPeak: () => false,
    availability: async () => true,
    readContext: () => ({ priorTurns: [] }),
    readEffortHistory: () => [],
    ...over,
    config: {
      table: TABLE,
      zai_workers: ['zclaude'],
      shadow_path: shadowPath(),
      ...config,
    } as ModelRouterConfig,
  };
}

const chainOf = (r: RouteTurnResult): string[] => (r.chain ?? []).map((c) => c.worker);
// `chain` is per-ROW (a worker on two satisfying rows appears twice) — that is
// pre-existing behavior and the shadow record pins it. The hop array is
// per-WORKER, so this is the order a realizer's candidateOrder will use.
const distinctChain = (r: RouteTurnResult): string[] => Array.from(new Set(chainOf(r)));

// ---------------------------------------------------------------------------

describe('H1 — hops are one per distinct chain worker, in chain order, model from the FIRST satisfying row', () => {
  // KNOWN-BAD before this change: `result.hops` is undefined (the field did not
  // exist), so the deepEqual below fails on undefined, not on a wrong value.
  it('hops[0] is exactly chosen; each hop carries its own worker model + projected effort', async () => {
    const r = await routeTurn(
      routerInput({
        ask: askFor('quick_lookup', 2, { codex: 0.9, agy: 0.6, zclaude: 0.2 }),
      }),
    );
    assert.equal(r.outcome, 'routed');
    assert.deepEqual(r.chain, [
      { worker: 'codex', p: 0.9 },
      { worker: 'agy', p: 0.6 },
      { worker: 'codex', p: 0.9 },
      { worker: 'zclaude', p: 0.2 },
    ], 'the score drives the order (codex-fast 0.7025, agy 0.66, codex-cheap 0.64, zclaude 0.3325); the chain stays per-ROW');
    assert.deepEqual(
      r.hops,
      [
        { worker: 'codex', model: 'gpt-fast', effort: 'low' },
        { worker: 'agy', model: 'm-agy' },
        { worker: 'zclaude', effort: 'low' },
      ],
      'distinct workers in chain order; agy has no effort knob so it carries none',
    );
    // The invariant the realizers depend on: index 0 of the hop array IS the choice.
    assert.deepEqual(
      { worker: r.hops![0].worker, model: r.hops![0].model, effort: r.hops![0].effort },
      { worker: r.chosen!.worker, model: r.chosen!.model, effort: r.chosen!.effort },
    );
    assert.equal(r.chosen!.worker, 'codex');
    assert.equal(r.chosen!.model, 'gpt-fast', 'first SATISFYING row, not the first row for the worker');
  });

  it('a hop is a clean object: an absent model/effort is OMITTED, never set to undefined', async () => {
    const r = await routeTurn(routerInput({ ask: askFor('quick_lookup', 2, { zclaude: 0.9 }) }));
    const hop = r.hops!.find((h) => h.worker === 'zclaude')!;
    assert.deepEqual(Object.keys(hop), ['worker', 'effort'], 'zclaude declares no model on its row');
    assert.ok(!('model' in hop));
  });

  it('a repeated chain worker yields ONE hop, and it lands at the first position it appeared', () => {
    // The pure fold, so the dedup is pinned independently of the router.
    const hops = buildDispatchHops(
      ['codex', 'agy', 'codex'],
      TABLE,
      { tier: 'quick_lookup', score: 2 },
      2,
      undefined,
    );
    assert.deepEqual(hops.map((h) => h.worker), ['codex', 'agy']);
  });

  it('with no classified need, ANY row for the worker supplies the model', () => {
    const hops = buildDispatchHops(['codex'], TABLE, undefined, 2, undefined);
    assert.equal(hops[0].model, 'gpt-fast', 'first row of the worker, no envelope filter to apply');
  });

  it('a chain worker with NO satisfying row contributes no model rather than a wrong one', () => {
    // rich_toolchain / 5: neither codex row can serve it (deep_reasoning <
    // rich_toolchain, and max_score 4 < 5), so there is NO satisfying row —
    // a hop with no model is correct; borrowing the cheap row's would be a lie.
    const hops = buildDispatchHops(
      ['codex'],
      TABLE,
      { tier: 'rich_toolchain', score: 5 },
      5,
      undefined,
    );
    assert.equal(hops.length, 1);
    assert.ok(!('model' in hops[0]), 'no satisfying row -> no model key at all');
    assert.equal(hops[0].worker, 'codex');
  });
});

// ---------------------------------------------------------------------------

describe('H2 — an explicit ban rule removes the worker from the whole routing decision', () => {
  // KNOWN-BAD before this change: the router never read `cost_tier.rules`, so
  // agy stayed available, stayed in the chain and could still be chosen.
  it('a banned worker is absent from chain, hops and chosen — and is never even probed', async () => {
    const probed: string[] = [];
    const r = await routeTurn(
      routerInput(
        {
          ask: askFor('quick_lookup', 2, { agy: 0.95, codex: 0.5, zclaude: 0.2 }),
          availability: async (w: string) => {
            probed.push(w);
            return true;
          },
          costTier: { rules: [rule('agy', 'ban')] },
        },
      ),
    );
    assert.equal(r.outcome, 'routed');
    assert.ok(!probed.includes('agy'), 'a banned worker must not be probed at all — the seam is unavailable too');
    assert.ok(!chainOf(r).includes('agy'), 'absent from the chain');
    assert.ok(!r.hops!.some((h) => h.worker === 'agy'), 'absent from the hops');
    assert.notEqual(r.chosen!.worker, 'agy', 'and therefore not chosen');
    assert.deepEqual(distinctChain(r), ['codex', 'zclaude'], 'the rest of the chain is untouched');
  });

  it('banning the ONLY candidate fails open on nothing-available (no invented choice)', async () => {
    const r = await routeTurn(
      routerInput(
        {
          ask: askFor('quick_lookup', 2, { codex: 0.9 }),
          costTier: { rules: [rule('codex', 'ban')] },
        },
        { table: [TABLE[1], TABLE[2]] },
      ),
    );
    assert.equal(r.outcome, 'fail-open');
    assert.equal(r.reason, 'nothing-available');
    assert.equal(r.chosen, undefined);
  });

  it('a ban outranks the peak window: both active, the banned zai worker is still gone', async () => {
    const r = await routeTurn(
      routerInput(
        {
          ask: askFor('quick_lookup', 2, { zclaude: 0.9, agy: 0.5 }),
          costTier: {
            peak_window_utc: { days: [0, 1, 2, 3, 4, 5, 6], start_hour: 0, end_hour: 23 },
            rules: [rule('zclaude', 'ban')],
          },
        },
        {},
      ),
    );
    assert.equal(r.outcome, 'routed');
    assert.ok(!chainOf(r).includes('zclaude'), 'explicit rules replace the legacy zai demotion, they do not stack on it');
    assert.equal(r.chosen!.worker, 'agy');
  });
});

// ---------------------------------------------------------------------------

describe('H3 — an explicit demote moves its worker to the tail and breaks an incumbent keep', () => {
  it('a demoted incumbent with an available alternative records peak-zai-last and moves to the tail', async () => {
    const r = await routeTurn(
      routerInput({
        ask: askFor('quick_lookup', 2, { zclaude: 0.95, codex: 0.6, agy: 0.3 }),
        readContext: () => ({ priorTurns: [], incumbentWorker: 'zclaude' }),
        costTier: { rules: [rule('zclaude', 'demote')] },
      }),
    );
    assert.equal(r.outcome, 'routed');
    const line = shadowLines()[0];
    assert.equal(line.stickBreakReason, 'peak-zai-last', 'a demote breaks stickiness exactly like the peak window did');
    assert.equal(line.sticky, false);
    assert.deepEqual(distinctChain(r), ['codex', 'agy', 'zclaude'], 'demoted worker keeps its relative order, at the tail');
    assert.deepEqual(r.hops!.map((h) => h.worker), ['codex', 'agy', 'zclaude'], 'hops mirror the candidate order');
    assert.equal(r.chosen!.worker, 'codex');
  });

  it('a demoted incumbent whose alternative cannot SERVE still records the break, then resolve re-picks it', async () => {
    // The alternative row satisfies the need but is unavailable: the demote
    // policy rejected the keep (so the break is recorded and countable), then
    // normal resolve finds the incumbent again. A demote is not a ban.
    const r = await routeTurn(
      routerInput(
        {
          ask: askFor('quick_lookup', 2, { zclaude: 0.9, codex: 0.3 }),
          readContext: () => ({ priorTurns: [], incumbentWorker: 'zclaude' }),
          availability: async (w: string) => w !== 'codex',
          costTier: { rules: [rule('zclaude', 'demote')] },
        },
        { table: [TABLE[3], TABLE[1]] },
      ),
    );
    assert.equal(r.outcome, 'routed');
    assert.equal(shadowLines()[0].stickBreakReason, 'peak-zai-last');
    assert.equal(r.chosen!.worker, 'zclaude', 'resolve falls back to the only AVAILABLE candidate');
  });

  it('`rules: []` turns the demotion off entirely (explicit presence replaces the legacy rule)', async () => {
    const r = await routeTurn(
      routerInput(
        {
          ask: askFor('quick_lookup', 2, { zclaude: 0.95, codex: 0.3 }),
          nowPeak: () => true,
          costTier: { rules: [] },
        },
      ),
    );
    assert.deepEqual(distinctChain(r), ['zclaude', 'codex', 'agy'], 'an always-peak day with rules:[] keeps rank order — zai stays FIRST');
  });
});

// ---------------------------------------------------------------------------

describe('H4 — no explicit rules: the legacy peak demotion and the scored order (regression guard)', () => {
  it('nowPeak true, no rules — zai still groups last and the shadow chain keeps its pinned shape', async () => {
    const r = await routeTurn(
      routerInput({
        ask: askFor('quick_lookup', 2, { zclaude: 0.95, codex: 0.6, agy: 0.3 }),
        nowPeak: () => true,
      }),
    );
    assert.equal(r.outcome, 'routed');
    // Scores: codex-fast 0.5975, agy 0.555, codex-cheap 0.535; zclaude (0.595) is demoted to the tail by peak grouping.
    assert.deepEqual(r.chain, [
      { worker: 'codex', p: 0.6 },
      { worker: 'agy', p: 0.3 },
      { worker: 'codex', p: 0.6 },
      { worker: 'zclaude', p: 0.95 },
    ], 'the chain field itself is byte-identical: worker + p only, per row');
    // D8: hops are a PARALLEL array — the shadow record must NOT have grown them.
    const line = shadowLines()[0];
    assert.deepEqual(line.chain, [
      { worker: 'codex', p: 0.6 },
      { worker: 'agy', p: 0.3 },
      { worker: 'codex', p: 0.6 },
      { worker: 'zclaude', p: 0.95 },
    ]);
    assert.equal(line.hops, undefined, 'hops never ride the shadow record (D8)');
  });

  it('nowPeak false, no cost_tier at all — no grouping, rank order holds', async () => {
    const r = await routeTurn(
      routerInput({
        ask: askFor('quick_lookup', 2, { zclaude: 0.95, codex: 0.6, agy: 0.3 }),
        nowPeak: () => false,
      }),
    );
    // zclaude 0.595 sits inside the 0.02 tie band of codex-fast 0.5975; rank breaks the tie toward codex.
    assert.deepEqual(distinctChain(r), ['codex', 'zclaude', 'agy'], 'no peak -> scored order');
  });

  it('hops ride the ratcheted effort score, never the raw need', async () => {
    // Held at 5 from two prior applied-5 turns while the need is 2: the hop for
    // codex must carry score 5's effort ('high'), not score 2's ('low').
    const r = await routeTurn(
      routerInput({
        ask: askFor('quick_lookup', 2, { codex: 0.9 }),
        readEffortHistory: () => [{ score: 5, effortScore: 5 }, { score: 5, effortScore: 5 }],
      }),
    );
    assert.equal(shadowLines()[0].effortScore, 5);
    assert.equal(r.hops![0].effort, 'high', 'the held level projects; the raw need would have said low');
    assert.equal(r.chosen!.effort, 'high');
  });
});

// ---------------------------------------------------------------------------

describe('H5 — buildHopExtraArgs (hop -> command line)', () => {
  const codex: WorkerConfig = {
    name: 'codex',
    command: 'codex',
    args: [],
    check: 'codex --version',
    rate_limit_patterns: [],
    priority: 1,
    // Declares both knobs with NO default: nothing is emitted until an
    // override supplies a value, which is what makes the empty case assertable.
    tunables: {
      model: { args: ['--model', '{value}'] },
      effort: { args: ['--effort', '{value}'] },
    },
  } as WorkerConfig;

  it('a hop with model+effort becomes exactly those flags', () => {
    assert.deepEqual(
      buildHopExtraArgs(codex, { worker: 'codex', model: 'm2', effort: 'high' }),
      ['--model', 'm2', '--effort', 'high'],
    );
  });

  it('an undefined hop merges nothing -> undefined (byte-identical command line)', () => {
    assert.equal(buildHopExtraArgs(codex, undefined), undefined);
    assert.equal(buildHopExtraArgs(codex, { worker: 'codex' }), undefined);
  });

  it('baseArgs come FIRST — the hop is last-wins, never overwrites a resume flag', () => {
    assert.deepEqual(
      buildHopExtraArgs(codex, { worker: 'codex', model: 'm2' }, ['resume', 'abc']),
      ['resume', 'abc', '--model', 'm2'],
    );
  });

  it('a baseArgs-only call still returns the base args (nothing is dropped)', () => {
    assert.deepEqual(buildHopExtraArgs(codex, undefined, ['--yolo']), ['--yolo']);
  });

  it('a worker with no tunable declaration never grows a flag from a hop', () => {
    const agy = { ...codex, name: 'agy', tunables: undefined } as WorkerConfig;
    assert.equal(buildHopExtraArgs(agy, { worker: 'agy', model: 'm-agy', effort: 'high' }), undefined);
  });

  it('NO HOP is a no-op: a worker-level default is NOT projected (H5, orchestrator Gap 3)', () => {
    // The spec's literal expression `resolveTunableArgs(worker, {}, undefined)`
    // falls through to the worker's own `tunables.*.default`, which would make
    // a hop-less call grow a flag it was told not to grow. Dispatch resolves
    // worker defaults on its OWN path, so projecting them here applies them
    // twice. Hence the early return, not the literal expression.
    const withDefault = {
      ...codex,
      tunables: {
        model: { args: ['--model', '{value}'], default: 'gpt-5.4' },
        effort: { args: ['--effort', '{value}'] },
      },
    } as WorkerConfig;
    assert.equal(
      buildHopExtraArgs(withDefault, undefined),
      undefined,
      'no hop, no extra args — even when the worker declares a default',
    );
    assert.deepEqual(
      buildHopExtraArgs(withDefault, undefined, ['--yolo']),
      ['--yolo'],
      'base args are still returned untouched; only the tunable projection is skipped',
    );
    assert.deepEqual(
      buildHopExtraArgs(withDefault, { worker: 'codex', effort: 'max' }),
      ['--model', 'gpt-5.4', '--effort', 'max'],
      'a PRESENT hop still resolves the knobs it does not name (spec-pinned expression)',
    );
  });
});

// ---------------------------------------------------------------------------

describe('H6 — the resolution seam overrides the table model column (SPEC 2026-10-29 WP1)', () => {
  const catalog: ModelCatalogFile = {
    version: 1,
    generatedAt: '2026-10-29T00:00:00Z',
    workers: {
      zclaude: {
        live: ['glm-5.3', 'glm-5.3[1m]', 'glm-5.3-flash'],
        source: 'test',
        probed: true,
        default: 'glm-5.3',
        aliases: ['glm-5.3[1m]'],
      },
    },
    deprecated: {},
  };
  // Table row deliberately carries a STALE model; the seam must ignore it.
  const table = [{ worker: 'zclaude', model: 'row-stale', max_tier: 'rich_toolchain' as const, max_score: 5 as const }];

  it('hop.model and chosen.model come from the catalog seam, not the stale table row', async () => {
    writeFileSync(join(home, 'model-catalog.json'), JSON.stringify(catalog));
    const r = await routeTurn(routerInput({ ask: askFor('quick_lookup', 2, { zclaude: 1 }) }, { table }));
    assert.equal(r.outcome, 'routed');
    assert.equal(r.hops![0].worker, 'zclaude');
    assert.equal(r.hops![0].model, 'glm-5.3-flash', 'speed tier picks the fast variant over the stale row model');
    assert.equal(r.chosen!.model, 'glm-5.3-flash', 'chosen matches hops[0] (the invariant)');
    assert.equal(r.chosen!.worker, 'zclaude');
  });

  it('an all-disabled worker is skipped before the availability probe and the suffix lands on the reason', async () => {
    const prefs: ModelPrefs = {
      cli: {},
      model: {
        'zclaude/glm-5.3': false,
        'zclaude/glm-5.3[1m]': false,
        'zclaude/glm-5.3-flash': false,
      },
    };
    writeFileSync(join(home, 'model-catalog.json'), JSON.stringify(catalog));
    writeFileSync(join(home, 'model-prefs.json'), JSON.stringify(prefs));
    const probed: string[] = [];
    const r = await routeTurn(
      routerInput(
        {
          ask: askFor('quick_lookup', 2, { zclaude: 1 }),
          availability: async (w: string) => {
            probed.push(w);
            return true;
          },
        },
        { table },
      ),
    );
    assert.equal(r.outcome, 'fail-open', 'zclaude all-disabled => nothing routes');
    assert.equal(r.chosen, undefined);
    assert.equal(r.reason, 'nothing-available+models-disabled', 'suffix appended only when an allDisabled skip occurred');
    assert.ok(!probed.includes('zclaude'), 'the all-disabled worker was skipped BEFORE the availability probe');
  });
});

describe('H7 — no catalog (deps absent) is the byte-identical compat pin', () => {
  // buildDispatchHops WITHOUT deps => R0 => the table row model (today's behavior),
  // proving the seam is inert for any deployment with no model-catalog.json.
  const table = [{ worker: 'zclaude', model: 'row-model', max_tier: 'rich_toolchain' as const, max_score: 5 as const }];
  it('hop.model === row.model when deps is absent', () => {
    const hops = buildDispatchHops(['zclaude'], table, { tier: 'rich_toolchain', score: 5 }, 5, undefined);
    assert.equal(hops[0].model, 'row-model', 'no deps => R0 => table row model (byte-identical to pre-change)');
  });
});

describe('H8 — session --model beats the seam; no second --model flag (SPEC 2026-10-29 §1)', () => {
  const codex: WorkerConfig = {
    name: 'codex',
    command: 'codex',
    args: [],
    check: 'codex --version',
    rate_limit_patterns: [],
    priority: 1,
    tunables: {
      model: { args: ['--model', '{value}'] },
      effort: { args: ['--effort', '{value}'] },
    },
  } as WorkerConfig;

  it('a hop-less call preserves the session --model with no second flag', () => {
    assert.deepEqual(buildHopExtraArgs(codex, undefined, ['--model', 'X']), ['--model', 'X']);
  });

  it('a hop carrying a model is dropped when baseArgs already carries --model', () => {
    assert.deepEqual(
      buildHopExtraArgs(codex, { worker: 'codex', model: 'seam-model', effort: 'high' }, ['--model', 'session-X']),
      ['--model', 'session-X', '--effort', 'high'],
    );
  });

  it('the --model= token form suppresses the hop model too', () => {
    assert.deepEqual(
      buildHopExtraArgs(codex, { worker: 'codex', model: 'seam-model' }, ['--model=session-Y']),
      ['--model=session-Y'],
    );
  });
});

// ---------------------------------------------------------------------------

// WP-B (2026-11-04 incident): the operator's CLI-level Model Settings toggle
// (`model-prefs.json` `cli.<name>: false`) must gate the router's step-4
// availability exactly like a ban — skipped BEFORE the probe, never chosen,
// never in the chain. The CLI gate is SEPARATE from (and earlier than) the
// MODEL-level allDisabled seam: the no-catalog fixture here proves the gate
// fires with resolveHopModel at R0 (allDisabled false). Known-bad on the
// pre-fix tree: claude was chosen and the dispatch went nowhere.
describe('WP-B — the CLI-level toggle gates the router (2026-11-04 incident)', () => {
  // claude is the ONLY row, so the pre-fix router resolves chosen.worker 'claude'.
  const claudeOnlyTable = [
    { worker: 'claude', max_tier: 'rich_toolchain' as const, max_score: 5 as const },
  ];

  it('a cli-disabled worker is skipped before the availability probe; the reason carries +cli-disabled', async () => {
    writeFileSync(join(home, 'model-prefs.json'), JSON.stringify({ cli: { claude: false }, model: {} }));
    const probed: string[] = [];
    const r = await routeTurn(
      routerInput(
        {
          ask: askFor('quick_lookup', 2, { claude: 1 }),
          availability: async (w: string) => {
            probed.push(w);
            return true;
          },
        },
        { table: claudeOnlyTable },
      ),
    );
    assert.equal(r.outcome, 'fail-open', 'a cli-disabled only candidate must fail open, never be chosen');
    assert.equal(r.chosen, undefined);
    assert.equal(r.reason, 'nothing-available+cli-disabled');
    assert.ok(!probed.includes('claude'), 'the cli-disabled worker was skipped BEFORE the availability probe');
  });

  it('a cli-disabled worker never enters the chain even when another row satisfies', async () => {
    writeFileSync(join(home, 'model-prefs.json'), JSON.stringify({ cli: { claude: false }, model: {} }));
    const table = [
      { worker: 'claude', max_tier: 'rich_toolchain' as const, max_score: 5 as const },
      { worker: 'codex', max_tier: 'rich_toolchain' as const, max_score: 5 as const },
    ];
    const r = await routeTurn(
      routerInput({ ask: askFor('quick_lookup', 2, { claude: 1 }) }, { table }),
    );
    assert.equal(r.outcome, 'routed');
    assert.equal(r.chosen!.worker, 'codex', 'the cli-disabled worker is never chosen');
    assert.ok(!chainOf(r).includes('claude'), 'the cli-disabled worker never enters the chain');
  });

  it('cli-disabled AND models-disabled workers list BOTH markers', async () => {
    // claude: cli off. zclaude: cli on but every live model prefs-disabled
    // (catalog entry => the MODEL-level allDisabled arm, not the CLI gate).
    writeFileSync(
      join(home, 'model-catalog.json'),
      JSON.stringify({
        version: 1,
        generatedAt: '2026-11-04T00:00:00Z',
        workers: {
          zclaude: {
            live: ['glm-5.3', 'glm-5.3-flash'],
            source: 'test',
            probed: true,
            default: 'glm-5.3',
            aliases: [],
          },
        },
        deprecated: {},
      }),
    );
    writeFileSync(
      join(home, 'model-prefs.json'),
      JSON.stringify({
        cli: { claude: false },
        model: { 'zclaude/glm-5.3': false, 'zclaude/glm-5.3-flash': false },
      }),
    );
    const table = [
      { worker: 'claude', max_tier: 'rich_toolchain' as const, max_score: 5 as const },
      { worker: 'zclaude', max_tier: 'rich_toolchain' as const, max_score: 5 as const },
    ];
    const r = await routeTurn(routerInput({ ask: askFor('quick_lookup', 2) }, { table }));
    assert.equal(r.outcome, 'fail-open');
    assert.equal(r.reason, 'nothing-available+cli-disabled+models-disabled', 'both skip reasons are countable');
  });

  it('no cli:false entries — byte-identical: claude routes, reason carries no cli marker', async () => {
    const r = await routeTurn(
      routerInput({ ask: askFor('quick_lookup', 2, { claude: 1 }) }, { table: claudeOnlyTable }),
    );
    assert.equal(r.outcome, 'routed');
    assert.equal(r.chosen!.worker, 'claude');
    assert.equal(r.reason, 'table-rank', 'the dominant no-toggle case does not shift');
  });
});
