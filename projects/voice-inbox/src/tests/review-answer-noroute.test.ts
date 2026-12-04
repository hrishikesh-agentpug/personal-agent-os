/**
 * review-answer-noroute — the self-improver approval-thread E2E's voice-inbox
 * half (2026-09-28 approval wave, WP-5; spec §5 WP-5).
 *
 * The nightly review's decision task is created with `routed_to` NULL and
 * `worker_dispatch_id` NULL, so the operator's form answer must NEVER become a
 * route-queue steer. These tests drive the REAL answer path
 * (`POST /api/v1/tasks/:id/inputs/:requestId` through `createRouter`, the
 * routes.test.ts harness pattern) and prove the contract by its observable:
 *
 *  - a task with `routed_to` NULL answers cleanly and leaves NO route-queue
 *    file behind (the steer is skipped with `steer_skipped_reason:
 *    'no-routed-to'` inside answerAndResume);
 *  - the + routed control case (a task that DID route) answers and leaves
 *    exactly one `kind:"steer"` route-queue entry — proving the no-route
 *    assertion above can fail, i.e. the check discriminates.
 *
 * The can-fail proof neuters the steer gate in src/answer-resume.ts (always
 * skip) and rebuilds: the + routed control case then fails (no queue file).
 */

import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'path';
import { createRouter, type ApiRequest, type RouteDeps } from '../routes.js';
import type { VoiceInboxConfig } from '../config.js';
import { createInputRequest, createTask, openLedger, transitionTask, upsertTenant } from '../ledger.js';
import { createSession } from '../identity.js';

// Session tokens are JWTs — pin the signing secret (get-or-create would
// otherwise write the real ~/.pa/voice-inbox/jwt-secret).
process.env.VOICE_INBOX_JWT_SECRET = 'vi-test-jwt-secret-review-noroute';

// --- fixtures -----------------------------------------------------------------------

interface Fixture {
  dir: string;
  db: ReturnType<typeof openLedger>;
  deps: RouteDeps;
  handle: ReturnType<typeof createRouter>;
  cleanup: () => void;
}

function makeFixture(): Fixture {
  const dir = mkdtempSync(join(tmpdir(), 'voice-inbox-review-noroute-'));
  const db = openLedger(join(dir, 'ledger.sqlite'));
  writeFileSync(
    join(dir, 'telegram-topic-names.json'),
    JSON.stringify({
      '-1001234567890': {
        0: { name: 'General', description: '' },
        2002: { name: 'Errands', description: '' },
      },
    }),
    'utf8'
  );
  const config: VoiceInboxConfig = {
    port: 8787,
    inboxTopic: '-1001234567890_0',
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
function seedSession(fx: Fixture, telegramUserId: number, chatId: number, name: string): string {
  const tenant = upsertTenant(fx.db, {
    telegramUserId,
    telegramChatId: chatId,
    displayName: name,
  });
  const { token } = createSession(fx.db, tenant.tenant_id, 168);
  return `Bearer ${token}`;
}

interface ReqOptions {
  auth?: string;
  json?: unknown;
}

function makeReq(fx: Fixture, method: string, path: string, opts: ReqOptions = {}): ApiRequest {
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

/** The review form's single step (the opener preselects "Later" on every step). */
const FORM_PARAMS = {
  steps: [
    {
      id: 's1',
      title: 'Change to Skill target 1',
      decide: 'This change was made automatically to an important skill. Keep it, or put things back the way they were.',
      options: [
        { label: 'Keep', note: 'Keep the change as it is.' },
        { label: 'Undo', note: 'Put things back the way they were before this change.' },
        { label: 'Later', note: 'Decide another day. The change stays for now.' },
      ],
      preselected: 'Later',
    },
  ],
};

/**
 * Create a task + form input request. `routedTo` absent ⇒ the task reaches
 * `running` with `routed_to` NULL (the decision-task shape); present ⇒ the
 * + routed control shape.
 */
function makeReviewTaskWithForm(
  fx: Fixture,
  tenantId: string,
  routedTo?: string
): { taskId: string; requestId: string } {
  const task = createTask(fx.db, tenantId, { source: 'text', requestText: 'Decisions on the nightly suggestions' });
  transitionTask(fx.db, tenantId, task.task_id, 'routed', {
    eventKind: 'task.routed',
    ...(routedTo ? { routedTo, routingReason: 'test' } : {}),
  });
  transitionTask(fx.db, tenantId, task.task_id, 'running', {
    eventKind: 'task.progress',
    eventPayload: { step: 'review' },
  });
  const created = createInputRequest(fx.db, tenantId, task.task_id, {
    kind: 'form',
    prompt: 'Choose what to do with each suggestion. Anything left on Later comes back in the next nightly review.',
    params: FORM_PARAMS,
  });
  return { taskId: task.task_id, requestId: created.request.request_id };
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

describe('review answer — no-routed-to steer skip (WP-5)', () => {
  it('a decision-task answer (routed_to NULL) leaves NO route-queue file', async () => {
    const fx = makeFixture();
    try {
      const auth = seedSession(fx, 424242, -1001234567890, 'Op');
      const { taskId, requestId } = makeReviewTaskWithForm(fx, 't-424242');
      // The decision-task shape: running with routed_to NULL.
      const row = fx.db.prepare('SELECT routed_to, worker_dispatch_id FROM tasks WHERE task_id = ?').get(taskId) as {
        routed_to: string | null;
        worker_dispatch_id: string | null;
      };
      assert.equal(row.routed_to, null, 'the decision task is created with routed_to NULL');
      assert.equal(row.worker_dispatch_id, null, 'the decision task is created with worker_dispatch_id NULL');

      const res = await fx.handle(
        makeReq(fx, 'POST', `/api/v1/tasks/${taskId}/inputs/${requestId}`, {
          auth,
          json: { kind: 'form', answers: { s1: 'Keep' } },
        })
      );
      assert.equal(res.status, 200);
      assert.deepEqual(res.body, { ok: true, status: 'answered' });

      // The answer landed (file + pointer + status), and the steer was skipped:
      // no route-queue file exists at all.
      const answerPath = join(fx.deps.answersDir, taskId, `${requestId}.txt`);
      // The stored answer is the canonical steps+files envelope (the form
      // file-uploads contract, contracts.ts validateInputAnswer) — this test
      // pins the steer SKIP, not the envelope (form-set.test.ts owns that).
      assert.equal(readFileSync(answerPath, 'utf8'), JSON.stringify({ steps: { s1: 'Keep' }, files: {} }));
      const request = fx.db
        .prepare('SELECT status, answer_pointer FROM input_requests WHERE request_id = ?')
        .get(requestId) as { status: string; answer_pointer: string };
      assert.equal(request.status, 'answered');
      assert.equal(request.answer_pointer, answerPath);
      assert.equal(existsSync(fx.deps.routeQueuePath), false, 'a no-routed-to answer must never become a route-queue steer');
    } finally {
      fx.cleanup();
    }
  });

  it('+ routed control: a routed task\'s answer queues exactly one steer (proves the check can fail)', async () => {
    const fx = makeFixture();
    try {
      const auth = seedSession(fx, 424242, -1001234567890, 'Op');
      const { taskId, requestId } = makeReviewTaskWithForm(fx, 't-424242', '-1001234567890_2002');

      const res = await fx.handle(
        makeReq(fx, 'POST', `/api/v1/tasks/${taskId}/inputs/${requestId}`, {
          auth,
          json: { kind: 'form', answers: { s1: 'Keep' } },
        })
      );
      assert.equal(res.status, 200);
      assert.deepEqual(res.body, { ok: true, status: 'answered' });

      // The control: a routed task's answer DOES queue exactly one steer —
      // so the no-route assertion above is a real discriminator, not a vacuous
      // "the queue file is never written" check.
      const lines = routeQueueLines(fx);
      assert.equal(lines.length, 1, 'a routed task\'s answer queues exactly one steer');
      const entry = lines[0];
      assert.equal(entry.task_id, taskId);
      assert.equal(entry.tenant_id, 't-424242');
      assert.equal(entry.chat_id, -1001234567890);
      assert.equal(entry.thread_id, 2002);
      assert.equal(entry.kind, 'steer');
      // Phase B (B-D13): an answer steers in its own mode, never folded or redirected.
      assert.equal(entry.steer_mode, 'answer');
    } finally {
      fx.cleanup();
    }
  });
});
