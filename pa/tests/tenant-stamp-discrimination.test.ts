import './test-env-guard.js';

import { describe, it, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  executeLaneThread,
  _resetThreadInterruptsForTest,
  _setActivityPumpIntervalForTest,
} from '../src/lib/lane-engine/executor.js';
import type { LaneThreadAdapter, LaneDispatchRun } from '../src/lib/lane-engine/executor.js';
import {
  THREAD_ACTIVITY_THROTTLE_MS,
  createThread,
  getThread,
  _clearThreadsForTest,
  _resetThreadStoreConfigForTest,
  _setStoreDirForTest,
} from '../src/lib/lane-engine/thread-store.js';
import type { ThreadRecord } from '../src/lib/lane-engine/thread-store.js';
import {
  classifyLaneRun,
  findLiveWorkerPid,
  laneResourceFor,
} from '../src/lib/lane-engine/lane-liveness.js';
import {
  stopWorkerByResource,
} from '../src/lib/worker-stop-core.js';
import type { StopDeps } from '../src/lib/worker-stop-core.js';
import {
  addWorkerPid,
  listWorkerPids,
  removeWorkerPid,
} from '../src/worker-pids.js';
import type { WorkerPidEntry } from '../src/worker-pids.js';
import type { ProcessRecord } from '../src/process-tree.js';
import {
  markVoiceTasksRunningInLedger,
  makeVoiceRunningStampHook,
} from '../src/lib/voice-running-stamp.js';
import type { VoiceLedgerResult, VoiceRunningStamp } from '../src/lib/voice-running-stamp.js';
import type { DispatchPhaseEvent, RunOptions } from '../src/types.js';
import type { VoiceInboxTaskState } from '../src/lib/voice-inbox-ledger.js';

// WP-12 (member-tenant leak-fence wave, spec §3.6 class F): END-TO-END pins
// that a member resource `pwa-0_0.t-<tenantId>-th<n>` — composed from the
// suffixed store key by laneResourceFor (WP-2) — is discriminated at every
// pa-side consumer of the resource string:
//   (a) registers in the worker-pids registry and is found/killed by
//       stopWorkerByResource through the REAL registry files;
//   (b) satisfies lane-liveness (laneResourceFor compose + findLiveWorkerPid
//       + classifyLaneRun worker-live);
//   (c) passes the executor's `pwa-` ceiling gate (driven through the REAL
//       executeLaneThread, store key -> resourceFor -> dispatch options);
//   (d) stamps the ledger with tenant-correct ownership (voice-running-stamp:
//       the stamp env carries the suffixed resource while the routing-key
//       ownership gate stays on the UNSUFFIXED key — routed_to is never
//       suffixed);
//   (e) is NEVER confused with the operator's bare `pwa-0_0-th<n>`.
// The grammar itself is pinned by WP-2 (lane-key.test.ts / lane-liveness.test.ts);
// this file pins the CONSUMERS, each driving the real producer output.

const TENANT = '1700000000001';
const MEMBER_KEY = `0_0.t-${TENANT}`;
const MEMBER_RES_TH1 = `pwa-0_0.t-${TENANT}-th1`;
const OP_RES_TH1 = 'pwa-0_0-th1';
const MEMBER_RES_TH3 = `pwa-0_0.t-${TENANT}-th3`;
const OP_RES_TH3 = 'pwa-0_0-th3';
const CEILING_ENV = 'PA_PWA_LANE_WORKER_CEILING_MS';

const ok = (output: string): LaneDispatchRun => ({ worker: 'wa', result: { success: true, output, exitCode: 0 } });

function makeEntry(pid: number, skill: string, overrides: Partial<WorkerPidEntry> = {}): WorkerPidEntry {
  return {
    pid,
    spawnedBy: 1,
    worker: 'claude',
    skill,
    startedAt: new Date(Date.now() - 60_000).toISOString(),
    descendants: [],
    ...overrides,
  };
}

function makeRec(overrides: Partial<ThreadRecord> = {}): ThreadRecord {
  const now = new Date().toISOString();
  return {
    id: 't-1',
    n: 3,
    title: 'test',
    goal: 'test goal',
    status: 'running',
    createdAt: now,
    updatedAt: now,
    workdir: '/tmp',
    runSeq: 1,
    attempts: 0,
    pendingInput: [],
    ...overrides,
  };
}

/** Fake child for the stamp's spawn seam: emits the script's ok:true JSON line
 *  on stdout, then closes 0 — the contract runVoiceLedgerScript consumes. */
function fakeStampChild(): { stdout: { on(event: 'data', listener: (chunk: string | Buffer) => void): void }; stderr: { on(event: 'data', listener: (chunk: string | Buffer) => void): void }; on(event: 'error' | 'close', listener: (...args: unknown[]) => void): void; kill(): void } {
  return {
    stdout: { on: (_e, l) => l('{"ok":true}') },
    stderr: { on: () => {} },
    on: (e, l) => { if (e === 'close') l(0); },
    kill: () => {},
  };
}

describe('WP-12 (a): member resource registers and is stopped through the REAL worker-pids registry', () => {
  let home = '';

  beforeEach(() => {
    home = mkdtempSync(join(tmpdir(), 'wp12-registry-'));
    process.env.PA_HOME = home;
  });

  afterEach(() => {
    delete process.env.PA_HOME;
    rmSync(home, { recursive: true, force: true });
  });

  /** Seed two entries — member + operator, same th — and the fake OS view
   *  (alive set + process snapshot) both families verify against. */
  async function seedBoth(): Promise<{ alive: Set<number>; snapshot: Map<number, ProcessRecord> }> {
    const now = Date.now();
    const startedAt = new Date(now - 60_000).toISOString();
    await addWorkerPid({ pid: 100, spawnedBy: 1, worker: 'claude', skill: MEMBER_RES_TH3, startedAt, descendants: [101] });
    await addWorkerPid({ pid: 200, spawnedBy: 1, worker: 'claude', skill: OP_RES_TH3, startedAt, descendants: [201] });
    const alive = new Set([100, 101, 200, 201]);
    const snapshot = new Map<number, ProcessRecord>([
      [100, { parentPid: 50, cmdline: 'cmd', createdMs: now - 60_000 }],
      [101, { parentPid: 100, cmdline: 'claude', createdMs: now - 59_000 }],
      [200, { parentPid: 60, cmdline: 'cmd', createdMs: now - 60_000 }],
      [201, { parentPid: 200, cmdline: 'claude', createdMs: now - 59_000 }],
    ]);
    return { alive, snapshot };
  }

  function depsFor(alive: Set<number>, snapshot: Map<number, ProcessRecord>, killed: number[]): StopDeps {
    return {
      list: listWorkerPids,               // REAL registry read (files under the temp PA_HOME)
      alive: (pid) => alive.has(pid),     // fake OS liveness
      kill: (pid) => { killed.push(pid); }, // fake tree kill (a real kill is not testable)
      removeEntry: removeWorkerPid,       // REAL registry removal
      snapshot: async () => snapshot,     // fake membership source (AI-328 verification)
    };
  }

  it('TA1: stopping the member resource kills exactly its wrapper+descendant and leaves the operator entry registered', async () => {
    const { alive, snapshot } = await seedBoth();
    const killed: number[] = [];
    const n = await stopWorkerByResource(MEMBER_RES_TH3, depsFor(alive, snapshot, killed));
    assert.equal(n, 2, 'exactly the member wrapper + descendant die');
    assert.deepEqual(killed.sort((a, b) => a - b), [100, 101]);
    const rest = await listWorkerPids();
    assert.equal(rest.length, 1, 'only the operator entry remains registered');
    assert.equal(rest[0]!.skill, OP_RES_TH3);
    assert.equal(rest[0]!.pid, 200);
  });

  it('TA2 (pin e): stopping the operator resource never touches the member entry (exact equality, never suffix-blind)', async () => {
    const { alive, snapshot } = await seedBoth();
    const killed: number[] = [];
    const n = await stopWorkerByResource(OP_RES_TH3, depsFor(alive, snapshot, killed));
    assert.equal(n, 2, 'exactly the operator wrapper + descendant die');
    assert.deepEqual(killed.sort((a, b) => a - b), [200, 201]);
    const rest = await listWorkerPids();
    assert.equal(rest.length, 1, 'the member entry must SURVIVE an operator stop');
    assert.equal(rest[0]!.skill, MEMBER_RES_TH3);
    assert.equal(rest[0]!.pid, 100);
  });

  it('TA3: dispatchId gating works on the member resource — a foreign id kills nothing and keeps the entry', async () => {
    // startedAt predates the seeded createdMs window the same way seedBoth does,
    // so the fake snapshot's pids verify as family members (AI-328 window).
    await addWorkerPid({ pid: 100, spawnedBy: 1, worker: 'claude', skill: MEMBER_RES_TH3, startedAt: new Date(Date.now() - 60_000).toISOString(), descendants: [101], dispatchId: 'd-member-1' });
    const alive = new Set([100, 101]);
    const snapshot = new Map<number, ProcessRecord>([
      [100, { parentPid: 50, cmdline: 'cmd', createdMs: Date.now() - 60_000 }],
      [101, { parentPid: 100, cmdline: 'claude', createdMs: Date.now() - 59_000 }],
    ]);
    const killed: number[] = [];
    const none = await stopWorkerByResource(MEMBER_RES_TH3, depsFor(alive, snapshot, killed), 'd-other');
    assert.equal(none, 0);
    assert.deepEqual(killed, []);
    assert.equal((await listWorkerPids()).length, 1, 'the entry survives a foreign-id stop');
    const hit = await stopWorkerByResource(MEMBER_RES_TH3, depsFor(alive, snapshot, killed), 'd-member-1');
    assert.equal(hit, 2);
    assert.deepEqual(killed.sort((a, b) => a - b), [100, 101]);
    assert.equal((await listWorkerPids()).length, 0);
  });
});

describe('WP-12 (b): member resource satisfies lane-liveness', () => {
  it('TB1: laneResourceFor composes the suffixed pwa resource for the member store key, the bare one for the operator key — never equal', () => {
    assert.equal(laneResourceFor(MEMBER_KEY, 3), MEMBER_RES_TH3);
    assert.equal(laneResourceFor('0_0', 3), OP_RES_TH3);
    assert.notEqual(laneResourceFor(MEMBER_KEY, 3), laneResourceFor('0_0', 3), 'the two lanes must never share a resource string');
    assert.ok(MEMBER_RES_TH3.startsWith('pwa-0_0.'), 'the member resource carries the tenant suffix');
  });

  it('TB2: findLiveWorkerPid resolves the member dispatch under the member resource and never under the operator resource', () => {
    const member = makeEntry(300, MEMBER_RES_TH3, { dispatchId: 'd-m1' });
    const operator = makeEntry(400, OP_RES_TH3, { dispatchId: 'd-o1' });
    const snapshot = new Map<number, ProcessRecord>([
      [300, { parentPid: 1, cmdline: 'claude', createdMs: Date.now() - 1000 }],
      [400, { parentPid: 1, cmdline: 'claude', createdMs: Date.now() - 1000 }],
    ]);
    const entries = [member, operator];
    assert.equal(findLiveWorkerPid(MEMBER_RES_TH3, undefined, entries, snapshot), 300);
    assert.equal(findLiveWorkerPid(OP_RES_TH3, undefined, entries, snapshot), 400);
    assert.equal(findLiveWorkerPid(MEMBER_RES_TH3, 'd-m1', entries, snapshot), 300, 'dispatchId match resolves');
    assert.equal(findLiveWorkerPid(MEMBER_RES_TH3, 'd-other', entries, snapshot), null, 'a foreign dispatchId never resolves');
    assert.equal(findLiveWorkerPid(OP_RES_TH3, 'd-m1', entries, snapshot), null, 'the member dispatchId never resolves under the operator resource');
  });

  it('TB3: classifyLaneRun reads worker-live from a member-resource liveness result', () => {
    const now = Date.now();
    const rec = makeRec({ runSeq: 7, runState: { runSeq: 7, phase: 'worker-started', since: new Date(now - 5_000).toISOString() } });
    const verdict = classifyLaneRun({
      rec,
      resource: MEMBER_RES_TH3,
      nowMs: now,
      startDeadlineMs: 60_000,
      liveWorkerPid: 300,
    });
    assert.deepEqual(verdict, { kind: 'worker-live', pid: 300, sinceMs: Date.parse(rec.runState!.since) });
  });
});

describe('WP-12 (c): the member resource passes the executor pwa- ceiling gate (real executeLaneThread)', () => {
  let home = '';

  beforeEach(() => {
    home = mkdtempSync(join(tmpdir(), 'wp12-ceiling-'));
    process.env.PA_HOME = join(home, 'pa-home');
    mkdirSync(join(home, 'pa-home'), { recursive: true });
    _resetThreadStoreConfigForTest();
    _setStoreDirForTest(join(home, 'pwa'));
    _clearThreadsForTest();
    _setActivityPumpIntervalForTest(50);
    process.env[CEILING_ENV] = '300';
  });

  afterEach(() => {
    delete process.env[CEILING_ENV];
    _setStoreDirForTest(undefined);
    _resetThreadStoreConfigForTest();
    _clearThreadsForTest();
    _setActivityPumpIntervalForTest(THREAD_ACTIVITY_THROTTLE_MS);
    delete process.env.PA_HOME;
    rmSync(home, { recursive: true, force: true });
    _resetThreadInterruptsForTest();
  });

  /** One real executeLaneThread pass over `key`; the adapter composes the
   *  resource with the REAL laneResourceFor (the production derivation), and
   *  the dispatch stub asserts what the executor handed it. */
  async function runOne(key: string, expectedResource: string): Promise<{ calls: string[]; kills: string[] }> {
    const created = await createThread(key, { title: 'wp12', goal: 'goal', workdir: home });
    assert.ok(created.ok, `createThread failed: ${created.ok ? '' : created.reason}`);
    const id = created.ok ? created.thread.id : '';
    const thread = (await getThread(key, id))!;
    const calls: string[] = [];
    const kills: string[] = [];
    await executeLaneThread({
      key,
      thread,
      adapter: {
        logModule: 'channel-engine',
        resourceFor: (n) => laneResourceFor(key, n),
        onStart: async () => { calls.push('onStart'); },
        prepareDispatch: async (input) => {
          calls.push(`prepare:${input.mode}`);
          return { prompt: 'p', options: { resource: input.resource, isCancelled: input.isCancelled } as RunOptions };
        },
        parseOutput: (o) => ({ cleaned: o, meta: null, premature: false }),
        emptyOutputIsFailure: false,
        onParked: async () => { calls.push('onParked'); },
        onRetry: async () => { calls.push('onRetry'); },
        onFailed: async () => { calls.push('onFailed'); },
        captureSession: async () => undefined,
        onDone: async () => { calls.push('onDone'); },
        fire: () => {},
        claimOptions: () => ({}),
        canClaim: () => true,
        releaseReservationsOnTerminal: false,
      },
      dispatch: async (_prompt, o) => {
        assert.equal(o.resource, expectedResource, 'the dispatch options must carry the tenant-correct resource (the worker PA_WORKER_RESOURCE source)');
        const arm = (o as RunOptions & { onCeilingArm?: unknown }).onCeilingArm;
        assert.equal(typeof arm, 'function', `the pwa- ceiling gate must arm for ${expectedResource} (red under a strict-grammar gate)`);
        return ok('answer');
      },
    });
    const rec = await getThread(key, id);
    assert.equal(rec?.status, 'done', 'the run completes normally under the ceiling');
    // The dispatch settled immediately, ceiling at 300ms: a leaked timer would
    // still be armed in the stub — wait past it and assert no kill.
    await new Promise((r) => setTimeout(r, 500));
    assert.equal(kills.length, 0, 'no late ceiling fire after the run ended (timer cleared)');
    return { calls, kills };
  }

  it('TC1: member store key -> suffixed resource -> ceiling ARMED, resource carried into dispatch options', async () => {
    await runOne(MEMBER_KEY, MEMBER_RES_TH1);
  });

  it('TC2 (pin e, operator control): the operator lane keeps its bare resource and armed ceiling — byte-identical behavior', async () => {
    const created = await createThread('0_0', { title: 'wp12-op', goal: 'goal', workdir: home });
    assert.ok(created.ok, `createThread failed: ${created.ok ? '' : created.reason}`);
    const id = created.ok ? created.thread.id : '';
    const thread = (await getThread('0_0', id))!;
    let seenResource = '';
    await executeLaneThread({
      key: '0_0',
      thread,
      adapter: {
        logModule: 'channel-engine',
        resourceFor: (n) => laneResourceFor('0_0', n),
        onStart: async () => {},
        prepareDispatch: async (input) => ({ prompt: 'p', options: { resource: input.resource, isCancelled: input.isCancelled } as RunOptions }),
        parseOutput: (o) => ({ cleaned: o, meta: null, premature: false }),
        emptyOutputIsFailure: false,
        onParked: async () => {},
        onRetry: async () => {},
        onFailed: async () => {},
        captureSession: async () => undefined,
        onDone: async () => {},
        fire: () => {},
        claimOptions: () => ({}),
        canClaim: () => true,
        releaseReservationsOnTerminal: false,
      },
      dispatch: async (_prompt, o) => {
        seenResource = o.resource ?? '';
        assert.equal(seenResource, OP_RES_TH1);
        assert.equal(typeof (o as RunOptions & { onCeilingArm?: unknown }).onCeilingArm, 'function', 'the operator lane is unchanged: ceiling armed');
        assert.notEqual(seenResource, MEMBER_RES_TH1, 'never confused with the member resource');
        return ok('answer');
      },
    });
    assert.equal(seenResource, OP_RES_TH1);
  });
});

describe('WP-12 (d): the ledger stamp carries tenant-correct ownership', () => {
  /** The fixture ledger pool: one task routed to the member lane's own routing
   *  key `0_0`, one routed elsewhere (`0_1`) — the ownership gate's two arms. */
  const TASK_POOL = new Map<string, VoiceInboxTaskState>([
    ['vi-a1b2c3d4e5f6', { state: 'routed', routedTo: '0_0', workerDispatchId: null }],
    ['vi-b2c3d4e5f6a1', { state: 'routed', routedTo: '0_1', workerDispatchId: null }],
  ]);

  function stampDeps(captured: Array<{ args: string[]; env: NodeJS.ProcessEnv | undefined }>) {
    return {
      scriptPath: 'X:\\fake\\task_telemetry.py',
      spawnFn: (_cmd: string, args: string[], opts: { env?: NodeJS.ProcessEnv }) => {
        captured.push({ args, env: opts.env });
        return fakeStampChild();
      },
      readVoiceTaskStates: (ids: readonly string[]) => {
        const m = new Map<string, VoiceInboxTaskState>();
        for (const id of ids) {
          const row = TASK_POOL.get(id);
          if (row) m.set(id, row);
        }
        return m;
      },
      readFoldedTaskIds: () => new Set<string>(),
    };
  }

  it('TD1: a member-lane stamp writes the SUFFIXED resource into the stamp env and owns only tasks routed to the unsuffixed key', async () => {
    const captured: Array<{ args: string[]; env: NodeJS.ProcessEnv | undefined }> = [];
    const stamp: VoiceRunningStamp = { resource: MEMBER_RES_TH3, dispatchId: 'd-member-1', worker: 'claude', topicKey: '0_0' };
    const results = await markVoiceTasksRunningInLedger(
      ['vi-a1b2c3d4e5f6', 'vi-b2c3d4e5f6a1'],
      stamp,
      stampDeps(captured),
    );
    // Ownership gate: the member lane owns the task routed to the BARE routing
    // key `0_0` (routed_to is NEVER suffixed) and never a task routed elsewhere.
    assert.deepEqual(results.map((r: VoiceLedgerResult) => r.taskId), ['vi-a1b2c3d4e5f6'], 'only the 0_0-routed task is stamped');
    assert.ok(results.every((r: VoiceLedgerResult) => r.ok), `every stamp ok: ${JSON.stringify(results)}`);
    assert.equal(captured.length, 1);
    assert.equal(captured[0]!.env?.PA_WORKER_RESOURCE, MEMBER_RES_TH3, 'the stamp env carries the tenant-discriminating resource');
    assert.equal(captured[0]!.env?.PA_WORKER_DISPATCH_ID, 'd-member-1');
    assert.equal(captured[0]!.env?.PA_WORKER_CLI, 'claude');
  });

  it('TD2 (pin e): the operator-lane stamp on the same task carries the BARE resource — the two stamps are never interchangeable', async () => {
    const captured: Array<{ args: string[]; env: NodeJS.ProcessEnv | undefined }> = [];
    const stamp: VoiceRunningStamp = { resource: OP_RES_TH3, dispatchId: 'd-op-1', worker: 'claude', topicKey: '0_0' };
    const results = await markVoiceTasksRunningInLedger(['vi-a1b2c3d4e5f6'], stamp, stampDeps(captured));
    assert.equal(results.length, 1);
    assert.ok(results[0]!.ok);
    assert.equal(captured[0]!.env?.PA_WORKER_RESOURCE, OP_RES_TH3);
    assert.notEqual(captured[0]!.env?.PA_WORKER_RESOURCE, MEMBER_RES_TH3);
  });

  it('TD3: the dispatch-phase stamp hook passes the member resource through to the ledger mark', async () => {
    const stamps: VoiceRunningStamp[] = [];
    const mark = async (_ids: readonly string[], stamp: VoiceRunningStamp): Promise<VoiceLedgerResult[]> => {
      stamps.push(stamp);
      return [];
    };
    const hook = makeVoiceRunningStampHook(['vi-a1b2c3d4e5f6'], MEMBER_RES_TH3, '0_0', mark);
    hook({ phase: 'starting', dispatchId: 'd-hook-1', worker: 'claude' } as DispatchPhaseEvent);
    await hook.pending();
    assert.equal(stamps.length, 1);
    assert.equal(stamps[0]!.resource, MEMBER_RES_TH3);
    assert.equal(stamps[0]!.dispatchId, 'd-hook-1');
    assert.equal(stamps[0]!.topicKey, '0_0', 'ownership stays on the unsuffixed routing key');
    // A non-starting phase never stamps.
    hook({ phase: 'done', dispatchId: 'd-hook-2', worker: 'claude' } as unknown as DispatchPhaseEvent);
    await hook.pending();
    assert.equal(stamps.length, 1);
  });
});
