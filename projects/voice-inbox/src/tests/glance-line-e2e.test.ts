/**
 * WP-X1 (glance-steer-fixes, 2026-11-10): the Glance line, end to end across
 * the four owners — pa Glance (answer + target), the REAL task_complete.py
 * (--glance-for), the voice-inbox server (glance_lines, not-a-turn) — over a
 * real ledger. A running turn, a queued follow-up and a status check produce
 * one work-log line on the running turn, no extra turn, an unchanged status,
 * and Ready when the real answer lands. No runScript stub: the real script runs.
 */

// PA_HOME and friends must be pinned ABOVE every other import (the
// glance-endpoint.test.ts idiom) — pa resolves them per call.
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
process.env.PA_HOME = mkdtempSync(join(tmpdir(), 'vi-glance-e2e-'));
process.env.PA_NOTIFY_DISABLED = '1';
process.env.PA_ATTENTION_LOG = join(process.env.PA_HOME, 'attention.jsonl');
process.env.VOICE_INBOX_JWT_SECRET = 'vi-test-jwt-secret-glance-e2e';
for (const k of ['TYPESAFE_API_KEY', 'GROQ_API_KEY', 'PA_WORKER_DISPATCH_ID', 'PA_WORKER_CLI', 'PA_WORKER_MODEL', 'PA_WORKER_EFFORT']) delete process.env[k];

import { describe, it, after } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, rmSync } from 'node:fs';
import { dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  appendEvent,
  createTask,
  openLedger,
  setConversationViewed,
  summarizeConversationById,
  transitionTask,
  upsertTenant,
} from '../ledger.js';
import { createRouter, type ApiRequest, type RouteDeps } from '../routes.js';
import type { VoiceInboxConfig } from '../config.js';
import { createSession } from '../identity.js';

const HOME = process.env.PA_HOME as string;

function findRepoRoot(): string {
  let dir = dirname(fileURLToPath(import.meta.url));
  for (let i = 0; i < 12; i += 1) {
    if (existsSync(join(dir, 'projects', 'voice-inbox'))) return dir;
    const up = dirname(dir);
    if (up === dir) break;
    dir = up;
  }
  throw new Error('repo root not found');
}
const repoRoot = findRepoRoot();

mkdirSync(join(HOME, 'voice-inbox'), { recursive: true });
const ledgerPath = join(HOME, 'voice-inbox', 'ledger.sqlite');
const db = openLedger(ledgerPath);
const config: VoiceInboxConfig = {
  port: 8787,
  inboxTopic: '-1001234567890_1040',
  sessionTtlHours: 168,
  pairingTtlMinutes: 10,
};
const deps: RouteDeps = {
  db,
  config,
  repoRoot,
  pairingCodesPath: join(HOME, 'pairing-codes.json'),
  routeQueuePath: join(HOME, 'route-queue.jsonl'),
  topicNamesPath: join(HOME, 'telegram-topic-names.json'),
  answersDir: join(HOME, 'answers'),
  filesDir: join(HOME, 'files'),
};
const tenant = upsertTenant(db, { telegramUserId: 424242, telegramChatId: -1001234567890, displayName: 'Op' });
const TENANT = tenant.tenant_id;
const { token } = createSession(db, TENANT, 168);
const handle = createRouter(deps);
const auth = `Bearer ${token}`;

type Row = Record<string, unknown>;

function req(method: string, path: string): ApiRequest {
  const url = new URL(path, 'http://127.0.0.1');
  return { method, pathname: url.pathname, query: url.searchParams, headers: { authorization: auth }, body: Buffer.alloc(0) };
}

async function detail(conversationId: string): Promise<Row> {
  const res = await handle(req('GET', `/api/v1/conversations/${conversationId}`));
  assert.equal(res.status, 200);
  return (res.body as { conversation: Row }).conversation;
}

function sleepMs(ms: number): void {
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
}

function startRunning(text: string): string {
  const task = createTask(db, TENANT, { source: 'text', requestText: text });
  transitionTask(db, TENANT, task.task_id, 'routed', { eventKind: 'task.routed', routedTo: '0_5' });
  transitionTask(db, TENANT, task.task_id, 'running', { eventKind: 'task.progress' });
  return task.task_id;
}

const typedCtx = () => ({
  caller: 'e2e',
  repoRoot,
  ledgerPath,
  fileConfig: { keywordTopics: {}, inboxTopic: '0_0', defaultTopic: '0_0' },
});
const typedDeps = {
  claimFn: async () => ({ release: async () => {} }),
  conversationTopicFn: () => '0_5',
  readRegistryFn: () => [{ chatId: '0', threadId: 5, key: '0_5', name: 'Work', legacyString: false }],
}; // NO runScript: the REAL task_complete.py runs

after(() => {
  try { db.close(); } catch { /* already closed */ }
  rmSync(HOME, { recursive: true, force: true });
});

describe('WP-X1 Glance line end to end', () => {
  it('E1: a status check on a running turn with queued work writes one line on the running turn, no extra turn, status unchanged', async () => {
    const action = await import('../../../../pa/dist/src/lib/voice-inbox-typed-route-action.js');
    const R = startRunning('Migrate the ledger to the new store.');
    appendEvent(db, TENANT, R, 'task.progress', { payload: { step: 'Copying rows.' } });
    const Q = createTask(db, TENANT, { source: 'text', requestText: 'Also check the NAS.', conversationId: R }).task_id;
    transitionTask(db, TENANT, Q, 'routed', { eventKind: 'task.routed', routedTo: '0_5' });
    appendEvent(db, TENANT, Q, 'task.progress', { payload: { steer_outcome: 'queued' } });
    const baseline = summarizeConversationById(db, TENANT, R)!.status;
    const P = createTask(db, TENANT, { source: 'text', requestText: 'Where are we on this now?', conversationId: R }).task_id;

    const outcome = (await action.routeVoiceInboxTaskTyped(P, typedCtx(), typedDeps)) as unknown as Row;
    assert.equal((outcome.noRoute as Row | undefined)?.reason, 'glance-answer', `outcome ${JSON.stringify(outcome)}`);
    assert.equal(outcome.kind, 'placed', `outcome ${JSON.stringify(outcome)}`);

    const pCompleted = db
      .prepare("SELECT payload_json FROM events WHERE task_id = ? AND kind = 'task.completed' ORDER BY event_id DESC LIMIT 1")
      .get(P) as { payload_json: string | null } | undefined;
    const payload = JSON.parse(pCompleted?.payload_json ?? '{}') as Row;
    assert.equal(payload.glance, true, 'P task.completed payload.glance');
    assert.equal(payload.glance_for, R, 'P task.completed payload.glance_for');

    const conv = await detail(R);
    const tasks = conv.tasks as Row[];
    assert.deepEqual(tasks.map((t) => t.task_id), [R, Q]);
    const lines = tasks[0].glance_lines as Row[];
    assert.equal(lines?.length, 1, 'running turn carries exactly one glance line');
    assert.equal(lines[0].question, 'Where are we on this now?');
    const answer = String(lines[0].answer);
    assert.ok(answer.includes('Copying rows.'), answer);
    assert.ok(answer.includes('is queued behind the running work.'), answer);
    assert.deepEqual(tasks[1].glance_lines, []);
    assert.equal(conv.status, baseline);

    const attention = process.env.PA_ATTENTION_LOG as string;
    assert.ok(!existsSync(attention) || readFileSync(attention, 'utf8').trim() === '', 'no attention signal');
  });

  it('E2: the real answer still reads Ready after a glance answer and a viewed mark (U1)', async () => {
    const action = await import('../../../../pa/dist/src/lib/voice-inbox-typed-route-action.js');
    const R2 = startRunning('Migrate the second ledger.');
    const P2 = createTask(db, TENANT, { source: 'text', requestText: 'status', conversationId: R2 }).task_id;
    const outcome = (await action.routeVoiceInboxTaskTyped(P2, typedCtx(), typedDeps)) as unknown as Row;
    assert.equal((outcome.noRoute as Row | undefined)?.reason, 'glance-answer', `outcome ${JSON.stringify(outcome)}`);

    setConversationViewed(db, TENANT, R2, { now: new Date() });
    sleepMs(30);
    const run = spawnSync(
      process.env.PYTHON ?? 'python',
      [
        join(repoRoot, 'projects/voice-inbox/scripts/task_complete.py'),
        '--task', R2,
        '--summary', 'The migration finished.\n\nAll rows moved.',
        '--short', 'Migration finished.',
      ],
      { env: process.env, encoding: 'utf8', windowsHide: true }
    );
    assert.equal(run.status, 0, `task_complete.py exit ${run.status}: ${run.stderr}${run.stdout}`);
    const conv = await detail(R2);
    assert.equal(conv.status, 'ready');
  });
});
