// Operational switch kept on purpose (operator 2026-12-01): PA_MODEL_CONCURRENCY. Only rollout safety switches are retired.
import './test-env-guard.js';

import { describe, it, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { writeFile, mkdir, chmod, readFile, readdir, rm } from 'fs/promises';
import { existsSync } from 'fs';
import { join } from 'path';
import { tmpdir } from 'os';
import { createTempPaHome, createTempSecrets, cleanup } from './helpers.js';
import { executeWorker } from '../src/workers.js';
import { isAgyStreamWorker, isKiloStreamWorker, AGY_STREAM_WORKERS, KILO_STREAM_WORKERS } from '../src/worker-exec.js';
import { flushLog } from '../src/lib/log.js';
import type { WorkerConfig, DispatchPhaseEvent } from '../src/types.js';

// cli-fleet WP-C: executeWorker claims a per-model concurrency slot AFTER the
// worker slot and BEFORE spawn. The spawn seam is a REAL stub script that
// records, at the moment it runs, which slot dirs exist under
// <PA_HOME>/model-concurrency-slots — so "claim before spawn" is observed from
// inside the spawned process, not inferred from the code.

const ENV_KEYS = ['PA_MODEL_CONCURRENCY', 'PA_MODEL_CAP_WAIT_MS', 'PA_MODEL_CAP_DEFAULT'];
let tempDir: string;
let scriptDir: string;
let slotsDir: string;
let marker: string;
const savedEnv: Record<string, string | undefined> = {};

beforeEach(async () => {
  for (const k of ENV_KEYS) { savedEnv[k] = process.env[k]; delete process.env[k]; }
  tempDir = await createTempPaHome();
  await createTempSecrets(tempDir, '');
  scriptDir = join(tmpdir(), `pa-test-model-cap-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`);
  await mkdir(scriptDir, { recursive: true });
  slotsDir = join(tempDir, 'model-concurrency-slots');
  marker = join(scriptDir, 'seen-slots.txt');
});

afterEach(async () => {
  for (const k of ENV_KEYS) {
    if (savedEnv[k] === undefined) delete process.env[k]; else process.env[k] = savedEnv[k];
  }
  await flushLog();
  await cleanup(tempDir);
  try { await rm(scriptDir, { recursive: true, force: true }); } catch {}
});

function makeWorker(overrides: Partial<WorkerConfig> = {}): WorkerConfig {
  return {
    name: 'capw',
    command: 'capw',
    args: [],
    check: 'echo ok',
    rate_limit_patterns: [],
    priority: 1,
    input_mode: 'arg',
    check_timeout: 5,
    ...overrides,
  };
}

/** Stub that lists the slot dirs present while it runs, then exits `code`. */
async function writeRecordingStub(code = 0): Promise<string> {
  const path = join(scriptDir, 'capw.cmd');
  if (process.platform === 'win32') {
    await writeFile(path, `@echo off\r\ndir /b "${slotsDir}" > "${marker}" 2>nul\r\necho CAPW_OUT\r\nexit /b ${code}\r\n`, 'utf8');
  } else {
    await writeFile(path, `#!/bin/sh\nls "${slotsDir}" > "${marker}" 2>/dev/null\necho CAPW_OUT\nexit ${code}\n`, 'utf8');
    await chmod(path, 0o755);
  }
  return path;
}

async function seenAtSpawn(): Promise<string[] | null> {
  if (!existsSync(marker)) return null;
  return (await readFile(marker, 'utf8')).split(/\r?\n/).map((s) => s.trim()).filter(Boolean);
}

async function slotDirs(): Promise<string[]> {
  try { return await readdir(slotsDir); } catch { return []; }
}

async function waitSlotsEmpty(timeoutMs = 3000): Promise<string[]> {
  const deadline = Date.now() + timeoutMs;
  let cur = await slotDirs();
  while (cur.length > 0 && Date.now() < deadline) {
    await new Promise((r) => setTimeout(r, 50));
    cur = await slotDirs();
  }
  return cur;
}

describe('worker-exec: per-model concurrency slot (cli-fleet WP-C)', () => {
  it('C1: the claim exists BEFORE spawn (observed from inside the spawned stub) and is released on success', async () => {
    const stub = await writeRecordingStub(0);
    const phases: DispatchPhaseEvent[] = [];
    const result = await executeWorker(makeWorker({ command: stub }), 'C1 probe', {
      timeout: 30,
      onDispatchPhase: (ev) => { phases.push(ev); },
    });
    assert.equal(result.success, true, 'stub run succeeds');
    assert.equal(phases.filter((p) => p.phase === 'starting').length, 1, "'starting' fires exactly once per spawned hop");
    assert.equal(phases[0]?.phase, 'starting', "'starting' is the first phase (no cap-wait phase on an uncontended claim)");
    const seen = await seenAtSpawn();
    assert.deepEqual(seen, ['capw-default.1'], 'the model slot dir existed while the worker ran');
    assert.deepEqual(await waitSlotsEmpty(), [], 'claim released after success');
  });

  it('C2: claim released on a failing run', async () => {
    const stub = await writeRecordingStub(1);
    const result = await executeWorker(makeWorker({ command: stub }), 'C2 probe', { timeout: 30 });
    assert.equal(result.success, false, 'stub exits non-zero');
    assert.deepEqual(await seenAtSpawn(), ['capw-default.1'], 'claimed before spawn');
    assert.deepEqual(await waitSlotsEmpty(), [], 'claim released after failure');
  });

  it('C3: tag carries the model from a worker whose args carry --model glm-5.3[1m]', async () => {
    const stub = await writeRecordingStub(0);
    const worker = makeWorker({
      command: stub,
      args: ['--model', 'glm-5.3[1m]'],
      tunables: { model: { args: ['--model', '{value}'] } },
    });
    const result = await executeWorker(worker, 'C3 probe', { timeout: 30 });
    assert.equal(result.success, true);
    assert.deepEqual(await seenAtSpawn(), ['capw-glm-5.3[1m].1'], 'tag = <worker>-<model>, no / or : in it');
  });

  it('C4: last --model in extraArgs wins for the tag', async () => {
    const stub = await writeRecordingStub(0);
    const worker = makeWorker({
      command: stub,
      args: ['--model', 'first'],
      tunables: { model: { args: ['--model', '{value}'] } },
    });
    await executeWorker(worker, 'C4 probe', { timeout: 30, extraArgs: ['--model', 'second'] });
    assert.deepEqual(await seenAtSpawn(), ['capw-second.1']);
  });

  it('C5: exhausted cap -> typed failure model-cap busy, stub never spawned, wait reported as waiting-slot', async () => {
    process.env.PA_MODEL_CAP_DEFAULT = '1';
    process.env.PA_MODEL_CAP_WAIT_MS = '400';
    const stub = await writeRecordingStub(0);
    const held = join(slotsDir, 'capw-default.1');
    await mkdir(held, { recursive: true });
    await writeFile(join(held, 'ts'), String(Math.floor(Date.now() / 1000)));
    const phases: DispatchPhaseEvent[] = [];
    const result = await executeWorker(makeWorker({ command: stub }), 'C5 probe', {
      timeout: 30,
      onDispatchPhase: (ev) => { phases.push(ev); },
    });
    assert.equal(result.success, false);
    assert.equal(result.error, 'model-cap busy: capw-default');
    assert.equal(await seenAtSpawn(), null, 'worker was never spawned');
    assert.ok(phases.some((p) => p.phase === 'waiting-slot'), 'wait reported via the existing waiting-slot phase');
    assert.ok(existsSync(held), 'the foreign holder claim is untouched');
    // resource lock + worker slot were released: an immediately following run can proceed
    await rm(held, { recursive: true, force: true });
    const again = await executeWorker(makeWorker({ command: stub }), 'C5 follow-up', { timeout: 30 });
    assert.equal(again.success, true, 'resource + worker slot were released by the denial path');
  });

  it('C6: evaluator is exempt — no model slot is claimed', async () => {
    const stub = await writeRecordingStub(0);
    const result = await executeWorker(makeWorker({ command: stub }), 'C6 probe', { timeout: 30, isEvaluator: true });
    assert.equal(result.success, true);
    assert.deepEqual(await seenAtSpawn() ?? [], [], 'no slot dir while the evaluator ran');
    assert.equal(existsSync(slotsDir), false, 'slots dir never created');
  });

  it('C7: PA_MODEL_CONCURRENCY=0 kill switch -> no slot dirs created', async () => {
    process.env.PA_MODEL_CONCURRENCY = '0';
    const stub = await writeRecordingStub(0);
    const result = await executeWorker(makeWorker({ command: stub }), 'C7 probe', { timeout: 30 });
    assert.equal(result.success, true);
    assert.equal(existsSync(slotsDir), false, 'slots dir never created');
  });

  it('C8: stream_dialect opt-in makes a non-Set worker an agy/kilo dialect worker; absent stays Set-based', () => {
    const agyRow = makeWorker({ name: 'agy-renamed', stream_dialect: 'agy' });
    const kiloRow = makeWorker({ name: 'kilo-renamed', stream_dialect: 'kilo' });
    assert.equal(AGY_STREAM_WORKERS.has('agy-renamed'), false);
    assert.equal(KILO_STREAM_WORKERS.has('kilo-renamed'), false);
    assert.equal(isAgyStreamWorker(agyRow), true);
    assert.equal(isKiloStreamWorker(kiloRow), true);
    assert.equal(isAgyStreamWorker(kiloRow), false);
    assert.equal(isKiloStreamWorker(agyRow), false);
    assert.equal(isAgyStreamWorker(makeWorker({ name: 'agy' })), true, 'Set default intact');
    assert.equal(isKiloStreamWorker(makeWorker({ name: 'opencode' })), true, 'Set default intact');
    assert.equal(isAgyStreamWorker(makeWorker({ name: 'plain', stream_dialect: null })), false);
    assert.equal(isAgyStreamWorker(makeWorker({ name: 'plain' })), false);
  });
});
