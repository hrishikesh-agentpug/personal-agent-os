/** `pa flow privacy-check` (build-spec 2.5.2; operator decision 2026-12-10): the ONE privacy read of the flow. It runs
 *  on the publisher, before the merge branch moves to the release branch. Every first-parent commit of R..M must be
 *  explained (a ledger `done` row written by this flow, or a merged pull request); then the full read (the regex
 *  tools plus the strict read, carrying over unchanged pieces) judges M's tree together with the messages of
 *  every commit in R..M. Publication into the merge branch runs no read of its own, and no other machine reads. */
import { spawnSync } from 'child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import { readLedger } from './ledger.js';
import { fetchPrivate, fetchPublic, publisherGitDir } from './publish.js';
import { isSha40, runGit, scriptsDir, sha12, type FlowContext } from './run-git.js';

export interface PrivacyResult { line: string; code: number }

/** ONE home of the merged-PR test (O33): `detectors.ts` imports this; never a second copy. */
export function mergedPullRequest(ctx: FlowContext, x: string): boolean {
  const repo = ctx.flow.public_repo;
  if (!repo) return false;
  const r = spawnSync(ctx.flow.gh_bin, ['api', `repos/${repo}/commits/${x}/pulls`], { encoding: 'utf8', windowsHide: true, timeout: 60_000, shell: process.platform === 'win32' });
  if (r.status !== 0) return false;
  try {
    const arr = JSON.parse(r.stdout) as Array<{ merged_at?: string | null; merge_commit_sha?: string }>;
    return Array.isArray(arr) && arr.some((p) => !!p.merged_at && p.merge_commit_sha === x);
  } catch { return false; }
}

export function privacyCheck(ctx: FlowContext, o: { commit: string; since: string }): PrivacyResult {
  const gd = publisherGitDir(ctx);
  const repo = gd ? { gitDir: gd } : { cwd: ctx.trunk };
  if (gd) { fetchPublic(ctx, gd); fetchPrivate(ctx, gd); }
  const resolve = (rev: string): string | null => {
    const r = runGit(['rev-parse', '--verify', '-q', `${rev}^{commit}`], repo);
    return r.code === 0 && isSha40(r.stdout.trim()) ? r.stdout.trim() : null;
  };
  const M = resolve(o.commit);
  const R = resolve(o.since);
  if (!M || !R) return { line: 'FLOW PRIVACY FAILED reason=unknown-revision', code: 1 };
  const walk = runGit(['rev-list', '--first-parent', `${R}..${M}`], repo);
  if (walk.code !== 0) return { line: 'FLOW PRIVACY FAILED reason=cannot-walk', code: 1 }; // never "zero commits"
  const xs = walk.stdout.split('\n').filter(Boolean);
  const rows = readLedger(ctx.paHome).filter((r) => r.status === 'done' && (r.kind === 'publish' || r.kind === 'fix'));
  for (const x of xs) {
    let explained = rows.some((r) => r.new === x);
    if (!explained) explained = mergedPullRequest(ctx, x);
    if (!explained) return { line: `FLOW PRIVACY UNEXPLAINED commit=${sha12(x)}`, code: 7 };
  }
  // The full read of M. The message file holds every public commit message of R..M, so a private string in a
  // publication message is judged as well as one in the tree.
  const dir = mkdtempSync(join(tmpdir(), 'flow-privacy-'));
  try {
    const mf = join(dir, 'message.txt');
    const msgs = runGit(['log', '--first-parent', '--format=%B', `${R}..${M}`], repo);
    if (msgs.code !== 0) return { line: 'FLOW PRIVACY FAILED reason=cannot-walk', code: 1 };
    writeFileSync(mf, msgs.stdout);
    const gitRepoArg = gd ?? ctx.trunk;
    const args = [join(scriptsDir(), 'scan_verdict.py'), '--repo', gitRepoArg, '--commit', M, '--message-file', mf, '--scanner', ctx.refs.machine,
      '--engine', ctx.flow.scan.engine, '--jobs', String(ctx.flow.scan.jobs)];
    if (ctx.flow.scan.engine_cmd) args.push('--engine-cmd', ctx.flow.scan.engine_cmd);
    const r = spawnSync(ctx.flow.python_bin, args,
      { encoding: 'utf8', windowsHide: true, env: { ...process.env, PA_HOME: ctx.paHome }, timeout: 3 * 3_600_000, maxBuffer: 64 * 1024 * 1024 });
    const dirty = /^SCAN RESULT DIRTY locations=(\d+)$/m.exec(r.stdout ?? '');
    if (r.status === 1 && dirty) return { line: `FLOW PRIVACY HIT locations=${dirty[1]}`, code: 6 };
    if (r.status === 0 && /^SCAN RESULT CLEAN /m.test(r.stdout ?? '')) return { line: `FLOW PRIVACY CLEAN commits=${xs.length}`, code: 0 };
    return { line: 'FLOW PRIVACY FAILED reason=scan-incomplete', code: 1 };
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}
