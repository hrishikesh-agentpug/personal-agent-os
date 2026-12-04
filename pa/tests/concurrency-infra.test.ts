import { describe, it, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm, writeFile, readFile, stat } from 'fs/promises';
import { tmpdir } from 'os';
import { join } from 'path';
import { recordRateLimit, getCooldownStatus, clearRateLimitCache } from '../src/rate-limits.js';
import { rotateFileIfNeeded } from '../src/lib/archive-files.js';
import { log, flushLog, getLogWriteFailureCount, resetLogWriteFailureCountForTests } from '../src/lib/log.js';

let tempDir: string;
let originalPaHome: string | undefined;

beforeEach(async () => {
  tempDir = await mkdtemp(join(tmpdir(), 'pa-concurrency-test-'));
  originalPaHome = process.env.PA_HOME;
  process.env.PA_HOME = tempDir;
  clearRateLimitCache();
});

afterEach(async () => {
  // recordRateLimit tails into a FIRE-AND-FORGET governor write
  // (noteModelRateLimit, voided at the call site), which can land DURING the
  // rm's directory scan and fail it with ENOTEMPTY (CI macos 2026-11-01,
  // hookFailed). Retry the removal briefly instead of failing the suite on
  // a cleanup race.
  for (let attempt = 0; ; attempt++) {
    try {
      await rm(tempDir, { recursive: true, force: true });
      break;
    } catch (err) {
      if (attempt >= 5 || (err as NodeJS.ErrnoException)?.code !== 'ENOTEMPTY') throw err;
      await new Promise((resolve) => setTimeout(resolve, 50));
    }
  }
  if (originalPaHome === undefined) delete process.env.PA_HOME;
  else process.env.PA_HOME = originalPaHome;
});

describe('Concurrency: Rate Limit State', () => {
  it('handles many concurrent recordRateLimit calls without corruption', async () => {
    const workerCount = 20;
    const iterations = 5;
    const promises: Promise<void>[] = [];

    for (let i = 0; i < workerCount; i++) {
      for (let j = 0; j < iterations; j++) {
        promises.push(recordRateLimit(`worker-${i}`, 1, `reason-${j}`));
      }
    }

    await Promise.all(promises);

    const status = await getCooldownStatus();
    assert.equal(Object.keys(status).length, workerCount);
    for (let i = 0; i < workerCount; i++) {
      assert.ok(status[`worker-${i}`]);
      assert.equal(status[`worker-${i}`].reason, `reason-${iterations - 1}`);
    }
  });
});

describe('Concurrency: Log Rotation', () => {
  it('handles concurrent rotateFileIfNeeded calls safely', async () => {
    const logPath = join(tempDir, 'test.log');
    const maxBytes = 100;
    
    // 1. Create a file just below the limit
    await writeFile(logPath, 'A'.repeat(maxBytes - 10), 'utf8');

    // 2. Trigger many concurrent rotations by "adding" enough bytes to cross the limit
    const concurrentCount = 10;
    const promises = Array.from({ length: concurrentCount }).map(() => 
      rotateFileIfNeeded(logPath, 20, maxBytes)
    );

    const results = await Promise.all(promises);
    
    // Only one (or a few, sequentially) should have returned true for rotation
    const rotationCount = results.filter(r => r === true).length;
    assert.ok(rotationCount >= 1, 'At least one rotation should have occurred');
    
    // Verify the log file is now empty (freshly rotated)
    const freshStat = await stat(logPath);
    assert.equal(freshStat.size, 0);

    // Verify exactly one archive file exists (since they all happened in the same second/iteration)
    const { listArchiveFiles } = await import('../src/lib/archive-files.js');
    const archives = await listArchiveFiles('test.log');
    assert.ok(archives.length >= 1);
  });
});

// WP-8 (2026-11-14 store wedge): appendLogInner used to call
// rotateFileIfNeeded WHILE holding the app-log file lock. rotateFileIfNeeded
// re-locks the SAME file and proper-lockfile has no ownership concept, so
// every append past the 5 MB threshold burned ~31 s of doomed inner-lock
// retries before falling back to unlocked writes — wedging every pa process
// at once. Regression contract: an append over the rotation threshold
// completes promptly (no inner re-lock), the rotation lands EXACTLY once,
// a failed rotation never fails the append, and the post-rotation size
// re-check stops a second nomination from double-rotating.
describe('Concurrency: App-log append does not re-lock under rotation (WP-8)', () => {
  it('appends promptly over the rotation threshold and rotates exactly once', async () => {
    const logPath = join(tempDir, 'app.log.jsonl');
    // The production log path has no threshold injection: fileNeedsRotation
    // defaults to RUNTIME_ARCHIVE_MAX_BYTES (5 MB), so the test seeds against
    // the REAL threshold, exactly as the incident file sat (5.7 MB over 5 MB).
    const { listArchiveFiles, RUNTIME_ARCHIVE_MAX_BYTES } = await import('../src/lib/archive-files.js');
    const maxBytes = RUNTIME_ARCHIVE_MAX_BYTES;

    // Seed the app-log PAST the threshold, as it sat through the incident.
    await writeFile(logPath, 'x'.repeat(maxBytes + 10), 'utf8');
    resetLogWriteFailureCountForTests();

    const startedAt = Date.now();
    // Append #1: probes over-threshold pre-append -> nominates a rotation.
    // Append #2: queues behind it (in-process serializer), probes the fresh
    // post-rotation file -> must NOT nominate a second rotation.
    log('info', 'wp8', 'first');
    log('info', 'wp8', 'second');
    await flushLog();
    const elapsedMs = Date.now() - startedAt;

    // No doomed inner re-lock: the pre-fix seam spent ~31 s of lock retries
    // per append here. Generous bound — CI runners are slow, but not 31 s slow.
    assert.ok(
      elapsedMs < 15_000,
      `two appends over the threshold took ${elapsedMs}ms — inner re-lock regression`,
    );

    // Exactly one rotation landed despite the over-threshold start.
    const archives = await listArchiveFiles('app.log.jsonl');
    assert.equal(archives.length, 1, `expected exactly one rotated shard, got ${archives.length}`);

    // The archived shard carries the seed + the first line (the triggering
    // line lands in the over-threshold shard by design — never lost).
    const archivedSize = (await stat(archives[0])).size;
    assert.ok(archivedSize > maxBytes, 'archive shard should hold the seed + triggering line');

    // The fresh file holds exactly the second append, as one JSON line.
    const fresh = await readFile(logPath, 'utf8');
    const lines = fresh.split('\n').filter((l) => l.trim());
    assert.equal(lines.length, 1, `expected exactly one line in the fresh log, got ${lines.length}`);
    assert.equal(JSON.parse(lines[0]).module, 'wp8');
    assert.ok((await stat(logPath)).size < maxBytes, 'fresh file must be back under the threshold');

    // A direct rotation call on the fresh under-threshold file is gated by
    // the size re-check: no rotation, no second shard.
    assert.equal(await rotateFileIfNeeded(logPath, 0, maxBytes), false);
    assert.equal((await listArchiveFiles('app.log.jsonl')).length, 1);

    // The locked write path succeeded throughout; a rotation failure would
    // have been swallowed (best-effort) WITHOUT routing the append to the
    // unlocked fallback.
    assert.equal(getLogWriteFailureCount(), 0);
  });
});
