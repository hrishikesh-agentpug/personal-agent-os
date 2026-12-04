/**
 * Awareness observations — phase-1 automatic work publication (R3,
 * 2026-09-25). Every writer (a Claude/agy/Devin/opencode hook, or a pa
 * dispatch window) appends repo-relative paths it sees a tool edit to a
 * per-writer, append-only JSONL file under `~/.pa/observations/`. Readers
 * turn those lines into "who is live on this path right now" answers —
 * `readLiveOwners` — consumed by prompts, guard hooks, `pa claims`,
 * `claim()`'s awareness note, and the nightly consumers (code-fixer,
 * orphan-watch, daily-recon).
 *
 * `observations-prune` (a declared maintenance job, WP-B) folds lines older
 * than the 2 h awareness window (and every line of a settled/dead dispatch
 * file) into `orphan-ledger.jsonl` `attribution` records via
 * `foldObservationLines`, then removes them — so no owner attribution is
 * lost, only the raw observation trail ages out.
 *
 * Import rules (load-bearing — do not add a static import the other way):
 * this module imports `./reservations.js` (`pathsOverlap`), `./orphan-
 * ledger.js`, `./orphan-attribution.js`, `./bus-queue.js`, `../worker-
 * pids.js`, `./turn-trace.js`, `./git-repo-set.js` (WP-A SET completion —
 * pulls `./roots.js`/`./profiles.js`/`./git-root.js`), `../paths.js`,
 * `./log.js`. It NEVER imports `worker-edit-audit.ts`, `claim.ts` or
 * `code-fixer.ts`. `reservations.ts` reaches this module only by a dynamic
 * `await import('./observations.js')` (the existing `sweepDeadOwners`
 * pattern) — a static import back would be a cycle.
 */
import { appendFile, mkdir, readdir, readFile, rename, stat, unlink } from 'fs/promises';
import { dirname, join } from 'path';
import { paHome } from '../paths.js';
import { log } from './log.js';
import { pathsOverlap } from './reservations.js';
import {
  appendOrphanRecord,
  chunkRecordLines,
  readOrphanLedger,
  type OrphanLedgerRecord,
  type ReadOrphanLedgerOptions,
} from './orphan-ledger.js';
import { scanCodexRollouts, LIVE_ACTIVITY_MS, CODEX_SCAN_BUDGET_MS as ATTRIB_CODEX_SCAN_BUDGET_MS } from './orphan-attribution.js';
import {
  readBusCursor,
  readBusRegistry,
  BUS_CURSOR_FRESH_MS,
  sessionBusAddress,
  type BusAddress,
} from './bus-queue.js';
import { isProcessAlive } from '../worker-pids.js';
import { parseBotResource } from './turn-trace.js';
import { resolveRepos, splitQualifiedPath, type RepoEntry } from './git-repo-set.js';

// ---------------------------------------------------------------------------
// Constants (§4.1)
// ---------------------------------------------------------------------------

/** 2 h — display + prompts + guard. */
export const AWARENESS_WINDOW_MS = 7_200_000;
/** 30 min — a window re-publishes an unchanged path/identity after this. */
export const OBSERVATION_REFRESH_MS = 1_800_000;
/** 24 h — nightly consumers (code-fixer, orphan-watch, daily-recon; phase-3 sweep). */
export const LIVE_OWNER_LOOKBACK_MS = 86_400_000;
/** 6 h — a dispatch file untouched this long is not live. */
export const DISPATCH_FILE_STALE_MS = 21_600_000;
export const OBSERVATION_MAX_LINE_BYTES = 4096;
/** 10 min — an orphaned `*.prune-<ms>` file older than this is re-processed. */
export const PRUNE_LEFTOVER_MS = 600_000;
export const PRUNE_RENAME_RETRIES = 3;
export const PRUNE_RENAME_RETRY_MS = 100;
export const DISPATCH_IDENTITY_PREFIX = '@dispatch:';
/** `pa claims` Codex scan budget. */
export const CLAIMS_CODEX_BUDGET_MS = 1_000;

const OBSERVATION_FILE_RE = /^[A-Za-z0-9@#+._-]+\.jsonl(\.prune-\d+)?$/;
const LEFTOVER_RE = /^(.+\.jsonl)\.prune-(\d+)$/;

// ---------------------------------------------------------------------------
// Types (§4.3)
// ---------------------------------------------------------------------------

export type ObservationSource = 'hook' | 'plugin' | 'window';

export interface ObservationRecord {
  ts: string;
  kind: 'observed';
  source: ObservationSource;
  provider: string;
  session: string;
  repo?: string;
  bus?: string;
  pid?: number;
  dispatchId?: string;
  note?: string;
  /** The worker that launched a tracked run (WP-3, 2026-11-03) — written by
   *  `pa run-tracked --launched-by` on its lane rows. Additive, like `bus`
   *  and `pid`: absent on every other writer's rows. */
  launchedBy?: string;
  paths: string[];
}

export type OwnerSource = ObservationSource | 'ledger' | 'codex-rollout';

export interface ObservationOwner {
  session: string;
  provider: string;
  source: OwnerSource;
  bus?: string;
  pid?: number;
  dispatchId?: string;
  /** Codex only: rollout file mtime (liveness evidence, C8). */
  activityMs?: number;
}

export interface ObservedEdit {
  path: string;
  ts: number;
  owner: ObservationOwner;
}

export interface LiveOwner {
  path: string;
  lastTouchMs: number;
  evidence: 'observed' | 'attribution' | 'codex';
  owner: ObservationOwner;
}

export interface OwnerGroup {
  owner: ObservationOwner;
  paths: string[];
  lastTouchMs: number;
}

export interface LiveDispatch {
  resource: string;
  provider: string;
  dispatchId: string;
  pid?: number;
  lastMs: number;
}

// ---------------------------------------------------------------------------
// Paths / addressing (§4.3)
// ---------------------------------------------------------------------------

export function observationsDir(): string {
  return join(paHome(), 'observations');
}

export function writerForBusAddress(addr: string): string {
  return addr.replace(/:/g, '+');
}

export function writerForDispatch(dispatchId: string): string {
  // Sanitize for filesystem: replace invalid characters (colon on Windows, etc.)
  const safe = dispatchId.replace(/[:*?"<>|]/g, '-');
  return `dispatch-${safe}`;
}

export function observationFilePath(writer: string): string {
  return join(observationsDir(), `${writer}.jsonl`);
}

/** Basename lowercased, `[^a-z0-9]+`→`-`, trimmed of `-`, first 64 —
 *  identical to `bus-queue.ts`'s inline repo-slug derivation and the Python
 *  hooks' `_repo_slug`. */
export function busRepoSlug(repoRoot: string): string {
  const base = repoRoot.split(/[\\/]/).pop() ?? repoRoot;
  return base
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 64);
}

export function dispatchIdentityPath(resource: string): string {
  return `${DISPATCH_IDENTITY_PREFIX}${resource}`;
}

export function ownerKey(o: ObservationOwner): string {
  return [o.dispatchId ?? '', o.bus ?? '', o.session, o.pid ?? ''].join('|');
}

/** `'dispatch:topic-<c>_<t>'` → `'<c>_<t>'` via `parseBotResource`; else `null`. */
export function ownerTopicFromSession(session: string): string | null {
  if (!session.startsWith('dispatch:')) return null;
  const resource = session.slice('dispatch:'.length);
  const parsed = parseBotResource(resource);
  if (!parsed) return null;
  return `${parsed.chatId}_${parsed.threadId}`;
}

// ---------------------------------------------------------------------------
// Store (append/read) (§4.2/4.3)
// ---------------------------------------------------------------------------

let warnedMalformedObservationLine = false;

function warnOnceMalformedObservation(file: string): void {
  if (warnedMalformedObservationLine) return;
  warnedMalformedObservationLine = true;
  log('warn', 'observations', 'skipped malformed observation line(s) (warn-once per process)', { file });
}

const OBSERVATION_SOURCES = new Set<string>(['hook', 'plugin', 'window']);

function isObservationRecordShape(obj: Record<string, unknown>): boolean {
  return (
    typeof obj.ts === 'string' &&
    Number.isFinite(Date.parse(obj.ts)) &&
    obj.kind === 'observed' &&
    typeof obj.source === 'string' &&
    OBSERVATION_SOURCES.has(obj.source) &&
    typeof obj.provider === 'string' &&
    typeof obj.session === 'string' &&
    Array.isArray(obj.paths) &&
    obj.paths.every((p) => typeof p === 'string')
  );
}

function parseObservationLine(obj: Record<string, unknown>): ObservationRecord {
  const rec: ObservationRecord = {
    ts: obj.ts as string,
    kind: 'observed',
    source: obj.source as ObservationSource,
    provider: obj.provider as string,
    session: obj.session as string,
    paths: obj.paths as string[],
  };
  if (typeof obj.repo === 'string') rec.repo = obj.repo;
  if (typeof obj.bus === 'string') rec.bus = obj.bus;
  if (typeof obj.pid === 'number') rec.pid = obj.pid;
  if (typeof obj.dispatchId === 'string') rec.dispatchId = obj.dispatchId;
  if (typeof obj.note === 'string') rec.note = obj.note;
  if (typeof obj.launchedBy === 'string') rec.launchedBy = obj.launchedBy;
  return rec;
}

/** Rethrows any non-ENOENT read error — the internal seam readObserved uses
 *  (§4.3: "A readdir/stat/read error other than ENOENT throws."). Malformed
 *  LINE CONTENT stays tolerant (warn-once, line skipped) either way. */
async function readObservationLinesRethrowing(file: string): Promise<ObservationRecord[]> {
  let raw: string;
  try {
    raw = await readFile(file, 'utf8');
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') return [];
    throw err;
  }
  const records: ObservationRecord[] = [];
  for (const line of raw.split('\n')) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    try {
      const obj = JSON.parse(trimmed) as Record<string, unknown>;
      if (isObservationRecordShape(obj)) {
        records.push(parseObservationLine(obj));
      } else {
        warnOnceMalformedObservation(file);
      }
    } catch {
      warnOnceMalformedObservation(file);
    }
  }
  return records;
}

/** Strict variant for the fold-then-unlink sites: absent → [], any other
 *  read error THROWS — an unreadable file must never be folded as empty and
 *  then unlinked (its lines would be lost). Malformed lines stay tolerant. */
export async function readObservationFileStrict(file: string): Promise<ObservationRecord[]> {
  return readObservationLinesRethrowing(file);
}

/** Public tolerant reader — absent or otherwise unreadable file → []. */
export async function readObservationFile(file: string): Promise<ObservationRecord[]> {
  try {
    return await readObservationLinesRethrowing(file);
  } catch {
    return [];
  }
}

/** Seams for the default repo-identity stamp (WP-A SET completion), same
 *  precedence as every git-repo-set site: `repoSetFn` replaces the whole set
 *  and wins over the legacy single-root `repoRootFn`. */
export interface AppendObservationOpts {
  repoSetFn?: () => Promise<RepoEntry[]>;
  repoRootFn?: () => Promise<string>;
}

export async function appendObservation(
  writer: string,
  rec: Omit<ObservationRecord, 'kind' | 'ts' | 'repo'> & { ts?: string; repo?: string },
  opts: AppendObservationOpts = {},
): Promise<number> {
  const path = observationFilePath(writer);
  await mkdir(dirname(path), { recursive: true });
  // WP-A SET: the default repo identity stamp. An explicit rec.repo wins
  // exactly as today (and no resolution happens at all). The default
  // resolves the repo set: records whose every path carries the `profile::`
  // qualifier (the merged cross-repo shape, lib/git-repo-set.ts) stamp the
  // profile repo; anything else stamps the first repo (framework). Single
  // mode has one repo and no qualified paths — today's stamp exactly.
  let repo = rec.repo;
  if (repo === undefined) {
    const repos = await resolveRepos(__filename, { repoSetFn: opts.repoSetFn, repoRootFn: opts.repoRootFn });
    const allProfile = rec.paths.length > 0 && rec.paths.every((p) => splitQualifiedPath(p).id === 'profile');
    const stamp = allProfile ? (repos.find((r) => r.id === 'profile') ?? repos[0]) : repos[0];
    repo = busRepoSlug(stamp.root);
  }
  const meta: Record<string, unknown> = {
    ts: rec.ts ?? new Date().toISOString(),
    kind: 'observed',
    source: rec.source,
    provider: rec.provider,
    session: rec.session,
    repo,
  };
  if (rec.bus !== undefined) meta.bus = rec.bus;
  if (rec.pid !== undefined) meta.pid = rec.pid;
  if (rec.dispatchId !== undefined) meta.dispatchId = rec.dispatchId;
  if (rec.note !== undefined) meta.note = rec.note;
  if (rec.launchedBy !== undefined) meta.launchedBy = rec.launchedBy;

  const lines = chunkRecordLines(meta, rec.paths, OBSERVATION_MAX_LINE_BYTES);
  let written = 0;
  for (const line of lines) {
    await appendFile(path, line, 'utf8');
    written++;
  }
  return written;
}

function normalizeQueryPath(p: string): string {
  let n = p.replace(/\\/g, '/');
  if (n.length > 1 && n.endsWith('/')) n = n.slice(0, -1);
  return n;
}

/** Reader opts (WP-A SET completion): an explicit `repoRoot` keeps today's
 *  single-root filter exactly; otherwise the default accepts observations
 *  stamped with ANY repo of the set (framework first, profile second).
 *  `repoSetFn` replaces the whole set and wins over the legacy `repoRootFn`. */
export interface ReadObservedOpts {
  windowMs?: number;
  repoRoot?: string;
  repoSetFn?: () => Promise<RepoEntry[]>;
  repoRootFn?: () => Promise<string>;
}

export async function readObserved(
  now: number = Date.now(),
  opts: ReadObservedOpts = {},
): Promise<ObservedEdit[]> {
  const windowMs = opts.windowMs ?? AWARENESS_WINDOW_MS;
  const dir = observationsDir();
  let entries: string[];
  try {
    entries = await readdir(dir);
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') return [];
    throw err;
  }
  // WP-A SET: the repo filter is the repo set's slug set. Single mode's set
  // is one repo, so its filter is today's single-slug comparison exactly;
  // records with NO repo stamp still pass unconditionally, as today.
  let wantRepo: Set<string>;
  if (opts.repoRoot !== undefined) {
    wantRepo = new Set([busRepoSlug(opts.repoRoot)]);
  } else {
    const repos = await resolveRepos(__filename, { repoSetFn: opts.repoSetFn, repoRootFn: opts.repoRootFn });
    wantRepo = new Set(repos.map((r) => busRepoSlug(r.root)));
  }

  const collapsed = new Map<string, ObservedEdit>();
  for (const name of entries) {
    if (!OBSERVATION_FILE_RE.test(name)) continue;
    const file = join(dir, name);
    let mtimeMs: number;
    try {
      mtimeMs = (await stat(file)).mtimeMs;
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === 'ENOENT') continue;
      throw err;
    }
    if (mtimeMs < now - windowMs) continue;

    const records = await readObservationLinesRethrowing(file);
    for (const rec of records) {
      const ts = Date.parse(rec.ts);
      if (!Number.isFinite(ts)) continue;
      if (ts < now - windowMs || ts > now + 60_000) continue;
      if (rec.repo !== undefined && !wantRepo.has(rec.repo)) continue;
      const owner: ObservationOwner = {
        session: rec.session,
        provider: rec.provider,
        source: rec.source,
        ...(rec.bus !== undefined ? { bus: rec.bus } : {}),
        ...(rec.pid !== undefined ? { pid: rec.pid } : {}),
        ...(rec.dispatchId !== undefined ? { dispatchId: rec.dispatchId } : {}),
      };
      const ok = ownerKey(owner);
      for (const p of rec.paths) {
        const key = `${p}\u0000${ok}`;
        const existing = collapsed.get(key);
        if (!existing || ts > existing.ts) collapsed.set(key, { path: p, ts, owner });
      }
    }
  }
  return [...collapsed.values()].sort((a, b) => b.ts - a.ts);
}

// ---------------------------------------------------------------------------
// Liveness (§4.3)
// ---------------------------------------------------------------------------

export interface LiveOwnerDeps {
  isProcessAliveFn?: (pid: number) => boolean;
  readBusCursorFn?: (addr: string) => Promise<{ last_event_at?: string } | null>;
  readBusRegistryFn?: () => Promise<Record<string, { pid?: number }>>;
  statFn?: (file: string) => Promise<{ mtimeMs: number } | null>;
}

async function defaultStatFn(file: string): Promise<{ mtimeMs: number } | null> {
  try {
    const st = await stat(file);
    return { mtimeMs: st.mtimeMs };
  } catch {
    return null;
  }
}

export async function ownerIsLive(
  owner: ObservationOwner,
  now: number = Date.now(),
  deps: LiveOwnerDeps = {},
): Promise<boolean> {
  try {
    const isProcessAliveFn = deps.isProcessAliveFn ?? isProcessAlive;
    const readBusCursorFn = deps.readBusCursorFn ?? ((addr: string) => readBusCursor(addr as BusAddress));
    const readBusRegistryFn = deps.readBusRegistryFn ?? (async () => {
      const reg = await readBusRegistry();
      const out: Record<string, { pid?: number }> = {};
      for (const [k, v] of Object.entries(reg)) out[k] = { pid: v.pid };
      return out;
    });
    const statFn = deps.statFn ?? defaultStatFn;

    // Rule 1: dispatchId set — resolves and returns unconditionally.
    if (owner.dispatchId !== undefined) {
      const file = observationFilePath(writerForDispatch(owner.dispatchId));
      const st = await statFn(file);
      if (!st) return false;
      if (now - st.mtimeMs > DISPATCH_FILE_STALE_MS) return false;
      if (owner.pid === undefined) return true;
      return isProcessAliveFn(owner.pid);
    }

    // Rule 2: recent Codex activity.
    if (owner.activityMs !== undefined && now - owner.activityMs <= LIVE_ACTIVITY_MS) {
      return true;
    }

    // Rule 3: live pid.
    if (owner.pid !== undefined && isProcessAliveFn(owner.pid)) {
      return true;
    }

    // Rule 4: fresh bus cursor, or a live pid via the registry.
    if (owner.bus !== undefined) {
      const cursor = await readBusCursorFn(owner.bus);
      if (cursor?.last_event_at) {
        const age = now - Date.parse(cursor.last_event_at);
        if (Number.isFinite(age) && age <= BUS_CURSOR_FRESH_MS) return true;
      }
      if (owner.pid === undefined) {
        const registry = await readBusRegistryFn();
        const row = registry[owner.bus];
        if (row?.pid !== undefined && isProcessAliveFn(row.pid)) return true;
      }
    }

    // Rule 5: no evidence at all — ambiguity reads as live.
    if (owner.pid === undefined && owner.bus === undefined && owner.activityMs === undefined) {
      return true;
    }

    // Rule 6: otherwise, not live.
    return false;
  } catch {
    return true;
  }
}

export interface ReadLiveOwnersOptions {
  now?: number;
  includeCodex?: boolean;
  codexBudgetMs?: number;
  /** Legacy single-root scope: scopes observed+codex evidence to this repo
   *  exactly as today. Absent ⇒ the repo set (framework first, profile
   *  second; single mode = one repo, today's scope exactly). */
  repoRoot?: string;
  /** WP-A SET completion: replaces the whole repo set. Wins over repoRootFn. */
  repoSetFn?: () => Promise<RepoEntry[]>;
  /** Legacy single-root seam: a one-entry framework set. */
  repoRootFn?: () => Promise<string>;
  deps?: LiveOwnerDeps & {
    readLedgerFn?: (o: ReadOrphanLedgerOptions) => Promise<OrphanLedgerRecord[]>;
    scanCodexFn?: typeof scanCodexRollouts;
    readObservedFn?: typeof readObserved;
  };
}

interface LiveOwnerTriple {
  path: string;
  ts: number;
  owner: ObservationOwner;
  evidence: 'observed' | 'attribution' | 'codex';
}

export async function readLiveOwners(
  paths: string[] | null,
  windowMs: number,
  opts: ReadLiveOwnersOptions = {},
): Promise<Map<string, LiveOwner[]>> {
  const now = opts.now ?? Date.now();
  // WP-A SET: the evidence scope is the repo set. An explicit opts.repoRoot
  // keeps today's single-root scope exactly; single mode's set is one repo,
  // so its scope is today's scope exactly. The observed read forwards the
  // whole set in two-root mode (qualified-P and bare-F records both pass its
  // slug filter); single mode forwards the single root, today's call exactly.
  const repos =
    opts.repoRoot !== undefined
      ? [{ id: 'framework' as const, root: opts.repoRoot }]
      : await resolveRepos(__filename, { repoSetFn: opts.repoSetFn, repoRootFn: opts.repoRootFn });
  const repoRoot = repos[0].root;
  const includeCodex = opts.includeCodex ?? false;
  const deps = opts.deps ?? {};
  const readLedgerFn = deps.readLedgerFn ?? readOrphanLedger;
  const scanCodexFn = deps.scanCodexFn ?? scanCodexRollouts;
  const readObservedFn = deps.readObservedFn ?? readObserved;

  const normQueryPaths = paths === null ? null : paths.map((p) => normalizeQueryPath(p));

  const triples: LiveOwnerTriple[] = [];

  try {
    const observed = await readObservedFn(now, {
      windowMs,
      ...(repos.length === 1 || opts.repoRoot !== undefined
        ? { repoRoot }
        : { repoSetFn: opts.repoSetFn, repoRootFn: opts.repoRootFn }),
    });
    for (const e of observed) {
      if (e.path.startsWith(DISPATCH_IDENTITY_PREFIX)) continue;
      triples.push({ path: e.path, ts: e.ts, owner: e.owner, evidence: 'observed' });
    }
  } catch (err) {
    throw new Error(`readLiveOwners: observed failed: ${err instanceof Error ? err.message : String(err)}`);
  }

  // Hook lines are folded only after 2 h and window folds are settled, so no
  // attribution record can be live inside the awareness window — skip the
  // ledger read entirely when the caller's window fits inside it.
  if (windowMs > AWARENESS_WINDOW_MS) {
    try {
      const records = await readLedgerFn({ windowMs, now, kinds: ['attribution'] });
      for (const rec of records) {
        const t = Date.parse(rec.ts);
        if (!Number.isFinite(t)) continue;
        const owner: ObservationOwner = {
          session: rec.owner_session ?? 'unknown',
          provider: rec.owner_provider ?? 'unknown',
          source: 'ledger',
          ...(rec.owner_bus != null ? { bus: rec.owner_bus } : {}),
          ...(rec.owner_pid != null ? { pid: rec.owner_pid } : {}),
          ...(rec.owner_dispatch_id != null ? { dispatchId: rec.owner_dispatch_id } : {}),
        };
        for (const p of rec.paths) {
          triples.push({ path: p, ts: t, owner, evidence: 'attribution' });
        }
      }
    } catch (err) {
      throw new Error(`readLiveOwners: ledger failed: ${err instanceof Error ? err.message : String(err)}`);
    }
  }

  if (includeCodex) {
    // WP-A SET: one codex scan per repo of the set (single mode = today's
    // one scan; the bus address slug follows that repo's root).
    for (const repo of repos) {
      try {
        const res = await scanCodexFn(repo.root, windowMs, {
          now,
          budgetMs: opts.codexBudgetMs ?? ATTRIB_CODEX_SCAN_BUDGET_MS,
        });
        for (const e of res.edits) {
          const owner: ObservationOwner = {
            session: `codex:${e.sessionId}`,
            provider: 'codex',
            source: 'codex-rollout',
            bus: sessionBusAddress(`codex@${busRepoSlug(repo.root)}` as BusAddress, e.sessionId),
            activityMs: e.rolloutMtimeMs,
          };
          triples.push({ path: e.path, ts: e.ts, owner, evidence: 'codex' });
        }
      } catch (err) {
        throw new Error(`readLiveOwners: codex failed: ${err instanceof Error ? err.message : String(err)}`);
      }
    }
  }

  const kept = triples.filter((t) => {
    if (normQueryPaths === null) return true;
    const normed = normalizeQueryPath(t.path);
    return normQueryPaths.some((q) => pathsOverlap(q, normed));
  });

  const collapsedMap = new Map<string, LiveOwnerTriple>();
  for (const t of kept) {
    const key = `${t.path}\u0000${ownerKey(t.owner)}`;
    const existing = collapsedMap.get(key);
    if (!existing || t.ts > existing.ts) collapsedMap.set(key, t);
  }
  const collapsed = [...collapsedMap.values()];

  const liveByOwnerKey = new Map<string, boolean>();
  for (const t of collapsed) {
    const ok = ownerKey(t.owner);
    if (!liveByOwnerKey.has(ok)) {
      liveByOwnerKey.set(ok, await ownerIsLive(t.owner, now, deps));
    }
  }
  const live = collapsed.filter((t) => liveByOwnerKey.get(ownerKey(t.owner)) === true);

  const result = new Map<string, LiveOwner[]>();
  if (normQueryPaths === null) {
    for (const t of live) {
      const list = result.get(t.path) ?? [];
      list.push({ path: t.path, lastTouchMs: t.ts, evidence: t.evidence, owner: t.owner });
      result.set(t.path, list);
    }
  } else {
    for (let i = 0; i < (paths as string[]).length; i++) {
      const original = (paths as string[])[i];
      const normed = normQueryPaths[i];
      const matches = live.filter((t) => pathsOverlap(normed, normalizeQueryPath(t.path)));
      if (matches.length === 0) continue;
      result.set(
        original,
        matches.map((t) => ({ path: t.path, lastTouchMs: t.ts, evidence: t.evidence, owner: t.owner })),
      );
    }
  }
  for (const list of result.values()) list.sort((a, b) => b.lastTouchMs - a.lastTouchMs);
  return result;
}

export function groupLiveOwners(map: Map<string, LiveOwner[]>): OwnerGroup[] {
  interface Acc {
    owner: ObservationOwner;
    pathTs: Map<string, number>;
  }
  const byOwner = new Map<string, Acc>();
  for (const list of map.values()) {
    for (const lo of list) {
      const ok = ownerKey(lo.owner);
      let acc = byOwner.get(ok);
      if (!acc) {
        acc = { owner: lo.owner, pathTs: new Map() };
        byOwner.set(ok, acc);
      }
      const cur = acc.pathTs.get(lo.path);
      if (cur === undefined || lo.lastTouchMs > cur) acc.pathTs.set(lo.path, lo.lastTouchMs);
    }
  }
  const groups: OwnerGroup[] = [...byOwner.values()].map((acc) => {
    const paths = [...acc.pathTs.entries()].sort((a, b) => b[1] - a[1]).map(([p]) => p);
    const lastTouchMs = Math.max(0, ...acc.pathTs.values());
    return { owner: acc.owner, paths, lastTouchMs };
  });
  groups.sort((a, b) => b.lastTouchMs - a.lastTouchMs);
  return groups;
}

export function formatOwnerAwarenessLine(group: OwnerGroup, maxPaths = 3): string {
  const shown = group.paths.slice(0, maxPaths).join(', ');
  const extra = group.paths.length - Math.min(group.paths.length, maxPaths);
  const p = extra > 0 ? `${shown} (+${extra} more)` : shown;
  return group.owner.bus
    ? `"${group.owner.session}" is also working on these right now — coordinate via the bus (\`pa bus send ${group.owner.bus}\`): ${p}`
    : `"${group.owner.session}" (a dispatched worker) is also working on these right now — it settles on its own; check \`pa claims\` before overlapping edits: ${p}`;
}

export async function readLiveDispatches(now: number = Date.now(), deps: LiveOwnerDeps = {}): Promise<LiveDispatch[]> {
  const observed = await readObserved(now, { windowMs: AWARENESS_WINDOW_MS });
  interface Acc extends LiveDispatch {
    owner: ObservationOwner;
  }
  const byDispatch = new Map<string, Acc>();
  for (const e of observed) {
    if (!e.path.startsWith(DISPATCH_IDENTITY_PREFIX)) continue;
    if (!e.owner.dispatchId) continue;
    const resource = e.path.slice(DISPATCH_IDENTITY_PREFIX.length);
    const existing = byDispatch.get(e.owner.dispatchId);
    if (!existing || e.ts > existing.lastMs) {
      byDispatch.set(e.owner.dispatchId, {
        resource,
        provider: e.owner.provider,
        dispatchId: e.owner.dispatchId,
        pid: e.owner.pid,
        lastMs: e.ts,
        owner: e.owner,
      });
    }
  }
  const result: LiveDispatch[] = [];
  for (const entry of byDispatch.values()) {
    const alive = await ownerIsLive(entry.owner, now, deps);
    if (alive) {
      result.push({
        resource: entry.resource,
        provider: entry.provider,
        dispatchId: entry.dispatchId,
        pid: entry.pid,
        lastMs: entry.lastMs,
      });
    }
  }
  result.sort((a, b) => b.lastMs - a.lastMs);
  return result;
}

// ---------------------------------------------------------------------------
// Async work registry (async-work-visibility SPEC 2026-10-28 §1)
// ---------------------------------------------------------------------------

/** The lane state tokens a `note` may start with (§1.2). */
export const ASYNC_WORK_STATES = ['started', 'running', 'blocked', 'done', 'failed', 'escalated'] as const;
export type AsyncWorkState = (typeof ASYNC_WORK_STATES)[number];

/** The observation `provider` a lane writer stamps — written only by the lane
 *  script; `detectBusProvider` never emits it (§1.2). */
export const ASYNC_LANE_PROVIDER = 'lane';
/** `dispatchId` prefix: `lane-<laneId>`. `writerForDispatch` turns it into the
 *  file `dispatch-lane-<laneId>.jsonl`, which matches the existing dispatch-file
 *  prune arm — a dead lane's file is reaped for free (§3.3, Option A). */
export const ASYNC_LANE_DISPATCH_PREFIX = 'lane-';
/** §5.2's sub-token: `failed:escalate:<brief>` (route it) vs
 *  `failed:halt:<brief>` (a FAIL/BLOCKED verdict the operator reviews). */
const ASYNC_NOTE_SUB_TOKENS = new Set(['escalate', 'halt']);

/** One lane's current async work (§1.3). */
export interface AsyncWorkRow {
  /** `<laneId>` — the lane's `LANE_LOG_DIR` basename. */
  laneId: string;
  /** `LANE_TASK_ID` as stamped into the note; null when the lane ran bare. */
  taskId: string | null;
  /** The brief basename currently being worked; null between briefs. */
  brief: string | null;
  /** The newest state token. */
  state: AsyncWorkState;
  /** ts of the oldest in-window record for this lane run (the STARTUP line). */
  startedAt: string;
  /** ts of the newest state-token record — the input to the consumers'
   *  `stalled` derivation (§4.1: `now - lastTransitionAt > 15 min`). */
  lastTransitionAt: string;
  pid: number | null;
  /** `ownerIsLive` Rule 1 over the synthetic lane owner (§3.2): the dispatch
   *  file must be fresh (<6 h) and its pid alive. A dead or stale lane reads
   *  `live: false` — the only field that changes when the lane shell dies. */
  live: boolean;
  /** The raw `note` token, verbatim. The escalation router (§5.2) needs it to
   *  tell `failed:escalate:<brief>` from `failed:halt:<brief>` — the parsed
   *  `state` alone cannot distinguish them. */
  note: string;
  /** The launching worker recorded on this lane's STARTED row (WP-3,
   *  2026-11-03 — `pa run-tracked --launched-by`, defaulted from
   *  PA_WORKER_CLI). The conversation dispatch decision pins the wake to it.
   *  null when the lane wrote no launcher (lane.sh rows, bare runs).
   *  Optional in the TYPE only so consumer fixtures compile untouched —
   *  readLiveAsyncWork always populates it. */
  launchedBy?: string | null;
  /** ts of the NEWEST `started`-token record in the window (WP-I,
   *  2026-11-05) — the relaunch witness. A crashed-then-relaunched run under
   *  the same lane dir writes a NEWER `started` line, while `startedAt` stays
   *  the oldest in-window record; the unbound-run adoption dedup compares this
   *  field against its stored witness to tell a new run from the same run.
   *  null when no `started` record is in the window. Optional in the TYPE (the
   *  `launchedBy` convention) — readLiveAsyncWork always populates it. */
  lastStartedAt?: string | null;
  /** First task id (`vi-<hex>` or `tt-<hex>`) named by ANY state token of this run in the window
   *  (2026-11-08, adoption-race fix): the row's own `taskId` reads only the NEWEST
   *  token, and lane.sh's `started`/`done`/`escalated` tokens carry none, so a bound
   *  lane reads taskId null at those moments. null = no token ever named a task.
   *  Optional in the TYPE (the `launchedBy` convention); readLiveAsyncWork always
   *  populates it. */
  boundTaskId?: string | null;
}

/** The note grammar of §1.3 (`state[:<LANE_TASK_ID>][:<brief>]`), widened by
 *  two shapes the writer itself emits and the spec's strict form cannot match:
 *  `state::<brief>` (a lane launched without `LANE_TASK_ID`, §2.1) and
 *  `state:<sub-token>:<brief>` (§5.2). Both are handled by the fallback below. */
const ASYNC_NOTE_RE = /^(started|running|blocked|done|failed|escalated)(?::(vi-[0-9a-f]+))?(?::([^:]+))?$/;

function isAsyncWorkState(token: string): token is AsyncWorkState {
  return (ASYNC_WORK_STATES as readonly string[]).includes(token);
}

/** `note` → state/taskId/brief, or null when the line carries no state token
 *  (then it is not a state transition and the lane's row ignores it). */
function parseAsyncNote(note: string | undefined): { state: AsyncWorkState; taskId: string | null; brief: string | null } | null {
  if (!note) return null;
  const strict = ASYNC_NOTE_RE.exec(note);
  if (strict) {
    const taskId = strict[2] ?? null;
    const rawBrief = strict[3] ?? null;
    // `failed:halt` — the strict form reads a lone sub-token as a brief; it is
    // the §5.2 sub-token, not a brief name.
    const brief = taskId === null && rawBrief !== null && ASYNC_NOTE_SUB_TOKENS.has(rawBrief) ? null : rawBrief;
    return { state: strict[1] as AsyncWorkState, taskId, brief };
  }
  const parts = note.split(':');
  const state = parts[0];
  if (!isAsyncWorkState(state)) return null;
  // Drop the empty middle field of `state::<brief>` before reading positionally.
  const rest = parts.slice(1);
  if (rest[0] === '') rest.shift();
  let taskId: string | null = null;
  if (rest[0] !== undefined && /^vi-[0-9a-f]+$/.test(rest[0])) taskId = rest.shift() ?? null;
  // A lone sub-token is the whole payload (`failed:halt`) — not a brief.
  if (rest.length === 1 && ASYNC_NOTE_SUB_TOKENS.has(rest[0])) return { state, taskId, brief: null };
  return { state, taskId, brief: rest.length > 0 ? rest[rest.length - 1] : null };
}

/** One lane record — the `source`/`provider`/path markers of §1.2. The reader
 *  keys on these, never on the filename (§3.3). */
function isAsyncLaneRecord(rec: ObservationRecord): boolean {
  return (
    rec.provider === ASYNC_LANE_PROVIDER &&
    rec.paths.length > 0 &&
    rec.paths[0].startsWith(`${DISPATCH_IDENTITY_PREFIX}${ASYNC_LANE_DISPATCH_PREFIX}`)
  );
}

function asyncLaneIdFromDispatchId(dispatchId: string): string {
  return dispatchId.startsWith(ASYNC_LANE_DISPATCH_PREFIX)
    ? dispatchId.slice(ASYNC_LANE_DISPATCH_PREFIX.length)
    : dispatchId;
}

/**
 * The ONE queryable registry of live async work (§1.3): one row per lane, with
 * the lane's newest state token. Both consumers — the voice-inbox API endpoint
 * (§4) and the escalation router (§5) — call this.
 *
 * `readObserved` (step 1 of §1.3) supplies discovery: it is already repo- and
 * window-filtered, and it keys the lane's identity path (`@dispatch:lane-*`).
 * It COLLAPSES each (path, owner) to the newest ts, though, so the group's line
 * history — which `startedAt` needs — comes from the lane's own file
 * (`writerForDispatch` → `dispatch-lane-<laneId>.jsonl`).
 */
export async function readLiveAsyncWork(
  now: number = Date.now(),
  opts: { windowMs?: number; deps?: LiveOwnerDeps } = {},
): Promise<AsyncWorkRow[]> {
  const windowMs = opts.windowMs ?? AWARENESS_WINDOW_MS;
  const deps = opts.deps ?? {};
  const observed = await readObserved(now, { windowMs });

  const laneOwners = new Map<string, ObservationOwner>();
  for (const e of observed) {
    if (e.owner.provider !== ASYNC_LANE_PROVIDER) continue;
    if (!e.path.startsWith(`${DISPATCH_IDENTITY_PREFIX}${ASYNC_LANE_DISPATCH_PREFIX}`)) continue;
    if (!e.owner.dispatchId) continue; // unresolvable to a file — not a lane
    if (!laneOwners.has(e.owner.dispatchId)) laneOwners.set(e.owner.dispatchId, e.owner);
  }

  const rows: AsyncWorkRow[] = [];
  for (const [dispatchId, owner] of laneOwners) {
    const records = await readObservationFile(observationFilePath(writerForDispatch(dispatchId)));
    const laneRecords = records.filter((rec) => {
      if (!isAsyncLaneRecord(rec)) return false;
      const ts = Date.parse(rec.ts);
      return Number.isFinite(ts) && ts >= now - windowMs && ts <= now + 60_000;
    });
    if (laneRecords.length === 0) continue; // file pruned/vanished mid-scan
    laneRecords.sort((a, b) => Date.parse(a.ts) - Date.parse(b.ts));

    // The newest record that carries a state token is the lane's current state;
    // an unparseable tail (a hand-edited or truncated line) must not hide a
    // lane that has a perfectly good earlier transition.
    let current: ObservationRecord | null = null;
    let parsed: ReturnType<typeof parseAsyncNote> = null;
    for (let i = laneRecords.length - 1; i >= 0; i--) {
      const p = parseAsyncNote(laneRecords[i].note);
      if (p) {
        current = laneRecords[i];
        parsed = p;
        break;
      }
    }
    if (!current || !parsed) continue;

    // WP-3 launcher pin (2026-11-03): the launching worker rides the STARTED
    // row, not the newest token row — a terminal transition must never hide
    // it (the wake fires minutes after the `done` row).
    const startedRecord = laneRecords.find(
      (rec) => parseAsyncNote(rec.note)?.state === 'started' && typeof rec.launchedBy === 'string',
    );

    // WP-I relaunch witness (2026-11-05): the NEWEST started-token record in
    // the window — scanned newest-first, unlike `startedAt`'s oldest-record.
    let lastStartedAt: string | null = null;
    for (let i = laneRecords.length - 1; i >= 0; i--) {
      if (parseAsyncNote(laneRecords[i].note)?.state === 'started') {
        lastStartedAt = laneRecords[i].ts;
        break;
      }
    }

    let boundTaskId: string | null = null;
    for (const rec of laneRecords) {
      // vi- via the grammar; tt- (topic-task) ids ride the raw note — the strict
      // grammar reads vi- only, and a tt-bound lane is just as bound.
      const t = parseAsyncNote(rec.note)?.taskId ?? /(?:^|:)((?:tt|vi)-[0-9a-f]+)(?=:|$)/.exec(rec.note ?? '')?.[1];
      if (t) { boundTaskId = t; break; }
    }

    const pid = current.pid ?? null;
    const live = await ownerIsLive(
      {
        session: owner.session,
        provider: ASYNC_LANE_PROVIDER,
        source: 'window',
        dispatchId,
        ...(pid !== null ? { pid } : {}),
      },
      now,
      deps,
    );

    rows.push({
      laneId: asyncLaneIdFromDispatchId(dispatchId),
      taskId: parsed.taskId,
      brief: parsed.brief,
      state: parsed.state,
      startedAt: laneRecords[0].ts,
      lastTransitionAt: current.ts,
      pid,
      live,
      note: current.note ?? '',
      launchedBy: typeof startedRecord?.launchedBy === 'string' ? startedRecord.launchedBy : null,
      lastStartedAt,
      boundTaskId,
    });
  }

  rows.sort((a, b) => Date.parse(b.startedAt) - Date.parse(a.startedAt));
  return rows;
}

/**
 * Returns task IDs from async-work registry rows that are in a TERMINAL state
 * (done/failed/escalated/halt) and whose last transition was within the given
 * time window (default 30 minutes). These are runs that have ENDED recently —
 * the completion wake owns their turns for this window.
 *
 * This is the shared exclusion used by both the Telegram thread executor and
 * the PWA lane adapter to prevent a parked task from being treated as
 * "resumable" or "exhausted" while its tracked run's completion wake is still
 * expected to fire (WP-1, 2026-11-09).
 */
export async function recentlyEndedTrackedTaskIds(
  now: number = Date.now(),
  windowMs: number = 30 * 60 * 1000
): Promise<Set<string>> {
  try {
    const rows = await readLiveAsyncWork(now, { windowMs: AWARENESS_WINDOW_MS });
    const ids = new Set<string>();
    const terminalStates = new Set(['done', 'failed', 'escalated', 'halt']);
    for (const row of rows ?? []) {
      if (!row.taskId) continue;
      if (!terminalStates.has(row.state)) continue;
      const lastTransition = Date.parse(row.lastTransitionAt);
      if (!Number.isFinite(lastTransition)) continue;
      if (now - lastTransition <= windowMs) {
        ids.add(row.taskId);
      }
    }
    return ids;
  } catch {
    return new Set<string>();
  }
}

// ---------------------------------------------------------------------------
// Fold + prune (§4.3)
// ---------------------------------------------------------------------------

export async function foldObservationLines(
  lines: ObservationRecord[],
  opts: { source: 'observation-fold' | 'window-fold'; ts?: string; ownerTopic?: string | null },
): Promise<number> {
  interface Group {
    owner: ObservationOwner;
    paths: Set<string>;
    maxTs: number;
  }
  const groups = new Map<string, Group>();
  for (const rec of lines) {
    const owner: ObservationOwner = {
      session: rec.session,
      provider: rec.provider,
      source: rec.source,
      ...(rec.bus !== undefined ? { bus: rec.bus } : {}),
      ...(rec.pid !== undefined ? { pid: rec.pid } : {}),
      ...(rec.dispatchId !== undefined ? { dispatchId: rec.dispatchId } : {}),
    };
    const ok = ownerKey(owner);
    let g = groups.get(ok);
    if (!g) {
      g = { owner, paths: new Set(), maxTs: 0 };
      groups.set(ok, g);
    }
    const t = Date.parse(rec.ts);
    if (Number.isFinite(t) && t > g.maxTs) g.maxTs = t;
    for (const p of rec.paths) {
      if (p.startsWith(DISPATCH_IDENTITY_PREFIX)) continue;
      g.paths.add(p);
    }
  }

  let written = 0;
  for (const g of groups.values()) {
    if (g.paths.size === 0) continue;
    const ts = opts.ts ?? new Date(g.maxTs || Date.now()).toISOString();
    const ownerTopic = opts.ownerTopic !== undefined ? opts.ownerTopic : ownerTopicFromSession(g.owner.session);
    const n = await appendOrphanRecord({
      ts,
      paths: [...g.paths],
      owner_session: g.owner.session,
      owner_topic: ownerTopic,
      owner_bus: g.owner.bus ?? null,
      owner_pid: g.owner.pid ?? null,
      owner_dispatch_id: g.owner.dispatchId ?? null,
      owner_provider: g.owner.provider,
      source: opts.source,
      released_at: null,
      kind: 'attribution',
    });
    written += n;
  }
  return written;
}

function isRetryableFsError(err: unknown): boolean {
  const code = (err as NodeJS.ErrnoException | undefined)?.code;
  return code === 'EPERM' || code === 'EBUSY' || code === 'EACCES';
}

function delay(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/** Splits a renamed file's raw lines into (fold-worthy) old records and
 *  young raw-line text, by the 2 h awareness window. Malformed lines are
 *  treated as young (never dropped, never folded). */
function splitOldYoung(raw: string, now: number): { oldRecords: ObservationRecord[]; youngLines: string[] } {
  const rawLines = raw.split('\n').filter((l) => l.trim());
  const oldRecords: ObservationRecord[] = [];
  const youngLines: string[] = [];
  for (const line of rawLines) {
    let obj: Record<string, unknown> | null = null;
    try {
      obj = JSON.parse(line) as Record<string, unknown>;
    } catch {
      obj = null;
    }
    let ts: number | null = null;
    if (obj && typeof obj.ts === 'string') {
      const t = Date.parse(obj.ts);
      if (Number.isFinite(t)) ts = t;
    }
    if (ts !== null && now - ts > AWARENESS_WINDOW_MS) {
      if (obj && isObservationRecordShape(obj)) oldRecords.push(parseObservationLine(obj));
      // else: unparseable "old-looking" line — extremely unlikely (ts parsed
      // but shape invalid); still counts as old, simply not fold-able, and
      // is dropped rather than re-appended (matches the ledger's "malformed
      // lines are skipped" precedent). Left out of both lists deliberately.
    } else {
      youngLines.push(line);
    }
  }
  return { oldRecords, youngLines };
}

async function foldLeftoverIntoBase(leftoverPath: string, basePath: string, now: number): Promise<number> {
  let raw: string;
  try {
    raw = await readFile(leftoverPath, 'utf8');
  } catch {
    return 0;
  }
  const { oldRecords, youngLines } = splitOldYoung(raw, now);
  let folded = 0;
  try {
    folded = await foldObservationLines(oldRecords, { source: 'observation-fold' });
    if (youngLines.length > 0) {
      await mkdir(dirname(basePath), { recursive: true });
      await appendFile(basePath, youngLines.map((l) => l + '\n').join(''), 'utf8');
    }
  } catch (err) {
    log('warn', 'observations', 'leftover fold failed; re-appending every line to the base file', {
      leftoverPath,
      error: String(err),
    });
    await mkdir(dirname(basePath), { recursive: true });
    const rawLines = raw.split('\n').filter((l) => l.trim());
    await appendFile(basePath, rawLines.map((l) => l + '\n').join(''), 'utf8');
    folded = 0;
  }
  try {
    await unlink(leftoverPath);
  } catch {
    // best-effort
  }
  return folded;
}

export async function pruneObservations(opts: {
  now: number;
  deps?: LiveOwnerDeps & { renameFn?: typeof rename };
}): Promise<{ folded: number; filesDeleted: number; skippedBusy: number }> {
  const now = opts.now;
  const deps = opts.deps ?? {};
  const isProcessAliveFn = deps.isProcessAliveFn ?? isProcessAlive;
  const renameFn = deps.renameFn ?? rename;

  const dir = observationsDir();
  let entries: string[];
  try {
    entries = await readdir(dir);
  } catch {
    return { folded: 0, filesDeleted: 0, skippedBusy: 0 };
  }

  let folded = 0;
  let filesDeleted = 0;
  let skippedBusy = 0;

  // Step 1: leftovers from a crashed prior run, older than 10 minutes.
  for (const name of entries) {
    const m = LEFTOVER_RE.exec(name);
    if (!m) continue;
    const ms = Number(m[2]);
    if (!Number.isFinite(ms) || now - ms <= PRUNE_LEFTOVER_MS) continue;
    const leftoverPath = join(dir, name);
    const basePath = join(dir, m[1]);
    folded += await foldLeftoverIntoBase(leftoverPath, basePath, now);
  }

  let currentEntries: string[];
  try {
    currentEntries = await readdir(dir);
  } catch {
    return { folded, filesDeleted, skippedBusy };
  }

  for (const name of currentEntries) {
    if (LEFTOVER_RE.test(name)) continue; // handled above, or too young — the next run's job
    if (!OBSERVATION_FILE_RE.test(name)) continue;
    const file = join(dir, name);

    if (/^dispatch-.+\.jsonl$/.test(name)) {
      // Step 2: dispatch files — fold whole once dead or stale.
      let records: ObservationRecord[];
      try {
        records = await readObservationFileStrict(file);
      } catch (err) {
        // Unreadable ≠ empty: folding [] and unlinking would lose every line
        // (and make a live window read settled). Retry on the next run.
        log('warn', 'observations', 'dispatch file unreadable; kept for the next run', { file, error: String(err) });
        continue;
      }
      const pidLine = records.find((r) => r.pid !== undefined);
      const pid = pidLine?.pid;
      let mtimeMs: number;
      try {
        mtimeMs = (await stat(file)).mtimeMs;
      } catch {
        continue; // vanished mid-scan
      }
      const live = pid !== undefined && isProcessAliveFn(pid) && now - mtimeMs <= DISPATCH_FILE_STALE_MS;
      if (live) continue;
      try {
        folded += await foldObservationLines(records, { source: 'window-fold' });
        await unlink(file);
        filesDeleted++;
      } catch (err) {
        log('warn', 'observations', 'dispatch file fold failed; keeping the file', { file, error: String(err) });
      }
      continue;
    }

    // Step 3: every other *.jsonl — per-line age split, rename-first.
    let raw: string;
    try {
      raw = await readFile(file, 'utf8');
    } catch {
      continue;
    }
    const rawLines = raw.split('\n').filter((l) => l.trim());
    const hasOld = rawLines.some((line) => {
      try {
        const obj = JSON.parse(line) as { ts?: unknown };
        const t = typeof obj.ts === 'string' ? Date.parse(obj.ts) : NaN;
        return Number.isFinite(t) && now - t > AWARENESS_WINDOW_MS;
      } catch {
        return false;
      }
    });
    if (!hasOld) continue; // step 4 sweeps genuinely-empty aged files separately

    const renamed = `${file}.prune-${now}`;
    let renameOk = false;
    for (let attempt = 0; attempt < PRUNE_RENAME_RETRIES; attempt++) {
      try {
        await renameFn(file, renamed);
        renameOk = true;
        break;
      } catch (err) {
        if (!isRetryableFsError(err)) break;
        await delay(PRUNE_RENAME_RETRY_MS);
      }
    }
    if (!renameOk) {
      skippedBusy++;
      continue;
    }

    let s1 = 0;
    try {
      s1 = (await stat(renamed)).size;
    } catch {
      s1 = 0;
    }
    let rawAtRename: string;
    try {
      rawAtRename = await readFile(renamed, 'utf8');
    } catch (err) {
      // Never treat an unreadable working copy as empty — unlinking it below
      // would drop every line. Leave it: readers still read `.prune-<ms>`
      // siblings, and step 1 re-processes it once it is 10 minutes old.
      log('warn', 'observations', 'renamed observation file unreadable; left for the leftover pass', {
        file: renamed,
        error: String(err),
      });
      continue;
    }
    const { oldRecords, youngLines } = splitOldYoung(rawAtRename, now);

    let foldOk = true;
    try {
      folded += await foldObservationLines(oldRecords, { source: 'observation-fold' });
    } catch (err) {
      foldOk = false;
      log('warn', 'observations', 'observation fold failed; keeping the file as-is', { file, error: String(err) });
    }

    if (!foldOk) {
      // Re-append what the RENAMED file held (not the pre-rename read above):
      // a line appended between that read and the rename lives only there.
      const renamedLines = rawAtRename.split('\n').filter((l) => l.trim());
      await appendFile(file, renamedLines.map((l) => l + '\n').join(''), 'utf8');
    } else {
      // Creates the file even with zero young lines — a truly empty file is
      // swept in step 4 once it ages past the window.
      await appendFile(file, youngLines.length > 0 ? youngLines.map((l) => l + '\n').join('') : '', 'utf8');
    }

    // Tail re-check: a POSIX writer whose fd outlived the rename may append
    // more bytes to the same inode after our read above.
    try {
      const s2 = await stat(renamed).then((st) => st.size).catch(() => -1);
      if (s2 > s1) {
        const raw2 = await readFile(renamed, 'utf8').catch(() => '');
        if (raw2.length > rawAtRename.length) {
          const extra = raw2.slice(rawAtRename.length);
          const extraLines = extra.split('\n').filter((l) => l.trim());
          if (extraLines.length > 0) {
            await appendFile(file, extraLines.map((l) => l + '\n').join(''), 'utf8');
          }
        }
      }
    } catch {
      // best-effort
    }
    await unlink(renamed).catch(() => {});
  }

  // Step 4: unlink 0-byte *.jsonl files whose mtime is older than the window.
  let finalEntries: string[];
  try {
    finalEntries = await readdir(dir);
  } catch {
    finalEntries = [];
  }
  for (const name of finalEntries) {
    if (LEFTOVER_RE.test(name)) continue;
    if (!OBSERVATION_FILE_RE.test(name)) continue;
    const file = join(dir, name);
    try {
      const st = await stat(file);
      if (st.size === 0 && now - st.mtimeMs > AWARENESS_WINDOW_MS) {
        await unlink(file);
        filesDeleted++;
      }
    } catch {
      continue;
    }
  }

  return { folded, filesDeleted, skippedBusy };
}
