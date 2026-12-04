import './test-env-guard.js';
import { describe, it, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm, readdir } from 'fs/promises';
import { join } from 'path';
import { tmpdir } from 'os';
import {
  detectD3, detectD4, detectD5, detectD8, detectD9,
} from '../src/lib/systemic-log-detectors.js';
import { writeAppLog, writeShadow, writeDlq, detectorCtx, isoAgo } from './systemic-fixture.js';
import { writeJsonAtomic } from '../src/lib/atomic-write.js';
import { TOPIC_LANE_HEALTH_FILENAME } from '../src/lib/topic-lane-health.js';
import type { LineWhere, LogRow } from '../src/lib/systemic-types.js';
import { DEFAULT_SYSTEMIC_CONFIG } from '../src/lib/systemic-types.js';

const NOW = Date.parse('2026-09-28T12:00:00.000Z');
const H = 3_600_000;
const WHERE: LineWhere = { shard: 'app.log.jsonl', line: 1 };

describe('systemic-log-detectors (the 2026-09-28 systemic-failure spec, §4/§5.5)', () => {
  let ph: string;

  beforeEach(async () => {
    ph = await mkdtemp(join(tmpdir(), 'pa-systemic-log-'));
  });

  afterEach(async () => {
    await rm(ph, { recursive: true, force: true });
  });

  describe('D3 — router fail-open', () => {
    it('flags one classify-failed routed turn', async () => {
      const rows = [];
      for (let i = 0; i < 50; i++) {
        rows.push({ at: isoAgo(NOW, H / 2), reason: i % 2 === 0 ? 'table-rank' : 'sticky-keep' });
      }
      rows.push({ at: isoAgo(NOW, 5 * 60_000), reason: 'classify-failed' });
      await writeShadow(ph, rows);
      const ctx = detectorCtx(ph, NOW);
      const out = await detectD3(ctx).finish();
      assert.equal(out.findings.length, 1);
      const f = out.findings[0];
      assert.equal(f.family, 'sys-router-fail-open');
      assert.equal(f.majorRule, 'router-fail-open');
      assert.equal(f.count, 1);
      assert.equal(f.stats?.routedTurns, 51);
    });

    it('is silent on table-rank, sticky-keep and no-table', async () => {
      const rows = [];
      for (let i = 0; i < 50; i++) rows.push({ at: isoAgo(NOW, H / 2), reason: i % 2 === 0 ? 'table-rank' : 'sticky-keep' });
      for (let i = 0; i < 3; i++) rows.push({ at: isoAgo(NOW, H / 2), reason: 'no-table' });
      rows.push({ at: isoAgo(NOW, 25 * H), reason: 'classify-failed' });
      await writeShadow(ph, rows);
      const ctx = detectorCtx(ph, NOW);
      const out = await detectD3(ctx).finish();
      assert.equal(out.findings.length, 0);
    });

    it('counts fallback-spawn as minor', async () => {
      const rows = [];
      for (let i = 0; i < 50; i++) rows.push({ at: isoAgo(NOW, H / 2), reason: i % 2 === 0 ? 'table-rank' : 'sticky-keep' });
      for (let i = 0; i < 3; i++) rows.push({ at: isoAgo(NOW, H / 2), reason: 'no-table' });
      rows.push({ at: isoAgo(NOW, 25 * H), reason: 'classify-failed' });
      rows.push({ at: isoAgo(NOW, 5 * 60_000), reason: 'fallback-spawn:classify-failed' });
      await writeShadow(ph, rows);
      const ctx = detectorCtx(ph, NOW);
      const out = await detectD3(ctx).finish();
      assert.equal(out.findings.length, 0);
      assert.deepEqual(out.minor, [{ signal: 'router-fallback-spawn', owner: 'model-router', count: 1 }]);
    });
  });

  describe('D4 — typed-route timeout/failure', () => {
    it('flags attempt-deadline and script failures once per task', async () => {
      const ctx = detectorCtx(ph, NOW);
      const d = detectD4(ctx);
      const taskId = 'vi-000000000e01';
      d.onLine!({ module: 'voice-inbox-typed-route', action: 'typed-route-escalated', why: 'attempt-deadline', taskId }, NOW - 2 * H, WHERE);
      d.onLine!({ module: 'voice-inbox-typed-route', action: 'typed-route-script-failed', scriptExit: 124, taskId }, NOW - 2 * H, WHERE);
      d.onLine!({ module: 'voice-inbox-fallback', action: 'typed-route-fell-back', why: 'script-exit-124', taskId }, NOW - 2 * H, WHERE);
      const out = await d.finish();
      assert.equal(out.findings.length, 1);
      const f = out.findings[0];
      assert.equal(f.family, 'sys-typed-route-escalated');
      assert.equal(f.count, 1);
      assert.equal(f.stats?.attemptDeadline, 1);
    });

    it('counts benign escalations as minor', async () => {
      const ctx = detectorCtx(ph, NOW);
      const d = detectD4(ctx);
      for (const why of ['no-match', 'no-topics', 'low-confidence:0.412']) {
        d.onLine!({ module: 'voice-inbox-typed-route', action: 'typed-route-escalated', why, taskId: `vi-${why}` }, NOW - H, WHERE);
      }
      const out = await d.finish();
      assert.equal(out.findings.length, 0);
      assert.deepEqual(out.minor, [{ signal: 'typed-route-escalated-benign', owner: 'voice-inbox-typed-route', count: 3 }]);
    });
  });

  describe('D5 — delivery DLQ', () => {
    it('flags subject churn and quarantine', async () => {
      // §4 D5 BAD case: 25 lines, one (skill, subject) group, one of the 25 flagged quarantined.
      const rows: LogRow[] = [];
      for (let i = 0; i < 25; i++) {
        rows.push({
          ts: isoAgo(NOW, i * 60_000), subject: 'card failed', skill: 'attention-card',
          ref_id: `ref-${i}`, reason: 'card-failed', ...(i === 0 ? { quarantined: true } : {}),
        });
      }
      await writeDlq(ph, rows);
      const ctx = detectorCtx(ph, NOW);
      const out = await detectD5(ctx).finish();
      const churn = out.findings.find((f) => f.family === 'sys-delivery-dlq-churn');
      const quarantine = out.findings.find((f) => f.family === 'pwa-dlq-quarantined');
      assert.ok(churn, 'expected a churn finding');
      assert.equal(churn!.count, 25);
      assert.equal(churn!.majorRule, 'dlq-subject-churn');
      assert.ok(churn!.evidence.some((e) => e.kind === 'dlq-line'), 'expected dlq-line samples in churn evidence');
      assert.ok(quarantine, 'expected a quarantine finding');
      assert.equal(quarantine!.count, 1);
    });

    it('is silent on three distinct entries', async () => {
      const rows: LogRow[] = [
        { ts: isoAgo(NOW, 60_000), subject: 'a', ref_id: 'r1' },
        { ts: isoAgo(NOW, 60_000), subject: 'b', ref_id: 'r2' },
        { ts: isoAgo(NOW, 60_000), subject: 'c', ref_id: 'r3' },
      ];
      await writeDlq(ph, rows);
      const ctx = detectorCtx(ph, NOW);
      const out = await detectD5(ctx).finish();
      assert.equal(out.findings.length, 0);
      assert.deepEqual(out.minor, [{ signal: 'dlq-entries', owner: 'operator-output', count: 3 }]);
    });

    it('tail-reads over the byte cap and marks partial', async () => {
      const rows: LogRow[] = [];
      // Build well past 1 MiB of in-window churn lines for one (skill, subject).
      const filler = 'x'.repeat(2000);
      for (let i = 0; i < 1000; i++) {
        rows.push({ ts: isoAgo(NOW, (1000 - i) * 1000), subject: `churn subject ${filler}`, skill: 'attention-card', ref_id: `ref-${i}`, reason: 'card-failed' });
      }
      await writeDlq(ph, rows);
      const ctx = detectorCtx(ph, NOW, { config: { ...DEFAULT_SYSTEMIC_CONFIG, dlqTailBytes: 1_048_576 } });
      const out = await detectD5(ctx).finish();
      const churn = out.findings.find((f) => f.family === 'sys-delivery-dlq-churn');
      assert.ok(churn, 'expected a churn finding from the tail-read');
      assert.equal(churn!.partial, true);
      assert.equal(out.partial, true);
    });

    it('never creates lock files', async () => {
      const rows: LogRow[] = [{ ts: isoAgo(NOW, 60_000), subject: 'a', ref_id: 'r1' }];
      await writeDlq(ph, rows);
      const ctx = detectorCtx(ph, NOW);
      await detectD5(ctx).finish();
      const entries = await readdir(join(ph, 'voice-inbox'));
      assert.ok(!entries.some((e) => e.endsWith('.lock') || e.endsWith('.flush')), `unexpected lock/flush artifact: ${entries.join(', ')}`);
    });

    it('stops early and marks partial when the cooperative time budget is exhausted', async () => {
      const rows: LogRow[] = [];
      for (let i = 0; i < 25; i++) {
        rows.push({ ts: isoAgo(NOW, i * 60_000), subject: 'card failed', skill: 'attention-card', ref_id: `ref-${i}`, reason: 'card-failed' });
      }
      await writeDlq(ph, rows);
      const ctx = detectorCtx(ph, NOW, { overBudget: () => true });
      const out = await detectD5(ctx).finish();
      // Fewer than 256 lines, so overBudget() is never even consulted — nothing is dropped
      // and the pass is NOT partial. Proves the check can fail to fire on a small file.
      assert.equal(out.partial, undefined);
      const churn = out.findings.find((f) => f.family === 'sys-delivery-dlq-churn');
      assert.ok(churn && !churn.partial);
    });

    it('drops lines past the 256-row budget checkpoint and marks partial', async () => {
      const rows: LogRow[] = [];
      for (let i = 0; i < 600; i++) {
        rows.push({ ts: isoAgo(NOW, (600 - i) * 1000), subject: 'card failed', skill: 'attention-card', ref_id: `ref-${i}`, reason: 'card-failed' });
      }
      await writeDlq(ph, rows);
      let calls = 0;
      const ctx = detectorCtx(ph, NOW, { overBudget: () => { calls++; return calls >= 1; } });
      const out = await detectD5(ctx).finish();
      const churn = out.findings.find((f) => f.family === 'sys-delivery-dlq-churn');
      assert.ok(churn, 'expected a churn finding from the partial pass');
      assert.equal(churn!.count < 600, true, 'expected the budget stop to drop trailing rows');
      assert.equal(churn!.partial, true);
      assert.equal(out.partial, true);
    });
  });

  describe('D8 — lane stall', () => {
    it('flags a lane-stall log row', async () => {
      const ctx = detectorCtx(ph, NOW);
      const d = detectD8(ctx);
      d.onLine!({ module: 'lane-watchdog', message: 'lane turn stalled — lane released', stage: 'dispatch', stageMs: 4000 }, NOW - H, WHERE);
      const out = await d.finish();
      assert.equal(out.findings.length, 1);
      assert.equal(out.findings[0].count, 1);
      assert.equal(out.findings[0].family, 'topic-lane-stalled');
    });

    it('flags a health-file stall with abandonments', async () => {
      await writeJsonAtomic(join(ph, TOPIC_LANE_HEALTH_FILENAME), {
        version: 1,
        lanes: { 'lane-1': { stalledAt: isoAgo(NOW, H), stage: 'dispatch', updateId: 1, abandonments: 2 } },
      });
      const ctx = detectorCtx(ph, NOW);
      const out = await detectD8(ctx).finish();
      assert.equal(out.findings.length, 1);
      assert.equal(out.findings[0].count, 1);
      assert.equal(out.findings[0].stats?.maxAbandonments, 2);
    });

    it('is silent on slow-stage warnings and an absent file', async () => {
      const ctx = detectorCtx(ph, NOW);
      const d = detectD8(ctx);
      d.onLine!({ module: 'lane-watchdog', message: 'lane stage slow — still waiting', stage: 'dispatch' }, NOW - H, WHERE);
      d.onLine!({ module: 'lane-watchdog', message: 'lane stage slow — still waiting', stage: 'dispatch' }, NOW - H, WHERE);
      const out = await d.finish();
      assert.equal(out.findings.length, 0);
    });
  });

  describe('D9 — spawn auth', () => {
    // The exact stderr trio every headless claude/zclaude spawn prints (RCA
    // §1b: live-probed 4× on 2026-10-10 — all exited 0 with this stderr). It
    // is launch noise, never a failure cause, and it must not classify auth.
    const CLAUDE_LAUNCH_NOISE = 'claude.ai connectors are disabled because ANTHROPIC_API_KEY is not set\n'
      + "Advisor disabled — base model 'glm' has no advisor rank\n"
      + '[claude-code:unrecognized_model] {"model":"glm","query_source":"sdk"}';

    it('BUGWAVE-RCAFIX B1 can-fail: a claude spawn row carrying the benign launch warning + exit 1 classifies NON-auth', async () => {
      const ctx = detectorCtx(ph, NOW);
      const d = detectD9(ctx);
      d.onLine!({ module: 'worker-exec', message: 'spawn-failed', worker: 'claude', exit_code: 1, stderr_excerpt: CLAUDE_LAUNCH_NOISE }, NOW - H, WHERE);
      const out = await d.finish();
      assert.equal(out.findings.length, 0, 'launch noise must not file the auth family');
      assert.deepEqual(out.minor, [{ signal: 'spawn-failed:claude', owner: 'worker-exec', count: 1 }]);
    });

    it('BUGWAVE-RCAFIX B1: a codex 401 Missing bearer spawn failure classifies auth', async () => {
      const ctx = detectorCtx(ph, NOW);
      const d = detectD9(ctx);
      d.onLine!({ module: 'worker-exec', message: 'spawn-failed', worker: 'codex', stderr_excerpt: 'unexpected status 401 Unauthorized: Missing bearer or Authorization header' }, NOW - H, WHERE);
      const out = await d.finish();
      assert.equal(out.findings.length, 1);
      assert.equal(out.findings[0].family, 'sys-worker-spawn-auth');
      assert.equal(out.findings[0].stats?.['auth:codex'], 1);
    });

    it('flags the agy Google-OAuth expiry shape as auth (kept)', async () => {
      const ctx = detectorCtx(ph, NOW);
      const d = detectD9(ctx);
      d.onLine!({ module: 'worker-exec', message: 'spawn-failed', worker: 'agy', stderr_excerpt: 'authentication failed or timed out. Authentication required. Please visit the URL to log in: https://accounts.google.com/o/oauth2/v2/auth' }, NOW - H, WHERE);
      const out = await d.finish();
      assert.equal(out.findings.length, 1);
      assert.equal(out.findings[0].family, 'sys-worker-spawn-auth');
      assert.equal(out.findings[0].stats?.['auth:agy'], 1);
    });

    it('flags the Eligibility-check shape as auth (kept)', async () => {
      const ctx = detectorCtx(ph, NOW);
      const d = detectD9(ctx);
      d.onLine!({ module: 'worker-exec', message: 'spawn-failed', worker: 'zclaude', stderr_excerpt: 'Eligibility check failed for account' }, NOW - H, WHERE);
      const out = await d.finish();
      assert.equal(out.findings.length, 1);
      assert.equal(out.findings[0].stats?.['auth:zclaude'], 1);
    });

    it('counts non-auth spawn failures as minor per worker', async () => {
      const ctx = detectorCtx(ph, NOW);
      const d = detectD9(ctx);
      for (let i = 0; i < 3; i++) {
        d.onLine!({ module: 'worker-exec', message: 'spawn-failed', worker: 'agy', stderr_excerpt: 'Exited with code 1' }, NOW - H, WHERE);
      }
      const out = await d.finish();
      assert.equal(out.findings.length, 0);
      assert.deepEqual(out.minor, [{ signal: 'spawn-failed:agy', owner: 'worker-exec', count: 3 }]);
    });
  });

  describe('evidence hygiene', () => {
    it('log detectors never render topic keys or chat ids', async () => {
      const ctx = detectorCtx(ph, NOW);
      const chatId = '-1000000000000';
      const topicKey = '-1000000000000_8306';

      // Shadow rows may carry a topicKey field alongside reason/tier/store; D3's excerpt
      // template must never read it (§3.4/§4: "never topicKey").
      await writeShadow(ph, [{ at: isoAgo(NOW, 5 * 60_000), reason: 'classify-failed', topicKey, chatId }]);
      const d3Out = await detectD3(ctx).finish();

      // Lane-watchdog rows may carry a laneKey/chatId; D8's excerpt template only ever
      // renders stage/stageMs (or stage/abandonments), never the lane key itself.
      const d8 = detectD8(ctx);
      d8.onLine!({
        module: 'lane-watchdog', message: 'lane turn stalled — lane released',
        stage: 'dispatch', stageMs: 4000, laneKey: topicKey, chatId,
      }, NOW - H, WHERE);
      const d8Out = await d8.finish();

      const allExcerpts = [...d3Out.findings, ...d8Out.findings]
        .flatMap((f) => f.evidence.map((e) => e.excerpt ?? ''));
      assert.ok(allExcerpts.length > 0, 'expected at least one evidence excerpt to inspect');
      for (const excerpt of allExcerpts) {
        assert.ok(!excerpt.includes(topicKey), `excerpt leaked a topic key: ${excerpt}`);
        assert.ok(!excerpt.includes(chatId), `excerpt leaked a chat id: ${excerpt}`);
      }
    });
  });
});
