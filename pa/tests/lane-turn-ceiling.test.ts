import './test-env-guard.js';
import { describe, it, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  executeLaneThread,
  _resetThreadInterruptsForTest,
  _setActivityPumpIntervalForTest,
} from '../src/lib/lane-engine/executor.js';
import type { ExecuteLaneThreadArgs, LaneThreadAdapter, LaneDispatchRun } from '../src/lib/lane-engine/executor.js';
import {
  THREAD_ACTIVITY_THROTTLE_MS,
  createThread,
  getThread,
  _clearThreadsForTest,
  _resetThreadStoreConfigForTest,
  _setStoreDirForTest,
} from '../src/lib/lane-engine/thread-store.js';
import type { RunOptions } from '../src/types.js';

// Worker-run ceiling, PWA arm (2026-10-18, open-bugs P2): a pwa lane worker
// that is alive but hung previously ran forever. These tests drive the REAL
// executeLaneThread over a dispatch stub that plays worker-exec's role at the
// RunOptions.onCeilingArm seam (the lane-ceiling-dispatch-wiring technique):
// the stub CALLS onCeilingArm with a kill handle, and the kill resolves the
// dispatch the way worker-exec's killWithMessage does — a failed CommandResult
// whose error names the kill. The executor's own breach timer does the rest.

const KEY = '-1001234567890_7001';
const CEILING_ENV = 'PA_PWA_LANE_WORKER_CEILING_MS';

/** A kill stub: records the reason and settles the dispatch like worker-exec's
 *  killWithMessage does (a failed CommandResult, exit 124 = timeout convention). */
type KillFn = (reason: string) => void;

/** Dispatch stub: plays worker-exec — hands the executor's onCeilingArm a kill
 *  handle, then pends until the kill (or a safety timeout FAILS the test by
 *  resolving success, so a missing kill asserts instead of hanging). */
function workerExecStub(kills: string[], opts?: { hops?: number; safetyMs?: number }): (prompt: string, o: RunOptions) => Promise<LaneDispatchRun> {
  const hops = opts?.hops ?? 1;
  const safetyMs = opts?.safetyMs ?? 2000;
  return (_prompt, o) => new Promise<LaneDispatchRun>((resolve) => {
    let settled = false;
    const settle = (run: LaneDispatchRun) => {
      if (settled) return;
      settled = true;
      resolve(run);
    };
    const arm = (o as RunOptions & { onCeilingArm?: (kill: KillFn, info: { worker: string }) => void }).onCeilingArm;
    for (let h = 0; h < hops; h++) {
      const tag = `hop-${h}`;
      arm?.((reason) => {
        kills.push(`${tag}|${reason}`);
        settle({ worker: 'wa', result: { success: false, output: '', error: reason, exitCode: 124 } });
      }, { worker: tag });
    }
    // Safety net: if the ceiling never fires, resolve success so the test
    // FAILS on its assertions instead of hanging. Deliberately REF'D — in
    // production the worker child process holds the event loop while the
    // (unref'd) ceiling tick waits; the stub must hold it the same way.
    setTimeout(() => settle({ worker: 'wa', result: { success: true, output: 'safety-success', exitCode: 0 } }), safetyMs);
  });
}

function pwaAdapter(calls: string[], infos: Record<string, unknown>, over?: Partial<LaneThreadAdapter>): LaneThreadAdapter {
  return {
    logModule: 'channel-engine',
    resourceFor: (n) => `pwa-k-th${n}`,
    onStart: async () => { calls.push('onStart'); },
    prepareDispatch: async (input) => {
      calls.push(`prepare:${input.mode}`);
      infos.prepareDispatch = input;
      return { prompt: 'p', options: { resource: input.resource, isCancelled: input.isCancelled } as RunOptions };
    },
    parseOutput: (o) => ({ cleaned: o, meta: null, premature: false }),
    emptyOutputIsFailure: false,
    onParked: async () => { calls.push('onParked'); },
    onRetry: async () => { calls.push('onRetry'); },
    onFailed: async () => { calls.push('onFailed'); },
    captureSession: async () => undefined,
    onDone: async () => { calls.push('onDone'); },
    fire: () => {},
    claimOptions: () => ({}),
    canClaim: () => true,
    releaseReservationsOnTerminal: false,
    ...over,
  };
}

const ok = (output: string): LaneDispatchRun => ({ worker: 'wa', result: { success: true, output, exitCode: 0 } });

describe('lane turn worker-run ceiling (pwa arm)', () => {
  let home: string;

  beforeEach(() => {
    home = mkdtempSync(join(tmpdir(), 'lane-turn-ceiling-'));
    process.env.PA_HOME = join(home, 'pa-home');
    mkdirSync(join(home, 'pa-home'), { recursive: true });
    _resetThreadStoreConfigForTest();
    _setStoreDirForTest(join(home, 'pwa'));
    _clearThreadsForTest();
    _setActivityPumpIntervalForTest(50);
  });

  afterEach(() => {
    delete process.env[CEILING_ENV];
    _setStoreDirForTest(undefined);
    _resetThreadStoreConfigForTest();
    _clearThreadsForTest();
    _setActivityPumpIntervalForTest(THREAD_ACTIVITY_THROTTLE_MS);
    delete process.env.PA_HOME;
    rmSync(home, { recursive: true, force: true });
    _resetThreadInterruptsForTest();
  });

  async function newRecord(): Promise<string> {
    const created = await createThread(KEY, { title: 't-one', goal: 'goal one', workdir: home });
    assert.ok(created.ok, `createThread failed: ${created.ok ? '' : created.reason}`);
    return created.ok ? created.thread.id : '';
  }

  // CA1 (pin a): the ceiling timer is ARMED for a pwa dispatch and CLEARED on
  // completion — a success finishing well under the ceiling is never killed
  // by a late fire (the timer would call the armed handle; none arrives).

  it('CA1: ceiling armed for a pwa dispatch, cleared on completion (no late fire)', async () => {
    process.env[CEILING_ENV] = '300';
    const id = await newRecord();
    const calls: string[] = [];
    const infos: Record<string, unknown> = {};
    const kills: string[] = [];
    await executeLaneThread({
      key: KEY,
      thread: (await getThread(KEY, id))!,
      adapter: pwaAdapter(calls, infos),
      dispatch: async (_prompt, o) => {
        const arm = (o as RunOptions & { onCeilingArm?: unknown }).onCeilingArm;
        assert.equal(typeof arm, 'function', 'the dispatch options must carry onCeilingArm (red when the arming is neutered)');
        return ok('answer');
      },
    });
    const rec = await getThread(KEY, id);
    assert.equal(rec?.status, 'done', 'the run completes normally under the ceiling');
    // The dispatch settled at ~0ms, ceiling at 300ms: a LEAKED timer would fire
    // here and call the (still-armed-in-the-stub) kill. Wait past it.
    await new Promise((r) => setTimeout(r, 500));
    assert.equal(kills.length, 0, 'no late ceiling fire after the run ended (timer cleared)');
  });

  // CA2 (pin b): at the breach the kill handle is called with a reason naming
  // the ceiling, and the run lands in the EXISTING failure path — the
  // 2-attempt ladder retries, then the retry succeeds.

  it('CA2: breach calls the kill handle with a ceiling reason and the run takes the retry ladder', async () => {
    process.env[CEILING_ENV] = '60';
    const id = await newRecord();
    const calls: string[] = [];
    const infos: Record<string, unknown> = {};
    const kills: string[] = [];
    let n = 0;
    await executeLaneThread({
      key: KEY,
      thread: (await getThread(KEY, id))!,
      adapter: pwaAdapter(calls, infos),
      dispatch: async (prompt, o) => {
        n++;
        if (n === 1) return workerExecStub(kills)(prompt, o);
        return ok('recovered');
      },
    });
    assert.equal(kills.length, 1, 'the breach killed exactly once');
    assert.ok(kills[0]!.includes('lane worker idle ceiling'), `the reason names the breach: ${kills[0]}`);
    assert.deepEqual(calls.slice(0, 5), ['onStart', 'prepare:fresh', 'onRetry', 'prepare:fresh', 'onDone'],
      'the killed run flows through the EXISTING 2-attempt ladder, not a bespoke path');
    const rec = await getThread(KEY, id);
    assert.equal(rec?.status, 'done');
    assert.equal(rec?.attempts, 1, 'the breach counts as attempt 1 of the ladder');
    assert.ok(rec?.lastError?.includes('lane worker idle ceiling'), `lastError names the breach: ${rec?.lastError}`);
  });

  // CA3 (pin c): env=0 DISABLES the ceiling — the executor leaves the
  // dispatch options untouched (no onCeilingArm injected) and a run that
  // outlives any plausible timer is never killed.

  it('CA3: env=0 disables the ceiling (no arming, no timer)', async () => {
    process.env[CEILING_ENV] = '0';
    const id = await newRecord();
    const calls: string[] = [];
    const infos: Record<string, unknown> = {};
    const kills: string[] = [];
    await executeLaneThread({
      key: KEY,
      thread: (await getThread(KEY, id))!,
      adapter: pwaAdapter(calls, infos),
      dispatch: async (_prompt, o) => {
        assert.equal((o as RunOptions & { onCeilingArm?: unknown }).onCeilingArm, undefined,
          'a disabled ceiling injects no onCeilingArm (red when the arming ignores the 0)');
        await new Promise((r) => setTimeout(r, 150));
        return ok('slow-but-fine');
      },
    });
    const rec = await getThread(KEY, id);
    assert.equal(rec?.status, 'done');
    assert.equal(kills.length, 0, 'a disabled ceiling never kills');
  });

  // CA4: the latest failover hop's handle wins (the RunOptions contract) —
  // the breach kills through hop 2's handle, never hop 1's.

  it('CA4: a second hop re-arms and the LATEST kill handle wins the breach', async () => {
    process.env[CEILING_ENV] = '80';
    const id = await newRecord();
    const calls: string[] = [];
    const infos: Record<string, unknown> = {};
    const kills: string[] = [];
    await executeLaneThread({
      key: KEY,
      thread: (await getThread(KEY, id))!,
      adapter: pwaAdapter(calls, infos),
      dispatch: async (prompt, o) => workerExecStub(kills, { hops: 2 })(prompt, o),
    });
    assert.equal(kills.length, 2, 'one breach per ladder attempt (both attempts hang and are ceiled)');
    for (const k of kills) {
      assert.ok(k.startsWith('hop-1|'), `the LATEST hop's handle wins the breach, got: ${k}`);
      assert.ok(k.includes('lane worker idle ceiling'), `the reason names the breach: ${k}`);
    }
    const rec = await getThread(KEY, id);
    assert.equal(rec?.status, 'failed', 'two ceiling breaches (one per attempt) exhaust the ladder');
    assert.equal(rec?.attempts, 2);
  });

  // CA5 (fail-open doctrine): an arming error warns and DISABLES the ceiling
  // for that dispatch — the dispatch proceeds and is never killed.

  it('CA5: a throwing prior armer fails open — the ceiling disables, dispatching survives', async () => {
    process.env[CEILING_ENV] = '60';
    const id = await newRecord();
    const calls: string[] = [];
    const infos: Record<string, unknown> = {};
    const kills: string[] = [];
    await executeLaneThread({
      key: KEY,
      thread: (await getThread(KEY, id))!,
      adapter: pwaAdapter(calls, infos, {
        prepareDispatch: async (input) => {
          calls.push(`prepare:${input.mode}`);
          return {
            prompt: 'p',
            options: {
              resource: input.resource,
              isCancelled: input.isCancelled,
              // A prior armer (none exists on the real pwa path today) that
              // throws must neuter the ceiling, not break the dispatch.
              onCeilingArm: () => { throw new Error('prior armer exploded'); },
            } as RunOptions,
          };
        },
      }),
      dispatch: async (_prompt, o) => {
        assert.equal(typeof (o as RunOptions & { onCeilingArm?: unknown }).onCeilingArm, 'function',
          'the chaining wrapper is still installed');
        // Outlives the 60ms ceiling: had the ceiling survived the arming
        // error, the kill would fire here and `kills` would record it.
        await new Promise((r) => setTimeout(r, 250));
        return ok('survived');
      },
    });
    const rec = await getThread(KEY, id);
    assert.equal(rec?.status, 'done', 'the dispatch completes despite the arming failure');
    assert.equal(kills.length, 0, 'the failed arming disabled the ceiling (no kill)');
  });

  // CA6: telegram resources are untouched — the bot lane watchdog ceilings
  // its own dispatches with per-class hints this core must not undercut.

  it('CA6: a topic- resource dispatch gets NO ceiling (telegram unchanged)', async () => {
    process.env[CEILING_ENV] = '60';
    const id = await newRecord();
    const calls: string[] = [];
    const infos: Record<string, unknown> = {};
    await executeLaneThread({
      key: KEY,
      thread: (await getThread(KEY, id))!,
      adapter: pwaAdapter(calls, infos, { resourceFor: (n) => `topic-k-th${n}` }),
      dispatch: async (_prompt, o) => {
        assert.equal((o as RunOptions & { onCeilingArm?: unknown }).onCeilingArm, undefined,
          'no ceiling on telegram resources');
        await new Promise((r) => setTimeout(r, 150));
        return ok('untouched');
      },
    });
    const rec = await getThread(KEY, id);
    assert.equal(rec?.status, 'done');
  });
});
