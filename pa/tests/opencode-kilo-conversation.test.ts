// opencode + kilo as main-conversation workers (WP-T, operator decision 2026-11-07).
//
// Crosses three seams with REAL producer output:
//   config shape (manual_only) -> floorChain / autoDispatchEligibility,
//   catalog + prefs -> buildDispatchHops -> buildHopExtraArgs -> executeWorker,
//   fake CLI NDJSON -> the real stream parser (reply + session id captured).

import './test-env-guard.js';

import { describe, it, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createTempPaHome, createTempSecrets, cleanup } from './helpers.js';
import { floorChain } from '../src/lib/model-router/floor.js';
import type { FloorHealth } from '../src/lib/model-router/floor.js';
import { buildDispatchHops, buildHopExtraArgs } from '../src/lib/model-router/dispatch-hops.js';
import { resolveHopModel } from '../src/lib/model-router/model-resolution.js';
import type { ModelResolutionDeps } from '../src/lib/model-router/model-resolution.js';
import { autoDispatchEligibility } from '../src/rate-limits.js';
import { executeWorker } from '../src/workers.js';
import type { ModelRouterPolicyRow, WorkerConfig } from '../src/types.js';

// The rows drafted in WP-T-opencode-kilo-REPORT.md "Config diff for the orchestrator":
// last-resort helpers at the END of the table, capped at standard / score 3.
const TABLE: ModelRouterPolicyRow[] = [
  { worker: 'agy', model: 'gemini-3.8-flash-high', max_tier: 'standard', max_score: 4 },
  { worker: 'zclaude', max_tier: 'rich_toolchain', max_score: 5 },
  { worker: 'codex', max_tier: 'rich_toolchain', max_score: 5 },
  { worker: 'devin', max_tier: 'rich_toolchain', max_score: 5 },
  { worker: 'opencode', max_tier: 'standard', max_score: 3 },
  { worker: 'kilo', max_tier: 'standard', max_score: 3 },
];

const ok = (): FloorHealth => ({ isCoolingDown: false, consecutiveFailures: 0 });
const cooling = (): FloorHealth => ({ isCoolingDown: true, consecutiveFailures: 0 });

function health(over: Record<string, FloorHealth>): Map<string, FloorHealth> {
  return new Map(Object.entries({ agy: ok(), zclaude: ok(), codex: ok(), devin: ok(), opencode: ok(), kilo: ok(), ...over }));
}

// Catalog shaped like the live one: ids carry the CLI's own provider prefix.
function deps(prefsModel: Record<string, boolean>): ModelResolutionDeps {
  return {
    catalog: {
      version: 1,
      generatedAt: '2026-11-07T00:00:00.000Z',
      workers: {
        opencode: {
          live: ['opencode/beam-free', 'opencode/glm-5.3-flash-free', 'opencode/google-vertex/claude-opus-5@default'],
          source: 'live probe',
          probed: true,
        },
        kilo: {
          live: ['kilo/kilo-auto/free', 'kilo/cohere/north-mini-code:free', 'kilo/anthropic/claude-opus-5'],
          default: 'kilo/kilo-auto/free',
          source: 'live probe',
          probed: true,
        },
      },
    } as unknown as ModelResolutionDeps['catalog'],
    prefs: { cli: {}, model: prefsModel },
    runtime: null,
  };
}

// What the operator's Model Settings page writes: key = `${cli}/${rawModel}`.
const FREE_ONLY_PREFS = {
  'opencode/opencode/google-vertex/claude-opus-5@default': false,
  'kilo/kilo/anthropic/claude-opus-5': false,
};

describe('opencode + kilo conversation readiness', () => {
  it('manual_only keeps them out of the router floor; removing it admits them as the LAST resort', () => {
    const allCooling = health({ agy: cooling(), zclaude: cooling(), codex: cooling(), devin: cooling() });

    const before = floorChain({
      table: TABLE,
      workers: [{ name: 'agy' }, { name: 'zclaude' }, { name: 'codex' }, { name: 'devin' }, { name: 'opencode', manual_only: true }, { name: 'kilo', manual_only: true }],
      health: allCooling,
    });
    assert.deepEqual(before, [], 'manual_only opencode/kilo are never auto-chosen');

    const after = floorChain({
      table: TABLE,
      workers: [{ name: 'agy' }, { name: 'zclaude' }, { name: 'codex' }, { name: 'devin' }, { name: 'opencode' }, { name: 'kilo' }],
      health: allCooling,
    });
    assert.deepEqual(after.map((p) => p.worker), ['opencode', 'kilo']);

    const healthyFleet = floorChain({
      table: TABLE,
      workers: [{ name: 'agy' }, { name: 'zclaude' }, { name: 'codex' }, { name: 'devin' }, { name: 'opencode' }, { name: 'kilo' }],
      health: health({}),
    });
    assert.deepEqual(healthyFleet.map((p) => p.worker), ['agy', 'zclaude', 'codex', 'devin', 'opencode', 'kilo'], 'never displaces a stronger worker');
  });

  it('autoDispatchEligibility: manual_only blocks, no manual_only admits (pin still works)', async () => {
    const home = await createTempPaHome();
    try {
      const base = { name: 'kilo', command: 'kilo', args: [], check: 'x', rate_limit_patterns: [], priority: 9, input_mode: 'arg', check_timeout: 5 } as unknown as WorkerConfig;
      assert.deepEqual(await autoDispatchEligibility({ ...base, manual_only: true }), { eligible: false, reason: 'manual_only' });
      assert.deepEqual(await autoDispatchEligibility({ ...base, manual_only: true }, { workerPin: 'kilo' }), { eligible: true });
      assert.deepEqual(await autoDispatchEligibility(base), { eligible: true });
    } finally {
      await cleanup(home);
    }
  });

  it('model resolution comes from catalog + Model Settings toggles: free pool only when paid rows are toggled off', () => {
    const d = deps(FREE_ONLY_PREFS);
    const oc = resolveHopModel('opencode', { tier: 'standard', score: 3 }, d);
    assert.deepEqual(oc.candidates, ['opencode/beam-free', 'opencode/glm-5.3-flash-free']);
    assert.equal(oc.model, 'opencode/beam-free');
    const kilo = resolveHopModel('kilo', { tier: 'standard', score: 3 }, d);
    assert.equal(kilo.model, 'kilo/kilo-auto/free');
    assert.ok(!kilo.candidates.includes('kilo/anthropic/claude-opus-5'));

    // The default is only as free as the toggles: nothing in the resolver
    // itself restricts a CLI to free models (reported as a gap, see REPORT).
    const wide = resolveHopModel('opencode', { tier: 'standard', score: 3 }, deps({}));
    assert.ok(wide.candidates.includes('opencode/google-vertex/claude-opus-5@default'));
  });

  it('a hop for opencode/kilo carries the catalog model as the LAST --model flag', () => {
    const d = deps(FREE_ONLY_PREFS);
    const hops = buildDispatchHops(['opencode', 'kilo'], TABLE, { tier: 'standard', score: 3 }, 3, undefined, d);
    assert.deepEqual(hops.map((h) => [h.worker, h.model]), [['opencode', 'opencode/beam-free'], ['kilo', 'kilo/kilo-auto/free']]);
    const kiloWorker = {
      name: 'kilo', command: 'kilo', args: ['run', '--format', 'json', '--model', 'kilo/kilo-auto/free', '--auto', '{prompt}'],
      check: 'x', rate_limit_patterns: [], priority: 9, input_mode: 'arg', check_timeout: 5,
      tunables: { model: { args: ['--model', '{value}'], description: 'm' } },
    } as unknown as WorkerConfig;
    const extra = buildHopExtraArgs(kiloWorker, hops[1], undefined);
    assert.deepEqual(extra, ['--model', 'kilo/kilo-auto/free']);
  });
});

describe('opencode + kilo turn dispatch (hop args -> real executeWorker -> NDJSON reply)', () => {
  let tempDir: string;
  let scriptDir: string;
  beforeEach(async () => {
    tempDir = await createTempPaHome();
    await createTempSecrets(tempDir, '');
    scriptDir = mkdtempSync(join(tmpdir(), 'pa-test-oc-kilo-turn-'));
  });
  afterEach(async () => {
    await cleanup(tempDir);
    rmSync(scriptDir, { recursive: true, force: true });
  });

  for (const cli of ['opencode', 'kilo'] as const) {
    it(`${cli}: a routed hop's --model reaches the CLI argv and the NDJSON reply + session id are captured`, async () => {
      const sid = `ses_${cli}_turn1`;
      const events = [
        { type: 'step_start', sessionID: sid, part: { type: 'step-start' } },
        { type: 'tool_use', sessionID: sid, part: { type: 'tool', tool: 'bash', state: { status: 'completed', output: 'TOOL-NOISE' } } },
        { type: 'text', sessionID: sid, part: { type: 'text', text: `${cli.toUpperCase()}-REPLY` } },
        { type: 'step_finish', sessionID: sid, part: { type: 'step-finish', reason: 'stop' } },
      ];
      const argvFile = join(scriptDir, 'argv.json');
      const script = join(scriptDir, `${cli}.mjs`);
      writeFileSync(script, `
import { writeFileSync } from 'node:fs';
writeFileSync(${JSON.stringify(argvFile)}, JSON.stringify(process.argv.slice(2)));
process.stdout.write(${JSON.stringify(events.map((e) => JSON.stringify(e)).join('\n') + '\n')});
`, 'utf8');

      const d = deps(FREE_ONLY_PREFS);
      const hops = buildDispatchHops([cli], TABLE, { tier: 'standard', score: 3 }, 3, undefined, d);
      const worker = {
        name: cli, command: `"${process.execPath}"`, args: [script, 'run', '--model', 'static/pinned-model'],
        check: 'echo ok', rate_limit_patterns: [], priority: 8, input_mode: 'stdin-text', check_timeout: 5,
        output_format: 'stream-json',
        tunables: { model: { args: ['--model', '{value}'], description: 'm' } },
      } as unknown as WorkerConfig;
      const extraArgs = buildHopExtraArgs(worker, hops[0], undefined);

      const result = await executeWorker(worker, 'hello', { timeout: 15, extraArgs });
      assert.equal(result.exitCode, 0);
      assert.equal(result.output, `${cli.toUpperCase()}-REPLY`);
      assert.ok(!result.output.includes('TOOL-NOISE'));
      assert.equal(result.sessionId, sid);

      const argv: string[] = JSON.parse(readFileSync(argvFile, 'utf8'));
      const lastModel = argv[argv.lastIndexOf('--model') + 1];
      assert.equal(lastModel, hops[0].model, 'last-wins --model is the catalog-resolved hop model, not the static pin');
      assert.ok(lastModel.endsWith(cli === 'opencode' ? '-free' : '/free'), 'free model selected');
    });
  }
  // WP-U (2026-11-07): the real kilo CLI crashes on a REPEATED --model flag
  // (yargs makes it an array -> "e.split is not a function", exit 1). The routed
  // hop appends its own --model, so the kilo worker's static args must carry NONE.
  // The fake CLI below rejects the broken shape exactly as the live binary does.
  it('kilo: static args must not carry --model (CLI rejects a duplicate); the hop model alone reaches argv', async () => {
    const argvFile = join(scriptDir, 'argv-kilo-dup.json');
    const script = join(scriptDir, 'kilo-strict.mjs');
    writeFileSync(script, `
import { writeFileSync } from 'node:fs';
const argv = process.argv.slice(2);
writeFileSync(${JSON.stringify(argvFile)}, JSON.stringify(argv));
if (argv.filter((a) => a === '--model').length > 1) {
  process.stderr.write('e.split is not a function (duplicate --model)');
  process.exit(1);
}
process.stdout.write(JSON.stringify({ type: 'text', sessionID: 'ses_kilo_strict', part: { type: 'text', text: 'KILO-OK' } }) + String.fromCharCode(10));
`, 'utf8');
    const d = deps(FREE_ONLY_PREFS);
    const hops = buildDispatchHops(['kilo'], TABLE, { tier: 'standard', score: 3 }, 3, undefined, d);
    const mk = (args: string[]) => ({
      name: 'kilo', command: `"${process.execPath}"`, args: [script, ...args],
      check: 'echo ok', rate_limit_patterns: [], priority: 9, input_mode: 'arg', check_timeout: 5,
      output_format: 'stream-json',
      tunables: { model: { args: ['--model', '{value}'], description: 'm' } },
    } as unknown as WorkerConfig);

    // Broken shape (what the live config had): static --model + hop --model => rejected.
    const broken = mk(['run', '--format', 'json', '--model', 'kilo/kilo-auto/free', '--auto', '{prompt}']);
    const bad = await executeWorker(broken, 'hello', { timeout: 15, extraArgs: buildHopExtraArgs(broken, hops[0], undefined) });
    assert.notEqual(bad.exitCode, 0, 'duplicate --model is rejected by the strict fake (mirrors live kilo)');

    // Corrected shape: no static --model; exactly one --model, the catalog hop model.
    const fixed = mk(['run', '--format', 'json', '--auto', '{prompt}']);
    const good = await executeWorker(fixed, 'hello', { timeout: 15, extraArgs: buildHopExtraArgs(fixed, hops[0], undefined) });
    assert.equal(good.exitCode, 0);
    assert.equal(good.output, 'KILO-OK');
    const argv: string[] = JSON.parse(readFileSync(argvFile, 'utf8'));
    assert.equal(argv.filter((a) => a === '--model').length, 1);
    assert.equal(argv[argv.indexOf('--model') + 1], hops[0].model);
  });
});
