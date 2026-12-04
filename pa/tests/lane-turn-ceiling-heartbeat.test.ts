/**
 * WP1 (2026-11-25, ceiling-heartbeat): the PWA lane worker-run ceiling must
 * NOT kill a run that is still heartbeating. Operator ruling: the ceiling is
 * an IDLE timeout measured from the run's LAST heartbeat — the worker tee
 * file's (`<paHome>/logs/worker-tee/<contextId>.out`) mtime — not from
 * dispatch start. Incident vi-7c448f6c0f2b (2026-11-24): the run posted
 * progress steadily and was still killed at the 45-min wall
 * ("lane worker ceiling breach - killed after 2700000ms"). The ceiling exists
 * only to end alive-but-HUNG (silent) runs: a run whose tee file is still
 * growing must never be touched; the kill lands exactly ceilingMs after the
 * last heartbeat.
 *
 * These tests drive the REAL executeLaneThread over a dispatch stub that
 * plays worker-exec's role at the RunOptions.onCeilingArm seam (the same
 * lane-ceiling-dispatch-wiring technique as the framework's
 * lane-turn-ceiling.test.ts, on which this file is modeled) and writes the
 * tee file the way every worker CLI's tee does — appending on every output
 * chunk.
 *
 * Can-fail: pre-implementation, HB1 is RED (a heartbeating run is killed at
 * the first fire) and HB2 is RED (the kill lands while the run is still
 * writing, and the reason names the wall, not the silence). HB3 pins the
 * unchanged never-heartbeated behaviour, green both before and after.
 */
import { describe, it, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { appendFileSync, mkdirSync, mkdtempSync, rmSync } from 'node:fs';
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

const KEY = '-1001234567890_7001';
const CEILING_ENV = 'PA_PWA_LANE_WORKER_CEILING_MS';

type KillFn = (reason: string) => void;

/** Timing + kill ledger shared between the stub and the assertions. */
interface HbTrace {
  dispatchStartMs: number;
  lastWriteAtMs: number;
  writes: number;
  kills: Array<{ atMs: number; reason: string }>;
}

/** Dispatch stub: plays worker-exec — arms the executor's onCeilingArm with a
 *  kill handle, appends to the tee file every `everyMs` for `heartbeatMs`
 *  (the run's heartbeat), then either settles success (settleAfterHeartbeat)
 *  or pends silent until the kill. A REF'D safety timer resolves success so a
 *  missing kill FAILS the assertion instead of hanging the test (in
 *  production the worker child holds the event loop; the stub must too). */
function workerExecStub(trace: HbTrace, teePath: string, opts: {
  heartbeatMs: number;
  everyMs?: number;
  settleAfterHeartbeat?: boolean;
  safetyMs?: number;
}): (prompt: string, o: RunOptions) => Promise<LaneDispatchRun> {
  const everyMs = opts.everyMs ?? 30;
  const settleAfterHeartbeat = opts.settleAfterHeartbeat ?? false;
  const safetyMs = opts.safetyMs ?? 3000;
  return (_prompt, o) => new Promise<LaneDispatchRun>((resolve) => {
    let settled = false;
    const settle = (run: LaneDispatchRun): void => {
      if (settled) return;
      settled = true;
      if (hbTimer !== undefined) clearInterval(hbTimer);
      resolve(run);
    };
    const arm = (o as RunOptions & { onCeilingArm?: (kill: KillFn, info: { worker: string }) => void }).onCeilingArm;
    arm?.((reason) => {
      trace.kills.push({ atMs: Date.now() - trace.dispatchStartMs, reason });
      settle({ worker: 'wa', result: { success: false, output: '', error: reason, exitCode: 124 } });
    }, { worker: 'hop-0' });
    // Heartbeat: the tee file grows on every worker output chunk.
    let hbTimer: NodeJS.Timeout | undefined;
    if (opts.heartbeatMs > 0) {
      const startedAt = Date.now();
      hbTimer = setInterval(() => {
        appendFileSync(teePath, `hb ${Date.now()}\n`);
        trace.lastWriteAtMs = Date.now();
        trace.writes++;
        if (Date.now() - startedAt >= opts.heartbeatMs) {
          clearInterval(hbTimer);
          hbTimer = undefined;
          if (settleAfterHeartbeat) settle({ worker: 'wa', result: { success: true, output: 'hb-done', exitCode: 0 } });
        }
      }, everyMs);
    }
    setTimeout(() => settle({ worker: 'wa', result: { success: true, output: 'safety-success', exitCode: 0 } }), safetyMs);
  });
}

function pwaAdapter(calls: string[]): LaneThreadAdapter {
  return {
    logModule: 'channel-engine',
    resourceFor: (n) => `pwa-k-th${n}`,
    onStart: async () => { calls.push('onStart'); },
    prepareDispatch: async (input) => {
      calls.push(`prepare:${input.mode}`);
      // contextId names this dispatch's worker tee file — the heartbeat.
      return { prompt: 'p', options: { resource: input.resource, isCancelled: input.isCancelled, contextId: 'ctx-hb' } as RunOptions };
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
  };
}

const ok = (output: string): LaneDispatchRun => ({ worker: 'wa', result: { success: true, output, exitCode: 0 } });

describe('lane turn worker-run ceiling (idle from last heartbeat)', () => {
  let home: string;
  let teePath: string;

  beforeEach(() => {
    home = mkdtempSync(join(tmpdir(), 'lane-turn-ceiling-hb-'));
    process.env.PA_HOME = join(home, 'pa-home');
    mkdirSync(join(home, 'pa-home', 'logs', 'worker-tee'), { recursive: true });
    teePath = join(home, 'pa-home', 'logs', 'worker-tee', 'ctx-hb.out');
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
    const created = await createThread(KEY, { title: 't-hb', goal: 'heartbeat goal', workdir: home });
    assert.ok(created.ok, `createThread failed: ${created.ok ? '' : created.reason}`);
    return created.ok ? created.thread.id : '';
  }

  // HB1 (the incident): a run that heartbeats for 5x the ceiling (1000 ms of
  // writes under a 200 ms ceiling) is NEVER killed — onDone reached, zero
  // kills. RED pre-implementation (killed at the first fire).
  it('HB1: a continuously heartbeating run outlives the ceiling untouched', async () => {
    process.env[CEILING_ENV] = '200';
    const id = await newRecord();
    const calls: string[] = [];
    const trace: HbTrace = { dispatchStartMs: Date.now(), lastWriteAtMs: 0, writes: 0, kills: [] };
    let n = 0;
    await executeLaneThread({
      key: KEY,
      thread: (await getThread(KEY, id))!,
      adapter: pwaAdapter(calls),
      dispatch: async (_prompt, o) => {
        n++;
        if (n === 1) return workerExecStub(trace, teePath, { heartbeatMs: 1000, settleAfterHeartbeat: true })(_prompt, o);
        return ok('recovered');
      },
    } satisfies ExecuteLaneThreadArgs);
    assert.equal(trace.kills.length, 0,
      `a heartbeating run is never killed by the ceiling, got: ${JSON.stringify(trace.kills)}`);
    assert.ok(trace.writes > 20, `the stub actually heartbeated (writes=${trace.writes})`);
    assert.ok(calls.includes('onDone'), 'the heartbeating run completes: onDone reached');
  });

  // HB2 (the kill semantics): after the heartbeat stops (400 ms of writes,
  // then silence) the kill lands exactly ceilingMs after the LAST WRITE —
  // one kill, reason names the silence and the env knob, timed off the last
  // heartbeat, never off dispatch start.
  it('HB2: after the heartbeat stops, the kill lands ceilingMs after the last write with the idle reason', async () => {
    process.env[CEILING_ENV] = '200';
    const id = await newRecord();
    const calls: string[] = [];
    const trace: HbTrace = { dispatchStartMs: 0, lastWriteAtMs: 0, writes: 0, kills: [] };
    let n = 0;
    trace.dispatchStartMs = Date.now();
    await executeLaneThread({
      key: KEY,
      thread: (await getThread(KEY, id))!,
      adapter: pwaAdapter(calls),
      dispatch: async (_prompt, o) => {
        n++;
        if (n === 1) return workerExecStub(trace, teePath, { heartbeatMs: 400, settleAfterHeartbeat: false })(_prompt, o);
        return ok('recovered');
      },
    } satisfies ExecuteLaneThreadArgs);
    assert.equal(trace.kills.length, 1, `exactly one kill, got: ${JSON.stringify(trace.kills)}`);
    const kill = trace.kills[0]!;
    assert.ok(kill.reason.includes('no output for 200ms'), `the reason names the silence: ${kill.reason}`);
    assert.ok(kill.reason.includes('PA_PWA_LANE_WORKER_CEILING_MS'), `the reason names the knob: ${kill.reason}`);
    const idleMs = kill.atMs - (trace.lastWriteAtMs - trace.dispatchStartMs);
    assert.ok(idleMs >= 180, `the kill waited for the LAST heartbeat (${idleMs}ms after the last write)`);
    assert.ok(kill.atMs < 2000, `the kill is idle-measured, not wall-measured from dispatch start (${kill.atMs}ms > 2x writes window)`);
    assert.ok(trace.writes > 5, `the stub actually heartbeated before going silent (writes=${trace.writes})`);
  });

  // HB3 (unchanged behaviour pin): no tee file at all = never heartbeated =
  // killed at the FIRST fire (~ceilingMs after dispatch start).
  it('HB3: no heartbeat file at all is killed at the first fire', async () => {
    process.env[CEILING_ENV] = '200';
    const id = await newRecord();
    const calls: string[] = [];
    const trace: HbTrace = { dispatchStartMs: 0, lastWriteAtMs: 0, writes: 0, kills: [] };
    let n = 0;
    trace.dispatchStartMs = Date.now();
    await executeLaneThread({
      key: KEY,
      thread: (await getThread(KEY, id))!,
      adapter: pwaAdapter(calls),
      dispatch: async (_prompt, o) => {
        n++;
        if (n === 1) return workerExecStub(trace, teePath, { heartbeatMs: 0 })(_prompt, o);
        return ok('recovered');
      },
    } satisfies ExecuteLaneThreadArgs);
    assert.equal(trace.kills.length, 1, `exactly one kill, got: ${JSON.stringify(trace.kills)}`);
    assert.ok(killReason(trace).includes('PA_PWA_LANE_WORKER_CEILING_MS'), 'the reason names the knob');
    assert.ok(trace.kills[0]!.atMs < 1000, `the kill fired at the first fire (~200ms), got ${trace.kills[0]!.atMs}ms`);
  });
});

function killReason(trace: HbTrace): string {
  return trace.kills[0]?.reason ?? '';
}
