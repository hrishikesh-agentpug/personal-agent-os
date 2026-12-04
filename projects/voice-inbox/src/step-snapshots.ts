import { openSqliteDb } from './sqlite-driver.js';
import { mkdirSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { startChangeWatcher } from './event-stream.js';
import type { ScreencastStore } from './screencast-store.js';

export const SNAP_MAX_FRAME_AGE_MS = 90_000;   // a frame older than this is not "the screen at that step"
export const SNAP_MAX_PER_TASK = 6;
/** Checkpoint-only (operator complaint 2026-10-14: a screenshot per step/tap
 *  flooded conversations and the relay). A snap is written ONLY when the agent
 *  needs the operator (input_needed), the operator answered (input_received)
 *  or the task finished with an answer (completed). task.progress — step text
 *  or live_input taps — never snapshots. */
const SNAP_KINDS = ['task.input_needed', 'task.input_received', 'task.completed'] as const;
const SNAP_KIND_SET = new Set<string>(SNAP_KINDS);
const SNAP_KINDS_SQL = SNAP_KINDS.map((k) => `'${k}'`).join(',');

export interface StepSnapshotsDeps {
  dbPath: string;
  filesDir: string;
  screencastStore: ScreencastStore | undefined;
  maxFrameAgeMs?: number;
  maxPerTask?: number;
  intervalMs?: number;
}

export function startStepSnapshots(deps: StepSnapshotsDeps): { stop(): void } {
  const conn = openSqliteDb(deps.dbPath, { readonly: true, fileMustExist: true });
  conn.pragma('busy_timeout = 3000');
  // Only FUTURE events snapshot — replaying history writes hundreds of stale
  // frames on first boot.
  let cursor = (conn.prepare('SELECT COALESCE(MAX(event_id),0) AS m FROM events').get() as { m: number }).m;
  const maxAge = deps.maxFrameAgeMs ?? SNAP_MAX_FRAME_AGE_MS;
  const maxPer = deps.maxPerTask ?? SNAP_MAX_PER_TASK;

  const watcher = startChangeWatcher(deps.dbPath, () => {
    let rows: Array<{ event_id: number; task_id: string; kind: string }>;
    try {
      rows = conn.prepare(
        `SELECT event_id, task_id, kind FROM events
         WHERE event_id > ? AND kind IN (${SNAP_KINDS_SQL})
         ORDER BY event_id ASC`
      ).all(cursor) as typeof rows;
    } catch { return; }
    for (const row of rows) {
      cursor = row.event_id; // advance unconditionally — a task with no frames never retries
      if (!SNAP_KIND_SET.has(row.kind)) continue;
      const frame = deps.screencastStore?.getFrame(row.task_id);
      if (!frame) continue;
      if (Date.now() - frame.ts > maxAge) continue; // stale frame ≠ the screen at this step
      try {
        const dir = join(deps.filesDir, row.task_id, 'snaps');
        mkdirSync(dir, { recursive: true });
        writeFileSync(join(dir, `snap-${row.event_id}.jpg`), frame.buf);
        // Numeric sort — lexicographic order ('snap-10' < 'snap-9') would
        // prune the NEWEST file once event ids pass one digit.
        const files = readdirSync(dir)
          .map((f) => /^snap-(\d+)\.jpg$/.exec(f))
          .filter((m): m is RegExpExecArray => m !== null)
          .sort((a, b) => Number(a[1]) - Number(b[1]))
          .map((m) => m[0]);
        while (files.length > maxPer) {
          const oldest = files.shift()!;
          try { rmSync(join(dir, oldest)); } catch { /* already gone */ }
        }
      } catch { /* disk full / perms — a missing snap is a soft miss, never a crash */ }
    }
  }, deps.intervalMs);

  return {
    stop() {
      watcher.stop();
      try { conn.close(); } catch { /* already closed */ }
    },
  };
}
