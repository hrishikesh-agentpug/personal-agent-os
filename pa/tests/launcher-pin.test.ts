/**
 * WP-3 launcher pin (brief plans/2026-11-03-seamless-supervision-briefs/
 * WP-3-launcher-pin.md, 2026-11-03): the worker that LAUNCHED a tracked run
 * (`pa run-tracked --launched-by <worker>`, defaulted from PA_WORKER_CLI) is
 * recorded on the registry's started row, and the conversation dispatch
 * decision for that task PREFERS that worker — moved to the HEAD of
 * candidateOrder (hops re-indexed to match). Fail-open everywhere: no row,
 * worker not among the candidates, or a throwing registry read leaves the
 * order byte-identical to today.
 *
 * Can-fail proofs:
 *  (i)   a decision whose task id matches a registry row carrying
 *        launchedBy: 'zclaude', with zclaude among the candidates → the
 *        candidateOrder head IS zclaude. RED before the change: appendObservation
 *        drops the field and nothing consults the registry.
 *  (ii)  no matching row → order identical to the no-consult baseline.
 *  (iii) the launchedBy worker absent from the candidates → order identical.
 *
 * G3 (the design's behavioral gate, scripted E2E): the REAL
 * `pa run-tracked --task <vi-id> --launched-by zclaude bash -c "exit 0"`
 * writes a started row; a dispatch decision for that task id through the REAL
 * `decideLaneDispatch` (the seam note's chosen realization site) resolves
 * candidateOrder with zclaude at the head; a run WITHOUT the flag leaves the
 * order unchanged.
 *
 * Every case drives the REAL appendObservation / readLiveAsyncWork /
 * decideLaneDispatch seams against a temp PA_HOME — the decision tests inject
 * only the router ask (routeTurnFn), which is this suite's established seam
 * for a routed turn, never the registry read.
 */
import './test-env-guard.js';
import { describe, it, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { createTempPaHome, cleanup } from './helpers.js';
import { flushLog } from '../src/lib/log.js';
import { appendObservation } from '../src/lib/observations.js';
import { decideLaneDispatch } from '../src/lib/model-router/dispatch-decision.js';
import type { LaneDispatchInput } from '../src/lib/model-router/dispatch-decision.js';
import { runTrackedCommand } from '../src/commands/run-tracked.js';
import type { ModelRouterConfig, PaConfig } from '../src/types.js';

let tempDir: string;

beforeEach(async () => {
  tempDir = await createTempPaHome();
});

afterEach(async () => {
  flushLog();
  await cleanup(tempDir);
});

// Synthetic ids only (SPEC §1): vi-<12 hex>, hex-safe digits.
const TASK_PINNED = 'vi-e2e100000001';
const TASK_NO_ROW = 'vi-e2e200000002';
const TASK_ABSENT = 'vi-e2e300000003';
const LANE = '0_6001';

/** Seed one lane-shaped registry row exactly the way run-tracked's writer
 *  stamps it (provider 'lane', `@dispatch:lane-*` identity path, a
 *  `started:<taskId>` note, the writing process's live pid). */
async function seedLaneRow(taskId: string, launchedBy?: string): Promise<void> {
  const dispatchId = `lane-pin-${taskId}`;
  const record: Record<string, unknown> = {
    source: 'window',
    provider: 'lane',
    session: `lane:${dispatchId}`,
    dispatchId,
    pid: process.pid,
    note: `started:${taskId}`,
    paths: [`@dispatch:${dispatchId}`],
  };
  if (launchedBy !== undefined) record.launchedBy = launchedBy;
  // Pre-edit compile shim (SPEC §1 fail-first, same concession as
  // model-router-dispatch-decision.test.ts phase B): `launchedBy` does not
  // exist on the pre-change appendObservation input type, and a suite that
  // cannot COMPILE cannot demonstrate that it discriminates. With the cast
  // this block RUNS against a pre-edit build and fails on the case-(i)
  // assertion below — a behavioural proof, not a tsc error.
  await appendObservation(`dispatch-${dispatchId}`, record as Parameters<typeof appendObservation>[1]);
}

const LIVE: ModelRouterConfig = {
  table: [
    { worker: 'codex', max_tier: 'rich_toolchain', max_score: 5 },
    { worker: 'zclaude', max_tier: 'rich_toolchain', max_score: 5 },
    { worker: 'wa', max_tier: 'rich_toolchain', max_score: 5 },
  ],
} as ModelRouterConfig;

/** The decision under test: the REAL decideLaneDispatch with only the router
 *  ask injected (the seam returns a routed turn over the given chain, hops
 *  parallel to it — the router's own contract). The registry read is the REAL
 *  reader over the temp PA_HOME's real observation files. */
async function decide(taskId: string, chain: string[]): Promise<Awaited<ReturnType<typeof decideLaneDispatch>>> {
  return await decideLaneDispatch({
    laneKey: LANE,
    taskIds: [taskId],
    laneText: 'lane fallback text',
    config: {
      workers: [
        { name: 'codex' },
        { name: 'zclaude' },
        { name: 'wa' },
      ] as PaConfig['workers'],
      bg_tasks: {} as PaConfig['bg_tasks'],
      model_router: LIVE,
    },
    routeTurnFn: async () => ({
      outcome: 'routed' as const,
      reason: 'table-rank',
      chain: chain.map((worker) => ({ worker })),
      hops: chain.map((worker) => ({ worker })),
    }),
    // Never touch the live ledger: the lane's own text stands in for it.
    readRequests: () => new Map(),
    now: new Date('2026-11-03T00:00:00Z'),
  } as LaneDispatchInput);
}

describe('launcher pin — the dispatch decision prefers the launching worker', () => {
  it('(i) a matching registry row with launchedBy zclaude puts zclaude at the HEAD of candidateOrder, hops re-indexed', async () => {
    await seedLaneRow(TASK_PINNED, 'zclaude');
    const decision = await decide(TASK_PINNED, ['codex', 'zclaude', 'wa']);
    assert.equal(decision.decision, 'router', 'the routed decision itself is unchanged');
    assert.equal(decision.reason, 'dispatch-live');
    assert.deepEqual(
      decision.bag!.candidateOrder,
      ['zclaude', 'codex', 'wa'],
      'the launching worker moves to the HEAD, the rest keep their relative order',
    );
    assert.deepEqual(
      decision.bag!.hops,
      [{ worker: 'zclaude' }, { worker: 'codex' }, { worker: 'wa' }],
      'hops re-index with the order — candidateOrder[N] and hops[N] stay the same worker',
    );
  });

  it('(ii) no matching registry row → the order is identical to the no-consult baseline', async () => {
    // An unrelated task's row exists in the same temp home; it names a
    // DIFFERENT task id, so this decision has no matching row.
    await seedLaneRow(TASK_PINNED, 'zclaude');
    const decision = await decide(TASK_NO_ROW, ['codex', 'zclaude', 'wa']);
    assert.deepEqual(decision.bag!.candidateOrder, ['codex', 'zclaude', 'wa']);
    assert.deepEqual(decision.bag!.hops, [{ worker: 'codex' }, { worker: 'zclaude' }, { worker: 'wa' }]);
  });

  it('(iii) the launchedBy worker is not among the candidates → the order is identical', async () => {
    await seedLaneRow(TASK_ABSENT, 'agy');
    const decision = await decide(TASK_ABSENT, ['codex', 'zclaude', 'wa']);
    assert.deepEqual(decision.bag!.candidateOrder, ['codex', 'zclaude', 'wa']);
    assert.deepEqual(decision.bag!.hops, [{ worker: 'codex' }, { worker: 'zclaude' }, { worker: 'wa' }]);
  });
});

// ---------------------------------------------------------------------------
// G3 — the design's behavioral gate, scripted E2E: real run-tracked rows,
// real decision path, temp PA_HOME. No mocks.
// ---------------------------------------------------------------------------

describe('launcher pin — G3 scripted E2E (real run-tracked → real decision)', () => {
  it('run-tracked --launched-by zclaude completes → the decision for that task resolves zclaude at the head', async () => {
    const taskId = 'vi-e2e400000004';
    const rc = await runTrackedCommand([
      '--task', taskId,
      '--launched-by', 'zclaude',
      'bash', '-c', 'exit 0',
    ]);
    assert.equal(rc, 0, 'the tracked child exited cleanly');

    const decision = await decide(taskId, ['codex', 'zclaude', 'wa']);
    assert.equal(decision.decision, 'router');
    assert.equal(
      decision.bag!.candidateOrder[0],
      'zclaude',
      'the wake dispatch for the tracked task prefers the recorded launcher',
    );
    assert.equal(decision.bag!.hops[0]!.worker, 'zclaude');
  });

  it('run-tracked WITHOUT the flag → the decision order is unchanged', async () => {
    const taskId = 'vi-e2e500000005';
    // The "no launcher recorded" shape means no flag AND no env default: the
    // harness itself may carry a real PA_WORKER_CLI (this test session runs
    // inside a dispatched worker), so clear it — the env default is already
    // covered by its own dedicated case in run-tracked.test.ts.
    const savedEnv = process.env.PA_WORKER_CLI;
    delete process.env.PA_WORKER_CLI;
    try {
      const rc = await runTrackedCommand([
        '--task', taskId,
        'bash', '-c', 'exit 0',
      ]);
      assert.equal(rc, 0);

      const decision = await decide(taskId, ['codex', 'zclaude', 'wa']);
      assert.deepEqual(
        decision.bag!.candidateOrder,
        ['codex', 'zclaude', 'wa'],
        'no recorded launcher → today\'s chain order, byte-identical',
      );
    } finally {
      if (savedEnv !== undefined) process.env.PA_WORKER_CLI = savedEnv;
    }
  });
});
