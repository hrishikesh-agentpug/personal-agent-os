/** `pa flow promote` (build-spec 2.5): move the public release branch to a commit already on the merge branch,
 *  plain push from the publisher clone, under the public-write lock, with a ledger intent first. The move rides a
 *  pull request from the merge branch to the release branch (operator decision 2026-12-10): the open one is reused
 *  or one is opened, and the fast-forward push of its head closes it as merged, so main keeps merge's lineage. */
import { spawnSync } from 'child_process';
import { acquireLock, releaseLock } from './lock.js';
import { closeIntent, writeIntent } from './ledger.js';
import { fetchPublic, publisherGitDir, settleFailedPush, LOCK_WAIT_SEC } from './publish.js';
import { flowNow, isSha40, lsRemoteTip, runGit, sha12, type FlowContext } from './run-git.js';

export interface PromoteResult { line: string; code: number }

/** The release pull request (merge -> release branch): `open` when one is open, `opened` when this call opened it,
 *  `none` when gh is unavailable or refuses (the privacy read and the checks already gate the move; the push of
 *  the merge tip is what GitHub records as the merge). Output holds no private text. */
export function releasePullRequest(ctx: FlowContext, M: string, now: Date = flowNow()): 'open' | 'opened' | 'none' {
  const repo = ctx.flow.public_repo;
  if (!repo) return 'none';
  const gh = (args: string[]) => spawnSync(ctx.flow.gh_bin, args, { encoding: 'utf8', windowsHide: true, timeout: 60_000, shell: process.platform === 'win32' });
  const base = ctx.refs.release_branch; const head = ctx.refs.merge_branch;
  const list = gh(['pr', 'list', '--repo', repo, '--base', base, '--head', head, '--state', 'open', '--json', 'number']);
  if (list.status !== 0) return 'none';
  try { if ((JSON.parse(list.stdout || '[]') as unknown[]).length > 0) return 'open'; } catch { return 'none'; }
  const day = now.toISOString().slice(0, 10);
  const made = gh(['pr', 'create', '--repo', repo, '--base', base, '--head', head, '--title', `Release ${day}`,
    '--body', `Nightly release: moves ${base} to ${sha12(M)} after the privacy read and the checks passed. Merged automatically by the release flow.`]);
  return made.status === 0 ? 'opened' : 'none';
}

export async function promote(ctx: FlowContext, o: { to: string; expect: string; lockHolder?: string }): Promise<PromoteResult> {
  const { refs } = ctx;
  const gd = publisherGitDir(ctx);
  if (!gd) return { line: 'FLOW PROMOTE FAILED reason=no-publisher-clone', code: 1 };
  const holder = o.lockHolder ?? `promote:${sha12(o.to)}`;
  const refused = (reason: string): PromoteResult => ({ line: `FLOW PROMOTE REFUSED reason=${reason}`, code: 4 });
  const relRef = `refs/heads/${refs.release_branch}`;
  const mergeRef = `refs/remotes/${refs.public_remote}/${refs.merge_branch}`;

  if (!fetchPublic(ctx, gd)) return { line: 'FLOW PROMOTE FAILED reason=cannot-fetch-public', code: 1 };
  if (!isSha40(o.expect)) return refused('expect-mismatch');
  const m = runGit(['rev-parse', '--verify', '-q', `${o.to}^{commit}`], { gitDir: gd });
  const M = m.stdout.trim();
  if (m.code !== 0 || !isSha40(M)) return refused('not-on-merge');

  const lock = await acquireLock(ctx.paHome, holder, process.pid, LOCK_WAIT_SEC);
  if (!lock.ok) return { line: `FLOW LOCK BUSY holder=${lock.holder} pid=${lock.pid}`, code: 9 };
  try {
    let R: string | null;
    try { R = lsRemoteTip({ gitDir: gd }, refs.public_remote, relRef); } catch { return { line: 'FLOW PROMOTE FAILED reason=cannot-read-public', code: 1 }; }
    if (R !== o.expect) return refused('expect-mismatch');
    if (runGit(['cat-file', '-e', `${R}^{commit}`], { gitDir: gd }).code !== 0) {
      // the release tip may be unknown to this clone when it is not on the merge branch: fetch it
      runGit(['fetch', '--quiet', '--no-tags', refs.public_remote, relRef], { gitDir: gd });
    }
    if (runGit(['merge-base', '--is-ancestor', R, M], { gitDir: gd }).code !== 0) return refused('not-descendant');
    if (runGit(['merge-base', '--is-ancestor', M, mergeRef], { gitDir: gd }).code !== 0) return refused('not-on-merge');

    const pr = releasePullRequest(ctx, M);
    const intent = writeIntent(ctx.paHome, flowNow(), { kind: 'promote', ref: relRef, old: R, new: M, approval: 'none', verdicts: [] });
    const push = runGit(['push', '--quiet', refs.public_remote, `${M}:${relRef}`], { gitDir: gd, env: { PA_HOME: ctx.paHome } });
    if (push.code !== 0) {
      // The server tip settles the intent (a push can land although git reports a failure); an unreadable
      // tip leaves it open for recover.
      if (settleFailedPush(ctx, gd, intent).state !== 'done') return refused('push-rejected');
    } else {
      let back: string | null = null;
      try { back = lsRemoteTip({ gitDir: gd }, refs.public_remote, relRef); } catch { back = null; }
      if (back !== M) return { line: 'FLOW PROMOTE FAILED reason=read-back-mismatch', code: 1 }; // intent stays open for recover
      closeIntent(ctx.paHome, flowNow(), intent, 'done');
    }
    return { line: `FLOW PROMOTE PROMOTED release=${sha12(R)}..${sha12(M)} pr=${pr}`, code: 0 };
  } finally {
    if (!lock.reentrant) releaseLock(ctx.paHome, holder);
  }
}

