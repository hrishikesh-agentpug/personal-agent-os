/**
 * Follow-ups v2 — the HTTP edge (docs/followups-v2-design.md §10): POST /tasks
 * into a busy pwa conversation registers a follow-up (no supersede, no steer
 * mode, no placement entry); `intent` is validated; the conversation detail
 * carries each follow-up's public state; POST /followups/:id/actions is
 * idempotent by action_id; cancelling a waiting follow-up removes only it.
 * With the engine absent every send takes the legacy path, byte for byte.
 */

// PA_HOME and friends must be pinned ABOVE every other import.
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
process.env.PA_HOME = mkdtempSync(join(tmpdir(), 'vi-fu-routes-'));
process.env.PA_NOTIFY_DISABLED = '1';
process.env.PA_ATTENTION_LOG = join(process.env.PA_HOME, 'attention.jsonl');
process.env.VOICE_INBOX_JWT_SECRET = 'vi-test-jwt-secret-fu-routes';
for (const k of ['TYPESAFE_API_KEY', 'GROQ_API_KEY', 'PA_WORKER_DISPATCH_ID', 'PA_WORKER_CLI', 'PA_WORKER_MODEL', 'PA_WORKER_EFFORT']) delete process.env[k];

import { describe, it, after } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, readFileSync, readdirSync, rmSync } from 'node:fs';
import { dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createInputRequest, createTask, getTask, listInputRequests, openLedger, transitionTask, upsertTenant } from '../ledger.js';
import { createRouter, type ApiRequest, type RouteDeps } from '../routes.js';
import { loadConfig, type VoiceInboxConfig } from '../config.js';
import { writeFileSync } from 'node:fs';
import { createSession } from '../identity.js';
import { createFollowupEngine, type FollowupEngineDeps } from '../followup-engine.js';
import { findFollowupAction, getFollowup, recordFollowupAction } from '../followups.js';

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
  inboxTopic: '0_1',
  sessionTtlHours: 168,
  pairingTtlMinutes: 10,
};
const store = await import('../../../../pa/dist/src/lib/lane-engine/thread-store.js');
const engine = createFollowupEngine({
  db,
  store,
  signalInterrupt: () => {},
  clearInterrupt: () => {},
  isInFlight: () => false,
  stopWorker: async () => 0,
  pump: async () => {},
  fire: async () => {},
  classify: async () => ({ kind: 'queue', by: 'fallback', reason: 'assistant unavailable' }),
  answer: async () => ({ ack: true, summary: 'Acknowledged.', short: 'Acknowledged.', by: 'template', source: 'From the progress log' }),
  completeGlance: async () => true,
  answerInput: async () => true,
  releaseToPlacement: async () => true,
  repoRoot,
  workdirFor: (key) => join(HOME, 'topic-brains', key),
  undoMs: 10_000,
  log: () => {},
} as FollowupEngineDeps);

const routeQueuePath = join(HOME, 'voice-inbox', 'route-queue.jsonl');
const deps: RouteDeps = {
  db,
  config,
  repoRoot,
  followups: engine,
  pairingCodesPath: join(HOME, 'pairing-codes.json'),
  routeQueuePath,
  topicNamesPath: join(HOME, 'telegram-topic-names.json'),
  answersDir: join(HOME, 'answers'),
  filesDir: join(HOME, 'files'),
};
const tenant = upsertTenant(db, { telegramUserId: 424242, telegramChatId: -1001234567890, displayName: 'Op' });
const TENANT = tenant.tenant_id;
const { token } = createSession(db, TENANT, 168);
const handle = createRouter(deps);

function request(method: string, path: string, body?: unknown): ApiRequest {
  const url = new URL(path, 'http://127.0.0.1');
  return {
    method,
    pathname: url.pathname,
    query: url.searchParams,
    headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
    body: body === undefined ? Buffer.alloc(0) : Buffer.from(JSON.stringify(body), 'utf8'),
  };
}

function queueLinesFor(taskId: string): string[] {
  const dir = join(HOME, 'voice-inbox');
  const files = readdirSync(dir).filter((f) => f.includes('route-queue')).map((f) => join(dir, f));
  return files.flatMap((f) => readFileSync(f, 'utf8').split('\n').filter((l) => l.includes(taskId)));
}

function running(text: string, lane = '0_5'): string {
  const R = createTask(db, TENANT, { source: 'text', requestText: text }).task_id;
  transitionTask(db, TENANT, R, 'routed', { eventKind: 'task.routed', routedTo: lane });
  transitionTask(db, TENANT, R, 'running', { eventKind: 'task.progress' });
  return R;
}

after(() => {
  try { db.close(); } catch { /* already closed */ }
  rmSync(HOME, { recursive: true, force: true });
});

describe('follow-ups v2 — routes', () => {
  it('R1 a message into busy pwa work is a follow-up: registered with the pick, no placement entry, nothing superseded', async () => {
    const R = running('Set up the deploy');
    createInputRequest(db, TENANT, R, { kind: 'text', prompt: 'Which AWS account?', params: {} });
    const res = await handle(request('POST', '/api/v1/tasks', { text: 'actually use staging', continues: R, intent: 'redirect' }));
    assert.equal(res.status, 200, JSON.stringify(res.body));
    const F = (res.body as { task_id: string }).task_id;
    const row = getFollowup(db, TENANT, F)!;
    assert.equal(row.requested, 'redirect');
    assert.equal(row.state, 'new');
    assert.equal(getTask(db, TENANT, F)!.steer_mode ?? null, null, 'no steer mode rides a v2 follow-up');
    assert.deepEqual(queueLinesFor(F), [], 'the engine owns it: no placement entry');
    assert.equal(getTask(db, TENANT, R)!.state, 'awaiting_input', 'the waiting turn is never superseded at send (D2)');
    assert.equal(listInputRequests(db, TENANT, R)[0].status, 'pending');
  });

  it('R2 intent: an unknown value or a missing continues is a 400; the legacy steer field maps onto the pick', async () => {
    const R = running('Write the report');
    const bad = await handle(request('POST', '/api/v1/tasks', { text: 'x', continues: R, intent: 'later' }));
    assert.equal(bad.status, 400);
    const orphan = await handle(request('POST', '/api/v1/tasks', { text: 'x', intent: 'queue' }));
    assert.equal(orphan.status, 400);
    const legacy = await handle(request('POST', '/api/v1/tasks', { text: 'and the appendix', continues: R, steer: 'queue', shell: 'v231' }));
    assert.equal(legacy.status, 200, JSON.stringify(legacy.body));
    assert.equal(getFollowup(db, TENANT, (legacy.body as { task_id: string }).task_id)!.requested, 'queue');
    const auto = await handle(request('POST', '/api/v1/tasks', { text: 'how far along?', continues: R }));
    assert.equal(getFollowup(db, TENANT, (auto.body as { task_id: string }).task_id)!.requested, 'auto');
  });

  it('R3 the conversation detail carries each follow-up and the v2 flag', async () => {
    const R = running('Plan the offsite');
    const res = await handle(request('POST', '/api/v1/tasks', { text: 'and book the venue', continues: R, intent: 'queue' }));
    const F = (res.body as { task_id: string }).task_id;
    const d = await handle(request('GET', `/api/v1/conversations/${R}`));
    assert.equal(d.status, 200);
    const conv = (d.body as { conversation: { followups_v2: boolean; tasks: Array<{ task_id: string; followup?: { state: string; requested: string } }> } }).conversation;
    assert.equal(conv.followups_v2, true);
    const t = conv.tasks.find((x) => x.task_id === F)!;
    assert.equal(t.followup?.state, 'new');
    assert.equal(t.followup?.requested, 'queue');
    assert.equal(conv.tasks.find((x) => x.task_id === R)!.followup, undefined, 'the running turn itself is no follow-up');
  });

  it('R4 actions: validated, idempotent by action_id, and remove cancels only the message', async () => {
    const R = running('Refactor the auth module');
    const res = await handle(request('POST', '/api/v1/tasks', { text: 'also add tests', continues: R, intent: 'queue' }));
    const F = (res.body as { task_id: string }).task_id;
    assert.equal((await handle(request('POST', `/api/v1/followups/${F}/actions`, { action_id: 'short', action: 'remove' }))).status, 400);
    assert.equal((await handle(request('POST', `/api/v1/followups/${F}/actions`, { action_id: 'act-12345678', action: 'explode' }))).status, 400);
    assert.equal((await handle(request('POST', `/api/v1/followups/${F}/actions`, { action_id: 'act-12345678', action: 'make', to: 'later' }))).status, 400);
    assert.equal((await handle(request('GET', `/api/v1/followups/${F}/actions`))).status, 405);
    assert.equal((await handle(request('POST', '/api/v1/followups/vi-000000000000/actions', { action_id: 'act-12345678', action: 'remove' }))).status, 404);

    const first = await handle(request('POST', `/api/v1/followups/${F}/actions`, { action_id: 'act-remove-0001', action: 'remove' }));
    assert.equal(first.status, 200, JSON.stringify(first.body));
    assert.equal((first.body as { followup: { state: string } }).followup.state, 'removed');
    const again = await handle(request('POST', `/api/v1/followups/${F}/actions`, { action_id: 'act-remove-0001', action: 'remove' }));
    assert.deepEqual(again.body, first.body, 'a retried tap returns the stored result');
    assert.equal(getTask(db, TENANT, F)!.state, 'cancelled');
    assert.equal(getTask(db, TENANT, R)!.state, 'running', 'the work it waited behind is untouched');
  });

  it('R4b an action id is one tap PER TENANT: another tenant reusing the id gets its own result', () => {
    const other = upsertTenant(db, { telegramUserId: 515151, telegramChatId: -1001234567890, displayName: 'Other' }).tenant_id;
    recordFollowupAction(db, { tenantId: TENANT, actionId: 'act-shared-0001', taskId: 'vi-000000000001', action: 'remove', result: { who: 'first' } });
    recordFollowupAction(db, { tenantId: other, actionId: 'act-shared-0001', taskId: 'vi-000000000002', action: 'undo', result: { who: 'second' } });
    assert.deepEqual(findFollowupAction(db, TENANT, 'act-shared-0001')?.result, { who: 'first' });
    assert.deepEqual(findFollowupAction(db, other, 'act-shared-0001')?.result, { who: 'second' });
  });

  it('R5 cancelling a waiting follow-up is its remove action', async () => {
    const R = running('Migrate the tables');
    const res = await handle(request('POST', '/api/v1/tasks', { text: 'and vacuum after', continues: R, intent: 'queue' }));
    const F = (res.body as { task_id: string }).task_id;
    const c = await handle(request('POST', `/api/v1/tasks/${F}/cancel`, {}));
    assert.equal(c.status, 200, JSON.stringify(c.body));
    assert.equal(getFollowup(db, TENANT, F)!.state, 'removed');
    assert.equal(getTask(db, TENANT, R)!.state, 'running');
  });

  it('R5b a covered follow-up refuses an action: 409 already answered with the reply above', async () => {
    const R = running('Migrate the tables');
    const res = await handle(request('POST', '/api/v1/tasks', { text: 'and vacuum after', continues: R, intent: 'queue' }));
    const F = (res.body as { task_id: string }).task_id;
    db.prepare('UPDATE followups SET state = ?, version = version + 1 WHERE tenant_id = ? AND task_id = ?').run('covered', TENANT, F);
    const out = await handle(request('POST', `/api/v1/followups/${F}/actions`, { action_id: 'act-covered-0001', action: 'redirect_now' }));
    assert.equal(out.status, 409, JSON.stringify(out.body));
    assert.equal((out.body as { error: string }).error, 'already answered with the reply above');
    assert.equal(getTask(db, TENANT, R)!.state, 'running', 'the work it waited behind is untouched');
  });

  it('R6 a conversation that is not busy, or a Telegram-lane conversation, takes the ordinary path', async () => {
    const idle = createTask(db, TENANT, { source: 'text', requestText: 'Old question' }).task_id;
    transitionTask(db, TENANT, idle, 'routed', { eventKind: 'task.routed', routedTo: '0_5' });
    transitionTask(db, TENANT, idle, 'running', { eventKind: 'task.progress' });
    transitionTask(db, TENANT, idle, 'done', { eventKind: 'task.completed', resultSummary: 'ok' });
    const a = await handle(request('POST', '/api/v1/tasks', { text: 'next question', continues: idle }));
    const A = (a.body as { task_id: string }).task_id;
    assert.equal(getFollowup(db, TENANT, A), undefined);
    assert.ok(queueLinesFor(A).length > 0, 'placed as usual');

    const tg = running('Telegram work', '-1001234567890_77');
    const b = await handle(request('POST', '/api/v1/tasks', { text: 'and more', continues: tg }));
    const B = (b.body as { task_id: string }).task_id;
    assert.equal(getFollowup(db, TENANT, B), undefined, 'telegram lanes keep their own mechanism');
  });

  it('R7 with v2 off (no engine) a busy-conversation send is the legacy path', async () => {
    const legacy = createRouter({ ...deps, followups: undefined });
    const R = running('Write the summary');
    const res = await legacy(request('POST', '/api/v1/tasks', { text: 'and a title', continues: R }));
    assert.equal(res.status, 200);
    const T = (res.body as { task_id: string }).task_id;
    assert.equal(getFollowup(db, TENANT, T), undefined);
    assert.ok(queueLinesFor(T).length > 0);
    assert.equal((await legacy(request('POST', `/api/v1/followups/${T}/actions`, { action_id: 'act-12345678', action: 'remove' }))).status, 404);
  });
});

describe('follow-ups v2 — config', () => {
  it('the undo window and the generous model budgets (defaults, values, clamps)', () => {
    const cfg = (body: string) => {
      const p = join(HOME, `cfg-${Math.random().toString(36).slice(2)}.yaml`);
      writeFileSync(p, `voice_inbox:\n  inbox_topic: "0_1"\n${body}`);
      return loadConfig(p, {});
    };
    const d = cfg('');
    assert.deepEqual([d.followupsUndoSeconds, d.followupsDecideSeconds, d.followupsAnswerSeconds], [10, 30, 60]);
    const v = cfg('  followups_undo_seconds: 15\n  followups_decide_seconds: 45\n  followups_answer_seconds: 90\n');
    assert.deepEqual([v.followupsUndoSeconds, v.followupsDecideSeconds, v.followupsAnswerSeconds], [15, 45, 90]);
    assert.equal(cfg('  followups_decide_seconds: 2\n').followupsDecideSeconds, 10, 'clamped up to 10 s');
    assert.equal(cfg('  followups_answer_seconds: 9999\n').followupsAnswerSeconds, 300, 'clamped down to 300 s');
  });
});
