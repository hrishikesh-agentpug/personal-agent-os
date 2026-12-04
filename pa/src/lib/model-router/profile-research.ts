// Profile research: the research spawn (weekly legacy gate or daily interval
// gate via `research_every_days`), its ingest rules and the
// deterministic `measured` layer (PT8/PT9, routing-policy-as-prose SPEC §2.9 +
// §2.14 rows 4-5, WP-RP16).
//
// Three concerns, deliberately in one module because both jobs need them and
// neither owns them alone:
//   - `buildResearchInput` builds the PT9 input roster the research skill reads;
//   - `spawnResearch` starts the `model-profile-research` skill detached;
//   - `ingestResearchOutput` turns its output into the store's `researched`
//     layer under §2.9's evidence rules, and `computeMeasured` derives the
//     `measured` layer from telemetry.
//
// Evidence discipline (§2.9, restated in the skill body §2.15): a researched
// field is written ONLY with at least one dated https source it was actually
// read from. Per operator directive 2026-11-28 (vi-1113539c5971): single dated
// https source suffices; two-source rule removed. A rejected field is COUNTED,
// never written — the ingest can therefore only ever make the store
// better-evidenced, never better-guessed.
//
// Time comes from a `nowMs` parameter on every export (F23): nothing here reads
// the wall clock. Profiles never feed the TypeSafe ask.

import { spawn } from 'child_process';
import { mkdir, readFile, stat } from 'fs/promises';
import { join } from 'path';
import { paHome } from '../../paths.js';
import { writeFileAtomic } from '../atomic-write.js';
import { repoRootFromModule } from '../git-root.js';
import { SHIPPED_PROFILES, type StrengthKey } from './profiles-shipped.js';
import { STRENGTH_KEYS, resolveShippedModelId, type MeasuredStats, type MergedProfiles, type ProfileStoreFile } from './profiles.js';
import { catalogStatus, workersForModel, type ModelCatalogFile } from '../model-catalog.js';
import type { WorkerTelemetryRecord } from './telemetry.js';
import type { ModelRouterConfig } from '../../types.js';

/** §2.15: the skill this module drives. RP19 writes the skill body; RP22 installs it. */
export const RESEARCH_SKILL = 'model-profile-research';

const DAY_MS = 86_400_000;
/** §2.9: a source must be an https URL no longer than this. */
const MAX_SOURCE_CHARS = 300;

// ---------------------------------------------------------------------------
// PT9 paths (SPEC §2.2) — resolved at RUN time, never at import time
// ---------------------------------------------------------------------------

export function profileResearchDir(): string {
  return join(paHome(), 'model-profile-research');
}

export function profileResearchInputPath(): string {
  return join(profileResearchDir(), 'input.json');
}

export function profileResearchOutputPath(): string {
  return join(profileResearchDir(), 'output.json');
}

export function profileResearchStatePath(): string {
  return join(profileResearchDir(), 'state.json');
}

/** PT9 state: the two watermarks the two jobs share. */
export interface ProfileResearchState {
  lastStartedAt?: string;
  lastIngestedAt?: string;
}

/** A missing or corrupt PT9 state file reads as `{}` — never a throw. */
export async function readProfileResearchState(path?: string): Promise<ProfileResearchState> {
  try {
    const parsed = JSON.parse(await readFile(path ?? profileResearchStatePath(), 'utf8')) as ProfileResearchState;
    if (!parsed || typeof parsed !== 'object') return {};
    return parsed;
  } catch {
    return {};
  }
}

/** The store a fresh install starts from: schemaVersion 1, both layers empty. */
export function emptyProfileStore(): ProfileStoreFile {
  return {
    schemaVersion: 1,
    researched: { models: {}, clis: {} },
    measured: { asOf: new Date(0).toISOString(), window_days: 0, byWorker: {}, byWorkerModel: {} },
  };
}

// ---------------------------------------------------------------------------
// The research roster (SPEC §2.9 `buildResearchInput`)
// ---------------------------------------------------------------------------

export interface ResearchInput {
  models: string[];
  clis: string[];
  current: ProfileStoreFile['researched'];
  /** Report-only: table rows whose resolved model is retired by the catalog and was skipped from `models`. */
  retiredSkipped: number;
}

/**
 * Model id a routing-table row resolves to: the row's own `model` when it names
 * one, else that worker's shipped default, snapped to the canonical profile id
 * when the name is a shipped alias (`sonnet` → `claude-sonnet-5-5`) — the same
 * resolution the router's profile lookup does. Delegates to
 * `resolveShippedModelId` (which itself consults the catalog default) so this
 * twin no longer re-walks the shipped default map (profiles-shipped.ts).
 *
 * `merged` earns its place on the RESEARCHED-only case: a row naming a model
 * the shipped layer does not carry is kept in scope when the folded view
 * already knows it (a non-empty strength lookup proves the research layer has
 * heard of that id), and dropped when nothing knows it at all — a typo must not
 * cost the research run a slot.
 */
function resolveRowModel(worker: string, model: string | undefined, merged: MergedProfiles, catalog?: ModelCatalogFile | null): string | undefined {
  const id = resolveShippedModelId(worker, model, catalog);
  if (!id) return undefined;
  if (SHIPPED_PROFILES.models[id]) return id;
  if (Object.keys(merged.lookup(worker, id).strengths).length > 0) return id;
  return undefined;
}

/** Retired by the catalog? (report-only check — the gate in mergeProfiles
 * already strips retired strengths from `merged.lookup`; this is only for the
 * retiredSkipped tally.) */
function isRetiredModel(id: string, catalog: ModelCatalogFile | null | undefined): boolean {
  if (!catalog) return false;
  return catalogStatus(catalog, id, workersForModel(catalog, id)) === 'retired';
}

/**
 * The PT9 input the research skill reads: the distinct model ids the routing
 * table's rows resolve to, the worker names in that table, and the current
 * `researched` layer so the skill can see what it is being asked to change.
 * `store` is optional — `current` then reads as the empty layer.
 *
 * `extraWorkers` names workers the routing table does not carry (manual_only
 * pin-only rows stay out of `table` by design). Each is appended to `clis` so
 * the roster still covers the whole fleet, and its shipped default model is
 * resolved into `models` the same way an implicit-model row would be.
 */
export function buildResearchInput(
  cfg: ModelRouterConfig | undefined,
  merged: MergedProfiles,
  store?: ProfileStoreFile,
  extraWorkers: readonly string[] = [],
  catalog?: ModelCatalogFile | null,
): ResearchInput {
  const rows = Array.isArray(cfg?.table) ? cfg.table : [];
  const models: string[] = [];
  const clis: string[] = [];
  let retiredSkipped = 0;
  for (const row of rows) {
    if (!row || typeof row !== 'object' || typeof row.worker !== 'string' || row.worker === '') continue;
    if (!clis.includes(row.worker)) clis.push(row.worker);
    const id = resolveRowModel(row.worker, row.model, merged, catalog);
    if (id !== undefined) {
      if (isRetiredModel(id, catalog)) {
        retiredSkipped += 1;
      } else if (!models.includes(id)) {
        models.push(id);
      }
    }
  }
  for (const worker of extraWorkers) {
    if (typeof worker !== 'string' || worker === '' || clis.includes(worker)) continue;
    clis.push(worker);
    const id = resolveRowModel(worker, undefined, merged, catalog);
    if (id !== undefined) {
      if (isRetiredModel(id, catalog)) {
        retiredSkipped += 1;
      } else if (!models.includes(id)) {
        models.push(id);
      }
    }
  }
  return { models, clis, current: store?.researched ?? { models: {}, clis: {} }, retiredSkipped };
}

// ---------------------------------------------------------------------------
// The spawn (SPEC §2.14 step 4 shape, shared with the compile spawn)
// ---------------------------------------------------------------------------

export interface SpawnResearchArgs {
  inputPath: string;
  outputPath: string;
}

export interface SpawnResearchResult {
  spawned: boolean;
  pid?: number;
  argv?: string[];
  error?: string;
}

export interface SpawnResearchDeps {
  spawnFn?: typeof spawn;
  repoRootFn?: () => Promise<string> | string;
}

/**
 * `pa run <skill> --prompt-args "input=<abs> output=<abs>"`, detached
 * (`windowsHide`, `stdio: 'ignore'`, `unref()`) so the job's tick returns
 * immediately and the job process can exit while the research run continues.
 * The repo root comes from this module's own location, never `process.cwd()`
 * (Task Scheduler launches pa with `Start In: N/A`).
 */
export async function spawnResearch(args: SpawnResearchArgs, deps: SpawnResearchDeps = {}): Promise<SpawnResearchResult> {
  const doSpawn = deps.spawnFn ?? spawn;
  const repoRoot = await (deps.repoRootFn ?? (() => repoRootFromModule(__filename)))();
  const promptArgs = `input=${args.inputPath} output=${args.outputPath}`;
  const argv = [join(repoRoot, 'pa', 'dist', 'bin', 'pa.js'), 'run', RESEARCH_SKILL, '--prompt-args', promptArgs];
  try {
    const child = doSpawn(process.execPath, argv, {
      detached: true,
      windowsHide: true,
      stdio: 'ignore',
      env: process.env,
    });
    child.unref();
    return { spawned: true, pid: child.pid, argv };
  } catch (err) {
    return { spawned: false, argv, error: err instanceof Error ? err.message : String(err) };
  }
}

// ---------------------------------------------------------------------------
// Ingest (SPEC §2.9 research ingest rules)
// ---------------------------------------------------------------------------

export type RejectWhy = 'no-source' | 'bad-source' | 'future-date' | 'shape';

export interface IngestRejection {
  path: string;
  why: RejectWhy;
}

export interface IngestResult {
  store: ProfileStoreFile;
  accepted: number;
  rejected: IngestRejection[];
}

interface EvidenceField {
  value: unknown;
  asOf?: unknown;
  sources?: unknown;
}

/** `https://…` and no longer than §2.9's 300 chars. */
function isUsableSource(source: string): boolean {
  return source.startsWith('https://') && source.length <= MAX_SOURCE_CHARS;
}

/**
 * The one evidence gate every field passes, in this order, returning the reject
 * reason or `undefined` for accept:
 *   shape  — the field is not `{value, asOf, sources[]}` with a usable value
 *   future-date — `asOf` is past `nowMs`
 *   no-source / bad-source — the sources array is empty, or an entry is not an
 *      https URL of at most 300 chars
 *
 * One dated https source is enough for every delta; the two-source/two-site
 * rule was removed by operator directive 2026-11-28 (vi-1113539c5971).
 */
function checkEvidence(
  field: EvidenceField,
  opts: { nowMs: number },
): RejectWhy | undefined {
  const asOfMs = Date.parse(typeof field.asOf === 'string' ? field.asOf : '');
  if (Number.isNaN(asOfMs)) return 'shape';
  if (asOfMs > opts.nowMs) return 'future-date';
  if (!Array.isArray(field.sources)) return 'shape';
  if (field.sources.length === 0) return 'no-source';
  for (const source of field.sources) {
    if (typeof source !== 'string' || !isUsableSource(source)) return 'bad-source';
  }
  return undefined;
}

function isStrengthValue(value: unknown): value is number {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0 && value <= 1;
}

/**
 * Fold one researched output object (§2.15's shape) into `store.researched`.
 * Returns a NEW store: the input is never mutated, a rejected field is never
 * written, and a malformed document ingests nothing rather than throwing.
 * The `merged` view is retained for call-site compatibility; no gate consults
 * it since the two-source rule was removed.
 */
export function ingestResearchOutput(
  raw: unknown,
  store: ProfileStoreFile,
  merged: MergedProfiles,
  nowMs: number,
): IngestResult {
  // A JSON round-trip, not structuredClone: PT8 is a pure-JSON document, and
  // the ingest must never hand back a handle into the store it was given.
  const next = JSON.parse(JSON.stringify(store ?? emptyProfileStore())) as ProfileStoreFile;
  next.researched = next.researched ?? { models: {}, clis: {} };
  next.researched.models = next.researched.models ?? {};
  next.researched.clis = next.researched.clis ?? {};
  const rejected: IngestRejection[] = [];
  let accepted = 0;

  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return { store: next, accepted, rejected };

  const models = (raw as { models?: unknown }).models;
  if (models && typeof models === 'object' && !Array.isArray(models)) {
    for (const [modelId, entry] of Object.entries(models as Record<string, unknown>)) {
      if (!entry || typeof entry !== 'object' || Array.isArray(entry)) {
        rejected.push({ path: `models.${modelId}`, why: 'shape' });
        continue;
      }
      const strengths = (entry as { strengths?: unknown }).strengths;
      if (strengths && typeof strengths === 'object' && !Array.isArray(strengths)) {
        for (const [key, field] of Object.entries(strengths as Record<string, unknown>)) {
          const path = `models.${modelId}.strengths.${key}`;
          if (!STRENGTH_KEYS.includes(key as StrengthKey)) {
            rejected.push({ path, why: 'shape' });
            continue;
          }
          const f = (field ?? {}) as EvidenceField;
          if (!isStrengthValue(f.value)) {
            rejected.push({ path, why: 'shape' });
            continue;
          }
          const why = checkEvidence(f, { nowMs });
          if (why) {
            rejected.push({ path, why });
            continue;
          }
          const model = (next.researched.models[modelId] ??= {});
          model.strengths = model.strengths ?? {};
          model.strengths[key as StrengthKey] = {
            value: f.value,
            asOf: f.asOf as string,
            sources: [...(f.sources as string[])],
          };
          accepted += 1;
        }
      }
      const contextWindow = (entry as { context_window?: unknown }).context_window;
      if (contextWindow !== undefined) {
        const path = `models.${modelId}.context_window`;
        const f = (contextWindow ?? {}) as EvidenceField;
        // A token count, not a 0-1 strength: the same one-source evidence rule
        // applies to every field, strengths and context_window alike.
        if (typeof f.value !== 'number' || !Number.isFinite(f.value) || f.value <= 0) {
          rejected.push({ path, why: 'shape' });
        } else {
          const why = checkEvidence(f, { nowMs });
          if (why) rejected.push({ path, why });
          else {
            const model = (next.researched.models[modelId] ??= {});
            model.context_window = { value: f.value, asOf: f.asOf as string, sources: [...(f.sources as string[])] };
            accepted += 1;
          }
        }
      }
    }
  }

  const clis = (raw as { clis?: unknown }).clis;
  if (clis && typeof clis === 'object' && !Array.isArray(clis)) {
    for (const [name, entry] of Object.entries(clis as Record<string, unknown>)) {
      const capabilities = (entry as { capabilities?: unknown } | null)?.capabilities;
      if (!capabilities || typeof capabilities !== 'object' || Array.isArray(capabilities)) {
        rejected.push({ path: `clis.${name}`, why: 'shape' });
        continue;
      }
      for (const [cap, field] of Object.entries(capabilities as Record<string, unknown>)) {
        const path = `clis.${name}.capabilities.${cap}`;
        const f = (field ?? {}) as EvidenceField;
        const ok = typeof f.value === 'boolean' || (typeof f.value === 'string' && f.value !== '');
        if (!ok) {
          rejected.push({ path, why: 'shape' });
          continue;
        }
        const why = checkEvidence(f, { nowMs });
        if (why) {
          rejected.push({ path, why });
          continue;
        }
        const cli = (next.researched.clis[name] ??= { capabilities: {} });
        cli.capabilities = cli.capabilities ?? {};
        cli.capabilities[cap] = { value: f.value as boolean | string, asOf: f.asOf as string, sources: [...(f.sources as string[])] };
        accepted += 1;
      }
    }
  }

  return { store: next, accepted, rejected };
}

// ---------------------------------------------------------------------------
// The measured layer (SPEC §4.19 Edit 1)
// ---------------------------------------------------------------------------

/** Nearest-rank percentile over an ascending array: the ceil(p·n)-th value. */
function nearestRank(sorted: number[], p: number): number {
  if (sorted.length === 0) return 0;
  const rank = Math.min(sorted.length, Math.max(1, Math.ceil(p * sorted.length)));
  return sorted[rank - 1];
}

function round4(n: number): number {
  return Math.round(n * 10_000) / 10_000;
}

function statsFor(lines: WorkerTelemetryRecord[]): MeasuredStats {
  const n = lines.length;
  const ok = lines.filter((l) => l.outcome === 'ok');
  const earlyQuit = ok.filter((l) => typeof l.bytesOut === 'number' && l.bytesOut < 200 && l.toolCalls === 0).length;
  const durations = lines
    .map((l) => l.durationMs)
    .filter((d): d is number => typeof d === 'number' && Number.isFinite(d))
    .sort((a, b) => a - b);
  const turns = lines.filter((l) => typeof l.inputTokens === 'number' && typeof l.outputTokens === 'number');
  return {
    n,
    successRate: n === 0 ? 0 : round4(ok.length / n),
    earlyQuitRate: ok.length === 0 ? 0 : round4(earlyQuit / ok.length),
    p50Ms: nearestRank(durations, 0.5),
    p90Ms: nearestRank(durations, 0.9),
    tokensPerTurn: turns.length === 0
      ? null
      : Math.round(turns.reduce((sum, l) => sum + (l.inputTokens as number) + (l.outputTokens as number), 0) / turns.length),
  };
}

/**
 * The store's `measured` layer from the telemetry lines inside the window.
 *
 * Only lines that carry an `outcome` are counted — a pre-RP2 line has none, and
 * counting it would report a success rate over dispatches nobody recorded an
 * exit for. `byWorkerModel` is keyed `<worker>|<model>` and skips a line with
 * no model id (there is no cell for it). Rates are rounded to 4 decimals so a
 * hand-checkable fixture lands on an exact value.
 */
export function computeMeasured(
  lines: WorkerTelemetryRecord[],
  nowMs: number,
  windowDays: number,
): ProfileStoreFile['measured'] {
  const window = (typeof windowDays === 'number' && Number.isFinite(windowDays) && windowDays > 0 ? windowDays : 14) * DAY_MS;
  const startMs = nowMs - window;
  const inWindow = (Array.isArray(lines) ? lines : []).filter((l) => {
    if (!l || typeof l !== 'object' || typeof l.worker !== 'string' || l.worker === '') return false;
    if (typeof l.outcome !== 'string') return false;
    const at = Date.parse(typeof l.at === 'string' ? l.at : '');
    if (Number.isNaN(at) || at < startMs || at > nowMs) return false;
    return true;
  });
  const byWorker: Record<string, MeasuredStats> = {};
  const byWorkerModel: Record<string, MeasuredStats> = {};
  const perWorker = new Map<string, WorkerTelemetryRecord[]>();
  const perWorkerModel = new Map<string, WorkerTelemetryRecord[]>();
  for (const l of inWindow) {
    if (!perWorker.has(l.worker)) perWorker.set(l.worker, []);
    perWorker.get(l.worker)!.push(l);
    if (typeof l.model === 'string' && l.model !== '') {
      const key = `${l.worker}|${l.model}`;
      if (!perWorkerModel.has(key)) perWorkerModel.set(key, []);
      perWorkerModel.get(key)!.push(l);
    }
  }
  for (const [worker, group] of perWorker) byWorker[worker] = statsFor(group);
  for (const [key, group] of perWorkerModel) byWorkerModel[key] = statsFor(group);
  return {
    asOf: new Date(nowMs).toISOString(),
    window_days: window / DAY_MS,
    byWorker,
    byWorkerModel,
  };
}

/** Write the PT9 input document. mkdir -p first; an IO fault throws to the job,
 *  which records it rather than starting a research run with no input. */
export async function writeResearchInput(input: ResearchInput): Promise<string> {
  const path = profileResearchInputPath();
  await mkdir(profileResearchDir(), { recursive: true });
  await writeFileAtomic(path, JSON.stringify(input, null, 2));
  return path;
}

/** PT9 output.json with its mtime, or `undefined` when it is absent. An
 *  unparseable file returns `{ json: undefined }` with the mtime, so the caller
 *  can report `unreadable` rather than silently ingesting nothing. */
export async function readResearchOutput(): Promise<{ json: unknown; mtimeMs: number } | undefined> {
  const path = profileResearchOutputPath();
  let mtimeMs: number;
  try {
    mtimeMs = (await stat(path)).mtimeMs;
  } catch {
    return undefined;
  }
  let json: unknown;
  try {
    json = JSON.parse(await readFile(path, 'utf8'));
  } catch {
    json = undefined;
  }
  return { json, mtimeMs };
}