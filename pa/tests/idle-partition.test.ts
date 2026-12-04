/**
 * Idle gate (phase 2, WP-B): unit tests for partitionOverdueByIdle and
 * skillIdleDueAtMs in src/scheduler.ts against the REAL gate core in
 * src/lib/idle-gate.ts (the deferral/release records are written through the
 * real writer, so the producer/consumer seam is exercised, not re-mocked).
 *
 * Every case sets PA_IDLE_GATE='1' in beforeEach (the suite preload pins '0')
 * and deletes it in afterEach, and injects its activity reader — no test here
 * spawns the PowerShell input probe. PA_HOME is a temp dir, so the record
 * files land in the temp logs dir.
 *
 * Dynamic imports throughout (not static), same reason as catchup.test.ts:
 * PA_HOME-dependent module state must not resolve before createTempPaHome().
 */
import './test-env-guard.js';

import { describe, it, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'fs/promises';
import { join } from 'path';
import { createTempPaHome, cleanup } from './helpers.js';
import { flushLog } from '../src/lib/log.js';
import type { OverdueSkill, IdlePartitionDeps } from '../src/scheduler.js';
import type { OperatorActivity } from '../src/lib/operator-activity.js';
import type { Skill, RunMeta, SkillFrontmatter } from '../src/types.js';

let dir: string;

/** A minimal but honestly-typed OperatorActivity for injected readers. */
function opActivity(active: boolean, reason: string): OperatorActivity {
  return { active, reason, lastActiveMs: null, evaluatedAtMs: Date.now(), idleAfterMs: 1_800_000, readings: [] };
}

function fixtureSkill(name: string, over: Partial<SkillFrontmatter>): Skill {
  return {
    name,
    path: join(dir, 'skills', name, 'skill.md'),
    frontmatter: { cron: '0 * * * *', ...over } as SkillFrontmatter,
    prompt: '',
  };
}

function fixtureEntry(
  name: string,
  over: Partial<SkillFrontmatter>,
  lastRun: RunMeta | null = null,
  missedAt: Date = new Date(Date.now() - 30 * 60_000),
): OverdueSkill {
  return { skill: fixtureSkill(name, over), lastRun, missedAt };
}

function successMeta(timestamp: string): RunMeta {
  return { worker: 'shell', status: 'success', exitCode: 0, duration: 10, timestamp };
}

/** A dependency set whose activity/notify readers fail the test if the
 *  partition reads them when it must not. Config IS read before the deadline
 *  branch (step 2), so it resolves to the spec defaults here. */
function neverReadDeps(): IdlePartitionDeps {
  return {
    enabled: true,
    loadIdleConfigFn: async () => ({ idleAfterMs: 1_800_000, deadlineMs: 21_600_000, inputSource: 'off' }),
    activityFn: async () => { throw new Error('activityFn must not be read'); },
    notifyFn: async () => { throw new Error('notifyFn must not be called'); },
  };
}

/** For the no-gated-entry pass-through, where NOTHING may be read at all. */
function nothingReadDeps(): IdlePartitionDeps {
  return {
    enabled: true,
    loadIdleConfigFn: async () => { throw new Error('loadIdleConfigFn must not be read'); },
    activityFn: async () => { throw new Error('activityFn must not be read'); },
    notifyFn: async () => { throw new Error('notifyFn must not be called'); },
  };
}

interface AppLogEntry { level?: string; message?: string; [k: string]: unknown }

async function readAppLog(): Promise<AppLogEntry[]> {
  await flushLog();
  const raw = await readFile(join(dir, 'app.log.jsonl'), 'utf8').catch(() => '');
  return raw.split('\n').filter((l) => l.trim().length > 0).map((l) => {
    try { return JSON.parse(l) as AppLogEntry; } catch { return {} as AppLogEntry; }
  });
}

describe('partitionOverdueByIdle (phase-2 idle gate, skill consumer)', () => {
  beforeEach(async () => {
    dir = await createTempPaHome();
    process.env.PA_IDLE_GATE = '1';
  });

  afterEach(async () => {
    const { _setIdlePartitionDepsForTest } = await import('../src/scheduler.js');
    _setIdlePartitionDepsForTest(null);
    delete process.env.PA_IDLE_GATE;
    await cleanup(dir);
  });

  it('no gated entry: the input comes back unchanged and no config, record or activity is read', async () => {
    const { partitionOverdueByIdle } = await import('../src/scheduler.js');
    const overdue = [fixtureEntry('plain-skill', {}), fixtureEntry('other-skill', { cost_tier: 'anytime' })];
    const result = await partitionOverdueByIdle(overdue, new Date(), nothingReadDeps());
    assert.equal(result.runnable, overdue, 'the same array must come back unchanged');
    assert.equal(result.released.size, 0);
    assert.equal(result.deferred.length, 0);
  });

  it('PA_IDLE_GATE=0: a gated entry passes through ungated', async () => {
    const { partitionOverdueByIdle } = await import('../src/scheduler.js');
    process.env.PA_IDLE_GATE = '0';
    const overdue = [fixtureEntry('gated-off', { run_when: 'idle', idle_deadline_hours: 0.1 })];
    const result = await partitionOverdueByIdle(overdue, new Date(), {});
    assert.equal(result.runnable, overdue);
    assert.equal(result.released.size, 0);
    assert.equal(result.deferred.length, 0);
    // And no deferral record was written for it.
    const { readSkillIdleRecord } = await import('../src/lib/idle-gate.js');
    assert.equal(await readSkillIdleRecord('gated-off'), null);
  });

  it('a gated skill past its deadline is released "deadline" without an activity read', async () => {
    const { partitionOverdueByIdle } = await import('../src/scheduler.js');
    const lastRunTs = new Date(Date.now() - 8 * 3_600_000).toISOString();
    const overdue = [fixtureEntry('deadline-skill', { run_when: 'idle', idle_deadline_hours: 0.1 }, successMeta(lastRunTs))];
    const result = await partitionOverdueByIdle(overdue, new Date(), neverReadDeps());
    assert.equal(result.deferred.length, 0);
    const release = result.released.get('deadline-skill');
    assert.ok(release, 'the gated skill must be released');
    assert.equal(release!.gate, 'deadline');
    assert.equal(release!.repeat, false);
    assert.equal(release!.reason, 'idle deadline reached');
    assert.equal(release!.lastSuccessAt, lastRunTs);
    assert.equal(release!.holds.length, 0, 'no holds declared and no cwd → []');
    assert.equal(result.runnable.length, 1);
  });

  it('a gated skill before its deadline is deferred while active and writes a deferral record', async () => {
    const { partitionOverdueByIdle } = await import('../src/scheduler.js');
    const missedAt = new Date(Date.now() - 30 * 60_000);
    const overdue = [fixtureEntry('active-defer', { run_when: 'idle', idle_deadline_hours: 24 }, null, missedAt)];
    const result = await partitionOverdueByIdle(overdue, new Date(), {
      enabled: true,
      activityFn: async () => opActivity(true, 'archive activity 5 min ago'),
    });
    assert.equal(result.runnable.length, 0);
    assert.equal(result.deferred.length, 1);
    assert.equal(result.deferred[0].entry.skill.name, 'active-defer');
    assert.equal(result.deferred[0].reason, 'archive activity 5 min ago');

    // The record is written by the REAL gate-core writer.
    const { readSkillIdleRecord } = await import('../src/lib/idle-gate.js');
    const rec = await readSkillIdleRecord('active-defer');
    assert.ok(rec, 'a deferral record must exist');
    assert.equal(rec!.deferrals, 1);
    assert.equal(rec!.lastSuccessAt, null);
    assert.equal(rec!.lastReason, 'archive activity 5 min ago');
    assert.equal(rec!.dueAt, missedAt.toISOString(), 'never-run skill anchors on its first deferral due time');
    assert.ok(rec!.firstDeferredAt, 'firstDeferredAt must be set');
  });

  it('a gated skill is released "idle" when activity reads idle', async () => {
    const { partitionOverdueByIdle } = await import('../src/scheduler.js');
    const overdue = [fixtureEntry('idle-release', { run_when: 'idle', idle_deadline_hours: 24 }, null, new Date(Date.now() - 30 * 60_000))];
    const result = await partitionOverdueByIdle(overdue, new Date(), {
      enabled: true,
      activityFn: async () => opActivity(false, 'idle: no operator activity in the last 30 min'),
    });
    assert.equal(result.deferred.length, 0);
    const release = result.released.get('idle-release');
    assert.ok(release);
    assert.equal(release!.gate, 'idle');
    assert.equal(release!.repeat, false);
    assert.equal(release!.reason, 'idle: no operator activity in the last 30 min');
    assert.equal(result.runnable.length, 1);
    // No deferral episode must be left open by an idle release.
    const { readSkillIdleRecord } = await import('../src/lib/idle-gate.js');
    assert.equal(await readSkillIdleRecord('idle-release'), null);
  });

  it('activity is read once for several pending gated skills', async () => {
    const { partitionOverdueByIdle } = await import('../src/scheduler.js');
    const overdue = [
      fixtureEntry('pending-a', { run_when: 'idle', idle_deadline_hours: 24 }, null, new Date(Date.now() - 30 * 60_000)),
      fixtureEntry('pending-b', { run_when: 'idle', idle_deadline_hours: 24 }, null, new Date(Date.now() - 20 * 60_000)),
      fixtureEntry('ungated-c', {}, null, new Date(Date.now() - 10 * 60_000)),
    ];
    let reads = 0;
    const result = await partitionOverdueByIdle(overdue, new Date(), {
      enabled: true,
      activityFn: async () => { reads++; return opActivity(true, 'operator active'); },
    });
    assert.equal(reads, 1, 'ONE activity read per partition pass');
    assert.equal(result.deferred.length, 2);
    assert.deepEqual(result.runnable.map((o) => o.skill.name), ['ungated-c']);
  });

  it('a throwing activity reader defers with a reason starting "unknown:"', async () => {
    const { partitionOverdueByIdle } = await import('../src/scheduler.js');
    const overdue = [fixtureEntry('throwing-read', { run_when: 'idle', idle_deadline_hours: 24 }, null, new Date(Date.now() - 30 * 60_000))];
    const result = await partitionOverdueByIdle(overdue, new Date(), {
      enabled: true,
      activityFn: async () => { throw new Error('probe exploded'); },
    });
    assert.equal(result.runnable.length, 0, 'unknown activity defers — never runs');
    assert.equal(result.deferred.length, 1);
    assert.ok(result.deferred[0].reason.startsWith('unknown:'), `reason must start "unknown:", got: ${result.deferred[0].reason}`);
  });

  it('skillIdleDueAtMs anchors on the first occurrence after the last success', async () => {
    const { skillIdleDueAtMs, partitionOverdueByIdle } = await import('../src/scheduler.js');
    // Exactly on an hour boundary so the next hourly occurrence is exactly +1 h.
    const lastRunTs = Math.floor(Date.now() / 3_600_000) * 3_600_000 - 8 * 3_600_000;
    const lastRun = successMeta(new Date(lastRunTs).toISOString());
    const dueMs = skillIdleDueAtMs('0 * * * *', lastRun, new Date(0));
    assert.equal(dueMs, lastRunTs + 3_600_000, 'the anchor is the first cron occurrence after the success, not the latest missed one');

    // Partition-level witness (C6): anchoring on the latest missedAt (≤ 1 h
    // old for an hourly cron) would defer; the correct anchor is 7 h old and
    // passes the 0.1 h deadline. dueAtMs on the release proves the anchor.
    const overdue = [fixtureEntry('anchor-skill', { run_when: 'idle', idle_deadline_hours: 0.1 }, lastRun)];
    const result = await partitionOverdueByIdle(overdue, new Date(), neverReadDeps());
    const release = result.released.get('anchor-skill');
    assert.ok(release, 'an 8h-old success under a 6-minute deadline must release at deadline');
    assert.equal(release!.gate, 'deadline');
    assert.equal(release!.dueAtMs, lastRunTs + 3_600_000, 'released dueAtMs must be the correct anchor');
  });

  it('a skill already released for this due time is released again with repeat true and no activity read', async () => {
    const { skillIdleDueAtMs, partitionOverdueByIdle } = await import('../src/scheduler.js');
    const gate = await import('../src/lib/idle-gate.js');
    const lastRunTs = new Date(Date.now() - 8 * 3_600_000).toISOString();
    const lastRun = successMeta(lastRunTs);
    const dueAtMs = skillIdleDueAtMs('0 * * * *', lastRun, new Date(0));
    // Seed the release the catchup dispatch point would have written on an
    // earlier tick, for the SAME due time and success (C24's shape).
    await gate.recordSkillRelease('repeat-skill', {
      lastSuccessAt: lastRunTs, dueAtMs, deadlineAtMs: dueAtMs + 24 * 3_600_000,
      gate: 'idle', now: Date.now() - 60_000,
    });
    const overdue = [fixtureEntry('repeat-skill', { run_when: 'idle', idle_deadline_hours: 24 }, lastRun)];
    const result = await partitionOverdueByIdle(overdue, new Date(), neverReadDeps());
    const release = result.released.get('repeat-skill');
    assert.ok(release, 'a released skill must stay released for this due time');
    assert.equal(release!.repeat, true, 'the second release is a repeat (no new envelope)');
    assert.equal(release!.gate, 'idle');
    assert.equal(release!.reason, 'already released for this due time');
  });

  it('a never-run gated skill keeps the due time its first deferral recorded', async () => {
    const { partitionOverdueByIdle } = await import('../src/scheduler.js');
    const gate = await import('../src/lib/idle-gate.js');
    const nowMs = Date.now();
    const recordedDueMs = nowMs - 7 * 60_000;
    // Seed the shape the first deferral wrote (lastSuccessAt: null — C6's
    // never-run episode): dueAt 7 minutes ago under a minutely cron.
    await gate.recordSkillDeferral('neverrun-skill', {
      lastSuccessAt: null, dueAtMs: recordedDueMs,
      deadlineAtMs: recordedDueMs + 0.1 * 3_600_000, reason: 'operator active', now: nowMs - 8 * 60_000,
    });
    // Minutely cron, never run: the latest missedAt is under a minute old, so
    // anchoring there (the KNOWN-BAD behavior) defers forever.
    const overdue = [fixtureEntry('neverrun-skill', { run_when: 'idle', idle_deadline_hours: 0.1 }, null, new Date(nowMs - 30_000))];
    const result = await partitionOverdueByIdle(overdue, new Date(nowMs), neverReadDeps());
    const release = result.released.get('neverrun-skill');
    assert.ok(release, 'the recorded dueAt (7 min old) must pass the 6-minute deadline');
    assert.equal(release!.gate, 'deadline');
    assert.equal(release!.dueAtMs, recordedDueMs, 'the due time is the one the first deferral recorded');
  });

  it('an unexpected throw inside the partition passes every entry through and logs an error', async () => {
    const { partitionOverdueByIdle } = await import('../src/scheduler.js');
    const overdue = [fixtureEntry('boom-skill', { run_when: 'idle', idle_deadline_hours: 24 })];
    const result = await partitionOverdueByIdle(overdue, new Date(), {
      enabled: true,
      loadIdleConfigFn: async () => { throw new Error('config exploded'); },
    });
    assert.equal(result.runnable, overdue, 'a throw releases every skill ungated this tick (nothing starves)');
    assert.equal(result.released.size, 0);
    assert.equal(result.deferred.length, 0);
    const entries = await readAppLog();
    assert.ok(
      entries.some((e) => e.message === 'idle partition failed; gated skills run ungated this tick' && e.level === 'error'),
      `the temp app.log.jsonl must carry the error line, got: ${JSON.stringify(entries.map((e) => e.message))}`,
    );
  });

  it('starvation backstop: an episode older than deadline + 1 h is released "deadline" and pages once', async () => {
    const { partitionOverdueByIdle } = await import('../src/scheduler.js');
    const gate = await import('../src/lib/idle-gate.js');
    // `now` is a boundary+10min instant in the past, so the skill's next hourly
    // occurrence after its last success falls exactly 10 minutes before `now`.
    const h = Math.floor(Date.now() / 3_600_000) * 3_600_000;
    const nowMs = (Date.now() - h >= 600_000 ? h + 600_000 : h + 3_600_000 + 600_000);
    const dueAtMs = nowMs - 600_000;
    const lastRunTs = new Date(dueAtMs - 3_600_000).toISOString();
    // Seed the record a cron edit leaves behind: same lastSuccessAt, episode
    // opened 8 h ago (deadline 6 h + 1 h slack = 7 h → the backstop fires).
    await gate.recordSkillDeferral('starved-skill', {
      lastSuccessAt: lastRunTs, dueAtMs,
      deadlineAtMs: dueAtMs + 6 * 3_600_000, reason: 'operator active', now: nowMs - 8 * 3_600_000,
    });
    const pages: Array<{ subject: string; body: string; opts: any }> = [];
    const overdue = [fixtureEntry('starved-skill', { run_when: 'idle' }, successMeta(lastRunTs), new Date(dueAtMs))];
    const result = await partitionOverdueByIdle(overdue, new Date(nowMs), {
      enabled: true,
      activityFn: async () => opActivity(true, 'operator active'),
      notifyFn: async (subject, body, opts) => { pages.push({ subject, body, opts }); return {}; },
    });
    const release = result.released.get('starved-skill');
    assert.ok(release, 'the backstop must release the skill');
    assert.equal(release!.gate, 'deadline');
    assert.equal(release!.reason, 'starvation backstop');
    assert.equal(release!.repeat, false);
    assert.equal(result.deferred.length, 0);
    const rec = await gate.readSkillIdleRecord('starved-skill');
    assert.equal(rec!.deferrals, 2, 'the pass still records its deferral before the backstop');
    assert.equal(pages.length, 1, 'exactly one page');
    assert.equal(pages[0].subject, 'Idle-gated skill deferred too long: starved-skill');
    assert.ok(pages[0].body.includes('deferred for operator activity'), pages[0].body);
    assert.equal(pages[0].opts.dedupKey, 'skill-idle-starved-starved-skill');
    assert.equal(pages[0].opts.severity, 'warn');
    const entries = await readAppLog();
    assert.ok(
      entries.some((e) => e.message === 'starved-skill: idle deferral exceeded its deadline — released by backstop'),
      'the backstop warn line must be logged',
    );
  });

  it('entry order is preserved and ungated entries are untouched', async () => {
    const { partitionOverdueByIdle } = await import('../src/scheduler.js');
    const overdue = [
      fixtureEntry('a-ungated', {}, null, new Date(Date.now() - 40 * 60_000)),
      fixtureEntry('b-gated-pending', { run_when: 'idle', idle_deadline_hours: 24 }, null, new Date(Date.now() - 30 * 60_000)),
      fixtureEntry('c-ungated', {}, null, new Date(Date.now() - 20 * 60_000)),
      fixtureEntry('d-gated-deadline', { run_when: 'idle', idle_deadline_hours: 0.1 }, successMeta(new Date(Date.now() - 8 * 3_600_000).toISOString())),
    ];
    const result = await partitionOverdueByIdle(overdue, new Date(), {
      enabled: true,
      activityFn: async () => opActivity(true, 'operator active'),
    });
    assert.deepEqual(result.runnable.map((o) => o.skill.name), ['a-ungated', 'c-ungated', 'd-gated-deadline']);
    assert.deepEqual(result.deferred.map((d) => d.entry.skill.name), ['b-gated-pending']);
    // Ungated entries are the SAME objects, untouched.
    assert.equal(result.runnable[0], overdue[0]);
    assert.equal(result.runnable[1], overdue[2]);
  });
});
