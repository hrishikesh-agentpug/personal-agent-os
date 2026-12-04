import { describe, it, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { readFile, mkdtemp, writeFile as writeFileAsync, utimes, rm } from 'fs/promises';
import { readFileSync } from 'fs';
import { join } from 'path';
import { tmpdir } from 'os';
import { spawn as spawnChild } from 'child_process';
import { createTempPaHome, createTempSkill, cleanup } from './helpers.js';
import {
  attemptCodeFix,
  isProtectedPath,
  isExistingTestFile,
  touchesGuardedDataPath,
  buildCodeFixBrief,
  GIT_WORKFLOW_RESOURCE,
  GIT_LOCK_WAIT_MS,
  isChurnPath,
  stashChurn,
  popChurn,
  testFailureExcerpt,
  parsePorcelainPaths,
  CODE_FIX_STARVED_DEDUP_KEY,
} from '../src/code-fixer.js';
import type { ExecFn, ExecResult, BlackboardLockClient } from '../src/code-fixer.js';
import { exclusiveLockKey } from '../src/commands/run.js';
import type { Reservation } from '../src/lib/reservations.js';
import { resolvePythonCommand, quoteForShell } from '../src/lib/python.js';
import { withBuildLock } from '../src/lib/build-lock.js';
import type { DraftProposal } from '../src/types.js';
import type { FailureRecord } from '../src/failure-analyzer.js';
import type { CheckResult } from '../src/commands/health.js';
import type { LiveOwner } from '../src/lib/observations.js';
import type { AuditRecord } from '../src/lib/improvement-audit.js';

let dir: string;

beforeEach(async () => {
  dir = await createTempPaHome();
});

afterEach(async () => {
  await cleanup(dir);
});

// ---------------------------------------------------------------------------
// Pure predicate helpers (F1/F2/F5 building blocks)
// ---------------------------------------------------------------------------

describe('isProtectedPath', () => {
  it('matches every exact file in the F1 allowlist', () => {
    for (const p of [
      'pa/src/self-improver.ts', 'pa/src/validator.ts', 'pa/src/analyzer.ts',
      'pa/src/failure-analyzer.ts', 'pa/src/feedback-analyzer.ts',
      'pa/src/lib/feedback-rules.ts', 'pa/src/commands/rules.ts',
      'pa/src/drafts.ts',
      'pa/src/lib/improvement-audit.ts', 'pa/src/code-fixer.ts',
      'pa/src/commands/improvements.ts', 'pa/bin/pa.ts',
    ]) {
      assert.equal(isProtectedPath(p), true, `expected ${p} to be protected`);
    }
  });

  it('matches anything under pa/scripts/git-hooks/ and .github/', () => {
    assert.equal(isProtectedPath('pa/scripts/git-hooks/pre-push-pii-guard'), true);
    assert.equal(isProtectedPath('.github/workflows/ci.yml'), true);
  });

  it('matches .gitignore* and git-public.* at repo root', () => {
    assert.equal(isProtectedPath('.gitignore'), true);
    assert.equal(isProtectedPath('.gitignore-public'), true);
    assert.equal(isProtectedPath('git-public.ps1'), true);
    assert.equal(isProtectedPath('git-public.cmd'), true);
  });

  it('does not flag an ordinary project or skill file', () => {
    assert.equal(isProtectedPath('projects/daily-mail-brief/scripts/run_brief.py'), false);
    assert.equal(isProtectedPath('pa/src/workers.ts'), false);
    assert.equal(isProtectedPath('pa/tests/code-fixer.test.ts'), false);
  });

  it('normalizes backslashes before matching', () => {
    assert.equal(isProtectedPath('pa\\src\\validator.ts'), true);
  });

  it('matches the approval-thread chain files (2026-09-28 approval wave, WP-2)', () => {
    for (const p of [
      'pa/src/lib/self-improver-decisions.ts',
      'pa/src/lib/rollback-exec.ts',
      'pa/src/lib/self-improver-reviews.ts',
      'pa/src/lib/self-improver-review-text.ts',
      'pa/src/lib/self-improver-review.ts',
      'pa/src/lib/maintenance/jobs/self-improver-review.ts',
    ]) {
      assert.equal(isProtectedPath(p), true, `expected ${p} to be protected`);
    }
  });
});

describe('isExistingTestFile', () => {
  it('matches pa/tests/**', () => {
    assert.equal(isExistingTestFile('pa/tests/code-fixer.test.ts'), true);
    assert.equal(isExistingTestFile('pa/tests/helpers.ts'), true);
  });

  it('matches projects/<name>/tests/** for any live project (the bot-tree tests arm died at WP-12)', () => {
    assert.equal(isExistingTestFile('projects/daily-mail-brief/tests/test_send_telegram.py'), true);
    assert.equal(isExistingTestFile('projects/telegram-bot/src/tests/logic.test.ts'), false);
  });

  it('does not match a non-test source file', () => {
    assert.equal(isExistingTestFile('projects/daily-mail-brief/scripts/run_brief.py'), false);
    assert.equal(isExistingTestFile('pa/src/code-fixer.ts'), false);
  });
});

describe('isChurnPath', () => {
  it('matches the pa/data/profile* files learn_agent/oracle rewrite nightly', () => {
    assert.equal(isChurnPath('pa/data/profile.json'), true);
    assert.equal(isChurnPath('pa/data/profile-history-archive.jsonl'), true);
    assert.equal(isChurnPath('pa\\data\\profile.json'), true);
  });

  it('does not match ordinary code or other data files', () => {
    assert.equal(isChurnPath('pa/src/code-fixer.ts'), false);
    assert.equal(isChurnPath('pa/data/other.json'), false);
  });
});

describe('stashChurn / popChurn', () => {
  it('does not stash when the churn paths are clean', async () => {
    const calls: ExecCall[] = [];
    const exec = makeExec([{ match: 'git status --porcelain', stdout: '' }], calls);
    assert.equal(await stashChurn(exec, 'label'), false);
    assert.equal(calls.some((c) => c.command.startsWith('git stash')), false);
  });

  it('stashes ONLY the churn pathspecs (never a bare stash of the whole tree)', async () => {
    const calls: ExecCall[] = [];
    const exec = makeExec([
      { match: 'git status --porcelain', stdout: ' M pa/data/profile.json\n' },
      { match: 'git stash', stdout: '' },
    ], calls);

    assert.equal(await stashChurn(exec, 'pa-self-improver-revert-abc1234'), true);
    const push = calls.find((c) => c.command.startsWith('git stash push'));
    assert.ok(push, 'expected a git stash push');
    assert.match(push!.command, /-- "pa\/data\/profile\*"/);
    // Never checkout/clean the user's profile data — that would destroy it outright.
    assert.equal(calls.some((c) => c.command.startsWith('git checkout')), false);
    assert.equal(calls.some((c) => c.command.startsWith('git clean')), false);
  });

  it('never throws and never drops the stash when the pop fails — it reports how to recover', async () => {
    const calls: ExecCall[] = [];
    const exec = makeExec([{ match: 'git stash pop', reject: 'CONFLICT (content): merge conflict in pa/data/profile.json' }], calls);

    const err = await popChurn(exec);
    assert.ok(err, 'expected an error string, not a throw');
    assert.match(err!, /still in the git stash/i);
    assert.match(err!, /git stash pop/);
    assert.equal(calls.some((c) => c.command.includes('stash drop')), false);
  });
});

describe('touchesGuardedDataPath', () => {
  it('flags any path containing a /data/ segment', () => {
    assert.equal(touchesGuardedDataPath('projects/activity-data-sync/data/raw/export.csv'), true);
  });

  it('flags secrets.env', () => {
    assert.equal(touchesGuardedDataPath('secrets.env'), true);
  });

  it('does not flag an ordinary source path', () => {
    assert.equal(touchesGuardedDataPath('projects/daily-mail-brief/scripts/run_brief.py'), false);
  });
});

describe('testFailureExcerpt', () => {
  it('collects up to 8 "not ok" lines plus the # tests/# pass/# fail summary, excluding other # lines', () => {
    const err = {
      stdout: [
        'TAP version 13',
        'not ok 1 - test one',
        '  ---',
        '    error: boom',
        '  ...',
        'not ok 2 - test two',
        '  ---',
        '  ...',
        '# [INFO] some noise line',
        '# tests 10',
        '# pass 8',
        '# fail 2',
      ].join('\n'),
      stderr: '',
    };
    const excerpt = testFailureExcerpt(err);
    assert.match(excerpt, /not ok 1 - test one/);
    assert.match(excerpt, /not ok 2 - test two/);
    assert.match(excerpt, /# fail 2/);
    assert.doesNotMatch(excerpt, /\[INFO\]/);
  });

  it('falls back to the first 500 chars when the output has no "not ok" line', () => {
    const longMsg = 'x'.repeat(800);
    const err = { stdout: longMsg, stderr: '' };
    const excerpt = testFailureExcerpt(err);
    assert.equal(excerpt, longMsg.slice(0, 500));
  });
});

describe('buildCodeFixBrief', () => {
  const proposal: DraftProposal = {
    name: 'daily-mail-brief-fix', reason: 'Recurring missing BRIEFING marker.',
    source_message_ids: [], frontmatter: {}, prompt: '(unused for code fixes)',
    target_skill: 'daily-mail-brief', code_target: 'projects/daily-mail-brief/scripts/run_brief.py',
  };
  const evidence: FailureRecord[] = [
    { skillName: 'daily-mail-brief', error: 'Missing BRIEFING marker', timestamp: '2026-07-10T13:30:00Z', duration: 5000, worker: 'codex' },
  ];

  it('includes the evidence, the project dir, and the code_target hint', () => {
    const brief = buildCodeFixBrief(proposal, evidence, 'projects/daily-mail-brief');
    assert.match(brief, /Missing BRIEFING marker/);
    assert.match(brief, /projects\/daily-mail-brief/);
    assert.match(brief, /run_brief\.py/);
  });

  it('states the TDD requirement (failing test first)', () => {
    const brief = buildCodeFixBrief(proposal, evidence, 'projects/daily-mail-brief');
    assert.match(brief, /failing test/i);
  });

  it('includes the F1 protected-path list verbatim and the F5 data-destruction guard', () => {
    const brief = buildCodeFixBrief(proposal, evidence, 'projects/daily-mail-brief');
    assert.match(brief, /pa\/src\/self-improver\.ts/);
    assert.match(brief, /pa\/src\/validator\.ts/);
    assert.match(brief, /do not (touch|modify|edit).*data/i);
    assert.match(brief, /run the (relevant )?(test )?suite yourself/i);
  });

  it('forbids the coding worker from committing, pushing, or invoking a git-workflow skill (the caller already holds the lock)', () => {
    const brief = buildCodeFixBrief(proposal, evidence, 'projects/daily-mail-brief');
    assert.match(brief, /do not (commit|push)/i);
    assert.match(brief, /git-workflow/i);
  });
});

// ---------------------------------------------------------------------------
// attemptCodeFix — end-to-end via injected exec/runner/bot-health fakes
// ---------------------------------------------------------------------------

const REPO_ROOT = 'D:/fake-repo';

interface ExecCall { command: string; cwd?: string; }

function makeExec(
  handlers: Array<{ match: string | RegExp; stdout?: string | (() => string); reject?: string }>,
  calls: ExecCall[] = []
): ExecFn {
  return async (command: string, opts?: { cwd?: string }): Promise<ExecResult> => {
    calls.push({ command, cwd: opts?.cwd });
    for (const h of handlers) {
      const matches = typeof h.match === 'string' ? command.startsWith(h.match) : h.match.test(command);
      if (matches) {
        if (h.reject) throw new Error(h.reject);
        const stdout = typeof h.stdout === 'function' ? h.stdout() : (h.stdout ?? '');
        return { stdout, stderr: '' };
      }
    }
    throw new Error(`Unhandled exec command in test: ${command} (cwd: ${opts?.cwd})`);
  };
}

const baseHandlers = () => [
  { match: 'git rev-parse --show-toplevel', stdout: `${REPO_ROOT}\n` },
  { match: 'git rev-parse --abbrev-ref HEAD', stdout: 'master\n' },
  // hardRevert() brackets its reset/clean with a churn stash/pop so the nightly
  // pa/data/profile* data survives a revert, and the commit path unstages any already-staged
  // churn before adding the worker's own paths (2026-07-21).
  { match: 'git stash', stdout: '' },
  { match: 'git reset -q HEAD', stdout: '' },
];

// ---------------------------------------------------------------------------
// git-workflow lock fake (2026-08-05) — pushes ordering markers into the SAME
// shared `calls[]` array the exec fake already populates, so acquire-vs-git-
// command ordering is directly assertable without a second call log.
// ---------------------------------------------------------------------------

interface LockFakeState {
  acquireCalls: Array<{ resource: string; agent: string; pid: number; timeoutMs?: number }>;
  heartbeatCalls: number;
  releaseCalls: number;
  held: boolean;
}

function makeLockFake(
  calls: ExecCall[] = [],
  opts: { acquire?: boolean } = {}
): { bb: BlackboardLockClient; state: LockFakeState } {
  const state: LockFakeState = { acquireCalls: [], heartbeatCalls: 0, releaseCalls: 0, held: false };
  const bb: BlackboardLockClient = {
    acquireLock: async (resource: string, agent: string, pid: number, timeoutMs?: number) => {
      state.acquireCalls.push({ resource, agent, pid, timeoutMs });
      calls.push({ command: `lock-acquire:${resource}` });
      const acquired = opts.acquire !== false;
      if (acquired) state.held = true;
      return acquired;
    },
    updateHeartbeat: async (resource: string) => {
      state.heartbeatCalls++;
      calls.push({ command: `lock-heartbeat:${resource}` });
      return true;
    },
    releaseLock: async (resource: string) => {
      state.releaseCalls++;
      state.held = false;
      calls.push({ command: `lock-release:${resource}` });
    },
  };
  return { bb, state };
}

function makeProposal(overrides: Partial<DraftProposal> = {}): DraftProposal {
  return {
    name: 'daily-mail-brief-fix', reason: 'Recurring missing BRIEFING marker.',
    source_message_ids: [], frontmatter: {}, prompt: '(unused for code fixes)',
    target_skill: 'daily-mail-brief',
    ...overrides,
  };
}

const evidence: FailureRecord[] = [
  { skillName: 'daily-mail-brief', error: 'Missing BRIEFING marker', timestamp: '2026-07-10T13:30:00Z', duration: 5000, worker: 'codex' },
];

const okRunner = async () => ({ result: { success: true, output: 'Fixed it.', exitCode: 0 as number | null }, worker: 'zclaude' });
const failRunner = async () => ({ result: { success: false, output: '', error: 'worker crashed', exitCode: 1 as number | null }, worker: 'zclaude' });

const noopBotRestart = async () => {};
const healthyBot = async (): Promise<CheckResult> => ({ name: 'bot-process', status: 'OK', detail: 'PID 123 alive' });
const noopSleep = async () => {};

// W-C8 (AI-156 Wave C): pass-through stub every attemptCodeFix() call below injects, so this
// whole suite never touches the real reservation store via the real withBuildLock. The one
// exception is the dedicated ordering test further down, which supplies its own recording stub.
const withBuildLockFn: typeof withBuildLock = (_label, fn) => fn();

// Git-optional gate test double (2026-08-31, the git-optional spec §4
// spec amendment 2026-08-31-A): all existing tests were written before the guard existed
// and assume the code-fix lane runs. The test double restores the pre-guard execution path
// those tests were written against. A dedicated test below pins the blocking behavior.
const gitGuardFn = async () => ({ allowed: true, reason: 'test double' } as const);

describe('attemptCodeFix', () => {
  it('ignores pa/data/profile* runtime drift when checking the tree (churn is filtered from recent-activity check)', async () => {
    await createTempSkill(dir, 'daily-mail-brief', '---\ncwd: "D:/fake-repo/projects/daily-mail-brief"\ncmd: "python scripts/run_brief.py"\n---\n\nBody.');
    const calls: ExecCall[] = [];
    const exec = makeExec([
      ...baseHandlers(),
      { match: 'git status --porcelain', stdout: ' M pa/data/profile.json\n M pa/data/profile-history-archive.jsonl\n' },
      { match: 'git rev-parse HEAD', stdout: 'abc1111\n' },
      { match: 'git diff --numstat', stdout: '' },
      { match: 'npm run build', stdout: '' },
      { match: 'npm test', stdout: '# tests 1\n# pass 1\n# fail 0\n# skipped 0\n' },
      { match: 'git ls-files', stdout: '' },
    ], calls);
    const { bb } = makeLockFake(calls);

    const recentActivityFn = async () => [];

    const result = await attemptCodeFix(makeProposal(), evidence, { execFn: exec, runner: okRunner, blackboardFn: bb, recentActivityFn, withBuildLockFn, gitGuardFn });

    // Worker ran but made no changes (status --porcelain is called a 2nd time post-worker; our
    // handler returns the same drift-only output both times) — proves the drift didn't count as
    // "dirty" and didn't count as a worker change either.
    assert.equal(result.outcome, 'code-fix-skipped-no-changes');
  });

  it('skips (worker-failed) when the coding worker fails, with no revert needed (nothing was touched)', async () => {
    await createTempSkill(dir, 'daily-mail-brief', '---\ncwd: "D:/fake-repo/projects/daily-mail-brief"\ncmd: "python scripts/run_brief.py"\n---\n\nBody.');
    const calls: ExecCall[] = [];
    const exec = makeExec([
      ...baseHandlers(),
      { match: 'git status --porcelain', stdout: '' },
      { match: 'git rev-parse HEAD', stdout: 'abc1111\n' },
    ], calls);
    const { bb } = makeLockFake(calls);

    const recentActivityFn = async () => [];

    const result = await attemptCodeFix(makeProposal(), evidence, { execFn: exec, runner: failRunner, blackboardFn: bb, recentActivityFn, withBuildLockFn, gitGuardFn });

    assert.equal(result.outcome, 'code-fix-skipped-worker-failed');
    assert.equal(calls.some((c) => c.command.startsWith('git reset --hard')), false);
    const raw = await readFile(join(dir, 'self-improver-audit.jsonl'), 'utf8');
    const record = JSON.parse(raw.trim());
    assert.equal(record.action, 'code-fix-skipped-worker-failed');
  });

  it('skips (no-changes) when the worker succeeds but the working tree is still clean', async () => {
    await createTempSkill(dir, 'daily-mail-brief', '---\ncwd: "D:/fake-repo/projects/daily-mail-brief"\ncmd: "python scripts/run_brief.py"\n---\n\nBody.');
    let statusCalls = 0;
    const exec = makeExec([
      ...baseHandlers(),
      { match: 'git status --porcelain', stdout: () => { statusCalls++; return ''; } },
      { match: 'git rev-parse HEAD', stdout: 'abc1111\n' },
    ]);
    const { bb } = makeLockFake();

    const recentActivityFn = async () => [];

    const result = await attemptCodeFix(makeProposal(), evidence, { execFn: exec, runner: okRunner, blackboardFn: bb, recentActivityFn, withBuildLockFn, gitGuardFn });

    assert.equal(result.outcome, 'code-fix-skipped-no-changes');
    assert.equal(statusCalls, 2); // once for quiet-tree gate, once after the worker ran
  });

  it('reverts (F1) when the diff touches a protected path — no commit, no push', async () => {
    await createTempSkill(dir, 'daily-mail-brief', '---\ncwd: "D:/fake-repo/projects/daily-mail-brief"\ncmd: "python scripts/run_brief.py"\n---\n\nBody.');
    const calls: ExecCall[] = [];
    let postWorkerStatus = false;
    const exec = makeExec([
      ...baseHandlers(),
      {
        match: 'git status --porcelain', stdout: () => {
          if (!postWorkerStatus) { postWorkerStatus = true; return ''; }
          return ' M pa/src/validator.ts\n M projects/daily-mail-brief/scripts/run_brief.py\n';
        },
      },
      { match: 'git rev-parse HEAD', stdout: 'abc1111\n' },
      { match: 'git ls-files', stdout: 'pa/src/validator.ts\nprojects/daily-mail-brief/scripts/run_brief.py\n' },
      { match: 'git ls-tree', stdout: 'pa/src/validator.ts\nprojects/daily-mail-brief/scripts/run_brief.py\n' },
      { match: 'git checkout', stdout: '' },
      { match: 'git clean', stdout: '' },
    ], calls);
    const { bb } = makeLockFake(calls);

    const recentActivityFn = async () => [];

    const result = await attemptCodeFix(makeProposal(), evidence, { execFn: exec, runner: okRunner, blackboardFn: bb, recentActivityFn, withBuildLockFn, gitGuardFn });

    assert.equal(result.outcome, 'code-fix-reverted');
    assert.match(result.reason, /protected/i);
    // After 2026-08-15: scoped revert uses `git checkout <sha> -- <path>`
    assert.ok(calls.some((c) => c.command.startsWith('git checkout') && c.command.includes('abc1111')));
    // NO tree-wide reset --hard or bare clean -fd
    assert.equal(calls.some((c) => c.command === 'git reset --hard abc1111' || c.command.match(/^git reset --hard /)), false);
    assert.equal(calls.some((c) => c.command === 'git clean -fd'), false);
    assert.equal(calls.some((c) => c.command.startsWith('git commit')), false);
    assert.equal(calls.some((c) => c.command.startsWith('git push')), false);

    const raw = await readFile(join(dir, 'self-improver-audit.jsonl'), 'utf8');
    const record = JSON.parse(raw.trim());
    assert.equal(record.action, 'reverted-protected-path');
  });

  it('reverts (F2) on net test deletions in an existing test file', async () => {
    await createTempSkill(dir, 'daily-mail-brief', '---\ncwd: "D:/fake-repo/projects/daily-mail-brief"\ncmd: "python scripts/run_brief.py"\n---\n\nBody.');
    let postWorkerStatus = false;
    const calls: ExecCall[] = [];
    const exec = makeExec([
      ...baseHandlers(),
      {
        match: 'git status --porcelain', stdout: () => {
          if (!postWorkerStatus) { postWorkerStatus = true; return ''; }
          return ' M projects/daily-mail-brief/scripts/run_brief.py\n M projects/daily-mail-brief/tests/test_run_brief.py\n';
        },
      },
      { match: 'git rev-parse HEAD', stdout: 'abc1111\n' },
      { match: 'git diff --numstat', stdout: '5\t1\tprojects/daily-mail-brief/scripts/run_brief.py\n0\t8\tprojects/daily-mail-brief/tests/test_run_brief.py\n' },
      { match: 'git ls-files', stdout: 'projects/daily-mail-brief/scripts/run_brief.py\nprojects/daily-mail-brief/tests/test_run_brief.py\n' },
      { match: 'git ls-tree', stdout: 'projects/daily-mail-brief/scripts/run_brief.py\nprojects/daily-mail-brief/tests/test_run_brief.py\n' },
      { match: 'git checkout', stdout: '' },
      { match: 'git clean', stdout: '' },
    ], calls);
    const { bb } = makeLockFake(calls);

    const recentActivityFn = async () => [];

    const result = await attemptCodeFix(makeProposal(), evidence, { execFn: exec, runner: okRunner, blackboardFn: bb, recentActivityFn, withBuildLockFn, gitGuardFn });

    assert.equal(result.outcome, 'code-fix-reverted');
    assert.match(result.reason, /test/i);
    // After 2026-08-15: scoped revert uses `git checkout <sha> -- <path>`
    assert.ok(calls.some((c) => c.command.startsWith('git checkout') && c.command.includes('abc1111')));
    // NO bare `git reset --hard`
    assert.equal(calls.some((c) => c.command.match(/^git reset --hard\b/)), false);

    const raw = await readFile(join(dir, 'self-improver-audit.jsonl'), 'utf8');
    const record = JSON.parse(raw.trim());
    assert.equal(record.action, 'reverted-test-weakening');
  });

  it('does NOT flag test changes that add more than they delete (net growth)', async () => {
    await createTempSkill(dir, 'daily-mail-brief', '---\ncwd: "D:/fake-repo/projects/daily-mail-brief"\ncmd: "python scripts/run_brief.py"\n---\n\nBody.');
    let postWorkerStatus = false;
    const exec = makeExec([
      ...baseHandlers(),
      {
        match: 'git status --porcelain', stdout: () => {
          if (!postWorkerStatus) { postWorkerStatus = true; return ''; }
          return ' M projects/daily-mail-brief/scripts/run_brief.py\n M projects/daily-mail-brief/tests/test_run_brief.py\n';
        },
      },
      { match: 'git rev-parse HEAD', stdout: 'abc1111\n' },
      { match: 'git diff --numstat', stdout: '5\t1\tprojects/daily-mail-brief/scripts/run_brief.py\n10\t2\tprojects/daily-mail-brief/tests/test_run_brief.py\n' },
      { match: `${resolvePythonForTest()} -m py_compile`, stdout: '' },
      { match: 'git ls-files', stdout: 'projects/daily-mail-brief/tests/test_run_brief.py\n' },
      { match: `${resolvePythonForTest()} -m pytest`, stdout: '3 passed in 0.4s\n' },
      { match: 'git diff --cached --name-only', stdout: 'projects/daily-mail-brief/scripts/run_brief.py\nprojects/daily-mail-brief/tests/test_run_brief.py\n' },
      { match: 'git add -A', stdout: '' },
      { match: 'git commit -F', stdout: '[master abc9999] autonomous-code-fix: daily-mail-brief-fix\n' },
      { match: 'git push origin', stdout: '' },
    ]);
    const { bb } = makeLockFake();

    const recentActivityFn = async () => [];
    const readActiveFn = async () => [];

    const result = await attemptCodeFix(makeProposal(), evidence, { execFn: exec, runner: okRunner, blackboardFn: bb, recentActivityFn, readActiveFn, withBuildLockFn, gitGuardFn });

    assert.equal(result.outcome, 'applied-code-fix');
  });

  it('quotes a resolved interpreter path containing a space in the py_compile and pytest command strings', async () => {
    // Regression: the resolver can return C:\Users\A B\...\python.exe; an unquoted exec string splits
    // at the space. Against the pre-fix code the fake exec throws "Unhandled exec command" for the
    // unquoted py_compile command, so the fix is reverted instead of applied.
    const spaced = 'C:\\Users\\A B\\Programs\\Python\\Python313\\python.exe';
    const prevPython = process.env.PYTHON;
    process.env.PYTHON = spaced;
    // quoteForShell is platform-dependent (win32 double, POSIX single quotes): derive, never hardcode.
    const quoted = quoteForShell(spaced);
    try {
      await createTempSkill(dir, 'daily-mail-brief', '---\ncwd: "D:/fake-repo/projects/daily-mail-brief"\ncmd: "python scripts/run_brief.py"\n---\n\nBody.');
      let postWorkerStatus = false;
      const calls: ExecCall[] = [];
      const exec = makeExec([
        ...baseHandlers(),
        {
          match: 'git status --porcelain', stdout: () => {
            if (!postWorkerStatus) { postWorkerStatus = true; return ''; }
            return ' M projects/daily-mail-brief/scripts/run_brief.py\n M projects/daily-mail-brief/tests/test_run_brief.py\n';
          },
        },
        { match: 'git rev-parse HEAD', stdout: 'abc1111\n' },
        { match: 'git diff --numstat', stdout: '5\t1\tprojects/daily-mail-brief/scripts/run_brief.py\n10\t2\tprojects/daily-mail-brief/tests/test_run_brief.py\n' },
        { match: `${quoted} -m py_compile`, stdout: '' },
        { match: 'git ls-files', stdout: 'projects/daily-mail-brief/tests/test_run_brief.py\n' },
        { match: `${quoted} -m pytest`, stdout: '3 passed in 0.4s\n' },
        { match: 'git diff --cached --name-only', stdout: 'projects/daily-mail-brief/scripts/run_brief.py\nprojects/daily-mail-brief/tests/test_run_brief.py\n' },
        { match: 'git add -A', stdout: '' },
        { match: 'git commit -F', stdout: '[master abc9999] autonomous-code-fix: daily-mail-brief-fix\n' },
        { match: 'git push origin', stdout: '' },
      ], calls);
      const { bb } = makeLockFake();
      const recentActivityFn = async () => [];
      const readActiveFn = async () => [];

      const result = await attemptCodeFix(makeProposal(), evidence, { execFn: exec, runner: okRunner, blackboardFn: bb, recentActivityFn, readActiveFn, withBuildLockFn, gitGuardFn });

      assert.equal(result.outcome, 'applied-code-fix');
      assert.ok(calls.some((c) => c.command.startsWith(`${quoted} -m py_compile`)));
      assert.ok(calls.some((c) => c.command.startsWith(`${quoted} -m pytest`)));
    } finally {
      if (prevPython === undefined) delete process.env.PYTHON;
      else process.env.PYTHON = prevPython;
    }
  });

  it('reverts (F3) when the pa test suite fails after the fix (pa/ touched → pa-node gate runs) — scoped revert, no push', async () => {
    // 2026-08-23 (WP-J2a scoped verification): the pa build+test arm only runs when the diff
    // touches a pa/ path — a project-only fix (e.g. daily-mail-brief) no longer exercises it
    // at all. Retargeted from a project-only fixture to a pa/ one so this still proves the
    // pa-node gate itself reverts on failure.
    await createTempSkill(dir, 'daily-mail-brief', '---\ncwd: "D:/fake-repo/projects/daily-mail-brief"\ncmd: "python scripts/run_brief.py"\n---\n\nBody.');
    let postWorkerStatus = false;
    const calls: ExecCall[] = [];
    const exec = makeExec([
      ...baseHandlers(),
      {
        match: 'git status --porcelain', stdout: () => {
          if (!postWorkerStatus) { postWorkerStatus = true; return ''; }
          return ' M pa/src/example-fixed-module.ts\n';
        },
      },
      { match: 'git rev-parse HEAD', stdout: 'abc1111\n' },
      { match: 'git diff --numstat', stdout: '5\t1\tpa/src/example-fixed-module.ts\n' },
      { match: 'npm run build', stdout: '' },
      { match: 'npm test', reject: 'Command failed: npm test\n# fail 3\nassertion error in daily-mail-brief.test.js' },
      { match: 'git ls-files', stdout: 'pa/src/example-fixed-module.ts\n' },
      { match: 'git ls-tree', stdout: 'pa/src/example-fixed-module.ts\n' },
      { match: 'git checkout', stdout: '' },
      { match: 'git clean', stdout: '' },
    ], calls);
    const { bb } = makeLockFake(calls);

    const recentActivityFn = async () => [];
    const readActiveFn = async () => [];

    const result = await attemptCodeFix(makeProposal(), evidence, { execFn: exec, runner: okRunner, blackboardFn: bb, recentActivityFn, readActiveFn, withBuildLockFn, gitGuardFn });

    assert.equal(result.outcome, 'code-fix-reverted');
    // After 2026-08-15: scoped revert uses `git checkout <sha> -- <path>`
    assert.ok(calls.some((c) => c.command.startsWith('git checkout') && c.command.includes('abc1111')));
    // NO tree-wide reset --hard or bare clean -fd
    assert.equal(calls.some((c) => c.command.match(/^git reset --hard\b/)), false);
    assert.equal(calls.some((c) => c.command === 'git clean -fd'), false);
    assert.equal(calls.some((c) => c.command.startsWith('git push')), false);
    // pa build+test actually ran (proves the pa-node gate, not a project gate, caused this).
    assert.ok(calls.some((c) => c.command === 'npm run build'));
    assert.ok(calls.some((c) => c.command === 'npm test'));

    const raw = await readFile(join(dir, 'self-improver-audit.jsonl'), 'utf8');
    const record = JSON.parse(raw.trim());
    assert.equal(record.action, 'reverted-verification-failed');
    assert.match(record.reason, /pa test/i);
    assert.match(record.reason, /Gates run:.*pa-node/);
  });

  it('F3: does NOT block on PRE-EXISTING project test reds unchanged by the fix — still applies', async () => {
    // Regression guard for the 2026-07-11 gap: daily-mail-brief carries 2 pre-existing
    // pdf-test failures, and the gate must not let those freeze every autonomous fix to
    // the project. Baseline pytest and post-fix pytest report the SAME failing id → no
    // NEW failure → apply.
    await createTempSkill(dir, 'daily-mail-brief', '---\ncwd: "D:/fake-repo/projects/daily-mail-brief"\ncmd: "python scripts/run_brief.py"\n---\n\nBody.');
    let postWorkerStatus = false;
    const preExistingRed = 'FAILED scripts/tests/test_generate_analysis_pdf.py::test_variation_selector\n1 failed, 3 passed';
    const exec = makeExec([
      ...baseHandlers(),
      {
        match: 'git status --porcelain', stdout: () => {
          if (!postWorkerStatus) { postWorkerStatus = true; return ''; }
          return ' M projects/daily-mail-brief/scripts/run_brief.py\n';
        },
      },
      { match: 'git rev-parse HEAD', stdout: 'abc1111\n' },
      { match: `${resolvePythonForTest()} -m py_compile`, stdout: '' },
      { match: 'git ls-files projects/daily-mail-brief', stdout: 'projects/daily-mail-brief/scripts/tests/test_run_brief.py\n' },
      { match: `${resolvePythonForTest()} -m pytest`, stdout: preExistingRed }, // same both calls
      { match: 'git diff --numstat', stdout: '5\t1\tprojects/daily-mail-brief/scripts/run_brief.py\n' },
      { match: 'git diff --cached --name-only', stdout: 'projects/daily-mail-brief/scripts/run_brief.py\n' },
      { match: 'git add -A', stdout: '' },
      { match: 'git commit -F', stdout: '[master abc9999] fix\n' },
      { match: 'git push origin', stdout: '' },
    ]);
    const { bb } = makeLockFake();

    const recentActivityFn = async () => [];
    const readActiveFn = async () => [];

    const result = await attemptCodeFix(makeProposal(), evidence, { execFn: exec, runner: okRunner, blackboardFn: bb, recentActivityFn, readActiveFn, withBuildLockFn, gitGuardFn });
    assert.equal(result.outcome, 'applied-code-fix');
  });

  it('F3: reverts when the fix introduces a NEW project test failure (not in the baseline)', async () => {
    await createTempSkill(dir, 'daily-mail-brief', '---\ncwd: "D:/fake-repo/projects/daily-mail-brief"\ncmd: "python scripts/run_brief.py"\n---\n\nBody.');
    let postWorkerStatus = false;
    let pytestCall = 0;
    const calls: ExecCall[] = [];
    const exec = makeExec([
      ...baseHandlers(),
      {
        match: 'git status --porcelain', stdout: () => {
          if (!postWorkerStatus) { postWorkerStatus = true; return ''; }
          return ' M projects/daily-mail-brief/scripts/run_brief.py\n';
        },
      },
      { match: 'git rev-parse HEAD', stdout: 'abc1111\n' },
      { match: `${resolvePythonForTest()} -m py_compile`, stdout: '' },
      { match: 'git ls-files projects/daily-mail-brief', stdout: 'projects/daily-mail-brief/scripts/tests/test_run_brief.py\n' },
      {
        match: `${resolvePythonForTest()} -m pytest`, stdout: () => {
          pytestCall++;
          // baseline (call 1): clean; post-fix (call 2): a NEW failure the fix introduced.
          return pytestCall === 1
            ? '4 passed'
            : 'FAILED scripts/tests/test_run_brief.py::test_regressed_by_fix\n1 failed, 3 passed';
        },
      },
      { match: 'git diff --numstat', stdout: '5\t1\tprojects/daily-mail-brief/scripts/run_brief.py\n' },
      { match: 'git ls-files', stdout: 'projects/daily-mail-brief/scripts/run_brief.py\n' },
      { match: 'git ls-tree', stdout: 'projects/daily-mail-brief/scripts/run_brief.py\n' },
      { match: 'git checkout', stdout: '' },
      { match: 'git clean', stdout: '' },
    ], calls);
    const { bb } = makeLockFake(calls);

    const recentActivityFn = async () => [];
    const readActiveFn = async () => [];

    const result = await attemptCodeFix(makeProposal(), evidence, { execFn: exec, runner: okRunner, blackboardFn: bb, recentActivityFn, readActiveFn, withBuildLockFn, gitGuardFn });
    assert.equal(result.outcome, 'code-fix-reverted');
    // After 2026-08-15: scoped revert uses `git checkout <sha> -- <path>`
    assert.ok(calls.some((c) => c.command.startsWith('git checkout') && c.command.includes('abc1111')));
    // NO tree-wide reset --hard or bare clean -fd
    assert.equal(calls.some((c) => c.command.match(/^git reset --hard\b/)), false);
    assert.equal(calls.some((c) => c.command === 'git clean -fd'), false);
    assert.equal(calls.some((c) => c.command.startsWith('git push')), false);

    const raw = await readFile(join(dir, 'self-improver-audit.jsonl'), 'utf8');
    const record = JSON.parse(raw.trim());
    assert.equal(record.action, 'reverted-verification-failed');
    assert.match(record.reason, /new test failure/i);
    assert.match(record.reason, /test_regressed_by_fix/);
  });

  it('applies (happy path): commits LOCALLY to the private repo and NEVER pushes — the self-improver pushes at end of run; audits applied-code-fix with commit hash and files changed', async () => {
    await createTempSkill(dir, 'daily-mail-brief', '---\ncwd: "D:/fake-repo/projects/daily-mail-brief"\ncmd: "python scripts/run_brief.py"\n---\n\nBody.');
    let postWorkerStatus = false;
    const calls: ExecCall[] = [];
    const exec = makeExec([
      ...baseHandlers(),
      {
        match: 'git status --porcelain', stdout: () => {
          if (!postWorkerStatus) { postWorkerStatus = true; return ''; }
          return ' M projects/daily-mail-brief/scripts/run_brief.py\n';
        },
      },
      { match: 'git rev-parse HEAD', stdout: 'abc1111\n' },
      { match: 'git diff --numstat', stdout: '5\t1\tprojects/daily-mail-brief/scripts/run_brief.py\n' },
      { match: `${resolvePythonForTest()} -m py_compile`, stdout: '' },
      { match: 'git ls-files', stdout: '' }, // no tests/ dir for this project in this fixture
      { match: 'git diff --cached --name-only', stdout: 'projects/daily-mail-brief/scripts/run_brief.py\n' },
      { match: 'git add -A', stdout: '' },
      { match: 'git commit -F', stdout: '[master abc9999] autonomous-code-fix: daily-mail-brief-fix\n' },
    ], calls);
    const { bb } = makeLockFake(calls);

    const recentActivityFn = async () => [];
    const readActiveFn = async () => [];

    const result = await attemptCodeFix(makeProposal(), evidence, { execFn: exec, runner: okRunner, blackboardFn: bb, recentActivityFn, readActiveFn, withBuildLockFn, gitGuardFn });

    assert.equal(result.outcome, 'applied-code-fix');
    assert.equal(result.commitHash, 'abc9999');
    assert.deepEqual(result.filesChanged, ['projects/daily-mail-brief/scripts/run_brief.py']);
    // 2026-10-28 (operator directive): the commit stays, the push is GONE. There is exactly
    // ONE scheduled pusher — the daily cadence's push arm (the end-of-day-commit job).
    // Restore `git push origin ${branch}` at the commit site and this flips red.
    assert.ok(calls.some((c) => c.command.startsWith('git commit -F')), 'the fix is still committed locally');
    assert.equal(calls.some((c) => c.command.startsWith('git push')), false,
      'the code-fixer must never push — the nightly push cadence is the one scheduled pusher');
    // Scoped verification (2026-08-23 WP-J2a): no pa/ path touched → the pa build+test arm
    // must not run at all for a project-only fix.
    assert.equal(calls.some((c) => c.command === 'npm run build' || c.command === 'npm test'), false);

    const raw = await readFile(join(dir, 'self-improver-audit.jsonl'), 'utf8');
    const record = JSON.parse(raw.trim());
    assert.equal(record.action, 'applied-code-fix');
    assert.equal(record.commit_hash, 'abc9999');
    assert.deepEqual(record.files_changed, ['projects/daily-mail-brief/scripts/run_brief.py']);
    assert.match(record.evidence_excerpt, /Missing BRIEFING marker/);
  });

  it('stages and commits ONLY the worker paths — a fix commit never carries pa/data/profile* (2026-07-21)', async () => {
    // Regression guard for the un-revertable-fix-commit bug: `git add -A` swept the nightly
    // learn_agent/oracle churn into the commit, so `git revert` of that commit later aborted
    // on "local changes to pa/data/profile.json would be overwritten by merge" (audit:
    // rollback-failed for 7b82c88, twice) and the condemned fix stayed live forever.
    await createTempSkill(dir, 'daily-mail-brief', '---\ncwd: "D:/fake-repo/projects/daily-mail-brief"\ncmd: "python scripts/run_brief.py"\n---\n\nBody.');
    let statusCall = 0;
    const calls: ExecCall[] = [];
    const exec = makeExec([
      ...baseHandlers(),
      {
        match: 'git status --porcelain', stdout: () => {
          statusCall++;
          // F4 sees churn-only drift (allowed); post-worker sees the fix PLUS more churn.
          return statusCall === 1
            ? ' M pa/data/profile.json\n'
            : ' M projects/daily-mail-brief/scripts/run_brief.py\n M pa/data/profile.json\n M pa/data/profile-history-archive.jsonl\n';
        },
      },
      { match: 'git rev-parse HEAD', stdout: 'abc1111\n' },
      { match: 'git diff --numstat', stdout: '5\t1\tprojects/daily-mail-brief/scripts/run_brief.py\n' },
      { match: `${resolvePythonForTest()} -m py_compile`, stdout: '' },
      { match: 'git ls-files', stdout: '' },
      { match: 'git diff --cached --name-only', stdout: 'projects/daily-mail-brief/scripts/run_brief.py\n' },
      { match: 'git add -A', stdout: '' },
      { match: 'git commit -F', stdout: '[master abc9999] autonomous-code-fix: daily-mail-brief-fix\n' },
      { match: 'git push origin master', stdout: '' },
    ], calls);
    const { bb } = makeLockFake(calls);

    const recentActivityFn = async () => [];
    const readActiveFn = async () => [];

    const result = await attemptCodeFix(makeProposal(), evidence, { execFn: exec, runner: okRunner, blackboardFn: bb, recentActivityFn, readActiveFn, withBuildLockFn, gitGuardFn });

    assert.equal(result.outcome, 'applied-code-fix');
    assert.deepEqual(result.filesChanged, ['projects/daily-mail-brief/scripts/run_brief.py']);

    const cmds = calls.map((c) => c.command);

    const add = cmds.find((c) => c.startsWith('git add'));
    assert.ok(add, `expected a git add, got: ${cmds.join(' | ')}`);
    assert.equal(add, 'git add -A -- "projects/daily-mail-brief/scripts/run_brief.py"');
    // The bare `git add -A` this replaced is what made fix commits un-revertable.
    assert.equal(cmds.some((c) => c === 'git add -A'), false);

    // Any already-staged churn is unstaged first — index only, so the file on disk (and the
    // user's profile data) is never touched. F4 v2 (2026-08-15) unstage all, then stage only
    // the worker paths, so the check is for the unstage-all before the staged add.
    const unstageIdx = cmds.findIndex((c) => c === 'git reset -q HEAD');
    assert.ok(unstageIdx >= 0, `expected the index to be reset before staging, got: ${cmds.join(' | ')}`);
    assert.ok(unstageIdx < cmds.findIndex((c) => c.startsWith('git add')));

    const commit = cmds.find((c) => c.startsWith('git commit'));
    assert.ok(commit, 'expected a git commit');
    assert.doesNotMatch(commit!, /pa\/data\/profile/);
  });

  it('preserves pa/data/profile* churn across a hard revert: stash → checkout/clean (scoped) → pop, never checkout/clean on it', async () => {
    await createTempSkill(dir, 'daily-mail-brief', '---\ncwd: "D:/fake-repo/projects/daily-mail-brief"\ncmd: "python scripts/run_brief.py"\n---\n\nBody.');
    let postWorkerStatus = false;
    const calls: ExecCall[] = [];
    const exec = makeExec([
      ...baseHandlers(),
      {
        match: 'git status --porcelain', stdout: () => {
          if (!postWorkerStatus) { postWorkerStatus = true; return ''; }
          return ' M pa/src/validator.ts\n M pa/data/profile.json\n';
        },
      },
      { match: 'git rev-parse HEAD', stdout: 'abc1111\n' },
      { match: 'git ls-files', stdout: 'pa/src/validator.ts\n' },
      { match: 'git ls-tree', stdout: 'pa/src/validator.ts\n' },
      { match: 'git checkout', stdout: '' },
      { match: 'git clean', stdout: '' },
    ], calls);

    const recentActivityFn = async () => [];
    const readActiveFn = async () => [];

    const result = await attemptCodeFix(makeProposal(), evidence, { execFn: exec, runner: okRunner, recentActivityFn, readActiveFn, withBuildLockFn, gitGuardFn });

    assert.equal(result.outcome, 'code-fix-reverted');
    const cmds = calls.map((c) => c.command);
    const pushIdx = cmds.findIndex((c) => c.startsWith('git stash push'));
    const checkoutIdx = cmds.findIndex((c) => c.startsWith('git checkout') && c.includes('abc1111'));
    const popIdx = cmds.findIndex((c) => c.startsWith('git stash pop'));
    assert.ok(pushIdx >= 0, `expected a churn stash push, got: ${cmds.join(' | ')}`);
    assert.ok(checkoutIdx > pushIdx, 'the churn must be stashed BEFORE the destructive checkout');
    assert.ok(popIdx > checkoutIdx, 'the churn must be restored AFTER the checkout/clean');
    // The profile data is never restored-from-HEAD or deleted outright.
    assert.equal(cmds.some((c) => c.includes('checkout') && c.includes('profile')), false);
    assert.equal(cmds.some((c) => c.startsWith('git clean') && c.includes('profile')), false);
    // NO tree-wide reset --hard or bare clean -fd
    assert.equal(cmds.some((c) => c === 'git reset --hard abc1111' || c.match(/^git reset --hard /)), false);
    assert.equal(cmds.some((c) => c === 'git clean -fd'), false);
  });


  // ---------------------------------------------------------------------------
  // F4 v2 scenario tests (2026-08-17) — scoped gate and bucket sorting
  // ---------------------------------------------------------------------------

  it('F4 v2: skips when an active reservation overlaps the fix target', async () => {
    // F4 v2 active-reservation detection: when another agent holds an active
    // reservation on the fix target, defer to avoid concurrent work collisions.
    await createTempSkill(dir, 'daily-mail-brief', '---\ncwd: "D:/fake-repo/projects/daily-mail-brief"\ncmd: "python scripts/run_brief.py"\n---\n\nBody.');
    const calls: ExecCall[] = [];
    const exec = makeExec([
      ...baseHandlers(),
      { match: 'git status --porcelain', stdout: '' },
      { match: 'git rev-parse HEAD', stdout: 'abc1111\n' },
    ], calls);
    const { bb } = makeLockFake(calls);

    const recentActivityFn = async () => [];
    const readActiveFn = async () => [
      { id: 'r-other-123', paths: ['projects/daily-mail-brief/scripts'], session: 'waveA-wp1', note: 'unrelated work', claimedAt: '2026-08-17T12:00:00.000Z', expiresAt: '2026-08-17T13:00:00.000Z' },
    ];

    const result = await attemptCodeFix(makeProposal(), evidence, { execFn: exec, runner: okRunner, blackboardFn: bb, recentActivityFn, readActiveFn, withBuildLockFn, gitGuardFn });

    assert.equal(result.outcome, 'code-fix-skipped-concurrent-activity');
    assert.match(result.reason, /Active reservations/);
    assert.match(result.reason, /r-other-123/);
  });

  it('F4 v2: reverts when staged set mismatches worker paths (stranger-overlap snapshot mismatch)', async () => {
    // F4 v2 staged-set mismatch: when git add --pathspec stages a different set
    // than the worker actually changed, revert to avoid committing unrelated work.
    // This catches the case where someone staged unrelated changes while the
    // worker was running.
    await createTempSkill(dir, 'daily-mail-brief', '---\ncwd: "D:/fake-repo/projects/daily-mail-brief"\ncmd: "python scripts/run_brief.py"\n---\n\nBody.');
    let postWorkerStatus = false;
    const calls: ExecCall[] = [];
    const exec = makeExec([
      ...baseHandlers(),
      {
        match: 'git status --porcelain', stdout: () => {
          if (!postWorkerStatus) { postWorkerStatus = true; return ''; }
          // Worker changed only run_brief.py
          return ' M projects/daily-mail-brief/scripts/run_brief.py\n';
        },
      },
      { match: 'git rev-parse HEAD', stdout: 'abc1111\n' },
      { match: 'git diff --numstat', stdout: '5\t1\tprojects/daily-mail-brief/scripts/run_brief.py\n' },
      { match: `${resolvePythonForTest()} -m py_compile`, stdout: '' },
      { match: 'git ls-files', stdout: 'projects/daily-mail-brief/scripts/run_brief.py\n' },
      { match: 'git ls-tree --name-only', stdout: 'projects/daily-mail-brief/scripts/run_brief.py\n' },
      // But someone staged a different file (stranger overlap)
      { match: 'git diff --cached --name-only', stdout: 'projects/daily-mail-brief/scripts/other_script.py\n' },
      // Revert uses pathspec staging
      { match: 'git add -A --', stdout: '' },
      { match: 'git checkout', stdout: '' },
      { match: 'git clean', stdout: '' },
    ], calls);
    const { bb } = makeLockFake(calls);

    const recentActivityFn = async () => [];
    const readActiveFn = async () => [];

    const result = await attemptCodeFix(makeProposal(), evidence, { execFn: exec, runner: okRunner, blackboardFn: bb, recentActivityFn, readActiveFn, withBuildLockFn, gitGuardFn });

    assert.equal(result.outcome, 'code-fix-skipped-staged-mismatch');
    assert.match(result.reason, /Staged set mismatch/);
    assert.match(result.reason, /unexpected.*other_script\.py/);
  });

  // ---------------------------------------------------------------------------
  // Same-run-overlap guard (2026-08-23 F5 rework,
  // the code-fix multi-per-night spec)
  // ---------------------------------------------------------------------------

  it('reverts (same-run-overlap) when the diff touches a file a fix applied earlier this run already changed', async () => {
    await createTempSkill(dir, 'daily-mail-brief', '---\ncwd: "D:/fake-repo/projects/daily-mail-brief"\ncmd: "python scripts/run_brief.py"\n---\n\nBody.');
    const calls: ExecCall[] = [];
    let postWorkerStatus = false;
    const exec = makeExec([
      ...baseHandlers(),
      {
        match: 'git status --porcelain', stdout: () => {
          if (!postWorkerStatus) { postWorkerStatus = true; return ''; }
          return ' M projects/daily-mail-brief/scripts/run_brief.py\n';
        },
      },
      { match: 'git rev-parse HEAD', stdout: 'abc1111\n' },
      { match: 'git ls-files', stdout: 'projects/daily-mail-brief/scripts/run_brief.py\n' },
      { match: 'git ls-tree', stdout: 'projects/daily-mail-brief/scripts/run_brief.py\n' },
      { match: 'git checkout', stdout: '' },
      { match: 'git clean', stdout: '' },
    ], calls);
    const { bb } = makeLockFake(calls);

    const recentActivityFn = async () => [];
    const readActiveFn = async () => [];

    const result = await attemptCodeFix(makeProposal(), evidence, {
      execFn: exec, runner: okRunner, blackboardFn: bb, recentActivityFn, readActiveFn, withBuildLockFn, gitGuardFn,
      sameRunAppliedFiles: ['projects/daily-mail-brief/scripts/run_brief.py'],
    });

    assert.equal(result.outcome, 'code-fix-skipped-same-run-overlap');
    assert.match(result.reason, /Same-run overlap/i);
    assert.match(result.reason, /run_brief\.py/);
    // hardRevert ran: scoped checkout at preFixHead, no commit, no push.
    assert.ok(calls.some((c) => c.command.startsWith('git checkout') && c.command.includes('abc1111')));
    assert.equal(calls.some((c) => c.command.startsWith('git commit')), false);
    assert.equal(calls.some((c) => c.command.startsWith('git push')), false);

    const raw = await readFile(join(dir, 'self-improver-audit.jsonl'), 'utf8');
    const record = JSON.parse(raw.trim());
    assert.equal(record.action, 'code-fix-skipped-same-run-overlap');
    assert.deepEqual(record.files_changed, ['projects/daily-mail-brief/scripts/run_brief.py']);
  });

  it('sameRunAppliedFiles empty/absent has no effect on an otherwise-applied fix', async () => {
    await createTempSkill(dir, 'daily-mail-brief', '---\ncwd: "D:/fake-repo/projects/daily-mail-brief"\ncmd: "python scripts/run_brief.py"\n---\n\nBody.');
    let postWorkerStatus = false;
    const calls: ExecCall[] = [];
    const exec = makeExec([
      ...baseHandlers(),
      {
        match: 'git status --porcelain', stdout: () => {
          if (!postWorkerStatus) { postWorkerStatus = true; return ''; }
          return ' M projects/daily-mail-brief/scripts/run_brief.py\n';
        },
      },
      { match: 'git rev-parse HEAD', stdout: 'abc1111\n' },
      { match: 'git diff --numstat', stdout: '5\t1\tprojects/daily-mail-brief/scripts/run_brief.py\n' },
      { match: `${resolvePythonForTest()} -m py_compile`, stdout: '' },
      { match: 'git ls-files', stdout: '' },
      { match: 'git diff --cached --name-only', stdout: 'projects/daily-mail-brief/scripts/run_brief.py\n' },
      { match: 'git add -A', stdout: '' },
      { match: 'git commit -F', stdout: '[master abc9999] autonomous-code-fix: daily-mail-brief-fix\n' },
      { match: 'git push origin master', stdout: '' },
    ], calls);
    const { bb } = makeLockFake(calls);

    const recentActivityFn = async () => [];
    const readActiveFn = async () => [];

    // Empty array: same shape the orchestrator sends for the FIRST fix of a run.
    const result = await attemptCodeFix(makeProposal(), evidence, {
      execFn: exec, runner: okRunner, blackboardFn: bb, recentActivityFn, readActiveFn, withBuildLockFn, gitGuardFn,
      sameRunAppliedFiles: [],
    });

    assert.equal(result.outcome, 'applied-code-fix');
    assert.deepEqual(result.filesChanged, ['projects/daily-mail-brief/scripts/run_brief.py']);
    // Every other test in this suite omits sameRunAppliedFiles entirely and already proves
    // the undefined case applies cleanly (e.g. the happy-path test above).
  });

  // ---------------------------------------------------------------------------
  // Git-optional gate (2026-08-31, the git-optional spec §4
  // spec amendment 2026-08-31-A)
  // ---------------------------------------------------------------------------

  it('skips (git-disabled) when the guard returns allowed: false — code-fix lane not attempted', async () => {
    await createTempSkill(dir, 'daily-mail-brief', '---\ncwd: "D:/fake-repo/projects/daily-mail-brief"\ncmd: "python scripts/run_brief.py"\n---\n\nBody.');
    const calls: ExecCall[] = [];
    const exec = makeExec([
      ...baseHandlers(),
      { match: 'git status --porcelain', stdout: ' M pa/src/some-file.ts\n' },
      { match: 'git rev-parse HEAD', stdout: 'abc1111\n' },
      { match: 'git diff --numstat', stdout: '' },
    ], calls);
    const { bb } = makeLockFake(calls);

    const recentActivityFn = async () => [];

    // Guard returns not allowed: the entire code-fix lane must skip.
    const blockingGuardFn = async () => ({ allowed: false, reason: 'git_workflow.enabled is false' } as const);
    const result = await attemptCodeFix(makeProposal(), evidence, { execFn: exec, runner: okRunner, blackboardFn: bb, recentActivityFn, withBuildLockFn, gitGuardFn: blockingGuardFn });

    assert.equal(result.outcome, 'code-fix-skipped-git-disabled');
    assert.match(result.reason, /Git not allowed/);
    assert.match(result.reason, /git_workflow.enabled is false/);
    // Guard blocked before any git commands: no calls made (the quiet-tree
    // check runs after the guard in the production code).
    assert.equal(calls.length, 0);

    const raw = await readFile(join(dir, 'self-improver-audit.jsonl'), 'utf8');
    const record = JSON.parse(raw.trim());
    assert.equal(record.action, 'code-fix-skipped-git-disabled');
    assert.match(record.reason, /git_workflow.enabled is false/);
  });
});

// ---------------------------------------------------------------------------
// Scoped verification gate matrix (2026-08-23, WP-J2a,
// the alerts-wave spec) — a fix may only skip a gate that its own touched
// paths provably cannot affect. Each case below pins one row of the matrix and asserts the
// 'Gates run: ...' text (gatesSuffixText) recorded into the audit trail's reason field.
// ---------------------------------------------------------------------------

describe('WP-J2a: scoped verification gate matrix', () => {
  it('touched only a project .py file → runs py_compile + project pytest, never pa npm build/test', async () => {
    await createTempSkill(dir, 'daily-mail-brief', '---\ncwd: "D:/fake-repo/projects/daily-mail-brief"\ncmd: "python scripts/run_brief.py"\n---\n\nBody.');
    let postWorkerStatus = false;
    const calls: ExecCall[] = [];
    const exec = makeExec([
      ...baseHandlers(),
      {
        match: 'git status --porcelain', stdout: () => {
          if (!postWorkerStatus) { postWorkerStatus = true; return ''; }
          return ' M projects/daily-mail-brief/scripts/run_brief.py\n';
        },
      },
      { match: 'git rev-parse HEAD', stdout: 'abc1111\n' },
      { match: 'git diff --numstat', stdout: '5\t1\tprojects/daily-mail-brief/scripts/run_brief.py\n' },
      { match: `${resolvePythonForTest()} -m py_compile`, stdout: '' },
      { match: 'git ls-files', stdout: '' },
      { match: 'git diff --cached --name-only', stdout: 'projects/daily-mail-brief/scripts/run_brief.py\n' },
      { match: 'git add -A', stdout: '' },
      { match: 'git commit -F', stdout: '[master abc9999] autonomous-code-fix: daily-mail-brief-fix\n' },
      { match: 'git push origin master', stdout: '' },
    ], calls);
    const { bb } = makeLockFake(calls);
    const recentActivityFn = async () => [];
    const readActiveFn = async () => [];

    const result = await attemptCodeFix(makeProposal(), evidence, { execFn: exec, runner: okRunner, blackboardFn: bb, recentActivityFn, readActiveFn, withBuildLockFn, gitGuardFn });

    assert.equal(result.outcome, 'applied-code-fix');
    assert.ok(calls.some((c) => c.command.startsWith(`${resolvePythonForTest()} -m py_compile`)));
    assert.equal(calls.some((c) => c.command === 'npm run build' || c.command === 'npm test'), false);

    const raw = await readFile(join(dir, 'self-improver-audit.jsonl'), 'utf8');
    const record = JSON.parse(raw.trim());
    assert.match(record.reason, /Gates run:.*py-compile/);
    assert.match(record.reason, /Gates run:.*project-pytest/);
  });

  it('touched a pa/ non-python file → runs the pa build+test arm only', async () => {
    await createTempSkill(dir, 'daily-mail-brief', '---\ncwd: "D:/fake-repo/projects/daily-mail-brief"\ncmd: "python scripts/run_brief.py"\n---\n\nBody.');
    let postWorkerStatus = false;
    const calls: ExecCall[] = [];
    const exec = makeExec([
      ...baseHandlers(),
      {
        match: 'git status --porcelain', stdout: () => {
          if (!postWorkerStatus) { postWorkerStatus = true; return ''; }
          return ' M pa/src/example-fixed-module.ts\n';
        },
      },
      { match: 'git rev-parse HEAD', stdout: 'abc1111\n' },
      { match: 'git diff --numstat', stdout: '5\t1\tpa/src/example-fixed-module.ts\n' },
      { match: 'npm run build', stdout: '' },
      { match: 'npm test', stdout: '# tests 620\n# pass 620\n# fail 0\n# skipped 0\n' },
      { match: 'git diff --cached --name-only', stdout: 'pa/src/example-fixed-module.ts\n' },
      { match: 'git add -A', stdout: '' },
      { match: 'git commit -F', stdout: '[master abc9999] autonomous-code-fix: daily-mail-brief-fix\n' },
      { match: 'git push origin master', stdout: '' },
    ], calls);
    const { bb } = makeLockFake(calls);
    const recentActivityFn = async () => [];
    const readActiveFn = async () => [];

    const result = await attemptCodeFix(makeProposal(), evidence, { execFn: exec, runner: okRunner, blackboardFn: bb, recentActivityFn, readActiveFn, withBuildLockFn, gitGuardFn });

    assert.equal(result.outcome, 'applied-code-fix');
    assert.ok(calls.some((c) => c.command === 'npm run build'));
    assert.ok(calls.some((c) => c.command === 'npm test'));
    assert.equal(calls.some((c) => c.command.includes('py_compile')), false);

    const raw = await readFile(join(dir, 'self-improver-audit.jsonl'), 'utf8');
    const record = JSON.parse(raw.trim());
    assert.match(record.reason, /Gates run: pa-node\./);
    assert.doesNotMatch(record.reason, /pa-pytest/);
  });

  it('touched a pa/scripts/**.py file → runs BOTH the pa node arm and pytest pa/scripts/tests', async () => {
    await createTempSkill(dir, 'daily-mail-brief', '---\ncwd: "D:/fake-repo/projects/daily-mail-brief"\ncmd: "python scripts/run_brief.py"\n---\n\nBody.');
    let postWorkerStatus = false;
    let paPyCall = 0;
    const calls: ExecCall[] = [];
    const exec = makeExec([
      ...baseHandlers(),
      {
        match: 'git status --porcelain', stdout: () => {
          if (!postWorkerStatus) { postWorkerStatus = true; return ''; }
          return ' M pa/scripts/example_fixed.py\n';
        },
      },
      { match: 'git rev-parse HEAD', stdout: 'abc1111\n' },
      { match: 'git diff --numstat', stdout: '5\t1\tpa/scripts/example_fixed.py\n' },
      { match: 'npm run build', stdout: '' },
      { match: 'npm test', stdout: '# tests 620\n# pass 620\n# fail 0\n# skipped 0\n' },
      {
        match: `${resolvePythonForTest()} -m pytest pa/scripts/tests`, stdout: () => {
          paPyCall++;
          return '12 passed';
        },
      },
      { match: 'git diff --cached --name-only', stdout: 'pa/scripts/example_fixed.py\n' },
      { match: 'git add -A', stdout: '' },
      { match: 'git commit -F', stdout: '[master abc9999] autonomous-code-fix: daily-mail-brief-fix\n' },
      { match: 'git push origin master', stdout: '' },
    ], calls);
    const { bb } = makeLockFake(calls);
    const recentActivityFn = async () => [];
    const readActiveFn = async () => [];

    const result = await attemptCodeFix(makeProposal(), evidence, { execFn: exec, runner: okRunner, blackboardFn: bb, recentActivityFn, readActiveFn, withBuildLockFn, gitGuardFn });

    assert.equal(result.outcome, 'applied-code-fix');
    assert.ok(calls.some((c) => c.command === 'npm run build'));
    assert.ok(calls.some((c) => c.command === 'npm test'));
    assert.ok(paPyCall >= 1, 'expected the pa/scripts/tests pytest arm to run');

    const raw = await readFile(join(dir, 'self-improver-audit.jsonl'), 'utf8');
    const record = JSON.parse(raw.trim());
    assert.match(record.reason, /Gates run:.*pa-node/);
    assert.match(record.reason, /Gates run:.*pa-pytest/);
  });

});

// ---------------------------------------------------------------------------
// Maintenance-job targets (2026-08-23, WP-J2a) — a proposal with
// target_kind: 'maintenance-job' has no skill.md to load; its "target" is a declared
// MaintenanceJob whose source file is code_target. loadSkill and the cwd guard are skipped
// entirely for this branch.
// ---------------------------------------------------------------------------

describe('WP-J2a: maintenance-job targets', () => {
  const jobProposal: DraftProposal = {
    name: 'restore-drill-alert-fix',
    reason: 'restore-drill: 5 alerts in 7d — ENOENT run_restore_drill.py',
    source_message_ids: [],
    frontmatter: {},
    prompt: '(unused for code fixes)',
    target_skill: 'restore-drill',
    target_kind: 'maintenance-job',
    code_target: 'pa/src/lib/maintenance/jobs/restore-drill.ts',
  };

  it('happy path: skips loadSkill entirely, briefs the job+ledger error, commits as maintenance-job, audits target_kind', async () => {
    // Deliberately NO createTempSkill('restore-drill', ...) call — if attemptCodeFix mistakenly
    // called loadSkill for this proposal, it would fail to find a skill.md and the outcome
    // would be 'code-fix-skipped-no-target', not 'applied-code-fix'. Reaching success here IS
    // the proof loadSkill was never on the critical path.
    let postWorkerStatus = false;
    const calls: ExecCall[] = [];
    let capturedBrief = '';
    let capturedCommitMessage = '';
    const jobEvidence: FailureRecord[] = [
      { skillName: 'restore-drill', error: 'ENOENT: pa/scripts/run_restore_drill.py', timestamp: '2026-08-20T00:00:00Z', duration: 0, worker: 'census' },
    ];
    const baseExec = makeExec([
      ...baseHandlers(),
      {
        match: 'git status --porcelain', stdout: () => {
          if (!postWorkerStatus) { postWorkerStatus = true; return ''; }
          return ' M pa/src/lib/maintenance/jobs/restore-drill.ts\n';
        },
      },
      { match: 'git rev-parse HEAD', stdout: 'abc1111\n' },
      { match: 'git diff --numstat', stdout: '5\t1\tpa/src/lib/maintenance/jobs/restore-drill.ts\n' },
      { match: 'npm run build', stdout: '' },
      { match: 'npm test', stdout: '# tests 620\n# pass 620\n# fail 0\n# skipped 0\n' },
      { match: 'git diff --cached --name-only', stdout: 'pa/src/lib/maintenance/jobs/restore-drill.ts\n' },
      { match: 'git add -A', stdout: '' },
      { match: 'git push origin master', stdout: '' },
    ], calls);
    // git commit -F writes a REAL temp file via the real fs/promises writeFile (not mocked) —
    // intercept the command here to read that file's actual content and prove the commit
    // message shape, rather than adding a generic handler that can't see the file body.
    const exec: ExecFn = async (command, opts) => {
      if (command.startsWith('git commit -F')) {
        calls.push({ command, cwd: opts?.cwd });
        const m = command.match(/git commit -F "([^"]+)"/);
        if (m) capturedCommitMessage = readFileSync(m[1], 'utf8');
        return { stdout: '[master abc9999] autonomous-code-fix: maintenance-job restore-drill\n', stderr: '' };
      }
      return baseExec(command, opts);
    };
    const runner = async (brief: string) => {
      capturedBrief = brief;
      return { result: { success: true, output: 'Fixed it.', exitCode: 0 as number | null }, worker: 'zclaude' };
    };
    const { bb } = makeLockFake(calls);
    const recentActivityFn = async () => [];
    const readActiveFn = async () => [];

    const result = await attemptCodeFix(jobProposal, jobEvidence, { execFn: exec, runner, blackboardFn: bb, recentActivityFn, readActiveFn, withBuildLockFn, gitGuardFn });

    assert.equal(result.outcome, 'applied-code-fix');
    assert.match(capturedBrief, /Declared maintenance job: restore-drill/);
    assert.match(capturedBrief, /Job file: pa\/src\/lib\/maintenance\/jobs\/restore-drill\.ts/);
    assert.match(capturedBrief, /Ledger error: ENOENT/);
    assert.match(capturedCommitMessage, /^autonomous-code-fix: maintenance-job restore-drill/);

    const raw = await readFile(join(dir, 'self-improver-audit.jsonl'), 'utf8');
    const record = JSON.parse(raw.trim());
    assert.equal(record.action, 'applied-code-fix');
    assert.equal(record.target_kind, 'maintenance-job');
    assert.equal(record.target_skill, 'restore-drill');
  });

  it('rejection: code_target not under pa/src/lib/maintenance/jobs/ → code-fix-skipped-no-target, no worker dispatched', async () => {
    const badProposal: DraftProposal = { ...jobProposal, code_target: 'pa/src/telegram.ts' };
    let workerCalled = false;
    const runner = async (...args: any[]) => { workerCalled = true; return okRunner(); };
    const exec = makeExec([...baseHandlers()]);

    const result = await attemptCodeFix(badProposal, evidence, { execFn: exec, runner, withBuildLockFn, gitGuardFn });

    assert.equal(result.outcome, 'code-fix-skipped-no-target');
    assert.match(result.reason, /not under pa\/src\/lib\/maintenance\/jobs\//);
    assert.equal(workerCalled, false);

    const raw = await readFile(join(dir, 'self-improver-audit.jsonl'), 'utf8');
    const record = JSON.parse(raw.trim());
    assert.equal(record.action, 'code-fix-skipped-worker-failed');
    assert.equal(record.target_kind, 'maintenance-job');
  });
});

// ---------------------------------------------------------------------------
// W-C8 (AI-156 Wave C, C2c): the verification gate (F3) claims @build via
// withBuildLock for its duration. V16's hard constraint is that the claim must stay
// below the quiet-tree gate (readActiveFn) — a claim taken any earlier would make
// code-fixer read its own reservation and skip itself every night. This is the one
// test in the suite that supplies a RECORDING withBuildLockFn instead of the shared
// pass-through, to prove both the ordering and the wrapping.
// ---------------------------------------------------------------------------

describe('attemptCodeFix — verification gate holds @build (W-C8)', () => {
  it("claims @build only for F3: after readActiveFn, wrapping the gate's npm run build/npm test calls", async () => {
    await createTempSkill(dir, 'daily-mail-brief', '---\ncwd: "D:/fake-repo/projects/daily-mail-brief"\ncmd: "python scripts/run_brief.py"\n---\n\nBody.');
    let postWorkerStatus = false;
    const calls: ExecCall[] = [];
    const order: string[] = [];
    const exec = makeExec([
      ...baseHandlers(),
      {
        match: 'git status --porcelain', stdout: () => {
          if (!postWorkerStatus) { postWorkerStatus = true; return ''; }
          return ' M pa/src/example-fixed-module.ts\n';
        },
      },
      { match: 'git rev-parse HEAD', stdout: 'abc1111\n' },
      { match: 'git diff --numstat', stdout: '5\t1\tpa/src/example-fixed-module.ts\n' },
      { match: 'npm run build', stdout: () => { order.push('exec:npm-run-build'); return ''; } },
      { match: 'npm test', stdout: () => { order.push('exec:npm-test'); return '# tests 620\n# pass 620\n# fail 0\n# skipped 0\n'; } },
      { match: 'git diff --cached --name-only', stdout: 'pa/src/example-fixed-module.ts\n' },
      { match: 'git add -A', stdout: '' },
      { match: 'git commit -F', stdout: '[master abc9999] autonomous-code-fix: daily-mail-brief-fix\n' },
      { match: 'git push origin master', stdout: '' },
    ], calls);
    const { bb } = makeLockFake(calls);
    const recentActivityFn = async () => [];
    const readActiveFn = async () => { order.push('readActiveFn'); return []; };
    const recordingWithBuildLockFn: typeof withBuildLock = async (_label, fn) => {
      order.push('withBuildLockFn:start');
      const result = await fn();
      order.push('withBuildLockFn:end');
      return result;
    };

    const result = await attemptCodeFix(makeProposal(), evidence, {
      execFn: exec, runner: okRunner, blackboardFn: bb, recentActivityFn, readActiveFn,
      withBuildLockFn: recordingWithBuildLockFn,
      gitGuardFn,
    });

    assert.equal(result.outcome, 'applied-code-fix');
    // readActiveFn (the quiet-tree gate, code-fixer.ts:820) is consulted before
    // withBuildLockFn is ever called (V16's hard constraint), and the gate's
    // exec('npm run build') / exec('npm test') calls land strictly BETWEEN
    // withBuildLockFn's start and end — the lock genuinely wraps the verification
    // step, it does not just decorate the call.
    // Pin re-anchored 2026-11-29 (stranger-paths wave): readActiveFn is now read TWICE —
    // the pre-flight gate AND the post-flight stranger partition (a reservation claimed
    // while the coding worker ran must be seen, so the post-flight read must be fresh) —
    // both still strictly before the @build claim.
    assert.deepEqual(order, [
      'readActiveFn',
      'readActiveFn',
      'withBuildLockFn:start',
      'exec:npm-run-build',
      'exec:npm-test',
      'withBuildLockFn:end',
    ]);
  });
});

// ---------------------------------------------------------------------------
// git-workflow lock (2026-08-05) — attemptCodeFix must take the same
// exclusive_resource blackboard lock the commit/push/push-public/
// investigate-flagged/update-brain skill family uses (pa/src/commands/run.ts),
// so a nightly autonomous fix can never race a concurrent manual /commit or
// /push. See the nightly lock-isolation plan (internal).
// ---------------------------------------------------------------------------

describe('attemptCodeFix — git-workflow lock', () => {
  it('acquires the exact skill-exclusive:git-workflow resource after repoRoot/branch resolve, before the quiet-tree gate (pin re-anchored 2026-11-29 stranger-paths wave: the gate\'s status command gained --untracked-files=all)', async () => {
    await createTempSkill(dir, 'daily-mail-brief', '---\ncwd: "D:/fake-repo/projects/daily-mail-brief"\ncmd: "python scripts/run_brief.py"\n---\n\nBody.');
    const calls: ExecCall[] = [];
    const { bb, state } = makeLockFake(calls);
    const exec = makeExec([
      ...baseHandlers(),
      { match: 'git status --porcelain', stdout: ' M projects/other-thing/scratch.py\n' },
      { match: 'git rev-parse HEAD', stdout: 'abc1111\n' },
    ], calls);

    const recentActivityFn = async () => [];
    const readActiveFn = async () => [];

    await attemptCodeFix(makeProposal(), evidence, { execFn: exec, runner: okRunner, blackboardFn: bb, recentActivityFn, readActiveFn, withBuildLockFn, gitGuardFn });

    assert.equal(state.acquireCalls.length, 1);
    assert.equal(state.acquireCalls[0].resource, exclusiveLockKey(GIT_WORKFLOW_RESOURCE));
    assert.equal(state.acquireCalls[0].resource, 'skill-exclusive:git-workflow');

    const cmds = calls.map((c) => c.command);
    const acquireIdx = cmds.findIndex((c) => c.startsWith('lock-acquire:'));
    // Re-anchored 2026-11-29 (stranger-paths wave): getWorkingTreePaths' status command grew
    // `--untracked-files=all` (every untracked FILE its own porcelain entry), so the
    // exact-string pin moved to a prefix pin. The asserted intent — the git-workflow lock is
    // acquired BEFORE the quiet-tree gate's status call — is unchanged.
    const statusIdx = cmds.findIndex((c) => c.startsWith('git status --porcelain'));
    assert.ok(acquireIdx >= 0, `expected a lock-acquire call, got: ${cmds.join(' | ')}`);
    assert.ok(statusIdx > acquireIdx, `expected the quiet-tree gate after lock-acquire, got: ${cmds.join(' | ')}`);
  });

  it('returns code-fix-skipped-git-lock-busy, audits it, and never runs the F4 dirty check or any mutating git command when the lock is busy', async () => {
    await createTempSkill(dir, 'daily-mail-brief', '---\ncwd: "D:/fake-repo/projects/daily-mail-brief"\ncmd: "python scripts/run_brief.py"\n---\n\nBody.');
    const calls: ExecCall[] = [];
    const { bb } = makeLockFake(calls, { acquire: false });
    const exec = makeExec([...baseHandlers()], calls);
    let workerCalled = false;
    const runner = async (...args: any[]) => { workerCalled = true; return okRunner(); };

    const result = await attemptCodeFix(makeProposal(), evidence, { execFn: exec, runner, blackboardFn: bb, withBuildLockFn, gitGuardFn });

    assert.equal(result.outcome, 'code-fix-skipped-git-lock-busy');
    assert.equal(workerCalled, false);
    assert.equal(calls.some((c) => c.command === 'git status --porcelain'), false);
    assert.equal(calls.some((c) => c.command.startsWith('git commit')), false);
    assert.equal(calls.some((c) => c.command.startsWith('git push')), false);
    assert.equal(calls.some((c) => c.command.startsWith('git reset')), false);

    const raw = await readFile(join(dir, 'self-improver-audit.jsonl'), 'utf8');
    const record = JSON.parse(raw.trim());
    assert.equal(record.action, 'code-fix-skipped-git-lock-busy');
  });

  type Branch = 'concurrent-activity' | 'worker-failed' | 'no-changes' | 'reverted-protected-path' | 'reverted-verification-failed' | 'applied-happy-path';

  const EXPECTED_OUTCOMES: Record<Branch, string> = {
    'concurrent-activity': 'code-fix-skipped-concurrent-activity',
    'worker-failed': 'code-fix-skipped-worker-failed',
    'no-changes': 'code-fix-skipped-no-changes',
    'reverted-protected-path': 'code-fix-reverted',
    'reverted-verification-failed': 'code-fix-reverted',
    'applied-happy-path': 'applied-code-fix',
  };

  function buildBranchFixture(branch: Branch): { exec: ExecFn; runner: typeof okRunner; calls: ExecCall[]; recentActivityFn?: () => Promise<string[]>; readActiveFn?: () => Promise<Reservation[]> } {
    const calls: ExecCall[] = [];
    let postWorkerStatus = false;
    switch (branch) {
      case 'concurrent-activity':
        return {
          calls, runner: okRunner,
          exec: makeExec([
            ...baseHandlers(),
            { match: 'git status --porcelain', stdout: ' M projects/daily-mail-brief/scratch.py\n' },
            { match: 'git rev-parse HEAD', stdout: 'abc1111\n' },
          ], calls),
          // WP-E (phase 1, target-scoped gate): a recent edit must overlap the fix target
          // (projects/daily-mail-brief, from the skill's cwd) to trigger this outcome — an
          // unrelated path no longer blocks. Spec gap: the WP-E spec names only the :882-903
          // and :1656-1668 edits to this file as needed for "every existing attemptCodeFix
          // call keeps working without the new options"; this third call site (same pattern,
          // unrelated-path recentActivity) was not listed and broke red under the new gate.
          // Fixed here by the same substitution the spec prescribes at the other two sites.
          recentActivityFn: async () => ['projects/daily-mail-brief/scratch.py'],
          readActiveFn: async () => [],
        };
      case 'worker-failed':
        return {
          calls, runner: failRunner,
          exec: makeExec([
            ...baseHandlers(),
            { match: 'git status --porcelain', stdout: '' },
            { match: 'git rev-parse HEAD', stdout: 'abc1111\n' },
          ], calls),
          recentActivityFn: async () => [],
          readActiveFn: async () => [],
        };
      case 'no-changes':
        return {
          calls, runner: okRunner,
          exec: makeExec([
            ...baseHandlers(),
            { match: 'git status --porcelain', stdout: '' },
            { match: 'git rev-parse HEAD', stdout: 'abc1111\n' },
          ], calls),
          recentActivityFn: async () => [],
          readActiveFn: async () => [],
        };
      case 'reverted-protected-path':
        return {
          calls, runner: okRunner,
          exec: makeExec([
            ...baseHandlers(),
            {
              match: 'git status --porcelain', stdout: () => {
                if (!postWorkerStatus) { postWorkerStatus = true; return ''; }
                return ' M pa/src/validator.ts\n M projects/daily-mail-brief/scripts/run_brief.py\n';
              },
            },
            { match: 'git rev-parse HEAD', stdout: 'abc1111\n' },
            { match: 'git ls-files', stdout: 'pa/src/validator.ts\n' },
            { match: 'git ls-tree --name-only', stdout: 'pa/src/validator.ts\nprojects/daily-mail-brief/scripts/run_brief.py\n' },
            { match: 'git checkout', stdout: '' },
            { match: 'git reset --hard', stdout: '' },
            { match: 'git clean -fd', stdout: '' },
          ], calls),
          recentActivityFn: async () => [],
          readActiveFn: async () => [],
        };
      case 'reverted-verification-failed':
        // 2026-08-23 (WP-J2a scoped verification): pa/ touched, not a project-only path, so the
        // pa-node gate (the one that fails here) actually runs.
        return {
          calls, runner: okRunner,
          exec: makeExec([
            ...baseHandlers(),
            {
              match: 'git status --porcelain', stdout: () => {
                if (!postWorkerStatus) { postWorkerStatus = true; return ''; }
                return ' M pa/src/example-fixed-module.ts\n';
              },
            },
            { match: 'git rev-parse HEAD', stdout: 'abc1111\n' },
            { match: 'git ls-files', stdout: 'pa/src/example-fixed-module.ts\n' },
            { match: 'git ls-tree --name-only', stdout: 'pa/src/example-fixed-module.ts\n' },
            { match: 'git diff --numstat', stdout: '5\t1\tpa/src/example-fixed-module.ts\n' },
            { match: 'npm run build', stdout: '' },
            { match: 'npm test', reject: 'Command failed: npm test\n# fail 3' },
            { match: 'git checkout', stdout: '' },
            { match: 'git reset --hard', stdout: '' },
            { match: 'git clean -fd', stdout: '' },
          ], calls),
          recentActivityFn: async () => [],
          readActiveFn: async () => [],
        };
      case 'applied-happy-path':
        return {
          calls, runner: okRunner,
          exec: makeExec([
            ...baseHandlers(),
            {
              match: 'git status --porcelain', stdout: () => {
                if (!postWorkerStatus) { postWorkerStatus = true; return ''; }
                return ' M projects/daily-mail-brief/scripts/run_brief.py\n';
              },
            },
            { match: 'git rev-parse HEAD', stdout: 'abc1111\n' },
            { match: 'git diff --numstat', stdout: '5\t1\tprojects/daily-mail-brief/scripts/run_brief.py\n' },
            { match: `${resolvePythonForTest()} -m py_compile`, stdout: '' },
            { match: 'git ls-files', stdout: '' },
            { match: 'git diff --cached --name-only', stdout: 'projects/daily-mail-brief/scripts/run_brief.py\n' },
            { match: 'git add -A', stdout: '' },
            { match: 'git commit -F', stdout: '[master abc9999] autonomous-code-fix: daily-mail-brief-fix\n' },
            { match: 'git push origin master', stdout: '' },
          ], calls),
          recentActivityFn: async () => [],
          readActiveFn: async () => [],
        };
    }
  }

  for (const branch of Object.keys(EXPECTED_OUTCOMES) as Branch[]) {
    it(`releases the lock exactly once after outcome '${EXPECTED_OUTCOMES[branch]}' (${branch})`, async () => {
      await createTempSkill(dir, 'daily-mail-brief', '---\ncwd: "D:/fake-repo/projects/daily-mail-brief"\ncmd: "python scripts/run_brief.py"\n---\n\nBody.');
      const { exec, runner, calls, recentActivityFn, readActiveFn } = buildBranchFixture(branch);
      const { bb, state } = makeLockFake(calls);

      const result = await attemptCodeFix(makeProposal(), evidence, { execFn: exec, runner, blackboardFn: bb, recentActivityFn, readActiveFn, withBuildLockFn, gitGuardFn });

      assert.equal(result.outcome, EXPECTED_OUTCOMES[branch]);
      assert.equal(state.acquireCalls.length, 1);
      assert.equal(state.releaseCalls, 1);
      assert.equal(state.held, false);

      if (branch === 'applied-happy-path') {
        const cmds = calls.map((c) => c.command);
        assert.equal(cmds[cmds.length - 1], 'lock-release:skill-exclusive:git-workflow', `expected release to be last, got: ${cmds.join(' | ')}`);
      }
    });
  }

  it('releases the lock even when an unexpected exec error propagates as a thrown rejection', async () => {
    await createTempSkill(dir, 'daily-mail-brief', '---\ncwd: "D:/fake-repo/projects/daily-mail-brief"\ncmd: "python scripts/run_brief.py"\n---\n\nBody.');
    const calls: ExecCall[] = [];
    const { bb, state } = makeLockFake(calls);
    const exec = makeExec([
      ...baseHandlers(),
      { match: 'git rev-parse HEAD', stdout: 'abc1111\n' },
      { match: 'git status --porcelain', reject: 'unexpected git failure' },
    ], calls);

    const recentActivityFn = async () => [];
    const readActiveFn = async () => [];

    await assert.rejects(
      () => attemptCodeFix(makeProposal(), evidence, { execFn: exec, runner: okRunner, blackboardFn: bb, recentActivityFn, readActiveFn, withBuildLockFn, gitGuardFn }),
      /unexpected git failure/
    );

    assert.equal(state.releaseCalls, 1);
    assert.equal(state.held, false);
  });

  it('heartbeats the lock repeatedly during a long-running worker and stops once attemptCodeFix returns', async () => {
    await createTempSkill(dir, 'daily-mail-brief', '---\ncwd: "D:/fake-repo/projects/daily-mail-brief"\ncmd: "python scripts/run_brief.py"\n---\n\nBody.');
    const calls: ExecCall[] = [];
    const { bb, state } = makeLockFake(calls);
    const exec = makeExec([
      ...baseHandlers(),
      { match: 'git status --porcelain', stdout: '' },
      { match: 'git rev-parse HEAD', stdout: 'abc1111\n' },
    ], calls);
    const slowRunner = async () => {
      await new Promise((r) => setTimeout(r, 120));
      return okRunner();
    };

    const recentActivityFn = async () => [];
    const readActiveFn = async () => [];

    const result = await attemptCodeFix(
      makeProposal(), evidence,
      { execFn: exec, runner: slowRunner, blackboardFn: bb, lockHeartbeatMs: 20, recentActivityFn, readActiveFn, withBuildLockFn, gitGuardFn },
    );

    assert.equal(result.outcome, 'code-fix-skipped-no-changes');
    assert.ok(state.heartbeatCalls >= 3, `expected several heartbeats during a 120ms run at 20ms interval, got ${state.heartbeatCalls}`);

    const heartbeatsAtReturn = state.heartbeatCalls;
    await new Promise((r) => setTimeout(r, 60));
    assert.equal(state.heartbeatCalls, heartbeatsAtReturn, 'heartbeat must stop once attemptCodeFix has returned');
  });

  it('with no blackboardFn injected, the real singleton default wiring still produces the expected fast non-git outcome on a concurrent-activity fixture', async () => {
    await createTempSkill(dir, 'daily-mail-brief', '---\ncwd: "D:/fake-repo/projects/daily-mail-brief"\ncmd: "python scripts/run_brief.py"\n---\n\nBody.');
    const exec = makeExec([
      ...baseHandlers(),
      { match: 'git rev-parse HEAD', stdout: 'abc1111\n' },
      { match: 'git status --porcelain', stdout: ' M projects/daily-mail-brief/scratch.py\n' },
    ]);

    const recentActivityFn = async () => ['projects/daily-mail-brief/scratch.py'];
    const readActiveFn = async () => [];
    const result = await attemptCodeFix(makeProposal(), evidence, { execFn: exec, runner: okRunner, recentActivityFn, readActiveFn, withBuildLockFn, gitGuardFn });

    assert.equal(result.outcome, 'code-fix-skipped-concurrent-activity');
  });

  // D2 (2026-08-23): startLockRenewal's onLost sets a flag checked right after
  // workerPaths is computed (and the no-changes guard passes), before the
  // stranger-overlap guard — a lost lock hard-reverts the worker's own paths
  // and reuses the existing code-fix-skipped-concurrent-activity outcome (C14:
  // no new closed-union member).
  it('a lock-lost mid-run hard-reverts worker paths and returns code-fix-skipped-concurrent-activity', async () => {
    await createTempSkill(dir, 'daily-mail-brief', '---\ncwd: "D:/fake-repo/projects/daily-mail-brief"\ncmd: "python scripts/run_brief.py"\n---\n\nBody.');
    const calls: ExecCall[] = [];
    let postWorkerStatus = false;
    const exec = makeExec([
      ...baseHandlers(),
      {
        match: 'git status --porcelain', stdout: () => {
          if (!postWorkerStatus) { postWorkerStatus = true; return ''; }
          return ' M projects/daily-mail-brief/scripts/run_brief.py\n';
        },
      },
      { match: 'git rev-parse HEAD', stdout: 'abc1111\n' },
      { match: 'git ls-files', stdout: 'projects/daily-mail-brief/scripts/run_brief.py\n' },
      { match: 'git ls-tree', stdout: 'projects/daily-mail-brief/scripts/run_brief.py\n' },
      { match: 'git checkout', stdout: '' },
    ], calls);

    const { bb } = makeLockFake(calls);
    // Force the fake's heartbeat to report the row purged — mirrors
    // blackboard.test.ts's own onLost("purged") case, but through the fake
    // client (no real file-lock contention here, unlike the real-singleton
    // integration tests in run-exclusive-lock.test.ts / catchup-lock.test.ts).
    const originalUpdateHeartbeat = bb.updateHeartbeat;
    bb.updateHeartbeat = async (...args: Parameters<typeof originalUpdateHeartbeat>) => {
      await originalUpdateHeartbeat(...args);
      return false;
    };

    const slowRunner = async () => {
      await new Promise((r) => setTimeout(r, 120));
      return okRunner();
    };

    const recentActivityFn = async () => [];
    const readActiveFn = async () => [];

    const result = await attemptCodeFix(makeProposal(), evidence, {
      execFn: exec, runner: slowRunner, blackboardFn: bb, lockHeartbeatMs: 20, recentActivityFn, readActiveFn, withBuildLockFn, gitGuardFn,
    });

    assert.equal(result.outcome, 'code-fix-skipped-concurrent-activity');
    assert.match(result.reason, /Lock lost mid-run/i);
    assert.ok(calls.some((c) => c.command.startsWith('git checkout') && c.command.includes('abc1111')));
    assert.equal(calls.some((c) => c.command.startsWith('git commit')), false);
    assert.equal(calls.some((c) => c.command.startsWith('git push')), false);

    const raw = await readFile(join(dir, 'self-improver-audit.jsonl'), 'utf8');
    const record = JSON.parse(raw.trim());
    assert.equal(record.action, 'code-fix-skipped-concurrent-activity');
    assert.match(record.reason, /Lock lost mid-run/i);
  });

  // C18's second named instrument: code-fixer.test.ts's ~12 other cases all
  // inject recentActivityFn, so none of them can see a real C1-class porcelain
  // regression. This case omits it entirely, exercising the REAL
  // recentActivity import against a genuine temp git repo.
  it('the quiet-tree gate defers on a real unstaged edit using the REAL recentActivity (no stub)', async () => {
    const repoDir = await mkdtemp(join(tmpdir(), 'pa-code-fixer-real-activity-'));
    const runGit = (args: string[]) => new Promise<void>((resolve, reject) => {
      const child = spawnChild('git', args, { cwd: repoDir, windowsHide: true, stdio: 'ignore' });
      child.on('close', (code) => (code === 0 ? resolve() : reject(new Error(`git ${args.join(' ')} exited ${code}`))));
      child.on('error', reject);
    });

    try {
      await runGit(['init', '-q', '-b', 'main']);
      await runGit(['config', 'user.email', 'pa-test@example.com']);
      await runGit(['config', 'user.name', 'pa test']);
      const filePath = join(repoDir, 'tracked.txt');
      await writeFileAsync(filePath, 'v1\n', 'utf8');
      await runGit(['add', 'tracked.txt']);
      await runGit(['commit', '-q', '-m', 'initial']);

      // Unstaged edit, mtime forced fresh (within the 15-minute recentActivity window).
      await writeFileAsync(filePath, 'v2\n', 'utf8');
      const now = new Date();
      await utimes(filePath, now, now);

      const repoDirFwd = repoDir.replace(/\\/g, '/');
      await createTempSkill(dir, 'daily-mail-brief', `---\ncwd: "${repoDirFwd}"\ncmd: "python scripts/run_brief.py"\n---\n\nBody.`);

      const exec = makeExec([
        { match: 'git rev-parse --show-toplevel', stdout: `${repoDirFwd}\n` },
        { match: 'git rev-parse --abbrev-ref HEAD', stdout: 'main\n' },
        { match: 'git rev-parse HEAD', stdout: 'abc1111\n' },
        // The FAKE exec's own quiet-tree porcelain check (preExisting) — unrelated
        // to the REAL repo's status, which recentActivity() reads independently.
        { match: 'git status --porcelain', stdout: '' },
      ]);
      const { bb } = makeLockFake();
      const readActiveFn = async () => [];

      const originalCwd = process.cwd();
      process.chdir(repoDir);
      try {
        // recentActivityFn intentionally OMITTED so attemptCodeFix falls back
        // to the real `recentActivity` import (opts.recentActivityFn ?? recentActivity),
        // which resolves the repo root from process.cwd() and shells out to real git.
        const result = await attemptCodeFix(makeProposal(), evidence, { execFn: exec, runner: okRunner, blackboardFn: bb, readActiveFn, withBuildLockFn, gitGuardFn });

        assert.equal(result.outcome, 'code-fix-skipped-concurrent-activity');
        assert.match(result.reason, /Recent non-churn modifications/);
        assert.match(result.reason, /tracked\.txt/);
      } finally {
        process.chdir(originalCwd);
      }
    } finally {
      await rm(repoDir, { recursive: true, force: true }).catch(() => {});
    }
  });
});

describe('parsePorcelainPaths re-export (self-improver.ts:30 depends on this — C12)', () => {
  it('is still exported from code-fixer.js and behaves like the shared git-status parser', () => {
    assert.equal(typeof parsePorcelainPaths, 'function');
    assert.deepEqual(
      parsePorcelainPaths(' M BACKLOG.md\n?? new.md\n'),
      ['BACKLOG.md', 'new.md'],
    );
  });
});

function resolvePythonForTest(): string {
  // Must match whatever code-fixer.ts's runVerificationGate() actually resolves at runtime —
  // NOT a hardcoded 'python'. On the macOS/Linux CI lanes that probes to 'python3', so a
  // hardcoded 'python' left the fake-exec pytest handler unmatched, the gate saw an
  // "unhandled command" as a verification failure, and the fix got spuriously reverted
  // (surfaced as an unhandled `git reset --hard`). Delegate to the real resolver.
  return resolvePythonCommand();
}

// ---------------------------------------------------------------------------
// Target-scoped concurrency gate (phase 1, architecture-foundations spec §4.9, WP-E) —
// reuses this file's local helpers and the failRunner exec handler set of the
// 'skips (worker-failed)' test above: a gate that PASSES lets failRunner run, so the
// outcome 'code-fix-skipped-worker-failed' proves the gate passed.
// ---------------------------------------------------------------------------

describe('target-scoped concurrency gate (phase 1)', () => {
  function passingFixture(calls: ExecCall[] = []): ExecFn {
    return makeExec([
      ...baseHandlers(),
      { match: 'git status --porcelain', stdout: '' },
      { match: 'git rev-parse HEAD', stdout: 'abc1111\n' },
    ], calls);
  }

  it('a reservation on an unrelated path no longer blocks (KNOWN-BAD witness: fails against today\'s gate)', async () => {
    await createTempSkill(dir, 'daily-mail-brief', '---\ncwd: "D:/fake-repo/projects/daily-mail-brief"\ncmd: "python scripts/run_brief.py"\n---\n\nBody.');
    const calls: ExecCall[] = [];
    const exec = passingFixture(calls);
    const { bb } = makeLockFake(calls);
    const recentActivityFn = async () => [];
    const readActiveFn = async () => [
      { id: 'r-other-123', paths: ['projects/other-thing'], session: 'waveA-wp1', note: 'unrelated work', claimedAt: '2026-08-17T12:00:00.000Z', expiresAt: '2026-08-17T13:00:00.000Z' },
    ];

    const result = await attemptCodeFix(makeProposal(), evidence, { execFn: exec, runner: failRunner, blackboardFn: bb, recentActivityFn, readActiveFn, withBuildLockFn, gitGuardFn });

    assert.equal(result.outcome, 'code-fix-skipped-worker-failed');
  });

  it('a reservation on the target dir blocks', async () => {
    await createTempSkill(dir, 'daily-mail-brief', '---\ncwd: "D:/fake-repo/projects/daily-mail-brief"\ncmd: "python scripts/run_brief.py"\n---\n\nBody.');
    const calls: ExecCall[] = [];
    const exec = passingFixture(calls);
    const { bb } = makeLockFake(calls);
    const recentActivityFn = async () => [];
    const readActiveFn = async () => [
      { id: 'r-target-1', paths: ['projects/daily-mail-brief/scripts'], session: 'waveA-wp1', note: 'overlapping work', claimedAt: '2026-08-17T12:00:00.000Z', expiresAt: '2026-08-17T13:00:00.000Z' },
    ];

    const result = await attemptCodeFix(makeProposal(), evidence, { execFn: exec, runner: failRunner, blackboardFn: bb, recentActivityFn, readActiveFn, withBuildLockFn, gitGuardFn });

    assert.equal(result.outcome, 'code-fix-skipped-concurrent-activity');
    assert.match(result.reason, /Active reservations/);
    assert.match(result.reason, /r-target-1/);
  });

  it('a reservation on pa/data/profile.json blocks (churn)', async () => {
    await createTempSkill(dir, 'daily-mail-brief', '---\ncwd: "D:/fake-repo/projects/daily-mail-brief"\ncmd: "python scripts/run_brief.py"\n---\n\nBody.');
    const calls: ExecCall[] = [];
    const exec = passingFixture(calls);
    const { bb } = makeLockFake(calls);
    const recentActivityFn = async () => [];
    const readActiveFn = async () => [
      { id: 'r-churn-1', paths: ['pa/data/profile.json'], session: 'learn_agent', note: 'nightly churn', claimedAt: '2026-08-17T12:00:00.000Z', expiresAt: '2026-08-17T13:00:00.000Z' },
    ];

    const result = await attemptCodeFix(makeProposal(), evidence, { execFn: exec, runner: failRunner, blackboardFn: bb, recentActivityFn, readActiveFn, withBuildLockFn, gitGuardFn });

    assert.equal(result.outcome, 'code-fix-skipped-concurrent-activity');
    assert.match(result.reason, /Active reservations/);
  });

  it('a reservation on pa/data blocks (parent of churn)', async () => {
    await createTempSkill(dir, 'daily-mail-brief', '---\ncwd: "D:/fake-repo/projects/daily-mail-brief"\ncmd: "python scripts/run_brief.py"\n---\n\nBody.');
    const calls: ExecCall[] = [];
    const exec = passingFixture(calls);
    const { bb } = makeLockFake(calls);
    const recentActivityFn = async () => [];
    const readActiveFn = async () => [
      { id: 'r-churn-parent-1', paths: ['pa/data'], session: 'learn_agent', note: 'nightly churn dir', claimedAt: '2026-08-17T12:00:00.000Z', expiresAt: '2026-08-17T13:00:00.000Z' },
    ];

    const result = await attemptCodeFix(makeProposal(), evidence, { execFn: exec, runner: failRunner, blackboardFn: bb, recentActivityFn, readActiveFn, withBuildLockFn, gitGuardFn });

    assert.equal(result.outcome, 'code-fix-skipped-concurrent-activity');
    assert.match(result.reason, /Active reservations/);
  });

  it('a recent edit outside the target does not block; inside it does', async () => {
    await createTempSkill(dir, 'daily-mail-brief', '---\ncwd: "D:/fake-repo/projects/daily-mail-brief"\ncmd: "python scripts/run_brief.py"\n---\n\nBody.');
    const readActiveFn = async () => [];

    // Outside the target: gate passes, worker runs and fails.
    const outsideCalls: ExecCall[] = [];
    const outsideExec = passingFixture(outsideCalls);
    const { bb: bbOutside } = makeLockFake(outsideCalls);
    const outsideResult = await attemptCodeFix(makeProposal(), evidence, {
      execFn: outsideExec, runner: failRunner, blackboardFn: bbOutside,
      recentActivityFn: async () => ['projects/other-thing/scratch.py'],
      readActiveFn, withBuildLockFn, gitGuardFn,
    });
    assert.equal(outsideResult.outcome, 'code-fix-skipped-worker-failed');

    // Inside the target: gate defers.
    const insideCalls: ExecCall[] = [];
    const insideExec = passingFixture(insideCalls);
    const { bb: bbInside } = makeLockFake(insideCalls);
    const insideResult = await attemptCodeFix(makeProposal(), evidence, {
      execFn: insideExec, runner: failRunner, blackboardFn: bbInside,
      recentActivityFn: async () => ['projects/daily-mail-brief/scripts/run_brief.py'],
      readActiveFn, withBuildLockFn, gitGuardFn,
    });
    assert.equal(insideResult.outcome, 'code-fix-skipped-concurrent-activity');
    assert.match(insideResult.reason, /Recent non-churn modifications/);
  });

  it('a live owner on the target blocks with the Live owners reason', async () => {
    await createTempSkill(dir, 'daily-mail-brief', '---\ncwd: "D:/fake-repo/projects/daily-mail-brief"\ncmd: "python scripts/run_brief.py"\n---\n\nBody.');
    const calls: ExecCall[] = [];
    const exec = passingFixture(calls);
    const { bb } = makeLockFake(calls);
    const recentActivityFn = async () => [];
    const readActiveFn = async () => [];
    const liveOwnersMap = new Map<string, LiveOwner[]>([
      ['projects/daily-mail-brief', [{
        path: 'projects/daily-mail-brief/scripts/run_brief.py',
        lastTouchMs: Date.now(),
        evidence: 'observed',
        owner: { session: 'claude@demo-repo#other', provider: 'claude', source: 'hook', bus: 'claude@demo-repo#other' },
      }]],
    ]);
    const readLiveOwnersFn = async () => liveOwnersMap;

    const result = await attemptCodeFix(makeProposal(), evidence, { execFn: exec, runner: failRunner, blackboardFn: bb, recentActivityFn, readActiveFn, readLiveOwnersFn, withBuildLockFn, gitGuardFn });

    assert.equal(result.outcome, 'code-fix-skipped-concurrent-activity');
    assert.match(result.reason, /Live owners on the fix target/);
    assert.match(result.reason, /claude@demo-repo#other/);
  });

  it('a throwing live-owner check defers with the Live-owner check failed reason', async () => {
    await createTempSkill(dir, 'daily-mail-brief', '---\ncwd: "D:/fake-repo/projects/daily-mail-brief"\ncmd: "python scripts/run_brief.py"\n---\n\nBody.');
    const calls: ExecCall[] = [];
    const exec = passingFixture(calls);
    const { bb } = makeLockFake(calls);
    const recentActivityFn = async () => [];
    const readActiveFn = async () => [];
    const readLiveOwnersFn = async (): Promise<Map<string, LiveOwner[]>> => { throw new Error('boom'); };

    const result = await attemptCodeFix(makeProposal(), evidence, { execFn: exec, runner: failRunner, blackboardFn: bb, recentActivityFn, readActiveFn, readLiveOwnersFn, withBuildLockFn, gitGuardFn });

    assert.equal(result.outcome, 'code-fix-skipped-concurrent-activity');
    assert.match(result.reason, /Live-owner check failed: boom/);
  });

  it('whole-tree scope keeps today\'s any-reservation skip and never calls readLiveOwnersFn', async () => {
    // Repo-root skill: cwd equals the fake repo root, no code_target ⇒ projectRelDir is '' ⇒
    // codeFixGateScope is whole-tree (OQ2). Any active reservation blocks (today's semantics),
    // which is reached before the live-owner check, so readLiveOwnersFn must never be called.
    await createTempSkill(dir, 'repo-root-skill', `---\ncwd: "${REPO_ROOT}"\ncmd: "python scripts/whatever.py"\n---\n\nBody.`);
    const calls: ExecCall[] = [];
    const exec = passingFixture(calls);
    const { bb } = makeLockFake(calls);
    const recentActivityFn = async () => [];
    const readActiveFn = async () => [
      { id: 'r-unrelated-1', paths: ['projects/totally-unrelated'], session: 'waveA-wp1', note: 'unrelated', claimedAt: '2026-08-17T12:00:00.000Z', expiresAt: '2026-08-17T13:00:00.000Z' },
    ];
    let liveOwnersCalls = 0;
    const readLiveOwnersFn = async (): Promise<Map<string, LiveOwner[]>> => { liveOwnersCalls++; return new Map(); };

    const result = await attemptCodeFix(makeProposal({ target_skill: 'repo-root-skill' }), evidence, { execFn: exec, runner: failRunner, blackboardFn: bb, recentActivityFn, readActiveFn, readLiveOwnersFn, withBuildLockFn, gitGuardFn });

    assert.equal(result.outcome, 'code-fix-skipped-concurrent-activity');
    assert.match(result.reason, /Active reservations/);
    assert.equal(liveOwnersCalls, 0);
  });

  // ---------------------------------------------------------------------------
  // Paging — 3 consecutive starved local nights. Fixture timestamps are Date.now()-relative
  // (never absolute literals, per the coordination rules' fixture-time-bomb rule).
  // ---------------------------------------------------------------------------

  const DAY_MS = 24 * 60 * 60 * 1000;

  function starvedAuditRecord(ts: string): AuditRecord {
    return {
      ts, draft: 'daily-mail-brief-fix', source_type: 'failure',
      action: 'code-fix-skipped-concurrent-activity', risk_flags: [],
      reason: 'Active reservations: r-x (waveA-wp1) — deferring to avoid concurrent work.',
    };
  }

  async function runPagingScenario(now: number, priorStarvedNights: number): Promise<{ notifyCalls: Array<{ subject: string; body: string; opts: any }> }> {
    await createTempSkill(dir, 'daily-mail-brief', '---\ncwd: "D:/fake-repo/projects/daily-mail-brief"\ncmd: "python scripts/run_brief.py"\n---\n\nBody.');
    const calls: ExecCall[] = [];
    const exec = passingFixture(calls);
    const { bb } = makeLockFake(calls);
    const recentActivityFn = async () => [];
    const readActiveFn = async () => [
      { id: 'r-target-1', paths: ['projects/daily-mail-brief/scripts'], session: 'waveA-wp1', note: 'overlapping work', claimedAt: '2026-08-17T12:00:00.000Z', expiresAt: '2026-08-17T13:00:00.000Z' },
    ];
    // readAuditRecordsFn stands in for the real readAuditRecords(), which by the time
    // pageIfStarved calls it has already seen THIS run's own just-appended skip record for
    // today (appendAuditRecord runs before pageIfStarved) — so the fixture includes it too.
    const records: AuditRecord[] = [starvedAuditRecord(new Date(now).toISOString())];
    for (let i = 1; i <= priorStarvedNights; i++) {
      records.push(starvedAuditRecord(new Date(now - i * DAY_MS).toISOString()));
    }
    const readAuditRecordsFn = async () => records;
    const notifyCalls: Array<{ subject: string; body: string; opts: any }> = [];
    const notifyFn = async (subject: string, body: string, opts: any) => {
      notifyCalls.push({ subject, body, opts });
      return { sent: true, suppressed: false } as any;
    };
    const nowFn = () => now;

    await attemptCodeFix(makeProposal(), evidence, {
      execFn: exec, runner: failRunner, blackboardFn: bb, recentActivityFn, readActiveFn,
      readAuditRecordsFn, notifyFn, nowFn, withBuildLockFn, gitGuardFn,
    });

    return { notifyCalls };
  }

  it('paging fires once at exactly 3 starved nights with the pinned dedup key; not at 2; not at 4', async () => {
    const now = Date.now();

    const { notifyCalls: at3 } = await runPagingScenario(now, 2); // this run's own skip is the 3rd
    assert.equal(at3.length, 1);
    assert.match(at3[0].subject, /Code fixer deferred 3 nights running/);
    assert.equal(at3[0].opts.dedupKey, CODE_FIX_STARVED_DEDUP_KEY);

    const { notifyCalls: at2 } = await runPagingScenario(now, 1); // this run's own skip is the 2nd
    assert.equal(at2.length, 0);

    const { notifyCalls: at4 } = await runPagingScenario(now, 3); // this run's own skip is the 4th
    assert.equal(at4.length, 0);
  });
});
