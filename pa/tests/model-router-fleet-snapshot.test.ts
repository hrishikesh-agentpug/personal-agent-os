// Fleet-snapshot tests (routing-policy-as-prose SPEC §2.11 + §4.10 WP-RP7).
//
// The fleet snapshot is the SECOND cache slot in availability.ts: quota
// headroom + merged profiles for the fleet, on the SAME TTL as the
// availability cache, refreshed ONLY by getFleetSnapshot. So the availability path never pays for a
// quota or profile read and stays byte-identical.
//
// All IO injected via setAvailabilityIoForTests; a frozen clock; NO network, NO
// real config/quota/profile reads, NO live ~/.pa write. Contract under test:
// a missing IO member degrades to unknown headroom + shipped profiles, a read
// fault degrades the whole snapshot (never throws), headroom is per worker,
// TTL + in-flight coalescing apply to the fleet slot too, and
// getCachedAvailability never reads quota or profile files.

import { describe, it, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { writeFileSync, rmSync, mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  getCachedAvailability,
  getFleetSnapshot,
  setAvailabilityIoForTests,
  resetAvailabilityCacheForTests,
  DEFAULT_AVAILABILITY_TTL_MS,
  type AvailabilityIo,
} from '../src/lib/model-router/availability.js';
import { SHIPPED_PROFILES } from '../src/lib/model-router/profiles-shipped.js';
import type { ProfileStoreFile } from '../src/lib/model-router/profiles.js';
import type { QuotaStateFile } from '../src/lib/model-router/quota-headroom.js';
import { modelCatalogPath, type ModelCatalogFile } from '../src/lib/model-catalog.js';

// Fixed fixture clock (SPEC §1 Fixtures) — every fixture time is built from it.
const NOW = Date.parse('2026-01-07T07:00:00Z');
const FLEET = ['wa', 'wb', 'wc'];

let clockMs = NOW;
let loadConfigReads = 0;
let cooldownReads = 0;
let quotaReads = 0;
let profileReads = 0;
let profileCfgReads = 0;

function quotaFile(worker: string, usedPct: number, ageMs = 5 * 60_000): QuotaStateFile {
  return {
    schemaVersion: 1,
    worker,
    at: new Date(NOW - ageMs).toISOString(),
    source: 'provider-api',
    windows: [{ minutes: 300, label: 'five_hour', usedPct, resetsAt: null }],
    headroom: Math.round((1 - usedPct / 100) * 100) / 100,
    confidence: 'measured',
  };
}

function storeWith(maStrength: { value: number; asOf: string }): ProfileStoreFile {
  return {
    schemaVersion: 1,
    researched: {
      models: { ma: { strengths: { coding: { value: maStrength.value, asOf: maStrength.asOf, sources: ['https://example.com/a'] } } } },
      clis: {},
    },
    measured: { asOf: new Date(NOW - 86_400_000).toISOString(), window_days: 14, byWorker: {}, byWorkerModel: {} },
  };
}

/** IO WITHOUT the three optional members — the pre-RP7 literal shape. */
function baseIo(): AvailabilityIo {
  return {
    loadConfig: async () => {
      loadConfigReads++;
      return { workers: [{ name: 'wa' }, { name: 'wb' }, { name: 'wc' }] };
    },
    cooldown: async () => {
      cooldownReads++;
      return {};
    },
    now: () => clockMs,
  };
}

/** IO WITH the optional members; each read counted so extra IO is observable. */
function fleetIo(over: {
  quota?: Record<string, QuotaStateFile>;
  profiles?: ProfileStoreFile;
  profileCfg?: { max_age_days?: number };
  failQuota?: boolean;
  failProfiles?: boolean;
  failProfileCfg?: boolean;
} = {}): AvailabilityIo {
  return {
    ...baseIo(),
    quota: async () => {
      quotaReads++;
      if (over.failQuota) throw new Error('quota store unavailable');
      return over.quota ?? {};
    },
    profiles: async () => {
      profileReads++;
      if (over.failProfiles) throw new Error('profile store unavailable');
      return over.profiles;
    },
    profileCfg: async () => {
      profileCfgReads++;
      if (over.failProfileCfg) throw new Error('config read fault');
      return over.profileCfg ?? {};
    },
  };
}

beforeEach(() => {
  resetAvailabilityCacheForTests();
  clockMs = NOW;
  loadConfigReads = 0;
  cooldownReads = 0;
  quotaReads = 0;
  profileReads = 0;
  profileCfgReads = 0;
  delete process.env.PA_MODEL_ROUTER_AVAILABILITY_TTL_MS;
  // WP-2 hermeticity (model-SOT §WP-2.5): the shipped fallback inside
  // doFleetRefresh now reads ~/.pa/model-catalog.json, and FS8 writes a
  // catalog fixture. Temp PA_HOME (no catalog) keeps FS1-FS7 byte-identical
  // and FS8 off the live machine's catalog file.
  process.env.PA_HOME = mkdtempSync(join(tmpdir(), 'fleet-snapshot-'));
  setAvailabilityIoForTests(baseIo());
});

afterEach(() => {
  setAvailabilityIoForTests(undefined);
  resetAvailabilityCacheForTests();
  delete process.env.PA_MODEL_ROUTER_AVAILABILITY_TTL_MS;
  try { rmSync(process.env.PA_HOME ?? '', { recursive: true, force: true }); } catch { /* scratch */ }
  delete process.env.PA_HOME;
});

describe('getFleetSnapshot', () => {
  it('FS1 missing IO members: every headroom is unknown and profiles are the shipped layer', async () => {
    const snap = await getFleetSnapshot(FLEET);
    assert.equal(snap.atMs, NOW, 'the snapshot stamps the injected clock');
    assert.deepEqual([...snap.headroom.entries()].sort(), FLEET.map((w) => [w, 'unknown']).sort());
    // No member to call — the snapshot must not reach for a file another way.
    assert.equal(quotaReads, 0);
    assert.equal(profileReads, 0);
    assert.equal(profileCfgReads, 0);
    // Shipped-only fold: the worker default resolves and no researched layer applies.
    assert.deepEqual(snap.profiles.lookup('claude').strengths, SHIPPED_PROFILES.models['sonnet'].strengths);
    assert.equal(snap.profiles.lookup('wa', 'ma').strengths.coding, undefined);
  });

  it('FS2 getCachedAvailability reads no profile file and ONE quota read of its own (2026-12-04 trusting rule)', async () => {
    setAvailabilityIoForTests(fleetIo({ quota: { wa: quotaFile('wa', 40) } }));
    await getFleetSnapshot(FLEET);
    const afterSnapshot = { quotaReads, profileReads, profileCfgReads, loadConfigReads, cooldownReads };
    assert.deepEqual(await Promise.all(FLEET.map((w) => getCachedAvailability(w, FLEET))), [true, true, true]);
    assert.equal(loadConfigReads, 1, 'the availability path does its own ONE config read');
    assert.equal(cooldownReads, 1, 'ONE cooldown snapshot per availability refresh');
    assert.deepEqual(
      { quotaReads, profileReads, profileCfgReads },
      { quotaReads: afterSnapshot.quotaReads + 1, profileReads: afterSnapshot.profileReads, profileCfgReads: afterSnapshot.profileCfgReads },
      'the availability path never reads profile files and does exactly ONE quota read of its own (a fresh spent window benches a worker)',
    );
  });

  it('FS3 quota files: headroom is numeric per worker, a missing file is unknown', async () => {
    setAvailabilityIoForTests(fleetIo({ quota: { wa: quotaFile('wa', 40), wb: quotaFile('wb', 90) } }));
    const snap = await getFleetSnapshot(FLEET);
    assert.equal(snap.headroom.get('wa'), 0.6);
    assert.equal(snap.headroom.get('wb'), 0.1);
    assert.equal(snap.headroom.get('wc'), 'unknown', 'a worker with no PT7 file reads unknown');
    assert.equal(quotaReads, 1, 'ONE quota read per refresh');
  });

  it('FS4 TTL: two calls inside the window share ONE refresh; past it the slot refreshes', async () => {
    setAvailabilityIoForTests(fleetIo({ quota: { wa: quotaFile('wa', 40) } }));
    const first = await getFleetSnapshot(FLEET);
    const second = await getFleetSnapshot(FLEET);
    assert.equal(quotaReads, 1, 'the fleet slot has its own TTL window');
    assert.equal(second.atMs, first.atMs);
    assert.equal(second.headroom.get('wa'), 0.6);
    clockMs += DEFAULT_AVAILABILITY_TTL_MS + 1;
    const third = await getFleetSnapshot(FLEET);
    assert.equal(quotaReads, 2, 'past the TTL the fleet slot refreshes');
    assert.notEqual(third.atMs, first.atMs);
  });

  it('FS5 a throwing quota read degrades the snapshot instead of throwing', async () => {
    setAvailabilityIoForTests(fleetIo({
      failQuota: true,
      profiles: storeWith({ value: 0.9, asOf: new Date(NOW - 86_400_000).toISOString() }),
    }));
    const snap = await getFleetSnapshot(FLEET);
    assert.deepEqual([...snap.headroom.entries()].sort(), FLEET.map((w) => [w, 'unknown']).sort());
    // The degraded snapshot is shipped-only even though the store read would have succeeded.
    assert.equal(snap.profiles.lookup('wa', 'ma').strengths.coding, undefined);
    assert.deepEqual(snap.profiles.lookup('claude').strengths, SHIPPED_PROFILES.models['sonnet'].strengths);
    assert.equal(snap.atMs, NOW);
  });

  it('FS6 the store folds in and profileCfg.max_age_days reaches mergeProfiles', async () => {
    // 1.5 days old: inside a 45-day window, past a 1-day one, where §2.9's decay
    // rule gives 0.5 + (0.9 − 0.5) × max(0, 1 − (1.5 − 1)/1) = 0.7.
    const store = storeWith({ value: 0.9, asOf: new Date(NOW - 129_600_000).toISOString() });
    setAvailabilityIoForTests(fleetIo({ profiles: store, profileCfg: { max_age_days: 45 } }));
    const inWindow = await getFleetSnapshot(FLEET);
    assert.equal(inWindow.profiles.lookup('wa', 'ma').strengths.coding, 0.9);
    assert.equal(profileCfgReads, 1, 'ONE config read per refresh');

    // Same store, a max_age_days of 1: the value is past the window and decays
    // toward the shipped base (0.5 when the model is not shipped). If the
    // profileCfg member were not threaded through, this would stay 0.9.
    resetAvailabilityCacheForTests();
    profileCfgReads = 0;
    setAvailabilityIoForTests(fleetIo({ profiles: store, profileCfg: { max_age_days: 1 } }));
    const decayed = await getFleetSnapshot(FLEET);
    const coding = decayed.profiles.lookup('wa', 'ma').strengths.coding as number;
    assert.equal(typeof coding, 'number');
    assert.ok(Math.abs(coding - 0.7) < 1e-9, `decayed coding = ${String(coding)}, expected 0.7`);
    assert.equal(profileCfgReads, 1);
  });

  it('FS7 concurrent callers share one in-flight refresh, and the test reset clears the slot', async () => {
    setAvailabilityIoForTests(fleetIo({ quota: { wa: quotaFile('wa', 40) } }));
    const [a, b] = await Promise.all([getFleetSnapshot(FLEET), getFleetSnapshot(FLEET)]);
    assert.equal(quotaReads, 1, 'concurrent fleet callers coalesce into ONE refresh');
    assert.equal(a.atMs, b.atMs);
    assert.equal(a.headroom.get('wa'), 0.6);
    resetAvailabilityCacheForTests();
    await getFleetSnapshot(FLEET);
    assert.equal(quotaReads, 2, 'resetAvailabilityCacheForTests clears the fleet slot too');
  });

  it('FS8 catalog-retired models are stripped from the fleet profile layer', async () => {
    const catalogPath = modelCatalogPath();
    const catalog: ModelCatalogFile = {
      version: 1,
      generatedAt: '2026-01-07T00:00:00Z',
      workers: {
        zclaude: { live: ['glm-5.3', 'glm-5.3[1m]'], source: 'static', probed: false, default: 'glm-5.3' },
      },
      // `glm-4.7` must be genuinely CATALOG-RETIRED for this case to test what
      // its name claims. Model-capability-SOT (2026-10-27) made worker
      // attribution catalog-derived (`workersForModel` over live ∪ deprecated)
      // and removed the shipped seed's `workers` field, so a model absent from
      // BOTH lists now reads `'unknown'` and its strengths are KEPT, not
      // stripped. With an empty `deprecated` this fixture stopped exercising
      // the retired gate at all. The live catalog carries exactly this entry
      // (`deprecated.zclaude['glm-4.7']`), so the fixture now mirrors reality.
      deprecated: {
        zclaude: { 'glm-4.7': { lastSeenAt: '2026-01-07T00:00:00Z', lastSource: 'declared' } },
      },
    };
    writeFileSync(catalogPath, JSON.stringify(catalog), 'utf8');

    const researchedAt = new Date(NOW - 86_400_000).toISOString();
    const store: ProfileStoreFile = {
      schemaVersion: 1,
      researched: {
        models: {
          'glm-4.7': { strengths: { reasoning: { value: 0.95, asOf: researchedAt, sources: ['https://example.com/r'] } } },
          'glm-5.3': { strengths: { reasoning: { value: 0.95, asOf: researchedAt, sources: ['https://example.com/r'] } } },
        },
        clis: {},
      },
      measured: { asOf: new Date(NOW).toISOString(), window_days: 14, byWorker: {}, byWorkerModel: {} },
    };

    try {
      setAvailabilityIoForTests(fleetIo({ profiles: store }));
      const snap = await getFleetSnapshot(['zclaude']);
      assert.deepEqual(snap.profiles.lookup('zclaude', 'glm-4.7').strengths, {},
        'retired model: no shipped or researched strengths');
      assert.equal(snap.profiles.lookup('zclaude', 'glm-5.3').strengths.reasoning, 0.95,
        'live model: researched strength surfaces (0.95 > shipped 0.8)');
    } finally {
      rmSync(catalogPath, { force: true });
    }
  });
});

// ---------------------------------------------------------------------------
// Paid-scope windows (2026-11-16 devin alignment, backlog "quota headroom
// ignores window scope"): a scope:'paid' window that is SPENT (usedPct >= 100)
// stops binding when the worker still has a free model switched on — headroom
// then agrees with the Models page's statusFor instead of demoting a worker
// whose free models keep answering. Without the flag the plain max is kept, so
// every caller that cannot assert the free-model state stays byte-identical.
// The fleet-level flag reads the catalog (`details[*].free`, live list) plus
// prefs (only a literal `false` disables); no catalog entry for the worker or
// no prefs reader = fail-open to the plain max (zero-guesses doctrine).
// ---------------------------------------------------------------------------

import { computeHeadroom } from '../src/lib/model-router/quota-headroom.js';

function scopedQuotaFile(worker: string, windows: QuotaStateFile['windows']): QuotaStateFile {
  return {
    schemaVersion: 1,
    worker,
    at: new Date(NOW - 5 * 60_000).toISOString(),
    source: 'provider-api',
    windows,
    headroom: 'unknown',
    confidence: 'measured',
  };
}

describe('computeHeadroom paid-scope windows', () => {
  const spentPaid = { minutes: 0, label: 'Pro', usedPct: 100, resetsAt: null, scope: 'paid' as const };
  const freshPaid = { minutes: 0, label: 'Pro', usedPct: 91, resetsAt: null, scope: 'paid' as const };
  const unscopedHalf = { minutes: 300, label: 'five_hour', usedPct: 40, resetsAt: null };

  it('PS1 a spent paid window stops binding when free models are on: the unscoped window wins', () => {
    const file = scopedQuotaFile('devin', [spentPaid, unscopedHalf]);
    assert.equal(computeHeadroom(file, NOW, { freeModelsOn: true }), 0.6);
  });

  it('PS2 every live window spent-paid + free on: unknown, never an invented 1.0', () => {
    const file = scopedQuotaFile('devin', [spentPaid]);
    assert.equal(computeHeadroom(file, NOW, { freeModelsOn: true }), 'unknown',
      'the free capacity is real but unmetered — unknown changes nothing (D3/D9)');
  });

  it('PS3 no opts: the plain max, byte-identical to the pre-scope behavior', () => {
    const file = scopedQuotaFile('devin', [spentPaid, unscopedHalf]);
    assert.equal(computeHeadroom(file, NOW), 0);
    assert.equal(computeHeadroom(file, NOW, {}), 0);
    assert.equal(computeHeadroom(file, NOW, { freeModelsOn: false }), 0);
  });

  it('PS4 a PARTIALLY used paid window still binds with free models on (mirrors statusFor)', () => {
    const file = scopedQuotaFile('devin', [freshPaid, unscopedHalf]);
    assert.equal(computeHeadroom(file, NOW, { freeModelsOn: true }), 0.09,
      'only EXHAUSTED paid windows lose their force — a 91%-used one is a real signal');
  });

  it('PS5 an unscoped spent window is never discounted, free models or not', () => {
    const file = scopedQuotaFile('wa', [{ minutes: 300, label: 'five_hour', usedPct: 100, resetsAt: null }]);
    assert.equal(computeHeadroom(file, NOW, { freeModelsOn: true }), 0);
  });

  it('PS6 pooled files: a spent paid pool stops binding; the other pool still counts', () => {
    const file = scopedQuotaFile('agy', [
      { minutes: 300, label: '5h', usedPct: 100, resetsAt: null, pool: 'gemini', scope: 'paid' as const },
      { minutes: 10080, label: 'weekly', usedPct: 54.6, resetsAt: null, pool: '3p' },
    ]);
    assert.equal(computeHeadroom(file, NOW, { freeModelsOn: true }), 0.45);
  });
});

describe('getFleetSnapshot paid-scope flag (catalog + prefs)', () => {
  const spentPaidOnly = (worker: string): QuotaStateFile =>
    scopedQuotaFile(worker, [{ minutes: 0, label: 'Pro', usedPct: 100, resetsAt: null, scope: 'paid' }]);

  function devinCatalog(): ModelCatalogFile {
    return {
      version: 1,
      generatedAt: '2026-01-07T00:00:00Z',
      workers: {
        devin: {
          live: ['swe-free', 'swe-paid'],
          source: 'live probe: devin models list --format json',
          probed: true,
          details: {
            'swe-free': { label: 'SWE Free', free: true },
            'swe-paid': { label: 'SWE Paid', free: false },
          },
        },
      },
      deprecated: {},
    };
  }

  it('FS9 catalog free model on: a spent paid window reads unknown, not a 0 demotion', async () => {
    writeFileSync(modelCatalogPath(), JSON.stringify(devinCatalog()), 'utf8');
    try {
      setAvailabilityIoForTests({
        ...fleetIo({ quota: { devin: spentPaidOnly('devin') } }),
        prefs: async () => ({ cli: {}, model: {} }),
      });
      const snap = await getFleetSnapshot(['devin']);
      assert.equal(snap.headroom.get('devin'), 'unknown',
        'free models keep answering — scoring must not demote what the page shows Ready');
    } finally {
      rmSync(modelCatalogPath(), { force: true });
    }
  });

  it('FS10 the free model switched OFF in prefs: the spent paid window binds again (0)', async () => {
    writeFileSync(modelCatalogPath(), JSON.stringify(devinCatalog()), 'utf8');
    try {
      setAvailabilityIoForTests({
        ...fleetIo({ quota: { devin: spentPaidOnly('devin') } }),
        prefs: async () => ({ cli: {}, model: { 'devin/swe-free': false } }),
      });
      const snap = await getFleetSnapshot(['devin']);
      assert.equal(snap.headroom.get('devin'), 0,
        'nothing is left to run — same verdict as the page Out-of-quota');
    } finally {
      rmSync(modelCatalogPath(), { force: true });
    }
  });

  it('FS11 no catalog entry for the worker: fail-open to the plain max (0)', async () => {
    setAvailabilityIoForTests({
      ...fleetIo({ quota: { devin: spentPaidOnly('devin') } }),
      prefs: async () => ({ cli: {}, model: {} }),
    });
    const snap = await getFleetSnapshot(['devin']);
    assert.equal(snap.headroom.get('devin'), 0, 'no catalog = no free-model assertion = old behavior');
  });

  it('FS12 io without a prefs member: prefs read as all-enabled (the model-prefs doctrine — only a literal false disables), so the discount applies', async () => {
    writeFileSync(modelCatalogPath(), JSON.stringify(devinCatalog()), 'utf8');
    try {
      setAvailabilityIoForTests(fleetIo({ quota: { devin: spentPaidOnly('devin') } }));
      const snap = await getFleetSnapshot(['devin']);
      assert.equal(snap.headroom.get('devin'), 'unknown',
        'no prefs knowledge = nothing known disabled = the free model is on');
    } finally {
      rmSync(modelCatalogPath(), { force: true });
    }
  });
});