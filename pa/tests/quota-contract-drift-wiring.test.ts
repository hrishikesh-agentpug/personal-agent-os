import './test-env-guard.js';

import { describe, it, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync } from 'node:fs';
import { rm, writeFile, readdir } from 'fs/promises';
import { join } from 'path';
import { tmpdir } from 'os';

// Temp PA_HOME BEFORE any pa-module CALL (drafts/draftsDir resolve it at call
// time). mkdtemp, never a pid-derived name: a killed run (session restart)
// leaves its temp home uncleaned, and pid reuse then seeds stale drafts into a
// later run (observed 2026-10-11: a pre-restart test iteration's PENDING
// quota-contract draft resurfaced as a false skipped-pending-exists).
const PA_HOME = mkdtempSync(join(tmpdir(), 'quota-drift-wiring-test-'));
process.env.PA_HOME = PA_HOME;
process.env.PA_NOTIFY_DISABLED = '1';

import {
  RATE_LIMIT_UNPARSEABLE_FILENAME,
  classificationCatalogPath,
  draftQuotaContractPatch,
} from '../src/lib/quota-contract-drift.js';
import { writeJsonAtomic } from '../src/lib/atomic-write.js';
import { detectD11 } from '../src/lib/systemic-log-detectors.js';
import { detectorCtx } from './systemic-fixture.js';
import { classifyFamily } from '../src/lib/alert-census.js';
import type { AlertCensus, CensusFamily } from '../src/lib/alert-census.js';
import type { Finding } from '../src/lib/systemic-types.js';
import { SYSTEMIC_FAMILY } from '../src/lib/systemic-types.js';
import { prepareSystemicStage } from '../src/lib/systemic-findings.js';
import type { PreparedSystemic } from '../src/lib/systemic-findings.js';
import { resolveSystemicConfig } from '../src/lib/systemic-types.js';
import {
  buildQuotaContractDriftPrompt,
  draftQuotaContractDriftPatches,
} from '../src/failure-analyzer.js';
import { loadDraft, listDrafts } from '../src/drafts.js';
import { gateAndApprove } from '../src/self-improver.js';

const NOW = Date.parse('2026-10-11T12:00:00.000Z');
const H = 3_600_000;
// The real checkout root (compiled to dist/tests → three up = repo root).
// Never a hardcoded machine path: prepareSystemicStage's fileExists seam
// checks code_target against this root, and CI runners have no
// C:/example repo (2026-11-01 CI red, run 41283135188 — the check
// nulled every code_target, so the fix-disposition arms drafted nothing).
const REPO_ROOT = join(__dirname, '..', '..', '..');

function catalogEntry(lastMs: number, classification = 'quota-per-minute') {
  return {
    last_classified_at: new Date(lastMs).toISOString(),
    last_classification: classification,
    classified_total: 1,
  };
}

function ledgerRow(worker: string, atMs: number, raw = 'upstream quota policy v2 rejected'): Record<string, unknown> {
  return { timestamp: new Date(atMs).toISOString(), worker, raw, reason: 'no-session-evidence' };
}

async function writeLedger(ph: string, rows: Array<Record<string, unknown>>): Promise<void> {
  const text = rows.map((r) => JSON.stringify(r)).join('\n') + (rows.length > 0 ? '\n' : '');
  await writeFile(join(ph, RATE_LIMIT_UNPARSEABLE_FILENAME), text, 'utf8');
}

/** Seeds a drifted-then-filed D11 family through the REAL detector: catalog says
 *  the worker classified before the window, the ledger holds 3 in-window misses,
 *  detectD11 runs for real, and the finding is mapped to a census family the same
 *  way alert-census's §3.2 detector mapping does (real classifyFamily, real owner). */
async function driftedFamily(ph: string, worker: string, lastClassifiedMs: number): Promise<CensusFamily> {
  await writeJsonAtomic(classificationCatalogPath(ph), { [worker]: catalogEntry(lastClassifiedMs) });
  await writeLedger(ph, [
    ledgerRow(worker, NOW - 3 * H), ledgerRow(worker, NOW - 2 * H), ledgerRow(worker, NOW - H),
  ]);
  const out = await detectD11(detectorCtx(ph, NOW)).finish();
  assert.equal(out.findings.length, 1, 'fixture must produce exactly one D11 finding');
  const f: Finding = out.findings[0];
  const partial: Omit<CensusFamily, 'classification'> = {
    family: f.family,
    subjectSample: f.family,
    sent: 0, suppressed: 0, other: 0,
    firstSeen: f.firstSeen, lastSeen: f.lastSeen,
    ownerKind: 'subsystem',
    owner: f.owner,
    distinctBodies: 0,
    source: 'detector',
    count: f.count,
    evidence: f.evidence,
    detectorId: f.detector,
    majorRule: f.majorRule,
    stats: f.stats,
  };
  return { ...partial, classification: classifyFamily(partial) };
}

function makeCensus(families: CensusFamily[]): AlertCensus {
  return {
    generatedAt: new Date(NOW).toISOString(),
    windowDays: 7,
    since: new Date(NOW - 7 * 24 * H).toISOString(),
    until: new Date(NOW).toISOString(),
    totalSent: 0, totalSuppressed: 0, sentPerDay: {},
    families,
    maskedFailures: [],
    topLine: 'test top line',
    detectorWindow: { since: new Date(NOW - 24 * H).toISOString(), until: new Date(NOW).toISOString() },
    minorSignals: [],
    detectorErrors: [],
    detectorPartial: [],
  };
}

const RCA_CODE_ROW = JSON.stringify([{
  family: SYSTEMIC_FAMILY.quotaContractDrift,
  diagnosis: 'provider changed its 429 error body shape',
  confidence: 0.9,
  fix_class: 'code',
  code_target: 'pa/src/rate-limits.ts',
}]);

interface ScriptedOut { success: boolean; output: string }

/** Runner scripted per call: call 0 = the batched RCA, call 1+ = draft steps. */
function scriptedRunner(outputs: ScriptedOut[], calls: { prompts: string[] }) {
  let i = 0;
  return async (prompt: string) => {
    calls.prompts.push(prompt);
    const o = outputs[Math.min(i, outputs.length - 1)];
    i++;
    return {
      result: { success: o.success, output: o.output, error: o.success ? undefined : 'worker failed', exitCode: o.success ? 0 : 1 },
      worker: 'fake',
    };
  };
}

const PATCH_A = 'PATCH-A: rate-limits gemini parser — recognize `policy=drifted` bodies (code Q-99) as quota-per-minute.\nTEST: can-fail fixture in tests/rate-limits-gemini-agy-auth.test.ts.';

function stageDeps(over: Partial<Parameters<typeof prepareSystemicStage>[1]> = {}) {
  return {
    paHome: PA_HOME,
    repoRoot: REPO_ROOT,
    nowMs: NOW,
    config: resolveSystemicConfig(),
    readAuditRecordsFn: async () => [],
    ...over,
  } as Parameters<typeof prepareSystemicStage>[1];
}

before(async () => {
  // PA_HOME already exists (mkdtempSync created it).
});

after(async () => {
  try { await rm(PA_HOME, { recursive: true, force: true }); } catch {}
});

describe('quota-contract-drift wiring — prompt builder', () => {
  it('carries worker, misses, baseline and evidence into the diagnostician prompt', () => {
    const prompt = buildQuotaContractDriftPrompt({
      worker: 'agy',
      misses: 4,
      firstMiss: new Date(NOW - 3 * H).toISOString(),
      lastMiss: new Date(NOW - H).toISOString(),
      lastClassifiedAt: new Date(NOW - 30 * H).toISOString(),
      samples: ['upstream quota policy v2 rejected the request (code Q-99, policy=drifted)'],
    });
    assert.ok(prompt.includes("'agy'"), 'prompt names the drifted worker');
    assert.ok(prompt.includes('4'), 'prompt carries the miss count');
    assert.ok(prompt.includes('pa/src/rate-limits.ts'), 'prompt names the code target');
    assert.ok(prompt.includes('policy=drifted'), 'prompt carries the raw miss evidence');
  });
});

describe('quota-contract-drift wiring — prepareSystemicStage fires the draft on fix disposition', () => {
  it('REAL CHAIN: D11 finding -> census family -> RCA code row -> PENDING DraftProposal lands', async () => {
    const family = await driftedFamily(PA_HOME, 'agy', NOW - 30 * H);
    assert.equal(family.classification, 'systemic', 'fixture family must classify systemic');
    const calls = { prompts: [] as string[] };
    const runner = scriptedRunner([
      { success: true, output: RCA_CODE_ROW },           // call 0: batched RCA
      { success: true, output: PATCH_A },                // call 1: draft step
    ], calls);

    const prepared: PreparedSystemic = await prepareSystemicStage(makeCensus([family]), stageDeps({ runner: runner as never }));

    // The draft step ran through the REAL draftQuotaContractDriftPatches.
    assert.ok(prepared.quotaDriftDrafts, 'wiring must record quotaDriftDrafts on PreparedSystemic');
    assert.equal(prepared.quotaDriftDrafts!.length, 1);
    const outcome = prepared.quotaDriftDrafts![0];
    assert.equal(outcome.worker, 'agy');
    assert.equal(outcome.status, 'saved', `expected a saved draft, got ${outcome.status} ${outcome.error ?? ''}`);
    assert.equal(calls.prompts.length, 2, 'exactly the RCA call + one draft call');

    // The draft on disk: PENDING, carries the patch + evidence — the review flow decides.
    const draft = await loadDraft(outcome.name!);
    assert.equal(draft.meta.status, 'pending', 'draft must land PENDING — never auto-applied');
    assert.ok(draft.skill.prompt.includes('PATCH-A'), 'draft prompt carries the drafted patch');
    assert.ok(draft.skill.prompt.includes('policy=drifted'), 'draft prompt carries the miss evidence');

    // The in-memory proposal carries the pinned target metadata.
    const proposal = outcome.proposal!;
    assert.equal(proposal.target_kind, 'subsystem');
    assert.equal(proposal.target_skill, 'rate-limits');
    assert.equal(proposal.family, 'quota-contract-drift');
    assert.equal(proposal.code_target, 'pa/src/rate-limits.ts');

    // Validation floor: the REAL produced proposal is acceptable input to gateAndApprove,
    // and a failing code-fix outcome deploys nothing (no auto-apply from the wiring).
    const entries = await gateAndApprove(
      [{ proposal, sourceType: 'failure' as const }],
      {
        attemptCodeFixFn: async () => ({ outcome: 'code-fix-skipped-worker-failed' as const, reason: 'patch failed build+tests (wiring floor test)' }),
        readRecentFailuresFn: async () => [],
        appendFixRecordFn: async () => {},
      },
    );
    assert.equal(entries.length, 1);
    assert.equal(entries[0].outcome, 'code-fix-skipped-worker-failed');
    const skills = await readdir(join(PA_HOME, 'skills')).catch(() => [] as string[]);
    assert.ok(!skills.some((s) => s.startsWith('quota-contract-')), 'no quota-contract skill may be deployed');
  });

  it('no draft when RCA says the fix is operator-class (discrimination arm)', async () => {
    const family = await driftedFamily(PA_HOME, 'codex-operator', NOW - 30 * H);
    const calls = { prompts: [] as string[] };
    const runner = scriptedRunner([
      { success: true, output: JSON.stringify([{
        family: SYSTEMIC_FAMILY.quotaContractDrift, diagnosis: 'worker needs re-auth',
        confidence: 0.8, fix_class: 'operator', code_target: null,
      }]) },
    ], calls);

    const prepared = await prepareSystemicStage(makeCensus([family]), stageDeps({ runner: runner as never }));
    assert.equal(prepared.quotaDriftDrafts, undefined, 'operator-class disposition must not draft');
    assert.equal(calls.prompts.length, 1, 'only the RCA call ran');
    const drafts = await listDrafts('pending');
    assert.ok(!drafts.some((d) => d.skill.name.startsWith('quota-contract-')));
  });

  it('no draft when the RCA code row carries no surviving code_target (discrimination arm)', async () => {
    const family = await driftedFamily(PA_HOME, 'codex-notarget', NOW - 30 * H);
    const calls = { prompts: [] as string[] };
    const runner = scriptedRunner([
      { success: true, output: JSON.stringify([{
        family: SYSTEMIC_FAMILY.quotaContractDrift, diagnosis: 'parser shape changed',
        confidence: 0.7, fix_class: 'code', code_target: 'pa/src/does-not-exist.ts',
      }]) },
    ], calls);

    const prepared = await prepareSystemicStage(makeCensus([family]), stageDeps({ runner: runner as never }));
    assert.equal(prepared.quotaDriftDrafts, undefined, 'a nulled code_target is not a fix disposition');
    assert.equal(calls.prompts.length, 1);
  });

  it('skips drafting while a PENDING quota-contract draft for the worker already awaits review', async () => {
    // Seed an existing PENDING draft through the REAL seam for worker 'ctrl-pending'.
    const existing = await draftQuotaContractPatch({
      worker: 'ctrl-pending', misses: 3,
      lastClassifiedAt: new Date(NOW - 30 * H).toISOString(),
      evidence: [], draftedPatch: 'PATCH-EXISTING: earlier draft awaiting review.',
    });
    assert.equal(existing.status, 'saved');

    const family = await driftedFamily(PA_HOME, 'ctrl-pending', NOW - 30 * H);
    const calls = { prompts: [] as string[] };
    const runner = scriptedRunner([
      { success: true, output: RCA_CODE_ROW },
      { success: true, output: 'PATCH-NEW: a different patch text this night.' },
    ], calls);

    const prepared = await prepareSystemicStage(makeCensus([family]), stageDeps({ runner: runner as never }));
    assert.ok(prepared.quotaDriftDrafts && prepared.quotaDriftDrafts.length === 1);
    assert.equal(prepared.quotaDriftDrafts![0].status, 'skipped-pending-exists');
    assert.equal(calls.prompts.length, 1, 'the LLM draft call must not run while a proposal is pending');
    const pend = await listDrafts('pending');
    assert.equal(pend.filter((d) => d.skill.name.startsWith('quota-contract-ctrl-pending')).length, 1,
      'no second draft minted for the same worker');
  });

  it('no draft when drift has recovered (catalog classified inside the window — D11 silent)', async () => {
    // No census family at all: the detector window holds a fresh classification.
    const family = await driftedFamily(PA_HOME, 'devin-recovered', NOW - 30 * H);
    // Overwrite the catalog so the worker classified INSIDE the window, and rewrite
    // the ledger so misses exist; D11 must then stay silent.
    await writeJsonAtomic(classificationCatalogPath(PA_HOME), { 'devin-recovered': catalogEntry(NOW - H) });
    await writeLedger(PA_HOME, [
      ledgerRow('devin-recovered', NOW - 3 * H), ledgerRow('devin-recovered', NOW - 2 * H), ledgerRow('devin-recovered', NOW - H / 2),
    ]);
    const out = await detectD11(detectorCtx(PA_HOME, NOW)).finish();
    assert.equal(out.findings.length, 0, 'recovered catalog must not drift');
    void family;

    const calls = { prompts: [] as string[] };
    const runner = scriptedRunner([{ success: true, output: '[]' }], calls);
    const prepared = await prepareSystemicStage(makeCensus([]), stageDeps({ runner: runner as never }));
    assert.equal(prepared.rca.status, 'skipped-nothing-systemic');
    assert.equal(prepared.quotaDriftDrafts, undefined);
    assert.equal(calls.prompts.length, 0, 'no LLM call at all on a quiet night');
  });

  it('a failed draft LLM run records a failed outcome and never aborts prepare (C-16)', async () => {
    const family = await driftedFamily(PA_HOME, 'agy-failrun', NOW - 30 * H);
    const calls = { prompts: [] as string[] };
    const runner = scriptedRunner([
      { success: true, output: RCA_CODE_ROW },
      { success: false, output: '' },
    ], calls);

    const prepared = await prepareSystemicStage(makeCensus([family]), stageDeps({ runner: runner as never }));
    assert.ok(prepared.families.length === 1, 'prepare must still return its families');
    assert.ok(prepared.quotaDriftDrafts && prepared.quotaDriftDrafts.length === 1);
    assert.equal(prepared.quotaDriftDrafts![0].status, 'failed');
    assert.ok(prepared.quotaDriftDrafts![0].error, 'failure carries a redacted error');
    const drafts = await listDrafts('pending');
    assert.ok(!drafts.some((d) => d.skill.name.startsWith('quota-contract-agy-failrun')),
      'no draft lands from a failed draft run');
  });

  it('a THROWN draft function never aborts prepareSystemicStage', async () => {
    const family = await driftedFamily(PA_HOME, 'zclaude-throw', NOW - 30 * H);
    const runner = scriptedRunner([{ success: true, output: RCA_CODE_ROW }], { prompts: [] });
    const prepared = await prepareSystemicStage(makeCensus([family]), stageDeps({
      runner: runner as never,
      draftQuotaContractDriftFn: async () => { throw new Error('injected draft explosion'); },
    }));
    assert.ok(prepared.families.length === 1);
    assert.ok(prepared.quotaDriftDrafts && prepared.quotaDriftDrafts[0].status === 'failed');
    assert.ok((prepared.quotaDriftDrafts![0].error ?? '').includes('injected draft explosion'));
  });
});

describe('quota-contract-drift wiring — draftQuotaContractDriftPatches (unit, real seam)', () => {
  it('direct call: drifted worker + stubbed runner lands the PENDING draft via the real seam', async () => {
    await writeJsonAtomic(classificationCatalogPath(PA_HOME), { 'agy-direct': catalogEntry(NOW - 30 * H) });
    await writeLedger(PA_HOME, [
      ledgerRow('agy-direct', NOW - 3 * H), ledgerRow('agy-direct', NOW - 2 * H), ledgerRow('agy-direct', NOW - H),
    ]);
    const outcomes = await draftQuotaContractDriftPatches({
      paHome: PA_HOME,
      sinceMs: NOW - 24 * H,
      untilMs: NOW,
      runner: (async () => ({ result: { success: true, output: 'PATCH-DIRECT: direct-call patch.', exitCode: 0 }, worker: 'fake' })) as never,
    });
    assert.equal(outcomes.length, 1);
    assert.equal(outcomes[0].worker, 'agy-direct');
    assert.equal(outcomes[0].status, 'saved');
    const draft = await loadDraft(outcomes[0].name!);
    assert.equal(draft.meta.status, 'pending');
    assert.ok(draft.skill.prompt.includes('PATCH-DIRECT'));
    assert.equal(outcomes[0].proposal!.family, 'quota-contract-drift');
  });

  it('redacts secret-shaped strings in the LLM-drafted patch before it reaches the proposal', async () => {
    await writeJsonAtomic(classificationCatalogPath(PA_HOME), { 'claude-secret': catalogEntry(NOW - 30 * H) });
    await writeLedger(PA_HOME, [
      ledgerRow('claude-secret', NOW - 3 * H), ledgerRow('claude-secret', NOW - 2 * H), ledgerRow('claude-secret', NOW - H),
    ]);
    const secret = 'ghp_' + '0'.repeat(24); // built at run time; long enough for the redactor's ghp_ shape (20+ chars)
    const outcomes = await draftQuotaContractDriftPatches({
      paHome: PA_HOME,
      sinceMs: NOW - 24 * H,
      untilMs: NOW,
      runner: (async () => ({ result: { success: true, output: `PATCH-SECRET: use ${secret} in the fixtures.`, exitCode: 0 }, worker: 'fake' })) as never,
    });
    assert.equal(outcomes.length, 1);
    assert.equal(outcomes[0].status, 'saved');
    const draft = await loadDraft(outcomes[0].name!);
    assert.ok(!draft.skill.prompt.includes(secret), 'the persisted draft must not carry the raw secret-shaped string');
    assert.ok(draft.skill.prompt.includes('<redacted:'), 'the patch is scrubbed via the log scrub (redactSecrets)');
  });

  it('direct call with no drifted worker returns [] and never calls the runner', async () => {
    // Genuinely drift-free state: a worker WITH ledger misses but NO catalog
    // baseline cannot drift (and must not reuse the previous arm's drifted
    // fixture — its pending draft would trip the pending-exists guard).
    await writeJsonAtomic(classificationCatalogPath(PA_HOME), {});
    await writeLedger(PA_HOME, [
      ledgerRow('no-baseline', NOW - 3 * H), ledgerRow('no-baseline', NOW - 2 * H), ledgerRow('no-baseline', NOW - H),
    ]);
    let called = 0;
    const outcomes = await draftQuotaContractDriftPatches({
      paHome: PA_HOME,
      sinceMs: NOW - 24 * H,
      untilMs: NOW,
      runner: (async () => { called++; return { result: { success: true, output: 'x', exitCode: 0 }, worker: 'fake' }; }) as never,
    });
    assert.deepEqual(outcomes, []);
    assert.equal(called, 0);
  });
});
