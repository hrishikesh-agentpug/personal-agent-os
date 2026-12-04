/**
 * The PWA lane's per-hop MODEL provenance (no-defaults wave, 2026-10-29;
 * WP-O regression probe, 2026-11-06 — cases HM1..HM3).
 *
 * The lane dispatch decision answers WHO serves; the per-hop model rides the
 * bag's `hops` (S17) and reaches the worker as `PA_WORKER_MODEL` env. The
 * model's ONE source is `model-catalog.json` through `resolveHopModel`
 * (R0-R4); the policy table's `model:` column is the INERT config pin —
 * provenance may never be fed from it while the catalog knows the worker
 * (honesty rule: model = served > pin actually passed > NULL).
 *
 *   HM1  catalog entry present -> PA_WORKER_MODEL is the RESOLVED catalog
 *        candidate (the table row names no model, so a degraded catalog read
 *        — the suspected regression mechanism — would leave the env null)
 *   HM2  catalog present, no entry for the winning worker -> the row's model:
 *        an entry-less worker is R0 (the catalog has nothing to say) — the
 *        row fallback fires exactly as when the file is absent. The pin is
 *        suppressed only when the catalog SPOKE for the worker and found no
 *        eligible model (allDisabled — and then the worker is skipped from
 *        the candidate pool pre-probe anyway, router step 4)
 *   HM3  catalog file absent -> the R0 fail-open floor: the row's model
 *        (pre-model-SOT byte-identical behavior), the ONLY arm a pin may ride
 *
 * Driven with the REAL pa surface (`loadEnginePa()`), the REAL
 * `decideLaneDispatch`, the REAL `runWithFailover` and REAL fake workers —
 * node subprocesses that append what they ACTUALLY saw (env + argv). Same
 * harness contract as `lane-brain-carry.test.ts` (LC): temp PA_HOME per case
 * pins every pa/dist read; `listWorkerPids`/`stopWorkerByResource`/
 * `getProcessSnapshot` spied; `loadSecrets` stubbed to {}; synthetic ids only.
 */

import { describe, it, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { loadEnginePa, type PaSurface } from '../channel-engine.js';
import { prepareLaneDispatch, type LaneDispatch, type LaneExecutorDeps } from '../lane-executor.js';
import type { TypeSafeRequest, TypeSafeResult } from '../../../../pa/dist/src/lib/typesafe-client.js';
import type { LaneDispatchInput } from '../../../../pa/dist/src/lib/model-router/dispatch-decision.js';

// Synthetic fixture facts (SPEC §1: synthetic ids only).
const CHAT_ID = 0;
const THREAD_ID = 7;
const LANE = `${CHAT_ID}_${THREAD_ID}`;
const TASK = 'vi-00000000000c';
const ISO = '2026-10-01T09:00:00.000Z';

/** The catalog's answer for the winning worker. The table row deliberately
 *  names NO model, so this value can only have come from the catalog seam. */
const CATALOG_MODEL = 'wc-strong';

interface Fixture {
  dir: string;      // scratch PA_HOME
  viDir: string;    // <dir>/voice-inbox (the lane store)
  cleanup: () => void;
}

function makeFixture(): Fixture {
  const dir = mkdtempSync(join(tmpdir(), 'vi-lane-hop-'));
  const viDir = join(dir, 'voice-inbox');
  mkdirSync(viDir, { recursive: true });
  return { dir, viDir, cleanup: () => rmSync(dir, { recursive: true, force: true }) };
}

let restoreEnv: (() => void) | undefined;

function pinEnv(dir: string): void {
  const names: Record<string, string | undefined> = {
    PA_HOME: dir,
    TYPESAFE_API_KEY: undefined,   // the ask is injected — never a real key
    TYPESAFE_BASE_URL: undefined,
    PA_NOTIFY_DISABLED: '1',       // an exhausted cascade must never page
    PA_VOICE_INBOX_PWA_LANE_MAX_RUNNING: undefined,
  };
  const prev = new Map<string, string | undefined>();
  for (const [k, v] of Object.entries(names)) {
    prev.set(k, process.env[k]);
    if (v === undefined) delete process.env[k];
    else process.env[k] = v;
  }
  restoreEnv = () => {
    for (const [k, v] of prev) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
  };
}

afterEach(() => {
  restoreEnv?.();
  restoreEnv = undefined;
});

// ---------------------------------------------------------------------------
// Fake workers: a subprocess that reports what it actually saw
// ---------------------------------------------------------------------------

/** A fake worker that reports what it actually saw (the .cjs FILE form — the
 *  Windows spawn path mangles inline multi-line `-e`). */
function writeFakeWorker(dir: string): void {
  const scriptPath = join(dir, 'lane-worker.cjs');
  const out = [
    "const fs = require('node:fs');",
    'let d = "";',
    "process.stdin.on('data', (c) => { d += c; });",
    "process.stdin.on('end', () => {",
    "  const name = process.argv[2] || 'unknown';",
    "  fs.writeFileSync(",
    "    require('node:path').join(" + JSON.stringify(dir) + ", 'ran-' + name + '.json'),",
    '    JSON.stringify({',
    '      name,',
    '      env: {',
    '        PA_WORKER_CLI: process.env.PA_WORKER_CLI ?? null,',
    '        PA_WORKER_MODEL: process.env.PA_WORKER_MODEL ?? null,',
    '        PA_ROUTING_DECISION: process.env.PA_ROUTING_DECISION ?? null,',
    '      },',
    '      argv: process.argv.slice(2),',
    '    }));',
    `  process.stdout.write(Buffer.from(${JSON.stringify(Buffer.from('lane worker done', 'utf8').toString('base64'))}, 'base64').toString('utf8'));`,
    '  process.exitCode = 0;',
    '});',
    '',
  ].join('\n');
  writeFileSync(scriptPath, out, 'utf8');
}

/** Worker configs. `wc` is the brain's pick; the rows name NO `model` —
 *  exactly the live zclaude shape, so any model the worker saw came from the
 *  catalog seam, never from the table. */
function workerDefs(dir: string): unknown[] {
  const scriptPath = join(dir, 'lane-worker.cjs').replace(/\\/g, '/');
  const worker = (name: string, priority: number) => ({
    name,
    command: 'node',
    args: [scriptPath, name],
    input_mode: 'stdin-text',
    output_format: 'text',
    check: 'echo ok',
    rate_limit_patterns: [],
    priority,
    state_dir: '/nonexistent/path',
    state_pattern: '*.jsonl',
  });
  return [worker('wa', 1), worker('wb', 2), worker('wc', 3)];
}

/** The router block a decided turn runs under. */
function routerBlock(over: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    table: [
      { worker: 'wa', max_tier: 'quick_lookup', max_score: 2 },
      { worker: 'wb', max_tier: 'standard', max_score: 4 },
      // The winning row: NO model column — the inert-pin shape.
      { worker: 'wc', max_tier: 'standard', max_score: 4 },
    ],
    shadow_path: 'SHADOW',
    ...over,
  };
}

function writeConfig(fx: Fixture, over: Record<string, unknown> = {}): void {
  const cfg: Record<string, unknown> = {
    workers: workerDefs(fx.dir),
    ...over,
  };
  const text = JSON.stringify(cfg, (key, value) => (value === 'SHADOW' ? join(fx.dir, 'shadow.jsonl') : value), 2);
  writeFileSync(join(fx.dir, 'config.yaml'), text, 'utf8');
}

/** Seed `model-catalog.json` in the scratch PA_HOME (the ONE roster
 *  authority). `omitWc` drops the winning worker's entry for HM2. */
function writeCatalog(fx: Fixture, omitWc = false): void {
  const workers: Record<string, unknown> = {
    wa: { live: ['wa-1'], source: 'test fixture', probed: false },
  };
  if (!omitWc) {
    workers.wc = {
      live: [CATALOG_MODEL, 'wc-fast'],
      default: CATALOG_MODEL,
      source: 'test fixture',
      probed: false,
    };
  }
  writeFileSync(
    join(fx.dir, 'model-catalog.json'),
    JSON.stringify({ version: 1, generatedAt: ISO, workers, deprecated: {} }),
    'utf8',
  );
}

// ---------------------------------------------------------------------------
// The canned router ask (tier standard / score 3 -> the catalog-default arm)
// ---------------------------------------------------------------------------

let modelAsks: TypeSafeRequest[] = [];

function cannedAsk(req: TypeSafeRequest): Promise<TypeSafeResult> {
  modelAsks.push(req);
  const answers: Record<string, unknown> = {};
  for (const [id, q] of Object.entries(req.questions ?? {})) {
    if (q?.type !== 'choice') {
      answers[id] = { noul: 0.5 };
      continue;
    }
    const options = Object.keys((q as { criteria?: Record<string, unknown> }).criteria ?? {});
    if (options.length === 0) continue;
    if (id === 'tier') {
      const choice = options.includes('standard') ? 'standard' : options[0];
      answers.tier = { type: 'choice', choice, probabilities: uniform(options, choice, 0.9), confidence: 0.9 };
      continue;
    }
    if (id === 'score') {
      const choice = options.includes('3') ? '3' : options[0];
      answers.score = { type: 'choice', choice, probabilities: uniform(options, choice, 0.9), confidence: 0.9 };
      continue;
    }
    if (id === 'chain') {
      answers.chain = {
        type: 'choice',
        choice: options.includes('wc') ? 'wc' : options[0],
        probabilities: chainProbabilities(options),
        confidence: 0.9,
      };
      continue;
    }
    answers[id] = { type: 'choice', choice: options[0], probabilities: uniform(options, options[0], 0.5), confidence: 0.5 };
  }
  return Promise.resolve({
    ok: true,
    answers,
    usage: { inputTokens: 1, outputTokens: 1 },
    latencyMs: 1,
    status: 200,
    retries: 0,
  } as TypeSafeResult);
}

function uniform(options: string[], choice: string, weight: number): Record<string, number> {
  const out: Record<string, number> = {};
  for (const o of options) {
    out[o] = o === choice ? weight : 0.05;
  }
  return out;
}

/** wc > wa > wb. Any option the table did not name still needs a probability
 *  (the client rejects a missing one) — it ranks last. */
function chainProbabilities(options: string[]): Record<string, number> {
  const rank = ['wc', 'wa', 'wb'];
  const out: Record<string, number> = {};
  for (const o of options) {
    const r = rank.indexOf(o);
    out[o] = r >= 0 ? 0.7 - r * 0.2 : 0.05;
  }
  return out;
}

// ---------------------------------------------------------------------------
// The REAL pa surface, hermetically bounded
// ---------------------------------------------------------------------------

interface SurfaceHarness {
  pa: PaSurface;
  decided: LaneDispatchInput[];
}

/** REAL modules, production decision table; only process-boundary seams are
 *  faked (live registry reads, secret loads) and the model ask is canned. */
async function makeSurface(): Promise<SurfaceHarness> {
  const real = await loadEnginePa();
  const decided: LaneDispatchInput[] = [];
  const realDecide = real.decideLaneDispatch;
  assert.ok(realDecide !== undefined, 'loadEnginePa must fill decideLaneDispatch');
  return {
    pa: {
      ...real,
      loadSecrets: async () => ({}),
      listWorkerPids: async () => [],
      getProcessSnapshot: async () => new Map(),
      stopWorkerByResource: async () => 0,
      decideLaneDispatch: async (input: LaneDispatchInput) => {
        decided.push(input);
        return realDecide({
          ...input,
          ask: cannedAsk,
          // Never touch a ledger: the lane's own text stands in for it.
          readRequests: () => new Map(),
        });
      },
    },
    decided,
  };
}

/** One dispatch through the REAL path: prepare (prompt + decision + options)
 *  → runWithFailover. */
async function driveOne(fx: Fixture, h: SurfaceHarness): Promise<void> {
  const paConfig = await h.pa.loadConfig();
  const deps: LaneExecutorDeps = {
    pa: h.pa,
    voiceInboxDir: fx.viDir,
    paHomeDir: fx.dir,
    topicDefaults: paConfig.topic_defaults,
    maxConcurrentPerLane: 1,
    logFn: () => {},
  };
  const job: LaneDispatch = {
    key: LANE,
    th: 1,
    resource: `pwa-${LANE}-th1`,
    task_ids: [TASK],
    text: 'rerun the scoped tests and report the pass count',
    q_id: 'q-1',
    started_at: ISO,
    queued_ts: ISO,
  };
  const { prompt, options } = await prepareLaneDispatch(job, deps, () => {});
  await h.pa.runWithFailover(prompt, options as never);
}

interface RanRecord {
  name: string;
  env: {
    PA_WORKER_CLI: string | null;
    PA_WORKER_MODEL: string | null;
    PA_ROUTING_DECISION: string | null;
  };
  argv: string[];
}

function ranRecords(fx: Fixture): Map<string, RanRecord> {
  const out = new Map<string, RanRecord>();
  for (const f of readdirSync(fx.dir)) {
    if (!f.startsWith('ran-') || !f.endsWith('.json')) continue;
    out.set(f.slice(4, -5), JSON.parse(readFileSync(join(fx.dir, f), 'utf8')) as RanRecord);
  }
  return out;
}

function ranNames(fx: Fixture): string[] {
  return [...ranRecords(fx).values()].map((r) => r.name).sort();
}

/** A fresh case: scratch home, pinned env, fake worker script, real surface. */
async function scenario(
  write: (fx: Fixture) => void,
): Promise<{ fx: Fixture; h: SurfaceHarness; drive: () => Promise<void> }> {
  const fx = makeFixture();
  pinEnv(fx.dir);
  writeFakeWorker(fx.dir);
  write(fx);
  modelAsks = [];
  const h = await makeSurface();
  return { fx, h, drive: () => driveOne(fx, h) };
}

// ---------------------------------------------------------------------------
// HM1 — catalog entry present: the RESOLVED candidate rides, never the pin
// ---------------------------------------------------------------------------

describe('HM1: the lane hop model resolves from the catalog, not the inert pin', () => {
  it('HM1: the winning worker saw PA_WORKER_MODEL = the catalog default', async () => {
    const { fx, h, drive } = await scenario((f) => {
      writeConfig(f, { model_router: routerBlock() });
      writeCatalog(f);
    });
    try {
      await drive();

      assert.deepEqual(ranNames(fx), ['wc'], 'the brain-picked worker ran');
      const rec = ranRecords(fx).get('wc')!;
      assert.equal(rec.env.PA_ROUTING_DECISION, 'router', 'the bag path was taken (router word), so the hop env is the hop authority');
      assert.equal(
        rec.env.PA_WORKER_MODEL, CATALOG_MODEL,
        'the model is the RESOLVED catalog candidate — the table row names no model, so a degraded catalog read would leave this null',
      );
      assert.equal(h.decided.length, 1, 'exactly one decision per lane dispatch');
      assert.equal(modelAsks.length, 1, 'the ask ran (no carry in this path)');
    } finally {
      fx.cleanup();
    }
  });
});

// ---------------------------------------------------------------------------
// HM2 — catalog present, no entry for the winner: the pin stays unstamped
// ---------------------------------------------------------------------------

describe('HM2: a catalog that does not know the worker is R0 (row floor applies)', () => {
  it('HM2: PA_WORKER_MODEL = the row pin — entry-missing is the same R0 arm as file-absent', async () => {
    const { fx, h, drive } = await scenario((f) => {
      // The winning row DOES carry a pin here: HM2 pins the entry-missing arm
      // of R0 — catalog file present, but it says nothing about `wc`.
      const block = routerBlock();
      (block.table as Array<Record<string, unknown>>)[2].model = 'wc-table-pin';
      writeConfig(f, { model_router: block });
      writeCatalog(f, true);
    });
    try {
      await drive();

      assert.deepEqual(ranNames(fx), ['wc']);
      const rec = ranRecords(fx).get('wc')!;
      assert.equal(rec.env.PA_ROUTING_DECISION, 'router');
      assert.equal(
        rec.env.PA_WORKER_MODEL, 'wc-table-pin',
        'catalog present without the worker entry => R0: the catalog has nothing to say, the row model is the floor',
      );
    } finally {
      fx.cleanup();
    }
  });
});

// ---------------------------------------------------------------------------
// HM3 — catalog file absent: the R0 fail-open floor (the row's model)
// ---------------------------------------------------------------------------

describe('HM3: no catalog file at all falls back to the table row model (R0 floor)', () => {
  it('HM3: PA_WORKER_MODEL = the row pin — the pre-model-SOT byte-identical floor', async () => {
    const { fx, h, drive } = await scenario((f) => {
      const block = routerBlock();
      (block.table as Array<Record<string, unknown>>)[2].model = 'wc-table-pin';
      writeConfig(f, { model_router: block });
      // NO model-catalog.json in the scratch home.
    });
    try {
      await drive();

      assert.deepEqual(ranNames(fx), ['wc']);
      const rec = ranRecords(fx).get('wc')!;
      assert.equal(rec.env.PA_ROUTING_DECISION, 'router');
      assert.equal(
        rec.env.PA_WORKER_MODEL, 'wc-table-pin',
        'catalog null => the R0 arm applies the row model — the ONLY arm a pin may ride',
      );
      assert.ok(existsSync(join(fx.dir, 'shadow.jsonl')), 'the ask still recorded its shadow line');
    } finally {
      fx.cleanup();
    }
  });
});
