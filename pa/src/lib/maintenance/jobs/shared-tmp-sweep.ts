import type { MaintenanceJob, MaintenanceJobContext } from '../types.js';
import { chmod, lstat, readdir, stat, unlink } from 'fs/promises';
import { platform, tmpdir } from 'os';
import { join, resolve } from 'path';

/**
 * Shared test scratch directory sweeper — removes stale leak artifacts
 * (replay_lock_*, render_lock_*, pytest-of-*) from the shared test scratch dir
 * (PA_TEST_TMP_DIR, default C:/wt/tmp on Windows).
 *
 * Dated evidence (2026-08-28 disk-full incident): Shared Claude-session test scratch accumulates
 * leak artifacts with no retention owner. Files older than 1 hour are safe to delete:
 * - replay_lock_* / render_lock_*: crashed or abandoned session lock files
 * - pytest-of-*: test detritus from incomplete runs
 * Durable session baselines deliberately live under C:/wt/<session>/ and C:/wt/backup/,
 *   outside this match set — pattern allowlist + 1h age floor protects in-flight runs.
 *
 * Second root, added 2026-11-28 (non-Windows hosts only): the per-user OS temp dir
 * (PA_HOST_TMP_DIR, default os.tmpdir()). Dated evidence (2026-11-28 Mac incident): the job
 * no-op'd hourly ("skipped: no scratch dir") while os.tmpdir() filled with ~20 GB of test
 * leftovers in one evening — ie-misc-doctor-*, ut-viewfix-* (trees containing READ-ONLY files
 * that plain rm cannot delete, EACCES), bk-check-oracles-*, r8-guard-*, pytest-of-*, python
 * tempfile dirs (tmp + exactly 8 chars, e.g. tmph4ceuhaz), and thousands of small test dirs
 * (tc-test*, tax-test*, pa-w3repo*, pa-test*, pa-hop-guard*, ...). Selection inside this root:
 * - Tier A (heavy, known test leftovers): the regex below, 6h age floor.
 * - Tier B (any other entry): 3-day age floor, except a never-touch denylist at any age
 *   (com.*, dotfiles, TemporaryItems, BlobRegistryFiles, scoped_dir, claude-*,
 *   node-compile-cache, python-*) and any entry not owned by the current uid.
 * - lstat everywhere: a symlink entry is unlinked by its own identity, never traversed;
 *   the temp dir itself is never deleted. A DIRECTORY entry's age is the newest mtime
 *   anywhere in its tree (early-stopped lstat walk, 2026-11-28 defect fix found in
 *   review: a directory's mtime only moves when its direct children change, so a
 *   long-running job writing deep inside an otherwise-old tree must not be deleted
 *   mid-run). Directories are made writable recursively (chmod dirs 0o700, files u+w)
 *   before rm so read-only trees delete; a per-entry failure is counted in
 *   detail.errors and never aborts the sweep.
 *
 * Why this root is NOT a second entry in the validated `targets` array: validateRegistry
 * (policy.ts) admits targets only under ALLOWED_ROOTS, and no allowed root can admit
 * os.tmpdir() — policy.ts is deliberately untouched in this wave. The declaration lives in
 * this comment and the description; the arm's safety comes from the tier regexes, the
 * denylist, the age floors, the uid check and lstat-everywhere above.
 *
 * Ownership class: external-no-retention (Claude-session scratch; no tool owns retention here).
 */

/** Tier A — heavy, known test leftovers in the per-user temp dir (2026-11-28 Mac evidence). */
const HOST_TMP_TIER_A_RE = /^(ie-misc-doctor-|ut-viewfix-|bk-check-oracles-|r8-guard-|pytest-of-|tmp[a-z0-9_]{8}$)/;
const HOST_TMP_TIER_A_MAX_AGE_MS = 21_600_000; // 6 hours
const HOST_TMP_TIER_B_MAX_AGE_MS = 259_200_000; // 3 days
/** Never touched at any age, regardless of age floor. */
const HOST_TMP_TIER_B_DENYLIST_PREFIXES = [
  'com.',
  '.',
  'TemporaryItems',
  'BlobRegistryFiles',
  'scoped_dir',
  'claude-',
  'node-compile-cache',
  'python-',
];

function isEnoent(err: unknown): boolean {
  return !!err && typeof err === 'object' && 'code' in err && (err as { code?: unknown }).code === 'ENOENT';
}

/**
 * Walk `root` with lstat (never following symlinks) and chmod dirs to 0o700 and
 * files to u+w, so `rm({recursive: true})` can delete read-only trees (the
 * 2026-11-28 ut-viewfix-* shape). Best effort per child — rm surfaces any real
 * failure for that path.
 */
async function makeTreeWritableForRm(root: string): Promise<void> {
  const stats = await lstat(root);
  if (stats.isSymbolicLink()) return; // never follow
  if (!stats.isDirectory()) {
    await chmod(root, stats.mode | 0o200); // u+w
    return;
  }
  await chmod(root, 0o700); // open the dir before listing it
  let names: string[];
  try {
    names = await readdir(root);
  } catch {
    return; // rm will report the real failure
  }
  for (const name of names) {
    const child = join(root, name);
    try {
      const childStats = await lstat(child);
      if (childStats.isSymbolicLink()) continue; // never chmod/traverse through a link
      if (childStats.isDirectory()) await makeTreeWritableForRm(child);
      else await chmod(child, childStats.mode | 0o200);
    } catch {
      // best effort — rm reports the failure for this path
    }
  }
}

/**
 * Does anything in the tree rooted at `root` (root included) have an mtime at
 * or after `cutoffMs`? lstat walk — symlink entries are judged by their own
 * mtime and NEVER traversed. Early-stops true the moment a young entry is
 * found, so a live tree costs one stat, not a full walk. Why the walk exists
 * (2026-11-28 defect found in review): a directory's mtime only moves when its
 * DIRECT children change, so the top-level entry's mtime alone cannot age a
 * tree — a long-running job writing deep inside bk-check-oracles-xyz/a/b/file
 * looked 6h+ old at the top and would have been deleted mid-run. An unreadable
 * branch (readdir fails, e.g. a 0o000 subdir) returns true = possibly young —
 * the newest mtime in the tree is UNKNOWABLE there, so oldness is never
 * established from an unreadable branch and the entry is kept (2026-11-28
 * verify-pass defect: the old `return false` made an unreadable subdir inside
 * an otherwise-old Tier A tree look old and the whole tree — locked branch
 * included — was deleted with no error signal).
 */
async function treeHasMtimeYoungerThan(root: string, cutoffMs: number): Promise<boolean> {
  const stats = await lstat(root); // never stat: links are judged, never followed
  if (stats.mtimeMs >= cutoffMs) return true;
  if (!stats.isDirectory()) return false; // lstat: false for symlinks — no tree behind them
  let names: string[];
  try {
    names = await readdir(root);
  } catch {
    return true; // unreadable: age unknowable — keep the entry, never guess old
  }
  for (const name of names) {
    const child = join(root, name);
    try {
      const childStats = await lstat(child);
      if (childStats.mtimeMs >= cutoffMs) return true; // early stop — tree is alive
      if (childStats.isDirectory()) {
        if (await treeHasMtimeYoungerThan(child, cutoffMs)) return true;
      }
    } catch {
      continue; // vanished mid-walk
    }
  }
  return false;
}

/**
 * One pass over the per-user temp dir: Tier A at the 6h floor, Tier B (denylist +
 * own-uid only) at the 3-day floor. A directory entry's age is the NEWEST mtime
 * anywhere in its tree (early-stopped lstat walk), never just its own mtime;
 * an unreadable branch leaves the age unknowable and the entry is kept.
 * Symlinks are judged by their own mtime and unlinked, never traversed.
 * Per-entry errors are counted, never thrown.
 */
async function sweepHostTmpDir(
  dir: string,
  ctx: MaintenanceJobContext,
): Promise<{ touched: number; errors: number }> {
  const entries = await readdir(dir, { withFileTypes: true });
  let touched = 0;
  let errors = 0;
  const currentUid = typeof process.getuid === 'function' ? process.getuid() : null;

  for (const entry of entries) {
    const fullPath = join(dir, entry.name);
    try {
      // lstat, never stat: a symlink entry is judged and unlinked by its own
      // identity — its target is never read or traversed.
      const stats = await lstat(fullPath);
      const isDir = stats.isDirectory(); // lstat: false for symlinks — links never traverse

      const isTierA = HOST_TMP_TIER_A_RE.test(entry.name);
      const floorMs = isTierA ? HOST_TMP_TIER_A_MAX_AGE_MS : HOST_TMP_TIER_B_MAX_AGE_MS;
      if (!isTierA) {
        if (HOST_TMP_TIER_B_DENYLIST_PREFIXES.some((prefix) => entry.name.startsWith(prefix))) continue;
        if (currentUid !== null && stats.uid !== currentUid) continue;
      }
      if (ctx.now - stats.mtimeMs < floorMs) continue;

      // 2026-11-28 defect fix: a directory's mtime only moves when its DIRECT
      // children change, so its top-level mtime alone cannot age a tree. A
      // directory entry is deletable only when the NEWEST mtime anywhere in
      // its tree is older than the applicable floor; the walk early-stops on
      // the first young entry and the entry is then skipped. Files and
      // symlinks keep the own-mtime judgment above.
      if (isDir && (await treeHasMtimeYoungerThan(fullPath, ctx.now - floorMs))) continue;

      if (stats.isSymbolicLink()) {
        await unlink(fullPath); // the link itself — the target is never touched
      } else if (isDir) {
        await makeTreeWritableForRm(fullPath);
        const { rm } = await import('fs/promises');
        await rm(fullPath, { recursive: true, force: true });
      } else {
        await unlink(fullPath);
      }
      touched++;
    } catch {
      // Per-entry failure (unreadable/foreign tree, vanished mid-sweep):
      // counted, never aborts the sweep.
      errors++;
    }
  }

  return { touched, errors };
}

export const sharedTmpSweepJob: MaintenanceJob = {
  name: 'shared-tmp-sweep',
  host: 'pa',
  everyMs: 3_600_000, // hourly
  destructive: true,
  shedWhenDegraded: true,
  description: 'Sweep stale leak artifacts (replay_lock_*, render_lock_*, pytest-of-*) from the shared test scratch dir (PA_TEST_TMP_DIR, default C:/wt/tmp on Windows) — files older than 1h only; never touches anything outside the pattern allowlist. On non-Windows hosts it also sweeps the per-user OS temp dir (PA_HOST_TMP_DIR, default os.tmpdir()): known heavy test leftovers (ie-misc-doctor-*, ut-viewfix-*, bk-check-oracles-*, r8-guard-*, pytest-of-*, tmpXXXXXXXX) older than 6h, plus any other entry older than 3 days unless denylisted (com.*, dotfiles, TemporaryItems, BlobRegistryFiles, scoped_dir, claude-*, node-compile-cache, python-*) or owned by another uid; a directory entry counts as old only when the newest mtime anywhere in its tree is older than the floor (a fresh file deep inside an otherwise-old tree keeps it alive), read-only trees are made writable before removal, symlinks are never followed. Dated evidence: 2026-08-28 disk-full incident; 2026-11-28 Mac incident — ~20 GB of test leftovers filled os.tmpdir() in one evening, and ut-viewfix-* trees carry read-only files plain rm cannot delete.',
  targets: [
    {
      resolve: () => resolve(process.env.PA_TEST_TMP_DIR || (platform() === 'win32' ? 'C:/wt/tmp' : '/nonexistent-pa-test-tmp')),
      match: /^(replay_lock_|render_lock_|pytest-of-)/,
      maxAgeMs: 3_600_000, // 1 hour
      action: 'delete',
      ownership: 'external-no-retention',
      evidence: 'Shared Claude-session test scratch (2026-08-28 disk-full lesson: leak artifacts accumulate with no owner; durable baselines deliberately live under C:/wt/<session>/ and C:/wt/backup, outside this match set)',
      note: 'other sessions own files here — pattern allowlist + 1h age floor protect in-flight runs'
    }
  ],
  async run(ctx: MaintenanceJobContext): Promise<{ touched: number; detail?: { skipped?: string; errors?: number } }> {
    let touched = 0;
    let noScratchDir = false;
    let errors = 0;

    // --- Declared target: the shared test scratch dir (existing contract) ---
    const target = this.targets[0];
    const scratchDir = target.resolve();

    try {
      const entries = await readdir(scratchDir, { withFileTypes: true });

      for (const entry of entries) {
        // Skip non-matching names
        if (!target.match.test(entry.name)) continue;

        const fullPath = join(scratchDir, entry.name);

        // Get stat to check age and type
        const stats = await stat(fullPath);
        const entryAgeMs = ctx.now - stats.mtimeMs;
        if (entryAgeMs < target.maxAgeMs) continue; // Too young, skip

        if (stats.isDirectory()) {
          // pytest-of-* are directories; remove recursively
          const { rm } = await import('fs/promises');
          await rm(fullPath, { recursive: true, force: true });
          touched++;
        } else {
          // Files: unlink
          const { unlink } = await import('fs/promises');
          await unlink(fullPath);
          touched++;
        }
      }
    } catch (err: unknown) {
      if (!isEnoent(err)) throw err;
      noScratchDir = true;
    }

    // --- Second root: the per-user OS temp dir (non-Windows only) ---
    // See the header comment for why this is not a validated RetentionTarget.
    if (platform() !== 'win32') {
      const hostTmpDir = resolve(process.env.PA_HOST_TMP_DIR || tmpdir());
      try {
        const swept = await sweepHostTmpDir(hostTmpDir, ctx);
        touched += swept.touched;
        errors += swept.errors;
      } catch (err: unknown) {
        if (!isEnoent(err)) throw err;
        noScratchDir = true;
      }
    }

    const detail: { skipped?: string; errors?: number } = {};
    if (noScratchDir) detail.skipped = 'no scratch dir';
    if (errors > 0) detail.errors = errors;

    return Object.keys(detail).length > 0 ? { touched, detail } : { touched };
  }
};
