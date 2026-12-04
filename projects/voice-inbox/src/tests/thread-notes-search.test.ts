/**
 * Notes search (2026-12-02): GET /api/v1/notes?q= end to end — the real router
 * over a real ledger. Tenant A holds three conversations and eight notes
 * (pinned, dismissed, multi-line bold-label, literal "50%" and "a_b");
 * tenant B holds a note sharing the same words, which must never leak.
 */

import { after, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const HOME = mkdtempSync(join(tmpdir(), 'vi-thread-notes-search-'));
process.env.PA_HOME = HOME;
process.env.VOICE_INBOX_JWT_SECRET = 'vi-test-jwt-secret-thread-notes-search';

import { createTask, openLedger, setConversationMeta, transitionTask, upsertTenant } from '../ledger.js';
import { createRouter, type ApiRequest, type ApiResponse, type RouteDeps } from '../routes.js';
import { loadConfig, type VoiceInboxConfig } from '../config.js';
import { createSession } from '../identity.js';
import { createThreadNotesEngine } from '../thread-notes-engine.js';
import { addNote, editNote, searchNotes } from '../thread-notes-store.js';

after(() => rmSync(HOME, { recursive: true, force: true }));
void loadConfig;

function req(method: string, path: string, auth: string | null): ApiRequest {
  const url = new URL(path, 'http://127.0.0.1');
  const headers: Record<string, string | string[] | undefined> = {};
  if (auth !== null) headers['authorization'] = auth;
  return { method, pathname: url.pathname, query: url.searchParams, headers, body: Buffer.alloc(0) };
}

interface Hit { conversation_id: string; conversation_title: string | null; note: { id: string; text: string; pinned: boolean } }
const hits = (r: ApiResponse): Hit[] => (r.body as { results: Hit[] }).results;
const texts = (r: ApiResponse): string[] => hits(r).map((h) => h.note.text);

function fixture(withEngine = true) {
  const dir = mkdtempSync(join(tmpdir(), 'vi-thread-notes-search-fx-'));
  const db = openLedger(join(dir, 'ledger.sqlite'));
  const config: VoiceInboxConfig = { port: 8787, inboxTopic: '0_0', sessionTtlHours: 168, pairingTtlMinutes: 10 };
  const engine = createThreadNotesEngine({
    db,
    answerThread: async () => ({ ok: true, answer: 'x', by: 'model', notFound: false }),
    refreshNotes: async () => ({ ok: true, ops: [], by: 'model' }),
    spokenSave: true, historyMaxChars: 800000, quietMs: 45000, answerBudgetMs: 30000, refreshBudgetMs: 60000, dailyCap: 400,
    log: () => undefined,
  });
  const deps: RouteDeps = {
    db, config, repoRoot: '/repo',
    pairingCodesPath: join(dir, 'pairing-codes.json'), routeQueuePath: join(dir, 'route-queue.jsonl'),
    topicNamesPath: join(dir, 'telegram-topic-names.json'), answersDir: join(dir, 'answers'), filesDir: join(dir, 'files'),
    ...(withEngine ? { notesEngine: engine } : {}),
  };
  const a = upsertTenant(db, { telegramUserId: 7001, telegramChatId: 7001, displayName: 'A' }).tenant_id;
  const b = upsertTenant(db, { telegramUserId: 7002, telegramChatId: 7002, displayName: 'B' }).tenant_id;
  db.prepare(`UPDATE tenants SET role = 'member' WHERE tenant_id = ?`).run(b);
  const conv = (tenant: string, text: string, title: string | null): string => {
    const t = createTask(db, tenant, { source: 'text', requestText: text });
    transitionTask(db, tenant, t.task_id, 'running', { eventKind: 'task.progress' });
    transitionTask(db, tenant, t.task_id, 'done', { eventKind: 'task.completed', resultSummary: 'ok' });
    if (title !== null) setConversationMeta(db, tenant, t.conversation_id, { title }, '2026-12-02T08:00:00.000Z');
    return t.conversation_id;
  };
  const c1 = conv(a, 'plan one', 'Trip planning');
  const c2 = conv(a, 'plan two', 'Taxes');
  const c3 = conv(a, 'plan three', null);
  const cb = conv(b, 'b work', 'B private');
  const at = (m: number) => new Date(Date.UTC(2026, 11, 2, 9, m, 0));
  const add = (t: string, c: string, text: string, m: number) => addNote(db, t, c, { text }, at(m));
  add(a, c1, 'Budget for March is 3000', 1);
  const pinned = add(a, c1, 'BUDGET march review notes', 2);
  editNote(db, a, c1, pinned.id, { version: pinned.version, pinned: true }, at(3));
  add(a, c2, 'Budget only, no month here', 4);
  add(a, c2, '**Deadlines**\n- march 31 filing\n- budget sign-off', 5);
  add(a, c3, 'Discount is 50% off', 6);
  add(a, c3, 'Use key a_b for the lookup', 7);
  add(a, c1, 'Flight is on Friday', 8);
  const gone = add(a, c3, 'budget march dismissed idea', 9);
  db.prepare(`UPDATE conversation_notes SET status = 'dismissed' WHERE note_id = ?`).run(gone.id);
  add(b, cb, 'Budget march secret of tenant B', 10);
  return {
    db, a, b, c1, c2, c3, cb, handle: createRouter(deps),
    authA: `Bearer ${createSession(db, a, 168).token}`, authB: `Bearer ${createSession(db, b, 168).token}`,
    cleanup: () => { try { db.close(); } catch { /* closed */ } rmSync(dir, { recursive: true, force: true }); },
  };
}

describe('GET /api/v1/notes?q= (notes search)', () => {
  it('NS1 multi-term AND, any case, active notes only, pinned first then newest, tenant-fenced', async () => {
    const f = fixture();
    try {
      const r = await f.handle(req('GET', '/api/v1/notes?q=budget%20MARCH', f.authA));
      assert.equal(r.status, 200);
      assert.equal((r.body as { q: string }).q, 'budget MARCH');
      assert.deepEqual(texts(r), [
        'BUDGET march review notes',                        // pinned first
        '**Deadlines**\n- march 31 filing\n- budget sign-off', // newest of the rest (m5) before m1
        'Budget for March is 3000',
      ]);
      assert.equal(hits(r)[0]!.note.pinned, true);
      assert.equal(hits(r)[0]!.conversation_id, f.c1);
      assert.equal(hits(r)[0]!.conversation_title, 'Trip planning');
      assert.ok(!texts(r).some((t) => /dismissed|tenant B/.test(t)), 'dismissed and other-tenant notes never appear');
      // Tenant B sees only its own note for the same words.
      const rb = await f.handle(req('GET', '/api/v1/notes?q=budget%20march', f.authB));
      assert.deepEqual(texts(rb), ['Budget march secret of tenant B']);
      assert.equal(hits(rb)[0]!.conversation_id, f.cb);
    } finally { f.cleanup(); }
  });

  it('NS2 LIKE wildcards are literal: "50%" and "a_b" match only their own notes', async () => {
    const f = fixture();
    try {
      assert.deepEqual(texts(await f.handle(req('GET', '/api/v1/notes?q=50%25', f.authA))), ['Discount is 50% off']);
      assert.deepEqual(texts(await f.handle(req('GET', '/api/v1/notes?q=a_b', f.authA))), ['Use key a_b for the lookup']);
      assert.deepEqual(texts(await f.handle(req('GET', '/api/v1/notes?q=%25', f.authA))), ['Discount is 50% off']);
    } finally { f.cleanup(); }
  });

  it('NS3 conversation_title is null for a conversation without one', async () => {
    const f = fixture();
    try {
      const r = await f.handle(req('GET', '/api/v1/notes?q=discount', f.authA));
      assert.equal(hits(r)[0]!.conversation_id, f.c3);
      assert.equal(hits(r)[0]!.conversation_title, null);
    } finally { f.cleanup(); }
  });

  it('NS4 input errors: missing, blank, 201 chars, limit=0, non-integer limit are 400; POST is 405; no auth 401; engine absent 503', async () => {
    const f = fixture();
    try {
      for (const p of ['/api/v1/notes', '/api/v1/notes?q=', '/api/v1/notes?q=%20%20', `/api/v1/notes?q=${'x'.repeat(201)}`, '/api/v1/notes?q=a&limit=0', '/api/v1/notes?q=a&limit=abc']) {
        assert.equal((await f.handle(req('GET', p, f.authA))).status, 400, p);
      }
      assert.equal((await f.handle(req('POST', '/api/v1/notes?q=a', f.authA))).status, 405);
      assert.equal((await f.handle(req('GET', '/api/v1/notes?q=a', null))).status, 401);
      assert.equal((await f.handle(req('GET', `/api/v1/notes?q=${'x'.repeat(200)}`, f.authA))).status, 200);
    } finally { f.cleanup(); }
    const g = fixture(false);
    try {
      const r = await g.handle(req('GET', '/api/v1/notes?q=a', g.authA));
      assert.equal(r.status, 503);
      assert.deepEqual(r.body, { ok: false, error: 'notes not available' });
    } finally { g.cleanup(); }
  });

  it('NS5 limit: honoured, clamped to 100 (not rejected), default 50', async () => {
    const f = fixture();
    try {
      assert.equal(hits(await f.handle(req('GET', '/api/v1/notes?q=budget&limit=2', f.authA))).length, 2);
      assert.equal((await f.handle(req('GET', '/api/v1/notes?q=budget&limit=5000', f.authA))).status, 200);
      for (let i = 0; i < 55; i++) addNote(f.db, f.a, f.c2, { text: `bulk zebra ${i}` }, new Date(Date.UTC(2026, 11, 3, 0, i, 0)));
      // 60 active notes per conversation max: c2 holds 2 + 55.
      assert.equal(hits(await f.handle(req('GET', '/api/v1/notes?q=zebra', f.authA))).length, 50);
      assert.equal(searchNotes(f.db, f.a, 'zebra', { limit: 1000 }).length, 55);
      assert.equal(searchNotes(f.db, f.a, 'zebra', { limit: 0 }).length, 1);
    } finally { f.cleanup(); }
  });
});

// Verify pass 1 (2026-12-02): ONE LIKE tokenizer for conversation search and notes search, and the
// characters the escape covers ("!" is the escape char itself) stay literal end to end.
import { readFileSync } from 'node:fs';
import { likeSearchTerms } from '../ledger.js';

describe('notes search shares the archive search tokenizer', () => {
  it('NS6 searchNotes builds its LIKE terms with ledger.likeSearchTerms, not a second escaper', () => {
    const src = readFileSync(new URL('../../src/thread-notes-store.ts', import.meta.url), 'utf8');
    assert.match(src, /import \{[^}]*\blikeSearchTerms\b[^}]*\} from '\.\/ledger\.js'/);
    assert.doesNotMatch(src, /\[%_!\]/, 'no second escape regex in thread-notes-store.ts');
    assert.deepEqual(likeSearchTerms('  50%  a_b x!y '), ['%50!%%', '%a!_b%', '%x!!y%']);
    assert.deepEqual(likeSearchTerms(' \t '), []);
  });

  it('NS7 hostile q: quotes, "!", backslash, unicode, 200 chars — literal, tenant-fenced, never a 500', async () => {
    const f = fixture();
    try {
      addNote(f.db, f.a, f.c1, { text: `it's "quoted" wow! back\\slash café Ünïcode` }, new Date(Date.UTC(2026, 11, 2, 10, 0, 0)));
      const q = (s: string) => f.handle(req('GET', '/api/v1/notes?q=' + encodeURIComponent(s), f.authA));
      for (const s of [`it's`, `"quoted"`, 'wow!', 'back\\slash', 'café', `' OR 1=1 --`]) {
        const r = await q(s);
        assert.equal(r.status, 200, s);
        assert.ok(texts(r).every((t) => t.includes('wow!')), s + ' → ' + texts(r).join('|'));
      }
      assert.equal(texts(await q(`it's`)).length, 1);
      assert.equal(texts(await q(`' OR 1=1 --`)).length, 0, 'injection text is a literal term');
      assert.equal(texts(await q('!')).length, 1, '"!" (the escape char) is literal');
      assert.equal(texts(await q('\\')).length, 1, 'backslash is literal');
      const long = await q('é'.repeat(200));
      assert.equal(long.status, 200);
      assert.deepEqual(texts(long), []);
      const rb = await f.handle(req('GET', '/api/v1/notes?q=' + encodeURIComponent('%'), f.authB));
      assert.deepEqual(texts(rb), [], 'a lone wildcard never widens to another tenant');
    } finally { f.cleanup(); }
  });
});
