import { spawn } from 'child_process';
import { join } from 'path';
import { loadFlowContext } from '../../../commands/flow.js';
import { repoRootFromModule } from '../../git-root.js';
import { diskBelowFloor } from '../../flow/watch.js';
import { runGit, type FlowContext } from '../../flow/run-git.js';
import type { MaintenanceJob, MaintenanceJobContext, MaintenanceJobResult } from '../types.js';

/**
 * flow-pullback (branch-merge-flow WP-17, build-spec 2.9): when the PUBLIC
 * release branch tip is not an ancestor of this machine's trunk tip, the trunk
 * is behind a release that already landed — `pa update --from release` brings it
 * back (detached, so the maintenance lane never blocks on the update's own
 * build + verify-install).
 *
 * "Not an ancestor" covers both behind-divergence and the object simply not
 * existing locally: `git merge-base --is-ancestor` exits non-zero for either,
 * which is exactly the case a pullback must act on. An unreachable public remote
 * is a `cannot-check` skip — a check that cannot run is never an act.
 */
export interface FlowPullbackDeps {
  /** Production reads the live config (role, machine, disk floor, ref map). */
  flowContextFn?: () => Promise<FlowContext> | FlowContext;
  /** The detached `pa update --from release` spawn. */
  spawnFn?: typeof spawn;
  /** git queries against the trunk: ls-remote / rev-parse / merge-base
   *  (production: `runGit(args, { cwd })`). Must never throw. */
  gitFn?: (args: string[], cwd: string) => { code: number; stdout: string; stderr: string };
}

export async function runFlowPullback(
  ctx: MaintenanceJobContext,
  deps?: FlowPullbackDeps,
): Promise<MaintenanceJobResult> {
  void ctx;
  const flow = await (deps?.flowContextFn ?? loadFlowContext)();

  // Spec 2.9 blanket rule: the disk floor comes before any other work.
  if (diskBelowFloor(flow).below) return { touched: 0, detail: { skipped: 'disk-floor' } };
  if (!flow.flow.role) return { touched: 0, detail: { skipped: 'no-role' } };

  const git = deps?.gitFn ?? ((args: string[], cwd: string): { code: number; stdout: string; stderr: string } => runGit(args, { cwd }));
  const cwd = flow.trunk;
  const SHA = /^[0-9a-f]{40}$/;

  const remote = git(['ls-remote', flow.refs.public_remote, `refs/heads/${flow.refs.release_branch}`], cwd);
  if (remote.code !== 0) return { touched: 0, detail: { skipped: 'cannot-check' } };
  const publicTip = (remote.stdout.split('\n')[0] ?? '').split('\t')[0]?.trim() ?? '';
  if (!SHA.test(publicTip)) return { touched: 0, detail: { skipped: 'cannot-check' } };

  const head = git(['rev-parse', 'HEAD'], cwd);
  const trunkTip = head.stdout.trim();
  if (head.code !== 0 || !SHA.test(trunkTip)) return { touched: 0, detail: { skipped: 'cannot-check' } };

  // Exit 0: the release tip is already in the trunk (equal or ancestor). Exit 1
  // (diverged) or 128 (object not in this repo yet) is exactly the case a
  // pullback acts on.
  if (git(['merge-base', '--is-ancestor', publicTip, trunkTip], cwd).code === 0) {
    return { touched: 0, detail: { skipped: 'up-to-date' } };
  }

  const spawnDep = deps?.spawnFn ?? spawn;
  const root = await repoRootFromModule(__filename);
  const child = spawnDep(process.execPath, [join(root, 'pa', 'dist', 'bin', 'pa.js'), 'update', '--from', 'release'], {
    cwd: flow.trunk,
    detached: true,
    stdio: 'ignore',
    windowsHide: true,
  });
  if (typeof child.on === 'function') child.on('error', () => undefined);
  child.unref();
  return { touched: 1, detail: { spawned: true } };
}

export const flowPullbackJob: MaintenanceJob = {
  name: 'flow-pullback',
  host: 'pa',
  everyMs: 3_600_000, // 60 min: an hour behind a landed release is inside the flow's own patience
  description:
    'Checks once an hour whether the public release-branch tip is an ancestor of this machine trunk tip: ' +
    'behind it (or missing locally) spawns `pa update --from release` detached in the trunk; up to date, ' +
    'role-less or an unreachable public remote it does nothing. The disk floor is checked before any git ' +
    'query — below it the job pages the flow disk alarm and checks nothing.',
  destructive: false,
  // The pa host has no DEGRADED signal (runner.ts): declared false — a pullback
  // is recovery work, the same class as push-flow-resume (which never sheds).
  shedWhenDegraded: false,
  targets: [], // spawns `pa update`; the update owns every ref it moves
  runWhen: 'idle', // an update rebuilds and re-verifies the install: operator-quiet only
  run: runFlowPullback,
};
