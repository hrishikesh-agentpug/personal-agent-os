/**
 * Member-tenant leak fence WP-6 (2026-11-18, spec §6 WP-6) — the steer and
 * followups engines derive the TENANT-PARTITIONED store key:
 *
 *   MS1  member steer, routedTo-derived branch: the steer APPENDS to HER
 *        record under the suffixed key `0_5.t-<tenant>`; the operator's
 *        `0_5` store file is never created or touched;
 *   MS2  member steer, resource-derived branch: the widened pa resource
 *        regex yields the suffixed store key, so the interrupt kill targets
 *        HER resource `pwa-0_5.t-<tenant>-th1` (pin — WP-3 widened the
 *        regex; this locks the steer contract to it);
 *   MS3  member steer, createThread arm: the new record AND its workdir
 *        land under the suffixed key;
 *   MS4  operator steer byte-identical: unsuffixed key, no suffixed store;
 *   MF1  a member follow-up item lands on a record in HER store (and the
 *        followups row's target_key is the suffixed key); the operator's
 *        `0_0` store stays untouched;
 *   MF2  operator follow-ups byte-identical: the record lands in `0_0`,
 *        no suffixed store exists.
 *
 * Harness: pwa-thread-steer's (temp lane-threads root + the REAL pa-core
 * thread store/executor from pa/dist) plus a REAL temp ledger (openLedger)
 * so the tenant/role reads run for real. Every entry carries the route
 * line's `tenant_id` (the writer-sweep-stamped field). Never touches ~/.pa.
 */
import { describe, it, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { handlePwaThreadCancel, steerIntoPwaThreads, type PwaThreadSteerPa } from '../pwa-thread-steer.js';
import type { PwaRouteEntry } from '../pwa-thread-steer.js';
import { _waitForPwaFiresForTest, type PwaThreadDeps } from '../pwa-thread-adapter.js';
import type { LaneDispatch, LaneExecutorDeps, LaneExecutorPa } from '../lane-executor.js';
import { createFollowupEngine, type FollowupEngineDeps, type FollowupLog } from '../followup-engine.js';
import { getFollowup } from '../followups.js';
import {
  __resetTenantRoleCacheForTests,
  createTask,
  openLedger,
  transitionTask,
  upsertTenant,
} from '../ledger.js';
import type Database from 'better-sqlite3';
type Db = Database.Database;

const paStore = await import('../../../../pa/dist/src/lib/lane-engine/thread-store.js');
const engine = await import('../../../../pa/dist/src/lib/lane-engine/executor.js');
const entries = await import('../../../../pa/dist/src/lib/voice-inbox-entries.js');
const steerCompose = await import('../../../../pa/dist/src/lib/steer-compose.js');
const pwaLanes = await import('../../../../pa/dist/src/lib/lane-engine/pwa-lanes.js');

type ThreadRecord = import('../../../../pa/dist/src/lib/lane-engine/thread-store.js').ThreadRecord;

const MEMBER = 't-1700000000001';
const OPERATOR = 't-1000000000';
const CONV = 'vi-0000000000c1';
const VI_A = 'vi-000000000001';
const VI_B = 'vi-000000000009';

/** Temp root; recreated per test so afterEach can remove it. */
let DIR = '';
let viDir = '';
let paHomeDir = '';
let laneThreadsDir = '';
/** The followup legs' engine db handle — closed before the dir removal. */
let engineDb: Db | undefined;

interface LogLine { level: string; msg: string; ctx?: Record<string, unknown> }
let logs: LogLine[] = [];

function seedTenants(): void {
  const db = openLedger(join(viDir, 'ledger.sqlite'));
  try {
    upsertTenant(db, { telegramUserId: 1000000000, telegramChatId: 1000000000, displayName: 'Operator' });
    upsertTenant(db, { telegramUserId: 1700000000001, telegramChatId: 1700000000001, displayName: 'Asha' });
    db.prepare(`UPDATE tenants SET role = 'operator' WHERE tenant_id = ?`).run(OPERATOR);
    db.prepare(`UPDATE tenants SET role = 'member' WHERE tenant_id = ?`).run(MEMBER);
  } finally {
    try { db.close(); } catch { /* already closed */ }
  }
}

// --- steer harness (pwa-thread-steer's shapes) --------------------------------

interface StopCall { resource: string; dispatchId: string | undefined }
let stopCalls: StopCall[] = [];

function makeSteerPa(over: Partial<PwaThreadSteerPa> = {}): PwaThreadSteerPa {
  stopCalls = [];
  const pa: PwaThreadSteerPa = {
    voiceInboxConversationState: () => ({ workerResource: null, workerDispatchId: null, taskIds: [] }),
    voiceInboxTaskStates: () => new Map<string, { state: string; routedTo: string | null; workerDispatchId: string | null }>(),
    stopWorkerByResource: async (resource: string, _deps?: undefined, expectedDispatchId?: string) => {
      stopCalls.push({ resource, dispatchId: expectedDispatchId });
      return 1;
    },
    extractVoiceInboxTaskIds: entries.extractVoiceInboxTaskIds,
    PWA_LANE_RESOURCE_RE: entries.PWA_LANE_RESOURCE_RE,
    STEER_PREFIX_INTERRUPT: entries.STEER_PREFIX_INTERRUPT,
    STEER_MESSAGE_MAX: entries.STEER_MESSAGE_MAX,
    steerPrefixFor: entries.steerPrefixFor,
    composeInterruptPrompt: steerCompose.composeInterruptPrompt,
    ...over,
  };
  return pa;
}

function makeExecPa(): LaneExecutorPa {
  return {
    runWithFailover: async () => {
      throw new Error('runWithFailover must never run in this suite');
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

function makeThreadDeps(runTurnFn: (job: LaneDispatch) => Promise<{ output: string; worker: string }>): PwaThreadDeps {
  const logFn: NonNullable<LaneExecutorDeps['logFn']> = (_level, msg, ctx) => {
    logs.push({ level: _level, msg, ctx });
  };
  return {
    laneDeps: {
      pa: makeExecPa(),
      voiceInboxDir: viDir,
      paHomeDir,
      repoRoot: DIR,
      logFn,
      runTurnFn,
    },
    store: paStore,
    engine,
    pwaLanes,
    log: logFn,
  };
}

function steerEntry(over: Partial<PwaRouteEntry> = {}, tenantId?: string): PwaRouteEntry {
  const entry: PwaRouteEntry = {
    q_id: 'rq-9',
    ts: '2026-11-18T00:00:00.000Z',
    task_id: VI_B,
    chat_id: 0,
    thread_id: 5,
    text: 'turn left instead',
    kind: 'steer',
    steer_mode: 'queue',
    steer_conversation: CONV,
    ref_id: 's-test0000000',
    ...over,
  };
  // The route line's tenant stamp — carried by every writer (WP-5 sweep),
  // not declared on vi's PwaRouteEntry type; read structurally by the steer.
  if (tenantId !== undefined) (entry as PwaRouteEntry & { tenant_id?: string }).tenant_id = tenantId;
  return entry;
}

async function seedRecord(key: string, init: { status: 'running' | 'done' | 'queued'; voiceTaskIds?: string[]; conversationId?: string }): Promise<{ id: string; n: number; runSeq: number }> {
  const created = await paStore.createThread(key, {
    title: 'Seeded turn',
    goal: 'run',
    workdir: join(paHomeDir, 'topic-brains', key),
    ...(init.voiceTaskIds !== undefined ? { voiceTaskIds: init.voiceTaskIds } : {}),
    ...(init.conversationId !== undefined ? { conversationId: init.conversationId } : {}),
    startQueued: true,
  });
  assert.ok(created.ok, `seed createThread: ${JSON.stringify(created)}`);
  const id = created.ok ? created.thread.id : '';
  if (init.status !== 'queued') {
    await paStore.updateThread(key, id, { status: init.status, ...(init.status === 'done' ? { lastResult: 'answered' } : {}) });
  }
  const row = await paStore.getThread(key, id);
  assert.ok(row, 'seeded record exists');
  return { id: row!.id, n: row!.n, runSeq: row!.runSeq };
}

function suffixedCount(tenantId: string): number {
  // One store file per key: <key>.json under the temp lane-threads root.
  if (!existsSync(laneThreadsDir)) return 0;
  return readdirSync(laneThreadsDir).filter((f) => f.endsWith(`.${tenantId}.json`)).length;
}

// --- followups harness ---------------------------------------------------------

interface FollowupFixture {
  eng: ReturnType<typeof createFollowupEngine>;
  rootTaskId: string;
  fuTaskId: string;
}

function makeFollowupEngine(db: Db): FollowupFixture['eng'] {
  const log: FollowupLog = (level, msg, ctx) => {
    logs.push({ level, msg, ctx });
  };
  const deps: FollowupEngineDeps = {
    db,
    store: paStore,
    signalInterrupt: () => {},
    clearInterrupt: () => {},
    isInFlight: () => false,
    stopWorker: async () => 0,
    pump: async () => {},
    fire: async () => {},
    classify: async () => ({ kind: 'queue', by: 'fallback', reason: 'test stub' }),
    answer: async () => ({ ack: false, summary: 'stub', short: 'stub', by: 'template', source: 'stub' }),
    completeGlance: async () => true,
    answerInput: async () => true,
    releaseToPlacement: async () => true,
    repoRoot: DIR,
    workdirFor: (key) => join(paHomeDir, 'topic-brains', key),
    filesDir: join(viDir, 'files'),
    undoMs: 10_000,
    correctionsPath: join(viDir, 'logs', 'followup-corrections.jsonl'),
    log,
  };
  return createFollowupEngine(deps);
}

async function seedFollowupConversation(tenantId: string): Promise<{ rootTaskId: string; fuTaskId: string }> {
  const db = engineDb!;
  // The conversation root: RUNNING work on the pwa lane (busy conversation),
  // placed at the pwa lane the derivation reads.
  const root = createTask(db, tenantId, { source: 'text', requestText: 'the running work' });
  transitionTask(db, tenantId, root.task_id, 'running', { eventKind: 'task.progress', eventSummary: 'Working' });
  db.prepare(`UPDATE tasks SET routed_to = '0_0' WHERE task_id = ?`).run(root.task_id);
  // The follow-up message itself: a received task joining the conversation.
  const fu = createTask(db, tenantId, {
    source: 'text',
    requestText: 'also do this other thing',
    conversationId: root.task_id,
  });
  return { rootTaskId: root.task_id, fuTaskId: fu.task_id };
}

/** A DONE home record in the conversation's store key — the production shape
 *  (the follow-up joins the conversation's existing lane record and rides its
 *  pendingItems at the turn boundary). Without it placeItem MINTS a record
 *  with the item as its goal (voiceTaskIds, no pendingItems) — the minted
 *  path is real but this suite pins the delivery path. */
async function seedHome(key: string, conversationId: string, rootTaskId: string): Promise<void> {
  const created = await paStore.createThread(key, {
    title: 'Home turn',
    goal: 'the conversation root work',
    workdir: join(paHomeDir, 'topic-brains', key),
    voiceTaskIds: [rootTaskId],
    conversationId,
    startQueued: true,
  });
  assert.ok(created.ok, `seedHome createThread: ${JSON.stringify(created)}`);
  const id = created.ok ? created.thread.id : '';
  await paStore.updateThread(key, id, { status: 'done', lastResult: 'answered' });
}

describe('member-tenant leak fence WP-6: steer + followups derive the partitioned store key', () => {
  beforeEach(() => {
    DIR = mkdtempSync(join(tmpdir(), 'member-lane-steer-'));
    paHomeDir = join(DIR, 'pa-home');
    viDir = join(paHomeDir, 'voice-inbox');
    laneThreadsDir = join(DIR, 'lane-threads');
    mkdirSync(viDir, { recursive: true });
    mkdirSync(paHomeDir, { recursive: true });
    mkdirSync(laneThreadsDir, { recursive: true });
    logs = [];
    engineDb = undefined;
    paStore.configureThreadStore({
      channel: 'pwa',
      rootDir: () => laneThreadsDir,
      maxGoalChars: 1_000_000,
      maxVoiceTaskIds: 200,
      emitTopicEvents: false,
    });
    seedTenants();
    __resetTenantRoleCacheForTests();
  });

  afterEach(async () => {
    await engine._waitForThreadExecutionsForTest();
    await _waitForPwaFiresForTest();
    try { engineDb?.close(); } catch { /* already closed */ }
    engineDb = undefined;
    __resetTenantRoleCacheForTests();
    paStore._resetThreadStoreConfigForTest();
    paStore._clearThreadsForTest();
    rmSync(DIR, { recursive: true, force: true });
  });

  // --- steer -------------------------------------------------------------------

  it('MS1: a member steer with no live resource derives HER store key from routed_to — appends to her record, operator store untouched', async () => {
    const runTurnFn = async (): Promise<{ output: string; worker: string }> => ({ output: 'ok', worker: 'fake' });
    const deps = makeThreadDeps(runTurnFn);
    const herKey = `0_5.${MEMBER}`;
    const her = await seedRecord(herKey, { status: 'running', voiceTaskIds: [VI_A], conversationId: CONV });
    const pa = makeSteerPa({
      voiceInboxConversationState: () => ({ workerResource: null, workerDispatchId: null, taskIds: [VI_A] }),
      voiceInboxTaskStates: (ids) => {
        const m = new Map<string, { state: string; routedTo: string | null; workerDispatchId: string | null }>();
        for (const id of ids) m.set(id, { state: 'running', routedTo: '0_5', workerDispatchId: 'disp-1' });
        return m;
      },
    });

    const result = await steerIntoPwaThreads(steerEntry({}, MEMBER), { pa, thread: deps });
    await engine._waitForThreadExecutionsForTest();

    assert.equal(result.settled, true, `settled: ${JSON.stringify(result)}`);
    assert.equal(result.outcome, 'queued-into-lane', `outcome: ${JSON.stringify(result)}`);
    const after = await paStore.getThread(herKey, her.id);
    assert.deepEqual(after?.pendingInput, ['turn left instead'], `her pendingInput: ${JSON.stringify(after?.pendingInput)}`);
    assert.equal(after?.status, 'running', `her status: ${after?.status}`);
    assert.equal(stopCalls.length, 0, 'a queue steer never kills');
    // The leak: the operator's lane store must never have been consulted or
    // created for her steer.
    assert.equal(suffixedCount(OPERATOR), 0, 'no operator-suffixed store exists');
    const opCounts = await paStore.countThreads('0_5');
    assert.equal(
      opCounts.running + opCounts.queued + opCounts.done + opCounts.failed + opCounts.cancelled,
      0,
      `the operator's 0_5 store holds her steer: ${JSON.stringify(opCounts)}`,
    );
  });

  it('MS2: a member steer aimed at her live resource kills HER worker (resource-derived branch stays suffixed)', async () => {
    const jobs: LaneDispatch[] = [];
    const runTurnFn = async (job: LaneDispatch): Promise<{ output: string; worker: string }> => {
      jobs.push(job);
      return { output: 'ok', worker: 'fake' };
    };
    const deps = makeThreadDeps(runTurnFn);
    const herKey = `0_5.${MEMBER}`;
    const her = await seedRecord(herKey, { status: 'running', voiceTaskIds: [VI_A], conversationId: CONV });
    const herResource = `pwa-${herKey}-th${her.n}`;
    const pa = makeSteerPa({
      voiceInboxConversationState: () => ({ workerResource: herResource, workerDispatchId: 'disp-1', taskIds: [VI_A] }),
      voiceInboxTaskStates: (ids) => {
        const m = new Map<string, { state: string; routedTo: string | null; workerDispatchId: string | null }>();
        for (const id of ids) m.set(id, { state: 'running', routedTo: herKey, workerDispatchId: 'disp-1' });
        return m;
      },
    });

    const result = await steerIntoPwaThreads(steerEntry({ steer_mode: 'interrupt' }, MEMBER), { pa, thread: deps });

    assert.equal(result.settled, true, `settled: ${JSON.stringify(result)}`);
    assert.equal(result.outcome, 'interrupted-dispatch', `outcome: ${JSON.stringify(result)}`);
    assert.equal(result.resource, herResource, `resource: ${String(result.resource)}`);
    // The kill was aimed at HER resource, dispatch-id-proven.
    assert.deepEqual(stopCalls, [{ resource: herResource, dispatchId: 'disp-1' }], `stopCalls: ${JSON.stringify(stopCalls)}`);
    await engine._waitForThreadExecutionsForTest();
    assert.equal(suffixedCount(OPERATOR), 0, 'no operator-suffixed store exists');
  });

  it('MS3: a member steer with no record to ride CREATES in her store — record + workdir suffixed', async () => {
    const jobs: LaneDispatch[] = [];
    const runTurnFn = async (job: LaneDispatch): Promise<{ output: string; worker: string }> => {
      jobs.push(job);
      return { output: 'ok', worker: 'fake' };
    };
    const deps = makeThreadDeps(runTurnFn);
    const herKey = `0_5.${MEMBER}`;
    const pa = makeSteerPa({
      voiceInboxConversationState: () => ({ workerResource: null, workerDispatchId: null, taskIds: [VI_A] }),
      voiceInboxTaskStates: (ids) => {
        const m = new Map<string, { state: string; routedTo: string | null; workerDispatchId: string | null }>();
        for (const id of ids) m.set(id, { state: 'running', routedTo: '0_5', workerDispatchId: 'disp-1' });
        return m;
      },
    });

    const result = await steerIntoPwaThreads(steerEntry({}, MEMBER), { pa, thread: deps });
    await engine._waitForThreadExecutionsForTest();

    assert.equal(result.settled, true, `settled: ${JSON.stringify(result)}`);
    assert.equal(result.outcome, 'queued-into-topic', `outcome: ${JSON.stringify(result)}`);
    const rec = await paStore.getThread(herKey, 't-1');
    assert.ok(rec, 'the record was minted in HER store');
    assert.equal(rec.workdir, join(paHomeDir, 'topic-brains', herKey), `workdir: ${rec.workdir}`);
    assert.equal(suffixedCount(OPERATOR), 0, 'no operator-suffixed store exists');
    const opCounts = await paStore.countThreads('0_5');
    assert.equal(
      opCounts.running + opCounts.queued + opCounts.done + opCounts.failed + opCounts.cancelled,
      0,
      `the operator's 0_5 store holds her steer: ${JSON.stringify(opCounts)}`,
    );
  });

  it('MS4: an operator steer stays byte-identical — unsuffixed key, no member-suffixed store', async () => {
    const runTurnFn = async (): Promise<{ output: string; worker: string }> => ({ output: 'ok', worker: 'fake' });
    const deps = makeThreadDeps(runTurnFn);
    const rec = await seedRecord('0_5', { status: 'running', voiceTaskIds: [VI_A], conversationId: CONV });
    const pa = makeSteerPa({
      voiceInboxConversationState: () => ({ workerResource: null, workerDispatchId: null, taskIds: [VI_A] }),
      voiceInboxTaskStates: (ids) => {
        const m = new Map<string, { state: string; routedTo: string | null; workerDispatchId: string | null }>();
        for (const id of ids) m.set(id, { state: 'running', routedTo: '0_5', workerDispatchId: 'disp-1' });
        return m;
      },
    });

    const result = await steerIntoPwaThreads(steerEntry({}, OPERATOR), { pa, thread: deps });
    await engine._waitForThreadExecutionsForTest();

    assert.equal(result.settled, true, `settled: ${JSON.stringify(result)}`);
    assert.equal(result.outcome, 'queued-into-lane', `outcome: ${JSON.stringify(result)}`);
    const after = await paStore.getThread('0_5', rec.id);
    assert.deepEqual(after?.pendingInput, ['turn left instead'], `pendingInput: ${JSON.stringify(after?.pendingInput)}`);
    assert.equal(suffixedCount(MEMBER), 0, 'no member-suffixed store was created for an operator steer');
  });

  it('MS5: a member cancel with no resource purges on HER key, never the operator key', async () => {
    const runTurnFn = async (): Promise<{ output: string; worker: string }> => ({ output: 'ok', worker: 'fake' });
    const deps = makeThreadDeps(runTurnFn);
    const herKey = `0_5.${MEMBER}`;
    await seedRecord(herKey, { status: 'queued', voiceTaskIds: [VI_B] });
    const pa = makeSteerPa();

    await handlePwaThreadCancel(
      steerEntry({ kind: 'cancel', task_id: VI_B, worker_resource: undefined, worker_dispatch_id: undefined, steer_mode: undefined, steer_conversation: undefined }, MEMBER),
      { pa, thread: deps },
    );
    await engine._waitForThreadExecutionsForTest();

    const cancelled = await paStore.getThread(herKey, 't-1');
    assert.equal(cancelled?.status, 'cancelled', `her record status: ${cancelled?.status}`);
    const handled = logs.find((l) => l.msg === 'pwa cancel handled');
    assert.ok(handled, `the handled log line: ${JSON.stringify(logs)}`);
    assert.equal(handled?.ctx?.purged, 1, `purged: ${JSON.stringify(handled?.ctx)}`);
    assert.equal(suffixedCount(OPERATOR), 0, 'no operator-suffixed store exists');
    const opCounts = await paStore.countThreads('0_5');
    assert.equal(
      opCounts.running + opCounts.queued + opCounts.done + opCounts.failed + opCounts.cancelled,
      0,
      `the operator's 0_5 store was touched by her cancel: ${JSON.stringify(opCounts)}`,
    );
  });

  // --- followups -----------------------------------------------------------------

  it('MF1: a member follow-up item lands on a record in HER store; the operator store stays untouched', async () => {
    engineDb = openLedger(join(viDir, 'ledger.sqlite'));
    const { rootTaskId, fuTaskId } = await seedFollowupConversation(MEMBER);
    const herKey = `0_0.${MEMBER}`;
    await seedHome(herKey, rootTaskId, rootTaskId);
    const eng = makeFollowupEngine(engineDb);
    eng.register({ tenantId: MEMBER, taskId: fuTaskId, conversationId: rootTaskId, requested: 'queue' });

    await eng.tick();

    const rows = await paStore.listThreads(herKey);
    assert.equal(rows.length, 1, `her store records: ${JSON.stringify(rows.map((r) => ({ id: r.id, status: r.status })))}`);
    const rec = rows[0] as ThreadRecord;
    assert.ok((rec.pendingItems ?? []).some((i) => i.id === fuTaskId), `pendingItems: ${JSON.stringify(rec.pendingItems)}`);
    assert.equal(rec.workdir, join(paHomeDir, 'topic-brains', herKey), `workdir: ${rec.workdir}`);
    const row = getFollowup(engineDb!, MEMBER, fuTaskId);
    assert.equal(row?.state, 'queued', `followup state: ${row?.state}`);
    assert.equal(row?.target_key, herKey, `target_key: ${String(row?.target_key)}`);
    // The leak: the operator's inbox store must never have received her item.
    const opCounts = await paStore.countThreads('0_0');
    assert.equal(
      opCounts.running + opCounts.queued + opCounts.done + opCounts.failed + opCounts.cancelled,
      0,
      `the operator's 0_0 store holds her follow-up: ${JSON.stringify(opCounts)}`,
    );
    assert.equal(suffixedCount(OPERATOR), 0, 'no operator-suffixed store exists');
  });

  it('MF2: an operator follow-up stays byte-identical — the record lands in 0_0, no suffixed store', async () => {
    engineDb = openLedger(join(viDir, 'ledger.sqlite'));
    const { rootTaskId, fuTaskId } = await seedFollowupConversation(OPERATOR);
    await seedHome('0_0', rootTaskId, rootTaskId);
    const eng = makeFollowupEngine(engineDb);
    eng.register({ tenantId: OPERATOR, taskId: fuTaskId, conversationId: rootTaskId, requested: 'queue' });

    await eng.tick();

    const rows = await paStore.listThreads('0_0');
    assert.equal(rows.length, 1, `0_0 records: ${JSON.stringify(rows.map((r) => ({ id: r.id, status: r.status })))}`);
    const rec = rows[0] as ThreadRecord;
    assert.ok((rec.pendingItems ?? []).some((i) => i.id === fuTaskId), `pendingItems: ${JSON.stringify(rec.pendingItems)}`);
    assert.equal(rec.workdir, join(paHomeDir, 'topic-brains', '0_0'), `workdir: ${rec.workdir}`);
    const row = getFollowup(engineDb!, OPERATOR, fuTaskId);
    assert.equal(row?.target_key, '0_0', `target_key: ${String(row?.target_key)}`);
    assert.equal(suffixedCount(MEMBER), 0, 'no member-suffixed store was created for an operator follow-up');
    assert.equal(suffixedCount(OPERATOR), 0, 'no operator-suffixed store exists');
  });
});
