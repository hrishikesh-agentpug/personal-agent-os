/**
 * The vi-side steer-ask consumer (routing-brain-owns-dispatch WP-D,
 * 2026-10-19): the channel ENGINE is the process that wires pa's
 * `resolveSteerAuto` into the route-queue drain's `steerResolveFn` seam.
 *
 * Three layers, real-producer-first:
 *   1. SOURCE pins — the wiring lines in src/channel-engine.ts (the
 *      loadEnginePa whitelist + the drain opts), so a rename on either side
 *      fails here instead of shipping a dead seam.
 *   2. The REAL pa/dist `resolveSteerAuto` off-config degrade — with no
 *      model_router block under a scratch PA_HOME the ask is fully off
 *      (undefined, no shadow file).
 *   3. The REAL pa/dist drain round-trip — an 'auto' steer entry + a
 *      resolving fn through `createRouteQueueDrain` (the exact producer the
 *      engine loads) settles the line once with `steer_by: 'router'`.
 */

import { describe, it, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, writeFileSync, mkdirSync, mkdtempSync, rmSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createRequire } from 'node:module';

const TEST_DIR = dirname(fileURLToPath(import.meta.url)); // dist/tests
const PKG_ROOT = join(TEST_DIR, '..', '..'); // projects/voice-inbox
const ENGINE_SRC = readFileSync(join(PKG_ROOT, 'src', 'channel-engine.ts'), 'utf8');

// pa/dist is the producer; require it lazily like bridge-writer does.
const paRequire = createRequire(import.meta.url);
type PaDrain = typeof import('../../../../pa/dist/src/lib/route-queue-drain.js');
type PaSteerResolve = typeof import('../../../../pa/dist/src/lib/model-router/steer-resolve.js');
const paDrain = paRequire('../../../../pa/dist/src/lib/route-queue-drain.js') as PaDrain;
const paSteerResolve = paRequire('../../../../pa/dist/src/lib/model-router/steer-resolve.js') as PaSteerResolve;

let dir: string;
let savedPaHome: string | undefined;

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'vi-steer-resolve-'));
  savedPaHome = process.env.PA_HOME;
  process.env.PA_HOME = dir;
});

afterEach(() => {
  if (savedPaHome === undefined) delete process.env.PA_HOME;
  else process.env.PA_HOME = savedPaHome;
  rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
});

describe('steer-ask wiring (routing-brain-owns-dispatch, 2026-10-19)', () => {
  it('loadEnginePa resolves the steer-resolve module and exposes resolveSteerAuto', () => {
    assert.match(
      ENGINE_SRC,
      /import\('\.\.\/\.\.\/\.\.\/pa\/dist\/src\/lib\/model-router\/steer-resolve\.js'\)\.catch\(\(\) => undefined\)/,
      'the lazy import must tolerate an older pa/dist'
    );
    assert.match(ENGINE_SRC, /resolveSteerAuto: steerResolveMod\.resolveSteerAuto/,
      'the whitelist must fill the surface field (the dead-seam trap)');
  });

  it('the drain opts wire steerResolveFn to pa.resolveSteerAuto (absent seam = today)', () => {
    const wiring = /steerResolveFn: \(entry[^\n]*\n?[^;]*pa\.resolveSteerAuto/.exec(ENGINE_SRC);
    assert.ok(wiring, 'createRouteQueueDrain must receive the steerResolveFn seam');
    assert.match(ENGINE_SRC, /pa\.resolveSteerAuto !== undefined/,
      'an older pa/dist keeps the pre-wave hold behavior');
  });
});

describe('the REAL pa/dist resolveSteerAuto (off-config degrade)', () => {
  it('no model_router block under a scratch PA_HOME ⇒ undefined, no shadow file', async () => {
    const v = await paSteerResolve.resolveSteerAuto({
      q_id: 'rq-000000000001', ts: new Date().toISOString(), task_id: 'vi-abcdef012345',
      tenant_id: 't', chat_id: 0, thread_id: 5, text: 'redirect this', ref_id: 's-000000000001',
      kind: 'steer', steer_mode: 'auto', steer_conversation: 'vi-abcdef012345',
    });
    assert.equal(v, undefined, 'config off = the ask never runs');
    assert.equal(existsSync(join(dir, 'model-router-shadow.jsonl')), false, 'no shadow line when off');
  });
});

describe('the REAL pa/dist drain round-trip (the seam the engine wires)', () => {
  it('an auto steer entry settles once with steer_by router; fallback_from stays LAST', async () => {
    const viDir = join(dir, 'voice-inbox');
    mkdirSync(viDir, { recursive: true });
    const queuePath = join(viDir, 'route-queue-pwa.jsonl');
    const line = JSON.stringify({
      q_id: 'rq-000000000002', ts: new Date().toISOString(), task_id: 'vi-abcdef012345',
      tenant_id: 't', chat_id: 0, thread_id: 5, text: 'redirect this', ref_id: 's-000000000002',
      kind: 'steer', steer_mode: 'auto', steer_conversation: 'vi-abcdef012345',
      fallback_from: '0_9',
    });
    writeFileSync(queuePath, line + '\n', 'utf8');

    const calls: string[] = [];
    const drain = paDrain.createRouteQueueDrain({
      injectFn: () => { throw new Error('a held steer is never injected'); },
      channelPolicy: { own: 'pwa' as const, resolve: () => 'pwa' as const },
      steerResolveFn: async () => { calls.push('ask'); return 'interrupt'; },
    });
    for (let tick = 0; tick < 3; tick++) await drain(queuePath);
    assert.equal(calls.length, 1, 'EXACTLY ONE ask across repeated ticks');

    const out = readFileSync(queuePath, 'utf8').split('\n').filter((l) => l.length > 0);
    assert.equal(out.length, 1, 'held: the line stays in the file');
    const settled = JSON.parse(out[0]) as Record<string, unknown>;
    assert.equal(settled['steer_mode'], 'interrupt');
    assert.equal(settled['steer_by'], 'router');
    const keys = Object.keys(settled);
    assert.equal(keys[keys.length - 1], 'fallback_from', 'the v5 tail key stays LAST');
  });
});
