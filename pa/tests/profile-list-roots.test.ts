import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, writeFileSync, realpathSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { profileCommand, rootsColumn } from '../src/commands/profile.js';

let base: string;
const saved: Record<string, string | undefined> = {};

function home(name: string, config: string | null): string {
  const h = join(base, name);
  mkdirSync(h, { recursive: true });
  if (config !== null) writeFileSync(join(h, 'config.yaml'), config);
  return h;
}

before(() => {
  base = realpathSync.native(mkdtempSync(join(tmpdir(), 'profile-roots-')));
  for (const k of ['HOME', 'USERPROFILE', 'PA_HOME']) saved[k] = process.env[k];
  process.env.HOME = base;
  process.env.USERPROFILE = base;
  process.env.PA_HOME = join(base, 'unrelated-current');
});
after(() => {
  for (const k of Object.keys(saved)) { if (saved[k] === undefined) delete process.env[k]; else process.env[k] = saved[k]; }
  rmSync(base, { recursive: true, force: true });
});

test('rootsColumn: single / two-root / unparseable / no config', () => {
  assert.equal(rootsColumn(home('h1', 'profile:\n  name: a\n')), 'single');
  assert.equal(rootsColumn(home('h2', 'profile:\n  name: b\n  data_repo: /x/data\n')), 'two-root:/x/data');
  assert.equal(rootsColumn(home('h3', 'profile: [unclosed\n  a: b: c:\n')), '?');
  assert.equal(rootsColumn(home('h4', null)), '-');
});

test('pa profile list prints the roots column per indexed home', async () => {
  const hs = home('hs', 'profile:\n  name: single1\n');
  const ht = home('ht', 'profile:\n  name: two1\n  data_repo: /x/data\n');
  const idx = { version: 1, profiles: {
    single1: { paHome: hs, viPort: 1, machine: 'm', createdAt: 'x' },
    two1: { paHome: ht, viPort: null, machine: 'm', createdAt: 'x' },
  } };
  writeFileSync(join(base, '.pa-profiles.json'), JSON.stringify(idx));
  const out: string[] = [];
  const code = await profileCommand(['list'], { out: (l) => out.push(l), err: () => {} });
  assert.equal(code, 0);
  assert.deepEqual(out, [
    `single1  ${hs}  m  1  single`,
    `two1  ${ht}  m  -  two-root:/x/data`,
  ]);
});
