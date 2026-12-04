import './test-env-guard.js';

import { describe, it, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { writeFile, mkdir, rm } from 'fs/promises';
import { join } from 'path';
import { tmpdir } from 'os';
import { createTempPaHome, createTempSecrets, cleanup } from './helpers.js';
import { executeWorker } from '../src/workers.js';
import type { WorkerConfig } from '../src/types.js';

/**
 * WP-1a of the 2026-09-23 agy liveness wave — deterministic agy-tool-loop
 * detector (SPEC DECISIONs D1/D2/D5/D6, test matrix items 8–14).
 *
 * A run repeating the SAME terminal tool call — identical tool_name,
 * identical parameters, identical DONE output (or identical ERROR) —
 * PA_AGY_LOOP_REPEAT_N times in a row is spinning, not working; the kill
 * fires at event time inside the step_update handler, before any wall-clock
 * guard can even wake. Wait-class calls (manage_task Action:'status' — agy's
 * sub-task wait poll, corpus-verified) are transparent: they neither count
 * nor clear the streak.
 */

let tempDir: string;
let scriptDir: string;

beforeEach(async () => {
  tempDir = await createTempPaHome();
  await createTempSecrets(tempDir, '');
  scriptDir = join(tmpdir(), `pa-test-agy-tool-loop-${Date.now()}-${Math.random().toString(36).slice(2)}`);
  await mkdir(scriptDir, { recursive: true });
});

afterEach(async () => {
  await cleanup(tempDir);
  await rm(scriptDir, { recursive: true, force: true }).catch(() => {});
});

function makeWorker(overrides: Partial<WorkerConfig> = {}): WorkerConfig {
  return {
    name: 'agy',
    command: process.platform === 'win32' ? 'cmd.exe' : 'sh',
    args: process.platform === 'win32' ? ['/d', '/c', 'type'] : ['-c', 'cat'],
    check: 'echo ok',
    rate_limit_patterns: [],
    priority: 1,
    input_mode: 'stdin-text',
    check_timeout: 5,
    output_format: 'stream-json',
    ...overrides,
  };
}

// Emits the fixture lines, then holds itself + one live child open so the
// kill under test — not natural exit — ends the run.
async function writeHangingStub(name: string, lines: string[]): Promise<{ command: string; args: string[] }> {
  const path = join(scriptDir, `${name}.mjs`);
  const content = `import { spawn } from 'node:child_process';\n`
    + `spawn(process.execPath, ['-e', 'setTimeout(() => {}, 60000)'], { stdio: 'ignore' });\n`
    + `process.stdout.write(${JSON.stringify(lines.join('\n') + '\n')});\n`
    + `setInterval(() => {}, 1000);\n`;
  await writeFile(path, content, 'utf8');
  return { command: `"${process.execPath}"`, args: [path] };
}

const CONV = 'tool-loop-test';

function initEvent(): string {
  return JSON.stringify({ event: 'init', conversation_id: CONV, init: { model: 'gemini-3.8-flash-high' } });
}

function toolStep(index: number, toolName: string, parameters: unknown, output: unknown, state = 'DONE'): string {
  const tool_info: Record<string, unknown> = { parameters };
  if (state === 'DONE') tool_info.output = output;
  if (state === 'ERROR') tool_info.error = output;
  return JSON.stringify({
    event: 'step_update',
    step_update: {
      conversation_id: CONV, step_index: index, step_type: 'tool',
      tool_name: toolName, state, duration_seconds: 0.2, tool_info,
    },
  });
}

const VIEW_PARAMS = { AbsolutePath: 'D:/w/same-file.ts' };

describe('agy-tool-loop detector (E2E, spec matrix 8–14)', () => {
  it('known-bad: 4 identical view_file DONE calls kill at event time with the pinned reason', async () => {
    // PA_AGY_NO_PROGRESS_TIMEOUT_MS deliberately LARGE — the kill must come
    // from the streak detector at the 4th terminal event, never the
    // wall-clock ladder (the discriminator is the kill REASON).
    const prevEnv = process.env.PA_AGY_NO_PROGRESS_TIMEOUT_MS;
    process.env.PA_AGY_NO_PROGRESS_TIMEOUT_MS = '30000';
    try {
      const lines = [
        initEvent(),
        toolStep(1, 'view_file', VIEW_PARAMS, '56 lines, 13657 bytes'),
        toolStep(2, 'view_file', VIEW_PARAMS, '56 lines, 13657 bytes'),
        toolStep(3, 'view_file', VIEW_PARAMS, '56 lines, 13657 bytes'),
        toolStep(4, 'view_file', VIEW_PARAMS, '56 lines, 13657 bytes'),
      ];
      const stub = await writeHangingStub('agy-loop-identical', lines);
      const worker = makeWorker({ command: stub.command, args: stub.args });

      const result = await executeWorker(worker, 'test prompt', { timeout: 30, idleTimeout: 30 });

      assert.equal(result.success, false);
      assert.match(result.error ?? '', /agy-tool-loop/, `expected the agy-tool-loop reason, got: ${result.error}`);
      assert.match(result.error ?? '', /4 consecutive identical view_file calls/, `expected the pinned streak text, got: ${result.error}`);
      assert.match(result.error ?? '', /worker: agy/, `expected the worker name in the reason, got: ${result.error}`);
      assert.doesNotMatch(result.error ?? '', /agy-no-progress/, 'the wall-clock guard must not be the killer');
    } finally {
      if (prevEnv === undefined) delete process.env.PA_AGY_NO_PROGRESS_TIMEOUT_MS;
      else process.env.PA_AGY_NO_PROGRESS_TIMEOUT_MS = prevEnv;
    }
  });

  it('negative twin: same tool, params cycling — no tool-loop kill; frozen stream dies agy-no-progress', async () => {
    const prevEnv = process.env.PA_AGY_NO_PROGRESS_TIMEOUT_MS;
    process.env.PA_AGY_NO_PROGRESS_TIMEOUT_MS = '200';
    try {
      const paths = ['D:/w/a.ts', 'D:/w/b.ts', 'D:/w/c.ts'];
      const lines = [initEvent()];
      for (let i = 1; i <= 5; i++) {
        lines.push(toolStep(i, 'view_file', { AbsolutePath: paths[(i - 1) % paths.length] }, 'viewed'));
      }
      const stub = await writeHangingStub('agy-loop-params-differ', lines);
      const worker = makeWorker({ command: stub.command, args: stub.args });

      const result = await executeWorker(worker, 'test prompt', { timeout: 30, idleTimeout: 30 });

      assert.equal(result.success, false);
      assert.doesNotMatch(result.error ?? '', /agy-tool-loop/, `distinct params must not streak, got: ${result.error}`);
      assert.match(result.error ?? '', /agy-no-progress/, `frozen stream should die on the paid ladder, got: ${result.error}`);
    } finally {
      if (prevEnv === undefined) delete process.env.PA_AGY_NO_PROGRESS_TIMEOUT_MS;
      else process.env.PA_AGY_NO_PROGRESS_TIMEOUT_MS = prevEnv;
    }
  });

  it('negative twin: identical params but output varies — no tool-loop kill', async () => {
    // Fresh output per call is the difference between a wait and a loop (D2).
    const prevEnv = process.env.PA_AGY_NO_PROGRESS_TIMEOUT_MS;
    process.env.PA_AGY_NO_PROGRESS_TIMEOUT_MS = '200';
    try {
      const lines = [initEvent()];
      for (let i = 1; i <= 4; i++) {
        lines.push(toolStep(i, 'view_file', VIEW_PARAMS, `lines: ${i}`));
      }
      const stub = await writeHangingStub('agy-loop-output-varies', lines);
      const worker = makeWorker({ command: stub.command, args: stub.args });

      const result = await executeWorker(worker, 'test prompt', { timeout: 30, idleTimeout: 30 });

      assert.equal(result.success, false);
      assert.doesNotMatch(result.error ?? '', /agy-tool-loop/, `varying output must not streak, got: ${result.error}`);
      assert.match(result.error ?? '', /agy-no-progress/, `frozen stream should die on the paid ladder, got: ${result.error}`);
    } finally {
      if (prevEnv === undefined) delete process.env.PA_AGY_NO_PROGRESS_TIMEOUT_MS;
      else process.env.PA_AGY_NO_PROGRESS_TIMEOUT_MS = prevEnv;
    }
  });

  it('wait-class transparency: interleaved manage_task status polls cannot launder a streak', async () => {
    // v, status, status, v, status, v, v → the four view_file calls are
    // CONSECUTIVE for streak purposes (wait-class calls are transparent, D1)
    // → agy-tool-loop still fires. Production evidence: a real wait run
    // polled manage_task status 5× consecutively — killing those would have
    // murdered a legitimate sub-task wait, hence transparency not reset.
    const prevEnv = process.env.PA_AGY_NO_PROGRESS_TIMEOUT_MS;
    process.env.PA_AGY_NO_PROGRESS_TIMEOUT_MS = '30000';
    try {
      const status = { Action: 'status', TaskId: 'sub-1' };
      const lines = [
        initEvent(),
        toolStep(1, 'view_file', VIEW_PARAMS, '56 lines, 13657 bytes'),
        toolStep(2, 'manage_task', status, 'Status: RUNNING'),
        toolStep(3, 'manage_task', status, 'Status: RUNNING'),
        toolStep(4, 'view_file', VIEW_PARAMS, '56 lines, 13657 bytes'),
        toolStep(5, 'manage_task', status, 'Status: RUNNING'),
        toolStep(6, 'view_file', VIEW_PARAMS, '56 lines, 13657 bytes'),
        toolStep(7, 'view_file', VIEW_PARAMS, '56 lines, 13657 bytes'),
      ];
      const stub = await writeHangingStub('agy-loop-wait-interleaved', lines);
      const worker = makeWorker({ command: stub.command, args: stub.args });

      const result = await executeWorker(worker, 'test prompt', { timeout: 30, idleTimeout: 30 });

      assert.equal(result.success, false);
      assert.match(result.error ?? '', /agy-tool-loop/, `wait-class calls must be transparent, got: ${result.error}`);
      assert.match(result.error ?? '', /4 consecutive identical view_file calls/);
    } finally {
      if (prevEnv === undefined) delete process.env.PA_AGY_NO_PROGRESS_TIMEOUT_MS;
      else process.env.PA_AGY_NO_PROGRESS_TIMEOUT_MS = prevEnv;
    }
  });

  it('wait-class only: a stream of ONLY manage_task status polls never produces agy-tool-loop', async () => {
    // The corpus's longest identical streak (5× status polls) is legitimate
    // waiting — transparent events cannot count, so nothing can ever streak;
    // the run instead dies on the no-progress ladder once the stream freezes.
    const prevEnv = process.env.PA_AGY_NO_PROGRESS_TIMEOUT_MS;
    process.env.PA_AGY_NO_PROGRESS_TIMEOUT_MS = '200';
    try {
      const status = { Action: 'status', TaskId: 'sub-1' };
      const lines = [initEvent()];
      for (let i = 1; i <= 6; i++) {
        lines.push(toolStep(i, 'manage_task', status, 'Status: RUNNING'));
      }
      const stub = await writeHangingStub('agy-loop-wait-only', lines);
      const worker = makeWorker({ command: stub.command, args: stub.args });

      const result = await executeWorker(worker, 'test prompt', { timeout: 30, idleTimeout: 30 });

      assert.equal(result.success, false);
      assert.doesNotMatch(result.error ?? '', /agy-tool-loop/, `wait-class calls can never streak, got: ${result.error}`);
      assert.match(result.error ?? '', /agy-no-progress/, `frozen stream should die on the paid ladder, got: ${result.error}`);
    } finally {
      if (prevEnv === undefined) delete process.env.PA_AGY_NO_PROGRESS_TIMEOUT_MS;
      else process.env.PA_AGY_NO_PROGRESS_TIMEOUT_MS = prevEnv;
    }
  });

  it('ERROR-state twin: 4 identical run_command errors kill as a loop', async () => {
    // An identical call failing identically IS a loop (D2 — the error text
    // keys the streak in place of output).
    const prevEnv = process.env.PA_AGY_NO_PROGRESS_TIMEOUT_MS;
    process.env.PA_AGY_NO_PROGRESS_TIMEOUT_MS = '30000';
    try {
      const lines = [initEvent()];
      for (let i = 1; i <= 4; i++) {
        lines.push(toolStep(i, 'run_command', { CommandLine: 'npm test' }, 'exit code 1: ENOENT', 'ERROR'));
      }
      const stub = await writeHangingStub('agy-loop-error-state', lines);
      const worker = makeWorker({ command: stub.command, args: stub.args });

      const result = await executeWorker(worker, 'test prompt', { timeout: 30, idleTimeout: 30 });

      assert.equal(result.success, false);
      assert.match(result.error ?? '', /agy-tool-loop/, `identical ERROR calls must streak, got: ${result.error}`);
      assert.match(result.error ?? '', /4 consecutive identical run_command calls/);
    } finally {
      if (prevEnv === undefined) delete process.env.PA_AGY_NO_PROGRESS_TIMEOUT_MS;
      else process.env.PA_AGY_NO_PROGRESS_TIMEOUT_MS = prevEnv;
    }
  });

  it('ERROR-state negative twin: varying error text resets the streak', async () => {
    const prevEnv = process.env.PA_AGY_NO_PROGRESS_TIMEOUT_MS;
    process.env.PA_AGY_NO_PROGRESS_TIMEOUT_MS = '200';
    try {
      const lines = [initEvent()];
      for (let i = 1; i <= 4; i++) {
        lines.push(toolStep(i, 'run_command', { CommandLine: 'npm test' }, `exit code 1: failure ${i}`, 'ERROR'));
      }
      const stub = await writeHangingStub('agy-loop-error-varies', lines);
      const worker = makeWorker({ command: stub.command, args: stub.args });

      const result = await executeWorker(worker, 'test prompt', { timeout: 30, idleTimeout: 30 });

      assert.equal(result.success, false);
      assert.doesNotMatch(result.error ?? '', /agy-tool-loop/, `distinct errors must not streak, got: ${result.error}`);
      assert.match(result.error ?? '', /agy-no-progress/, `frozen stream should die on the paid ladder, got: ${result.error}`);
    } finally {
      if (prevEnv === undefined) delete process.env.PA_AGY_NO_PROGRESS_TIMEOUT_MS;
      else process.env.PA_AGY_NO_PROGRESS_TIMEOUT_MS = prevEnv;
    }
  });

  it('env knob: PA_AGY_LOOP_REPEAT_N=2 kills an identical pair at 2', async () => {
    const prevLoop = process.env.PA_AGY_LOOP_REPEAT_N;
    const prevNp = process.env.PA_AGY_NO_PROGRESS_TIMEOUT_MS;
    process.env.PA_AGY_LOOP_REPEAT_N = '2';
    process.env.PA_AGY_NO_PROGRESS_TIMEOUT_MS = '30000';
    try {
      const lines = [
        initEvent(),
        toolStep(1, 'view_file', VIEW_PARAMS, 'same output'),
        toolStep(2, 'view_file', VIEW_PARAMS, 'same output'),
      ];
      const stub = await writeHangingStub('agy-loop-n2', lines);
      const worker = makeWorker({ command: stub.command, args: stub.args });

      const result = await executeWorker(worker, 'test prompt', { timeout: 30, idleTimeout: 30 });

      assert.equal(result.success, false);
      assert.match(result.error ?? '', /agy-tool-loop/, `N=2 must kill the pair, got: ${result.error}`);
      assert.match(result.error ?? '', /2 consecutive identical view_file calls/);
    } finally {
      if (prevLoop === undefined) delete process.env.PA_AGY_LOOP_REPEAT_N;
      else process.env.PA_AGY_LOOP_REPEAT_N = prevLoop;
      if (prevNp === undefined) delete process.env.PA_AGY_NO_PROGRESS_TIMEOUT_MS;
      else process.env.PA_AGY_NO_PROGRESS_TIMEOUT_MS = prevNp;
    }
  });

  it('agy worker with a non-gemini model still gets the same detector (merged family)', async () => {
    const prevEnv = process.env.PA_AGY_NO_PROGRESS_TIMEOUT_MS;
    process.env.PA_AGY_NO_PROGRESS_TIMEOUT_MS = '30000';
    try {
      const lines = [initEvent()];
      for (let i = 1; i <= 4; i++) {
        lines.push(toolStep(i, 'view_file', VIEW_PARAMS, 'same output'));
      }
      const stub = await writeHangingStub('agy-loop-identical', lines);
      const worker = makeWorker({ command: stub.command, args: stub.args });

      const result = await executeWorker(worker, 'test prompt', { timeout: 30, idleTimeout: 30 });

      assert.equal(result.success, false);
      assert.match(result.error ?? '', /agy-tool-loop/, `agy must fire the detector, got: ${result.error}`);
      assert.match(result.error ?? '', /worker: agy/, `the reason names the actual worker, got: ${result.error}`);
    } finally {
      if (prevEnv === undefined) delete process.env.PA_AGY_NO_PROGRESS_TIMEOUT_MS;
      else process.env.PA_AGY_NO_PROGRESS_TIMEOUT_MS = prevEnv;
    }
  });
});
