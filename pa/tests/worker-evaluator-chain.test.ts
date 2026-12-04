import './test-env-guard.js';

import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { mkdir, writeFile } from 'fs/promises';
import { join } from 'path';
import { createTempPaHome, createTempConfig, cleanup } from './helpers.js';
import { evaluateWorkerState, evaluatorTimeoutMultiplier } from '../src/worker-evaluator.js';
import { buildAgyEvidenceDigest } from '../src/worker-exec.js';
import { recordRateLimit, clearRateLimitCache } from '../src/rate-limits.js';
import type { WorkerConfig, CommandResult, RunOptions } from '../src/types.js';

const KILL_JSON = '{"verdict":"kill","summary":"agent is looping","reason":"repeating same tool calls"}';

function makeWorker(name: string, priority: number, extra: Record<string, any> = {}): any {
  return {
    name,
    command: 'echo',
    args: ['ok'],
    check: 'echo ok',
    priority,
    rate_limit_patterns: [],
    ...extra,
  };
}

// Priority order mirrors production: agy(1) / ctrl(2, manual_only) / zclaude(3) / claude(4).
const CHAIN_WORKERS = [
  makeWorker('agy', 1),
  makeWorker('ctrl', 2, { manual_only: true }),
  makeWorker('zclaude', 3),
  makeWorker('claude', 4),
];

interface ChainRecord {
  attempted: string[];
  lastOpts?: RunOptions;
  lastPrompt?: string;
  calls: number;
  // When true, the first attempt fails (empty output) so the chain exercises
  // the fallback path; subsequent attempts return the kill verdict. Uniform
  // success would break after the first worker per the loop's break-on-success.
  failFirstAttempt?: boolean;
}

function makeChainExecutor(rec: ChainRecord) {
  return async (worker: WorkerConfig, _prompt: string, opts: RunOptions): Promise<CommandResult> => {
    rec.attempted.push(worker.name);
    rec.lastOpts = opts;
    rec.lastPrompt = _prompt;
    rec.calls += 1;
    if (rec.failFirstAttempt && rec.calls === 1) {
      return { success: false, output: '', exitCode: 1 };
    }
    return { success: true, output: KILL_JSON, exitCode: 0 };
  };
}

async function makeStateDir(dir: string): Promise<string> {
  const stateDir = join(dir, 'state');
  await mkdir(stateDir, { recursive: true });
  await writeFile(join(stateDir, 'state.jsonl'), '{"type":"assistant","message":"working..."}\n', 'utf8');
  return stateDir;
}

// Binary-store fixture: the '*.db' pattern is categorically binary
// (isKnownBinaryStatePattern) — the file's bytes are never even sniffed.
async function makeBinaryStateDir(dir: string): Promise<string> {
  const stateDir = join(dir, 'state');
  await mkdir(stateDir, { recursive: true });
  await writeFile(join(stateDir, 'convo.db'), Buffer.from([0x53, 0x51, 0x4c, 0x69, 0x74, 0x65, 0x00, 0x01, 0x02, 0xff]));
  return stateDir;
}

// Gate-pinned intro sentence for the evidence-override path (SPEC 2026-09-23
// D4) — asserted verbatim, never re-typed loosely.
const DIGEST_INTRO =
  'The agent has produced no usable output for its configured window. Its on-disk conversation state is a binary store that cannot be read. Below is a deterministic digest of its recent stream activity (step types, tool names, arguments, counters) collected by the supervisor — this is all the evidence available.';

describe('evaluateWorkerState chain', () => {
  it('excludes manual_only workers from the automatic chain', async () => {
    const dir = await createTempPaHome();
    try {
      await createTempConfig(dir, CHAIN_WORKERS, { evaluator: { worker: 'agy', timeout: 60 } });
      clearRateLimitCache();
      const stateDir = await makeStateDir(dir);
      const rec: ChainRecord = { attempted: [], calls: 0, failFirstAttempt: true };
      const result = await evaluateWorkerState(stateDir, '*.jsonl', 'agy', {}, makeChainExecutor(rec));
      assert.ok(result !== null && result.verdict === 'kill');
      assert.deepEqual(rec.attempted, ['zclaude', 'claude']);
    } finally {
      await cleanup(dir);
    }
  });

  it('skips a manual_only primary uniformly (no explicit-selection escape in automatic dispatch)', async () => {
    const dir = await createTempPaHome();
    try {
      await createTempConfig(dir, CHAIN_WORKERS, { evaluator: { worker: 'ctrl', timeout: 60 } });
      clearRateLimitCache();
      const stateDir = await makeStateDir(dir);
      const rec: ChainRecord = { attempted: [], calls: 0 };
      const result = await evaluateWorkerState(stateDir, '*.jsonl', 'agy', {}, makeChainExecutor(rec));
      assert.ok(result !== null && result.verdict === 'kill');
      assert.ok(!rec.attempted.includes('ctrl'), `ctrl must never be attempted, got ${JSON.stringify(rec.attempted)}`);
    } finally {
      await cleanup(dir);
    }
  });

  it('honors rate-limit cooldowns in the chain', async () => {
    const dir = await createTempPaHome();
    try {
      await createTempConfig(dir, CHAIN_WORKERS, { evaluator: { worker: 'agy', timeout: 60 } });
      clearRateLimitCache();
      await recordRateLimit('zclaude', 10, 'spec-seed');
      const stateDir = await makeStateDir(dir);
      const rec: ChainRecord = { attempted: [], calls: 0 };
      const result = await evaluateWorkerState(stateDir, '*.jsonl', 'agy', {}, makeChainExecutor(rec));
      assert.ok(result !== null && result.verdict === 'kill');
      assert.ok(!rec.attempted.includes('zclaude'), `cooling zclaude must be skipped, got ${JSON.stringify(rec.attempted)}`);
      assert.deepEqual(rec.attempted, ['claude']);
    } finally {
      clearRateLimitCache();
      await cleanup(dir);
    }
  });

  it('returns null with zero executor calls when the chain is empty', async () => {
    const dir = await createTempPaHome();
    try {
      await createTempConfig(dir, [
        makeWorker('agy', 1, { manual_only: true }),
        makeWorker('ctrl', 2, { manual_only: true }),
      ], { evaluator: { worker: 'agy', timeout: 60 } });
      clearRateLimitCache();
      const stateDir = await makeStateDir(dir);
      const rec: ChainRecord = { attempted: [], calls: 0 };
      const result = await evaluateWorkerState(stateDir, '*.jsonl', 'agy', {}, makeChainExecutor(rec));
      assert.equal(result, null);
      assert.equal(rec.calls, 0);
    } finally {
      await cleanup(dir);
    }
  });

  it('never attempts the stuck worker', async () => {
    const dir = await createTempPaHome();
    try {
      await createTempConfig(dir, CHAIN_WORKERS, { evaluator: { worker: 'agy', timeout: 60 } });
      clearRateLimitCache();
      const stateDir = await makeStateDir(dir);
      const rec: ChainRecord = { attempted: [], calls: 0 };
      const result = await evaluateWorkerState(stateDir, '*.jsonl', 'zclaude', {}, makeChainExecutor(rec));
      assert.ok(result !== null && result.verdict === 'kill');
      assert.ok(!rec.attempted.includes('zclaude'), `stuck worker must never be attempted, got ${JSON.stringify(rec.attempted)}`);
    } finally {
      await cleanup(dir);
    }
  });

  it('evaluatorTimeoutMultiplier scales 1x-3x with floor and ceiling', async () => {
    // Hermetic: an outer env exporting PA_SLOTS_* brakes (e.g. PA_SLOTS_PHYSICAL_BRAKE_MB=0) leaks
    // non-empty values into the evaluator's env reads and skews the scaling sample. Snapshot and
    // delete every PA_SLOTS_* var for this subtest; restore in the finally below.
    const savedSlots = Object.keys(process.env)
      .filter((k) => k.startsWith('PA_SLOTS_'))
      .map((k) => [k, process.env[k]] as const);
    for (const [k] of savedSlots) delete process.env[k];
    try {
      assert.equal(evaluatorTimeoutMultiplier(null), 1);
      assert.equal(
        evaluatorTimeoutMultiplier({ physFreeMb: 4000, cpuPct: 10, diskQueue: 0, sampledAtMs: Date.now() }),
        1,
      );
      assert.equal(
        evaluatorTimeoutMultiplier({ physFreeMb: 100, cpuPct: 10, diskQueue: 0, sampledAtMs: Date.now() }),
        3,
      );
      assert.equal(
        evaluatorTimeoutMultiplier({ physFreeMb: 300, cpuPct: 10, diskQueue: 0, sampledAtMs: Date.now() }),
        2,
      );
      assert.equal(
        evaluatorTimeoutMultiplier({ physFreeMb: 100, cpuPct: 10, diskQueue: 20, sampledAtMs: Date.now() }),
        3,
      );
      assert.equal(
        evaluatorTimeoutMultiplier({ physFreeMb: null, cpuPct: null, diskQueue: null, sampledAtMs: Date.now() }),
        1,
      );
    } finally {
      for (const [k, v] of savedSlots) {
        if (v === undefined) delete process.env[k];
        else process.env[k] = v;
      }
    }
  });

  it('passes lean, floor-valued opts to the executor', async () => {
    const dir = await createTempPaHome();
    const pressure = await import('../src/lib/pressure-sample.js');
    pressure._resetForTest();
    pressure._setDepsForTest({
      platform: () => 'linux',
      freemem: () => 8 * 1024 * 1024 * 1024,
      cpus: () => [{ model: 'test', speed: 1000, times: { user: 100, nice: 0, sys: 50, idle: 850, irq: 0 } } as any],
    });
    try {
      await createTempConfig(dir, CHAIN_WORKERS, { evaluator: { worker: 'agy', timeout: 60 } });
      clearRateLimitCache();
      const stateDir = await makeStateDir(dir);
      const rec: ChainRecord = { attempted: [], calls: 0 };
      const result = await evaluateWorkerState(stateDir, '*.jsonl', 'claude', {}, makeChainExecutor(rec));
      assert.ok(result !== null && result.verdict === 'kill');
      assert.deepEqual(rec.lastOpts?.stripArgs, ['--append-system-prompt-file']);
      assert.equal(rec.lastOpts?.isEvaluator, true);
      assert.equal(rec.lastOpts?.timeout, 60);
      assert.equal(rec.lastOpts?.idleTimeout, 30);
    } finally {
      pressure._resetForTest();
      await cleanup(dir);
    }
  });
});

describe('evaluateWorkerState evidenceOverride (binary-state workers, 2026-09-23)', () => {
  it('binary state + override: executor runs with the override text and the digest intro', async () => {
    const dir = await createTempPaHome();
    try {
      await createTempConfig(dir, CHAIN_WORKERS, { evaluator: { worker: 'agy', timeout: 60 } });
      clearRateLimitCache();
      const stateDir = await makeBinaryStateDir(dir);
      const rec: ChainRecord = { attempted: [], calls: 0 };
      const digest = 'worker: agy\nagy steps seen: 41\ncurrent identical-call streak: 0\nring: step 38 tool view_file DONE';
      const result = await evaluateWorkerState(stateDir, '*.db', 'agy', {}, makeChainExecutor(rec), digest);
      assert.ok(result !== null && result.verdict === 'kill');
      assert.equal(rec.calls, 1);
      assert.ok(rec.lastPrompt?.includes(digest), 'prompt must interpolate the override digest');
      assert.ok(rec.lastPrompt?.includes(DIGEST_INTRO), 'prompt must carry the pinned digest intro sentence');
      assert.ok(!rec.lastPrompt?.includes('Below is the tail of its conversation state file'),
        'binary-state prompt must not carry the readable-state intro');
    } finally {
      await cleanup(dir);
    }
  });

  it('binary state + no override: returns null with zero executor calls (pre-override contract)', async () => {
    const dir = await createTempPaHome();
    try {
      await createTempConfig(dir, CHAIN_WORKERS, { evaluator: { worker: 'agy', timeout: 60 } });
      clearRateLimitCache();
      const stateDir = await makeBinaryStateDir(dir);
      const rec: ChainRecord = { attempted: [], calls: 0 };
      const result = await evaluateWorkerState(stateDir, '*.db', 'agy', {}, makeChainExecutor(rec));
      assert.equal(result, null);
      assert.equal(rec.calls, 0);
    } finally {
      await cleanup(dir);
    }
  });

  it('readable state + override passed: prompt carries the STATE FILE text, never the override', async () => {
    const dir = await createTempPaHome();
    try {
      await createTempConfig(dir, CHAIN_WORKERS, { evaluator: { worker: 'agy', timeout: 60 } });
      clearRateLimitCache();
      const stateDir = await makeStateDir(dir);
      const rec: ChainRecord = { attempted: [], calls: 0 };
      const result = await evaluateWorkerState(
        stateDir, '*.jsonl', 'agy', {}, makeChainExecutor(rec), 'OVERRIDE-MARKER-that-must-not-appear');
      assert.ok(result !== null && result.verdict === 'kill');
      assert.equal(rec.calls, 1);
      assert.ok(rec.lastPrompt?.includes('"message":"working..."'),
        'prompt must interpolate the readable state tail');
      assert.ok(!rec.lastPrompt?.includes('OVERRIDE-MARKER-that-must-not-appear'),
        'override must never substitute for usable evidence');
      assert.ok(!rec.lastPrompt?.includes(DIGEST_INTRO),
        'readable-state prompt keeps the default intro, not the digest intro');
    } finally {
      await cleanup(dir);
    }
  });

  it('buildAgyEvidenceDigest: bounded ≤5KB, header counters present, ring entries in order', () => {
    const stepTail = [
      { step_index: 38, step_type: 'tool', tool_name: 'view_file', state: 'DONE', argPreview: 'path=a.ts' },
      { step_index: 39, step_type: 'agent_response' },
      { step_index: 40, step_type: 'tool', tool_name: 'manage_task', state: 'DONE', argPreview: 'Action=status' },
    ];
    const digest = buildAgyEvidenceDigest({
      worker: 'agy',
      resource: 'topic-1_42',
      agyStepsSeen: 41,
      agyConsecutiveErrorSteps: 0,
      lastUsableOutputAt: Date.now() - 123_000,
      loopStreak: 1,
      loopToolName: 'view_file',
      loopKeyPreview: 'view_file|{"AbsolutePath":"a.ts"}',
      paidExtends: 1,
      maxPaidExtends: 3,
      stepTail,
    });
    assert.ok(digest.length <= 5 * 1024, `digest must stay bounded, got ${digest.length}`);
    assert.ok(digest.includes('agy steps seen: 41'), 'header must carry the steps counter');
    assert.ok(digest.includes('paid extensions n/3: 1'), 'header must carry paid extensions');
    const i38 = digest.indexOf('#38');
    const i39 = digest.indexOf('#39');
    const i40 = digest.indexOf('#40');
    assert.ok(i38 >= 0 && i39 > i38 && i40 > i39,
      `ring entries must render in order, got indexes ${i38},${i39},${i40}`);

    // Worst case: a full 25-entry ring with 120-char previews stays under the bound.
    const fullTail = Array.from({ length: 25 }, (_, i) => ({
      step_index: i, step_type: 'tool', tool_name: 'run_command', state: 'DONE',
      argPreview: 'x'.repeat(120),
    }));
    const big = buildAgyEvidenceDigest({
      worker: 'ctrl', resource: 'skill-x', agyStepsSeen: 25, agyConsecutiveErrorSteps: 2,
      lastUsableOutputAt: Date.now() - 5_000, loopStreak: 0, loopToolName: '',
      loopKeyPreview: 'y'.repeat(200), paidExtends: 3, maxPaidExtends: 3, stepTail: fullTail,
    });
    assert.ok(big.length <= 5 * 1024, `full-ring digest must stay ≤5KB, got ${big.length}`);
    assert.ok(big.includes('current identical-call streak n: 0'));
    assert.ok(!big.includes('y'.repeat(200)), 'loop key preview must be truncated to ≤120 chars');
  });
});
