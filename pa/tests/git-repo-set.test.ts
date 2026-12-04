import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  anyRepoLockHeld, groupPathsByRepo, mergeRepoSnapshots, qualifyPath, repoLockKey, repoLockKeys, resolveRepos, splitQualifiedPath,
  type RepoEntry,
} from '../src/lib/git-repo-set.js';
import { exclusiveLockKey } from '../src/commands/run.js';

const F: RepoEntry = { id: 'framework', root: '/f' };
const P: RepoEntry = { id: 'profile', root: '/p' };

test('G13 lock keys are exactly the two spec strings, F before P', () => {
  assert.equal(repoLockKey('git-workflow'), 'skill-exclusive:git-workflow');
  assert.equal(repoLockKey('git-workflow', 'profile'), 'skill-exclusive:git-workflow@profile');
  assert.deepEqual(repoLockKeys([F, P], 'git-workflow').map((k) => k.key), ['skill-exclusive:git-workflow', 'skill-exclusive:git-workflow@profile']);
  assert.deepEqual(repoLockKeys([F], 'git-workflow').map((k) => k.key), ['skill-exclusive:git-workflow']);
  // run.ts's exported key function is the same pathway
  assert.equal(exclusiveLockKey('git-workflow'), 'skill-exclusive:git-workflow');
  assert.equal(exclusiveLockKey('git-workflow', 'profile'), 'skill-exclusive:git-workflow@profile');
  assert.equal(exclusiveLockKey('browser-session'), 'skill-exclusive:browser-session');
});

test('anyRepoLockHeld sees either repo key and nothing else', () => {
  assert.equal(anyRepoLockHeld(new Set(['skill-exclusive:git-workflow']), 'git-workflow'), true);
  assert.equal(anyRepoLockHeld(new Set(['skill-exclusive:git-workflow@profile']), 'git-workflow'), true);
  assert.equal(anyRepoLockHeld(new Set(['skill-exclusive:git-public-workflow']), 'git-workflow'), false);
});

test('path qualification round-trips and groups per repo without crossing', () => {
  assert.equal(qualifyPath('framework', 'a.txt'), 'a.txt');
  assert.equal(qualifyPath('profile', 'a.txt'), 'profile::a.txt');
  assert.deepEqual(splitQualifiedPath('profile::x/y'), { id: 'profile', path: 'x/y' });
  assert.deepEqual(splitQualifiedPath('x/y'), { id: 'framework', path: 'x/y' });
  assert.deepEqual(groupPathsByRepo([F, P], ['a', 'profile::b', 'c']), [{ repo: F, paths: ['a', 'c'] }, { repo: P, paths: ['b'] }]);
  assert.deepEqual(groupPathsByRepo([F], ['a', 'profile::b']), [{ repo: F, paths: ['a'] }]);
});

test('mergeRepoSnapshots: one repo is returned untouched, two qualify P keys', () => {
  const f = { headSha: 'h1', entries: { 'a.txt': { xy: ' M' } } };
  const p = { headSha: 'h2', entries: { 'a.txt': { xy: '??' } } };
  assert.equal(mergeRepoSnapshots([{ repo: F, snap: f }]), f);
  const m = mergeRepoSnapshots([{ repo: F, snap: f }, { repo: P, snap: p }]);
  assert.equal(m.headSha, 'h1');
  assert.deepEqual(Object.keys(m.entries).sort(), ['a.txt', 'profile::a.txt']);
});

test('resolveRepos seam precedence: repoSetFn > repoRootFn', async () => {
  assert.deepEqual(await resolveRepos(__filename, { repoRootFn: async () => '/only' }), [{ id: 'framework', root: '/only' }]);
  assert.deepEqual(await resolveRepos(__filename, { repoSetFn: async () => [F, P], repoRootFn: async () => '/only' }), [F, P]);
});
