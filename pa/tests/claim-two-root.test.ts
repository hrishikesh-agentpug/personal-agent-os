/**
 * WP-A SET completion — claim recentActivity two-root E2E (real repos, real
 * git status).
 *
 * Single mode is the cwd anchor alone (byte-identical to today — the C18
 * real-repo instrument in claim-command.test.ts depends on it). Two-root
 * adds the repo set (framework first, profile second): `pa claims` reports
 * recent edits from the profile repo too, with P paths qualified
 * (`profile::<path>`, lib/git-repo-set.ts). The sabotage red run
 * (PA_PROFILE_ROOT := F — R10 overlap, fail-closed) is recorded in the WP-A
 * report.
 */
import { describe, it, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'child_process';
import { mkdtempSync, mkdirSync, writeFileSync, rmSync, realpathSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createTempPaHome, cleanup } from './helpers.js';
import { recentActivity } from '../src/commands/claim.js';
import { resetRootsCacheForTests } from '../src/lib/roots.js';

let base: string;
let anchor: string;
let P: string;
let home: string;
let originalCwd: string;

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
  return dir;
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
  base = realpathSync.native(mkdtempSync(join(tmpdir(), 'pa-claim-2root-')));
  home = await createTempPaHome();
  anchor = makeRepo('anchor');
  writeFileSync(join(anchor, 'tracked.md'), 'original\n', 'utf8');
  git(anchor, ['add', '-A']);
  git(anchor, ['commit', '-q', '-m', 'base']);
  P = makeRepo('profile');
  writeFileSync(
    join(P, 'pa-profile.json'),
    JSON.stringify({ kind: 'profile', contract: 1, profile: 'personal', backlog_prefix: 'AI' }),
  );
  writeFileSync(join(P, 'notes.md'), 'original\n', 'utf8');
  git(P, ['add', '-A']);
  git(P, ['commit', '-q', '-m', 'base']);
  // Fresh unstaged edits in BOTH repos (inside the 15-minute window).
  writeFileSync(join(anchor, 'tracked.md'), 'edited, unstaged\n', 'utf8');
  writeFileSync(join(P, 'notes.md'), 'edited, unstaged\n', 'utf8');
  originalCwd = process.cwd();
});

afterEach(async () => {
  process.chdir(originalCwd);
  await cleanup(home);
  await rmSync(base, { recursive: true, force: true });
});

describe('recentActivity two-root (WP-A SET)', () => {
  it('two-root reports the anchor repo and the profile repo (P paths qualified)', async () => {
    process.chdir(anchor);
    await withRootsEnv({ PA_PROFILE_ROOT: P }, async () => {
      const recent = await recentActivity();
      assert.ok(recent.includes('tracked.md'), `anchor entry missing: ${JSON.stringify(recent)}`);
      assert.ok(
        recent.includes('profile::notes.md'),
        `qualified P entry missing: ${JSON.stringify(recent)}`,
      );
    });
  });

  it('single mode reports the anchor repo only (today behavior)', async () => {
    process.chdir(anchor);
    await withRootsEnv({ PA_PROFILE_ROOT: undefined }, async () => {
      const recent = await recentActivity();
      assert.ok(recent.includes('tracked.md'), `anchor entry missing: ${JSON.stringify(recent)}`);
      assert.ok(
        !recent.some((p) => p.includes('notes.md')),
        `P entry leaked into single mode: ${JSON.stringify(recent)}`,
      );
    });
  });

  it('the repoRootFn seam replaces the anchor repo entirely (one-entry set, bare paths)', async () => {
    await withRootsEnv({ PA_PROFILE_ROOT: undefined }, async () => {
      const recent = await recentActivity({ repoRootFn: async () => P });
      assert.ok(recent.includes('notes.md'), `seam-root entry missing: ${JSON.stringify(recent)}`);
      assert.ok(!recent.includes('tracked.md'), `anchor leaked past the seam: ${JSON.stringify(recent)}`);
    });
  });
});
