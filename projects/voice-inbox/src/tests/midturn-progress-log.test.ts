/**
 * Mid-turn input sees the running turn's progress (operator, 2026-12-09):
 * "during any mid turn input, routing brain should also have access to turn
 * progress log to make decision."
 *
 * Drives the REAL `resolveSteerAuto` and the REAL `classifyNeedsDetailed`
 * (pa/dist) over a REAL vi ledger under a temp PA_HOME; only the model ask is
 * canned. `readProgressFn` is NOT injected — the default reader is the subject.
 *
 *   M1 the ask sees the newest eight work steps, oldest first, under the rule
 *   M2 the char cap drops the oldest lines first
 *   M3 the entry's own task is excluded
 *   M4 no progress leaves the ask unchanged
 *   M5 the shadow line carries the count, never the text
 *   M6 a member never sees another tenant's progress
 *   M7 a member sees her own conversation's progress
 */
import { describe, it, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { appendEvent, createTask, openLedger, transitionTask, upsertTenant } from '../ledger.js';
import type { TypeSafeRequest, TypeSafeResult } from '../../../../pa/dist/src/lib/typesafe-client.js';
import type { RouteQueueEntry } from '../../../../pa/dist/src/lib/route-queue-drain.js';
import type { SteerResolveDeps } from '../../../../pa/dist/src/lib/model-router/steer-resolve.js';

const steerResolve = await import('../../../../pa/dist/src/lib/model-router/steer-resolve.js');
const needs = await import('../../../../pa/dist/src/lib/model-router/needs-classifier.js');

const BASE =
  'A run is IN FLIGHT in this conversation. steer = interrupt it and apply this turn as the ' +
  'correction now; wait = queue this turn behind the in-flight run. Both errors are bounded.';
const C1 = 'vi-0000000000c1';
const FACTS = { capture_exists: true, session_worker: 'claude', in_flight: true, completion_mismatch: false, retry_count: 0 };

let DIR = '';
let savedPaHome: string | undefined;

type Db = ReturnType<typeof openLedger>;

function canned(seen: TypeSafeRequest[]): (req: TypeSafeRequest) => Promise<TypeSafeResult> {
  return async (req) => {
    seen.push(req);
    const answers: Record<string, unknown> = {};
    for (const [id, q] of Object.entries(req.questions ?? {})) {
      if (q?.type !== 'choice') continue;
      const options = Object.keys((q as { criteria?: Record<string, unknown> }).criteria ?? {});
      if (options.length === 0) continue;
      const choice = id === 'steer_wait' ? 'steer' : id === 'tier' ? 'standard' : id === 'score' ? '3' : options[0]!;
      answers[id] = { type: 'choice', choice: options.includes(choice) ? choice : options[0], probabilities: {}, confidence: 0.9 };
    }
    return { ok: true, answers, usage: { inputTokens: 1, outputTokens: 1 }, latencyMs: 1, status: 200, retries: 0 } as unknown as TypeSafeResult;
  };
}

function shadowText(): string {
  try {
    return readFileSync(join(DIR, 'shadow.jsonl'), 'utf8');
  } catch {
    return '';
  }
}

async function resolve(entry: Record<string, unknown>, seen: TypeSafeRequest[]): Promise<unknown> {
  const deps: SteerResolveDeps = {
    loadPaConfigFn: (async () => ({ model_router: { shadow_path: join(DIR, 'shadow.jsonl') } as never })) as SteerResolveDeps['loadPaConfigFn'],
    readFactsFn: (async () => ({ ...FACTS })) as SteerResolveDeps['readFactsFn'],
    readInflightFn: (async () => [{ id: 't-1', title: 'running work', status: 'running' }]) as SteerResolveDeps['readInflightFn'],
    classifyFn: ((inp: Parameters<typeof needs.classifyNeedsDetailed>[0]) =>
      needs.classifyNeedsDetailed({ ...inp, ask: canned(seen) })) as unknown as SteerResolveDeps['classifyFn'],
  };
  return steerResolve.resolveSteerAuto(entry as unknown as RouteQueueEntry, deps);
}

interface Fx {
  db: Db;
  operator: string;
  member: string;
  /** A running task of `conv`, stamped with the marker `started`. */
  running: (tenant: string, conv: string) => string;
  step: (tenant: string, task: string, payload: Record<string, unknown>) => void;
  entryTask: (tenant: string, conv: string) => string;
  entry: (task: string, tenant: string, conv: string) => Record<string, unknown>;
}

function fixture(): Fx {
  mkdirSync(join(DIR, 'voice-inbox'), { recursive: true });
  const db = openLedger(join(DIR, 'voice-inbox', 'ledger.sqlite'));
  const operator = upsertTenant(db, { telegramUserId: 7, telegramChatId: 7 }).tenant_id;
  const member = upsertTenant(db, { telegramUserId: 8, telegramChatId: 8 }).tenant_id;
  db.prepare(`UPDATE tenants SET role = 'operator' WHERE tenant_id = ?`).run(operator);
  db.prepare(`UPDATE tenants SET role = 'member' WHERE tenant_id = ?`).run(member);
  return {
    db,
    operator,
    member,
    running: (tenant, conv) => {
      const id = createTask(db, tenant, { source: 'text', requestText: 'work', conversationId: conv, supersedeAtJoin: false }).task_id;
      transitionTask(db, tenant, id, 'routed', { eventKind: 'task.routed', routedTo: '0_5', routingReason: 'test' });
      transitionTask(db, tenant, id, 'running', { eventKind: 'task.progress', eventPayload: { step: 'started' } });
      return id;
    },
    step: (tenant, task, payload) => { appendEvent(db, tenant, task, 'task.progress', { payload }); },
    entryTask: (tenant, conv) =>
      createTask(db, tenant, { source: 'text', requestText: 'Also rebuild the whole model', conversationId: conv, supersedeAtJoin: false }).task_id,
    entry: (task, tenant, conv) => ({
      q_id: 'q-auto',
      ts: new Date().toISOString(),
      task_id: task,
      tenant_id: tenant,
      chat_id: 0,
      thread_id: 0,
      kind: 'steer',
      steer_mode: 'auto',
      text: 'Also rebuild the whole model from the raw exports',
      steer_conversation: conv,
      ref_id: 's-aaaaaaaaaaaa',
    }),
  };
}

const parts = (from: number, to: number): string[] =>
  Array.from({ length: to - from + 1 }, (_, i) => `Checked part ${String(from + i).padStart(2, '0')} of the ledger`);

describe('the steer/wait ask reads the in-flight turn’s progress (D4/D5)', () => {
  beforeEach(() => {
    DIR = mkdtempSync(join(tmpdir(), 'vi-midturn-progress-'));
    savedPaHome = process.env.PA_HOME;
    process.env.PA_HOME = DIR;
  });
  afterEach(() => {
    if (savedPaHome === undefined) delete process.env.PA_HOME;
    else process.env.PA_HOME = savedPaHome;
    rmSync(DIR, { recursive: true, force: true });
  });

  it('M1/M5: the newest eight work steps ride the ask oldest first, under the progress rule; the shadow line carries the count', async () => {
    const fx = fixture();
    try {
      const t1 = fx.running(fx.operator, C1);
      for (const s of parts(1, 10)) fx.step(fx.operator, t1, { step: s });
      fx.step(fx.operator, t1, { steer_outcome: 'landed' });
      fx.step(fx.operator, t1, { landed: true, step: 'landed note' });
      fx.step(fx.operator, t1, { turn_group: 'g' });
      fx.step(fx.operator, t1, { scheduled_callback: {} });
      fx.step(fx.operator, t1, { live_input: 'x', step: 'live' });
      fx.step(fx.operator, t1, { step: 'Still working — 5 min' });
      fx.step(fx.operator, t1, { worker_resource: 'w' });
      const t2 = fx.entryTask(fx.operator, C1);
      const seen: TypeSafeRequest[] = [];
      await resolve(fx.entry(t2, fx.operator, C1), seen);
      assert.equal(seen.length, 1);
      const req = seen[0]! as unknown as { state: Record<string, unknown>; questions: Record<string, { instructions: string }> };
      assert.deepEqual(req.state['progress_log'], parts(3, 10));
      assert.equal(req.questions['steer_wait']!.instructions, `${BASE} ${needs.STEER_WAIT_PROGRESS_RULE}`);
      const lines = shadowText().split('\n').filter((l) => l !== '');
      const last = JSON.parse(lines[lines.length - 1]!) as { progressLines?: number };
      assert.equal(last.progressLines, 8);
      assert.ok(!shadowText().includes('Checked part'), 'the shadow file never carries progress text');
    } finally { fx.db.close(); }
  });

  it('M2: the char cap drops the oldest lines first', async () => {
    const fx = fixture();
    try {
      const t1 = fx.running(fx.operator, C1);
      for (const c of ['A', 'B', 'C']) fx.step(fx.operator, t1, { step: c.repeat(700) });
      const t2 = fx.entryTask(fx.operator, C1);
      const seen: TypeSafeRequest[] = [];
      await resolve(fx.entry(t2, fx.operator, C1), seen);
      const req = seen[0]! as unknown as { state: Record<string, unknown> };
      assert.deepEqual(req.state['progress_log'], ['B'.repeat(700), 'C'.repeat(700)]);
    } finally { fx.db.close(); }
  });

  it('M3: the entry’s own task is excluded', async () => {
    const fx = fixture();
    try {
      const t1 = fx.running(fx.operator, C1);
      fx.step(fx.operator, t1, { step: 'only step' });
      const t2 = fx.running(fx.operator, C1);
      fx.step(fx.operator, t2, { step: 'own step' });
      const seen: TypeSafeRequest[] = [];
      await resolve(fx.entry(t2, fx.operator, C1), seen);
      const req = seen[0]! as unknown as { state: Record<string, unknown> };
      assert.deepEqual(req.state['progress_log'], ['only step']);
    } finally { fx.db.close(); }
  });

  it('M4: no progress leaves the ask unchanged', async () => {
    const fx = fixture();
    try {
      fx.running(fx.operator, C1);
      const t2 = fx.entryTask(fx.operator, C1);
      const seen: TypeSafeRequest[] = [];
      await resolve(fx.entry(t2, fx.operator, C1), seen);
      const req = seen[0]! as unknown as { state: Record<string, unknown>; questions: Record<string, { instructions: string }> };
      assert.equal('progress_log' in req.state, false);
      assert.equal(req.questions['steer_wait']!.instructions, BASE);
    } finally { fx.db.close(); }
  });

  it('M6: a member never sees another tenant’s progress', async () => {
    const fx = fixture();
    try {
      const t1 = fx.running(fx.operator, C1);
      fx.step(fx.operator, t1, { step: 'operator secret step' });
      const mt = fx.entryTask(fx.member, 'vi-0000000000d1');
      const seen: TypeSafeRequest[] = [];
      await resolve(fx.entry(mt, fx.member, C1), seen);
      const req = seen[0]! as unknown as { state: Record<string, unknown> };
      assert.equal('progress_log' in req.state, false);
    } finally { fx.db.close(); }
  });

  it('M7: a member sees her own conversation’s progress', async () => {
    const fx = fixture();
    try {
      const MC = 'vi-0000000000e1';
      const run = fx.running(fx.member, MC);
      fx.step(fx.member, run, { step: 'member step' });
      const mt = fx.entryTask(fx.member, MC);
      const seen: TypeSafeRequest[] = [];
      await resolve(fx.entry(mt, fx.member, MC), seen);
      const req = seen[0]! as unknown as { state: Record<string, unknown> };
      assert.deepEqual(req.state['progress_log'], ['member step']);
    } finally { fx.db.close(); }
  });
});
