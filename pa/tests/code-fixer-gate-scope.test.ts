import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import {
  codeFixGateScope,
  consecutiveStarvedNights,
  CODE_FIX_ACTIONS,
} from '../src/code-fixer.js';
import type { DraftProposal } from '../src/types.js';
import type { AuditRecord } from '../src/lib/improvement-audit.js';

// ---------------------------------------------------------------------------
// codeFixGateScope / consecutiveStarvedNights — PURE functions only (no exec fakes,
// no temp PA_HOME, no filesystem). architecture-foundations phase 1, WP-E, §4.9.
// ---------------------------------------------------------------------------

function makeProposal(overrides: Partial<DraftProposal> = {}): DraftProposal {
  return {
    name: 'daily-mail-brief-fix',
    reason: 'Recurring missing BRIEFING marker.',
    source_message_ids: [],
    frontmatter: {},
    prompt: '(unused for code fixes)',
    target_skill: 'daily-mail-brief',
    ...overrides,
  };
}

describe('codeFixGateScope', () => {
  it('job target yields the job file and its pa/tests test file', () => {
    const proposal = makeProposal({
      target_skill: 'observations-prune',
      target_kind: 'maintenance-job',
      code_target: 'pa/src/lib/maintenance/jobs/observations-prune.ts',
    });
    const scope = codeFixGateScope(proposal, true, '');
    assert.equal(scope.wholeTree, false);
    assert.deepEqual(scope.paths, [
      'pa/src/lib/maintenance/jobs/observations-prune.ts',
      'pa/tests/observations-prune.test.ts',
    ]);
  });

  it('project skill yields its dir plus a code_target outside it', () => {
    const proposal = makeProposal({
      target_skill: 'daily-mail-brief',
      code_target: 'pa/src/lib/notify.ts',
    });
    const scope = codeFixGateScope(proposal, false, 'projects/daily-mail-brief');
    assert.equal(scope.wholeTree, false);
    assert.deepEqual(scope.paths, ['projects/daily-mail-brief', 'pa/src/lib/notify.ts']);
  });

  it('repo-root skill without code_target is whole-tree', () => {
    const proposal = makeProposal({ target_skill: 'some-repo-root-skill' });
    const scope = codeFixGateScope(proposal, false, '');
    assert.deepEqual(scope, { wholeTree: true, paths: [] });
  });

  // WP-E (2026-09-28 systemic-failure spec, §5.7 item 4): a subsystem target — no skill.md,
  // no project dir — scopes to its code_target plus a synthesized pa/tests test file when the
  // target lives under pa/src/, else the code_target alone.
  it('subsystem target under pa/src/ yields the code_target and its pa/tests test file', () => {
    const proposal = makeProposal({
      target_skill: 'voice-inbox-fallback',
      target_kind: 'subsystem',
      code_target: 'pa/src/lib/maintenance/jobs/voice-inbox-fallback.ts',
      family: 'sys-voice-route-unpicked',
    });
    const scope = codeFixGateScope(proposal, false, '');
    assert.equal(scope.wholeTree, false);
    assert.deepEqual(scope.paths, [
      'pa/src/lib/maintenance/jobs/voice-inbox-fallback.ts',
      'pa/tests/voice-inbox-fallback.test.ts',
    ]);
  });

  it('subsystem target outside pa/src/ yields just the code_target', () => {
    const proposal = makeProposal({
      target_skill: 'voice-inbox-ledger',
      target_kind: 'subsystem',
      code_target: 'projects/voice-inbox/src/ledger.ts',
      family: 'sys-routing-receipt-closed',
    });
    const scope = codeFixGateScope(proposal, false, '');
    assert.deepEqual(scope, { wholeTree: false, paths: ['projects/voice-inbox/src/ledger.ts'] });
  });
});

describe('CODE_FIX_ACTIONS — report-only actions (WP-E, 2026-09-28 systemic-failure spec)', () => {
  it('includes both new report-only audit actions', () => {
    assert.ok(CODE_FIX_ACTIONS.has('code-fix-skipped-report-only'));
    assert.ok(CODE_FIX_ACTIONS.has('reverted-report-only-path'));
  });
});

// ---------------------------------------------------------------------------
// consecutiveStarvedNights — local-date grouping. Fixtures are Date.now()-relative
// (never absolute literals, per the coordination rules' fixture-time-bomb rule).
// ---------------------------------------------------------------------------

function starvedRecord(ts: string): AuditRecord {
  return {
    ts,
    draft: 'daily-mail-brief-fix',
    source_type: 'failure',
    action: 'code-fix-skipped-concurrent-activity',
    risk_flags: [],
    reason: 'Active reservations: r-x (waveA-wp1) — deferring to avoid concurrent work.',
  };
}

function appliedRecord(ts: string): AuditRecord {
  return {
    ts,
    draft: 'daily-mail-brief-fix',
    source_type: 'failure',
    action: 'applied-code-fix',
    risk_flags: [],
    reason: 'applied',
  };
}

const DAY_MS = 24 * 60 * 60 * 1000;

describe('consecutiveStarvedNights', () => {
  it('counts 3 for three starved local nights and 0 when today has an applied fix', () => {
    const now = Date.now();
    const starvedRecords: AuditRecord[] = [
      starvedRecord(new Date(now).toISOString()),
      starvedRecord(new Date(now - DAY_MS).toISOString()),
      starvedRecord(new Date(now - 2 * DAY_MS).toISOString()),
    ];
    assert.equal(consecutiveStarvedNights(starvedRecords, now), 3);

    const appliedToday: AuditRecord[] = [
      appliedRecord(new Date(now).toISOString()),
      starvedRecord(new Date(now - DAY_MS).toISOString()),
      starvedRecord(new Date(now - 2 * DAY_MS).toISOString()),
    ];
    assert.equal(consecutiveStarvedNights(appliedToday, now), 0);
  });

  it('a night with no code-fix record breaks the streak', () => {
    const now = Date.now();
    // Today and yesterday starved; the day before has NO CODE_FIX_ACTIONS record at all
    // (a night the job never ran) — the streak stops there, so only 2 nights count.
    const records: AuditRecord[] = [
      starvedRecord(new Date(now).toISOString()),
      starvedRecord(new Date(now - DAY_MS).toISOString()),
      // no record for now - 2*DAY_MS
      starvedRecord(new Date(now - 3 * DAY_MS).toISOString()),
    ];
    assert.equal(consecutiveStarvedNights(records, now), 2);
  });

  it('CODE_FIX_ACTIONS includes every code-fix action the paging counter groups by', () => {
    assert.ok(CODE_FIX_ACTIONS.has('applied-code-fix'));
    assert.ok(CODE_FIX_ACTIONS.has('code-fix-skipped-concurrent-activity'));
    assert.ok(CODE_FIX_ACTIONS.has('reverted-protected-path'));
    assert.ok(!CODE_FIX_ACTIONS.has('rejected_auto'));
  });
});
