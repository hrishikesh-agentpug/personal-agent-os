/**
 * Strings and paths the catchup loop shares with the watchdog launchers that
 * `pa schedules sync` generates (catchup-lane-wedge wave, 2026-09-16): the lane
 * list and its check order, the lane progress breadcrumb, the store-stall
 * marker, the restart page's subject/first line/dedup key, the drill-wedge
 * file, the launcher script path, the stall exit code, and the heartbeat PID
 * file + staleness threshold (moved here W5 WP-5.1 — importing them from
 * commands/catchup.ts closed a scheduler→catchup→registry→staleness-check
 * module cycle that left an undefined hole in MAINTENANCE_JOBS). One owner
 * for every value both sides must agree on. Imports nothing that logs or
 * locks, and nothing from commands/ or scheduler.ts, so both sides of the
 * scheduler <-> catchup import cycle may use it at module top level.
 */
import { mkdirSync, writeFileSync } from 'fs';
import { join } from 'path';
import { paHome } from '../paths.js';

/** The loop's lanes, in the order the launchers check them. */
export const CATCHUP_LOOP_LANES: readonly string[] = ['default', 'reminders', 'maintenance'];

/** Exit code of a loop that stops itself after a store stall. 3 stays budget-exceeded. */
export const CATCHUP_STALL_EXIT_CODE = 4;

export const CATCHUP_LOOP_STALLED_DEDUP_KEY = 'catchup-loop-stalled';
export const CATCHUP_LOOP_PAGE_SUBJECT = 'Catchup loop restarted';
export const CATCHUP_LOOP_PAGE_FIRST_LINE = 'Catchup loop restarted by its watchdog.';
export const CATCHUP_LAUNCHER_UV_THREADPOOL_SIZE = 16;
export const BREADCRUMB_FIELD_MAX_CHARS = 120;

/** Stamps one lane's progress file; `detail` is optional. */
export type LaneProgressFn = (phase: string, detail?: string) => void;

export function catchupLanesDir(): string {
  return join(paHome(), 'catchup-lanes');
}

export function catchupLaneProgressPath(lane: string): string {
  return join(catchupLanesDir(), lane);
}

export function catchupStallMarkerPath(): string {
  return join(paHome(), 'catchup-loop.stalled');
}

// ---------------------------------------------------------------------------
// Heartbeat-based stall detection (2026-09-12 stuck-loop incident)
// ---------------------------------------------------------------------------
//
// Incident: `pa catchup --loop` went silent for 7.5h and self-recovered with
// no operator action. Thread/memory exhaustion were ruled out (the worker
// cap is a fixed, deliberate ceiling, not a leak). What actually happened:
// PidIsLiveNode (S1, scheduler.ts) only proves the PID still belongs to a
// live node.exe — it says nothing about whether that process's EVENT LOOP is
// still turning. Every safety net inside commands/catchup.ts (the wall-clock
// budget, lock-heartbeat renewal, the lane setInterval itself) is ALSO a
// timer running on that same event loop, so a frozen loop — e.g. a
// synchronous fs call blocked on this machine's known D:-drive stalls (see
// machine-notes § Disk) — silently disables every one of them at once. The
// process never crashes (nothing to make the PID disappear) and never logs
// (nothing runs), so the watchdog's liveness check reads "healthy" for as
// long as the freeze lasts. It "self-recovers" only because whatever froze
// the event loop eventually unblocks on its own.
//
// Fix: the loop's PID file doubles as a heartbeat. touchLoopHeartbeat bumps
// its mtime every tick (onTick runs synchronously off the lane setInterval,
// independent of any single lane's completion), so mtime freshness is a
// signal external processes (the VBS watchdog / POSIX cron line) can read
// without asking the process anything. A frozen event loop stops advancing
// it; a live one keeps it within one tick interval. The threshold is read
// fresh at `pa schedules sync` time and baked into the generated
// watchdog/cron artifact — see buildCatchupWatchdogVbs (scheduler.ts) and
// buildCatchupWatchdogCronLine (scheduler.ts).
//
// These three symbols live HERE (not commands/catchup.ts) because scheduler.ts
// is one side of the consumers: importing them from commands/catchup.ts closed
// the cycle scheduler → commands/catchup → maintenance/registry →
// jobs/staleness-check → scheduler, which left an undefined hole in
// MAINTENANCE_JOBS whenever staleness-check.js was evaluated first
// (W5 WP-5.1, 2026-09-28).
export function catchupLoopLockPath(): string {
  return join(paHome(), 'catchup-loop.lock');
}

export const DEFAULT_CATCHUP_LOOP_HEARTBEAT_STALE_MS = 5 * 60_000; // 5x the 60s tick cadence

export function readCatchupLoopHeartbeatStaleMs(): number {
  const n = Number(process.env.PA_CATCHUP_LOOP_HEARTBEAT_STALE_MS);
  return Number.isFinite(n) && n > 0 ? n : DEFAULT_CATCHUP_LOOP_HEARTBEAT_STALE_MS;
}

export function catchupPageBodyPath(): string {
  return join(paHome(), 'catchup-loop-page.txt');
}

export function catchupDrillWedgePath(): string {
  return join(paHome(), 'catchup-drill-wedge');
}

export function catchupWatchdogScriptPath(): string {
  return join(paHome(), 'run-catchup-watchdog.sh');
}

/** Keeps breadcrumbs safe to embed in VBScript, shell and JSON without escaping. */
export function sanitizeBreadcrumbField(value: string | undefined): string {
  return (value ?? '').replace(/[^A-Za-z0-9 ._:\/@,+=-]/g, '_').slice(0, BREADCRUMB_FIELD_MAX_CHARS);
}

export function formatLaneBreadcrumb(isoTs: string, lane: string, phase: string, detail?: string): string {
  return `${isoTs}|${sanitizeBreadcrumbField(lane)}|${sanitizeBreadcrumbField(phase)}|${sanitizeBreadcrumbField(detail)}`;
}

export function formatStallMarker(store: string, target: string): string {
  const cleanTarget = sanitizeBreadcrumbField(target);
  return `store stall: ${sanitizeBreadcrumbField(store)}${cleanTarget ? ` (${cleanTarget})` : ''}`;
}

/** Synchronous by contract: must keep working when async fs in the process is stuck.
 *  Creates the lanes directory on first failure. Returns false instead of throwing. */
export function writeLaneProgress(lane: string, phase: string, detail?: string, now: Date = new Date()): boolean {
  const path = catchupLaneProgressPath(lane);
  const content = formatLaneBreadcrumb(now.toISOString(), lane, phase, detail);
  try {
    writeFileSync(path, content, 'utf8');
    return true;
  } catch {
    try {
      mkdirSync(catchupLanesDir(), { recursive: true });
      writeFileSync(path, content, 'utf8');
      return true;
    } catch {
      return false;
    }
  }
}
