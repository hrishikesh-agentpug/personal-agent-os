import { describe, it, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm, readFile, readdir, writeFile, mkdir } from 'fs/promises';
import { tmpdir } from 'os';
import { join } from 'path';
import { randomBytes } from 'crypto';
import {
  openNightlyReview,
  composeNightlyReport,
  shouldSendTelegramKeyboards,
  REVIEW_HOME_TOPIC,
} from '../src/lib/self-improver-review.js';
import type { ReviewDeps } from '../src/lib/self-improver-review.js';

// This suite pins the configured offset its date mirrors hardcode (5.5 h):
// the src side reads PA_TZ_OFFSET_MINUTES at call time, so both sides must
// agree. node --test gives each file its own process — nothing to restore.
process.env.PA_TZ_OFFSET_MINUTES = '330';

import { createTempPaHome, createTempDraft, cleanup } from './helpers.js';
import { appendAuditRecord } from '../src/lib/improvement-audit.js';
import { readReviewsStore, mutateReviewsStore } from '../src/lib/self-improver-reviews.js';
import { writeSystemicState } from '../src/lib/systemic-state.js';
import { appendFixRecord } from '../src/lib/fix-ledger.js';
import { computeFingerprint } from '../src/drafts.js';
import type { DraftMeta } from '../src/types.js';
import type { AlertCensus, CensusFamily } from '../src/lib/alert-census.js';
import type { PreparedSystemic } from '../src/lib/systemic-findings.js';
import type { MaintenanceJob } from '../src/lib/maintenance/types.js';
import type { PaConfig } from '../src/types.js';
import { REVIEW_REQUEST_TEXT, REVIEW_FORM_PROMPT, REVIEW_CHOICES, reviewTitle } from '../src/lib/self-improver-review-text.js';

/** A minimal valid PaConfig (the type requires workers/bg_tasks/browser). */
function cfg(overrides: Partial<PaConfig> = {}): PaConfig {
  return { workers: [], bg_tasks: {}, browser: {}, ...overrides } as PaConfig;
}

// ---------------------------------------------------------------------------
// E2E witnesses for the nightly review opener (2026-09-28 approval wave, WP-3).
// The store / audit / draft / systemic-state layers are REAL (temp PA_HOME);
// only the ledger and the python subprocesses are fakes.
// ---------------------------------------------------------------------------

// --- Fake ledger ----------------------------------------------------------------

interface FakeTask {
  task_id: string; tenant_id: string; source: string; request_text: string;
  state: string; conversation_id: string; routed_to: string | null; worker_dispatch_id: string | null;
}
interface FakeRequest {
  request_id: string; task_id: string; tenant_id: string; kind: string;
  prompt: string; params_json: string; status: string; answer_pointer: string | null;
}

class FakeLedgerDb {
  tasks = new Map<string, FakeTask>();
  requests = new Map<string, FakeRequest>();
  tenants = new Map<string, true>();
  closed = false;
  prepare(sql: string) {
    if (sql.includes('input_requests') && sql.includes('task_id = ?')) {
      return {
        all: (taskId: string, status: string) =>
          [...this.requests.values()].filter((r) => r.task_id === taskId && r.status === status),
      };
    }
    if (sql.includes('tenants') && sql.includes('WHERE tenant_id')) {
      return { get: (tenantId: string) => (this.tenants.has(tenantId) ? {} : undefined) };
    }
    if (sql.includes('tenants')) {
      return { all: () => [...this.tenants.keys()].map((t) => ({ tenant_id: t })) };
    }
    throw new Error(`unexpected SQL: ${sql}`);
  }
  transaction<T>(fn: () => T): () => T {
    return () => fn();
  }
  close() { this.closed = true; }
}

interface FakeLedger {
  db: FakeLedgerDb;
  createdTasks: FakeTask[];
  createdRequests: FakeRequest[];
  transitions: Array<{ taskId: string; toState: string }>;
}

function makeFakeLedger(tenants: string[] = ['t-operator']): FakeLedger {
  const db = new FakeLedgerDb();
  for (const t of tenants) db.tenants.set(t, true);
  return { db, createdTasks: [], createdRequests: [], transitions: [] };
}

interface CapturedCard {
  skill: string; title: string; body: string; short: string; homeTopic?: string; quiet: boolean;
}

function fakeModules(ledger: FakeLedger) {
  const { db } = ledger;
  return {
    config: { ledgerPath: () => ':memory:' },
    ledger: {
      openLedger: () => db,
      getTask: (_db: any, _tenantId: string, taskId: string) => db.tasks.get(taskId),
      createTask: (_db: any, tenantId: string, input: { source: string; requestText: string; conversationId?: string }) => {
        const taskId = 'vi-' + randomBytes(6).toString('hex');
        const task: FakeTask = {
          task_id: taskId, tenant_id: tenantId, source: input.source,
          request_text: input.requestText, state: 'received',
          conversation_id: input.conversationId ?? taskId,
          routed_to: null, worker_dispatch_id: null,
        };
        db.tasks.set(taskId, task);
        ledger.createdTasks.push(task);
        return task;
      },
      transitionTask: (_db: any, _tenantId: string, taskId: string, toState: string) => {
        const task = db.tasks.get(taskId);
        if (!task) throw new Error(`task ${taskId} not found`);
        task.state = toState;
        ledger.transitions.push({ taskId, toState });
        return { task, event: {} };
      },
      createInputRequest: (_db: any, tenantId: string, taskId: string, input: { kind: string; prompt: string; params: unknown }) => {
        const requestId = 'ir-' + randomBytes(6).toString('hex');
        const request: FakeRequest = {
          request_id: requestId, task_id: taskId, tenant_id: tenantId,
          kind: input.kind, prompt: input.prompt,
          params_json: JSON.stringify(input.params), status: 'pending', answer_pointer: null,
        };
        db.requests.set(requestId, request);
        ledger.createdRequests.push(request);
        const task = db.tasks.get(taskId);
        if (task) task.state = 'awaiting_input';
        return { request, task, event: {} };
      },
    },
    bridgeWriter: {},
    answerResume: {},
  };
}

// --- Fixtures -------------------------------------------------------------------

const TENANT = 't-operator';

/** Mirror the opener's configured local date (offset 330 pinned above). */
function istDateOf(nowMs: number): string {
  const ist = new Date(nowMs + 5.5 * 3_600_000);
  const pad = (n: number) => String(n).padStart(2, '0');
  return `${ist.getUTCFullYear()}-${pad(ist.getUTCMonth() + 1)}-${pad(ist.getUTCDate())}`;
}

function makeMeta(overrides: Partial<DraftMeta> = {}): DraftMeta {
  return {
    proposed_at: new Date().toISOString(),
    reason: 'test',
    source_turns: [],
    status: 'pending',
    fingerprint: computeFingerprint('x', 'x'),
    source_type: 'failure',
    ...overrides,
  };
}

function makeCensusFamily(overrides: Partial<CensusFamily> = {}): CensusFamily {
  return {
    family: 'sys-voice-route-unpicked',
    subjectSample: 'x',
    sent: 0, suppressed: 0, other: 0,
    firstSeen: '2026-09-27T02:00:00.000Z',
    lastSeen: '2026-09-28T02:00:00.000Z',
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

function makeCensus(families: CensusFamily[]): AlertCensus {
  return {
    generatedAt: new Date().toISOString(),
    windowDays: 7,
    since: '2026-09-21T05:00:00.000Z',
    until: '2026-09-28T05:00:00.000Z',
    totalSent: 0, totalSuppressed: 0, sentPerDay: {},
    families,
    maskedFailures: [],
    topLine: 'test top line',
    detectorWindow: { since: '2026-09-27T05:00:00.000Z', until: '2026-09-28T05:00:00.000Z' },
    minorSignals: [],
    detectorErrors: [],
    detectorPartial: [],
  };
}

function makePrepared(families: CensusFamily[], rcaRows: Map<string, { fix_class: string; code_target: string | null }>, clusters: Record<string, { firstComplaintAt: string }> = {}): PreparedSystemic {
  return {
    families,
    rca: {
      status: 'ok',
      rows: new Map([...rcaRows].map(([family, r]) => [family, { family, diagnosis: 'x', confidence: 0.8, fix_class: r.fix_class as any, code_target: r.code_target }])),
      capped: [],
    },
    proposalInput: { rcaByFamily: new Map(), autoApplyFamilies: [], reportOnlyExtra: [], recentSubsystemTargets: new Set() },
    operatorFamilies: new Map(),
    state: { version: 1, families: {}, clusters },
    stateCorrupt: false,
    grantedFamilies: new Map(),
    declinedFamilies: new Map(),
  };
}

/** The full collect fixture: 3 applied-change + 3 drafts + 2 subsystem + 2 family
 *  + 1 cluster = 11 decidable candidates ⇒ 8 form steps, 3 carried. */
function collectCensus(): AlertCensus {
  return makeCensus([
    makeCensusFamily({ family: 'sys-voice-route-unpicked', owner: 'voice-inbox-fallback', count: 5 }),
    makeCensusFamily({ family: 'sys-router-fail-open', owner: 'model-router', count: 4 }),
    makeCensusFamily({ family: 'sys-worker-spawn-auth', classification: 'human-gated', count: 3 }),
    makeCensusFamily({ family: 'sys-delivery-dlq-churn', classification: 'human-gated', count: 2 }),
    makeCensusFamily({
      family: 'sys-complaint-open', owner: 'voice-inbox-ledger', count: 1,
      complaintClusters: [{
        key: 'vi-0123456789ab', disposition: 'open', openReason: 'stuck',
        firstComplaintAt: '2026-09-26T05:00:00.000Z', lastComplaintAt: '2026-09-26T05:00:00.000Z',
        firstEverComplaintAt: '2026-09-26T05:00:00.000Z', threads: 1, complaintIds: ['s-1'],
        complaints: [{ taskId: 's-1', state: 'awaiting_input', createdAt: '2026-09-26T05:00:00.000Z', text: 'the app is stuck on the login screen', answer: null }],
      }],
    }),
  ]);
}

function collectPrepared(): PreparedSystemic {
  return makePrepared(
    [
      makeCensusFamily({ family: 'sys-voice-route-unpicked', owner: 'voice-inbox-fallback', count: 5 }),
      makeCensusFamily({ family: 'sys-router-fail-open', owner: 'model-router', count: 4 }),
    ],
    new Map([
      ['sys-voice-route-unpicked', { fix_class: 'code', code_target: 'pa/src/lib/maintenance/jobs/voice-inbox-fallback.ts' }],
      ['sys-router-fail-open', { fix_class: 'code', code_target: 'pa/src/lib/maintenance/jobs/model-router.ts' }],
    ]),
    { 'vi-0123456789ab': { firstComplaintAt: '2026-09-26T05:00:00.000Z' } },
  );
}

async function seedCollectFixture(dir: string): Promise<void> {
  const now = Date.now();
  const dayAgo = new Date(now - 86_400_000).toISOString();
  // 3 applied-code-fix audit records (fake commit hashes — the git in-place
  // check skips on an unknown hash, so assessItem finds them decidable).
  const targets = ['skill-a', 'skill-b', 'skill-c'];
  for (let i = 0; i < targets.length; i++) {
    await appendAuditRecord({
      ts: dayAgo,
      draft: `draft-fix-${i}`,
      source_type: 'failure',
      action: 'applied-code-fix',
      risk_flags: ['critical-skill'],
      reason: 'x',
      target_skill: targets[i],
      commit_hash: 'deadbeef'.repeat(4) + String(i),
    });
  }
  // 3 pending drafts.
  for (let i = 0; i < 3; i++) {
    await createTempDraft(dir, `draft-${i}`, `Prompt ${i}.`, makeMeta({ proposed_at: dayAgo }));
  }
  // The open cluster in the systemic state.
  await writeSystemicState(dir, {
    version: 1,
    families: {},
    clusters: { 'vi-0123456789ab': { firstComplaintAt: '2026-09-26T05:00:00.000Z' } },
  });
}

// --- Deps builder -----------------------------------------------------------------

function registeredJob(): MaintenanceJob {
  return { name: 'self-improver-review' } as MaintenanceJob;
}

function makeDeps(ledger: FakeLedger, opts: {
  cardTransportFn?: ReviewDeps['cardTransportFn'];
  cancelInputRequestFn?: ReviewDeps['cancelInputRequestFn'];
  completeTaskFn?: ReviewDeps['completeTaskFn'];
  findJobFn?: ReviewDeps['findJobFn'];
  loadVoiceInboxModulesFn?: ReviewDeps['loadVoiceInboxModulesFn'];
} = {}): ReviewDeps {
  return {
    findJobFn: opts.findJobFn ?? ((name: string) => (name === 'self-improver-review' ? registeredJob() : undefined)),
    loadVoiceInboxModulesFn: opts.loadVoiceInboxModulesFn ?? (async () => fakeModules(ledger) as any),
    repoRootFn: async () => '/fake/repo',
    cardTransportFn: opts.cardTransportFn ?? (async (card: any) => {
      const taskId = 'vi-' + randomBytes(6).toString('hex');
      ledger.db.tasks.set(taskId, {
        task_id: taskId, tenant_id: TENANT, source: 'skill', request_text: card.title,
        state: 'done', conversation_id: taskId, routed_to: card.homeTopic ?? null, worker_dispatch_id: null,
      });
      return { ok: true, taskId };
    }),
    cancelInputRequestFn: opts.cancelInputRequestFn ?? (async () => 1),
    completeTaskFn: opts.completeTaskFn ?? (async () => true),
  };
}

// --- Tests -----------------------------------------------------------------------

describe('openNightlyReview — preconditions', () => {
  let dir: string;
  beforeEach(async () => {
    dir = await createTempPaHome();
    process.env.PA_VOICE_INBOX_TENANT = TENANT;
  });
  afterEach(async () => {
    delete process.env.PA_VOICE_INBOX_TENANT;
    await cleanup(dir);
  });

  it('disabled when channels.pwa.enabled is false — composeNightlyReport is byte-identical', async () => {
    const ledger = makeFakeLedger();
    const result = await openNightlyReview(
      { config: cfg({ channels: { pwa: { enabled: false } } }), census: undefined, prepared: undefined, nowMs: Date.now() },
      makeDeps(ledger),
    );
    assert.equal(result.outcome, 'disabled');
    assert.equal(result.suppressKeyboards, true);
    assert.equal(result.reportLine, undefined);
    assert.equal(composeNightlyReport('THE REPORT', result), 'THE REPORT');
    assert.equal(shouldSendTelegramKeyboards(result), true);
    // Nothing was opened: no ledger load, no store write.
    assert.equal(ledger.createdTasks.length, 0);
  });

  it('disabled when the job is not registered (the WP-3R safety gate — inert by design)', async () => {
    const ledger = makeFakeLedger();
    const result = await openNightlyReview(
      { config: cfg(), census: undefined, prepared: undefined, nowMs: Date.now() },
      { ...makeDeps(ledger), findJobFn: () => undefined },
    );
    assert.equal(result.outcome, 'disabled');
    assert.equal(composeNightlyReport('THE REPORT', result), 'THE REPORT');
  });

  it('disabled when the maintenance override is off (the feature kill switch)', async () => {
    const ledger = makeFakeLedger();
    const result = await openNightlyReview(
      { config: cfg({ maintenance: { 'self-improver-review': { enabled: false } } }), census: undefined, prepared: undefined, nowMs: Date.now() },
      makeDeps(ledger),
    );
    assert.equal(result.outcome, 'disabled');
  });

  it('skips + quarantines when the store is corrupt', async () => {
    const ledger = makeFakeLedger();
    await writeFile(join(dir, 'self-improver-reviews.json'), '{not json', 'utf8');
    const result = await openNightlyReview(
      { config: cfg(), census: collectCensus(), prepared: collectPrepared(), nowMs: Date.now() },
      makeDeps(ledger),
    );
    assert.equal(result.outcome, 'skipped');
    assert.equal(result.suppressKeyboards, false);
    assert.equal(result.reportLine, 'Nightly review not opened in the app: the review store is unreadable.');
    // The corrupt file was quarantined (renamed aside), never overwritten.
    const files = await readdir(dir);
    assert.ok(files.some((f) => f.startsWith('self-improver-reviews.json.corrupt-')), `expected a quarantine file, got: ${files}`);
    assert.ok(!files.includes('self-improver-reviews.json'), 'the corrupt file must be gone');
  });

  it('exists-today when a review is already open for tonight', async () => {
    const ledger = makeFakeLedger();
    const nowMs = Date.now();
    const today = istDateOf(nowMs);
    await mutateReviewsStore(dir, (store) => {
      store.reviews[today] = {
        date: today, tenant_id: TENANT, conversation_id: 'vi-old', task_id: 'vi-old',
        request_id: 'ir-old', title: reviewTitle(today), opened_at: new Date(nowMs).toISOString(),
        status: 'pending', items: [], carried: 0, decisions: [], lease: null,
      };
    });
    const result = await openNightlyReview(
      { config: cfg(), census: collectCensus(), prepared: collectPrepared(), nowMs },
      makeDeps(ledger),
    );
    assert.equal(result.outcome, 'exists-today');
    assert.equal(result.suppressKeyboards, true);
    assert.equal(result.reportLine, `Nightly review: already open in the app ("${reviewTitle(today)}").`);
    assert.equal(shouldSendTelegramKeyboards(result), false);
    assert.equal(ledger.createdTasks.length, 0);
  });

  it('skips when the ledger is unavailable', async () => {
    const ledger = makeFakeLedger();
    const result = await openNightlyReview(
      { config: cfg(), census: collectCensus(), prepared: collectPrepared(), nowMs: Date.now() },
      makeDeps(ledger, { loadVoiceInboxModulesFn: async () => { throw new Error('voice-inbox package is not built'); } }),
    );
    assert.equal(result.outcome, 'skipped');
    assert.match(result.reportLine ?? '', /the app ledger is unavailable/);
  });

  it('skips when the tenant cannot be resolved', async () => {
    const ledger = makeFakeLedger(['t-other-1', 't-other-2']); // no single-row fallback, no matching env
    const result = await openNightlyReview(
      { config: cfg(), census: collectCensus(), prepared: collectPrepared(), nowMs: Date.now() },
      makeDeps(ledger),
    );
    assert.equal(result.outcome, 'skipped');
    assert.match(result.reportLine ?? '', /the app tenant could not be resolved/);
  });

  it('nothing-to-decide when there are no decidable items', async () => {
    const ledger = makeFakeLedger();
    const result = await openNightlyReview(
      { config: cfg(), census: makeCensus([]), prepared: makePrepared([], new Map()), nowMs: Date.now() },
      makeDeps(ledger),
    );
    assert.equal(result.outcome, 'nothing-to-decide');
    assert.equal(result.suppressKeyboards, false);
    assert.equal(result.reportLine, undefined);
    assert.equal(composeNightlyReport('THE REPORT', result), 'THE REPORT');
    assert.equal(ledger.createdTasks.length, 0);
  });
});

describe('openNightlyReview — collect + open', () => {
  let dir: string;
  let ledger: FakeLedger;
  beforeEach(async () => {
    dir = await createTempPaHome();
    process.env.PA_VOICE_INBOX_TENANT = TENANT;
    ledger = makeFakeLedger();
    await seedCollectFixture(dir);
  });
  afterEach(async () => {
    delete process.env.PA_VOICE_INBOX_TENANT;
    await cleanup(dir);
  });

  it('collects in priority order, caps the form at 8 and carries the rest', async () => {
    const result = await openNightlyReview(
      { config: cfg(), census: collectCensus(), prepared: collectPrepared(), nowMs: Date.now() },
      makeDeps(ledger),
    );
    assert.equal(result.outcome, 'opened');
    assert.equal(result.suppressKeyboards, true);
    assert.equal(result.review?.items.length, 8);
    assert.equal(result.review?.carried, 3);
    assert.equal(result.reportLine, `Nightly review: 8 suggestions waiting in the app ("${reviewTitle(result.review!.date)}").`);

    // The decision task: source text, REVIEW_REQUEST_TEXT, self-rooted under
    // the root card, routed_to NULL, worker_dispatch_id NULL.
    const task = ledger.createdTasks[0];
    assert.equal(ledger.createdTasks.length, 1);
    assert.equal(task.source, 'text');
    assert.equal(task.request_text, REVIEW_REQUEST_TEXT);
    assert.equal(task.state, 'awaiting_input');
    assert.equal(task.routed_to, null);
    assert.equal(task.worker_dispatch_id, null);
    assert.equal(task.conversation_id, result.review!.conversation_id);
    assert.notEqual(task.conversation_id, task.task_id); // joined the root card's conversation

    // The form request: kind form, the frozen prompt, pending.
    const request = ledger.createdRequests[0];
    assert.equal(ledger.createdRequests.length, 1);
    assert.equal(request.kind, 'form');
    assert.equal(request.prompt, REVIEW_FORM_PROMPT);
    assert.equal(request.status, 'pending');
    assert.equal(request.tenant_id, TENANT);

    // The transition to running carries the review progress step.
    assert.ok(ledger.transitions.some((t) => t.taskId === task.task_id && t.toState === 'running'));

    // The store record.
    const { store } = await readReviewsStore(dir);
    const record = store.reviews[result.review!.date];
    assert.ok(record);
    assert.equal(record.status, 'pending');
    assert.equal(record.tenant_id, TENANT);
    assert.equal(record.task_id, task.task_id);
    assert.equal(record.request_id, request.request_id);
    assert.equal(record.carried, 3);
    assert.deepEqual(record.decisions, []);
  });

  it('form steps: exact JSON with preselected Later on every step, priority order', async () => {
    const result = await openNightlyReview(
      { config: cfg(), census: collectCensus(), prepared: collectPrepared(), nowMs: Date.now() },
      makeDeps(ledger),
    );
    assert.equal(result.outcome, 'opened');
    const params = JSON.parse(ledger.createdRequests[0].params_json);
    const steps = params.steps as Array<{ id: string; title: string; decide: string; options: Array<{ label: string; note: string }>; preselected: string }>;
    assert.equal(steps.length, 8);
    // Priority order: 3 applied-change, 3 drafts, 2 subsystem (family + cluster are carried).
    assert.equal(steps[0].title, 'Change to Skill a');
    assert.equal(steps[0].decide, 'This change was made automatically to an important skill. Keep it, or put things back the way they were.');
    assert.equal(steps[3].title, 'New skill: Draft 0');
    assert.equal(steps[3].decide, 'This was suggested overnight but did not pass the automatic checks. Install it anyway, or throw it away.');
    assert.equal(steps[6].title, 'Recurring problem: Requests waiting with nobody picking the…');
    assert.equal(steps[6].decide, 'This problem keeps coming back. An automatic fix can be tried tonight, with the usual safety checks.');
    assert.equal(steps[7].title, 'Recurring problem: The request router falling back to defau…');
    // Every step preselected Later, with the kind's exact options.
    for (let i = 0; i < steps.length; i++) {
      const step = steps[i];
      assert.equal(step.id, `s${i + 1}`);
      assert.equal(step.preselected, 'Later');
      const kind = result.review!.items[i].kind;
      assert.deepEqual(step.options, REVIEW_CHOICES[kind].map((c) => ({ label: c.label, note: c.note })));
    }
  });

  it('the root card carries the born-done summary with the carried sentence', async () => {
    let captured: CapturedCard | undefined;
    const result = await openNightlyReview(
      { config: cfg(), census: collectCensus(), prepared: collectPrepared(), nowMs: Date.now() },
      makeDeps(ledger, {
        cardTransportFn: async (card: any) => {
          captured = card;
          const taskId = 'vi-' + randomBytes(6).toString('hex');
          ledger.db.tasks.set(taskId, {
            task_id: taskId, tenant_id: TENANT, source: 'skill', request_text: card.title,
            state: 'done', conversation_id: taskId, routed_to: card.homeTopic ?? null, worker_dispatch_id: null,
          });
          return { ok: true, taskId };
        },
      }),
    );
    assert.equal(result.outcome, 'opened');
    assert.ok(captured);
    assert.equal(captured!.skill, 'self-improver');
    assert.equal(captured!.homeTopic, REVIEW_HOME_TOPIC);
    assert.equal(captured!.quiet, true);
    assert.equal(captured!.short, '8 suggestions need your decision.');
    assert.match(captured!.body, /^# Nightly review · /);
    assert.match(captured!.body, /- 3 automatic changes need your decision/);
    assert.match(captured!.body, /- 3 suggestions wait for you/);
    assert.match(captured!.body, /- 2 recurring problems could be fixed tonight/);
    assert.match(captured!.body, /3 more suggestions not listed — they come back in the next nightly review\./);
    assert.match(captured!.body, /Decide in the app — anything left on Later comes back tomorrow\./);
  });
});

describe('openNightlyReview — exclusions', () => {
  let dir: string;
  let ledger: FakeLedger;
  beforeEach(async () => {
    dir = await createTempPaHome();
    process.env.PA_VOICE_INBOX_TENANT = TENANT;
    ledger = makeFakeLedger();
  });
  afterEach(async () => {
    delete process.env.PA_VOICE_INBOX_TENANT;
    await cleanup(dir);
  });

  async function openWith(census: AlertCensus, prepared: PreparedSystemic) {
    return openNightlyReview({ config: cfg(), census, prepared, nowMs: Date.now() }, makeDeps(ledger));
  }

  it('excludes an applied-change already decided by a later rollback-accepted', async () => {
    const now = Date.now();
    const dayAgo = new Date(now - 86_400_000).toISOString();
    await appendAuditRecord({
      ts: dayAgo, draft: 'd1', source_type: 'failure', action: 'applied-code-fix',
      risk_flags: ['critical-skill'], reason: 'x', target_skill: 'skill-a', commit_hash: 'deadbeef'.repeat(4) + '0',
    });
    await appendAuditRecord({
      ts: new Date(now - 43_200_000).toISOString(), draft: 'd1', source_type: 'failure', action: 'rollback-accepted',
      risk_flags: [], reason: 'kept', target_skill: 'skill-a', commit_hash: 'deadbeef'.repeat(4) + '0',
      accepted_at: new Date(now - 43_200_000).toISOString(), accepted_by: 'operator',
    });
    const result = await openWith(collectCensus(), collectPrepared());
    // The only applied-change candidate is excluded ⇒ nothing decidable from it.
    assert.ok(!result.review?.items.some((it) => it.kind === 'applied-change' && it.key.includes('deadbeef')));
  });

  it('excludes a draft already operator-approved after proposed_at', async () => {
    const now = Date.now();
    await createTempDraft(dir, 'draft-decided', 'Prompt.', makeMeta({ proposed_at: new Date(now - 86_400_000).toISOString() }));
    await appendAuditRecord({
      ts: new Date(now - 43_200_000).toISOString(), draft: 'draft-decided', source_type: 'failure',
      action: 'operator-approved-draft', risk_flags: [], reason: 'x', item_kind: 'draft', item_key: 'draft-decided', decided_via: 'pwa',
    });
    const result = await openWith(collectCensus(), collectPrepared());
    assert.ok(!result.review?.items.some((it) => it.kind === 'draft' && it.key === 'draft-decided'));
  });

  it('excludes a subsystem family already in config.autoApplyFamilies', async () => {
    const result = await openWith(
      collectCensus(),
      collectPrepared(),
    );
    // Sanity: the family IS decidable without the exclusion.
    assert.ok(result.review?.items.some((it) => it.kind === 'subsystem'));
    // Now with the exclusion:
    const excluded = await openNightlyReview(
      { config: cfg({ self_improver: { systemic: { autoApplyFamilies: ['sys-voice-route-unpicked'] } } }), census: collectCensus(), prepared: collectPrepared(), nowMs: Date.now() },
      makeDeps(ledger),
    );
    assert.ok(!excluded.review?.items.some((it) => it.kind === 'subsystem' && it.key === 'sys-voice-route-unpicked'));
  });

  it('excludes a subsystem family with an active grant (already granted)', async () => {
    await mutateReviewsStore(dir, (store) => {
      store.grants.push({
        family: 'sys-voice-route-unpicked', code_target_at_grant: null,
        granted_at: new Date().toISOString(), granted_date: new Date().toISOString().slice(0, 10),
        expires_after_nights: 3, decided_via: 'pwa', decision_ref: null,
      });
    });
    const result = await openWith(collectCensus(), collectPrepared());
    assert.ok(!result.review?.items.some((it) => it.kind === 'subsystem' && it.key === 'sys-voice-route-unpicked'));
  });

  it('excludes a family with a fix record (already muted)', async () => {
    await appendFixRecord(dir, { family: 'sys-worker-spawn-auth', fixedAt: new Date().toISOString(), note: 'muted', source: 'operator-decision' });
    const result = await openWith(collectCensus(), collectPrepared());
    assert.ok(!result.review?.items.some((it) => it.kind === 'family' && it.key === 'sys-worker-spawn-auth'));
  });

  it('excludes a cluster with a fix record containing the key (already handled)', async () => {
    await appendFixRecord(dir, { family: 'complaint-cluster:vi-0123456789ab', fixedAt: new Date().toISOString(), note: 'complaint cluster vi-0123456789ab marked handled', source: 'operator-decision' });
    const result = await openWith(collectCensus(), collectPrepared());
    assert.ok(!result.review?.items.some((it) => it.kind === 'cluster'));
  });
});

describe('openNightlyReview — no-step list', () => {
  let dir: string;
  let ledger: FakeLedger;
  beforeEach(async () => {
    dir = await createTempPaHome();
    process.env.PA_VOICE_INBOX_TENANT = TENANT;
    ledger = makeFakeLedger();
  });
  afterEach(async () => {
    delete process.env.PA_VOICE_INBOX_TENANT;
    await cleanup(dir);
  });

  it('a candidate whose problem stopped lands in the no-step list, not the form', async () => {
    const now = Date.now();
    const dayAgo = new Date(now - 86_400_000).toISOString();
    // A pending draft (decidable) so the review opens.
    await createTempDraft(dir, 'draft-0', 'Prompt.', makeMeta({ proposed_at: dayAgo }));
    // The subsystem family's nights lack today + yesterday ⇒ assessItem: not-applicable.
    const census = makeCensus([
      makeCensusFamily({ family: 'sys-voice-route-unpicked', owner: 'voice-inbox-fallback', count: 5 }),
    ]);
    const prepared = makePrepared(
      [makeCensusFamily({ family: 'sys-voice-route-unpicked', owner: 'voice-inbox-fallback', count: 5 })],
      new Map([['sys-voice-route-unpicked', { fix_class: 'code', code_target: 'pa/src/lib/maintenance/jobs/voice-inbox-fallback.ts' }]]),
    );
    await writeSystemicState(dir, {
      version: 1,
      families: { 'sys-voice-route-unpicked': { nights: ['2026-09-20'] } },
      clusters: {},
    });
    let captured: CapturedCard | undefined;
    const result = await openNightlyReview(
      { config: cfg(), census, prepared, nowMs: now },
      makeDeps(ledger, {
        cardTransportFn: async (card: any) => {
          captured = card;
          const taskId = 'vi-' + randomBytes(6).toString('hex');
          ledger.db.tasks.set(taskId, {
            task_id: taskId, tenant_id: TENANT, source: 'skill', request_text: card.title,
            state: 'done', conversation_id: taskId, routed_to: card.homeTopic ?? null, worker_dispatch_id: null,
          });
          return { ok: true, taskId };
        },
      }),
    );
    assert.equal(result.outcome, 'opened');
    // The subsystem item is in the card's no-step list, not the form.
    assert.ok(!result.review?.items.some((it) => it.kind === 'subsystem'));
    assert.ok(captured);
    assert.match(captured!.body, /## Also noted — nothing for you to decide/);
    assert.match(captured!.body, /Recurring problem: Requests waiting with nobody picking the… — /);
  });
});

describe('openNightlyReview — withdrawal sweep', () => {
  let dir: string;
  let ledger: FakeLedger;
  beforeEach(async () => {
    dir = await createTempPaHome();
    process.env.PA_VOICE_INBOX_TENANT = TENANT;
    ledger = makeFakeLedger();
    await seedCollectFixture(dir);
  });
  afterEach(async () => {
    delete process.env.PA_VOICE_INBOX_TENANT;
    await cleanup(dir);
  });

  it('withdraws a prior pending review: cancel → complete only when cancelled ≥ 1 → store withdrawn', async () => {
    const now = Date.now();
    const priorTask = 'vi-' + randomBytes(6).toString('hex');
    const priorRequest = 'ir-' + randomBytes(6).toString('hex');
    ledger.db.tasks.set(priorTask, {
      task_id: priorTask, tenant_id: TENANT, source: 'text', request_text: REVIEW_REQUEST_TEXT,
      state: 'awaiting_input', conversation_id: priorTask, routed_to: null, worker_dispatch_id: null,
    });
    ledger.db.requests.set(priorRequest, {
      request_id: priorRequest, task_id: priorTask, tenant_id: TENANT, kind: 'form',
      prompt: REVIEW_FORM_PROMPT, params_json: '{}', status: 'pending', answer_pointer: null,
    });
    const yesterday = istDateOf(now - 24 * 3_600_000);
    await mutateReviewsStore(dir, (store) => {
      store.reviews[yesterday] = {
        date: yesterday, tenant_id: TENANT, conversation_id: priorTask, task_id: priorTask,
        request_id: priorRequest, title: reviewTitle(yesterday), opened_at: new Date(now - 86_400_000).toISOString(),
        status: 'pending', items: [], carried: 0, decisions: [], lease: null,
      };
    });

    const cancelCalls: string[] = [];
    const completeCalls: Array<{ taskId: string; summary: string }> = [];
    const result = await openNightlyReview(
      { config: cfg(), census: collectCensus(), prepared: collectPrepared(), nowMs: now },
      makeDeps(ledger, {
        cancelInputRequestFn: async (taskId) => { cancelCalls.push(taskId); return 1; },
        completeTaskFn: async (taskId, summary) => { completeCalls.push({ taskId, summary }); return true; },
      }),
    );
    assert.equal(result.outcome, 'opened');
    // The prior review's ask was cancelled and the task completed with the superseded text.
    assert.deepEqual(cancelCalls, [priorTask]);
    assert.deepEqual(completeCalls, [{ taskId: priorTask, summary: "Superseded by tonight's review." }]);
    // The store marks the prior review withdrawn.
    const { store } = await readReviewsStore(dir);
    assert.equal(store.reviews[yesterday]?.status, 'withdrawn');
    assert.equal(store.reviews[yesterday]?.close_note, 'withdrawn');
  });

  it('leaves a prior review alone when the cancel reports cancelled = 0 (the consumer still owes it)', async () => {
    const now = Date.now();
    const priorTask = 'vi-' + randomBytes(6).toString('hex');
    const priorRequest = 'ir-' + randomBytes(6).toString('hex');
    ledger.db.tasks.set(priorTask, {
      task_id: priorTask, tenant_id: TENANT, source: 'text', request_text: REVIEW_REQUEST_TEXT,
      state: 'awaiting_input', conversation_id: priorTask, routed_to: null, worker_dispatch_id: null,
    });
    ledger.db.requests.set(priorRequest, {
      request_id: priorRequest, task_id: priorTask, tenant_id: TENANT, kind: 'form',
      prompt: REVIEW_FORM_PROMPT, params_json: '{}', status: 'pending', answer_pointer: null,
    });
    const yesterday = istDateOf(now - 24 * 3_600_000);
    await mutateReviewsStore(dir, (store) => {
      store.reviews[yesterday] = {
        date: yesterday, tenant_id: TENANT, conversation_id: priorTask, task_id: priorTask,
        request_id: priorRequest, title: reviewTitle(yesterday), opened_at: new Date(now - 86_400_000).toISOString(),
        status: 'pending', items: [], carried: 0, decisions: [], lease: null,
      };
    });

    const completeCalls: Array<{ taskId: string; summary: string }> = [];
    const result = await openNightlyReview(
      { config: cfg(), census: collectCensus(), prepared: collectPrepared(), nowMs: now },
      makeDeps(ledger, {
        cancelInputRequestFn: async () => 0, // C-10: nothing cancelled — the request was answered
        completeTaskFn: async (taskId, summary) => { completeCalls.push({ taskId, summary }); return true; },
      }),
    );
    assert.equal(result.outcome, 'opened');
    // No completion, no store change — the consumer still owes that review.
    assert.equal(completeCalls.length, 0);
    const { store } = await readReviewsStore(dir);
    assert.equal(store.reviews[yesterday]?.status, 'pending');
  });
});
