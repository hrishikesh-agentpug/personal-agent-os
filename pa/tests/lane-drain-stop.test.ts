import './test-env-guard.js';
import { describe, it, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import * as storeModule from '../src/lib/lane-engine/thread-store.js';
import {
  THREAD_ACTIVITY_THROTTLE_MS,
  bumpRunSeq,
  cancelOneThread,
  createThread,
  getThread,
  queueThreadInput,
  _clearThreadsForTest,
  _resetThreadStoreConfigForTest,
  _setStoreDirForTest,
} from '../src/lib/lane-engine/thread-store.js';
import type { ThreadRecord } from '../src/lib/lane-engine/thread-store.js';
import {
  executeLaneThread,
  _setActivityPumpIntervalForTest,
} from '../src/lib/lane-engine/executor.js';
import type { LaneThreadAdapter } from '../src/lib/lane-engine/executor.js';
import type { RunOptions } from '../src/types.js';

// Audit-fix wave AF-19 (race 1): a stop landing between the pending-input
// drain's read (executor.ts ~:606) and its take+running write wins — the
// queued follow-up stays on the record and nothing runs it. Fixtures per §1:
// synthetic chat `-1001234567890`, thread key `-1001234567890_5001`, worker
// name `wa`.
//
// The interleaving is injected by wrapping the store module's `getThread`
// export: pa compiles to CommonJS, so the executor's call is a property read
// on the module object at call time. The adapter's `onDone` (one-shot)
// installs the wrapper AFTER the guarded done-write, so the wrapper's next
// call for this record IS the drain's read — it returns the pre-interleaving
// record, exactly the stale read the race needs.

const TG_KEY = '-1001234567890_5001';

// AF-19: the primitive does not exist until the production edit lands; the
// export is read at run time through the namespace so the file compiles both
// before (red first) and after (green) the edit.
const takePendingInputIfActive = (storeModule as unknown as Record<string, unknown>)['takePendingInputIfActive'] as (
  key: string,
  id: string,
  expectedRunSeq: number,
) => Promise<string[] | null>;

function fakeAdapter(calls: string[], infos: Record<string, unknown>, over?: Partial<LaneThreadAdapter>): LaneThreadAdapter {
  return {
    logModule: 'thread-executor',
    resourceFor: (n) => `topic-k-th${n}`,
    onStart: async (rec) => { calls.push('onStart'); infos.onStart = rec; },
    prepareDispatch: async (input) => {
      calls.push(`prepare:${input.mode}`);
      infos.prepareDispatch = input;
      return { prompt: 'p', options: { resource: input.resource, isCancelled: input.isCancelled } as RunOptions };
    },
    parseOutput: (o) => ({ cleaned: o, meta: null, premature: false }),
    emptyOutputIsFailure: true,
    onParked: async (rec, info) => { calls.push('onParked'); infos.onParked = { rec, info }; },
    onRetry: async (rec) => { calls.push('onRetry'); infos.onRetry = rec; },
    onFailed: async (rec, info) => { calls.push('onFailed'); infos.onFailed = { rec, info }; },
    captureSession: async () => undefined,
    onDone: async (rec, info) => { calls.push('onDone'); infos.onDone = { rec, info }; },
    fire: (claimed) => { calls.push(`fire:${claimed.map((c) => c.id).join(',')}`); infos.fire = claimed; },
    claimOptions: () => ({}),
    canClaim: () => true,
    releaseReservationsOnTerminal: false,
    ...over,
  };
}

describe('lane drain stop (AF-19)', () => {
  let home: string;

  beforeEach(() => {
    home = mkdtempSync(join(tmpdir(), 'lane-drain-stop-'));
    process.env.PA_HOME = join(home, 'pa-home');
    mkdirSync(join(home, 'pa-home'), { recursive: true });
    _resetThreadStoreConfigForTest();
    _setStoreDirForTest(join(home, 'tg'));
    _clearThreadsForTest();
    _setActivityPumpIntervalForTest(50);
  });

  afterEach(() => {
    _setStoreDirForTest(undefined);
    _resetThreadStoreConfigForTest();
    _clearThreadsForTest();
    _setActivityPumpIntervalForTest(THREAD_ACTIVITY_THROTTLE_MS);
    delete process.env.PA_HOME;
    rmSync(home, { recursive: true, force: true });
  });

  /**
   * Run one lane thread to its drain window. The follow-up is queued inside
   * `captureSession`'s FIRST call (before the executor's chat-idle re-read, so
   * a chat record is not idle and reaches the drain); the `getThread` wrapper
   * is installed inside `onDone`'s FIRST call, so its next call for this
   * record is the drain's read. Both hooks are one-shot: a resumed turn never
   * re-queues or re-installs. `interleave` runs once, inside the wrapper's
   * first call for the record — between the drain's read and its take.
   */
  async function runToDrain(
    opts: { chat: boolean; interleave?: (id: string) => Promise<unknown> },
  ): Promise<{
    id: string;
    dispatches: number;
    wrapperCalls: number;
    interleaveResult: unknown;
    calls: string[];
    infos: Record<string, unknown>;
  }> {
    const created = await createThread(TG_KEY, {
      title: 't-one',
      goal: 'goal one',
      workdir: home,
      ...(opts.chat ? { lane: 'chat' as const } : {}),
    });
    assert.ok(created.ok, `createThread failed: ${created.ok ? '' : created.reason}`);
    const t1 = created.thread;
    const calls: string[] = [];
    const infos: Record<string, unknown> = {};
    let dispatches = 0;
    let captures = 0;
    let dones = 0;
    let wrapperCalls = 0;
    let fired = false;
    let interleaveResult: unknown;
    const store = storeModule as unknown as Record<string, unknown>;
    const realGetThread = store['getThread'] as (key: string, id: string) => Promise<ThreadRecord | undefined>;
    const wrapper = async (key: string, id: string): Promise<ThreadRecord | undefined> => {
      wrapperCalls++;
      const rec = await realGetThread(key, id);
      if (!fired && id === t1.id && opts.interleave !== undefined) {
        fired = true;
        interleaveResult = await opts.interleave(t1.id);
      }
      return rec;
    };
    const adapter = fakeAdapter(calls, infos, {
      captureSession: async () => {
        captures++;
        if (captures === 1) {
          // Before the executor's chat-idle re-read: a chat record with queued
          // input is NOT idle, so the run reaches the pending-input drain.
          const queued = await queueThreadInput(TG_KEY, t1.id, 'follow-up');
          assert.ok(queued.ok, `queueThreadInput failed: ${queued.ok ? '' : queued.reason}`);
        }
        return undefined;
      },
      onDone: async (rec, info) => {
        calls.push('onDone');
        infos.onDone = { rec, info };
        dones++;
        if (dones === 1) store['getThread'] = wrapper;
      },
    });
    try {
      await executeLaneThread({
        key: TG_KEY,
        thread: t1,
        adapter,
        dispatch: async () => {
          dispatches++;
          return { worker: 'wa', result: { success: true, output: 'answer', exitCode: 0 } };
        },
      });
    } finally {
      store['getThread'] = realGetThread;
    }
    return { id: t1.id, dispatches, wrapperCalls, interleaveResult, calls, infos };
  }

  it('DS1: a stop between the drain\'s read and its write wins', async () => {
    let cancelResult: boolean | undefined;
    const r = await runToDrain({
      chat: true,
      interleave: async (id) => {
        cancelResult = await cancelOneThread(TG_KEY, id);
        return cancelResult;
      },
    });
    assert.ok(r.wrapperCalls > 0, 'the getThread wrapper reached the executor');
    assert.equal(cancelResult, true, 'the record was running when the stop landed');
    assert.equal(r.dispatches, 1, 'the queued follow-up never runs after the stop');
    const rec = await getThread(TG_KEY, r.id);
    assert.equal(rec?.status, 'cancelled');
    assert.deepEqual(rec?.pendingInput, ['follow-up'], 'the follow-up stays on the record');
  });

  it('DS2: a newer run that took the record keeps the follow-up for its own drain', async () => {
    const r = await runToDrain({
      chat: true,
      interleave: async (id) => bumpRunSeq(TG_KEY, id),
    });
    assert.ok(r.wrapperCalls > 0, 'the getThread wrapper reached the executor');
    assert.equal(r.dispatches, 1, 'the stale run is discarded at the drain');
    const rec = await getThread(TG_KEY, r.id);
    assert.equal(rec?.status, 'running', 'the newer run keeps its record running');
    assert.deepEqual(rec?.pendingInput, ['follow-up'], 'the newer run drains it at its own end');
  });

  it('DS3: a plain record cannot be stopped there (unchanged)', async () => {
    const r = await runToDrain({
      chat: false,
      interleave: async (id) => cancelOneThread(TG_KEY, id),
    });
    assert.ok(r.wrapperCalls > 0, 'the getThread wrapper reached the executor');
    assert.equal(r.interleaveResult, false, 'a done record is not stoppable');
    assert.equal(r.dispatches, 2, 'the follow-up still drains as the next turn');
    const rec = await getThread(TG_KEY, r.id);
    assert.equal(rec?.status, 'done');
    assert.deepEqual(rec?.pendingInput, []);
  });

  it('DS4: no stop: the follow-up runs as the next turn (unchanged)', async () => {
    const r = await runToDrain({ chat: true });
    assert.equal(r.dispatches, 2, 'the queued follow-up runs as a resumed turn');
    const prepares = r.calls.filter((c) => c.startsWith('prepare:'));
    assert.deepEqual(prepares, ['prepare:fresh', 'prepare:resumed']);
    const prep = r.infos.prepareDispatch as { mode: string; drainedText: string };
    assert.equal(prep.mode, 'resumed');
    assert.equal(prep.drainedText, 'follow-up');
    const rec = await getThread(TG_KEY, r.id);
    assert.deepEqual(rec?.pendingInput, []);
  });

  it('DS5: the store primitive', async () => {
    const created = await createThread(TG_KEY, { title: 't-one', goal: 'goal one', workdir: home });
    assert.ok(created.ok, `createThread failed: ${created.ok ? '' : created.reason}`);
    const t1 = created.thread;
    assert.equal(typeof takePendingInputIfActive, 'function', 'takePendingInputIfActive is exported');
    const rec = await getThread(TG_KEY, t1.id);
    assert.ok(rec, 'record exists');
    const queued = await queueThreadInput(TG_KEY, t1.id, 'follow-up');
    assert.ok(queued.ok, `queueThreadInput failed: ${queued.ok ? '' : queued.reason}`);
    // Running record on the caller's runSeq with queued input: takes it and
    // sets running in one write.
    const taken = await takePendingInputIfActive(TG_KEY, t1.id, rec.runSeq);
    assert.deepEqual(taken, ['follow-up']);
    const afterTake = await getThread(TG_KEY, t1.id);
    assert.deepEqual(afterTake?.pendingInput, []);
    assert.equal(afterTake?.status, 'running');
    // Nothing queued: [] and no write (updatedAt unchanged).
    const stamp1 = (await getThread(TG_KEY, t1.id))?.updatedAt;
    await new Promise((r) => setTimeout(r, 5));
    const empty = await takePendingInputIfActive(TG_KEY, t1.id, rec.runSeq);
    assert.deepEqual(empty, []);
    const stamp2 = (await getThread(TG_KEY, t1.id))?.updatedAt;
    assert.equal(stamp2, stamp1, 'a no-input take writes nothing');
    // Cancelled record: null, the input stays.
    const queued2 = await queueThreadInput(TG_KEY, t1.id, 'x2');
    assert.ok(queued2.ok);
    assert.equal(await cancelOneThread(TG_KEY, t1.id), true);
    assert.equal(await takePendingInputIfActive(TG_KEY, t1.id, rec.runSeq), null);
    const afterCancel = await getThread(TG_KEY, t1.id);
    assert.equal(afterCancel?.status, 'cancelled');
    assert.deepEqual(afterCancel?.pendingInput, ['x2'], 'a stop never drops the queued input');
    // Wrong runSeq: null.
    const created2 = await createThread(TG_KEY, { title: 't-two', goal: 'goal two', workdir: home });
    assert.ok(created2.ok, `createThread t2 failed: ${created2.ok ? '' : created2.reason}`);
    const rec2 = await getThread(TG_KEY, created2.thread.id);
    assert.ok(rec2, 'second record exists');
    assert.equal(await takePendingInputIfActive(TG_KEY, created2.thread.id, rec2.runSeq + 1), null);
    // Unknown id: null.
    assert.equal(await takePendingInputIfActive(TG_KEY, 'vi-aaaaaaaaaaaa', 0), null);
  });
});
