import './test-env-guard.js';
import { describe, it, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  executeLaneThread,
  isDispatchInterrupted,
  signalThreadInterrupt,
  THREAD_PARK_VALVE,
  CAP_BUSY_PARK_REASON,
  _resetThreadInterruptsForTest,
  _setActivityPumpIntervalForTest,
} from '../src/lib/lane-engine/executor.js';
import type { ExecuteLaneThreadArgs, LaneThreadAdapter } from '../src/lib/lane-engine/executor.js';
import {
  THREAD_ACTIVITY_THROTTLE_MS,
  bumpRunSeq,
  createThread,
  getThread,
  queueThreadInput,
  updateThread,
  _clearThreadsForTest,
  _resetThreadStoreConfigForTest,
  _setStoreDirForTest,
} from '../src/lib/lane-engine/thread-store.js';
import { NO_WORKERS_AVAILABLE_ERROR } from '../src/workers.js';
import type { RunOptions } from '../src/types.js';

// Unified routing brain phase D, WP-D8 (spec §4.10): the executor lifecycle
// over the pa-core thread store, every channel side effect behind a fake
// adapter. Fixtures per §1: synthetic chat `-1001234567890`, thread key
// `-1001234567890_5001`, worker name `wa`.

const TG_KEY = '-1001234567890_5001';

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

describe('lane engine executor (phase D)', () => {
  let home: string;

  beforeEach(() => {
    home = mkdtempSync(join(tmpdir(), 'lane-engine-executor-'));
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

  it('X1: fresh run succeeds, marks the record done, and the wake fires the queued record', async () => {
    const created1 = await createThread(TG_KEY, { title: 't-one', goal: 'goal one', workdir: home });
    const created2 = await createThread(TG_KEY, { title: 't-two', goal: 'goal two', workdir: home, startQueued: true });
    assert.ok(created1.ok, `createThread t-1 failed: ${created1.ok ? '' : created1.reason}`);
    assert.ok(created2.ok, `createThread t-2 failed: ${created2.ok ? '' : created2.reason}`);
    if (!created1.ok || !created2.ok) return;
    const t1 = created1.thread;
    const calls: string[] = [];
    const infos: Record<string, unknown> = {};
    const adapter = fakeAdapter(calls, infos);
    const args: ExecuteLaneThreadArgs = {
      key: TG_KEY,
      thread: t1,
      adapter,
      dispatch: async () => ({ worker: 'wa', result: { success: true, output: 'answer', exitCode: 0 } }),
    };
    await executeLaneThread(args);
    assert.deepEqual(calls, ['onStart', 'prepare:fresh', 'onDone', 'fire:t-2']);
    const done = await getThread(TG_KEY, t1.id);
    assert.equal(done?.status, 'done');
    assert.equal(done?.lastResult, 'answer');
    assert.equal(done?.runSeq, 1);
    const next = await getThread(TG_KEY, created2.thread.id);
    assert.equal(next?.status, 'running');
  });

  // WP-D8t (spec §4.11): executor-core behavior tests over the D8 lifecycle —
  // the resumed-drain seed, the wall-park ladder, the 2-attempt ladder, the
  // premature-reply suppression, the ownership gate, the empty-output toggle,
  // the pending-input drain and the chat lane's never-done/never-fail arms.

  it('X2: queued pendingInput seeds the first turn as a resumed drain', async () => {
    const created = await createThread(TG_KEY, { title: 't-one', goal: 'goal one', workdir: home });
    assert.ok(created.ok, `createThread t-1 failed: ${created.ok ? '' : created.reason}`);
    if (!created.ok) return;
    const t1 = created.thread;
    const queued = await queueThreadInput(TG_KEY, t1.id, 'more');
    assert.ok(queued.ok, `queueThreadInput failed: ${queued.ok ? '' : queued.reason}`);
    const calls: string[] = [];
    const infos: Record<string, unknown> = {};
    await executeLaneThread({
      key: TG_KEY,
      thread: t1,
      adapter: fakeAdapter(calls, infos),
      dispatch: async () => ({ worker: 'wa', result: { success: true, output: 'answer', exitCode: 0 } }),
    });
    assert.deepEqual(calls.slice(0, 2), ['onStart', 'prepare:resumed']);
    const prep = infos.prepareDispatch as { drainedText: string };
    assert.equal(prep.drainedText, 'more');
  });

  it('X3: no workers available parks the record queued on the 5-minute ladder rung', async () => {
    const created = await createThread(TG_KEY, { title: 't-one', goal: 'goal one', workdir: home });
    assert.ok(created.ok, `createThread t-1 failed: ${created.ok ? '' : created.reason}`);
    if (!created.ok) return;
    const t1 = created.thread;
    const calls: string[] = [];
    const infos: Record<string, unknown> = {};
    await executeLaneThread({
      key: TG_KEY,
      thread: t1,
      adapter: fakeAdapter(calls, infos),
      dispatch: async () => ({ worker: 'wa', result: { success: false, output: '', error: NO_WORKERS_AVAILABLE_ERROR, exitCode: -1 } }),
    });
    assert.deepEqual(calls, ['onStart', 'prepare:fresh', 'onParked']);
    const rec = await getThread(TG_KEY, t1.id);
    assert.ok(rec, 'record exists');
    assert.equal(rec?.status, 'queued');
    assert.equal(rec?.unavailableParks, 1);
    assert.equal(rec?.parkKind, 'wall', 'a workers-wall park is labelled wall');
    assert.equal(rec?.attempts, 0);
    const parkedMs = rec?.parkedUntil ? Date.parse(rec.parkedUntil) : NaN;
    assert.ok(Number.isFinite(parkedMs), 'parkedUntil is a parseable ISO stamp');
    const aheadMs = parkedMs - Date.now();
    assert.ok(aheadMs >= 4 * 60_000 && aheadMs <= 6 * 60_000, `parkedUntil 4-6 min ahead, got ${aheadMs}ms`);
    const parkedInfo = (infos.onParked as { info: { parkedUntil: string; firstPark: boolean } }).info;
    assert.deepEqual(parkedInfo, { parkedUntil: rec?.parkedUntil, firstPark: true });
  });

  it('X3b (brief 01, 2026-11-03): the giving-up reason is plain — no raw workers-wall token; the constant itself is unchanged', async () => {
    const created = await createThread(TG_KEY, { title: 't-one', goal: 'goal one', workdir: home });
    assert.ok(created.ok, `createThread t-1 failed: ${created.ok ? '' : created.reason}`);
    if (!created.ok) return;
    const t1 = created.thread;
    const calls: string[] = [];
    const infos: Record<string, unknown> = {};
    const dying = async () => ({ worker: 'wa', result: { success: false, output: '', error: NO_WORKERS_AVAILABLE_ERROR, exitCode: -1 } });
    // Park through the valve; the NEXT wall failure gives up.
    for (let i = 0; i < THREAD_PARK_VALVE; i++) {
      await executeLaneThread({ key: TG_KEY, thread: t1, adapter: fakeAdapter(calls, infos), dispatch: dying });
    }
    const parked = await getThread(TG_KEY, t1.id);
    assert.equal(parked?.status, 'queued');
    assert.equal(parked?.unavailableParks, THREAD_PARK_VALVE);
    await executeLaneThread({ key: TG_KEY, thread: t1, adapter: fakeAdapter(calls, infos), dispatch: dying });
    const rec = await getThread(TG_KEY, t1.id);
    assert.equal(rec?.status, 'failed');
    const reason = rec?.lastError ?? '';
    // Brief 01 fail-proof (e): the operator card carries the plain sentence
    // (with the park count kept), never the raw error token.
    assert.match(reason, /Every helper was busy or unavailable — it will not auto-retry this time/);
    assert.match(reason, /parked 6 times/);
    assert.doesNotMatch(reason, /No workers available/i);
    // The machine-side constant and its equality wiring are untouched.
    assert.equal(NO_WORKERS_AVAILABLE_ERROR, 'No workers available');
  });

  it('X3c (park labels): a cap-hold-expired park is labelled cap, keeps the ladder count, and a later success clears the label', async () => {
    const created = await createThread(TG_KEY, { title: 't-one', goal: 'goal one', workdir: home });
    assert.ok(created.ok, `createThread failed: ${created.ok ? '' : created.reason}`);
    if (!created.ok) return;
    const t1 = created.thread;
    const calls: string[] = [];
    const infos: Record<string, unknown> = {};
    const capRefusal = { success: false, output: '', error: 'model cap full', exitCode: -1, modelCapHoldExpired: true } as CommandResult;
    await executeLaneThread({ key: TG_KEY, thread: t1, adapter: fakeAdapter(calls, infos), dispatch: async () => ({ worker: 'wa', result: capRefusal }) });
    const parked = await getThread(TG_KEY, t1.id);
    assert.equal(parked?.status, 'queued');
    assert.equal(parked?.parkKind, 'cap');
    assert.equal(parked?.unavailableParks, 1, 'the valve still counts a cap park');
    assert.equal(parked?.lastError, CAP_BUSY_PARK_REASON);
    // The kind follows the LATEST park: a wall park after a cap park relabels it.
    await executeLaneThread({ key: TG_KEY, thread: t1, adapter: fakeAdapter(calls, infos), dispatch: async () => ({ worker: 'wa', result: { success: false, output: '', error: NO_WORKERS_AVAILABLE_ERROR, exitCode: -1 } }) });
    const relabelled = await getThread(TG_KEY, t1.id);
    assert.equal(relabelled?.parkKind, 'wall');
    assert.equal(relabelled?.unavailableParks, 2);
    await executeLaneThread({ key: TG_KEY, thread: t1, adapter: fakeAdapter(calls, infos), dispatch: async () => ({ worker: 'wa', result: { success: true, output: 'answer', exitCode: 0 } }) });
    const done = await getThread(TG_KEY, t1.id);
    assert.equal(done?.status, 'done');
    assert.equal(done?.unavailableParks, 0);
    assert.equal(done?.parkKind, undefined, 'a successful run clears the park label');
  });

  it('X3d (park labels): a generic failure retry after a cap park clears the label with the park count', async () => {
    const created = await createThread(TG_KEY, { title: 't-one', goal: 'goal one', workdir: home });
    assert.ok(created.ok, `createThread failed: ${created.ok ? '' : created.reason}`);
    if (!created.ok) return;
    const t1 = created.thread;
    const calls: string[] = [];
    const infos: Record<string, unknown> = {};
    const capRefusal = { success: false, output: '', error: 'model cap full', exitCode: -1, modelCapHoldExpired: true } as CommandResult;
    await executeLaneThread({ key: TG_KEY, thread: t1, adapter: fakeAdapter(calls, infos), dispatch: async () => ({ worker: 'wa', result: capRefusal }) });
    assert.equal((await getThread(TG_KEY, t1.id))?.parkKind, 'cap');
    let n = 0;
    await executeLaneThread({
      key: TG_KEY,
      thread: t1,
      adapter: fakeAdapter(calls, infos),
      dispatch: async () => (++n === 1
        ? { worker: 'wa', result: { success: false, output: '', error: 'boom', exitCode: 1 } }
        : { worker: 'wa', result: { success: true, output: 'ok', exitCode: 0 } }),
    });
    const rec = await getThread(TG_KEY, t1.id);
    assert.equal(rec?.status, 'done');
    assert.equal(rec?.parkKind, undefined);
    assert.equal(rec?.unavailableParks, 0);
  });

  it('X3e (park labels): a terminal generic failure (attempt ladder exhausted) clears the park label with the park count', async () => {
    const created = await createThread(TG_KEY, { title: 't-one', goal: 'goal one', workdir: home });
    assert.ok(created.ok, `createThread failed: ${created.ok ? '' : created.reason}`);
    if (!created.ok) return;
    const t1 = created.thread;
    // One attempt already spent, then a cap park (attempts are NOT counted by a park).
    await updateThread(TG_KEY, t1.id, { attempts: 1, unavailableParks: 1, parkKind: 'cap' });
    const calls: string[] = [];
    const infos: Record<string, unknown> = {};
    await executeLaneThread({ key: TG_KEY, thread: t1, adapter: fakeAdapter(calls, infos), dispatch: async () => ({ worker: 'wa', result: { success: false, output: '', error: 'boom', exitCode: 1 } }) });
    const rec = await getThread(TG_KEY, t1.id);
    assert.equal(rec?.status, 'failed');
    assert.equal(rec?.unavailableParks, 0);
    assert.equal(rec?.parkKind, undefined, 'the terminal failure arm clears the label with the park count');
  });

  it('X4: one generic failure retries once with a rebuilt prompt, then succeeds', async () => {
    const created = await createThread(TG_KEY, { title: 't-one', goal: 'goal one', workdir: home });
    assert.ok(created.ok, `createThread t-1 failed: ${created.ok ? '' : created.reason}`);
    if (!created.ok) return;
    const t1 = created.thread;
    const calls: string[] = [];
    const infos: Record<string, unknown> = {};
    let n = 0;
    await executeLaneThread({
      key: TG_KEY,
      thread: t1,
      adapter: fakeAdapter(calls, infos),
      dispatch: async () => {
        n++;
        return n === 1
          ? { worker: 'wa', result: { success: false, output: '', error: 'boom', exitCode: 1 } }
          : { worker: 'wa', result: { success: true, output: 'ok', exitCode: 0 } };
      },
    });
    assert.deepEqual(calls.slice(0, 5), ['onStart', 'prepare:fresh', 'onRetry', 'prepare:fresh', 'onDone']);
    const rec = await getThread(TG_KEY, t1.id);
    assert.equal(rec?.status, 'done');
    assert.equal(rec?.attempts, 1);
  });

  it('X5: two failures fail the record; the wake fires a queued record only when one exists', async () => {
    const created = await createThread(TG_KEY, { title: 't-one', goal: 'goal one', workdir: home });
    assert.ok(created.ok, `createThread t-1 failed: ${created.ok ? '' : created.reason}`);
    if (!created.ok) return;
    const t1 = created.thread;
    const failing = async () => ({ worker: 'wa', result: { success: false, output: '', error: 'boom', exitCode: 1 } });
    // (a) nothing queued: the wake fires nothing.
    const callsA: string[] = [];
    const infosA: Record<string, unknown> = {};
    await executeLaneThread({ key: TG_KEY, thread: t1, adapter: fakeAdapter(callsA, infosA), dispatch: failing });
    assert.deepEqual(callsA.slice(-3), ['onRetry', 'prepare:fresh', 'onFailed']);
    assert.ok(!callsA.some((c) => c.startsWith('fire:')), 'no fire entry with an empty queue');
    const failed = await getThread(TG_KEY, t1.id);
    assert.equal(failed?.status, 'failed');
    assert.equal(failed?.lastError, 'The helper run failed: boom', 'brief 01: a raw error is DETAIL after a plain prefix, never standalone');
    assert.equal(failed?.attempts, 2);
    // (b) a queued record waits: the wake fires it. A FRESH record drives the
    // ladder — the failed t-1 sits at attempts 2, so its next failure would
    // skip the retry arm by design.
    const created2 = await createThread(TG_KEY, { title: 't-two', goal: 'goal two', workdir: home, startQueued: true });
    assert.ok(created2.ok, `createThread t-2 failed: ${created2.ok ? '' : created2.reason}`);
    if (!created2.ok) return;
    const created3 = await createThread(TG_KEY, { title: 't-three', goal: 'goal three', workdir: home });
    assert.ok(created3.ok, `createThread t-3 failed: ${created3.ok ? '' : created3.reason}`);
    if (!created3.ok) return;
    const callsB: string[] = [];
    const infosB: Record<string, unknown> = {};
    await executeLaneThread({ key: TG_KEY, thread: created3.thread, adapter: fakeAdapter(callsB, infosB), dispatch: failing });
    assert.deepEqual(callsB.slice(-4), ['onRetry', 'prepare:fresh', 'onFailed', 'fire:t-2']);
    const failedAgain = await getThread(TG_KEY, created3.thread.id);
    assert.equal(failedAgain?.status, 'failed');
  });

  it('X6: a runSeq bump mid-dispatch loses the ownership gate and discards the run', async () => {
    const created = await createThread(TG_KEY, { title: 't-one', goal: 'goal one', workdir: home });
    assert.ok(created.ok, `createThread t-1 failed: ${created.ok ? '' : created.reason}`);
    if (!created.ok) return;
    const t1 = created.thread;
    const calls: string[] = [];
    const infos: Record<string, unknown> = {};
    await executeLaneThread({
      key: TG_KEY,
      thread: t1,
      adapter: fakeAdapter(calls, infos),
      dispatch: async () => {
        await bumpRunSeq(TG_KEY, t1.id);
        return { worker: 'wa', result: { success: true, output: 'answer', exitCode: 0 } };
      },
    });
    assert.ok(!calls.includes('onDone'), 'a stale run never reaches onDone');
    const rec = await getThread(TG_KEY, t1.id);
    assert.notEqual(rec?.status, 'done');
  });

  it('X7: emptyOutputIsFailure false treats an empty output as success', async () => {
    const created = await createThread(TG_KEY, { title: 't-one', goal: 'goal one', workdir: home });
    assert.ok(created.ok, `createThread t-1 failed: ${created.ok ? '' : created.reason}`);
    if (!created.ok) return;
    const t1 = created.thread;
    const calls: string[] = [];
    const infos: Record<string, unknown> = {};
    await executeLaneThread({
      key: TG_KEY,
      thread: t1,
      adapter: fakeAdapter(calls, infos, { emptyOutputIsFailure: false }),
      dispatch: async () => ({ worker: 'wa', result: { success: true, output: '', exitCode: 0 } }),
    });
    assert.ok(calls.includes('onDone'), 'empty output succeeds on the pwa toggle');
    const rec = await getThread(TG_KEY, t1.id);
    assert.equal(rec?.status, 'done');
    assert.equal(rec?.lastResult, '');
  });

  it('X8: a premature async reply suppresses into the retry ladder and fails', async () => {
    const created = await createThread(TG_KEY, { title: 't-one', goal: 'goal one', workdir: home });
    assert.ok(created.ok, `createThread t-1 failed: ${created.ok ? '' : created.reason}`);
    if (!created.ok) return;
    const t1 = created.thread;
    const calls: string[] = [];
    const infos: Record<string, unknown> = {};
    await executeLaneThread({
      key: TG_KEY,
      thread: t1,
      adapter: fakeAdapter(calls, infos, { parseOutput: (o) => ({ cleaned: o, meta: null, premature: true }) }),
      dispatch: async () => ({ worker: 'wa', result: { success: true, output: 'partial', exitCode: 0 } }),
    });
    assert.deepEqual(calls.slice(-3), ['onRetry', 'prepare:fresh', 'onFailed']);
    const rec = await getThread(TG_KEY, t1.id);
    assert.equal(rec?.status, 'failed');
    assert.equal(rec?.lastError, 'premature async reply (contentless launched/waiting promise)');
    assert.equal(rec?.attempts, 2);
  });

  it('X9: input queued mid-dispatch drains as the next resumed turn', async () => {
    const created = await createThread(TG_KEY, { title: 't-one', goal: 'goal one', workdir: home });
    assert.ok(created.ok, `createThread t-1 failed: ${created.ok ? '' : created.reason}`);
    if (!created.ok) return;
    const t1 = created.thread;
    const calls: string[] = [];
    const infos: Record<string, unknown> = {};
    let n = 0;
    await executeLaneThread({
      key: TG_KEY,
      thread: t1,
      adapter: fakeAdapter(calls, infos),
      dispatch: async () => {
        n++;
        if (n === 1) await queueThreadInput(TG_KEY, t1.id, 'next');
        return { worker: 'wa', result: { success: true, output: 'answer', exitCode: 0 } };
      },
    });
    assert.deepEqual(calls.filter((c) => c.startsWith('prepare:')), ['prepare:fresh', 'prepare:resumed']);
    const prep = infos.prepareDispatch as { mode: string; drainedText: string };
    assert.equal(prep.mode, 'resumed');
    assert.equal(prep.drainedText, 'next');
    const rec = await getThread(TG_KEY, t1.id);
    assert.equal(rec?.status, 'done');
  });

  it('X10: an idle chat record parks queued after success, never done', async () => {
    const created = await createThread(TG_KEY, { title: 'chat', goal: 'goal one', workdir: home, lane: 'chat' });
    assert.ok(created.ok, `createThread chat failed: ${created.ok ? '' : created.reason}`);
    if (!created.ok) return;
    const t1 = created.thread;
    const calls: string[] = [];
    const infos: Record<string, unknown> = {};
    await executeLaneThread({
      key: TG_KEY,
      thread: t1,
      adapter: fakeAdapter(calls, infos),
      dispatch: async () => ({ worker: 'wa', result: { success: true, output: 'answer', exitCode: 0 } }),
    });
    assert.deepEqual(calls.slice(-1), ['onDone']);
    assert.ok(!calls.some((c) => c.startsWith('fire:')), 'nothing startable, so the wake fires nothing');
    const rec = await getThread(TG_KEY, t1.id);
    assert.equal(rec?.status, 'queued');
    assert.equal(rec?.lastResult, 'answer');
  });

  it('X11: a failed chat turn parks idle without retry or failure', async () => {
    const created = await createThread(TG_KEY, { title: 'chat', goal: 'goal one', workdir: home, lane: 'chat' });
    assert.ok(created.ok, `createThread chat failed: ${created.ok ? '' : created.reason}`);
    if (!created.ok) return;
    const t1 = created.thread;
    const calls: string[] = [];
    const infos: Record<string, unknown> = {};
    await executeLaneThread({
      key: TG_KEY,
      thread: t1,
      adapter: fakeAdapter(calls, infos),
      dispatch: async () => ({ worker: 'wa', result: { success: false, output: '', error: 'boom', exitCode: 1 } }),
    });
    assert.deepEqual(calls, ['onStart', 'prepare:fresh']);
    const rec = await getThread(TG_KEY, t1.id);
    assert.equal(rec?.status, 'queued');
    assert.equal(rec?.lastError, 'The helper run failed: boom', 'brief 01: a raw error is DETAIL after a plain prefix, never standalone');
  });

  it('X12: an interrupt signalled mid-dispatch cancels the dying run', async () => {
    const created = await createThread(TG_KEY, { title: 't-one', goal: 'goal one', workdir: home });
    assert.ok(created.ok, `createThread t-1 failed: ${created.ok ? '' : created.reason}`);
    if (!created.ok) return;
    const t1 = created.thread;
    const calls: string[] = [];
    const infos: Record<string, unknown> = {};
    try {
      await executeLaneThread({
        key: TG_KEY,
        thread: t1,
        adapter: fakeAdapter(calls, infos),
        dispatch: async (_prompt, opts) => {
          signalThreadInterrupt(opts.resource as string, 1);
          const prep = infos.prepareDispatch as { isCancelled: () => boolean };
          assert.equal(prep.isCancelled(), true, 'the captured run is cancelled once the signal lands (WP1 2026-11-24: mid-run probe — the owning dispatch clears its token at exit, so the old post-run probe no longer observes it)');
          return { worker: 'wa', result: { success: true, output: 'answer', exitCode: 0 } };
        },
      });
      const recAfter = await getThread(TG_KEY, t1.id);
      assert.equal(recAfter?.status, 'done', 'an interrupted run whose answer still lands keeps the T-SIG1 doctrine (late success honoured)');
    } finally {
      _resetThreadInterruptsForTest();
    }
  });

  it('X12b (follow-ups v2): a signalled run that comes back FAILED (it was stopped) writes nothing, never retries, and drops its signal', async () => {
    const created = await createThread(TG_KEY, { title: 't-stop', goal: 'goal stop', workdir: home });
    assert.ok(created.ok);
    if (!created.ok) return;
    const calls: string[] = [];
    const infos: Record<string, unknown> = {};
    let dispatches = 0;
    let resource = '';
    try {
      await executeLaneThread({
        key: TG_KEY,
        thread: created.thread,
        adapter: fakeAdapter(calls, infos),
        dispatch: async (_prompt, opts) => {
          dispatches++;
          resource = opts.resource as string;
          signalThreadInterrupt(resource, 1); // the stop lands mid-run
          return { worker: 'wa', result: { success: false, output: '', error: 'killed', exitCode: null } };
        },
      });
      assert.equal(dispatches, 1, 'a stopped run never retries its old turn');
      const rec = await getThread(TG_KEY, created.thread.id);
      assert.equal(rec?.status, 'running', 'nothing written: whoever stopped it decides what happens next');
      assert.equal(rec?.attempts, 0);
      assert.equal(isDispatchInterrupted(resource, 1), false, 'the signal never outlives its run');
    } finally {
      _resetThreadInterruptsForTest();
    }
  });

  // AI-460 (backlog-clear WP3) H1.1 — "a successfully-completed claude lane
  // dispatch must ALWAYS land result.sessionId on its record". This pins the
  // executor seam: the success-path record write spreads whatever
  // adapter.captureSession returned (executor.ts `...(captured ? { session:
  // captured } : {})`). Can-fail: delete that spread and X13 goes red.

  it('X13 (AI-460 H1.1): a successful run lands exactly what adapter.captureSession returned on record.session', async () => {
    const created = await createThread(TG_KEY, { title: 't-one', goal: 'goal one', workdir: home });
    assert.ok(created.ok, `createThread t-1 failed: ${created.ok ? '' : created.reason}`);
    if (!created.ok) return;
    const t1 = created.thread;
    const calls: string[] = [];
    const infos: Record<string, unknown> = {};
    const session = { session_id: 'sid-ai460-claude', worker: 'claude', started_at: '2026-10-16T00:00:00.000Z' };
    const captureArgs: Array<{ worker: string; success: boolean | undefined; sessionId: string | undefined; resource: string }> = [];
    await executeLaneThread({
      key: TG_KEY,
      thread: t1,
      adapter: fakeAdapter(calls, infos, {
        captureSession: async (worker, result, resource) => {
          captureArgs.push({ worker, success: result.success, sessionId: result.sessionId, resource });
          return session;
        },
      }),
      dispatch: async () => ({
        worker: 'claude',
        result: { success: true, output: 'answer', exitCode: 0, sessionId: 'sid-ai460-claude' },
      }),
    });
    assert.deepEqual(calls.slice(0, 3), ['onStart', 'prepare:fresh', 'onDone']);
    // The adapter saw the dispatch's own worker + the whole CommandResult.
    assert.equal(captureArgs.length, 1, 'captureSession is called exactly once on the success path');
    assert.equal(captureArgs[0]!.worker, 'claude');
    assert.equal(captureArgs[0]!.sessionId, 'sid-ai460-claude', 'the result (with its sessionId) reaches the adapter');
    const rec = await getThread(TG_KEY, t1.id);
    assert.equal(rec?.status, 'done');
    assert.deepEqual(rec?.session, session, 'record.session equals what captureSession returned (no spread = no session)');
  });

  it('X13b (AI-460 H1.1): an undefined capture adds NO session key (the fail-open shape stays distinguishable)', async () => {
    const created = await createThread(TG_KEY, { title: 't-one', goal: 'goal one', workdir: home });
    assert.ok(created.ok, `createThread t-1 failed: ${created.ok ? '' : created.reason}`);
    if (!created.ok) return;
    const t1 = created.thread;
    await executeLaneThread({
      key: TG_KEY,
      thread: t1,
      adapter: fakeAdapter([], {}, { captureSession: async () => undefined }),
      dispatch: async () => ({
        worker: 'claude',
        result: { success: true, output: 'answer', exitCode: 0, sessionId: 'sid-dropped-by-adapter' },
      }),
    });
    const rec = await getThread(TG_KEY, t1.id);
    assert.equal(rec?.status, 'done');
    assert.equal(rec?.session, undefined, 'no capture => no session on the record');
  });

  // --- Capture-at-spawn (operator directive 2026-10-17): the CLI session id
  // is known from the spawn's FIRST stream events (session_id header), long
  // before completion. The executor hands every dispatch an `onSessionId`
  // callback on its RunOptions and lands the id on the record the moment it
  // arrives, so a run killed mid-work (linger-kill, idle-kill, crash) still
  // leaves a resumable session. The completion capture (X13/X13b) is
  // unchanged and stays the last write on the clean path. ---

  /** Poll a record read until `probe` returns a defined value (the mid-run
   *  session write is fire-and-forget), or a short deadline passes. */
  async function eventually<T>(probe: () => Promise<T | undefined>, deadlineMs = 2000): Promise<T | undefined> {
    const startedAt = Date.now();
    for (;;) {
      const got = await probe();
      if (got !== undefined) return got;
      if (Date.now() - startedAt > deadlineMs) return undefined;
      await new Promise((r) => setTimeout(r, 25));
    }
  }

  it('X14 (pin a): a mid-run onSessionId lands the session on the record even when the run then FAILS (killed mid-work)', async () => {
    const created = await createThread(TG_KEY, { title: 't-one', goal: 'goal one', workdir: home });
    assert.ok(created.ok, `createThread t-1 failed: ${created.ok ? '' : created.reason}`);
    if (!created.ok) return;
    const t1 = created.thread;
    await executeLaneThread({
      key: TG_KEY,
      thread: t1,
      adapter: fakeAdapter([], {}),
      dispatch: async (_prompt, opts) => {
        (opts as RunOptions & { onSessionId?: (sessionId: string, worker: string) => void })
          .onSessionId?.('sid-midrun-claude', 'claude');
        return { worker: 'claude', result: { success: false, output: '', error: 'killed mid-work', exitCode: 1 } };
      },
    });
    const session = await eventually(async () => (await getThread(TG_KEY, t1.id))?.session);
    assert.ok(session, 'the killed run still leaves a session on the record');
    assert.equal(session!.session_id, 'sid-midrun-claude');
    assert.equal(session!.worker, 'claude');
    assert.ok(session!.started_at);
    const after = await getThread(TG_KEY, t1.id);
    assert.equal(after?.status, 'failed', 'the failure ladder is unchanged');
  });

  it('X14b: a mid-run capture on a run that LOST ownership writes nothing (superseded runs never stamp sessions)', async () => {
    const created = await createThread(TG_KEY, { title: 't-one', goal: 'goal one', workdir: home });
    assert.ok(created.ok, `createThread t-1 failed: ${created.ok ? '' : created.reason}`);
    if (!created.ok) return;
    const t1 = created.thread;
    await executeLaneThread({
      key: TG_KEY,
      thread: t1,
      adapter: fakeAdapter([], {}),
      dispatch: async (_prompt, opts) => {
        await bumpRunSeq(TG_KEY, t1.id);
        (opts as RunOptions & { onSessionId?: (sessionId: string, worker: string) => void })
          .onSessionId?.('sid-stale-run', 'claude');
        return { worker: 'claude', result: { success: true, output: 'answer', exitCode: 0 } };
      },
    });
    await new Promise((r) => setTimeout(r, 120));
    const rec = await getThread(TG_KEY, t1.id);
    assert.notEqual(rec?.status, 'done', 'the stale run is discarded (X6 semantics unchanged)');
    assert.equal(rec?.session, undefined, 'a superseded run never takes a mid-run session');
  });

  it('X14c: a later hop\'s NEW session id replaces an earlier one (the last captured session wins)', async () => {
    const created = await createThread(TG_KEY, { title: 't-one', goal: 'goal one', workdir: home });
    assert.ok(created.ok, `createThread t-1 failed: ${created.ok ? '' : created.reason}`);
    if (!created.ok) return;
    const t1 = created.thread;
    await executeLaneThread({
      key: TG_KEY,
      thread: t1,
      adapter: fakeAdapter([], {}, { captureSession: async () => undefined }),
      dispatch: async (_prompt, opts) => {
        const fire = (opts as RunOptions & { onSessionId?: (sessionId: string, worker: string) => void }).onSessionId;
        fire?.('sid-hop-1', 'claude');
        fire?.('sid-hop-1', 'claude'); // same id twice: no second write
        fire?.('sid-hop-2', 'zclaude');
        return { worker: 'zclaude', result: { success: false, output: '', error: 'killed after failover', exitCode: 1 } };
      },
    });
    const session = await eventually(async () => (await getThread(TG_KEY, t1.id))?.session);
    assert.ok(session, 'a session survives the killed failover run');
    assert.equal(session!.session_id, 'sid-hop-2', 'the newest captured id is the one on the record');
    assert.equal(session!.worker, 'zclaude');
  });

  it('X14d (H1 guard): on the clean path the COMPLETION capture still wins over a mid-run one', async () => {
    const created = await createThread(TG_KEY, { title: 't-one', goal: 'goal one', workdir: home });
    assert.ok(created.ok, `createThread t-1 failed: ${created.ok ? '' : created.reason}`);
    if (!created.ok) return;
    const t1 = created.thread;
    const finalSession = { session_id: 'sid-final-completion', worker: 'claude', started_at: '2026-10-17T00:00:00.000Z' };
    await executeLaneThread({
      key: TG_KEY,
      thread: t1,
      adapter: fakeAdapter([], {}, { captureSession: async () => finalSession }),
      dispatch: async (_prompt, opts) => {
        (opts as RunOptions & { onSessionId?: (sessionId: string, worker: string) => void })
          .onSessionId?.('sid-midrun-earlier', 'claude');
        return { worker: 'claude', result: { success: true, output: 'answer', exitCode: 0, sessionId: 'sid-final-completion' } };
      },
    });
    const rec = await getThread(TG_KEY, t1.id);
    assert.equal(rec?.status, 'done');
    assert.deepEqual(rec?.session, finalSession, 'the completion capture is the last write (X13 unchanged)');
  });
});

import type { CommandResult } from '../src/types.js';

// WL-3 (2026-11-11 dispatch-self-adoption wave): a DDS-C concurrent-dispatch
// hold that expired with another dispatch still holding the resource parks the
// record on the SAME revival ladder as a workers wall — resource contention is
// never a worker fault. Mirrors X3's wall-park assertions with the stamped
// refusal as the dispatch result.
describe('lane engine executor — contention park (WL-3)', () => {
  // Isolation mirrors the phase-D describe above — this appended describe is
  // OUTSIDE its beforeEach scope, so it owns its temp store or the executor
  // would touch the live thread store.
  let home: string;

  beforeEach(() => {
    home = mkdtempSync(join(tmpdir(), 'lane-engine-executor-ct-'));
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

  it('a stamped workerHoldExpired refusal parks queued on the first ladder rung (never fails)', async () => {
    const created = await createThread(TG_KEY, { title: 't-one', goal: 'goal one', workdir: home });
    assert.ok(created.ok, `createThread t-1 failed: ${created.ok ? '' : created.reason}`);
    if (!created.ok) return;
    const t1 = created.thread;
    // The stamped refusal exactly as pa's runWithFailover produces it after the
    // DDS-C hold budget expires (the intersection cast keeps the RED runnable
    // against the pre-fix dist — the capStamp idiom).
    const stampedRefusal = {
      success: false,
      output: '',
      error: 'worker already active on this resource',
      exitCode: -1,
      workerHoldExpired: true,
    } as CommandResult;
    const calls: string[] = [];
    const infos: Record<string, unknown> = {};
    await executeLaneThread({
      key: TG_KEY,
      thread: t1,
      adapter: fakeAdapter(calls, infos),
      dispatch: async () => ({ worker: 'wa', result: stampedRefusal }),
    });
    assert.deepEqual(calls, ['onStart', 'prepare:fresh', 'onParked'], 'contention parks (onParked) — it never rides the failure ladder (onFailed)');
    const rec = await getThread(TG_KEY, t1.id);
    assert.ok(rec, 'record exists');
    assert.equal(rec?.status, 'queued');
    assert.equal(rec?.unavailableParks, 1);
    assert.equal(rec?.parkKind, 'contention', 'a contention park is labelled contention, never wall');
    assert.equal(rec?.attempts, 0, 'a park is NOT an attempt');
    const parkedMs = rec?.parkedUntil ? Date.parse(rec.parkedUntil) : NaN;
    assert.ok(Number.isFinite(parkedMs), 'parkedUntil is a parseable ISO stamp');
    const aheadMs = parkedMs - Date.now();
    assert.ok(aheadMs >= 4 * 60_000 && aheadMs <= 6 * 60_000, `parkedUntil 4-6 min ahead, got ${aheadMs}ms`);
    // Exact-string gate from the spec's own NEW text (CONTENTION_PARK_REASON) —
    // no partial match, so a wording drift in the constant fails this.
    assert.equal(rec?.lastError, 'Another job was still running on this thread — the task will retry automatically');
    const parkedInfo = (infos.onParked as { info: { parkedUntil: string; firstPark: boolean } }).info;
    assert.deepEqual(parkedInfo, { parkedUntil: rec?.parkedUntil, firstPark: true });
  });
});
