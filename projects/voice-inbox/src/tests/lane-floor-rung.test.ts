/**
 * The PWA lane DESTINATION takes rung 3, and the carry's rung reaches the
 * stamp (unified-routing-brain phase C, WP-C7, SPEC §4.9 — cases LF1, LF2).
 *
 * `pa/tests/model-router-dispatch-decision.test.ts` proves the decision TABLE.
 * This suite proves the thing a decision table cannot: that the word a worker
 * ACTUALLY received in its environment says what really happened. Everything
 * here runs production code — the real pa surface (`loadEnginePa()`), the real
 * `runWithFailover`, the real `decideLaneDispatch` and real fake workers (node
 * subprocesses appending `{name, env, argv}` to `ran-<name>.json`) — and every
 * assertion reads what ran, not what a seam claims.
 *
 *   LF1  a lane dispatch whose classification FAILED -> rung 3's floor chain
 *        runs (`wb`, not static order's `wc`), and the worker env says
 *        `PA_ROUTING_DECISION: 'floor'`
 *   LF2  a lane dispatch carrying a rung-2 answer (the backup judge decided at
 *        intake) -> the carried chain runs and the env says `'rung2'`
 *
 * LF1 and LF2 are the proofs — neither shape exists before this package
 * (`decideLaneDispatch` returned `floorOrPin(...)` for every fail-open, and a
 * carried turn stamped `router` whatever rung had decided).
 *
 * Hermeticity: a temp `PA_HOME` per case pins every pa/dist read (config, the
 * cooldown map, `worker-pids/`, `blackboard.json`, the router shadow log) to
 * the scratch dir, so the floor's health snapshot reads the scratch fleet, not
 * the live one. `listWorkerPids`/`stopWorkerByResource` are spied because the
 * real ones would read the LIVE registry and could kill real processes;
 * `loadSecrets` is stubbed to `{}` so no deployment secret enters the test.
 * Synthetic ids only (`0_5` lane, `vi-00000000000c` task).
 */

import { describe, it, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { loadEnginePa, type PaSurface } from '../channel-engine.js';
import { prepareLaneDispatch, type LaneDispatch, type LaneExecutorDeps } from '../lane-executor.js';
import type { TypeSafeResult } from '../../../../pa/dist/src/lib/typesafe-client.js';
import type { LaneDispatchInput } from '../../../../pa/dist/src/lib/model-router/dispatch-decision.js';

// Synthetic fixture facts (SPEC §1: synthetic ids only).
const CHAT_ID = 0;
const THREAD_ID = 5;
const LANE = `${CHAT_ID}_${THREAD_ID}`;
const TASK = 'vi-00000000000c';
const ISO = '2026-10-02T09:00:00.000Z';

/**
 * A carry the backup JUDGE decided (SPEC §2.6: `rung` is present only for rung
 * 2 and is serialized LAST). The chain leads with `wb` while static order leads
 * with `wc`, so LF2 proves the carried chain — not the floor — is what ran.
 * `Object.assign` so the fixture compiles before `rung` is honoured; the object
 * it builds is the plain route entry either way.
 */
const CARRY_RUNG2 = {
  v: 1,
  tier: 'standard',
  score: 3,
  chain: ['wb'],
  hops: [{ worker: 'wb' }],
  rung: 2,
} as const;

interface Fixture {
  dir: string;      // scratch PA_HOME
  viDir: string;    // <dir>/voice-inbox (the lane store)
  cleanup: () => void;
}

function makeFixture(): Fixture {
  const dir = mkdtempSync(join(tmpdir(), 'vi-lane-floor-'));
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
 * newlines, and the reply is base64-wrapped for the same reason. Its own name
 * arrives as argv[2], which is how the capture file can say WHICH worker ran.
 */
function writeFakeWorker(dir: string): void {
  const scriptPath = join(dir, 'lane-worker.cjs');
  const out = [
    "const fs = require('node:fs');",
    'let d = "";',
    "process.stdin.on('data', (c) => { d += c; });",
    "process.stdin.on('end', () => {",
    '  const name = process.argv[2] || \'unknown\';',
    '  fs.writeFileSync(',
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

/**
 * Worker configs. ORDER IS THE RANK: `wc` is rank 1, so static order runs `wc`.
 * `wa` is manual_only, so rung 3's floor drops it even though the table names
 * it first — which is what makes `wb` the floor's head and LF1's proof.
 */
function workerDefs(dir: string): unknown[] {
  const scriptPath = join(dir, 'lane-worker.cjs').replace(/\\/g, '/');
  const worker = (name: string, priority: number, over: Record<string, unknown> = {}) => ({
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
    ...over,
  });
  return [worker('wc', 1), worker('wb', 2), worker('wa', 3, { manual_only: true })];
}

/** The router block a rung-3 turn runs under. The table's rank order is
 *  wa → wb → wc. */
function routerBlock(fx: Fixture, over: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    table: [
      { worker: 'wa', max_tier: 'quick_lookup', max_score: 2 },
      { worker: 'wb', max_tier: 'standard', max_score: 3 },
      { worker: 'wc', max_tier: 'rich_toolchain', max_score: 5 },
    ],
    shadow_path: join(fx.dir, 'shadow.jsonl'),
    ...over,
  };
}

function writeConfig(fx: Fixture, over: Record<string, unknown> = {}): void {
  const cfg: Record<string, unknown> = { workers: workerDefs(fx.dir), ...over };
  writeFileSync(join(fx.dir, 'config.yaml'), JSON.stringify(cfg, null, 2), 'utf8');
}

// ---------------------------------------------------------------------------
// The REAL pa surface, hermetically bounded
// ---------------------------------------------------------------------------

/** Classifier asks the REAL lane dispatch actually made (see makeSurface). */
let askCalls = 0;

interface SurfaceHarness {
  pa: PaSurface;
  /** Every `decideLaneDispatch` input (the decider runs on every dispatch). */
  decided: LaneDispatchInput[];
}

/**
 * `loadEnginePa()` resolves the REAL modules — config, workers, the router, the
 * floor and the stamp producer all run production code against the scratch
 * PA_HOME. Only process-boundary seams are faked, and only because the real
 * ones touch the LIVE system: `listWorkerPids` (would read the live registry),
 * `stopWorkerByResource` (could kill real processes) and `loadSecrets` ({} — no
 * deployment secret enters the test).
 *
 * `decideLaneDispatch` is WRAPPED, not replaced: the real decision table runs
 * and only the CLASSIFIER is forced to fail (no TypeSafe key is the production
 * shape of this turn, and rung 3 exists for exactly that turn), so the floor
 * under test is the real one.
 */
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
          ask: async (): Promise<TypeSafeResult> => {
            askCalls++;
            return { ok: false, error: 'network', latencyMs: 0, retries: 0 } as TypeSafeResult;
          },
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

/** A fresh case: scratch home, pinned env, fake worker script, real surface. */
async function scenario(
  write: (fx: Fixture) => void,
): Promise<{ fx: Fixture; h: SurfaceHarness; drive: (over?: { decision?: unknown; text?: string }) => Promise<void> }> {
  const fx = makeFixture();
  pinEnv(fx.dir);
  writeFakeWorker(fx.dir);
  write(fx);
  askCalls = 0;
  const h = await makeSurface();
  return { fx, h, drive: (over) => driveOne(fx, h, over ?? {}) };
}

// ---------------------------------------------------------------------------
// LF1 — a failed classification hands the lane to rung 3's floor
// ---------------------------------------------------------------------------

describe('LF1: a fail-open destination runs the floor chain and stamps floor', () => {
  it('LF1: the FLOOR ran (wb, not static order wc) and the worker env says floor', async () => {
    const { fx, h, drive } = await scenario((f) => writeConfig(f, { model_router: routerBlock(f) }));
    try {
      await drive();

      assert.equal(askCalls, 1, 'rung 1 really asked and really failed — this is the turn rung 3 exists for');
      assert.equal(h.decided.length, 1, 'exactly one decision per lane dispatch');
      assert.deepEqual(ranNames(fx), ['wb'], "the FLOOR chain ran — static order would have run wc");
      assert.equal(existsSync(join(fx.dir, 'ran-wc.json')), false, 'the static-order worker never spawned');
      const rec = ranRecords(fx).get('wb')!;
      assert.equal(rec.env.PA_ROUTING_DECISION, 'floor', 'the deterministic floor decided, and the stamp says so');
      assert.equal(rec.env.PA_WORKER_CLI, 'wb');
      assert.equal(rec.env.PA_ROUTING_CONFIDENCE, null, 'no carry, no placement label — honest absence');
    } finally {
      fx.cleanup();
    }
  });
});

// ---------------------------------------------------------------------------
// LF2 — the carry's rung reaches the worker env
// ---------------------------------------------------------------------------

describe('LF2: a rung-2 carry stamps rung2, so the operator can see a judge decided', () => {
  it('LF2: the carried chain runs and the worker env says rung2, not router', async () => {
    const { fx, h, drive } = await scenario((f) => writeConfig(f, { model_router: routerBlock(f) }));
    try {
      await drive({ decision: { ...CARRY_RUNG2 } });

      assert.equal(askCalls, 0, 'the carry replaced the ask entirely — a destination never spawns a judge (C-D8)');
      assert.deepEqual(ranNames(fx), ['wb'], "the CARRIED chain ran — static order would have run wc");
      assert.equal(
        ranRecords(fx).get('wb')!.env.PA_ROUTING_DECISION,
        'rung2',
        'the backup judge decided upstream, so the stamp must not claim the classifier',
      );
      assert.equal(h.decided.length, 1);
    } finally {
      fx.cleanup();
    }
  });
});
