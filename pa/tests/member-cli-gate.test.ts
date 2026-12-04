// Member CLI deny-by-default (2026-11-23): a member-armed worker
// (PA_WORKER_TENANT_ROLE=member) may run NO `pa` subcommand. Driven through the
// REAL built CLI entry, never a hand-built stand-in.
import './test-env-guard.js';
import { describe, it, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { spawnSync } from 'node:child_process';
import { createTempPaHome, cleanup } from './helpers.js';
import { MEMBER_CLI_ALLOWLIST, checkMemberCli } from '../src/lib/member-cli-gate.js';

const REFUSAL = /That isn't available from this account\./;

describe('member cli gate - unit', () => {
  it('the allowlist is pinned to the four member shapes (adding one is a design decision)', () => {
    assert.deepEqual([...MEMBER_CLI_ALLOWLIST], ['browser ensure', 'ping', 'run-tracked', 'watch add']);
  });

  it('member: allowed subcommands', () => {
    const env = { PA_WORKER_TENANT_ROLE: 'member' };
    for (const args of [['ping', '--title', 'x'], ['ping'], ['run-tracked', '--task', 'vi-a1b2c3d4e5f6', '--', 'node'],
        ['browser', 'ensure'], ['browser', 'ensure', '--open', 'https://x.example/'], ['watch', 'add', '--desc', 'x']]) {
      const v = checkMemberCli(args, env);
      assert.equal(v.allowed, true, JSON.stringify(args));
    }
  });

  it('member: refused subcommands (with the REFUSAL message)', () => {
    const env = { PA_WORKER_TENANT_ROLE: 'member' };
    for (const args of [['browser', 'stop'], ['browser'], ['watch', 'list'], ['watch', 'rm', 'w-1'],
        ['watch', 're-register', 'w-1'], ['watch'], ['notify'], ['topic-task', 'add'], ['ref', 's-1'],
        ['mcp', 'serve'], ['bus', 'inbox'], ['rules', 'list'], ['run', 'x'], [], ['--help'], ['pingx'],
        ['ensure', 'browser']]) {
      const v = checkMemberCli(args, env);
      assert.equal(v.allowed, false, JSON.stringify(args));
      assert.match(v.message ?? '', REFUSAL);
    }
  });

  it('operator / unset / other roles: allowed untouched', () => {
    for (const env of [{}, { PA_WORKER_TENANT_ROLE: 'operator' }, { PA_WORKER_TENANT_ROLE: '' }]) {
      assert.deepEqual(checkMemberCli(['rules', 'list'], env), { allowed: true });
    }
  });
});

describe('member cli gate - real built CLI', () => {
  let dir: string;
  beforeEach(async () => { dir = await createTempPaHome(); });
  afterEach(async () => { await cleanup(dir); });

  const cli = join(__dirname, '..', 'bin', 'pa.js');
  const run = (args: string[], extra: Record<string, string>) =>
    spawnSync(process.execPath, [cli, ...args], {
      env: { ...process.env, PA_HOME: dir, ...extra }, encoding: 'utf8', windowsHide: true, timeout: 60_000,
    });

  it('member: several subcommands exit 2 with one plain stderr line, no stdout', () => {
    assert.equal(existsSync(cli), true, `built CLI entry present at ${cli}`);
    for (const args of [['rules', 'list'], ['ref', 's-000000000000'], ['notify', '--help'], ['conversation', 'mint'], ['bus', 'inbox'], ['health'], []]) {
      const r = run(args, { PA_WORKER_TENANT_ROLE: 'member' });
      assert.equal(r.status, 2, `pa ${args.join(' ')} -> ${r.status} ${r.stderr}`);
      assert.match(r.stderr, REFUSAL);
      assert.equal(r.stderr.trim().split('\n').length, 1);
      assert.equal(r.stdout, '');
    }
  });

  it('operator env: unchanged (no refusal; usage prints, exit 0)', () => {
    const r = run(['--help'], { PA_WORKER_TENANT_ROLE: '' });
    assert.doesNotMatch(r.stderr, REFUSAL);
    assert.notEqual(r.status, 2);
    assert.match(r.stdout, /CLI Dispatcher/);
  });
});
