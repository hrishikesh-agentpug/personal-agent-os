import { readdir, stat, unlink } from 'fs/promises';
import { join } from 'path';
import { SESSION_COPY_FILE_RE, SESSION_COPY_RETENTION_MS, sessionCopiesDir } from '../../session-copies.js';
import type { MaintenanceJob } from '../types.js';

const HOUR = 60 * 60 * 1000;

/**
 * Delete pa's session copies not appended to for SESSION_COPY_RETENTION_MS
 * (2 days since the session was last active — a copy's mtime is its newest
 * run). Single-level directory. Exported for testing.
 */
export async function cleanupExpiredSessionCopies(cutoffMs: number, root: string = sessionCopiesDir()): Promise<number> {
  let deleted = 0;
  let files: string[];
  try {
    files = await readdir(root);
  } catch {
    return 0;
  }
  for (const file of files) {
    if (!SESSION_COPY_FILE_RE.test(file)) continue;
    const filePath = join(root, file);
    try {
      if ((await stat(filePath)).mtimeMs < cutoffMs) {
        await unlink(filePath);
        deleted++;
      }
    } catch {
      // vanished between readdir and stat/unlink — skip
    }
  }
  return deleted;
}

export const sessionCopiesGcJob: MaintenanceJob = {
  name: 'session-copies-gc',
  host: 'pa',
  everyMs: 6 * HOUR,
  description: "Delete pa's per-session copies of CLI runs (prompt + output, one file per CLI session) 2 days after the session was last active. They stand in for a CLI's own history when it cannot be read; a session idle for 2 days is not continued.",
  destructive: true,
  shedWhenDegraded: true,
  targets: [
    {
      resolve: sessionCopiesDir,
      match: SESSION_COPY_FILE_RE,
      maxAgeMs: SESSION_COPY_RETENTION_MS,
      action: 'delete',
      ownership: 'pa-owned',
      evidence: 'pa/src/lib/session-copies.ts appendSessionCopy is the sole writer (worker-exec, at the end of every run, 2026-11-16); operator retention decision 2026-11-16: 2 days since last active.',
    },
  ],
  async run(ctx) {
    return { touched: await cleanupExpiredSessionCopies(ctx.now - SESSION_COPY_RETENTION_MS) };
  },
};
