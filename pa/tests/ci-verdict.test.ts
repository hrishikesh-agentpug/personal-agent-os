// Environmental-CI-failure gate (2026-10-17, the Oct 14 infra-sweep F6 item).
//
// GitHub Actions on the private origin is billing-blocked: every run dies in ~4s with the
// annotation "The job was not started because recent account payments have failed or your
// spending limit needs to be increased" (verified live on run 39006052721). The nightly
// self-improver loop must NOT treat that as evidence a pushed code fix is bad — no revert,
// no re-fix storm — and must record the fix's CI verification as DEFERRED until billing
// recovers. Real CI failures (jobs actually ran and tests failed) keep today's behavior.
//
// Pins the four seams the gate adds:
//   ci-verdict.ts           — the classifiers (text + gh run-JSON shape) and default probes
//   improvement-audit.ts    — ciVerificationStates (deferred/completed, latest wins)
//   failure-analyzer.ts     — checkForRollbacks: environmental-evidence revert guard + recovery
//   code-fixer.ts           — attemptCodeFix: post-push CI probe → deferred record, fully silent
//   alert-census.ts         — classifyFamily: billing annotation is human-gated, never code-fix
//   commands/improvements.ts — buildDeferredVerificationBanner display

import './test-env-guard.js';
import { describe, it, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'fs/promises';
import { join } from 'path';
import { createTempPaHome, createTempSkill, cleanup } from './helpers.js';
import {
  isEnvironmentalCIText,
  isEnvironmentalCIRun,
} from '../src/lib/ci-verdict.js';
import type { CiRunSummary, CiVerdict } from '../src/lib/ci-verdict.js';
import { appendAuditRecord, readAuditRecords, ciVerificationStates, findActiveDeferred } from '../src/lib/improvement-audit.js';
import type { AuditRecord } from '../src/lib/improvement-audit.js';
import { checkForRollbacks } from '../src/failure-analyzer.js';
import { attemptCodeFix } from '../src/code-fixer.js';
import type { ExecFn, ExecResult } from '../src/code-fixer.js';
import { applySuppressionOverlay, classifyFamily } from '../src/lib/alert-census.js';
import type { CensusFamily } from '../src/lib/alert-census.js';
import { buildDeferredVerificationBanner } from '../src/commands/improvements.js';
import type { DraftProposal, RunMeta } from '../src/types.js';
import type { FailureRecord } from '../src/failure-analyzer.js';
import type { BlackboardLockClient } from '../src/code-fixer.js';
import { withBuildLock } from '../src/lib/build-lock.js';

// The live annotation text from run 39006052721 (captured 2026-10-17 via
// gh api .../check-runs/<id>/annotations) — the classifier's ground truth.
const BILLING_ANNOTATION =
  'The job was not started because recent account payments have failed or your spending limit needs to be increased. Please check the \'Billing & plans\' section in your settings';

// ---------------------------------------------------------------------------
// ci-verdict classifiers
// ---------------------------------------------------------------------------

describe('isEnvironmentalCIText', () => {
  it('matches the live billing annotation', () => {
    assert.equal(isEnvironmentalCIText(BILLING_ANNOTATION), true);
  });

  it('matches partial mentions (case-insensitive)', () => {
    assert.equal(isEnvironmentalCIText('CI failed: The job was not started because recent account payments have failed.'), true);
    assert.equal(isEnvironmentalCIText('run died instantly: JOB WAS NOT STARTED — spending limit needs to be increased'), true);
  });

  it('rejects real CI failures and unrelated text (the can-fail half)', () => {
    assert.equal(isEnvironmentalCIText('CI failed on leg build: TypeError: cannot read properties of undefined'), false);
    assert.equal(isEnvironmentalCIText('npm test failed: 3 tests failing on main'), false);
    assert.equal(isEnvironmentalCIText('The job was started and then failed at the build step'), false);
    assert.equal(isEnvironmentalCIText('payments processed successfully'), false);
    assert.equal(isEnvironmentalCIText(''), false);
  });
});

describe('isEnvironmentalCIRun', () => {
  // The exact shape of the live billing-blocked run 39006052721: conclusion failure in
  // ~4s, one bootstrap job failed with ZERO steps, all real jobs skipped.
  const billingRun: CiRunSummary = {
    conclusion: 'failure',
    createdAt: '2026-10-17T05:22:57Z',
    updatedAt: '2026-10-17T05:23:01Z',
    jobs: [
      { conclusion: 'failure', steps: [] },
      { conclusion: 'skipped', steps: [] },
      { conclusion: 'skipped', steps: [] },
    ],
  };

  it('classifies the live billing-blocked run shape as environmental', () => {
    assert.equal(isEnvironmentalCIRun(billingRun), true);
  });

  it('classifies by annotation text even when the shape is ambiguous', () => {
    assert.equal(isEnvironmentalCIRun({ ...billingRun, annotations: [BILLING_ANNOTATION], updatedAt: '2026-10-17T05:40:01Z' }), true);
  });

  it('rejects a real failure — jobs ran (steps present) and took real time', () => {
    const real: CiRunSummary = {
      conclusion: 'failure',
      createdAt: '2026-10-17T05:22:57Z',
      updatedAt: '2026-10-17T05:51:01Z', // ~28 min — build+test ran
      jobs: [
        { conclusion: 'success', steps: [{ name: 'Set up job' }, { name: 'npm ci' }, { name: 'npm test' }] },
        { conclusion: 'failure', steps: [{ name: 'npm test' }] },
      ],
    };
    assert.equal(isEnvironmentalCIRun(real), false);
  });

  it('rejects a slow all-jobs-empty failure (not the 4s billing shape)', () => {
    const slow: CiRunSummary = {
      conclusion: 'failure',
      createdAt: '2026-10-17T05:22:57Z',
      updatedAt: '2026-10-17T06:02:57Z', // 40 min
      jobs: [{ conclusion: 'failure', steps: [] }],
    };
    assert.equal(isEnvironmentalCIRun(slow), false);
  });

  it('rejects a successful run', () => {
    assert.equal(isEnvironmentalCIRun({ ...billingRun, conclusion: 'success' }), false);
  });

  it('rejects runs with no conclusion yet', () => {
    assert.equal(isEnvironmentalCIRun({ ...billingRun, conclusion: undefined }), false);
  });
});

// ---------------------------------------------------------------------------
// improvement-audit: ciVerificationStates
// ---------------------------------------------------------------------------

describe('ciVerificationStates', () => {
  const deferred = (commit: string, ts: string): AuditRecord => ({
    ts, draft: 'x-fix', source_type: 'failure', target_skill: 'x',
    action: 'ci-verification-deferred', risk_flags: [], reason: BILLING_ANNOTATION, commit_hash: commit,
    ci_probe: 'environmental',
  });
  const completed = (commit: string, ts: string): AuditRecord => ({
    ts, draft: 'x-fix', source_type: 'failure', target_skill: 'x',
    action: 'ci-verification-completed', risk_flags: [], reason: 'branch green', commit_hash: commit,
    ci_probe: 'success',
  });

  it('reports an active deferred state', () => {
    const states = ciVerificationStates([deferred('abc1234', '2026-10-17T00:00:00Z')]);
    assert.equal(states.get('abc1234')?.state, 'deferred');
  });

  it('a later completed record clears the deferred state', () => {
    const states = ciVerificationStates([
      deferred('abc1234', '2026-10-17T00:00:00Z'),
      completed('abc1234', '2026-10-18T00:00:00Z'),
    ]);
    assert.equal(states.get('abc1234')?.state, 'completed');
  });

  it('latest record wins (re-deferred after a completed one)', () => {
    const states = ciVerificationStates([
      deferred('abc1234', '2026-10-17T00:00:00Z'),
      completed('abc1234', '2026-10-18T00:00:00Z'),
      deferred('abc1234', '2026-10-19T00:00:00Z'),
    ]);
    assert.equal(states.get('abc1234')?.state, 'deferred');
  });

  it('ignores records without a commit hash (never a wildcard)', () => {
    const states = ciVerificationStates([{ ...deferred('abc1234', '2026-10-17T00:00:00Z'), commit_hash: undefined }]);
    assert.equal(states.size, 0);
  });

  it('matches a short sha against a full sha (prefix-tolerant, like the rollback-accepted matcher)', () => {
    const states = ciVerificationStates([
      deferred('abc1234abc1234abc1234abc1234abc1234abc12', '2026-10-17T00:00:00Z'),
    ]);
    assert.equal(findActiveDeferred(states, 'abc1234')?.state, 'deferred');
  });
});

// ---------------------------------------------------------------------------
// checkForRollbacks: environmental-evidence guard + recovery
// ---------------------------------------------------------------------------

describe('checkForRollbacks environmental gate', () => {
  let dir: string;

  before(async () => {
    dir = await createTempPaHome();
  });

  after(async () => {
    await cleanup(dir);
  });

  async function createTempMeta(skillName: string, meta: RunMeta): Promise<void> {
    const { mkdir } = await import('fs/promises');
    const { writeFile } = await import('fs/promises');
    const logDir = join(dir, 'logs', skillName);
    await mkdir(logDir, { recursive: true });
    const ts = meta.timestamp.replace(/[:.]/g, '-').slice(0, 19);
    await writeFile(join(logDir, `${ts}-envgate.meta`), JSON.stringify(meta, null, 2), 'utf8');
  }

  // 3 CI-billing errors + 1 success within 24h → 75% failure rate, over the 50% threshold.
  // The error text is what the push skill's log carries when CI is billing-blocked.
  async function makeEnvFailingSkill(skillName: string): Promise<void> {
    for (let i = 0; i < 3; i++) {
      await createTempMeta(skillName, {
        worker: 'claude', status: 'error', exitCode: 1, duration: 60000,
        timestamp: new Date(Date.now() - i * 60000).toISOString(),
        error: `push: pushed abc1234, but CI failed — The job was not started because recent account payments have failed or your spending limit needs to be increased`,
      });
    }
    await createTempMeta(skillName, {
      worker: 'claude', status: 'success', exitCode: 0, duration: 1000,
      timestamp: new Date().toISOString(),
    });
  }

  it('does NOT flag git-revert when the skill\'s window failures are ALL environmental CI text', async () => {
    await makeEnvFailingSkill('envgate-only-env');
    await appendAuditRecord({
      ts: new Date().toISOString(), draft: 'envgate-only-env-fix', source_type: 'failure',
      target_skill: 'envgate-only-env', action: 'applied-code-fix', risk_flags: [],
      reason: 'markers missing', commit_hash: 'env1111',
      files_changed: ['projects/envgate/update.py'],
    });

    const flags = await checkForRollbacks(undefined, { ciProbeFn: async () => ({ kind: 'none' }) });
    assert.equal(flags.find((f) => f.skillName === 'envgate-only-env'), undefined,
      'a billing-blocked CI must not condemn a pushed fix');
  });

  it('STILL flags git-revert when the failures are real (today\'s behavior, byte-identical)', async () => {
    for (let i = 0; i < 3; i++) {
      await createTempMeta('envgate-real-fails', {
        worker: 'claude', status: 'error', exitCode: 1, duration: 60000,
        timestamp: new Date(Date.now() - i * 60000).toISOString(),
        error: 'Traceback (most recent call last): File "run_brief.py", line 42, in <module> TypeError: bad model alias',
      });
    }
    await createTempMeta('envgate-real-fails', {
      worker: 'claude', status: 'success', exitCode: 0, duration: 1000,
      timestamp: new Date().toISOString(),
    });
    await appendAuditRecord({
      ts: new Date().toISOString(), draft: 'envgate-real-fails-fix', source_type: 'failure',
      target_skill: 'envgate-real-fails', action: 'applied-code-fix', risk_flags: [],
      reason: 'bad alias', commit_hash: 'real2222',
      files_changed: ['projects/envgate/update.py'],
    });

    const flags = await checkForRollbacks(undefined, { ciProbeFn: async () => ({ kind: 'none' }) });
    const flag = flags.find((f) => f.skillName === 'envgate-real-fails');
    assert.ok(flag, 'real failures must still condemn the fix');
    assert.equal(flag!.kind, 'git-revert');
    assert.equal(flag!.commitHash, 'real2222');
  });

  it('STILL flags git-revert on a MIX of real and environmental failures', async () => {
    await makeEnvFailingSkill('envgate-mixed');
    await createTempMeta('envgate-mixed', {
      worker: 'claude', status: 'error', exitCode: 1, duration: 60000,
      timestamp: new Date(Date.now() - 90000).toISOString(),
      error: 'Traceback: ENOENT no such file or directory',
    });
    await createTempMeta('envgate-mixed', {
      worker: 'claude', status: 'success', exitCode: 0, duration: 1000,
      timestamp: new Date().toISOString(),
    });
    await appendAuditRecord({
      ts: new Date().toISOString(), draft: 'envgate-mixed-fix', source_type: 'failure',
      target_skill: 'envgate-mixed', action: 'applied-code-fix', risk_flags: [],
      reason: 'x', commit_hash: 'mix3333', files_changed: ['projects/envgate/update.py'],
    });

    const flags = await checkForRollbacks(undefined, { ciProbeFn: async () => ({ kind: 'none' }) });
    assert.ok(flags.find((f) => f.skillName === 'envgate-mixed'),
      'mixed evidence keeps the flag — only all-environmental evidence is deferred');
  });

  it('recovery: a green branch run clears active deferred states (appends ci-verification-completed)', async () => {
    await appendAuditRecord({
      ts: new Date().toISOString(), draft: 'envgate-recover-fix', source_type: 'failure',
      target_skill: 'envgate-recover', action: 'ci-verification-deferred', risk_flags: [],
      reason: BILLING_ANNOTATION, commit_hash: 'rec4444', ci_probe: 'environmental',
    });

    let probes = 0;
    const ciProbeFn = async (): Promise<CiVerdict> => { probes++; return { kind: 'branch-green', headSha: 'newhead1' }; };
    await checkForRollbacks(undefined, { ciProbeFn });

    assert.equal(probes, 1, 'exactly one branch probe when deferred states exist');
    const records = await readAuditRecords();
    const done = records.filter((r) => r.action === 'ci-verification-completed' && r.commit_hash === 'rec4444');
    assert.equal(done.length, 1, 'one completed record appended for the cleared commit');
  });

  it('recovery: a still-red branch leaves the deferred state active (no completed record)', async () => {
    await appendAuditRecord({
      ts: new Date().toISOString(), draft: 'envgate-stillred-fix', source_type: 'failure',
      target_skill: 'envgate-stillred', action: 'ci-verification-deferred', risk_flags: [],
      reason: BILLING_ANNOTATION, commit_hash: 'red5555', ci_probe: 'environmental',
    });

    const ciProbeFn = async (): Promise<CiVerdict> => ({ kind: 'branch-red' });
    await checkForRollbacks(undefined, { ciProbeFn });

    const records = await readAuditRecords();
    assert.equal(records.filter((r) => r.action === 'ci-verification-completed' && r.commit_hash === 'red5555').length, 0);
  });

  it('zero deferred records → the probe is NEVER called (no I/O on the normal path)', async () => {
    // Fresh temp home: the audit trail has only this file's earlier records, none deferred
    // and active (rec4444 was cleared above; red5555 is still active — so use a fresh home).
    const freshDir = await createTempPaHome();
    try {
      let probes = 0;
      const ciProbeFn = async (): Promise<CiVerdict> => { probes++; return { kind: 'none' }; };
      await checkForRollbacks(undefined, { ciProbeFn });
      assert.equal(probes, 0, 'no CI probing when nothing is deferred');
    } finally {
      await cleanup(freshDir);
    }
  });
});

// ---------------------------------------------------------------------------
// attemptCodeFix: NO post-push probe, NO push (RETIRED 2026-10-28)
//
// The probe this block used to exercise is gone: it probed remote CI for the commit the
// code-fixer had just pushed, and the code-fixer no longer pushes (the daily cadence's
// push arm is the only scheduled pusher). A commit-scoped probe would answer 'none'
// forever, so the whole surface — `opts.ciProbeFn`, `CodeFixResult.ciVerification` and the
// `ci-verification-deferred` record it wrote — was removed rather than left inert. The
// happy-path fixture is kept: it is this file's only applied-code-fix run, and it is the
// witness for both halves of the retirement.
// ---------------------------------------------------------------------------

describe('attemptCodeFix: retired post-push CI probe', () => {
  let dir: string;

  before(async () => {
    dir = await createTempPaHome();
  });

  after(async () => {
    await cleanup(dir);
  });

  interface ExecCall { command: string; cwd?: string; }

  function makeExec(
    handlers: Array<{ match: string | RegExp; stdout?: string | (() => string); reject?: string }>,
    calls: ExecCall[] = [],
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
    { match: 'git rev-parse --show-toplevel', stdout: 'D:/fake-repo\n' },
    { match: 'git rev-parse --abbrev-ref HEAD', stdout: 'master\n' },
    { match: 'git stash', stdout: '' },
    { match: 'git reset -q HEAD', stdout: '' },
  ];

  function makeLockFake(): { bb: BlackboardLockClient } {
    const bb: BlackboardLockClient = {
      acquireLock: async () => true,
      updateHeartbeat: async () => true,
      releaseLock: async () => {},
    };
    return { bb };
  }

  function makeProposal(overrides: Partial<DraftProposal> = {}): DraftProposal {
    return {
      name: 'envgate-fix', reason: 'Recurring missing BRIEFING marker.',
      source_message_ids: [], frontmatter: {}, prompt: '(unused for code fixes)',
      target_skill: 'envgate-skill',
      ...overrides,
    };
  }

  const evidence: FailureRecord[] = [
    { skillName: 'envgate-skill', error: 'Missing BRIEFING marker', timestamp: '2026-10-16T13:30:00Z', duration: 5000, worker: 'codex' },
  ];

  const okRunner = async () => ({ result: { success: true, output: 'Fixed it.', exitCode: 0 as number | null }, worker: 'zclaude' });
  const withBuildLockFn: typeof withBuildLock = (_label, fn) => fn();
  const gitGuardFn = async () => ({ allowed: true, reason: 'test double' } as const);

  /** Full happy-path handlers: worker changes exactly one project file, all gates pass. */
  function happyHandlers(calls: ExecCall[], commitHash = 'abc9999') {
    let postWorkerStatus = false;
    return [
      ...baseHandlers(),
      {
        match: 'git status --porcelain', stdout: () => {
          if (!postWorkerStatus) { postWorkerStatus = true; return ''; }
          return ' M projects/envgate/scripts/run.py\n';
        },
      },
      { match: 'git rev-parse HEAD', stdout: 'abc1111\n' },
      { match: 'git diff --numstat', stdout: '5\t1\tprojects/envgate/scripts/run.py\n' },
      { match: /-m py_compile/, stdout: '' },
      { match: 'git ls-files', stdout: '' },
      { match: 'git diff --cached --name-only', stdout: 'projects/envgate/scripts/run.py\n' },
      { match: 'git add -A', stdout: '' },
      { match: 'git commit -F', stdout: `[master ${commitHash}] autonomous-code-fix: envgate-fix\n` },
      // Deliberately NO `git push` handler: the code-fixer must not push at all, so a push
      // attempt is an UNHANDLED command here and fails the run loudly.
      // Failure-path handlers — any gate/slippage surprise reverts via hardRevert, which
      // needs these three; without them a fixture miss reads as an unhandled command.
      { match: 'git ls-tree', stdout: 'projects/envgate/scripts/run.py\n' },
      { match: 'git checkout', stdout: '' },
      { match: 'git clean', stdout: '' },
      ...[],
    ];
  }

  async function runHappyPath(commitHash = 'abc9999') {
    await createTempSkill(dir, 'envgate-skill', '---\ncwd: "D:/fake-repo/projects/envgate"\ncmd: "python scripts/run.py"\n---\n\nBody.');
    const calls: ExecCall[] = [];
    const exec = makeExec(happyHandlers(calls, commitHash), calls);
    const { bb } = makeLockFake();
    const notifications: Array<{ title: string; body: string; opts?: { dedupKey?: string } }> = [];
    const notifyFn: typeof import('../src/lib/notify.js').notifyUser = async (title, body, opts) => {
      notifications.push({ title, body, opts });
      return { sent: true, suppressed: false };
    };

    const result = await attemptCodeFix(makeProposal(), evidence, {
      execFn: exec, runner: okRunner, blackboardFn: bb,
      recentActivityFn: async () => [], readActiveFn: async () => [],
      sleepFn: async () => {},
      withBuildLockFn, gitGuardFn,
      notifyFn,
    });
    return { result, notifications, calls };
  }

  it('commits LOCALLY, pushes NOTHING, and writes NO ci-verification-deferred record', async () => {
    const { result, notifications, calls } = await runHappyPath();

    assert.equal(result.outcome, 'applied-code-fix', 'the fix still lands as a local commit');
    assert.equal(result.commitHash, 'abc9999');
    assert.equal('ciVerification' in result, false, 'the retired field is gone from the result');

    // The can-fail half: the commit still happens, the push does not.
    assert.ok(calls.some((c) => c.command.startsWith('git commit -F')), 'the fix is still committed');
    assert.equal(calls.some((c) => c.command.startsWith('git push')), false, 'the code-fixer must never push — the nightly push cadence is the one scheduled pusher');

    const records = await readAuditRecords();
    assert.equal(records.filter((r) => r.action === 'ci-verification-deferred').length, 0,
      'nothing writes a deferred-verification record any more');
    assert.equal(notifications.length, 0, 'no operator pages on the applied path');
  });
});

// ---------------------------------------------------------------------------
// alert-census: environmental family fully suppressed at the classification point
// (operator amendment 2026-10-17: zero pages — the family vanishes from every
// operator-facing surface via the suppression overlay, before any notify/consumer)
// ---------------------------------------------------------------------------

describe('applySuppressionOverlay environmental rule 0', () => {
  const mkFamily = (overrides: Partial<CensusFamily> = {}): CensusFamily => ({
    family: 'skill-failed-push', subjectSample: 'Skill failed: push', sent: 5, suppressed: 0, other: 0,
    firstSeen: '2026-10-10T00:00:00Z', lastSeen: '2026-10-17T00:00:00Z', ownerKind: 'skill',
    owner: 'push', distinctBodies: 1, classification: 'human-gated',
    ...overrides,
  });
  const ctx = { untilMs: Date.parse('2026-10-17T06:00:00Z'), fixLatest: new Map() };

  it('a billing-annotation body ⇒ suppressedBy env-ci (fully silent, resurfaces never)', () => {
    const f = mkFamily({ bodySample: `push: pushed abc, but CI failed — ${BILLING_ANNOTATION}` });
    applySuppressionOverlay(f, ctx);
    assert.equal(f.suppressedBy, 'env-ci');
    assert.equal(f.regressedAfterFix, undefined, 'a billing-blocked window never reads as a regression');
  });

  it('a billing-annotation lastError ⇒ suppressedBy env-ci too', () => {
    const f = mkFamily({ ownerStatus: { lastError: BILLING_ANNOTATION } });
    applySuppressionOverlay(f, ctx);
    assert.equal(f.suppressedBy, 'env-ci');
  });

  it('rule 0 wins over a fix-record: an env family is env-suppressed even when the ledger credits a fix', () => {
    const f = mkFamily({ bodySample: BILLING_ANNOTATION });
    const fixLatest = new Map([['skill-failed-push', { family: 'skill-failed-push', fixedAt: '2026-10-16T00:00:00Z', note: 'x' } as never]]);
    applySuppressionOverlay(f, { untilMs: ctx.untilMs, fixLatest });
    assert.equal(f.suppressedBy, 'env-ci', 'env suppression is evaluated FIRST');
    assert.equal(f.fixedAt, undefined, 'fix-record fields are not applied on top');
  });

  it('a real Traceback family is NOT env-suppressed (can-fail half) — normal rules apply', () => {
    const f = mkFamily({ bodySample: 'Traceback: ModuleNotFoundError: no module named x' });
    applySuppressionOverlay(f, ctx);
    assert.equal(f.suppressedBy, undefined, 'real failures keep today\'s surfaces');
  });

  it('a real failure WITH a fix record still suppresses as fix-record (rules a-c untouched)', () => {
    // lastSeen BEFORE fixedAt → rule b (fixed-and-quiet); a later lastSeen would be
    // rule a (regression) and correctly resurface instead.
    const f = mkFamily({ bodySample: 'Traceback: TypeError bad alias', lastSeen: '2026-10-15T12:00:00Z' });
    const fixLatest = new Map([['skill-failed-push', { family: 'skill-failed-push', fixedAt: '2026-10-16T00:00:00Z', note: 'x' } as never]]);
    applySuppressionOverlay(f, { untilMs: ctx.untilMs, fixLatest });
    assert.equal(f.suppressedBy, 'fix-record');
  });
});



// classification (kept: belt to the overlay's suspenders — a human-gated family that
// somehow escapes suppression still never routes to the code-fixer)
describe('classifyFamily environmental-CI', () => {
  const base = { family: 'skill-failed-push', subjectSample: 'Skill failed: push', sent: 5, suppressed: 0, other: 0,
    firstSeen: '2026-10-10T00:00:00Z', lastSeen: '2026-10-17T00:00:00Z', ownerKind: 'skill' as const,
    owner: 'push', distinctBodies: 1 };

  it('a billing-annotation body classifies human-gated (operator must fix billing)', () => {
    const f: Omit<CensusFamily, 'classification'> = { ...base, bodySample: `push: pushed abc, but CI failed — ${BILLING_ANNOTATION}` };
    assert.equal(classifyFamily(f), 'human-gated');
  });

  it('a billing-annotation lastError classifies human-gated too', () => {
    const f: Omit<CensusFamily, 'classification'> = { ...base, ownerStatus: { lastError: BILLING_ANNOTATION } };
    assert.equal(classifyFamily(f), 'human-gated');
  });

  it('a real traceback body still classifies deterministic-defect (can-fail half)', () => {
    const f: Omit<CensusFamily, 'classification'> = { ...base, bodySample: 'Traceback: ModuleNotFoundError: no module named x' };
    assert.equal(classifyFamily(f), 'deterministic-defect');
  });
});

// ---------------------------------------------------------------------------
// pa improvements: DEFERRED VERIFICATIONS banner
// ---------------------------------------------------------------------------

describe('buildDeferredVerificationBanner', () => {
  it('renders active deferred commits', () => {
    const records: AuditRecord[] = [{
      ts: '2026-10-17T05:30:00Z', draft: 'daily-mail-brief-fix', source_type: 'failure',
      target_skill: 'daily-mail-brief', action: 'ci-verification-deferred', risk_flags: [],
      reason: BILLING_ANNOTATION, commit_hash: 'abc9999', ci_probe: 'environmental',
    }];
    const lines = buildDeferredVerificationBanner(records);
    const joined = lines.join('\n');
    assert.match(joined, /DEFERRED VERIFICATIONS/);
    assert.match(joined, /abc9999/);
    assert.match(joined, /daily-mail-brief/);
  });

  it('hides commits whose verification later completed', () => {
    const records: AuditRecord[] = [
      { ts: '2026-10-17T05:30:00Z', draft: 'x-fix', source_type: 'failure', target_skill: 'x',
        action: 'ci-verification-deferred', risk_flags: [], reason: 'billing', commit_hash: 'def6666', ci_probe: 'environmental' },
      { ts: '2026-10-18T05:30:00Z', draft: 'x-fix', source_type: 'failure', target_skill: 'x',
        action: 'ci-verification-completed', risk_flags: [], reason: 'branch green', commit_hash: 'def6666', ci_probe: 'success' },
    ];
    const lines = buildDeferredVerificationBanner(records);
    assert.equal(lines.join('\n').includes('def6666'), false, 'a cleared deferred state is not shown');
  });

  it('renders nothing (empty) when there are no active deferred states', () => {
    assert.deepEqual(buildDeferredVerificationBanner([]), []);
  });
});
