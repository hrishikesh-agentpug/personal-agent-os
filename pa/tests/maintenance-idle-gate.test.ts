import './test-env-guard.js';
import { describe, it, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'fs/promises';
import { join, resolve } from 'path';
import { createTempPaHome, cleanup } from './helpers.js';
import { flushLog } from '../src/lib/log.js';
import { decideJob, idleDueAtMs, runDueJobs } from '../src/lib/maintenance/runner.js';
import { validateRegistry } from '../src/lib/maintenance/policy.js';
import { readLedger, updateJobState } from '../src/lib/maintenance/state.js';
import type { MaintenanceJob, RetentionTarget } from '../src/lib/maintenance/types.js';
import type { ResolvedIdleConfig, GatedStartAnnouncement } from '../src/lib/idle-gate.js';
import type { OperatorActivity, OperatorActivityFn } from '../src/lib/operator-activity.js';

// Idle-gate thresholds injected into every runDueJobs case, so no test touches
// real config. inputSource 'off' keeps the PowerShell input probe unreachable.
const IDLE_CFG: ResolvedIdleConfig = { idleAfterMs: 30 * 60_000, deadlineMs: 6 * 3_600_000, inputSource: 'off' };

function makeJob(overrides: Partial<MaintenanceJob> & { name: string }): MaintenanceJob {
  return {
    host: 'pa',
    everyMs: 60_000,
    description: 'test job',
    destructive: false,
    shedWhenDegraded: true,
    targets: [],
    run: async () => ({ touched: 0 }),
    ...overrides,
  };
}

interface FakeNotifyCall {
  subject: string;
  body: string;
  opts?: { dedupKey?: string; dedupWindowMs?: number; severity?: 'info' | 'warn' | 'error' };
}

function makeFakeNotify(): { notify: (subject: string, body: string, opts?: any) => Promise<{ sent: boolean; suppressed: boolean }>; calls: FakeNotifyCall[] } {
  const calls: FakeNotifyCall[] = [];
  const notify = async (subject: string, body: string, opts?: any) => {
    calls.push({ subject, body, opts });
    return { sent: true, suppressed: false };
  };
  return { notify, calls };
}

function activityReader(active: boolean, reason: string): OperatorActivityFn {
  return async (o) => {
    const reading: OperatorActivity = {
      active,
      reason,
      lastActiveMs: null,
      evaluatedAtMs: o.now,
      idleAfterMs: o.idleAfterMs,
      readings: [],
    };
    return reading;
  };
}

const activeFn = activityReader(true, 'input activity 2 min ago');
const idleFn = activityReader(false, 'idle: no operator activity in the last 30 min');

async function waitUntil(predicate: () => boolean | Promise<boolean>, timeoutMs = 5000, intervalMs = 50): Promise<void> {
  const maxAttempts = Math.max(1, Math.ceil(timeoutMs / intervalMs));
  for (let attempt = 0; attempt < maxAttempts; attempt++) {
    if (await predicate()) return;
    await new Promise((r) => setTimeout(r, intervalMs));
  }
  if (!(await predicate())) {
    throw new Error(`waitUntil: condition not met within ~${timeoutMs}ms`);
  }
}

let tmpHome: string;
let prevGate: string | undefined;

beforeEach(async () => {
  tmpHome = await createTempPaHome();
  prevGate = process.env.PA_IDLE_GATE;
  process.env.PA_IDLE_GATE = '1';
});

afterEach(async () => {
  if (prevGate === undefined) delete process.env.PA_IDLE_GATE;
  else process.env.PA_IDLE_GATE = prevGate;
  await cleanup(tmpHome);
});

describe('decideJob idle arm (pure)', () => {
  const base = {
    everyMs: 60_000,
    lastRunAtMs: null as number | null,
    nowMs: 1_000_000,
    enabled: true,
    degraded: false,
    shedWhenDegraded: true,
    inFlight: false,
    force: false,
  };

  it("decideJob without idle returns exactly today's objects (no gate key)", () => {
    assert.deepEqual(decideJob({ ...base }), { action: 'run' });
    assert.deepEqual(decideJob({ ...base, lastRunAtMs: 1_000_000 - 60_000 }), { action: 'run' });
    assert.deepEqual(decideJob({ ...base, lastRunAtMs: 1_000_000 - 60_000 + 1 }), { action: 'skip', skipReason: 'not-due' });
    assert.deepEqual(decideJob({ ...base, enabled: false, lastRunAtMs: 1_000_000 - 10 * 60_000 }), { action: 'skip', skipReason: 'disabled' });
    assert.deepEqual(decideJob({ ...base, degraded: true, lastRunAtMs: 1_000_000 - 10 * 60_000 }), { action: 'skip', skipReason: 'degraded' });
    assert.deepEqual(decideJob({ ...base, inFlight: true }), { action: 'skip', skipReason: 'in-flight' });
  });

  it('gated, due, before the deadline: active skips operator-active; idle runs with gate idle', () => {
    const idle = { dueAtMs: 1_000_000 - 60_000, deadlineMs: 3_600_000, operatorActive: true as const };
    assert.deepEqual(
      decideJob({ ...base, lastRunAtMs: idle.dueAtMs, idle }),
      { action: 'skip', skipReason: 'operator-active' },
    );
    assert.deepEqual(
      decideJob({ ...base, lastRunAtMs: idle.dueAtMs, idle: { ...idle, operatorActive: false } }),
      { action: 'run', gate: 'idle' },
    );
  });

  it('gated past the deadline runs with gate deadline even while active', () => {
    const idle = { dueAtMs: 1_000_000 - 2 * 3_600_000, deadlineMs: 3_600_000, operatorActive: true as const };
    assert.deepEqual(
      decideJob({ ...base, lastRunAtMs: idle.dueAtMs, idle }),
      { action: 'run', gate: 'deadline' },
    );
  });

  it('gated with operatorActive null skips operator-active (unknown counts as active)', () => {
    const idle = { dueAtMs: 1_000_000 - 60_000, deadlineMs: 3_600_000, operatorActive: null };
    assert.deepEqual(
      decideJob({ ...base, lastRunAtMs: idle.dueAtMs, idle }),
      { action: 'skip', skipReason: 'operator-active' },
    );
  });

  it('gated but not due skips not-due; force runs with no gate key', () => {
    const idle = { dueAtMs: 1_000_000 - 30_000, deadlineMs: 3_600_000, operatorActive: false as const };
    assert.deepEqual(
      decideJob({ ...base, lastRunAtMs: 1_000_000 - 30_000, idle }),
      { action: 'skip', skipReason: 'not-due' },
    );
    assert.deepEqual(
      decideJob({ ...base, lastRunAtMs: 1_000_000 - 30_000, force: true, idle }),
      { action: 'run' },
    );
  });

  it('idleDueAtMs uses lastRunAt + everyMs, else firstSeenAt, else now', () => {
    assert.equal(idleDueAtMs({ lastRunAtMs: 500, everyMs: 60, firstSeenAtMs: 100, nowMs: 9_999 }), 560);
    assert.equal(idleDueAtMs({ lastRunAtMs: null, everyMs: 60, firstSeenAtMs: 100, nowMs: 9_999 }), 100);
    assert.equal(idleDueAtMs({ lastRunAtMs: null, everyMs: 60, firstSeenAtMs: null, nowMs: 9_999 }), 9_999);
  });
});

describe('runDueJobs idle gate', () => {
  it('runDueJobs reads activity only when a gated job would run before its deadline, once per pass', async () => {
    const now = 5_000_000;
    const calls: unknown[] = [];
    const spyFn: OperatorActivityFn = async (o) => {
      calls.push(o);
      return idleFn(o);
    };

    // Two gated jobs due and before their deadline: ONE activity read for the pass.
    const jobA = makeJob({ name: 'gated-a', runWhen: 'idle' });
    const jobB = makeJob({ name: 'gated-b', runWhen: 'idle' });
    const records = await runDueJobs('pa', [jobA, jobB], { notify: makeFakeNotify().notify, activityFn: spyFn, idle: IDLE_CFG, now });
    assert.equal(records.filter((r) => r.outcome === 'ran').length, 2);
    assert.equal(calls.length, 1, 'activity must be read once per pass, not per job');

    // A gated job past its deadline releases on the deadline arm: no activity read.
    const pastJob = makeJob({ name: 'gated-past', runWhen: 'idle' });
    const pastT = 50_000_000;
    await updateJobState('gated-past', (prev) => ({
      ...prev,
      firstSeenAt: new Date(pastT - 2 * 3_600_000).toISOString(),
      lastRunAt: new Date(pastT - 2 * 3_600_000).toISOString(),
    }));
    const callsBefore = calls.length;
    const pastRecords = await runDueJobs('pa', [pastJob], { notify: makeFakeNotify().notify, activityFn: spyFn, idle: { ...IDLE_CFG, deadlineMs: 3_600_000 }, now: pastT });
    assert.equal(pastRecords[0].outcome, 'ran');
    assert.equal(pastRecords[0].gate, 'deadline');
    assert.equal(calls.length, callsBefore, 'a deadline release must not read activity');

    // An ungated pass never reads activity.
    const ungated = makeJob({ name: 'plain-job' });
    const callsBefore2 = calls.length;
    await runDueJobs('pa', [ungated], { notify: makeFakeNotify().notify, activityFn: spyFn, idle: IDLE_CFG, now: 60_000_000 });
    assert.equal(calls.length, callsBefore2, 'an ungated pass must not read activity');
  });

  it('an operator-active skip records the reason and sets idleDeferredSince once; a later run clears it and records lastRunGate', async () => {
    const job = makeJob({ name: 'defers-then-runs', runWhen: 'idle' });
    const t0 = 10_000_000;
    const { notify, calls } = makeFakeNotify();

    const rec1 = await runDueJobs('pa', [job], { notify, activityFn: activeFn, idle: IDLE_CFG, now: t0 });
    assert.equal(rec1[0].outcome, 'skipped');
    assert.equal(rec1[0].skipReason, 'operator-active');
    let row = (await readLedger()).jobs['defers-then-runs'];
    assert.equal(row.idleDeferredSince, new Date(t0).toISOString());

    // A later pass still deferring keeps the FIRST idleDeferredSince.
    await runDueJobs('pa', [job], { notify, activityFn: activeFn, idle: IDLE_CFG, now: t0 + 60_000 });
    row = (await readLedger()).jobs['defers-then-runs'];
    assert.equal(row.idleDeferredSince, new Date(t0).toISOString(), 'idleDeferredSince must be recorded once per episode');

    // The skip log line carries the activity reason.
    await flushLog();
    const appLog = await readFile(join(tmpHome, 'app.log.jsonl'), 'utf8');
    assert.match(appLog, /"skipReason":"operator-active"/);
    assert.match(appLog, /"reason":"input activity 2 min ago"/);

    // The run clears the deferral and records the gate that released it.
    const rec3 = await runDueJobs('pa', [job], { notify, activityFn: idleFn, idle: IDLE_CFG, now: t0 + 120_000 });
    assert.equal(rec3[0].outcome, 'ran');
    assert.equal(rec3[0].gate, 'idle');
    row = (await readLedger()).jobs['defers-then-runs'];
    assert.equal(row.lastRunGate, 'idle');
    assert.ok(!('idleDeferredSince' in row), 'a run must clear idleDeferredSince');
  });

  it('a gated run calls announceFn once with kind job, the gate and the resolved target paths as holds', async () => {
    const announced: GatedStartAnnouncement[] = [];
    const announceFn = async (a: GatedStartAnnouncement) => {
      announced.push(a);
      return {};
    };
    const target: RetentionTarget = {
      // Must sit UNDER the test's own PA_HOME: validateRegistry only accepts
      // targets beneath an ALLOWED root (PA_HOME, the CLI roots, or the shared
      // test-tmp root, which defaults to C:/wt/tmp on win32 and to a nonexistent
      // dir elsewhere). A tmpdir()-relative path passed locally on win32 only
      // because this machine's TEMP is C:/wt/tmp; ubuntu/macOS CI failed
      // (run 37403341251). tmpHome is PA_HOME (createTempPaHome).
      resolve: () => resolve(join(tmpHome, 'idle-holds', 'a')),
      match: /\.log$/,
      maxAgeMs: 3_600_000,
      action: 'delete',
      ownership: 'pa-owned',
      evidence: 'test target (WP-C fixture)',
    };
    const holdPath = target.resolve();
    const job = makeJob({ name: 'announces-gated', runWhen: 'idle', targets: [target] });
    const now = 20_000_000;
    await runDueJobs('pa', [job], { notify: makeFakeNotify().notify, activityFn: idleFn, idle: IDLE_CFG, announceFn, now });
    assert.equal(announced.length, 1);
    assert.equal(announced[0].kind, 'job');
    assert.equal(announced[0].name, 'announces-gated');
    assert.equal(announced[0].gate, 'idle');
    assert.deepEqual(announced[0].holds, [holdPath]);
    assert.equal(announced[0].now, now);
  });

  it('a 5-minute gated job skipped 20 min for operator activity does not page; past everyMs + deadline + 1 h it pages with an Idle deadline line', async () => {
    const everyMs = 5 * 60_000;
    const job = makeJob({ name: 'paged-gated', runWhen: 'idle', everyMs });
    const seedT = 100_000_000;
    await updateJobState('paged-gated', (prev) => ({
      ...prev,
      firstSeenAt: new Date(seedT).toISOString(),
      lastRunAt: new Date(seedT).toISOString(),
    }));

    // First half (the C4 regression): 20 min of normal operator-active deferral
    // sits past the plain 15-min skipped-too-long floor but inside the widened
    // everyMs + deadline + 1 h threshold — no page.
    const calls1 = makeFakeNotify();
    const rec1 = await runDueJobs('pa', [job], { notify: calls1.notify, activityFn: activeFn, idle: IDLE_CFG, now: seedT + 20 * 60_000 });
    assert.equal(rec1[0].skipReason, 'operator-active');
    assert.equal(calls1.calls.length, 0, 'a normal operator-active deferral must not page');

    // Second half: the operator-active page is a regression tripwire — by
    // construction the deadline release fires at due + deadline, strictly
    // before everyMs + deadline + 1 h, so through the healthy path the page is
    // unreachable. Simulate the exact regressed world it guards against (the
    // deadline check stops firing) with an inert NaN deadlineMs, and require
    // the widened page with its Idle deadline line.
    const calls2 = makeFakeNotify();
    const rec2 = await runDueJobs('pa', [job], { notify: calls2.notify, activityFn: activeFn, idle: { ...IDLE_CFG, deadlineMs: NaN }, now: seedT + 8 * 3_600_000 });
    assert.equal(rec2[0].skipReason, 'operator-active');
    const page = calls2.calls.find((c) => c.opts?.dedupKey === 'maintenance-skipped-paged-gated');
    assert.ok(page, 'must page once the widened threshold clears');
    assert.match(page!.body, /Idle deadline:/);
    assert.equal(page!.opts?.severity, 'warn');
  });

  it('PA_IDLE_GATE=0: a gated job runs ungated with no activity read', async () => {
    process.env.PA_IDLE_GATE = '0';
    const calls: unknown[] = [];
    const spyFn: OperatorActivityFn = async (o) => {
      calls.push(o);
      return idleFn(o);
    };
    const job = makeJob({ name: 'gate-off-runs', runWhen: 'idle' });
    const records = await runDueJobs('pa', [job], { notify: makeFakeNotify().notify, activityFn: spyFn, idle: IDLE_CFG, now: 30_000_000 });
    assert.equal(records[0].outcome, 'ran');
    assert.equal(calls.length, 0, 'the switch-off gate must not read activity');
    assert.ok(!('gate' in records[0]), 'an ungated run record must carry no gate key');
  });

  it('JobRunRecord carries gate in serial and parallel passes', async () => {
    const serialJob = makeJob({ name: 'gated-serial', runWhen: 'idle' });
    const serial = await runDueJobs('pa', [serialJob], { notify: makeFakeNotify().notify, activityFn: idleFn, idle: IDLE_CFG, now: 40_000_000 });
    assert.equal(serial[0].outcome, 'ran');
    assert.equal(serial[0].gate, 'idle');

    const parallelJob = makeJob({ name: 'gated-parallel', runWhen: 'idle' });
    const parallel = await runDueJobs('pa', [parallelJob], { notify: makeFakeNotify().notify, activityFn: idleFn, idle: IDLE_CFG, now: 41_000_000, parallel: true });
    assert.equal(parallel[0].outcome, 'started');
    assert.equal(parallel[0].gate, 'idle');
    await waitUntil(async () => (await readLedger()).jobs['gated-parallel']?.lastOutcome === 'ran');
    const row = (await readLedger()).jobs['gated-parallel'];
    assert.equal(row.lastRunGate, 'idle');
  });

  it('validateRegistry rejects bad gate fields and accepts a valid gated pa job', async () => {
    assert.throws(
      () => validateRegistry([makeJob({ name: 'bad-runwhen', runWhen: 'sometimes' as any })]),
      /invalid job 'bad-runwhen': runWhen must be 'idle' or 'always'/,
    );
    assert.throws(
      () => validateRegistry([makeJob({ name: 'bot-gated', host: 'bot', runWhen: 'idle' })]),
      /invalid job 'bot-gated': runWhen 'idle' is supported on the pa host only/,
    );
    assert.throws(
      () => validateRegistry([makeJob({ name: 'zero-deadline', runWhen: 'idle', idleDeadlineMs: 0 })]),
      /invalid job 'zero-deadline': idleDeadlineMs must be a finite number of milliseconds above 0 and at most 86400000 \(got 0\)/,
    );
    assert.throws(
      () => validateRegistry([makeJob({ name: 'huge-deadline', runWhen: 'idle', idleDeadlineMs: 25 * 3_600_000 })]),
      /invalid job 'huge-deadline': idleDeadlineMs must be a finite number of milliseconds above 0 and at most 86400000 \(got 90000000\)/,
    );
    assert.throws(
      () => validateRegistry([makeJob({ name: 'bad-holds', runWhen: 'idle', holds: [''] })]),
      /invalid job 'bad-holds': holds must be an array of non-empty strings/,
    );
    assert.doesNotThrow(() =>
      validateRegistry([makeJob({ name: 'good-gated', runWhen: 'idle', idleDeadlineMs: 3_600_000, holds: ['x'] })]),
    );
  });
});
