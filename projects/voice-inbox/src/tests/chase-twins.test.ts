/**
 * WP-G8 part A (glance-steer-fixes, 2026-11-10): the status-chase recogniser
 * must be ONE rule in every copy. This file runs the shared fixture
 * (tests/fixtures/status-chase-cases.json) through the voice-inbox TS copy and
 * pa's built Glance copy, and pins the filler regex as one text in both
 * sources. The python twin runs the same fixture in tests/test_status_chase_twins.py.
 */

import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { isStatusChaseText } from '../status-chase.js';

const FILLER_SOURCE = String.raw`\b(?:by the way|right now|now|btw|then|again|currently|please|so|ok|okay|hey|just)\b`;

function walkUp(rel: string): string {
  let dir = dirname(fileURLToPath(import.meta.url));
  for (let i = 0; i < 12; i += 1) {
    if (existsSync(join(dir, rel))) return join(dir, rel);
    const up = dirname(dir);
    if (up === dir) break;
    dir = up;
  }
  throw new Error(`not found walking up: ${rel}`);
}

const cases = JSON.parse(readFileSync(walkUp('tests/fixtures/status-chase-cases.json'), 'utf8')) as Array<{ text: string; chase: boolean }>;

function fillerSource(path: string): string {
  const m = /CHASE_FILLER_RE\s*=\s*\/(.+)\/g\s*;/.exec(readFileSync(path, 'utf8'));
  assert.ok(m, `CHASE_FILLER_RE literal not found in ${path}`);
  return m[1];
}

describe('WP-G8 chase twins', () => {
  it('fixture has the 27 pinned rows', () => {
    assert.equal(cases.length, 27);
  });

  it('CT1: the voice-inbox copy agrees with every fixture row', () => {
    for (const { text, chase } of cases) {
      assert.equal(isStatusChaseText(text), chase, `vi copy: ${JSON.stringify(text)} should be chase=${chase}`);
    }
  });

  it("CT2: pa's built Glance copy agrees with every fixture row", async () => {
    const g = (await import('../../../../pa/dist/src/lib/model-router/glance.js')) as { isStatusChaseText: (t: string) => boolean };
    for (const { text, chase } of cases) {
      assert.equal(g.isStatusChaseText(text), chase, `pa copy: ${JSON.stringify(text)} should be chase=${chase}`);
    }
  });

  it('CT3: the filler regex is one text in both sources', () => {
    const vi = fillerSource(walkUp('projects/voice-inbox/src/status-chase.ts'));
    const pa = fillerSource(walkUp('pa/src/lib/model-router/glance.ts'));
    assert.equal(pa, FILLER_SOURCE, 'pa glance.ts filler regex');
    assert.equal(vi, FILLER_SOURCE, 'vi status-chase.ts filler regex');
  });
});
