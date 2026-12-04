import './test-env-guard.js';

import { describe, it, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { writeFile, mkdir, readFile } from 'fs/promises';
import { existsSync } from 'fs';
import { join } from 'path';
import { tmpdir } from 'os';
import { createTempPaHome, createTempSecrets, cleanup } from './helpers.js';
import { executeWorker, acquireWorkerSlot, _setDispatchWindowDepsForTest } from '../src/worker-exec.js';
import { _setDepsForTest, _resetForTest } from '../src/lib/dynamic-slots.js';
import type { WorkerConfig, RunOptions, DispatchPhaseEvent } from '../src/types.js';
import type { PressureSample } from '../src/lib/pressure-sample.js';
import type { DispatchWindow, CloseResult } from '../src/lib/worker-edit-audit.js';

// dispatch-durability 2026-10-22 WP-5 (D8): a dispatch is ADMITTED only when
// the measured commit headroom is at or above its class floor (operator 1024 MB,
// background 3072 MB). A denied dispatch never takes a worker slot — it reports
// a 'waiting-memory' wait and, when the floor is never met, fails with the
// memory-specific error instead of the slot-busy one.
//
// The can-fail neuter is MA1-neuter: with PA_ADMIT_COMMIT_FLOOR_BACKGROUND_MB=0
// the gate is off, the slot IS acquired, and MA1's assertion ("never takes a
// slot") cannot hold.

let tempDir: string;
let scriptDir: string;

const noSleep = async (): Promise<void> => {};

function sample(commitFreeMb: number | null): PressureSample {
  return { physFreeMb: null, cpuPct: null, diskQueue: null, commitFreeMb, sampledAtMs: Date.now() };
}

beforeEach(async () => {
  tempDir = await createTempPaHome();
  await createTempSecrets(tempDir, '');
  scriptDir = join(tmpdir(), `pa-test-slot-admission-${Date.now()}-${Math.random().toString(16).slice(2)}`);
  await mkdir(scriptDir, { recursive: true });
  // The floors are pinned explicitly to the pre-2026-10-23 values
  // (1024 / 3072) because the shipped defaults were lowered to 512 / 0 by
  // operator decision; the new defaults are pinned in memory-admission.test.ts.
  process.env.PA_ADMIT_COMMIT_FLOOR_OPERATOR_MB = '1024';
  process.env.PA_ADMIT_COMMIT_FLOOR_BACKGROUND_MB = '3072';
  _setDispatchWindowDepsForTest(null);
});

afterEach(async () => {
  _resetForTest();
  delete process.env.PA_ADMIT_COMMIT_FLOOR_OPERATOR_MB;
  delete process.env.PA_ADMIT_COMMIT_FLOOR_BACKGROUND_MB;
  _setDispatchWindowDepsForTest(null);
  await cleanup(tempDir);
  const { rm } = await import('fs/promises');
  try { await rm(scriptDir, { recursive: true, force: true }); } catch { /* best effort */ }
});

function makeWorker(overrides: Partial<WorkerConfig> = {}): WorkerConfig {
  return {
    name: 'slotadmit',
    command: 'slotadmit',
    args: [],
    check: 'echo ok',
    rate_limit_patterns: [],
    priority: 1,
    input_mode: 'arg',
    check_timeout: 5,
    ...overrides,
  };
}

async function writeStub(baseName: string, marker: string): Promise<string> {
  const path = join(scriptDir, `${baseName}.cmd`);
  if (process.platform === 'win32') {
    await writeFile(path, `@echo off\r\necho SPAWNED>>"${marker}"\r\n`, 'utf8');
  } else {
    await writeFile(path, `#!/bin/sh\necho SPAWNED >> "${marker}"\n`, 'utf8');
    const { chmod } = await import('fs/promises');
    await chmod(path, 0o755);
  }
  return path;
}

async function markerLines(marker: string): Promise<string[]> {
  if (!existsSync(marker)) return [];
  const raw = await readFile(marker, 'utf8');
  return raw.split('\n').filter(Boolean);
}

function fakeWindow(id: string, dispatchId: string, resource: string, provider: string): DispatchWindow {
  return {
    id,
    resource,
    worker: null,
    startedAt: Date.now(),
    botPid: process.pid,
    before: { headSha: '', entries: {} },
    reservedAtStart: [],
    dispatchId,
    provider,
    ownerTopic: null,
  };
}

describe('worker slot: commit-headroom admission (WP-5)', () => {
  it('MA1: a background dispatch below the commit floor never takes a slot', async () => {
    _setDepsForTest({ readSample: () => sample(1500) });
    const attempted: string[] = [];
    const bb = {
      async acquireLock(resource: string): Promise<boolean> {
        attempted.push(resource);
        return true;
      },
    };
    const reasons: Array<{ reason?: string; detail?: { commitFreeMb: number; floorMb: number } }> = [];
    const h = await acquireWorkerSlot(
      'a',
      400,
      bb as never,
      noSleep,
      async (reason, detail) => { reasons.push({ reason, detail }); },
      { admissionClass: 'background' },
    );
    assert.equal(h, null, 'no slot was acquired');
    assert.ok(reasons.length > 0, 'the wait was reported');
    assert.ok(reasons.every((r) => r.reason === 'memory'), `every wait is a memory wait — got ${JSON.stringify(reasons.slice(0, 3))}`);
    assert.deepEqual(reasons[0]!.detail, { commitFreeMb: 1500, floorMb: 3072 }, 'the memory detail names the headroom and the floor');
    assert.ok(
      !attempted.some((r) => r.startsWith('worker-slot-')),
      `no worker slot was attempted — got ${JSON.stringify(attempted)}`,
    );
  });

  it('MA2: an operator dispatch above its floor takes the first slot', async () => {
    _setDepsForTest({ readSample: () => sample(1500) });
    const attempted: string[] = [];
    const bb = {
      async acquireLock(resource: string): Promise<boolean> {
        attempted.push(resource);
        return true;
      },
    };
    const h = await acquireWorkerSlot('a', 400, bb as never, noSleep, undefined, { admissionClass: 'operator' });
    assert.ok(h !== null && h !== 'disabled', 'a slot was acquired');
    assert.equal(h.slot, 'worker-slot-0');
    assert.ok(attempted.includes('worker-slot-0'), 'the first slot was attempted');
  });

  it('MA3: an operator dispatch waits for memory, then starts and spawns', async () => {
    const startedAt = Date.now();
    // Commit headroom below the operator floor for the first 1.5s, then above.
    _setDepsForTest({ readSample: () => sample(Date.now() - startedAt < 1500 ? 500 : 1500) });
    const marker = join(tempDir, 'marker.txt');
    const stubPath = await writeStub('ma3', marker);
    _setDispatchWindowDepsForTest({
      openWindow: async (opts) => fakeWindow('w-ma300000001', opts.dispatchId!, opts.resource, opts.provider!),
      closeWindow: async (): Promise<CloseResult> => ({ findings: [], notified: false, concurrentWindows: 0 }),
    });
    const phases: DispatchPhaseEvent[] = [];
    const opts: RunOptions = {
      timeout: 30,
      resource: 'pwa-0_0-th9',
      onDispatchPhase: (ev) => { phases.push(ev); },
    };
    const result = await executeWorker(makeWorker({ command: stubPath }), 'MA3 probe', opts);
    assert.equal(result.success, true, 'the dispatch runs once headroom returns');
    assert.deepEqual(
      phases.map((p) => p.phase),
      ['waiting-memory', 'starting', 'worker-started'],
      'the memory wait is reported before the start',
    );
    const memoryPhase = phases[0]!;
    assert.equal(memoryPhase.commitFreeMb, 500, 'the memory phase carries the measured headroom');
    assert.equal(memoryPhase.floorMb, 1024, 'the memory phase carries the operator floor');
    assert.equal((await markerLines(marker)).length, 1, 'exactly one spawn happened');
  });

  it('MA4: a background dispatch that never gets headroom fails with the memory error', async () => {
    _setDepsForTest({ readSample: () => sample(1500) });
    const marker = join(tempDir, 'marker.txt');
    const stubPath = await writeStub('ma4', marker);
    _setDispatchWindowDepsForTest({
      openWindow: async (opts) => fakeWindow('w-ma400000001', opts.dispatchId!, opts.resource, opts.provider!),
      closeWindow: async (): Promise<CloseResult> => ({ findings: [], notified: false, concurrentWindows: 0 }),
    });
    const result = await executeWorker(makeWorker({ command: stubPath }), 'MA4 probe', {
      timeout: 3,
      resource: 'skill-x',
    });
    assert.equal(result.success, false, 'the dispatch never starts');
    assert.ok(
      String(result.error ?? '').startsWith('Waited 3s for memory'),
      `the memory error is returned — got ${String(result.error)}`,
    );
    assert.deepEqual(await markerLines(marker), [], 'no worker was spawned');
  });

  it('MA1-neuter: with the background floor at 0 the gate is off and the slot IS acquired', async () => {
    process.env.PA_ADMIT_COMMIT_FLOOR_BACKGROUND_MB = '0';
    _setDepsForTest({ readSample: () => sample(1500) });
    const attempted: string[] = [];
    const bb = {
      async acquireLock(resource: string): Promise<boolean> {
        attempted.push(resource);
        return true;
      },
    };
    const h = await acquireWorkerSlot('a', 400, bb as never, noSleep, undefined, { admissionClass: 'background' });
    assert.ok(h !== null && h !== 'disabled', 'the gate is off: the slot IS acquired');
    assert.equal(h.slot, 'worker-slot-0');
    assert.ok(attempted.includes('worker-slot-0'), 'MA1\'s "never takes a slot" assertion cannot hold here');
  });
});
