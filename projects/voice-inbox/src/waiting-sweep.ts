/**
 * Waiting sweep: a follow-up sent while work is running becomes a WAITING task
 * (CONTRACTS.md § Serial conversations) that normally starts when the running
 * worker PROCESS exits. If the blocking task is already finished in the ledger
 * but its process lingers, the follow-up would sit WAITING for minutes (incident
 * 2026-10-13). This module finds those stuck followers so the server can press
 * "Start now instead" (POST /tasks/:id/redirect) on the operator's behalf.
 *
 * findStuckWaiting is a pure read. runWaitingSweep is the loop body server.ts
 * schedules; tests drive it directly with the real router's startWaitingNow.
 */

import type Database from 'better-sqlite3';
import {
  isWaitingTaskState,
  newestSteerMarkerIndex,
  sqlStateList,
  STEER_MARKER_PREFILTER_SQL,
  WAITING_TASK_STATES,
} from './contracts.js';
import { listConversationTasks, taskStatusInputsFor, TERMINAL_TASK_STATES, type TaskRow } from './ledger.js';

/** Blocking work must have been finished this long before a waiter auto-starts. */
export const WAITING_AUTO_START_GRACE_MS = 45_000;

/** A failed start (non-200) is not retried for this long. */
export const WAITING_RETRY_THROTTLE_MS = 5 * 60_000;

/** Only recent tasks are candidates. */
const CANDIDATE_WINDOW_MS = 24 * 60 * 60_000;

export interface StuckWaiting {
  tenantId: string;
  taskId: string;
  conversationId: string;
}

/** Terminal for blocking purposes: ledger.ts TERMINAL_TASK_STATES (done and
 *  cancelled, plus the failure states whose only edge is the operator's
 *  dismissal). */
function isTerminalState(state: TaskRow['state']): boolean {
  return TERMINAL_TASK_STATES.has(state);
}

function ms(iso: string): number {
  return Date.parse(iso);
}

/** Timestamp of the task's newest steer/landing marker event (the same
 *  pre-filter and the same contracts.ts newestSteerMarkerIndex as ledger.ts
 *  taskStatusInputsFor), or null. */
function newestMarkerTs(db: Database.Database, tenantId: string, taskId: string): string | null {
  const rows = db
    .prepare(
      `SELECT payload_json, ts FROM events
       WHERE tenant_id = ? AND task_id = ? AND kind = 'task.progress'
         AND ${STEER_MARKER_PREFILTER_SQL}
       ORDER BY event_id ASC`
    )
    .all(tenantId, taskId) as Array<{ payload_json: string; ts: string }>;
  const payloads = rows.map((row) => {
    try {
      return JSON.parse(row.payload_json) as unknown;
    } catch {
      return null;
    }
  });
  const i = newestSteerMarkerIndex(payloads);
  return i < 0 ? null : rows[i].ts;
}

export function findStuckWaiting(
  db: Database.Database,
  now: Date,
  graceMs: number = WAITING_AUTO_START_GRACE_MS
): StuckWaiting[] {
  const since = new Date(now.getTime() - CANDIDATE_WINDOW_MS).toISOString();
  const candidates = db
    .prepare(
      `SELECT * FROM tasks
       WHERE state IN (${sqlStateList(WAITING_TASK_STATES)}) AND source IN ('voice', 'text') AND created_at >= ?
       ORDER BY created_at ASC, task_id ASC`
    )
    .all(since) as TaskRow[];

  // WAITING per the ledger's rule, batched per tenant (state-gated like the
  // redirect handler: a terminal task with a stale marker is not waiting).
  const waitingIds = new Set<string>();
  const byTenant = new Map<string, TaskRow[]>();
  for (const task of candidates) {
    const list = byTenant.get(task.tenant_id) ?? [];
    list.push(task);
    byTenant.set(task.tenant_id, list);
  }
  for (const [tenantId, tasks] of byTenant) {
    const inputs = taskStatusInputsFor(db, tenantId, tasks.map((t) => t.task_id));
    for (const task of tasks) {
      if (inputs.get(task.task_id)?.waiting === true) waitingIds.add(task.task_id);
    }
  }

  const stuck: StuckWaiting[] = [];
  const seenConversations = new Set<string>();
  for (const candidate of candidates) {
    if (!waitingIds.has(candidate.task_id)) continue;
    const key = `${candidate.tenant_id}\u0000${candidate.conversation_id}`;
    if (seenConversations.has(key)) continue; // oldest waiter only
    seenConversations.add(key);

    const members = listConversationTasks(db, candidate.tenant_id, candidate.conversation_id);
    const memberInputs = taskStatusInputsFor(
      db,
      candidate.tenant_id,
      members.map((m) => m.task_id)
    );
    const blockers = members.filter((m) => {
      if (m.task_id === candidate.task_id) return false;
      const waiting = isWaitingTaskState(m.state, memberInputs.get(m.task_id)?.waiting);
      return !waiting;
    });
    if (blockers.length === 0) continue;
    if (!blockers.every((b) => isTerminalState(b.state))) continue;

    let latest = Math.max(...blockers.map((b) => ms(b.updated_at)));
    const markerTs = newestMarkerTs(db, candidate.tenant_id, candidate.task_id);
    if (markerTs !== null) latest = Math.max(latest, ms(markerTs));
    if (!Number.isFinite(latest)) continue;
    if (now.getTime() - latest < graceMs) continue;

    stuck.push({
      tenantId: candidate.tenant_id,
      taskId: candidate.task_id,
      conversationId: candidate.conversation_id,
    });
  }
  return stuck;
}

export interface StartResult {
  status: number;
}

/**
 * One sweep pass: start every stuck waiter via startFn. `attempts` maps taskId
 * to the last failed attempt time (ms); a task whose last attempt did not
 * return 200 is skipped for WAITING_RETRY_THROTTLE_MS. Never throws.
 */
export async function runWaitingSweep(
  db: Database.Database,
  startFn: (tenantId: string, taskId: string) => Promise<StartResult>,
  now: Date,
  attempts: Map<string, number>,
  log: (line: string) => void = console.log,
  graceMs: number = WAITING_AUTO_START_GRACE_MS
): Promise<void> {
  const nowMs = now.getTime();
  for (const [taskId, at] of attempts) {
    if (nowMs - at >= WAITING_RETRY_THROTTLE_MS) attempts.delete(taskId);
  }
  let stuck: StuckWaiting[];
  try {
    stuck = findStuckWaiting(db, now, graceMs);
  } catch (e) {
    log(`voice-inbox: waiting sweep failed to scan: ${e instanceof Error ? e.message : String(e)}`);
    return;
  }
  for (const item of stuck) {
    if (attempts.has(item.taskId)) continue;
    let status: number | string;
    try {
      status = (await startFn(item.tenantId, item.taskId)).status;
    } catch (e) {
      status = `error: ${e instanceof Error ? e.message : String(e)}`;
    }
    if (status !== 200) attempts.set(item.taskId, nowMs);
    log(`voice-inbox: auto-started waiting ${item.taskId} (blocking work finished) -> ${status}`);
  }
}
