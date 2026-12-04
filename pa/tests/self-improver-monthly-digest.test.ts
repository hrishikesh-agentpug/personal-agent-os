/**
 * AI-430 (2026-10-10) — tests for the `self-improver-monthly-digest` job.
 *
 * Covers the brief's pinned test list:
 *  (a) month-roll detection — state says 2026-10, now 2026-11 ⇒ fire; same
 *      month ⇒ skip (the can-fail proof breaks the month compare in the job
 *      source and re-runs this file — see the build report);
 *  (b) digest text composition from a fixture audit.jsonl (applied / rollback /
 *      validation-failed counts render; an empty month renders the honest
 *      nothing-changed line);
 *  (d) state-after-delivery — a failed delivery writes NO state (retry next
 *      tick); a corrupt state file skips the month and pages.
 */
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, readFile, writeFile } from 'fs/promises';
import { existsSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';

// This suite pins the configured offset its clock points were chosen against
// (+05:30): the src reads PA_TZ_OFFSET_MINUTES at call time, so both sides
// must agree. node --test gives each file its own process — nothing to restore.
process.env.PA_TZ_OFFSET_MINUTES = '330';

import {
  composeDigest,
  istMonthKey,
  monthWindowUtcMs,
  previousMonthKey,
  readDigestState,
  runMonthlyDigestTick,
  summarizeRecords,
  type MonthlyDigestDeps,
} from '../src/lib/maintenance/jobs/self-improver-monthly-digest.js';
import type { AuditRecord } from '../src/lib/improvement-audit.js';

async function tempHome(): Promise<string> {
  return mkdtemp(join(tmpdir(), 'ai430-digest-'));
}

function rec(partial: Partial<AuditRecord>): AuditRecord {
  return {
    ts: '2026-10-15T10:00:00.000Z',
    draft: 'some-draft',
    source_type: 'failure',
    action: 'applied-fix',
    risk_flags: [],
    reason: 'test',
    ...partial,
  } as AuditRecord;
}

/** A fixture audit trail for October 2026 (the local window the Nov tick reads). */
const FIXTURE_RECORDS: AuditRecord[] = [
  rec({ draft: 'daily-brief-tone', target_skill: 'daily-mail-brief', action: 'applied-fix' }),
  rec({ draft: 'daily-brief-layout', target_skill: 'daily-mail-brief', action: 'applied-fix' }),
  rec({ draft: 'catchup-lane', target_skill: undefined, action: 'applied-fix' }),
  rec({
    draft: 'lane-watchdog-fix', target_kind: 'subsystem', target_skill: 'bot-reliability',
    action: 'applied-code-fix', commit_hash: 'ABCDEF1234567890', risk_flags: ['shared-tree'],
  }),
  rec({
    draft: 'registry-trim', target_kind: 'maintenance-job', target_skill: 'quota-poll',
    action: 'applied-code-fix', commit_hash: '0123456789abcdef',
  }),
  rec({ draft: 'over-eager-fix', action: 'rolled-back', revert_commit_hash: 'ABCDEF1234567890' }),
  rec({ draft: 'fix-a', action: 'validation-failed' }),
  rec({ draft: 'fix-b', action: 'validation-failed' }),
  // Outside the October window — must never render.
  rec({ ts: '2026-09-30T17:00:00.000Z', draft: 'september-record', action: 'applied-fix' }),
  rec({ ts: '2026-11-02T10:00:00.000Z', draft: 'november-record', action: 'applied-fix' }),
];

function writeAuditFixture(ph: string, records: AuditRecord[]): Promise<void> {
  return writeFile(join(ph, 'self-improver-audit.jsonl'), records.map((r) => JSON.stringify(r)).join('\n') + '\n', 'utf8');
}

/** Nov 5 2026 — month key 2026-11 at the pinned offset, so the digest window is October. */
const NOW_NOV = Date.parse('2026-11-05T05:00:00.000Z');
const NOW_OCT = Date.parse('2026-10-05T05:00:00.000Z');

interface Harness {
  ph: string;
  deliveries: Array<{ subject: string; body: string; destination: unknown }>;
  pages: string[];
  deps: MonthlyDigestDeps;
}

async function harness(opts: { state?: object; records?: AuditRecord[] } = {}): Promise<Harness> {
  const ph = await tempHome();
  if (opts.state !== undefined) {
    await writeFile(join(ph, 'self-improver-monthly-digest.json'), JSON.stringify(opts.state), 'utf8');
  }
  await writeAuditFixture(ph, opts.records ?? FIXTURE_RECORDS);
  const h: Harness = { ph, deliveries: [], pages: [], deps: {} };
  h.deps = {
    paHomeFn: () => ph,
    deliverFn: async (input) => {
      h.deliveries.push({ subject: input.subject, body: input.body, destination: input.destination });
      return { delivered: true, reason: 'sent', channel: 'pwa', requestedChannel: 'pwa' };
    },
    notifyFn: async (subject) => {
      h.pages.push(subject);
      return { sent: true, suppressed: false, reason: 'sent' };
    },
  };
  return h;
}

describe('self-improver-monthly-digest (AI-430)', () => {
  it('month keys roll in the configured offset and the window is the previous month', () => {
    assert.equal(istMonthKey(NOW_NOV), '2026-11');
    // 05:00Z on Nov 5 is 10:30 local (+05:30 pinned) — same day; 2026-01-01T00:30Z is 06:00 local.
    assert.equal(istMonthKey(Date.parse('2026-01-01T00:30:00.000Z')), '2026-01');
    // 2025-12-31T19:00:00Z is 2026-01-01 00:30 local (+05:30 pinned) — next month.
    assert.equal(istMonthKey(Date.parse('2025-12-31T19:00:00.000Z')), '2026-01');
    assert.equal(previousMonthKey('2026-11'), '2026-10');
    assert.equal(previousMonthKey('2026-01'), '2025-12');
    const { startMs, endMs } = monthWindowUtcMs('2026-10');
    assert.equal(startMs, Date.parse('2026-09-30T18:30:00.000Z'));
    assert.equal(endMs, Date.parse('2026-10-31T18:30:00.000Z'));
  });

  it('(a) month roll: state says 2026-10, now is 2026-11 ⇒ fires once, delivers, writes state AFTER delivery', async () => {
    const h = await harness({ state: { version: 1, lastFiredMonth: '2026-10' } });
    const result = await runMonthlyDigestTick({ now: NOW_NOV, everyMs: 1 }, h.deps);
    assert.equal(result.touched, 1);
    assert.equal(h.deliveries.length, 1);
    // The one-thread destination: the self-improver topic keys, not a generic alert topic.
    assert.deepEqual((h.deliveries[0].destination as any)?.topicKeys, {
      chatKey: 'PA_SELF_IMPROVER_CHAT_ID',
      threadKey: 'PA_SELF_IMPROVER_THREAD_ID',
    });
    assert.match(h.deliveries[0].subject, /October 2026/);
    const raw = await readFile(join(h.ph, 'self-improver-monthly-digest.json'), 'utf8');
    const state = JSON.parse(raw);
    assert.equal(state.version, 1);
    assert.equal(state.lastFiredMonth, '2026-11');
    assert.equal(state.lastDigestMonth, '2026-10');
  });

  it('(a) same month ⇒ skip, no delivery (the can-fail target)', async () => {
    const h = await harness({ state: { version: 1, lastFiredMonth: '2026-11' } });
    const result = await runMonthlyDigestTick({ now: NOW_NOV, everyMs: 1 }, h.deps);
    assert.equal(result.touched, 0);
    assert.equal(h.deliveries.length, 0);
  });

  it('no state file (first ever run) ⇒ fires and mints the state', async () => {
    const h = await harness({ state: undefined });
    const result = await runMonthlyDigestTick({ now: NOW_NOV, everyMs: 1 }, h.deps);
    assert.equal(result.touched, 1);
    assert.equal(h.deliveries.length, 1);
    const { state } = await readDigestState(h.ph);
    assert.equal(state?.lastFiredMonth, '2026-11');
  });

  it('corrupt state ⇒ skips the month, pages, never delivers', async () => {
    const ph = await tempHome();
    await writeFile(join(ph, 'self-improver-monthly-digest.json'), '{not json at all', 'utf8');
    await writeAuditFixture(ph, FIXTURE_RECORDS);
    const h: Harness = { ph, deliveries: [], pages: [], deps: {} };
    h.deps = {
      paHomeFn: () => ph,
      deliverFn: async (input) => {
        h.deliveries.push({ subject: input.subject, body: input.body, destination: input.destination });
        return { delivered: true, reason: 'sent', channel: 'pwa', requestedChannel: 'pwa' };
      },
      notifyFn: async (subject) => {
        h.pages.push(subject);
        return { sent: true, suppressed: false, reason: 'sent' };
      },
    };
    const result = await runMonthlyDigestTick({ now: NOW_NOV, everyMs: 1 }, h.deps);
    assert.equal(result.touched, 0);
    assert.equal(h.deliveries.length, 0);
    assert.equal(h.pages.length, 1);
  });

  it('state-after-delivery: a FAILED delivery writes no state (retries next tick)', async () => {
    const ph = await tempHome();
    await writeAuditFixture(ph, FIXTURE_RECORDS);
    const h: Harness = { ph, deliveries: [], pages: [], deps: {} };
    h.deps = {
      paHomeFn: () => ph,
      deliverFn: async () => {
        h.deliveries.push({ subject: '', body: '', destination: undefined });
        return { delivered: false, reason: 'send-failed', channel: 'telegram', requestedChannel: 'telegram' };
      },
      notifyFn: async (subject) => {
        h.pages.push(subject);
        return { sent: true, suppressed: false, reason: 'sent' };
      },
    };
    const result = await runMonthlyDigestTick({ now: NOW_NOV, everyMs: 1 }, h.deps);
    assert.equal(result.touched, 0);
    assert.equal(h.deliveries.length, 1);
    assert.equal(existsSync(join(h.ph, 'self-improver-monthly-digest.json')), false);
    // A retry in the SAME month is possible precisely because no state was written.
    await runMonthlyDigestTick({ now: NOW_NOV + 3_600_000, everyMs: 1 }, h.deps);
    assert.equal(h.deliveries.length, 2);
  });

  it('(b) digest text composes from the fixture audit trail: counts, families, commits', () => {
    const { startMs, endMs } = monthWindowUtcMs('2026-10');
    const inWindow = FIXTURE_RECORDS.filter((r) => {
      const ts = Date.parse(r.ts);
      return ts >= startMs && ts < endMs;
    });
    const summary = summarizeRecords(inWindow);
    assert.equal(summary.appliedFixes, 3);
    assert.equal(summary.codeFixes, 2);
    assert.equal(summary.rollbacks, 1);
    assert.equal(summary.validationFailed, 2);
    assert.deepEqual(summary.riskFlags, ['shared-tree']);
    assert.equal(summary.topFamilies[0].name, 'daily-mail-brief');
    assert.equal(summary.topFamilies[0].count, 2);
    assert.deepEqual(summary.commits, ['abcdef1', '0123456']);

    const { subject, body } = composeDigest(summary, 'October 2026');
    assert.match(subject, /October 2026/);
    assert.match(body, /applied 5 self-fixes in October 2026/);
    assert.match(body, /2 of them were code changes \(commits abcdef1, 0123456\)/);
    assert.match(body, /3 were skill prompt and behavior updates/);
    assert.match(body, /2 more were tried and rejected by their validation checks/);
    assert.match(body, /1 fix was rolled back/);
    assert.match(body, /Most-touched areas: daily-mail-brief \(2\)/);
    assert.match(body, /Nothing needs you unless a regression shows/);
    // Plain language: no jsonl action vocabulary, no raw ids other than short commits.
    assert.doesNotMatch(body, /applied-code-fix|validation-failed|rolled-back/);
  });

  it('singular counts render grammatical card text (AI-430 verify pass)', () => {
    const one = composeDigest(summarizeRecords([
      rec({ draft: 'r', target_skill: 'daily-mail-brief', action: 'applied-code-fix', commit_hash: 'abc1234def' }),
    ]), 'October 2026');
    assert.match(one.body, /1 of them was a code change \(commits abc1234\); 0 were skill prompt and behavior updates\./);
    const mixed = composeDigest(summarizeRecords([
      rec({ draft: 'r', target_skill: 'daily-mail-brief', action: 'applied-code-fix', commit_hash: 'abc1234def' }),
      rec({ draft: 't', target_skill: 'daily-mail-brief', action: 'applied-fix' }),
    ]), 'October 2026');
    assert.match(mixed.body, /1 of them was a code change \(commits abc1234\); 1 was a skill prompt and behavior update\./);
  });

  it('(b) empty month renders the honest nothing-changed line', () => {
    const summary = summarizeRecords([]);
    const { subject, body } = composeDigest(summary, 'October 2026');
    assert.match(body, /Nothing changed last month \(October 2026\)/);
    assert.match(body, /no self-changes/);
    assert.match(body, /Nothing needs you/);
    assert.doesNotMatch(body, /applied 0/);
  });

  it('readAuditWindow keeps only in-window records and skips malformed lines', async () => {
    const ph = await tempHome();
    const good = JSON.stringify(rec({ draft: 'in-window' }));
    await writeFile(
      join(ph, 'self-improver-audit.jsonl'),
      `${good}\n{broken json\n${JSON.stringify(rec({ ts: '2026-11-20T10:00:00.000Z', draft: 'out-of-window' }))}\n`,
      'utf8',
    );
    const { startMs, endMs } = monthWindowUtcMs('2026-10');
    const { readAuditWindow } = await import('../src/lib/maintenance/jobs/self-improver-monthly-digest.js');
    const rows = await readAuditWindow(ph, startMs, endMs);
    assert.equal(rows.length, 1);
    assert.equal(rows[0].draft, 'in-window');
  });
});
