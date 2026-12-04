/**
 * Orphaned-edit watch + AUTOMATED DISPOSITION LADDER (AI-214 v2, 2026-09-08).
 * The operator directive removed the human from the resolution loop:
 *
 *   lane 1 — attributed owner ALIVE (transcript mtime within 15 min) or an
 *            active reservation covers the path → defer, no alert, no action.
 *   lane 2 — RETIRED 2026-11-17: the completion-agent dispatch filed a
 *            topic task, and no drain has existed since the bot excision;
 *            a dead-owner or unattributed group simply ages to lane 3.
 *   lane 3 — still unresolved ~48 h after firstSeenAt → ONLY THEN the
 *            operator alert (last resort; resolution is the typed
 *            `pa orphan land|keep|diff` CLIs).
 *
 * The job itself NEVER commits; the operator does. Land
 * re-checks every guard at run time.
 *
 * CommonJS module (pa/ has no "type":"module") — __filename, never the ESM
 * meta-url form (the 2026-08-23 live outage).
 */
import { createHash, randomBytes } from 'crypto';
import { readFile } from 'fs/promises';
import { join } from 'path';
import { defaultGitRunner, type GitRunner } from './tree-drift.js';
import { pathsOverlap, readActive } from './reservations.js';
import { anyRepoLockHeld, groupPathsByRepo, mergeRepoSnapshots, qualifyPath, resolveRepos, splitQualifiedPath, type RepoEntry } from './git-repo-set.js';
import { blackboard } from '../blackboard.js';
import { BUILD_LOCK_RESOURCE } from './build-lock.js';
import { readLiveOwners, type LiveOwner, LIVE_OWNER_LOOKBACK_MS } from './observations.js';
import { notifyUser } from './notify.js';
import { log } from './log.js';
import { writeJsonAtomic } from './atomic-write.js';
import { paHome } from '../paths.js';
import { snapshotTree, type TreeSnapshot } from './worker-edit-audit.js';
import { scanTranscriptsForPaths, attributePath, type ScanTranscriptsResult, type Attribution } from './orphan-attribution.js';
import type { MaintenanceJobResult } from './maintenance/types.js';

// ---- Constants (frozen — the AI-214 v2 spec §1.1; module-level, test-pinned) ----

/** mtime stability gate: a dirty path younger than this is still being worked. */
export const ORPHAN_MIN_AGE_MS = 6 * 60 * 60 * 1000;
/** keep-dirty TTL (lane-3 snooze). */
export const SNOOZE_MS = 24 * 60 * 60 * 1000;
/** lane 3 fires when now - firstSeenAt reaches this (C14: 2 × DAY). */
export const ALERT_AFTER_MS = 2 * 24 * 60 * 60 * 1000;
/** Max gids processed per run; the rest are counted + logged, never thrown. */
export const GROUP_CAP = 10;
/** Diff-action truncation cap. */
export const DIFF_MAX_CHARS = 3200;
/** Row prune: snooze expired + this long. */
export const STORE_PRUNE_MS = 7 * 24 * 60 * 60 * 1000;

/** Max path lines shown in the alert body before the "and N more" line. */
const MAX_BODY_PATH_LINES = 15;

// ---- Store (~/.pa/orphan-watch.json, version 2) ----

export interface OrphanAgentRecord {
  dispatchedAt: number;
  topicKey: string;
  taskIds: string[];
}

export interface OrphanWatchRow {
  paths: string[];
  firstSeenAt: number;
  lastAlertedAt: number;
  snoozedUntil: number;
  landedAt: number;
  landedSha: string;
  alertRef: string;
  /** Dispatch record written by the retired lane 2; rows written before the
   *  retirement may still carry one, new rows stay null. */
  agent: OrphanAgentRecord | null;
}

export interface OrphanWatchStore {
  version: 2;
  groups: Record<string, OrphanWatchRow>;
}

export function emptyOrphanStore(): OrphanWatchStore {
  return { version: 2, groups: {} };
}

export function orphanStorePath(): string {
  return join(paHome(), 'orphan-watch.json');
}

/**
 * Fail-to-empty store reader (the orphan-ledger reader pattern): an absent
 * file is the normal first-run case (silent empty), a corrupt/unparseable or
 * wrong-version one degrades to empty with ONE warn-once per process.
 */
let warnedCorruptStore = false;

export async function readOrphanStore(): Promise<OrphanWatchStore> {
  let raw: string;
  try {
    raw = await readFile(orphanStorePath(), 'utf8');
  } catch {
    return emptyOrphanStore(); // absent — the normal first-run case
  }
  try {
    const parsed = JSON.parse(raw) as Partial<OrphanWatchStore>;
    if (parsed && parsed.version === 2 && parsed.groups && typeof parsed.groups === 'object') {
      return parsed as OrphanWatchStore;
    }
    warnedCorruptStoreLog();
    return emptyOrphanStore();
  } catch {
    warnedCorruptStoreLog();
    return emptyOrphanStore();
  }
}

function warnedCorruptStoreLog(): void {
  if (warnedCorruptStore) return;
  warnedCorruptStore = true;
  log('warn', 'orphan-watch', 'orphan-watch store corrupt or not version:2; continuing with an empty store (warn-once per process)', {
    path: orphanStorePath(),
  });
}

/** Atomic store write (writeJsonAtomic). Throws on failure. */
export async function writeOrphanStore(store: OrphanWatchStore): Promise<void> {
  await writeJsonAtomic(orphanStorePath(), store);
}

// ---- gid + prompts ----

/** `sha1(sorted normalized paths joined "\n").slice(0,12)` — the same
 *  derivation shape as worker-edit-audit's findingsDedupKey. Stable across
 *  runs, so re-alerts and typed resolutions resolve the same group. */
export function orphanGid(paths: string[]): string {
  const normalized = paths.map((p) => p.replace(/\\/g, '/')).sort();
  return createHash('sha1').update(normalized.join('\n')).digest('hex').slice(0, 12);
}

// The lane-3 keyboard payload was excised with the telegram transport
// (2026-11-17); the retired button envelope itself was removed 2026-11-18
// (wave kbtn) — orphan reports are plain cards.

// ---- Alert body (pure) ----

/** Per-path diff summary. Tracked paths carry added/removed line counts from
 *  `git diff --numstat` (null = binary); untracked paths carry `bytes` from
 *  the snapshot instead. */
export type NumstatByPath = Map<string, { added: number | null; removed: number | null; bytes?: number }>;

/** The inputs buildOrphanBody needs beyond the numstat map. */
export interface OrphanAlertGroup {
  gid: string;
  paths: string[];
  /** The retired lane-2 dispatch record, when a row written before the
   *  retirement carries one — rendered into the body's "completion agent was
   *  dispatched" line. */
  agent: OrphanAgentRecord | null;
  /** ref-ID for the body's `_Ref:` footer. */
  ref: string;
}

export function buildOrphanBody(group: OrphanAlertGroup, numstatByPath: NumstatByPath): string {
  const lines: string[] = ['**Orphaned working-tree edits need your decision**'];
  if (group.agent) {
    lines.push(
      `A completion agent was dispatched ${new Date(group.agent.dispatchedAt).toISOString()}, topic ${group.agent.topicKey} and the paths are still dirty after 48h — it declined or could not complete them.`,
    );
  } else {
    lines.push('The paths are still dirty after 48h and no live session owns them.');
  }
  const shown = group.paths.slice(0, MAX_BODY_PATH_LINES);
  for (const p of shown) {
    const ns = numstatByPath.get(p);
    if (ns && ns.bytes !== undefined) {
      lines.push(`${p}  (new file, ${ns.bytes} bytes)`);
    } else if (ns && (ns.added === null || ns.removed === null)) {
      lines.push(`${p}  (binary)`);
    } else if (ns) {
      lines.push(`${p}  (+${ns.added ?? 0}/-${ns.removed ?? 0})`);
    } else {
      lines.push(`${p}  (new file, size unknown)`);
    }
  }
  if (group.paths.length > shown.length) {
    lines.push(`  …and ${group.paths.length - shown.length} more`);
  }
  lines.push('Stable ≥6h, no active reservation.');
  lines.push('Land as-is commits verbatim. Keep dirty snoozes this family 24h.');
  lines.push('', `_Ref: ${group.ref}_`);
  return lines.join('\n');
}

// ---- Deps (daily-recon's DailyReconDeps DI pattern) ----

/**
 * Deliberately narrower than notify.ts's own (unexported) NotifyOpts —
 * referencing those directly via `typeof notifyUser` in this EXPORTED
 * interface would make tsc's declaration emit fail ("has or is using private
 * name"), since neither type is exported from notify.ts and this module does
 * not own that file. The real `notifyUser` is structurally assignable to this
 * narrower shape (worker-edit-audit's documented workaround).
 */
export interface OrphanNotifyOpts {
  dedupKey?: string;
  dedupWindowMs?: number;
  severity?: 'info' | 'warn' | 'error';
  escalate?: boolean;
  breaker?: boolean;
}

export type OrphanNotifyFn = (subject: string, body: string, opts?: OrphanNotifyOpts) => Promise<unknown>;

export interface SnapshotDeps {
  gitRunner?: GitRunner;
  statFn?: (absPath: string) => Promise<{ mtimeMs: number; size: number }>;
}

export interface OrphanWatchDeps {
  now?: number;
  gitRunner?: GitRunner;
  readActiveFn?: () => Promise<Array<{ paths: string[]; session: string }>>;
  getActiveLocksFn?: () => Promise<Array<{ resource: string }>>;
  repoRootFn?: () => Promise<string>;
  /** WP-13: replaces the whole repo set (two-root tests). Wins over `repoRootFn`. */
  repoSetFn?: () => Promise<RepoEntry[]>;
  notifyFn?: OrphanNotifyFn;
  /** Defaults to worker-edit-audit's snapshotTree. */
  snapshotFn?: (repoRoot: string, opts?: SnapshotDeps) => Promise<TreeSnapshot>;
  readStoreFn?: () => Promise<OrphanWatchStore>;
  writeStoreFn?: (store: OrphanWatchStore) => Promise<void>;
  /** Defaults to the real transcript scan (§1.8). */
  scanTranscriptsFn?: (repoRoot: string, paths: string[]) => Promise<ScanTranscriptsResult>;
  /** WP-F (§4.9) — defaults to observations.ts's readLiveOwners. A live-owned
   *  candidate is not orphaned; a throw drops every candidate this run. */
  readLiveOwnersFn?: typeof readLiveOwners;
}

export type OrphanLandDeps = OrphanWatchDeps;

/** True when any tree-churn holder is live: a git-workflow/public-sync
 *  exclusive lock, the @build gate, or any catchup tick HELD BY A FOREIGN
 *  PROCESS. daily-recon's hasGuardLock block, verbatim in shape (the
 *  clobber-sentinel idiom).
 *
 *  A `catchup`/`catchup:*` row whose pid is THIS process is the caller's own
 *  tick lock, not a foreign holder — every pa-host job invoked in-process
 *  from `runDueJobs` inside `pa catchup`'s lock region always saw that same
 *  lock and self-skipped forever (daily-recon's ledger: 6 days, zero real
 *  runs). `selfPid` defaults to `process.pid` and is a parameter so tests
 *  never depend on the real one. git-workflow/git-public-workflow/@build
 *  rows are unaffected — those are always genuinely foreign holders on this
 *  path and must still stand the job down regardless of pid. */
export async function hasTreeChurnLock(
  getActiveLocksFn: () => Promise<Array<{ resource: string; pid?: number }>>,
  selfPid: number = process.pid,
): Promise<boolean> {
  const locks = await getActiveLocksFn();
  const held = new Set(locks.map((l) => l.resource));
  // WP-13: either repo's git-workflow key (F, or `@profile`) counts as a live churn holder.
  if (
    anyRepoLockHeld(held, 'git-workflow') ||
    anyRepoLockHeld(held, 'git-public-workflow') ||
    held.has(BUILD_LOCK_RESOURCE)
  ) {
    return true;
  }
  return locks.some((l) => (l.resource === 'catchup' || l.resource.startsWith('catchup:')) && l.pid !== selfPid);
}

/** Narrow lock check for the land guard:
 *  only the git-workflow exclusive lock held by another process blocks. */
async function hasGitWorkflowLock(getActiveLocksFn: () => Promise<Array<{ resource: string }>>): Promise<boolean> {
  const locks = await getActiveLocksFn();
  return anyRepoLockHeld(new Set(locks.map((l) => l.resource)), 'git-workflow');
}

// ---- Detection + ladder ----

function refId(): string {
  return `s-${randomBytes(6).toString('hex')}`;
}

/**
 * One disposition pass (§1.9). Flow: lock stand-down → snapshot → age filter
 * (mtimeMs===0 excluded, counted) → reservation paths out (lane 1, silent) →
 * transcript scan + attributePath → group by gid → per gid ≤ GROUP_CAP:
 * alive-owner defer / lane-3 alert at ALERT_AFTER_MS (lane 2 retired) →
 * prune. Never commits anything on this cadence.
 */
export async function runOrphanEditWatch(deps: OrphanWatchDeps = {}): Promise<MaintenanceJobResult> {
  const now = deps.now ?? Date.now();
  const gitRunnerDep = deps.gitRunner ?? defaultGitRunner;
  const readActiveDep = deps.readActiveFn ?? readActive;
  const getActiveLocksDep = deps.getActiveLocksFn ?? (() => blackboard.getActiveLocks());
  const notifyDep = deps.notifyFn ?? notifyUser;
  const snapshotDep = deps.snapshotFn ?? snapshotTree;
  const readStoreDep = deps.readStoreFn ?? readOrphanStore;
  const writeStoreDep = deps.writeStoreFn ?? writeOrphanStore;
  const scanTranscriptsDep = deps.scanTranscriptsFn ?? scanTranscriptsForPaths;
  const readLiveOwnersDep = deps.readLiveOwnersFn ?? readLiveOwners;

  const skipped = { lockHeld: 0, budget: 0 };

  // 1. Lock stand-down (daily-recon's skip idiom): the holders below churn
  // the tree themselves — a pass mid-churn would mislabel their paths.
  if (await hasTreeChurnLock(getActiveLocksDep)) {
    log('info', 'orphan-watch', 'skipped: a git-workflow/@build/catchup holder is live');
    skipped.lockHeld++;
    return { touched: 0, detail: { groups: 0, deferredAlive: 0, alerted: 0, skipped, overflow: 0 } };
  }

  // 2. Snapshot + age gate.
  // WP-13: one snapshot per repo of the set, merged; P paths carry the
  // `profile::` qualifier (single mode: the one snapshot, untouched).
  const repos = await resolveRepos(__filename, { repoSetFn: deps.repoSetFn, repoRootFn: deps.repoRootFn });
  const repoSnaps = await Promise.all(repos.map(async (repo) => ({ repo, snap: await snapshotDep(repo.root, { gitRunner: gitRunnerDep }) })));
  const snap = mergeRepoSnapshots(repoSnaps);
  let statFailed = 0;
  const aged = Object.keys(snap.entries).filter((p) => {
    const mtimeMs = snap.entries[p]?.mtimeMs ?? 0;
    if (mtimeMs === 0) {
      statFailed++;
      return false;
    }
    return now - mtimeMs >= ORPHAN_MIN_AGE_MS;
  });

  // Reservation-overlapping paths drop silently (lane 1 — a live claim is a
  // live claim; no liveness check needed).
  const active = await readActiveDep();
  let candidates = aged.filter(
    // Reservations name repo-relative paths, so overlap is judged on the bare path.
    (p) => !active.some((r) => r.paths.some((rp) => pathsOverlap(splitQualifiedPath(p).path, rp))),
  );

  // Live-owner filter (WP-F, §4.9): a path currently owned by a live worker
  // (a recent observed edit, a folded attribution inside the 24h nightly
  // lookback, or a live Codex rollout) is not orphaned — drop it silently,
  // same as the reservation filter above. A throw is fail-safe in the
  // OPPOSITE direction from readLiveOwners' own callers elsewhere: this job
  // would otherwise alert on a path someone is
  // actively editing, so an unreadable liveness signal drops every
  // candidate this run rather than risk that.
  let liveOwned = 0;
  let liveOwnersError = false;
  if (candidates.length > 0) {
    try {
      const liveMap: Map<string, LiveOwner[]> = new Map();
      for (const grp of groupPathsByRepo(repos, candidates)) {
        const part: Map<string, LiveOwner[]> = await readLiveOwnersDep(grp.paths, LIVE_OWNER_LOOKBACK_MS, {
          now,
          includeCodex: true,
          repoRoot: grp.repo.root,
        });
        for (const [p, owners] of part) liveMap.set(qualifyPath(grp.repo.id, p), owners);
      }
      const before = candidates.length;
      candidates = candidates.filter((p) => !liveMap.has(p));
      liveOwned = before - candidates.length;
    } catch (err) {
      log('warn', 'orphan-watch', 'readLiveOwners failed; dropping every candidate this run', {
        error: String(err),
      });
      liveOwned = candidates.length;
      candidates = [];
      liveOwnersError = true;
    }
  }

  // 3. Transcript scan (only when candidates exist — zero cost on a clean
  // tree) + per-candidate attribution.
  let scan: ScanTranscriptsResult | null = null;
  if (candidates.length > 0) {
    const parts: ScanTranscriptsResult[] = [];
    const qualifiedHits: ScanTranscriptsResult['hitsByPath'] = new Map();
    for (const grp of groupPathsByRepo(repos, candidates)) {
      const r = await scanTranscriptsDep(grp.repo.root, grp.paths);
      parts.push(r);
      for (const [p, hits] of r.hitsByPath) qualifiedHits.set(qualifyPath(grp.repo.id, p), hits);
    }
    // Single mode: the one call's result, as returned.
    scan = parts.length === 1 && repos.length === 1
      ? parts[0]
      : { ...parts[0], hitsByPath: qualifiedHits, budgetExhausted: parts.some((r) => r.budgetExhausted) } as ScanTranscriptsResult;
  }
  if (scan?.budgetExhausted) skipped.budget++;
  const attrByPath = new Map<string, Attribution>();
  for (const p of candidates) {
    attrByPath.set(
      p,
      attributePath({
        path: p,
        pathMtimeMs: snap.entries[p]?.mtimeMs ?? 0,
        now,
        activeReservations: active,
        transcriptHits: scan?.hitsByPath.get(p) ?? [],
      }),
    );
  }

  // Prune (§1.2) BEFORE grouping/ladder: a row whose snooze expired +7d ago,
  // or whose paths all went clean, is stale bookkeeping. Running the ladder
  // first would dereference rows prune just deleted (the spec's §1.9 places
  // prune last — that order crashes against its own step-3 upsert; reported).
  const store = await readStoreDep();
  const dirtySet = new Set(Object.keys(snap.entries));
  let pruned = 0;
  for (const [gid, row] of Object.entries(store.groups)) {
    const allClean = row.paths.every((p) => !dirtySet.has(p));
    const pruneByAge = row.snoozedUntil > 0 && row.snoozedUntil + STORE_PRUNE_MS < now;
    if (allClean || pruneByAge) {
      delete store.groups[gid];
      pruned++;
    }
  }

  // Group by gid; store upsert keeps the row's firstSeenAt.
  const pathsByGid = new Map<string, string[]>();
  // A path joins the first store row that tracks it; row-less paths batch
  // into ONE new family per run (keeps gids stable for dedup/escalation).
  const claimed = new Set<string>();
  for (const [gid, row] of Object.entries(store.groups)) {
    const members = row.paths.filter((p) => candidates.includes(p) && !claimed.has(p));
    if (members.length === 0) continue;
    for (const p of members) claimed.add(p);
    pathsByGid.set(gid, members);
  }
  const fresh = candidates.filter((p) => !claimed.has(p));
  if (fresh.length > 0) {
    pathsByGid.set(orphanGid(fresh), fresh);
  }
  for (const [gid, paths] of pathsByGid) {
    if (!store.groups[gid]) {
      store.groups[gid] = {
        paths,
        firstSeenAt: now,
        lastAlertedAt: 0,
        snoozedUntil: 0,
        landedAt: 0,
        landedSha: '',
        alertRef: '',
        agent: null,
      };
    }
  }

  // 4. Per gid, ≤ GROUP_CAP.
  let deferredAlive = 0;
  let alerted = 0;
  let overflow = 0;

  const candidatesList = [...pathsByGid.entries()]
    .map(([gid, paths]) => ({ gid, paths, row: store.groups[gid] }))
    .sort((a, b) => (a.row?.firstSeenAt ?? now) - (b.row?.firstSeenAt ?? now) || (a.gid < b.gid ? -1 : 1));

  for (const cand of candidatesList) {
    if (cand.row.snoozedUntil > now) continue; // snoozed — defer silently
    if (alerted >= GROUP_CAP) {
      overflow++;
      continue;
    }

    const attrs = cand.paths.map((p) => attrByPath.get(p)!);
    // Lane 1: every path owned by an ALIVE owner → defer, no alert, no task.
    if (attrs.length > 0 && attrs.every((a) => a.status === 'owned' && a.alive)) {
      deferredAlive++;
      continue;
    }

    if (now - cand.row.firstSeenAt >= ALERT_AFTER_MS) {
      // Lane 3: the operator alert (last resort).
      const numstat: NumstatByPath = new Map();
      for (const grp of groupPathsByRepo(repos, cand.paths)) {
        const part = await readNumstat(gitRunnerDep, grp.repo.root, grp.paths, repoSnaps.find((x) => x.repo.id === grp.repo.id)!.snap);
        for (const [p, v] of part) numstat.set(qualifyPath(grp.repo.id, p), v);
      }
      const ref = refId();
      const body = buildOrphanBody({ gid: cand.gid, paths: cand.paths, agent: cand.row.agent, ref }, numstat);
      try {
        await notifyDep(`Orphaned working-tree edits unresolved: ${cand.paths.length} path(s)`, body, {
          dedupKey: `orphan-edit:${cand.gid}`,
          severity: 'warn',
        });
      } catch (err) {
        log('warn', 'orphan-watch', 'lane-3 notify failed; skipping its store update', {
          refId: ref,
          gid: cand.gid,
          error: String(err),
        });
        continue;
      }
      alerted++;
      cand.row.lastAlertedAt = now;
      cand.row.alertRef = ref;
      continue;
    }

    continue; // lane 2 retired 2026-11-17: no completion-agent drain exists; the group ages to the lane-3 alert
  }

  if (alerted > 0 || pruned > 0) {
    await writeStoreDep(store);
  }

  return {
    touched: alerted,
    detail: {
      groups: candidatesList.length,
      deferredAlive,
      alerted,
      skipped,
      overflow,
      statFailed,
      liveOwned,
      ...(liveOwnersError ? { liveOwnersError: true } : {}),
    },
  };
}

/** Per-path diff summary for the alert body: `git diff --numstat -- <tracked
 *  paths>` (cosmetic — a failed numstat degrades to absent entries, never a
 *  throw), plus snapshot sizes for untracked paths. */
async function readNumstat(
  gitRunner: GitRunner,
  repoRoot: string,
  paths: string[],
  snap: TreeSnapshot,
): Promise<NumstatByPath> {
  const out: NumstatByPath = new Map();
  for (const p of paths) {
    if (snap.entries[p]?.xy === '??') {
      const size = snap.entries[p]?.size ?? -1;
      out.set(p, { added: null, removed: null, bytes: size >= 0 ? size : undefined });
    }
  }
  const tracked = paths.filter((p) => snap.entries[p]?.xy !== '??');
  if (tracked.length === 0) return out;
  const res = await gitRunner(repoRoot, ['diff', '--numstat', '--', ...tracked]);
  if (res.code !== 0) return out;
  for (const line of res.stdout.toString('utf8').split('\n')) {
    if (!line.trim()) continue;
    const m = /^(\d+|-)\t(\d+|-)\t(.+)$/.exec(line);
    if (!m) continue;
    out.set(m[3], {
      added: m[1] === '-' ? null : Number(m[1]),
      removed: m[2] === '-' ? null : Number(m[2]),
    });
  }
  return out;
}

// ---- Disposition (land / keep / diff) ----

export type OrphanAction = 'land' | 'keep' | 'diff';

/**
 * A refusal is an Error whose message is a stable token the CLI maps to
 * exit 1 + stderr: 'unknown-gid' | 'reserved:<session>' | 'lock-held' | 'clean'.
 */
export async function landOrphanGroup(
  action: OrphanAction,
  gid: string,
  deps: OrphanLandDeps = {},
): Promise<{ ok: true; sha?: string; skipped: string[] }> {
  const now = deps.now ?? Date.now();
  const gitRunnerDep = deps.gitRunner ?? defaultGitRunner;
  const readActiveDep = deps.readActiveFn ?? readActive;
  const getActiveLocksDep = deps.getActiveLocksFn ?? (() => blackboard.getActiveLocks());
  const notifyDep = deps.notifyFn ?? notifyUser;
  const snapshotDep = deps.snapshotFn ?? snapshotTree;
  const readStoreDep = deps.readStoreFn ?? readOrphanStore;
  const writeStoreDep = deps.writeStoreFn ?? writeOrphanStore;

  const store = await readStoreDep();
  const row = store.groups[gid];
  if (!row) {
    throw new Error('unknown-gid');
  }

  if (action === 'keep') {
    row.snoozedUntil = now + SNOOZE_MS;
    await writeStoreDep(store);
    log('info', 'orphan-watch', 'orphan group snoozed 24h (operator keep-dirty)', { gid });
    return { ok: true, skipped: [] };
  }

  if (action === 'diff') {
    // WP-13: one diff per repo the group's paths live in (single mode: exactly one).
    const repos = await resolveRepos(__filename, { repoSetFn: deps.repoSetFn, repoRootFn: deps.repoRootFn });
    const multi = repos.length > 1;
    let body = '';
    for (const grp of groupPathsByRepo(repos, row.paths)) {
      const repoRoot = grp.repo.root;
      const diffRes = await gitRunnerDep(repoRoot, ['diff', 'HEAD', '--', ...grp.paths]);
      if (diffRes.code !== 0) {
        throw new Error(`git diff failed (exit ${diffRes.code}): ${diffRes.stderr.toString('utf8').trim()}`);
      }
      if (multi) body += `\n# ${grp.repo.id} repo\n`;
      body += diffRes.stdout.toString('utf8');
      // Untracked paths never appear in `git diff HEAD` — note them explicitly.
      const snap = await snapshotDep(repoRoot, { gitRunner: gitRunnerDep });
      for (const p of grp.paths) {
        if (snap.entries[p]?.xy === '??') {
          const size = snap.entries[p]?.size ?? -1;
          body += `\n${p} — new file, ${size >= 0 ? `${size} bytes` : 'size unknown'}\n`;
        }
      }
    }
    if (body.length > DIFF_MAX_CHARS) {
      body =
        body.slice(0, DIFF_MAX_CHARS) +
        `\n…truncated at ${DIFF_MAX_CHARS} chars — run \`git diff HEAD -- ${row.paths.map((p) => splitQualifiedPath(p).path).join(' ')}\` for the full patch`;
    }
    const ref = refId();
    await notifyDep(`Orphaned edits diff: ${gid}`, body.length > 0 ? body : '(no diff)', {
      dedupKey: `orphan-edit-diff:${gid}`,
      severity: 'info',
      escalate: false,
    });
    return { ok: true, skipped: [] };
  }

  // action === 'land' — the only tree-mutating path. Every guard re-runs at
  // press time (a leftover claim by the retired agent session still
  // refuses an early land press — a live claim is a live claim).
  const active = await readActiveDep();
  const covering = active.find((r) => r.paths.some((rp) => row.paths.some((p) => pathsOverlap(splitQualifiedPath(p).path, rp))));
  if (covering) {
    throw new Error(`reserved:${covering.session}`);
  }
  if (await hasGitWorkflowLock(getActiveLocksDep)) {
    throw new Error('lock-held');
  }

  // WP-13: one commit per repo, each carrying only that repo's paths (never crossing).
  const repos = await resolveRepos(__filename, { repoSetFn: deps.repoSetFn, repoRootFn: deps.repoRootFn });
  const multi = repos.length > 1;
  const skipped: string[] = [];
  const shas: string[] = [];
  let landedAny = false;
  for (const grp of groupPathsByRepo(repos, row.paths)) {
    const repoRoot = grp.repo.root;
    const snap = await snapshotDep(repoRoot, { gitRunner: gitRunnerDep });
    const stillDirty = grp.paths.filter((p) => snap.entries[p] !== undefined);
    skipped.push(...grp.paths.filter((p) => snap.entries[p] === undefined).map((p) => qualifyPath(grp.repo.id, p)));
    if (stillDirty.length === 0) continue;

    const untracked = stillDirty.filter((p) => snap.entries[p]?.xy === '??');
    if (untracked.length > 0) {
      // Pathspec commit does not auto-stage untracked paths — add them first.
      const addRes = await gitRunnerDep(repoRoot, ['add', '--', ...untracked]);
      if (addRes.code !== 0) {
        throw new Error(`git add failed (exit ${addRes.code}): ${addRes.stderr.toString('utf8').trim()}`);
      }
    }

    const message =
      `chore: land orphaned working-tree edits (${gid})\n\n` +
      stillDirty.join('\n') +
      `\n\nThese edits sat uncommitted with no active reservation and no live owner\n` +
      `(stable >=6h); landed verbatim from the orphan-edit alert for preservation.\n\n` +
      `Co-Authored-By: Claude Code <noreply@anthropic.com>\n`;
    const commitRes = await gitRunnerDep(repoRoot, ['commit', '-m', message, '--', ...grp.paths]);
    if (commitRes.code !== 0) {
      throw new Error(`git commit failed (exit ${commitRes.code}): ${commitRes.stderr.toString('utf8').trim()}`);
    }

    const verify = await gitRunnerDep(repoRoot, ['status', '--porcelain', '--', ...grp.paths]);
    if (verify.code !== 0 || verify.stdout.toString('utf8').trim() !== '') {
      throw new Error(
        `post-commit verify failed: paths still dirty after land: ${verify.stdout.toString('utf8').trim()}`,
      );
    }
    const shaRes = await gitRunnerDep(repoRoot, ['rev-parse', '--short', 'HEAD']);
    const repoSha = shaRes.code === 0 ? shaRes.stdout.toString('utf8').trim() : '';
    shas.push(multi ? `${grp.repo.id}:${repoSha}` : repoSha);
    landedAny = true;
  }
  if (!landedAny) {
    throw new Error('clean');
  }
  const sha = shas.join(' ');

  row.landedAt = now;
  row.landedSha = sha;
  await writeStoreDep(store);

  const ref = refId();
  const skippedLine = skipped.length > 0 ? `\nSkipped (already clean): ${skipped.join(', ')}` : '';
  try {
    await notifyDep(`Orphaned edits landed: ${gid}`, `Landed at \`${sha}\`.${skippedLine}\n\n_Ref: ${ref}_`, {
      dedupKey: `orphan-edit-outcome:${gid}`,
      severity: 'info',
      escalate: false,
    });
  } catch (err) {
    log('warn', 'orphan-watch', 'land outcome notify failed (the land itself succeeded)', {
      refId: ref,
      gid,
      error: String(err),
    });
  }

  return { ok: true, sha, skipped };
}
