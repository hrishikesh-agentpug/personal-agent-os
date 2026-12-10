// Model-granularity benches: a classified exhaustion benches the claimed model;
// most workers also bench the CLI. Devin's positively-paid credit refusal is
// narrower — the shared paid-model pool key, never the worker key, because its
// Free rows still answer while the paid allowance is spent. The write seam is
// recordRateLimit (the ONE cooldown writer); the read seam is peekActiveBenches
// (sync, fail-open) + getModelCooldown. Drives the REAL store under a temp
// PA_HOME.

import './test-env-guard.js';
import { describe, it, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { join } from 'path';
import { createTempPaHome, cleanup } from './helpers.js';
import {
  recordRateLimit,
  clearRateLimitCache,
  modelCooldownKey,
  benchModelFromCapTag,
  peekActiveBenches,
  getModelCooldown,
  getWorkerCooldown,
  paidModelCooldownKey,
} from '../src/rate-limits.js';
import { modelCatalogPath } from '../src/lib/model-catalog.js';

let home = '';
const statePath = (): string => join(home, 'rate-limit-state.json');

beforeEach(async () => {
  home = await createTempPaHome();
  clearRateLimitCache();
});
afterEach(async () => {
  await cleanup(home);
  clearRateLimitCache();
});

describe('benchModelFromCapTag', () => {
  it('derives the claimed model from the governor tag', () => {
    assert.equal(benchModelFromCapTag('devin', 'devin-claude-fable-5-2-high'), 'claude-fable-5-2-high');
    assert.equal(benchModelFromCapTag('devin', 'devin-fable'), 'fable');
  });
  it('default tags and foreign tags carry no model bench', () => {
    assert.equal(benchModelFromCapTag('devin', 'devin-default'), undefined);
    assert.equal(benchModelFromCapTag('devin', undefined), undefined);
    assert.equal(benchModelFromCapTag('devin', 'kilo-something'), undefined);
  });
});

describe('recordRateLimit — dual-granularity bench', () => {
  it('a positively-paid devin refusal benches the paid pool + claimed model, never the cli key', async () => {
    const { writeFile } = await import('fs/promises');
    await writeFile(modelCatalogPath(home), JSON.stringify({
      version: 1,
      generatedAt: '2026-12-08T00:00:00Z',
      workers: {
        devin: {
          live: ['swe-2-high', 'claude-fable-5-2-high'],
          source: 'fixture',
          probed: true,
          aliases: [],
          details: {
            'swe-2-high': { label: 'SWE-2 High', family: 'SWE-2', free: true },
            'claude-fable-5-2-high': { label: 'Claude Fable 5.2 High', family: 'Claude Fable 5.2', free: false },
          },
        },
      },
      deprecated: {},
    }), 'utf8');
    await recordRateLimit('devin', 240, '[account-exhausted] devin-text', 'account-exhausted', 'devin-claude-fable-5-2-high');
    assert.equal(await getWorkerCooldown('devin'), null, 'Free rows must remain dispatchable');
    assert.ok(await getModelCooldown('devin', 'claude-fable-5-2-high'), 'the claimed paid model is benched');
    const { readFile } = await import('fs/promises');
    const raw = JSON.parse(await readFile(statePath(), 'utf8')) as Record<string, { cooldown_until?: string }>;
    assert.ok(raw[paidModelCooldownKey('devin')]?.cooldown_until, 'the shared paid-model pool key is recorded');
    assert.ok(peekActiveBenches(home).models.has('devin-__paid__'), 'the router read seam exposes the paid-pool tag');
    assert.equal(peekActiveBenches(home).cli.has('devin'), false);
  });

  it('a claimed model writes BOTH the cli key and the cli::model key with the same window', async () => {
    await recordRateLimit('devin', 240, '[account-exhausted] devin-text', 'account-exhausted', 'devin-claude-fable-5-2-high');
    const cli = await getWorkerCooldown('devin');
    const model = await getModelCooldown('devin', 'claude-fable-5-2-high');
    assert.ok(cli, 'cli-level bench recorded');
    assert.ok(model, 'model-level bench recorded');
    assert.equal(model!.cooldown_until, cli!.cooldown_until, 'same window at both granularities');
    assert.equal(model!.classification, 'account-exhausted');
  });

  it('a default/absent cap tag writes only the cli key', async () => {
    await recordRateLimit('devin', 240, 'quota', 'account-exhausted', 'devin-default');
    assert.ok(await getWorkerCooldown('devin'));
    assert.equal(await getModelCooldown('devin', 'default'), null);
    await recordRateLimit('devin', 240, 'quota', 'account-exhausted', undefined);
    assert.ok(await getWorkerCooldown('devin'));
    assert.equal(await getModelCooldown('devin', 'anything'), null);
  });

  it('the model key expires independently of the cli key', async () => {
    await recordRateLimit('devin', 240, 'quota', 'account-exhausted', 'devin-swe-2-high');
    // Force the model key into the past directly (same lock-free shape the
    // bot evictor leaves behind).
    const { readFile, writeFile } = await import('fs/promises');
    const raw = JSON.parse(await readFile(statePath(), 'utf8')) as Record<string, { cooldown_until: string }>;
    raw[modelCooldownKey('devin', 'swe-2-high')].cooldown_until = new Date(Date.now() - 1000).toISOString();
    await writeFile(statePath(), JSON.stringify(raw), 'utf8');
    clearRateLimitCache();
    assert.equal(await getModelCooldown('devin', 'swe-2-high'), null, 'expired model bench is not active');
    assert.ok(await getWorkerCooldown('devin'), 'cli bench unaffected');
  });
});

describe('peekActiveBenches — the sync fail-open read seam', () => {
  it('returns active cli + model benches; expired entries never appear', async () => {
    await recordRateLimit('devin', 240, 'quota', 'account-exhausted', 'devin-claude-fable-5-2-high');
    await recordRateLimit('agy', 60, 'quota', 'quota-exhausted');
    const { readFile, writeFile } = await import('fs/promises');
    const raw = JSON.parse(await readFile(statePath(), 'utf8')) as Record<string, { cooldown_until: string }>;
    const key = modelCooldownKey('agy', 'stale-model');
    raw[key] = { cooldown_until: new Date(Date.now() - 60_000).toISOString() };
    await writeFile(statePath(), JSON.stringify(raw), 'utf8');
    clearRateLimitCache();
    const benches = peekActiveBenches(home);
    assert.ok(benches.cli.has('devin'));
    assert.ok(benches.cli.has('agy'));
    assert.ok(benches.models.has('devin-claude-fable-5-2-high'), 'model benches surface as cap tags');
    assert.ok(!benches.models.has('agy-stale-model'), 'an expired model bench is never surfaced');
    assert.ok(![...benches.models].some((t) => t.startsWith('cli::')), 'raw :: keys never leak into the tag set');
  });

  it('a corrupt state file fails OPEN to empty sets (today’s behavior)', async () => {
    const { writeFile } = await import('fs/promises');
    await writeFile(statePath(), '{not json', 'utf8');
    clearRateLimitCache();
    const benches = peekActiveBenches(home);
    assert.equal(benches.cli.size, 0);
    assert.equal(benches.models.size, 0);
  });

  it('an absent state file fails open to empty sets', () => {
    const benches = peekActiveBenches(home);
    assert.equal(benches.cli.size, 0);
    assert.equal(benches.models.size, 0);
  });
});
