import { describe, it, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { rmSync, mkdirSync, writeFileSync } from 'fs';
import { join } from 'path';
import { createTempPaHome, cleanup } from './helpers.js';
import { runDictationAppProfileReview, dictationAppProfileReviewJob } from '../src/lib/maintenance/jobs/dictation-app-profile-review.js';
import { dictationRoot, dictationDir, dictationRecordPath } from '../src/lib/dictation-records.js';
import { DICTATION_APP_PROFILES } from '../src/lib/dictation-cleanup.js';

describe('dictation-app-profile-review job (WP-JOB, 2026-11-06)', () => {
  let tempHome: string;
  let root: string;

  beforeEach(async () => {
    tempHome = await createTempPaHome();
    root = dictationRoot();
    mkdirSync(root, { recursive: true });
  });

  afterEach(async () => {
    await cleanup(tempHome);
    rmSync(tempHome, { force: true, recursive: true });
  });

  const DAY = 24 * 60 * 60 * 1000;
  const now = Date.now();

  function writeRecord(
    id: string,
    targetApp: string | null,
    updatedAt: string,
    extra: { text?: string; error?: string } = {}
  ): void {
    const dir = join(root, id);
    mkdirSync(dir, { recursive: true });
    const rec = {
      v: 1,
      id,
      tenant_id: 'tenant-1',
      state: 'done' as const,
      created_at: updatedAt,
      updated_at: updatedAt,
      audio_ext: '.m4a',
      duration_ms: null,
      target_app: targetApp,
      text: extra.text ?? null,
      error: extra.error ?? null,
    };
    writeFileSync(dictationRecordPath(root, id), `${JSON.stringify(rec)}\n`);
    writeFileSync(join(dir, 'audio.m4a'), Buffer.alloc(16, 1));
  }

  function writeCleanupSidecar(id: string, decidedBy: string, reason?: string): void {
    const dir = join(root, id);
    mkdirSync(dir, { recursive: true });
    const sidecar = {
      v: 1,
      decided_by: decidedBy,
      raw_chars: 100,
      chars_out: 80,
      threshold: 0.6,
      ...(reason ? { reason } : {}),
    };
    writeFileSync(join(dir, 'cleanup.json'), `${JSON.stringify(sidecar)}\n`);
  }

  describe('aggregation', () => {
    it('aggregates 5 records across 2 apps + 2 without target_app → correct counts, "(none)" row', async () => {
      const old = new Date(now - 3 * DAY).toISOString();
      const recent = new Date(now - DAY).toISOString();

      writeRecord('id1', 'com.whatsapp', old);
      writeRecord('id2', 'com.whatsapp', recent);
      writeRecord('id3', 'com.whatsapp', recent);
      writeRecord('id4', 'com.slack', old);
      writeRecord('id5', 'com.slack', recent);
      writeRecord('id6', null, old);
      writeRecord('id7', null, recent);

      const result = await runDictationAppProfileReview({ now });

      const reportPath = join(tempHome, 'dictation-app-profiles.json');
      const report = JSON.parse(await import('fs/promises').then(m => m.readFile(reportPath, 'utf8')));

      assert.equal(report.apps.length, 3);
      const whatsapp = report.apps.find((a: any) => a.app === 'com.whatsapp');
      const slack = report.apps.find((a: any) => a.app === 'com.slack');
      const none = report.apps.find((a: any) => a.app === '(none)');

      assert.ok(whatsapp, 'com.whatsapp entry exists');
      assert.equal(whatsapp.count, 3);
      assert.ok(slack, 'com.slack entry exists');
      assert.equal(slack.count, 2);
      assert.ok(none, '(none) entry exists');
      assert.equal(none.count, 2);
    });
  });

  describe('window filter', () => {
    it('excludes a record older than 7 days', async () => {
      const old = new Date(now - 8 * DAY).toISOString();
      const recent = new Date(now - DAY).toISOString();

      writeRecord('old-record', 'com.whatsapp', old);
      writeRecord('recent-record', 'com.whatsapp', recent);

      const result = await runDictationAppProfileReview({ now });

      const reportPath = join(tempHome, 'dictation-app-profiles.json');
      const report = JSON.parse(await import('fs/promises').then(m => m.readFile(reportPath, 'utf8')));

      const whatsapp = report.apps.find((a: any) => a.app === 'com.whatsapp');
      assert.ok(whatsapp, 'com.whatsapp entry exists');
      assert.equal(whatsapp.count, 1, 'only the recent record is counted');
    });
  });

  describe('hasProfile', () => {
    it('true for com.whatsapp (in the map)', async () => {
      const recent = new Date(now - DAY).toISOString();
      writeRecord('id1', 'com.whatsapp', recent);

      const result = await runDictationAppProfileReview({ now });

      const reportPath = join(tempHome, 'dictation-app-profiles.json');
      const report = JSON.parse(await import('fs/promises').then(m => m.readFile(reportPath, 'utf8')));

      const whatsapp = report.apps.find((a: any) => a.app === 'com.whatsapp');
      assert.equal(whatsapp.hasProfile, true);
    });

    it('false for a made-up app', async () => {
      const recent = new Date(now - DAY).toISOString();
      writeRecord('id1', 'com.madeup.app', recent);

      const result = await runDictationAppProfileReview({ now });

      const reportPath = join(tempHome, 'dictation-app-profiles.json');
      const report = JSON.parse(await import('fs/promises').then(m => m.readFile(reportPath, 'utf8')));

      const madeup = report.apps.find((a: any) => a.app === 'com.madeup.app');
      assert.equal(madeup.hasProfile, false);
    });
  });

  describe('proposal threshold', () => {
    it('count 2 → not proposed', async () => {
      const recent = new Date(now - DAY).toISOString();
      writeRecord('id1', 'com.newapp', recent);
      writeRecord('id2', 'com.newapp', recent);

      const result = await runDictationAppProfileReview({ now });

      const reportPath = join(tempHome, 'dictation-app-profiles.json');
      const report = JSON.parse(await import('fs/promises').then(m => m.readFile(reportPath, 'utf8')));

      assert.deepEqual(report.proposed, []);
    });

    it('count 3 → proposed', async () => {
      const recent = new Date(now - DAY).toISOString();
      writeRecord('id1', 'com.newapp', recent);
      writeRecord('id2', 'com.newapp', recent);
      writeRecord('id3', 'com.newapp', recent);

      const result = await runDictationAppProfileReview({ now });

      const reportPath = join(tempHome, 'dictation-app-profiles.json');
      const report = JSON.parse(await import('fs/promises').then(m => m.readFile(reportPath, 'utf8')));

      assert.deepEqual(report.proposed, ['com.newapp']);
    });

    it('already-proposed (state file) → not re-proposed', async () => {
      const recent = new Date(now - DAY).toISOString();
      writeRecord('id1', 'com.newapp', recent);
      writeRecord('id2', 'com.newapp', recent);
      writeRecord('id3', 'com.newapp', recent);

      await runDictationAppProfileReview({ now });

      const result = await runDictationAppProfileReview({ now });

      const reportPath = join(tempHome, 'dictation-app-profiles.json');
      const report = JSON.parse(await import('fs/promises').then(m => m.readFile(reportPath, 'utf8')));

      assert.deepEqual(report.proposed, []);
    });
  });

  describe('report written atomically', () => {
    it('tmp file gone after run', async () => {
      const recent = new Date(now - DAY).toISOString();
      writeRecord('id1', 'com.newapp', recent);
      writeRecord('id2', 'com.newapp', recent);
      writeRecord('id3', 'com.newapp', recent);

      await runDictationAppProfileReview({ now });

      const paHomeDir = tempHome;
      const files = await import('fs/promises').then(m => m.readdir(paHomeDir));
      const tmpFiles = files.filter((f: string) => f.includes('.tmp'));
      assert.equal(tmpFiles.length, 0, 'no tmp files remain after run');
    });
  });

  describe('draft/saveDraft integration', () => {
    it('called once per newly proposed app (inject the saver)', async () => {
      const recent = new Date(now - DAY).toISOString();
      writeRecord('id1', 'com.newapp1', recent);
      writeRecord('id2', 'com.newapp1', recent);
      writeRecord('id3', 'com.newapp1', recent);
      writeRecord('id4', 'com.newapp2', recent);
      writeRecord('id5', 'com.newapp2', recent);
      writeRecord('id6', 'com.newapp2', recent);

      const draftCalls: any[] = [];
      await runDictationAppProfileReview({
        now,
        saveDraft: async (proposal) => {
          draftCalls.push(proposal);
        },
      });

      assert.equal(draftCalls.length, 2, 'saveDraft called once per newly proposed app');
      const names = draftCalls.map((d) => d.name).sort();
      assert.deepEqual(names, ['dictation-profile-com-newapp1', 'dictation-profile-com-newapp2'].sort());
    });
  });

  describe('cleanup sidecar aggregation', () => {
    it('includes decided_by counts from cleanup.json sidecars', async () => {
      const recent = new Date(now - DAY).toISOString();
      writeRecord('id1', 'com.whatsapp', recent);
      writeRecord('id2', 'com.whatsapp', recent);
      writeRecord('id3', 'com.whatsapp', recent);
      writeCleanupSidecar('id1', 'cleaned');
      writeCleanupSidecar('id2', 'gate-no');
      writeCleanupSidecar('id3', 'cleaned');

      const result = await runDictationAppProfileReview({ now });

      const reportPath = join(tempHome, 'dictation-app-profiles.json');
      const report = JSON.parse(await import('fs/promises').then(m => m.readFile(reportPath, 'utf8')));

      const whatsapp = report.apps.find((a: any) => a.app === 'com.whatsapp');
      assert.equal(whatsapp.cleanup.cleaned, 2);
      assert.equal(whatsapp.cleanup['gate-no'], 1);
    });

    it('includes failure reasons from cleanup.json sidecars', async () => {
      const recent = new Date(now - DAY).toISOString();
      writeRecord('id1', 'com.whatsapp', recent);
      writeCleanupSidecar('id1', 'cleanup-failed', 'timeout');
      writeRecord('id2', 'com.whatsapp', recent);
      writeCleanupSidecar('id2', 'cleanup-failed', 'timeout');
      writeRecord('id3', 'com.whatsapp', recent);
      writeCleanupSidecar('id3', 'cleanup-failed', 'api-error');

      const result = await runDictationAppProfileReview({ now });

      const reportPath = join(tempHome, 'dictation-app-profiles.json');
      const report = JSON.parse(await import('fs/promises').then(m => m.readFile(reportPath, 'utf8')));

      const whatsapp = report.apps.find((a: any) => a.app === 'com.whatsapp');
      assert.equal(whatsapp.cleanup['failure:timeout'], 2);
      assert.equal(whatsapp.cleanup['failure:api-error'], 1);
    });
  });

  describe('registry object', () => {
    it('has correct name regex, destructive false, targets empty, 24h cadence', () => {
      assert.equal(dictationAppProfileReviewJob.name, 'dictation-app-profile-review');
      assert.match(dictationAppProfileReviewJob.name, /^[a-z0-9-]+$/);
      assert.equal(dictationAppProfileReviewJob.destructive, false);
      assert.deepEqual(dictationAppProfileReviewJob.targets, []);
      assert.equal(dictationAppProfileReviewJob.host, 'pa');
      assert.equal(dictationAppProfileReviewJob.shedWhenDegraded, true);
      assert.equal(dictationAppProfileReviewJob.everyMs, 24 * 60 * 60 * 1000);
    });
  });
});