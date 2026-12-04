/**
 * Member dispatch suspension (member-tenant leak-fence WP-1): with the
 * operator's containment env `PA_MEMBER_DISPATCH_SUSPENDED=1` set in the vi
 * service env, the gate inside enqueueInboxEntry — the choke point ahead of
 * ALL FOUR ingress call sites (create / retry / clone / text) — closes a
 * MEMBER tenant's task with the pinned notice and skips the route append,
 * so nothing is ever dispatched. Env absent / operator role: the pre-wave
 * behavior, byte for byte.
 *
 * Driven through the REAL router over a REAL temp ledger — the same
 * socket-free harness routes.test.ts uses. Roles are mint-time stable, so
 * the fixture stamps one member tenant directly (fixture-only raw UPDATE;
 * production role writes live in identity.ts's SSO onboarding).
 */

import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createRouter, type ApiRequest, type RouteDeps } from '../routes.js';
import type { VoiceInboxConfig } from '../config.js';
import {
  createTask,
  getTask,
  listEvents,
  openLedger,
  transitionTask,
  upsertTenant,
  __resetTenantRoleCacheForTests,
} from '../ledger.js';
import { createSession } from '../identity.js';

process.env.VOICE_INBOX_JWT_SECRET = 'vi-test-jwt-secret-member-suspension';

/** Pinned member notice — byte-equal to routes.ts MEMBER_DISPATCH_SUSPENDED_NOTICE. */
const NOTICE =
  'The assistant is paused for your account right now. Please try again a little later.';

const SUSPEND_ENV = 'PA_MEMBER_DISPATCH_SUSPENDED';

// --- fixtures -----------------------------------------------------------------------

interface Fixture {
  dir: string;
  db: ReturnType<typeof openLedger>;
  deps: RouteDeps;
  handle: ReturnType<typeof createRouter>;
  memberAuth: string;
  memberTenantId: string;
  operatorAuth: string;
  operatorTenantId: string;
  cleanup: () => void;
}

function makeFixture(): Fixture {
  // Roles are cached module-level (mint-time stable) — every fixture here
  // reuses tenant ids against a FRESH database, so the cache must reset first.
  __resetTenantRoleCacheForTests();
  const dir = mkdtempSync(join(tmpdir(), 'voice-inbox-member-suspension-'));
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
  const handle = createRouter(deps);

  const operator = upsertTenant(db, {
    telegramUserId: 1000000001,
    telegramChatId: 1000000001,
    displayName: 'Operator',
  });
  const member = upsertTenant(db, {
    telegramUserId: 1650000001,
    telegramChatId: 1650000001,
    displayName: 'Member',
  });
  // Fixture-only role stamp; the upsert writer always seeds 'operator'.
  db.prepare(`UPDATE tenants SET role = 'member' WHERE tenant_id = ?`).run(member.tenant_id);

  return {
    dir,
    db,
    deps,
    handle,
    operatorTenantId: operator.tenant_id,
    operatorAuth: `Bearer ${createSession(db, operator.tenant_id, 168).token}`,
    memberTenantId: member.tenant_id,
    memberAuth: `Bearer ${createSession(db, member.tenant_id, 168).token}`,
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

interface ReqOptions {
  auth?: string;
  json?: unknown;
  body?: Buffer;
  contentType?: string;
}

function makeReq(fx: Fixture, method: string, path: string, opts: ReqOptions = {}): ApiRequest {
  const url = new URL(path, 'http://127.0.0.1');
  const headers: Record<string, string | string[] | undefined> = {};
  if (opts.auth) headers['authorization'] = opts.auth;
  let body = opts.body;
  if (opts.json !== undefined) {
    body = Buffer.from(JSON.stringify(opts.json), 'utf8');
    headers['content-type'] = 'application/json';
  }
  if (opts.contentType) headers['content-type'] = opts.contentType;
  return {
    method,
    pathname: url.pathname,
    query: url.searchParams,
    headers,
    body: body ?? Buffer.alloc(0),
    remoteAddress: '203.0.113.9',
  };
}

function multipartBody(parts: Array<{ name: string; filename?: string; data: string | Buffer }>): {
  body: Buffer;
  contentType: string;
} {
  const boundary = 'testboundary7351';
  const chunks: Buffer[] = [];
  for (const part of parts) {
    const head =
      `--${boundary}\r\n` +
      `Content-Disposition: form-data; name="${part.name}"` +
      (part.filename ? `; filename="${part.filename}"` : '') +
      `\r\n` +
      (part.filename ? `Content-Type: application/octet-stream\r\n` : '') +
      `\r\n`;
    chunks.push(Buffer.from(head, 'utf8'));
    chunks.push(Buffer.isBuffer(part.data) ? part.data : Buffer.from(part.data, 'utf8'));
    chunks.push(Buffer.from('\r\n', 'utf8'));
  }
  chunks.push(Buffer.from(`--${boundary}--\r\n`, 'utf8'));
  return { body: Buffer.concat(chunks), contentType: `multipart/form-data; boundary=${boundary}` };
}

/** An audio payload safely over the fixture's minAudioBytes floor (8192). */
const AMPLE_AUDIO = Buffer.alloc(8200, 0x41);

function routeQueueLines(fx: Fixture): Array<Record<string, unknown>> {
  try {
    return readFileSync(fx.deps.routeQueuePath, 'utf8')
      .split('\n')
      .filter((l) => l.length > 0)
      .map((l) => JSON.parse(l));
  } catch {
    return [];
  }
}

function taskRow(fx: Fixture, tenantId: string, taskId: string) {
  const row = getTask(fx.db, tenantId, taskId);
  assert.ok(row, `task ${taskId} missing for tenant ${tenantId}`);
  return row;
}

async function withSuspendedEnv(run: () => Promise<void>): Promise<void> {
  process.env[SUSPEND_ENV] = '1';
  try {
    await run();
  } finally {
    delete process.env[SUSPEND_ENV];
    __resetTenantRoleCacheForTests();
  }
}

// --- cases --------------------------------------------------------------------------

describe('member dispatch suspension (WP-1 containment gate)', () => {
  it('env-set member TEXT create: done + pinned notice, no route line', async () => {
    const fx = makeFixture();
    try {
      await withSuspendedEnv(async () => {
        const res = await fx.handle(
          makeReq(fx, 'POST', '/api/v1/tasks', { auth: fx.memberAuth, json: { text: 'What is on the calendar today?' } })
        );
        assert.equal(res.status, 200);
        const taskId = (res.body as { task_id: string }).task_id;
        const row = taskRow(fx, fx.memberTenantId, taskId);
        assert.equal(row.state, 'done', 'the suspended member task must be closed, not parked');
        assert.equal(row.result_summary, NOTICE);
        assert.equal(row.routed_to, null, 'a suspended task was never routed');
        // No route append: the queue file stays absent/empty.
        assert.equal(routeQueueLines(fx).length, 0, 'the route append must be skipped');
        // The closure is an auditable task.completed stamped by the gate.
        const completed = listEvents(fx.db, fx.memberTenantId, taskId).find(
          (e) => e.kind === 'task.completed'
        );
        assert.ok(completed, 'a task.completed event must record the suspension closure');
        const payload = JSON.parse(completed.payload_json) as Record<string, unknown>;
        assert.equal(payload['by'], 'member-dispatch-suspension');
      });
    } finally {
      fx.cleanup();
    }
  });

  it('env-set member VOICE create (transcribing): done + the same notice, no route line', async () => {
    const fx = makeFixture();
    try {
      await withSuspendedEnv(async () => {
        const { body, contentType } = multipartBody([
          { name: 'audio', filename: 'clip.webm', data: AMPLE_AUDIO },
        ]);
        const res = await fx.handle(
          makeReq(fx, 'POST', '/api/v1/tasks', { auth: fx.memberAuth, body, contentType })
        );
        assert.equal(res.status, 200);
        const taskId = (res.body as { task_id: string }).task_id;
        const row = taskRow(fx, fx.memberTenantId, taskId);
        // A voice task lands at the gate in `transcribing` — the second
        // conditional edge (dispatch_suspended_transcribing) must open for it.
        assert.equal(row.state, 'done');
        assert.equal(row.result_summary, NOTICE);
        assert.equal(routeQueueLines(fx).length, 0);
      });
    } finally {
      fx.cleanup();
    }
  });

  it('env-set member RETRY: the retry task lands done + the same notice, no route line', async () => {
    const fx = makeFixture();
    try {
      await withSuspendedEnv(async () => {
        // Seed a failed text task in its own (self-rooted) conversation.
        const failed = createTask(fx.db, fx.memberTenantId, {
          source: 'text',
          requestText: 'send my usual message',
        });
        transitionTask(fx.db, fx.memberTenantId, failed.task_id, 'failed', {
          eventKind: 'task.failed',
          eventPayload: { reason: 'seeded failure' },
        });
        const res = await fx.handle(
          makeReq(fx, 'POST', `/api/v1/conversations/${failed.conversation_id}/retry`, {
            auth: fx.memberAuth,
          })
        );
        assert.equal(res.status, 200);
        const retried = (res.body as { retried: Array<{ outcome: string; new_task_id?: string }> }).retried;
        assert.equal(retried.length, 1);
        assert.equal(retried[0].outcome, 'retried');
        const newTaskId = retried[0].new_task_id as string;
        const row = taskRow(fx, fx.memberTenantId, newTaskId);
        assert.equal(row.state, 'done', 'the retry is ingress too — it must be closed, not queued');
        assert.equal(row.result_summary, NOTICE);
        assert.equal(routeQueueLines(fx).length, 0);
      });
    } finally {
      fx.cleanup();
    }
  });

  it('env-set OPERATOR create: normal routing — route line appended, row not closed', async () => {
    const fx = makeFixture();
    try {
      await withSuspendedEnv(async () => {
        const res = await fx.handle(
          makeReq(fx, 'POST', '/api/v1/tasks', { auth: fx.operatorAuth, json: { text: 'operator request' } })
        );
        assert.equal(res.status, 200);
        const taskId = (res.body as { task_id: string }).task_id;
        const row = taskRow(fx, fx.operatorTenantId, taskId);
        assert.notEqual(row.state, 'done', 'the operator task must NOT be closed by the gate');
        assert.notEqual(row.result_summary, NOTICE);
        const lines = routeQueueLines(fx);
        assert.equal(lines.length, 1, 'the operator route append must proceed');
        assert.equal(lines[0]['task_id'], taskId);
        assert.equal(lines[0]['tenant_id'], fx.operatorTenantId);
      });
    } finally {
      fx.cleanup();
    }
  });

  it('env-absent member create: current behavior pinned — routed normally', async () => {
    const fx = makeFixture();
    try {
      assert.equal(process.env[SUSPEND_ENV], undefined, 'the env must be absent for this pin');
      const res = await fx.handle(
        makeReq(fx, 'POST', '/api/v1/tasks', { auth: fx.memberAuth, json: { text: 'member request' } })
      );
      assert.equal(res.status, 200);
      const taskId = (res.body as { task_id: string }).task_id;
      const row = taskRow(fx, fx.memberTenantId, taskId);
      assert.equal(row.state, 'received', 'without the env the task stays at the create state');
      assert.notEqual(row.result_summary, NOTICE);
      const lines = routeQueueLines(fx);
      assert.equal(lines.length, 1, 'without the env the route append proceeds');
      assert.equal(lines[0]['task_id'], taskId);
    } finally {
      fx.cleanup();
    }
  });
});
