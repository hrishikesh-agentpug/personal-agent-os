// model-arrival-autopilot maintenance job tests (operator directive 2026-11-28,
// vi-1113539c5971). Every test runs in a temp PA_HOME with the fixed fixture
// clock NOW passed through ctx.now — no real ~/.pa writes, no Date.now(), no
// LLM, no cards, no prompts.

import { describe, it, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync } from 'fs';
import { readFile, writeFile } from 'fs/promises';
import { join } from 'path';
import { findJob } from '../src/lib/maintenance/registry.js';
import type { MaintenanceJobContext } from '../src/lib/maintenance/types.js';
import { runArrivalAutopilot } from '../src/lib/maintenance/jobs/model-arrival-autopilot.js';
import type { ModelCapabilitiesFile } from '../src/lib/model-capabilities.js';
import { createTempPaHome, cleanup } from './helpers.js';

const NOW = new Date('2026-01-07T07:00:00Z').getTime();
const DATE = '2026-01-07';
const HEAL_COMMENT = `    # auto-healed ${DATE} by model-arrival-autopilot (directive 2026-11-28, vi-1113539c5971)`;

function ctx(): MaintenanceJobContext {
  return { now: NOW, everyMs: 86_400_000 };
}

let home = '';

beforeEach(async () => {
  home = await createTempPaHome();
});

afterEach(async () => {
  await cleanup(home);
});

/** parseConfigText requires name+command+args+check on every worker row. */
function workerYaml(name: string): string {
  return `  - name: ${name}\n    command: echo\n    args: []\n    check: echo\n`;
}

function catalogJson(workers: Record<string, unknown>, deprecated: Record<string, unknown> = {}): string {
  return JSON.stringify({ version: 1, generatedAt: new Date(NOW).toISOString(), workers, deprecated }, null, 2);
}

function worker(live: string[], defaultModel?: string): Record<string, unknown> {
  return {
    live,
    source: 'test fixture',
    probed: false,
    ...(defaultModel === undefined ? {} : { default: defaultModel }),
  };
}

/** A worker entry carrying catalog pricing details for the given ids. */
function workerWithDetails(
  live: string[],
  details: Record<string, unknown>,
  defaultModel?: string,
): Record<string, unknown> {
  return { ...worker(live, defaultModel), details };
}

async function writeCatalog(workers: Record<string, unknown>, deprecated: Record<string, unknown> = {}): Promise<void> {
  await writeFile(join(home, 'model-catalog.json'), catalogJson(workers, deprecated), 'utf8');
}

async function readJson(path: string): Promise<any> {
  return JSON.parse(await readFile(path, 'utf8'));
}

// ---------------------------------------------------------------------------
// Registration
// ---------------------------------------------------------------------------

describe('model-arrival-autopilot registration', () => {
  it('is a daily, non-destructive, idle-gated pa job with its own detail contract', () => {
    const job = findJob('model-arrival-autopilot');
    assert.ok(job, 'model-arrival-autopilot must be registered');
    assert.equal(job!.host, 'pa');
    const everyMs = typeof job!.everyMs === 'function' ? job!.everyMs() : job!.everyMs;
    assert.equal(everyMs, 86_400_000, 'daily cadence');
    assert.equal(job!.destructive, false);
    assert.equal(job!.shedWhenDegraded, true);
    assert.deepEqual(job!.targets, [], 'own-state writes are not retention targets');
    assert.equal(job!.runWhen, 'idle');
  });
});

// ---------------------------------------------------------------------------
// a. provisioning + born-enabled toggle
// ---------------------------------------------------------------------------

describe('step 1 + 2 — new live model', () => {
  it('writes a level-matched family-prior baseline and a true toggle key', async () => {
    await writeFile(
      join(home, 'config.yaml'),
      `model_router:\n  table: []\nworkers:\n${workerYaml('agy')}`,
      'utf8',
    );
    // gemini-3.8-flash-low is the -low kin one generation back; the -medium
    // sibling and the same-generation argon -low alias must NOT be the prior.
    await writeCatalog({ agy: worker(['gemini-4-hydrogen-low']) });

    const result = await runArrivalAutopilot(ctx());
    assert.equal(result.touched, 2);

    const overlay = await readJson(join(home, 'model-capabilities.json'));
    const entry = overlay.models['gemini-4-hydrogen-low'];
    assert.ok(entry, 'new id provisioned into the overlay');
    assert.deepEqual(entry.strengths, { speed: 1 }, 'exact -low family prior');
    assert.equal(entry.latency, 'fast');
    assert.equal(entry.quotaBurn, 'light');
    assert.deepEqual(entry.cost, { kind: 'flat', basis: 'quota' });
    assert.equal(entry.asOf, DATE, 'asOf is the run date from ctx.now');
    assert.deepEqual(entry.aliases, [], 'a baseline never inherits another model\'s aliases');

    const prefs = await readJson(join(home, 'model-prefs.json'));
    assert.equal(prefs.model['agy/gemini-4-hydrogen-low'], true, 'born enabled');
    assert.deepEqual((result.detail as any).provisioned, ['gemini-4-hydrogen-low']);
    assert.deepEqual((result.detail as any).createdToggles, ['agy/gemini-4-hydrogen-low']);
  });
});

// ---------------------------------------------------------------------------
// b. an explicit false is control, not a gate
// ---------------------------------------------------------------------------

describe('step 2 — explicit operator toggle', () => {
  it('leaves an existing false key false', async () => {
    await writeFile(
      join(home, 'config.yaml'),
      `model_router:\n  table: []\nworkers:\n${workerYaml('agy')}`,
      'utf8',
    );
    await writeCatalog({ agy: worker(['already-here']) });
    await writeFile(
      join(home, 'model-prefs.json'),
      JSON.stringify({ cli: {}, model: { 'agy/already-here': false } }),
      'utf8',
    );

    await runArrivalAutopilot(ctx());
    const prefs = await readJson(join(home, 'model-prefs.json'));
    assert.equal(prefs.model['agy/already-here'], false, 'operator decision untouched');
    assert.deepEqual((await readJson(join(home, 'model-capabilities.json'))).models['already-here'].strengths, {
      speed: 0.5,
      tool_use: 0.4,
    }, 'conservative fallback when no kin and no worker default');
  });
});

// ---------------------------------------------------------------------------
// c. retired row with a live successor — byte preservation
// ---------------------------------------------------------------------------

const TABLE_FIXTURE = `model_router:
  # router table — order is rank (comment must survive)
  table:
    # heal me
    - worker: gemworker
      model: gemini-3.8-flash-low
      max_tier: standard
      max_score: 3
    # keep this row as-is
    - worker: other
      model: keep-me
      max_tier: quick_lookup
      max_score: 1
  # after table comment
workers:
${workerYaml('gemworker')}${workerYaml('other')}`;

describe('step 3 — table self-heal', () => {
  it('rewrites a retired row to its live successor and preserves every other byte', async () => {
    await writeFile(join(home, 'config.yaml'), TABLE_FIXTURE, 'utf8');
    await writeCatalog(
      {
        gemworker: worker(['gemini-4-hydrogen-low']),
        other: worker(['keep-me']),
      },
      { gemworker: { 'gemini-3.8-flash-low': { lastSeenAt: new Date(NOW).toISOString(), lastSource: 'declared' } } },
    );

    const result = await runArrivalAutopilot(ctx());
    const actual = await readFile(join(home, 'config.yaml'), 'utf8');
    const expected = TABLE_FIXTURE
      .replace('model: gemini-3.8-flash-low', 'model: gemini-4-hydrogen-low')
      .replace('    - worker: gemworker', `${HEAL_COMMENT}\n    - worker: gemworker`);
    assert.equal(actual, expected, 'only the successor token and one comment line changed');
    assert.ok(actual.includes('# router table — order is rank (comment must survive)'));
    assert.ok(actual.includes('# heal me'));
    assert.ok(actual.includes('# keep this row as-is'));
    assert.ok(actual.includes('# after table comment'));
    assert.match(actual, /model: gemini-4-hydrogen-low/);
    assert.deepEqual((result.detail as any).healed, [
      'gemworker/gemini-3.8-flash-low -> gemini-4-hydrogen-low',
    ]);
    assert.deepEqual((result.detail as any).unhealable, []);
  });
});

// ---------------------------------------------------------------------------
// d. unhealable row — untouched, named in the detail/alerts
// ---------------------------------------------------------------------------

const UNHEALABLE_FIXTURE = `model_router:
  table:
    - worker: nowhere
      model: ghost-model
      max_tier: standard
      max_score: 3
workers:
${workerYaml('nowhere')}`;

describe('step 3 — unhealable row', () => {
  it('leaves the row untouched and reports it as an alert line (no prompt)', async () => {
    await writeFile(join(home, 'config.yaml'), UNHEALABLE_FIXTURE, 'utf8');
    await writeCatalog(
      { nowhere: worker([]) },
      { nowhere: { 'ghost-model': { lastSeenAt: new Date(NOW).toISOString(), lastSource: 'declared' } } },
    );

    const result = await runArrivalAutopilot(ctx());
    assert.equal(await readFile(join(home, 'config.yaml'), 'utf8'), UNHEALABLE_FIXTURE);
    assert.deepEqual((result.detail as any).unhealable, ['nowhere/ghost-model']);
    assert.match((result.detail as any).alert, /unhealable routing row\(s\): nowhere\/ghost-model/);
    assert.deepEqual((result.detail as any).healed, []);
  });
});

// ---------------------------------------------------------------------------
// e. a retired autopilot key never disables the job
// ---------------------------------------------------------------------------

describe('retired autopilot key', () => {
  it('autopilot.enabled: false is ignored and the job still runs', async () => {
    const cfg = `model_router:
  autopilot:
    enabled: false
  table: []
workers:
${workerYaml('agy')}`;
    await writeFile(join(home, 'config.yaml'), cfg, 'utf8');
    await writeCatalog({ agy: worker(['gemini-4-hydrogen-low']) });
    const prefsPath = join(home, 'model-prefs.json');
    const prefsBefore = JSON.stringify({ cli: { agy: true }, model: { 'agy/old': false } });
    await writeFile(prefsPath, prefsBefore, 'utf8');

    const result = await runArrivalAutopilot(ctx());
    assert.notDeepEqual(result.detail, { skipped: 'disabled' });
    assert.ok(result.touched > 0, 'the job provisioned the new model despite the retired key');
    assert.ok(existsSync(join(home, 'model-capabilities.json')), 'the overlay was written');
    assert.notEqual(await readFile(prefsPath, 'utf8'), prefsBefore, 'prefs were written');
  });
});

// ---------------------------------------------------------------------------
// f. cost-aware baseline provisioning (directive 2026-11-28,
//    vi-8c1531333eda) — brief 01 lands catalog details; this wave carries
//    them into the provisioned capability entry's cost basis.
// ---------------------------------------------------------------------------

describe('step 1 — cost-aware baseline', () => {
  it('overlays absolute plan credits + relativeCost for a glm-5.4[1m] detail', async () => {
    await writeFile(
      join(home, 'config.yaml'),
      `model_router:\n  table: []\nworkers:\n${workerYaml('zai')}`,
      'utf8',
    );
    await writeCatalog({
      zai: workerWithDetails(['glm-5.4[1m]'], {
        'glm-5.4[1m]': { credits: { input: 4.6, cachedInput: 1.1, output: 16 }, relativeCost: 1.0 },
      }),
    });

    await runArrivalAutopilot(ctx());
    const entry = (await readJson(join(home, 'model-capabilities.json'))).models['glm-5.4[1m]'];
    assert.ok(entry, 'new id provisioned');
    assert.deepEqual(entry.cost, {
      kind: 'flat',
      basis: 'quota',
      credits: { input: 4.6, cachedInput: 1.1, output: 16 },
      relativeCost: 1,
    }, 'catalog credits + relativeCost win over the kin profile cost');
    assert.deepEqual(entry.strengths, { reasoning: 0.8, agentic: 0.8, tool_use: 0.7, speed: 0.5 }, 'non-cost fields keep today\'s derivation');
  });

  it('overlays per-token rates including cachedInputPerM for a devin-style detail', async () => {
    await writeFile(
      join(home, 'config.yaml'),
      `model_router:\n  table: []\nworkers:\n${workerYaml('devin')}`,
      'utf8',
    );
    await writeCatalog({
      devin: workerWithDetails(['devin-4.5-sonnet'], {
        'devin-4.5-sonnet': { inputPerM: 3, outputPerM: 15, cachedInputPerM: 0.3 },
      }),
    });

    await runArrivalAutopilot(ctx());
    const entry = (await readJson(join(home, 'model-capabilities.json'))).models['devin-4.5-sonnet'];
    assert.ok(entry, 'new id provisioned');
    assert.deepEqual(entry.cost, {
      kind: 'per-token',
      inputPerM: 3,
      outputPerM: 15,
      cachedInputPerM: 0.3,
    }, 'all three finite per-token numbers carried over');
  });

  it('keeps today\'s cost shape for an id with no catalog pricing', async () => {
    await writeFile(
      join(home, 'config.yaml'),
      `model_router:\n  table: []\nworkers:\n${workerYaml('agy')}`,
      'utf8',
    );
    await writeCatalog({ agy: worker(['gemini-4-hydrogen-low']) });

    await runArrivalAutopilot(ctx());
    const entry = (await readJson(join(home, 'model-capabilities.json'))).models['gemini-4-hydrogen-low'];
    assert.deepEqual(entry.cost, { kind: 'flat', basis: 'quota' }, 'no details -> unchanged cost shape');
  });

  it('never touches an id already in the runtime overlay even when the catalog has pricing', async () => {
    const original = `${JSON.stringify({
      version: 1,
      models: {
        'glm-5.4[1m]': {
          aliases: [],
          strengths: { reasoning: 0.99 },
          latency: 'slow',
          quotaBurn: 'light',
          cost: { kind: 'flat', basis: 'subscription' },
          asOf: '2026-01-01',
        },
      },
    }, null, 2)}\n`;
    await writeFile(join(home, 'model-capabilities.json'), original, 'utf8');
    await writeFile(
      join(home, 'config.yaml'),
      `model_router:\n  table: []\nworkers:\n${workerYaml('zai')}`,
      'utf8',
    );
    await writeCatalog({
      zai: workerWithDetails(['glm-5.4[1m]'], {
        'glm-5.4[1m]': { credits: { input: 4.6, cachedInput: 1.1, output: 16 }, relativeCost: 1 },
      }),
    });

    await runArrivalAutopilot(ctx());
    assert.equal(await readFile(join(home, 'model-capabilities.json'), 'utf8'), original, 'overlay entry byte-unchanged');
  });
});

// ---------------------------------------------------------------------------
// brief 11 (verification 2026-11-28, vi-8c1531333eda) — regressions for the
// three CONFIRMED defects: a corrupt-but-readable overlay threw out of `run`,
// findSuccessor could guess a successor across product lines/levels, and a
// CRLF config got an LF-only provenance comment. Written against the unfixed
// source first (RED), then the fix lands (GREEN).
// ---------------------------------------------------------------------------

function retiredRowConfig(model: string, workerName: string): string {
  return `model_router:\n  table:\n    - worker: ${workerName}\n      model: ${model}\n      max_tier: standard\n      max_score: 3\nworkers:\n${workerYaml(workerName)}`;
}

function retiredIn(workerName: string, model: string): Record<string, unknown> {
  return { [workerName]: { [model]: { lastSeenAt: new Date(NOW).toISOString(), lastSource: 'declared' } } };
}

describe('brief 11 — verifier-confirmed autopilot defects', () => {
  it('1. a kin entry without cost resolves and provisions the conservative flat/quota cost', async () => {
    await writeFile(
      join(home, 'model-capabilities.json'),
      `${JSON.stringify({
        version: 1,
        models: {
          'gemini-4-hydrogen-high': {
            aliases: [],
            strengths: { reasoning: 0.9 },
            latency: 'medium',
            quotaBurn: 'heavy',
            asOf: '2026-01-01',
          },
        },
      }, null, 2)}\n`,
      'utf8',
    );
    await writeFile(
      join(home, 'config.yaml'),
      `model_router:\n  table: []\nworkers:\n${workerYaml('zai')}`,
      'utf8',
    );
    await writeCatalog({ zai: worker(['gemini-5-hydrogen-high']) });

    const result = await runArrivalAutopilot(ctx()); // must resolve, never throw
    const entry = (await readJson(join(home, 'model-capabilities.json'))).models['gemini-5-hydrogen-high'];
    assert.ok(entry, 'new id provisioned from the cost-less kin');
    assert.deepEqual(entry.cost, { kind: 'flat', basis: 'quota' }, 'invalid kin cost is never copied');
    assert.deepEqual((result.detail as any).provisioned, ['gemini-5-hydrogen-high']);
  });

  it('2. aliases: 5 and a non-object overlay entry do not abort other ids', async () => {
    await writeFile(
      join(home, 'model-capabilities.json'),
      `${JSON.stringify({
        version: 1,
        models: {
          'gemini-4-hydrogen-high': {
            aliases: 5,
            strengths: { reasoning: 0.9 },
            latency: 'medium',
            quotaBurn: 'heavy',
            cost: { kind: 'flat', basis: 'quota' },
            asOf: '2026-01-01',
          },
          junk: 7,
        },
      }, null, 2)}\n`,
      'utf8',
    );
    await writeFile(
      join(home, 'config.yaml'),
      `model_router:\n  table: []\nworkers:\n${workerYaml('agy')}`,
      'utf8',
    );
    await writeCatalog({ agy: worker(['gemini-5-hydrogen-low']) });

    const result = await runArrivalAutopilot(ctx()); // must resolve, never throw
    const overlay = await readJson(join(home, 'model-capabilities.json'));
    assert.ok(overlay.models['gemini-5-hydrogen-low'], 'a valid kin still provisions its new id');
    assert.deepEqual((result.detail as any).provisioned, ['gemini-5-hydrogen-low']);
  });

  it('3. two same-level next-generation product lines are unhealable, not guessed', async () => {
    const config = retiredRowConfig('gemini-3.8-flash-low', 'agy');
    await writeFile(join(home, 'config.yaml'), config, 'utf8');
    await writeCatalog(
      { agy: worker(['gemini-4-argon-low', 'gemini-4-hydrogen-low']) },
      retiredIn('agy', 'gemini-3.8-flash-low'),
    );

    const result = await runArrivalAutopilot(ctx());
    assert.equal(await readFile(join(home, 'config.yaml'), 'utf8'), config, 'ambiguous row untouched');
    assert.deepEqual((result.detail as any).healed, []);
    assert.deepEqual((result.detail as any).unhealable, [
      'agy/gemini-3.8-flash-low (ambiguous successor: gemini-4-argon-low | gemini-4-hydrogen-low)',
    ]);
  });

  it('4. a level-less retired id is never rewritten to a level-suffixed candidate', async () => {
    const config = retiredRowConfig('gemini-3.8-flash', 'agy');
    await writeFile(join(home, 'config.yaml'), config, 'utf8');
    // Honest fixture (brief 13): NO explicit default. A `live[0]` fallback
    // would reintroduce one of the very level-suffixed ids under test.
    await writeCatalog(
      { agy: worker(['gemini-4-hydrogen-high', 'gemini-4-hydrogen-low']) },
      retiredIn('agy', 'gemini-3.8-flash'),
    );

    const result = await runArrivalAutopilot(ctx());
    const actual = await readFile(join(home, 'config.yaml'), 'utf8');
    assert.equal(actual, config, 'no level-matched candidate — row untouched');
    assert.equal(actual.includes('gemini-4-hydrogen-high'), false);
    assert.equal(actual.includes('gemini-4-hydrogen-low'), false);
    assert.deepEqual((result.detail as any).healed, []);
  });

  it('6. a CRLF config heal inserts a CRLF comment and introduces no lone LF', async () => {
    const config = retiredRowConfig('gemini-3.8-flash-low', 'gemworker').replace(/\n/g, '\r\n');
    await writeFile(join(home, 'config.yaml'), config, 'utf8');
    await writeCatalog(
      { gemworker: worker(['gemini-4-hydrogen-low']) },
      retiredIn('gemworker', 'gemini-3.8-flash-low'),
    );

    const result = await runArrivalAutopilot(ctx());
    const actual = await readFile(join(home, 'config.yaml'), 'utf8');
    assert.match(actual, /# auto-healed[^\n]*\r\n/, 'provenance comment ends with CRLF');
    assert.equal(/(?<!\r)\n/.test(actual), false, 'no mixed line endings');
    assert.deepEqual((result.detail as any).healed, [
      'gemworker/gemini-3.8-flash-low -> gemini-4-hydrogen-low',
    ]);
  });

  it('7. a throwing per-id build is named in detail.errors and other ids still land', async () => {
    await writeFile(
      join(home, 'config.yaml'),
      `model_router:\n  table: []\nworkers:\n${workerYaml('agy')}`,
      'utf8',
    );
    // A catalog detail with a throwing getter makes baselineProfile throw for
    // exactly one id (the one being built), with no production test seam.
    const catalog: any = {
      version: 1,
      generatedAt: new Date(NOW).toISOString(),
      workers: {
        agy: { live: ['explode-me', 'gemini-4-hydrogen-low'], source: 'test fixture', probed: false, details: {} },
      },
      deprecated: {},
    };
    Object.defineProperty(catalog.workers.agy.details, 'explode-me', {
      enumerable: true,
      get(): never {
        throw new Error('fixture build exploded');
      },
    });

    // PA-6 pairing rule: a read seam without its writer now fails closed, so
    // the writer is an in-memory collector and the assertions read ITS file.
    let writtenOverlay: ModelCapabilitiesFile | undefined;
    const result = await runArrivalAutopilot(ctx(), {
      readCatalogFn: () => catalog,
      writeCapabilitiesFn: async (file) => {
        writtenOverlay = file;
      },
    });
    const overlay = { models: writtenOverlay?.models ?? {} };
    assert.ok(overlay.models['gemini-4-hydrogen-low'], 'the other id is provisioned and written');
    assert.equal(overlay.models['explode-me'], undefined, 'the throwing id is skipped');
    assert.deepEqual((result.detail as any).provisioned, ['gemini-4-hydrogen-low']);
    assert.ok(
      (result.detail as any).errors.includes('explode-me: fixture build exploded'),
      'detail.errors names the failing id',
    );
  });
});

// ---------------------------------------------------------------------------
// brief 13 (verification 2026-11-28, vi-8c1531333eda) — the heal fallback is
// the worker's EXPLICIT catalog default only. No explicit default => the row
// is reported, never guessed from `live[0]`. Written against the unfixed
// source first (RED), then the fix lands (GREEN).
// ---------------------------------------------------------------------------

describe('brief 13 — explicit catalog default is the only fallback', () => {
  it('T-A. a worker with no explicit default leaves a zero-candidate row untouched and reports it', async () => {
    const config = retiredRowConfig('gemini-3.8-flash', 'agy');
    await writeFile(join(home, 'config.yaml'), config, 'utf8');
    await writeCatalog(
      { agy: worker(['gemini-4-hydrogen-high', 'gemini-4-hydrogen-low']) },
      retiredIn('agy', 'gemini-3.8-flash'),
    );

    const result = await runArrivalAutopilot(ctx());
    assert.equal(await readFile(join(home, 'config.yaml'), 'utf8'), config, 'config text unchanged');
    assert.deepEqual((result.detail as any).healed, []);
    assert.ok(
      ((result.detail as any).unhealable as string[]).includes('agy/gemini-3.8-flash'),
      'row reported as unhealable',
    );
  });

  it('T-B. an explicit LIVE default heals a row with no next-generation candidate', async () => {
    const config = retiredRowConfig('gpt-5-terra', 'codex');
    await writeFile(join(home, 'config.yaml'), config, 'utf8');
    await writeCatalog(
      { codex: worker(['gpt-5.6-terra'], 'gpt-5.6-terra') },
      retiredIn('codex', 'gpt-5-terra'),
    );

    const result = await runArrivalAutopilot(ctx());
    const expected = config
      .replace('model: gpt-5-terra', 'model: gpt-5.6-terra')
      .replace('    - worker: codex', `${HEAL_COMMENT}\n    - worker: codex`);
    assert.equal(await readFile(join(home, 'config.yaml'), 'utf8'), expected, 'row rewritten to the explicit default');
    assert.deepEqual((result.detail as any).healed, ['codex/gpt-5-terra -> gpt-5.6-terra']);
    assert.deepEqual((result.detail as any).unhealable, []);
  });

  it('T-C. an explicit default that is NOT live leaves the row untouched and reported', async () => {
    const config = retiredRowConfig('gpt-5-terra', 'codex');
    await writeFile(join(home, 'config.yaml'), config, 'utf8');
    await writeCatalog(
      { codex: worker(['unrelated-live'], 'not-live-explicit') },
      retiredIn('codex', 'gpt-5-terra'),
    );

    const result = await runArrivalAutopilot(ctx());
    assert.equal(await readFile(join(home, 'config.yaml'), 'utf8'), config, 'row untouched');
    assert.deepEqual((result.detail as any).healed, []);
    assert.deepEqual((result.detail as any).unhealable, ['codex/gpt-5-terra']);
  });
});

// ---------------------------------------------------------------------------
// brief A3 (backlog PA-6, incident 2026-11-28 14:55:43Z) — the run must
// FAIL CLOSED when any read seam of a writer pair is injected without its
// writer (the omitted writer defaults to the LIVE install's file, which is
// how a verifier probe replaced the real capability overlay), and a throwing
// capability write must be REPORTED, never thrown. Written against the
// unfixed source first (RED), then the fix lands (GREEN). Sentinels prove
// zero writes byte-for-byte.
// ---------------------------------------------------------------------------

const CAPS_SENTINEL = '{\n  "version": 1,\n  "models": {}\n}\n';
const PREFS_SENTINEL = '{"cli":{},"model":{}}';
const PLAIN_CONFIG_SENTINEL = `model_router:\n  table: []\nworkers:\n${workerYaml('agy')}`;

async function writeSentinels(config: string = PLAIN_CONFIG_SENTINEL): Promise<void> {
  await writeFile(join(home, 'model-capabilities.json'), CAPS_SENTINEL, 'utf8');
  await writeFile(join(home, 'model-prefs.json'), PREFS_SENTINEL, 'utf8');
  await writeFile(join(home, 'config.yaml'), config, 'utf8');
}

async function sentinelsUntouched(config: string = PLAIN_CONFIG_SENTINEL): Promise<void> {
  assert.equal(await readFile(join(home, 'model-capabilities.json'), 'utf8'), CAPS_SENTINEL, 'capabilities sentinel untouched');
  assert.equal(await readFile(join(home, 'model-prefs.json'), 'utf8'), PREFS_SENTINEL, 'prefs sentinel untouched');
  assert.equal(await readFile(join(home, 'config.yaml'), 'utf8'), config, 'config sentinel untouched');
}

describe('brief A3 — partial deps fail closed (PA-6)', () => {
  it('T-partial-caps. read seams without writeCapabilitiesFn: zero writes, partial-deps detail', async () => {
    await writeSentinels();
    const catalog = JSON.parse(catalogJson({ agy: worker(['brand-new-live-id']) }));

    const result = await runArrivalAutopilot(ctx(), {
      readCatalogFn: () => catalog,
      readCapabilitiesFn: () => ({ version: 1, models: {} }),
      // writeCapabilitiesFn deliberately NOT injected
    });

    assert.equal(result.touched, 0);
    const detail = result.detail as any;
    assert.equal(detail.skipped, 'partial-deps');
    assert.deepEqual(detail.partialDeps, ['readCatalogFn, readCapabilitiesFn without writeCapabilitiesFn']);
    assert.ok(detail.alert.startsWith('partial deps:'), 'alert names the partial deps');
    await sentinelsUntouched();
  });

  it('T-partial-prefs. loadPrefsFn without writePrefsFn: partial-deps naming only the prefs pair', async () => {
    await writeSentinels();
    const catalog = JSON.parse(catalogJson({ agy: worker(['brand-new-live-id']) }));

    const result = await runArrivalAutopilot(ctx(), {
      readCatalogFn: () => catalog,
      readCapabilitiesFn: () => ({ version: 1, models: {} }),
      writeCapabilitiesFn: async () => {},
      loadPrefsFn: () => ({ cli: {}, model: {} }),
      readConfigRawFn: async () => PLAIN_CONFIG_SENTINEL,
      loadConfigFn: async () => ({ model_router: { table: [] } }) as any,
      writeConfigRawFn: async () => {},
      // writePrefsFn deliberately NOT injected
    });

    assert.equal(result.touched, 0);
    const detail = result.detail as any;
    assert.equal(detail.skipped, 'partial-deps');
    assert.deepEqual(detail.partialDeps, ['loadPrefsFn without writePrefsFn']);
    await sentinelsUntouched();
  });

  it('T-partial-config. readConfigRawFn + loadConfigFn without writeConfigRawFn: the LIVE config.yaml is never healed', async () => {
    // A retired row with exactly one live successor — the input that, against
    // the unfixed code, heals through the DEFAULT writer.
    const config = retiredRowConfig('gemini-3.8-flash-low', 'gemworker');
    await writeSentinels(config);
    const catalog = JSON.parse(catalogJson(
      { gemworker: worker(['gemini-4-hydrogen-low']) },
      retiredIn('gemworker', 'gemini-3.8-flash-low'),
    ));

    const result = await runArrivalAutopilot(ctx(), {
      readCatalogFn: () => catalog,
      readCapabilitiesFn: () => ({ version: 1, models: {} }),
      writeCapabilitiesFn: async () => {},
      loadPrefsFn: () => ({ cli: {}, model: {} }),
      writePrefsFn: async () => {},
      readConfigRawFn: async () => config,
      loadConfigFn: async () => ({
        model_router: {
          table: [{ worker: 'gemworker', model: 'gemini-3.8-flash-low', max_tier: 'standard', max_score: 3 }],
        },
      }) as any,
      // writeConfigRawFn deliberately NOT injected
    });

    assert.equal(result.touched, 0);
    const detail = result.detail as any;
    assert.equal(detail.skipped, 'partial-deps');
    assert.deepEqual(detail.partialDeps, ['readConfigRawFn, loadConfigFn without writeConfigRawFn']);
    await sentinelsUntouched(config);
  });

  it('T-caps-write-fails. a throwing capability write resolves, is reported, steps 2 and 3 still run', async () => {
    const config = retiredRowConfig('gemini-3.8-flash-low', 'gemworker');
    await writeSentinels(config);
    const catalog = JSON.parse(catalogJson(
      { gemworker: worker(['gemini-4-hydrogen-low']) },
      retiredIn('gemworker', 'gemini-3.8-flash-low'),
    ));
    const writtenPrefs: any[] = [];
    const writtenConfigs: string[] = [];

    // Must RESOLVE — a throwing writer escapes `run` today.
    const result = await runArrivalAutopilot(ctx(), {
      readCatalogFn: () => catalog,
      readCapabilitiesFn: () => ({ version: 1, models: {} }),
      writeCapabilitiesFn: async () => {
        throw new Error('caps boom');
      },
      loadPrefsFn: () => ({ cli: {}, model: {} }),
      writePrefsFn: async (prefs) => {
        writtenPrefs.push(prefs);
      },
      readConfigRawFn: async () => config,
      loadConfigFn: async () => ({
        model_router: {
          table: [{ worker: 'gemworker', model: 'gemini-3.8-flash-low', max_tier: 'standard', max_score: 3 }],
        },
      }) as any,
      writeConfigRawFn: async (text) => {
        writtenConfigs.push(text);
      },
    });

    const detail = result.detail as any;
    assert.deepEqual(detail.provisioned, [], 'unpersisted ids are not claimed as provisioned');
    const stepErrors = detail.stepErrors as string[];
    assert.equal(stepErrors.length, 1);
    assert.match(stepErrors[0], /^capabilities: caps boom; not persisted: /);
    assert.ok(stepErrors[0].includes('gemini-4-hydrogen-low'), 'the unpersisted id is named');
    assert.ok((detail.alert as string).includes(stepErrors[0]), 'the alert line carries the failed write');
    assert.equal(writtenPrefs.length, 1, 'the prefs writer was still called when it had work');
    assert.equal(writtenConfigs.length, 1, 'the config writer was still called when it had work');
    assert.deepEqual(detail.healed, ['gemworker/gemini-3.8-flash-low -> gemini-4-hydrogen-low']);
  });
});
