import { describe, it, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'fs/promises';
import { join } from 'path';
import { createTempPaHome, createTempSkill, cleanup } from './helpers.js';
import {
  attemptCodeFix,
  buildCodeFixBrief,
  isProtectedPath,
} from '../src/code-fixer.js';
import type { ExecFn, ExecResult, BlackboardLockClient } from '../src/code-fixer.js';
import { isReportOnlyPath, setBuiltinZonesOpen, areBuiltinZonesOpen } from '../src/lib/report-only-paths.js';
import { parseConfigText } from '../src/config.js';
import { withBuildLock } from '../src/lib/build-lock.js';
import type { DraftProposal } from '../src/types.js';
import type { FailureRecord } from '../src/failure-analyzer.js';

// ---------------------------------------------------------------------------
// The report-only path class (the 2026-09-28 systemic-failure spec, §3.8/§3.9) — WP-E, §5.7.
// GATE-1a = pre-dispatch (target_kind:'subsystem' proposals only, OD-2 v1 scope).
// GATE-1b = post-diff, the coding worker's own diff is never trusted to have stayed on target.
// Mirrors the makeExec/makeLockFake pattern from code-fixer.test.ts:249-330.
// ---------------------------------------------------------------------------

let dir: string;

beforeEach(async () => {
  dir = await createTempPaHome();
});

afterEach(async () => {
  setBuiltinZonesOpen(false);
  await cleanup(dir);
});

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

const REPO_ROOT = 'D:/fake-repo';

const baseHandlers = () => [
  { match: 'git rev-parse --show-toplevel', stdout: `${REPO_ROOT}\n` },
  { match: 'git rev-parse --abbrev-ref HEAD', stdout: 'master\n' },
  { match: 'git stash', stdout: '' },
  { match: 'git reset -q HEAD', stdout: '' },
];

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

function makeSubsystemProposal(overrides: Partial<DraftProposal> = {}): DraftProposal {
  return {
    name: 'sys-voice-inbox-fallback-fix',
    reason: 'sys-voice-route-unpicked: 4 in the detector window — routed tasks wait for a worker that never claims the route.',
    source_message_ids: [], frontmatter: {}, prompt: '(code fix; see reason)',
    target_skill: 'voice-inbox-fallback', target_kind: 'subsystem',
    code_target: 'pa/src/lib/maintenance/jobs/voice-inbox-fallback.ts',
    family: 'sys-voice-route-unpicked',
    ...overrides,
  };
}

const evidence: FailureRecord[] = [
  { skillName: 'voice-inbox-fallback', error: 'ledger-task vi-000000000d01 — 3 reroute(s) in window: no-pickup', timestamp: '2026-09-27T00:00:00Z', duration: 0, worker: 'census' },
];

const okRunner = async () => ({ result: { success: true, output: 'Fixed it.', exitCode: 0 as number | null }, worker: 'zclaude' });
const withBuildLockFn: typeof withBuildLock = (_label, fn) => fn();
const gitGuardFn = async () => ({ allowed: true, reason: 'test double' } as const);

// ---------------------------------------------------------------------------
// GATE-1a — pre-dispatch
// ---------------------------------------------------------------------------

describe('GATE-1a: subsystem report-only pre-dispatch gate', () => {
  it('subsystem proposal targeting a report-only path is skipped before any lock or worker', async () => {
    // Handlers cover the FULL happy path too (not just the pre-dispatch exit) — the can-fail
    // proof (§7 item 4) no-ops the pre-dispatch check in a scratch copy and re-runs this exact
    // test; without them the no-op'd flow would throw on an unhandled exec command instead of
    // failing the assertions below, which would hide what the gate actually prevents.
    let postWorkerStatus = false;
    const calls: ExecCall[] = [];
    let workerCalled = false;
    const runner = async (..._args: any[]) => { workerCalled = true; return okRunner(); };
    const exec = makeExec([
      ...baseHandlers(),
      { match: 'git status --porcelain', stdout: () => { if (!postWorkerStatus) { postWorkerStatus = true; return ''; } return ''; } },
      { match: 'git rev-parse HEAD', stdout: 'abc1111\n' },
    ], calls);
    const { bb } = makeLockFake(calls);
    const recentActivityFn = async () => [];
    const proposal = makeSubsystemProposal({ code_target: 'projects/telegram-bot/src/main.ts' });

    const result = await attemptCodeFix(proposal, evidence, { execFn: exec, runner, blackboardFn: bb, recentActivityFn, withBuildLockFn, gitGuardFn });

    assert.equal(result.outcome, 'code-fix-skipped-report-only');
    assert.equal(workerCalled, false);
    assert.equal(calls.some((c) => c.command.startsWith('lock-acquire')), false);

    const raw = await readFile(join(dir, 'self-improver-audit.jsonl'), 'utf8');
    const record = JSON.parse(raw.trim());
    assert.equal(record.action, 'code-fix-skipped-report-only');
    assert.equal(record.target_kind, 'subsystem');
  });

  it('control: subsystem proposal targeting a non-report-only path reaches the worker', async () => {
    let postWorkerStatus = false;
    const calls: ExecCall[] = [];
    const exec = makeExec([
      ...baseHandlers(),
      { match: 'git status --porcelain', stdout: () => { if (!postWorkerStatus) { postWorkerStatus = true; return ''; } return ''; } },
      { match: 'git rev-parse HEAD', stdout: 'abc1111\n' },
    ], calls);
    const { bb } = makeLockFake(calls);
    let workerCalled = false;
    const runner = async (..._args: any[]) => { workerCalled = true; return okRunner(); };
    const recentActivityFn = async () => [];
    const proposal = makeSubsystemProposal({ code_target: 'pa/src/lib/maintenance/jobs/voice-inbox-fallback.ts' });

    const result = await attemptCodeFix(proposal, evidence, { execFn: exec, runner, blackboardFn: bb, recentActivityFn, withBuildLockFn, gitGuardFn });

    assert.equal(workerCalled, true, 'expected the worker to be dispatched for a non-report-only target');
    assert.notEqual(result.outcome, 'code-fix-skipped-report-only');
  });
});

// ---------------------------------------------------------------------------
// GATE-1b — post-diff
// ---------------------------------------------------------------------------

describe('GATE-1b: subsystem report-only post-diff gate', () => {
  it('subsystem worker diff touching a report-only path is reverted', async () => {
    // Handlers cover the FULL happy path past this gate too (numstat, verification, commit,
    // push) — the can-fail proof (§7 item 4) no-ops the post-diff check in a scratch copy and
    // re-runs this exact test; without them a no-op'd flow would throw at F2's `git diff
    // --numstat` instead of failing the "no commit / no push" assertions below, which is the
    // actual witness for what this gate prevents (notify.ts getting pushed).
    let postWorkerStatus = false;
    const calls: ExecCall[] = [];
    const exec = makeExec([
      ...baseHandlers(),
      {
        match: 'git status --porcelain', stdout: () => {
          if (!postWorkerStatus) { postWorkerStatus = true; return ''; }
          return ' M pa/src/lib/maintenance/jobs/voice-inbox-fallback.ts\n M pa/src/lib/notify.ts\n';
        },
      },
      { match: 'git rev-parse HEAD', stdout: 'abc1111\n' },
      { match: 'git ls-tree', stdout: 'pa/src/lib/maintenance/jobs/voice-inbox-fallback.ts\npa/src/lib/notify.ts\n' },
      { match: 'git ls-files', stdout: 'pa/src/lib/maintenance/jobs/voice-inbox-fallback.ts\npa/src/lib/notify.ts\n' },
      { match: 'git checkout', stdout: '' },
      { match: 'git clean', stdout: '' },
      { match: 'git diff --numstat', stdout: '5\t1\tpa/src/lib/maintenance/jobs/voice-inbox-fallback.ts\n3\t0\tpa/src/lib/notify.ts\n' },
      { match: 'npm run build', stdout: '' },
      { match: 'npm test', stdout: '# tests 620\n# pass 620\n# fail 0\n# skipped 0\n' },
      { match: 'git diff --cached --name-only', stdout: 'pa/src/lib/maintenance/jobs/voice-inbox-fallback.ts\npa/src/lib/notify.ts\n' },
      { match: 'git add -A', stdout: '' },
      { match: 'git commit -F', stdout: '[master abc9999] autonomous-code-fix: subsystem voice-inbox-fallback (sys-voice-route-unpicked)\n' },
      { match: 'git push origin', stdout: '' },
    ], calls);
    const { bb } = makeLockFake(calls);
    const recentActivityFn = async () => [];
    const proposal = makeSubsystemProposal({ code_target: 'pa/src/lib/maintenance/jobs/voice-inbox-fallback.ts' });

    const result = await attemptCodeFix(proposal, evidence, { execFn: exec, runner: okRunner, blackboardFn: bb, recentActivityFn, withBuildLockFn, gitGuardFn });

    assert.equal(result.outcome, 'code-fix-reverted');
    assert.match(result.reason, /report-only/i);
    // After 2026-08-15: scoped revert uses `git checkout <sha> -- <path>`
    assert.ok(calls.some((c) => c.command.startsWith('git checkout') && c.command.includes('abc1111')));
    assert.equal(calls.some((c) => c.command.startsWith('git commit')), false);
    assert.equal(calls.some((c) => c.command.startsWith('git push')), false);

    const raw = await readFile(join(dir, 'self-improver-audit.jsonl'), 'utf8');
    const record = JSON.parse(raw.trim());
    assert.equal(record.action, 'reverted-report-only-path');
  });
});

// ---------------------------------------------------------------------------
// Configured `report_only_paths` extend the class beyond the built-in lists
// ---------------------------------------------------------------------------

describe('configured report_only_paths', () => {
  it('extend the class beyond the built-in bot-core/security-boundary/data-migration lists', async () => {
    const calls: ExecCall[] = [];
    let workerCalled = false;
    const runner = async (..._args: any[]) => { workerCalled = true; return okRunner(); };
    const exec = makeExec([...baseHandlers()], calls);
    const { bb } = makeLockFake(calls);
    const proposal = makeSubsystemProposal({ code_target: 'projects/voice-inbox/scripts/route_task.py' });

    const result = await attemptCodeFix(proposal, evidence, {
      execFn: exec, runner, blackboardFn: bb, withBuildLockFn, gitGuardFn,
      reportOnlyPaths: ['projects/voice-inbox/scripts/'],
    });

    assert.equal(result.outcome, 'code-fix-skipped-report-only');
    assert.equal(workerCalled, false);
  });
});

// ---------------------------------------------------------------------------
// OD-2 v1 scope: only target_kind:'subsystem' is gated by the report-only class
// ---------------------------------------------------------------------------

describe("skill proposals are not subject to the report-only class (OD-2 v1 scope)", () => {
  it('a skill-target proposal with a bot-core code_target still reaches the worker', async () => {
    await createTempSkill(dir, 'daily-mail-brief', '---\ncwd: "D:/fake-repo/projects/daily-mail-brief"\ncmd: "python scripts/run_brief.py"\n---\n\nBody.');
    let postWorkerStatus = false;
    const calls: ExecCall[] = [];
    const exec = makeExec([
      ...baseHandlers(),
      { match: 'git status --porcelain', stdout: () => { if (!postWorkerStatus) { postWorkerStatus = true; return ''; } return ''; } },
      { match: 'git rev-parse HEAD', stdout: 'abc1111\n' },
    ], calls);
    const { bb } = makeLockFake(calls);
    let workerCalled = false;
    const runner = async (..._args: any[]) => { workerCalled = true; return okRunner(); };
    const recentActivityFn = async () => [];
    const proposal: DraftProposal = {
      name: 'daily-mail-brief-fix', reason: 'Recurring missing BRIEFING marker.',
      source_message_ids: [], frontmatter: {}, prompt: '(unused for code fixes)',
      target_skill: 'daily-mail-brief', code_target: 'pa/src/lib/notify.ts',
    };

    await attemptCodeFix(proposal, evidence, { execFn: exec, runner, blackboardFn: bb, recentActivityFn, withBuildLockFn, gitGuardFn });

    assert.equal(workerCalled, true, 'a skill-kind proposal must not be gated by the report-only class (v1 scope)');
  });
});

// ---------------------------------------------------------------------------
// No code_target
// ---------------------------------------------------------------------------

describe('subsystem proposal without a code_target', () => {
  it('is skipped as no-target, before the worker', async () => {
    const calls: ExecCall[] = [];
    let workerCalled = false;
    const runner = async (..._args: any[]) => { workerCalled = true; return okRunner(); };
    const exec = makeExec([...baseHandlers()], calls);
    const { bb } = makeLockFake(calls);
    const proposal = makeSubsystemProposal({ code_target: undefined });

    const result = await attemptCodeFix(proposal, evidence, { execFn: exec, runner, blackboardFn: bb, withBuildLockFn, gitGuardFn });

    assert.equal(result.outcome, 'code-fix-skipped-no-target');
    assert.equal(workerCalled, false);
  });
});

// ---------------------------------------------------------------------------
// buildCodeFixBrief — subsystem target
// ---------------------------------------------------------------------------

describe('buildCodeFixBrief — subsystem target', () => {
  it('names the family and diagnosis, and lists report-only paths as forbidden', () => {
    const proposal = makeSubsystemProposal();
    const brief = buildCodeFixBrief(proposal, evidence, '', ['projects/voice-inbox/scripts/']);
    assert.match(brief, /Subsystem: voice-inbox-fallback/);
    assert.match(brief, /Family: sys-voice-route-unpicked/);
    assert.match(brief, /Likely file: pa\/src\/lib\/maintenance\/jobs\/voice-inbox-fallback\.ts/);
    assert.match(brief, /Diagnosis: sys-voice-route-unpicked/);
    assert.match(brief, /projects\/telegram-bot\/src\/main\.ts/); // bot-core
    assert.match(brief, /migrat/i); // data-migration pattern note
    assert.match(brief, /projects\/voice-inbox\/scripts\//); // configured extra
  });

  it('does not add the report-only section for a non-subsystem target', () => {
    const jobProposal: DraftProposal = {
      name: 'restore-drill-alert-fix', reason: 'ENOENT run_restore_drill.py',
      source_message_ids: [], frontmatter: {}, prompt: '(unused for code fixes)',
      target_skill: 'restore-drill', target_kind: 'maintenance-job',
      code_target: 'pa/src/lib/maintenance/jobs/restore-drill.ts',
    };
    const brief = buildCodeFixBrief(jobProposal, evidence, '');
    assert.doesNotMatch(brief, /Never touch these report-only paths/);
  });
});

// ---------------------------------------------------------------------------
// PROTECTED_CODE_EXACT — OD-3
// ---------------------------------------------------------------------------

describe('PROTECTED_CODE_EXACT covers the systemic machinery files (OD-3)', () => {
  it('protects the seven new lib files plus alert-census/fix-ledger and their tests', () => {
    for (const p of [
      'pa/src/lib/systemic-types.ts', 'pa/src/lib/systemic-state.ts', 'pa/src/lib/systemic-detectors.ts',
      'pa/src/lib/systemic-ledger-detectors.ts', 'pa/src/lib/systemic-log-detectors.ts',
      'pa/src/lib/systemic-findings.ts', 'pa/src/lib/report-only-paths.ts',
      'pa/src/lib/alert-census.ts', 'pa/src/lib/fix-ledger.ts',
      'pa/tests/alert-census.test.ts', 'pa/tests/fix-ledger.test.ts',
    ]) {
      assert.equal(isProtectedPath(p), true, `expected ${p} to be protected`);
    }
  });
});

// ---------------------------------------------------------------------------
// Case-insensitive matching (orchestrator addendum, 2026-09-28) — Windows paths are
// case-insensitive, so a mixed-case spelling must classify identically to its canonical form.
// This is the can-fail proof: these assertions FAIL against the pre-fix case-sensitive
// isReportOnlyPath (verified by the builder before landing the fix; see the WP-E report) and
// PASS once matching folds case for both the path and the class patterns/extra entries.
// ---------------------------------------------------------------------------

describe('isReportOnlyPath — case-insensitive matching (2026-09-28 orchestrator addendum)', () => {
  it('classifies an upper/mixed-case bot-core path the same as its canonical lowercase form', () => {
    assert.equal(isReportOnlyPath('PROJECTS/TELEGRAM-BOT/SRC/MAIN.TS'), 'bot-core');
    assert.equal(isReportOnlyPath('Pa/Src/Worker-Exec.ts'), 'bot-core');
  });

  it('classifies a mixed-case security-boundary prefix path', () => {
    assert.equal(isReportOnlyPath('PA/SRC/LIB/AUTH/store.ts'), 'security-boundary');
  });

  it('classifies a mixed-case data-migration path via the migrat regex', () => {
    assert.equal(isReportOnlyPath('projects/x/scripts/Migrate_V2.py'), 'data-migration');
  });

  it('matches a mixed-case configured extra path, exact and directory-prefix forms', () => {
    assert.equal(isReportOnlyPath('Pa/Src/Lib/Foo/Bar.ts', ['pa/src/lib/foo/']), 'configured');
    assert.equal(isReportOnlyPath('PA/SRC/LIB/FOO/BAR.TS', ['pa/src/lib/foo/bar.ts']), 'configured');
  });

  it('a case-mismatched extra entry (operator config in different case) still matches', () => {
    assert.equal(isReportOnlyPath('pa/src/lib/foo/bar.ts', ['PA/SRC/LIB/FOO/']), 'configured');
  });
});

// ---------------------------------------------------------------------------
// openBuiltinZones switch (operator directive 2026-10-23)
// ---------------------------------------------------------------------------

describe('openBuiltinZones switch', () => {
  it('switch off (default): isReportOnlyPath returns security-boundary for a built-in path', () => {
    setBuiltinZonesOpen(false);
    assert.equal(isReportOnlyPath('pa/src/lib/redact.ts'), 'security-boundary');
  });

  it('switch on: built-in classes are skipped but a configured extra path still returns', () => {
    setBuiltinZonesOpen(true);
    assert.equal(isReportOnlyPath('pa/src/lib/redact.ts'), null);
    assert.equal(isReportOnlyPath('pa/src/lib/redact.ts', ['pa/src/lib/redact.ts']), 'configured');
  });

  it('a configured extra path is unaffected by the switch (still "configured")', () => {
    setBuiltinZonesOpen(false);
    assert.equal(isReportOnlyPath('projects/voice-inbox/scripts/route_task.py', ['projects/voice-inbox/scripts/']), 'configured');
    setBuiltinZonesOpen(true);
    assert.equal(isReportOnlyPath('projects/voice-inbox/scripts/route_task.py', ['projects/voice-inbox/scripts/']), 'configured');
  });

  it('parseConfigText with open_builtin_zones: true makes areBuiltinZonesOpen() true', () => {
    setBuiltinZonesOpen(false);
    const configText = 'workers: []\nself_improver:\n  systemic:\n    open_builtin_zones: true\n';
    const config = parseConfigText(configText, 'test');
    assert.equal(areBuiltinZonesOpen(), true);
    assert.equal(config.self_improver?.systemic?.openBuiltinZones, true);
  });

  it('a non-boolean open_builtin_zones leaves areBuiltinZonesOpen() false', () => {
    setBuiltinZonesOpen(true);
    const badConfigText = 'workers: []\nself_improver:\n  systemic:\n    open_builtin_zones: "yes"\n';
    const config = parseConfigText(badConfigText, 'test');
    assert.equal(areBuiltinZonesOpen(), false);
    assert.equal(config.self_improver?.systemic?.openBuiltinZones, undefined);
  });

  it('absent open_builtin_zones leaves areBuiltinZonesOpen() false (default unchanged)', () => {
    setBuiltinZonesOpen(true);
    const configText = 'workers: []\nself_improver:\n  systemic:\n    auto_apply_families: [sys-test]\n';
    parseConfigText(configText, 'test');
    assert.equal(areBuiltinZonesOpen(), false);
  });
});
