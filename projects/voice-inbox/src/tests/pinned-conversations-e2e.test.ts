/**
 * Pinned conversations (schema v29, 2026-11-30) end to end through the
 * socket-free production router against a real ledger in a temp dir, with the
 * production change watcher on the same file: POST /conversations/:id/pin,
 * the Recent view's pinned exemption, the list/detail/archive payloads, the
 * share drop, tenant isolation and the validation errors. Red before the
 * feature: the pin route answers 404 and no payload carries pinned_at.
 */

import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  createTask,
  getConversationMeta,
  mintConversationShare,
  openLedger,
  transitionTask,
  upsertTenant,
} from '../ledger.js';
import { createRouter, type ApiRequest, type ApiResponse, type RouteDeps } from '../routes.js';
import type { VoiceInboxConfig } from '../config.js';
import { createSession } from '../identity.js';
import { startChangeWatcher } from '../event-stream.js';

// Session tokens are JWTs — pin the signing secret (no PA_HOME set here).
process.env.VOICE_INBOX_JWT_SECRET = 'vi-test-jwt-secret-pinned-conversations';

const TENANT = 't-424242';
const HOUR = 60 * 60 * 1000;
const TOPIC = '-1001234567890_2002';
const META_T0 = '2026-11-01T00:00:00.000Z';

type Row = Record<string, unknown>;

function sleepMs(ms: number): void {
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
}

function delay(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function waitFor(predicate: () => boolean, timeoutMs = 2000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!predicate()) {
    if (Date.now() > deadline) throw new Error('waitFor: timed out');
    await delay(20);
  }
}

interface Fixture {
  dir: string;
  dbPath: string;
  db: ReturnType<typeof openLedger>;
  handle: ReturnType<typeof createRouter>;
  auth: string;
  cleanup: () => void;
}

function makeFixture(): Fixture {
  const dir = mkdtempSync(join(tmpdir(), 'voice-inbox-pinned-'));
  const dbPath = join(dir, 'ledger.sqlite');
  const db = openLedger(dbPath);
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
    dbPath,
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

/** Shift one task's row and event timestamps `ms` into the past. */
function backdate(fx: Fixture, taskId: string, ms: number): void {
  const shift = (iso: string): string => new Date(Date.parse(iso) - ms).toISOString();
  const row = fx.db.prepare('SELECT created_at, updated_at FROM tasks WHERE task_id = ?').get(taskId) as {
    created_at: string;
    updated_at: string;
  };
  fx.db.prepare('UPDATE tasks SET created_at = ?, updated_at = ? WHERE task_id = ?')
    .run(shift(row.created_at), shift(row.updated_at), taskId);
  const events = fx.db.prepare('SELECT event_id, ts FROM events WHERE task_id = ?').all(taskId) as Array<{
    event_id: number;
    ts: string;
  }>;
  for (const e of events) fx.db.prepare('UPDATE events SET ts = ? WHERE event_id = ?').run(shift(e.ts), e.event_id);
}

function doneTask(fx: Fixture, text: string, tenantId: string = TENANT): string {
  const task = createTask(fx.db, tenantId, { source: 'text', requestText: text });
  transitionTask(fx.db, tenantId, task.task_id, 'routed', { eventKind: 'task.routed', routedTo: TOPIC });
  transitionTask(fx.db, tenantId, task.task_id, 'running', { eventKind: 'task.progress' });
  transitionTask(fx.db, tenantId, task.task_id, 'done', { eventKind: 'task.completed', resultSummary: `answer to ${text}` });
  return task.task_id;
}

/** An answered thread whose answer the operator viewed 70 h ago, all of it
 *  72 h old: band `older`, so it belongs to Older conversations, not Recent. */
function oldViewedThread(fx: Fixture, text: string, tenantId: string = TENANT, title: string | null = null): string {
  const id = doneTask(fx, text, tenantId);
  backdate(fx, id, 72 * HOUR);
  fx.db.prepare('INSERT INTO conversation_meta (conversation_id, tenant_id, updated_at, viewed_at, title) VALUES (?, ?, ?, ?, ?)')
    .run(id, tenantId, META_T0, new Date(Date.now() - 70 * HOUR).toISOString(), title);
  return id;
}

/** The stored pin, read straight off the table (tenant-scoped). Raw SQL on
 *  purpose: a typed `getConversationMeta(...).pinned_at` would not COMPILE
 *  before the feature (noEmitOnError fails the whole build), and the red-first
 *  run needs this file to build. Pre-feature this read throws "no such column". */
function storedPin(fx: Fixture, tenantId: string, id: string): string | null {
  const row = fx.db
    .prepare('SELECT pinned_at FROM conversation_meta WHERE conversation_id = ? AND tenant_id = ?')
    .get(id, tenantId) as { pinned_at: string | null } | undefined;
  return row?.pinned_at ?? null;
}

const listRows = (res: ApiResponse): Row[] => (res.body as { conversations: Row[] }).conversations;
const ids = (rows: Row[]): unknown[] => rows.map((r) => r.conversation_id);
const rowOf = (rows: Row[], id: string): Row | undefined => rows.find((r) => r.conversation_id === id);

async function recent(fx: Fixture, auth: string = fx.auth): Promise<Row[]> {
  const res = await fx.handle(req(fx, 'GET', '/api/v1/conversations?view=recent', undefined, auth));
  assert.equal(res.status, 200);
  return listRows(res);
}

async function detail(fx: Fixture, conversationId: string): Promise<Row> {
  const res = await fx.handle(req(fx, 'GET', `/api/v1/conversations/${conversationId}`));
  assert.equal(res.status, 200);
  return (res.body as { conversation: Row }).conversation;
}

function pin(fx: Fixture, id: string, pinned: unknown, auth: string = fx.auth): Promise<ApiResponse> {
  return fx.handle(req(fx, 'POST', `/api/v1/conversations/${id}/pin`, { pinned }, auth));
}

describe('pinned conversations (E2E, schema v29)', () => {
  it('PE1: an old viewed thread is off Recent; a pin brings it back with its stamp and pings the list sync, a repeat keeps the stamp, an unpin takes it off again', async () => {
    const fx = makeFixture();
    let watcher: { stop(): void } | null = null;
    try {
      const old = oldViewedThread(fx, 'an old answer already seen', TENANT, 'Passport renewal');
      const fresh = doneTask(fx, 'a fresh answer');

      let rows = await recent(fx);
      // KNOWN-BAD CONTROL: unpinned, the old viewed thread belongs to Older conversations.
      assert.equal(ids(rows).includes(old), false);
      assert.equal(rowOf(rows, fresh)?.pinned_at, null, 'every summary row carries pinned_at, null when not pinned');

      let changes = 0;
      watcher = startChangeWatcher(fx.dbPath, () => { changes += 1; }, 20);
      await delay(120);
      assert.equal(changes, 0, 'no write yet, no change ping');

      const before = Date.now();
      const res = await pin(fx, old, true);
      assert.equal(res.status, 200);
      const body = res.body as { ok: boolean; changed: boolean; pinned_at: string };
      assert.equal(body.ok, true);
      assert.equal(body.changed, true);
      assert.equal(typeof body.pinned_at, 'string');
      const stampMs = Date.parse(body.pinned_at);
      assert.ok(stampMs >= before - 1 && stampMs <= Date.now() + 1, 'the stamp is the server clock at the pin');
      // The pin is a ledger write: the WS `changed` push the list sync rides fires.
      await waitFor(() => changes >= 1);

      rows = await recent(fx);
      const pinnedRow = rowOf(rows, old);
      assert.ok(pinnedRow, 'a pinned thread stays on Recent whatever its age');
      assert.equal(pinnedRow.pinned_at, body.pinned_at);
      assert.equal(pinnedRow.band, 'older', 'the band is unchanged: the pin is the exemption');
      assert.equal(pinnedRow.status, 'done');
      assert.equal(rowOf(rows, fresh)?.pinned_at, null);

      assert.equal((await detail(fx, old)).pinned_at, body.pinned_at, 'the detail payload carries the stamp');
      const archive = listRows(await fx.handle(req(fx, 'GET', '/api/v1/conversations?limit=20&offset=0')));
      assert.equal(rowOf(archive, old)?.pinned_at, body.pinned_at, 'the archive window path carries the stamp');
      const searched = listRows(await fx.handle(req(fx, 'GET', '/api/v1/conversations?limit=20&q=Passport')));
      assert.equal(rowOf(searched, old)?.pinned_at, body.pinned_at, 'the paged search path carries the stamp');
      assert.equal(getConversationMeta(fx.db, TENANT, old)?.updated_at, META_T0,
        'a pin never moves an existing meta row\'s updated_at (the needs-you freshness of next_action)');

      const again = await pin(fx, old, true);
      assert.equal(again.status, 200);
      assert.deepEqual(again.body, { ok: true, changed: false, pinned_at: body.pinned_at });

      const unpin = await pin(fx, old, false);
      assert.equal(unpin.status, 200);
      assert.deepEqual(unpin.body, { ok: true, changed: true, pinned_at: null });
      rows = await recent(fx);
      assert.equal(ids(rows).includes(old), false, 'unpinned, the old thread leaves Recent again');
      assert.ok(ids(rows).includes(fresh));
      assert.equal(getConversationMeta(fx.db, TENANT, old)?.updated_at, META_T0);
      const unpinAgain = await pin(fx, old, false);
      assert.deepEqual(unpinAgain.body, { ok: true, changed: false, pinned_at: null });
    } finally {
      watcher?.stop();
      fx.cleanup();
    }
  });

  it('PE2: each pin carries its own server stamp in pin order (the PWA sorts the Pinned group newest first off it)', async () => {
    const fx = makeFixture();
    try {
      const a = doneTask(fx, 'first pinned');
      const b = doneTask(fx, 'second pinned');
      const pa = await pin(fx, a, true);
      assert.equal(pa.status, 200);
      sleepMs(5);
      const pb = await pin(fx, b, true);
      assert.equal(pb.status, 200);
      const stampA = (pa.body as { pinned_at: string }).pinned_at;
      const stampB = (pb.body as { pinned_at: string }).pinned_at;
      assert.ok(Date.parse(stampB) > Date.parse(stampA));
      const rows = await recent(fx);
      assert.equal(rowOf(rows, a)?.pinned_at, stampA);
      assert.equal(rowOf(rows, b)?.pinned_at, stampB);
    } finally {
      fx.cleanup();
    }
  });

  it('PE3: tenant isolation — another tenant can neither pin, unpin nor see a pin, and its own pins never reach this tenant', async () => {
    const fx = makeFixture();
    try {
      const mine = doneTask(fx, 'mine');
      const stranger = upsertTenant(fx.db, { telegramUserId: 777, telegramChatId: -100777, displayName: 'B' });
      const strangerAuth = `Bearer ${createSession(fx.db, stranger.tenant_id, 168).token}`;

      const cross = await pin(fx, mine, true, strangerAuth);
      assert.equal(cross.status, 404);
      assert.deepEqual(cross.body, { ok: false, error: 'not found' });
      assert.equal(storedPin(fx, TENANT, mine), null, 'a refused pin writes nothing');

      const own = await pin(fx, mine, true);
      assert.equal(own.status, 200);
      const stamp = (own.body as { pinned_at: string }).pinned_at;
      const crossUnpin = await pin(fx, mine, false, strangerAuth);
      assert.equal(crossUnpin.status, 404);
      assert.equal(storedPin(fx, TENANT, mine), stamp, 'the owner\'s pin survives a foreign unpin');
      assert.equal(ids(await recent(fx, strangerAuth)).includes(mine), false);

      // The stranger's own OLD pinned thread is on the stranger's Recent only.
      const theirs = oldViewedThread(fx, 'theirs', stranger.tenant_id);
      assert.equal((await pin(fx, theirs, true, strangerAuth)).status, 200);
      assert.ok(ids(await recent(fx, strangerAuth)).includes(theirs));
      assert.equal(ids(await recent(fx)).includes(theirs), false, 'a pin never leaks across tenants');
    } finally {
      fx.cleanup();
    }
  });

  it('PE4: validation — unknown id 404, a GET 405, a missing or non-boolean pinned 400, a non-JSON body 400', async () => {
    const fx = makeFixture();
    try {
      const id = doneTask(fx, 'x');
      const unknown = await pin(fx, 'vi-000000000000', true);
      assert.equal(unknown.status, 404);
      assert.deepEqual(unknown.body, { ok: false, error: 'not found' });
      const get = await fx.handle(req(fx, 'GET', `/api/v1/conversations/${id}/pin`));
      assert.equal(get.status, 405);
      assert.deepEqual(get.body, { ok: false, error: 'method not allowed' });
      for (const body of [{ pinned: 'yes' }, { pinned: 1 }, {}]) {
        const bad = await fx.handle(req(fx, 'POST', `/api/v1/conversations/${id}/pin`, body));
        assert.equal(bad.status, 400, JSON.stringify(body));
        assert.deepEqual(bad.body, { ok: false, error: 'pinned must be true or false' });
      }
      const raw = await fx.handle(rawReq(fx, 'POST', `/api/v1/conversations/${id}/pin`, 'not json'));
      assert.equal(raw.status, 400);
      assert.deepEqual(raw.body, { ok: false, error: 'invalid json' });
      assert.equal(storedPin(fx, TENANT, id), null, 'no refused request wrote a pin');
    } finally {
      fx.cleanup();
    }
  });

  it('PE5: the public share view never carries the pin', async () => {
    const fx = makeFixture();
    try {
      const id = doneTask(fx, 'share me');
      assert.equal((await pin(fx, id, true)).status, 200);
      const share = mintConversationShare(fx.db, TENANT, id);
      const res = await fx.handle(req(fx, 'GET', `/api/v1/share/${share.token}`, undefined, null));
      assert.equal(res.status, 200);
      const summary = (res.body as { conversation: { summary: Row } }).conversation.summary;
      assert.equal('pinned_at' in summary, false);
      assert.equal(summary.state, 'done');
    } finally {
      fx.cleanup();
    }
  });

  it('PE6: a hidden thread (no status — only a too-short recording) is off Recent; pinned, it shows with a null band', async () => {
    const fx = makeFixture();
    try {
      const voice = createTask(fx.db, TENANT, { source: 'voice', requestText: '(voice recording)', initialState: 'transcribing' });
      transitionTask(fx.db, TENANT, voice.task_id, 'transcribe_failed', {
        eventKind: 'task.failed',
        eventPayload: { reason: 'too short', code: 'too_short' },
      });
      assert.equal(ids(await recent(fx)).includes(voice.task_id), false, 'KNOWN-BAD CONTROL: hidden while unpinned');
      assert.equal((await pin(fx, voice.task_id, true)).status, 200);
      const row = rowOf(await recent(fx), voice.task_id);
      assert.ok(row, 'a pin keeps even a hidden thread on Recent');
      assert.equal(row.band, null);
      assert.equal(row.status, null);
    } finally {
      fx.cleanup();
    }
  });
});
