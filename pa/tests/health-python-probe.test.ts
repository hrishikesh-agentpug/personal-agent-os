import './test-env-guard.js';
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { checkPythonInterpreter } from '../src/commands/health.js';

describe('pa health: python-interpreter check', () => {
  it('a hung interpreter FAILs with the zero-CPU launch-block signature', async () => {
    // Fails without the feature: checkPythonInterpreter does not exist.
    const probeCalls: Array<[string, number | undefined]> = [];
    const result = await checkPythonInterpreter(
      async (cmd, ms) => {
        probeCalls.push([cmd, ms]);
        return { ok: false, reason: 'hung', detail: 'x' };
      },
      () => {
        throw new Error('version must not be read after a failed probe');
      },
      () => 'C:\\fake\\python.exe'
    );
    assert.equal(result.name, 'python-interpreter');
    assert.equal(result.status, 'FAIL');
    assert.match(result.detail, /interpreter hung >10s \(zero-CPU launch block; see machine-notes § Python\)/);
    assert.match(result.detail, /C:\\fake\\python\.exe/);
    assert.deepEqual(probeCalls, [['C:\\fake\\python.exe', 10_000]]);
  });

  it('nonzero FAILs with the probe detail', async () => {
    const result = await checkPythonInterpreter(
      async () => ({ ok: false, reason: 'nonzero', detail: 'boom-nonzero' }),
      () => '',
      () => 'python'
    );
    assert.equal(result.status, 'FAIL');
    assert.ok(result.detail.includes('nonzero: boom-nonzero'), result.detail);
  });

  it('spawn-failed (no interpreter at all) is a WARN naming the command and the ENOENT detail, not a FAIL', async () => {
    // Fails against the pre-fix check, which returned FAIL for every non-ok probe.
    const result = await checkPythonInterpreter(
      async () => ({ ok: false, reason: 'spawn-failed', detail: 'spawn C:\\nonexistent\\python.exe ENOENT' }),
      () => {
        throw new Error('version must not be read after a failed probe');
      },
      () => 'C:\\nonexistent\\python.exe'
    );
    assert.equal(result.status, 'WARN');
    assert.match(result.detail, /C:\\nonexistent\\python\.exe/);
    assert.match(result.detail, /ENOENT/);
  });

  it('a live interpreter is OK and reports command plus version', async () => {
    const result = await checkPythonInterpreter(
      async () => ({ ok: true }),
      (cmd) => (cmd === 'py-x' ? '3.13.5' : 'wrong'),
      () => 'py-x'
    );
    assert.equal(result.status, 'OK');
    assert.equal(result.detail, 'py-x 3.13.5');
  });

  it('real probe + real interpreter on this host reports OK with a version (seam crossing)', async () => {
    // Uses the real probeInterpreter and the real resolver output.
    const result = await checkPythonInterpreter();
    assert.equal(result.status, 'OK', result.detail);
    assert.match(result.detail, /\d+\.\d+\.\d+$/);
  });
});
