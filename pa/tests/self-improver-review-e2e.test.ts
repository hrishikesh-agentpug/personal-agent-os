/**
 * self-improver-review-e2e — the full-night witness for the self-improver
 * approval thread (2026-09-28 approval wave, WP-5; spec §5 WP-5).
 *
 * Drives the REAL chain over a temp PA_HOME with no fakes in the decision
 * path: the real opener (`openNightlyReview` — real store, real voice-inbox
 * dist ledger, real `task_complete.py` card transport), the real answer
 * submission (voice-inbox dist `validateInputAnswer` + `answerAndResume`,
 * exactly as routes.ts:2505-2523 does), the real consumer job
 * (`runReviewConsumer` — real decision module, real store, real
 * `task_complete.py`), the real `pa improvements decide` CLI spawn, and the
 * real `runVoiceInboxFallback` at +3 h.
 *
 * The night's fixture: one applied-fix risk change, one pending new-skill
 * draft, one report-only subsystem proposal, one open complaint cluster —
 * the four item kinds in priority order (no family item: the census carries
 * no `human-gated` family).
 *
 * Witnesses (spec §5 WP-5):
 *  - one conversation: a born-done root card + one decision task with
 *    `routed_to` NULL and `worker_dispatch_id` NULL, carrying one 4-step form
 *    in priority order, every step preselected "Later";
 *  - a same-date rerun opens nothing (the store index is the guard);
 *  - the answer produces `steer_skipped_reason: 'no-routed-to'` and NO
 *    route-queue file — the answer never becomes a steer;
 *  - the consumer applies each effect exactly once (one audit record per
 *    action, one grant, one fix record, the draft installed);
 *  - a replay consumer writes no new audit/fix/store change;
 *  - the real CLI `--via telegram` on the decided draft answers
 *    `already-decided` (exit 3);
 *  - the real fallback at +3 h leaves the decision task untouched before
 *    and after the answer (a NULL-dispatch task is invisible to every
 *    fallback arm — the C4 clause);
 *  - next night: the opener withdraws the prior pending review (cancel +
 *    complete "Superseded by tonight's review.", store status `withdrawn`).
 *
 * The voice-inbox dist is imported through a COMPUTED specifier (a variable,
 * not a string literal) so pa's strict tsconfig never resolves it at compile
 * time — the package ships no .d.ts and is outside rootDir. Same pattern as
 * tests/ai221-convergence.test.ts.
 */

import { describe, it, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import { join } from 'path';
import { pathToFileURL } from 'url';
import { openNightlyReview } from '../src/lib/self-improver-review.js';
import { runReviewConsumer } from '../src/lib/maintenance/jobs/self-improver-review.js';

// This suite pins the configured offset its date mirrors hardcode (5.5 h):
// the src side reads PA_TZ_OFFSET_MINUTES at call time, so both sides must
// agree. node --test gives each file its own process — nothing to restore.
process.env.PA_TZ_OFFSET_MINUTES = '330';

import { runVoiceInboxFallback } from '../src/lib/maintenance/jobs/voice-inbox-fallback.js';
import { readReviewsStore } from '../src/lib/self-improver-reviews.js';
import { readAuditRecords, appendAuditRecord } from '../src/lib/improvement-audit.js';
import { readFixLedger } from '../src/lib/fix-ledger.js';
import { writeSystemicState } from '../src/lib/systemic-state.js';
import { createTempPaHome, createTempDraft, cleanup } from './helpers.js';
import { computeFingerprint } from '../src/drafts.js';
import { repoRootFromModule } from '../src/lib/git-root.js';
import { REVIEW_REQUEST_TEXT, REVIEW_FORM_PROMPT } from '../src/lib/self-improver-review-text.js';
import type { PaConfig } from '../src/types.js';
import type { AlertCensus, CensusFamily } from '../src/lib/alert-census.js';
import type { PreparedSystemic } from '../src/lib/systemic-findings.js';
import type { DraftMeta } from '../src/types.js';

// ---------------------------------------------------------------------------
// Voice-inbox dist loader (computed specifier — tsc skips module resolution)
// ---------------------------------------------------------------------------

interface ViModules {
  ledger: {
    openLedger(path: string): any;
    upsertTenant(db: any, input: { telegramUserId: number | string; telegramChatId: number; displayName?: string }): any;
  };
  answerResume: {
    answerAndResume(
      db: any,
      tenantId: string,
      taskId: string,
      requestId: string,
      answer: { kind: 'value'; value: string } | { kind: 'pointer'; pointer: string },
      deps: { routeQueuePath: string; answersDir: string }
    ): Promise<{ request: { status: string; answer_pointer: string | null }; task: { state: string }; steer_queued: boolean; steer_skipped_reason?: string }>;
  };
  contracts: {
    validateInputAnswer(request: unknown, input: unknown): { ok: boolean; value?: { kind: string; value: string }; error?: string };
  };
}

async function loadVi(repoRoot: string): Promise<ViModules> {
  const dist = join(repoRoot, 'projects', 'voice-inbox', 'dist');
  const ledger = (await import(pathToFileURL(join(dist, 'ledger.js')).href)) as Record<string, unknown>;
  const answerResume = (await import(pathToFileURL(join(dist, 'answer-resume.js')).href)) as Record<string, unknown>;
  const contracts = (await import(pathToFileURL(join(dist, 'contracts.js')).href)) as Record<string, unknown>;
  return {
    ledger: ledger as unknown as ViModules['ledger'],
    answerResume: answerResume as unknown as ViModules['answerResume'],
    contracts: contracts as unknown as ViModules['contracts'],
  };
}

// ---------------------------------------------------------------------------
// Fixtures
// ---------------------------------------------------------------------------

const TENANT = 't-operator';
const H = 3_600_000;
const DAY = 24 * H;

/** A minimal valid PaConfig (the type requires workers/bg_tasks/browser). */
function cfg(overrides: Partial<PaConfig> = {}): PaConfig {
  return { workers: [], bg_tasks: {}, browser: {}, ...overrides } as PaConfig;
}

/** Mirror the configured local date (offset 330 pinned above). */
function istDateOf(nowMs: number): string {
  const ist = new Date(nowMs + 5.5 * H);
  const pad = (n: number): string => String(n).padStart(2, '0');
  return `${ist.getUTCFullYear()}-${pad(ist.getUTCMonth() + 1)}-${pad(ist.getUTCDate())}`;
}

function makeCensusFamily(overrides: Partial<CensusFamily> = {}): CensusFamily {
  return {
    family: 'sys-voice-route-unpicked',
    subjectSample: 'x',
    sent: 0, suppressed: 0, other: 0,
    firstSeen: new Date(Date.now() - 2 * DAY).toISOString(),
    lastSeen: new Date(Date.now() - DAY).toISOString(),
    ownerKind: 'subsystem',
    owner: 'voice-inbox-fallback',
    distinctBodies: 0,
    classification: 'systemic',
    source: 'detector',
    majorRule: 'reroute-without-worker',
    count: 5,
    evidence: [],
    ...overrides,
  };
}

function makeCensus(): AlertCensus {
  return {
    generatedAt: new Date().toISOString(),
    windowDays: 7,
    since: new Date(Date.now() - 7 * DAY).toISOString(),
    until: new Date().toISOString(),
    totalSent: 0, totalSuppressed: 0, sentPerDay: {},
    families: [
      makeCensusFamily(),
      makeCensusFamily({
        family: 'sys-complaint-open',
        owner: 'voice-inbox-ledger',
        majorRule: 'complaint-open',
        count: 1,
        complaintClusters: [{
          key: 'vi-0123456789ab',
          disposition: 'open',
          openReason: 'stuck',
          firstComplaintAt: new Date(Date.now() - 2 * DAY).toISOString(),
          lastComplaintAt: new Date(Date.now() - DAY).toISOString(),
          firstEverComplaintAt: new Date(Date.now() - 2 * DAY).toISOString(),
          threads: 1,
          complaintIds: ['s-1'],
          complaints: [{ taskId: 's-1', state: 'awaiting_input', createdAt: new Date(Date.now() - DAY).toISOString(), text: 'the app is stuck', answer: null }],
        }],
      }),
    ],
    maskedFailures: [],
    topLine: 'test top line',
    detectorWindow: { since: new Date(Date.now() - DAY).toISOString(), until: new Date().toISOString() },
    minorSignals: [],
    detectorErrors: [],
    detectorPartial: [],
  };
}

function makePrepared(): PreparedSystemic {
  return {
    families: [makeCensusFamily()],
    rca: {
      status: 'ok',
      rows: new Map([['sys-voice-route-unpicked', {
        family: 'sys-voice-route-unpicked', diagnosis: 'x', confidence: 0.8,
        fix_class: 'code' as const, code_target: 'pa/src/lib/maintenance/jobs/voice-inbox-fallback.ts',
      }]]),
      capped: [],
    },
    proposalInput: { rcaByFamily: new Map(), autoApplyFamilies: [], reportOnlyExtra: [], recentSubsystemTargets: new Set() },
    operatorFamilies: new Map(),
    state: { version: 1, families: {}, clusters: {} },
    stateCorrupt: false,
    grantedFamilies: new Map(),
    declinedFamilies: new Map(),
  };
}

/**
 * Seed the night's decidable items into a fresh temp PA_HOME: the tenant (in
 * the real voice-inbox dist ledger), one applied-fix risk-flagged audit
 * record (+ its approved/applied_in_place draft dir and backup), one pending
 * new-skill draft, and the systemic state (the subsystem family with
 * today+yesterday nights, the open complaint cluster).
 */
async function seedNight(dir: string, vi: ViModules, nowMs: number): Promise<void> {
  // The tenant the opener's resolveTenant verifies against the tenants table.
  const db = vi.ledger.openLedger(join(dir, 'voice-inbox', 'ledger.sqlite'));
  try {
    vi.ledger.upsertTenant(db, { telegramUserId: 'operator', telegramChatId: -1001234567890, displayName: 'Op E2E' });
  } finally {
    db.close();
  }

  // The applied-fix risk change (reviewable: critical-skill, inside 7 d).
  await appendAuditRecord({
    ts: new Date(nowMs - DAY).toISOString(),
    draft: 'draft-applied-1',
    source_type: 'failure',
    action: 'applied-fix',
    risk_flags: ['critical-skill'],
    reason: 'fixture applied fix',
    target_skill: 'skill-target-1',
  });
  // Its draft dir: approved + applied_in_place + the backup the staleness
  // check requires (the change is still in place).
  const appliedMeta: DraftMeta = {
    proposed_at: new Date(nowMs - DAY).toISOString(),
    reason: 'fixture',
    source_turns: [],
    status: 'approved',
    fingerprint: computeFingerprint('a', 'b'),
    source_type: 'failure',
    applied_in_place: true,
  };
  await createTempDraft(dir, 'draft-applied-1', 'You are a fixture skill.', appliedMeta);
  const { writeFile } = await import('node:fs/promises');
  await writeFile(join(dir, 'skill-drafts', 'draft-applied-1', 'target-backup.skill.md'), 'backup', 'utf8');

  // The pending new-skill draft.
  const draftMeta: DraftMeta = {
    proposed_at: new Date(nowMs).toISOString(),
    reason: 'fixture draft',
    source_turns: [],
    status: 'pending',
    fingerprint: computeFingerprint('c', 'd'),
    source_type: 'failure',
  };
  await createTempDraft(dir, 'draft-new-1', 'You are a helpful assistant.', draftMeta);

  // The systemic state: the subsystem family (nights include today +
  // yesterday local (offset pinned above) — the staleness check reads the REAL clock) and the open
  // complaint cluster (filedAt undefined).
  await writeSystemicState(dir, {
    version: 1,
    families: {
      'sys-voice-route-unpicked': {
        firstSeen: new Date(Date.now() - 2 * DAY).toISOString(),
        lastSeen: new Date(Date.now() - DAY).toISOString(),
        nights: [istDateOf(Date.now()), istDateOf(Date.now() - DAY)],
      },
    },
    clusters: {
      'vi-0123456789ab': { firstComplaintAt: new Date(Date.now() - 2 * DAY).toISOString() },
    },
  });
}

// ---------------------------------------------------------------------------
// Ledger readers (direct SQL over the real dist ledger)
// ---------------------------------------------------------------------------

interface TaskRow {
  task_id: string; tenant_id: string; source: string; request_text: string;
  state: string; conversation_id: string; routed_to: string | null; worker_dispatch_id: string | null;
  result_summary: string | null; result_short: string | null;
}

function readTask(db: any, taskId: string): TaskRow {
  return db.prepare(
    'SELECT task_id, tenant_id, source, request_text, state, conversation_id, routed_to, worker_dispatch_id, result_summary, result_short FROM tasks WHERE task_id = ?'
  ).get(taskId) as TaskRow;
}

function readRequest(db: any, requestId: string): { request_id: string; status: string; kind: string; prompt: string; params_json: string; answer_pointer: string | null } {
  return db.prepare(
    'SELECT request_id, status, kind, prompt, params_json, answer_pointer FROM input_requests WHERE request_id = ?'
  ).get(requestId);
}

function countTasks(db: any): number {
  return (db.prepare('SELECT COUNT(*) AS n FROM tasks').get() as { n: number }).n;
}

function countEvents(db: any, taskId: string): number {
  return (db.prepare('SELECT COUNT(*) AS n FROM events WHERE task_id = ?').get(taskId) as { n: number }).n;
}

/** A decision-task snapshot for the fallback-untouched witnesses. */
function snapshotTask(db: any, taskId: string): TaskRow & { events: number } {
  return { ...readTask(db, taskId), events: countEvents(db, taskId) };
}

// --- Suites ------------------------------------------------------------------------

describe('self-improver review E2E (WP-5)', () => {
  let dir: string;
  let repoRoot: string;
  let vi: ViModules;

  beforeEach(async () => {
    dir = await createTempPaHome();
    process.env.PA_VOICE_INBOX_TENANT = TENANT;
    repoRoot = await repoRootFromModule(__filename);
    vi = await loadVi(repoRoot);
  });

  afterEach(async () => {
    delete process.env.PA_VOICE_INBOX_TENANT;
    await cleanup(dir);
  });

  it('full night: one conversation, no steer, effects exactly once, replay no-op, already-decided, fallback-silent', async () => {
    const nowMs = Date.now();
    await seedNight(dir, vi, nowMs);

    // --- 1. The opener — fully real (store, dist ledger, card transport). ---
    const opened = await openNightlyReview(
      { config: cfg(), census: makeCensus(), prepared: makePrepared(), nowMs },
    );
    assert.equal(opened.outcome, 'opened', `expected opened, got ${opened.outcome}: ${opened.reportLine ?? ''}`);
    assert.equal(opened.suppressKeyboards, true);
    const review = opened.review!;
    const rootId = review.conversation_id;
    const taskId = review.task_id;
    const requestId = review.request_id;

    // --- 2. Decision task invariants (read from the real dist ledger). ---
    let db = vi.ledger.openLedger(join(dir, 'voice-inbox', 'ledger.sqlite'));
    try {
      const task = readTask(db, taskId);
      assert.equal(task.source, 'text');
      assert.equal(task.request_text, REVIEW_REQUEST_TEXT);
      assert.equal(task.state, 'awaiting_input');
      assert.equal(task.routed_to, null, 'the decision task is created with routed_to NULL');
      assert.equal(task.worker_dispatch_id, null, 'the decision task is created with worker_dispatch_id NULL');
      assert.equal(task.conversation_id, rootId, 'the decision task joins the root card conversation');
      assert.notEqual(task.conversation_id, taskId);

      // The root card: a born-done skill card, self-rooted.
      const root = readTask(db, rootId);
      assert.equal(root.source, 'skill');
      assert.equal(root.state, 'done');
      assert.equal(root.conversation_id, rootId, 'the root card is self-rooted');

      // The form request: one 4-step form in priority order, every step
      // preselected "Later".
      const request = readRequest(db, requestId);
      assert.equal(request.kind, 'form');
      assert.equal(request.prompt, REVIEW_FORM_PROMPT);
      assert.equal(request.status, 'pending');
      const params = JSON.parse(request.params_json) as { steps: Array<{ id: string; title: string; preselected: string }> };
      assert.equal(params.steps.length, 4, 'exactly one 4-step form');
      assert.deepEqual(params.steps.map((s) => s.id), ['s1', 's2', 's3', 's4']);
      assert.deepEqual(params.steps.map((s) => s.title), [
        'Change to Skill target 1',
        'New skill: Draft new 1',
        'Recurring problem: Requests waiting with nobody picking the…',
        'Your complaint: "the app is stuck"',
      ], 'the form steps are in priority order (applied-change, draft, subsystem, cluster)');
      for (const step of params.steps) assert.equal(step.preselected, 'Later');
    } finally {
      db.close();
    }

    // The store record: pending, 4 items, the root conversation.
    const { store } = await readReviewsStore(dir);
    const record = store.reviews[review.date];
    assert.ok(record, 'the review is recorded in the store');
    assert.equal(record.status, 'pending');
    assert.equal(record.conversation_id, rootId);
    assert.deepEqual(record.items.map((i) => i.kind), ['applied-change', 'draft', 'subsystem', 'cluster']);

    // --- 3. Same-date rerun opens nothing (the store index is the guard). ---
    const rerun = await openNightlyReview(
      { config: cfg(), census: makeCensus(), prepared: makePrepared(), nowMs },
    );
    assert.equal(rerun.outcome, 'exists-today');
    db = vi.ledger.openLedger(join(dir, 'voice-inbox', 'ledger.sqlite'));
    try {
      assert.equal(countTasks(db), 2, 'the rerun minted no new tasks (root + decision only)');
    } finally {
      db.close();
    }

    // --- 4. The real fallback at +3 h (before the answer) leaves the task untouched. ---
    db = vi.ledger.openLedger(join(dir, 'voice-inbox', 'ledger.sqlite'));
    let before: ReturnType<typeof snapshotTask>;
    try {
      before = snapshotTask(db, taskId);
    } finally {
      db.close();
    }
    const fallbackBefore = await runVoiceInboxFallback({ now: nowMs + 3 * H, everyMs: 60_000 });
    assert.equal(fallbackBefore.touched, 0, 'the fallback acts on nothing');
    db = vi.ledger.openLedger(join(dir, 'voice-inbox', 'ledger.sqlite'));
    try {
      assert.deepEqual(snapshotTask(db, taskId), before, 'the fallback left the decision task untouched (before the answer)');
    } finally {
      db.close();
    }

    // --- 5. Submit the answer via the dist (validateInputAnswer + answerAndResume). ---
    db = vi.ledger.openLedger(join(dir, 'voice-inbox', 'ledger.sqlite'));
    let answer: { request: { status: string }; steer_queued: boolean; steer_skipped_reason?: string };
    try {
      const request = readRequest(db, requestId);
      const contract = { kind: request.kind, prompt: request.prompt, params: JSON.parse(request.params_json) };
      const validated = vi.contracts.validateInputAnswer(contract, {
        kind: 'form',
        answers: { s1: 'Keep', s2: 'Install', s3: 'Fix tonight', s4: 'Mark handled' },
      });
      assert.equal(validated.ok, true, `the form answer validates: ${validated.error ?? ''}`);
      answer = await vi.answerResume.answerAndResume(
        db, review.tenant_id, taskId, requestId,
        { kind: 'value', value: validated.value!.value },
        { routeQueuePath: join(dir, 'voice-inbox', 'route-queue.jsonl'), answersDir: join(dir, 'voice-inbox', 'answers') },
      );
    } finally {
      db.close();
    }
    assert.equal(answer.steer_skipped_reason, 'no-routed-to', 'the answer is skipped with no-routed-to');
    assert.equal(answer.steer_queued, false);
    assert.equal(answer.request.status, 'answered');
    assert.equal(existsSync(join(dir, 'voice-inbox', 'route-queue.jsonl')), false, 'no route-queue file — the answer never became a steer');

    // --- 6. The consumer — fully real (decision module, store, task_complete.py). ---
    const consumer = await runReviewConsumer({ now: nowMs, everyMs: 60_000 });
    assert.equal(consumer.touched, 1);

    // --- 7. Each effect exactly once. ---
    const records = await readAuditRecords();
    const count = (action: string): number => records.filter((r) => r.action === action).length;
    assert.equal(count('rollback-accepted'), 1, 'exactly one keep');
    assert.equal(count('operator-approved-draft'), 1, 'exactly one draft install');
    assert.equal(count('operator-granted-subsystem'), 1, 'exactly one Fix tonight');
    assert.equal(count('operator-handled-cluster'), 1, 'exactly one Mark handled');
    assert.equal(count('applied-fix'), 1, 'the seeded applied-fix record is untouched');

    const fixes = await readFixLedger(dir);
    assert.equal(fixes.filter((f) => f.family === 'complaint-cluster:vi-0123456789ab').length, 1, 'exactly one complaint-cluster fix record');

    const store2 = (await readReviewsStore(dir)).store;
    const closed = store2.reviews[review.date];
    assert.equal(closed.status, 'closed');
    assert.equal(closed.close_note, 'applied');
    assert.deepEqual(closed.decisions.map((d) => d.step), [1, 2, 3, 4], 'one receipt per step, in order');
    assert.equal(store2.grants.filter((g) => g.family === 'sys-voice-route-unpicked').length, 1, 'exactly one subsystem grant');

    assert.equal(existsSync(join(dir, 'skills', 'draft-new-1', 'skill.md')), true, 'the draft was installed as a new skill');

    db = vi.ledger.openLedger(join(dir, 'voice-inbox', 'ledger.sqlite'));
    try {
      const done = readTask(db, taskId);
      assert.equal(done.state, 'done', 'the consumer completed the decision task');
      assert.equal(
        done.result_summary,
        '**Your decisions**\n' +
        '- Kept the change to Skill target 1.\n' +
        '- Installed the new skill Draft new 1.\n' +
        '- Approved a fix for "Requests waiting with nobody picking them up". It will be tried tonight.\n' +
        '- Marked your complaint as handled.',
        'the completion carries the exact outcome summary',
      );
      assert.equal(done.result_short, 'Kept the change to Skill target 1.');
    } finally {
      db.close();
    }

    // --- 8. Replay consumer — no new audit/fix/store change. ---
    const auditBefore = records.length;
    const fixBefore = fixes.length;
    const replay = await runReviewConsumer({ now: nowMs, everyMs: 60_000 });
    assert.equal(replay.touched, 0, 'the replay touches nothing');
    assert.equal((await readAuditRecords()).length, auditBefore, 'no new audit record');
    assert.equal((await readFixLedger(dir)).length, fixBefore, 'no new fix record');
    const store3 = (await readReviewsStore(dir)).store;
    assert.equal(store3.reviews[review.date].decisions.length, 4, 'the store decisions are unchanged');

    // --- 9. The real CLI --via telegram on the decided draft ⇒ already-decided. ---
    const paCli = join(repoRoot, 'pa', 'dist', 'bin', 'pa.js');
    const cliEnv: NodeJS.ProcessEnv = { ...process.env, PA_HOME: dir };
    delete cliEnv.NODE_TEST_CONTEXT;
    const cli = spawnSync(
      process.execPath,
      [paCli, 'improvements', 'decide', 'draft', 'draft-new-1', 'install', '--via', 'telegram', '--ref', 'cb-0123456789ab', '--json'],
      { env: cliEnv, encoding: 'utf8', timeout: 120_000 },
    );
    assert.equal(cli.status, 3, `the CLI exits 3 (already-decided); stderr: ${cli.stderr.slice(-300)}`);
    const jsonLine = cli.stdout.trim().split('\n').pop()!;
    const decision = JSON.parse(jsonLine).decision as { status: string; text: string; kind: string; key: string; choice: string };
    assert.equal(decision.status, 'already-decided');
    assert.equal(decision.kind, 'draft');
    assert.equal(decision.key, 'draft-new-1');
    assert.match(decision.text, /already decided in the app/);

    // --- 10. The real fallback at +3 h (after the answer) leaves the task untouched. ---
    db = vi.ledger.openLedger(join(dir, 'voice-inbox', 'ledger.sqlite'));
    let beforeAfter: ReturnType<typeof snapshotTask>;
    try {
      beforeAfter = snapshotTask(db, taskId);
    } finally {
      db.close();
    }
    const fallbackAfter = await runVoiceInboxFallback({ now: nowMs + 3 * H, everyMs: 60_000 });
    assert.equal(fallbackAfter.touched, 0, 'the fallback acts on nothing');
    db = vi.ledger.openLedger(join(dir, 'voice-inbox', 'ledger.sqlite'));
    try {
      assert.deepEqual(snapshotTask(db, taskId), beforeAfter, 'the fallback left the decision task untouched (after the answer)');
    } finally {
      db.close();
    }
  });

  it('next-night withdrawal: the prior pending review is superseded', async () => {
    const nowMs = Date.now();
    await seedNight(dir, vi, nowMs);

    // Night 1: the opener creates review A (pending, unanswered).
    const night1 = await openNightlyReview(
      { config: cfg(), census: makeCensus(), prepared: makePrepared(), nowMs },
    );
    assert.equal(night1.outcome, 'opened');
    const reviewA = night1.review!;
    const taskA = reviewA.task_id;
    const requestA = reviewA.request_id;

    // Night 2 (+26 h, the next local date): the opener creates review B and
    // withdraws A (cancel + complete "Superseded by tonight's review."). The
    // withdrawal sweep reads its `today` from the injectable nowFn (the
    // production default is the real clock, where the two coincide) — pin it
    // to the simulated night-2 date so the sweep sees review A as a PRIOR day.
    const night2NowMs = nowMs + 26 * H;
    const night2 = await openNightlyReview(
      { config: cfg(), census: makeCensus(), prepared: makePrepared(), nowMs: night2NowMs },
      { nowFn: () => night2NowMs },
    );
    assert.equal(night2.outcome, 'opened', `night2 outcome: ${night2.reportLine ?? ''}`);
    const reviewB = night2.review!;
    assert.notEqual(reviewB.task_id, taskA, 'a new decision task for the new night');
    assert.equal(reviewB.status, 'pending');

    // Review A: the task is completed with the superseded text, the request
    // cancelled (the real task_input.py cancel + task_complete.py).
    const db = vi.ledger.openLedger(join(dir, 'voice-inbox', 'ledger.sqlite'));
    try {
      const task = readTask(db, taskA);
      assert.equal(task.state, 'done', 'the withdrawn task is completed');
      assert.equal(task.result_summary, "Superseded by tonight's review.");
      const request = readRequest(db, requestA);
      assert.equal(request.status, 'cancelled', 'the withdrawn request is cancelled');
    } finally {
      db.close();
    }

    // The store: review A withdrawn.
    const { store } = await readReviewsStore(dir);
    assert.equal(store.reviews[reviewA.date].status, 'withdrawn');
    assert.equal(store.reviews[reviewA.date].close_note, 'withdrawn');

    // No route-queue file — the withdrawal never became a steer.
    assert.equal(existsSync(join(dir, 'voice-inbox', 'route-queue.jsonl')), false);
  });
});
