/**
 * rate-limit-autofix — hand a real classifier gap to the existing autonomous
 * code-fixer (`attemptCodeFix`) with a generated brief.
 *
 * rate_limit_digest.py writes one request file per gap signature;
 * rate_limit_parser_heal.py routes non-template requests here through
 * `runRateLimitAutofixCli`, which writes `<request>.outcome.json` beside the
 * request. The code-fixer's own gates stay authoritative (report-only class,
 * git-workflow lock, build + full test run, staged-set check, local commit,
 * no push). Commit-visible text carries only the redacted 100-char specimen:
 * the session excerpt stays in the request file under PA_HOME.
 */
import { writeFile, rename, readFile } from 'fs/promises';
import { basename } from 'path';
import { attemptCodeFix, type CodeFixOptions, type CodeFixResult } from '../code-fixer.js';
import type { DraftProposal } from '../types.js';
import type { FailureRecord } from '../failure-analyzer.js';
import { workerRateLimitFamily } from '../rate-limits.js';
import { paHome } from '../paths.js';
import { redactSecrets } from './redact.js';

export interface RateLimitFixRequest {
  signature: string;                                    // 12 hex chars
  worker: string;
  missReason: string;                                   // the replay's ledger reason
  specimen: string;                                     // missRaw, at most 100 chars
  entries: Array<{ timestamp: string; session_id?: string | null }>;  // at most 5, oldest first
  count: number;
  evidenceFound: boolean;
  excerpt: string;                                      // already redacted by the replay
}
export const RATE_LIMIT_CLASSIFIER_TARGET = 'rate-limit-classifier';
export const AUTOFIX_EXIT_TIMER_MS = 3 * 60 * 60 * 1000;

export function codeTargetForWorker(worker: string): string {
  switch (workerRateLimitFamily(worker)) {
    case 'claude': return 'pa/src/rate-limits-claude.ts';
    case 'gemini': return 'pa/src/rate-limits-gemini.ts';
    case 'codex': return 'pa/src/rate-limits-codex.ts';
    case 'devin': return 'pa/src/rate-limits-devin.ts';
    case 'opencode': return 'pa/src/rate-limits-opencode.ts';
    default: return 'pa/src/rate-limits.ts';
  }
}

/** Strip a trailing '.json', append '.outcome.json'. */
export function outcomePathFor(requestPath: string): string {
  return (requestPath.endsWith('.json') ? requestPath.slice(0, -5) : requestPath) + '.outcome.json';
}

export function buildRateLimitFixProposal(req: RateLimitFixRequest): { proposal: DraftProposal; evidence: FailureRecord[] } {
  const codeTarget = codeTargetForWorker(req.worker);
  const testFile = `pa/tests/${basename(codeTarget, '.ts')}.test.ts`;
  const specimen = String(redactSecrets(req.specimen));
  const reason = [
    `Rate-limit classifier gap for worker ${req.worker} (${req.missReason}, seen ${req.count} time(s)): replaying this refusal through classifyRateLimit records no cooldown.`,
    `Specimen: ${JSON.stringify(specimen)}.`,
    `Read $PA_HOME/logs/rate-limit-retrospective/autofix-${req.signature}.json first; it holds the session-evidence excerpt (PA_HOME is set in your environment).`,
    `Fix ${codeTarget} so classifyRateLimit returns a cooldown for this evidence, and add a regression test to ${testFile} (first line import './test-env-guard.js'; temp stateDir; frozen Date.now) that fails without the fix.`,
    // Without this sentence the brief demands a cooldown even for a refusal-shaped line
    // with no refusal behind it, inviting a text heuristic that fabricates cooldowns.
    'If the evidence shows no real rate-limit refusal, change nothing.',
  ].join(' ');
  const proposal: DraftProposal = {
    name: `rate-limit-autofix-${req.signature}`,
    reason,
    source_message_ids: [],
    frontmatter: {},
    prompt: '',
    target_skill: RATE_LIMIT_CLASSIFIER_TARGET,
    target_kind: 'subsystem',
    code_target: codeTarget,
    family: `rate-limit-parser:${req.signature}`,
  };
  const evidence: FailureRecord[] = req.entries.slice(0, 5).map((e) => ({
    skillName: RATE_LIMIT_CLASSIFIER_TARGET,
    error: `${req.missReason}: ${specimen}`,
    timestamp: e.timestamp,
    duration: 0,
    worker: req.worker,
  }));
  return { proposal, evidence };
}

export interface RateLimitAutofixDeps { attemptCodeFixFn?: typeof attemptCodeFix; }

/** The code-fixer's own "deferred 3 nights running" page stays silent here: the
 *  retrospective's single operator line (a fix that failed on two consecutive runs) is
 *  the only output this path may produce (operator, 2026-12-09). */
export const silentNotify: NonNullable<CodeFixOptions['notifyFn']> = async () => ({ sent: false, suppressed: true });

export async function runRateLimitAutofix(req: RateLimitFixRequest, deps?: RateLimitAutofixDeps): Promise<CodeFixResult> {
  const { proposal, evidence } = buildRateLimitFixProposal(req);
  return (deps?.attemptCodeFixFn ?? attemptCodeFix)(proposal, evidence, { notifyFn: silentNotify });
}

async function writeOutcome(
  requestPath: string,
  outcome: string,
  reason: string,
  commitHash: string | null,
): Promise<void> {
  const path = outcomePathFor(requestPath);
  const tmp = `${path}.tmp`;
  const body = {
    outcome,
    reason: String(redactSecrets(reason ?? '')).slice(0, 2000),
    commitHash,
    at: new Date().toISOString(),
  };
  await writeFile(tmp, JSON.stringify(body), 'utf8');
  await rename(tmp, path);
}

export async function runRateLimitAutofixCli(requestPath: string, deps?: RateLimitAutofixDeps): Promise<void> {
  // The brief points the worker at $PA_HOME/logs/...; on a default install PA_HOME is unset
  // (pa falls back to ~/.pa), so pin it for the worker this run spawns (verify 2026-12-09).
  if (!process.env.PA_HOME) process.env.PA_HOME = paHome();
  const timer = setTimeout(() => {
    void writeOutcome(requestPath, 'timeout', 'autofix exceeded 3h', null)
      .catch(() => undefined)
      .finally(() => process.exit(1));
  }, AUTOFIX_EXIT_TIMER_MS);
  try {
    let req: RateLimitFixRequest;
    try {
      req = JSON.parse(await readFile(requestPath, 'utf8')) as RateLimitFixRequest;
    } catch (e) {
      await writeOutcome(requestPath, 'error', String((e as Error).message ?? e), null);
      return;
    }
    try {
      const result = await runRateLimitAutofix(req, deps);
      await writeOutcome(requestPath, String(result.outcome), result.reason ?? '', result.commitHash ?? null);
    } catch (e) {
      await writeOutcome(requestPath, 'error', String((e as Error).message ?? e), null);
    }
  } finally {
    clearTimeout(timer);
  }
}
