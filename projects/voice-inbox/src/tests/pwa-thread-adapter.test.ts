/**
 * Unified routing brain phase D, WP-D12 (spec §4.15) — the pwa thread
 * adapter on the unified lane engine:
 *
 *   PA1. enqueueRouteRecord → claim → the runTurnFn seam sees exactly one
 *        job (the record's own fields, resource pwa-0_5-th1); the record ends
 *        done; the claims log has one line with q_id + queued_ts;
 *   PA2. a steer_mode:'deadline' entry carries steer 'deadline' on the job;
 *   PA3. serial conversation mode: the landing record (task_steer.py land op)
 *        and the conversationId on the record;
 *   PA4. without runTurnFn, prepareDispatch builds the REAL prompt+options
 *        (prepareLaneDispatch) carrying the core's resource + isCancelled,
 *        and pwaDispatchFn maps a stub result without `success` to success;
 *   PA5. emptyOutputIsFailure false; onFailed logs and marks nothing (no
 *        task_steer.py spawn — the thin-engine failure doctrine);
 *   PA6. wakePwaParkedOnFleetReturn: false→false, false→true (stamp rewound),
 *        true→true — the edge-triggered fleet wake.
 *   PA7 (SR-WP-D): jobFromRecord forwards `pwa.priorSessionPath` as
 *        `prior_session_path`; an absent pointer adds no key.
 *
 * Harness: a temp PA_HOME (paHomeDir) + temp store root; the REAL pa-core
 * thread store + executor modules from pa/dist. Never touches ~/.pa.
 */
import { describe, it, beforeEach, afterEach, mock } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { EventEmitter } from 'node:events';
import type { ChildProcess } from 'node:child_process';
import {
  enqueueRouteRecord,
  jobFromRecord,
  makePwaThreadAdapter,
  pwaDispatchFn,
  pumpPwaThreads,
  pwaLeanText,
  wakePwaParkedOnFleetReturn,
  _setPwaThreadAdapterLiveTrackedForTest,
  _setPwaThreadAdapterSpawnForTest,
  type FleetWakeState,
  type PwaThreadDeps,
} from '../pwa-thread-adapter.js';
import { repoRootFromModule } from '../repo-root.js';
import { resolvePythonCommand } from '../python-command.js';
import {
  _setLaneLedgerSyncLedgerPathForTest,
  _setLaneLedgerSyncMarkForTest,
  _setLaneLedgerSyncMarkFailedForTest,
  _setLaneLedgerSyncSelectForTest,
  _setLaneLedgerSyncResumableForTest,
} from '../lane-ledger-sync.js';
import {
  createTask,
  getTask,
  listEvents,
  openLedger,
  tenantIdForTelegramUser,
  transitionTask,
  upsertTenant,
} from '../ledger.js';
import type { ExecutorRouteEntry, LaneDispatch, LaneExecutorDeps, LaneExecutorPa } from '../lane-executor.js';

const store = await import('../../../../pa/dist/src/lib/lane-engine/thread-store.js');
const engine = await import('../../../../pa/dist/src/lib/lane-engine/executor.js');
const closeResume = await import('../../../../pa/dist/src/lib/lane-engine/close-resume.js');
const pwaLanes = await import('../../../../pa/dist/src/lib/lane-engine/pwa-lanes.js');
const sessionResume = await import('../../../../pa/dist/src/lib/lane-engine/session-resume.js');
const entries = await import('../../../../pa/dist/src/lib/voice-inbox-entries.js');
// WP-5 (W4) reach + member-writer seams (ORCHESTRATOR-RULINGS 2026-11-26
// 04:35 Blocker B): injected into makeExecPa's hand-built surface exactly as
// loadEnginePa whitelists them — injection ONLY, no assertion in this file
// changed; the fail-closed refusal for an ABSENT seam stays (lane-executor).
const knowledgeSpacesMod = await import('../../../../pa/dist/src/lib/knowledge-spaces.js');
const kbNoteMod = await import('../../../../pa/dist/src/lib/kb-note.js');

/** Temp PA_HOME-style root; recreated per test so afterEach can remove it. */
let DIR = '';

type OpsArg = Parameters<NonNullable<LaneExecutorPa['recordConversationOps']>>[0];

function makeExecPa(over: Partial<LaneExecutorPa> = {}): LaneExecutorPa {
  return {
    runWithFailover: async () => ({ result: { output: 'ok' }, worker: 'fake-worker' }),
    loadSecrets: async () => ({}),
    listWorkerPids: async () => [],
    parsePaMeta: (output: string) => ({ cleaned: output, meta: null }),
    PA_META_PROTECTED_SKILLS: new Set(),
    validateWatchInput: () => ({ ok: false, error: 'stub' }),
    addWatchJob: async () => ({ ok: false, error: 'stub' }),
    appendKbNote: async () => false,
    // WP-5 (W4, Blocker B): the two member seams, real pa/dist producers —
    // a member dispatch reaches her space instead of refusing; an operator
    // dispatch never calls either (the seams are member-lane-only).
    memberReachEnv: knowledgeSpacesMod.memberReachEnv,
    appendMemberKbNote: kbNoteMod.appendMemberKbNote,
    readTopicRegistry: () => [],
    extractVoiceInboxTaskIds: () => [],
    PWA_WORKER_RULES: 'rules',
    ...over,
  };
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

function makeExecDeps(fx: Fixture, over: Partial<LaneExecutorDeps> = {}): LaneExecutorDeps {
  return {
    pa: makeExecPa(),
    voiceInboxDir: fx.viDir,
    paHomeDir: fx.paHomeDir,
    repoRoot: DIR,
    logFn: collectorLog(fx),
    ...over,
  };
}

function makePwaDeps(fx: Fixture, over: Partial<LaneExecutorDeps> = {}): PwaThreadDeps {
  return {
    laneDeps: makeExecDeps(fx, over),
    store,
    engine,
    pwaLanes,
    log: collectorLog(fx),
  };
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

function claimLines(viDir: string): Array<Record<string, unknown>> {
  const path = join(viDir, 'logs', 'lane-claims.jsonl');
  if (!existsSync(path)) return [];
  return readFileSync(path, 'utf8')
    .split('\n')
    .filter((l) => l.trim() !== '')
    .map((l) => JSON.parse(l) as Record<string, unknown>);
}

const ENTRY = {
  q_id: 'rq-1',
  ts: '2026-09-29T00:00:00.000Z',
  task_id: 'vi-0123456789ab',
  chat_id: 0,
  thread_id: 5,
  text: 'hello',
} as const;

async function seedParked(key: string, workdir: string): Promise<void> {
  const created = await store.createThread(key, {
    title: 'Parked turn',
    goal: 'g',
    workdir,
    startQueued: true,
  });
  assert.ok(created.ok, `seed createThread: ${JSON.stringify(created)}`);
  await store.updateThread(key, 't-1', {
    parkedUntil: new Date(Date.now() + 3_600_000).toISOString(),
    unavailableParks: 1,
  });
}

describe('pwa thread adapter on the unified lane engine (phase D WP-D12)', () => {
  beforeEach(() => {
    DIR = mkdtempSync(join(tmpdir(), 'pwa-thread-adapter-'));
    store.configureThreadStore({
      channel: 'pwa',
      rootDir: () => join(DIR, 'lane-threads'),
      maxGoalChars: 1_000_000,
      maxVoiceTaskIds: 200,
      emitTopicEvents: false,
    });
    // WP-4/WP-D harness defaults: the settle arm's ledger seams answer EMPTY by
    // default so no test in this file ever opens a real ledger through
    // onDone/onFailed, and the live tracked-run read answers an empty set so
    // no test scans the real async-work registry; the PA11–PA14 tests override
    // with recording stubs.
    _setLaneLedgerSyncSelectForTest(() => []);
    _setLaneLedgerSyncMarkFailedForTest(() => 0);
    // The settle arm consumes the RESUMABLE selection, not the raw
    // non-terminal one — the default keeps every test off the real ledger.
    _setLaneLedgerSyncResumableForTest(() => []);
    _setPwaThreadAdapterLiveTrackedForTest(async () => new Set<string>());
  });

  afterEach(async () => {
    await engine._waitForThreadExecutionsForTest();
    _setLaneLedgerSyncMarkForTest(undefined);
    _setLaneLedgerSyncSelectForTest(undefined);
    _setLaneLedgerSyncMarkFailedForTest(undefined);
    _setLaneLedgerSyncResumableForTest(undefined);
    _setLaneLedgerSyncLedgerPathForTest(undefined);
    _setPwaThreadAdapterSpawnForTest(undefined);
    _setPwaThreadAdapterLiveTrackedForTest(undefined);
    store._resetThreadStoreConfigForTest();
    store._clearThreadsForTest();
    rmSync(DIR, { recursive: true, force: true });
  });

  it('PA1: enqueueRouteRecord dispatches one job through runTurnFn, lands done, logs the claim', async () => {
    const fx = makeFixture();
    const rec = makeRunTurnRecorder();
    const deps = makePwaDeps(fx, { runTurnFn: rec.runTurnFn });

    await enqueueRouteRecord({ ...ENTRY }, deps);
    await engine._waitForThreadExecutionsForTest();

    assert.equal(rec.jobs.length, 1, `exactly one dispatched job, got ${JSON.stringify(rec.jobs)}`);
    const job = rec.jobs[0];
    assert.equal(job.key, '0_5');
    assert.equal(job.th, 1);
    assert.equal(job.resource, 'pwa-0_5-th1');
    assert.deepEqual(job.task_ids, ['vi-0123456789ab']);
    assert.equal(job.text, 'hello');
    assert.equal(job.q_id, 'rq-1');

    const done = await store.getThread('0_5', 't-1');
    assert.equal(done?.status, 'done', `record status: ${done?.status}`);

    const lines = claimLines(fx.viDir);
    assert.equal(lines.length, 1, `one claims-log line, got ${JSON.stringify(lines)}`);
    assert.equal(lines[0].key, '0_5');
    assert.equal(lines[0].th, 1);
    assert.equal(lines[0].q_id, 'rq-1');
    assert.equal(lines[0].queued_ts, '2026-09-29T00:00:00.000Z');
  });

  it('PA2: steer_mode deadline carries steer on the dispatched job', async () => {
    const fx = makeFixture();
    const rec = makeRunTurnRecorder();
    const deps = makePwaDeps(fx, { runTurnFn: rec.runTurnFn });

    await enqueueRouteRecord({ ...ENTRY, steer_mode: 'deadline' }, deps);
    await engine._waitForThreadExecutionsForTest();

    assert.equal(rec.jobs.length, 1, `one job, got ${JSON.stringify(rec.jobs)}`);
    assert.equal(rec.jobs[0].steer, 'deadline');
  });

  it('PA3: serial mode lands the conversation record and carries conversationId', async () => {
    const fx = makeFixture();
    const rec = makeRunTurnRecorder();
    const landOps: OpsArg[] = [];
    const pa = makeExecPa({
      recordConversationOps: async (ops) => {
        landOps.push(ops);
      },
      voiceInboxTaskConversationIds: (taskIds) =>
        new Map(taskIds.map((t) => [t, 'vi-0000000000c1'])),
    });
    const deps = makePwaDeps(fx, {
      pa,
      runTurnFn: rec.runTurnFn,
    });

    await enqueueRouteRecord({ ...ENTRY }, deps);
    await engine._waitForThreadExecutionsForTest();

    assert.equal(landOps.length, 1, `one land op, got ${JSON.stringify(landOps)}`);
    // AI-475: the land op carries the claim stamp. The fixture mints it at
    // claim time (selectThreadClaims stamps updatedAt), so the property is
    // asserted present and ISO-shaped, not pinned to a literal.
    const landOp = landOps[0][0] as { op: string; taskIds?: string[]; claimedAt?: string };
    assert.deepEqual(landOp.taskIds, ['vi-0123456789ab']);
    assert.equal(landOp.op, 'land');
    assert.equal(typeof landOp.claimedAt, 'string', `claimedAt missing: ${JSON.stringify(landOp)}`);
    assert.match(landOp.claimedAt as string, /^\d{4}-\d{2}-\d{2}T[\d:.]+(Z|\+00:00)$/);

    const row = await store.getThread('0_5', 't-1');
    assert.equal(row?.conversationId, 'vi-0000000000c1');
    assert.equal(row?.status, 'done');
  });

  it('PA3b: serial mode records NO landing for a lone ROOT claim (the CS1 exclusion, phase-B parity)', async () => {
    const fx = makeFixture();
    const rec = makeRunTurnRecorder();
    const landOps: OpsArg[] = [];
    const pa = makeExecPa({
      recordConversationOps: async (ops) => {
        landOps.push(ops);
      },
      // A conversation ROOT: conversation_id == task_id (the mint contract).
      voiceInboxTaskConversationIds: (taskIds) =>
        new Map(taskIds.map((t) => [t, t])),
    });
    const deps = makePwaDeps(fx, {
      pa,
      runTurnFn: rec.runTurnFn,
    });

    await enqueueRouteRecord({ ...ENTRY }, deps);
    await engine._waitForThreadExecutionsForTest();

    assert.equal(landOps.length, 0, `no land op for a lone root, got ${JSON.stringify(landOps)}`);

    const row = await store.getThread('0_5', 't-1');
    assert.equal(row?.conversationId, 'vi-0123456789ab');
    assert.equal(rec.jobs.length, 1, 'the lone root still dispatches exactly once');
    assert.equal(row?.status, 'done');
  });

  it('PA4: without runTurnFn, prepareDispatch builds the real prompt+options and pwaDispatchFn maps a success-less stub', async () => {
    const fx = makeFixture();
    const rwo: Array<{ prompt: string; opts: unknown }> = [];
    const pa = makeExecPa({
      runWithFailover: async (prompt, options) => {
        rwo.push({ prompt, opts: options });
        return { result: { output: 'ok' }, worker: 'w4' };
      },
    });
    const deps = makePwaDeps(fx, { pa });

    const created = await store.createThread('0_5', {
      title: pwaLanes.laneTurnTitle('rq-1'),
      goal: 'hello',
      workdir: join(fx.paHomeDir, 'topic-brains', '0_5'),
      voiceTaskIds: ['vi-0123456789ab'],
      startQueued: true,
      pwa: { qId: 'rq-1', queuedTs: '2026-09-29T00:00:00.000Z' },
    });
    assert.ok(created.ok, `createThread: ${JSON.stringify(created)}`);
    const row = await store.getThread('0_5', 't-1');
    assert.ok(row, 'record exists');

    const adapter = makePwaThreadAdapter('0_5', deps);
    const prepared = await adapter.prepareDispatch({
      rec: row!,
      mode: 'fresh',
      drainedText: '',
      upstream: '',
      resource: 'pwa-0_5-th1',
      isCancelled: () => false,
    });
    assert.equal(
      (prepared.options as { resource?: unknown }).resource,
      'pwa-0_5-th1',
      'the core resource rides the options',
    );
    assert.equal(
      typeof (prepared.options as { isCancelled?: unknown }).isCancelled,
      'function',
      'the core isCancelled rides the options',
    );
    assert.ok(prepared.prompt.includes('hello'), 'the prompt carries the goal text');
    assert.ok(rwo.length === 0, 'prepareDispatch never dispatched');

    const dispatch = pwaDispatchFn('0_5', row!, deps);
    const run = await dispatch('p', {} as Parameters<typeof dispatch>[1]);
    assert.equal(run.worker, 'w4');
    assert.equal(run.result.success, true, 'a stub result with no success field counts as success');
    assert.equal(run.result.output, 'ok');
  });

  it('PA5: emptyOutputIsFailure false; onFailed logs and marks nothing (no task_steer spawn)', async () => {
    const fx = makeFixture();
    const spawnCalls: unknown[][] = [];
    const spawnFn = ((...args: unknown[]) => {
      spawnCalls.push(args);
      throw new Error('spawn must never be called by onFailed');
    }) as unknown as NonNullable<LaneExecutorDeps['spawnFn']>;
    const rec = makeRunTurnRecorder();
    const deps = makePwaDeps(fx, { runTurnFn: rec.runTurnFn, spawnFn });

    const adapter = makePwaThreadAdapter('0_5', deps);
    assert.equal(adapter.emptyOutputIsFailure, false);

    await adapter.onFailed(
      {
        id: 't-3',
        n: 3,
        title: 'Lane turn rq-3',
        goal: 'g',
        status: 'running',
        createdAt: '2026-09-29T00:00:00.000Z',
        updatedAt: '2026-09-29T00:00:00.000Z',
        workdir: join(fx.paHomeDir, 'topic-brains', '0_5'),
        runSeq: 1,
        attempts: 1,
        pendingInput: [],
      },
      { reason: 'boom', worker: 'w' },
    );

    assert.ok(
      fx.logs.some((l) => l.msg === 'lane dispatch pwa-0_5-th3 failed: boom'),
      `the failure log line, got ${JSON.stringify(fx.logs)}`,
    );
    assert.equal(spawnCalls.length, 0, 'onFailed never spawns task_steer.py');
    const row = await store.getThread('0_5', 't-3');
    assert.equal(row, undefined, 'onFailed marked nothing in the store');
  });

  it('PA6: wakePwaParkedOnFleetReturn is edge-triggered and rewinds the parked stamp', async () => {
    const fx = makeFixture();
    const rec = makeRunTurnRecorder();
    const deps = makePwaDeps(fx, { runTurnFn: rec.runTurnFn });

    await seedParked('0_5', join(fx.paHomeDir, 'topic-brains', '0_5'));
    const state: FleetWakeState = { dispatchable: false };
    const fleetDown = async (): Promise<boolean> => false;
    const fleetUp = async (): Promise<boolean> => true;

    assert.equal(await wakePwaParkedOnFleetReturn(deps, state, fleetDown), 0, 'false→false wakes 0');
    let row = await store.getThread('0_5', 't-1');
    assert.ok(row && Date.parse(row.parkedUntil ?? '') > Date.now(), 'the stamp stays future');

    assert.equal(await wakePwaParkedOnFleetReturn(deps, state, fleetUp), 1, 'false→true wakes 1');
    row = await store.getThread('0_5', 't-1');
    assert.ok(row, 'record exists');
    assert.ok(
      row!.parkedUntil !== undefined && Date.parse(row!.parkedUntil) <= Date.now(),
      `the stamp rewound to ≤ now, got ${row!.parkedUntil}`,
    );

    assert.equal(await wakePwaParkedOnFleetReturn(deps, state, fleetUp), 0, 'true→true wakes 0');
  });

  it('PA7 (SR-WP-D): jobFromRecord forwards priorSessionPath as prior_session_path (absent field -> no key)', async () => {
    const fx = makeFixture();
    const created = await store.createThread('0_5', {
      title: pwaLanes.laneTurnTitle('rq-1'),
      goal: 'hello',
      workdir: join(fx.paHomeDir, 'topic-brains', '0_5'),
      voiceTaskIds: ['vi-0123456789ab'],
      startQueued: true,
      pwa: { qId: 'rq-1', priorSessionPath: 'C:/fake/prior-transcript.jsonl' },
    });
    assert.ok(created.ok, `createThread: ${JSON.stringify(created)}`);
    const withPointer = await store.getThread('0_5', 't-1');
    assert.ok(withPointer, 'record exists');
    const job = jobFromRecord('0_5', withPointer!);
    assert.equal(job.prior_session_path, 'C:/fake/prior-transcript.jsonl', 'the pointer forwards');
    assert.equal(job.q_id, 'rq-1', 'the existing pwa fields still forward');

    const bare = await store.createThread('0_5', {
      title: pwaLanes.laneTurnTitle('rq-2'),
      goal: 'second',
      workdir: join(fx.paHomeDir, 'topic-brains', '0_5'),
      voiceTaskIds: ['vi-0123456789ac'],
      startQueued: true,
      pwa: { qId: 'rq-2' },
    });
    assert.ok(bare.ok, `createThread 2: ${JSON.stringify(bare)}`);
    const noPointer = await store.getThread('0_5', 't-2');
    assert.ok(noPointer, 'second record exists');
    const job2 = jobFromRecord('0_5', noPointer!);
    assert.equal('prior_session_path' in job2, false, 'no pointer, no key');
  });

  it('PA15 (WP-C §0.5): jobFromRecord forwards pwa.resume as resume (absent field -> no key)', async () => {
    const fx = makeFixture();
    const created = await store.createThread('0_5', {
      title: pwaLanes.laneTurnTitle('rq-1'),
      goal: 'hello',
      workdir: join(fx.paHomeDir, 'topic-brains', '0_5'),
      voiceTaskIds: ['vi-0123456789ab'],
      startQueued: true,
      pwa: { qId: 'rq-1', resume: 'fresh' },
    });
    assert.ok(created.ok, `createThread: ${JSON.stringify(created)}`);
    const withResume = await store.getThread('0_5', 't-1');
    assert.ok(withResume, 'record exists');
    const job = jobFromRecord('0_5', withResume!);
    assert.equal(job.resume, 'fresh', 'the answer forwards onto the dispatch job');
    assert.equal(job.q_id, 'rq-1', 'the existing pwa fields still forward');

    const bare = await store.createThread('0_5', {
      title: pwaLanes.laneTurnTitle('rq-2'),
      goal: 'second',
      workdir: join(fx.paHomeDir, 'topic-brains', '0_5'),
      voiceTaskIds: ['vi-0123456789ac'],
      startQueued: true,
      pwa: { qId: 'rq-2' },
    });
    assert.ok(bare.ok, `createThread 2: ${JSON.stringify(bare)}`);
    const noResume = await store.getThread('0_5', 't-2');
    assert.ok(noResume, 'second record exists');
    const job2 = jobFromRecord('0_5', noResume!);
    assert.equal('resume' in job2, false, 'no answer, no key');
  });

  it('PA16 (WP-C §0.5): entry.resume stamps the created record on the spawn path (no continuation)', async () => {
    const fx = makeFixture();
    const rec = makeRunTurnRecorder();
    const deps = makePwaDeps(fx, { runTurnFn: rec.runTurnFn });
    const e = { ...ENTRY, resume: 'fresh' } as typeof ENTRY & { resume: 'resume' | 'fresh' };
    await enqueueRouteRecord(e, deps);
    const all = await store.listThreads('0_5');
    assert.equal(all.length, 1);
    assert.equal(all[0].pwa?.resume, 'fresh', 'the createThread pwa bag stamps the entry answer');
  });

  /** Seed the woken incumbent record (t-1, running — never re-claimed by the
   *  pump) that the continuation seam returns as threadId. */
  async function seedIncumbent(fx: Fixture): Promise<void> {
    const created = await store.createThread('0_5', {
      title: pwaLanes.laneTurnTitle('rq-0'),
      goal: 'original request',
      workdir: join(fx.paHomeDir, 'topic-brains', '0_5'),
      voiceTaskIds: ['vi-0000000000aa'],
    });
    assert.ok(created.ok, `incumbent createThread: ${JSON.stringify(created)}`);
  }

  function stubMark(calls: Array<{ taskIds: readonly string[]; resource: string }>): void {
    _setLaneLedgerSyncMarkForTest((taskIds, resource) => {
      calls.push({ taskIds, resource });
      return taskIds.length;
    });
  }

  it('PA8 (WP-1): a wake continuation accept marks the turn task rows running with the incumbent resource', async () => {
    const fx = makeFixture();
    await seedIncumbent(fx);
    const markCalls: Array<{ taskIds: readonly string[]; resource: string }> = [];
    stubMark(markCalls);
    const rec = makeRunTurnRecorder();
    const pa = makeExecPa({
      voiceInboxTaskConversationIds: (taskIds) =>
        new Map(taskIds.map((t) => [t, 'vi-0000000000c1'])),
      continueLaneConversation: async () => ({ ok: true, threadId: 't-1', mode: 'wake' }),
    });
    const deps = makePwaDeps(fx, { pa, runTurnFn: rec.runTurnFn });

    await enqueueRouteRecord({ ...ENTRY }, deps);
    await engine._waitForThreadExecutionsForTest();

    assert.equal(markCalls.length, 1, `one sync call, got ${JSON.stringify(markCalls)}`);
    assert.deepEqual(markCalls[0]!.taskIds, ['vi-0123456789ab'], 'the turn deduped task ids ride the call');
    assert.equal(markCalls[0]!.resource, 'pwa-0_5-th1', 'the incumbent record resource rides the call');
    assert.ok(
      fx.logs.some((l) => l.msg === 'wake-inject marked 1 task(s) running (pwa-0_5-th1)'),
      `the wake-inject info line, got ${JSON.stringify(fx.logs)}`,
    );
    // The spawn seam stays idle: a continuation never dispatches a fresh job.
    assert.equal(rec.jobs.length, 0, 'a wake continuation never spawns a fresh dispatch');
  });

  it('PA9 (WP-1): an append continuation accept marks the same way (both modes run inside the incumbent)', async () => {
    const fx = makeFixture();
    await seedIncumbent(fx);
    const markCalls: Array<{ taskIds: readonly string[]; resource: string }> = [];
    stubMark(markCalls);
    const pa = makeExecPa({
      voiceInboxTaskConversationIds: (taskIds) =>
        new Map(taskIds.map((t) => [t, 'vi-0000000000c1'])),
      continueLaneConversation: async () => ({ ok: true, threadId: 't-1', mode: 'append' }),
    });
    const deps = makePwaDeps(fx, { pa });

    await enqueueRouteRecord({ ...ENTRY }, deps);
    await engine._waitForThreadExecutionsForTest();

    assert.equal(markCalls.length, 1, `one sync call for append, got ${JSON.stringify(markCalls)}`);
    assert.deepEqual(markCalls[0]!.taskIds, ['vi-0123456789ab']);
    assert.equal(markCalls[0]!.resource, 'pwa-0_5-th1');
  });

  it('PA10 (WP-1): the spawn path (no continuation) never calls the running stamp', async () => {
    const fx = makeFixture();
    const markCalls: Array<{ taskIds: readonly string[]; resource: string }> = [];
    stubMark(markCalls);
    const rec = makeRunTurnRecorder();
    const pa = makeExecPa({
      voiceInboxTaskConversationIds: (taskIds) =>
        new Map(taskIds.map((t) => [t, 'vi-0000000000c1'])),
      // The decider declines: cont === undefined → today's createThread path.
      continueLaneConversation: async () => undefined,
    });
    const deps = makePwaDeps(fx, { pa, runTurnFn: rec.runTurnFn });

    await enqueueRouteRecord({ ...ENTRY }, deps);
    await engine._waitForThreadExecutionsForTest();

    assert.equal(markCalls.length, 0, `no sync call on the spawn path, got ${JSON.stringify(markCalls)}`);
    assert.equal(rec.jobs.length, 1, 'the spawn path still dispatches exactly once');
  });

  // --- WP-D unified-lean-resumes: lean_text continuation ----------------------

  it('PA17 (WP-D unified-lean-resumes): a continued turn passes lean_text, not the full template', async () => {
    const fx = makeFixture();
    await seedIncumbent(fx);
    const markCalls: Array<{ taskIds: readonly string[]; resource: string }> = [];
    stubMark(markCalls);
    const rec = makeRunTurnRecorder();
    const captured: Array<{ text: string }> = [];
    const pa = makeExecPa({
      voiceInboxTaskConversationIds: (taskIds) =>
        new Map(taskIds.map((t) => [t, 'vi-0000000000c1'])),
      continueLaneConversation: async (args) => {
        captured.push({ text: args.text });
        return { ok: true, threadId: 't-1', mode: 'wake' };
      },
    });
    const deps = makePwaDeps(fx, { pa, runTurnFn: rec.runTurnFn });

    const entry = { ...ENTRY, text: 'FULL', lean_text: 'LEAN' };
    await enqueueRouteRecord(entry, deps);
    await engine._waitForThreadExecutionsForTest();

    assert.equal(captured.length, 1, `one continuation call, got ${JSON.stringify(captured)}`);
    assert.equal(captured[0]!.text, 'LEAN', `the continuation text is lean, got ${JSON.stringify(captured)}`);
  });

  it('PA18 (WP-D unified-lean-resumes): without lean_text the full template rides the continuation', async () => {
    const fx = makeFixture();
    await seedIncumbent(fx);
    const markCalls: Array<{ taskIds: readonly string[]; resource: string }> = [];
    stubMark(markCalls);
    const rec = makeRunTurnRecorder();
    const captured: Array<{ text: string }> = [];
    const pa = makeExecPa({
      voiceInboxTaskConversationIds: (taskIds) =>
        new Map(taskIds.map((t) => [t, 'vi-0000000000c1'])),
      continueLaneConversation: async (args) => {
        captured.push({ text: args.text });
        return { ok: true, threadId: 't-1', mode: 'wake' };
      },
    });
    const deps = makePwaDeps(fx, { pa, runTurnFn: rec.runTurnFn });

    const entry = { ...ENTRY, text: 'FULL' };
    await enqueueRouteRecord(entry, deps);
    await engine._waitForThreadExecutionsForTest();

    assert.equal(captured.length, 1, `one continuation call, got ${JSON.stringify(captured)}`);
    assert.equal(captured[0]!.text, 'FULL', `the continuation text is the full template, got ${JSON.stringify(captured)}`);
  });

  it('PA19 (WP-D unified-lean-resumes): the spawn path stamps goal from text, not lean_text', async () => {
    const fx = makeFixture();
    const rec = makeRunTurnRecorder();
    const pa = makeExecPa({
      voiceInboxTaskConversationIds: (taskIds) =>
        new Map(taskIds.map((t) => [t, 'vi-0000000000c1'])),
      // The decider declines: cont === undefined → today's createThread path.
      continueLaneConversation: async () => undefined,
    });
    const deps = makePwaDeps(fx, { pa, runTurnFn: rec.runTurnFn });

    const entry = { ...ENTRY, text: 'FULL', lean_text: 'LEAN' };
    await enqueueRouteRecord(entry, deps);
    await engine._waitForThreadExecutionsForTest();

    const all = await store.listThreads('0_5');
    assert.equal(all.length, 1, `one record created, got ${JSON.stringify(all)}`);
    assert.equal(all[0]!.goal, 'FULL', `the spawned record goal is the full template, got ${all[0]!.goal}`);
    assert.equal(rec.jobs.length, 1, 'the spawn path still dispatches exactly once');
  });

  // --- WP-D unified-lean-resumes: claim-time continuation wakes with leanGoal ---

  it('PA20 (WP-D G6.4a: claim-time continuation wakes with leanGoal, not the full template)', async () => {
    const fx = makeFixture();
    const rec = makeRunTurnRecorder();
    const captured: Array<{ text: string }> = [];
    const pa = makeExecPa({
      voiceInboxTaskConversationIds: (taskIds) =>
        new Map(taskIds.map((t) => [t, 'vi-0000000000c1'])),
      steerPrefixFor: entries.steerPrefixFor,
      continueLaneConversation: async (args) => {
        captured.push({ text: args.text });
        return { ok: true, threadId: 't-1', mode: 'wake' };
      },
    });
    const deps = makePwaDeps(fx, {
      pa,
      runTurnFn: rec.runTurnFn,
    });

    // A queued steer record carrying leanGoal — the claim-time gate must wake
    // the incumbent with leanGoal, not the prefix-stripped goal.
    await store.createThread('0_5', {
      title: pwaLanes.laneTurnTitle('rq-1'),
      goal: `${entries.STEER_PREFIX_QUEUE}FULL`,
      workdir: join(fx.paHomeDir, 'topic-brains', '0_5'),
      voiceTaskIds: ['vi-0123456789ab'],
      conversationId: 'vi-0000000000c1',
      startQueued: true,
      pwa: { qId: 'rq-1', steer: 'queue', leanGoal: 'LEAN' },
    });
    await pumpPwaThreads('0_5', deps);
    await engine._waitForThreadExecutionsForTest();

    // The claim arm called the decider ONCE with leanGoal.
    assert.equal(captured.length, 1, `one continuation call, got ${JSON.stringify(captured)}`);
    assert.equal(captured[0]!.text, 'LEAN', `the claim-time continuation text is lean, got ${captured[0]!.text}`);
    // The claimed record was cancelled, not fired.
    assert.equal(rec.jobs.length, 0, 'the claimed record was cancelled, not fired');
    const after = await store.getThread('0_5', 't-1');
    assert.equal(after?.status, 'cancelled', `the record is cancelled, got ${after?.status}`);
  });

  it('PA21 (WP-D G6.4b: claim-time continuation without leanGoal wakes with the prefix-stripped goal)', async () => {
    const fx = makeFixture();
    const rec = makeRunTurnRecorder();
    const captured: Array<{ text: string }> = [];
    const pa = makeExecPa({
      voiceInboxTaskConversationIds: (taskIds) =>
        new Map(taskIds.map((t) => [t, 'vi-0000000000c1'])),
      steerPrefixFor: entries.steerPrefixFor,
      continueLaneConversation: async (args) => {
        captured.push({ text: args.text });
        return { ok: true, threadId: 't-1', mode: 'wake' };
      },
    });
    const deps = makePwaDeps(fx, {
      pa,
      runTurnFn: rec.runTurnFn,
    });

    await store.createThread('0_5', {
      title: pwaLanes.laneTurnTitle('rq-1'),
      goal: `${entries.STEER_PREFIX_QUEUE}FULL`,
      workdir: join(fx.paHomeDir, 'topic-brains', '0_5'),
      voiceTaskIds: ['vi-0123456789ab'],
      conversationId: 'vi-0000000000c1',
      startQueued: true,
      pwa: { qId: 'rq-1', steer: 'queue' },
    });
    await pumpPwaThreads('0_5', deps);
    await engine._waitForThreadExecutionsForTest();

    assert.equal(captured.length, 1, `one continuation call, got ${JSON.stringify(captured)}`);
    assert.equal(captured[0]!.text, 'FULL', `the claim-time continuation text is the stripped goal, got ${captured[0]!.text}`);
    assert.equal(rec.jobs.length, 0, 'the claimed record was cancelled, not fired');
    const after = await store.getThread('0_5', 't-1');
    assert.equal(after?.status, 'cancelled', `the record is cancelled, got ${after?.status}`);
  });

  // --- deep-recheck-2 (2026-10-22): lean payload vs records that changed ---

  it('PA22 (deep-recheck-2 F1): a serial batch fold drops leanGoal — the claim wake carries every folded turn', async () => {
    const fx = makeFixture();
    const rec = makeRunTurnRecorder();
    const captured: Array<{ text: string }> = [];
    const pa = makeExecPa({
      voiceInboxTaskConversationIds: (taskIds) =>
        new Map(taskIds.map((t) => [t, 'vi-0000000000c1'])),
      steerPrefixFor: entries.steerPrefixFor,
      continueLaneConversation: async (args) => {
        captured.push({ text: args.text });
        return { ok: true, threadId: 't-9', mode: 'wake' };
      },
    });
    const deps = makePwaDeps(fx, { pa, runTurnFn: rec.runTurnFn });

    // The lowest-n record is a queued steer carrying ITS OWN lean payload; a
    // second queued record of the same conversation folds into it at claim.
    await store.createThread('0_5', {
      title: pwaLanes.laneTurnTitle('rq-1'),
      goal: `${entries.STEER_PREFIX_QUEUE}FIRST-TURN`,
      workdir: join(fx.paHomeDir, 'topic-brains', '0_5'),
      voiceTaskIds: ['vi-0000000000a1'],
      conversationId: 'vi-0000000000c1',
      startQueued: true,
      pwa: { qId: 'rq-1', steer: 'queue', leanGoal: 'LEAN-FIRST-ONLY' },
    });
    await store.createThread('0_5', {
      title: pwaLanes.laneTurnTitle('rq-2'),
      goal: 'SECOND-TURN',
      workdir: join(fx.paHomeDir, 'topic-brains', '0_5'),
      voiceTaskIds: ['vi-0000000000a2'],
      conversationId: 'vi-0000000000c1',
      startQueued: true,
    });
    await pumpPwaThreads('0_5', deps);
    await engine._waitForThreadExecutionsForTest();

    assert.equal((await store.getThread('0_5', 't-2'))?.lastError, 'folded into t-1', 'the second turn folded into the first');
    assert.equal(captured.length, 1, `one claim-time continuation call, got ${JSON.stringify(captured)}`);
    assert.notEqual(captured[0]!.text, 'LEAN-FIRST-ONLY', 'a stale one-turn lean would drop the folded turn');
    assert.ok(captured[0]!.text.includes('SECOND-TURN'), `the wake carries the folded turn, got ${captured[0]!.text}`);
    assert.ok(captured[0]!.text.includes('FIRST-TURN'), `the wake carries the first turn, got ${captured[0]!.text}`);
  });

  it('PA23 (deep-recheck-2 F4): a continued record holding pending input is never re-continued at claim', async () => {
    const fx = makeFixture();
    const rec = makeRunTurnRecorder();
    const captured: Array<{ text: string }> = [];
    const pa = makeExecPa({
      voiceInboxTaskConversationIds: (taskIds) =>
        new Map(taskIds.map((t) => [t, 'vi-0000000000c1'])),
      steerPrefixFor: entries.steerPrefixFor,
      continueLaneConversation: async (args) => {
        captured.push({ text: args.text });
        return { ok: true, threadId: 't-9', mode: 'wake' };
      },
    });
    const deps = makePwaDeps(fx, { pa, runTurnFn: rec.runTurnFn });

    // A record born as a queued steer (pwa.steer 'queue' survives a wake's pwa
    // spread) that a conversation wake re-queued with the NEW turn as input.
    const created = await store.createThread('0_5', {
      title: pwaLanes.laneTurnTitle('rq-1'),
      goal: `${entries.STEER_PREFIX_QUEUE}OLD-TURN`,
      workdir: join(fx.paHomeDir, 'topic-brains', '0_5'),
      voiceTaskIds: ['vi-0000000000a3'],
      conversationId: 'vi-0000000000c1',
      startQueued: true,
      pwa: { qId: 'rq-1', steer: 'queue', leanGoal: 'LEAN-OLD-TURN' },
    });
    assert.ok(created.ok);
    const queued = await store.queueThreadInput('0_5', 't-1', 'NEW-TURN');
    assert.ok(queued.ok);
    await pumpPwaThreads('0_5', deps);
    await engine._waitForThreadExecutionsForTest();

    assert.equal(captured.length, 0, `the claim gate must not re-continue a continued record, got ${JSON.stringify(captured)}`);
    assert.equal(rec.jobs.length, 1, 'the continued record fires its pending turn');
    assert.notEqual((await store.getThread('0_5', 't-1'))?.status, 'cancelled', 'the new turn is never cancelled away');
  });

  it('PA24 (deep-recheck-2 F2): a lean_text over the lane input band rides the continuation as the full text', async () => {
    const fx = makeFixture();
    await seedIncumbent(fx);
    const markCalls: Array<{ taskIds: readonly string[]; resource: string }> = [];
    stubMark(markCalls);
    const rec = makeRunTurnRecorder();
    const captured: Array<{ text: string }> = [];
    const pa = makeExecPa({
      voiceInboxTaskConversationIds: (taskIds) =>
        new Map(taskIds.map((t) => [t, 'vi-0000000000c1'])),
      continueLaneConversation: async (args) => {
        captured.push({ text: args.text });
        return { ok: true, threadId: 't-1', mode: 'wake' };
      },
    });
    const deps = makePwaDeps(fx, { pa, runTurnFn: rec.runTurnFn });

    const entry = { ...ENTRY, text: 'FULL', lean_text: `LEAN ${'x'.repeat(4100)}` };
    await enqueueRouteRecord(entry, deps);
    await engine._waitForThreadExecutionsForTest();

    assert.equal(captured.length, 1, `one continuation call, got ${captured.length}`);
    assert.equal(captured[0]!.text, 'FULL', 'an over-band lean would be refused by the lane store and spawn fresh');
    assert.equal(pwaLeanText({ lean_text: 'x'.repeat(4000) })?.length, 4000, 'the band edge is inclusive');
  });

  // --- WP-D (answer-completeness 2026-10-30): resume-on-close at settle ------
  // A record that settles done NEVER closes its still-open ledger tasks with
  // the reply. onDone selects the resumable rows (non-terminal minus
  // awaiting_input minus live tracked runs) and arms pa-core's close-resume:
  // ONE bound nudge queued into pendingInput (the executor core drains it as a
  // resumed turn carrying the captured session), one task_telemetry.py
  // progress post per resumed task; on the spent bound ('exhausted') a
  // task_input.py choice ask per task. The WP-4 completion arm
  // (task_complete.py with a first-sentence --short) is RETIRED.

  interface SpawnCall {
    cmd: string;
    args: string[];
    opts: { cwd?: string; env?: NodeJS.ProcessEnv; windowsHide?: boolean };
  }

  /** A spawn recorder: captures every call, answers exit 0 without running a
   *  real subprocess (EventEmitter carrying a stderr stream). */
  function stubSpawn(calls: SpawnCall[]): void {
    _setPwaThreadAdapterSpawnForTest(((cmd: string, args: readonly string[], opts: SpawnCall['opts']) => {
      calls.push({ cmd, args: [...args], opts });
      const fake = new EventEmitter() as ChildProcess;
      (fake as unknown as { stderr: EventEmitter | null }).stderr = new EventEmitter();
      queueMicrotask(() => fake.emit('close', 0));
      return fake;
    }) as unknown as typeof import('node:child_process').spawn);
  }

  /** Seed the arm's record IN the store (queueCloseResumeInput loads it under
   *  the key lock) and return the stored record. */
  async function armSeedRecord(fx: Fixture, voiceTaskIds: string[], over: Record<string, unknown> = {}) {
    const created = await store.createThread('0_5', {
      title: 'Lane turn rq-9',
      goal: 'g',
      workdir: join(fx.paHomeDir, 'topic-brains', '0_5'),
      voiceTaskIds,
    });
    assert.ok(created.ok, `arm seed createThread: ${JSON.stringify(created)}`);
    if (Object.keys(over).length > 0) await store.updateThread('0_5', 't-1', over);
    const rec = await store.getThread('0_5', 't-1');
    assert.ok(rec, 'arm seed record exists');
    return rec!;
  }

  /** The arm's script-path expectation (the same repo-root resolution the
   *  adapter module itself uses). */
  function scriptPath(name: string): string {
    const repoRoot = repoRootFromModule(new URL('../pwa-thread-adapter.js', import.meta.url).href);
    return join(repoRoot, 'projects', 'voice-inbox', 'scripts', name);
  }

  function assertEnvScrubbed(call: SpawnCall): void {
    assert.equal(call.opts.windowsHide, true, 'windowsHide rides the spawn');
    const env = call.opts.env ?? {};
    for (const k of Object.keys(env)) {
      assert.ok(
        !k.startsWith('PA_WORKER_') && !k.startsWith('PA_ROUTING_'),
        `the child env must not carry ${k}`,
      );
    }
    // Windows PowerShell carries the path variable as `Path`, not `PATH`;
    // check case-insensitively on win32. Still FAILS if no path key exists.
    const hasPathKey = process.platform === 'win32'
      ? Object.keys(env).some((k) => k.toLowerCase() === 'path')
      : 'PATH' in env;
    assert.ok(hasPathKey, 'the env is a real copy of process.env, not an empty bag');
  }

  it('PA11 (WP-D resume-on-close): onDone arms close-resume — nudge queued, record woken, progress post, never a close', async () => {
    const fx = makeFixture();
    const spawnCalls: SpawnCall[] = [];
    stubSpawn(spawnCalls);
    _setLaneLedgerSyncResumableForTest((taskIds) => [...taskIds]); // all still open
    process.env.PA_WORKER_DISPATCH_ID = 'd-fake';
    process.env.PA_WORKER_RESOURCE = 'pwa-0_0-th173';
    process.env.PA_ROUTING_DECISION = 'router';
    try {
      const rec = await armSeedRecord(fx, ['vi-0123456789ab']);
      const adapter = makePwaThreadAdapter('0_5', makePwaDeps(fx));
      await adapter.onDone(rec, {
        cleaned: 'x',
        meta: null,
        lastResult: 'Done. The calendar was updated.',
        worker: 'w',
        output: 'x',
      });
    } finally {
      delete process.env.PA_WORKER_DISPATCH_ID;
      delete process.env.PA_WORKER_RESOURCE;
      delete process.env.PA_ROUTING_DECISION;
    }

    const after = await store.getThread('0_5', 't-1');
    assert.equal(after?.closeResumes, 1, 'the resume counter is stamped once');
    assert.equal(after?.pendingInput.length, 1, `the nudge is queued as pending input, got ${JSON.stringify(after?.pendingInput)}`);
    assert.equal(
      after?.pendingInput[0],
      closeResume.buildCloseResumeNudge(['vi-0123456789ab']),
      'the nudge text is pa-core\'s, verbatim',
    );

    assert.equal(spawnCalls.length, 1, `one progress spawn, got ${JSON.stringify(spawnCalls)}`);
    const call = spawnCalls[0]!;
    assert.equal(call.cmd, resolvePythonCommand());
    assert.deepEqual(
      call.args,
      [
        scriptPath('task_telemetry.py'),
        '--event',
        'task.progress',
        '--task',
        'vi-0123456789ab',
        '--step',
        closeResume.CLOSE_RESUME_PROGRESS_NOTE,
      ],
      'argv is exactly script --event task.progress --task id --step note',
    );
    assertEnvScrubbed(call);
    assert.equal(
      spawnCalls.some((c) => c.args.some((a) => typeof a === 'string' && a.endsWith('task_complete.py'))),
      false,
      'the worker\'s last text is never written as a close',
    );
    // WP-A verifier context: an outcome that is neither 'queued' nor
    // 'exhausted' must not act — here 'queued' acted exactly once.
    assert.ok(
      fx.logs.some((l) => l.level === 'info' && l.msg.includes('resume-on-close') && JSON.stringify(l.ctx ?? {}).includes('queued')),
      `the arm outcome line, got ${JSON.stringify(fx.logs)}`,
    );
  });

  it('PA11b (WP-D; re-anchored 2026-11-18 for pa’s committed auto-rescue wave): a spent bound queues the ONE auto-rescue note (outcome auto-rescued), posts progress, and never asks the operator', async () => {
    // Re-anchor note: this pin asserted the PRE-auto-rescue shape (pendingInput
    // 0 + one task_input.py ask per resumable task). pa's armCloseResume
    // (committed at HEAD; auto-rescue wave 2026-11-13) queues ONE bounded
    // AUTO_RESCUE note when the nudge bound is spent — outcome 'auto-rescued'
    // — posts a progress note per open task, and the operator ask fires only
    // when the rescue is NOT queued. This pin was red at HEAD before this
    // wave touched the file (pre-existing foreign staleness, re-anchored by
    // WP-5 because the file is its gate).
    const fx = makeFixture();
    const spawnCalls: SpawnCall[] = [];
    stubSpawn(spawnCalls);
    _setLaneLedgerSyncResumableForTest((taskIds) => [...taskIds]);
    process.env.PA_WORKER_DISPATCH_ID = 'd-fake';
    process.env.PA_WORKER_RESOURCE = 'pwa-0_0-th173';
    try {
      const rec = await armSeedRecord(fx, ['vi-0123456789ab', 'vi-0123456789ad'], { closeResumes: 1 });
      const adapter = makePwaThreadAdapter('0_5', makePwaDeps(fx));
      await adapter.onDone(rec, {
        cleaned: 'x',
        meta: null,
        lastResult: 'x',
        worker: 'w',
        output: 'x',
      });
    } finally {
      delete process.env.PA_WORKER_DISPATCH_ID;
      delete process.env.PA_WORKER_RESOURCE;
    }

    const after = await store.getThread('0_5', 't-1');
    assert.equal(after?.closeResumes, 1, 'the nudge bound stays at MAX');
    assert.equal(after?.pendingInput.length, 1, `the ONE auto-rescue note is queued once the nudge bound is spent, got ${JSON.stringify(after?.pendingInput)}`);
    assert.equal(after?.pendingInput[0], closeResume.AUTO_RESCUE_NOTE, 'the queued input is pa’s auto-rescue note, verbatim');
    assert.equal(after?.autoRescues, 1, 'the rescue counter is stamped once');
    // 'auto-rescued' posts one progress note per open task...
    assert.equal(spawnCalls.length, 2, `one progress spawn per resumable task, got ${JSON.stringify(spawnCalls)}`);
    for (const call of spawnCalls) {
      assert.deepEqual(
        [call.args[1], call.args[2], call.args[3], call.args[5], call.args[6]],
        ['--event', 'task.progress', '--task', '--step', closeResume.CLOSE_RESUME_PROGRESS_NOTE],
        `progress argv for ${call.args[4]} is exactly script --event task.progress --task id --step note`,
      );
      assertEnvScrubbed(call);
    }
    assert.deepEqual(
      spawnCalls.map((c) => c.args[4]),
      ['vi-0123456789ab', 'vi-0123456789ad'],
      'one progress post per resumable task, in selection order',
    );
    // ...and never the operator ask (the exhausted arm owns that).
    assert.equal(
      spawnCalls.some((c) => c.args[0].endsWith('task_input.py')),
      false,
      'the auto-rescued arm asks nothing',
    );
  });

  it('PA11c (WP-D): a live tracked run owns its task — the arm excludes it', async () => {
    const fx = makeFixture();
    const spawnCalls: SpawnCall[] = [];
    stubSpawn(spawnCalls);
    _setLaneLedgerSyncResumableForTest((taskIds) => [...taskIds]);
    _setPwaThreadAdapterLiveTrackedForTest(async () => new Set<string>(['vi-0123456789ad']));

    const rec = await armSeedRecord(fx, ['vi-0123456789ab', 'vi-0123456789ad']);
    const adapter = makePwaThreadAdapter('0_5', makePwaDeps(fx));
    await adapter.onDone(rec, {
      cleaned: 'x',
      meta: null,
      lastResult: 'x',
      worker: 'w',
      output: 'x',
    });

    const after = await store.getThread('0_5', 't-1');
    assert.equal(
      after?.pendingInput[0],
      closeResume.buildCloseResumeNudge(['vi-0123456789ab']),
      'only the untracked task is nudged — a tracked run owns its own turn',
    );
    assert.equal(spawnCalls.length, 1, `one progress post, got ${JSON.stringify(spawnCalls)}`);
    assert.equal(spawnCalls[0]!.args[4], 'vi-0123456789ab', 'the progress post names only the untracked task');
  });

  it('PA12 (WP-D): a record whose tasks are all already terminal spawns NOTHING and queues nothing', async () => {
    const fx = makeFixture();
    const spawnCalls: SpawnCall[] = [];
    stubSpawn(spawnCalls);
    _setLaneLedgerSyncSelectForTest(() => []); // the selection found nothing open

    const rec = await armSeedRecord(fx, ['vi-0123456789ab']);
    const adapter = makePwaThreadAdapter('0_5', makePwaDeps(fx));
    await adapter.onDone(rec, {
      cleaned: 'x',
      meta: null,
      lastResult: 'Done.',
      worker: 'w',
      output: 'x',
    });

    assert.equal(spawnCalls.length, 0, `no arm spawn when the selection is empty, got ${JSON.stringify(spawnCalls)}`);
    const after = await store.getThread('0_5', 't-1');
    assert.equal(after?.pendingInput.length ?? 0, 0, 'no nudge queued');
    assert.equal(after?.closeResumes, undefined, 'the counter never moved');
  });

  it('PA13 (WP-4): onFailed marks the record\'s open tasks failed through the sync gate with the executor reason', async () => {
    const fx = makeFixture();
    const spawnCalls: SpawnCall[] = [];
    stubSpawn(spawnCalls);
    const failedCalls: Array<{ taskIds: readonly string[]; reason: string }> = [];
    _setLaneLedgerSyncMarkFailedForTest((taskIds, reason) => {
      failedCalls.push({ taskIds, reason });
      return taskIds.length;
    });
    // If onFailed ever grew a selection call it must not hit a real ledger.
    _setLaneLedgerSyncSelectForTest(() => []);

    const adapter = makePwaThreadAdapter('0_5', makePwaDeps(fx));
    const rec = await armSeedRecord(fx, ['vi-0123456789ab', 'vi-0123456789ad']);
    await adapter.onFailed(rec, {
      reason: 'boom',
      worker: 'w',
    });

    assert.equal(failedCalls.length, 1, `one gate call, got ${JSON.stringify(failedCalls)}`);
    assert.deepEqual(failedCalls[0]!.taskIds, ['vi-0123456789ab', 'vi-0123456789ad']);
    assert.equal(failedCalls[0]!.reason, 'boom');
    assert.equal(spawnCalls.length, 0, 'the failed arm never spawns task_complete.py');
    assert.ok(
      fx.logs.some((l) => l.msg === 'completion arm marked 2 task(s) failed (pwa-0_5-th1)'),
      `the arm info line, got ${JSON.stringify(fx.logs)}`,
    );
  });

  // --- answered-while-parked settle seam (2026-12-01) --------------------------
  // The FIRST thing onDone/onFailed does is hand the record to
  // `d.settleFollowups({ key, rec })` (follow-ups v2: a waiting message the
  // finished reply answered leaves the record before the executor decides
  // whether its queued input becomes the next turn). The order proof rides
  // each arm's own next step: onDone's PA_META harvest starts at
  // `laneDeps.pa.parsePaMeta`, onFailed's at the mark-failed gate — neither
  // may have run when settleFollowups sees the record.

  it('PA15a: onDone hands the record to settleFollowups FIRST — { key, rec }, before the PA_META harvest', async () => {
    const fx = makeFixture();
    const metaCalls: string[] = [];
    const settleCalls: Array<{ key: string; recId: string; metaCallsAtSettle: number }> = [];
    const adapter = makePwaThreadAdapter('0_5', {
      ...makePwaDeps(fx, {
        pa: makeExecPa({
          parsePaMeta: (output: string) => {
            metaCalls.push(output);
            return { cleaned: output, meta: null };
          },
        }),
      }),
      settleFollowups: async (input) => {
        settleCalls.push({ key: input.key, recId: input.rec.id, metaCallsAtSettle: metaCalls.length });
      },
    });
    const rec = await armSeedRecord(fx, ['vi-0123456789ab']);
    await adapter.onDone(rec, { cleaned: 'ok', meta: undefined, lastResult: 'ok', worker: 'w', output: 'ok' });

    assert.deepEqual(
      settleCalls,
      [{ key: '0_5', recId: 't-1', metaCallsAtSettle: 0 }],
      'exactly one settle call with { key, rec }, BEFORE the harvest (parsePaMeta not yet called)',
    );
    assert.equal(metaCalls.length, 1, 'the PA_META harvest still ran after the settle');
  });

  it('PA15b: onFailed hands the record to settleFollowups FIRST — { key, rec }, before the mark-failed gate', async () => {
    const fx = makeFixture();
    const failedCalls: Array<{ taskIds: readonly string[]; reason: string }> = [];
    _setLaneLedgerSyncMarkFailedForTest((taskIds, reason) => {
      failedCalls.push({ taskIds, reason });
      return taskIds.length;
    });
    const settleCalls: Array<{ key: string; recId: string; failedCallsAtSettle: number }> = [];
    const adapter = makePwaThreadAdapter('0_5', {
      ...makePwaDeps(fx),
      settleFollowups: async (input) => {
        settleCalls.push({ key: input.key, recId: input.rec.id, failedCallsAtSettle: failedCalls.length });
      },
    });
    const rec = await armSeedRecord(fx, ['vi-0123456789ab']);
    await adapter.onFailed(rec, { reason: 'boom', worker: 'w' });

    assert.deepEqual(
      settleCalls,
      [{ key: '0_5', recId: 't-1', failedCallsAtSettle: 0 }],
      'exactly one settle call with { key, rec }, BEFORE the mark-failed gate',
    );
    assert.equal(failedCalls.length, 1, 'the mark-failed gate still ran after the settle');
  });

  it('PA15c: a rejecting settleFollowups stops nothing — both arms run to completion, warn only', async () => {
    const fx = makeFixture();
    const metaCalls: string[] = [];
    const failedCalls: Array<{ taskIds: readonly string[]; reason: string }> = [];
    _setLaneLedgerSyncMarkFailedForTest((taskIds, reason) => {
      failedCalls.push({ taskIds, reason });
      return taskIds.length;
    });
    const boom = async (): Promise<void> => {
      throw new Error('settle boom');
    };
    const doneAdapter = makePwaThreadAdapter('0_5', {
      ...makePwaDeps(fx, {
        pa: makeExecPa({
          parsePaMeta: (output: string) => {
            metaCalls.push(output);
            return { cleaned: output, meta: null };
          },
        }),
      }),
      settleFollowups: boom,
    });
    const rec = await armSeedRecord(fx, ['vi-0123456789ab']);
    await doneAdapter.onDone(rec, { cleaned: 'ok', meta: undefined, lastResult: 'ok', worker: 'w', output: 'ok' });
    assert.equal(metaCalls.length, 1, 'onDone ran past the rejection');
    assert.ok(
      fx.logs.some((l) => l.level === 'warn' && l.msg.startsWith('follow-up settle failed for pwa-0_5-th1')),
      `a warn line for the failed settle, got ${JSON.stringify(fx.logs)}`,
    );

    const failAdapter = makePwaThreadAdapter('0_5', {
      ...makePwaDeps(fx),
      settleFollowups: boom,
    });
    const rec2 = await armSeedRecord(fx, ['vi-0123456789ad']);
    await failAdapter.onFailed(rec2, { reason: 'boom', worker: 'w' });
    assert.equal(failedCalls.length, 1, 'onFailed ran past the rejection');
  });

  // --- AI-460 (backlog-clear WP3) ----------------------------------------------

  // H1.2 — the adapter's captureSession arm. A10: this arm is FAIL-OPEN, and
  // that is the LIVE INTERMITTENCY SUSPECT for "a completed claude lane
  // dispatch lands no result.sessionId": when the vi server runs against a
  // pa/dist older than the captureLaneSession seam (stale pa/dist after a pa
  // deploy, the documented loop code-age trap), `laneDeps.pa.captureLaneSession`
  // is absent and the arm silently returns undefined, so the executor writes no
  // `session` and the next follow-up spawns fresh instead of resuming. The test
  // pins that shape on purpose so the mechanism stays visible in-suite: if the
  // fail-open is ever made loud, this test must change with it.
  it('PA14 (AI-460 H1.2): captureSession passes through to pa.captureLaneSession when present; absent seam => undefined (A10 fail-open, the intermittency suspect)', async () => {
    const fx = makeFixture();
    const result = { success: true, output: 'ok', exitCode: 0, sessionId: 'sid-ai460' };
    const stubSession = { session_id: 'sid-ai460', worker: 'claude', started_at: '2026-10-16T00:00:00.000Z' };
    const seen: unknown[][] = [];
    const withSeam = makePwaThreadAdapter(
      '0_5',
      makePwaDeps(fx, {
        pa: makeExecPa({
          captureLaneSession: (async (...a: unknown[]) => {
            seen.push(a);
            return stubSession;
          }) as unknown as LaneExecutorPa['captureLaneSession'],
        }),
      }),
    );
    assert.deepEqual(await withSeam.captureSession('claude', result as never, 'pwa-0_5-th1'), stubSession);
    assert.deepEqual(seen, [['claude', result, 'pwa-0_5-th1']], 'worker, the whole result and the resource pass through unchanged');

    // A10: the surface member is absent => silent undefined, no log, no throw.
    const bare = makePwaThreadAdapter('0_5', makePwaDeps(fx, { pa: makeExecPa({ captureLaneSession: undefined }) }));
    assert.equal(await bare.captureSession('claude', result as never, 'pwa-0_5-th1'), undefined);
    assert.equal(fx.logs.length, 0, `the fail-open is SILENT today (no warn/error line), got ${JSON.stringify(fx.logs)}`);
  });

  it('PA14b (AI-460 H1.2): adapter over the REAL pa captureLaneSession lands the claude result.sessionId (producer->consumer seam)', async () => {
    const fx = makeFixture();
    const adapter = makePwaThreadAdapter(
      '0_5',
      makePwaDeps(fx, { pa: makeExecPa({ captureLaneSession: sessionResume.captureLaneSession }) }),
    );
    const got = await adapter.captureSession(
      'claude',
      { success: true, output: 'ok', exitCode: 0, sessionId: 'sid-real-claude' } as never,
      'pwa-0_5-th1',
    );
    assert.ok(got, 'a successful claude result with a sessionId must capture a session');
    assert.equal(got!.session_id, 'sid-real-claude');
    assert.equal(got!.worker, 'claude');
  });

  // H2 — "a CLI failure after task_complete.py closed the ledger task must not
  // strand a done task on a failed record without an operator-visible page".
  // WP-D doctrine: the close is the WORKER's own task_complete.py inside the
  // turn (the adapter's completion arm is retired), so the seed closes the row
  // through the transition gate directly; onDone then finds nothing resumable
  // and arms nothing. REAL ledger (temp file via the lane-ledger-sync path
  // seam); a spawn guard proves the adapter never spawns a close.
  describe('AI-460 H2: failure after the worker already closed the ledger task', () => {
    const TENANT = tenantIdForTelegramUser(111);

    function seedAndArm(): { db: ReturnType<typeof openLedger>; taskId: string; spawned: string[] } {
      const dbPath = join(DIR, 'ledger.sqlite');
      const db = openLedger(dbPath);
      upsertTenant(db, { telegramUserId: 111, telegramChatId: -100111, displayName: 'Tenant A' });
      _setLaneLedgerSyncLedgerPathForTest(dbPath);
      // Real select/mark-failed implementations (the harness default stubs
      // answer empty; undo them for this block).
      _setLaneLedgerSyncSelectForTest(undefined);
      _setLaneLedgerSyncMarkFailedForTest(undefined);
      const taskId = createTask(db, TENANT, { source: 'text', requestText: 'h2 request' }).task_id;
      transitionTask(db, TENANT, taskId, 'routed', { eventKind: 'task.routed' });
      transitionTask(db, TENANT, taskId, 'running', { eventKind: 'task.progress' });
      // What the worker's own task_complete.py does on success: one done
      // transition + event. The adapter's onDone must never add a second one.
      transitionTask(db, TENANT, taskId, 'done', { eventKind: 'task.completed' });
      const spawned: string[] = [];
      _setPwaThreadAdapterSpawnForTest(((_cmd: string, args: readonly string[]) => {
        spawned.push(args.join(' '));
        const fake = new EventEmitter() as ChildProcess;
        (fake as unknown as { stderr: EventEmitter | null }).stderr = new EventEmitter();
        queueMicrotask(() => fake.emit('close', 0));
        return fake;
      }) as unknown as typeof import('node:child_process').spawn);
      return { db, taskId, spawned };
    }

    it('H2a: the settle arm arms nothing over a closed row, and the failure arm leaves it untouched (terminal rows refuse; no task.failed event)', async () => {
      const fx = makeFixture();
      const { db, taskId, spawned } = seedAndArm();
      try {
        const adapter = makePwaThreadAdapter('0_5', makePwaDeps(fx));
        const rec = await armSeedRecord(fx, [taskId]);
        const eventsBefore = listEvents(db, TENANT, taskId).map((e) => e.kind);
        await adapter.onDone(rec, { cleaned: 'x', meta: null, lastResult: 'Done. All set.', worker: 'w', output: 'x' });
        assert.equal(spawned.length, 0, 'the settle arm spawns nothing over an already-closed row');
        assert.equal(getTask(db, TENANT, taskId)!.state, 'done');
        const recAfter = await store.getThread('0_5', rec.id);
        assert.equal(recAfter?.pendingInput.length ?? 0, 0, 'no nudge over a closed row');

        // The CLI then fails on the same record (e.g. a post-close exit).
        await adapter.onFailed(rec, { reason: 'cli exited 1 after completion', worker: 'w' });

        assert.equal(getTask(db, TENANT, taskId)!.state, 'done', 'a done task is NOT dragged to failed');
        assert.deepEqual(
          listEvents(db, TENANT, taskId).map((e) => e.kind),
          eventsBefore,
          'no event is appended to the closed task by the failure arm',
        );
      } finally {
        db.close();
      }
    });

    it('H2b: an operator-visible failure surface exists for the record (task.failed event or error-level log/page)', async () => {
      const fx = makeFixture();
      const { db, taskId } = seedAndArm();
      try {
        const adapter = makePwaThreadAdapter('0_5', makePwaDeps(fx));
        const rec = await armSeedRecord(fx, [taskId]);
        await adapter.onDone(rec, { cleaned: 'x', meta: null, lastResult: 'Done. All set.', worker: 'w', output: 'x' });
        await adapter.onFailed(rec, { reason: 'cli exited 1 after completion', worker: 'w' });

        const kinds = listEvents(db, TENANT, taskId).map((e) => e.kind);
        const ledgerSurface = kinds.includes('task.failed');
        const logSurface = fx.logs.some((l) => l.level === 'error');
        assert.ok(
          ledgerSurface || logSurface,
          `no operator-visible failure surface: events=${JSON.stringify(kinds)} logs=${JSON.stringify(fx.logs.map((l) => `${l.level}:${l.msg}`))}`,
        );
      } finally {
        db.close();
      }
    });
  });

  // ---- Wake-arm batch recovery (operator design ruling 2026-10-17, AI-480) ----

  it('PA-BR1: a same-conversation inbox-lane batch pumps as ONE dispatched job covering both task ids', async () => {
    // Inbox-lane records store no conversationId (the continuation-only
    // exclusion); the claim resolver recovers the conversation from the
    // records' own voice task ids so the serial fold fires.
    const fx = makeFixture();
    const rec = makeRunTurnRecorder();
    const asked: string[][] = [];
    const deps = makePwaDeps(fx, {
      runTurnFn: rec.runTurnFn,
      pa: makeExecPa({
        voiceInboxTaskConversationIds: (ids) => {
          asked.push([...ids]);
          return new Map(ids.map((id) => [id, id === 'vi-0000000000f2' ? 'vi-conv' : 'vi-conv']));
        },
      }),
    });
    for (const [n, taskId, goal] of [
      [1, 'vi-0000000000f1', 'resume from where you stopped'],
      [2, 'vi-0000000000f2', 'and finish the account export'],
    ] as const) {
      const created = await store.createThread('0_5', {
        title: `Queued ${n}`,
        goal,
        workdir: DIR,
        voiceTaskIds: [taskId],
        startQueued: true,
      });
      assert.ok(created.ok, `seed ${n}: ${created.ok ? '' : created.reason}`);
    }
    await pumpPwaThreads('0_5', deps);
    await engine._waitForThreadExecutionsForTest();

    assert.equal(rec.jobs.length, 1, `ONE dispatched job, got ${rec.jobs.length}`);
    assert.deepEqual(
      [...rec.jobs[0].task_ids].sort(),
      ['vi-0000000000f1', 'vi-0000000000f2'],
      'the dispatched job covers BOTH queued task ids',
    );
    assert.ok(rec.jobs[0].text.includes('[Batched: 2 messages'), 'the batch header rides the turn text');
    assert.ok(rec.jobs[0].text.includes('[Queued task 1 — vi-0000000000f1]'), 'per-task blocks ride the turn text');
    const folded = await store.getThread('0_5', 't-2');
    assert.equal(folded?.status, 'cancelled');
    assert.equal(folded?.lastError, 'folded into t-1');
    assert.ok(asked.length > 0, 'the resolver was consulted at claim time');
  });

  // --- WP-5 member-tenant leak fence (2026-11-18): adapter-level pins -------

  it('PA-M1 (WP-5): a route line carrying tenant_id derives the SUFFIXED store key, workdir and resource; the bare key never appears', async () => {
    const fx = makeFixture();
    const rec = makeRunTurnRecorder();
    const laneKeyMod = await import('../../../../pa/dist/src/lib/lane-engine/lane-key.js');
    const deps = makePwaDeps(fx, {
      runTurnFn: rec.runTurnFn,
      pa: makeExecPa({
        laneStoreKeyFor: laneKeyMod.laneStoreKeyFor,
        routingKeyOfStoreKey: laneKeyMod.routingKeyOfStoreKey,
        isMemberLaneStoreKey: laneKeyMod.isMemberLaneStoreKey,
      }),
    });
    const line = {
      q_id: 'rq-m1',
      task_id: 'vi-a10000000001',
      tenant_id: 't-1700000000001', // member role fails CLOSED (no tenants row)
      chat_id: 0,
      thread_id: 0,
      text: 'member ask',
    };
    await enqueueRouteRecord(line as ExecutorRouteEntry, deps);
    await engine._waitForThreadExecutionsForTest();

    assert.equal(rec.jobs.length, 1, `one dispatched job (got ${rec.jobs.length})`);
    const job = rec.jobs[0];
    assert.equal(job.key, '0_0.t-1700000000001', 'the store key is tenant-suffixed');
    assert.equal(job.resource, 'pwa-0_0.t-1700000000001-th1', 'the resource is tenant-suffixed');
    assert.equal(job.task_ids[0], 'vi-a10000000001');
    assert.ok(job.text.includes('member ask'));
    // The suffixed workdir: the record carries HER brain dir; the operator's
    // bare dir is never created by a member turn.
    const stored = await store.getThread('0_0.t-1700000000001', 't-1');
    assert.ok(stored, 'her record lives in the SUFFIXED store file');
    assert.equal(stored!.workdir, join(fx.paHomeDir, 'topic-brains', '0_0.t-1700000000001'));
    assert.ok(!existsSync(join(fx.paHomeDir, 'topic-brains', '0_0')), 'the operator brain dir was never created');
    // Role fail-closed: the line tenant has NO tenants row in the temp
    // ledger (openLedger created it empty) — the turn went member anyway.
  });

  it('PA-M2 (WP-5): an operator route line (role operator via the ledger row) keeps the bare key byte-identical', async () => {
    const fx = makeFixture();
    const rec = makeRunTurnRecorder();
    const laneKeyMod = await import('../../../../pa/dist/src/lib/lane-engine/lane-key.js');
    // Seed the operator role so the derivation stays unsuffixed.
    const db = openLedger(join(fx.viDir, 'ledger.sqlite'));
    try {
      upsertTenant(db, { telegramUserId: 1000000000, telegramChatId: 1000000000, displayName: 'Operator' });
      db.prepare(`UPDATE tenants SET role = 'operator' WHERE tenant_id = ?`).run(tenantIdForTelegramUser(1000000000));
    } finally {
      try { db.close(); } catch { /* already closed */ }
    }
    const deps = makePwaDeps(fx, {
      runTurnFn: rec.runTurnFn,
      pa: makeExecPa({
        laneStoreKeyFor: laneKeyMod.laneStoreKeyFor,
        routingKeyOfStoreKey: laneKeyMod.routingKeyOfStoreKey,
        isMemberLaneStoreKey: laneKeyMod.isMemberLaneStoreKey,
      }),
    });
    await enqueueRouteRecord({
      q_id: 'rq-m2',
      task_id: 'vi-a20000000002',
      tenant_id: tenantIdForTelegramUser(1000000000),
      chat_id: 0,
      thread_id: 0,
      text: 'operator ask',
    }, deps);
    await engine._waitForThreadExecutionsForTest();

    assert.equal(rec.jobs.length, 1);
    assert.equal(rec.jobs[0].key, '0_0', 'the operator store key is the bare routing key');
    assert.equal(rec.jobs[0].resource, 'pwa-0_0-th1', 'the operator resource is byte-identical');
    const stored = await store.getThread('0_0', 't-1');
    assert.equal(stored!.workdir, join(fx.paHomeDir, 'topic-brains', '0_0'), 'the operator workdir is unchanged');
    assert.ok(!existsSync(join(fx.viDir, 'lane-threads', '0_0.t-1700000000001.json')), 'no member store file');
  });

  it('PA-M3 (WP-5): the running-stamp topicKey stays the ROUTING key on a member record (can-fail 4)', async () => {
    const fx = makeFixture();
    const laneKeyMod = await import('../../../../pa/dist/src/lib/lane-engine/lane-key.js');
    const stampCalls: Array<{ taskIds: readonly string[]; resource: string; topicKey: string }> = [];
    const stampHook = (taskIds: readonly string[], resource: string, topicKey: string) => {
      stampCalls.push({ taskIds, resource, topicKey });
      return (ev: { phase: string }) => { void ev; };
    };
    const adapter = makePwaThreadAdapter('0_0.t-1700000000001', makePwaDeps(fx, {
      pa: makeExecPa({
        laneStoreKeyFor: laneKeyMod.laneStoreKeyFor,
        routingKeyOfStoreKey: laneKeyMod.routingKeyOfStoreKey,
        isMemberLaneStoreKey: laneKeyMod.isMemberLaneStoreKey,
        // Member gates (2026-11-23, item 2e): a member lane fails closed without the member rules seam.
        PWA_WORKER_RULES_MEMBER: 'member rules fixture',
        makeVoiceRunningStampHook: stampHook as unknown as LaneExecutorPa['makeVoiceRunningStampHook'],
      }),
    }));
    const seeded = await store.createThread('0_0.t-1700000000001', {
      title: 'Member turn',
      goal: 'her ask',
      workdir: join(fx.paHomeDir, 'topic-brains', '0_0.t-1700000000001'),
      voiceTaskIds: ['vi-a30000000003'],
    });
    assert.ok(seeded.ok, `seed: ${seeded.ok ? '' : seeded.reason}`);
    const memberRec = (await store.getThread('0_0.t-1700000000001', 't-1'))!;
    const prepared = await adapter.prepareDispatch({
      mode: 'fresh',
      rec: memberRec,
      resource: 'pwa-0_0.t-1700000000001-th1',
      isCancelled: () => false,
      drainedText: '',
    } as Parameters<typeof adapter.prepareDispatch>[0]);
    const phase = (prepared.options as Record<string, unknown>).onDispatchPhase as
      | ((ev: { phase: string; worker: string; dispatchId?: string; at: number }) => void)
      | undefined;
    assert.equal(typeof phase, 'function', 'the stamp hook arms the dispatch phase callback');
    phase!({ phase: 'starting', worker: 'claude', dispatchId: 'd-wp5', at: Date.now() });
    assert.equal(stampCalls.length, 1, `the stamp hook was built once (got ${stampCalls.length})`);
    assert.equal(stampCalls[0].topicKey, '0_0', 'the stamp topicKey is the ROUTING key — never the suffixed store key');
    assert.equal(stampCalls[0].resource, 'pwa-0_0.t-1700000000001-th1');
    assert.deepEqual(stampCalls[0].taskIds, ['vi-a30000000003']);
  });

  it('PA-M4 (WP-5): the suffixed member workdir survives the claude cwd→project-dir slug (session-resume validity)', async () => {
    // R8: claude dashifies EVERY non-alphanumeric in a cwd (session-resume.ts
    // doc). The suffixed workdir `0_0.t-<id>` slugifies with the dot — the
    // slug must stay tenant-discriminating (never collide with the
    // operator's bare-key project dir), or her captured sessions would
    // resolve into the operator's project dir.
    const memberWorkdir = join('C:', 'Users', 'someone', '.pa', 'topic-brains', '0_0.t-1700000000001');
    const operatorWorkdir = join('C:', 'Users', 'someone', '.pa', 'topic-brains', '0_0');
    const memberSlug = sessionResume.cwdToClaudeProjectDir(memberWorkdir);
    const operatorSlug = sessionResume.cwdToClaudeProjectDir(operatorWorkdir);
    assert.notEqual(memberSlug, operatorSlug, 'the slugs never collide');
    assert.ok(memberSlug.endsWith('-0-0-t-1700000000001'), `the suffix survives slugification (got ${memberSlug})`);
    assert.ok(operatorSlug.endsWith('-0-0'), `the bare slug is unchanged (got ${operatorSlug})`);
  });
  // --- wedged ledger writes count as failed heartbeat ticks (2026-12-04 incident, merged 2026-12-09) --
  // Machine-level disk/DB pressure made EVERY task_telemetry.py write exceed the
  // 30 s kill timer (vi-21c95e4b79a0): one doomed python per tick for as long as
  // the stall lasted. spawnLedgerScript resolves false for a killed write, so the
  // beat loop's breaker counts it as a failed tick and stops after 5 in a row; a
  // completed write resets the count. Both the kill setTimeout and the heartbeat
  // setInterval are mocked: one advance() fires one tick, and a wedged child's
  // kill (30 s) lands inside that same 60 s window.
  describe('run heartbeat: wedged ledger writes trip the breaker', () => {
    const INTERVAL_MS = 60_000;
    type Kind = 'wedged' | 'ok';
    const flush = async (): Promise<void> => {
      for (let j = 0; j < 5; j += 1) await new Promise((r) => setImmediate(r));
    };
    const advance = async (cycles = 1): Promise<void> => {
      for (let i = 0; i < cycles; i += 1) {
        mock.timers.tick(INTERVAL_MS);
        await flush();
      }
    };
    const advanceUntil = async (pred: () => boolean, maxCycles = 20): Promise<void> => {
      for (let i = 0; i < maxCycles && !pred(); i += 1) await advance();
    };
    type Log = { level: string; msg: string; ctx?: Record<string, unknown> };
    const killWarns = (logs: Log[]): Log[] => logs.filter((l) => l.msg.includes('wedged past 30s — killed'));
    const breakers = (logs: Log[]): Log[] => logs.filter((l) => l.msg.startsWith('run heartbeat stopped after'));

    afterEach(() => {
      _setPwaThreadAdapterSpawnForTest(undefined);
    });

    function start(plan: Kind[]): { done: Promise<unknown>; release: () => void; spawns: SpawnCall[]; logs: Log[] } {
      const spawns: SpawnCall[] = [];
      const logs: Log[] = [];
      _setPwaThreadAdapterSpawnForTest(((cmd: string, args: readonly string[], opts: SpawnCall['opts']) => {
        spawns.push({ cmd, args: [...args], opts });
        const kind = plan.length > 0 ? (plan.shift() as Kind) : 'wedged';
        const fake = new EventEmitter() as ChildProcess;
        (fake as unknown as { stderr: EventEmitter | null }).stderr = new EventEmitter();
        if (kind === 'ok') {
          queueMicrotask(() => fake.emit('close', 0));
        } else {
          (fake as unknown as { kill: () => boolean }).kill = () => {
            queueMicrotask(() => fake.emit('close', null));
            return true;
          };
        }
        return fake;
      }) as unknown as typeof import('node:child_process').spawn);
      const rec = {
        id: 't-7',
        n: 1,
        title: 'work the thing',
        goal: 'g',
        status: 'running',
        createdAt: '2026-12-04T08:00:00.000Z',
        updatedAt: '2026-12-04T08:00:00.000Z',
        workdir: 'D:/work',
        runSeq: 1,
        attempts: 0,
        pendingInput: [],
        voiceTaskIds: ['vi-0123456789ab'],
      } as unknown as Parameters<typeof pwaDispatchFn>[1];
      let release!: () => void;
      const gate = new Promise<void>((r) => {
        release = r;
      });
      const laneDeps = {
        pa: {},
        runHeartbeat: { intervalMs: INTERVAL_MS },
        runTurnFn: async (): Promise<{ output: string; worker: string }> => {
          await gate;
          return { output: 'ok', worker: 'fake' };
        },
      } as unknown as LaneExecutorDeps;
      const d: PwaThreadDeps = {
        laneDeps,
        store: { async getThread(): Promise<Parameters<typeof pwaDispatchFn>[1]> { return rec; } } as unknown as PwaThreadDeps['store'],
        engine: {} as unknown as PwaThreadDeps['engine'],
        pwaLanes: {} as unknown as PwaThreadDeps['pwaLanes'],
        log: (level: 'info' | 'warn' | 'error', msg: string, ctx?: Record<string, unknown>) => {
          logs.push({ level, msg, ctx });
        },
      };
      const done = pwaDispatchFn('0_5', rec, d)('', {});
      return { done, release, spawns, logs };
    }

    it('HB-W1: five killed writes in a row stop the heartbeat — one warn, every kill tagged as a ledger write, no further spawns', async () => {
      mock.timers.enable({ apis: ['setTimeout', 'setInterval'] });
      const h = start([]);
      try {
        await advanceUntil(() => breakers(h.logs).length >= 1);
        const warns = breakers(h.logs);
        assert.equal(warns.length, 1, `ONE breaker warn, got ${JSON.stringify(h.logs)}`);
        assert.equal(warns[0]!.msg, 'run heartbeat stopped after 5 consecutive failed ticks (pwa-0_5-th1)');
        assert.equal(killWarns(h.logs).length, 5, `exactly five killed writes, got ${JSON.stringify(h.logs)}`);
        for (const l of killWarns(h.logs)) assert.equal(l.ctx?.phase, 'ledger-write', JSON.stringify(l.ctx));
        const atStop = h.spawns.length;
        await advance(3);
        assert.equal(h.spawns.length, atStop, 'the stopped heartbeat spawns nothing');
        assert.equal(breakers(h.logs).length, 1, 'one warn only');
      } finally {
        h.release();
        await h.done;
        mock.timers.reset();
      }
    });

    it('HB-W2: a completed write resets the count — four kills, one success, four kills do not trip; the fifth in a row does', async () => {
      mock.timers.enable({ apis: ['setTimeout', 'setInterval'] });
      const h = start(['wedged', 'wedged', 'wedged', 'wedged', 'ok', 'wedged', 'wedged', 'wedged', 'wedged']);
      try {
        await advanceUntil(() => killWarns(h.logs).length >= 8);
        assert.equal(killWarns(h.logs).length, 8);
        assert.equal(breakers(h.logs).length, 0, `no breaker before the fifth consecutive kill, got ${JSON.stringify(h.logs)}`);
        await advanceUntil(() => breakers(h.logs).length >= 1);
        assert.equal(breakers(h.logs).length, 1, 'the fifth consecutive kill trips the breaker');
        assert.equal(killWarns(h.logs).length, 9);
      } finally {
        h.release();
        await h.done;
        mock.timers.reset();
      }
    });
  });

});
