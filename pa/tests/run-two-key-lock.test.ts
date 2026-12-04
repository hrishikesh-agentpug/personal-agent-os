import { test } from 'node:test';
import assert from 'node:assert/strict';
import { acquireExclusiveLockSet, releaseExclusiveLockSet, extraExclusiveLockKeys, exclusiveLockKey } from '../src/commands/run.js';
import type { RepoEntry } from '../src/lib/git-repo-set.js';

const F = 'skill-exclusive:git-workflow';
const P = 'skill-exclusive:git-workflow@profile';
const TWO: RepoEntry[] = [{ id: 'framework', root: '/f' }, { id: 'profile', root: '/p' }];
const ONE: RepoEntry[] = [{ id: 'framework', root: '/f' }];

function fakeBb(failOn: string[] = []) {
  const held = new Set<string>();
  const log: string[] = [];
  return {
    held, log,
    async acquireLock(k: string) { log.push(`acq:${k}`); if (failOn.includes(k)) return false; held.add(k); return true; },
    async releaseLock(k: string) { log.push(`rel:${k}`); held.delete(k); return true; },
  };
}

test('two-root: F then @profile acquired in order, both released at end', async () => {
  const bb = fakeBb();
  const extras = extraExclusiveLockKeys(TWO, 'git-workflow');
  assert.deepEqual(extras, [P]);
  const r = await acquireExclusiveLockSet(bb, exclusiveLockKey('git-workflow'), extras, 's', 1, 10, 'c');
  assert.equal(r.held, true);
  assert.deepEqual(bb.log, [`acq:${F}`, `acq:${P}`]);
  await releaseExclusiveLockSet(bb, F, r.extraHeld, 's', 'c', 1);
  assert.equal(bb.held.size, 0);
  assert.deepEqual(bb.log.slice(2), [`rel:${P}`, `rel:${F}`]);
});

test('two-root: @profile acquire failure rolls back F (no stranded lock) and reports not-held', async () => {
  const bb = fakeBb([P]);
  const r = await acquireExclusiveLockSet(bb, F, [P], 's', 1, 10, 'c');
  assert.equal(r.held, false);
  assert.deepEqual(r.extraHeld, []);
  assert.equal(bb.held.size, 0, 'F must not stay locked');
  assert.ok(bb.log.includes(`rel:${F}`));
});

test('F acquire failure touches nothing else', async () => {
  const bb = fakeBb([F]);
  const r = await acquireExclusiveLockSet(bb, F, [P], 's', 1, 10, 'c');
  assert.equal(r.held, false);
  assert.deepEqual(bb.log, [`acq:${F}`]);
});

test('single mode: only the F key is ever touched', async () => {
  const bb = fakeBb();
  const extras = extraExclusiveLockKeys(ONE, 'git-workflow');
  assert.deepEqual(extras, []);
  const r = await acquireExclusiveLockSet(bb, F, extras, 's', 1, 10, 'c');
  await releaseExclusiveLockSet(bb, F, r.extraHeld, 's', 'c', 1);
  assert.deepEqual(bb.log, [`acq:${F}`, `rel:${F}`]);
});
