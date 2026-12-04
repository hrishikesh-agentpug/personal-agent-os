/** Dispatch start deadline + pre-spawn cancel (dispatch-durability 2026-10-22, WP-3).
 *
 * A dispatch that holds a worker slot but never reaches spawn() is the 2026-10-21
 * ~8-minute blocker class. The start deadline caps the pre-spawn path at
 * PA_WORKER_START_DEADLINE_MS (default 90_000); on breach the pending pre-spawn
 * work is abandoned (it can never spawn — the spawn is reachable only on the
 * not-aborted path), locks/slot/window are released via the outer finally, and
 * executeWorker returns a failed CommandResult so the lane ladder fails over.
 */
export const WORKER_START_DEADLINE_ERROR = 'worker start deadline exceeded';
export const WORKER_CANCELLED_BEFORE_SPAWN_ERROR = 'cancelled before the worker started';
export const WORKER_START_DEADLINE_ENV = 'PA_WORKER_START_DEADLINE_MS';
export const DEFAULT_WORKER_START_DEADLINE_MS = 90_000;

/** env value parsed as a non-negative integer; 0 disables; unset/invalid → default. Read at call time. */
export function resolveWorkerStartDeadlineMs(): number {
  const raw = parseInt(process.env[WORKER_START_DEADLINE_ENV] ?? '', 10);
  if (Number.isFinite(raw) && raw >= 0) return raw;
  return DEFAULT_WORKER_START_DEADLINE_MS;
}

export class WorkerStartDeadlineError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'WorkerStartDeadlineError';
  }
}
