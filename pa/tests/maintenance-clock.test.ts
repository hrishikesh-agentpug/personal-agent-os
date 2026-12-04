import './test-env-guard.js';
import { describe, it, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { nextClockOccurrenceMs, runDueJobs } from '../src/lib/maintenance/runner.js';
import { validateRegistry } from '../src/lib/maintenance/policy.js';
import { endOfDayCommitJob } from '../src/lib/maintenance/jobs/end-of-day-commit.js';
import { updateJobState } from '../src/lib/maintenance/state.js';
import type { MaintenanceJob } from '../src/lib/maintenance/types.js';
import type { ResolvedIdleConfig } from '../src/lib/idle-gate.js';
import type { OperatorActivityFn } from '../src/lib/operator-activity.js';
import { createTempPaHome, cleanup } from './helpers.js';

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

function makeFakeNotify(): { notify: (subject: string, body: string, opts?: any) => Promise<{ sent: boolean; suppressed: boolean }>; calls: Array<{ subject: string; body: string; opts?: any }> } {
  const calls: Array<{ subject: string; body: string; opts?: any }> = [];
  const notify = async (subject: string, body: string, opts?: any) => {
    calls.push({ subject, body, opts });
    return { sent: true, suppressed: false };
  };
  return { notify, calls };
}

function activityReader(active: boolean): OperatorActivityFn {
  return async (o) => ({
    active,
    reason: active ? 'input activity 2 min ago' : 'idle: no operator activity',
    lastActiveMs: null,
    evaluatedAtMs: o.now,
    idleAfterMs: o.idleAfterMs,
    readings: [],
  });
}

const DAY = 86_400_000;

/** Local-wall-clock constructor for fixtures (nextClockOccurrenceMs computes
 *  in machine-local terms, so the fixtures must too). */
function localMs(daysAgo: number, h: number, min: number): number {
  const base = new Date();
  return new Date(base.getFullYear(), base.getMonth(), base.getDate() - daysAgo, h, min, 0, 0).getTime();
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

describe('nextClockOccurrenceMs', () => {
  it('same-day later time, next-day wrap, strict-after semantics at exactly HH:MM', () => {
    // Same day: 22:30 after 10:00 is today's 22:30.
    const morning = localMs(0, 10, 0);
    assert.equal(nextClockOccurrenceMs('22:30', morning, morning), localMs(0, 22, 30));
    // Wrap: 22:30 after 23:00 is TOMORROW's 22:30.
    const lateNight = localMs(0, 23, 0);
    assert.equal(nextClockOccurrenceMs('22:30', lateNight, lateNight), localMs(-1, 22, 30));
    // Strict-after: at exactly HH:MM the next occurrence is the NEXT day's.
    const exactly = localMs(0, 22, 30);
    assert.equal(nextClockOccurrenceMs('06:00', exactly, exactly), localMs(-1, 6, 0));
  });

  it("malformed clocks throw ('24:00', '6:00', 'ab:cd')", () => {
    for (const bad of ['24:00', '6:00', 'ab:cd']) {
      assert.throws(() => nextClockOccurrenceMs(bad, localMs(0, 10, 0), localMs(0, 10, 0)), /malformed clock/);
    }
  });
});

describe('runDueJobs clock anchoring (C5)', () => {
  it("dueAtClock anchors the due time on the next clock occurrence after the last run, not lastRun + everyMs — last run 26 h ago with dueAtClock '22:30' releases the deadline arm, an everyMs anchor would still be operator-active", async () => {
    // lastRun = yesterday 06:00 local; now = today 08:00 (26 h later, past the
    // 24 h everyMs due-check). Clock anchor: due = yesterday 22:30, deadline =
    // today 06:00 (7.5 h) ⇒ now − due = 9.5 h ≥ deadline ⇒ deadline release.
    // everyMs anchor (the defect): due = today 06:00 ⇒ now − due = 2 h, still
    // inside ANY deadline ⇒ operator-active skip. Operator is ACTIVE here.
    const job = makeJob({
      name: 'clock-anchor-witness',
      everyMs: DAY,
      runWhen: 'idle',
      dueAtClock: '22:30',
      deadlineClock: '06:00',
      run: async () => ({ touched: 0 }),
    });
    const { notify } = makeFakeNotify();
    await updateJobState(job.name, (prev) => ({ ...prev, lastRunAt: new Date(localMs(1, 6, 0)).toISOString() }), localMs(0, 8, 0));
    const records = await runDueJobs('pa', [job], {
      notify,
      now: localMs(0, 8, 0),
      idle: IDLE_CFG,
      activityFn: activityReader(true),
      announceFn: async () => ({}),
    });
    assert.equal(records.length, 1);
    assert.equal(records[0].outcome, 'ran', 'the clock anchor must release the deadline arm');
    assert.equal(records[0].gate, 'deadline');
  });

  it('deadlineClock converts to a duration: due 22:30 + deadline 06:00 ⇒ deadlineMs = 7.5 h (due+7h still operator-active; due+7.5h deadline release)', async () => {
    // everyMs small (1 h) so the everyMs due-check never gates; the lastRun is
    // far enough back that due = its next 22:30. Operator ACTIVE throughout.
    const job = makeJob({
      name: 'clock-deadline-duration',
      everyMs: 3_600_000,
      runWhen: 'idle',
      dueAtClock: '22:30',
      deadlineClock: '06:00',
      run: async () => ({ touched: 0 }),
    });
    const { notify } = makeFakeNotify();
    // due = 6 days ago 22:30; deadline = 5 days ago 06:00 (7.5 h after due).
    await updateJobState(job.name, (prev) => ({ ...prev, lastRunAt: new Date(localMs(6, 10, 0)).toISOString() }), localMs(0, 8, 0));
    const base = { notify, idle: IDLE_CFG, activityFn: activityReader(true), announceFn: async () => ({}) as unknown };

    // due + 7 h: still inside the 7.5 h deadline ⇒ operator-active skip.
    const inside = await runDueJobs('pa', [job], { ...base, now: localMs(5, 5, 30) });
    assert.equal(inside[0].outcome, 'skipped');
    assert.equal(inside[0].skipReason, 'operator-active', '7 h after due must still be inside the 7.5 h clock deadline');

    // due + 7.5 h (exactly 06:00): the deadline arm releases.
    const at = await runDueJobs('pa', [job], { ...base, now: localMs(5, 6, 0) });
    assert.equal(at[0].outcome, 'ran');
    assert.equal(at[0].gate, 'deadline', 'due + 7.5 h must release the deadline arm');
  });
});

describe('validateRegistry clock fields (phase 3)', () => {
  const base = {
    name: 'clock-validation-job',
    host: 'pa' as const,
    everyMs: 3_600_000,
    description: 'test',
    destructive: false,
    shedWhenDegraded: true,
    targets: [],
    run: async () => ({ touched: 0 }),
  };

  it('accepts the end-of-day-commit declaration', () => {
    assert.doesNotThrow(() => validateRegistry([endOfDayCommitJob]));
    assert.equal(endOfDayCommitJob.dueAtClock, '22:30');
    assert.equal(endOfDayCommitJob.deadlineClock, '06:00');
  });

  it('rejects deadlineClock without dueAtClock', () => {
    assert.throws(
      () => validateRegistry([{ ...base, runWhen: 'idle', deadlineClock: '06:00' } as MaintenanceJob]),
      /deadlineClock requires dueAtClock/,
    );
  });

  it("rejects dueAtClock with runWhen 'always'", () => {
    assert.throws(
      () => validateRegistry([{ ...base, runWhen: 'always', dueAtClock: '22:30', deadlineClock: '06:00' } as MaintenanceJob]),
      /dueAtClock requires runWhen 'idle'/,
    );
  });

  it('rejects both deadline forms', () => {
    assert.throws(
      () => validateRegistry([{ ...base, runWhen: 'idle', dueAtClock: '22:30', deadlineClock: '06:00', idleDeadlineMs: 3_600_000 } as MaintenanceJob]),
      /declare exactly one of idleDeadlineMs and deadlineClock/,
    );
  });

  it("rejects dueAtClock without deadlineClock and '24:00'", () => {
    assert.throws(
      () => validateRegistry([{ ...base, runWhen: 'idle', dueAtClock: '22:30' } as MaintenanceJob]),
      /dueAtClock requires deadlineClock/,
    );
    assert.throws(
      () => validateRegistry([{ ...base, runWhen: 'idle', dueAtClock: '24:00', deadlineClock: '06:00' } as MaintenanceJob]),
      /dueAtClock must be 'HH:MM' \(00:00-23:59\)/,
    );
  });

  it('rejects a clock-anchored job on the bot host (the existing pa-host-only check fires first)', () => {
    assert.throws(
      () => validateRegistry([{ ...base, host: 'bot', runWhen: 'idle', dueAtClock: '22:30', deadlineClock: '06:00' } as MaintenanceJob]),
      /runWhen 'idle' is supported on the pa host only/,
    );
  });
});
