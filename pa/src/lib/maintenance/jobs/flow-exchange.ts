import { spawn } from 'child_process';
import { closeSync, mkdirSync, openSync, readFileSync, writeFileSync } from 'fs';
import { join } from 'path';
import { loadFlowContext } from '../../../commands/flow.js';
import { repoRootFromModule } from '../../git-root.js';
import { diskBelowFloor } from '../../flow/watch.js';
import { runGit, type FlowContext } from '../../flow/run-git.js';
import { page } from '../../flow/page.js';
import type { MaintenanceJob, MaintenanceJobContext, MaintenanceJobResult } from '../types.js';

/**
 * flow-exchange: the machines get each other's framework changes as soon as possible, apart from
 * publication. Every 15 minutes this job compares the private repo with the trunk: when this machine's
 * branch is not yet in the private repo, or another machine's branch holds commits the trunk lacks, it
 * spawns `pa update --from peers` detached (merge the others in, push this branch, rebuild when something
 * merged). Publication to the public repo stays with the publisher's own job and the operator's approval.
 *
 * The check is cheap (one ls-remote, a rev-parse, one merge-base per machine), so a quiet machine pays
 * nothing. An unreachable private remote is a `cannot-check` skip, never an act. The update writes its
 * output to <PA_HOME>/flow/exchange-log.txt (appended) and its outcome to
 * <PA_HOME>/flow/exchange-state.json; when no exchange has fully succeeded for 2 hours the job pages once.
 */
export interface FlowExchangeDeps {
  flowContextFn?: () => Promise<FlowContext> | FlowContext;
  spawnFn?: typeof spawn;
  /** git queries against the trunk (production: `runGit(args, { cwd })`). Must never throw. */
  gitFn?: (args: string[], cwd: string) => { code: number; stdout: string; stderr: string };
  pageFn?: typeof page;
  nowMs?: number;
}

/** Two hours without a full exchange is a stuck exchange (eight 15-minute cycles). */
export const STALL_MS = 2 * 3_600_000;

const SHA = /^[0-9a-f]{40}$/;

function clearFailing(paHome: string): void {
  const p = join(paHome, 'flow', 'exchange-state.json');
  try {
    const st = JSON.parse(readFileSync(p, 'utf8')) as Record<string, unknown>;
    // A failed rebuild is not undone by a quiet round: the install stays older until a rebuild passes.
    if (st.failingSince && st.word !== 'BUILD-FAILED') writeFileSync(p, `${JSON.stringify({ ...st, failingSince: null })}\n`);
  } catch { /* no state yet */ }
}

export async function runFlowExchange(
  ctx: MaintenanceJobContext,
  deps?: FlowExchangeDeps,
): Promise<MaintenanceJobResult> {
  void ctx;
  const flow = await (deps?.flowContextFn ?? loadFlowContext)();
  if (flow.degenerate) return { touched: 0, detail: { skipped: 'no-flow' } };
  if (diskBelowFloor(flow).below) return { touched: 0, detail: { skipped: 'disk-floor' } };
  const peers = (flow.flow.machines ?? []).filter((m) => m !== flow.refs.machine);
  if (peers.length === 0) return { touched: 0, detail: { skipped: 'no-peers' } };

  const git = deps?.gitFn ?? ((args: string[], cwd: string) => runGit(args, { cwd }));
  const cwd = flow.trunk;
  const own = flow.refs.machine_branch;

  const head = git(['rev-parse', `refs/heads/${own}`], cwd);
  const trunkTip = head.stdout.trim();
  if (head.code !== 0 || !SHA.test(trunkTip)) return { touched: 0, detail: { skipped: 'cannot-check' } };

  const wanted = [own, ...peers].map((b) => `refs/heads/${b}`);
  const remote = git(['ls-remote', flow.refs.private_remote, ...wanted], cwd);
  if (remote.code !== 0) return { touched: 0, detail: { skipped: 'cannot-check' } };
  const tips = new Map<string, string>();
  for (const l of remote.stdout.split('\n')) {
    const [sha, ref] = l.trim().split('\t');
    if (sha && ref && SHA.test(sha)) tips.set(ref, sha);
  }

  const reasons: string[] = [];
  if (tips.get(`refs/heads/${own}`) !== trunkTip) reasons.push(`share:${own}`);
  for (const p of peers) {
    const t = tips.get(`refs/heads/${p}`);
    if (!t) continue; // that machine has not shared a branch yet
    // Exit 1 (not contained) or 128 (object not fetched yet) both mean there is something to bring in.
    if (git(['merge-base', '--is-ancestor', t, trunkTip], cwd).code !== 0) reasons.push(`from:${p}`);
  }
  if (reasons.length === 0) {
    // Nothing to exchange means any earlier failure is behind us (reconciled by hand, or the peer moved on):
    // forget it, so a later exchange is not called stuck before it has even tried.
    clearFailing(flow.paHome);
    return { touched: 0, detail: { skipped: 'up-to-date' } };
  }

  // Absence detector (only while there is something to exchange; a quiet machine is never stuck): exchanges that
  // keep failing (a conflict, another session's open files on the same paths, a push the private repo refuses) are
  // said once, when they have failed without a single full success for over STALL_MS.
  let stalled = false;
  try {
    const st = JSON.parse(readFileSync(join(flow.paHome, 'flow', 'exchange-state.json'), 'utf8')) as { at?: string; word?: string; failingSince?: string | null };
    const since = st.failingSince ? Date.parse(st.failingSince) : NaN;
    const now = deps?.nowMs ?? Date.now();
    if (Number.isFinite(since) && now - since > STALL_MS) {
      stalled = true;
      (deps?.pageFn ?? page)({
        subject: `Machine exchange stuck on ${flow.refs.machine}`,
        body: `check: machine exchange on ${flow.refs.machine}\nreason: failing since ${st.failingSince}; last result ${st.word ?? 'unknown'} at ${st.at ?? 'unknown'}\n` +
          `log: ${join(flow.paHome, 'flow', 'exchange-log.txt')}\n`,
        severity: 'warn',
        dedupKey: `flow-exchange-stalled:${flow.refs.machine}`,
      });
    }
  } catch { /* no exchange has run yet */ }

  const spawnDep = deps?.spawnFn ?? spawn;
  const root = await repoRootFromModule(__filename);
  let out: number | 'ignore' = 'ignore';
  try {
    mkdirSync(join(flow.paHome, 'flow'), { recursive: true });
    out = openSync(join(flow.paHome, 'flow', 'exchange-log.txt'), 'a');
  } catch { out = 'ignore'; }
  try {
    const child = spawnDep(process.execPath, [join(root, 'pa', 'dist', 'bin', 'pa.js'), 'update', '--from', 'peers'], {
      cwd: flow.trunk,
      detached: true,
      stdio: ['ignore', out, out],
      windowsHide: true,
    });
    if (typeof child.on === 'function') child.on('error', () => undefined);
    child.unref();
  } finally {
    if (typeof out === 'number') { try { closeSync(out); } catch { /* closed */ } }
  }
  return { touched: 1, detail: { spawned: true, reasons, stalled } };
}

export const flowExchangeJob: MaintenanceJob = {
  name: 'flow-exchange',
  host: 'pa',
  everyMs: 900_000, // 15 min: the operator wants each machine to have the others' changes as soon as possible
  description:
    'Every 15 minutes, compares the private repo with this machine trunk: when this machine branch is not ' +
    'yet shared or another machine branch holds commits the trunk lacks, spawns `pa update --from peers` ' +
    'detached in the trunk (merge the other machines in, push this branch to the private repo, rebuild when ' +
    'something merged). Quiet, flow-less or with an unreachable private remote it does nothing. Publication ' +
    'to the public repo is not part of it.',
  destructive: false,
  shedWhenDegraded: false,
  targets: [], // spawns `pa update`; the update owns every ref it moves
  runWhen: 'always', // exchange is the point of the job; an operator at work is exactly when it matters
  run: runFlowExchange,
};
