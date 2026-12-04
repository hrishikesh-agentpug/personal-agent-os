/**
 * AI-426 (backlog-clear wave WP7, 2026-10-17) — the CLAIM-TIME continuation
 * gate in `firePwaRecords`:
 *
 *   T1. a claimed queued-steer record (pwa.steer='queue', conversationId set)
 *       whose steer-time continuation fell through is retried at claim: the
 *       decider is called with the STRIPPED text (the queue prefix removed —
 *       the steer-time arm passes raw text and the claim arm matches that
 *       contract), the record is CANCELLED, NOT fired, and the follow-up pump
 *       runs;
 *   T2. seam absent / decider returns undefined / decider throws → fires
 *       exactly as today (the framed goal, prefix retained; the throw warns);
 *   T3. a route-created queued record (no pwa.steer) → the gate is never
 *       consulted, fires as today;
 *   T4. the decider accepts but `cancelOneThread` refuses → the record stays,
 *       the fire is SKIPPED (the text is already durable in the woken
 *       incumbent — a fall-through would answer it twice), a warn is logged.
 *
 * Harness: D12's (temp PA_HOME-style root + temp store root; the REAL pa-core
 * thread store + executor from pa/dist) with a FAKE continuation decider and
 * the runTurnFn dispatch seam. Never touches ~/.pa.
 */
import { describe, it, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { firePwaRecords, pumpPwaThreads, type PwaThreadDeps } from '../pwa-thread-adapter.js';
import { _setLaneLedgerSyncMarkFailedForTest, _setLaneLedgerSyncSelectForTest } from '../lane-ledger-sync.js';
import type { LaneDispatch, LaneExecutorDeps, LaneExecutorPa } from '../lane-executor.js';

const store = await import('../../../../pa/dist/src/lib/lane-engine/thread-store.js');
const engine = await import('../../../../pa/dist/src/lib/lane-engine/executor.js');
const pwaLanes = await import('../../../../pa/dist/src/lib/lane-engine/pwa-lanes.js');
const entries = await import('../../../../pa/dist/src/lib/voice-inbox-entries.js');

type ThreadRecord = import('../../../../pa/dist/src/lib/lane-engine/thread-store.js').ThreadRecord;

/** Temp root; recreated per test so afterEach can remove it. */
let DIR = '';

const KEY = '0_5';
const PREFIX = entries.STEER_PREFIX_QUEUE;
const RAW_TEXT = 'also check the certificate expiry';
const FRAMED = `${PREFIX}${RAW_TEXT}`;

interface LogLine {
  level: 'info' | 'warn' | 'error';
  msg: string;
  ctx?: Record<string, unknown>;
}

interface Fixture {
  viDir: string;
  paHomeDir: string;
  logs: LogLine[];
}

function makeFixture(): Fixture {
  const logs: LogLine[] = [];
  return {
    viDir: join(DIR, 'voice-inbox'),
    paHomeDir: join(DIR, 'pa-home'),
    logs,
  };
}

function collectorLog(fx: Fixture): NonNullable<LaneExecutorDeps['logFn']> {
  return (level, msg, ctx) => {
    fx.logs.push({ level, msg, ctx });
  };
}

/** The continuation decider fake: records every call, answers per `mode`. */
interface ContCall {
  args: { key: string; taskIds: readonly string[]; text: string; workdir: string };
}
type ContMode = 'wake' | 'refuse' | 'throw';

function makeContFake(mode: ContMode): {
  calls: ContCall[];
  cont: NonNullable<LaneExecutorPa['continueLaneConversation']>;
} {
  const calls: ContCall[] = [];
  const cont = async (
    args: Parameters<NonNullable<LaneExecutorPa['continueLaneConversation']>>[0],
  ): Promise<Awaited<ReturnType<NonNullable<LaneExecutorPa['continueLaneConversation']>>>> => {
    calls.push({
      args: { key: args.key, taskIds: args.taskIds, text: args.text, workdir: args.workdir },
    });
    if (mode === 'throw') throw new Error('decider exploded');
    if (mode === 'refuse') return undefined;
    return { ok: true, threadId: 't-1', mode: 'wake' };
  };
  return { calls, cont };
}

function makeExecPa(
  fx: Fixture,
  over: Partial<LaneExecutorPa> & { continueLaneConversation?: LaneExecutorPa['continueLaneConversation'] } = {},
): LaneExecutorPa {
  return {
    runWithFailover: async () => ({ result: { output: 'ok' }, worker: 'fake-worker' }),
    loadSecrets: async () => ({}),
    listWorkerPids: async () => [],
    parsePaMeta: (output: string) => ({ cleaned: output, meta: null }),
    PA_META_PROTECTED_SKILLS: new Set(),
    validateWatchInput: () => ({ ok: false, error: 'stub' }),
    addWatchJob: async () => ({ ok: false, error: 'stub' }),
    appendKbNote: async () => false,
    readTopicRegistry: () => [],
    extractVoiceInboxTaskIds: () => [],
    PWA_WORKER_RULES: 'rules',
    steerPrefixFor: entries.steerPrefixFor,
    ...over,
  } as LaneExecutorPa;
}

/** The runTurnFn recorder: captures every dispatched job, answers 'ok'. */
function makeRunTurnRecorder() {
  const jobs: LaneDispatch[] = [];
  const runTurnFn = async (job: LaneDispatch) => {
    jobs.push(job);
    return { output: 'ok', worker: 'fake' };
  };
  return { jobs, runTurnFn };
}

function makeExecDeps(fx: Fixture, pa: LaneExecutorPa, runTurnFn: LaneExecutorDeps['runTurnFn']): LaneExecutorDeps {
  return {
    pa,
    voiceInboxDir: fx.viDir,
    paHomeDir: fx.paHomeDir,
    repoRoot: DIR,
    logFn: collectorLog(fx),
    runTurnFn,
  };
}

function makePwaDeps(
  fx: Fixture,
  pa: LaneExecutorPa,
  runTurnFn: LaneExecutorDeps['runTurnFn'],
  storeOver: Partial<typeof store> = {},
): PwaThreadDeps {
  return {
    laneDeps: makeExecDeps(fx, pa, runTurnFn),
    store: Object.assign(Object.create(null), store, storeOver),
    engine,
    pwaLanes,
    log: collectorLog(fx),
  };
}

const workdirOf = (key: string): string => join(DIR, 'topic-brains', key);

interface SeedOpts {
  goal: string;
  steer?: 'queue';
  conversationId?: string;
  taskIds: string[];
}

/** A queued record exactly the steer-time createThread arm mints on a
 *  fall-through (framed goal, steer marker, conversation id, task ids). */
async function seedQueued(id: string, opts: SeedOpts): Promise<ThreadRecord> {
  const created = await store.createThread(KEY, {
    title: `Queued turn ${id}`,
    goal: opts.goal,
    workdir: workdirOf(KEY),
    voiceTaskIds: opts.taskIds,
    ...(opts.conversationId !== undefined ? { conversationId: opts.conversationId } : {}),
    startQueued: true,
    pwa: {
      qId: `rq-${id}`,
      queuedTs: '2026-10-17T00:00:00.000Z',
      ...(opts.steer !== undefined ? { steer: opts.steer } : {}),
    },
  });
  assert.ok(created.ok, `seed createThread: ${JSON.stringify(created)}`);
  const realId = created.ok ? created.thread.id : id;
  const rec = await store.getThread(KEY, realId);
  assert.ok(rec, `seeded ${id} (${realId}) reads back`);
  return rec!;
}

/** The gate's post-wake work is fire-and-forget; anchor on its VISIBLE effects
 *  instead of an executor wait that can run before the dispatch starts. */
async function waitForLog(fx: Fixture, level: LogLine['level'], fragment: string, what: string): Promise<void> {
  await waitFor(() => fx.logs.some((l) => l.level === level && l.msg.includes(fragment)), what);
}

async function waitFor(cond: () => boolean, what: string, timeoutMs = 10_000): Promise<void> {
  const start = Date.now();
  for (;;) {
    if (cond()) return;
    if (Date.now() - start > timeoutMs) throw new Error(`waitFor timed out after ${timeoutMs}ms waiting for: ${what}`);
    await new Promise((r) => setTimeout(r, 10));
  }
}

describe('AI-426 WP7: the claim-time continuation gate in firePwaRecords', () => {
  beforeEach(() => {
    DIR = mkdtempSync(join(tmpdir(), 'pwa-claim-cont-'));
    store.configureThreadStore({
      channel: 'pwa',
      rootDir: () => join(DIR, 'lane-threads'),
      maxGoalChars: 1_000_000,
      maxVoiceTaskIds: 200,
      emitTopicEvents: false,
    });
    // The WP-4 harness defaults: the completion/failure arms' ledger seams
    // answer EMPTY by default so no test here ever opens a real ledger through
    // onDone/onFailed (same shape as pwa-thread-adapter.test.ts).
    _setLaneLedgerSyncSelectForTest(() => []);
    _setLaneLedgerSyncMarkFailedForTest(() => 0);
  });

  afterEach(async () => {
    await engine._waitForThreadExecutionsForTest();
    _setLaneLedgerSyncSelectForTest(undefined);
    _setLaneLedgerSyncMarkFailedForTest(undefined);
    store._resetThreadStoreConfigForTest();
    store._clearThreadsForTest();
    rmSync(DIR, { recursive: true, force: true });
  });

  it('T1: claimed queued-steer record wakes the incumbent with STRIPPED text, cancels, never fires, pumps', async () => {
    const fx = makeFixture();
    const rec = makeRunTurnRecorder();
    const fake = makeContFake('wake');
    const deps = makePwaDeps(fx, makeExecPa(fx, { continueLaneConversation: fake.cont }), rec.runTurnFn);

    const t1 = await seedQueued('t-1', {
      goal: FRAMED,
      steer: 'queue',
      conversationId: 'vi-000000000001',
      taskIds: ['vi-000000000002'],
    });
    // A sibling queued record the follow-up pump must claim and fire — the
    // observable that the gate's post-wake pump really ran.
    const t2 = await seedQueued('t-2', {
      goal: 'plain sibling turn',
      taskIds: ['vi-000000000003'],
    });

    await firePwaRecords(KEY, [t1], deps);
    // The wake + cancel + follow-up pump all run fire-and-forget; anchor on
    // their visible effects instead of an executor wait that can race them.
    await waitForLog(fx, 'info', 'claim-time continuation woke', 'the wake to settle');
    await waitFor(() => rec.jobs.length >= 1, 'the follow-up pump to fire the sibling');
    await engine._waitForThreadExecutionsForTest();

    // The decider saw the record's raw text and identity — never the prefix.
    assert.equal(fake.calls.length, 1, `exactly one continuation call, got ${JSON.stringify(fake.calls)}`);
    const call = fake.calls[0].args;
    assert.equal(call.key, KEY);
    assert.equal(call.text, RAW_TEXT, `stripped goal expected, got ${JSON.stringify(call.text)}`);
    assert.deepEqual(call.taskIds, ['vi-000000000002']);
    assert.equal(call.workdir, workdirOf(KEY));

    // The record is cancelled — the woken incumbent owns the answer now.
    const after = await store.getThread(KEY, 't-1');
    assert.ok(after, 'the record row still reads back');
    assert.equal(after!.status, 'cancelled', `record must be cancelled, got ${after!.status}`);

    // NOT fired: the only dispatched job is the sibling's, from the pump.
    assert.deepEqual(
      rec.jobs.map((j) => j.th),
      [t2.n],
      `the steer record must never fire; fired: ${JSON.stringify(rec.jobs.map((j) => ({ th: j.th, text: j.text })))}`,
    );
    assert.equal(rec.jobs[0].text, 'plain sibling turn');

    // The wake logs info, warn-free.
    assert.ok(
      fx.logs.some((l) => l.level === 'info' && l.msg.includes('claim-time continuation woke')),
      `expected the wake info log; got ${JSON.stringify(fx.logs)}`,
    );
    assert.equal(
      fx.logs.filter((l) => l.level === 'warn').length,
      0,
      `no warns expected; got ${JSON.stringify(fx.logs.filter((l) => l.level === 'warn'))}`,
    );
  });

  it('T2a: seam absent — fires exactly as today (framed goal, no continuation call)', async () => {
    const fx = makeFixture();
    const rec = makeRunTurnRecorder();
    const fake = makeContFake('wake');
    // The pa surface carries steerPrefixFor but NO continueLaneConversation.
    const { continueLaneConversation: _omit, ...rest } = { continueLaneConversation: fake.cont } as Record<string, unknown>;
    void _omit;
    const deps = makePwaDeps(fx, makeExecPa(fx, rest as Partial<LaneExecutorPa>), rec.runTurnFn);

    const t1 = await seedQueued('t-1', {
      goal: FRAMED,
      steer: 'queue',
      conversationId: 'vi-000000000001',
      taskIds: ['vi-000000000002'],
    });
    await pumpPwaThreads(KEY, deps);
    await waitFor(() => rec.jobs.length >= 1, 'the dispatch to reach the worker');
    await engine._waitForThreadExecutionsForTest();

    assert.equal(fake.calls.length, 0, 'the absent seam is never consulted');
    assert.deepEqual(rec.jobs.map((j) => j.th), [t1.n], 'the record fired');
    assert.equal(rec.jobs[0].text, FRAMED, 'the framed goal rides the dispatch verbatim');
  });

  it('T2b: decider returns undefined — falls through to today’s fire', async () => {
    const fx = makeFixture();
    const rec = makeRunTurnRecorder();
    const fake = makeContFake('refuse');
    const deps = makePwaDeps(fx, makeExecPa(fx, { continueLaneConversation: fake.cont }), rec.runTurnFn);

    const t1 = await seedQueued('t-1', {
      goal: FRAMED,
      steer: 'queue',
      conversationId: 'vi-000000000001',
      taskIds: ['vi-000000000002'],
    });
    await pumpPwaThreads(KEY, deps);
    await waitFor(() => rec.jobs.length >= 1, 'the dispatch to reach the worker');
    await engine._waitForThreadExecutionsForTest();

    assert.equal(fake.calls.length, 1, 'the decider was consulted');
    assert.deepEqual(rec.jobs.map((j) => j.th), [t1.n], 'the record fired after the refusal');
    assert.equal(rec.jobs[0].text, FRAMED, 'the framed goal rides the dispatch verbatim');
    assert.equal((await store.getThread(KEY, 't-1'))!.status, 'done', 'the fired record settled done');
  });

  it('T2c: decider throws — warns and falls through to today’s fire', async () => {
    const fx = makeFixture();
    const rec = makeRunTurnRecorder();
    const fake = makeContFake('throw');
    const deps = makePwaDeps(fx, makeExecPa(fx, { continueLaneConversation: fake.cont }), rec.runTurnFn);

    const t1 = await seedQueued('t-1', {
      goal: FRAMED,
      steer: 'queue',
      conversationId: 'vi-000000000001',
      taskIds: ['vi-000000000002'],
    });
    await pumpPwaThreads(KEY, deps);
    await waitForLog(fx, 'warn', 'claim-time continuation failed', 'the throw warn');
    await waitFor(() => rec.jobs.length >= 1, 'the dispatch to reach the worker');
    await engine._waitForThreadExecutionsForTest();

    assert.equal(fake.calls.length, 1, 'the decider was consulted');
    assert.deepEqual(rec.jobs.map((j) => j.th), [t1.n], 'the record fired after the throw');
    assert.equal(rec.jobs[0].text, FRAMED, 'the framed goal rides the dispatch verbatim');
    assert.ok(
      fx.logs.some((l) => l.level === 'warn' && l.msg.includes('claim-time continuation failed')),
      `expected the throw warn; got ${JSON.stringify(fx.logs)}`,
    );
  });

  it('T3: route-created queued record (no steer) — the gate is never consulted, fires as today', async () => {
    const fx = makeFixture();
    const rec = makeRunTurnRecorder();
    const fake = makeContFake('wake');
    const deps = makePwaDeps(fx, makeExecPa(fx, { continueLaneConversation: fake.cont }), rec.runTurnFn);

    const t1 = await seedQueued('t-1', {
      goal: 'route-created turn',
      conversationId: 'vi-000000000001',
      taskIds: ['vi-000000000002'],
    });
    await pumpPwaThreads(KEY, deps);
    await waitFor(() => rec.jobs.length >= 1, 'the dispatch to reach the worker');
    await engine._waitForThreadExecutionsForTest();

    assert.equal(fake.calls.length, 0, `the gate must never consult the decider for a route record; got ${JSON.stringify(fake.calls)}`);
    assert.deepEqual(rec.jobs.map((j) => j.th), [t1.n], 'the record fired as today');
    assert.equal(rec.jobs[0].text, 'route-created turn');
  });

  it('T4: wake ok but cancelOneThread refuses — record stays, fire SKIPPED, warn logged', async () => {
    const fx = makeFixture();
    const rec = makeRunTurnRecorder();
    const fake = makeContFake('wake');
    const deps = makePwaDeps(
      fx,
      makeExecPa(fx, { continueLaneConversation: fake.cont }),
      rec.runTurnFn,
      // T4's store stub: the cancel refuses exactly as the real one does for a
      // record it may not flip (the real store cannot be wedged into that
      // state deterministically here — the refusal SHAPE is what T4 pins).
      { cancelOneThread: async () => false } as unknown as typeof store,
    );

    const t1 = await seedQueued('t-1', {
      goal: FRAMED,
      steer: 'queue',
      conversationId: 'vi-000000000001',
      taskIds: ['vi-000000000002'],
    });
    await firePwaRecords(KEY, [t1], deps);
    await waitForLog(fx, 'warn', 'fire skipped', 'the skip warn');
    await engine._waitForThreadExecutionsForTest();

    assert.equal(fake.calls.length, 1, 'the decider was consulted and accepted');
    const after = await store.getThread(KEY, 't-1');
    assert.ok(after, 'the record stays');
    assert.equal(after!.status, t1.status === 'queued' ? 'queued' : after!.status, `the record was not cancelled, got ${after!.status}`);
    assert.deepEqual(rec.jobs, [], `the fire must be SKIPPED (the text is durable in the incumbent); got ${JSON.stringify(rec.jobs)}`);
    assert.ok(
      fx.logs.some((l) => l.level === 'warn' && l.msg.toLowerCase().includes('fire skipped')),
      `expected the skip warn; got ${JSON.stringify(fx.logs)}`,
    );
  });
});
