// Resolution seam unit tests (SPEC 2026-10-29 §1 WP1, R0-R4).
// Pure: deps are constructed as literals; NO real spawns, NO IO beyond the
// one loadModelResolutionDeps(temp-home) end-to-end read.

import { describe, it, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { resolveHopModel, loadModelResolutionDeps } from '../src/lib/model-router/model-resolution.js';
import type { ModelResolutionDeps } from '../src/lib/model-router/model-resolution.js';
import type { ModelCatalogFile } from '../src/lib/model-catalog.js';
import type { ModelCapabilitiesFile } from '../src/lib/model-capabilities.js';
import type { ModelPrefs } from '../src/model-prefs.js';

const EMPTY_PREFS: ModelPrefs = { cli: {}, model: {} };

function zclaudeCatalog(): ModelCatalogFile {
  return {
    version: 1,
    generatedAt: '2026-10-29T00:00:00Z',
    workers: {
      zclaude: {
        live: ['glm-5.3', 'glm-5.3[1m]', 'glm-5.3-flash'],
        source: 'spec-fixture',
        probed: true,
        default: 'glm-5.3',
        aliases: ['glm-5.3[1m]'],
      },
    },
    deprecated: {},
  };
}

function agyCatalog(): ModelCatalogFile {
  return {
    version: 1,
    generatedAt: '2026-10-29T00:00:00Z',
    workers: {
      agy: {
        live: ['gemini-3.8-flash-high', 'gemini-3.8-flash-low'],
        source: 'spec-fixture',
        probed: true,
        default: 'gemini-3.8-flash-high',
        aliases: [],
      },
    },
    deprecated: {},
  };
}

const zclaudeDeps: ModelResolutionDeps = { catalog: zclaudeCatalog(), prefs: EMPTY_PREFS, runtime: null };
const agyDeps: ModelResolutionDeps = { catalog: agyCatalog(), prefs: EMPTY_PREFS, runtime: null };

// ---------------------------------------------------------------------------

describe('resolveHopModel — R0 (fail-open floor)', () => {
  it('a worker with no catalog entry resolves to none (source none, not allDisabled)', () => {
    const r = resolveHopModel('not-a-worker', { tier: 'quick_lookup', score: 2 }, zclaudeDeps);
    assert.equal(r.model, undefined);
    assert.deepEqual(r.candidates, []);
    assert.equal(r.source, 'none');
    assert.equal(r.allDisabled, false);
  });

  it('a null catalog resolves to none', () => {
    const deps: ModelResolutionDeps = { catalog: null, prefs: EMPTY_PREFS, runtime: null };
    const r = resolveHopModel('zclaude', undefined, deps);
    assert.equal(r.model, undefined);
    assert.equal(r.source, 'none');
    assert.equal(r.allDisabled, false);
  });
});

describe('resolveHopModel — R1 (candidate pool: prefs filter + alias tail-demotion)', () => {
  it('prefs-disabled models drop out of the candidate pool', () => {
    const prefs: ModelPrefs = { cli: {}, model: { 'zclaude/glm-5.3': false, 'zclaude/glm-5.3[1m]': false } };
    const deps: ModelResolutionDeps = { catalog: zclaudeCatalog(), prefs, runtime: null };
    const r = resolveHopModel('zclaude', { tier: 'quick_lookup', score: 2 }, deps);
    assert.equal(r.allDisabled, false);
    assert.ok(!r.candidates.includes('glm-5.3'), 'disabled live model excluded');
    assert.ok(!r.candidates.includes('glm-5.3[1m]'), 'disabled alias excluded');
    assert.deepEqual(r.candidates, ['glm-5.3-flash'], 'only the enabled model remains');
  });

  it('with all enabled, aliases are stable-partitioned to the tail of the pool', () => {
    const r = resolveHopModel('zclaude', { tier: 'quick_lookup', score: 2 }, zclaudeDeps);
    assert.deepEqual(r.candidates, ['glm-5.3', 'glm-5.3-flash', 'glm-5.3[1m]'], 'glm-5.3[1m] demoted to the tail');
  });
});

describe('resolveHopModel — R2 (all-disabled)', () => {
  it('every live model disabled => allDisabled, no model, source none', () => {
    const prefs: ModelPrefs = {
      cli: {},
      model: {
        'zclaude/glm-5.3': false,
        'zclaude/glm-5.3[1m]': false,
        'zclaude/glm-5.3-flash': false,
      },
    };
    const deps: ModelResolutionDeps = { catalog: zclaudeCatalog(), prefs, runtime: null };
    const r = resolveHopModel('zclaude', { tier: 'quick_lookup', score: 2 }, deps);
    assert.equal(r.allDisabled, true);
    assert.equal(r.model, undefined);
    assert.equal(r.source, 'none');
    assert.deepEqual(r.candidates, []);
  });
});

describe('resolveHopModel — R3 (tier rule)', () => {
  it('zclaude speed tier (score 2) -> glm-5.3-flash', () => {
    const r = resolveHopModel('zclaude', { tier: 'quick_lookup', score: 2 }, zclaudeDeps);
    assert.equal(r.model, 'glm-5.3-flash');
    assert.equal(r.source, 'tier-rule');
  });

  it('zclaude deep tier (score 5) -> glm-5.3', () => {
    const r = resolveHopModel('zclaude', { tier: 'rich_toolchain', score: 5 }, zclaudeDeps);
    assert.equal(r.model, 'glm-5.3');
    assert.equal(r.source, 'tier-rule');
  });

  it('zclaude mid tier (score 3) -> catalog default glm-5.3', () => {
    const r = resolveHopModel('zclaude', { tier: 'standard', score: 3 }, zclaudeDeps);
    assert.equal(r.model, 'glm-5.3');
    assert.equal(r.source, 'catalog-default');
  });

  it('needs undefined -> catalog default (R3 default arm)', () => {
    const r = resolveHopModel('zclaude', undefined, zclaudeDeps);
    assert.equal(r.model, 'glm-5.3');
    assert.equal(r.source, 'catalog-default');
  });

  it('agy speed tier (score 2) -> gemini-3.8-flash-low', () => {
    const r = resolveHopModel('agy', { tier: 'quick_lookup', score: 2 }, agyDeps);
    assert.equal(r.model, 'gemini-3.8-flash-low');
    assert.equal(r.source, 'tier-rule');
  });

  it('agy deep tier (score 5) -> gemini-3.8-flash-high', () => {
    const r = resolveHopModel('agy', { tier: 'rich_toolchain', score: 5 }, agyDeps);
    assert.equal(r.model, 'gemini-3.8-flash-high');
    assert.equal(r.source, 'tier-rule');
  });
});

describe('resolveHopModel — R3 default arm edge cases', () => {
  it('a disabled catalog default is never returned at score 3 (falls to candidates[0])', () => {
    const prefs: ModelPrefs = { cli: {}, model: { 'zclaude/glm-5.3': false } };
    const deps: ModelResolutionDeps = { catalog: zclaudeCatalog(), prefs, runtime: null };
    const r = resolveHopModel('zclaude', { tier: 'standard', score: 3 }, deps);
    assert.equal(r.model, 'glm-5.3-flash', 'disabled default excluded; first candidate wins');
    assert.equal(r.source, 'candidates-first');
  });
});

describe('resolveHopModel — R4 (safety)', () => {
  it('chosen model is always a member of candidates (every arm)', () => {
    for (const score of [2, 3, 5] as const) {
      const r = resolveHopModel('zclaude', { tier: 'standard', score }, zclaudeDeps);
      assert.ok(r.model, `expected a model at score ${score}`);
      assert.ok(r.candidates.includes(r.model!), `chosen ${r.model} must be in candidates`);
    }
  });
});

describe('loadModelResolutionDeps — end-to-end read (temp PA_HOME)', () => {
  let home = '';
  before(() => { home = mkdtempSync(join(tmpdir(), 'mr-res-')); });
  after(() => { rmSync(home, { recursive: true, force: true }); });

  it('absent catalog file => null catalog, empty prefs => null runtime => R0', () => {
    const deps = loadModelResolutionDeps(home);
    assert.equal(deps.catalog, null);
    assert.deepEqual(deps.prefs, { cli: {}, model: {} });
    assert.equal(deps.runtime, null);
    const r = resolveHopModel('zclaude', undefined, deps);
    assert.equal(r.source, 'none');
    assert.equal(r.allDisabled, false);
    assert.equal(r.model, undefined);
  });

  it('present catalog file resolves the seam end-to-end', () => {
    writeFileSync(join(home, 'model-catalog.json'), JSON.stringify(zclaudeCatalog()));
    const deps = loadModelResolutionDeps(home);
    assert.deepEqual(deps.catalog?.workers.zclaude.live, ['glm-5.3', 'glm-5.3[1m]', 'glm-5.3-flash']);
    const r = resolveHopModel('zclaude', { tier: 'quick_lookup', score: 2 }, deps);
    assert.equal(r.model, 'glm-5.3-flash', 'speed tier picks the fast variant from the loaded catalog');
  });
});

// ---------------------------------------------------------------------------
// Verifier-finding gap tests (2026-10-29 WP1.5): the runtime-overlay REPLACE
// precedence, the two R3 fallback arms, and the R4 never-throws contract.

/** Shipped seed facts this block relies on (profiles-shipped.ts): glm-5.3 and
 *  glm-5.3[1m] are {reasoning .8, agentic .8, speed .5}/medium; glm-5.3-flash
 *  is {agentic .8, tool_use .7, speed 1}/fast. Candidate pool order with empty
 *  prefs: ['glm-5.3', 'glm-5.3-flash', 'glm-5.3[1m]'] (alias demoted). */

function overlay(models: Record<string, ModelCapabilitiesFile['models'][string]>): ModelCapabilitiesFile {
  return { version: 1, models };
}

describe('resolveHopModel — runtime overlay is a per-model REPLACE (verifier finding 2)', () => {
  it('overriding ONE id replaces that id entirely; other ids fall through to shipped profiles', () => {
    // The replacement carries NO speed and slow latency: under MERGE semantics
    // the shipped speed:1 would survive and glm-5.3-flash would still win at
    // score 2 — this assertion therefore discriminates REPLACE from MERGE.
    const runtime = overlay({
      'glm-5.3-flash': {
        aliases: [], strengths: { reasoning: 0.9 }, latency: 'slow',
        quotaBurn: 'heavy', cost: { kind: 'flat', basis: 'quota' }, asOf: '2026-10-29',
      },
    });
    const deps: ModelResolutionDeps = { catalog: zclaudeCatalog(), prefs: EMPTY_PREFS, runtime };
    const fast = resolveHopModel('zclaude', { tier: 'quick_lookup', score: 2 }, deps);
    assert.equal(fast.model, 'glm-5.3', 'the overlaid id lost its shipped speed => no fast candidate => candidates[0]');
    assert.equal(fast.source, 'tier-rule');
    const deep = resolveHopModel('zclaude', { tier: 'rich_toolchain', score: 5 }, deps);
    assert.equal(deep.model, 'glm-5.3', 'a NON-overlaid id still resolves via its shipped profile (reasoning .8)');
    assert.equal(deep.source, 'tier-rule');
  });
});

describe('resolveHopModel — R3 fallback arms (verifier finding 3)', () => {
  it('score<=2 with NO fast candidate in the pool => candidates[0]', () => {
    const runtime = overlay({
      'glm-5.3': {
        aliases: [], strengths: { reasoning: 0.5 }, latency: 'slow',
        quotaBurn: 'heavy', cost: { kind: 'flat', basis: 'quota' }, asOf: '2026-10-29',
      },
      'glm-5.3[1m]': {
        aliases: [], strengths: { reasoning: 0.5 }, latency: 'slow',
        quotaBurn: 'heavy', cost: { kind: 'flat', basis: 'quota' }, asOf: '2026-10-29',
      },
      'glm-5.3-flash': {
        aliases: [], strengths: { reasoning: 0.5 }, latency: 'medium',
        quotaBurn: 'light', cost: { kind: 'flat', basis: 'quota' }, asOf: '2026-10-29',
      },
    });
    const deps: ModelResolutionDeps = { catalog: zclaudeCatalog(), prefs: EMPTY_PREFS, runtime };
    const r = resolveHopModel('zclaude', { tier: 'quick_lookup', score: 2 }, deps);
    assert.equal(r.model, 'glm-5.3', 'no profile is fast => pool-order head');
    assert.equal(r.source, 'tier-rule');
  });

  it('score>=4 with an ALL-speed-only pool => the two-step fallback chain lands on candidates[0]', () => {
    const speedOnly = (): ModelCapabilitiesFile['models'][string] => ({
      aliases: [], strengths: { speed: 1 }, latency: 'fast',
      quotaBurn: 'light', cost: { kind: 'flat', basis: 'quota' }, asOf: '2026-10-29',
    });
    const runtime = overlay({
      'glm-5.3': speedOnly(),
      'glm-5.3[1m]': speedOnly(),
      'glm-5.3-flash': speedOnly(),
    });
    const deps: ModelResolutionDeps = { catalog: zclaudeCatalog(), prefs: EMPTY_PREFS, runtime };
    const r = resolveHopModel('zclaude', { tier: 'deep_reasoning', score: 5 }, deps);
    assert.equal(r.model, 'glm-5.3', 'step 1 (strong AND not speed-only) and step 2 (not speed-only) both empty => candidates[0]');
    assert.equal(r.source, 'tier-rule');
  });
});

describe('resolveHopModel — R4 never throws on malformed/partial deps (verifier finding 3d)', () => {
  const R0 = { model: undefined, candidates: [], source: 'none', allDisabled: false };

  it('deps entirely undefined => R0', () => {
    const r = resolveHopModel('zclaude', { tier: 'standard', score: 3 }, undefined as unknown as ModelResolutionDeps);
    assert.deepEqual(r, R0);
  });

  it('prefs null (throws inside R1) => caught => R0', () => {
    const deps = { catalog: zclaudeCatalog(), prefs: null, runtime: null } as unknown as ModelResolutionDeps;
    const r = resolveHopModel('zclaude', { tier: 'standard', score: 3 }, deps);
    assert.deepEqual(r, R0);
  });

  it('catalog entry whose live is not an array (throws inside R1) => caught => R0', () => {
    const bad: ModelCatalogFile = {
      version: 1,
      generatedAt: '2026-10-29T00:00:00Z',
      workers: {
        zclaude: { live: 42 as unknown as string[], source: 'broken', probed: true, default: 'glm-5.3' },
      },
      deprecated: {},
    };
    const deps: ModelResolutionDeps = { catalog: bad, prefs: EMPTY_PREFS, runtime: null };
    const r = resolveHopModel('zclaude', { tier: 'standard', score: 3 }, deps);
    assert.deepEqual(r, R0);
  });
});

// ---------------------------------------------------------------------------
// Bench-aware candidate pool (devin quota hotfix, operator-directed
// 2026-11-12): resolveHopModel must DROP candidates whose CLI carries an
// ACTIVE rate-limit bench (cli-level bench drops the whole pool; a model
// bench drops that model only). Fail-open: deps without `benches` (or empty
// sets) behave byte-identically to before. R3's cost-aware ordering is
// applied AFTER the drop and stays intact.

function benchDeps(benches: { cli: Set<string>; models: Set<string> } | undefined): ModelResolutionDeps {
  return { catalog: devinBenchCatalog(), prefs: EMPTY_PREFS, runtime: devinBenchOverlay(), ...(benches ? { benches } : {}) };
}

function devinBenchCatalog(): ModelCatalogFile {
  return {
    version: 1,
    generatedAt: '2026-11-12T00:00:00Z',
    workers: {
      devin: {
        live: ['swe-2-flash-medium', 'claude-fable-5-2-high'],
        source: 'spec-fixture',
        probed: true,
        default: 'claude-fable-5-2-high',
        aliases: [],
        details: {
          'swe-2-flash-medium': { label: 'SWE-2 Flash Medium', family: 'SWE-2 Flash', free: true },
          'claude-fable-5-2-high': { label: 'Claude Fable 5.2 High', family: 'Claude Fable 5.2', free: false },
        },
      },
    },
    deprecated: {},
  };
}

function devinBenchOverlay(): ModelCapabilitiesFile {
  return {
    version: 1,
    models: {
      'swe-2-flash-medium': { strengths: { speed: 1, agentic: 0.5 }, latency: 'fast', cost: { kind: 'per_token', inputPerM: 0, outputPerM: 0 } },
      'claude-fable-5-2-high': { strengths: { reasoning: 0.9, agentic: 0.9 }, latency: 'slow', cost: { kind: 'per_token', inputPerM: 10, outputPerM: 50 } },
    },
  } as unknown as ModelCapabilitiesFile;
}

describe('resolveHopModel — bench-aware candidate pool', () => {
  it('MB1: a cli-level bench drops the WHOLE pool (allDisabled semantics: worker ineligible)', () => {
    const r = resolveHopModel('devin', { tier: 'deep_reasoning', score: 5 }, benchDeps({ cli: new Set(['devin']), models: new Set() }));
    assert.deepEqual(r.candidates, []);
    assert.equal(r.model, undefined);
    assert.equal(r.allDisabled, true, 'an empty pool after the bench drop makes the worker ineligible');
    assert.equal(r.source, 'none');
  });

  it('MB2: a model-level bench drops ONLY that model; the R3 cost-aware pick survives on the rest', () => {
    // No bench: score 5 (strong) picks the paid fable despite cost (only strong candidate);
    // score 2 (fast) picks free swe.
    const none = benchDeps(undefined);
    assert.equal(resolveHopModel('devin', { tier: 'deep_reasoning', score: 5 }, none).model, 'claude-fable-5-2-high');
    assert.equal(resolveHopModel('devin', { tier: 'quick_lookup', score: 2 }, none).model, 'swe-2-flash-medium');
    // Bench the paid model: strong turns fall to the remaining candidate, fast turns unaffected.
    const benched = benchDeps({ cli: new Set(), models: new Set(['devin-claude-fable-5-2-high']) });
    assert.equal(resolveHopModel('devin', { tier: 'deep_reasoning', score: 5 }, benched).model, 'swe-2-flash-medium');
    assert.equal(resolveHopModel('devin', { tier: 'quick_lookup', score: 2 }, benched).model, 'swe-2-flash-medium');
    // Bench the FREE model instead: strong turns keep the paid pick (drop is per-model, not cascade).
    const freeBenched = benchDeps({ cli: new Set(), models: new Set(['devin-swe-2-flash-medium']) });
    assert.equal(resolveHopModel('devin', { tier: 'deep_reasoning', score: 5 }, freeBenched).model, 'claude-fable-5-2-high');
  });

  it('MB2b: the paid-pool bench drops paid rows but never Free rows', () => {
    const deps = benchDeps({ cli: new Set(), models: new Set(['devin-__paid__']) });
    assert.equal(resolveHopModel('devin', { tier: 'deep_reasoning', score: 5 }, deps).model, 'swe-2-flash-medium');
    assert.deepEqual(resolveHopModel('devin', { tier: 'quick_lookup', score: 2 }, deps).candidates, ['swe-2-flash-medium']);
    assert.equal(deps.catalog!.workers.devin!.details!['swe-2-flash-medium']!.free, true, 'fixture keeps a positive Free row');
    assert.equal(deps.catalog!.workers.devin!.details!['claude-fable-5-2-high']!.free, false, 'fixture keeps a positive paid row');
  });

  it('MB3: an empty/unreadable benches seam (deps without benches) behaves byte-identically to today', () => {
    const a = resolveHopModel('devin', { tier: 'deep_reasoning', score: 5 }, benchDeps(undefined));
    const b = resolveHopModel('devin', { tier: 'deep_reasoning', score: 5 }, benchDeps({ cli: new Set(), models: new Set() }));
    assert.deepEqual(b, a, 'empty bench sets filter nothing');
  });

  it('MB4: an all-benched pool empties => the R2 ineligible return, never a benched pick', () => {
    const r = resolveHopModel('devin', { tier: 'deep_reasoning', score: 5 }, benchDeps({ cli: new Set(), models: new Set(['devin-swe-2-flash-medium', 'devin-claude-fable-5-2-high']) }));
    assert.deepEqual(r.candidates, []);
    assert.equal(r.allDisabled, true);
  });
});

describe('loadModelResolutionDeps — wires the bench seam (end-to-end)', () => {
  it('an active rate-limit-state bench reaches resolveHopModel through the loaded deps', () => {
    const home = mkdtempSync(join(tmpdir(), 'mr-res-bench-'));
    try {
      writeFileSync(join(home, 'model-catalog.json'), JSON.stringify(devinBenchCatalog()));
      const until = new Date(Date.now() + 4 * 60 * 60 * 1000).toISOString();
      writeFileSync(join(home, 'rate-limit-state.json'), JSON.stringify({
        devin: { cooldown_until: until, last_event: until, reason: '[account-exhausted] devin-text', classification: 'account-exhausted' },
        'devin::claude-fable-5-2-high': { cooldown_until: until, last_event: until, reason: '[account-exhausted] devin-text', classification: 'account-exhausted' },
      }));
      const deps = loadModelResolutionDeps(home);
      assert.ok(deps.benches, 'the loaded deps carry the bench snapshot');
      assert.ok(deps.benches!.cli.has('devin'));
      const r = resolveHopModel('devin', { tier: 'deep_reasoning', score: 5 }, deps);
      assert.deepEqual(r.candidates, [], 'cli bench drops the whole pool through the real read path');
      // And a model-only bench drops just that model.
      writeFileSync(join(home, 'rate-limit-state.json'), JSON.stringify({
        'devin::claude-fable-5-2-high': { cooldown_until: until, last_event: until, reason: 'x', classification: 'account-exhausted' },
      }));
      const deps2 = loadModelResolutionDeps(home);
      const r2 = resolveHopModel('devin', { tier: 'deep_reasoning', score: 5 }, deps2);
      assert.deepEqual(r2.candidates, ['swe-2-flash-medium']);
      assert.equal(r2.model, 'swe-2-flash-medium');
    } finally {
      rmSync(home, { recursive: true, force: true });
    }
  });
});
