/**
 * Conversation Notes + Ask routes (spec C9, C14): the socket-free router with
 * a real engine (fake model calls) over a real ledger in a temp dir.
 */

import { after, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const HOME = mkdtempSync(join(tmpdir(), 'vi-thread-notes-routes-'));
process.env.PA_HOME = HOME;
process.env.VOICE_INBOX_JWT_SECRET = 'vi-test-jwt-secret-thread-notes-routes';

import { createTask, openLedger, transitionTask, upsertTenant } from '../ledger.js';
import { createRouter, type ApiRequest, type ApiResponse, type RouteDeps } from '../routes.js';
import { loadConfig, type VoiceInboxConfig } from '../config.js';
import { createSession } from '../identity.js';
import { createThreadNotesEngine, type ThreadNotesEngine } from '../thread-notes-engine.js';
import { addNote } from '../thread-notes-store.js';

after(() => rmSync(HOME, { recursive: true, force: true }));

interface Fx {
  db: ReturnType<typeof openLedger>;
  handle: ReturnType<typeof createRouter>;
  engine: ThreadNotesEngine;
  opAuth: string;
  memberAuth: string;
  op: string;
  member: string;
  opConv: string;
  memberConv: string;
  cleanup: () => void;
}

function makeFixture(opts: { engine?: boolean } = {}): Fx {
  const dir = mkdtempSync(join(tmpdir(), 'vi-thread-notes-routes-fx-'));
  const db = openLedger(join(dir, 'ledger.sqlite'));
  const config: VoiceInboxConfig = { port: 8787, inboxTopic: '0_0', sessionTtlHours: 168, pairingTtlMinutes: 10 };
  const engine = createThreadNotesEngine({
    db,
    answerThread: async () => ({ ok: true, answer: 'An answer.', by: 'model', notFound: false }),
    refreshNotes: async () => ({ ok: true, ops: [], by: 'model' }),
    spokenSave: true, historyMaxChars: 800000,
    quietMs: 45000, answerBudgetMs: 30000, refreshBudgetMs: 60000, dailyCap: 400,
    log: () => undefined,
  });
  const deps: RouteDeps = {
    db, config, repoRoot: '/repo',
    pairingCodesPath: join(dir, 'pairing-codes.json'),
    routeQueuePath: join(dir, 'route-queue.jsonl'),
    topicNamesPath: join(dir, 'telegram-topic-names.json'),
    answersDir: join(dir, 'answers'),
    filesDir: join(dir, 'files'),
    ...(opts.engine === false ? {} : { notesEngine: engine }),
  };
  const op = upsertTenant(db, { telegramUserId: 6001, telegramChatId: 6001, displayName: 'Operator' }).tenant_id;
  const member = upsertTenant(db, { telegramUserId: 6002, telegramChatId: 6002, displayName: 'Member' }).tenant_id;
  db.prepare(`UPDATE tenants SET role = 'member' WHERE tenant_id = ?`).run(member);
  const mk = (tenant: string, text: string): string => {
    const t = createTask(db, tenant, { source: 'text', requestText: text });
    transitionTask(db, tenant, t.task_id, 'running', { eventKind: 'task.progress' });
    transitionTask(db, tenant, t.task_id, 'done', { eventKind: 'task.completed', resultSummary: 'done it' });
    return t.conversation_id;
  };
  return {
    db, handle: createRouter(deps), engine,
    opAuth: `Bearer ${createSession(db, op, 168).token}`,
    memberAuth: `Bearer ${createSession(db, member, 168).token}`,
    op, member, opConv: mk(op, 'operator work'), memberConv: mk(member, 'member work'),
    cleanup: () => {
      try { db.close(); } catch { /* closed */ }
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

const B = (r: ApiResponse): Record<string, unknown> => r.body as Record<string, unknown>;

describe('thread notes routes (C9)', () => {
  it('N1 every path answers 503 when the engine is absent', async () => {
    const f = makeFixture({ engine: false });
    try {
      const base = `/api/v1/conversations/${f.opConv}`;
      for (const [m, p] of [
        ['GET', '/notes'], ['POST', '/notes'], ['PATCH', '/notes/cn-000000000000'], ['DELETE', '/notes/cn-000000000000'],
        ['POST', '/notes/refresh'], ['GET', '/asks'], ['POST', '/asks'], ['GET', '/asks/ca-000000000000'], ['POST', '/asks/ca-000000000000/retry'],
      ] as const) {
        const res = await f.handle(req(m, base + p, {}, f.opAuth));
        assert.equal(res.status, 503, `${m} ${p}`);
        assert.deepEqual(res.body, { ok: false, error: 'notes not available' });
      }
    } finally { f.cleanup(); }
  });

  it('N2 notes: create, list, edit (stale 409 carries the note), delete, refresh, exact errors and 405s', async () => {
    const f = makeFixture();
    try {
      const base = `/api/v1/conversations/${f.opConv}`;
      const empty = await f.handle(req('GET', `${base}/notes`, undefined, f.opAuth));
      assert.equal(empty.status, 200);
      assert.deepEqual(empty.body, { ok: true, notes: [], state: 'never', updated_at: null, auto: true });

      assert.equal((await f.handle(req('POST', `${base}/notes`, { text: '   ' }, f.opAuth))).status, 400);
      assert.equal(B(await f.handle(req('POST', `${base}/notes`, { text: '   ' }, f.opAuth)))['error'], 'Write something first.');
      assert.equal(B(await f.handle(req('POST', `${base}/notes`, { text: 'x', from: 'wat' }, f.opAuth)))['error'], 'from must be typed, turn or ask');

      const made = await f.handle(req('POST', `${base}/notes`, { text: '  The deadline is Friday.  ' }, f.opAuth));
      assert.equal(made.status, 200);
      const note = B(made)['note'] as { id: string; text: string; version: number; marker: string };
      assert.match(note.id, /^cn-[0-9a-f]{12}$/);
      assert.equal(note.text, 'The deadline is Friday.');
      assert.equal(note.marker, 'Added by you');

      const list = B(await f.handle(req('GET', `${base}/notes`, undefined, f.opAuth)));
      assert.equal((list['notes'] as unknown[]).length, 1);

      const edit = await f.handle(req('PATCH', `${base}/notes/${note.id}`, { version: note.version, text: 'The deadline is Monday.' }, f.opAuth));
      assert.equal(edit.status, 200);
      const stale = await f.handle(req('PATCH', `${base}/notes/${note.id}`, { version: note.version, pinned: true }, f.opAuth));
      assert.equal(stale.status, 409);
      assert.equal(B(stale)['error'], 'stale');
      assert.equal((B(stale)['note'] as { text: string }).text, 'The deadline is Monday.');
      assert.equal(B(await f.handle(req('PATCH', `${base}/notes/${note.id}`, { version: 1 }, f.opAuth)))['error'], 'nothing to update');

      assert.equal((await f.handle(req('PUT', `${base}/notes`, {}, f.opAuth))).status, 405);
      assert.equal((await f.handle(req('GET', `${base}/notes/refresh`, undefined, f.opAuth))).status, 405);
      assert.equal((await f.handle(req('POST', `${base}/notes/${note.id}`, {}, f.opAuth))).status, 405);
      assert.equal((await f.handle(req('GET', `${base}/notes/${note.id}/extra/deeper`, undefined, f.opAuth))).status, 404);

      const refresh = await f.handle(req('POST', `${base}/notes/refresh`, undefined, f.opAuth));
      assert.equal(refresh.status, 202);
      assert.deepEqual(refresh.body, { ok: true, state: 'updating' });

      const del = await f.handle(req('DELETE', `${base}/notes/${note.id}`, undefined, f.opAuth));
      assert.deepEqual(del.body, { ok: true, dismissed: false });
      assert.equal((await f.handle(req('DELETE', `${base}/notes/${note.id}`, undefined, f.opAuth))).status, 404);
      assert.equal((await f.handle(req('PATCH', `${base}/notes/not-an-id`, { version: 1, text: 'x' }, f.opAuth))).status, 404);
      await f.engine.idle();
    } finally { f.cleanup(); }
  });

  it('N4 asks: create 202, idempotent repeat 200, poll to answered, list, retry rules, bad json 400', async () => {
    const f = makeFixture();
    try {
      const base = `/api/v1/conversations/${f.opConv}`;
      const bad = await f.handle({ ...req('POST', `${base}/asks`, undefined, f.opAuth), body: Buffer.from('[1,2]') });
      assert.equal(bad.status, 400);
      assert.equal(B(bad)['error'], 'invalid json');
      assert.equal(B(await f.handle(req('POST', `${base}/asks`, { question: ' ' }, f.opAuth)))['error'], 'Write a question first.');

      const key = '0123456789abcdef0123456789abcdef';
      const first = await f.handle(req('POST', `${base}/asks`, { question: 'What is done?', source: 'spoken', client_request_id: key }, f.opAuth));
      assert.equal(first.status, 202);
      const ask = B(first)['ask'] as { id: string; state: string; question_source: string; origin: string };
      assert.match(ask.id, /^ca-[0-9a-f]{12}$/);
      assert.equal(ask.state, 'answering');
      assert.equal(ask.question_source, 'spoken');
      const repeat = await f.handle(req('POST', `${base}/asks`, { question: 'What is done?', client_request_id: key }, f.opAuth));
      assert.equal(repeat.status, 200);
      assert.equal((B(repeat)['ask'] as { id: string }).id, ask.id);

      await f.engine.idle();
      const got = await f.handle(req('GET', `${base}/asks/${ask.id}`, undefined, f.opAuth));
      assert.equal(got.status, 200);
      const done = B(got)['ask'] as { state: string; answer: string; source_line: string };
      assert.equal(done.state, 'answered');
      assert.equal(done.answer, 'An answer.');
      assert.equal(done.source_line, 'From this conversation');
      const all = B(await f.handle(req('GET', `${base}/asks`, undefined, f.opAuth)));
      assert.equal((all['asks'] as unknown[]).length, 1);

      const retry = await f.handle(req('POST', `${base}/asks/${ask.id}/retry`, undefined, f.opAuth));
      assert.equal(retry.status, 409);
      assert.equal(B(retry)['error'], 'This question is not waiting for a retry.');
      assert.equal((await f.handle(req('GET', `${base}/asks/${ask.id}/retry`, undefined, f.opAuth))).status, 405);
      assert.equal((await f.handle(req('DELETE', `${base}/asks`, undefined, f.opAuth))).status, 405);
      assert.equal((await f.handle(req('GET', `${base}/asks/ca-ffffffffffff`, undefined, f.opAuth))).status, 404);
      assert.equal((await f.handle(req('GET', `${base}/asks/${ask.id}/other`, undefined, f.opAuth))).status, 404);
    } finally { f.cleanup(); }
  });

  it('N5 the detail payload carries notes {count,state,updated_at} when on; absent when off; the share payload never has it', async () => {
    const on = makeFixture();
    try {
      addNote(on.db, on.op, on.opConv, { text: 'one' });
      addNote(on.db, on.op, on.opConv, { text: 'two' });
      const detail = B(await on.handle(req('GET', `/api/v1/conversations/${on.opConv}`, undefined, on.opAuth)));
      const conv = detail['conversation'] as Record<string, unknown>;
      assert.deepEqual(conv['notes'], { count: 2, state: 'never', updated_at: null });

      const minted = B(await on.handle(req('POST', `/api/v1/conversations/${on.opConv}/share`, undefined, on.opAuth)));
      const shared = await on.handle(req('GET', `/api/v1/share/${minted['token'] as string}`));
      assert.equal(shared.status, 200);
      const sc = B(shared)['conversation'] as Record<string, unknown>;
      assert.ok(!('notes' in sc));
      assert.ok(!('notes' in (sc['summary'] as Record<string, unknown>)));
    } finally { on.cleanup(); }
    const off = makeFixture({ engine: false });
    try {
      const detail = B(await off.handle(req('GET', `/api/v1/conversations/${off.opConv}`, undefined, off.opAuth)));
      assert.ok(!('notes' in (detail['conversation'] as Record<string, unknown>)));
    } finally { off.cleanup(); }
  });

  it('N6 member matrix: foreign conversation ids answer the identical 404 on all nine endpoints and write nothing', async () => {
    const f = makeFixture();
    try {
      const count = (): number => {
        const n = (f.db.prepare('SELECT COUNT(*) AS n FROM conversation_notes').get() as { n: number }).n;
        const a = (f.db.prepare('SELECT COUNT(*) AS n FROM conversation_asks').get() as { n: number }).n;
        const s = (f.db.prepare('SELECT COUNT(*) AS n FROM conversation_notes_state').get() as { n: number }).n;
        return n + a + s;
      };
      const paths: Array<[string, string, unknown]> = [
        ['GET', '/notes', undefined], ['POST', '/notes', { text: 'sneaky' }],
        ['PATCH', '/notes/cn-000000000000', { version: 1, text: 'x' }], ['DELETE', '/notes/cn-000000000000', undefined],
        ['POST', '/notes/refresh', undefined], ['GET', '/asks', undefined], ['POST', '/asks', { question: 'sneaky?' }],
        ['GET', '/asks/ca-000000000000', undefined], ['POST', '/asks/ca-000000000000/retry', undefined],
      ];
      const unknownConv = 'vi-000000000000';
      const reference = await f.handle(req('GET', `/api/v1/conversations/${unknownConv}/notes`, undefined, f.opAuth));
      assert.equal(reference.status, 404);
      const before = count();
      for (const [m, p, b] of paths) {
        const asMember = await f.handle(req(m, `/api/v1/conversations/${f.opConv}${p}`, b, f.memberAuth));
        assert.equal(asMember.status, 404, `member ${m} ${p}`);
        assert.deepEqual(asMember.body, reference.body, `member ${m} ${p} body`);
        const asOp = await f.handle(req(m, `/api/v1/conversations/${f.memberConv}${p}`, b, f.opAuth));
        assert.equal(asOp.status, 404, `operator ${m} ${p}`);
        assert.deepEqual(asOp.body, reference.body, `operator ${m} ${p} body`);
      }
      assert.equal(count(), before, 'no row written by any fenced call');

      // A note or ask id from the OTHER tenant's conversation, under one's own conversation, is a 404.
      const memberNote = addNote(f.db, f.member, f.memberConv, { text: 'her note' });
      const own = await f.handle(req('PATCH', `/api/v1/conversations/${f.opConv}/notes/${memberNote.id}`, { version: 1, text: 'hijack' }, f.opAuth));
      assert.equal(own.status, 404);
      assert.equal((await f.handle(req('DELETE', `/api/v1/conversations/${f.opConv}/notes/${memberNote.id}`, undefined, f.opAuth))).status, 404);
      const hers = await f.handle(req('GET', `/api/v1/conversations/${f.memberConv}/notes`, undefined, f.memberAuth));
      assert.equal((B(hers)['notes'] as Array<{ text: string }>)[0]?.text, 'her note');
    } finally { f.cleanup(); }
  });
});

describe('thread notes — config (C10)', () => {
  it('N7 defaults, values and clamps', () => {
    const cfg = (body: string) => {
      const p = join(HOME, `cfg-${Math.random().toString(36).slice(2)}.yaml`);
      writeFileSync(p, `voice_inbox:\n  inbox_topic: "0_1"\n${body}`);
      return loadConfig(p, {});
    };
    const pick = (c: ReturnType<typeof cfg>) => [
      c.threadNotesQuietSeconds, c.threadNotesDailyCalls,
      c.threadNotesAnswerSeconds, c.threadNotesHistoryMaxChars, c.threadNotesGroqFallback, c.threadNotesSpokenSave,
    ];
    assert.deepEqual(pick(cfg('')), [45, 400, 30, 800000, false, true]);
    assert.deepEqual(
      pick(cfg('  thread_notes_quiet_seconds: 90\n  thread_notes_daily_calls: 10\n  thread_notes_answer_seconds: 60\n  thread_notes_history_max_chars: 50000\n  thread_notes_groq_fallback: true\n  thread_notes_spoken_save: false\n')),
      [90, 10, 60, 50000, true, false],
    );
    assert.equal(cfg('  thread_notes_quiet_seconds: 1\n').threadNotesQuietSeconds, 5);
    assert.equal(cfg('  thread_notes_quiet_seconds: 9999\n').threadNotesQuietSeconds, 600);
    assert.equal(cfg('  thread_notes_daily_calls: 99999\n').threadNotesDailyCalls, 5000);
    assert.equal(cfg('  thread_notes_answer_seconds: 1\n').threadNotesAnswerSeconds, 10);
    assert.equal(cfg('  thread_notes_history_max_chars: 5\n').threadNotesHistoryMaxChars, 20000);
    assert.equal(cfg('  thread_notes_history_max_chars: 99999999\n').threadNotesHistoryMaxChars, 3000000);
  });
});
