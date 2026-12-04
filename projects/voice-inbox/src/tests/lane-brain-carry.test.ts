/**
 * The PWA lane CONSUMES the brain carry (unified-routing-brain phase B, WP-B9,
 * SPEC §4.9 — cases LC1, LC2, LC4).
 *
 * The carry is the decision the brain made at INTAKE, riding the route-queue
 * line to the lane. Phase A taught the lane to ask; phase B teaches it to
 * CONSUME an answer it was handed, so one work item is classified once instead
 * of once per dispatch. This suite is the second half of that contract: the
 * lane must run the carried chain, must NOT ask, and must say so honestly in
 * the env the worker actually received.
 *
 * Driven with the REAL pa surface (`loadEnginePa()`), the REAL
 * `runWithFailover`, the REAL `decideLaneDispatch` and REAL fake workers — node
 * subprocesses that append `{name, env, argv}` to `ran-<name>.json`. The
 * assertions read what ACTUALLY ran and what the worker ACTUALLY saw, never
 * what a seam claims.
 *
 *   LC1  a valid carry   -> the CARRIED chain runs (`wc`, not static `wa`),
 *                           the ask never happens, stamp `router` +
 *                           `PA_ROUTING_CONFIDENCE: 'low'`, and NO shadow line
 *                           (the turn provably applied the decision it was
 *                           handed, so there is no would-have-been data — F7)
 *   LC2  an invalid carry -> fail-open: today's path, the ask runs
 *   LC4  a ban -> still outranks a carried chain
 *
 * LC2 is a GUARD, not a proof: it already holds today and must keep holding.
 * LC1 is the proof.
 *
 * Hermeticity: a temp `PA_HOME` per case pins every pa/dist read (config, the
 * cooldown map, `worker-pids/`, `blackboard.json`, the router shadow log) to the
 * scratch dir. `listWorkerPids`/`stopWorkerByResource` are spied because the
 * real ones would read the LIVE registry and could kill real processes;
 * `loadSecrets` is stubbed to `{}` so no deployment secret enters the test.
 * Synthetic ids only (`0_5` lane, `vi-00000000000b` task). No live ledger, bot
 * or server is touched.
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
const THREAD_ID = 5;
const LANE = `${CHAT_ID}_${THREAD_ID}`;
const TASK = 'vi-00000000000b';
const ISO = '2026-10-01T09:00:00.000Z';
/** Always-active constraint window (D14: a 0..23 window misses hour 23 UTC). */
const ALWAYS = { days: [0, 1, 2, 3, 4, 5, 6], start_hour: 0, end_hour: 24 };

/** A carry the validator must accept (SPEC §2.2, serial key order). The chain
 *  deliberately disagrees with static order, and the hop list is SHORTER than
 *  the chain — a carry is taken as written, not repaired. */
const CARRY = {
  v: 1,
  tier: 'rich_toolchain',
  score: 5,
  chain: ['wc', 'wb'],
  hops: [{ worker: 'wc' }],
  confidence: 'low',
} as const;

/** The same shape with an out-of-range score: `parseBrainCarry` refuses it, so
 *  the lane keeps today's path (fail-open), never a half-parsed carry. */
const CARRY_INVALID = { ...CARRY, score: 0 };

interface Fixture {
  dir: string;      // scratch PA_HOME
  viDir: string;    // <dir>/voice-inbox (the lane store)
  cleanup: () => void;
}

function makeFixture(): Fixture {
  const dir = mkdtempSync(join(tmpdir(), 'vi-lane-carry-'));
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
    '        PA_ROUTING_CONFIDENCE: process.env.PA_ROUTING_CONFIDENCE ?? null,',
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
 *  `wa` — while the carry's chain says wc first. That divergence is LC1's
 *  whole proof: the carried chain must win over static order. */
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

/** The router block a carried turn runs under. A present block makes the
 *  router decide, so the carry is applied. */
function routerBlock(over: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    table: [
      { worker: 'wa', max_tier: 'quick_lookup', max_score: 2 },
      { worker: 'wb', max_tier: 'standard', max_score: 4 },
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

/** Every model ask the brain actually made, in order (see cannedAsk). */
let modelAsks: TypeSafeRequest[] = [];

/**
 * A valid answer for every question the router asked, built FROM the request so
 * the mock cannot drift from the ask shape. `tier`/`score` are pinned
 * (quick_lookup/1 — only `wa` can serve that need) and the chain ranks wa
 * first. A lane that ignored the carry and asked would therefore run `wa`, so
 * this mock is what makes LC2's guard observable rather than accidental.
 */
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
      const choice = options.includes('quick_lookup') ? 'quick_lookup' : options[0];
      answers.tier = { type: 'choice', choice, probabilities: uniform(options, choice, 0.9), confidence: 0.9 };
      continue;
    }
    if (id === 'score') {
      const choice = options.includes('1') ? '1' : options[0];
      answers.score = { type: 'choice', choice, probabilities: uniform(options, choice, 0.9), confidence: 0.9 };
      continue;
    }
    if (id === 'chain') {
      answers.chain = {
        type: 'choice',
        choice: options.includes('wa') ? 'wa' : options[0],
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

/** wa > wb > wc. Any option the table did not name still needs a probability
 *  (the client rejects a missing one) — it ranks last. */
function chainProbabilities(options: string[]): Record<string, number> {
  const rank = ['wa', 'wb', 'wc'];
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

/** One dispatch through the REAL path: prepare (prompt + decision + options)
 *  → runWithFailover. The real dispatch runs; only the workers are fake.
 *  `decision` rides the job (SPEC §2.2) — the executor validates it. */
async function driveOne(
  fx: Fixture,
  h: SurfaceHarness,
  over: { decision?: unknown; text?: string },
): Promise<void> {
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
    text: over.text ?? 'and the roses?',
    q_id: 'q-1',
    started_at: ISO,
    queued_ts: ISO,
    ...(over.decision !== undefined ? { decision: over.decision as Record<string, unknown> } : {}),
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
    PA_ROUTING_CONFIDENCE: string | null;
    PA_ROUTING_EFFORT_PROJ: string | null;
  };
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
): Promise<{ fx: Fixture; h: SurfaceHarness; drive: (over?: { decision?: unknown; text?: string }) => Promise<void> }> {
  const fx = makeFixture();
  pinEnv(fx.dir);
  writeFakeWorker(fx.dir);
  write(fx);
  modelAsks = [];
  const h = await makeSurface();
  return { fx, h, drive: (over) => driveOne(fx, h, over ?? {}) };
}

// ---------------------------------------------------------------------------
// LC1 — a valid carry replaces the ask and the carried chain runs
// ---------------------------------------------------------------------------

describe('LC1: the PWA lane applies the carry it was handed', () => {
  it('LC1: the carried chain runs (not static order), the ask never happens, and the stamp says router + low', async () => {
    const { fx, h, drive } = await scenario((f) => writeConfig(f, { model_router: routerBlock() }));
    try {
      await drive({ decision: { ...CARRY } });

      assert.deepEqual(ranNames(fx), ['wc'], 'the CARRIED chain ran — static order would have run wa');
      const rec = ranRecords(fx).get('wc')!;
      assert.equal(rec.env.PA_ROUTING_DECISION, 'router', 'the brain chose this worker upstream, and the word says so');
      assert.equal(rec.env.PA_ROUTING_CONFIDENCE, 'low', "the carry's confidence label rides the stamp");
      assert.equal(rec.env.PA_WORKER_CLI, 'wc');

      assert.equal(h.decided.length, 1, 'exactly one decision per lane dispatch');
      assert.equal(modelAsks.length, 0, 'and NO model ask behind it — the carry replaced the ask entirely');
      assert.deepEqual(h.decided[0].taskIds, [TASK]);
      assert.equal(shadowLines(fx).length, 0,
        'a carried turn writes no shadow line: it applied the decision it was handed, so there is no would-have-been data');
    } finally {
      fx.cleanup();
    }
  });
});

// ---------------------------------------------------------------------------
// LC2 — an invalid carry degrades to today's path (fail-open guard)
// ---------------------------------------------------------------------------

describe('LC2: an invalid carry degrades to today ask, never to a half-parsed carry', () => {
  it('LC2: an out-of-range score is refused, so the lane asks and runs static order', async () => {
    const { fx, h, drive } = await scenario((f) => writeConfig(f, { model_router: routerBlock() }));
    try {
      await drive({ decision: { ...CARRY_INVALID } });

      assert.equal(modelAsks.length, 1, "an unusable carry is fail-open: the lane asks, as it did before phase B");
      assert.deepEqual(ranNames(fx), ['wa'], "and the mock's ranking wins — wa, not the carry's wc");
      assert.equal(ranRecords(fx).get('wa')!.env.PA_ROUTING_DECISION, 'router');
      assert.equal(ranRecords(fx).get('wa')!.env.PA_ROUTING_CONFIDENCE, null,
        "no carry, no confidence label — an absent key is honest absence, never a guess");
      assert.equal(h.decided.length, 1);
    } finally {
      fx.cleanup();
    }
  });
});

// ---------------------------------------------------------------------------
// LC4 — a constraint ban still outranks a carried chain
// ---------------------------------------------------------------------------

describe('LC4: a carried chain is applied to the fleet as it stands, never past a ban', () => {
  it('LC4: ban wc ⇒ wb runs and the banned worker never spawns', async () => {
    const { fx, drive } = await scenario((f) => writeConfig(f, {
      model_router: routerBlock(),
      cost_tier: { rules: [{ workers: ['wc'], window: ALWAYS, action: 'ban' }] },
    }));
    try {
      await drive({ decision: { ...CARRY } });
      assert.deepEqual(ranNames(fx), ['wb'], 'wc is banned, so the carried chain falls through to wb');
      assert.equal(existsSync(join(fx.dir, 'ran-wc.json')), false, 'a banned worker is never spawned');
    } finally {
      fx.cleanup();
    }
  });
});