/** `pa update` (phase 3, spec plans/2026-09-25-architecture-foundations-PHASE3-SPEC.md §4.5):
 *  fetch framework updates, merge (aborting on conflict), rebuild, verify the
 *  install, refresh integrations. MANUAL-ONLY by design — never scheduled
 *  (plan §12), never auto-run.
 *
 * Exit 0 = updated (or dry-run report); exit 1 = aborted (conflict, dirty
 * overlap, git failure); exit 2 = usage. --dry-run runs the fetch and the
 * incoming-diff report only; it never merges, builds, or verifies.
 *
 * Every git call routes through one injectable seam (UpdateDeps.gitFn) so the
 * abort paths are provable against canned producer output without a real repo
 * (same VerifyInstallIo pattern as commands/verify-install.ts). */
import { spawn } from 'child_process';
import type { ChildProcess, SpawnOptions } from 'child_process';
import { join } from 'path';
import { repoRootFromModule } from '../lib/git-root.js';
import { runVerifyInstall } from './verify-install.js';

const UPDATE_USAGE =
  'Usage: pa update [--dry-run]\n' +
  '  Fetch framework updates, merge (aborting on conflict), rebuild, verify the install.\n' +
  '  Exit 0 = updated (or dry-run report). Exit 1 = aborted (conflict, dirty\n' +
  '  overlap, git failure). Exit 2 = usage. --dry-run runs the fetch and the\n' +
  '  incoming-diff report only; it never merges, builds, or verifies.';

export interface GitCallResult {
  code: number | null;
  stdout: string;
  stderr: string;
}

export interface UpdateDeps {
  /** Every git invocation, run in the repo root (fetch, rev-parse, diff,
   *  status, merge, merge --abort). Default: real git, windowsHide, piped. */
  gitFn?: (args: string[]) => Promise<GitCallResult>;
  /** Step 5 rebuild (default: `npm run build` in <repoRoot>/pa, inherited
   *  stdio; the build takes the @build lock itself — never claimed by hand).
   *  Returns the build exit code. */
  buildFn?: () => Promise<number>;
  /** Step 6 verify-install probe. Default: runVerifyInstall in-process,
   *  printing the same report the command prints. */
  verifyFn?: () => Promise<{ verdict: 'PASS' | 'DEGRADED' | 'FAIL' }>;
  /** Step 7 integrations refresh (default: `pa integration sync`, inherited
   *  stdio, NOT detached). Returns the exit code; failure only warns. */
  syncFn?: () => Promise<number>;
  /** Low-level spawn seam the default buildFn/syncFn route through (tests
   *  assert spawn options through it). Default: child_process.spawn. */
  spawnFn?: (file: string, args: string[], opts: SpawnOptions) => ChildProcess;
}

function defaultSpawnFn(file: string, args: string[], opts: SpawnOptions): ChildProcess {
  return spawn(file, args, opts);
}

function makeDefaultGitFn(repoRoot: string): NonNullable<UpdateDeps['gitFn']> {
  return (args: string[]) =>
    new Promise<GitCallResult>((resolve) => {
      const child = spawn('git', args, {
        cwd: repoRoot,
        windowsHide: true,
        stdio: ['ignore', 'pipe', 'pipe'],
      });
      let stdout = '';
      let stderr = '';
      child.stdout?.on('data', (d: Buffer) => { stdout += d.toString(); });
      child.stderr?.on('data', (d: Buffer) => { stderr += d.toString(); });
      child.on('error', (e: Error) => resolve({ code: null, stdout, stderr: `${stderr}${e.message}` }));
      child.on('close', (code) => resolve({ code, stdout, stderr }));
    });
}

/** Step 5 default: `npm run build` in <repoRoot>/pa, inherited stdio. The
 *  build acquires the @build lock itself (never claimed by hand). */
function makeDefaultBuildFn(repoRoot: string, doSpawn: NonNullable<UpdateDeps['spawnFn']>): () => Promise<number> {
  return () =>
    new Promise<number>((resolve) => {
      const npm = process.platform === 'win32' ? 'npm.cmd' : 'npm';
      let child: ChildProcess;
      try {
        child = doSpawn(npm, ['run', 'build'], {
          cwd: join(repoRoot, 'pa'),
          stdio: 'inherit',
          windowsHide: true,
          // .cmd shims need a shell to resolve on Windows (auth.ts precedent);
          // Node >= 20.12 rejects bare npm.cmd with spawn EINVAL.
          shell: true,
        });
      } catch (err) {
        console.error(`pa update: build could not start: ${String(err)}`);
        resolve(1);
        return;
      }
      child.on('error', (e: Error) => {
        console.error(`pa update: build could not start: ${e.message}`);
        resolve(1);
      });
      child.on('close', (code) => resolve(code ?? 1));
    });
}

/** Step 7 default: `pa integration sync` via the freshly built CLI (same dist
 *  path pattern as the maintenance job's push spawn), inherited stdio, NOT
 *  detached — fast and local. */
function makeDefaultSyncFn(repoRoot: string, doSpawn: NonNullable<UpdateDeps['spawnFn']>): () => Promise<number> {
  return () =>
    new Promise<number>((resolve) => {
      const paJs = join(__dirname, '..', '..', '..', 'bin', 'pa.js');
      let child: ChildProcess;
      try {
        child = doSpawn(process.execPath, [paJs, 'integration', 'sync'], {
          cwd: repoRoot,
          stdio: 'inherit',
          windowsHide: true,
        });
      } catch (err) {
        console.error(`pa update: integration sync failed — run it manually (${String(err)})`);
        resolve(1);
        return;
      }
      child.on('error', (e: Error) => {
        console.error(`pa update: integration sync failed — run it manually (${e.message})`);
        resolve(1);
      });
      child.on('close', (code) => resolve(code ?? 1));
    });
}

/** Step 6 default: runVerifyInstall in-process. The spec's behavior matrix
 *  requires a DEGRADED verdict to abort too, which verifyInstallCommand (the
 *  prose entry) cannot report — it only sets exitCode on FAIL — so this uses
 *  the shared runner and prints the same checks report itself. */
async function defaultVerifyFn(): Promise<{ verdict: 'PASS' | 'DEGRADED' | 'FAIL' }> {
  const result = await runVerifyInstall({});
  console.log('\nVerify install\n' + '─'.repeat(50));
  for (const c of result.checks) {
    console.log(`  [${c.status.toUpperCase().padEnd(4)}] ${c.id}  ${c.detail}`);
  }
  console.log('─'.repeat(50));
  console.log(`verdict: ${result.verdict}  degradedFloor: ${result.degradedFloor}`);
  return { verdict: result.verdict };
}

function lines(stdout: string): string[] {
  return stdout.split('\n').map((s) => s.trim()).filter((s) => s.length > 0);
}

export async function updateCommand(args: string[] = [], deps: UpdateDeps = {}): Promise<number> {
  // Arg parse — usage exit 2 for anything that is not --dry-run/--help.
  let dryRun = false;
  for (const arg of args) {
    if (arg === '--dry-run') { dryRun = true; continue; }
    if (arg === '--help' || arg === '-h') { console.log(UPDATE_USAGE); return 0; }
    console.error(UPDATE_USAGE);
    if (arg.startsWith('-')) console.error(`Unrecognized option: ${arg}`);
    else console.error(`Unexpected argument: ${arg}`);
    return 2;
  }

  const repoRoot = await repoRootFromModule(__filename);
  const doSpawn = deps.spawnFn ?? defaultSpawnFn;
  const git = deps.gitFn ?? makeDefaultGitFn(repoRoot);

  // Step 0 — refuse outside a git work tree.
  const wt = await git(['rev-parse', '--is-inside-work-tree']);
  if (wt.code !== 0 || wt.stdout.trim() !== 'true') {
    console.error(`pa update: not inside a git work tree (${repoRoot})`);
    return 1;
  }

  // Step 1 — remote resolution: upstream preferred, else origin.
  let remote: string | null = null;
  const up = await git(['remote', 'get-url', 'upstream']);
  if (up.code === 0) {
    remote = 'upstream';
  } else {
    const or = await git(['remote', 'get-url', 'origin']);
    if (or.code === 0) remote = 'origin';
  }
  if (remote === null) {
    console.error('pa update: no upstream or origin remote');
    return 1;
  }
  const ref = `${remote}/main`;

  // Step 2 — fetch.
  const fetch = await git(['fetch', remote, '--prune']);
  if (fetch.code !== 0) {
    console.error(`pa update: fetch failed\n${fetch.stderr.trim()}`);
    return 1;
  }

  // Step 3 — incoming diff, dry-run report, dirty-overlap pre-check.
  // "Incoming" is commits on <remote>/main that HEAD lacks (`rev-list
  // HEAD..ref`), and the file list is the THREE-dot diff (merge-base..ref) —
  // exactly the paths a merge can bring in. The two-dot `diff HEAD <ref>`
  // first written here also counts this checkout's own unpushed work
  // (observed live 2026-09-26: origin/main 0 incoming / 111 behind reported
  // "would merge 296 file(s)" and false-refused a dirty tree), so the commit
  // count gates up-to-date and the three-dot form feeds report and overlap.
  const base = (await git(['rev-parse', 'HEAD'])).stdout.trim();
  const incoming = await git(['rev-list', '--count', `HEAD..${ref}`]);
  if (incoming.code !== 0) {
    console.error(`pa update: could not enumerate incoming commits from ${ref}\n${incoming.stderr.trim()}`);
    return 1;
  }
  if (incoming.stdout.trim() === '0') {
    console.log(`pa update: already up to date (${ref})`);
    return 0;
  }
  const diff = await git(['diff', '--name-only', `HEAD...${ref}`]);
  if (diff.code !== 0) {
    console.error(`pa update: could not diff against ${ref}\n${diff.stderr.trim()}`);
    return 1;
  }
  const updates = lines(diff.stdout);
  if (dryRun) {
    console.log(`pa update: would merge ${ref} — ${updates.length} file(s):`);
    for (const p of updates) console.log(`  ${p}`);
    return 0;
  }
  // A merge that would touch a dirty tracked file is refused BEFORE starting
  // (untracked-override conflicts still abort at step 4 via git's own guard).
  const st = await git(['status', '--porcelain']);
  if (st.code !== 0) {
    console.error(`pa update: git status failed\n${st.stderr.trim()}`);
    return 1;
  }
  const dirty = st.stdout
    .split('\n')
    .filter((l) => l.length >= 3 && !l.startsWith('??'))
    .map((l) => l.slice(3).trim())
    .filter((p) => p.length > 0);
  const updateSet = new Set(updates);
  const overlap = dirty.filter((p) => updateSet.has(p));
  if (overlap.length > 0) {
    console.error(`pa update: ${overlap.length} locally-modified file(s) would be touched by the merge:`);
    for (const p of overlap) console.error(`  ${p}`);
    console.error('commit or stash them first (the end-of-day commit can do this)');
    return 1;
  }

  // Step 4 — merge with abort-on-conflict; the tree never stays in MERGING.
  const merge = await git(['merge', '--no-edit', ref]);
  const conflict = await git(['diff', '--name-only', '--diff-filter=U']);
  const conflicted = conflict.code === 0 ? lines(conflict.stdout) : [];
  if (merge.code !== 0 || conflicted.length > 0) {
    // Ignore the abort's own failure: best effort back to the pre-merge tree.
    await git(['merge', '--abort']);
    console.error('pa update: merge conflict — aborted, tree unchanged');
    for (const p of conflicted) console.error(`  ${p}`);
    if (conflicted.length === 0 && merge.stderr.trim().length > 0) {
      console.error(merge.stderr.trim());
    }
    return 1;
  }

  // Step 5 — rebuild under @build (the build takes the lock itself).
  const buildCode = await (deps.buildFn ?? makeDefaultBuildFn(repoRoot, doSpawn))();
  if (buildCode !== 0) {
    console.error('pa update: the merge landed but the build failed — fix or revert');
    return 1;
  }

  // Step 6 — verify the install in-process; DEGRADED/FAIL abort.
  const v = await (deps.verifyFn ?? defaultVerifyFn)();
  if (v.verdict === 'DEGRADED' || v.verdict === 'FAIL') {
    console.error('pa update: verify-install reported problems above');
    return 1;
  }

  // Step 7 — integrations refresh (C8): best-effort, never aborts.
  try {
    const syncCode = await (deps.syncFn ?? makeDefaultSyncFn(repoRoot, doSpawn))();
    if (syncCode !== 0) {
      console.error('pa update: integration sync failed — run it manually');
    }
  } catch (err) {
    console.error(`pa update: integration sync failed — run it manually (${String(err)})`);
  }

  // Step 8 — done.
  const head = (await git(['rev-parse', 'HEAD'])).stdout.trim();
  const count = await git(['rev-list', '--count', `${base}..${head}`]);
  const n = count.code === 0 ? count.stdout.trim() : '?';
  console.log(`pa update: done — HEAD is now ${head} (${n} commits pulled)`);
  return 0;
}
