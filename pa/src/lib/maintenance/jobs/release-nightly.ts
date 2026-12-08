import type { FlowContext } from '../../flow/run-git.js';
import { loadFlowContext } from '../../../commands/flow.js';
import { localDate, spawnCadence, windowOf } from '../../flow/detectors.js';
import { appendNight, readNights } from '../../flow/nights.js';
import { diskBelowFloor } from '../../flow/watch.js';
import type { MaintenanceJob, MaintenanceJobContext, MaintenanceJobResult } from '../types.js';

/**
 * release-nightly (branch-merge-flow WP-17, build-spec 2.9): the dispatcher's
 * scheduled arm. When local time is inside the `flow.nightly` window
 * [start, deadline) and `<PA_HOME>/flow/nights.jsonl` has no `dispatched` row
 * for that night: disk floor first, then the detached
 * `push-cadence.mjs --repo framework --flow release` dispatch, then the
 * `dispatched` row (so a second pass in the same window never double-dispatches).
 *
 * The window is evaluated with the SAME `windowOf` the detector uses, but the
 * dispatcher takes [start, deadline) verbatim — the detector's 30-minute tail
 * exists so a late cycle still judges a run; a late dispatch would start a NEW
 * one. A window that crosses midnight is matched through the previous day's
 * night (the same two-candidate walk `currentWindow` does).
 *
 * Every guard return is a skip record, never a throw (the end-of-day arm's
 * shape): a dispatch that cannot start is recorded, not raised.
 */
export interface ReleaseNightlyDeps {
  /** Production reads the live config (role, nightly window, machine, disk floor). */
  flowContextFn?: () => Promise<FlowContext> | FlowContext;
  /** The detached wrapper dispatch — production `spawnCadence(ctx, [])`, i.e. exactly
   *  `push-cadence.mjs --repo framework --flow release` with the flow's env. */
  spawnCadenceFn?: (ctx: FlowContext, extra: string[]) => boolean;
}

/** The night whose [start, deadline) window contains `now`, or null. Candidates
 *  are tonight and last night (a window may start yesterday and cross midnight). */
export function releaseWindowAt(
  flow: FlowContext,
  now: Date,
): { night: string; startMs: number; deadlineMs: number } | null {
  const today = localDate(now);
  const yesterday = localDate(new Date(now.getFullYear(), now.getMonth(), now.getDate() - 1));
  for (const night of [today, yesterday]) {
    const w = windowOf(flow, night);
    if (w && now.getTime() >= w.startMs && now.getTime() < w.deadlineMs) return w;
  }
  return null;
}

export async function runReleaseNightly(
  ctx: MaintenanceJobContext,
  deps?: ReleaseNightlyDeps,
): Promise<MaintenanceJobResult> {
  const flow = await (deps?.flowContextFn ?? loadFlowContext)();
  const spawnCadenceDep = deps?.spawnCadenceFn ?? spawnCadence;
  const now = new Date(ctx.now);

  if (!flow.flow.role) return { touched: 0, detail: { skipped: 'no-role' } };
  if (flow.flow.role !== 'publisher') return { touched: 0, detail: { skipped: 'not-publisher' } };
  if (!flow.flow.nightly) return { touched: 0, detail: { skipped: 'no-nightly' } };

  const w = releaseWindowAt(flow, now);
  if (!w) return { touched: 0, detail: { skipped: 'outside-window' } };
  if (readNights(flow.paHome).some((r) => r.event === 'dispatched' && r.night === w.night)) {
    return { touched: 0, detail: { skipped: 'already-dispatched', night: w.night } };
  }
  if (diskBelowFloor(flow).below) return { touched: 0, detail: { skipped: 'disk-floor' } };

  if (!spawnCadenceDep(flow, [])) return { touched: 0, detail: { dispatchFailed: true } };
  appendNight(flow.paHome, {
    v: 1,
    night: w.night,
    event: 'dispatched',
    at: now.toISOString(),
    runId: `release-nightly-${now.toISOString()}`,
    result: null,
    class: null,
    reason: null,
    detail: 'release-nightly-dispatch',
  });
  return { touched: 1, detail: { dispatched: true, night: w.night } };
}

export const releaseNightlyJob: MaintenanceJob = {
  name: 'release-nightly',
  host: 'pa',
  everyMs: 300_000, // 5 min: the window opens at flow.nightly.start on the minute
  description:
    'Dispatches the nightly release once per night from the publisher host: inside the flow.nightly ' +
    '[start, deadline) window with no dispatched row for that night in <PA_HOME>/flow/nights.jsonl — disk ' +
    'floor first (below it the job pages the flow disk alarm and does nothing else), then the detached ' +
    'push-cadence.mjs --repo framework --flow release wrapper, then the dispatched row that makes a second ' +
    'pass in the same window a no-op. Role publisher with flow.nightly set; peers and role-less configs skip.',
  destructive: false,
  // The pa host has no DEGRADED signal (runner.ts): this value never sheds a pa
  // job today. Declared false — a release dispatch is flow work, gated by the
  // flow's own checks (role, window, ledger, disk), never by a host state.
  shedWhenDegraded: false,
  targets: [], // dispatches a detached child; the wrapper owns every write
  runWhen: 'always',
  run: runReleaseNightly,
};
