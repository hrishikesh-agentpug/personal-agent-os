// WP-C2a - the rung-2 judge's WORKER side (unified-routing-brain phase C,
// SPEC §4.2). Pins: the machine-wide judge slots (J7), the judge-worker pick
// matrix (J8), the single bounded dispatch's option bag (J9), the default
// neutral cwd (J9r), and the §2.3 duplication guard (J10r) that keeps C1's two
// literal copies of the judge defaults equal to the constants owned HERE.
//
// Every case stubs `executeWorkerFn`; the one real spawn lives in C2b's J10.

import { describe, it, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  acquireJudgeSlot,
  pickJudgeWorker,
  runJudgeWorker,
  DEFAULT_JUDGE_TIMEOUT_MS,
  DEFAULT_JUDGE_MAX_CONCURRENT,
  JUDGE_MAX_CONCURRENT_CAP,
} from '../src/lib/model-router/judge-run.js';
import type { FloorHealth, FloorPick } from '../src/lib/model-router/floor.js';
import type { RunJudgeWorkerDeps } from '../src/lib/model-router/judge-run.js';
import { parseModelRouter } from '../src/config.js';
import { readVoiceInboxRoutingFileConfig } from '../src/lib/voice-inbox-routing-config.js';
import { createTempPaHome, cleanup } from './helpers.js';
import type {
  CommandResult,
  JudgeFallbackConfig,
  ModelRouterPolicyRow,
  RunOptions,
  WorkerConfig,
} from '../src/types.js';

process.env.PA_NOTIFY_DISABLED = '1';

const JUDGE: JudgeFallbackConfig = { timeout_ms: 90_000, max_concurrent: 2 };

function row(worker: string, max_tier: ModelRouterPolicyRow['max_tier'], max_score: ModelRouterPolicyRow['max_score'], model?: string): ModelRouterPolicyRow {
  return { worker, ...(model ? { model } : {}), max_tier, max_score };
}

function healthy(): FloorHealth {
  return { isCoolingDown: false, consecutiveFailures: 0 };
}

function healthOf(entries: Record<string, FloorHealth>): Map<string, FloorHealth> {
  return new Map(Object.entries(entries));
}

const TABLE: ModelRouterPolicyRow[] = [
  row('wa', 'quick_lookup', 2),
  row('wb', 'standard', 3, 'mb'),
  row('wc', 'rich_toolchain', 5),
];
const WORKERS = [{ name: 'wa', manual_only: true }, { name: 'wb' }, { name: 'wc' }];
const ALL_HEALTHY = healthOf({ wa: healthy(), wb: healthy(), wc: healthy() });

describe('J7 - acquireJudgeSlot (machine-wide judge slots)', () => {
  it('takes the first FREE slot, and release() hands back the contextId acquire got', async () => {
    const acquired: { resource: string; agent: string; contextId: string; timeoutMs: number }[] = [];
    const released: unknown[][] = [];
    const slot = await acquireJudgeSlot(2, {
      acquireFn: async (resource, agent, _pid, timeoutMs, contextId) => {
        acquired.push({ resource, agent, contextId, timeoutMs });
        return resource !== 'routing-judge-slot-1';
      },
      releaseFn: async (...args) => {
        released.push(args);
      },
    });

    assert.ok(slot, 'slot 2 is free, so a slot is handed out');
    assert.equal(slot!.index, 2);
    assert.deepEqual(acquired.map((a) => a.resource), ['routing-judge-slot-1', 'routing-judge-slot-2']);
    assert.notEqual(
      acquired[1].contextId,
      acquired[0].contextId,
      'every slot attempt mints its OWN contextId: blackboard ALLOWS same PID + same contextId as nested re-entrancy (blackboard.ts:290-296), so a contextId hoisted out of the loop would let two in-process judges both win slot 1 (SPEC F9)',
    );
    assert.equal(acquired[0].agent, 'routing-judge');
    assert.equal(acquired[0].timeoutMs, 0, 'try-once: the judge never waits for a slot');

    await slot!.release();
    assert.equal(released.length, 1);
    const [resource, agent, contextId, opts] = released[0] as [string, string, string, { pid: number }];
    assert.equal(resource, 'routing-judge-slot-2');
    assert.equal(agent, 'routing-judge');
    assert.equal(contextId, acquired[1].contextId, 'the release must carry the SAME contextId the acquire used');
    assert.deepEqual(opts, { pid: process.pid });
  });

  it('every slot held -> null (the ladder falls to rung 3, it never queues)', async () => {
    const slot = await acquireJudgeSlot(2, {
      acquireFn: async () => false,
      releaseFn: async () => {},
    });
    assert.equal(slot, null);
  });

  it('maxConcurrent above the cap is clamped to JUDGE_MAX_CONCURRENT_CAP slots', async () => {
    const tried: string[] = [];
    const slot = await acquireJudgeSlot(99, {
      acquireFn: async (resource) => {
        tried.push(resource);
        return false;
      },
      releaseFn: async () => {},
    });
    assert.equal(slot, null);
    assert.equal(JUDGE_MAX_CONCURRENT_CAP, 8);
    assert.deepEqual(
      tried,
      Array.from({ length: 8 }, (_, i) => `routing-judge-slot-${i + 1}`),
      'slots 1..8 only - a fat-fingered 99 must not create 99 blackboard resources',
    );
  });

  it('a non-finite maxConcurrent falls back to the pinned default', async () => {
    const tried: string[] = [];
    const slot = await acquireJudgeSlot(Number.NaN, {
      acquireFn: async (resource) => {
        tried.push(resource);
        return false;
      },
      releaseFn: async () => {},
    });
    assert.equal(slot, null);
    assert.equal(tried.length, DEFAULT_JUDGE_MAX_CONCURRENT);
  });

  it('an acquire that throws is treated as a busy slot, never a crash', async () => {
    const slot = await acquireJudgeSlot(1, {
      acquireFn: async () => {
        throw new Error('blackboard unavailable');
      },
      releaseFn: async () => {},
    });
    assert.equal(slot, null);
  });
});

describe('J8 - pickJudgeWorker (pin, else the rung-3 floor pick)', () => {
  it('no pin: the floor pick, so wa (manual_only) is skipped and wb carries its model', () => {
    assert.deepEqual(pickJudgeWorker({ judge: JUDGE, table: TABLE, workers: WORKERS, health: ALL_HEALTHY }), {
      worker: 'wb',
      model: 'mb',
    });
  });

  it('a healthy pin wins over the floor pick, even when the floor has a model', () => {
    assert.deepEqual(
      pickJudgeWorker({ judge: { ...JUDGE, worker: 'wc' }, table: TABLE, workers: WORKERS, health: ALL_HEALTHY }),
      { worker: 'wc' },
    );
  });

  it('a manual_only pin is ALLOWED - naming it is the explicit choice', () => {
    assert.deepEqual(
      pickJudgeWorker({ judge: { ...JUDGE, worker: 'wa' }, table: TABLE, workers: WORKERS, health: ALL_HEALTHY }),
      { worker: 'wa' },
    );
  });

  it('a cooling pin falls back to the floor pick', () => {
    const health = healthOf({ wa: healthy(), wb: healthy(), wc: { isCoolingDown: true, consecutiveFailures: 0 } });
    assert.deepEqual(pickJudgeWorker({ judge: { ...JUDGE, worker: 'wc' }, table: TABLE, workers: WORKERS, health }), {
      worker: 'wb',
      model: 'mb',
    });
  });

  it('a pin with consecutive failures falls back to the floor pick', () => {
    const health = healthOf({ wa: healthy(), wb: healthy(), wc: { isCoolingDown: false, consecutiveFailures: 2 } });
    assert.deepEqual(pickJudgeWorker({ judge: { ...JUDGE, worker: 'wc' }, table: TABLE, workers: WORKERS, health }), {
      worker: 'wb',
      model: 'mb',
    });
  });

  it('a banned pin falls back to the floor pick', () => {
    assert.deepEqual(
      pickJudgeWorker({
        judge: { ...JUDGE, worker: 'wc' },
        table: TABLE,
        workers: WORKERS,
        health: ALL_HEALTHY,
        banned: new Set(['wc']),
      }),
      { worker: 'wb', model: 'mb' },
    );
  });

  it('a pin naming an UNCONFIGURED worker falls back to the floor pick', () => {
    assert.deepEqual(
      pickJudgeWorker({ judge: { ...JUDGE, worker: 'zz' }, table: TABLE, workers: WORKERS, health: ALL_HEALTHY }),
      { worker: 'wb', model: 'mb' },
    );
  });

  it('a pin with no health entry at all is unknown = ineligible (the floor rule)', () => {
    const health = healthOf({ wa: healthy(), wb: healthy() });
    assert.deepEqual(pickJudgeWorker({ judge: { ...JUDGE, worker: 'wc' }, table: TABLE, workers: WORKERS, health }), {
      worker: 'wb',
      model: 'mb',
    });
  });

  it('a worker on TWO table rows takes the FIRST row\'s model, exactly like floorChain\'s dedupe', () => {
    const table = [...TABLE, row('wc', 'rich_toolchain', 5, 'mc')];
    assert.deepEqual(
      pickJudgeWorker({ judge: { ...JUDGE, worker: 'wc' }, table, workers: WORKERS, health: ALL_HEALTHY }),
      { worker: 'wc' },
      'the first row for the pinned worker wins - a last-row or findLast read would carry mc',
    );
    const firstHasModel = [row('wc', 'rich_toolchain', 5, 'm-first'), ...TABLE];
    assert.deepEqual(
      pickJudgeWorker({ judge: { ...JUDGE, worker: 'wc' }, table: firstHasModel, workers: WORKERS, health: ALL_HEALTHY }),
      { worker: 'wc', model: 'm-first' },
    );
  });
});

const WB: WorkerConfig = {
  name: 'wb',
  command: 'wb',
  args: [],
  check: 'wb --version',
  rate_limit_patterns: [],
  priority: 1,
  tunables: { model: { args: ['--model', '{value}'] } },
} as WorkerConfig;

interface JudgeDispatch {
  worker: WorkerConfig;
  prompt: string;
  options: RunOptions;
}

function makeDeps(result: Partial<CommandResult>, judgeCwd?: string): { deps: Record<string, unknown>; calls: JudgeDispatch[] } {
  const calls: JudgeDispatch[] = [];
  const deps: Record<string, unknown> = {
    loadConfigFn: async () => ({ workers: [WB] }),
    loadSecretsFn: async () => ({}),
    filterSecretsFn: (all: Record<string, string>) => all,
    executeWorkerFn: async (worker: WorkerConfig, prompt: string, options: RunOptions) => {
      calls.push({ worker, prompt, options });
      return { success: true, output: 'X', exitCode: 0, ...result } as CommandResult;
    },
    ...(judgeCwd ? { judgeCwd } : {}),
  };
  return { deps, calls };
}

describe('J9 - runJudgeWorker (the single bounded dispatch)', () => {
  let home = '';
  beforeEach(() => {
    home = mkdtempSync(join(tmpdir(), 'pa-judge-run-'));
  });
  afterEach(() => {
    try {
      rmSync(home, { recursive: true, force: true });
    } catch {
      /* scratch */
    }
  });

  it('the option bag is exactly the judge envelope', async () => {
    const judgeCwd = join(home, 'judge-cwd');
    const { deps, calls } = makeDeps({}, judgeCwd);
    const pick: FloorPick = { worker: 'wb', model: 'mb' };
    const result = await runJudgeWorker(pick, 'P', 90_000, 2, deps);

    assert.equal(calls.length, 1);
    const { worker, prompt, options } = calls[0];
    assert.equal(worker.name, 'wb');
    assert.equal(prompt, 'P');
    assert.equal(options.resource, 'routing-judge-2', 'one lock per judge slot, never the pool');
    assert.equal(options.timeout, 90, 'timeout_ms is SECONDS on the dispatch');
    assert.equal(options.idleTimeout, 90);
    assert.equal(options.cwd, judgeCwd);
    assert.deepEqual(options.stripArgs, ['--append-system-prompt-file']);
    assert.equal(options.suppressExitAlert, true, 'a judge failure pages nothing');
    assert.equal(options.slotPriority, 'routing');
    assert.deepEqual(options.extraArgs, ['--model', 'mb'], 'the pick\'s model rides the hop');
    assert.deepEqual(result, { ok: true, output: 'X' });
  });

  it('a blank reply is ok:false - the ladder reads it as no judgment', async () => {
    const { deps } = makeDeps({ output: '  ' }, join(home, 'cwd-blank'));
    const result = await runJudgeWorker({ worker: 'wb', model: 'mb' }, 'P', 90_000, 1, deps);
    assert.equal(result.ok, false);
    assert.equal(result.output, '  ');
  });

  it('a pick naming a worker absent from config NEVER spawns', async () => {
    const { deps, calls } = makeDeps({}, join(home, 'cwd-missing-worker'));
    const result = await runJudgeWorker({ worker: 'zz' }, 'P', 90_000, 1, deps);
    assert.deepEqual(result, { ok: false, output: '' });
    assert.equal(calls.length, 0);
  });

  it('a configured bg_tasks block rides the dispatch (the spec\'s Edit 1 line no test row covers)', async () => {
    const judgeCwd = join(home, 'cwd-bgtasks');
    const bgTasks = { cdp_port: 9222, enabled: true } as unknown as NonNullable<RunOptions['bgTasksConfig']>;
    const { deps, calls } = makeDeps({}, judgeCwd);

    const withBg = await runJudgeWorker({ worker: 'wb' }, 'P', 90_000, 1, {
      ...deps,
      loadConfigFn: (async () => ({ workers: [WB], bg_tasks: bgTasks })) as unknown as RunJudgeWorkerDeps['loadConfigFn'],
    });
    assert.equal(withBg.ok, true);
    assert.deepEqual(calls[0].options.bgTasksConfig, bgTasks);

    await runJudgeWorker({ worker: 'wb' }, 'P', 90_000, 1, {
      ...deps,
      loadConfigFn: (async () => ({ workers: [WB] })) as unknown as RunJudgeWorkerDeps['loadConfigFn'],
    });
    assert.equal(
      calls[1].options.bgTasksConfig,
      undefined,
      'a config with no bg_tasks block must not fabricate one',
    );
  });

  it('a throwing dispatch is ok:false, never an exception into the ladder', async () => {
    const { deps } = makeDeps({}, join(home, 'cwd-throw'));
    (deps as { executeWorkerFn: unknown }).executeWorkerFn = async () => {
      throw new Error('spawn failed');
    };
    const result = await runJudgeWorker({ worker: 'wb' }, 'P', 90_000, 1, deps);
    assert.deepEqual(result, { ok: false, output: '' });
  });

  it('a failed dispatch that ran past the budget reports timedOut', async () => {
    const judgeCwd = join(home, 'cwd-timeout');
    let clock = 1_000;
    const { deps } = makeDeps({ success: false, output: '', exitCode: 1 }, judgeCwd);
    const result = await runJudgeWorker({ worker: 'wb' }, 'P', 90_000, 1, { ...deps, nowFn: () => (clock += 90_000) });
    assert.equal(result.ok, false);
    assert.equal(result.timedOut, true);
  });

  it('a fast failure is NOT timedOut - the ladder only calls it a timeout past the budget', async () => {
    const judgeCwd = join(home, 'cwd-fast-fail');
    const { deps } = makeDeps({ success: false, output: '', exitCode: 1 }, judgeCwd);
    const result = await runJudgeWorker({ worker: 'wb' }, 'P', 90_000, 1, { ...deps, nowFn: () => 1_000 });
    assert.equal(result.ok, false);
    assert.equal(result.timedOut, undefined);
  });
});

describe('J9r - the default neutral judge cwd', () => {
  let home = '';
  afterEach(async () => {
    if (home) await cleanup(home);
  });

  it('defaults to <PA_HOME>/routing-judge and CREATES it', async () => {
    home = await createTempPaHome();
    const judgeHome = home;
    const { deps, calls } = makeDeps({});
    const result = await runJudgeWorker({ worker: 'wb' }, 'P', 90_000, 1, deps);
    assert.equal(calls.length, 1);
    assert.equal(calls[0].options.cwd, join(process.env.PA_HOME as string, 'routing-judge'));
    assert.equal(calls[0].options.cwd, join(judgeHome, 'routing-judge'), 'not the repo cwd, not the real ~/.pa');
    assert.equal(existsSync(join(judgeHome, 'routing-judge')), true, 'runJudgeWorker mkdirs it');
    assert.equal(result.ok, true);
  });
});

describe('J10r - C1\'s two literal copies equal THESE constants (SPEC §2.3)', () => {
  it('the config parser default', () => {
    const parsed = parseModelRouter({ ladder: { judge_fallback: {} } })!;
    const judge = parsed.ladder!.judge_fallback!;
    assert.equal(judge.timeout_ms, DEFAULT_JUDGE_TIMEOUT_MS);
    assert.equal(judge.max_concurrent, DEFAULT_JUDGE_MAX_CONCURRENT);
    assert.equal(DEFAULT_JUDGE_TIMEOUT_MS, 90_000);
    assert.equal(DEFAULT_JUDGE_MAX_CONCURRENT, 2);
  });

  it('the raw reader default', () => {
    const dir = mkdtempSync(join(tmpdir(), 'pa-judge-raw-'));
    try {
      const path = join(dir, 'config.yaml');
      writeFileSync(
        path,
        'model_router:\n  ladder:\n    judge_fallback: {}\n',
        'utf8',
      );
      const read = readVoiceInboxRoutingFileConfig(path);
      assert.ok(read.judgeFallback, 'the raw reader surfaces the judge block');
      assert.equal(read.judgeFallback!.timeoutMs, DEFAULT_JUDGE_TIMEOUT_MS);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
