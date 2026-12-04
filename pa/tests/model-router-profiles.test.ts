// Profile store and shipped layer tests (routing-policy-as-prose WP-RP3, SPEC
// §2.9 + §4.6 PR1-PR7). PR1 is table-driven over a FROZEN copy of the
// 2026-09-18 MODEL_METADATA tags written into this test — the shipped layer is
// transcribed by the §2.9 rule and the test re-derives the expected strengths
// independently. Tests never touch live state: the store tests run in a temp
// PA_HOME.

import { describe, it, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  STRENGTH_KEYS,
  mergeProfiles,
  readProfileStore,
  writeProfileStore,
  shippedOnlyProfiles,
  profileStorePath,
  profileSummaryLines,
  resolveShippedModelId,
  type ProfileStoreFile,
} from '../src/lib/model-router/profiles.js';
import type { ModelCapabilitiesFile } from '../src/lib/model-capabilities.js';
import { validateTable, type CostBasis } from '../src/lib/model-router/metadata.js';
import { SHIPPED_PROFILES } from '../src/lib/model-router/profiles-shipped.js';
import type { StrengthKey } from '../src/lib/model-router/profiles-shipped.js';
import { workersForModel, catalogStatus, type ModelCatalogFile } from '../src/lib/model-catalog.js';

// §1 fixtures: worker names wa/wb, model ids ma/mb; NOW fixed, never Date.now().
const NOW = new Date('2026-01-07T07:00:00Z').getTime();
const DAY_MS = 86_400_000;

// FROZEN copy of the pre-wave MODEL_METADATA table (2026-09-18, metadata.ts as
// of HEAD 1a18d40): [worker, model, strength tags, latency, quotaBurn, cost basis].
const FROZEN: Array<[string, string, string[], 'fast' | 'medium' | 'slow', 'light' | 'heavy', 'quota' | 'subscription']> = [
  ['zclaude', 'glm-5.3', ['deep-reasoning', 'agentic-long-horizon'], 'medium', 'heavy', 'quota'],
  ['zclaude', 'glm-5.3[1m]', ['deep-reasoning', 'agentic-long-horizon'], 'medium', 'heavy', 'quota'],
  ['zclaude', 'glm-4.7', ['agentic-long-horizon'], 'medium', 'light', 'quota'],
  ['zclaude', 'glm-5-turbo', ['quick-lookup'], 'fast', 'light', 'quota'],
  ['agy', 'gemini-3.8-flash-high', ['deep-reasoning'], 'medium', 'heavy', 'quota'],
  ['agy', 'gemini-3.8-flash-medium', ['agentic-long-horizon'], 'medium', 'light', 'quota'],
  ['agy', 'gemini-3.8-flash-low', ['quick-lookup'], 'fast', 'light', 'quota'],
  ['agy', 'gemini-3.7-flash-high', ['deep-reasoning'], 'medium', 'heavy', 'quota'],
  ['agy', 'gemini-3.7-flash-medium', ['agentic-long-horizon'], 'medium', 'light', 'quota'],
  ['agy', 'gemini-3.7-flash-low', ['quick-lookup'], 'fast', 'light', 'quota'],
  ['agy', 'claude-sonnet-4-6', ['agentic-long-horizon'], 'medium', 'light', 'quota'],
  ['agy', 'claude-opus-4-6-thinking', ['deep-reasoning'], 'slow', 'heavy', 'quota'],
  ['agy', 'gpt-oss-120b-medium', ['quick-lookup'], 'fast', 'light', 'quota'],
  ['codex', 'gpt-5.4', ['deep-reasoning', 'agentic-long-horizon'], 'medium', 'heavy', 'subscription'],
  ['claude', 'opus', ['deep-reasoning', 'agentic-long-horizon'], 'slow', 'heavy', 'subscription'],
  ['claude', 'sonnet', ['agentic-long-horizon'], 'medium', 'light', 'subscription'],
  ['claude', 'fable', ['deep-reasoning'], 'slow', 'heavy', 'subscription'],
  ['devin', 'deepseek-v4-1-flash-max', ['agentic-long-horizon'], 'medium', 'light', 'subscription'],
  ['kgzclaude', 'glm-5.3-flash', ['quick-lookup', 'agentic-long-horizon'], 'fast', 'light', 'quota'],
  ['kgqclaude', 'qwen3.8-27b', ['quick-lookup', 'agentic-long-horizon'], 'fast', 'light', 'quota'],
];

// Independent transcription of the §2.9 rule (the test must NOT read the
// producer's own derivation):
// deep-reasoning → reasoning 0.8; agentic-long-horizon → agentic 0.8,
// tool_use 0.7; quick-lookup → nothing extra; latency fast/medium/slow →
// speed 1 / 0.5 / 0.2.
function expectedStrengths(tags: string[], latency: 'fast' | 'medium' | 'slow'): Partial<Record<StrengthKey, number>> {
  const s: Partial<Record<StrengthKey, number>> = {};
  if (tags.includes('deep-reasoning')) s.reasoning = 0.8;
  if (tags.includes('agentic-long-horizon')) {
    s.agentic = 0.8;
    s.tool_use = 0.7;
  }
  s.speed = latency === 'fast' ? 1 : latency === 'medium' ? 0.5 : 0.2;
  return s;
}

function tempHome(): string {
  const dir = mkdtempSync(join(tmpdir(), 'model-router-profiles-'));
  process.env.PA_HOME = dir;
  return dir;
}

/** Retired cards in the FROZEN table: attribution lives in `deprecated`, never `live` (model-capability-SOT §Q4). */
const FROZEN_RETIRED = new Set(['glm-4.7', 'glm-5-turbo', 'gpt-5.4']);

/**
 * A fixture catalog transcribing the FROZEN worker:model pairs — live ids under
 * each worker's `live`, retired ids under its `deprecated`. Worker attribution
 * is catalog-derived (model-capability-SOT §Q1): the shipped profile no longer
 * carries a `workers` field, so the PR1 worker-list assertion reads through
 * `workersForModel` on this fixture — NEVER the live `~/.pa/model-catalog.json`
 * (tests run in a temp PA_HOME where that file is absent anyway).
 */
function frozenCatalog(): ModelCatalogFile {
  const workers: ModelCatalogFile['workers'] = {};
  const deprecated: ModelCatalogFile['deprecated'] = {};
  for (const [worker, model] of FROZEN) {
    workers[worker] ??= { live: [], source: 'fixture', probed: false };
    deprecated[worker] ??= {};
    if (FROZEN_RETIRED.has(model)) {
      deprecated[worker][model] = { lastSeenAt: '2026-01-07T00:00:00Z', lastSource: 'declared' };
    } else {
      workers[worker].live.push(model);
    }
  }
  return { version: 1, generatedAt: '2026-01-07T00:00:00Z', workers, deprecated };
}

// WP-2 hermeticity (model-SOT §WP-2.5): shippedOnlyProfiles() now reads
// ~/.pa/model-catalog.json. Every test here runs against a temp PA_HOME with
// NO catalog file, so the shippedOnlyProfiles() call sites exercise the
// fail-open path deterministically — byte-identical to pre-catalog behavior —
// independent of the live machine's catalog.
let hermeticHome = '';
beforeEach(() => { hermeticHome = tempHome(); });
afterEach(() => {
  try { rmSync(hermeticHome, { recursive: true, force: true }); } catch { /* scratch */ }
  delete process.env.PA_HOME;
});

function storeWithResearch(modelId: string, asOf: Date): ProfileStoreFile {
  return {
    schemaVersion: 1,
    researched: {
      models: {
        [modelId]: {
          strengths: { reasoning: { value: 0.9, asOf: asOf.toISOString(), sources: ['https://example.com/research'] } },
        },
      },
      clis: {},
    },
    measured: { asOf: asOf.toISOString(), window_days: 14, byWorker: {}, byWorkerModel: {} },
  };
}

describe('PR1 shipped transcription of MODEL_METADATA', () => {
  it('no shipped profile carries a workers field (model-capability-SOT §Q1)', () => {
    const p = SHIPPED_PROFILES.models['glm-5.3-flash'] as unknown as Record<string, unknown>;
    assert.equal(p['workers'], undefined, 'glm-5.3-flash has no workers field (Q1)');
    for (const [id, profile] of Object.entries(SHIPPED_PROFILES.models)) {
      assert.equal((profile as unknown as Record<string, unknown>).workers, undefined, `${id} has no workers field`);
    }
  });

  it('every pre-wave worker:model key resolves through lookup to the §2.9 strengths', () => {
    const merged = shippedOnlyProfiles();
    const catalog = frozenCatalog();
    for (const [worker, model, tags, latency] of FROZEN) {
      const { strengths } = merged.lookup(worker, model);
      assert.deepEqual(strengths, expectedStrengths(tags, latency), `${worker}:${model}`);
      const shipped = SHIPPED_PROFILES.models[model];
      assert.ok(shipped, `${worker}:${model} has no shipped profile`);
      // model-capability-SOT §Q1: the shipped profile no longer carries
      // `workers`; attribution is catalog-derived (live ∪ deprecated).
      const derivedWorkers = workersForModel(catalog, model);
      assert.equal(derivedWorkers.includes(worker), true, `${worker}:${model} worker list (catalog-derived)`);
      assert.deepEqual(shipped.aliases, model === 'sonnet' ? ['claude-sonnet-5-5'] : [], `${worker}:${model} aliases`);
      assert.equal(shipped.asOf, '2026-09-18');
    }
  });

  it('cost and quotaBurn are copied per model; STRENGTH_KEYS has the seven keys in order', () => {
    for (const [, model, , latency, quotaBurn, basis] of FROZEN) {
      const shipped = SHIPPED_PROFILES.models[model];
      assert.deepEqual(shipped.cost, { kind: 'flat', basis });
      assert.equal(shipped.quotaBurn, quotaBurn);
      assert.equal(shipped.latency, latency);
    }
    assert.deepEqual(STRENGTH_KEYS, ['coding', 'agentic', 'reasoning', 'writing', 'research', 'tool_use', 'speed']);
  });
});

describe('PR2 workerDefaults and aliases', () => {
  it("lookup('claude') with no model resolves workerDefaults.claude = 'sonnet'", () => {
    const merged = shippedOnlyProfiles();
    assert.equal(SHIPPED_PROFILES.workerDefaults.claude, 'sonnet');
    const { strengths } = merged.lookup('claude');
    assert.deepEqual(strengths, { agentic: 0.8, tool_use: 0.7, speed: 0.5 });
  });

  it("lookup('claude', 'claude-sonnet-5-5') resolves through the sonnet profile's aliases", () => {
    const merged = shippedOnlyProfiles();
    const viaAlias = merged.lookup('claude', 'claude-sonnet-5-5');
    const direct = merged.lookup('claude', 'sonnet');
    assert.deepEqual(viaAlias.strengths, direct.strengths);
    assert.deepEqual(viaAlias.strengths, { agentic: 0.8, tool_use: 0.7, speed: 0.5 });
  });
});

describe('PR3 researched decay toward shipped', () => {
  it('60d-old research with max_age_days 45 yields 0.8 + 0.1*(1-15/45)', () => {
    const store = storeWithResearch('gemini-3.7-flash-high', new Date(NOW - 60 * DAY_MS));
    const { strengths } = mergeProfiles(store, NOW, { max_age_days: 45 }).lookup('agy', 'gemini-3.7-flash-high');
    assert.ok(Math.abs((strengths.reasoning ?? 0) - 0.8667) <= 1e-4, `got ${strengths.reasoning}`);
  });

  it('10d-old research (age <= max_age) yields the researched value 0.9', () => {
    const store = storeWithResearch('gemini-3.7-flash-high', new Date(NOW - 10 * DAY_MS));
    const { strengths } = mergeProfiles(store, NOW, { max_age_days: 45 }).lookup('agy', 'gemini-3.7-flash-high');
    assert.equal(strengths.reasoning, 0.9);
  });

  it('100d-old research decays fully back to the shipped 0.8', () => {
    const store = storeWithResearch('gemini-3.7-flash-high', new Date(NOW - 100 * DAY_MS));
    const { strengths } = mergeProfiles(store, NOW, { max_age_days: 45 }).lookup('agy', 'gemini-3.7-flash-high');
    assert.equal(strengths.reasoning, 0.8);
  });
});

describe('PR4 measured stats selection', () => {
  const stats19 = { n: 19, successRate: 0.9, earlyQuitRate: 0.1, p50Ms: 1000, p90Ms: 2000, tokensPerTurn: null };
  const stats25 = { n: 25, successRate: 0.8, earlyQuitRate: 0.2, p50Ms: 1100, p90Ms: 2100, tokensPerTurn: 500 };

  function measuredStore(): ProfileStoreFile {
    const store = storeWithResearch('ma', new Date(NOW));
    store.measured.byWorker['wa'] = stats25;
    store.measured.byWorkerModel['wa|ma'] = stats19;
    return store;
  }

  it('byWorkerModel n=19 < min_samples 20 falls back to byWorker n=25', () => {
    const merged = mergeProfiles(measuredStore(), NOW, { max_age_days: 45, min_samples: 20 });
    assert.deepEqual(merged.lookup('wa', 'ma').measured, stats25);
  });

  it('byWorkerModel n >= min_samples wins over byWorker', () => {
    const store = measuredStore();
    store.measured.byWorkerModel['wa|ma'] = { ...stats19, n: 21 };
    const merged = mergeProfiles(store, NOW, { max_age_days: 45, min_samples: 20 });
    assert.deepEqual(merged.lookup('wa', 'ma').measured, { ...stats19, n: 21 });
  });
});

describe('PR5 corrupt store and shipped-only merge', () => {
  let home = '';
  beforeEach(() => { home = tempHome(); });
  afterEach(() => {
    try { rmSync(home, { recursive: true, force: true }); } catch { /* scratch */ }
    delete process.env.PA_HOME;
  });

  it('readProfileStore on a corrupt file returns undefined, never throws', async () => {
    writeFileSync(profileStorePath(), '{not json at all', 'utf8');
    assert.equal(await readProfileStore(), undefined);
  });

  it('readProfileStore on a wrong schemaVersion returns undefined; missing file too', async () => {
    writeFileSync(profileStorePath(), JSON.stringify({ schemaVersion: 2, researched: {}, measured: {} }), 'utf8');
    assert.equal(await readProfileStore(), undefined);
    assert.equal(await readProfileStore(join(home, 'does-not-exist.json')), undefined);
  });

  it('writeProfileStore round-trips 2-space JSON through readProfileStore', async () => {
    const store = storeWithResearch('ma', new Date(NOW));
    await writeProfileStore(store);
    const raw = readFileSync(profileStorePath(), 'utf8');
    assert.ok(raw.includes('\n  "researched"'), 'JSON is pretty-printed with 2 spaces');
    assert.deepEqual(await readProfileStore(), store);
  });

  it('mergeProfiles(undefined) yields the shipped values', () => {
    const { strengths } = mergeProfiles(undefined, NOW, { max_age_days: 45 }).lookup('zclaude', 'glm-5.3');
    assert.deepEqual(strengths, { reasoning: 0.8, agentic: 0.8, tool_use: 0.7, speed: 0.5 });
  });
});

describe('PR6 validateTable profile-based warns', () => {
  // Computed inside each test: shippedOnlyProfiles() reads the catalog file at
  // call time; a describe-body call would run before the hermetic PA_HOME
  // fixture and read the live machine's catalog.
  it('emits exactly the four documented warn texts for crafted rows', () => {
    const merged = shippedOnlyProfiles();
    const warns = validateTable([
      { worker: 'wa', max_tier: 'quick_lookup', max_score: 1 },                                     // (a) model omitted
      { worker: 'wa', model: 'zz-unknown', max_tier: 'quick_lookup', max_score: 1 },                // (b) no profile
      { worker: 'wa', model: 'glm-5-turbo', max_tier: 'deep_reasoning', max_score: 1 },             // (c) reasoning < 0.6
      { worker: 'wa', model: 'glm-5.3', max_tier: 'standard', max_score: 5 },                       // (d) heavy quotaBurn
    ], merged);
    assert.deepEqual(warns, [
      "model-router: row wa:<default> omits 'model'; metadata checks skipped for it",
      'model-router: row wa:zz-unknown has no profile entry',
      'model-router: row wa:glm-5-turbo claims max_tier deep_reasoning but its profile reasoning is below 0.6',
      'model-router: row wa:glm-5.3 claims max_score 5 but quotaBurn=heavy/latency=medium',
    ]);
  });

  it('clean rows emit nothing', () => {
    const merged = shippedOnlyProfiles();
    const warns = validateTable([
      { worker: 'wa', model: 'glm-5.3', max_tier: 'standard', max_score: 3 },
      { worker: 'wa', model: 'gpt-5.4', max_tier: 'deep_reasoning', max_score: 3 },
      { worker: 'wb', model: 'sonnet', max_tier: 'standard', max_score: 4 },
    ], merged);
    assert.deepEqual(warns, []);
  });
});

describe('PR7 free-stack ranking entries', () => {
  // RC2 (2026-11-11): laguna-s-2.1, laguna-xs-2.1 and flint-v1.0 deleted (kilo
  // no longer offers them); survivors keep their original chains.sh positions.
  const EXPECTED_2026_10_29_RANKING: Array<[string, number]> = [
    ['opencode/opencode/deepseek-v4.1-flash-free', 1],
    ['opencode/opencode/mimo-v2.6-flash-free', 2],
    ['opencode/opencode/glm-5.3-flash-free', 3],
    ['opencode/opencode/nemotron-3-ultra-free', 5],
    ['kilo/nvidia/nemotron-3-ultra-550b-a55b:free', 6],
    ['opencode/opencode/nemotron-3.5-lightning-free', 7],
    ['kilo/nvidia/nemotron-3.5-lightning:free', 8],
    ['opencode/opencode/beam-free', 9],
    ['kilo/cohere/north-mini-code:free', 10],
    ['opencode/opencode/nemotron-3.5-super-vl-free', 11],
    ['kilo/nvidia/nemotron-3.5-super-vl:free', 12],
    ['opencode/opencode/flint-40b-free', 14],
    ['kilo/dots-studio/dots-3-note-preview:free', 16],
    ['kilo/xingchen-agi/xing4.0-29b-a4b:free', 17],
    ['kilo/nvidia/nemotron-3-nano-omni-30b-a3b-reasoning:free', 18],
  ];

  it('ranking lookup returns the surviving positions in order (chains.sh head 2026-10-29)', () => {
    const ranked = Object.entries(SHIPPED_PROFILES.models)
      .filter(([, p]) => p.ranking?.source === 'free-stack chains.sh head 2026-10-29');
    assert.deepEqual(ranked.map(([id]) => id), EXPECTED_2026_10_29_RANKING.map(([id]) => id));
    ranked.forEach(([, p], i) => {
      assert.equal(p.ranking!.position, EXPECTED_2026_10_29_RANKING[i][1]);
      assert.equal(p.ranking!.source, 'free-stack chains.sh head 2026-10-29');
      assert.equal((p as unknown as Record<string, unknown>).workers, undefined, 'ranked model has no workers field');
    });
    // RC2 (2026-11-11): opencode cards stay unscored; the kilo cards carry the
    // operator-sanctioned experience encoding (scored values asserted in the
    // RC2 describe below).
    for (const [id, p] of ranked) {
      if (id.startsWith('opencode/')) assert.deepEqual(p.strengths, {}, `${id} unscored`);
      else assert.ok(Object.keys(p.strengths).length > 0, `${id} scored`);
    }
  });

  it('retired 2026-09-30 cards preserved in place with original positions', () => {
    const retired = Object.entries(SHIPPED_PROFILES.models)
      .filter(([, p]) => p.ranking?.source === 'free-stack chains.sh 2026-09-30');
    assert.deepEqual(retired.map(([id]) => id), [
      'kilo/thinkingmachines/inkling-2-small:free', // moved above into the 2026-10-29 kilo cards (RC2) — first in insertion order
      'opencode/space-bunny-free',
      'kilo/stealth/space-bunny-alpha',
    ]);
    const byId = Object.fromEntries(retired);
    assert.equal(byId['opencode/space-bunny-free'].ranking!.position, 1);
    assert.equal(byId['kilo/stealth/space-bunny-alpha'].ranking!.position, 2);
    // RC2 (2026-11-11): renamed from inkling-small; ranking card unchanged.
    assert.equal(byId['kilo/thinkingmachines/inkling-2-small:free'].ranking!.position, 6);
    for (const [id, p] of retired) {
      assert.equal((p as unknown as Record<string, unknown>).workers, undefined);
      if (id === 'kilo/thinkingmachines/inkling-2-small:free') continue; // scored 2026-11-11, asserted in the RC2 describe
      assert.equal(p.asOf, '2026-09-30');
      assert.deepEqual(p.strengths, {});
    }
  });

  it('a retired ranked id (space-bunny) is inert in candidate ordering — not a 2026-10-29 candidate', () => {
    const sb = SHIPPED_PROFILES.models['opencode/space-bunny-free'];
    assert.ok(sb, 'space-bunny card is preserved (stale cards kept)');
    assert.equal(sb!.ranking?.source, 'free-stack chains.sh 2026-09-30');
    assert.ok(sb!.ranking, 'space-bunny retains its ranking card');
    // Absent from the live 2026-10-29 head ordering:
    const head = Object.entries(SHIPPED_PROFILES.models)
      .filter(([, p]) => p.ranking?.source === 'free-stack chains.sh head 2026-10-29');
    assert.deepEqual(
      head.find(([id]) => id === 'opencode/space-bunny-free'),
      undefined,
      'space-bunny is inert — absent from the live 2026-10-29 ranking',
    );
    // Catalog-retired => mergeProfiles yields empty strengths (inert as candidate):
    const catalog: ModelCatalogFile = {
      version: 1, generatedAt: '2026-01-07T00:00:00Z',
      workers: {
        opencode: { live: ['opencode/opencode/deepseek-v4.1-flash-free'], source: 'fixture', probed: false },
      },
      deprecated: {
        opencode: { 'opencode/space-bunny-free': { lastSeenAt: '2026-01-07T00:00:00Z', lastSource: 'declared' } },
      },
    };
    assert.equal(catalogStatus(catalog, 'opencode/space-bunny-free', ['opencode']), 'retired');
    const merged = mergeProfiles(undefined, NOW, { catalog });
    assert.deepEqual(merged.lookup('opencode', 'opencode/space-bunny-free').strengths, {});
  });

  it('the Kaggle worker:model pairs carry no ranking entry', () => {
    assert.equal(SHIPPED_PROFILES.models['glm-5.3-flash'].ranking, undefined);
    assert.equal(SHIPPED_PROFILES.models['qwen3.8-27b'].ranking, undefined);
  });
});

// ---------------------------------------------------------------------------
// RC2 — per-token Devin costs + kilo capability cards in the shipped profiles
// (plans/2026-11-11-router-cost-capability-briefs/RC2.md, 2026-11-11).
// ---------------------------------------------------------------------------

describe('RC2 Devin per-token costs', () => {
  it('T1: the six free swe-2 entries cost $0 per token (devin models list --format json, 2026-11-11)', () => {
    for (const id of ['swe-2-flash-medium', 'swe-2-flash-high', 'swe-2-flash-max', 'swe-2-medium', 'swe-2-high', 'swe-2-max']) {
      assert.deepEqual(SHIPPED_PROFILES.models[id].cost, { kind: 'per-token', inputPerM: 0, outputPerM: 0, cachedInputPerM: 0 }, id);
    }
  });

  it('T2: swe-2-medium-lightning carries the lightning rates and swe-2-medium strengths VERBATIM', () => {
    const lightning = SHIPPED_PROFILES.models['swe-2-medium-lightning'];
    assert.ok(lightning, 'swe-2-medium-lightning card exists');
    const { cost } = lightning;
    assert.ok(cost.kind === 'per-token', 'per-token cost basis');
    if (cost.kind === 'per-token') {
      assert.equal(cost.inputPerM, 1);
      assert.equal(cost.outputPerM, 5);
      assert.equal(cost.cachedInputPerM, 0.1);
    }
    assert.deepEqual(lightning.strengths, SHIPPED_PROFILES.models['swe-2-medium'].strengths);
    assert.equal(lightning.latency, 'fast');
    assert.equal(lightning.quotaBurn, 'light');
  });

  it('T3: adaptive is an unscored per-token card', () => {
    const adaptive = SHIPPED_PROFILES.models['adaptive'];
    assert.ok(adaptive, 'adaptive card exists');
    const { cost } = adaptive;
    assert.ok(cost.kind === 'per-token', 'per-token cost basis');
    if (cost.kind === 'per-token') {
      assert.equal(cost.inputPerM, 0.5);
      assert.equal(cost.outputPerM, 2);
      assert.equal(cost.cachedInputPerM, 0.1);
    }
    assert.deepEqual(adaptive.strengths, {});
    assert.equal(adaptive.latency, 'medium');
    // Orchestrator ruling 2026-11-11: the brief's `quotaBurn: 'medium'` was an
    // invalid literal against the pinned 'light' | 'heavy' union; adaptive is
    // quota-unburning (paid per-token router model), so 'light' is the
    // truthful member of the existing union. Widening the union was REFUSED.
    assert.equal(adaptive.quotaBurn, 'light');
  });
});

describe('RC2 kilo capability cards', () => {
  it('T4: dots-3 scored per the experience encoding; ultra carries its published params', () => {
    const dots = SHIPPED_PROFILES.models['kilo/dots-studio/dots-3-note-preview:free'];
    assert.equal(dots.strengths.coding, 0.1);
    assert.equal(dots.strengths.writing, 0.6);
    assert.equal(SHIPPED_PROFILES.models['kilo/nvidia/nemotron-3-ultra-550b-a55b:free'].params, '550B');
  });

  it('T5: the four dead kilo ids are absent; inkling-2-small and lfm-3-1.7b are present', () => {
    for (const id of ['kilo/poolside/laguna-s-2.1:free', 'kilo/poolside/laguna-xs-2.1:free', 'kilo/recursive/flint-v1.0:free', 'kilo/stepfun/step-3.7-flash:free']) {
      assert.equal(SHIPPED_PROFILES.models[id], undefined, `${id} deleted (kilo no longer offers it)`);
    }
    const inkling = SHIPPED_PROFILES.models['kilo/thinkingmachines/inkling-2-small:free'];
    assert.ok(inkling, 'inkling-2-small present');
    assert.deepEqual(inkling.strengths, { writing: 0.6, coding: 0.4, speed: 0.8 });
    const lfm = SHIPPED_PROFILES.models['kilo/liquid/lfm-3-1.7b:free'];
    assert.ok(lfm, 'lfm-3-1.7b present');
    assert.equal(lfm.params, '1.7B');
    assert.deepEqual(lfm.strengths, { coding: 0.1, tool_use: 0.1, speed: 0.8 });
  });

  it('T6: a per-token CostBasis WITHOUT cachedInputPerM still type-checks', () => {
    const legacy: CostBasis = { kind: 'per-token', inputPerM: 3, outputPerM: 9 };
    assert.equal(legacy.kind, 'per-token');
  });

  it('scored kilo entries carry asOf 2026-11-11; unscored opencode siblings keep 2026-10-29', () => {
    for (const id of [
      'kilo/nvidia/nemotron-3-ultra-550b-a55b:free',
      'kilo/nvidia/nemotron-3.5-lightning:free',
      'kilo/nvidia/nemotron-3.5-super-vl:free',
      'kilo/cohere/north-mini-code:free',
      'kilo/dots-studio/dots-3-note-preview:free',
      'kilo/nvidia/nemotron-3-nano-omni-30b-a3b-reasoning:free',
      'kilo/xingchen-agi/xing4.0-29b-a4b:free',
      'kilo/thinkingmachines/inkling-2-small:free',
      'kilo/liquid/lfm-3-1.7b:free',
    ]) {
      assert.equal(SHIPPED_PROFILES.models[id].asOf, '2026-11-11', id);
    }
    assert.equal(SHIPPED_PROFILES.models['opencode/opencode/beam-free'].asOf, '2026-10-29');
  });
});

describe('profileSummaryLines', () => {
  it('one line per model: catalog-derived workers or dash, keys in STRENGTH_KEYS order, 2dp values', () => {
    // `gpt-5.4` is a retired codex card — the fixture puts it in codex's
    // `deprecated` so `workersForModel` returns `['codex']` and the line shows
    // `codex` not `-`. (SPEC fixture corrected: it keyed gpt-5.4 under
    // `deprecated.zclaude`, which contradicts its own comment and expected line.)
    const catalog: ModelCatalogFile = {
      version: 1, generatedAt: '2026-01-07T00:00:00Z',
      workers: {
        zclaude: { live: ['glm-5.3'], source: 'fixture', probed: false },
        codex: { live: [], source: 'fixture', probed: false },
      },
      deprecated: { zclaude: {}, codex: { 'gpt-5.4': { lastSeenAt: '2026-01-07T00:00:00Z', lastSource: 'declared' } } },
    };
    const lines = profileSummaryLines(shippedOnlyProfiles(), ['glm-5.3', 'gpt-5.4', 'opencode/space-bunny-free'], catalog);
    assert.deepEqual(lines, [
      'glm-5.3 (zclaude): agentic=0.80 reasoning=0.80 tool_use=0.70 speed=0.50',
      'gpt-5.4 (codex): agentic=0.80 reasoning=0.80 tool_use=0.70 speed=0.50',
      'opencode/space-bunny-free (-): ',
    ]);
  });

  it('without a catalog the workers column is a dash', () => {
    const lines = profileSummaryLines(shippedOnlyProfiles(), ['glm-5.3']);
    assert.deepEqual(lines, ['glm-5.3 (-): agentic=0.80 reasoning=0.80 tool_use=0.70 speed=0.50']);
  });
});

// ---------------------------------------------------------------------------
// WP-17 — the runtime capabilities overlay also resolves model ALIASES
// (2026-10-28). Same precedence as resolveModelCapabilities: the overlay's
// model map is consulted first (ids and aliases), the shipped seed is the
// fallback. File-backed cases write model-capabilities.json into the hermetic
// temp PA_HOME; pure-path cases pass the overlay object as the 4th argument.
// ---------------------------------------------------------------------------

describe('resolveShippedModelId runtime-overlay aliases (WP-17)', () => {
  function writeOverlay(models: Record<string, unknown>): void {
    writeFileSync(join(hermeticHome, 'model-capabilities.json'),
      JSON.stringify({ version: 1, models }), 'utf8');
  }

  function capEntry(aliases: string[] = []): Record<string, unknown> {
    return {
      aliases, strengths: { reasoning: 0.95 }, latency: 'fast',
      quotaBurn: 'light', cost: { kind: 'flat', basis: 'quota' }, asOf: '2026-10-28',
    };
  }

  it('an overlay alias for a SEEDED model resolves to the overlay canonical id', () => {
    // 'sonnet' exists in the seed; the overlay REPLACEs its card and adds the
    // operator-authored alias. Pre-WP-17 this alias was dead data.
    writeOverlay({ sonnet: capEntry(['claude-sonnet-6x']) });
    assert.equal(resolveShippedModelId('claude', 'claude-sonnet-6x'), 'sonnet',
      'operator-authored alias resolves through the runtime overlay');
    // The same resolution rides mergeProfiles' threaded runtime (one read).
    const merged = mergeProfiles(undefined, NOW, { catalog: null });
    assert.deepEqual(merged.lookup('claude', 'claude-sonnet-6x').strengths, { reasoning: 0.95 },
      'the overlay card (per-model REPLACE) supplies strengths under its own alias');
  });

  it('a seed-only alias still resolves with an overlay file present', () => {
    writeOverlay({ 'glm-5.3': capEntry(['glm-latest']) });
    assert.equal(resolveShippedModelId('claude', 'claude-sonnet-5-5'), 'sonnet',
      'seed alias unaffected by an unrelated overlay entry');
    assert.equal(resolveShippedModelId('zclaude', 'glm-latest'), 'glm-5.3');
  });

  it('the same alias in BOTH layers pointing at different ids: the overlay wins', () => {
    // Seed: 'claude-sonnet-5-5' aliases 'sonnet'. Overlay REPLACEs 'fable' and
    // re-claims the same alias for 'fable'.
    writeOverlay({ fable: capEntry(['claude-sonnet-5-5']) });
    assert.equal(resolveShippedModelId('claude', 'claude-sonnet-5-5'), 'fable',
      'runtime overlay wins the alias over the seed');
  });

  it('no overlay file → byte-identical to today (seed-only resolution)', () => {
    // hermeticHome has no model-capabilities.json in this test.
    assert.equal(resolveShippedModelId('claude', 'claude-sonnet-5-5'), 'sonnet');
    assert.equal(resolveShippedModelId('claude'), 'sonnet', 'workerDefaults fail-open path unchanged');
    assert.equal(resolveShippedModelId('agy', 'gemini-4-argon-low'), 'gemini-4-argon');
    assert.equal(resolveShippedModelId('devin'), 'deepseek-v4-1-flash-max',
      'no catalog in temp PA_HOME → workerDefaults, identical to today');
  });

  it('an overlay-only model id passes through to its own card', () => {
    writeOverlay({ 'brand-new-model': capEntry(['bnm-alias']) });
    assert.equal(resolveShippedModelId('codex', 'brand-new-model'), 'brand-new-model',
      'unknown candidate already passed through — unchanged');
    assert.equal(resolveShippedModelId('codex', 'bnm-alias'), 'brand-new-model',
      'overlay-only alias resolves to the overlay-only id');
  });

  it('pure path: runtime:null is an explicit no-overlay, never a file read', () => {
    // A file exists on disk, but a caller that threads null must NOT see it.
    writeOverlay({ sonnet: capEntry(['claude-sonnet-6x']) });
    assert.equal(resolveShippedModelId('claude', 'claude-sonnet-6x', null, null), 'claude-sonnet-6x',
      'runtime:null suppresses the overlay consult AND the file read');
    const runtime = { version: 1, models: { sonnet: capEntry(['claude-sonnet-6x']) } } as unknown as ModelCapabilitiesFile;
    assert.equal(resolveShippedModelId('claude', 'claude-sonnet-6x', null, runtime), 'sonnet',
      'a threaded overlay resolves without touching the file');
  });
});
