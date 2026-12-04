import './test-env-guard.js';
import { describe, it, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { writeFile, mkdir } from 'fs/promises';
import { join } from 'path';
import { tmpdir } from 'os';
import { createTempPaHome, createTempConfig, createTempSecrets, cleanup } from './helpers.js';
import { flushLog } from '../src/lib/log.js';
import { runWithFailover } from '../src/workers.js';
import { addWorkerPid, removeWorkerPid } from '../src/worker-pids.js';
import { readLiveAsyncWork } from '../src/lib/observations.js';

/**
 * WP-1-park test — failover consults the async-work registry: a live tracked run means "park, don't hop"
 * 
 * Tests the contract:
 * 1. voice-inbox task dispatch + candidate fails + matching live registry row → cascade returns parkedBehindTrackedRun: true, second candidate never attempted
 * 2. voice-inbox task dispatch + candidate fails + NO matching registry row → next candidate IS attempted exactly as today
 * 3. non-voice-inbox task dispatch → identical to today, no consult
 */

let tempDir: string;
let scriptDir: string;

beforeEach(async () => {
  tempDir = await createTempPaHome();
  scriptDir = join(tmpdir(), `pa-test-park-${Date.now()}`);
  await mkdir(scriptDir, { recursive: true });
});

afterEach(async () => {
  await cleanup(tempDir);
  const { rm } = await import('fs/promises');
  try { await rm(scriptDir, { recursive: true, force: true }); } catch {}
  await flushLog();
});

async function writeScript(name: string, code: string): Promise<string> {
  const path = join(scriptDir, name);
  await writeFile(path, code, 'utf8');
  return path;
}

/** Mock a live registry row for a specific task id — written in the lane
 *  writer's exact ObservationRecord format to the observations directory
 *  that readLiveAsyncWork reads (observationsDir() = paHome()/observations). */
async function mockLiveRegistry(taskId: string): Promise<void> {
  const dispatchId = `lane-test-${Date.now()}`;
  const dispatchPath = join(tempDir, 'observations', `dispatch-${dispatchId}.jsonl`);
  await mkdir(join(tempDir, 'observations'), { recursive: true });
  const now = new Date().toISOString();
  const row = {
    ts: now,
    kind: 'observed',
    source: 'window',
    provider: 'lane',
    session: `lane:${dispatchId}`,
    pid: process.pid,
    dispatchId,
    note: `running:${taskId}`,
    paths: [`@dispatch:lane-${dispatchId}`],
  };
  await writeFile(dispatchPath, `${JSON.stringify(row)}\n`, 'utf8');
}

/** Clear the registry by emptying the observations directory. */
async function clearRegistry(): Promise<void> {
  const obsDir = join(tempDir, 'observations');
  const { rm } = await import('fs/promises');
  try { await rm(obsDir, { recursive: true, force: true }); } catch {}
}

/** Helper to set up a config with voiceTaskIds */
async function createConfigWithVoiceTaskIds(
  tempDir: string,
  w1Code: string,
  w2Code: string,
  voiceTaskIds: string[]
): Promise<void> {
  await createTempSecrets(tempDir, '');
  await createTempConfig(tempDir, [
    { name: 'w1', command: 'node', args: [w1Code], check: 'echo ok', priority: 1, rate_limit_patterns: [] },
    { name: 'w2', command: 'node', args: [w2Code], check: 'echo ok', priority: 2, rate_limit_patterns: [] },
  ]);
}

describe('runWithFailover — WP-1-park failover registry consult', () => {
  it('voice-inbox dispatch with failure + live registry row parks (i)', async () => {
    // Setup: voice-inbox dispatch with a hex task id (parseable by parseAsyncNote)
    const voiceTaskId = 'vi-abcdef123456';
    const w1Code = await writeScript('w1-park.js', 'process.stdout.write("from w1\\n"); process.exit(1);');
    const w2Code = await writeScript('w2-park.js', 'process.stdout.write("from w2\\n");');
    await createConfigWithVoiceTaskIds(tempDir, w1Code, w2Code, [voiceTaskId]);
    await mockLiveRegistry(voiceTaskId);

    // Dispatch: voice-inbox task should park and never try w2
    const switches: string[] = [];
    const { result, worker } = await runWithFailover('voice-inbox question', {
      timeout: 10,
      voiceTaskIds: [voiceTaskId],
      onWorkerSwitch: async (p) => { switches.push(`${p.from}->${p.to}:${p.kind}`); },
    });

    // Verification: should be parked (failed with parkedBehindTrackedRun flag)
    assert.equal(result.success, false, 'first worker should fail');
    assert.equal(worker, 'w1', 'should be w1 even after failure — second candidate never attempted');
    assert.equal(result.parkedBehindTrackedRun, true, 'should be marked as parked');
    assert.deepEqual(switches, [], 'no failover hop should have been recorded');
  });

  it('voice-inbox dispatch with failure + NO live registry row falls back (ii)', async () => {
    // Setup: voice-inbox dispatch with a hex task id
    const voiceTaskId = 'vi-abcdef123456';
    const w1Code = await writeScript('w1-park2.js', 'process.stdout.write("from w1\\n"); process.exit(1);');
    const w2Code = await writeScript('w2-park2.js', 'process.stdout.write("from w2\\n");');
    await createConfigWithVoiceTaskIds(tempDir, w1Code, w2Code, [voiceTaskId]);
    await clearRegistry(); // No live registry rows

    // Dispatch: should fail on w1 and hop to w2 (normal failover)
    const switches: string[] = [];
    const { result, worker } = await runWithFailover('voice-inbox question', {
      timeout: 10,
      voiceTaskIds: [voiceTaskId],
      onWorkerSwitch: async (p) => { switches.push(`${p.from}->${p.to}:${p.kind}`); },
    });

    // Verification: should succeed on w2
    assert.equal(result.success, true, 'should succeed on second worker');
    assert.equal(worker, 'w2', 'should be w2');
    assert.equal(result.parkedBehindTrackedRun, undefined, 'should not be marked as parked');
    assert.equal(switches.length, 1, 'should have one failover hop');
    assert.ok(switches[0].includes('w1->w2:failure'), 'should be failure type');
  });

  it('non-voice-inbox dispatch is byte-identical to today (iii)', async () => {
    // Setup: regular dispatch (no voiceTaskIds)
    const w1Code = await writeScript('w1-park3.js', 'process.stdout.write("from w1\\n"); process.exit(1);');
    const w2Code = await writeScript('w2-park3.js', 'process.stdout.write("from w2\\n");');
    await createConfigWithVoiceTaskIds(tempDir, w1Code, w2Code, []);

    // Dispatch: should behave exactly as before (no registry consult)
    const switches: string[] = [];
    const { result, worker } = await runWithFailover('regular question', {
      timeout: 10,
      onWorkerSwitch: async (p) => { switches.push(`${p.from}->${p.to}:${p.kind}`); },
    });

    // Verification: should succeed on w2 (no registry consult)
    assert.equal(result.success, true, 'should succeed on second worker');
    assert.equal(worker, 'w2', 'should be w2');
    assert.equal(result.parkedBehindTrackedRun, undefined, 'should not be marked as parked');
    assert.equal(switches.length, 1, 'should have one failover hop');
    assert.ok(switches[0].includes('w1->w2:failure'), 'should be failure type');
  });
});
