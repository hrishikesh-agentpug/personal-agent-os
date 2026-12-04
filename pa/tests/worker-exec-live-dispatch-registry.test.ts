import './test-env-guard.js';

import { describe, it, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { writeFile, mkdir, chmod, rm } from 'fs/promises';
import { join } from 'path';
import { tmpdir } from 'os';
import { createTempPaHome, createTempSecrets, cleanup } from './helpers.js';
import { executeWorker } from '../src/workers.js';
import { flushLog } from '../src/lib/log.js';
import type { WorkerConfig } from '../src/types.js';
import {
  registerLiveDispatch,
  touchLiveDispatch,
  unregisterLiveDispatch,
  liveStalledDispatchCount,
  liveDispatchCountForTest,
  _clearLiveDispatchesForTest,
} from '../src/worker-exec.js';

describe('live-dispatch stall registry (2026-11-08)', () => {
  beforeEach(() => { delete process.env.PA_SLOTS_STALL_MS; _clearLiveDispatchesForTest(); });

  it('a registered then settled dispatch is removed (no leak)', () => {
    const id = registerLiveDispatch(1000);
    assert.equal(liveDispatchCountForTest(), 1);
    unregisterLiveDispatch(id);
    assert.equal(liveDispatchCountForTest(), 0);
    unregisterLiveDispatch(id); // idempotent
    assert.equal(liveDispatchCountForTest(), 0);
  });

  it('old lastUsableOutputAt counts as stalled; a touched one does not', () => {
    const a = registerLiveDispatch(0);
    const b = registerLiveDispatch(0);
    const fresh = registerLiveDispatch(700_000);
    assert.equal(liveStalledDispatchCount(700_000), 2); // default 600000 ms
    touchLiveDispatch(a, 690_000);
    assert.equal(liveStalledDispatchCount(700_000), 1);
    unregisterLiveDispatch(b);
    assert.equal(liveStalledDispatchCount(700_000), 0);
    unregisterLiveDispatch(a); unregisterLiveDispatch(fresh);
  });

  it('PA_SLOTS_STALL_MS overrides the threshold', () => {
    process.env.PA_SLOTS_STALL_MS = '1000';
    registerLiveDispatch(0);
    assert.equal(liveStalledDispatchCount(5000), 1);
    assert.equal(liveStalledDispatchCount(500), 0);
  });

  it('touching an unknown id is a no-op', () => {
    touchLiveDispatch(999999, 5);
    assert.equal(liveDispatchCountForTest(), 0);
  });
});

// Wiring through the REAL executeWorker (2026-11-08 verifier): the registry unit
// tests above cannot see whether the spawn path registers, touches and removes.
describe('live-dispatch registry wiring through executeWorker', () => {
  let tempDir: string;
  let scriptDir: string;
  beforeEach(async () => {
    delete process.env.PA_SLOTS_STALL_MS;
    _clearLiveDispatchesForTest();
    tempDir = await createTempPaHome();
    await createTempSecrets(tempDir, '');
    scriptDir = join(tmpdir(), `pa-test-live-dispatch-${Date.now()}-${Math.random().toString(16).slice(2, 8)}`);
    await mkdir(scriptDir, { recursive: true });
  });
  afterEach(async () => {
    delete process.env.PA_SLOTS_STALL_MS;
    await flushLog();
    await cleanup(tempDir);
    try { await rm(scriptDir, { recursive: true, force: true }); } catch {}
  });

  const makeWorker = (command: string): WorkerConfig => ({
    name: 'stallcli', command, args: [], check: 'echo ok', rate_limit_patterns: [],
    priority: 1, input_mode: 'arg', check_timeout: 5,
  });
  async function writeStub(base: string, body: string): Promise<string> {
    const path = join(scriptDir, `${base}.cmd`);
    if (process.platform === 'win32') await writeFile(path, ['@echo off', body, ''].join('\r\n'), 'utf8');
    else { await writeFile(path, ['#!/bin/sh', body, ''].join('\n'), 'utf8'); await chmod(path, 0o755); }
    return path;
  }
  const wait = (ms: number) => new Promise((r) => setTimeout(r, ms));
  /** Poll the registry while `run` is pending; returns the max stalled count and max live count seen. */
  async function watch(run: Promise<unknown>): Promise<{ maxStalled: number; maxLive: number }> {
    let done = false;
    void run.then(() => { done = true; }, () => { done = true; });
    let maxStalled = 0; let maxLive = 0;
    while (!done) {
      maxStalled = Math.max(maxStalled, liveStalledDispatchCount());
      maxLive = Math.max(maxLive, liveDispatchCountForTest());
      await wait(150);
    }
    return { maxStalled, maxLive };
  }
  const SLEEP = (n: number) => `(sleep ${n} || ping -n ${n + 1} 127.0.0.1 > NUL)`;

  it('LD1: a silent text-mode run is registered at spawn, reads as stalled past the threshold, and is gone after settle', async () => {
    process.env.PA_SLOTS_STALL_MS = '1000';
    const stub = await writeStub('stallcli', `${SLEEP(4)} && echo done`);
    const run = executeWorker(makeWorker(stub), 'LD1 silent', { timeout: 60, idleTimeout: 59 });
    const seen = await watch(run);
    const result = await run;
    assert.equal(result.success, true, String(result.error));
    assert.equal(seen.maxLive, 1, 'registered while running');
    assert.ok(seen.maxStalled >= 1, 'a quiet child with no descendants-signal past the threshold counts as stalled');
    assert.equal(liveDispatchCountForTest(), 0, 'removed on settle');
  });

  it('LD2: a run that streams stdout chunks is never counted as stalled', async () => {
    // 3000ms tripped on loaded-machine inter-chunk gaps three nights straight
    // (one gap exceeded 3s when the whole stub spawn took 8.7s); 8000 gives
    // >2.5x headroom over the worst observed gap. LD1 remains the
    // detector-fires witness (threshold 1000, silent stub).
    process.env.PA_SLOTS_STALL_MS = '8000';
    const lines = [1, 2, 3, 4, 5, 6, 7, 8, 9, 10].map((i) => `echo chunk${i} && ${SLEEP(1)}`).join(' && ');
    const stub = await writeStub('stallcli', lines);
    const run = executeWorker(makeWorker(stub), 'LD2 chatty', { timeout: 60, idleTimeout: 59 });
    const seen = await watch(run);
    await run;
    assert.equal(seen.maxStalled, 0, 'each chunk touches the registry');
    assert.equal(liveDispatchCountForTest(), 0);
  });

  it('LD3: a silent run whose tool subprocess is alive (heartbeat sees descendants) is not stalled', async () => {
    // The real process-snapshot query behind each heartbeat tick takes seconds on
    // a loaded Windows box, so the threshold sits well above a tick's latency.
    process.env.PA_SLOTS_STALL_MS = '6000';
    // The idle ladder's liveness test needs a tool one level below the worker
    // (hasChildProcesses depth 2), so the stub runs its tool through a nested shell.
    const nested = process.platform === 'win32' ? 'cmd /c "ping -n 15 127.0.0.1 > NUL"' : "sh -c 'sleep 14; true'";
    const stub = await writeStub('stallcli', `${nested} && echo done`);
    const run = executeWorker(makeWorker(stub), 'LD3 quiet tool', {
      timeout: 60, idleTimeout: 59,
      _bgTaskHooks: { heartbeatIntervalMs: 100 },
    });
    const seen = await watch(run);
    await run;
    assert.equal(seen.maxStalled, 0, 'descendant liveness counts as activity for non-agy workers');
    assert.equal(liveDispatchCountForTest(), 0);
  });

  it('LD4: a runner-side kill (ceiling handle) removes the entry', async () => {
    const stub = await writeStub('stallcli', `echo LD4 && ${SLEEP(30)}`);
    let kill: ((reason: string) => void) | undefined;
    const run = executeWorker(makeWorker(stub), 'LD4 kill', {
      timeout: 60, idleTimeout: 59, onCeilingArm: (k) => { kill = k; },
    });
    for (let i = 0; i < 100 && liveDispatchCountForTest() === 0; i++) await wait(100);
    assert.equal(liveDispatchCountForTest(), 1);
    assert.ok(kill, 'kill handle armed');
    kill!('LD4 test kill');
    const result = await run;
    assert.equal(result.success, false);
    assert.equal(liveDispatchCountForTest(), 0, 'killed run deregistered');
  });

  it('LD6: a spawn() that throws inside the executor still deregisters (finally path)', async () => {
    // A NUL byte in the command makes child_process.spawn throw synchronously
    // INSIDE the Promise executor, after registration and before any done().
    const worker = makeWorker('bad' + String.fromCharCode(0) + 'cmd');
    await assert.rejects(() => executeWorker(worker, 'LD6 spawn throws', { timeout: 30 }));
    assert.equal(liveDispatchCountForTest(), 0, 'no leaked entry (a leak reads as a permanent stall)');
  });

  it('LD5: a pre-spawn cancel never registers', async () => {
    const stub = await writeStub('stallcli', 'echo never');
    const result = await executeWorker(makeWorker(stub), 'LD5 cancelled', { timeout: 60, isCancelled: () => true });
    assert.equal(result.success, false);
    assert.equal(liveDispatchCountForTest(), 0);
  });
});
