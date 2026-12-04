import { describe, it, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { resolvePythonCommand, pickProgramsPython, quoteForShell, _resetPythonCacheForTest } from '../src/lib/python.js';
import type { PythonProbe } from '../src/lib/python.js';

beforeEach(() => {
  _resetPythonCacheForTest();
});

function trackedProbe(result: boolean): { probe: PythonProbe; calls: string[] } {
  const calls: string[] = [];
  const probe: PythonProbe = (cmd) => {
    calls.push(cmd);
    return result;
  };
  return { probe, calls };
}

describe('resolvePythonCommand', () => {
  it('$PYTHON env wins verbatim and is trimmed, probe never called', () => {
    const { probe, calls } = trackedProbe(true);
    const result = resolvePythonCommand({ PYTHON: '  /usr/bin/python3.11  ' } as NodeJS.ProcessEnv, probe, 'linux');
    assert.equal(result, '/usr/bin/python3.11');
    assert.equal(calls.length, 0, 'probe should never be called when $PYTHON is set');
  });

  it('$PYTHON env wins verbatim on win32 too', () => {
    const { probe, calls } = trackedProbe(true);
    const result = resolvePythonCommand({ PYTHON: 'py' } as NodeJS.ProcessEnv, probe, 'win32');
    assert.equal(result, 'py');
    assert.equal(calls.length, 0);
  });

  it('empty/whitespace-only $PYTHON is ignored, falls through to platform logic', () => {
    const result = resolvePythonCommand({ PYTHON: '   ' } as NodeJS.ProcessEnv, () => true, 'win32', () => []);
    assert.equal(result, 'python');
  });

  it('win32 (no $PYTHON) resolves to "python" without probing', () => {
    const { probe, calls } = trackedProbe(true);
    const result = resolvePythonCommand({} as NodeJS.ProcessEnv, probe, 'win32', () => []);
    assert.equal(result, 'python');
    assert.equal(calls.length, 0, 'win32 branch should never probe');
  });

  it('POSIX (no $PYTHON): probe succeeds for python3 → resolves to "python3"', () => {
    const { probe } = trackedProbe(true);
    const result = resolvePythonCommand({} as NodeJS.ProcessEnv, probe, 'linux');
    assert.equal(result, 'python3');
  });

  it('POSIX (no $PYTHON): probe fails for python3 → falls back to "python"', () => {
    const { probe } = trackedProbe(false);
    const result = resolvePythonCommand({} as NodeJS.ProcessEnv, probe, 'darwin');
    assert.equal(result, 'python');
  });

  it('POSIX probe result is memoized — only probed once across two calls', () => {
    const { probe, calls } = trackedProbe(true);
    const first = resolvePythonCommand({} as NodeJS.ProcessEnv, probe, 'linux');
    const second = resolvePythonCommand({} as NodeJS.ProcessEnv, probe, 'linux');
    assert.equal(first, 'python3');
    assert.equal(second, 'python3');
    assert.equal(calls.length, 1, 'probe should only run once — result is memoized');
  });

  it('_resetPythonCacheForTest() clears the memoized result, forcing a re-probe', () => {
    const first = trackedProbe(true);
    resolvePythonCommand({} as NodeJS.ProcessEnv, first.probe, 'linux');
    assert.equal(first.calls.length, 1);

    _resetPythonCacheForTest();

    const second = trackedProbe(false);
    const result = resolvePythonCommand({} as NodeJS.ProcessEnv, second.probe, 'linux');
    assert.equal(second.calls.length, 1, 'reset should force a fresh probe');
    assert.equal(result, 'python');
  });

  it('$PYTHON override does not populate or consult the POSIX cache', () => {
    const envProbe = trackedProbe(true);
    resolvePythonCommand({ PYTHON: 'custom-python' } as NodeJS.ProcessEnv, envProbe.probe, 'linux');
    assert.equal(envProbe.calls.length, 0);

    // A subsequent PYTHON-less call on the same platform must still probe fresh —
    // proving the env-override path never warmed the memoized cache.
    const posixProbe = trackedProbe(false);
    const result = resolvePythonCommand({} as NodeJS.ProcessEnv, posixProbe.probe, 'linux');
    assert.equal(posixProbe.calls.length, 1);
    assert.equal(result, 'python');
  });

  it('end-to-end with real defaults resolves without throwing (host-platform dependent, no mocks)', () => {
    const result = resolvePythonCommand();
    assert.equal(typeof result, 'string');
    assert.ok(result.length > 0);
  });
});

describe('resolvePythonCommand: win32 Programs scan (drop Store Python)', () => {
  const root = 'C:\\Users\\u\\AppData\\Local\\Programs\\Python';
  const P39 = `${root}\\Python39\\python.exe`;
  const P311 = `${root}\\Python311\\python.exe`;
  const P313 = `${root}\\Python313\\python.exe`;
  const env = { LOCALAPPDATA: 'C:\\Users\\u\\AppData\\Local' } as NodeJS.ProcessEnv;

  it('$PYTHON wins over a Programs candidate on win32', () => {
    // Guards that the scan never overrides the env pin (old code also passes; contract pin).
    const result = resolvePythonCommand({ ...env, PYTHON: 'C:\\x\\python.exe' }, () => true, 'win32', () => [P313]);
    assert.equal(result, 'C:\\x\\python.exe');
  });

  it('picks the newest Programs install (Python313 over Python311)', () => {
    // Old code returns 'python' unconditionally -> fails this assertion.
    assert.equal(resolvePythonCommand(env, () => true, 'win32', () => [P311, P313]), P313);
  });

  it('sorts numerically, not lexically (Python313 over Python39)', () => {
    // Old code has no pickProgramsPython -> TypeError; a lexical sort would pick Python39.
    assert.equal(pickProgramsPython([P39, P313]), P313);
  });

  it('falls back to "python" when no Programs install exists', () => {
    assert.equal(resolvePythonCommand(env, () => true, 'win32', () => []), 'python');
  });

  it('never returns a WindowsApps / PythonSoftwareFoundation candidate, even if it is the only one', () => {
    const store1 = 'C:\\Users\\u\\AppData\\Local\\Microsoft\\WindowsApps\\Python313\\python.exe';
    const store2 = 'C:\\Program Files\\WindowsApps\\PythonSoftwareFoundation.Python.3.13_x\\python.exe';
    // Old code has no pickProgramsPython -> TypeError on the first line.
    assert.equal(pickProgramsPython([store1, store2]), undefined);
    assert.equal(resolvePythonCommand(env, () => true, 'win32', () => [store1, store2]), 'python');
    assert.equal(pickProgramsPython([store1, P311]), P311);
  });

  it('memoizes the win32 resolution — the second call does not re-list', () => {
    let listed = 0;
    const list = (): string[] => {
      listed++;
      return [P313];
    };
    const first = resolvePythonCommand(env, () => true, 'win32', list);
    const second = resolvePythonCommand(env, () => true, 'win32', list);
    // Old code returns 'python' -> fails the equalities; it also never lists (listed === 0).
    assert.equal(first, P313);
    assert.equal(second, P313);
    assert.equal(listed, 1);
  });

  it('_resetPythonCacheForTest clears the win32 memo', () => {
    resolvePythonCommand(env, () => true, 'win32', () => [P311]);
    _resetPythonCacheForTest();
    // Old code returns 'python' -> fails.
    assert.equal(resolvePythonCommand(env, () => true, 'win32', () => [P313]), P313);
  });
});

describe('resolvePythonCommand: memo does not pin an env-starved result', () => {
  const P313 = 'C:\\Users\\u\\AppData\\Local\\Programs\\Python\\Python313\\python.exe';

  it('an empty scan (env lacking LOCALAPPDATA) is not memoized; a later caller with a real env finds the install', () => {
    // Pre-fix code cached 'python' from the first call and returned it to the second.
    assert.equal(resolvePythonCommand({} as NodeJS.ProcessEnv, () => true, 'win32', () => []), 'python');
    assert.equal(resolvePythonCommand({ LOCALAPPDATA: 'C:\\x' } as NodeJS.ProcessEnv, () => true, 'win32', () => [P313]), P313);
  });
});

describe('quoteForShell', () => {
  it('leaves a whitespace-free command byte-identical', () => {
    assert.equal(quoteForShell('python', 'win32'), 'python');
    assert.equal(quoteForShell('C:\\Py\\python.exe', 'win32'), 'C:\\Py\\python.exe');
  });

  it('double-quotes a spaced win32 path and single-quotes a spaced POSIX path', () => {
    assert.equal(quoteForShell('C:\\Users\\A B\\python.exe', 'win32'), '"C:\\Users\\A B\\python.exe"');
    assert.equal(quoteForShell('/home/a b/python3', 'linux'), "'/home/a b/python3'");
    assert.equal(quoteForShell("/home/a b/it's/python3", 'linux'), "'/home/a b/it'\\''s/python3'");
  });

  it('passes an already-quoted value through unchanged, even with spaces (no double quoting)', () => {
    // Pre-N2 code re-quoted: "\"C:\\A B\\p.exe\"" -> nested quotes.
    assert.equal(quoteForShell('"C:\\A B\\p.exe"', 'win32'), '"C:\\A B\\p.exe"');
    assert.equal(quoteForShell("'/a b/p'", 'linux'), "'/a b/p'");
  });

  it('quotes shell metacharacters even without whitespace (win32 A&B)', () => {
    // Pre-N2 code only tested whitespace, so A&B passed through and cmd.exe split at the &.
    assert.equal(quoteForShell('C:\\A&B\\python.exe', 'win32'), '"C:\\A&B\\python.exe"');
    assert.equal(quoteForShell('C:\\Users\\a(1)\\p.exe', 'win32'), '"C:\\Users\\a(1)\\p.exe"');
  });

  it('quotes "a b" on both platforms', () => {
    assert.equal(quoteForShell('a b', 'win32'), '"a b"');
    assert.equal(quoteForShell('a b', 'linux'), "'a b'");
  });
});
