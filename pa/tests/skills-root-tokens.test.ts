import { test, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, writeFileSync, realpathSync, rmSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { interpolate } from '../src/skills.js';
import { frameworkRootSync, resetRootsCacheForTests } from '../src/lib/roots.js';

const KEYS = ['PA_FRAMEWORK_ROOT', 'PA_PROFILE_ROOT', 'PA_HOME', 'SOME_OTHER'];
let saved: Record<string, string | undefined>;
let base: string;

beforeEach(() => {
  saved = {};
  for (const k of KEYS) { saved[k] = process.env[k]; delete process.env[k]; }
  base = realpathSync.native(mkdtempSync(join(tmpdir(), 'skills-tokens-')));
  process.env.PA_HOME = join(base, 'home'); // empty home: no config.yaml, so single mode by default
  resetRootsCacheForTests();
});
afterEach(() => {
  for (const k of KEYS) { if (saved[k] === undefined) delete process.env[k]; else process.env[k] = saved[k]; }
  resetRootsCacheForTests();
  rmSync(base, { recursive: true, force: true });
});

test('single mode: PROFILE == FRAMEWORK == derived root; unset env never leaves a literal', () => {
  const F = frameworkRootSync();
  assert.equal(interpolate('${PA_FRAMEWORK_ROOT}/x'), `${F}/x`);
  assert.equal(interpolate('${PA_PROFILE_ROOT}/x'), `${F}/x`);
  assert.ok(!interpolate('${PA_FRAMEWORK_ROOT}')!.includes('${'));
});

test('env PA_FRAMEWORK_ROOT wins for the framework token (back-compat)', () => {
  process.env.PA_FRAMEWORK_ROOT = '/custom/fw';
  assert.equal(interpolate('git -C "${PA_FRAMEWORK_ROOT}" status'), 'git -C "/custom/fw" status');
  assert.equal(interpolate('${PA_PROFILE_ROOT}'), frameworkRootSync());
});

test('two-root mode: PROFILE differs from FRAMEWORK', () => {
  const P = join(base, 'profile');
  mkdirSync(P, { recursive: true });
  assert.equal(spawnSync('git', ['init', '-q'], { cwd: P }).status, 0);
  writeFileSync(join(P, 'pa-profile.json'), JSON.stringify({ kind: 'profile', contract: 1, profile: 'work', backlog_prefix: 'WK' }));
  process.env.PA_PROFILE_ROOT = P;
  resetRootsCacheForTests();
  const F = frameworkRootSync();
  assert.notEqual(P, F);
  assert.equal(interpolate('${PA_PROFILE_ROOT}'), P);
  assert.equal(interpolate('${PA_FRAMEWORK_ROOT}'), F);
});

test('other interpolation unchanged', () => {
  process.env.SOME_OTHER = 'v';
  assert.equal(interpolate('${SOME_OTHER}-${PA_HOME}'), `v-${join(base, 'home')}`);
  delete process.env.SOME_OTHER;
  assert.equal(interpolate('${SOME_OTHER}'), '${SOME_OTHER}');
  assert.equal(interpolate(undefined), undefined);
});
