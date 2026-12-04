import './test-env-guard.js';
import { describe, it, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm, readFile } from 'fs/promises';
import { join } from 'path';
import { tmpdir } from 'os';
import Database from 'better-sqlite3';
import {
  detectD1, detectD2, detectD6, detectD7, detectD10, detectD12,
  D6_RECEIPT_MARKER_RE, D12_QUEUE_WAIT_MAJOR_SECS,
} from '../src/lib/systemic-ledger-detectors.js';
import { createFixtureLedger, seedTask, seedEvent, isoAgo, detectorCtx } from './systemic-fixture.js';
import { writeSystemicState } from '../src/lib/systemic-state.js';
import { repoRootFromModule } from '../src/lib/git-root.js';

const NOW = Date.parse('2026-09-28T12:00:00.000Z');
const H = 3_600_000;

describe('systemic-ledger-detectors (the 2026-09-28 systemic-failure spec, §4/§5.4)', () => {
  let ph: string;

  beforeEach(async () => {
    ph = await mkdtemp(join(tmpdir(), 'pa-systemic-ledger-'));
  });

  afterEach(async () => {
    await rm(ph, { recursive: true, force: true });
  });

  describe('ledger detectors return zero output when the ledger file is missing', () => {
    it('D1, D2, D6, D7, D10, D12 all return empty findings/minor', async () => {
      const ctx = detectorCtx(ph, NOW);
      for (const factory of [detectD1, detectD2, detectD6, detectD7, detectD10, detectD12]) {
        const out = await factory(ctx).finish();
        assert.deepEqual(out.findings, []);
        assert.deepEqual(out.minor, []);
      }
    });
  });

  describe('D1 — route never picked up', () => {
    it('flags no-pickup and no-live-worker reroutes in window', async () => {
      const db = await createFixtureLedger(ph);
      seedTask(db, { task_id: 'vi-000000000d01', state: 'awaiting_input', created_at: isoAgo(NOW, 4 * H), updated_at: isoAgo(NOW, H) });
      seedTask(db, { task_id: 'vi-000000000d02', state: 'awaiting_input', created_at: isoAgo(NOW, 40 * 60_000), updated_at: isoAgo(NOW, 20 * 60_000) });
      seedEvent(db, {
        task_id: 'vi-000000000d01', kind: 'task.rerouted', ts: isoAgo(NOW, 3 * H),
        payload: { reason: 'Rerouted without a worker picking up the route within N minutes.' },
      });
      seedEvent(db, {
        task_id: 'vi-000000000d01', kind: 'task.rerouted', ts: isoAgo(NOW, 2 * H),
        payload: { reason: 'Rerouted without a worker picking up the route within N minutes.' },
      });
      seedEvent(db, {
        task_id: 'vi-000000000d01', kind: 'task.rerouted', ts: isoAgo(NOW, H),
        payload: { reason: 'Rerouted without a worker picking up the route within N minutes.' },
      });
      seedEvent(db, {
        task_id: 'vi-000000000d02', kind: 'task.rerouted', ts: isoAgo(NOW, 30 * 60_000),
        payload: { reason: '10 minutes running with no live worker process; rerouting.' },
      });
      db.close();

      const ctx = detectorCtx(ph, NOW);
      const out = await detectD1(ctx).finish();
      assert.equal(out.findings.length, 1);
      const f = out.findings[0];
      assert.equal(f.family, 'sys-voice-route-unpicked');
      assert.equal(f.majorRule, 'reroute-without-worker');
      assert.equal(f.mode, 'new');
      assert.equal(f.owner, 'voice-inbox-fallback');
      assert.equal(f.count, 4);
      assert.equal(f.stats?.maxLapsPerTask, 3);
      assert.equal(f.stats?.distinctTasks, 2);
      assert.equal(f.evidence[0].ref, 'vi-000000000d01');
      assert.equal(f.evidence[0].excerpt, '3 reroute(s) in window: no-pickup');
    });

    it('ignores out-of-window and manual reroutes', async () => {
      const db = await createFixtureLedger(ph);
      seedTask(db, { task_id: 'vi-000000000d03', state: 'done', created_at: isoAgo(NOW, 29 * H), updated_at: isoAgo(NOW, 25 * H) });
      for (const [ms, reason] of [
        [28 * H, 'Rerouted without a worker picking up the route within N minutes.'],
        [27 * H, '10 minutes running with no live worker process; rerouting.'],
        [26 * H, '15 minutes awaiting input with no live worker process; rerouting.'],
        [25 * H, "previous run's worker processes were killed; rerouting."],
      ] as const) {
        seedEvent(db, { task_id: 'vi-000000000d03', kind: 'task.rerouted', ts: isoAgo(NOW, ms), payload: { reason } });
      }
      seedEvent(db, {
        task_id: 'vi-000000000d03', kind: 'task.rerouted', ts: isoAgo(NOW, H),
        payload: { reason: 'Fix routing fallback: destination topic entry was missing from the topic registry; entry repaired' },
      });
      db.close();

      const ctx = detectorCtx(ph, NOW);
      const out = await detectD1(ctx).finish();
      assert.equal(out.findings.length, 0);
      assert.equal(out.minor.length, 1);
      assert.equal(out.minor[0].signal, 'reroute-other');
      assert.equal(out.minor[0].count, 1);
    });

    // Phase B (B12 Edit 4, collateral): a phase-B steer/landing marker is
    // written on a ROUTED task seconds after routing, so counting it as
    // "progress" fakes a fast pickup in D1's routedToProgressP50Sec and hides
    // the very never-picked-up signal the detector exists for.
    it('does not count a phase-B steer/landing marker as route progress', async () => {
      const db = await createFixtureLedger(ph);
      seedTask(db, { task_id: 'vi-000000000d01', state: 'awaiting_input', created_at: isoAgo(NOW, 4 * H), updated_at: isoAgo(NOW, H) });
      seedTask(db, { task_id: 'vi-000000000d02', state: 'awaiting_input', created_at: isoAgo(NOW, 40 * 60_000), updated_at: isoAgo(NOW, 20 * 60_000) });
      seedEvent(db, {
        task_id: 'vi-000000000d01', kind: 'task.rerouted', ts: isoAgo(NOW, 3 * H),
        payload: { reason: 'Rerouted without a worker picking up the route within N minutes.' },
      });
      seedEvent(db, {
        task_id: 'vi-000000000d01', kind: 'task.rerouted', ts: isoAgo(NOW, 2 * H),
        payload: { reason: 'Rerouted without a worker picking up the route within N minutes.' },
      });
      seedEvent(db, {
        task_id: 'vi-000000000d01', kind: 'task.rerouted', ts: isoAgo(NOW, H),
        payload: { reason: 'Rerouted without a worker picking up the route within N minutes.' },
      });
      seedEvent(db, {
        task_id: 'vi-000000000d02', kind: 'task.rerouted', ts: isoAgo(NOW, 30 * 60_000),
        payload: { reason: '10 minutes running with no live worker process; rerouting.' },
      });
      // The routed task whose ONLY "progress" is a phase-B steer marker.
      seedTask(db, { task_id: 'vi-000000000d09', state: 'routed', created_at: isoAgo(NOW, 2 * H), updated_at: isoAgo(NOW, 2 * H - 60_000) });
      seedEvent(db, { task_id: 'vi-000000000d09', kind: 'task.routed', ts: isoAgo(NOW, 2 * H), payload: { worker: 'claude' } });
      seedEvent(db, {
        task_id: 'vi-000000000d09', kind: 'task.progress', ts: isoAgo(NOW, 2 * H - 60_000),
        payload: { steer_outcome: 'queued' },
      });
      db.close();

      const ctx = detectorCtx(ph, NOW);
      const out = await detectD1(ctx).finish();
      assert.equal(out.findings.length, 1);
      const f = out.findings[0];
      assert.equal(f.family, 'sys-voice-route-unpicked');
      assert.equal(f.stats?.routedNoProgress, 1);
      assert.equal(f.stats?.routedToProgressP50Sec, 0);
    });
  });

  describe('D2 — parked', () => {
    it('flags parked reroutes', async () => {
      const db = await createFixtureLedger(ph);
      seedTask(db, { task_id: 'vi-000000000d04', state: 'awaiting_input', created_at: isoAgo(NOW, 10 * H), updated_at: isoAgo(NOW, 5 * H) });
      seedTask(db, { task_id: 'vi-000000000d05', state: 'awaiting_input', created_at: isoAgo(NOW, 3 * H), updated_at: isoAgo(NOW, H) });
      seedEvent(db, { task_id: 'vi-000000000d04', kind: 'task.rerouted', ts: isoAgo(NOW, 5 * H), payload: { parked: true, laps: 5 } });
      seedEvent(db, { task_id: 'vi-000000000d05', kind: 'task.rerouted', ts: isoAgo(NOW, H), payload: { parked: true, laps: 3 } });
      db.close();

      const ctx = detectorCtx(ph, NOW);
      const out = await detectD2(ctx).finish();
      assert.equal(out.findings.length, 1);
      const f = out.findings[0];
      assert.equal(f.family, 'voice-inbox-reroute-parked');
      assert.equal(f.mode, 'enrich');
      assert.equal(f.majorRule, 'task-parked');
      assert.equal(f.count, 2);
    });

    it('is silent on parks outside the window', async () => {
      const db = await createFixtureLedger(ph);
      seedTask(db, { task_id: 'vi-000000000d06', state: 'awaiting_input', created_at: isoAgo(NOW, 32 * H), updated_at: isoAgo(NOW, 30 * H) });
      seedEvent(db, { task_id: 'vi-000000000d06', kind: 'task.rerouted', ts: isoAgo(NOW, 30 * H), payload: { parked: true, laps: 2 } });
      db.close();

      const ctx = detectorCtx(ph, NOW);
      const out = await detectD2(ctx).finish();
      assert.equal(out.findings.length, 0);
    });
  });

  describe('D6 — routing-receipt closure', () => {
    it('flags a routing-receipt self-closure', async () => {
      const db = await createFixtureLedger(ph);
      seedTask(db, { task_id: 'vi-000000000d07', state: 'done', created_at: isoAgo(NOW, 3 * H), updated_at: isoAgo(NOW, H) });
      seedEvent(db, {
        task_id: 'vi-000000000d07', kind: 'task.routed', ts: isoAgo(NOW, 3 * H),
        payload: { routed_by_dispatch: 'aaaaaaaaaaaa' },
      });
      seedEvent(db, {
        task_id: 'vi-000000000d07', kind: 'task.completed', ts: isoAgo(NOW, H),
        payload: { closed_by_dispatch: 'aaaaaaaaaaaa', result_chars: 40 },
      });
      db.close();

      const ctx = detectorCtx(ph, NOW);
      const out = await detectD6(ctx).finish();
      assert.equal(out.findings.length, 1);
      const f = out.findings[0];
      assert.equal(f.family, 'sys-routing-receipt-closed');
      assert.equal(f.majorRule, 'receipt-self-closed');
      assert.equal(f.count, 1);
    });

    it('is silent when a different dispatch closed the task', async () => {
      const db = await createFixtureLedger(ph);
      seedTask(db, { task_id: 'vi-000000000d08', state: 'done', created_at: isoAgo(NOW, 3 * H), updated_at: isoAgo(NOW, H), result_summary: 'Paid the card bill and sent the confirmation to Dovena.' });
      seedEvent(db, {
        task_id: 'vi-000000000d08', kind: 'task.routed', ts: isoAgo(NOW, 3 * H),
        payload: { routed_by_dispatch: 'aaaaaaaaaaaa' },
      });
      seedEvent(db, {
        task_id: 'vi-000000000d08', kind: 'task.completed', ts: isoAgo(NOW, H),
        payload: { closed_by_dispatch: 'bbbbbbbbbbbb', result_chars: 40 },
      });
      db.close();

      const ctx = detectorCtx(ph, NOW);
      const out = await detectD6(ctx).finish();
      assert.equal(out.findings.length, 0);
    });

    it('flags a receipt-marker summary', async () => {
      const db = await createFixtureLedger(ph);
      seedTask(db, {
        task_id: 'vi-000000000d09', state: 'done', created_at: isoAgo(NOW, 3 * H), updated_at: isoAgo(NOW, H),
        result_summary: 'Routed and verified. Command output (exit 0): ```json {"ok": true}```',
      });
      db.close();

      const ctx = detectorCtx(ph, NOW);
      const out = await detectD6(ctx).finish();
      assert.equal(out.findings.length, 1);
      const f = out.findings[0];
      assert.equal(f.majorRule, 'receipt-summary');
      assert.equal(f.count, 1);
    });

    it('D6 RECEIPT_MARKER_RE matches its python twins', async () => {
      const repoRoot = await repoRootFromModule(__filename);
      const taskComplete = await readFile(join(repoRoot, 'projects', 'voice-inbox', 'scripts', 'task_complete.py'), 'utf8');
      const checkRoutedWork = await readFile(join(repoRoot, 'projects', 'voice-inbox', 'scripts', 'check_routed_work.py'), 'utf8');
      const literalA = 'Command output|exit 0|\\{\\"ok\\"';
      const literalB = 'Command output|exit 0|\\{"ok"';
      assert.ok(taskComplete.includes(literalA) || taskComplete.includes(literalB), 'task_complete.py must carry the receipt-marker regex');
      assert.ok(checkRoutedWork.includes(literalA) || checkRoutedWork.includes(literalB), 'check_routed_work.py must carry the receipt-marker regex');
      assert.ok(D6_RECEIPT_MARKER_RE.test('Command output'));
      assert.ok(D6_RECEIPT_MARKER_RE.test('exit 0'));
      assert.ok(D6_RECEIPT_MARKER_RE.test('{"ok": true}'));
    });
  });

  describe('D7 — transcription infra terminal', () => {
    it('flags an infra-terminal transcription failure', async () => {
      const db = await createFixtureLedger(ph);
      seedTask(db, { task_id: 'vi-000000000d10', state: 'transcribe_failed', created_at: isoAgo(NOW, 2 * H), updated_at: isoAgo(NOW, H) });
      seedEvent(db, {
        task_id: 'vi-000000000d10', kind: 'task.failed', ts: isoAgo(NOW, H),
        payload: { reason: 'transcription infra failure persists — 3 recorded infra attempt(s), age 52 min — giving up (deterministic transcription)', code: 'infra' },
      });
      db.close();

      const ctx = detectorCtx(ph, NOW);
      const out = await detectD7(ctx).finish();
      assert.equal(out.findings.length, 1);
      const f = out.findings[0];
      assert.equal(f.family, 'voice-inbox-transcribe-failed');
      assert.equal(f.majorRule, 'transcribe-infra-terminal');
      assert.equal(f.mode, 'enrich');
      assert.equal(f.count, 1);
    });

    it('is silent on too_short', async () => {
      const db = await createFixtureLedger(ph);
      seedTask(db, { task_id: 'vi-000000000d11', state: 'transcribe_failed', created_at: isoAgo(NOW, 2 * H), updated_at: isoAgo(NOW, H) });
      seedEvent(db, {
        task_id: 'vi-000000000d11', kind: 'task.failed', ts: isoAgo(NOW, H),
        payload: { reason: 'audio too short to transcribe', code: 'too_short' },
      });
      db.close();

      const ctx = detectorCtx(ph, NOW);
      const out = await detectD7(ctx).finish();
      assert.equal(out.findings.length, 0);
    });
  });

  describe('D10 — complaints', () => {
    it('flags a repeat complaint in a new thread', async () => {
      const db = await createFixtureLedger(ph);
      seedTask(db, { task_id: 'vi-000000000a01', state: 'done', conversation_id: 'vi-000000000a00', created_at: isoAgo(NOW, 6 * H), updated_at: isoAgo(NOW, 6 * H) });
      seedTask(db, { task_id: 'vi-000000000c01', state: 'done', conversation_id: '', feedback_about: 'vi-000000000a01', created_at: isoAgo(NOW, 5 * H), updated_at: isoAgo(NOW, 5 * H), request_text: 'This was routed wrong.' });
      seedTask(db, { task_id: 'vi-000000000c03', state: 'done', conversation_id: 'vi-000000000c01', feedback_about: 'vi-000000000a01', created_at: isoAgo(NOW, 4 * H), updated_at: isoAgo(NOW, 4 * H), request_text: 'Please do it.' });
      seedTask(db, { task_id: 'vi-000000000c02', state: 'done', conversation_id: '', feedback_about: 'vi-000000000a01', created_at: isoAgo(NOW, 2 * H), updated_at: isoAgo(NOW, 2 * H), request_text: 'Still not fixed.' });
      db.close();

      const ctx = detectorCtx(ph, NOW);
      const out = await detectD10(ctx).finish();
      assert.equal(out.findings.length, 1);
      const f = out.findings[0];
      assert.equal(f.family, 'sys-complaint-open');
      assert.equal(f.majorRule, 'complaint-open');
      assert.equal(f.count, 1);
      const cluster = f.complaintClusters?.[0];
      assert.equal(cluster?.threads, 2);
      assert.equal(cluster?.openReason, 'repeat');
      assert.equal(cluster?.complaintIds.length, 3);
    });

    it('does not count follow-ups inside one complaint conversation as threads', async () => {
      const db = await createFixtureLedger(ph);
      seedTask(db, { task_id: 'vi-000000000a02', state: 'done', conversation_id: 'vi-000000000a90', created_at: isoAgo(NOW, 6 * H), updated_at: isoAgo(NOW, 6 * H) });
      seedTask(db, { task_id: 'vi-000000000c10', state: 'done', conversation_id: '', feedback_about: 'vi-000000000a02', created_at: isoAgo(NOW, 5 * H), updated_at: isoAgo(NOW, 5 * H) });
      seedTask(db, { task_id: 'vi-000000000c11', state: 'done', conversation_id: 'vi-000000000c10', feedback_about: 'vi-000000000a02', created_at: isoAgo(NOW, 3 * H), updated_at: isoAgo(NOW, 3 * H) });
      db.close();

      const ctx = detectorCtx(ph, NOW);
      const out = await detectD10(ctx).finish();
      assert.equal(out.findings.length, 0);
      assert.equal(out.minor.length, 1);
      assert.equal(out.minor[0].signal, 'complaint-answered');
      assert.equal(out.minor[0].count, 1);
    });

    it('flags a complaint stuck non-terminal for over 2h', async () => {
      const db = await createFixtureLedger(ph);
      seedTask(db, { task_id: 'vi-000000000a03', state: 'done', conversation_id: 'vi-000000000a91', created_at: isoAgo(NOW, 6 * H), updated_at: isoAgo(NOW, 6 * H) });
      seedTask(db, { task_id: 'vi-000000000c20', state: 'running', conversation_id: '', feedback_about: 'vi-000000000a03', created_at: isoAgo(NOW, 3 * H), updated_at: isoAgo(NOW, H) });
      db.close();

      const ctx = detectorCtx(ph, NOW);
      const out = await detectD10(ctx).finish();
      assert.equal(out.findings.length, 1);
      assert.equal(out.findings[0].complaintClusters?.[0].openReason, 'stuck');
    });

    it('treats a filed cluster as fixed', async () => {
      const db = await createFixtureLedger(ph);
      seedTask(db, { task_id: 'vi-000000000a01', state: 'done', conversation_id: 'vi-000000000a00', created_at: isoAgo(NOW, 6 * H), updated_at: isoAgo(NOW, 6 * H) });
      seedTask(db, { task_id: 'vi-000000000c01', state: 'done', conversation_id: '', feedback_about: 'vi-000000000a01', created_at: isoAgo(NOW, 5 * H), updated_at: isoAgo(NOW, 5 * H) });
      seedTask(db, { task_id: 'vi-000000000c03', state: 'done', conversation_id: 'vi-000000000c01', feedback_about: 'vi-000000000a01', created_at: isoAgo(NOW, 4 * H), updated_at: isoAgo(NOW, 4 * H) });
      seedTask(db, { task_id: 'vi-000000000c02', state: 'done', conversation_id: '', feedback_about: 'vi-000000000a01', created_at: isoAgo(NOW, 2 * H), updated_at: isoAgo(NOW, 2 * H) });
      db.close();

      await writeSystemicState(ph, {
        version: 1,
        families: {},
        clusters: { 'vi-000000000a00': { firstComplaintAt: isoAgo(NOW, 5 * H), filedAt: isoAgo(NOW, H) } },
      });

      const ctx = detectorCtx(ph, NOW);
      const out = await detectD10(ctx).finish();
      assert.equal(out.findings.length, 0);
    });
  });

  describe('D12 — queue-wait + steer-degrade (audit §4b-5, G-5)', () => {
    it('counts tasks whose routed→progress wait exceeds 900s, incl. a still-silent routed task', async () => {
      const db = await createFixtureLedger(ph);
      // e01: routed 2h ago, first real progress 1h ago → waited 3600s (counted, rerouted).
      seedTask(db, { task_id: 'vi-000000000e01', state: 'running', created_at: isoAgo(NOW, 3 * H), updated_at: isoAgo(NOW, H) });
      seedEvent(db, { task_id: 'vi-000000000e01', kind: 'task.routed', ts: isoAgo(NOW, 2 * H), payload: { worker: 'claude' } });
      seedEvent(db, { task_id: 'vi-000000000e01', kind: 'task.rerouted', ts: isoAgo(NOW, 100 * 60_000), payload: { reason: 'Rerouted without a worker picking up the route' } });
      seedEvent(db, { task_id: 'vi-000000000e01', kind: 'task.progress', ts: isoAgo(NOW, H), payload: { step: 'Picked it up.' } });
      // e02: routed 2h ago, NO progress yet → wait runs to ctx.untilMs (7200s; counted, not rerouted).
      seedTask(db, { task_id: 'vi-000000000e02', state: 'routed', created_at: isoAgo(NOW, 2 * H), updated_at: isoAgo(NOW, 2 * H) });
      seedEvent(db, { task_id: 'vi-000000000e02', kind: 'task.routed', ts: isoAgo(NOW, 2 * H), payload: { worker: 'agy' } });
      // e03: routed 2h ago, progress 10 min later → waited 600s (NOT counted).
      seedTask(db, { task_id: 'vi-000000000e03', state: 'running', created_at: isoAgo(NOW, 2 * H), updated_at: isoAgo(NOW, 110 * 60_000) });
      seedEvent(db, { task_id: 'vi-000000000e03', kind: 'task.routed', ts: isoAgo(NOW, 2 * H), payload: { worker: 'claude' } });
      seedEvent(db, { task_id: 'vi-000000000e03', kind: 'task.progress', ts: isoAgo(NOW, 110 * 60_000), payload: { step: 'Started fast.' } });
      // e04: routed but the ONLY progress is a steer marker → excluded by the query; still waiting.
      seedTask(db, { task_id: 'vi-000000000e04', state: 'routed', created_at: isoAgo(NOW, 3 * H), updated_at: isoAgo(NOW, 170 * 60_000) });
      seedEvent(db, { task_id: 'vi-000000000e04', kind: 'task.routed', ts: isoAgo(NOW, 3 * H), payload: { worker: 'claude' } });
      seedEvent(db, { task_id: 'vi-000000000e04', kind: 'task.progress', ts: isoAgo(NOW, 170 * 60_000), payload: { steer_outcome: 'queued' } });
      // e05: routed outside the window → nothing counted.
      seedTask(db, { task_id: 'vi-000000000e05', state: 'routed', created_at: isoAgo(NOW, 30 * H), updated_at: isoAgo(NOW, 30 * H) });
      seedEvent(db, { task_id: 'vi-000000000e05', kind: 'task.routed', ts: isoAgo(NOW, 30 * H), payload: { worker: 'claude' } });
      db.close();

      assert.equal(D12_QUEUE_WAIT_MAJOR_SECS, 900);
      const ctx = detectorCtx(ph, NOW);
      const out = await detectD12(ctx).finish();
      assert.equal(out.findings.length, 1, JSON.stringify(out.findings));
      const f = out.findings[0];
      assert.equal(f.detector, 'D12');
      assert.equal(f.family, 'sys-voice-queue-wait');
      assert.equal(f.mode, 'new');
      assert.equal(f.severity, 'warn');
      assert.equal(f.majorRule, 'queue-wait');
      assert.equal(f.owner, 'voice-inbox-fallback');
      assert.equal(f.count, 3); // e01 (3600s), e02 (7200s still-silent), e04 (10800s; steer marker ≠ progress)
      assert.equal(f.firstSeen, isoAgo(NOW, 3 * H));
      assert.equal(f.lastSeen, isoAgo(NOW, 2 * H));
      assert.equal(f.stats?.waitedOver900, 3);
      assert.equal(f.stats?.medianWaitSec, 7200);
      assert.equal(f.stats?.maxWaitSec, 10800);
      assert.equal(f.stats?.reroutedSubset, 1, 'only e01 also has an in-window task.rerouted');
      assert.equal(f.evidence[0].ref, 'vi-000000000e04', 'longest waiter first');
      assert.equal(f.evidence[0].at, isoAgo(NOW, 3 * H));
      assert.equal(f.evidence[0].excerpt, 'waited 10800s (rerouted: no)');
      assert.equal(f.evidence[2].excerpt, 'waited 3600s (rerouted: yes)');
    });

    it('is silent when every routed task picked up inside 900s', async () => {
      const db = await createFixtureLedger(ph);
      seedTask(db, { task_id: 'vi-000000000f01', state: 'running', created_at: isoAgo(NOW, H), updated_at: isoAgo(NOW, 50 * 60_000) });
      seedEvent(db, { task_id: 'vi-000000000f01', kind: 'task.routed', ts: isoAgo(NOW, H), payload: { worker: 'claude' } });
      seedEvent(db, { task_id: 'vi-000000000f01', kind: 'task.progress', ts: isoAgo(NOW, 50 * 60_000), payload: { step: 'fast pickup' } });
      db.close();

      const ctx = detectorCtx(ph, NOW);
      const out = await detectD12(ctx).finish();
      assert.deepEqual(out.findings, []);
      assert.deepEqual(out.minor, []);
    });

    it('steer-degrade: counts interrupt picks that resolved queued/queued-instead, never queue-steer or successful interrupts', async () => {
      const db = await createFixtureLedger(ph);
      // The WP-0 fixture schema has no steer_mode column — the detector reads
      // tasks.steer_mode, so add the real column for this case.
      db.exec(`ALTER TABLE tasks ADD COLUMN steer_mode TEXT`);
      const steerTask = (id: string, mode: string) => db.prepare(
        `INSERT INTO tasks (task_id, tenant_id, source, request_text, state, created_at, updated_at, conversation_id, steer_mode)
         VALUES (?, 'default', 'text', 'req', 'received', ?, ?, '', ?)`,
      ).run(id, isoAgo(NOW, 2 * H), isoAgo(NOW, 2 * H), mode);
      const marker = (id: string, outcome: string, msAgo: number) => seedEvent(db, {
        task_id: id, kind: 'task.progress', ts: isoAgo(NOW, msAgo), payload: { steer_outcome: outcome },
      });

      steerTask('vi-000000000f10', 'interrupt'); marker('vi-000000000f10', 'queued-instead', 2 * H);
      steerTask('vi-000000000f11', 'interrupt'); marker('vi-000000000f11', 'queued', 90 * 60_000);
      steerTask('vi-000000000f12', 'interrupt'); marker('vi-000000000f12', 'redirected', 80 * 60_000);  // a real interrupt — NOT degraded
      steerTask('vi-000000000f13', 'queue');     marker('vi-000000000f13', 'queued', 70 * 60_000);    // queue pick is the intended outcome — ignored
      steerTask('vi-000000000f14', 'interrupt'); marker('vi-000000000f14', 'started', 60 * 60_000);   // interrupt that started — NOT degraded
      // f15: newest in-window marker decides — a queued-instead later superseded by started is NOT degraded.
      steerTask('vi-000000000f15', 'interrupt');
      marker('vi-000000000f15', 'queued-instead', 55 * 60_000); marker('vi-000000000f15', 'started', 50 * 60_000);
      db.close();

      const ctx = detectorCtx(ph, NOW);
      const out = await detectD12(ctx).finish();
      assert.equal(out.findings.length, 1, JSON.stringify(out.findings));
      const f = out.findings[0];
      assert.equal(f.family, 'sys-steer-degraded');
      assert.equal(f.majorRule, 'steer-degraded');
      assert.equal(f.owner, 'voice-inbox-typed-route');
      assert.equal(f.severity, 'warn');
      assert.equal(f.count, 2);
      assert.equal(f.stats?.queuedInstead, 1);
      assert.equal(f.stats?.queued, 1);
      assert.equal(f.firstSeen, isoAgo(NOW, 2 * H));
      assert.equal(f.lastSeen, isoAgo(NOW, 90 * 60_000));
      const excerpts = f.evidence.map((e: { ref: string; excerpt?: string }) => `${e.ref}|${e.excerpt}`).sort();
      assert.deepEqual(excerpts, [
        'vi-000000000f10|interrupt pick resolved as queued-instead',
        'vi-000000000f11|interrupt pick resolved as queued',
      ]);
    });

    it('steer-degrade skips silently when tasks.steer_mode is absent (WP-0 schema)', async () => {
      const db = await createFixtureLedger(ph);
      // Same rows that would count with the column — without it, nothing fires.
      seedEvent(db, { task_id: 'vi-000000000f20', kind: 'task.progress', ts: isoAgo(NOW, H), payload: { steer_outcome: 'queued-instead' } });
      db.close();

      const ctx = detectorCtx(ph, NOW);
      const out = await detectD12(ctx).finish();
      assert.deepEqual(out.findings, []);
    });
  });
});
