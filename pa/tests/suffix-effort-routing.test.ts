// suffix-effort-routing — WP-1 tests (2026-11-09)
//
// The router now picks effort for Antigravity (agy) and Devin by selecting
// the model row's suffix. No hardcoded CLI defaults.

import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import type { CapabilityTier, EffortScore, ModelRouterPolicyRow } from '../src/types.js';
import { SUFFIX_EFFORT_WORKERS, EFFORT_RANK, splitSuffixEffort, pickSuffixEffort } from '../src/lib/model-router/suffix-effort.js';
import { projectEffort, DEFAULT_EFFORT_PROJECTION } from '../src/lib/model-router/effort-projection.js';
import { buildDispatchHops } from '../src/lib/model-router/dispatch-hops.js';
import { resolveHopModel, loadModelResolutionDeps } from '../src/lib/model-router/model-resolution.js';

describe('splitSuffixEffort', () => {
  it('gemini-3.8-flash-high ⇒ base gemini-3.8-flash, effort high, variant empty', () => {
    const r = splitSuffixEffort('gemini-3.8-flash-high');
    assert.deepEqual(r, { base: 'gemini-3.8-flash', effort: 'high', variant: '' });
  });

  it('swe-2-high-lightning ⇒ swe-2 / high / lightning', () => {
    const r = splitSuffixEffort('swe-2-high-lightning');
    assert.deepEqual(r, { base: 'swe-2', effort: 'high', variant: 'lightning' });
  });

  it('glm-5-2-max-1m ⇒ glm-5-2 / max / 1m', () => {
    const r = splitSuffixEffort('glm-5-2-max-1m');
    assert.deepEqual(r, { base: 'glm-5-2', effort: 'max', variant: '1m' });
  });

  it('claude-sonnet-4-6 ⇒ unchanged / empty / empty', () => {
    const r = splitSuffixEffort('claude-sonnet-4-6');
    assert.deepEqual(r, { base: 'claude-sonnet-4-6', effort: '', variant: '' });
  });

  it('swe-2 ⇒ unchanged / empty / empty', () => {
    const r = splitSuffixEffort('swe-2');
    assert.deepEqual(r, { base: 'swe-2', effort: '', variant: '' });
  });
});

describe('pickSuffixEffort — agy siblings', () => {
  const agyLive = [
    'gemini-3.8-flash-high',
    'gemini-3.8-flash-medium',
    'gemini-3.8-flash-low',
    'claude-sonnet-4-6',
    'claude-opus-4-6-thinking',
    'gpt-oss-120b-medium',
  ];

  it('(gemini-3.8-flash-high, low) ⇒ gemini-3.8-flash-low', () => {
    assert.equal(pickSuffixEffort('gemini-3.8-flash-high', agyLive, 'low'), 'gemini-3.8-flash-low');
  });

  it('(gemini-3.8-flash-high, max) ⇒ gemini-3.8-flash-high (nearest; max absent, tie→higher)', () => {
    assert.equal(pickSuffixEffort('gemini-3.8-flash-high', agyLive, 'max'), 'gemini-3.8-flash-high');
  });

  it('(gemini-3.8-flash-low, medium) ⇒ gemini-3.8-flash-medium', () => {
    assert.equal(pickSuffixEffort('gemini-3.8-flash-low', agyLive, 'medium'), 'gemini-3.8-flash-medium');
  });

  it('(claude-opus-4-6-thinking, low) ⇒ unchanged (no siblings)', () => {
    assert.equal(pickSuffixEffort('claude-opus-4-6-thinking', agyLive, 'low'), 'claude-opus-4-6-thinking');
  });

  it('(gpt-oss-120b-medium, high) ⇒ unchanged (no siblings)', () => {
    assert.equal(pickSuffixEffort('gpt-oss-120b-medium', agyLive, 'high'), 'gpt-oss-120b-medium');
  });
});

describe('pickSuffixEffort — devin siblings', () => {
  const devinLive = [
    'swe-2',
    'swe-2-medium',
    'swe-2-high',
    'swe-2-max',
    'swe-2-high-lightning',
    'swe-2-max-lightning',
  ];

  it('(swe-2-high, low) ⇒ swe-2-medium (nearest; low absent)', () => {
    assert.equal(pickSuffixEffort('swe-2-high', devinLive, 'low'), 'swe-2-medium');
  });

  it('(swe-2-high, xhigh) ⇒ swe-2-max (xhigh is one rank from both high and max: tie ⇒ higher wins)', () => {
    assert.equal(pickSuffixEffort('swe-2-high', devinLive, 'xhigh'), 'swe-2-max');
  });

  it('(swe-2-high-lightning, max) ⇒ swe-2-max-lightning', () => {
    assert.equal(pickSuffixEffort('swe-2-high-lightning', devinLive, 'max'), 'swe-2-max-lightning');
  });

  it('(swe-2, high) ⇒ swe-2-high', () => {
    assert.equal(pickSuffixEffort('swe-2', devinLive, 'high'), 'swe-2-high');
  });
});

describe('projectEffort — model-suffix', () => {
  it('projectEffort(4, devin, undefined) ⇒ applied=true, tunable=model-suffix, value=high', () => {
    const r = projectEffort(4, 'devin', undefined);
    assert.equal(r.applied, true);
    assert.equal(r.tunable, 'model-suffix');
    assert.equal(r.value, 'high');
  });

  it('projectEffort(1, agy, undefined) ⇒ applied=true', () => {
    const r = projectEffort(1, 'agy', undefined);
    assert.equal(r.applied, true);
    assert.equal(r.tunable, 'model-suffix');
    assert.equal(r.value, 'low');
  });

  it('DEFAULT_EFFORT_PROJECTION.agy is model-suffix with map', () => {
    assert.equal(DEFAULT_EFFORT_PROJECTION.agy.tunable, 'model-suffix');
    assert.deepEqual(DEFAULT_EFFORT_PROJECTION.agy.map, { 1: 'low', 2: 'low', 3: 'medium', 4: 'high', 5: 'max' });
  });

  it('DEFAULT_EFFORT_PROJECTION.devin is model-suffix with map', () => {
    assert.equal(DEFAULT_EFFORT_PROJECTION.devin.tunable, 'model-suffix');
    assert.deepEqual(DEFAULT_EFFORT_PROJECTION.devin.map, { 1: 'low', 2: 'low', 3: 'medium', 4: 'high', 5: 'max' });
  });
});

describe('buildDispatchHops — agy chain, effortScore 1', () => {
  it('returns hop with model gemini-3.8-flash-low and NO effort key', async () => {
    // Create a minimal fixture catalog
    const deps = {
      catalog: {
        version: 1 as const,
        generatedAt: new Date().toISOString(),
        workers: {
          agy: {
            live: ['gemini-3.8-flash-high', 'gemini-3.8-flash-medium', 'gemini-3.8-flash-low', 'claude-sonnet-4-6', 'claude-opus-4-6-thinking', 'gpt-oss-120b-medium'],
            aliases: [],
            probed: true,
            source: 'test',
          },
        },
        deprecated: {},
      },
      prefs: { workers: {}, global: {}, cli: {}, model: {} },
      runtime: null,
    };

    const table: ModelRouterPolicyRow[] = [{ worker: 'agy', max_tier: 'deep_reasoning' as CapabilityTier, max_score: 5 as EffortScore }];
    const hops = buildDispatchHops(['agy'], table, undefined, 1, undefined, deps);
    assert.equal(hops.length, 1);
    assert.equal(hops[0].worker, 'agy');
    assert.equal(hops[0].model, 'gemini-3.8-flash-low');
    assert.equal(hops[0].effort, undefined, 'no effort key for model-suffix workers');
  });
});

describe('resolveHopModel — end-to-end against fixture catalogs (no defaults)', () => {
  const agyLive = ['gemini-3.8-flash-high', 'gemini-3.8-flash-medium', 'gemini-3.8-flash-low', 'claude-sonnet-4-6', 'claude-opus-4-6-thinking', 'gpt-oss-120b-medium'];
  const devinLive = [
    'adaptive', 'swe', 'swe-2-high', 'swe-2-medium', 'swe-2-max',
    'swe-2-medium-lightning', 'swe-2-high-lightning', 'swe-2-max-lightning',
    'swe-2', 'swe-2-flash-medium', 'swe-2-flash-high', 'swe-2-flash-max',
    'swe-2-flash', 'fable', 'opus', 'sonnet',
  ];
  const codexLive = ['o3', 'gpt-5.6-terra'];

  function makeDeps(live: string[], worker: string) {
    return {
      catalog: {
        version: 1 as const,
        generatedAt: new Date().toISOString(),
        workers: {
          [worker]: {
            live,
            aliases: [],
            probed: true,
            source: 'test',
          },
        },
        deprecated: {},
      },
      prefs: { workers: {}, global: {}, cli: {}, model: {} },
      runtime: null,
    };
  }

  const testCases = [
    { worker: 'agy', score: 1, expected: 'gemini-3.8-flash-low' },
    { worker: 'agy', score: 3, expected: 'gemini-3.8-flash-medium' },
    { worker: 'agy', score: undefined, expected: 'gemini-3.8-flash-medium' },
    { worker: 'agy', score: 4, expected: 'gemini-3.8-flash-high' },
    { worker: 'agy', score: 5, expected: 'gemini-3.8-flash-high' },
    { worker: 'devin', score: 1, expected: 'swe-2-flash-medium' },
    { worker: 'devin', score: 3, expected: 'swe-2-medium' },
    { worker: 'devin', score: 4, expected: 'swe-2-high' },
    { worker: 'devin', score: 5, expected: 'swe-2-max' },
    { worker: 'codex', score: 1, expected: 'o3' },
    { worker: 'codex', score: 3, expected: 'gpt-5.6-terra' },
    { worker: 'codex', score: undefined, expected: 'gpt-5.6-terra' },
    { worker: 'codex', score: 4, expected: 'gpt-5.6-terra' },
    { worker: 'codex', score: 5, expected: 'gpt-5.6-terra' },
  ];

  for (const tc of testCases) {
    it(`${tc.worker} score ${tc.score ?? 'undefined'} ⇒ ${tc.expected}`, () => {
      const deps = makeDeps(tc.worker === 'agy' ? agyLive : tc.worker === 'devin' ? devinLive : codexLive, tc.worker);
      const needs = tc.score !== undefined ? { tier: 'standard' as CapabilityTier, score: tc.score as EffortScore } : undefined;
      const res = resolveHopModel(tc.worker, needs, deps);
      assert.equal(res.model, tc.expected, `expected ${tc.expected}, got ${res.model}`);
    });
  }
});

describe('resolveHopModel — explicit effortScore overrides needs.score for the suffix pick', () => {
  const agyLive = ['gemini-3.8-flash-high', 'gemini-3.8-flash-medium', 'gemini-3.8-flash-low', 'claude-sonnet-4-6', 'claude-opus-4-6-thinking', 'gpt-oss-120b-medium'];

  function makeDeps(live: string[], worker: string) {
    return {
      catalog: {
        version: 1 as const,
        generatedAt: new Date().toISOString(),
        workers: {
          [worker]: {
            live,
            aliases: [],
            probed: true,
            source: 'test',
          },
        },
        deprecated: {},
      },
      prefs: { workers: {}, global: {}, cli: {}, model: {} },
      runtime: null,
    };
  }

  it('with effortScore=4 and needs.score=1 ⇒ gemini-3.8-flash-high', () => {
    const deps = makeDeps(agyLive, 'agy');
    const needs = { tier: 'standard' as CapabilityTier, score: 1 as EffortScore };
    const res = resolveHopModel('agy', needs, deps, 4);
    assert.equal(res.model, 'gemini-3.8-flash-high');
  });

  it('without effortScore and needs.score=1 ⇒ gemini-3.8-flash-low', () => {
    const deps = makeDeps(agyLive, 'agy');
    const needs = { tier: 'standard' as CapabilityTier, score: 1 as EffortScore };
    const res = resolveHopModel('agy', needs, deps);
    assert.equal(res.model, 'gemini-3.8-flash-low');
  });
});