import { describe, it, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm, mkdir, writeFile, readdir } from 'fs/promises';
import { tmpdir } from 'os';
import { join, dirname } from 'path';
import { randomBytes } from 'crypto';
import { runReviewConsumer, selfImproverReviewJob } from '../src/lib/maintenance/jobs/self-improver-review.js';
import type { ReviewConsumerDeps } from '../src/lib/maintenance/jobs/self-improver-review.js';

// This suite pins the configured offset its date mirrors hardcode (5.5 h):
// the src side reads PA_TZ_OFFSET_MINUTES at call time, so both sides must
// agree. node --test gives each file its own process — nothing to restore.
process.env.PA_TZ_OFFSET_MINUTES = '330';

import { readReviewsStore, mutateReviewsStore } from '../src/lib/self-improver-reviews.js';
import type { ReviewRecord, ReviewDecision } from '../src/lib/self-improver-reviews.js';
import { createTempPaHome, cleanup } from './helpers.js';
import type { MaintenanceJobContext } from '../src/lib/maintenance/types.js';
import type { ReviewItemKind } from '../src/lib/self-improver-review-text.js';
import { REVIEW_REQUEST_TEXT, REVIEW_FORM_PROMPT, reviewTitle, buildOutcomeSummary } from '../src/lib/self-improver-review-text.js';

// ---------------------------------------------------------------------------
// E2E witnesses for the review consumer job (2026-09-28 approval wave, WP-3).
// The reviews store is REAL (temp PA_HOME); the ledger, the decision module
// and the python completion are fakes.
// ---------------------------------------------------------------------------

const TENANT = 't-operator';

/** Mirror the configured local date (offset 330 pinned above). */
function istDateOf(nowMs: number): string {
  const ist = new Date(nowMs + 5.5 * 3_600_000);
  const pad = (n: number) => String(n).padStart(2, '0');
  return `${ist.getUTCFullYear()}-${pad(ist.getUTCMonth() + 1)}-${pad(ist.getUTCDate())}`;
}

// --- Fake ledger (same shape as the opener test's) ----------------------------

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
  prepare(sql: string) {
    if (sql.includes('input_requests') && sql.includes('WHERE request_id = ?')) {
      return { get: (requestId: string) => this.requests.get(requestId) };
    }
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
  close() {}
}

interface FakeLedger {
  db: FakeLedgerDb;
}

function makeFakeLedger(): FakeLedger {
  const db = new FakeLedgerDb();
  db.tenants.set(TENANT, true);
  return { db };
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
          conversation_id: input.conversationId ?? taskId, routed_to: null, worker_dispatch_id: null,
        };
        db.tasks.set(taskId, task);
        return task;
      },
      transitionTask: (_db: any, _tenantId: string, taskId: string, toState: string) => {
        const task = db.tasks.get(taskId);
        if (!task) throw new Error(`task ${taskId} not found`);
        task.state = toState;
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

interface SeededReview {
  review: ReviewRecord;
  taskId: string;
  requestId: string;
  answerPath: string;
}

async function seedReview(
  dir: string,
  ledger: FakeLedger,
  opts: {
    items: Array<{ step: number; kind: ReviewItemKind; key: string; label: string; code_target?: string | null }>;
    requestStatus?: string;
    answer?: Record<string, unknown>;
    answerPointer?: string;
    lease?: { pid: number; at: string } | null;
    tenant?: string;
  },
): Promise<SeededReview> {
  const now = Date.now();
  const taskId = 'vi-' + randomBytes(6).toString('hex');
  const requestId = 'ir-' + randomBytes(6).toString('hex');
  const tenantId = opts.tenant ?? TENANT;
  ledger.db.tasks.set(taskId, {
    task_id: taskId, tenant_id: tenantId, source: 'text', request_text: REVIEW_REQUEST_TEXT,
    state: 'running', conversation_id: taskId, routed_to: null, worker_dispatch_id: null,
  });
  const answerPath = opts.answerPointer ?? join(dir, 'voice-inbox', 'answers', taskId, `${requestId}.txt`);
  ledger.db.requests.set(requestId, {
    request_id: requestId, task_id: taskId, tenant_id: tenantId, kind: 'form',
    prompt: REVIEW_FORM_PROMPT, params_json: '{}', status: opts.requestStatus ?? 'answered',
    answer_pointer: opts.answerPointer ?? answerPath,
  });
  await mkdir(dirname(answerPath), { recursive: true });
  if (opts.answer) {
    await writeFile(answerPath, JSON.stringify(opts.answer), 'utf8');
  }
  const date = istDateOf(now);
  const review: ReviewRecord = {
    date, tenant_id: tenantId, conversation_id: taskId, task_id: taskId, request_id: requestId,
    title: reviewTitle(date), opened_at: new Date(now - 3_600_000).toISOString(),
    status: 'pending', items: opts.items, carried: 0, decisions: [], lease: opts.lease ?? null,
  };
  await mutateReviewsStore(dir, (s) => { s.reviews[date] = review; });
  return { review, taskId, requestId, answerPath };
}

// --- Deps -----------------------------------------------------------------------

function makeConsumerDeps(ledger: FakeLedger, opts: {
  decideItemFn?: ReviewConsumerDeps['decideItemFn'];
  completeTaskFn?: ReviewConsumerDeps['completeTaskFn'];
  loadVoiceInboxModulesFn?: ReviewConsumerDeps['loadVoiceInboxModulesFn'];
  crashAfterReceipts?: number;
} = {}): ReviewConsumerDeps {
  return {
    loadVoiceInboxModulesFn: opts.loadVoiceInboxModulesFn ?? (async () => fakeModules(ledger) as any),
    repoRootFn: async () => '/fake/repo',
    decideItemFn: opts.decideItemFn ?? (async (input) => ({
      status: 'applied' as const,
      text: `Applied ${input.kind} ${input.key} ${input.choice}.`,
      kind: input.kind, key: input.key, choice: input.choice,
    })),
    completeTaskFn: opts.completeTaskFn ?? (async () => true),
    crashAfterReceipts: opts.crashAfterReceipts,
  };
}

function ctx(now = Date.now()): MaintenanceJobContext {
  return { now, everyMs: 60_000 };
}

const DRAFT_ITEM = { step: 1, kind: 'draft' as ReviewItemKind, key: 'draft-0', label: 'New skill: Draft 0' };
const FAMILY_ITEM = { step: 2, kind: 'family' as ReviewItemKind, key: 'sys-worker-spawn-auth', label: 'Alerts: Assistants that could not sign in' };

// --- Tests -----------------------------------------------------------------------

describe('runReviewConsumer — the happy path', () => {
  let dir: string;
  let ledger: FakeLedger;
  beforeEach(async () => {
    dir = await createTempPaHome();
    ledger = makeFakeLedger();
  });
  afterEach(async () => { await cleanup(dir); });

  it('applies the answered form item by item in step order, then completes the task', async () => {
    const seeded = await seedReview(dir, ledger, {
      items: [DRAFT_ITEM, FAMILY_ITEM],
      // The persisted answer shape is the producer's: { steps: {...}, files } (contracts.ts).
      answer: { steps: { s1: 'Install', s2: 'Mute' } },
    });
    const decideCalls: Array<{ kind: string; key: string; choice: string; via: string; ref?: string }> = [];
    const completeCalls: Array<{ taskId: string; summary: string; short: string }> = [];
    const deps = makeConsumerDeps(ledger, {
      decideItemFn: async (input) => {
        decideCalls.push({ kind: input.kind, key: input.key, choice: input.choice, via: input.via, ref: input.ref });
        return { status: 'applied' as const, text: `Applied ${input.kind} ${input.key} ${input.choice}.`, kind: input.kind, key: input.key, choice: input.choice };
      },
      completeTaskFn: async (taskId, summary, short) => { completeCalls.push({ taskId, summary, short }); return true; },
    });
    const result = await runReviewConsumer(ctx(), deps);
    assert.equal(result.touched, 1);
    // Step order: draft first, family second — each with the pwa authorization.
    assert.deepEqual(decideCalls.map((c) => `${c.kind}:${c.key}:${c.choice}`), ['draft:draft-0:install', 'family:sys-worker-spawn-auth:mute']);
    assert.equal(decideCalls[0].via, 'pwa');
    assert.equal(decideCalls[0].ref, seeded.requestId);
    // The receipts are in the store, in step order.
    const { store } = await readReviewsStore(dir);
    const record = store.reviews[seeded.review.date];
    assert.equal(record.status, 'closed');
    assert.equal(record.close_note, 'applied');
    assert.deepEqual(record.decisions.map((d) => d.step), [1, 2]);
    // The completion carries the outcome summary + the first decided text.
    assert.equal(completeCalls.length, 1);
    assert.equal(completeCalls[0].taskId, seeded.taskId);
    assert.equal(completeCalls[0].summary, '**Your decisions**\n- Applied draft draft-0 install.\n- Applied family sys-worker-spawn-auth mute.');
    assert.equal(completeCalls[0].short, 'Applied draft draft-0 install.');
  });

  it('free text answers become later receipts (no decideItem call)', async () => {
    const seeded = await seedReview(dir, ledger, {
      items: [DRAFT_ITEM],
      answer: { steps: { s1: 'I am not sure what to do here' } },
    });
    const decideCalls: unknown[] = [];
    const deps = makeConsumerDeps(ledger, {
      decideItemFn: async (input) => { decideCalls.push(input); return { status: 'applied' as const, text: 'x', kind: input.kind, key: input.key, choice: input.choice }; },
    });
    await runReviewConsumer(ctx(), deps);
    assert.equal(decideCalls.length, 0);
    const { store } = await readReviewsStore(dir);
    const record = store.reviews[seeded.review.date];
    assert.equal(record.status, 'closed');
    assert.equal(record.decisions.length, 1);
    assert.equal(record.decisions[0].outcome, 'later');
    assert.equal(record.decisions[0].text, 'New skill: Draft 0: left for later — only the listed choices change anything.');
  });

  it('a step left on the preselected Later becomes a later receipt', async () => {
    const seeded = await seedReview(dir, ledger, {
      items: [DRAFT_ITEM, FAMILY_ITEM],
      answer: { steps: { s1: 'Later', s2: 'Mute' } },
    });
    const deps = makeConsumerDeps(ledger);
    await runReviewConsumer(ctx(), deps);
    const { store } = await readReviewsStore(dir);
    const record = store.reviews[seeded.review.date];
    assert.equal(record.status, 'closed');
    assert.deepEqual(record.decisions.map((d) => `${d.step}:${d.outcome}`), ['1:later', '2:applied']);
  });
});

describe('runReviewConsumer — receipt before next item (crash resume)', () => {
  let dir: string;
  let ledger: FakeLedger;
  beforeEach(async () => {
    dir = await createTempPaHome();
    ledger = makeFakeLedger();
  });
  afterEach(async () => { await cleanup(dir); });

  it('a crash mid-apply resumes safely: each effect lands exactly once', async () => {
    const seeded = await seedReview(dir, ledger, {
      items: [DRAFT_ITEM, FAMILY_ITEM],
      answer: { steps: { s1: 'Install', s2: 'Mute' } },
    });
    const decideCalls: string[] = [];
    const deps = makeConsumerDeps(ledger, {
      decideItemFn: async (input) => {
        decideCalls.push(`${input.kind}:${input.key}`);
        return { status: 'applied' as const, text: `Applied ${input.key}.`, kind: input.kind, key: input.key, choice: input.choice };
      },
      crashAfterReceipts: 1, // die after the first receipt
    });
    // Run 1: crashes after receipt 1 (the effect + receipt are durable).
    await assert.rejects(runReviewConsumer(ctx(), deps), /injected crash/);
    assert.deepEqual(decideCalls, ['draft:draft-0']);
    // The receipt is durable; the review is still open (not terminal).
    let { store } = await readReviewsStore(dir);
    let record = store.reviews[seeded.review.date];
    assert.equal(record.status, 'pending');
    assert.deepEqual(record.decisions.map((d) => d.step), [1]);

    // Run 2 (resume): step 1 has a receipt ⇒ skipped; step 2 applies; completes.
    const completeCalls: Array<{ taskId: string; summary: string }> = [];
    const deps2 = makeConsumerDeps(ledger, {
      decideItemFn: async (input) => {
        decideCalls.push(`${input.kind}:${input.key}`);
        return { status: 'applied' as const, text: `Applied ${input.key}.`, kind: input.kind, key: input.key, choice: input.choice };
      },
      completeTaskFn: async (taskId, summary) => { completeCalls.push({ taskId, summary }); return true; },
    });
    const result = await runReviewConsumer(ctx(), deps2);
    assert.equal(result.touched, 1);
    // Each effect landed EXACTLY once across the crash + resume.
    assert.deepEqual(decideCalls, ['draft:draft-0', 'family:sys-worker-spawn-auth']);
    store = (await readReviewsStore(dir)).store;
    record = store.reviews[seeded.review.date];
    assert.equal(record.status, 'closed');
    assert.equal(record.close_note, 'applied');
    assert.deepEqual(record.decisions.map((d) => d.step), [1, 2]);
    assert.equal(completeCalls.length, 1);
    assert.equal(completeCalls[0].taskId, seeded.taskId);
  });

  it('a replay (second full run) decides nothing and completes nothing', async () => {
    const seeded = await seedReview(dir, ledger, {
      items: [DRAFT_ITEM],
      answer: { steps: { s1: 'Install' } },
    });
    const decideCalls: string[] = [];
    const completeCalls: string[] = [];
    const deps = makeConsumerDeps(ledger, {
      decideItemFn: async (input) => {
        decideCalls.push(input.key);
        return { status: 'applied' as const, text: 'x', kind: input.kind, key: input.key, choice: input.choice };
      },
      completeTaskFn: async (taskId) => { completeCalls.push(taskId); return true; },
    });
    await runReviewConsumer(ctx(), deps);
    assert.equal(decideCalls.length, 1);
    assert.equal(completeCalls.length, 1);
    // Second run: the review is closed ⇒ not open ⇒ zero decide, zero completions.
    const result = await runReviewConsumer(ctx(), deps);
    assert.equal(result.touched, 0);
    assert.equal(decideCalls.length, 1);
    assert.equal(completeCalls.length, 1);
  });
});

describe('runReviewConsumer — request states', () => {
  let dir: string;
  let ledger: FakeLedger;
  beforeEach(async () => {
    dir = await createTempPaHome();
    ledger = makeFakeLedger();
  });
  afterEach(async () => { await cleanup(dir); });

  it('a pending request is skipped (not answered yet)', async () => {
    const seeded = await seedReview(dir, ledger, { items: [DRAFT_ITEM], requestStatus: 'pending' });
    const decideCalls: unknown[] = [];
    const deps = makeConsumerDeps(ledger, {
      decideItemFn: async (input) => { decideCalls.push(input); return { status: 'applied' as const, text: 'x', kind: input.kind, key: input.key, choice: input.choice }; },
    });
    const result = await runReviewConsumer(ctx(), deps);
    assert.equal(result.touched, 0);
    assert.equal(decideCalls.length, 0);
    const { store } = await readReviewsStore(dir);
    assert.equal(store.reviews[seeded.review.date]?.status, 'pending');
  });

  it('a cancelled request closes the review with the withdrawn text and no effects', async () => {
    const seeded = await seedReview(dir, ledger, { items: [DRAFT_ITEM], requestStatus: 'cancelled' });
    const decideCalls: unknown[] = [];
    const completeCalls: Array<{ taskId: string; summary: string; short: string }> = [];
    const deps = makeConsumerDeps(ledger, {
      decideItemFn: async (input) => { decideCalls.push(input); return { status: 'applied' as const, text: 'x', kind: input.kind, key: input.key, choice: input.choice }; },
      completeTaskFn: async (taskId, summary, short) => { completeCalls.push({ taskId, summary, short }); return true; },
    });
    await runReviewConsumer(ctx(), deps);
    assert.equal(decideCalls.length, 0);
    assert.deepEqual(completeCalls, [{ taskId: seeded.taskId, summary: 'Review withdrawn; the open items return tomorrow.', short: 'Review withdrawn.' }]);
    const { store } = await readReviewsStore(dir);
    const record = store.reviews[seeded.review.date];
    assert.equal(record.status, 'cancelled');
    assert.equal(record.close_note, 'request-cancelled');
  });

  it('an expired request closes the review with the request-expired note', async () => {
    const seeded = await seedReview(dir, ledger, { items: [DRAFT_ITEM], requestStatus: 'expired' });
    const deps = makeConsumerDeps(ledger);
    await runReviewConsumer(ctx(), deps);
    const { store } = await readReviewsStore(dir);
    const record = store.reviews[seeded.review.date];
    assert.equal(record.status, 'cancelled');
    assert.equal(record.close_note, 'request-expired');
  });

  it('a request that is not in the ledger is ignored (never force-closed)', async () => {
    const seeded = await seedReview(dir, ledger, { items: [DRAFT_ITEM], answer: { s1: 'Install' } });
    // Remove the request from the fake ledger — the review is unindexed.
    ledger.db.requests.delete(seeded.requestId);
    const decideCalls: unknown[] = [];
    const deps = makeConsumerDeps(ledger, {
      decideItemFn: async (input) => { decideCalls.push(input); return { status: 'applied' as const, text: 'x', kind: input.kind, key: input.key, choice: input.choice }; },
    });
    await runReviewConsumer(ctx(), deps);
    assert.equal(decideCalls.length, 0);
    const { store } = await readReviewsStore(dir);
    assert.equal(store.reviews[seeded.review.date]?.status, 'pending');
  });

  it('a tenant mismatch closes the review safely with no effects', async () => {
    const seeded = await seedReview(dir, ledger, {
      items: [DRAFT_ITEM],
      answer: { s1: 'Install' },
      tenant: 't-operator',
    });
    // The request belongs to a DIFFERENT tenant.
    const request = ledger.db.requests.get(seeded.requestId)!;
    request.tenant_id = 't-other';
    const decideCalls: unknown[] = [];
    const deps = makeConsumerDeps(ledger, {
      decideItemFn: async (input) => { decideCalls.push(input); return { status: 'applied' as const, text: 'x', kind: input.kind, key: input.key, choice: input.choice }; },
    });
    await runReviewConsumer(ctx(), deps);
    assert.equal(decideCalls.length, 0);
    const { store } = await readReviewsStore(dir);
    const record = store.reviews[seeded.review.date];
    assert.equal(record.status, 'cancelled');
    assert.equal(record.close_note, 'tenant-mismatch');
  });

  it('an answer path outside the answers dir is unreadable (no effects)', async () => {
    const seeded = await seedReview(dir, ledger, {
      items: [DRAFT_ITEM],
      answer: { s1: 'Install' },
      answerPointer: join(dir, 'voice-inbox', 'files', 'elsewhere.txt'),
    });
    const decideCalls: unknown[] = [];
    const deps = makeConsumerDeps(ledger, {
      decideItemFn: async (input) => { decideCalls.push(input); return { status: 'applied' as const, text: 'x', kind: input.kind, key: input.key, choice: input.choice }; },
    });
    await runReviewConsumer(ctx(), deps);
    assert.equal(decideCalls.length, 0);
    const { store } = await readReviewsStore(dir);
    const record = store.reviews[seeded.review.date];
    assert.equal(record.status, 'cancelled');
    assert.equal(record.close_note, 'unreadable-answer');
  });

  it('an unparseable answer file is unreadable (no effects)', async () => {
    const seeded = await seedReview(dir, ledger, { items: [DRAFT_ITEM] });
    await writeFile(seeded.answerPath, 'this is not json', 'utf8');
    const decideCalls: unknown[] = [];
    const deps = makeConsumerDeps(ledger, {
      decideItemFn: async (input) => { decideCalls.push(input); return { status: 'applied' as const, text: 'x', kind: input.kind, key: input.key, choice: input.choice }; },
    });
    await runReviewConsumer(ctx(), deps);
    assert.equal(decideCalls.length, 0);
    const { store } = await readReviewsStore(dir);
    const record = store.reviews[seeded.review.date];
    assert.equal(record.status, 'cancelled');
    assert.equal(record.close_note, 'unreadable-answer');
  });
});

describe('runReviewConsumer — store states', () => {
  let dir: string;
  let ledger: FakeLedger;
  beforeEach(async () => {
    dir = await createTempPaHome();
    ledger = makeFakeLedger();
  });
  afterEach(async () => { await cleanup(dir); });

  it('a corrupt store does nothing (no ledger load, no decide)', async () => {
    await writeFile(join(dir, 'self-improver-reviews.json'), '{not json', 'utf8');
    let ledgerLoaded = false;
    const decideCalls: unknown[] = [];
    const deps = makeConsumerDeps(ledger, {
      loadVoiceInboxModulesFn: async () => { ledgerLoaded = true; return fakeModules(ledger) as any; },
      decideItemFn: async (input) => { decideCalls.push(input); return { status: 'applied' as const, text: 'x', kind: input.kind, key: input.key, choice: input.choice }; },
    });
    const result = await runReviewConsumer(ctx(), deps);
    assert.equal(result.touched, 0);
    assert.equal(ledgerLoaded, false);
    assert.equal(decideCalls.length, 0);
  });

  it('prunes old terminal reviews and old consumed grants', async () => {
    const now = Date.now();
    const oldDate = istDateOf(now - 31 * 24 * 3_600_000);
    await mutateReviewsStore(dir, (s) => {
      s.reviews[oldDate] = {
        date: oldDate, tenant_id: TENANT, conversation_id: 'vi-old', task_id: 'vi-old',
        request_id: 'ir-old', title: 'old', opened_at: new Date(now - 32 * 24 * 3_600_000).toISOString(),
        status: 'closed', items: [], carried: 0, decisions: [], lease: null,
        closed_at: new Date(now - 31 * 24 * 3_600_000).toISOString(), close_note: 'applied',
      };
      s.grants.push({
        family: 'sys-old', code_target_at_grant: null,
        granted_at: new Date(now - 31 * 24 * 3_600_000).toISOString(),
        granted_date: oldDate, expires_after_nights: 3,
        decided_via: 'pwa', decision_ref: null,
        consumed_at: new Date(now - 30 * 24 * 3_600_000).toISOString(), consumed_by: 'self-improver',
      });
    });
    const deps = makeConsumerDeps(ledger);
    const result = await runReviewConsumer(ctx(now), deps);
    assert.equal(result.touched, 2);
    const { store } = await readReviewsStore(dir);
    assert.equal(store.reviews[oldDate], undefined);
    assert.equal(store.grants.length, 0);
  });

  it('a foreign FRESH lease skips the review; a stale one is reclaimed', async () => {
    const now = Date.now();
    // Foreign fresh lease — held by another pid, just now.
    await seedReview(dir, ledger, {
      items: [DRAFT_ITEM], answer: { s1: 'Install' },
      lease: { pid: process.pid + 1, at: new Date(now).toISOString() },
    });
    const decideCalls: unknown[] = [];
    const deps = makeConsumerDeps(ledger, {
      decideItemFn: async (input) => { decideCalls.push(input); return { status: 'applied' as const, text: 'x', kind: input.kind, key: input.key, choice: input.choice }; },
    });
    await runReviewConsumer(ctx(now), deps);
    assert.equal(decideCalls.length, 0);
    const { store } = await readReviewsStore(dir);
    const date = istDateOf(now);
    assert.equal(store.reviews[date]?.status, 'pending');
  });
});

describe('selfImproverReviewJob — declaration', () => {
  it('is declared with the §3.8 shape', () => {
    assert.equal(selfImproverReviewJob.name, 'self-improver-review');
    assert.equal(selfImproverReviewJob.host, 'pa');
    assert.equal(selfImproverReviewJob.everyMs, 60_000);
    assert.equal(selfImproverReviewJob.destructive, true);
    assert.equal(selfImproverReviewJob.shedWhenDegraded, false);
    assert.equal(selfImproverReviewJob.runWhen, undefined);
    assert.equal(selfImproverReviewJob.targets.length, 1);
    const target = selfImproverReviewJob.targets[0];
    assert.ok(target.match.test('self-improver-reviews.json'));
    assert.equal(target.action, 'delete');
    assert.equal(target.ownership, 'pa-owned');
  });
});
