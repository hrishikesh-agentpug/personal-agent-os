import './test-env-guard.js';
import { describe, it, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { createTempPaHome, createTempConfig, cleanup } from './helpers.js';
import { checkWorkers } from '../src/commands/health.js';
import type { WorkerCheckDetail } from '../src/workers.js';
import type { WorkerConfig } from '../src/types.js';

let tempDir: string;

beforeEach(async () => {
  tempDir = await createTempPaHome();
});

afterEach(async () => {
  await cleanup(tempDir);
});

function makeWorker(name: string): Record<string, unknown> {
  return { name, command: `cmd-${name}`, args: ['{prompt}'], check: 'echo ok' };
}

function makeDetail(overrides: Partial<WorkerCheckDetail> = {}): WorkerCheckDetail {
  return {
    ok: true,
    reason: 'ok',
    exitCode: 0,
    signal: null,
    elapsedMs: 10,
    stderrSnippet: '',
    attempts: 1,
    ...overrides,
  };
}

// Each exact-string case carries TWO healthy workers: one would still trip the
// "fleet capacity degraded (1/N active...)" suffix (health.ts appends it when
// activeCount < 2), and zero healthy workers would trip the all-unavailable
// WARN early-return (health.ts:235) — the reason-detail path needs
// activeCount >= 2. Healthy workers contribute no detail line.
const HEALTHY = ['zclaude', 'opencode'];

describe('checkWorkers — reason-based details', () => {
  it('one spawn-error worker devin -> exact detail string', async () => {
    await createTempConfig(tempDir, [makeWorker('devin'), ...HEALTHY.map(makeWorker)]);
    const stubFn = async (w: WorkerConfig) => w.name === 'devin'
      ? makeDetail({ ok: false, reason: 'spawn-error', exitCode: null, signal: null, stderrSnippet: 'command not found' })
      : makeDetail();
    const result = await checkWorkers({ checkFn: stubFn });
    assert.equal(result.status, 'WARN');
    assert.equal(result.detail, 'unavailable: devin (command not found — install/fix command path in config.yaml)');
  });

  it('two timeout workers devin, kilo -> exact detail string', async () => {
    await createTempConfig(tempDir, [makeWorker('devin'), makeWorker('kilo'), ...HEALTHY.map(makeWorker)]);
    const stubFn = async (w: WorkerConfig) => (w.name === 'devin' || w.name === 'kilo')
      ? makeDetail({ ok: false, reason: 'timeout', exitCode: null, signal: 'SIGTERM', stderrSnippet: '', attempts: 2 })
      : makeDetail();
    const result = await checkWorkers({ checkFn: stubFn });
    assert.equal(result.status, 'WARN');
    const expected = 'unavailable: devin, kilo (availability probe timed out under load — CLI is installed and on PATH; the check ran longer than check_timeout)';
    assert.equal(result.detail, expected);
  });

  it('one nonzero-exit worker codex exit 1 -> exact detail string', async () => {
    await createTempConfig(tempDir, [makeWorker('codex'), ...HEALTHY.map(makeWorker)]);
    const stubFn = async (w: WorkerConfig) => w.name === 'codex'
      ? makeDetail({ ok: false, reason: 'nonzero-exit', exitCode: 1, signal: null, stderrSnippet: 'some error' })
      : makeDetail();
    const result = await checkWorkers({ checkFn: stubFn });
    assert.equal(result.status, 'WARN');
    assert.equal(result.detail, 'unavailable: codex (check exited nonzero: 1)');
  });

  it('mixed groups join with "; " in order: spawn-error, nonzero-exit, timeout', async () => {
    await createTempConfig(tempDir, [makeWorker('a'), makeWorker('b'), makeWorker('c'), ...HEALTHY.map(makeWorker)]);
    const byName: Record<string, WorkerCheckDetail> = {
      a: makeDetail({ ok: false, reason: 'spawn-error', exitCode: null }),
      b: makeDetail({ ok: false, reason: 'nonzero-exit', exitCode: 2 }),
      c: makeDetail({ ok: false, reason: 'timeout', exitCode: null, attempts: 2 }),
    };
    const stubFn = async (w: WorkerConfig) => byName[w.name] ?? makeDetail();
    const result = await checkWorkers({ checkFn: stubFn });
    assert.equal(result.status, 'WARN');
    const expected =
      'unavailable: a (command not found — install/fix command path in config.yaml); ' +
      'unavailable: b (check exited nonzero: 2); ' +
      'unavailable: c (availability probe timed out under load — CLI is installed and on PATH; the check ran longer than check_timeout)';
    assert.equal(result.detail, expected);
  });

  it('all-ok -> status OK, detail "all N available" (unchanged behavior)', async () => {
    await createTempConfig(tempDir, [makeWorker('a'), makeWorker('b'), makeWorker('c')]);
    const stubFn = async (_w: WorkerConfig) => makeDetail({ ok: true, reason: 'ok' });
    const result = await checkWorkers({ checkFn: stubFn });
    assert.equal(result.status, 'OK');
    assert.equal(result.detail, 'all 3 available');
  });

  it('all-unavailable -> status WARN (unchanged branch)', async () => {
    await createTempConfig(tempDir, [makeWorker('devin')]);
    const stubFn = async (_w: WorkerConfig) => makeDetail({ ok: false, reason: 'spawn-error' });
    const result = await checkWorkers({ checkFn: stubFn });
    assert.equal(result.status, 'WARN');
    assert.ok(result.detail.startsWith('all unavailable:'));
  });
});
