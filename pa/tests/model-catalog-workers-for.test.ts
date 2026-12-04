// workersForModel — catalog-derived worker attribution tests (model-capability-SOT
// WP-1, 2026-10-27). The shipped seed and the runtime capabilities file carry NO
// `workers` field; this pure function is the SINGLE source of "worker W serves
// model M", derived from each catalog worker's `live` ∪ `deprecated`.
//
// House style: dynamic-import idiom (the red-first run compiles under
// noEmitOnError and fails at runtime), fixture catalogs constructed in-memory —
// workersForModel is pure (no I/O), so no PA_HOME is needed, but the suite-wide
// temp-home setup is kept for convention.

import { describe, it, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { createTempPaHome, cleanup } from './helpers.js';

const CATALOG_MODULE_SPEC: string = '../src/lib/model-catalog.js';
// eslint-disable-next-line @typescript-eslint/no-explicit-any
async function loadCatalogMod(): Promise<any> {
  return await import(CATALOG_MODULE_SPEC);
}

let home = '';

beforeEach(async () => {
  home = await createTempPaHome();
});

afterEach(async () => {
  await cleanup(home);
});

describe('workersForModel', () => {
  it('null/undefined catalog returns []', async () => {
    const mod = await loadCatalogMod();
    assert.deepEqual(mod.workersForModel(null, 'glm-5.3-flash'), []);
    assert.deepEqual(mod.workersForModel(undefined, 'glm-5.3-flash'), []);
  });

  it('glm-5.3-flash resolves to BOTH zclaude and kgzclaude (Q3: the drift case)', async () => {
    const mod = await loadCatalogMod();
    const catalog = {
      version: 1,
      generatedAt: '2026-01-07T00:00:00Z',
      workers: {
        zclaude: { live: ['glm-5.3', 'glm-5.3-flash'], source: 'fixture', probed: false },
        kgzclaude: { live: ['glm-5.3-flash'], source: 'fixture', probed: false },
      },
      deprecated: {},
    };
    assert.deepEqual(mod.workersForModel(catalog, 'glm-5.3-flash'), ['zclaude', 'kgzclaude']);
  });

  it('a deprecated-only id still attributes to its worker (retired-card attribution)', async () => {
    const mod = await loadCatalogMod();
    const catalog = {
      version: 1,
      generatedAt: '2026-01-07T00:00:00Z',
      workers: {
        zclaude: { live: ['glm-5.3'], source: 'fixture', probed: false },
      },
      deprecated: { zclaude: { 'glm-4.7': { lastSeenAt: '2026-01-07T00:00:00Z', lastSource: 'declared' } } },
    };
    assert.deepEqual(mod.workersForModel(catalog, 'glm-4.7'), ['zclaude']);
  });

  it('a model id absent from every live and deprecated set returns []', async () => {
    const mod = await loadCatalogMod();
    const catalog = {
      version: 1,
      generatedAt: '2026-01-07T00:00:00Z',
      workers: {
        zclaude: { live: ['glm-5.3'], source: 'fixture', probed: false },
      },
      deprecated: { zclaude: { 'glm-4.7': { lastSeenAt: '2026-01-07T00:00:00Z', lastSource: 'declared' } } },
    };
    assert.deepEqual(mod.workersForModel(catalog, 'nonexistent'), []);
  });
});
