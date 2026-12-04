// catalog-probe-quiet-window — z.ai peak-window invariant (WP1 Q6, 2026-10-26).
//
// The catalog job has NO quiet-window guard (verified: zclaude is static-class,
// probes spawn only opencode/kilo/codex/devin — not z.ai-billed). WP-1 pins the invariant:
// a z.ai-billed worker must never join PROBED_CLIS without an isPeakWindow guard.
// This test injects a probe spy that records every CLI it is asked to probe,
// then asserts zclaude is never among them and its static entry stays probed:false.
// Uses the dynamic-import idiom for red-first consistency with sibling WP-1 tests.

import { describe, it, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync } from 'fs';
import { join } from 'path';
import { createTempPaHome, cleanup, createTempConfig } from './helpers.js';

const NOW = new Date('2026-01-07T07:00:00Z').getTime();

const CATALOG_MODULE_SPEC = '../src/lib/maintenance/jobs/cli-model-catalog.js';
// eslint-disable-next-line @typescript-eslint/no-explicit-any
async function loadCatalogMod(): Promise<any> {
  return await import(CATALOG_MODULE_SPEC);
}

/** Minimal config worker — only the fields the job reads. */
function worker(name: string, modelValues?: string[]): Record<string, unknown> {
  const w: Record<string, unknown> = { name };
  if (modelValues !== undefined) {
    w.tunables = { model: { args: ['--model', '{value}'], values: modelValues } };
  }
  return w;
}

let home = '';

beforeEach(async () => {
  home = await createTempPaHome();
  // Brief 04: pin the claude CLI-catalog seam to an empty dir so this test
  // never reads the real machine's ~/.claude/cache/model-catalog.
  mkdirSync(join(home, 'claude-model-catalog-empty'), { recursive: true });
});

afterEach(async () => {
  await cleanup(home);
});

describe('probe quiet-window invariant (Q6)', () => {
  it('zclaude is never probed (STATIC_CATALOGS, not PROBED_CLIS)', async () => {
    const mod = await loadCatalogMod();
    const probed: string[] = [];
    const probe = async (cli: string): Promise<string | null> => {
      probed.push(cli);
      return 'some-id\n';
    };
    await createTempConfig(home, [worker('zclaude', ['glm-5.3']), worker('opencode'), worker('kilo')]);
    const result = await mod.buildModelCatalogDetailed({
      now: NOW,
      probe,
      modelsDevFetch: async () => null, // brief 10: never touch the registry from a unit test
      claudeCatalogDir: join(home, 'claude-model-catalog-empty'),
      codexModelsCachePath: join(home, 'no-such-cache.json'),
    });
    const z = result.file.workers['zclaude'];
    assert.ok(z, 'zclaude should get a static catalog entry');
    assert.equal(z.probed, false, 'static entry is never probed');
    assert.ok(!probed.includes('zclaude'), 'zclaude must never appear in the probe spy calls');
  });

   it('only opencode, kilo, codex and devin (PROBED_CLIS) are probed among a mixed roster', async () => {
    const mod = await loadCatalogMod();
    const probed: string[] = [];
    const probe = async (cli: string): Promise<string | null> => {
      probed.push(cli);
      if (cli === 'codex') return JSON.stringify({ models: [{ slug: 'o3', visibility: 'list', priority: 1 }] });
      if (cli === 'devin') return 'swe-2\n';
      return `model-for-${cli}\n`;
    };
    await createTempConfig(home, [
      worker('zclaude', ['glm-5.3']),
      worker('claude'),
      worker('devin'),
      worker('codex'),
      worker('agy', ['gemini-3.8-flash-high']),
      worker('opencode'),
      worker('kilo'),
    ]);
    await mod.buildModelCatalogDetailed({
      now: NOW,
      probe,
      modelsDevFetch: async () => null, // brief 10: never touch the registry from a unit test
      claudeCatalogDir: join(home, 'claude-model-catalog-empty'),
      codexModelsCachePath: join(home, 'no-such-cache.json'),
    });
    assert.deepEqual(probed.sort(), ['agy', 'codex', 'devin', 'kilo', 'opencode'], 'only PROBED_CLIS workers are probed');
  });

  it('a failed probe with no previous catalog file leaves the worker absent (no invented lineup)', async () => {
    const mod = await loadCatalogMod();
    await createTempConfig(home, [worker('opencode')]);
    const result = await mod.buildModelCatalogDetailed({
      now: NOW,
      probe: async () => null, // probe fails
      modelsDevFetch: async () => null, // brief 10: never touch the registry from a unit test
      claudeCatalogDir: join(home, 'claude-model-catalog-empty'),
      codexModelsCachePath: join(home, 'no-such-cache.json'),
    });
    assert.equal(result.file.workers['opencode'], undefined, 'no cached lineup — worker absent');
    assert.equal(result.skipped.length, 0, 'silent absent (no throw), not in skipped');
  });
});
