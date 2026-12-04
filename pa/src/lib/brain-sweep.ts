/**
 * brain-sweep — the deterministic update-brain pre-update snapshot (AI-214,
 * 2026-09-08; closes AI-189's REMAINDER PENDING clause by moving per-owner
 * grouping from the skill's LLM-executed prose into pa code — the incident
 * proved prose execution unreliable).
 *
 * Managed set: dirty paths equal to `CLAUDE.md` or `BACKLOG.md`, or under
 * `inventory/` or `backlog/open-` (exact + prefix-with-boundary —
 * `backlog/open.md` and `backlog/opener.md` never match;
 * `backlog/programs-*`/`completed-*` stay unmanaged, deliberate scope).
 * BACKLOG.md joined 2026-09-12 as the sole-writer safety net for legacy
 * hand-edits (backlog-fragments drain spec, D5 layer 3); section files
 * joined 2026-09-18 as the sole-writer safety net's new surface (AI-316).
 *
 * Semantics (C3 — the behavior change): attributed managed paths are
 * committed per owner group; UNATTRIBUTED managed paths are DEFERRED and
 * alerted, NEVER committed (the live skill's old commit-the-unattributed
 * prose with `--allow-empty` was exactly the silent-empty-commit path of the
 * incident). Held reasons, in order: an active reservation whose session is
 * not 'update-brain' overlapping the path (`reservation-held:<session>`),
 * then mtime age < RECENT_MS (`recently-edited`), then — only when
 * `--skill-held-lock` was NOT passed (C6/C7) — every still-committable path
 * becomes `lock-held` while any tree-churn holder is live (the update-brain
 * skill's own `pa run` holds the git-workflow lock, so the skill path passes
 * the flag; a standalone invocation without it self-refuses every commit).
 *
 * Git failure ⇒ throw (the CLI exits 1; the skill aborts with its ⚠️
 * message). CommonJS module — __filename, never the ESM meta-url form.
 */
import { createHash, randomBytes } from 'crypto';
import { readFile } from 'fs/promises';
import { join } from 'path';
import { defaultGitRunner, type GitRunner } from './tree-drift.js';
import { qualifyPath, resolveRepos, type RepoEntry } from './git-repo-set.js';
import { pathsOverlap, readActive } from './reservations.js';
import { blackboard } from '../blackboard.js';
import { readOrphanLedger, type OrphanLedgerRecord, type ReadOrphanLedgerOptions } from './orphan-ledger.js';
import { loadTopicOwnershipRegistry, resolveOwnerForPath, type TopicOwnershipRegistry } from './topic-ownership.js';
import { toIST } from '../ist.js';
import { log } from './log.js';
import { snapshotTree, type TreeSnapshot } from './worker-edit-audit.js';
import { hasTreeChurnLock, type OrphanNotifyFn } from './orphan-watch.js';
import { readLiveOwners, type LiveOwner } from './observations.js';
import { notifyUser } from './notify.js';
import { writeJsonAtomic } from './atomic-write.js';
import { paHome } from '../paths.js';

/** brain-sweep's "recently-edited" window (the AI-214 spec §1.1). */
export const RECENT_MS = 15 * 60 * 1000;

/** A managed path is CLAUDE.md or BACKLOG.md itself, or anything under
 *  inventory/ or matching the backlog/open- prefix — segment boundary rule,
 *  never a bare string prefix (`inventory-x/y`, `docs/BACKLOG.md` and
 *  `backlog/opener.md` never match; `backlog/programs-*`/`completed-*` stay
 *  unmanaged, deliberate scope). */
export function isManagedBrainPath(p: string): boolean {
  return (
    p === 'CLAUDE.md' ||
    p === 'BACKLOG.md' ||
    p.startsWith('inventory/') ||
    p.startsWith('backlog/open-')
  );
}

export interface DeferredPath {
  path: string;
  reason: string; // 'unattributed' | 'untracked' | 'reservation-held:<session>' | 'recently-edited' | 'live-owner:<label>' | 'lock-held'
}

export interface CommittedGroup {
  label: string;
  paths: string[];
}

export interface BrainSweepResult {
  committed: CommittedGroup[];
  deferred: DeferredPath[];
  alertSent: boolean;
  refId: string;
}

export interface BrainSweepDeps {
  now?: number;
  gitRunner?: GitRunner;
  readActiveFn?: () => Promise<Array<{ paths: string[]; session: string }>>;
  getActiveLocksFn?: () => Promise<Array<{ resource: string }>>;
  repoRootFn?: () => Promise<string>;
  /** WP-A SET completion: replaces the whole repo set (two-root tests). Wins
   *  over `repoRootFn` — same precedence as end-of-day-commit's seams. */
  repoSetFn?: () => Promise<RepoEntry[]>;
  notifyFn?: OrphanNotifyFn;
  readLedgerFn?: (opts?: ReadOrphanLedgerOptions) => Promise<OrphanLedgerRecord[]>;
  loadRegistryFn?: () => Promise<TopicOwnershipRegistry>;
  snapshotFn?: (repoRoot: string, opts?: { gitRunner?: GitRunner }) => Promise<TreeSnapshot>;
  /** C7 — the update-brain skill's own `pa run` holds the git-workflow
   *  exclusive lock; the skill path MUST pass this so the sweep does not
   *  self-refuse. Standalone invocations omit it (C6 applies). */
  skillHeldLock?: boolean;
  /** Session label the "not-self" reservation check exempts (default
   *  'update-brain'). Lets a differently-named sweep caller (e.g.
   *  end-of-day-commit) exempt its own reservation instead. */
  selfSession?: string;
  /** Default true. false suppresses the deferral alert send while still
   *  updating sweep-deferrals.json and returning the deferral list. */
  alert?: boolean;
  /** Default 'brain' (today's isManagedBrainPath set). 'tracked' = every
   *  snapshot entry EXCEPT the brain-managed set — the end-of-day job's
   *  scope; the two committers never touch the same path. The value also
   *  stamps this run's sweep-deferrals.json writes (C4). */
  scope?: 'brain' | 'tracked';
  /** When set: a path with a live owner inside this window defers as
   *  'live-owner:<label>'. One readLiveOwners(paths, windowMs, { includeCodex:
   *  true }) call per run, over the pre-attribution candidate list. */
  liveOwnerWindowMs?: number;
  /** When set: a still-unattributed path (reason class 'unattributed', or
   *  'untracked' for ?? entries) whose sweep-deferrals.json count has reached
   *  this many consecutive nightly deferrals COMMITS under that label. The
   *  count is read from the store as of run start, BEFORE this run's write.
   *  Omitting it keeps today's never-commit behavior (update-brain, C3). */
  unattributedCommitAfter?: number;
  /** Commit subject. Default: the current `update-brain: pre-update snapshot
   *  ${istDate} — ${label}` (update-brain byte-unchanged). */
  commitMessageFn?: (a: { istDate: string; label: string }) => string;
  /** Injected readLiveOwners (lib/observations.js) — test seam for the
   *  live-owner deferral reason. */
  readLiveOwnersFn?: typeof readLiveOwners;
}

function refId(): string {
  return `s-${randomBytes(6).toString('hex')}`;
}

function istDateOf(nowMs: number): string {
  const ist = toIST(new Date(nowMs));
  const pad = (n: number): string => String(n).padStart(2, '0');
  return `${ist.getUTCFullYear()}-${pad(ist.getUTCMonth() + 1)}-${pad(ist.getUTCDate())}`;
}

/** The class of a deferral reason — the part before an optional `:<detail>`
 *  suffix (`reservation-held:other-session` → `reservation-held`). Shared by
 *  the dedup key and the sweep-deferrals.json escalation counter (C15). */
function reasonClass(reason: string): string {
  return reason.split(':')[0];
}

/** `brain-sweep-deferred:<sorted unique reason classes joined '+'>` — stable
 *  across different path sets of the SAME reason-class combination (C15's
 *  "reason class", not the raw per-session reason string; no PIDs/counts/ids). */
export function brainSweepDeferralDedupKey(deferred: DeferredPath[]): string {
  const classes = [...new Set(deferred.map((d) => reasonClass(d.reason)))].sort();
  return `brain-sweep-deferred:${classes.join('+')}`;
}

/** ~/.pa/sweep-deferrals.json — per-path CONSECUTIVE deferral counter, keyed
 *  by reason class; a class change resets the count, a same-local-date rerun
 *  does not increment it, and any path not deferred THIS run is dropped. */
export function sweepDeferralsPath(): string {
  return join(paHome(), 'sweep-deferrals.json');
}

export interface SweepDeferralEntry {
  count: number;
  firstAt: string;
  lastAt: string;
  reason: string;
  /** C4 — which committer owns this counter row. 'brain' = update-brain's
   *  managed set; 'tracked' = the end-of-day job's everything-else set.
   *  Absent reads as 'brain': update-brain is the only historical writer
   *  and only ever wrote brain-managed paths. */
  scope?: 'brain' | 'tracked';
}

export type SweepDeferralsStore = Record<string, SweepDeferralEntry>;

async function readSweepDeferrals(): Promise<SweepDeferralsStore> {
  let raw: string;
  try {
    raw = await readFile(sweepDeferralsPath(), 'utf8');
  } catch {
    return {};
  }
  try {
    const parsed = JSON.parse(raw) as unknown;
    if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
      return parsed as SweepDeferralsStore;
    }
  } catch {
    // fall through to the warn below
  }
  log('warn', 'brain-sweep', 'sweep-deferrals.json corrupt or unreadable; treating as empty', {
    path: sweepDeferralsPath(),
  });
  return {};
}

/** Pure: computes the next sweep-deferrals.json content from the prior store
 *  and this run's final deferral list. A path absent from `deferred` (clean,
 *  committed, or no longer managed) is dropped — the counter measures
 *  CONSECUTIVE deferrals only. */
export function nextSweepDeferrals(
  prior: SweepDeferralsStore,
  deferred: DeferredPath[],
  now: number,
  /** Scope of THIS run. A prior entry whose effective scope (entry.scope ??
   *  'brain') DIFFERS is preserved verbatim — another committer owns it and
   *  this run never evaluated it. Same-scope entries follow today's rule
   *  exactly: kept only when re-deferred this run (the counter measures
   *  CONSECUTIVE deferrals; a same-scope path that went clean drops, as it
   *  does today). Default 'brain' keeps every landed caller byte-identical. */
  scope: 'brain' | 'tracked' = 'brain',
): SweepDeferralsStore {
  const nowIso = new Date(now).toISOString();
  const nowIstDate = istDateOf(now);
  const next: SweepDeferralsStore = {};
  for (const d of deferred) {
    const cls = reasonClass(d.reason);
    const existing = prior[d.path];
    if (!existing || existing.reason !== cls) {
      next[d.path] = { count: 1, firstAt: nowIso, lastAt: nowIso, reason: cls, scope };
      continue;
    }
    const existingIstDate = istDateOf(Date.parse(existing.lastAt));
    const count = existingIstDate === nowIstDate ? existing.count : existing.count + 1;
    next[d.path] = { count, firstAt: existing.firstAt, lastAt: nowIso, reason: cls, scope };
  }
  // C4 — cross-scope entries were never evaluated by THIS run's committer:
  // preserve them verbatim (a same-scope clean/committed path drops, as it
  // does today).
  for (const path of Object.keys(prior)) {
    if (path in next) continue;
    if ((prior[path].scope ?? 'brain') !== scope) next[path] = prior[path];
  }
  return next;
}

async function applySweepDeferrals(
  deferred: DeferredPath[],
  now: number,
  opts?: { prior?: SweepDeferralsStore; scope?: 'brain' | 'tracked' },
): Promise<SweepDeferralsStore> {
  const prior = opts?.prior ?? (await readSweepDeferrals());
  const next = nextSweepDeferrals(prior, deferred, now, opts?.scope ?? 'brain');
  if (JSON.stringify(next) !== JSON.stringify(prior)) {
    // Best-effort, like the alert below: the counter only grades the alert's
    // severity, so a failed write (locked/unwritable file) must never abort
    // the sweep — its commits have already landed by the time this runs.
    try {
      await writeJsonAtomic(sweepDeferralsPath(), next);
    } catch (err) {
      log('warn', 'brain-sweep', 'sweep-deferrals.json write failed; counter not advanced this run', {
        path: sweepDeferralsPath(),
        error: String(err),
      });
    }
  }
  return next;
}

export function buildBrainSweepAlertBody(deferred: DeferredPath[], ref: string): string {
  const lines = deferred.map((d) => `${d.path} — ${d.reason}`);
  lines.push(
    '',
    'Unattributed paths are never auto-committed; the nightly orphan-edit watch alerts on paths still unresolved after ~48h; it no longer dispatches a completion agent.',
    '',
    `_Ref: ${ref}_`,
  );
  return lines.join('\n');
}

/**
 * One sweep pass. Returns the JSON object the skill formats into its Telegram
 * report. Throws on git failure — the caller (skill) aborts.
 */
export async function runBrainSweep(deps: BrainSweepDeps = {}): Promise<BrainSweepResult> {
  const now = deps.now ?? Date.now();
  const gitRunnerDep = deps.gitRunner ?? defaultGitRunner;
  const readActiveDep = deps.readActiveFn ?? readActive;
  const getActiveLocksDep = deps.getActiveLocksFn ?? (() => blackboard.getActiveLocks());
  const notifyDep = deps.notifyFn ?? notifyUser;
  const readLedgerDep = deps.readLedgerFn ?? readOrphanLedger;
  const loadRegistryDep = deps.loadRegistryFn ?? loadTopicOwnershipRegistry;
  const snapshotDep = deps.snapshotFn ?? snapshotTree;
  const readLiveOwnersDep = deps.readLiveOwnersFn ?? readLiveOwners;

  // WP-A SET completion: iterate the repo set — framework first, profile
  // second in two-root mode — one snapshot/classification/commit pass per
  // repo (the end-of-day-commit WP-13 shape, lib/git-repo-set.ts). The
  // repoRootFn seam keeps its legacy meaning (a one-entry framework set);
  // repoSetFn replaces the whole set and wins over it. Single mode = one
  // pass with today's exact calls, ordering and result shape.
  const repos = await resolveRepos(__filename, { repoSetFn: deps.repoSetFn, repoRootFn: deps.repoRootFn });
  const multi = repos.length > 1;
  const ref = refId();
  const scope = deps.scope ?? 'brain';
  const selfSession = deps.selfSession ?? 'update-brain';
  // One store read per run (item 3): read at run start when the 3-night rule
  // is armed, then reused as applySweepDeferrals' prior — no double-read race.
  const runStartStore =
    deps.unattributedCommitAfter !== undefined ? await readSweepDeferrals() : undefined;

  // Shared one-per-run reads, LAZY: today's every-path-clean early return
  // performs none of them (not even readActive) and must keep that shape,
  // so they materialize only when a repo actually has managed paths.
  let active: Array<{ paths: string[]; session: string }> | undefined;
  const getActive = async (): Promise<Array<{ paths: string[]; session: string }>> =>
    (active ??= await readActiveDep());
  let lockGateActive: boolean | undefined;
  const getLockGateActive = async (): Promise<boolean> =>
    (lockGateActive ??= !deps.skillHeldLock && (await hasTreeChurnLock(getActiveLocksDep)));
  let ledger: OrphanLedgerRecord[] | undefined;
  const getLedger = async (): Promise<OrphanLedgerRecord[]> => {
    if (ledger === undefined) {
      const ledgerRaw = await readLedgerDep({ kinds: ['dispatch-close'] });
      ledger = ledgerRaw.filter((rec) => (rec.kind ?? 'dispatch-close') === 'dispatch-close');
    }
    return ledger;
  };
  let registry: TopicOwnershipRegistry | undefined;
  const getRegistry = async (): Promise<TopicOwnershipRegistry> => (registry ??= await loadRegistryDep());

  const committed: CommittedGroup[] = [];
  const deferred: DeferredPath[] = [];
  let sawManaged = false;

  for (const repo of repos) {
    const repoRoot = repo.root;
    // Merged cross-repo structures (results, labels, the deferral store)
    // qualify P paths as `profile::<path>` so the two namespaces never
    // collide (lib/git-repo-set.ts). F paths stay bare, so single mode is
    // byte-identical to today; the git operations themselves always use the
    // repo-relative bare paths.
    const keyOf = (p: string): string => (multi && repo.id === 'profile' ? qualifyPath('profile', p) : p);

    const snap = await snapshotDep(repoRoot, { gitRunner: gitRunnerDep });

    // Scope selection (C6): 'tracked' = every snapshot entry EXCEPT the
    // brain-managed set; 'brain' (default) = today's filter exactly.
    const managed = Object.keys(snap.entries).filter((p) =>
      scope === 'tracked' ? !isManagedBrainPath(p) : isManagedBrainPath(p),
    );
    if (managed.length === 0) continue;
    sawManaged = true;

    const committable: string[] = [];
    for (const p of managed) {
      const covering = (await getActive()).find((r) => r.paths.some((rp) => pathsOverlap(p, rp)));
      if (covering && covering.session !== selfSession) {
        deferred.push({ path: keyOf(p), reason: `reservation-held:${covering.session}` });
        continue;
      }
      const mtimeMs = snap.entries[p]?.mtimeMs ?? 0;
      if (mtimeMs !== 0 && now - mtimeMs < RECENT_MS) {
        deferred.push({ path: keyOf(p), reason: 'recently-edited' });
        continue;
      }
      committable.push(p);
    }

    // Live-owner gate (only when armed): ONE readLiveOwners call per repo,
    // over that repo's remaining candidate list, scoped to THIS repo (the
    // explicit repoRoot opt) so the other repo's same-named bare paths cannot
    // attribute across roots. A throw defers ALL candidates as
    // 'live-owner:unreadable' — fail toward not-committing.
    if (deps.liveOwnerWindowMs !== undefined) {
      let liveMap: Map<string, LiveOwner[]> | null = null;
      try {
        liveMap = await readLiveOwnersDep(committable, deps.liveOwnerWindowMs, { includeCodex: true, repoRoot });
      } catch (err) {
        log('warn', 'brain-sweep', 'readLiveOwners failed; deferring every candidate as live-owner:unreadable', {
          refId: ref,
          error: String(err),
        });
      }
      const still: string[] = [];
      for (const p of committable) {
        const owners = liveMap?.get(p);
        if (!owners || owners.length === 0) {
          if (liveMap === null) deferred.push({ path: keyOf(p), reason: 'live-owner:unreadable' });
          else still.push(p);
          continue;
        }
        // Newest live owner wins (readLiveOwners sorts newest-first); label
        // truncated to 60 chars.
        const label = owners[0].owner.session.slice(0, 60);
        deferred.push({ path: keyOf(p), reason: `live-owner:${label}` });
      }
      committable.length = 0;
      committable.push(...still);
    }

    let labelByPath: Map<string, string>;
    if (await getLockGateActive()) {
      // C6/C7: standalone sweep with a tree-churn holder live — every
      // still-committable path defers as lock-held; nothing is committed.
      labelByPath = new Map();
      for (const p of committable) deferred.push({ path: keyOf(p), reason: 'lock-held' });
    } else {
      // Attribution: orphan ledger first (newest record per path wins — the
      // ledger reads newest-LAST, so later assignment overwrites), a record
      // with neither owner field being as good as no record; then the
      // topic-ownership registry; still-unmatched = unattributed (DEFERRED).
      // Only 'dispatch-close' records authorize a commit label (C1) — an
      // 'attribution' record is awareness, never a committer. The options
      // filter narrows the real reader; the in-code filter also covers an
      // injected test double that ignores its arguments.
      const ledgerRecs = await getLedger();
      const recByPath = new Map<string, OrphanLedgerRecord>();
      for (const rec of ledgerRecs) {
        for (const p of rec.paths) recByPath.set(p, rec);
      }
      const registryMap = await getRegistry();
      labelByPath = new Map();
      for (const p of committable) {
        const rec = recByPath.get(p);
        if (rec && rec.owner_session) {
          labelByPath.set(p, rec.owner_session);
          continue;
        }
        if (rec && rec.owner_topic) {
          labelByPath.set(p, `topic ${rec.owner_topic}`);
          continue;
        }
        const regOwner = resolveOwnerForPath(registryMap, p);
        if (regOwner) {
          labelByPath.set(p, `topic ${regOwner}`);
          continue;
        }
        // No attribution: untracked (porcelain `??`) entries carry reason class
        // 'untracked', tracked ones 'unattributed' (C15). The 3-night rule is
        // OPT-IN (update-brain never passes it): a run-start store count of the
        // SAME reason class and SAME scope at/above the threshold COMMITS under
        // that class label; otherwise it defers as today. P paths look their
        // count up under the qualified key so the namespaces never collide.
        const cls = (snap.entries[p]?.xy ?? '').startsWith('??') ? 'untracked' : 'unattributed';
        const start = runStartStore?.[keyOf(p)];
        if (
          deps.unattributedCommitAfter !== undefined &&
          start !== undefined &&
          start.reason === cls &&
          (start.scope ?? 'brain') === scope &&
          start.count >= deps.unattributedCommitAfter
        ) {
          labelByPath.set(p, cls);
          continue;
        }
        deferred.push({ path: keyOf(p), reason: cls });
      }
    }

    // Per-owner groups, sorted by label; paths sorted for a deterministic diff.
    const groups = new Map<string, string[]>();
    for (const [p, label] of labelByPath) {
      const g = groups.get(label);
      if (g) g.push(p);
      else groups.set(label, [p]);
    }
    const sortedLabels = [...groups.keys()].sort((a, b) => (a < b ? -1 : 1));

    for (const label of sortedLabels) {
      const paths = (groups.get(label) ?? []).sort();
      // A group with nothing left to commit is simply not committed (C3 —
      // never --allow-empty).
      const status = await gitRunnerDep(repoRoot, ['status', '--porcelain', '--', ...paths]);
      if (status.code !== 0) {
        throw new Error(`git status failed (exit ${status.code}): ${status.stderr.toString('utf8').trim()}`);
      }
      if (status.stdout.toString('utf8').trim() === '') continue;

      const add = await gitRunnerDep(repoRoot, ['add', '--', ...paths]);
      if (add.code !== 0) {
        throw new Error(`git add failed (exit ${add.code}): ${add.stderr.toString('utf8').trim()}`);
      }
      const message =
        deps.commitMessageFn?.({ istDate: istDateOf(now), label }) ??
        `update-brain: pre-update snapshot ${istDateOf(now)} — ${label}`;
      const commit = await gitRunnerDep(repoRoot, ['commit', '-m', message, '--', ...paths]);
      if (commit.code !== 0) {
        throw new Error(`git commit failed (exit ${commit.code}): ${commit.stderr.toString('utf8').trim()}`);
      }
      committed.push({ label, paths: paths.map(keyOf) });
    }
  }

  if (!sawManaged) {
    // Every previously-tracked path is no longer deferred this run (clean or
    // unmanaged) — the counter must not survive a clean night (C15). The
    // write is scope-stamped: a tracked clean night resets tracked counters
    // while preserving brain ones (C4).
    await applySweepDeferrals([], now, { scope });
    return { committed, deferred, alertSent: false, refId: ref };
  }

  // Updated on EVERY run, after the deferral list is final, before the alert
  // (C15) — even when nothing deferred, so a path that stops deferring drops
  // out of the counter immediately. ONE write per run for the whole set (the
  // per-repo passes above only append to `deferred`), so F and P counters
  // never overwrite each other mid-run.
  const deferralsStore = await applySweepDeferrals(deferred, now, { prior: runStartStore, scope });

  let alertSent = false;
  if (deferred.length > 0 && deps.alert !== false) {
    const severity = deferred.some((d) => (deferralsStore[d.path]?.count ?? 0) >= 3) ? 'warn' : 'info';
    try {
      await notifyDep(
        `update-brain sweep deferred ${deferred.length} path(s)`,
        buildBrainSweepAlertBody(deferred, ref),
        { dedupKey: brainSweepDeferralDedupKey(deferred), severity },
      );
      alertSent = true;
    } catch (err) {
      // The sweep itself succeeded; a failed alert must not abort the skill.
      log('warn', 'brain-sweep', 'deferral alert failed; sweep result still returned', {
        refId: ref,
        error: String(err),
      });
    }
  }

  return { committed, deferred, alertSent, refId: ref };
}
