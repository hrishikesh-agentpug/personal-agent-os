// availability-unification WP-A (2026-11-13): pins that prove the store split
// did not fork the implementation. The state-file I/O of rate-limits.ts moved
// VERBATIM into lib/availability-store.ts; rate-limits.ts re-exports it. These
// pins drive the REAL store under a temp PA_HOME and assert the compat surface
// still resolves through rate-limits.

import './test-env-guard.js';
import { describe, it, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { readFile, writeFile, mkdir } from 'fs/promises';
import { join } from 'path';
import { createTempPaHome, cleanup } from './helpers.js';
import {
  modelCooldownKey,
  benchModelFromCapTag,
  peekActiveBenches,
  clearRateLimitCache,
  isWorkerCoolingDown,
} from '../src/rate-limits.js';
import {
  loadState,
  saveState,
} from '../src/lib/availability-store.js';

let home = '';

beforeEach(async () => {
  home = await createTempPaHome();
  clearRateLimitCache();
});
afterEach(async () => {
  await cleanup(home);
  clearRateLimitCache();
});

describe('key grammar (single-sourced in the store)', () => {
  it('modelCooldownKey joins cli and model with ::', () => {
    assert.equal(modelCooldownKey('x', 'y'), 'x::y');
  });
  it('benchModelFromCapTag derives the claimed model, never for default/foreign/absent tags', () => {
    assert.equal(benchModelFromCapTag('devin', 'devin-swe-2-flash-medium'), 'swe-2-flash-medium');
    assert.equal(benchModelFromCapTag('devin', 'devin-default'), undefined);
    assert.equal(benchModelFromCapTag('devin', undefined), undefined);
  });
});

describe('peekActiveBenches — sync fail-open read', () => {
  it('live worker keys land in cli; live cli::model keys land in models; expired entries in neither', async () => {
    const nowMs = Date.now();
    const state = {
      'agy': { cooldown_until: new Date(nowMs + 5 * 60_000).toISOString(), last_event: new Date(nowMs).toISOString(), reason: 'quota' },
      'devin::swe-2-flash-medium': { cooldown_until: new Date(nowMs + 5 * 60_000).toISOString(), last_event: new Date(nowMs).toISOString(), reason: 'quota', classification: 'account-exhausted' },
      'codex': { cooldown_until: new Date(nowMs - 60_000).toISOString(), last_event: new Date(nowMs).toISOString(), reason: 'quota' },
      'zclaude::expired-model': { cooldown_until: new Date(nowMs - 60_000).toISOString(), last_event: new Date(nowMs).toISOString(), reason: 'quota' },
    };
    await writeFile(join(home, 'rate-limit-state.json'), JSON.stringify(state), 'utf8');
    const benches = peekActiveBenches(home);
    assert.ok(benches.cli.has('agy'), 'live worker key in cli set');
    assert.ok(benches.models.has('devin-swe-2-flash-medium'), 'live :: key mapped into models set as modelTag form');
    assert.ok(!benches.cli.has('codex'), 'expired worker key NOT in cli set');
    assert.ok(!benches.models.has('zclaude-expired-model'), 'expired :: key NOT in models set');
    assert.equal(benches.cli.size, 1);
    assert.equal(benches.models.size, 1);
  });

  it('corrupt JSON returns empty sets (fail-open pin)', async () => {
    await writeFile(join(home, 'rate-limit-state.json'), '{not json', 'utf8');
    const benches = peekActiveBenches(home);
    assert.equal(benches.cli.size, 0);
    assert.equal(benches.models.size, 0);
  });
});

describe('mtime cache invalidation', () => {
  it('clearRateLimitCache + loadState see an external direct-file write', async () => {
    await saveState({ 'agy': { cooldown_until: new Date(Date.now() + 60_000).toISOString(), last_event: new Date().toISOString(), reason: 'quota' } });
    const first = await loadState();
    assert.ok(first['agy'], 'round-trip: write then read');

    // Mutate externally (direct file write, bypassing saveState's cache update).
    const external = { 'codex': { cooldown_until: new Date(Date.now() + 60_000).toISOString(), last_event: new Date().toISOString(), reason: 'quota' } };
    await writeFile(join(home, 'rate-limit-state.json'), JSON.stringify(external, null, 2), 'utf8');
    clearRateLimitCache();
    const second = await loadState();
    assert.ok(second['codex'], 'external write visible after cache clear');
    assert.ok(!second['agy'], 'stale cached entry gone after cache clear');
  });
});

describe('compat delegation — reader over store-produced state', () => {
  it('isWorkerCoolingDown (rate-limits reader) sees a live cooldown written via the store', async () => {
    await saveState({ 'agy': { cooldown_until: new Date(Date.now() + 5 * 60_000).toISOString(), last_event: new Date().toISOString(), reason: 'quota' } });
    assert.equal(await isWorkerCoolingDown('agy'), true, 'live cooldown → cooling');
    assert.equal(await isWorkerCoolingDown('codex'), false, 'absent entry → not cooling');
  });
});

describe('store leaf-module invariant (import-graph pin)', () => {
  it('availability-store.ts imports nothing from rate-limits, dynamic-slots, model-concurrency or model-router', async () => {
    // Compiled to dist/tests, so the repo src tree is two levels up.
    const src = await readFile(join(__dirname, '..', '..', 'src', 'lib', 'availability-store.ts'), 'utf8');
    for (const banned of ['../rate-limits.js', 'dynamic-slots', 'model-concurrency', 'model-router']) {
      assert.ok(!src.includes(banned), `store source must not reference ${banned}`);
    }
  });
});
