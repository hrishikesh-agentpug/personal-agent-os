// Operator decision A4 (2026-12-07): an operator model pick reaches SKILL
// runs. A caller that dispatches `pa run <skill>` from a picked conversation
// passes the governing envelope through PA_MANUAL_SELECT (raw JSON-TEXT); run
// .ts parses it with THE one parser (tolerant — absent/invalid ⇒ today's
// no-pick behavior), forwards it into decideSkillDispatch, and stamps the
// same per-hop operator-select provenance vocabulary a lane turn stamps.
//
//   A4-1  a resolvable pick governs the run: the picked worker serves FIRST
//         with the picked model on its argv, the honor word stamps 'operator',
//         and PA_MANUAL_SELECT rides into the child env (the inheritance rule
//         — the governing pick reaches grandchildren). RED-FIRST.
//   A4-2  a pick whose worker is BENCHED resolves to nothing: the run still
//         serves (fail-open), and the serving hop stamps 'unavailable' — the
//         honest why-not (item 1c). RED-FIRST.
//   A4-3  precedence byte-identity: with `pa run --worker` the explicit
//         command still decides outright — no ask, no stamp (the command row
//         keeps today's silence; the pick would lie there, not inform).
//   A4-4  an INVALID PA_MANUAL_SELECT is today's behavior byte-identically
//         (tolerant parse — never a failure).
//
// Driven like skill-manual-pin-e2e.test.ts: the REAL runCommand, the REAL
// runWithFailover, the REAL decideSkillDispatch and fake workers (`node`
// subprocesses) that append what they ACTUALLY saw. Hermeticity: a temp
// PA_HOME per case pins every read (config, the cooldown map, the model
// catalog, the router shadow log); TYPESAFE keys are DELETED and the ask is
// injected through __skillDispatchTestSeams. Synthetic ids only.

import './test-env-guard.js';
import { describe, it, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { createTempPaHome, createTempConfig, createTempSkill, createTempSecrets, cleanup } from './helpers.js';
import { runCommand } from '../src/commands/run.js';
import { clearRateLimitCache, recordRateLimit } from '../src/rate-limits.js';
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
  // The fake worker inherits process.env — a stray provenance or pick key in
  // the suite environment would read as a stamp this run never made.
  for (const k of Object.keys(process.env)) {
    if (k.startsWith('PA_ROUTING_') || k.startsWith('PA_WORKER_') || k === 'PA_SKILL_OCCURRENCE' || k === 'PA_MANUAL_SELECT') {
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
    '        PA_ROUTING_OPERATOR_SELECT: process.env.PA_ROUTING_OPERATOR_SELECT ?? null,',
    '        PA_WORKER_MODEL: process.env.PA_WORKER_MODEL ?? null,',
    '        PA_MANUAL_SELECT: process.env.PA_MANUAL_SELECT ?? null,',
    '      },',
    '    }) + "\\n");',
    `  process.stdout.write(Buffer.from(${JSON.stringify(Buffer.from('skill worker done', 'utf8').toString('base64'))}, 'base64').toString('utf8'));`,
    '  process.exitCode = failNames.has(name) ? 1 : 0;',
    '});',
    '',
  ].join('\n');
  await writeFile(scriptPath, out, 'utf8');
}

/** Only `wb` declares a model tunable, so a `--model` argv can only come from
 *  a router hop — and only `wb` has a catalog entry, so a NAMED model pick
 *  resolves only against wb's pool. */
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
  return {
    table: BASE_TABLE,
    shadow_path: join(tmpdir(), `pa-test-skillmsel-shadow-${process.pid}-${Math.floor(Math.random() * 1e6)}.jsonl`),
  };
}

/** The catalog: wb's live pool carries the pickable id, so a NAMED model pick
 *  resolves (resolveManualSelect's pool-membership check). */
async function writeCatalog(): Promise<void> {
  await writeFile(
    join(tempDir, 'model-catalog.json'),
    JSON.stringify({
      version: 1,
      generatedAt: '2026-12-07T00:00:00.000Z',
      workers: { wb: { live: ['mb', 'mpickm'], source: 'test fixture', probed: false } },
      deprecated: {},
    }),
    'utf8',
  );
}

async function baseConfig(): Promise<void> {
  await createTempConfig(tempDir, workerDefs(scriptDir), {
    cost_tier: { rules: [] },
    model_router: routerBlock(),
  });
}

async function skill(id: string, frontmatter = 'description: no worker frontmatter'): Promise<void> {
  await createTempSkill(tempDir, id, `---\n${frontmatter}\n---\n${SKILL_BODY}`);
}

interface RanEntry { name: string; argv: string[]; env: Record<string, string | null> }

async function ranLines(): Promise<RanEntry[]> {
  const p = join(scriptDir, 'ran.log');
  if (!existsSync(p)) return [];
  return (await readFile(p, 'utf8')).split('\n').filter(Boolean).map((l) => JSON.parse(l));
}

// ---------------------------------------------------------------------------
// The canned router ask (records the request so "the brain was asked" stays
// observable) — wb ranks first in the chain.
// ---------------------------------------------------------------------------

function uniform(options: string[], choice: string, weight: number): Record<string, number> {
  const out: Record<string, number> = {};
  for (const o of options) out[o] = o === choice ? weight : 0.05;
  return out;
}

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
  scriptDir = join(tmpdir(), `pa-test-skillmsel-${Date.now()}-${process.pid}-${Math.floor(Math.random() * 1e6)}`);
  await mkdir(scriptDir, { recursive: true });
  await createTempSecrets(tempDir, '');
  resetAvailabilityCacheForTests();
  clearRateLimitCache();
  modelAsks = [];
  pinEnv();
  __skillDispatchTestSeams.ask = cannedAsk;
});

afterEach(async () => {
  await flushLog();
  delete __skillDispatchTestSeams.ask;
  delete __skillDispatchTestSeams.healthFn;
  restoreEnv();
  await cleanup(tempDir);
  try { await rm(scriptDir, { recursive: true, force: true }); } catch { /* scratch */ }
});

function setPick(raw: string | undefined): void {
  if (raw === undefined) delete process.env.PA_MANUAL_SELECT;
  else process.env.PA_MANUAL_SELECT = raw;
}

describe('operator pick reaches skill runs via PA_MANUAL_SELECT (decision A4)', () => {
  it('A4-1: a resolvable pick governs the run — picked worker first, picked model on argv, honored word, env rides', async () => {
    await writeFakeWorker(scriptDir, []);
    await baseConfig();
    await writeCatalog();
    await skill('a41');
    setPick('{"cli":"wb","model":"mpickm"}');
    try {
      const result = await runCommand('a41', [], 0);
      assert.equal(result.success, true, result.error);

      const ran = await ranLines();
      assert.equal(ran.length, 1, `exactly one run, got: ${JSON.stringify(ran.map((r) => r.name))}`);
      assert.equal(ran[0].name, 'wb', 'the picked worker serves first');
      const i = ran[0].argv.indexOf('--model');
      assert.ok(i >= 0 && ran[0].argv[i + 1] === 'mpickm', `the picked model must ride the argv: ${JSON.stringify(ran[0].argv)}`);
      assert.equal(ran[0].env.PA_ROUTING_OPERATOR_SELECT, 'operator', 'every constrained level honored');
      assert.equal(ran[0].env.PA_WORKER_MODEL, 'mpickm', 'the hop model is the picked model');
      // The inheritance rule: the governing pick reaches the child env, so a
      // grandchild `pa run` (a nested skill deliverable of the same turn)
      // re-reads it.
      assert.equal(ran[0].env.PA_MANUAL_SELECT, '{"cli":"wb","model":"mpickm"}', 'PA_MANUAL_SELECT rides into the child env');
      assert.equal(modelAsks.length, 1, 'the brain was asked once');
    } finally {
      setPick(undefined);
    }
  });

  it('A4-2: a pick whose worker is benched stamps unavailable on the serving hop (item 1c)', async () => {
    await writeFakeWorker(scriptDir, []);
    await baseConfig();
    await writeCatalog();
    await skill('a42');
    // A REAL bench (rate-limit-state.json in the temp PA_HOME) — the resolver
    // reads it through peekActiveBenches and rejects the pick.
    await recordRateLimit('wb', 30, '[quota-daily] A4-2 fixture — active bench', 'quota-daily');
    setPick('{"cli":"wb","model":"mpickm"}');
    try {
      const result = await runCommand('a42', [], 0);
      assert.equal(result.success, true, result.error);

      const ran = await ranLines();
      assert.ok(ran.length > 0, 'the run still serves — fail-open');
      assert.ok(!ran.some((r) => r.name === 'wb'), 'the benched pick worker never runs');
      assert.equal(ran[0].env.PA_ROUTING_OPERATOR_SELECT, 'unavailable',
        'a parseable pick that did not resolve stamps the honest why-not');
    } finally {
      setPick(undefined);
    }
  });

  it('A4-3: `pa run --worker` precedence is byte-identical — the command decides, no pick stamp', async () => {
    await writeFakeWorker(scriptDir, []);
    await baseConfig();
    await writeCatalog();
    await skill('a43', 'worker: wm\ndescription: pinned');
    setPick('{"cli":"wb","model":"mpickm"}');
    try {
      const result = await runCommand('a43', [], 0, 'wm');
      assert.equal(result.success, true, result.error);

      const ran = await ranLines();
      assert.deepEqual(ran.map((r) => r.name), ['wm'], 'the explicit command worker runs, not the pick');
      assert.equal(modelAsks.length, 0, 'a command decides outright — no ask');
      assert.equal(ran[0].env.PA_ROUTING_OPERATOR_SELECT, null,
        'the command row keeps today\'s silence — unavailable would lie there');
    } finally {
      setPick(undefined);
    }
  });

  it('A4-4: an invalid PA_MANUAL_SELECT is today\'s no-pick behavior', async () => {
    await writeFakeWorker(scriptDir, []);
    await baseConfig();
    await skill('a44');
    setPick('not-json-at-all{{');
    try {
      const result = await runCommand('a44', [], 0);
      assert.equal(result.success, true, result.error);
      const ran = await ranLines();
      assert.ok(ran.length > 0);
      assert.equal(ran[0].env.PA_ROUTING_OPERATOR_SELECT, null, 'invalid pick ⇒ no stamp, no failure');
      assert.equal(modelAsks.length, 1, 'the ask still ran, pick-less');
    } finally {
      setPick(undefined);
    }
  });

  it('A4-5 (follow-up): the marker loses to a SERVED pick — cooling at decision, healthy at cascade stamps operator', async () => {
    await writeFakeWorker(scriptDir, []);
    await baseConfig();
    await writeCatalog();
    await skill('a45');
    setPick('{"cli":"wb","model":"mpickm"}');
    // The decision-time consult sees cooling (the seam), but the REAL state
    // the cascade consults is healthy — the cooldown expired between the
    // decision and the attempt. The pick's worker is legitimately SERVED, so
    // the serving hop must prefer the honor comparison ('operator') over the
    // stale marker.
    __skillDispatchTestSeams.healthFn = async () =>
      new Map([['wb', { isCoolingDown: true, consecutiveFailures: 0 }]]);
    try {
      const result = await runCommand('a45', [], 0);
      assert.equal(result.success, true, result.error);

      const ran = await ranLines();
      assert.equal(ran.length, 1, `exactly one run, got: ${JSON.stringify(ran.map((r) => r.name))}`);
      assert.equal(ran[0].name, 'wb', 'the cascade served the pick\'s worker — the decision-time cooling never held');
      const i = ran[0].argv.indexOf('--model');
      assert.ok(i >= 0 && ran[0].argv[i + 1] === 'mpickm', `the pick governed the argv: ${JSON.stringify(ran[0].argv)}`);
      assert.equal(ran[0].env.PA_ROUTING_OPERATOR_SELECT, 'operator',
        'a SERVED pick stamps honored — the decision-time marker must not lie about it');
    } finally {
      delete __skillDispatchTestSeams.healthFn;
      setPick(undefined);
    }
  });

  it('A4-6: full chain — a BARE pick whose worker a REAL constraint ban removes stamps unavailable end to end', async () => {
    await writeFakeWorker(scriptDir, []);
    // A real config read path: the ban lives in cost_tier.rules, so the
    // decision consult produces the MARKER (the pick still resolves — bans
    // are not a resolver check), the cascade really skips the banned worker,
    // and the serving hop stamps the honest why-not. Distinct from A4-2,
    // which exercises the resolver-rejection path (no carrier at all).
    await createTempConfig(tempDir, workerDefs(scriptDir), {
      cost_tier: {
        rules: [{ workers: ['wb'], window: { days: [0, 1, 2, 3, 4, 5, 6], start_hour: 0, end_hour: 24 }, action: 'ban' }],
      },
      model_router: routerBlock(),
    });
    await writeCatalog();
    await skill('a46');
    setPick('{"cli":"wb"}');
    try {
      const result = await runCommand('a46', [], 0);
      assert.equal(result.success, true, result.error);

      const ran = await ranLines();
      assert.ok(ran.length > 0, 'the run still serves');
      assert.ok(!ran.some((r) => r.name === 'wb'), 'the banned pick worker never runs');
      assert.equal(ran[0].env.PA_ROUTING_OPERATOR_SELECT, 'unavailable',
        'the marker path stamps unavailable end to end on a bare pick');
    } finally {
      setPick(undefined);
    }
  });
});
