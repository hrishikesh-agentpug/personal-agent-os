// Operational switch kept on purpose (operator 2026-12-01): PA_MODEL_CONCURRENCY. Only rollout safety switches are retired.
import './test-env-guard.js';
import { describe, it, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { writeFile, mkdir, rm } from 'fs/promises';
import { join } from 'path';
import { tmpdir } from 'os';
import { createTempPaHome, createTempConfig, createTempSecrets, cleanup } from './helpers.js';
import { flushLog } from '../src/lib/log.js';
import { runWithFailover } from '../src/workers.js';
import {
  executeLaneThread,
  _resetThreadInterruptsForTest,
  _setActivityPumpIntervalForTest,
} from '../src/lib/lane-engine/executor.js';
import type { LaneThreadAdapter } from '../src/lib/lane-engine/executor.js';
import {
  THREAD_ACTIVITY_THROTTLE_MS,
  createThread,
  getThread,
  _clearThreadsForTest,
  _resetThreadStoreConfigForTest,
  _setStoreDirForTest,
} from '../src/lib/lane-engine/thread-store.js';
import type { CommandResult, RunOptions, WorkerConfig } from '../src/types.js';

/**
 * Model-cap busy hold (2026-11-04 fleet-recovery WP-D): a per-model
 * concurrency-cap refusal ('model-cap busy: <tag>') is RESOURCE-scoped
 * unavailability on the claimed tag, never a worker fault. runWithFailover
 * must HOLD behind the busy slot (bounded budget, 5s→30s backoff,
 * PA_MODEL_CAP_HOLD_* knobs) instead of burning a failover hop per refusal —
 * the incident flipped two voice-inbox tasks to terminal failed, one 4 seconds
 * after it posted its finished verification step. On hold-budget expiry the
 * refusal returns to the ladder as before, but stamped
 * `modelCapHoldExpired` so the lane executor PARKS the task on the revival
 * ladder instead of closing it failed while a reclaim is still pending.
 * Mirrors failover-concurrent-hold.test.ts (the DDS-C hold pin).
 */

const TAG_ROW = {
  cap: 1,
  source: 'learned' as const,
  lastRateLimitedAtMs: Date.now() - 60_000, // recent — inside the learn TTL, so cap 1 stands
  lastRaiseAtMs: null,
  successSinceDrop: 0,
  events: 3,
};

let tempDir: string;
let scriptDir: string;
let slotsDir: string;
const savedEnv: Record<string, string | undefined> = {};
const ENV_KEYS = [
  'PA_MODEL_CONCURRENCY',
  'PA_MODEL_CAP_DEFAULT',
  'PA_MODEL_CAP_WAIT_MS',
  'PA_MODEL_CAP_HOLD_MAX_MS',
  'PA_MODEL_CAP_HOLD_BACKOFF_MS',
];

beforeEach(async () => {
  for (const k of ENV_KEYS) { savedEnv[k] = process.env[k]; delete process.env[k]; }
  tempDir = await createTempPaHome();
  await createTempSecrets(tempDir, '');
  scriptDir = join(tmpdir(), `pa-test-cap-hold-scripts-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`);
  await mkdir(scriptDir, { recursive: true });
  slotsDir = join(tempDir, 'model-concurrency-slots');
  // The incident's governor state: every zclaude tag learned down to cap 1.
  await writeFile(
    join(tempDir, 'model-concurrency.json'),
    JSON.stringify({ version: 1, savedAtMs: Date.now(), groups: { 'zclaude-default': TAG_ROW } }),
    'utf8',
  );
});

afterEach(async () => {
  for (const k of ENV_KEYS) {
    if (savedEnv[k] === undefined) delete process.env[k]; else process.env[k] = savedEnv[k];
  }
  await flushLog();
  await cleanup(tempDir);
  try { await rm(scriptDir, { recursive: true, force: true }); } catch {}
});

async function writeScript(name: string, code: string): Promise<string> {
  const path = join(scriptDir, name);
  await writeFile(path, code, 'utf8');
  return path;
}

/** Hold the tag's only slot the way a live same-tag dispatch leaves it. */
async function holdSlot(tag = 'zclaude-default'): Promise<string> {
  const held = join(slotsDir, `${tag}.1`);
  await mkdir(held, { recursive: true });
  await writeFile(join(held, 'pid'), String(process.pid));
  await writeFile(join(held, 'ts'), String(Math.floor(Date.now() / 1000)));
  await writeFile(join(held, 'writer'), 'test-holder');
  return held;
}

function withHoldEnv(maxMs: number, backoffMs: number, waitMs: number): void {
  process.env.PA_MODEL_CAP_HOLD_MAX_MS = String(maxMs);
  process.env.PA_MODEL_CAP_HOLD_BACKOFF_MS = String(backoffMs);
  process.env.PA_MODEL_CAP_WAIT_MS = String(waitMs);
}

/** The hold-expiry stamp, read through an intersection so this file also
 *  compiles against the PRE-FIX dist (the can-fail RED must run, not fail on
 *  a missing field). Post-fix CommandResult carries the field natively. */
function capStamp(r: CommandResult): boolean | undefined {
  return (r as CommandResult & { modelCapHoldExpired?: boolean }).modelCapHoldExpired;
}

function makeWorker(name: string, script: string, over: Partial<WorkerConfig> = {}): WorkerConfig {
  return {
    name,
    command: 'node',
    args: [script],
    check: 'echo ok',
    priority: 1,
    rate_limit_patterns: [],
    input_mode: 'arg',
    check_timeout: 5,
    // Deterministic rate-limit classification: the session scan reads this
    // EMPTY dir, never the operator's live zclaude session state.
    state_dir: join(tempDir, `${name}-sessions`),
    ...over,
  };
}

describe('runWithFailover — model-cap busy hold (same-tag slot busy)', () => {
  it('M1 (can-fail): holds behind the busy zclaude-default slot and answers when it frees — no hop', async () => {
    // The incident shape: the tag's learned cap is 1 and another run holds the
    // slot LONGER than executeWorker's own bounded claim wait — so the dispatch
    // itself comes back refused (~700ms, PA_MODEL_CAP_WAIT_MS=200 + the 500ms
    // fast path). The slot frees ~1200ms in; the HOLD must ride it out and the
    // FIRST worker's real answer must land — no hop to w2, ever. Pre-fix the
    // refusal hops straight to w2 and this fails.
    const held = await holdSlot();
    const okScript = await writeScript('cap-ok.js', 'process.stdout.write("from zclaude after hold");');
    const backupScript = await writeScript('cap-backup.js', 'process.stdout.write("w2 must never run");');
    await createTempConfig(tempDir, [
      makeWorker('zclaude', okScript),
      makeWorker('w2', backupScript),
    ]);
    setTimeout(() => { void rm(held, { recursive: true, force: true }); }, 1200);

    withHoldEnv(15_000, 100, 200);
    const switches: string[] = [];
    const t0 = Date.now();
    const { result, worker } = await runWithFailover('follow-up question', {
      timeout: 30,
      resource: 'cap-hold-1',
      onWorkerSwitch: async (p) => { switches.push(`${p.from}->${p.to}:${p.kind}`); },
    });
    const elapsed = Date.now() - t0;

    assert.equal(result.success, true, `the held dispatch must land once the slot frees; got: ${result.error}`);
    assert.equal(worker, 'zclaude');
    assert.ok(result.output.includes('from zclaude after hold'));
    assert.deepEqual(switches, [], 'a model-cap hold is not a failover — no hop may be recorded or carded');
    assert.ok(elapsed >= 1100, `the hold must actually wait for the busy slot, not pass through instantly; took ${elapsed}ms`);
  });

  it('M2 (can-fail): budget expiry, single candidate — the refusal comes back stamped modelCapHoldExpired, bounded', async () => {
    // The slot stays held for the whole test. The hold must exhaust its budget
    // and return the refusal from zclaude only — stamped so the task layer can
    // tell "no slot free within budget" from a worker fault (the incident
    // closed the task failed on exactly this refusal).
    await holdSlot();
    const okScript = await writeScript('cap2-ok.js', 'process.stdout.write("from zclaude");');
    await createTempConfig(tempDir, [makeWorker('zclaude', okScript)]);

    withHoldEnv(600, 100, 200);
    const t0 = Date.now();
    const { result, worker } = await runWithFailover('the only question', {
      timeout: 30,
      resource: 'cap-hold-2',
    });
    const elapsed = Date.now() - t0;

    assert.equal(result.success, false);
    assert.ok(
      typeof result.error === 'string' && result.error.startsWith('model-cap busy: zclaude-default'),
      `refusal must be the model-cap busy one; got: ${result.error}`,
    );
    assert.equal(capStamp(result), true, 'hold expiry must stamp modelCapHoldExpired so the task parks instead of failing');
    assert.equal(worker, 'zclaude', 'the refusal must come from the held worker');
    assert.ok(elapsed >= 550, `the hold must wait out its budget before giving up; took ${elapsed}ms`);
    assert.ok(elapsed < 10_000, `the hold must be bounded; took ${elapsed}ms`);
  });

  it('M3: budget expiry with another candidate — the ladder proceeds after the hold gives up', async () => {
    // Contract: on expiry the refusal returns to the ladder as before — a
    // different-tag candidate CAN win, unlike the resource-scoped DDS-C hold.
    await holdSlot();
    const okScript = await writeScript('cap3-ok.js', 'process.stdout.write("from zclaude");');
    const backupScript = await writeScript('cap3-backup.js', 'process.stdout.write("w2 answered");');
    await createTempConfig(tempDir, [
      makeWorker('zclaude', okScript),
      makeWorker('w2', backupScript),
    ]);

    withHoldEnv(600, 100, 200);
    const { result, worker } = await runWithFailover('fallback question', {
      timeout: 30,
      resource: 'cap-hold-3',
    });

    assert.equal(result.success, true, 'a different-tag candidate must win after the hold expires');
    assert.equal(worker, 'w2');
    assert.ok(result.output.includes('w2 answered'));
  });

  it('M4: noFallback keeps the deterministic refusal — no hold, no wait, no stamp', async () => {
    await holdSlot();
    const okScript = await writeScript('cap4-ok.js', 'process.stdout.write("from zclaude");');
    await createTempConfig(tempDir, [makeWorker('zclaude', okScript)]);

    withHoldEnv(60_000, 100, 200);
    const t0 = Date.now();
    const { result } = await runWithFailover('single-shot question', {
      timeout: 30,
      resource: 'cap-hold-4',
      noFallback: true,
    });
    const elapsed = Date.now() - t0;

    assert.equal(result.success, false);
    assert.ok(typeof result.error === 'string' && result.error.startsWith('model-cap busy:'));
    assert.equal(capStamp(result), undefined, 'noFallback bypasses the hold — no expiry stamp');
    assert.ok(elapsed < 5_000, `noFallback must return the refusal immediately, not hold; took ${elapsed}ms`);
  });
});

describe('lane executor — a hold-expired cap refusal parks the task, never closes it failed', () => {
  const TG_KEY = '-1001234567890_5001';

  /** Thread-store seams over the SAME temp PA_HOME the producer suite uses —
   *  the executor tests run in the outer beforeEach's PA_HOME so the real
   *  runWithFailover result and the executor share one environment. */
  function withStoreSeams<T>(fn: () => Promise<T>): Promise<T> {
    _resetThreadStoreConfigForTest();
    _setStoreDirForTest(join(tempDir, 'tg'));
    _clearThreadsForTest();
    _setActivityPumpIntervalForTest(50);
    return fn().finally(() => {
      _setStoreDirForTest(undefined);
      _resetThreadStoreConfigForTest();
      _clearThreadsForTest();
      _setActivityPumpIntervalForTest(THREAD_ACTIVITY_THROTTLE_MS);
    });
  }

  function fakeAdapter(calls: string[], infos: Record<string, unknown>): LaneThreadAdapter {
    return {
      logModule: 'thread-executor',
      resourceFor: (n) => `topic-k-th${n}`,
      onStart: async (rec) => { calls.push('onStart'); infos.onStart = rec; },
      prepareDispatch: async (input) => {
        calls.push(`prepare:${input.mode}`);
        return { prompt: 'p', options: { resource: input.resource, isCancelled: input.isCancelled } as RunOptions };
      },
      parseOutput: (o) => ({ cleaned: o, meta: null, premature: false }),
      emptyOutputIsFailure: true,
      onParked: async (rec, info) => { calls.push('onParked'); infos.onParked = { rec, info }; },
      onRetry: async (rec) => { calls.push('onRetry'); infos.onRetry = rec; },
      onFailed: async (rec, info) => { calls.push('onFailed'); infos.onFailed = { rec, info }; },
      captureSession: async () => undefined,
      onDone: async (rec, info) => { calls.push('onDone'); infos.onDone = { rec, info }; },
      fire: (claimed) => { calls.push(`fire:${claimed.map((c) => c.id).join(',')}`); },
      claimOptions: () => ({}),
      canClaim: () => true,
      releaseReservationsOnTerminal: false,
    };
  }

  it('M5 (can-fail): the REAL hold-expired result from runWithFailover parks the record queued — onFailed never fires', async () => {
    // Real producer → real consumer: the result fed to the executor is the
    // actual runWithFailover return from the M2 scenario (hold expired behind
    // a busy zclaude-default slot), not a hand-built fixture. Pre-fix this
    // result carries no stamp, the executor reads it as an ordinary worker
    // fault, and the record closes failed — the incident's discarded answer.
    await withStoreSeams(async () => {
    await holdSlot();
    const okScript = await writeScript('cap5-ok.js', 'process.stdout.write("from zclaude");');
    await createTempConfig(tempDir, [makeWorker('zclaude', okScript)]);
    withHoldEnv(600, 100, 200);
    const dispatched = await runWithFailover('the only question', {
      timeout: 30,
      resource: 'cap-hold-5',
    });

    const created = await createThread(TG_KEY, { title: 't-one', goal: 'goal one', workdir: tempDir });
    assert.ok(created.ok, `createThread failed: ${created.ok ? '' : created.reason}`);
    if (!created.ok) return;
    const t1 = created.thread;
    const calls: string[] = [];
    const infos: Record<string, unknown> = {};
    await executeLaneThread({
      key: TG_KEY,
      thread: t1,
      adapter: fakeAdapter(calls, infos),
      dispatch: async () => ({ worker: dispatched.worker, result: dispatched.result as CommandResult }),
    });

    assert.deepEqual(calls, ['onStart', 'prepare:fresh', 'onParked'], 'a hold-expired refusal must park, not retry or fail');
    const rec = await getThread(TG_KEY, t1.id);
    assert.ok(rec, 'record exists');
    assert.equal(rec?.status, 'queued', 'the record must park queued — never terminal failed while a reclaim is pending');
    assert.equal(rec?.attempts, 0, 'the park path must not burn an attempt');
    assert.equal(rec?.unavailableParks, 1, 'the park rides the same revival ladder as a workers wall');
    const parkedMs = rec?.parkedUntil ? Date.parse(rec.parkedUntil) : NaN;
    assert.ok(Number.isFinite(parkedMs) && parkedMs > Date.now(), 'parkedUntil is a future ISO stamp');
    const lastError = rec?.lastError ?? '';
    assert.ok(!/model-cap/i.test(lastError), `the parked reason is plain register, no machinery token; got: ${lastError}`);
    assert.ok(lastError.includes('busy'), `the parked reason names the busy slot in plain words; got: ${lastError}`);
    });
  });

  it('M6: a plain worker fault still closes the record failed — the discriminator discriminates', async () => {
    // Known-bad control for M5: the same executor on an ordinary worker fault
    // (no stamp) must still take the failure path. If this ever matched M5's
    // park, the park condition would be inert.
    await withStoreSeams(async () => {
    const created = await createThread(TG_KEY, { title: 't-two', goal: 'goal two', workdir: tempDir });
    assert.ok(created.ok, `createThread failed: ${created.ok ? '' : created.reason}`);
    if (!created.ok) return;
    const t1 = created.thread;
    const calls: string[] = [];
    const infos: Record<string, unknown> = {};
    await executeLaneThread({
      key: TG_KEY,
      thread: t1,
      adapter: fakeAdapter(calls, infos),
      dispatch: async () => ({
        worker: 'wa',
        result: { success: false, output: '', error: 'model-cap busy: wa-default', exitCode: -1 },
      }),
    });

    assert.ok(calls.includes('onFailed'), 'an unstamped refusal is a worker fault: the record fails');
    assert.ok(!calls.includes('onParked'), 'no park may fire for an unstamped refusal');
    const rec = await getThread(TG_KEY, t1.id);
    assert.equal(rec?.status, 'failed');
    });
  });
});
