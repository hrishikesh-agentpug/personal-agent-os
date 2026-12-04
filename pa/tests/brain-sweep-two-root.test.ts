/**
 * WP-A SET completion — brain-sweep two-root E2E (real repos, real git).
 *
 * Proves runBrainSweep iterates the repo set (framework first, profile
 * second) and commits each repo's managed paths IN that repo: a dirty
 * managed path in the profile repo P commits under P's git history while the
 * framework worktree F stays untouched, and the result paths carry the
 * `profile::` qualifier for P (the merged cross-repo shape,
 * lib/git-repo-set.ts). Single-mode equivalence is owned by the untouched
 * brain-sweep*.test.ts suites. The sabotage red run (PA_PROFILE_ROOT := F,
 * the R10 overlap — fail-closed) is recorded in the WP-A report.
 */
import { describe, it, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'child_process';
import { mkdtempSync, mkdirSync, writeFileSync, rmSync, realpathSync, utimesSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createTempPaHome, cleanup } from './helpers.js';
import { runBrainSweep } from '../src/lib/brain-sweep.js';
import { frameworkRoot, resetRootsCacheForTests } from '../src/lib/roots.js';
import type { OrphanLedgerRecord } from '../src/lib/orphan-ledger.js';

let base: string;
let P: string;
let home: string;
let F: string;
let fHeadBefore: string;

function git(dir: string, args: string[]): string {
  const r = spawnSync('git', args, { cwd: dir, encoding: 'utf8' });
  assert.equal(r.status, 0, `git ${args.join(' ')} failed: ${r.stderr}`);
  return r.stdout;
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

const dispatchClose = (paths: string[]): OrphanLedgerRecord[] => [
  {
    ts: new Date().toISOString(),
    kind: 'dispatch-close',
    paths,
    owner_session: 'two-root-test',
    owner_topic: null,
    source: 'test',
    released_at: null,
  } as OrphanLedgerRecord,
];

/** The sweep defers anything edited inside the 15-min RECENT_MS window, so a
 *  planted edit must carry an mtime older than that to reach attribution. */
function backdate(file: string): void {
  const old = new Date(Date.now() - 16 * 60_000);
  utimesSync(file, old, old);
}

beforeEach(async () => {
  base = realpathSync.native(mkdtempSync(join(tmpdir(), 'pa-sweep-2root-')));
  home = await createTempPaHome();
  F = await frameworkRoot(__filename);
  P = join(base, 'profile');
  mkdirSync(P, { recursive: true });
  git(P, ['init', '-q']);
  git(P, ['config', 'user.email', 'pa-test@example.com']);
  git(P, ['config', 'user.name', 'pa test']);
  git(P, ['config', 'commit.gpgsign', 'false']);
  writeFileSync(
    join(P, 'pa-profile.json'),
    JSON.stringify({ kind: 'profile', contract: 1, profile: 'personal', backlog_prefix: 'AI' }),
  );
  // P baseline: a tracked, clean managed path.
  writeFileSync(join(P, 'CLAUDE.md'), '# profile brain\n', 'utf8');
  git(P, ['add', '-A']);
  git(P, ['commit', '-q', '-m', 'baseline']);
  fHeadBefore = git(F, ['rev-parse', 'HEAD']).trim();
});

afterEach(async () => {
  await cleanup(home);
  await rmSync(base, { recursive: true, force: true });
});

describe('brain-sweep two-root (WP-A SET)', () => {
  it('commits a dirty managed P path IN P with the qualified result path, leaving F untouched', async () => {
    writeFileSync(join(P, 'CLAUDE.md'), '# profile brain — edited\n', 'utf8');
    backdate(join(P, 'CLAUDE.md'));
    await withRootsEnv({ PA_PROFILE_ROOT: P }, async () => {
      const result = await runBrainSweep({
        notifyFn: async () => {},
        readLedgerFn: async () => dispatchClose(['CLAUDE.md']),
      });

      assert.ok(
        result.committed.some((g) => g.paths.includes('profile::CLAUDE.md')),
        `expected the qualified P path in committed: ${JSON.stringify(result.committed)}`,
      );
      assert.equal(result.deferred.length, 0, `unexpected deferrals: ${JSON.stringify(result.deferred)}`);

      // The commit landed in P's history under the attributed label, and the
      // git operations used the repo-relative bare path (no 'profile::'
      // pathspec ever reached git).
      const pLog = git(P, ['log', '-1', '--name-only', '--format=%s%x09%an']);
      assert.ok(pLog.includes('two-root-test'), `label missing from P log: ${pLog}`);
      assert.ok(pLog.includes('CLAUDE.md'), `P log missing the file: ${pLog}`);
      assert.ok(!pLog.includes('profile::'), `qualified path leaked into git ops: ${pLog}`);
      const pStatus = git(P, ['status', '--porcelain']).trim();
      assert.equal(pStatus, '', 'P working tree should be clean after the sweep commit');

      // F (the real framework worktree) is untouched: same HEAD, clean.
      assert.equal(git(F, ['rev-parse', 'HEAD']).trim(), fHeadBefore, 'F HEAD moved — the sweep crossed repos');
    });
  });

  it('keeps the repoRootFn seam: a one-entry framework set sweeps only that root', async () => {
    writeFileSync(join(P, 'CLAUDE.md'), '# profile brain — edited\n', 'utf8');
    backdate(join(P, 'CLAUDE.md'));
    const result = await runBrainSweep({
      notifyFn: async () => {},
      readLedgerFn: async () => dispatchClose(['CLAUDE.md']),
      repoRootFn: async () => P,
    });
    // The legacy seam pins a one-entry framework set: bare paths, P commits.
    assert.ok(
      result.committed.some((g) => g.paths.includes('CLAUDE.md')),
      `expected the bare path under the legacy seam: ${JSON.stringify(result.committed)}`,
    );
    assert.ok(!result.committed.some((g) => g.paths.some((p) => p.startsWith('profile::'))));
  });
});
