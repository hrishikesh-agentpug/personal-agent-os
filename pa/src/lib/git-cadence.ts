/** Git-workflow cadence resolution (phase 3): URL-normalized auto-enable and
 *  cadence defaults. PUBLIC, framework-core; no operator identifiers. */
import { spawn } from 'child_process';
import type { GitCommitCadence, GitReportLevel, GitWorkflowConfig } from '../types.js';

export const CANONICAL_FRAMEWORK_REPO = 'github.com/coderexpert123/pa-framework';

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
/** Explicit `enabled` wins. Absent: origin null/unparseable ⇒ enabled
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
  // CANONICAL_FRAMEWORK_REPO is already in normalizeGitRemote's OUTPUT form
  // (bare host/owner/repo is not a URL form normalizeGitRemote accepts —
  // normalizing the constant itself would yield null and never match).
  if (normalized === CANONICAL_FRAMEWORK_REPO) {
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
