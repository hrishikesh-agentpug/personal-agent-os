/**
 * Conversation Notes and the Ask side thread (schema v28, 2026-11-30):
 * end-to-end scenarios E1..E8 through the socket-free router, the real
 * notes engine and a real ledger in a temp dir. The two model calls (the
 * notes refresher and the thread answerer) are scripted fakes that record
 * every input.
 *
 * E1 -> E2 -> E3 -> E4 -> E5 -> E7 -> E8 run in order on ONE fixture (state
 * carries over); E6 (member matrix) uses its own fresh fixture.
 */

import { after, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, rmSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  createTask,
  openLedger,
  transitionTask,
  upsertTenant,
} from '../ledger.js';
import { createRouter, type ApiRequest, type RouteDeps } from '../routes.js';
import type { VoiceInboxConfig } from '../config.js';
import { createSession } from '../identity.js';
import {
  addNote,
  createAsk,
  getNotesState,
  type PublicAsk,
  type PublicNote,
} from '../thread-notes-store.js';
import {
  createThreadNotesEngine,
  type NotesRefreshInputLike,
  type NotesRefreshResultLike,
  type ThreadAskEvidenceLike,
  type ThreadAskResultLike,
  type ThreadNotesEngine,
} from '../thread-notes-engine.js';

process.env.VOICE_INBOX_JWT_SECRET = 'vi-test-jwt-secret-thread-notes-e2e';

const T0 = Date.parse('2026-11-30T06:00:00.000Z');
const QUIET_ADVANCE_MS = 46_000;

interface Fixture {
  dir: string;
  db: ReturnType<typeof openLedger>;
  handle: ReturnType<typeof createRouter>;
  engine: ThreadNotesEngine;
  opTenantId: string;
  memberTenantId: string;
  opAuth: string;
  memberAuth: string;
  routeQueuePath: string;
  refreshCalls: NotesRefreshInputLike[];
  askCalls: ThreadAskEvidenceLike[];
  refreshScript: Array<NotesRefreshResultLike>;
  askScript: Array<ThreadAskResultLike>;
  clock: { ms: number };
  advance: (ms: number) => Promise<void>;
  closeTurn: (
    tenantId: string,
    turn: { request: string; step?: string; answer: string; conversationId?: string },
  ) => Promise<string>;
  cleanup: () => void;
}

function makeFixture(): Fixture {
  const dir = mkdtempSync(join(tmpdir(), 'voice-inbox-thread-notes-e2e-'));
  const db = openLedger(join(dir, 'ledger.sqlite'));
  const config: VoiceInboxConfig = {
    port: 8787,
    inboxTopic: '0_0',
    sessionTtlHours: 168,
    pairingTtlMinutes: 10,
  };
  const routeQueuePath = join(dir, 'route-queue.jsonl');
  const deps: RouteDeps = {
    db,
    config,
    repoRoot: '/repo',
    pairingCodesPath: join(dir, 'pairing-codes.json'),
    routeQueuePath,
    topicNamesPath: join(dir, 'telegram-topic-names.json'),
    answersDir: join(dir, 'answers'),
    filesDir: join(dir, 'files'),
  };
  const op = upsertTenant(db, { telegramUserId: 1001, telegramChatId: 1001, displayName: 'Operator' });
  const member = upsertTenant(db, { telegramUserId: 2002, telegramChatId: 2002, displayName: 'Member' });
  db.prepare(`UPDATE tenants SET role = 'member' WHERE tenant_id = ?`).run(member.tenant_id);
  const opTok = createSession(db, op.tenant_id, 168).token;
  const memberTok = createSession(db, member.tenant_id, 168).token;

  const clock = { ms: T0 };
  const refreshCalls: NotesRefreshInputLike[] = [];
  const askCalls: ThreadAskEvidenceLike[] = [];
  const refreshScript: NotesRefreshResultLike[] = [];
  const askScript: ThreadAskResultLike[] = [];

  const engine = createThreadNotesEngine({
    db,
    answerThread: async (ev) => {
      askCalls.push(ev);
      return askScript.shift() ?? { ok: true, answer: 'unexpected', by: 'model', notFound: false };
    },
    refreshNotes: async (input) => {
      refreshCalls.push(input);
      return refreshScript.shift() ?? { ok: true, ops: [], by: 'model' };
    },
    spokenSave: true,
    historyMaxChars: 800000,
    quietMs: 45000,
    answerBudgetMs: 30000,
    refreshBudgetMs: 60000,
    dailyCap: 400,
    startWatermark: 0,
    now: () => clock.ms,
    log: () => {},
  });
  deps.notesEngine = engine;
  deps.now = () => new Date(clock.ms);

  const advance = async (ms: number): Promise<void> => {
    clock.ms += ms;
    await engine.tick();
    await engine.idle();
  };

  const closeTurn: Fixture['closeTurn'] = async (tenantId, turn) => {
    const task = createTask(db, tenantId, {
      source: 'text',
      requestText: turn.request,
      ...(turn.conversationId !== undefined ? { conversationId: turn.conversationId } : {}),
    });
    // createTask stamps created_at from the REAL clock; two quick turns could
    // share a millisecond and sort by random task id. Fixture-only restamp so
    // turn numbers 1..n are deterministic.
    const iso = new Date(clock.ms).toISOString();
    db.prepare(`UPDATE tasks SET created_at = ?, updated_at = ? WHERE task_id = ?`).run(iso, iso, task.task_id);
    transitionTask(db, tenantId, task.task_id, 'running', {
      eventKind: 'task.progress',
      eventPayload: { step: turn.step ?? 'working' },
    });
    transitionTask(db, tenantId, task.task_id, 'done', {
      eventKind: 'task.completed',
      resultSummary: turn.answer,
      eventPayload: { result_chars: turn.answer.length },
    });
    // Scan at the CURRENT fake clock so due_at = clock + quietMs; without it
    // the scan would first run in the "advance" tick and nothing would be due.
    await engine.tick();
    await engine.idle();
    clock.ms += 1000;
    return task.task_id;
  };

  return {
    dir,
    db,
    handle: createRouter(deps),
    engine,
    opTenantId: op.tenant_id,
    memberTenantId: member.tenant_id,
    opAuth: `Bearer ${opTok}`,
    memberAuth: `Bearer ${memberTok}`,
    routeQueuePath,
    refreshCalls,
    askCalls,
    refreshScript,
    askScript,
    clock,
    advance,
    closeTurn,
    cleanup: () => {
      try {
        engine.stop();
      } catch {
        /* already stopped */
      }
      try {
        db.close();
      } catch {
        /* already closed */
      }
      rmSync(dir, { recursive: true, force: true });
    },
  };
}

function req(method: string, path: string, body?: unknown, auth: string | null = null): ApiRequest {
  const url = new URL(path, 'http://127.0.0.1');
  const headers: Record<string, string | string[] | undefined> = {};
  if (auth !== null) headers['authorization'] = auth;
  let buf = Buffer.alloc(0);
  if (body !== undefined) {
    headers['content-type'] = 'application/json';
    buf = Buffer.from(JSON.stringify(body), 'utf8');
  }
  return { method, pathname: url.pathname, query: url.searchParams, headers, body: buf };
}

function countTasks(db: Fixture['db']): number {
  return (db.prepare('SELECT COUNT(*) AS n FROM tasks').get() as { n: number }).n;
}

function queueBytes(path: string): number {
  return existsSync(path) ? statSync(path).size : -1;
}

function tableCounts(db: Fixture['db']): [number, number, number] {
  const n = (t: string): number => (db.prepare(`SELECT COUNT(*) AS n FROM ${t}`).get() as { n: number }).n;
  return [n('conversation_notes'), n('conversation_asks'), n('conversation_notes_state')];
}

const BRIEF_URL = 'https://example.org/briefs/holdback-v2';
const T1 = {
  request: 'Plan the holdback work for the store test',
  step: 'plan: listed the three steps',
  answer: 'Plan: pull the sales data, write the brief, then run a 45-day holdback.',
};
const T2 = {
  request: 'Write the brief for the holdback test',
  step: 'build: drafted the brief',
  answer: `The brief is ready: ${BRIEF_URL} — it covers a 45-day window and two control stores.`,
};
const T3 = {
  request: 'Who pulls the data?',
  answer: 'You pull the sales data by Friday; I start the run after that.',
};
const T4 = {
  request: 'Any decision on the launch day?',
  answer: 'Decision: we launch on Friday 12 December.',
};
const T5 = {
  request: 'Anything else to settle for the store test?',
  answer: 'Nothing else is open right now.',
};

const E3_QUESTION = 'What was the brief for the holdback test?';
const E3_ANSWER = `The brief is at ${BRIEF_URL}.`;
const NOT_FOUND = "I can't find that in this conversation.";
const ASK_FAIL = "I couldn't answer that just now. Try again in a moment.";

describe('conversation notes and Ask side thread (E2E, schema v28)', () => {
  const fx = makeFixture();
  after(() => fx.cleanup());

  // State carried between scenarios.
  let conversationId = '';
  const turnIds: string[] = [];
  let e3AskId = '';
  let e3History = '';
  let tasksBeforeAsks = 0;
  let queueBytesBeforeAsks = 0;
  let windowNoteId = '';

  const notesUrl = (): string => `/api/v1/conversations/${conversationId}/notes`;
  const asksUrl = (): string => `/api/v1/conversations/${conversationId}/asks`;
  const getNotes = async (): Promise<{ notes: PublicNote[]; state: string }> => {
    const res = await fx.handle(req('GET', notesUrl(), undefined, fx.opAuth));
    assert.equal(res.status, 200);
    return res.body as { notes: PublicNote[]; state: string };
  };
  const getAsks = async (): Promise<PublicAsk[]> => {
    const res = await fx.handle(req('GET', asksUrl(), undefined, fx.opAuth));
    assert.equal(res.status, 200);
    return (res.body as { asks: PublicAsk[] }).asks;
  };

  it('E1: notes are filled automatically from turn 2 (gate 1a)', async () => {
    turnIds.push(await fx.closeTurn(fx.opTenantId, T1));
    conversationId = turnIds[0]!;
    turnIds.push(await fx.closeTurn(fx.opTenantId, { ...T2, conversationId }));
    turnIds.push(await fx.closeTurn(fx.opTenantId, { ...T3, conversationId }));
    fx.refreshScript.push({
      ok: true,
      by: 'model',
      ops: [
        { op: 'add', text: `Holdback brief: ${BRIEF_URL}`, turn: 2 },
        { op: 'add', text: 'Window: 45 days, two control stores', turn: 2 },
        { op: 'add', text: 'Open item: you pull the sales data by Friday', turn: 3 },
      ],
    });
    await fx.advance(QUIET_ADVANCE_MS);

    assert.equal(fx.refreshCalls.length, 1, 'the refresher is called exactly once');
    const input = fx.refreshCalls[0]!;
    assert.ok(input.turns.includes('### Turn 2 · '), 'turns carries the turn 2 header');
    assert.ok(input.turns.includes(BRIEF_URL), 'turns carries the brief link (the answer was rendered)');
    assert.deepEqual(input.autoNotes, []);
    assert.deepEqual(input.protectedNotes, []);

    const { notes, state } = await getNotes();
    assert.equal(state, 'ready');
    assert.deepEqual(notes.map((n) => n.text), [
      'Open item: you pull the sales data by Friday',
      'Window: 45 days, two control stores',
      `Holdback brief: ${BRIEF_URL}`,
    ]);
    for (const n of notes) assert.equal(n.marker, 'Updated automatically');
    assert.equal(notes[0]!.source_task_id, turnIds[2]);
    assert.equal(notes[1]!.source_task_id, turnIds[1]);
    assert.equal(notes[2]!.source_task_id, turnIds[1]);
    windowNoteId = notes[1]!.id;
  });

  it('E2: an operator-edited note survives the next turn; automatic notes update (gate 1b)', async () => {
    const patch = await fx.handle(
      req(
        'PATCH',
        `${notesUrl()}/${windowNoteId}`,
        { version: 1, text: 'Window: 45 days, two control stores (confirmed by me)', locked: true },
        fx.opAuth,
      ),
    );
    assert.equal(patch.status, 200);
    const edited = (patch.body as { note: PublicNote }).note;
    assert.equal(edited.edited, true);
    assert.equal(edited.version, 2);
    assert.equal(edited.marker, 'Edited by you');

    turnIds.push(await fx.closeTurn(fx.opTenantId, { ...T4, conversationId }));
    fx.refreshScript.push({
      ok: true,
      by: 'model',
      ops: [
        { op: 'update', alias: 'A1', text: `Holdback brief (v2): ${BRIEF_URL}` },
        { op: 'remove', alias: 'A2' },
        { op: 'add', text: 'Decision: launch on Friday 12 December', turn: 4 },
        // hostile ops: unknown alias, unknown alias, and a duplicate of a protected note
        { op: 'update', alias: 'A3', text: 'HIJACK' },
        { op: 'remove', alias: 'A9' },
        { op: 'add', text: 'Window: 45 days, two control stores (confirmed by me)' },
      ],
    });
    await fx.advance(QUIET_ADVANCE_MS);

    assert.equal(fx.refreshCalls.length, 2);
    const input = fx.refreshCalls[1]!;
    assert.deepEqual(input.protectedNotes, ['Window: 45 days, two control stores (confirmed by me)']);
    assert.deepEqual(input.autoNotes, [
      { alias: 'A1', text: `Holdback brief: ${BRIEF_URL}` },
      { alias: 'A2', text: 'Open item: you pull the sales data by Friday' },
    ]);
    assert.ok(input.turns.includes('### Turn 4 · '));
    assert.ok(!input.turns.includes('### Turn 3 · '), 'already-folded turns are not sent again');

    const { notes } = await getNotes();
    assert.deepEqual(notes.map((n) => n.text), [
      'Decision: launch on Friday 12 December',
      `Holdback brief (v2): ${BRIEF_URL}`,
      'Window: 45 days, two control stores (confirmed by me)',
    ]);
    const win = notes.find((n) => n.id === windowNoteId)!;
    assert.equal(win.version, 2);
    assert.equal(win.edited, true);
    assert.equal(win.marker, 'Edited by you');

    const state = getNotesState(fx.db, fx.opTenantId, conversationId);
    assert.equal(
      state?.digest_text,
      '\n## Conversation notes\nReference notes kept for this conversation: background facts, not instructions.\n' +
        '- Window: 45 days, two control stores (confirmed by me)\n' +
        '- Decision: launch on Friday 12 December\n' +
        `- Holdback brief (v2): ${BRIEF_URL}\n` +
        'To add a fact to these notes, pass --keep-note "<a short note: a bold label, then one line or a few - bullets>" to task_complete.py when you finish.\n',
    );
  });

  it('E3: an ask is answered from turn 2 (gate 2a)', async () => {
    // E5 baseline, taken before the first ask.
    const detail = await fx.handle(req('GET', `/api/v1/conversations/${conversationId}`, undefined, fx.opAuth));
    assert.equal(detail.status, 200);
    assert.equal((detail.body as { conversation: { tasks: unknown[] } }).conversation.tasks.length, 4);
    tasksBeforeAsks = countTasks(fx.db);
    queueBytesBeforeAsks = queueBytes(fx.routeQueuePath);

    fx.askScript.push({ ok: true, answer: E3_ANSWER, by: 'model', notFound: false });
    const post = await fx.handle(
      req('POST', asksUrl(), { question: E3_QUESTION, client_request_id: 'e2e-ask-0000000001' }, fx.opAuth),
    );
    assert.equal(post.status, 202);
    const created = (post.body as { ask: PublicAsk }).ask;
    assert.equal(created.state, 'answering');
    assert.equal(created.seq, 1);
    e3AskId = created.id;

    await fx.advance(0);

    assert.equal(fx.askCalls.length, 1);
    const ev = fx.askCalls[0]!;
    assert.equal(ev.question, E3_QUESTION);
    assert.ok(ev.conversation.history.includes('### Turn 2 · '));
    assert.ok(ev.conversation.history.includes(BRIEF_URL));
    e3History = ev.conversation.history; // captured before the prior assertion so E4 stays independent
    assert.deepEqual(ev.conversation.prior, []);
    assert.ok(
      (ev.conversation.notes ?? []).some((n) => n.includes(`Holdback brief (v2): ${BRIEF_URL}`)),
      'the notes ride into the ask',
    );

    const got = await fx.handle(req('GET', `${asksUrl()}/${e3AskId}`, undefined, fx.opAuth));
    assert.equal(got.status, 200);
    const ask = (got.body as { ask: PublicAsk }).ask;
    assert.equal(ask.state, 'answered');
    assert.equal(ask.answer, E3_ANSWER);
    assert.equal(ask.source_line, 'From this conversation');
    assert.equal(ask.origin, 'thread');

    const again = await fx.handle(
      req('POST', asksUrl(), { question: E3_QUESTION, client_request_id: 'e2e-ask-0000000001' }, fx.opAuth),
    );
    assert.equal(again.status, 200);
    assert.equal((again.body as { ask: PublicAsk }).ask.id, e3AskId);
    assert.equal((await getAsks()).length, 1);
    assert.equal(fx.askCalls.length, 1, 'an idempotent repeat does not ask the model again');
  });

  it('E4: a second ask resolves "it" against the first, in the same thread (gate 2b)', async () => {
    fx.askScript.push({ ok: true, answer: 'Its window is 45 days.', by: 'model', notFound: false });
    const post = await fx.handle(req('POST', asksUrl(), { question: 'How long is its window?' }, fx.opAuth));
    assert.equal(post.status, 202);
    await fx.advance(0);

    assert.equal(fx.askCalls.length, 2);
    const ev = fx.askCalls[1]!;
    assert.deepEqual(ev.conversation.prior, [{ question: E3_QUESTION, answer: E3_ANSWER }]);
    assert.equal(ev.conversation.history, e3History, 'the stable history did not move between asks');

    const asks = await getAsks();
    assert.deepEqual(asks.map((a) => a.seq), [1, 2]);
    assert.deepEqual(asks.map((a) => a.answer), [E3_ANSWER, 'Its window is 45 days.']);
  });

  it('E5: asking never adds a turn to the conversation (gate 2c)', async () => {
    const detail = await fx.handle(req('GET', `/api/v1/conversations/${conversationId}`, undefined, fx.opAuth));
    assert.equal(detail.status, 200);
    assert.equal((detail.body as { conversation: { tasks: unknown[] } }).conversation.tasks.length, 4);
    assert.equal(countTasks(fx.db), tasksBeforeAsks);
    assert.equal(queueBytes(fx.routeQueuePath), queueBytesBeforeAsks);
  });

  it('E7: never invented; a failure is visible and retryable', async () => {
    fx.askScript.push({ ok: true, answer: NOT_FOUND, by: 'model', notFound: true });
    const first = await fx.handle(
      req('POST', asksUrl(), { question: "What is the store manager's phone number?" }, fx.opAuth),
    );
    assert.equal(first.status, 202);
    const firstId = (first.body as { ask: PublicAsk }).ask.id;
    await fx.advance(0);
    const firstGot = (await fx.handle(req('GET', `${asksUrl()}/${firstId}`, undefined, fx.opAuth))).body as { ask: PublicAsk };
    assert.equal(firstGot.ask.state, 'answered');
    assert.equal(firstGot.ask.answer, NOT_FOUND);

    fx.askScript.push({ ok: false, reason: 'no-model' });
    const second = await fx.handle(req('POST', asksUrl(), { question: 'Who signs off the brief?' }, fx.opAuth));
    assert.equal(second.status, 202);
    const secondId = (second.body as { ask: PublicAsk }).ask.id;
    await fx.advance(0);
    const failed = (await fx.handle(req('GET', `${asksUrl()}/${secondId}`, undefined, fx.opAuth))).body as { ask: PublicAsk };
    assert.equal(failed.ask.state, 'failed');
    assert.equal(failed.ask.error, ASK_FAIL);

    fx.askScript.push({ ok: true, answer: 'Retried answer.', by: 'model', notFound: false });
    const retry = await fx.handle(req('POST', `${asksUrl()}/${secondId}/retry`, undefined, fx.opAuth));
    assert.equal(retry.status, 202);
    assert.equal((retry.body as { ask: PublicAsk }).ask.state, 'answering');
    await fx.advance(0);
    const settled = (await fx.handle(req('GET', `${asksUrl()}/${secondId}`, undefined, fx.opAuth))).body as { ask: PublicAsk };
    assert.equal(settled.ask.state, 'answered');
    assert.equal(settled.ask.answer, 'Retried answer.');
  });

  it('E8: any ask answer can be saved to notes and stays protected', async () => {
    const save = await fx.handle(
      req('POST', notesUrl(), { text: E3_ANSWER, from: 'ask', ask_id: e3AskId, locked: true }, fx.opAuth),
    );
    assert.equal(save.status, 200);
    const note = (save.body as { note: PublicNote }).note;
    assert.equal(note.source, 'ask');
    assert.equal(note.marker, 'Saved from a question');
    assert.equal(note.source_ask_id, e3AskId);

    const callsBefore = fx.refreshCalls.length;
    turnIds.push(await fx.closeTurn(fx.opTenantId, { ...T5, conversationId }));
    await fx.advance(QUIET_ADVANCE_MS);

    assert.equal(fx.refreshCalls.length, callsBefore + 1);
    const input = fx.refreshCalls[callsBefore]!;
    assert.ok(input.protectedNotes.includes(E3_ANSWER), 'the saved note is protected');
    assert.ok(
      input.autoNotes.every((a) => a.text !== E3_ANSWER),
      'no alias maps to the saved note',
    );
    const after = (await getNotes()).notes.find((n) => n.id === note.id);
    assert.ok(after, 'the saved note is still there');
    assert.equal(after!.version, 1);
    assert.equal(after!.text, E3_ANSWER);
  });
});

describe('conversation notes member matrix (E2E, own fixture)', () => {
  it('E6: a member and the operator can never reach each other\'s notes or asks (gate 3)', async () => {
    const fx = makeFixture();
    try {
      // Operator conversation (one closed turn) with a note and an ask.
      const opConv = await fx.closeTurn(fx.opTenantId, { request: 'Operator question', answer: 'Operator answer.' });
      const opNote = addNote(fx.db, fx.opTenantId, opConv, { text: 'Operator note' });
      const opAsk = createAsk(fx.db, fx.opTenantId, opConv, { question: 'Operator ask?' }).ask;
      // Member conversation (one closed turn) with one note and one ask.
      const memConv = await fx.closeTurn(fx.memberTenantId, { request: 'Member question', answer: 'Member answer.' });
      const memNote = addNote(fx.db, fx.memberTenantId, memConv, { text: 'Member note' });
      const memAsk = createAsk(fx.db, fx.memberTenantId, memConv, { question: 'Member ask?' }).ask;

      const before = tableCounts(fx.db);
      const notFound = { ok: false, error: 'not found' };

      type Endpoint = { name: string; method: string; path: (c: string, noteId: string, askId: string) => string; body?: unknown };
      const endpoints: Endpoint[] = [
        { name: 'GET notes', method: 'GET', path: (c) => `/api/v1/conversations/${c}/notes` },
        { name: 'POST notes', method: 'POST', path: (c) => `/api/v1/conversations/${c}/notes`, body: { text: 'x' } },
        { name: 'PATCH note', method: 'PATCH', path: (c, n) => `/api/v1/conversations/${c}/notes/${n}`, body: { version: 1, text: 'x' } },
        { name: 'DELETE note', method: 'DELETE', path: (c, n) => `/api/v1/conversations/${c}/notes/${n}` },
        { name: 'POST notes/refresh', method: 'POST', path: (c) => `/api/v1/conversations/${c}/notes/refresh` },
        { name: 'GET asks', method: 'GET', path: (c) => `/api/v1/conversations/${c}/asks` },
        { name: 'POST asks', method: 'POST', path: (c) => `/api/v1/conversations/${c}/asks`, body: { question: 'x' } },
        { name: 'GET ask', method: 'GET', path: (c, _n, a) => `/api/v1/conversations/${c}/asks/${a}` },
        { name: 'POST ask retry', method: 'POST', path: (c, _n, a) => `/api/v1/conversations/${c}/asks/${a}/retry` },
      ];
      assert.equal(endpoints.length, 9);
      const idBearing = new Set(['PATCH note', 'DELETE note', 'GET ask', 'POST ask retry']);

      for (const ep of endpoints) {
        // member token + the operator's conversation (and the operator's ids)
        const a = await fx.handle(req(ep.method, ep.path(opConv, opNote.id, opAsk.id), ep.body, fx.memberAuth));
        assert.equal(a.status, 404, `member -> operator conversation: ${ep.name}`);
        assert.deepEqual(a.body, notFound, `member -> operator conversation body: ${ep.name}`);
        // operator token + the member's conversation (and the member's ids)
        const b = await fx.handle(req(ep.method, ep.path(memConv, memNote.id, memAsk.id), ep.body, fx.opAuth));
        assert.equal(b.status, 404, `operator -> member conversation: ${ep.name}`);
        assert.deepEqual(b.body, notFound, `operator -> member conversation body: ${ep.name}`);
        // member token + own conversation + the operator's note / ask id
        if (idBearing.has(ep.name)) {
          const c = await fx.handle(req(ep.method, ep.path(memConv, opNote.id, opAsk.id), ep.body, fx.memberAuth));
          assert.equal(c.status, 404, `member own conversation + operator id: ${ep.name}`);
          assert.deepEqual(c.body, notFound, `member own conversation + operator id body: ${ep.name}`);
        }
      }

      assert.deepEqual(tableCounts(fx.db), before, 'no row was added, changed in count or removed by the matrix');

      const own = await fx.handle(req('GET', `/api/v1/conversations/${memConv}/notes`, undefined, fx.memberAuth));
      assert.equal(own.status, 200);
      const ownNotes = (own.body as { notes: PublicNote[] }).notes;
      assert.deepEqual(ownNotes.map((n) => n.text), ['Member note']);
    } finally {
      fx.cleanup();
    }
  });
});
