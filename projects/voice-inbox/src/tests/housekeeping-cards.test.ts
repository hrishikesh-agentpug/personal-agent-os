/**
 * Housekeeping cards (2026-10-15): a `source='skill'` task whose skill is in
 * HOUSEKEEPING_CARD_SKILLS, that is `done` and has NO input_requests row, is a
 * system housekeeping card. It is hidden on every conversation-level READ (one
 * derived predicate, no schema change, nothing deleted) and is invisible to a
 * thread's summary, count and search. These E2E cases drive the real router
 * over a real temp ledger; the cards are seeded by raw INSERT because
 * task_complete.py --create is their only production writer.
 */

import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  HOUSEKEEPING_CARD_PREFIXES,
  HOUSEKEEPING_CARD_SKILLS,
  countConversations,
  createTask,
  listConversations,
  listConversationsPage,
  listRecentConversations,
  mintConversationShare,
  openLedger,
  summarizeConversationById,
  transitionTask,
  upsertTenant,
} from '../ledger.js';
import { createRouter, type ApiRequest, type ApiResponse, type RouteDeps } from '../routes.js';
import type { VoiceInboxConfig } from '../config.js';
import { createSession } from '../identity.js';

process.env.VOICE_INBOX_JWT_SECRET = 'vi-test-jwt-secret-housekeeping-cards';

const TENANT = 't-424242';
const TOPIC = '-1001234567890_2002';
type Row = Record<string, unknown>;

interface Fixture {
  dir: string;
  db: ReturnType<typeof openLedger>;
  handle: ReturnType<typeof createRouter>;
  auth: string;
  cleanup: () => void;
}

function makeFixture(): Fixture {
  const dir = mkdtempSync(join(tmpdir(), 'voice-inbox-housekeeping-'));
  const db = openLedger(join(dir, 'ledger.sqlite'));
  writeFileSync(join(dir, 'telegram-topic-names.json'), JSON.stringify({}), 'utf8');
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
  upsertTenant(db, { telegramUserId: 424242, telegramChatId: -1001234567890, displayName: 'Op' });
  const { token } = createSession(db, TENANT, 168);
  return {
    dir,
    db,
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

function req(fx: Fixture, path: string, auth: string | null = fx.auth): ApiRequest {
  const url = new URL(path, 'http://127.0.0.1');
  const headers: Record<string, string | string[] | undefined> = {};
  if (auth !== null) headers['authorization'] = auth;
  return { method: 'GET', pathname: url.pathname, query: url.searchParams, headers, body: Buffer.alloc(0) };
}

function sleepMs(ms: number): void {
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
}

function doneTask(fx: Fixture, text: string, conversationId?: string): string {
  const task = createTask(fx.db, TENANT, { source: 'text', requestText: text, ...(conversationId ? { conversationId } : {}) });
  transitionTask(fx.db, TENANT, task.task_id, 'routed', { eventKind: 'task.routed', routedTo: TOPIC });
  transitionTask(fx.db, TENANT, task.task_id, 'running', { eventKind: 'task.progress' });
  transitionTask(fx.db, TENANT, task.task_id, 'done', { eventKind: 'task.completed', resultSummary: `answer to ${text}` });
  return task.task_id;
}

let seq = 0x100;
/** Seed a skill row (createTask keeps voice|text only). `conversationId`
 *  defaults to the card's own id (standalone). */
function skillCard(
  fx: Fixture,
  skill: string,
  state: string,
  text: string,
  conversationId?: string
): string {
  const id = `vi-${(seq++).toString(16).padStart(12, '0')}`;
  const ts = new Date().toISOString();
  fx.db
    .prepare(
      `INSERT INTO tasks (task_id, tenant_id, source, request_text, result_summary, state, skill, created_at, updated_at, conversation_id)
       VALUES (?, ?, 'skill', ?, ?, ?, ?, ?, ?, ?)`
    )
    .run(id, TENANT, text, `result of ${text}`, state, skill, ts, ts, conversationId ?? id);
  return id;
}

function addAsk(fx: Fixture, taskId: string, status: 'pending' | 'answered'): void {
  fx.db
    .prepare(
      `INSERT INTO input_requests (request_id, task_id, tenant_id, kind, prompt, params_json, status, created_at)
       VALUES (?, ?, ?, 'confirm', 'Proceed?', '{}', ?, ?)`
    )
    .run(`ir-${(seq++).toString(16).padStart(12, '0')}`, taskId, TENANT, status, new Date().toISOString());
}

const rows = (res: ApiResponse): Row[] => (res.body as { conversations: Row[] }).conversations;
const total = (res: ApiResponse): number => (res.body as { total: number }).total;
const ids = (list: Row[]): unknown[] => list.map((r) => r.conversation_id);

/** Every conversation-level read, as `[label, conversation ids, total|null]`. */
async function allReads(fx: Fixture, q: string): Promise<Array<[string, unknown[], number | null]>> {
  const list = await fx.handle(req(fx, '/api/v1/conversations'));
  const recent = await fx.handle(req(fx, '/api/v1/conversations?view=recent'));
  const search = await fx.handle(req(fx, `/api/v1/conversations?q=${encodeURIComponent(q)}`));
  const page = listConversationsPage(fx.db, TENANT, { limit: 50 });
  const direct = listConversations(fx.db, TENANT, { limit: 50 });
  const recentDirect = listRecentConversations(fx.db, TENANT);
  return [
    ['list', ids(rows(list)), total(list)],
    ['recent', ids(rows(recent)), total(recent)],
    ['search', ids(rows(search)), total(search)],
    ['page', page.map((r) => r.conversation_id), countConversations(fx.db, TENANT)],
    ['page-q', listConversationsPage(fx.db, TENANT, { q }).map((r) => r.conversation_id), countConversations(fx.db, TENANT, q)],
    ['listConversations', direct.map((r) => r.conversation_id), null],
    ['listRecent', recentDirect.map((r) => r.conversation_id), null],
  ];
}

describe('housekeeping cards are hidden on every conversation read', () => {
  it('the predicate constant names exactly the three housekeeping skills', () => {
    assert.deepEqual([...HOUSEKEEPING_CARD_SKILLS], ['pa-delivery', 'lane-progress-watch', 'pa-lane-adoption']);
  });

  it('the skill+prefix map names exactly the watchdog legacy prefixes', () => {
    assert.deepEqual(HOUSEKEEPING_CARD_PREFIXES, { 'attention-card': 'Lane ' });
  });

  it('a standalone done attention-card "Lane launch failed · router-cost" card is absent everywhere, yet present via a direct task fetch', async () => {
    const fx = makeFixture();
    try {
      const real = doneTask(fx, 'a real operator question');
      const card = skillCard(fx, 'attention-card', 'done', 'Lane launch failed · router-cost');
      for (const [label, conv, n] of await allReads(fx, 'Lane launch failed')) {
        assert.equal(conv.includes(card), false, `${label} must not list the card`);
        if (label !== 'search' && label !== 'page-q') {
          assert.deepEqual(conv, [real], `${label} lists only the real thread`);
        } else {
          assert.deepEqual(conv, [], `${label}: the card's own text finds nothing`);
        }
        if (n !== null) assert.equal(n, label === 'search' || label === 'page-q' ? 0 : 1, `${label} total`);
      }
      assert.equal(summarizeConversationById(fx.db, TENANT, card), undefined);
      const direct = await fx.handle(req(fx, `/api/v1/tasks/${card}`));
      assert.equal(direct.status, 200, 'hide is not delete: GET task still answers');
      assert.equal(((direct.body as { task: Row }).task).state, 'done');
      assert.equal((fx.db.prepare('SELECT COUNT(*) AS n FROM tasks WHERE task_id = ?').get(card) as { n: number }).n, 1);
    } finally {
      fx.cleanup();
    }
  });

  it('a done attention-card "One tap needed on the computer" page STAYS visible everywhere', async () => {
    const fx = makeFixture();
    try {
      const real = doneTask(fx, 'a real operator question');
      const page = skillCard(fx, 'attention-card', 'done', 'One tap needed on the computer');
      for (const [label, conv, n] of await allReads(fx, 'One tap needed')) {
        assert.ok(conv.includes(page), `${label} keeps the legitimate attention-card`);
        // q-filtered totals: 'One tap needed' matches only the card, so
        // search/page-q total 1 while the q-independent reads total 2 — the
        // committed flat 2 was never green (the production half of this pair
        // sat uncommitted when the sweep landed the tests; the search label
        // asserted a value unreachable under countConversations' own
        // q-filtering). Orchestrator correction 2026-11-11 while landing the
        // counterpart-repaired production half.
        if (n !== null) assert.equal(n, label === 'search' || label === 'page-q' ? 1 : 2, `${label} total counts the page`);
      }
      assert.notEqual(summarizeConversationById(fx.db, TENANT, page), undefined, 'the page is summarizable');
      assert.equal((await fx.handle(req(fx, `/api/v1/tasks/${page}`))).status, 200);
      assert.equal((await fx.handle(req(fx, `/api/v1/conversations/${page}`))).status, 200);
    } finally {
      fx.cleanup();
    }
  });

  it('a standalone pa-delivery done card is absent everywhere, yet present via a direct task fetch', async () => {
    const fx = makeFixture();
    try {
      const real = doneTask(fx, 'a real operator question');
      const card = skillCard(fx, 'pa-delivery', 'done', 'Worker missing, re-dispatching task: vi-abc');
      for (const [label, conv, n] of await allReads(fx, 'Worker missing')) {
        assert.equal(conv.includes(card), false, `${label} must not list the card`);
        if (label !== 'search' && label !== 'page-q') {
          assert.deepEqual(conv, [real], `${label} lists only the real thread`);
        } else {
          assert.deepEqual(conv, [], `${label}: the card's own text finds nothing`);
        }
        if (n !== null) assert.equal(n, label === 'search' || label === 'page-q' ? 0 : 1, `${label} total`);
      }
      assert.equal(summarizeConversationById(fx.db, TENANT, card), undefined);
      const direct = await fx.handle(req(fx, `/api/v1/tasks/${card}`));
      assert.equal(direct.status, 200, 'hide is not delete: GET task still answers');
      assert.equal(((direct.body as { task: Row }).task).state, 'done');
      assert.equal((fx.db.prepare('SELECT COUNT(*) AS n FROM tasks WHERE task_id = ?').get(card) as { n: number }).n, 1);
    } finally {
      fx.cleanup();
    }
  });

  it('a standalone pa-lane-adoption done card is absent everywhere, yet present via a direct task fetch', async () => {
    const fx = makeFixture();
    try {
      const real = doneTask(fx, 'a real operator question');
      const card = skillCard(fx, 'pa-lane-adoption', 'done', 'A background job has no conversation to report into');
      for (const [label, conv, n] of await allReads(fx, 'no conversation to report into')) {
        assert.equal(conv.includes(card), false, `${label} must not list the card`);
        if (label !== 'search' && label !== 'page-q') {
          assert.deepEqual(conv, [real], `${label} lists only the real thread`);
        } else {
          assert.deepEqual(conv, [], `${label}: the card's own text finds nothing`);
        }
        if (n !== null) assert.equal(n, label === 'search' || label === 'page-q' ? 0 : 1, `${label} total`);
      }
      assert.equal(summarizeConversationById(fx.db, TENANT, card), undefined);
      const direct = await fx.handle(req(fx, `/api/v1/tasks/${card}`));
      assert.equal(direct.status, 200, 'hide is not delete: GET task still answers');
      assert.equal(((direct.body as { task: Row }).task).state, 'done');
      assert.equal((fx.db.prepare('SELECT COUNT(*) AS n FROM tasks WHERE task_id = ?').get(card) as { n: number }).n, 1);
    } finally {
      fx.cleanup();
    }
  });

  it('a card inside a real operator thread changes nothing about the thread', async () => {
    const fx = makeFixture();
    try {
      const root = doneTask(fx, 'plan my week');
      const twin = doneTask(fx, 'plan my week');
      const snapshot = async (): Promise<Row[]> => {
        const out: Row[] = [];
        out.push(...rows(await fx.handle(req(fx, '/api/v1/conversations'))));
        out.push(...rows(await fx.handle(req(fx, '/api/v1/conversations?view=recent'))));
        out.push(...listConversationsPage(fx.db, TENANT, { limit: 50 }) as unknown as Row[]);
        out.push(...listRecentConversations(fx.db, TENANT) as unknown as Row[]);
        const d = await fx.handle(req(fx, `/api/v1/conversations/${root}`));
        out.push((d.body as { conversation: Row }).conversation);
        return out;
      };
      const before = await snapshot();
      const totalBefore = total(await fx.handle(req(fx, '/api/v1/conversations')));
      sleepMs(10);
      const card = skillCard(fx, 'pa-delivery', 'done', 'Worker missing, re-dispatching task: vi-xyz', root);
      sleepMs(10);
      const after = await snapshot();
      assert.deepEqual(after, before, 'every summary field is byte-identical with the card present');
      assert.equal(total(await fx.handle(req(fx, '/api/v1/conversations'))), totalBefore);
      const detail = (await fx.handle(req(fx, `/api/v1/conversations/${root}`))).body as { conversation: { tasks: Row[]; task_count: number; latest_task_id: string } };
      assert.equal(detail.conversation.task_count, 1);
      assert.equal(detail.conversation.latest_task_id, root);
      assert.deepEqual(detail.conversation.tasks.map((t) => t.task_id), [root]);
      const sum = summarizeConversationById(fx.db, TENANT, root)!;
      const twinSum = summarizeConversationById(fx.db, TENANT, twin)!;
      for (const key of ['task_count', 'status', 'status_rank', 'band', 'failed_unresolved', 'queued_count'] as const) {
        assert.equal(sum[key], twinSum[key], `${key} matches the card-free twin`);
      }
      // The public share view hides it too.
      const share = mintConversationShare(fx.db, TENANT, root);
      const shared = await fx.handle(req(fx, `/api/v1/share/${share.token}`, null));
      assert.equal(shared.status, 200);
      const turns = (shared.body as { conversation: { turns: Row[] } }).conversation.turns;
      assert.deepEqual(turns.map((t) => t.task_id), [root]);
      assert.equal((await fx.handle(req(fx, `/api/v1/tasks/${card}`))).status, 200);
    } finally {
      fx.cleanup();
    }
  });

  it('an all-housekeeping conversation (lane-progress-watch) vanishes everywhere and answers like an unknown id', async () => {
    const fx = makeFixture();
    try {
      const real = doneTask(fx, 'a real operator question');
      const lane = skillCard(fx, 'lane-progress-watch', 'done', 'Some background tasks are stalled');
      const follow = skillCard(fx, 'pa-delivery', 'done', 'Your request stalled and was queued again', lane);
      for (const [label, conv] of await allReads(fx, 'stalled')) {
        assert.equal(conv.includes(lane) || conv.includes(follow), false, label);
      }
      const reads = await allReads(fx, 'stalled');
      assert.deepEqual(reads.find(([l]) => l === 'list')![1], [real]);
      assert.equal(total(await fx.handle(req(fx, '/api/v1/conversations'))), 1);
      assert.equal(countConversations(fx.db, TENANT), 1, 'unfiltered count excludes all-housekeeping conversations');
      assert.equal((await fx.handle(req(fx, `/api/v1/conversations/${lane}`))).status, 404);
      assert.equal((await fx.handle(req(fx, `/api/v1/conversations/vi-00000000ffff`))).status, 404);
      assert.throws(() => mintConversationShare(fx.db, TENANT, lane), /conversation not found/);
    } finally {
      fx.cleanup();
    }
  });

  it('actionable or non-housekeeping cards stay visible', async () => {
    const fx = makeFixture();
    try {
      const pending = skillCard(fx, 'pa-delivery', 'done', 'delivery with an open question');
      addAsk(fx, pending, 'pending');
      const answered = skillCard(fx, 'pa-delivery', 'done', 'delivery whose question was answered');
      addAsk(fx, answered, 'answered');
      const digest = skillCard(fx, 'daily-digest', 'done', 'daily digest');
      const voice = skillCard(fx, 'voice-inbox', 'done', 'voice inbox note');
      const running = skillCard(fx, 'pa-delivery', 'running', 'pa-delivery still running');
      const failed = skillCard(fx, 'pa-delivery', 'failed', 'pa-delivery failed');
      const watchFailed = skillCard(fx, 'lane-progress-watch', 'failed', 'lane watch failed');
      const watchDone = skillCard(fx, 'pa-delivery', 'done', '✅ Your background check finished');
      const expected = [pending, answered, digest, voice, running, failed, watchFailed, watchDone];
      for (const [label, conv, n] of await allReads(fx, 'a')) {
        if (label === 'listConversations' || label === 'page' || label === 'list') {
          for (const id of expected) assert.ok(conv.includes(id), `${label} keeps ${id}`);
          if (n !== null) assert.equal(n, expected.length, `${label} total`);
        }
        if (label === 'listRecent' || label === 'recent') {
          for (const id of [pending, running, failed, watchFailed]) assert.ok(conv.includes(id), `${label} keeps ${id}`);
        }
      }
      for (const id of expected) assert.notEqual(summarizeConversationById(fx.db, TENANT, id), undefined, id);
      assert.equal((await fx.handle(req(fx, `/api/v1/conversations/${pending}`))).status, 200);
    } finally {
      fx.cleanup();
    }
  });
});
