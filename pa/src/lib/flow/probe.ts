/** `pa flow probe write-path` (build-spec 2.5): with the admin HTTPS credential, from a temp clone, try to push an
 *  empty commit (tree of the tip, parent the tip, message `write-path probe`) to the release branch and to the
 *  merge branch, and to create `flow-probe-<stamp>`. All three must be refused. "Refused" means a non-zero exit
 *  AND `[remote rejected]` in the push stderr: an auth or network failure proves nothing about the rules, so it is
 *  reported as cannot-check and never as REFUSED. */
import { mkdtempSync, rmSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import { FLOW_TAGGER, stampOf } from './records.js';
import { flowNow, gitOut, runGit, type FlowContext } from './run-git.js';

export type PushState = 'refused' | 'accepted' | 'unknown';
export interface ProbeResult { main: PushState; merge: PushState; create: PushState }

export const probeNames = (r: ProbeResult): string[] => (['main', 'merge', 'create'] as const).filter((k) => r[k] === 'accepted');

export function classifyPush(code: number, stderr: string): PushState {
  if (code === 0) return 'accepted';
  return /\[remote rejected\]/.test(stderr) ? 'refused' : 'unknown';
}

/** Run the probe against the `public` remote's fetch URL. Throws Error('probe-setup') when no clone can be made. */
export function writePathProbe(ctx: FlowContext): ProbeResult {
  const { refs, flow } = ctx;
  const url = runGit(['remote', 'get-url', refs.public_remote], { cwd: ctx.trunk });
  if (url.code !== 0) throw new Error('probe-setup');
  const dir = mkdtempSync(join(tmpdir(), 'flow-probe-'));
  try {
    const gd = join(dir, 'probe.git');
    // A bare clone with the heads only: the probe needs the two tips, nothing else.
    const c = runGit(['clone', '--quiet', '--bare', '--no-tags', url.stdout.trim(), gd], { cwd: dir });
    if (c.code !== 0) throw new Error('probe-setup');
    const ident = flow.public_identity
      ? { GIT_AUTHOR_NAME: flow.public_identity.name, GIT_AUTHOR_EMAIL: flow.public_identity.email, GIT_COMMITTER_NAME: flow.public_identity.name, GIT_COMMITTER_EMAIL: flow.public_identity.email }
      : FLOW_TAGGER;
    const probeCommit = (branch: string): string => {
      const tip = gitOut(['rev-parse', `refs/heads/${branch}`], { gitDir: gd });
      return gitOut(['commit-tree', `${tip}^{tree}`, '-p', tip, '-m', 'write-path probe'], { gitDir: gd, env: ident });
    };
    const push = (sha: string, ref: string): PushState => {
      const r = runGit(['push', '--quiet', 'origin', `${sha}:${ref}`], { gitDir: gd, timeoutMs: 120_000 });
      return classifyPush(r.code, r.stderr);
    };
    const out: ProbeResult = { main: 'unknown', merge: 'unknown', create: 'unknown' };
    out.main = push(probeCommit(refs.release_branch), `refs/heads/${refs.release_branch}`);
    const mergeProbe = probeCommit(refs.merge_branch);
    out.merge = push(mergeProbe, `refs/heads/${refs.merge_branch}`);
    out.create = push(mergeProbe, `refs/heads/flow-probe-${stampOf(flowNow())}`);
    return out;
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}
