/** Process helpers and the shared context of every `pa flow` verb (branch-merge-flow, build-spec 2.5).
 *  Git runs without any inherited repository override so a verb always acts on the repo it names. */
import { spawnSync } from 'child_process';
import { join } from 'path';
import type { TrunkRefs } from '../../types.js';
import type { ResolvedFlow } from '../git-cadence.js';

export interface FlowContext {
  trunk: string;
  refs: TrunkRefs;
  flow: ResolvedFlow;
  paHome: string;
  degenerate: boolean;
}

export interface GitResult { code: number; stdout: string; stderr: string }

const DROPPED_ENV = [
  'GIT_DIR', 'GIT_WORK_TREE', 'GIT_INDEX_FILE', 'GIT_OBJECT_DIRECTORY', 'GIT_COMMON_DIR',
  'GIT_ALTERNATE_OBJECT_DIRECTORIES', 'GIT_NAMESPACE', 'GIT_PREFIX', 'GIT_AUTHOR_NAME', 'GIT_AUTHOR_EMAIL',
  'GIT_COMMITTER_NAME', 'GIT_COMMITTER_EMAIL', 'GIT_AUTHOR_DATE', 'GIT_COMMITTER_DATE',
];

export function gitEnv(extra: NodeJS.ProcessEnv = {}): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = { ...process.env, GIT_TERMINAL_PROMPT: '0', LC_ALL: 'C' };
  for (const k of DROPPED_ENV) delete env[k];
  return { ...env, ...extra };
}

/** `git <args>` in `cwd` (a work tree) or against `gitDir` (a bare repo). Never throws. */
export function runGit(args: string[], o: { cwd?: string; gitDir?: string; input?: string | Buffer; env?: NodeJS.ProcessEnv; timeoutMs?: number } = {}): GitResult {
  const full = o.gitDir ? ['--git-dir', o.gitDir, ...args] : args;
  const r = spawnSync('git', full, {
    cwd: o.cwd ?? o.gitDir ?? process.cwd(),
    input: o.input,
    encoding: 'utf8',
    env: gitEnv(o.env),
    windowsHide: true,
    maxBuffer: 256 * 1024 * 1024,
    timeout: o.timeoutMs ?? 600_000,
  });
  return { code: r.status ?? (r.signal ? 137 : -1), stdout: r.stdout ?? '', stderr: r.stderr ?? '' };
}

export class GitError extends Error {
  constructor(public args: string[], public result: GitResult) {
    // The message names the git verb only: stderr could echo repository content.
    super(`git ${args[0] ?? ''} failed (exit ${result.code})`);
    this.name = 'GitError';
  }
}

/** Like runGit but returns trimmed stdout and throws a GitError (verb and exit code only) on failure. */
export function gitOut(args: string[], o: Parameters<typeof runGit>[1] = {}): string {
  const r = runGit(args, o);
  if (r.code !== 0) throw new GitError(args, r);
  return r.stdout.trim();
}

export function gitOk(args: string[], o: Parameters<typeof runGit>[1] = {}): boolean {
  return runGit(args, o).code === 0;
}

export const sha12 = (s: string): string => s.slice(0, 12);
export const isSha40 = (s: string): boolean => /^[0-9a-f]{40}$/.test(s);

/** Directory of pa/scripts, relative to this compiled module (dist/src/lib/flow). */
export function scriptsDir(): string {
  return join(__dirname, '..', '..', '..', '..', 'scripts');
}

/** The clock of every verb: PA_FLOW_NOW (ISO) when set and valid, else the system time. */
export function flowNow(): Date {
  const v = process.env.PA_FLOW_NOW;
  if (v && v.trim() !== '') {
    const d = new Date(v.trim());
    if (!Number.isNaN(d.getTime())) return d;
  }
  return new Date();
}

export const sleepMs = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms));

/** Server tip of `ref` on `remote` (a name or url) from `git ls-remote`; null when the ref is absent; throws when unreachable. */
export function lsRemoteTip(gitDirOrCwd: { gitDir?: string; cwd?: string }, remote: string, ref: string): string | null {
  const r = runGit(['ls-remote', remote, ref], gitDirOrCwd);
  if (r.code !== 0) throw new GitError(['ls-remote'], r);
  for (const line of r.stdout.split('\n')) {
    const [sha, name] = line.split('\t');
    if (name === ref && isSha40(sha)) return sha;
  }
  return null;
}
