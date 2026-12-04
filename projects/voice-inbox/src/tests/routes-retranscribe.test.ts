/**
 * POST /api/v1/tasks/:id/retranscribe (2026-10-18): the route drives the REAL
 * compiled pa retranscribe mint (pa/dist/src/lib/voice-inbox-transcribe-drain)
 * over the REAL ledger producer — no hand-built mint fixture — so the seam
 * between the route and pa's recovery shape is itself under test: successor
 * minted with retryOf, original request text, original audio copied, born
 * `transcribing`, route entry appended, and the retried_by idempotency guard
 * refusing a second mint for the same predecessor.
 */

import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createRouter, type ApiRequest, type RouteDeps, UNAUTHORIZED } from '../routes.js';
import type { VoiceInboxConfig } from '../config.js';
import { createTask, openLedger, transitionTask, upsertTenant, VOICE_TRANSCRIBING_PLACEHOLDER } from '../ledger.js';
import { createSession } from '../identity.js';

// Session tokens are JWTs — pin the signing secret (get-or-create would
// otherwise write the real ~/.pa/voice-inbox/jwt-secret).
process.env.VOICE_INBOX_JWT_SECRET = 'vi-test-jwt-secret-retranscribe';

// The route resolves the REAL pa/dist mint via deps.repoRoot — the fixture
// points it at the actual repo root so the mint's default module loader finds
// the built projects/voice-inbox/dist (dist/tests → four ups to the repo root).
const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..', '..', '..', '..');

// --- fixtures -----------------------------------------------------------------------

interface Fixture {
  dir: string;
  db: ReturnType<typeof openLedger>;
  config: VoiceInboxConfig;
  deps: RouteDeps;
  handle: ReturnType<typeof createRouter>;
  cleanup: () => void;
}

function makeFixture(): Fixture {
  const dir = mkdtempSync(join(tmpdir(), 'voice-inbox-retranscribe-'));
  const db = openLedger(join(dir, 'ledger.sqlite'));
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
    repoRoot: REPO_ROOT,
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
      try {
        db.close();
      } catch {
        /* already closed */
      }
      rmSync(dir, { recursive: true, force: true });
    },
  };
}

/** Seed a tenant + session directly; returns a Bearer auth header. */
function seedSession(fx: Fixture, telegramUserId: number, chatId: number, name: string): { auth: string; tenantId: string } {
  const tenant = upsertTenant(fx.db, {
    telegramUserId,
    telegramChatId: chatId,
    displayName: name,
  });
  const { token } = createSession(fx.db, tenant.tenant_id, 168);
  return { auth: `Bearer ${token}`, tenantId: tenant.tenant_id };
}

interface ReqOptions {
  auth?: string;
}

function makeReq(fx: Fixture, method: string, path: string, opts: ReqOptions = {}): ApiRequest {
  const url = new URL(path, 'http://127.0.0.1');
  const headers: Record<string, string | string[] | undefined> = {};
  if (opts.auth) headers['authorization'] = opts.auth;
  return {
    method,
    pathname: url.pathname,
    query: url.searchParams,
    headers,
    body: Buffer.alloc(0),
    remoteAddress: '203.0.113.9',
  };
}

/** A transcribe_failed voice task with (unless `audio: false`) its recording
 *  on file — the exact predecessor shape a retranscribe is FOR. */
function seedFailedVoiceTask(fx: Fixture, tenantId: string, opts: { audio?: boolean } = {}): string {
  const task = createTask(fx.db, tenantId, {
    source: 'voice',
    requestText: VOICE_TRANSCRIBING_PLACEHOLDER,
    initialState: 'transcribing',
  });
  transitionTask(fx.db, tenantId, task.task_id, 'transcribe_failed', {
    eventKind: 'task.failed',
    eventPayload: { reason: 'seeded' },
  });
  if (opts.audio !== false) {
    const taskDir = join(fx.deps.filesDir, task.task_id);
    mkdirSync(taskDir, { recursive: true });
    writeFileSync(join(taskDir, 'audio.webm'), Buffer.alloc(9 * 1024, 0x41));
  }
  return task.task_id;
}

function taskRow(fx: Fixture, taskId: string): Record<string, unknown> {
  return fx.db.prepare('SELECT * FROM tasks WHERE task_id = ?').get(taskId) as Record<string, unknown>;
}

function allTaskRows(fx: Fixture): Record<string, unknown>[] {
  return fx.db.prepare('SELECT * FROM tasks').all() as Record<string, unknown>[];
}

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

// --- suites --------------------------------------------------------------------------

describe('POST /tasks/:id/retranscribe', () => {
  it('success: transcribe_failed task with audio mints a transcribing retryOf successor carrying the original request text and audio', async () => {
    const fx = makeFixture();
    try {
      const { auth, tenantId } = seedSession(fx, 4242, -100999, 'Operator');
      const predId = seedFailedVoiceTask(fx, tenantId);

      const res = await fx.handle(makeReq(fx, 'POST', `/api/v1/tasks/${predId}/retranscribe`, { auth }));
      assert.equal(res.status, 200);
      const body = res.body as { ok: true; task_id: string; state: string; retry_of: string };
      assert.equal(body.ok, true);
      assert.equal(body.state, 'transcribing');
      assert.equal(body.retry_of, predId);
      const succId = body.task_id;
      assert.match(succId, /^vi-[0-9a-f]{12}$/);
      assert.notEqual(succId, predId);

      // Direct ledger read — the successor's full shape.
      const succ = taskRow(fx, succId);
      assert.equal(succ['state'], 'transcribing', 'the successor is born transcribing');
      assert.equal(succ['source'], 'voice');
      assert.equal(succ['request_text'], VOICE_TRANSCRIBING_PLACEHOLDER, 'the original request text rides along');
      assert.equal(succ['transcript'], null, 'there is no transcript — that is the point');
      assert.equal(succ['conversation_id'], taskRow(fx, predId)['conversation_id']);
      assert.equal(taskRow(fx, predId)['retried_by'], succId, 'the failed row points at its retry');
      assert.equal(taskRow(fx, predId)['state'], 'transcribe_failed', 'the failed row stays terminal');

      // The task.received event records retry_of.
      const received = fx.db
        .prepare("SELECT payload_json FROM events WHERE task_id = ? AND kind = 'task.received'")
        .get(succId) as { payload_json: string } | undefined;
      assert.ok(received, 'the successor carries a task.received event');
      assert.equal(JSON.parse(received.payload_json)['retry_of'], predId);

      // The ORIGINAL audio was copied into the successor's files dir.
      assert.equal(
        readFileSync(join(fx.deps.filesDir, succId, 'audio.webm')).length,
        readFileSync(join(fx.deps.filesDir, predId, 'audio.webm')).length,
        'the audio was copied into the successor files dir'
      );

      // The transcribe-first route entry was appended for the successor.
      const entries = routeQueueLines(fx).filter((l) => l['task_id'] === succId);
      assert.equal(entries.length, 1, 'exactly one route-queue append for the successor');
      assert.equal(entries[0]['chat_id'], -1001234567890);
      assert.equal(entries[0]['thread_id'], 1040);
    } finally {
      fx.cleanup();
    }
  });

  it('a second retranscribe of the same predecessor refuses on the retried_by guard: no second successor', async () => {
    const fx = makeFixture();
    try {
      const { auth, tenantId } = seedSession(fx, 4242, -100999, 'Operator');
      const predId = seedFailedVoiceTask(fx, tenantId);

      const first = await fx.handle(makeReq(fx, 'POST', `/api/v1/tasks/${predId}/retranscribe`, { auth }));
      assert.equal(first.status, 200);
      const succId = (first.body as { task_id: string }).task_id;

      const second = await fx.handle(makeReq(fx, 'POST', `/api/v1/tasks/${predId}/retranscribe`, { auth }));
      assert.equal(second.status, 409);
      assert.deepEqual(second.body, { ok: false, error: 'retranscribe refused: already-retried' });

      const rows = allTaskRows(fx);
      assert.equal(rows.length, 2, 'no second successor row was minted');
      assert.ok(rows.every((r) => r['task_id'] === predId || r['task_id'] === succId));
      assert.equal(routeQueueLines(fx).filter((l) => l['task_id'] === succId).length, 1, 'no second route append');
    } finally {
      fx.cleanup();
    }
  });

  it('a wrong-state task (received or done) is a standard 409 with no mint', async () => {
    const fx = makeFixture();
    try {
      const { auth, tenantId } = seedSession(fx, 4242, -100999, 'Operator');

      const receivedTask = createTask(fx.db, tenantId, { source: 'voice', requestText: 'plain request' });
      const resReceived = await fx.handle(
        makeReq(fx, 'POST', `/api/v1/tasks/${receivedTask.task_id}/retranscribe`, { auth })
      );
      assert.equal(resReceived.status, 409);
      assert.deepEqual(resReceived.body, { ok: false, error: 'task is not transcribe_failed' });

      const doneTask = createTask(fx.db, tenantId, { source: 'voice', requestText: 'plain request' });
      transitionTask(fx.db, tenantId, doneTask.task_id, 'routed', {
        eventKind: 'task.routed',
        routedTo: '-1001234567890_2002',
        routingReason: 'test',
      });
      transitionTask(fx.db, tenantId, doneTask.task_id, 'done', { eventKind: 'task.completed' });
      const resDone = await fx.handle(
        makeReq(fx, 'POST', `/api/v1/tasks/${doneTask.task_id}/retranscribe`, { auth })
      );
      assert.equal(resDone.status, 409);
      assert.deepEqual(resDone.body, { ok: false, error: 'task is not transcribe_failed' });

      assert.equal(allTaskRows(fx).length, 2, 'no successor was minted for either wrong-state task');
      assert.equal(routeQueueLines(fx).length, 0, 'no route entry was appended');
    } finally {
      fx.cleanup();
    }
  });

  it('a transcribe_failed task with no recording on file is a standard 409 with no mint', async () => {
    const fx = makeFixture();
    try {
      const { auth, tenantId } = seedSession(fx, 4242, -100999, 'Operator');
      const predId = seedFailedVoiceTask(fx, tenantId, { audio: false });

      const res = await fx.handle(makeReq(fx, 'POST', `/api/v1/tasks/${predId}/retranscribe`, { auth }));
      assert.equal(res.status, 409);
      assert.deepEqual(res.body, { ok: false, error: 'no recording on file' });
      assert.equal(allTaskRows(fx).length, 1, 'no successor was minted');
    } finally {
      fx.cleanup();
    }
  });

  it('a foreign tenant retranscribing another tenant’s task is the bare cross-tenant 404', async () => {
    const fx = makeFixture();
    try {
      const owner = seedSession(fx, 4242, -100999, 'Owner');
      const predId = seedFailedVoiceTask(fx, owner.tenantId);
      const { auth: foreignAuth } = seedSession(fx, 9999, -100888, 'Foreigner');

      const res = await fx.handle(makeReq(fx, 'POST', `/api/v1/tasks/${predId}/retranscribe`, { auth: foreignAuth }));
      assert.equal(res.status, 404);
      assert.deepEqual(res.body, { ok: false, error: 'not found' });
      assert.equal(allTaskRows(fx).length, 1, 'no successor was minted');
    } finally {
      fx.cleanup();
    }
  });

  it('unauthenticated is the pinned 401', async () => {
    const fx = makeFixture();
    try {
      const res = await fx.handle(makeReq(fx, 'POST', '/api/v1/tasks/vi-aaaaaaaaaaaa/retranscribe'));
      assert.equal(res.status, 401);
      assert.deepEqual(res.body, UNAUTHORIZED);
    } finally {
      fx.cleanup();
    }
  });
});
