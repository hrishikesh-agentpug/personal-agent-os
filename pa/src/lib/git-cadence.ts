/** Git-workflow cadence resolution (phase 3): URL-normalized auto-enable and
 *  cadence defaults. PUBLIC, framework-core; no operator identifiers. */
import { spawn } from 'child_process';
import type { GitCommitCadence, GitReportLevel, GitWorkflowConfig, TrunkRefs, FlowConfig } from '../types.js';

export const CANONICAL_FRAMEWORK_REPO_NAME = 'personal-agent-os';

/** True when a `host/owner/repo` string (normalizeGitRemote's output form)
 *  names the canonical framework repository under ANY owner: the publishing
 *  account is deployment data, never framework source. A fork keeps the
 *  repository name, and auto-commits staying off there is the safe side. */
export function isCanonicalFrameworkRepo(normalized: string): boolean {
  const parts = normalized.split('/');
  return parts.length === 3 && parts[0] === 'github.com' && parts[2] === CANONICAL_FRAMEWORK_REPO_NAME;
}

/** Normalize a git remote URL to `host/owner/repo` (lowercase, `.git` and
 *  trailing slashes stripped). Accepts `git@host:owner/repo(.git)`,
 *  `ssh://git@host/owner/repo(.git)`, `https://host/owner/repo(.git)`,
 *  `git://host/owner/repo(.git)`. Returns null for anything else (local
 *  paths, unknown schemes) — a null NEVER reads as canonical. */
export function normalizeGitRemote(url: string): string | null {
  const raw = url.trim().toLowerCase();
  let m = /^git@([^:/]+):(.+)$/.exec(raw);
  if (!m) {
    m = /^(?:ssh|https|git):\/\/(?:[^@/]+@)?([^/]+)\/(.+)$/.exec(raw);
  }
  if (!m) return null;
  const host = m[1];
  const path = m[2].replace(/\/+$/, '').replace(/\.git$/, '');
  if (path.length === 0) return null;
  return `${host}/${path}`;
}

/** `git remote get-url <name>`; null when the remote does not exist or git
 *  fails. Spawn: windowsHide: true, 5 s timeout, piped stdio. */
export function gitRemoteUrl(repoRoot: string, name: string): Promise<string | null> {
  return new Promise((resolve) => {
    let out = '';
    let child: ReturnType<typeof spawn>;
    try {
      child = spawn('git', ['remote', 'get-url', name], {
        cwd: repoRoot,
        timeout: 5000,
        windowsHide: true,
        stdio: ['ignore', 'pipe', 'pipe'],
      });
    } catch {
      resolve(null);
      return;
    }
    child.stdout?.on('data', (c: Buffer) => {
      out += c.toString('utf8');
    });
    child.on('error', () => resolve(null));
    child.on('close', (code) => {
      if (code !== 0) {
        resolve(null);
        return;
      }
      const url = out.trim();
      resolve(url.length > 0 ? url : null);
    });
  });
}

export interface GitWorkflowEnabled {
  enabled: boolean;
  reason: string;
}
/** Explicit `enabled` wins. `originUrl` is the URL of the public remote
 *  (`resolveTrunkRefs(cfg).public_remote`, `origin` for a config with no refs
 *  block). Absent: origin null/unparseable ⇒ enabled
 *  (legacy default, reason 'no origin remote; legacy default'); origin ===
 *  canonical ⇒ disabled (reason 'origin is the canonical framework repo;
 *  automatic commits stay off'); otherwise enabled (reason
 *  'origin is your own repo/fork'). Comparison is on normalizeGitRemote of
 *  BOTH sides. */
export function resolveGitWorkflowEnabled(
  c: { enabled?: boolean } | undefined,
  originUrl: string | null,
): GitWorkflowEnabled {
  if (c && c.enabled !== undefined) {
    return {
      enabled: c.enabled,
      reason: `explicit git_workflow.enabled: ${c.enabled} in config`,
    };
  }
  const normalized = originUrl === null ? null : normalizeGitRemote(originUrl);
  if (normalized === null) {
    return { enabled: true, reason: 'no origin remote; legacy default' };
  }
  // The comparison is on normalizeGitRemote's OUTPUT form (bare host/owner/repo
  // is not a URL form normalizeGitRemote accepts, so a URL would never match).
  if (isCanonicalFrameworkRepo(normalized)) {
    return {
      enabled: false,
      reason: 'origin is the canonical framework repo; automatic commits stay off',
    };
  }
  return { enabled: true, reason: 'origin is your own repo/fork' };
}

export interface GitWorkflowCadence {
  commit: GitCommitCadence; // 'end_of_day'
  report: GitReportLevel; // 'quiet'
  push: boolean; // default false — the nightly cadence's push arm is opt-in
}
// The `push` knob: (re-)implemented 2026-11-18 (pushcad wave) per operator
// directive 2026-11-12 — pushes ride the daily end-of-day-commit job's push arm,
// the only SCHEDULED pusher (the push skill `pa run push` is the only push
// mechanism; the operator-decision rollback path is the one sanctioned
// out-of-run trigger; sessions never push). Default false: a fresh install
// never auto-pushes.
// RETIRED 2026-11-18 (strays wave): the `reportThread` field and its
// `git_workflow.report_thread` config key are gone — the report posts to the
// resolved alerts surface with no thread override (a legacy row is not read).
export function resolveGitWorkflowCadence(c: GitWorkflowConfig | undefined): GitWorkflowCadence {
  return {
    commit: c?.commit ?? 'end_of_day',
    report: c?.report ?? 'quiet',
    push: c?.push ?? false,
  };
}

/** Resolved ref map (build-spec 2.1). Defaults: machine = machine_branch,
 *  private_remote = origin, machine_branch = main, public_remote =
 *  private_remote, merge_branch = main, release_branch = main. */
export function resolveTrunkRefs(c: GitWorkflowConfig | undefined): TrunkRefs {
  const r = c?.refs ?? {};
  const private_remote = r.private_remote ?? 'origin';
  const machine_branch = r.machine_branch ?? 'main';
  return {
    machine: r.machine ?? machine_branch,
    private_remote,
    machine_branch,
    public_remote: r.public_remote ?? private_remote,
    merge_branch: r.merge_branch ?? 'main',
    release_branch: r.release_branch ?? 'main',
  };
}

/** True when every ref collapses onto one remote and one branch: today's
 *  single-remote behaviour (build-spec 2.1). */
export function isDegenerate(refs: TrunkRefs): boolean {
  return (
    refs.public_remote === refs.private_remote &&
    refs.merge_branch === refs.machine_branch &&
    refs.release_branch === refs.merge_branch
  );
}

export interface ResolvedFlow extends Omit<FlowConfig, 'scan' | 'disk_floor_gb' | 'gh_bin' | 'python_bin'> {
  scan: { engine: 'agy' | 'zclaude'; engine_cmd?: string; jobs: number };
  disk_floor_gb: number;
  gh_bin: string;
  python_bin: string;
}

/** Resolved flow block: defaults filled, absent optional keys stay absent. */
export function resolveFlow(c: GitWorkflowConfig | undefined): ResolvedFlow {
  const f = c?.flow ?? {};
  const out: ResolvedFlow = {
    ...f,
    scan: {
      engine: f.scan?.engine ?? 'agy',
      ...(f.scan?.engine_cmd !== undefined ? { engine_cmd: f.scan.engine_cmd } : {}),
      jobs: f.scan?.jobs ?? 4,
    },
    disk_floor_gb: f.disk_floor_gb ?? 8,
    gh_bin: f.gh_bin ?? 'gh',
    python_bin: f.python_bin ?? (process.platform === 'win32' ? 'python' : 'python3'),
  };
  return out;
}
