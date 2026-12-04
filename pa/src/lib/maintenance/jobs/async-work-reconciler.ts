import {
  appendObservation,
  observationFilePath,
  readObservationFile,
  readLiveAsyncWork,
  writerForDispatch,
  DISPATCH_FILE_STALE_MS,
  DISPATCH_IDENTITY_PREFIX,
  ASYNC_LANE_DISPATCH_PREFIX,
  type ObservationRecord,
} from '../../observations.js';
import { LANE_TERMINAL_STATES } from '../jobs/orchestration-turn-close.js';
import { log } from '../../log.js';
import type { MaintenanceJob, MaintenanceJobContext, MaintenanceJobResult } from '../types.js';

const MODULE = 'async-work-reconciler';
const TASK_ID_REGEX = /^vi-[0-9a-f]{12}$/;
const RECONCILE_WINDOW_MS = DISPATCH_FILE_STALE_MS;
const LANE_DISPATCH_PATH_PREFIX = `${DISPATCH_IDENTITY_PREFIX}${ASYNC_LANE_DISPATCH_PREFIX}`;

export interface AsyncWorkRow {
  laneId: string;
  taskId: string | null;
  state: string;
  live: boolean;
}

export interface AsyncWorkReconcilerDeps {
  readRows?: (nowMs: number, opts: { windowMs: number }) => Promise<AsyncWorkRow[]>;
  readRecords?: (dispatchId: string) => Promise<ObservationRecord[]>;
  append?: (dispatchId: string, rec: Omit<ObservationRecord, 'kind' | 'ts'> & { ts?: string }) => Promise<number>;
  notify?: (subject: string, body: string, opts?: { severity?: 'info' | 'warn' | 'error' }) => Promise<{ sent: boolean }>;
  lookupNames?: (taskIds: string[]) => Promise<Map<string, string>>;
  isStartupPass?: () => boolean;
}

// A type ALIAS, not an interface: the job's run() returns this straight
// through as a MaintenanceJobResult (detail?: Record<string, unknown>), and
// only object-literal types get TS's implicit index signature — an interface
// here would fail the assignment at compile time.
export type AsyncWorkReconcilerResult = {
  touched: number;
  detail?: {
    error?: string;
    marked?: string[];
    skipped?: { id: string; reason: string }[];
    lanes?: string[];
    startupNotice?: {
      line: string;
      sent: boolean;
      named: number;
    };
  };
};

function isTerminalState(state: string): boolean {
  return LANE_TERMINAL_STATES.includes(state as (typeof LANE_TERMINAL_STATES)[number]);
}

function isTerminalNote(note: string | undefined): boolean {
  if (!note) return false;
  return isTerminalState(note.split(':')[0]);
}

function isDeadRow(row: AsyncWorkRow): boolean {
  return row.live === false
    && isTerminalState(row.state) === false
    && typeof row.taskId === 'string'
    && TASK_ID_REGEX.test(row.taskId);
}

export function makeProcessLifetimeStartupPass(): () => boolean {
  let used = false;
  return () => {
    if (used) return false;
    used = true;
    return true;
  };
}

// The ONE default startup-pass instance, created at module load (brief 1c):
// every deps={} call shares it, so only the first pass in a process lifetime
// can ever see true. A per-invocation factory call here (the D1 bug class)
// would make EVERY marking pass a "startup" pass.
const defaultStartupPass = makeProcessLifetimeStartupPass();

export async function runAsyncWorkReconciler(
  nowMs: number = Date.now(),
  deps: AsyncWorkReconcilerDeps = {},
): Promise<AsyncWorkReconcilerResult> {
  const readRows = deps.readRows ?? ((now: number) => readLiveAsyncWork(now, { windowMs: RECONCILE_WINDOW_MS }));
  const readRecords = deps.readRecords ?? ((dispatchId: string) =>
    readObservationFile(observationFilePath(writerForDispatch(dispatchId))));
  const append = deps.append ?? ((dispatchId: string, rec: Omit<ObservationRecord, 'kind' | 'ts'> & { ts?: string }) =>
    appendObservation(writerForDispatch(dispatchId), rec));

  let rows: AsyncWorkRow[];
  try {
    rows = await readRows(nowMs, { windowMs: RECONCILE_WINDOW_MS });
  } catch (err) {
    log('warn', MODULE, 'async-work registry read failed; nothing reconciled this pass', {
      error: err instanceof Error ? err.message : String(err),
    });
    return {
      touched: 0,
      detail: { error: 'registry-unreadable' },
    };
  }

  const toMark: string[] = [];
  const toSkip: { id: string; reason: string }[] = [];
  const lanes: string[] = [];

  for (const row of rows) {
    if (!isDeadRow(row)) {
      if (row.taskId === null) {
        toSkip.push({ id: row.laneId, reason: 'bare' });
      } else if (isTerminalState(row.state)) {
        toSkip.push({ id: row.laneId, reason: 'terminal' });
      } else if (typeof row.taskId !== 'string' || !TASK_ID_REGEX.test(row.taskId)) {
        toSkip.push({ id: row.laneId, reason: 'bad-task-id' });
      } else {
        toSkip.push({ id: row.laneId, reason: 'live' });
      }
      continue;
    }

    const dispatchId = `${ASYNC_LANE_DISPATCH_PREFIX}${row.laneId}`;
    let records: ObservationRecord[];
    try {
      records = await readRecords(dispatchId);
    } catch (err) {
      log('warn', MODULE, 'failed to read a dead lane\'s dispatch file; row skipped this pass', {
        laneId: row.laneId,
        error: err instanceof Error ? err.message : String(err),
      });
      toSkip.push({ id: row.laneId, reason: 'file-read-error' });
      continue;
    }

    const laneRecords = records.filter(
      (rec) => rec.provider === 'lane' && rec.paths.length > 0 && rec.paths[0].startsWith(LANE_DISPATCH_PATH_PREFIX),
    );

    if (laneRecords.length === 0) {
      toSkip.push({ id: row.laneId, reason: 'empty-file' });
      continue;
    }

    laneRecords.sort((a, b) => Date.parse(b.ts) - Date.parse(a.ts));
    const newest = laneRecords[0];

    if (isTerminalNote(newest.note)) {
      toSkip.push({ id: row.laneId, reason: 'already-terminal' });
      continue;
    }

    const failedNote = `failed:${row.taskId}`;
    const rec: Omit<ObservationRecord, 'kind' | 'ts'> & { ts?: string } = {
      source: newest.source,
      provider: newest.provider,
      session: newest.session,
      ...(newest.repo !== undefined ? { repo: newest.repo } : {}),
      ...(newest.pid !== undefined ? { pid: newest.pid } : {}),
      dispatchId: newest.dispatchId ?? dispatchId,
      note: failedNote,
      paths: newest.paths,
    };

    try {
      await append(dispatchId, rec);
      const taskId = row.taskId as string;
      toMark.push(taskId);
      lanes.push(row.laneId);
    } catch (err) {
      log('warn', MODULE, 'failed to append the failed:<taskId> mark; row skipped this pass', {
        laneId: row.laneId,
        taskId: row.taskId,
        error: err instanceof Error ? err.message : String(err),
      });
      toSkip.push({ id: row.laneId, reason: 'file-write-error' });
      continue;
    }
  }

  let startupNotice: { line: string; sent: boolean; named: number } | undefined;
  // Consulted only AFTER a successful registry read (contract 2a): a registry
  // hiccup on the very first tick must not burn the one-shot startup pass.
  // The toMark.length > 0 guard applies to BOTH paths — a pass with zero
  // marks never sends, startup or not (contract 2b).
  const isStartup = deps.isStartupPass ? deps.isStartupPass() : defaultStartupPass();
  if (isStartup && toMark.length > 0) {
    const lookupNames = deps.lookupNames ?? (async (taskIds: string[]) => {
      const map = new Map<string, string>();
      if (taskIds.length > 0) {
        try {
          // Account-isolation S15 (WP-18, 2026-11-26): the operator's
          // "back up after the restart" notice quotes request texts, so every
          // name goes through operatorFacingRequest — a member tenant's task
          // is named by the placeholder, never by its own text (fail-closed:
          // an unreadable role reads as member).
          const { voiceInboxLedgerPath, tenantRole, operatorFacingRequest } = await import('../../voice-inbox-ledger.js');
          const { openReadonly } = await import('../../voice-inbox-transcribe.js');
          const ledgerPath = voiceInboxLedgerPath();
          let db: any;
          try {
            db = openReadonly(ledgerPath);
            const placeholders = taskIds.map(() => '?').join(',');
            const rows = db
              .prepare(`SELECT task_id, tenant_id, request_text FROM tasks WHERE task_id IN (${placeholders})`)
              .all(...taskIds) as Array<{ task_id: string; tenant_id: string; request_text: string }>;
            for (const row of rows) {
              if (row.task_id && row.request_text) {
                // Collapse whitespace runs FIRST, then trim, then cut — and
                // append the ellipsis only when the cut actually happened.
                const text = operatorFacingRequest(tenantRole(db, row.tenant_id), row.task_id, row.request_text);
                const name = text.replace(/\s+/g, ' ').trim();
                if (name.length > 0) {
                  map.set(row.task_id, name.length > 80 ? name.slice(0, 80) + '…' : name);
                }
              }
            }
          } finally {
            try {
              db?.close();
            } catch {
              /* already closed or never opened */
            }
          }
        } catch (err) {
          log('warn', MODULE, 'lookupNames failed, proceeding with empty names', { error: err instanceof Error ? err.message : String(err) });
        }
      }
      return map;
    });

    // Contract 1b: ANY throw from the lookup (default or injected) is one
    // warn and an empty map — never a failure of the pass.
    let namesMap = new Map<string, string>();
    try {
      namesMap = await lookupNames(toMark);
    } catch (err) {
      log('warn', MODULE, 'lookupNames failed, proceeding with empty names', { error: err instanceof Error ? err.message : String(err) });
    }

    const knownNames = toMark.map(id => namesMap.get(id)).filter(name => name !== undefined);
    const n = toMark.length;
    const namesPart = knownNames.length > 0
      ? ' (' + knownNames.slice(0, 5).map(name => `"${name}"`).join(', ') + (knownNames.length > 5 ? ', and ' + (knownNames.length - 5) + ' more' : '') + ')'
      : '';
    
    let body: string;
    if (n === 1) {
      const name = knownNames[0];
      if (name) {
        body = `Back up after the restart — 1 interrupted job picked itself back up ("${name}"); its conversation is being woken with the outcome.`;
      } else {
        body = `Back up after the restart — 1 interrupted job picked itself back up; its conversation is being woken with the outcome.`;
      }
    } else {
      body = `Back up after the restart — ${n} interrupted jobs picked themselves back up${namesPart}; their conversations are being woken with the outcome.`;
    }

    let sent = false;
    try {
      await (deps.notify ?? (async (subject: string, body: string, opts?: { severity?: 'info' | 'warn' | 'error' }) => {
        const { notifyUser } = await import('../../notify.js');
        return notifyUser(subject, body, opts);
      }))('Back up after the restart', body, { severity: 'info' });
      sent = true;
    } catch (err) {
      log('warn', MODULE, 'startup notice notify failed', {
        error: err instanceof Error ? err.message : String(err),
      });
    }

    startupNotice = {
      line: body,
      sent,
      named: knownNames.length,
    };
  }

  const detail: AsyncWorkReconcilerResult['detail'] = {
    marked: toMark,
    skipped: toSkip,
    lanes,
  };
  if (startupNotice) {
    detail.startupNotice = startupNotice;
  }

  return {
    touched: toMark.length,
    detail,
  };
}

export const asyncWorkReconcilerJob: MaintenanceJob = {
  name: 'async-work-reconciler',
  host: 'pa',
  everyMs: 5 * 60 * 1000,
  description:
    'DEAD-LANE WATCHDOG: reads the async-work registry (readLiveAsyncWork) over the 6 h recoverable window ' +
    '(DISPATCH_FILE_STALE_MS, the widest view in which a row can still be acted on) and for every dead row ' +
    '(live:false, non-terminal state, valid vi- task id) appends ONE failed:<taskId> note to the lane\'s own ' +
    'dispatch file via appendObservation. This pulls the row back into every consumer\'s view and lets the ' +
    'EXISTING completion arm (orchestration-turn-close) wake the owning conversation — this job only marks; it ' +
    'does no wake of its own, no ledger writes, no state file. Idempotent by construction: once marked, the ' +
    'row\'s newest token is failed so it no longer matches the dead filter. Fail-open per row: any file-read or ' +
    'append throw for one row logs a warning, skips that row, and continues the others. The job never throws ' +
    'to the runner. Boot/resume coverage is free: the maintenance loop\'s first tick after bot start runs the job; ' +
    'after sleep the next tick reconciles. The registry row is the only arbiter. ' +
    'The first pass after a process start that marks ≥1 interrupted job also posts one notifyUser line naming them — the operator\'s "back up, here is what picked itself up" notice; the wake itself stays the completion arm\'s job.',
  destructive: false,
  shedWhenDegraded: true,
  targets: [],
  async run(ctx: MaintenanceJobContext): Promise<MaintenanceJobResult> {
    return runAsyncWorkReconciler(ctx.now, {});
  },
};