import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, writeFileSync, realpathSync, rmSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { rootsCheckLines } from '../src/commands/doctor.js';
import { resetRootsCacheForTests } from '../src/lib/roots.js';

let base: string;
let F: string;
let moduleFile: string;

function gitInit(dir: string): void {
  assert.equal(spawnSync('git', ['init', '-q'], { cwd: dir }).status, 0);
}
function makeProfile(name: string, manifest: unknown | null): string {
  const p = join(base, name);
  mkdirSync(p, { recursive: true });
  gitInit(p);
  if (manifest !== null) writeFileSync(join(p, 'pa-profile.json'), JSON.stringify(manifest));
  return p;
}
function cfg(name: string, body: string): string {
  const f = join(base, name);
  writeFileSync(f, body);
  return f;
}
const good = { kind: 'profile', contract: 1, profile: 'work', backlog_prefix: 'WK' };
async function lines(env: NodeJS.ProcessEnv, configPath: string): Promise<string[]> {
  resetRootsCacheForTests();
  return rootsCheckLines({ env, configPath, modulePath: moduleFile });
}

before(() => {
  base = realpathSync.native(mkdtempSync(join(tmpdir(), 'doctor-roots-')));
  F = join(base, 'framework');
  mkdirSync(join(F, 'pa', 'dist', 'src', 'lib'), { recursive: true });
  writeFileSync(join(F, 'pa', 'package.json'), '{}');
  gitInit(F);
  moduleFile = join(F, 'pa', 'dist', 'src', 'lib', 'x.js');
});
after(() => { rmSync(base, { recursive: true, force: true }); });

test('single mode: exact PASS line, no profile/source suffix', async () => {
  assert.deepEqual(await lines({}, cfg('single.yaml', 'profile:\n  name: work\n')), [`roots: PASS mode=single framework=${F}`]);
});

test('two-root via env: exact PASS line with profile and source=env', async () => {
  const P = makeProfile('p-env', good);
  assert.deepEqual(await lines({ PA_PROFILE_ROOT: P }, cfg('e.yaml', 'profile:\n  name: work\n')),
    [`roots: PASS mode=two-root framework=${F} profile=${P} source=env`]);
});

test('two-root via config: source=config', async () => {
  const P = makeProfile('p-cfg', good);
  assert.deepEqual(await lines({}, cfg('c.yaml', `profile:\n  name: work\n  data_repo: ${P}\n`)),
    [`roots: PASS mode=two-root framework=${F} profile=${P} source=config`]);
});

test('R4 FAIL PROFILE_ROOT_MISSING', async () => {
  const miss = join(base, 'nope');
  const l = await lines({ PA_PROFILE_ROOT: miss }, cfg('r4.yaml', ''));
  assert.equal(l.length, 1);
  assert.match(l[0], /^roots: FAIL PROFILE_ROOT_MISSING: profile root does not exist: /);
});

test('R6 FAIL PROFILE_MANIFEST_MISSING', async () => {
  const P = makeProfile('p-nomanifest', null);
  const l = await lines({ PA_PROFILE_ROOT: P }, cfg('r6.yaml', ''));
  assert.equal(l.length, 1);
  assert.match(l[0], /^roots: FAIL PROFILE_MANIFEST_MISSING: /);
});

test('R9 FAIL PROFILE_NAME_MISMATCH', async () => {
  const P = makeProfile('p-mismatch', good);
  const l = await lines({ PA_PROFILE_ROOT: P }, cfg('r9.yaml', 'profile:\n  name: personal\n'));
  assert.match(l[0], /^roots: FAIL PROFILE_NAME_MISMATCH: /);
});

test('R3 WARN when env and config differ (env wins, still PASS)', async () => {
  const Pe = makeProfile('p-r3-env', good);
  const Pc = makeProfile('p-r3-cfg', good);
  assert.deepEqual(await lines({ PA_PROFILE_ROOT: Pe }, cfg('r3.yaml', `profile:\n  name: work\n  data_repo: ${Pc}\n`)), [
    `roots: PASS mode=two-root framework=${F} profile=${Pe} source=env`,
    'roots: WARN env PA_PROFILE_ROOT overrides profile.data_repo',
  ]);
});

test('R3 no WARN when env and config are the same path', async () => {
  const P = makeProfile('p-r3-same', good);
  const l = await lines({ PA_PROFILE_ROOT: P }, cfg('r3same.yaml', `profile:\n  name: work\n  data_repo: ${P}\n`));
  assert.equal(l.length, 1);
  assert.ok(l[0].startsWith('roots: PASS'));
});

test('unparseable config.yaml: WARN line, single mode PASS (WP-10 open item)', async () => {
  const l = await lines({}, cfg('bad.yaml', 'profile: [unclosed\n  data_repo: x: y: :\n'));
  assert.equal(l.length, 2);
  assert.equal(l[0], `roots: PASS mode=single framework=${F}`);
  assert.match(l[1], /^roots: WARN config\.yaml unparseable \(.+\); profile\.data_repo ignored$/);
});
