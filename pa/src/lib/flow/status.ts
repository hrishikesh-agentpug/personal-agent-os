/** Status refs (build-spec 2.2, 2.5): `refs/heads/status/<machine>` in the private repo is one parentless commit
 *  with the empty tree whose message is the status JSON line. These are the only force-updated refs. */
import { isoOf, parseStatus, STATUS_PHASE_RE, writeStatus, type StatusRecord, FLOW_TAGGER } from './records.js';
import { gitOut, runGit, lsRemoteTip, flowNow, type FlowContext } from './run-git.js';

export interface StatusSetArgs { phase: string; run?: string | null; night?: string | null; result?: string | null }

export class StatusError extends Error {}

/** Force-push this machine's status ref. Throws StatusError with a short reason key. */
export function setStatus(ctx: FlowContext, a: StatusSetArgs, now: Date = flowNow()): StatusRecord {
  if (!STATUS_PHASE_RE.test(a.phase)) throw new StatusError('bad-phase');
  const machine = ctx.refs.machine;
  const rec: StatusRecord = {
    v: 1, machine, at: isoOf(now), phase: a.phase, run: a.run ?? null, heartbeatAt: isoOf(now), night: a.night ?? null, result: a.result ?? null,
  };
  let sha: string;
  try {
    const tree = gitOut(['mktree'], { cwd: ctx.trunk, input: '' });
    sha = gitOut(['commit-tree', tree, '-F', '-'], {
      cwd: ctx.trunk, input: `${writeStatus(rec)}\n`,
      env: { ...FLOW_TAGGER, GIT_AUTHOR_DATE: rec.at, GIT_COMMITTER_DATE: rec.at },
    });
  } catch { throw new StatusError('commit-failed'); }
  const p = runGit(['push', '--quiet', ctx.refs.private_remote, `+${sha}:refs/heads/status/${machine}`], { cwd: ctx.trunk });
  if (p.code !== 0) throw new StatusError('push-failed');
  return rec;
}

/** The status of `machine` with `ageMin` (minutes since its heartbeat); null when the ref is absent; throws
 *  StatusError('unreachable') when the private repo cannot be read. */
export function getStatus(ctx: FlowContext, machine: string, now: Date = flowNow()): (StatusRecord & { ageMin: number }) | null {
  const ref = `refs/heads/status/${machine}`;
  let tip: string | null;
  try { tip = lsRemoteTip({ cwd: ctx.trunk }, ctx.refs.private_remote, ref); } catch { throw new StatusError('unreachable'); }
  if (tip === null) return null;
  const local = `refs/flow-status/${machine}`;
  const f = runGit(['fetch', '--quiet', '--no-tags', ctx.refs.private_remote, `+${ref}:${local}`], { cwd: ctx.trunk });
  if (f.code !== 0) throw new StatusError('unreachable');
  const msg = runGit(['log', '-1', '--format=%B', local], { cwd: ctx.trunk });
  if (msg.code !== 0) throw new StatusError('unreadable');
  let rec: StatusRecord;
  try { rec = parseStatus(msg.stdout); } catch { throw new StatusError('unreadable'); }
  const ageMin = Math.max(0, Math.floor((now.getTime() - new Date(rec.heartbeatAt).getTime()) / 60_000));
  return { ...rec, ageMin };
}
