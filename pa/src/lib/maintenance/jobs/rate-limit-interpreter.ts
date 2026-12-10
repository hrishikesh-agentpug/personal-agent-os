/**
 * rate-limit-interpreter — declared maintenance job (SPEC WP-B1, 2026-09-21).
 *
 * Thin wrapper over `lib/rate-limit-interpret.ts`: resolves the per-sweep ask
 * cap from `PA_RATE_LIMIT_INTERPRET_MAX_PER_SWEEP` (default 5), runs one
 * interpretation pass over `~/.pa/rate-limit-unparseable.jsonl`, and reports
 * the lib's detail verbatim. The job is non-destructive and declares no
 * retention targets — its only durable writes are its own cursor file and
 * (through `recordRateLimit`) the rate-limit state file's own locked path.
 *
 * After the interpretation pass, the job runs the rate-limit retrospective
 * (`rate_limit_digest.py`) and delivers its stdout via `deliverOperatorOutput`
 * when it is not NO_OUTPUT; the digest is silent except for an automatic fix
 * that failed twice in a row. This folds the retired `rate-limit-retrospective`
 * skill into a single daily job.
 */

import { execFile } from 'child_process';
import { promisify } from 'util';
import { join, dirname, delimiter } from 'path';
import { interpretUnparseableEntries, type InterpretDeps } from '../../rate-limit-interpret.js';
import { repoRootFromModule } from '../../git-root.js';
import { deliverOperatorOutput } from '../../operator-output.js';
import type { MaintenanceJob, MaintenanceJobContext, MaintenanceJobResult } from '../types.js';

const EVERY_MS = 24 * 60 * 60 * 1000;
const execFileAsync = promisify(execFile);

/** Ask budget per sweep; invalid env values fall back to the default. */
export function resolveMaxPerSweep(env: NodeJS.ProcessEnv = process.env): number {
  const raw = env.PA_RATE_LIMIT_INTERPRET_MAX_PER_SWEEP;
  const n = raw === undefined ? NaN : Number(raw);
  return Number.isInteger(n) && n > 0 ? n : 5;
}

/** Injectable dependencies: the digest runner and the delivery seam.
 *  The InterpretDeps fields (ask, configuredFn, etc.) are also accepted and
 *  passed through to `interpretUnparseableEntries` so tests can drive the
 *  interpreter portion without touching the real TypeSafe API. */
export interface RateLimitInterpreterDeps extends InterpretDeps {
  runDigest?: () => Promise<string>;
  deliver?: (input: { subject: string; body: string }) => Promise<unknown>;
}

async function defaultRunDigest(): Promise<string> {
  const repoRoot = await repoRootFromModule(__filename);
  const scriptPath = join(repoRoot, 'projects', 'pa-maintenance', 'scripts', 'rate_limit_digest.py');
  const { stdout } = await execFileAsync('python', [scriptPath], {
    timeout: 300_000,
    // The digest and its detached fixer spawn `node` and `npm`; on this Mac the catchup PATH's
    // first node is v24, which breaks better-sqlite3 and `npm test`, so they are pinned to the
    // node running pa.
    env: { ...process.env, PYTHONIOENCODING: 'utf-8', PATH: `${dirname(process.execPath)}${delimiter}${process.env.PATH ?? ''}` },
    windowsHide: true,
    encoding: 'utf8',
  });
  return stdout.toString();
}

const defaultDeliver: NonNullable<RateLimitInterpreterDeps['deliver']> = async (input) => {
  return deliverOperatorOutput(input);
};

/** The job's core: one interpretation pass, then the rate-limit digest.
 *  `deps` defaults to the real implementations so production runs spawn Python
 *  and deliver via the real door; tests inject both seams. A failing digest
 *  never throws and never hides the interpreter result — it records a
 *  `detail.digest` value of `'failed: <message>'`. */
export async function runRateLimitInterpreterJob(
  ctx: MaintenanceJobContext,
  deps: RateLimitInterpreterDeps = {},
): Promise<MaintenanceJobResult> {
  const runDigest = deps.runDigest ?? defaultRunDigest;
  const deliver = deps.deliver ?? defaultDeliver;

  const interpResult = await interpretUnparseableEntries({
    nowFn: deps.nowFn ?? (() => ctx.now),
    maxPerSweep: deps.maxPerSweep ?? resolveMaxPerSweep(),
    ask: deps.ask,
    configuredFn: deps.configuredFn,
    recordRateLimitFn: deps.recordRateLimitFn,
    alertFn: deps.alertFn,
    isCoolingFn: deps.isCoolingFn,
    paHomeFn: deps.paHomeFn,
  });

  let digest: string;
  try {
    const stdout = await runDigest();
    const trimmed = stdout.trim();
    if (!trimmed || trimmed === 'NO_OUTPUT') {
      digest = 'none';
    } else {
      await deliver({ subject: 'Rate-limit retrospective', body: stdout });
      digest = 'sent';
    }
  } catch (e) {
    digest = `failed: ${(e as Error).message}`;
  }

  return {
    touched: interpResult.touched,
    detail: {
      ...interpResult.detail,
      digest,
    },
  };
}

export const rateLimitInterpreterJob: MaintenanceJob = {
  name: 'rate-limit-interpreter',
  host: 'pa',
  everyMs: EVERY_MS,
  description:
    'Daily: TypeSafe-interpret unparseable rate-limit ledger entries (reasons no-session-evidence/other only; no entries = no LLM call), record cooldowns for confident verdicts, alert on terminal account faults, then run the rate-limit retrospective (rate_limit_digest.py): replay new misses against the current classifier and launch an automatic fix for real gaps; it sends a note only when a fix failed twice in a row. Capped at PA_RATE_LIMIT_INTERPRET_MAX_PER_SWEEP (default 5) asks per sweep.',
  destructive: false,
  shedWhenDegraded: true,
  targets: [],
  async run(ctx: MaintenanceJobContext): Promise<MaintenanceJobResult> {
    return runRateLimitInterpreterJob(ctx);
  },
};
