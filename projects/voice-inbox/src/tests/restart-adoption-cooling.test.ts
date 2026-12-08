/**
 * WP2c F1 (2026-12-07, verifier follow-up) — restart adoption's resume record
 * was the resume path the dispatch-time gate could NOT cover: the successor
 * record carries NO `session` field, so the executor's first turn is
 * mode='fresh', `resume` is never built, and prepareLaneDispatch's attach gate
 * never arms — while composeResumeGoal bakes an explicit
 * "`<worker>` --resume `<id>`" instruction into the goal text and the dead
 * record's `worker` pin rides the successor. A benched worker's run was still
 * re-driven after a mid-run restart.
 *
 *   RA-C1  a dead record whose captured session's worker has an ACTIVE bench
 *          (real recordRateLimit producer, real isWorkerCoolingDown, temp
 *          PA_HOME) gets a successor with a FRESH goal — no resume pointer, no
 *          `--resume` instruction, no pinned worker — so fresh-dispatch
 *          routing (which honors benches) picks the worker. RED-FIRST.
 *   RA-C2  byte-identity: with NO bench the very same fixture keeps today's
 *          resume goal (the child-session pointer + `--resume` instruction)
 *          and the worker pin.
 *
 * Harness idioms are restart-adoption.test.ts's (the redispatchLaneRecord
 * stub-store `created` capture — no sqlite under test).
 */
import { describe, it, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { redispatchLaneRecord } from '../restart-adoption.js';
type ThreadRecord = import('../../../../pa/dist/src/lib/lane-engine/thread-store.js').ThreadRecord;

const rateLimits = await import('../../../../pa/dist/src/rate-limits.js');

const SESSION_ID = 'aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee';

let dir = '';
let restoreEnv: (() => void) | undefined;

function pinHome(): void {
  dir = mkdtempSync(join(tmpdir(), 'vi-restart-cooling-'));
  const prev = process.env.PA_HOME;
  process.env.PA_HOME = dir;
  restoreEnv = () => {
    if (prev === undefined) delete process.env.PA_HOME;
    else process.env.PA_HOME = prev;
  };
  rateLimits.clearRateLimitCache();
}

afterEach(() => {
  rateLimits.clearRateLimitCache();
  restoreEnv?.();
  restoreEnv = undefined;
  if (dir !== '') rmSync(dir, { recursive: true, force: true });
  dir = '';
});

function makeRec(n: number, over: Partial<ThreadRecord> = {}): ThreadRecord {
  return {
    id: `t-${n}`,
    n,
    title: 'the work',
    goal: 'do the actual work',
    status: 'running',
    createdAt: '2026-12-07T09:00:00.000Z',
    updatedAt: '2026-12-07T09:05:00.000Z',
    workdir: '/tmp/nowhere',
    runSeq: 1,
    attempts: 0,
    pendingInput: [],
    voiceTaskIds: ['vi-00000000000d'],
    session: { session_id: SESSION_ID, worker: 'claude', started_at: '2026-12-07T09:00:30.000Z' },
    ...over,
  } as ThreadRecord;
}

function makeStore(records: ThreadRecord[]): {
  store: typeof import('../../../../pa/dist/src/lib/lane-engine/thread-store.js');
  created: Array<Record<string, unknown>>;
} {
  const map = new Map(records.map((r) => [`${r.id}`, r]));
  let nextN = records.length;
  const created: Array<Record<string, unknown>> = [];
  const store = {
    async listStoreKeys(): Promise<string[]> { return ['0_0']; },
    async listThreads(_key: string): Promise<ThreadRecord[]> { return [...map.values()]; },
    async getThread(_key: string, id: string): Promise<ThreadRecord | undefined> { return map.get(id); },
    async updateThread(_key: string, id: string, patch: Partial<ThreadRecord>): Promise<void> {
      const rec = map.get(id);
      if (rec) Object.assign(rec, patch);
    },
    async createThread(_key: string, init: Record<string, unknown>): Promise<{ ok: true; thread: ThreadRecord }> {
      nextN += 1;
      const rec = makeRec(nextN, { ...(init as Partial<ThreadRecord>), status: init.startQueued === true ? 'queued' : 'running' });
      map.set(rec.id, rec);
      created.push(init);
      return { ok: true, thread: rec };
    },
    async settleOrphanedThread(_key: string, id: string, expectedRunSeq: number, patch: Partial<ThreadRecord>): Promise<boolean> {
      const rec = map.get(id);
      if (!rec || rec.status !== 'running' || rec.runSeq !== expectedRunSeq) return false;
      Object.assign(rec, patch);
      return true;
    },
  } as unknown as typeof import('../../../../pa/dist/src/lib/lane-engine/thread-store.js');
  return { store, created };
}

async function seedBench(minutes: number): Promise<void> {
  await rateLimits.recordRateLimit('claude', minutes, '[usage-limit-session] RA-C fixture — active bench', 'usage-limit-session');
}

async function redispatch(rec: ThreadRecord): Promise<{
  created: Array<Record<string, unknown>>;
  result: Awaited<ReturnType<typeof redispatchLaneRecord>>;
}> {
  const { store, created } = makeStore([rec]);
  const result = await redispatchLaneRecord(store, (() => {}) as never, '0_0', rec, {
    cause: 'voice-inbox server restarted mid-run',
    titlePrefix: 'restart resume: ',
    bootTimeMs: 0,
  });
  return { created, result };
}

describe('restart adoption consults worker availability (WP2c F1)', () => {
  it('RA-C1: an actively benched session worker gets a FRESH successor — no resume pointer, no --resume, no worker pin', async () => {
    pinHome();
    await seedBench(60);
    assert.equal(await rateLimits.isWorkerCoolingDown('claude'), true, 'fixture sanity: the bench is active');

    const rec = makeRec(1, { worker: 'claude' });
    const { created, result } = await redispatch(rec);
    assert.equal((result as unknown as { ok: boolean }).ok, true, 'the successor record is created');
    const init = created[0];
    assert.ok(init, 'one successor record was created');
    const goal = String(init.goal);
    assert.ok(!goal.includes('resume that run as a child session'), `no child-session resume pointer in the goal, got: ${goal.slice(0, 200)}`);
    assert.ok(!goal.includes(`--resume ${SESSION_ID}`), 'no --resume instruction in the goal');
    assert.equal(init.worker, undefined, 'the benched worker is not pinned onto the successor');
    assert.ok(goal.includes('do the actual work'), 'the original goal survives');
    assert.equal(init.startQueued, true, 'the successor is still a queued re-dispatch');
  });

  it('RA-C2 (byte-identity guard): with no bench the same fixture keeps today\'s resume goal + worker pin', async () => {
    pinHome();
    assert.equal(await rateLimits.isWorkerCoolingDown('claude'), false, 'fixture sanity: no bench');

    const rec = makeRec(1, { worker: 'claude' });
    const { created, result } = await redispatch(rec);
    assert.equal((result as unknown as { ok: boolean }).ok, true);
    const init = created[0];
    assert.ok(init);
    const goal = String(init.goal);
    assert.ok(goal.includes('resume that run as a child session'), 'the child-session resume pointer is kept');
    assert.ok(goal.includes(`--resume ${SESSION_ID}`), 'the --resume instruction is kept');
    assert.equal(init.worker, 'claude', 'the worker pin rides the successor as before');
  });
});
