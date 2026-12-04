/**
 * daily-recon — topic-task handover Wave 2, WP-C (AI-189 unification clause).
 * SPEC §3.3, the WAVE2 spec (2026-09-02).
 *
 * ONE end-of-day reconciliation job per family; future reconciliation phases
 * join HERE as phases, they never spawn sibling jobs (the registry admission
 * rule in docs/maintenance-jobs.md). Phase 1 — the orphan sweep — is the only
 * phase this wave.
 *
 * Phase 1 (~20:45 local): `git status --porcelain` dirty/untracked paths are
 * attributed — orphan ledger first (~/.pa/orphan-ledger.jsonl, newest record
 * per path wins; a null-owner record is as good as no record), then the
 * topic-ownership registry (~/.pa/topic-ownership-registry.json) for
 * unrecorded paths via its `owned` prefixes — and delivered as one quiet
 * land-or-discard app card per owning lane (the topic-task store has no
 * drainer since the bot excision); still-unattributed paths route to the
 * registry catch-all row (`role: "catch-all"`), falling back to
 * `topics.support` when set.
 * Paths under an active reservation are skipped; the whole tick stands down
 * while a git-workflow/@build/catchup lock is held (those holders churn the
 * tree themselves — the clobber-sentinel idiom). NEVER mutates the tree
 * (coordination Rule 9): push readiness is reported by update-brain's
 * per-owner snapshot, never acted on here.
 *
 * Phase-1 awareness-publication wave (2026-09-25, WP-A): before ledger/
 * registry attribution, survivors are checked against `readLiveOwners`
 * (24 h lookback, Codex included) — a still-live owner's paths are not
 * filed at all (same rule as a reservation-covered path); a `readLiveOwners`
 * failure defers every survivor this run (fail-safe). Ledger topic
 * resolution then SKIPS any record with a falsy `owner_topic` rather than
 * letting it clobber an earlier topic-bearing record for the same path
 * (C2) — only daily-recon needs this; orphan-watch already skips
 * topic-less records and brain-sweep never resolves a topic from one.
 *
 * Time gates: internally windowed to 20:40-21:10 local (inclusive bounds; the
 * declared 15-minute cadence merely paces the checks), once per local day. The
 * once-per-day marker is this job's own ~/.pa/daily-recon.json `ran_at` —
 * the maintenance ledger does NOT persist run detail (MaintenanceJobState
 * has no detail field; runner.ts only logs it), so the SPEC's
 * "ledger detail.lastDate" premise is realized on the file the SPEC has the
 * job write anyway. Field deviation reported 2026-09-02 (WP-C).
 *
 * Phase 2 — "already developed" duplicate detector (phase-5a WP-H, SPEC
 * §4.12): after phase 1's filing, the job lists every projects/<x> via
 * `git ls-files`, diffs it against the previous run's `known_projects`
 * baseline (the first run only seeds it), and for each fresh project scores
 * its name-plus-README words against every integration catalog entry. A
 * project whose best entry shares ≥2 tokens at ≥50% overlap files one
 * backlog signpost (backlog/ present) or a WARN log (absent). Any failure
 * in the phase degrades to a `duplicatesError` detail flag and leaves the
 * prior baseline untouched, so nothing is silently dropped forever.
 */
import { readFile, access } from 'fs/promises';
import { join } from 'path';
import { readCatalog, type CatalogEntry } from '../../integrations/catalog.js';
import { writeFragment } from '../../backlog-merge.js';
import { defaultGitRunner, type GitRunner } from '../../tree-drift.js';
import { parsePorcelainPaths } from '../../git-status.js';
import { pathsOverlap, readActive } from '../../reservations.js';
import { profileRoot } from '../../roots.js';
import { blackboard } from '../../../blackboard.js';
import { BUILD_LOCK_RESOURCE } from '../../build-lock.js';
import { hasTreeChurnLock } from '../../orphan-watch.js';
import { deliverFollowUp } from '../../operator-follow-up.js';
import { readOrphanLedger, type OrphanLedgerRecord, type ReadOrphanLedgerOptions } from '../../orphan-ledger.js';
import { readLiveOwners, LIVE_OWNER_LOOKBACK_MS, type LiveOwner } from '../../observations.js';
import {
  TOPIC_KEY_RE,
  loadTopicOwnershipRegistry,
  resolveCatchAll,
  resolveOwnerForPath,
  resolveRoutingTarget,
  type TopicOwnershipRegistry,
} from '../../topic-ownership.js';
import { toIST } from '../../../ist.js';
import { paHome } from '../../../paths.js';
import { log } from '../../log.js';
import { writeJsonAtomic } from '../../atomic-write.js';
import type { MaintenanceJob, MaintenanceJobResult } from '../types.js';

const WINDOW_START_MIN = 20 * 60 + 40; // 20:40 local
const WINDOW_END_MIN = 21 * 60 + 10; // 21:10 local

// ---- Phase 2 — "already developed" duplicate detector (phase-5a WP-H) ----

export const DUPLICATE_MIN_OVERLAP = 0.5;
export const DUPLICATE_MIN_SHARED = 2;
export const DUPLICATE_STOPWORDS: ReadonlySet<string> = new Set([
  'the', 'and', 'for', 'with', 'from', 'into', 'this', 'that', 'your', 'you', 'are', 'was', 'were',
  'will', 'can', 'not', 'use', 'using', 'via', 'its', 'our', 'all', 'any', 'per', 'out', 'get',
  'set', 'one', 'two', 'how',
]);

/** Tokenizer of the duplicate detector (SPEC §4.12): lowercase, split on
 *  runs of non-alphanumerics, drop tokens shorter than 3 characters and the
 *  stopwords, return the distinct token set. */
export function duplicateTokens(text: string): Set<string> {
  const out = new Set<string>();
  for (const tok of text.toLowerCase().split(/[^a-z0-9]+/)) {
    if (tok.length < 3) continue;
    if (DUPLICATE_STOPWORDS.has(tok)) continue;
    out.add(tok);
  }
  return out;
}

/** shared = |P ∩ E|; overlap = shared / |P| (0 when P is empty). E is the
 *  token set of `${entry.name} ${entry.when_to_use}`. */
export function duplicateScore(
  projectTokens: Set<string>,
  entry: Pick<CatalogEntry, 'name' | 'when_to_use'>,
): { shared: number; overlap: number } {
  const entryTokens = duplicateTokens(`${entry.name} ${entry.when_to_use}`);
  let shared = 0;
  for (const t of projectTokens) {
    if (entryTokens.has(t)) shared++;
  }
  const overlap = projectTokens.size === 0 ? 0 : shared / projectTokens.size;
  return { shared, overlap };
}

/** First README line that is non-empty and not a `#` heading (trimmed form of
 *  both tests), cut to 300 characters; '' when the README is absent,
 *  unreadable, or holds no qualifying line. */
async function projectReadmeLine(repoRoot: string, project: string): Promise<string> {
  try {
    const raw = await readFile(join(repoRoot, 'projects', project, 'README.md'), 'utf8');
    for (const line of raw.split(/\r?\n/)) {
      const t = line.trim();
      if (t !== '' && !t.startsWith('#')) return t.slice(0, 300);
    }
  } catch {
    // absent or unreadable README — treated as no description
  }
  return '';
}

async function pathExists(p: string): Promise<boolean> {
  try {
    await access(p);
    return true;
  } catch {
    return false;
  }
}
/** Per-task prompt cap — the follow-up validator rejects longer prompts. */
const MAX_PROMPT_CHARS = 500;
const MAX_PATHS_PER_PROMPT = 6;

export interface DailyReconState {
  ran_at: string;
  groups: Array<{ owner: string; paths_n: number; filed: boolean; source: 'ledger' | 'registry' }>;
  unknown_n: number;
  /** Valid row count of the registry this pass loaded — provenance for the
   *  live verification (the registry-fed loader actually executed). */
  registry_rows: number;
  /** The loaded registry's catch-all key, or null when it has none. */
  catch_all: string | null;
  /** Survivors dropped because a live owner (phase-1 awareness, 24 h
   *  lookback) is still on them — always written. */
  live_owned_n: number;
  /** Phase 2 (duplicate detector): the sorted projects/<x> names seen as of
   *  the last successful run — the baseline the next run diffs against.
   *  Absent (or left absent after a detector error) = the next run is a
   *  baseline run that checks nothing. */
  known_projects?: string[];
  /** Phase 2: duplicate findings filed (or logged) this run. */
  duplicates_n?: number;
}

export function dailyReconStatePath(): string {
  return join(paHome(), 'daily-recon.json');
}

/** Injectable dependencies for tests (the DI pattern the maintenance jobs
 *  use — ESM module namespaces are read-only, so callers override via deps,
 *  not mocks). */
export interface DailyReconDeps {
  now?: number;
  gitRunner?: GitRunner;
  readActiveFn?: () => Promise<Array<{ paths: string[] }>>;
  getActiveLocksFn?: () => Promise<Array<{ resource: string; pid?: number }>>;
  readLedgerFn?: (opts?: ReadOrphanLedgerOptions) => Promise<OrphanLedgerRecord[]>;
  deliverFollowUpFn?: typeof deliverFollowUp;
  repoRootFn?: () => Promise<string>;
  loadSupportTopicFn?: () => Promise<string | undefined>;
  loadRegistryFn?: () => Promise<TopicOwnershipRegistry>;
  readLiveOwnersFn?: typeof readLiveOwners;
  /** Phase 2 (duplicate detector, SPEC §4.12). */
  readCatalogFn?: typeof readCatalog;
  /** Phase 2 (duplicate detector, SPEC §4.12). */
  writeFragmentFn?: typeof writeFragment;
}

function istParts(nowMs: number): { minutes: number; date: string } {
  const ist = toIST(new Date(nowMs));
  const pad = (n: number): string => String(n).padStart(2, '0');
  return {
    minutes: ist.getUTCHours() * 60 + ist.getUTCMinutes(),
    date: `${ist.getUTCFullYear()}-${pad(ist.getUTCMonth() + 1)}-${pad(ist.getUTCDate())}`,
  };
}

function istDateOf(iso: string): string | null {
  const t = Date.parse(iso);
  if (!Number.isFinite(t)) return null;
  return istParts(t).date;
}

async function readReconState(): Promise<DailyReconState | null> {
  try {
    const raw = await readFile(dailyReconStatePath(), 'utf8');
    const parsed = JSON.parse(raw) as Partial<DailyReconState>;
    if (parsed && typeof parsed.ran_at === 'string') return parsed as DailyReconState;
    return null;
  } catch {
    return null;
  }
}

/** Registry catch-all first, then config `topics.support` — the single
 *  routing seam the bot's `/debug` and raw-send alert consume via pa dist. */
export async function loadSupportTopic(): Promise<string | undefined> {
  return resolveRoutingTarget();
}

/**
 * The land-or-discard task prompt: up to 6 paths, space-joined, single line.
 * The path list truncates FIRST to satisfy the 500-char cap (SPEC §3.3
 * step 4); a single path so long the line still overflows gets a hard trim
 * by the final guard, because throwing the whole group away would hide it.
 */
export function buildLandOrDiscardPrompt(paths: string[]): string {
  const render = (ps: string[]): string =>
    `Decide whether to commit or discard your pending changes in: ${ps.join(' ')}. ` +
    'Run `git diff -- <path>` to review. Reply with your decision as a task answer.';
  let listed = paths.slice(0, MAX_PATHS_PER_PROMPT);
  while (listed.length > 1 && render(listed).length > MAX_PROMPT_CHARS) {
    listed = listed.slice(0, -1);
  }
  const prompt = render(listed);
  return prompt.length > MAX_PROMPT_CHARS ? prompt.slice(0, MAX_PROMPT_CHARS) : prompt;
}

export async function runDailyRecon(deps: DailyReconDeps = {}): Promise<MaintenanceJobResult> {
  const now = deps.now ?? Date.now();
  const gitRunnerDep = deps.gitRunner ?? defaultGitRunner;
  const readActiveDep = deps.readActiveFn ?? readActive;
  const getActiveLocksDep = deps.getActiveLocksFn ?? (() => blackboard.getActiveLocks());
  const readLedgerDep = deps.readLedgerFn ?? readOrphanLedger;
  const deliverFollowUpDep = deps.deliverFollowUpFn ?? deliverFollowUp;
  const repoRootDep = deps.repoRootFn ?? (() => profileRoot(__filename));
  const loadSupportTopicDep = deps.loadSupportTopicFn ?? loadSupportTopic;
  const loadRegistryDep = deps.loadRegistryFn ?? loadTopicOwnershipRegistry;
  const readLiveOwnersDep = deps.readLiveOwnersFn ?? readLiveOwners;

  const { minutes, date } = istParts(now);
  if (minutes < WINDOW_START_MIN || minutes > WINDOW_END_MIN) {
    return { touched: 0, detail: { skipped: 'outside-window', istMinute: minutes } };
  }

  const prior = await readReconState();
  if (prior && istDateOf(prior.ran_at) === date) {
    return { touched: 0, detail: { skipped: 'already-ran', lastDate: date } };
  }

  // Stand the whole tick down while a tree-churn holder is live (clobber
  // -sentinel's skip idiom): a git-workflow/public-sync exclusive lock, the
  // @build gate, or any FOREIGN catchup tick. Reservation-covered PATHS are
  // skipped per-path below instead. Shares orphan-watch's hasTreeChurnLock
  // (verbatim in shape, now fixed there) rather than a second inline copy —
  // this job is invoked in-process from `runDueJobs` inside `pa catchup`'s
  // OWN lock region, so an unfixed check here would see that same lock and
  // self-skip every tick forever, exactly as it did for 6 days.
  const active = await readActiveDep();
  const hasGuardLock = await hasTreeChurnLock(getActiveLocksDep);
  const hasBuildReservation = active.some((r) => r.paths.some((p) => p === BUILD_LOCK_RESOURCE));
  if (hasGuardLock || hasBuildReservation) {
    log('info', 'daily-recon', 'skipped: a git-workflow/@build/catchup holder is live');
    return { touched: 0, detail: { skipped: 'lock-held' } };
  }

  // Phase 1 — orphan sweep.
  const repoRoot = await repoRootDep();
  const statusRes = await gitRunnerDep(repoRoot, ['status', '--porcelain']);
  if (statusRes.code !== 0) {
    throw new Error(`git status failed (exit ${statusRes.code}): ${statusRes.stderr.toString('utf8').trim()}`);
  }
  const dirtyPaths = [...new Set(parsePorcelainPaths(statusRes.stdout.toString('utf8')))];

  const survivors = dirtyPaths.filter(
    (p) => !active.some((r) => r.paths.some((rp) => pathsOverlap(p, rp))),
  );

  // Live-owned survivors are not filed at all — the live owner is still
  // working (same rule as a reservation-covered path, C23). readLiveOwners
  // failing reads as "defer every survivor", the fail-safe direction: no
  // land-or-discard task is filed for a path someone may still be editing.
  let liveOwned = new Set<string>();
  let liveOwnersError = false;
  if (survivors.length > 0) {
    try {
      const liveMap = await readLiveOwnersDep(survivors, LIVE_OWNER_LOOKBACK_MS, {
        now,
        includeCodex: true,
        repoRoot,
      });
      liveOwned = new Set(survivors.filter((p) => (liveMap.get(p) ?? []).length > 0));
    } catch (err) {
      log('warn', 'daily-recon', 'readLiveOwners failed; deferring every survivor this run', {
        error: String(err),
      });
      liveOwned = new Set(survivors);
      liveOwnersError = true;
    }
  }
  const fileable = survivors.filter((p) => !liveOwned.has(p));

  // Group fileable survivors by owner: the ledger is now read TIME-WINDOWED
  // and ts-sorted ascending (C13); a record with a FALSY owner_topic is
  // skipped entirely rather than clobbering an earlier topic-bearing record
  // for the same path (C2) — the topic-ownership registry gets the next
  // look, and only still-unmatched paths reach the unknown lane (adjudication
  // A: ledger = who MADE the change, registry = who OWNS the area).
  const ledger = await readLedgerDep();
  const ownerByPath = new Map<string, string>();
  for (const rec of ledger) {
    if (!rec.owner_topic) continue;
    for (const p of rec.paths) ownerByPath.set(p, rec.owner_topic);
  }
  const registry = await loadRegistryDep();
  const groups = new Map<string, { paths: string[]; source: 'ledger' | 'registry' }>();
  const unknown: string[] = [];
  for (const p of fileable) {
    const owner = ownerByPath.get(p);
    if (owner) {
      const g = groups.get(owner);
      if (g) g.paths.push(p);
      else groups.set(owner, { paths: [p], source: 'ledger' });
    } else {
      const regOwner = resolveOwnerForPath(registry, p);
      if (regOwner) {
        const g = groups.get(regOwner);
        if (g) g.paths.push(p);
        else groups.set(regOwner, { paths: [p], source: 'registry' });
      } else {
        unknown.push(p);
      }
    }
  }

  const filedGroups: Array<{ owner: string; paths_n: number; filed: boolean; source: 'ledger' | 'registry' }> = [];
  for (const [owner, { paths, source }] of groups) {
    const m = TOPIC_KEY_RE.exec(owner);
    if (!m) {
      log('warn', 'daily-recon', 'ledger owner_topic is not a topic key; group skipped', { owner });
      filedGroups.push({ owner, paths_n: paths.length, filed: false, source });
      continue;
    }
    const chatId = Number(m[1]);
    const threadId = Number(m[2]);
    try {
      const res = await deliverFollowUpDep({
        key: `${chatId}_${threadId}`,
        title: `Land or discard: ${paths.length} file(s)`,
        prompt: buildLandOrDiscardPrompt(paths),
        createdBy: 'session:daily-recon',
        mode: 'card',
        quiet: true,
      });
      const filed = res.status === 'card' || res.status === 'deduped';
      if (!filed) {
        log('warn', 'daily-recon', 'land-or-discard card not delivered; group skipped', { owner, status: res.status });
      }
      filedGroups.push({ owner, paths_n: paths.length, filed, source });
    } catch (err) {
      log('warn', 'daily-recon', 'land-or-discard card not delivered; group skipped', {
        owner,
        status: 'error',
        error: String(err),
      });
      filedGroups.push({ owner, paths_n: paths.length, filed: false, source });
    }
  }

  if (unknown.length > 0) {
    const support = await loadSupportTopicDep();
    const m = support ? TOPIC_KEY_RE.exec(support) : null;
    if (support && m) {
      try {
        const res = await deliverFollowUpDep({
          key: `${Number(m[1])}_${Number(m[2])}`,
          title: `Land or discard: ${unknown.length} file(s)`,
          prompt: buildLandOrDiscardPrompt(unknown),
          createdBy: 'session:daily-recon',
          mode: 'card',
          quiet: true,
        });
        if (res.status !== 'card' && res.status !== 'deduped') {
          log('warn', 'daily-recon', 'land-or-discard card not delivered; group skipped', {
            owner: support,
            status: res.status,
          });
        }
      } catch (err) {
        log('warn', 'daily-recon', 'land-or-discard card not delivered; group skipped', {
          owner: support,
          status: 'error',
          error: String(err),
        });
      }
    } else {
      // No catch-all registry row and unset or malformed topics.support —
      // skip filing, one WARN, no alert (the deploy sets one of the two;
      // an alert loop here would be noise).
      log('warn', 'daily-recon', 'unknown-owner dirty paths found but no catch-all registry row and topics.support is unset or invalid; not filed', {
        unknown_n: unknown.length,
      });
    }
  }

  const catchAll = resolveCatchAll(registry);

  // Phase 2 — "already developed" duplicate detector (phase-5a WP-H, SPEC
  // §4.12): flag a NEW projects/<x> whose name and README overlap an
  // integration catalog entry, filing one backlog signpost per project. The
  // first run is a baseline — it seeds known_projects and checks nothing; a
  // throw anywhere in the phase degrades to duplicatesError and leaves the
  // prior baseline untouched (fail-safe: the next run re-checks the same
  // fresh set rather than losing one).
  const readCatalogDep = deps.readCatalogFn ?? readCatalog;
  const writeFragmentDep = deps.writeFragmentFn ?? writeFragment;
  let knownProjects: string[] | undefined;
  let duplicatesN = 0;
  let duplicatesError = false;
  try {
    const lsRes = await gitRunnerDep(repoRoot, [
      'ls-files', '-z', '--cached', '--others', '--exclude-standard', '--', 'projects/',
    ]);
    const projects = [...new Set(
      lsRes.stdout
        .toString('utf8')
        .split('\0')
        .map((p) => p.replace(/\\/g, '/'))
        .filter((p) => p.startsWith('projects/'))
        .map((p) => p.split('/')[1])
        .filter((x): x is string => x !== undefined && x !== ''),
    )].sort();
    if (prior?.known_projects === undefined) {
      knownProjects = projects; // baseline run — nothing is checked
    } else {
      const knownSet = new Set(prior.known_projects);
      const fresh = projects.filter((x) => !knownSet.has(x));
      if (fresh.length > 0) {
        const { entries } = await readCatalogDep();
        const findings: Array<{ project: string; entry: CatalogEntry; overlap: number }> = [];
        for (const x of fresh) {
          const readmeText = await projectReadmeLine(repoRoot, x);
          const tokens = duplicateTokens(`${x.replace(/[-_]/g, ' ')} ${readmeText}`);
          let best: { entry: CatalogEntry; shared: number; overlap: number } | null = null;
          for (const entry of entries) {
            const score = duplicateScore(tokens, entry);
            if (score.shared < DUPLICATE_MIN_SHARED || score.overlap < DUPLICATE_MIN_OVERLAP) continue;
            if (
              !best ||
              score.overlap > best.overlap ||
              (score.overlap === best.overlap && entry.name < best.entry.name)
            ) {
              best = { entry, ...score };
            }
          }
          if (best) findings.push({ project: x, entry: best.entry, overlap: best.overlap });
        }
        const hasBacklog = await pathExists(join(repoRoot, 'backlog'));
        for (const f of findings) {
          if (hasBacklog) {
            await writeFragmentDep(repoRoot, {
              verb: 'add',
              section: 'process',
              title: `Possible duplicate of the ${f.entry.name} integration: projects/${f.project}`,
              body:
                `projects/${f.project} (first seen ${date}) shares ${Math.round(f.overlap * 100)}% of its ` +
                `name and README words with the ${f.entry.name} integration ("${f.entry.when_to_use}"). ` +
                `If it rebuilds that capability, reuse the integration instead (pa integration show ${f.entry.name}); ` +
                'otherwise close this item.',
            }, 'daily-recon');
          } else {
            log('warn', 'daily-recon', 'possible duplicate of an integration', {
              project: f.project,
              integration: f.entry.name,
              overlap: f.overlap,
            });
          }
          duplicatesN++;
        }
      }
      knownProjects = [...new Set([...prior.known_projects, ...projects])].sort();
    }
  } catch (err) {
    log('warn', 'daily-recon', 'duplicate detector failed; known_projects left unchanged', {
      error: String(err),
    });
    duplicatesError = true;
    knownProjects = prior?.known_projects;
  }

  const state: DailyReconState = {
    ran_at: new Date(now).toISOString(),
    groups: filedGroups,
    unknown_n: unknown.length,
    registry_rows: registry.size,
    catch_all: catchAll ?? null,
    live_owned_n: liveOwned.size,
    known_projects: knownProjects,
    duplicates_n: duplicatesN,
  };
  await writeJsonAtomic(dailyReconStatePath(), state).catch((err) => {
    log('warn', 'daily-recon', 'daily-recon.json write failed', { error: String(err) });
  });

  return {
    touched: groups.size + duplicatesN,
    detail: {
      lastDate: date,
      groups: filedGroups.length,
      unknown_n: unknown.length,
      registry_rows: registry.size,
      catch_all: catchAll ?? null,
      live_owned_n: liveOwned.size,
      duplicates_n: duplicatesN,
      ...(liveOwnersError ? { liveOwnersError: true } : {}),
      ...(duplicatesError ? { duplicatesError: true } : {}),
    },
  };
}

export const dailyReconJob: MaintenanceJob = {
  name: 'daily-recon',
  host: 'pa',
  everyMs: 15 * 60 * 1000,
  description:
    'End-of-day reconciliation family host; phase 1 sweeps dirty/untracked paths, attributes them via the orphan ledger first and the topic-ownership registry second, and files land-or-discard tasks to owning topics (still-unattributed paths route to the registry catch-all, then topics.support). Phase 2 flags a new projects/<x> whose name and README overlap an integration catalog entry, filing one backlog signpost per project.',
  destructive: false,
  shedWhenDegraded: true,
  targets: [], // read-only sweep — never mutates the tree (coordination Rule 9)

  async run(ctx) {
    return runDailyRecon({ now: ctx.now });
  },
};
