import './test-env-guard.js';
import { describe, it, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { writeFile, mkdir } from 'fs/promises';
import { join } from 'path';
import { tmpdir } from 'os';
import { createTempPaHome, createTempConfig, createTempSecrets, cleanup } from './helpers.js';
import { flushLog } from '../src/lib/log.js';
import { runWithFailover, WORKER_ALREADY_ACTIVE_ERROR } from '../src/workers.js';
import { addWorkerPid, removeWorkerPid } from '../src/worker-pids.js';

/**
 * Concurrent-dispatch hold (2026-11-02, background-handoff-audit incident 2):
 * a follow-up dispatched at a conversation resource whose previous worker is
 * STILL LIVE hits the DDS-C deterministic refusal (WORKER_ALREADY_ACTIVE_ERROR)
 * inside executeWorker. The refusal is RESOURCE-scoped — no other worker in the
 * ladder can win it — so the ladder must HOLD behind the live dispatch
 * (bounded retry with backoff on the SAME worker) instead of burning failover
 * attempts on it. Invariant pinned here: a same-resource follow-up during a
 * live dispatch either lands behind it or returns the refusal after a bounded
 * wait WITHOUT trying other workers; a genuinely different resource is never
 * affected.
 */

let tempDir: string;
let scriptDir: string;

beforeEach(async () => {
  tempDir = await createTempPaHome();
  scriptDir = join(tmpdir(), `pa-test-hold-scripts-${Date.now()}`);
  await mkdir(scriptDir, { recursive: true });
});

afterEach(async () => {
  delete process.env.PA_CONCURRENT_HOLD_MAX_MS;
  delete process.env.PA_CONCURRENT_HOLD_BACKOFF_MS;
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

/** Register a live worker-pids entry for `resource` whose pid is provably
 *  alive (this test process) — the same shape a real live dispatch leaves, and
 *  exactly what the DDS-C probe in executeWorker reads. */
async function registerLiveDispatch(resource: string): Promise<void> {
  await addWorkerPid({
    pid: process.pid,
    spawnedBy: process.pid,
    worker: 'previous_w',
    skill: resource,
    startedAt: new Date().toISOString(),
  });
}

function withHoldEnv(maxMs: number, backoffMs: number): void {
  process.env.PA_CONCURRENT_HOLD_MAX_MS = String(maxMs);
  process.env.PA_CONCURRENT_HOLD_BACKOFF_MS = String(backoffMs);
}

describe('runWithFailover — concurrent-dispatch hold (same-resource follow-up)', () => {
  it('lands a follow-up dispatched while the previous worker is still live: holds, then answers when it settles', async () => {
    // The incident: the follow-up at the busy thread resource failed over
    // through the whole ladder in ~4s and returned the refusal. The resource
    // frees ~400ms in (the live dispatch settles); the hold must ride it out
    // and the FIRST worker's real answer must land — no hop to w2, ever.
    const resource = 'topic-hold-1';
    const okScript = await writeScript('hold-ok.js', 'process.stdout.write("from w1 after hold");');
    const backupScript = await writeScript('hold-backup.js', 'process.stdout.write("w2 must never run");');
    await createTempSecrets(tempDir, '');
    await createTempConfig(tempDir, [
      { name: 'w1', command: 'node', args: [okScript], check: 'echo ok', priority: 1, rate_limit_patterns: [] },
      { name: 'w2', command: 'node', args: [backupScript], check: 'echo ok', priority: 2, rate_limit_patterns: [] },
    ]);
    await registerLiveDispatch(resource);
    // The live dispatch settles at ~400ms — START the removal then (deferring
    // only the await would unlink immediately and vacuously skip the refusal).
    setTimeout(() => { void removeWorkerPid(process.pid); }, 400);

    withHoldEnv(10_000, 100);
    const switches: string[] = [];
    const t0 = Date.now();
    const { result, worker } = await runWithFailover('follow-up question', {
      timeout: 10,
      resource,
      onWorkerSwitch: async (p) => { switches.push(`${p.from}->${p.to}:${p.kind}`); },
    });
    const elapsed = Date.now() - t0;

    assert.equal(result.success, true, `the held follow-up must land once the live dispatch settles; got: ${result.error}`);
    assert.equal(worker, 'w1');
    assert.ok(result.output.includes('from w1 after hold'));
    assert.deepEqual(switches, [], 'a same-resource hold is not a failover — no hop may be recorded or carded');
    assert.ok(elapsed >= 400, `the hold must actually wait for the live dispatch, not pass through instantly; took ${elapsed}ms`);
  });

  it('bounded: a still-live dispatch returns the refusal after the hold budget WITHOUT burning failover attempts', async () => {
    // The entry stays live for the whole test. The hold must exhaust its
    // budget and return the refusal from w1 only — w2 cannot win a
    // resource-scoped refusal, so hopping to it is pure waste (the incident's
    // "~4s both-attempts-dead" shape).
    const resource = 'topic-hold-2';
    const okScript = await writeScript('hold2-ok.js', 'process.stdout.write("from w1");');
    const backupScript = await writeScript('hold2-backup.js', 'process.stdout.write("w2 must never run");');
    await createTempSecrets(tempDir, '');
    await createTempConfig(tempDir, [
      { name: 'w1', command: 'node', args: [okScript], check: 'echo ok', priority: 1, rate_limit_patterns: [] },
      { name: 'w2', command: 'node', args: [backupScript], check: 'echo ok', priority: 2, rate_limit_patterns: [] },
    ]);
    await registerLiveDispatch(resource);

    withHoldEnv(600, 100);
    const switches: string[] = [];
    const t0 = Date.now();
    const { result, worker } = await runWithFailover('follow-up question', {
      timeout: 10,
      resource,
      onWorkerSwitch: async (p) => { switches.push(`${p.from}->${p.to}:${p.kind}`); },
    });
    const elapsed = Date.now() - t0;

    assert.equal(result.success, false);
    assert.equal(result.error, WORKER_ALREADY_ACTIVE_ERROR);
    assert.equal(worker, 'w1', 'the refusal must come from the held worker, not a hop');
    assert.deepEqual(switches, [], 'no failover attempt may be burned on the same-resource refusal');
    // Bounded: the hold ran its budget, but did NOT run away.
    assert.ok(elapsed >= 550, `the hold must wait out its budget before giving up; took ${elapsed}ms`);
    assert.ok(elapsed < 10_000, `the hold must be bounded; took ${elapsed}ms`);
    // A busy resource is not a fleet outage — no exhaustion page may fire on
    // the hold's expiry (the caller's own failure surface covers visibility).
    assert.equal(result.alreadyAlertedPaSupport, undefined);
  });

  it('noFallback keeps the deterministic refusal: no hold, no wait', async () => {
    const resource = 'topic-hold-3';
    const okScript = await writeScript('hold3-ok.js', 'process.stdout.write("from w1");');
    await createTempSecrets(tempDir, '');
    await createTempConfig(tempDir, [
      { name: 'w1', command: 'node', args: [okScript], check: 'echo ok', priority: 1, rate_limit_patterns: [] },
    ]);
    await registerLiveDispatch(resource);

    withHoldEnv(60_000, 100);
    const t0 = Date.now();
    const { result } = await runWithFailover('single-shot question', {
      timeout: 10,
      resource,
      noFallback: true,
    });
    const elapsed = Date.now() - t0;

    assert.equal(result.success, false);
    assert.equal(result.error, WORKER_ALREADY_ACTIVE_ERROR);
    assert.ok(elapsed < 5_000, `noFallback must return the refusal immediately, not hold; took ${elapsed}ms`);
  });

  it('a busy resource never blocks a genuinely different resource', async () => {
    const busy = 'topic-hold-busy';
    const other = 'topic-hold-other';
    const okScript = await writeScript('hold4-ok.js', 'process.stdout.write("from w1");');
    await createTempSecrets(tempDir, '');
    await createTempConfig(tempDir, [
      { name: 'w1', command: 'node', args: [okScript], check: 'echo ok', priority: 1, rate_limit_patterns: [] },
    ]);
    await registerLiveDispatch(busy);

    withHoldEnv(60_000, 100);
    const { result } = await runWithFailover('unrelated turn', {
      timeout: 10,
      resource: other,
    });

    assert.equal(result.success, true, 'the intentional same-resource refusal must not leak onto other resources');
    assert.ok(result.output.includes('from w1'));
  });
});

// WL-3 (2026-11-11 dispatch-self-adoption wave): the post-hold DDS-C refusal is
// resource contention, never a worker fault — it must come back stamped
// `workerHoldExpired` so the lane executor parks the task on the revival
// ladder instead of closing it failed (the incident's three red voice cards).
describe('runWithFailover — concurrent-dispatch hold stamps workerHoldExpired on expiry (WL-3)', () => {
  it('bounded: the expired hold refusal returns stamped workerHoldExpired, error string unchanged', async () => {
    const resource = 'topic-hold-stamp';
    const okScript = await writeScript('hold-stamp-ok.js', 'process.stdout.write("from w1");');
    await createTempSecrets(tempDir, '');
    await createTempConfig(tempDir, [
      { name: 'w1', command: 'node', args: [okScript], check: 'echo ok', priority: 1, rate_limit_patterns: [] },
    ]);
    await registerLiveDispatch(resource);

    withHoldEnv(600, 100);
    const { result, worker } = await runWithFailover('follow-up question', {
      timeout: 10,
      resource,
    });

    assert.equal(result.success, false);
    assert.equal(result.error, WORKER_ALREADY_ACTIVE_ERROR, 'the refusal string is unchanged — the stamp is the discriminator');
    assert.equal(worker, 'w1');
    // Read through an intersection so this file compiles against the PRE-FIX
    // dist (the can-fail RED must run, not fail on a missing field) — the
    // failover-model-cap-hold.test.ts capStamp idiom. Post-fix CommandResult
    // carries the field natively.
    const stamp = (result as typeof result & { workerHoldExpired?: boolean }).workerHoldExpired;
    assert.equal(stamp, true, 'hold expiry must stamp workerHoldExpired so the task parks instead of failing');
  });
});
