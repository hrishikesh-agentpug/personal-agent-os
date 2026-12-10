/**
 * Unified routing brain phase D, WP-D13 (spec §4.16) — pwa steer + cancel on
 * the unified lane engine's record store:
 *
 *   ST1. interrupt with a dispatch-id-proven kill: the SAME record restarts —
 *        signal, kill, bump, queued siblings folded (cancelled 'folded into'),
 *        goal = composeInterruptPrompt, refire on the SAME resource, outcome
 *        'interrupted-dispatch' with redirected = the running record's own
 *        task ids minus the steer's;
 *   ST2. kill refused (spy returns 0): the queue arm — since WP-5 that is the
 *        in-flight APPEND arm (the running record of the conversation takes the
 *        raw text), the running record's goal and runSeq untouched; ST3's
 *        no-dispatch-id twin reaches the same arm and pins the no-kill rule;
 *   ST3. no ledger dispatch id: NO KILL (the stranger-kill rule) — queue arm;
 *   ST4. no running record, queue mode: 'queued-into-topic', dispatched;
 *   ST5. a non-pwa resource: 'dropped-non-pwa', nothing written (the second
 *        moat);
 *   ST6. oversize text: not-yet hold;
 *   ST7. cancel with a dispatch id: kill + purge every queued/running record
 *        carrying the task (killed 1, purged 2);
 *   ST8. cancel without a resource: purge only on the entry's own key.
 *
 * WP-5 (2026-10-05 spec §3.2) adds the steer queue arm's two rides into the
 * live session — the wave's T1-T7 table:
 *
 *   T1  queue steer into a RUNNING record WITH a captured session: NO new
 *       record, pendingInput +1, outcome 'queued-into-lane', voiceTaskIds united
 *   T2  same, NO session: still appends (session validity is a dispatch-time check)
 *   T3  pendingInput at cap: queueThreadInput refuses -> today's createThread
 *   T4  steer into an IDLE conversation with a done incumbent + session: the
 *       WP-1 wake fires (mode 'wake'), no record minted, 'queued-into-lane'
 *   T5  explicit interrupt into running work is UNCHANGED — and the two new
 *       arms never intercept it (the continuation seam is present and idle)
 *   T6  the queued text rides RAW (no steer prefix), asserted verbatim
 *   T7  a queueThreadInput refusal that is NOT the cap -> today's createThread
 *
 * WP-5 verify (2026-10-06) added the arm EDGE cases and the duplicate-answer
 * guard — T8-T11:
 *
 *   T8  a CONVERSATION MISMATCH (the running record belongs to another
 *       conversation): NO append — today's createThread, the running record
 *       untouched. The one case where fail-open would cross two conversations.
 *   T9  an UNPARSEABLE steer conversation: fail open per spec — the append
 *       arm runs on the lane's live record.
 *   T10 the id-union `updateThread` THROWS after `queueThreadInput` already
 *       succeeded: still settles 'queued-into-lane', NO second record — the
 *       input is durable, so a fall-through would answer the text twice.
 *   T11 the PUMP throws after a successful wake: still settles, NO second
 *       record (the verified fix — the wake arm's try used to span the pump,
 *       so this used to mint a sibling carrying the same text).
 *
 * Harness: D12's (temp PA_HOME + temp store root, the REAL pa-core thread
 * store + executor from pa/dist) plus channel-engine-e2e's makeDriver hang
 * pattern — runTurnFn HOLDS each job until released. T4/T5 drive the REAL
 * pa-core continuation decider over an injected ledger reader and a temp
 * session home. Never touches ~/.pa.
 */
import { describe, it, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  decideSteerResume,
  handlePwaThreadCancel,
  steerIntoPwaThreads,
  type PwaThreadSteerPa,
} from '../pwa-thread-steer.js';
import type { PwaRouteEntry } from '../pwa-thread-steer.js';
import { buildAnswerPointerText } from '../bridge-writer.js';
import { _waitForPwaFiresForTest, type PwaThreadDeps } from '../pwa-thread-adapter.js';
import type { LaneDispatch, LaneExecutorDeps, LaneExecutorPa } from '../lane-executor.js';

const store = await import('../../../../pa/dist/src/lib/lane-engine/thread-store.js');
const engine = await import('../../../../pa/dist/src/lib/lane-engine/executor.js');
const pwaLanes = await import('../../../../pa/dist/src/lib/lane-engine/pwa-lanes.js');
const entries = await import('../../../../pa/dist/src/lib/voice-inbox-entries.js');
const steerCompose = await import('../../../../pa/dist/src/lib/steer-compose.js');
const continuation = await import('../../../../pa/dist/src/lib/lane-engine/conversation-continuation.js');
const sessionResume = await import('../../../../pa/dist/src/lib/lane-engine/session-resume.js');
const brain = await import('../../../../pa/dist/src/lib/model-router/brain.js');

type ThreadRecord = import('../../../../pa/dist/src/lib/lane-engine/thread-store.js').ThreadRecord;

/** Temp root; recreated per test so afterEach can remove it. */
let DIR = '';

function makeSteerPa(over: Partial<PwaThreadSteerPa> = {}): PwaThreadSteerPa {
  const stops: Array<{ resource: string; dispatchId: string | undefined }> = [];
  const base = {
    voiceInboxConversationState: () => ({ workerResource: null, workerDispatchId: null, taskIds: [] }),
    voiceInboxTaskStates: () => new Map<string, { state: string; routedTo: string | null }>(),
    stopWorkerByResource: async (resource: string, _deps?: undefined, expectedDispatchId?: string) => {
      stops.push({ resource, dispatchId: expectedDispatchId });
      return resource === 'pwa-0_5-th1' && expectedDispatchId === 'disp-1' ? 1 : 0;
    },
    extractVoiceInboxTaskIds: entries.extractVoiceInboxTaskIds,
    PWA_LANE_RESOURCE_RE: entries.PWA_LANE_RESOURCE_RE,
    STEER_PREFIX_INTERRUPT: entries.STEER_PREFIX_INTERRUPT,
    STEER_PREFIX_QUEUE: entries.STEER_PREFIX_QUEUE,
    STEER_MESSAGE_MAX: entries.STEER_MESSAGE_MAX,
    steerPrefixFor: entries.steerPrefixFor,
    composeInterruptPrompt: steerCompose.composeInterruptPrompt,
  };
  const pa: PwaThreadSteerPa & { STEER_PREFIX_QUEUE: string } = { ...base, ...over };
  return pa;
}

/** The stop spy of the last made stub, for no-kill assertions. */
let stopCalls: Array<{ resource: string; dispatchId: string | undefined }> = [];

function makeSteerPaTracked(over: Partial<PwaThreadSteerPa> = {}): PwaThreadSteerPa {
  stopCalls = [];
  const pa = makeSteerPa({
    stopWorkerByResource: async (resource, _deps, expectedDispatchId) => {
      stopCalls.push({ resource, dispatchId: expectedDispatchId });
      return resource === 'pwa-0_5-th1' && expectedDispatchId === 'disp-1' ? 1 : 0;
    },
    ...over,
  });
  return pa;
}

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

function makeExecPa(): LaneExecutorPa {
  return {
    runWithFailover: async () => {
      throw new Error('runWithFailover must never run in this suite — runTurnFn owns dispatch');
    },
    loadSecrets: async () => ({}),
    listWorkerPids: async () => [],
    parsePaMeta: (output: string) => ({ cleaned: output, meta: null }),
    PA_META_PROTECTED_SKILLS: new Set(),
    validateWatchInput: () => ({ ok: false, error: 'stub' }),
    addWatchJob: async () => ({ ok: false, error: 'stub' }),
    appendKbNote: async () => false,
    readTopicRegistry: () => [],
    extractVoiceInboxTaskIds: entries.extractVoiceInboxTaskIds,
    PWA_WORKER_RULES: 'rules',
  };
}

function makePwaDeps(
  fx: Fixture,
  runTurnFn: (job: LaneDispatch) => Promise<{ output: string; worker: string }>,
  paOver: Partial<LaneExecutorPa> = {},
  storeMod: PwaThreadDeps['store'] = store,
): PwaThreadDeps {
  return {
    laneDeps: {
      pa: { ...makeExecPa(), ...paOver },
      voiceInboxDir: fx.viDir,
      paHomeDir: fx.paHomeDir,
      repoRoot: DIR,
      logFn: collectorLog(fx),
      runTurnFn,
    },
    store: storeMod,
    engine,
    pwaLanes,
    log: collectorLog(fx),
  };
}

/** WP-5's T4/T5 seam: the REAL pa-core continuation decider behind a spy, so a
 *  test can see whether the steer arms consulted it at all and what it decided. */
interface ContinuationSpy {
  calls: Array<{ args: unknown; result: Awaited<ReturnType<typeof continuation.continueLaneConversation>> }>;
  pa: Partial<LaneExecutorPa>;
}

function continuationSpy(): ContinuationSpy {
  const calls: ContinuationSpy['calls'] = [];
  return {
    calls,
    pa: {
      continueLaneConversation: async (args: Parameters<typeof continuation.continueLaneConversation>[0]) => {
        const result = await continuation.continueLaneConversation(args);
        calls.push({ args, result });
        return result;
      },
    },
  };
}

/** The ledger read the decider needs, fail-open injected (never opens sqlite). */
function injectLedger(conversationId: string, taskIds: string[], openTaskIds: string[]): void {
  continuation._setLaneLedgerReaderForTest(() => ({
    conversationId,
    taskIds,
    openTaskIds: new Set(openTaskIds),
  }));
}

/** A claude session file under the TEMP session home, so isLaneSessionValid passes. */
function writeClaudeSession(sessionId: string, workdir: string): void {
  const p = sessionResume.claudeSessionPath(sessionId, workdir);
  mkdirSync(join(p, '..'), { recursive: true });
  writeFileSync(p, '{}\n', 'utf8');
}

/** A store clone with ONE member swapped, so a refusal or a throw can be aimed
 *  at exactly that call — the real store cannot be made to throw that way (a
 *  broken dir makes `load` fail-to-empty instead of throwing, which answers
 *  `{ok:false}` from the WRONG place). Every other member stays real: T10 in
 *  particular proves the queued half against the real `queueThreadInput`. */
function storeOver(over: Partial<typeof store>): PwaThreadDeps['store'] {
  return { ...store, ...over };
}

/** channel-engine-e2e's makeDriver hang pattern: runTurnFn records every job
 *  and HOLDS it while a hang is armed on its resource. */
function makeHangDriver() {
  const jobs: LaneDispatch[] = [];
  const hangs = new Map<string, { promise: Promise<void>; release: () => void }>();
  const runTurnFn = async (job: LaneDispatch): Promise<{ output: string; worker: string }> => {
    jobs.push(job);
    const hang = hangs.get(job.resource);
    if (hang !== undefined) await hang.promise;
    return { output: 'ok', worker: 'fake' };
  };
  const armHang = (resource: string): void => {
    let release!: () => void;
    const promise = new Promise<void>((r) => { release = r; });
    hangs.set(resource, { promise, release });
  };
  const releaseAll = (): void => {
    for (const h of hangs.values()) h.release();
  };
  return { jobs, armHang, releaseAll, runTurnFn };
}

/** Teardown drain. A fire-and-forget steer refire (firePwaRecords) registers its execution with the engine only AFTER
 *  its async pre-execution steps, so draining executions first misses a fire still in that window: its execution
 *  then starts after teardown, lands on the NEXT test's store (same lane key, same record ids) and settles that
 *  test's seeded t-1 as done (SR13 'queued-into-lane', SR15 stale united task ids). Fires first, then the executions
 *  they registered, repeated until both are idle. */
async function drainFiresAndExecutionsForTest(): Promise<void> {
  for (let i = 0; i < 3; i++) {
    await _waitForPwaFiresForTest();
    await engine._waitForThreadExecutionsForTest();
  }
}

async function waitFor(cond: () => boolean, what: string): Promise<void> {
  const deadline = Date.now() + 5000;
  while (!cond()) {
    if (Date.now() > deadline) assert.fail(`timed out waiting for ${what}`);
    await new Promise((r) => setTimeout(r, 25));
  }
}

interface SteerState {
  workerResource: string | null;
  workerDispatchId: string | null;
  taskIds: string[];
}

const CONV = 'vi-0000000000c1';

function steerEntry(over: Partial<PwaRouteEntry> = {}): PwaRouteEntry {
  return {
    q_id: 'rq-9',
    ts: '2026-09-29T00:00:00.000Z',
    task_id: 'vi-000000000009',
    chat_id: 0,
    thread_id: 5,
    text: 'turn left instead',
    kind: 'steer',
    steer_mode: 'interrupt',
    steer_conversation: CONV,
    ref_id: 's-test0000000',
    ...over,
  };
}

function stateOver(over: Partial<SteerState>): Partial<PwaThreadSteerPa> {
  return { voiceInboxConversationState: () => ({ workerResource: null, workerDispatchId: null, taskIds: [], ...over }) };
}

/** Seed one record with a chosen status; returns the record. */
async function seed(
  key: string,
  workdir: string,
  init: { goal: string; voiceTaskIds?: string[]; conversationId?: string; status: 'running' | 'queued' | 'done'; session?: ThreadRecord['session'] },
): Promise<{ id: string; n: number; runSeq: number }> {
  const created = await store.createThread(key, {
    title: 'Seeded turn',
    goal: init.goal,
    workdir,
    ...(init.voiceTaskIds !== undefined ? { voiceTaskIds: init.voiceTaskIds } : {}),
    ...(init.conversationId !== undefined ? { conversationId: init.conversationId } : {}),
    startQueued: true,
  });
  assert.ok(created.ok, `seed createThread: ${JSON.stringify(created)}`);
  const seededId = created.ok ? created.thread.id : '';
  if (init.status !== 'queued') {
    await store.updateThread(key, seededId, {
      status: init.status,
      ...(init.session !== undefined ? { session: init.session } : {}),
      ...(init.status === 'done' ? { lastResult: 'answered' } : {}),
    });
  }
  const row = await store.getThread(key, seededId);
  assert.ok(row, 'seeded record exists');
  return { id: row!.id, n: row!.n, runSeq: row!.runSeq };
}

describe('pwa thread steer + cancel on the unified lane engine (phase D WP-D13)', () => {
  beforeEach(() => {
    DIR = mkdtempSync(join(tmpdir(), 'pwa-thread-steer-'));
    store.configureThreadStore({
      channel: 'pwa',
      rootDir: () => join(DIR, 'lane-threads'),
      maxGoalChars: 1_000_000,
      maxVoiceTaskIds: 200,
      emitTopicEvents: false,
    });
  });

  afterEach(async () => {
    // The steer refire sites call firePwaRecords fire-and-forget; its
    // pre-execution async can outlive this test — drain it BEFORE the dir
    // removal, or a late-fired execution lands on the next test's store
    // (same lane key, same record ids) and completes its t-1 as 'done'.
    await drainFiresAndExecutionsForTest();
    // The WP-5 seams are process-global — leaving them armed would leak the
    // injected ledger/session home into the next file in the same process.
    continuation._setLaneLedgerReaderForTest(undefined);
    sessionResume._setSessionHomeDirForTest(undefined);
    store._resetThreadStoreConfigForTest();
    store._clearThreadsForTest();
    rmSync(DIR, { recursive: true, force: true });
  });

  it('ST1: interrupt restarts the SAME record — fold, compose, refire on the same resource', async () => {
    const fx = makeFixture();
    const driver = makeHangDriver();
    driver.armHang('pwa-0_5-th1');
    const deps = makePwaDeps(fx, driver.runTurnFn);
    const pa = makeSteerPaTracked(stateOver({ workerResource: 'pwa-0_5-th1', workerDispatchId: 'disp-1', taskIds: ['vi-000000000001'] }));
    const workdir = join(fx.paHomeDir, 'topic-brains', '0_5');
    const t1 = await seed('0_5', workdir, { goal: 'run', voiceTaskIds: ['vi-000000000001'], conversationId: CONV, status: 'running' });
    await seed('0_5', workdir, { goal: 'q', conversationId: CONV, status: 'queued' });

    const result = await steerIntoPwaThreads(steerEntry(), { pa, thread: deps });

    assert.equal(result.settled, true, `settled: ${JSON.stringify(result)}`);
    assert.equal(result.outcome, 'interrupted-dispatch', `outcome: ${JSON.stringify(result)}`);
    assert.equal(result.resource, 'pwa-0_5-th1');
    assert.deepEqual(result.redirected, ['vi-000000000001'], `redirected: ${JSON.stringify(result)}`);

    // The queued sibling folded into the running record.
    const t2 = await store.getThread('0_5', 't-2');
    assert.equal(t2?.status, 'cancelled', `t-2 status: ${t2?.status}`);
    assert.equal(t2?.lastError, 'folded into t-1', `t-2 lastError: ${t2?.lastError}`);

    // The running record carries the composed goal.
    const expectedGoal = pa.composeInterruptPrompt({
      runningText: 'run',
      drained: ['q'],
      steerText: 'turn left instead',
      interruptPrefix: entries.STEER_PREFIX_INTERRUPT,
    });
    const t1After = await store.getThread('0_5', 't-1');
    assert.equal(t1After?.goal, expectedGoal, `t-1 goal: ${t1After?.goal}`);
    assert.equal(t1After?.pwa?.steer, 'interrupt', `t-1 pwa.steer: ${JSON.stringify(t1After?.pwa)}`);
    assert.deepEqual(t1After?.voiceTaskIds, ['vi-000000000009', 'vi-000000000001']);

    // The refire reached the runTurnFn seam on the SAME resource with the
    // composed goal.
    await waitFor(() => driver.jobs.length >= 1, 'the refired job');
    const job = driver.jobs[0];
    assert.equal(job.resource, 'pwa-0_5-th1', `job resource: ${job.resource}`);
    assert.equal(job.text, expectedGoal, 'the refired job runs the composed goal');

    // Kill was dispatch-id-proven.
    assert.deepEqual(stopCalls, [{ resource: 'pwa-0_5-th1', dispatchId: 'disp-1' }]);

    // runSeq moved exactly two: the steer's bump + the refired executor's bump.
    driver.releaseAll();
    await engine._waitForThreadExecutionsForTest();
    const t1Settled = await store.getThread('0_5', 't-1');
    assert.equal(t1Settled?.runSeq, t1.runSeq + 2, `runSeq ${t1Settled?.runSeq} vs pre-steer ${t1.runSeq}`);
  });

  it('ST2: a refused kill (spy 0) falls to the queue arm — the WP-5 append arm, running record untouched', async () => {
    const fx = makeFixture();
    const driver = makeHangDriver();
    const deps = makePwaDeps(fx, driver.runTurnFn);
    const pa = makeSteerPaTracked(stateOver({ workerResource: 'pwa-0_5-th1', workerDispatchId: 'disp-2', taskIds: ['vi-000000000001'] }));
    const workdir = join(fx.paHomeDir, 'topic-brains', '0_5');
    const t1 = await seed('0_5', workdir, { goal: 'run', voiceTaskIds: ['vi-000000000001'], conversationId: CONV, status: 'running' });

    // dispatch 'disp-2' never matches the spy's 1 → killed 0.
    const result = await steerIntoPwaThreads(steerEntry(), { pa, thread: deps });

    assert.equal(result.settled, true, `settled: ${JSON.stringify(result)}`);
    assert.equal(result.outcome, 'queued-into-lane', `outcome: ${JSON.stringify(result)}`);
    await engine._waitForThreadExecutionsForTest();

    // WP-5: the running record of THIS conversation is the append target, so
    // the steer rides its pendingInput (raw text, no prefix) instead of minting
    // a contextless sibling. ST2's pre-WP-5 shape (a new t-2) is the T7 fallback.
    assert.equal(await store.getThread('0_5', 't-2'), undefined, 'no second record was minted');
    const t1After = await store.getThread('0_5', t1.id);
    assert.deepEqual(t1After?.pendingInput, ['turn left instead'], `t-1 pendingInput: ${JSON.stringify(t1After?.pendingInput)}`);
    assert.equal(t1After?.goal, 'run', 'the running record goal untouched');
    assert.equal(t1After?.runSeq, t1.runSeq, 'the running record runSeq untouched');
  });

  it('ST3: no ledger dispatch id — NO KILL, queue arm', async () => {
    const fx = makeFixture();
    const driver = makeHangDriver();
    const deps = makePwaDeps(fx, driver.runTurnFn);
    const pa = makeSteerPaTracked(stateOver({ workerResource: 'pwa-0_5-th1', workerDispatchId: null, taskIds: ['vi-000000000001'] }));
    const workdir = join(fx.paHomeDir, 'topic-brains', '0_5');
    await seed('0_5', workdir, { goal: 'run', voiceTaskIds: ['vi-000000000001'], conversationId: CONV, status: 'running' });

    const result = await steerIntoPwaThreads(steerEntry(), { pa, thread: deps });

    assert.equal(result.outcome, 'queued-into-lane', `outcome: ${JSON.stringify(result)}`);
    assert.equal(stopCalls.length, 0, 'the stop spy was never called');
    await engine._waitForThreadExecutionsForTest();
  });

  it('ST4: no running record, queue mode — queued-into-topic and dispatched', async () => {
    const fx = makeFixture();
    const driver = makeHangDriver();
    const deps = makePwaDeps(fx, driver.runTurnFn);
    const pa = makeSteerPaTracked();
    const workdir = join(fx.paHomeDir, 'topic-brains', '0_5');

    const result = await steerIntoPwaThreads(steerEntry({ steer_mode: 'queue' }), { pa, thread: deps });

    assert.equal(result.settled, true, `settled: ${JSON.stringify(result)}`);
    assert.equal(result.outcome, 'queued-into-topic', `outcome: ${JSON.stringify(result)}`);

    await waitFor(() => driver.jobs.length >= 1, 'the dispatched record');
    assert.equal(driver.jobs[0].resource, 'pwa-0_5-th1');
    const rec = await store.getThread('0_5', 't-1');
    assert.ok(rec, 'the record exists');
    driver.releaseAll();
    await engine._waitForThreadExecutionsForTest();
  });

  it('ST5: a non-pwa resource is dropped, nothing written', async () => {
    const fx = makeFixture();
    const driver = makeHangDriver();
    const deps = makePwaDeps(fx, driver.runTurnFn);
    const pa = makeSteerPaTracked(stateOver({ workerResource: 'topic--1001234567890_5001-th2', workerDispatchId: 'disp-1', taskIds: [] }));

    const result = await steerIntoPwaThreads(steerEntry(), { pa, thread: deps });

    assert.equal(result.settled, true, `settled: ${JSON.stringify(result)}`);
    assert.equal(result.outcome, 'dropped-non-pwa', `outcome: ${JSON.stringify(result)}`);
    const counts = await store.countThreads('0_5');
    assert.equal(
      counts.running + counts.queued + counts.done + counts.failed + counts.cancelled,
      0,
      `nothing written: ${JSON.stringify(counts)}`,
    );
    assert.ok(
      fx.logs.some((l) => l.level === 'warn' && l.msg.startsWith('dropping a pwa steer aimed at a non-pwa resource')),
      `the drop warn line: ${JSON.stringify(fx.logs)}`,
    );
  });

  it('ST6: oversize text RELEASES (D1, 2026-11-12 — was a not-yet hold), nothing written', async () => {
    const fx = makeFixture();
    const driver = makeHangDriver();
    const deps = makePwaDeps(fx, driver.runTurnFn);
    const pa = makeSteerPaTracked();
    const workdir = join(fx.paHomeDir, 'topic-brains', '0_5');
    await seed('0_5', workdir, { goal: 'run', status: 'running' });

    const big = 'x'.repeat(entries.STEER_MESSAGE_MAX + 1);
    const result = await steerIntoPwaThreads(steerEntry({ steer_mode: 'queue', text: big }), { pa, thread: deps });

    assert.equal(result.settled, false, `settled: ${JSON.stringify(result)}`);
    assert.equal(result.outcome, 'released', `outcome: ${JSON.stringify(result)}`);
    assert.equal(result.release, true, `release: ${JSON.stringify(result)}`);
    const counts = await store.countThreads('0_5');
    assert.equal(
      counts.running + counts.queued + counts.done + counts.failed + counts.cancelled,
      1,
      `only the seeded record: ${JSON.stringify(counts)}`,
    );
  });

  it('ST7: cancel with a dispatch id — kill + purge every record carrying the task', async () => {
    const fx = makeFixture();
    const driver = makeHangDriver();
    const deps = makePwaDeps(fx, driver.runTurnFn);
    const pa = makeSteerPaTracked();
    const workdir = join(fx.paHomeDir, 'topic-brains', '0_5');
    await seed('0_5', workdir, { goal: 'run', voiceTaskIds: ['vi-000000000001'], status: 'running' });
    await seed('0_5', workdir, { goal: 'q', voiceTaskIds: ['vi-000000000001'], status: 'queued' });

    await handlePwaThreadCancel(
      steerEntry({ kind: 'cancel', task_id: 'vi-000000000001', worker_resource: 'pwa-0_5-th1', worker_dispatch_id: 'disp-1', steer_mode: undefined, steer_conversation: undefined }),
      { pa, thread: deps },
    );

    const t1 = await store.getThread('0_5', 't-1');
    const t2 = await store.getThread('0_5', 't-2');
    assert.equal(t1?.status, 'cancelled', `t-1 status: ${t1?.status}`);
    assert.equal(t2?.status, 'cancelled', `t-2 status: ${t2?.status}`);
    const handled = fx.logs.find((l) => l.msg === 'pwa cancel handled');
    assert.ok(handled, `the handled log line: ${JSON.stringify(fx.logs)}`);
    assert.equal(handled?.ctx?.killed, 1, `killed: ${JSON.stringify(handled?.ctx)}`);
    assert.equal(handled?.ctx?.purged, 2, `purged: ${JSON.stringify(handled?.ctx)}`);
  });

  it('ST8: cancel without a resource — purge only on the entry key', async () => {
    const fx = makeFixture();
    const driver = makeHangDriver();
    const deps = makePwaDeps(fx, driver.runTurnFn);
    const pa = makeSteerPaTracked();
    const workdir = join(fx.paHomeDir, 'topic-brains', '0_5');
    await seed('0_5', workdir, { goal: 'q', voiceTaskIds: ['vi-000000000001'], status: 'queued' });

    await handlePwaThreadCancel(
      steerEntry({ kind: 'cancel', task_id: 'vi-000000000001', worker_resource: undefined, worker_dispatch_id: undefined, steer_mode: undefined, steer_conversation: undefined }),
      { pa, thread: deps },
    );

    const t1 = await store.getThread('0_5', 't-1');
    assert.equal(t1?.status, 'cancelled', `t-1 status: ${t1?.status}`);
    assert.ok(
      fx.logs.some((l) => l.level === 'info' && l.msg === 'pwa cancel without a worker resource — purge only'),
      `the purge-only info line: ${JSON.stringify(fx.logs)}`,
    );
    const handled = fx.logs.find((l) => l.msg === 'pwa cancel handled');
    assert.equal(handled?.ctx?.killed, 0, `killed: ${JSON.stringify(handled?.ctx)}`);
    assert.equal(handled?.ctx?.purged, 1, `purged: ${JSON.stringify(handled?.ctx)}`);
  });

  // --- WP-5 (2026-10-05 spec §3.2): the steer queue arm rides the session ---

  const VI_A = 'vi-000000000001'; // the conversation's root / its conversation id
  const VI_B = 'vi-000000000002'; // the follow-up steer's own task
  const SESSION = { session_id: 'sess-wp5', worker: 'claude', started_at: new Date().toISOString() };

  it('T1: queue steer into a RUNNING record with a captured session appends — no record minted, ids united', async () => {
    const fx = makeFixture();
    const driver = makeHangDriver();
    const spy = continuationSpy();
    const deps = makePwaDeps(fx, driver.runTurnFn, spy.pa);
    const pa = makeSteerPaTracked(stateOver({ workerResource: 'pwa-0_5-th1', workerDispatchId: 'disp-1', taskIds: [VI_A] }));
    const workdir = join(fx.paHomeDir, 'topic-brains', '0_5');
    await seed('0_5', workdir, { goal: 'run', voiceTaskIds: [VI_A], conversationId: CONV, status: 'running', session: SESSION });

    const result = await steerIntoPwaThreads(steerEntry({ steer_mode: 'queue' }), { pa, thread: deps });
    await engine._waitForThreadExecutionsForTest();

    assert.equal(result.settled, true, `settled: ${JSON.stringify(result)}`);
    assert.equal(result.outcome, 'queued-into-lane', `outcome: ${JSON.stringify(result)}`);
    assert.equal(await store.getThread('0_5', 't-2'), undefined, 'no second record was minted');
    const t1 = await store.getThread('0_5', 't-1');
    assert.deepEqual(t1?.pendingInput, ['turn left instead'], `t-1 pendingInput: ${JSON.stringify(t1?.pendingInput)}`);
    assert.deepEqual(t1?.voiceTaskIds, ['vi-000000000009', VI_A], `t-1 voiceTaskIds: ${JSON.stringify(t1?.voiceTaskIds)}`);
    assert.equal(t1?.goal, 'run', 'the running record goal is untouched — the text rides pendingInput');
    // The append arm never consults the WP-1 decider (that is the idle arm's job).
    assert.equal(spy.calls.length, 0, `the continuation seam was consulted: ${JSON.stringify(spy.calls)}`);
  });

  it('T2: the same steer on a sessionless RUNNING record still appends (session validity is a dispatch-time check)', async () => {
    const fx = makeFixture();
    const driver = makeHangDriver();
    const deps = makePwaDeps(fx, driver.runTurnFn);
    const pa = makeSteerPaTracked(stateOver({ workerResource: 'pwa-0_5-th1', workerDispatchId: 'disp-1', taskIds: [VI_A] }));
    const workdir = join(fx.paHomeDir, 'topic-brains', '0_5');
    await seed('0_5', workdir, { goal: 'run', voiceTaskIds: [VI_A], conversationId: CONV, status: 'running' });

    const result = await steerIntoPwaThreads(steerEntry({ steer_mode: 'queue' }), { pa, thread: deps });
    await engine._waitForThreadExecutionsForTest();

    assert.equal(result.outcome, 'queued-into-lane', `outcome: ${JSON.stringify(result)}`);
    assert.equal(await store.getThread('0_5', 't-2'), undefined, 'no second record was minted');
    const t1 = await store.getThread('0_5', 't-1');
    assert.deepEqual(t1?.pendingInput, ['turn left instead'], `t-1 pendingInput: ${JSON.stringify(t1?.pendingInput)}`);
  });

  it('T3: pendingInput at the cap — queueThreadInput refuses and today\'s createThread runs', async () => {
    const fx = makeFixture();
    const driver = makeHangDriver();
    const deps = makePwaDeps(fx, driver.runTurnFn);
    const pa = makeSteerPaTracked(stateOver({ workerResource: 'pwa-0_5-th1', workerDispatchId: 'disp-1', taskIds: [VI_A] }));
    const workdir = join(fx.paHomeDir, 'topic-brains', '0_5');
    await seed('0_5', workdir, { goal: 'run', voiceTaskIds: [VI_A], conversationId: CONV, status: 'running' });
    for (let i = 0; i < store.MAX_PENDING_INPUT_PER_THREAD; i++) {
      const queued = await store.queueThreadInput('0_5', 't-1', `filler ${i}`);
      assert.ok(queued.ok, `filler ${i} queued: ${JSON.stringify(queued)}`);
    }

    const result = await steerIntoPwaThreads(steerEntry({ steer_mode: 'queue' }), { pa, thread: deps });
    await engine._waitForThreadExecutionsForTest();

    assert.equal(result.settled, true, `settled: ${JSON.stringify(result)}`);
    assert.equal(result.outcome, 'queued-into-lane', `outcome: ${JSON.stringify(result)}`);
    const t2 = await store.getThread('0_5', 't-2');
    assert.ok(t2, 'today\'s createThread ran');
    assert.equal(t2?.goal, `${entries.STEER_PREFIX_QUEUE}turn left instead`, `t-2 goal: ${t2?.goal}`);
    assert.equal(t2?.pwa?.steer, 'queue', `t-2 pwa.steer: ${JSON.stringify(t2?.pwa)}`);
    const t1 = await store.getThread('0_5', 't-1');
    assert.equal(t1?.pendingInput.length, store.MAX_PENDING_INPUT_PER_THREAD, 'the capped record was not written to');
  });

  it('T4: a steer into an IDLE conversation wakes the done incumbent (WP-1 mode wake) — no record minted', async () => {
    const fx = makeFixture();
    const driver = makeHangDriver();
    driver.armHang('pwa-0_5-th1');
    const spy = continuationSpy();
    const deps = makePwaDeps(fx, driver.runTurnFn, spy.pa);
    const pa = makeSteerPaTracked();
    const workdir = join(fx.paHomeDir, 'topic-brains', '0_5');
    sessionResume._setSessionHomeDirForTest(join(DIR, 'claude-home'));
    writeClaudeSession(SESSION.session_id, workdir);
    injectLedger(CONV, [VI_A, VI_B], [VI_B]);
    await seed('0_5', workdir, { goal: 'what is 4 ABC in USD?', voiceTaskIds: [VI_A], conversationId: CONV, status: 'done', session: SESSION });

    const text = 'Also what is 44 ABC?';
    // try/finally on the armed hang: a failure before releaseAll leaves the
    // run pending and node --test reports every later subtest cancelledByParent,
    // which reads as failures that are not this suite's.
    let result: Awaited<ReturnType<typeof steerIntoPwaThreads>>;
    try {
      result = await steerIntoPwaThreads(
        steerEntry({ steer_mode: 'queue', task_id: VI_B, steer_conversation: CONV, text }),
        { pa, thread: deps },
      );

      assert.equal(result.settled, true, `settled: ${JSON.stringify(result)}`);
      assert.equal(result.outcome, 'queued-into-lane', `outcome: ${JSON.stringify(result)}`);
      assert.equal(spy.calls.length, 1, `the wake arm called the decider exactly once: ${JSON.stringify(spy.calls)}`);
      // The pinned call shape: the turn's ids + RAW text + this lane's workdir, and
      // NO carry/chain (spec §2.1's deferral — dispatch-time gating decides the CLI).
      assert.deepEqual(spy.calls[0]?.args, { key: '0_5', taskIds: [VI_B], text, workdir });
      // b989a75 (WP2 gate 3): the wake result carries `threadN` — the record's
      // own n — and the settle line names the woken record's resource from it.
      assert.deepEqual(spy.calls[0]?.result, { ok: true, threadId: 't-1', mode: 'wake', threadN: 1 });
      assert.equal(await store.getThread('0_5', 't-2'), undefined, 'no record was minted beside the woken one');

      // The woken incumbent is the record that runs — the steer task id replaced
      // the terminal one (nextVoiceTaskIds drops ids the ledger has closed).
      await waitFor(() => driver.jobs.length >= 1, 'the woken record dispatch');
      assert.equal(driver.jobs[0].resource, 'pwa-0_5-th1', `job resource: ${driver.jobs[0].resource}`);
      assert.equal(result.resource, 'pwa-0_5-th1', `settle resource: ${JSON.stringify(result)}`);
      assert.deepEqual(driver.jobs[0].task_ids, [VI_B], `job task_ids: ${JSON.stringify(driver.jobs[0].task_ids)}`);
      const t1 = await store.getThread('0_5', 't-1');
      assert.deepEqual(t1?.voiceTaskIds, [VI_B], `t-1 voiceTaskIds: ${JSON.stringify(t1?.voiceTaskIds)}`);
    } finally {
      driver.releaseAll();
      await engine._waitForThreadExecutionsForTest();
    }
  });

  it('T5: an explicit interrupt into running work is untouched — and the queue arms never intercept it', async () => {
    const fx = makeFixture();
    const driver = makeHangDriver();
    driver.armHang('pwa-0_5-th1');
    const spy = continuationSpy();
    const deps = makePwaDeps(fx, driver.runTurnFn, spy.pa);
    const pa = makeSteerPaTracked(stateOver({ workerResource: 'pwa-0_5-th1', workerDispatchId: 'disp-1', taskIds: [VI_A] }));
    const workdir = join(fx.paHomeDir, 'topic-brains', '0_5');
    injectLedger(CONV, [VI_A, VI_B], [VI_B]);
    await seed('0_5', workdir, { goal: 'run', voiceTaskIds: [VI_A], conversationId: CONV, status: 'running', session: SESSION });

    const result = await steerIntoPwaThreads(steerEntry({ steer_mode: 'interrupt' }), { pa, thread: deps });

    // NOTE: no `_waitForThreadExecutionsForTest()` before the release — the
    // refired run is HELD by the armed hang, so waiting on it here drains the
    // event loop and node --test cancels every later subtest.
    try {
      assert.equal(result.settled, true, `settled: ${JSON.stringify(result)}`);
      assert.equal(result.outcome, 'interrupted-dispatch', `outcome: ${JSON.stringify(result)}`);
      assert.deepEqual(result.redirected, [VI_A], `redirected: ${JSON.stringify(result)}`);
      assert.deepEqual(stopCalls, [{ resource: 'pwa-0_5-th1', dispatchId: 'disp-1' }], 'the kill was dispatch-id-proven');
      // The explicit arm is the ONLY cancel path: neither the idle wake nor the
      // in-flight append was consulted, even though the seam was present and armed.
      assert.equal(spy.calls.length, 0, `the continuation seam was consulted: ${JSON.stringify(spy.calls)}`);
      const t1 = await store.getThread('0_5', 't-1');
      assert.deepEqual(t1?.pendingInput, [], `t-1 pendingInput: ${JSON.stringify(t1?.pendingInput)}`);
      assert.equal(t1?.pwa?.steer, 'interrupt', `t-1 pwa.steer: ${JSON.stringify(t1?.pwa)}`);
      await waitFor(() => driver.jobs.length >= 1, 'the refired job');
    } finally {
      driver.releaseAll();
      await engine._waitForThreadExecutionsForTest();
    }
  });

  it('T6: the appended text rides RAW — verbatim, with no steer prefix', async () => {
    const fx = makeFixture();
    const driver = makeHangDriver();
    const deps = makePwaDeps(fx, driver.runTurnFn);
    const pa = makeSteerPaTracked(stateOver({ workerResource: 'pwa-0_5-th1', workerDispatchId: 'disp-1', taskIds: [VI_A] }));
    const workdir = join(fx.paHomeDir, 'topic-brains', '0_5');
    await seed('0_5', workdir, { goal: 'run', voiceTaskIds: [VI_A], conversationId: CONV, status: 'running' });

    const text = 'Also what is 44 ABC? — keep the same rounding';
    const result = await steerIntoPwaThreads(steerEntry({ steer_mode: 'queue', text }), { pa, thread: deps });
    await engine._waitForThreadExecutionsForTest();

    assert.equal(result.outcome, 'queued-into-lane', `outcome: ${JSON.stringify(result)}`);
    const t1 = await store.getThread('0_5', 't-1');
    assert.deepEqual(t1?.pendingInput, [text], `t-1 pendingInput: ${JSON.stringify(t1?.pendingInput)}`);
    assert.equal((t1?.pendingInput[0] ?? '').startsWith(entries.STEER_PREFIX_QUEUE.trim().slice(0, 20)), false, 'no steer prefix was added');
    assert.equal((t1?.pendingInput[0] ?? '').startsWith(entries.STEER_PREFIX_INTERRUPT.trim().slice(0, 20)), false, 'no interrupt prefix was added');
  });

  it('T6-lean: the appended text rides lean_text when present — queueThreadInput gets lean_text, not the full entry.text', async () => {
    const fx = makeFixture();
    const driver = makeHangDriver();
    const deps = makePwaDeps(fx, driver.runTurnFn);
    const pa = makeSteerPaTracked(stateOver({ workerResource: 'pwa-0_5-th1', workerDispatchId: 'disp-1', taskIds: [VI_A] }));
    const workdir = join(fx.paHomeDir, 'topic-brains', '0_5');
    await seed('0_5', workdir, { goal: 'run', voiceTaskIds: [VI_A], conversationId: CONV, status: 'running' });

    const leanText = 'Also what is 44 ABC? — keep the same rounding';
    const fullText = leanText + ' x'.repeat(500); // well past any sane injection budget
    const result = await steerIntoPwaThreads(steerEntry({ steer_mode: 'queue', text: fullText, lean_text: leanText }), { pa, thread: deps });
    await engine._waitForThreadExecutionsForTest();

    assert.equal(result.outcome, 'queued-into-lane', `outcome: ${JSON.stringify(result)}`);
    const t1 = await store.getThread('0_5', 't-1');
    // The lean_text was queued, NOT the full 3000+ char entry.text.
    assert.deepEqual(t1?.pendingInput, [leanText], `t-1 pendingInput should hold the lean text, not the full: ${JSON.stringify(t1?.pendingInput)}`);
  });

  it('T6-lean-admit: cold entry.text ~3.9k (prefix + cold > STEER_MESSAGE_MAX) + short lean_text settles at once with exactly the lean payload queued', async () => {
    const fx = makeFixture();
    const driver = makeHangDriver();
    const deps = makePwaDeps(fx, driver.runTurnFn);
    const pa = makeSteerPaTracked(stateOver({ workerResource: 'pwa-0_5-th1', workerDispatchId: 'disp-1', taskIds: [VI_A] }));
    const workdir = join(fx.paHomeDir, 'topic-brains', '0_5');
    await seed('0_5', workdir, { goal: 'run', voiceTaskIds: [VI_A], conversationId: CONV, status: 'running' });

    const leanText = 'Also what is 44 ABC? - keep the same rounding';
    const coldText = 'c'.repeat(3950);
    assert.ok(entries.steerPrefixFor('queue').length + coldText.length > entries.STEER_MESSAGE_MAX, 'fixture: cold framed text breaches the cap');
    const result = await steerIntoPwaThreads(steerEntry({ steer_mode: 'queue', text: coldText, lean_text: leanText }), { pa, thread: deps });
    await engine._waitForThreadExecutionsForTest();

    assert.equal(result.settled, true, `settled: ${JSON.stringify(result)}`);
    assert.equal(result.outcome, 'queued-into-lane', `outcome: ${JSON.stringify(result)}`);
    const t1 = await store.getThread('0_5', 't-1');
    assert.deepEqual(t1?.pendingInput, [leanText]);
  });

  it('T4-lean: the wake arm passes lean_text to the decider — not the full entry.text', async () => {
    const fx = makeFixture();
    const driver = makeHangDriver();
    driver.armHang('pwa-0_5-th1');
    const spy = continuationSpy();
    const deps = makePwaDeps(fx, driver.runTurnFn, spy.pa);
    const pa = makeSteerPaTracked();
    const workdir = join(fx.paHomeDir, 'topic-brains', '0_5');
    sessionResume._setSessionHomeDirForTest(join(DIR, 'claude-home'));
    writeClaudeSession(SESSION.session_id, workdir);
    injectLedger(CONV, [VI_A, VI_B], [VI_B]);
    await seed('0_5', workdir, { goal: 'what is 4 ABC in USD?', voiceTaskIds: [VI_A], conversationId: CONV, status: 'done', session: SESSION });

    const leanText = 'lean: also what is 44 ABC?';
    const fullText = leanText + ' y'.repeat(500);
    let result: Awaited<ReturnType<typeof steerIntoPwaThreads>>;
    try {
      result = await steerIntoPwaThreads(
        steerEntry({ steer_mode: 'queue', task_id: VI_B, steer_conversation: CONV, text: fullText, lean_text: leanText }),
        { pa, thread: deps },
      );

      assert.equal(result.settled, true, `settled: ${JSON.stringify(result)}`);
      assert.equal(result.outcome, 'queued-into-lane', `outcome: ${JSON.stringify(result)}`);
      assert.equal(spy.calls.length, 1, `the wake arm called the decider exactly once: ${JSON.stringify(spy.calls)}`);
      // The decider received the lean text, not the full text.
      const wakeArgs = spy.calls[0]?.args as { text: string };
      assert.equal(wakeArgs?.text, leanText, `the decider got lean_text, not the full text: ${wakeArgs?.text}`);
      assert.equal(await store.getThread('0_5', 't-2'), undefined, 'no record was minted beside the woken one');
    } finally {
      driver.releaseAll();
      await engine._waitForThreadExecutionsForTest();
    }
  });

  it('T7: a queueThreadInput refusal that is NOT the cap falls through to today\'s createThread', async () => {
    const fx = makeFixture();
    const driver = makeHangDriver();
    const deps = makePwaDeps(fx, driver.runTurnFn);
    const pa = makeSteerPaTracked(stateOver({ workerResource: 'pwa-0_5-th1', workerDispatchId: 'disp-1', taskIds: [VI_A] }));
    const workdir = join(fx.paHomeDir, 'topic-brains', '0_5');
    await seed('0_5', workdir, { goal: 'run', voiceTaskIds: [VI_A], conversationId: CONV, status: 'running' });

    // Whitespace-only text: queueThreadInput trims it to '' and refuses
    // ('message must be 1..4000 chars') — a refusal path the cap never covers.
    const result = await steerIntoPwaThreads(steerEntry({ steer_mode: 'queue', text: '   ' }), { pa, thread: deps });
    await engine._waitForThreadExecutionsForTest();

    assert.equal(result.settled, true, `settled: ${JSON.stringify(result)}`);
    assert.equal(result.outcome, 'queued-into-lane', `outcome: ${JSON.stringify(result)}`);
    const t2 = await store.getThread('0_5', 't-2');
    assert.ok(t2, 'today\'s createThread ran');
    assert.equal(t2?.goal, entries.STEER_PREFIX_QUEUE.trim(), `t-2 goal: ${t2?.goal}`);
    assert.equal(t2?.pwa?.steer, 'queue', `t-2 pwa.steer: ${JSON.stringify(t2?.pwa)}`);
    const t1 = await store.getThread('0_5', 't-1');
    assert.deepEqual(t1?.pendingInput, [], 'the refusal left the running record untouched');
  });

  it('ST-lean: a queued-steer fall-through with lean_text stores pwa.leanGoal and the full goal (G6.2)', async () => {
    const fx = makeFixture();
    const driver = makeHangDriver();
    const deps = makePwaDeps(fx, driver.runTurnFn);
    const pa = makeSteerPaTracked();
    const workdir = join(fx.paHomeDir, 'topic-brains', '0_5');

    const leanText = 'lean steer text';
    // well past any sane injection budget — the full text would never be resumed
    const fullText = leanText + ' x'.repeat(500);
    const result = await steerIntoPwaThreads(steerEntry({ steer_mode: 'queue', text: fullText, lean_text: leanText }), { pa, thread: deps });

    assert.equal(result.settled, true, `settled: ${JSON.stringify(result)}`);
    assert.equal(result.outcome, 'queued-into-topic', `outcome: ${JSON.stringify(result)}`);
    await waitFor(() => driver.jobs.length >= 1, 'the dispatched record');

    const rec = await store.getThread('0_5', 't-1');
    assert.ok(rec, 'the record exists');
    assert.equal(rec.pwa?.leanGoal, leanText, `leanGoal stores the lean text, got ${rec.pwa?.leanGoal}`);
    const expectedGoal = `${entries.STEER_PREFIX_QUEUE}${fullText}`;
    assert.equal(rec.goal, expectedGoal, `goal stores the full prefixed text, got ${rec.goal}`);

    driver.releaseAll();
    await engine._waitForThreadExecutionsForTest();
  });

  it('T8: a conversation MISMATCH never appends into another conversation\'s running record', async () => {
    const fx = makeFixture();
    const driver = makeHangDriver();
    const spy = continuationSpy();
    const deps = makePwaDeps(fx, driver.runTurnFn, spy.pa);
    const pa = makeSteerPaTracked(stateOver({ workerResource: 'pwa-0_5-th1', workerDispatchId: 'disp-1', taskIds: [VI_A] }));
    const workdir = join(fx.paHomeDir, 'topic-brains', '0_5');
    const OTHER = 'vi-0000000000ff';
    // The lane's live record belongs to a DIFFERENT conversation than the steer.
    await seed('0_5', workdir, { goal: 'someone else is running', voiceTaskIds: [VI_A], conversationId: OTHER, status: 'running' });

    const result = await steerIntoPwaThreads(steerEntry({ steer_mode: 'queue' }), { pa, thread: deps });
    await engine._waitForThreadExecutionsForTest();

    assert.equal(result.settled, true, `settled: ${JSON.stringify(result)}`);
    assert.equal(result.outcome, 'queued-into-lane', `outcome: ${JSON.stringify(result)}`);
    // Crossing conversations is the one thing fail-open must never do: the raw
    // text stayed OUT of the other conversation's record, and the wake arm was
    // not consulted at steer time (a running record exists, so the idle arm is
    // closed). AI-426 (2026-10-17): the CLAIM-time gate may consult the decider
    // for the fall-through record it minted — that is by design — but a consult
    // must never be ACCEPTED for a foreign running record.
    const t1 = await store.getThread('0_5', 't-1');
    assert.deepEqual(t1?.pendingInput, [], `t-1 pendingInput: ${JSON.stringify(t1?.pendingInput)}`);
    assert.deepEqual(t1?.voiceTaskIds, [VI_A], `t-1 voiceTaskIds: ${JSON.stringify(t1?.voiceTaskIds)}`);
    assert.equal(
      spy.calls.filter((c) => c.result !== undefined).length,
      0,
      `a continuation consult was ACCEPTED: ${JSON.stringify(spy.calls)}`,
    );
    // Today's createThread ran instead, with the framed text, carrying THIS
    // conversation's id.
    const t2 = await store.getThread('0_5', 't-2');
    assert.ok(t2, "today's createThread ran");
    assert.equal(t2?.goal, `${entries.STEER_PREFIX_QUEUE}turn left instead`, `t-2 goal: ${t2?.goal}`);
    assert.equal(t2?.conversationId, CONV, `t-2 conversationId: ${t2?.conversationId}`);
  });

  it('T9: an UNPARSEABLE steer conversation fails OPEN — the append arm still runs', async () => {
    const fx = makeFixture();
    const driver = makeHangDriver();
    const deps = makePwaDeps(fx, driver.runTurnFn);
    const pa = makeSteerPaTracked(stateOver({ workerResource: 'pwa-0_5-th1', workerDispatchId: 'disp-1', taskIds: [VI_A] }));
    const workdir = join(fx.paHomeDir, 'topic-brains', '0_5');
    await seed('0_5', workdir, { goal: 'run', voiceTaskIds: [VI_A], conversationId: CONV, status: 'running' });

    // Not a `vi-` id ⇒ conversationId is undefined. The live worker resource
    // still names THIS lane's dispatch, so appending here cannot cross a lane.
    const result = await steerIntoPwaThreads(
      steerEntry({ steer_mode: 'queue', steer_conversation: 'conv-not-parseable' }),
      { pa, thread: deps },
    );
    await engine._waitForThreadExecutionsForTest();

    assert.equal(result.outcome, 'queued-into-lane', `outcome: ${JSON.stringify(result)}`);
    assert.equal(await store.getThread('0_5', 't-2'), undefined, 'no second record was minted');
    const t1 = await store.getThread('0_5', 't-1');
    assert.deepEqual(t1?.pendingInput, ['turn left instead'], `t-1 pendingInput: ${JSON.stringify(t1?.pendingInput)}`);
  });

  it('T10: the id-union updateThread throwing AFTER the input was queued still settles — no second record', async () => {
    const fx = makeFixture();
    const driver = makeHangDriver();
    // Only the id patch throws; `queueThreadInput` stays the real one, so the
    // "the input really is queued" half is proven against the real store.
    const deps = makePwaDeps(fx, driver.runTurnFn, {}, storeOver({
      appendVoiceTaskIds: async () => {
        throw new Error('id patch exploded');
      },
    }));
    const pa = makeSteerPaTracked(stateOver({ workerResource: 'pwa-0_5-th1', workerDispatchId: 'disp-1', taskIds: [VI_A] }));
    const workdir = join(fx.paHomeDir, 'topic-brains', '0_5');
    await seed('0_5', workdir, { goal: 'run', voiceTaskIds: [VI_A], conversationId: CONV, status: 'running' });

    const result = await steerIntoPwaThreads(steerEntry({ steer_mode: 'queue' }), { pa, thread: deps });
    await engine._waitForThreadExecutionsForTest();

    // A fall-through here would mint t-2 with the same text: answered twice.
    assert.equal(result.settled, true, `settled: ${JSON.stringify(result)}`);
    assert.equal(result.outcome, 'queued-into-lane', `outcome: ${JSON.stringify(result)}`);
    assert.equal(await store.getThread('0_5', 't-2'), undefined, 'no second record was minted');
    const t1 = await store.getThread('0_5', 't-1');
    assert.deepEqual(t1?.pendingInput, ['turn left instead'], `t-1 pendingInput: ${JSON.stringify(t1?.pendingInput)}`);
    assert.deepEqual(t1?.voiceTaskIds, [VI_A], 'the id patch really did fail — this is not a vacuous pass');
    assert.ok(
      fx.logs.some((l) => l.level === 'warn' && l.msg.startsWith('pwa steer id patch failed')),
      `the id-patch warn line: ${JSON.stringify(fx.logs)}`,
    );
  });

  it('T10b: an id a concurrent writer lands between the listThreads snapshot and the id union survives (atomic append)', async () => {
    const fx = makeFixture();
    const driver = makeHangDriver();
    const CONCURRENT = 'vi-00000000c0c0';
    // The concurrent writer lands INSIDE queueThreadInput's await, i.e. after the arm took its
    // listThreads snapshot (runningRec) and before it unions the ids. Only the REAL store is used.
    const deps = makePwaDeps(fx, driver.runTurnFn, {}, storeOver({
      queueThreadInput: async (key: string, id: string, text: string) => {
        const out = await store.queueThreadInput(key, id, text);
        const cur = await store.getThread(key, id);
        await store.updateThread(key, id, { voiceTaskIds: [...(cur?.voiceTaskIds ?? []), CONCURRENT] });
        return out;
      },
    }));
    const pa = makeSteerPaTracked(stateOver({ workerResource: 'pwa-0_5-th1', workerDispatchId: 'disp-1', taskIds: [VI_A] }));
    const workdir = join(fx.paHomeDir, 'topic-brains', '0_5');
    await seed('0_5', workdir, { goal: 'run', voiceTaskIds: [VI_A], conversationId: CONV, status: 'running' });

    const result = await steerIntoPwaThreads(steerEntry({ steer_mode: 'queue' }), { pa, thread: deps });
    await engine._waitForThreadExecutionsForTest();

    assert.equal(result.outcome, 'queued-into-lane', `outcome: ${JSON.stringify(result)}`);
    const ids = (await store.getThread('0_5', 't-1'))?.voiceTaskIds ?? [];
    assert.deepEqual([...ids].sort(), [VI_A, CONCURRENT, 'vi-000000000009'].sort(), `t-1 voiceTaskIds: ${JSON.stringify(ids)}`);
    assert.equal(ids[0], 'vi-000000000009', 'the new id keeps the lane-continuation convention (newest first)');
  });

  it('T11: a PUMP failure after a successful wake still settles — the text is never minted twice', async () => {
    const fx = makeFixture();
    const driver = makeHangDriver();
    const spy = continuationSpy();
    // The claim step is what `pumpPwaThreads` awaits; a throw there is the
    // realistic post-wake failure (a store persist hiccup).
    const deps = makePwaDeps(fx, driver.runTurnFn, spy.pa, storeOver({
      claimThreadStarts: async () => {
        throw new Error('pump exploded');
      },
    }));
    const pa = makeSteerPaTracked();
    const workdir = join(fx.paHomeDir, 'topic-brains', '0_5');
    sessionResume._setSessionHomeDirForTest(join(DIR, 'claude-home'));
    writeClaudeSession(SESSION.session_id, workdir);
    injectLedger(CONV, [VI_A, VI_B], [VI_B]);
    await seed('0_5', workdir, { goal: 'what is 4 ABC in USD?', voiceTaskIds: [VI_A], conversationId: CONV, status: 'done', session: SESSION });

    const result = await steerIntoPwaThreads(
      steerEntry({ steer_mode: 'queue', task_id: VI_B, steer_conversation: CONV, text: 'Also what is 44 ABC?' }),
      { pa, thread: deps },
    );

    // The wake already queued the text on t-1 and patched its ids. A pump
    // failure must NOT reach createThread: t-2 would carry the same text and
    // the follow-up would be answered twice. The duplicate is asserted FIRST —
    // it is the harm; the outcome word is the symptom.
    assert.equal(spy.calls.length, 1, `the wake arm ran: ${JSON.stringify(spy.calls)}`);
    assert.equal(await store.getThread('0_5', 't-2'), undefined, 'no second record was minted beside the woken one');
    assert.equal(result.settled, true, `settled: ${JSON.stringify(result)}`);
    assert.equal(result.outcome, 'queued-into-lane', `outcome: ${JSON.stringify(result)}`);
    const t1 = await store.getThread('0_5', 't-1');
    assert.deepEqual(t1?.pendingInput, ['Also what is 44 ABC?'], `t-1 pendingInput: ${JSON.stringify(t1?.pendingInput)}`);
    assert.equal(t1?.status, 'queued', `t-1 status: ${t1?.status}`);
  });

  // --- Lagging-ledger fallback (incident 2026-10-14, vi-90ed2d0f63fd): the ledger's
  // conversation worker resource names a FINISHED record (th1) while a sibling
  // record of the same conversation (t-2) is genuinely running in the lane
  // store. The steer must append into t-2 — never mint a parallel record. ---

  const VI_X = 'vi-000000000009'; // steerEntry's own task id

  async function seedLaggingLedger(opts: { runningConv: boolean; runningIds: string[] }) {
    const fx = makeFixture();
    const driver = makeHangDriver();
    const deps = makePwaDeps(fx, driver.runTurnFn);
    const workdir = join(fx.paHomeDir, 'topic-brains', '0_5');
    const r1 = await seed('0_5', workdir, { goal: 'first', voiceTaskIds: [VI_A], status: 'done' });
    const r2 = await seed('0_5', workdir, {
      goal: 'second', voiceTaskIds: opts.runningIds, status: 'running',
      ...(opts.runningConv ? { conversationId: CONV } : {}),
    });
    // The ledger resource lags: it still names r1 (done), with a live dispatch id
    // that WOULD kill if the interrupt arm acted on it ('pwa-0_5-th1' + 'disp-1').
    const pa = makeSteerPaTracked(stateOver({ workerResource: 'pwa-0_5-th1', workerDispatchId: 'disp-1', taskIds: [VI_B, VI_A] }));
    assert.equal(r1.n, 1);
    assert.equal(r2.n, 2);
    return { pa, deps, r1, r2 };
  }

  it('LL1: queue steer, ledger resource names a DONE record while a sibling runs — appends into the running one, no second record', async () => {
    const { pa, deps, r2 } = await seedLaggingLedger({ runningConv: true, runningIds: [VI_B] });
    const before = (await store.listThreads('0_5')).length;

    const result = await steerIntoPwaThreads(steerEntry({ steer_mode: 'queue' }), { pa, thread: deps });
    await engine._waitForThreadExecutionsForTest();

    assert.equal(result.settled, true, `settled: ${JSON.stringify(result)}`);
    assert.equal(result.outcome, 'queued-into-lane', `outcome: ${JSON.stringify(result)}`);
    assert.equal((await store.listThreads('0_5')).length, before, 'no record was minted');
    const after = await store.getThread('0_5', r2.id);
    assert.deepEqual(after?.pendingInput, ['turn left instead'], `pendingInput: ${JSON.stringify(after?.pendingInput)}`);
    assert.ok(after?.voiceTaskIds?.includes(VI_X), `voiceTaskIds: ${JSON.stringify(after?.voiceTaskIds)}`);
  });

  it('LL2: interrupt steer on the same lagging ledger — NO kill, runSeq untouched, text appended', async () => {
    const { pa, deps, r2 } = await seedLaggingLedger({ runningConv: true, runningIds: [VI_B] });
    const before = (await store.listThreads('0_5')).length;

    const result = await steerIntoPwaThreads(steerEntry({ steer_mode: 'interrupt' }), { pa, thread: deps });
    await engine._waitForThreadExecutionsForTest();

    assert.equal(result.outcome, 'queued-into-lane', `outcome: ${JSON.stringify(result)}`);
    assert.equal(stopCalls.length, 0, `the stop spy was called: ${JSON.stringify(stopCalls)}`);
    assert.equal((await store.listThreads('0_5')).length, before, 'no record was minted');
    const after = await store.getThread('0_5', r2.id);
    assert.equal(after?.runSeq, r2.runSeq, 'runSeq untouched');
    assert.deepEqual(after?.pendingInput, ['turn left instead'], `pendingInput: ${JSON.stringify(after?.pendingInput)}`);
    assert.ok(after?.voiceTaskIds?.includes(VI_X), `voiceTaskIds: ${JSON.stringify(after?.voiceTaskIds)}`);
  });

  it('LL3: the running record carries the conversation only via voiceTaskIds (no conversationId) — still appended', async () => {
    const { pa, deps, r2 } = await seedLaggingLedger({ runningConv: false, runningIds: [VI_B] });
    const before = (await store.listThreads('0_5')).length;

    const result = await steerIntoPwaThreads(steerEntry({ steer_mode: 'queue' }), { pa, thread: deps });
    await engine._waitForThreadExecutionsForTest();

    assert.equal(result.outcome, 'queued-into-lane', `outcome: ${JSON.stringify(result)}`);
    assert.equal((await store.listThreads('0_5')).length, before, 'no record was minted');
    const after = await store.getThread('0_5', r2.id);
    assert.deepEqual(after?.pendingInput, ['turn left instead'], `pendingInput: ${JSON.stringify(after?.pendingInput)}`);
  });

  it('LL4: idempotent redelivery — the task already rode the running record, the text is NOT queued again', async () => {
    const { pa, deps, r2 } = await seedLaggingLedger({ runningConv: true, runningIds: [VI_B, VI_X] });
    const before = (await store.listThreads('0_5')).length;

    const result = await steerIntoPwaThreads(steerEntry({ steer_mode: 'queue' }), { pa, thread: deps });
    await engine._waitForThreadExecutionsForTest();

    assert.equal(result.settled, true, `settled: ${JSON.stringify(result)}`);
    assert.equal(result.outcome, 'queued-into-lane', `outcome: ${JSON.stringify(result)}`);
    assert.equal((await store.listThreads('0_5')).length, before, 'no record was minted');
    const after = await store.getThread('0_5', r2.id);
    assert.deepEqual(after?.pendingInput, [], `pendingInput: ${JSON.stringify(after?.pendingInput)}`);
  });

  const ANSWER_TEXT = buildAnswerPointerText({ requestId: 'ir-0123456789ab', answerPointer: '/tmp/fake-answers/ir-0123456789ab.json' });

  it('LL6: answer steer — the running record already holds the asking task: the answer is queued, not dropped', async () => {
    const { pa, deps, r2 } = await seedLaggingLedger({ runningConv: true, runningIds: [VI_B, VI_X] });
    const before = (await store.listThreads('0_5')).length;

    const result = await steerIntoPwaThreads(steerEntry({ steer_mode: 'answer', text: ANSWER_TEXT }), { pa, thread: deps });
    await engine._waitForThreadExecutionsForTest();

    assert.equal(result.settled, true, `settled: ${JSON.stringify(result)}`);
    assert.equal(result.outcome, 'queued-into-lane', `outcome: ${JSON.stringify(result)}`);
    assert.equal((await store.listThreads('0_5')).length, before, 'no record was minted');
    const after = await store.getThread('0_5', r2.id);
    assert.deepEqual(after?.pendingInput, [ANSWER_TEXT], `pendingInput: ${JSON.stringify(after?.pendingInput)}`);
  });

  it('LL7: the same answer steer delivered twice — queued exactly once', async () => {
    const { pa, deps, r2 } = await seedLaggingLedger({ runningConv: true, runningIds: [VI_B, VI_X] });

    const first = await steerIntoPwaThreads(steerEntry({ steer_mode: 'answer', text: ANSWER_TEXT }), { pa, thread: deps });
    const second = await steerIntoPwaThreads(steerEntry({ steer_mode: 'answer', text: ANSWER_TEXT }), { pa, thread: deps });
    await engine._waitForThreadExecutionsForTest();

    assert.equal(first.outcome, 'queued-into-lane');
    assert.equal(second.outcome, 'queued-into-lane');
    const after = await store.getThread('0_5', r2.id);
    assert.deepEqual(after?.pendingInput, [ANSWER_TEXT], `pendingInput: ${JSON.stringify(after?.pendingInput)}`);
  });

  it('LL8: a queue steer with the LL6 setup still queues nothing (LL4 parity, the answer contrast)', async () => {
    const { pa, deps, r2 } = await seedLaggingLedger({ runningConv: true, runningIds: [VI_B, VI_X] });

    const result = await steerIntoPwaThreads(steerEntry({ steer_mode: 'queue', text: ANSWER_TEXT }), { pa, thread: deps });
    await engine._waitForThreadExecutionsForTest();

    assert.equal(result.outcome, 'queued-into-lane', `outcome: ${JSON.stringify(result)}`);
    const after = await store.getThread('0_5', r2.id);
    assert.deepEqual(after?.pendingInput, [], `pendingInput: ${JSON.stringify(after?.pendingInput)}`);
  });

  it('LL5: no running record anywhere in the conversation (ledger names a done record) — the wake/create path is unchanged', async () => {
    const fx = makeFixture();
    const driver = makeHangDriver();
    const deps = makePwaDeps(fx, driver.runTurnFn);
    const workdir = join(fx.paHomeDir, 'topic-brains', '0_5');
    await seed('0_5', workdir, { goal: 'first', voiceTaskIds: [VI_A], conversationId: CONV, status: 'done' });
    const pa = makeSteerPaTracked(stateOver({ workerResource: 'pwa-0_5-th1', workerDispatchId: 'disp-1', taskIds: [VI_A] }));

    const result = await steerIntoPwaThreads(steerEntry({ steer_mode: 'queue' }), { pa, thread: deps });
    await engine._waitForThreadExecutionsForTest();

    assert.equal(result.outcome, 'queued-into-topic', `outcome: ${JSON.stringify(result)}`);
    assert.ok(await store.getThread('0_5', 't-2'), 'createThread ran as today');
    assert.equal(stopCalls.length, 0, 'no kill');
  });

  // --- SR-WP-C (2026-10-08 steer-resume spec §WPC): the pure gate D1–D4 and
  // the stop-and-resume arm. Flag off / gate refusals ⇒ today's interrupt arm
  // byte-identical; same-CLI resumable ⇒ stop-and-resume; foreign predicted
  // head ⇒ queue-downgrade — D3 (2026-11-12 dead-air wave): the verdict
  // degrades only the RESUME (cancel-with-amnesia), never the interrupt
  // itself; the kill still fires. ---

  /** The production durable set, mirrored for the pure-gate table. */
  const DURABLE_SET: ReadonlySet<string> = new Set(['claude', 'zclaude', 'codex', 'agy']);

  /** A carry parseBrainCarry accepts (the pwa-continuation fixture idiom). */
  function carryFor(chain: string[]): Record<string, unknown> {
    return { v: 1, tier: 'standard', score: 3, chain, hops: [] };
  }

  /** The REAL pa seams the gate consumes — the contract test drives the real
   *  producer, never a hand-built compat table. */
  const REAL_RESUME_SEAMS = {
    isLaneSessionValid: sessionResume.isLaneSessionValid,
    laneResumeArgsFor: sessionResume.resumeArgsForWorker,
    parseBrainCarry: brain.parseBrainCarry,
  };

  it('SR1: decideSteerResume — undefined session ⇒ cancel-today', () => {
    assert.equal(
      decideSteerResume({ session: undefined, sessionUsable: true, durableWorkers: DURABLE_SET, predictedHead: 'claude', resumeCompatible: true }),
      'cancel-today',
    );
  });

  it('SR2: decideSteerResume — unusable session ⇒ cancel-today', () => {
    assert.equal(
      decideSteerResume({ session: SESSION, sessionUsable: false, durableWorkers: DURABLE_SET, predictedHead: 'claude', resumeCompatible: true }),
      'cancel-today',
    );
  });

  it('SR3: decideSteerResume — non-durable worker ⇒ cancel-today', () => {
    assert.equal(
      decideSteerResume({
        session: { session_id: 's-kilo', worker: 'kilo', started_at: new Date().toISOString() },
        sessionUsable: true,
        durableWorkers: DURABLE_SET,
        predictedHead: 'kilo',
        resumeCompatible: true,
      }),
      'cancel-today',
    );
  });

  it('SR4: decideSteerResume — foreign predicted head, not resume-compatible ⇒ queue-downgrade', () => {
    assert.equal(
      decideSteerResume({ session: SESSION, sessionUsable: true, durableWorkers: DURABLE_SET, predictedHead: 'codex', resumeCompatible: false }),
      'queue-downgrade',
    );
  });

  it('SR5: decideSteerResume — all gates pass ⇒ stop-and-resume', () => {
    assert.equal(
      decideSteerResume({ session: SESSION, sessionUsable: true, durableWorkers: DURABLE_SET, predictedHead: 'claude', resumeCompatible: true }),
      'stop-and-resume',
    );
    // An undefined predicted head never downgrades (the else arm).
    assert.equal(
      decideSteerResume({ session: SESSION, sessionUsable: true, durableWorkers: DURABLE_SET, predictedHead: undefined, resumeCompatible: false }),
      'stop-and-resume',
    );
  });

  it('SR6: decideSteerResume never consults model/effort — same workers, different model strings, same verdict', () => {
    const withModel = (m: string) => ({ session_id: 's1', worker: 'claude', started_at: SESSION.started_at, model: m, effort: m === 'm1' ? 'low' : 'max' });
    const a = decideSteerResume({ session: withModel('m1'), sessionUsable: true, durableWorkers: DURABLE_SET, predictedHead: 'codex', resumeCompatible: false });
    const b = decideSteerResume({ session: withModel('m2'), sessionUsable: true, durableWorkers: DURABLE_SET, predictedHead: 'codex', resumeCompatible: false });
    assert.equal(a, 'queue-downgrade');
    assert.equal(a, b, 'the model/effort fields changed the verdict');
  });

  it('SR7: flag explicitly OFF ⇒ today\'s arm (kill + composed goal) even with a resumable same-CLI session', async () => {
    const fx = makeFixture();
    const driver = makeHangDriver();
    driver.armHang('pwa-0_5-th1');
    const deps = makePwaDeps(fx, driver.runTurnFn, REAL_RESUME_SEAMS);
    const pa = makeSteerPaTracked(stateOver({ workerResource: 'pwa-0_5-th1', workerDispatchId: 'disp-1', taskIds: [VI_A] }));
    const workdir = join(fx.paHomeDir, 'topic-brains', '0_5');
    sessionResume._setSessionHomeDirForTest(join(DIR, 'claude-home'));
    writeClaudeSession(SESSION.session_id, workdir);
    await seed('0_5', workdir, { goal: 'run', voiceTaskIds: [VI_A], conversationId: CONV, status: 'running', session: SESSION });

    let result: Awaited<ReturnType<typeof steerIntoPwaThreads>>;
    try {
      result = await steerIntoPwaThreads(steerEntry(), { pa, thread: deps, steerResume: () => false });

      assert.equal(result.settled, true, `settled: ${JSON.stringify(result)}`);
      assert.equal(result.outcome, 'interrupted-dispatch', `outcome: ${JSON.stringify(result)}`);
      assert.deepEqual(stopCalls, [{ resource: 'pwa-0_5-th1', dispatchId: 'disp-1' }], 'the kill happened (today\'s arm)');
      const expectedGoal = pa.composeInterruptPrompt({
        runningText: 'run',
        drained: [],
        steerText: 'turn left instead',
        interruptPrefix: entries.STEER_PREFIX_INTERRUPT,
      });
      const t1 = await store.getThread('0_5', 't-1');
      assert.equal(t1?.goal, expectedGoal, `today's composed goal: ${t1?.goal}`);
      assert.deepEqual(t1?.pendingInput, [], `no pendingInput on today's arm: ${JSON.stringify(t1?.pendingInput)}`);
      await waitFor(() => driver.jobs.length >= 1, 'the refired job');
    } finally {
      driver.releaseAll();
      await engine._waitForThreadExecutionsForTest();
    }
  });

  it('SR8: session past the 24h TTL ⇒ today\'s arm', async () => {
    const fx = makeFixture();
    const driver = makeHangDriver();
    const deps = makePwaDeps(fx, driver.runTurnFn, REAL_RESUME_SEAMS);
    const pa = makeSteerPaTracked(stateOver({ workerResource: 'pwa-0_5-th1', workerDispatchId: 'disp-1', taskIds: [VI_A] }));
    const workdir = join(fx.paHomeDir, 'topic-brains', '0_5');
    sessionResume._setSessionHomeDirForTest(join(DIR, 'claude-home'));
    const oldSession = { session_id: 'sess-old', worker: 'claude', started_at: new Date(Date.now() - 25 * 60 * 60 * 1000).toISOString() };
    writeClaudeSession(oldSession.session_id, workdir); // the file exists — ONLY the TTL fails
    await seed('0_5', workdir, { goal: 'run', voiceTaskIds: [VI_A], conversationId: CONV, status: 'running', session: oldSession });

    const result = await steerIntoPwaThreads(steerEntry(), { pa, thread: deps, steerResume: () => true });
    driver.releaseAll();
    await engine._waitForThreadExecutionsForTest();

    assert.equal(result.outcome, 'interrupted-dispatch', `outcome: ${JSON.stringify(result)}`);
    assert.deepEqual(stopCalls, [{ resource: 'pwa-0_5-th1', dispatchId: 'disp-1' }], 'the kill happened (today\'s arm)');
    const expectedGoal = pa.composeInterruptPrompt({
      runningText: 'run',
      drained: [],
      steerText: 'turn left instead',
      interruptPrefix: entries.STEER_PREFIX_INTERRUPT,
    });
    const t1 = await store.getThread('0_5', 't-1');
    assert.equal(t1?.goal, expectedGoal, `today's composed goal: ${t1?.goal}`);
  });

  it('SR9: no captured session ⇒ today\'s arm', async () => {
    const fx = makeFixture();
    const driver = makeHangDriver();
    const deps = makePwaDeps(fx, driver.runTurnFn, REAL_RESUME_SEAMS);
    const pa = makeSteerPaTracked(stateOver({ workerResource: 'pwa-0_5-th1', workerDispatchId: 'disp-1', taskIds: [VI_A] }));
    const workdir = join(fx.paHomeDir, 'topic-brains', '0_5');
    await seed('0_5', workdir, { goal: 'run', voiceTaskIds: [VI_A], conversationId: CONV, status: 'running' });

    const result = await steerIntoPwaThreads(steerEntry(), { pa, thread: deps, steerResume: () => true });
    driver.releaseAll();
    await engine._waitForThreadExecutionsForTest();

    assert.equal(result.outcome, 'interrupted-dispatch', `outcome: ${JSON.stringify(result)}`);
    assert.deepEqual(stopCalls, [{ resource: 'pwa-0_5-th1', dispatchId: 'disp-1' }], 'the kill happened (today\'s arm)');
    const expectedGoal = pa.composeInterruptPrompt({
      runningText: 'run',
      drained: [],
      steerText: 'turn left instead',
      interruptPrefix: entries.STEER_PREFIX_INTERRUPT,
    });
    const t1 = await store.getThread('0_5', 't-1');
    assert.equal(t1?.goal, expectedGoal, `today's composed goal: ${t1?.goal}`);
  });

  it('SR10: non-durable worker (kilo) with a usable session ⇒ today\'s arm', async () => {
    const fx = makeFixture();
    const driver = makeHangDriver();
    // isLaneSessionValid is stubbed true so the verdict is decided by the
    // DURABLE-set check alone (sessionFileExists has no kilo branch, so the
    // real seam could never isolate it).
    const deps = makePwaDeps(fx, driver.runTurnFn, { ...REAL_RESUME_SEAMS, isLaneSessionValid: async () => true });
    const pa = makeSteerPaTracked(stateOver({ workerResource: 'pwa-0_5-th1', workerDispatchId: 'disp-1', taskIds: [VI_A] }));
    const workdir = join(fx.paHomeDir, 'topic-brains', '0_5');
    const kiloSession = { session_id: 'sess-kilo', worker: 'kilo', started_at: new Date().toISOString() };
    await seed('0_5', workdir, { goal: 'run', voiceTaskIds: [VI_A], conversationId: CONV, status: 'running', session: kiloSession });

    const result = await steerIntoPwaThreads(steerEntry(), { pa, thread: deps, steerResume: () => true });
    driver.releaseAll();
    await engine._waitForThreadExecutionsForTest();

    assert.equal(result.outcome, 'interrupted-dispatch', `outcome: ${JSON.stringify(result)}`);
    assert.deepEqual(stopCalls, [{ resource: 'pwa-0_5-th1', dispatchId: 'disp-1' }], 'the kill happened (today\'s arm)');
    const expectedGoal = pa.composeInterruptPrompt({
      runningText: 'run',
      drained: [],
      steerText: 'turn left instead',
      interruptPrefix: entries.STEER_PREFIX_INTERRUPT,
    });
    const t1 = await store.getThread('0_5', 't-1');
    assert.equal(t1?.goal, expectedGoal, `today's composed goal: ${t1?.goal}`);
  });

  it('SR11: carried record whose chain[0] is a foreign CLI ⇒ queue-downgrade — the verdict degrades the RESUME, the kill STILL fires (D3, 2026-11-12)', async () => {
    const fx = makeFixture();
    const driver = makeHangDriver();
    driver.armHang('pwa-0_5-th1');
    const deps = makePwaDeps(fx, driver.runTurnFn, REAL_RESUME_SEAMS);
    const pa = makeSteerPaTracked(stateOver({ workerResource: 'pwa-0_5-th1', workerDispatchId: 'disp-1', taskIds: [VI_A] }));
    const workdir = join(fx.paHomeDir, 'topic-brains', '0_5');
    sessionResume._setSessionHomeDirForTest(join(DIR, 'claude-home'));
    writeClaudeSession(SESSION.session_id, workdir);
    const t1 = await seed('0_5', workdir, { goal: 'run', voiceTaskIds: [VI_A], conversationId: CONV, status: 'running', session: SESSION });
    // The carry the refired dispatch would use (the SAME source of truth the
    // dispatch-time gate reads) names a foreign head.
    await store.updateThread('0_5', t1.id, { pwa: { decision: carryFor(['codex']) } });

    let result: Awaited<ReturnType<typeof steerIntoPwaThreads>>;
    try {
      result = await steerIntoPwaThreads(steerEntry(), { pa, thread: deps, steerResume: () => true });

      assert.equal(result.settled, true, `settled: ${JSON.stringify(result)}`);
      assert.equal(result.outcome, 'interrupted-dispatch', `outcome: ${JSON.stringify(result)}`);
      assert.deepEqual(stopCalls, [{ resource: 'pwa-0_5-th1', dispatchId: 'disp-1' }], `queue-downgrade still kills (D3): ${JSON.stringify(stopCalls)}`);
      // The verdict degrades the RESUME only: no resume marker on the settled
      // log line (the refire is cancel-with-amnesia, not in-session).
      const settled = fx.logs.find((l) => l.msg === 'pwa lane steer settled: interrupted-dispatch');
      assert.ok(settled, `the settled log line: ${JSON.stringify(fx.logs)}`);
      assert.equal(settled?.ctx?.resume, undefined, `no resume marker on queue-downgrade: ${JSON.stringify(settled?.ctx)}`);
      await waitFor(() => driver.jobs.length >= 1, 'the refired job');
    } finally {
      driver.releaseAll();
      await engine._waitForThreadExecutionsForTest();
    }
  });

  it('SR12: same-CLI resumable session ⇒ stop-and-resume — kill, goal untouched, drained goals then raw steer text, refire, resume log', async () => {
    const fx = makeFixture();
    const driver = makeHangDriver();
    driver.armHang('pwa-0_5-th1');
    const deps = makePwaDeps(fx, driver.runTurnFn, REAL_RESUME_SEAMS);
    const pa = makeSteerPaTracked(stateOver({ workerResource: 'pwa-0_5-th1', workerDispatchId: 'disp-1', taskIds: [VI_A] }));
    const workdir = join(fx.paHomeDir, 'topic-brains', '0_5');
    sessionResume._setSessionHomeDirForTest(join(DIR, 'claude-home'));
    writeClaudeSession(SESSION.session_id, workdir);
    const t1 = await seed('0_5', workdir, { goal: 'run', voiceTaskIds: [VI_A], conversationId: CONV, status: 'running', session: SESSION });
    await seed('0_5', workdir, { goal: 'q', voiceTaskIds: [VI_B], conversationId: CONV, status: 'queued' });

    let result: Awaited<ReturnType<typeof steerIntoPwaThreads>>;
    try {
      result = await steerIntoPwaThreads(steerEntry(), { pa, thread: deps, steerResume: () => true });

      assert.equal(result.settled, true, `settled: ${JSON.stringify(result)}`);
      assert.equal(result.outcome, 'interrupted-dispatch', `outcome: ${JSON.stringify(result)}`);
      assert.deepEqual(result.redirected, [VI_A], `redirected: ${JSON.stringify(result)}`);
      assert.deepEqual(stopCalls, [{ resource: 'pwa-0_5-th1', dispatchId: 'disp-1' }], 'the kill was dispatch-id-proven');

      // The drained sibling folded into the running record.
      const t2 = await store.getThread('0_5', 't-2');
      assert.equal(t2?.status, 'cancelled', `t-2 status: ${t2?.status}`);
      assert.equal(t2?.lastError, 'folded into t-1', `t-2 lastError: ${t2?.lastError}`);

      // The record: goal UNTOUCHED, pendingInput holds the drained goal THEN
      // the raw steer text, ids united, steer marker stamped.
      const after = await store.getThread('0_5', t1.id);
      assert.equal(after?.goal, 'run', `the goal was rewritten: ${after?.goal}`);
      assert.deepEqual(after?.pendingInput, ['q', 'turn left instead'], `pendingInput: ${JSON.stringify(after?.pendingInput)}`);
      assert.deepEqual(after?.voiceTaskIds, ['vi-000000000009', VI_A, VI_B], `ids united: ${JSON.stringify(after?.voiceTaskIds)}`);
      assert.equal(after?.pwa?.steer, 'interrupt', `pwa.steer: ${JSON.stringify(after?.pwa)}`);

      // The refire reached the runTurnFn seam on the SAME resource with the
      // untouched goal.
      await waitFor(() => driver.jobs.length >= 1, 'the refired job');
      assert.equal(driver.jobs[0].resource, 'pwa-0_5-th1', `job resource: ${driver.jobs[0].resource}`);
      assert.equal(driver.jobs[0].text, 'run', 'the refired job runs the untouched goal');

      // The settled log line carries resume:true + the surviving session id.
      const settled = fx.logs.find((l) => l.msg === 'pwa lane steer settled: interrupted-dispatch');
      assert.ok(settled, `the settled log line: ${JSON.stringify(fx.logs)}`);
      assert.equal(settled?.ctx?.resume, true, `resume marker: ${JSON.stringify(settled?.ctx)}`);
      assert.equal(settled?.ctx?.session, SESSION.session_id, `session id: ${JSON.stringify(settled?.ctx)}`);

      // runSeq moved exactly two: the steer's bump + the refired executor's bump.
      driver.releaseAll();
      await engine._waitForThreadExecutionsForTest();
      const settledRec = await store.getThread('0_5', t1.id);
      assert.equal(settledRec?.runSeq, t1.runSeq + 2, `runSeq ${settledRec?.runSeq} vs pre-steer ${t1.runSeq}`);
    } finally {
      driver.releaseAll();
      await engine._waitForThreadExecutionsForTest();
    }
  });

  it('SR12-lean: the resume-fold arm queues lean_text into pendingInput, not the full entry.text', async () => {
    const fx = makeFixture();
    const driver = makeHangDriver();
    driver.armHang('pwa-0_5-th1');
    const deps = makePwaDeps(fx, driver.runTurnFn, REAL_RESUME_SEAMS);
    const pa = makeSteerPaTracked(stateOver({ workerResource: 'pwa-0_5-th1', workerDispatchId: 'disp-1', taskIds: [VI_A] }));
    const workdir = join(fx.paHomeDir, 'topic-brains', '0_5');
    sessionResume._setSessionHomeDirForTest(join(DIR, 'claude-home'));
    writeClaudeSession(SESSION.session_id, workdir);
    const t1 = await seed('0_5', workdir, { goal: 'run', voiceTaskIds: [VI_A], conversationId: CONV, status: 'running', session: SESSION });
    await seed('0_5', workdir, { goal: 'q', voiceTaskIds: [VI_B], conversationId: CONV, status: 'queued' });

    const leanText = 'lean: turn left instead';
    const fullText = leanText + ' z'.repeat(500);
    let result: Awaited<ReturnType<typeof steerIntoPwaThreads>>;
    try {
      result = await steerIntoPwaThreads(steerEntry({ text: fullText, lean_text: leanText }), { pa, thread: deps, steerResume: () => true });

      assert.equal(result.settled, true, `settled: ${JSON.stringify(result)}`);
      assert.equal(result.outcome, 'interrupted-dispatch', `outcome: ${JSON.stringify(result)}`);
      assert.deepEqual(stopCalls, [{ resource: 'pwa-0_5-th1', dispatchId: 'disp-1' }], 'the kill was dispatch-id-proven');

      // The drained sibling folded into the running record.
      const t2 = await store.getThread('0_5', 't-2');
      assert.equal(t2?.status, 'cancelled', `t-2 status: ${t2?.status}`);

      // The record: goal UNTOUCHED, pendingInput holds the drained goal THEN
      // the lean steer text (NOT the full 3000+ char entry.text).
      const after = await store.getThread('0_5', t1.id);
      assert.equal(after?.goal, 'run', `the goal was rewritten: ${after?.goal}`);
      assert.deepEqual(after?.pendingInput, ['q', leanText], `pendingInput should hold the lean text: ${JSON.stringify(after?.pendingInput)}`);
    } finally {
      driver.releaseAll();
      await engine._waitForThreadExecutionsForTest();
    }
  });

  it('SR13: drained siblings over the pendingInput cap ⇒ abandon the resume branch, today\'s arm (composed goal)', async () => {
    const fx = makeFixture();
    const driver = makeHangDriver();
    const deps = makePwaDeps(fx, driver.runTurnFn, REAL_RESUME_SEAMS);
    const pa = makeSteerPaTracked(stateOver({ workerResource: 'pwa-0_5-th1', workerDispatchId: 'disp-1', taskIds: [VI_A] }));
    const workdir = join(fx.paHomeDir, 'topic-brains', '0_5');
    sessionResume._setSessionHomeDirForTest(join(DIR, 'claude-home'));
    writeClaudeSession(SESSION.session_id, workdir);
    await seed('0_5', workdir, { goal: 'run', voiceTaskIds: [VI_A], conversationId: CONV, status: 'running', session: SESSION });
    const drainedGoals: string[] = [];
    for (let i = 0; i < store.MAX_PENDING_INPUT_PER_THREAD; i++) {
      drainedGoals.push(`q${i}`);
      await seed('0_5', workdir, { goal: `q${i}`, conversationId: CONV, status: 'queued' });
    }

    const result = await steerIntoPwaThreads(steerEntry(), { pa, thread: deps, steerResume: () => true });
    driver.releaseAll();
    await engine._waitForThreadExecutionsForTest();

    assert.equal(result.outcome, 'interrupted-dispatch', `outcome: ${JSON.stringify(result)}`);
    assert.deepEqual(stopCalls, [{ resource: 'pwa-0_5-th1', dispatchId: 'disp-1' }], 'the kill happened');
    const expectedGoal = pa.composeInterruptPrompt({
      runningText: 'run',
      drained: drainedGoals,
      steerText: 'turn left instead',
      interruptPrefix: entries.STEER_PREFIX_INTERRUPT,
    });
    const t1 = await store.getThread('0_5', 't-1');
    assert.equal(t1?.goal, expectedGoal, `today's composed goal: ${t1?.goal}`);
    assert.deepEqual(t1?.pendingInput, [], `no pendingInput on today's arm: ${JSON.stringify(t1?.pendingInput)}`);
  });

  it('SR14: the steer-text queueThreadInput refuses (cap race) ⇒ today\'s arm', async () => {
    const fx = makeFixture();
    const driver = makeHangDriver();
    driver.armHang('pwa-0_5-th1'); // hold the refire so it cannot drain the pendingInput under assertion
    const deps = makePwaDeps(fx, driver.runTurnFn, REAL_RESUME_SEAMS, storeOver({
      queueThreadInput: async (key: string, id: string, text: string) => {
        if (text === 'turn left instead') return { ok: false as const, reason: 'cap race' };
        return store.queueThreadInput(key, id, text);
      },
    }));
    const pa = makeSteerPaTracked(stateOver({ workerResource: 'pwa-0_5-th1', workerDispatchId: 'disp-1', taskIds: [VI_A] }));
    const workdir = join(fx.paHomeDir, 'topic-brains', '0_5');
    sessionResume._setSessionHomeDirForTest(join(DIR, 'claude-home'));
    writeClaudeSession(SESSION.session_id, workdir);
    await seed('0_5', workdir, { goal: 'run', voiceTaskIds: [VI_A], conversationId: CONV, status: 'running', session: SESSION });
    await seed('0_5', workdir, { goal: 'q', conversationId: CONV, status: 'queued' });

    let result: Awaited<ReturnType<typeof steerIntoPwaThreads>>;
    try {
      result = await steerIntoPwaThreads(steerEntry(), { pa, thread: deps, steerResume: () => true });

      assert.equal(result.outcome, 'interrupted-dispatch', `outcome: ${JSON.stringify(result)}`);
      assert.deepEqual(stopCalls, [{ resource: 'pwa-0_5-th1', dispatchId: 'disp-1' }], 'the kill happened');
      const expectedGoal = pa.composeInterruptPrompt({
        runningText: 'run',
        drained: ['q'],
        steerText: 'turn left instead',
        interruptPrefix: entries.STEER_PREFIX_INTERRUPT,
      });
      const t1 = await store.getThread('0_5', 't-1');
      assert.equal(t1?.goal, expectedGoal, `today's composed goal after the refusal: ${t1?.goal}`);
      assert.deepEqual(t1?.pendingInput, ['q'], `only the drained goal got queued: ${JSON.stringify(t1?.pendingInput)}`);
      const t2 = await store.getThread('0_5', 't-2');
      assert.equal(t2?.status, 'cancelled', `t-2 status: ${t2?.status}`);
    } finally {
      driver.releaseAll();
      await engine._waitForThreadExecutionsForTest();
    }
  });

  it('SR15: a resume refire whose united task_ids is a single ROOT id records no land op (PA3b parity)', async () => {
    const fx = makeFixture();
    const driver = makeHangDriver();
    driver.armHang('pwa-0_5-th1');
    const landOps: Array<Parameters<NonNullable<LaneExecutorPa['recordConversationOps']>>[0]> = [];
    const deps = makePwaDeps(fx, driver.runTurnFn, {
      ...REAL_RESUME_SEAMS,
      recordConversationOps: (async (ops) => {
        landOps.push(ops);
      }) as unknown as NonNullable<LaneExecutorPa['recordConversationOps']>,
    });
    // Serial claims: a (non-lone-root) claim fires a land op.
    const pa = makeSteerPaTracked(stateOver({ workerResource: 'pwa-0_5-th1', workerDispatchId: 'disp-1', taskIds: [CONV] }));
    const workdir = join(fx.paHomeDir, 'topic-brains', '0_5');
    sessionResume._setSessionHomeDirForTest(join(DIR, 'claude-home'));
    writeClaudeSession(SESSION.session_id, workdir);
    // The record's only task id IS the conversation root.
    await seed('0_5', workdir, { goal: 'run', voiceTaskIds: [CONV], conversationId: CONV, status: 'running', session: SESSION });

    let result: Awaited<ReturnType<typeof steerIntoPwaThreads>>;
    try {
      result = await steerIntoPwaThreads(steerEntry({ task_id: CONV }), { pa, thread: deps, steerResume: () => true });

      assert.equal(result.outcome, 'interrupted-dispatch', `outcome: ${JSON.stringify(result)}`);
      assert.deepEqual(stopCalls, [{ resource: 'pwa-0_5-th1', dispatchId: 'disp-1' }], 'the kill happened');
      assert.deepEqual(landOps, [], `a land op was recorded: ${JSON.stringify(landOps)}`);
      await waitFor(() => driver.jobs.length >= 1, 'the refired job');
      assert.deepEqual(driver.jobs[0].task_ids, [CONV], `the refired job's lone root id: ${JSON.stringify(driver.jobs[0].task_ids)}`);
    } finally {
      driver.releaseAll();
      await engine._waitForThreadExecutionsForTest();
    }
  });

  it('ST9: interrupt absorbs earlier pendingInput queued on the running thread into the composed goal', async () => {
    const fx = makeFixture();
    const driver = makeHangDriver();
    driver.armHang('pwa-0_5-th1');
    const deps = makePwaDeps(fx, driver.runTurnFn);
    const pa = makeSteerPaTracked(stateOver({ workerResource: 'pwa-0_5-th1', workerDispatchId: 'disp-1', taskIds: [VI_A] }));
    const workdir = join(fx.paHomeDir, 'topic-brains', '0_5');

    // Running record t-1 with an earlier queued follow-up in pendingInput
    await seed('0_5', workdir, { goal: 'running initial turn', voiceTaskIds: [VI_A], conversationId: CONV, status: 'running' });
    await store.queueThreadInput('0_5', 't-1', 'queued follow-up message 1');
    // Also a separate queued thread record t-2 for the same conversation
    await seed('0_5', workdir, { goal: 'queued sibling record 2', conversationId: CONV, status: 'queued' });

    let result: Awaited<ReturnType<typeof steerIntoPwaThreads>>;
    try {
      result = await steerIntoPwaThreads(steerEntry({ text: 'steer correction' }), { pa, thread: deps, steerResume: () => false });

      assert.equal(result.outcome, 'interrupted-dispatch', `outcome: ${JSON.stringify(result)}`);
      assert.deepEqual(stopCalls, [{ resource: 'pwa-0_5-th1', dispatchId: 'disp-1' }], 'worker was stopped');

      const expectedGoal = pa.composeInterruptPrompt({
        runningText: 'running initial turn',
        drained: ['queued follow-up message 1', 'queued sibling record 2'],
        steerText: 'steer correction',
        interruptPrefix: entries.STEER_PREFIX_INTERRUPT,
      });

      const t1 = await store.getThread('0_5', 't-1');
      assert.equal(t1?.goal, expectedGoal, `composed goal must include pendingInput and drained sibling: ${t1?.goal}`);
      assert.deepEqual(t1?.pendingInput, [], 'pendingInput was drained and cleared');

      const t2 = await store.getThread('0_5', 't-2');
      assert.equal(t2?.status, 'cancelled', 'sibling record was cancelled');
    } finally {
      driver.releaseAll();
      await engine._waitForThreadExecutionsForTest();
    }
  });
});

// --- D3 (2026-11-12 dead-air wave, WP-03): mode-keyed hard interrupt. The
// kill target is `interruptTarget ?? runningRec` (ledger lagging ⇒ the newest
// running record of THIS conversation, killed only with the record's own
// runState.dispatchId); 'queue-downgrade' falls into the kill arm; oversize
// steers RELEASE (D1 parity) instead of holding to the deadline. ---

describe('pwa thread steer D3 hard-interrupt + release arms (dead-air wave WP-03)', () => {
  const VI_A = 'vi-000000000001';
  const VI_B = 'vi-000000000002';
  const SESSION = { session_id: 'sess-d3', worker: 'claude', started_at: new Date().toISOString() };
  const DURABLE_SET: ReadonlySet<string> = new Set(['claude', 'zclaude', 'codex', 'agy']);
  const REAL_RESUME_SEAMS = {
    isLaneSessionValid: sessionResume.isLaneSessionValid,
    laneResumeArgsFor: sessionResume.resumeArgsForWorker,
    parseBrainCarry: brain.parseBrainCarry,
  };

  function carryFor(chain: string[]): Record<string, unknown> {
    return { v: 1, tier: 'standard', score: 3, chain, hops: [] };
  }

  beforeEach(() => {
    DIR = mkdtempSync(join(tmpdir(), 'pwa-thread-steer-d3-'));
    store.configureThreadStore({
      channel: 'pwa',
      rootDir: () => join(DIR, 'lane-threads'),
      maxGoalChars: 1_000_000,
      maxVoiceTaskIds: 200,
      emitTopicEvents: false,
    });
  });

  afterEach(async () => {
    // Fires first: a fire's pre-execution async registers its execution late,
    // so draining executions first lets that execution outlive this test and
    // land on the next one's store (same lane key, same record ids).
    await drainFiresAndExecutionsForTest();
    continuation._setLaneLedgerReaderForTest(undefined);
    sessionResume._setSessionHomeDirForTest(undefined);
    store._resetThreadStoreConfigForTest();
    store._clearThreadsForTest();
    rmSync(DIR, { recursive: true, force: true });
  });

  /** Seed a RUNNING record and stamp its dispatch identity on it (the shape
   *  a real claim leaves behind: `runState.dispatchId`). */
  async function seedWithDispatch(
    key: string,
    workdir: string,
    init: { goal: string; voiceTaskIds?: string[]; conversationId?: string; dispatchId?: string },
  ): Promise<{ id: string; n: number; runSeq: number }> {
    const row = await seed(key, workdir, { goal: init.goal, voiceTaskIds: init.voiceTaskIds, conversationId: init.conversationId, status: 'running' });
    if (init.dispatchId !== undefined) {
      await store.updateThread(key, row.id, {
        runState: { runSeq: row.runSeq, phase: 'worker-started', since: new Date().toISOString(), dispatchId: init.dispatchId },
      });
    }
    return row;
  }

  it('T1: interrupt + ledger-named record with an EMPTY ledger dispatch id kills via the record runState.dispatchId', async () => {
    const fx = makeFixture();
    const driver = makeHangDriver();
    driver.armHang('pwa-0_5-th1');
    const deps = makePwaDeps(fx, driver.runTurnFn);
    const pa = makeSteerPaTracked({
      ...stateOver({ workerResource: 'pwa-0_5-th1', workerDispatchId: null, taskIds: [VI_A] }),
      stopWorkerByResource: async (resource, _d, expected) => {
        stopCalls.push({ resource, dispatchId: expected });
        return expected === 'disp-run' ? 1 : 0;
      },
    });
    const workdir = join(fx.paHomeDir, 'topic-brains', '0_5');
    const t1 = await seedWithDispatch('0_5', workdir, { goal: 'run', voiceTaskIds: [VI_A], conversationId: CONV, dispatchId: 'disp-run' });

    let result: Awaited<ReturnType<typeof steerIntoPwaThreads>>;
    try {
      result = await steerIntoPwaThreads(steerEntry(), { pa, thread: deps });

      assert.equal(result.settled, true, `settled: ${JSON.stringify(result)}`);
      assert.equal(result.outcome, 'interrupted-dispatch', `outcome: ${JSON.stringify(result)}`);
      assert.deepEqual(
        stopCalls,
        [{ resource: 'pwa-0_5-th1', dispatchId: 'disp-run' }],
        `the kill used the record runState.dispatchId (ledger view empty): ${JSON.stringify(stopCalls)}`,
      );
      assert.equal((await store.getThread('0_5', t1.id))?.pwa?.steer, 'interrupt', 'the record was refired');
      await waitFor(() => driver.jobs.length >= 1, 'the refired job');
      assert.equal(driver.jobs[0].resource, 'pwa-0_5-th1', `job resource: ${driver.jobs[0].resource}`);
    } finally {
      driver.releaseAll();
      await engine._waitForThreadExecutionsForTest();
    }
  });

  it('T2: interrupt + ledger dispatch id set (primary) — the kill uses the LEDGER id, runState is only the fallback', async () => {
    const fx = makeFixture();
    const driver = makeHangDriver();
    driver.armHang('pwa-0_5-th1');
    const deps = makePwaDeps(fx, driver.runTurnFn);
    const pa = makeSteerPaTracked(stateOver({ workerResource: 'pwa-0_5-th1', workerDispatchId: 'disp-1', taskIds: [VI_A] }));
    const workdir = join(fx.paHomeDir, 'topic-brains', '0_5');
    await seedWithDispatch('0_5', workdir, { goal: 'run', voiceTaskIds: [VI_A], conversationId: CONV, dispatchId: 'disp-run' });

    let result: Awaited<ReturnType<typeof steerIntoPwaThreads>>;
    try {
      result = await steerIntoPwaThreads(steerEntry(), { pa, thread: deps });

      assert.equal(result.settled, true, `settled: ${JSON.stringify(result)}`);
      assert.equal(result.outcome, 'interrupted-dispatch', `outcome: ${JSON.stringify(result)}`);
      assert.deepEqual(
        stopCalls,
        [{ resource: 'pwa-0_5-th1', dispatchId: 'disp-1' }],
        `trust order violated — the ledger id must stay first: ${JSON.stringify(stopCalls)}`,
      );
    } finally {
      driver.releaseAll();
      await engine._waitForThreadExecutionsForTest();
    }
  });

  it('T3: interrupt + ledger-named record with BOTH ids absent — NO kill, append arm (the residual degrade, pinned)', async () => {
    const fx = makeFixture();
    const driver = makeHangDriver();
    const deps = makePwaDeps(fx, driver.runTurnFn);
    const pa = makeSteerPaTracked(stateOver({ workerResource: 'pwa-0_5-th1', workerDispatchId: null, taskIds: [VI_A] }));
    const workdir = join(fx.paHomeDir, 'topic-brains', '0_5');
    const t1 = await seed('0_5', workdir, { goal: 'run', voiceTaskIds: [VI_A], conversationId: CONV, status: 'running' });

    const result = await steerIntoPwaThreads(steerEntry(), { pa, thread: deps });
    await engine._waitForThreadExecutionsForTest();

    assert.equal(result.outcome, 'queued-into-lane', `outcome: ${JSON.stringify(result)}`);
    assert.deepEqual(stopCalls, [], `a kill fired without any dispatch identity: ${JSON.stringify(stopCalls)}`);
    const after = await store.getThread('0_5', t1.id);
    assert.deepEqual(after?.pendingInput, ['turn left instead'], `append arm: ${JSON.stringify(after?.pendingInput)}`);
  });

  it('T4: interrupt + lagging ledger + fallback running record with runState.dispatchId — the fallback KILLS on its own resource', async () => {
    const fx = makeFixture();
    const driver = makeHangDriver();
    driver.armHang('pwa-0_5-th2');
    const signalCalls: Array<{ resource: string; runSeq: number }> = [];
    const base = makePwaDeps(fx, driver.runTurnFn);
    const wrappedEngine = {
      ...engine,
      signalThreadInterrupt: (resource: string, runSeq: number) => {
        signalCalls.push({ resource, runSeq });
        return engine.signalThreadInterrupt(resource, runSeq);
      },
    };
    const thread: PwaThreadDeps = { ...base, engine: wrappedEngine as typeof engine };
    const deps = thread;
    // Lagging ledger: the resource names the DONE record (n=1) with a LIVE
    // dispatch id that would kill if the primary arm acted on it.
    const pa = makeSteerPaTracked({
      ...stateOver({ workerResource: 'pwa-0_5-th1', workerDispatchId: 'disp-1', taskIds: [VI_B, VI_A] }),
      stopWorkerByResource: async (resource, _d, expected) => {
        stopCalls.push({ resource, dispatchId: expected });
        return resource === 'pwa-0_5-th2' && expected === 'disp-run' ? 1 : 0;
      },
    });
    const workdir = join(fx.paHomeDir, 'topic-brains', '0_5');
    await seed('0_5', workdir, { goal: 'first', voiceTaskIds: [VI_A], status: 'done' });
    const r2 = await seedWithDispatch('0_5', workdir, { goal: 'second', voiceTaskIds: [VI_B], conversationId: CONV, dispatchId: 'disp-run' });
    assert.equal(r2.n, 2, 'fixture: the fallback record is n=2');

    let result: Awaited<ReturnType<typeof steerIntoPwaThreads>>;
    try {
      result = await steerIntoPwaThreads(steerEntry(), { pa, thread: deps });

      assert.equal(result.settled, true, `settled: ${JSON.stringify(result)}`);
      assert.equal(result.outcome, 'interrupted-dispatch', `outcome: ${JSON.stringify(result)}`);
      assert.deepEqual(signalCalls, [{ resource: 'pwa-0_5-th2', runSeq: r2.runSeq }], `signal: ${JSON.stringify(signalCalls)}`);
      assert.deepEqual(
        stopCalls,
        [{ resource: 'pwa-0_5-th2', dispatchId: 'disp-run' }],
        `the fallback kill used the record own resource + runState id: ${JSON.stringify(stopCalls)}`,
      );
      assert.deepEqual(result.redirected, [VI_B], `redirected: ${JSON.stringify(result)}`);
      await waitFor(() => driver.jobs.length >= 1, 'the refired job');
      assert.equal(driver.jobs[0].resource, 'pwa-0_5-th2', `refired on the fallback record resource: ${driver.jobs[0].resource}`);
    } finally {
      driver.releaseAll();
      await engine._waitForThreadExecutionsForTest();
    }
  });

  it('T5: fallback running record WITHOUT runState — unprovable identity, NO bare-resource kill, append arm', async () => {
    const fx = makeFixture();
    const driver = makeHangDriver();
    const deps = makePwaDeps(fx, driver.runTurnFn);
    const pa = makeSteerPaTracked(stateOver({ workerResource: 'pwa-0_5-th1', workerDispatchId: 'disp-1', taskIds: [VI_B, VI_A] }));
    const workdir = join(fx.paHomeDir, 'topic-brains', '0_5');
    await seed('0_5', workdir, { goal: 'first', voiceTaskIds: [VI_A], status: 'done' });
    const r2 = await seed('0_5', workdir, { goal: 'second', voiceTaskIds: [VI_B], conversationId: CONV, status: 'running' });

    const result = await steerIntoPwaThreads(steerEntry(), { pa, thread: deps });
    await engine._waitForThreadExecutionsForTest();

    assert.equal(result.outcome, 'queued-into-lane', `outcome: ${JSON.stringify(result)}`);
    assert.deepEqual(stopCalls, [], `a bare-resource kill fired: ${JSON.stringify(stopCalls)}`);
    const after = await store.getThread('0_5', r2.id);
    assert.equal(after?.runSeq, r2.runSeq, 'runSeq untouched');
    assert.deepEqual(after?.pendingInput, ['turn left instead'], `append arm: ${JSON.stringify(after?.pendingInput)}`);
  });

  it('T6: queue-downgrade verdict — the kill STILL fires and the log carries NO resume marker', async () => {
    const fx = makeFixture();
    const driver = makeHangDriver();
    driver.armHang('pwa-0_5-th1');
    const deps = makePwaDeps(fx, driver.runTurnFn, REAL_RESUME_SEAMS);
    const pa = makeSteerPaTracked(stateOver({ workerResource: 'pwa-0_5-th1', workerDispatchId: 'disp-1', taskIds: [VI_A] }));
    const workdir = join(fx.paHomeDir, 'topic-brains', '0_5');
    sessionResume._setSessionHomeDirForTest(join(DIR, 'claude-home'));
    writeClaudeSession(SESSION.session_id, workdir);
    const t1 = await seed('0_5', workdir, { goal: 'run', voiceTaskIds: [VI_A], conversationId: CONV, status: 'running', session: SESSION });
    await store.updateThread('0_5', t1.id, { pwa: { decision: carryFor(['codex']) } });

    let result: Awaited<ReturnType<typeof steerIntoPwaThreads>>;
    try {
      result = await steerIntoPwaThreads(steerEntry(), { pa, thread: deps, steerResume: () => true });

      assert.equal(result.settled, true, `settled: ${JSON.stringify(result)}`);
      assert.equal(result.outcome, 'interrupted-dispatch', `outcome: ${JSON.stringify(result)}`);
      assert.deepEqual(stopCalls, [{ resource: 'pwa-0_5-th1', dispatchId: 'disp-1' }], `queue-downgrade skipped the kill: ${JSON.stringify(stopCalls)}`);
      const settled = fx.logs.find((l) => l.msg === 'pwa lane steer settled: interrupted-dispatch');
      assert.ok(settled, `the settled log line: ${JSON.stringify(fx.logs)}`);
      assert.equal(settled?.ctx?.resume, undefined, `resume leaked onto a queue-downgrade kill: ${JSON.stringify(settled?.ctx)}`);
    } finally {
      driver.releaseAll();
      await engine._waitForThreadExecutionsForTest();
    }
  });

  it('T7: stop-and-resume verdict — the resume fold is unchanged (resumedSessionId set, drained goals folded)', async () => {
    const fx = makeFixture();
    const driver = makeHangDriver();
    driver.armHang('pwa-0_5-th1');
    const deps = makePwaDeps(fx, driver.runTurnFn, REAL_RESUME_SEAMS);
    const pa = makeSteerPaTracked(stateOver({ workerResource: 'pwa-0_5-th1', workerDispatchId: 'disp-1', taskIds: [VI_A] }));
    const workdir = join(fx.paHomeDir, 'topic-brains', '0_5');
    sessionResume._setSessionHomeDirForTest(join(DIR, 'claude-home'));
    writeClaudeSession(SESSION.session_id, workdir);
    const t1 = await seed('0_5', workdir, { goal: 'run', voiceTaskIds: [VI_A], conversationId: CONV, status: 'running', session: SESSION });
    await seed('0_5', workdir, { goal: 'q', voiceTaskIds: [VI_B], conversationId: CONV, status: 'queued' });

    let result: Awaited<ReturnType<typeof steerIntoPwaThreads>>;
    try {
      result = await steerIntoPwaThreads(steerEntry(), { pa, thread: deps, steerResume: () => true });

      assert.equal(result.outcome, 'interrupted-dispatch', `outcome: ${JSON.stringify(result)}`);
      assert.deepEqual(stopCalls, [{ resource: 'pwa-0_5-th1', dispatchId: 'disp-1' }], `the kill: ${JSON.stringify(stopCalls)}`);
      const after = await store.getThread('0_5', t1.id);
      assert.equal(after?.goal, 'run', `the resume arm left the goal: ${after?.goal}`);
      assert.deepEqual(after?.pendingInput, ['q', 'turn left instead'], `folded: ${JSON.stringify(after?.pendingInput)}`);
      const settled = fx.logs.find((l) => l.msg === 'pwa lane steer settled: interrupted-dispatch');
      assert.equal(settled?.ctx?.resume, true, `resume marker: ${JSON.stringify(settled?.ctx)}`);
      assert.equal(settled?.ctx?.session, SESSION.session_id, `session id: ${JSON.stringify(settled?.ctx)}`);
      await waitFor(() => driver.jobs.length >= 1, 'the refired job');
    } finally {
      driver.releaseAll();
      await engine._waitForThreadExecutionsForTest();
    }
  });

  it('T8: oversize steer RELEASES instead of holding (D1 parity)', async () => {
    const fx = makeFixture();
    const driver = makeHangDriver();
    const deps = makePwaDeps(fx, driver.runTurnFn);
    const pa = makeSteerPaTracked();

    const big = 'x'.repeat(entries.STEER_MESSAGE_MAX + 1);
    const result = await steerIntoPwaThreads(steerEntry({ steer_mode: 'queue', text: big }), { pa, thread: deps });

    assert.equal(result.settled, false, `settled: ${JSON.stringify(result)}`);
    assert.equal(result.outcome, 'released', `outcome: ${JSON.stringify(result)}`);
    assert.equal(result.release, true, `release: ${JSON.stringify(result)}`);
    assert.ok((result.reason ?? '').includes('exceeds'), `reason names the oversize: ${result.reason}`);
  });

  it('T9: "no pwa lane resolvable" stays a transient not-yet — NO release flag', async () => {
    const fx = makeFixture();
    const driver = makeHangDriver();
    const deps = makePwaDeps(fx, driver.runTurnFn);
    const pa = makeSteerPaTracked();

    // No worker resource and a non-lane entry key ('0_5.5' fails both lane-key
    // regexes) — routing may still be settling, so this is TRANSIENT.
    const result = await steerIntoPwaThreads(steerEntry({ thread_id: 5.5, steer_conversation: undefined }), { pa, thread: deps });

    assert.equal(result.settled, false, `settled: ${JSON.stringify(result)}`);
    assert.equal(result.outcome, 'not-yet', `outcome: ${JSON.stringify(result)}`);
    assert.equal(result.release, undefined, `a transient hold must never carry release: ${JSON.stringify(result)}`);
    assert.equal(result.reason, 'no pwa lane resolvable for this steer', `reason: ${result.reason}`);
  });

  it('T10: queue mode + a dispatch-id-provable running record — NO kill (mode-keyed pin), append arm', async () => {
    const fx = makeFixture();
    const driver = makeHangDriver();
    const deps = makePwaDeps(fx, driver.runTurnFn);
    const pa = makeSteerPaTracked(stateOver({ workerResource: 'pwa-0_5-th1', workerDispatchId: 'disp-1', taskIds: [VI_A] }));
    const workdir = join(fx.paHomeDir, 'topic-brains', '0_5');
    const t1 = await seedWithDispatch('0_5', workdir, { goal: 'run', voiceTaskIds: [VI_A], conversationId: CONV, dispatchId: 'disp-run' });

    const result = await steerIntoPwaThreads(steerEntry({ steer_mode: 'queue' }), { pa, thread: deps });
    await engine._waitForThreadExecutionsForTest();

    assert.equal(result.outcome, 'queued-into-lane', `outcome: ${JSON.stringify(result)}`);
    assert.deepEqual(stopCalls, [], `a queue steer killed the running worker: ${JSON.stringify(stopCalls)}`);
    const after = await store.getThread('0_5', t1.id);
    assert.equal(after?.runSeq, t1.runSeq, 'runSeq untouched');
    assert.deepEqual(after?.pendingInput, ['turn left instead'], `append arm: ${JSON.stringify(after?.pendingInput)}`);
  });

  it('T11: settled results never carry release — append + wake spot-check', async () => {
    // Append arm.
    {
      const fx = makeFixture();
      const driver = makeHangDriver();
      const deps = makePwaDeps(fx, driver.runTurnFn);
      const pa = makeSteerPaTracked(stateOver({ workerResource: 'pwa-0_5-th1', workerDispatchId: 'disp-1', taskIds: [VI_A] }));
      const workdir = join(fx.paHomeDir, 'topic-brains', '0_5');
      await seed('0_5', workdir, { goal: 'run', voiceTaskIds: [VI_A], conversationId: CONV, status: 'running' });
      const result = await steerIntoPwaThreads(steerEntry({ steer_mode: 'queue' }), { pa, thread: deps });
      await engine._waitForThreadExecutionsForTest();
      assert.equal(result.settled, true, `append settled: ${JSON.stringify(result)}`);
      assert.equal(result.release, undefined, `append carries release: ${JSON.stringify(result)}`);
    }
    // Wake arm.
    {
      const fx = makeFixture();
      const driver = makeHangDriver();
      driver.armHang('pwa-0_5-th1');
      const spy = continuationSpy();
      const deps = makePwaDeps(fx, driver.runTurnFn, spy.pa);
      const pa = makeSteerPaTracked();
      const workdir = join(fx.paHomeDir, 'topic-brains', '0_5');
      sessionResume._setSessionHomeDirForTest(join(DIR, 'claude-home'));
      writeClaudeSession(SESSION.session_id, workdir);
      injectLedger(CONV, [VI_A, VI_B], [VI_B]);
      await seed('0_5', workdir, { goal: 'what is 4 ABC in USD?', voiceTaskIds: [VI_A], conversationId: CONV, status: 'done', session: SESSION });
      let result: Awaited<ReturnType<typeof steerIntoPwaThreads>>;
      try {
        result = await steerIntoPwaThreads(
          steerEntry({ steer_mode: 'queue', task_id: VI_B, steer_conversation: CONV, text: 'Also what is 44 ABC?' }),
          { pa, thread: deps },
        );
        assert.equal(result.settled, true, `wake settled: ${JSON.stringify(result)}`);
        assert.equal(result.outcome, 'queued-into-lane', `wake outcome: ${JSON.stringify(result)}`);
        assert.equal(result.release, undefined, `wake carries release: ${JSON.stringify(result)}`);
      } finally {
        driver.releaseAll();
        await engine._waitForThreadExecutionsForTest();
      }
    }
  });
});
