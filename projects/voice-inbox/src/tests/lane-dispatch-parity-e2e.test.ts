/**
 * The PWA lane HONORS the router (unified-routing-brain phase A, WP-A4a,
 * SPEC §4.5 — cases E1..E4, E6, E7).
 *
 * This is dispatch parity, end to end, on the SECOND realizer. The lane
 * dispatch used to run static worker order and stamp `PA_ROUTING_DECISION:
 * 'ladder'` — a word that claimed a ladder chose the worker when nothing
 * chose it. The Telegram side was fixed in WP-A3; this suite proves the PWA
 * side takes the SAME brain's answer for the same facts.
 *
 * Driven with the REAL pa surface (`loadEnginePa()`), the REAL
 * `runWithFailover` (so `candidateOrder`, `getEnv` and `getExtraArgs` are
 * honored, not merely supplied), the REAL `decideLaneDispatch` and REAL fake
 * workers — `node` subprocesses that append `{name, env, argv}` to
 * `ran-<name>.json`. The assertions read what ACTUALLY ran and what the worker
 * ACTUALLY saw in its argv/env, never what a seam claims.
 *
 *   E1  router block      -> the router's chain runs (`wb`, not static `wa`),
 *                            stamp `router`, the hop's model reaches BOTH the
 *                            recorded provenance and the command line
 *   E2  ban `wb`          -> `wc` runs; the banned worker never spawns
 *   E3  ban all three     -> no worker runs at all; the dispatch still settles
 *   E4  demote `wb`       -> `wc` runs (a demote reorders, never removes)
 *   E6  a lane pin        -> never steers a router-decided turn, stamp `router`
 *   E7  no router block   -> static order runs, stamp `floor`, and the brain is
 *                            never asked (NO shadow line written)
 *
 * E7 and E1 assert the same honesty property from opposite directions: a
 * turn the router did not act on must not claim it did, and one it did act on
 * must not be recorded as the static order.
 *
 * Hermeticity: a temp `PA_HOME` per case pins every pa/dist read (config, the
 * cooldown map, `worker-pids/`, `blackboard.json`, the router shadow log) to
 * the scratch dir. `listWorkerPids`/`stopWorkerByResource` are spied because
 * the real ones would read the LIVE registry and could kill real processes;
 * `loadSecrets` is stubbed to `{}` so no deployment secret enters the test.
 * Synthetic ids only (`0_5001` lane, `vi-0123456789ab` task). No live ledger,
 * bot or server is touched.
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
const THREAD_ID = 5001;
const LANE = `${CHAT_ID}_${THREAD_ID}`;
const TASK = 'vi-0123456789ab';
/** Always-active constraint window (D14: a 0..23 window misses hour 23 UTC). */
const ALWAYS = { days: [0, 1, 2, 3, 4, 5, 6], start_hour: 0, end_hour: 24 };

interface Fixture {
  dir: string;      // scratch PA_HOME
  viDir: string;    // <dir>/voice-inbox (the claims log)
  cleanup: () => void;
}

function makeFixture(): Fixture {
  const dir = mkdtempSync(join(tmpdir(), 'vi-lane-parity-'));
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

/**
 * A fake worker that reports what it actually saw. The script is a .cjs FILE,
 * never an inline multi-line `-e`: the Windows spawn path mangles embedded
 * newlines (the bot's orchestrator-dispatch harness documents the hazard), and
 * the reply is base64-wrapped for the same reason. Its own name arrives as
 * argv[2], which is how the capture file can say WHICH worker ran.
 */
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
    '        PA_ROUTING_EFFORT_PROJ: process.env.PA_ROUTING_EFFORT_PROJ ?? null,',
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

/** Worker configs. ORDER IS THE RANK: `wa` is rank 1, so static order runs
 *  `wa` — and the router's chain says wb > wc > wa, so any turn the router
 *  ACTS on must run something else. That divergence is the whole test. */
function workerDefs(dir: string): unknown[] {
  const scriptPath = join(dir, 'lane-worker.cjs').replace(/\\/g, '/');
  const worker = (name: string, priority: number, withModelTunable: boolean) => ({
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
    ...(withModelTunable ? { tunables: { model: { args: ['--model', '{value}'] } } } : {}),
  });
  // Only `wb` declares a model tunable, so E1's `--model mb` can only come from
  // the router's hop — never from the worker's own configuration.
  return [worker('wa', 1, false), worker('wb', 2, true), worker('wc', 3, false)];
}

/** The router table. Only `wb` carries a model, so E1's `PA_WORKER_MODEL mb`
 *  can only come from the hop the brain built. */
function routerBlock(over: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    table: [
      { worker: 'wa', max_tier: 'quick_lookup', max_score: 2 },
      { worker: 'wb', model: 'mb', max_tier: 'standard', max_score: 4 },
      { worker: 'wc', max_tier: 'rich_toolchain', max_score: 5 },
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

// ---------------------------------------------------------------------------
// The canned router ask
// ---------------------------------------------------------------------------

/**
 * A valid answer for every question the router asked, built FROM the request
 * so the mock cannot drift from the ask shape. `tier`/`score` are pinned
 * (standard/3 — only `wb` and `wc` can serve that need, which is exactly why
 * the static `wa` must NOT be the answer once the router is live) and the
 * `chain` question's probabilities are the ranking payload, saying wb > wc > wa.
 *
 * Recording the REQUEST here (not the decider call) is what makes "the brain
 * was never asked" observable: the decider is called on every dispatch, but
 * the model is consulted only when there is a block to consult.
 */
/** Every model ask the brain actually made, in order (see cannedAsk). */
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
        choice: options.includes('wb') ? 'wb' : options[0],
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
  for (const o of options) out[o] = o === choice ? weight : 0.05;
  return out;
}

/** wb > wc > wa. Any option the table did not name still needs a probability
 *  (the client rejects a missing one) — it ranks last. */
function chainProbabilities(options: string[]): Record<string, number> {
  const rank = ['wb', 'wc', 'wa'];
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
  /** Every `decideLaneDispatch` input (the decider runs on every dispatch —
   *  whether it then ASKS the brain is what `modelAsks` records). */
  decided: LaneDispatchInput[];
}

/** `loadEnginePa()` resolves the REAL modules — config, channels, drains,
 *  ledger readers, the router and the stamp producer all run production code
 *  against the scratch PA_HOME. Only process-boundary seams are faked, and only
 *  because the real ones touch the LIVE system: `listWorkerPids` (would read
 *  the live registry), `stopWorkerByResource` (could kill real processes) and
 *  `loadSecrets` ({} — no deployment secret enters the test).
 *
 *  `decideLaneDispatch` is WRAPPED, not replaced: the real decision table runs
 *  and only the model call is canned, so the ask is answered without a network
 *  while the surface under test stays production code. */
async function makeSurface(): Promise<SurfaceHarness> {
  const real = await loadEnginePa();
  const decided: LaneDispatchInput[] = [];
  const realDecide = real.decideLaneDispatch;
  assert.ok(realDecide !== undefined, 'loadEnginePa must fill decideLaneDispatch (phase A)');
  return {
    pa: {
      ...real,
      loadSecrets: async () => ({}),
      listWorkerPids: async () => [],
      // WP-9b: the reconciler and restart adoption read ONE process snapshot;
      // never the live process table here (a WMI read reshapes the timing).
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

/** One turn through the REAL dispatch path: prepare (prompt + decision +
 *  options) → runWithFailover. The real dispatch runs; only the workers are
 *  fake. A dispatch that throws is swallowed the way the thread adapter's
 *  settle path swallows it — the lane's next turn must still be possible. */
async function driveOne(fx: Fixture, h: SurfaceHarness, topicDefaults?: Record<string, unknown>): Promise<void> {
  const paConfig = await h.pa.loadConfig();
  const deps: LaneExecutorDeps = {
    pa: h.pa,
    voiceInboxDir: fx.viDir,
    paHomeDir: fx.dir,
    topicDefaults: topicDefaults ?? paConfig.topic_defaults,
    maxConcurrentPerLane: 1,
    logFn: () => {},
  };
  const job: LaneDispatch = {
    key: LANE,
    th: 1,
    resource: `pwa-${LANE}-th1`,
    task_ids: [TASK],
    text: 'summarise the week for me',
    q_id: 'rq-parity00000',
    started_at: new Date().toISOString(),
  };
  const { prompt, options } = await prepareLaneDispatch(job, deps, () => {});
  await h.pa.runWithFailover(prompt, options as never);
}

interface RanRecord {
  name: string;
  env: { PA_WORKER_CLI: string | null; PA_WORKER_MODEL: string | null; PA_ROUTING_DECISION: string | null; PA_ROUTING_EFFORT_PROJ: string | null };
  argv: string[];
}

/** What the fake workers recorded, keyed by worker name. */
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

function shadowLines(fx: Fixture): string[] {
  const path = join(fx.dir, 'shadow.jsonl');
  if (!existsSync(path)) return [];
  return readFileSync(path, 'utf8').split('\n').filter((l) => l.trim() !== '');
}

/** A fresh case: scratch home, pinned env, fake worker script, real surface. */
async function scenario(
  write: (fx: Fixture) => void,
): Promise<{ fx: Fixture; h: SurfaceHarness; drive: (topicDefaults?: Record<string, unknown>) => Promise<void> }> {
  const fx = makeFixture();
  pinEnv(fx.dir);
  writeFakeWorker(fx.dir);
  write(fx);
  modelAsks = [];
  const h = await makeSurface();
  return { fx, h, drive: (td) => driveOne(fx, h, td) };
}

// ---------------------------------------------------------------------------
// E1 — dispatch live: the router's chain runs and the stamp says so
// ---------------------------------------------------------------------------

describe('E1: dispatch surface live — the router decides, and the ledger hears about it', () => {
  it('E1: runs wb (not the static-order wa), stamps router, and carries the hop model into env AND argv', async () => {
    const { fx, h, drive } = await scenario((f) => writeConfig(f, { model_router: routerBlock() }));
    try {
      await drive();

      assert.deepEqual(ranNames(fx), ['wb'], 'the router chain ran — static order would have run wa');
      const rec = ranRecords(fx).get('wb')!;
      assert.equal(rec.env.PA_ROUTING_DECISION, 'router', 'the brain chose this worker, and the word says so');
      assert.equal(rec.env.PA_WORKER_MODEL, 'mb', "the hop's model is the recorded provenance");
      assert.equal(rec.env.PA_WORKER_CLI, 'wb');
      assert.ok(rec.argv.includes('--model') && rec.argv.includes('mb'),
        `the hop's model must also reach the command line (argv was ${JSON.stringify(rec.argv)})`);

      // The ask carried the lane's own facts (row 2 of the decision table).
      assert.equal(h.decided.length, 1, 'exactly one decision per lane dispatch');
      assert.equal(modelAsks.length, 1, 'and exactly one model ask behind it');
      assert.equal(h.decided[0].laneKey, LANE, 'the lane key is the shadow topicKey and the ratchet key');
      assert.deepEqual(h.decided[0].taskIds, [TASK]);
      assert.equal(shadowLines(fx).length, 1, 'the live ask metered one shadow line');
    } finally {
      fx.cleanup();
    }
  });
});

// ---------------------------------------------------------------------------
// E2 / E3 / E4 — constraint rules reach the lane
// ---------------------------------------------------------------------------

describe('E2–E4: cost_tier.rules at the dispatch seam', () => {
  it('E2: ban wb ⇒ wc runs and the banned worker never spawns', async () => {
    const { fx, drive } = await scenario((f) => writeConfig(f, {
      model_router: routerBlock(),
      cost_tier: { rules: [{ workers: ['wb'], window: ALWAYS, action: 'ban' }] },
    }));
    try {
      await drive();
      assert.deepEqual(ranNames(fx), ['wc'], 'wb is banned, so the chain runs wc and nothing else');
      assert.equal(existsSync(join(fx.dir, 'ran-wb.json')), false, 'a banned worker is never spawned');
    } finally {
      fx.cleanup();
    }
  });

  it('E3: ban wa, wb AND wc ⇒ no worker runs at all, and the dispatch still settles', async () => {
    const { fx, drive } = await scenario((f) => writeConfig(f, {
      model_router: routerBlock(),
      cost_tier: {
        rules: ['wa', 'wb', 'wc'].map((w) => ({ workers: [w], window: ALWAYS, action: 'ban' })),
      },
    }));
    try {
      await drive();
      assert.deepEqual(ranNames(fx), [], 'a fully banned fleet runs nothing');
      // `drive` returned: the dispatch came back with nothing instead of
      // throwing or hanging, so the lane's next turn is still possible.
    } finally {
      fx.cleanup();
    }
  });

  it('E4: demote wb ⇒ wc runs (a demote reorders, it never removes)', async () => {
    const { fx, drive } = await scenario((f) => writeConfig(f, {
      model_router: routerBlock(),
      cost_tier: { rules: [{ workers: ['wb'], window: ALWAYS, action: 'demote' }] },
    }));
    try {
      await drive();
      assert.deepEqual(ranNames(fx), ['wc'], 'wb moves to the tail; wc serves instead');
    } finally {
      fx.cleanup();
    }
  });
});

// ---------------------------------------------------------------------------
// E6 / E7 — the stamp tells the truth with a pin and with no router block
// ---------------------------------------------------------------------------

describe('E6–E7: the stamp tells the truth when a pin or no block is present', () => {
  it('E6: a topic_defaults pin never steers a router-decided turn ⇒ wb runs and the stamp is router', async () => {
    const { fx, drive } = await scenario((f) => writeConfig(f, {
      model_router: routerBlock(),
      topic_defaults: { [LANE]: 'wc' },
    }));
    try {
      await drive();
      assert.deepEqual(ranNames(fx), ['wb'], 'the router chain serves; the pinned wc stays out of the head');
      assert.equal(ranRecords(fx).get('wb')!.env.PA_ROUTING_DECISION, 'router', 'the brain chose, so the word says router, not rule');
      assert.equal(modelAsks.length, 1, 'and the brain was asked exactly once');
    } finally {
      fx.cleanup();
    }
  });

  it('E7: no model_router block ⇒ static order runs, stamp floor, and the brain is NEVER asked', async () => {
    const { fx, h, drive } = await scenario((f) => writeConfig(f, {}));
    try {
      await drive();
      assert.deepEqual(ranNames(fx), ['wa'], 'with no brain, today’s static order is the floor');
      assert.equal(ranRecords(fx).get('wa')!.env.PA_ROUTING_DECISION, 'floor');
      assert.equal(h.decided.length, 1, 'the decision still ran — it is the brain that is absent');
      assert.equal(modelAsks.length, 0, 'an absent block can never be asked');
      assert.equal(shadowLines(fx).length, 0, 'so no shadow line is written — neither the configured path…');
      assert.equal(existsSync(join(fx.dir, 'model-router-shadow.jsonl')), false, '…nor the default one');
    } finally {
      fx.cleanup();
    }
  });
});
