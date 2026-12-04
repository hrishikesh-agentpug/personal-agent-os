/**
 * WP-RP13 — the decision-card helper (SPEC §4.16 / §2.8).
 *
 * Fakes: the ledger module and the card transport are injected; the
 * subprocess is captured. The only real IO is the temp PA_HOME (secrets.env,
 * an answers pointer file) — no live `~/.pa` is touched.
 */
import { describe, it, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { mkdir, writeFile } from 'fs/promises';
import { join } from 'path';
import { tmpdir } from 'os';
import {
  resolveOperatorTenant,
  openDecisionCard,
  readDecisionAnswer,
  completeDecisionTask,
  completeVoiceTask,
} from '../src/lib/decision-card.js';
import type { DecisionCardDeps } from '../src/lib/decision-card.js';
import { createTempPaHome, cleanup } from './helpers.js';

const TENANT = 't-test';
const CARD_TASK_ID = 'vi-0123456789ab';
const DECISION_TASK_ID = 'vi-0123456789cd';
const REQUEST_ID = 'ir-0123456789ef';
const REPO_ROOT = join(tmpdir(), 'rp13-fake-repo');

/** The §2.8 ask prompt (AP) — the labels are the only strings that act. */
const ASK_PROMPT = 'What would you like to do?';

// ---------------------------------------------------------------------------
// Fakes
// ---------------------------------------------------------------------------

interface FakeTask {
  task_id: string; tenant_id: string; source: string; request_text: string;
  state: string; conversation_id: string; routed_to: string | null; worker_dispatch_id: string | null;
}

interface FakeRequest {
  request_id: string; task_id: string; tenant_id: string; kind: string;
  prompt: string; params_json: string; status: string; answer_pointer: string | null;
}

class FakeDb {
  txCount = 0;
  inTx = false;
  closed = false;
  constructor(readonly tenants: string[] = [TENANT], readonly members: string[] = []) {}
  prepare(sql: string) {
    // C33 sibling (2026-11-23): the table fallback reads each row's role;
    // every fake tenant is operator-role unless listed in `members`.
    if (sql.includes('SELECT role FROM tenants')) {
      return {
        get: (tenantId: string) =>
          this.tenants.includes(tenantId)
            ? { role: this.members.includes(tenantId) ? 'member' : 'operator' }
            : undefined,
      };
    }
    if (sql.includes('tenants') && sql.includes('WHERE tenant_id')) {
      return { get: (tenantId: string) => (this.tenants.includes(tenantId) ? {} : undefined) };
    }
    if (sql.includes('tenants')) {
      return { all: () => this.tenants.map((t) => ({ tenant_id: t })) };
    }
    throw new Error(`unexpected SQL: ${sql}`);
  }
  transaction<T>(fn: () => T): () => T {
    return () => {
      this.txCount++;
      this.inTx = true;
      try {
        return fn();
      } finally {
        this.inTx = false;
      }
    };
  }
  close() { this.closed = true; }
}

interface Call { inTx: boolean }

interface LedgerRec {
  opened: string[];
  createTask: Array<Call & { tenantId: string; input: { source: string; requestText: string; conversationId?: string } }>;
  transitions: Array<Call & { tenantId: string; taskId: string; toState: string; input: { eventKind: string; eventPayload?: Record<string, unknown> } }>;
  createInputRequest: Array<Call & { tenantId: string; taskId: string; input: { kind: string; prompt: string; params: unknown } }>;
  getInputRequest: Array<{ tenantId: string; taskId: string; requestId: string }>;
}

function fakeModules(db: FakeDb, rec: LedgerRec, throwOnCreate = false) {
  return {
    ledger: {
      openLedger: (path: string) => {
        rec.opened.push(path);
        return db;
      },
      createTask: (_db: unknown, tenantId: string, input: { source: string; requestText: string; conversationId?: string }) => {
        rec.createTask.push({ inTx: db.inTx, tenantId, input });
        if (throwOnCreate) throw new Error('ledger write refused');
        const task: FakeTask = {
          task_id: DECISION_TASK_ID, tenant_id: tenantId, source: input.source,
          request_text: input.requestText, state: 'received',
          conversation_id: input.conversationId ?? DECISION_TASK_ID,
          routed_to: null, worker_dispatch_id: null,
        };
        return task;
      },
      transitionTask: (_db: unknown, tenantId: string, taskId: string, toState: string, input: { eventKind: string; eventPayload?: Record<string, unknown> }) => {
        rec.transitions.push({ inTx: db.inTx, tenantId, taskId, toState, input });
        return { task: {}, event: {} };
      },
      createInputRequest: (_db: unknown, tenantId: string, taskId: string, input: { kind: string; prompt: string; params: unknown }) => {
        rec.createInputRequest.push({ inTx: db.inTx, tenantId, taskId, input });
        return { request: { request_id: REQUEST_ID }, task: {}, event: {} };
      },
      getInputRequest: (_db: unknown, tenantId: string, taskId: string, requestId: string) => {
        rec.getInputRequest.push({ tenantId, taskId, requestId });
        return undefined;
      },
    },
    bridgeWriter: {},
    briefing: {},
  } as unknown as Awaited<ReturnType<NonNullable<DecisionCardDeps['loadModules']>>>;
}

function emptyRec(): LedgerRec {
  return { opened: [], createTask: [], transitions: [], createInputRequest: [], getInputRequest: [] };
}

interface CardRec { card: Record<string, unknown>; opts: Record<string, unknown> }

function fakeCard(taskId: string | undefined = CARD_TASK_ID, ok = true) {
  const cards: CardRec[] = [];
  const fn = (async (card: Record<string, unknown>, opts: Record<string, unknown>) => {
    cards.push({ card, opts });
    return ok ? { ok: true, taskId } : { ok: false, reason: 'card-failed' as const };
  }) as unknown as NonNullable<DecisionCardDeps['cardFn']>;
  return { cards, fn };
}

interface SpawnRec { file: string; args: string[]; opts: Record<string, unknown> }

function fakeSpawn(code: number, rec: SpawnRec[]) {
  return ((file: string, args: string[], opts: Record<string, unknown>) => {
    rec.push({ file, args, opts });
    const child = new EventEmitter() as EventEmitter & { stdout?: EventEmitter; kill(): void };
    child.stdout = new EventEmitter();
    child.kill = () => {};
    setImmediate(() => child.emit('close', code));
    return child;
  }) as unknown as NonNullable<DecisionCardDeps['spawnFn']>;
}

const ENV_KEYS = ['PA_VOICE_INBOX_TENANT', 'PA_OPERATOR_USER_ID'] as const;
let savedEnv: Record<string, string | undefined>;

beforeEach(() => {
  savedEnv = Object.fromEntries(ENV_KEYS.map((k) => [k, process.env[k]]));
  for (const k of ENV_KEYS) delete process.env[k];
});

afterEach(() => {
  for (const k of ENV_KEYS) {
    if (savedEnv[k] === undefined) delete process.env[k];
    else process.env[k] = savedEnv[k]!;
  }
});

const baseInput = {
  skill: 'routing-policy',
  title: 'Routing policy needs a tap',
  body: 'Waiting for your tap:',
  short: 'Routing policy needs a tap',
  homeTopic: '0_0',
  requestText: 'routing policy decision',
};

// ---------------------------------------------------------------------------
// resolveOperatorTenant — the moved tenant rule (§2.8 / §4.16 Edit 1)
// ---------------------------------------------------------------------------

describe('resolveOperatorTenant', () => {
  it('T1: PA_VOICE_INBOX_TENANT wins', async () => {
    const ph = await createTempPaHome();
    try {
      process.env.PA_VOICE_INBOX_TENANT = TENANT;
      process.env.PA_OPERATOR_USER_ID = 'someone-else';
      assert.equal(await resolveOperatorTenant(new FakeDb([TENANT]), ph), TENANT);
    } finally {
      await cleanup(ph);
    }
  });

  it('T2: PA_OPERATOR_USER_ID from env, verified against tenants', async () => {
    const ph = await createTempPaHome();
    try {
      process.env.PA_OPERATOR_USER_ID = 'operator1';
      assert.equal(await resolveOperatorTenant(new FakeDb([`t-${'operator1'}`, TENANT]), ph), 't-operator1');
    } finally {
      await cleanup(ph);
    }
  });

  it('T3: PA_OPERATOR_USER_ID from a temp secrets.env', async () => {
    const ph = await createTempPaHome();
    try {
      await writeFile(join(ph, 'secrets.env'), `# comment\nPA_OPERATOR_USER_ID="operator2"\n`, 'utf8');
      assert.equal(await resolveOperatorTenant(new FakeDb(['t-operator2']), ph), 't-operator2');
    } finally {
      await cleanup(ph);
    }
  });

  it('T4: the single operator-role tenants row is the last fallback', async () => {
    const ph = await createTempPaHome();
    try {
      assert.equal(await resolveOperatorTenant(new FakeDb([TENANT]), ph), TENANT);
    } finally {
      await cleanup(ph);
    }
  });

  it('T5: a mistyped override that is not in tenants resolves undefined', async () => {
    const ph = await createTempPaHome();
    try {
      process.env.PA_VOICE_INBOX_TENANT = 't-typo';
      assert.equal(await resolveOperatorTenant(new FakeDb([TENANT]), ph), undefined);
    } finally {
      await cleanup(ph);
    }
  });
});

// ---------------------------------------------------------------------------
// openDecisionCard — the F17 pattern (§2.8)
// ---------------------------------------------------------------------------

describe('openDecisionCard', () => {
  it('O1: without an ask only the card transport runs', async () => {
    const ph = await createTempPaHome();
    try {
      const db = new FakeDb([TENANT]);
      const rec = emptyRec();
      const card = fakeCard();
      const res = await openDecisionCard(baseInput, {
        cardFn: card.fn,
        loadModules: async () => fakeModules(db, rec),
        repoRootFn: () => REPO_ROOT,
        paHomeFn: () => ph,
      });
      assert.equal(res.ok, true);
      assert.equal(res.taskId, CARD_TASK_ID);
      assert.equal(res.conversationId, CARD_TASK_ID);
      assert.equal(res.tenantId, TENANT);
      assert.equal(res.requestId, undefined);
      assert.equal(card.cards.length, 1);
      assert.equal(card.cards[0].card.skill, 'routing-policy');
      assert.equal(card.cards[0].card.quiet, true);
      assert.equal(card.cards[0].card.homeTopic, '0_0');
      assert.equal(card.cards[0].opts.repoRoot, REPO_ROOT);
      assert.equal(rec.createTask.length, 0);
      assert.equal(rec.createInputRequest.length, 0);
      assert.equal(db.txCount, 0);
      assert.equal(db.closed, true);
    } finally {
      await cleanup(ph);
    }
  });

  it('O2: with an ask the three ledger calls happen inside ONE transaction', async () => {
    const ph = await createTempPaHome();
    try {
      const db = new FakeDb([TENANT]);
      const rec = emptyRec();
      const card = fakeCard();
      const res = await openDecisionCard(
        { ...baseInput, ask: { prompt: ASK_PROMPT, options: ['Apply', 'Discard', 'Later'] } },
        {
          cardFn: card.fn,
          loadModules: async () => fakeModules(db, rec),
          repoRootFn: () => REPO_ROOT,
          paHomeFn: () => ph,
        },
      );
      assert.equal(res.ok, true);
      assert.equal(res.conversationId, CARD_TASK_ID);
      assert.equal(res.taskId, DECISION_TASK_ID);
      assert.equal(res.requestId, REQUEST_ID);
      assert.equal(res.tenantId, TENANT);

      assert.equal(db.txCount, 1, 'exactly one ledger transaction');
      assert.equal(rec.createTask.length, 1);
      assert.equal(rec.transitions.length, 1);
      assert.equal(rec.createInputRequest.length, 1);
      for (const c of [...rec.createTask, ...rec.transitions, ...rec.createInputRequest]) {
        assert.equal(c.inTx, true, 'every ledger call runs inside the transaction');
      }

      assert.deepEqual(rec.createTask[0].input, {
        source: 'text',
        requestText: 'routing policy decision',
        conversationId: CARD_TASK_ID,
      });
      assert.equal(rec.transitions[0].toState, 'running');
      assert.deepEqual(rec.transitions[0].input, {
        eventKind: 'task.progress',
        eventPayload: { step: 'decision' },
      });
      assert.deepEqual(rec.createInputRequest[0].input, {
        kind: 'choice',
        prompt: ASK_PROMPT,
        params: { options: ['Apply', 'Discard', 'Later'] },
      });
      assert.equal(rec.createInputRequest[0].taskId, DECISION_TASK_ID);
    } finally {
      await cleanup(ph);
    }
  });

  it('O5: a steps ask creates a form input request with params.steps equal to the input', async () => {
    const ph = await createTempPaHome();
    try {
      const db = new FakeDb([TENANT]);
      const rec = emptyRec();
      const card = fakeCard();
      const steps = [
        {
          id: 's1',
          title: 'Asha',
          decide: 'Share this exact text with every family account?',
          options: [
            { label: 'Share with everyone', note: 'Family accounts can read it' },
            { label: 'Keep private', note: 'Only you can read it' },
          ],
          preselected: 'Keep private',
        },
        {
          id: 's2',
          title: 'Vikram',
          decide: 'Share this exact text with every family account?',
          options: [
            { label: 'Share with everyone', note: 'Family accounts can read it' },
            { label: 'Keep private', note: 'Only you can read it' },
          ],
        },
      ];
      const res = await openDecisionCard(
        { ...baseInput, ask: { prompt: 'Choose for each note.', steps } },
        {
          cardFn: card.fn,
          loadModules: async () => fakeModules(db, rec),
          repoRootFn: () => REPO_ROOT,
          paHomeFn: () => ph,
        },
      );
      assert.equal(res.ok, true);
      assert.equal(db.txCount, 1, 'exactly one ledger transaction, same as the choice path');
      // The ONLY delta from the choice path: kind 'form' and params.steps —
      // the input request carries the steps object the caller passed.
      assert.deepEqual(rec.createInputRequest[0].input, {
        kind: 'form',
        prompt: 'Choose for each note.',
        params: { steps },
      });
      // createTask/transition identical to the choice path (O2 pins).
      assert.equal(rec.createTask.length, 1);
      assert.equal(rec.transitions.length, 1);
      assert.deepEqual(rec.transitions[0].input, {
        eventKind: 'task.progress',
        eventPayload: { step: 'decision' },
      });
    } finally {
      await cleanup(ph);
    }
  });

  it('O3: a failed card reports ok:false and never throws', async () => {
    const ph = await createTempPaHome();
    try {
      const db = new FakeDb([TENANT]);
      const rec = emptyRec();
      const card = fakeCard(undefined, false);
      const res = await openDecisionCard(
        { ...baseInput, ask: { prompt: ASK_PROMPT, options: ['Apply', 'Later'] } },
        {
          cardFn: card.fn,
          loadModules: async () => fakeModules(db, rec),
          repoRootFn: () => REPO_ROOT,
          paHomeFn: () => ph,
        },
      );
      assert.equal(res.ok, false);
      assert.equal(res.reason, 'card-failed');
      assert.equal(db.txCount, 0);
      assert.equal(db.closed, true);
    } finally {
      await cleanup(ph);
    }
  });

  it('O4: a ledger write failure reports ok:false and never throws', async () => {
    const ph = await createTempPaHome();
    try {
      const db = new FakeDb([TENANT]);
      const rec = emptyRec();
      const card = fakeCard();
      const res = await openDecisionCard(
        { ...baseInput, ask: { prompt: ASK_PROMPT, options: ['Apply', 'Later'] } },
        {
          cardFn: card.fn,
          loadModules: async () => fakeModules(db, rec, true),
          repoRootFn: () => REPO_ROOT,
          paHomeFn: () => ph,
        },
      );
      assert.equal(res.ok, false);
      assert.ok(res.reason && res.reason.includes('ledger write refused'));
      assert.equal(db.closed, true);
    } finally {
      await cleanup(ph);
    }
  });
});

// ---------------------------------------------------------------------------
// readDecisionAnswer (§2.8)
// ---------------------------------------------------------------------------

function answerHarness(ph: string) {
  const db = new FakeDb([TENANT]);
  const rec = emptyRec();
  const card = fakeCard();
  return { db, rec, card };
}

function answerDeps(ph: string, db: FakeDb, rec: LedgerRec, card: ReturnType<typeof fakeCard>): DecisionCardDeps {
  return {
    cardFn: card.fn,
    loadModules: async () => fakeModules(db, rec),
    repoRootFn: () => REPO_ROOT,
    paHomeFn: () => ph,
  };
}

describe('readDecisionAnswer', () => {
  it('R1: a pending request reads pending', async () => {
    const ph = await createTempPaHome();
    try {
      const { db, rec, card } = answerHarness(ph);
      const mod = fakeModules(db, rec);
      (mod.ledger as unknown as { getInputRequest: unknown }).getInputRequest = () => ({
        request_id: REQUEST_ID, task_id: DECISION_TASK_ID, tenant_id: TENANT,
        kind: 'choice', prompt: ASK_PROMPT, params_json: '{}',
        status: 'pending', answer_pointer: null, created_at: '', answered_at: null,
      });
      const answer = await readDecisionAnswer(
        { tenantId: TENANT, taskId: DECISION_TASK_ID, requestId: REQUEST_ID },
        { ...answerDeps(ph, db, rec, card), loadModules: async () => mod },
      );
      assert.deepEqual(answer, { status: 'pending' });
    } finally {
      await cleanup(ph);
    }
  });

  it('R2: an answered pointer under the answers dir reads the trimmed value', async () => {
    const ph = await createTempPaHome();
    try {
      const dir = join(ph, 'voice-inbox', 'answers', DECISION_TASK_ID);
      await mkdir(dir, { recursive: true });
      await writeFile(join(dir, `${REQUEST_ID}.txt`), '  keep\n', 'utf8');
      const { db, rec, card } = answerHarness(ph);
      const mod = fakeModules(db, rec);
      (mod.ledger as unknown as { getInputRequest: unknown }).getInputRequest = () => ({
        request_id: REQUEST_ID, task_id: DECISION_TASK_ID, tenant_id: TENANT,
        kind: 'choice', prompt: ASK_PROMPT, params_json: '{}',
        status: 'answered', answer_pointer: join(dir, `${REQUEST_ID}.txt`),
        created_at: '', answered_at: '',
      });
      const answer = await readDecisionAnswer(
        { tenantId: TENANT, taskId: DECISION_TASK_ID, requestId: REQUEST_ID },
        { ...answerDeps(ph, db, rec, card), loadModules: async () => mod },
      );
      assert.deepEqual(answer, { status: 'answered', value: 'keep' });
    } finally {
      await cleanup(ph);
    }
  });

  it('R3: a pointer outside the answers dir is closed/unreadable', async () => {
    const ph = await createTempPaHome();
    try {
      const outside = join(ph, 'elsewhere');
      await mkdir(outside, { recursive: true });
      await writeFile(join(outside, `${REQUEST_ID}.txt`), 'keep', 'utf8');
      const { db, rec, card } = answerHarness(ph);
      const mod = fakeModules(db, rec);
      (mod.ledger as unknown as { getInputRequest: unknown }).getInputRequest = () => ({
        request_id: REQUEST_ID, task_id: DECISION_TASK_ID, tenant_id: TENANT,
        kind: 'choice', prompt: ASK_PROMPT, params_json: '{}',
        status: 'answered', answer_pointer: join(outside, `${REQUEST_ID}.txt`),
        created_at: '', answered_at: '',
      });
      const answer = await readDecisionAnswer(
        { tenantId: TENANT, taskId: DECISION_TASK_ID, requestId: REQUEST_ID },
        { ...answerDeps(ph, db, rec, card), loadModules: async () => mod },
      );
      assert.deepEqual(answer, { status: 'closed', why: 'unreadable' });
    } finally {
      await cleanup(ph);
    }
  });

  it('R4: a cancelled request is closed/cancelled', async () => {
    const ph = await createTempPaHome();
    try {
      const { db, rec, card } = answerHarness(ph);
      const mod = fakeModules(db, rec);
      (mod.ledger as unknown as { getInputRequest: unknown }).getInputRequest = () => ({
        request_id: REQUEST_ID, task_id: DECISION_TASK_ID, tenant_id: TENANT,
        kind: 'choice', prompt: ASK_PROMPT, params_json: '{}',
        status: 'cancelled', answer_pointer: null, created_at: '', answered_at: null,
      });
      const answer = await readDecisionAnswer(
        { tenantId: TENANT, taskId: DECISION_TASK_ID, requestId: REQUEST_ID },
        { ...answerDeps(ph, db, rec, card), loadModules: async () => mod },
      );
      assert.deepEqual(answer, { status: 'closed', why: 'cancelled' });
    } finally {
      await cleanup(ph);
    }
  });

  it('R5: an expired request is closed/expired and a missing row is closed/missing', async () => {
    const ph = await createTempPaHome();
    try {
      const { db, rec, card } = answerHarness(ph);
      const expired = fakeModules(db, rec);
      (expired.ledger as unknown as { getInputRequest: unknown }).getInputRequest = () => ({
        request_id: REQUEST_ID, task_id: DECISION_TASK_ID, tenant_id: TENANT,
        kind: 'choice', prompt: ASK_PROMPT, params_json: '{}',
        status: 'expired', answer_pointer: null, created_at: '', answered_at: null,
      });
      assert.deepEqual(
        await readDecisionAnswer(
          { tenantId: TENANT, taskId: DECISION_TASK_ID, requestId: REQUEST_ID },
          { ...answerDeps(ph, db, rec, card), loadModules: async () => expired },
        ),
        { status: 'closed', why: 'expired' },
      );
      const gone = fakeModules(db, rec);
      assert.deepEqual(
        await readDecisionAnswer(
          { tenantId: TENANT, taskId: DECISION_TASK_ID, requestId: REQUEST_ID },
          { ...answerDeps(ph, db, rec, card), loadModules: async () => gone },
        ),
        { status: 'closed', why: 'missing' },
      );
    } finally {
      await cleanup(ph);
    }
  });
});

// ---------------------------------------------------------------------------
// completeDecisionTask (§2.8 — task_complete.py with the review's env rules)
// ---------------------------------------------------------------------------

describe('completeDecisionTask', () => {
  it('C1: spawns task_complete.py with exactly the §2.8 env', async () => {
    const ph = await createTempPaHome();
    try {
      process.env.PA_WORKER_DISPATCH_ID = 'wd-0123456789ab';
      const rec: SpawnRec[] = [];
      const ok = await completeDecisionTask(
        { tenantId: TENANT, taskId: DECISION_TASK_ID },
        'Routing policy applied.',
        'Routing policy applied',
        { repoRootFn: () => REPO_ROOT, paHomeFn: () => ph, spawnFn: fakeSpawn(0, rec) },
      );
      assert.equal(ok, true);
      assert.equal(rec.length, 1);
      const call = rec[0];
      assert.equal(call.args[0], join(REPO_ROOT, 'projects', 'voice-inbox', 'scripts', 'task_complete.py'));
      assert.deepEqual(call.args.slice(1), [
        '--task', DECISION_TASK_ID,
        '--summary', 'Routing policy applied.',
        '--short', 'Routing policy applied',
      ]);
      const env = call.opts.env as NodeJS.ProcessEnv;
      assert.equal(env.PA_NOTIFY_DISABLED, '1');
      assert.equal(env.PA_VOICE_INBOX_TENANT, TENANT);
      assert.equal(env.PA_HOME, ph);
      assert.equal('PA_WORKER_DISPATCH_ID' in env, false, 'the worker-dispatch identity is deleted');
      assert.equal(call.opts.windowsHide, true);
    } finally {
      delete process.env.PA_WORKER_DISPATCH_ID;
      await cleanup(ph);
    }
  });

  it('C3: a runtime close of a dead run turn passes --uncovered-all (batch anchors stay closable); a plain decision close never does', async () => {
    const ph = await createTempPaHome();
    try {
      const rec: SpawnRec[] = [];
      const deps = { repoRootFn: () => REPO_ROOT, paHomeFn: () => ph, spawnFn: fakeSpawn(0, rec) };
      assert.equal(await completeVoiceTask({ taskId: DECISION_TASK_ID, leaveBatchOpen: true }, 'S.', 'S', deps), true);
      assert.equal(await completeVoiceTask({ taskId: DECISION_TASK_ID }, 'S.', 'S', deps), true);
      assert.deepEqual(rec[0].args.slice(1), ['--task', DECISION_TASK_ID, '--summary', 'S.', '--short', 'S', '--uncovered-all']);
      assert.equal(rec[1].args.includes('--uncovered-all'), false);
    } finally {
      await cleanup(ph);
    }
  });

  it('C2: a non-zero exit is false, never a throw', async () => {
    const ph = await createTempPaHome();
    try {
      const rec: SpawnRec[] = [];
      const ok = await completeDecisionTask(
        { tenantId: TENANT, taskId: DECISION_TASK_ID },
        'Routing policy applied.',
        'Routing policy applied',
        { repoRootFn: () => REPO_ROOT, paHomeFn: () => ph, spawnFn: fakeSpawn(2, rec) },
      );
      assert.equal(ok, false);
    } finally {
      await cleanup(ph);
    }
  });
});
