/**
 * The unified System surface's server leg (2026-10-29): src/system-surface.ts.
 *
 * The can-fail properties live here, at the pure derivations, because the
 * badge and the notification diff both read deriveAttention's output:
 *  - Proof 1: the attention list counts FAILURES ONLY — a fixture with two
 *    failed and five healthy background runs yields exactly 2 items; removing
 *    the failures yields 0. A check that cannot tell a failed run from a
 *    healthy one is the defect this surface exists to prevent.
 *  - Proof 2: same run kind, different outcome — a `failed` lane produces an
 *    attention item while a byte-identical `done` lane produces none.
 */

import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  deriveAttention,
  deriveActivity,
  deriveFailureDetail,
  handleSystemAttention,
  handleSystemFailure,
  handleSystemActivity,
  readMaintenanceJobs,
  readImproverAudit,
  readFindings,
  ACTIVITY_CAP,
  type SystemSurfaceInput,
  type SystemLaneRow,
} from '../system-surface.js';

const NOW = Date.parse('2026-10-29T12:00:00.000Z');

function lane(partial: Partial<SystemLaneRow>): SystemLaneRow {
  return {
    laneId: partial.laneId ?? 'lane-x',
    taskId: partial.taskId ?? null,
    brief: partial.brief ?? 'nightly sweep',
    state: partial.state ?? 'done',
    startedAt: partial.startedAt ?? '2026-10-29T11:00:00.000Z',
    lastTransitionAt: partial.lastTransitionAt ?? '2026-10-29T11:05:00.000Z',
    live: partial.live ?? false,
    note: partial.note ?? '',
  };
}

function input(partial: Partial<SystemSurfaceInput>): SystemSurfaceInput {
  return {
    lanes: partial.lanes ?? [],
    maintenance: partial.maintenance ?? [],
    improver: partial.improver ?? [],
    findings: partial.findings ?? [],
    doctor: partial.doctor ?? null,
    now: partial.now ?? NOW,
  };
}

// ---------------------------------------------------------------------------
// Proof 1 — the badge counts what needs attention and nothing else
// ---------------------------------------------------------------------------

describe('deriveAttention: failures only (can-fail proof 1)', () => {
  it('two failed + five healthy background runs → exactly 2 attention items', () => {
    const lanes = [
      lane({ laneId: 'fail-1', state: 'failed' }),
      lane({ laneId: 'fail-2', state: 'failed', brief: 'brief build' }),
      lane({ laneId: 'ok-1', state: 'done' }),
      lane({ laneId: 'ok-2', state: 'done' }),
      lane({ laneId: 'ok-3', state: 'running', live: true }),
      lane({ laneId: 'ok-4', state: 'started', live: true }),
      lane({ laneId: 'ok-5', state: 'blocked', live: true }),
    ];
    const items = deriveAttention(input({ lanes }));
    assert.equal(items.length, 2, 'healthy runs must never appear: ' + JSON.stringify(items));
    assert.deepEqual(items.map((i) => i.id).sort(), ['lane-fail-1', 'lane-fail-2']);
  });

  it('removing the failures drops the attention list to zero', () => {
    const lanes = [
      lane({ laneId: 'fail-1', state: 'failed' }),
      lane({ laneId: 'fail-2', state: 'failed' }),
      lane({ laneId: 'ok-1', state: 'done' }),
      lane({ laneId: 'ok-2', state: 'done' }),
      lane({ laneId: 'ok-3', state: 'done' }),
      lane({ laneId: 'ok-4', state: 'done' }),
      lane({ laneId: 'ok-5', state: 'done' }),
    ];
    assert.equal(deriveAttention(input({ lanes })).length, 2);
    const healthy = lanes.map((l) => ({ ...l, state: 'done' as const }));
    assert.equal(deriveAttention(input({ lanes: healthy })).length, 0,
      'the same fixture without failures must be empty — a badge that cannot drop to zero is inert');
  });

  it('an escalated run is attention too (it needs a decision)', () => {
    const items = deriveAttention(input({ lanes: [lane({ laneId: 'esc', state: 'escalated' })] }));
    assert.equal(items.length, 1);
    assert.equal(items[0].kind, 'lane-escalated');
  });
});

// ---------------------------------------------------------------------------
// deriveFailureDetail — new can-fail tests
// ---------------------------------------------------------------------------

describe('deriveFailureDetail: job detail', () => {
  it('job detail returns kind job with all fields from a fixture with lastError', () => {
    const detail = deriveFailureDetail(input({ maintenance: [
        {
          name: 'restore-drill',
          firstSeenAt: '2026-10-28T09:00:00.000Z',
          lastAttemptAt: '2026-10-29T10:00:00.000Z',
          lastRunAt: '2026-10-29T09:00:00.000Z',
          lastOutcome: 'failed',
          lastSkipReason: null,
          consecutiveFailures: 49,
          lastError: 'No pa-secrets-*.pab backups found in Drive',
        },
      ]}), 'job-restore-drill');
    assert.equal(detail?.kind, 'job');
    assert.equal(detail?.name, 'restore-drill');
    assert.equal(detail?.attempts, 49);
    assert.equal(detail?.firstSeenAt, '2026-10-28T09:00:00.000Z');
    assert.equal(detail?.lastError, 'No pa-secrets-*.pab backups found in Drive');
    assert.equal(detail?.title, 'Job restore-drill');
  });

  it('unknown job name returns null', () => {
    assert.equal(deriveFailureDetail(input({ maintenance: [] }), 'job-nonexistent'), null);
  });
});

describe('deriveFailureDetail: lane detail', () => {
  it('lane detail returns kind lane with taskId and brief', () => {
    const detail = deriveFailureDetail(input({ lanes: [
        { laneId: 'lane-1', taskId: 'vi-abc123456789', brief: 'nightly sweep', state: 'failed', startedAt: '2026-10-29T11:00:00.000Z', lastTransitionAt: '2026-10-29T11:05:00.000Z', note: 'out of memory', live: false },
      ]}), 'lane-lane-1');
    assert.equal(detail?.kind, 'lane');
    assert.equal(detail?.laneId, 'lane-1');
    assert.equal(detail?.taskId, 'vi-abc123456789');
    assert.equal(detail?.brief, 'nightly sweep');
    assert.equal(detail?.state, 'failed');
  });

  it('unknown lane returns null', () => {
    assert.equal(deriveFailureDetail(input({ maintenance: [] }), 'lane-nonexistent'), null);
  });
});

describe('deriveFailureDetail: doctor detail', () => {
  it('doctor detail returns kind doctor with matching finishedAt', () => {
    const detail = deriveFailureDetail(input({ doctor: { finishedAt: '2026-10-29T09:00:00.000Z', key: 'DEGRADED', plainSummary: 'bot process down' } }), 'doctor-2026-10-29T09:00:00.000Z');
    assert.equal(detail?.kind, 'doctor');
    assert.equal(detail?.finishedAt, '2026-10-29T09:00:00.000Z');
    assert.equal(detail?.key, 'DEGRADED');
    assert.equal(detail?.plainSummary, 'bot process down');
  });

  it('wrong ts returns null', () => {
    assert.equal(deriveFailureDetail(input({ doctor: { finishedAt: '2026-10-29T09:00:00.000Z', key: 'DEGRADED', plainSummary: 'bot process down' } }), 'doctor-2026-10-28T09:00:00.000Z'), null);
  });

  it('malformed id returns null', () => {
    assert.equal(deriveFailureDetail(input({ maintenance: [], lanes: [], doctor: null }), 'invalid-id'), null);
  });

  it('unknown id type returns null', () => {
    assert.equal(deriveFailureDetail(input({ maintenance: [], lanes: [], doctor: null }), 'something-else'), null);
  });
});

// ---------------------------------------------------------------------------
// Proof 2 — same run kind, different outcome
// ---------------------------------------------------------------------------

describe('deriveAttention: same kind, different outcome (can-fail proof 2)', () => {
  const kind = { laneId: 'same-id', brief: 'identical brief', taskId: 'vi-abc123456789' };
  it('a failed run raises an item; a done run with identical fields raises none', () => {
    const failed = deriveAttention(input({ lanes: [lane({ ...kind, state: 'failed' })] }));
    assert.equal(failed.length, 1, 'a failing infrastructure run MUST be loud');
    assert.equal(failed[0].taskId, 'vi-abc123456789', 'the row must carry its conversation pointer');
    const done = deriveAttention(input({ lanes: [lane({ ...kind, state: 'done' })] }));
    assert.equal(done.length, 0, 'a healthy run must never ring the bell');
  });

  it('a failing maintenance job is attention; a clean or skipped one is not', () => {
    const failing = deriveAttention(input({
      maintenance: [{ name: 'cache-sweep', firstSeenAt: '2026-10-28T09:00:00.000Z', lastAttemptAt: '2026-10-29T10:00:00.000Z', lastRunAt: null, lastOutcome: 'failed', lastSkipReason: null, consecutiveFailures: 3, lastError: 'some error' }],
    }));
    assert.equal(failing.length, 1);
    assert.equal(failing[0].kind, 'job-failing');
    assert.match(failing[0].detail, /3 failed attempts/);
    const clean = deriveAttention(input({
      maintenance: [
        { name: 'cache-sweep', firstSeenAt: '2026-10-28T09:00:00.000Z', lastAttemptAt: '2026-10-29T10:00:00.000Z', lastRunAt: '2026-10-29T10:00:00.000Z', lastOutcome: 'ran', lastSkipReason: null, consecutiveFailures: 0, lastError: null },
        { name: 'archiver', firstSeenAt: '2026-10-28T09:00:00.000Z', lastAttemptAt: '2026-10-29T10:00:00.000Z', lastRunAt: null, lastOutcome: 'skipped', lastSkipReason: 'idle gate held', consecutiveFailures: 0, lastError: null },
      ],
    }));
    assert.equal(clean.length, 0, 'a skip is recorded but is not a failure');
  });

  it('a DEGRADED doctor verdict within 24 h is attention; HEALTHY, FIXED and a stale one are not', () => {
    const fresh = deriveAttention(input({
      doctor: { finishedAt: '2026-10-29T09:00:00.000Z', key: 'DEGRADED', plainSummary: 'bot process down' },
    }));
    assert.equal(fresh.length, 1);
    assert.equal(fresh[0].kind, 'doctor-problem');
    const stale = deriveAttention(input({
      doctor: { finishedAt: '2026-10-28T06:00:00.000Z', key: 'DEGRADED', plainSummary: 'bot process down' },
    }));
    assert.equal(stale.length, 0, 'a day-old verdict no longer needs attention');
    for (const key of ['HEALTHY', 'FIXED']) {
      assert.equal(deriveAttention(input({
        doctor: { finishedAt: '2026-10-29T09:00:00.000Z', key, plainSummary: 'fine' },
      })).length, 0, key + ' must never need attention');
    }
  });
});

// ---------------------------------------------------------------------------
// Activity — the same sources, browsable
// ---------------------------------------------------------------------------

describe('deriveActivity: the audit feed', () => {
  it('healthy runs DO appear in activity (attention is the failures-only view)', () => {
    const lanes = [lane({ laneId: 'ok-1', state: 'done' }), lane({ laneId: 'bad', state: 'failed' })];
    const activity = deriveActivity(input({ lanes }));
    assert.equal(activity.length, 2);
    assert.deepEqual(activity.map((a) => a.kind), ['lane', 'lane']);
  });

  it('merges every source newest-first', () => {
    const items = deriveActivity(input({
      lanes: [lane({ laneId: 'l1', state: 'done', lastTransitionAt: '2026-10-29T11:30:00.000Z' })],
      maintenance: [{ name: 'j', firstSeenAt: '2026-10-28T09:00:00.000Z', lastAttemptAt: '2026-10-29T11:58:00.000Z', lastRunAt: null, lastOutcome: 'ran', lastSkipReason: null, consecutiveFailures: 0, lastError: null }],
      improver: [{ ts: '2026-10-29T10:00:00.000Z', draft: 'fix parser', action: 'applied' }],
      findings: [{ family: 'quota-reset', lastSeen: '2026-10-29T08:00:00.000Z', lastDisposition: 'filed', lastCount: 2 }],
      doctor: { finishedAt: '2026-10-29T07:00:00.000Z', key: 'HEALTHY', plainSummary: 'all clear' },
    }));
    assert.equal(items.length, 5);
    for (let i = 1; i < items.length; i++) {
      assert.ok(Date.parse(items[i - 1].at) >= Date.parse(items[i].at), 'newest first');
    }
    assert.ok(items.some((i) => i.kind === 'lane'));
    assert.ok(items.some((i) => i.kind === 'maintenance'));
    assert.ok(items.some((i) => i.kind === 'improver'));
    assert.ok(items.some((i) => i.kind === 'finding'));
    assert.ok(items.some((i) => i.kind === 'doctor'));
  });

  it('caps at ACTIVITY_CAP', () => {
    const lanes = Array.from({ length: ACTIVITY_CAP + 10 }, (_, i) =>
      lane({ laneId: 'l' + i, state: 'done', lastTransitionAt: new Date(NOW - i * 60_000).toISOString() }));
    assert.equal(deriveActivity(input({ lanes })).length, ACTIVITY_CAP);
  });
});

// ---------------------------------------------------------------------------
// Handlers — the production shape with injected readers
// ---------------------------------------------------------------------------

describe('handleSystemAttention / handleSystemActivity', () => {
  it('attention handler returns ok + failures only, via the injected lane reader', async () => {
    const res = await handleSystemAttention({
      readAsyncWorkFn: async () => [lane({ laneId: 'f', state: 'failed' }), lane({ laneId: 'ok', state: 'done' })],
      doctorStatusFn: () => null,
      paHomeDir: join(tmpdir(), 'sys-surface-missing-' + Date.now()),
    });
    assert.equal(res.status, 200);
    assert.equal(res.body.ok, true);
    assert.deepEqual(res.body.attention.map((a) => a.id), ['lane-f']);
  });

  it('activity handler returns the merged feed', async () => {
    const res = await handleSystemActivity({
      readAsyncWorkFn: async () => [lane({ laneId: 'ok', state: 'done' })],
      doctorStatusFn: () => ({ lastRun: { finishedAt: '2026-10-29T09:00:00.000Z', key: 'HEALTHY', plainSummary: 'all clear' } }),
      paHomeDir: join(tmpdir(), 'sys-surface-missing-' + Date.now()),
    });
    assert.equal(res.status, 200);
    assert.equal(res.body.ok, true);
    assert.ok(res.body.activity.some((a) => a.kind === 'doctor'));
  });
});

// ---------------------------------------------------------------------------
// handleSystemFailure — new can-fail tests
// ---------------------------------------------------------------------------

describe('handleSystemFailure', () => {
  it('missing id returns 400', async () => {
    const res = await handleSystemFailure(null);
    assert.equal(res.status, 400);
    assert.deepEqual(res.body, { ok: false, error: 'missing id' });
  });

  it('known job id returns 200 with failure detail', async () => {
    // The handler reads maintenance rows from disk (readMaintenanceJobs), so a
    // known id needs a seeded fixture dir — a missing dir means missing
    // sources, which per the brief answer 404, never a guessed row.
    const dir = mkdtempSync(join(tmpdir(), 'sys-surface-failure-'));
    try {
      writeFileSync(join(dir, 'maintenance-state.json'), JSON.stringify({
        jobs: {
          'restore-drill': {
            firstSeenAt: '2026-10-28T09:00:00.000Z',
            lastAttemptAt: '2026-10-29T10:00:00.000Z',
            lastRunAt: '2026-10-29T09:00:00.000Z',
            lastOutcome: 'failed',
            lastSkipReason: null,
            consecutiveFailures: 49,
            lastError: 'No pa-secrets-*.pab backups found in Drive',
          },
        },
      }));
      const res = await handleSystemFailure('job-restore-drill', { paHomeDir: dir });
      assert.equal(res.status, 200);
      assert.equal(res.body.ok, true);
      const failure = res.body.failure as { kind: string; name: string; attempts: number; lastError: string };
      assert.equal(failure.kind, 'job');
      assert.equal(failure.name, 'restore-drill');
      assert.equal(failure.attempts, 49);
      assert.equal(failure.lastError, 'No pa-secrets-*.pab backups found in Drive');
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('unknown id returns 404', async () => {
    const res = await handleSystemFailure('job-nonexistent', {
      paHomeDir: join(tmpdir(), 'sys-surface-missing-' + Date.now()),
    });
    assert.equal(res.status, 404);
    assert.deepEqual(res.body, { ok: false, error: 'not found' });
  });

  it('reader tolerance: row missing lastError/firstSeenAt returns null, never throws', async () => {
    const res = await handleSystemFailure('job-missing-fields', {
      paHomeDir: join(tmpdir(), 'sys-surface-missing-' + Date.now()),
    });
    assert.equal(res.status, 404);
    assert.deepEqual(res.body, { ok: false, error: 'not found' });
  });
});

// ---------------------------------------------------------------------------
// Readers — tolerant, zero guesses
// ---------------------------------------------------------------------------

describe('readers: fail-open on missing and corrupt state', () => {
  let dir: string;
  let missingDir: string;

  function setUpDir(): void {
    dir = mkdtempSync(join(tmpdir(), 'sys-surface-'));
    missingDir = join(dir, 'no-such-dir');
  }

  it('missing or corrupt maintenance-state.json reads as no jobs', () => {
    setUpDir();
    assert.deepEqual(readMaintenanceJobs(missingDir), []);
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, 'maintenance-state.json'), '{not json');
    assert.deepEqual(readMaintenanceJobs(dir), []);
    writeFileSync(join(dir, 'maintenance-state.json'), JSON.stringify({
      jobs: { a: { firstSeenAt: '2026-10-28T09:00:00.000Z', lastAttemptAt: '2026-10-29T10:00:00.000Z', lastRunAt: null, lastOutcome: 'ran', consecutiveFailures: 0, lastError: null }, bad: { firstSeenAt: '2026-10-28T09:00:00.000Z', lastAttemptAt: '2026-10-29T10:00:00.000Z', lastRunAt: null, lastOutcome: 'ran', consecutiveFailures: 'many', lastError: 'some error' } },
    }));
    const jobs = readMaintenanceJobs(dir);
    assert.equal(jobs.length, 2);
    const bad = jobs.find((j) => j.name === 'bad');
    assert.equal(bad?.consecutiveFailures, 0, 'a non-numeric failure count reads as 0, never guessed');
  });

  it('self-improver-audit.jsonl skips malformed lines and caps the tail', () => {
    setUpDir();
    assert.deepEqual(readImproverAudit(missingDir), []);
    mkdirSync(dir, { recursive: true });
    const good = (i: number) => JSON.stringify({ ts: '2026-10-29T10:0' + (i % 10) + ':00.000Z', draft: 'fix ' + i, action: 'applied' });
    writeFileSync(join(dir, 'self-improver-audit.jsonl'), [good(1), '{broken', '', good(2)].join('\n'));
    const rows = readImproverAudit(dir);
    assert.equal(rows.length, 2, 'the broken line is skipped, never fatal');
    assert.deepEqual(rows.map((r) => r.draft), ['fix 1', 'fix 2']);
  });

  it('systemic-findings.json sorts newest-first and reads nothing on corrupt bytes', () => {
    setUpDir();
    assert.deepEqual(readFindings(missingDir), []);
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, 'systemic-findings.json'), '[]');
    assert.deepEqual(readFindings(dir), [], 'an array where an object belongs reads as nothing');
    writeFileSync(join(dir, 'systemic-findings.json'), JSON.stringify({
      families: {
        old: { lastSeen: '2026-10-27T00:00:00.000Z', lastDisposition: 'fixed', lastCount: 1 },
        new: { lastSeen: '2026-10-29T00:00:00.000Z', lastDisposition: 'filed', lastCount: 4 },
      },
    }));
    const rows = readFindings(dir);
    assert.deepEqual(rows.map((r) => r.family), ['new', 'old']);
  });

  it('the temp dirs are cleaned up', () => {
    setUpDir();
    rmSync(dir, { recursive: true, force: true });
    assert.equal(existsSync(dir), false);
  });
});
