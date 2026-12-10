// E4 (build-spec section 6, WP-10): the nightly release run and its fix loop. Red until WP-13a..WP-17 land.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, readFileSync } from 'node:fs';
import { createWorld, World, localIso, PRIVATE_TOKEN } from './helpers/flow-world.js';

const T = { timeout: 600_000 };
const BROKEN_SUM = "export const tag = 'seed';\nexport function sum(a, b) {\n  return a - b;\n}\n";
const sha12 = (x: string): string => x.slice(0, 12);
// Every night here starts at a pinned 23:05 local, inside the 23:00-06:00 window, so the
// fix-admission deadline is 06:00 (415 min away) whatever the wall clock reads. Unpinned, a
// suite run at 03:38 local had 142 min left, under one fix attempt's caps: the loop admitted
// nothing and these tests went red by time of day (public CI on merge 7af2711, 2026-12-10).
const NIGHT = (): { env: NodeJS.ProcessEnv } => ({ env: { PA_FLOW_NOW: localIso(0, 23, 5) } });

async function world(fn: (w: World) => Promise<void>): Promise<void> {
  const w = await createWorld();
  try { await fn(w); } finally { await w.destroy(); }
}

test('quiet night', T, () => world(async (w) => {
  const r = await w.runRelease(NIGHT()).done;
  assert.equal(r.last, `RELEASE QUIET release=${sha12(w.S0)}`, r.stdout + r.stderr);
  assert.equal(w.fixerCalls(), 0);
}));

test('green night promotes the exact commit', T, () => world(async (w) => {
  const { q } = w.outsiderMerge({ 'contrib.txt': 'green change\n' }, 21);
  const prCreates = (): string[][] => {
    if (!existsSync(w.ghState)) return [];
    const calls = (JSON.parse(readFileSync(w.ghState, 'utf8')).calls ?? []) as string[][];
    return calls.filter((c) => c[0] === 'pr' && c[1] === 'create');
  };
  assert.equal(prCreates().length, 0, 'no release pull request before the night');
  const r = await w.runRelease(NIGHT()).done;
  assert.ok(r.last.startsWith(`RELEASE PROMOTED release=${sha12(w.S0)}..${sha12(q)} pullback=`), r.stdout + r.stderr);
  assert.equal(w.publicTip('main'), q);
  // The move to main rides a pull request from merge to main (operator decision 2026-12-10).
  const made = prCreates();
  assert.equal(made.length, 1, JSON.stringify(made));
  const arg = (k: string) => made[0][made[0].indexOf(k) + 1];
  assert.equal(arg('--base'), 'main');
  assert.equal(arg('--head'), 'merge');
}));

test('mechanical red is fixed, published and promoted', T, () => world(async (w) => {
  const { q: m } = w.outsiderMerge({ 'lib/sum.mjs': BROKEN_SUM }, 22);
  w.setFixerMode('repair');
  const loop = w.startPeerLoop(2_000);
  try {
    const r = await w.runRelease(NIGHT()).done;
    const f = w.publicTip('main');
    assert.ok(r.last.startsWith(`RELEASE FIXED-PROMOTED release=${sha12(w.S0)}..${sha12(f)} fix=${sha12(f)} pullback=`), r.stdout + r.stderr);
    assert.equal(w.bare(w.pub, ['rev-list', '--parents', '-n', '1', f]), `${f} ${m}`);
    assert.equal(w.pages().length, 0, JSON.stringify(w.pages()));
  } finally { await loop.stop(); }
}));

// The one privacy read gates every move to main, a repaired night included (operator decision 2026-12-10).
// Before 2026-12-10 the fix path promoted F with no read at all: a red gate skipped the privacy step and the
// fix loop never ran one, so a private string merged on a red night reached main.
test('a repaired night still runs the privacy read before main', T, () => world(async (w) => {
  w.outsiderMerge({ 'lib/sum.mjs': BROKEN_SUM, 'lib/leak.txt': `value ${PRIVATE_TOKEN}\n` }, 25);
  w.setFixerMode('repair');
  const loop = w.startPeerLoop(2_000);
  try {
    const r = await w.runRelease(NIGHT()).done;
    assert.equal(w.fixerCalls(), 1, 'the red gate is repaired first');
    assert.equal(r.last, 'RELEASE STOPPED reason=privacy-hit', r.stdout + r.stderr);
    assert.equal(w.publicTip('main'), w.S0, 'main must not move when the read of the fixed commit finds a hit');
  } finally { await loop.stop(); }
}));

test('red that needs a protected path stops and pages', T, () => world(async (w) => {
  w.outsiderMerge({ 'lib/sum.mjs': BROKEN_SUM }, 23);
  w.setFixerMode('protected');
  const r = await w.runRelease(NIGHT()).done;
  assert.equal(r.last, 'RELEASE STOPPED reason=protected-path', r.stdout + r.stderr);
  assert.equal(w.publicTip('main'), w.S0);
  const pages = w.pages();
  assert.equal(pages.length, 1, JSON.stringify(pages));
  assert.equal(pages[0].subject, 'Nightly release stopped: protected-path');
}));

test('red that survives the fix loop stops and pages', T, () => world(async (w) => {
  w.outsiderMerge({ 'lib/sum.mjs': BROKEN_SUM }, 24);
  w.setFixerMode('ineffective');
  const loop = w.startPeerLoop(2_000);
  try {
    const r = await w.runRelease(NIGHT()).done;
    assert.equal(w.fixerCalls(), 2, 'two fix attempts expected');
    assert.equal(r.last, 'RELEASE STOPPED reason=red-after-fixes', r.stdout + r.stderr);
    assert.equal(w.pagesWithSubject('Nightly release stopped: red-after-fixes'), 1);
  } finally { await loop.stop(); }
}));
