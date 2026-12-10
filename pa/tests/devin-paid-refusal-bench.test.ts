// Devin bench scope: a weekly-credit refusal from a positively-PAID model
// benches the shared paid-model pool and that claimed model, never the whole
// worker — Devin's Free rows still answer while the paid allowance is spent.
// This preserves the 2026-11-12 incident fix (the router cannot re-pick the
// exhausted paid lane) without repeating its over-broad worker lockout.
// Free/default/unknown refusals still bench the worker because there is no
// evidence the free path remains usable. Drives the REAL runWithFailover +
// classifier + cooldown store with a fake `devin` that prints the real refusal
// text, over a catalog built by the REAL devin parser.

import './test-env-guard.js';
import { describe, it, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { writeFile, mkdir, rm, readFile } from 'fs/promises';
import { join } from 'path';
import { tmpdir } from 'os';
import { createTempPaHome, createTempConfig, createTempSecrets, cleanup } from './helpers.js';
import { flushLog } from '../src/lib/log.js';
import { runWithFailover } from '../src/workers.js';
import { isWorkerCoolingDown, clearRateLimitCache, getModelCooldown, getWorkerCooldown } from '../src/rate-limits.js';
import { parseDevinModels } from '../src/lib/maintenance/jobs/cli-model-catalog.js';
import { modelCatalogPath } from '../src/lib/model-catalog.js';
import type { WorkerConfig } from '../src/types.js';

const REAL = [
  'SWE-2 (swe-2)',
  '  swe-2-high                                SWE-2 High  [262K context, Free]',
  '',
  'Claude Fable 5.1 (claude-fable-5.1)',
  '  aliases: fable',
  '  claude-fable-5-1-high                     Claude Fable 5.1 High  [1M context, $10 / 1M Input · $50 / 1M Output]',
].join('\n');

const REFUSAL = 'Error: Agent error: Your weekly usage quota has been exhausted. Visit https://app.devin.ai/settings/usage';

let tempDir: string;
let scriptDir: string;

beforeEach(async () => {
  tempDir = await createTempPaHome();
  await createTempSecrets(tempDir, '');
  scriptDir = join(tmpdir(), `pa-test-devin-bench-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`);
  await mkdir(scriptDir, { recursive: true });
  const p = parseDevinModels(REAL);
  await writeFile(modelCatalogPath(tempDir), JSON.stringify({
    version: 1,
    generatedAt: '2026-11-07T00:00:00.000Z',
    workers: { devin: { live: p.live, source: 'fixture', probed: true, aliases: p.aliases, details: p.details, aliasTargets: p.aliasTargets } },
    deprecated: {},
  }), 'utf8');
  clearRateLimitCache();
});
afterEach(async () => {
  await flushLog();
  await cleanup(tempDir);
  try { await rm(scriptDir, { recursive: true, force: true }); } catch {}
});

async function devinWorker(model: string | null): Promise<WorkerConfig> {
  const script = join(scriptDir, 'devin.js');
  await writeFile(script, `process.stderr.write(${JSON.stringify(REFUSAL)}); process.exit(1);`, 'utf8');
  return {
    name: 'devin',
    command: 'node',
    args: model === null ? [script] : [script, '--model', model],
    check: 'echo ok',
    priority: 1,
    rate_limit_patterns: ['weekly usage quota'],
    input_mode: 'arg',
    check_timeout: 5,
    tunables: { model: { args: ['--model', '{value}'], values: ['fable', 'swe-2-high'] } },
  } as unknown as WorkerConfig;
}

async function backup(): Promise<WorkerConfig> {
  const script = join(scriptDir, 'backup.js');
  await writeFile(script, 'process.stdout.write("backup answered");', 'utf8');
  return {
    name: 'w2', command: 'node', args: [script], check: 'echo ok', priority: 2,
    rate_limit_patterns: [], input_mode: 'arg', check_timeout: 5,
  } as unknown as WorkerConfig;
}

describe('devin credit refusal — bench scope', () => {
  it('DB1: paid alias refused => failover answers, paid pool + model bench; the worker stays usable', async () => {
    await createTempConfig(tempDir, [await devinWorker('fable'), await backup()]);
    const { result, worker } = await runWithFailover('hello', { timeout: 30, resource: 'devin-bench-1' });
    assert.equal(worker, 'w2');
    assert.ok(result.output.includes('backup answered'));
    assert.equal(await isWorkerCoolingDown('devin'), false, 'a paid-only exhaustion must not lock out Free rows');
    const modelBench = await getModelCooldown('devin', 'fable');
    assert.ok(modelBench, 'the refused (alias) model carries its own bench key');
    const poolBench = await getModelCooldown('devin', '__paid__');
    assert.ok(poolBench, 'the shared paid-model pool carries the bench');
    assert.equal(await getWorkerCooldown('devin'), null, 'no cli-wide bench for a paid-only refusal');
    assert.equal(modelBench!.cooldown_until, poolBench!.cooldown_until, 'one bench event, both paid granularities');
    const minutes = (new Date(poolBench!.cooldown_until).getTime() - Date.now()) / 60_000;
    assert.ok(minutes > 235 && minutes <= 241, `4 h bench expected, got ~${minutes.toFixed(0)} min`);
  });

  it('DB2: the same refusal from a FREE model still benches the worker', async () => {
    await createTempConfig(tempDir, [await devinWorker('swe-2-high'), await backup()]);
    const { worker } = await runWithFailover('hello', { timeout: 30, resource: 'devin-bench-2' });
    assert.equal(worker, 'w2');
    assert.equal(await isWorkerCoolingDown('devin'), true);
    assert.ok(await getModelCooldown('devin', 'swe-2-high'), 'the refused free model carries its own bench key');
  });

  it('DB3: no identifiable model (CLI default) keeps the old bench behaviour', async () => {
    await createTempConfig(tempDir, [await devinWorker(null), await backup()]);
    await runWithFailover('hello', { timeout: 30, resource: 'devin-bench-3' });
    assert.equal(await isWorkerCoolingDown('devin'), true);
  });

  async function benchPageAttempts(): Promise<number> {
    await flushLog();
    let raw = '';
    try { raw = await readFile(join(tempDir, 'app.log.jsonl'), 'utf8'); } catch { return 0; }
    return raw.split('\n').filter((l) => l.includes('"attempting"') && l.includes('worker-account-exhausted:devin')).length;
  }

  it('DB4: paid refusal => the bench page fires and the switch notice is a real (non-silent) failover', async () => {
    await createTempConfig(tempDir, [await devinWorker('fable'), await backup()]);
    const payloads: Array<{ from: string; silent?: boolean }> = [];
    await runWithFailover('hello', { timeout: 30, resource: 'devin-bench-4', onWorkerSwitch: async (p) => { payloads.push(p); } });
    assert.equal(await benchPageAttempts(), 1, 'the operator demanded action on this refusal — the bench page must fire');
    assert.equal(payloads.length, 1);
    assert.ok(!payloads[0].silent, 'a recorded bench is a real failover notice, never silent');
  });

  it('DB5: a REAL bench (free model) pages exactly once and its switch notice is not silent', async () => {
    await createTempConfig(tempDir, [await devinWorker('swe-2-high'), await backup()]);
    const payloads: Array<{ silent?: boolean }> = [];
    await runWithFailover('hello', { timeout: 30, resource: 'devin-bench-5', onWorkerSwitch: async (p) => { payloads.push(p); } });
    assert.equal(await isWorkerCoolingDown('devin'), true);
    assert.equal(await benchPageAttempts(), 1);
    assert.ok(payloads.every((p) => !p.silent));
  });
});
