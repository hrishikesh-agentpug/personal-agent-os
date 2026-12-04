import { describe, it, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { chmod, lstat, lutimes, mkdir, mkdtemp, rm, stat, symlink, utimes, writeFile } from 'fs/promises';
import { join } from 'path';
import { tmpdir } from 'os';
import type { MaintenanceJobContext } from '../src/lib/maintenance/types.js';

// Dynamic import to avoid build-time circular dependency
let sharedTmpSweepJob: typeof import('../src/lib/maintenance/jobs/shared-tmp-sweep.js').sharedTmpSweepJob;

/** mtime helper — hours ago. */
function hoursAgo(n: number): Date {
  return new Date(Date.now() - n * 3_600_000);
}

/** mtime helper — days ago. */
function daysAgo(n: number): Date {
  return new Date(Date.now() - n * 24 * 3_600_000);
}

/**
 * Run one sweep pass with the env-driven targets. The per-user temp dir arm
 * reads PA_HOST_TMP_DIR at run time (this file's before() points it at a
 * disposable fixture; per-test fixtures override it further), so the REAL
 * os.tmpdir() is never touched by any test here (brief 2026-11-28).
 */
async function runJob(now: number = Date.now()) {
  const ctx: MaintenanceJobContext = { now, everyMs: 3_600_000 };
  return sharedTmpSweepJob.run(ctx);
}

/**
 * Point PA_HOST_TMP_DIR at a fresh disposable fixture for one test, restore
 * the previous value afterwards, and remove the fixture. Every entry a test
 * creates directly inside the fixture is a direct child of the swept dir.
 */
async function withHostTmpFixture(fn: (fixture: string) => Promise<void>): Promise<void> {
  const fixture = await mkdtemp(join(tmpdir(), 'pa-host-tmp-sweep-fixture-'));
  const prev = process.env.PA_HOST_TMP_DIR;
  process.env.PA_HOST_TMP_DIR = fixture;
  try {
    await fn(fixture);
  } finally {
    if (prev === undefined) delete process.env.PA_HOST_TMP_DIR;
    else process.env.PA_HOST_TMP_DIR = prev;
    await rm(fixture, { recursive: true, force: true }).catch(() => {});
  }
}

describe('shared-tmp-sweep job', () => {
  const testScratchDir = join(tmpdir(), 'pa-shared-tmp-sweep-test');

  // Safety net for the WHOLE file: run()'s non-Windows arm defaults to the REAL
  // os.tmpdir() when PA_HOST_TMP_DIR is unset, so every sweep this file performs
  // must be pointed at a disposable fixture instead (brief 2026-11-28). The
  // pre-existing Windows-target tests run against this file-level fixture (kept
  // empty); the per-user-temp tests below use their own per-test fixtures.
  let fileLevelHostTmp = '';
  let prevHostTmp: string | undefined;
  let prevTestTmp: string | undefined;

  before(async () => {
    // Load the job dynamically
    sharedTmpSweepJob = (await import('../src/lib/maintenance/jobs/shared-tmp-sweep.js')).sharedTmpSweepJob;
    // Create test scratch dir
    await mkdir(testScratchDir, { recursive: true });
    fileLevelHostTmp = await mkdtemp(join(tmpdir(), 'pa-host-tmp-sweep-file-fixture-'));
    prevHostTmp = process.env.PA_HOST_TMP_DIR;
    prevTestTmp = process.env.PA_TEST_TMP_DIR;
    process.env.PA_HOST_TMP_DIR = fileLevelHostTmp;
    // A nonexistent scratch path: the declared target is never a real dir here.
    process.env.PA_TEST_TMP_DIR = join(fileLevelHostTmp, 'nonexistent-scratch');
  });

  after(async () => {
    // Restore env, clean fixtures
    if (prevHostTmp === undefined) delete process.env.PA_HOST_TMP_DIR;
    else process.env.PA_HOST_TMP_DIR = prevHostTmp;
    if (prevTestTmp === undefined) delete process.env.PA_TEST_TMP_DIR;
    else process.env.PA_TEST_TMP_DIR = prevTestTmp;
    await rm(fileLevelHostTmp, { recursive: true, force: true }).catch(() => {});
    await rm(testScratchDir, { recursive: true, force: true }).catch(() => {});
  });

  it('deletes old matching files', async () => {
    const now = Date.now();
    const oldFile = join(testScratchDir, 'replay_lock_old.json');
    await writeFile(oldFile, 'test');
    // Set mtime to 2 hours ago
    const twoHoursAgo = new Date(now - 2 * 60 * 60 * 1000);
    await utimes(oldFile, twoHoursAgo, twoHoursAgo);

    // Override resolve to use test dir
    const originalResolve = sharedTmpSweepJob.targets[0].resolve;
    sharedTmpSweepJob.targets[0].resolve = () => testScratchDir;

    try {
      const ctx: MaintenanceJobContext = { now, everyMs: 3_600_000 };
      const result = await sharedTmpSweepJob.run(ctx);
      assert.equal(result.touched, 1);
      // File should be gone
      await assert.rejects(() => stat(oldFile));
    } finally {
      sharedTmpSweepJob.targets[0].resolve = originalResolve;
    }
  });

  it('preserves young matching files', async () => {
    const now = Date.now();
    const youngFile = join(testScratchDir, 'render_lock_young.json');
    await writeFile(youngFile, 'test');

    const originalResolve = sharedTmpSweepJob.targets[0].resolve;
    sharedTmpSweepJob.targets[0].resolve = () => testScratchDir;

    try {
      const ctx: MaintenanceJobContext = { now, everyMs: 3_600_000 };
      const result = await sharedTmpSweepJob.run(ctx);
      assert.equal(result.touched, 0);
      // File should still exist
      const statResult = await stat(youngFile);
      assert.ok(statResult.isFile());
    } finally {
      sharedTmpSweepJob.targets[0].resolve = originalResolve;
    }
  });

  it('removes old pytest-of-* directories recursively', async () => {
    const now = Date.now();
    const oldDir = join(testScratchDir, 'pytest-of-old');
    const nestedFile = join(oldDir, 'nested.txt');
    await mkdir(oldDir, { recursive: true });
    await writeFile(nestedFile, 'test');
    const twoHoursAgo = new Date(now - 2 * 60 * 60 * 1000);
    await utimes(oldDir, twoHoursAgo, twoHoursAgo);
    await utimes(nestedFile, twoHoursAgo, twoHoursAgo);

    const originalResolve = sharedTmpSweepJob.targets[0].resolve;
    sharedTmpSweepJob.targets[0].resolve = () => testScratchDir;

    try {
      const ctx: MaintenanceJobContext = { now, everyMs: 3_600_000 };
      const result = await sharedTmpSweepJob.run(ctx);
      assert.equal(result.touched, 1);
      // Directory should be gone
      await assert.rejects(() => stat(oldDir));
    } finally {
      sharedTmpSweepJob.targets[0].resolve = originalResolve;
    }
  });

  it('skips non-matching files entirely', async () => {
    const now = Date.now();
    const otherFile = join(testScratchDir, 'should-not-delete.json');
    await writeFile(otherFile, 'test');
    const twoHoursAgo = new Date(now - 2 * 60 * 60 * 1000);
    await utimes(otherFile, twoHoursAgo, twoHoursAgo);

    const originalResolve = sharedTmpSweepJob.targets[0].resolve;
    sharedTmpSweepJob.targets[0].resolve = () => testScratchDir;

    try {
      const ctx: MaintenanceJobContext = { now, everyMs: 3_600_000 };
      const result = await sharedTmpSweepJob.run(ctx);
      assert.equal(result.touched, 0);
      // File should still exist
      const statResult = await stat(otherFile);
      assert.ok(statResult.isFile());
    } finally {
      sharedTmpSweepJob.targets[0].resolve = originalResolve;
    }
  });

  it('handles missing scratch dir gracefully (ENOENT)', async () => {
    const now = Date.now();
    const nonExistentDir = join(tmpdir(), 'pa-does-not-exist-' + now);
    // Temporarily override the target resolve
    const originalResolve = sharedTmpSweepJob.targets[0].resolve;
    sharedTmpSweepJob.targets[0].resolve = () => nonExistentDir;

    try {
      const ctx: MaintenanceJobContext = { now, everyMs: 3_600_000 };
      const result = await sharedTmpSweepJob.run(ctx);
      assert.equal(result.touched, 0);
      assert.equal(result.detail?.skipped, 'no scratch dir');
    } finally {
      sharedTmpSweepJob.targets[0].resolve = originalResolve;
    }
  });

  it('respects PA_TEST_TMP_DIR override', async () => {
    const now = Date.now();
    const customDir = join(tmpdir(), 'pa-custom-override-' + now);
    await mkdir(customDir, { recursive: true });
    const oldFile = join(customDir, 'replay_lock_custom.json');
    await writeFile(oldFile, 'test');
    const twoHoursAgo = new Date(now - 2 * 60 * 60 * 1000);
    await utimes(oldFile, twoHoursAgo, twoHoursAgo);

    const originalResolve = sharedTmpSweepJob.targets[0].resolve;
    sharedTmpSweepJob.targets[0].resolve = () => customDir;

    try {
      const ctx: MaintenanceJobContext = { now, everyMs: 3_600_000 };
      const result = await sharedTmpSweepJob.run(ctx);
      assert.equal(result.touched, 1);
      await assert.rejects(() => stat(oldFile));
    } finally {
      sharedTmpSweepJob.targets[0].resolve = originalResolve;
      await rm(customDir, { recursive: true, force: true }).catch(() => {});
    }
  });

  it('handles mix of old and young files correctly', async () => {
    const now = Date.now();
    const old1 = join(testScratchDir, 'replay_lock_old1.json');
    const old2 = join(testScratchDir, 'pytest-of-old-dir');
    const young1 = join(testScratchDir, 'render_lock_young.json');
    const nonMatch = join(testScratchDir, 'other.json');

    await writeFile(old1, 'old');
    const twoHoursAgo = new Date(now - 2 * 60 * 60 * 1000);
    await utimes(old1, twoHoursAgo, twoHoursAgo);

    await mkdir(old2, { recursive: true });
    await writeFile(join(old2, 'file.txt'), 'old dir');
    await utimes(old2, twoHoursAgo, twoHoursAgo);
    await utimes(join(old2, 'file.txt'), twoHoursAgo, twoHoursAgo);

    await writeFile(young1, 'young');
    await writeFile(nonMatch, 'no match');
    await utimes(nonMatch, twoHoursAgo, twoHoursAgo);

    const originalResolve = sharedTmpSweepJob.targets[0].resolve;
    sharedTmpSweepJob.targets[0].resolve = () => testScratchDir;

    try {
      const ctx: MaintenanceJobContext = { now, everyMs: 3_600_000 };

      const result = await sharedTmpSweepJob.run(ctx);
      assert.equal(result.touched, 2); // old1 and old2 deleted

      // Verify deletions
      await assert.rejects(() => stat(old1));
      await assert.rejects(() => stat(old2));

      // Verify preservation
      await stat(young1);
      await stat(nonMatch);
    } finally {
      sharedTmpSweepJob.targets[0].resolve = originalResolve;
    }
  });

  // --- Per-user OS temp dir sweep (PA_HOST_TMP_DIR, non-Windows) — 2026-11-28 ---
  // POSIX-only by design: the job's per-user temp arm is gated on platform() !== 'win32'.
  describe('per-user temp dir sweep (PA_HOST_TMP_DIR, non-Windows)', { skip: process.platform === 'win32' }, () => {
    it('Tier A: deletes a 7h-old ie-misc-doctor-* dir, keeps a 1h-old one', async () => {
      await withHostTmpFixture(async (fixture) => {
        const oldDir = join(fixture, 'ie-misc-doctor-old');
        const youngDir = join(fixture, 'ie-misc-doctor-young');
        await mkdir(oldDir, { recursive: true });
        await mkdir(youngDir, { recursive: true });
        await writeFile(join(oldDir, 'leak.txt'), 'x');
        const sevenHoursAgo = hoursAgo(7);
        // Age the whole dead tree (dir AND its file): age is the newest mtime
        // anywhere in the tree, so a fresh inner file would keep it alive.
        await utimes(oldDir, sevenHoursAgo, sevenHoursAgo);
        await utimes(join(oldDir, 'leak.txt'), sevenHoursAgo, sevenHoursAgo);
        await utimes(youngDir, hoursAgo(1), hoursAgo(1));

        const result = await runJob();
        assert.equal(result.touched, 1);
        await assert.rejects(() => stat(oldDir));
        assert.ok((await stat(youngDir)).isDirectory(), 'the 1h-old Tier A entry is kept');
        assert.equal(result.detail?.errors, undefined, 'no per-entry errors');
      });
    });

    it('Tier A: deletes a 7h-old read-only ut-viewfix-* tree (0o555 subdir, 0o444 file)', async () => {
      await withHostTmpFixture(async (fixture) => {
        const tree = join(fixture, 'ut-viewfix-abc');
        const inner = join(tree, 'locked');
        const file = join(inner, 'readonly.txt');
        await mkdir(inner, { recursive: true });
        await writeFile(file, 'locked');
        await chmod(file, 0o444);
        await chmod(inner, 0o555);
        const sevenHoursAgo = hoursAgo(7);
        // Age the whole dead tree (top dir, subdir, file): age is the newest
        // mtime anywhere in the tree. utimes works here despite the 0o444/0o555
        // modes — the test process OWNS these entries, and utimes needs only
        // ownership (not write permission) to stamp times.
        await utimes(tree, sevenHoursAgo, sevenHoursAgo);
        await utimes(inner, sevenHoursAgo, sevenHoursAgo);
        await utimes(file, sevenHoursAgo, sevenHoursAgo);

        try {
          const result = await runJob();
          assert.equal(result.touched, 1, 'the read-only tree is deleted, not errored');
          await assert.rejects(() => stat(tree));
          assert.equal(result.detail?.errors, undefined, 'no per-entry errors');
        } finally {
          // Keep the fixture cleanup able to remove the tree even if an
          // assertion above fails before the job made it writable.
          await chmod(inner, 0o700).catch(() => {});
        }
      });
    });

    it('dir age = newest mtime in the tree: bk-check-oracles-live with a fresh deep file is KEPT, fully-dead sibling deleted (2026-11-28 defect)', async () => {
      await withHostTmpFixture(async (fixture) => {
        const sevenHoursAgo = hoursAgo(7);

        // Live tree: every DIRECTORY aged 7h (top-level AND intermediate),
        // but a nested file deep inside has mtime now — a long-running job
        // writing deep inside an otherwise-old tree must not be deleted
        // mid-run (top-level-mtime-only judgment deleted it; 2026-11-28).
        const live = join(fixture, 'bk-check-oracles-live');
        const deepInner = join(live, 'deep', 'inner');
        const liveFile = join(deepInner, 'file.txt');
        await mkdir(deepInner, { recursive: true });
        await writeFile(liveFile, 'alive'); // mtime = now
        await utimes(live, sevenHoursAgo, sevenHoursAgo);
        await utimes(join(live, 'deep'), sevenHoursAgo, sevenHoursAgo);
        await utimes(deepInner, sevenHoursAgo, sevenHoursAgo);

        // Dead sibling: fully aged 7h — genuinely stale, deleted.
        const dead = join(fixture, 'bk-check-oracles-dead');
        const deadInner = join(dead, 'inner');
        const deadFile = join(deadInner, 'stale.txt');
        await mkdir(deadInner, { recursive: true });
        await writeFile(deadFile, 'dead');
        await utimes(dead, sevenHoursAgo, sevenHoursAgo);
        await utimes(deadInner, sevenHoursAgo, sevenHoursAgo);
        await utimes(deadFile, sevenHoursAgo, sevenHoursAgo);

        const result = await runJob();
        assert.equal(result.touched, 1, 'only the fully-dead tree is removed');
        assert.ok((await stat(live)).isDirectory(), 'the tree with a fresh deep file is KEPT');
        assert.ok((await stat(liveFile)).isFile(), 'the fresh deep file survives');
        await assert.rejects(() => stat(dead), 'the fully-aged sibling is deleted');
        assert.equal(result.detail?.errors, undefined, 'no per-entry errors');
      });
    });

    it('unreadable 0o000 subdir inside a 7h-old Tier A tree keeps the entry (age unknowable → keep, 2026-11-28 verify defect)', async () => {
      await withHostTmpFixture(async (fixture) => {
        const tree = join(fixture, 'bk-check-oracles-unreadable');
        const locked = join(tree, 'lockeddir');
        const inner = join(locked, 'inner.txt');
        const plain = join(tree, 'plain.txt');
        await mkdir(locked, { recursive: true });
        await writeFile(inner, 'inside locked dir');
        await writeFile(plain, 'plain old file');
        const sevenHoursAgo = hoursAgo(7);
        await utimes(tree, sevenHoursAgo, sevenHoursAgo);
        await utimes(plain, sevenHoursAgo, sevenHoursAgo);
        await utimes(inner, sevenHoursAgo, sevenHoursAgo);
        await utimes(locked, sevenHoursAgo, sevenHoursAgo);
        await chmod(locked, 0o000);
        try {
          const result = await runJob();
          // The newest mtime in the tree is UNKNOWABLE while lockeddir is
          // unreadable, so oldness is never established and the entry — the
          // readable old contents included — must survive this pass.
          assert.equal(result.touched, 0, 'the tree with an unreadable subdir is KEPT');
          assert.ok((await stat(tree)).isDirectory(), 'the tree survives');
          assert.ok((await stat(plain)).isFile(), 'readable old content survives');
          assert.equal(result.detail?.errors, undefined, 'no per-entry errors');
        } finally {
          // Restore so the fixture cleanup can remove the tree.
          await chmod(locked, 0o700).catch(() => {});
        }
      });
    });

    it('Tier B: deletes a 4-day-old tax-test-* dir, keeps a 2-day-old one', async () => {
      await withHostTmpFixture(async (fixture) => {
        const oldDir = join(fixture, 'tax-test-123');
        const youngDir = join(fixture, 'tax-test-456');
        await mkdir(oldDir, { recursive: true });
        await mkdir(youngDir, { recursive: true });
        await utimes(oldDir, daysAgo(4), daysAgo(4));
        await utimes(youngDir, daysAgo(2), daysAgo(2));

        const result = await runJob();
        assert.equal(result.touched, 1);
        await assert.rejects(() => stat(oldDir));
        assert.ok((await stat(youngDir)).isDirectory(), 'the 2-day-old Tier B entry is kept');
        assert.equal(result.detail?.errors, undefined, 'no per-entry errors');
      });
    });

    it('denylist: com.apple.foo and .hidden stay at any age', async () => {
      await withHostTmpFixture(async (fixture) => {
        const comDot = join(fixture, 'com.apple.foo');
        const hidden = join(fixture, '.hidden');
        await writeFile(comDot, 'x');
        await writeFile(hidden, 'x');
        const tenDays = daysAgo(10);
        await utimes(comDot, tenDays, tenDays);
        await utimes(hidden, tenDays, tenDays);

        const result = await runJob();
        assert.equal(result.touched, 0);
        assert.ok((await stat(comDot)).isFile(), 'com.* is never touched');
        assert.ok((await stat(hidden)).isFile(), 'dotfiles are never touched');
        assert.equal(result.detail?.errors, undefined, 'no per-entry errors');
      });
    });

    it('symlink tmpXXXXXXXX is unlinked; the target dir outside the fixture survives', async () => {
      const targetDir = await mkdtemp(join(tmpdir(), 'pa-host-tmp-sweep-link-target-'));
      try {
        await withHostTmpFixture(async (fixture) => {
          const keptFile = join(targetDir, 'payload.txt');
          await writeFile(keptFile, 'keep me');
          const link = join(fixture, 'tmpabcdefgh'); // exactly tmp + 8 chars → Tier A
          await symlink(targetDir, link);
          const sevenHoursAgo = hoursAgo(7);
          // lutimes, not utimes: utimes FOLLOWS the link and would stamp the
          // target dir instead of the link.
          await lutimes(link, sevenHoursAgo, sevenHoursAgo);

          const result = await runJob();
          assert.equal(result.touched, 1);
          await assert.rejects(() => lstat(link), 'the link itself is removed');
          assert.ok((await stat(targetDir)).isDirectory(), 'the outside target dir survives');
          assert.ok((await stat(keptFile)).isFile(), 'the target\'s files survive');
          assert.equal(result.detail?.errors, undefined, 'no per-entry errors');
        });
      } finally {
        await rm(targetDir, { recursive: true, force: true }).catch(() => {});
      }
    });
  });
});
