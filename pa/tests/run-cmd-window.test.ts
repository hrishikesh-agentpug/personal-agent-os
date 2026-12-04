import './test-env-guard.js';
import { describe, it, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { createTempPaHome, createTempConfig, createTempSkill, createTempSecrets, cleanup } from './helpers.js';
import { runCommand } from '../src/commands/run.js';
import { _setWindowTestDeps } from '../src/lib/worker-edit-audit.js';
import type { GitRunner } from '../src/lib/tree-drift.js';

// Phase-1 awareness publication (§4.7): the `cmd:` shell-skill path opens
// and closes its own dispatch window (worker-exec.ts's window wiring never
// runs for a `cmd:` skill — it bypasses executeWorker entirely). Harness
// borrowed from shell-skill.test.ts's real-spawn runCommand pattern; the
// window's git status is injected via worker-edit-audit's own
// _setWindowTestDeps, exactly as run.ts's real (unstubbed) openWindow/
// closeWindow calls resolve it.

let tempDir: string;

beforeEach(async () => {
  tempDir = await createTempPaHome();
  await createTempSecrets(tempDir, '');
  await createTempConfig(tempDir, [
    { name: 'w1', command: 'node', args: ['-e', 'process.exit(1)'], check: 'echo ok', priority: 1, rate_limit_patterns: [] },
  ]);
});

afterEach(async () => {
  delete process.env.PA_WORKER_EDIT_AUDIT;
  _setWindowTestDeps(null);
  await cleanup(tempDir);
});

function sequencedGitRunner(statusOutputs: string[], headSha = 'deadbeefdead'): GitRunner {
  let call = 0;
  return async (_repoRoot: string, args: string[]) => {
    if (args[0] === 'status') {
      const out = statusOutputs[Math.min(call, statusOutputs.length - 1)];
      call++;
      return { stdout: Buffer.from(out, 'utf8'), stderr: Buffer.alloc(0), code: 0 };
    }
    if (args[0] === 'rev-parse') {
      return { stdout: Buffer.from(`${headSha}\n`, 'utf8'), stderr: Buffer.alloc(0), code: 0 };
    }
    return { stdout: Buffer.alloc(0), stderr: Buffer.alloc(0), code: 0 };
  };
}

describe('cmd: skill run dispatch window (§4.7)', () => {
  it('a cmd: skill run writes one attribution record with owner_provider shell and owner_session dispatch:skill-<name>', async () => {
    process.env.PA_WORKER_EDIT_AUDIT = '1';
    _setWindowTestDeps({ gitRunner: sequencedGitRunner(['', ' M fake/cmd-window.ts\n']) });

    await createTempSkill(tempDir, 'cmd-window-fixture', [
      '---',
      'cmd: node -e "process.stdout.write(\'ok\')"',
      'timeout: 30',
      '---',
      'prompt',
    ].join('\n'));

    const result = await runCommand('cmd-window-fixture');
    assert.equal(result.success, true);

    const { readOrphanLedger } = await import('../src/lib/orphan-ledger.js');
    const attribs = await readOrphanLedger({ kinds: ['attribution'] });
    assert.equal(attribs.length, 1);
    assert.deepEqual(attribs[0].paths, ['fake/cmd-window.ts']);
    assert.equal(attribs[0].owner_provider, 'shell');
    assert.equal(attribs[0].owner_session, 'dispatch:skill-cmd-window-fixture');
  });

  it('with PA_WORKER_EDIT_AUDIT=0 a cmd: skill run writes no observation or ledger record', async () => {
    process.env.PA_WORKER_EDIT_AUDIT = '0';
    _setWindowTestDeps({ gitRunner: sequencedGitRunner(['', ' M fake/cmd-window-off.ts\n']) });

    await createTempSkill(tempDir, 'cmd-window-off-fixture', [
      '---',
      'cmd: node -e "process.stdout.write(\'ok\')"',
      'timeout: 30',
      '---',
      'prompt',
    ].join('\n'));

    const result = await runCommand('cmd-window-off-fixture');
    assert.equal(result.success, true);

    const { readOrphanLedger } = await import('../src/lib/orphan-ledger.js');
    const records = await readOrphanLedger();
    assert.equal(records.length, 0);
  });
});
