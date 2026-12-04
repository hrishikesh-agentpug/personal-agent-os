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
import type { LaneThreadAdapter, LaneDispatchRun } from '../src/lib/lane-engine/executor.js';
import { paHome } from '../src/paths.js';
import { observeHopEnv } from '../src/lib/lane-engine/close-resume.js';
import {
  THREAD_ACTIVITY_THROTTLE_MS,
  createThread,
  getThread,
  _clearThreadsForTest,
  _resetThreadStoreConfigForTest,
  _setStoreDirForTest,
} from '../src/lib/lane-engine/thread-store.js';
import type { RunOptions, WorkerConfig } from '../src/types.js';

// Lane worker heartbeat channel (2026-11-26, B4): the dispatch's worker tee
// path rides to the worker as PA_LANE_HEARTBEAT_FILE through RunOptions.getEnv,
// NEVER options.env and NEVER a dispatch timeout. worker-exec merges getEnv
// into the child env AFTER runWithFailover's secret filtering (the
// PA_WORKER_CLI channel), and hard max consults the file's mtime before
// killing a run past its wall clock — so the lane's tee keeps a silent
// streaming worker alive (operator ruling 2026-11-26: the one hour limit is
// indefinitely extendable on signs of life; hard max is no longer a fixed
// cap). The 12 h absolute backstop B1 pinned here is GONE: the lane never
// touches dispatchOptions.timeout — the idle ceiling is the liveness guard,
// and hard max extends itself on signs of life.
//
// Why NOT options.env (B2's finding, kept): runWithFailover does
// `const allSecrets = options.env || await loadSecrets()` — a truthy env
// disables secret loading entirely — and then filterSecretsForWorker drops
// every non-allowlisted key, so an env-carried heartbeat never reached an
// allowlisted worker child anyway. HB1 pins the seam shape (getEnv carries
// the tee, env and timeout stay untouched); HB2 pins composition with the
// close-resume hop observer (a LATER getEnv wrapper must pass the key
// through, every failover hop); HB3 pins topic- resources get nothing.

const KEY = '-1001234567890_7001';
const CEILING_ENV = 'PA_PWA_LANE_WORKER_CEILING_MS';

function adapter(resource: string, contextId?: string, over?: Partial<LaneThreadAdapter>): LaneThreadAdapter {
  return {
    logModule: 'channel-engine',
    resourceFor: () => resource,
    onStart: async () => {},
    prepareDispatch: async (input) => ({
      prompt: 'p',
      options: {
        resource: input.resource,
        isCancelled: input.isCancelled,
        ...(contextId !== undefined ? { contextId } : {}),
      } as RunOptions,
    }),
    parseOutput: (o) => ({ cleaned: o, meta: null, premature: false }),
    emptyOutputIsFailure: false,
    onParked: async () => {},
    onRetry: async () => {},
    onFailed: async () => {},
    captureSession: async () => undefined,
    onDone: async () => {},
    fire: () => {},
    claimOptions: () => ({}),
    canClaim: () => true,
    releaseReservationsOnTerminal: false,
    ...over,
  };
}

const ok = (output: string): LaneDispatchRun => ({ worker: 'wa', result: { success: true, output, exitCode: 0 } });

const anyWorker: WorkerConfig = { name: 'wa', command: 'wa', args: [], check: 'echo ok', rate_limit_patterns: [], priority: 1, check_timeout: 5 };

describe('lane heartbeat env channel (pwa arm)', () => {
  let home: string;

  beforeEach(() => {
    home = mkdtempSync(join(tmpdir(), 'lane-heartbeat-env-'));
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

  // HB1: a pwa- dispatch carries the tee as PA_LANE_HEARTBEAT_FILE through
  // getEnv only — dispatchOptions.timeout stays the caller's (undefined) and
  // dispatchOptions.env stays untouched (hard max is no longer a fixed cap;
  // the lane must never widen a worker's wall clock).
  it('HB1: pwa- dispatch carries the tee via getEnv; timeout and env stay untouched', async () => {
    const id = await newRecord();
    const seen: Array<Partial<RunOptions>> = [];
    await executeLaneThread({
      key: KEY,
      thread: (await getThread(KEY, id))!,
      adapter: adapter(`pwa-${KEY}-th1`, 'ctx-hb1'),
      dispatch: async (_prompt, o) => {
        seen.push({ timeout: o.timeout, env: o.env, getEnv: o.getEnv });
        return ok('answer');
      },
    });
    const tee = join(paHome(), 'logs', 'worker-tee', 'ctx-hb1.out');
    assert.equal(seen.length, 1, 'exactly one dispatch reached the seam');
    assert.equal(seen[0]!.timeout, undefined, 'the lane must NOT set a dispatch timeout (red when a wall-clock backstop returns)');
    assert.equal(seen[0]!.env, undefined, 'dispatchOptions.env must stay undefined when the caller set none (red when the heartbeat rides env — runWithFailover would skip secret loading)');
    assert.equal(seen[0]!.getEnv?.(anyWorker)?.PA_LANE_HEARTBEAT_FILE, tee,
      'the tee path rides getEnv as PA_LANE_HEARTBEAT_FILE (red when the heartbeat cannot reach the child)');
  });

  // HB2: the key survives a LATER getEnv wrapper — the close-resume hop
  // observer wraps the dispatch's getEnv per failover hop; the heartbeat key
  // must pass through every such wrap unchanged.
  it('HB2: the heartbeat key survives the close-resume hop-observer getEnv wrap', async () => {
    const id = await newRecord();
    let capturedGetEnv: RunOptions['getEnv'];
    await executeLaneThread({
      key: KEY,
      thread: (await getThread(KEY, id))!,
      adapter: adapter(`pwa-${KEY}-th1`, 'ctx-hb2'),
      dispatch: async (_prompt, o) => {
        capturedGetEnv = o.getEnv;
        return ok('answer');
      },
    });
    const tee = join(paHome(), 'logs', 'worker-tee', 'ctx-hb2.out');
    const observed = observeHopEnv(KEY, id, capturedGetEnv);
    assert.ok(observed, 'the hop observer must receive the dispatch getEnv');
    assert.equal(observed?.(anyWorker)?.PA_LANE_HEARTBEAT_FILE, tee,
      'a later getEnv wrapper capturing this one as its inner must pass the heartbeat key through');
  });

  // HB3: telegram (topic-) resources get nothing — the bot lane watchdog
  // ceilings its own dispatches and this core must not touch them.
  it('HB3: a topic- resource gets no heartbeat key, no timeout, no env', async () => {
    const id = await newRecord();
    await executeLaneThread({
      key: KEY,
      thread: (await getThread(KEY, id))!,
      adapter: adapter(`topic-${KEY}-th1`, 'ctx-hb3'),
      dispatch: async (_prompt, o) => {
        assert.equal(o.timeout, undefined, 'no timeout on telegram resources');
        assert.equal(o.env, undefined, 'env untouched on telegram resources');
        assert.equal(o.getEnv?.(anyWorker)?.PA_LANE_HEARTBEAT_FILE, undefined,
          'no heartbeat key on telegram resources');
        return ok('untouched');
      },
    });
  });
});
