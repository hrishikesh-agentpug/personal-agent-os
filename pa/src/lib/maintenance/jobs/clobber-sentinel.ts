/**
 * Clobber sentinel — detects working-tree files reverted to an ancestor of HEAD.
 *
 * Runs drift detection in-process (imports the tree-drift engines directly, no CLI
 * shelling). Pages pa-alerts deduped per-file when drift is found. Skips while
 * @build or git-workflow locks are held (mid-commit reconcile reads are racy).
 *
 * Incremental watermark + history-map cache (AI-445 + operator amendment,
 * 2026-10-19): the full-scan engine's ONE history walk (`git log` over ALL
 * history) hung on the live repo three times in one day when run on EVERY
 * maintenance tick. The tick is now incremental against a persisted
 * drift-watermark (last-scanned HEAD sha, ~/.pa/
 * clobber-sentinel-drift-watermark.json, atomic single-writer write):
 *   - watermark present, HEAD unchanged → the LIVE working-tree scan still
 *     runs, but against a CACHED history map (keyed by the HEAD sha — the map
 *     is deterministic per HEAD), so it costs ZERO git-log invocations;
 *   - same, but the cache is cold (process restart / first unchanged tick) →
 *     the map is rebuilt once (the one walk), cached, and every later
 *     unchanged tick is walk-free;
 *   - watermark present and HEAD moved → the RANGE engine (detectRangeDrift,
 *     base = the watermark); the cached map is stale by key and rebuilds on
 *     the next unchanged tick;
 *   - first run / missing watermark / any git error → the full live scan
 *     (detectDrift, builds its own map) as the correctness floor, then the
 *     watermark advances.
 * The watermark advances ONLY after a clean scan that MOVED the position —
 * an unchanged tick never rewrites it — so a failed scan never leaves
 * half-processed state and the next tick retries. Working-tree coverage is
 * preserved on EVERY tick: only the history walk is bounded, never the scan.
 * `pa reconcile --check` keeps its full-scan behavior (operator-invoked,
 * rare).
 *
 * Every git invocation the job issues runs through a wall-time-guarded runner:
 * a call exceeding 120 s is killed and treated as a failed scan (no watermark
 * advance), surfaced through the same page + rethrow path as any other scan
 * failure.
 *
 * Never mutates the tree — detection + notification + watermark only.
 */
import { spawn } from 'child_process';
import { randomBytes } from 'crypto';
import { readFile, unlink, writeFile } from 'fs/promises';
import { join } from 'path';
import { DRIFT_DEFAULT_MAX_COMMITS, buildHistoryMap, detectDrift, detectRangeDrift, type DriftFinding, type GitRunner, type GitRunResult } from '../../tree-drift.js';
import { readActive } from '../../reservations.js';
import { notifyUser } from '../../notify.js';
import { log } from '../../log.js';
import { anyRepoLockHeld, resolveRepos, type RepoEntry, type RepoId } from '../../git-repo-set.js';
import { paHome } from '../../../paths.js';
import { renameWithRetry } from '../state.js';
import { blackboard } from '../../../blackboard.js';
import type { MaintenanceJob } from '../types.js';

const THIRTY_MINUTES = 30 * 60 * 1000;

/** Wall-time cap on a single git invocation issued by this job (AI-445): a hung
 *  `git log` must cost one bounded kill per tick, not an unbounded hang. */
export const GIT_CALL_TIMEOUT_MS = 120_000;

const WATERMARK_FILE = 'clobber-sentinel-drift-watermark.json';

/** Builds a dedup key scoped to the drift finding's file path. */
function dedupKeyForFile(filePath: string): string {
  return `clobber-sentinel:${filePath}`;
}

// ---- Wall-time-guarded git runner ----

/** Same spawn shape as tree-drift's defaultGitRunner (windowsHide, piped stdio)
 *  plus a hard timeout: on expiry the child is killed and the call REJECTS —
 *  the scan fails closed (no watermark advance) instead of hanging the
 *  maintenance lane. A dedicated runner rather than a race wrapper because a
 *  raced-but-unkilled git keeps walking history forever — the exact process
 *  this job exists to bound. */
export function makeTimedGitRunner(timeoutMs: number = GIT_CALL_TIMEOUT_MS): GitRunner {
  return (repoRoot, args, input) => {
    return new Promise<GitRunResult>((resolve, reject) => {
      const child = spawn('git', args, {
        cwd: repoRoot,
        stdio: ['pipe', 'pipe', 'pipe'],
        windowsHide: true,
      });
      const stdoutChunks: Buffer[] = [];
      const stderrChunks: Buffer[] = [];
      const timer = setTimeout(() => {
        child.kill();
        reject(new Error(`git invocation exceeded ${timeoutMs}ms (killed): git ${args.join(' ')}`));
      }, timeoutMs);
      child.stdout.on('data', (d: Buffer) => stdoutChunks.push(d));
      child.stderr.on('data', (d: Buffer) => stderrChunks.push(d));
      child.on('error', (err) => {
        clearTimeout(timer);
        reject(err);
      });
      child.on('close', (code) => {
        clearTimeout(timer);
        resolve({ stdout: Buffer.concat(stdoutChunks), stderr: Buffer.concat(stderrChunks), code: code ?? -1 });
      });
      if (input !== undefined) child.stdin.write(input);
      child.stdin.end();
    });
  };
}

// ---- Drift watermark store (atomic single-writer, ~/.pa/) ----

function watermarkPath(repo: RepoId = 'framework'): string {
  // F keeps today's file; P (two-root only) gets its own so the two scan positions never mix.
  return join(paHome(), repo === 'profile' ? WATERMARK_FILE.replace('.json', '.profile.json') : WATERMARK_FILE);
}

/** Tolerant read: missing or corrupt store ⇒ null ⇒ full-scan floor. A corrupt
 *  watermark must never be trusted as a scan position. */
async function loadWatermarkDefault(repo?: RepoId): Promise<string | null> {
  try {
    const raw = await readFile(watermarkPath(repo), 'utf8');
    const parsed = JSON.parse(raw) as { headSha?: unknown };
    if (typeof parsed.headSha === 'string' && /^[0-9a-f]{40}$/.test(parsed.headSha)) {
      return parsed.headSha;
    }
    return null;
  } catch {
    return null;
  }
}

/** Mirrors the sibling jobs' persistence idiom (skill-engagement-audit): unique
 *  tmp file + renameWithRetry, so a reader never sees a partial store. */
async function saveWatermarkDefault(headSha: string, repo?: RepoId): Promise<void> {
  const path = watermarkPath(repo);
  const tmpPath = `${path}.${process.pid.toString(36)}-${randomBytes(3).toString('hex')}.tmp`;
  try {
    const payload = JSON.stringify({ headSha, updatedAt: new Date().toISOString() }, null, 2);
    await writeFile(tmpPath, payload, 'utf8');
    await renameWithRetry(tmpPath, path);
  } catch (err) {
    await unlink(tmpPath).catch(() => {});
    throw err;
  }
}

// ---- History-map cache (in-process, single entry) ----

/** sha-keyed holder for the history map the unchanged-HEAD live scan reuses.
 *  The map is deterministic per HEAD sha (the walk is a pure function of
 *  HEAD + maxCommits), so a map built at sha X is valid exactly while the
 *  rev-parse'd HEAD is still X — the key check IS the invalidation. */
export interface HistoryMapCache {
  get: (sha: string) => Map<string, string[]> | undefined;
  set: (sha: string, map: Map<string, string[]>) => void;
}

// In-process single entry (the catchup loop is long-lived): the latest map
// only. Tests inject their own cache so they never share this holder.
let liveHistoryHolder: { sha: string; map: Map<string, string[]> } | null = null;
const defaultHistoryCache: HistoryMapCache = {
  get: (sha) => (liveHistoryHolder && liveHistoryHolder.sha === sha ? liveHistoryHolder.map : undefined),
  set: (sha, map) => {
    liveHistoryHolder = { sha, map };
  },
};

// ---- Job ----

/** Injectable dependencies for tests (the DI pattern the maintenance jobs use —
 *  ESM module namespaces are read-only, so callers override via deps, not mocks). */
export interface ClobberSentinelDeps {
  readActiveFn?: () => Promise<Array<{ paths: string[] }>>;
  /** Live working-tree scan. When called WITH a `history` map the job has
   *  already resolved the walk (cached or freshly built) — the implementation
   *  must not walk history again. Default: detectDrift with the job's timed
   *  git runner. */
  detectDriftFn?: (repoRoot: string, opts?: { history?: Map<string, string[]> }) => Promise<DriftFinding[]>;
  detectRangeDriftFn?: (repoRoot: string, baseRef: string, opts?: { gitRunner?: GitRunner }) => Promise<{ baseSha: string; findings: DriftFinding[] }>;
  /** The expensive full-history walk for one HEAD sha (default: tree-drift's
   *  buildHistoryMap via the job's timed git runner, DRIFT_DEFAULT_MAX_COMMITS). */
  buildHistoryMapFn?: (repoRoot: string, headSha: string) => Promise<Map<string, string[]>>;
  /** History-map cache for unchanged-HEAD ticks. Default: this module's
   *  single-entry in-process holder; tests inject isolated caches. */
  historyCache?: HistoryMapCache;
  notifyFn?: (subject: string, body: string, opts?: Record<string, unknown>) => Promise<{ sent: boolean; suppressed: boolean }>;
  repoRootFn?: () => Promise<string>;
  /** WP-13: replaces the whole repo set (two-root tests). Wins over `repoRootFn`. */
  repoSetFn?: () => Promise<RepoEntry[]>;
  getActiveLocksFn?: () => Promise<Array<{ resource: string }>>;
  /** Seam over `git rev-parse HEAD` and (via opts.gitRunner) the range engine's calls. */
  gitRunner?: GitRunner;
  /** The repo id argument is passed ONLY in two-root mode (one watermark per repo). */
  loadWatermarkFn?: (repo?: RepoId) => Promise<string | null>;
  saveWatermarkFn?: (headSha: string, repo?: RepoId) => Promise<void>;
}

/** Resolves HEAD via the job's (timed) git runner. Throws on git failure or a
 *  malformed sha — callers treat that as a failed scan, never as "no HEAD". */
async function resolveHeadSha(gitRunner: GitRunner, repoRoot: string): Promise<string> {
  const res = await gitRunner(repoRoot, ['rev-parse', 'HEAD']);
  if (res.code !== 0) {
    throw new Error(`git rev-parse HEAD failed (exit ${res.code}): ${res.stderr.toString('utf8').trim()}`);
  }
  const sha = res.stdout.toString('utf8').trim();
  if (!/^[0-9a-f]{40}$/.test(sha)) {
    throw new Error(`git rev-parse HEAD returned a malformed sha: "${sha}"`);
  }
  return sha;
}

type ScanMode = 'range' | 'full' | 'full-fallback' | 'live-cached' | 'live-map-rebuilt';

export async function runClobberSentinel(deps: ClobberSentinelDeps = {}): Promise<{ touched: number; detail: Record<string, unknown> }> {
  const readActiveDep = deps.readActiveFn ?? readActive;
  const gitRunnerDep = deps.gitRunner ?? makeTimedGitRunner();
  const detectDriftDep = deps.detectDriftFn ?? ((repoRoot: string, opts?: { history?: Map<string, string[]> }) => detectDrift(repoRoot, { gitRunner: gitRunnerDep, ...opts }));
  const detectRangeDriftDep = deps.detectRangeDriftFn ?? detectRangeDrift;
  const buildHistoryMapDep = deps.buildHistoryMapFn ?? ((repoRoot: string, headSha: string) => buildHistoryMap(gitRunnerDep, repoRoot, headSha, DRIFT_DEFAULT_MAX_COMMITS));
  const historyCacheDep = deps.historyCache ?? defaultHistoryCache;
  const notifyDep = deps.notifyFn ?? notifyUser;
  const getActiveLocksDep = deps.getActiveLocksFn ?? (() => blackboard.getActiveLocks());
  // Null store by default — ONLY the registered job wires the real on-disk
  // store (see clobberSentinelJob.run). Direct callers without watermark
  // seams (every pre-existing test) keep the old always-full-scan behavior
  // and can never read or pollute the live store.
  const loadWatermarkDep = deps.loadWatermarkFn ?? (async () => null);
  const saveWatermarkDep = deps.saveWatermarkFn ?? (async () => {});

  // Skip while @build or a git-workflow blackboard lock is held — mid-commit reconcile is racy
  const active = await readActiveDep();
  const hasBuildLock = active.some((r) => r.paths.some((p) => p === '@build'));
  const activeLocks = await getActiveLocksDep();
  const heldKeys = new Set(activeLocks.map((l) => l.resource));
  // WP-13: a holder of EITHER repo's git-workflow key (F, or `@profile`) stands the whole job down.
  const hasGitLock = anyRepoLockHeld(heldKeys, 'git-workflow')
                  || anyRepoLockHeld(heldKeys, 'git-public-workflow');
  if (hasBuildLock || hasGitLock) {
    log('info', 'maintenance', 'clobber-sentinel skipped: @build reservation or a git-workflow blackboard lock is held');
    return { touched: 0, detail: { skipped: 'lock-held' } };
  }

  /** The fail-closed failure path shared by every scan shape: page + rethrow so
   *  the runner records `failed` and the failure-backoff ladder paces retries
   *  instead of the job quietly returning a green result every tick. (A
   *  tamper-detection control that reports green while doing nothing is worse
   *  than one that pages — clobber-sentinel was silently a no-op from
   *  2026-08-17, 49 "detectDrift failed" warn lines in a single 17 h shard.) */
  const pageAndRethrow = async (err: unknown): Promise<never> => {
    log('error', 'maintenance', 'clobber-sentinel scan failed', {
      error: err instanceof Error ? err.message : String(err),
    });
    await notifyDep(
      'clobber-sentinel cannot run',
      `drift scan threw: ${err instanceof Error ? err.message : String(err)}\n\n` +
      `Tamper detection is DOWN — clobber-sentinel is not checking for reverted files until this is fixed.`,
      { dedupKey: 'clobber-sentinel-detect-failed', severity: 'error' }
    ).catch(() => {});
    throw err;
  };

  // WP-13: scan every repo of the set (F first, then P in two-root mode), each
  // with its own watermark and findings; single mode = one scan, today's shapes.
  const repos = await resolveRepos(__filename, { repoSetFn: deps.repoSetFn, repoRootFn: deps.repoRootFn });
  const multi = repos.length > 1;

  const scanRepo = async (repo: RepoEntry): Promise<{ touched: number; detail: Record<string, unknown> }> => {
    const wmArg: [RepoId] | [] = multi ? [repo.id] : [];
    const repoRoot = repo.root;

    // Watermark + HEAD. A missing/corrupt watermark or a failed rev-parse both
    // degrade to the full-scan floor below — never to a skipped tick.
    const watermark = await loadWatermarkDep(...wmArg);
    let headSha: string | null = null;
    try {
      headSha = await resolveHeadSha(gitRunnerDep, repoRoot);
    } catch (err) {
      log('warn', 'maintenance', 'clobber-sentinel: git rev-parse HEAD failed — falling back to full scan', {
        error: err instanceof Error ? err.message : String(err),
      });
    }

    let findings: DriftFinding[] = [];
    let scanMode: ScanMode;
    if (watermark && headSha && headSha === watermark) {
      // HEAD unchanged: the LIVE working-tree comparison still runs (that is
      // half this job's historical purpose) — only the history walk is cached.
      // The map is deterministic per HEAD sha, so the cached map is exactly
      // what a fresh walk would produce; a cold cache rebuilds it ONCE and
      // every later unchanged tick issues ZERO git-log invocations.
      try {
        const cached = historyCacheDep.get(headSha);
        let history: Map<string, string[]>;
        if (cached) {
          scanMode = 'live-cached';
          history = cached;
        } else {
          scanMode = 'live-map-rebuilt';
          history = await buildHistoryMapDep(repoRoot, headSha);
          historyCacheDep.set(headSha, history);
        }
        findings = await detectDriftDep(repoRoot, { history });
      } catch (err) {
        await pageAndRethrow(err);
        throw err; // unreachable — pageAndRethrow always rethrows; satisfies definite assignment
      }
    } else if (watermark && headSha) {
      // Incremental: range scan over <watermark>..HEAD so an unchanged range
      // never walks history (detectRangeDrift returns before its git log when
      // the diff is empty).
      try {
        const range = await detectRangeDriftDep(repoRoot, watermark, { gitRunner: gitRunnerDep });
        findings = range.findings;
        scanMode = 'range';
      } catch (rangeErr) {
        // Correctness floor: any git error in the range path falls back to the
        // full live scan. If THAT fails too, the scan failed outright — page +
        // rethrow, no watermark advance, next tick retries.
        log('warn', 'maintenance', 'clobber-sentinel: range scan failed — falling back to full scan', {
          base: watermark,
          error: rangeErr instanceof Error ? rangeErr.message : String(rangeErr),
        });
        try {
          findings = await detectDriftDep(repoRoot);
          scanMode = 'full-fallback';
        } catch (fullErr) {
          await pageAndRethrow(fullErr);
          throw fullErr; // unreachable — pageAndRethrow always rethrows; satisfies definite assignment
        }
      }
    } else {
      // First run / missing watermark / failed rev-parse: today's full scan is
      // the correctness floor.
      try {
        findings = await detectDriftDep(repoRoot);
        scanMode = 'full';
      } catch (err) {
        await pageAndRethrow(err);
        throw err; // unreachable — pageAndRethrow always rethrows; satisfies definite assignment
      }
    }

    // Only a scan that MOVED the position may advance the watermark; an
    // unchanged-HEAD tick is already at the watermark's sha — never rewritten.
    const advance = scanMode !== 'live-cached' && scanMode !== 'live-map-rebuilt';

    if (findings.length === 0 && scanMode === 'full') {
      // Full-scan detail shape is pinned byte-for-byte by clobber-sentinel.test.ts.
      await advanceWatermark(headSha, (sha) => saveWatermarkDep(sha, ...wmArg));
      return { touched: 0, detail: { findings: 0 } };
    }

    // Page pa-alerts deduped per-file (alert-state handles per-file suppression)
    let notified = 0;
    for (const finding of findings) {
      const key = dedupKeyForFile(multi && repo.id === 'profile' ? `profile::${finding.path}` : finding.path);
      const message =
        `**Clobber detected:** \`${finding.path}\`\n\n` +
        `Working tree matches ancestor ${finding.ancestorSha.slice(0, 12)} but HEAD is ${finding.headSha.slice(0, 12)}.\n\n` +
        `This suggests something overwrote the file. Restore with:\n` +
        `\`pa reconcile --restore ${finding.path}\`\n\n` +
        `_Ref: s-${generateRefId()}_`;

      const result = await notifyDep(`Clobber detected: ${finding.path}`, message, {
        dedupKey: key,
        dedupWindowMs: THIRTY_MINUTES,
        severity: 'warn',
      }).catch(() => ({ sent: false, suppressed: false }));

      if (result.sent) notified++;
    }

    log('warn', 'maintenance', `clobber-sentinel detected ${findings.length} clobber(s), notified ${notified}`, {
      files: findings.map((f) => f.path),
      scan: scanMode,
    });

    // Watermark advances ONLY after a clean scan — never on a failed one.
    if (advance) {
      await advanceWatermark(headSha, (sha) => saveWatermarkDep(sha, ...wmArg));
    }

    const detail: Record<string, unknown> = { findings: findings.length, notified };
    if (scanMode !== 'full') detail.scan = scanMode;
    return { touched: notified, detail };
  };

  if (!multi) return scanRepo(repos[0]);
  const perRepo: Record<string, Record<string, unknown>> = {};
  let touched = 0;
  let firstError: unknown;
  for (const repo of repos) {
    try {
      const r = await scanRepo(repo);
      touched += r.touched;
      perRepo[repo.id] = r.detail;
    } catch (err) {
      firstError ??= err; // already paged by pageAndRethrow; the other repo still scans
      perRepo[repo.id] = { failed: err instanceof Error ? err.message : String(err) };
    }
  }
  if (firstError !== undefined) throw firstError;
  return { touched, detail: { repos: perRepo } };
}

/** Best-effort persistence: the scan already ran clean (findings, if any, were
 *  delivered), so a store write failure must not turn the tick red — it just
 *  costs a full-scan floor on the next tick. */
async function advanceWatermark(headSha: string | null, save: (sha: string) => Promise<void>): Promise<void> {
  if (!headSha) return; // rev-parse failed — nothing trustworthy to advance to
  try {
    await save(headSha);
  } catch (err) {
    log('warn', 'maintenance', 'clobber-sentinel: watermark store write failed — next tick falls back to full scan', {
      error: err instanceof Error ? err.message : String(err),
    });
  }
}

export const clobberSentinelJob: MaintenanceJob = {
  name: 'clobber-sentinel',
  host: 'pa',
  everyMs: THIRTY_MINUTES,
  description: 'Detects tracked files reverted to an ancestor of HEAD and alerts per-file. Incremental: reuses a per-HEAD cached history map on unchanged ticks (zero git-log walks), range-scans new commits since the persisted watermark (full scan on first run or git error).',
  destructive: false,
  shedWhenDegraded: true,
  targets: [], // Never mutates anything

  async run(ctx) {
    // The production watermark store is wired HERE, not as the bare-call
    // default: runClobberSentinel() with no watermark seams (the pre-existing
    // test surface, and any diagnostic direct call) must keep the old
    // always-full-scan behavior — otherwise a stray live watermark (written
    // by any default-seam caller) makes every later tick skip its scan, which
    // is exactly the observed failure that motivated this design.
    return runClobberSentinel({
      loadWatermarkFn: loadWatermarkDefault,
      saveWatermarkFn: saveWatermarkDefault,
    });
  },
};

/** 12-char hex ref ID for alert messages — matches the repo-wide `s-XXXXXXXXXXXX` convention. */
function generateRefId(): string {
  return randomBytes(6).toString('hex');
}
