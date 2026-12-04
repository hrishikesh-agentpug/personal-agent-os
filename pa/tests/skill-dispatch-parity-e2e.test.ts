// DISPATCH PARITY for skill runs, end to end (unified-routing-brain phase A,
// WP-A7, SPEC §4.8 — cases SK1..SK12).
//
// This is the third realizer. `pa run` used to take
// `preferredWorker || frontmatter.worker` as its first worker and fall down the
// static order ("fallback logic should not be so complicated") — a private
// ladder, invisible to the brain and unstamped. After WP-A7 the same
// `decideSkillDispatch` answer the Telegram thread executor and the PWA lane
// executor act on also drives `pa run`.
//
// Driven with the REAL `runCommand`, the REAL `runWithFailover` (so
// `candidateOrder`, `getEnv` and `getExtraArgs` are honored, not merely
// supplied), the REAL `decideSkillDispatch` and REAL fake workers — `node`
// subprocesses that write `ran-<name>.json` = {name, env, argv}. Every
// assertion reads what ACTUALLY ran and what the worker ACTUALLY saw.
//
//   SK1  block present   -> the router's chain runs (`wb`, not the pinned
//                           `wa`), stamp `router`, the hop's model reaches
//                           BOTH the stamp and the command line
//   SK2  the incumbent   -> the frontmatter worker is kept when it fits
//   SK3  ban `wb`        -> the chain drops it; the banned worker never spawns
//   SK4  a hard pin      -> `wa` runs, stamp `rule`, NO ask
//   SK5  classifier down -> the rung-3 floor runs, stamp `floor`, no model
//   SK6  floor empty     -> the frontmatter worker, today's behavior
//   SK7  `run --worker`  -> stamp `command`, NO ask
//   SK9  no block        -> today's path, and the brain is never asked
//   SK10 `cmd:` skill    -> no ask at all
//   SK12 the ask egresses only redacted text
//
// Hermeticity: a temp `PA_HOME` per case pins every read (config, the cooldown
// map, `worker-pids/`, `blackboard.json`, the router shadow log) to the scratch
// dir. `TYPESAFE_API_KEY`/`TYPESAFE_BASE_URL` are DELETED and the ask is
// injected through `__skillDispatchTestSeams`, so no real classifier call can
// happen even by accident. Every inherited `PA_ROUTING_*` / `PA_WORKER_*` key
// is deleted too — the fake worker inherits this process's env, so a stray key
// would masquerade as a stamp. Synthetic ids only. No live ledger, bot or
// server is touched.

import './test-env-guard.js';
import { describe, it, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { mkdir, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { createTempPaHome, createTempConfig, createTempSkill, createTempSecrets, cleanup } from './helpers.js';
import { runCommand } from '../src/commands/run.js';
import { clearRateLimitCache } from '../src/workers.js';
import { resetAvailabilityCacheForTests } from '../src/lib/model-router/availability.js';
import { resetRedactCache } from '../src/lib/redact.js';
import { flushLog } from '../src/lib/log.js';
import { __skillDispatchTestSeams } from '../src/lib/model-router/skill-dispatch.js';
import type { TypeSafeRequest, TypeSafeResult } from '../src/lib/typesafe-client.js';

/** Always-active constraint window (D14: a 0..23 window misses hour 23 UTC). */
const ALWAYS = { days: [0, 1, 2, 3, 4, 5, 6], start_hour: 0, end_hour: 24 };

const SKILL_BODY = "Summarize the operator's open items and propose next steps.";

let tempDir: string;
let scriptDir: string;
let modelAsks: TypeSafeRequest[] = [];
let jevDown: boolean;
const savedEnv = new Map<string, string | undefined>();

function pinEnv(): void {
  const names: Record<string, string | undefined> = {
    PA_NOTIFY_DISABLED: '1',
    TYPESAFE_API_KEY: undefined,
    TYPESAFE_BASE_URL: undefined,
    PA_MODEL_ROUTER_AVAILABILITY_TTL_MS: '0',
  };
  // The fake worker inherits process.env — a stray provenance key in the suite
  // environment would read as a stamp this run never made.
  for (const k of Object.keys(process.env)) {
    if (k.startsWith('PA_ROUTING_') || k.startsWith('PA_WORKER_') || k === 'PA_SKILL_OCCURRENCE') {
      names[k] = undefined;
    }
  }
  for (const [k, v] of Object.entries(names)) {
    savedEnv.set(k, process.env[k]);
    if (v === undefined) delete process.env[k];
    else process.env[k] = v;
  }
}

function restoreEnv(): void {
  for (const [k, v] of savedEnv) {
    if (v === undefined) delete process.env[k];
    else process.env[k] = v;
  }
  savedEnv.clear();
}

// ---------------------------------------------------------------------------
// Fake workers: a subprocess that reports what it actually saw
// ---------------------------------------------------------------------------

/**
 * A fake worker that reports what it actually saw. A .cjs FILE, never an
 * inline multi-line `-e`: the Windows spawn path mangles embedded newlines
 * (the A4a harness documents the hazard). Its own name arrives as argv[2],
 * which is how the capture file can say WHICH worker ran.
 */
async function writeFakeWorker(dir: string): Promise<void> {
  const scriptPath = join(dir, 'skill-worker.cjs');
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
    '        PA_WORKER_EFFORT: process.env.PA_WORKER_EFFORT ?? null,',
    '        PA_ROUTING_DECISION: process.env.PA_ROUTING_DECISION ?? null,',
    '        PA_ROUTING_EFFORT_PROJ: process.env.PA_ROUTING_EFFORT_PROJ ?? null,',
    '      },',
    '      argv: process.argv.slice(2),',
    '    }));',
    `  process.stdout.write(Buffer.from(${JSON.stringify(Buffer.from('skill worker done', 'utf8').toString('base64'))}, 'base64').toString('utf8'));`,
    '  process.exitCode = 0;',
    '});',
    '',
  ].join('\n');
  await writeFile(scriptPath, out, 'utf8');
}

/** Worker configs. ORDER IS THE RANK: `wa` is rank 1, so static order runs
 *  `wa` — and the router's chain says wb > wc > wa, so any run the brain ACTS
 *  on must run something else. That divergence is the whole test. Only `wb`
 *  declares a model tunable, so a `--model mb` argv can only come from a hop. */
function workerDefs(dir: string, over: Record<string, unknown> = {}): unknown[] {
  const scriptPath = join(dir, 'skill-worker.cjs').replace(/\\/g, '/');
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
    ...(over[name] ?? {}),
  });
  return [worker('wa', 1, false), worker('wb', 2, true), worker('wc', 3, false)];
}

const BASE_TABLE = [
  { worker: 'wa', max_tier: 'quick_lookup', max_score: 2 },
  { worker: 'wb', model: 'mb', max_tier: 'standard', max_score: 4 },
  { worker: 'wc', max_tier: 'rich_toolchain', max_score: 5 },
];

/** A `model_router` block. `shadow_path` is resolved at fixture-build time. */
function routerBlock(over: Record<string, unknown> = {}): Record<string, unknown> {
  return { table: BASE_TABLE, ...over };
}

interface CaseOpts {
  workers?: unknown[];
  router?: Record<string, unknown> | null; // null = no block at all
  costTier?: Record<string, unknown>;
}

async function baseConfig(opts: CaseOpts = {}): Promise<void> {
  const router = opts.router === null ? undefined : routerBlock({
    shadow_path: join(scriptDir, 'shadow.jsonl'),
    ...(opts.router ?? {}),
  });
  await createTempConfig(tempDir, opts.workers ?? workerDefs(scriptDir), {
    cost_tier: { rules: [], ...(opts.costTier ?? {}) },
    ...(router ? { model_router: router } : {}),
  });
}

async function skill(id: string, frontmatter: string): Promise<void> {
  await createTempSkill(tempDir, id, `---\n${frontmatter}\n---\n${SKILL_BODY}`);
}

async function ran(): Promise<Record<string, { name: string; env: Record<string, string | null>; argv: string[] }>> {
  const out: Record<string, { name: string; env: Record<string, string | null>; argv: string[] }> = {};
  for (const f of await readdir(scriptDir)) {
    if (!f.startsWith('ran-')) continue;
    out[f.slice('ran-'.length, -'.json'.length)] = JSON.parse(await readFile(join(scriptDir, f), 'utf8'));
  }
  return out;
}

async function shadowLines(): Promise<Array<Record<string, unknown>>> {
  const p = join(scriptDir, 'shadow.jsonl');
  if (!existsSync(p)) return [];
  return (await readFile(p, 'utf8')).split('\n').filter(Boolean).map((l) => JSON.parse(l));
}

async function decisionReasons(): Promise<string[]> {
  await flushLog();
  const p = join(tempDir, 'app.log.jsonl');
  if (!existsSync(p)) return [];
  const reasons: string[] = [];
  for (const line of (await readFile(p, 'utf8')).split('\n').filter(Boolean)) {
    let rec: Record<string, unknown>;
    try { rec = JSON.parse(line); } catch { continue; }
    const msg = String(rec.message ?? rec.msg ?? '');
    const m = /worker decision (\w+) \(([^)]*)\)/.exec(msg);
    if (m) reasons.push(`${m[1]}:${m[2]}`);
  }
  return reasons;
}

/** One fake-CLI worker that appends its name and echoes it (SK10's `cmd:` arm
 *  needs a real command, not a worker config). */
const CMD_SCRIPT = 'process.stdout.write("cmd ran");\n';

// ---------------------------------------------------------------------------
// The canned router ask
// ---------------------------------------------------------------------------

function uniform(options: string[], choice: string, weight: number): Record<string, number> {
  const out: Record<string, number> = {};
  for (const o of options) out[o] = o === choice ? weight : 0.05;
  return out;
}

/** wb > wc > wa — matches the A4a canned answer so the chain payloads agree. */
function chainProbabilities(options: string[]): Record<string, number> {
  const rank = ['wb', 'wc', 'wa'];
  const out: Record<string, number> = {};
  for (const o of options) {
    const r = rank.indexOf(o);
    out[o] = r === -1 ? 0.01 : 0.9 - r * 0.1;
  }
  return out;
}

/** A valid answer for every question the router asked, built FROM the request
 *  so the mock cannot drift from the ask shape. Recording the REQUEST here is
 *  what makes "the brain was never asked" observable. */
function cannedAsk(req: TypeSafeRequest): Promise<TypeSafeResult> {
  if (jevDown) {
    return Promise.resolve({ ok: false, error: 'network', latencyMs: 0, retries: 0 } as TypeSafeResult);
  }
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

beforeEach(async () => {
  tempDir = await createTempPaHome();
  scriptDir = join(tmpdir(), `pa-test-a7-skill-${Date.now()}-${process.pid}-${Math.floor(Math.random() * 1e6)}`);
  await mkdir(scriptDir, { recursive: true });
  await writeFakeWorker(scriptDir);
  await createTempSecrets(tempDir, '');
  resetAvailabilityCacheForTests();
  clearRateLimitCache();
  resetRedactCache();
  modelAsks = [];
  jevDown = false;
  pinEnv();
  __skillDispatchTestSeams.ask = cannedAsk;
});

afterEach(async () => {
  // flushLog() is MANDATORY and belongs here too: `log()` is fire-and-forget
  // behind a queued locked append, and entries are pinned to the PA_HOME
  // captured at ENQUEUE — so `cleanup` racing a queued append just loses the
  // line SK5/SK6 read. (Measured 2026-09-30: 12/12 decision lines invisible
  // without the flush.)
  await flushLog();
  delete __skillDispatchTestSeams.ask;
  delete __skillDispatchTestSeams.healthFn;
  restoreEnv();
  await cleanup(tempDir);
  try { await rm(scriptDir, { recursive: true, force: true }); } catch { /* scratch */ }
});

describe('skill dispatch parity — the router decides', () => {
  it('SK1: the router\'s chain runs, not the pinned frontmatter worker, and the hop model reaches BOTH the stamp and the argv', async () => {
    await baseConfig();
    await skill('sk1', 'worker: wa');
    const result = await runCommand('sk1', [], 0);
    assert.equal(result.success, true, result.error);

    const r = await ran();
    assert.deepEqual(Object.keys(r), ['wb'], 'only the chain head may run');
    assert.equal(r.wb.env.PA_ROUTING_DECISION, 'router');
    assert.equal(r.wb.env.PA_WORKER_MODEL, 'mb');
    const i = r.wb.argv.indexOf('--model');
    assert.ok(i >= 0 && r.wb.argv[i + 1] === 'mb', `argv must carry --model mb: ${JSON.stringify(r.wb.argv)}`);
    assert.equal(modelAsks.length, 1, 'exactly one classifier ask per skill dispatch');

    const lines = await shadowLines();
    assert.equal(lines.length, 1);
    assert.equal(lines[0].store, 'skill');
    assert.equal(lines[0].topicKey, 'skill:sk1');
    assert.equal((lines[0].baseline as { worker: string }).worker, 'wa');
    assert.equal(lines[0].disagreement, true);
    assert.equal(lines[0].stickBreakReason, 'unsatisfiable');
  });

  it('SK2: an incumbent that FITS the classified need is kept, even below the chain head', async () => {
    await baseConfig();
    await skill('sk2', 'worker: wc');
    const result = await runCommand('sk2', [], 0);
    assert.equal(result.success, true, result.error);

    const r = await ran();
    assert.deepEqual(Object.keys(r), ['wc'], 'stickiness keeps the frontmatter worker');
    assert.equal(r.wc.env.PA_ROUTING_DECISION, 'router');

    const lines = await shadowLines();
    assert.equal(lines.length, 1);
    assert.equal(lines[0].reason, 'sticky-keep');
    assert.equal((lines[0].baseline as { worker: string }).worker, 'wc');
    assert.equal(lines[0].disagreement, false);
  });

  it('SK3: a banned worker is dropped from the chain and never spawns', async () => {
    await baseConfig({ costTier: { rules: [{ workers: ['wb'], window: ALWAYS, action: 'ban' }] } });
    await skill('sk3', 'worker: wb');
    const result = await runCommand('sk3', [], 0);
    assert.equal(result.success, true, result.error);

    const r = await ran();
    assert.equal(r.wb, undefined, 'a banned worker must never spawn');
    assert.deepEqual(Object.keys(r), ['wc']);
    assert.equal(r.wc.env.PA_ROUTING_DECISION, 'router');

    const lines = await shadowLines();
    const chain = (lines[0]?.chain ?? []) as Array<{ worker: string }>;
    assert.equal(chain.some((c) => c.worker === 'wb'), false, 'the router chain must not name the banned worker');
  });
});

describe('skill dispatch — the frontmatter worker still decides', () => {
  it('SK4: `worker_pin: hard` runs the worker, stamps rule and NEVER asks', async () => {
    await baseConfig();
    await skill('sk4', 'worker: wa\nworker_pin: hard');
    const result = await runCommand('sk4', [], 0);
    assert.equal(result.success, true, result.error);

    const r = await ran();
    assert.deepEqual(Object.keys(r), ['wa']);
    assert.equal(r.wa.env.PA_ROUTING_DECISION, 'rule');
    assert.equal(modelAsks.length, 0);
    assert.deepEqual(await shadowLines(), []);
  });

  it('SK4b: `no_fallback: true` with a worker is a derived hard pin', async () => {
    await baseConfig();
    await skill('sk4b', 'worker: wa\nno_fallback: true');
    const result = await runCommand('sk4b', [], 0);
    assert.equal(result.success, true, result.error);
    const r = await ran();
    assert.deepEqual(Object.keys(r), ['wa']);
    assert.equal(r.wa.env.PA_ROUTING_DECISION, 'rule');
    assert.equal(modelAsks.length, 0);
  });

  it('SK7: `pa run --worker` is an operator command — stamp command, no ask', async () => {
    await baseConfig();
    await skill('sk7', 'worker: wa');
    const result = await runCommand('sk7', [], 0, 'wc');
    assert.equal(result.success, true, result.error);

    const r = await ran();
    assert.deepEqual(Object.keys(r), ['wc']);
    assert.equal(r.wc.env.PA_ROUTING_DECISION, 'command');
    assert.equal(modelAsks.length, 0);
  });

  it('SK9: no model_router block — today\'s path, and the brain is never asked', async () => {
    await baseConfig({ router: null });
    await skill('sk9', 'worker: wb');
    const result = await runCommand('sk9', [], 0);
    assert.equal(result.success, true, result.error);

    const r = await ran();
    assert.deepEqual(Object.keys(r), ['wb']);
    assert.equal(r.wb.env.PA_ROUTING_DECISION, 'rule');
    assert.equal(modelAsks.length, 0);
    // The DEFAULT shadow path, not the fixture's: the block that would name
    // another is absent, so the default file must not exist at all.
    assert.equal(existsSync(join(tempDir, 'model-router-shadow.jsonl')), false);
  });

  it('SK9b: no block and no frontmatter worker — static rank runs, stamped floor', async () => {
    await baseConfig({ router: null });
    await skill('sk9b', 'description: no worker here');
    const result = await runCommand('sk9b', [], 0);
    assert.equal(result.success, true, result.error);

    const r = await ran();
    assert.deepEqual(Object.keys(r), ['wa'], 'priority order');
    assert.equal(r.wa.env.PA_ROUTING_DECISION, 'floor');
    assert.equal(modelAsks.length, 0);
    assert.equal(existsSync(join(tempDir, 'model-router-shadow.jsonl')), false);
  });
});

describe('skill dispatch — fail-open', () => {
  /** SK5/SK6's pool: `wm` is manual_only, so it can be neither a floor pick
   *  nor the router's incumbent. */
  function failOpenPool() {
    const scriptPath = join(scriptDir, 'skill-worker.cjs').replace(/\\/g, '/');
    const w = (name: string, priority: number, over: Record<string, unknown> = {}) => ({
      name, command: 'node', args: [scriptPath, name], input_mode: 'stdin-text', output_format: 'text',
      check: 'echo ok', rate_limit_patterns: [], priority, state_dir: '/nonexistent/path', state_pattern: '*.jsonl', ...over,
    });
    return [w('wm', 1, { manual_only: true }), w('wa', 2), w('wb', 3), w('wc', 4)];
  }

  it('SK5: the classifier is down and the floor is non-empty — rung 3 runs, order only, stamped floor', async () => {
    jevDown = true;
    await baseConfig({
      workers: failOpenPool(),
      router: {
        table: [
          { worker: 'wm', max_tier: 'quick_lookup', max_score: 2 },
          { worker: 'wa', max_tier: 'quick_lookup', max_score: 2 },
          { worker: 'wb', model: 'mb', max_tier: 'standard', max_score: 4 },
          { worker: 'wc', max_tier: 'rich_toolchain', max_score: 5 },
        ],
      },
    });
    await skill('sk5', 'worker: wc');
    const result = await runCommand('sk5', [], 0);
    assert.equal(result.success, true, result.error);

    const r = await ran();
    assert.deepEqual(Object.keys(r), ['wa'], 'the table-rank floor head; never wm (manual_only), never wc (not the floor head)');
    assert.equal(r.wa.env.PA_ROUTING_DECISION, 'floor');
    assert.equal(r.wa.env.PA_WORKER_MODEL, null, 'a rung-3 floor is ORDER ONLY — no model override');
    assert.deepEqual(await decisionReasons(), ['floor:rung3:classify-failed']);
    const lines = await shadowLines();
    assert.equal(lines.length, 1);
    assert.equal(lines[0].store, 'skill');
    assert.equal(lines[0].reason, 'classify-failed');
  });

  it('SK6: the classifier is down and the floor is empty — the frontmatter worker, today\'s behavior', async () => {
    jevDown = true;
    await baseConfig({
      workers: failOpenPool(),
      router: { table: [{ worker: 'wm', max_tier: 'quick_lookup', max_score: 2 }] },
    });
    await skill('sk6', 'worker: wc');
    const result = await runCommand('sk6', [], 0);
    assert.equal(result.success, true, result.error);

    const r = await ran();
    assert.deepEqual(Object.keys(r), ['wc']);
    assert.equal(r.wc.env.PA_ROUTING_DECISION, 'rule');
    assert.deepEqual(await decisionReasons(), ['rule:rung3-empty:classify-failed']);
  });
});

describe('skill dispatch — the ask is an egress path', () => {
  it('SK10: a `cmd:` skill never asks and never runs a worker', async () => {
    const cmdScript = join(scriptDir, 'cmd.cjs');
    await writeFile(cmdScript, CMD_SCRIPT, 'utf8');
    await baseConfig();
    await skill('sk10', `cmd: node ${cmdScript.replace(/\\/g, '/')}`);
    const result = await runCommand('sk10', [], 0);
    assert.equal(result.success, true, result.error);

    assert.equal(modelAsks.length, 0, 'a script-only skill has no need to classify');
    assert.deepEqual(await shadowLines(), []);
    assert.deepEqual(Object.keys(await ran()), []);
  });

  it('SK12: the classified text is secret-redacted before it leaves the machine', async () => {
    await createTempSecrets(tempDir, 'PLANTED_SECRET=zq9v7x2k4m8p\n');
    resetRedactCache();
    await baseConfig();
    await skill('sk12', `worker: wa\ndescription: read the item ${'zq9v7x2k4m8p'} out loud`);
    const result = await runCommand('sk12', [], 0);
    assert.equal(result.success, true, result.error);
    assert.equal(modelAsks.length, 1);
    const sent = JSON.stringify(modelAsks[0]);
    assert.ok(sent.includes('<redacted:PLANTED_SECRET>'), 'the planted value must be replaced, not merely absent');
    assert.equal(sent.includes('zq9v7x2k4m8p'), false, 'the raw value must never reach the ask');
  });
});
