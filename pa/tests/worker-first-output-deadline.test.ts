import './test-env-guard.js';

import { describe, it, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { writeFile, mkdir, readFile, readdir, mkdtemp, rm } from 'fs/promises';
import { existsSync } from 'fs';
import { join, resolve } from 'path';
import { tmpdir } from 'os';
import { createTempPaHome, cleanup } from './helpers.js';
import { executeWorker, _setDispatchWindowDepsForTest } from '../src/worker-exec.js';
import {
  resolveFirstOutputDeadlineMs,
  FIRST_OUTPUT_DEADLINE_ERROR,
  FirstOutputDeadlineError,
} from '../src/worker-exec.js';
import { flushLog } from '../src/lib/log.js';
import type { WorkerConfig, RunOptions, CommandResult } from '../src/types.js';
import type { DispatchWindow, CloseResult } from '../src/lib/worker-edit-audit.js';

// dispatch-durability 2026-10-22 WP-16: the first-output deadline caps the
// post-spawn silence. A spawned worker that produces ZERO stdout bytes within
// the deadline is killed and failed over. The can-fail neuter is FO1: with
// PA_WORKER_FIRST_OUTPUT_MS=0 the deadline is off, so FO1's assertions
// (deadline fires, no spawn, locks released) cannot hold — the check
// discriminates.

let tempDir: string;
let scriptDir: string;
let tempRoot: string;
let savedTmp: string | undefined;
let savedTemp: string | undefined;
let savedTmpDir: string | undefined;

beforeEach(async () => {
  savedTmp = process.env.TMP;
  savedTemp = process.env.TEMP;
  savedTmpDir = process.env.TMPDIR;
  tempRoot = await mkdtemp(join(tmpdir(), 'pa-test-fo-'));
  process.env.TMP = tempRoot;
  process.env.TEMP = tempRoot;
  process.env.TMPDIR = tempRoot;
  tempDir = await createTempPaHome();
  scriptDir = join(tempRoot, 'scripts');
  await mkdir(scriptDir, { recursive: true });
  assert.equal(resolve(tmpdir()), resolve(tempRoot), 'the temp dir redirect took effect');
  delete process.env.PA_WORKER_FIRST_OUTPUT_MS;
  _setDispatchWindowDepsForTest(null);
});

afterEach(async () => {
  delete process.env.PA_WORKER_FIRST_OUTPUT_MS;
  _setDispatchWindowDepsForTest(null);
  await flushLog();
  await cleanup(tempDir);
  if (savedTmp === undefined) delete process.env.TMP; else process.env.TMP = savedTmp;
  if (savedTemp === undefined) delete process.env.TEMP; else process.env.TEMP = savedTemp;
  if (savedTmpDir === undefined) delete process.env.TMPDIR; else process.env.TMPDIR = savedTmpDir;
  try { await rm(tempRoot, { recursive: true, force: true }); } catch { /* best effort */ }
});

function makeWorker(overrides: Partial<WorkerConfig> = {}): WorkerConfig {
  return {
    name: 'firstoutput',
    command: 'firstoutput',
    args: [],
    check: 'echo ok',
    rate_limit_patterns: [],
    priority: 1,
    input_mode: 'arg',
    check_timeout: 5,
    ...overrides,
  };
}

/** A stub worker that NEVER writes stdout (hangs or exits silently). */
async function writeSilentStub(baseName: string): Promise<string> {
  const path = join(scriptDir, `${baseName}.cmd`);
  if (process.platform === 'win32') {
    // cmd.exe that waits forever without output - use ping loop which is reliable
    await writeFile(path, `@echo off\r\n:loop\r\nping -n 2 127.0.0.1 >nul\r\ngoto loop\r\n`, 'utf8');
  } else {
    // Sleep for a long time without output
    await writeFile(path, `#!/bin/sh\nwhile true; do sleep 1; done\n`, 'utf8');
    const { chmod } = await import('fs/promises');
    await chmod(path, 0o755);
  }
  return path;
}

/** A stub worker that writes stdout after a delay. */
async function writeDelayedOutputStub(baseName: string, delayMs: number, output: string): Promise<string> {
  const path = join(scriptDir, `${baseName}.cmd`);
  if (process.platform === 'win32') {
    // Use timeout to delay, then echo
    await writeFile(path, `@echo off\r\nping -n ${Math.ceil(delayMs / 1000) + 1} 127.0.0.1 >nul\r\necho ${output}\r\n`, 'utf8');
  } else {
    await writeFile(path, `#!/bin/sh\nsleep ${(delayMs / 1000).toFixed(1)}\necho "${output}"\n`, 'utf8');
    const { chmod } = await import('fs/promises');
    await chmod(path, 0o755);
  }
  return path;
}

function fakeWindow(id: string, dispatchId: string, resource: string, provider: string): DispatchWindow {
  return {
    id,
    resource,
    worker: null,
    startedAt: Date.now(),
    botPid: process.pid,
    before: { headSha: '', entries: {} },
    reservedAtStart: [],
    dispatchId,
    provider,
    ownerTopic: null,
  };
}

async function activeLocks(): Promise<Array<{ resource: string; agent: string }>> {
  const file = join(process.env.PA_HOME as string, 'blackboard.json');
  try {
    const raw = await readFile(file, 'utf8');
    const data = JSON.parse(raw) as { active_locks?: Array<{ resource: string; agent: string }> };
    return data.active_locks ?? [];
  } catch {
    return [];
  }
}

async function workerPidFiles(): Promise<string[]> {
  const dir = join(process.env.PA_HOME as string, 'worker-pids');
  if (!existsSync(dir)) return [];
  return (await readdir(dir)).filter((f) => f.endsWith('.json'));
}

async function firstOutputDeadlineRows(): Promise<number> {
  await flushLog();
  const file = join(process.env.PA_HOME as string, 'app.log.jsonl');
  try {
    const raw = await readFile(file, 'utf8');
    return raw
      .split('\n')
      .filter(Boolean)
      .map((l) => JSON.parse(l) as Record<string, unknown>)
      .filter((r) => r.message === 'worker first-output deadline exceeded').length;
  } catch {
    return 0;
  }
}

function sleep(ms: number): Promise<void> {
  return new Promise((r) => setTimeout(r, ms));
}

describe('worker-exec: first-output deadline (WP-16)', () => {
  it('FO1: a spawned worker with zero stdout trips the deadline — killed, locks released', async () => {
    process.env.PA_WORKER_FIRST_OUTPUT_MS = '500';
    const stubPath = await writeSilentStub('fo1');
    const resource = 'fo-resource-1';

    // The deadline applies to streaming-protocol workers only (stream-json).
    const worker = makeWorker({ command: stubPath, output_format: 'stream-json' });
    const opts: RunOptions = { timeout: 30, resource };
    let settled: CommandResult | undefined;
    try {
      settled = await Promise.race([
        executeWorker(worker, 'FO1 probe', opts),
        new Promise<CommandResult | undefined>((r) => setTimeout(() => r(undefined), 3000)),
      ]);
      assert.ok(settled, 'executeWorker settled within 3s (the deadline fired)');
      assert.equal(settled.success, false, 'the breached dispatch fails');
      assert.ok(
        String(settled.error ?? '').startsWith(FIRST_OUTPUT_DEADLINE_ERROR),
        `error starts with "${FIRST_OUTPUT_DEADLINE_ERROR}" — got ${String(settled.error)}`,
      );

      const locks = await activeLocks();
      assert.ok(!locks.some((l) => l.resource === resource), `resource lock released — locks: ${JSON.stringify(locks)}`);
      assert.ok(!locks.some((l) => l.resource.startsWith('worker-slot-')), `worker slot released — locks: ${JSON.stringify(locks)}`);
      assert.deepEqual(await workerPidFiles(), [], 'no worker pid was registered');
      assert.equal(await firstOutputDeadlineRows(), 1, 'one "worker first-output deadline exceeded" row logged');
    } finally {
      // The silent stub will eventually exit on its own (300s timeout); we
      // don't wait for it here since the test already verified the deadline fired.
    }
  });

  it('FO1b: a per-worker first_output_ms overrides the global deadline', async () => {
    // Global default is 120s; the worker asks for 500ms. The worker must die on
    // ITS deadline, proving the override is what fired (not the env default).
    delete process.env.PA_WORKER_FIRST_OUTPUT_MS;
    const stubPath = await writeSilentStub('fo1b');
    const worker = makeWorker({ command: stubPath, output_format: 'stream-json', first_output_ms: 500 });
    const started = Date.now();
    const settled = await executeWorker(worker, 'FO1b probe', { timeout: 30, resource: 'fo-resource-1b' });
    const elapsed = Date.now() - started;
    assert.equal(settled.success, false);
    assert.ok(String(settled.error ?? '').startsWith(FIRST_OUTPUT_DEADLINE_ERROR), `got ${String(settled.error)}`);
    assert.ok(elapsed < 5000, `the 500ms worker deadline fired, not the 120s default (${elapsed}ms)`);
  });

  it('FO2: deadline off (0) — the silent worker is NOT killed by first-output deadline (can-fail neuter)', async () => {
    process.env.PA_WORKER_FIRST_OUTPUT_MS = '0';
    const stubPath = await writeSilentStub('fo2');
    const resource = 'fo-resource-2';

    const worker = makeWorker({ command: stubPath, output_format: 'stream-json' });
    const opts: RunOptions = { timeout: 30, resource };
    // With deadline off, the worker will run for its full 300s sleep. We only
    // assert that the first-output deadline did NOT fire within a short window.
    const runPromise = executeWorker(worker, 'FO2 probe', opts);
    const settled = await Promise.race([
      runPromise.then((r) => ({ kind: 'done' as const, r })),
      new Promise<{ kind: 'timeout' }>((r) => setTimeout(() => r({ kind: 'timeout' }), 2000)),
    ]);
    assert.equal(settled.kind, 'timeout', 'with the deadline off the run does NOT settle quickly (worker still sleeping)');
    assert.equal(await firstOutputDeadlineRows(), 0, 'no "worker first-output deadline exceeded" row was logged');
    // Clean up the long-running process
    runPromise.catch(() => {});
  });

  it('FO3: a worker that produces stdout before the deadline succeeds', async () => {
    process.env.PA_WORKER_FIRST_OUTPUT_MS = '2000';
    const stubPath = await writeDelayedOutputStub('fo3', 500, 'HELLO FROM WORKER');
    const resource = 'fo-resource-3';

    const worker = makeWorker({ command: stubPath });
    const result = await executeWorker(worker, 'FO3 probe', { timeout: 30, resource });
    assert.equal(result.success, true, 'the run succeeds when output arrives before deadline');
    assert.ok(result.output.includes('HELLO FROM WORKER'), 'output delivered');
    assert.equal(await firstOutputDeadlineRows(), 0, 'no deadline row logged');
  });

  it('FO5: a TEXT-mode worker silent past the deadline and then succeeding is NOT killed', async () => {
    // Text-mode workers (e.g. devin plain-text) legitimately emit nothing on
    // stdout until the end. Can-fail: on the pre-fix code (deadline applied to
    // every worker) this fails with the first-output deadline error.
    process.env.PA_WORKER_FIRST_OUTPUT_MS = '500';
    const stubPath = await writeDelayedOutputStub('fo5', 2000, 'TEXT MODE DONE');
    const resource = 'fo-resource-5';
    const worker = makeWorker({ command: stubPath, output_format: 'plain-text' });
    const result = await executeWorker(worker, 'FO5 probe', { timeout: 30, resource });
    assert.equal(result.success, true, `text-mode worker succeeds — error: ${String(result.error)}`);
    assert.ok(result.output.includes('TEXT MODE DONE'), 'output delivered');
    assert.equal(await firstOutputDeadlineRows(), 0, 'no deadline row logged');
  });

  it('FO6: a worker with NO output_format (plain default) is exempt too', async () => {
    process.env.PA_WORKER_FIRST_OUTPUT_MS = '500';
    const stubPath = await writeDelayedOutputStub('fo6', 2000, 'DEFAULT MODE DONE');
    const worker = makeWorker({ command: stubPath });
    const result = await executeWorker(worker, 'FO6 probe', { timeout: 30, resource: 'fo-resource-6' });
    assert.equal(result.success, true, `default-mode worker succeeds — error: ${String(result.error)}`);
    assert.equal(await firstOutputDeadlineRows(), 0, 'no deadline row logged');
  });

  it('FO7: a registered agy-stream worker without output_format still gets the deadline', async () => {
    process.env.PA_WORKER_FIRST_OUTPUT_MS = '500';
    const stubPath = await writeSilentStub('fo7');
    const worker = makeWorker({ name: 'agy', command: stubPath });
    const settled = await Promise.race([
      executeWorker(worker, 'FO7 probe', { timeout: 30, resource: 'fo-resource-7' }),
      new Promise<CommandResult | undefined>((r) => setTimeout(() => r(undefined), 3000)),
    ]);
    assert.ok(settled, 'settled within 3s');
    assert.ok(String(settled.error ?? '').startsWith(FIRST_OUTPUT_DEADLINE_ERROR), `deadline error — got ${String(settled.error)}`);
  });

  it('FO4: resolveFirstOutputDeadlineMs reads the env at call time', async () => {
    delete process.env.PA_WORKER_FIRST_OUTPUT_MS;
    assert.equal(resolveFirstOutputDeadlineMs(), 120000, 'unset -> the 120s default');
    process.env.PA_WORKER_FIRST_OUTPUT_MS = '0';
    assert.equal(resolveFirstOutputDeadlineMs(), 0, '0 -> deadline off');
    process.env.PA_WORKER_FIRST_OUTPUT_MS = 'abc';
    assert.equal(resolveFirstOutputDeadlineMs(), 120000, 'invalid -> the default');
    process.env.PA_WORKER_FIRST_OUTPUT_MS = '30000';
    assert.equal(resolveFirstOutputDeadlineMs(), 30000, 'a valid value is used');
  });
});