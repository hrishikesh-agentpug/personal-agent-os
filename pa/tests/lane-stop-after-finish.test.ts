import './test-env-guard.js';
import { describe, it, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { rmRetry } from './rm-retry.js';
import * as storeModule from '../src/lib/lane-engine/thread-store.js';
import {
  THREAD_ACTIVITY_THROTTLE_MS,
  bumpRunSeq,
  cancelOneThread,
  createThread,
  getThread,
  _clearThreadsForTest,
  _resetThreadStoreConfigForTest,
  _setStoreDirForTest,
} from '../src/lib/lane-engine/thread-store.js';
import {
  executeLaneThread,
  _setActivityPumpIntervalForTest,
} from '../src/lib/lane-engine/executor.js';
import type { ExecuteLaneThreadArgs, LaneThreadAdapter } from '../src/lib/lane-engine/executor.js';
import type { RunOptions } from '../src/types.js';

// Audit-fix wave AF-08: a stop (or a newer run's bumpRunSeq) landing during
// the finished run's last awaits — captureSession or the chat re-read — wins.
// Fixtures per §1: synthetic chat `-1001234567890`, thread key
// `-1001234567890_5001`, worker name `wa`.

const TG_KEY = '-1001234567890_5001';

// AF-08: the primitive does not exist until the production edit lands; the
// export is read at run time through the namespace so the file compiles both
// before (red first) and after (green) the edit.
const updateThreadIfActive = (storeModule as unknown as Record<string, unknown>)['updateThreadIfActive'] as (
  key: string,
  id: string,
  expectedRunSeq: number,
  patch: Record<string, unknown>,
) => Promise<boolean>;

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

describe('lane stop after finish (AF-08)', () => {
  let home: string;

  beforeEach(() => {
    home = mkdtempSync(join(tmpdir(), 'lane-stop-after-finish-'));
    process.env.PA_HOME = join(home, 'pa-home');
    mkdirSync(join(home, 'pa-home'), { recursive: true });
    _resetThreadStoreConfigForTest();
    _setStoreDirForTest(join(home, 'tg'));
    _clearThreadsForTest();
    _setActivityPumpIntervalForTest(50);
  });

  afterEach(async () => {
    _setStoreDirForTest(undefined);
    _resetThreadStoreConfigForTest();
    _clearThreadsForTest();
    _setActivityPumpIntervalForTest(THREAD_ACTIVITY_THROTTLE_MS);
    delete process.env.PA_HOME;
    // AF-08 2026-11-28: the thread-store's settling writes (stale done-write,
    // activity pump tick) can land inside a recursive rmSync walk on a loaded
    // machine -> ENOTEMPTY hook failure. rmRetry tolerates ENOTEMPTY/EBUSY/EPERM
    // (glance-writer precedent, fe806f6f).
    await rmRetry(home);
  });

  it('SF1: a stop during the finished run\'s session capture wins', async () => {
    const created = await createThread(TG_KEY, { title: 't-one', goal: 'goal one', workdir: home });
    assert.ok(created.ok, `createThread failed: ${created.ok ? '' : created.reason}`);
    if (!created.ok) return;
    const t1 = created.thread;
    const calls: string[] = [];
    const adapter = fakeAdapter(calls, {}, {
      captureSession: async () => { await cancelOneThread(TG_KEY, t1.id); return undefined; },
    });
    const args: ExecuteLaneThreadArgs = {
      key: TG_KEY,
      thread: t1,
      adapter,
      dispatch: async () => ({ worker: 'wa', result: { success: true, output: 'answer', exitCode: 0 } }),
    };
    await executeLaneThread(args);
    assert.ok(!calls.includes('onDone'), 'a stop that landed during capture wins: the result is dropped, never delivered');
    const rec = await getThread(TG_KEY, t1.id);
    assert.equal(rec?.status, 'cancelled');
  });

  it('SF2: an idle chat record stopped during capture stays cancelled', async () => {
    const created = await createThread(TG_KEY, { title: 'chat', goal: 'goal one', workdir: home, lane: 'chat' });
    assert.ok(created.ok, `createThread chat failed: ${created.ok ? '' : created.reason}`);
    if (!created.ok) return;
    const t1 = created.thread;
    const calls: string[] = [];
    const adapter = fakeAdapter(calls, {}, {
      captureSession: async () => { await cancelOneThread(TG_KEY, t1.id); return undefined; },
    });
    await executeLaneThread({
      key: TG_KEY,
      thread: t1,
      adapter,
      dispatch: async () => ({ worker: 'wa', result: { success: true, output: 'answer', exitCode: 0 } }),
    });
    assert.ok(!calls.includes('onDone'), 'no delivery after a stop that landed during capture');
    const rec = await getThread(TG_KEY, t1.id);
    assert.equal(rec?.status, 'cancelled');
  });

  it('SF3: a newer run that took the record during capture keeps it', async () => {
    const created = await createThread(TG_KEY, { title: 't-one', goal: 'goal one', workdir: home });
    assert.ok(created.ok, `createThread failed: ${created.ok ? '' : created.reason}`);
    if (!created.ok) return;
    const t1 = created.thread;
    const calls: string[] = [];
    const adapter = fakeAdapter(calls, {}, {
      captureSession: async () => { await bumpRunSeq(TG_KEY, t1.id); return undefined; },
    });
    await executeLaneThread({
      key: TG_KEY,
      thread: t1,
      adapter,
      dispatch: async () => ({ worker: 'wa', result: { success: true, output: 'answer', exitCode: 0 } }),
    });
    assert.ok(!calls.includes('onDone'));
    const rec = await getThread(TG_KEY, t1.id);
    assert.equal(rec?.status, 'running');
  });

  it('SF4: no stop: done and delivered (unchanged)', async () => {
    const created = await createThread(TG_KEY, { title: 't-one', goal: 'goal one', workdir: home });
    assert.ok(created.ok, `createThread failed: ${created.ok ? '' : created.reason}`);
    if (!created.ok) return;
    const t1 = created.thread;
    const calls: string[] = [];
    const adapter = fakeAdapter(calls, {});
    await executeLaneThread({
      key: TG_KEY,
      thread: t1,
      adapter,
      dispatch: async () => ({ worker: 'wa', result: { success: true, output: 'answer', exitCode: 0 } }),
    });
    assert.equal(calls.filter((c) => c === 'onDone').length, 1);
    const rec = await getThread(TG_KEY, t1.id);
    assert.equal(rec?.status, 'done');
    assert.equal(rec?.lastResult, 'answer');
  });

  it('SF5: the store primitive', async () => {
    const created = await createThread(TG_KEY, { title: 't-one', goal: 'goal one', workdir: home });
    assert.ok(created.ok, `createThread failed: ${created.ok ? '' : created.reason}`);
    if (!created.ok) return;
    const t1 = created.thread;
    const rec = await getThread(TG_KEY, t1.id);
    assert.ok(rec, 'record exists after create');
    if (!rec) return;
    assert.equal(typeof updateThreadIfActive, 'function', 'updateThreadIfActive is exported');
    assert.equal(await updateThreadIfActive(TG_KEY, t1.id, rec.runSeq, { lastResult: 'x' }), true, 'running record on the caller runSeq: written');
    const afterWrite = await getThread(TG_KEY, t1.id);
    assert.equal(afterWrite?.lastResult, 'x');
    assert.equal(await cancelOneThread(TG_KEY, t1.id), true, 'cancel landed');
    assert.equal(await updateThreadIfActive(TG_KEY, t1.id, rec.runSeq, { lastResult: 'y' }), false, 'cancelled record: nothing written');
    const afterCancel = await getThread(TG_KEY, t1.id);
    assert.equal(afterCancel?.lastResult, 'x', 'the cancelled record keeps its last write');
    const created2 = await createThread(TG_KEY, { title: 't-two', goal: 'goal two', workdir: home });
    assert.ok(created2.ok, `createThread t2 failed: ${created2.ok ? '' : created2.reason}`);
    if (!created2.ok) return;
    const rec2 = await getThread(TG_KEY, created2.thread.id);
    assert.ok(rec2, 'second record exists');
    if (!rec2) return;
    assert.equal(await updateThreadIfActive(TG_KEY, created2.thread.id, rec2.runSeq + 1, { lastResult: 'z' }), false, 'runSeq mismatch: nothing written');
    const afterSeq = await getThread(TG_KEY, created2.thread.id);
    assert.equal(afterSeq?.lastResult, undefined);
    assert.equal(await updateThreadIfActive(TG_KEY, 'vi-aaaaaaaaaaaa', 0, { lastResult: 'w' }), false, 'unknown id: false');
  });
});
