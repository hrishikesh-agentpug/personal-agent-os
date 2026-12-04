/**
 * Conversation Notes + Ask engine (spec C8): real temp ledger, fake model
 * calls, fake clock. Each case names the rule it pins.
 */

import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { appendEvent, createTask, openLedger, transitionTask, upsertTenant } from '../ledger.js';
import {
  ASK_FAIL_MESSAGE,
  ATTENTION_BODY,
  ATTENTION_KEY,
  ATTENTION_SUBJECT,
  createThreadNotesEngine,
  type NotesRefreshInputLike,
  type NotesRefreshResultLike,
  type ThreadAskEvidenceLike,
  type ThreadAskResultLike,
  type ThreadNotesEngine,
  type ThreadNotesEngineDeps,
} from '../thread-notes-engine.js';
import { NotesError, getAsk, getNotesState, listAsks, listNotes } from '../thread-notes-store.js';

type Db = ReturnType<typeof openLedger>;

interface Deferred<T> { promise: Promise<T>; resolve: (v: T) => void }
function deferred<T>(): Deferred<T> {
  let resolve!: (v: T) => void;
  const promise = new Promise<T>((r) => { resolve = r; });
  return { promise, resolve };
}

interface Fx {
  db: Db;
  tenant: string;
  member: string;
  clock: { t: number };
  refreshCalls: NotesRefreshInputLike[];
  askCalls: ThreadAskEvidenceLike[];
  historyCalls: Array<[string, string]>;
  attention: Array<[string, string, string]>;
  refreshImpl: (input: NotesRefreshInputLike) => Promise<NotesRefreshResultLike>;
  askImpl: (ev: ThreadAskEvidenceLike) => Promise<ThreadAskResultLike>;
  make: (over?: Partial<ThreadNotesEngineDeps>) => ThreadNotesEngine;
  cleanup: () => void;
}

const T0 = Date.parse('2026-11-30T09:00:00.000Z');
let turnClock = 0;

function fixture(): Fx {
  const dir = mkdtempSync(join(tmpdir(), 'vi-thread-notes-engine-'));
  const db = openLedger(join(dir, 'ledger.sqlite'));
  const tenant = upsertTenant(db, { telegramUserId: 5001, telegramChatId: 5001, displayName: 'Op' }).tenant_id;
  const member = upsertTenant(db, { telegramUserId: 5002, telegramChatId: 5002, displayName: 'Mem' }).tenant_id;
  db.prepare(`UPDATE tenants SET role = 'member' WHERE tenant_id = ?`).run(member);
  const fx: Fx = {
    db, tenant, member,
    clock: { t: T0 },
    refreshCalls: [], askCalls: [], historyCalls: [], attention: [],
    refreshImpl: async () => ({ ok: true, ops: [{ op: 'add', text: 'A fact worth keeping' }], by: 'model' }),
    askImpl: async () => ({ ok: true, answer: 'The answer.', by: 'model', notFound: false }),
    make: (over = {}) => createThreadNotesEngine({
      db,
      answerThread: (ev) => { fx.askCalls.push(ev); return fx.askImpl(ev); },
      refreshNotes: (input) => { fx.refreshCalls.push(input); return fx.refreshImpl(input); },
      readRunningHistory: async (t, c) => { fx.historyCalls.push([t, c]); return undefined; },
      raiseAttention: (k, s, b) => { fx.attention.push([k, s, b]); },
      spokenSave: true, historyMaxChars: 800000,
      quietMs: 45000, answerBudgetMs: 30000, refreshBudgetMs: 60000, dailyCap: 400,
      now: () => fx.clock.t,
      log: () => undefined,
      ...over,
    }),
    cleanup: () => {
      try { db.close(); } catch { /* closed */ }
      rmSync(dir, { recursive: true, force: true });
    },
  };
  return fx;
}

/** A turn in `conversationId` (or a new root) driven to `done`. */
function doneTurn(
  f: Fx,
  opts: { tenant?: string; conversationId?: string; request?: string; answer?: string; completed?: Record<string, unknown> } = {},
): { taskId: string; conversationId: string } {
  const tenant = opts.tenant ?? f.tenant;
  const task = createTask(f.db, tenant, {
    source: 'text',
    requestText: opts.request ?? 'do the thing',
    ...(opts.conversationId !== undefined ? { conversationId: opts.conversationId } : {}),
  });
  turnClock += 1;
  f.db.prepare('UPDATE tasks SET created_at = ? WHERE task_id = ?')
    .run(`2026-11-30T08:${String(Math.floor(turnClock / 60) % 60).padStart(2, '0')}:${String(turnClock % 60).padStart(2, '0')}.000Z`, task.task_id);
  transitionTask(f.db, tenant, task.task_id, 'routed', { eventKind: 'task.routed' });
  transitionTask(f.db, tenant, task.task_id, 'running', { eventKind: 'task.progress', eventSummary: 'working' });
  transitionTask(f.db, tenant, task.task_id, 'done', {
    eventKind: 'task.completed',
    eventPayload: opts.completed ?? {},
    resultSummary: opts.answer ?? 'finished it',
  });
  return { taskId: task.task_id, conversationId: task.conversation_id };
}

const advance = (f: Fx, ms: number): void => { f.clock.t += ms; };

describe('thread notes engine (C8)', () => {
  it('E1 quiet period: no refresh before 45 s, one at 46 s; a second turn at +30 s pushes it out', async () => {
    const f = fixture();
    try {
      const eng = f.make();
      const a = doneTurn(f);
      await eng.tick();
      advance(f, 44000);
      await eng.tick();
      await eng.idle();
      assert.equal(f.refreshCalls.length, 0, 'not before the quiet period');
      doneTurn(f, { conversationId: a.conversationId });
      advance(f, 1000); // 45 s since the first turn, 1 s since the second scan below
      await eng.tick(); // scan sees turn 2 -> due_at pushed to now + 45 s
      await eng.idle();
      assert.equal(f.refreshCalls.length, 0, 'the second turn pushed the refresh out');
      advance(f, 46000);
      await eng.tick();
      await eng.idle();
      assert.equal(f.refreshCalls.length, 1);
      // Batching: both turns ride the one call.
      assert.match(f.refreshCalls[0]!.turns, /### Turn 1/);
      assert.match(f.refreshCalls[0]!.turns, /### Turn 2/);
      assert.equal(listNotes(f.db, f.tenant, a.conversationId).length, 1);
    } finally { f.cleanup(); }
  });

  it('E2 three turns make one call; glance-answered, failed and cancelled tasks never trigger', async () => {
    const f = fixture();
    try {
      const eng = f.make();
      const a = doneTurn(f);
      doneTurn(f, { conversationId: a.conversationId });
      doneTurn(f, { conversationId: a.conversationId });
      // glance-answered
      doneTurn(f, { conversationId: a.conversationId, completed: { glance: true } });
      // failed + cancelled in other conversations
      for (const end of ['failed', 'cancelled'] as const) {
        const t = createTask(f.db, f.tenant, { source: 'text', requestText: 'x' });
        transitionTask(f.db, f.tenant, t.task_id, 'running', { eventKind: 'task.progress' });
        transitionTask(f.db, f.tenant, t.task_id, end, { eventKind: end === 'failed' ? 'task.failed' : 'task.cancelled' });
      }
      await eng.tick();
      advance(f, 46000);
      await eng.tick();
      await eng.idle();
      assert.equal(f.refreshCalls.length, 1, 'one batch for the one conversation');
      const turnHeads = f.refreshCalls[0]!.turns.match(/### Turn \d+/g) ?? [];
      assert.equal(turnHeads.length, 3, 'the glance turn is not a turn');
      const rows = f.db.prepare('SELECT COUNT(*) AS n FROM conversation_notes_state').get() as { n: number };
      assert.equal(rows.n, 1, 'only the real conversation has a state row');
    } finally { f.cleanup(); }
  });

  it('E3 at most 2 calls server-wide, asks start before refreshes, one call per conversation', async () => {
    const f = fixture();
    try {
      const gate = deferred<NotesRefreshResultLike>();
      f.refreshImpl = () => gate.promise;
      const eng = f.make();
      const convs = [doneTurn(f), doneTurn(f), doneTurn(f)];
      await eng.tick();
      advance(f, 46000);
      await eng.tick();
      assert.equal(f.refreshCalls.length, 2, 'three due, two slots');
      gate.resolve({ ok: true, ops: [], by: 'model' });
      await eng.idle();
      assert.equal(f.refreshCalls.length, 3, 'the third runs once a slot frees');

      // Asks before refreshes, one call per conversation.
      const f2 = fixture();
      try {
        const askGate = deferred<ThreadAskResultLike>();
        const refGate = deferred<NotesRefreshResultLike>();
        f2.askImpl = () => askGate.promise;
        f2.refreshImpl = () => refGate.promise;
        const e2 = f2.make();
        const c1 = doneTurn(f2);
        const c2 = doneTurn(f2);
        const c3 = doneTurn(f2);
        await e2.tick();
        advance(f2, 46000);
        e2.submitAsk(f2.tenant, c3.conversationId, { question: 'What happened?' });
        e2.submitAsk(f2.tenant, c3.conversationId, { question: 'And then?' });
        await e2.tick();
        assert.equal(f2.askCalls.length, 1, 'the ask started first, and only one per conversation');
        assert.equal(f2.refreshCalls.length, 1, 'one refresh took the second slot');
        askGate.resolve({ ok: true, answer: 'x', by: 'model', notFound: false });
        refGate.resolve({ ok: true, ops: [], by: 'model' });
        await e2.idle();
        assert.equal(f2.askCalls.length, 2, 'the second ask of that conversation went next');
        void c1; void c2;
      } finally { f2.cleanup(); }
      void convs;
    } finally { f.cleanup(); }
  });

  it('E4 daily cap: cap 1 means the second due conversation is not called', async () => {
    const f = fixture();
    try {
      const eng = f.make({ dailyCap: 1 });
      doneTurn(f);
      doneTurn(f);
      await eng.tick();
      advance(f, 46000);
      await eng.tick();
      await eng.idle();
      assert.equal(f.refreshCalls.length, 1);
    } finally { f.cleanup(); }
  });

  it('E5 three failures mark the state failed; hints are stored before the call even when it fails', async () => {
    const f = fixture();
    try {
      f.refreshImpl = async () => ({ ok: false, reason: 'no-model' });
      const eng = f.make();
      const a = doneTurn(f, { completed: { keep_notes: ['The brief is at /tmp/brief.md'] } });
      await eng.tick();
      for (let i = 0; i < 3; i++) {
        advance(f, 46000 + i * 120000);
        await eng.tick();
        await eng.idle();
      }
      assert.equal(f.refreshCalls.length, 3);
      assert.equal(getNotesState(f.db, f.tenant, a.conversationId)?.refresh_state, 'failed');
      assert.deepEqual(listNotes(f.db, f.tenant, a.conversationId).map((n) => n.text), ['The brief is at /tmp/brief.md'], 'the worker hint survived the failures');
    } finally { f.cleanup(); }
  });

  it('E6 five failures in a row pause updates for 15 minutes with one alert; asks still work', async () => {
    const f = fixture();
    try {
      f.refreshImpl = async () => ({ ok: false, reason: 'no-model' });
      const eng = f.make();
      const convs = [0, 1, 2, 3, 4].map(() => doneTurn(f));
      await eng.tick();
      advance(f, 46000);
      for (let i = 0; i < 6; i++) {
        await eng.tick();
        await eng.idle();
      }
      assert.equal(f.refreshCalls.length, 5, 'five failures, then the pause');
      assert.deepEqual(f.attention, [[ATTENTION_KEY, ATTENTION_SUBJECT, ATTENTION_BODY]]);
      assert.equal(ATTENTION_KEY, 'thread-notes-paused');
      assert.equal(ATTENTION_SUBJECT, 'Conversation notes paused');
      const before = f.refreshCalls.length;
      advance(f, 14 * 60000);
      await eng.tick();
      await eng.idle();
      assert.equal(f.refreshCalls.length, before, 'nothing during the 15 minutes');
      const { ask } = eng.submitAsk(f.tenant, convs[0]!.conversationId, { question: 'Still answering?' });
      await eng.idle();
      assert.equal(getAsk(f.db, f.tenant, convs[0]!.conversationId, ask.id)?.state, 'answered', 'asks answer while paused');
    } finally { f.cleanup(); }
  });

  it('E7 a running refresh with an expired lease is run again', async () => {
    const f = fixture();
    try {
      const eng = f.make();
      const a = doneTurn(f);
      f.db.prepare(
        `INSERT INTO conversation_notes_state (tenant_id, conversation_id, refresh_state, lease_until, attempts)
         VALUES (?, ?, 'running', ?, 1)`,
      ).run(f.tenant, a.conversationId, new Date(T0 - 1000).toISOString());
      await eng.tick();
      await eng.idle();
      assert.equal(f.refreshCalls.length, 1);
      assert.equal(getNotesState(f.db, f.tenant, a.conversationId)?.refresh_state, 'idle');
    } finally { f.cleanup(); }
  });

  it('E9 ask failure becomes failed with the plain message; retry answers it', async () => {
    const f = fixture();
    try {
      f.askImpl = async () => ({ ok: false, reason: 'no-model' });
      const eng = f.make();
      const a = doneTurn(f);
      const { ask } = eng.submitAsk(f.tenant, a.conversationId, { question: 'What did we decide?' });
      await eng.idle();
      const failed = getAsk(f.db, f.tenant, a.conversationId, ask.id);
      assert.equal(failed?.state, 'failed');
      assert.equal(failed?.error, ASK_FAIL_MESSAGE);
      f.askImpl = async () => ({ ok: true, answer: 'We decided to ship.', by: 'model', notFound: false });
      eng.retryAsk(f.tenant, a.conversationId, ask.id);
      await eng.idle();
      const done = getAsk(f.db, f.tenant, a.conversationId, ask.id);
      assert.equal(done?.state, 'answered');
      assert.equal(done?.answer, 'We decided to ship.');
      assert.equal(done?.origin, 'thread');
    } finally { f.cleanup(); }
  });

  it('E10 the 21st ask in ten minutes answers 429; an idempotent repeat is not counted', () => {
    const f = fixture();
    try {
      const eng = f.make();
      const a = doneTurn(f);
      const key = 'abcdefabcdefabcdefabcdef';
      const first = eng.submitAsk(f.tenant, a.conversationId, { question: 'q0', clientRequestId: key });
      const repeat = eng.submitAsk(f.tenant, a.conversationId, { question: 'q0', clientRequestId: key });
      assert.equal(first.created, true);
      assert.equal(repeat.created, false);
      for (let i = 1; i < 20; i++) eng.submitAsk(f.tenant, a.conversationId, { question: `q${i}` });
      assert.throws(
        () => eng.submitAsk(f.tenant, a.conversationId, { question: 'q20' }),
        (e: unknown) => e instanceof NotesError && e.status === 429 && e.message === 'Too many questions in a short time. Try again in a few minutes.',
      );
      assert.equal(listAsks(f.db, f.tenant, a.conversationId).length, 20, 'the rejected one wrote nothing');
      // Another tenant is unaffected; the window slides.
      advance(f, 601000);
      assert.doesNotThrow(() => eng.submitAsk(f.tenant, a.conversationId, { question: 'later' }));
    } finally { f.cleanup(); }
  });

  it("E11 a member conversation's calls hold only her own turns and her own ids", async () => {
    const f = fixture();
    try {
      const eng = f.make();
      doneTurn(f, { request: 'OPERATOR SECRET plan', answer: 'operator answer' });
      const m = doneTurn(f, { tenant: f.member, request: 'member request', answer: 'member answer' });
      await eng.tick();
      advance(f, 46000);
      await eng.tick();
      await eng.idle();
      const memberCall = f.refreshCalls.find((c) => c.turns.includes('member request'));
      assert.ok(memberCall);
      assert.ok(!memberCall.turns.includes('OPERATOR SECRET'));
      eng.submitAsk(f.member, m.conversationId, { question: 'What did I ask?' });
      await eng.idle();
      assert.equal(f.askCalls.length, 1);
      const ev = f.askCalls[0]!;
      assert.ok(ev.conversation.history.includes('member request'));
      assert.ok(!ev.conversation.history.includes('OPERATOR SECRET'));
      assert.deepEqual(f.historyCalls, [[f.member, m.conversationId]]);
    } finally { f.cleanup(); }
  });

  it('E12 busyContext prior includes thread rows; recordBusyAsk lands origin busy', () => {
    const f = fixture();
    try {
      const eng = f.make();
      const a = doneTurn(f);
      const { ask } = eng.submitAsk(f.tenant, a.conversationId, { question: 'first?' });
      f.db.prepare(`UPDATE conversation_asks SET state = 'answered', answer = 'first answer' WHERE ask_id = ?`).run(ask.id);
      eng.recordBusyAsk({
        tenantId: f.tenant, conversationId: a.conversationId, taskId: a.taskId,
        question: 'while busy?', answer: 'busy answer', ack: false, answeredBy: 'model', sourceLine: 'From the progress log',
      });
      const asks = listAsks(f.db, f.tenant, a.conversationId);
      assert.equal(asks[asks.length - 1]?.origin, 'busy');
      const ctx = eng.busyContext(f.tenant, a.conversationId);
      assert.deepEqual(ctx?.prior?.map((p) => p.question), ['first?', 'while busy?']);
      assert.ok(ctx?.history.includes('### Turn 1'));
    } finally { f.cleanup(); }
  });

  it('E13 a turn finished before the server started is caught up at construction', async () => {
    const f = fixture();
    try {
      const a = doneTurn(f);
      f.db.prepare(
        `INSERT INTO conversation_notes_state (tenant_id, conversation_id, refresh_state, cursor_event_id, last_refreshed_at)
         VALUES (?, ?, 'idle', 0, ?)`,
      ).run(f.tenant, a.conversationId, new Date(T0 - 5000).toISOString());
      const eng = f.make();
      advance(f, 46000);
      await eng.tick();
      await eng.idle();
      assert.equal(f.refreshCalls.length, 1);
    } finally { f.cleanup(); }
  });

  it('E14 a stopped engine starts no new call', async () => {
    const f = fixture();
    try {
      const eng = f.make();
      const a = doneTurn(f);
      appendEvent(f.db, f.tenant, a.taskId, 'task.progress', { summary: 'late' });
      eng.stop();
      advance(f, 120000);
      await eng.tick();
      eng.submitAsk(f.tenant, a.conversationId, { question: 'after stop?' });
      await eng.idle();
      assert.equal(f.refreshCalls.length + f.askCalls.length, 0);
    } finally { f.cleanup(); }
  });
  const NF = "I can't find that in this conversation.";
  const notFoundUnlessZebra = (ev: ThreadAskEvidenceLike): Promise<ThreadAskResultLike> =>
    Promise.resolve(ev.deep?.text.includes('ZEBRA-42')
      ? { ok: true, answer: 'It used ZEBRA-42.', by: 'model', notFound: false }
      : { ok: true, answer: NF, by: 'model', notFound: true });

  it('E15 a not-found Notes Ask escalates to the deep search and answers from the excerpts', async () => {
    const f = fixture();
    try {
      f.askImpl = notFoundUnlessZebra;
      const eng = f.make({ deepSearch: async () => ({ text: '--- Codex session ---\nran: deploy ZEBRA-42', topKind: 'session', excerpts: 1 }) });
      const a = doneTurn(f);
      const { ask } = eng.submitAsk(f.tenant, a.conversationId, { question: 'what did the deploy use?' });
      await eng.idle();
      const done = getAsk(f.db, f.tenant, a.conversationId, ask.id);
      assert.equal(done?.state, 'answered');
      assert.equal(done?.answer, 'It used ZEBRA-42.');
      assert.equal(done?.source_line, 'From the earlier sessions of this conversation');
      assert.equal(f.askCalls.length, 2);
      assert.equal(f.askCalls[0].deep, undefined);
      assert.ok(f.askCalls[1].deep);
    } finally { f.cleanup(); }
  });

  it('E16 a failing tier 3 keeps the first answer and its source line', async () => {
    const variants: Array<[string, Partial<ThreadNotesEngineDeps>, ((ev: ThreadAskEvidenceLike) => Promise<ThreadAskResultLike>) | undefined]> = [
      ['throws', { deepSearch: async () => { throw new Error('boom'); } }, undefined],
      ['undefined', { deepSearch: async () => undefined }, undefined],
      ['second pass fails', { deepSearch: async () => ({ text: 'x ZEBRA-42', topKind: 'session', excerpts: 1 }) },
        (ev) => Promise.resolve(ev.deep ? { ok: false, reason: 'no-model' } : { ok: true, answer: NF, by: 'model', notFound: true })],
    ];
    for (const [name, over, impl] of variants) {
      const f = fixture();
      try {
        f.askImpl = impl ?? notFoundUnlessZebra;
        const eng = f.make(over);
        const a = doneTurn(f);
        const { ask } = eng.submitAsk(f.tenant, a.conversationId, { question: 'what did the deploy use?' });
        await eng.idle();
        const done = getAsk(f.db, f.tenant, a.conversationId, ask.id);
        assert.equal(done?.state, 'answered', name);
        assert.equal(done?.answer, NF, name);
        assert.equal(done?.source_line, 'From this conversation', name);
      } finally { f.cleanup(); }
    }
  });

  it('E18 a first pass that used most of the 2x window leaves no time: no second pass, the first answer stays', async () => {
    const f = fixture();
    try {
      f.askImpl = (ev) => { advance(f, 55000); return notFoundUnlessZebra(ev); };
      const eng = f.make({ deepSearch: async () => ({ text: 'ZEBRA-42', topKind: 'session', excerpts: 1 }) });
      const a = doneTurn(f);
      const { ask } = eng.submitAsk(f.tenant, a.conversationId, { question: 'what did the deploy use?' });
      await eng.idle();
      assert.equal(f.askCalls.length, 1);
      assert.equal(getAsk(f.db, f.tenant, a.conversationId, ask.id)?.answer, NF);
    } finally { f.cleanup(); }
  });

  it('E17 no escalation on a found answer, and none without the dep', async () => {
    const f = fixture();
    try {
      let searches = 0;
      const eng = f.make({ deepSearch: async () => { searches += 1; return undefined; } });
      const a = doneTurn(f);
      eng.submitAsk(f.tenant, a.conversationId, { question: 'anything?' });
      await eng.idle();
      assert.equal(searches, 0);
      assert.equal(f.askCalls.length, 1);
    } finally { f.cleanup(); }
    const g = fixture();
    try {
      g.askImpl = notFoundUnlessZebra;
      const eng = g.make();
      const a = doneTurn(g);
      const { ask } = eng.submitAsk(g.tenant, a.conversationId, { question: 'what?' });
      await eng.idle();
      assert.equal(g.askCalls.length, 1);
      assert.equal(getAsk(g.db, g.tenant, a.conversationId, ask.id)?.answer, NF);
    } finally { g.cleanup(); }
  });
});
