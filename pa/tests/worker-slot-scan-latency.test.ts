import './test-env-guard.js';

import { describe, it, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { writeFile } from 'fs/promises';
import { join } from 'path';
import { acquireWorkerSlot } from '../src/worker-exec.js';
import { blackboard } from '../src/blackboard.js';
import { _setDepsForTest, _resetForTest } from '../src/lib/dynamic-slots.js';
import { createTempPaHome, cleanup } from './helpers.js';

// AF-01 (audit-fix wave): the worker-slot scan probes each slot ONCE, with no
// retry sleep. The old code passed timeoutMs=50 to acquireLock, which paid a
// full 1 s internal retry sleep on every busy slot — k busy slots ahead of the
// free one cost about k seconds. The fix passes timeoutMs=0: acquireLock's
// first pass always runs, and its retry sleep fires only while budget remains,
// so a zero budget returns a busy verdict at once. These tests drive the REAL
// blackboard (real acquireLock, real readData) against a temp PA_HOME.

let tempDir: string;

beforeEach(async () => {
  tempDir = await createTempPaHome();
  _setDepsForTest({ readSample: () => null, cpuCount: () => 12 });
  process.env.PA_MAX_CONCURRENT_WORKERS = '4';
});

afterEach(async () => {
  _resetForTest();
  delete process.env.PA_MAX_CONCURRENT_WORKERS;
  await cleanup(tempDir);
});

/** Hold slots worker-slot-0 … worker-slot-<k-1> in the REAL blackboard file:
 * one row per slot with a live pid (this test process), a fresh heartbeat and
 * a different contextId — same pid + different context blocks (blackboard.ts
 * re-entrance check), so acquireLock reports each slot busy without any
 * mocked lock logic. */
async function holdSlots(k: number): Promise<void> {
  const rows = [];
  for (let i = 0; i < k; i++) {
    rows.push({
      resource: `worker-slot-${i}`,
      agent: 'held-elsewhere',
      pid: process.pid,
      heartbeat: new Date().toISOString(),
      contextId: 'held-elsewhere',
    });
  }
  await writeFile(join(tempDir, 'blackboard.json'), JSON.stringify({ active_locks: rows }, null, 2), 'utf8');
}

interface RecordedCall { resource: string; ms: number; ok: boolean }

/** Delegate to the REAL blackboard.acquireLock, recording each call. */
function makeRecordingBb(record: RecordedCall[]) {
  return {
    async acquireLock(resource: string, agent: string, pid: number, timeoutMs: number, contextId: string): Promise<boolean> {
      const t0 = Date.now();
      const ok = await blackboard.acquireLock(resource, agent, pid, timeoutMs, contextId);
      record.push({ resource, ms: Date.now() - t0, ok });
      return ok;
    },
  };
}

/** Wrap the real readData for the test's duration; returns the counter and a
 * restore function (also safe to call in finally). */
function countReads(): { count: () => number; restore: () => void } {
  const bbAny = blackboard as unknown as Record<string, unknown>;
  const orig = bbAny.readData as (...a: unknown[]) => Promise<unknown>;
  let reads = 0;
  bbAny.readData = async function (this: unknown, ...a: unknown[]) {
    reads++;
    return orig.apply(this, a);
  };
  return {
    count: () => reads,
    restore: () => { bbAny.readData = orig; },
  };
}

const noSleep = async () => {};

describe('worker slot scan latency (AF-01)', () => {
  it('WS1: three busy slots ahead of the free one cost no retry sleep', async () => {
    await holdSlots(3);
    const record: RecordedCall[] = [];
    const bb = makeRecordingBb(record);
    const t0 = Date.now();
    const h = await acquireWorkerSlot('t', 1000, bb as any, noSleep);
    const total = Date.now() - t0;
    assert.ok(h !== null && h !== 'disabled');
    assert.equal((h as { slot: string }).slot, 'worker-slot-3');
    assert.deepEqual(record.map((c) => c.resource), [
      'worker-slot-0', 'worker-slot-1', 'worker-slot-2', 'worker-slot-3',
    ]);
    for (const c of record.slice(0, 3)) {
      assert.ok(c.ms < 500, `a busy slot attempt must not pay the 1 s retry sleep (took ${c.ms} ms)`);
    }
    assert.ok(total < 1500, `the whole scan must finish without retry sleeps (took ${total} ms)`);
  });

  it('WS2: one store read per slot attempt (unchanged)', async () => {
    await holdSlots(3);
    const record: RecordedCall[] = [];
    const bb = makeRecordingBb(record);
    const reads = countReads();
    try {
      const h = await acquireWorkerSlot('t', 1000, bb as any, noSleep);
      assert.ok(h !== null && h !== 'disabled');
      assert.equal(reads.count(), 4, 'exactly one store read per acquireLock call (4 slots)');
      assert.equal(record.length, 4, 'exactly one acquireLock call per slot');
    } finally {
      reads.restore();
    }
  });

  it('WS3: every slot busy — one attempt per slot, then null', async () => {
    await holdSlots(4);
    const record: RecordedCall[] = [];
    const bb = makeRecordingBb(record);
    const reads = countReads();
    try {
      const h = await acquireWorkerSlot('t', 1, bb as any, noSleep);
      assert.equal(h, null);
      assert.equal(record.length, 4, 'exactly one attempt per busy slot, then give up');
      assert.equal(reads.count(), 4, 'exactly one store read per slot attempt');
    } finally {
      reads.restore();
    }
  });
});
