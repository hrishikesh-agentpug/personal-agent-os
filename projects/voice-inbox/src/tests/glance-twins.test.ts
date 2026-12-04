/**
 * WP-X1 (glance-steer-fixes, 2026-11-10): the two hand-kept twins of the
 * Glance change stay one value. T1: the bracketed-id sanitizer line in the app
 * and in pa's glance.ts is byte-identical. T2: the flat-prose cap is one number
 * in pa's glance.ts and in task_complete.py.
 */

import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

// Walk up from this file (src/tests or dist/tests) to the voice-inbox package root.
function packageRoot(): string {
  let dir = dirname(fileURLToPath(import.meta.url));
  for (let i = 0; i < 6; i += 1) {
    if (existsSync(join(dir, 'package.json'))) return dir;
    dir = dirname(dir);
  }
  throw new Error('voice-inbox package root not found');
}
const root = packageRoot();
const appJs = readFileSync(join(root, 'public', 'app.js'), 'utf8');
const glanceTs = readFileSync(join(root, '..', '..', 'pa', 'src', 'lib', 'model-router', 'glance.ts'), 'utf8');
const taskCompletePy = readFileSync(join(root, 'scripts', 'task_complete.py'), 'utf8');

const BRACKET_LINE = String.raw`.replace(/\s*[\[(]\s*(?:vi-|tt-|cr-)[0-9a-f]{6,}\s*[\])]/g, '')`;

function trimmedLines(text: string): string[] {
  return text.split(/\r?\n/).map((l) => l.trim());
}

describe('WP-X1 Glance twins', () => {
  it('T1: the bracketed-id sanitizer line appears exactly once in app.js and in glance.ts', () => {
    for (const [name, text] of [['public/app.js', appJs], ['pa glance.ts', glanceTs]] as const) {
      const hits = trimmedLines(text).filter((l) => l === BRACKET_LINE).length;
      assert.equal(hits, 1, `${name}: expected the bracketed-id replace line exactly once, found ${hits}`);
    }
  });

  it('T2: the flat-prose cap is the same integer in glance.ts and task_complete.py', () => {
    const ts = /GLANCE_FLAT_PROSE_MAX\s*=\s*(\d+)/.exec(glanceTs);
    const py = /FLAT_PROSE_MAX_CHARS\s*=\s*(\d+)/.exec(taskCompletePy);
    assert.ok(ts, 'glance.ts must define GLANCE_FLAT_PROSE_MAX = <n>');
    assert.ok(py, 'task_complete.py must define FLAT_PROSE_MAX_CHARS = <n>');
    assert.equal(ts![1], py![1]);
  });
});
