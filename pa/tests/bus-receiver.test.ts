// P7 (SPEC §3.8 receiver exit codes, §5 P7): the forced-command receiver takes
// its spool directory as ARGUMENT 1 and never reads PA_BUS_SPOOL. R1: the test
// spawns `sh pa/scripts/bus-receiver.sh` black-box. Every spawned env carries a
// mkdtemp PA_HOME; the "tripwire" spool in PA_BUS_SPOOL must stay untouched.
import './test-env-guard.js';
import { describe, it, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'child_process';
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';

const SKIP: { skip: string | boolean } = { skip: process.platform === 'win32' ? 'drives /bin/sh' : false };

function receiverScript(): string {
  for (const c of [
    join(__dirname, '..', '..', 'scripts', 'bus-receiver.sh'),
    join(__dirname, '..', 'scripts', 'bus-receiver.sh'),
  ]) if (existsSync(c)) return c;
  throw new Error('bus-receiver.sh not found');
}

const ID = 'bus-0123456789ab';
let root: string;
let tripwire: string;

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'pa-recv-'));
  tripwire = join(root, 'tripwire-spool');
});
afterEach(() => rmSync(root, { recursive: true, force: true }));

function run(args: string[], cmd: string | undefined, input: string): { status: number; stderr: string } {
  const res = spawnSync('/bin/sh', [receiverScript(), ...args], {
    input,
    encoding: 'utf8',
    env: {
      PATH: process.env.PATH ?? '/usr/bin:/bin',
      PA_HOME: join(root, 'pa-home'),
      PA_BUS_SPOOL: tripwire,
      ...(cmd !== undefined ? { SSH_ORIGINAL_COMMAND: cmd } : {}),
    },
  });
  return { status: res.status ?? -1, stderr: res.stderr ?? '' };
}

describe('bus-receiver.sh (P7)', () => {
  it('no spool argument exits 3 and ignores PA_BUS_SPOOL', SKIP, () => {
    const r = run([], `${ID} 5`, 'hello');
    assert.equal(r.status, 3, r.stderr);
    assert.match(r.stderr, /no spool directory argument/);
    assert.equal(existsSync(tripwire), false, 'PA_BUS_SPOOL must never be read or created');
  });

  it('a declared size of 65537 exits 7 and writes nothing', SKIP, () => {
    const spool = join(root, 'spool');
    const r = run([spool], `${ID} 65537`, 'x');
    assert.equal(r.status, 7, r.stderr);
    assert.match(r.stderr, /declared size over the 65536-byte cap/);
    assert.equal(existsSync(spool), false);
    assert.equal(existsSync(tripwire), false);
  });

  it('a declared size of exactly 65536 is not over the cap', SKIP, () => {
    const spool = join(root, 'spool');
    const body = 'a'.repeat(65536);
    const r = run([spool], `${ID} 65536`, body);
    assert.equal(r.status, 0, r.stderr);
    assert.equal(readFileSync(join(spool, ID), 'utf8').length, 65536);
  });

  it('a good message lands at <arg>/<id> and only below the argument directory', SKIP, () => {
    const spool = join(root, 'deep', 'spool', 'win');
    const r = run([spool], `${ID} 5`, 'hello');
    assert.equal(r.status, 0, r.stderr);
    assert.equal(readFileSync(join(spool, ID), 'utf8'), 'hello');
    assert.deepEqual(readdirSync(spool), [ID], 'no tmp residue');
    assert.equal(existsSync(tripwire), false, 'PA_BUS_SPOOL tripwire untouched');
    assert.equal(existsSync(join(root, 'pa-home')), false, 'nothing written under PA_HOME');
  });

  it('a short read exits 6 and leaves no file', SKIP, () => {
    const spool = join(root, 'spool');
    const r = run([spool], `${ID} 20`, 'SHORT');
    assert.equal(r.status, 6, r.stderr);
    assert.equal(existsSync(join(spool, ID)), false);
    assert.deepEqual(existsSync(spool) ? readdirSync(spool) : [], []);
  });

  it('a bad command shape exits 4', SKIP, () => {
    const spool = join(root, 'spool');
    assert.equal(run([spool], 'rm -rf /', 'x').status, 4);
    assert.equal(run([spool], undefined, 'x').status, 4);
    assert.equal(existsSync(spool), false);
  });

  it('a command carrying a newline exits 4 and writes nothing (grep matches per line)', SKIP, () => {
    const spool = join(root, 'spool');
    assert.equal(run([spool], `${ID} 5\n${ID} 5`, 'hello').status, 4);
    assert.equal(run([spool], `${ID} 5\n`, 'hello').status, 4);
    assert.equal(run([spool], `${ID} 5\n/../../x 5`, 'hello').status, 4);
    assert.equal(existsSync(spool), false);
  });

  it('empty declaration exits 5', SKIP, () => {
    assert.equal(run([join(root, 'spool')], `${ID} 0`, '').status, 5);
  });
});
