import { repoSet } from './roots.js';

/**
 * Repo-set helpers for the SET-class git workflow sites (restructure WP-13,
 * spec 5.7 step 4 and G13). A SET site works on every repo of `repoSet()`:
 * the framework repo F always, plus the profile repo P in two-root mode. In
 * single mode the set has exactly one entry and every helper below degrades to
 * today's single-repo behaviour (no qualifier on paths, no `@profile` lock key,
 * no `--repo` argv).
 */
export type RepoId = 'framework' | 'profile';
export interface RepoEntry { id: RepoId; root: string }

/** Test/DI seams every SET site already exposes (`repoRootFn`) plus the set seam. */
export interface RepoSetSeams {
  /** Replaces the whole set (two-root tests). Wins over `repoRootFn`. */
  repoSetFn?: () => Promise<RepoEntry[]>;
  /** Legacy single-root seam: a one-entry framework set. */
  repoRootFn?: () => Promise<string>;
}

/** The repos a SET site operates on, framework first. A throw (a set-but-invalid
 *  profile root) propagates: SET sites fail closed, never fall back to F alone. */
export async function resolveRepos(modulePath: string, seams: RepoSetSeams = {}): Promise<RepoEntry[]> {
  if (seams.repoSetFn) return seams.repoSetFn();
  if (seams.repoRootFn) return [{ id: 'framework', root: await seams.repoRootFn() }];
  return repoSet(modulePath);
}

/** Lock key for an `exclusive_resource`. F keeps today's key; P appends `@profile`. */
export function repoLockKey(resource: string, id: RepoId = 'framework'): string {
  return id === 'profile' ? `skill-exclusive:${resource}@profile` : `skill-exclusive:${resource}`;
}

/** The per-repo lock keys for a resource, in the order they must be taken (F then P). */
export function repoLockKeys(repos: RepoEntry[], resource: string): Array<{ repo: RepoEntry; key: string }> {
  return repos.map((repo) => ({ repo, key: repoLockKey(resource, repo.id) }));
}

/** True when any repo's lock key for `resource` is in `held` (always checks both keys). */
export function anyRepoLockHeld(held: Set<string>, resource: string): boolean {
  return held.has(repoLockKey(resource, 'framework')) || held.has(repoLockKey(resource, 'profile'));
}

const PROFILE_QUALIFIER = 'profile::';

/** Path as it appears in merged cross-repo structures: F paths stay bare (single-mode
 *  equivalence), P paths carry the `profile::` qualifier so the two namespaces never collide. */
export function qualifyPath(id: RepoId, path: string): string {
  return id === 'profile' ? `${PROFILE_QUALIFIER}${path}` : path;
}

export function splitQualifiedPath(path: string): { id: RepoId; path: string } {
  return path.startsWith(PROFILE_QUALIFIER)
    ? { id: 'profile', path: path.slice(PROFILE_QUALIFIER.length) }
    : { id: 'framework', path };
}

/** Partition qualified paths per repo (unqualified within), repo order preserved,
 *  repos with no paths omitted. A path whose repo is not in the set is dropped. */
export function groupPathsByRepo(repos: RepoEntry[], paths: string[]): Array<{ repo: RepoEntry; paths: string[] }> {
  const out: Array<{ repo: RepoEntry; paths: string[] }> = [];
  for (const repo of repos) {
    const mine = paths.filter((p) => splitQualifiedPath(p).id === repo.id).map((p) => splitQualifiedPath(p).path);
    if (mine.length > 0) out.push({ repo, paths: mine });
  }
  return out;
}

/**
 * Merge per-repo tree snapshots into one: a single-repo set returns that snapshot
 * untouched (byte-for-byte today's); in two-root mode P entries are keyed by their
 * qualified path and the merged `headSha` is F's.
 */
export function mergeRepoSnapshots<S extends { headSha: string; entries: Record<string, unknown> }>(
  parts: Array<{ repo: RepoEntry; snap: S }>,
): S {
  if (parts.length === 1) return parts[0].snap;
  const entries: Record<string, unknown> = {};
  for (const { repo, snap } of parts) {
    for (const [p, e] of Object.entries(snap.entries)) entries[qualifyPath(repo.id, p)] = e;
  }
  return { ...parts[0].snap, entries } as S;
}
