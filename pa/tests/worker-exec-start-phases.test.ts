import './test-env-guard.js';

import { describe, it, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { writeFile, mkdir, chmod, readFile } from 'fs/promises';
import { join } from 'path';
import { tmpdir } from 'os';
import { createTempPaHome, createTempSecrets, cleanup } from './helpers.js';
import { executeWorker } from '../src/workers.js';
import { _setStateMtimeForTest, _setDispatchWindowDepsForTest } from '../src/worker-exec.js';
import { flushLog } from '../src/lib/log.js';
import type { WorkerConfig, DispatchPhaseEvent } from '../src/types.js';

// dispatch-durability 2026-10-22 WP-1: executeWorker must surface the dispatch
// start phases through RunOptions.onDispatchPhase and log a
// `dispatch start phases` info row (module `worker-exec`) carrying the §4.3
// fields. The can-fail for P1 is recorded against a build that has the type
// (types.ts) and the state-mtime test seam but NOT the phase instrumentation
// in executeWorker — phases stay empty and no log row is emitted.

const NUMERIC_FIELDS = ['lockWaitMs', 'slotWaitMs', 'windowMs', 'argsMs', 'teeMs', 'prepMs', 'totalMs'];

let tempDir: string;
let scriptDir: string;

beforeEach(async () => {
  tempDir = await createTempPaHome();
  await createTempSecrets(tempDir, '');
  scriptDir = join(tmpdir(), `pa-test-start-phases-${Date.now()}`);
  await mkdir(scriptDir, { recursive: true });
  _setStateMtimeForTest(null);
  _setDispatchWindowDepsForTest(null);
});

afterEach(async () => {
  _setStateMtimeForTest(null);
  _setDispatchWindowDepsForTest(null);
  await flushLog();
  await cleanup(tempDir);
  const { rm } = await import('fs/promises');
  try { await rm(scriptDir, { recursive: true, force: true }); } catch {}
});

function makeWorker(overrides: Partial<WorkerConfig> = {}): WorkerConfig {
  return {
    name: 'startphase',
    command: 'startphase',
    args: [],
    check: 'echo ok',
    rate_limit_patterns: [],
    priority: 1,
    input_mode: 'arg',
    check_timeout: 5,
    ...overrides,
  };
}

async function writeStub(baseName: string, body: string): Promise<string> {
  const path = join(scriptDir, `${baseName}.cmd`);
  if (process.platform === 'win32') {
    await writeFile(path, `@echo off\r\n${body}\r\n`, 'utf8');
  } else {
    await writeFile(path, `#!/bin/sh\n${body}\n`, 'utf8');
    await chmod(path, 0o755);
  }
  return path;
}

async function readDispatchStartRow(timeoutMs = 10000): Promise<Record<string, unknown> | undefined> {
  const home = process.env.PA_HOME as string;
  const logFile = join(home, 'app.log.jsonl');
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    await flushLog();
    try {
      const raw = await readFile(logFile, 'utf8');
      const rows = raw.split('\n').filter(Boolean).map((l) => JSON.parse(l) as Record<string, unknown>);
      const row = rows.find((r) => r.message === 'dispatch start phases');
      if (row) return row;
    } catch {
      /* not written yet */
    }
    await new Promise((r) => setTimeout(r, 50));
  }
  return undefined;
}

describe('worker-exec: dispatch start phases (WP-1)', () => {
  it('P1: a clean stub run emits phases starting -> worker-started and one dispatch start phases row', async () => {
    const stubPath = await writeStub('startphase', 'echo START_PHASES_PROBE');
    const worker = makeWorker({ command: stubPath, args: [] });
    const phases: DispatchPhaseEvent[] = [];
    const result = await executeWorker(worker, 'START_PHASES_PROBE clean run', {
      timeout: 30,
      onDispatchPhase: (ev) => { phases.push(ev); },
    });
    assert.equal(result.success, true, 'clean stub run succeeds');
    assert.ok(result.output.includes('START_PHASES_PROBE'), 'output delivered');
    assert.deepEqual(
      phases.map((p) => p.phase),
      ['starting', 'worker-started'],
      'phases emitted in order starting -> worker-started',
    );
    const startingPhase = phases[0]!;
    const startedPhase = phases[1]!;
    assert.equal(startingPhase.dispatchId, startedPhase.dispatchId, 'both carry the same dispatchId');
    assert.ok(typeof startedPhase.pid === 'number', 'worker-started.pid is a number');
    const row = await readDispatchStartRow();
    assert.ok(row, 'a dispatch start phases info row exists');
    for (const f of NUMERIC_FIELDS) {
      const v = row![f];
      assert.ok(typeof v === 'number' && Number.isFinite(v) && v >= 0, `field ${f} is a finite number >= 0`);
    }
    assert.ok(typeof row!.childPid === 'number' && (row!.childPid as number) >= 0, 'childPid is a non-negative number');
    assert.equal(row!.childPid, startedPhase.pid, 'worker-started.pid equals the row childPid');
    assert.equal(typeof row!.resource, 'string');
    assert.equal(typeof row!.dispatchId, 'string');
    assert.equal(typeof row!.worker, 'string');
  });

  it('R1-post: the spawn path no longer scans the state dir (WP-2)', async () => {
    const stateDir = join(tempDir, 'state');
    await mkdir(stateDir, { recursive: true });
    const stubPath = await writeStub('startphase', 'echo STATE_SCAN_PROBE');
    const worker = makeWorker({ command: stubPath, args: [], state_dir: stateDir });
    _setStateMtimeForTest(async () => { await new Promise((r) => setTimeout(r, 5000)); return null; });
    const result = await executeWorker(worker, 'STATE_SCAN_PROBE scan-block run', { timeout: 30 });
    assert.equal(result.success, true);
    const row = await readDispatchStartRow();
    assert.ok(row, 'dispatch start phases row exists');
    assert.ok((row!.prepMs as number) < 1500, 'prepMs < 1500 — the spawn no longer waits on a state scan');
    assert.ok(!('stateScanMs' in row!), 'stateScanMs field removed by WP-2');
  });

  it('P2: a throwing onDispatchPhase does not break the run', async () => {
    const stubPath = await writeStub('startphase', 'echo THROW_PHASES_PROBE');
    const worker = makeWorker({ command: stubPath, args: [] });
    const result = await executeWorker(worker, 'THROW_PHASES_PROBE clean run', {
      timeout: 30,
      onDispatchPhase: () => { throw new Error('boom'); },
    });
    assert.equal(result.success, true, 'run survives a throwing onDispatchPhase callback');
    assert.ok(result.output.includes('THROW_PHASES_PROBE'), 'output delivered untouched');
  });
});
