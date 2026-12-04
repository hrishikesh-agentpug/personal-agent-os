/**
 * Liveness watchdog for the per-minute reminders lane (WP-2 of
 * plans/2026-11-06-reminders-liveness-briefs).
 *
 * The reminders lane itself (projects/reminders/process_reminders.py) cannot
 * report its own silent losses — the 2026-11-06 incident proved a due reminder
 * was claimed then lost to a send timeout kill with zero trace. This watchdog
 * lives in an independent maintenance lane (the pa catchup loop) and fails
 * loudly via operator notify (severity: error) when:
 *
 * 1. The lane heartbeat (reminders-liveness.json) is absent, unparseable, or
 *    older than HEARTBEAT_STALE_MS (5 minutes).
 * 2. A stored reminder in reminders.json has a due_at strictly older than
 *    now - DUE_GRACE_MS (10 minutes).
 * 3. The reminders DLQ (reminders-dlq.json) is non-empty.
 *
 * All files are read READ-ONLY via paHome(). The python lane (WP-1) owns all
 * writes. This job only collects failure reasons and notifies ONCE per pass.
 */

import { readFile } from 'fs/promises';
import { join } from 'path';
import { paHome } from '../../../paths.js';
import { log } from '../../log.js';
import type { MaintenanceJob, MaintenanceJobContext, MaintenanceJobResult } from '../types.js';

const MODULE = 'reminders-liveness';
const MINUTE = 60_000;

export const HEARTBEAT_STALE_MS = 5 * MINUTE;
export const DUE_GRACE_MS = 10 * MINUTE;
const MAX_REPORTED_OVERDUE = 5;

export interface RemindersLivenessDeps {
  readFileFn?: (path: string) => Promise<string>;
  notify?: (subject: string, body: string, opts?: { severity?: 'info' | 'warn' | 'error'; dedupKey?: string }) => Promise<{ sent: boolean }>;
  nowFn?: () => Date;
}

interface HeartbeatFile {
  last_tick_at?: string;
  tz_offset_env?: number | null;
}

interface ReminderEntry {
  due_at?: string;
  message?: string;
  id?: string;
  [key: string]: unknown;
}

interface DlqEntry {
  id?: string;
  [key: string]: unknown;
}

function truncateMessage(message: string, maxLen = 80): string {
  if (message.length <= maxLen) return message;
  return message.slice(0, maxLen - 1) + '…';
}

export async function runRemindersLiveness(
  ctx: MaintenanceJobContext,
  deps: RemindersLivenessDeps = {}
): Promise<MaintenanceJobResult> {
  const nowMs = deps.nowFn ? deps.nowFn().getTime() : ctx.now;
  const readFileFn = deps.readFileFn ?? ((p: string) => readFile(p, 'utf8'));
  const notify = deps.notify ?? (async (subject: string, body: string, opts?: any) => {
    const { notifyUser } = await import('../../notify.js');
    return notifyUser(subject, body, opts);
  });

  const heartbeatPath = join(paHome(), 'reminders-liveness.json');
  const storePath = join(paHome(), 'reminders.json');
  const dlqPath = join(paHome(), 'reminders-dlq.json');

  const failures: string[] = [];
  const details: Record<string, unknown> = {};

  // 1. Heartbeat check
  try {
    const hbContent = await readFileFn(heartbeatPath);
    let hb: HeartbeatFile;
    try {
      hb = JSON.parse(hbContent);
    } catch {
      failures.push('lane-heartbeat-stale');
      details.heartbeat = 'unparseable';
      hb = {} as HeartbeatFile;
    }

    if (hb && !failures.includes('lane-heartbeat-stale')) {
      if (hb.tz_offset_env === null) {
        // Not a failure, but surface config drift
        details.tzUnset = true;
      }
      if (typeof hb.last_tick_at === 'string') {
        const tickMs = Date.parse(hb.last_tick_at);
        if (Number.isNaN(tickMs) || nowMs - tickMs > HEARTBEAT_STALE_MS) {
          failures.push('lane-heartbeat-stale');
          details.heartbeat = `stale by ${Math.round((nowMs - tickMs) / 60000)} min`;
        }
      } else {
        failures.push('lane-heartbeat-stale');
        details.heartbeat = 'missing last_tick_at';
      }
    }
  } catch (err: any) {
    if (err?.code === 'ENOENT') {
      failures.push('lane-heartbeat-stale');
      details.heartbeat = 'absent';
    } else {
      failures.push('lane-heartbeat-stale');
      details.heartbeat = `read error: ${err?.message ?? String(err)}`;
    }
  }

  // 2. Store check (reminders.json)
  try {
    const storeContent = await readFileFn(storePath);
    let reminders: ReminderEntry[];
    try {
      reminders = JSON.parse(storeContent);
      if (!Array.isArray(reminders)) reminders = [];
    } catch {
      reminders = [];
    }

    const overdue: Array<{ id: string; message: string; due_at: string }> = [];
    let unparseableCount = 0;

    for (const entry of reminders) {
      if (!entry || typeof entry.due_at !== 'string') continue;
      const dueMs = Date.parse(entry.due_at);
      if (Number.isNaN(dueMs)) {
        unparseableCount++;
        continue;
      }
      if (nowMs - dueMs > DUE_GRACE_MS) {
        overdue.push({
          id: entry.id ?? 'unknown',
          message: typeof entry.message === 'string' ? entry.message : '(no message)',
          due_at: entry.due_at,
        });
      }
    }

    if (unparseableCount > 0) {
      failures.push('unparseable-due-at');
      details.unparseableDueAt = unparseableCount;
    }

    if (overdue.length > 0) {
      failures.push('skipped-due-reminder');
      const reported = overdue.slice(0, MAX_REPORTED_OVERDUE);
      details.skippedDueReminder = {
        reported: reported.map(r => ({ id: r.id, message: truncateMessage(r.message), due_at: r.due_at })),
        total: overdue.length,
      };
    }
  } catch (err: any) {
    if (err?.code !== 'ENOENT') {
      // Absent store is healthy per spec
      log('warn', MODULE, 'reminders store read failed', { error: err?.message ?? String(err) });
    }
  }

  // 3. DLQ check (reminders-dlq.json)
  try {
    const dlqContent = await readFileFn(dlqPath);
    let dlq: DlqEntry[];
    try {
      dlq = JSON.parse(dlqContent);
      if (!Array.isArray(dlq)) dlq = [];
    } catch {
      dlq = [];
    }

    if (dlq.length > 0) {
      failures.push('dlq-nonempty');
      details.dlqNonempty = dlq.length;
    }
  } catch (err: any) {
    if (err?.code !== 'ENOENT') {
      log('warn', MODULE, 'reminders DLQ read failed', { error: err?.message ?? String(err) });
    }
  }

  // Healthy case
  if (failures.length === 0) {
    return { touched: 0, detail: { ok: true, ...details } };
  }

  // Failure case: notify ONCE with all reasons
  const subject = `reminders-liveness FAILURE: ${failures.join(', ')}`;

  const bodyLines: string[] = [];
  if (details.heartbeat) bodyLines.push(`Heartbeat: ${details.heartbeat}`);
  if (details.tzUnset) bodyLines.push('Config drift: tz_offset_env is null (PA_TZ_OFFSET_MINUTES not set)');
  if (details.unparseableDueAt) bodyLines.push(`Unparseable due_at entries: ${details.unparseableDueAt}`);
  if (details.skippedDueReminder) {
    const { reported, total } = details.skippedDueReminder as { reported: Array<{ id: string; message: string; due_at: string }>; total: number };
    bodyLines.push(`Overdue reminders (${total} total, showing up to ${MAX_REPORTED_OVERDUE}):`);
    for (const r of reported) {
      bodyLines.push(`  - ${r.id}: ${r.message} (due ${r.due_at})`);
    }
    if (total > MAX_REPORTED_OVERDUE) {
      bodyLines.push(`  ... and ${total - MAX_REPORTED_OVERDUE} more`);
    }
  }
  if (details.dlqNonempty) bodyLines.push(`DLQ non-empty: ${details.dlqNonempty} entr${details.dlqNonempty === 1 ? 'y' : 'ies'}`);

  const body = bodyLines.join('\n');

  try {
    await notify(subject, body, {
      severity: 'error',
      dedupKey: 'reminders-liveness',
    });
  } catch (err: any) {
    log('warn', MODULE, 'notify failed', { error: err?.message ?? String(err) });
  }

  return {
    touched: 0,
    detail: {
      ok: false,
      failures,
      ...details,
    },
  };
}

export const remindersLivenessJob: MaintenanceJob = {
  name: 'reminders-liveness',
  host: 'pa',
  everyMs: 1 * MINUTE,
  description:
    'Liveness watchdog for the per-minute reminders lane: fails loudly (operator notify, severity error) when the lane heartbeat is stale, a stored reminder is past due beyond grace, or the reminders DLQ is non-empty. Read-only over PA_HOME files.',
  destructive: false,
  shedWhenDegraded: false,
  targets: [],
  runWhen: 'always',
  async run(ctx: MaintenanceJobContext): Promise<MaintenanceJobResult> {
    return runRemindersLiveness(ctx);
  },
};