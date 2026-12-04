import './test-env-guard.js';
import { describe, it, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { writeFile, mkdir, rm } from 'fs/promises';
import { join } from 'path';
import { tmpdir } from 'os';
import { createTempPaHome, createTempConfig, cleanup } from './helpers.js';
import { checkWorker, checkWorkerDetailed } from '../src/workers.js';
import type { WorkerConfig } from '../src/types.js';

let tempDir: string;
let scriptDir: string;

beforeEach(async () => {
  tempDir = await createTempPaHome();
  scriptDir = join(tmpdir(), `pa-test-scripts-${Date.now()}`);
  await mkdir(scriptDir, { recursive: true });
});

afterEach(async () => {
  await cleanup(tempDir);
  try { await rm(scriptDir, { recursive: true, force: true }); } catch {}
});

function makeWorker(overrides: Partial<WorkerConfig> = {}): WorkerConfig {
  return {
    name: 'test',
    command: 'echo',
    args: ['{prompt}'],
    check: 'echo ok',
    rate_limit_patterns: [],
    priority: 1,
    input_mode: 'arg',
    check_timeout: 5,
    ...overrides,
  };
}

async function writeScript(name: string, code: string): Promise<string> {
  const path = join(scriptDir, name);
  await writeFile(path, code, 'utf8');
  return path;
}

describe('checkWorkerDetailed', () => {
  it('ok command (echo ok) -> ok: true, reason: ok, exitCode: 0, attempts: 1', async () => {
    const result = await checkWorkerDetailed(makeWorker({ check: 'echo ok' }));
    assert.equal(result.ok, true);
    assert.equal(result.reason, 'ok');
    assert.equal(result.exitCode, 0);
    assert.equal(result.attempts, 1);
  });

  it('nonzero exit WITH stderr -> ok: false, reason: nonzero-exit, stderrSnippet non-empty', async () => {
    const script = await writeScript('fail-with-stderr.js', 'console.error("error output"); process.exit(2);');
    const result = await checkWorkerDetailed(makeWorker({ check: `node "${script}"` }));
    assert.equal(result.ok, false);
    assert.equal(result.reason, 'nonzero-exit');
    assert.equal(result.exitCode, 2);
    assert.ok(result.stderrSnippet.length > 0, 'stderrSnippet should be non-empty');
    assert.equal(result.attempts, 1);
  });

  it('nonzero exit with EMPTY stderr -> ok: false, reason: nonzero-exit, exitCode: 1, stderrSnippet: empty', async () => {
    const script = await writeScript('fail-no-stderr.js', 'process.exit(1);');
    const result = await checkWorkerDetailed(makeWorker({ check: `node "${script}"` }));
    assert.equal(result.ok, false);
    assert.equal(result.reason, 'nonzero-exit');
    assert.equal(result.exitCode, 1);
    assert.equal(result.stderrSnippet, '');
    assert.equal(result.attempts, 1);
  });

  it('timeout: script sleeps longer than check_timeout: 1 -> ok: false, reason: timeout, exitCode: null, attempts: 2, marker file has exactly 2 lines', async () => {
    const markerFile = join(scriptDir, 'timeout-marker.txt');
    const script = await writeScript('timeout.js', `
      const fs = require('fs');
      fs.appendFileSync('${markerFile.replace(/\\/g, '\\\\')}', 'run\\n');
      setTimeout(() => {}, 60000);
    `);
    const result = await checkWorkerDetailed(makeWorker({
      check: `node "${script}"`,
      check_timeout: 1,
    }));
    assert.equal(result.ok, false);
    assert.equal(result.reason, 'timeout');
    assert.equal(result.exitCode, null);
    assert.equal(result.attempts, 2);
    // Each invocation appends one marker line just after node boots (~100ms),
    // but the probe resolves at the 1s timeout regardless — under load an
    // append can land shortly AFTER the probe returned. Poll briefly for the
    // second line before asserting (a missing retry still fails: 1 line
    // forever; an extra retry fails: 3+ lines).
    const { readFile } = await import('fs/promises');
    const readLines = async (): Promise<string[]> => {
      try {
        const content = await readFile(markerFile, 'utf8');
        return content.trim().split('\n').filter(Boolean);
      } catch { return []; }
    };
    let lines = await readLines();
    const deadline = Date.now() + 5000;
    while (lines.length < 2 && Date.now() < deadline) {
      await new Promise((r) => setTimeout(r, 100));
      lines = await readLines();
    }
    assert.equal(lines.length, 2, `marker file should have exactly 2 lines, got ${lines.length}`);
    const elapsed = result.elapsedMs;
    assert.ok(elapsed < 10000, `wall-clock must stay under 10s for 1s timeout, got ${elapsed}ms`);
  });

  it('retry recovers: script hangs on first invocation, exits 0 on second -> ok: true, reason: ok, attempts: 2', async () => {
    const markerFile = join(scriptDir, 'retry-marker.txt');
    const script = await writeScript('retry-recover.js', `
      const fs = require('fs');
      const marker = '${markerFile.replace(/\\/g, '\\\\')}';
      const runs = () => fs.existsSync(marker) ? fs.readFileSync(marker, 'utf8').split('\\n').filter(Boolean).length : 0;
      const before = runs();
      fs.appendFileSync(marker, 'run\\n');
      if (before === 0) {
        setTimeout(() => {}, 60000);
      } else {
        process.exit(0);
      }
    `);
    const result = await checkWorkerDetailed(makeWorker({
      check: `node "${script}"`,
      check_timeout: 1,
    }));
    assert.equal(result.ok, true);
    assert.equal(result.reason, 'ok');
    assert.equal(result.exitCode, 0);
    assert.equal(result.attempts, 2);
  });

  it('checkWorker boolean compatibility: true for ok, false for timeout case', async () => {
    const okResult = await checkWorker(makeWorker({ check: 'echo ok' }));
    assert.equal(okResult, true);

    const script = await writeScript('timeout-bool.js', 'setTimeout(() => {}, 60000);');
    const timeoutResult = await checkWorker(makeWorker({
      check: `node "${script}"`,
      check_timeout: 1,
    }));
    assert.equal(timeoutResult, false);
  });

  it('check_timeout default: worker without check_timeout still probes (fast command)', async () => {
    const worker = makeWorker({ check: 'echo ok' });
    delete worker.check_timeout;
    const result = await checkWorkerDetailed(worker);
    assert.equal(result.ok, true);
    assert.equal(result.reason, 'ok');
  });

  // Profiles phase-2 follow-up: the availability probe's child env must inject
  // the home config's profile.cli_env — merge order
  //   process.env  <  profile.cli_env  <  checkWorkerDetailed's env arg
  // — so the probe resolves THIS home's CLI config dirs and never another
  // context's ambient globals (can-fail vs the pre-fix {...process.env, ...env}
  // spread, which leaves the ambient '/ambient' in place).
  it('profile.cli_env reaches the check probe env above ambient; the env arg wins', async () => {
    const dir = join(tempDir, 'cc');
    await mkdir(dir, { recursive: true });
    await createTempConfig(tempDir, [], { profile: { name: 'work', cli_env: { CLAUDE_CONFIG_DIR: dir } } });
    const marker = join(scriptDir, 'check-env-marker.txt');
    const script = await writeScript('print-check-env.js',
      `require('fs').writeFileSync(${JSON.stringify(marker)}, process.env.CLAUDE_CONFIG_DIR === undefined ? 'UNDEFINED' : process.env.CLAUDE_CONFIG_DIR);`);

    const savedAmbient = process.env.CLAUDE_CONFIG_DIR;
    process.env.CLAUDE_CONFIG_DIR = '/ambient';
    try {
      const probe = makeWorker({ check: `node "${script}"` });

      const result = await checkWorkerDetailed(probe);
      assert.equal(result.ok, true, JSON.stringify(result));
      const { readFile } = await import('fs/promises');
      assert.equal((await readFile(marker, 'utf8')).trim(), dir,
        'profile.cli_env must override the ambient CLAUDE_CONFIG_DIR in the probe child');

      // caller-supplied env (secrets) still beats the profile value.
      const result2 = await checkWorkerDetailed(probe, { CLAUDE_CONFIG_DIR: '/from-secrets' });
      assert.equal(result2.ok, true, JSON.stringify(result2));
      assert.equal((await readFile(marker, 'utf8')).trim(), '/from-secrets');
    } finally {
      if (savedAmbient === undefined) delete process.env.CLAUDE_CONFIG_DIR;
      else process.env.CLAUDE_CONFIG_DIR = savedAmbient;
    }
  });
});