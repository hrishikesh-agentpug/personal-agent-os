/**
 * WP-G3 (operator decision 2026-11-10): a Glance-answered task is not a turn.
 * It leaves every render/summarize reader and rides the turn it describes as a
 * `glance_lines` entry on the conversation detail. Real temp ledgers; the
 * router cases use the thread-endpoints fixture shape.
 */

import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import * as ledgerModule from '../ledger.js';
import {
  countConversations,
  createTask,
  listConversations,
  listConversationsPage,
  listVisibleConversationTasks,
  mintConversationShare,
  openLedger,
  setConversationViewed,
  summarizeConversationById,
  transitionTask,
  upsertTenant,
} from '../ledger.js';
import { createRouter, type ApiRequest, type RouteDeps } from '../routes.js';
import type { VoiceInboxConfig } from '../config.js';
import { createSession } from '../identity.js';

process.env.VOICE_INBOX_JWT_SECRET = 'vi-test-jwt-secret-glance-lines';

const TENANT = 't-424242';
const BASE = Date.now() - 3 * 60 * 60 * 1000;
const T = (ms: number): string => new Date(BASE + ms).toISOString();

type Row = Record<string, unknown>;
type GlanceLine = { task_id: string; question: string; answer: string; at: string; event_id: number };
type LinesFn = (db: unknown, tenant: string, conv: string, turns: readonly unknown[]) => Map<string, GlanceLine[]>;

function glanceLinesFn(): LinesFn {
  const fn = (ledgerModule as Record<string, unknown>).glanceLinesByTurn;
  assert.equal(typeof fn, 'function', 'ledger.glanceLinesByTurn must be exported');
  return fn as LinesFn;
}

interface Fixture {
  dir: string;
  db: ReturnType<typeof openLedger>;
  deps: RouteDeps;
  handle: ReturnType<typeof createRouter>;
  auth: string;
  cleanup: () => void;
}

function makeFixture(): Fixture {
  const dir = mkdtempSync(join(tmpdir(), 'voice-inbox-glance-lines-'));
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
  const tenant = upsertTenant(db, { telegramUserId: 424242, telegramChatId: -1001234567890, displayName: 'Op' });
  const { token } = createSession(db, tenant.tenant_id, 168);
  return {
    dir,
    db,
    deps,
    handle: createRouter(deps),
    auth: `Bearer ${token}`,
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

function req(fx: Fixture, method: string, path: string, auth: string | null = fx.auth): ApiRequest {
  const url = new URL(path, 'http://127.0.0.1');
  const headers: Record<string, string | string[] | undefined> = {};
  if (auth !== null) headers['authorization'] = auth;
  return { method, pathname: url.pathname, query: url.searchParams, headers, body: Buffer.alloc(0) };
}

interface SeedOpts {
  text: string;
  conv?: string;
  createdMs: number;
  /** 'routed' | 'running' stay live; 'done' completes at doneMs. */
  end: 'routed' | 'running' | 'done';
  doneMs?: number;
  answer?: string;
  glance?: boolean;
  glanceFor?: string;
}

/** Create a task, walk it to its end state through the real gate, then pin the
 *  row and event times (the writers stamp "now"; these tests need an order). */
function seed(fx: Fixture, o: SeedOpts): string {
  const task = createTask(fx.db, TENANT, {
    source: 'text',
    requestText: o.text,
    ...(o.conv ? { conversationId: o.conv } : {}),
  });
  const id = task.task_id;
  transitionTask(fx.db, TENANT, id, 'routed', { eventKind: 'task.routed', routedTo: '-1001234567890_2002' });
  if (o.end !== 'routed') transitionTask(fx.db, TENANT, id, 'running', { eventKind: 'task.progress' });
  if (o.end === 'done') {
    const payload: Record<string, unknown> = { result_chars: 9 };
    if (o.glance) payload.glance = true;
    if (o.glanceFor) payload.glance_for = o.glanceFor;
    transitionTask(fx.db, TENANT, id, 'done', {
      eventKind: 'task.completed',
      eventPayload: payload,
      resultSummary: o.answer ?? `answer to ${o.text}`,
    });
  }
  const doneMs = o.doneMs ?? o.createdMs;
  fx.db
    .prepare('UPDATE tasks SET created_at = ?, updated_at = ? WHERE task_id = ?')
    .run(T(o.createdMs), T(o.end === 'done' ? doneMs : o.createdMs), id);
  const events = fx.db.prepare('SELECT event_id, kind FROM events WHERE task_id = ?').all(id) as Array<{
    event_id: number;
    kind: string;
  }>;
  for (const e of events) {
    fx.db
      .prepare('UPDATE events SET ts = ? WHERE event_id = ?')
      .run(T(e.kind === 'task.completed' ? doneMs : o.createdMs), e.event_id);
  }
  return id;
}

describe('WP-G3 L1: a Glance-answered task is not a turn, anywhere', () => {
  it('leaves the visible list, the row summary, the count and the search', () => {
    const fx = makeFixture();
    try {
      const a = seed(fx, { text: 'where is the scan', createdMs: 0, end: 'done', doneMs: 1000, answer: 'The scan is in Drive.' });
      const g = seed(fx, {
        text: 'zebraquestion status',
        conv: a,
        createdMs: 2000,
        end: 'done',
        doneMs: 3000,
        answer: 'Old status.',
        glance: true,
      });
      assert.deepEqual(listVisibleConversationTasks(fx.db, TENANT, a).map((t) => t.task_id), [a]);
      const row = listConversations(fx.db, TENANT).find((r) => r.conversation_id === a);
      assert.ok(row);
      assert.equal(row.task_count, 1);
      assert.notEqual(row.latest_request_text, 'zebraquestion status');
      assert.equal(row.result_summary, 'The scan is in Drive.');
      assert.equal(countConversations(fx.db, TENANT, 'zebraquestion'), 0);
      assert.deepEqual(listConversationsPage(fx.db, TENANT, { q: 'zebraquestion' }), []);
      assert.ok(g);
    } finally {
      fx.cleanup();
    }
  });
});

describe('WP-G3 L2: glance_for wins', () => {
  it('attaches to the named turn only', () => {
    const fx = makeFixture();
    try {
      const r = seed(fx, { text: 'long job', createdMs: 0, end: 'running' });
      const q = seed(fx, { text: 'queued job', conv: r, createdMs: 1000, end: 'routed' });
      const g = seed(fx, {
        text: '  how is it going  ',
        conv: r,
        createdMs: 2000,
        end: 'done',
        doneMs: 2500,
        answer: 'Still going.',
        glance: true,
        glanceFor: q,
      });
      const turns = listVisibleConversationTasks(fx.db, TENANT, r);
      const map = glanceLinesFn()(fx.db, TENANT, r, turns);
      const got = map.get(q) ?? [];
      assert.equal(typeof got[0]?.event_id, 'number', 'each line carries its completion event id (turn parts order)');
      assert.deepEqual(got.map(({ event_id: _e, ...rest }) => rest), [{ task_id: g, question: 'how is it going', answer: 'Still going.', at: T(2500) }]);
      assert.equal(map.has(r), false);
    } finally {
      fx.cleanup();
    }
  });
});

describe('WP-G3 L3: old rows attach on read', () => {
  it('(a) the turn running at answer time', () => {
    const fx = makeFixture();
    try {
      const r = seed(fx, { text: 'job', createdMs: 0, end: 'running' });
      const g = seed(fx, { text: 'status?', conv: r, createdMs: 1000, end: 'done', doneMs: 2000, glance: true });
      const map = glanceLinesFn()(fx.db, TENANT, r, listVisibleConversationTasks(fx.db, TENANT, r));
      assert.deepEqual(map.get(r)?.map((l) => l.task_id), [g]);
    } finally {
      fx.cleanup();
    }
  });

  it('(b) an ended turn, newer turn created after the answer: the ended one', () => {
    const fx = makeFixture();
    try {
      const r = seed(fx, { text: 'job', createdMs: 0, end: 'done', doneMs: 1000 });
      const g = seed(fx, { text: 'status?', conv: r, createdMs: 1500, end: 'done', doneMs: 2000, glance: true });
      const s = seed(fx, { text: 'next job', conv: r, createdMs: 3000, end: 'running' });
      const map = glanceLinesFn()(fx.db, TENANT, r, listVisibleConversationTasks(fx.db, TENANT, r));
      assert.deepEqual(map.get(r)?.map((l) => l.task_id), [g]);
      assert.equal(map.has(s), false);
    } finally {
      fx.cleanup();
    }
  });

  it('(c) two turns live at answer time: the newer one', () => {
    const fx = makeFixture();
    try {
      const r = seed(fx, { text: 'job', createdMs: 0, end: 'running' });
      const q = seed(fx, { text: 'second job', conv: r, createdMs: 500, end: 'routed' });
      const g = seed(fx, { text: 'status?', conv: r, createdMs: 1000, end: 'done', doneMs: 2000, glance: true });
      const map = glanceLinesFn()(fx.db, TENANT, r, listVisibleConversationTasks(fx.db, TENANT, r));
      assert.deepEqual(map.get(q)?.map((l) => l.task_id), [g]);
      assert.equal(map.has(r), false);
    } finally {
      fx.cleanup();
    }
  });
});

describe('WP-G3 L4: conversation detail payload', () => {
  it('excludes the Glance task and carries glance_lines', async () => {
    const fx = makeFixture();
    try {
      const r = seed(fx, { text: 'job', createdMs: 0, end: 'running' });
      const q = seed(fx, { text: 'second', conv: r, createdMs: 500, end: 'routed' });
      const g = seed(fx, {
        text: 'status?',
        conv: r,
        createdMs: 1000,
        end: 'done',
        doneMs: 2000,
        answer: 'Going fine.',
        glance: true,
        glanceFor: q,
      });
      const res = await fx.handle(req(fx, 'GET', `/api/v1/conversations/${r}`));
      assert.equal(res.status, 200);
      const tasks = (res.body as { conversation: { tasks: Row[] } }).conversation.tasks;
      assert.deepEqual(tasks.map((t) => t.task_id), [r, q]);
      const target = tasks.find((t) => t.task_id === q) as Row;
      const lines = target.glance_lines as Row[];
      assert.equal(lines.length, 1);
      assert.deepEqual(Object.keys(lines[0]).sort(), ['answer', 'at', 'question', 'task_id']);
      assert.equal(lines[0].task_id, g);
      assert.deepEqual((tasks.find((t) => t.task_id === r) as Row).glance_lines, []);
    } finally {
      fx.cleanup();
    }
  });
});

describe('WP-G3 L5: share', () => {
  it('drops the Glance task and adds no glance_lines', async () => {
    const fx = makeFixture();
    try {
      const r = seed(fx, { text: 'job', createdMs: 0, end: 'done', doneMs: 1000 });
      const g = seed(fx, { text: 'status?', conv: r, createdMs: 1500, end: 'done', doneMs: 2000, glance: true });
      const share = mintConversationShare(fx.db, TENANT, r);
      const res = await fx.handle(req(fx, 'GET', `/api/v1/share/${share.token}`, null));
      assert.equal(res.status, 200);
      const turns = (res.body as { conversation: { turns: Row[] } }).conversation.turns;
      assert.deepEqual(turns.map((t) => t.task_id), [r]);
      assert.ok(turns.every((t) => !('glance_lines' in t)));
      assert.ok(g);
    } finally {
      fx.cleanup();
    }
  });
});

describe('WP-G3 L6: the real answer reads Ready, not Viewed (U1)', () => {
  it('a Glance answer between does not make the later answer Viewed', () => {
    const fx = makeFixture();
    try {
      const r = seed(fx, { text: 'long job', createdMs: 0, end: 'running' });
      seed(fx, { text: 'status?', conv: r, createdMs: 1000, end: 'done', doneMs: 2000, glance: true });
      setConversationViewed(fx.db, TENANT, r, { now: new Date(BASE + 3000), at: T(3000) });
      transitionTask(fx.db, TENANT, r, 'done', { eventKind: 'task.completed', resultSummary: 'All done.' });
      fx.db.prepare('UPDATE tasks SET updated_at = ? WHERE task_id = ?').run(T(4000), r);
      fx.db
        .prepare("UPDATE events SET ts = ? WHERE task_id = ? AND kind = 'task.completed'")
        .run(T(4000), r);
      const summary = summarizeConversationById(fx.db, TENANT, r);
      assert.equal(summary?.status, 'ready');
    } finally {
      fx.cleanup();
    }
  });
});

describe('WP-G3 L8: the two Glance predicates agree on JSON true only', () => {
  it('{"glance":1} stays a visible turn with no line; {"glance":true} is hidden with a line', () => {
    const fx = makeFixture();
    try {
      const r = seed(fx, { text: 'job', createdMs: 0, end: 'running' });
      const num = seed(fx, { text: 'numeric flag', conv: r, createdMs: 1000, end: 'done', doneMs: 2000, glance: true });
      const real = seed(fx, { text: 'real glance', conv: r, createdMs: 3000, end: 'done', doneMs: 4000, glance: true });
      fx.db
        .prepare("UPDATE events SET payload_json = '{\"glance\":1}' WHERE task_id = ? AND kind = 'task.completed'")
        .run(num);
      const turns = listVisibleConversationTasks(fx.db, TENANT, r);
      assert.deepEqual(turns.map((t) => t.task_id), [r, num]);
      const map = glanceLinesFn()(fx.db, TENANT, r, turns);
      const ids = [...map.values()].flat().map((l) => l.task_id);
      assert.deepEqual(ids, [real]);
    } finally {
      fx.cleanup();
    }
  });
});

describe('WP-G3 L7: the side-session endpoint is gone', () => {
  it('GET /conversations/:id/glance is a 404', async () => {
    const fx = makeFixture();
    try {
      const r = seed(fx, { text: 'job', createdMs: 0, end: 'done', doneMs: 1000 });
      const res = await fx.handle(req(fx, 'GET', `/api/v1/conversations/${r}/glance`));
      assert.equal(res.status, 404);
    } finally {
      fx.cleanup();
    }
  });
});
