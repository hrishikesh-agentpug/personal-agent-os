// Constraint rules at the DISPATCH SEAM, end to end (unified-routing-brain
// phase A, WP-A1). Every case runs the real `runWithFailover` / `runCommand`
// against a scratch PA_HOME with real (fake-CLI) workers, so nothing here is a
// re-statement of the resolver: the unit matrix lives in constraint-rules.test.ts
// and this file only asks "did the right worker actually run".
//
// Every window is the always-open `{days:[0..6], start_hour:0, end_hour:24}`
// (D14): the cases are about the seam, not about clock arithmetic, and a
// time-dependent fixture is how this suite's siblings went stale.
//
// KNOWN-BAD (named per case): before this change nothing in workers.ts or
// run.ts consulted the rules, so W1/W2/W7 (ban) and W3/W5 (demote) all run the
// worker the rule was written to suppress.

import './test-env-guard.js';
import { describe, it, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { writeFile, mkdir, readFile, rm } from 'fs/promises';
import { join } from 'path';
import { tmpdir } from 'os';
import { createTempPaHome, createTempConfig, createTempSkill, createTempSecrets, cleanup } from './helpers.js';
import { runWithFailover, NO_WORKERS_AVAILABLE_ERROR, clearRateLimitCache } from '../src/workers.js';
import { runCommand } from '../src/commands/run.js';

// handleSkillResult's failure path fires notifyUser.
process.env.PA_NOTIFY_DISABLED = '1';

let tempDir: string;
let scriptDir: string;
let markerPath: string;

const ALWAYS = { days: [0, 1, 2, 3, 4, 5, 6], start_hour: 0, end_hour: 24 };

function rules(action: 'demote' | 'ban', workers: string[]): Record<string, unknown> {
  return { cost_tier: { rules: [{ workers, window: ALWAYS, action }] } };
}

beforeEach(async () => {
  tempDir = await createTempPaHome();
  await createTempSecrets(tempDir, '');
  clearRateLimitCache();
  scriptDir = join(tmpdir(), `pa-test-constraint-${Date.now()}-${Math.floor(process.hrtime()[1] % 100000)}`);
  await mkdir(scriptDir, { recursive: true });
  markerPath = join(scriptDir, 'ran.txt');
});

afterEach(async () => {
  await cleanup(tempDir);
  try { await rm(scriptDir, { recursive: true, force: true }); } catch { /* scratch */ }
});

/** A fake worker that appends its name to a shared marker (the "did it really
 *  spawn?" proof — an output assertion alone cannot show a worker was never
 *  reached) and echoes it on stdout. */
async function fakeWorkerScript(name: string): Promise<string> {
  const path = join(scriptDir, `${name}.js`);
  await writeFile(path, [
    'const fs = require("fs");',
    `fs.appendFileSync(${JSON.stringify(markerPath)}, ${JSON.stringify(name)} + "\\n");`,
    `process.stdout.write("ran ${name}");`,
  ].join('\n'), 'utf8');
  return path;
}

async function ranWorkers(): Promise<string[]> {
  try {
    return (await readFile(markerPath, 'utf8')).split('\n').filter(Boolean);
  } catch {
    return [];
  }
}

async function worker(over: { name: string; priority: number; extra?: Record<string, unknown> }) {
  const script = await fakeWorkerScript(over.name);
  return {
    name: over.name,
    command: 'node',
    args: [script],
    check: 'echo ok',
    priority: over.priority,
    rate_limit_patterns: [],
    ...(over.extra ?? {}),
  };
}

describe('runWithFailover — ban removes a worker from automatic dispatch', () => {
  it('W1 KNOWN-BAD: a banned worker never spawns; the next candidate answers', async () => {
    const a = await worker({ name: 'A', priority: 1 });
    const b = await worker({ name: 'B', priority: 2 });
    await createTempConfig(tempDir, [a, b], rules('ban', ['A']));

    const { result, worker: who } = await runWithFailover('unused', { timeout: 10 });

    assert.equal(who, 'B');
    assert.equal(result.success, true);
    assert.deepEqual(await ranWorkers(), ['B'], 'A must never be spawned, not merely lose the race');
  });

  it('W2 KNOWN-BAD: a fully banned pool ends at NO_WORKERS_AVAILABLE_ERROR with no spawn', async () => {
    const a = await worker({ name: 'A', priority: 1 });
    await createTempConfig(tempDir, [a], rules('ban', ['A']));

    const { result, worker: who } = await runWithFailover('unused', { timeout: 10, resource: 'skill-ban-all' });

    assert.equal(who, 'none', 'no worker was attempted');
    assert.equal(result.success, false);
    assert.equal(result.error, NO_WORKERS_AVAILABLE_ERROR, 'the existing zero-attempt result, not a new state');
    assert.deepEqual(await ranWorkers(), []);
  });
});

describe('runWithFailover — demote only reorders', () => {
  it('W3 KNOWN-BAD: a demoted worker is tried LAST, not removed', async () => {
    const a = await worker({ name: 'A', priority: 1 });
    const b = await worker({ name: 'B', priority: 2 });
    await createTempConfig(tempDir, [a, b], rules('demote', ['A']));

    const { result, worker: who } = await runWithFailover('unused', { timeout: 10 });

    assert.equal(who, 'B');
    assert.equal(result.success, true);
    assert.deepEqual(await ranWorkers(), ['B'], 'A is reordered, never skipped');
  });

  it('W5 KNOWN-BAD: a demote outranks the router\'s candidateOrder', async () => {
    const a = await worker({ name: 'A', priority: 1 });
    const b = await worker({ name: 'B', priority: 2 });
    await createTempConfig(tempDir, [a, b], rules('demote', ['A']));

    // candidateOrder alone would run A first; the demote must still win.
    const { worker: who } = await runWithFailover('unused', { timeout: 10, candidateOrder: ['A', 'B'] });

    assert.equal(who, 'B');
  });

  it('W6 regression: with no rules and no model_router block the static order is byte-identical', async () => {
    const a = await worker({ name: 'A', priority: 1 });
    const b = await worker({ name: 'B', priority: 2 });
    await createTempConfig(tempDir, [a, b]);

    const { worker: who } = await runWithFailover('unused', { timeout: 10 });

    assert.equal(who, 'A');
    assert.deepEqual(await ranWorkers(), ['A']);
  });

  it('regression: rules: [] keeps the static order even alongside a model_router block', async () => {
    // `rules: []` means "off" — the legacy zai demotion must not sneak back.
    const a = await worker({ name: 'zclaude', priority: 1 });
    const b = await worker({ name: 'B', priority: 2 });
    await createTempConfig(tempDir, [a, b], {
      cost_tier: { rules: [] },
      model_router: { zai_workers: ['zclaude'] },
    });

    const { worker: who } = await runWithFailover('unused', { timeout: 10 });

    assert.equal(who, 'zclaude', 'no rules active at 00:00-24:00 means no demotion');
  });
});

describe('runWithFailover — a ban outranks a pin, a demote does not', () => {
  it('W4a: preferredWorker wins over a demote (a demote only reorders)', async () => {
    const a = await worker({ name: 'A', priority: 1 });
    const b = await worker({ name: 'B', priority: 2 });
    await createTempConfig(tempDir, [a, b], rules('demote', ['A']));

    const { worker: who } = await runWithFailover('unused', { timeout: 10, preferredWorker: 'A' });

    assert.equal(who, 'A', 'the pin is applied after the partition, so it still goes first');
  });

  it('W4b KNOWN-BAD: a ban beats preferredWorker', async () => {
    const a = await worker({ name: 'A', priority: 1 });
    const b = await worker({ name: 'B', priority: 2 });
    await createTempConfig(tempDir, [a, b], rules('ban', ['A']));

    const { worker: who } = await runWithFailover('unused', { timeout: 10, preferredWorker: 'A' });

    assert.equal(who, 'B');
    assert.deepEqual(await ranWorkers(), ['B']);
  });
});

describe('runCommand — the direct preferred-worker arm honors a ban', () => {
  let origWarn: typeof console.warn;
  let warns: string[] = [];

  beforeEach(() => {
    warns = [];
    origWarn = console.warn;
    console.warn = (...args: any[]) => { warns.push(args.map(String).join(' ')); };
  });

  afterEach(() => { console.warn = origWarn; });

  it('W7 KNOWN-BAD: a banned `worker:` pin falls back to failover and says so', async () => {
    const a = await worker({ name: 'A', priority: 1 });
    const b = await worker({ name: 'B', priority: 2 });
    await createTempConfig(tempDir, [a, b], rules('ban', ['A']));
    await createTempSkill(tempDir, 'banned-pin', ['---', 'worker: A', '---', 'prompt'].join('\n'));

    const result = await runCommand('banned-pin');

    assert.equal(result.success, true);
    assert.ok(result.output?.includes('ran B'), `expected B's output, got ${result.output}`);
    assert.deepEqual(await ranWorkers(), ['B'], 'the banned pin must never be spawned directly');
    assert.ok(
      warns.some((w) => w.includes('preferred worker A is banned by a constraint rule right now; falling back to failover for banned-pin')),
      `expected the S14 warn, got ${JSON.stringify(warns)}`,
    );
  });

  it('W8 KNOWN-BAD: with no_fallback the banned pin fails the skill without running anything', async () => {
    const a = await worker({ name: 'A', priority: 1 });
    const b = await worker({ name: 'B', priority: 2 });
    await createTempConfig(tempDir, [a, b], rules('ban', ['A']));
    await createTempSkill(tempDir, 'banned-nofallback', ['---', 'worker: A', 'no_fallback: true', '---', 'prompt'].join('\n'));

    const result = await runCommand('banned-nofallback');

    assert.equal(result.success, false);
    assert.equal(result.error, 'worker A is banned by a constraint rule');
    assert.deepEqual(await ranWorkers(), [], 'neither the banned pin nor a fallback worker ran');
    assert.ok(
      warns.some((w) => w.includes('preferred worker A is banned by a constraint rule right now; not running banned-nofallback')),
      `expected the S14 "not running" warn, got ${JSON.stringify(warns)}`,
    );
  });
});
