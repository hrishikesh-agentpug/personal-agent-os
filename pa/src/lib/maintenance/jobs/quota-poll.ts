/**
 * quota-poll — the PT7 poller tick (routing-policy-as-prose WP-RP6, SPEC
 * §2.14 row 3 + §2.10).
 *
 * Every 5 minutes it walks the workers that carry a `quota:` block and, for each
 * one whose PT7 file is missing or older than `poll_every_minutes`, asks its
 * source for a fresh `QuotaStateFile` and writes it. Readers of those files are
 * the fleet snapshot (RP7), the audit (RP15) and the CLI (RP17).
 *
 * Design rules this module holds itself to:
 *  - Sources run SEQUENTIALLY. A quota read is one HTTP request or one short
 *    child process per worker; a parallel fan-out would multiply the provider
 *    429 pressure (the exact bucket research §1.1 warns about) for no gain.
 *  - A worker's failure is recorded, never thrown: one dead key must not stop
 *    the other workers' polls. `detail.errors` is the record.
 *  - Durability: a failed poll never destroys the last good state file. An
 *    error file is written only over nothing (first observation) or over
 *    another error file; otherwise the write is skipped, `polled` says
 *    `<source>-kept-last-good`, and `detail.errors` still carries the failure
 *    (agy incident 2026-10-26: a `/usage` regression blanked every window).
 *  - `headroom: 'unknown'` changes NOTHING. This job writes facts; it never
 *    writes a cooldown, never demotes and never bans (SPEC §2.10 D3/D9).
 *  - Time comes from `ctx.now` only (F23) — never `Date.now()`, so the poll
 *    interval is drivable in a test.
 *
 * NOT registered here: WP-RP18 owns the registry entry. This module is the
 * job body plus its injectable seams, nothing else.
 */
import { loadConfig } from '../../../config.js';
import type { MaintenanceJob, MaintenanceJobContext, MaintenanceJobResult } from '../types.js';
import type { PaConfig, WorkerQuotaConfig, WorkerQuotaPlanEntry } from '../../../types.js';
import {
  estimateQuota,
  parseWindowMinutes,
  readQuotaStates,
  readTelemetryLines,
  writeQuotaState,
  type QuotaStateFile,
} from '../../model-router/quota-headroom.js';
import { pollAgyUsage, pollClaudeOauth, pollDevinUsage, pollZai } from '../../model-router/quota-sources.js';
import type { WorkerTelemetryRecord } from '../../model-router/telemetry.js';
// Measured-retirement consult (availability-unification WP-B, decision D2):
// after a fresh measurement lands, ask the availability module whether it
// retires a live negative record — fire-and-forget semantics, never blocks
// or fails the poll.
import { consultMeasuredRetirement } from '../../worker-availability.js';
import type { RetireResult } from '../../worker-availability.js';

const FIVE_MIN_MS = 5 * 60_000;
/** §2.1: `poll_every_minutes` defaults to 15; other sources accept 5-1440. */
const DEFAULT_POLL_EVERY_MINUTES = 15;
const MIN_POLL_EVERY_MINUTES = 5;
const MAX_POLL_EVERY_MINUTES = 1440;
/** Refute C5 / §2.1: the oauth endpoint shares one 429 bucket, so the cadence
 *  floor for `claude-oauth` is 15 min whatever the config asks for. */
const CLAUDE_OAUTH_MIN_POLL_EVERY_MINUTES = 15;

export interface QuotaPollDeps {
  loadConfigFn?: () => Promise<PaConfig>;
  readQuotaStatesFn?: () => Promise<Record<string, QuotaStateFile>>;
  writeQuotaStateFn?: (file: QuotaStateFile) => Promise<void>;
  readTelemetryLinesFn?: (sinceMs: number) => Promise<WorkerTelemetryRecord[]>;
  pollZaiFn?: typeof pollZai;
  pollClaudeOauthFn?: typeof pollClaudeOauth;
  pollAgyUsageFn?: typeof pollAgyUsage;
  pollDevinUsageFn?: typeof pollDevinUsage;
  estimateQuotaFn?: typeof estimateQuota;
  /** Measured-retirement consult (D2), run after each successful real write.
   *  Default: the availability module's consult with the loaded config. */
  consultMeasuredFn?: (worker: string) => Promise<RetireResult>;
}

/** Effective cadence for one worker: default 15, clamped to §2.1's ranges,
 *  and never below 15 for `claude-oauth`. A non-numeric/<=0 knob falls back
 *  to the default rather than dividing by nonsense. */
export function effectivePollEveryMinutes(quota: WorkerQuotaConfig): number {
  const configured = typeof quota.poll_every_minutes === 'number' && Number.isFinite(quota.poll_every_minutes) && quota.poll_every_minutes > 0
    ? Math.trunc(quota.poll_every_minutes)
    : DEFAULT_POLL_EVERY_MINUTES;
  const floor = quota.source === 'claude-oauth' ? CLAUDE_OAUTH_MIN_POLL_EVERY_MINUTES : MIN_POLL_EVERY_MINUTES;
  return Math.min(MAX_POLL_EVERY_MINUTES, Math.max(floor, configured));
}

/** The oldest timestamp worth reading telemetry back to: the LARGEST plan
 *  window in minutes. An unparseable window is skipped, never guessed; with no
 *  usable plan the read is skipped entirely (`estimateQuota` returns
 *  `source: 'none'` for an empty plan, so there is nothing to count). */
function largestPlanWindowMs(plan: WorkerQuotaPlanEntry[] | undefined): number | undefined {
  if (!Array.isArray(plan)) return undefined;
  let largest: number | undefined;
  for (const entry of plan) {
    if (!entry || typeof entry !== 'object') continue;
    const minutes = parseWindowMinutes(entry.window);
    if (minutes === undefined) continue;
    if (largest === undefined || minutes > largest) largest = minutes;
  }
  return largest === undefined ? undefined : largest * 60_000;
}

function notImplementedFile(worker: string, source: QuotaStateFile['source'], nowMs: number, error: string): QuotaStateFile {
  return {
    schemaVersion: 1,
    worker,
    at: new Date(nowMs).toISOString(),
    source,
    windows: [],
    headroom: 'unknown',
    confidence: 'unknown',
    error,
  };
}

export async function runQuotaPoll(ctx: MaintenanceJobContext, deps: QuotaPollDeps = {}): Promise<MaintenanceJobResult> {
  const load = deps.loadConfigFn ?? loadConfig;
  const readStates = deps.readQuotaStatesFn ?? (() => readQuotaStates());
  const writeState = deps.writeQuotaStateFn ?? ((file: QuotaStateFile) => writeQuotaState(file));
  const readTelemetry = deps.readTelemetryLinesFn ?? ((sinceMs: number) => readTelemetryLines(sinceMs));
  const doZai = deps.pollZaiFn ?? pollZai;
  const doClaude = deps.pollClaudeOauthFn ?? pollClaudeOauth;
  const doAgy = deps.pollAgyUsageFn ?? pollAgyUsage;
  const doDevin = deps.pollDevinUsageFn ?? pollDevinUsage;
  const doEstimate = deps.estimateQuotaFn ?? estimateQuota;

  let config: PaConfig;
  try {
    config = await load();
  } catch {
    // An unreadable config is a no-op pass, never a throw: the runner records
    // the outcome and the next tick tries again.
    return { touched: 0, detail: { polled: {}, errors: { config: 'unreadable' } } };
  }

  const workers = Array.isArray(config?.workers) ? config.workers : [];
  const existing = await readStates().catch(() => ({}) as Record<string, QuotaStateFile>);
  const consult = deps.consultMeasuredFn
    ?? ((name: string) => consultMeasuredRetirement(name, { config, nowMs: ctx.now }));
  const polled: Record<string, string> = {};
  const errors: Record<string, string> = {};
  let touched = 0;
  let retiredTotal = 0;

  for (const worker of workers) {
    const name = worker?.name;
    const quota = worker?.quota;
    if (typeof name !== 'string' || name === '' || !quota || typeof quota !== 'object') continue;
    if (quota.enabled === false) continue;
    const source = quota.source;

    // `codex-stream` is written by the codex stream recorder (WP-RP5) at
    // dispatch time and `none` has nothing to ask: this job records nothing
    // for either, so a stale file from a previous config ages out on its own
    // freshness limit instead of being pinned fresh by a no-op rewrite.
    if (source === 'codex-stream' || source === 'none') continue;

    const previous = existing[name];
    const previousAt = previous ? Date.parse(typeof previous.at === 'string' ? previous.at : '') : Number.NaN;
    const intervalMs = effectivePollEveryMinutes(quota) * 60_000;
    const due = previous === undefined || Number.isNaN(previousAt) || ctx.now - previousAt >= intervalMs;
    if (!due) continue;

    let file: QuotaStateFile | undefined;
    try {
      if (source === 'zai') {
        file = await doZai(name, quota);
      } else if (source === 'claude-oauth') {
        file = await doClaude(name, quota, typeof worker.check === 'string' ? worker.check : '');
      } else if (source === 'agy-usage') {
        file = await doAgy(name, quota);
      } else if (source === 'devin-usage') {
        file = await doDevin(name, quota);
      } else if (source === 'estimate') {
        const span = largestPlanWindowMs(quota.plan);
        const lines = span === undefined ? [] : await readTelemetry(ctx.now - span);
        file = doEstimate(name, quota.plan, lines, ctx.now);
      } else if (source === 'codex-app-server') {
        // Deferred by RP-C9: the app-server transport is not wired, and the
        // honest record is a named 'not-implemented' rather than a silent skip
        // or a fabricated estimate.
        file = notImplementedFile(name, 'none', ctx.now, 'not-implemented');
      } else {
        continue;
      }
    } catch {
      file = notImplementedFile(name, 'none', ctx.now, 'poll-failed');
    }

    // Durability rule (agy incident 2026-10-26): a failed poll (timeout,
    // spawn-failed, no-credential, …) must never destroy the last good
    // measurement. An error file overwrites only when there is nothing good
    // to protect — no previous file, or a previous file that is itself an
    // error. The failure still lands in `detail.errors`, and `polled` marks
    // the skip so a reader can see the state was kept, not refreshed.
    const fileError = typeof file.error === 'string' && file.error !== '' ? file.error : undefined;
    const previousIsGood =
      previous !== undefined &&
      !(typeof previous.error === 'string' && previous.error !== '') &&
      Array.isArray(previous.windows) &&
      previous.windows.length > 0;
    if (fileError !== undefined && previousIsGood) {
      touched += 1;
      polled[name] = `${source}-kept-last-good`;
      errors[name] = fileError;
      // `existing[name]` deliberately keeps the last-good file: this pass
      // wrote nothing, so the in-memory mirror must not claim it did.
      continue;
    }

    await writeState(file);
    touched += 1;
    polled[name] = source;
    if (fileError !== undefined) errors[name] = fileError;
    // D2 post-write consult: a fresh measurement may retire a live negative
    // record (SELF_HEALING classes only, inside the module's authority).
    // NEVER fails the poll — any fault counts as zero retirements.
    try {
      retiredTotal += (await consult(name)).retired.length;
    } catch {
      retiredTotal += 0;
    }
    // A later worker may be due on the strength of what this pass just wrote.
    existing[name] = file;
  }

  return { touched, detail: { polled, errors, retired: retiredTotal } };
}

export const quotaPollJob: MaintenanceJob = {
  name: 'quota-poll',
  host: 'pa',
  everyMs: FIVE_MIN_MS,
  description:
    "Every 5 min: poll each worker's quota source (z.ai coding-plan endpoint, Claude oauth usage, agy /usage, the Devin usage status line, or the telemetry estimator) when its PT7 quota-state file is missing or older than poll_every_minutes, and write the fresh file. Non-destructive: it records facts only, never a cooldown.",
  destructive: false,
  shedWhenDegraded: true,
  targets: [],
  async run(ctx: MaintenanceJobContext): Promise<MaintenanceJobResult> {
    return runQuotaPoll(ctx);
  },
};