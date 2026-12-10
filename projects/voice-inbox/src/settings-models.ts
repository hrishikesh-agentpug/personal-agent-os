/**
 * Settings → Models: the read model behind `GET/PATCH /api/v1/settings/models`
 * (settings-and-models wave, WP1, 2026-10-24).
 *
 * Two jobs, one module, because the page's whole point is that the toggles and
 * the facts they sit next to come from the same read:
 *
 * Assistants that change these switches MUST go through
 * PATCH /api/v1/settings/models (use `dry_run: true` first) — never write
 * model-prefs.json directly — so the no-auto-helper save guard always applies.
 *
 *  1. The PREFERENCES STORE — `~/.pa/model-prefs.json`, exactly
 *         { "cli": { "<cli>": boolean }, "model": { "<cli>/<model>": boolean } }
 *     Missing file, missing key, or `true` all mean ENABLED. Only an explicit
 *     `false` disables (the literal-false doctrine the rest of pa uses for
 *     channel config). The file is machine-global, not tenant-scoped: dispatch
 *     (`pa/src/model-prefs.ts`, WP2) reads it for every tenant.
 *
 *  2. The INVENTORY SNAPSHOT — the worker roster from `<PA_HOME>/config.yaml`
 *     (`workers[]`: name, priority, manual_only, pinned `--model`, declared
 *     `tunables.model.values`), models additionally OBSERVED from run metadata
 *     (`<PA_HOME>/logs/<skill>/*.meta` extraArgs) and from opencode's
 *     model-health catalog, live quota (`<PA_HOME>/quota-state/<worker>.json`),
 *     cooldowns (`rate-limit-state.json`), per-model limits
 *     (`opencode-model-health.json`) and this week's cost (`logs/usage.jsonl`
 *     priced through pa's own `model-pricing` so the numbers match `pa costs`),
 *     plus pa's `cli-model-catalog` job output (`~/.pa/model-catalog.json`),
 *     parsed by pa's SHARED model-catalog module (`pa/dist/src/lib/
 *     model-catalog.js` — one parser, one zero-guess contract: missing,
 *     corrupt, wrong-version or shape-wrong content contributes nothing, so a
 *     worker is never deprecated by a guess), which is the SINGLE SOURCE OF
 *     TRUTH for a worker it covers: its `live` lineup plus the config's pinned
 *     `--model` IS that worker's model set — the declared list, observed run
 *     models and the health catalog are not consulted, and no row is ever
 *     flagged `deprecated`.
 *
 * Every read fails soft: a missing, unreadable or malformed file contributes
 * nothing and never throws. The ONE exception is a write, which reports its
 * failure so the API can answer a real 500 instead of pretending.
 *
 * Freshness, not just value: a quota number without its age is a lie by
 * omission (DESIGN-v3-metadata §"A refresh path"), so every quota block
 * carries `measured_at`, `age_ms` and `stale` — stale means the file is older
 * than its source's own freshness limit (provider-api/estimate 60 min,
 * stream 7 days: pa's `quota-headroom.ts` thresholds, mirrored here because
 * this package cannot import pa's TypeScript).
 */

import { createRequire } from 'node:module';
import { mkdirSync, readFileSync, readdirSync, renameSync, statSync, writeFileSync } from 'node:fs';
import { randomBytes } from 'node:crypto';
import { dirname, join } from 'node:path';
import { parse as parseYaml } from 'yaml';
import { paHome } from './config.js';

// --- Preferences store ------------------------------------------------------

export interface ModelPrefs {
  cli: Record<string, boolean>;
  model: Record<string, boolean>;
}

/** `<PA_HOME>/model-prefs.json` — the one file dispatch also reads. */
export function modelPrefsPath(home: string = paHome()): string {
  return join(home, 'model-prefs.json');
}

function booleanRecord(value: unknown): Record<string, boolean> {
  const out: Record<string, boolean> = {};
  if (value === null || typeof value !== 'object' || Array.isArray(value)) return out;
  for (const [key, raw] of Object.entries(value as Record<string, unknown>)) {
    if (typeof raw === 'boolean') out[key] = raw;
  }
  return out;
}

/**
 * Read the prefs file. Missing/unreadable/malformed/non-object all read as
 * EMPTY (= everything enabled) — never throws, never logs. Non-boolean values
 * inside an otherwise valid object are dropped rather than trusted.
 */
export function readModelPrefs(path: string = modelPrefsPath()): ModelPrefs {
  try {
    const parsed: unknown = JSON.parse(readFileSync(path, 'utf8'));
    if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) {
      return { cli: {}, model: {} };
    }
    const obj = parsed as Record<string, unknown>;
    return { cli: booleanRecord(obj['cli']), model: booleanRecord(obj['model']) };
  } catch {
    return { cli: {}, model: {} };
  }
}

/** Missing ⇒ enabled. Only a literal `false` disables. */
export function isCliEnabled(prefs: ModelPrefs, cli: string): boolean {
  return prefs.cli[cli] !== false;
}

/** `model` is the RAW value passed to `--model` (e.g. `kilo/kilo-auto/free`). */
export function isModelEnabled(prefs: ModelPrefs, cli: string, model: string): boolean {
  return prefs.model[`${cli}/${model}`] !== false;
}

/**
 * Atomic, serialized write. The rename is what keeps a crash mid-write from
 * leaving a half-file that dispatch would then read as "everything enabled";
 * the promise chain is what keeps two concurrent PATCHes from losing one
 * toggle to a read-modify-write race inside THIS process (another process
 * only ever reads the file).
 */
let writeChain: Promise<unknown> = Promise.resolve();

/** Test seam: drop any queued write chain between suites. */
export function __resetModelPrefsWriteQueueForTests(): void {
  writeChain = Promise.resolve();
}

function writeModelPrefsNow(prefs: ModelPrefs, path: string): void {
  mkdirSync(dirname(path), { recursive: true });
  const tmp = `${path}.${process.pid}.${randomBytes(4).toString('hex')}.tmp`;
  writeFileSync(tmp, `${JSON.stringify({ cli: prefs.cli, model: prefs.model }, null, 2)}\n`, 'utf8');
  renameSync(tmp, path);
}

export type ModelPrefsWriteResult =
  | { ok: true; prefs: ModelPrefs; changed: string[] }
  | { ok: true; dry_run: true; check: AutoHelperCheck; warning: string | null }
  | { ok: false; error: string; status: number }
  | {
      ok: false;
      status: 409;
      error: 'no_auto_helper';
      warning: string;
      check: AutoHelperCheck;
    };

/** Shape + roster validation for a PATCH body, mirroring the file's own shape. */
function validatePatch(
  body: Record<string, unknown>,
  knownClis: ReadonlySet<string>,
): { ok: true; patch: ModelPrefs } | { ok: false; error: string } {
  const allowed = new Set(['cli', 'model']);
  for (const key of Object.keys(body)) {
    if (!allowed.has(key)) return { ok: false, error: `unknown field: ${key}` };
  }
  const patch: ModelPrefs = { cli: {}, model: {} };
  let entries = 0;
  for (const group of ['cli', 'model'] as const) {
    const raw = body[group];
    if (raw === undefined) continue;
    if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) {
      return { ok: false, error: `${group} must be an object` };
    }
    for (const [key, value] of Object.entries(raw as Record<string, unknown>)) {
      if (typeof value !== 'boolean') {
        return { ok: false, error: `${group}.${key} must be true or false` };
      }
      if (group === 'cli') {
        // A machine with no readable roster has nothing to validate against —
        // accept the id rather than make the store unwritable.
        if (knownClis.size > 0 && !knownClis.has(key)) {
          return { ok: false, error: `unknown cli: ${key}` };
        }
      } else {
        const slash = key.indexOf('/');
        if (slash <= 0 || slash === key.length - 1) {
          return { ok: false, error: `model keys must be "<cli>/<model>": ${key}` };
        }
        const cli = key.slice(0, slash);
        if (knownClis.size > 0 && !knownClis.has(cli)) {
          return { ok: false, error: `unknown cli: ${cli}` };
        }
      }
      patch[group][key] = value;
      entries += 1;
    }
  }
  if (entries === 0) return { ok: false, error: 'no changes' };
  return { ok: true, patch };
}

export interface ModelPrefsOptions {
  /** Defaults to `modelPrefsPath()`. */
  path?: string;
  /** Defaults to `readModelRoster({ configPath }).map(w => w.id)`. */
  knownClis?: ReadonlySet<string>;
  configPath?: string;
  /** The PA_HOME the save-guard's candidate snapshots read (roster, quota,
   *  rate-limit state). Defaults to `paHome()`. */
  home?: string;
}

/**
 * Apply one PATCH body: validate → read → merge → atomic write. The merge is
 * additive, so a PATCH naming one model preserves every other pref exactly as
 * it was (including ids this machine's roster no longer lists).
 *
 * The NO-AUTO-HELPER save guard (2026-11-29 incident: switches copied between
 * machines left nothing auto-pickable and every Inbox task parked ~10 h with
 * no warning): before writing, the merged prefs are evaluated as a candidate
 * snapshot, and a change that would take the machine's LAST auto-pickable
 * helper away is refused with 409 `no_auto_helper` unless the body carries
 * `confirm_no_auto_helper: true`. `dry_run: true` answers the same check and
 * never writes. Both keys are non-toggle body keys, stripped before
 * validation. A machine that is ALREADY fully blocked can always be edited
 * (before.auto is empty ⇒ the guard cannot fire), so switching Claude back ON
 * is never refused.
 */
export function applyModelPrefsBody(
  body: Record<string, unknown>,
  opts: ModelPrefsOptions = {},
): Promise<ModelPrefsWriteResult> {
  const path = opts.path ?? modelPrefsPath();
  const confirmNoAutoHelper = body['confirm_no_auto_helper'] === true;
  const dryRun = body['dry_run'] === true;
  let toggleBody: Record<string, unknown> = body;
  if ('confirm_no_auto_helper' in body || 'dry_run' in body) {
    toggleBody = { ...body };
    delete toggleBody['confirm_no_auto_helper'];
    delete toggleBody['dry_run'];
  }
  const knownClis =
    opts.knownClis ?? new Set(readModelRoster({ configPath: opts.configPath }).map((w) => w.id));
  const validated = validatePatch(toggleBody, knownClis);
  if (!validated.ok) {
    return Promise.resolve({ ok: false, error: validated.error, status: 400 });
  }

  const run = async (): Promise<ModelPrefsWriteResult> => {
    const current = readModelPrefs(path);
    const next: ModelPrefs = {
      cli: { ...current.cli, ...validated.patch.cli },
      model: { ...current.model, ...validated.patch.model },
    };
    const changed = [
      ...Object.keys(validated.patch.cli).map((id) => `cli:${id}`),
      ...Object.keys(validated.patch.model).map((key) => `model:${key}`),
    ];
    // The guard runs inside run() so it merges the SAME `current` the write
    // would (the serialised writeChain keeps concurrent PATCHes consistent).
    let warning: string | null = null;
    let check: AutoHelperCheck | null = null;
    try {
      const after = autoPickableHelpers(
        await buildSettingsModelsSnapshot({ home: opts.home, configPath: opts.configPath, prefs: next }),
      );
      check = after;
      if (after.auto.length === 0) {
        const before = autoPickableHelpers(
          await buildSettingsModelsSnapshot({
            home: opts.home,
            configPath: opts.configPath,
            prefs: current,
          }),
        );
        if (before.auto.length > 0) warning = noAutoHelperWarning(after);
      }
    } catch {
      // A snapshot fault must never make the page unwritable — the save
      // proceeds unguarded (every snapshot read is individually tolerant, so
      // reaching here means something broke that a refusal could not fix).
      check = null;
      warning = null;
    }
    if (dryRun) return { ok: true, dry_run: true, check: check ?? { auto: [], manualOnly: [], blocked: [] }, warning };
    if (warning !== null && !confirmNoAutoHelper && check !== null) {
      return { ok: false, status: 409, error: 'no_auto_helper', warning, check };
    }
    try {
      writeModelPrefsNow(next, path);
      return { ok: true, prefs: next, changed };
    } catch {
      return { ok: false, error: 'could not write model preferences', status: 500 };
    }
  };

  const queued = writeChain.then(run, run);
  writeChain = queued.catch(() => undefined);
  return queued;
}

// --- Inventory --------------------------------------------------------------

export interface RosterWorker {
  id: string;
  priority: number;
  manualOnly: boolean;
  /** The `--model` value the config's own args pin, when it pins one. */
  pinnedModel: string | null;
  /** `tunables.model.values` — the hand-written list; may be empty/absent. */
  declaredModels: string[];
  /** `tunables.effort.values` — the hand-written effort list; may be
   *  empty/absent (operator model select, 2026-11-13). Declared config order
   *  is the rank (pa's effortVocabularyFor consumes it verbatim). */
  declaredEfforts: string[];
}

function stringArray(value: unknown): string[] {
  if (!Array.isArray(value)) return [];
  return value.filter((v): v is string => typeof v === 'string' && v.length > 0);
}

/** Per-id display facts from the catalog `details`. The pricing fields are the
 *  per-variant (= per model-effort for devin) rates `devin models list
 *  --format json` states (pa cli-model-catalog RC1, 2026-11-11); each is kept
 *  only when it is a finite, non-negative number — never zero-filled. */
export interface CatalogModelDetails {
  label?: string;
  family?: string;
  free?: boolean;
  inputPerM?: number;
  cachedInputPerM?: number;
  outputPerM?: number;
  costTier?: string;
}

function rateOf(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0 ? value : undefined;
}

function detailsOf(value: unknown): Record<string, CatalogModelDetails> {
  const out: Record<string, CatalogModelDetails> = {};
  if (value === null || typeof value !== 'object' || Array.isArray(value)) return out;
  for (const [id, raw] of Object.entries(value as Record<string, unknown>)) {
    if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) continue;
    const d = raw as Record<string, unknown>;
    const entry: CatalogModelDetails = {};
    if (typeof d['label'] === 'string' && d['label'].length > 0) entry.label = d['label'];
    if (typeof d['family'] === 'string' && d['family'].length > 0) entry.family = d['family'];
    if (typeof d['free'] === 'boolean') entry.free = d['free'];
    const input = rateOf(d['inputPerM']);
    const cached = rateOf(d['cachedInputPerM']);
    const output = rateOf(d['outputPerM']);
    if (input !== undefined) entry.inputPerM = input;
    if (cached !== undefined) entry.cachedInputPerM = cached;
    if (output !== undefined) entry.outputPerM = output;
    if (typeof d['costTier'] === 'string' && d['costTier'].trim().length > 0) entry.costTier = d['costTier'].trim();
    if (Object.keys(entry).length > 0) out[id] = entry;
  }
  return out;
}

function pinnedModelOf(args: unknown): string | null {
  if (!Array.isArray(args)) return null;
  for (let i = 0; i < args.length; i++) {
    if (args[i] !== '--model') continue;
    const next = args[i + 1];
    // A template placeholder ({value}) is the tunable's own arg spec, not a pin.
    if (typeof next === 'string' && next.length > 0 && !next.includes('{')) return next;
    return null;
  }
  return null;
}

export interface RosterOptions {
  /** Defaults to `<PA_HOME>/config.yaml`. */
  configPath?: string;
  home?: string;
}

/**
 * The CLI roster, in config order (which is the priority order the page
 * renders). Missing/unparseable config, or a non-list `workers:` block ⇒ [].
 * Workers with no `name` are skipped rather than rendered as blanks.
 */
export function readModelRoster(opts: RosterOptions = {}): RosterWorker[] {
  const configPath = opts.configPath ?? join(opts.home ?? paHome(), 'config.yaml');
  let parsed: unknown;
  try {
    parsed = parseYaml(readFileSync(configPath, 'utf8'));
  } catch {
    return [];
  }
  if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) return [];
  const workers = (parsed as Record<string, unknown>)['workers'];
  if (!Array.isArray(workers)) return [];
  const out: RosterWorker[] = [];
  for (const raw of workers) {
    if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) continue;
    const w = raw as Record<string, unknown>;
    const name = w['name'];
    if (typeof name !== 'string' || name.length === 0) continue;
    const priority = typeof w['priority'] === 'number' && Number.isFinite(w['priority']) ? w['priority'] : out.length + 100;
    const tunables = w['tunables'];
    const modelSpec =
      tunables !== null && typeof tunables === 'object' && !Array.isArray(tunables)
        ? (tunables as Record<string, unknown>)['model']
        : undefined;
    const declaredModels =
      modelSpec !== null && typeof modelSpec === 'object' && !Array.isArray(modelSpec)
        ? stringArray((modelSpec as Record<string, unknown>)['values'])
        : [];
    const effortSpec =
      tunables !== null && typeof tunables === 'object' && !Array.isArray(tunables)
        ? (tunables as Record<string, unknown>)['effort']
        : undefined;
    const declaredEfforts =
      effortSpec !== null && typeof effortSpec === 'object' && !Array.isArray(effortSpec)
        ? stringArray((effortSpec as Record<string, unknown>)['values'])
        : [];
    out.push({
      id: name,
      priority,
      manualOnly: w['manual_only'] === true,
      pinnedModel: pinnedModelOf(w['args']),
      declaredModels,
      declaredEfforts,
    });
  }
  return out;
}

// --- Quota ------------------------------------------------------------------

const MINUTE_MS = 60_000;
const DAY_MS = 24 * 60 * MINUTE_MS;
/** The source's own freshness limit (pa/src/lib/model-router/quota-headroom.ts). */
const FRESH_LIMIT_MS: Record<string, number> = {
  'provider-api': 60 * MINUTE_MS,
  estimate: 60 * MINUTE_MS,
  stream: 7 * DAY_MS,
  none: 0,
};

export interface SettingsModelQuotaWindow {
  minutes: number;
  label: string;
  used_pct: number;
  resets_at: string | null;
  /** The quota pool this window belongs to. A merged worker carries several
   *  pools in ONE file (agy: gemini models + claude/gpt "3p" models), each
   *  with its own 5h and weekly limits. `null` = the file names no pool, so
   *  the window counts toward the worker's single quota. */
  pool: 'gemini' | '3p' | null;
  /** Which models draw on this window: `'paid'` = only the worker's paid
   *  models (devin's plan usage — its Free models keep running when it is
   *  spent); `null` = every model. */
  scope: 'paid' | null;
}
export interface SettingsModelQuota {
  /** A real file with at least one window. */
  available: boolean;
  source: string | null;
  confidence: string | null;
  measured_at: string | null;
  age_ms: number | null;
  /** Older than the source's freshness limit — the number may still be shown,
   *  but never as a live fact. */
  stale: boolean;
  windows: SettingsModelQuotaWindow[];
  note: string | null;
}

const EMPTY_QUOTA: SettingsModelQuota = {
  available: false,
  source: null,
  confidence: null,
  measured_at: null,
  age_ms: null,
  stale: true,
  windows: [],
  note: null,
};

function windowsOf(raw: unknown): SettingsModelQuotaWindow[] {
  if (!Array.isArray(raw)) return [];
  const out: SettingsModelQuotaWindow[] = [];
  for (const entry of raw) {
    if (entry === null || typeof entry !== 'object' || Array.isArray(entry)) continue;
    const w = entry as Record<string, unknown>;
    const minutes = typeof w['minutes'] === 'number' ? w['minutes'] : Number(w['minutes']);
    const used = typeof w['usedPct'] === 'number' ? w['usedPct'] : NaN;
    if (!Number.isFinite(minutes) || !Number.isFinite(used)) continue;
    const pool = w['pool'] === 'gemini' || w['pool'] === '3p' ? w['pool'] : null;
    out.push({
      minutes,
      label: typeof w['label'] === 'string' && w['label'].length > 0 ? w['label'] : `${minutes}m`,
      used_pct: used,
      resets_at: typeof w['resetsAt'] === 'string' ? w['resetsAt'] : null,
      pool,
      scope: w['scope'] === 'paid' ? 'paid' : null,
    });
  }
  // Shortest window first (5-hour before weekly), regardless of the order the
  // poller happened to write: the page draws two bars in a fixed order and
  // must not swap them because one provider lists its windows differently.
  return out.sort((a, b) => a.minutes - b.minutes);
}

/** `<PA_HOME>/quota-state/<worker>.json`, tolerant of the schema's absences. */
function readQuotaState(worker: string, dir: string, nowMs: number): SettingsModelQuota {
  let parsed: unknown;
  try {
    parsed = JSON.parse(readFileSync(join(dir, `${worker}.json`), 'utf8'));
  } catch {
    return EMPTY_QUOTA;
  }
  if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) return EMPTY_QUOTA;
  const file = parsed as Record<string, unknown>;
  if (file['schemaVersion'] !== 1) return EMPTY_QUOTA;
  const source = typeof file['source'] === 'string' ? file['source'] : null;
  if (source === null || FRESH_LIMIT_MS[source] === undefined) return EMPTY_QUOTA;
  const windows = windowsOf(file['windows']);
  const at = typeof file['at'] === 'string' ? file['at'] : null;
  const atMs = at === null ? NaN : Date.parse(at);
  const ageMs = Number.isNaN(atMs) ? null : Math.max(0, nowMs - atMs);
  const stale = ageMs === null || source === 'none' || ageMs > FRESH_LIMIT_MS[source];
  return {
    available: source !== 'none' && windows.length > 0,
    source,
    confidence: typeof file['confidence'] === 'string' ? file['confidence'] : null,
    measured_at: at,
    age_ms: ageMs,
    stale,
    windows,
    note: typeof file['note'] === 'string' ? file['note'] : null,
  };
}

// --- Cooldowns / per-model limits -------------------------------------------

export interface SettingsModelCooldown {
  until: string;
  classification: string | null;
  reason: string;
}

/** One live per-model bench record (`<cli>::<model>` state key) for a worker —
 *  the availability module's bench rows (D6, 2026-11-14): previously these keys
 *  were read but never rendered. `reason` is the module row's closed verdict
 *  word (`'bench'`), `classification` the state entry's class when present. */
export interface SettingsModelBench {
  model: string;
  until: string;
  classification: string | null;
  reason: string;
}

/** Which evidence a limited model row's `limited_until` came from: a
 *  dispatch-grade bench record wins over the opencode free-model health
 *  (display evidence only, D4). `null` = no evidence, row is not limited. */
export type SettingsModelLimitedSource = 'rate-limit-bench' | 'opencode-health';

export interface CooldownRead {
  /** Every live (unexpired) cooldown by worker id. */
  live: Map<string, SettingsModelCooldown>;
}

function readCooldownStates(path: string, nowMs: number): CooldownRead {
  const live = new Map<string, SettingsModelCooldown>();
  let parsed: unknown;
  try {
    parsed = JSON.parse(readFileSync(path, 'utf8'));
  } catch {
    return { live };
  }
  if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) return { live };
  for (const [worker, raw] of Object.entries(parsed as Record<string, unknown>)) {
    if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) continue;
    const entry = raw as Record<string, unknown>;
    const until = entry['cooldown_until'];
    if (typeof until !== 'string') continue;
    const untilMs = Date.parse(until);
    if (Number.isNaN(untilMs) || untilMs <= nowMs) continue;
    live.set(worker, {
      until,
      classification: typeof entry['classification'] === 'string' ? entry['classification'] : null,
      reason: typeof entry['reason'] === 'string' ? entry['reason'] : '',
    });
  }
  return { live };
}

interface ModelHealth {
  /** `<cli>/<model>` → ISO time it becomes usable again. */
  limitedUntil: Map<string, string>;
  /** The opencode free-model catalog, as raw `opencode/<model>` keys. */
  catalog: string[];
}

function readModelHealth(path: string, nowMs: number): ModelHealth {
  const limitedUntil = new Map<string, string>();
  const catalog: string[] = [];
  let parsed: unknown;
  try {
    parsed = JSON.parse(readFileSync(path, 'utf8'));
  } catch {
    return { limitedUntil, catalog };
  }
  if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) {
    return { limitedUntil, catalog };
  }
  const obj = parsed as Record<string, unknown>;
  const models = obj['models'];
  if (models !== null && typeof models === 'object' && !Array.isArray(models)) {
    for (const [key, raw] of Object.entries(models as Record<string, unknown>)) {
      if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) continue;
      const nextOkAt = (raw as Record<string, unknown>)['nextOkAt'];
      if (typeof nextOkAt !== 'number' || !Number.isFinite(nextOkAt) || nextOkAt <= nowMs) continue;
      limitedUntil.set(key, new Date(nextOkAt).toISOString());
    }
  }
  catalog.push(...stringArray(obj['catalog']));
  return { limitedUntil, catalog };
}

// --- Observed models --------------------------------------------------------

/** Newest-first `.meta` scan bounds — pa's own tunables-observed.ts defaults. */
const OBSERVED_MAX_FILES = 200;
const OBSERVED_MAX_AGE_DAYS = 90;

function dateKey(name: string): number | undefined {
  const m = /^(\d{8})-/.exec(name);
  if (!m) return undefined;
  const n = Number(m[1]);
  return Number.isFinite(n) ? n : undefined;
}

/**
 * Models actually used on this box: `--model <value>` mined from run metadata
 * (`<logsDir>/<skill>/<ts>-<hex>.meta` extraArgs). Same source pa's
 * tunables-observed mines, bounded to the newest OBSERVED_MAX_FILES files so a
 * settings page open can never turn into a full-logs walk.
 */
function readObservedModels(logsDir: string, nowMs: number): Map<string, string[]> {
  // The scan stats every recent .meta file (thousands) — ~0.7-1.6 s of the
  // ~1 s GET /settings/models cost, measured 2026-11-23. It reads run HISTORY
  // (models seen in the last OBSERVED_MAX_AGE_DAYS), not live state, so a
  // short per-directory cache is safe; prefs, cooldowns, quota and the catalog
  // stay read fresh on every call (PATCH answers from the same builder).
  const hit = observedCache.get(logsDir);
  if (hit && Date.now() - hit.at < OBSERVED_CACHE_TTL_MS) return cloneObserved(hit.map);
  const fresh = scanObservedModels(logsDir, nowMs);
  observedCache.set(logsDir, { at: Date.now(), map: fresh });
  return cloneObserved(fresh);
}

const OBSERVED_CACHE_TTL_MS = 60_000;
const observedCache = new Map<string, { at: number; map: Map<string, string[]> }>();

/** Test seam: forget cached observed-model scans. */
export function __resetObservedModelsCacheForTests(): void {
  observedCache.clear();
}

function cloneObserved(map: Map<string, string[]>): Map<string, string[]> {
  return new Map(Array.from(map, ([k, v]) => [k, v.slice()]));
}

function scanObservedModels(logsDir: string, nowMs: number): Map<string, string[]> {
  const out = new Map<string, string[]>();
  let skillDirs: string[];
  try {
    skillDirs = readdirSync(logsDir, { withFileTypes: true })
      .filter((e) => e.isDirectory())
      .map((e) => e.name);
  } catch {
    return out;
  }
  const cutoff = Number(
    new Date(nowMs - OBSERVED_MAX_AGE_DAYS * DAY_MS)
      .toISOString()
      .slice(0, 10)
      .replace(/-/g, ''),
  );
  const files: Array<{ name: string; path: string; mtime: number }> = [];
  for (const skill of skillDirs) {
    let names: string[];
    try {
      names = readdirSync(join(logsDir, skill));
    } catch {
      continue;
    }
    for (const name of names) {
      if (!name.endsWith('.meta')) continue;
      const key = dateKey(name);
      if (key !== undefined && key < cutoff) continue;
      const path = join(logsDir, skill, name);
      try {
        files.push({ name, path, mtime: statSync(path).mtimeMs });
      } catch {
        // vanished mid-scan — skip
      }
    }
  }
  files.sort((a, b) => (a.mtime === b.mtime ? (a.name < b.name ? 1 : -1) : b.mtime - a.mtime));
  for (const file of files.slice(0, OBSERVED_MAX_FILES)) {
    let meta: Record<string, unknown>;
    try {
      const parsed: unknown = JSON.parse(readFileSync(file.path, 'utf8'));
      if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) continue;
      meta = parsed as Record<string, unknown>;
    } catch {
      continue;
    }
    const worker = meta['worker'];
    const args = meta['extraArgs'];
    if (typeof worker !== 'string' || !Array.isArray(args)) continue;
    const seen = out.get(worker) ?? [];
    for (let i = 0; i < args.length; i++) {
      if (args[i] !== '--model') continue;
      const value = args[i + 1];
      if (typeof value === 'string' && value.length > 0 && !seen.includes(value)) seen.push(value);
    }
    out.set(worker, seen);
  }
  return out;
}

// --- Cost -------------------------------------------------------------------

export interface SettingsModelCost {
  window_days: number;
  runs: number;
  tokens: number;
  /** List-price estimate; null when no record in the window is priced. */
  est_usd: number | null;
  /** Runs whose model/worker had no price — `est_usd` covers the rest only, so
   *  a partial total can never read as the whole week's spend. */
  unpriced_runs: number;
}

export interface PriceSummary {
  input: number;
  output: number;
  cache_read: number | null;
  /** How many of the worker's models resolve to this price. */
  models: number;
  models_total: number;
}

interface PricingModule {
  DEFAULT_MODEL_PRICING: Record<string, { input: number; output: number; cacheRead?: number }>;
  loadModelPricing(): Promise<Record<string, { input: number; output: number; cacheRead?: number }>>;
  priceKeyFor(worker: string, model?: string): string;
  estimateRecordCostUsd(
    record: {
      worker: string;
      model?: string;
      tokensIn: number;
      tokensOut: number;
      tokensThinking?: number;
      tokensCacheRead?: number;
    },
    table: Record<string, { input: number; output: number; cacheRead?: number }>,
  ): number | null;
}

const paRequire = createRequire(import.meta.url);

/**
 * pa's pricing module, lazily from `pa/dist` (the system-status.ts identity.ts
 * precedent). Using pa's own table keeps this page and `pa costs` from ever
 * quoting two different numbers for the same run. Absent build ⇒ defaults to
 * an unpriced table, so the page shows tokens and runs with no dollar figure
 * rather than inventing one.
 */
function pricingModule(): PricingModule | null {
  try {
    return paRequire('../../../pa/dist/src/lib/model-pricing.js') as PricingModule;
  } catch {
    return null;
  }
}

interface UsageTotals {
  costs: Map<string, SettingsModelCost>;
}

const COST_WINDOW_DAYS = 7;

/**
 * This week's usage per worker from `<logsDir>/usage.jsonl` — runs, tokens and
 * a list-price dollar estimate. Malformed lines and unparseable timestamps are
 * skipped; a missing ledger reads as no cost at all (never zero, which would
 * claim "measured nothing happened").
 */
async function readUsageTotals(
  usagePath: string,
  nowMs: number,
  pricingOverride?: PricingModule | null,
): Promise<UsageTotals> {
  const costs = new Map<string, SettingsModelCost>();
  let raw: string;
  try {
    raw = readFileSync(usagePath, 'utf8');
  } catch {
    return { costs };
  }
  const pricing = pricingOverride === undefined ? pricingModule() : pricingOverride;
  const table = pricing === null ? undefined : await pricing.loadModelPricing().catch(() => undefined);
  const sinceMs = nowMs - COST_WINDOW_DAYS * DAY_MS;

  for (const line of raw.split('\n')) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    let record: Record<string, unknown>;
    try {
      const parsed: unknown = JSON.parse(trimmed);
      if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) continue;
      record = parsed as Record<string, unknown>;
    } catch {
      continue;
    }
    const worker = record['worker'];
    const ts = record['ts'];
    if (typeof worker !== 'string' || typeof ts !== 'string') continue;
    const atMs = Date.parse(ts);
    if (Number.isNaN(atMs) || atMs < sinceMs) continue;
    const tokensIn = typeof record['tokensIn'] === 'number' ? record['tokensIn'] : 0;
    const tokensOut = typeof record['tokensOut'] === 'number' ? record['tokensOut'] : 0;
    const thinking = typeof record['tokensThinking'] === 'number' ? record['tokensThinking'] : 0;
    const cacheRead = typeof record['tokensCacheRead'] === 'number' ? record['tokensCacheRead'] : 0;
    const entry = costs.get(worker) ?? {
      window_days: COST_WINDOW_DAYS,
      runs: 0,
      tokens: 0,
      est_usd: null,
      unpriced_runs: 0,
    };
    entry.runs += 1;
    entry.tokens += tokensIn + tokensOut + thinking + cacheRead;
    let priced = false;
    if (pricing !== null && table !== undefined) {
      const estimate = pricing.estimateRecordCostUsd(
        {
          worker,
          ...(typeof record['model'] === 'string' ? { model: record['model'] } : {}),
          tokensIn,
          tokensOut,
          tokensThinking: thinking,
          tokensCacheRead: cacheRead,
        },
        table,
      );
      if (estimate !== null) {
        entry.est_usd = Math.round(((entry.est_usd ?? 0) + estimate) * 1e6) / 1e6;
        priced = true;
      }
    }
    if (!priced) entry.unpriced_runs += 1;
    costs.set(worker, entry);
  }
  return { costs };
}

/** A row's own stated rate + cost tier from its catalog details — both keys
 *  absent when the catalog states nothing (a partial rate is not a price). */
function statedPriceOf(
  details: CatalogModelDetails | undefined,
): { price?: SettingsModelRow['price']; cost_tier?: string } {
  if (details === undefined) return {};
  const out: { price?: SettingsModelRow['price']; cost_tier?: string } = {};
  if (details.inputPerM !== undefined && details.outputPerM !== undefined) {
    out.price = {
      input: details.inputPerM,
      output: details.outputPerM,
      cache_read: details.cachedInputPerM ?? null,
    };
  }
  if (details.costTier !== undefined) out.cost_tier = details.costTier;
  return out;
}

/**
 * The price statement the page shows once per card instead of on every model
 * row: the rate shared by the most models, and how many of the list it covers.
 * No rate resolves ⇒ null (the card says nothing about price).
 */
function summarizePrice(
  worker: string,
  models: string[],
  pricing: PricingModule | null,
  table: Record<string, { input: number; output: number; cacheRead?: number }> | undefined,
): PriceSummary | null {
  if (pricing === null || table === undefined || models.length === 0) return null;
  const groups = new Map<string, { price: { input: number; output: number; cacheRead?: number }; count: number }>();
  for (const model of models) {
    const price = table[pricing.priceKeyFor(worker, model)];
    if (!price) continue;
    const key = `${price.input}/${price.output}/${price.cacheRead ?? ''}`;
    const entry = groups.get(key) ?? { price, count: 0 };
    entry.count += 1;
    groups.set(key, entry);
  }
  let best: { price: { input: number; output: number; cacheRead?: number }; count: number } | null = null;
  for (const entry of groups.values()) {
    if (best === null || entry.count > best.count) best = entry;
  }
  if (best === null) return null;
  return {
    input: best.price.input,
    output: best.price.output,
    cache_read: best.price.cacheRead ?? null,
    models: best.count,
    models_total: models.length,
  };
}

// --- CLI model catalog ------------------------------------------------------

export interface ModelCatalogWorker {
  /** The CURRENT lineup for this worker (pa job `cli-model-catalog`). */
  live: string[];
  /** Evidence string (doc + date, or the probe command). */
  source: string;
  probed: boolean;
  /** Ids that stay valid as `--model` inputs and stay in `live` for routing,
   *  but are NOT separate models on the settings page: context-window variants
   *  (`<base>[1m]`), family slugs, shim aliases. Always present (tolerant:
   *  non-array ⇒ `[]`). */
  aliases: string[];
  /** Optional per-id display facts for the settings page: label, family, free,
   *  and the stated per-variant rates / cost tier. Always present (tolerant:
   *  non-object ⇒ `{}`, only string-valued label/family/costTier, boolean
   *  free and finite non-negative rates kept). */
  details: Record<string, CatalogModelDetails>;
}

/**
 * The catalog is parsed ONCE, in pa's shared model-catalog module
 * (`pa/src/lib/model-catalog.ts`, the model-SOT wave's single parser) so this
 * page, pa's profile router and pa's tunables defaults can never disagree.
 * Its zero-guess contract binds every consumer: missing, corrupt,
 * wrong-version or shape-wrong content contributes NOTHING — a worker without
 * a trustworthy catalog entry is never deprecated by a guess. Lazy require of
 * pa's build, same as `pricingModule()` above; absent build or null file ⇒
 * empty Map.
 */
function catalogModule(): {
  modelCatalogPath(home: string): string;
  readModelCatalogFile(path: string): { workers: Record<string, unknown> } | null;
} | null {
  try {
    return paRequire('../../../pa/dist/src/lib/model-catalog.js') as {
      modelCatalogPath(home: string): string;
      readModelCatalogFile(path: string): { workers: Record<string, unknown> } | null;
    };
  } catch {
    return null;
  }
}

/** `<PA_HOME>/model-catalog.json` — written by pa's cli-model-catalog job. */
export function modelCatalogPath(home: string = paHome()): string {
  return catalogModule()?.modelCatalogPath(home) ?? join(home, 'model-catalog.json');
}

/**
 * Tolerant reader over pa's shared parser. An entry whose `live` list is empty
 * or non-string is treated as no catalog (an empty lineup would retire
 * everything), exactly as the previous inline parser behaved.
 */
export function readModelCatalog(
  path: string = modelCatalogPath(),
): Map<string, ModelCatalogWorker> {
  const out = new Map<string, ModelCatalogWorker>();
  const file = catalogModule()?.readModelCatalogFile(path) ?? null;
  if (file === null) return out;
  for (const [id, raw] of Object.entries(file.workers)) {
    if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) continue;
    const entry = raw as Record<string, unknown>;
    const live = stringArray(entry['live']);
    if (live.length === 0) continue;
    out.set(id, {
      live,
      source: typeof entry['source'] === 'string' ? entry['source'] : '',
      probed: entry['probed'] === true,
      aliases: stringArray(entry['aliases']),
      details: detailsOf(entry['details']),
    });
  }
  return out;
}

// --- Effort projection (operator model select, 2026-11-13) -------------------

/** The projection entry shape pa's resolver reads (pa/src/types.ts
 *  `ModelRouterEffortProjection` — structurally mirrored here, this package
 *  cannot import pa's TypeScript). */
export interface EffortProjectionEntry {
  tunable: 'effort' | 'none' | 'model-suffix';
  map?: Record<string, string>;
}

export type EffortProjection = Record<string, EffortProjectionEntry>;

/**
 * `model_router.effort_projection` from the same config.yaml the roster is
 * read from (operator model select, 2026-11-13). Tolerant: a missing,
 * unparseable or shape-wrong block contributes nothing ({}) — workers absent
 * from the map fall through to pa's DEFAULT_EFFORT_PROJECTION inside
 * `effortVocabularyFor`, never to a guess made here.
 */
export function readEffortProjection(configPath?: string): EffortProjection {
  const path = configPath ?? join(paHome(), 'config.yaml');
  let parsed: unknown;
  try {
    parsed = parseYaml(readFileSync(path, 'utf8'));
  } catch {
    return {};
  }
  if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) return {};
  const block = (parsed as Record<string, unknown>)['model_router'];
  if (block === null || typeof block !== 'object' || Array.isArray(block)) return {};
  const raw = (block as Record<string, unknown>)['effort_projection'];
  if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) return {};
  const out: EffortProjection = {};
  for (const [worker, entry] of Object.entries(raw as Record<string, unknown>)) {
    if (entry === null || typeof entry !== 'object' || Array.isArray(entry)) continue;
    const e = entry as Record<string, unknown>;
    const tunable = e['tunable'];
    if (tunable !== 'effort' && tunable !== 'none' && tunable !== 'model-suffix') continue;
    let map: Record<string, string> | undefined;
    const rawMap = e['map'];
    if (rawMap !== null && typeof rawMap === 'object' && !Array.isArray(rawMap)) {
      map = {};
      for (const [k, v] of Object.entries(rawMap as Record<string, unknown>)) {
        if (typeof v === 'string' && v.length > 0) map[k] = v;
      }
    }
    out[worker] = { tunable, ...(map !== undefined ? { map } : {}) };
  }
  return out;
}

/**
 * pa's manual-select module — the ONE effort-vocabulary rule
 * (`effortVocabularyFor`) and the ONE pick parser (`parseManualSelect`),
 * lazily from `pa/dist` (the `catalogModule()` precedent). Absent build ⇒
 * null ⇒ every consumer degrades to Auto-only ([] / null), never guesses.
 */
interface ManualSelectModule {
  effortVocabularyFor(
    worker: string,
    opts?: { declaredEfforts?: readonly string[]; effortProjection?: EffortProjection },
  ): string[];
  parseManualSelect(raw: string | null | undefined): { cli: string; model?: string; effort?: string } | undefined;
}

let manualSelectOverride: ManualSelectModule | null | undefined;

/** Test seam: pin the lazy pa/dist manual-select require's outcome (null =
 *  simulate an absent build; undefined restores the real require). */
export function __setManualSelectModuleForTests(m: ManualSelectModule | null | undefined): void {
  manualSelectOverride = m;
}

function manualSelectModule(): ManualSelectModule | null {
  if (manualSelectOverride !== undefined) return manualSelectOverride;
  try {
    return paRequire('../../../pa/dist/src/lib/model-router/manual-select.js') as ManualSelectModule;
  } catch {
    return null;
  }
}

/** pa's availability module, lazily from `pa/dist` (the `pricingModule()`
 *  precedent). It owns the ONE availability verdict/retirement, and its
 *  display snapshot is the Models page's read model (D4/D6, 2026-11-14):
 *  worker AND per-model bench rows, plus the opencode free-model health moved
 *  verbatim into the module. Absent build ⇒ null — the direct-file readers
 *  below stay as the fail-open floor, byte-identical to the pre-wave page. */
interface AvailabilityModuleShape {
  readAvailabilityDisplaySnapshot(opts: { home?: string; nowMs?: number }): Promise<{
    rows: Array<{
      key: string;
      worker: string;
      model?: string;
      kind: 'worker' | 'bench';
      available: boolean;
      reason: string;
      until?: string;
      classification?: string;
    }>;
    opencodeHealth: { limitedUntil: Record<string, string>; catalog: string[] };
  }>;
}

function availabilityModule(overridePath?: string): AvailabilityModuleShape | null {
  try {
    return paRequire(
      overridePath ?? '../../../pa/dist/src/lib/worker-availability.js'
    ) as AvailabilityModuleShape;
  } catch {
    return null;
  }
}

// --- Snapshot ---------------------------------------------------------------

export type SettingsModelSource =
  | 'declared'
  | 'pinned'
  | 'observed'
  | 'catalog'
  | 'cli-catalog';

export interface SettingsModelRow {
  /** The raw value passed to `--model` (`kilo/kilo-auto/free`, `gemini-3.8-flash-high`). */
  id: string;
  /** Pref key: `${worker.id}/${id}` — the format `model-prefs.json` stores. */
  key: string;
  label: string;
  enabled: boolean;
  /** The model picker may offer this row (prompt-model-steering WP3,
   *  2026-12-06 SPEC §2.4): a live, prefs-enabled row of a worker WITH a
   *  catalog entry. `false` for retired rows, prefs-disabled rows, and every
   *  row of a catalog-less worker — that worker takes a bare `{cli}` pick
   *  only, because the resolver cannot validate a model without candidates.
   *  Deliberately separate from `enabled` (the block-list toggle) so picker
   *  reachability never overloads the on/off control. */
  selectable: boolean;
  sources: SettingsModelSource[];
  /** Pinned by the config's own args — the model work runs on unless told otherwise. */
  is_default: boolean;
  free: boolean;
  /** ISO time this specific model becomes usable again (per-model limit). */
  limited_until: string | null;
  /** Where `limited_until` came from: a bench record (dispatch-grade) or the
   *  opencode free-model health (display evidence). `null` = not limited. */
  limited_source: SettingsModelLimitedSource | null;
  /** Retired-row flag, kept for the payload contract. Never set any more
   *  (2026-12-04): a catalogued worker's non-live ids are not rows at all, and
   *  a worker without a catalog has no retirement evidence. */
  deprecated?: boolean;
  /** Display family from the catalog `details`, e.g. "SWE-2". Absent without details. */
  family?: string;
  /** This model's OWN stated rate, USD per million tokens, from the catalog
   *  `details` (devin states one per variant — i.e. per model-effort). Absent
   *  unless both input and output rates are stated; never invented. */
  price?: { input: number; output: number; cache_read: number | null };
  /** The provider's own cost-tier word for this model ("Free", "High cost"),
   *  verbatim. Absent when the catalog states none. */
  cost_tier?: string;
  /** Folded context variants: aliases of the form `<base>[1m]` that collapse onto
   *  this visible row. The UI PATCHes all toggle_keys so a disabled model is also
   *  disabled when dispatched as its `[1m]` form. */
  variants?: string[];
  /** ALWAYS present: the pref keys the UI must toggle together. `[row.key,
   *  ...variants.map(v => \`${worker.id}/${v}\`)]`. */
  toggle_keys: string[];
}

export type WorkerStatusKind = 'ready' | 'out-of-quota' | 'weekly-limit' | 'cooling' | 'manual-only';

export interface SettingsModelWorker {
  id: string;
  name: string;
  priority: number;
  manual_only: boolean;
  enabled: boolean;
  /** The model picker may offer this worker (prompt-model-steering WP3,
   *  2026-12-06 SPEC §2.4): a manual_only worker IS selectable ("run when
   *  picked" — the page's own copy); a prefs-disabled worker is not. Explicit
   *  rather than inferred from `status` (the `manual-only` chip stays a
   *  posture label, never a picker gate) and from `enabled` (the block-list
   *  toggle). Same value as `enabled` today; its own field so the two
   *  meanings can diverge without a payload shape change. */
  selectable: boolean;
  status: { kind: WorkerStatusKind; label: string; detail: string | null; until: string | null };
  models: SettingsModelRow[];
  models_total: number;
  models_enabled: number;
  /** Rows flagged `deprecated` — always 0 now (no row is ever flagged, see
   *  `SettingsModelRow.deprecated`); kept for the payload contract. */
  models_deprecated: number;
  /** Free vs paid counts among LIVE (non-deprecated) rows, by the `free` flag. */
  models_free: number;
  models_paid: number;
  /** How the list was sourced, in words the page can render as one line. */
  models_note: string;
  /** This worker's effort words (operator model select, 2026-11-13) — the
   *  picker's level-3 vocabulary from pa's ONE rule (`effortVocabularyFor`).
   *  [] = only Auto exists here (no declared values, no projection, or an
   *  absent pa build). */
  efforts: string[];
  quota: SettingsModelQuota;
  cooldown: SettingsModelCooldown | null;
  /** This worker's live per-model bench records (D6, 2026-11-14) — [] when
   *  none. Empty on the direct-file floor too (the legacy payload's new
   *  always-present field). */
  benches: SettingsModelBench[];
  cost: SettingsModelCost | null;
  price: PriceSummary | null;
}

export interface SettingsModelsSnapshot {
  generated_at: string;
  summary: {
    clis_total: number;
    clis_enabled: number;
    /** Live (non-deprecated) models only. */
    models_total: number;
    models_enabled: number;
    /** Rows flagged `deprecated`, across all workers. */
    models_deprecated: number;
    /** Every CLI and every live model switched on. */
    all_on: boolean;
  };
  workers: SettingsModelWorker[];
}

export interface SettingsModelsOptions {
  home?: string;
  configPath?: string;
  /** Evaluate THIS prefs set instead of reading model-prefs.json — how the
   *  save guard prices a CANDIDATE prefs set before anything is written
   *  (applyModelPrefsBody). Default behaviour (read the file) is unchanged. */
  prefs?: ModelPrefs;
  quotaStateDir?: string;
  rateLimitStatePath?: string;
  modelHealthPath?: string;
  /** Loader seam for the availability module (WP-E, 2026-11-14): defaults to
   *  `pa/dist/src/lib/worker-availability.js`. Point it at a missing or
   *  faulting path to exercise the direct-file floor (module null or snapshot
   *  fault → byte-identical legacy read). */
  availabilityModulePath?: string;
  /** Defaults to `<home>/model-catalog.json` (pa's cli-model-catalog job). */
  modelCatalogPath?: string;
  usagePath?: string;
  logsDir?: string;
  /** Epoch ms — one clock for the whole snapshot. Defaults to Date.now(). */
  nowMs?: number;
}

const STATUS_LABELS: Record<WorkerStatusKind, string> = {
  ready: 'Ready',
  'out-of-quota': 'Out of quota',
  'weekly-limit': 'Weekly limit',
  cooling: 'Cooling down',
  'manual-only': 'Only when picked',
};

/** The quota windows grouped by pool, in file order. `null` when the file is
 *  not fully pooled (some window names no pool) — the caller then keeps the
 *  single-quota rule. The group's display name comes from the window labels
 *  themselves ("Gemini Models/5h" → "Gemini Models"), never a hardcoded map. */
function quotaPoolGroups(
  windows: SettingsModelQuotaWindow[],
): Array<{ pool: 'gemini' | '3p'; name: string; windows: SettingsModelQuotaWindow[] }> | null {
  if (windows.length === 0 || windows.some((w) => w.pool === null)) return null;
  const groups = new Map<'gemini' | '3p', SettingsModelQuotaWindow[]>();
  for (const w of windows) {
    const pool = w.pool as 'gemini' | '3p';
    const list = groups.get(pool) ?? [];
    list.push(w);
    groups.set(pool, list);
  }
  return [...groups.entries()].map(([pool, list]) => ({
    pool,
    name: groupNameOf(list[0].label),
    windows: list,
  }));
}

/** "Gemini Models/5h" → "Gemini Models"; a label without a group part is kept. */
function groupNameOf(label: string): string {
  const cut = label.lastIndexOf('/');
  return cut > 0 ? label.slice(0, cut) : label;
}

/** Cooldown first (a real, dated unavailability) — except that a
 *  quota-exhausted cooldown yields to a fresh reading's own spent verdict,
 *  which names the window, how full it is and its reset — then a live exhausted
 *  window, then the manual-only posture, then ready. A STALE quota reading is
 *  never promoted into a chip: the file's own age says it may be wrong. */
function statusFor(
  worker: RosterWorker,
  cooldown: SettingsModelCooldown | null,
  quota: SettingsModelQuota,
  freeModelsOn = false,
): SettingsModelWorker['status'] {
  // A measured spent window (the 2026-12-04 trusting rule) reaches this page as
  // a quota-exhausted cooldown row whose only reason word is 'cooldown'. The
  // fresh reading it came from says more — which window is full, how full, and
  // when it resets — so a spent-quota verdict from that reading wins.
  if (cooldown !== null && cooldown.classification === 'quota-exhausted') {
    const spent = quotaStatus(quota, freeModelsOn);
    if (spent !== null && (spent.kind === 'out-of-quota' || spent.kind === 'weekly-limit')) return spent;
  }
  if (cooldown !== null) {
    const kind: WorkerStatusKind =
      cooldown.classification === 'quota-exhausted'
        ? 'out-of-quota'
        : cooldown.classification === 'usage-limit-session'
          ? 'weekly-limit'
          : 'cooling';
    return {
      kind,
      label: STATUS_LABELS[kind],
      detail: cooldown.reason.length > 0 ? cooldown.reason : null,
      until: cooldown.until,
    };
  }
  const fromQuota = quotaStatus(quota, freeModelsOn);
  if (fromQuota !== null) return fromQuota;
  if (worker.manualOnly) {
    return { kind: 'manual-only', label: STATUS_LABELS['manual-only'], detail: null, until: null };
  }
  return { kind: 'ready', label: STATUS_LABELS.ready, detail: null, until: null };
}

/** The status a fresh quota reading alone implies, or null when it implies
 *  nothing (no reading, a stale one, or no spent window). */
function quotaStatus(quota: SettingsModelQuota, freeModelsOn: boolean): SettingsModelWorker['status'] | null {
  if (quota.available && !quota.stale) {
    const exhausted = quota.windows.filter((w) => w.used_pct >= 100);
    // Paid-only windows (devin's plan usage, 2026-11-15): when every spent
    // window meters paid models only and the worker still has free models
    // switched on, the worker is NOT out — its free models keep answering
    // (live probe 2026-11-07). Plain Ready, no detail line: the full bar and
    // its reset time already say what is spent and until when.
    if (exhausted.length > 0 && freeModelsOn && exhausted.every((w) => w.scope === 'paid')) {
      return { kind: 'ready', label: STATUS_LABELS.ready, detail: null, until: null };
    }
    if (exhausted.length > 0) {
      // Pooled quota (2026-10-26): a merged worker carries one pool per model
      // family, each with its own limits. The worker is out only when EVERY
      // pool is spent — one spent pool still leaves the other family runnable.
      // A file that mixes stamped and unstamped windows keeps the old rule
      // (an unattributable spent window may be the whole worker's).
      const pools = quotaPoolGroups(quota.windows);
      const pooled = pools !== null;
      const allSpent = pooled ? pools.every((g) => g.windows.some((w) => w.used_pct >= 100)) : true;
      if (allSpent) {
        const weekly = exhausted.find((w) => w.minutes >= 7 * 24 * 60);
        const kind: WorkerStatusKind = weekly ? 'weekly-limit' : 'out-of-quota';
        const window = weekly ?? exhausted[0];
        return {
          kind,
          label: STATUS_LABELS[kind],
          detail: `${Math.round(window.used_pct * 10) / 10}% used`,
          until: window.resets_at,
        };
      }
      // Some pool still has room: plain Ready. No detail line (2026-11-15):
      // the spent family's bar already reads 100% with its reset time under
      // it, so "<family> spent — resets …" only repeated the chart.
      return { kind: 'ready', label: STATUS_LABELS.ready, detail: null, until: null };
    }
  }
  return null;
}

/**
 * Build the whole settings-models payload. Never throws: every read is
 * individually tolerant, and a machine with no `config.yaml` answers an empty
 * roster rather than an error.
 */
export async function buildSettingsModelsSnapshot(
  opts: SettingsModelsOptions = {},
): Promise<SettingsModelsSnapshot> {
  const home = opts.home ?? paHome();
  const nowMs = opts.nowMs ?? Date.now();
  const roster = readModelRoster({ configPath: opts.configPath, home });
  const prefs = opts.prefs ?? readModelPrefs(join(home, 'model-prefs.json'));
  const quotaDir = opts.quotaStateDir ?? join(home, 'quota-state');
  // Availability read model (WP-E, 2026-11-14): pa's module snapshot when the
  // pa build carries it, the direct-file readers as the byte-identical
  // fail-open floor when the module is absent OR its snapshot faults.
  const cooldowns = new Map<string, SettingsModelCooldown>();
  const benchesByWorker = new Map<string, SettingsModelBench[]>();
  let health: ModelHealth | null = null;
  const availMod = availabilityModule(opts.availabilityModulePath);
  if (availMod !== null) {
    try {
      const snap = await availMod.readAvailabilityDisplaySnapshot({ home, nowMs });
      for (const row of snap.rows) {
        if (row.kind === 'worker') {
          cooldowns.set(row.worker, {
            until: typeof row.until === 'string' ? row.until : '',
            classification: typeof row.classification === 'string' ? row.classification : null,
            reason: row.reason,
          });
        } else if (typeof row.model === 'string') {
          const list = benchesByWorker.get(row.worker) ?? [];
          list.push({
            model: row.model,
            until: typeof row.until === 'string' ? row.until : '',
            classification: typeof row.classification === 'string' ? row.classification : null,
            reason: row.reason,
          });
          benchesByWorker.set(row.worker, list);
        }
      }
      const limitedUntil = new Map<string, string>();
      for (const [k, v] of Object.entries(snap.opencodeHealth.limitedUntil)) limitedUntil.set(k, v);
      health = { limitedUntil, catalog: snap.opencodeHealth.catalog };
    } catch {
      // snapshot fault → the direct-file floor below (byte-identical legacy read)
    }
  }
  if (health === null) {
    const { live } = readCooldownStates(
      opts.rateLimitStatePath ?? join(home, 'rate-limit-state.json'),
      nowMs,
    );
    for (const [k, v] of live) cooldowns.set(k, v);
    health = readModelHealth(opts.modelHealthPath ?? join(home, 'opencode-model-health.json'), nowMs);
  }
  const catalog = readModelCatalog(opts.modelCatalogPath ?? modelCatalogPath(home));
  const effortProjection = readEffortProjection(opts.configPath ?? join(home, 'config.yaml'));
  const logsDir = opts.logsDir ?? join(home, 'logs');
  const observed = readObservedModels(logsDir, nowMs);
  const { costs } = await readUsageTotals(opts.usagePath ?? join(logsDir, 'usage.jsonl'), nowMs);
  const pricing = pricingModule();
  const pricingTable = pricing === null ? undefined : await pricing.loadModelPricing().catch(() => undefined);

  const workers: SettingsModelWorker[] = [];
  for (const worker of roster) {
    const cooldown = cooldowns.get(worker.id) ?? null;
    const benches = benchesByWorker.get(worker.id) ?? [];
    const quota = readQuotaState(worker.id, quotaDir, nowMs);

    // Model set. For a worker the CLI model catalog covers, the catalog is
    // the SINGLE SOURCE OF TRUTH (operator, 2026-12-04): its `live` lineup is
    // the whole list, plus the model the config pins (what the worker actually
    // runs on, so it stays visible and switchable). Hand-written declared
    // values, run-history observations and the opencode health catalog are not
    // consulted at all — an id they name that the catalog dropped is not a
    // model on this page, live at all. A worker with NO catalog entry keeps
    // the old union: declared → pinned → observed → health catalog.
    const sources = new Map<string, Set<SettingsModelSource>>();
    const add = (id: string, source: SettingsModelSource): void => {
      const set = sources.get(id) ?? new Set<SettingsModelSource>();
      set.add(source);
      sources.set(id, set);
    };
    const catalogEntry = catalog.get(worker.id) ?? null;
    if (catalogEntry !== null) {
      for (const id of catalogEntry.live) add(id, 'cli-catalog');
      if (worker.pinnedModel !== null) add(worker.pinnedModel, 'pinned');
    } else {
      for (const id of worker.declaredModels) add(id, 'declared');
      if (worker.pinnedModel !== null) add(worker.pinnedModel, 'pinned');
      for (const id of observed.get(worker.id) ?? []) add(id, 'observed');
      for (const key of health.catalog) {
        if (!key.startsWith(`${worker.id}/`)) continue;
        add(key.slice(worker.id.length + 1), 'catalog');
      }
    }

    // Drop aliases: ids in the catalog's `aliases` AND `live` are not separate
    // models on the page (context-window variants, family slugs, shim aliases).
    // `aliases ⊂ live` — an id in aliases but NOT live is kept as a regular
    // row, "nothing special".
    const liveSet = catalogEntry !== null ? new Set(catalogEntry.live) : new Set<string>();
    const aliasSet = new Set<string>();
    if (catalogEntry !== null) {
      for (const alias of catalogEntry.aliases) {
        if (liveSet.has(alias)) aliasSet.add(alias);
      }
    }

    // Fold context-window variants: aliases of the form `<base>[1m]` where
    // `<base>` is a visible (non-alias) id. The UI PATCHes all toggle_keys for
    // a folded row so a disabled model is also disabled when dispatched as [1m].
    const variantMap = new Map<string, string[]>();
    if (catalogEntry !== null) {
      for (const alias of catalogEntry.aliases) {
        if (!aliasSet.has(alias)) continue;
        if (alias.endsWith('[1m]')) {
          const base = alias.slice(0, -4); // strip '[1m]'
          if (!aliasSet.has(base)) {
            const variants = variantMap.get(base) ?? [];
            variants.push(alias);
            variantMap.set(base, variants);
          }
        }
      }
    }

    const models: SettingsModelRow[] = [];
    for (const [id, sourceSet] of sources) {
      if (aliasSet.has(id)) continue; // aliases are not separate models

      const variants = variantMap.get(id) ?? [];
      const details = catalogEntry !== null ? catalogEntry.details[id] : undefined;

      // limited_until feeds from BOTH evidence sources (WP-E, 2026-11-14): a
      // bench record is dispatch-grade and wins; the opencode health fills
      // when no bench exists. The row names which one it came from.
      const benchRow = benches.find((b) => b.model === id) ?? null;
      const healthUntil = health.limitedUntil.get(`${worker.id}/${id}`) ?? null;
      const limitedUntil = benchRow !== null ? benchRow.until : healthUntil;

      // Picker reachability (prompt-model-steering WP3, 2026-12-06 SPEC
      // §2.4): a row is offered when it is live (a worker WITH a catalog
      // retires everything its live list omits) and prefs-enabled, and the
      // worker HAS a catalog entry — a catalog-less worker (the qwen4 class)
      // exposes NO model levels, because the resolver cannot validate a
      // model without candidates (a bare `{cli}` pick only).
      const rowSelectable =
        catalogEntry !== null &&
        sourceSet.has('cli-catalog') &&
        isModelEnabled(prefs, worker.id, id);

      models.push({
        id,
        key: `${worker.id}/${id}`,
        label: details?.label ?? id,
        enabled: isModelEnabled(prefs, worker.id, id),
        selectable: rowSelectable,
        sources: [...sourceSet],
        is_default: worker.pinnedModel === id || variants.some((v) => worker.pinnedModel === v),
        free: /free/i.test(id) || details?.free === true,
        limited_until: limitedUntil,
        limited_source: benchRow !== null ? 'rate-limit-bench' : healthUntil !== null ? 'opencode-health' : null,
        // Never flagged: for a catalogued worker a non-live id is not a row at
        // all, and a worker without a catalog has no retirement evidence.
        family: details?.family,
        ...statedPriceOf(details),
        variants: variants.length > 0 ? variants : undefined,
        toggle_keys: [`${worker.id}/${id}`, ...variants.map((v) => `${worker.id}/${v}`)],
      });
    }

    const deprecatedRows = models.filter((m) => m.deprecated === true);
    const liveRows = models.filter((m) => m.deprecated !== true);
    const modelsNote =
      catalogEntry !== null
        ? `${liveRows.length} current`
        : (() => {
            const declaredCount = worker.declaredModels.length;
            const observedCount = (observed.get(worker.id) ?? []).length;
            const catalogCount = models.filter((m) => m.sources.includes('catalog')).length;
            return declaredCount > 0
              ? `${declaredCount} declared in config.yaml`
              : models.length === 0
                ? 'no model list — the CLI default is used'
                : worker.pinnedModel !== null
                  ? 'pinned model only — no declared list'
                  : catalogCount > 0
                    ? 'listed from the free-model catalog'
                    : observedCount > 0
                      ? 'observed from recent runs'
                      : 'no model list — the CLI default is used';
          })();

    workers.push({
      id: worker.id,
      name: worker.id,
      priority: worker.priority,
      manual_only: worker.manualOnly,
      enabled: isCliEnabled(prefs, worker.id),
      // Picker reachability (prompt-model-steering WP3, 2026-12-06 SPEC
      // §2.4): a manual_only worker stays selectable — "run when picked" is
      // the page's own copy — only a prefs-disabled worker is unpickable.
      selectable: isCliEnabled(prefs, worker.id),
      status: statusFor(worker, cooldown, quota, liveRows.some((m) => m.free && m.enabled)),
      models,
      models_total: liveRows.length,
      models_enabled: liveRows.filter((m) => m.enabled).length,
      models_deprecated: deprecatedRows.length,
      models_free: liveRows.filter((m) => m.free).length,
      models_paid: liveRows.filter((m) => !m.free).length,
      models_note: modelsNote,
      efforts: manualSelectModule()?.effortVocabularyFor(worker.id, {
        declaredEfforts: worker.declaredEfforts,
        effortProjection,
      }) ?? [],
      quota,
      cooldown,
      benches,
      cost: costs.get(worker.id) ?? null,
      price: summarizePrice(worker.id, models.map((m) => m.id), pricing, pricingTable),
    });
  }

  const modelsTotal = workers.reduce((n, w) => n + w.models_total, 0);
  const modelsEnabled = workers.reduce((n, w) => n + w.models_enabled, 0);
  const modelsDeprecated = workers.reduce((n, w) => n + w.models_deprecated, 0);
  const clisEnabled = workers.filter((w) => w.enabled).length;
  return {
    generated_at: new Date(nowMs).toISOString(),
    summary: {
      clis_total: workers.length,
      clis_enabled: clisEnabled,
      models_total: modelsTotal,
      models_enabled: modelsEnabled,
      models_deprecated: modelsDeprecated,
      all_on: clisEnabled === workers.length && modelsEnabled === modelsTotal,
    },
    workers,
  };
}

// --- No-auto-helper check (2026-11-29 incident) ------------------------------

/**
 * Whether anything on this machine can still take an Inbox task ON ITS OWN.
 * A worker is AUTO-PICKABLE when ALL hold: `enabled`; not `manual_only`;
 * `status.kind === 'ready'`; and either it has no model rows
 * (`models_total === 0`) or at least one LIVE model row is `enabled` and not
 * limited (`limited_until` null or already past). Retired (`deprecated`) rows
 * are kept for history and never dispatchable, so they never count.
 *
 * `auto` names the auto-pickable workers. `manualOnly` names enabled
 * manual-only workers — they would still run when picked by hand. `blocked`
 * carries every other ENABLED worker with a plain reason. Disabled workers
 * appear nowhere (a switch that is OFF has nothing to warn about).
 */
export interface AutoHelperCheck {
  auto: string[];
  manualOnly: string[];
  blocked: { id: string; name: string; reason: string }[];
}

export function autoPickableHelpers(
  snapshot: SettingsModelsSnapshot,
  nowMs: number = Date.now(),
): AutoHelperCheck {
  const auto: string[] = [];
  const manualOnly: string[] = [];
  const blocked: AutoHelperCheck['blocked'] = [];
  for (const worker of snapshot.workers) {
    if (!worker.enabled) continue;
    if (worker.manual_only) {
      manualOnly.push(worker.name);
      continue;
    }
    const modelReady =
      worker.models_total === 0 ||
      worker.models.some(
        (m) =>
          m.deprecated !== true &&
          m.enabled &&
          (m.limited_until === null || Date.parse(m.limited_until) <= nowMs),
      );
    if (worker.status.kind === 'ready' && modelReady) auto.push(worker.name);
    else blocked.push({ id: worker.id, name: worker.name, reason: blockedReason(worker.status) });
  }
  return { auto, manualOnly, blocked };
}

const MONTHS_SHORT = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];

/** "21 Dec" from an ISO instant — the plain-words date the warning text uses. */
function shortDate(iso: string | null): string | null {
  if (typeof iso !== 'string' || iso.length === 0) return null;
  const ms = Date.parse(iso);
  if (Number.isNaN(ms)) return null;
  const d = new Date(ms);
  return `${d.getDate()} ${MONTHS_SHORT[d.getMonth()]}`;
}

/** One plain-words reason per blocked worker, dated when the status carries an
 *  `until` (the status kinds map one-to-one onto the reasons). */
function blockedReason(status: SettingsModelWorker['status']): string {
  const when = shortDate(status.until);
  switch (status.kind) {
    case 'out-of-quota':
      return when !== null ? `out of quota until ${when}` : 'out of quota';
    case 'weekly-limit':
      return when !== null ? `weekly limit until ${when}` : 'weekly limit';
    case 'cooling':
      return when !== null ? `cooling down until ${when}` : 'cooling down';
    default:
      return 'no switched-on model is available';
  }
}

/** The one-sentence-block warning the guard answers with — what would still
 *  run by hand, what is unavailable and why, and the way out. */
function noAutoHelperWarning(check: AutoHelperCheck): string {
  const head =
    'After this change no helper on this computer can take tasks on its own, so Inbox tasks will wait and then fail.';
  const middle =
    check.manualOnly.length > 0
      ? `Still usable only when you pick them by hand: ${check.manualOnly.join(', ')}.`
      : 'Nothing would still run, even by hand.';
  const unavailable =
    check.blocked.length > 0
      ? ` Unavailable: ${check.blocked.map((b) => `${b.name} (${b.reason})`).join(', ')}.`
      : '';
  return `${head} ${middle}${unavailable} Keep at least one helper on, or save anyway.`;
}
