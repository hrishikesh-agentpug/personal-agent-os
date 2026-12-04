// Lane hop outcomes folded into the measured profile layer (lane-learning
// WP-01, SPEC plans/2026-11-13-lane-learning-SPEC.md).
//
// hopLinesForMeasured is unit-tested rule by rule; runProfileRecalibrate is
// driven with fully injected deps (no real telemetry, no real hop ledger, no
// real PT8/PT9) so the only measured-layer input is the fixture hop rows. The
// hand-computed expectations are written before the implementation is trusted:
// opencode ok+fail -> n=2 successRate 0.5, kilo timeout-kill -> n=1 rate 0,
// rate-limited / kg-CLI / 'default'-model / out-of-window rows contribute
// nothing, and detail.hopsFolded counts only the rows that landed in the
// window.

import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import {
  runProfileRecalibrate,
  hopLinesForMeasured,
  LANE_QUALITY_CLIS,
  modelProfileRecalibrateJob,
} from '../src/lib/maintenance/jobs/model-profile-recalibrate.js';
import type { HopLedgerRow } from '../src/lib/cli-hop-ledger.js';
import type { ProfileStoreFile } from '../src/lib/model-router/profiles.js';
import type { ModelRouterConfig, PaConfig } from '../src/types.js';

const DAY_MS = 86_400_000;
/** The job context clock is a NUMBER (epoch ms) — MaintenanceJobContext.now. */
const NOW = Date.now();

function hop(over: Partial<HopLedgerRow> & { ageDays?: number } = {}): HopLedgerRow {
  const { ageDays = 1, ...rest } = over;
  return {
    ts: new Date(NOW - ageDays * DAY_MS).toISOString(),
    from: 'lane',
    to: 'opencode',
    model: 'opencode/beam-free',
    tag: 'opencode-opencode_beam-free',
    exit: 0,
    ms: 120_000,
    tokensIn: 0,
    tokensOut: 0,
    tokensThinking: null,
    tokensCacheRead: null,
    estCostUsd: null,
    rateLimited: false,
    resetSecs: null,
    log: null,
    guard: null,
    dispatch: null,
    ...rest,
  };
}

describe('LANE_QUALITY_CLIS', () => {
  it('is exactly the two real-model free-stack CLIs', () => {
    assert.deepEqual(LANE_QUALITY_CLIS, ['opencode', 'kilo']);
  });
});

describe('hopLinesForMeasured (lane-learning WP-01)', () => {
  it('maps an opencode ok row onto the telemetry shape with tokens', () => {
    const lines = hopLinesForMeasured([
      hop({ exit: 0, ms: 120_000, tokensIn: 1200, tokensOut: 800, ageDays: 2 }),
    ]);
    assert.equal(lines.length, 1);
    assert.deepEqual(lines[0], {
      at: new Date(NOW - 2 * DAY_MS).toISOString(),
      worker: 'opencode',
      model: 'opencode/beam-free',
      durationMs: 120_000,
      outcome: 'ok',
      inputTokens: 1200,
      outputTokens: 800,
    });
  });

  it('maps a non-zero exit to a failure outcome — including a timeout kill (exit 124)', () => {
    const lines = hopLinesForMeasured([
      hop({ exit: 1 }),
      hop({ exit: 124, to: 'kilo', model: 'kilo/qwen3-coder:free', ms: 600_000 }),
    ]);
    assert.equal(lines.length, 2);
    assert.equal(lines[0].outcome, 'error');
    assert.equal(lines[1].outcome, 'timeout', 'a timeout kill is a quality failure, not an absence');
    assert.equal(lines[1].worker, 'kilo');
  });

  it('drops a rateLimited row entirely — availability, not a quality trial', () => {
    const lines = hopLinesForMeasured([
      hop({ rateLimited: true, exit: 0 }),
      hop({ rateLimited: true, exit: 1 }),
    ]);
    assert.deepEqual(lines, []);
  });

  it('drops rows whose target CLI is not a lane-quality CLI', () => {
    const lines = hopLinesForMeasured([
      hop({ to: 'kgzclaude', model: 'zhipu/glm-5.3-flash' }),
      hop({ to: 'dclaude', model: 'claude-opus-4-6' }),
      hop({ to: 'bash', model: 'opencode/beam-free' }),
    ]);
    assert.deepEqual(lines, []);
  });

  it('drops rows with no real model id (empty string or the default label)', () => {
    const lines = hopLinesForMeasured([
      hop({ model: '' }),
      hop({ model: 'default' }),
    ]);
    assert.deepEqual(lines, []);
  });

  it('spreads tokens in only when they are finite numbers > 0', () => {
    const lines = hopLinesForMeasured([
      hop({ tokensIn: 0, tokensOut: 0 }),
      hop({ tokensIn: -5, tokensOut: Number.NaN, model: 'opencode/second' }),
      hop({ tokensIn: 10, tokensOut: 3, model: 'opencode/third' }),
    ]);
    assert.equal(lines.length, 3);
    assert.equal(lines[0].inputTokens, undefined);
    assert.equal(lines[0].outputTokens, undefined);
    assert.equal(lines[1].inputTokens, undefined);
    assert.equal(lines[1].outputTokens, undefined);
    assert.equal(lines[2].inputTokens, 10);
    assert.equal(lines[2].outputTokens, 3);
  });

  it('never fabricates bytesOut, toolCalls or exitCode (early-quit stays telemetry-only)', () => {
    const lines = hopLinesForMeasured([hop({ exit: 0 })]);
    assert.equal(lines[0].bytesOut, undefined);
    assert.equal(lines[0].toolCalls, undefined);
    assert.equal(lines[0].exitCode, undefined);
  });

  it('a non-array input measures nothing rather than throwing', () => {
    assert.deepEqual(hopLinesForMeasured(undefined as never), []);
  });
});

describe('runProfileRecalibrate folds hop rows into measured (lane-learning WP-01)', () => {
  /**
   * Fixture ledger, hand-computed:
   *   row 1  opencode ok    exit 0    2d old   beam-free      -> in window, counts
   *   row 2  opencode fail  exit 1    1d old   beam-free      -> in window, counts
   *   row 3  kilo fail      exit 124  12d old  qwen3-coder    -> in window (timeout = quality fail)
   *   row 4  opencode rateLimited     1d old   beam-free      -> vanishes (n stays 2)
   *   row 5  kgzclaude ok             1d old   zhipu/glm      -> CLI not lane-quality, ignored
   *   row 6  opencode ok    'default' 1d old                  -> no model cell
   *   row 7  opencode ok    exit 0    20d old  old-model      -> outside the 14d window
   */
  function fixtureRows(): HopLedgerRow[] {
    return [
      hop({ exit: 0, tokensIn: 1200, tokensOut: 800, ageDays: 2 }),
      hop({ exit: 1, ms: 30_000, ageDays: 1 }),
      hop({ exit: 124, to: 'kilo', model: 'kilo/qwen3-coder:free', ms: 600_000, ageDays: 12 }),
      hop({ rateLimited: true, resetSecs: 120, ageDays: 1 }),
      hop({ to: 'kgzclaude', model: 'zhipu/glm-5.3-flash', ageDays: 1 }),
      hop({ model: 'default', ageDays: 1 }),
      hop({ model: 'opencode/old-model:free', ageDays: 20 }),
    ];
  }

  function config(): PaConfig {
    const modelRouter: ModelRouterConfig = {
      table: [],
      profiles: { window_days: 14, max_age_days: 45, min_samples: 20 },
    } as unknown as ModelRouterConfig;
    return { workers: [], model_router: modelRouter } as unknown as PaConfig;
  }

  it('blends lane hop rows into byWorkerModel cells and reports hopsFolded', async () => {
    let captured: ProfileStoreFile | undefined;
    const res = await runProfileRecalibrate(
      { now: NOW, everyMs: DAY_MS },
      {
        loadConfigFn: async () => config(),
        readStoreFn: async () => undefined,
        writeStoreFn: async (store) => { captured = store; },
        readTelemetryFn: async () => [],
        readHopsFn: async () => fixtureRows(),
        readOutputFn: async () => undefined,
        readStateFn: async () => ({}),
        writeStateFn: async () => {},
      },
    );

    assert.ok(captured, 'the recalibrate pass wrote a store');
    const cells = captured!.measured.byWorkerModel;

    const opencode = cells['opencode|opencode/beam-free'];
    assert.ok(opencode, 'the opencode cell exists');
    assert.equal(opencode.n, 2, 'ok + fail count, the rate-limited row does not');
    assert.equal(opencode.successRate, 0.5);

    const kilo = cells['kilo|kilo/qwen3-coder:free'];
    assert.ok(kilo, 'the kilo cell exists');
    assert.equal(kilo.n, 1);
    assert.equal(kilo.successRate, 0, 'a timeout kill is a failure');

    assert.equal(cells['kilo|kilo/qwen3-coder:free'].earlyQuitRate, 0, 'hop rows carry no bytesOut/toolCalls, so no fabricated early quits');

    for (const key of Object.keys(cells)) {
      assert.ok(!key.startsWith('kgzclaude|'), `no kgzclaude cell, got ${key}`);
      assert.ok(!key.endsWith('|default'), `no 'default'-model cell, got ${key}`);
    }
    assert.equal(cells['opencode|opencode/old-model:free'], undefined, 'a 20-day-old row is outside the 14d window');

    assert.deepEqual(captured!.measured.byWorker['opencode'], opencode, 'per-worker cells blend the same rows');
    assert.equal(captured!.measured.byWorker['kilo'].n, 1);

    assert.equal(res.detail?.['hopsFolded'], 3, 'exactly the three in-window quality trials folded');
    assert.equal(res.detail?.['window_days'], 14);
    assert.equal(res.touched, 1);
  });

  it('hopsFolded is 0 and no hop cells exist when the ledger is empty', async () => {
    let captured: ProfileStoreFile | undefined;
    const res = await runProfileRecalibrate(
      { now: NOW, everyMs: DAY_MS },
      {
        loadConfigFn: async () => config(),
        readStoreFn: async () => undefined,
        writeStoreFn: async (store) => { captured = store; },
        readTelemetryFn: async () => [],
        readHopsFn: async () => [],
        readOutputFn: async () => undefined,
        readStateFn: async () => ({}),
        writeStateFn: async () => {},
      },
    );
    assert.equal(res.detail?.['hopsFolded'], 0);
    assert.deepEqual(Object.keys(captured!.measured.byWorkerModel), []);
  });

  it('the default hop reader is the real cli-hop-ledger and the description names both sources', () => {
    assert.match(modelProfileRecalibrateJob.description, /router telemetry AND free-stack lane hop outcomes/);
    assert.match(modelProfileRecalibrateJob.description, /rate-limited runs excluded/);
  });
});
