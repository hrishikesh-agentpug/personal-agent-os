import './test-env-guard.js';

import { describe, it, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { writeFile, mkdir } from 'fs/promises';
import { join } from 'path';
import { tmpdir } from 'os';
import { createTempPaHome, createTempSecrets, cleanup } from './helpers.js';
import { executeWorker } from '../src/workers.js';
import type { WorkerConfig } from '../src/types.js';

// Failover-worker-attribution WP-7 (2026-10-30, D12): the served-model hook —
// executeWorker fires RunOptions.onServedModel once per DISTINCT model value
// per attempt when the worker's stream-json reports the model it is serving
// (claude-family init line {"type":"system","subtype":"init","model":…}),
// RAW, never normalised. Advisory: a throwing callback never breaks the run.
// Provenance honesty: the served model outranks any pin and never falls back
// to a catalog/config default.

let tempDir: string;
let scriptDir: string;

beforeEach(async () => {
  tempDir = await createTempPaHome();
  // Write empty secrets.env to prevent real Telegram alerts during tests
  await createTempSecrets(tempDir, '');
  scriptDir = join(tmpdir(), `pa-test-wexec-served-${Date.now()}`);
  await mkdir(scriptDir, { recursive: true });
});

afterEach(async () => {
  await cleanup(tempDir);
  const { rm } = await import('fs/promises');
  try { await rm(scriptDir, { recursive: true, force: true }); } catch {}
});

function makeWorker(overrides: Partial<WorkerConfig> = {}): WorkerConfig {
  return {
    name: 'test',
    command: 'echo',
    args: ['{prompt}'],
    check: 'echo ok',
    rate_limit_patterns: [],
    priority: 1,
    input_mode: 'arg',
    check_timeout: 5,
    ...overrides,
  };
}

/** A node-script worker: no shell quoting hazards, exact stream control. */
async function writeNodeWorker(baseName: string, body: string): Promise<string> {
  const path = join(scriptDir, `${baseName}.cjs`);
  await writeFile(path, body, 'utf8');
  return path;
}

describe('worker-exec served-model hook (WP-7, D12 provenance honesty)', () => {
  it('SM1: stream-json init lines fire the hook once per DISTINCT model, raw, with the starting dispatch id', async () => {
    const script = await writeNodeWorker('srv1', [
      "const lines = [",
      "'{\"type\":\"system\",\"subtype\":\"init\",\"session_id\":\"s-sm1\",\"model\":\"m1\"}',",
      "'{\"type\":\"system\",\"subtype\":\"init\",\"session_id\":\"s-sm1\",\"model\":\"m1\"}',",
      "'{\"type\":\"system\",\"subtype\":\"init\",\"session_id\":\"s-sm1\",\"model\":\"m2\"}',",
      "'{\"type\":\"assistant\",\"message\":{\"content\":[{\"type\":\"text\",\"text\":\"SM1 answer\"}]}}'",
      "];",
      "for (const l of lines) process.stdout.write(l + '\\n');",
      "process.exitCode = 0;",
    ].join('\n'));
    const worker = makeWorker({
      name: 'smworker',
      command: 'node',
      args: [script.replace(/\\/g, '/')],
      input_mode: 'arg',
      output_format: 'stream-json',
    });

    const served: Array<{ model: string; info: { worker: string; dispatchId: string } }> = [];
    const startingDispatchIds: string[] = [];
    const result = await executeWorker(worker, 'test prompt', {
      timeout: 15,
      onDispatchPhase: (ev) => { if (ev.phase === 'starting') startingDispatchIds.push(ev.dispatchId ?? ''); },
      onServedModel: (model, info) => { served.push({ model, info }); },
    });

    assert.equal(result.success, true, `run must succeed, got: ${JSON.stringify(result)}`);
    assert.ok(result.output.includes('SM1 answer'), `answer intact, got: ${JSON.stringify(result.output)}`);
    assert.deepEqual(served.map((s) => s.model), ['m1', 'm2'],
      `exactly the DISTINCT values in arrival order, RAW (never normalised), got: ${JSON.stringify(served)}`);
    assert.equal(served[0].info.worker, 'smworker', 'info.worker is the worker name');
    assert.ok(startingDispatchIds.length >= 1, 'a starting phase was emitted');
    assert.equal(served[0].info.dispatchId, startingDispatchIds[0],
      'info.dispatchId is the starting phase dispatch id of THIS attempt');
  });

  it('SM2: a text-mode worker never fires the hook', async () => {
    const script = await writeNodeWorker('srv2', "process.stdout.write('plain text answer\\n'); process.exitCode = 0;");
    const worker = makeWorker({
      name: 'smtext',
      command: 'node',
      args: [script.replace(/\\/g, '/')],
      input_mode: 'arg',
    });

    const served: unknown[] = [];
    const result = await executeWorker(worker, 'test prompt', {
      timeout: 10,
      onServedModel: (model, info) => { served.push({ model, info }); },
    });

    assert.equal(result.success, true);
    assert.deepEqual(served, [], 'no stream-json, no served-model calls');
  });

  it('SM3: a throwing hook leaves the run successful with the answer intact', async () => {
    const script = await writeNodeWorker('srv3', [
      "process.stdout.write('{\"type\":\"system\",\"subtype\":\"init\",\"session_id\":\"s-sm3\",\"model\":\"m3\"}\\n');",
      "process.stdout.write('{\"type\":\"assistant\",\"message\":{\"content\":[{\"type\":\"text\",\"text\":\"SM3 answer\"}]}}\\n');",
      "process.exitCode = 0;",
    ].join('\n'));
    const worker = makeWorker({
      name: 'smthrow',
      command: 'node',
      args: [script.replace(/\\/g, '/')],
      input_mode: 'arg',
      output_format: 'stream-json',
    });

    const result = await executeWorker(worker, 'test prompt', {
      timeout: 15,
      onServedModel: () => { throw new Error('hook must never break the stream'); },
    });

    assert.equal(result.success, true, `run must succeed despite the throwing hook, got: ${JSON.stringify(result)}`);
    assert.ok(result.output.includes('SM3 answer'), `answer intact, got: ${JSON.stringify(result.output)}`);
  });
});
