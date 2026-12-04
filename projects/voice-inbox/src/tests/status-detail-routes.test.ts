/**
 * status_detail on the API (WP-10)
 *
 * Tests the `status_detail` field on conversation summaries (list + detail)
 * and task entries, and verifies it is absent from the public share payload.
 */

import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createRouter, type RouteDeps } from '../routes.js';
import { openLedger, upsertTenant, createTask, getTask, transitionTask, listVisibleConversationTasks, mintConversationShare } from '../ledger.js';
import { createSession } from '../identity.js';
import { publishLaneStatuses, _resetLaneStatusesForTest } from '../lane-status.js';
import type { VoiceInboxConfig } from '../config.js';

process.env.VOICE_INBOX_JWT_SECRET = 'vi-test-jwt-secret-status-detail';

interface Fixture {
  dir: string;
  db: ReturnType<typeof openLedger>;
  config: VoiceInboxConfig;
  deps: RouteDeps;
  handle: ReturnType<typeof createRouter>;
  cleanup: () => void;
}

function makeFixture(): Fixture {
  const dir = mkdtempSync(join(tmpdir(), 'voice-inbox-status-detail-'));
  const db = openLedger(join(dir, 'ledger.sqlite'));
  writeFileSync(
    join(dir, 'telegram-topic-names.json'),
    JSON.stringify({
      '-1001234567890': {
        0: { name: 'General', description: '' },
        1040: { name: 'Inbox', description: '' },
        2002: { name: 'Errands', description: '' },
      },
    }),
    'utf8'
  );
  const config: VoiceInboxConfig = {
    port: 8787,
    inboxTopic: '-1001234567890_1040',
    sessionTtlHours: 168,
    pairingTtlMinutes: 10,
    minAudioBytes: 8192,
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
    pushStorageDir: join(dir, 'push-storage'),
  };
  return {
    dir,
    db,
    config,
    deps,
    handle: createRouter(deps),
    cleanup: () => {
      try { db.close(); } catch { /* already closed */ }
      rmSync(dir, { recursive: true, force: true });
    },
  };
}

function seedSession(fx: Fixture, telegramUserId: number, chatId: number, name: string): string {
  const tenant = upsertTenant(fx.db, { telegramUserId, telegramChatId: chatId, displayName: name });
  const { token } = createSession(fx.db, tenant.tenant_id, 168);
  return `Bearer ${token}`;
}

function makeReq(fx: Fixture, method: string, path: string, opts: { auth?: string; json?: unknown } = {}): { method: string; pathname: string; query: URLSearchParams; headers: Record<string, string | string[] | undefined>; body: Buffer; remoteAddress?: string } {
  const url = new URL(path, 'http://127.0.0.1');
  const headers: Record<string, string | string[] | undefined> = {};
  if (opts.auth) headers['authorization'] = opts.auth;
  let body = Buffer.alloc(0);
  if (opts.json !== undefined) {
    body = Buffer.from(JSON.stringify(opts.json), 'utf8');
    headers['content-type'] = 'application/json';
  }
  return {
    method,
    pathname: url.pathname,
    query: url.searchParams,
    headers,
    body,
    remoteAddress: '203.0.113.9',
  };
}

async function handle(fx: Fixture, req: ReturnType<typeof makeReq>) {
  return fx.handle(req);
}

describe('status_detail on the API (WP-10)', () => {
  const TENANT_ID = 't-424242';
  
  it('SR1: a routed task with no lane status -> list row status_detail.kind = handed-off', async () => {
    const fx = makeFixture();
    try {
      const auth = seedSession(fx, 424242, -1001234567890, 'Op');
      const task = createTask(fx.db, TENANT_ID, {
        requestText: 'test routed',
        source: 'text',
      });
      transitionTask(fx.db, TENANT_ID, task.task_id, 'routed', { eventKind: 'task.routed', routedTo: '-1001234567890_2002' });
      const res = await handle(fx, makeReq(fx, 'GET', '/api/v1/conversations', { auth }));
      assert.equal(res.status, 200);
      const rows = (res.body as { conversations: Array<Record<string, unknown>> }).conversations;
      const row = rows.find((r) => r.conversation_id === task.conversation_id);
      assert.ok(row, 'conversation row must exist');
      const sd = row.status_detail;
      assert.ok(sd !== null && typeof sd === 'object', 'status_detail must be present');
      assert.equal((sd as { kind: string }).kind, 'handed-off');
      assert.equal((sd as { text: string }).text, 'Handed off — waiting to start');
      assert.ok(typeof (sd as { since: string }).since === 'string' && (sd as { since: string }).since.length > 0);
    } finally {
      fx.cleanup();
      _resetLaneStatusesForTest();
    }
  });

  it('SR2: publishLaneStatuses waiting-memory -> detail task entry carries that text and since', async () => {
    const fx = makeFixture();
    try {
      const auth = seedSession(fx, 424242, -1001234567890, 'Op');
      const task = createTask(fx.db, TENANT_ID, {
        requestText: 'test running',
        source: 'text',
      });
      transitionTask(fx.db, TENANT_ID, task.task_id, 'running', { eventKind: 'task.progress' });
      const since = new Date('2026-10-22T12:00:00.000Z').toISOString();
      publishLaneStatuses('0_0', new Map([[task.task_id, { kind: 'waiting-memory', since }]]));
      const res = await handle(fx, makeReq(fx, 'GET', `/api/v1/conversations/${task.conversation_id}`, { auth }));
      assert.equal(res.status, 200);
      const conv = (res.body as { conversation: Record<string, unknown> }).conversation;
      const tasks = conv.tasks as Array<Record<string, unknown>>;
      const taskEntry = tasks.find((t) => t.task_id === task.task_id);
      assert.ok(taskEntry, 'task entry must exist');
      const sd = taskEntry.status_detail;
      assert.ok(sd !== null && typeof sd === 'object', 'status_detail must be present');
      assert.equal((sd as { kind: string }).kind, 'waiting-memory');
      assert.equal((sd as { text: string }).text, 'Waiting to start: the computer is short on memory');
      assert.equal((sd as { since: string }).since, since);
    } finally {
      fx.cleanup();
      _resetLaneStatusesForTest();
    }
  });

  it('SR3: done task -> status_detail = null', async () => {
    const fx = makeFixture();
    try {
      const auth = seedSession(fx, 424242, -1001234567890, 'Op');
      const task = createTask(fx.db, TENANT_ID, {
        requestText: 'test done',
        source: 'text',
      });
      transitionTask(fx.db, TENANT_ID, task.task_id, 'running', { eventKind: 'task.progress' });
      transitionTask(fx.db, TENANT_ID, task.task_id, 'done', { eventKind: 'task.completed' });
      const res = await handle(fx, makeReq(fx, 'GET', `/api/v1/conversations/${task.conversation_id}`, { auth }));
      assert.equal(res.status, 200);
      const conv = (res.body as { conversation: Record<string, unknown> }).conversation;
      const tasks = conv.tasks as Array<Record<string, unknown>>;
      const taskEntry = tasks.find((t) => t.task_id === task.task_id);
      assert.ok(taskEntry, 'task entry must exist');
      assert.equal(taskEntry.status_detail, null, 'status_detail must be null for terminal state');
    } finally {
      fx.cleanup();
      _resetLaneStatusesForTest();
    }
  });

  it('SR4: public share payload has no status_detail key anywhere', async () => {
    const fx = makeFixture();
    try {
      const auth = seedSession(fx, 424242, -1001234567890, 'Op');
      const task = createTask(fx.db, TENANT_ID, {
        requestText: 'test share',
        source: 'text',
      });
      transitionTask(fx.db, TENANT_ID, task.task_id, 'running', { eventKind: 'task.progress' });
      const since = new Date('2026-10-22T12:00:00.000Z').toISOString();
      publishLaneStatuses('0_0', new Map([[task.task_id, { kind: 'working', since }]]));
      const { token } = mintConversationShare(fx.db, TENANT_ID, task.conversation_id);
      const res = await handle(fx, makeReq(fx, 'GET', `/api/v1/share/${token}`, {}));
      assert.equal(res.status, 200);
      const body = JSON.stringify(res.body);
      assert.equal(body.includes('status_detail'), false, 'public share must not contain status_detail');
    } finally {
      fx.cleanup();
      _resetLaneStatusesForTest();
    }
  });

  it('conversation summary status_detail matches latest_task_id', async () => {
    const fx = makeFixture();
    try {
      const auth = seedSession(fx, 424242, -1001234567890, 'Op');
      const task1 = createTask(fx.db, TENANT_ID, {
        requestText: 'older task',
        source: 'text',
      });
      transitionTask(fx.db, TENANT_ID, task1.task_id, 'running', { eventKind: 'task.progress' });
      transitionTask(fx.db, TENANT_ID, task1.task_id, 'done', { eventKind: 'task.completed' });
      const task2 = createTask(fx.db, TENANT_ID, {
        requestText: 'newer routed task',
        source: 'text',
        conversationId: task1.conversation_id,
      });
      transitionTask(fx.db, TENANT_ID, task2.task_id, 'routed', { eventKind: 'task.routed', routedTo: '-1001234567890_2002' });
      // task2 is the latest_task_id
      const res = await handle(fx, makeReq(fx, 'GET', '/api/v1/conversations', { auth }));
      assert.equal(res.status, 200);
      const rows = (res.body as { conversations: Array<Record<string, unknown>> }).conversations;
      const row = rows.find((r) => r.conversation_id === task1.conversation_id);
      assert.ok(row);
      const sd = row.status_detail;
      assert.ok(sd !== null && typeof sd === 'object');
      assert.equal((sd as { kind: string }).kind, 'handed-off');
    } finally {
      fx.cleanup();
      _resetLaneStatusesForTest();
    }
  });
});