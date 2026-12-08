/** `pa flow handover` (build-spec 2.5): hand a candidate to the publisher by pushing the machine branch to the
 *  private repo and creating the approval tag. Plain pushes only; nothing here touches the public repo. */
import { readFileSync } from 'fs';
import { join } from 'path';
import { approvalName, createTag, isoOf, sha256Hex, stampOf, writeApproval, dateOfStamp } from './records.js';
import { gitOut, runGit, lsRemoteTip, flowNow, isSha40, sha12, type FlowContext } from './run-git.js';

export interface HandoverResult { lines: string[]; code: number }

/** Plain fast-forward-only push of `sha` to `<remote> <destRef>`. 'diverged' when the remote holds a commit
 *  that is not an ancestor of `sha`. Throws on any other failure. */
export function fastForwardPush(cwd: string, remote: string, sha: string, destRef: string): 'ok' | 'diverged' {
  const tip = lsRemoteTip({ cwd }, remote, destRef);
  if (tip === sha) return 'ok';
  if (tip !== null) {
    const f = runGit(['fetch', '--quiet', '--no-tags', remote, destRef], { cwd });
    if (f.code !== 0) throw new Error('fetch-failed');
    if (runGit(['merge-base', '--is-ancestor', tip, sha], { cwd }).code !== 0) return 'diverged';
  }
  const p = runGit(['push', '--quiet', remote, `${sha}:${destRef}`], { cwd });
  if (p.code !== 0) {
    const again = lsRemoteTip({ cwd }, remote, destRef);
    if (again !== null && again !== sha && runGit(['merge-base', '--is-ancestor', again, sha], { cwd }).code !== 0) return 'diverged';
    throw new Error('push-failed');
  }
  return 'ok';
}

function readMessage(file: string): string | null {
  let raw: Buffer;
  try { raw = readFileSync(file); } catch { return null; }
  const text = raw.toString('utf8');
  if (raw.length === 0 || !Buffer.from(text, 'utf8').equals(raw)) return null; // empty or not valid UTF-8
  return text;
}

/** A free approval tag name for `machine`: the stamp advances by whole seconds past any existing name. */
function freeApprovalName(ctx: FlowContext, machine: string, now: Date): string {
  let t = now.getTime();
  for (let i = 0; i < 600; i++, t += 1000) {
    const name = approvalName(machine, stampOf(new Date(t)));
    const local = runGit(['rev-parse', '-q', '--verify', `refs/tags/${name}`], { cwd: ctx.trunk }).code === 0;
    if (!local && lsRemoteTip({ cwd: ctx.trunk }, ctx.refs.private_remote, `refs/tags/${name}`) === null) return name;
  }
  throw new Error('no-free-stamp');
}

export interface HandoverArgs { messageFile: string; task?: string; fix?: { commit: string; branch: string } }

export function handover(ctx: FlowContext, a: HandoverArgs): HandoverResult {
  const { refs } = ctx;
  const now = flowNow();
  const message = readMessage(a.messageFile);
  if (message === null) return { lines: ['FLOW HANDOVER FAILED reason=bad-message-file'], code: 1 };
  const pubRef = `refs/heads/${refs.merge_branch}`;
  const f = runGit(['fetch', '--quiet', '--no-tags', refs.public_remote, `+${pubRef}:refs/remotes/${refs.public_remote}/${refs.merge_branch}`], { cwd: ctx.trunk });
  if (f.code !== 0) return { lines: ['FLOW HANDOVER FAILED reason=cannot-fetch-public'], code: 1 };
  const mergeTip = gitOut(['rev-parse', `refs/remotes/${refs.public_remote}/${refs.merge_branch}`], { cwd: ctx.trunk });

  let candidate: string;
  let machine: string;
  let destRef: string;
  if (a.fix) {
    if (!/^fix\/\d{8}-\d+$/.test(a.fix.branch)) return { lines: ['FLOW HANDOVER FAILED reason=bad-fix-branch'], code: 2 };
    const c = runGit(['rev-parse', '--verify', '-q', `${a.fix.commit}^{commit}`], { cwd: ctx.trunk });
    if (c.code !== 0 || !isSha40(c.stdout.trim())) return { lines: ['FLOW HANDOVER FAILED reason=unknown-commit'], code: 1 };
    candidate = c.stdout.trim();
    machine = 'fix';
    destRef = `refs/heads/${a.fix.branch}`;
    const parents = gitOut(['rev-list', '--parents', '-n', '1', candidate], { cwd: ctx.trunk }).split(' ').slice(1);
    if (parents.length !== 1 || parents[0] !== mergeTip) return { lines: [`FLOW HANDOVER STALE-BASE merge=${sha12(mergeTip)} candidate=${sha12(candidate)}`], code: 4 };
  } else {
    machine = refs.machine;
    destRef = `refs/heads/${refs.machine_branch}`;
    const k = runGit(['rev-parse', '--verify', '-q', `${destRef}^{commit}`], { cwd: ctx.trunk });
    if (k.code !== 0) return { lines: ['FLOW HANDOVER FAILED reason=no-machine-branch'], code: 1 };
    candidate = k.stdout.trim();
    const treeOf = (x: string): string => gitOut(['rev-parse', `${x}^{tree}`], { cwd: ctx.trunk });
    if (treeOf(candidate) === treeOf(mergeTip)) return { lines: [`FLOW HANDOVER NOTHING-NEW merge=${sha12(mergeTip)}`], code: 0 };
    if (runGit(['merge-base', '--is-ancestor', mergeTip, candidate], { cwd: ctx.trunk }).code !== 0) {
      return { lines: [`FLOW HANDOVER STALE-BASE merge=${sha12(mergeTip)} candidate=${sha12(candidate)}`], code: 4 };
    }
  }
  const uncommitted = a.fix ? 0 : runGit(['status', '--porcelain'], { cwd: ctx.trunk }).stdout.split('\n').filter((l) => l.trim() !== '').length;

  try {
    if (fastForwardPush(ctx.trunk, refs.private_remote, candidate, destRef) === 'diverged') {
      return { lines: [`FLOW HANDOVER DIVERGED branch=${destRef.slice('refs/heads/'.length)}`], code: 5 };
    }
  } catch { return { lines: ['FLOW HANDOVER FAILED reason=push-failed'], code: 1 }; }

  let name: string;
  try {
    name = freeApprovalName(ctx, machine, now);
    const body = writeApproval({
      machine, candidate, baseMerge: mergeTip, task: a.task && a.task.trim() !== '' ? a.task.trim() : 'none',
      requestedAt: isoOf(dateOfStamp(name.split('/')[2])), message, messageSha256: sha256Hex(Buffer.from(message, 'utf8')),
    });
    createTag({ cwd: ctx.trunk }, name, candidate, body, join(ctx.paHome, 'flow', 'tmp'));
  } catch { return { lines: ['FLOW HANDOVER FAILED reason=tag-failed'], code: 1 }; }
  const push = runGit(['push', '--quiet', refs.private_remote, `refs/tags/${name}:refs/tags/${name}`], { cwd: ctx.trunk });
  if (push.code !== 0) {
    runGit(['tag', '-d', name], { cwd: ctx.trunk });
    return { lines: ['FLOW HANDOVER FAILED reason=tag-push-failed'], code: 1 };
  }
  return { lines: [`APPROVAL: ${name}`, `FLOW HANDOVER OK approval=${name} candidate=${candidate} base=${mergeTip} uncommitted=${uncommitted}`], code: 0 };
}
