/**
 * Server-side liveness sweep (2026-12-04): restart-adopted workers and live
 * tracked background runs have no in-process dispatch await, so the engine's
 * sweep beats their tasks.
 *
 * E2E: the real startChannelEngine, thread store, restart adoption, async-work
 * registry reader and task_telemetry.py against a scratch PA_HOME + ledger.
 * Only the pa surface is the usual stub and the "worker" is a sleeping child.
 */

import { describe, it, after } from 'node:test';
import assert from 'node:assert/strict';
import { spawn, type ChildProcess, type SpawnOptions } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { EventEmitter } from 'node:events';
import { startChannelEngine, type PaSurface } from '../channel-engine.js';
import { _setPwaThreadAdapterSpawnForTest, startLivenessSweep } from '../pwa-thread-adapter.js';
import { createTask, openLedger, transitionTask, upsertTenant } from '../ledger.js';
import { resetRestartAdoptionWatcherForTests } from '../restart-adoption.js';

const threadStore = await import('../../../../pa/dist/src/lib/lane-engine/thread-store.js');
const laneEngine = await import('../../../../pa/dist/src/lib/lane-engine/executor.js');
const pwaLanes = await import('../../../../pa/dist/src/lib/lane-engine/pwa-lanes.js');
const observations = await import('../../../../pa/dist/src/lib/observations.js');

const PA_HOME_DIR = mkdtempSync(join(tmpdir(), 'vi-heartbeat-sweep-'));
const PREV_PA_HOME = process.env.PA_HOME;
process.env.PA_HOME = PA_HOME_DIR;
const children: ChildProcess[] = [];

after(() => {
  for (const c of children) c.kill('SIGKILL');
  if (PREV_PA_HOME === undefined) delete process.env.PA_HOME;
  else process.env.PA_HOME = PREV_PA_HOME;
  rmSync(PA_HOME_DIR, { recursive: true, force: true });
});

const sleep = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms));

async function until(predicate: () => boolean, what: string, budgetMs = 8000): Promise<void> {
  const deadline = Date.now() + budgetMs;
  while (!predicate()) {
    if (Date.now() > deadline) throw new Error(`timed out waiting for: ${what}`);
    await sleep(25);
  }
}

function sleeper(): ChildProcess {
  const c = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { stdio: 'ignore' });
  children.push(c);
  return c;
}

async function kill(c: ChildProcess): Promise<void> {
  const exited = new Promise((r) => c.once('exit', r));
  c.kill('SIGKILL');
  await exited;
}

function stubPa(adoptedPid: number): PaSurface {
  return {
    loadConfig: async () => ({ channels: { pwa: { enabled: true } }, topic_defaults: {} }),
    resolveChannels: () => ({ pwa: { enabled: true } }),
    createRouteQueueDrain: () => async () => 0,
    voiceInboxRouteHoldStates: () => new Map(),
    voiceInboxConversationState: () => ({ workerResource: null, workerDispatchId: null, originTaskId: null, taskIds: [] }),
    voiceInboxTaskStates: () => new Map(),
    voiceInboxTaskRow: () => null,
    createVoiceInboxTypedRouteDrain: () => ({ gate: () => 'hold' as const, inFlightCount: () => 0 }),
    createVoiceInboxTranscribeDrain: () => ({ kick: () => 0, inFlightCount: () => 0 }),
    listWorkerPids: async () => [],
    stopWorkerByResource: async () => 0,
    loadSecrets: async () => ({}),
    voiceInboxConversationAdmission: () => new Map(),
    voiceInboxTaskConversationIds: () => new Map(),
    recordConversationOps: async () => {},
    observations: { readLiveDispatches: async () => [{ resource: 'pwa-0_5-th1', pid: adoptedPid }] },
    threadStore,
    laneEngine,
    pwaLanes,
  } as unknown as PaSurface;
}

async function laneRow(taskId: string, pid: number, state: 'started' | 'done'): Promise<void> {
  const dispatchId = `lane-run-${taskId}`;
  await observations.appendObservation(observations.writerForDispatch(dispatchId), {
    source: 'window',
    provider: 'lane',
    session: `lane:run-${taskId}`,
    dispatchId,
    pid,
    note: `${state}:${taskId}`,
    paths: [`@dispatch:${dispatchId}`],
  });
}

describe('server liveness sweep — adopted workers and tracked runs', () => {
  it('beats the adopted record and the live tracked run, and nothing dead or terminal', async () => {
    resetRestartAdoptionWatcherForTests();
    const viDir = join(PA_HOME_DIR, 'voice-inbox');
    mkdirSync(join(viDir, 'lane-threads'), { recursive: true });
    const db = openLedger(join(viDir, 'ledger.sqlite'));
    upsertTenant(db, { telegramUserId: 111, telegramChatId: -100111, displayName: 'Tenant A' });
    const running = (): string => {
      const t = createTask(db, 't-111', { source: 'text', requestText: 'work the thing' });
      transitionTask(db, 't-111', t.task_id, 'routed', { eventKind: 'task.routed', routedTo: '0_0_32' });
      transitionTask(db, 't-111', t.task_id, 'running', { eventKind: 'task.progress' });
      return t.task_id;
    };
    const adopted = running();
    const tracked = running();
    const finishedRun = running(); // its tracked run wrote a terminal row
    const deadRun = running(); // started row, but the wrapper pid is gone
    const longRun = running(); // started 3 h ago, silent since, wrapper alive
    const unwatched = running(); // a running record adoption never saw
    const lateRun = running(); // a tracked run that is live across engine.stop()

    const worker = sleeper();
    const wrapper = sleeper();
    const gone = sleeper();
    const gonePid = gone.pid!;
    await kill(gone);
    await laneRow(tracked, wrapper.pid!, 'started');
    await laneRow(finishedRun, wrapper.pid!, 'started');
    await sleep(5);
    await laneRow(finishedRun, wrapper.pid!, 'done');
    await laneRow(deadRun, gonePid, 'started');
    await laneRow(longRun, wrapper.pid!, 'started');
    const longFile = observations.observationFilePath(observations.writerForDispatch(`lane-run-${longRun}`));
    const longAgo = new Date(Date.now() - 3 * 60 * 60 * 1000);
    writeFileSync(longFile, readFileSync(longFile, 'utf8').replace(/"ts":"[^"]+"/, `"ts":"${longAgo.toISOString()}"`));
    utimesSync(longFile, longAgo, longAgo);

    const now = new Date().toISOString();
    writeFileSync(
      join(viDir, 'lane-threads', '0_5.json'),
      JSON.stringify({
        't-1': {
          id: 't-1', n: 1, title: 'adopted turn', goal: 'adopted turn', status: 'running',
          createdAt: now, updatedAt: now, workdir: PA_HOME_DIR, runSeq: 1, attempts: 0,
          pendingInput: [], voiceTaskIds: [adopted],
        },
      }),
      'utf8',
    );

    const row = (id: string) =>
      db.prepare('SELECT state, updated_at, last_heartbeat_at FROM tasks WHERE task_id = ?').get(id) as {
        state: string; updated_at: string; last_heartbeat_at: string | null;
      };
    const eventCount = (): number => (db.prepare('SELECT COUNT(*) AS n FROM events').get() as { n: number }).n;
    const clear = (): void => void db.prepare('UPDATE tasks SET last_heartbeat_at = NULL').run();
    clear(); // real progress writes above stamped the column
    const events = eventCount();
    const updated = [adopted, tracked].map((id) => row(id).updated_at);

    const logs: string[] = [];
    const deps = {
      voiceInboxDirPath: viDir,
      paHomeDir: PA_HOME_DIR,
      configPath: join(PA_HOME_DIR, 'nonexistent-config.yaml'),
      sweepMs: 3_600_000,
      loadPa: async () => stubPa(worker.pid!),
      logFn: (_l: string, m: string) => void logs.push(m),
      livenessSweep: { intervalMs: 200 },
    };
    // The real writer, with each requested task id recorded.
    const beats: string[] = [];
    _setPwaThreadAdapterSpawnForTest(((cmd: string, args: string[], opts: SpawnOptions) => {
      beats.push(args[args.length - 1]!);
      return spawn(cmd, args, opts);
    }) as unknown as typeof spawn);
    /** The ids requested over the next few ticks (after any tick in progress). */
    const nextBeats = async (): Promise<Set<string>> => {
      await sleep(500);
      beats.length = 0;
      await sleep(900);
      return new Set(beats);
    };
    const engine = await startChannelEngine(deps);
    try {
      assert.ok(logs.some((m) => m.includes('1 watched (alive)')), logs.join('\n'));
      await until(() => row(adopted).last_heartbeat_at !== null, 'adopted task beaten');
      await until(() => row(tracked).last_heartbeat_at !== null, 'tracked task beaten');
      const first = row(adopted).last_heartbeat_at!;
      await until(() => row(adopted).last_heartbeat_at! > first, 'last_heartbeat_at advances');
      assert.equal(row(finishedRun).last_heartbeat_at, null, 'terminal registry row is not beaten');
      assert.equal(row(deadRun).last_heartbeat_at, null, 'dead registry row is not beaten');
      await until(() => row(longRun).last_heartbeat_at !== null, 'long silent tracked run beaten');
      assert.equal(eventCount(), events, 'no task_events row');
      assert.deepEqual([adopted, tracked].map((id) => row(id).updated_at), updated, 'updated_at untouched');

      // A settled record stops being beaten even while its pid lives and the
      // watcher has not re-polled; a running record nobody watches never is.
      const other = await threadStore.createThread('0_5', {
        title: 'unwatched', goal: 'unwatched', workdir: PA_HOME_DIR, voiceTaskIds: [unwatched],
      });
      assert.ok(other.ok);
      assert.equal((await threadStore.getThread('0_5', other.thread.id))?.status, 'running');
      await threadStore.updateThread('0_5', 't-1', { status: 'done' });
      let seen = await nextBeats();
      assert.ok(seen.has(tracked), 'sweep still ticking');
      assert.ok(!seen.has(adopted), 'settled adopted record is not beaten');
      assert.ok(!seen.has(unwatched), 'unwatched running record is not beaten');
      await threadStore.updateThread('0_5', 't-1', { status: 'running' });
      assert.ok((await nextBeats()).has(adopted), 'running and watched again: beaten');

      // Both processes gone (the record is still `running`): beating stops.
      await kill(worker);
      await kill(wrapper);
      seen = await nextBeats();
      assert.ok(!seen.has(adopted), 'gone adopted worker is not beaten');
      assert.ok(!seen.has(tracked), 'gone tracked run is not beaten');

      // Shutdown stops the sweep although a tracked run is still live.
      const late = sleeper();
      await laneRow(lateRun, late.pid!, 'started');
      await until(() => row(lateRun).last_heartbeat_at !== null, 'late tracked run beaten');
      await engine.stop();
      assert.deepEqual([...(await nextBeats())], [], 'no beat after engine.stop()');
    } finally {
      await engine.stop();
      _setPwaThreadAdapterSpawnForTest(undefined);
      resetRestartAdoptionWatcherForTests();
      db.close();
    }
  });
});

describe('server liveness sweep — circuit breaker and shutdown', () => {
  async function run(exitCode: number, isActive: () => boolean): Promise<{ spawns: string[]; logs: string[] }> {
    const spawns: string[] = [];
    const logs: string[] = [];
    _setPwaThreadAdapterSpawnForTest(((_cmd: string, args: string[]) => {
      spawns.push(args[args.length - 1]!);
      const fake = new EventEmitter() as ChildProcess;
      queueMicrotask(() => fake.emit('close', exitCode));
      return fake;
    }) as unknown as typeof spawn);
    const sweep = startLivenessSweep(
      { store: threadStore, log: (_l, m) => void logs.push(m), watched: () => [], isActive },
      { intervalMs: 10, trackedIds: async () => new Set(['vi-0123456789ab']) },
    );
    try {
      await sleep(250);
    } finally {
      sweep.stop();
      _setPwaThreadAdapterSpawnForTest(undefined);
    }
    return { spawns, logs };
  }

  it('stops after 5 consecutive failed ticks', async () => {
    const { spawns, logs } = await run(1, () => true);
    assert.equal(spawns.length, 5);
    assert.ok(logs.some((m) => m.includes('liveness sweep stopped after 5')), logs.join('\n'));
  });

  it('an unreadable registry warns once and adopted records are still beaten', async () => {
    const spawns: string[] = [];
    const logs: string[] = [];
    _setPwaThreadAdapterSpawnForTest(((_cmd: string, args: string[]) => {
      spawns.push(args[args.length - 1]!);
      const fake = new EventEmitter() as ChildProcess;
      queueMicrotask(() => fake.emit('close', 0));
      return fake;
    }) as unknown as typeof spawn);
    const sweep = startLivenessSweep(
      {
        store: { getThread: async () => ({ status: 'running', n: 1, voiceTaskIds: ['vi-0123456789ab'] }) } as unknown as typeof threadStore,
        log: (_l, m) => void logs.push(m),
        watched: () => [{ key: '0_5', recId: 't-1' }],
      },
      { intervalMs: 10, trackedIds: async () => { throw new Error('registry boom'); } },
    );
    try {
      await until(() => spawns.length >= 5, 'adopted record beaten over several ticks');
    } finally {
      sweep.stop();
      _setPwaThreadAdapterSpawnForTest(undefined);
    }
    assert.equal(logs.filter((m) => m.includes('registry boom')).length, 1, logs.join('\n'));
  });

  it('never beats once isActive is false', async () => {
    assert.deepEqual((await run(0, () => false)).spawns, []);
  });
});
