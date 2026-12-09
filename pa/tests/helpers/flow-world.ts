// Stand-in world for the branch-merge-flow E2E scenarios E1..E5 (build-spec section 6, WP-10).
//
// Drives processes only: the built `pa` CLI (pa/dist/bin/pa.js), `node pa/scripts/*.mjs`, git, and the
// flow Python on pa/scripts/scan_verdict.py. It imports no flow TypeScript module, so the build stays
// green while the scenarios are red.
//
// World layout under a temp root W:
//   public.git   bare, receive.denyNonFastForwards + receive.denyDeletes, seed S0 on main and merge
//   private.git  bare working repo (branches, approval/verdict/outcome tags, status refs)
//   mac/ , win/  one machine each: trunk/ (clone of the seed, branch mac|windows, remotes private +
//                public with a disabled push address), home/ (PA_HOME with config.yaml carrying the
//                2.1 `refs` and `flow` blocks, pii-tripwires.txt, skills)
//   bin/         per-world wrapper scripts (gh_bin and the strict engine command)
//   pages.jsonl  one JSON line per page (page-recorder.mjs)
//   gh-state.json, gate-calls.log, fixer-calls.log, verifier-calls.log, fixer-mode.txt
import { spawn, spawnSync, type ChildProcess } from 'node:child_process';
import { createHash } from 'node:crypto';
import {
  chmodSync, copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync,
} from 'node:fs';
import { rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { delimiter, dirname, join } from 'node:path';
import { stringify as yamlStringify } from 'yaml';

const HERE = __dirname; // pa/dist/tests/helpers when compiled
export const REPO_ROOT = join(HERE, '..', '..', '..', '..');
export const PA_JS = join(REPO_ROOT, 'pa', 'dist', 'bin', 'pa.js');
export const SCRIPTS = join(REPO_ROOT, 'pa', 'scripts');
export const FIXTURES = join(REPO_ROOT, 'pa', 'tests', 'fixtures', 'flow');

const IS_WIN = process.platform === 'win32';
/** How long one release or publish run may take before the world kills it. A fix-loop night on a
 *  Windows CI runner took 273 s (CI run 48295704522), past the old 240 s, so the run was killed
 *  before its last line. 480 s still leaves room inside each test's 600 s limit. */
const RUN_LIMIT_MS = 480_000;
const NODE_DIR = dirname(process.execPath);

function devNull(): string { return IS_WIN ? 'NUL' : '/dev/null'; }
/** The outer PATH, with the running Node's directory prepended, joined with the platform delimiter.
 *  Keeps git/Python/Git-bash reachable without hardcoding POSIX fragments. */
function mergedPath(): string {
  const outer = process.env.Path ?? process.env.PATH ?? '';
  return [NODE_DIR, outer].filter((p) => p.length > 0).join(delimiter);
}
/** The OS environment bits a child needs on Windows (SystemRoot, ComSpec, PATHEXT, temp dirs). */
function platformEnv(): NodeJS.ProcessEnv {
  const out: NodeJS.ProcessEnv = {};
  for (const k of ['SystemRoot', 'SystemDrive', 'windir', 'COMSPEC', 'PATHEXT', 'TEMP', 'TMP',
    'PROCESSOR_ARCHITECTURE', 'NUMBER_OF_PROCESSORS']) {
    const v = process.env[k];
    if (v !== undefined) out[k] = v;
  }
  return out;
}
/** Resolve a real Python 3 interpreter by running it and using `sys.executable`; never a private layout. */
function resolveFlowPython(): string {
  for (const cmd of ['python3', 'python']) {
    const r = spawnSync(cmd, ['-c', 'import sys; assert sys.version_info[0] == 3; print(sys.executable)'], {
      encoding: 'utf8', windowsHide: true, env: { ...platformEnv(), PATH: mergedPath() },
    });
    const out = (r.stdout ?? '').trim();
    if (r.status === 0 && out) return out;
  }
  throw new Error('flow E2E needs Python 3 on PATH (tried python3, python; set PATH or install Python)');
}
export const FLOW_PY = resolveFlowPython();

/** Kill a process and every descendant, portably (taskkill /T on Windows, process group elsewhere). */
export function killProcessTree(pid: number): void {
  try {
    if (IS_WIN) {
      spawnSync('taskkill', ['/F', '/T', '/PID', String(pid)], { windowsHide: true });
    } else {
      process.kill(-pid, 'SIGKILL');
    }
  } catch { /* already gone */ }
}

/** The platform filename of a per-world launcher (`gh` / `gh.cmd`). */
function launcherPath(dir: string, name: string): string {
  return join(dir, IS_WIN ? `${name}.cmd` : name);
}

export const PUBLIC_NAME = 'example-owner';
export const PUBLIC_EMAIL = '100000000+example-owner@users.noreply.github.com';
export const PRIVATE_TOKEN = 'ZZPRIVATEZZ';
export const WIN_ONLY_TOKEN = 'ZZWINONLYZZ';

export interface Run { status: number; stdout: string; stderr: string; lines: string[]; last: string; timedOut: boolean }
export type MachineName = 'mac' | 'windows';
export interface Machine { name: MachineName; dir: string; trunk: string; home: string; branch: string }

const sleep = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms));

function toRun(status: number, stdout: string, stderr: string, timedOut: boolean): Run {
  const lines = stdout.split('\n').map((l) => l.replace(/\r$/, '')).filter((l) => l.trim() !== '');
  return { status, stdout, stderr, lines, last: lines[lines.length - 1] ?? '', timedOut };
}

export function localIso(dayOffset: number, hh: number, mm: number): string {
  const d = new Date();
  d.setDate(d.getDate() + dayOffset);
  d.setHours(hh, mm, 0, 0);
  return d.toISOString();
}
export function localDate(dayOffset: number): string {
  const d = new Date();
  d.setDate(d.getDate() + dayOffset);
  const p = (n: number): string => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}`;
}

export class World {
  readonly root: string;
  readonly pub: string;
  readonly priv: string;
  readonly mac: Machine;
  readonly win: Machine;
  readonly pagesFile: string;
  readonly ghState: string;
  readonly S0: string;
  /** Every stdout and stderr of every process the world ran (for the privacy scans of E2). */
  readonly transcript: string[] = [];
  private readonly children = new Set<ChildProcess>();
  private readonly detachedPids = new Set<number>();
  private readonly loops: Array<{ stop: () => Promise<void> }> = [];
  private outsiderDir = '';
  private counter = 0;

  constructor(root: string, pub: string, priv: string, mac: Machine, win: Machine, S0: string) {
    this.root = root; this.pub = pub; this.priv = priv; this.mac = mac; this.win = win; this.S0 = S0;
    this.pagesFile = join(root, 'pages.jsonl');
    this.ghState = join(root, 'gh-state.json');
  }

  // ---------------------------------------------------------------- git ----
  /** Run git synchronously in a work tree; throws with stderr on failure. */
  git(dir: string, args: string[], env: NodeJS.ProcessEnv = {}): string {
    const r = spawnSync('git', args, { cwd: dir, encoding: 'utf8', env: { ...this.baseEnv(), ...env } });
    if (r.status !== 0) throw new Error(`git ${args.join(' ')} (in ${dir}) failed: ${r.stderr}`);
    return r.stdout.trim();
  }
  /** Run git against a bare repo. */
  bare(gitDir: string, args: string[], env: NodeJS.ProcessEnv = {}): string {
    return this.git(gitDir, ['--git-dir', gitDir, ...args], env);
  }
  /** Like bare() but returns status and output instead of throwing. */
  bareTry(gitDir: string, args: string[]): { ok: boolean; out: string } {
    const r = spawnSync('git', ['--git-dir', gitDir, ...args], { encoding: 'utf8', env: this.baseEnv() });
    return { ok: r.status === 0, out: (r.stdout ?? '').trim() };
  }
  publicTip(branch = 'merge'): string {
    return this.bare(this.pub, ['rev-parse', `refs/heads/${branch}`]);
  }
  isAncestor(gitDir: string, a: string, b: string): boolean {
    return this.bareTry(gitDir, ['merge-base', '--is-ancestor', a, b]).ok;
  }
  /** Tag message body (headers stripped), or null when the tag is absent. */
  tagMessage(gitDir: string, tag: string): string | null {
    const r = this.bareTry(gitDir, ['cat-file', 'tag', `refs/tags/${tag}`]);
    if (!r.ok) return null;
    const i = r.out.indexOf('\n\n');
    return i < 0 ? '' : r.out.slice(i + 2);
  }
  tagNames(gitDir: string, prefix: string): string[] {
    const r = this.bareTry(gitDir, ['for-each-ref', '--format=%(refname:strip=2)', `refs/tags/${prefix}`]);
    return r.ok && r.out ? r.out.split('\n').filter(Boolean) : [];
  }
  /** Every tag message of the private repo, concatenated (for the privacy scans). Approval tags carry the
   *  operator's own public message verbatim by contract (2.2), so a scan of what the FLOW wrote skips them. */
  allPrivateTagMessages(o: { skipApprovals?: boolean } = {}): string {
    return this.tagNames(this.priv, '')
      .filter((t) => !(o.skipApprovals && t.startsWith('approval/')))
      .map((t) => this.tagMessage(this.priv, t) ?? '').join('\n');
  }
  ledgerText(): string {
    const p = join(this.mac.home, 'flow', 'ledger.jsonl');
    return existsSync(p) ? readFileSync(p, 'utf8') : '';
  }
  /** The strict guard's content id of a commit: sha256 of sorted `path<TAB>blob` lines of ls-tree -r. */
  contentId(gitDir: string, rev: string): string {
    const out = this.bare(gitDir, ['ls-tree', '-r', rev]);
    const rows = out.split('\n').filter(Boolean).map((l) => {
      const tab = l.indexOf('\t');
      const meta = l.slice(0, tab).split(' ');
      return `${l.slice(tab + 1)}\t${meta[2]}`;
    }).sort();
    return createHash('sha256').update(`${rows.join('\n')}\n`).digest('hex');
  }

  // ------------------------------------------------------------ process ----
  baseEnv(): NodeJS.ProcessEnv {
    return {
      ...platformEnv(),
      PATH: mergedPath(),
      LANG: 'en_US.UTF-8',
      TMPDIR: process.env.TMPDIR ?? tmpdir(),
      GIT_CONFIG_GLOBAL: devNull(),
      GIT_CONFIG_NOSYSTEM: '1',
      GIT_TERMINAL_PROMPT: '0',
      GIT_AUTHOR_NAME: 'Dev', GIT_AUTHOR_EMAIL: 'dev@example.invalid',
      GIT_COMMITTER_NAME: 'Dev', GIT_COMMITTER_EMAIL: 'dev@example.invalid',
    };
  }
  /** The process environment of one machine: its PA_HOME, its trunk, the seams of section 2.5 and 2.8. */
  env(m: Machine, extra: NodeJS.ProcessEnv = {}): NodeJS.ProcessEnv {
    const q = (s: string): string => `"${s}"`;
    const node = q(process.execPath);
    const notify = `${node} ${q(join(FIXTURES, 'page-recorder.mjs'))} --pages-file ${q(this.pagesFile)}`;
    return {
      ...this.baseEnv(),
      HOME: m.dir,
      USERPROFILE: m.dir,
      PA_HOME: m.home,
      PA_FRAMEWORK_ROOT: m.trunk,
      PA_NOTIFY_DISABLED: '1',
      PA_FLOW_NOTIFY_CMD: notify,
      PA_FLOW_DISK_FREE_GB: '100',
      PA_PUSH_FLOW_NOTIFY_CMD: notify,
      PA_PUSH_FLOW_PA_CMD: `${node} ${q(PA_JS)}`,
      PA_PUSH_FLOW_GH_CMD: launcherPath(join(this.root, 'bin'), 'gh'),
      PA_PUSH_FLOW_GATE_CMD: `${node} ${q(join(FIXTURES, 'fake-gate.mjs'))} --world ${q(this.root)}`,
      PA_PUSH_FLOW_POWER_CMD: q(launcherPath(join(this.root, 'bin'), 'power')),
      PA_PUSH_FLOW_REPO: m.trunk,
      PA_PUSH_FLOW_WT_ROOT: join(m.home, 'flow', 'wt'),
      PA_PUSH_FLOW_ENV_PIN: join(m.home, 'push-flow-env.json'),
      PA_PUSH_FLOW_SINGLE_FLIGHT: join(m.home, 'push-flow-single-flight.lock'),
      npm_config_audit: 'false', npm_config_fund: 'false', npm_config_offline: 'true',
      ...extra,
    };
  }
  /** Spawn a process; resolves with the captured Run. A hard timeout kills it (and its group when detached). */
  spawnProc(cmd: string, args: string[], o: { cwd: string; env: NodeJS.ProcessEnv; timeoutMs?: number; detached?: boolean }):
    { child: ChildProcess; done: Promise<Run> } {
    const child = spawn(cmd, args, { cwd: o.cwd, env: o.env, detached: o.detached ?? false, stdio: ['ignore', 'pipe', 'pipe'] });
    this.children.add(child);
    if (o.detached && child.pid) this.detachedPids.add(child.pid);
    let out = ''; let err = ''; let timedOut = false;
    child.stdout!.on('data', (d: Buffer) => { out += d.toString('utf8'); });
    child.stderr!.on('data', (d: Buffer) => { err += d.toString('utf8'); });
    const timer = setTimeout(() => {
      timedOut = true;
      if (o.detached && child.pid) killProcessTree(child.pid);
      else { try { child.kill('SIGKILL'); } catch { /* gone */ } }
    }, o.timeoutMs ?? 120_000);
    const done = new Promise<Run>((resolve) => {
      child.on('close', (code, signal) => {
        clearTimeout(timer);
        this.children.delete(child);
        this.transcript.push(out, err);
        resolve(toRun(code ?? (signal ? 137 : -1), out, err, timedOut));
      });
      child.on('error', (e) => {
        clearTimeout(timer);
        this.children.delete(child);
        resolve(toRun(-1, out, `${err}${String(e)}`, timedOut));
      });
    });
    return { child, done };
  }
  /** `pa <args>` of a machine, cwd = its trunk. */
  pa(m: Machine, args: string[], o: { env?: NodeJS.ProcessEnv; timeoutMs?: number } = {}): Promise<Run> {
    return this.spawnProc(process.execPath, [PA_JS, ...args], { cwd: m.trunk, env: this.env(m, o.env), timeoutMs: o.timeoutMs }).done;
  }
  /** `node pa/scripts/<script> <args>` of a machine, cwd = its trunk. */
  script(m: Machine, script: string, args: string[], o: { env?: NodeJS.ProcessEnv; timeoutMs?: number; detached?: boolean } = {}):
    { child: ChildProcess; done: Promise<Run> } {
    return this.spawnProc(process.execPath, [join(SCRIPTS, script), ...args],
      { cwd: m.trunk, env: this.env(m, o.env), timeoutMs: o.timeoutMs, detached: o.detached });
  }
  /** The flow Python on pa/scripts/scan_verdict.py. */
  scanVerdict(m: Machine, args: string[], o: { env?: NodeJS.ProcessEnv; timeoutMs?: number } = {}): Promise<Run> {
    return this.spawnProc(FLOW_PY, [join(SCRIPTS, 'scan_verdict.py'), ...args],
      { cwd: m.trunk, env: this.env(m, o.env), timeoutMs: o.timeoutMs }).done;
  }
  /** The nightly runner: `node pa/scripts/push-flow-run.mjs --flow release` with the world's seams. */
  runRelease(o: { env?: NodeJS.ProcessEnv; timeoutMs?: number; detached?: boolean } = {}):
    { child: ChildProcess; done: Promise<Run> } {
    return this.script(this.mac, 'push-flow-run.mjs', ['--flow', 'release'],
      { env: { PA_PUSH_FLOW_HEARTBEAT_MS: '1000', ...o.env }, timeoutMs: o.timeoutMs ?? RUN_LIMIT_MS, detached: o.detached });
  }

  // ---------------------------------------------------------- scenarios ----
  /** Commit a change in a trunk on its own branch. `files`: path to full text (null deletes). Returns the sha. */
  commit(m: Machine, files: Record<string, string | null>, message: string): string {
    for (const [rel, text] of Object.entries(files)) {
      const p = join(m.trunk, rel);
      if (text === null) { rmSync(p, { force: true }); continue; }
      mkdirSync(dirname(p), { recursive: true });
      writeFileSync(p, text);
    }
    this.git(m.trunk, ['add', '-A']);
    this.git(m.trunk, ['commit', '-q', '-m', message],
      { GIT_AUTHOR_NAME: `${m.name} dev`, GIT_AUTHOR_EMAIL: `${m.name}-dev@example.invalid`,
        GIT_COMMITTER_NAME: `${m.name} dev`, GIT_COMMITTER_EMAIL: `${m.name}-dev@example.invalid` });
    return this.git(m.trunk, ['rev-parse', 'HEAD']);
  }
  /** Text of a trunk file with line `n` (1-based) replaced. */
  withLine(m: Machine, rel: string, n: number, text: string): string {
    const lines = readFileSync(join(m.trunk, rel), 'utf8').split('\n');
    lines[n - 1] = text;
    return lines.join('\n');
  }
  trunkTip(m: Machine): string { return this.git(m.trunk, ['rev-parse', `refs/heads/${m.branch}`]); }
  /** The plain backup push of a machine branch to the private repo (what a backup job does). */
  backupPush(m: Machine): void { this.git(m.trunk, ['push', '-q', 'private', `refs/heads/${m.branch}:refs/heads/${m.branch}`]); }
  writeMessage(m: Machine, text: string): string {
    const p = join(m.home, `message-${++this.counter}.txt`);
    writeFileSync(p, text);
    return p;
  }
  /** `pa flow handover` for a machine; returns the run and the approval tag name (when printed). */
  async handover(m: Machine, messageFile: string, task = 'vi-e2e-test'): Promise<{ run: Run; tag: string }> {
    const run = await this.pa(m, ['flow', 'handover', '--message-file', messageFile, '--task', task]);
    const line = run.lines.find((l) => l.startsWith('APPROVAL: '));
    return { run, tag: line ? line.slice('APPROVAL: '.length).trim() : '' };
  }
  /** `pa flow publish --approval <tag> --wait-min <n>` on the Mac. */
  publish(tag: string, waitMin = 0, env: NodeJS.ProcessEnv = {}): Promise<Run> {
    return this.pa(this.mac, ['flow', 'publish', '--approval', tag, '--wait-min', String(waitMin)], { env, timeoutMs: RUN_LIMIT_MS });
  }
  /** The verdict ref a machine writes for an approval tag. */
  verdictRef(scanner: MachineName, approvalTag: string): string {
    return `verdict/${scanner}/${approvalTag.replace(/^approval\//, '')}`;
  }
  hasTag(tag: string): boolean { return this.bareTry(this.priv, ['rev-parse', '-q', '--verify', `refs/tags/${tag}`]).ok; }
  /** Run `pa flow peer` on the Windows machine until `done()` holds or the limit passes. Returns whether it held. */
  async peerUntil(done: () => boolean, limitMs = 60_000, env: NodeJS.ProcessEnv = {}): Promise<boolean> {
    const end = Date.now() + limitMs;
    while (Date.now() < end) {
      await this.pa(this.win, ['flow', 'peer'], { env, timeoutMs: Math.max(5_000, Math.min(120_000, end - Date.now())) });
      if (done()) return true;
      await sleep(2_000);
    }
    return done();
  }
  /** A background loop of `pa flow peer` on Windows every `everyMs`; stop() ends it. */
  startPeerLoop(everyMs = 2_000): { stop: () => Promise<void> } {
    let stopped = false;
    let current: ChildProcess | undefined;
    const run = (async () => {
      while (!stopped) {
        const p = this.spawnProc(process.execPath, [PA_JS, 'flow', 'peer'], { cwd: this.win.trunk, env: this.env(this.win), timeoutMs: 120_000 });
        current = p.child;
        await p.done;
        if (!stopped) await sleep(everyMs);
      }
    })();
    const loop = {
      stop: async (): Promise<void> => {
        stopped = true;
        try { current?.kill('SIGKILL'); } catch { /* gone */ }
        await run;
      },
    };
    this.loops.push(loop);
    return loop;
  }

  // ------------------------------------------------------- outsiders / gh ----
  private outsider(): string {
    if (!this.outsiderDir) {
      this.outsiderDir = join(this.root, 'outsider');
      this.git(this.root, ['clone', '-q', this.pub, this.outsiderDir]);
    }
    return this.outsiderDir;
  }
  private identity(name: string): NodeJS.ProcessEnv {
    return { GIT_AUTHOR_NAME: name, GIT_AUTHOR_EMAIL: `${name.toLowerCase()}@example.invalid`,
      GIT_COMMITTER_NAME: name, GIT_COMMITTER_EMAIL: `${name.toLowerCase()}@example.invalid` };
  }
  registerPr(number: number, mergeCommitSha: string): void {
    const st = existsSync(this.ghState) ? JSON.parse(readFileSync(this.ghState, 'utf8')) : { prs: [], calls: [] };
    st.prs.push({ number, merge_commit_sha: mergeCommitSha, merged_at: new Date().toISOString() });
    writeFileSync(this.ghState, JSON.stringify(st));
  }
  /** An outsider merge: contributor commit C (child of S0 with `files`), merged into the public `merge` tip as Q
   *  (parents: the tip, C), pushed straight to public.git and listed as merged pull request `pr` in the fake gh. */
  outsiderMerge(files: Record<string, string>, pr: number): { c: string; q: string } {
    const d = this.outsider();
    this.git(d, ['fetch', '-q', 'origin']);
    this.git(d, ['checkout', '-q', '--detach', this.S0]);
    for (const [rel, text] of Object.entries(files)) {
      mkdirSync(dirname(join(d, rel)), { recursive: true });
      writeFileSync(join(d, rel), text);
    }
    this.git(d, ['add', '-A']);
    this.git(d, ['commit', '-q', '-m', `contribution for pull request ${pr}`], this.identity('Outsider'));
    const c = this.git(d, ['rev-parse', 'HEAD']);
    this.git(d, ['checkout', '-q', '--detach', 'origin/merge']);
    this.git(d, ['merge', '-q', '--no-ff', '-m', `Merge pull request #${pr} from outsider/change`, c], this.identity('Outsider'));
    const q = this.git(d, ['rev-parse', 'HEAD']);
    this.git(d, ['push', '-q', 'origin', `${q}:refs/heads/merge`]);
    this.registerPr(pr, q);
    return { c, q };
  }
  /** An outsider merge commit whose tree is exactly `tree` (an object of another repo, fetched from `treeFrom`). */
  outsiderMergeWithTree(treeFrom: string, treeRev: string, pr: number): { c: string; q: string } {
    const d = this.outsider();
    this.git(d, ['fetch', '-q', 'origin']);
    this.git(d, ['fetch', '-q', treeFrom, treeRev]);
    const tree = this.git(d, ['rev-parse', 'FETCH_HEAD^{tree}']);
    const tip = this.git(d, ['rev-parse', 'origin/merge']);
    const c = this.git(d, ['commit-tree', `${tip}^{tree}`, '-p', this.S0, '-m', 'side commit'], this.identity('Outsider'));
    const q = this.git(d, ['commit-tree', tree, '-p', tip, '-p', c, '-m', `Merge pull request #${pr} from outsider/same-tree`], this.identity('Outsider'));
    this.git(d, ['push', '-q', 'origin', `${q}:refs/heads/merge`]);
    this.registerPr(pr, q);
    return { c, q };
  }
  /** A raw push of a child commit of the public `merge` tip straight to public.git (no pull request, no flow). */
  rawPublicPush(): string {
    const d = this.outsider();
    this.git(d, ['fetch', '-q', 'origin']);
    const tip = this.git(d, ['rev-parse', 'origin/merge']);
    const raw = this.git(d, ['commit-tree', `${tip}^{tree}`, '-p', tip, '-m', 'raw push outside the flow'], this.identity('Outsider'));
    this.git(d, ['push', '-q', 'origin', `${raw}:refs/heads/merge`]);
    return raw;
  }
  /** A tag written straight into the private repo, message verbatim. `target` must exist there. */
  forgeTag(name: string, target: string, message: string): void {
    const f = join(this.root, `forge-${++this.counter}.txt`);
    writeFileSync(f, message);
    this.bare(this.priv, ['tag', '-a', '--cleanup=verbatim', '-F', f, name, target], this.identity('Forger'));
  }
  /** Copy commit objects of the public repo into the private repo (so a forged tag can name them). */
  copyPublicCommitToPrivate(sha: string): void {
    this.bare(this.priv, ['fetch', '-q', this.pub, `${sha}:refs/forge-holder/${sha.slice(0, 12)}`]);
    this.bare(this.priv, ['update-ref', '-d', `refs/forge-holder/${sha.slice(0, 12)}`]);
  }
  pages(): Array<{ subject: string; severity: string; dedupKey: string; body: string }> {
    if (!existsSync(this.pagesFile)) return [];
    return readFileSync(this.pagesFile, 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l));
  }
  pagesWithSubject(subject: string): number {
    return this.pages().filter((p) => p.subject === subject).length;
  }
  fixerCalls(): number { return this.logLines('fixer-calls.log'); }
  logLines(name: string): number {
    const p = join(this.root, name);
    return existsSync(p) ? readFileSync(p, 'utf8').split('\n').filter(Boolean).length : 0;
  }
  setFixerMode(mode: 'repair' | 'protected' | 'ineffective'): void { writeFileSync(join(this.root, 'fixer-mode.txt'), `${mode}\n`); }
  setGateSleepOnce(ms: number): void { writeFileSync(join(this.root, 'gate-sleep-once-ms.txt'), String(ms)); }

  async destroy(): Promise<void> {
    for (const l of this.loops) await l.stop().catch(() => undefined);
    for (const pid of this.detachedPids) killProcessTree(pid);
    for (const c of this.children) {
      // Windows: kill() ends only the direct child; its node/git grandchildren keep a
      // working directory under the world root and the delete below fails with EBUSY.
      if (IS_WIN && c.pid && c.exitCode === null && c.signalCode === null) killProcessTree(c.pid);
      else { try { c.kill('SIGKILL'); } catch { /* gone */ } }
    }
    // Windows releases a just-killed process's working directory a moment later. Only the
    // async rm retries EBUSY on a busy subfolder (rmSync throws at once), so await it.
    await rm(this.root, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
  }
}

// ------------------------------------------------------------------ build ----
function sh(dir: string, args: string[], env: NodeJS.ProcessEnv = {}): string {
  const r = spawnSync('git', args, {
    cwd: dir, encoding: 'utf8',
    env: { ...platformEnv(), PATH: mergedPath(), GIT_CONFIG_GLOBAL: devNull(), GIT_CONFIG_NOSYSTEM: '1',
      GIT_TERMINAL_PROMPT: '0', GIT_AUTHOR_NAME: 'Seed', GIT_AUTHOR_EMAIL: 'seed@example.invalid',
      GIT_COMMITTER_NAME: 'Seed', GIT_COMMITTER_EMAIL: 'seed@example.invalid', ...env },
  });
  if (r.status !== 0) throw new Error(`git ${args.join(' ')} (in ${dir}): ${r.stderr}`);
  return r.stdout.trim();
}
function put(root: string, rel: string, text: string): void {
  mkdirSync(dirname(join(root, rel)), { recursive: true });
  writeFileSync(join(root, rel), text);
}
/** Write a per-world launcher in the platform's executable form and return its path. */
function launcher(dir: string, name: string, posixBody: string, winBody: string): string {
  const path = launcherPath(dir, name);
  if (IS_WIN) {
    writeFileSync(path, `@echo off\r\n${winBody}\r\n`);
  } else {
    writeFileSync(path, `#!/bin/sh\n${posixBody}\n`);
    chmodSync(path, 0o755);
  }
  return path;
}

const SEED_FILES: Record<string, string> = {
  'lib/sum.mjs': "export const tag = 'seed';\nexport function sum(a, b) {\n  return a + b;\n}\n",
  't/sum.test.mjs': "import { test } from 'node:test';\nimport assert from 'node:assert/strict';\nimport { sum } from '../lib/sum.mjs';\n\ntest('sum adds', () => {\n  assert.equal(sum(2, 3), 5);\n});\n",
  'shared.txt': 'line 1\nline 2\nline 3\nline 4\nline 5\n',
  'contrib.txt': 'contrib seed\n',
  'pa/src/lib/auth/token.ts': 'export const TOKEN_TTL_SECONDS = 3600;\n',
  // An empty dependency set lets the runner's install step (`npm ci`) succeed offline in the stand-in.
  'pa/package.json': '{\n  "name": "stand-in-pa",\n  "version": "1.0.0",\n  "private": true\n}\n',
  'pa/package-lock.json': '{\n  "name": "stand-in-pa",\n  "version": "1.0.0",\n  "lockfileVersion": 3,\n  "requires": true,\n  "packages": {\n    "": {\n      "name": "stand-in-pa",\n      "version": "1.0.0"\n    }\n  }\n}\n',
  'projects/voice-inbox/package.json': '{\n  "name": "stand-in-vi",\n  "version": "1.0.0",\n  "private": true\n}\n',
  'projects/voice-inbox/package-lock.json': '{\n  "name": "stand-in-vi",\n  "version": "1.0.0",\n  "lockfileVersion": 3,\n  "requires": true,\n  "packages": {\n    "": {\n      "name": "stand-in-vi",\n      "version": "1.0.0"\n    }\n  }\n}\n',
};

function buildMachine(w: { root: string; pub: string; priv: string }, name: MachineName, branch: string, tripwire: string): Machine {
  const dir = join(w.root, name === 'mac' ? 'mac' : 'win');
  const trunk = join(dir, 'trunk');
  const home = join(dir, 'home');
  mkdirSync(dir, { recursive: true });
  sh(w.root, ['clone', '-q', w.pub, trunk]);
  sh(trunk, ['remote', 'rename', 'origin', 'public']);
  sh(trunk, ['checkout', '-q', '-b', branch]);
  sh(trunk, ['branch', '-q', '-D', 'main']);
  sh(trunk, ['remote', 'add', 'private', w.priv]);
  sh(trunk, ['remote', 'set-url', '--push', 'public', 'DISABLED-use-pa-flow-publish']);
  sh(trunk, ['config', 'user.name', PUBLIC_NAME]);
  sh(trunk, ['config', 'user.email', PUBLIC_EMAIL]);
  sh(trunk, ['config', 'core.autocrlf', 'false']);
  sh(trunk, ['config', 'pa.privateRemotes', 'private']);
  sh(trunk, ['push', '-q', 'private', `refs/heads/${branch}:refs/heads/${branch}`]);
  mkdirSync(join(home, 'flow'), { recursive: true });
  writeFileSync(join(home, 'pii-tripwires.txt'), `${tripwire}\n`);
  return { name, dir, trunk, home, branch };
}

function writeConfig(w: World, m: Machine, role: 'publisher' | 'peer'): void {
  const wrapperEngine = launcherPath(join(w.root, 'bin'), 'strict-engine');
  const flow: Record<string, unknown> = {
    role,
    public_repo: 'example-owner/personal-agent-os',
    private_repo: 'example-owner/pa-framework-dev',
    public_identity: { name: PUBLIC_NAME, email: PUBLIC_EMAIL },
    machines: ['mac', 'windows'],
    publisher_machine: 'mac',
    scan: { engine: 'zclaude', engine_cmd: wrapperEngine, jobs: 2 },
    disk_floor_gb: role === 'publisher' ? 8 : 3,
    python_bin: FLOW_PY,
    nightly: { start: '23:00', deadline: '06:00' },
  };
  if (role === 'publisher') {
    flow.publisher_clone = join(m.home, 'flow', 'publisher.git');
    flow.publisher_push_url = w.pub;
    flow.gh_bin = launcherPath(join(w.root, 'bin'), 'gh');
  }
  const cfg = {
    workers: [{ name: 'stand-in', command: 'true', args: [], check: 'true' }],
    git_workflow: {
      refs: { machine: m.name, private_remote: 'private', machine_branch: m.branch, public_remote: 'public', merge_branch: 'merge', release_branch: 'main' },
      flow,
    },
  };
  writeFileSync(join(m.home, 'config.yaml'), yamlStringify(cfg));
}

function writeSkill(w: World, name: string, fixture: string): void {
  const dir = join(w.mac.home, 'skills', name);
  mkdirSync(dir, { recursive: true });
  const cmd = `"${process.execPath}" "${join(FIXTURES, fixture)}" --world "${w.root}"`;
  writeFileSync(join(dir, 'skill.md'), ['---', `cmd: ${JSON.stringify(cmd)}`, 'timeout: 120', '---', `Stand-in ${name} (flow E2E world).`, ''].join('\n'));
}

export async function createWorld(): Promise<World> {
  const root = realpathSync.native(mkdtempSync(join(tmpdir(), 'flow-e2e-')));
  const pub = join(root, 'public.git');
  const priv = join(root, 'private.git');
  sh(root, ['init', '-q', '--bare', '-b', 'main', pub]);
  sh(root, ['init', '-q', '--bare', '-b', 'main', priv]);
  sh(pub, ['--git-dir', pub, 'config', 'receive.denyNonFastForwards', 'true']);
  sh(pub, ['--git-dir', pub, 'config', 'receive.denyDeletes', 'true']);
  sh(pub, ['--git-dir', pub, 'config', 'uploadpack.allowAnySHA1InWant', 'true']);
  // seed commit S0 on main and merge
  const seed = join(root, 'seed');
  mkdirSync(seed);
  sh(seed, ['init', '-q', '-b', 'main']);
  for (const [rel, text] of Object.entries(SEED_FILES)) put(seed, rel, text);
  sh(seed, ['add', '-A']);
  sh(seed, ['commit', '-q', '-m', 'seed']);
  const S0 = sh(seed, ['rev-parse', 'HEAD']);
  sh(seed, ['push', '-q', pub, 'main:refs/heads/main', 'main:refs/heads/merge']);
  rmSync(seed, { recursive: true, force: true });

  mkdirSync(join(root, 'bin'));
  const node = process.execPath;
  launcher(join(root, 'bin'), 'gh',
    `exec "${node}" "${join(FIXTURES, 'fake-gh.mjs')}" --world "${root}" "$@"`,
    `"${node}" "${join(FIXTURES, 'fake-gh.mjs')}" --world "${root}" %*`);
  launcher(join(root, 'bin'), 'strict-engine',
    `exec "${node}" "${join(FIXTURES, 'fake-strict-engine.mjs')}" "$@"`,
    `"${node}" "${join(FIXTURES, 'fake-strict-engine.mjs')}" %*`);
  launcher(join(root, 'bin'), 'power',
    `echo "Now drawing from 'AC Power'"`,
    `echo Now drawing from 'AC Power'`);

  const mac = buildMachine({ root, pub, priv }, 'mac', 'mac', PRIVATE_TOKEN);
  const win = buildMachine({ root, pub, priv }, 'windows', 'windows', WIN_ONLY_TOKEN);
  const w = new World(root, pub, priv, mac, win, S0);
  writeConfig(w, mac, 'publisher');
  writeConfig(w, win, 'peer');
  writeSkill(w, 'release-fix', 'fake-fixer.mjs');
  writeSkill(w, 'release-fix-verify', 'fake-fix-verifier.mjs');

  // Publisher clone (what `pa flow setup-publisher` would produce): bare clone of the public repo, remotes
  // `public` and `private`, the publisher pre-push hook copied in when the repo has it.
  const pc = join(mac.home, 'flow', 'publisher.git');
  sh(root, ['clone', '-q', '--bare', pub, pc]);
  sh(pc, ['--git-dir', pc, 'remote', 'rename', 'origin', 'public']);
  sh(pc, ['--git-dir', pc, 'remote', 'add', 'private', priv]);
  sh(pc, ['--git-dir', pc, 'config', 'user.name', PUBLIC_NAME]);
  sh(pc, ['--git-dir', pc, 'config', 'user.email', PUBLIC_EMAIL]);
  const hookSrc = join(SCRIPTS, 'git-hooks', 'publisher-pre-push');
  if (existsSync(hookSrc)) {
    mkdirSync(join(pc, 'hooks'), { recursive: true });
    copyFileSync(hookSrc, join(pc, 'hooks', 'pre-push'));
    chmodSync(join(pc, 'hooks', 'pre-push'), 0o755);
  }
  // Windows scan mirror (section 1): mirror of the private repo, remote renamed to `private`.
  const mirror = join(win.home, 'flow', 'scan-repo.git');
  sh(root, ['clone', '-q', '--mirror', priv, mirror]);
  sh(mirror, ['--git-dir', mirror, 'remote', 'rename', 'origin', 'private']);
  return w;
}

/** Wait until `fn` is truthy or the limit passes. */
export async function waitFor(fn: () => boolean, limitMs: number, everyMs = 250): Promise<boolean> {
  const end = Date.now() + limitMs;
  while (Date.now() < end) { if (fn()) return true; await sleep(everyMs); }
  return fn();
}

/** The `requested-at:` value of an approval tag. */
export function requestedAt(w: World, approvalTag: string): string {
  const msg = w.tagMessage(w.priv, approvalTag) ?? '';
  const m = /^requested-at: (.+)$/m.exec(msg);
  return m ? m[1].trim() : '';
}
