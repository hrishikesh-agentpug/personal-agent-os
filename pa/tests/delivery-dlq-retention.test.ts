import './test-env-guard.js';
import { describe, it, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { mkdir, readFile, readdir, writeFile, rm } from 'fs/promises';
import { existsSync } from 'fs';
import { join } from 'path';
import { createTempPaHome, cleanup } from './helpers.js';
import {
  deliveryDlqRetentionJob,
  archiveQuarantinedDlqEntries,
  dlqArchiveDir,
  DELIVERY_DLQ_ARCHIVE_AGE_MS,
} from '../src/lib/maintenance/jobs/delivery-dlq-retention.js';
import { deliveryDlqPath } from '../src/lib/delivery-dlq.js';
import { MAINTENANCE_JOBS, findJob } from '../src/lib/maintenance/registry.js';

const DAY_MS = 24 * 60 * 60 * 1000;
const NOW = Date.now();

function ctx(): { now: number; everyMs: number } {
  return { now: NOW, everyMs: DAY_MS };
}

function hoursAgo(h: number): string {
  return new Date(NOW - h * 3_600_000).toISOString();
}

function dlqLine(opts: {
  ts: string;
  quarantined?: boolean;
  attempts?: number;
  subject?: string;
  body?: string;
  destination?: string;
  ref_id?: string;
  reason?: string;
  q_id?: string;
}): string {
  const entry: Record<string, unknown> = {
    q_id: opts.q_id ?? `d-${'a'.repeat(12)}`,
    ts: opts.ts,
    destination: opts.destination ?? 'pwa:default',
    subject: opts.subject ?? 'test subject',
    body: opts.body ?? 'test body',
    ref_id: opts.ref_id ?? `r-${'b'.repeat(12)}`,
    reason: opts.reason ?? 'send-failed',
    skill: 'test-skill',
    attempts: opts.attempts ?? 5,
  };
  if (opts.quarantined !== undefined) {
    entry.quarantined = opts.quarantined;
  }
  return JSON.stringify(entry);
}

let dir: string;

beforeEach(async () => {
  dir = await createTempPaHome();
});

afterEach(async () => {
  await cleanup(dir);
});

describe('delivery-dlq-retention', () => {
  it('declares per AI-100: pa host, daily, destructive+shedding, one fail-closed 30d archive target', () => {
    const job = findJob('delivery-dlq-retention');
    assert.ok(job, 'job must be registered in MAINTENANCE_JOBS');
    assert.equal(job!.host, 'pa');
    assert.equal(job!.everyMs, DAY_MS);
    assert.equal(job!.destructive, true);
    assert.equal(job!.shedWhenDegraded, true);
    assert.equal(job!.targets.length, 1);
    const t = job!.targets[0];
    assert.equal(t.resolve(), deliveryDlqPath(), 'resolve() reads PA_HOME at run time');
    assert.equal(t.action, 'archive');
    assert.equal(t.ownership, 'pa-owned');
    assert.equal(t.maxAgeMs, 30 * DAY_MS);
    assert.ok(t.note, 'per-line selection must be declared in the target note');
    // The match is fail-closed: lock/tmp/.bak siblings never match.
    assert.ok(t.match.test('delivery-dlq.jsonl'));
    assert.equal(t.match.test('delivery-dlq.jsonl.lock'), false);
    assert.equal(t.match.test('delivery-dlq.jsonl.tmp'), false);
    assert.equal(t.match.test('delivery-dlq.jsonl.bak'), false);
    assert.equal(t.match.test('delivery-dlq-2026-09.jsonl'), false, 'archive-month siblings never match');
    assert.equal(t.match.test('delivery-dlq-REPORT.md'), false);
  });

  it('aged quarantined entries are archived to ~/.pa/archive/delivery-dlq-<YYYY-MM>.jsonl and removed from the live file', async () => {
    const dlqFile = deliveryDlqPath();
    await mkdir(join(dir, 'voice-inbox'), { recursive: true });
    await mkdir(join(dir, 'archive'), { recursive: true });

    const agedQ1 = dlqLine({ ts: hoursAgo(40 * 24), quarantined: true });
    const agedQ2 = dlqLine({ ts: hoursAgo(35 * 24), quarantined: true });
    await writeFile(dlqFile, [agedQ1, agedQ2].join('\n') + '\n', 'utf8');

    const res = await archiveQuarantinedDlqEntries({ now: NOW });
    assert.equal(res.archived, 2, 'both aged quarantined entries moved');
    assert.equal(res.kept, 0, 'no entries left in the live file');

    // Archive file grouped by YYYY-MM of the entry ts.
    const month1 = new Date(NOW - 40 * DAY_MS).toISOString().slice(0, 7); // e.g. "2025-09"
    const month2 = new Date(NOW - 35 * DAY_MS).toISOString().slice(0, 7);
    // Both entries are ~40d and ~35d old — if NOW crosses a month boundary they
    // may land in different month files. Check at least one archive file exists.
    const archiveDir = dlqArchiveDir();
    const archiveNames = (await readdir(archiveDir)).filter((n) => n.startsWith('delivery-dlq-') && n.endsWith('.jsonl'));
    assert.ok(archiveNames.length >= 1, 'at least one month archive file was created');
    const archiveContent = await readFile(join(archiveDir, archiveNames[0]), 'utf8');
    const archivedLines = archiveContent.trim().split('\n').filter((l) => l.trim());
    assert.equal(archivedLines.length, archiveNames.length === 1 ? 2 : 1, 'archive file(s) contain the aged entries');
    assert.ok(archiveContent.includes(agedQ1), 'aged entry 1 present in archive');
    assert.ok(archiveContent.includes(agedQ2) || archiveNames.length > 1, 'aged entry 2 present in some archive file');

    // Live file is rewritten atomically — survivors only (here, empty).
    const after = await readFile(dlqFile, 'utf8');
    assert.equal(after, '', 'live file is empty after all entries archived');
    assert.equal(existsSync(join(dir, 'voice-inbox', 'delivery-dlq.jsonl.lock')), false, 'no lock file left behind');
    assert.equal(existsSync(join(dir, 'voice-inbox', 'delivery-dlq.jsonl.tmp')), false, 'no tmp file left behind');
  });

  it('recent quarantined entries are kept in the live file (not archived)', async () => {
    const dlqFile = deliveryDlqPath();
    await mkdir(join(dir, 'voice-inbox'), { recursive: true });

    const recentQ = dlqLine({ ts: hoursAgo(5 * 24), quarantined: true });
    await writeFile(dlqFile, recentQ + '\n', 'utf8');

    const res = await archiveQuarantinedDlqEntries({ now: NOW });
    assert.equal(res.archived, 0, 'no entries archived (recent)');
    assert.equal(res.kept, 1, 'recent quarantined entry kept in live file');

    const after = await readFile(dlqFile, 'utf8');
    assert.ok(after.includes(recentQ), 'recent quarantined entry survives verbatim');
  });

  it('non-quarantined entries are NEVER touched, even when aged past 30 days', async () => {
    const dlqFile = deliveryDlqPath();
    await mkdir(join(dir, 'voice-inbox'), { recursive: true });
    await mkdir(join(dir, 'archive'), { recursive: true });

    const agedNonQ = dlqLine({ ts: hoursAgo(45 * 24), quarantined: false });
    await writeFile(dlqFile, agedNonQ + '\n', 'utf8');

    const res = await archiveQuarantinedDlqEntries({ now: NOW });
    assert.equal(res.archived, 0, 'non-quarantined entry NOT archived (flag mismatch)');
    assert.equal(res.kept, 1, 'non-quarantined entry kept in live file');

    const after = await readFile(dlqFile, 'utf8');
    assert.ok(after.includes(agedNonQ), 'aged non-quarantined entry survives in the live file');
    // No archive files should exist.
    const archiveDir = dlqArchiveDir();
    const archiveNames = await readdir(archiveDir);
    assert.equal(archiveNames.filter((n) => n.startsWith('delivery-dlq-')).length, 0, 'no archive files created');
  });

  it('malformed lines survive verbatim in the live file', async () => {
    const dlqFile = deliveryDlqPath();
    await mkdir(join(dir, 'voice-inbox'), { recursive: true });
    await mkdir(join(dir, 'archive'), { recursive: true });

    const agedQ = dlqLine({ ts: hoursAgo(40 * 24), quarantined: true });
    const notJson = 'this is not json';
    const jsonButInvalid = JSON.stringify({ foo: 'bar' }); // missing required fields
    const jsonButBadTs = JSON.stringify({
      ts: 'not-a-date',
      destination: 'x', subject: 'x', body: 'x', ref_id: 'x', reason: 'x',
      quarantined: true,
    });
    await writeFile(dlqFile, [agedQ, notJson, jsonButInvalid, jsonButBadTs].join('\n') + '\n', 'utf8');

    const res = await archiveQuarantinedDlqEntries({ now: NOW });
    assert.equal(res.archived, 1, 'only the well-formed aged quarantined entry archived');
    assert.equal(res.malformed, 3, 'three malformed lines survived');

    const after = await readFile(dlqFile, 'utf8');
    assert.ok(after.includes(notJson), 'not-json line survives verbatim');
    assert.ok(after.includes(jsonButInvalid), 'json-but-invalid line survives verbatim');
    assert.ok(after.includes(jsonButBadTs), 'json-but-bad-ts line survives verbatim');
    assert.equal(after.includes(agedQ), false, 'aged quarantined entry removed from live file');
  });

  it('can-fail: flag mismatch (quarantined absent) => zero movement even when entry is aged', async () => {
    const dlqFile = deliveryDlqPath();
    await mkdir(join(dir, 'voice-inbox'), { recursive: true });
    await mkdir(join(dir, 'archive'), { recursive: true });

    // Entry with no `quarantined` field at all — aged past 30 days.
    const entryNoFlag = dlqLine({ ts: hoursAgo(60 * 24), quarantined: undefined });
    const entryFalseFlag = dlqLine({ ts: hoursAgo(60 * 24), quarantined: false });
    await writeFile(dlqFile, [entryNoFlag, entryFalseFlag].join('\n') + '\n', 'utf8');

    const res = await archiveQuarantinedDlqEntries({ now: NOW });
    assert.equal(res.archived, 0, 'flag mismatch => zero archived');
    assert.equal(res.kept, 2, 'both entries kept (flag mismatched)');

    const after = await readFile(dlqFile, 'utf8');
    assert.ok(after.includes(entryNoFlag), 'entry with no quarantined field survives');
    assert.ok(after.includes(entryFalseFlag), 'entry with quarantined:false survives');
    const archiveDir = dlqArchiveDir();
    const archiveNames = await readdir(archiveDir);
    assert.equal(archiveNames.filter((n) => n.startsWith('delivery-dlq-')).length, 0, 'zero archive files');
  });

  it('is a no-op when the DLQ file does not exist', async () => {
    const res = await archiveQuarantinedDlqEntries({ now: NOW });
    assert.equal(res.archived, 0);
    assert.equal(res.kept, 0);
    assert.equal(res.malformed, 0);
  });

  it('mixed entries: aged quarantined archived, recent quarantined + non-quarantined + malformed all kept', async () => {
    const dlqFile = deliveryDlqPath();
    await mkdir(join(dir, 'voice-inbox'), { recursive: true });
    await mkdir(join(dir, 'archive'), { recursive: true });

    const agedQ = dlqLine({ ts: hoursAgo(40 * 24), quarantined: true });
    const recentQ = dlqLine({ ts: hoursAgo(5 * 24), quarantined: true });
    const agedNonQ = dlqLine({ ts: hoursAgo(40 * 24), quarantined: false });
    const malformed = 'corrupt line';
    await writeFile(dlqFile, [agedQ, recentQ, agedNonQ, malformed].join('\n') + '\n', 'utf8');

    const res = await archiveQuarantinedDlqEntries({ now: NOW });
    assert.equal(res.archived, 1, 'only the aged quarantined entry archived');
    assert.equal(res.kept, 3, '3 entries kept (recent Q + aged non-Q + malformed)');
    assert.equal(res.malformed, 1, '1 malformed line counted');

    const after = await readFile(dlqFile, 'utf8');
    assert.ok(after.includes(recentQ), 'recent quarantined kept');
    assert.ok(after.includes(agedNonQ), 'aged non-quarantined kept');
    assert.ok(after.includes(malformed), 'malformed kept');
    assert.equal(after.includes(agedQ), false, 'aged quarantined removed from live file');

    // Archive file has the aged entry.
    const archiveDir = dlqArchiveDir();
    const archiveFiles = (await readdir(archiveDir)).filter((n) => n.startsWith('delivery-dlq-') && n.endsWith('.jsonl'));
    assert.equal(archiveFiles.length, 1, 'exactly one archive file');
    const archiveContent = await readFile(join(archiveDir, archiveFiles[0]), 'utf8');
    assert.ok(archiveContent.includes(agedQ), 'aged quarantined entry in archive file');
    assert.equal(archiveContent.includes(recentQ), false, 'recent quarantined NOT in archive');
  });

  it('run() returns touched=archived count with detail', async () => {
    const dlqFile = deliveryDlqPath();
    await mkdir(join(dir, 'voice-inbox'), { recursive: true });
    await mkdir(join(dir, 'archive'), { recursive: true });

    const agedQ1 = dlqLine({ ts: hoursAgo(40 * 24), quarantined: true });
    const agedQ2 = dlqLine({ ts: hoursAgo(50 * 24), quarantined: true });
    const recentQ = dlqLine({ ts: hoursAgo(5 * 24), quarantined: true });
    await writeFile(dlqFile, [agedQ1, agedQ2, recentQ].join('\n') + '\n', 'utf8');

    const res = await deliveryDlqRetentionJob.run(ctx());
    assert.equal(res.touched, 2, 'touched = archived count');
    assert.ok(res.detail, 'detail is populated');
    assert.equal((res.detail as { archived: number }).archived, 2);
  });
});
