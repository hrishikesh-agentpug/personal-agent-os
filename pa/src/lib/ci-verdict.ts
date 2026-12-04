/**
 * Environmental-CI-failure classification (2026-10-17, the Oct 14 infra-sweep F6 item).
 *
 * GitHub Actions on the private origin can be billing-blocked: every run dies in ~4s with
 * the check-run annotation "The job was not started because recent account payments have
 * failed or your spending limit needs to be increased" (verified live on run
 * 39006052721, 2026-10-17). That is an OPERATOR problem (fix billing), never evidence that
 * a pushed autonomous code fix is bad — but the self-improver loop is text-blind, so it
 * re-fixes/reverts/pages nightly off exactly this signal (the 2026-10-10..12 loop).
 *
 * This module is the ONE classifier for that class. Two entry points:
 *   - isEnvironmentalCIText: the annotation/reports text the chain actually sees in skill
 *     logs and alert bodies.
 *   - isEnvironmentalCIRun: the gh run-JSON shape — conclusion failure, run over in under
 *     CI_ENV_RUN_MAX_SECONDS, and no job that ever started a step (the "Detect affected
 *     paths" bootstrap job fails instantly with steps: []; everything else is skipped).
 * Both must agree with the annotation text when it is present — the text is the
 * authoritative discriminator; the shape is the fallback for runs whose annotations were
 * not fetched.
 *
 * Fail-toward-real direction (deliberate): any ambiguity classifies as NOT environmental,
 * so a real CI failure keeps today's revert/fix behavior byte-identical. Only the
 * annotation text itself (or the unambiguous jobs-never-started fast-fail shape) defers.
 */

/** Total budget for one post-push probe: the billing-blocked run dies in ~4s, so three
 *  bounded polls are ample; a run still undecided after this is treated as pending. */
export const CI_PROBE_POLL_ATTEMPTS = 3;
export const CI_PROBE_POLL_INTERVAL_MS = 5_000;
export const CI_PROBE_CALL_TIMEOUT_MS = 15_000;

/** A run that CONCLUDED within this many seconds and never started a step is the billing
 *  shape. Generous against clock skew, tight enough to exclude any real build+test run. */
export const CI_ENV_RUN_MAX_SECONDS = 60;

export type CiVerdict =
  | { kind: 'environmental'; runId?: number; annotation?: string }
  | { kind: 'real-failure'; runId?: number }
  | { kind: 'passed'; runId?: number }
  | { kind: 'pending' }
  | { kind: 'none' }
  // Recovery-probe verdicts (is the branch green NOW? — used to clear deferred states).
  | { kind: 'branch-green'; headSha?: string }
  | { kind: 'branch-red' };

/** The one regex pair. Both halves must match — "was not started" alone appears in
 *  ordinary queue-cancel text, and "spending limit" alone in ordinary billing UIs. */
const NOT_STARTED_RE = /job was not started/i;
const BILLING_RE = /payments have failed|spending limit/i;

/** True when `text` carries the billing annotation's two halves. */
export function isEnvironmentalCIText(text: string): boolean {
  if (!text) return false;
  return NOT_STARTED_RE.test(text) && BILLING_RE.test(text);
}

/** Minimal shape of one GitHub Actions job as `gh run view --json jobs` returns it. */
export interface CiRunJob {
  conclusion?: string | null;
  /** Steps the job actually started — `[]` on a job that never began (billing-blocked). */
  steps?: Array<unknown>;
}

export interface CiRunSummary {
  conclusion?: string | null;
  createdAt?: string;
  updatedAt?: string;
  jobs?: CiRunJob[];
  /** Check-run annotation messages, when the caller fetched them. */
  annotations?: string[];
}

/** True when the run looks billing-blocked. Order: annotation text (authoritative) →
 *  unambiguous shape (fast fail, zero started steps). Anything ambiguous is NOT
 *  environmental — a real failure must keep today's behavior. */
export function isEnvironmentalCIRun(run: CiRunSummary): boolean {
  if (run.conclusion !== 'failure') return false;

  const annotationHit = (run.annotations ?? []).some((a) => isEnvironmentalCIText(a));
  if (annotationHit) return true;

  // Shape fallback: run over fast AND no job ever started a step.
  const created = run.createdAt ? Date.parse(run.createdAt) : NaN;
  const updated = run.updatedAt ? Date.parse(run.updatedAt) : NaN;
  if (!Number.isFinite(created) || !Number.isFinite(updated)) return false;
  const durationSec = (updated - created) / 1000;
  if (durationSec < 0 || durationSec > CI_ENV_RUN_MAX_SECONDS) return false;

  const jobs = run.jobs ?? [];
  if (jobs.length === 0) return false;
  return jobs.every((j) => (j.steps ?? []).length === 0);
}

// ---------------------------------------------------------------------------
// Default probes. These ride the SAME injected ExecFn the code-fixer already uses, so
// test fakes intercept them (an unhandled-command throw is caught and degrades to
// 'none' — the pre-gate behavior). The code-fixer's runBody applies a wall-clock budget
// around the whole probe, so a wedged gh call cannot stall the nightly lane.
// ---------------------------------------------------------------------------

export type ExecFnLike = (command: string, options?: { cwd?: string }) => Promise<{ stdout: string; stderr: string }>;

function runWithTimeout(p: Promise<{ stdout: string; stderr: string }>, ms: number): Promise<{ stdout: string; stderr: string }> {
  let timer: NodeJS.Timeout | undefined;
  const timeout = new Promise<{ stdout: string; stderr: string }>((_, reject) => {
    timer = setTimeout(() => reject(new Error(`gh call timed out after ${ms}ms`)), ms);
  });
  // Clear the timer when either side settles first — an un-cleared one would keep the
  // event loop alive for the full budget after a fast result (tests, nightly lane exit).
  return Promise.race([p, timeout]).finally(() => clearTimeout(timer));
}

function parseJsonArray(stdout: string): Array<Record<string, unknown>> {
  try {
    const parsed: unknown = JSON.parse(stdout);
    return Array.isArray(parsed) ? parsed as Array<Record<string, unknown>> : [];
  } catch {
    return [];
  }
}

/**
 * Classify the CI verdict for a just-pushed commit. Polls `gh run list --commit` a few
 * times: a billing-blocked run concludes within seconds; a run still undecided after the
 * poll budget is 'pending' (no record, no behavior change); gh missing/erroring is
 * 'none'. A concluded failure that is NOT the environmental shape is 'real-failure'.
 *
 * NO CALLER since 2026-10-28: its only consumer was the code-fixer's post-push probe,
 * retired when the code-fixer stopped pushing (the daily cadence's push arm is the only
 * scheduled pusher and the push skill the only push mechanism, so no code path holds a
 * just-pushed sha). `probeLatestBranchCi` below is unaffected and still backs
 * `checkForRollbacks`' recovery arm.
 */
export async function probeCommitCiVerdict(commitHash: string, exec: ExecFnLike): Promise<CiVerdict> {
  for (let attempt = 0; attempt < CI_PROBE_POLL_ATTEMPTS; attempt++) {
    if (attempt > 0) await new Promise<void>((r) => setTimeout(r, CI_PROBE_POLL_INTERVAL_MS));
    let rows: Array<Record<string, unknown>>;
    try {
      const { stdout } = await runWithTimeout(
        exec(`gh run list --commit ${commitHash} --limit 5 --json databaseId,conclusion,createdAt,updatedAt,jobs`),
        CI_PROBE_CALL_TIMEOUT_MS,
      );
      rows = parseJsonArray(stdout);
    } catch {
      return { kind: 'none' };
    }
    const concluded = rows.find((r) => typeof r.conclusion === 'string' && r.conclusion !== '');
    if (!concluded) continue; // run not created yet, or still running — poll again
    const runId = typeof concluded.databaseId === 'number' ? concluded.databaseId : undefined;
    const summary: CiRunSummary = {
      conclusion: concluded.conclusion as string,
      createdAt: concluded.createdAt as string | undefined,
      updatedAt: concluded.updatedAt as string | undefined,
      jobs: (concluded.jobs ?? []) as CiRunJob[],
    };
    if (summary.conclusion === 'success') return { kind: 'passed', runId };
    return isEnvironmentalCIRun(summary)
      ? { kind: 'environmental', runId }
      : { kind: 'real-failure', runId };
  }
  return { kind: 'pending' };
}

/**
 * Recovery probe: is the branch green as of its latest concluded run? A green HEAD that
 * post-dates the outage verifies every landed fix beneath it, so deferred states clear.
 */
export async function probeLatestBranchCi(branch: string, exec: ExecFnLike): Promise<CiVerdict> {
  try {
    const { stdout } = await runWithTimeout(
      exec(`gh run list --branch ${branch} --limit 1 --json conclusion,headSha`),
      CI_PROBE_CALL_TIMEOUT_MS,
    );
    const rows = parseJsonArray(stdout);
    const latest = rows[0];
    if (!latest || typeof latest.conclusion !== 'string') return { kind: 'none' };
    return latest.conclusion === 'success'
      ? { kind: 'branch-green', headSha: typeof latest.headSha === 'string' ? latest.headSha : undefined }
      : { kind: 'branch-red' };
  } catch {
    return { kind: 'none' };
  }
}
