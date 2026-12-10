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
import { spawn, spawnSync } from 'child_process';
import { mkdirSync, readFileSync, writeFileSync } from 'fs';
import { paHome } from '../paths.js';
import type { ChildProcess, SpawnOptions } from 'child_process';
import { join } from 'path';
import { repoRootFromModule } from '../lib/git-root.js';
import { runVerifyInstall } from './verify-install.js';
import { blackboard } from '../blackboard.js';
import { loadConfig } from '../config.js';
import { resolveTrunkRefs, isDegenerate } from '../lib/git-cadence.js';
import type { GitWorkflowConfig } from '../types.js';
import { exclusiveLockKey } from './run.js';
import { page, type PageArgs } from '../lib/flow/page.js';

const UPDATE_USAGE =
  'Usage: pa update [--dry-run] [--from <merge|release|peers> [--continue <worktree> | --abort <worktree>]]\n' +
  '  --from takes the public branch through sync-in (build-spec 2.6.1); a single-remote\n' +
  '  --from peers brings in the other machines\' branches from the private repo and shares\n' +
  '  this machine\'s branch there (the exchange between machines, apart from publication).\n' +
  '  install (degenerate ref map) keeps the plain merge of origin/main.\n' +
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
  /** `--from`: the git_workflow config block (default: loadConfig().git_workflow). */
  gitWorkflowFn?: () => Promise<GitWorkflowConfig | undefined>;
  /** `--from`: run sync-in with these argv (after the script path); returns its exit code and
   *  stdout lines. Default: node pa/scripts/sync-in.mjs, stdout streamed. */
  syncInFn?: (args: string[]) => Promise<{ code: number; lines: string[] }>;
  /** `--from`: the trunk directory sync-in operates on (default: PA_FRAMEWORK_ROOT, else the
   *  cwd's git toplevel, else the module's repo root). */
  trunkFn?: () => Promise<string>;
  /** `--from`: git-workflow lock seams (default: blackboard on exclusiveLockKey('git-workflow')). */
  acquireLockFn?: (key: string, agent: string, pid: number, waitMs: number) => Promise<boolean>;
  releaseLockFn?: (key: string, agent: string) => Promise<unknown>;
  /** `--from peers`: push the machine branch to the private remote (default: plain `git push`, never forced). */
  shareFn?: (trunk: string, remote: string, branch: string) => { ok: boolean; tip: string; err: string };
  /** `--from peers`: the conflict page (default: the flow's page function). */
  pageFn?: (a: PageArgs) => boolean;
}

const FROM_LOCK_AGENT = 'pa-update-from';
const FROM_LOCK_WAIT_MS = 10 * 60 * 1000;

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
      const paJs = join(__dirname, '..', '..', 'bin', 'pa.js'); // dist/src/commands -> dist/bin, as verify-install.ts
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

async function defaultTrunk(repoRoot: string): Promise<string> {
  const env = process.env.PA_FRAMEWORK_ROOT;
  if (env && env.length > 0) return env;
  const top = await makeDefaultGitFn(process.cwd())(['rev-parse', '--show-toplevel']);
  if (top.code === 0 && top.stdout.trim().length > 0) return top.stdout.trim();
  return repoRoot;
}

function makeDefaultSyncInFn(repoRoot: string, doSpawn: NonNullable<UpdateDeps['spawnFn']>): NonNullable<UpdateDeps['syncInFn']> {
  return (args: string[]) =>
    new Promise((resolve) => {
      const script = join(repoRoot, 'pa', 'scripts', 'sync-in.mjs');
      let child: ChildProcess;
      try {
        child = doSpawn(process.execPath, [script, ...args], { cwd: repoRoot, windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] });
      } catch (err) {
        console.error(`pa update: sync-in could not start: ${String(err)}`);
        resolve({ code: 1, lines: [] });
        return;
      }
      let buf = '';
      const out: string[] = [];
      const flush = (final: boolean): void => {
        let nl: number;
        while ((nl = buf.indexOf('\n')) >= 0) { const l = buf.slice(0, nl); buf = buf.slice(nl + 1); console.log(l); out.push(l); }
        if (final && buf.length > 0) { console.log(buf); out.push(buf); buf = ''; }
      };
      child.stdout?.on('data', (d: Buffer) => { buf += d.toString('utf8'); flush(false); });
      child.stderr?.on('data', (d: Buffer) => { process.stderr.write(d); });
      child.on('error', (e: Error) => { console.error(`pa update: sync-in could not start: ${e.message}`); resolve({ code: 1, lines: out }); });
      child.on('close', (code) => { flush(true); resolve({ code: code ?? 1, lines: out }); });
    });
}

const FROM_WORD: Record<number, string> = { 3: 'CONFLICT', 5: 'REFUSED-OVERLAP', 6: 'NO-RECORDS', 7: 'MOVED' };

interface FromArgs {
  from: 'merge' | 'release' | 'peers';
  refs: ReturnType<typeof resolveTrunkRefs>;
  dryRun: boolean;
  continueWt?: string;
  abortWt?: string;
  repoRoot: string;
  doSpawn: NonNullable<UpdateDeps['spawnFn']>;
  deps: UpdateDeps;
}

/** `pa update --from <merge|release>` on a non-degenerate ref map (2.6.1): lock, sync-in, then the
 *  rebuild + verify-install + integrations of today's path only when commits were merged. */
async function updateFromSyncIn(a: FromArgs): Promise<number> {
  const { from, refs, deps } = a;
  const acquire = deps.acquireLockFn ?? ((key, agent, pid, waitMs) => blackboard.acquireLock(key, agent, pid, waitMs));
  const release = deps.releaseLockFn ?? ((key, agent) => blackboard.releaseLock(key, agent, undefined, { pid: process.pid }));
  const lockKey = exclusiveLockKey('git-workflow');
  const held = process.env.PA_GIT_WORKFLOW_LOCK_HELD === '1';
  if (!held) {
    const got = await acquire(lockKey, FROM_LOCK_AGENT, process.pid, FROM_LOCK_WAIT_MS);
    if (!got) {
      console.log(`UPDATE FROM ${from} LOCK-BUSY`);
      return 9;
    }
  }
  try {
    const trunk = await (deps.trunkFn ?? (() => defaultTrunk(a.repoRoot)))();
    const syncIn = deps.syncInFn ?? makeDefaultSyncInFn(a.repoRoot, a.doSpawn);
    const branch = from === 'merge' ? refs.merge_branch : refs.release_branch;
    let argv: string[];
    if (a.abortWt !== undefined) argv = ['--abort', a.abortWt, '--trunk', trunk];
    else {
      argv = [
        '--trunk', trunk, '--branch', refs.machine_branch, '--public-remote', refs.public_remote,
        '--public-branch', branch, '--private-remote', refs.private_remote, '--machine', refs.machine,
      ];
      if (a.continueWt !== undefined) argv.unshift('--continue', a.continueWt);
      if (a.dryRun) argv.push('--dry-run');
    }
    const res = await syncIn(argv);
    const terminal = [...res.lines].reverse().find((l) => l.startsWith('SYNC-IN ')) ?? '';
    let word = FROM_WORD[res.code];
    let merged = 0;
    if (res.code === 0) {
      word = terminal.startsWith('SYNC-IN UP-TO-DATE') ? 'UP-TO-DATE' : 'DONE';
      const m = /^SYNC-IN DONE .* merged=(\d+)$/.exec(terminal);
      merged = m ? Number(m[1]) : 0;
    }
    if (word !== undefined) console.log(`UPDATE FROM ${from} ${word}`);
    if (res.code !== 0 || merged === 0 || a.dryRun) return res.code;
    return await rebuildAfterMerge(a);
  } finally {
    if (!held) await release(lockKey, FROM_LOCK_AGENT).catch(() => {});
  }
}

/** The rebuild + verify-install + integrations of today's path, after a sync-in that merged commits. */
async function rebuildAfterMerge(a: FromArgs): Promise<number> {
  const { deps } = a;
  const buildCode = await (deps.buildFn ?? makeDefaultBuildFn(a.repoRoot, a.doSpawn))();
  if (buildCode !== 0) {
    console.error('pa update: the merge landed but the build failed — fix or revert');
    return 1;
  }
  const v = await (deps.verifyFn ?? defaultVerifyFn)();
  if (v.verdict === 'DEGRADED' || v.verdict === 'FAIL') {
    console.error('pa update: verify-install reported problems above');
    return 1;
  }
  try {
    const syncCode = await (deps.syncFn ?? makeDefaultSyncFn(a.repoRoot, a.doSpawn))();
    if (syncCode !== 0) console.error('pa update: integration sync failed — run it manually');
  } catch (err) {
    console.error(`pa update: integration sync failed — run it manually (${String(err)})`);
  }
  return 0;
}

/** <PA_HOME>/flow/exchange-state.json: the last exchange's outcome, and since when exchanges have failed without a
 *  full success in between (brought every peer in and shared this branch). The flow-exchange job pages when that
 *  failing stretch grows old. Never throws. */
export function exchangeStatePath(): string { return join(paHome(), 'flow', 'exchange-state.json'); }
function recordExchange(ok: boolean, word: string, shared: boolean): void {
  try {
    const p = exchangeStatePath();
    let prev: { failingSince?: string | null } = {};
    try { prev = JSON.parse(readFileSync(p, 'utf8')) as { failingSince?: string | null }; } catch { /* first run */ }
    const at = new Date().toISOString();
    mkdirSync(join(paHome(), 'flow'), { recursive: true });
    const failingSince = ok ? null : (prev.failingSince ?? at);
    writeFileSync(p, `${JSON.stringify({ v: 1, at, ok, word, shared, failingSince })}\n`);
  } catch { /* the state is advisory */ }
}

/** Default share seam: a plain fast-forward push of the machine branch to the private remote. */
function defaultShareFn(trunk: string, remote: string, branch: string): { ok: boolean; tip: string; err: string } {
  const env = { ...process.env, GIT_TERMINAL_PROMPT: '0' };
  const tip = spawnSync('git', ['rev-parse', `refs/heads/${branch}`], { cwd: trunk, env, encoding: 'utf8', windowsHide: true });
  const sha = (tip.stdout ?? '').trim();
  if (tip.status !== 0 || !/^[0-9a-f]{40}$/.test(sha)) return { ok: false, tip: '', err: (tip.stderr ?? '').trim() || 'no local branch' };
  const r = spawnSync('git', ['push', '--quiet', remote, `refs/heads/${branch}:refs/heads/${branch}`],
    { cwd: trunk, env, encoding: 'utf8', windowsHide: true, timeout: 120_000 });
  return { ok: r.status === 0, tip: sha, err: ((r.stderr ?? '') || (r.error?.message ?? '')).trim() };
}

/** `pa update --from peers`: the machines exchange their framework changes through the private repo, apart
 *  from publication. Each other machine's branch is brought in through sync-in (the same walk, overlap check
 *  and scratch-worktree merge as `--from merge`), then this machine's branch is pushed to the private repo so
 *  the others get it. A conflict is never left behind: the scratch worktree is aborted, the trunk stays as it
 *  was, and one page names the files; the next exchange tries again. */
async function updateFromPeers(a: FromArgs, peers: string[]): Promise<number> {
  const { refs, deps } = a;
  const acquire = deps.acquireLockFn ?? ((key, agent, pid, waitMs) => blackboard.acquireLock(key, agent, pid, waitMs));
  const release = deps.releaseLockFn ?? ((key, agent) => blackboard.releaseLock(key, agent, undefined, { pid: process.pid }));
  const lockKey = exclusiveLockKey('git-workflow');
  const held = process.env.PA_GIT_WORKFLOW_LOCK_HELD === '1';
  if (!held) {
    const got = await acquire(lockKey, FROM_LOCK_AGENT, process.pid, FROM_LOCK_WAIT_MS);
    if (!got) {
      console.log('UPDATE FROM peers LOCK-BUSY');
      if (!a.dryRun) recordExchange(false, 'LOCK-BUSY', false);
      return 9;
    }
  }
  try {
    return await exchangeOnce(a, peers);
  } catch (err) {
    if (!a.dryRun) recordExchange(false, 'FAILED', false);
    throw err;
  } finally {
    if (!held) await release(lockKey, FROM_LOCK_AGENT).catch(() => {});
  }
}

async function exchangeOnce(a: FromArgs, peers: string[]): Promise<number> {
  const { refs, deps } = a;
  {
    const trunk = await (deps.trunkFn ?? (() => defaultTrunk(a.repoRoot)))();
    const syncIn = deps.syncInFn ?? makeDefaultSyncInFn(a.repoRoot, a.doSpawn);
    let code = 0;
    let merged = 0;
    let word = 'UP-TO-DATE';
    for (const peer of peers) {
      const argv = [
        '--trunk', trunk, '--branch', refs.machine_branch, '--public-remote', refs.private_remote,
        '--public-branch', peer, '--private-remote', refs.private_remote, '--machine', refs.machine, '--peer',
      ];
      if (a.dryRun) argv.push('--dry-run');
      const res = await syncIn(argv);
      const terminal = [...res.lines].reverse().find((l) => l.startsWith('SYNC-IN ')) ?? '';
      if (res.code !== 0) {
        if (code === 0) { code = res.code; word = FROM_WORD[res.code] ?? 'FAILED'; } // the first trouble names the run
        const c = /^SYNC-IN CONFLICT worktree=(.+) files=\d+$/.exec(terminal);
        if (res.code === 3 && c) {
          const wt = c[1];
          let files: string[] = [];
          try { files = (JSON.parse(readFileSync(join(wt, '.sync-in-conflict.json'), 'utf8')).files ?? []) as string[]; } catch { /* listed as unknown */ }
          await syncIn(['--abort', wt, '--trunk', trunk]);
          (deps.pageFn ?? page)({
            subject: `Machine exchange paused: ${refs.machine} and ${peer} changed the same lines`,
            body: `check: machine exchange (pa update --from peers) on ${refs.machine}\n` +
              `reason: conflict with ${peer}\nfiles: ${files.length > 0 ? files.join(', ') : 'unknown'}\n` +
              'state: the trunk is unchanged and no merge was left behind; each exchange tries again until the lines are reconciled\n',
            severity: 'warn',
            dedupKey: `flow-exchange-conflict:${refs.machine}`,
          });
        }
        continue; // one machine's trouble never holds back the others
      }
      const m = /^SYNC-IN DONE .* merged=(\d+)$/.exec(terminal);
      const n = m ? Number(m[1]) : 0;
      merged += n;
      if (terminal.startsWith('SYNC-IN DONE') && code === 0) word = 'DONE';
    }
    console.log(`UPDATE FROM peers ${word}`);
    if (a.dryRun) return code;
    const shared = (deps.shareFn ?? defaultShareFn)(trunk, refs.private_remote, refs.machine_branch);
    if (shared.ok) console.log(`UPDATE FROM peers SHARED ${refs.machine_branch} tip=${shared.tip}`);
    else {
      console.log(`UPDATE FROM peers SHARE-FAILED ${refs.machine_branch}`);
      console.error(`pa update: could not push ${refs.machine_branch} to ${refs.private_remote}: ${shared.err.split('\n')[0]}`);
    }
    // New code from any machine is rebuilt, even when another machine's branch could not come in this round.
    let built = 0;
    if (merged > 0) {
      built = await rebuildAfterMerge(a);
      if (built !== 0) {
        // The next round finds nothing new to merge, so it would never rebuild again: say it now.
        (deps.pageFn ?? page)({
          subject: `Machine exchange: rebuild failed on ${refs.machine}`,
          body: `check: machine exchange (pa update --from peers) on ${refs.machine}\nreason: the merged code did not build or verify-install failed\n` +
            'state: the trunk holds the new code; the running install is older until a rebuild passes\n',
          severity: 'warn',
          dedupKey: `flow-exchange-build:${refs.machine}`,
        });
      }
    }
    recordExchange(code === 0 && shared.ok && built === 0, built !== 0 ? 'BUILD-FAILED' : word, shared.ok);
    if (code !== 0) return code;
    if (built !== 0) return built;
    return shared.ok ? 0 : 1;
  }
}

function lines(stdout: string): string[] {
  return stdout.split('\n').map((s) => s.trim()).filter((s) => s.length > 0);
}

export async function updateCommand(args: string[] = [], deps: UpdateDeps = {}): Promise<number> {
  // Arg parse — usage exit 2 for anything that is not a known option.
  let dryRun = false;
  let from: 'merge' | 'release' | 'peers' | undefined;
  let continueWt: string | undefined;
  let abortWt: string | undefined;
  for (let i = 0; i < args.length; i++) {
    const arg = args[i];
    if (arg === '--dry-run') { dryRun = true; continue; }
    if (arg === '--help' || arg === '-h') { console.log(UPDATE_USAGE); return 0; }
    if (arg === '--from' || arg === '--continue' || arg === '--abort') {
      const v = args[i + 1];
      if (v === undefined || v.startsWith('-')) {
        console.error(UPDATE_USAGE);
        console.error(`Missing value for ${arg}`);
        return 2;
      }
      i++;
      if (arg === '--from') {
        if (v !== 'merge' && v !== 'release' && v !== 'peers') {
          console.error(UPDATE_USAGE);
          console.error(`--from takes merge, release or peers (got ${v})`);
          return 2;
        }
        from = v;
      } else if (arg === '--continue') continueWt = v;
      else abortWt = v;
      continue;
    }
    console.error(UPDATE_USAGE);
    if (arg.startsWith('-')) console.error(`Unrecognized option: ${arg}`);
    else console.error(`Unexpected argument: ${arg}`);
    return 2;
  }
  if ((continueWt !== undefined || abortWt !== undefined) && from === undefined) {
    console.error(UPDATE_USAGE);
    console.error('--continue and --abort need --from');
    return 2;
  }
  if (from === 'peers' && (continueWt !== undefined || abortWt !== undefined)) {
    // A peer conflict is aborted at once (never left as a worktree), so there is nothing to continue.
    console.error(UPDATE_USAGE);
    console.error('--continue and --abort take --from merge or release');
    return 2;
  }
  if (continueWt !== undefined && abortWt !== undefined) {
    console.error(UPDATE_USAGE);
    console.error('--continue and --abort cannot be combined');
    return 2;
  }
  if (dryRun && (continueWt !== undefined || abortWt !== undefined)) {
    // A dry run must change nothing; --continue and --abort always do.
    console.error(UPDATE_USAGE);
    console.error('--dry-run cannot be combined with --continue or --abort');
    return 2;
  }

  const repoRoot = await repoRootFromModule(__filename);
  const doSpawn = deps.spawnFn ?? defaultSpawnFn;
  const git = deps.gitFn ?? makeDefaultGitFn(repoRoot);

  // `--from` (build-spec 2.6.1): a non-degenerate ref map goes through sync-in; a degenerate one
  // (single remote, one branch) falls through to today's engine below, `ref` = <remote>/main.
  if (from !== undefined) {
    const gw = await (deps.gitWorkflowFn ?? (async () => (await loadConfig()).git_workflow))();
    const refs = resolveTrunkRefs(gw);
    if (from === 'peers') {
      if (isDegenerate(refs)) {
        console.error('pa update: --from peers needs a flow ref map (git_workflow.refs); this install has none');
        return 2;
      }
      const peers = (gw?.flow?.machines ?? []).filter((m) => m !== refs.machine);
      if (peers.length === 0) { console.log('UPDATE FROM peers NO-PEERS'); return 0; }
      return updateFromPeers({ from, refs, dryRun, repoRoot, doSpawn, deps }, peers);
    }
    if (!isDegenerate(refs)) {
      return updateFromSyncIn({ from, refs, dryRun, continueWt, abortWt, repoRoot, doSpawn, deps });
    }
    if (continueWt !== undefined || abortWt !== undefined) {
      console.error('pa update: --continue/--abort need a flow ref map (git_workflow.refs); this install has none');
      return 2;
    }
  }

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
