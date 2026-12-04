// cooldown-recovery-probe (operator ask 2026-11-13): a worker recorded with a
// FUTURE cooldown_until (e.g. zclaude's weekly-limit 429 recorded until
// 2026-11-17) stays ineligible forever even when the provider recovered — the
// 2026-11-13 incident needed a hand-clear. This job probes probe-safe,
// still-cooling workers hourly with ONE tiny real dispatch and clears their
// cooldown entries when the probe succeeds.
//
// The seam tests inject probeWorkerFn (a real spawn is exercised only by the
// machine-independent default-probe timeout/shape pins); the success path in
// PROBE-C1 drives the REAL rate-limits store (recordRateLimit producer →
// clearWorkerCooldown consumer), never a hand-built fixture store.
import './test-env-guard.js';

import { describe, it, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { createTempPaHome, createTempSecrets, cleanup } from './helpers.js';
import { findJob } from '../src/lib/maintenance/registry.js';
import {
  recordRateLimit,
  clearRateLimitCache,
  getCooldownStatus,
  modelCooldownKey,
} from '../src/rate-limits.js';
import {
  runCooldownRecoveryProbe,
  PROBE_PROMPT,
  PROBE_TIMEOUT_MS,
  JOB_NAME,
} from '../src/lib/maintenance/jobs/cooldown-recovery-probe.js';
import { classifyCooldownClass, SELF_HEALING_CLASSIFICATIONS } from '../src/lib/worker-availability.js';
import type { RetireResult } from '../src/lib/worker-availability.js';
import type { WorkerConfig, PaConfig } from '../src/types.js';
import type { WorkerCooldown } from '../src/rate-limits.js';

let tempDir: string;

beforeEach(async () => {
  tempDir = await createTempPaHome();
  await createTempSecrets(tempDir, '');
  clearRateLimitCache();
});

afterEach(async () => {
  await cleanup(tempDir);
});

function makeWorker(overrides: Partial<WorkerConfig> = {}): WorkerConfig {
  return {
    name: 'probew',
    command: 'probew',
    args: ['{prompt}'],
    check: 'echo ok',
    rate_limit_patterns: [],
    priority: 1,
    input_mode: 'arg',
    check_timeout: 5,
    ...overrides,
  };
}

function coolingEntry(classification: string | undefined, lastEventMs = Date.now() - 10 * 60_000): WorkerCooldown {
  return {
    cooldown_until: new Date(Date.now() + 120 * 60_000).toISOString(),
    last_event: new Date(lastEventMs).toISOString(),
    reason: 'rate limit detected',
    ...(classification !== undefined ? { classification: classification as WorkerCooldown['classification'] } : {}),
  };
}

interface ProbeCall { worker: string; prompt: string }
function okProbe(calls: ProbeCall[]) {
  return async (worker: WorkerConfig, prompt: string) => {
    calls.push({ worker: worker.name, prompt });
    return { ok: true, exitCode: 0, output: 'OK\n' };
  };
}

function deps(workers: WorkerConfig[], opts: {
  probe?: (worker: WorkerConfig, prompt: string) => Promise<{ ok: boolean; exitCode: number | null; output: string }>;
  status?: Record<string, WorkerCooldown>;
  priorDetail?: Record<string, unknown>;
  costTier?: PaConfig['cost_tier'];
  clearCooldownFn?: (key: string) => Promise<boolean>;
  consultMeasuredFn?: (worker: string) => Promise<RetireResult>;
} = {}) {
  return {
    loadConfigFn: async () => ({ workers, ...(opts.costTier !== undefined ? { cost_tier: opts.costTier } : {}) }) as PaConfig,
    getCooldownStatusFn: async () => opts.status ?? (await getCooldownStatus()),
    loadJobStateFn: async () => ({
      firstSeenAt: new Date().toISOString(),
      consecutiveFailures: 0,
      consecutiveSkips: 0,
      ...(opts.priorDetail !== undefined ? { lastDetail: opts.priorDetail } : {}),
    }),
    probeWorkerFn: opts.probe,
    ...(opts.clearCooldownFn !== undefined ? { clearCooldownFn: opts.clearCooldownFn } : {}),
    ...(opts.consultMeasuredFn !== undefined ? { consultMeasuredFn: opts.consultMeasuredFn } : {}),
  };
}

describe('cooldown-recovery-probe registry declaration', () => {
  it('is declared for host pa, hourly, destructive (clears cooldown entries), one fail-closed target', () => {
    const job = findJob(JOB_NAME);
    assert.ok(job, 'cooldown-recovery-probe should exist in the registry');
    assert.equal(job!.host, 'pa');
    const everyMs = typeof job!.everyMs === 'function' ? job!.everyMs() : job!.everyMs;
    assert.equal(everyMs, 3_600_000, 'hourly cadence');
    assert.equal(job!.destructive, true, 'clearing rate-limit-state entries is destructive');
    assert.equal(job!.shedWhenDegraded, true);
    assert.equal(job!.targets.length, 1, 'destructive ⇒ >=1 RetentionTarget (AI-100)');
    const t = job!.targets[0];
    assert.ok(t.match.test('rate-limit-state.json'));
    assert.equal(t.match.test('rate-limit-state.json.tmp'), false, 'fail-closed: tmp siblings never match');
    assert.equal(t.match.test('rate-limit-state.json.lock'), false, 'fail-closed: lock siblings never match');
    assert.equal(t.action, 'delete');
    assert.equal(t.ownership, 'pa-owned');
    assert.ok(t.evidence.includes('2026-11-13'), 'evidence is dated');
    assert.ok(t.note, 'entry-level selection must be declared in the target note');
  });
});

describe('cooldown-recovery-probe run behavior', () => {
  it('PROBE-C1: a successful probe clears the REAL bare + <cli>::<model> cooldown entries', async () => {
    await recordRateLimit('probew', 120, 'usage limit', 'usage-limit-session');
    await recordRateLimit('probew', 120, 'usage limit', 'usage-limit-session', 'probew-glm-x');
    const before = await getCooldownStatus();
    assert.ok(before['probew'], 'bare entry recorded');
    assert.ok(before[modelCooldownKey('probew', 'glm-x')], 'model bench recorded');

    const calls: ProbeCall[] = [];
    const r = await runCooldownRecoveryProbe({ now: Date.now(), everyMs: 3_600_000 }, deps([makeWorker()], { probe: okProbe(calls) }));
    assert.equal(calls.length, 1, 'exactly one worker probed');
    assert.equal(calls[0].prompt, PROBE_PROMPT);
    assert.equal(r.touched, 2, 'both keys cleared');
    const after = await getCooldownStatus();
    assert.equal(after['probew'], undefined, 'bare cooldown cleared');
    assert.equal(after[modelCooldownKey('probew', 'glm-x')], undefined, 'model bench cleared');
    assert.equal(r.detail && (r.detail as any).probed?.probew?.outcome, 'cleared');
  });

  it('PROBE-C2: a failed probe keeps the cooldown and records the attempt', async () => {
    await recordRateLimit('probew', 120, 'usage limit', 'usage-limit-session');
    const calls: ProbeCall[] = [];
    const r = await runCooldownRecoveryProbe(
      { now: Date.now(), everyMs: 3_600_000 },
      deps([makeWorker()], {
        probe: async (worker, prompt) => { calls.push({ worker: worker.name, prompt }); return { ok: false, exitCode: 1, output: '' }; },
      }),
    );
    assert.equal(calls.length, 1);
    assert.equal(r.touched, 0, 'nothing cleared on a failed probe');
    const after = await getCooldownStatus();
    assert.ok(after['probew'], 'cooldown stands');
    assert.equal((r.detail as any)?.probed?.probew?.outcome, 'kept');
  });

  it('PROBE-C3: excluded classifications (auth-error, account-exhausted, unknown, absent) are never probed', async () => {
    // Class-set source moved to the module taxonomy (WP-B); the job's
    // fail-closed selection is unchanged: anything not classifying SELF_HEALING
    // — and an ABSENT classification — is excluded.
    assert.equal(classifyCooldownClass('auth-error'), 'TERMINAL');
    assert.equal(classifyCooldownClass('account-exhausted'), 'TERMINAL');
    assert.equal(classifyCooldownClass('unknown'), 'UNKNOWN');
    const calls: ProbeCall[] = [];
    const status = {
      'w-auth': coolingEntry('auth-error'),
      'w-acct': coolingEntry('account-exhausted'),
      'w-unk': coolingEntry('unknown'),
      'w-none': coolingEntry(undefined),
    };
    const r = await runCooldownRecoveryProbe({ now: Date.now(), everyMs: 3_600_000 }, deps([], { probe: okProbe(calls), status }));
    assert.equal(calls.length, 0, 'no probe fired for any excluded entry');
    assert.equal(r.touched, 0);
    const skipped = (r.detail as any)?.skipped ?? {};
    assert.equal(skipped['w-auth'], 'excluded-classification');
    assert.equal(skipped['w-acct'], 'excluded-classification');
    assert.equal(skipped['w-unk'], 'excluded-classification');
    assert.equal(skipped['w-none'], 'excluded-classification');
  });

  it('PROBE-C4: expired cooldowns are not candidates', async () => {
    const calls: ProbeCall[] = [];
    const status = {
      'probew': { cooldown_until: new Date(Date.now() - 60_000).toISOString(), last_event: new Date().toISOString(), reason: 'r', classification: 'usage-limit-session' as const },
    };
    await runCooldownRecoveryProbe({ now: Date.now(), everyMs: 3_600_000 }, deps([], { probe: okProbe(calls), status }));
    assert.equal(calls.length, 0, 'an already-expired cooldown needs no probe');
  });

  it('PROBE-C5: the selection class set is the module taxonomy SELF_HEALING set (single-sourced, WP-B)', () => {
    for (const c of ['quota-daily', 'quota-per-minute', 'quota-exhausted', 'server-overload', 'usage-limit-session', 'free-tier-exhausted']) {
      assert.ok(SELF_HEALING_CLASSIFICATIONS.has(c as never), `${c} is self-healing`);
      assert.equal(classifyCooldownClass(c), 'SELF_HEALING');
    }
    assert.equal(SELF_HEALING_CLASSIFICATIONS.size, 6);
  });

  it('PROBE-M1: a fully measured-retired worker is probed NEVER — recorded in detail.measured_retired, no probes[] entry, cap not consumed', async () => {
    const status: Record<string, WorkerCooldown> = {
      'w-measured': coolingEntry('usage-limit-session'),
      'w-probed': coolingEntry('usage-limit-session', Date.now() - 2 * 3600_000),
    };
    const workers = [makeWorker({ name: 'w-measured' }), makeWorker({ name: 'w-probed' })];
    const calls: ProbeCall[] = [];
    const r = await runCooldownRecoveryProbe(
      { now: Date.now(), everyMs: 3_600_000 },
      deps(workers, {
        probe: okProbe(calls),
        status,
        consultMeasuredFn: async (w) => (w === 'w-measured' ? { retired: ['w-measured'], kept: [] } : { retired: [], kept: ['w-probed'] }),
      }),
    );
    assert.deepEqual(calls.map((c) => c.worker), ['w-probed'], 'the measured-retired worker takes NO probe dispatch');
    const detail = r.detail as any;
    assert.deepEqual(detail.measured_retired, [{ worker: 'w-measured', keys: ['w-measured'] }]);
    assert.equal(detail.probed['w-measured'], undefined, 'no probe attempt recorded for the measured-retired worker');
    assert.equal(detail.probes['w-measured'], undefined, 'no throttle entry consumed for the measured-retired worker');
    assert.equal(detail.probed['w-probed'].outcome, 'cleared');
    assert.equal(detail.skipped['w-measured'], undefined, 'not counted against MAX_PROBES_PER_RUN (w-probed probed anyway)');
  });

  it('PROBE-M2: a PARTIAL measured retirement probes the remainder keys only', async () => {
    const benchKey = modelCooldownKey('w-p', 'glm-x');
    const status: Record<string, WorkerCooldown> = {
      'w-p': coolingEntry('usage-limit-session'),
      [benchKey]: coolingEntry('usage-limit-session'),
    };
    const calls: ProbeCall[] = [];
    const clearedKeys: string[] = [];
    const r = await runCooldownRecoveryProbe(
      { now: Date.now(), everyMs: 3_600_000 },
      deps([makeWorker({ name: 'w-p' })], {
        probe: okProbe(calls),
        status,
        consultMeasuredFn: async () => ({ retired: [benchKey], kept: ['w-p'] }),
        // The injected status is virtual — capture the clear seam so the
        // remainder-keys-only contract is what's under test.
        clearCooldownFn: async (key: string) => { clearedKeys.push(key); return true; },
      }),
    );
    assert.equal(calls.length, 1, 'the worker is probed for its remaining keys');
    assert.deepEqual(clearedKeys, ['w-p'], 'only the key the consult could NOT answer is probe-cleared');
    assert.deepEqual((r.detail as any)?.probed?.['w-p']?.cleared, ['w-p'], 'the probe clears the remainder key, never the measured-retired one');
    assert.equal((r.detail as any)?.measured_retired?.length, 0, 'a partial retirement is not a full measured_retired record');
  });

  it('PROBE-C6: workers probed within the last 60 minutes are skipped (throttle state from the ledger)', async () => {
    await recordRateLimit('probew', 120, 'usage limit', 'usage-limit-session');
    const calls: ProbeCall[] = [];
    const now = Date.now();
    await runCooldownRecoveryProbe(
      { now: Date.now(), everyMs: 3_600_000 },
      deps([makeWorker()], {
        probe: okProbe(calls),
        priorDetail: { probes: { probew: { at: new Date(now - 30 * 60_000).toISOString(), outcome: 'kept' } } },
      }),
    );
    assert.equal(calls.length, 0, 'probed 30 min ago ⇒ skipped');

    const calls2: ProbeCall[] = [];
    await runCooldownRecoveryProbe(
      { now: Date.now(), everyMs: 3_600_000 },
      deps([makeWorker()], {
        probe: okProbe(calls2),
        priorDetail: { probes: { probew: { at: new Date(now - 61 * 60_000).toISOString(), outcome: 'kept' } } },
      }),
    );
    assert.equal(calls2.length, 1, 'probed 61 min ago ⇒ due again');
  });

  it('PROBE-C7: at most 2 workers probed per run, oldest last_event first', async () => {
    const calls: ProbeCall[] = [];
    const status: Record<string, WorkerCooldown> = {
      'w-old': coolingEntry('usage-limit-session', Date.now() - 5 * 3600_000),
      'w-mid': coolingEntry('usage-limit-session', Date.now() - 3 * 3600_000),
      'w-new': coolingEntry('usage-limit-session', Date.now() - 1 * 3600_000),
    };
    const workers = [makeWorker({ name: 'w-old' }), makeWorker({ name: 'w-mid' }), makeWorker({ name: 'w-new' })];
    const r = await runCooldownRecoveryProbe({ now: Date.now(), everyMs: 3_600_000 }, deps(workers, { probe: okProbe(calls), status }));
    assert.deepEqual(calls.map((c) => c.worker), ['w-old', 'w-mid'], 'oldest two probed, cap 2');
    assert.equal((r.detail as any)?.skipped?.['w-new'], 'cap');
  });

  it('PROBE-C8: zai-source workers are skipped inside the peak window; non-zai probed', async () => {
    const nowUtc = new Date();
    // A window that ALWAYS contains now: today's UTC day, 00:00-23:00 UTC.
    const covering = { days: [nowUtc.getUTCDay()], start_hour: 0, end_hour: 24 };
    // A window that NEVER contains now: an empty-day window (no day matches).
    const never = { days: [], start_hour: 0, end_hour: 23 };
    const calls: ProbeCall[] = [];
    const zaiWorker = makeWorker({ name: 'zaiw', quota: { enabled: true, source: 'zai' } } as Partial<WorkerConfig>);
    const plainWorker = makeWorker({ name: 'probew' });
    const status: Record<string, WorkerCooldown> = {
      'zaiw': coolingEntry('usage-limit-session'),
      'probew': coolingEntry('usage-limit-session'),
    };
    await runCooldownRecoveryProbe(
      { now: Date.now(), everyMs: 3_600_000 },
      deps([zaiWorker, plainWorker], { probe: okProbe(calls), status, costTier: { peak_window_utc: covering } as never }),
    );
    assert.deepEqual(calls.map((c) => c.worker), ['probew'], 'zai worker skipped inside peak, non-zai probed');
    const detail1 = await runCooldownRecoveryProbe(
      { now: Date.now(), everyMs: 3_600_000 },
      deps([zaiWorker, plainWorker], { probe: okProbe(calls), status, costTier: { peak_window_utc: covering } as never }),
    );
    assert.equal((detail1.detail as any)?.skipped?.zaiw, 'peak-window', 'the skip is reported, not silent');

    const calls2: ProbeCall[] = [];
    await runCooldownRecoveryProbe(
      { now: Date.now(), everyMs: 3_600_000 },
      deps([zaiWorker], { probe: okProbe(calls2), status, costTier: { peak_window_utc: never } as never }),
    );
    assert.equal(calls2.length, 1, 'outside the peak window the zai worker is probed');
  });

  it('PROBE-C9: only candidate keys are cleared — a sibling auth bench survives a successful model-key probe', async () => {
    const calls: ProbeCall[] = [];
    const status: Record<string, WorkerCooldown> = {
      // Bare key holds an auth bench (excluded class) recorded separately from
      // the model bench; the model key is probe-safe.
      'probew': coolingEntry('auth-error'),
      [modelCooldownKey('probew', 'glm-x')]: coolingEntry('usage-limit-session'),
    };
    const clearedKeys: string[] = [];
    const r = await runCooldownRecoveryProbe({ now: Date.now(), everyMs: 3_600_000 }, deps([makeWorker()], {
      probe: okProbe(calls),
      status,
      // The injected status is virtual — a real clearWorkerCooldown would find
      // nothing; inject the clear seam so the candidate-key contract is what's
      // under test.
      clearCooldownFn: async (key: string) => { clearedKeys.push(key); return true; },
    }));
    assert.equal(calls.length, 1, 'the worker is probed because a candidate key exists');
    assert.deepEqual(clearedKeys, [modelCooldownKey('probew', 'glm-x')], 'only the candidate model key handed to clear');
    assert.equal(r.touched, 1, 'only the candidate model key cleared');
    assert.equal((r.detail as any)?.probed?.probew?.cleared?.includes(modelCooldownKey('probew', 'glm-x')), true);
    assert.equal((r.detail as any)?.probed?.probew?.cleared?.includes('probew'), false, 'the bare auth bench was never a candidate');
  });

  it('PROBE-C10: a worker absent from config is skipped, never probed', async () => {
    const calls: ProbeCall[] = [];
    const status = { 'ghost': coolingEntry('usage-limit-session') };
    const r = await runCooldownRecoveryProbe({ now: Date.now(), everyMs: 3_600_000 }, deps([], { probe: okProbe(calls), status }));
    assert.equal(calls.length, 0);
    assert.equal((r.detail as any)?.skipped?.['ghost'], 'no-config');
  });

  it('PROBE-C11: default probe bounds are 90 s and the prompt is the fixed minimal line', () => {
    assert.equal(PROBE_TIMEOUT_MS, 90_000);
    assert.equal(PROBE_PROMPT, 'Reply with exactly: OK');
  });
});
