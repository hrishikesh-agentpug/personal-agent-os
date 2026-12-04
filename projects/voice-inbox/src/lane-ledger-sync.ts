/**
 * WP-1 (vi operator-visibility wave, 2026-10-15) — the server-side ledger
 * stamp a lane continuation accept applies: a follow-up turn delivered into a
 * captured lane session (continuation mode `wake` or `append`) must not leave
 * its ledger task rows in `routed` while the woken session works.
 *
 * Lives in the vi SERVER on purpose: pa-core's lane engine is under a
 * documented standing no-ledger-writes constraint
 * (pa/src/lib/lane-engine/conversation-continuation.ts header) — this module
 * is the write, called from pwa-thread-adapter.ts at the decision's
 * consumption point.
 *
 * Narrow + idempotent by construction: only rows whose CURRENT state is
 * `routed` transition (`routed → running` is legal in TASK_TRANSITIONS, and
 * `task.progress` is a legal event for `running`). Rows already `running`
 * (worker telemetry won the race), `done` or otherwise past the window are
 * untouched. `worker_dispatch_id` stays NULL — no dispatch exists at accept
 * time; the fallback's dead-dispatch selector requires a NON-EMPTY dispatch
 * id, so a stamped row can never page as one, and steer/cancel kills (exact
 * dispatch-id match) can never target it. The worker's own telemetry and
 * `task_complete.py` still own the row from here on.
 *
 * WP-4 (same wave, phase 2) adds the completion arm's ledger primitives:
 * `selectNonTerminalTaskIds` (the record's task rows still open — the
 * idempotency of the whole arm: a worker completion that raced it leaves
 * nothing selected) and `markTasksFailed` (a FAILED record's still-open rows
 * go `failed` through the TS transition gate — `task_complete.py --failed` is
 * `--create`-only, so the script cannot do this). The arm's task_complete.py
 * spawn itself lives in pwa-thread-adapter.ts at the onDone/onFailed hooks.
 *
 * answer-completeness WP-D (2026-10-30) retires the completion arm (a settled
 * record never closes its open rows with the reply — resume-on-close) and
 * adds `selectResumableTaskIds`: the non-terminal selection minus ids at
 * `awaiting_input` (an open ask owns the task), the settle arm's resumable
 * set. The onDone/onFailed hooks that consume these live in
 * pwa-thread-adapter.ts.
 */
import type Database from 'better-sqlite3';
import { ledgerPath } from './config.js';
import { openLedger, transitionTask, TERMINAL_TASK_STATES } from './ledger.js';
import type { LaneLog } from './lane-executor.js';

/** The canonical ledger task id shape — anything else is skipped, never thrown on. */
const VI_TASK_ID_RE = /^vi-[0-9a-f]{12}$/;

const EVENT_SUMMARY = "Picked up by the conversation's lane session";

/** WP-4 can-fail neuter flag (vi can-fail neuter technique): a runtime flag
 *  the compiler cannot fold. true ONLY for the WP-4 can-fail proof — it
 *  bypasses the failed-transition in `markTasksFailed` (the WF tests go red).
 *  Shipped value false; never true outside the proof. */
const CANFAIL_WP4_NEUTER = false;

/** Can-fail neuter flag (vi can-fail neuter technique): a runtime flag the
 *  compiler cannot fold. true ONLY for the WP-1 can-fail proof — it bypasses
 *  BOTH the `routed`-only state guard AND the transition (the worker_resource
 *  stamp still runs), so the LS1 and LS2 tests go red. Shipped value false;
 *  never true outside the proof. */
const CANFAIL_PROOF_NEUTER = false;

/** Log seam shape (the adapter's LaneLog). */
export interface LaneLedgerSyncDeps {
  /** Override the default ledger file (tests; default `ledgerPath()`). */
  ledgerPath?: string;
  /** Warn sink; absent = silent (the caller logs the outcome line anyway). */
  log?: LaneLog;
}

/** Module-level ledger-path test seam (vi seam style): the default path
 *  `markLaneTasksRunning` opens when `deps.ledgerPath` is absent. */
let ledgerPathOverride: string | undefined;

export function _setLaneLedgerSyncLedgerPathForTest(path: string | undefined): void {
  ledgerPathOverride = path;
}

type MarkImpl = (taskIds: readonly string[], resource: string, deps?: LaneLedgerSyncDeps, opts?: { from?: ReadonlyArray<'received' | 'routed'> }) => number;

function markLaneTasksRunningImpl(
  taskIds: readonly string[],
  resource: string,
  deps?: LaneLedgerSyncDeps,
  opts?: { from?: ReadonlyArray<'received' | 'routed'> },
): number {
  const log = deps?.log;
  const from: ReadonlySet<string> = new Set(opts?.from ?? ['routed']);
  let db: Database.Database | undefined;
  try {
    db = openLedger(deps?.ledgerPath ?? ledgerPathOverride ?? ledgerPath());
    let stamped = 0;
    // ONE transaction around the whole call: better-sqlite3 nests
    // transitionTask's own transaction as a savepoint, so each row's state
    // change + paired event + identity stamp land together, and the batch is
    // one commit against the python writers' WAL.
    db.transaction(() => {
      const seen = new Set<string>();
      for (const taskId of taskIds) {
        if (!VI_TASK_ID_RE.test(taskId) || seen.has(taskId)) continue;
        seen.add(taskId);
        try {
          // Task-id-keyed read with the tenant taken OFF the row — the same
          // established pattern the python scripts use (route_task.py's
          // task lookup). No un-scoped WRITE exists here: both the transition
          // and the stamp below carry the row's tenant_id.
          const row = db!
            .prepare('SELECT task_id, tenant_id, state FROM tasks WHERE task_id = ?')
            .get(taskId) as { task_id: string; tenant_id: string; state: string } | undefined;
          if (!row || (!CANFAIL_PROOF_NEUTER && !from.has(row.state))) continue;
          if (!CANFAIL_PROOF_NEUTER) {
            transitionTask(db!, row.tenant_id, taskId, 'running', {
              eventKind: 'task.progress',
              eventSummary: EVENT_SUMMARY,
              eventPayload: { worker_resource: resource },
            });
          }
          // The identity stamp: the mirror of task_telemetry.py's first
          // progress write (worker_resource only — the env provenance fields
          // are the worker's to stamp, the server has none).
          db!.prepare('UPDATE tasks SET worker_resource = ? WHERE task_id = ? AND tenant_id = ?').run(
            resource,
            taskId,
            row.tenant_id,
          );
          stamped += 1;
        } catch (err) {
          // Per-row failure (a raced transition, a busy row): warn, keep going.
          log?.('warn', `markLaneTasksRunning skipped ${taskId}: ${(err as Error).message}`, { taskId });
        }
      }
    })();
    return stamped;
  } catch (err) {
    // Whole-call failure (open, schema, transaction): nothing persisted —
    // report 0, never throw into the continuation.
    log?.('warn', `markLaneTasksRunning failed: ${(err as Error).message}`);
    return 0;
  } finally {
    try {
      db?.close();
    } catch {
      /* already closed */
    }
  }
}

let impl: MarkImpl = markLaneTasksRunningImpl;

/**
 * Stamp the given lane turn's task rows `running` with the lane resource.
 * `opts.from` (turn parts slice C) lets the redirect dispatch stamp its
 * `received` follow-up tasks; the default moves only `routed` rows, as before.
 * Never throws; returns the count of rows actually stamped (the idempotent
 * skips and failures are not counted).
 */
export function markLaneTasksRunning(
  taskIds: readonly string[],
  resource: string,
  deps?: LaneLedgerSyncDeps,
  opts?: { from?: ReadonlyArray<'received' | 'routed'> },
): number {
  return impl(taskIds, resource, deps, opts);
}

/**
 * When a lane thread parks, every NON-TERMINAL voice task of that thread
 * whose ledger state is `running` moves to `routed` through the existing
 * TS transition gate. Tasks in any other state are untouched
 * (never move `awaiting_input`, `done`, `failed`, `cancelled`,
 * `received`, `transcribing`).
 * Entering `routed` clears worker_resource / worker_dispatch_id (existing
 * transition behavior). The lane's next dispatch re-marks them `running`
 * through markLaneTasksRunning.
 * Never throws; returns the count of rows actually moved.
 */
export function markLaneTasksParked(
  taskIds: readonly string[],
  deps?: LaneLedgerSyncDeps,
): number {
  const log = deps?.log;
  let db: Database.Database | undefined;
  try {
    db = openLedger(deps?.ledgerPath ?? ledgerPathOverride ?? ledgerPath());
    let marked = 0;
    // ONE transaction around the whole call: better-sqlite3 nests
    // transitionTask's own transaction as a savepoint, so each row's state
    // change + paired event + identity stamp land together, and the batch is
    // one commit against the python writers' WAL.
    db.transaction(() => {
      const seen = new Set<string>();
      for (const taskId of taskIds) {
        if (!VI_TASK_ID_RE.test(taskId) || seen.has(taskId)) continue;
        seen.add(taskId);
        try {
          const row = db!
            .prepare('SELECT task_id, tenant_id, state FROM tasks WHERE task_id = ?')
            .get(taskId) as { task_id: string; tenant_id: string; state: string } | undefined;
          if (!row) continue;
          // Only move tasks that are in `running` state (non-terminal).
          // Tasks in any other state are untouched.
          if (row.state !== 'running') continue;
          transitionTask(db!, row.tenant_id, taskId, 'routed', {
            eventKind: 'task.routed',
            eventSummary: 'Parked lane turn',
            eventPayload: {},
          });
          marked += 1;
        } catch (err) {
          // Per-row failure (a raced transition, a busy row): warn, keep going.
          log?.('warn', `markLaneTasksParked skipped ${taskId}: ${(err as Error).message}`, { taskId });
        }
      }
    })();
    return marked;
  } catch (err) {
    // Whole-call failure (open, schema, transaction): nothing persisted —
    // report 0, never throw into the continuation.
    log?.('warn', `markLaneTasksParked failed: ${(err as Error).message}`);
    return 0;
  } finally {
    try {
      db?.close();
    } catch {
      /* already closed */
    }
  }
}

/** Module-level impl test seam: the adapter tests stub the mark out (they must
 *  never touch a real ledger); undefined restores the real implementation. */
export function _setLaneLedgerSyncMarkForTest(fn: MarkImpl | undefined): void {
  impl = fn ?? markLaneTasksRunningImpl;
}

type SelectImpl = (taskIds: readonly string[], deps?: LaneLedgerSyncDeps) => string[];

function selectNonTerminalTaskIdsImpl(
  taskIds: readonly string[],
  deps?: LaneLedgerSyncDeps,
): string[] {
  if (taskIds.length === 0) return [];
  const log = deps?.log;
  let db: Database.Database | undefined;
  try {
    db = openLedger(deps?.ledgerPath ?? ledgerPathOverride ?? ledgerPath());
    const out: string[] = [];
    const seen = new Set<string>();
    for (const taskId of taskIds) {
      if (!VI_TASK_ID_RE.test(taskId) || seen.has(taskId)) continue;
      seen.add(taskId);
      try {
        // Read-only, task-id-keyed (tenant is read off the row by the writers;
        // a selection needs no tenant). Malformed ids and missing rows are
        // simply not selected — never thrown on.
        const row = db!
          .prepare('SELECT state FROM tasks WHERE task_id = ?')
          .get(taskId) as { state: string } | undefined;
        if (row && !TERMINAL_TASK_STATES.has(row.state)) out.push(taskId);
      } catch (err) {
        log?.('warn', `selectNonTerminalTaskIds skipped ${taskId}: ${(err as Error).message}`, { taskId });
      }
    }
    return out;
  } catch (err) {
    // Whole-call failure: an honest empty selection means the arm no-ops —
    // the row stays for the existing sweeps, never a fabricated arm.
    log?.('warn', `selectNonTerminalTaskIds failed: ${(err as Error).message}`);
    return [];
  } finally {
    try {
      db?.close();
    } catch {
      /* already closed */
    }
  }
}

let selectImpl: SelectImpl = selectNonTerminalTaskIdsImpl;

/**
 * The given task ids whose ledger rows are NOT terminal
 * (`TERMINAL_TASK_STATES`). Never throws; a malformed id or missing row
 * is never selected. This selection IS the arm's idempotency (spec §4
 * decision 5) — no dedup file, no stamps.
 */
export function selectNonTerminalTaskIds(
  taskIds: readonly string[],
  deps?: LaneLedgerSyncDeps,
): string[] {
  return selectImpl(taskIds, deps);
}

export function _setLaneLedgerSyncSelectForTest(fn: SelectImpl | undefined): void {
  selectImpl = fn ?? selectNonTerminalTaskIdsImpl;
}

type ResumableImpl = (taskIds: readonly string[], deps?: LaneLedgerSyncDeps) => string[];

function selectResumableTaskIdsImpl(
  taskIds: readonly string[],
  deps?: LaneLedgerSyncDeps,
): string[] {
  if (taskIds.length === 0) return [];
  const log = deps?.log;
  let db: Database.Database | undefined;
  try {
    db = openLedger(deps?.ledgerPath ?? ledgerPathOverride ?? ledgerPath());
    const out: string[] = [];
    const seen = new Set<string>();
    for (const taskId of taskIds) {
      if (!VI_TASK_ID_RE.test(taskId) || seen.has(taskId)) continue;
      seen.add(taskId);
      try {
        // The same reader as the non-terminal selection, plus one guard: an
        // id sitting at `awaiting_input` has an open ask that owns the task —
        // the resume arm must never resume over it (WP-D, SPEC line 428).
        const row = db!
          .prepare('SELECT state FROM tasks WHERE task_id = ?')
          .get(taskId) as { state: string } | undefined;
        if (!row || TERMINAL_TASK_STATES.has(row.state) || row.state === 'awaiting_input') continue;
        out.push(taskId);
      } catch (err) {
        log?.('warn', `selectResumableTaskIds skipped ${taskId}: ${(err as Error).message}`, { taskId });
      }
    }
    return out;
  } catch (err) {
    // Whole-call failure: an honest empty selection means the arm no-ops —
    // the row stays for the next settle pass, never a fabricated arm.
    log?.('warn', `selectResumableTaskIds failed: ${(err as Error).message}`);
    return [];
  } finally {
    try {
      db?.close();
    } catch {
      /* already closed */
    }
  }
}

let resumableImpl: ResumableImpl = selectResumableTaskIdsImpl;

/**
 * The given task ids whose ledger rows are neither terminal nor at
 * `awaiting_input` — the resume-on-close arm's resumable set (the
 * non-terminal selection minus open asks). Never throws; a malformed id or
 * missing row is never selected.
 */
export function selectResumableTaskIds(
  taskIds: readonly string[],
  deps?: LaneLedgerSyncDeps,
): string[] {
  return resumableImpl(taskIds, deps);
}

export function _setLaneLedgerSyncResumableForTest(fn: ResumableImpl | undefined): void {
  resumableImpl = fn ?? selectResumableTaskIdsImpl;
}

type MarkFailedImpl = (taskIds: readonly string[], reason: string, deps?: LaneLedgerSyncDeps) => number;

function markTasksFailedImpl(
  taskIds: readonly string[],
  reason: string,
  deps?: LaneLedgerSyncDeps,
): number {
  if (taskIds.length === 0) return 0;
  const log = deps?.log;
  let db: Database.Database | undefined;
  try {
    db = openLedger(deps?.ledgerPath ?? ledgerPathOverride ?? ledgerPath());
    let marked = 0;
    // ONE transaction; better-sqlite3 nests transitionTask's own transaction
    // as a savepoint (same shape as markLaneTasksRunning above).
    db.transaction(() => {
      const seen = new Set<string>();
      for (const taskId of taskIds) {
        if (!VI_TASK_ID_RE.test(taskId) || seen.has(taskId)) continue;
        seen.add(taskId);
        try {
          const row = db!
            .prepare('SELECT task_id, tenant_id, state FROM tasks WHERE task_id = ?')
            .get(taskId) as { task_id: string; tenant_id: string; state: string } | undefined;
          // Non-terminal only — the selection is the dedup: terminal rows
          // (including an earlier arm's `failed`) are never re-marked.
          if (!row || TERMINAL_TASK_STATES.has(row.state)) continue;
          if (!CANFAIL_WP4_NEUTER) {
            transitionTask(db!, row.tenant_id, taskId, 'failed', {
              eventKind: 'task.failed',
              eventSummary: reason,
            });
          }
          marked += 1;
        } catch (err) {
          // Per-row failure (an illegal move such as transcribing→failed, a
          // raced transition): warn, keep going.
          log?.('warn', `markTasksFailed skipped ${taskId}: ${(err as Error).message}`, { taskId });
        }
      }
    })();
    return marked;
  } catch (err) {
    log?.('warn', `markTasksFailed failed: ${(err as Error).message}`);
    return 0;
  } finally {
    try {
      db?.close();
    } catch {
      /* already closed */
    }
  }
}

let markFailedImpl: MarkFailedImpl = markTasksFailedImpl;

/**
 * Mark the given still-open task rows `failed` with `reason` as the paired
 * `task.failed` event summary. Never throws; returns the count of rows
 * actually marked. Residual (accepted, wave spec R8): this thin gate path
 * skips `task_complete.py`'s pending-ask expiry — `transitionTask`'s own
 * awaiting→X expiry covers `awaiting_input` rows.
 */
export function markTasksFailed(
  taskIds: readonly string[],
  reason: string,
  deps?: LaneLedgerSyncDeps,
): number {
  return markFailedImpl(taskIds, reason, deps);
}

export function _setLaneLedgerSyncMarkFailedForTest(fn: MarkFailedImpl | undefined): void {
  markFailedImpl = fn ?? markTasksFailedImpl;
}

/**
 * Progress-cadence brief B (operator feedback vi-39e193f4c0a8, 2026-11-26): the
 * engine-side "Still working" heartbeat's reader. For the given ids, keep ONLY
 * well-formed `vi-` ids whose ledger row is CURRENTLY `running`, and report
 * each one's newest `task.progress` event `ts` (null when the task has never
 * posted progress — the caller then measures silence from the run's start).
 *
 * Read-only and deliberately narrow: no state change, no write, no dedup
 * stamp — the adapter decides whether the silence is long enough to post, and
 * `task_telemetry.py`'s own B8 dedup stays the only writer-side guard.
 *
 * Same fail-open shape as the other readers in this file: any whole-call
 * failure warns and returns the entries read so far, a per-task failure warns
 * and skips that task, and NOTHING ever throws into the dispatch lifecycle.
 */
export function laneHeartbeatCandidates(
  taskIds: readonly string[],
  deps?: LaneLedgerSyncDeps,
): Array<{ taskId: string; lastProgressTs: string | null }> {
  if (taskIds.length === 0) return [];
  const log = deps?.log;
  let db: Database.Database | undefined;
  const out: Array<{ taskId: string; lastProgressTs: string | null }> = [];
  try {
    db = openLedger(deps?.ledgerPath ?? ledgerPathOverride ?? ledgerPath());
    const seen = new Set<string>();
    for (const taskId of taskIds) {
      if (!VI_TASK_ID_RE.test(taskId) || seen.has(taskId)) continue;
      seen.add(taskId);
      try {
        // Task-id-keyed read, tenant taken off the row by the writers — the
        // same established pattern as the selections above.
        const row = db!
          .prepare('SELECT state FROM tasks WHERE task_id = ?')
          .get(taskId) as { state: string } | undefined;
        if (!row || row.state !== 'running') continue;
        const ev = db!
          .prepare(
            "SELECT ts FROM events WHERE task_id = ? AND kind = 'task.progress'" +
              ' ORDER BY event_id DESC LIMIT 1'
          )
          .get(taskId) as { ts?: string | null } | undefined;
        out.push({ taskId, lastProgressTs: typeof ev?.ts === 'string' ? ev.ts : null });
      } catch (err) {
        log?.('warn', `laneHeartbeatCandidates skipped ${taskId}: ${(err as Error).message}`, { taskId });
      }
    }
    return out;
  } catch (err) {
    // Whole-call failure (open, schema): the heartbeat must read as "no
    // candidates" rather than break a live dispatch.
    log?.('warn', `laneHeartbeatCandidates failed: ${(err as Error).message}`);
    return out;
  } finally {
    try {
      db?.close();
    } catch {
      /* already closed */
    }
  }
}
