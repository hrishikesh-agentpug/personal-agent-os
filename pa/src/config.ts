import { readFile, writeFile } from 'fs/promises';
import { parse as parseYaml } from 'yaml';
import { configPath } from './paths.js';
import { isAbsolute, win32 } from 'path';
import type { PaConfig, WorkerConfig, EvaluatorConfig, BgTasksConfig, TunableSpec, TunableValues, MaintenanceConfig, TranscriptionConfig, TranscriptionEnginePreference, TranscriptionWorkerMode, UsageConfig, GitWorkflowConfig, GitCommitCadence, GitReportLevel, BrowserConfig, VoiceInboxConfig, IdleConfig } from './types.js';
import { DEFAULT_IDLE_AFTER_MINUTES, MIN_IDLE_AFTER_MINUTES, MAX_IDLE_AFTER_MINUTES, DEFAULT_IDLE_DEADLINE_HOURS, MAX_IDLE_DEADLINE_HOURS } from './types.js';
import type { SystemicConfigInput } from './lib/systemic-types.js';
import { DEFAULT_SYSTEMIC_CONFIG } from './lib/systemic-types.js';
import { isSafeRepoRelPath, setBuiltinZonesOpen } from './lib/report-only-paths.js';

/**
 * Parse a tunable's optional `values:` — a DISPLAY HINT, never a gate.
 * Accepts a list (values pass through unchanged) or a mapping
 * (canonical -> native, for a CLI whose vocabulary differs). Anything else, or
 * an empty result, yields undefined: "no declared values" simply means the bot
 * shows no suggestions and never second-guesses what the user typed.
 */
function parseTunableValues(raw: any, where: string): TunableValues | undefined {
  if (raw === undefined || raw === null) return undefined;

  if (Array.isArray(raw)) {
    const list: string[] = [];
    for (const v of raw) {
      if (v === undefined || v === null) continue;
      const s = String(v).trim();
      if (s && !list.includes(s)) list.push(s);
    }
    if (list.length === 0) {
      console.warn(`${where}: 'values' list is empty; treating as undeclared`);
      return undefined;
    }
    return list;
  }

  if (typeof raw === 'object') {
    const map: Record<string, string> = {};
    for (const [k, v] of Object.entries(raw as Record<string, any>)) {
      const canon = String(k).trim();
      if (!canon) continue;
      if (v === undefined || v === null || String(v).trim() === '') {
        console.warn(`${where}: value '${canon}' maps to nothing; ignoring that entry`);
        continue;
      }
      map[canon] = String(v).trim();
    }
    if (Object.keys(map).length === 0) {
      console.warn(`${where}: 'values' mapping is empty; treating as undeclared`);
      return undefined;
    }
    return map;
  }

  console.warn(`${where}: 'values' must be a list or a canonical->native mapping; treating as undeclared`);
  return undefined;
}

/**
 * Parse a tunable's optional `supersedes:` — the names of settings this one
 * suppresses when it is set (see TunableSpec.supersedes in types.ts).
 *
 * Accepts a single name or a list. Names are normalized exactly like setting
 * names (trim + lowercase) so `supersedes: [Effort]` matches the `effort` key.
 * A self-reference is dropped: a setting that suppressed itself could never be
 * emitted, which no one can have meant.
 */
function parseTunableSupersedes(raw: any, where: string, selfName: string): string[] | undefined {
  if (raw === undefined || raw === null) return undefined;
  const list = Array.isArray(raw) ? raw : [raw];

  const out: string[] = [];
  for (const entry of list) {
    if (entry === undefined || entry === null) continue;
    if (typeof entry === 'object') {
      console.warn(`${where}: 'supersedes' entries must be setting names; ignoring ${JSON.stringify(entry)}`);
      continue;
    }
    const name = String(entry).trim().toLowerCase();
    if (!name) continue;
    if (name === selfName) {
      console.warn(`${where}: 'supersedes' lists itself; ignoring that entry`);
      continue;
    }
    if (!out.includes(name)) out.push(name);
  }
  if (out.length === 0) {
    console.warn(`${where}: 'supersedes' declares no usable setting names; treating as absent`);
    return undefined;
  }
  return out;
}

/**
 * Parse a worker's optional `tunables:` block (see TunableSpec in types.ts).
 *
 * Warn-and-skip rather than throw: a malformed knob must not take the whole
 * config (and with it the scheduler, the bot, and every skill) down. A skipped
 * knob is still VISIBLE — the bot rejects `/effort` on that worker with the
 * list of settings it does support, which is a settings error the user can act
 * on, unlike a bad flag that would fail every dispatch as a fake worker outage.
 *
 * Shape (all optional except `args`):
 *   tunables:
 *     effort:
 *       args: ["-c", "model_reasoning_effort={value}"]
 *       values: [minimal, low, medium, high]      # or a canonical->native map
 *       default: medium                           # omit => CLI decides
 *       description: "..."
 *     model:
 *       args: ["--model", "{value}"]
 *       supersedes: [effort]                      # emit --model alone when both are set
 */
export function parseTunables(raw: any, workerName: string): Record<string, TunableSpec> | undefined {
  if (raw === undefined || raw === null) return undefined;
  if (typeof raw !== 'object' || Array.isArray(raw)) {
    console.warn(`[config] worker '${workerName}': 'tunables' must be a mapping of setting name -> { flag, ... }; ignoring`);
    return undefined;
  }

  const out: Record<string, TunableSpec> = {};
  for (const [rawName, rawSpec] of Object.entries(raw as Record<string, any>)) {
    const name = String(rawName).trim().toLowerCase();
    const where = `[config] worker '${workerName}' tunable '${rawName}'`;
    if (!name) {
      console.warn(`${where}: empty setting name; ignoring`);
      continue;
    }
    if (!rawSpec || typeof rawSpec !== 'object' || Array.isArray(rawSpec)) {
      console.warn(`${where}: must be a mapping with at least an 'args' template; ignoring`);
      continue;
    }
    const rawArgs = rawSpec.args;
    const argList: string[] = Array.isArray(rawArgs)
      ? rawArgs.filter((a: any) => a !== undefined && a !== null).map((a: any) => String(a))
      : typeof rawArgs === 'string' || typeof rawArgs === 'number'
        ? [String(rawArgs)]
        : [];
    if (argList.length === 0) {
      console.warn(`${where}: missing required 'args' template (e.g. ["--model", "{value}"]); ignoring`);
      continue;
    }
    if (!argList.some((a) => a.includes('{value}'))) {
      // A template with no {value} placeholder would silently DROP the user's
      // value and pass a constant instead — invisible at command time, wrong
      // at every dispatch. Refuse the whole knob rather than half-honour it.
      console.warn(`${where}: args template ${JSON.stringify(argList)} has no {value} placeholder; ignoring this tunable`);
      continue;
    }
    const totalPlaceholders = argList.reduce((n, a) => n + a.split('{value}').length - 1, 0);
    if (totalPlaceholders > 1) {
      // expandTemplate substitutes EVERY occurrence (correct dispatch), but
      // extractTunableValues — the reverse parser observed-values mines
      // history through — only recovers the FIRST occurrence's value; for a
      // template with a second placeholder it can never match a real
      // expanded arg again and silently returns no observed values forever.
      // Refuse rather than ship a knob whose history-mining is permanently
      // and invisibly broken (found 2026-07-22; no live worker declares one
      // today, but nothing stopped a future one from doing so).
      console.warn(`${where}: args template ${JSON.stringify(argList)} has more than one {value} placeholder, which observed-value extraction cannot round-trip; ignoring this tunable`);
      continue;
    }
    const values = parseTunableValues(rawSpec.values, where);
    const rawDefault = rawSpec.default;
    const def = rawDefault === undefined || rawDefault === null || String(rawDefault).trim() === ''
      ? undefined
      : String(rawDefault).trim();
    const desc = typeof rawSpec.description === 'string' && rawSpec.description.trim()
      ? rawSpec.description.trim()
      : undefined;

    const supersedes = parseTunableSupersedes(rawSpec.supersedes, where, name);

    if (out[name]) console.warn(`${where}: duplicate setting name; later declaration wins`);
    out[name] = {
      args: argList,
      ...(def !== undefined ? { default: def } : {}),
      ...(desc ? { description: desc } : {}),
      ...(values !== undefined ? { values } : {}),
      ...(supersedes !== undefined ? { supersedes } : {}),
    };
  }

  // Cross-check `supersedes` targets only once every setting is known. A name
  // that matches nothing is a no-op, so it is KEPT (the target may be added to
  // this worker later) but warned about — silently swallowing a typo here would
  // leave the user believing a conflict is being handled when it is not.
  for (const [name, spec] of Object.entries(out)) {
    for (const target of spec.supersedes ?? []) {
      if (!out[target]) {
        console.warn(
          `[config] worker '${workerName}' tunable '${name}': supersedes unknown setting '${target}'; it has no effect`,
        );
      }
    }
  }

  return Object.keys(out).length > 0 ? out : undefined;
}

/** Parse a duration like `30s` / `5m` / `6h` / `7d` into ms. Returns null for
 *  anything else — INCLUDING a bare integer, which is ambiguous (ms? seconds?)
 *  and would silently pick the wrong one. */
export function parseDurationMs(raw: unknown): number | null {
  if (typeof raw !== 'string') return null;
  const m = /^\s*(\d+(?:\.\d+)?)\s*(ms|s|m|h|d)\s*$/i.exec(raw);
  if (!m) return null;
  const n = parseFloat(m[1]);
  const mult: Record<string, number> = { ms: 1, s: 1000, m: 60_000, h: 3_600_000, d: 86_400_000 };
  const v = n * mult[m[2].toLowerCase()];
  return Number.isFinite(v) && v > 0 ? v : null;
}

/** Parse the optional top-level `maintenance:` block. WARN-AND-SKIP, never
 *  throw — same house style as parseTunables. A malformed knob must not take
 *  the config, and with it the scheduler, the bot and every skill, down. */
export function parseMaintenance(raw: any): Record<string, MaintenanceConfig> | undefined {
  if (raw === undefined) return undefined;
  if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) {
    console.warn("[config] 'maintenance' must be a mapping of job name -> { enabled, every }; ignoring");
    return undefined;
  }
  const out: Record<string, MaintenanceConfig> = {};
  for (const [k, v] of Object.entries(raw)) {
    if (!k) continue;
    if (typeof v !== 'object' || v === null || Array.isArray(v)) {
      console.warn(`[config] maintenance '${k}': must be a mapping with 'enabled' and/or 'every'; ignoring`);
      continue;
    }
    const entry: MaintenanceConfig = {};
    const vv = v as any;
    if ('enabled' in vv) {
      if (typeof vv.enabled === 'boolean') entry.enabled = vv.enabled;
      else console.warn(`[config] maintenance '${k}': 'enabled' must be true/false; ignoring that field`);
    }
    if ('every' in vv) {
      const ms = parseDurationMs(vv.every);
      if (ms !== null) entry.everyMs = ms;
      else console.warn(`[config] maintenance '${k}': 'every' must be a duration like 30s/5m/6h/7d (got ${JSON.stringify(vv.every)}); ignoring that field`);
    }
    if (Object.keys(entry).length > 0) out[k] = entry;
  }
  return Object.keys(out).length > 0 ? out : undefined;
}

const VALID_ENGINE_PREFERENCES: readonly TranscriptionEnginePreference[] = ['auto', 'cloud', 'local', 'phonon'];
const VALID_WORKER_MODES: readonly TranscriptionWorkerMode[] = ['spawn', 'persistent'];
const VALID_CLOUD_PROVIDERS = ['groq', 'openai', 'deepgram'] as const;
// ISO 639-1: exactly two letters, optionally a hyphen and a two-letter region
// (e.g. "en", "en-US"). Case-insensitive on input; not re-cased on output —
// the value is passed straight through to each cloud provider's own API.
const LANGUAGE_PATTERN = /^[a-z]{2}(-[A-Za-z]{2})?$/i;
const ENGLISH_LANGUAGE_PATTERN = /^en(-|$)/i;

export const DEFAULT_TRANSCRIPTION_CONFIG: TranscriptionConfig = {
  engine_preference: 'auto',
  worker_mode: 'spawn',
  cloud_order: ['groq', 'openai', 'deepgram'],
  language: null,
};

/** Merge a (possibly undefined/partial) transcription config field-by-field
 *  over DEFAULT_TRANSCRIPTION_CONFIG. The only defaulting logic for this
 *  feature — parseTranscription below delegates to it rather than
 *  re-implementing it, and so must every other consumer (e.g. `main.ts`
 *  falls back to `{ workers: [] }` when loadConfig() throws, so
 *  `config.transcription` really can be undefined at the call site). */
export function resolveTranscriptionConfig(raw?: Partial<TranscriptionConfig>): TranscriptionConfig {
  return {
    engine_preference: raw?.engine_preference ?? DEFAULT_TRANSCRIPTION_CONFIG.engine_preference,
    worker_mode: raw?.worker_mode ?? DEFAULT_TRANSCRIPTION_CONFIG.worker_mode,
    cloud_order: raw?.cloud_order ?? DEFAULT_TRANSCRIPTION_CONFIG.cloud_order,
    language: raw?.language !== undefined ? raw.language : DEFAULT_TRANSCRIPTION_CONFIG.language,
  };
}

/** Parse the optional top-level `transcription:` block. WARN-AND-SKIP, same
 *  house style as parseTunables/parseMaintenance — a malformed knob must not
 *  take the config, and with it the scheduler, the bot and every skill,
 *  down. Every warning names the config file, since for a first-time user
 *  it may only ever be read out of a bot log. */
export function parseTranscription(raw: any): TranscriptionConfig | undefined {
  if (raw === undefined || raw === null) return undefined;
  if (typeof raw !== 'object' || Array.isArray(raw)) {
    console.warn("[config] ~/.pa/config.yaml: 'transcription' must be a mapping with 'engine_preference', 'worker_mode', 'cloud_order'; ignoring");
    return undefined;
  }

  const partial: Partial<TranscriptionConfig> = {};

  if (raw.engine_preference !== undefined && raw.engine_preference !== null) {
    const v = String(raw.engine_preference).trim().toLowerCase();
    if ((VALID_ENGINE_PREFERENCES as readonly string[]).includes(v)) {
      partial.engine_preference = v as TranscriptionEnginePreference;
    } else {
      console.warn(
        `[config] ~/.pa/config.yaml: transcription.engine_preference must be one of ${VALID_ENGINE_PREFERENCES.join('|')} (got ${JSON.stringify(raw.engine_preference)}); using default '${DEFAULT_TRANSCRIPTION_CONFIG.engine_preference}'`,
      );
    }
  }

  if (raw.worker_mode !== undefined && raw.worker_mode !== null) {
    const v = String(raw.worker_mode).trim().toLowerCase();
    if ((VALID_WORKER_MODES as readonly string[]).includes(v)) {
      partial.worker_mode = v as TranscriptionWorkerMode;
    } else {
      console.warn(
        `[config] ~/.pa/config.yaml: transcription.worker_mode must be one of ${VALID_WORKER_MODES.join('|')} (got ${JSON.stringify(raw.worker_mode)}); using default '${DEFAULT_TRANSCRIPTION_CONFIG.worker_mode}'`,
      );
    }
  }

  if (raw.cloud_order !== undefined && raw.cloud_order !== null) {
    const rawList = Array.isArray(raw.cloud_order) ? raw.cloud_order : [raw.cloud_order];
    const list: string[] = [];
    for (const entry of rawList) {
      if (entry === undefined || entry === null) continue;
      const name = String(entry).trim().toLowerCase();
      if (!name) continue;
      if (!(VALID_CLOUD_PROVIDERS as readonly string[]).includes(name)) {
        console.warn(
          `[config] ~/.pa/config.yaml: transcription.cloud_order entry ${JSON.stringify(entry)} is not one of ${VALID_CLOUD_PROVIDERS.join('|')}; dropping it`,
        );
        continue;
      }
      if (!list.includes(name)) list.push(name);
    }
    if (list.length > 0) {
      partial.cloud_order = list;
    } else {
      console.warn(
        `[config] ~/.pa/config.yaml: transcription.cloud_order has no usable entries; using default ${JSON.stringify(DEFAULT_TRANSCRIPTION_CONFIG.cloud_order)}`,
      );
    }
  }

  if (raw.language !== undefined && raw.language !== null) {
    const v = String(raw.language).trim();
    if (v === '') {
      // Explicit blank is the same as unset: fall through to the null default,
      // no warning — nothing was actually asked for.
    } else if (LANGUAGE_PATTERN.test(v)) {
      partial.language = v;
    } else {
      console.warn(
        `[config] ~/.pa/config.yaml: transcription.language must be an ISO 639-1 code, optionally region-qualified (e.g. 'en' or 'en-US') (got ${JSON.stringify(raw.language)}); falling back to auto-detect`,
      );
    }
  }

  // The local models (Phonon-2 and Whisper small.en) are English-only: a
  // non-English language paired with a local-only preference ('local' or
  // 'phonon') is accepted (still passed through as a hint — the local
  // transcriber may honour it, may not) but warned about, since it will
  // otherwise silently mistranscribe or transliterate rather than fail loudly.
  const effectiveEnginePreference = partial.engine_preference ?? DEFAULT_TRANSCRIPTION_CONFIG.engine_preference;
  if (
    partial.language &&
    (effectiveEnginePreference === 'local' || effectiveEnginePreference === 'phonon') &&
    !ENGLISH_LANGUAGE_PATTERN.test(partial.language)
  ) {
    console.warn(
      `[config] ~/.pa/config.yaml: transcription.language is '${partial.language}' but engine_preference is '${effectiveEnginePreference}' — the local models (Phonon-2 and Whisper small.en) are English-only and will likely mistranscribe or transliterate rather than error; use a cloud engine for other languages`,
    );
  }

  return resolveTranscriptionConfig(partial);
}

/** Parse the optional top-level `git_workflow:` block. WARN-AND-SKIP, same
 *  house style as parseIdle. A skipped or absent block resolves to undefined,
 *  which consumers read per-field: `enabled` absent = auto (origin compare,
 *  lib/git-cadence.ts); commit/push/report absent = their defaults
 *  (resolveGitWorkflowCadence). Pre-knob configs keep their existing git
 *  behavior; only an explicit `enabled: false` opts a deployment out. */
export function parseGitWorkflow(raw: any): GitWorkflowConfig | undefined {
  if (raw === undefined || raw === null) return undefined;
  if (typeof raw !== 'object' || Array.isArray(raw)) {
    console.warn("[config] ~/.pa/config.yaml: 'git_workflow' must be a mapping; ignoring (git stays allowed)");
    return undefined;
  }
  const out: Partial<GitWorkflowConfig> = {};
  if (raw.enabled === undefined || raw.enabled === null) {
    // absent = auto-resolve at the consumer; NOT an error.
  } else if (typeof raw.enabled !== 'boolean') {
    console.warn(`[config] ~/.pa/config.yaml: git_workflow.enabled must be true/false (got ${JSON.stringify(raw.enabled)}); ignoring (auto-resolve applies)`);
  } else {
    out.enabled = raw.enabled;
  }
  // `push` (pushcad 2026-11-18): boolean, default false at the consumer — the
  // nightly cadence's push arm is opt-in (operator directive 2026-11-12: the
  // daily end-of-day-commit push arm is the only scheduled pusher). A
  // non-boolean warns and takes the default, same as `enabled`.
  if (raw.push === undefined || raw.push === null) {
    // absent = default false; NOT an error.
  } else if (typeof raw.push !== 'boolean') {
    console.warn(`[config] ~/.pa/config.yaml: git_workflow.push must be true/false (got ${JSON.stringify(raw.push)}); using the default`);
  } else {
    out.push = raw.push;
  }
  // RETIRED 2026-11-18 (strays wave): the 'report_thread' row is gone — the
  // report thread id was a telegram-era routing artifact. A `git_workflow.report_thread:`
  // key in a config is neither validated nor read.
  const CADENCES: Array<['commit', GitCommitCadence[]] | ['report', GitReportLevel[]]> = [
    ['commit', ['end_of_day', 'manual', 'off']],
    ['report', ['quiet', 'summary', 'full']],
  ];
  for (const [key, allowed] of CADENCES) {
    const v = (raw as any)[key];
    if (v === undefined || v === null) continue;
    if (typeof v === 'string' && (allowed as string[]).includes(v)) {
      (out as any)[key] = v;
    } else {
      console.warn(`[config] ~/.pa/config.yaml: git_workflow.${key} must be one of ${allowed.join('|')} (got ${JSON.stringify(v)}); using the default`);
    }
  }
  const refs = parseGitRefs(raw.refs);
  if (refs) out.refs = refs;
  const flow = parseGitFlow(raw.flow);
  if (flow) out.flow = flow;
  return Object.keys(out).length > 0 ? (out as GitWorkflowConfig) : undefined;
}

const REF_KEYS = ['machine', 'private_remote', 'machine_branch', 'public_remote', 'merge_branch', 'release_branch'] as const;

function gwWarn(key: string, want: string, got: unknown, fallback = 'using the default'): void {
  console.warn(`[config] ~/.pa/config.yaml: git_workflow.${key} must be ${want} (got ${JSON.stringify(got)}); ${fallback}`);
}
function isMap(v: unknown): v is Record<string, any> {
  return typeof v === 'object' && v !== null && !Array.isArray(v);
}
function nonEmptyString(v: unknown): v is string {
  return typeof v === 'string' && v.trim().length > 0;
}

/** `git_workflow.refs` (build-spec 2.1): non-empty strings; a bad value warns and takes the default. */
function parseGitRefs(raw: unknown): GitWorkflowConfig['refs'] {
  if (raw === undefined || raw === null) return undefined;
  if (!isMap(raw)) {
    gwWarn('refs', 'a mapping', raw, 'ignoring (single-remote defaults apply)');
    return undefined;
  }
  const out: Record<string, string> = {};
  for (const k of REF_KEYS) {
    const v = raw[k];
    if (v === undefined || v === null) continue;
    if (nonEmptyString(v)) out[k] = v.trim();
    else gwWarn(`refs.${k}`, 'a non-empty string', v);
  }
  return Object.keys(out).length > 0 ? (out as GitWorkflowConfig['refs']) : undefined;
}

/** `git_workflow.flow` (build-spec 2.1): per-key warn-and-skip. */
function parseGitFlow(raw: unknown): GitWorkflowConfig['flow'] {
  if (raw === undefined || raw === null) return undefined;
  if (!isMap(raw)) {
    gwWarn('flow', 'a mapping', raw, 'ignoring (no flow jobs act)');
    return undefined;
  }
  const out: Record<string, any> = {};
  const str = (k: string, src: Record<string, any>, dst: Record<string, any>, path: string, check?: (s: string) => boolean, want = 'a non-empty string') => {
    const v = src[k];
    if (v === undefined || v === null) return;
    if (nonEmptyString(v) && (!check || check(v.trim()))) dst[k] = v.trim();
    else gwWarn(`${path}${k}`, want, v);
  };
  const abs = (s: string) => isAbsolute(s) || win32.isAbsolute(s);
  const repo = (s: string) => /^[^/\s]+\/[^/\s]+$/.test(s);
  const hhmm = (s: string) => /^([01]\d|2[0-3]):[0-5]\d$/.test(s);
  const v = raw.role;
  if (v !== undefined && v !== null) {
    if (v === 'publisher' || v === 'peer') out.role = v;
    else gwWarn('flow.role', 'publisher or peer', v, 'no flow jobs act');
  }
  str('public_repo', raw, out, 'flow.', repo, 'owner/name');
  str('private_repo', raw, out, 'flow.', repo, 'owner/name');
  str('publisher_clone', raw, out, 'flow.', abs, 'an absolute path');
  str('publisher_push_url', raw, out, 'flow.');
  str('publisher_machine', raw, out, 'flow.');
  str('gh_bin', raw, out, 'flow.');
  str('python_bin', raw, out, 'flow.');
  if (raw.public_identity !== undefined && raw.public_identity !== null) {
    const id = raw.public_identity;
    if (isMap(id) && nonEmptyString(id.name) && nonEmptyString(id.email)) out.public_identity = { name: id.name, email: id.email };
    else gwWarn('flow.public_identity', '{name, email} strings', id);
  }
  if (raw.machines !== undefined && raw.machines !== null) {
    if (Array.isArray(raw.machines) && raw.machines.length > 0 && raw.machines.every(nonEmptyString)) out.machines = raw.machines.map((m: string) => m.trim());
    else gwWarn('flow.machines', 'a non-empty list of names', raw.machines);
  }
  if (raw.backup_machines !== undefined && raw.backup_machines !== null) {
    if (Array.isArray(raw.backup_machines) && raw.backup_machines.every(nonEmptyString)) out.backup_machines = raw.backup_machines.map((m: string) => m.trim());
    else gwWarn('flow.backup_machines', 'a list of names', raw.backup_machines);
  }
  if (raw.scan !== undefined && raw.scan !== null) {
    if (!isMap(raw.scan)) gwWarn('flow.scan', 'a mapping', raw.scan);
    else {
      const scan: Record<string, any> = {};
      const e = raw.scan.engine;
      if (e !== undefined && e !== null) {
        if (e === 'agy' || e === 'zclaude') scan.engine = e;
        else gwWarn('flow.scan.engine', 'agy or zclaude', e);
      }
      str('engine_cmd', raw.scan, scan, 'flow.scan.');
      const j = raw.scan.jobs;
      if (j !== undefined && j !== null) {
        if (Number.isInteger(j) && j >= 1 && j <= 8) scan.jobs = j;
        else gwWarn('flow.scan.jobs', 'an integer 1..8', j);
      }
      if (Object.keys(scan).length > 0) out.scan = scan;
    }
  }
  const d = raw.disk_floor_gb;
  if (d !== undefined && d !== null) {
    if (typeof d === 'number' && Number.isFinite(d) && d > 0) out.disk_floor_gb = d;
    else gwWarn('flow.disk_floor_gb', 'a positive number', d);
  }
  if (raw.caps !== undefined && raw.caps !== null) {
    const caps: Record<string, number> = {};
    let ok = isMap(raw.caps);
    if (ok) {
      for (const [k, m] of Object.entries(raw.caps)) {
        if (typeof m === 'number' && Number.isFinite(m) && m > 0) caps[k] = m;
        else ok = false;
      }
    }
    if (ok) out.caps = caps;
    else gwWarn('flow.caps', 'a mapping of step to positive minutes', raw.caps);
  }
  if (raw.nightly !== undefined && raw.nightly !== null) {
    const n = raw.nightly;
    if (isMap(n) && typeof n.start === 'string' && typeof n.deadline === 'string' && hhmm(n.start) && hhmm(n.deadline)) {
      out.nightly = { start: n.start, deadline: n.deadline };
    } else gwWarn('flow.nightly', '{start: HH:MM, deadline: HH:MM}', n, 'no nightly run');
  }
  return Object.keys(out).length > 0 ? (out as GitWorkflowConfig['flow']) : undefined;
}

/** Parse the optional top-level `usage:` block. WARN-AND-SKIP, same
 *  house style as parseTunables/parseMaintenance/parseTranscription. */
export function parseUsage(raw: any): UsageConfig | undefined {
  if (raw === undefined || raw === null) return undefined;
  if (typeof raw !== 'object' || Array.isArray(raw)) {
    console.warn("[config] ~/.pa/config.yaml: 'usage' must be a mapping with 'budget_monthly_usd'; ignoring");
    return undefined;
  }

  const out: UsageConfig = {};

  if (raw.budget_monthly_usd !== undefined && raw.budget_monthly_usd !== null) {
    const v = Number(raw.budget_monthly_usd);
    if (Number.isFinite(v) && v > 0) {
      out.budget_monthly_usd = v;
    } else {
      console.warn(
        `[config] ~/.pa/config.yaml: usage.budget_monthly_usd must be a positive number (got ${JSON.stringify(raw.budget_monthly_usd)}); ignoring`,
      );
    }
  }

  return Object.keys(out).length > 0 ? out : undefined;
}

/** Why a `cost_tier.rules[i]` entry is refused, or undefined when it parses.
 *  WARN-AND-DROP-PER-RULE: each bad rule warns and drops ONLY itself; the
 *  sibling rules and every other cost_tier key survive. The reason strings are
 *  pinned (S19) — they are the operator-facing vocabulary, so this list is
 *  closed: a `window` that is missing or not a mapping fails its first field
 *  check rather than inventing a seventh message. */
function constraintRuleRejectReason(rule: any): string | undefined {
  const workers = rule?.workers;
  if (!Array.isArray(workers) || workers.length === 0
      || workers.some((w: any) => typeof w !== 'string' || !w.trim())) {
    return "workers must be a non-empty array of worker names";
  }
  const win = rule?.window;
  if (!win || typeof win !== 'object' || Array.isArray(win)) {
    return "window.days must be a non-empty array of integers 0-6";
  }
  if (!Array.isArray(win.days) || win.days.length === 0
      || win.days.some((d: any) => typeof d !== 'number' || !Number.isInteger(d) || d < 0 || d > 6)) {
    return "window.days must be a non-empty array of integers 0-6";
  }
  if (typeof win.start_hour !== 'number' || !Number.isInteger(win.start_hour) || win.start_hour < 0 || win.start_hour > 23) {
    return "window.start_hour must be an integer 0-23";
  }
  // end_hour is EXCLUSIVE and tops out at 24 so `{0..24}` is the always-open
  // window (D14) — peak_window_utc's 0-23 cap cannot express it.
  if (typeof win.end_hour !== 'number' || !Number.isInteger(win.end_hour) || win.end_hour < 1 || win.end_hour > 24) {
    return "window.end_hour must be an integer 1-24";
  }
  if (win.start_hour >= win.end_hour) {
    return "window requires start_hour < end_hour";
  }
  if (rule.action !== 'demote' && rule.action !== 'ban') {
    return "action must be 'demote' or 'ban'";
  }
  return undefined;
}

/** Parse the optional top-level `cost_tier:` block. WARN-AND-SKIP. */
export function parseCostTier(raw: any): import('./types.js').CostTierConfig | undefined {
  if (raw === undefined || raw === null) return undefined;
  if (typeof raw !== 'object' || Array.isArray(raw)) {
    console.warn("[config] ~/.pa/config.yaml: 'cost_tier' must be a mapping; ignoring");
    return undefined;
  }

  const out: import('./types.js').CostTierConfig = {};

  // An invalid peak window drops ONLY that field and keeps parsing the rest of
  // the block (warn text unchanged) — a bad window must not take valid
  // `rules` down with it.
  if (raw.peak_window_utc !== undefined && raw.peak_window_utc !== null) {
    const pw = raw.peak_window_utc;
    let peakValid = true;
    if (typeof pw !== 'object' || Array.isArray(pw)) {
      console.warn("[config] cost_tier.peak_window_utc must be a mapping; ignoring");
      peakValid = false;
    }

    // Validate days array (if present)
    if (peakValid && pw.days !== undefined) {
      if (!Array.isArray(pw.days) || pw.days.some((d: any) => typeof d !== 'number' || d < 0 || d > 6)) {
        console.warn("[config] cost_tier.peak_window_utc.days must be an array of integers 0-6 (Sunday-Saturday); using default");
        peakValid = false;
      }
    }

    // Validate start_hour (if present)
    if (peakValid && pw.start_hour !== undefined) {
      const sh = Number(pw.start_hour);
      if (!Number.isInteger(sh) || sh < 0 || sh > 23) {
        console.warn("[config] cost_tier.peak_window_utc.start_hour must be an integer 0-23; using default");
        peakValid = false;
      }
    }

    // Validate end_hour (if present)
    if (peakValid && pw.end_hour !== undefined) {
      const eh = Number(pw.end_hour);
      if (!Number.isInteger(eh) || eh < 0 || eh > 23) {
        console.warn("[config] cost_tier.peak_window_utc.end_hour must be an integer 0-23; using default");
        peakValid = false;
      }
    }

    // Validate non-wrapping (start_hour < end_hour for v1)
    if (peakValid) {
      const start = pw.start_hour !== undefined ? Number(pw.start_hour) : 6;
      const end = pw.end_hour !== undefined ? Number(pw.end_hour) : 10;
      if (start >= end) {
        console.warn("[config] cost_tier.peak_window_utc requires start_hour < end_hour (non-wrapping windows); using default");
        peakValid = false;
      } else {
        out.peak_window_utc = {
          days: pw.days !== undefined ? pw.days : [1, 2, 3, 4, 5],
          start_hour: start,
          end_hour: end,
        };
      }
    }
  }

  // rules: a non-array drops the FIELD; each bad entry drops only itself;
  // `rules: []` is KEPT as [] (that is the operator's "turn every rule off").
  if (raw.rules !== undefined && raw.rules !== null) {
    if (!Array.isArray(raw.rules)) {
      console.warn("[config] cost_tier.rules must be an array; dropping it");
    } else {
      const rules: import('./types.js').ConstraintRule[] = [];
      raw.rules.forEach((rule: any, i: number) => {
        const reason = constraintRuleRejectReason(rule);
        if (reason !== undefined) {
          console.warn(`[config] cost_tier.rules[${i}] ${reason}; dropping the rule`);
          return;
        }
        rules.push({
          workers: rule.workers.map((w: any) => String(w).trim()),
          window: {
            days: rule.window.days.slice(),
            start_hour: rule.window.start_hour,
            end_hour: rule.window.end_hour,
          },
          action: rule.action,
        });
      });
      out.rules = rules;
    }
  }

  return Object.keys(out).length > 0 ? out : undefined;
}

/** Parse the optional top-level `idle:` block (idle gate). WARN-AND-SKIP per field;
 *  an absent block, or one with no valid field, resolves to undefined (= defaults). */
export function parseIdle(raw: any): IdleConfig | undefined {
  if (raw === undefined || raw === null) return undefined;
  if (typeof raw !== 'object' || Array.isArray(raw)) {
    console.warn("[config] ~/.pa/config.yaml: 'idle' must be a mapping; ignoring (idle-gate defaults apply)");
    return undefined;
  }
  const out: IdleConfig = {};
  if (raw.idle_after_minutes !== undefined && raw.idle_after_minutes !== null) {
    const v = Number(raw.idle_after_minutes);
    if (Number.isFinite(v) && v >= MIN_IDLE_AFTER_MINUTES && v <= MAX_IDLE_AFTER_MINUTES) out.idle_after_minutes = v;
    else console.warn(`[config] ~/.pa/config.yaml: idle.idle_after_minutes must be a number from ${MIN_IDLE_AFTER_MINUTES} to ${MAX_IDLE_AFTER_MINUTES} (got ${JSON.stringify(raw.idle_after_minutes)}); using ${DEFAULT_IDLE_AFTER_MINUTES}`);
  }
  if (raw.deadline_hours !== undefined && raw.deadline_hours !== null) {
    const v = Number(raw.deadline_hours);
    if (Number.isFinite(v) && v > 0 && v <= MAX_IDLE_DEADLINE_HOURS) out.deadline_hours = v;
    else console.warn(`[config] ~/.pa/config.yaml: idle.deadline_hours must be a number above 0 and at most ${MAX_IDLE_DEADLINE_HOURS} (got ${JSON.stringify(raw.deadline_hours)}); using ${DEFAULT_IDLE_DEADLINE_HOURS}`);
  }
  if (raw.input_source !== undefined && raw.input_source !== null) {
    if (raw.input_source === 'auto' || raw.input_source === 'off') out.input_source = raw.input_source;
    else console.warn(`[config] ~/.pa/config.yaml: idle.input_source must be 'auto' or 'off' (got ${JSON.stringify(raw.input_source)}); using auto`);
  }
  return Object.keys(out).length > 0 ? out : undefined;
}

/** Parse the optional top-level `self_improver:` block (systemic-failure detection,
 *  the 2026-09-28 systemic-failure spec §3.6). WARN-AND-SKIP per field, same house
 *  style as parseIdle. Absent/empty ⇒ undefined (= DEFAULT_SYSTEMIC_CONFIG applies). */
export function parseSelfImprover(raw: any): { systemic?: SystemicConfigInput } | undefined {
  if (raw === undefined || raw === null) return undefined;
  if (typeof raw !== 'object' || Array.isArray(raw)) {
    console.warn("[config] ~/.pa/config.yaml: 'self_improver' must be a mapping; ignoring");
    return undefined;
  }
  const sysRaw = raw.systemic;
  if (sysRaw === undefined || sysRaw === null) return undefined;
  if (typeof sysRaw !== 'object' || Array.isArray(sysRaw)) {
    console.warn("[config] ~/.pa/config.yaml: self_improver.systemic must be a mapping; ignoring");
    return undefined;
  }

  const d = DEFAULT_SYSTEMIC_CONFIG;
  const out: SystemicConfigInput = {};

  if (sysRaw.enabled !== undefined && sysRaw.enabled !== null) {
    if (typeof sysRaw.enabled === 'boolean') out.enabled = sysRaw.enabled;
    else console.warn(`[config] ~/.pa/config.yaml: self_improver.systemic.enabled must be true/false (got ${JSON.stringify(sysRaw.enabled)}); using ${d.enabled}`);
  }

  if (sysRaw.window_hours !== undefined && sysRaw.window_hours !== null) {
    const v = Number(sysRaw.window_hours);
    if (Number.isFinite(v) && v >= 1 && v <= 72) out.windowHours = v;
    else console.warn(`[config] ~/.pa/config.yaml: self_improver.systemic.window_hours must be a number 1-72 (got ${JSON.stringify(sysRaw.window_hours)}); using ${d.windowHours}`);
  }

  if (sysRaw.max_catchup_hours !== undefined && sysRaw.max_catchup_hours !== null) {
    const v = Number(sysRaw.max_catchup_hours);
    if (Number.isFinite(v) && v >= 1 && v <= 168) out.maxCatchupHours = v;
    else console.warn(`[config] ~/.pa/config.yaml: self_improver.systemic.max_catchup_hours must be a number 1-168 (got ${JSON.stringify(sysRaw.max_catchup_hours)}); using ${d.maxCatchupHours}`);
  }

  if (sysRaw.auto_apply_families !== undefined && sysRaw.auto_apply_families !== null) {
    if (Array.isArray(sysRaw.auto_apply_families)) {
      const list: string[] = [];
      for (const v of sysRaw.auto_apply_families) {
        if (typeof v === 'string' && /^[A-Za-z0-9._-]{1,40}$/.test(v)) list.push(v);
        else console.warn(`[config] ~/.pa/config.yaml: self_improver.systemic.auto_apply_families entry must match ^[A-Za-z0-9._-]{1,40}$ (got ${JSON.stringify(v)}); dropping`);
      }
      out.autoApplyFamilies = list;
    } else {
      console.warn("[config] ~/.pa/config.yaml: self_improver.systemic.auto_apply_families must be an array; ignoring");
    }
  }

  if (sysRaw.report_only_paths !== undefined && sysRaw.report_only_paths !== null) {
    if (Array.isArray(sysRaw.report_only_paths)) {
      const list: string[] = [];
      for (const v of sysRaw.report_only_paths) {
        if (isSafeRepoRelPath(v)) list.push(v);
        else console.warn(`[config] ~/.pa/config.yaml: self_improver.systemic.report_only_paths entry must be a safe repo-relative path (got ${JSON.stringify(v)}); dropping`);
      }
      out.reportOnlyPaths = list;
    } else {
      console.warn("[config] ~/.pa/config.yaml: self_improver.systemic.report_only_paths must be an array; ignoring");
    }
  }

  const cRaw = sysRaw.complaints;
  if (cRaw !== undefined && cRaw !== null) {
    if (typeof cRaw !== 'object' || Array.isArray(cRaw)) {
      console.warn("[config] ~/.pa/config.yaml: self_improver.systemic.complaints must be a mapping; ignoring");
    } else {
      const complaints: Partial<SystemicConfigInput['complaints'] & object> = {};
      if (cRaw.file_after_hours !== undefined && cRaw.file_after_hours !== null) {
        const v = Number(cRaw.file_after_hours);
        if (Number.isFinite(v) && v >= 1 && v <= 720) (complaints as any).fileAfterHours = v;
        else console.warn(`[config] ~/.pa/config.yaml: self_improver.systemic.complaints.file_after_hours must be a number 1-720 (got ${JSON.stringify(cRaw.file_after_hours)}); using ${d.complaints.fileAfterHours}`);
      }
      if (cRaw.baseline_after !== undefined && cRaw.baseline_after !== null) {
        if (typeof cRaw.baseline_after === 'string' && Number.isFinite(Date.parse(cRaw.baseline_after))) (complaints as any).baselineAfter = cRaw.baseline_after;
        else console.warn(`[config] ~/.pa/config.yaml: self_improver.systemic.complaints.baseline_after must be a parseable date string (got ${JSON.stringify(cRaw.baseline_after)}); ignoring`);
      }
      if (cRaw.lookback_days !== undefined && cRaw.lookback_days !== null) {
        const v = Number(cRaw.lookback_days);
        if (Number.isFinite(v) && v >= 1 && v <= 30) (complaints as any).lookbackDays = v;
        else console.warn(`[config] ~/.pa/config.yaml: self_improver.systemic.complaints.lookback_days must be a number 1-30 (got ${JSON.stringify(cRaw.lookback_days)}); using ${d.complaints.lookbackDays}`);
      }
      if (Object.keys(complaints).length > 0) out.complaints = complaints as SystemicConfigInput['complaints'];
    }
  }

  if (sysRaw.backlog !== undefined && sysRaw.backlog !== null) {
    if (typeof sysRaw.backlog !== 'object' || Array.isArray(sysRaw.backlog)) {
      console.warn("[config] ~/.pa/config.yaml: self_improver.systemic.backlog must be a mapping; ignoring");
    } else if (sysRaw.backlog.max_per_night !== undefined && sysRaw.backlog.max_per_night !== null) {
      const v = Number(sysRaw.backlog.max_per_night);
      if (Number.isInteger(v) && v >= 0 && v <= 20) out.backlogMaxPerNight = v;
      else console.warn(`[config] ~/.pa/config.yaml: self_improver.systemic.backlog.max_per_night must be an integer 0-20 (got ${JSON.stringify(sysRaw.backlog.max_per_night)}); using ${d.backlogMaxPerNight}`);
    }
  }

  if (sysRaw.dlq_tail_bytes !== undefined && sysRaw.dlq_tail_bytes !== null) {
    const v = Number(sysRaw.dlq_tail_bytes);
    if (Number.isInteger(v) && v >= 65536 && v <= 67108864) out.dlqTailBytes = v;
    else console.warn(`[config] ~/.pa/config.yaml: self_improver.systemic.dlq_tail_bytes must be an integer 65536-67108864 (got ${JSON.stringify(sysRaw.dlq_tail_bytes)}); using ${d.dlqTailBytes}`);
  }

  if (sysRaw.detector_budget_ms !== undefined && sysRaw.detector_budget_ms !== null) {
    const v = Number(sysRaw.detector_budget_ms);
    if (Number.isInteger(v) && v >= 100 && v <= 30000) out.detectorBudgetMs = v;
    else console.warn(`[config] ~/.pa/config.yaml: self_improver.systemic.detector_budget_ms must be an integer 100-30000 (got ${JSON.stringify(sysRaw.detector_budget_ms)}); using ${d.detectorBudgetMs}`);
  }

  if (sysRaw.open_builtin_zones !== undefined && sysRaw.open_builtin_zones !== null) {
    if (typeof sysRaw.open_builtin_zones === 'boolean') out.openBuiltinZones = sysRaw.open_builtin_zones;
    else console.warn('[config] ~/.pa/config.yaml: self_improver.systemic.open_builtin_zones must be a boolean; ignoring');
  }

  return Object.keys(out).length > 0 ? { systemic: out } : undefined;
}

const DEFAULT_BROWSER_CDP_PORT = 9222;

/** Parse the optional top-level `browser:` block (AI-246 WP-D). WARN-AND-SKIP,
 *  same house style — a bad cdp_port falls back to the default rather than
 *  taking the config down. Always returns a concrete BrowserConfig. */
export function parseBrowser(raw: any): BrowserConfig {
  const out: BrowserConfig = { cdp_port: DEFAULT_BROWSER_CDP_PORT };
  if (raw === undefined || raw === null) return out;
  if (typeof raw !== 'object' || Array.isArray(raw)) {
    console.warn("[config] ~/.pa/config.yaml: 'browser' must be a mapping with 'cdp_port'; using defaults");
    return out;
  }
  if (raw.cdp_port !== undefined && raw.cdp_port !== null) {
    const p = Number(raw.cdp_port);
    if (Number.isInteger(p) && p >= 1024 && p <= 65535) {
      out.cdp_port = p;
    } else {
      console.warn(`[config] ~/.pa/config.yaml: browser.cdp_port must be an integer 1024-65535 (got ${JSON.stringify(raw.cdp_port)}); using default ${DEFAULT_BROWSER_CDP_PORT}`);
    }
  }
  return out;
}

/** Parse the optional top-level `voice_inbox:` block — PA's typed view of the
 *  keys it consumes (the app itself reads the same keys via its own loader).
 *  WARN-AND-SKIP per field; absent block => undefined. */
export function parseVoiceInbox(raw: any): VoiceInboxConfig | undefined {
  if (raw === undefined || raw === null) return undefined;
  if (typeof raw !== 'object' || Array.isArray(raw)) {
    console.warn("[config] ~/.pa/config.yaml: 'voice_inbox' must be a mapping; ignoring");
    return undefined;
  }
  const out: VoiceInboxConfig = {};
  if (raw.port !== undefined && raw.port !== null) {
    const p = Number(raw.port);
    if (Number.isInteger(p) && p >= 1 && p <= 65535) {
      out.port = p;
    } else {
      console.warn(`[config] ~/.pa/config.yaml: voice_inbox.port must be an integer 1-65535 (got ${JSON.stringify(raw.port)}); ignoring that field`);
    }
  }
  if (raw.screencast_ingest_token !== undefined && raw.screencast_ingest_token !== null) {
    if (typeof raw.screencast_ingest_token === 'string' && raw.screencast_ingest_token.trim()) {
      out.screencast_ingest_token = raw.screencast_ingest_token.trim();
    } else {
      console.warn("[config] ~/.pa/config.yaml: voice_inbox.screencast_ingest_token must be a non-empty string; ignoring that field");
    }
  }
  if (raw.idle_restart !== undefined && raw.idle_restart !== null) {
    if (typeof raw.idle_restart === 'boolean') {
      out.idle_restart = raw.idle_restart;
    } else {
      console.warn("[config] ~/.pa/config.yaml: voice_inbox.idle_restart must be a boolean; ignoring that field");
    }
  }
  return out;
}

/**
 * Parse the optional top-level `channels:` block (telegram-optional-channel
 * program, W1 2026-09-25). WARN-AND-SKIP per field; absent block ⇒
 * undefined (resolveChannels applies the inert defaults — telegram on,
 * pwa engine off — so upgrade is zero-behavior-change). The block is read
 * INERT in W1: no consumer branches on it. A block parsing to no valid
 * fields is dropped entirely — an empty `channels:` must behave as absent.
 */
export function parseChannels(raw: any): import('./types.js').ChannelsConfig | undefined {
  if (raw === undefined || raw === null) return undefined;
  if (typeof raw !== 'object' || Array.isArray(raw)) {
    console.warn("[config] ~/.pa/config.yaml: 'channels' must be a mapping; ignoring");
    return undefined;
  }
  const out: import('./types.js').ChannelsConfig = {};
  const DEFAULT_CONVERSATION_RE = /^-?\d+_\d+$/;

  if (raw.default_mint_channel !== undefined && raw.default_mint_channel !== null) {
    if (raw.default_mint_channel === 'telegram' || raw.default_mint_channel === 'pwa') {
      out.default_mint_channel = raw.default_mint_channel;
    } else {
      console.warn(`[config] channels.default_mint_channel must be 'telegram' | 'pwa'; dropping the field`);
    }
  }

  const parseLane = (
    laneRaw: any,
    lane: 'telegram' | 'pwa',
    withControl: boolean,
  ): { enabled?: boolean; control?: boolean; default_conversation?: string } | undefined => {
    if (laneRaw === undefined || laneRaw === null) return undefined;
    if (typeof laneRaw !== 'object' || Array.isArray(laneRaw)) {
      console.warn(`[config] channels.${lane} must be a mapping; ignoring`);
      return undefined;
    }
    const laneOut: { enabled?: boolean; control?: boolean; default_conversation?: string } = {};
    if (laneRaw.enabled !== undefined && laneRaw.enabled !== null) {
      if (typeof laneRaw.enabled === 'boolean') {
        laneOut.enabled = laneRaw.enabled;
      } else {
        console.warn(`[config] channels.${lane}.enabled must be a boolean; dropping the field`);
      }
    }
    if (withControl && laneRaw.control !== undefined && laneRaw.control !== null) {
      if (typeof laneRaw.control === 'boolean') {
        laneOut.control = laneRaw.control;
      } else {
        console.warn(`[config] channels.${lane}.control must be a boolean; dropping the field`);
      }
    }
    if (laneRaw.default_conversation !== undefined && laneRaw.default_conversation !== null) {
      if (typeof laneRaw.default_conversation === 'string' && DEFAULT_CONVERSATION_RE.test(laneRaw.default_conversation)) {
        laneOut.default_conversation = laneRaw.default_conversation;
      } else {
        console.warn(`[config] channels.${lane}.default_conversation must match -?\\d+_\\d+ (e.g. "-100…_0"); dropping the field`);
      }
    }
    return Object.keys(laneOut).length > 0 ? laneOut : undefined;
  };

  const telegram = parseLane(raw.telegram, 'telegram', true);
  if (telegram) out.telegram = telegram;
  const pwa = parseLane(raw.pwa, 'pwa', false);
  if (pwa) out.pwa = pwa;

  return Object.keys(out).length > 0 ? out : undefined;
}

/**
 * Parse the optional top-level `topics:` block (fixed-taxonomy wave, phase 4,
 * 2026-09-26). WARN-AND-SKIP per field; absent block ⇒ undefined (every
 * consumer applies the defaults — an ABSENT block means mint_policy 'fixed').
 * `mint_policy` accepts exactly 'fixed' | 'open'; `hidden_areas` items must be
 * strings and the '!' prefix is preserved verbatim; every `consolidation`
 * number is bounded 0 < n ≤ 3650, `merge_overlap` in (0, 1]. A block parsing
 * to no valid fields is dropped entirely (same drop-empty doctrine as
 * parseChannels).
 */
export function parseTopics(raw: any): import('./types.js').TopicsConfig | undefined {
  if (raw === undefined || raw === null) return undefined;
  if (typeof raw !== 'object' || Array.isArray(raw)) {
    console.warn("[config] ~/.pa/config.yaml: 'topics' must be a mapping; ignoring");
    return undefined;
  }
  const out: import('./types.js').TopicsConfig = {};

  if (raw.mint_policy !== undefined && raw.mint_policy !== null) {
    if (raw.mint_policy === 'fixed' || raw.mint_policy === 'open') {
      out.mint_policy = raw.mint_policy;
    } else {
      console.warn(`[config] topics.mint_policy must be 'fixed' | 'open'; dropping the field (default 'fixed')`);
    }
  }

  if (raw.hidden_areas !== undefined && raw.hidden_areas !== null) {
    if (Array.isArray(raw.hidden_areas)) {
      const areas: string[] = [];
      for (const item of raw.hidden_areas) {
        if (typeof item === 'string') {
          areas.push(item);
        } else {
          console.warn('[config] topics.hidden_areas entries must be strings; dropping the entry');
        }
      }
      if (areas.length > 0) out.hidden_areas = areas;
    } else {
      console.warn('[config] topics.hidden_areas must be a list of seed ids; dropping the field');
    }
  }

  if (raw.consolidation !== undefined && raw.consolidation !== null) {
    if (typeof raw.consolidation === 'object' && !Array.isArray(raw.consolidation)) {
      const consolidation: import('./types.js').TopicsConsolidationConfig = {};
      const NUMERIC_FIELDS = [
        'add_min_conversations',
        'add_window_days',
        'split_min_conversations',
        'split_traffic_days',
        'split_min_brain_bytes',
        'merge_overlap',
        'retire_days',
        'hide_days',
        'max_decisions_per_run',
        'cooldown_days',
        'reversal_guard_days',
        'immunity_days',
      ] as const;
      for (const field of NUMERIC_FIELDS) {
        const v = raw.consolidation[field];
        if (v === undefined || v === null) continue;
        const inRange = field === 'merge_overlap'
          ? typeof v === 'number' && Number.isFinite(v) && v > 0 && v <= 1
          : typeof v === 'number' && Number.isFinite(v) && v > 0 && v <= 3650;
        if (inRange) {
          (consolidation as Record<string, number>)[field] = v;
        } else {
          console.warn(`[config] topics.consolidation.${field} must be a number in ${field === 'merge_overlap' ? '(0, 1]' : '(0, 3650]'}; dropping the field`);
        }
      }
      if (Object.keys(consolidation).length > 0) out.consolidation = consolidation;
    } else {
      console.warn('[config] topics.consolidation must be a mapping; ignoring');
    }
  }

  return Object.keys(out).length > 0 ? out : undefined;
}

/** The backup judge's defaults — one source for the parser and the ladder. */
export const DEFAULT_JUDGE_FALLBACK: import('./types.js').JudgeFallbackConfig = Object.freeze({ timeout_ms: 90000, max_concurrent: 2 });

/**
 * Parse the optional top-level `model_router:` block (2026-09-18,
 * plans/2026-09-18-model-router-SPEC.md WP-A). The block is configuration
 * data (its `table` is what the router ranks), not a switch: a block that
 * parses means the router decides on every surface and channel, scoring
 * live, the backup judge on, the effort ratchet on and pins inert; an absent
 * block means no router (the deterministic floor serves). Keys the parser
 * does not read are ignored without a
 * warn. WARN-AND-SKIP per field: each bad field warns and drops THAT
 * field, never the whole block (a non-mapping drops the block). Worker names
 * in table/effort_projection are NOT validated against `workers:` here — the
 * router's availability layer re-checks fleet membership at resolve time and
 * fails open.
 */
export function parseModelRouter(raw: any): import('./types.js').ModelRouterConfig | undefined {
  if (raw === undefined || raw === null) return undefined;
  if (typeof raw !== 'object' || Array.isArray(raw)) {
    console.warn("[config] ~/.pa/config.yaml: 'model_router' must be a mapping; ignoring");
    return undefined;
  }

  const TIERS = ['quick_lookup', 'standard', 'deep_reasoning', 'rich_toolchain'] as const;

  const out: import('./types.js').ModelRouterConfig = {
    state_max_chars: 4000,
    context_max_chars: 2000,
    topic_max_chars: 300,
    zai_workers: ['zclaude'],
  };

  if (raw.judge !== undefined && raw.judge !== null) {
    if (raw.judge === 'typesafe') {
      out.judge = raw.judge;
    } else {
      console.warn("[config] model_router.judge must be 'typesafe'; dropping the field");
    }
  }

  // sticky: absent = ON when the block exists (default per operator); only an
  // explicit `sticky: false` opts out. Non-boolean warns and drops (stays ON).
  if (raw.sticky !== undefined && raw.sticky !== null) {
    if (typeof raw.sticky === 'boolean') {
      out.sticky = raw.sticky;
    } else {
      console.warn('[config] model_router.sticky must be a boolean; dropping the field (default ON)');
    }
  }

  // effort_ratchet (2026-09-22 effort-stickiness SPEC): the ratchet is always
  // on; the block only tunes it. `down_after_consecutive_lows` keeps any
  // finite number — the router owns the documented 1..10 clamp + truncation —
  // non-numbers warn and drop THAT field, never the sub-block.
  if (raw.effort_ratchet !== undefined && raw.effort_ratchet !== null) {
    if (typeof raw.effort_ratchet === 'object' && !Array.isArray(raw.effort_ratchet)) {
      const ratchet: import('./types.js').ModelRouterConfig['effort_ratchet'] = {};
      const dl = raw.effort_ratchet.down_after_consecutive_lows;
      if (dl !== undefined && dl !== null) {
        const n = Number(dl);
        if (Number.isInteger(n)) {
          ratchet.down_after_consecutive_lows = n;
        } else {
          console.warn('[config] model_router.effort_ratchet.down_after_consecutive_lows must be an integer; dropping the field (default 2, clamped 1..10)');
        }
      }
      out.effort_ratchet = Object.keys(ratchet).length > 0 ? ratchet : undefined;
    } else {
      console.warn('[config] model_router.effort_ratchet must be a mapping; dropping it');
    }
  }

  // availability_ttl_ms (decision 27): a non-negative number of ms; `0`
  // disables the cache (always fresh). Non-number warns and drops.
  if (raw.availability_ttl_ms !== undefined && raw.availability_ttl_ms !== null) {
    const n = Number(raw.availability_ttl_ms);
    if (Number.isFinite(n) && n >= 0) {
      out.availability_ttl_ms = n;
    } else {
      console.warn('[config] model_router.availability_ttl_ms must be a non-negative number (ms; 0 disables); dropping the field (default 5000)');
    }
  }

  // placement caps (decision 21): positive numbers; each bad field warns and
  // drops THAT field (default applies at use time).
  if (raw.placement !== undefined && raw.placement !== null) {
    if (typeof raw.placement === 'object' && !Array.isArray(raw.placement)) {
      const placement: import('./types.js').ModelRouterConfig['placement'] = {};
      for (const [field, dflt] of [
        ['candidate_cap', 25],
        ['goal_chars', 80],
        ['section_chars', 2400],
        ['area_section_chars', 3000],
      ] as const) {
        const v = raw.placement[field];
        if (v === undefined || v === null) continue;
        const n = Number(v);
        if (Number.isFinite(n) && n > 0) {
          (placement as Record<string, number>)[field] = n;
        } else {
          console.warn(`[config] model_router.placement.${field} must be a positive number; dropping the field (default ${dflt})`);
        }
      }
      if (Object.keys(placement).length > 0) out.placement = placement;
    } else {
      console.warn('[config] model_router.placement must be a mapping of caps; dropping it');
    }
  }

  // Phase B (K3): the placement-confidence floor — a label threshold only.
  if (raw.confidence_floor !== undefined && raw.confidence_floor !== null) {
    const n = Number(raw.confidence_floor);
    if (Number.isFinite(n) && n > 0 && n <= 1) {
      out.confidence_floor = n;
    } else {
      console.warn('[config] model_router.confidence_floor must be a number in (0, 1]; dropping the field (default 0.9)');
    }
  }

  // Unified routing brain phase C (K-C1..K-C4): the fallback ladder's backup
  // judge. Always configured when the block exists (defaults timeout_ms 90000,
  // max_concurrent 2). A non-mapping warns and keeps the defaults; each bad
  // optional field warns and drops THAT field (its default applies).
  const judge: import('./types.js').JudgeFallbackConfig = { ...DEFAULT_JUDGE_FALLBACK };
  out.ladder = { judge_fallback: judge };
  if (raw.ladder !== undefined && raw.ladder !== null) {
    if (typeof raw.ladder === 'object' && !Array.isArray(raw.ladder)) {
      const jf = raw.ladder.judge_fallback;
      if (jf !== undefined && jf !== null) {
        if (typeof jf === 'object' && !Array.isArray(jf)) {
          if (jf.worker !== undefined && jf.worker !== null) {
            if (typeof jf.worker === 'string' && jf.worker.trim()) {
              judge.worker = jf.worker.trim();
            } else {
              console.warn('[config] model_router.ladder.judge_fallback.worker must be a non-empty worker name; dropping the field (default: the cheapest healthy worker)');
            }
          }
          if (jf.timeout_ms !== undefined && jf.timeout_ms !== null) {
            const n = Number(jf.timeout_ms);
            if (Number.isFinite(n) && n >= 5000 && n <= 600000) {
              judge.timeout_ms = n;
            } else {
              console.warn('[config] model_router.ladder.judge_fallback.timeout_ms must be a number from 5000 to 600000; dropping the field (default 90000)');
            }
          }
          if (jf.max_concurrent !== undefined && jf.max_concurrent !== null) {
            const n = Number(jf.max_concurrent);
            if (Number.isInteger(n) && n >= 1 && n <= 8) {
              judge.max_concurrent = n;
            } else {
              console.warn('[config] model_router.ladder.judge_fallback.max_concurrent must be an integer from 1 to 8; dropping the field (default 2)');
            }
          }
        } else {
          console.warn('[config] model_router.ladder.judge_fallback must be a mapping; dropping it (defaults apply)');
        }
      }
    } else {
      console.warn('[config] model_router.ladder must be a mapping; dropping it (defaults apply)');
    }
  }

  for (const [field, dflt] of [
    ['state_max_chars', 4000],
    ['context_max_chars', 2000],
    ['topic_max_chars', 300],
  ] as const) {
    if (raw[field] !== undefined && raw[field] !== null) {
      const n = Number(raw[field]);
      if (Number.isFinite(n) && n > 0) {
        out[field] = n;
      } else {
        console.warn(`[config] model_router.${field} must be a positive number; dropping the field (default ${dflt})`);
      }
    }
  }

  if (raw.zai_workers !== undefined && raw.zai_workers !== null) {
    if (Array.isArray(raw.zai_workers)) {
      const names = raw.zai_workers
        .filter((w: any) => typeof w === 'string' && w.trim())
        .map((w: string) => w.trim());
      if (names.length > 0) out.zai_workers = names;
      if (names.length !== raw.zai_workers.length) {
        console.warn('[config] model_router.zai_workers entries must be non-empty strings; dropping the bad entries');
      }
    } else {
      console.warn('[config] model_router.zai_workers must be an array of worker names; dropping it (default [zclaude])');
    }
  }

  if (raw.table !== undefined && raw.table !== null) {
    if (Array.isArray(raw.table)) {
      const rows: import('./types.js').ModelRouterPolicyRow[] = [];
      for (const row of raw.table) {
        const worker = typeof row?.worker === 'string' ? row.worker.trim() : '';
        const model = row?.model;
        const tier = row?.max_tier;
        const score = Number(row?.max_score);
        if (!worker) {
          console.warn(`[config] model_router.table row must carry a non-empty 'worker'; dropping the row`);
          continue;
        }
        if (model !== undefined && (typeof model !== 'string' || !model.trim())) {
          console.warn(`[config] model_router.table row '${worker}' has a non-empty-string 'model' expected; dropping the row`);
          continue;
        }
        if (!TIERS.includes(tier)) {
          console.warn(`[config] model_router.table row '${worker}' has max_tier '${tier}' — must be one of ${TIERS.join(' | ')}; dropping the row`);
          continue;
        }
        if (!Number.isInteger(score) || score < 1 || score > 5) {
          console.warn(`[config] model_router.table row '${worker}' has max_score ${row?.max_score} — must be an integer 1-5; dropping the row`);
          continue;
        }
        const typed: import('./types.js').ModelRouterPolicyRow = {
          worker,
          max_tier: tier,
          max_score: score as import('./types.js').EffortScore,
        };
        if (model !== undefined) typed.model = model.trim();
        rows.push(typed);
      }
      if (rows.length > 0) out.table = rows;
    } else {
      console.warn('[config] model_router.table must be an array of rows; dropping it');
    }
  }

  if (raw.effort_projection !== undefined && raw.effort_projection !== null) {
    if (typeof raw.effort_projection === 'object' && !Array.isArray(raw.effort_projection)) {
      const proj: Record<string, import('./types.js').ModelRouterEffortProjection> = {};
      for (const [worker, entry] of Object.entries<any>(raw.effort_projection)) {
        const tunable = entry?.tunable;
        if (tunable !== 'effort' && tunable !== 'none') {
          console.warn(`[config] model_router.effort_projection['${worker}'].tunable must be 'effort' | 'none'; dropping the entry`);
          continue;
        }
        const typed: import('./types.js').ModelRouterEffortProjection = { tunable };
        if (tunable === 'effort' && entry.map !== undefined) {
          if (typeof entry.map === 'object' && !Array.isArray(entry.map)) {
            const map: Partial<Record<import('./types.js').EffortScore, string>> = {};
            for (const [k, v] of Object.entries<any>(entry.map)) {
              const key = Number(k);
              if (!Number.isInteger(key) || key < 1 || key > 5 || typeof v !== 'string' || !v.trim()) {
                console.warn(`[config] model_router.effort_projection['${worker}'].map entry '${k}' must be an integer key 1-5 with a non-empty string value; dropping that pair`);
                continue;
              }
              map[key as import('./types.js').EffortScore] = v;
            }
            typed.map = map;
          } else {
            console.warn(`[config] model_router.effort_projection['${worker}'].map must be a mapping score -> effort string; dropping the entry`);
            continue;
          }
        }
        proj[worker] = typed;
      }
      if (Object.keys(proj).length > 0) out.effort_projection = proj;
    } else {
      console.warn('[config] model_router.effort_projection must be a mapping of worker -> projection; dropping it');
    }
  }

  if (raw.shadow_path !== undefined && raw.shadow_path !== null) {
    if (typeof raw.shadow_path === 'string' && raw.shadow_path.trim()) {
      out.shadow_path = raw.shadow_path.trim();
    } else {
      console.warn('[config] model_router.shadow_path must be a non-empty string; dropping the field');
    }
  }

  // Routing policy as prose (2026-09-30, plans/2026-09-30-routing-policy-as-prose-SPEC.md
  // §2.1/§4.4): the three sibling blocks parse with the same lenient pattern;
  // each is assigned only when it carries at least one field (absent stays
  // absent — the consuming module resolves every default at use time).
  const policy = parsePolicyBlock(raw.policy);
  if (Object.keys(policy).length > 0) out.policy = policy;
  const scoring = parseScoringBlock(raw.scoring);
  if (Object.keys(scoring).length > 0) out.scoring = scoring;
  const profiles = parseProfilesBlock(raw.profiles);
  if (Object.keys(profiles).length > 0) out.profiles = profiles;

  return out;
}

/** Integer knob with a documented lo-hi range (W5): a bad value warns with the exact range and drops. */
function parseIntKnob(value: unknown, label: string, lo: number, hi: number): number | undefined {
  if (value === undefined || value === null) return undefined;
  // A boolean is present-but-wrong-typed (Number(true) coerces to 1, which
  // lands inside most ranges): the §2.1 parser rule drops it with the knob's
  // own warn, never coerces.
  if (typeof value === 'boolean') {
    console.warn(`[config] model_router.${label} must be an integer ${lo}-${hi}; dropping the field`);
    return undefined;
  }
  const n = Number(value);
  if (Number.isInteger(n) && n >= lo && n <= hi) return n;
  console.warn(`[config] model_router.${label} must be an integer ${lo}-${hi}; dropping the field`);
  return undefined;
}

/** A 0-1 number (W7): a bad value warns with the exact field path and drops it. */
function parseUnitNumber(value: unknown, field: string): number | undefined {
  if (value === undefined || value === null) return undefined;
  // A boolean is present-but-wrong-typed (Number(true) would coerce to 1 and
  // silently set a 100% headroom floor): the §2.1 parser rule drops it with
  // the field's own warn, never coerces.
  if (typeof value === 'boolean') {
    console.warn(`[config] model_router.scoring.${field} must be a number 0-1; dropping it`);
    return undefined;
  }
  const n = Number(value);
  if (Number.isFinite(n) && n >= 0 && n <= 1) return n;
  console.warn(`[config] model_router.scoring.${field} must be a number 0-1; dropping it`);
  return undefined;
}

const POLICY_TAP_CLASSES = ['ban', 'manual_only', 'priority', 'demote', 'table', 'scoring', 'effort', 'zai_workers', 'peak_window'];

/**
 * Parse the optional `model_router.policy:` block (2026-09-30,
 * plans/2026-09-30-routing-policy-as-prose-SPEC.md §2.1, WP-RP1). The
 * `parseModelRouter` lenient pattern: a wrong-typed field is DROPPED with its
 * exact W2/W3/W4/W5 warn and its default applies at use time; unknown sub-keys
 * are ignored silently; a non-mapping block is dropped with the W1 warn.
 */
export function parsePolicyBlock(raw: unknown): import('./types.js').ModelRouterPolicyConfig {
  const out: import('./types.js').ModelRouterPolicyConfig = {};
  if (raw === undefined || raw === null) return out;
  if (typeof raw !== 'object' || Array.isArray(raw)) {
    console.warn('[config] model_router.policy must be a mapping; dropping it (routing policy off)');
    return out;
  }
  const r = raw as Record<string, unknown>;

  if (r.enabled !== undefined && r.enabled !== null) {
    if (typeof r.enabled === 'boolean') {
      out.enabled = r.enabled;
    } else {
      console.warn('[config] model_router.policy.enabled must be a boolean; dropping the field');
    }
  }

  if (r.path !== undefined && r.path !== null) {
    if (typeof r.path === 'string' && r.path.trim()) {
      out.path = r.path.trim();
    } else {
      console.warn('[config] model_router.policy.path must be a non-empty string; dropping the field (default <PA_HOME>/routing-policy.md)');
    }
  }

  if (r.auto_apply !== undefined && r.auto_apply !== null) {
    if (typeof r.auto_apply === 'boolean') {
      out.auto_apply = r.auto_apply;
    } else {
      console.warn('[config] model_router.policy.auto_apply must be a boolean; dropping the field');
    }
  }

  if (r.tap_required !== undefined && r.tap_required !== null) {
    if (Array.isArray(r.tap_required)) {
      const kept = r.tap_required.filter((t): t is import('./types.js').RoutingPolicyTapClass =>
        typeof t === 'string' && POLICY_TAP_CLASSES.includes(t));
      if (kept.length !== r.tap_required.length) {
        console.warn('[config] model_router.policy.tap_required entries must be one of ban, manual_only, priority, demote, table, scoring, effort, zai_workers, peak_window; dropping the bad entries');
      }
      // An explicitly EMPTY array is valid (no class ever needs a tap) and must
      // survive: absent vs empty differ, because absent re-applies the
      // ban/manual_only/priority default at use time. Only an array whose
      // entries were ALL dropped falls back to absent.
      if (kept.length > 0 || r.tap_required.length === 0) out.tap_required = kept;
    } else {
      console.warn('[config] model_router.policy.tap_required entries must be one of ban, manual_only, priority, demote, table, scoring, effort, zai_workers, peak_window; dropping the bad entries');
    }
  }

  const undoRetention = parseIntKnob(r.undo_retention_days, 'policy.undo_retention_days', 1, 90);
  if (undoRetention !== undefined) out.undo_retention_days = undoRetention;

  const compileTimeout = parseIntKnob(r.compile_timeout_minutes, 'policy.compile_timeout_minutes', 5, 180);
  if (compileTimeout !== undefined) out.compile_timeout_minutes = compileTimeout;

  if (r.compile_worker !== undefined && r.compile_worker !== null) {
    if (typeof r.compile_worker === 'string' && r.compile_worker.trim()) {
      out.compile_worker = r.compile_worker.trim();
    }
  }

  return out;
}

/**
 * Parse the optional `model_router.scoring:` block (2026-09-30,
 * routing-policy-as-prose SPEC §2.1, WP-RP1). The scored order always
 * drives the candidate chain; the block only tunes it. `min_headroom` is stored normalized: a bare
 * number `n` parses to `{ default: n }`; a mapping keeps its per-worker keys.
 */
export function parseScoringBlock(raw: unknown): import('./types.js').ModelRouterScoringConfig {
  const out: import('./types.js').ModelRouterScoringConfig = {};
  if (raw === undefined || raw === null) return out;
  if (typeof raw !== 'object' || Array.isArray(raw)) {
    console.warn('[config] model_router.scoring must be a mapping; dropping it');
    return out;
  }
  const r = raw as Record<string, unknown>;
  const TIERS = ['quick_lookup', 'standard', 'deep_reasoning', 'rich_toolchain'];

  if (r.weights !== undefined && r.weights !== null) {
    if (typeof r.weights === 'object' && !Array.isArray(r.weights)) {
      const weights: NonNullable<import('./types.js').ModelRouterScoringConfig['weights']> = {};
      for (const key of ['fit', 'p', 'headroom', 'rank'] as const) {
        const v = parseUnitNumber((r.weights as Record<string, unknown>)[key], `weights.${key}`);
        if (v !== undefined) weights[key] = v;
      }
      if (Object.keys(weights).length > 0) out.weights = weights;
    }
  }

  if (r.min_headroom !== undefined && r.min_headroom !== null) {
    if (typeof r.min_headroom === 'object' && !Array.isArray(r.min_headroom)) {
      const mh: Record<string, number> = {};
      for (const [k, v] of Object.entries(r.min_headroom as Record<string, unknown>)) {
        const n = parseUnitNumber(v, `min_headroom.${k}`);
        if (n !== undefined) mh[k] = n;
      }
      if (Object.keys(mh).length > 0) out.min_headroom = mh;
      // An all-invalid mapping drops the whole sub-object — every worker then
      // takes the default headroom at use time (the placement/effort_ratchet
      // idiom: an empty sub-block is never defaulted in).
    } else {
      const n = parseUnitNumber(r.min_headroom, 'min_headroom');
      if (n !== undefined) out.min_headroom = { default: n };
    }
  }

  const unknownHeadroom = parseUnitNumber(r.unknown_headroom, 'unknown_headroom');
  if (unknownHeadroom !== undefined) out.unknown_headroom = unknownHeadroom;

  if (r.prefer !== undefined && r.prefer !== null) {
    const warn = () => console.warn('[config] model_router.scoring.prefer entries need a worker name (tiers and bias optional); dropping the bad entries');
    if (Array.isArray(r.prefer)) {
      const kept: NonNullable<import('./types.js').ModelRouterScoringConfig['prefer']> = [];
      for (const entry of r.prefer) {
        const e = entry as { worker?: unknown; tiers?: unknown; bias?: unknown } | null;
        if (e === null || typeof e !== 'object' || typeof e.worker !== 'string' || !e.worker.trim()) continue;
        const typed: { worker: string; tiers?: import('./types.js').CapabilityTier[]; bias?: number } = { worker: e.worker.trim() };
        if (e.tiers !== undefined && e.tiers !== null) {
          if (Array.isArray(e.tiers) && e.tiers.every(t => TIERS.includes(t as string))) {
            typed.tiers = e.tiers as import('./types.js').CapabilityTier[];
          } else {
            continue;
          }
        }
        if (e.bias !== undefined && e.bias !== null) {
          const n = Number(e.bias);
          if (Number.isFinite(n)) {
            typed.bias = n;
          } else {
            continue;
          }
        }
        kept.push(typed);
      }
      if (kept.length !== r.prefer.length) warn();
      if (kept.length > 0) out.prefer = kept;
    } else {
      warn();
    }
  }

  return out;
}

/**
 * Parse the optional `model_router.profiles:` block (2026-09-30,
 * routing-policy-as-prose SPEC §2.1, WP-RP1; `research_every_days` added
 * 2026-10-18 — the daily-cadence interval gate). The knobs tune ONLY the LLM
 * research job's cadence; recalibration always runs.
 */
export function parseProfilesBlock(raw: unknown): import('./types.js').ModelRouterProfilesConfig {
  const out: import('./types.js').ModelRouterProfilesConfig = {};
  if (raw === undefined || raw === null) return out;
  if (typeof raw !== 'object' || Array.isArray(raw)) {
    console.warn('[config] model_router.profiles must be a mapping; dropping it');
    return out;
  }
  const r = raw as Record<string, unknown>;

  const researchWeekday = parseIntKnob(r.research_weekday, 'profiles.research_weekday', 0, 6);
  if (researchWeekday !== undefined) out.research_weekday = researchWeekday;

  const researchEveryDays = parseIntKnob(r.research_every_days, 'profiles.research_every_days', 1, 365);
  if (researchEveryDays !== undefined) out.research_every_days = researchEveryDays;

  const maxAgeDays = parseIntKnob(r.max_age_days, 'profiles.max_age_days', 1, 365);
  if (maxAgeDays !== undefined) out.max_age_days = maxAgeDays;

  const minSamples = parseIntKnob(r.min_samples, 'profiles.min_samples', 1, 10000);
  if (minSamples !== undefined) out.min_samples = minSamples;

  const windowDays = parseIntKnob(r.window_days, 'profiles.window_days', 1, 90);
  if (windowDays !== undefined) out.window_days = windowDays;

  return out;
}

/**
 * Render one raw offending value as a flat string (warning display AND the
 * coercion of a non-string entry — `String()` semantics throughout).
 *
 * MUST never throw: the offender can be a recursive YAML anchor (e.g.
 * `auth_patterns: &a [*a]`) parsed into a circular structure, and
 * `JSON.stringify` on that throws TypeError — which used to take the WHOLE
 * config load down (2026-11-05 verifier follow-up to 6b4e9e1). String() is
 * circular-safe in V8 (cyclic members render as empty); the try/catch is the
 * last-resort fallback so neither the coercion nor the warning can fail a
 * load. Flat strings also keep JSON.stringify in the warning safe (no bigint,
 * no cycles left to walk).
 */
function renderCoercionOffender(value: unknown): string {
  try {
    return String(value);
  } catch {
    return '[unrenderable]';
  }
}

/**
 * Coerce a worker's pattern list (`rate_limit_patterns` / `auth_patterns`) to
 * strings at the loader.
 *
 * YAML parses an unquoted `- 401` as the NUMBER 401, and the pattern matchers
 * in workers.ts call `pattern.toLowerCase()` on every entry — so one numeric
 * entry crashed every dispatch for that worker (2026-11-05 incident). Doing
 * the coercion here closes the class for every caller at once.
 *
 * Absent/null or non-array input → undefined (a non-array present value warns).
 * Entries keep their order; strings pass through, everything else except
 * null/undefined becomes String(entry), and null/undefined entries are
 * dropped. Any coercion or drop produces exactly one warning listing the raw
 * offending entries, each rendered flat (circular-safe — see
 * renderCoercionOffender).
 */
function coercePatternList(
  value: unknown,
  workerName: string,
  field: 'rate_limit_patterns' | 'auth_patterns',
): string[] | undefined {
  if (value === undefined || value === null) return undefined;
  if (!Array.isArray(value)) {
    console.warn(`[config] worker '${workerName}': '${field}' must be an array of strings; ignoring`);
    return undefined;
  }

  const coerced: string[] = [];
  const offenders: unknown[] = [];
  for (const entry of value) {
    if (entry === undefined || entry === null) {
      offenders.push(entry);
      continue;
    }
    if (typeof entry === 'string') {
      coerced.push(entry);
      continue;
    }
    offenders.push(entry);
    coerced.push(renderCoercionOffender(entry));
  }

  if (offenders.length > 0) {
    // Flat strings only — JSON.stringify of a circular offender would throw
    // and fail the whole load (recursive YAML anchor, 2026-11-05 follow-up).
    const raw = JSON.stringify(offenders.map(renderCoercionOffender));
    console.warn(
      `[config] worker '${workerName}': '${field}' had non-string entries (coerced to strings, null/undefined dropped): ${raw}`,
    );
  }
  return coerced;
}

/**
 * Scalar sibling of coercePatternList for `state_pattern` — same toLowerCase
 * class: `state-monitor.ts` calls `pattern.toLowerCase()` on it at state-sniff
 * time, so `state_pattern: 401` crashed the same way when passed through raw.
 * Absent/null → undefined (no warning); a non-string scalar (number, bigint,
 * boolean) or object/array → String(value) with exactly one warning naming the
 * worker and field. Shares renderCoercionOffender — one mechanism, no
 * parallel implementation.
 */
function coercePatternScalar(
  value: unknown,
  workerName: string,
  field: 'state_pattern',
): string | undefined {
  if (value === undefined || value === null) return undefined;
  if (typeof value === 'string') return value;
  const rendered = renderCoercionOffender(value);
  console.warn(
    `[config] worker '${workerName}': '${field}' was not a string (coerced to string): ${JSON.stringify(rendered)}`,
  );
  return rendered;
}

const QUOTA_SOURCES = ['zai', 'claude-oauth', 'agy-usage', 'devin-usage', 'codex-stream', 'codex-app-server', 'estimate', 'none'];
const QUOTA_PLAN_UNITS = ['dispatches', 'wall_minutes', 'tokens'];
const QUOTA_PLAN_WINDOW = /^(\d+)(m|h|d)$/;
const QUOTA_PLAN_RESET = /^(?:rolling|weekly:[0-6]@(?:[01]\d|2[0-3])|monthly:(?:[1-9]|1\d|2[0-8])@(?:[01]\d|2[0-3]))$/;

/**
 * Parse one worker's optional `quota:` block (2026-09-30,
 * routing-policy-as-prose SPEC §2.1, WP-RP1). Returns undefined when the block
 * is absent, not a mapping, or carries no valid `source` (W9 — the whole
 * quota drops). `poll_every_minutes` for `claude-oauth` is clamped UP to 15
 * (refute C5: the OAuth window granularity is coarser); the other sources
 * accept 5-1440 and silently drop anything else (no pinned warn).
 */
export function parseWorkerQuota(raw: unknown, workerName: string): import('./types.js').WorkerQuotaConfig | undefined {
  if (raw === undefined || raw === null) return undefined;
  const quotaWarn = () => console.warn(`[config] worker '${workerName}': quota must be a mapping with source zai, claude-oauth, agy-usage, devin-usage, codex-stream, codex-app-server, estimate or none; dropping it`);
  if (typeof raw !== 'object' || Array.isArray(raw)) {
    quotaWarn();
    return undefined;
  }
  const r = raw as Record<string, unknown>;
  if (typeof r.source !== 'string' || !QUOTA_SOURCES.includes(r.source)) {
    quotaWarn();
    return undefined;
  }
  const out: import('./types.js').WorkerQuotaConfig = { source: r.source as import('./types.js').QuotaSourceKind };

  if (r.enabled !== undefined && r.enabled !== null) {
    if (typeof r.enabled === 'boolean') out.enabled = r.enabled;
  }

  if (r.poll_every_minutes !== undefined && r.poll_every_minutes !== null) {
    const n = Number(r.poll_every_minutes);
    if (Number.isInteger(n)) {
      if (r.source === 'claude-oauth') {
        out.poll_every_minutes = Math.max(n, 15);
      } else if (n >= 5 && n <= 1440) {
        out.poll_every_minutes = n;
      }
    }
  }

  if (r.credential_env !== undefined && r.credential_env !== null) {
    if (typeof r.credential_env === 'string' && r.credential_env.trim()) out.credential_env = r.credential_env.trim();
  }

  if (r.command !== undefined && r.command !== null) {
    if (Array.isArray(r.command) && r.command.every((c: unknown) => typeof c === 'string' && c.trim())) {
      out.command = (r.command as string[]).map(c => c.trim());
    }
  }

  if (r.plan !== undefined && r.plan !== null) {
    const planWarn = () => console.warn(`[config] worker '${workerName}': quota.plan entries need window (<n>m|<n>h|<n>d), a positive limit, unit dispatches|wall_minutes|tokens and reset rolling|weekly:<0-6>@<HH>|monthly:<1-28>@<HH>; dropping the bad entries`);
    if (Array.isArray(r.plan)) {
      const kept: import('./types.js').WorkerQuotaPlanEntry[] = [];
      for (const entry of r.plan) {
        const e = entry as { window?: unknown; limit?: unknown; unit?: unknown; reset?: unknown } | null;
        const windowOk = typeof e?.window === 'string' && QUOTA_PLAN_WINDOW.test(e.window);
        const limitOk = Number.isFinite(Number(e?.limit)) && Number(e?.limit) > 0;
        const unitOk = typeof e?.unit === 'string' && QUOTA_PLAN_UNITS.includes(e.unit);
        const resetOk = typeof e?.reset === 'string' && QUOTA_PLAN_RESET.test(e.reset);
        if (!windowOk || !limitOk || !unitOk || !resetOk) continue;
        kept.push({
          window: e.window as string,
          limit: Number(e.limit),
          unit: e.unit as import('./types.js').WorkerQuotaPlanEntry['unit'],
          reset: e.reset as string,
        });
      }
      if (kept.length !== r.plan.length) planWarn();
      if (kept.length > 0) out.plan = kept;
    } else {
      planWarn();
    }
  }

  if (r.pool !== undefined && r.pool !== null) {
    if (r.pool === 'gemini' || r.pool === '3p') {
      out.pool = r.pool;
    } else {
      console.warn(`[config] worker '${workerName}': quota.pool must be 'gemini' or '3p'; dropping the field`);
    }
  }

  // `devin-usage` has no default command (quota-sources.ts pollDevinUsage):
  // the CLI's `/usage` is interactive-only, and guessing a `-p` form risks a
  // billed agent turn every poll. Without an explicit command the block is
  // dropped here (W9: the whole quota drops) instead of paging
  // quota-source-drift with a configuration error every tick.
  if (out.source === 'devin-usage' && (out.command === undefined || out.command.length === 0)) {
    console.warn(`[config] worker '${workerName}': quota source devin-usage needs a command (argv list that prints the Devin usage status line); dropping it`);
    return undefined;
  }

  return out;
}

/**
 * Parse the optional top-level `bus_delivery:` block (2026-09-26,
 * plans/2026-09-26-bus-delivery-SPEC.md §4.9). The `parseModelRouter` lenient
 * pattern: block absent ⇒ `{}`; non-mapping ⇒ warn + `{}`; `endpoint_pins`
 * non-array or non-string entries ⇒ warn + drop the bad entries. Delivery is
 * always on, so the retired `enabled` and `claude.enabled` keys (and every
 * other unknown subfield) are silently ignored. Non-loopback pins are
 * NOT refused here — refusal lives at delivery time (§4.5/§4.6 split).
 */
export function parseBusDelivery(raw: unknown): import('./types.js').BusDeliveryConfig {
  if (raw === undefined || raw === null) return {};
  if (typeof raw !== 'object' || Array.isArray(raw)) {
    console.warn("[config] ~/.pa/config.yaml: 'bus_delivery' must be a mapping; ignoring");
    return {};
  }
  const out: import('./types.js').BusDeliveryConfig = {};
  const r = raw as { opencode?: { endpoint_pins?: unknown } };

  const ocRaw = r.opencode;
  if (ocRaw !== undefined && ocRaw !== null) {
    if (typeof ocRaw === 'object' && !Array.isArray(ocRaw)) {
      const oc: NonNullable<import('./types.js').BusDeliveryConfig['opencode']> = {};
      const pins = ocRaw.endpoint_pins;
      if (pins !== undefined && pins !== null) {
        if (Array.isArray(pins)) {
          const kept = pins.filter((p: unknown) => typeof p === 'string');
          if (kept.length !== pins.length) {
            console.warn('[config] bus_delivery.opencode.endpoint_pins entries must be strings; dropping the bad entries');
          }
          if (kept.length > 0) oc.endpoint_pins = kept;
        } else {
          console.warn('[config] bus_delivery.opencode.endpoint_pins must be an array of URL strings; dropping the field');
        }
      }
      if (Object.keys(oc).length > 0) out.opencode = oc;
    } else {
      console.warn('[config] bus_delivery.opencode must be a mapping; dropping it');
    }
  }

  return out;
}

export async function loadConfig(): Promise<PaConfig> {
  const path = configPath();
  let raw: string;
  try {
    raw = await readFile(path, 'utf8');
  } catch {
    throw new Error(`Config not found at ${path}. Run 'pa init' or create it manually.`);
  }
  return parseConfigText(raw, path);
}

/**
 * Parse config.yaml TEXT into a PaConfig — the synchronous core of
 * `loadConfig` (2026-09-30 routing-policy-as-prose SPEC §4.4 Edit 3; errors
 * name `sourcePath`, not the live path).
 *
 * SYNCHRONOUS BY CONTRACT: never add an `await` inside this function or
 * `parseConfigTextCapturingWarnings`. The catchup lanes run due jobs
 * concurrently, and an async gap between the console.warn swap and its
 * restore would let another job's `[config]` warnings into the collector.
 */
export function parseConfigText(raw: string, sourcePath: string): PaConfig {
  const parsed = parseYaml(raw);
  if (!parsed?.workers || !Array.isArray(parsed.workers)) {
    throw new Error(`Invalid config: 'workers' must be an array in ${sourcePath}`);
  }

  // Validation regex for secret names: uppercase alphanumeric + underscore only
  const SECRET_NAME_PATTERN = /^[A-Z0-9_]+$/;

  const workers: WorkerConfig[] = parsed.workers.map((w: any, i: number) => {
    if (!w.name || !w.command || !w.args || !w.check) {
      throw new Error(`Worker #${i + 1} missing required fields (name, command, args, check)`);
    }

    // Validate secret_allowlist if present
    if (w.secret_allowlist !== undefined && w.secret_allowlist !== null) {
      if (!Array.isArray(w.secret_allowlist)) {
        console.warn(`[config] worker '${w.name}': 'secret_allowlist' must be an array of secret name strings; ignoring`);
        w.secret_allowlist = undefined;
      } else {
        const validNames: string[] = [];
        for (const entry of w.secret_allowlist) {
          if (entry === undefined || entry === null) continue;
          const name = String(entry).trim();
          if (!name) continue;
          if (!SECRET_NAME_PATTERN.test(name)) {
            console.warn(`[config] worker '${w.name}': secret_allowlist entry '${name}' does not match pattern [A-Z0-9_]+; ignoring`);
            continue;
          }
          if (!validNames.includes(name)) validNames.push(name);
        }
        if (validNames.length === 0) {
          console.warn(`[config] worker '${w.name}': 'secret_allowlist' has no valid entries; treating as absent`);
          w.secret_allowlist = undefined;
        } else {
          w.secret_allowlist = validNames;
        }
      }
    }

    const mapped: WorkerConfig = {
      name: w.name,
      command: w.command,
      args: Array.isArray(w.args) ? w.args : [w.args],
      check: w.check,
      rate_limit_patterns: coercePatternList(w.rate_limit_patterns, w.name, 'rate_limit_patterns') ?? [],
      auth_patterns: coercePatternList(w.auth_patterns, w.name, 'auth_patterns'),
      priority: w.priority ?? i + 1,
      state_dir: w.state_dir,
      state_pattern: coercePatternScalar(w.state_pattern, w.name, 'state_pattern'),
      input_mode: w.input_mode || 'arg',
      output_format: w.output_format,
      ...(w.stream_dialect === 'agy' || w.stream_dialect === 'kilo' ? { stream_dialect: w.stream_dialect } : {}),
      check_timeout: w.check_timeout || 30,
      ...(typeof w.first_output_ms === 'number' ? { first_output_ms: w.first_output_ms } : {}),
      tunables: parseTunables(w.tunables, w.name),
      secret_allowlist: w.secret_allowlist,
      manual_only: w.manual_only === true ? true : undefined,
    };
    // Quota (routing-policy-as-prose SPEC §4.4 Edit 2): parsed per worker;
    // omitted entirely when absent/invalid — never defaulted in here.
    const quota = parseWorkerQuota(w.quota, w.name);
    if (quota !== undefined) mapped.quota = quota;
    return mapped;
  });

  workers.sort((a, b) => a.priority - b.priority);

  const evaluator: EvaluatorConfig | undefined = parsed.evaluator
    ? { worker: parsed.evaluator.worker ?? 'claude', timeout: parsed.evaluator.timeout ?? 60 }
    : undefined;

  const DEFAULT_BG: BgTasksConfig = { alert_seconds: 300, alert_repeat_seconds: 1800 };
  const rawBg = parsed.bg_tasks;
  let bg_tasks: BgTasksConfig = { ...DEFAULT_BG };
  if (rawBg) {
    const as = Number(rawBg.alert_seconds);
    const ars = Number(rawBg.alert_repeat_seconds);
    if (!Number.isInteger(as) || as < 60) {
      console.warn(`[config] bg_tasks.alert_seconds must be an integer >= 60; using default ${DEFAULT_BG.alert_seconds}`);
    } else {
      bg_tasks.alert_seconds = as;
    }
    if (!Number.isInteger(ars) || ars < bg_tasks.alert_seconds) {
      console.warn(`[config] bg_tasks.alert_repeat_seconds must be an integer >= alert_seconds; using default ${DEFAULT_BG.alert_repeat_seconds}`);
    } else {
      bg_tasks.alert_repeat_seconds = ars;
    }
  }

    const config = {
      workers,
      evaluator,
      topic_defaults: parsed.topic_defaults,
      bg_tasks,
      concurrency_limit: Number.isInteger(parsed.concurrency_limit) ? parsed.concurrency_limit : undefined,
      maintenance: parseMaintenance(parsed.maintenance),
      transcription: parseTranscription(parsed.transcription),
      usage: parseUsage(parsed.usage),
      cost_tier: parseCostTier(parsed.cost_tier),
      idle: parseIdle(parsed.idle),
      model_router: parseModelRouter(parsed.model_router),
      bus_delivery: parseBusDelivery(parsed.bus_delivery),
      git_workflow: parseGitWorkflow(parsed.git_workflow),
      quota_aware_failover: typeof parsed.quota_aware_failover === 'boolean' ? parsed.quota_aware_failover : false,
      worker_pin: typeof parsed.worker_pin === 'string' ? parsed.worker_pin.trim() : undefined,
      browser: parseBrowser(parsed.browser),
      voice_inbox: parseVoiceInbox(parsed.voice_inbox),
      channels: parseChannels(parsed.channels),
      topics: parseTopics(parsed.topics),
      self_improver: parseSelfImprover(parsed.self_improver),
    };
    setBuiltinZonesOpen(config.self_improver?.systemic?.openBuiltinZones === true);
    return config;
  }

/**
 * `parseConfigText` with every `[config] …` warn line CAPTURED instead of
 * printed (2026-09-30 routing-policy-as-prose SPEC §4.4 Edit 3) — the seam the
 * compile/decide pipeline asserts against. `console.warn` is swapped for a
 * collector for the duration of the call and restored in `finally`.
 *
 * SYNCHRONOUS BY CONTRACT: never add an `await` inside. The catchup lanes run
 * due jobs concurrently, and an async gap would let another job's warnings
 * into the collector. Keys the parser does not read are ignored without a warn.
 */
export function parseConfigTextCapturingWarnings(raw: string, sourcePath: string): { config: PaConfig; warnings: string[] } {
  const warnings: string[] = [];
  const originalWarn = console.warn;
  console.warn = ((...args: unknown[]) => { warnings.push(args.map(String).join(' ')); }) as typeof console.warn;
  try {
    return { config: parseConfigText(raw, sourcePath), warnings };
  } finally {
    console.warn = originalWarn;
  }
}

export async function saveTopicDefault(topicKey: string, worker: string | undefined): Promise<void> {
  const path = configPath();
  let raw = await readFile(path, 'utf8');

  const escapedKey = topicKey.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const existingLineRegex = new RegExp(`^([ \\t]+${escapedKey}:[ \\t+])\\S+`, 'm');

  if (worker === undefined) {
    raw = raw.replace(new RegExp(`^[ \\t]+${escapedKey}:[ \\t]+\\S+\\r?\\n`, 'm'), '');
  } else if (existingLineRegex.test(raw)) {
    raw = raw.replace(existingLineRegex, `$1${worker}`);
  } else if (/^topic_defaults:/m.test(raw)) {
    raw = raw.replace(/^(topic_defaults:[ \t]*\r?\n)/m, `$1  ${topicKey}: ${worker}\n`);
  } else {
    raw += `\ntopic_defaults:\n  ${topicKey}: ${worker}\n`;
  }

  await writeFile(path, raw, 'utf8');
}
