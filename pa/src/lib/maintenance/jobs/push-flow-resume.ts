import { spawn } from 'child_process';
import { readdirSync, readFileSync } from 'fs';
import { join } from 'path';
import { paHome } from '../../../paths.js';
import { resolveRepos, type RepoEntry } from '../../git-repo-set.js';
import type {
  MaintenanceJob,
  MaintenanceJobContext,
  MaintenanceJobResult,
} from '../types.js';

/**
 * push-flow-resume (pdur wave, 2026-11-23; spec plans/2026-11-23-push-flow-durable-SPEC.md §4.7).
 *
 * The deterministic nightly push flow keeps a per-run journal with a 60 s
 * heartbeat, in a per-pair dir since spec 2.8 (`<PA_HOME>/push-flow-journal/
 * <repo>.<flow>/<runId>.json` — `framework.release`, `framework.backup`,
 * `profile.backup`). When the runner process dies mid-flow (OOM kill, reboot,
 * cap breach), the journal keeps its heartbeat-stale `running`/`judgment`/`rerun`
 * doc — this job scans EVERY pair dir and respawns the WRAPPER in resume mode
 * (`push-cadence.mjs --repo <r> --flow <f> --resume <journalPath> --repo-root
 * <root>`) so the run continues from its first incomplete step, same night.
 * The pair dir names the repo/flow; a pair whose repo is not in this install's
 * repo set is a `unknown-repo` skip, never a dispatch at the wrong root.
 *
 * Every guard return is a skip record, never a throw (the end-of-day arm's
 * shape). The job NEVER writes journal files and NEVER pages: recovery work
 * must not shed (`shedWhenDegraded: false`), and a spawn it cannot launch is
 * recorded, not raised.
 */

export interface PushFlowResumeDeps {
  readdirFn?: typeof readdirSync;
  readFileFn?: typeof readFileSync;
  spawnFn?: typeof spawn;
  paHomeFn?: () => string;
  repoRootFn?: () => Promise<string>;
  /** WP-13: replaces the whole repo set (two-root tests). Wins over `repoRootFn`. */
  repoSetFn?: () => Promise<RepoEntry[]>;
  nowFn?: () => number;
}

/** A heartbeat older than this is stale — the runner is dead (spec §4.7: 10 min,
 *  well past the runner's 60 s heartbeat but well under the 15 min job cadence). */
const STALE_HEARTBEAT_MS = 600_000;

/** Only tonight's runs are recoverable — a yesterday journal is stale state the
 *  next nightly dispatch supersedes anyway. */
const MAX_RUN_AGE_MS = 86_400_000;

/** Journal dirs are named `<repo>.<flow>` (spec 2.8); anything else at the
 *  journal root (a stray file, an old flat layout's leftovers) is not a pair. */
const PAIR_DIR_RE = /^(framework|profile)\.(backup|release)$/;

/** In-flight statuses: anything terminal (or unparseable) is never resumed. */
const RESUMABLE_STATUSES = new Set(['running', 'judgment', 'rerun']);

/** A parsed journal file with its path. Corrupt files never reach this list. */
interface ParsedJournal {
  path: string;
  doc: Record<string, unknown>;
}

function finiteNumber(v: unknown): number | undefined {
  return typeof v === 'number' && Number.isFinite(v) ? v : undefined;
}

/** Tolerant scan of the journal dir: only `*.json` (the runner tees `-gate.log`
 *  / `-judge.log` siblings INTO this dir — never parsed as journals), tolerant
 *  parse (a corrupt file is a tolerated skip, never a throw). Returns
 *  `undefined` ONLY when the dir itself is unreadable/missing (no run has ever
 *  started on this install) — an existing dir with zero parseable journals is
 *  an empty list, not `undefined`. */
function readJournals(
  dir: string,
  readdirDep: typeof readdirSync,
  readFileDep: typeof readFileSync,
): ParsedJournal[] | undefined {
  let names: string[];
  try {
    names = readdirDep(dir);
  } catch {
    return undefined;
  }
  const out: ParsedJournal[] = [];
  for (const name of names.sort()) {
    if (!name.endsWith('.json')) continue;
    try {
      const parsed: unknown = JSON.parse(readFileDep(join(dir, name), 'utf8'));
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
        out.push({ path: join(dir, name), doc: parsed as Record<string, unknown> });
      }
    } catch {
      /* corrupt/unreadable — tolerated skip */
    }
  }
  return out;
}

/** Candidate filter — the spec §4.7 formula verbatim: in-flight status AND
 *  started within 24 h AND heartbeat stale > 10 min. (The heartbeat freshness
 *  is ALSO re-checked on the picked candidate below — belt-and-braces per the
 *  spec's skip list, unreachable through this filter by construction.) */
function isResumableCandidate(doc: Record<string, unknown>, now: number): boolean {
  const status = doc.status;
  if (typeof status !== 'string' || !RESUMABLE_STATUSES.has(status)) return false;
  const startedAtMs = finiteNumber(doc.startedAtMs);
  if (startedAtMs === undefined) return false;
  const age = now - startedAtMs;
  if (age < 0 || age > MAX_RUN_AGE_MS) return false;
  const heartbeatAtMs = finiteNumber(doc.heartbeatAtMs);
  if (heartbeatAtMs === undefined) return false;
  return now - heartbeatAtMs > STALE_HEARTBEAT_MS;
}

/**
 * The job body. Skips: `no-journal` (no dir / nothing readable), `no-candidate`
 * (no stale in-flight run in the 24 h window), `heartbeat-fresh` (the newest
 * in-flight journal is alive — the runner is mid-step, never double-spawn),
 * `superseded` (a NEWER journal exists — tonight's fresh dispatch is its own
 * recovery). Returns `touched: 1` + the resumed runId on the one spawn case.
 */
export async function runPushFlowResume(
  ctx: MaintenanceJobContext,
  deps?: PushFlowResumeDeps,
): Promise<MaintenanceJobResult> {
  const now = deps?.nowFn?.() ?? ctx.now;
  const homeDir = deps?.paHomeFn?.() ?? paHome();
  const journalDir = join(homeDir, 'push-flow-journal');
  const readdirDep = deps?.readdirFn ?? readdirSync;
  const readFileDep = deps?.readFileFn ?? readFileSync;
  const spawnDep = deps?.spawnFn ?? spawn;

  // 1. Every pair dir under the journal root. A missing root (no run has ever
  //    started on this install) is `no-journal`; an empty/unpair-shaped root is
  //    `no-candidate`.
  let pairDirs: string[];
  try {
    pairDirs = readdirDep(journalDir).filter((name) => PAIR_DIR_RE.test(name)).sort();
  } catch {
    return { touched: 0, detail: { skipped: 'no-journal' } };
  }
  if (pairDirs.length === 0) {
    return { touched: 0, detail: { skipped: 'no-candidate' } };
  }

  // 2. The newest stale candidate across the pair dirs (one resume per pass, as
  //    §4.7; the per-pair guards below run against ITS OWN dir only).
  let best:
    | { pair: string; journals: ParsedJournal[]; target: ParsedJournal }
    | undefined;
  for (const pair of pairDirs) {
    const journals = readJournals(join(journalDir, pair), readdirDep, readFileDep) ?? [];
    const candidates = journals.filter((j) => isResumableCandidate(j.doc, now));
    if (candidates.length === 0) continue;
    const target = [...candidates].sort(
      (a, b) => (finiteNumber(b.doc.startedAtMs) ?? 0) - (finiteNumber(a.doc.startedAtMs) ?? 0),
    )[0];
    const startedMs = finiteNumber(target.doc.startedAtMs) ?? 0;
    if (!best || startedMs > (finiteNumber(best.target.doc.startedAtMs) ?? 0)) {
      best = { pair, journals, target };
    }
  }
  if (!best) {
    return { touched: 0, detail: { skipped: 'no-candidate' } };
  }
  const { journals, target } = best;

  // The double-spawn guard: if ANY journal in the SAME pair dir started later
  // than the candidate, a fresh run is in flight (it reads as a non-candidate
  // only via its fresh heartbeat) — it supersedes the stale sibling.
  const targetStartedAtMs = finiteNumber(target.doc.startedAtMs) ?? 0;
  const newestStartedAtMs = journals.reduce((max, j) => {
    const st = finiteNumber(j.doc.startedAtMs);
    return st !== undefined && st > max ? st : max;
  }, targetStartedAtMs);
  if (newestStartedAtMs > targetStartedAtMs) {
    return { touched: 0, detail: { skipped: 'superseded' } };
  }

  // By construction the candidate's heartbeat is stale, but the fresh-heartbeat
  // skip is kept explicit on its own return shape for the single-journal case
  // audit trail (R2 pins it).
  const heartbeatAtMs = finiteNumber(target.doc.heartbeatAtMs) ?? now;
  if (now - heartbeatAtMs <= STALE_HEARTBEAT_MS) {
    return { touched: 0, detail: { skipped: 'heartbeat-fresh' } };
  }

  const journalPath = target.path;
  const runId = typeof target.doc.runId === 'string' ? target.doc.runId : journalPath;
  // Spec 2.9: the pair dir names the repo/flow (never the journal doc — a
  // pre-2.8 flat journal carries no pair at all). The wrapper script is a
  // framework asset (always F-relative); cwd is the pair's own repo root.
  const [repoId, flowName] = best.pair.split('.');
  const repos = await resolveRepos(__filename, { repoSetFn: deps?.repoSetFn, repoRootFn: deps?.repoRootFn });
  const scriptRoot = repos[0].root;
  const pairRepo: RepoEntry | undefined = repos.find((r) => r.id === repoId);
  if (!pairRepo) {
    // A pair whose repo is not in this install's set (a foreign PA_HOME, a
    // retired profile) is a skip: never dispatch profile work at the root.
    return { touched: 0, detail: { skipped: 'unknown-repo' } };
  }

  try {
    const child = spawnDep(
      process.execPath,
      [
        join(scriptRoot, 'pa', 'scripts', 'push-cadence.mjs'),
        '--repo',
        repoId,
        '--flow',
        flowName,
        '--resume',
        journalPath,
        '--repo-root',
        pairRepo.root,
      ],
      {
        detached: true,
        windowsHide: true,
        stdio: 'ignore',
        cwd: pairRepo.root,
        // `env` REPLACES the child's environment: inherit the loop's own env
        // (PA_HOME of a non-default install, tool PATH). The wrapper derives the
        // pair state/log names from --repo/--flow itself — pinning the old flat
        // paths here would read the pre-2.8 files.
        env: { ...process.env },
      },
    );
    // Best-effort listener-only recording for the cannot-launch class (the
    // end-of-day arm's shape): neither listener holds the event loop open.
    try {
      child.on?.('error', (err: Error) => {
        console.error(`[push-flow-resume] resume spawn failed for ${runId}: ${err?.message ?? String(err)}`);
      });
    } catch {
      /* a minimal test double may not expose .on */
    }
    child.unref();
    return { touched: 1, detail: { resumed: runId, journal: journalPath } };
  } catch (err: unknown) {
    const message = err instanceof Error ? err.message : String(err);
    console.error(`[push-flow-resume] could not spawn resume wrapper for ${runId}: ${message}`);
    return { touched: 0, detail: { dispatchFailed: message } };
  }
}

export const pushFlowResumeJob: MaintenanceJob = {
  name: 'push-flow-resume',
  host: 'pa',
  everyMs: 900_000, // 15 min: a killed nightly push resumes within one cadence
  description:
    'Push-flow durability (pdur wave, 2026-11-23; per-pair layout, spec 2.9): scans every ' +
    '<PA_HOME>/push-flow-journal/<repo>.<flow>/ for the newest run whose heartbeat is stale (>10 min) with an ' +
    "in-flight status (running/judgment/rerun, started within 24 h) and respawns it DETACHED as push-cadence.mjs " +
    '--repo <r> --flow <f> --resume <journalPath> --repo-root <root>. A newer journal in the SAME pair dir ' +
    'supersedes (a fresh dispatch is its own recovery); a fresh heartbeat never double-spawns; a pair whose repo ' +
    'is not in this install\u2019s repo set is an unknown-repo skip. The job never writes journal files and never pages.',
  destructive: false,
  shedWhenDegraded: false, // recovery work must not shed
  targets: [], // respawns only — journal files are the runner's, never written here
  runWhen: 'always',
  run: runPushFlowResume,
};
