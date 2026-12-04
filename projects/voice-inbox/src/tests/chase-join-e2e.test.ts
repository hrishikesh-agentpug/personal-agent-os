/**
 * WP-G8 part A (glance-steer-fixes, 2026-11-10): a helper turn waits on the
 * operator's question; the operator sends "Where are we on this now?" into
 * the conversation. A conversation is one line of work: the join never
 * supersede-cancels the pending question (the landing supersedes, covered by
 * the python half, Part B). End to end over a real ledger: the question
 * survives the join, Glance (pa's built dist + the REAL task_complete.py)
 * answers it, and no helper-start line is queued for it.
 */

// PA_HOME and friends must be pinned ABOVE every other import.
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
process.env.PA_HOME = mkdtempSync(join(tmpdir(), 'vi-chase-join-e2e-'));
process.env.PA_NOTIFY_DISABLED = '1';
process.env.PA_ATTENTION_LOG = join(process.env.PA_HOME, 'attention.jsonl');
process.env.VOICE_INBOX_JWT_SECRET = 'vi-test-jwt-secret-chase-join-e2e';
for (const k of ['TYPESAFE_API_KEY', 'GROQ_API_KEY', 'PA_WORKER_DISPATCH_ID', 'PA_WORKER_CLI', 'PA_WORKER_MODEL', 'PA_WORKER_EFFORT']) delete process.env[k];

import { describe, it, after } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, readFileSync, readdirSync, rmSync } from 'node:fs';
import { dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  createInputRequest,
  createTask,
  getTask,
  listInputRequests,
  openLedger,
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
  routeQueuePath: join(HOME, 'voice-inbox', 'route-queue.jsonl'),
  topicNamesPath: join(HOME, 'telegram-topic-names.json'),
  answersDir: join(HOME, 'answers'),
  filesDir: join(HOME, 'files'),
};
const tenant = upsertTenant(db, { telegramUserId: 424242, telegramChatId: -1001234567890, displayName: 'Op' });
const TENANT = tenant.tenant_id;
const { token } = createSession(db, TENANT, 168);
const handle = createRouter(deps);

function post(path: string, body: unknown): ApiRequest {
  const url = new URL(path, 'http://127.0.0.1');
  return {
    method: 'POST',
    pathname: url.pathname,
    query: url.searchParams,
    headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
    body: Buffer.from(JSON.stringify(body), 'utf8'),
  };
}

/** Route-queue lines naming the task. Creating a task always writes its one
 *  placement marker ("awaiting placement"); a helper start would add more. */
function queueLinesFor(taskId: string): string[] {
  const dir = join(HOME, 'voice-inbox');
  const files = readdirSync(dir).filter((f) => f.includes('route-queue')).map((f) => join(dir, f));
  return files.flatMap((f) => readFileSync(f, 'utf8').split(String.fromCharCode(10)).filter((l) => l.includes(taskId)));
}

after(() => {
  try { db.close(); } catch { /* already closed */ }
  rmSync(HOME, { recursive: true, force: true });
});

describe('WP-G8 chase join end to end', () => {
  it('"Where are we on this now?" keeps the helper question pending and is answered by Glance', async () => {
    const R = createTask(db, TENANT, { source: 'text', requestText: 'Book the flight to Pune for Friday.' }).task_id;
    transitionTask(db, TENANT, R, 'routed', { eventKind: 'task.routed', routedTo: '0_5' });
    transitionTask(db, TENANT, R, 'running', { eventKind: 'task.progress' });
    createInputRequest(db, TENANT, R, { kind: 'choice', prompt: 'Morning or evening flight?', params: { options: ['Morning', 'Evening'] } });
    assert.equal(getTask(db, TENANT, R)!.state, 'awaiting_input');

    const res = await handle(post('/api/v1/tasks', { text: 'Where are we on this now?', continues: R }));
    assert.equal(res.status, 200, JSON.stringify(res.body));
    const P = (res.body as { task_id: string }).task_id;

    assert.equal(getTask(db, TENANT, R)!.state, 'awaiting_input', 'join must not cancel the waiting turn');
    const reqs = listInputRequests(db, TENANT, R);
    assert.equal(reqs.length, 1);
    assert.equal(reqs[0].status, 'pending', 'the helper question stays pending');

    const action = await import('../../../../pa/dist/src/lib/voice-inbox-typed-route-action.js');
    const outcome = (await action.routeVoiceInboxTaskTyped(
      P,
      { caller: 'e2e', repoRoot, ledgerPath, fileConfig: { keywordTopics: {}, inboxTopic: '0_0', defaultTopic: '0_0' } },
      {
        claimFn: async () => ({ release: async () => {} }),
        conversationTopicFn: () => '0_5',
        readRegistryFn: () => [{ chatId: '0', threadId: 5, key: '0_5', name: 'Work', legacyString: false }],
      }
    )) as unknown as { noRoute?: { reason: string } };
    assert.equal(outcome.noRoute?.reason, 'glance-answer', `outcome ${JSON.stringify(outcome)}`);

    const p = getTask(db, TENANT, P)!;
    assert.equal(p.state, 'done');
    assert.ok(String(p.result_summary).startsWith('It is waiting for your answer: Morning or evening flight?'), String(p.result_summary));
    assert.equal(getTask(db, TENANT, R)!.state, 'awaiting_input');
    assert.equal(listInputRequests(db, TENANT, R)[0].status, 'pending');
    const lines = queueLinesFor(P);
    assert.equal(lines.length, 1, `only the placement marker is queued: ${lines.join(' | ')}`);
    // Creating a task always queues its placement marker, and this test never
    // drains it, so that one line is expected. Any extra line (routed text, an
    // injection entry) would mean a helper was started for the follow-up.
    assert.ok(lines[0].includes('awaiting placement'), 'the one remaining line is the creation-time placement marker');
  });
});
