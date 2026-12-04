/**
 * Turn parts (2026-11-30, slice C) — the worker half: the REAL
 * task_complete.py --part writes task.result_ready part events, the server
 * projects them into the turn's answer_parts (src/turn-parts.ts), revises in
 * place, writes nothing for an unchanged republish, refuses a foreign
 * dispatch, and folds them under the final answer at close. Contract:
 * CONTRACTS.md "Follow-ups v2" -> Turn parts.
 */

// PA_HOME and friends must be pinned ABOVE every other import.
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
process.env.PA_HOME = mkdtempSync(join(tmpdir(), 'vi-turn-parts-worker-'));
process.env.PA_NOTIFY_DISABLED = '1';
process.env.PA_ATTENTION_LOG = join(process.env.PA_HOME, 'attention.jsonl');
process.env.VOICE_INBOX_JWT_SECRET = 'vi-test-jwt-secret-turn-parts-worker';
for (const k of ['TYPESAFE_API_KEY', 'GROQ_API_KEY', 'PA_WORKER_DISPATCH_ID', 'PA_WORKER_CLI', 'PA_WORKER_MODEL', 'PA_WORKER_EFFORT']) delete process.env[k];

import { describe, it, after } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { spawnSync } from 'node:child_process';
import { createTask, openLedger, transitionTask, upsertTenant } from '../ledger.js';
import { createRouter, type ApiRequest, type RouteDeps } from '../routes.js';
import type { VoiceInboxConfig } from '../config.js';
import { createSession } from '../identity.js';
import { createFollowupEngine, type FollowupEngineDeps } from '../followup-engine.js';
import { TURN_PART_KEY_RE } from '../contracts.js';
import { resolvePythonCommand } from '../python-command.js';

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
const db = openLedger(join(HOME, 'voice-inbox', 'ledger.sqlite'));
const config: VoiceInboxConfig = {
  port: 8787,
  inboxTopic: '0_1',
  sessionTtlHours: 168,
  pairingTtlMinutes: 10,
};
const store = await import('../../../../pa/dist/src/lib/lane-engine/thread-store.js');
const tenant = upsertTenant(db, { telegramUserId: 424243, telegramChatId: -100123, displayName: 'Op' });
const TENANT = tenant.tenant_id;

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
  answer: async () => { throw new Error('unused'); },
  completeGlance: async () => false,
  answerInput: async () => true,
  releaseToPlacement: async () => true,
  repoRoot,
  workdirFor: (key) => join(HOME, 'topic-brains', key),
  undoMs: 10_000,
  log: () => {},
} as FollowupEngineDeps);

const deps: RouteDeps = {
  db,
  config,
  repoRoot,
  followups: engine,
  pairingCodesPath: join(HOME, 'pairing-codes.json'),
  routeQueuePath: join(HOME, 'voice-inbox', 'route-queue.jsonl'),
  topicNamesPath: join(HOME, 'telegram-topic-names.json'),
  answersDir: join(HOME, 'answers'),
  filesDir: join(HOME, 'files'),
};
const { token } = createSession(db, TENANT, 168);
const handle = createRouter(deps);

function request(method: string, path: string): ApiRequest {
  const url = new URL(path, 'http://127.0.0.1');
  return {
    method,
    pathname: url.pathname,
    query: url.searchParams,
    headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
    body: Buffer.alloc(0),
  };
}

function running(text: string, lane = '0_5'): string {
  const R = createTask(db, TENANT, { source: 'text', requestText: text }).task_id;
  transitionTask(db, TENANT, R, 'routed', { eventKind: 'task.routed', routedTo: lane });
  transitionTask(db, TENANT, R, 'running', { eventKind: 'task.progress' });
  return R;
}

type PartRow = {
  id: string; origin: string; order: number; at: string; rev: number; text: string; title?: string;
  for_task?: string; folded: boolean; after_final: boolean;
};
type TurnRow = {
  task_id: string; state: string;
  answer_parts?: PartRow[];
  events: Array<{ kind: string; payload: { part?: Record<string, unknown> } }>;
};
async function detailTurn(R: string): Promise<TurnRow> {
  const d = await handle(request('GET', `/api/v1/conversations/${R}`));
  assert.equal(d.status, 200);
  return (d.body as { conversation: { tasks: TurnRow[] } }).conversation.tasks.find((t) => t.task_id === R)!;
}

function py(args: string[], env: Record<string, string> = {}): { status: number | null; stdout: string; stderr: string } {
  const base: Record<string, string> = {};
  for (const [k, v] of Object.entries(process.env)) {
    if (v !== undefined && !k.startsWith('PA_WORKER_') && !k.startsWith('PA_ROUTING_')) base[k] = v;
  }
  const res = spawnSync(resolvePythonCommand(), [join(repoRoot, 'projects/voice-inbox/scripts/task_complete.py'), ...args], {
    env: { ...base, PA_HOME: HOME, PA_NOTIFY_DISABLED: '1', ...env },
    encoding: 'utf8',
  });
  return { status: res.status, stdout: res.stdout ?? '', stderr: res.stderr ?? '' };
}

const resultReadyCount = (R: string): number =>
  (db.prepare("SELECT COUNT(*) AS n FROM events WHERE task_id = ? AND kind = 'task.result_ready'").get(R) as { n: number }).n;

after(() => {
  try { db.close(); } catch { /* already closed */ }
  rmSync(HOME, { recursive: true, force: true });
});

describe('turn parts — worker writer', () => {
  it('TW1 a worker part written by the real script projects into answer_parts, revises in place, writes nothing when unchanged, and folds under the final at close', async () => {
    const R = running('Migrate the billing tables');
    db.prepare('UPDATE tasks SET worker_dispatch_id = ? WHERE task_id = ?').run('dsp-tw', R);
    const f = join(HOME, 'plan.md');
    writeFileSync(f, '## Plan\n\n- invoices first\n- then payments\n');
    const mine = { PA_WORKER_DISPATCH_ID: 'dsp-tw' };

    const first = py(['--task', R, '--part', 'plan', '--title', 'Plan', '--long-file', f], mine);
    assert.equal(first.status, 0, `${first.stdout}${first.stderr}`);
    assert.deepEqual(
      (({ ok, part, rev, unchanged }) => ({ ok, part, rev, unchanged }))(JSON.parse(first.stdout.trim().split('\n').pop()!)),
      { ok: true, part: 'plan', rev: 1, unchanged: false },
    );
    const t1 = await detailTurn(R);
    assert.deepEqual(
      t1.answer_parts!.map((p) => ({ ...p, order: typeof p.order, at: typeof p.at })),
      [{ id: `w-${R}-plan`, origin: 'worker', order: 'number', at: 'string', rev: 1, text: '## Plan\n\n- invoices first\n- then payments', title: 'Plan', folded: false, after_final: false }],
    );
    const order0 = t1.answer_parts![0].order;

    const second = py(['--task', R, '--part', 'plan', '--title', 'Plan', '--long', 'Plan v2: invoices, then payments, then refunds.'], mine);
    assert.equal(second.status, 0, `${second.stdout}${second.stderr}`);
    assert.equal(JSON.parse(second.stdout.trim().split('\n').pop()!).rev, 2);
    const t2 = await detailTurn(R);
    assert.equal(t2.answer_parts!.length, 1);
    assert.equal(t2.answer_parts![0].rev, 2);
    assert.equal(t2.answer_parts![0].order, order0);
    assert.equal(t2.answer_parts![0].text, 'Plan v2: invoices, then payments, then refunds.');

    const again = py(['--task', R, '--part', 'plan', '--title', 'Plan', '--long', 'Plan v2: invoices, then payments, then refunds.'], mine);
    assert.equal(again.status, 0, `${again.stdout}${again.stderr}`);
    assert.equal(JSON.parse(again.stdout.trim().split('\n').pop()!).unchanged, true);
    assert.equal(resultReadyCount(R), 2);

    const other = py(['--task', R, '--part', 'plan', '--title', 'Plan', '--long', 'Hijacked.'], { PA_WORKER_DISPATCH_ID: 'dsp-other' });
    assert.equal(other.status, 1, `${other.stdout}${other.stderr}`);
    assert.equal(resultReadyCount(R), 2);

    const close = py(['--task', R, '--summary', 'All tables migrated.', '--short', 'Done.'], mine);
    assert.equal(close.status, 0, `${close.stdout}${close.stderr}`);
    const t3 = await detailTurn(R);
    assert.equal(t3.state, 'done');
    assert.equal(t3.answer_parts!.length, 1);
    assert.equal(t3.answer_parts![0].folded, true);
    assert.equal(t3.answer_parts![0].after_final, false);

    const late = py(['--task', R, '--part', 'plan', '--long', 'Too late.'], mine);
    assert.equal(late.status, 1, `${late.stdout}${late.stderr}`);

    for (const ev of t3.events.filter((e) => e.kind === 'task.result_ready')) {
      assert.equal(ev.payload?.part?.text, undefined, 'part text leaves the server only through answer_parts');
    }
  });

  it('TW2 --for names the added message: for_task projects', async () => {
    const R = running('Draft the launch email');
    const F = createTask(db, TENANT, { source: 'text', requestText: 'add a pricing table', conversationId: R, supersedeAtJoin: false }).task_id;
    const res = py(['--task', R, '--part', 'pricing', '--for', F, '--long', 'Pricing: three tiers.']);
    assert.equal(res.status, 0, `${res.stdout}${res.stderr}`);
    const turn = await detailTurn(R);
    assert.equal(turn.answer_parts!.length, 1);
    assert.equal(turn.answer_parts![0].for_task, F);
  });

  it('TW3 the python key pattern twins TURN_PART_KEY_RE', () => {
    const src = readFileSync(join(repoRoot, 'projects/voice-inbox/scripts/task_complete.py'), 'utf8');
    const m = /TURN_PART_KEY_RE = re\.compile\(r"([^"]+)"\)/.exec(src);
    assert.ok(m, 'task_complete.py declares TURN_PART_KEY_RE');
    assert.equal(m![1], TURN_PART_KEY_RE.source);
  });
});
