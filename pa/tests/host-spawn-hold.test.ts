import './test-env-guard.js';
import { describe, it, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { writeFile, mkdir } from 'fs/promises';
import { join } from 'path';
import { tmpdir } from 'os';
import { createTempPaHome, createTempConfig, createTempSecrets, cleanup } from './helpers.js';
import { flushLog } from '../src/lib/log.js';
import { runWithFailover, isHostSpawnFailureResult, _setHostSpawnHoldExecForTest } from '../src/workers.js';
import { executeWorker as realExecuteWorker } from '../src/worker-exec.js';
import type { CommandResult, WorkerConfig, RunOptions } from '../src/types.js';

/**
 * Host-spawn hold (2026-11-03): a HOST-scoped spawn failure — the OS could not
 * start the child shell at all (spawn cmd.exe ENOENT/EACCES) — is not a worker
 * failure. Every ladder candidate spawns through the same cmd.exe, so failing
 * over on it burns the whole ladder on one transient host condition (the
 * incident class: "Failed to start agy: spawn C:\WINDOWS\system32\cmd.exe
 * ENOENT"). Invariants pinned here:
 *   - the classifier matches ONLY the spawn layer's failure shape (the
 *     "Failed to start <worker>: ..." error from executeWorker's child error
 *     path, or the libuv -4058 code) — a worker's own ENOENT in its output at
 *     exit 1 is an ordinary failure and must never match;
 *   - runWithFailover HOLDS on the same worker (bounded by
 *     PA_HOST_SPAWN_HOLD_MAX_MS, backoff PA_HOST_SPAWN_HOLD_BACKOFF_MS) and
 *     lands on it once the host condition clears — no hop, ever;
 *   - on budget expiry it falls through to the NEXT ladder candidate;
 *   - an ordinary exit-1 failure never holds;
 *   - noFallback returns the failure immediately (no hold attempts);
 *   - a caller cancellation mid-hold returns the last result without further
 *     re-attempts.
 *
 * Why the exec seam: a REAL host-spawn ENOENT is not reachable in-process —
 * checkWorker's availability probe also spawns through cmd.exe, so breaking
 * ComSpec in a test marks every candidate unavailable BEFORE the ladder even
 * reaches an attempt. The seam swaps the execute function for the attempt that
 * can trigger the hold (and the hold's retries); the availability probe and
 * every delegated "real" execution below stay fully real.
 */

let tempDir: string;
let scriptDir: string;

beforeEach(async () => {
  tempDir = await createTempPaHome();
  scriptDir = join(tmpdir(), `pa-test-hold-scripts-${Date.now()}-${Math.floor(Math.random() * 10_000)}`);
  await mkdir(scriptDir, { recursive: true });
});

afterEach(async () => {
  delete process.env.PA_HOST_SPAWN_HOLD_MAX_MS;
  delete process.env.PA_HOST_SPAWN_HOLD_BACKOFF_MS;
  _setHostSpawnHoldExecForTest(null);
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

/** The exact failure shape executeWorker's spawn-error path produces. */
function hostSpawnFailure(workerName: string): CommandResult {
  return {
    success: false,
    output: '',
    error: `Failed to start ${workerName}: spawn C:\\WINDOWS\\system32\\cmd.exe ENOENT`,
    exitCode: -1,
  };
}

type ExecFn = typeof realExecuteWorker;
type AttemptRecord = { worker: string; calls: number };

/**
 * Install an exec override over runWithFailover's attempt path: each call is
 * counted per worker, and `behavior(workerName)` decides what the attempt
 * returns — null delegates to the REAL executeWorker. Returns the per-worker
 * attempt counters for assertions.
 */
function installExecOverride(
  behavior: (workerName: string) => CommandResult | null,
): Record<string, AttemptRecord> {
  const counts: Record<string, AttemptRecord> = {};
  _setHostSpawnHoldExecForTest(((worker: WorkerConfig, prompt: string, options: RunOptions) => {
    const rec = counts[worker.name] ??= { worker: worker.name, calls: 0 };
    rec.calls++;
    const fake = behavior(worker.name);
    if (fake === null) return realExecuteWorker(worker, prompt, options);
    return Promise.resolve(fake);
  }) as ExecFn);
  return counts;
}

function withHoldEnv(maxMs: number, backoffMs: number): void {
  process.env.PA_HOST_SPAWN_HOLD_MAX_MS = String(maxMs);
  process.env.PA_HOST_SPAWN_HOLD_BACKOFF_MS = String(backoffMs);
}

describe('isHostSpawnFailureResult', () => {
  it('-4058 exitCode → true', () => {
    assert.strictEqual(isHostSpawnFailureResult({ exitCode: -4058 }), true);
  });

  it('exitCode -1 + spawn-layer ENOENT error message → true', () => {
    assert.strictEqual(
      isHostSpawnFailureResult({
        exitCode: -1,
        error: 'Failed to start agy: spawn C:\\WINDOWS\\system32\\cmd.exe ENOENT',
      }),
      true,
    );
  });

  it('exitCode -1 + spawn-layer EACCES error message → true', () => {
    assert.strictEqual(
      isHostSpawnFailureResult({
        exitCode: -1,
        error: 'Failed to start agy: spawn C:\\WINDOWS\\system32\\cmd.exe EACCES',
      }),
      true,
    );
  });

  it('ordinary exit code 1 → false', () => {
    assert.strictEqual(isHostSpawnFailureResult({ exitCode: 1 }), false);
  });

  it('exitCode: null → false', () => {
    assert.strictEqual(isHostSpawnFailureResult({ exitCode: null }), false);
  });

  it('undefined error → false', () => {
    assert.strictEqual(isHostSpawnFailureResult({ exitCode: -1, error: undefined }), false);
  });

  it('success result → false', () => {
    assert.strictEqual(isHostSpawnFailureResult({ success: true, exitCode: 0 }), false);
  });

  it("a worker's own ENOENT in its output at exit -1 is NOT a host-spawn failure", () => {
    // A CLI that itself failed to open a file prints ENOENT too — only the
    // spawn layer's "Failed to start <worker>" prefix may classify as host-
    // scoped, or ordinary worker failures would be held instead of failed over.
    assert.strictEqual(
      isHostSpawnFailureResult({
        exitCode: -1,
        error: 'ENOENT: no such file or directory, open \'C:\\tmp\\state.json\'',
      }),
      false,
    );
  });
});

describe('runWithFailover — host-spawn-hold', () => {
  it('host-spawn failure twice then success on the SAME worker → no second candidate attempted', async () => {
    const resource = 'host-spawn-hold-1';
    const okScript = await writeScript('ok.js', 'process.stdout.write("from w1 after hold");');
    const backupScript = await writeScript('backup.js', 'process.stdout.write("w2 must never run");');
    await createTempSecrets(tempDir, '');
    await createTempConfig(tempDir, [
      { name: 'w1', command: 'node', args: [okScript], check: 'echo ok', priority: 1, rate_limit_patterns: [] },
      { name: 'w2', command: 'node', args: [backupScript], check: 'echo ok', priority: 2, rate_limit_patterns: [] },
    ]);
    let failures = 0;
    const counts = installExecOverride((name) => {
      if (name !== 'w1') return null; // w2 must never even be reached
      if (failures < 2) { failures++; return hostSpawnFailure('w1'); }
      return null; // host condition "cleared" — delegate to the real worker
    });

    withHoldEnv(10_000, 100);
    const { result, worker } = await runWithFailover('question', {
      timeout: 10,
      resource,
      noFallback: false,
    });
    assert.equal(result.success, true, `host-spawn hold should retry w1 then succeed; got: ${result.error}`);
    assert.equal(worker, 'w1', 'should stay on same worker, not hop');
    assert.ok(result.output.includes('from w1 after hold'), 'the real w1 answer must land');
    assert.equal(failures, 2, 'the hold must have retried through exactly the two host-spawn failures');
    assert.equal(counts['w2']?.calls ?? 0, 0, 'the hold must not burn a ladder attempt on w2');
  });

  it('persistent host-spawn failure past the hold budget → ladder proceeds to NEXT candidate', async () => {
    const resource = 'host-spawn-hold-2';
    const okScript = await writeScript('ok2.js', 'process.stdout.write("from w2");');
    await createTempSecrets(tempDir, '');
    await createTempConfig(tempDir, [
      { name: 'w1', command: 'node', args: ['__invalid__'], check: 'echo ok', priority: 1, rate_limit_patterns: [] },
      { name: 'w2', command: 'node', args: [okScript], check: 'echo ok', priority: 2, rate_limit_patterns: [] },
    ]);
    const counts = installExecOverride((name) => (name === 'w1' ? hostSpawnFailure('w1') : null));

    withHoldEnv(600, 100);
    const t0 = Date.now();
    const { result, worker } = await runWithFailover('question', {
      timeout: 10,
      resource,
      noFallback: false,
    });
    const elapsed = Date.now() - t0;
    assert.equal(result.success, true, `after expiry the ladder must reach w2; got: ${result.error}`);
    assert.equal(worker, 'w2', 'expiry must fall through to the next candidate');
    assert.ok(result.output.includes('from w2'));
    assert.ok(elapsed >= 600, `the hold must actually wait out its budget before falling through; took ${elapsed}ms`);
    assert.ok(elapsed < 30_000, `the hold must be bounded; took ${elapsed}ms`);
    assert.ok((counts['w1']?.calls ?? 0) >= 2, 'w1 must have been retried before the fall-through');
  });

  it('ordinary exit-1 failure does NOT hold — next candidate attempted with no added delay', async () => {
    const resource = 'host-spawn-hold-3';
    const exit1Script = await writeScript('exit1.js', 'process.exit(1);');
    const okScript = await writeScript('ok3.js', 'process.stdout.write("from w2");');
    await createTempSecrets(tempDir, '');
    await createTempConfig(tempDir, [
      { name: 'w1', command: 'node', args: [exit1Script], check: 'echo ok', priority: 1, rate_limit_patterns: [] },
      { name: 'w2', command: 'node', args: [okScript], check: 'echo ok', priority: 2, rate_limit_patterns: [] },
    ]);
    // The override counts the initial attempt; a count above 1 would mean the
    // hold wrongly fired on an ordinary exit-1 failure.
    const counts = installExecOverride(() => null);

    withHoldEnv(60_000, 8_000);
    const t0 = Date.now();
    const { result, worker } = await runWithFailover('question', {
      timeout: 10,
      resource,
      noFallback: false,
    });
    const elapsed = Date.now() - t0;
    assert.equal(result.success, true, 'the ladder must proceed past an ordinary exit-1 failure');
    assert.equal(worker, 'w2');
    assert.equal(counts['w1']?.calls ?? 0, 1, 'an ordinary exit-1 failure must get exactly one attempt — never a hold retry');
    // The 7s whole-run wall-clock cap red'd three nights straight (7171/7692/7950ms)
    // purely from loaded-machine spawn cost (two real node spawns) while
    // counts['w1'].calls === 1 stayed green. The load-independent discriminator for
    // "hold wrongly fired" is the call count above (a hold retry = second w1 attempt,
    // and the configured initial hold delay — 5s on trunk, workers.ts
    // PA_CONCURRENT_HOLD_BACKOFF_MS — would insert >=5s). This wall-clock
    // bound is only a coarse outer guard — do not tighten it back to single-digit seconds.
    assert.ok(elapsed < 30_000, `an ordinary failure must not pay the 5s initial hold delay; took ${elapsed}ms`);
  });

  it('noFallback + host-spawn failure → returns immediately, no hold attempt', async () => {
    const resource = 'host-spawn-hold-4';
    await createTempSecrets(tempDir, '');
    await createTempConfig(tempDir, [
      { name: 'w1', command: 'node', args: ['__invalid__'], check: 'echo ok', priority: 1, rate_limit_patterns: [] },
    ]);
    const counts = installExecOverride((name) => hostSpawnFailure(name));

    withHoldEnv(60_000, 100);
    const t0 = Date.now();
    const { result } = await runWithFailover('question', {
      timeout: 10,
      resource,
      noFallback: true,
    });
    const elapsed = Date.now() - t0;
    assert.equal(result.success, false);
    assert.ok(result.error?.startsWith('Failed to start w1'), `the spawn failure must surface as-is; got: ${result.error}`);
    assert.equal(counts['w1']?.calls ?? 0, 1, 'exactly one attempt — the hold must never start under noFallback');
    assert.ok(elapsed < 3_000, `noFallback must return immediately, not hold; took ${elapsed}ms`);
  });

  it('cancelled() flipping true mid-hold → returns last result without further re-attempts', async () => {
    const resource = 'host-spawn-hold-5';
    await createTempSecrets(tempDir, '');
    await createTempConfig(tempDir, [
      { name: 'w1', command: 'node', args: ['__invalid__'], check: 'echo ok', priority: 1, rate_limit_patterns: [] },
    ]);
    let cancelAfterFirst = false;
    const counts = installExecOverride((name) => {
      cancelAfterFirst = true;
      return hostSpawnFailure(name);
    });

    withHoldEnv(10_000, 100);
    const t0 = Date.now();
    const { result, worker } = await runWithFailover('question', {
      timeout: 10,
      resource,
      noFallback: false,
      isCancelled: () => cancelAfterFirst,
    });
    const elapsed = Date.now() - t0;
    assert.equal(result.success, false);
    assert.ok(result.error?.startsWith('Failed to start w1'), 'the LAST result must be returned, not a synthesized one');
    assert.equal(worker, 'w1');
    assert.equal(counts['w1']?.calls ?? 0, 1, 'cancellation must stop further hold re-attempts');
    assert.ok(elapsed < 3_000, `a cancelled hold must not wait out its budget; took ${elapsed}ms`);
  });
});
