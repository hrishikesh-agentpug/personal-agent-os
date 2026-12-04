/**
 * Idle-gate surfaces (phase 2 WP-D): `pa list` deferred note, `pa status`
 * idle-gate line, `pa maintenance status` job fields + idle-gated-skills
 * section, `pa maintenance list` gate line.
 *
 * Mirrors idle-gate.test.ts's harness: test-env-guard first, temp PA_HOME via
 * createTempPaHome, records seeded through the gate module's own writers (the
 * real producers), console.log captured per call. The suite preload sets
 * PA_IDLE_GATE='0', so every gated rendering test sets '1' in beforeEach and
 * the off-rendering case sets '0' itself.
 */
import './test-env-guard.js';
import { describe, it, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { join } from 'path';
import { createTempPaHome, createTempSkill, cleanup } from './helpers.js';
import { recordSkillDeferral } from '../src/lib/idle-gate.js';
import { writeLog } from '../src/logger.js';
import { MAINTENANCE_JOBS } from '../src/lib/maintenance/registry.js';
import { updateJobState } from '../src/lib/maintenance/state.js';
import type { MaintenanceJob } from '../src/lib/maintenance/types.js';
import type { RunMeta } from '../src/types.js';

let dir: string;

function successMeta(timestamp: string): RunMeta {
  return { worker: 'test', status: 'success', exitCode: 0, duration: 12, timestamp };
}

async function seedSkill(name: string, extraFrontmatter: string[] = []): Promise<void> {
  await createTempSkill(dir, name, [
    '---',
    'cron: "0 * * * *"',
    ...extraFrontmatter,
    `cmd: "node -e 0"`,
    'timeout: 60',
    '---',
    `Fixture skill ${name}.`,
  ].join('\n'));
}

async function capture(lines: (args: unknown[]) => void, fn: () => Promise<void>): Promise<string[]> {
  const out: string[] = [];
  const originalLog = console.log;
  console.log = (...args: unknown[]) => { lines(args); out.push(args.map((a) => String(a ?? '')).join(' ')); };
  try {
    await fn();
  } finally {
    console.log = originalLog;
  }
  return out;
}

/** Inject a fake gated pa job into the static registry table for the duration
 *  of `fn` (readonly is compile-time only; the table has no runWhen job yet,
 *  and the status line must be able to SHOW one). */
async function withInjectedJob(job: MaintenanceJob, fn: () => Promise<void>): Promise<void> {
  const arr = MAINTENANCE_JOBS as unknown as MaintenanceJob[];
  arr.push(job);
  try {
    await fn();
  } finally {
    const idx = arr.indexOf(job);
    if (idx >= 0) arr.splice(idx, 1);
  }
}

function makeJob(overrides: Partial<MaintenanceJob> & { name: string }): MaintenanceJob {
  return {
    host: 'pa',
    everyMs: 60_000,
    description: 'test gated job',
    destructive: false,
    shedWhenDegraded: true,
    targets: [],
    run: async () => ({ touched: 0 }),
    ...overrides,
  };
}

beforeEach(async () => {
  dir = await createTempPaHome();
  process.env.PA_IDLE_GATE = '1';
});

afterEach(async () => {
  delete process.env.PA_IDLE_GATE;
  await cleanup(dir);
});

describe('idle surfaces (phase 2 WP-D)', () => {
  it('pa list appends the deferred note for an open episode and nothing for an ungated skill', async () => {
    await seedSkill('gated-skill', ['run_when: idle']);
    await seedSkill('plain-skill');
    const now = Date.now();
    await recordSkillDeferral('gated-skill', {
      lastSuccessAt: null,
      dueAtMs: now - 5 * 60_000,
      deadlineAtMs: now + 6 * 3_600_000,
      reason: 'operator active',
      now,
    });

    const { listCommand } = await import('../src/commands/list.js');
    const out = await capture(() => {}, listCommand);
    const text = out.join('\n');

    const gatedRow = out.find((l) => l.startsWith('gated-skill')) ?? '';
    assert.match(gatedRow, /\[idle-gated; deferred since .*; runs by .*\]/, `gated row: ${gatedRow}`);
    const plainRow = out.find((l) => l.startsWith('plain-skill')) ?? '';
    assert.ok(!plainRow.includes('idle-gated'), `ungated row must be unchanged: ${plainRow}`);
    assert.match(text, /gated-skill/);
  });

  it('pa list does not show a stale deferral after a newer success', async () => {
    await seedSkill('stale-gated', ['run_when: idle']);
    const now = Date.now();
    // Open episode recorded under lastSuccessAt null …
    await recordSkillDeferral('stale-gated', {
      lastSuccessAt: null,
      dueAtMs: now - 10 * 60_000,
      deadlineAtMs: now + 6 * 3_600_000,
      reason: 'operator active',
      now,
    });
    // … then a manual success newer than the record's episode key.
    await writeLog('stale-gated', 'manual success', successMeta(new Date(now - 60_000).toISOString()));

    const { listCommand } = await import('../src/commands/list.js');
    const out = await capture(() => {}, listCommand);
    const row = out.find((l) => l.startsWith('stale-gated')) ?? '';
    assert.ok(row.includes('[idle-gated'), `gated row must still be marked: ${row}`);
    assert.ok(!row.includes('deferred since'), `a stale deferral must not render as deferred: ${row}`);
  });

  it('idleGateStatusText counts gated skills and jobs and names the deferred ones; returns off when disabled', async () => {
    await seedSkill('def-skill', ['run_when: idle']);
    await seedSkill('quiet-skill', ['run_when: idle']);
    const now = Date.now();
    await recordSkillDeferral('def-skill', {
      lastSuccessAt: null,
      dueAtMs: now - 5 * 60_000,
      deadlineAtMs: now + 6 * 3_600_000,
      reason: 'operator active',
      now,
    });
    const fakeJob = makeJob({ name: 'fake-gated-job', runWhen: 'idle' });
    // Derive the gated-job count from the registry instead of hardcoding it:
    // a hardcoded number byte-matches old revisions after any registry
    // add/remove, which the push drift gate reads as a reverted path
    // (2026-10-30, false positive vs 741e0bd).
    const realIdleJobs = (MAINTENANCE_JOBS as unknown as MaintenanceJob[]).filter(
      (j) => j.runWhen === 'idle',
    ).length;

    const { idleGateStatusText } = await import('../src/commands/status.js');
    await withInjectedJob(fakeJob, async () => {
      await updateJobState('fake-gated-job', (prev) => ({ ...prev, idleDeferredSince: new Date(now).toISOString() }));
      const text = await idleGateStatusText();
      assert.equal(
        text,
        `2 skill(s), ${realIdleJobs + 1} job(s) gated; deferred now: def-skill, fake-gated-job`,
      );
    });

    process.env.PA_IDLE_GATE = '0';
    assert.equal(await idleGateStatusText(), 'off (PA_IDLE_GATE=0)');
  });

  it('pa maintenance status prints idle-deferred since and last run gate for a job row', async () => {
    const now = Date.now();
    await updateJobState('bus-prune', (prev) => ({
      ...prev,
      idleDeferredSince: new Date(now - 2 * 60_000).toISOString(),
      lastRunGate: 'idle',
    }));

    const { maintenanceCommand } = await import('../src/commands/maintenance.js');
    const out = await capture(() => {}, async () => { await maintenanceCommand(['status']); });
    const text = out.join('\n');

    assert.match(text, /idle-deferred since: \d{4}-\d{2}-\d{2}T.* \(.*ago\)/);
    assert.match(text, /last run gate: idle/);
  });

  it('pa maintenance status prints the idle-gated skills section with the exact lines; nothing when no skill is gated', async () => {
    const { maintenanceCommand } = await import('../src/commands/maintenance.js');

    // No gated skill: the section prints nothing.
    let out = await capture(() => {}, async () => { await maintenanceCommand(['status']); });
    assert.ok(!out.join('\n').includes('--- idle-gated skills ---'));

    // A gated skill with an open episode prints the exact lines.
    await seedSkill('alpha', ['run_when: idle']);
    await seedSkill('beta', ['run_when: idle']);
    const now = Date.now();
    const firstDeferredAt = new Date(now - 30 * 60_000).toISOString();
    await recordSkillDeferral('beta', {
      lastSuccessAt: null,
      dueAtMs: now - 20 * 60_000,
      deadlineAtMs: now + 6 * 3_600_000,
      reason: 'operator dispatch in flight (topic-x)',
      now,
    });
    // Backdate firstDeferredAt to a fixed value for the exact-line assertion.
    const recPath = join(dir, 'logs', 'beta', 'idle-gate.json');
    const { readFile, writeFile } = await import('fs/promises');
    const rec = JSON.parse(await readFile(recPath, 'utf8'));
    rec.firstDeferredAt = firstDeferredAt;
    await writeFile(recPath, JSON.stringify(rec, null, 2), 'utf8');

    out = await capture(() => {}, async () => { await maintenanceCommand(['status']); });
    const text = out.join('\n');
    const idx = text.indexOf('--- idle-gated skills ---');
    assert.ok(idx >= 0, 'section header must print when a skill is gated');
    const section = text.slice(idx);
    // Sorted by name; alpha is gated but has no record, so it prints 'not deferred'.
    const alphaIdx = section.indexOf('alpha  [skill]');
    const betaIdx = section.indexOf('beta  [skill]');
    assert.ok(alphaIdx >= 0 && betaIdx > alphaIdx, `skills print sorted by name: ${section}`);
    const alphaBlock = section.slice(alphaIdx, betaIdx);
    assert.match(alphaBlock, /not deferred/);
    assert.match(alphaBlock, /last release: never/);
    assert.match(section, /beta  \[skill\]/);
    assert.match(
      section,
      new RegExp(`deferred since: ${firstDeferredAt.replace(/[.*+?^${}()|[\\]\\\\]/g, '\\$&')} \\(\\d+m ago\\) — reason: operator dispatch in flight \\(topic-x\\)`),
    );
    assert.match(section, /runs by: \d{4}-\d{2}-\d{2}T/);
    assert.match(section, /last release: never/);
    assert.match(section, /record: .*idle-gate\.json/);
  });

  it('formatJobGateLine renders the resolved deadline and null for an ungated job', async () => {
    const { formatJobGateLine } = await import('../src/commands/maintenance.js');
    const { resolveIdleConfig } = await import('../src/lib/idle-gate.js');
    const cfg = resolveIdleConfig(undefined);
    assert.equal(formatJobGateLine({ runWhen: undefined }, cfg), null);
    assert.equal(formatJobGateLine({ runWhen: 'always' }, cfg), null);
    assert.equal(formatJobGateLine({ runWhen: 'idle' }, cfg), '  runWhen: idle (deadline 6h)');
    assert.equal(formatJobGateLine({ runWhen: 'idle', idleDeadlineMs: 30 * 60_000 }, cfg), '  runWhen: idle (deadline 30m)');
  });
});
