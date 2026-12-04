import './test-env-guard.js';
import { describe, it, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import {
  buildReport, selectFamilyMessages, gateAndApprove, rollback,
} from '../src/self-improver.js';
import type { RollbackDeps } from '../src/self-improver.js';
import { createTempPaHome, createTempDraft, cleanup } from './helpers.js';
import { computeFingerprint } from '../src/drafts.js';
import { readFixLedger } from '../src/lib/fix-ledger.js';
import type { DraftProposal } from '../src/types.js';
import type { AlertCensus, CensusFamily } from '../src/lib/alert-census.js';
import type { RollbackFlag } from '../src/failure-analyzer.js';
import type { SystemicReportSection } from '../src/lib/systemic-types.js';
import { systemicStageFailureSection } from '../src/lib/systemic-findings.js';

// 2026-09-28, the systemic-failure spec §5.8 (WP-F): self-improver.ts's own orchestration
// wiring for the systemic-failure detectors — buildReport rendering, the operator-action
// family selector, the subsystem code-fix route, and the census-driven rollback arm. Unit
// tests for the systemic-findings.ts internals (dispositionFor/filing) live in
// systemic-findings.test.ts — this file only covers self-improver.ts's own call sites.

function makeCensusFamily(overrides: Partial<CensusFamily> = {}): CensusFamily {
  return {
    family: 'test-family', subjectSample: 'test-family', sent: 5, suppressed: 0, other: 0,
    firstSeen: new Date(Date.now() - 3 * 86_400_000).toISOString(),
    lastSeen: new Date().toISOString(),
    ownerKind: 'skill', owner: 'test-family', distinctBodies: 1, classification: 'informational',
    ...overrides,
  };
}

function makeCensus(overrides: Partial<AlertCensus> = {}): AlertCensus {
  return {
    generatedAt: new Date().toISOString(), windowDays: 7,
    since: new Date(Date.now() - 7 * 86_400_000).toISOString(), until: new Date().toISOString(),
    totalSent: 0, totalSuppressed: 0, sentPerDay: {}, families: [], maskedFailures: [],
    topLine: 'census top line',
    ...overrides,
  };
}

function makeSystemicSection(overrides: Partial<SystemicReportSection> = {}): SystemicReportSection {
  return {
    windowSince: '2026-09-27T05:00:00.000Z', windowUntil: '2026-09-28T05:00:00.000Z',
    items: [], minor: [], unsent: [], detectorIssues: [], filed: [],
    ...overrides,
  };
}

describe('buildReport — systemic failures section', () => {
  it('renders the systemic section, minor, unsent, issues and filed lines exactly', () => {
    const section = makeSystemicSection({
      items: [{
        family: 'sys-voice-route-unpicked', owner: 'voice-inbox-fallback', count: 5,
        firstSeen: '2026-09-27T02:10:00.000Z', lastSeen: '2026-09-28T04:40:00.000Z',
        disposition: 'proposed', diagnosis: 'workers died mid-run', fixClass: 'code',
        evidenceRefs: ['vi-aaa111', 'vi-bbb222'],
      }],
      minor: [{ signal: 'reroute-other', owner: 'voice-inbox-fallback', count: 3 }],
      unsent: [{ family: 'sys-router-fail-open', other: 4, reasons: { 'no-table': 4 } }],
      detectorIssues: ['D5 error: read timeout'],
      filed: [{ stem: '20260929-050300-abcdef-self-improver', title: 'Systemic failure: sys-voice-route-unpicked (voice-inbox-fallback)' }],
    });
    const report = buildReport([], [], 0, 0, makeCensus(), undefined, null, section);

    assert.match(report, /\*Systemic failures \(1\)\* — 24h window ending 2026-09-28T05:00Z/);
    assert.match(report, /- `sys-voice-route-unpicked` ×5 — owner voice-inbox-fallback, first 2026-09-27T02:10Z, last 2026-09-28T04:40Z — proposed/);
    assert.match(report, /  ↳ workers died mid-run \[code\]/);
    assert.match(report, /  ↳ evidence: vi-aaa111, vi-bbb222/);
    assert.match(report, /Minor signals \(24h\): reroute-other 3/);
    assert.match(report, /Unsent alerts \(24h\): `sys-router-fail-open` 4× \(no-table ×4\)/);
    assert.match(report, /Detector issues: D5 error: read timeout/);
    assert.match(report, /Backlog filed \(1\): 20260929-050300-abcdef-self-improver — Systemic failure: sys-voice-route-unpicked \(voice-inbox-fall$/m);
  });

  it('renders the ⚠ recurred-after-fix marker and the rcaNote line when there is no diagnosis', () => {
    const section = makeSystemicSection({
      items: [{
        family: 'sys-router-fail-open', owner: 'model-router', count: 2,
        firstSeen: '2026-09-27T02:10:00.000Z', lastSeen: '2026-09-28T04:40:00.000Z',
        disposition: 'report-only: not allowlisted', rcaNote: '(no RCA row)',
        evidenceRefs: [], regressedAfterFix: true, fixedAt: '2026-09-26T00:00:00.000Z',
      }],
    });
    const report = buildReport([], [], 0, 0, makeCensus(), undefined, null, section);
    assert.match(report, /⚠ recurred after fix 2026-09-26T00:00:00\.000Z/);
    assert.match(report, /  ↳ \(no RCA row\)/);
  });

  it('shows the "… and N more" line when items exceed 10', () => {
    const items = Array.from({ length: 12 }, (_, i) => ({
      family: `sys-family-${i}`, owner: 'model-router', count: 1,
      firstSeen: '2026-09-27T02:10:00.000Z', lastSeen: '2026-09-28T04:40:00.000Z',
      disposition: 'proposed', evidenceRefs: [],
    }));
    const section = makeSystemicSection({ items });
    const report = buildReport([], [], 0, 0, makeCensus(), undefined, null, section);
    assert.match(report, /- … and 2 more \(see alert-census\.json\)/);
  });

  it('headline gains the systemic suffix only when items exist', () => {
    const withItems = makeSystemicSection({ items: [{ family: 'sys-a', owner: 'x', count: 1, firstSeen: '2026-09-27T00:00:00.000Z', lastSeen: '2026-09-28T00:00:00.000Z', disposition: 'proposed', evidenceRefs: [] }] });
    const withoutItems = makeSystemicSection();
    const census = makeCensus({ topLine: 'CENSUS-LINE' });

    const reportWith = buildReport([], [], 0, 0, census, undefined, null, withItems);
    assert.match(reportWith, /^CENSUS-LINE, 1 systemic \(24h\)$/m);

    const reportWithout = buildReport([], [], 0, 0, census, undefined, null, withoutItems);
    assert.match(reportWithout, /^CENSUS-LINE$/m);

    const reportNoSection = buildReport([], [], 0, 0, census, undefined, null, undefined);
    assert.match(reportNoSection, /^CENSUS-LINE$/m);
  });

  it('suppresses "Nothing to report" when systemic items exist, even with no entries/rollbacks', () => {
    const section = makeSystemicSection({ items: [{ family: 'sys-a', owner: 'x', count: 1, firstSeen: '2026-09-27T00:00:00.000Z', lastSeen: '2026-09-28T00:00:00.000Z', disposition: 'proposed', evidenceRefs: [] }] });
    const report = buildReport([], [], 0, 0, makeCensus(), undefined, null, section);
    assert.doesNotMatch(report, /Nothing to report/);

    const reportEmpty = buildReport([], [], 0, 0, makeCensus(), undefined, null, makeSystemicSection());
    assert.match(reportEmpty, /Nothing to report/);
  });

  // Orchestrator overrule (2026-09-28, WP-F deep-recheck): the builder gated the whole
  // §3.12 "Minor signals / Unsent alerts / Detector issues / Backlog filed" block on
  // `systemic.items.length > 0` — a broken detector or a filing on an otherwise-quiet night
  // (zero systemic items) was silently dropped from the report. Only the "Systemic failures"
  // item list itself depends on `items`.
  it('renders the Detector issues line on a quiet night (0 items) with a detector error', () => {
    const section = makeSystemicSection({ items: [], detectorIssues: ['D5 error: read timeout'] });
    const report = buildReport([], [], 0, 0, makeCensus(), undefined, null, section);
    assert.match(report, /Detector issues: D5 error: read timeout/);
    // A real detector-issues line is content — "Nothing to report" must not also appear.
    assert.doesNotMatch(report, /Nothing to report/);
  });

  it('renders Minor signals, Unsent alerts and Backlog filed on a quiet night (0 items)', () => {
    const section = makeSystemicSection({
      items: [],
      minor: [{ signal: 'reroute-other', owner: 'voice-inbox-fallback', count: 2 }],
      unsent: [{ family: 'sys-router-fail-open', other: 3, reasons: { 'no-table': 3 } }],
      filed: [{ stem: '20260929-050300-abcdef-self-improver', title: 'Systemic failure: sys-x (owner)' }],
    });
    const report = buildReport([], [], 0, 0, makeCensus(), undefined, null, section);
    assert.match(report, /Minor signals \(24h\): reroute-other 2/);
    assert.match(report, /Unsent alerts \(24h\): `sys-router-fail-open` 3× \(no-table ×3\)/);
    assert.match(report, /Backlog filed \(1\): 20260929-050300-abcdef-self-improver/);
    assert.doesNotMatch(report, /\*Systemic failures/, 'the item-list header must stay gated on items.length');
  });

  // Coordinator follow-up (2026-09-28): a throwing prepareSystemicStage/completeSystemicStage
  // inside main()'s .catch must still surface as a "Detector issues:" line naming the failed
  // stage, not silently vanish behind a console.error. main() itself isn't unit-testable
  // (unexported, no injectable stage functions), so this proves the end-to-end contract by
  // piping the exact section main() would build (via systemicStageFailureSection) through the
  // real buildReport — the same rendering path main() calls.
  it('a thrown prepareSystemicStage error renders as a Detector issues line, and suppresses Nothing to report', () => {
    const section = systemicStageFailureSection('prepareSystemicStage', new Error('RCA runner unavailable'), undefined, Date.parse('2026-09-28T05:00:00.000Z'));
    const report = buildReport([], [], 0, 0, makeCensus(), undefined, null, section);
    assert.match(report, /Detector issues: prepareSystemicStage failed: RCA runner unavailable/);
    assert.doesNotMatch(report, /Nothing to report/);
  });

  it('a thrown completeSystemicStage error renders as a Detector issues line, and suppresses Nothing to report', () => {
    const section = systemicStageFailureSection('completeSystemicStage', new Error('backlog write failed'), undefined, Date.parse('2026-09-28T05:00:00.000Z'));
    const report = buildReport([], [], 0, 0, makeCensus(), undefined, null, section);
    assert.match(report, /Detector issues: completeSystemicStage failed: backlog write failed/);
    assert.doesNotMatch(report, /Nothing to report/);
  });
});

describe('selectFamilyMessages — systemic operator-action families', () => {
  it('adds a systemic family with an operator-class RCA diagnosis to operator-action', () => {
    const systemicFamily = makeCensusFamily({
      family: 'sys-worker-spawn-auth', classification: 'systemic', owner: 'worker-exec',
      firstSeen: new Date().toISOString(),
    });
    const census = makeCensus({ families: [systemicFamily] });
    const operatorFamilies = new Map([['sys-worker-spawn-auth', 're-authenticate the CLI']]);

    const messages = selectFamilyMessages(census, operatorFamilies);
    assert.equal(messages.length, 1);
    assert.equal(messages[0].section, 'operator-action');
    assert.equal(messages[0].family.family, 'sys-worker-spawn-auth');
    assert.equal(messages[0].diagnosis, 're-authenticate the CLI');
  });

  it('does not add a systemic family absent from operatorFamilies', () => {
    const systemicFamily = makeCensusFamily({ family: 'sys-router-fail-open', classification: 'systemic', owner: 'model-router' });
    const census = makeCensus({ families: [systemicFamily] });
    const messages = selectFamilyMessages(census, new Map());
    assert.equal(messages.length, 0);
  });

  it('does not add a suppressed systemic family even when it is in operatorFamilies', () => {
    const systemicFamily = makeCensusFamily({ family: 'sys-worker-spawn-auth', classification: 'systemic', owner: 'worker-exec', suppressedBy: 'fix-record' });
    const census = makeCensus({ families: [systemicFamily] });
    const messages = selectFamilyMessages(census, new Map([['sys-worker-spawn-auth', 'x']]));
    assert.equal(messages.length, 0);
  });
});

describe('gateAndApprove — subsystem code-fix route', () => {
  let dir: string;

  beforeEach(async () => {
    dir = await createTempPaHome();
  });

  afterEach(async () => {
    await cleanup(dir);
  });

  function makeSubsystemProposal(overrides: Partial<DraftProposal> = {}): DraftProposal {
    return {
      name: 'sys-voice-inbox-fallback-fix', reason: 'sys-voice-route-unpicked: 5 in the detector window — workers died mid-run',
      source_message_ids: [], frontmatter: {}, prompt: '(code fix; see reason)',
      target_skill: 'voice-inbox-fallback', target_kind: 'subsystem',
      code_target: 'pa/src/lib/maintenance/jobs/voice-inbox-fallback.ts', family: 'sys-voice-route-unpicked',
      ...overrides,
    };
  }

  async function seedSubsystemDraft(): Promise<void> {
    await createTempDraft(dir, 'sys-voice-inbox-fallback-fix', 'inert (trigger record only)', {
      proposed_at: new Date().toISOString(),
      reason: 'sys-voice-route-unpicked: 5 in the detector window — workers died mid-run',
      source_turns: [],
      status: 'pending',
      fingerprint: computeFingerprint('sys-voice-inbox-fallback-fix', 'inert'),
      source_type: 'failure',
      target_skill: 'voice-inbox-fallback',
    });
  }

  it('routes a subsystem proposal to the code-fix route, never touching isCmdBasedTarget/loadSkill', async () => {
    await seedSubsystemDraft();
    let validateCalled = false;
    let receivedProposal: DraftProposal | undefined;

    const entries = await gateAndApprove(
      [{ proposal: makeSubsystemProposal(), sourceType: 'failure' }],
      {
        validateSkillFixFn: async () => { validateCalled = true; return 'validated'; },
        attemptCodeFixFn: async (proposal) => {
          receivedProposal = proposal;
          return { outcome: 'applied-code-fix', reason: "Applied and pushed autonomous code fix for 'voice-inbox-fallback' (commit sys1234abc5678).", commitHash: 'sys1234abc5678', filesChanged: [proposal.code_target!] };
        },
      }
    );

    assert.equal(entries.length, 1);
    assert.equal(entries[0].outcome, 'applied-code-fix');
    assert.equal(entries[0].family, 'sys-voice-route-unpicked');
    assert.equal(validateCalled, false, 'a subsystem target must never reach the prompt-fix validation path');
    assert.equal(receivedProposal?.target_kind, 'subsystem');
  });

  it('records a fix-ledger record with the commit on a subsystem applied-code-fix', async () => {
    await seedSubsystemDraft();
    await gateAndApprove(
      [{ proposal: makeSubsystemProposal(), sourceType: 'failure' }],
      {
        attemptCodeFixFn: async (proposal) => ({
          outcome: 'applied-code-fix',
          reason: "Applied and pushed autonomous code fix for 'voice-inbox-fallback' (commit sys1234abc5678).",
          commitHash: 'sys1234abc5678',
          filesChanged: [proposal.code_target!],
        }),
      }
    );
    const records = await readFixLedger(dir);
    assert.equal(records.length, 1);
    assert.equal(records[0].family, 'sys-voice-route-unpicked');
    assert.equal(records[0].commit, 'sys1234abc5678');
    assert.equal(records[0].source, 'self-improver');
  });

  it('threads reportOnlyPaths from GateDeps into attemptCodeFixFn', async () => {
    await seedSubsystemDraft();
    let receivedOpts: any;
    await gateAndApprove(
      [{ proposal: makeSubsystemProposal(), sourceType: 'failure' }],
      {
        reportOnlyPaths: ['projects/x/extra.ts'],
        attemptCodeFixFn: async (_proposal, _evidence, opts) => { receivedOpts = opts; return { outcome: 'code-fix-reverted', reason: 'x' }; },
      }
    );
    assert.deepEqual(receivedOpts?.reportOnlyPaths, ['projects/x/extra.ts']);
  });
});

describe('rollback — census-driven subsystem arm', () => {
  it('passes deps.census through to checkForRollbacksFn', async () => {
    const census = makeCensus();
    let received: AlertCensus | undefined;
    const deps: RollbackDeps = {
      checkForRollbacksFn: async (c) => { received = c; return []; },
      census,
    };
    await rollback(deps);
    assert.equal(received, census);
  });

  it('tags rolled-back and rollback-failed audit records target_kind:"subsystem" for a subsystem flag, and leaves it off otherwise', async () => {
    const dir = await createTempPaHome();
    try {
      const subsystemFlag: RollbackFlag = { kind: 'git-revert', skillName: 'voice-inbox-fallback', draftName: 'sys-voice-inbox-fallback-fix', commitHash: 'sys1234abc5678', targetKind: 'subsystem' };
      const skillFlag: RollbackFlag = { kind: 'git-revert', skillName: 'other-skill', draftName: 'other-skill-alert-fix', commitHash: 'aaa1111bbb2222' };

      const { appendAuditRecord, readAuditRecords } = await import('../src/lib/improvement-audit.js');
      await gitRevertRollbackFixture(dir);

      const execCalls: string[] = [];
      const execFn = async (command: string) => {
        execCalls.push(command);
        if (command.startsWith('git rev-parse HEAD')) return { stdout: 'revert1234abcd\n', stderr: '' };
        if (command.startsWith('git rev-parse --abbrev-ref HEAD')) return { stdout: 'main\n', stderr: '' };
        if (command.startsWith('git diff-tree')) return { stdout: '', stderr: '' };
        if (command.startsWith('git status --porcelain')) return { stdout: '', stderr: '' };
        return { stdout: '', stderr: '' };
      };

      await rollback({
        checkForRollbacksFn: async () => [subsystemFlag, skillFlag],
        execFn,
        gitGuardFn: async () => ({ allowed: true, reason: '' }),
        blackboardFn: { acquireLock: async () => true, updateHeartbeat: async () => {}, releaseLock: async () => {} } as any,
      });

      const records = await readAuditRecords();
      const subsystemRecord = records.find((r) => r.commit_hash === 'sys1234abc5678');
      const skillRecord = records.find((r) => r.commit_hash === 'aaa1111bbb2222');
      assert.equal(subsystemRecord?.action, 'rolled-back');
      assert.equal(subsystemRecord?.target_kind, 'subsystem');
      assert.equal(skillRecord?.action, 'rolled-back');
      assert.equal(skillRecord?.target_kind, undefined);
    } finally {
      await cleanup(dir);
    }
  });
});

// Minimal draft fixtures so markDraftMeta('rejected_post_rollback') has somewhere to write.
async function gitRevertRollbackFixture(dir: string): Promise<void> {
  await createTempDraft(dir, 'sys-voice-inbox-fallback-fix', 'inert', {
    proposed_at: new Date().toISOString(), reason: 'x', source_turns: [], status: 'approved',
    fingerprint: computeFingerprint('sys-voice-inbox-fallback-fix', 'inert'), source_type: 'failure', target_skill: 'voice-inbox-fallback',
  });
  await createTempDraft(dir, 'other-skill-alert-fix', 'inert', {
    proposed_at: new Date().toISOString(), reason: 'x', source_turns: [], status: 'approved',
    fingerprint: computeFingerprint('other-skill-alert-fix', 'inert'), source_type: 'failure', target_skill: 'other-skill',
  });
}
