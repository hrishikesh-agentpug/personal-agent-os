// Tests for the model-catalog roster gate in mergeProfiles (model-SOT WP-2).
// Verifies: retired models lose all strengths (shipped + researched),
// catalog defaults beat workerDefaults, fail-open when catalog absent,
// and scoreCandidates gives retired-model rows neutral fit.
//
// Every case runs in a temp PA_HOME (createTempPaHome) — no live ~/.pa
// is touched. Catalog fixtures are constructed in-memory and passed directly
// to mergeProfiles/resolveShippedModelId; the file-read path (readModelCatalogFile)
// is exercised only by (c). Fixed fixture clock NOW, never Date.now().

import { describe, it, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import {
  mergeProfiles,
  resolveShippedModelId,
  type ProfileStoreFile,
} from '../src/lib/model-router/profiles.js';
import {
  type ModelCatalogFile,
  readModelCatalogFile,
  catalogStatus,
  workersForModel,
} from '../src/lib/model-catalog.js';
import type { ModelCapabilitiesFile } from '../src/lib/model-capabilities.js';
import {
  resolveScoring,
  scoreCandidates,
  type ResolvedScoring,
} from '../src/lib/model-router/scoring.js';
import { SHIPPED_PROFILES } from '../src/lib/model-router/profiles-shipped.js';
import { createTempPaHome, cleanup } from './helpers.js';
import type { ModelRouterPolicyRow } from '../src/types.js';

const NOW = new Date('2026-01-07T07:00:00Z').getTime();

function zclaudeCatalog(): ModelCatalogFile {
  return {
    version: 1,
    generatedAt: '2026-01-07T00:00:00Z',
    workers: {
      zclaude: { live: ['glm-5.3', 'glm-5.3[1m]'], source: 'static', probed: false, default: 'glm-5.3' },
    },
    // Retired cards attribute through `deprecated` (model-capability-SOT §Q4):
    // workersForModel only sees glm-4.7 → zclaude via this map.
    deprecated: {
      zclaude: { 'glm-4.7': { lastSeenAt: '2026-01-07T00:00:00Z', lastSource: 'declared' } },
    },
  };
}

function devinCatalog(): ModelCatalogFile {
  return {
    version: 1,
    generatedAt: '2026-01-07T00:00:00Z',
    workers: {
      devin: { live: ['swe-2', 'swe-2-max'], source: 'probe', probed: true, default: 'swe-2' },
    },
    deprecated: {},
  };
}

function claudeCatalog(): ModelCatalogFile {
  return {
    version: 1,
    generatedAt: '2026-01-07T00:00:00Z',
    workers: {
      claude: { live: ['opus', 'sonnet', 'haiku', 'fable'], source: 'static', probed: false, default: 'opus' },
    },
    deprecated: {},
  };
}

function storeWithResearched(modelId: string, value: number): ProfileStoreFile {
  return {
    schemaVersion: 1,
    researched: {
      models: {
        [modelId]: {
          strengths: {
            reasoning: { value, asOf: '2026-01-05', sources: ['https://example.com/r'] },
          },
        },
      },
      clis: {},
    },
    measured: { asOf: new Date(NOW).toISOString(), window_days: 14, byWorker: {}, byWorkerModel: {} },
  };
}

let home = '';
beforeEach(async () => {
  home = await createTempPaHome();
});
afterEach(async () => {
  await cleanup(home);
});

describe('model-router-profiles-catalog (WP-2 named regressions)', () => {
  it('(a) catalog-retired zclaude model (glm-4.7) has no strengths; live (glm-5.3) keeps shipped', () => {
    const catalog = zclaudeCatalog();
    assert.equal(catalogStatus(catalog, 'glm-4.7', ['zclaude']), 'retired');
    assert.equal(catalogStatus(catalog, 'glm-5.3', ['zclaude']), 'live');
    const merged = mergeProfiles(undefined, NOW, { catalog });
    assert.deepEqual(merged.lookup('zclaude', 'glm-4.7').strengths, {},
      'retired model: no shipped strengths even though the card exists');
    assert.deepEqual(merged.lookup('zclaude', 'glm-5.3').strengths,
      { reasoning: 0.8, agentic: 0.8, tool_use: 0.7, speed: 0.5 },
      'live model: keeps its shipped strengths');
  });

  it('(b) devin catalog default (swe-2) beats stale workerDefaults (deepseek-v4-1-flash-max)', () => {
    const catalog = devinCatalog();
    assert.equal(resolveShippedModelId('devin', undefined, catalog), 'swe-2');
    assert.equal(resolveShippedModelId('devin', undefined, undefined), 'deepseek-v4-1-flash-max',
      'without catalog, the stale workerDefault applies');
    const merged = mergeProfiles(undefined, NOW, { catalog });
    assert.deepEqual(merged.lookup('devin').strengths, {},
      'swe-2 is not a shipped id — empty strengths via the catalog default');
  });

  it('(c) absent catalog file ⇒ fail-open (claude defaults to sonnet, identical to today)', () => {
    assert.equal(readModelCatalogFile(), null, 'no catalog file in temp PA_HOME');
    assert.equal(resolveShippedModelId('claude', undefined, null), 'sonnet',
      'null catalog ⇒ workerDefaults fallback');
    assert.equal(SHIPPED_PROFILES.workerDefaults.claude, 'sonnet');
    const merged = mergeProfiles(undefined, NOW, { catalog: null });
    assert.deepEqual(merged.lookup('claude').strengths, SHIPPED_PROFILES.models['sonnet'].strengths,
      'fail-open: claude/lookup returns sonnet strengths, byte-identical to pre-catalog');
  });

  it('(d) catalog default (opus) beats workerDefaults (sonnet) for claude', () => {
    const catalog = claudeCatalog();
    assert.equal(resolveShippedModelId('claude', undefined, catalog), 'opus',
      'catalog default wins over workerDefaults');
    assert.equal(resolveShippedModelId('claude', undefined, undefined), 'sonnet',
      'without catalog, workerDefaults.claude = sonnet');
    const merged = mergeProfiles(undefined, NOW, { catalog });
    assert.deepEqual(merged.lookup('claude').strengths,
      { reasoning: 0.8, agentic: 0.8, tool_use: 0.7, speed: 0.2 },
      'opus shipped strengths (speed=0.2, slow)');
  });

  it('(e) a researched row for a retired id contributes no strengths', () => {
    const catalog = zclaudeCatalog();
    const store = storeWithResearched('glm-4.7', 0.95);
    // Retired by catalog: neither shipped nor researched strengths surface.
    const merged = mergeProfiles(store, NOW, { catalog });
    assert.deepEqual(merged.lookup('zclaude', 'glm-4.7').strengths, {},
      'retired model: researched 0.95 is stripped along with shipped');
    // Without catalog: the researched 0.95 IS used (fail-open, gate not applied).
    const mergedNoCatalog = mergeProfiles(store, NOW, {});
    assert.equal(mergedNoCatalog.lookup('zclaude', 'glm-4.7').strengths.reasoning, 0.95,
      'no catalog: researched strength surfaces (proves the gate was what stripped it)');
  });

  it('(f) scoreCandidates gives a retired-model row neutral fit (0.5)', () => {
    const catalog = zclaudeCatalog();
    const merged = mergeProfiles(undefined, NOW, { catalog });
    const scoring: ResolvedScoring = resolveScoring(undefined);
    const table: ModelRouterPolicyRow[] = [
      { worker: 'zclaude', model: 'glm-4.7', max_tier: 'deep_reasoning', max_score: 5 },
      { worker: 'zclaude', model: 'glm-5.3', max_tier: 'deep_reasoning', max_score: 5 },
    ];
    const scored = scoreCandidates({
      needs: { tier: 'standard', score: 3 },
      table,
      chainP: {},
      profiles: merged,
      headroom: new Map([['zclaude', 1.0]]),
      scoring,
    });
    const retired = scored.find((r) => r.row.model === 'glm-4.7');
    const live = scored.find((r) => r.row.model === 'glm-5.3');
    assert.ok(retired, 'glm-4.7 row must appear in scored output');
    assert.ok(live, 'glm-5.3 row must appear in scored output');
    assert.equal(retired!.fit, 0.5, 'retired model: neutral fit (standard tier, no strengths)');
    assert.equal(live!.fit, 0.8, 'live model: shipped agentic+reasoning mean = 0.8');
  });
});

// ---------------------------------------------------------------------------
// Capability/roster split (model-capability-SOT §Q1, 2026-10-27)
// ---------------------------------------------------------------------------

describe('model-capability-SOT (runtime overlay + catalog-derived workers)', () => {
  it('runtime capabilities overlay overrides the shipped seed for a model', () => {
    const runtime: ModelCapabilitiesFile = {
      version: 1,
      models: {
        'glm-5.3': {
          aliases: [], strengths: { reasoning: 0.95 }, latency: 'fast',
          quotaBurn: 'light', cost: { kind: 'flat', basis: 'quota' }, asOf: '2026-10-27',
        },
      },
    };
    const merged = mergeProfiles(undefined, NOW, { catalog: zclaudeCatalog(), runtime });
    const { strengths } = merged.lookup('zclaude', 'glm-5.3');
    assert.equal(strengths.reasoning, 0.95, 'runtime overlay overrides seed reasoning');
    assert.equal(strengths.agentic, undefined, 'runtime overlay replaces seed entirely (per-model REPLACE)');
  });

  it('retired card still gated: catalog-derived workers give retired status, no strengths', () => {
    // Gate 6 regression guard: attribution now comes from the catalog's
    // live ∪ deprecated sets (workersForModel), never a shipped `workers` field.
    const catalog: ModelCatalogFile = {
      version: 1, generatedAt: '2026-01-07T00:00:00Z',
      workers: { zclaude: { live: ['glm-5.3'], source: 'fixture', probed: false } },
      deprecated: { zclaude: { 'glm-4.7': { lastSeenAt: '2026-01-07T00:00:00Z', lastSource: 'declared' } } },
    };
    assert.deepEqual(workersForModel(catalog, 'glm-4.7'), ['zclaude']);
    const merged = mergeProfiles(undefined, NOW, { catalog });
    const { strengths } = merged.lookup('zclaude', 'glm-4.7');
    assert.deepEqual(strengths, {}, 'retired model has no strengths (catalog-derived retired gate)');
  });
});
