import { describe, it, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'fs';
import { join } from 'path';
import { createTempPaHome, cleanup } from './helpers.js';
import { dictationRecordPath, dictationRoot } from '../src/lib/dictation-records.js';
import { MAINTENANCE_JOBS, jobsForHost, findJob } from '../src/lib/maintenance/registry.js';
import { validateRegistry } from '../src/lib/maintenance/policy.js';
import { PRUNABLE_ARCHIVE_SUFFIXES } from '../src/lib/archive-files.js';
import { AGY_CONVERSATION_FILE_RE } from '../src/lib/session-gc.js';

describe('MAINTENANCE_JOBS registry', () => {
  it('validates against policy.ts without throwing', () => {
    assert.doesNotThrow(() => validateRegistry([...MAINTENANCE_JOBS]));
  });

  // telegram-elimination WP-07 (2026-11-15): the 5 bot-only jobs died with their
  // stores/hosts (bot-self-restart, bot-log-rotation-check, proxy-pool-refresh,
  // dashboard-refresh, delivered-store-compact); the 4 topic-hygiene stubs re-homed
  // to the pa host. 69 (60+9) → 64 (64+0); the 'bot' host value stays in the
  // MaintenanceHost union for frozen readers. 2026-11-16: +session-copies-gc (follow-ups v2 r9) → 65.
  // 2026-11-17 (telegram residue wean WP-3): the 4 unbound ex-bot stubs (alert-digest,
  // grounding-check, registry-content-watch, model-override-sweep) were deleted → 61.
  // 2026-11-23 (pdur wave WP-C): +push-flow-resume (durable push-flow kill recovery) → 61.
  // 2026-11-24 (dictation-grounding wp2, carried to the trunk 2026-11-25): +name-corpus-refresh → 62.
  // 2026-11-23 (account-isolation W2 WP-12): +knowledge-publish (common-space publication) → 63.
  // 2026-11-27 (idle-restart carry, build-host build+verify PASS): +inbox-idle-restart (macOS voice-inbox idle restart) → 64.
  // 2026-11-28 (model-arrival autopilot): +model-arrival-autopilot (self-provisioning + retired-route self-heal) → 65.
  // 2026-11-30 (bus-unify P7): +bus-ingest (cross-machine link: inbound gate, receipts, outbox) → 66.
  // 2026-12-05 (branch-merge-flow WP-17): +release-nightly, +flow-watch, +flow-pullback → 69.
  // 2026-12-06 (model-slot-reap): +model-slot-reap (leaked model-concurrency slot claims) → 70.
  // 2026-12-09 (machine exchange): +flow-exchange (machines share framework changes every 15 min) → 71.
  it('registry declares 71 jobs (71 pa + 0 bot) with the expected names', () => {
    assert.equal(MAINTENANCE_JOBS.length, 71);
    const names = MAINTENANCE_JOBS.map((j) => j.name).sort();
    assert.deepEqual(names, [
      'alert-census',
      'alert-state-gc',
      'archive-prune',
      'async-escalation-router',
      'async-work-reconciler',
      'auth-answer-reap',
      'backlog-fragments-drain',
      'blackboard-purge',
      'bus-deliver',
      'bus-drain',
      'bus-ingest',
      'bus-prune',
      'c-disk-floor-watchdog',
      'cli-model-catalog',
      'clobber-sentinel',
      'condition-resume-watch',
      'cooldown-recovery-probe',
      'daily-recon',
      'delivery-dlq-retention',
      'dictation-app-profile-review',
      'dictation-prune',
      'end-of-day-commit',
      'flow-exchange',
      'flow-pullback',
      'flow-watch',
      'inbox-idle-restart',
      'integrations-health',
      'knowledge-publish',
      'lane-progress-watch',
      'lane-silence-watchdog',
      'model-arrival-autopilot',
      'model-profile-recalibrate',
      'model-profile-research',
      'model-router-cooldown-normalize',
      'model-slot-reap',
      'name-corpus-refresh',
      'nonpaged-pool-watch',
      'observations-prune',
      'orchestration-turn-close',
      'orphan-edit-watch',
      'orphan-ledger-prune',
      'orphan-worker-reap',
      'push-flow-resume',
      'quota-poll',
      'quota-source-drift',
      'rate-limit-interpreter',
      'recall-index',
      'redteam-recurring',
      'release-nightly',
      'reminder-resume-drain',
      'reminders-liveness',
      'reservation-gc',
      'restore-drill',
      'review-conflict-buttons',
      'routing-policy-audit',
      'routing-policy-cycle',
      'self-improver-monthly-digest',
      'self-improver-review',
      'session-copies-gc',
      'session-gc',
      'shared-tmp-sweep',
      'skill-engagement-audit',
      'skill-log-rotate',
      'staleness-check',
      'thread-brain-turns',
      'voice-attachment-gc',
      'voice-inbox-fallback',
      'watch-jobs-runner',
      'weekly-learn',
      'worker-edit-audit-sweep',
      'worker-tee-gc',
    ]);
  });

  it('bus-ingest is declared for host pa, 30 s cadence, non-destructive, never shed, no targets (P7)', () => {
    const job = findJob('bus-ingest');
    assert.ok(job, 'bus-ingest should exist');
    assert.equal(job!.host, 'pa');
    assert.equal(job!.everyMs, 30_000);
    assert.equal(job!.destructive, false);
    assert.equal(job!.shedWhenDegraded, false);
    assert.deepEqual(job!.targets, []);
    const names = MAINTENANCE_JOBS.map((j) => j.name);
    assert.equal(names.indexOf('bus-ingest'), names.indexOf('bus-prune') + 1, 'registered right after bus-prune');
  });

  it('splits jobs correctly by host (71 pa, 0 bot)', () => {
    assert.equal(jobsForHost('pa').length, 71);
    assert.equal(jobsForHost('bot').length, 0);
    assert.deepEqual(jobsForHost('bot').map((j) => j.name), []);
  });

  it('knowledge-publish is declared for host pa, 15m cadence, destructive, never shed, one common-space target (WP-12)', () => {
    const job = findJob('knowledge-publish');
    assert.ok(job, 'knowledge-publish should exist');
    assert.equal(job!.host, 'pa');
    assert.equal(resolveEvery(job!), 15 * 60_000);
    assert.equal(job!.destructive, true);
    assert.equal(job!.shedWhenDegraded, true);
    assert.equal(job!.targets.length, 1);
    const t = job!.targets[0];
    assert.equal(t.action, 'delete');
    assert.equal(t.ownership, 'pa-owned');
    assert.equal(t.maxAgeMs, 60_000);
    // Set membership over flat basenames: content copies and the manifest
    // match; nested paths, non-md/json and tmp siblings never do.
    assert.ok(t.match.test('Common - Family.md'));
    assert.ok(t.match.test('MANIFEST.json'));
    assert.equal(t.match.test('photo.txt'), false);
    assert.equal(t.match.test('sub/nested.md'), false);
    assert.equal(t.match.test('Common - Family.md.tmp'), false);
    // The stores live in spaces/ root — outside the target's resolved dir
    // (commonSpaceDir) — so the flat *.json match never sees them.
    assert.equal(t.resolve().endsWith(join('spaces', 'common')), true);
    assert.ok(t.note, 'the set-membership selection must be declared in the target note');
    assert.ok(t.evidence.includes('2026-11-23'), 'the evidence line is dated');
  });

  it('push-flow-resume is declared for host pa, 15m cadence, runWhen always, never shed (pdur WP-C)', () => {
    const job = findJob('push-flow-resume');
    assert.ok(job, 'push-flow-resume should exist');
    assert.equal(job!.host, 'pa');
    assert.equal(resolveEvery(job!), 900_000);
    assert.deepEqual(job!.targets, [], 'respawns only — journal files are the runner’s, never retention');
    assert.equal(job!.destructive, false);
    assert.equal(job!.shedWhenDegraded, false, 'recovery work must not shed');
    assert.equal(job!.runWhen, 'always');
  });

  it('daily-recon registered for pa with 15m cadence', () => {
    const job = findJob('daily-recon');
    assert.ok(job, 'daily-recon should exist');
    assert.equal(job!.host, 'pa');
    assert.equal(resolveEvery(job!), 900_000);
    assert.deepEqual(job!.targets, [], 'phase 1 is a read-only sweep — no retention targets');
    assert.equal(job!.destructive, false);
    assert.equal(job!.shedWhenDegraded, true);
  });

  it('orphan-edit-watch registered for pa with a 24h cadence and no targets', () => {
    const job = findJob('orphan-edit-watch');
    assert.ok(job, 'orphan-edit-watch should exist');
    assert.equal(job!.host, 'pa');
    assert.equal(resolveEvery(job!), 86_400_000);
    assert.deepEqual(job!.targets, [], 'surface-only — own-state writes are not retention');
    assert.equal(job!.destructive, false);
    assert.equal(job!.shedWhenDegraded, true);
  });

  it('lane-progress-watch is declared for host pa with a 30m cadence, no targets, never destructive', () => {
    const job = findJob('lane-progress-watch');
    assert.ok(job, 'lane-progress-watch should exist');
    assert.equal(job!.host, 'pa');
    assert.equal(resolveEvery(job!), 1_800_000);
    assert.deepEqual(job!.targets, [], 'observe-and-card — own-state writes are not retention');
    assert.equal(job!.destructive, false);
    assert.equal(job!.shedWhenDegraded, true);
  });

  it('backlog-fragments-drain registered for pa with a 3-minute cadence and no targets', () => {
    const job = findJob('backlog-fragments-drain');
    assert.ok(job, 'backlog-fragments-drain should exist');
    assert.equal(job!.host, 'pa');
    assert.equal(resolveEvery(job!), 180_000);
    assert.deepEqual(job!.targets, [], 'surface-only — own-state writes are not retention');
    assert.equal(job!.destructive, false);
    assert.equal(job!.shedWhenDegraded, false);
  });

  it('bus-deliver is declared for host pa with a 30s cadence and no targets', () => {
    const job = findJob('bus-deliver');
    assert.ok(job, 'bus-deliver should exist');
    assert.equal(job!.host, 'pa');
    assert.equal(resolveEvery(job!), 30_000);
    assert.deepEqual(job!.targets, [], 'injection stamps existing state — not retention');
    assert.equal(job!.destructive, false);
    assert.equal(job!.shedWhenDegraded, true);
  });

  it('recall-index is declared for host pa with a 10-minute cadence and no targets', () => {
    const job = findJob('recall-index');
    assert.ok(job, 'recall-index should exist');
    assert.equal(job!.host, 'pa');
    assert.equal(resolveEvery(job!), 600_000);
    assert.deepEqual(job!.targets, []);
    assert.equal(job!.destructive, false);
    assert.equal(job!.shedWhenDegraded, true);
  });

  it('bot-self-restart is GONE from the registry (telegram-elimination WP-07)', () => {
    assert.equal(findJob('bot-self-restart'), undefined);
    assert.equal(findJob('bot-log-rotation-check'), undefined);
    assert.equal(findJob('proxy-pool-refresh'), undefined);
    assert.equal(findJob('dashboard-refresh'), undefined);
    assert.equal(findJob('delivered-store-compact'), undefined);
  });

  it('model-slot-reap is declared for host pa, 5-minute cadence, destructive, one dot-digits slot target', () => {
    const job = findJob('model-slot-reap');
    assert.ok(job, 'model-slot-reap should exist');
    assert.equal(job!.host, 'pa');
    assert.equal(resolveEvery(job!), 5 * 60_000);
    assert.equal(job!.destructive, true);
    assert.equal(job!.shedWhenDegraded, true);
    assert.equal(job!.targets.length, 1);
    const t = job!.targets[0];
    // Tags may contain dots — the anchor is the trailing slot index only.
    assert.ok(t.match.test('opencode-opencode_deepseek-v4.1-flash-free.1'));
    assert.ok(t.match.test('claude-default.3'));
    assert.equal(t.match.test('not-a-slot'), false);
    assert.equal(t.action, 'delete');
    assert.equal(t.ownership, 'pa-owned');
    assert.ok(t.evidence.includes('model-concurrency.ts'), 'evidence names the sole writer');
    assert.ok(t.note, 'the liveness-based selection must be declared in the target note');
  });

  function resolveEvery(job: (typeof MAINTENANCE_JOBS)[number]): number {
    return typeof job.everyMs === 'function' ? job.everyMs() : job.everyMs;
  }

  it('locks the declared cadence for the 1-minute jobs', () => {
    for (const name of ['orphan-worker-reap', 'blackboard-purge', 'staleness-check', 'watch-jobs-runner']) {
      const job = findJob(name);
      assert.ok(job, `${name} should exist`);
      assert.equal(resolveEvery(job!), 60_000, `${name} cadence`);
    }
    assert.equal(findJob('watch-jobs-runner')!.host, 'pa');
  });

  it('locks the declared cadence for the 1-hour jobs', () => {
    for (const name of ['skill-log-rotate', 'archive-prune', 'alert-state-gc']) {
      const job = findJob(name);
      assert.ok(job, `${name} should exist`);
      assert.equal(resolveEvery(job!), 3_600_000, `${name} cadence`);
    }
  });

  it('locks session-gc at 6h, skill-log-rotate at 1h, and weekly-learn at 7d', () => {
    assert.equal(resolveEvery(findJob('session-gc')!), 21_600_000);
    assert.equal(resolveEvery(findJob('skill-log-rotate')!), 3_600_000);
    assert.equal(resolveEvery(findJob('weekly-learn')!), 604_800_000);
    assert.equal(resolveEvery(findJob('alert-census')!), 86_400_000);
    assert.equal(findJob('skill-log-rotate')!.host, 'pa');
  });

  it('review-conflict-buttons is declared for host pa with a 24h cadence and no targets', () => {
    const job = findJob('review-conflict-buttons');
    assert.ok(job, 'review-conflict-buttons should exist');
    assert.equal(job!.host, 'pa');
    assert.equal(resolveEvery(job!), 86_400_000);
    assert.deepEqual(job!.targets, []);
    assert.equal(job!.destructive, false);
    assert.equal(job!.shedWhenDegraded, true);
  });

  it('skill-engagement-audit is declared for host pa with a 30-day cadence and no targets', () => {
    const job = findJob('skill-engagement-audit');
    assert.ok(job, 'skill-engagement-audit should exist');
    assert.equal(job!.host, 'pa');
    assert.equal(resolveEvery(job!), 2_592_000_000);
    assert.deepEqual(job!.targets, []);
    assert.equal(job!.destructive, false);
    assert.equal(job!.shedWhenDegraded, true);
  });

  it('watch-jobs-runner is declared for host pa, 60s cadence, one row-level target, never shed', () => {
    const job = findJob('watch-jobs-runner');
    assert.ok(job, 'watch-jobs-runner should exist');
    assert.equal(job!.host, 'pa');
    assert.equal(resolveEvery(job!), 60_000);
    assert.equal(job!.destructive, true);
    assert.equal(job!.shedWhenDegraded, false);
    assert.equal(job!.targets.length, 1);
    assert.ok(job!.targets[0].match.test('watch-jobs.json'));
    assert.equal(job!.targets[0].match.test('watch-jobs.json.bak'), false);
    assert.ok(job!.targets[0].note, 'row-level expiry must be declared in the target note');
  });

  it('model-router-cooldown-normalize is declared for host pa, daily, destructive, shadow + telemetry targets', () => {
    const job = findJob('model-router-cooldown-normalize');
    assert.ok(job, 'model-router-cooldown-normalize should exist');
    assert.equal(job!.host, 'pa');
    assert.equal(resolveEvery(job!), 86_400_000);
    assert.equal(job!.destructive, true);
    assert.equal(job!.shedWhenDegraded, true);
    assert.equal(job!.targets.length, 2);
    assert.ok(job!.targets[0].match.test('model-router-shadow.jsonl'));
    assert.equal(job!.targets[0].match.test('model-router-shadow.jsonl.bak'), false);
    assert.equal(job!.targets[0].action, 'delete');
    assert.equal(job!.targets[0].ownership, 'pa-owned');
    assert.ok(job!.targets[1].match.test('model-router-telemetry.jsonl'));
    assert.equal(job!.targets[1].match.test('model-router-telemetry.jsonl.bak'), false);
    assert.equal(job!.targets[1].action, 'delete');
    assert.equal(job!.targets[1].ownership, 'pa-owned');
  });

  it('delivery-dlq-retention is declared for host pa, daily, destructive, one per-line 30d archive target', () => {
    const job = findJob('delivery-dlq-retention');
    assert.ok(job, 'delivery-dlq-retention should exist');
    assert.equal(job!.host, 'pa');
    assert.equal(resolveEvery(job!), 86_400_000);
    assert.equal(job!.destructive, true);
    assert.equal(job!.shedWhenDegraded, true);
    assert.equal(job!.targets.length, 1);
    const t = job!.targets[0];
    assert.ok(t.match.test('delivery-dlq.jsonl'));
    assert.equal(t.match.test('delivery-dlq.jsonl.lock'), false, 'fail-closed: lock siblings never match');
    assert.equal(t.match.test('delivery-dlq.jsonl.tmp'), false, 'fail-closed: tmp siblings never match');
    assert.equal(t.action, 'archive');
    assert.equal(t.ownership, 'pa-owned');
    assert.equal(t.maxAgeMs, 30 * 86_400_000);
    assert.ok(t.note, 'per-line selection must be declared in the target note');
  });

  it('self-improver-review is declared for host pa, 60s cadence, destructive, never shed, one store target', () => {
    const job = findJob('self-improver-review');
    assert.ok(job, 'self-improver-review should exist');
    assert.equal(job!.host, 'pa');
    assert.equal(resolveEvery(job!), 60_000);
    assert.equal(job!.destructive, true);
    assert.equal(job!.shedWhenDegraded, false);
    assert.equal(job!.targets.length, 1);
    assert.ok(job!.targets[0].match.test('self-improver-reviews.json'));
    assert.equal(job!.targets[0].match.test('self-improver-reviews.json.corrupt-1789000000000'), false);
    assert.equal(job!.targets[0].action, 'delete');
    assert.equal(job!.targets[0].ownership, 'pa-owned');
  });

  it('integrations-health registered for pa with a 24h cadence and no targets', () => {
    const job = findJob('integrations-health');
    assert.ok(job, 'integrations-health should exist');
    assert.equal(job!.host, 'pa');
    assert.equal(resolveEvery(job!), 86_400_000);
    assert.deepEqual(job!.targets, []);
    assert.equal(job!.destructive, false);
    assert.equal(job!.shedWhenDegraded, true);
  });

  it('quota-source-drift is declared for host pa, 5-minute cadence, non-destructive, no targets (AI-413 WP-1)', () => {
    const job = findJob('quota-source-drift');
    assert.ok(job, 'quota-source-drift should exist');
    assert.equal(job!.host, 'pa');
    assert.equal(resolveEvery(job!), 300_000);
    assert.deepEqual(job!.targets, [], 'report-only alert family — own-state writes are not retention');
    assert.equal(job!.destructive, false);
    assert.equal(job!.shedWhenDegraded, true);
    assert.ok(job!.description.includes('quota-source-drift'), 'description names the alert family');
    assert.ok(job!.description.includes('2026-10-05'), 'description carries dated evidence');
  });

  it('rate-limit-interpreter is declared for host pa, 24-hour cadence, non-destructive, no targets', () => {
    const job = findJob('rate-limit-interpreter');
    assert.ok(job, 'rate-limit-interpreter should exist');
    assert.equal(job!.host, 'pa');
    assert.equal(resolveEvery(job!), 86_400_000);
    assert.deepEqual(job!.targets, [], 'cursor + own-state writes are not retention');
    assert.equal(job!.destructive, false);
    assert.equal(job!.shedWhenDegraded, true);
  });

  it('observations-prune is declared for host pa, 5-minute cadence, destructive, one target matching writer files', () => {
    const job = findJob('observations-prune');
    assert.ok(job, 'observations-prune should exist');
    assert.equal(job!.host, 'pa');
    assert.equal(resolveEvery(job!), 300_000);
    assert.equal(job!.destructive, true);
    assert.equal(job!.shedWhenDegraded, true);
    assert.equal(job!.targets.length, 1);
    assert.ok(job!.targets[0].match.test('claude@demo-repo#1.jsonl'));
    assert.ok(job!.targets[0].match.test('dispatch-0123456789ab.jsonl'));
    assert.ok(job!.targets[0].match.test('x.jsonl.prune-1789000000000'));
    assert.equal(job!.targets[0].match.test('notes.txt'), false);
  });

  it('orphan-ledger-prune is declared for host pa, daily cadence, destructive, two targets', () => {
    const job = findJob('orphan-ledger-prune');
    assert.ok(job, 'orphan-ledger-prune should exist');
    assert.equal(job!.host, 'pa');
    assert.equal(resolveEvery(job!), 86_400_000);
    assert.equal(job!.destructive, true);
    assert.equal(job!.shedWhenDegraded, true);
    assert.equal(job!.targets.length, 2);
    assert.ok(job!.targets[0].match.test('orphan-ledger.jsonl'));
    assert.equal(job!.targets[1].match.test('orphan-ledger.jsonl'), false);
    assert.ok(job!.targets[1].match.test('orphan-ledger.jsonl.prune-1789000000000'));
    assert.equal(job!.targets[1].match.test('reservations.json'), false);
  });

  it('self-improver-monthly-digest is declared for host pa, 6h tick, destructive, one target (AI-430)', () => {
    const job = findJob('self-improver-monthly-digest');
    assert.ok(job, 'self-improver-monthly-digest should exist');
    assert.equal(job!.host, 'pa');
    assert.equal(resolveEvery(job!), 6 * 3_600_000);
    assert.equal(job!.destructive, true);
    assert.equal(job!.targets.length, 1);
    assert.ok(job!.targets[0].match.test('self-improver-monthly-digest.json'));
    assert.equal(job!.targets[0].match.test('self-improver-audit.jsonl'), false);
  });

  it('locks the declared destructive set across both hosts', () => {
    const destructive = MAINTENANCE_JOBS.filter((j) => j.destructive).map((j) => j.name).sort();
    assert.deepEqual(destructive, [
      'alert-state-gc',
      'archive-prune',
      'auth-answer-reap',
      'bus-prune',
      'cooldown-recovery-probe',
      'delivery-dlq-retention',
      'dictation-prune',
      'knowledge-publish',
      'model-router-cooldown-normalize',
      'model-slot-reap',
      'observations-prune',
      'orphan-ledger-prune',
      'orphan-worker-reap',
      'reservation-gc',
      'routing-policy-cycle',
      'self-improver-monthly-digest',
      'self-improver-review',
      'session-copies-gc',
      'session-gc',
      'shared-tmp-sweep',
      'skill-log-rotate',
      'voice-attachment-gc',
      'watch-jobs-runner',
      'worker-edit-audit-sweep',
      'worker-tee-gc',
    ]);
  });

  it("archive-prune's match mirrors the real PRUNABLE_ARCHIVE_SUFFIXES allowlist", () => {
    const job = findJob('archive-prune')!;
    const target = job.targets[0];
    for (const suffix of PRUNABLE_ARCHIVE_SUFFIXES) {
      assert.ok(target.match.test('2026-01-01-000000' + suffix), `should match ${suffix}`);
    }
    assert.equal(target.match.test('2026-01-01-000000-conversation-history.jsonl'), false);
  });

  it("session-gc's agy target match is AGY_CONVERSATION_FILE_RE", () => {
    const job = findJob('session-gc')!;
    const agyTarget = job.targets.find((t) => t.ownership === 'external-no-retention' && t.action === 'delete')!;
    assert.equal(agyTarget.match, AGY_CONVERSATION_FILE_RE);
    assert.ok(agyTarget.match.test('12345678-1234-1234-1234-123456789012.pb'));
    assert.ok(agyTarget.match.test('12345678-1234-1234-1234-123456789012.db'));
    assert.equal(agyTarget.match.test('index.pb'), false);
  });

  it('findJob resolves known names across both hosts and returns undefined for unknown ones', () => {
    assert.equal(findJob('session-gc')?.name, 'session-gc');
    assert.equal(findJob('alert-census')?.name, 'alert-census');
    assert.equal(findJob('nope'), undefined);
  });

  it('docs admission rule present in maintenance-jobs doc', () => {
    // __dirname there is pa/dist/tests — walk back up to the repo root (the
    // timer-inventory.test.ts pattern; pa tests run compiled from dist).
    const docPath = join(__dirname, '..', '..', '..', 'docs', 'maintenance-jobs.md');
    // Prose is line-wrapped — match against whitespace-normalized text so the
    // needles survive re-wrapping.
    const doc = readFileSync(docPath, 'utf8').replace(/\s+/g, ' ');
    // The frozen admission rule (Wave-2 SPEC §3.2, landed by WP-C) — the doc
    // is the rule's single home; this pin keeps it from silently drifting.
    assert.ok(
      doc.includes('extending a registry entry (a drain source, a recon phase) beats adding a job'),
      'the admission rule sentence must stay in docs/maintenance-jobs.md',
    );
    // WP-C (2026-09-12): the backlog-fragments-drain catalog section is
    // documented (WP-E lands before this gate in the build order).
    assert.ok(
      doc.includes('backlog-fragments-drain'),
      'the drain must be documented in docs/maintenance-jobs.md',
    );
    // Registry-derived but NOT self-maintaining ("cannot go stale" died with
    // model-slot-reap, 2026-12-06): adding or removing a job requires, in ONE
    // change — (1) the registry table entry, (2) this test's count/name pins,
    // (3) the counts line + dated clause in docs/maintenance-jobs.md.
    const paHostCount = MAINTENANCE_JOBS.filter((j) => j.host === 'pa').length;
    const botHostCount = MAINTENANCE_JOBS.filter((j) => j.host === 'bot').length;
    assert.ok(
      doc.includes(`Registry total, both hosts: ${MAINTENANCE_JOBS.length} (${paHostCount} pa + ${botHostCount} bot)`) &&
        doc.includes(`${paHostCount} pa-host jobs`),
      'the counts line must carry the current registry-derived totals',
    );
    // The consolidated family has its own section naming every source.
    for (const needle of ['`queue-drain`', '`requeue`', '`reminder-resume`', '`topic-task`', '`dlq`']) {
      assert.ok(doc.includes(needle), `the queue-drain section must name '${needle}'`);
    }
  });

  // --- dictation-prune (dictation-bubble WP-2, 2026-11-02) -------------------
  // The prune is destructive, so its retention contract is pinned twice: the
  // declared target shape (fail-closed match, dated evidence, 24 h) and the
  // REAL run() behaviour over a temp PA_HOME.
  describe('dictation-prune', () => {
    let tempDir: string;
    let root: string;

    beforeEach(async () => {
      tempDir = await createTempPaHome();
      root = dictationRoot();
      mkdirSync(root, { recursive: true });
    });

    afterEach(async () => {
      await cleanup(tempDir);
    });

    /** Write one record in the pinned D1 key order (the same shape the vi
     *  server and the drain write) plus its clip. */
    function writeRecord(
      id: string,
      state: 'pending' | 'transcribing' | 'done' | 'failed',
      updatedAt: string,
      extra: { text?: string; error?: string } = {}
    ): void {
      mkdirSync(join(root, id), { recursive: true });
      const rec = {
        v: 1,
        id,
        tenant_id: 'tenant-1',
        state,
        created_at: updatedAt,
        updated_at: updatedAt,
        audio_ext: '.m4a',
        duration_ms: null,
        text: extra.text ?? null,
        error: extra.error ?? null,
      };
      writeFileSync(dictationRecordPath(root, id), `${JSON.stringify(rec)}\n`);
      writeFileSync(join(root, id, 'audio.m4a'), Buffer.alloc(16, 1));
    }

    it('declares a fail-closed 24h delete target with dated evidence', () => {
      const job = findJob('dictation-prune');
      assert.ok(job, 'dictation-prune should exist');
      assert.equal(job!.host, 'pa');
      assert.equal(resolveEvery(job!), 86_400_000);
      assert.equal(job!.destructive, true);
      assert.equal(job!.shedWhenDegraded, true);
      assert.equal(job!.targets.length, 1);
      const t = job!.targets[0];
      assert.equal(t.maxAgeMs, 86_400_000);
      assert.equal(t.action, 'delete');
      assert.equal(t.ownership, 'pa-owned');
      // Fail-closed: the pattern is anchored to the dictation/<id> shape, so
      // no sibling of the dictation root can ever be selected. NOTE (report,
      // unresolved): the pinned literal's character class excludes 'i'/'c',
      // so it does not match a real `dic-<12hex>` id either — it never selects
      // anything, and the job's own walk (which requires a parseable D1
      // record) is the only deletion path. Kept literal per the brief.
      assert.ok(t.match.test('dictation/0123456789ab'), 'the literal hex shape matches');
      assert.equal(t.match.test('dictation/dic-0123456789ab'), false, 'real dic- ids are outside the literal class');
      assert.equal(t.match.test('dictation'), false);
      assert.equal(t.match.test('files/vi-0123456789ab'), false);
      assert.equal(t.match.test('delivery-dlq.jsonl'), false);
      assert.equal(t.match.test('dictation/0123456789ab/record.json'), false);
      assert.ok(t.evidence.includes('2026-11-02'), 'the evidence line is dated');
      assert.ok(t.note, 'the per-directory selection must be declared in the target note');
    });

    it('deletes terminal dirs older than 24h and keeps pending, transcribing, recent and unreadable ones', async () => {
      const job = findJob('dictation-prune')!;
      const now = Date.now();
      const old = new Date(now - 25 * 3_600_000).toISOString();
      const recent = new Date(now - 3_600_000).toISOString();

      writeRecord('dic-000000000001', 'done', old, { text: 'settled yesterday' });
      writeRecord('dic-000000000002', 'failed', old, { error: 'provider said no' });
      writeRecord('dic-000000000003', 'done', recent, { text: 'just finished' });
      writeRecord('dic-000000000004', 'pending', old);
      writeRecord('dic-000000000005', 'transcribing', old);
      // Unreadable record: fail closed, keep the dir.
      mkdirSync(join(root, 'dic-000000000006'), { recursive: true });
      writeFileSync(dictationRecordPath(root, 'dic-000000000006'), '{ broken');

      const r = await job.run({ now, everyMs: 86_400_000 });
      assert.equal(r.touched, 2, 'exactly the two aged terminal dirs are deleted');
      assert.equal(existsSync(join(root, 'dic-000000000001')), false);
      assert.equal(existsSync(join(root, 'dic-000000000002')), false);
      assert.equal(existsSync(join(root, 'dic-000000000003')), true, 'recent terminal record kept');
      assert.equal(existsSync(join(root, 'dic-000000000004')), true, 'pending record kept');
      assert.equal(existsSync(join(root, 'dic-000000000005')), true, 'transcribing record kept');
      assert.equal(existsSync(join(root, 'dic-000000000006')), true, 'unreadable record kept (fail closed)');

      // Ageing is wall-clock at run time, so a later pass with a later now
      // reaps the record that was recent before — never a fixture absolute.
      const later = now + 25 * 3_600_000;
      const second = await job.run({ now: later, everyMs: 86_400_000 });
      assert.equal(second.touched, 1, 'the now-aged terminal record goes on the later pass');
      assert.equal(existsSync(join(root, 'dic-000000000003')), false);

      const third = await job.run({ now: later, everyMs: 86_400_000 });
      assert.equal(third.touched, 0, 'a repeated pass touches nothing');
    });

    it('an absent dictation dir is a silent no-op, never an error', async () => {
      const job = findJob('dictation-prune')!;
      const r = await job.run({ now: Date.now(), everyMs: 86_400_000 });
      assert.equal(r.touched, 0);
    });
  });
});
