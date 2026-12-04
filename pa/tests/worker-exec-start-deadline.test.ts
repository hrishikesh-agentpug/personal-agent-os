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
  resolveWorkerStartDeadlineMs,
  WORKER_CANCELLED_BEFORE_SPAWN_ERROR,
  WORKER_START_DEADLINE_ERROR,
} from '../src/lib/worker-start.js';
import { flushLog } from '../src/lib/log.js';
import type { WorkerConfig, RunOptions, CommandResult } from '../src/types.js';
import type { DispatchWindow, CloseResult } from '../src/lib/worker-edit-audit.js';

// dispatch-durability 2026-10-22 WP-3: the start deadline caps the pre-spawn
// path. A dispatch that holds a worker slot but never reaches spawn() must
// ABANDON the pending pre-spawn work (never spawn late), release the lock and
// the slot, and return a failed CommandResult so the lane ladder fails over.
// The can-fail neuter is SD2: with PA_WORKER_START_DEADLINE_MS=0 the deadline
// is off, so SD1's assertions (deadline fires, no spawn, locks released)
// cannot hold — the check discriminates.
//
// The temp dir is redirected per test (TMPDIR/TMP/TEMP) so the arg-mode temp
// prompt file (`pa-prompt-*.txt`, written to os.tmpdir()) can be asserted on:
// wp-dd3-verify F-1 found the file leaking on WP-3's new early exits.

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
  tempRoot = await mkdtemp(join(tmpdir(), 'pa-test-sd-'));
  // All three: Windows reads TMP/TEMP, POSIX reads TMPDIR first. The guard
  // below fails loudly if the platform honours none of them — a silently
  // ineffective redirect would make the prompt-file assertions vacuous.
  process.env.TMP = tempRoot;
  process.env.TEMP = tempRoot;
  process.env.TMPDIR = tempRoot;
  tempDir = await createTempPaHome();
  scriptDir = join(tempRoot, 'scripts');
  await mkdir(scriptDir, { recursive: true });
  // The redirect guard lives here, not in one test: every prompt-file
  // assertion depends on it, and a platform that honours none of TMPDIR/TMP/
  // TEMP would otherwise make them measure an empty directory (F-5).
  assert.equal(resolve(tmpdir()), resolve(tempRoot), 'the temp dir redirect took effect');
  delete process.env.PA_WORKER_START_DEADLINE_MS;
  _setDispatchWindowDepsForTest(null);
});

afterEach(async () => {
  delete process.env.PA_WORKER_START_DEADLINE_MS;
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
    name: 'startdeadline',
    command: 'startdeadline',
    args: [],
    check: 'echo ok',
    rate_limit_patterns: [],
    priority: 1,
    input_mode: 'arg',
    check_timeout: 5,
    ...overrides,
  };
}

/** A stub worker that appends exactly one line to the marker file per spawn. */
async function writeStub(baseName: string, marker: string): Promise<string> {
  const path = join(scriptDir, `${baseName}.cmd`);
  if (process.platform === 'win32') {
    await writeFile(path, `@echo off\r\necho SPAWNED>>"${marker}"\r\n`, 'utf8');
  } else {
    await writeFile(path, `#!/bin/sh\necho SPAWNED >> "${marker}"\n`, 'utf8');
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

async function markerLines(marker: string): Promise<string[]> {
  if (!existsSync(marker)) return [];
  const raw = await readFile(marker, 'utf8');
  return raw.split('\n').filter(Boolean);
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

/** The arg-mode temp prompt files that landed in the redirected temp dir. */
async function promptFiles(): Promise<string[]> {
  // A read failure is a failure, not "no files": swallowing it would turn the
  // prompt-file assertion into a vacuous pass (wp-dd3-verify F-6).
  return (await readdir(tempRoot)).filter((f) => f.startsWith('pa-prompt-'));
}

async function deadlineExceededRows(): Promise<number> {
  await flushLog();
  const file = join(process.env.PA_HOME as string, 'app.log.jsonl');
  try {
    const raw = await readFile(file, 'utf8');
    return raw
      .split('\n')
      .filter(Boolean)
      .map((l) => JSON.parse(l) as Record<string, unknown>)
      .filter((r) => r.message === 'worker start deadline exceeded').length;
  } catch {
    return 0;
  }
}

const TIMEOUT = Symbol('timeout');

function sleep(ms: number): Promise<void> {
  return new Promise((r) => setTimeout(r, ms));
}

describe('worker-exec: start deadline + pre-spawn cancel (WP-3)', () => {
  it('SD1: a stalled pre-spawn step trips the deadline — no spawn, locks released', async () => {
    process.env.PA_WORKER_START_DEADLINE_MS = '500';
    const marker = join(tempDir, 'marker.txt');
    const stubPath = await writeStub('sd1', marker);
    const resource = 'sd-resource-1';

    // Closes are counted PER WINDOW ID: the seam is module-level, so a close
    // belonging to another dispatch must never be able to satisfy (or break)
    // this dispatch's assertion.
    const closedIds: string[] = [];
    let resolveHang!: (w: DispatchWindow) => void;
    const hang = new Promise<DispatchWindow>((r) => { resolveHang = r; });
    _setDispatchWindowDepsForTest({
      openWindow: () => hang,
      closeWindow: async (w): Promise<CloseResult> => {
        if (w) closedIds.push(w.id);
        return { findings: [], notified: false, concurrentWindows: 0 };
      },
    });

    let settled: CommandResult | typeof TIMEOUT = TIMEOUT;
    try {
      const worker = makeWorker({ command: stubPath });
      const opts: RunOptions = { timeout: 30, resource };
      settled = await Promise.race([
        executeWorker(worker, 'SD1 probe', opts),
        new Promise<typeof TIMEOUT>((r) => setTimeout(() => r(TIMEOUT), 3000)),
      ]);
      assert.notEqual(settled, TIMEOUT, 'executeWorker settled within 3s (the deadline fired)');
      const result = settled as CommandResult;
      assert.equal(result.success, false, 'the breached dispatch fails');
      assert.ok(
        String(result.error ?? '').startsWith(WORKER_START_DEADLINE_ERROR),
        `error starts with "${WORKER_START_DEADLINE_ERROR}" — got ${String(result.error)}`,
      );

      const locks = await activeLocks();
      assert.ok(!locks.some((l) => l.resource === resource), `resource lock released — locks: ${JSON.stringify(locks)}`);
      assert.ok(!locks.some((l) => l.resource.startsWith('worker-slot-')), `worker slot released — locks: ${JSON.stringify(locks)}`);
      assert.deepEqual(await workerPidFiles(), [], 'no worker pid was registered');
      assert.deepEqual(await markerLines(marker), [], 'the stub was never spawned');
      // Control, not load-bearing: the deadline fires at the 'window' step, so
      // no prompt file was ever written here. SD4 is the case that pins F-1.
      assert.deepEqual(await promptFiles(), [], 'no temp prompt file was left behind');
    } finally {
      // Release the hung openWindow in every path (also on the can-fail build,
      // where executeWorker is still awaiting it) so no promise is left pending.
      resolveHang(fakeWindow('w-sd100000001', 'd1', resource, 'startdeadline'));
    }

    await sleep(1000);
    assert.deepEqual(await markerLines(marker), [], 'no LATE spawn after the abandoned window resolves');
    assert.equal(closedIds.filter((id) => id === 'w-sd100000001').length, 1, 'the abandoned window is closed exactly once');
    assert.deepEqual(closedIds, ['w-sd100000001'], 'no other window was closed');
  });

  it('SD2: deadline off (0) — the stalled step is NOT abandoned (can-fail neuter)', async () => {
    process.env.PA_WORKER_START_DEADLINE_MS = '0';
    const marker = join(tempDir, 'marker.txt');
    const stubPath = await writeStub('sd2', marker);
    const resource = 'sd-resource-2';

    const closedIds: string[] = [];
    let resolveHang!: (w: DispatchWindow) => void;
    const hang = new Promise<DispatchWindow>((r) => { resolveHang = r; });
    _setDispatchWindowDepsForTest({
      openWindow: () => hang,
      closeWindow: async (w): Promise<CloseResult> => {
        if (w) closedIds.push(w.id);
        return { findings: [], notified: false, concurrentWindows: 0 };
      },
    });

    const worker = makeWorker({ command: stubPath });
    const opts: RunOptions = { timeout: 30, resource };
    const runPromise = executeWorker(worker, 'SD2 probe', opts);
    let runError: unknown = null;
    runPromise.catch((e) => { runError = e; });
    const settled = await Promise.race([
      runPromise.then((r) => ({ kind: 'done' as const, r })),
      new Promise<{ kind: 'timeout' }>((r) => setTimeout(() => r({ kind: 'timeout' }), 2000)),
    ]);
    assert.equal(settled.kind, 'timeout', 'with the deadline off the run does NOT settle while the window hangs');

    resolveHang(fakeWindow('w-sd200000001', 'd2', resource, 'startdeadline'));
    const result = await runPromise;
    assert.equal(runError, null, 'the run did not reject');
    assert.equal(result.success, true, 'the run completes once the window resolves');
    assert.equal((await markerLines(marker)).length, 1, 'exactly one spawn happened');
    assert.equal(closedIds.filter((id) => id === 'w-sd200000001').length, 1, 'the window is closed once (by the normal finally path)');
  });

  it('SD3: a normal run under the default deadline succeeds and logs no deadline row', async () => {
    delete process.env.PA_WORKER_START_DEADLINE_MS;
    const marker = join(tempDir, 'marker.txt');
    const stubPath = await writeStub('sd3', marker);
    const resource = 'sd-resource-3';
    _setDispatchWindowDepsForTest({
      openWindow: async (opts) => fakeWindow('w-sd300000001', opts.dispatchId!, opts.resource, opts.provider!),
      closeWindow: async (): Promise<CloseResult> => ({ findings: [], notified: false, concurrentWindows: 0 }),
    });

    const worker = makeWorker({ command: stubPath });
    const result = await executeWorker(worker, 'SD3 probe', { timeout: 30, resource });
    assert.equal(result.success, true, 'the normal run succeeds');
    assert.equal((await markerLines(marker)).length, 1, 'exactly one spawn happened');
    assert.deepEqual(await promptFiles(), [], 'the normal path still removes its temp prompt file');
    assert.equal(await deadlineExceededRows(), 0, 'no "worker start deadline exceeded" row was logged');
  });

  it('SD4: a dispatch cancelled before the spawn never starts a worker', async () => {
    const marker = join(tempDir, 'marker.txt');
    const stubPath = await writeStub('sd4', marker);
    const resource = 'sd-resource-4';
    _setDispatchWindowDepsForTest({
      openWindow: async (opts) => fakeWindow('w-sd400000001', opts.dispatchId!, opts.resource, opts.provider!),
      closeWindow: async (): Promise<CloseResult> => ({ findings: [], notified: false, concurrentWindows: 0 }),
    });

    const worker = makeWorker({ command: stubPath });
    const result = await executeWorker(worker, 'SD4 probe', {
      timeout: 30,
      resource,
      isCancelled: () => true,
    });
    assert.equal(result.success, false, 'the cancelled dispatch fails');
    assert.equal(result.error, WORKER_CANCELLED_BEFORE_SPAWN_ERROR, 'the cancelled-before-spawn error is returned');
    assert.equal(result.error, 'cancelled before the worker started', 'the pinned wire string');
    assert.deepEqual(await markerLines(marker), [], 'the stub was never spawned');
    assert.deepEqual(await promptFiles(), [], 'the cancelled dispatch left no temp prompt file behind (wp-dd3-verify F-1)');
    const locks = await activeLocks();
    assert.ok(!locks.some((l) => l.resource === resource), `resource lock released — locks: ${JSON.stringify(locks)}`);
    assert.ok(!locks.some((l) => l.resource.startsWith('worker-slot-')), `worker slot released — locks: ${JSON.stringify(locks)}`);
    assert.deepEqual(await workerPidFiles(), [], 'no worker pid was registered');
  });

  it('SD5: resolveWorkerStartDeadlineMs reads the env at call time', async () => {
    delete process.env.PA_WORKER_START_DEADLINE_MS;
    assert.equal(resolveWorkerStartDeadlineMs(), 90000, 'unset -> the 90s default');
    process.env.PA_WORKER_START_DEADLINE_MS = '0';
    assert.equal(resolveWorkerStartDeadlineMs(), 0, '0 -> deadline off');
    process.env.PA_WORKER_START_DEADLINE_MS = 'abc';
    assert.equal(resolveWorkerStartDeadlineMs(), 90000, 'invalid -> the default');
    process.env.PA_WORKER_START_DEADLINE_MS = '1500';
    assert.equal(resolveWorkerStartDeadlineMs(), 1500, 'a valid value is used');
  });
});
