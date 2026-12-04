// Operational switch kept on purpose (operator 2026-12-01): PA_MODEL_CONCURRENCY. Only rollout safety switches are retired.
import './test-env-guard.js';

import { describe, it, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { writeFile, mkdtemp, rm } from 'fs/promises';
import { join } from 'path';
import { tmpdir } from 'os';
import { createTempPaHome, createTempConfig, cleanup } from './helpers.js';
import { runWithFailover, executeWorker, clearRateLimitCache } from '../src/workers.js';
import { readModelConcurrency, effectiveCap, type ModelConcurrencyState } from '../src/lib/model-concurrency.js';
import { flushLog } from '../src/lib/log.js';
import type { WorkerConfig } from '../src/types.js';

// Governor learning loop (deep-recheck 2026-10-30, named target 1). The
// discriminator: for ONE dispatch, the tag a rate limit PENALIZES must be the
// tag the dispatch CLAIMED, or the cap the dispatch is admitted under never
// shrinks. worker-exec claims `<worker>-<model>` when the argv carries the
// worker's model tunable flag; recordRateLimit used to penalize
// `<worker>-default` unconditionally, so every model-pinned dispatch learned
// into a row nothing ever claims. These run the REAL failover loop and the
// REAL rate-limit hook — no seam between producer and consumer is stubbed.

const ENV_KEYS = ['PA_MODEL_CONCURRENCY', 'PA_MODEL_CAP_WAIT_MS', 'PA_MODEL_CAP_DEFAULT', 'PA_MODEL_CAP_RAISE_QUIET_MS', 'PA_MODEL_CAP_RAISE_MIN_RUNS'];
const savedEnv: Record<string, string | undefined> = {};
let tempDir: string;
let scriptDir: string;

beforeEach(async () => {
  for (const k of ENV_KEYS) { savedEnv[k] = process.env[k]; delete process.env[k]; }
  tempDir = await createTempPaHome();
  clearRateLimitCache();
  scriptDir = await mkdtemp(join(tmpdir(), 'pa-mcap-loop-'));
});

afterEach(async () => {
  for (const k of ENV_KEYS) {
    if (savedEnv[k] === undefined) delete process.env[k]; else process.env[k] = savedEnv[k];
  }
  await flushLog();
  await cleanup(tempDir);
  try { await rm(scriptDir, { recursive: true, force: true }); } catch {}
});

async function script(name: string, body: string): Promise<string> {
  const p = join(scriptDir, name);
  await writeFile(p, body, 'utf8');
  return p;
}

const MODEL_TUNABLE = { model: { args: ['--model', '{value}'] } };

/** Poll the governor state until `pred` holds or the deadline passes (the
 *  rate-limit hook is fire-and-forget by design, e9777b7). */
async function waitState(pred: (s: ModelConcurrencyState) => boolean, timeoutMs = 4000): Promise<ModelConcurrencyState> {
  const deadline = Date.now() + timeoutMs;
  let s = await readModelConcurrency(tempDir);
  while (!pred(s) && Date.now() < deadline) {
    await new Promise((r) => setTimeout(r, 50));
    s = await readModelConcurrency(tempDir);
  }
  return s;
}

describe('governor learning loop: penalize lands on the tag the dispatch claimed', () => {
  it('LL1: a rate-limited model-pinned dispatch drops `<worker>-<model>` (the claimed tag), never `<worker>-default`', async () => {
    const limited = await script('limited.js', 'process.stdout.write("rate limit exceeded"); process.stderr.write("rate limit exceeded"); process.exit(1);');
    const backup = await script('backup.js', 'process.stdout.write("backup ok");');
    await createTempConfig(tempDir, [
      { name: 'capw', command: 'node', args: [limited, '--model', 'm-x'], check: 'echo ok', priority: 1,
        rate_limit_patterns: ['rate limit exceeded'], tunables: MODEL_TUNABLE },
      { name: 'backup', command: 'node', args: [backup], check: 'echo ok', priority: 2 },
    ]);

    const { worker } = await runWithFailover('unused', { timeout: 15 });
    assert.equal(worker, 'backup', 'the rate-limited hop failed over');

    const s = await waitState((st) => st.groups['capw-m-x'] !== undefined);
    assert.ok(s.groups['capw-m-x'], `the claimed tag capw-m-x must carry the drop; groups=${JSON.stringify(Object.keys(s.groups))}`);
    assert.equal(effectiveCap(s, 'capw-m-x'), 1, 'default 3 halves to 1 on the claimed tag');
    assert.equal(s.groups['capw-m-x'].events, 1);
    assert.equal(s.groups['capw-default'], undefined, 'no learning into a tag this dispatch never claimed');
  });

  it('LL2: a dispatch with no model arg claims and penalizes `<worker>-default` (unchanged)', async () => {
    const limited = await script('limited2.js', 'process.stdout.write("rate limit exceeded"); process.exit(1);');
    const backup = await script('backup2.js', 'process.stdout.write("backup ok");');
    await createTempConfig(tempDir, [
      { name: 'capw', command: 'node', args: [limited], check: 'echo ok', priority: 1,
        rate_limit_patterns: ['rate limit exceeded'], tunables: MODEL_TUNABLE },
      { name: 'backup', command: 'node', args: [backup], check: 'echo ok', priority: 2 },
    ]);
    await runWithFailover('unused', { timeout: 15 });
    const s = await waitState((st) => st.groups['capw-default'] !== undefined);
    assert.equal(effectiveCap(s, 'capw-default'), 1);
  });

  it('LL4: an auth-error bench (same rate-limit store) never sheds governor capacity', async () => {
    const auth = await script('auth.js', 'process.stderr.write("Error: 401 Unauthorized: Missing bearer or basic authentication in header"); process.exit(1);');
    const limited = await script('limited4.js', 'process.stdout.write("rate limit exceeded"); process.exit(1);');
    const backup = await script('backup4.js', 'process.stdout.write("backup ok");');
    await createTempConfig(tempDir, [
      { name: 'codex', command: 'node', args: [auth], check: 'echo ok', priority: 1,
        rate_limit_patterns: ['hit your usage limit'], auth_patterns: ['missing bearer', 'unauthorized'] },
      // A positive signal that the hook fired in this run: a real rate limit on a second hop.
      { name: 'capw', command: 'node', args: [limited], check: 'echo ok', priority: 2, rate_limit_patterns: ['rate limit exceeded'] },
      { name: 'backup', command: 'node', args: [backup], check: 'echo ok', priority: 3 },
    ]);
    const { worker } = await runWithFailover('unused', { timeout: 15 });
    assert.equal(worker, 'backup');
    const s = await waitState((st) => st.groups['capw-default'] !== undefined);
    assert.ok(s.groups['capw-default'], 'the rate-limited hop learned (the hook ran this dispatch)');
    assert.equal(s.groups['codex-default'], undefined, 'the auth-benched hop shed no capacity');
  });

  it('LL3: successful PA-spawned runs re-raise a dropped learned cap on the claimed tag (the other half of the loop)', async () => {
    process.env.PA_MODEL_CAP_RAISE_QUIET_MS = '0';
    process.env.PA_MODEL_CAP_RAISE_MIN_RUNS = '2';
    // Seed a learned row dropped to 1 by an earlier rate limit.
    await writeFile(join(tempDir, 'model-concurrency.json'), JSON.stringify({
      version: 1, savedAtMs: Date.now(),
      groups: { 'capw-m-x': { cap: 1, source: 'learned', lastRateLimitedAtMs: Date.now() - 60_000, lastRaiseAtMs: null, successSinceDrop: 0, events: 1 } },
    }), 'utf8');
    const ok = await script('ok.js', 'process.stdout.write("fine");');
    const w: WorkerConfig = {
      name: 'capw', command: 'node', args: [ok, '--model', 'm-x'], check: 'echo ok', rate_limit_patterns: [],
      priority: 1, input_mode: 'arg', check_timeout: 5, tunables: MODEL_TUNABLE,
    };
    for (let i = 0; i < 2; i++) {
      const r = await executeWorker(w, `LL3 run ${i}`, { timeout: 15 });
      assert.equal(r.success, true);
    }
    const s = await waitState((st) => st.groups['capw-m-x']?.cap === 2);
    assert.equal(effectiveCap(s, 'capw-m-x'), 2, `two successes after the quiet window re-raise 1 -> 2; row=${JSON.stringify(s.groups['capw-m-x'])}`);
  });
});
