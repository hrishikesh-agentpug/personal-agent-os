import './test-env-guard.js';

import { describe, it, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { mkdir, rm, readFile, writeFile, readdir } from 'fs/promises';
import { join } from 'path';
import { tmpdir } from 'os';

// Temp PA_HOME BEFORE importing pa modules (rate-limits/drafts read it at call
// time, but set it first anyway so nothing can resolve to the real ~/.pa).
const PA_HOME = join(tmpdir(), `quota-drift-test-${process.pid}`);
process.env.PA_HOME = PA_HOME;
process.env.PA_NOTIFY_DISABLED = '1';

import {
  RATE_LIMIT_CLASSIFICATION_CATALOG_FILENAME,
  RATE_LIMIT_UNPARSEABLE_FILENAME,
  QUOTA_CONTRACT_DRIFT_MIN_MISSES,
  recordRateLimitClassification,
  readClassificationCatalog,
  evaluateQuotaContractDrift,
  draftQuotaContractPatch,
  classificationCatalogPath,
} from '../src/lib/quota-contract-drift.js';
import { detectD11, LOG_DETECTORS } from '../src/lib/systemic-log-detectors.js';
import { writeJsonAtomic } from '../src/lib/atomic-write.js';
import { detectorCtx, isoAgo } from './systemic-fixture.js';
import { classifyRateLimit, clearRateLimitCache } from '../src/rate-limits.js';
import { gateAndApprove } from '../src/self-improver.js';
import { loadDraft, listDrafts } from '../src/drafts.js';

const NOW = Date.parse('2026-10-11T12:00:00.000Z');
const H = 3_600_000;

const STDERR_429_RETRYDELAY = JSON.stringify({
  error: {
    code: 429,
    message: 'Resource has been exhausted',
    status: 'RESOURCE_EXHAUSTED',
    details: [
      { reason: 'QUOTA_EXHAUSTED', quotaMetric: 'GenerateRequestsPerMinute', retryDelay: '45s' },
    ],
  },
});

// Provider contract-drift shape: the body clearly IS a rate limit (matches the
// /rate limit|quota/i evidence gate) but none of the pinned parser shapes
// recognize it — exactly the drift the D11 family exists to catch.
const STDERR_DRIFTED_429 = 'Error: upstream quota policy v2 rejected the request (code Q-99, policy=drifted)';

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

before(async () => {
  await mkdir(PA_HOME, { recursive: true });
  clearRateLimitCache();
});

after(async () => {
  try { await rm(PA_HOME, { recursive: true, force: true }); } catch {}
});

describe('quota-contract-drift — classification catalog', () => {
  it('recordRateLimitClassification writes/updates the per-worker catalog entry', async () => {
    const ph = await mkdirTemp();
    await recordRateLimitClassification(ph, 'agy', 'quota-per-minute', NOW - H);
    await recordRateLimitClassification(ph, 'agy', 'quota-daily', NOW);
    const cat = await readClassificationCatalog(ph);
    assert.equal(cat.agy.last_classification, 'quota-daily');
    assert.equal(cat.agy.classified_total, 2);
    assert.equal(Date.parse(cat.agy.last_classified_at), NOW);
  });

  it('corrupt catalog file reads as empty (detector must never crash on it)', async () => {
    const ph = await mkdirTemp();
    await writeFile(classificationCatalogPath(ph), '{not json', 'utf8');
    const cat = await readClassificationCatalog(ph);
    assert.deepStrictEqual(cat, {});
  });
});

describe('quota-contract-drift — evaluateQuotaContractDrift (pure)', () => {
  const window = { sinceMs: NOW - 24 * H, untilMs: NOW };

  it('fires for a previously-classified worker with >= 3 in-window misses and 0 in-window classifications', () => {
    const drifted = evaluateQuotaContractDrift({
      catalog: { agy: catalogEntry(NOW - 30 * H) },
      ledgerRows: [
        ledgerRow('agy', NOW - 3 * H), ledgerRow('agy', NOW - 2 * H), ledgerRow('agy', NOW - H),
      ],
      ...window,
    });
    assert.equal(drifted.length, 1);
    assert.equal(drifted[0].worker, 'agy');
    assert.equal(drifted[0].misses, 3);
  });

  it(`is silent at ${QUOTA_CONTRACT_DRIFT_MIN_MISSES - 1} misses (discrimination pair for the >= ${QUOTA_CONTRACT_DRIFT_MIN_MISSES} gate)`, () => {
    const drifted = evaluateQuotaContractDrift({
      catalog: { agy: catalogEntry(NOW - 30 * H) },
      ledgerRows: [ledgerRow('agy', NOW - 3 * H), ledgerRow('agy', NOW - 2 * H)],
      ...window,
    });
    assert.equal(drifted.length, 0);
  });

  it('is silent when the worker classified inside the window (drift recovered)', () => {
    const drifted = evaluateQuotaContractDrift({
      catalog: { agy: catalogEntry(NOW - H) },
      ledgerRows: [ledgerRow('agy', NOW - 3 * H), ledgerRow('agy', NOW - 2 * H), ledgerRow('agy', NOW - H / 2)],
      ...window,
    });
    assert.equal(drifted.length, 0);
  });

  it('is silent for a worker with misses but no catalog baseline (never classified — no drift to detect)', () => {
    const drifted = evaluateQuotaContractDrift({
      catalog: {},
      ledgerRows: [ledgerRow('agy', NOW - 3 * H), ledgerRow('agy', NOW - 2 * H), ledgerRow('agy', NOW - H)],
      ...window,
    });
    assert.equal(drifted.length, 0);
  });

  it('ignores misses outside the window', () => {
    const drifted = evaluateQuotaContractDrift({
      catalog: { agy: catalogEntry(NOW - 100 * H) },
      ledgerRows: [ledgerRow('agy', NOW - 90 * H), ledgerRow('agy', NOW - 80 * H), ledgerRow('agy', NOW - 70 * H)],
      ...window,
    });
    assert.equal(drifted.length, 0);
  });
});

describe('quota-contract-drift — D11 detector', () => {
  it('is registered in LOG_DETECTORS', () => {
    assert.ok(LOG_DETECTORS.includes(detectD11), 'detectD11 must be wired into LOG_DETECTORS');
  });

  it('files one quota-contract-drift finding for a drifted catalog', async () => {
    const ph = await mkdirTemp();
    await writeJsonAtomic(classificationCatalogPath(ph), { agy: catalogEntry(NOW - 30 * H) });
    await writeLedger(ph, [
      ledgerRow('agy', NOW - 3 * H), ledgerRow('agy', NOW - 2 * H), ledgerRow('agy', NOW - H),
      ledgerRow('other', NOW - H), // different worker, no baseline — must not drift
    ]);
    const out = await detectD11(detectorCtx(ph, NOW)).finish();
    assert.equal(out.findings.length, 1);
    const f = out.findings[0];
    assert.equal(f.family, 'quota-contract-drift');
    assert.equal(f.detector, 'D11');
    assert.equal(f.owner, 'rate-limits');
    assert.equal(f.majorRule, 'quota-contract-drift');
    assert.equal(f.count, 3);
    assert.equal(f.stats?.['misses:agy'], 3);
    assert.ok(f.firstSeen && f.lastSeen);
    assert.ok(f.evidence.length >= 1 && f.evidence.length <= 10);
  });

  it('is silent on a healthy (in-window classified) catalog and on a missing ledger', async () => {
    const ph = await mkdirTemp();
    await writeJsonAtomic(classificationCatalogPath(ph), { agy: catalogEntry(NOW - H) });
    await writeLedger(ph, [
      ledgerRow('agy', NOW - 3 * H), ledgerRow('agy', NOW - 2 * H), ledgerRow('agy', NOW - H / 2),
    ]);
    const out = await detectD11(detectorCtx(ph, NOW)).finish();
    assert.equal(out.findings.length, 0);

    const empty = await detectD11(detectorCtx(await mkdirTemp(), NOW)).finish();
    assert.equal(empty.findings.length, 0);
  });
});

describe('quota-contract-drift — classifyRateLimit catalog hook (real consumer)', () => {
  it('a classifying 429 records a catalog entry for the worker', async () => {
    clearRateLimitCache();
    const result = await classifyRateLimit('agy', '', STDERR_429_RETRYDELAY);
    assert.ok(result, '429 stderr must classify');
    const cat = await readClassificationCatalog(PA_HOME);
    assert.equal(cat.agy.last_classification, 'quota-per-minute');
  });

  it('CAN-FAIL drift arm: an unrecognizable rate-limit body records a ledger miss and NO catalog entry', async () => {
    clearRateLimitCache();
    // Fresh baseline: the classifying test above seeded agy — this test proves
    // a MISS alone never creates/updates a catalog entry.
    await rm(classificationCatalogPath(PA_HOME), { force: true });
    const result = await classifyRateLimit('agy', '', STDERR_DRIFTED_429);
    assert.equal(result, null, 'drifted body must not classify');
    const ledger = await readFile(join(PA_HOME, RATE_LIMIT_UNPARSEABLE_FILENAME), 'utf8');
    const rows = ledger.trim().split('\n').filter(Boolean).map((l) => JSON.parse(l) as Record<string, unknown>);
    const miss = rows.find((r) => r.worker === 'agy');
    assert.ok(miss, 'the miss must be ledgered (drift evidence)');
    const after = await readClassificationCatalog(PA_HOME);
    assert.equal(after.agy, undefined, 'a miss must never update the classification catalog');
  });
});

describe('quota-contract-drift — draftQuotaContractPatch lands a DraftProposal, never an apply', () => {
  it('saves a pending draft proposal with subsystem target metadata', async () => {
    const { name, status, proposal } = await draftQuotaContractPatch({
      worker: 'agy',
      misses: 3,
      lastClassifiedAt: new Date(NOW - 30 * H).toISOString(),
      evidence: ['upstream quota policy v2 rejected the request (code Q-99)'],
      draftedPatch: 'PATCH: rate-limits-gemini.ts Rule 5 — recognize policy=drifted bodies as quota-per-minute.\nTEST: can-fail fixture in tests/rate-limits-gemini-agy-auth.test.ts.',
    });
    assert.equal(status, 'saved');
    assert.equal(proposal.target_kind, 'subsystem');
    assert.equal(proposal.target_skill, 'rate-limits');
    assert.equal(proposal.family, 'quota-contract-drift');
    assert.equal(proposal.code_target, 'pa/src/rate-limits.ts');

    const loaded = await loadDraft(name);
    assert.equal(loaded.meta.status, 'pending', 'draft must land PENDING — the floor + review decide, never the drafter');
    assert.ok(loaded.skill.prompt.includes('policy=drifted'), 'draft prompt carries the drafted patch text');
  });

  it('skips a duplicate draft (same patch text)', async () => {
    const patch = 'PATCH dup-check: recognize policy=drifted-dup bodies.';
    const first = await draftQuotaContractPatch({
      worker: 'ctrl-dup', misses: 3, lastClassifiedAt: new Date(NOW - 30 * H).toISOString(),
      evidence: [], draftedPatch: patch,
    });
    assert.equal(first.status, 'saved');
    const second = await draftQuotaContractPatch({
      worker: 'ctrl-dup', misses: 3, lastClassifiedAt: new Date(NOW - 30 * H).toISOString(),
      evidence: [], draftedPatch: patch,
    });
    assert.equal(second.status, 'duplicate-skipped');
  });
});

describe('quota-contract-drift — validation floor: a failing patch never deploys', () => {
  it('CAN-FAIL: gateAndApprove over the real saved proposal with a failing code-fix leaves NO deployed change', async () => {
    const { proposal } = await draftQuotaContractPatch({
      worker: 'codex-floor',
      misses: 3,
      lastClassifiedAt: new Date(NOW - 30 * H).toISOString(),
      evidence: ['codex usage-limit shape unrecognized (floor test)'],
      draftedPatch: 'PATCH floor-test: intentionally failing parser patch.',
    });

    const entries = await gateAndApprove(
      [{ proposal, sourceType: 'failure' as const }],
      {
        attemptCodeFixFn: async () => ({ outcome: 'code-fix-skipped-worker-failed' as const, reason: 'patch failed build+tests (floor test)' }),
        readRecentFailuresFn: async () => [],
        appendFixRecordFn: async () => {},
      },
    );
    assert.equal(entries.length, 1);
    assert.equal(entries[0].outcome, 'code-fix-skipped-worker-failed');

    // The proposal layer decided — no live skill was deployed or approved.
    const skills = await readdir(join(PA_HOME, 'skills')).catch(() => [] as string[]);
    assert.ok(!skills.some((s) => s.startsWith('quota-contract-')), 'no quota-contract skill may be deployed');
    const all = await listDrafts();
    const floorDraft = all.find((d) => d.skill.name === proposal.name);
    if (floorDraft) {
      assert.equal(floorDraft.meta.status, 'rejected_auto', 'a failed code-fix marks the trigger draft rejected_auto, never approved');
    }
    // Either way the invariant holds: the patch content never became a live skill.
  });
});

async function mkdirTemp(): Promise<string> {
  const dir = join(PA_HOME, `case-${Math.random().toString(36).slice(2, 10)}`);
  await mkdir(dir, { recursive: true });
  return dir;
}
