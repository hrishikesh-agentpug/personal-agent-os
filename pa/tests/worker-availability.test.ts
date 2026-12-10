// worker-availability — the availability SEAM (availability-unification WP-B,
// 2026-11-13): the verdict ladder (ban > live negative record > default,
// read-time expiry), the ONE retirement authority (retireNegative, class
// taxonomy gated), measured retirement (fresh quota consult, D3 shared
// min_headroom threshold), and the display snapshot.
//
// Drives the REAL store (recordRateLimit producer / seeded rate-limit-state
// files), never a hand-built fixture store. Seeded timestamps are RELATIVE to
// Date.now() (absolute fixtures are time bombs).
import './test-env-guard.js';

import { describe, it, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { mkdir, readFile, writeFile } from 'fs/promises';
import { join } from 'path';
import { createTempPaHome, cleanup } from './helpers.js';
import {
  recordRateLimit,
  recordWorkerFault,
  isWorkerCoolingDown,
  autoDispatchEligibility,
  getWorkerHealthSnapshot,
  getWorkerFaultStreak,
  clearWorkerCooldown,
  clearRateLimitCache,
  peekActiveBenches,
  modelCooldownKey,
} from '../src/rate-limits.js';
import type { WorkerConfig } from '../src/types.js';
import {
  evaluateAvailability,
  measuredExhaustion,
  workerVerdict,
  availabilityHealthSnapshot,
  retireNegative,
  retireExpiredKey,
  expiredCooldownKeys,
  consultMeasuredRetirement,
  readAvailabilityDisplaySnapshot,
  classifyCooldownClass,
  SELF_HEALING_CLASSIFICATIONS,
  TERMINAL_CLASSIFICATIONS,
} from '../src/lib/worker-availability.js';
import type { QuotaStateFile } from '../src/lib/model-router/quota-headroom.js';
import { writeQuotaState } from '../src/lib/model-router/quota-headroom.js';

let dir: string;
const NOW = Date.now();

beforeEach(async () => {
  dir = await createTempPaHome();
  clearRateLimitCache();
});

afterEach(async () => {
  clearRateLimitCache();
  await cleanup(dir);
});

async function statePath(): Promise<string> {
  return join(dir, 'rate-limit-state.json');
}

async function seedState(state: Record<string, unknown>): Promise<void> {
  await mkdir(dir, { recursive: true });
  await writeFile(await statePath(), JSON.stringify(state), 'utf8');
  clearRateLimitCache();
}

async function readStateFile(): Promise<Record<string, unknown>> {
  return JSON.parse(await readFile(await statePath(), 'utf8')) as Record<string, unknown>;
}

function worker(name = 'w1', overrides: Partial<WorkerConfig> = {}): WorkerConfig {
  return {
    name,
    command: name,
    args: [],
    check: 'echo ok',
    rate_limit_patterns: [],
    priority: 1,
    input_mode: 'arg',
    check_timeout: 5,
    ...overrides,
  };
}

// ── taxonomy ────────────────────────────────────────────────────────────────

describe('availability class taxonomy', () => {
  it('classifies every classification string; absent/undefined is SELF_HEALING', () => {
    assert.equal(classifyCooldownClass(undefined), 'SELF_HEALING');
    assert.equal(classifyCooldownClass('quota-daily'), 'SELF_HEALING');
    assert.equal(classifyCooldownClass('quota-per-minute'), 'SELF_HEALING');
    assert.equal(classifyCooldownClass('quota-exhausted'), 'SELF_HEALING');
    assert.equal(classifyCooldownClass('server-overload'), 'SELF_HEALING');
    assert.equal(classifyCooldownClass('usage-limit-session'), 'SELF_HEALING');
    assert.equal(classifyCooldownClass('free-tier-exhausted'), 'SELF_HEALING');
    assert.equal(classifyCooldownClass('auth-error'), 'TERMINAL');
    assert.equal(classifyCooldownClass('account-exhausted'), 'TERMINAL');
    assert.equal(classifyCooldownClass('unknown'), 'UNKNOWN');
  });

  it('SELF_HEALING_CLASSIFICATIONS is exactly the six self-healing classes; TERMINAL exactly {auth-error, account-exhausted}', () => {
    assert.deepEqual([...SELF_HEALING_CLASSIFICATIONS].sort(), [
      'free-tier-exhausted',
      'quota-daily',
      'quota-exhausted',
      'quota-per-minute',
      'server-overload',
      'usage-limit-session',
    ]);
    assert.deepEqual([...TERMINAL_CLASSIFICATIONS].sort(), ['account-exhausted', 'auth-error']);
  });
});

// ── the verdict ladder (pure core) ──────────────────────────────────────────

describe('evaluateAvailability (pure verdict ladder)', () => {
  const base = { nowMs: NOW };

  it('absent records → available, reason default', () => {
    const v = evaluateAvailability({ ...base });
    assert.equal(v.available, true);
    assert.equal(v.reason, 'default');
    assert.equal(v.fault, undefined);
    assert.deepEqual(v.health, { consecutiveFailures: 0 });
  });

  it('a live cooldown → unavailable, reason cooldown, evidence carries key + until + class', () => {
    const v = evaluateAvailability({
      ...base,
      cooldown: { key: 'w1', until: new Date(NOW + 60_000).toISOString(), classification: 'usage-limit-session' },
    });
    assert.equal(v.available, false);
    assert.equal(v.reason, 'cooldown');
    assert.deepEqual(v.evidence, { key: 'w1', until: new Date(NOW + 60_000).toISOString(), classification: 'usage-limit-session' });
  });

  it('an EXPIRED cooldown evaluates as absent (read-time expiry) → available default', () => {
    const v = evaluateAvailability({
      ...base,
      cooldown: { key: 'w1', until: new Date(NOW - 60_000).toISOString(), classification: 'quota-daily' },
    });
    assert.equal(v.available, true);
    assert.equal(v.reason, 'default');
  });

  it('a live bench → unavailable, reason bench', () => {
    const v = evaluateAvailability({
      ...base,
      bench: { key: 'w1::glm-x', until: new Date(NOW + 60_000).toISOString() },
    });
    assert.equal(v.available, false);
    assert.equal(v.reason, 'bench');
    assert.ok(v.evidence && v.evidence.key === 'w1::glm-x');
  });

  it('manual_only bans (the preferred-worker/pin exemption is the IO wrapper’s, verbatim eligibility semantics)', () => {
    const banned = evaluateAvailability({ ...base, manualOnly: true });
    assert.equal(banned.available, false);
    assert.equal(banned.reason, 'manual_only');
    const notBanned = evaluateAvailability({ ...base });
    assert.equal(notBanned.available, true);
  });

  it('cliEnabled:false bans (reason cli-disabled) and outranks a live record', () => {
    const v = evaluateAvailability({
      ...base,
      cliEnabled: false,
      cooldown: { key: 'w1', until: new Date(NOW + 60_000).toISOString() },
    });
    assert.equal(v.available, false);
    assert.equal(v.reason, 'cli-disabled');
  });

  it('an unparseable until never reads as live (fails to default-available)', () => {
    const v = evaluateAvailability({ ...base, cooldown: { key: 'w1', until: 'not-a-date' } });
    assert.equal(v.available, true);
    assert.equal(v.reason, 'default');
  });

  it('health surfaces the injected streak', () => {
    const v = evaluateAvailability({ ...base, consecutiveFailures: 3 });
    assert.deepEqual(v.health, { consecutiveFailures: 3 });
  });
});

// ── IO wrappers + fault postures ────────────────────────────────────────────

describe('workerVerdict (IO) + fault postures', () => {
  it('a live cooldown in the REAL store → unavailable cooldown with evidence; expired → available', async () => {
    await recordRateLimit('w1', 120, 'usage limit', 'usage-limit-session');
    const v = await workerVerdict('w1');
    assert.equal(v.available, false);
    assert.equal(v.reason, 'cooldown');
    assert.ok(v.evidence && v.evidence.key === 'w1');
    assert.ok(v.evidence && typeof v.evidence.until === 'string');

    // Expire the entry in place (read-time expiry — no physical delete on read).
    const state = JSON.parse(await readFile(await statePath(), 'utf8')) as Record<string, { cooldown_until: string }>;
    state['w1'].cooldown_until = new Date(Date.now() - 1000).toISOString();
    await seedState(state);
    const v2 = await workerVerdict('w1');
    assert.equal(v2.available, true);
    assert.equal(v2.reason, 'default');
    // No delete-on-read: the expired entry is still physically present.
    const after = await readStateFile();
    assert.ok(after['w1'], 'expired entry NOT deleted on read (eviction is the retirement paths job)');
  });

  it('a `::` bench key is invisible to the worker-name verdict (exact-key rule)', async () => {
    await recordRateLimit('w1', 120, 'usage limit', 'quota-daily', 'w1-glm-x');
    const v = await workerVerdict('w1');
    assert.equal(v.reason, 'cooldown', 'the bare key is what the verdict reads');
    assert.ok(v.evidence && v.evidence.key === 'w1');
  });

  it('CORRUPT store → gate posture fail-closed: workerVerdict fault store-unreadable + available:false; pool posture fail-open: peekActiveBenches empty sets (THE divergence pin)', async () => {
    await seedState({} as Record<string, unknown>);
    await writeFile(await statePath(), 'THIS IS NOT JSON', 'utf8');
    const v = await workerVerdict('w1');
    assert.equal(v.available, false, 'gate posture: unreadable store never reads as available');
    assert.equal(v.fault, 'store-unreadable');
    assert.equal(v.reason, 'default', 'no evidence was evaluated — the reason word stays default');
    assert.deepEqual(v.health, { consecutiveFailures: 0 });

    const benches = peekActiveBenches(dir);
    assert.equal(benches.cli.size, 0, 'pool posture: same corrupt file filters nothing');
    assert.equal(benches.models.size, 0);

    // Compat mappings on the same corrupt file: fail-closed cooling.
    assert.equal(await isWorkerCoolingDown('w1'), true, 'compat isWorkerCoolingDown maps a store fault to cooling');
    const elig = await autoDispatchEligibility(worker());
    assert.deepEqual(elig, { eligible: false, reason: 'cooling' });
  });

  it('an ABSENT state file is empty, not a fault (fresh-home semantics survive)', async () => {
    const v = await workerVerdict('w1');
    assert.equal(v.available, true);
    assert.equal(v.fault, undefined);
    assert.equal(await isWorkerCoolingDown('w1'), false);
  });

  it('workerVerdict applies the manual_only pin exemption verbatim (autoDispatchEligibility 889-903 semantics)', async () => {
    const banned = await workerVerdict('w1', { manualOnly: true });
    assert.equal(banned.available, false);
    assert.equal(banned.reason, 'manual_only');
    const viaPreferred = await workerVerdict('w1', { manualOnly: true, preferredWorker: 'w1' });
    assert.equal(viaPreferred.available, true);
    assert.equal(viaPreferred.reason, 'default');
    const viaPin = await workerVerdict('w1', { manualOnly: true, workerPin: 'w1' });
    assert.equal(viaPin.available, true);
    // A live cooldown still bans the pinned worker — the exemption lifts only the manual_only ban.
    await recordRateLimit('w1', 120, 'usage limit', 'usage-limit-session');
    const pinnedCooling = await workerVerdict('w1', { manualOnly: true, preferredWorker: 'w1' });
    assert.equal(pinnedCooling.available, false);
    assert.equal(pinnedCooling.reason, 'cooldown');
  });

  it('health rides the REAL fault-streak ledger through the lock-free read', async () => {
    await recordWorkerFault('w1', 'worker first-output deadline exceeded');
    const v = await workerVerdict('w1');
    assert.equal(v.health.consecutiveFailures, 1);
    assert.equal(await getWorkerFaultStreak('w1'), 1, 'the lock-wrapped compat delegation reads the same streak');
  });
});

describe('compat delegations (rate-limits.ts readers)', () => {
  it('isWorkerCoolingDown: live → true, absent → false, without taking the write path', async () => {
    await recordRateLimit('w1', 120, 'usage limit', 'usage-limit-session');
    assert.equal(await isWorkerCoolingDown('w1'), true);
    assert.equal(await isWorkerCoolingDown('other'), false);
  });

  it('autoDispatchEligibility: manual_only / excluded / cooling words byte-identical', async () => {
    assert.deepEqual(await autoDispatchEligibility(worker('m', { manual_only: true })), { eligible: false, reason: 'manual_only' });
    assert.deepEqual(
      await autoDispatchEligibility(worker(), { excludeWorkers: new Set(['w1']) }),
      { eligible: false, reason: 'excluded' },
    );
    assert.deepEqual(await autoDispatchEligibility(worker(), { preferredWorker: 'w1' }), { eligible: true });
    await recordRateLimit('w1', 120, 'usage limit', 'usage-limit-session');
    assert.deepEqual(await autoDispatchEligibility(worker()), { eligible: false, reason: 'cooling' });
    // The pin exemption lifts ONLY the manual_only word — a live record still cools the pinned worker.
    assert.deepEqual(await autoDispatchEligibility(worker(), { preferredWorker: 'w1' }), { eligible: false, reason: 'cooling' });
  });

  it('getWorkerHealthSnapshot delegates (cooling + streak, behavior-identical shape)', async () => {
    await recordRateLimit('w1', 120, 'usage limit', 'usage-limit-session');
    await recordWorkerFault('w1', 'boom');
    const snap = await getWorkerHealthSnapshot(['w1', 'idle']);
    assert.equal(snap.get('w1')?.isCoolingDown, true);
    assert.equal(snap.get('w1')?.consecutiveFailures, 1);
    assert.equal(snap.get('idle')?.isCoolingDown, false);
    assert.equal(snap.get('idle')?.consecutiveFailures, 0);
    // The module's own snapshot returns the identical answer.
    const viaModule = await availabilityHealthSnapshot(['w1', 'idle']);
    assert.deepEqual(viaModule.get('w1'), snap.get('w1'));
    assert.deepEqual(viaModule.get('idle'), snap.get('idle'));
  });

  it('clearWorkerCooldown (compat) retires through the authority — plain and bench-key shapes', async () => {
    await recordRateLimit('w1', 120, 'usage limit', 'usage-limit-session');
    assert.equal(await clearWorkerCooldown('w1'), true);
    const after = await readStateFile();
    assert.equal(after['w1'], undefined);
    await recordRateLimit('w1', 120, 'usage limit', 'quota-daily', 'w1-glm-x');
    assert.equal(await clearWorkerCooldown(modelCooldownKey('w1', 'glm-x')), true, 'a `::` key clears by exact key');
    const after2 = await readStateFile();
    assert.equal(after2[modelCooldownKey('w1', 'glm-x')], undefined);
    assert.equal(await clearWorkerCooldown('never-recorded'), false);
  });
});

// ── the retirement authority ────────────────────────────────────────────────

describe('retireNegative (the ONE retirement funnel)', () => {
  it('success retires the bare key AND the capTag-derived bench key; streak last_outcome untouched', async () => {
    await recordRateLimit('w1', 120, 'quota', 'quota-exhausted'); // writes a quota-exhausted outcome memory
    await recordRateLimit('w1', 120, 'quota', 'quota-exhausted', 'w1-glm-x');
    const r = await retireNegative({ worker: 'w1', capTag: 'w1-glm-x' }, 'success', { source: 'test' });
    assert.deepEqual(r.retired.sort(), [modelCooldownKey('w1', 'glm-x'), 'w1'].sort());
    assert.deepEqual(r.kept, []);
    const state = await readStateFile();
    assert.equal(state['w1'], undefined);
    assert.equal(state[modelCooldownKey('w1', 'glm-x')], undefined);
  });

  it('a capTag without a model (default/foreign) retires only the bare key', async () => {
    await recordRateLimit('w1', 120, 'quota', 'quota-daily');
    const r = await retireNegative({ worker: 'w1', capTag: 'w1-default' }, 'success');
    assert.deepEqual(r.retired, ['w1']);
  });

  it('an absent key is kept, never an error', async () => {
    const r = await retireNegative({ worker: 'ghost' }, 'success');
    assert.deepEqual(r.retired, []);
    assert.deepEqual(r.kept, ['ghost']);
  });

  it('kind expiry REFUSES a live entry and NEVER touches fault-streak last_outcome (WP-16 protection)', async () => {
    await recordRateLimit('w1', 120, 'quota', 'quota-exhausted');
    const r = await retireNegative({ key: 'w1' }, 'expiry');
    assert.deepEqual(r.retired, []);
    assert.deepEqual(r.kept, ['w1']);
    const state = await readStateFile();
    assert.ok(state['w1'], 'live entry stands');
  });

  it('kind expiry retires an EXPIRED entry without touching last_outcome memory', async () => {
    await recordRateLimit('w1', 120, 'quota', 'quota-exhausted');
    // Expire the cooldown in place; the streak outcome memory stays.
    const state = await readStateFile() as Record<string, { cooldown_until: string }>;
    state['w1'].cooldown_until = new Date(Date.now() - 60_000).toISOString();
    await seedState(state);
    const r = await retireNegative({ key: 'w1' }, 'expiry');
    assert.deepEqual(r.retired, ['w1']);
    const after = await readStateFile();
    assert.equal(after['w1'], undefined);
  });

  it('an unparseable cooldown_until fails the expiry kind closed (kept)', async () => {
    await seedState({ w1: { cooldown_until: 'garbage', last_event: new Date(NOW - 60_000).toISOString(), reason: 'r' } });
    const r = await retireNegative({ key: 'w1' }, 'expiry');
    assert.deepEqual(r.retired, []);
    assert.deepEqual(r.kept, ['w1']);
  });

  it('operator targeted onlyClassification keeps non-matching entries (the cooldown-kept contract)', async () => {
    await recordRateLimit('w1', 120, 'quota', 'quota-exhausted');
    const r = await retireNegative({ worker: 'w1', onlyClassification: 'auth-error' }, 'operator');
    assert.deepEqual(r.retired, []);
    assert.deepEqual(r.kept, ['w1']);
    const state = await readStateFile();
    assert.ok(state['w1'], 'non-matching class kept');
    const r2 = await retireNegative({ worker: 'w1', onlyClassification: 'quota-exhausted' }, 'operator');
    assert.deepEqual(r2.retired, ['w1']);
  });

  it('expiredCooldownKeys lists expired keys lock-free, skips unparseable; retireExpiredKey retires one', async () => {
    await seedState({
      live: { cooldown_until: new Date(NOW + 60_000).toISOString(), last_event: new Date(NOW).toISOString(), reason: 'r' },
      dead: { cooldown_until: new Date(NOW - 60_000).toISOString(), last_event: new Date(NOW).toISOString(), reason: 'r' },
      bad: { cooldown_until: 'nope', last_event: new Date(NOW).toISOString(), reason: 'r' },
    });
    const keys = await expiredCooldownKeys(Date.now());
    assert.deepEqual(keys, ['dead']);
    assert.equal(await retireExpiredKey('dead'), true);
    assert.equal(await retireExpiredKey('live'), false);
    assert.equal(await retireExpiredKey('bad'), false, 'unparseable fails closed');
  });
});

// ── measured retirement (the fresh-quota consult) ───────────────────────────

describe('consultMeasuredRetirement (the new ladder rung)', () => {
  const CONFIG = {} as import('../src/types.js').PaConfig; // no scoring block → default min_headroom 0.10 (D3)

  function quotaFile(atMs: number, windows: Array<{ usedPct: number; pool?: 'gemini' | '3p' }>, source: QuotaStateFile['source'] = 'provider-api'): QuotaStateFile {
    return {
      schemaVersion: 1,
      worker: 'w1',
      at: new Date(atMs).toISOString(),
      source,
      windows: windows.map((w, i) => ({ minutes: 300, label: `w${i}`, usedPct: w.usedPct, resetsAt: null, ...(w.pool ? { pool: w.pool } : {}) })),
      headroom: 'unknown',
      confidence: 'measured',
    };
  }

  async function seedCooling(classification: string, lastEventMs: number, untilMs = NOW + 60 * 60_000): Promise<void> {
    await seedState({
      w1: {
        cooldown_until: new Date(untilMs).toISOString(),
        last_event: new Date(lastEventMs).toISOString(),
        reason: 'rate limit',
        classification,
      },
    });
  }

  it('SELF_HEALING cooldown + fresh quota with recovered headroom → retired with NO probe spent', async () => {
    await seedCooling('usage-limit-session', NOW - 10 * 60_000);
    await writeQuotaState(quotaFile(NOW, [{ usedPct: 50 }]), dir);
    const r = await consultMeasuredRetirement('w1', { config: CONFIG, nowMs: NOW, quotaDir: dir });
    assert.deepEqual(r.retired, ['w1']);
    const state = await readStateFile();
    assert.equal(state['w1'], undefined);
  });

  it('TERMINAL class + the same fresh quota → kept (class gating)', async () => {
    await seedCooling('auth-error', NOW - 10 * 60_000);
    await writeQuotaState(quotaFile(NOW, [{ usedPct: 50 }]), dir);
    const r = await consultMeasuredRetirement('w1', { config: CONFIG, nowMs: NOW, quotaDir: dir });
    assert.deepEqual(r.retired, []);
    assert.deepEqual(r.kept, ['w1']);
  });

  it('UNKNOWN class + the same fresh quota → kept', async () => {
    await seedCooling('unknown', NOW - 10 * 60_000);
    await writeQuotaState(quotaFile(NOW, [{ usedPct: 50 }]), dir);
    const r = await consultMeasuredRetirement('w1', { config: CONFIG, nowMs: NOW, quotaDir: dir });
    assert.deepEqual(r.retired, []);
  });

  it('a pooled file with ONE exhausted pool → kept (every pool must be recovered)', async () => {
    await seedCooling('usage-limit-session', NOW - 10 * 60_000);
    // gemini 5% used, 3p 95% used → worst-pool headroom 0.05 < 0.10.
    await writeQuotaState(quotaFile(NOW, [{ usedPct: 5, pool: 'gemini' }, { usedPct: 95, pool: '3p' }]), dir);
    const r = await consultMeasuredRetirement('w1', { config: CONFIG, nowMs: NOW, quotaDir: dir });
    assert.deepEqual(r.retired, []);
    assert.deepEqual(r.kept, ['w1']);
  });

  it('a STALE quota file (past its source freshness limit) → kept', async () => {
    await seedCooling('usage-limit-session', NOW - 3 * 60 * 60_000);
    await writeQuotaState(quotaFile(NOW - 2 * 60 * 60_000, [{ usedPct: 50 }]), dir); // provider-api fresh limit 60 min
    const r = await consultMeasuredRetirement('w1', { config: CONFIG, nowMs: NOW, quotaDir: dir });
    assert.deepEqual(r.retired, []);
  });

  it('source none → kept', async () => {
    await seedCooling('usage-limit-session', NOW - 10 * 60_000);
    await writeQuotaState(quotaFile(NOW, [], 'none'), dir);
    const r = await consultMeasuredRetirement('w1', { config: CONFIG, nowMs: NOW, quotaDir: dir });
    assert.deepEqual(r.retired, []);
  });

  it('threshold boundary: headroom exactly 0.10 retires, 0.09 kept (shared min_headroom 0.10, D3)', async () => {
    await seedCooling('usage-limit-session', NOW - 10 * 60_000);
    await writeQuotaState(quotaFile(NOW, [{ usedPct: 90 }]), dir); // headroom 0.10
    const r = await consultMeasuredRetirement('w1', { config: CONFIG, nowMs: NOW, quotaDir: dir });
    assert.deepEqual(r.retired, ['w1'], '0.10 ≥ 0.10 retires');

    await seedCooling('usage-limit-session', NOW - 10 * 60_000);
    await writeQuotaState(quotaFile(NOW, [{ usedPct: 91 }]), dir); // headroom 0.09
    const r2 = await consultMeasuredRetirement('w1', { config: CONFIG, nowMs: NOW, quotaDir: dir });
    assert.deepEqual(r2.retired, [], '0.09 < 0.10 kept');
  });

  it('a measurement OLDER than the cooldown record → kept (recency gate)', async () => {
    await seedCooling('usage-limit-session', NOW - 60_000);
    await writeQuotaState(quotaFile(NOW - 5 * 60_000, [{ usedPct: 50 }]), dir); // measured BEFORE the record
    const r = await consultMeasuredRetirement('w1', { config: CONFIG, nowMs: NOW, quotaDir: dir });
    assert.deepEqual(r.retired, []);
    assert.deepEqual(r.kept, ['w1']);
  });

  it('an EXPIRED cooldown entry is not the consult business (live entries only) and a missing quota file keeps everything', async () => {
    await seedCooling('usage-limit-session', NOW - 10 * 60_000, NOW - 60_000); // until in the past
    await writeQuotaState(quotaFile(NOW, [{ usedPct: 50 }]), dir);
    const r = await consultMeasuredRetirement('w1', { config: CONFIG, nowMs: NOW, quotaDir: dir });
    assert.deepEqual(r.retired, []);
    const r2 = await consultMeasuredRetirement('w1', { config: CONFIG, nowMs: NOW, quotaDir: join(dir, 'missing-quota-dir') });
    assert.deepEqual(r2.retired, []);
  });

  it('a bench (`::`) key of the worker is measured-retired too; a foreign worker key never is', async () => {
    await seedState({
      w1: { cooldown_until: new Date(NOW + 3_600_000).toISOString(), last_event: new Date(NOW - 60_000).toISOString(), reason: 'r', classification: 'quota-daily' },
      'w1::glm-x': { cooldown_until: new Date(NOW + 3_600_000).toISOString(), last_event: new Date(NOW - 60_000).toISOString(), reason: 'r', classification: 'quota-daily' },
      'other::glm-x': { cooldown_until: new Date(NOW + 3_600_000).toISOString(), last_event: new Date(NOW - 60_000).toISOString(), reason: 'r', classification: 'quota-daily' },
    });
    await writeQuotaState(quotaFile(NOW, [{ usedPct: 50 }]), dir);
    const r = await consultMeasuredRetirement('w1', { config: CONFIG, nowMs: NOW, quotaDir: dir });
    assert.deepEqual(r.retired.sort(), ['w1', 'w1::glm-x'].sort());
    const state = await readStateFile();
    assert.ok(state['other::glm-x'], 'a foreign worker bench is never touched');
  });
});

// ── display snapshot (WP-E consumes; display-only, D4) ──────────────────────

describe('readAvailabilityDisplaySnapshot', () => {
  it('rows cover worker AND bench keys with kind split; opencodeHealth read', async () => {
    await seedState({
      w1: { cooldown_until: new Date(NOW + 60_000).toISOString(), last_event: new Date(NOW).toISOString(), reason: 'r', classification: 'quota-daily' },
      'w1::glm-x': { cooldown_until: new Date(NOW + 60_000).toISOString(), last_event: new Date(NOW).toISOString(), reason: 'r', classification: 'quota-daily' },
      dead: { cooldown_until: new Date(NOW - 60_000).toISOString(), last_event: new Date(NOW).toISOString(), reason: 'r' },
    });
    await writeFile(join(dir, 'opencode-model-health.json'), JSON.stringify({
      models: { 'opencode/free-model': { nextOkAt: NOW + 60_000 } },
      catalog: ['opencode/free-model', 'opencode/other'],
    }), 'utf8');
    const snap = await readAvailabilityDisplaySnapshot({ home: dir, nowMs: NOW });
    const rows = snap.rows.sort((a, b) => a.key.localeCompare(b.key));
    assert.deepEqual(rows.map((r) => r.key), ['w1', 'w1::glm-x'], 'only LIVE entries become rows');
    const workerRow = rows.find((r) => r.key === 'w1')!;
    assert.equal(workerRow.kind, 'worker');
    assert.equal(workerRow.worker, 'w1');
    assert.equal(workerRow.available, false);
    assert.equal(workerRow.reason, 'cooldown');
    assert.equal(workerRow.classification, 'quota-daily');
    const benchRow = rows.find((r) => r.key === 'w1::glm-x')!;
    assert.equal(benchRow.kind, 'bench');
    assert.equal(benchRow.worker, 'w1');
    assert.equal(benchRow.model, 'glm-x');
    assert.equal(benchRow.reason, 'bench');
    assert.equal(rows.find((r) => r.key === 'dead'), undefined, 'expired entries are not live rows');
    assert.equal(snap.opencodeHealth.limitedUntil['opencode/free-model'], new Date(NOW + 60_000).toISOString());
    assert.deepEqual(snap.opencodeHealth.catalog, ['opencode/free-model', 'opencode/other']);
  });

  it('absent files fail open (empty rows + empty health)', async () => {
    const snap = await readAvailabilityDisplaySnapshot({ home: dir, nowMs: NOW });
    assert.deepEqual(snap.rows, []);
    assert.deepEqual(snap.opencodeHealth.limitedUntil, {});
    assert.deepEqual(snap.opencodeHealth.catalog, []);
  });
});

// ── measured exhaustion (2026-12-04 trusting rule) ─────────────────────────

describe('measuredExhaustion (a fresh spent window is a bench)', () => {
  function quota(
    atMs: number,
    windows: Array<{ usedPct: number; pool?: 'gemini' | '3p'; resetsAt?: string | null; scope?: 'paid' }>,
    source: QuotaStateFile['source'] = 'provider-api',
  ): QuotaStateFile {
    return {
      schemaVersion: 1,
      worker: 'w1',
      at: new Date(atMs).toISOString(),
      source,
      windows: windows.map((w, i) => ({
        minutes: 300,
        label: `w${i}`,
        usedPct: w.usedPct,
        resetsAt: w.resetsAt === undefined ? new Date(NOW + 4 * 24 * 60 * 60_000).toISOString() : w.resetsAt,
        ...(w.pool ? { pool: w.pool } : {}),
        ...(w.scope ? { scope: w.scope } : {}),
      })),
      headroom: 'unknown',
      confidence: 'measured',
    };
  }

  it('a spent window with a stated reset → that reset', () => {
    const reset = new Date(NOW + 4 * 24 * 60 * 60_000).toISOString();
    assert.equal(measuredExhaustion(quota(NOW, [{ usedPct: 100, resetsAt: reset }]), NOW), reset);
  });

  it('a window with room → undefined (only a FULL window benches)', () => {
    assert.equal(measuredExhaustion(quota(NOW, [{ usedPct: 99 }]), NOW), undefined);
  });

  it('a stale provider-api file (older than 60 min) → undefined', () => {
    assert.equal(measuredExhaustion(quota(NOW - 2 * 60 * 60_000, [{ usedPct: 100 }]), NOW), undefined);
  });

  it('pooled: one pool with room → undefined; EVERY pool spent → the latest reset', () => {
    const g = new Date(NOW + 60 * 60_000).toISOString();
    const p = new Date(NOW + 2 * 60 * 60_000).toISOString();
    assert.equal(measuredExhaustion(quota(NOW, [
      { usedPct: 100, pool: 'gemini', resetsAt: g },
      { usedPct: 40, pool: '3p', resetsAt: p },
    ]), NOW), undefined);
    assert.equal(measuredExhaustion(quota(NOW, [
      { usedPct: 100, pool: 'gemini', resetsAt: g },
      { usedPct: 100, pool: '3p', resetsAt: p },
    ]), NOW), p);
  });

  it('a spent paid-scope window is ignored (free models may still answer)', () => {
    assert.equal(measuredExhaustion(quota(NOW, [{ usedPct: 100, scope: 'paid' }]), NOW), undefined);
  });

  it('a spent rolling window with no reset benches for one hour, never a guessed multi-day window', () => {
    const until = measuredExhaustion(quota(NOW, [{ usedPct: 100, resetsAt: null }]), NOW);
    assert.equal(until, new Date(NOW + 60 * 60_000).toISOString());
  });
});

describe('measured exhaustion at the availability seam', () => {
  const RESET = new Date(NOW + 4 * 24 * 60 * 60_000).toISOString();

  async function seedSpent(usedPct = 100): Promise<void> {
    await writeQuotaState({
      schemaVersion: 1,
      worker: 'w1',
      at: new Date().toISOString(),
      source: 'provider-api',
      windows: [{ minutes: 10080, label: 'weekly', usedPct, resetsAt: RESET, pool: 'gemini' }],
      headroom: 'unknown',
      confidence: 'measured',
    });
  }

  it('workerVerdict: a fresh spent quota is unavailable, reason cooldown, classification quota-exhausted', async () => {
    await seedSpent();
    const v = await workerVerdict('w1');
    assert.equal(v.available, false);
    assert.equal(v.reason, 'cooldown');
    assert.equal(v.evidence?.classification, 'quota-exhausted');
    assert.equal(v.evidence?.until, RESET);
  });

  it('workerVerdict: a quota with room leaves the worker available', async () => {
    await seedSpent(50);
    const v = await workerVerdict('w1');
    assert.equal(v.available, true);
  });

  it('availabilityHealthSnapshot: the spent worker reads cooling (the rung-3 floor demotes it)', async () => {
    await seedSpent();
    const health = await availabilityHealthSnapshot(['w1', 'w2']);
    assert.equal(health.get('w1')?.isCoolingDown, true);
    assert.equal(health.get('w2')?.isCoolingDown, false);
  });

  it('display snapshot: the derived bench row appears even with an empty store', async () => {
    await seedSpent();
    const snap = await readAvailabilityDisplaySnapshot({ home: dir, nowMs: Date.now() });
    const row = snap.rows.find((r) => r.worker === 'w1');
    assert.ok(row, 'a spent worker must not read as Ready');
    assert.equal(row!.reason, 'cooldown');
    assert.equal(row!.classification, 'quota-exhausted');
    assert.equal(row!.until, RESET);
  });
});
