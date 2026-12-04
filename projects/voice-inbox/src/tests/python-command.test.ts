/**
 * Heartbeat-python brief (2026-11-30) + python-converge brief (2026-11-30) —
 * the ONE interpreter resolver for the vi spawn sites that shell out to
 * python worker scripts.
 *
 * The "still working" heartbeat (`pwa-thread-adapter.spawnLedgerScript`) spawned
 * bare `python`; this Mac has no `python` on PATH (only `python3`), so EVERY
 * heartbeat post failed silently — `run heartbeat progress for <task> failed
 * (exit null)`, 2211 occurrences in `~/.pa-work/logs/voice-inbox-server.log` —
 * and a long voice task showed no progress for hours.
 *
 * `resolvePythonCommand` contract (the briefs' resolver clause):
 *   1. `PA_PYTHON` set and non-empty after trim wins (returned trimmed);
 *   2. else `PYTHON` set and non-empty after trim wins (returned trimmed);
 *   3. else on 'win32' return 'python' — unchanged Windows behaviour at every
 *      site (cases W1/W2);
 *   4. else the first absolute candidate that exists: /opt/homebrew/bin/python3,
 *      /usr/local/bin/python3, /usr/bin/python3;
 *   5. else 'python3' — the spawn then fails VISIBLY, never a bare 'python'
 *      fallback (case PC4). On non-win32 bare 'python' is NEVER returned.
 *
 * Hermetic by construction: env, the existence probe and the platform are
 * injectable — every call passes 'darwin' explicitly so the suite is
 * host-independent; no filesystem or real process env is touched.
 */

import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { resolvePythonCommand } from '../python-command.js';

/** `exists` stub: true only for the listed absolute paths. */
const existsOnlyFor =
  (...present: readonly string[]) =>
  (path: string) =>
    present.includes(path);

describe('resolvePythonCommand', () => {
  it('PC1 PA_PYTHON set wins, returned as-is', () => {
    assert.equal(
      resolvePythonCommand({ PA_PYTHON: '/somewhere/custom-python3' }, () => false, 'darwin'),
      '/somewhere/custom-python3',
    );
  });

  it('PC1b PA_PYTHON whitespace-only falls through to the candidates', () => {
    assert.equal(
      resolvePythonCommand({ PA_PYTHON: '   ' }, existsOnlyFor('/usr/bin/python3'), 'darwin'),
      '/usr/bin/python3',
    );
  });

  it('PC1c PA_PYTHON padding is trimmed on return', () => {
    assert.equal(
      resolvePythonCommand({ PA_PYTHON: '  /somewhere/custom-python3  ' }, () => false, 'darwin'),
      '/somewhere/custom-python3',
    );
  });

  it('PY1 PYTHON padding is trimmed on return (doctor/system-status honour PYTHON)', () => {
    assert.equal(resolvePythonCommand({ PYTHON: ' /x/py ' }, () => false, 'darwin'), '/x/py');
  });

  it('PY2 PA_PYTHON beats PYTHON', () => {
    assert.equal(
      resolvePythonCommand({ PA_PYTHON: '/a/pp', PYTHON: '/x/py' }, () => false, 'darwin'),
      '/a/pp',
    );
  });

  it('PC2 first existing absolute candidate wins: /opt/homebrew/bin/python3', () => {
    assert.equal(
      resolvePythonCommand(
        {},
        existsOnlyFor('/opt/homebrew/bin/python3', '/usr/local/bin/python3', '/usr/bin/python3'),
        'darwin',
      ),
      '/opt/homebrew/bin/python3',
    );
  });

  it('PC2b skips absent candidates in order: /usr/local/bin/python3, then /usr/bin/python3', () => {
    assert.equal(
      resolvePythonCommand({}, existsOnlyFor('/usr/local/bin/python3', '/usr/bin/python3'), 'darwin'),
      '/usr/local/bin/python3',
    );
    assert.equal(
      resolvePythonCommand({}, existsOnlyFor('/usr/bin/python3'), 'darwin'),
      '/usr/bin/python3',
    );
  });

  it("PC3 nothing exists falls back to 'python3' (a visible failure, not a silent one)", () => {
    assert.equal(resolvePythonCommand({}, () => false, 'darwin'), 'python3');
    assert.equal(resolvePythonCommand({ PA_PYTHON: '' }, () => false, 'darwin'), 'python3');
  });

  it("W1 win32 with a present probe still returns 'python' (unchanged Windows behaviour)", () => {
    assert.equal(resolvePythonCommand({}, () => true, 'win32'), 'python');
  });

  it("W2 win32 PA_PYTHON wins over 'python'", () => {
    assert.equal(
      resolvePythonCommand({ PA_PYTHON: 'C:\\py\\python.exe' }, () => false, 'win32'),
      'C:\\py\\python.exe',
    );
  });

  it("PC4 the result is NEVER bare 'python' (darwin/linux)", () => {
    for (const env of [{}, { PA_PYTHON: '' }, { PA_PYTHON: '  ' }]) {
      for (const exists of [() => false, existsOnlyFor('/usr/bin/python3')]) {
        assert.notEqual(resolvePythonCommand(env, exists, 'darwin'), 'python');
      }
    }
  });
});
