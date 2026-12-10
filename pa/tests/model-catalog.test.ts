// model-catalog — tolerant reader + roster-status + default-model resolution tests (WP1, 2026-10-26).
//
// Tests the pure-resolution module `pa/src/lib/model-catalog.ts`: modelCatalogPath,
// readModelCatalogFile (sync tolerant), catalogStatus, resolveDefaultModel,
// readDefaultModels. Uses the dynamic-import idiom so the red-first run compiles
// under noEmitOnError even when the module is not yet emitted, failing at runtime.

import { describe, it, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { writeFile, mkdir } from 'fs/promises';
import { join } from 'path';
import { createTempPaHome, cleanup } from './helpers.js';

const NOW = new Date('2026-01-07T07:00:00Z').getTime();
const ISO_NOW = new Date(NOW).toISOString();

const CATALOG_MODULE_SPEC: string = '../src/lib/model-catalog.js';
// eslint-disable-next-line @typescript-eslint/no-explicit-any
async function loadCatalogMod(): Promise<any> {
  return await import(CATALOG_MODULE_SPEC);
}

/** Build a full catalog object for pure-function tests. */
function makeCatalog(workers: Record<string, {
  live?: string[]; source?: string; probed?: boolean; default?: string; note?: string;
}> = {}): any {
  return {
    version: 1,
    generatedAt: ISO_NOW,
    workers: Object.fromEntries(
      Object.entries(workers).map(([k, v]) => [
        k,
        { live: v.live ?? [], source: v.source ?? 'test', probed: v.probed ?? false, ...(v.default ? { default: v.default } : {}), ...(v.note ? { note: v.note } : {}) },
      ]),
    ),
    deprecated: {},
  };
}

let home = '';

beforeEach(async () => {
  home = await createTempPaHome();
});

afterEach(async () => {
  await cleanup(home);
});

// ---------------------------------------------------------------------------
// modelCatalogPath
// ---------------------------------------------------------------------------

describe('modelCatalogPath', () => {
  it('appends model-catalog.json to the given home', async () => {
    const mod = await loadCatalogMod();
    const p = mod.modelCatalogPath('/tmp/some-home');
    assert.equal(p, join('/tmp/some-home', 'model-catalog.json'));
  });
});

// ---------------------------------------------------------------------------
// readModelCatalogFile — tolerant reader truth table
// ---------------------------------------------------------------------------

describe('readModelCatalogFile — tolerant reader', () => {
  it('missing file returns null (never throws)', async () => {
    const mod = await loadCatalogMod();
    const path = join(home, 'model-catalog.json');
    const result = mod.readModelCatalogFile(path);
    assert.equal(result, null);
  });

  it('corrupt JSON returns null', async () => {
    const mod = await loadCatalogMod();
    const path = join(home, 'model-catalog.json');
    await writeFile(path, '{ not valid json', 'utf8');
    const result = mod.readModelCatalogFile(path);
    assert.equal(result, null);
  });

  it('wrong version returns null', async () => {
    const mod = await loadCatalogMod();
    const path = join(home, 'model-catalog.json');
    await writeFile(
      path,
      JSON.stringify({ version: 2, generatedAt: ISO_NOW, workers: {}, deprecated: {} }),
      'utf8',
    );
    const result = mod.readModelCatalogFile(path);
    assert.equal(result, null);
  });

  it('non-object workers returns null', async () => {
    const mod = await loadCatalogMod();
    const path = join(home, 'model-catalog.json');
    await writeFile(
      path,
      JSON.stringify({ version: 1, generatedAt: ISO_NOW, workers: ['not-an-object'], deprecated: {} }),
      'utf8',
    );
    const result = mod.readModelCatalogFile(path);
    assert.equal(result, null);
  });

  it('missing generatedAt returns null', async () => {
    const mod = await loadCatalogMod();
    const path = join(home, 'model-catalog.json');
    await writeFile(
      path,
      JSON.stringify({ version: 1, workers: {}, deprecated: {} }),
      'utf8',
    );
    const result = mod.readModelCatalogFile(path);
    assert.equal(result, null);
  });

  it('valid file returns the parsed object', async () => {
    const mod = await loadCatalogMod();
    const path = join(home, 'model-catalog.json');
    const valid = { version: 1, generatedAt: ISO_NOW, workers: { zclaude: { live: ['glm-5.3'], source: 'test', probed: false, default: 'glm-5.3' } }, deprecated: {} };
    await writeFile(path, JSON.stringify(valid), 'utf8');
    const result = mod.readModelCatalogFile(path);
    assert.ok(result, 'valid file should return a parsed object');
    assert.equal(result.version, 1);
    assert.equal(result.workers['zclaude'].default, 'glm-5.3');
  });

  it('null catalog argument returns null', async () => {
    const mod = await loadCatalogMod();
    const result = mod.readModelCatalogFile(undefined as unknown as undefined);
    // No file exists at the default PA_HOME path, so this is null.
    assert.equal(result, null);
  });
});

// ---------------------------------------------------------------------------
// catalogStatus — per-worker + aggregate predicate table
// ---------------------------------------------------------------------------

describe('catalogStatus', () => {
  const cat = makeCatalog({
    zclaude: { live: ['glm-5.3', 'glm-5.3[1m]'], probed: false },
    claude: { live: ['opus', 'sonnet'], probed: false },
  });

  it('id in live → live', async () => {
    const mod = await loadCatalogMod();
    assert.equal(mod.catalogStatus(cat, 'glm-5.3', ['zclaude']), 'live');
  });

  it('id not in live but entry exists → retired', async () => {
    const mod = await loadCatalogMod();
    assert.equal(mod.catalogStatus(cat, 'glm-4.7', ['zclaude']), 'retired');
  });

  it('worker with no catalog entry → unknown', async () => {
    const mod = await loadCatalogMod();
    assert.equal(mod.catalogStatus(cat, 'glm-5.3', ['devin']), 'unknown');
  });

  it('any live wins over retired across multiple workers', async () => {
    const mod = await loadCatalogMod();
    // glm-5.3 is live in zclaude but retired in claude (not in its live set)
    assert.equal(mod.catalogStatus(cat, 'glm-5.3', ['zclaude', 'claude']), 'live');
  });

  it('all retired across workers → retired', async () => {
    const mod = await loadCatalogMod();
    // glm-4.7 is not live in zclaude (entry exists) or claude (entry exists)
    assert.equal(mod.catalogStatus(cat, 'glm-4.7', ['zclaude', 'claude']), 'retired');
  });

  it('all unknown (no entries for any worker) → unknown', async () => {
    const mod = await loadCatalogMod();
    assert.equal(mod.catalogStatus(cat, 'glm-5.3', ['devin', 'codex']), 'unknown');
  });

  it('empty workers array → unknown', async () => {
    const mod = await loadCatalogMod();
    assert.equal(mod.catalogStatus(cat, 'glm-5.3', []), 'unknown');
  });

  it('null catalog → unknown for any worker', async () => {
    const mod = await loadCatalogMod();
    assert.equal(mod.catalogStatus(null, 'glm-5.3', ['zclaude']), 'unknown');
    assert.equal(mod.catalogStatus(undefined, 'glm-5.3', ['zclaude']), 'unknown');
  });

  it('mixed live + unknown → live', async () => {
    const mod = await loadCatalogMod();
    // zclaude has entry (live), devin has no entry (unknown)
    assert.equal(mod.catalogStatus(cat, 'glm-5.3', ['zclaude', 'devin']), 'live');
  });

  it('mixed retired + unknown → retired', async () => {
    const mod = await loadCatalogMod();
    // zclaude has entry (glm-5.3 retired in zclaude? no — it's live in zclaude)
    // Use a model that's retired in zclaude (entry exists) and devin has no entry
    assert.equal(mod.catalogStatus(cat, 'glm-4.7', ['zclaude', 'devin']), 'retired');
  });
});

// ---------------------------------------------------------------------------
// resolveDefaultModel — resolution order
// ---------------------------------------------------------------------------

describe('resolveDefaultModel', () => {
  it('explicit default beats first live', async () => {
    const mod = await loadCatalogMod();
    const cat = makeCatalog({
      claude: { live: ['opus', 'sonnet'], probed: false, default: 'sonnet' },
    });
    assert.equal(mod.resolveDefaultModel(cat, 'claude'), 'sonnet');
  });

  it('no default falls back to first live entry', async () => {
    const mod = await loadCatalogMod();
    const cat = makeCatalog({
      zclaude: { live: ['glm-5.3', 'glm-5.3-flash'], probed: false },
    });
    assert.equal(mod.resolveDefaultModel(cat, 'zclaude'), 'glm-5.3');
  });

  it('no entry returns undefined', async () => {
    const mod = await loadCatalogMod();
    const cat = makeCatalog({
      zclaude: { live: ['glm-5.3'], probed: false },
    });
    assert.equal(mod.resolveDefaultModel(cat, 'claude'), undefined);
  });

  it('null catalog returns undefined', async () => {
    const mod = await loadCatalogMod();
    assert.equal(mod.resolveDefaultModel(null, 'zclaude'), undefined);
    assert.equal(mod.resolveDefaultModel(undefined, 'zclaude'), undefined);
  });

  it('empty live and no default returns undefined', async () => {
    const mod = await loadCatalogMod();
    const cat = makeCatalog({
      broken: { live: [], probed: false },
    });
    assert.equal(mod.resolveDefaultModel(cat, 'broken'), undefined);
  });
});

// ---------------------------------------------------------------------------
// readDefaultModels — fresh read per call
// ---------------------------------------------------------------------------

describe('readDefaultModels', () => {
  it('returns a map of worker → resolved default', async () => {
    const mod = await loadCatalogMod();
    const cat = makeCatalog({
      zclaude: { live: ['glm-5.3', 'glm-5.3-flash'], probed: false, default: 'glm-5.3' },
      claude: { live: ['opus', 'sonnet'], probed: false, default: 'opus' },
      kgzclaude: { live: ['glm-5.3-flash'], probed: false },
    });
    const path = join(home, 'model-catalog.json');
    await writeFile(path, JSON.stringify(cat), 'utf8');
    const result = mod.readDefaultModels(home);
    assert.equal(result['zclaude'], 'glm-5.3');
    assert.equal(result['claude'], 'opus');
    assert.equal(result['kgzclaude'], 'glm-5.3-flash'); // first-live fallback
  });

  it('absent file returns {}', async () => {
    const mod = await loadCatalogMod();
    const result = mod.readDefaultModels(home);
    assert.deepEqual(result, {});
  });

  it('corrupt file returns {}', async () => {
    const mod = await loadCatalogMod();
    const path = join(home, 'model-catalog.json');
    await writeFile(path, '{ broken', 'utf8');
    const result = mod.readDefaultModels(home);
    assert.deepEqual(result, {});
  });
});

// ---------------------------------------------------------------------------
// 2026-11-28: z.ai credit fields are additive — new files keep them, old files
// (no pricing fields) still parse exactly as before.
// ---------------------------------------------------------------------------

describe('z.ai credit metadata in the tolerant reader', () => {
  it('readModelCatalogFile keeps credits, offPeakFactor, peakWindowUtc and relativeCost', async () => {
    const mod = await loadCatalogMod();
    const path = join(home, 'model-catalog.json');
    const pricing = {
      credits: { input: 4.6, cachedInput: 1.1, output: 16 },
      offPeakFactor: 0.5,
      peakWindowUtc: 'Mon-Fri 06:00-10:00',
      relativeCost: 1.0,
    };
    await writeFile(path, JSON.stringify({
      version: 1,
      generatedAt: ISO_NOW,
      workers: {
        zclaude: {
          live: ['glm-5.4[1m]'],
          source: 'zclaude resolver cache',
          probed: false,
          default: 'glm-5.4[1m]',
          details: { 'glm-5.4[1m]': pricing },
        },
      },
      deprecated: {},
    }), 'utf8');
    const result = mod.readModelCatalogFile(path);
    assert.ok(result, 'priced catalog still parses');
    assert.deepEqual(result.workers['zclaude'].details['glm-5.4[1m]'], pricing, 'every new field survives the reader');
  });

  it('an old catalog with no pricing fields still parses with them absent', async () => {
    const mod = await loadCatalogMod();
    const path = join(home, 'model-catalog.json');
    await writeFile(path, JSON.stringify({
      version: 1,
      generatedAt: ISO_NOW,
      workers: {
        zclaude: {
          live: ['glm-5.3[1m]', 'glm-5.3-flash[1m]'],
          source: 'legacy static catalog (read 2026-10-28)',
          probed: false,
          default: 'glm-5.3[1m]',
          details: { 'glm-5.3[1m]': { label: 'GLM-5.3 1M' } },
        },
      },
      deprecated: {},
    }), 'utf8');
    const result = mod.readModelCatalogFile(path);
    assert.ok(result, 'old catalog parses unchanged');
    const detail = result.workers['zclaude'].details['glm-5.3[1m]'] as Record<string, unknown>;
    assert.equal(detail.label, 'GLM-5.3 1M');
    assert.equal('credits' in detail, false);
    assert.equal('offPeakFactor' in detail, false);
    assert.equal('peakWindowUtc' in detail, false);
    assert.equal('relativeCost' in detail, false);
  });
});

// ---------------------------------------------------------------------------
// 2026-11-28 brief 04: CLI-catalog metadata fields are additive in the reader.
// ---------------------------------------------------------------------------

describe('CLI catalog metadata in the tolerant reader', () => {
  it('keeps every new CLI metadata field verbatim', async () => {
    const mod = await loadCatalogMod();
    const path = join(home, 'model-catalog.json');
    const meta = {
      label: 'Opus 5.5', family: 'opus', section: 'main', effortLevels: ['low', 'medium', 'high'],
      defaultEffort: 'medium', thinking: 'effort', minCliVersion: '2.1.280', fastMode: true,
      capabilities: ['web_search'], usageNotice: 'usage note', usageMultiplierAtLeast: { max: 3.5 },
      recommendedEffort: 'medium', priority: 2, inputModalities: ['text', 'image'],
      priceSource: 'models.dev', priceFetchedAt: ISO_NOW, releaseDate: '2026-11-28',
      status: 'active', toolCall: true, reasoning: true, attachment: true,
      cacheWritePerM: 1.25,
      priceTiers: [{ aboveContextTokens: 200000, inputPerM: 1, outputPerM: 5, cachedInputPerM: 0.1, cacheWritePerM: 1.25 }],
    };
    await writeFile(path, JSON.stringify({
      version: 1,
      generatedAt: ISO_NOW,
      workers: { claude: { live: ['claude-opus-5-5'], source: 'Claude Code model catalog', probed: false, default: 'claude-opus-5-5', details: { 'claude-opus-5-5': meta } } },
      deprecated: {},
    }), 'utf8');
    const result = mod.readModelCatalogFile(path);
    assert.ok(result, 'catalog with CLI metadata still parses');
    assert.deepEqual(result.workers['claude'].details['claude-opus-5-5'], meta, 'every CLI metadata field survives the reader');
  });

  it('an old catalog without CLI metadata still parses with those fields absent', async () => {
    const mod = await loadCatalogMod();
    const path = join(home, 'model-catalog.json');
    await writeFile(path, JSON.stringify({
      version: 1,
      generatedAt: ISO_NOW,
      workers: { claude: { live: ['opus'], source: 'legacy', probed: false, default: 'opus', details: { opus: { label: 'Opus' } } } },
      deprecated: {},
    }), 'utf8');
    const result = mod.readModelCatalogFile(path);
    assert.ok(result, 'legacy catalog parses unchanged');
    const detail = result.workers['claude'].details['opus'] as Record<string, unknown>;
    assert.equal(detail.label, 'Opus');
    assert.equal('effortLevels' in detail, false);
    assert.equal('usageMultiplierAtLeast' in detail, false);
    assert.equal('priceTiers' in detail, false);
  });
});

// ---------------------------------------------------------------------------
// 2026-12-04 F2: catalogContentHealth — the pure content-health classifier.
// ---------------------------------------------------------------------------

describe('catalogContentHealth (F2, 2026-12-04)', () => {
  const EMPTY = { status: 'unusable', fresh: [], stale: [], unverified: [], broken: [] };

  it('1. null/undefined catalog => unusable with empty lists', async () => {
    const mod = await loadCatalogMod();
    assert.deepEqual(mod.catalogContentHealth(null), EMPTY);
    assert.deepEqual(mod.catalogContentHealth(undefined), EMPTY);
  });

  it('2. workers {} => unusable (an empty roster is not a legitimate lineup)', async () => {
    const mod = await loadCatalogMod();
    assert.deepEqual(mod.catalogContentHealth({ workers: {} } as any), EMPTY);
  });

  it('3. fresh + carried + unverified => ok with the three lists', async () => {
    const mod = await loadCatalogMod();
    const catalog = makeCatalog({
      fakea: { live: ['ma'], source: 'live probe: fake models', probed: true },
      fakeb: { live: ['mb'], source: `${mod.STALE_LINEUP_SOURCE_PREFIX} from the previous catalog (probe failed)` },
      fakec: { live: ['mc'], source: mod.UNVERIFIED_LINEUP_SOURCE },
    });
    assert.deepEqual(mod.catalogContentHealth(catalog), { status: 'ok', fresh: ['fakea'], stale: ['fakeb'], unverified: ['fakec'], broken: [] });
  });

  it('4. carried + unverified only => unusable with the same lists', async () => {
    const mod = await loadCatalogMod();
    const catalog = makeCatalog({
      fakeb: { live: ['mb'], source: `${mod.STALE_LINEUP_SOURCE_PREFIX} from the previous catalog (probe failed)` },
      fakec: { live: ['mc'], source: mod.UNVERIFIED_LINEUP_SOURCE },
    });
    const health = mod.catalogContentHealth(catalog);
    assert.equal(health.status, 'unusable');
    assert.deepEqual(
      { fresh: health.fresh, stale: health.stale, unverified: health.unverified, broken: health.broken },
      { fresh: [], stale: ['fakeb'], unverified: ['fakec'], broken: [] },
    );
  });

  it('5. a string entry and an empty-live entry are broken; no fresh worker => unusable', async () => {
    const mod = await loadCatalogMod();
    const catalog: any = {
      version: 1,
      generatedAt: ISO_NOW,
      workers: { fakebad: 'oops', fakeempty: { live: [], source: 'whatever', probed: false } },
      deprecated: {},
    };
    const health = mod.catalogContentHealth(catalog);
    assert.deepEqual(health.broken, ['fakebad', 'fakeempty']);
    assert.equal(health.status, 'unusable');
  });

  it('6. the two source constants', async () => {
    const mod = await loadCatalogMod();
    assert.equal(mod.STALE_LINEUP_SOURCE_PREFIX, 'stale cached lineup');
    assert.equal(mod.UNVERIFIED_LINEUP_SOURCE, 'config values (unverified lineup)');
  });
});
