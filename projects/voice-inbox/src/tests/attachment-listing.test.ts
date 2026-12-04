import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createRouter, type ApiRequest, type RouteDeps } from '../routes.js';
import { openLedger, createTask, upsertTenant } from '../ledger.js';
import { createSession } from '../identity.js';

process.env.VOICE_INBOX_JWT_SECRET = 'vi-test-jwt-secret-attachment-listing';

interface Fixture {
  dir: string;
  db: ReturnType<typeof openLedger>;
  config: RouteDeps['config'];
  deps: RouteDeps;
  handle: ReturnType<typeof createRouter>;
  cleanup: () => void;
}

function makeFixture(): Fixture {
  const dir = mkdtempSync(join(tmpdir(), 'voice-inbox-attachment-listing-'));
  const db = openLedger(join(dir, 'ledger.sqlite'));
  writeFileSync(
    join(dir, 'telegram-topic-names.json'),
    JSON.stringify({ '-1001234567890': { 0: { name: 'General', description: '' } } }),
    'utf8'
  );
  const config: RouteDeps['config'] = {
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
  };
  return {
    dir,
    db,
    config,
    deps,
    handle: createRouter(deps),
    cleanup: () => {
      try { db.close(); } catch { /* noop */ }
      rmSync(dir, { recursive: true, force: true });
    },
  };
}

function seedSession(fx: Fixture, telegramUserId: number, chatId: number, name: string): string {
  const tenant = upsertTenant(fx.db, {
    telegramUserId,
    telegramChatId: chatId,
    displayName: name,
  });
  const { token } = createSession(fx.db, tenant.tenant_id, 168);
  return `Bearer ${token}`;
}

function makeReq(fx: Fixture, method: string, path: string, auth: string): ApiRequest {
  const url = new URL(path, 'http://127.0.0.1');
  return {
    method,
    pathname: url.pathname,
    query: url.searchParams,
    headers: { authorization: auth },
    body: Buffer.alloc(0),
    remoteAddress: '203.0.113.9',
  };
}

describe('attachment listing excludes the transcribe sidecar (WP-A6)', () => {
  it('GET /conversations/:id lists only photo.jpg (not audio.webm, tmp-x, or transcribe-attempts.jsonl)', async () => {
    const fx = makeFixture();
    try {
      const auth = seedSession(fx, 424242, -1001234567890, 'Op');
      const task = createTask(fx.db, 't-424242', { source: 'text', requestText: 'a task with a sidecar' });

      const taskDir = join(fx.deps.filesDir, task.task_id);
      mkdirSync(taskDir, { recursive: true });
      writeFileSync(join(taskDir, 'audio.webm'), Buffer.from('silent audio'));
      writeFileSync(join(taskDir, 'transcribe-attempts.jsonl'), Buffer.from('{"attempt":1}\n'));
      writeFileSync(join(taskDir, 'tmp-x'), Buffer.from('temp bytes'));
      writeFileSync(join(taskDir, 'photo.jpg'), Buffer.from('JPEGDATA'));

      const res = await fx.handle(makeReq(fx, 'GET', `/api/v1/conversations/${task.conversation_id}`, auth));
      assert.equal(res.status, 200);
      const body = res.body as { ok: boolean; conversation: { tasks: Array<Record<string, unknown>> } };
      assert.equal(body.ok, true);
      const taskEntry = body.conversation.tasks[0];
      const attachments = taskEntry.attachments as Array<{ name: string; bytes: number }>;
      assert.deepEqual(
        attachments.map((a) => a.name),
        ['photo.jpg']
      );
    } finally {
      fx.cleanup();
    }
  });
});
