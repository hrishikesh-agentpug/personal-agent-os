/**
 * Same-job guard (2026-10-18 duplicate-dispatch incident) — a claimed pwa
 * record whose goal matches a RUNNING record in ANY pwa store is cancelled
 * with a `same-job:` lastError and never fired:
 *
 *   SJ1. pure module: exact normalized match, containment only above
 *        SAME_JOB_MIN_NORMALIZED_CHARS, empty goals never match;
 *   SJ2. adapter: cross-conversation same-goal running record → this record
 *        cancelled + stamped, dispatch skipped, the RUNNING record untouched;
 *   SJ3. different goals → dispatches normally;
 *   SJ4. short goals never match on containment;
 *   SJ5. a guard error (throwing store) fails OPEN — dispatch proceeds;
 *   SJ6. same-conversation running sibling does NOT trip the guard (the
 *        serial fold owns that);
 *   SJ7. an own-store running twin (different id) trips the guard.
 *
 * Harness: fake multi-key store + fake engine (records the fires, invokes the
 * dispatch synchronously) + the real pwaDispatchFn/runTurnFn seam — restart-
 * adoption.test.ts conventions.
 */
import { describe, it, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  SAME_JOB_MIN_NORMALIZED_CHARS,
  isSameJobGoal,
  normalizeGoal,
} from '../samejob-guard.js';
import { firePwaRecords, pwaDispatchFn, type PwaThreadDeps } from '../pwa-thread-adapter.js';
import { laneResource } from '../channel-engine-lanes.js';
import type { LaneDispatch, LaneExecutorDeps } from '../lane-executor.js';

type ThreadRecord = import('../../../../pa/dist/src/lib/lane-engine/thread-store.js').ThreadRecord;
type ThreadStoreModule = typeof import('../../../../pa/dist/src/lib/lane-engine/thread-store.js');
type LaneEngineModule = typeof import('../../../../pa/dist/src/lib/lane-engine/executor.js');

function makeRec(n: number, overrides: Partial<ThreadRecord> = {}): ThreadRecord {
  return {
    id: `t-${n}`,
    n,
    title: 'work the thing',
    goal: 'do the original task thoroughly',
    status: 'running',
    createdAt: '2026-10-18T10:00:00Z',
    updatedAt: '2026-10-18T10:00:00Z',
    workdir: 'D:/work',
    runSeq: 1,
    attempts: 0,
    pendingInput: [],
    ...overrides,
  } as unknown as ThreadRecord;
}

/** Multi-key in-memory ThreadStoreModule surface (only what the guard path uses). */
function fakeStore(perKey: Record<string, ThreadRecord[]>, opts: { listThreadsThrows?: boolean } = {}) {
  const maps = new Map<string, Map<string, ThreadRecord>>();
  for (const [key, recs] of Object.entries(perKey)) maps.set(key, new Map(recs.map((r) => [r.id, r])));
  return {
    async listStoreKeys(): Promise<string[]> {
      return Object.keys(perKey);
    },
    async listThreads(key: string): Promise<ThreadRecord[]> {
      if (opts.listThreadsThrows) throw new Error('store exploded');
      return [...(maps.get(key)?.values() ?? [])];
    },
    async getThread(key: string, id: string): Promise<ThreadRecord | undefined> {
      return maps.get(key)?.get(id);
    },
    async updateThread(key: string, id: string, patch: Partial<ThreadRecord>): Promise<void> {
      const rec = maps.get(key)?.get(id);
      if (rec) Object.assign(rec, patch);
    },
    async cancelOneThread(key: string, id: string): Promise<boolean> {
      const rec = maps.get(key)?.get(id);
      if (!rec || (rec.status !== 'running' && rec.status !== 'queued')) return false;
      rec.status = 'cancelled';
      return true;
    },
  } as unknown as ThreadStoreModule;
}

/** Fake engine: records the fires, invokes the dispatch synchronously (the
 *  runTurnFn recorder pushes its job on invocation, so no waiting needed). */
function fakeEngine(): LaneEngineModule {
  return {
    fireLaneThread: (args: { dispatch: (p: string, o: unknown) => Promise<unknown> }) => {
      void args.dispatch('', {}).catch(() => {});
    },
  } as unknown as LaneEngineModule;
}

interface LogLine {
  level: string;
  msg: string;
  ctx?: Record<string, unknown>;
}

interface Harness {
  jobs: LaneDispatch[];
  logs: LogLine[];
  dir: string;
}

function harness(store: ThreadStoreModule): { h: Harness; d: PwaThreadDeps } {
  const jobs: LaneDispatch[] = [];
  const logs: LogLine[] = [];
  const dir = mkdtempSync(join(tmpdir(), 'vi-samejob-'));
  TEMP_DIRS.push(dir);
  const h: Harness = { jobs, logs, dir };
  const laneDeps = {
    pa: {},
    voiceInboxDir: dir,
    runTurnFn: async (job: LaneDispatch) => {
      jobs.push(job);
      return { output: 'ok', worker: 'fake' };
    },
  } as unknown as LaneExecutorDeps;
  const d: PwaThreadDeps = {
    laneDeps,
    store,
    engine: fakeEngine(),
    pwaLanes: {} as unknown as PwaThreadDeps['pwaLanes'],
    log: (level: 'info' | 'warn' | 'error', msg: string, ctx?: Record<string, unknown>) => {
      logs.push({ level, msg, ctx });
    },
  };
  return { h, d };
}

const LONG_GOAL = 'audit the fleet sync harness and report every drift';

/** Drain the fire-and-forget dispatch chain: fireLaneThread is not awaited by
 *  firePwaRecords, so the runTurnFn push settles a few microtasks later — one
 *  macrotask boundary flushes them all. */
const flush = (): Promise<void> => new Promise((resolve) => setTimeout(resolve, 0));

describe('samejob-guard pure module (SJ1)', () => {
  it('SJa exact normalized match across case/punctuation', () => {
    assert.equal(isSameJobGoal('Fix the login bug!', 'fix the login bug'), true);
  });
  it('SJb containment matches above the minimum length', () => {
    const long = LONG_GOAL;
    const withPrefix = `please ${long} today`;
    assert.ok(normalizeGoal(long).length >= SAME_JOB_MIN_NORMALIZED_CHARS);
    assert.equal(isSameJobGoal(long, withPrefix), true);
  });
  it('SJc short goals never match on containment', () => {
    assert.ok(normalizeGoal('fix the login bug').length < SAME_JOB_MIN_NORMALIZED_CHARS);
    assert.equal(isSameJobGoal('fix the login bug', 'fix the login bug now please'), false);
  });
  it('SJd different goals never match', () => {
    assert.equal(isSameJobGoal(LONG_GOAL, 'deploy the voice inbox server to staging'), false);
  });
  it('SJe empty normalized input never matches', () => {
    assert.equal(isSameJobGoal('', LONG_GOAL), false);
    assert.equal(isSameJobGoal('???', LONG_GOAL), false);
  });
  it('SJf the constant mirrors the bot module (24)', () => {
    assert.equal(SAME_JOB_MIN_NORMALIZED_CHARS, 24);
  });
});

describe('same-job guard in firePwaRecords', () => {
  it('SJ2a cross-conversation same-goal running record → cancelled, stamped, skipped, runner untouched', async () => {
    const rec = makeRec(1, { status: 'queued', conversationId: 'vi-aaaaaaaaaaaa' });
    const runner = makeRec(2, { goal: rec.goal, conversationId: 'vi-bbbbbbbbbbbb' });
    const store = fakeStore({ '0_0': [rec], '9_9': [runner] });
    const { h, d } = harness(store);
    await firePwaRecords('0_0', [rec], d);
    await flush();
    assert.equal(h.jobs.length, 0, 'the dispatch was skipped');
    assert.equal(rec.status, 'cancelled');
    assert.equal(rec.lastError, `same-job: ${laneResource('9_9', 2)} is already running this goal`);
    assert.ok(rec.lastError!.length <= 300);
    assert.equal(runner.status, 'running', 'the RUNNING record is never touched');
    assert.equal(runner.lastError, undefined);
    assert.ok(h.logs.some((l) => l.level === 'warn' && l.msg.includes('same-job guard') && l.msg.includes(laneResource('0_0', 1)) && l.msg.includes(laneResource('9_9', 2))), 'a warn names both records');
  });

  it('SJ2b different goals → dispatches normally', async () => {
    const rec = makeRec(1, { status: 'queued', goal: LONG_GOAL, conversationId: 'vi-aaaaaaaaaaaa' });
    const runner = makeRec(2, { goal: 'deploy the voice inbox server to staging', conversationId: 'vi-bbbbbbbbbbbb' });
    const store = fakeStore({ '0_0': [rec], '9_9': [runner] });
    const { h, d } = harness(store);
    await firePwaRecords('0_0', [rec], d);
    await flush();
    assert.equal(h.jobs.length, 1);
    assert.deepEqual(h.jobs[0]!.task_ids, [...(rec.voiceTaskIds ?? [])]);
    assert.equal(rec.status, 'queued', 'the guard never mutated the record');
  });

  it('SJ2c short goals never trip the guard on containment', async () => {
    const rec = makeRec(1, { status: 'queued', goal: 'fix the login bug', conversationId: 'vi-aaaaaaaaaaaa' });
    const runner = makeRec(2, { goal: 'fix the login bug now please', conversationId: 'vi-bbbbbbbbbbbb' });
    const store = fakeStore({ '0_0': [rec], '9_9': [runner] });
    const { h, d } = harness(store);
    await firePwaRecords('0_0', [rec], d);
    await flush();
    assert.equal(h.jobs.length, 1);
    assert.equal(rec.status, 'queued');
  });

  it('SJ2d a guard error fails OPEN — dispatch proceeds', async () => {
    const rec = makeRec(1, { status: 'queued', goal: LONG_GOAL });
    const runner = makeRec(2, { goal: LONG_GOAL });
    const store = fakeStore({ '0_0': [rec], '9_9': [runner] }, { listThreadsThrows: true });
    const { h, d } = harness(store);
    await firePwaRecords('0_0', [rec], d);
    await flush();
    assert.equal(h.jobs.length, 1, 'fail-open: the dispatch ran');
    assert.equal(rec.status, 'queued', 'the record was not cancelled');
    assert.ok(h.logs.some((l) => l.level === 'warn' && l.msg.includes('same-job guard scan failed')), 'a warn was logged');
  });

  it('SJ2e a same-conversation running sibling does NOT trip the guard (the serial fold owns it)', async () => {
    const rec = makeRec(1, { status: 'queued', goal: LONG_GOAL, conversationId: 'vi-aaaaaaaaaaaa' });
    const runner = makeRec(2, { goal: LONG_GOAL, conversationId: 'vi-aaaaaaaaaaaa' });
    const store = fakeStore({ '0_0': [rec, runner] });
    const { h, d } = harness(store);
    await firePwaRecords('0_0', [rec], d);
    await flush();
    assert.equal(h.jobs.length, 1);
    assert.equal(rec.status, 'queued');
    assert.equal(runner.status, 'running');
  });

  it('SJ2f an own-store running twin (different id) trips the guard', async () => {
    const rec = makeRec(1, { status: 'queued', goal: LONG_GOAL, conversationId: 'vi-aaaaaaaaaaaa' });
    const runner = makeRec(2, { goal: `please ${LONG_GOAL} today`, conversationId: 'vi-bbbbbbbbbbbb' });
    const store = fakeStore({ '0_0': [rec, runner] });
    const { h, d } = harness(store);
    await firePwaRecords('0_0', [rec], d);
    await flush();
    assert.equal(h.jobs.length, 0);
    assert.equal(rec.status, 'cancelled');
    assert.equal(rec.lastError, `same-job: ${laneResource('0_0', 2)} is already running this goal`);
    assert.equal(runner.status, 'running');
  });
});

describe('pwaDispatchFn seam sanity', () => {
  it('SJ3 the seam the fake engine drives hands the job to runTurnFn', async () => {
    const rec = makeRec(1, { status: 'queued', goal: LONG_GOAL });
    const store = fakeStore({ '0_0': [rec] });
    const { h, d } = harness(store);
    const dispatch = pwaDispatchFn('0_0', rec, d);
    const out = await dispatch('', {});
    assert.equal(out.result.success, true);
    assert.equal(h.jobs.length, 1);
  });
});

const TEMP_DIRS: string[] = [];

afterEach(() => {
  for (const dir of TEMP_DIRS.splice(0)) {
    try {
      rmSync(dir, { recursive: true, force: true });
    } catch {
      // best-effort
    }
  }
});
