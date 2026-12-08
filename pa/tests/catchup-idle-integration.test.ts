/**
 * Idle gate (phase 2, WP-B): integration tests driving the REAL catchup tick
 * (runCatchupTick) over REAL fixture skills, through the partition into the
 * dispatch point — marker-writing `cmd:` skills, a temp config with
 * `idle: { input_source: off }`, and the activity reader injected via
 * _setIdlePartitionDepsForTest. No test spawns PowerShell.
 *
 * Dynamic imports throughout (not static), same reason as catchup.test.ts:
 * the Blackboard singleton and catchupLoopLockPath() must not resolve PA_HOME
 * before createTempPaHome().
 */
import './test-env-guard.js';

import { describe, it, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { readFile, writeFile, mkdir } from 'fs/promises';
import { existsSync, readFileSync } from 'fs';
import { join } from 'path';
import { createTempPaHome, createTempConfig, createTempSkill, cleanup } from './helpers.js';
import { MAINTENANCE_JOBS } from '../src/lib/maintenance/registry.js';
import { writeLog } from '../src/logger.js';
import type { OperatorActivity } from '../src/lib/operator-activity.js';
import type { RunMeta } from '../src/types.js';

let dir: string;

/** Exit codes the tick's budget-abort path tried to exit with; afterEach
 *  asserts it stayed empty (see beforeEach). */
let exitCalls: number[];

/** A minimal but honestly-typed OperatorActivity for the injected reader. */
function opActivity(active: boolean, reason: string): OperatorActivity {
  return { active, reason, lastActiveMs: null, evaluatedAtMs: Date.now(), idleAfterMs: 1_800_000, readings: [] };
}

/** The activity verdict the injected reader returns; each case aims it. */
let activityVerdict: OperatorActivity;

const fwd = (p: string) => p.replace(/\\/g, '/');
const runnerPath = () => join(dir, 'marker-writer.cjs');
const markerPath = (name: string) => join(dir, 'markers', `${name}.txt`);
const readMarker = (name: string): string | null =>
  existsSync(markerPath(name)) ? readFileSync(markerPath(name), 'utf8') : null;

async function seedMarkerRunner(): Promise<void> {
  await mkdir(join(dir, 'markers'), { recursive: true });
  await writeFile(runnerPath(), [
    'const fs = require("fs");',
    'const [, , markerPath, name] = process.argv;',
    'fs.appendFileSync(markerPath, name + "\\n");',
  ].join('\n'), 'utf8');
}

/** An annual cron is always overdue for a never-run skill (the latest missed
 *  occurrence is last January 1) but its missedAt is months old, so any
 *  short-deadline DEFER fixture must use an hourly cron instead (missedAt is
 *  under an hour old). Default: annual, the plain "due now" fixture. */
async function seedSkill(name: string, extraFrontmatter: string[], cron = '0 0 1 1 *'): Promise<void> {
  await createTempSkill(dir, name, [
    '---',
    `cron: "${cron}"`,
    ...extraFrontmatter,
    `cmd: "node \\"${fwd(runnerPath())}\\" \\"${fwd(markerPath(name))}\\" ${name}"`,
    'timeout: 60',
    '---',
    `Fixture skill ${name}.`,
  ].join('\n'));
}

function successMeta(timestamp: string): RunMeta {
  return { worker: 'shell', status: 'success', exitCode: 0, duration: 10, timestamp };
}

async function waitFor<T>(probe: () => T | null, ms: number, what: string): Promise<T> {
  const deadline = Date.now() + ms;
  for (;;) {
    const v = probe();
    if (v !== null && v !== undefined) return v;
    if (Date.now() > deadline) throw new Error(`timed out after ${ms}ms waiting for ${what}`);
    await new Promise((r) => setTimeout(r, 100));
  }
}

describe('catchup x idle gate integration (phase 2, WP-B)', () => {
  beforeEach(async () => {
    dir = await createTempPaHome();
    await seedMarkerRunner();
    await createTempConfig(dir, [
      { name: 'claude', command: 'node', args: ['-e', '0'], check: 'node -e "0"' },
    ], {
      idle: { input_source: 'off' },
      // clobber-sentinel runs detectDrift against the REAL repo root (a repo
      // watchdog ignores PA_HOME by design) — on this shared working tree that
      // is 100+ sequential git spawns (~2 min measured 2026-09-25), which would
      // push every full-tick test past any sane wall-clock budget. It tests
      // nothing this file exercises; disable it via the sanctioned config knob.
      // end-of-day-commit is the registry's one runWhen:'idle' job, anchored to
      // the machine clock (dueAtClock 22:30 / deadlineClock 06:00, phase-3 C5)
      // and gated on the REAL operator-activity reader — the injected
      // activityFn below covers the SKILL partition only (scheduler.ts
      // idlePartitionDepsForTest), never the maintenance lane's opts.activityFn.
      // Leaving it enabled makes the envelope-count pin below vary with wall
      // clock: deferred (count 1) while the operator is active by day, released
      // via the idle branch (wrong envelope body) at night. Already had to be
      // re-pinned once for exactly this (0c242b6); disable it so the tests pin
      // the skill path hermetically.
      maintenance: {
        'clobber-sentinel': { enabled: false },
        'end-of-day-commit': { enabled: false },
        // Three more runWhen:'idle' registry jobs (model-router WP-RP16,
        // routing-policy WP-RP15) anchored to the machine clock + the REAL
        // activity reader — same class as end-of-day-commit above. Overdue at
        // night, they release in this tick and each announces its gated start
        // to the seeded hooks recipient, breaking the exactly-one-envelope pin
        // (2026-10-05 push gate: 4 !== 1 at ~2026-10-04 21:30Z). Disable so the pin
        // stays hermetic regardless of the hour this test runs at.
        'model-profile-research': { enabled: false },
        'model-profile-recalibrate': { enabled: false },
        'routing-policy-audit': { enabled: false },
        // AI-363 recurrence (2026-10-10): every runWhen:'idle' registry job
        // added after this list is written announces a second gated-start
        // envelope into the seeded recipient. promo-catalog-refresh (AI-432,
        // c1a5244) releases with gate 'idle' under input_source:off (the real
        // activity reader treats an off input source as operator-idle,
        // deterministically), so its "because the operator is idle" envelope
        // landed next to the skill's "its idle deadline passed" one (2 !== 1).
        // Same disable, same reason; disable any future idle registry job here.
        'promo-catalog-refresh': { enabled: false },
        // cli-model-catalog (AI-432 recurrence class, 2026-10-26): the daily
        // idle-gated catalog job releases under input_source:off exactly like
        // promo-catalog-refresh above, announcing a second gated-start
        // envelope next to the skill's (2 !== 1). Same disable, same reason.
        'cli-model-catalog': { enabled: false },
        // thread-brain-turns (2026-11-06 wave WP-2, AI-363 recurrence class): the
        // 15-min idle-gated trigger for the per-thread hidden brain turns. It
        // releases under input_source:off exactly like the two jobs above and
        // announces a second gated-start envelope next to the skill's (2 !== 1);
        // it also spawns the python pending-turn selector against the REAL PA_HOME
        // conversation archive, which no fixture here owns. Same disable, same reason.
        'thread-brain-turns': { enabled: false },
        // model-arrival-autopilot: a later runWhen:'idle' registry job, same class (2 !== 1 gated-start envelopes).
        'model-arrival-autopilot': { enabled: false },
        // flow-pullback (branch-merge-flow, 2026-12-07): the registry's newest runWhen:'idle' job,
        // same class (2 !== 1 at night on the Mac, 2026-12-07, in the release gate's first full run).
        // Same disable, same reason.
        'flow-pullback': { enabled: false },
        // Every registry job that waits for idle, listed by the registry itself, so that a job added
        // later can no longer leak a gated-start envelope into this pin.
        ...Object.fromEntries(MAINTENANCE_JOBS.filter((j) => j.runWhen === 'idle').map((j) => [j.name, { enabled: false }])),
      },
    });
    process.env.PA_IDLE_GATE = '1';
    // A budget abort in the real tick calls process.exit() (it exists to tear
    // down a wedged production run). Tests must survive it: inject the spy so
    // a wedge resolves the tick and fails assertions visibly instead of
    // killing the test child with exit 3 before TAP flushes (the "dark file"
    // failure mode). Bounded by PA_CATCHUP_BUDGET_MS below.
    const { _setExitForTest } = await import('../src/commands/catchup.js');
    exitCalls = [];
    _setExitForTest((code) => { exitCalls.push(code ?? 0); });
    process.env.PA_CATCHUP_BUDGET_MS = '120000';
    activityVerdict = opActivity(true, 'archive activity 5 min ago');
    const { _setIdlePartitionDepsForTest } = await import('../src/scheduler.js');
    _setIdlePartitionDepsForTest({
      activityFn: async () => activityVerdict,
    });
  });

  afterEach(async () => {
    const { _setIdlePartitionDepsForTest } = await import('../src/scheduler.js');
    _setIdlePartitionDepsForTest(null);
    const { _setExitForTest } = await import('../src/commands/catchup.js');
    assert.deepEqual(exitCalls, [], 'the tick must never hit its wall-clock budget in these tests');
    _setExitForTest(null);
    delete process.env.PA_IDLE_GATE;
    delete process.env.PA_CATCHUP_BUDGET_MS;
    await cleanup(dir);
  });

  it('a gated overdue skill is deferred while the operator is active: no marker, one deferral record', async () => {
    await seedSkill('gated-active', ['run_when: idle', 'idle_deadline_hours: 24'], '0 * * * *');
    const { runCatchupTick } = await import('../src/commands/catchup.js');
    await runCatchupTick(undefined);

    assert.equal(readMarker('gated-active'), null, 'a gated skill must not run while the operator is active');
    const { readSkillIdleRecord } = await import('../src/lib/idle-gate.js');
    const rec = await readSkillIdleRecord('gated-active');
    assert.ok(rec, 'exactly one deferral episode recorded');
    assert.equal(rec!.deferrals, 1);
    assert.equal(rec!.lastSuccessAt, null);
  });

  it('released at the deadline it runs, records lastRelease gate "deadline", and sends one envelope to a live hooks session', async () => {
    // Seed the registry with one live-arm hooks session (this process's pid,
    // a fresh cursor) so announceGatedStart has a recipient.
    const { writeBusRegistry, touchBusCursor } = await import('../src/lib/bus-queue.js');
    const recipient = 'claude@fixture-repo#1';
    await writeBusRegistry({
      [recipient]: { capabilities: ['hooks'], pid: process.pid, createdAt: new Date().toISOString() },
    } as any);
    await touchBusCursor(recipient as any, 'seed', process.pid);

    // Last success 8 h ago under an hourly cron → due (first occurrence after
    // the success) 7 h ago; a 0.1 h deadline is long past (a never-run fixture
    // would defer on its first tick by design, C6).
    const lastRunTs = new Date(Date.now() - 8 * 3_600_000).toISOString();
    await seedSkill('gated-deadline', ['run_when: idle', 'idle_deadline_hours: 0.1'], '0 * * * *');
    await writeLog('gated-deadline', 'seeded success', successMeta(lastRunTs));

    const { runCatchupTick } = await import('../src/commands/catchup.js');
    await runCatchupTick(undefined);

    await waitFor(() => readMarker('gated-deadline'), 15_000, 'the released skill to actually run');
    const { readSkillIdleRecord } = await import('../src/lib/idle-gate.js');
    const rec = await readSkillIdleRecord('gated-deadline');
    assert.ok(rec?.lastRelease, 'the dispatch point must record the release');
    assert.equal(rec!.lastRelease!.gate, 'deadline');
    assert.equal(rec!.lastRelease!.dueAt !== rec!.deadlineAt, true, 'due and deadline are distinct instants');

    // The announce is fire-and-forget (void), so poll the recipient's queue
    // file until the envelope appears.
    // bus-queue's sanitizeForPath replaces ONLY ':' with '+' — '@' and '#'
    // stay literal in the queue filename.
    const queueFile = join(dir, 'queues', 'claude@fixture-repo#1.jsonl');
    const raw = await waitFor(
      () => (existsSync(queueFile) && readFileSync(queueFile, 'utf8').includes('[pa idle gate]')
        ? readFileSync(queueFile, 'utf8')
        : null),
      5_000,
      'the gated-start envelope to reach the live hooks session',
    );
    // Parse the JSONL envelope — the body is JSON-escaped in the file, so
    // substring asserts must run on the PARSED body, not the raw text.
    const envelopes = String(raw).trim().split('\n')
      .map((l) => JSON.parse(l) as { body: string })
      .filter((env) => String(env.body).includes('[pa idle gate]'));
    // Exactly one gated start announces to the one recipient: the released
    // skill. (The registry's end-of-day-commit job is disabled in beforeEach —
    // it is clock-anchored and reads the REAL activity reader, so its release
    // reason and count would vary with the hour this test runs at.)
    assert.equal(envelopes.length, 1, 'exactly one envelope: the released skill gated start');
    const skillEnv = envelopes.find((env) => env.body.includes('Skill "gated-deadline" started at'));
    assert.ok(skillEnv, 'the skill gated-start envelope arrived');
    assert.ok(skillEnv!.body.includes('its idle deadline passed'), skillEnv!.body);
  });

  it('an ungated skill runs exactly as before with the gate on', async () => {
    await seedSkill('plain-ungated', []);
    const { runCatchupTick } = await import('../src/commands/catchup.js');
    await runCatchupTick(undefined);
    await waitFor(() => readMarker('plain-ungated'), 15_000, 'the ungated skill to run');
    const { skillIdleRecordPath } = await import('../src/lib/idle-gate.js');
    assert.equal(existsSync(skillIdleRecordPath('plain-ungated')), false, 'no idle-gate record for an ungated skill');
  });

  it("the 'idle-gate' phase appears only when a gated skill is overdue", async () => {
    const { runCatchupTick } = await import('../src/commands/catchup.js');

    // An empty topic: the C19 pin — the phase sequence is EXACTLY the pre-gate one.
    const emptyPhases: string[] = [];
    await runCatchupTick('cigi-empty-topic', { dispatchOnly: true, onProgress: (p) => emptyPhases.push(p) });
    assert.deepEqual(emptyPhases, ['lock-acquired', 'overdue-scan', 'dispatch-loop']);

    // A gated overdue skill in the default topic stamps the phase.
    await seedSkill('phase-skill', ['run_when: idle', 'idle_deadline_hours: 24'], '0 * * * *');
    const phases: string[] = [];
    await runCatchupTick(undefined, { dispatchOnly: true, onProgress: (p) => phases.push(p) });
    assert.ok(phases.includes('idle-gate'), `expected 'idle-gate' in ${JSON.stringify(phases)}`);
    // Relative order, not a hardcoded index: a full (non-dispatchOnly) tick
    // also stamps the 'maintenance' phase before the default lane's work.
    assert.ok(
      phases.indexOf('idle-gate') === phases.indexOf('overdue-scan') + 1
      && phases.indexOf('idle-gate') < phases.indexOf('dispatch-loop'),
      `the phase is stamped after overdue-scan, before the dispatch loop — got ${JSON.stringify(phases)}`,
    );
    assert.equal(readMarker('phase-skill'), null, 'the active operator defers the skill');
  });

  it('with PA_IDLE_GATE=0 a gated skill runs on schedule', async () => {
    process.env.PA_IDLE_GATE = '0';
    await seedSkill('gated-off-skill', ['run_when: idle', 'idle_deadline_hours: 24']);
    const { runCatchupTick } = await import('../src/commands/catchup.js');
    await runCatchupTick(undefined);
    await waitFor(() => readMarker('gated-off-skill'), 15_000, 'the gated skill to run with the gate off');
    const { readSkillIdleRecord } = await import('../src/lib/idle-gate.js');
    assert.equal(await readSkillIdleRecord('gated-off-skill'), null, 'gate off: no record is written');
  });
});
