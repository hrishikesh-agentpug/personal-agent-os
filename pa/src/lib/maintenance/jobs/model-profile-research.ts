/**
 * model-profile-research — the web-research tick (routing-policy-as-prose
 * WP-RP16, SPEC §2.14 row 5 + §4.19 Edit 2; daily interval cadence added
 * 2026-10-18, voice task vi-7bdfbae07b72).
 *
 * It is the ONLY job in this wave that spends an LLM run, and it is gated three
 * ways before it spends one:
 *   1. A `model_router` block must exist (research feeds the router's table;
 *      the deterministic recalibration runs regardless).
 *   2. Cadence: either the legacy weekly gate — the machine-local
 *      `research_weekday` (default 0, Sunday) — or, when `research_every_days`
 *      is set, an interval gate that fires daily (`research_every_days: 1`) or
 *      on any N-day period regardless of weekday.
 *   3. The last start must be at least the cadence's minimum age old (6 days
 *      legacy; `research_every_days` days minus a 4h deadline-push allowance,
 *      floored at 4h, in interval mode).
 *
 * The 6-day test is exact and strictly-less-than (§12 R3-11): a Sunday run the
 * idle gate pushed to before 06:00 leaves under 6 days to the next Sunday's 02:00
 * tick, and that tick is therefore `recent` — so the run happens the FOLLOWING
 * week rather than being swallowed, and a run exactly 6 days old is eligible
 * again. Both sides read `ctx.now`, never `Date.now()` (F23), so the whole gate
 * is drivable in a test.
 *
 * NOT registered here: WP-RP18 owns the registry entry. This module is the job
 * body plus its injectable seams.
 */
import { mkdir } from 'fs/promises';
import { loadConfig } from '../../../config.js';
import type { MaintenanceJob, MaintenanceJobContext, MaintenanceJobResult } from '../types.js';
import type { PaConfig } from '../../../types.js';
import { writeFileAtomic } from '../../atomic-write.js';
import { mergeProfiles, readProfileStore, type ProfileStoreFile } from '../../model-router/profiles.js';
import { readModelCatalogFile } from '../../model-catalog.js';
import {
  RESEARCH_SKILL,
  buildResearchInput,
  profileResearchDir,
  profileResearchOutputPath,
  profileResearchStatePath,
  readProfileResearchState,
  spawnResearch,
  writeResearchInput,
  type ProfileResearchState,
} from '../../model-router/profile-research.js';

const DAY_MS = 86_400_000;
const ONE_DAY_MS = 24 * 3_600_000;
/** §2.1: `research_weekday` 0-6, machine-local, default 0 (Sunday). */
const DEFAULT_RESEARCH_WEEKDAY = 0;
/** §12 R3-11: strictly-less-than, so a run exactly 6 days old runs again. */
const MIN_START_AGE_MS = 6 * DAY_MS;
/** Interval mode: 4h of slack for a run pushed toward its 06:00 deadline. */
const INTERVAL_SLACK_MS = 4 * 3_600_000;

export interface ProfileResearchDeps {
  loadConfigFn?: () => Promise<PaConfig>;
  readStoreFn?: () => Promise<ProfileStoreFile | undefined>;
  readStateFn?: () => Promise<ProfileResearchState>;
  writeStateFn?: (state: ProfileResearchState) => Promise<void>;
  writeInputFn?: typeof writeResearchInput;
  spawnFn?: typeof spawnResearch;
}

/** PT9 `state.json` (mkdir -p first). */
async function writeState(state: ProfileResearchState): Promise<void> {
  await mkdir(profileResearchDir(), { recursive: true });
  await writeFileAtomic(profileResearchStatePath(), JSON.stringify(state, null, 2));
}

export async function runProfileResearch(ctx: MaintenanceJobContext, deps: ProfileResearchDeps = {}): Promise<MaintenanceJobResult> {
  let config: PaConfig;
  try {
    config = await (deps.loadConfigFn ?? loadConfig)();
  } catch {
    // An unreadable config is a no-op pass, never a throw: the runner records
    // the outcome and the next tick tries again.
    return { touched: 0, detail: { skipped: 'disabled' } };
  }

  // Research feeds the router's table: with no `model_router` block there is
  // nothing to feed, so a fresh install runs no paid research pass.
  if (config?.model_router === undefined) return { touched: 0, detail: { skipped: 'no-router' } };
  const profiles = config.model_router.profiles ?? {};

  // Cadence (2026-10-17 operator, voice task vi-7bdfbae07b72: "all CLIs should
  // be checked in a single job that runs daily"). `research_every_days`, when
  // set, replaces the weekly weekday gate with an interval gate: the run fires
  // on the first tick once the last start is old enough. The floor keeps the
  // once-per-window guarantee against the runner's multi-minute ticks: a run
  // pushed to its deadline is still younger than the interval on the next tick
  // of the same day, and two daily runs can never land inside one 20h window.
  const everyDays = typeof profiles.research_every_days === 'number' && Number.isFinite(profiles.research_every_days) && profiles.research_every_days > 0
    ? profiles.research_every_days
    : undefined;
  if (everyDays === undefined) {
    const researchWeekday = typeof profiles.research_weekday === 'number' && Number.isFinite(profiles.research_weekday)
      ? profiles.research_weekday
      : DEFAULT_RESEARCH_WEEKDAY;
    if (new Date(ctx.now).getDay() !== researchWeekday) {
      return { touched: 0, detail: { skipped: 'not-research-day' } };
    }
  }
  const minStartAgeMs = everyDays !== undefined
    ? Math.max(INTERVAL_SLACK_MS, everyDays * DAY_MS - INTERVAL_SLACK_MS)
    : MIN_START_AGE_MS;

  const state = await (deps.readStateFn ?? readProfileResearchState)().catch(() => ({}) as ProfileResearchState);
  const lastStartedAt = typeof state.lastStartedAt === 'string' ? Date.parse(state.lastStartedAt) : Number.NaN;
  if (!Number.isNaN(lastStartedAt) && ctx.now - lastStartedAt < minStartAgeMs) {
    return { touched: 0, detail: { skipped: 'recent' } };
  }

  const store = await (deps.readStoreFn ?? (() => readProfileStore()))().catch(() => undefined);
  const maxAge = typeof profiles.max_age_days === 'number' ? profiles.max_age_days : undefined;
  const minSamples = typeof profiles.min_samples === 'number' ? profiles.min_samples : undefined;
  const catalog = readModelCatalogFile();
  const merged = mergeProfiles(store, ctx.now, {
    ...(maxAge !== undefined ? { max_age_days: maxAge } : {}),
    ...(minSamples !== undefined ? { min_samples: minSamples } : {}),
    catalog,
  });
  // The roster covers the whole fleet: routing-table workers plus every
  // configured worker the table does not name (manual_only pin-only rows).
  const extraWorkers = Array.isArray(config.workers)
    ? config.workers
        .map((w) => (w && typeof w === 'object' ? (w as { name?: unknown }).name : undefined))
        .filter((n): n is string => typeof n === 'string' && n !== '')
    : [];
  const input = buildResearchInput(config.model_router, merged, store, extraWorkers, catalog);

  let inputPath: string;
  try {
    inputPath = await (deps.writeInputFn ?? writeResearchInput)(input);
  } catch (err) {
    return { touched: 0, detail: { skipped: 'input-unwritable', error: err instanceof Error ? err.message : String(err) } };
  }

  const result = await (deps.spawnFn ?? spawnResearch)({
    inputPath,
    outputPath: profileResearchOutputPath(),
  });
  if (!result.spawned) {
    return { touched: 0, detail: { spawned: false, error: result.error ?? 'spawn failed' } };
  }

  await (deps.writeStateFn ?? writeState)({ ...state, lastStartedAt: new Date(ctx.now).toISOString() });
  return {
    touched: 1,
    detail: {
      spawned: true,
      skill: RESEARCH_SKILL,
      models: input.models.length,
      clis: input.clis.length,
      pid: result.pid,
      retiredSkipped: input.retiredSkipped,
    },
  };
}

export const modelProfileResearchJob: MaintenanceJob = {
  name: 'model-profile-research',
  host: 'pa',
  everyMs: ONE_DAY_MS,
  description:
    "Model-profile research tick (model_router.profiles): when a model_router block exists, write the model-profile-research input roster — every configured worker, including manual_only ones the routing table leaves out — and spawn the model-profile-research skill to refresh the researched profile layer. Cadence: legacy weekly gate (research_weekday, default Sunday, last start >= 6 days) or, when research_every_days is set, an interval gate (1 = daily; last start >= every_days - 4h, floored at 4h). Skips as 'no-router', 'not-research-day' or 'recent'; non-destructive, never touches settings.",
  destructive: false,
  shedWhenDegraded: true,
  targets: [],
  runWhen: 'idle',
  dueAtClock: '02:00',
  deadlineClock: '06:00',
  async run(ctx: MaintenanceJobContext): Promise<MaintenanceJobResult> {
    return runProfileResearch(ctx);
  },
};