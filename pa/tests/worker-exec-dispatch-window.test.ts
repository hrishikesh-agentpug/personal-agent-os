import './test-env-guard.js';
import { describe, it, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { writeFile, mkdir } from 'fs/promises';
import { join } from 'path';
import { tmpdir } from 'os';
import { createTempPaHome, cleanup } from './helpers.js';
import { executeWorker, _setDispatchWindowDepsForTest } from '../src/worker-exec.js';
import type { WorkerConfig, RunOptions } from '../src/types.js';
import type { DispatchWindow, CloseResult, TickWindowResult } from '../src/lib/worker-edit-audit.js';

// Phase-1 awareness publication (§4.6): worker-exec opens one dispatch
// window per non-evaluator dispatch, ticks it periodically while the worker
// runs, and closes it after exit. These tests spy on openWindow/tickWindow/
// closeWindow via _setDispatchWindowDepsForTest so no real `git status`
// runs against this repo — the pure wiring is what's under test, not
// worker-edit-audit.ts's own snapshot/diff logic (covered by its own suite).

let tempDir: string;
let scriptDir: string;

beforeEach(async () => {
  tempDir = await createTempPaHome();
  scriptDir = join(tmpdir(), `pa-test-scripts-${Date.now()}-${Math.random().toString(16).slice(2)}`);
  await mkdir(scriptDir, { recursive: true });
});

afterEach(async () => {
  _setDispatchWindowDepsForTest(null);
  await cleanup(tempDir);
  const { rm } = await import('fs/promises');
  try { await rm(scriptDir, { recursive: true, force: true }); } catch {}
});

function makeWorker(overrides: Partial<WorkerConfig> = {}): WorkerConfig {
  return {
    name: 'test-worker',
    command: 'node',
    args: [],
    check: 'echo ok',
    rate_limit_patterns: [],
    priority: 1,
    input_mode: 'arg',
    check_timeout: 5,
    ...overrides,
  };
}

async function writeSleepScript(ms: number, exitCode = 0): Promise<string> {
  const path = join(scriptDir, `sleep-${ms}-${exitCode}.js`);
  await writeFile(path, `setTimeout(() => { process.exit(${exitCode}); }, ${ms});`, 'utf8');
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

describe('worker-exec dispatch window wiring (§4.6)', () => {
  it('opens one window with the dispatch id the worker received, the worker name and the parsed topic', async () => {
    const opens: Array<{ resource: string; dispatchId?: string; provider?: string; topic?: { chatId: number; threadId: number } }> = [];
    _setDispatchWindowDepsForTest({
      openWindow: async (opts) => { opens.push(opts); return fakeWindow('w-spy00000001', opts.dispatchId!, opts.resource, opts.provider!); },
      tickWindow: async (): Promise<TickWindowResult> => ({ published: 0 }),
      closeWindow: async (): Promise<CloseResult> => ({ findings: [], notified: false, concurrentWindows: 0 }),
    });

    const script = await writeSleepScript(50);
    const worker = makeWorker({ command: 'node', args: [script] });
    const opts: RunOptions = { timeout: 10, resource: 'topic-123_456' };
    const result = await executeWorker(worker, 'unused', opts);

    assert.equal(result.success, true);
    assert.equal(opens.length, 1);
    assert.equal(opens[0].resource, 'topic-123_456');
    assert.equal(opens[0].provider, 'test-worker');
    assert.ok(opens[0].dispatchId, 'a dispatch id must be passed to openWindow');
    assert.deepEqual(opens[0].topic, { chatId: 123, threadId: 456 });
  });

  it('ticks at least once while the worker runs', async () => {
    let win: DispatchWindow | null = null;
    let tickCalls = 0;
    _setDispatchWindowDepsForTest({
      openWindow: async (opts) => { win = fakeWindow('w-spy00000002', opts.dispatchId!, opts.resource, opts.provider!); return win; },
      tickWindow: async (): Promise<TickWindowResult> => { tickCalls++; return { published: 0 }; },
      closeWindow: async (): Promise<CloseResult> => ({ findings: [], notified: false, concurrentWindows: 0 }),
      tickIntervalMs: 30,
    });

    // 1500ms, not 250ms: the window tick fires only from inside a heartbeat
    // body AFTER the real blackboard updateHeartbeat await resolves, and on a
    // fully-loaded 4-core CI runner (whole suite in parallel, Defender scanning
    // every temp write) that first body can land many hundreds of ms late —
    // 250ms of worker life produced 0 ticks there (CI failure 2026-10-05).
    // The property under test is unchanged: a tick must fire while the worker
    // runs; only the margin grows.
    const script = await writeSleepScript(1500);
    const worker = makeWorker({ command: 'node', args: [script] });
    const opts: RunOptions = {
      timeout: 10,
      resource: 'topic-tick_1',
      _bgTaskHooks: { heartbeatIntervalMs: 20 },
    };
    const result = await executeWorker(worker, 'unused', opts);

    assert.equal(result.success, true);
    assert.ok(tickCalls >= 1, `expected at least one tick, got ${tickCalls}`);
  });

  it('closes the window after exit, also on a failing worker', async () => {
    let closeCalls = 0;
    let lastCloseArg: DispatchWindow | null = null;
    _setDispatchWindowDepsForTest({
      openWindow: async (opts) => fakeWindow('w-spy00000003', opts.dispatchId!, opts.resource, opts.provider!),
      tickWindow: async (): Promise<TickWindowResult> => ({ published: 0 }),
      closeWindow: async (w): Promise<CloseResult> => { closeCalls++; lastCloseArg = w; return { findings: [], notified: false, concurrentWindows: 0 }; },
    });

    const script = await writeSleepScript(30, 1);
    const worker = makeWorker({ command: 'node', args: [script] });
    const opts: RunOptions = { timeout: 10, resource: 'topic-close_1' };
    await executeWorker(worker, 'unused', opts);

    assert.equal(closeCalls, 1);
    assert.ok(lastCloseArg, 'closeWindow must have been called with the opened window');
  });

  it('an evaluator dispatch opens no window', async () => {
    let openCalls = 0;
    _setDispatchWindowDepsForTest({
      openWindow: async (opts) => { openCalls++; return fakeWindow('w-spy00000004', opts.dispatchId!, opts.resource, opts.provider!); },
      tickWindow: async (): Promise<TickWindowResult> => ({ published: 0 }),
      closeWindow: async (): Promise<CloseResult> => ({ findings: [], notified: false, concurrentWindows: 0 }),
    });

    // First: a non-evaluator dispatch — exactly one openWindow call.
    const script1 = await writeSleepScript(20);
    const worker1 = makeWorker({ command: 'node', args: [script1] });
    await executeWorker(worker1, 'unused', { timeout: 10, resource: 'topic-eval-control_1' });
    assert.equal(openCalls, 1, 'the control (non-evaluator) dispatch must open exactly one window');

    // Then: an evaluator dispatch — the count must stay unchanged (a vacuous
    // pass against an unwired stub is impossible, since the control above
    // already proved openWindow fires for a real dispatch).
    const script2 = await writeSleepScript(20);
    const worker2 = makeWorker({ command: 'node', args: [script2] });
    await executeWorker(worker2, 'unused', { timeout: 10, resource: 'topic-eval_1', isEvaluator: true });
    assert.equal(openCalls, 1, 'an evaluator dispatch must open no window');
  });

  it('a null window is never ticked or closed', async () => {
    let tickCalls = 0;
    let closeCalls = 0;
    _setDispatchWindowDepsForTest({
      openWindow: async () => null,
      tickWindow: async (): Promise<TickWindowResult> => { tickCalls++; return { published: 0 }; },
      closeWindow: async (): Promise<CloseResult> => { closeCalls++; return { findings: [], notified: false, concurrentWindows: 0 }; },
      tickIntervalMs: 30,
    });

    const script = await writeSleepScript(100);
    const worker = makeWorker({ command: 'node', args: [script] });
    const opts: RunOptions = {
      timeout: 10,
      resource: 'topic-nullwin_1',
      _bgTaskHooks: { heartbeatIntervalMs: 20 },
    };
    await executeWorker(worker, 'unused', opts);

    assert.equal(tickCalls, 0);
    assert.equal(closeCalls, 0);
  });
});
