// A skill that names a MANUAL_ONLY worker in frontmatter must run that worker
// FIRST — explicitly naming it IS the selection the manual_only contract
// (workers.ts autoDispatchEligibility, 2026-08-21 operator directive) requires
// — and the skill's worker_args may reach only that named worker, never a
// failover worker. Observed live 2026-11-29 05:57Z (update-brain, worker:
// zclaude, manual_only): with the skills surface live the frontmatter worker
// was treated as a mere incumbent hint, the router's chain ran
// claude→devin→opencode→kilo (kilo printing its usage help on the zclaude-only
// worker_args), and the named worker was skipped as "manual_only (not
// explicitly selected)".
//
// Driven like skill-dispatch-parity-e2e.test.ts: the REAL `runCommand`, the
// REAL `runWithFailover`, the REAL `decideSkillDispatch` and fake workers
// (`node` subprocesses) that append what they ACTUALLY saw — name, argv,
// decision stamp — to a shared JSONL, so the ORDER of attempts is observable
// (per-name files cannot see order).
//
//   MP1  the named manual_only worker runs FIRST; args stop at it
//   MP1b discriminator: with a mid-chain failure the failover argv stays clean
//   MP2  automatic traffic keeps the guard: the manual_only worker is skipped
//   MP3  success path: exactly one run, on the named worker, with its args
//   MP4  `pa run --worker <manual_only>` is an explicit command — no ask
//
// Hermeticity: a temp `PA_HOME` per case pins every read (config, the cooldown
// map, `worker-pids/`, the router shadow log) to the scratch dir;
// `TYPESAFE_API_KEY`/`TYPESAFE_BASE_URL` are DELETED and the ask is injected
// through `__skillDispatchTestSeams`, so no real classifier call can happen.
// Synthetic ids only. No live ledger, bot or server is touched.

import './test-env-guard.js';
import { describe, it, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { createTempPaHome, createTempConfig, createTempSkill, createTempSecrets, cleanup } from './helpers.js';
import { runCommand } from '../src/commands/run.js';
import { clearRateLimitCache } from '../src/workers.js';
import { resetAvailabilityCacheForTests } from '../src/lib/model-router/availability.js';
import { flushLog } from '../src/lib/log.js';
import { __skillDispatchTestSeams } from '../src/lib/model-router/skill-dispatch.js';
import type { TypeSafeRequest, TypeSafeResult } from '../src/lib/typesafe-client.js';

const SKILL_BODY = "Summarize the operator's open items and propose next steps.";

let tempDir: string;
let scriptDir: string;
let modelAsks: TypeSafeRequest[] = [];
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
  for (const [k, v] of Object.entries(savedEnv)) {
    if (v === undefined) delete process.env[k];
    else process.env[k] = v;
  }
  savedEnv.clear();
}

// ---------------------------------------------------------------------------
// Fake workers: a subprocess that appends what it actually saw, in order
// ---------------------------------------------------------------------------

/**
 * A .cjs FILE, never an inline multi-line `-e` (the A4a harness documents the
 * Windows spawn hazard). Appends one JSONL line per attempt to a SHARED log so
 * the order of the failover cascade is observable. A worker whose name is in
 * `failNames` records the attempt and then exits 1 — the only way a failover
 * cascade actually happens.
 */
async function writeFakeWorker(dir: string, failNames: string[]): Promise<void> {
  const scriptPath = join(dir, 'skill-worker.cjs');
  const out = [
    "const fs = require('node:fs');",
    "const path = require('node:path');",
    `const failNames = new Set(${JSON.stringify(failNames)});`,
    'let d = "";',
    "process.stdin.on('data', (c) => { d += c; });",
    "process.stdin.on('end', () => {",
    "  const name = process.argv[2] || 'unknown';",
    '  fs.appendFileSync(',
    `    path.join(${JSON.stringify(dir)}, 'ran.log'),`,
    '    JSON.stringify({',
    '      name,',
    '      argv: process.argv.slice(2),',
    '      env: {',
    '        PA_ROUTING_DECISION: process.env.PA_ROUTING_DECISION ?? null,',
    '        PA_WORKER_MODEL: process.env.PA_WORKER_MODEL ?? null,',
    '      },',
    '    }) + "\\n");',
    `  process.stdout.write(Buffer.from(${JSON.stringify(Buffer.from('skill worker done', 'utf8').toString('base64'))}, 'base64').toString('utf8'));`,
    '  process.exitCode = failNames.has(name) ? 1 : 0;',
    '});',
    '',
  ].join('\n');
  await writeFile(scriptPath, out, 'utf8');
}

/** Worker configs. `wm` is MANUAL_ONLY and rank 1 in the static order, so any
 *  run that reaches it WITHOUT an explicit selection is automatic traffic —
 *  the guard must skip it. Only `wb` declares a model tunable, so a `--model`
 *  argv can only come from a router hop. */
function workerDefs(dir: string): unknown[] {
  const scriptPath = join(dir, 'skill-worker.cjs').replace(/\\/g, '/');
  const worker = (name: string, priority: number, extra: Record<string, unknown> = {}) => ({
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
    ...extra,
  });
  return [
    worker('wm', 1, { manual_only: true }),
    worker('wa', 2),
    worker('wb', 3, { tunables: { model: { args: ['--model', '{value}'] } } }),
    worker('wc', 4),
  ];
}

const BASE_TABLE = [
  { worker: 'wa', max_tier: 'quick_lookup', max_score: 2 },
  { worker: 'wb', model: 'mb', max_tier: 'standard', max_score: 4 },
  { worker: 'wc', max_tier: 'rich_toolchain', max_score: 5 },
];

function routerBlock(): Record<string, unknown> {
  // A present block means the router decides; pins never steer a
  // router-decided run.
  return {
    table: BASE_TABLE,
    shadow_path: join(tmpdir(), `pa-test-skillpin-shadow-${process.pid}-${Math.floor(Math.random() * 1e6)}.jsonl`),
  };
}

async function baseConfig(): Promise<void> {
  await createTempConfig(tempDir, workerDefs(scriptDir), {
    cost_tier: { rules: [] },
    model_router: routerBlock(),
  });
}

async function skill(id: string, frontmatter: string): Promise<void> {
  await createTempSkill(tempDir, id, `---\n${frontmatter}\n---\n${SKILL_BODY}`);
}

const PIN_ARGS = ['--pinflag', 'pv'];

/** The frontmatter under test: the manual_only worker + worker_args written
 *  for it (the update-brain shape: zclaude + `--add-dir`). */
const PINNED_FRONTMATTER = `worker: wm\nworker_args:\n  - ${PIN_ARGS[0]}\n  - ${PIN_ARGS[1]}`;

interface RanEntry { name: string; argv: string[]; env: Record<string, string | null> }

async function ranLines(): Promise<RanEntry[]> {
  const p = join(scriptDir, 'ran.log');
  if (!existsSync(p)) return [];
  return (await readFile(p, 'utf8')).split('\n').filter(Boolean).map((l) => JSON.parse(l));
}

async function logText(): Promise<string> {
  await flushLog();
  const p = join(tempDir, 'app.log.jsonl');
  if (!existsSync(p)) return '';
  return readFile(p, 'utf8');
}

// ---------------------------------------------------------------------------
// The canned router ask (records the request so "the brain was never asked"
// stays observable)
// ---------------------------------------------------------------------------

function uniform(options: string[], choice: string, weight: number): Record<string, number> {
  const out: Record<string, number> = {};
  for (const o of options) out[o] = o === choice ? weight : 0.05;
  return out;
}

/** wb > wc > wa — the router's chain never carries the manual_only worker. */
function chainProbabilities(options: string[]): Record<string, number> {
  const rank = ['wb', 'wc', 'wa'];
  const out: Record<string, number> = {};
  for (const o of options) {
    const r = rank.indexOf(o);
    out[o] = r === -1 ? 0.01 : 0.9 - r * 0.1;
  }
  return out;
}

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

beforeEach(async () => {
  tempDir = await createTempPaHome();
  scriptDir = join(tmpdir(), `pa-test-skillpin-${Date.now()}-${process.pid}-${Math.floor(Math.random() * 1e6)}`);
  await mkdir(scriptDir, { recursive: true });
  await createTempSecrets(tempDir, '');
  resetAvailabilityCacheForTests();
  clearRateLimitCache();
  modelAsks = [];
  pinEnv();
  __skillDispatchTestSeams.ask = cannedAsk;
});

afterEach(async () => {
  // flushLog() is MANDATORY before the temp PA_HOME goes away: log entries are
  // pinned to the PA_HOME captured at ENQUEUE (see skill-dispatch-parity-e2e).
  await flushLog();
  delete __skillDispatchTestSeams.ask;
  delete __skillDispatchTestSeams.healthFn;
  restoreEnv();
  await cleanup(tempDir);
  try { await rm(scriptDir, { recursive: true, force: true }); } catch { /* scratch */ }
});

describe('skill pins a manual_only worker (live 2026-11-29 skillpin defect)', () => {
  it('MP1: the named manual_only worker runs FIRST with its worker_args, and the brain is never asked', async () => {
    await writeFakeWorker(scriptDir, ['wm']); // wm records, then fails -> a real failover cascade
    await baseConfig();
    await skill('mp1', PINNED_FRONTMATTER);
    const result = await runCommand('mp1', [], 0);
    assert.equal(result.success, true, result.error);

    const ran = await ranLines();
    assert.equal(ran[0].name, 'wm', `the named manual_only worker must be tried FIRST, got: ${JSON.stringify(ran.map((r) => r.name))}`);
    const i = ran[0].argv.indexOf(PIN_ARGS[0]);
    assert.ok(i >= 0 && ran[0].argv[i + 1] === PIN_ARGS[1], `the named worker's argv must carry its worker_args: ${JSON.stringify(ran[0].argv)}`);
    assert.equal(ran[0].env.PA_ROUTING_DECISION, 'rule');
    assert.equal(ran.filter((r) => r.name === 'wm').length, 1, 'the named worker is tried exactly once');
    assert.equal(modelAsks.length, 0, 'a manual_only selection decides outright — no classifier ask');
  });

  it('MP1b: the worker_args never reach a failover worker (mid-chain failure discriminator)', async () => {
    // The NAMED worker itself fails (post-fix it is the first hop), and the
    // next static hop fails too — a two-hop cascade whose survivors must carry
    // none of wm's worker_args.
    await writeFakeWorker(scriptDir, ['wm', 'wa']);
    await baseConfig();
    await skill('mp1b', PINNED_FRONTMATTER);
    const result = await runCommand('mp1b', [], 0);
    assert.equal(result.success, true, result.error);

    const ran = await ranLines();
    assert.equal(ran[0].name, 'wm', `the named manual_only worker must be tried FIRST, got: ${JSON.stringify(ran.map((r) => r.name))}`);
    assert.ok(ran.length > 2, 'a mid-chain failure must produce a failover cascade');
    for (const r of ran.slice(1)) {
      assert.equal(r.argv.indexOf(PIN_ARGS[0]), -1, `worker_args must never reach failover worker ${r.name}: ${JSON.stringify(r.argv)}`);
    }
  });

  it('MP2: automatic traffic keeps the guard — the manual_only worker is skipped, never spawned', async () => {
    await writeFakeWorker(scriptDir, ['wb', 'wc', 'wa']); // everything the chain names fails
    await baseConfig();
    await skill('mp2', 'description: no worker frontmatter'); // NO explicit selection
    await runCommand('mp2', [], 0);

    const ran = await ranLines();
    assert.equal(ran.some((r) => r.name === 'wm'), false, 'a manual_only worker must never receive automatic failover traffic');
    assert.ok(ran.length > 0, 'the automatic chain still runs');
    const log = await logText();
    assert.ok(log.includes('skip: wm — manual_only (not explicitly selected)'), 'the guard skip line must be logged');
  });

  it('MP3: success path — exactly one run, on the named manual_only worker, with its args', async () => {
    await writeFakeWorker(scriptDir, []);
    await baseConfig();
    await skill('mp3', PINNED_FRONTMATTER);
    const result = await runCommand('mp3', [], 0);
    assert.equal(result.success, true, result.error);

    const ran = await ranLines();
    assert.deepEqual(ran.map((r) => r.name), ['wm']);
    const i = ran[0].argv.indexOf(PIN_ARGS[0]);
    assert.ok(i >= 0 && ran[0].argv[i + 1] === PIN_ARGS[1], `argv must carry worker_args: ${JSON.stringify(ran[0].argv)}`);
    assert.equal(modelAsks.length, 0);
  });

  it('MP4: `pa run --worker <manual_only>` is an explicit operator command — direct, with args, no ask', async () => {
    await writeFakeWorker(scriptDir, []);
    await baseConfig();
    await skill('mp4', PINNED_FRONTMATTER);
    const result = await runCommand('mp4', [], 0, 'wm');
    assert.equal(result.success, true, result.error);

    const ran = await ranLines();
    assert.deepEqual(ran.map((r) => r.name), ['wm']);
    const i = ran[0].argv.indexOf(PIN_ARGS[0]);
    assert.ok(i >= 0 && ran[0].argv[i + 1] === PIN_ARGS[1], `argv must carry worker_args: ${JSON.stringify(ran[0].argv)}`);
    assert.equal(modelAsks.length, 0);
  });
});
