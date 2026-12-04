/**
 * python-converge brief (2026-11-30) — the guard that keeps the convergence
 * honest: EVERY `*.ts` file directly under `src/` (not `tests/`, not `.d.ts`)
 * must resolve its python interpreter through `resolvePythonCommand()`
 * (src/python-command.ts). No site may spawn bare 'python', default through a
 * `|| 'python'` chain, or `return 'python';`.
 *
 * The failure message lists EVERY offending file:line so a new bare-python
 * site is named, not hunted.
 *
 * Tests run from dist, so the SOURCE dir is resolved by walking up from this
 * file until `<dir>/src/python-command.ts` exists — and failing loudly when
 * it never does (a moved tree must red here, not silently sweep nothing).
 */

import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { readdirSync, readFileSync, existsSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

/** Offending-line detectors (python-converge brief, verbatim). */
const OFFENDER_PATTERNS: readonly RegExp[] = [
  /(spawn\w*|cardSpawn)\(\s*['"]python['"]/,
  /\|\|\s*['"]python['"]/,
  /return\s+['"]python['"];/,
];

function findSourceDir(): string {
  const start = dirname(fileURLToPath(import.meta.url));
  let dir = start;
  while (true) {
    if (existsSync(join(dir, 'src', 'python-command.ts'))) return dir;
    const parent = dirname(dir);
    if (parent === dir) {
      // Walked past the filesystem root without finding the source tree —
      // fail loudly (a moved tree must red here, never silently sweep nothing).
      throw new Error(
        `python-spawn-sweep: could not locate the voice-inbox SOURCE dir — ` +
          `no ancestor of ${start} contains src/python-command.ts`,
      );
    }
    dir = parent;
  }
}

describe('python spawn sweep', () => {
  it('no bare-python spawn/defaults anywhere under src/ outside python-command.ts', () => {
    // findSourceDir() resolves the dir that CONTAINS src/ (the repo root of
    // the project); the sweep reads that src/ directory itself.
    const sweepDir = join(findSourceDir(), 'src');
    const offenders: string[] = [];
    for (const name of readdirSync(sweepDir)) {
      if (!name.endsWith('.ts') || name.endsWith('.d.ts')) continue;
      if (name === 'python-command.ts') continue; // the win32 contract itself
      const path = join(sweepDir, name);
      const lines = readFileSync(path, 'utf8').split('\n');
      for (let i = 0; i < lines.length; i++) {
        for (const pattern of OFFENDER_PATTERNS) {
          if (pattern.test(lines[i])) {
            offenders.push(`${path}:${i + 1}: ${lines[i].trim()}`);
            break; // one report line per source line, first matching pattern
          }
        }
        if (offenders.length >= 200) {
          offenders.push('… (truncated at 200)');
          break;
        }
      }
      if (offenders.length >= 200) break;
    }
    assert.equal(
      offenders.length,
      0,
      `bare-python sites found (every one must call resolvePythonCommand()):\n${offenders.join('\n')}`,
    );
  });
});
