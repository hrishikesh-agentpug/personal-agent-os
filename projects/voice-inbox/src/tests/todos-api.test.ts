/**
 * To-dos REST endpoints (schema v27, 2026-11-25) through the socket-free
 * router against a real ledger in a temp dir.
 */

import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import Database from 'better-sqlite3';
import {
  LEDGER_SCHEMA_SQL,
  LEDGER_SCHEMA_VERSION,
  openLedger,
  upsertTenant,
} from '../ledger.js';
import { createRouter, type ApiRequest, type RouteDeps } from '../routes.js';
import type { VoiceInboxConfig } from '../config.js';
import { createSession } from '../identity.js';
import { TODO_MAX, TODO_TEXT_MAX, type TodoItem } from '../todos.js';

process.env.VOICE_INBOX_JWT_SECRET = 'vi-test-jwt-secret-todos-api';

interface Fixture {
  dir: string;
  db: ReturnType<typeof openLedger>;
  handle: ReturnType<typeof createRouter>;
  opTenantId: string;
  memberTenantId: string;
  opAuth: string;
  memberAuth: string;
  cleanup: () => void;
}

function makeFixture(): Fixture {
  const dir = mkdtempSync(join(tmpdir(), 'voice-inbox-todos-api-'));
  const db = openLedger(join(dir, 'ledger.sqlite'));
  const config: VoiceInboxConfig = {
    port: 8787,
    inboxTopic: '0_0',
    sessionTtlHours: 168,
    pairingTtlMinutes: 10,
  };
  const deps: RouteDeps = {
    db,
    config,
    repoRoot: '/repo',
    pairingCodesPath: join(dir, 'pairing-codes.json'),
    routeQueuePath: join(dir, 'route-queue.jsonl'),
    topicNamesPath: join(dir, 'telegram-topic-names.json'),
    answersDir: join(dir, 'answers'),
    filesDir: join(dir, 'files'),
  };
  const op = upsertTenant(db, {
    telegramUserId: 1001,
    telegramChatId: 1001,
    displayName: 'Operator',
  });
  const member = upsertTenant(db, {
    telegramUserId: 2002,
    telegramChatId: 2002,
    displayName: 'Member',
  });
  // upsertTenant cannot set role — stamp it directly (schema default is 'operator').
  db.prepare(`UPDATE tenants SET role = 'member' WHERE tenant_id = ?`).run(member.tenant_id);
  const opTok = createSession(db, op.tenant_id, 168).token;
  const memberTok = createSession(db, member.tenant_id, 168).token;
  return {
    dir,
    db,
    handle: createRouter(deps),
    opTenantId: op.tenant_id,
    memberTenantId: member.tenant_id,
    opAuth: `Bearer ${opTok}`,
    memberAuth: `Bearer ${memberTok}`,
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

function req(
  method: string,
  path: string,
  body?: unknown,
  auth: string | null = null,
): ApiRequest {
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

describe('todos API (/api/v1/todos, schema v27)', () => {
  it('T1: requires Bearer authentication (401 without token)', async () => {
    const fx = makeFixture();
    try {
      for (const [m, p, b] of [
        ['GET', '/api/v1/todos', undefined],
        ['POST', '/api/v1/todos', { text: 'x' }],
        ['POST', '/api/v1/todos/clear-done', undefined],
        ['PATCH', '/api/v1/todos/td-000000000000', { done: true }],
        ['DELETE', '/api/v1/todos/td-000000000000', undefined],
      ] as const) {
        const res = await fx.handle(req(m, p, b, null));
        assert.equal(res.status, 401, `${m} ${p} should return 401 without Bearer`);
      }
    } finally {
      fx.cleanup();
    }
  });

  it('T2: create -> list round-trip trims text, mints td- id, preserves oldest-first order', async () => {
    const fx = makeFixture();
    try {
      const r1 = await fx.handle(req('POST', '/api/v1/todos', { text: '  First task  ' }, fx.opAuth));
      assert.equal(r1.status, 200);
      const t1 = (r1.body as { ok: boolean; todo: TodoItem }).todo;
      assert.match(t1.id, /^td-[0-9a-f]{12}$/);
      assert.equal(t1.text, 'First task');
      assert.equal(t1.done, false);
      assert.ok(t1.createdAt.endsWith('Z') && t1.updatedAt.endsWith('Z'));

      const r2 = await fx.handle(req('POST', '/api/v1/todos', { text: 'Second task' }, fx.opAuth));
      assert.equal(r2.status, 200);
      const t2 = (r2.body as { ok: boolean; todo: TodoItem }).todo;

      const listRes = await fx.handle(req('GET', '/api/v1/todos', undefined, fx.opAuth));
      assert.equal(listRes.status, 200);
      const todos = (listRes.body as { ok: boolean; todos: TodoItem[] }).todos;
      assert.deepEqual(todos.map((t) => t.id), [t1.id, t2.id]);
      assert.deepEqual(todos.map((t) => t.text), ['First task', 'Second task']);
    } finally {
      fx.cleanup();
    }
  });

  it('T3: validation rejects empty, whitespace, non-string, and >500-char texts with 400; allows 500', async () => {
    const fx = makeFixture();
    try {
      for (const bad of [{ text: '' }, { text: '   \n\t  ' }, { text: 'a'.repeat(TODO_TEXT_MAX + 1) }, { text: 42 }, {}]) {
        const res = await fx.handle(req('POST', '/api/v1/todos', bad, fx.opAuth));
        assert.equal(res.status, 400, `expected 400 for ${JSON.stringify(bad).slice(0, 40)}`);
      }
      const ok500 = await fx.handle(req('POST', '/api/v1/todos', { text: 'x'.repeat(TODO_TEXT_MAX) }, fx.opAuth));
      assert.equal(ok500.status, 200);
    } finally {
      fx.cleanup();
    }
  });

  it('T4: PATCH toggles done and updates text; unknown id answers 404; invalid patch answers 400', async () => {
    const fx = makeFixture();
    try {
      const created = (await fx.handle(req('POST', '/api/v1/todos', { text: 'Original' }, fx.opAuth))).body as { todo: TodoItem };
      const id = created.todo.id;

      const pDone = await fx.handle(req('PATCH', `/api/v1/todos/${id}`, { done: true }, fx.opAuth));
      assert.equal(pDone.status, 200);
      assert.equal((pDone.body as { todo: TodoItem }).todo.done, true);

      const pText = await fx.handle(req('PATCH', `/api/v1/todos/${id}`, { text: '  Edited  ', done: false }, fx.opAuth));
      assert.equal(pText.status, 200);
      const updated = (pText.body as { todo: TodoItem }).todo;
      assert.equal(updated.text, 'Edited');
      assert.equal(updated.done, false);

      assert.equal((await fx.handle(req('PATCH', `/api/v1/todos/${id}`, { done: 'yes' }, fx.opAuth))).status, 400);
      assert.equal((await fx.handle(req('PATCH', `/api/v1/todos/${id}`, { text: '   ' }, fx.opAuth))).status, 400);
      assert.equal((await fx.handle(req('PATCH', `/api/v1/todos/${id}`, {}, fx.opAuth))).status, 400);
      assert.equal((await fx.handle(req('PATCH', '/api/v1/todos/td-000000000000', { done: true }, fx.opAuth))).status, 404);
      assert.equal((await fx.handle(req('DELETE', '/api/v1/todos/td-000000000000', undefined, fx.opAuth))).status, 404);
    } finally {
      fx.cleanup();
    }
  });

  it('T5: clear-done removes only completed items and DELETE removes single item', async () => {
    const fx = makeFixture();
    try {
      const a = ((await fx.handle(req('POST', '/api/v1/todos', { text: 'Keep' }, fx.opAuth))).body as { todo: TodoItem }).todo;
      const b = ((await fx.handle(req('POST', '/api/v1/todos', { text: 'Done 1' }, fx.opAuth))).body as { todo: TodoItem }).todo;
      const c = ((await fx.handle(req('POST', '/api/v1/todos', { text: 'Done 2' }, fx.opAuth))).body as { todo: TodoItem }).todo;
      await fx.handle(req('PATCH', `/api/v1/todos/${b.id}`, { done: true }, fx.opAuth));
      await fx.handle(req('PATCH', `/api/v1/todos/${c.id}`, { done: true }, fx.opAuth));

      const clearRes = await fx.handle(req('POST', '/api/v1/todos/clear-done', undefined, fx.opAuth));
      assert.equal(clearRes.status, 200);
      assert.equal((clearRes.body as { ok: boolean; removed: number }).removed, 2);

      const listAfterClear = (await fx.handle(req('GET', '/api/v1/todos', undefined, fx.opAuth))).body as { todos: TodoItem[] };
      assert.deepEqual(listAfterClear.todos.map((t) => t.id), [a.id]);

      const delRes = await fx.handle(req('DELETE', `/api/v1/todos/${a.id}`, undefined, fx.opAuth));
      assert.equal(delRes.status, 200);
      const listAfterDel = (await fx.handle(req('GET', '/api/v1/todos', undefined, fx.opAuth))).body as { todos: TodoItem[] };
      assert.equal(listAfterDel.todos.length, 0);
    } finally {
      fx.cleanup();
    }
  });

  it('T6: tenant isolation — member sees only own todos and gets 404 on operator todo ids', async () => {
    const fx = makeFixture();
    try {
      const opTodo = ((await fx.handle(req('POST', '/api/v1/todos', { text: 'Operator secret todo' }, fx.opAuth))).body as { todo: TodoItem }).todo;
      await fx.handle(req('PATCH', `/api/v1/todos/${opTodo.id}`, { done: true }, fx.opAuth));
      const memTodo = ((await fx.handle(req('POST', '/api/v1/todos', { text: 'Member personal todo' }, fx.memberAuth))).body as { todo: TodoItem }).todo;

      const memList = (await fx.handle(req('GET', '/api/v1/todos', undefined, fx.memberAuth))).body as { todos: TodoItem[] };
      assert.deepEqual(memList.todos.map((t) => t.id), [memTodo.id]);

      const opList = (await fx.handle(req('GET', '/api/v1/todos', undefined, fx.opAuth))).body as { todos: TodoItem[] };
      assert.deepEqual(opList.todos.map((t) => t.id), [opTodo.id]);

      const crossPatch = await fx.handle(req('PATCH', `/api/v1/todos/${opTodo.id}`, { done: false }, fx.memberAuth));
      assert.equal(crossPatch.status, 404);
      const crossDelete = await fx.handle(req('DELETE', `/api/v1/todos/${opTodo.id}`, undefined, fx.memberAuth));
      assert.equal(crossDelete.status, 404);

      // Member clear-done must not delete operator's done item
      await fx.handle(req('POST', '/api/v1/todos/clear-done', undefined, fx.memberAuth));
      const opListAfter = (await fx.handle(req('GET', '/api/v1/todos', undefined, fx.opAuth))).body as { todos: TodoItem[] };
      assert.deepEqual(opListAfter.todos.map((t) => t.id), [opTodo.id]);
    } finally {
      fx.cleanup();
    }
  });

  it('T7: enforces 200-cap by evicting the oldest items when 202 are inserted', async () => {
    const fx = makeFixture();
    try {
      for (let i = 1; i <= TODO_MAX + 2; i++) {
        const res = await fx.handle(req('POST', '/api/v1/todos', { text: `item-${i}` }, fx.opAuth));
        assert.equal(res.status, 200);
      }
      const listRes = await fx.handle(req('GET', '/api/v1/todos', undefined, fx.opAuth));
      assert.equal(listRes.status, 200);
      const todos = (listRes.body as { todos: TodoItem[] }).todos;
      assert.equal(todos.length, TODO_MAX);
      assert.equal(todos[0]?.text, 'item-3');
      assert.equal(todos[todos.length - 1]?.text, 'item-202');
    } finally {
      fx.cleanup();
    }
  });

  it('T8: wrong method answers 405 method not allowed and unknown deeper subpath answers 404', async () => {
    const fx = makeFixture();
    try {
      for (const [m, p] of [
        ['DELETE', '/api/v1/todos'],
        ['PUT', '/api/v1/todos'],
        ['GET', '/api/v1/todos/clear-done'],
        ['GET', '/api/v1/todos/td-1234567890ab'],
        ['POST', '/api/v1/todos/td-1234567890ab'],
      ] as const) {
        const res = await fx.handle(req(m, p, undefined, fx.opAuth));
        assert.equal(res.status, 405, `${m} ${p} should return 405`);
        assert.equal((res.body as { error: string }).error, 'method not allowed');
      }
      const deep = await fx.handle(req('GET', '/api/v1/todos/a/b', undefined, fx.opAuth));
      assert.equal(deep.status, 404);
    } finally {
      fx.cleanup();
    }
  });

  it('T9: ledger v27 migration creates todos table + todos_tenant index on a v26 database idempotently', () => {
    const dir = mkdtempSync(join(tmpdir(), 'voice-inbox-todos-v27-'));
    const dbPath = join(dir, 'ledger.sqlite');
    const pre = new Database(dbPath);
    try {
      pre.exec(LEDGER_SCHEMA_SQL);
      pre.exec('DROP INDEX IF EXISTS todos_tenant; DROP TABLE IF EXISTS todos;');
      pre.pragma('user_version = 26');
    } finally {
      pre.close();
    }
    const db = openLedger(dbPath);
    try {
      assert.equal(db.pragma('user_version', { simple: true }), LEDGER_SCHEMA_VERSION);
      assert.ok(LEDGER_SCHEMA_VERSION >= 27);
      const cols = (db.pragma('table_info(todos)') as Array<{ name: string }>).map((c) => c.name);
      assert.deepEqual(cols, ['id', 'tenant_id', 'text', 'done', 'created_at', 'updated_at']);
      const idx = db
        .prepare("SELECT name FROM sqlite_master WHERE type = 'index' AND name = 'todos_tenant'")
        .all();
      assert.equal(idx.length, 1);
    } finally {
      db.close();
    }
    const reopened = openLedger(dbPath);
    try {
      assert.equal(reopened.pragma('user_version', { simple: true }), LEDGER_SCHEMA_VERSION);
    } finally {
      reopened.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
