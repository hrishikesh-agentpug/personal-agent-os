import './test-env-guard.js';

import { describe, it, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { writeFile, mkdir, rm } from 'fs/promises';
import { join } from 'path';
import { tmpdir } from 'os';
import { createTempPaHome, createTempSecrets, cleanup } from './helpers.js';
import { executeWorker } from '../src/workers.js';
import * as workerExec from '../src/worker-exec.js';
import { _setLadderLivenessForTest } from '../src/worker-exec.js';
import type { WorkerConfig } from '../src/types.js';

/**
 * WP-1a of the 2026-09-23 agy liveness wave
 * (plans/2026-09-23-agy-progress-and-auth-relogin-SPEC.md, DECISIONs D1–D6).
 *
 * The defect: a silent-but-working agy run — streaming step_update events with
 * no usable text_delta for minutes — was killed by the no-progress ladder
 * because EVERY fire consumed one of NO_PROGRESS_MAX_EXTENDS paid extensions,
 * even while the step counter was visibly advancing. Step advancement now
 * earns a FREE extension (no ladder work, no paid-slot consumption); the paid
 * ladder still bounds a truly frozen stream, and a deterministic identical-
 * terminal-call streak detector kills `agy-tool-loop` spins at event time.
 *
 * The new exports land in this wave; access them through a typed cast so this
 * file type-checks against HEAD for the pre-change reproduction run (TDD —
 * tests written before the functions they pin; at HEAD the pure-unit cases
 * fail on undefined bindings and test 'silent-working survival' fails on the
 * real agy-no-progress kill — the known-bad proof).
 */
const we = workerExec as unknown as {
  stableStringify(value: unknown): string;
  isWaitClassToolCall(toolName: unknown, parameters: unknown): boolean;
  agyLoopRepeatN(): number;
  isWorkerFaultKillReason(reason: string): boolean;
};

let tempDir: string;
let scriptDir: string;

beforeEach(async () => {
  tempDir = await createTempPaHome();
  await createTempSecrets(tempDir, '');
  scriptDir = join(tmpdir(), `pa-test-agy-liveness-${Date.now()}-${Math.random().toString(36).slice(2)}`);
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

// A stub that emits lines and then keeps the process alive (never exits on
// its own) so a guard — not natural exit — ends the test. Holds one live
// child so the liveness ladder's process-tree check finds a running tool.
async function writeHangingStub(name: string, lines: string[]): Promise<{ command: string; args: string[] }> {
  const path = join(scriptDir, `${name}.mjs`);
  const content = `import { spawn } from 'node:child_process';\n`
    + `spawn(process.execPath, ['-e', 'setTimeout(() => {}, 60000)'], { stdio: 'ignore' });\n`
    + `process.stdout.write(${JSON.stringify(lines.join('\n') + '\n')});\n`
    + `setInterval(() => {}, 1000);\n`;
  await writeFile(path, content, 'utf8');
  return { command: `"${process.execPath}"`, args: [path] };
}

const CONV = 'liveness-test';

function stepUpdate(index: number, fields: Record<string, unknown>): string {
  return JSON.stringify({
    event: 'step_update',
    step_update: { conversation_id: CONV, step_index: index, state: 'DONE', ...fields },
  });
}

function initEvent(): string {
  return JSON.stringify({ event: 'init', conversation_id: CONV, init: { model: 'gemini-3.8-flash-high' } });
}

describe('WP-1a pure units — loop-detector + fault-gate helpers', () => {
  it('stableStringify: key-order-insensitive, array-order-sensitive, nested objects', () => {
    assert.equal(we.stableStringify({ a: 1, b: 2 }), we.stableStringify({ b: 2, a: 1 }));
    assert.notEqual(we.stableStringify({ a: [1, 2] }), we.stableStringify({ a: [2, 1] }), 'arrays keep order');
    assert.equal(
      we.stableStringify({ x: { a: 1, b: 2 }, y: [{ c: 3, d: 4 }] }),
      we.stableStringify({ y: [{ d: 4, c: 3 }], x: { b: 2, a: 1 } }),
      'nested objects sort keys recursively',
    );
    assert.equal(we.stableStringify({}), '{}');
    assert.equal(we.stableStringify([]), '[]');
  });

  it('isWaitClassToolCall: only manage_task + Action:status is transparent', () => {
    assert.equal(we.isWaitClassToolCall('manage_task', { Action: 'status', TaskId: 't1' }), true);
    assert.equal(we.isWaitClassToolCall('manage_task', { Action: 'kill', TaskId: 't1' }), false);
    assert.equal(we.isWaitClassToolCall('manage_task', {}), false, 'missing Action is not wait-class');
    assert.equal(we.isWaitClassToolCall('manage_task', undefined), false);
    assert.equal(we.isWaitClassToolCall('view_file', { Action: 'status' }), false);
  });

  it('agyLoopRepeatN: unset/invalid → 4, valid positive → value', () => {
    const prev = process.env.PA_AGY_LOOP_REPEAT_N;
    try {
      delete process.env.PA_AGY_LOOP_REPEAT_N;
      assert.equal(we.agyLoopRepeatN(), 4);
      process.env.PA_AGY_LOOP_REPEAT_N = '2';
      assert.equal(we.agyLoopRepeatN(), 2);
      for (const bad of ['0', 'abc', '-1']) {
        process.env.PA_AGY_LOOP_REPEAT_N = bad;
        assert.equal(we.agyLoopRepeatN(), 4, `invalid ${JSON.stringify(bad)} must fall back to 4`);
      }
    } finally {
      if (prev === undefined) delete process.env.PA_AGY_LOOP_REPEAT_N;
      else process.env.PA_AGY_LOOP_REPEAT_N = prev;
    }
  });

  it('isWorkerFaultKillReason: three agy fault prefixes → true; other kills → false', () => {
    for (const reason of [
      'Killed: agy-error-loop after 2 consecutive error_message steps — no usable output (worker: agy)',
      'Killed: agy-no-progress — no usable output for 20s (3 liveness extensions without progress; forcing termination)',
      'Killed: agy-tool-loop — 4 consecutive identical view_file calls (no usable output; worker: agy)',
    ]) {
      assert.equal(we.isWorkerFaultKillReason(reason), true, `must cool the worker: ${reason}`);
    }
    for (const reason of [
      'Killed: no activity for 8s (idle timeout)',
      'evaluator-done',
      'Killed: absolute timeout exceeded after 2 extensions',
      'Killed: exceeded max timeout of 600s',
      'Killed: LLM evaluator decided to stop (looping)',
    ]) {
      assert.equal(we.isWorkerFaultKillReason(reason), false, `must NOT cool the worker: ${reason}`);
    }
  });
});

describe('agy step-advancement free extension (E2E, spec matrix 5–7)', () => {
  it('silent-working survival: a run streaming DISTINCT tool steps is never killed (reproduction of the false kill)', async () => {
    // THE bug this wave fixes: tool step_update events carry no usable
    // text_delta, so at HEAD every no-progress fire walks the paid ladder
    // (process-tree WMI queries, seconds each on a contended box) and the run
    // dies at the 3rd extension — mid-work. The stub emits a DISTINCT tool
    // step every 50ms (varying parameters — mirrors the real run's
    // view_file/run_command/write_to_file mix) plus a live child, for ~8.5s,
    // then a result event and exit 0.
    const prevEnv = process.env.PA_AGY_NO_PROGRESS_TIMEOUT_MS;
    process.env.PA_AGY_NO_PROGRESS_TIMEOUT_MS = '200';
    try {
      const path = join(scriptDir, 'agy-silent-working.mjs');
      const content = `import { spawn } from 'node:child_process';\n`
        + `spawn(process.execPath, ['-e', 'setTimeout(() => {}, 60000)'], { stdio: 'ignore' });\n`
        + `process.stdout.write(${JSON.stringify(initEvent() + '\n')});\n`
        + `const TOOLS = ['view_file', 'run_command', 'write_to_file'];\n`
        + `let i = 0;\n`
        + `const iv = setInterval(() => {\n`
        + `  i++;\n`
        + `  const tn = TOOLS[i % TOOLS.length];\n`
        + `  const parameters = tn === 'view_file' ? { AbsolutePath: 'D:/w/file-' + i + '.ts' }\n`
        + `    : tn === 'run_command' ? { CommandLine: 'echo step-' + i }\n`
        + `    : { TargetFile: 'D:/w/out-' + i + '.ts' };\n`
        + `  process.stdout.write(JSON.stringify({ event: 'step_update', step_update: { conversation_id: ${JSON.stringify(CONV)}, step_index: i, step_type: 'tool', tool_name: tn, state: 'DONE', duration_seconds: 0.2, tool_info: { parameters, output: 'ok-' + i } } }) + '\\n');\n`
        + `}, 50);\n`
        + `setTimeout(() => {\n`
        + `  clearInterval(iv);\n`
        + `  process.stdout.write(${JSON.stringify(JSON.stringify({
            event: 'result',
            result: { conversation_id: CONV, status: 'SUCCESS', response: 'silent work done\n', duration_seconds: 8.5, num_turns: 1 },
          }) + '\n')});\n`
        + `  process.exit(0);\n`
        + `}, 8500);\n`;
      await writeFile(path, content, 'utf8');
      const worker = makeWorker({ command: `"${process.execPath}"`, args: [path] });

      // Capture the [check] status lines — the free-extension message is a
      // pinned contract string (SPEC exact-strings table).
      const checkLines: string[] = [];
      const so = process.stdout as any;
      const origWrite = so.write.bind(process.stdout);
      so.write = (chunk: any, ...rest: any[]) => {
        checkLines.push(String(chunk));
        return origWrite(chunk, ...rest);
      };
      let result: Awaited<ReturnType<typeof executeWorker>>;
      try {
        result = await executeWorker(worker, 'test prompt', {
          timeout: 30,
          idleTimeout: 30, // stays out of the way — every stdout byte resets it
        });
      } finally {
        so.write = origWrite;
      }

      assert.equal(result.success, true, `a run advancing through distinct tool steps must survive; got: ${result.error}`);
      assert.equal(result.output, 'silent work done\n');
      assert.doesNotMatch(result.error ?? '', /agy-no-progress/);
      const checks = checkLines.join('');
      assert.match(checks, /steps advanced \(/, `expected the free-extension status line, got check lines: ${checks.slice(-400)}`);
      assert.match(checks, /extending without consuming a liveness extension/);
    } finally {
      if (prevEnv === undefined) delete process.env.PA_AGY_NO_PROGRESS_TIMEOUT_MS;
      else process.env.PA_AGY_NO_PROGRESS_TIMEOUT_MS = prevEnv;
    }
  });

  it('freeze-then-die: one tool step then silence still dies on the paid ladder (regression)', async () => {
    // After the free-extension refactor the paid cap must be intact: a stream
    // that stops advancing gets ONE free fire (the step that already landed),
    // then burns paid extensions and dies at NO_PROGRESS_MAX_EXTENDS.
    const prevEnv = process.env.PA_AGY_NO_PROGRESS_TIMEOUT_MS;
    process.env.PA_AGY_NO_PROGRESS_TIMEOUT_MS = '200';
    try {
      const lines = [
        initEvent(),
        stepUpdate(1, { step_type: 'tool', tool_name: 'run_command', duration_seconds: 0.5, tool_info: { parameters: { CommandLine: 'echo hi' }, output: 'hi' } }),
      ];
      const stub = await writeHangingStub('agy-freeze-die', lines);
      const worker = makeWorker({ command: stub.command, args: stub.args });

      const result = await executeWorker(worker, 'test prompt', {
        timeout: 30,
        idleTimeout: 30,
      });

      assert.equal(result.success, false);
      assert.match(result.error ?? '', /agy-no-progress/, `expected a greppable agy-no-progress reason, got: ${result.error}`);
      assert.match(result.error ?? '', /3 liveness extensions/, `expected the NO_PROGRESS_MAX_EXTENDS cap in the reason, got: ${result.error}`);
    } finally {
      if (prevEnv === undefined) delete process.env.PA_AGY_NO_PROGRESS_TIMEOUT_MS;
      else process.env.PA_AGY_NO_PROGRESS_TIMEOUT_MS = prevEnv;
    }
  });

  it('narration-only steps do NOT count as productive: pure narration stream dies agy-no-progress (D3 amendment)', async () => {
    // The 668s incident class: agent_response steps carrying narration-only
    // text_deltas arrive forever, so raw agyStepsSeen advances while nothing
    // usable is produced. Under the D3 amendment these steps are NOT
    // productive — the stream reads frozen to the comparator, the paid
    // ladder runs, and the cap kill lands as agy-no-progress (NOT max
    // timeout). Mirrors the pre-existing narration-spin test's stub shape;
    // that test's unchanged expectation must keep passing for this reason.
    const prevEnv = process.env.PA_AGY_NO_PROGRESS_TIMEOUT_MS;
    process.env.PA_AGY_NO_PROGRESS_TIMEOUT_MS = '200';
    try {
      const path = join(scriptDir, 'agy-narration-not-productive.mjs');
      const first = [
        initEvent(),
        stepUpdate(1, { step_type: 'agent_response', text_delta: 'Waiting for X to finish.', duration_seconds: 0.5 }),
      ];
      const recurring = stepUpdate(2, { step_type: 'agent_response', text_delta: 'Still waiting for X.', duration_seconds: 0.1 });
      const content = `import { spawn } from 'node:child_process';\n`
        + `spawn(process.execPath, ['-e', 'setTimeout(() => {}, 60000)'], { stdio: 'ignore' });\n`
        + `process.stdout.write(${JSON.stringify(first.join('\n') + '\n')});\n`
        + `setInterval(() => { process.stdout.write(${JSON.stringify(recurring + '\n')}); }, 50);\n`;
      await writeFile(path, content, 'utf8');
      const worker = makeWorker({ command: `"${process.execPath}"`, args: [path] });

      const result = await executeWorker(worker, 'test prompt', {
        timeout: 30,
        idleTimeout: 30, // every stdout byte resets it — must not be the killer
      });

      assert.equal(result.success, false);
      assert.match(result.error ?? '', /agy-no-progress/, `narration-only steps must look frozen to the guard, got: ${result.error}`);
      assert.match(result.error ?? '', /3 liveness extensions/, `expected the paid cap in the reason, got: ${result.error}`);
      assert.doesNotMatch(result.error ?? '', /max timeout/, 'a narration spinner must die on the guard, not the absolute timeout');
    } finally {
      if (prevEnv === undefined) delete process.env.PA_AGY_NO_PROGRESS_TIMEOUT_MS;
      else process.env.PA_AGY_NO_PROGRESS_TIMEOUT_MS = prevEnv;
    }
  });

  it('burst-then-freeze: an early burst earns free fires but does not immunize — paid cap still kills', async () => {
    // Step advancement must be SUSTAINED: ~500ms of distinct steps earns free
    // extensions while it lasts; once the stream freezes the paid ladder runs
    // and the cap kill lands.
    const prevEnv = process.env.PA_AGY_NO_PROGRESS_TIMEOUT_MS;
    process.env.PA_AGY_NO_PROGRESS_TIMEOUT_MS = '200';
    try {
      const path = join(scriptDir, 'agy-burst-freeze.mjs');
      const lines: string[] = [];
      for (let i = 1; i <= 10; i++) {
        lines.push(JSON.stringify({
          event: 'step_update',
          step_update: {
            conversation_id: CONV, step_index: i, step_type: 'tool',
            tool_name: 'view_file', state: 'DONE', duration_seconds: 0.1,
            tool_info: { parameters: { AbsolutePath: `D:/w/burst-${i}.ts` }, output: `view ${i}` },
          },
        }));
      }
      const content = `import { spawn } from 'node:child_process';\n`
        + `spawn(process.execPath, ['-e', 'setTimeout(() => {}, 60000)'], { stdio: 'ignore' });\n`
        + `process.stdout.write(${JSON.stringify(initEvent() + '\n')});\n`
        + `let i = 0;\n`
        + `const burst = ${JSON.stringify(lines)};\n`
        + `const iv = setInterval(() => {\n`
        + `  if (i >= burst.length) { clearInterval(iv); return; }\n`
        + `  process.stdout.write(burst[i++] + '\\n');\n`
        + `}, 50);\n`
        + `setInterval(() => {}, 1000);\n`;
      await writeFile(path, content, 'utf8');
      const worker = makeWorker({ command: `"${process.execPath}"`, args: [path] });

      // The paid ladder's process-tree check is injected as "alive" so the
      // assertion pins the cap, not a race: on a loaded macOS CI runner the
      // real fresh query missed the stub's grandchild and the no-liveness arm
      // killed before the cap (public CI run 48512323877). Same seam as WP10.
      _setLadderLivenessForTest({ hasChildProcesses: async () => true });
      let result: Awaited<ReturnType<typeof executeWorker>>;
      try {
        result = await executeWorker(worker, 'test prompt', {
          timeout: 30,
          idleTimeout: 30,
        });
      } finally {
        _setLadderLivenessForTest(null);
      }

      assert.equal(result.success, false);
      assert.match(result.error ?? '', /agy-no-progress/, `a frozen stream must still die, got: ${result.error}`);
      assert.match(result.error ?? '', /3 liveness extensions/, `expected the paid cap in the reason, got: ${result.error}`);
    } finally {
      if (prevEnv === undefined) delete process.env.PA_AGY_NO_PROGRESS_TIMEOUT_MS;
      else process.env.PA_AGY_NO_PROGRESS_TIMEOUT_MS = prevEnv;
    }
  });
});
