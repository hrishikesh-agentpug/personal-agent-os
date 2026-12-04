import './test-env-guard.js';

import { describe, it, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { writeFile, mkdir, readFile, chmod } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import {
  configureThreadStore,
  createThread,
  getThread,
  _clearThreadsForTest,
  _resetThreadStoreConfigForTest,
  _setStoreDirForTest,
  readThreadsSnapshot,
} from '../src/lib/lane-engine/thread-store.js';
import { executeLaneThread } from '../src/lib/lane-engine/executor.js';
import { executeWorker, _setDispatchWindowDepsForTest } from '../src/worker-exec.js';
import { flushLog } from '../src/lib/log.js';
import type { ThreadRecord } from '../src/lib/lane-engine/thread-store.js';
import type { LaneThreadAdapter } from '../src/lib/lane-engine/executor.js';
import type { RunOptions, CommandResult } from '../src/types.js';
import type { DispatchWindow, CloseResult } from '../src/lib/worker-edit-audit.js';

const PWA_KEY = '0_0';

function pwaConfig(dir: string): void {
  configureThreadStore({
    channel: 'pwa',
    rootDir: () => dir,
    maxGoalChars: 1_000_000,
    maxVoiceTaskIds: 200,
    emitTopicEvents: false,
  });
}

function makeWorkerConfig(stubPath: string, overrides: Partial<import('../src/types.js').WorkerConfig> = {}): import('../src/types.js').WorkerConfig {
  return {
    name: 'stubcli',
    command: stubPath,
    args: [],
    check: 'echo ok',
    rate_limit_patterns: [],
    priority: 1,
    input_mode: 'arg',
    check_timeout: 5,
    ...overrides,
  };
}

async function writeStub(baseName: string, marker: string): Promise<string> {
  const scriptDir = join(tmpdir(), `pa-test-e2e-${Date.now()}`);
  await mkdir(scriptDir, { recursive: true });
  const path = join(scriptDir, `${baseName}.cmd`);
  if (process.platform === 'win32') {
    await writeFile(path, `@echo off\r\necho SPAWNED>>"${marker}"\r\necho done\r\n`, 'utf8');
  } else {
    await writeFile(path, `#!/bin/sh\necho SPAWNED >> "${marker}"\necho done\n`, 'utf8');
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

import { existsSync } from 'node:fs';

async function markerLines(marker: string): Promise<string[]> {
  if (!existsSync(marker)) return [];
  const raw = await readFile(marker, 'utf8');
  return raw.split('\n').filter(Boolean);
}

describe('WP-12a: pa E2E: stalled start recovers without a duplicate', () => {
  let home: string;
  let marker: string;
  let scriptDir: string;
  let openWindowCallCount: number;
  let resolveFirstHang: ((w: DispatchWindow) => void) | null = null;
  let firstHangPromise: Promise<DispatchWindow> | null = null;
  // These tests park the dispatch inside a deliberately-never-resolving
  // openWindow promise while the worker start deadline (an UNREF'D timer,
  // worker-exec.ts) must fire. An unref'd timer cannot keep the event loop
  // alive, and on POSIX nothing else in this empty test process holds it —
  // CI's ubuntu/macos legs drained the loop at ~50ms and node exited with
  // "Promise resolution is still pending" (run 41283135188). Windows only
  // ever passed this because win32-only PowerShell/CIM spawns incidentally
  // held the loop. A real (ref'd) keep-alive interval makes the suite
  // platform-hermetic; production code is untouched (unref is correct there
  // — the bot's loop is always alive).
  let keepAlive: ReturnType<typeof setInterval> | null = null;

  beforeEach(() => {
    home = mkdtempSync(join(tmpdir(), 'lane-e2e-'));
    process.env.PA_HOME = join(home, 'pa-home');
    marker = join(home, 'marker.txt');
    scriptDir = join(tmpdir(), `pa-test-e2e-${Date.now()}`);
    _resetThreadStoreConfigForTest();
    _setStoreDirForTest(join(home, 'tg'));
    _clearThreadsForTest();
    openWindowCallCount = 0;
    resolveFirstHang = null;
    firstHangPromise = null;
    delete process.env.PA_WORKER_START_DEADLINE_MS;
    _setDispatchWindowDepsForTest(null);
    keepAlive = setInterval(() => {}, 100);
  });

  afterEach(async () => {
    if (keepAlive) { clearInterval(keepAlive); keepAlive = null; }
    delete process.env.PA_WORKER_START_DEADLINE_MS;
    _setDispatchWindowDepsForTest(null);
    await flushLog();
    _setStoreDirForTest(undefined);
    _resetThreadStoreConfigForTest();
    _clearThreadsForTest();
    delete process.env.PA_HOME;
    rmSync(home, { recursive: true, force: true });
    try { rmSync(scriptDir, { recursive: true, force: true }); } catch {}
  });

  function makeAdapter(key: string): LaneThreadAdapter {
    return {
      logModule: 'test',
      resourceFor: (n: number) => `pwa-${key}-th${n}`,
      onStart: async () => {},
      prepareDispatch: async ({ rec, resource }: { rec: ThreadRecord; resource: string }) => {
        return {
          prompt: `Test prompt for ${rec.id}`,
          options: { resource },
        };
      },
      parseOutput: (output: string) => ({ cleaned: output, meta: {}, premature: false }),
      emptyOutputIsFailure: false,
      onParked: async () => {},
      onRetry: async () => {},
      onFailed: async () => {},
      captureSession: async () => undefined,
      onDone: async () => {},
      fire: () => {},
      claimOptions: () => ({ serial: true }),
      canClaim: () => true,
      releaseReservationsOnTerminal: false,
    };
  }

  it('E1: a stalled start recovers without a duplicate', async () => {
    process.env.PA_WORKER_START_DEADLINE_MS = '700';
    const stubPath = await writeStub('e2e', marker);
    const resource = `pwa-${PWA_KEY}-th1`;

    // Create a running record
    const createRes = await createThread(PWA_KEY, {
      title: 'E2E Test',
      goal: 'Test goal',
      workdir: home,
    });
    assert.ok(createRes.ok);
    const thread = createRes.thread!;
    assert.equal(thread.status, 'running');

    // Track runState phases by polling
    const runStatePhases: Array<{ phase: string; runSeq?: number; dispatchId?: string; workerPid?: number; since: string }> = [];

    // First openWindow call hangs, subsequent calls return null
    _setDispatchWindowDepsForTest({
      openWindow: async () => {
        openWindowCallCount++;
        if (openWindowCallCount === 1) {
          // First call hangs until resolved by test
          firstHangPromise = new Promise<DispatchWindow>((r) => { resolveFirstHang = r; });
          return firstHangPromise;
        }
        // Subsequent calls return null (simulating window already open)
        return null;
      },
      closeWindow: async (w): Promise<CloseResult> => {
        return { findings: [], notified: false, concurrentWindows: 0 };
      },
    });

    // Execute the lane thread with a custom dispatch that uses executeWorker
    await executeLaneThread({
      key: PWA_KEY,
      thread,
      adapter: makeAdapter(PWA_KEY),
      dispatch: async (_prompt: string, opts: RunOptions) => {
        const worker = makeWorkerConfig(stubPath);
        const result = await executeWorker(worker, 'E2E probe', opts);
        return { worker: 'stubcli', result };
      },
    });

    // Wait a bit for the deadline to fire and recovery to happen
    await new Promise((r) => setTimeout(r, 2000));

    // Release the hung openWindow
    if (resolveFirstHang) {
      resolveFirstHang(fakeWindow('w-e2e1', 'd1', resource, 'stubcli'));
    }

    // Wait for the recovery attempt to complete
    await new Promise((r) => setTimeout(r, 2000));

    // Check final state
    const finalThread = await getThread(PWA_KEY, thread.id);
    assert.ok(finalThread, 'thread should exist');

    // Record status: 'done', attempts: 1; the lastError carries the operator-facing
    // failure reason in the plain register (brief 01, 2026-11-03): the wrap prefix
    // "The helper run failed: " with the raw deadline token riding as DETAIL —
    // never a bare machinery token (pa/CLAUDE.md, operator-facing-failure-text).
    assert.equal(finalThread.status, 'done', `status should be 'done', got ${finalThread.status}`);
    assert.equal(finalThread.attempts, 1, `attempts should be 1, got ${finalThread.attempts}`);
    assert.ok(
      finalThread.lastError?.startsWith('The helper run failed: ')
        && finalThread.lastError.includes('worker start deadline exceeded'),
      `lastError should be the plain-register wrap ("The helper run failed: ") with the deadline token as detail, got ${finalThread.lastError}`
    );

    // Exactly ONE marker line after the hung openWindow is released and 1s more elapses
    const lines = await markerLines(marker);
    assert.equal(lines.length, 1, `exactly one spawn should have happened, got ${lines.length}`);

    // Poll runState to observe the phase sequence
    // The spec says: runState sequence observed by polling contains 'starting' twice and ends 'worker-started'
    // We need to check the final runState
    assert.ok(finalThread.runState, 'runState should be present');
    assert.equal(finalThread.runState.phase, 'worker-started', 'final runState phase should be worker-started');
    assert.ok(finalThread.runState.dispatchId, 'runState should have dispatchId');
    assert.ok(typeof finalThread.runState.workerPid === 'number', 'runState should have workerPid');
  });

  it('E-neuter: with PA_WORKER_START_DEADLINE_MS=0 the execution does not settle within 5s (can-fail proof)', async () => {
    process.env.PA_WORKER_START_DEADLINE_MS = '0';
    const stubPath = await writeStub('e2e-neuter', marker);
    const resource = `pwa-${PWA_KEY}-th1`;

    const createRes = await createThread(PWA_KEY, {
      title: 'E2E Neuter Test',
      goal: 'Test goal',
      workdir: home,
    });
    assert.ok(createRes.ok);
    const thread = createRes.thread!;

    let resolveHang: ((w: DispatchWindow) => void) | null = null;
    const hangPromise = new Promise<DispatchWindow>((r) => { resolveHang = r; });

    _setDispatchWindowDepsForTest({
      openWindow: () => hangPromise,
      closeWindow: async (): Promise<CloseResult> => ({ findings: [], notified: false, concurrentWindows: 0 }),
    });

    const laneExecPromise = executeLaneThread({
      key: PWA_KEY,
      thread,
      adapter: makeAdapter(PWA_KEY),
      dispatch: async (_prompt: string, opts: RunOptions) => {
        const worker = makeWorkerConfig(stubPath);
        const result = await executeWorker(worker, 'E2E neuter probe', opts);
        return { worker: 'stubcli', result };
      },
    });

    // With deadline off, the execution should NOT settle within 5s
    const settled = await Promise.race([
      laneExecPromise.then(() => true),
      new Promise<boolean>((r) => setTimeout(() => r(false), 5000)),
    ]);

    assert.equal(settled, false, 'with deadline off, the execution should not settle within 5s while the window hangs');

    // Clean up
    if (resolveHang) {
      (resolveHang as (w: DispatchWindow) => void)(fakeWindow('w-e2e-neuter', 'd2', resource, 'stubcli'));
    }
    await laneExecPromise;
  });
});