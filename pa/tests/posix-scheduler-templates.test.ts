/**
 * Task-Scheduler branch, CI-provable slice: the Windows launcher
 * (scheduler.ts) still owns the registration surface. The POSIX bot templates
 * are gone with the bot (2026-11-17).
 */

import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'fs/promises';
import { join } from 'path';
import { walkUpToRepoRoot } from '../src/lib/git-root.js';

// Synchronous root detection (CJS build — no top-level await): walk up from
// this file to the dir holding package.json/.git.
const repoRoot = walkUpToRepoRoot(__dirname);

describe('POSIX scheduler templates (WP-C6, CI-provable slice)', () => {
  it('the Windows launcher (scheduler.ts) still owns the Task Scheduler registration surface', async () => {
    const schedulerSrc = await readFile(join(repoRoot, 'pa', 'src', 'scheduler.ts'), 'utf8');
    assert.ok(schedulerSrc.includes('WshShell.CurrentDirectory'), 'VBS launcher must set WshShell.CurrentDirectory (cwd gotcha)');
  });
});
