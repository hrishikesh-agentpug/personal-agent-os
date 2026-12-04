// Change "clear-on-success" (operator ask 2026-11-13): a worker dispatch that
// completes successfully is the strongest evidence the provider recovered, so
// a stale cooldown (bare `<worker>` key and the claimed model's
// `<worker>::<model>` bench alike) is cleared untargeted at the success close
// path — never on a runner-side kill or a failure close.
// Drives the REAL executeWorker over REAL rate-limits store entries (no
// fixtures): the stub worker is a real spawned process.
import './test-env-guard.js';

import { describe, it, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { writeFile, mkdir, chmod, rm } from 'fs/promises';
import { join } from 'path';
import { tmpdir } from 'os';
import { createTempPaHome, createTempSecrets, cleanup } from './helpers.js';
import { executeWorker } from '../src/workers.js';
import { _setResultLingerGraceMsForTest } from '../src/worker-exec.js';
import {
  recordRateLimit,
  clearRateLimitCache,
  getCooldownStatus,
  modelCooldownKey,
} from '../src/rate-limits.js';
import { flushLog } from '../src/lib/log.js';
import type { WorkerConfig } from '../src/types.js';

let tempDir: string;
let scriptDir: string;

beforeEach(async () => {
  tempDir = await createTempPaHome();
  await createTempSecrets(tempDir, '');
  clearRateLimitCache();
  scriptDir = join(tmpdir(), `pa-test-wexec-cooldown-${Date.now()}`);
  await mkdir(scriptDir, { recursive: true });
});

afterEach(async () => {
  _setResultLingerGraceMsForTest(null);
  await flushLog();
  await cleanup(tempDir);
  try { await rm(scriptDir, { recursive: true, force: true }); } catch {}
});

function makeWorker(overrides: Partial<WorkerConfig> = {}): WorkerConfig {
  return {
    name: 'coolw',
    command: 'coolw',
    args: [],
    check: 'echo ok',
    rate_limit_patterns: [],
    priority: 1,
    input_mode: 'arg',
    check_timeout: 5,
    ...overrides,
  };
}

async function writeStub(baseName: string, exitCode: number): Promise<string> {
  const path = join(scriptDir, `${baseName}.cmd`);
  if (process.platform === 'win32') {
    await writeFile(path, `@echo off\r\necho COOLW_OK\r\nexit /b ${exitCode}\r\n`, 'utf8');
  } else {
    await writeFile(path, `#!/bin/sh\necho COOLW_OK\nexit ${exitCode}\n`, 'utf8');
    await chmod(path, 0o755);
  }
  return path;
}

/** The success-path clear is fire-and-forget — poll until it lands. */
async function waitUntil(fn: () => Promise<boolean>, timeoutMs = 5000): Promise<boolean> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    if (await fn()) return true;
    if (Date.now() > deadline) return false;
    await new Promise((r) => setTimeout(r, 100));
  }
}

describe('worker-exec: cooldown cleared on a successful close', () => {
  it('CC-1: a successful run clears the bare worker cooldown', async () => {
    await recordRateLimit('coolw', 120, 'usage limit', 'usage-limit-session');
    const before = await getCooldownStatus();
    assert.ok(before['coolw'], 'cooldown recorded before the run');

    const stub = await writeStub('coolw', 0);
    const result = await executeWorker(makeWorker({ command: stub }), 'CC-1 probe', { timeout: 30 });
    assert.equal(result.success, true, 'stub run succeeds');

    const cleared = await waitUntil(async () => (await getCooldownStatus())['coolw'] === undefined);
    assert.ok(cleared, 'cooldown cleared after a successful close');
  });

  it('CC-2: a failing run does NOT clear the cooldown', async () => {
    await recordRateLimit('coolw', 120, 'usage limit', 'usage-limit-session');
    const stub = await writeStub('coolw', 1);
    const result = await executeWorker(makeWorker({ command: stub }), 'CC-2 probe', { timeout: 30 });
    assert.equal(result.success, false, 'stub exits non-zero');
    // Give the fire-and-forget path a chance to (wrongly) fire before asserting.
    await new Promise((r) => setTimeout(r, 500));
    const after = await getCooldownStatus();
    assert.ok(after['coolw'], 'cooldown still stands after a failed close');
  });

  it('CC-3: the claimed model bench (<cli>::<model>) clears with the bare key on success', async () => {
    // The dispatch claims model glm-5.3[1m] via its args (worker-exec-model-cap
    // C3 seam), so claimedCapTag = coolw-glm-5.3[1m]; recordRateLimit writes the
    // model bench under coolw::glm-5.3[1m].
    await recordRateLimit('coolw', 120, 'usage limit', 'usage-limit-session', 'coolw-glm-5.3[1m]');
    const before = await getCooldownStatus();
    assert.ok(before['coolw'], 'bare entry recorded');
    assert.ok(before[modelCooldownKey('coolw', 'glm-5.3[1m]')], 'model bench recorded');

    const stub = await writeStub('coolw', 0);
    const worker = makeWorker({
      command: stub,
      args: ['--model', 'glm-5.3[1m]'],
      tunables: { model: { args: ['--model', '{value}'] } },
    });
    const result = await executeWorker(worker, 'CC-3 probe', { timeout: 30 });
    assert.equal(result.success, true);

    const cleared = await waitUntil(async () => {
      const s = await getCooldownStatus();
      return s['coolw'] === undefined && s[modelCooldownKey('coolw', 'glm-5.3[1m]')] === undefined;
    });
    assert.ok(cleared, 'both the bare key and the model bench cleared after a successful close');
  });

  it('CC-4: a runner-side kill (idle timeout) does NOT clear the cooldown', async () => {
    await recordRateLimit('coolw', 120, 'usage limit', 'usage-limit-session');
    // A worker that starts but never finishes: the idle kill fires with
    // success: false, so the close path owns a FAILURE settlement.
    const path = join(scriptDir, 'coolw-hang.cmd');
    if (process.platform === 'win32') {
      await writeFile(path, `@echo off\r\nping -n 30 127.0.0.1 >nul\r\n`, 'utf8');
    } else {
      await writeFile(path, `#!/bin/sh\nsleep 30\n`, 'utf8');
      await chmod(path, 0o755);
    }
    const result = await executeWorker(makeWorker({ command: path }), 'CC-4 probe', { timeout: 3, idleTimeout: 2 });
    assert.equal(result.success, false, 'killed run reports failure');
    await new Promise((r) => setTimeout(r, 500));
    const after = await getCooldownStatus();
    assert.ok(after['coolw'], 'cooldown still stands after a runner-side kill');
  });

  it('CC-5: a result-linger success (killWithSuccess with a captured answer) clears the cooldown', async () => {
    await recordRateLimit('coolw', 120, 'usage limit', 'usage-limit-session');
    // The killWithSuccess shape: a stream-json worker emits its final success
    // result event and then LINGERS, so the runner-side linger kill settles
    // the run success:true with the captured answer. That captured answer is
    // provider-served proof, so this success shape must clear like any other.
    _setResultLingerGraceMsForTest(300);
    const script = join(scriptDir, 'coolw-linger.js');
    const lines = [
      `console.log(${JSON.stringify(JSON.stringify({ type: 'system', subtype: 'init', session_id: 'sess-coolw-linger' }))});`,
      `console.log(${JSON.stringify(JSON.stringify({ type: 'result', subtype: 'success', is_error: false, result: 'LINGER-OK' }))});`,
      `setInterval(() => {}, 1000);`,
    ];
    await writeFile(script, lines.join('\n'), 'utf8');
    const worker = makeWorker({
      command: 'node',
      args: [script],
      input_mode: 'stdin-json',
      output_format: 'stream-json',
    });
    const result = await executeWorker(worker, 'CC-5 probe', { timeout: 30, idleTimeout: 30 });
    assert.equal(result.success, true, `linger kill settles success: ${JSON.stringify(result).slice(0, 300)}`);
    assert.ok(result.output.includes('LINGER-OK'), 'the captured answer (not the kill note) is the output');

    const cleared = await waitUntil(async () => (await getCooldownStatus())['coolw'] === undefined);
    assert.ok(cleared, 'cooldown cleared after a result-linger success close');
  });
});
