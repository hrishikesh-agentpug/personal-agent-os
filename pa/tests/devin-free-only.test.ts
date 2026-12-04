// Devin "free-only" Model Settings (WP-S, 2026-11-07).
//
// Incident: the operator switched paid devin models off in Model Settings to
// force free-only use; the router still dispatched the PAID alias `fable`
// (aliases have no Settings row, so they were never switched off and defaulted
// to enabled), a credit refusal then benched the whole worker for 6 h, and the
// Free models (which still answer while the credit pool is spent) were locked
// out with it. Every case here drives REAL `devin models` text through the REAL
// parser into a REAL catalog file, then the REAL consumers (resolution seam,
// launch-seam strip, bench-scope predicate).

import './test-env-guard.js';
import { describe, it, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { writeFile } from 'fs/promises';
import { join } from 'path';
import { createTempPaHome, cleanup } from './helpers.js';
import { parseDevinModels } from '../src/lib/maintenance/jobs/cli-model-catalog.js';
import { loadModelResolutionDeps, resolveHopModel } from '../src/lib/model-router/model-resolution.js';
import { MODEL_PREFS_FILE, isModelEnabled } from '../src/model-prefs.js';
import { stripDisabledModelArgs } from '../src/worker-exec.js';
import { isDevinPaidModelRefusal } from '../src/rate-limits-devin.js';
import { readModelCatalogFile, modelCatalogPath } from '../src/lib/model-catalog.js';

// Trimmed excerpt of real `devin models` output (2026-11-07).
const REAL = [
  'Available models (48 families)',
  '',
  'Adaptive (adaptive)',
  '  adaptive                                  Adaptive  [$0.5 / 1M Input · $0.1 / 1M Cached input · $2 / 1M Output]',
  '',
  'SWE-2 (swe-2)',
  '  aliases: swe',
  '  swe-2-high                                SWE-2 High  [262K context, Free]',
  '  swe-2-medium                              SWE-2 Medium  [262K context, Free]',
  '  swe-2-medium-lightning                    SWE-2 Medium Lightning  [262K context, $1 / 1M Input · $0.1 / 1M Cached input · $5 / 1M Output]',
  '',
  'SWE-2 Flash (swe-2-flash)',
  '  swe-2-flash-medium                        SWE-2 Flash Medium  [262K context, Free, new]',
  '  swe-2-flash-high                          SWE-2 Flash High  [262K context, Free, new]',
  '',
  'Claude Fable 5.1 (claude-fable-5.1)',
  '  aliases: fable',
  '  claude-fable-5-1-medium                   Claude Fable 5.1 Medium  [1M context, $10 / 1M Input · $0.25 / 1M Cached input · $50 / 1M Output]',
  '  claude-fable-5-1-high                     Claude Fable 5.1 High  [1M context, $10 / 1M Input · $0.25 / 1M Cached input · $50 / 1M Output]',
  '',
  'Fusion (fusion-x)',
  '  fusion-x-sidekick-swe-2-medium            Fusion X  [1M context, $2 / 1M Input · Sidekick: Free]',
  '',
  'Pass a family slug, alias, or model UID to `--model` (e.g. `--model opus`)',
].join('\n');

let home: string;

async function seed(prefsModel: Record<string, boolean>): Promise<void> {
  const parsed = parseDevinModels(REAL);
  const file = {
    version: 1,
    generatedAt: '2026-11-07T00:00:00.000Z',
    workers: {
      devin: {
        live: parsed.live,
        source: 'live probe: devin models',
        probed: true,
        aliases: parsed.aliases,
        details: parsed.details,
        aliasTargets: parsed.aliasTargets,
        default: 'swe-2',
      },
    },
    deprecated: {},
  };
  await writeFile(modelCatalogPath(home), JSON.stringify(file), 'utf8');
  await writeFile(join(home, MODEL_PREFS_FILE), JSON.stringify({ cli: { devin: true }, model: prefsModel }), 'utf8');
}

/** The operator's "free only" Settings state: every non-free concrete id off. */
function freeOnlyPrefs(): Record<string, boolean> {
  const parsed = parseDevinModels(REAL);
  const out: Record<string, boolean> = {};
  for (const [id, d] of Object.entries(parsed.details)) {
    if (d.free !== true) out[`devin/${id}`] = false;
  }
  return out;
}

beforeEach(async () => {
  home = await createTempPaHome();
});
afterEach(async () => {
  await cleanup(home);
});

describe('devin parser — free badge + alias targets', () => {
  it('FO1: `Free, new` is free; `Sidekick: Free` and priced rows are not', () => {
    const { details } = parseDevinModels(REAL);
    assert.equal(details['swe-2-flash-medium']?.free, true);
    assert.equal(details['swe-2-flash-high']?.free, true);
    assert.equal(details['swe-2-high']?.free, true);
    assert.equal(details['fusion-x-sidekick-swe-2-medium']?.free, false);
    assert.equal(details['swe-2-medium-lightning']?.free, false);
    assert.equal(details['claude-fable-5-1-high']?.free, false);
  });

  it('FO2: aliases and family slugs map to their concrete variants', () => {
    const { aliasTargets } = parseDevinModels(REAL);
    assert.deepEqual(aliasTargets['fable'], ['claude-fable-5-1-medium', 'claude-fable-5-1-high']);
    assert.deepEqual(aliasTargets['claude-fable-5.1'], ['claude-fable-5-1-medium', 'claude-fable-5-1-high']);
    assert.deepEqual(aliasTargets['swe'], ['swe-2-high', 'swe-2-medium', 'swe-2-medium-lightning']);
    assert.equal(aliasTargets['adaptive'], undefined, 'a single-variant family slug equal to its variant is not an alias');
  });
});

describe('alias inherits Settings state (the alias leak)', () => {
  it('FO3: `fable` is off once all its variants are off; `swe` stays on while one variant is on', async () => {
    await seed(freeOnlyPrefs());
    const deps = loadModelResolutionDeps();
    const targets = deps.catalog!.workers['devin']!.aliasTargets;
    assert.equal(isModelEnabled('devin', 'fable', deps.prefs, targets), false);
    assert.equal(isModelEnabled('devin', 'claude-fable-5.1', deps.prefs, targets), false);
    assert.equal(isModelEnabled('devin', 'swe', deps.prefs, targets), true);
    assert.equal(isModelEnabled('devin', 'swe-2', deps.prefs, targets), true);
    // Pre-fix behaviour for a catalog without the map: alias absent = enabled.
    assert.equal(isModelEnabled('devin', 'fable', deps.prefs), true);
  });

  it('FO4: the resolution seam never picks a paid alias for a free-only setup, at any score', async () => {
    await seed(freeOnlyPrefs());
    const deps = loadModelResolutionDeps();
    const free = new Set(['swe-2-high', 'swe-2-medium', 'swe-2-flash-medium', 'swe-2-flash-high', 'swe', 'swe-2', 'swe-2-flash']);
    for (const score of [1, 2, 3, 4, 5] as const) {
      const r = resolveHopModel('devin', { tier: 'deep_reasoning', score }, deps);
      assert.ok(r.model !== undefined && free.has(r.model), `score ${score} picked ${r.model}`);
      for (const c of r.candidates) assert.ok(free.has(c), `candidate ${c} is not free`);
    }
  });

  it('FO5: the launch-seam strip drops `--model fable` and keeps `--model swe-2`', async () => {
    await seed(freeOnlyPrefs());
    assert.deepEqual(stripDisabledModelArgs('devin', ['-p', '--model', 'fable']), ['-p']);
    assert.deepEqual(stripDisabledModelArgs('devin', ['--model=fable']), []);
    assert.deepEqual(stripDisabledModelArgs('devin', ['--model', 'swe-2']), ['--model', 'swe-2']);
  });
});

describe('bench scope — paid-model credit refusal', () => {
  it('FO6: only a positively-paid model (or all-paid alias) counts as a paid refusal', async () => {
    await seed({});
    const cat = readModelCatalogFile();
    assert.equal(isDevinPaidModelRefusal('devin-fable', cat), true, 'paid alias');
    assert.equal(isDevinPaidModelRefusal('devin-claude-fable-5-1-high', cat), true, 'paid concrete');
    assert.equal(isDevinPaidModelRefusal('devin-swe-2-high', cat), false, 'free concrete');
    assert.equal(isDevinPaidModelRefusal('devin-swe', cat), false, 'alias with a free target');
    assert.equal(isDevinPaidModelRefusal('devin-default', cat), false, 'no model passed: unknown');
    assert.equal(isDevinPaidModelRefusal('devin-not-in-catalog', cat), false);
    assert.equal(isDevinPaidModelRefusal(undefined, cat), false);
    assert.equal(isDevinPaidModelRefusal('devin-fable', null), false, 'no catalog: old bench behaviour');
  });
});
