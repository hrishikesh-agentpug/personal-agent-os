/**
 * Conversation forks + rename (schema v30, 2026-12-07) end to end through the
 * socket-free production router against a real ledger in a temp dir:
 * POST /tasks with fork_of/fork_title (JSON and multipart), the fork seed
 * (lineage, title, parent recap, copied notes, route entry), the validation
 * matrix, the detail payload's fork ref, the public share drop, fork-of-fork,
 * create idempotence — and POST /conversations/:id/title, the ONLY writer of
 * an operator-given title, with its summary-refresh queueing and errors.
 */

import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  __resetTenantRoleCacheForTests,
  createTask,
  getConversationMeta,
  mintConversationShare,
  openLedger,
  setConversationMeta,
  transitionTask,
  upsertTenant,
} from '../ledger.js';
import { addNote, listNotes } from '../thread-notes-store.js';
import type { ThreadNotesEngine } from '../thread-notes-engine.js';
import { createRouter, type ApiRequest, type ApiResponse, type RouteDeps } from '../routes.js';
import type { VoiceInboxConfig } from '../config.js';
import { createSession } from '../identity.js';

// Session tokens are JWTs — pin the signing secret (no PA_HOME set here).
process.env.VOICE_INBOX_JWT_SECRET = 'vi-test-jwt-secret-conversation-fork';

const TENANT = 't-424242';
const TOPIC = '-1001234567890_2002';
const META_T0 = '2026-12-01T00:00:00.000Z';
const PARENT_TITLE = 'ACS pack';
const PARENT_RECAP = 'Renew the Employees Provident Fund claim.';

type Row = Record<string, unknown>;

interface Fixture {
  dir: string;
  db: ReturnType<typeof openLedger>;
  handle: ReturnType<typeof createRouter>;
  auth: string;
  /** Every requestSummaryRefresh(tenantId, conversationId) the notes engine saw. */
  refreshCalls: Array<[string, string]>;
  cleanup: () => void;
}

function makeFixture(): Fixture {
  const dir = mkdtempSync(join(tmpdir(), 'voice-inbox-fork-'));
  const db = openLedger(join(dir, 'ledger.sqlite'));
  writeFileSync(
    join(dir, 'telegram-topic-names.json'),
    JSON.stringify({ '-1001234567890': { '2002': { name: 'Errands' } } }),
    'utf8'
  );
  const config: VoiceInboxConfig = {
    port: 8787,
    inboxTopic: '-1001234567890_1040',
    sessionTtlHours: 168,
    pairingTtlMinutes: 10,
  };
  const refreshCalls: Array<[string, string]> = [];
  // A minimal recording spy stands in for the notes engine (thread-notes
  // routes are not exercised here — only the refresh handoff is observed).
  const notesEngine = {
    requestSummaryRefresh: (tenantId: string, conversationId: string): boolean => {
      refreshCalls.push([tenantId, conversationId]);
      return true;
    },
  } as unknown as ThreadNotesEngine;
  const deps: RouteDeps = {
    db,
    config,
    repoRoot: '/repo',
    pairingCodesPath: join(dir, 'pairing-codes.json'),
    routeQueuePath: join(dir, 'route-queue.jsonl'),
    topicNamesPath: join(dir, 'telegram-topic-names.json'),
    answersDir: join(dir, 'answers'),
    filesDir: join(dir, 'files'),
    notesEngine,
  };
  const tenant = upsertTenant(db, { telegramUserId: 424242, telegramChatId: -1001234567890, displayName: 'Op' });
  const { token } = createSession(db, tenant.tenant_id, 168);
  return {
    dir,
    db,
    handle: createRouter(deps),
    auth: `Bearer ${token}`,
    refreshCalls,
    cleanup: () => {
      try {
        db.close();
      } catch {
        /* already closed */
      }
      rmSync(dir, { recursive: true, force: true });
    },
  };
}

function req(fx: Fixture, method: string, path: string, body?: unknown, auth: string | null = fx.auth): ApiRequest {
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

/** A request whose body is raw text (the non-JSON validation arm). */
function rawReq(fx: Fixture, method: string, path: string, raw: string): ApiRequest {
  const url = new URL(path, 'http://127.0.0.1');
  return {
    method,
    pathname: url.pathname,
    query: url.searchParams,
    headers: { authorization: fx.auth, 'content-type': 'application/json' },
    body: Buffer.from(raw, 'utf8'),
  };
}

/** A multipart POST /tasks with named value parts (and optional file parts). */
function multipartReq(
  fx: Fixture,
  parts: Array<{ name: string; value: string; filename?: string }>
): ApiRequest {
  let payload = '';
  for (const p of parts) {
    payload += `--B\r\nContent-Disposition: form-data; name="${p.name}"`;
    if (p.filename !== undefined) payload += `; filename="${p.filename}"`;
    payload += `\r\n\r\n${p.value}\r\n`;
  }
  payload += '--B--\r\n';
  return {
    method: 'POST',
    pathname: '/api/v1/tasks',
    query: new URLSearchParams(),
    headers: { authorization: fx.auth, 'content-type': 'multipart/form-data; boundary=B' },
    body: Buffer.from(payload, 'utf8'),
  };
}

function doneTask(fx: Fixture, text: string, tenantId: string = TENANT): string {
  const task = createTask(fx.db, tenantId, { source: 'text', requestText: text });
  transitionTask(fx.db, tenantId, task.task_id, 'routed', { eventKind: 'task.routed', routedTo: TOPIC });
  transitionTask(fx.db, tenantId, task.task_id, 'running', { eventKind: 'task.progress' });
  transitionTask(fx.db, tenantId, task.task_id, 'done', { eventKind: 'task.completed', resultSummary: `answer to ${text}` });
  return task.task_id;
}

/** A finished thread carrying the parent state a fork seeds from: the title,
 *  the recap line and two notes — one the operator typed, one the system
 *  wrote (the automatic source is engine-only, so it is inserted directly). */
function parentThread(fx: Fixture, title: string, recap: string): string {
  const id = doneTask(fx, 'start the ACS pack');
  setConversationMeta(
    fx.db,
    TENANT,
    id,
    { title, recap, next_action: 'Send the pack' },
    META_T0,
    { force: true }
  );
  addOperatorNote(fx, id, 'Check the EPFO portal first.');
  fx.db
    .prepare(
      `INSERT INTO conversation_notes
         (note_id, tenant_id, conversation_id, text, source, edited, pinned, status,
          source_task_id, source_ask_id, version, created_at, updated_at, locked)
       VALUES ('cn-autonote1', ?, ?, 'Automatic note: the claim window closes soon.', 'auto', 0, 0, 'active',
               NULL, NULL, 1, ?, ?, 0)`
    )
    .run(TENANT, id, META_T0, META_T0);
  return id;
}

function addOperatorNote(fx: Fixture, conversationId: string, text: string): void {
  // The store's addNote is the notes' own writer — source 'you' for typed text.
  addNote(fx.db, TENANT, conversationId, { text }, new Date(META_T0));
}

async function detail(fx: Fixture, conversationId: string): Promise<Row> {
  const res = await fx.handle(req(fx, 'GET', `/api/v1/conversations/${conversationId}`));
  assert.equal(res.status, 200);
  return (res.body as { conversation: Row }).conversation;
}

function routeQueueLines(fx: Fixture): string[] {
  return readFileSync(join(fx.dir, 'route-queue.jsonl'), 'utf8').split('\n').filter((l) => l.trim() !== '');
}

const taskCount = (fx: Fixture): number =>
  (fx.db.prepare('SELECT COUNT(*) AS n FROM tasks').get() as { n: number }).n;
const noteCount = (fx: Fixture): number =>
  (fx.db.prepare('SELECT COUNT(*) AS n FROM conversation_notes').get() as { n: number }).n;

describe('conversation forks (schema v30)', () => {
  it('FE1: a JSON create with fork_of seeds lineage, title, recap, copied notes and the route entry', async () => {
    const fx = makeFixture();
    try {
      const parent = parentThread(fx, PARENT_TITLE, PARENT_RECAP);
      const res = await fx.handle(
        req(fx, 'POST', '/api/v1/tasks', { text: 'continue with the EPFO leg', fork_of: parent, fork_title: 'EPFO leg' })
      );
      assert.equal(res.status, 200);
      const body = res.body as { ok: boolean; task_id: string; conversation_id: string };
      assert.equal(body.ok, true);
      // Self-rooted: the fork is its own NEW conversation, never the parent's.
      assert.equal(body.conversation_id, body.task_id);
      assert.notEqual(body.task_id, parent);

      const meta = getConversationMeta(fx.db, TENANT, body.task_id);
      assert.ok(meta, 'the fork carries a meta row');
      assert.equal(meta.title, 'EPFO leg');
      assert.equal(typeof meta.title_updated_at, 'string', 'a distinct title is stamped');
      assert.equal(meta.recap, PARENT_RECAP, 'the parent\'s recap seeds the fork');
      assert.equal(meta.recap_updated_at, null, 'the recap is inherited, never authored here');
      assert.equal(meta.forked_from, parent);
      assert.equal(typeof meta.recap_refresh_at, 'string', 'a titled fork owes the router a summary line');

      const notes = listNotes(fx.db, TENANT, body.task_id);
      assert.equal(notes.length, 3, 'the lineage note plus the parent\'s two notes');
      assert.equal(notes[0].source, 'auto');
      assert.equal(notes[0].pinned, true);
      assert.equal(notes[0].locked, true);
      assert.ok(notes[0].text.startsWith(`**Forked from:** "${PARENT_TITLE}".`), notes[0].text);
      assert.ok(notes[0].text.includes(parent), 'the lineage note carries the parent\'s id');
      const copiedTexts = new Map(notes.slice(1).map((n) => [n.text, [n.source, n.pinned, n.locked] as const]));
      assert.deepEqual(
        copiedTexts.get('Check the EPFO portal first.'),
        ['you', false, false],
        'the parent\'s notes copy with their source/pinned/locked kept'
      );
      assert.deepEqual(copiedTexts.get('Automatic note: the claim window closes soon.'), ['auto', false, false]);

      const lines = routeQueueLines(fx);
      assert.ok(lines.some((l) => l.includes(body.task_id)), 'the route queue holds the new task\'s inbox marker');
    } finally {
      fx.cleanup();
    }
  });

  it('FE2: a multipart create (files + text + fork_of + fork_title) seeds the same way', async () => {
    const fx = makeFixture();
    try {
      const parent = parentThread(fx, PARENT_TITLE, PARENT_RECAP);
      const res = await fx.handle(
        multipartReq(fx, [
          { name: 'files', value: 'attachment bytes', filename: 'pack.txt' },
          { name: 'text', value: 'fork me with the attachments' },
          { name: 'fork_of', value: parent },
          { name: 'fork_title', value: 'Attachments fork' },
        ])
      );
      assert.equal(res.status, 200);
      const body = res.body as { task_id: string };
      const meta = getConversationMeta(fx.db, TENANT, body.task_id);
      assert.ok(meta);
      assert.equal(meta.title, 'Attachments fork');
      assert.equal(meta.forked_from, parent);
      assert.equal(meta.recap, PARENT_RECAP);
      const notes = listNotes(fx.db, TENANT, body.task_id);
      assert.equal(notes.length, 3);
      assert.equal(notes[0].pinned, true);
      assert.ok(notes[0].text.startsWith(`**Forked from:** "${PARENT_TITLE}".`));
    } finally {
      fx.cleanup();
    }
  });

  it('FE3: a fork titled exactly like its parent is not "operator-named" — no title stamp, no refresh due', async () => {
    const fx = makeFixture();
    try {
      const parent = parentThread(fx, PARENT_TITLE, PARENT_RECAP);
      const res = await fx.handle(
        req(fx, 'POST', '/api/v1/tasks', { text: 'same name fork', fork_of: parent, fork_title: PARENT_TITLE })
      );
      assert.equal(res.status, 200);
      const body = res.body as { task_id: string };
      const meta = getConversationMeta(fx.db, TENANT, body.task_id);
      assert.ok(meta);
      assert.equal(meta.title_updated_at, null);
      assert.equal(meta.recap_refresh_at, null);
    } finally {
      fx.cleanup();
    }
  });

  it('FE4: the validation matrix — every refusal writes no task and no note', async () => {
    const fx = makeFixture();
    try {
      const parent = parentThread(fx, PARENT_TITLE, PARENT_RECAP);
      const child = createTask(fx.db, TENANT, { source: 'text', requestText: 'a later turn', conversationId: parent });
      const stranger = upsertTenant(fx.db, { telegramUserId: 777, telegramChatId: -100777, displayName: 'B' });
      const strangersTask = createTask(fx.db, stranger.tenant_id, { source: 'text', requestText: 'theirs' });
      transitionTask(fx.db, stranger.tenant_id, strangersTask.task_id, 'routed', { eventKind: 'task.routed', routedTo: TOPIC });
      transitionTask(fx.db, stranger.tenant_id, strangersTask.task_id, 'running', { eventKind: 'task.progress' });
      transitionTask(fx.db, stranger.tenant_id, strangersTask.task_id, 'done', { eventKind: 'task.completed', resultSummary: 'x' });

      const tasksBefore = taskCount(fx);
      const notesBefore = noteCount(fx);
      const cases: Array<{ body: Record<string, unknown>; status: number; error: string }> = [
        {
          body: { text: 'x', fork_of: 'not-an-id', fork_title: 'T' },
          status: 400,
          error: 'fork_of must be a "vi-<12 hex>" conversation id',
        },
        {
          body: { text: 'x', fork_of: parent, fork_title: 'T', continues: parent },
          status: 400,
          error: 'fork_of cannot be combined with continues or feedback_about',
        },
        {
          body: { text: 'x', fork_of: parent, fork_title: 'T', feedback_about: parent },
          status: 400,
          error: 'fork_of cannot be combined with continues or feedback_about',
        },
        { body: { text: 'x', fork_title: 'T' }, status: 400, error: 'fork_title requires fork_of' },
        { body: { text: 'x', fork_of: parent }, status: 400, error: 'fork_title must be text of 1 to 60 characters' },
        { body: { text: 'x', fork_of: parent, fork_title: '   ' }, status: 400, error: 'fork_title must be text of 1 to 60 characters' },
        { body: { text: 'x', fork_of: parent, fork_title: 'x'.repeat(61) }, status: 400, error: 'fork_title must be text of 1 to 60 characters' },
        { body: { text: 'x', fork_of: parent, fork_title: 42 }, status: 400, error: 'fork_title must be text of 1 to 60 characters' },
        { body: { text: 'x', fork_of: child.task_id, fork_title: 'T' }, status: 404, error: 'not found' },
        { body: { text: 'x', fork_of: 'vi-000000000000', fork_title: 'T' }, status: 404, error: 'not found' },
        { body: { text: 'x', fork_of: strangersTask.task_id, fork_title: 'T' }, status: 404, error: 'not found' },
      ];
      for (const c of cases) {
        const res = await fx.handle(req(fx, 'POST', '/api/v1/tasks', c.body));
        assert.equal(res.status, c.status, JSON.stringify(c.body));
        assert.deepEqual(res.body, { ok: false, error: c.error }, JSON.stringify(c.body));
        assert.equal(taskCount(fx), tasksBefore, `no task written for ${JSON.stringify(c.body)}`);
        assert.equal(noteCount(fx), notesBefore, `no note written for ${JSON.stringify(c.body)}`);
      }
    } finally {
      fx.cleanup();
    }
  });

  it('FE5: the fork\'s detail carries fork {conversationId, title}; a non-fork has no key; share carries neither fork nor forked_from', async () => {
    const fx = makeFixture();
    try {
      const parent = parentThread(fx, PARENT_TITLE, PARENT_RECAP);
      const forkRes = await fx.handle(
        req(fx, 'POST', '/api/v1/tasks', { text: 'fork it', fork_of: parent, fork_title: 'EPFO leg' })
      );
      const fork = (forkRes.body as { task_id: string }).task_id;

      const d = await detail(fx, fork);
      assert.deepEqual(d.fork, { conversationId: parent, title: PARENT_TITLE });

      const plain = await detail(fx, parent);
      assert.equal('fork' in plain, false, 'a non-fork detail omits the key entirely');

      const rename = await fx.handle(req(fx, 'POST', `/api/v1/conversations/${parent}/title`, { title: 'Renamed parent' }));
      assert.equal(rename.status, 200);
      assert.deepEqual((await detail(fx, fork)).fork, { conversationId: parent, title: 'Renamed parent' },
        'the fork ref shows the parent\'s CURRENT stored title');

      const share = mintConversationShare(fx.db, TENANT, fork);
      const res = await fx.handle(req(fx, 'GET', `/api/v1/share/${share.token}`, undefined, null));
      assert.equal(res.status, 200);
      const text = JSON.stringify(res.body);
      assert.equal(text.includes('forked_from'), false);
      assert.equal(text.includes('"fork"'), false);
    } finally {
      fx.cleanup();
    }
  });

  it('FE6: a fork of a fork chains to the FIRST fork and carries its notes plus one new lineage note', async () => {
    const fx = makeFixture();
    try {
      const parent = parentThread(fx, PARENT_TITLE, PARENT_RECAP);
      const f1Res = await fx.handle(
        req(fx, 'POST', '/api/v1/tasks', { text: 'first fork', fork_of: parent, fork_title: 'EPFO leg' })
      );
      const f1 = (f1Res.body as { task_id: string }).task_id;
      const f2Res = await fx.handle(
        req(fx, 'POST', '/api/v1/tasks', { text: 'second fork', fork_of: f1, fork_title: 'Deeper fork' })
      );
      assert.equal(f2Res.status, 200);
      const f2 = (f2Res.body as { task_id: string }).task_id;
      assert.equal(getConversationMeta(fx.db, TENANT, f2)?.forked_from, f1, 'the chain names the first fork');

      const notes = listNotes(fx.db, TENANT, f2);
      assert.equal(notes.length, 4, 'the first fork\'s three notes plus its own lineage note — no duplicates');
      // Both forks' lineage notes are pinned; the copies keep F1's pins, so
      // the exact order is pin-then-rowid — assert by membership, not index.
      const own = notes.find((n) => n.text.startsWith('**Forked from:** "EPFO leg".'));
      assert.ok(own, 'the second fork carries its OWN lineage note (framed by the first fork\'s title)');
      assert.equal(own.pinned, true);
      assert.equal(own.locked, true);
      assert.equal(own.source, 'auto');
      // The first fork's lineage note copied through with its text intact.
      assert.ok(notes.some((n) => n.text.startsWith(`**Forked from:** "${PARENT_TITLE}".`)));
      assert.ok(notes.slice(1).some((n) => n.text === 'Check the EPFO portal first.'));
      assert.ok(notes.slice(1).some((n) => n.text === 'Automatic note: the claim window closes soon.'));
    } finally {
      fx.cleanup();
    }
  });

  it('FE7: the same client_request_id twice returns the same task and seeds nothing twice', async () => {
    const fx = makeFixture();
    try {
      const parent = parentThread(fx, PARENT_TITLE, PARENT_RECAP);
      const body = { text: 'fork once', fork_of: parent, fork_title: 'EPFO leg', client_request_id: 'cr-fork-e2e-0001' };
      const first = await fx.handle(req(fx, 'POST', '/api/v1/tasks', body));
      assert.equal(first.status, 200);
      const taskId = (first.body as { task_id: string }).task_id;
      const second = await fx.handle(req(fx, 'POST', '/api/v1/tasks', body));
      assert.equal(second.status, 200);
      assert.equal((second.body as { task_id: string }).task_id, taskId);
      assert.equal(listNotes(fx.db, TENANT, taskId).length, 3, 'one lineage note, notes not doubled');
    } finally {
      fx.cleanup();
    }
  });

  it('FE8: a member tenant’s fork — her lineage note carries HER tenant filter; a foreign parent is the same 404', async () => {
    const fx = makeFixture();
    try {
      const member = upsertTenant(fx.db, { telegramUserId: 42424277, telegramChatId: -1001234567890, displayName: 'M' });
      fx.db.prepare(`UPDATE tenants SET role = 'member' WHERE tenant_id = ?`).run(member.tenant_id);
      __resetTenantRoleCacheForTests();
      const memberAuth = `Bearer ${createSession(fx.db, member.tenant_id, 168).token}`;
      const herThread = doneTask(fx, 'her ask', member.tenant_id);
      setConversationMeta(fx.db, member.tenant_id, herThread, { title: 'Her thread', recap: 'Where hers stands.' }, META_T0, { force: true });
      addNote(fx.db, member.tenant_id, herThread, { text: 'Her note.' });
      const res = await fx.handle(req(fx, 'POST', '/api/v1/tasks', { text: 'fork her thread', fork_of: herThread, fork_title: 'Her fork' }, memberAuth));
      assert.equal(res.status, 200);
      const forkId = (res.body as { task_id: string }).task_id;
      const notes = listNotes(fx.db, member.tenant_id, forkId);
      const lineage = notes.find((n) => n.text.startsWith('**Forked from:**'));
      assert.ok(lineage, 'the fork carries a lineage note');
      assert.match(lineage.text, new RegExp(`AND tenant_id = '${member.tenant_id}'`),
        'the lookup line carries the member form — HER tenant filter inside the query');
      assert.match(lineage.text, /Filter every tasks\/input_requests query by tenant_id/);
      // The operator's parent is invisible to her: the same 404 an unknown id gives.
      const opParent = parentThread(fx, PARENT_TITLE, PARENT_RECAP);
      const foreign = await fx.handle(req(fx, 'POST', '/api/v1/tasks', { text: 'x', fork_of: opParent, fork_title: 'Nope' }, memberAuth));
      assert.equal(foreign.status, 404);
      assert.deepEqual(foreign.body, { ok: false, error: 'not found' });
    } finally {
      fx.cleanup();
    }
  });
});

describe('conversation rename (schema v30)', () => {
  it('RN1: a rename on a thread with a finished turn queues the summary refresh and pings the engine', async () => {
    const fx = makeFixture();
    try {
      const id = doneTask(fx, 'rename me');
      const res = await fx.handle(req(fx, 'POST', `/api/v1/conversations/${id}/title`, { title: 'New name' }));
      assert.equal(res.status, 200);
      assert.deepEqual(res.body, { ok: true, changed: true, title: 'New name', summary_refresh: 'queued' });
      const meta = getConversationMeta(fx.db, TENANT, id);
      assert.ok(meta);
      assert.equal(meta.title, 'New name');
      assert.equal(typeof meta.title_updated_at, 'string');
      assert.equal(typeof meta.recap_refresh_at, 'string', 'a finished turn owes the router a refreshed line');
      assert.deepEqual(fx.refreshCalls, [[TENANT, id]]);
    } finally {
      fx.cleanup();
    }
  });

  it('RN2: the same title again writes nothing and does not call the engine', async () => {
    const fx = makeFixture();
    try {
      const id = doneTask(fx, 'rename me twice');
      assert.equal((await fx.handle(req(fx, 'POST', `/api/v1/conversations/${id}/title`, { title: 'New name' }))).status, 200);
      const before = getConversationMeta(fx.db, TENANT, id);
      const calls = fx.refreshCalls.length;
      const res = await fx.handle(req(fx, 'POST', `/api/v1/conversations/${id}/title`, { title: 'New name' }));
      assert.deepEqual(res.body, { ok: true, changed: false, title: 'New name', summary_refresh: 'not-needed' });
      assert.deepEqual(getConversationMeta(fx.db, TENANT, id), before, 'the row is byte-identical');
      assert.equal(fx.refreshCalls.length, calls, 'the spy is not called again');
    } finally {
      fx.cleanup();
    }
  });

  it('RN3: a thread with no finished turn renames but never owes a refresh', async () => {
    const fx = makeFixture();
    try {
      const id = createTask(fx.db, TENANT, { source: 'text', requestText: 'not finished yet' }).task_id;
      const res = await fx.handle(req(fx, 'POST', `/api/v1/conversations/${id}/title`, { title: 'Fresh name' }));
      assert.deepEqual(res.body, { ok: true, changed: true, title: 'Fresh name', summary_refresh: 'not-needed' });
      const meta = getConversationMeta(fx.db, TENANT, id);
      assert.ok(meta);
      assert.equal(meta.recap_refresh_at, null);
      assert.equal(fx.refreshCalls.length, 0);
    } finally {
      fx.cleanup();
    }
  });

  it('RN4: a rename never moves an existing meta row\'s updated_at', async () => {
    const fx = makeFixture();
    try {
      const id = parentThread(fx, PARENT_TITLE, PARENT_RECAP);
      assert.equal(getConversationMeta(fx.db, TENANT, id)?.updated_at, META_T0);
      const res = await fx.handle(req(fx, 'POST', `/api/v1/conversations/${id}/title`, { title: 'Renamed pack' }));
      assert.equal((res.body as { changed: boolean }).changed, true);
      assert.equal(getConversationMeta(fx.db, TENANT, id)?.updated_at, META_T0,
        'updated_at is the needs-you freshness of next_action — a rename never moves it');
    } finally {
      fx.cleanup();
    }
  });

  it('RN5: errors — unknown/foreign id 404, non-object body and bad titles 400, GET 405', async () => {
    const fx = makeFixture();
    try {
      const id = doneTask(fx, 'rename errors');
      const stranger = upsertTenant(fx.db, { telegramUserId: 777, telegramChatId: -100777, displayName: 'B' });
      const strangers = doneTask(fx, 'theirs', stranger.tenant_id);

      for (const target of ['vi-000000000000', strangers]) {
        const res = await fx.handle(req(fx, 'POST', `/api/v1/conversations/${target}/title`, { title: 'X' }));
        assert.equal(res.status, 404, target);
        assert.deepEqual(res.body, { ok: false, error: 'not found' });
      }
      const raw = await fx.handle(rawReq(fx, 'POST', `/api/v1/conversations/${id}/title`, 'not json'));
      assert.equal(raw.status, 400);
      assert.deepEqual(raw.body, { ok: false, error: 'invalid json' });
      const bad: Array<Record<string, unknown>> = [{}, { title: '   ' }, { title: 'x'.repeat(61) }, { title: 42 }];
      for (const body of bad) {
        const res = await fx.handle(req(fx, 'POST', `/api/v1/conversations/${id}/title`, body));
        assert.equal(res.status, 400, JSON.stringify(body));
        assert.deepEqual(res.body, { ok: false, error: 'title must be text of 1 to 60 characters' }, JSON.stringify(body));
      }
      const get = await fx.handle(req(fx, 'GET', `/api/v1/conversations/${id}/title`));
      assert.equal(get.status, 405);
      assert.deepEqual(get.body, { ok: false, error: 'method not allowed' });
    } finally {
      fx.cleanup();
    }
  });

  it('RN6: a client without a session gets 401', async () => {
    const fx = makeFixture();
    try {
      const id = doneTask(fx, 'needs a session');
      const res = await fx.handle(req(fx, 'POST', `/api/v1/conversations/${id}/title`, { title: 'X' }, null));
      assert.equal(res.status, 401);
      assert.deepEqual(res.body, { ok: false, error: 'unauthorized' });
    } finally {
      fx.cleanup();
    }
  });
});
