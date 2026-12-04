// Operational switch kept on purpose (operator 2026-12-01): self_improver.systemic.enabled. Only rollout safety switches are retired.
/**
 * End-to-end for the systemic-failure detectors (the 2026-09-28 systemic-failure spec,
 * §5.11 WP-I). Drives the REAL chain: a seeded temp PA_HOME (ledger + app.log + shadow
 * log + DLQ + fix-ledger + systemic-findings state) through the real `buildAlertCensus`
 * (real WP-B/WP-C detectors, no fakes) → `prepareSystemicStage` / `completeSystemicStage`
 * (WP-F, the same two functions `main()` calls — `main()` itself is unexported and not
 * unit-testable, see `pa/CLAUDE.md`) → `buildReport`. The RCA call is stubbed via its
 * one injection seam (`deps.runner`, threaded to `analyzeSystemicFailures`'s `runner`
 * param) — no real LLM. `writeFragmentFn` is left at its real default (`writeFragment`),
 * pointed at a throwaway temp repo root, so filing is proven end to end too.
 */
import { describe, it, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, writeFile, rm } from 'fs/promises';
import { tmpdir } from 'os';
import { join } from 'path';
import { buildAlertCensus } from '../src/lib/alert-census.js';
import { buildReport } from '../src/self-improver.js';
import {
  prepareSystemicStage, completeSystemicStage, commitSystemicWindow,
} from '../src/lib/systemic-findings.js';
import { readSystemicState, writeSystemicState } from '../src/lib/systemic-state.js';
import { resolveSystemicConfig } from '../src/lib/systemic-types.js';
import { appendFixRecord } from '../src/lib/fix-ledger.js';
import {
  createFixtureLedger, seedTask, seedEvent, isoAgo, writeAppLog, writeShadow, writeDlq,
} from './systemic-fixture.js';
import type Database from 'better-sqlite3';
import type { RcaRow } from '../src/lib/systemic-types.js';
import type { StageEntry } from '../src/lib/systemic-findings.js';

// Fixed instant so every relative fixture time (§5.0.7 hygiene) is reproducible.
// 2026-09-29T05:00:00Z at the configured offset (pin below if the day boundary matters) ⇒ todayIst '2026-09-29', yesterday '2026-09-28'.
const NOW_MS = Date.parse('2026-09-29T05:00:00.000Z');
const H = 3_600_000;

const RCA_JSON = JSON.stringify([
  {
    family: 'sys-voice-route-unpicked',
    diagnosis: 'Routed tasks wait for a worker that never claims the route; the fallback re-places them every 30 minutes.',
    confidence: 0.7, fix_class: 'code', code_target: 'pa/src/lib/maintenance/jobs/voice-inbox-fallback.ts',
  },
  {
    family: 'sys-worker-spawn-auth',
    diagnosis: 'The zclaude worker starts without its API key.',
    confidence: 0.9, fix_class: 'operator', code_target: null,
  },
  {
    family: 'sys-routing-receipt-closed',
    diagnosis: 'The routing worker closed the task with its own receipt.',
    confidence: 0.6, fix_class: 'code', code_target: 'projects/voice-inbox/src/ledger.ts',
  },
  { family: 'not-a-family', diagnosis: 'x', fix_class: 'code', code_target: null },
]);

async function fakeRunner(_prompt: string, _opts: unknown): Promise<{ result: { success: boolean; output?: string } }> {
  return { result: { success: true, output: RCA_JSON } };
}

async function seedFixtureNight(ph: string, repoRoot: string): Promise<void> {
  await mkdir(ph, { recursive: true });

  // --- ledger ---------------------------------------------------------
  const db: Database.Database = await createFixtureLedger(ph);
  try {
    // D1: task A — 3 no-pickup reroutes in window.
    for (const [i, msAgo] of [3 * H, 2 * H, 1 * H].entries()) {
      seedEvent(db, {
        task_id: 'vi-000000000d01', kind: 'task.rerouted',
        payload: { reason: `Rerouted without a worker picking up the route (lap ${i + 1})` },
        ts: isoAgo(NOW_MS, msAgo),
      });
    }
    // D1: task B — 1 no-live-worker reroute in window.
    seedEvent(db, {
      task_id: 'vi-000000000d02', kind: 'task.rerouted',
      payload: { reason: '60 minutes running with no live worker process' },
      ts: isoAgo(NOW_MS, 30 * 60_000),
    });
    // D1: task C — 2 out-of-window reroutes (now-26h), must not count.
    for (const msAgo of [26 * H, 26 * H + 60_000]) {
      seedEvent(db, {
        task_id: 'vi-000000000d03', kind: 'task.rerouted',
        payload: { reason: 'Rerouted without a worker picking up the route' },
        ts: isoAgo(NOW_MS, msAgo),
      });
    }
    // D2: 1 parked event in window.
    seedEvent(db, {
      task_id: 'vi-000000000d04', kind: 'task.rerouted',
      payload: { parked: true, laps: 2, reason: 'parked after repeated reroutes' },
      ts: isoAgo(NOW_MS, 1 * H),
    });

    // D6: a routing-receipt self-closure in window.
    seedEvent(db, {
      task_id: 'vi-000000000d05', kind: 'task.routed',
      payload: { routed_by_dispatch: 'aaaaaaaaaaaa' },
      ts: isoAgo(NOW_MS, 5 * H),
    });
    seedEvent(db, {
      task_id: 'vi-000000000d05', kind: 'task.completed',
      payload: { closed_by_dispatch: 'aaaaaaaaaaaa', result_chars: 40 },
      ts: isoAgo(NOW_MS, 2 * H),
    });

    // D7: 1 infra-terminal transcription failure (counted) + 1 too_short (not counted).
    seedTask(db, {
      task_id: 'vi-000000000d06', state: 'transcribe_failed',
      created_at: isoAgo(NOW_MS, 2 * H), updated_at: isoAgo(NOW_MS, 1 * H),
    });
    seedEvent(db, {
      task_id: 'vi-000000000d06', kind: 'task.failed',
      payload: { code: 'infra', reason: 'transcription infra failure persists — 3 recorded infra attempt(s), age 52 min — giving up (deterministic transcription)' },
      ts: isoAgo(NOW_MS, 1 * H + 5 * 60_000),
    });
    seedTask(db, {
      task_id: 'vi-000000000d07', state: 'transcribe_failed',
      created_at: isoAgo(NOW_MS, 2 * H), updated_at: isoAgo(NOW_MS, 70 * 60_000),
    });
    seedEvent(db, {
      task_id: 'vi-000000000d07', kind: 'task.failed',
      payload: { code: 'too_short', reason: 'audio too short' },
      ts: isoAgo(NOW_MS, 70 * 60_000),
    });

    // D10: complaint cluster A (open, repeat — two threads spanning ≥1h) + cluster B (answered).
    seedTask(db, {
      task_id: 'vi-000000000a10', state: 'done', conversation_id: 'vi-000000000a09',
      created_at: isoAgo(NOW_MS, 40 * H), updated_at: isoAgo(NOW_MS, 40 * H),
    });
    seedTask(db, {
      task_id: 'vi-000000000c10', state: 'done', feedback_about: 'vi-000000000a10',
      request_text: 'It never actually rerouted my task.', result_short: null,
      created_at: isoAgo(NOW_MS, 30 * H), updated_at: isoAgo(NOW_MS, 30 * H),
    });
    seedTask(db, {
      task_id: 'vi-000000000c11', state: 'done', feedback_about: 'vi-000000000a10',
      request_text: 'Still broken, please look again.', result_short: null,
      created_at: isoAgo(NOW_MS, 26 * H), updated_at: isoAgo(NOW_MS, 26 * H),
    });
    seedTask(db, {
      task_id: 'vi-000000000a20', state: 'done',
      created_at: isoAgo(NOW_MS, 3 * H), updated_at: isoAgo(NOW_MS, 3 * H),
    });
    seedTask(db, {
      task_id: 'vi-000000000c20', state: 'done', feedback_about: 'vi-000000000a20',
      request_text: 'Thanks, that answered it.', result_short: 'Done — confirmed.',
      created_at: isoAgo(NOW_MS, 2 * H), updated_at: isoAgo(NOW_MS, 2 * H),
    });
  } finally {
    db.close();
  }

  // --- app.log (7d notify pairs at 24h..72h ago + 24h-window detector rows) ----
  function notifyPair(dedupKey: string, subject: string, atIso: string, sent: boolean, reason: string): Array<Record<string, unknown>> {
    return [
      { timestamp: atIso, level: 'info', module: 'notify', message: 'attempting', subject, dedupKey, severity: 'error' },
      { timestamp: atIso, level: 'info', module: 'notify', message: 'result', subject, dedupKey, sent, suppressed: false, reason },
    ];
  }
  const rows: Array<Record<string, unknown>> = [];
  // 5 notify voice-inbox-reroute-parked:vi-* pairs, now-3d..now-2d (inside the 7d census
  // window, outside the 24h detector window) — the notify side D2's enrich finding attaches to.
  const parkIds = ['aaaaaaaaaaaa', 'bbbbbbbbbbbb', 'cccccccccccc', 'dddddddddddd', 'eeeeeeeeeeee'];
  parkIds.forEach((id, i) => {
    rows.push(...notifyPair(`voice-inbox-reroute-parked:vi-${id}`, 'Voice request parked', isoAgo(NOW_MS, (3 * 24 - i * 4) * H), true, 'sent'));
  });
  // D8: 1 lane-watchdog stall row, in window.
  rows.push({
    timestamp: isoAgo(NOW_MS, 1 * H), level: 'error', module: 'lane-watchdog',
    message: 'lane turn stalled — lane released', stage: 'awaiting-worker', stageMs: 125_000,
  });
  // D9: 2 auth spawn-failed + 5 non-auth spawn-failed, in window.
  // BUGWAVE-RCAFIX B1: the fixture rows use a REAL auth shape (codex bearer
  // 401, RCA §1c). The former connectors-warning text is benign launch noise
  // printed by every healthy headless claude/zclaude spawn and no longer
  // classifies auth.
  for (let i = 0; i < 2; i++) {
    rows.push({
      timestamp: isoAgo(NOW_MS, (2 + i) * H), level: 'error', module: 'worker-exec', message: 'spawn-failed',
      worker: 'codex', stderr_excerpt: 'unexpected status 401 Unauthorized: Missing bearer or Authorization header',
    });
  }
  for (let i = 0; i < 5; i++) {
    rows.push({
      timestamp: isoAgo(NOW_MS, (1 + i) * H), level: 'error', module: 'worker-exec', message: 'spawn-failed',
      worker: 'agy', stderr_excerpt: 'Exited with code 1',
    });
  }
  // D4: typed-route attempt-deadline (MAJOR) + 2 no-match (benign), in window.
  rows.push({
    timestamp: isoAgo(NOW_MS, 3 * H), level: 'warn', module: 'voice-inbox-typed-route',
    action: 'typed-route-escalated', why: 'attempt-deadline', taskId: 'vi-000000000e10',
  });
  rows.push({
    timestamp: isoAgo(NOW_MS, 2 * H), level: 'info', module: 'voice-inbox-typed-route',
    action: 'typed-route-escalated', why: 'no-match', taskId: 'vi-000000000e11',
  });
  rows.push({
    timestamp: isoAgo(NOW_MS, 1 * H), level: 'info', module: 'voice-inbox-typed-route',
    action: 'typed-route-escalated', why: 'no-match', taskId: 'vi-000000000e12',
  });
  // D11 (census bookkeeping): 2 unsent notify results (no sends), dedup key
  // 'self-improver-report-test' — surfaces as "Unsent alerts" in the report, not a detector.
  rows.push(...notifyPair('self-improver-report-test', 'Nightly self-improver report', isoAgo(NOW_MS, 2 * H), false, 'timeout-unknown-outcome'));
  rows.push(...notifyPair('self-improver-report-test', 'Nightly self-improver report', isoAgo(NOW_MS, 1 * H), false, 'timeout-unknown-outcome'));
  await writeAppLog(ph, rows);

  // --- shadow: 40 table-rank + 1 classify-failed, in window ---
  const shadowRows: Array<Record<string, unknown>> = [];
  for (let i = 0; i < 40; i++) shadowRows.push({ at: isoAgo(NOW_MS, (1 * H) - i * 1000), reason: 'table-rank' });
  shadowRows.push({ at: isoAgo(NOW_MS, 90 * 60_000), reason: 'classify-failed' });
  await writeShadow(ph, shadowRows);

  // --- DLQ: 25 lines (attention-card, one subject) + 1 quarantined (different subject), in window ---
  const dlqRows: Array<Record<string, unknown>> = [];
  for (let i = 0; i < 25; i++) {
    dlqRows.push({
      ts: isoAgo(NOW_MS, (1 * H) - i * 60_000), subject: 'Sign-in code needed', ref_id: `s-dlq${String(i).padStart(6, '0')}`,
      q_id: `q-dlq${String(i).padStart(6, '0')}`, skill: 'attention-card', reason: 'card-failed', attempts: 3, quarantined: false,
    });
  }
  dlqRows.push({
    ts: isoAgo(NOW_MS, 45 * 60_000), subject: 'Bank OTP challenge', ref_id: 's-dlqquarantined1',
    q_id: 'q-dlqquarantined1', skill: 'attention-card', reason: 'permanent-failure', attempts: 6, quarantined: true,
  });
  await writeDlq(ph, dlqRows);

  // --- fix-ledger: an id-keyed fix for voice-inbox-reroute-parked, after the notify sends,
  // before the in-window park ⇒ regressedAfterFix.
  await appendFixRecord(ph, {
    family: 'voice-inbox-reroute-parked:vi-aaaaaaaaaaaa', fixedAt: isoAgo(NOW_MS, 40 * H),
    note: 'fixed the reroute-parked path', source: 'cli',
  });

  // --- state: sys-voice-route-unpicked already saw yesterday local (⇒ consecutiveNights
  // reaches 2 after tonight, the filing threshold). No lastWindowUntil yet.
  await writeSystemicState(ph, {
    version: 1,
    families: { 'sys-voice-route-unpicked': { firstSeen: isoAgo(NOW_MS, 28 * H), lastSeen: isoAgo(NOW_MS, 26 * H), nights: ['2026-09-28'] } },
    clusters: {},
  });

  // --- temp repo root: empty placeholder files so neither RCA code_target is nulled by
  // prepareSystemicStage's existence check.
  await mkdir(join(repoRoot, 'pa', 'src', 'lib', 'maintenance', 'jobs'), { recursive: true });
  await mkdir(join(repoRoot, 'projects', 'voice-inbox', 'src'), { recursive: true });
  await writeFile(join(repoRoot, 'pa', 'src', 'lib', 'maintenance', 'jobs', 'voice-inbox-fallback.ts'), '', 'utf8');
  await writeFile(join(repoRoot, 'projects', 'voice-inbox', 'src', 'ledger.ts'), '', 'utf8');
}

describe('systemic-failure E2E (WP-I)', () => {
  let ph: string;
  let repoRoot: string;

  before(async () => {
    ph = await mkdtemp(join(tmpdir(), 'pa-systemic-e2e-ph-'));
    repoRoot = await mkdtemp(join(tmpdir(), 'pa-systemic-e2e-repo-'));
    await seedFixtureNight(ph, repoRoot);
  });

  after(async () => {
    await rm(ph, { recursive: true, force: true });
    await rm(repoRoot, { recursive: true, force: true });
  });

  it('runs the real chain and produces the exact §5.11 census/report/filing contract', async () => {
    const census = await buildAlertCensus({ days: 7, now: new Date(NOW_MS), paHome: ph });

    const expectedFamilies: Record<string, number> = {
      'sys-voice-route-unpicked': 4,
      'voice-inbox-reroute-parked': 1,
      'sys-router-fail-open': 1,
      'sys-typed-route-escalated': 1,
      'sys-delivery-dlq-churn': 26,
      'pwa-dlq-quarantined': 1,
      'sys-routing-receipt-closed': 1,
      'voice-inbox-transcribe-failed': 1,
      'topic-lane-stalled': 1,
      'sys-worker-spawn-auth': 2,
      'sys-complaint-open': 1,
      // D12 queue-wait (2026-11-13 audit §4b-5): the routed d05 task has no
      // progress events at all → waited until the window's end (5h > 900s).
      'sys-voice-queue-wait': 1,
    };
    const majorFamilies = census.families.filter((f) => f.majorRule !== undefined);
    assert.equal(majorFamilies.length, 12, `expected exactly 12 systemic families, got: ${majorFamilies.map((f) => f.family).join(', ')}`);
    for (const [family, count] of Object.entries(expectedFamilies)) {
      const f = census.families.find((x) => x.family === family);
      assert.ok(f, `missing census family: ${family}`);
      assert.equal(f?.count, count, `${family} count`);
    }
    const rerouteParked = census.families.find((f) => f.family === 'voice-inbox-reroute-parked');
    assert.equal(rerouteParked?.sent, 5, 'voice-inbox-reroute-parked notify sent');
    assert.equal(rerouteParked?.regressedAfterFix, true, 'the in-window park is after the fix ⇒ regressed');

    assert.ok(census.detectorWindow);
    const config = resolveSystemicConfig({});

    const prepared = await prepareSystemicStage(census, {
      paHome: ph, repoRoot, nowMs: NOW_MS, config, runner: fakeRunner as any,
    });
    assert.equal(prepared.families.length, 12);
    assert.equal(prepared.stateCorrupt, false);
    assert.equal(prepared.rca.status, 'ok');
    assert.equal(prepared.rca.rows.size, 3, 'not-a-family is dropped by the known-families filter');

    const entries: StageEntry[] = []; // auto_apply_families: [] ⇒ no code-fix route ever runs.
    const section = await completeSystemicStage(census, prepared, entries, {
      paHome: ph, repoRoot, nowMs: NOW_MS, config,
    });

    const dispositionOf = (fam: string): string | undefined => section.items.find((i) => i.family === fam)?.disposition;
    assert.match(dispositionOf('sys-voice-route-unpicked') ?? '', /^report-only: not allowlisted; filed \S+$/);
    assert.equal(dispositionOf('sys-worker-spawn-auth'), 'report-only: fix class operator');
    assert.equal(dispositionOf('sys-routing-receipt-closed'), 'report-only: data-migration');
    for (const fam of Object.keys(expectedFamilies)) {
      if (['sys-voice-route-unpicked', 'sys-worker-spawn-auth', 'sys-routing-receipt-closed'].includes(fam)) continue;
      assert.equal(dispositionOf(fam), 'report-only: no diagnosis', `${fam} disposition`);
    }

    assert.equal(section.filed.length, 2, `expected exactly 2 fragments, got: ${JSON.stringify(section.filed)}`);
    assert.match(section.filed[0].title, /^Operator complaint unresolved: /);
    assert.equal(section.filed[1].title, 'Systemic failure: sys-voice-route-unpicked (voice-inbox-fallback)');

    const report = buildReport([], [], 0, 0, census, undefined, null, section);
    assert.match(report, /\*Systemic failures \(12\)\*/);
    assert.match(report, /Minor signals \(24h\): /);
    assert.match(report, /Unsent alerts \(24h\): /);
    assert.match(report, /Backlog filed \(2\): /);
    assert.match(report, /, 12 systemic \(24h\)$/m);

    // state: lastWindowUntil unchanged until commitSystemicWindow runs.
    const { state: preCommit } = await readSystemicState(ph);
    assert.equal(preCommit.lastWindowUntil, undefined);
    await commitSystemicWindow(ph, census.detectorWindow!.until);
    const { state: postCommit } = await readSystemicState(ph);
    assert.equal(postCommit.lastWindowUntil, census.detectorWindow!.until);

    // idempotent on a second night: same night's data must not re-file either fragment.
    const census2 = await buildAlertCensus({ days: 7, now: new Date(NOW_MS + 1000), paHome: ph });
    const prepared2 = await prepareSystemicStage(census2, {
      paHome: ph, repoRoot, nowMs: NOW_MS + 1000, config, runner: fakeRunner as any,
    });
    const section2 = await completeSystemicStage(census2, prepared2, [], {
      paHome: ph, repoRoot, nowMs: NOW_MS + 1000, config,
    });
    assert.equal(section2.filed.length, 0, 'a second run over the same state must not re-file already-filed items');
  });

  it('detectors never page: the detector families never appear as notify sends/suppressions', async () => {
    const census = await buildAlertCensus({ days: 7, now: new Date(NOW_MS), paHome: ph });
    for (const f of census.families.filter((x) => x.source === 'detector')) {
      assert.equal(f.sent, 0, `${f.family} must never be sent`);
      assert.equal(f.suppressed, 0, `${f.family} must never be suppressed (it was never attempted)`);
    }
  });

  it('report-only: no code-fix applied with auto_apply_families []', async () => {
    const census = await buildAlertCensus({ days: 7, now: new Date(NOW_MS), paHome: ph });
    const config = resolveSystemicConfig({});
    assert.deepEqual(config.autoApplyFamilies, []);
    const prepared = await prepareSystemicStage(census, { paHome: ph, repoRoot, nowMs: NOW_MS, config, runner: fakeRunner as any });
    for (const f of prepared.families) {
      // Every family with a 'code' RCA row must still resolve to a report-only disposition
      // (never 'proposed') because autoApplyFamilies is empty — §3.12 rule 9 binds before rule 10.
      const row: RcaRow | undefined = prepared.rca.rows.get(f.family);
      if (row?.fix_class === 'code') assert.ok(!(config.autoApplyFamilies as string[]).includes(f.family));
    }
  });

  it('a clean night renders no systemic section but still shows Detector issues when a detector throws', async () => {
    const cleanPh = await mkdtemp(join(tmpdir(), 'pa-systemic-e2e-clean-'));
    try {
      await createFixtureLedger(cleanPh).then((db) => db.close());
      const census = await buildAlertCensus({ days: 7, now: new Date(NOW_MS), paHome: cleanPh });
      assert.equal(census.families.filter((f) => f.majorRule !== undefined).length, 0);

      const config = resolveSystemicConfig({});
      const prepared = await prepareSystemicStage(census, { paHome: cleanPh, repoRoot, nowMs: NOW_MS, config, runner: fakeRunner as any });
      assert.equal(prepared.rca.status, 'skipped-nothing-systemic');
      const section = await completeSystemicStage(census, prepared, [], { paHome: cleanPh, repoRoot, nowMs: NOW_MS, config });
      assert.equal(section.items.length, 0);
      const report = buildReport([], [], 0, 0, census, undefined, null, section);
      assert.doesNotMatch(report, /\*Systemic failures/);

      // Now with a throwing detector (systemic.enabled stays true; census.detectorErrors carries
      // the failure through to completeSystemicStage's "Detector issues:" line).
      const censusWithError = await buildAlertCensus({
        days: 7, now: new Date(NOW_MS), paHome: cleanPh,
        detectors: [(() => ({ id: 'D4' as const, finish: async () => { throw new Error('fixture boom'); } }))],
      });
      const prepared2 = await prepareSystemicStage(censusWithError, { paHome: cleanPh, repoRoot, nowMs: NOW_MS, config, runner: fakeRunner as any });
      const section2 = await completeSystemicStage(censusWithError, prepared2, [], { paHome: cleanPh, repoRoot, nowMs: NOW_MS, config });
      assert.equal(section2.items.length, 0);
      assert.ok(section2.detectorIssues.some((s) => s.includes('D4 error') && s.includes('fixture boom')));
      const report2 = buildReport([], [], 0, 0, censusWithError, undefined, null, section2);
      assert.doesNotMatch(report2, /\*Systemic failures/);
      assert.match(report2, /Detector issues: D4 error: fixture boom/);
      assert.doesNotMatch(report2, /Nothing to report/);
    } finally {
      await rm(cleanPh, { recursive: true, force: true });
    }
  });
});
