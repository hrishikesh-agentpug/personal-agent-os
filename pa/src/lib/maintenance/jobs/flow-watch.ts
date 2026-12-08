import type { FlowContext } from '../../flow/run-git.js';
import { loadFlowContext } from '../../../commands/flow.js';
import { peerCycle } from '../../flow/peer.js';
import { diskBelowFloor, watchCycle, type Emit } from '../../flow/watch.js';
import type { MaintenanceJob, MaintenanceJobContext, MaintenanceJobResult } from '../types.js';

/**
 * flow-watch (branch-merge-flow WP-17, build-spec 2.9): one in-process cycle of
 * the publisher/peer loop on every pass — the `pa flow watch` / `pa flow peer`
 * code path itself, never a shell-out (a cycle already carries its own checks:
 * disk, recover, publish, PR re-targeting, public state, detectors, morning /
 * ruleset probes for the publisher; fetch, scan spawn, off-host detector, status
 * heartbeat for the peer).
 *
 * The role chooses the cycle: `publisher` → watch, `peer` → peer, absent → skip
 * (a role-less config is a single-remote install where the flow does not run).
 * The disk floor is checked BEFORE the cycle so a below-floor pass pages once
 * (dedup key `flow:disk:<machine>`) instead of once here and once inside.
 */
export interface FlowWatchDeps {
  /** Production reads the live config (role, machine, disk floor, ledger paths). */
  flowContextFn?: () => Promise<FlowContext> | FlowContext;
  /** Production runs the real publisher cycle. */
  watchCycleFn?: (ctx: FlowContext, emit: Emit) => Promise<void>;
  /** Production runs the real peer cycle. */
  peerCycleFn?: (ctx: FlowContext, emit: Emit) => Promise<void>;
}

export async function runFlowWatch(
  ctx: MaintenanceJobContext,
  deps?: FlowWatchDeps,
): Promise<MaintenanceJobResult> {
  void ctx;
  const flow = await (deps?.flowContextFn ?? loadFlowContext)();

  // Spec 2.9 blanket rule: the disk floor comes before any other work.
  if (diskBelowFloor(flow).below) return { touched: 0, detail: { skipped: 'disk-floor' } };
  if (!flow.flow.role) return { touched: 0, detail: { skipped: 'no-role' } };

  const emit: Emit = (line) => console.log(line);
  if (flow.flow.role === 'publisher') {
    await (deps?.watchCycleFn ?? watchCycle)(flow, emit);
  } else {
    await (deps?.peerCycleFn ?? peerCycle)(flow, emit);
  }
  return { touched: 1, detail: { cycle: flow.flow.role } };
}

export const flowWatchJob: MaintenanceJob = {
  name: 'flow-watch',
  host: 'pa',
  everyMs: 300_000, // 5 min: the cycles' own checks run on their 30 min detectors
  description:
    'Runs one release-flow cycle in-process on every pass: role publisher → the `pa flow watch` cycle ' +
    '(disk, recover, publish, pull-request re-targeting, public state, detectors, morning/ruleset/freshness ' +
    'checks), role peer → the `pa flow peer` cycle (disk, private fetch, scan spawn, off-host detector, ' +
    'peer-alive heartbeat). The disk floor is checked first: below it the job pages the flow disk alarm and ' +
    'runs no cycle. A config with no flow.role skips.',
  destructive: false,
  // The pa host has no DEGRADED signal (runner.ts): declared false — supervision
  // of the flow is the product of this wave, not housekeeping.
  shedWhenDegraded: false,
  targets: [], // reads and reports; every write is inside the cycle's own contract
  runWhen: 'always',
  run: runFlowWatch,
};
