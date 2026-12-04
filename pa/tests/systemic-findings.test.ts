// Operational switch kept on purpose (operator 2026-12-01): self_improver.systemic.enabled. Only rollout safety switches are retired.
import { describe, it, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm, readFile, readdir, writeFile } from 'fs/promises';
import { tmpdir } from 'os';
import { join } from 'path';
import {
  prepareSystemicStage,
  completeSystemicStage,
  commitSystemicWindow,
  dispositionFor,
  systemicStageFailureSection,
} from '../src/lib/systemic-findings.js';
import type { PreparedSystemic, StageEntry } from '../src/lib/systemic-findings.js';
import { resolveSystemicConfig, SYSTEMIC_FAMILY } from '../src/lib/systemic-types.js';
import type { RcaRow, ComplaintCluster, SystemicConfig } from '../src/lib/systemic-types.js';
import { emptySystemicState, readSystemicState, writeSystemicState } from '../src/lib/systemic-state.js';
import type { SystemicState } from '../src/lib/systemic-state.js';
import type { AlertCensus, CensusFamily } from '../src/lib/alert-census.js';
import type { AuditRecord } from '../src/lib/improvement-audit.js';
import type { RunOptions } from '../src/types.js';
import { mutateReviewsStore, readReviewsStore } from '../src/lib/self-improver-reviews.js';
import type { SubsystemGrant } from '../src/lib/self-improver-reviews.js';

// ---------------------------------------------------------------------------
// Self-improver systemic-failure orchestration (2026-09-28, WP-F).
// ---------------------------------------------------------------------------

let paHome: string;
let repoRoot: string;

beforeEach(async () => {
  paHome = await mkdtemp(join(tmpdir(), 'pa-systemic-findings-home-'));
  repoRoot = await mkdtemp(join(tmpdir(), 'pa-systemic-findings-repo-'));
});

afterEach(async () => {
  await rm(paHome, { recursive: true, force: true });
  await rm(repoRoot, { recursive: true, force: true });
});

function makeFamily(overrides: Partial<CensusFamily> = {}): CensusFamily {
  return {
    family: 'sys-voice-route-unpicked',
    subjectSample: 'sys-voice-route-unpicked',
    sent: 0, suppressed: 0, other: 0,
    firstSeen: '2026-09-27T02:00:00.000Z',
    lastSeen: '2026-09-28T02:00:00.000Z',
    ownerKind: 'subsystem',
    owner: 'voice-inbox-fallback',
    distinctBodies: 0,
    classification: 'systemic',
    source: 'detector',
    majorRule: 'reroute-without-worker',
    count: 5,
    evidence: [{ kind: 'ledger-task', ref: 'vi-1111', at: '2026-09-28T02:00:00.000Z', excerpt: 'rerouted' }],
    ...overrides,
  };
}

function makeCensus(families: CensusFamily[], overrides: Partial<AlertCensus> = {}): AlertCensus {
  return {
    generatedAt: '2026-09-28T05:00:00.000Z',
    windowDays: 7,
    since: '2026-09-21T05:00:00.000Z',
    until: '2026-09-28T05:00:00.000Z',
    totalSent: 0, totalSuppressed: 0, sentPerDay: {},
    families,
    maskedFailures: [],
    topLine: 'test top line',
    detectorWindow: { since: '2026-09-27T05:00:00.000Z', until: '2026-09-28T05:00:00.000Z' },
    minorSignals: [],
    detectorErrors: [],
    detectorPartial: [],
    ...overrides,
  };
}

function makeRcaRow(overrides: Partial<RcaRow> = {}): RcaRow {
  return { family: 'sys-voice-route-unpicked', diagnosis: 'workers died mid-run', confidence: 0.8, fix_class: 'code', code_target: 'pa/src/lib/maintenance/jobs/voice-inbox-fallback.ts', ...overrides };
}

function makePrepared(overrides: Partial<PreparedSystemic> = {}): PreparedSystemic {
  return {
    families: [],
    rca: { status: 'ok', rows: new Map(), capped: [] },
    proposalInput: { rcaByFamily: new Map(), autoApplyFamilies: [], reportOnlyExtra: [], recentSubsystemTargets: new Set() },
    operatorFamilies: new Map(),
    state: emptySystemicState(),
    stateCorrupt: false,
    ...overrides,
  };
}

function fakeRunner(output: string, success = true): (prompt: string, opts: RunOptions) => Promise<{ result: { success: boolean; output: string; error?: string; exitCode: number }; worker: string }> {
  return async () => ({ result: { success, output, error: success ? undefined : output, exitCode: success ? 0 : 1 }, worker: 'fake' });
}

// ---------------------------------------------------------------------------
// dispositionFor — §3.12 table, exact strings.
// ---------------------------------------------------------------------------

describe('dispositionFor', () => {
  const cfg: SystemicConfig = resolveSystemicConfig({ autoApplyFamilies: ['sys-voice-route-unpicked'] });

  it('row 1: an applied-code-fix report entry -> applied <first 7 of commit>', () => {
    const f = makeFamily();
    const entries: StageEntry[] = [{ name: 'sys-voice-inbox-fallback-fix', family: f.family, outcome: 'applied-code-fix', detail: "Applied and pushed autonomous code fix for 'voice-inbox-fallback' (commit abc1234def5678)." }];
    const p = makePrepared();
    assert.equal(dispositionFor(f, p, entries, cfg), 'applied abc1234');
  });

  // 2026-09-28, WP-F deep-recheck: dispositionFor prefers the structured `commitHash` field
  // over regex-parsing `detail` — a real code-fixer commit hash is not guaranteed to be pure
  // hex-looking in every test fixture, and the real field is authoritative regardless of the
  // free-text reason's exact wording.
  it('row 1: prefers the structured commitHash field over regex-parsing detail', () => {
    const f = makeFamily();
    const entries: StageEntry[] = [{
      name: 'sys-voice-inbox-fallback-fix', family: f.family, outcome: 'applied-code-fix',
      detail: "Applied and pushed autonomous code fix for 'voice-inbox-fallback' (commit deadbeef0000).",
      commitHash: 'sys1234abc5678',
    }];
    const p = makePrepared();
    assert.equal(dispositionFor(f, p, entries, cfg), 'applied sys1234');
  });

  it('row 2: any other code-fix-* / code-fix-reverted report entry -> attempted: <outcome>', () => {
    const f = makeFamily();
    const entries: StageEntry[] = [{ name: 'x', family: f.family, outcome: 'code-fix-reverted' }];
    const p = makePrepared();
    assert.equal(dispositionFor(f, p, entries, cfg), 'attempted: code-fix-reverted');
  });

  it('row 3: rcaResult.status failed -> report-only: RCA unavailable', () => {
    const f = makeFamily();
    const p = makePrepared({ rca: { status: 'failed', rows: new Map(), capped: [], error: 'timeout' } });
    assert.equal(dispositionFor(f, p, [], cfg), 'report-only: RCA unavailable');
  });

  it('row 4: family capped by the 12-family cap -> report-only: no diagnosis', () => {
    const f = makeFamily();
    const p = makePrepared({ rca: { status: 'ok', rows: new Map(), capped: [f.family] } });
    assert.equal(dispositionFor(f, p, [], cfg), 'report-only: no diagnosis');
  });

  it('row 4: no RCA row at all -> report-only: no diagnosis', () => {
    const f = makeFamily();
    const p = makePrepared({ rca: { status: 'ok', rows: new Map(), capped: [] } });
    assert.equal(dispositionFor(f, p, [], cfg), 'report-only: no diagnosis');
  });

  it('row 5: fix_class !== code -> report-only: fix class <fix_class>', () => {
    const f = makeFamily();
    const row = makeRcaRow({ fix_class: 'operator' });
    const p = makePrepared({ rca: { status: 'ok', rows: new Map([[f.family, row]]), capped: [] } });
    assert.equal(dispositionFor(f, p, [], cfg), 'report-only: fix class operator');
  });

  it('row 6: code_target null -> report-only: no code target', () => {
    const f = makeFamily();
    const row = makeRcaRow({ code_target: null });
    const p = makePrepared({ rca: { status: 'ok', rows: new Map([[f.family, row]]), capped: [] } });
    assert.equal(dispositionFor(f, p, [], cfg), 'report-only: no code target');
  });

  it('row 7: report-only path class -> report-only: <class>', () => {
    const f = makeFamily();
    const row = makeRcaRow({ code_target: 'pa/src/lib/notify.ts' });
    const p = makePrepared({ rca: { status: 'ok', rows: new Map([[f.family, row]]), capped: [] } });
    assert.equal(dispositionFor(f, p, [], cfg), 'report-only: bot-core');
  });

  it('row 8: owner in cooldown -> cooldown', () => {
    const f = makeFamily();
    const row = makeRcaRow();
    const p = makePrepared({
      rca: { status: 'ok', rows: new Map([[f.family, row]]), capped: [] },
      proposalInput: { rcaByFamily: new Map(), autoApplyFamilies: [f.family], reportOnlyExtra: [], recentSubsystemTargets: new Set([f.owner!]) },
    });
    assert.equal(dispositionFor(f, p, [], cfg), 'cooldown');
  });

  it('row 9: family not allowlisted -> report-only: not allowlisted', () => {
    const f = makeFamily();
    const row = makeRcaRow();
    const p = makePrepared({ rca: { status: 'ok', rows: new Map([[f.family, row]]), capped: [] } });
    const cfgEmpty = resolveSystemicConfig({ autoApplyFamilies: [] });
    assert.equal(dispositionFor(f, p, [], cfgEmpty), 'report-only: not allowlisted');
  });

  it('row 10: allowlisted, code, real path, no cooldown -> proposed', () => {
    const f = makeFamily();
    const row = makeRcaRow();
    const p = makePrepared({
      rca: { status: 'ok', rows: new Map([[f.family, row]]), capped: [] },
      proposalInput: { rcaByFamily: new Map(), autoApplyFamilies: [f.family], reportOnlyExtra: [], recentSubsystemTargets: new Set() },
    });
    assert.equal(dispositionFor(f, p, [], cfg), 'proposed');
  });

  it('appends "; filed <stem>" when filed this run', () => {
    const f = makeFamily();
    const row = makeRcaRow();
    const p = makePrepared({ rca: { status: 'ok', rows: new Map([[f.family, row]]), capped: [] } });
    assert.equal(dispositionFor(f, p, [], cfg, { stem: '20260928-050000-abc123-self-improver' }), 'proposed; filed 20260928-050000-abc123-self-improver');
  });

  it('appends "; filed <YYYY-MM-DD>" when filed earlier within 14 days', () => {
    const f = makeFamily();
    const row = makeRcaRow();
    const p = makePrepared({ rca: { status: 'ok', rows: new Map([[f.family, row]]), capped: [] } });
    assert.equal(dispositionFor(f, p, [], cfg, { filedAt: '2026-09-20T05:00:00.000Z' }), 'proposed; filed 2026-09-20');
  });
});

// ---------------------------------------------------------------------------
// prepareSystemicStage
// ---------------------------------------------------------------------------

describe('prepareSystemicStage', () => {
  it('skips the RCA runner when config.enabled is false', async () => {
    const census = makeCensus([makeFamily()]);
    const cfg = resolveSystemicConfig({ enabled: false });
    let called = false;
    const runner = (async (...args: any[]) => { called = true; return fakeRunner('[]')(args[0], args[1]); }) as any;
    const result = await prepareSystemicStage(census, { paHome, repoRoot, nowMs: Date.parse('2026-09-28T05:00:00.000Z'), config: cfg, runner });
    assert.equal(called, false);
    assert.equal(result.rca.status, 'disabled');
  });

  it('nulls a code_target that does not exist on disk', async () => {
    const census = makeCensus([makeFamily()]);
    const cfg = resolveSystemicConfig();
    const runner = fakeRunner(JSON.stringify([{ family: 'sys-voice-route-unpicked', diagnosis: 'x', confidence: 0.5, fix_class: 'code', code_target: 'pa/src/does-not-exist.ts' }]));
    const result = await prepareSystemicStage(census, { paHome, repoRoot, nowMs: Date.parse('2026-09-28T05:00:00.000Z'), config: cfg, runner: runner as any });
    assert.equal(result.rca.rows.get('sys-voice-route-unpicked')?.code_target, null);
  });

  it('builds recentSubsystemTargets from applied-code-fix/rolled-back audit records within 3 days', async () => {
    const census = makeCensus([makeFamily()]);
    const cfg = resolveSystemicConfig();
    const nowMs = Date.parse('2026-09-28T05:00:00.000Z');
    const records: AuditRecord[] = [
      { ts: '2026-09-27T05:00:00.000Z', draft: 'd1', source_type: 'failure', target_skill: 'voice-inbox-fallback', target_kind: 'subsystem', action: 'applied-code-fix', risk_flags: [], reason: 'x' },
      { ts: '2026-09-20T05:00:00.000Z', draft: 'd2', source_type: 'failure', target_skill: 'lane-watchdog', target_kind: 'subsystem', action: 'applied-code-fix', risk_flags: [], reason: 'x' },
      { ts: '2026-09-27T06:00:00.000Z', draft: 'd3', source_type: 'failure', target_skill: 'model-router', target_kind: 'skill', action: 'applied-code-fix', risk_flags: [], reason: 'x' },
    ];
    const result = await prepareSystemicStage(census, {
      paHome, repoRoot, nowMs, config: cfg, runner: fakeRunner('[]') as any,
      readAuditRecordsFn: async () => records,
    });
    assert.deepEqual([...result.proposalInput.recentSubsystemTargets].sort(), ['voice-inbox-fallback']);
  });

  it('collects operator-class RCA rows into operatorFamilies', async () => {
    const family = makeFamily({ family: 'sys-worker-spawn-auth', owner: 'worker-exec' });
    const census = makeCensus([family]);
    const cfg = resolveSystemicConfig();
    const runner = fakeRunner(JSON.stringify([{ family: 'sys-worker-spawn-auth', diagnosis: 're-authenticate the CLI', confidence: 0.9, fix_class: 'operator', code_target: null }]));
    const result = await prepareSystemicStage(census, { paHome, repoRoot, nowMs: Date.parse('2026-09-28T05:00:00.000Z'), config: cfg, runner: runner as any });
    assert.equal(result.operatorFamilies.get('sys-worker-spawn-auth'), 're-authenticate the CLI');
  });

  it('excludes suppressed and non-systemic families from the RCA input', async () => {
    const suppressed = makeFamily({ family: 'sys-a', suppressedBy: 'fix-record' });
    const notify = makeFamily({ family: 'sys-b', classification: 'human-gated', majorRule: undefined });
    const census = makeCensus([suppressed, notify]);
    const cfg = resolveSystemicConfig();
    const result = await prepareSystemicStage(census, { paHome, repoRoot, nowMs: Date.parse('2026-09-28T05:00:00.000Z'), config: cfg, runner: fakeRunner('[]') as any });
    assert.deepEqual(result.families, []);
  });
});

// ---------------------------------------------------------------------------
// completeSystemicStage — filing (§3.11) and report rendering.
// ---------------------------------------------------------------------------

function makeCluster(overrides: Partial<ComplaintCluster> = {}): ComplaintCluster {
  return {
    key: 'conv-1',
    disposition: 'open',
    openReason: 'stuck',
    firstComplaintAt: '2026-09-26T05:00:00.000Z',
    lastComplaintAt: '2026-09-26T05:00:00.000Z',
    firstEverComplaintAt: '2026-09-26T05:00:00.000Z',
    threads: 1,
    complaintIds: ['s-aaa'],
    complaints: [{ taskId: 's-aaa', state: 'awaiting_input', createdAt: '2026-09-26T05:00:00.000Z', text: 'this is stuck', answer: null }],
    ...overrides,
  };
}

describe('completeSystemicStage — filing', () => {
  it('files an eligible open cluster and writes a matching fragment', async () => {
    const cluster = makeCluster();
    const complaintFamily = makeFamily({ family: SYSTEMIC_FAMILY.complaintOpen, owner: 'voice-inbox-ledger', majorRule: 'complaint-open', complaintClusters: [cluster] });
    const census = makeCensus([complaintFamily]);
    const cfg = resolveSystemicConfig({ complaints: { fileAfterHours: 24, lookbackDays: 7 } });
    const nowMs = Date.parse('2026-09-28T05:00:00.000Z'); // 47h after firstComplaintAt >= 24h
    const p = makePrepared({ families: [complaintFamily] });

    const section = await completeSystemicStage(census, p, [], { paHome, repoRoot, nowMs, config: cfg });
    assert.equal(section.filed.length, 1);
    assert.match(section.filed[0].title, /^Operator complaint unresolved: this is stuck$/);

    const files = await readdir(join(repoRoot, 'backlog', 'fragments'));
    assert.equal(files.length, 1);
    const fragment = JSON.parse(await readFile(join(repoRoot, 'backlog', 'fragments', files[0]), 'utf8'));
    assert.equal(fragment.verb, 'add');
    // AI-407: complaint clusters carry no structured subsystem field, so the
    // filing defaults to the bugs-misc catch-all ('bugs' is retired).
    assert.equal(fragment.section, 'bugs-misc');
    assert.match(fragment.body, /^Bug \/ P2 \/ OPEN — Filed by the self-improver \(systemic detector D10\)\./);
    assert.match(fragment.body, /1 complaint\(s\) in 1 thread\(s\) about conversation conv-1/);
    assert.match(fragment.body, /RCA: unavailable\.$/);

    const { state } = await readSystemicState(paHome);
    assert.ok(state.clusters['conv-1']?.filedAt);
  });

  it('AI-407: family filing routes the fragment section by the structured subsystem owner; an unknown owner lands the bugs-misc catch-all', async () => {
    const cfg = resolveSystemicConfig();
    const known = makeFamily({ family: 'sys-router-fail-open', owner: 'model-router' });
    const unknown = makeFamily({ family: 'sys-voice-route-unpicked', owner: 'brand-new-subsystem' });
    const census = makeCensus([known, unknown]);
    const seeded = {
      version: 1 as const,
      families: {
        'sys-router-fail-open': { nights: ['2026-09-26', '2026-09-27'], firstSeen: '2026-09-26T00:00:00Z', lastSeen: '2026-09-27T00:00:00Z' },
        'sys-voice-route-unpicked': { nights: ['2026-09-26', '2026-09-27'], firstSeen: '2026-09-26T00:00:00Z', lastSeen: '2026-09-27T00:00:00Z' },
      },
      clusters: {},
    };
    await writeSystemicState(paHome, seeded);
    // filing eligibility reads the PREPARED state snapshot (p.state), with
    // todayIst appended by the stage itself — seed two prior nights.
    const p = makePrepared({ families: [known, unknown], state: seeded });
    const section = await completeSystemicStage(census, p, [], { paHome, repoRoot, nowMs: Date.parse('2026-09-28T05:00:00.000Z'), config: cfg });
    assert.equal(section.filed.length, 2, `expected both families filed (${section.detectorIssues.join('; ')})`);
    const files = await readdir(join(repoRoot, 'backlog', 'fragments'));
    assert.equal(files.length, 2);
    const sectionByTitle: Record<string, string> = {};
    for (const f of files) {
      const frag = JSON.parse(await readFile(join(repoRoot, 'backlog', 'fragments', f), 'utf8')) as { title: string; section: string };
      sectionByTitle[frag.title] = frag.section;
    }
    assert.equal(sectionByTitle['Systemic failure: sys-router-fail-open (model-router)'], 'bugs-routing');
    assert.equal(sectionByTitle['Systemic failure: sys-voice-route-unpicked (brand-new-subsystem)'], 'bugs-misc');
  });

  it('respects the baseline_after cutoff — a cluster whose FIRST-EVER complaint predates it is never filed', async () => {
    const cluster = makeCluster({ firstEverComplaintAt: '2026-09-01T00:00:00.000Z' });
    const complaintFamily = makeFamily({ family: SYSTEMIC_FAMILY.complaintOpen, complaintClusters: [cluster] });
    const census = makeCensus([complaintFamily]);
    const cfg = resolveSystemicConfig({ complaints: { fileAfterHours: 24, lookbackDays: 7, baselineAfter: '2026-09-21T00:00:00.000Z' } });
    const p = makePrepared({ families: [complaintFamily] });
    const section = await completeSystemicStage(census, p, [], { paHome, repoRoot, nowMs: Date.parse('2026-09-28T05:00:00.000Z'), config: cfg });
    assert.equal(section.filed.length, 0);
  });

  it('takes clusters before families and respects the nightly cap', async () => {
    const cluster = makeCluster();
    const complaintFamily = makeFamily({ family: SYSTEMIC_FAMILY.complaintOpen, complaintClusters: [cluster] });
    const otherFamily = makeFamily({ family: 'sys-router-fail-open', owner: 'model-router' });
    const census = makeCensus([complaintFamily, otherFamily]);
    const cfg = resolveSystemicConfig({ backlogMaxPerNight: 1, complaints: { fileAfterHours: 24, lookbackDays: 7 } });
    // Seed two prior nights for otherFamily so it is filing-eligible too.
    await writeSystemicState(paHome, {
      version: 1,
      families: { 'sys-router-fail-open': { nights: ['2026-09-26', '2026-09-27'], firstSeen: '2026-09-26T00:00:00Z', lastSeen: '2026-09-27T00:00:00Z' } },
      clusters: {},
    });
    const p = makePrepared({ families: [complaintFamily, otherFamily] });
    const section = await completeSystemicStage(census, p, [], { paHome, repoRoot, nowMs: Date.parse('2026-09-28T05:00:00.000Z'), config: cfg });
    assert.equal(section.filed.length, 1);
    assert.match(section.filed[0].title, /^Operator complaint unresolved:/);
  });

  it('a family needs two consecutive nights to file, and the first night alone does not file it', async () => {
    const family = makeFamily({ family: 'sys-router-fail-open', owner: 'model-router' });
    const census = makeCensus([family]);
    const cfg = resolveSystemicConfig();
    const p = makePrepared({ families: [family] });
    const section = await completeSystemicStage(census, p, [], { paHome, repoRoot, nowMs: Date.parse('2026-09-28T05:00:00.000Z'), config: cfg });
    assert.equal(section.filed.length, 0);
    const { state } = await readSystemicState(paHome);
    assert.deepEqual(state.families['sys-router-fail-open']?.nights, ['2026-09-28']);
  });

  it('a family with a fix-ledger fixedAt on the census family is never filed', async () => {
    const family = makeFamily({ family: 'sys-router-fail-open', owner: 'model-router', fixedAt: '2026-09-27T00:00:00.000Z' });
    const census = makeCensus([family]);
    const cfg = resolveSystemicConfig();
    await writeSystemicState(paHome, {
      version: 1,
      families: { 'sys-router-fail-open': { nights: ['2026-09-26', '2026-09-27'], firstSeen: '2026-09-26T00:00:00Z', lastSeen: '2026-09-27T00:00:00Z' } },
      clusters: {},
    });
    const p = makePrepared({ families: [family] });
    const section = await completeSystemicStage(census, p, [], { paHome, repoRoot, nowMs: Date.parse('2026-09-28T05:00:00.000Z'), config: cfg });
    assert.equal(section.filed.length, 0);
  });

  it('a family with an applied-code-fix report entry THIS run is never filed', async () => {
    const family = makeFamily({ family: 'sys-router-fail-open', owner: 'model-router' });
    const census = makeCensus([family]);
    const cfg = resolveSystemicConfig();
    await writeSystemicState(paHome, {
      version: 1,
      families: { 'sys-router-fail-open': { nights: ['2026-09-26', '2026-09-27'], firstSeen: '2026-09-26T00:00:00Z', lastSeen: '2026-09-27T00:00:00Z' } },
      clusters: {},
    });
    const p = makePrepared({ families: [family] });
    const entries: StageEntry[] = [{ name: 'sys-model-router-fix', family: 'sys-router-fail-open', outcome: 'applied-code-fix', detail: 'Applied and pushed autonomous code fix for x (commit 1234567abcd).' }];
    const section = await completeSystemicStage(census, p, entries, { paHome, repoRoot, nowMs: Date.parse('2026-09-28T05:00:00.000Z'), config: cfg });
    assert.equal(section.filed.length, 0);
  });

  it('filing is idempotent — a family already filed within 14 days is not re-filed', async () => {
    const family = makeFamily({ family: 'sys-router-fail-open', owner: 'model-router' });
    const census = makeCensus([family]);
    const cfg = resolveSystemicConfig();
    await writeSystemicState(paHome, {
      version: 1,
      families: {
        'sys-router-fail-open': {
          nights: ['2026-09-26', '2026-09-27'], firstSeen: '2026-09-26T00:00:00Z', lastSeen: '2026-09-27T00:00:00Z',
          filedAt: '2026-09-27T05:00:00.000Z', stem: 'prior-stem',
        },
      },
      clusters: {},
    });
    const p = makePrepared({ families: [family] });
    const section = await completeSystemicStage(census, p, [], { paHome, repoRoot, nowMs: Date.parse('2026-09-28T05:00:00.000Z'), config: cfg });
    assert.equal(section.filed.length, 0);
    const files = await readdir(join(repoRoot, 'backlog', 'fragments')).catch(() => []);
    assert.equal(files.length, 0);
  });

  it('a corrupt state file skips nights and filing, is not overwritten, and reports it', async () => {
    await writeFile(join(paHome, 'systemic-findings.json'), '{not json', 'utf8');
    const family = makeFamily();
    const census = makeCensus([family]);
    const cfg = resolveSystemicConfig();
    // prepareSystemicStage would have read corrupt:true — construct that directly.
    const p = makePrepared({ families: [family], stateCorrupt: true });
    const before = await readFile(join(paHome, 'systemic-findings.json'), 'utf8');
    const section = await completeSystemicStage(census, p, [], { paHome, repoRoot, nowMs: Date.parse('2026-09-28T05:00:00.000Z'), config: cfg });
    const after = await readFile(join(paHome, 'systemic-findings.json'), 'utf8');
    assert.equal(before, after);
    assert.equal(section.filed.length, 0);
    assert.ok(section.detectorIssues.some((i) => i === 'systemic-findings.json unreadable — nights and filing skipped this run'));
  });
});

describe('commitSystemicWindow', () => {
  it('advances lastWindowUntil, preserving families/clusters', async () => {
    const seeded: SystemicState = { version: 1, families: { a: { nights: ['2026-09-27'] } }, clusters: {} };
    await writeSystemicState(paHome, seeded);
    await commitSystemicWindow(paHome, '2026-09-28T05:00:00.000Z');
    const { state } = await readSystemicState(paHome);
    assert.equal(state.lastWindowUntil, '2026-09-28T05:00:00.000Z');
    assert.deepEqual(state.families.a.nights, ['2026-09-27']);
  });
});

// ---------------------------------------------------------------------------
// Approval-wave grants (2026-09-28, WP-3 §3.9): a "Fix tonight" grant is
// unioned into the proposal stage + dispositionFor, a "Not now" decline
// renders a decline row, and the first code-fix outcome consumes the grant.
// ---------------------------------------------------------------------------

const GRANT_NOW_MS = Date.parse('2026-09-28T05:00:00.000Z');
const GRANT_TODAY_IST = '2026-09-28';

function makeGrant(overrides: Partial<SubsystemGrant> = {}): SubsystemGrant {
  return {
    family: 'sys-voice-route-unpicked',
    code_target_at_grant: null,
    granted_at: '2026-09-28T04:00:00.000Z',
    granted_date: GRANT_TODAY_IST,
    expires_after_nights: 3,
    decided_via: 'pwa',
    decision_ref: null,
    ...overrides,
  };
}

async function seedGrantsStore(grants: SubsystemGrant[]): Promise<void> {
  await mutateReviewsStore(paHome, (store) => {
    store.grants.push(...grants);
  });
}

/** The default readGrantsFn reads the suite home; these tests seed the
 *  per-test temp home, so the reader is injected explicitly. */
function tempHomeGrantsReader() {
  return async () => readReviewsStore(paHome);
}

describe('prepareSystemicStage — approval-wave grants', () => {
  it('unions an active grant into grantedFamilies and proposalInput.autoApplyFamilies', async () => {
    await seedGrantsStore([makeGrant()]);
    const census = makeCensus([makeFamily()]);
    const cfg = resolveSystemicConfig({ autoApplyFamilies: [] });
    const runner = fakeRunner(JSON.stringify([makeRcaRow()]));
    const result = await prepareSystemicStage(census, { paHome, repoRoot, nowMs: GRANT_NOW_MS, config: cfg, runner: runner as any, readGrantsFn: tempHomeGrantsReader(), fileExists: () => true });
    assert.equal(result.grantedFamilies?.get('sys-voice-route-unpicked'), '2026-09-28T04:00:00.000Z');
    assert.deepEqual(result.proposalInput.autoApplyFamilies, ['sys-voice-route-unpicked']);
  });

  it('ignores an expired grant (granted more than 3 local nights ago)', async () => {
    await seedGrantsStore([makeGrant({ granted_at: '2026-09-20T04:00:00.000Z', granted_date: '2026-09-20' })]);
    const census = makeCensus([makeFamily()]);
    const cfg = resolveSystemicConfig({ autoApplyFamilies: [] });
    const runner = fakeRunner(JSON.stringify([makeRcaRow()]));
    const result = await prepareSystemicStage(census, { paHome, repoRoot, nowMs: GRANT_NOW_MS, config: cfg, runner: runner as any, readGrantsFn: tempHomeGrantsReader(), fileExists: () => true });
    assert.equal(result.grantedFamilies?.has('sys-voice-route-unpicked'), false);
    assert.deepEqual(result.proposalInput.autoApplyFamilies, []);
  });

  it('ignores a grant whose RCA row is not a code fix on the granted target', async () => {
    // The grant names a target; the RCA row diagnoses a different one.
    await seedGrantsStore([makeGrant({ code_target_at_grant: 'pa/src/lib/other.ts' })]);
    const census = makeCensus([makeFamily()]);
    const cfg = resolveSystemicConfig({ autoApplyFamilies: [] });
    const runner = fakeRunner(JSON.stringify([makeRcaRow()]));
    const result = await prepareSystemicStage(census, { paHome, repoRoot, nowMs: GRANT_NOW_MS, config: cfg, runner: runner as any, readGrantsFn: tempHomeGrantsReader(), fileExists: () => true });
    assert.equal(result.grantedFamilies?.has('sys-voice-route-unpicked'), false);
  });

  it('matches a grant carrying a specific code_target_at_grant', async () => {
    await seedGrantsStore([makeGrant({ code_target_at_grant: 'pa/src/lib/maintenance/jobs/voice-inbox-fallback.ts' })]);
    const census = makeCensus([makeFamily()]);
    const cfg = resolveSystemicConfig({ autoApplyFamilies: [] });
    const runner = fakeRunner(JSON.stringify([makeRcaRow()]));
    const result = await prepareSystemicStage(census, { paHome, repoRoot, nowMs: GRANT_NOW_MS, config: cfg, runner: runner as any, readGrantsFn: tempHomeGrantsReader(), fileExists: () => true });
    assert.equal(result.grantedFamilies?.has('sys-voice-route-unpicked'), true);
  });

  it('collects a "Not now" decline within 14 days into declinedFamilies', async () => {
    const records: AuditRecord[] = [
      { ts: '2026-09-27T04:00:00.000Z', draft: 'd1', source_type: 'failure', action: 'operator-declined-subsystem', risk_flags: [], reason: 'x', item_kind: 'subsystem', item_key: 'sys-voice-route-unpicked', decided_via: 'pwa' },
    ];
    const census = makeCensus([makeFamily()]);
    const cfg = resolveSystemicConfig({ autoApplyFamilies: [] });
    const runner = fakeRunner(JSON.stringify([makeRcaRow()]));
    const result = await prepareSystemicStage(census, {
      paHome, repoRoot, nowMs: GRANT_NOW_MS, config: cfg, runner: runner as any,
      readAuditRecordsFn: async () => records,
    });
    assert.equal(result.declinedFamilies?.get('sys-voice-route-unpicked'), '2026-09-27T04:00:00.000Z');
  });

  it('ignores a decline older than 14 days', async () => {
    const records: AuditRecord[] = [
      { ts: '2026-09-10T04:00:00.000Z', draft: 'd1', source_type: 'failure', action: 'operator-declined-subsystem', risk_flags: [], reason: 'x', item_kind: 'subsystem', item_key: 'sys-voice-route-unpicked', decided_via: 'pwa' },
    ];
    const census = makeCensus([makeFamily()]);
    const cfg = resolveSystemicConfig({ autoApplyFamilies: [] });
    const runner = fakeRunner(JSON.stringify([makeRcaRow()]));
    const result = await prepareSystemicStage(census, {
      paHome, repoRoot, nowMs: GRANT_NOW_MS, config: cfg, runner: runner as any,
      readAuditRecordsFn: async () => records,
    });
    assert.equal(result.declinedFamilies?.has('sys-voice-route-unpicked'), false);
  });

  it('no grants or declines ⇒ empty maps and autoApplyFamilies unchanged (byte-identical)', async () => {
    const census = makeCensus([makeFamily()]);
    const cfg = resolveSystemicConfig({ autoApplyFamilies: ['sys-voice-route-unpicked'] });
    const runner = fakeRunner(JSON.stringify([makeRcaRow()]));
    const result = await prepareSystemicStage(census, { paHome, repoRoot, nowMs: GRANT_NOW_MS, config: cfg, runner: runner as any });
    assert.equal(result.grantedFamilies?.size, 0);
    assert.equal(result.declinedFamilies?.size, 0);
    assert.deepEqual(result.proposalInput.autoApplyFamilies, ['sys-voice-route-unpicked']);
  });
});

describe('dispositionFor — approval-wave grants', () => {
  const cfgEmpty = resolveSystemicConfig({ autoApplyFamilies: [] });

  it('a granted family renders "approved by you on <date>"', () => {
    const f = makeFamily();
    const row = makeRcaRow();
    const p = makePrepared({
      rca: { status: 'ok', rows: new Map([[f.family, row]]), capped: [] },
      grantedFamilies: new Map([[f.family, '2026-09-28T04:00:00.000Z']]),
    });
    assert.equal(dispositionFor(f, p, [], cfgEmpty), 'approved by you on 28 Sep');
  });

  it('a report-only path class is NEVER lifted by a grant', () => {
    const f = makeFamily();
    const row = makeRcaRow({ code_target: 'pa/src/lib/notify.ts' });
    const p = makePrepared({
      rca: { status: 'ok', rows: new Map([[f.family, row]]), capped: [] },
      grantedFamilies: new Map([[f.family, '2026-09-28T04:00:00.000Z']]),
    });
    assert.equal(dispositionFor(f, p, [], cfgEmpty), 'report-only: bot-core');
  });

  it('a declined family renders "report-only: declined <date>"', () => {
    const f = makeFamily();
    const row = makeRcaRow();
    const p = makePrepared({
      rca: { status: 'ok', rows: new Map([[f.family, row]]), capped: [] },
      declinedFamilies: new Map([[f.family, '2026-09-27T04:00:00.000Z']]),
    });
    assert.equal(dispositionFor(f, p, [], cfgEmpty), 'report-only: declined 27 Sep');
  });

  it('a granted family that is also config-allowlisted renders "proposed"', () => {
    const f = makeFamily();
    const row = makeRcaRow();
    const p = makePrepared({
      rca: { status: 'ok', rows: new Map([[f.family, row]]), capped: [] },
      grantedFamilies: new Map([[f.family, '2026-09-28T04:00:00.000Z']]),
    });
    const cfg = resolveSystemicConfig({ autoApplyFamilies: [f.family] });
    assert.equal(dispositionFor(f, p, [], cfg), 'proposed');
  });

  it('no grants or declines ⇒ byte-identical to the pre-approval rows', () => {
    const f = makeFamily();
    const row = makeRcaRow();
    const p = makePrepared({ rca: { status: 'ok', rows: new Map([[f.family, row]]), capped: [] } });
    assert.equal(dispositionFor(f, p, [], cfgEmpty), 'report-only: not allowlisted');
  });
});

describe('completeSystemicStage — grant consumption', () => {
  const nowMs = GRANT_NOW_MS;

  function grantedPrepared(family: CensusFamily): PreparedSystemic {
    return makePrepared({
      families: [family],
      grantedFamilies: new Map([[family.family, '2026-09-28T04:00:00.000Z']]),
    });
  }

  it('consumes a granted family with an applied-code-fix entry', async () => {
    const family = makeFamily({ family: 'sys-router-fail-open', owner: 'model-router' });
    const census = makeCensus([family]);
    const cfg = resolveSystemicConfig();
    const p = grantedPrepared(family);
    const entries: StageEntry[] = [{ name: 'x', family: family.family, outcome: 'applied-code-fix', detail: 'commit abc1234' }];
    const consumed: Array<{ family: string; by: string; at: string }> = [];
    await completeSystemicStage(census, p, entries, {
      paHome, repoRoot, nowMs, config: cfg,
      consumeGrantsFn: async (_ph, consumptions) => { consumed.push(...consumptions); return consumptions.length; },
    });
    assert.equal(consumed.length, 1);
    assert.equal(consumed[0].family, family.family);
    assert.equal(consumed[0].by, 'self-improver');
  });

  it('consumes a granted family with a code-fix-skipped-* entry (OD-S3: transient skips consume)', async () => {
    const family = makeFamily({ family: 'sys-router-fail-open', owner: 'model-router' });
    const census = makeCensus([family]);
    const cfg = resolveSystemicConfig();
    const p = grantedPrepared(family);
    const entries: StageEntry[] = [{ name: 'x', family: family.family, outcome: 'code-fix-skipped-git-lock-busy' }];
    const consumed: Array<{ family: string; by: string; at: string }> = [];
    await completeSystemicStage(census, p, entries, {
      paHome, repoRoot, nowMs, config: cfg,
      consumeGrantsFn: async (_ph, consumptions) => { consumed.push(...consumptions); return consumptions.length; },
    });
    assert.equal(consumed.length, 1);
  });

  it('consumes a granted family with a code-fix-reverted entry', async () => {
    const family = makeFamily({ family: 'sys-router-fail-open', owner: 'model-router' });
    const census = makeCensus([family]);
    const cfg = resolveSystemicConfig();
    const p = grantedPrepared(family);
    const entries: StageEntry[] = [{ name: 'x', family: family.family, outcome: 'code-fix-reverted' }];
    const consumed: Array<{ family: string; by: string; at: string }> = [];
    await completeSystemicStage(census, p, entries, {
      paHome, repoRoot, nowMs, config: cfg,
      consumeGrantsFn: async (_ph, consumptions) => { consumed.push(...consumptions); return consumptions.length; },
    });
    assert.equal(consumed.length, 1);
  });

  it('does NOT consume a granted family with no code-fix entry', async () => {
    const family = makeFamily({ family: 'sys-router-fail-open', owner: 'model-router' });
    const census = makeCensus([family]);
    const cfg = resolveSystemicConfig();
    const p = grantedPrepared(family);
    const consumed: Array<{ family: string; by: string; at: string }> = [];
    await completeSystemicStage(census, p, [], {
      paHome, repoRoot, nowMs, config: cfg,
      consumeGrantsFn: async (_ph, consumptions) => { consumed.push(...consumptions); return consumptions.length; },
    });
    assert.equal(consumed.length, 0);
  });

  it('consumes BEFORE the stateCorrupt early return (a corrupt state does not block consumption)', async () => {
    const family = makeFamily({ family: 'sys-router-fail-open', owner: 'model-router' });
    const census = makeCensus([family]);
    const cfg = resolveSystemicConfig();
    const p = makePrepared({
      families: [family],
      stateCorrupt: true,
      grantedFamilies: new Map([[family.family, '2026-09-28T04:00:00.000Z']]),
    });
    const entries: StageEntry[] = [{ name: 'x', family: family.family, outcome: 'applied-code-fix', detail: 'commit abc1234' }];
    const consumed: Array<{ family: string; by: string; at: string }> = [];
    const section = await completeSystemicStage(census, p, entries, {
      paHome, repoRoot, nowMs, config: cfg,
      consumeGrantsFn: async (_ph, consumptions) => { consumed.push(...consumptions); return consumptions.length; },
    });
    assert.equal(consumed.length, 1);
    assert.ok(section.detectorIssues.some((i) => i === 'systemic-findings.json unreadable — nights and filing skipped this run'));
  });
});

// ---------------------------------------------------------------------------
// systemicStageFailureSection (coordinator follow-up, 2026-09-28) — when
// prepareSystemicStage/completeSystemicStage itself throws inside main()'s .catch, the
// nightly run must still surface it as a "Detector issues:" report line naming the failed
// stage, not swallow it with only a console.error (the same silent-failure class this wave
// exists to kill).
// ---------------------------------------------------------------------------

describe('systemicStageFailureSection', () => {
  it('names the failed stage and includes the redacted, truncated error message', () => {
    const section = systemicStageFailureSection('prepareSystemicStage', new Error('boom: sk-abcdefghijklmnopqrst'), undefined, Date.parse('2026-09-28T05:00:00.000Z'));
    assert.equal(section.detectorIssues.length, 1);
    assert.match(section.detectorIssues[0], /^prepareSystemicStage failed: boom: <redacted:token>$/);
    assert.equal(section.items.length, 0);
  });

  it('names completeSystemicStage as the failed stage', () => {
    const section = systemicStageFailureSection('completeSystemicStage', new Error('disk full'), undefined, Date.parse('2026-09-28T05:00:00.000Z'));
    assert.match(section.detectorIssues[0], /^completeSystemicStage failed: disk full$/);
  });

  it('truncates a long error message', () => {
    const section = systemicStageFailureSection('prepareSystemicStage', new Error('x'.repeat(500)), undefined, Date.parse('2026-09-28T05:00:00.000Z'));
    assert.ok(section.detectorIssues[0].length < 200, `expected a truncated line, got ${section.detectorIssues[0].length} chars`);
  });

  it('handles a non-Error thrown value', () => {
    const section = systemicStageFailureSection('prepareSystemicStage', 'plain string throw', undefined, Date.parse('2026-09-28T05:00:00.000Z'));
    assert.match(section.detectorIssues[0], /^prepareSystemicStage failed: plain string throw$/);
  });

  it('falls back to census.detectorWindow for windowSince/windowUntil when present', () => {
    const census = makeCensus([], { detectorWindow: { since: '2026-09-27T05:00:00.000Z', until: '2026-09-28T05:00:00.000Z' } });
    const section = systemicStageFailureSection('prepareSystemicStage', new Error('x'), census, Date.parse('2026-09-28T06:00:00.000Z'));
    assert.equal(section.windowSince, '2026-09-27T05:00:00.000Z');
    assert.equal(section.windowUntil, '2026-09-28T05:00:00.000Z');
  });
});

