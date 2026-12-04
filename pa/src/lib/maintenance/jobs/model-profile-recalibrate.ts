/**
 * model-profile-recalibrate — the deterministic half of the profile layer
 * (routing-policy-as-prose WP-RP16, SPEC §2.14 row 4 + §4.19 Edit 3).
 *
 * Two steps, in order, and it ALWAYS runs (no knob, no LLM):
 *   1. Ingest PT9 `output.json` into PT8's `researched` layer when that file is
 *      newer than `lastIngestedAt`. This is the ONLY writer of the researched
 *      layer besides a human editing the file; the evidence rules live in
 *      `ingestResearchOutput` and a rejected field is counted, never written.
 *   2. Recompute PT8's `measured` layer from the last `window_days` of
 *      telemetry and write the file.
 *
 * Step 2 is why the job is unconditional: the measured
 * layer is arithmetic over dispatches pa already made, so it is always true and
 * always fresh. Skipping it would leave `measured` permanently empty.
 *
 * Time comes from `ctx.now` only (F23) — every stamp, window and watermark.
 *
 * NOT registered here: WP-RP18 owns the registry entry.
 */
import { mkdir } from 'fs/promises';
import { loadConfig } from '../../../config.js';
import type { MaintenanceJob, MaintenanceJobContext, MaintenanceJobResult } from '../types.js';
import type { PaConfig } from '../../../types.js';
import { writeFileAtomic } from '../../atomic-write.js';
import { readTelemetryLines } from '../../model-router/quota-headroom.js';
import { mergeProfiles, readProfileStore, writeProfileStore, type ProfileStoreFile } from '../../model-router/profiles.js';
import { readModelCatalogFile, catalogStatus, workersForModel } from '../../model-catalog.js';
import type { WorkerTelemetryRecord } from '../../model-router/telemetry.js';
import { readHopRows, type HopLedgerRow } from '../../cli-hop-ledger.js';
import {
  computeMeasured,
  emptyProfileStore,
  ingestResearchOutput,
  profileResearchDir,
  profileResearchStatePath,
  readProfileResearchState,
  readResearchOutput,
  type IngestRejection,
  type ProfileResearchState,
} from '../../model-router/profile-research.js';

const ONE_DAY_MS = 24 * 3_600_000;
const DAY_MS = 86_400_000;
/** §2.1: `window_days` default 14; `max_age_days` 45; `min_samples` 20. */
const DEFAULT_WINDOW_DAYS = 14;
const DEFAULT_MAX_AGE_DAYS = 45;
const DEFAULT_MIN_SAMPLES = 20;
/** Only free-stack lane runs on real CLIs (opencode, kilo) contribute quality
 *  telemetry. Kaggle CLIs pass no `-m` — their model field is a label, not a
 *  model id — and are excluded by construction. */
export const LANE_QUALITY_CLIS: readonly string[] = ['opencode', 'kilo'];

export interface ProfileRecalibrateDeps {
  loadConfigFn?: () => Promise<PaConfig>;
  readStoreFn?: () => Promise<ProfileStoreFile | undefined>;
  writeStoreFn?: (store: ProfileStoreFile) => Promise<void>;
  readTelemetryFn?: (sinceMs: number) => Promise<WorkerTelemetryRecord[]>;
  readHopsFn?: () => Promise<HopLedgerRow[]>;
  readOutputFn?: typeof readResearchOutput;
  readStateFn?: () => Promise<ProfileResearchState>;
  writeStateFn?: (state: ProfileResearchState) => Promise<void>;
}

/** PT9 `state.json` (mkdir -p first). */
async function writeState(state: ProfileResearchState): Promise<void> {
  await mkdir(profileResearchDir(), { recursive: true });
  await writeFileAtomic(profileResearchStatePath(), JSON.stringify(state, null, 2));
}

function positiveInt(value: unknown, fallback: number): number {
  return typeof value === 'number' && Number.isFinite(value) && value > 0 ? Math.trunc(value) : fallback;
}

/** Map free-stack lane hop rows into telemetry-shaped records for the measured
 *  layer. Only opencode/kilo rows count (kg CLIs carry a label, not a model id).
 *  Rate-limited rows are availability evidence, not a quality trial — neither
 *  success nor failure. Rows with no real model id (`''`/`'default'`) have no
 *  cell to land in. Tokens spread in only when they are finite numbers > 0;
 *  bytesOut/toolCalls/exitCode are never fabricated — early-quit stays
 *  telemetry-only by construction. */
export function hopLinesForMeasured(rows: HopLedgerRow[]): WorkerTelemetryRecord[] {
  const out: WorkerTelemetryRecord[] = [];
  for (const row of (Array.isArray(rows) ? rows : [])) {
    if (!LANE_QUALITY_CLIS.includes(row.to)) continue;
    if (row.rateLimited === true) continue;
    if (!row.model || row.model === 'default') continue;
    const rec: WorkerTelemetryRecord = {
      at: row.ts,
      worker: row.to,
      model: row.model,
      durationMs: row.ms,
      // TraceOutcome has no 'fail': a non-zero hop exit is 'error', and a
      // timeout kill (exit 124) is 'timeout'. statsFor counts only 'ok' as a
      // success, so both land as failures exactly as WP-01 specifies.
      outcome: row.exit === 0 ? 'ok' : row.exit === 124 ? 'timeout' : 'error',
    };
    if (typeof row.tokensIn === 'number' && Number.isFinite(row.tokensIn) && row.tokensIn > 0)
      rec.inputTokens = row.tokensIn;
    if (typeof row.tokensOut === 'number' && Number.isFinite(row.tokensOut) && row.tokensOut > 0)
      rec.outputTokens = row.tokensOut;
    out.push(rec);
  }
  return out;
}

export async function runProfileRecalibrate(ctx: MaintenanceJobContext, deps: ProfileRecalibrateDeps = {}): Promise<MaintenanceJobResult> {
  let config: PaConfig;
  try {
    config = await (deps.loadConfigFn ?? loadConfig)();
  } catch {
    return { touched: 0, detail: { skipped: 'config-unreadable' } };
  }

  const profiles = config?.model_router?.profiles;
  const windowDays = positiveInt(profiles?.window_days, DEFAULT_WINDOW_DAYS);
  const maxAgeDays = positiveInt(profiles?.max_age_days, DEFAULT_MAX_AGE_DAYS);
  const minSamples = positiveInt(profiles?.min_samples, DEFAULT_MIN_SAMPLES);

  const store = await (deps.readStoreFn ?? (() => readProfileStore()))().catch(() => undefined);
  const base = store ?? emptyProfileStore();
  const catalog = readModelCatalogFile();
  // The "value the router sees today" the two-source rule is measured against:
  // the PRE-ingest store, exactly as the router folds it. The catalog gates
  // retired ids so they contribute no strengths here either.
  const merged = mergeProfiles(store, ctx.now, { max_age_days: maxAgeDays, min_samples: minSamples, catalog });
  // Report-only: count researched rows in the store that the catalog has
  // retired (they are still written and never deleted — the gate is read-time
  // only). See SPEC Q5.
  let retiredSkipped = 0;
  if (catalog) {
    for (const modelId of Object.keys(store?.researched?.models ?? {})) {
      if (catalogStatus(catalog, modelId, workersForModel(catalog, modelId)) === 'retired') retiredSkipped += 1;
    }
  }

  const state = await (deps.readStateFn ?? readProfileResearchState)().catch(() => ({}) as ProfileResearchState);
  const lastIngestedAt = typeof state.lastIngestedAt === 'string' ? Date.parse(state.lastIngestedAt) : Number.NaN;

  let next = base;
  let output: 'none' | 'ingested' | 'stale' | 'unreadable' = 'none';
  let accepted = 0;
  let rejected: IngestRejection[] = [];

  const produced = await (deps.readOutputFn ?? readResearchOutput)().catch(() => undefined);
  if (produced) {
    // Strictly newer than the watermark, so a re-read of the same file never
    // re-ingests and a corrected file does.
    if (!Number.isNaN(lastIngestedAt) && produced.mtimeMs <= lastIngestedAt) {
      output = 'stale';
    } else if (produced.json === undefined) {
      output = 'unreadable';
    } else {
      const ingested = ingestResearchOutput(produced.json, base, merged, ctx.now);
      next = ingested.store;
      accepted = ingested.accepted;
      rejected = ingested.rejected;
      output = 'ingested';
      // The watermark is the OUTPUT's mtime, not now: it means "everything up
      // to this file version has been ingested", so a later correction to the
      // same path is still picked up while a re-read is not.
      await (deps.writeStateFn ?? writeState)({ ...state, lastIngestedAt: new Date(produced.mtimeMs).toISOString() });
    }
  }

  const sinceMs = ctx.now - windowDays * DAY_MS;
  const lines = await (deps.readTelemetryFn ?? ((ms: number) => readTelemetryLines(ms)))(sinceMs).catch(() => []);
  const hopRows = await (deps.readHopsFn ?? readHopRows)().catch(() => []);
  const hopLines = hopLinesForMeasured(hopRows);
  // One truth per <worker>|<model> cell: telemetry dispatches and lane hop
  // runs blend into the same computeMeasured call, so a lane model's real
  // success/failure lands beside its dispatched turns.
  const measured = computeMeasured([...lines, ...hopLines], ctx.now, windowDays);

  await (deps.writeStoreFn ?? ((s: ProfileStoreFile) => writeProfileStore(s)))({ ...next, measured });

  return {
    touched: 1,
    detail: {
      output,
      ingested: accepted,
      rejected,
      window_days: windowDays,
      byWorker: Object.keys(measured.byWorker).length,
      byWorkerModel: Object.keys(measured.byWorkerModel).length,
      // Report-only: hop rows CONTRIBUTING to the measured layer — inside the
      // same [sinceMs, now] window computeMeasured applies (hopLinesForMeasured
      // deliberately does no window filtering; see the single-merge comment).
      hopsFolded: hopLines.filter((l) => {
        const at = Date.parse(l.at);
        return !Number.isNaN(at) && at >= sinceMs && at <= ctx.now;
      }).length,
      retiredSkipped,
    },
  };
}

export const modelProfileRecalibrateJob: MaintenanceJob = {
  name: 'model-profile-recalibrate',
  host: 'pa',
  everyMs: ONE_DAY_MS,
  description:
    "Daily, ungated and LLM-free: ingest a fresh model-profile-research output into the researched profile layer under the source rules, then recompute the measured layer (success rate, early-quit rate, p50/p90 duration, tokens per turn) from the last window_days of router telemetry AND free-stack lane hop outcomes (opencode/kilo, rate-limited runs excluded) and write model-profiles.json. Always runs; non-destructive, it only writes its own PT8.",
  destructive: false,
  shedWhenDegraded: true,
  targets: [],
  runWhen: 'idle',
  dueAtClock: '03:30',
  deadlineClock: '08:00',
  async run(ctx: MaintenanceJobContext): Promise<MaintenanceJobResult> {
    return runProfileRecalibrate(ctx);
  },
};