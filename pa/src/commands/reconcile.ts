import { defaultGitRunner, detectDrift, detectRangeDrift, mergeAgainstHead, restoreFromHead } from '../lib/tree-drift.js';
import { resolveRepoRoot } from '../lib/git-root.js';
import { resolveRepos, type RepoEntry } from '../lib/git-repo-set.js';

/** WP-A SET completion seams (same precedence as every git-repo-set site):
 *  `repoSetFn` replaces the whole repo set and wins over `repoRootFn`;
 *  `repoRootFn` replaces the cwd anchor's repo entirely. */
export interface ReconcileOpts {
  repoSetFn?: () => Promise<RepoEntry[]>;
  repoRootFn?: () => Promise<string>;
}

/** True when `HEAD:<relPath>` exists in the repo — the --restore/--merge
 *  target selector across the repo set (a reverted/deleted working-tree file
 *  still lives in HEAD, so existence-on-disk would select nothing). */
async function headHasPath(repoRoot: string, relPath: string): Promise<boolean> {
  const res = await defaultGitRunner(repoRoot, ['cat-file', '-e', `HEAD:${relPath}`]);
  return res.code === 0;
}

/** Repos to run a path-targeted subcommand on: every repo whose HEAD has the
 *  path, or the first repo when none does (today's failure-message shape). */
async function selectReposWithPath(
  work: RepoEntry[],
  relPath: string,
): Promise<RepoEntry[]> {
  const found: RepoEntry[] = [];
  for (const repo of work) {
    if (await headHasPath(repo.root, relPath)) found.push(repo);
  }
  return found.length > 0 ? found : [work[0]];
}

function usage(): void {
  console.log('Usage: pa reconcile [--check] [--restore <path>] [--merge <path>]');
  console.log('  --check (default)  scan the working tree for files reverted to an ancestor of HEAD');
  console.log('  --check --range <ref>  scan COMMITTED content: files under <ref>..HEAD whose HEAD blob');
  console.log('      matches pre-range history (a reversion landed in local commits — the push gate)');
  console.log('  --max-commits <n>  ancestor window per file (default 50; positive integer)');
  console.log('  --restore <path>   restore one such file to HEAD exactly');
  console.log('  --merge <path>     write a 3-way merge diagnostic into scratch/ — never writes back');
}

async function runCheck(repoRoot: string, opts: { range?: string; maxCommits?: number } = {}): Promise<void> {
  if (opts.range !== undefined) {
    const range = opts.range;
    const result = await detectRangeDrift(repoRoot, range, opts.maxCommits === undefined ? {} : { maxCommits: opts.maxCommits });
    if (result.findings.length === 0) {
      console.log(`No range drift detected — no file in ${range}..HEAD reverted to pre-range history.`);
      return;
    }
    console.log(`${result.findings.length} pushed file(s) reverted to pre-range history:`);
    for (const f of result.findings) {
      console.log(`  ${f.path}  (matches ${f.ancestorSha.slice(0, 12)}; range base ${result.baseSha.slice(0, 12)})`);
    }
    console.log('\nFix forward with a new commit restoring the content (never reset shared history).');
    console.log('Diagnose with:  pa reconcile --merge <path>');
    process.exitCode = 1;
    return;
  }
  const findings = await detectDrift(repoRoot, opts.maxCommits === undefined ? {} : { maxCommits: opts.maxCommits });
  if (findings.length === 0) {
    console.log('No drift detected — no tracked file reverted to an ancestor of HEAD.');
    return;
  }
  console.log(`${findings.length} file(s) reverted to an ancestor of HEAD:`);
  for (const f of findings) {
    console.log(`  ${f.path}  (matches ${f.ancestorSha.slice(0, 12)}; HEAD is ${f.headSha.slice(0, 12)})`);
  }
  console.log('\nRestore with:  pa reconcile --restore <path>');
  console.log('If the file also has content you want to keep, diagnose first:  pa reconcile --merge <path>');
  process.exitCode = 1;
}

async function runRestore(repoRoot: string, path: string | undefined): Promise<void> {
  if (!path) {
    usage();
    process.exitCode = 2;
    return;
  }
  const res = await restoreFromHead(repoRoot, path);
  if (res.code !== 0) {
    console.error(`Restore failed for ${path}: ${res.stderr.trim() || `exit ${res.code}`}`);
    process.exitCode = 1;
    return;
  }
  console.log(`Restored ${path} from HEAD.`);
}

async function runMerge(repoRoot: string, path: string | undefined): Promise<void> {
  if (!path) {
    usage();
    process.exitCode = 2;
    return;
  }
  const result = await mergeAgainstHead(repoRoot, path);
  console.log(`3-way merge diagnostic written to ${result.outputDir}`);
  console.log(`  ours:   ${result.oursPath}`);
  console.log(`  base:   ${result.basePath}`);
  console.log(`  theirs: ${result.theirsPath}`);
  console.log(`  result: ${result.resultPath}`);
  console.log('The working tree is unchanged — resolve the result file by hand and copy it back yourself.');
  if (result.conflictCount > 0) {
    console.log(`${result.conflictCount} conflict(s) marked in the result file.`);
    process.exitCode = 1;
  } else if (result.conflictCount < 0) {
    console.error(`git merge-file reported an error (exit ${result.conflictCount}).`);
    process.exitCode = 1;
  } else {
    console.log('Clean merge, no conflicts.');
  }
}

export async function reconcileCommand(args: string[], opts: ReconcileOpts = {}): Promise<void> {
  // Must be the true repo root, not process.cwd() — git-status-relative paths
  // joined onto a subdirectory produce a non-existent path and silently find
  // nothing (see lib/git-root.ts; found 2026-08-05 in this exact command).
  let repoRoot: string;
  try {
    repoRoot = await resolveRepoRoot();
  } catch (err: any) {
    console.error(`pa reconcile: ${err.message}`);
    process.exitCode = 1;
    return;
  }
  // WP-A SET: single mode = the cwd anchor alone (byte-identical to today);
  // two-root = the repo set (framework first, profile second), joined by the
  // anchor when it is a repo outside the set.
  let work: RepoEntry[];
  if (opts.repoSetFn) {
    work = await opts.repoSetFn();
  } else {
    const repos = await resolveRepos(__filename, { repoRootFn: opts.repoRootFn });
    // A repoRootFn seam replaces the anchor's repo entirely; otherwise single
    // mode keeps today's cwd anchor.
    work =
      repos.length === 1
        ? [{ id: 'framework', root: opts.repoRootFn ? repos[0].root : repoRoot }]
        : repos;
    if (repos.length > 1 && !work.some((r) => r.root === repoRoot)) {
      work = [...work, { id: 'framework', root: repoRoot }];
    }
  }
  const multi = work.length > 1;

  if (args.includes('--help') || args.includes('-h')) {
    usage();
    return;
  }

  // lib/tree-drift.ts's functions throw rather than silently reporting "clean"/
  // succeeding when something they depend on failed (an unsafe/traversal path, a
  // git command that itself errored) — caught here, uniformly across all three
  // subcommands, so any of that surfaces as a normal CLI error, never an unhandled
  // rejection.
  try {
    const restoreIdx = args.indexOf('--restore');
    const mergeIdx = args.indexOf('--merge');
    const rangeIdx = args.indexOf('--range');
    const maxCommitsIdx = args.indexOf('--max-commits');

    let range: string | undefined;
    if (rangeIdx !== -1) {
      const value = args[rangeIdx + 1];
      if (value === undefined || value.startsWith('--')) {
        usage();
        console.error('pa reconcile: --range requires a value');
        process.exitCode = 2;
        return;
      }
      range = value;
    }

    let maxCommits: number | undefined;
    if (maxCommitsIdx !== -1) {
      const value = args[maxCommitsIdx + 1];
      if (value === undefined || !/^[1-9]\d*$/.test(value)) {
        usage();
        console.error('pa reconcile: --max-commits must be a positive integer');
        process.exitCode = 2;
        return;
      }
      maxCommits = parseInt(value, 10);
    }

    if (range !== undefined && (restoreIdx !== -1 || mergeIdx !== -1)) {
      usage();
      console.error('pa reconcile: --range cannot be combined with --restore/--merge');
      process.exitCode = 2;
      return;
    }

    if (restoreIdx !== -1) {
      const restorePath = args[restoreIdx + 1];
      const targets = restorePath && multi ? await selectReposWithPath(work, restorePath) : [work[0]];
      for (const repo of targets) {
        if (multi) console.log(`reconcile: ${repo.id} repo (${repo.root})`);
        await runRestore(repo.root, restorePath);
      }
      return;
    }

    if (mergeIdx !== -1) {
      const mergePath = args[mergeIdx + 1];
      const targets = mergePath && multi ? await selectReposWithPath(work, mergePath) : [work[0]];
      for (const repo of targets) {
        if (multi) console.log(`reconcile: ${repo.id} repo (${repo.root})`);
        await runMerge(repo.root, mergePath);
      }
      return;
    }

    // Default and explicit --check both scan. Per repo of the set; the single
    // mode loop body is today's exact call (no header line).
    const checkOpts = {
      ...(range !== undefined ? { range } : {}),
      ...(maxCommits !== undefined ? { maxCommits } : {}),
    };
    for (const repo of work) {
      if (multi) console.log(`reconcile: ${repo.id} repo (${repo.root})`);
      await runCheck(repo.root, checkOpts);
    }
  } catch (err: any) {
    console.error(`pa reconcile: ${err.message}`);
    process.exitCode = 1;
  }
}
