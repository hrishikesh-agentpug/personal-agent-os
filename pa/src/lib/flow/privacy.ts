/** `pa flow privacy-check` (build-spec 2.5.2): every first-parent commit of the public lineage R..M must be
 *  explained (a ledger `done` row plus CLEAN verdicts, or a merged pull request), then a regex-only scan of M. */
import { spawnSync } from 'child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import { contentId } from './content-id.js';
import { readLedger } from './ledger.js';
import { fetchPrivate, fetchPublic, publisherGitDir } from './publish.js';
import { parseVerdict, readTagBody } from './records.js';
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
  const machines = ctx.flow.machines ?? [];
  for (const x of xs) {
    let explained = false;
    const row = rows.find((r) => r.new === x);
    if (row) {
      const cid = contentId(repo, x);
      explained = machines.length > 0 && machines.every((m) => row.verdicts.some((t) => {
        const body = readTagBody(repo, t);
        if (body === null) return false;
        try { const v = parseVerdict(body); return v.scanner === m && v.result === 'CLEAN' && v.contentId === cid; } catch { return false; }
      }));
    }
    if (!explained) explained = mergedPullRequest(ctx, x);
    if (!explained) return { line: `FLOW PRIVACY UNEXPLAINED commit=${sha12(x)}`, code: 7 };
  }
  // Regex-only scan of M. The message file is empty: only the tree is judged here.
  const dir = mkdtempSync(join(tmpdir(), 'flow-privacy-'));
  try {
    const mf = join(dir, 'message.txt');
    writeFileSync(mf, '');
    const gitRepoArg = gd ?? ctx.trunk;
    const r = spawnSync(ctx.flow.python_bin, [join(scriptsDir(), 'scan_verdict.py'), '--repo', gitRepoArg, '--commit', M, '--message-file', mf, '--scanner', ctx.refs.machine, '--regex-only'],
      { encoding: 'utf8', windowsHide: true, env: { ...process.env, PA_HOME: ctx.paHome }, timeout: 3_600_000, maxBuffer: 64 * 1024 * 1024 });
    const dirty = /^SCAN RESULT DIRTY locations=(\d+)$/m.exec(r.stdout ?? '');
    if (r.status === 1 && dirty) return { line: `FLOW PRIVACY HIT locations=${dirty[1]}`, code: 6 };
    if (r.status === 0 && /^SCAN RESULT CLEAN /m.test(r.stdout ?? '')) return { line: `FLOW PRIVACY CLEAN commits=${xs.length}`, code: 0 };
    return { line: 'FLOW PRIVACY FAILED reason=scan-incomplete', code: 1 };
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}
