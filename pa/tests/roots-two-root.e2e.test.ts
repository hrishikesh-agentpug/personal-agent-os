import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, writeFileSync, realpathSync, rmSync, utimesSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { profileRootSync, ProfileRootError, type ProfileRootCode, resolveRoots, profileRoot, frameworkRoot, repoSet, resetRootsCacheForTests } from '../src/lib/roots.js';

let base: string;
let F: string;
let moduleFile: string;

// The module-path-only API (repoSet/profileRoot) reads process.env; scope it per test.
async function withEnv<T>(vars: Record<string, string | undefined>, fn: () => Promise<T>): Promise<T> {
  const saved: Record<string, string | undefined> = {};
  for (const k of Object.keys(vars)) { saved[k] = process.env[k]; if (vars[k] === undefined) delete process.env[k]; else process.env[k] = vars[k]; }
  resetRootsCacheForTests();
  try { return await fn(); } finally {
    for (const k of Object.keys(vars)) { if (saved[k] === undefined) delete process.env[k]; else process.env[k] = saved[k]; }
    resetRootsCacheForTests();
  }
}

function git(dir: string): void {
  const r = spawnSync('git', ['init', '-q'], { cwd: dir });
  assert.equal(r.status, 0, 'git init');
}
function makeProfile(name: string, manifest: unknown | null, opts: { git?: boolean } = {}): string {
  const p = join(base, name);
  mkdirSync(p, { recursive: true });
  if (opts.git !== false) git(p);
  if (manifest !== null) writeFileSync(join(p, 'pa-profile.json'), typeof manifest === 'string' ? manifest : JSON.stringify(manifest));
  return p;
}
function config(name: string, body: string): string {
  const f = join(base, name);
  writeFileSync(f, body);
  return f;
}
const good = { kind: 'profile', contract: 1, profile: 'work', backlog_prefix: 'WK' };
const nameCfg = 'profile:\n  name: work\n';

async function expectCode(code: ProfileRootCode, env: NodeJS.ProcessEnv, configPath: string): Promise<void> {
  resetRootsCacheForTests();
  await assert.rejects(
    resolveRoots(moduleFile, { env, configPath }),
    (e: unknown) => e instanceof ProfileRootError && e.code === code && e.message.startsWith(`${code}: `),
  );
}

before(() => {
  base = realpathSync.native(mkdtempSync(join(tmpdir(), 'roots-e2e-')));
  F = join(base, 'framework');
  mkdirSync(join(F, 'pa', 'dist', 'src', 'lib'), { recursive: true });
  writeFileSync(join(F, 'pa', 'package.json'), '{}');
  git(F);
  moduleFile = join(F, 'pa', 'dist', 'src', 'lib', 'x.js');
});
after(() => { rmSync(base, { recursive: true, force: true }); });

test('R1 switch OFF: single mode, profile===framework, repoSet length 1', async () => {
  resetRootsCacheForTests();
  const cfg = config('off.yaml', nameCfg);
  const r = await resolveRoots(moduleFile, { env: {}, configPath: cfg });
  assert.equal(r.mode, 'single');
  assert.equal(r.source, 'legacy');
  assert.equal(r.profile, r.framework);
  assert.equal(r.framework, F);
  assert.equal(await frameworkRoot(moduleFile), F);
  const home = join(base, 'home-off');
  mkdirSync(home);
  await withEnv({ PA_HOME: home, PA_PROFILE_ROOT: undefined }, async () => {
    const set = await repoSet(moduleFile);
    assert.equal(set.length, 1);
    assert.deepEqual(set[0], { id: 'framework', root: F });
    assert.equal(await profileRoot(moduleFile), F);
  });
});

test('R1 empty PA_PROFILE_ROOT counts as absent; missing config file is single', async () => {
  resetRootsCacheForTests();
  const r = await resolveRoots(moduleFile, { env: { PA_PROFILE_ROOT: '' }, configPath: join(base, 'absent.yaml') });
  assert.equal(r.mode, 'single');
});

test('R2 valid P via env', async () => {
  resetRootsCacheForTests();
  const P = makeProfile('p-env', good);
  const r = await resolveRoots(moduleFile, { env: { PA_PROFILE_ROOT: P }, configPath: config('env.yaml', '') });
  assert.deepEqual(r, { mode: 'two-root', framework: F, profile: P, source: 'env' });
});

test('R2 valid P via config data_repo; repoSet has two entries', async () => {
  resetRootsCacheForTests();
  const P = makeProfile('p-cfg', good);
  const cfg = config('cfg.yaml', `profile:\n  name: work\n  data_repo: ${P}\n`);
  const r = await resolveRoots(moduleFile, { env: {}, configPath: cfg });
  assert.deepEqual(r, { mode: 'two-root', framework: F, profile: P, source: 'config' });
  const home = join(base, 'home-cfg');
  mkdirSync(home);
  writeFileSync(join(home, 'config.yaml'), `profile:\n  name: work\n  data_repo: ${P}\n`);
  await withEnv({ PA_HOME: home, PA_PROFILE_ROOT: undefined }, async () => {
    assert.deepEqual(await repoSet(moduleFile), [{ id: 'framework', root: F }, { id: 'profile', root: P }]);
    assert.equal(await profileRoot(moduleFile), P);
  });
  // R2 with a member manifest and no config name is also valid
  const M = makeProfile('p-member', { kind: 'member', contract: 1, profile: 't1' });
  resetRootsCacheForTests();
  const r2 = await resolveRoots(moduleFile, { env: { PA_PROFILE_ROOT: M }, configPath: config('nonamecfg.yaml', '') });
  assert.equal(r2.mode, 'two-root');
});

test('R3 env wins over a different config data_repo', async () => {
  resetRootsCacheForTests();
  const Penv = makeProfile('p-r3-env', good);
  const Pcfg = makeProfile('p-r3-cfg', good);
  const cfg = config('r3.yaml', `profile:\n  name: work\n  data_repo: ${Pcfg}\n`);
  const r = await resolveRoots(moduleFile, { env: { PA_PROFILE_ROOT: Penv }, configPath: cfg });
  assert.equal(r.source, 'env');
  assert.equal(r.profile, Penv);
});

test('R4 path does not exist', async () => {
  await expectCode('PROFILE_ROOT_MISSING', { PA_PROFILE_ROOT: join(base, 'does-not-exist') }, config('r4.yaml', nameCfg));
});

test('R5 not a git work-tree top (plain dir, and a subdir of a repo)', async () => {
  const plain = makeProfile('p-r5-plain', good, { git: false });
  await expectCode('PROFILE_ROOT_NOT_GIT', { PA_PROFILE_ROOT: plain }, config('r5.yaml', nameCfg));
  const sub = join(makeProfile('p-r5-repo', good), 'sub');
  mkdirSync(sub);
  await expectCode('PROFILE_ROOT_NOT_GIT', { PA_PROFILE_ROOT: sub }, config('r5.yaml', nameCfg));
});

test('R6 no pa-profile.json', async () => {
  const p = makeProfile('p-r6', null);
  await expectCode('PROFILE_MANIFEST_MISSING', { PA_PROFILE_ROOT: p }, config('r6.yaml', nameCfg));
});

test('R7 manifest unparsable, bad kind, non-integer contract', async () => {
  const cfg = config('r7.yaml', nameCfg);
  await expectCode('PROFILE_MANIFEST_INVALID', { PA_PROFILE_ROOT: makeProfile('p-r7-a', '{not json') }, cfg);
  await expectCode('PROFILE_MANIFEST_INVALID', { PA_PROFILE_ROOT: makeProfile('p-r7-b', { ...good, kind: 'other' }) }, cfg);
  await expectCode('PROFILE_MANIFEST_INVALID', { PA_PROFILE_ROOT: makeProfile('p-r7-c', { ...good, contract: '1' }) }, cfg);
  await expectCode('PROFILE_MANIFEST_INVALID', { PA_PROFILE_ROOT: makeProfile('p-r7-d', { ...good, contract: 1.5 }) }, cfg);
});

test('R8 contract newer than supported', async () => {
  await expectCode('PROFILE_CONTRACT_NEWER', { PA_PROFILE_ROOT: makeProfile('p-r8', { ...good, contract: 2 }) }, config('r8.yaml', nameCfg));
});

test('R9 manifest profile differs from config profile.name', async () => {
  const p = makeProfile('p-r9', { ...good, profile: 'someone-else' });
  await expectCode('PROFILE_NAME_MISMATCH', { PA_PROFILE_ROOT: p }, config('r9.yaml', nameCfg));
});

test('R10 profile root overlaps framework (nested inside F, and equal to F)', async () => {
  const nested = join(F, 'inner-profile');
  mkdirSync(nested, { recursive: true });
  git(nested);
  writeFileSync(join(nested, 'pa-profile.json'), JSON.stringify(good));
  const cfg = config('r10.yaml', nameCfg);
  await expectCode('PROFILE_ROOT_OVERLAPS_FRAMEWORK', { PA_PROFILE_ROOT: nested }, cfg);
  writeFileSync(join(F, 'pa-profile.json'), JSON.stringify(good));
  await expectCode('PROFILE_ROOT_OVERLAPS_FRAMEWORK', { PA_PROFILE_ROOT: F }, cfg);
});

test('fail-closed: invalid P never falls back to single', async () => {
  resetRootsCacheForTests();
  await assert.rejects(profileRootWith(join(base, 'gone')), ProfileRootError);
});
async function profileRootWith(p: string): Promise<string> {
  return (await resolveRoots(moduleFile, { env: { PA_PROFILE_ROOT: p }, configPath: config('fc.yaml', '') })).profile;
}

test('cache: same config mtime reuses result; changed mtime refreshes', async () => {
  resetRootsCacheForTests();
  const P = makeProfile('p-cache', good);
  const cfg = config('cache.yaml', nameCfg);
  const t0 = new Date('2026-01-01T00:00:00Z');
  utimesSync(cfg, t0, t0);
  const env = {};
  assert.equal((await resolveRoots(moduleFile, { env, configPath: cfg })).mode, 'single');
  // content changes but mtime restored: cached single result is served
  writeFileSync(cfg, `profile:\n  name: work\n  data_repo: ${P}\n`);
  utimesSync(cfg, t0, t0);
  assert.equal((await resolveRoots(moduleFile, { env, configPath: cfg })).mode, 'single');
  // mtime changes: refresh
  const t1 = new Date('2026-01-02T00:00:00Z');
  utimesSync(cfg, t1, t1);
  const r = await resolveRoots(moduleFile, { env, configPath: cfg });
  assert.equal(r.mode, 'two-root');
  assert.equal(r.profile, P);
});

test('data_repo is read without profile.name (two-root, source=config)', async () => {
  resetRootsCacheForTests();
  const P = makeProfile('p-noname', good);
  const r = await resolveRoots(moduleFile, { env: {}, configPath: config('noname-dr.yaml', `profile:\n  data_repo: ${P}\n`) });
  assert.deepEqual(r, { mode: 'two-root', framework: F, profile: P, source: 'config' });
});

test('data_repo without profile.name and invalid P fails closed', async () => {
  await expectCode('PROFILE_ROOT_MISSING', {}, config('noname-bad.yaml', `profile:\n  data_repo: ${join(base, 'nope-noname')}\n`));
});

test('profileRootSync() resolves two-root via env', async () => {
  const P = makeProfile('p-sync', good);
  await withEnv({ PA_PROFILE_ROOT: P }, async () => {
    assert.equal(profileRootSync(), P);
  });
  await withEnv({ PA_PROFILE_ROOT: join(base, 'nope-sync') }, async () => {
    assert.throws(() => profileRootSync(), (e: unknown) => e instanceof ProfileRootError && e.code === 'PROFILE_ROOT_MISSING');
  });
});
