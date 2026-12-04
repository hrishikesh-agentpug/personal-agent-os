// Profile recalibration + research job tests (routing-policy-as-prose WP-RP16,
// SPEC §2.9 + §2.14 rows 4-5 + §4.19).
//
// Every time value is the fixed fixture clock NOW = 2026-01-07T07:00:00Z passed
// through the seams — never Date.now() (F23). IO tests run in a temp PA_HOME via
// createTempPaHome/cleanup; live state is never touched. The spawn seam is
// injected, so no worker ever runs.

import { describe, it, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, readFileSync, writeFileSync, mkdirSync, utimesSync } from 'node:fs';
import { join } from 'node:path';
import {
  RESEARCH_SKILL,
  buildResearchInput,
  spawnResearch,
  ingestResearchOutput,
  computeMeasured,
  profileResearchDir,
  profileResearchInputPath,
  profileResearchOutputPath,
  profileResearchStatePath,
  readProfileResearchState,
  emptyProfileStore,
} from '../src/lib/model-router/profile-research.js';
import { runProfileResearch, modelProfileResearchJob } from '../src/lib/maintenance/jobs/model-profile-research.js';
import { runProfileRecalibrate, modelProfileRecalibrateJob } from '../src/lib/maintenance/jobs/model-profile-recalibrate.js';
import { mergeProfiles, readProfileStore, type ProfileStoreFile } from '../src/lib/model-router/profiles.js';
import { SHIPPED_PROFILES } from '../src/lib/model-router/profiles-shipped.js';
import { parseProfilesBlock } from '../src/config.js';
import { readTelemetryLines } from '../src/lib/model-router/quota-headroom.js';
import type { WorkerTelemetryRecord } from '../src/lib/model-router/telemetry.js';
import type { ModelRouterConfig, PaConfig } from '../src/types.js';
import { createTempPaHome, cleanup } from './helpers.js';

const NOW = new Date('2026-01-07T07:00:00Z').getTime();
const DAY_MS = 86_400_000;
/** 2026-01-07 is a Wednesday; §1 fixtures are workers wa/wb/wc and models ma/mb. */
const NOW_WEEKDAY = new Date(NOW).getDay();
const RESEARCH_WEEKDAY = NOW_WEEKDAY; // the fixture clock IS a research day

function cfgWithTable(overrides: Partial<ModelRouterConfig> = {}): ModelRouterConfig {
  return {
    table: [
      // `sonnet` is a shipped id with alias `claude-sonnet-5-5`; `claude`
      // resolves through `workerDefaults`. `wb` has neither, so it is a CLI to
      // research but no model id the roster can name.
      { worker: 'wa', model: 'sonnet', max_tier: 'rich_toolchain', max_score: 5 },
      { worker: 'claude', max_tier: 'deep_reasoning', max_score: 4 },
      { worker: 'wb', max_tier: 'quick_lookup', max_score: 1 },
      { worker: 'wa', model: 'claude-sonnet-5-5', max_tier: 'quick_lookup', max_score: 1 },
    ],
    ...overrides,
  };
}

function paConfig(modelRouter: ModelRouterConfig | undefined): PaConfig {
  return {
    workers: [],
    ...(modelRouter ? { model_router: modelRouter } : {}),
  } as unknown as PaConfig;
}

let home = '';

beforeEach(async () => {
  home = await createTempPaHome();
});

afterEach(async () => {
  await cleanup(home);
});

// ---------------------------------------------------------------------------
// computeMeasured
// ---------------------------------------------------------------------------

/** One telemetry line; `at` offsets are minutes before NOW. */
function line(over: Partial<WorkerTelemetryRecord> & { atMinAgo?: number } = {}): WorkerTelemetryRecord {
  const { atMinAgo, ...rest } = over;
  return {
    at: new Date(NOW - (atMinAgo ?? 60) * 60_000).toISOString(),
    worker: 'wa',
    model: 'ma',
    durationMs: 1000,
    ...rest,
  } as WorkerTelemetryRecord;
}

/**
 * The crafted 30-line set. 27 lines carry an `outcome` (post-RP2 lines) and are
 * counted; 3 pre-wave lines do not and are skipped entirely.
 *
 * Hand-computed (never read off the implementation):
 *   wa (20 counted lines, all model `ma`):
 *     outcomes        14 ok / 4 error / 2 timeout        -> successRate 14/20 = 0.7
 *     early quits     3 of the 14 ok lines                -> earlyQuitRate 3/14 = 0.2143 (4 dp)
 *     durations       1000..20000 step 1000 (20 values)   -> p50 = 10th = 10000
 *                                                          -> p90 = 18th = 18000
 *     tokens          the 10 ok lines each carry 600+400  -> mean(1000 x 10) = 1000
 *   wb (7 counted lines, all model `mb`):
 *     outcomes        5 ok / 2 error                      -> successRate 5/7 = 0.7143 (4 dp)
 *     early quits     1 of the 5 ok lines                 -> earlyQuitRate 1/5 = 0.2
 *     durations       500..3500 step 500 (7 values)       -> p50 = 4th = 2000
 *                                                          -> p90 = 7th = 3500
 *     tokens          two lines carry 1000 and 2000       -> mean = 1500
 *   wc: only the pre-wave lines -> absent from every map.
 */
function thirtyLines(): WorkerTelemetryRecord[] {
  const out: WorkerTelemetryRecord[] = [];
  // wa: 20 counted lines. durations 1000..20000 step 1000, index 0..19.
  for (let i = 0; i < 20; i++) {
    const ok = i < 14;
    const earlyQuit = i < 3; // three ok lines that produced nothing and called no tool
    out.push(line({
      atMinAgo: 120 + i,
      worker: 'wa',
      model: 'ma',
      durationMs: 1000 * (i + 1),
      outcome: ok ? 'ok' : i < 18 ? 'error' : 'timeout',
      ...(ok ? { bytesOut: earlyQuit ? 12 : 4000, toolCalls: earlyQuit ? 0 : 3 } : { bytesOut: 0, toolCalls: 0 }),
      ...(i < 10 ? { inputTokens: 600, outputTokens: 400 } : {}),
    }));
  }
  // wb: 7 counted lines. durations 500..3500 step 500, index 0..6.
  const wbTokens = new Map<number, [number, number]>([[0, [400, 600]], [1, [1000, 1000]]]);
  for (let i = 0; i < 7; i++) {
    const ok = i < 5;
    out.push(line({
      atMinAgo: 90 + i,
      worker: 'wb',
      model: 'mb',
      durationMs: 500 * (i + 1),
      outcome: ok ? 'ok' : 'error',
      ...(ok ? { bytesOut: i === 0 ? 4 : 3000, toolCalls: i === 0 ? 0 : 2 } : { bytesOut: 0, toolCalls: 0 }),
      ...(wbTokens.has(i) ? { inputTokens: wbTokens.get(i)![0], outputTokens: wbTokens.get(i)![1] } : {}),
    }));
  }
  // 3 pre-wave lines: no `outcome` field at all -> skipped by every rule.
  out.push(line({ atMinAgo: 30, worker: 'wa', model: 'ma', durationMs: 999_999 }));
  out.push(line({ atMinAgo: 31, worker: 'wb', model: 'mb', durationMs: 888_888 }));
  out.push(line({ atMinAgo: 32, worker: 'wc', model: 'mc', durationMs: 777_777 }));
  assert.equal(out.length, 30, 'the crafted set is exactly 30 lines');
  return out;
}

describe('computeMeasured (SPEC §4.19 Edit 1)', () => {
  it('computes hand-checked rates and nearest-rank percentiles per worker and per worker|model', () => {
    const measured = computeMeasured(thirtyLines(), NOW, 14);

    assert.equal(measured.asOf, new Date(NOW).toISOString());
    assert.equal(measured.window_days, 14);
    assert.deepEqual(Object.keys(measured.byWorker).sort(), ['wa', 'wb']);
    assert.deepEqual(Object.keys(measured.byWorkerModel).sort(), ['wa|ma', 'wb|mb']);
    assert.equal(measured.byWorker['wc'], undefined, 'a worker with only pre-wave lines is not measured');

    assert.deepEqual(measured.byWorker['wa'], {
      n: 20, successRate: 0.7, earlyQuitRate: 0.2143, p50Ms: 10000, p90Ms: 18000, tokensPerTurn: 1000,
    });
    assert.deepEqual(measured.byWorkerModel['wa|ma'], measured.byWorker['wa']);
    assert.deepEqual(measured.byWorker['wb'], {
      n: 7, successRate: 0.7143, earlyQuitRate: 0.2, p50Ms: 2000, p90Ms: 3500, tokensPerTurn: 1500,
    });
    assert.deepEqual(measured.byWorkerModel['wb|mb'], measured.byWorker['wb']);
  });

  it('counts only lines inside the window and only lines that carry an outcome', () => {
    const lines = [
      line({ atMinAgo: 60, worker: 'wa', model: 'ma', durationMs: 500, outcome: 'ok', bytesOut: 900, toolCalls: 1 }),
      // exactly at the window edge (14 d) — inside
      line({ atMinAgo: 14 * 24 * 60, worker: 'wa', model: 'ma', durationMs: 1500, outcome: 'ok', bytesOut: 900, toolCalls: 1 }),
      // one minute past the edge — outside
      line({ atMinAgo: 14 * 24 * 60 + 1, worker: 'wa', model: 'ma', durationMs: 2500, outcome: 'ok', bytesOut: 900, toolCalls: 1 }),
      // in-window but no outcome (pre-wave) — skipped
      line({ atMinAgo: 61, worker: 'wa', model: 'ma', durationMs: 3500 }),
    ];
    const measured = computeMeasured(lines, NOW, 14);
    assert.equal(measured.byWorker['wa'].n, 2);
    assert.equal(measured.byWorker['wa'].p50Ms, 500);
    assert.equal(measured.byWorker['wa'].p90Ms, 1500);
  });

  it('tokensPerTurn is null when no line carries both token counts', () => {
    const measured = computeMeasured([
      line({ worker: 'wa', model: 'ma', outcome: 'ok', inputTokens: 10, bytesOut: 900, toolCalls: 1 }),
      line({ worker: 'wa', model: 'ma', outcome: 'ok', outputTokens: 10, bytesOut: 900, toolCalls: 1 }),
    ], NOW, 14);
    assert.equal(measured.byWorker['wa'].tokensPerTurn, null, 'a half-present usage event never counts');
    assert.equal(measured.byWorker['wa'].n, 2);
  });

  it('a line without a model id is measured per worker only', () => {
    const measured = computeMeasured([
      line({ worker: 'wa', model: undefined, outcome: 'ok', durationMs: 100, bytesOut: 900, toolCalls: 1 }),
    ], NOW, 14);
    assert.equal(measured.byWorker['wa'].n, 1);
    assert.deepEqual(Object.keys(measured.byWorkerModel), []);
  });

  it('an empty line set measures nothing rather than throwing', () => {
    const measured = computeMeasured([], NOW, 14);
    assert.deepEqual(measured.byWorker, {});
    assert.deepEqual(measured.byWorkerModel, {});
  });
});

// ---------------------------------------------------------------------------
// ingestResearchOutput (SPEC §2.9 ingest rules)
// ---------------------------------------------------------------------------

function emptyMerged(): ReturnType<typeof mergeProfiles> {
  return mergeProfiles(undefined, NOW, {});
}

/** A sourced field: one dated https source, a small change from `base`. */
function sourced(value: number, asOf = '2026-01-05', sources = ['https://example.com/bench']): Record<string, unknown> {
  return { value, asOf, sources };
}

describe('ingestResearchOutput (SPEC §2.9 ingest rules)', () => {
  // `opus` ships `reasoning: 0.8`, so 0.5 is a 0.3 change and 0.85 is a 0.05
  // change. Per operator directive 2026-11-28 (vi-1113539c5971) one dated https
  // source carries either delta; the two-source rule is gone.
  const SHIPPED_REASONING = SHIPPED_PROFILES.models['opus'].strengths['reasoning'];
  const key = 'reasoning';

  it('the fixture model really ships the value strength moves are measured against', () => {
    assert.equal(SHIPPED_REASONING, 0.8);
    assert.equal(emptyMerged().lookup('', 'opus').strengths[key], 0.8);
  });

  it('accepts a sourced field and writes it into researched', () => {
    const out = ingestResearchOutput(
      { models: { opus: { strengths: { [key]: sourced(0.85) } } } },
      emptyProfileStore(),
      emptyMerged(),
      NOW,
    );
    assert.equal(out.accepted, 1);
    assert.deepEqual(out.rejected, []);
    assert.deepEqual(out.store.researched.models['opus'].strengths?.[key], {
      value: 0.85, asOf: '2026-01-05', sources: ['https://example.com/bench'],
    });
  });

  it('rejects a sourceless field and never writes it', () => {
    const out = ingestResearchOutput(
      { models: { opus: { strengths: { [key]: { value: 0.85, asOf: '2026-01-05', sources: [] } } } } },
      emptyProfileStore(),
      emptyMerged(),
      NOW,
    );
    assert.equal(out.accepted, 0);
    assert.deepEqual(out.rejected, [{ path: 'models.opus.strengths.reasoning', why: 'no-source' }]);
    assert.equal(out.store.researched.models['opus'], undefined);
  });

  it('accepts a 0.3 change carrying one source, and still accepts it with two sources on two hostnames', () => {
    const oneSource = ingestResearchOutput(
      { models: { opus: { strengths: { [key]: sourced(0.5) } } } },
      emptyProfileStore(),
      emptyMerged(),
      NOW,
    );
    assert.equal(oneSource.accepted, 1);
    assert.deepEqual(oneSource.rejected, []);
    assert.equal(oneSource.store.researched.models['opus'].strengths?.[key]?.value, 0.5);

    const twoHosts = ingestResearchOutput(
      { models: { opus: { strengths: { [key]: sourced(0.5, '2026-01-05', ['https://example.com/bench', 'https://other.org/bench']) } } } },
      emptyProfileStore(),
      emptyMerged(),
      NOW,
    );
    assert.equal(twoHosts.accepted, 1);
    assert.deepEqual(twoHosts.rejected, []);
    assert.equal(twoHosts.store.researched.models['opus'].strengths?.[key]?.value, 0.5);
  });

  it('accepts a 0.3 change whose two sources share one hostname (no two-site rule)', () => {
    const out = ingestResearchOutput(
      { models: { opus: { strengths: { [key]: sourced(0.5, '2026-01-05', ['https://example.com/a', 'https://example.com/b']) } } } },
      emptyProfileStore(),
      emptyMerged(),
      NOW,
    );
    assert.equal(out.accepted, 1);
    assert.deepEqual(out.rejected, []);
  });

  it('a 0.19 change is accepted with one source, as any delta now is', () => {
    const out = ingestResearchOutput(
      { models: { opus: { strengths: { [key]: sourced(0.61) } } } },
      emptyProfileStore(),
      emptyMerged(),
      NOW,
    );
    assert.equal(out.accepted, 1);
    assert.deepEqual(out.rejected, []);
  });

  it('a single https source with a large (>= 0.2) move lands in researched with its source recorded', () => {
    const out = ingestResearchOutput(
      { models: { opus: { strengths: { [key]: sourced(0.5, '2026-01-05', ['https://example.com/large-move']) } } } },
      emptyProfileStore(),
      emptyMerged(),
      NOW,
    );
    assert.equal(out.accepted, 1);
    assert.deepEqual(out.rejected, []);
    assert.deepEqual(out.store.researched.models['opus'].strengths?.[key], {
      value: 0.5, asOf: '2026-01-05', sources: ['https://example.com/large-move'],
    });
  });

  it('rejects a future asOf', () => {
    const out = ingestResearchOutput(
      { models: { opus: { strengths: { [key]: sourced(0.85, '2026-02-01') } } } },
      emptyProfileStore(),
      emptyMerged(),
      NOW,
    );
    assert.equal(out.accepted, 0);
    assert.deepEqual(out.rejected, [{ path: 'models.opus.strengths.reasoning', why: 'future-date' }]);
  });

  it('rejects a non-https source and an over-long one', () => {
    const nonHttps = ingestResearchOutput(
      { models: { opus: { strengths: { [key]: sourced(0.85, '2026-01-05', ['http://example.com/bench']) } } } },
      emptyProfileStore(),
      emptyMerged(),
      NOW,
    );
    assert.deepEqual(nonHttps.rejected, [{ path: 'models.opus.strengths.reasoning', why: 'bad-source' }]);
    const tooLong = ingestResearchOutput(
      { models: { opus: { strengths: { [key]: sourced(0.85, '2026-01-05', [`https://example.com/${'x'.repeat(300)}`]) } } } },
      emptyProfileStore(),
      emptyMerged(),
      NOW,
    );
    assert.deepEqual(tooLong.rejected, [{ path: 'models.opus.strengths.reasoning', why: 'bad-source' }]);
  });

  it('rejects a malformed field as shape and keeps the good sibling', () => {
    const out = ingestResearchOutput(
      { models: { opus: { strengths: { [key]: { value: 'high', asOf: '2026-01-05', sources: ['https://example.com/b'] } } } } },
      emptyProfileStore(),
      emptyMerged(),
      NOW,
    );
    assert.equal(out.accepted, 0);
    assert.deepEqual(out.rejected, [{ path: 'models.opus.strengths.reasoning', why: 'shape' }]);
  });

  it('rejects an unknown strength key as shape', () => {
    const out = ingestResearchOutput(
      { models: { opus: { strengths: { vibes: sourced(0.85) } } } },
      emptyProfileStore(),
      emptyMerged(),
      NOW,
    );
    assert.deepEqual(out.rejected, [{ path: 'models.opus.strengths.vibes', why: 'shape' }]);
  });

  it('ingests cli capabilities and context_window alongside strengths', () => {
    const out = ingestResearchOutput(
      {
        models: { opus: { context_window: { value: 200_000, asOf: '2026-01-05', sources: ['https://example.com/spec'] } } },
        clis: { wa: { capabilities: { tools: { value: true, asOf: '2026-01-05', sources: ['https://example.com/cli'] } } } },
      },
      emptyProfileStore(),
      emptyMerged(),
      NOW,
    );
    assert.equal(out.accepted, 2);
    assert.equal(out.store.researched.models['opus'].context_window?.value, 200_000);
    assert.equal(out.store.researched.clis['wa'].capabilities['tools'].value, true);
  });

  it('a rejected field never disturbs the values already in the store, and the input store is not mutated', () => {
    const store: ProfileStoreFile = {
      ...emptyProfileStore(),
      researched: { models: { opus: { strengths: { [key]: { value: 0.7, asOf: '2025-12-01', sources: ['https://example.com/old'] } } } }, clis: {} },
    };
    const out = ingestResearchOutput(
      { models: { opus: { strengths: { [key]: { value: 0.9, asOf: '2026-02-01', sources: ['https://example.com/new'] } } } } },
      store,
      emptyMerged(),
      NOW,
    );
    assert.equal(out.accepted, 0);
    assert.equal(out.store.researched.models['opus'].strengths?.[key]?.value, 0.7);
    assert.equal(store.researched.models['opus'].strengths?.[key]?.value, 0.7, 'the caller keeps its own store');
    assert.notEqual(out.store, store);
  });

  it('garbage input ingests nothing and throws nothing', () => {
    for (const raw of [null, 'nope', 42, [], { models: 7 }, { clis: 9 }]) {
      const out = ingestResearchOutput(raw, emptyProfileStore(), emptyMerged(), NOW);
      assert.equal(out.accepted, 0);
      assert.deepEqual(out.store.researched, { models: {}, clis: {} });
    }
  });
});

// ---------------------------------------------------------------------------
// buildResearchInput / spawnResearch
// ---------------------------------------------------------------------------

describe('buildResearchInput (SPEC §2.9 roster)', () => {
  it('lists the distinct model ids of the table rows (explicit model, workerDefaults and alias all snap to one id) and every worker name', () => {
    const input = buildResearchInput(cfgWithTable(), emptyMerged());
    assert.deepEqual(input.models, ['sonnet'], 'three rows, one distinct shipped model id');
    assert.deepEqual(input.clis, ['wa', 'claude', 'wb']);
    assert.deepEqual(input.current, { models: {}, clis: {} });
  });

  it('carries a researched-only model id the shipped layer has never heard of', () => {
    const store: ProfileStoreFile = {
      ...emptyProfileStore(),
      researched: { models: { ma: { strengths: { coding: { value: 0.7, asOf: '2025-12-01', sources: ['https://example.com/old'] } } } }, clis: {} },
    };
    const merged = mergeProfiles(store, NOW, {});
    const input = buildResearchInput(
      { table: [{ worker: 'wc', model: 'ma', max_tier: 'standard', max_score: 3 }] },
      merged,
      store,
    );
    assert.deepEqual(input.models, ['ma']);
    assert.deepEqual(input.clis, ['wc']);
    assert.equal(input.current.models['ma'].strengths?.['coding']?.value, 0.7);
  });

  it('a row naming a model nothing knows is not researched', () => {
    const input = buildResearchInput(
      { table: [{ worker: 'wa', model: 'not-a-model', max_tier: 'standard', max_score: 3 }] },
      emptyMerged(),
    );
    assert.deepEqual(input.models, []);
    assert.deepEqual(input.clis, ['wa']);
  });

  it('an absent model_router block yields empty lists, never a throw', () => {
    const input = buildResearchInput(undefined, emptyMerged());
    assert.deepEqual(input.models, []);
    assert.deepEqual(input.clis, []);
  });

  it('appends workers the routing table does not carry, resolves their shipped defaults and dedups', () => {
    const input = buildResearchInput(cfgWithTable(), emptyMerged(), undefined, ['kgzclaude', 'wa', '', 'kgzclaude']);
    assert.deepEqual(input.clis, ['wa', 'claude', 'wb', 'kgzclaude'], 'wa dedups against the table, blanks drop');
    assert.deepEqual(input.models, ['sonnet', 'glm-5.3-flash'], 'the extra worker contributes its shipped default');
  });

  it('an extra worker with no shipped default still joins clis without a model id', () => {
    const input = buildResearchInput(cfgWithTable(), emptyMerged(), undefined, ['wb', 'wx']);
    assert.deepEqual(input.clis, ['wa', 'claude', 'wb', 'wx']);
    assert.deepEqual(input.models, ['sonnet']);
  });
});

describe('spawnResearch (SPEC §2.14 step 4 shape)', () => {
  it('spawns a detached `pa run <skill> --prompt-args "input=… output=…"` exactly once', async () => {
    const calls: Array<{ file: string; args: string[]; opts: Record<string, unknown> }> = [];
    const res = await spawnResearch(
      { inputPath: 'D:/pa-home/model-profile-research/input.json', outputPath: 'D:/pa-home/model-profile-research/output.json' },
      {
        repoRootFn: async () => 'D:/repo',
        spawnFn: ((file: string, args: string[], opts: Record<string, unknown>) => {
          calls.push({ file, args, opts });
          return { pid: 4242, unref: () => { calls.push({ file: 'unref', args: [], opts: {} }); } };
        }) as never,
      },
    );
    assert.equal(calls.length, 2, 'one spawn plus its unref');
    assert.equal(calls[0].file, process.execPath);
    assert.deepEqual(calls[0].args, [
      // `join` is the platform separator on both sides — the spawn shape is the
      // argv, not a Windows-vs-POSIX path spelling.
      join('D:/repo', 'pa', 'dist', 'bin', 'pa.js'),
      'run',
      RESEARCH_SKILL,
      '--prompt-args',
      'input=D:/pa-home/model-profile-research/input.json output=D:/pa-home/model-profile-research/output.json',
    ]);
    assert.equal(calls[0].opts.detached, true);
    assert.equal(calls[0].opts.windowsHide, true);
    assert.equal(calls[0].opts.stdio, 'ignore');
    assert.equal(calls[1].file, 'unref');
    assert.equal(res.spawned, true);
    assert.equal(res.pid, 4242);
    assert.equal(RESEARCH_SKILL, 'model-profile-research');
  });

  it('reports a spawn failure instead of throwing', async () => {
    const res = await spawnResearch(
      { inputPath: 'D:/p/in.json', outputPath: 'D:/p/out.json' },
      {
        repoRootFn: async () => 'D:/repo',
        spawnFn: (() => { throw new Error('no worker'); }) as never,
      },
    );
    assert.equal(res.spawned, false);
    assert.match(String(res.error), /no worker/);
  });
});

// ---------------------------------------------------------------------------
// the research job (SPEC §4.19 Edit 2)
// ---------------------------------------------------------------------------

interface SpawnCall { inputPath: string; outputPath: string }

function fakeSpawn(calls: SpawnCall[]): typeof spawnResearch {
  return (async (args: { inputPath: string; outputPath: string }) => {
    calls.push(args);
    return { spawned: true, pid: 99, argv: [] };
  }) as unknown as typeof spawnResearch;
}

describe('runProfileResearch (SPEC §4.19 Edit 2)', () => {
  it('skips with `no-router` when there is no model_router block', async () => {
    const calls: SpawnCall[] = [];
    const res = await runProfileResearch(
      { now: NOW, everyMs: DAY_MS },
      { loadConfigFn: async () => ({ workers: [] } as unknown as PaConfig), spawnFn: fakeSpawn(calls) },
    );
    assert.deepEqual(res, { touched: 0, detail: { skipped: 'no-router' } });
    assert.equal(calls.length, 0);
    assert.equal(existsSync(profileResearchInputPath()), false, 'a skip writes nothing');
  });

  it('skips with `not-research-day` on a day other than research_weekday', async () => {
    const calls: SpawnCall[] = [];
    const res = await runProfileResearch(
      { now: NOW, everyMs: DAY_MS },
      {
        loadConfigFn: async () => paConfig(cfgWithTable({ profiles: { research_weekday: (NOW_WEEKDAY + 1) % 7 } })),
        spawnFn: fakeSpawn(calls),
      },
    );
    assert.deepEqual(res, { touched: 0, detail: { skipped: 'not-research-day' } });
    assert.equal(calls.length, 0);
    assert.equal(existsSync(profileResearchInputPath()), false);
  });

  it('skips with `recent` while the last run is younger than 6 days', async () => {
    const calls: SpawnCall[] = [];
    await writeProfileState({ lastStartedAt: new Date(NOW - 6 * DAY_MS + 60_000).toISOString() });
    const res = await runProfileResearch(
      { now: NOW, everyMs: DAY_MS },
      {
        loadConfigFn: async () => paConfig(cfgWithTable({ profiles: { research_weekday: RESEARCH_WEEKDAY } })),
        spawnFn: fakeSpawn(calls),
      },
    );
    assert.deepEqual(res, { touched: 0, detail: { skipped: 'recent' } });
    assert.equal(calls.length, 0);
  });

  it('spawns exactly once otherwise, writes the PT9 input and records lastStartedAt', async () => {
    const calls: SpawnCall[] = [];
    const res = await runProfileResearch(
      { now: NOW, everyMs: DAY_MS },
      {
        loadConfigFn: async () => paConfig(cfgWithTable({ profiles: { research_weekday: RESEARCH_WEEKDAY } })),
        spawnFn: fakeSpawn(calls),
      },
    );
    assert.equal(calls.length, 1);
    assert.equal(calls[0].inputPath, profileResearchInputPath());
    assert.equal(calls[0].outputPath, profileResearchOutputPath());
    assert.equal(res.touched, 1);
    assert.equal(res.detail?.['spawned'], true);

    const written = JSON.parse(readFileSync(profileResearchInputPath(), 'utf8')) as { models: string[]; clis: string[]; current: unknown };
    assert.deepEqual(written.models, ['sonnet']);
    assert.deepEqual(written.clis, ['wa', 'claude', 'wb']);
    assert.deepEqual(written.current, { models: {}, clis: {} });

    const state = await readProfileResearchState();
    assert.equal(state?.lastStartedAt, new Date(NOW).toISOString());
  });

  it('a run EXACTLY 6 days old is eligible again (the comparison is strictly-less-than)', async () => {
    const calls: SpawnCall[] = [];
    await writeProfileState({ lastStartedAt: new Date(NOW - 6 * DAY_MS).toISOString() });
    const res = await runProfileResearch(
      { now: NOW, everyMs: DAY_MS },
      {
        loadConfigFn: async () => paConfig(cfgWithTable({ profiles: { research_weekday: RESEARCH_WEEKDAY } })),
        spawnFn: fakeSpawn(calls),
      },
    );
    assert.equal(res.detail?.['skipped'], undefined);
    assert.equal(calls.length, 1);
  });

  it('an unreadable config is a no-op pass, never a throw', async () => {
    const calls: SpawnCall[] = [];
    const res = await runProfileResearch(
      { now: NOW, everyMs: DAY_MS },
      { loadConfigFn: async () => { throw new Error('unreadable'); }, spawnFn: fakeSpawn(calls) },
    );
    assert.equal(res.touched, 0);
    assert.equal(res.detail?.['skipped'], 'disabled');
    assert.equal(calls.length, 0);
  });

  it('a failed spawn is reported and started nothing', async () => {
    const res = await runProfileResearch(
      { now: NOW, everyMs: DAY_MS },
      {
        loadConfigFn: async () => paConfig(cfgWithTable({ profiles: { research_weekday: RESEARCH_WEEKDAY } })),
        spawnFn: (async () => ({ spawned: false, error: 'spawn failed' })) as unknown as typeof spawnResearch,
      },
    );
    assert.equal(res.touched, 0);
    assert.equal(res.detail?.['spawned'], false);
  });

  it('interval mode (research_every_days) bypasses the weekday gate and spawns on any day', async () => {
    const calls: SpawnCall[] = [];
    // NOW_WEEKDAY + 1 is NOT the legacy research day, so this passes only if the
    // weekday gate is bypassed in interval mode.
    const res = await runProfileResearch(
      { now: NOW, everyMs: DAY_MS },
      {
        loadConfigFn: async () => paConfig(cfgWithTable({ profiles: { research_weekday: (NOW_WEEKDAY + 1) % 7, research_every_days: 1 } })),
        spawnFn: fakeSpawn(calls),
      },
    );
    assert.equal(res.detail?.['skipped'], undefined);
    assert.equal(calls.length, 1);
    const written = JSON.parse(readFileSync(profileResearchInputPath(), 'utf8')) as { clis: string[] };
    assert.deepEqual(written.clis, ['wa', 'claude', 'wb'], 'no configured workers means the roster is the table alone');
  });

  it('interval mode skips with `recent` until the last start is every_days - 4h old', async () => {
    const calls: SpawnCall[] = [];
    // 19h old: inside the 20h daily window — skipped even though a full day's
    // tick cadence would happily re-run it.
    await writeProfileState({ lastStartedAt: new Date(NOW - 19 * 3_600_000).toISOString() });
    const early = await runProfileResearch(
      { now: NOW, everyMs: DAY_MS },
      {
        loadConfigFn: async () => paConfig(cfgWithTable({ profiles: { research_every_days: 1 } })),
        spawnFn: fakeSpawn(calls),
      },
    );
    assert.deepEqual(early, { touched: 0, detail: { skipped: 'recent' } });
    assert.equal(calls.length, 0);

    // Exactly 20h old: eligible (the comparison is strictly-less-than).
    await writeProfileState({ lastStartedAt: new Date(NOW - 20 * 3_600_000).toISOString() });
    const due = await runProfileResearch(
      { now: NOW, everyMs: DAY_MS },
      {
        loadConfigFn: async () => paConfig(cfgWithTable({ profiles: { research_every_days: 1 } })),
        spawnFn: fakeSpawn(calls),
      },
    );
    assert.equal(due.detail?.['skipped'], undefined);
    assert.equal(calls.length, 1);
  });

  it('interval mode carries the full configured fleet, including workers the routing table omits', async () => {
    const calls: SpawnCall[] = [];
    const cfg = paConfig(cfgWithTable({ profiles: { research_every_days: 1 } }));
    cfg.workers = [
      { name: 'wa' },
      { name: 'kgzclaude' },
      { name: 'kgqclaude' },
      { name: '' },
      { nope: true },
    ] as never;
    await runProfileResearch({ now: NOW, everyMs: DAY_MS }, { loadConfigFn: async () => cfg, spawnFn: fakeSpawn(calls) });
    assert.equal(calls.length, 1);
    const written = JSON.parse(readFileSync(profileResearchInputPath(), 'utf8')) as { models: string[]; clis: string[] };
    assert.deepEqual(written.clis, ['wa', 'claude', 'wb', 'kgzclaude', 'kgqclaude']);
    assert.deepEqual(written.models, ['sonnet', 'glm-5.3-flash', 'qwen3.8-27b']);
  });

  it('the job is declared with the §2.14 row-5 cadence and gate', () => {
    assert.equal(modelProfileResearchJob.name, 'model-profile-research');
    assert.equal(modelProfileResearchJob.host, 'pa');
    assert.equal(modelProfileResearchJob.everyMs, DAY_MS);
    assert.equal(modelProfileResearchJob.runWhen, 'idle');
    assert.equal(modelProfileResearchJob.dueAtClock, '02:00');
    assert.equal(modelProfileResearchJob.deadlineClock, '06:00');
    assert.equal(modelProfileResearchJob.destructive, false);
    assert.equal(modelProfileResearchJob.shedWhenDegraded, true);
    assert.deepEqual(modelProfileResearchJob.targets, []);
  });
});

// ---------------------------------------------------------------------------
// the config parser seam (the job tests inject loadConfigFn, so the parser
// itself needs its own coverage — a knob the parser drops silently no-ops in
// production while every job-level test stays green)
// ---------------------------------------------------------------------------

describe('parseProfilesBlock (config seam)', () => {
  it('research_every_days survives parsing — the daily-cadence knob must not be dropped', () => {
    const parsed = parseProfilesBlock({ enabled: true, research_weekday: 6, research_every_days: 1 });
    assert.equal('enabled' in parsed, false, 'a retired enabled key is not parsed');
    assert.equal(parsed.research_weekday, 6);
    assert.equal(parsed.research_every_days, 1);
  });

  it('research_every_days outside 1-365 is dropped, and an absent knob leaves the field unset', () => {
    assert.equal(parseProfilesBlock({ research_every_days: 0 })?.research_every_days, undefined);
    assert.equal(parseProfilesBlock({ research_every_days: 400 })?.research_every_days, undefined);
    assert.equal(parseProfilesBlock({})?.research_every_days, undefined);
  });
});

// ---------------------------------------------------------------------------
// the recalibrate job (SPEC §4.19 Edit 3)
// ---------------------------------------------------------------------------

async function writeProfileState(state: Record<string, unknown>): Promise<void> {
  mkdirSync(profileResearchDir(), { recursive: true });
  writeFileSync(profileResearchStatePath(), JSON.stringify(state), 'utf8');
}

/** Write PT9 output.json and stamp its mtime to `mtimeMs`. */
async function writeResearchOutput(payload: unknown, mtimeMs: number): Promise<void> {
  mkdirSync(profileResearchDir(), { recursive: true });
  writeFileSync(profileResearchOutputPath(), JSON.stringify(payload), 'utf8');
  const d = new Date(mtimeMs);
  utimesSync(profileResearchOutputPath(), d, d);
}

describe('runProfileRecalibrate (SPEC §4.19 Edit 3)', () => {
  const config = paConfig(cfgWithTable({ profiles: { window_days: 14, max_age_days: 45, min_samples: 20 } }));

  it('ingests a fresh output, recomputes measured and writes PT8', async () => {
    await writeResearchOutput(
      { models: { ma: { strengths: { coding: sourced(0.85) } } } },
      NOW - 60_000,
    );
    const res = await runProfileRecalibrate(
      { now: NOW, everyMs: DAY_MS },
      { loadConfigFn: async () => config, readTelemetryFn: async () => thirtyLines() },
    );
    assert.equal(res.detail?.['output'], 'ingested');
    assert.equal(res.detail?.['ingested'], 1);
    assert.deepEqual(res.detail?.['rejected'], []);

    const store = await readProfileStore();
    assert.ok(store, 'PT8 exists after the recalibrate pass');
    assert.equal(store.researched.models['ma'].strengths?.['coding']?.value, 0.85);
    assert.equal(store.measured.byWorker['wa'].n, 20);
    assert.equal(store.measured.window_days, 14);

    const state = await readProfileResearchState();
    assert.ok(state?.lastIngestedAt, 'lastIngestedAt recorded');
    assert.equal(Date.parse(state.lastIngestedAt as string), NOW - 60_000);
  });

  it('recomputes measured and writes PT8 even with no output at all (it always runs)', async () => {
    const res = await runProfileRecalibrate(
      { now: NOW, everyMs: DAY_MS },
      { loadConfigFn: async () => config, readTelemetryFn: async () => thirtyLines() },
    );
    assert.equal(res.detail?.['output'], 'none');
    assert.equal(res.detail?.['ingested'], 0);
    const store = await readProfileStore();
    assert.ok(store);
    assert.equal(store.measured.byWorker['wb'].n, 7);
  });

  it('does not re-ingest an output that is not newer than lastIngestedAt', async () => {
    await writeProfileState({ lastIngestedAt: new Date(NOW - 10_000).toISOString() });
    await writeResearchOutput({ models: { ma: { strengths: { coding: sourced(0.85) } } } }, NOW - 60_000);
    const res = await runProfileRecalibrate(
      { now: NOW, everyMs: DAY_MS },
      { loadConfigFn: async () => config, readTelemetryFn: async () => [] },
    );
    assert.equal(res.detail?.['output'], 'stale');
    assert.equal(res.detail?.['ingested'], 0);
    const store = await readProfileStore();
    assert.equal(store?.researched?.models?.['ma'], undefined);
  });

  it('treats an output whose mtime EQUALS lastIngestedAt as stale — only a STRICTLY newer file is ingested', async () => {
    const mtimeMs = NOW - 60_000;
    await writeProfileState({ lastIngestedAt: new Date(mtimeMs).toISOString() });
    await writeResearchOutput({ models: { ma: { strengths: { coding: sourced(0.85) } } } }, mtimeMs);
    const res = await runProfileRecalibrate(
      { now: NOW, everyMs: DAY_MS },
      { loadConfigFn: async () => config, readTelemetryFn: async () => [] },
    );
    assert.equal(res.detail?.['output'], 'stale', 'the boundary equality is stale, not a re-ingest');
    assert.equal(res.detail?.['ingested'], 0);
    const store = await readProfileStore();
    assert.equal(store?.researched?.models?.['ma'], undefined);
  });

  it('counts a rejected field and leaves the store without it', async () => {
    await writeResearchOutput({ models: { ma: { strengths: { coding: { value: 0.85, asOf: '2026-02-01', sources: ['https://example.com/x'] } } } } }, NOW - 60_000);
    const res = await runProfileRecalibrate(
      { now: NOW, everyMs: DAY_MS },
      { loadConfigFn: async () => config, readTelemetryFn: async () => [] },
    );
    assert.equal(res.detail?.['ingested'], 0);
    assert.deepEqual(res.detail?.['rejected'], [{ path: 'models.ma.strengths.coding', why: 'future-date' }]);
    const store = await readProfileStore();
    assert.equal(store?.researched?.models?.['ma'], undefined);
  });

  it('an unreadable output file is reported, never thrown, and never ingested', async () => {
    mkdirSync(profileResearchDir(), { recursive: true });
    writeFileSync(profileResearchOutputPath(), '{ not json', 'utf8');
    const res = await runProfileRecalibrate(
      { now: NOW, everyMs: DAY_MS },
      { loadConfigFn: async () => config, readTelemetryFn: async () => [] },
    );
    assert.equal(res.detail?.['output'], 'unreadable');
    assert.equal(res.detail?.['ingested'], 0);
  });

  it('runs against a missing PA_HOME store (fresh install) without a throw', async () => {
    const res = await runProfileRecalibrate(
      { now: NOW, everyMs: DAY_MS },
      { loadConfigFn: async () => paConfig(undefined), readTelemetryFn: async () => [] },
    );
    assert.equal(res.touched, 1);
    const store = await readProfileStore();
    assert.equal(store?.schemaVersion, 1);
    assert.deepEqual(store?.measured?.byWorker, {});
  });

  it('an unreadable config is a no-op pass, never a throw', async () => {
    const res = await runProfileRecalibrate(
      { now: NOW, everyMs: DAY_MS },
      { loadConfigFn: async () => { throw new Error('unreadable'); }, readTelemetryFn: async () => [] },
    );
    assert.equal(res.touched, 0);
    assert.equal(res.detail?.['skipped'], 'config-unreadable');
  });

  it('measures over the last window_days of the real telemetry file by default', async () => {
    mkdirSync(home, { recursive: true });
    const rows = thirtyLines().map((l) => JSON.stringify(l)).join('\n') + '\n';
    writeFileSync(join(home, 'model-router-telemetry.jsonl'), rows, 'utf8');
    const res = await runProfileRecalibrate({ now: NOW, everyMs: DAY_MS }, { loadConfigFn: async () => config });
    assert.equal(res.detail?.['output'], 'none');
    const store = await readProfileStore();
    assert.equal(store?.measured?.byWorker?.['wa'].n, 20);
    const lines = await readTelemetryLines(0);
    assert.equal(lines.length, 30, 'the fixture really is 30 lines on disk');
  });

  it('the job is declared with the §2.14 row-4 cadence and gate', () => {
    assert.equal(modelProfileRecalibrateJob.name, 'model-profile-recalibrate');
    assert.equal(modelProfileRecalibrateJob.host, 'pa');
    assert.equal(modelProfileRecalibrateJob.everyMs, DAY_MS);
    assert.equal(modelProfileRecalibrateJob.runWhen, 'idle');
    assert.equal(modelProfileRecalibrateJob.dueAtClock, '03:30');
    assert.equal(modelProfileRecalibrateJob.deadlineClock, '08:00');
    assert.equal(modelProfileRecalibrateJob.destructive, false);
    assert.equal(modelProfileRecalibrateJob.shedWhenDegraded, true);
    assert.deepEqual(modelProfileRecalibrateJob.targets, []);
  });
});