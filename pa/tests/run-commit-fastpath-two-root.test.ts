import './test-env-guard.js';
import { describe, it, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { writeFile, mkdir, rm, mkdtemp } from 'fs/promises';
import { execFileSync } from 'child_process';
import { join, dirname, resolve as resolvePath } from 'path';
import { tmpdir } from 'os';
import { runCommitFastPath, runCommitFastPathSet } from '../src/commands/run.js';
import type { CommitFastPathDeps } from '../src/commands/run.js';
import type { RepoEntry } from '../src/lib/git-repo-set.js';

// PA-3 (2026-11-28): the commit fast path resolved every caller path against
// ONE root (the profile repo in two-root mode), so a bare framework path could
// never be committed through the sanctioned route. These E2E arms use real
// throwaway git repos over the REAL git executor; all PA_HOME-reading seams
// (drift, guard, budget, reservations, bus) are injected as inert fakes.

process.env.PA_NOTIFY_DISABLED = '1';

type SetDeps = CommitFastPathDeps & {
  repoSetFn?: () => Promise<RepoEntry[]>;
  repoRootFn?: () => Promise<string>;
};

const reposToRemove: string[] = [];

beforeEach(() => {
  reposToRemove.length = 0;
});

afterEach(async () => {
  for (const dir of reposToRemove) {
    try { await rm(dir, { recursive: true, force: true }); } catch { /* best effort */ }
  }
  reposToRemove.length = 0;
});

function git(cwd: string, ...args: string[]): string {
  return execFileSync('git', args, { cwd, encoding: 'utf8' });
}

async function initTempRepo(prefix: string, tracked: string[] = []): Promise<string> {
  const repo = await mkdtemp(join(tmpdir(), prefix));
  reposToRemove.push(repo);
  git(repo, 'init');
  git(repo, 'config', 'user.email', 'test@pa.local');
  git(repo, 'config', 'user.name', 'pa test');
  const files = ['base.txt', ...tracked];
  for (const f of files) {
    await mkdir(dirname(join(repo, f)), { recursive: true });
    await writeFile(join(repo, f), 'base\n', 'utf8');
  }
  git(repo, 'add', '--', ...files);
  git(repo, 'commit', '-m', 'base');
  return repo;
}

/** The real git executor, shaped as CommitFastPathDeps.runGitFn. */
function realRunGit(cwd: string, args: string[]): Promise<{ code: number | null; stdout: string; stderr: string }> {
  try {
    return Promise.resolve({ code: 0, stdout: execFileSync('git', args, { cwd, encoding: 'utf8' }), stderr: '' });
  } catch (err: any) {
    return Promise.resolve({
      code: typeof err.status === 'number' ? err.status : 1,
      stdout: typeof err.stdout === 'string' ? err.stdout : '',
      stderr: typeof err.stderr === 'string' ? err.stderr : String(err),
    });
  }
}

function baseDeps(): SetDeps {
  return {
    detectDriftFn: async () => [],
    gitGuardFn: async () => ({ allowed: true, reason: 'ok' }),
    budgetedDocFilesFn: () => [],
    docBudgetFailuresFn: () => [],
    runGitFn: realRunGit,
    session: 'a1-session',
    fromAddress: 'me@repo#1',
    refId: 's-a1test000000',
  };
}

function setOf(F: string, P: string): SetDeps {
  return { ...baseDeps(), repoSetFn: async () => [{ id: 'framework', root: F }, { id: 'profile', root: P }] };
}

function staging(cwd: string): string {
  return git(cwd, 'diff', '--cached', '--name-only').trim();
}

describe('runCommitFastPathSet — two-root PA-3 regression', () => {
  it('T1: a bare framework path commits in F, P untouched, no false idempotent landing', async () => {
    const F = await initTempRepo('pa-a1-framework-', ['pa/src/x.ts']);
    const P = await initTempRepo('pa-a1-profile-');
    await writeFile(join(F, 'pa/src/x.ts'), 'export const x = 2;\n', 'utf8');
    const fBefore = git(F, 'rev-parse', 'HEAD').trim();
    const pBefore = git(P, 'rev-parse', 'HEAD').trim();

    const r = await runCommitFastPathSet(['pa/src/x.ts'], P, setOf(F, P));

    assert.strictEqual(r.success, true, `output: ${r.output ?? r.error}`);
    const fHead = git(F, 'rev-parse', 'HEAD').trim();
    assert.notStrictEqual(fHead, fBefore, 'F advanced');
    assert.strictEqual(git(F, 'log', '-1', '--format=%H', '--', 'pa/src/x.ts').trim(), fHead, 'F pathspec tip is HEAD');
    assert.strictEqual(git(P, 'rev-parse', 'HEAD').trim(), pBefore, 'P untouched');
    assert.doesNotMatch(r.output, /idempotent landing/);
    assert.match(r.output, /=== framework repo:/);
  });

  it('T2: mixed framework + profile:: paths land in their own repos under one ref', async () => {
    const F = await initTempRepo('pa-a1-mixed-f-', ['pa/src/x.ts']);
    const P = await initTempRepo('pa-a1-mixed-p-', ['backlog/y.md']);
    await writeFile(join(F, 'pa/src/x.ts'), 'export const x = 2;\n', 'utf8');
    await writeFile(join(P, 'backlog/y.md'), 'profile change\n', 'utf8');

    const r = await runCommitFastPathSet(['pa/src/x.ts', 'profile::backlog/y.md'], P, setOf(F, P));

    assert.strictEqual(r.success, true, `output: ${r.output ?? r.error}`);
    assert.strictEqual(git(F, 'log', '-1', '--format=%H', '--', 'pa/src/x.ts').trim(), git(F, 'rev-parse', 'HEAD').trim());
    assert.strictEqual(git(P, 'log', '-1', '--format=%H', '--', 'backlog/y.md').trim(), git(P, 'rev-parse', 'HEAD').trim());
    assert.match(r.output, /=== framework repo:/);
    assert.match(r.output, /=== profile repo:/);
    assert.strictEqual((r.output.match(/_Ref:/g) ?? []).length, 1, 'exactly one _Ref line');
  });

  it('T3: single mode is byte-identical to calling runCommitFastPath directly', async () => {
    const root = 'C:/repo';
    const fakeDeps: CommitFastPathDeps = {
      detectDriftFn: async () => [],
      gitGuardFn: async () => ({ allowed: true, reason: 'ok' }),
      budgetedDocFilesFn: () => [],
      runGitFn: async (_cwd, args) => ({
        code: 0,
        stdout: args[0] === 'rev-parse' || args[0] === 'log' ? 'abc123def456abc123def456abc123def456abcd\n' : '',
        stderr: '',
      }),
      session: 'a1-session',
      fromAddress: 'me@repo#1',
      refId: 's-a1test000000',
    };
    const setResult = await runCommitFastPathSet(['a.txt'], root, { ...fakeDeps, repoRootFn: async () => root });
    const direct = await runCommitFastPath(['a.txt'], root, fakeDeps);
    assert.deepStrictEqual(
      { success: setResult.success, exitCode: setResult.exitCode, output: setResult.output },
      { success: direct.success, exitCode: direct.exitCode, output: direct.output },
    );
  });

  it('T4: single mode refuses a profile:: path, naming it, with nothing staged', async () => {
    const F = await initTempRepo('pa-a1-single-f-');
    const r = await runCommitFastPathSet(['profile::backlog/y.md'], F, {
      ...baseDeps(),
      repoRootFn: async () => F,
    });
    assert.strictEqual(r.success, false);
    assert.strictEqual(r.exitCode, 2);
    assert.match(r.output, /backlog\/y\.md/);
    assert.strictEqual(staging(F), '');
  });

  it('T5: a bare path that exists only in the profile tree refuses, hinting profile::', async () => {
    const F = await initTempRepo('pa-a1-onlyp-f-');
    const P = await initTempRepo('pa-a1-onlyp-p-', ['backlog/y.md']);
    await writeFile(join(P, 'backlog/y.md'), 'profile only\n', 'utf8');
    const fStaged = staging(F);
    const pStaged = staging(P);

    const r = await runCommitFastPathSet(['backlog/y.md'], P, setOf(F, P));

    assert.strictEqual(r.success, false);
    assert.strictEqual(r.exitCode, 2);
    assert.match(r.output, /profile::/);
    assert.strictEqual(staging(F), fStaged, 'F not staged');
    assert.strictEqual(staging(P), pStaged, 'P not staged');
  });

  it('T6: one failing group does not hide the other group\'s real result', async () => {
    const F = await initTempRepo('pa-a1-fail-f-', ['pa/src/x.ts']);
    const P = await initTempRepo('pa-a1-fail-p-', ['backlog/y.md']);
    await writeFile(join(F, 'pa/src/x.ts'), 'export const x = 2;\n', 'utf8');
    await writeFile(join(P, 'backlog/y.md'), 'profile change\n', 'utf8');
    const pBefore = git(P, 'rev-parse', 'HEAD').trim();
    const pRoot = resolvePath(P).toLowerCase();
    const deps: SetDeps = {
      ...setOf(F, P),
      runGitFn: async (cwd, args) => {
        if (resolvePath(cwd).toLowerCase() === pRoot && args[0] === 'add') {
          return { code: 128, stdout: '', stderr: 'fatal: simulated profile add failure' };
        }
        return realRunGit(cwd, args);
      },
    };

    const r = await runCommitFastPathSet(['pa/src/x.ts', 'profile::backlog/y.md'], P, deps);

    assert.strictEqual(r.success, false);
    assert.match(r.error ?? '', /simulated profile add failure/);
    assert.match(r.output, /=== framework repo:/);
    assert.match(r.output, /✅ commit:/, 'the framework group\'s real verdict survives');
    assert.strictEqual(git(F, 'log', '-1', '--format=%H', '--', 'pa/src/x.ts').trim(), git(F, 'rev-parse', 'HEAD').trim());
    assert.strictEqual(git(P, 'rev-parse', 'HEAD').trim(), pBefore, 'the profile group did not commit');
    assert.match(r.output, /=== profile repo:/);
    assert.match(r.output, /simulated profile add failure/);
  });

  it('T7: a Windows absolute spelling under F routes to F even with legacyRoot = P', async () => {
    const F = await initTempRepo('pa-a1-abs-f-', ['pa/src/x.ts']);
    const P = await initTempRepo('pa-a1-abs-p-');
    await writeFile(join(F, 'pa/src/x.ts'), 'export const x = 2;\n', 'utf8');
    const pBefore = git(P, 'rev-parse', 'HEAD').trim();

    const r = await runCommitFastPathSet([join(F, 'pa/src/x.ts')], P, setOf(F, P));

    assert.strictEqual(r.success, true, `output: ${r.output ?? r.error}`);
    assert.strictEqual(git(F, 'log', '-1', '--format=%H', '--', 'pa/src/x.ts').trim(), git(F, 'rev-parse', 'HEAD').trim());
    assert.strictEqual(git(P, 'rev-parse', 'HEAD').trim(), pBefore);
    assert.match(r.output, /=== framework repo:/);
  });
});
