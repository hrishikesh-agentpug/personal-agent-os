import './test-env-guard.js';
import { describe, it, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { writeFile, readFile, mkdir, rm, mkdtemp } from 'fs/promises';
import { execFileSync } from 'child_process';
import { join } from 'path';
import { tmpdir } from 'os';
import { createTempPaHome, createTempConfig, createTempSkill, cleanup } from './helpers.js';
import {
  runCommand,
  runCommitFastPath,
  shouldUseCommitFastPath,
  stripLeadingDashDash,
  parseCommitFastPathArgs,
  hasStrictOutputVerdict,
  STRICT_OUTPUT_VERDICT_MARKERS,
  exitCodeForCommandResult,
} from '../src/commands/run.js';
import type { CommitFastPathDeps } from '../src/commands/run.js';
import type { ClaimBlock } from '../src/lib/git-guard.js';
import type { Reservation } from '../src/lib/reservations.js';
import { busQueuePath } from '../src/lib/bus-queue.js';
import { flushLog } from '../src/lib/log.js';

// AI-325 — the deterministic fast path for `pa run commit -- <files>`. When the
// caller names explicit paths, the commit skill's SKILL.md pipeline is purely
// mechanical (reconcile --check → claims gate → stage exactly the named paths
// → docs-lint when a budgeted doc is staged → pathspec commit → landed-verify)
// and runs with NO LLM worker. The LLM worker is kept ONLY for no-args survey
// mode. Composition contracts pinned here:
//  - strict_output (AI-323): every fast-path terminal emits a verdict marker,
//    so the gate passes honestly by construction; strip the marker and the
//    gate's own predicate goes red (can-fail proof).
//  - Claims split (2026-09-29 phase-3): foreign-claimed paths are deferred and
//    their holder notified on the bus; the remainder commits; all-blocked ends
//    in COMMIT-DEFERRED and handleSkillResult's AI-255 B1 downgrade records
//    exitCode 2 through the REAL handleSkillResult (E2E below).

process.env.PA_NOTIFY_DISABLED = '1';

let tempDir: string;

beforeEach(async () => {
  tempDir = await createTempPaHome();
});

afterEach(async () => {
  await flushLog();
  await cleanup(tempDir);
  delete process.env.PA_SESSION;
  delete process.env.PA_BUS_ADDRESS;
});

// ---------------------------------------------------------------------------
// Real-git helpers (E2E arms run the REAL producer: real git, real guard, real
// drift scan over a throwaway repo).
// ---------------------------------------------------------------------------

function git(cwd: string, ...args: string[]): string {
  return execFileSync('git', args, { cwd, encoding: 'utf8' });
}

async function initTempRepo(): Promise<string> {
  const repo = await mkdtemp(join(tmpdir(), 'pa-fastpath-repo-'));
  git(repo, 'init');
  git(repo, 'config', 'user.email', 'test@pa.local');
  git(repo, 'config', 'user.name', 'pa test');
  await writeFile(join(repo, 'base.txt'), 'base\n', 'utf8');
  git(repo, 'add', '--', 'base.txt');
  git(repo, 'commit', '-m', 'base');
  return repo;
}

async function rmRF(dir: string): Promise<void> {
  try { await rm(dir, { recursive: true, force: true }); } catch { /* best effort */ }
}

const COMMIT_SKILL_FRONTMATTER = (repoCwd: string) => [
  '---',
  'name: commit',
  'description: test fixture for the deterministic commit fast path',
  `cwd: ${repoCwd}`,
  'secrets:',
  '- TELEGRAM_BOT_TOKEN',
  'worker: agy',
  'timeout: 900',
  'exclusive_resource: git-workflow',
  'strict_output: true',
  '---',
  '',
  'Test body — the fast path never reads this prompt.',
  '',
].join('\n');

async function seedReservation(row: Record<string, unknown>): Promise<void> {
  const store = join(tempDir, 'reservations.json');
  let prior: Record<string, unknown> = {};
  try { prior = JSON.parse(await readFile(store, 'utf8')); } catch { /* fresh */ }
  const reservations = Array.isArray(prior.reservations) ? prior.reservations : [];
  await writeFile(store, JSON.stringify({ ...prior, reservations: [...reservations, row] }), 'utf8');
}

function foreignClaim(paths: string[], extra: Record<string, unknown> = {}): Record<string, unknown> {
  const now = Date.now();
  return {
    id: 'r-f0reign1',
    paths,
    session: 'other-session',
    note: 'foreign work in flight',
    claimedAt: new Date(now - 60_000).toISOString(),
    expiresAt: new Date(now + 3_600_000).toISOString(),
    ...extra,
  };
}

// ---------------------------------------------------------------------------
// Recorder deps — unit arms pin every IO arm so the SEQUENCE is assertable.
// ---------------------------------------------------------------------------

interface Recorder {
  deps: CommitFastPathDeps;
  calls: string[];
  gitArgs: string[][];
  busSends: Array<{ from: string; to: string; body: string }>;
}

/** A claimBlocks entry the way the real guard emits it — reservation is the
 *  narrow Pick (id/session/note/expiresAt), NO bus field; the holder's bus
 *  address resolves from the reservations store (readActiveFn in tests). */
function claimBlock(path: string): ClaimBlock {
  return {
    path,
    reservation: {
      id: 'r-1',
      session: 'other-session',
      note: 'wip',
      expiresAt: new Date(Date.now() + 3_600_000).toISOString(),
    },
  };
}

function holderRow(paths: string[], bus?: string): Reservation {
  const now = Date.now();
  return {
    id: 'r-hold1',
    paths,
    session: 'other-session',
    note: 'wip',
    claimedAt: new Date(now - 60_000).toISOString(),
    expiresAt: new Date(now + 3_600_000).toISOString(),
    ...(bus ? { bus } : {}),
  };
}

function makeRecorder(overrides: Partial<CommitFastPathDeps> = {}): Recorder {
  const calls: string[] = [];
  const gitArgs: string[][] = [];
  const busSends: Array<{ from: string; to: string; body: string }> = [];
  const deps: CommitFastPathDeps = {
    detectDriftFn: async () => { calls.push('drift'); return []; },
    gitGuardFn: async () => { calls.push('guard'); return { allowed: true, reason: 'ok' }; },
    budgetedDocFilesFn: () => { calls.push('budgeted'); return []; },
    docBudgetFailuresFn: () => { calls.push('doc-lint'); return []; },
    sendBusFn: async (input) => { calls.push('bus'); busSends.push(input); return { id: 'bus-1' }; },
    readActiveFn: async () => [],
    runGitFn: async (_cwd, args) => {
      gitArgs.push(args);
      calls.push(`git:${args[0]}`);
      if (args[0] === 'rev-parse') return { code: 0, stdout: 'abc123def456abc123def456abc123def456abcd\n', stderr: '' };
      if (args[0] === 'log') return { code: 0, stdout: 'abc123def456abc123def456abc123def456abcd\n', stderr: '' };
      return { code: 0, stdout: '', stderr: '' };
    },
    session: 'my-session',
    fromAddress: 'me@repo#1',
    refId: 's-test0000000',
    ...overrides,
  };
  return { deps, calls, gitArgs, busSends };
}

// ---------------------------------------------------------------------------

describe('shouldUseCommitFastPath', () => {
  it('commit + explicit paths → true', () => {
    assert.strictEqual(shouldUseCommitFastPath('commit', ['a.txt']), true);
  });

  it('F2: the documented wrapper form (leading -- artifact) → true', () => {
    assert.strictEqual(shouldUseCommitFastPath('commit', ['--', 'a.txt']), true);
  });

  it('F2: bare `--` (wrapper form, no files) → false — no-args LLM survey keeps it', () => {
    assert.strictEqual(shouldUseCommitFastPath('commit', ['--']), false);
  });

  it('no args (survey mode) → false — the LLM worker keeps that mode', () => {
    assert.strictEqual(shouldUseCommitFastPath('commit', []), false);
    assert.strictEqual(shouldUseCommitFastPath('commit', ['', '   ']), false);
  });

  it('other skill → false (push/push-public never fast-path)', () => {
    assert.strictEqual(shouldUseCommitFastPath('push', ['a.txt']), false);
    assert.strictEqual(shouldUseCommitFastPath('push-public', ['a.txt']), false);
  });
});

describe('runCommitFastPath — F1 normalization (verifier fix)', () => {
  it('the guard and the drift scan receive NORMALIZED repo-relative paths, never raw spellings', async () => {
    const repoRoot = 'C:/repo';
    const guardPathsSeen: string[][] = [];
    const { deps, gitArgs } = makeRecorder({
      gitGuardFn: async (_cwd, _session, paths) => { guardPathsSeen.push(paths); return { allowed: true, reason: 'ok' }; },
    });
    await runCommitFastPath(
      [join(repoRoot, 'docs', 'x.md'), 'src/../src/a.ts', './b.txt'],
      repoRoot,
      deps,
    );
    assert.deepStrictEqual(guardPathsSeen, [['docs/x.md', 'src/a.ts', 'b.txt']], 'the guard sees only normalized forms');
    const addArgs = gitArgs[0];
    assert.deepStrictEqual(addArgs, ['add', '--', 'docs/x.md', 'src/a.ts', 'b.txt'], 'staging consumes normalized forms');
    const commitPaths = gitArgs[1].slice(gitArgs[1].indexOf('--') + 1);
    assert.deepStrictEqual(commitPaths, ['docs/x.md', 'src/a.ts', 'b.txt'], 'the commit pathspec is normalized');
  });

  it('a spelling that escapes the repo refuses with exitCode 2, naming it, gating nothing', async () => {
    const { deps, calls, gitArgs } = makeRecorder();
    const result = await runCommitFastPath(['../outside.txt', 'a.txt'], 'C:/repo', deps);
    assert.strictEqual(result.success, false);
    assert.strictEqual(result.exitCode, 2);
    assert.match(result.output!, /⚠️ commit: refused/);
    assert.match(result.output!, /outside\.txt/);
    assert.deepStrictEqual(calls, [], 'nothing gated, nothing scanned — the run refused at normalization');
    assert.strictEqual(gitArgs.length, 0);
  });

  it('a repo-root-empty normalization (the root itself) refuses', async () => {
    const { deps, gitArgs } = makeRecorder();
    const result = await runCommitFastPath(['.'], 'C:/repo', deps);
    assert.strictEqual(result.success, false);
    assert.strictEqual(result.exitCode, 2);
    assert.strictEqual(gitArgs.length, 0);
  });

  it('the drift comparison keys on normalized forms — an absolute spelling of a drifted path blocks', async () => {
    const { deps, calls, gitArgs } = makeRecorder();
    deps.detectDriftFn = async () => {
      calls.push('drift');
      return [{
        path: 'docs/x.md', kind: 'reverted-to-ancestor',
        ancestorSha: 'a'.repeat(40), headSha: 'b'.repeat(40), blobSha: 'c'.repeat(40),
      }];
    };
    const result = await runCommitFastPath([join('C:/repo', 'docs', 'x.md')], 'C:/repo', deps);
    assert.strictEqual(result.success, false);
    assert.match(result.output!, /⚠️ commit: refused — 1 named path\(s\) reverted/);
    assert.strictEqual(gitArgs.length, 0);
  });

  it('F2 unit: a leading -- artifact is stripped before the pipeline; a SECOND -- stays a hard git error', async () => {
    const { deps, gitArgs } = makeRecorder();
    const result = await runCommitFastPath(stripLeadingDashDash(['--', 'a.txt']), 'C:/repo', deps);
    assert.strictEqual(result.success, true);
    assert.deepStrictEqual(gitArgs[0], ['add', '--', 'a.txt']);

    const second = makeRecorder();
    await runCommitFastPath(stripLeadingDashDash(['--', '--', 'a.txt']), 'C:/repo', second.deps);
    assert.deepStrictEqual(second.gitArgs[0], ['add', '--', '--', 'a.txt'], 'the second -- rides as a list element — real git refuses the pathspec loudly (exit 128)');
  });
});

describe('runCommitFastPath — mechanical pipeline sequence', () => {
  it('happy path: drift → guard → add → commit → rev-parse → log, exact args, never -A/-u', async () => {
    const { deps, calls, gitArgs } = makeRecorder();
    const result = await runCommitFastPath(['a.txt', 'dir/b.txt'], 'C:/repo', deps);

    assert.strictEqual(result.success, true);
    assert.deepStrictEqual(calls, ['drift', 'guard', 'git:add', 'budgeted', 'git:commit', 'git:rev-parse', 'git:log']);
    assert.deepStrictEqual(gitArgs[0], ['add', '--', 'a.txt', 'dir/b.txt']);
    const [commitCmd, subjectFlag, subject, bodyFlag, body, dashDash, ...paths] = gitArgs[1];
    assert.strictEqual(commitCmd, 'commit');
    assert.strictEqual(subjectFlag, '-m');
    assert.strictEqual(bodyFlag, '-m');
    assert.strictEqual(dashDash, '--');
    assert.deepStrictEqual(paths, ['a.txt', 'dir/b.txt']);
    assert.match(subject, /deterministic fast path/);
    assert.match(body, /_Ref: s-test0000000_/);
    // The standing safety rules: no -A, no -u, anywhere in any git argv.
    for (const args of gitArgs) {
      assert.ok(!args.includes('-A'), 'git add -A is forbidden');
      assert.ok(!args.includes('-u'), 'git add -u is forbidden');
    }
    assert.match(result.output!, /✅ commit: abc123def456abc123def456abc123def456abcd/);
    assert.match(result.output!, /local only, not pushed/);
    assert.match(result.output!, /committed: a\.txt/);
    assert.match(result.output!, /committed: dir\/b\.txt/);
    // The MESSAGE body (gitArgs[1][4], destructured above) lists each path too.
    assert.match(body, /- a\.txt/);
    assert.match(body, /- dir\/b\.txt/);
  });

  it('drift on a NAMED path refuses BEFORE the guard and any git call', async () => {
    const { deps, calls, gitArgs } = makeRecorder();
    deps.detectDriftFn = async () => {
      calls.push('drift');
      return [{
        path: 'a.txt', kind: 'reverted-to-ancestor',
        ancestorSha: 'a'.repeat(40), headSha: 'b'.repeat(40), blobSha: 'c'.repeat(40),
      }];
    };
    const result = await runCommitFastPath(['a.txt', 'other.txt'], 'C:/repo', deps);
    assert.strictEqual(result.success, false);
    assert.deepStrictEqual(calls, ['drift']);
    assert.strictEqual(gitArgs.length, 0);
    assert.match(result.output!, /⚠️ commit: refused/);
    assert.match(result.output!, /a\.txt/);
    assert.match(result.output!, /pa reconcile --restore/);
  });

  it('drift on an UNNAMED path is informational, never blocking', async () => {
    const { deps, calls } = makeRecorder();
    deps.detectDriftFn = async () => {
      calls.push('drift');
      return [{
        path: 'someone-else.txt', kind: 'reverted-to-ancestor',
        ancestorSha: 'a'.repeat(40), headSha: 'b'.repeat(40), blobSha: 'c'.repeat(40),
      }];
    };
    const result = await runCommitFastPath(['a.txt'], 'C:/repo', deps);
    assert.strictEqual(result.success, true);
    assert.deepStrictEqual(calls, ['drift', 'guard', 'git:add', 'budgeted', 'git:commit', 'git:rev-parse', 'git:log']);
    assert.match(result.output!, /drift \(not a named path, informational\): someone-else\.txt/);
  });

  it('a crashing drift scan fails loudly (never reads as clean)', async () => {
    const { deps, gitArgs } = makeRecorder({
      detectDriftFn: async () => { throw new Error('git status failed (exit 128)'); },
    });
    const result = await runCommitFastPath(['a.txt'], 'C:/repo', deps);
    assert.strictEqual(result.success, false);
    assert.match(result.output!, /⚠️ commit: reconcile --check failed: git status failed/);
    assert.strictEqual(gitArgs.length, 0);
  });

  it('guard refusal WITHOUT claimBlocks is fatal, no git runs', async () => {
    const { deps, calls } = makeRecorder({
      gitGuardFn: async () => ({ allowed: false, reason: 'not inside a git work tree (C:/nope)' }),
    });
    const result = await runCommitFastPath(['a.txt'], 'C:/repo', deps);
    assert.strictEqual(result.success, false);
    assert.match(result.output!, /⚠️ commit: git-guard refused — not inside a git work tree/);
    assert.ok(!calls.includes('git:add'));
  });

  it('guard-error (mis-resolution) is fatal even with an empty claimBlocks', async () => {
    const { deps, calls } = makeRecorder({
      gitGuardFn: async () => ({ allowed: false, reason: 'guard-error: could not resolve the repo root', kind: 'guard-error' }),
    });
    const result = await runCommitFastPath(['a.txt'], 'C:/repo', deps);
    assert.strictEqual(result.success, false);
    assert.ok(!calls.includes('git:add'));
  });
});

describe('runCommitFastPath — claims-split composition (2026-09-29 semantics)', () => {
  it('partial split: remainder commits, deferred path reported, holder notified on the bus', async () => {
    const { deps, gitArgs, busSends } = makeRecorder({
      gitGuardFn: async () => ({
        allowed: false,
        reason: 'claims gate',
        claimBlocks: [claimBlock('b.txt')],
      }),
      readActiveFn: async () => [holderRow(['b.txt'], 'owner@x#1')],
    });
    const result = await runCommitFastPath(['a.txt', 'b.txt'], 'C:/repo', deps);

    assert.strictEqual(result.success, true);
    const paths = gitArgs[1].slice(gitArgs[1].indexOf('--') + 1);
    assert.deepStrictEqual(paths, ['a.txt'], 'only the unclaimed remainder is committed');
    assert.match(result.output!, /✅ commit: /);
    assert.match(result.output!, /deferred \(foreign claim, holder other-session — notified on the bus\): b\.txt/);
    assert.strictEqual(busSends.length, 1);
    assert.strictEqual(busSends[0].to, 'owner@x#1');
    assert.strictEqual(busSends[0].from, 'me@repo#1');
    assert.match(busSends[0].body, /b\.txt/);
  });

  it('all paths blocked → success:true carrying COMMIT-DEFERRED (handleSkillResult owns the exit-2 downgrade), no git', async () => {
    const { deps, gitArgs } = makeRecorder({
      gitGuardFn: async () => ({
        allowed: false,
        reason: 'claims gate',
        claimBlocks: [claimBlock('a.txt'), claimBlock('b.txt')],
      }),
    });
    const result = await runCommitFastPath(['a.txt', 'b.txt'], 'C:/repo', deps);
    assert.strictEqual(result.success, true, 'deliberate: the deferred downgrade runs in handleSkillResult');
    assert.match(result.output!, /^COMMIT-DEFERRED: all 2 named path\(s\) are under foreign active claims/m);
    assert.strictEqual(gitArgs.length, 0, 'nothing is staged or committed');
  });

  it('blocked path with no holder bus address → skipped notify, noted, commit proceeds', async () => {
    const { deps, busSends } = makeRecorder({
      gitGuardFn: async () => ({ allowed: false, reason: 'claims gate', claimBlocks: [claimBlock('b.txt')] }),
      readActiveFn: async () => [holderRow(['b.txt'])],
    });
    const result = await runCommitFastPath(['a.txt', 'b.txt'], 'C:/repo', deps);
    assert.strictEqual(result.success, true);
    assert.strictEqual(busSends.length, 0);
    assert.match(result.output!, /no bus address, not notified/);
  });

  it('a failing bus notify never fails the commit', async () => {
    const { deps } = makeRecorder({
      gitGuardFn: async () => ({ allowed: false, reason: 'claims gate', claimBlocks: [claimBlock('b.txt')] }),
      readActiveFn: async () => [holderRow(['b.txt'], 'owner@x#1')],
      sendBusFn: async () => { throw new Error('bus down'); },
    });
    const result = await runCommitFastPath(['a.txt', 'b.txt'], 'C:/repo', deps);
    assert.strictEqual(result.success, true);
    assert.match(result.output!, /bus notify failed: bus down/);
  });
});

describe('runCommitFastPath — docs-lint, git failure, and verdict composition', () => {
  it('docs-lint runs ONLY when a budgeted doc is staged; a failure aborts before commit (paths stay staged)', async () => {
    const lintedOnly: string[][] = [];
    const { deps, calls } = makeRecorder({
      budgetedDocFilesFn: () => ['docs/guide.md', 'CLAUDE.md'],
      docBudgetFailuresFn: (_root, only) => {
        lintedOnly.push(only);
        return [{ file: 'docs/guide.md', chars: 20_000, budget: 16_000, message: 'docs/guide.md is 20,000 chars, over its 16,000-char budget' }];
      },
    });
    const result = await runCommitFastPath(['src/a.ts', 'docs/guide.md'], 'C:/repo', deps);
    assert.strictEqual(result.success, false);
    assert.ok(calls.includes('git:add'), 'staging DID happen');
    assert.ok(!calls.includes('git:commit'), 'a budget failure must abort before the commit');
    assert.deepStrictEqual(lintedOnly, [['docs/guide.md']], 'lint receives only the budgeted intersection');
    assert.match(result.output!, /over its 16,000-char budget/);
    assert.match(result.output!, /paths remain STAGED/);
  });

  it('no budgeted overlap → docs-lint never runs', async () => {
    const { deps, calls } = makeRecorder({
      budgetedDocFilesFn: () => ['CLAUDE.md'],
    });
    await runCommitFastPath(['src/a.ts'], 'C:/repo', deps);
    assert.ok(!calls.includes('doc-lint'));
  });

  it('git add failure → loud failure with git stderr, no commit', async () => {
    const { deps, calls } = makeRecorder({
      runGitFn: async (_cwd, args) => {
        if (args[0] === 'add') return { code: 128, stdout: '', stderr: "fatal: pathspec 'a.txt' did not match any files" };
        if (args[0] === 'rev-parse') return { code: 0, stdout: 'abc\n', stderr: '' };
        return { code: 0, stdout: 'abc\n', stderr: '' };
      },
    });
    const result = await runCommitFastPath(['a.txt'], 'C:/repo', deps);
    assert.strictEqual(result.success, false);
    assert.match(result.error!, /did not match any files/);
    assert.ok(!calls.includes('git:commit'));
  });

  it('git commit failure → loud failure with the verbatim error text', async () => {
    const { deps } = makeRecorder({
      runGitFn: async (_cwd, args) => {
        if (args[0] === 'commit') return { code: 1, stdout: '', stderr: 'error: pre-commit hook failed' };
        // AI-436: the recorder's DEFAULT status arm returns empty, which the
        // landed-verify now reads as "already at HEAD". This test pins a REAL
        // failure, so the fake reports the path still dirty.
        if (args[0] === 'status') return { code: 0, stdout: ' M a.txt\n', stderr: '' };
        if (args[0] === 'rev-parse') return { code: 0, stdout: 'abc\n', stderr: '' };
        return { code: 0, stdout: 'abc\n', stderr: '' };
      },
    });
    const result = await runCommitFastPath(['a.txt'], 'C:/repo', deps);
    assert.strictEqual(result.success, false);
    assert.match(result.output!, /pre-commit hook failed/);
  });

  it('git commit exit 1 with "nothing to commit" → ℹ️ info verdict, recorded success', async () => {
    const { deps } = makeRecorder({
      runGitFn: async (_cwd, args) => {
        if (args[0] === 'commit') return { code: 1, stdout: 'nothing to commit, working tree clean', stderr: '' };
        if (args[0] === 'rev-parse') return { code: 0, stdout: 'abc\n', stderr: '' };
        return { code: 0, stdout: 'abc\n', stderr: '' };
      },
    });
    const result = await runCommitFastPath(['a.txt'], 'C:/repo', deps);
    assert.strictEqual(result.success, true);
    assert.match(result.output!, /ℹ️ commit: nothing to commit/);
  });

  it('AI-436 T1 CAN-FAIL: commit exit 1 with git\'s "Changes not staged for commit" shape over FOREIGN files, named paths clean at HEAD → idempotent-landing success', async () => {
    const seen: string[][] = [];
    const { deps } = makeRecorder({
      runGitFn: async (_cwd, args) => {
        seen.push(args);
        if (args[0] === 'commit') {
          return {
            code: 1,
            stdout: 'On branch main\nChanges not staged for commit:\n  modified: other-session.txt\n\nno changes added to commit\n',
            stderr: '',
          };
        }
        if (args[0] === 'status') return { code: 0, stdout: '', stderr: '' };
        if (args[0] === 'rev-parse') return { code: 0, stdout: 'abc123def456abc123def456abc123def456abcd\n', stderr: '' };
        return { code: 0, stdout: '', stderr: '' };
      },
    });
    const result = await runCommitFastPath(['a.txt'], 'C:/repo', deps);
    assert.strictEqual(result.success, true, `output: ${result.output ?? result.error}`);
    assert.strictEqual(result.exitCode, 0);
    assert.match(result.output!, /idempotent landing/);
    assert.match(result.output!, /already at HEAD \(abc123def456\)/);
    assert.match(result.output!, /_Ref: s-test0000000_/);
    const statusArgs = seen.find((a) => a[0] === 'status');
    assert.ok(statusArgs, 'the landed check consulted git status BY CONTENT, not the message text');
    assert.deepStrictEqual(statusArgs, ['status', '--porcelain', '--', 'a.txt'], 'the content check is scoped to the remaining paths');
  });

  it('AI-436 T2 (can-fail guard for T1): the same commit failure with a named path STILL dirty stays a failure', async () => {
    const { deps } = makeRecorder({
      runGitFn: async (_cwd, args) => {
        if (args[0] === 'commit') {
          return {
            code: 1,
            stdout: 'On branch main\nChanges not staged for commit:\n  modified: a.txt\n\nno changes added to commit\n',
            stderr: '',
          };
        }
        if (args[0] === 'status') return { code: 0, stdout: ' M a.txt\n', stderr: '' };
        return { code: 0, stdout: '', stderr: '' };
      },
    });
    const result = await runCommitFastPath(['a.txt'], 'C:/repo', deps);
    assert.strictEqual(result.success, false, 'a real failure stays a failure');
    assert.strictEqual(result.exitCode, 1);
    assert.match(result.output!, /git commit failed/);
  });

  it('landed-verify mismatch (pathspec log tip != HEAD) → loud failure', async () => {
    const { deps } = makeRecorder({
      runGitFn: async (_cwd, args) => {
        if (args[0] === 'rev-parse') return { code: 0, stdout: '1111111111111111111111111111111111111111\n', stderr: '' };
        if (args[0] === 'log') return { code: 0, stdout: '2222222222222222222222222222222222222222\n', stderr: '' };
        return { code: 0, stdout: '', stderr: '' };
      },
    });
    const result = await runCommitFastPath(['a.txt'], 'C:/repo', deps);
    assert.strictEqual(result.success, false);
    assert.match(result.output!, /post-commit verification FAILED/);
  });

  it('STRICT-OUTPUT COMPOSITION: every success-shaped terminal carries a verdict marker', async () => {
    const outputs: string[] = [];
    const happy = makeRecorder();
    outputs.push((await runCommitFastPath(['a.txt'], 'C:/repo', happy.deps)).output!);

    const info = makeRecorder({
      runGitFn: async (_cwd, args) => {
        if (args[0] === 'commit') return { code: 1, stdout: 'nothing to commit, working tree clean', stderr: '' };
        if (args[0] === 'rev-parse') return { code: 0, stdout: 'abc\n', stderr: '' };
        return { code: 0, stdout: 'abc\n', stderr: '' };
      },
    });
    outputs.push((await runCommitFastPath(['a.txt'], 'C:/repo', info.deps)).output!);

    const allBlocked = makeRecorder({
      gitGuardFn: async () => ({ allowed: false, reason: 'claims gate', claimBlocks: [claimBlock('a.txt')] }),
    });
    outputs.push((await runCommitFastPath(['a.txt'], 'C:/repo', allBlocked.deps)).output!);

    for (const out of outputs) {
      assert.ok(
        STRICT_OUTPUT_VERDICT_MARKERS.some((m) => out.includes(m)),
        `fast-path terminal must carry a verdict marker, got: ${out.slice(0, 120)}`,
      );
    }
  });

  it('CAN-FAIL: strip the ✅ verdict from a success output and the strict gate predicate goes red', async () => {
    const { deps } = makeRecorder();
    const result = await runCommitFastPath(['a.txt'], 'C:/repo', deps);
    assert.strictEqual(result.success, true);
    assert.ok(hasStrictOutputVerdict(result.output), 'the real output satisfies the gate honestly');
    const stripped = result.output!.replace(/✅ commit:[^\n]*\n/, '').replace(/✅[^\n]*/g, '');
    assert.strictEqual(hasStrictOutputVerdict(stripped), false, 'without the verdict emission the AI-323 gate must fail this run');
  });
});

describe('runCommitFastPath — caller-supplied subject (--message)', () => {
  it('a supplied subject rides verbatim as the git subject — never prefixed or decorated; ref-id stays in the body', async () => {
    const { deps, gitArgs } = makeRecorder({ subject: 'wave 14: land transcription resilience' });
    const result = await runCommitFastPath(['a.txt'], 'C:/repo', deps);
    assert.strictEqual(result.success, true);
    assert.strictEqual(gitArgs[1][2], 'wave 14: land transcription resilience', 'the caller text is the subject verbatim');
    assert.doesNotMatch(gitArgs[1][2], /deterministic fast path/);
    assert.match(gitArgs[1][4], /_Ref: s-test0000000_/, 'the ref-id stays in the body');
    assert.doesNotMatch(gitArgs[1][2], /_Ref:/, 'the ref-id never enters the subject');
  });

  it('absent subject → the deterministic default (regression guard)', async () => {
    const { deps, gitArgs } = makeRecorder();
    await runCommitFastPath(['a.txt'], 'C:/repo', deps);
    assert.strictEqual(gitArgs[1][2], 'commit: 1 caller-named path(s) (deterministic fast path)');
  });

  it('blank/whitespace-only subject falls back to the deterministic default', async () => {
    for (const blank of ['   ', '', '\t ']) {
      const { deps, gitArgs } = makeRecorder({ subject: blank });
      await runCommitFastPath(['a.txt'], 'C:/repo', deps);
      assert.strictEqual(gitArgs[1][2], 'commit: 1 caller-named path(s) (deterministic fast path)',
        `subject ${JSON.stringify(blank)} must fall back to the default`);
    }
  });

  it('a supplied subject with surrounding whitespace is trimmed, then used verbatim', async () => {
    const { deps, gitArgs } = makeRecorder({ subject: '  spaced subject  ' });
    await runCommitFastPath(['a.txt'], 'C:/repo', deps);
    assert.strictEqual(gitArgs[1][2], 'spaced subject');
  });
});

describe('parseCommitFastPathArgs — call-site flag extraction', () => {
  it('--message <text> and -m <text> are removed WITH their value; remaining paths keep order', () => {
    assert.deepStrictEqual(parseCommitFastPathArgs(['a.txt', '--message', 'fix the thing', 'b.txt']),
      { paths: ['a.txt', 'b.txt'], subject: 'fix the thing' });
    assert.deepStrictEqual(parseCommitFastPathArgs(['-m', 'another', 'c.txt']),
      { paths: ['c.txt'], subject: 'another' });
  });

  it('--message=<text> and -m=<text> forms extract the subject', () => {
    assert.deepStrictEqual(parseCommitFastPathArgs(['--message=eq form', 'a.txt']),
      { paths: ['a.txt'], subject: 'eq form' });
    assert.deepStrictEqual(parseCommitFastPathArgs(['-m=short eq', 'a.txt']),
      { paths: ['a.txt'], subject: 'short eq' });
  });

  it('--message with NO value fails loudly — never a silent default (can-fail)', () => {
    const r = parseCommitFastPathArgs(['a.txt', '--message']);
    assert.ok(r.error, 'must carry an error');
    assert.match(r.error!, /--message requires a value/);
  });

  it('--message=<empty> and -m<blank> fail loudly too — an empty subject is no usable value', () => {
    assert.match(parseCommitFastPathArgs(['--message=']).error!, /--message requires a value/);
    assert.match(parseCommitFastPathArgs(['-m', '   ']).error!, /-m requires a value/);
    assert.match(parseCommitFastPathArgs(['-m= ']).error!, /-m requires a value/);
  });

  it('-- keeps its escape semantics: flags after it are paths, not parsed', () => {
    const r = parseCommitFastPathArgs(['--message', 'subj', '--', 'f.txt']);
    assert.deepStrictEqual(r, { paths: ['--', 'f.txt'], subject: 'subj' },
      'the leading -- survives into the path list for stripLeadingDashDash');
    const literal = parseCommitFastPathArgs(['--', '-m', 'f.txt']);
    assert.deepStrictEqual(literal.paths, ['--', '-m', 'f.txt']);
    assert.strictEqual(literal.subject, undefined, 'a flag-shaped token past -- stays a path');
  });

  it('no flag present → subject absent, paths verbatim', () => {
    const r = parseCommitFastPathArgs(['a.txt', 'dir/b.txt']);
    assert.deepStrictEqual(r.paths, ['a.txt', 'dir/b.txt']);
    assert.strictEqual(r.subject, undefined);
    assert.strictEqual(r.error, undefined);
  });
});

// ---------------------------------------------------------------------------
// E2E through runCommand — the REAL consumer over REAL producer output: real
// git repo, real claims gate (temp PA_HOME), real exclusive-resource lock, real
// handleSkillResult (strict_output + COMMIT-DEFERRED downgrade + writeLog).
// ---------------------------------------------------------------------------

describe('runCommand E2E — fast path over a real git repo', () => {
  let repo: string;

  beforeEach(async () => {
    repo = await initTempRepo();
    await createTempConfig(tempDir, []);
    await createTempSkill(tempDir, 'commit', COMMIT_SKILL_FRONTMATTER(repo));
    process.env.PA_SESSION = 'e2e-fastpath';
    process.env.PA_BUS_ADDRESS = 'me@repo#1';
  });

  afterEach(async () => {
    await rmRF(repo);
  });

  it('happy path: names a dirty file → commits it mechanically, verdict carries the landed sha', async () => {
    await writeFile(join(repo, 'feature.ts'), 'export const x = 1;\n', 'utf8');
    const result = await runCommand('commit', ['feature.ts']);

    assert.strictEqual(result.success, true, `output: ${result.output ?? result.error}`);
    assert.match(result.output!, /✅ commit: ([0-9a-f]{40})/);
    const sha = /✅ commit: ([0-9a-f]{40})/.exec(result.output!)![1];
    assert.strictEqual(git(repo, 'rev-parse', 'HEAD').trim(), sha, 'the verdict names the REAL landed HEAD');
    assert.strictEqual(git(repo, 'log', '-1', '--format=%H', '--', 'feature.ts').trim(), sha);
    assert.strictEqual(git(repo, 'status', '--porcelain', '--', 'feature.ts').trim(), '', 'feature.ts is committed');
    // The old LLM-era costs are gone: no worker ran, so the worker label is the fast path's own.
    assert.match(result.output!, /local only, not pushed/);
  });

  it('claims split E2E: foreign-claimed path deferred (holder notified), remainder commits', async () => {
    await writeFile(join(repo, 'mine.ts'), 'a\n', 'utf8');
    await writeFile(join(repo, 'theirs.ts'), 'b\n', 'utf8');
    await seedReservation(foreignClaim(['theirs.ts'], { bus: 'owner@x#1' }));

    const result = await runCommand('commit', ['mine.ts', 'theirs.ts']);

    assert.strictEqual(result.success, true, `output: ${result.output ?? result.error}`);
    assert.match(result.output!, /✅ commit: /);
    assert.match(result.output!, /theirs\.ts/);
    assert.strictEqual(git(repo, 'status', '--porcelain', '--', 'mine.ts').trim(), '', 'mine.ts committed');
    assert.notStrictEqual(git(repo, 'status', '--porcelain', '--', 'theirs.ts').trim(), '', 'theirs.ts NOT committed');
    const queueFile = busQueuePath('owner@x#1');
    const queue = await readFile(queueFile, 'utf8');
    assert.match(queue, /theirs\.ts/, 'the holder was notified on the bus');
  });

  it('all-blocked E2E: COMMIT-DEFERRED through the REAL handleSkillResult → success:false, exitCode 2', async () => {
    await writeFile(join(repo, 'theirs.ts'), 'b\n', 'utf8');
    await seedReservation(foreignClaim(['theirs.ts']));

    const result = await runCommand('commit', ['theirs.ts']);

    assert.strictEqual(result.success, false, 'the AI-255 B1 downgrade must have fired');
    assert.strictEqual(exitCodeForCommandResult(result), 2);
    assert.match(result.output!, /COMMIT-DEFERRED: all 1 named path\(s\) are under foreign active claims/);
    assert.notStrictEqual(git(repo, 'status', '--porcelain', '--', 'theirs.ts').trim(), '', 'theirs.ts was never committed');
  });

  it('F1 CAN-FAIL (verifier): ABSOLUTE-spelled foreign-claimed path must NOT commit — exit 2, nothing landed', async () => {
    await mkdir(join(repo, 'docs'), { recursive: true });
    await writeFile(join(repo, 'docs', 'x.md'), 'claimed content\n', 'utf8');
    await seedReservation(foreignClaim(['docs/x.md']));
    const headBefore = git(repo, 'rev-parse', 'HEAD').trim();

    // The bypass spelling: absolute. Must normalize to docs/x.md BEFORE the
    // claims gate, or git-guard's normalizeTarget nulls it and the commit
    // sails through ungated (proven live by the verifier pre-fix).
    const result = await runCommand('commit', [join(repo, 'docs', 'x.md')]);

    assert.strictEqual(result.success, false, 'a foreign-claimed path must never read as success');
    assert.strictEqual(exitCodeForCommandResult(result), 2);
    assert.match(result.output!, /docs\/x\.md/, 'the refusal names the path');
    assert.strictEqual(git(repo, 'rev-parse', 'HEAD').trim(), headBefore, 'NO commit landed');
  });

  it('F1 CAN-FAIL (verifier): ..-spelled foreign-claimed path normalizes and is deferred, never committed', async () => {
    await mkdir(join(repo, 'docs'), { recursive: true });
    await writeFile(join(repo, 'docs', 'x.md'), 'claimed content\n', 'utf8');
    await seedReservation(foreignClaim(['docs/x.md']));
    const headBefore = git(repo, 'rev-parse', 'HEAD').trim();

    const result = await runCommand('commit', ['docs/../docs/x.md']);

    assert.strictEqual(result.success, false);
    assert.strictEqual(exitCodeForCommandResult(result), 2);
    assert.match(result.output!, /docs\/x\.md/);
    assert.strictEqual(git(repo, 'rev-parse', 'HEAD').trim(), headBefore, 'NO commit landed');
  });

  it('F1: a spelling that escapes the repo refuses loudly (exit 2), stages nothing', async () => {
    const outside = await mkdtemp(join(tmpdir(), 'pa-fastpath-outside-'));
    try {
      const outsideFile = join(outside, 'secret.txt');
      await writeFile(outsideFile, 'outside\n', 'utf8');
      const headBefore = git(repo, 'rev-parse', 'HEAD').trim();

      const result = await runCommand('commit', [outsideFile]);

      assert.strictEqual(result.success, false);
      assert.strictEqual(exitCodeForCommandResult(result), 2);
      assert.match(result.output!, /secret\.txt/, 'the refusal names the offending spelling');
      assert.strictEqual(git(repo, 'rev-parse', 'HEAD').trim(), headBefore);
    } finally {
      await rmRF(outside);
    }
  });

  it('--message E2E: the caller subject lands as the real git commit subject', async () => {
    await writeFile(join(repo, 'named.ts'), 'export const m = 1;\n', 'utf8');
    const result = await runCommand('commit', ['named.ts', '--message', 'wave 14: land named commit']);
    assert.strictEqual(result.success, true, `output: ${result.output ?? result.error}`);
    assert.strictEqual(git(repo, 'log', '-1', '--format=%s').trim(), 'wave 14: land named commit',
      'the real landed commit carries the caller subject verbatim');
    assert.strictEqual(git(repo, 'status', '--porcelain', '--', 'named.ts').trim(), '', 'named.ts committed');
  });

  it('--message E2E CAN-FAIL: a trailing --message with no value fails loudly — NO commit lands', async () => {
    await writeFile(join(repo, 'named.ts'), 'export const m = 1;\n', 'utf8');
    const headBefore = git(repo, 'rev-parse', 'HEAD').trim();
    const result = await runCommand('commit', ['named.ts', '--message']);
    assert.strictEqual(result.success, false, 'a value-less --message must never silently commit');
    assert.match(result.output ?? result.error ?? '', /--message requires a value/);
    assert.strictEqual(git(repo, 'rev-parse', 'HEAD').trim(), headBefore, 'no commit landed');
    assert.notStrictEqual(git(repo, 'status', '--porcelain', '--', 'named.ts').trim(), '', 'named.ts untouched');
  });

  it('F2 CAN-FAIL (verifier): the documented wrapper form `pa run commit -- -- <files>` lands the file', async () => {
    // .claude/skills/commit/SKILL.md mandates the double-dash form; bin/pa.ts
    // slices after the FIRST --, so the fast path receives ['--', 'file'].
    await writeFile(join(repo, 'wrapper.ts'), 'export const w = 1;\n', 'utf8');
    const headBefore = git(repo, 'rev-parse', 'HEAD').trim();

    const result = await runCommand('commit', ['--', 'wrapper.ts']);

    assert.strictEqual(result.success, true, `output: ${result.output ?? result.error}`);
    assert.match(result.output!, /✅ commit: /);
    const sha = /✅ commit: ([0-9a-f]{40})/.exec(result.output!)![1];
    assert.notStrictEqual(git(repo, 'rev-parse', 'HEAD').trim(), headBefore, 'a commit landed');
    assert.strictEqual(git(repo, 'log', '-1', '--format=%H', '--', 'wrapper.ts').trim(), sha);
    assert.strictEqual(git(repo, 'status', '--porcelain', '--', 'wrapper.ts').trim(), '', 'wrapper.ts committed');
  });
});
