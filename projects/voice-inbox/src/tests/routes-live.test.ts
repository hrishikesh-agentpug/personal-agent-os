/**
 * Telegram-elimination WP-02: the operator gate on the live-input surface
 * (SPEC §2.1, profiles contract 4). A member-role tenant may WATCH the live
 * frame (the frame/status GETs stay bearer-only, un-gated — viewing is not
 * operating) but never DRIVE it: POST .../input answers 403 'operator role
 * required'.
 *
 * Contract note (WP-02 report): the brief's edit 5 also named DELETE
 * .../:taskId as a gated endpoint, but that route authenticates with the
 * shared INGEST token — it resolves no tenant, so a role gate is not
 * expressible there. The gate lives on the one tenant-resolving input
 * endpoint (POST .../input), which is exactly SPEC 2.1's binding text ("the
 * live input endpoints"). The DELETE case below pins the actual contract:
 * a Bearer (any role) is 401 there, and the bridge's ingest token still
 * clears — the member cannot reach it at all.
 */

import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createRouter, type ApiRequest, type RouteDeps } from '../routes.js';
import type { VoiceInboxConfig } from '../config.js';
import { createTask, openLedger, upsertTenant, type TaskRow } from '../ledger.js';
import { createSession } from '../identity.js';
import { createScreencastStore, type ScreencastStore } from '../screencast-store.js';
import {
  createScreencastInputStore,
  type ScreencastInputStore,
} from '../screencast-input-store.js';

const TEST_DIR = dirname(fileURLToPath(import.meta.url)); // dist/tests

const INGEST_TOKEN = 'screencast-ingest-test-token-wp02';

interface Fixture {
  dir: string;
  db: ReturnType<typeof openLedger>;
  deps: RouteDeps;
  handle: ReturnType<typeof createRouter>;
  cleanup: () => void;
}

function makeFixture(): Fixture {
  const dir = mkdtempSync(join(tmpdir(), 'voice-inbox-routes-live-wp02-'));
  const db = openLedger(join(dir, 'ledger.sqlite'));
  writeFileSync(
    join(dir, 'telegram-topic-names.json'),
    JSON.stringify({ '-1001234567890': { 1040: { name: 'Inbox', description: '' } } }),
    'utf8'
  );
  const config: VoiceInboxConfig = {
    port: 8787,
    inboxTopic: '-1001234567890_1040',
    sessionTtlHours: 168,
    pairingTtlMinutes: 10,
    minAudioBytes: 8192,
    screencastIngestToken: INGEST_TOKEN,
    screencastFrameTtlSeconds: 30,
    screencastMaxFrameBytes: 512 * 1024,
    screencastInputEnabled: true,
    screencastInputMaxQueue: 64,
    screencastInputMaxText: 4096,
    screencastInputMaxUrl: 2048,
    screencastInputRatePerSec: 100,
  };
  const frameStore: ScreencastStore = createScreencastStore({ ttlMs: 30_000, maxBytes: 512 * 1024 });
  const inputStore: ScreencastInputStore = createScreencastInputStore({
    maxQueuePerTask: 64,
    maxTextLen: 4096,
    maxUrlLen: 2048,
    rateLimitPerSec: 100,
  });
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
    screencastStore: frameStore,
    screencastInputStore: inputStore,
  };
  const prevPaHome = process.env.PA_HOME;
  process.env.PA_HOME = dir;
  return {
    dir,
    db,
    deps,
    handle: createRouter(deps),
    cleanup: () => {
      inputStore.stop();
      frameStore.stop();
      try {
        db.close();
      } catch {
        /* already closed */
      }
      if (prevPaHome === undefined) {
        delete process.env.PA_HOME;
      } else {
        process.env.PA_HOME = prevPaHome;
      }
      rmSync(dir, { recursive: true, force: true });
    },
  };
}

function seedTenant(
  fx: Fixture,
  telegramUserId: number,
  role: 'operator' | 'member'
): { tenantId: string; bearer: string } {
  const tenant = upsertTenant(fx.db, {
    telegramUserId,
    telegramChatId: -1001234567890,
    displayName: role === 'operator' ? 'Operator' : 'Family member',
  });
  fx.db.prepare('UPDATE tenants SET role = ? WHERE tenant_id = ?').run(role, tenant.tenant_id);
  const { token } = createSession(fx.db, tenant.tenant_id, 168);
  return { tenantId: tenant.tenant_id, bearer: `Bearer ${token}` };
}

function makeTask(fx: Fixture, tenantId: string): TaskRow {
  return createTask(fx.db, tenantId, { source: 'text', requestText: 'drive this page' });
}

function makeReq(method: string, path: string, auth?: string, body?: Buffer): ApiRequest {
  const url = new URL(path, 'http://127.0.0.1');
  const headers: Record<string, string | string[] | undefined> = {};
  if (auth) headers['authorization'] = auth;
  if (body !== undefined) headers['content-type'] = 'application/json';
  return {
    method,
    pathname: url.pathname,
    query: url.searchParams,
    headers,
    body: body ?? Buffer.alloc(0),
    remoteAddress: '203.0.113.9',
  };
}

const jsonBody = (value: unknown): Buffer => Buffer.from(JSON.stringify(value), 'utf8');

// --- the operator gate --------------------------------------------------------

describe('live-input account gate (member take-over 2026-11-30)', () => {
  it('a member POSTing input to the operator task gets 404 — nothing queued, nothing logged', async () => {
    const fx = makeFixture();
    try {
      const operator = seedTenant(fx, 1001, 'operator');
      const member = seedTenant(fx, 2002, 'member');
      // The task belongs to the OPERATOR's tenant (the device being driven).
      const task = makeTask(fx, operator.tenantId);
      const res = await fx.handle(
        makeReq('POST', `/api/v1/live/${task.task_id}/input`, member.bearer, jsonBody({ type: 'tap', x: 10, y: 10 }))
      );
      assert.equal(res.status, 404);
      assert.deepEqual(res.body, { ok: false, error: 'not found' });
      // Nothing leaked past the gate: no queued command, no work-log echo.
      assert.equal(fx.deps.screencastInputStore?.lastInputAt(task.task_id) ?? null, null);
      const events = fx.db
        .prepare("SELECT COUNT(*) AS n FROM events WHERE task_id = ? AND kind = 'task.progress'")
        .get(task.task_id) as { n: number };
      assert.equal(events.n, 0);
    } finally {
      fx.cleanup();
    }
  });

  it('a member POSTs input to her OWN task — accepted like the operator', async () => {
    const fx = makeFixture();
    try {
      const member = seedTenant(fx, 2002, 'member');
      const task = makeTask(fx, member.tenantId);
      const res = await fx.handle(
        makeReq('POST', `/api/v1/live/${task.task_id}/input`, member.bearer, jsonBody({ type: 'tap', x: 10, y: 10 }))
      );
      assert.equal(res.status, 200);
      assert.deepEqual(res.body, { ok: true, seq: 1 });
    } finally {
      fx.cleanup();
    }
  });

  it('a member navigate to a local/private/non-http target is refused 400 — store never reached', async () => {
    const fx = makeFixture();
    try {
      const member = seedTenant(fx, 2002, 'member');
      const task = makeTask(fx, member.tenantId);
      for (const url of [
        'http://127.0.0.1:9222/json/list',
        'http://[::ffff:7f00:1]/',
        'http://localhost:8787/',
        'http://2130706433/',
        'data:text/html,x',
      ]) {
        const res = await fx.handle(
          makeReq('POST', `/api/v1/live/${task.task_id}/input`, member.bearer, jsonBody({ type: 'navigate', url }))
        );
        assert.equal(res.status, 400, url);
        assert.deepEqual(res.body, { ok: false, error: 'navigate target not allowed' }, url);
        assert.equal(fx.deps.screencastInputStore?.lastInputAt(task.task_id) ?? null, null, url);
      }
    } finally {
      fx.cleanup();
    }
  });

  it('a member navigate to a public https host is accepted; an operator may still navigate to loopback', async () => {
    const fx = makeFixture();
    try {
      const member = seedTenant(fx, 2002, 'member');
      const mTask = makeTask(fx, member.tenantId);
      const ok = await fx.handle(
        makeReq('POST', `/api/v1/live/${mTask.task_id}/input`, member.bearer, jsonBody({ type: 'navigate', url: 'https://example.com/' }))
      );
      assert.equal(ok.status, 200);
      const operator = seedTenant(fx, 1001, 'operator');
      const oTask = makeTask(fx, operator.tenantId);
      const op = await fx.handle(
        makeReq('POST', `/api/v1/live/${oTask.task_id}/input`, operator.bearer, jsonBody({ type: 'navigate', url: 'http://127.0.0.1:9222/' }))
      );
      assert.equal(op.status, 200);
    } finally {
      fx.cleanup();
    }
  });

  it('an operator tenant POSTs input unchanged — the gate adds no new step for them', async () => {
    const fx = makeFixture();
    try {
      const operator = seedTenant(fx, 1001, 'operator');
      const task = makeTask(fx, operator.tenantId);
      const res = await fx.handle(
        makeReq('POST', `/api/v1/live/${task.task_id}/input`, operator.bearer, jsonBody({ type: 'tap', x: 10, y: 10 }))
      );
      assert.equal(res.status, 200);
      assert.deepEqual(res.body, { ok: true, seq: 1 });
    } finally {
      fx.cleanup();
    }
  });

  it('viewing stays open to members: the frame and status GETs are NOT role-gated', async () => {
    const fx = makeFixture();
    try {
      const member = seedTenant(fx, 2002, 'member');
      // The watched task lives in the MEMBER's own tenant: tenant scoping
      // still applies to reads (pre-existing contract), so the task must be
      // visible to them for the ROLE dimension to be the thing under test.
      // A member session pulling the frame proves the route never consults
      // tenant.role — the discriminating role for the gate.
      const task = makeTask(fx, member.tenantId);
      // Frame pull: no frame stored yet → 204, NOT 403 (a member may watch).
      const frame = await fx.handle(
        makeReq('GET', `/api/v1/live/${task.task_id}/frame`, member.bearer)
      );
      assert.equal(frame.status, 204);
      // Status poll: same.
      const status = await fx.handle(makeReq('GET', `/api/v1/live/${task.task_id}`, member.bearer));
      assert.equal(status.status, 200);
      assert.deepEqual(status.body, {
        ok: true,
        live: false,
        ts: null,
        width: null,
        height: null,
      });
    } finally {
      fx.cleanup();
    }
  });

  it('DELETE .../:taskId resolves no tenant (ingest-token surface): any Bearer is 401, the bridge still clears', async () => {
    const fx = makeFixture();
    try {
      const operator = seedTenant(fx, 1001, 'operator');
      const member = seedTenant(fx, 2002, 'member');
      const task = makeTask(fx, operator.tenantId);
      // A Bearer of ANY role is unauthorized here — the route never reads one.
      for (const bearer of [member.bearer, operator.bearer]) {
        const res = await fx.handle(
          makeReq('DELETE', `/api/v1/live/${task.task_id}`, bearer)
        );
        assert.equal(res.status, 401, 'Bearer is not the DELETE authority');
      }
      // The bridge's ingest token still clears (pre-existing contract, unchanged).
      const clear = await fx.handle(
        makeReq('DELETE', `/api/v1/live/${task.task_id}`, `Bearer ${INGEST_TOKEN}`)
      );
      assert.equal(clear.status, 200);
    } finally {
      fx.cleanup();
    }
  });
});
