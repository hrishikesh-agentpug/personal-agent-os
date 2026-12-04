/**
 * WP-A SET completion — reconcile two-root E2E (real temp git repos).
 *
 * Single mode is the cwd anchor alone (byte-identical to today — the
 * reconcile-command.test.ts suite depends on it). Two-root scans/restores
 * across the repo set (framework first, profile second, plus the cwd anchor
 * when it is a repo outside the set), and a path-targeted --restore runs on
 * the repos whose HEAD actually contains the path. The sabotage red run
 * (PA_PROFILE_ROOT := F — R10 overlap, fail-closed) is recorded in the WP-A
 * report.
 */
import { describe, it, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'child_process';
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, rmSync, realpathSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createTempPaHome, cleanup } from './helpers.js';
import { reconcileCommand } from '../src/commands/reconcile.js';
import { resetRootsCacheForTests } from '../src/lib/roots.js';

let base: string;
let anchor: string;
let P: string;
let home: string;
let originalCwd: string;
let originalConsoleLog: typeof console.log;
let originalConsoleError: typeof console.error;
let consoleOutput: string[];
let consoleErrors: string[];

function git(dir: string, args: string[]): void {
  const r = spawnSync('git', args, { cwd: dir, encoding: 'utf8' });
  assert.equal(r.status, 0, `git ${args.join(' ')} failed: ${r.stderr}`);
}

function makeRepo(name: string): string {
  const dir = join(base, name);
  mkdirSync(dir, { recursive: true });
  git(dir, ['init', '-q']);
  git(dir, ['config', 'user.email', 'pa-test@example.com']);
  git(dir, ['config', 'user.name', 'pa test']);
  git(dir, ['config', 'commit.gpgsign', 'false']);
  git(dir, ['config', 'core.autocrlf', 'false']);
  return dir;
}

/** Plant drift the way reconcile-command.test.ts does: commit v1, commit v2,
 *  then write the ancestor content back (unstaged) — a reverted file. */
function plantDrift(repo: string, file: string): void {
  writeFileSync(join(repo, file), 'v1\n', 'utf8');
  git(repo, ['add', '-A']);
  git(repo, ['commit', '-q', '-m', `${file} v1`]);
  writeFileSync(join(repo, file), 'v2\n', 'utf8');
  git(repo, ['add', '-A']);
  git(repo, ['commit', '-q', '-m', `${file} v2`]);
  writeFileSync(join(repo, file), 'v1\n', 'utf8');
}

async function withRootsEnv<T>(vars: Record<string, string | undefined>, fn: () => Promise<T>): Promise<T> {
  const saved: Record<string, string | undefined> = {};
  for (const k of Object.keys(vars)) {
    saved[k] = process.env[k];
    if (vars[k] === undefined) delete process.env[k];
    else process.env[k] = vars[k];
  }
  resetRootsCacheForTests();
  try {
    return await fn();
  } finally {
    for (const k of Object.keys(vars)) {
      if (saved[k] === undefined) delete process.env[k];
      else process.env[k] = saved[k];
    }
    resetRootsCacheForTests();
  }
}

beforeEach(async () => {
  base = realpathSync.native(mkdtempSync(join(tmpdir(), 'pa-rec-2root-')));
  home = await createTempPaHome();
  anchor = makeRepo('anchor');
  P = makeRepo('profile');
  writeFileSync(
    join(P, 'pa-profile.json'),
    JSON.stringify({ kind: 'profile', contract: 1, profile: 'personal', backlog_prefix: 'AI' }),
  );
  plantDrift(anchor, 'README.md');
  plantDrift(P, 'doc.md');
  originalCwd = process.cwd();
  process.exitCode = undefined;
  consoleOutput = [];
  consoleErrors = [];
  originalConsoleLog = console.log;
  originalConsoleError = console.error;
  console.log = (...args: unknown[]) => {
    consoleOutput.push(args.map(String).join(' '));
  };
  console.error = (...args: unknown[]) => {
    consoleErrors.push(args.map(String).join(' '));
  };
});

afterEach(async () => {
  console.log = originalConsoleLog;
  console.error = originalConsoleError;
  process.chdir(originalCwd);
  process.exitCode = undefined;
  await cleanup(home);
  await rmSync(base, { recursive: true, force: true });
});

describe('reconcile two-root (WP-A SET)', () => {
  it('two-root check scans the set: both repos labeled, both drifts reported, exit 1', async () => {
    process.chdir(anchor);
    await withRootsEnv({ PA_PROFILE_ROOT: P }, async () => {
      await reconcileCommand([]);
      const out = consoleOutput.join('\n');
      assert.ok(out.includes('reconcile: framework repo'), `framework header missing: ${out}`);
      assert.ok(out.includes('reconcile: profile repo'), `profile header missing: ${out}`);
      assert.ok(out.includes('README.md'), `anchor drift missing: ${out}`);
      assert.ok(out.includes('doc.md'), `P drift missing: ${out}`);
      assert.equal(process.exitCode, 1, 'findings in the set must exit 1');
    });
  });

  it('two-root --restore targets the repo whose HEAD has the path and restores it there', async () => {
    writeFileSync(join(P, 'gone.md'), 'restore me\n', 'utf8');
    git(P, ['add', '-A']);
    git(P, ['commit', '-q', '-m', 'gone']);
    rmSync(join(P, 'gone.md'));
    process.chdir(anchor);
    await withRootsEnv({ PA_PROFILE_ROOT: P }, async () => {
      await reconcileCommand(['--restore', 'gone.md']);
    });
    assert.equal(readFileSync(join(P, 'gone.md'), 'utf8'), 'restore me\n', 'P file was not restored from HEAD');
    const st = spawnSync('git', ['status', '--porcelain', '--', 'gone.md'], { cwd: P, encoding: 'utf8' });
    assert.equal(st.stdout.trim(), '', 'restored P file should match HEAD (clean)');
  });

  it('single mode --restore touches only the cwd anchor repo', async () => {
    for (const repo of [anchor, P]) {
      writeFileSync(join(repo, 'shared.md'), 'shared v1\n', 'utf8');
      git(repo, ['add', '-A']);
      git(repo, ['commit', '-q', '-m', 'shared']);
      rmSync(join(repo, 'shared.md'));
    }
    process.chdir(anchor);
    await withRootsEnv({ PA_PROFILE_ROOT: undefined }, async () => {
      await reconcileCommand(['--restore', 'shared.md']);
    });
    assert.equal(readFileSync(join(anchor, 'shared.md'), 'utf8'), 'shared v1\n', 'anchor file was not restored');
    assert.ok(!existsSync(join(P, 'shared.md')), 'P must stay untouched in single mode');
  });
});
