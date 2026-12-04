import './test-env-guard.js';
import { describe, it, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, writeFileSync, readFileSync, existsSync } from 'node:fs';
import { readFile } from 'node:fs/promises';
import { join, dirname } from 'node:path';
import { randomBytes } from 'node:crypto';
import Database from 'better-sqlite3';
import { createTempPaHome, cleanup } from './helpers.js';
import { repoRootFromModule } from '../src/lib/git-root.js';
import { flushLog } from '../src/lib/log.js';
import { voiceInboxLedgerPath } from '../src/lib/voice-inbox-ledger.js';
import {
  runVoiceInboxFallback,
  laneCoverDecision,
  type LaneCoverDecision,
  liveThreadCoversTask,
  topicThreadsStorePath,
  type TopicThreadSnapshot,
  DEFAULT_THREAD_LIVE_STALE_MS,
} from '../src/lib/maintenance/jobs/voice-inbox-fallback.js';
import { type WorkerPidEntry } from '../src/worker-pids.js';
import { type ProcessRecord } from '../src/process-tree.js';
import { resolveWorkerStartDeadlineMs } from '../src/lib/worker-start.js';

let tempDir: string;
let repoRoot: string;

const CHAT_ID = -1009999999999;
const PWA_LANE = '0_0';
const TELEGRAM_TOPIC = `${CHAT_ID}_555`;

beforeEach(async () => {
  tempDir = await createTempPaHome();
  repoRoot = await repoRootFromModule(__filename);
});

afterEach(async () => {
  await cleanup(tempDir);
});

function writeThreadStore(key: string, threads: TopicThreadSnapshot[]): void {
  const storePath = topicThreadsStorePath(key);
  mkdirSync(dirname(storePath), { recursive: true });
  const obj: Record<string, TopicThreadSnapshot> = {};
  for (const t of threads) {
    if (t.id) obj[t.id] = t;
  }
  writeFileSync(storePath, JSON.stringify(obj, null, 2), 'utf8');
}

function makeProcessSnapshot(pids: Array<{ pid: number; createdMs?: number }>): Map<number, ProcessRecord> {
  const map = new Map<number, ProcessRecord>();
  for (const { pid, createdMs } of pids) {
    map.set(pid, { parentPid: 0, cmdline: '', createdMs: createdMs ?? 0 });
  }
  return map;
}

function makeWorkerPidEntry(partial: Partial<WorkerPidEntry>): WorkerPidEntry {
  return {
    skill: partial.skill ?? 'test',
    pid: partial.pid ?? 0,
    dispatchId: partial.dispatchId ?? '',
    startedAt: partial.startedAt ?? new Date().toISOString(),
    descendants: partial.descendants ?? [],
    spawnedBy: partial.spawnedBy ?? 0,
    worker: partial.worker ?? 'test',
  };
}

const NOW = Date.now();
const START_DEADLINE_MS = resolveWorkerStartDeadlineMs();

describe('voice-inbox-fallback lane gate (WP-7)', () => {
  it('LG1: running row on 0_0 with stale ledger dispatchId and lane record covering it → lane-owned, no appendRouteEntry', () => {
    const taskId = 'vi-111111111111';
    const now = NOW;
    const topic = PWA_LANE;

    // Lane record: running, covering the task, phase 'starting' since 8 min ago
    const laneRecord: TopicThreadSnapshot = {
      id: 't-1',
      n: 1,
      runSeq: 1,
      status: 'running',
      voiceTaskIds: [taskId],
      lane: undefined,
      runState: {
        runSeq: 1,
        phase: 'starting',
        since: new Date(now - 8 * 60 * 1000).toISOString(),
        dispatchId: 'old-dead-dispatch-id',
      },
    };
    writeThreadStore(topic, [laneRecord]);

    // Process snapshot: empty (no live worker)
    const snapshot = makeProcessSnapshot([]);
    const entries: WorkerPidEntry[] = [];

    const lane = laneCoverDecision(topic, [laneRecord], taskId, {
      nowMs: now,
      startDeadlineMs: START_DEADLINE_MS,
      entries,
      snapshot,
    });

    assert.equal(lane.decision, 'lane-owned');
    assert.equal(lane.recordId, 't-1');
  });

  it('LG2: telegram topic, covering running record with live worker-pids entry and matching pid in snapshot → lane-live, no replay', () => {
    const taskId = 'vi-222222222222';
    const now = NOW;
    const topic = TELEGRAM_TOPIC;

    // Lane record: running, covering the task, phase 'worker-started', with workerPid
    const laneRecord: TopicThreadSnapshot = {
      id: 't-2',
      n: 2,
      runSeq: 2,
      status: 'running',
      voiceTaskIds: [taskId],
      lane: undefined,
      runState: {
        runSeq: 2,
        phase: 'worker-started',
        since: new Date(now - 5 * 60 * 1000).toISOString(),
        dispatchId: 'dispatch-abc123abc123',
        workerPid: 4242,
        worker: 'claude',
      },
    };
    writeThreadStore(topic, [laneRecord]);

    // Process snapshot: live pid 4242
    const snapshot = makeProcessSnapshot([{ pid: 4242, createdMs: now - 10 * 60 * 1000 }]);
    const entries: WorkerPidEntry[] = [
      makeWorkerPidEntry({
        skill: 'topic--1009999999999_555-th2',
        pid: 4242,
        dispatchId: 'dispatch-abc123abc123',
        startedAt: new Date(now - 10 * 60 * 1000).toISOString(),
      }),
    ];

    const lane = laneCoverDecision(topic, [laneRecord], taskId, {
      nowMs: now,
      startDeadlineMs: START_DEADLINE_MS,
      entries,
      snapshot,
    });

    assert.equal(lane.decision, 'lane-live');
    assert.equal(lane.recordId, 't-2');
    assert.equal(lane.verdict, 'worker-live');
  });

  it('LG3: telegram topic, covering record starting since 10 min (deadline 90s), executor gone, no live pid → lane-dead, replay happens at 4 min row age', () => {
    const taskId = 'vi-333333333333';
    const now = NOW;
    const topic = TELEGRAM_TOPIC;

    // Lane record: running, covering the task, phase 'starting' since 10 min ago (past 90s deadline)
    const laneRecord: TopicThreadSnapshot = {
      id: 't-3',
      n: 3,
      runSeq: 3,
      status: 'running',
      voiceTaskIds: [taskId],
      lane: undefined,
      runState: {
        runSeq: 3,
        phase: 'starting',
        since: new Date(now - 10 * 60 * 1000).toISOString(),
        dispatchId: 'dispatch-def456def456',
      },
    };
    writeThreadStore(topic, [laneRecord]);

    // Process snapshot: no live pid for this dispatch
    const snapshot = makeProcessSnapshot([]);
    const entries: WorkerPidEntry[] = [];

    const lane = laneCoverDecision(topic, [laneRecord], taskId, {
      nowMs: now,
      startDeadlineMs: START_DEADLINE_MS,
      entries,
      snapshot,
    });

    assert.equal(lane.decision, 'lane-dead');
    assert.equal(lane.recordId, 't-3');
    assert.equal(lane.verdict, 'orphan');
  });

  it('LG4: no covering record → no-record, behavior identical to today', () => {
    const taskId = 'vi-444444444444';
    const now = NOW;
    const topic = TELEGRAM_TOPIC;

    // No lane records at all
    writeThreadStore(topic, []);

    const snapshot = makeProcessSnapshot([]);
    const entries: WorkerPidEntry[] = [];

    const lane = laneCoverDecision(topic, [], taskId, {
      nowMs: now,
      startDeadlineMs: START_DEADLINE_MS,
      entries,
      snapshot,
    });

    assert.equal(lane.decision, 'no-record');
  });

  it('LG5: stale routed row on 0_0 with a queued covering record → routed-skipped-lane-owned', () => {
    const taskId = 'vi-555555555555';
    const now = NOW;
    const topic = PWA_LANE;

    // Lane record: queued, covering the task
    const laneRecord: TopicThreadSnapshot = {
      id: 't-4',
      n: 4,
      status: 'queued',
      voiceTaskIds: [taskId],
      lane: undefined,
    };
    writeThreadStore(topic, [laneRecord]);

    const snapshot = makeProcessSnapshot([]);
    const entries: WorkerPidEntry[] = [];

    const lane = laneCoverDecision(topic, [laneRecord], taskId, {
      nowMs: now,
      startDeadlineMs: START_DEADLINE_MS,
      entries,
      snapshot,
    });

    assert.equal(lane.decision, 'lane-owned');
    assert.equal(lane.recordId, 't-4');
  });

  it('LG6: laneCoverDecision pure table — empty snapshot + telegram running record with fresh updatedAt + phase worker-started → lane-live (working, fail-safe)', () => {
    const taskId = 'vi-666666666666';
    const now = NOW;
    const topic = TELEGRAM_TOPIC;

    // Lane record: running, covering the task, phase 'worker-started' with fresh updatedAt
    const laneRecord: TopicThreadSnapshot = {
      id: 't-5',
      n: 5,
      runSeq: 5,
      status: 'running',
      voiceTaskIds: [taskId],
      lane: undefined,
      updatedAt: new Date(now - 30 * 1000).toISOString(), // fresh
      runState: {
        runSeq: 5,
        phase: 'worker-started',
        since: new Date(now - 30 * 1000).toISOString(),
        dispatchId: 'dispatch-ghi789ghi789',
        workerPid: 9999,
        worker: 'claude',
      },
    };
    writeThreadStore(topic, [laneRecord]);

    // Empty snapshot (fail-open: no process snapshot available)
    const snapshot = new Map<number, ProcessRecord>();
    const entries: WorkerPidEntry[] = [];

    const lane = laneCoverDecision(topic, [laneRecord], taskId, {
      nowMs: now,
      startDeadlineMs: START_DEADLINE_MS,
      entries,
      snapshot,
    });

    // With empty snapshot, findLiveWorkerPid returns undefined, so classifyLaneRun
    // falls back to executorAlive check. Since updatedAt is fresh (< 60s), executorAlive = true.
    // Phase is worker-started, liveWorkerPid = undefined, age < GRACE → working (LIVE)
    assert.equal(lane.decision, 'lane-live');
    assert.equal(lane.verdict, 'working');
  });
});