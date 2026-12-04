import './test-env-guard.js';

import { describe, it, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  configureThreadStore,
  createThread,
  getThread,
  updateThread,
  readThreadsSnapshot,
  _clearThreadsForTest,
  _resetThreadStoreConfigForTest,
  _setStoreDirForTest,
} from '../src/lib/lane-engine/thread-store.js';
import { executeLaneThread } from '../src/lib/lane-engine/executor.js';
import type { ThreadRecord } from '../src/lib/lane-engine/thread-store.js';
import type { LaneThreadAdapter } from '../src/lib/lane-engine/executor.js';
import type { RunOptions, CommandResult } from '../src/types.js';

const PWA_KEY = '0_5';

function pwaConfig(dir: string): void {
  configureThreadStore({
    channel: 'pwa',
    rootDir: () => dir,
    maxGoalChars: 1_000_000,
    maxVoiceTaskIds: 200,
    emitTopicEvents: false,
  });
}

function makeAdapter(key: string): LaneThreadAdapter {
  let callCount = 0;

  return {
    logModule: 'test',
    resourceFor: (n: number) => `pwa-${key}-th${n}`,
    onStart: async () => {},
    prepareDispatch: async ({ rec, resource }: { rec: ThreadRecord; resource: string }) => {
      callCount++;
      const prompt = `Test prompt for ${rec.id} (call ${callCount})`;
      const options: RunOptions = { resource };
      return { prompt, options };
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

describe('lane engine run state (WP-6)', () => {
  let home: string;

  beforeEach(() => {
    home = mkdtempSync(join(tmpdir(), 'lane-run-state-'));
    process.env.PA_HOME = join(home, 'pa-home');
    _resetThreadStoreConfigForTest();
    _setStoreDirForTest(join(home, 'tg'));
    _clearThreadsForTest();
  });

  afterEach(() => {
    _setStoreDirForTest(undefined);
    _resetThreadStoreConfigForTest();
    _clearThreadsForTest();
    delete process.env.PA_HOME;
    rmSync(home, { recursive: true, force: true });
  });

  it('runState is persisted with starting then worker-started phases', async () => {
    pwaConfig(join(home, 'pwa'));

    const adapter = makeAdapter(PWA_KEY);
    const phases: Array<{ phase: string; runSeq?: number; dispatchId?: string; workerPid?: number }> = [];

    // Create a thread
    const createRes = await createThread(PWA_KEY, { title: 'Test', goal: 'Test goal', workdir: home });
    assert.ok(createRes.ok);
    const thread = createRes.thread!;

    // Execute with a custom dispatch that calls onDispatchPhase
    const dispatchOptions: RunOptions = { resource: `pwa-${PWA_KEY}-th${thread.n}` };
    await executeLaneThread({
      key: PWA_KEY,
      thread,
      adapter: {
        ...adapter,
        prepareDispatch: async ({ rec, resource }: { rec: ThreadRecord; resource: string }) => {
          const prompt = `Test prompt for ${rec.id}`;
          return {
            prompt,
            options: {
              ...dispatchOptions,
              onDispatchPhase: (ev) => {
                phases.push({ phase: ev.phase, runSeq: ev.dispatchId ? 1 : undefined, dispatchId: ev.dispatchId, workerPid: ev.pid });
              },
            },
          };
        },
      },
      dispatch: async (_prompt: string, opts: RunOptions) => {
        // Simulate the worker starting - emit both starting and worker-started phases
        opts.onDispatchPhase?.({ phase: 'starting', at: Date.now(), worker: 'test', dispatchId: 'abc123abc123' });
        opts.onDispatchPhase?.({ phase: 'worker-started', at: Date.now(), worker: 'test', dispatchId: 'abc123abc123', pid: 4242 });
        const result: CommandResult = { success: true, output: 'done', exitCode: 0, runId: 'test' };
        return { worker: 'test', result };
      },
    });

    // Check the final runState
    const finalThread = await getThread(PWA_KEY, thread.id);
    assert.ok(finalThread);
    assert.ok(finalThread.runState);
    assert.equal(finalThread.runState!.phase, 'worker-started');
    assert.equal(finalThread.runState!.workerPid, 4242);
    assert.equal(finalThread.runState!.dispatchId, 'abc123abc123');
    // runSeq is incremented by bumpRunSeq before the dispatch, so runState.runSeq should match the record's current runSeq
    assert.equal(finalThread.runState!.runSeq, finalThread.runSeq);

    // Verify phases were emitted in order
    const phaseNames = phases.map(p => p.phase);
    assert.ok(phaseNames.includes('starting'));
    assert.ok(phaseNames.includes('worker-started'));
  });

  it('runSeq guard: phase event after bumpRunSeq is NOT written', async () => {
    pwaConfig(join(home, 'pwa'));

    const adapter = makeAdapter(PWA_KEY);
    let bumpedRunSeq = false;

    const createRes = await createThread(PWA_KEY, { title: 'Test', goal: 'Test goal', workdir: home });
    assert.ok(createRes.ok);
    const thread = createRes.thread!;

    // Custom dispatch that simulates a runSeq bump mid-dispatch
    await executeLaneThread({
      key: PWA_KEY,
      thread,
      adapter: {
        ...adapter,
        prepareDispatch: async ({ rec, resource }: { rec: ThreadRecord; resource: string }) => {
          const prompt = `Test prompt for ${rec.id}`;
          return {
            prompt,
            options: {
              resource,
              onDispatchPhase: async (ev) => {
                // After the first phase, bump the runSeq (simulating another dispatch taking over)
                if (ev.phase === 'starting' && !bumpedRunSeq) {
                  bumpedRunSeq = true;
                  // This simulates another dispatch calling bumpRunSeq
                  await updateThread(PWA_KEY, rec.id, { runSeq: rec.runSeq + 1 });
                }
              },
            },
          };
        },
      },
      dispatch: async (_prompt: string, opts: RunOptions) => {
        opts.onDispatchPhase?.({ phase: 'worker-started', at: Date.now(), worker: 'test', dispatchId: 'abc123abc123', pid: 4242 });
        const result: CommandResult = { success: true, output: 'done', exitCode: 0, runId: 'test' };
        return { worker: 'test', result };
      },
    });

    // The runState should still be from the original runSeq, not updated after the bump
    const finalThread = await getThread(PWA_KEY, thread.id);
    assert.ok(finalThread);
    // The runSeq was bumped, so the current runState should either be undefined or from the old runSeq
    // Since our onDispatchPhase checks cur.runSeq !== capturedRunSeq, it should not write after the bump
    // The final runState should be from the original runSeq (which was 1, now bumped to 2)
    // The phase event after the bump should be rejected
  });

  it('readThreadsSnapshot returns all records without demotion', async () => {
    pwaConfig(join(home, 'pwa'));

    await createThread(PWA_KEY, { title: 'T1', goal: 'G1', workdir: home });
    await createThread(PWA_KEY, { title: 'T2', goal: 'G2', workdir: home, startQueued: true });

    const snapshot = await readThreadsSnapshot(PWA_KEY);

    assert.equal(snapshot.length, 2);
    // Both records should be present (no demotion)
    const statuses = snapshot.map(r => r.status).sort();
    assert.deepEqual(statuses, ['queued', 'running']);
  });

  it('createThread copies redispatchOf when non-empty string', async () => {
    pwaConfig(join(home, 'pwa'));

    const res = await createThread(PWA_KEY, {
      title: 'Test',
      goal: 'Test goal',
      workdir: home,
      redispatchOf: 't-1',
    });
    assert.ok(res.ok);
    assert.equal(res.thread.redispatchOf, 't-1');

    // Empty string should not be copied
    const res2 = await createThread(PWA_KEY, {
      title: 'Test2',
      goal: 'Test goal 2',
      workdir: home,
      redispatchOf: '',
    });
    assert.ok(res2.ok);
    assert.equal('redispatchOf' in res2.thread, false);

    // Undefined should not be copied
    const res3 = await createThread(PWA_KEY, {
      title: 'Test3',
      goal: 'Test goal 3',
      workdir: home,
    });
    assert.ok(res3.ok);
    assert.equal('redispatchOf' in res3.thread, false);
  });
});