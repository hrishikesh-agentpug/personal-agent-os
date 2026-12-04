import { describe, it, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { mkdir, readFile, writeFile, rm } from 'fs/promises';
import { dirname, join } from 'path';
import { tmpdir } from 'os';
import { createTempPaHome, cleanup } from './helpers.js';
import {
  appendTask,
  claimNextTask,
  listRunningTasks,
  demoteStaleRunningTasks,
  touchTaskActivity,
  taskRunningPath,
  TOPIC_TASK_STALE_MS,
  TOPIC_TASK_MAX_ATTEMPTS,
  _resetTopicTasksForTest,
  setWorkerLivenessProbeForTest,
  type TaskWorkerLiveness,
  type RunningTask,
} from '../src/lib/topic-tasks.js';
import { readTopicEvents } from '../src/lib/topic-events.js';

describe('topic-tasks liveness gate (2026-10-22 follow-up)', () => {
  let dir: string;

  beforeEach(async () => {
    dir = await createTempPaHome();
    _resetTopicTasksForTest();
    setWorkerLivenessProbeForTest(null);
  });

  afterEach(async () => {
    _resetTopicTasksForTest();
    setWorkerLivenessProbeForTest(null);
    await cleanup(dir);
  });

  function makeRunningRecord(overrides: Partial<RunningTask>): RunningTask {
    return {
      id: `tt-${Math.random().toString(16).slice(2, 14).padEnd(12, '0')}`,
      title: 'seeded',
      prompt: 'seeded prompt',
      created_at: new Date().toISOString(),
      created_by: 'cli',
      content_hash: 'deadbeefdeadbeef',
      status: 'running',
      slot: 0,
      started_at: new Date().toISOString(),
      micro_thread: [],
      fyi_message_ids: [],
      question: null,
      attempts: 1,
      ...overrides,
    };
  }

  async function writeRawRunning(chatId: number, threadId: number, records: RunningTask[]): Promise<void> {
    await mkdir(dirname(taskRunningPath(chatId, threadId)), { recursive: true });
    await writeFile(taskRunningPath(chatId, threadId), JSON.stringify(records, null, 2), 'utf8');
  }

  const longAgo = () => new Date(Date.now() - TOPIC_TASK_STALE_MS - 60_000).toISOString();

  // a. Starvation: three running records, touchTaskActivity for A, B, C at t0, t0+1s, t0+2s,
  // then again at t0+10s, t0+11s, t0+12s. All three must have lastActivityAt stamped.
  it('starvation: per-task throttle allows all tasks to receive heartbeats', async () => {
    const taskA = makeRunningRecord({ id: 'tt-taskAaaa', slot: 0 });
    const taskB = makeRunningRecord({ id: 'tt-taskBbbb', slot: 1 });
    const taskC = makeRunningRecord({ id: 'tt-taskCccc', slot: 2 });
    await writeRawRunning(1, 0, [taskA, taskB, taskC]);

    const t0 = Date.now();

    // First round: A, B, C at t0, t0+1s, t0+2s
    assert.equal(await touchTaskActivity(1, 0, 'tt-taskAaaa', t0), true);
    assert.equal(await touchTaskActivity(1, 0, 'tt-taskBbbb', t0 + 1000), true);
    assert.equal(await touchTaskActivity(1, 0, 'tt-taskCccc', t0 + 2000), true);

    // Second round: at t0+10s, t0+11s, t0+12s (past the 10s throttle window)
    assert.equal(await touchTaskActivity(1, 0, 'tt-taskAaaa', t0 + 10_000), true);
    assert.equal(await touchTaskActivity(1, 0, 'tt-taskBbbb', t0 + 11_000), true);
    assert.equal(await touchTaskActivity(1, 0, 'tt-taskCccc', t0 + 12_000), true);

    const running = await listRunningTasks(1, 0);
    const byId = Object.fromEntries(running.map((r) => [r.id, r]));

    // All three must have fresh lastActivityAt from their own calls
    assert.ok(byId['tt-taskAaaa'].lastActivityAt, 'task A has heartbeat');
    assert.ok(byId['tt-taskBbbb'].lastActivityAt, 'task B has heartbeat');
    assert.ok(byId['tt-taskCccc'].lastActivityAt, 'task C has heartbeat');

    const aMs = Date.parse(byId['tt-taskAaaa'].lastActivityAt!);
    const bMs = Date.parse(byId['tt-taskBbbb'].lastActivityAt!);
    const cMs = Date.parse(byId['tt-taskCccc'].lastActivityAt!);

    // Each heartbeat should be near its call time (within a few seconds)
    assert.ok(Math.abs(aMs - (t0 + 10_000)) < 5_000, 'task A heartbeat near t0+10s');
    assert.ok(Math.abs(bMs - (t0 + 11_000)) < 5_000, 'task B heartbeat near t0+11s');
    assert.ok(Math.abs(cMs - (t0 + 12_000)) < 5_000, 'task C heartbeat near t0+12s');
  });

  // b. Stale + live-supervised: record with started_at 45 min ago, no heartbeat;
  // probe returns 'live-supervised'. claimNextTask and demoteStaleRunningTasks must
  // leave it running, attempts unchanged, lastActivityAt refreshed; NOT removed.
  it('stale + live-supervised: claimNextTask holds and refreshes heartbeat', async () => {
    const staleRecord = makeRunningRecord({
      id: 'tt-live-supervised',
      started_at: longAgo(),
      attempts: 2,
    });
    await writeRawRunning(1, 0, [staleRecord]);

    setWorkerLivenessProbeForTest(async () => 'live-supervised' as TaskWorkerLiveness);

    const claimed = await claimNextTask(1, 0);
    assert.equal(claimed, null, 'no new claim — held record stays running');
    const running = await listRunningTasks(1, 0);
    assert.equal(running.length, 1, 'record not removed');
    assert.equal(running[0].id, 'tt-live-supervised');
    assert.equal(running[0].status, 'running');
    assert.equal(running[0].attempts, 2, 'attempts unchanged');
    assert.ok(running[0].lastActivityAt, 'heartbeat refreshed');
    const refreshedMs = Date.parse(running[0].lastActivityAt!);
    assert.ok(Math.abs(refreshedMs - Date.now()) < 5_000, 'lastActivityAt is fresh');
  });

  it('stale + live-supervised: demoteStaleRunningTasks holds and refreshes heartbeat', async () => {
    const staleRecord = makeRunningRecord({
      id: 'tt-live-supervised-2',
      started_at: longAgo(),
      attempts: 2,
    });
    await writeRawRunning(1, 0, [staleRecord]);

    setWorkerLivenessProbeForTest(async () => 'live-supervised' as TaskWorkerLiveness);

    const demoted = await demoteStaleRunningTasks(1, 0);
    assert.equal(demoted, 0, 'no records demoted');
    const running = await listRunningTasks(1, 0);
    assert.equal(running.length, 1);
    assert.equal(running[0].id, 'tt-live-supervised-2');
    assert.equal(running[0].status, 'running');
    assert.equal(running[0].attempts, 2, 'attempts unchanged');
    assert.ok(running[0].lastActivityAt, 'heartbeat refreshed');
  });

  // c. Restart orphan: probe returns 'live-orphan-in-window'; record stays running,
  // lastActivityAt untouched. Then flip probe to 'none'; next call demotes to ready.
  it('restart orphan: live-orphan-in-window holds without refreshing heartbeat', async () => {
    const staleRecord = makeRunningRecord({
      id: 'tt-orphan-window',
      started_at: longAgo(),
      attempts: 1,
      lastActivityAt: longAgo(),
    });
    await writeRawRunning(1, 0, [staleRecord]);

    setWorkerLivenessProbeForTest(async () => 'live-orphan-in-window' as TaskWorkerLiveness);

    const demoted = await demoteStaleRunningTasks(1, 0);
    assert.equal(demoted, 0, 'record held in window');
    const running = await listRunningTasks(1, 0);
    assert.equal(running.length, 1);
    assert.equal(running[0].status, 'running');
    // lastActivityAt should be unchanged (still the old stale value)
    assert.equal(running[0].lastActivityAt, staleRecord.lastActivityAt, 'heartbeat NOT refreshed');
  });

  it('restart orphan: after window ends (probe=none), record demotes to ready', async () => {
    const staleRecord = makeRunningRecord({
      id: 'tt-orphan-window-2',
      started_at: longAgo(),
      attempts: 1,
      lastActivityAt: longAgo(),
    });
    await writeRawRunning(1, 0, [staleRecord]);

    setWorkerLivenessProbeForTest(async () => 'live-orphan-in-window' as TaskWorkerLiveness);
    await demoteStaleRunningTasks(1, 0); // held

    setWorkerLivenessProbeForTest(async () => 'none' as TaskWorkerLiveness);
    const demoted = await demoteStaleRunningTasks(1, 0);
    assert.equal(demoted, 1, 'record demoted after window');
    const running = await listRunningTasks(1, 0);
    assert.equal(running.length, 1);
    assert.equal(running[0].status, 'ready');
  });

  // d. Attempt cap protection: record at attempts: 3, stale, probe 'live-supervised':
  // claimNextTask must NOT remove it and must not emit task_failed. Same record
  // with probe 'none' is removed exactly as before.
  it('attempt cap protection: live-supervised prevents removal at max attempts', async () => {
    const cappedRecord = makeRunningRecord({
      id: 'tt-capped-live',
      started_at: longAgo(),
      attempts: TOPIC_TASK_MAX_ATTEMPTS,
    });
    await writeRawRunning(1, 0, [cappedRecord]);

    setWorkerLivenessProbeForTest(async () => 'live-supervised' as TaskWorkerLiveness);

    const claimed = await claimNextTask(1, 0);
    assert.equal(claimed, null, 'no new claim — held record stays running');
    const running = await listRunningTasks(1, 0);
    assert.equal(running.length, 1, 'record not removed despite max attempts');
    assert.equal(running[0].id, 'tt-capped-live');
    assert.equal(running[0].status, 'running');
    assert.equal(running[0].attempts, TOPIC_TASK_MAX_ATTEMPTS, 'attempts not incremented');

    const events = await readTopicEvents(1, 0);
    const failed = events.filter((e) => e.kind === 'task_failed' && e.ref === 'tt-capped-live');
    assert.equal(failed.length, 0, 'no task_failed event emitted');
  });

  it('attempt cap protection: none probe still removes at max attempts (regression pin)', async () => {
    const cappedRecord = makeRunningRecord({
      id: 'tt-capped-none',
      started_at: longAgo(),
      attempts: TOPIC_TASK_MAX_ATTEMPTS,
    });
    await writeRawRunning(1, 0, [cappedRecord]);

    setWorkerLivenessProbeForTest(async () => 'none' as TaskWorkerLiveness);

    const claimed = await claimNextTask(1, 0);
    assert.equal(claimed, null, 'record removed at max attempts');
    const running = await listRunningTasks(1, 0);
    assert.equal(running.length, 0, 'record left the running store');

    const events = await readTopicEvents(1, 0);
    const failed = events.filter((e) => e.kind === 'task_failed' && e.ref === 'tt-capped-none');
    assert.equal(failed.length, 1, 'task_failed event emitted');
    assert.equal(failed[0].detail, 'attempts-exhausted');
  });

  // e. Production probe: with probe seam unset, write real worker-pid entry file
  // under temp PA_HOME/worker-pids/ for skill: 'task-<id>' with pid=process.pid
  // and spawnedBy=process.pid → 'live-supervised'; spawnedBy=dead pid + harvestUntil
  // in future → 'live-orphan-in-window'; harvestUntil in past → 'none'.
  it('production probe: live-supervised when spawnedBy is alive', async () => {
    setWorkerLivenessProbeForTest(null); // use production probe
    const { listWorkerPids } = await import('../src/worker-pids.js');
    const workerPidsPath = join(dir, 'worker-pids', 'test.json');
    await mkdir(dirname(workerPidsPath), { recursive: true });
    await writeFile(workerPidsPath, JSON.stringify({
      pid: process.pid,
      skill: 'task-tt-prod-live',
      spawnedBy: process.pid,
      startedAt: new Date().toISOString(),
      harvestUntil: new Date(Date.now() + 60_000).toISOString(),
      descendants: [],
    }, null, 2), 'utf8');

    // Need to import the probe function to test it directly
    // Since it's not exported, we test via demoteStaleRunningTasks/claimNextTask
    const staleRecord = makeRunningRecord({
      id: 'tt-prod-live',
      started_at: longAgo(),
      attempts: 1,
    });
    await writeRawRunning(1, 0, [staleRecord]);

    const demoted = await demoteStaleRunningTasks(1, 0);
    assert.equal(demoted, 0, 'live-supervised held the record');
    const running = await listRunningTasks(1, 0);
    assert.equal(running[0].status, 'running');
    assert.ok(running[0].lastActivityAt, 'heartbeat refreshed');
  });

  it('production probe: live-orphan-in-window when spawnedBy dead but harvestUntil future', async () => {
    setWorkerLivenessProbeForTest(null);
    const workerPidsPath = join(dir, 'worker-pids', 'test2.json');
    await mkdir(dirname(workerPidsPath), { recursive: true });
    // Spawn a short-lived child to get a dead pid
    const child = await import('child_process').then(cp => cp.spawn('node', ['-e', '0']));
    await new Promise((resolve) => child.on('exit', resolve));
    const deadPid = child.pid;

    await writeFile(workerPidsPath, JSON.stringify({
      pid: process.pid, // current process is alive
      skill: 'task-tt-prod-orphan',
      spawnedBy: deadPid, // but spawnedBy is dead
      startedAt: new Date().toISOString(),
      harvestUntil: new Date(Date.now() + 60_000).toISOString(), // window in future
      descendants: [],
    }, null, 2), 'utf8');

    const staleRecord = makeRunningRecord({
      id: 'tt-prod-orphan',
      started_at: longAgo(),
      attempts: 1,
    });
    await writeRawRunning(1, 0, [staleRecord]);

    const demoted = await demoteStaleRunningTasks(1, 0);
    assert.equal(demoted, 0, 'live-orphan-in-window held the record');
    const running = await listRunningTasks(1, 0);
    assert.equal(running[0].status, 'running');
    assert.equal(running[0].lastActivityAt, staleRecord.lastActivityAt, 'heartbeat NOT refreshed');
  });

  it('production probe: none when harvestUntil in past', async () => {
    setWorkerLivenessProbeForTest(null);
    const workerPidsPath = join(dir, 'worker-pids', 'test3.json');
    await mkdir(dirname(workerPidsPath), { recursive: true });
    const child = await import('child_process').then(cp => cp.spawn('node', ['-e', '0']));
    await new Promise((resolve) => child.on('exit', resolve));
    const deadPid = child.pid;

    await writeFile(workerPidsPath, JSON.stringify({
      pid: process.pid,
      skill: 'task-tt-prod-none',
      spawnedBy: deadPid,
      startedAt: new Date().toISOString(),
      harvestUntil: new Date(Date.now() - 60_000).toISOString(), // window in past
      descendants: [],
    }, null, 2), 'utf8');

    const staleRecord = makeRunningRecord({
      id: 'tt-prod-none',
      started_at: longAgo(),
      attempts: 1,
    });
    await writeRawRunning(1, 0, [staleRecord]);

    const demoted = await demoteStaleRunningTasks(1, 0);
    assert.equal(demoted, 1, 'none probe demoted the record');
    const running = await listRunningTasks(1, 0);
    assert.equal(running[0].status, 'ready');
  });
});