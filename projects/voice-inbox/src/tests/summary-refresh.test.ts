/**
 * Summary-line refresh job (schema v30, 2026-12-07): real temp ledger, fake
 * model call, fake clock. Each case names the rule it pins. A rename (or a
 * differently-named fork) sets conversation_meta.recap_refresh_at; the engine
 * makes ONE cheap refreshSummary call and writes the new recap — or keeps the
 * current one when the model answers recap: null.
 */

import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  createTask,
  getConversationMeta,
  openLedger,
  renameConversation,
  seedForkConversation,
  setConversationMeta,
  transitionTask,
  upsertTenant,
} from '../ledger.js';
import {
  createThreadNotesEngine,
  type NotesRefreshInputLike,
  type NotesRefreshResultLike,
  type SummaryRefreshInputLike,
  type SummaryRefreshResultLike,
  type ThreadNotesEngine,
  type ThreadNotesEngineDeps,
} from '../thread-notes-engine.js';
import { markRefreshDue } from '../thread-notes-store.js';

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
  clock: { t: number };
  summaryCalls: SummaryRefreshInputLike[];
  refreshCalls: NotesRefreshInputLike[];
  warnLines: string[];
  summaryImpl: (input: SummaryRefreshInputLike) => Promise<SummaryRefreshResultLike>;
  make: (over?: Partial<ThreadNotesEngineDeps>) => ThreadNotesEngine;
  cleanup: () => void;
}

const T0 = Date.parse('2026-12-07T09:00:00.000Z');

function fixture(): Fx {
  const dir = mkdtempSync(join(tmpdir(), 'vi-summary-refresh-'));
  const db = openLedger(join(dir, 'ledger.sqlite'));
  const tenant = upsertTenant(db, { telegramUserId: 5201, telegramChatId: 5201, displayName: 'Op' }).tenant_id;
  const fx: Fx = {
    db, tenant,
    clock: { t: T0 },
    summaryCalls: [], refreshCalls: [], warnLines: [],
    summaryImpl: async () => ({ ok: true, recap: 'A fresh recap.', by: 'model' }),
    make: (over = {}) => createThreadNotesEngine({
      db,
      answerThread: async () => ({ ok: true, answer: 'a', by: 'model', notFound: false }),
      refreshNotes: (input) => { fx.refreshCalls.push(input); return Promise.resolve({ ok: true, ops: [], by: 'model' } as NotesRefreshResultLike); },
      refreshSummary: (input) => { fx.summaryCalls.push(input); return fx.summaryImpl(input); },
      spokenSave: true, historyMaxChars: 800000,
      quietMs: 45000, answerBudgetMs: 30000, refreshBudgetMs: 60000, dailyCap: 400,
      now: () => fx.clock.t,
      log: (level, line) => { if (level === 'warn') fx.warnLines.push(line); },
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
  opts: { conversationId?: string; request?: string; answer?: string } = {},
): { taskId: string; conversationId: string } {
  const task = createTask(f.db, f.tenant, {
    source: 'text',
    requestText: opts.request ?? 'do the thing',
    ...(opts.conversationId !== undefined ? { conversationId: opts.conversationId } : {}),
  });
  transitionTask(f.db, f.tenant, task.task_id, 'routed', { eventKind: 'task.routed' });
  transitionTask(f.db, f.tenant, task.task_id, 'running', { eventKind: 'task.progress', eventSummary: 'working' });
  transitionTask(f.db, f.tenant, task.task_id, 'done', {
    eventKind: 'task.completed',
    eventPayload: {},
    resultSummary: opts.answer ?? 'finished it',
  });
  return { taskId: task.task_id, conversationId: task.conversation_id };
}

const nowIso = (f: Fx): string => new Date(f.clock.t).toISOString();

/** A conversation whose recap predates the rename by two hours. */
function renamedConversation(f: Fx, title: string, opts: { request?: string; recap?: string } = {}): { taskId: string; conversationId: string } {
  const turn = doneTurn(f, { request: opts.request });
  setConversationMeta(
    f.db, f.tenant, turn.conversationId,
    { recap: opts.recap ?? 'The old recap.' },
    new Date(f.clock.t - 120 * 60000).toISOString(),
  );
  renameConversation(f.db, f.tenant, turn.conversationId, title, nowIso(f));
  return turn;
}

describe('summary-line refresh job (schema v30)', () => {
  it('S1: a rename with a finished turn makes one call carrying title + old recap + turn text, and writes the new recap', async () => {
    const f = fixture();
    try {
      const a = renamedConversation(f, 'Offsite planning', { request: 'plan the offsite' });
      const before = getConversationMeta(f.db, f.tenant, a.conversationId)!;
      const eng = f.make();
      await eng.tick();
      await eng.idle();
      assert.equal(f.summaryCalls.length, 1, 'exactly one refreshSummary call');
      const call = f.summaryCalls[0]!;
      assert.equal(call.title, 'Offsite planning', 'the NEW title rides the call');
      assert.equal(call.currentRecap, 'The old recap.', 'the OLD recap rides the call');
      assert.ok(call.turns.includes('plan the offsite'), 'the finished turn text rides the call');
      assert.equal(call.forkedFrom, undefined);
      const meta = getConversationMeta(f.db, f.tenant, a.conversationId)!;
      assert.equal(meta.recap, 'A fresh recap.', 'the model line replaced the old recap');
      assert.ok(typeof meta.recap_updated_at === 'string', 'recap_updated_at is set');
      assert.equal(meta.recap_refresh_at, null, 'the marker is cleared');
      assert.equal(meta.updated_at, before.updated_at, 'updated_at never moves on a summary refresh');
      assert.equal(meta.next_action, before.next_action, 'next_action is untouched');
    } finally { f.cleanup(); }
  });

  it('S2: recap null keeps the recap and still clears the marker', async () => {
    const f = fixture();
    try {
      f.summaryImpl = async () => ({ ok: true, recap: null, by: 'model' });
      const a = renamedConversation(f, 'Kept as is');
      const before = getConversationMeta(f.db, f.tenant, a.conversationId)!;
      const eng = f.make();
      await eng.tick();
      await eng.idle();
      assert.equal(f.summaryCalls.length, 1);
      const meta = getConversationMeta(f.db, f.tenant, a.conversationId)!;
      assert.equal(meta.recap, 'The old recap.', 'the recap is unchanged');
      assert.equal(meta.recap_updated_at, before.recap_updated_at, 'no new recap stamp');
      assert.equal(meta.recap_refresh_at, null, 'the marker is cleared');
    } finally { f.cleanup(); }
  });

  it('S3: a failure defers ~60 s and an immediate tick does not retry; the third failure gives up with one warn', async () => {
    const f = fixture();
    try {
      f.summaryImpl = async () => ({ ok: false, reason: 'no-model' });
      const a = renamedConversation(f, 'Never refreshes');
      const eng = f.make();
      await eng.tick();
      await eng.idle();
      assert.equal(f.summaryCalls.length, 1);
      const meta1 = getConversationMeta(f.db, f.tenant, a.conversationId)!;
      const retryAt = Date.parse(meta1.recap_refresh_at ?? '');
      assert.ok(Math.abs(retryAt - (f.clock.t + 60000)) <= 1000, 'the marker moved ~60 s into the future');
      assert.equal(meta1.recap, 'The old recap.', 'the recap is unchanged after a failure');
      await eng.tick();
      await eng.idle();
      assert.equal(f.summaryCalls.length, 1, 'an immediate tick does not retry a deferred marker');
      f.clock.t += 61000;
      await eng.tick();
      await eng.idle();
      assert.equal(f.summaryCalls.length, 2, 'the second attempt runs once the deferral is past');
      f.clock.t += 121000;
      await eng.tick();
      await eng.idle();
      assert.equal(f.summaryCalls.length, 3, 'the third attempt is the last');
      const meta3 = getConversationMeta(f.db, f.tenant, a.conversationId)!;
      assert.equal(meta3.recap_refresh_at, null, 'the marker is cleared on give-up');
      assert.equal(meta3.recap, 'The old recap.', 'the recap is unchanged on give-up');
      assert.equal(f.warnLines.filter((l) => l.includes('gave up')).length, 1, 'exactly one gave-up warn line');
    } finally { f.cleanup(); }
  });

  it('S4: a fresh fork summarizes the PARENT turns and names forkedFrom', async () => {
    const f = fixture();
    try {
      const parent = doneTurn(f, { request: 'parent planning request' });
      const forkId = 'vi-abcdefabcdef';
      const seeded = seedForkConversation(f.db, f.tenant, forkId, { from: parent.conversationId, title: 'Fork angle' }, nowIso(f));
      assert.equal(seeded.summaryRefresh, true, 'a differently-named fork is marked for a refresh');
      const eng = f.make();
      await eng.tick();
      await eng.idle();
      assert.equal(f.summaryCalls.length, 1);
      const call = f.summaryCalls[0]!;
      assert.ok(call.turns.includes('parent planning request'), 'the parent turn text rides the call');
      assert.equal(call.forkedFrom, parent.conversationId, 'the parent id rides as forkedFrom');
      assert.equal(call.title, 'Fork angle');
    } finally { f.cleanup(); }
  });

  it('S5: a future marker is not picked up early; no marker makes no call; no dep makes nothing happen', async () => {
    const f = fixture();
    try {
      const a = doneTurn(f);
      renameConversation(f.db, f.tenant, a.conversationId, 'Later', new Date(f.clock.t + 3600000).toISOString());
      const eng = f.make();
      await eng.tick();
      await eng.idle();
      assert.equal(f.summaryCalls.length, 0, 'a marker an hour out is not picked up early');
      doneTurn(f, { conversationId: a.conversationId });
      await eng.tick();
      await eng.idle();
      assert.equal(f.summaryCalls.length, 0, 'no marker, no call');
      const eng2 = f.make({ refreshSummary: undefined });
      renameConversation(f.db, f.tenant, a.conversationId, 'No dep', nowIso(f));
      await eng2.tick();
      await eng2.idle();
      assert.equal(f.summaryCalls.length, 0, 'without the dep nothing happens');
      const meta = getConversationMeta(f.db, f.tenant, a.conversationId)!;
      assert.notEqual(meta.recap_refresh_at, null, 'the marker survives for a dep that has one');
    } finally { f.cleanup(); }
  });

  it('S6: requestSummaryRefresh answers false without a marker and true (scheduling the job) with one', async () => {
    const f = fixture();
    try {
      const a = doneTurn(f);
      const eng = f.make();
      assert.equal(eng.requestSummaryRefresh(f.tenant, a.conversationId), false);
      await eng.idle();
      assert.equal(f.summaryCalls.length, 0, 'false schedules nothing');
      renameConversation(f.db, f.tenant, a.conversationId, 'Asked for', nowIso(f));
      assert.equal(eng.requestSummaryRefresh(f.tenant, a.conversationId), true);
      await eng.idle();
      assert.equal(f.summaryCalls.length, 1, 'the scheduled tick ran the job');
    } finally { f.cleanup(); }
  });

  it('S7: a 401-character recap from the model is refused — the recap stays and the marker is deferred', async () => {
    const f = fixture();
    try {
      f.summaryImpl = async () => ({ ok: true, recap: 'r'.repeat(401), by: 'model' });
      const a = renamedConversation(f, 'Too long');
      const eng = f.make();
      await eng.tick();
      await eng.idle();
      assert.equal(f.summaryCalls.length, 1);
      const meta = getConversationMeta(f.db, f.tenant, a.conversationId)!;
      assert.equal(meta.recap, 'The old recap.', 'the refused recap never landed');
      assert.notEqual(meta.recap_refresh_at, null, 'the marker is deferred, not cleared');
      assert.ok(Date.parse(meta.recap_refresh_at ?? '') > f.clock.t, 'the deferred marker is in the future');
    } finally { f.cleanup(); }
  });

  it('S8: two summary calls held open block a due notes refresh in the same tick (shared in-flight cap)', async () => {
    const f = fixture();
    try {
      const gate = deferred<SummaryRefreshResultLike>();
      f.summaryImpl = () => gate.promise;
      const a = doneTurn(f);
      const b = doneTurn(f);
      const eng = f.make();
      await eng.tick(); // absorbs a's and b's completed events
      renameConversation(f.db, f.tenant, a.conversationId, 'First held', nowIso(f));
      renameConversation(f.db, f.tenant, b.conversationId, 'Second held', nowIso(f));
      await eng.tick();
      assert.equal(f.summaryCalls.length, 2, 'both in-flight slots are held by summary calls');
      const c = doneTurn(f, { request: 'needs a notes refresh' });
      await eng.tick(); // scan marks c's notes refresh due +45 s
      f.clock.t += 46000; // past the quiet period: the refresh is due NOW
      eng.requestRefresh(f.tenant, c.conversationId); // due at once, tick scheduled
      await eng.tick();
      assert.equal(f.refreshCalls.length, 0, 'the due notes refresh is NOT started while both slots are held');
      gate.resolve({ ok: true, recap: 'New recap.', by: 'model' });
      await eng.idle();
      assert.equal(f.summaryCalls.length, 2);
      assert.equal(f.refreshCalls.length, 1, 'the notes refresh runs once a slot frees');
    } finally { f.cleanup(); }
  });

  it('S9: the summary job shares the notes jobs’ DAILY cap — with cap 1 a due summary is skipped after a notes call used the day’s only call', async () => {
    const f = fixture();
    try {
      const a = doneTurn(f, { request: 'needs a notes refresh' });
      const eng = f.make({ dailyCap: 1 });
      await eng.tick(); // absorbs a's completed events; nothing is due yet
      eng.requestRefresh(f.tenant, a.conversationId); // the notes refresh is due NOW
      await eng.tick(); // the notes job runs first and takes the day's one call
      await eng.idle();
      assert.equal(f.refreshCalls.length, 1, 'the notes refresh ran');
      assert.equal(f.summaryCalls.length, 0, 'nothing summary-due exists yet');
      const b = renamedConversation(f, 'Also due now'); // the summary marker is due NOW
      await eng.tick(); // BOTH jobs are due; the cap is spent — neither runs
      await eng.idle();
      assert.equal(f.refreshCalls.length, 1, 'the notes job does not run past the cap either');
      assert.equal(f.summaryCalls.length, 0,
        'the due summary is skipped by the SHARED daily cap — a summary-only counter would have let it run');
    } finally { f.cleanup(); }
  });
});
