// Provider quota pollers — the PT7 `source: 'provider-api'` writer
// (routing-policy-as-prose WP-RP6, SPEC §2.10). Pure parsers + thin fetchers:
// every external effect arrives through `QuotaFetchDeps`, so the whole surface
// runs offline under injected seams.
//
// SHAPES ARE NOT GUESSED. The z.ai unit map, `nextResetTime`'s unit, the auth
// header form and the agy field→window mapping come from the live probe at
// `plans/routing-policy-briefs/reports/RP0b-probe-REPORT.md` (2026-10-04); the
// Claude window vocabulary from
// `plans/routing-policy-briefs/reports/RP-claude-quota-endpoints-RESEARCH.md`.
// Where the probe corrects SPEC §2.10 the PROBE wins — every divergence is
// named at the line that implements it.
//
// SECRET EGRESS: the z.ai key and the Claude OAuth token leave this module in
// exactly one place each — a request header to that provider's own endpoint.
// They are never logged, never written to a file, and never interpolated into
// an `error` string. There is deliberately no logging call anywhere below.

import { spawn, type ChildProcess } from 'child_process';
import { readFile } from 'fs/promises';
import { homedir } from 'os';
import { join } from 'path';
import { loadSecrets } from '../../secrets.js';
import type { WorkerQuotaConfig } from '../../types.js';
import { computeHeadroom, type QuotaStateFile, type QuotaWindow } from './quota-headroom.js';

const HTTP_TIMEOUT_MS = 15_000;
const SPAWN_TIMEOUT_MS = 30_000;
/** agy's own boot takes ~35 s (measured 2026-10-06), so the 30 s default made every agy poll `timeout`. */
const AGY_USAGE_TIMEOUT_MS = 120_000;
/** Same budget as the devin model-list probe (cli-model-catalog PROBED_CLIS). */
const DEVIN_USAGE_TIMEOUT_MS = 90_000;

/** Default env var holding the z.ai coding-plan key (§2.1 `credential_env`). */
const DEFAULT_ZAI_CREDENTIAL_ENV = 'ZHIPU_API_KEY';

export const ZAI_QUOTA_URL = 'https://api.z.ai/api/monitor/usage/quota/limit';
export const CLAUDE_USAGE_URL = 'https://api.anthropic.com/api/oauth/usage';
/** Default agy argv (§2.1 `command`) — the shape RP0b §2.1/§2.5-B6 verified live. */
export const DEFAULT_AGY_COMMAND: readonly string[] = ['agy', '-p', '/usage', '--output-format', 'json'];

// ── z.ai window map (RP0b §1.3) ────────────────────────────────────────────
// `unit` is the ONLY key (order is not stable, `number` is not the window
// length). `label` is the value that round-trips `parseWindowMinutes`, so a z.ai
// window is directly comparable with an `estimate` window — a divergence from
// SPEC §2.10's `label = '<type>/<unit>'`, which RP0b §1.3 supersedes.
const ZAI_UNIT_MINUTES: Readonly<Record<number, number>> = { 3: 300, 6: 10_080 };
const ZAI_UNIT_LABELS: Readonly<Record<number, string>> = { 3: '5h', 6: '7d' };
// `CREDIT_LIMIT` (this account) and `TOKENS_LIMIT` (token-metered plans).
// `TIME_LIMIT` — the monthly MCP/web-tool pool — is deliberately NOT accepted:
// RP0b §1.3 fails it closed rather than guessing its unit.
const ZAI_KNOWN_TYPES: ReadonlySet<string> = new Set(['CREDIT_LIMIT', 'TOKENS_LIMIT']);

// ── Claude window map (SPEC §2.10 + research §1.1) ─────────────────────────
// Known windows only; the A/B codename windows that come and go are IGNORED
// (research §5.1: reject-on-unknown-key would fire on routine responses).
const CLAUDE_WINDOW_MINUTES: Readonly<Record<string, number>> = {
  five_hour: 300,
  seven_day: 10_080,
  seven_day_opus: 10_080,
  seven_day_sonnet: 10_080,
};
const CLAUDE_VERSION_RE = /\d+\.\d+\.\d+/;

// ── agy window map (RP0b §2.3) ─────────────────────────────────────────────
// Only `5h` and `weekly` were ever observed; a third value (`monthly`, a
// `disabled` sentinel) fails the WHOLE file closed rather than being guessed.
// Lookups go through `Object.hasOwn`, never `in`: this map is string-keyed, and
// `in` walks the prototype chain, so `'toString'` / 'constructor' / '__proto__'
// would pass an `in` guard and then be read off `Object.prototype` as a
// non-numeric `minutes`. Fail-closed has to mean fail-closed for a hostile
// payload too, not only for a plausible one.
const AGY_WINDOW_MINUTES: Readonly<Record<string, number>> = { '5h': 300, weekly: 10_080 };

function round1(n: number): number {
  return Math.round(n * 10) / 10;
}

function baseFile(nowMs: number): QuotaStateFile {
  return {
    schemaVersion: 1,
    // A pure parser has no worker name; the poller stamps it. Empty string is
    // never a real worker, and `writeQuotaState` is never called on a parser's
    // return value directly.
    worker: '',
    at: new Date(nowMs).toISOString(),
    source: 'provider-api',
    windows: [],
    headroom: 'unknown',
    confidence: 'unknown',
  };
}

/** The fail-closed shape every failure path returns: no windows, no headroom,
 *  no confidence, and an `error` drawn from the pinned vocabulary. */
function failed(nowMs: number, error: string, worker = ''): QuotaStateFile {
  return { ...baseFile(nowMs), worker, error };
}

function measured(base: QuotaStateFile, windows: QuotaWindow[], nowMs: number): QuotaStateFile {
  const file: QuotaStateFile = { ...base, windows, confidence: 'measured' };
  return { ...file, headroom: computeHeadroom(file, nowMs) };
}

/** ISO-8601 for an offset-aware string (Claude `resets_at` carries `+00:00`) or
 *  an epoch-ms integer (z.ai `nextResetTime`, RP0b §1.3). Unparseable → null (an
 *  unknown expiry, never an invented one). */
function isoOrNull(v: unknown): string | null {
  if (typeof v === 'number') {
    return Number.isFinite(v) ? new Date(v).toISOString() : null;
  }
  if (typeof v !== 'string' || v === '') return null;
  const ms = Date.parse(v);
  return Number.isNaN(ms) ? null : new Date(ms).toISOString();
}

// ── parsers ────────────────────────────────────────────────────────────────

/**
 * SPEC §2.10's `zai` row, bound to the RP0b probe shape.
 *
 *  - `data.limits[]` is keyed by `unit`, never by index; `number` is ignored.
 *  - `usedPct` = `100 × currentValue / usage` when both are usable (exact),
 *    else `percentage` (RP0b A4 — integer-rounded, the only route a
 *    percentage-only plan offers). `remaining` is NEVER read: the live API is
 *    reproducibly off by one against `usage − currentValue` (RP0b A3).
 *  - `resetsAt` = `new Date(nextResetTime).toISOString()`, NO unit conversion
 *    (RP0b §1.3: epoch MILLISECONDS — "never divide by 1000").
 *  - A limit with NO `nextResetTime` (fresh window, usage 0) is valid: it keeps
 *    its used/limit figures with `resetsAt: null`, which `computeHeadroom`
 *    treats as live (never expired).
 *  - An in-body business failure is HTTP 200, so `http-<status>` can never
 *    fire for it: `success === false` / `code !== 200` maps to
 *    `no-credential` (code 401 — the KEY, not the config) or `no-coding-plan`
 *    (RP0b A1). An absent plan is 'unknown', never 0 %.
 *  - Any unknown `type`/`unit` fails the WHOLE file closed — never a partial.
 */
export function parseZaiQuota(body: unknown, nowMs: number): QuotaStateFile {
  const base = baseFile(nowMs);
  if (!body || typeof body !== 'object' || Array.isArray(body)) return failed(nowMs, 'bad-body');
  const env = body as Record<string, unknown>;
  if (env.success === false || (typeof env.code === 'number' && env.code !== 200)) {
    return failed(nowMs, env.code === 401 ? 'no-credential' : 'no-coding-plan');
  }
  const data = env.data;
  const limits = data && typeof data === 'object' ? (data as Record<string, unknown>).limits : undefined;
  if (!Array.isArray(limits) || limits.length === 0) return failed(nowMs, 'no-quota-fields');
  const windows: QuotaWindow[] = [];
  for (const row of limits) {
    if (!row || typeof row !== 'object' || Array.isArray(row)) return failed(nowMs, 'bad-body');
    const r = row as Record<string, unknown>;
    if (typeof r.type !== 'string' || !ZAI_KNOWN_TYPES.has(r.type)) return failed(nowMs, 'unknown-type');
    const unit = r.unit;
    if (typeof unit !== 'number' || !(unit in ZAI_UNIT_MINUTES)) return failed(nowMs, 'unknown-unit');
    // A window that has not started (currentValue 0) carries NO `nextResetTime`
    // (live probe 2026-10-06) — "no reset scheduled", never expired. A PRESENT
    // but non-numeric/unparseable value still fails closed.
    let resetAt: string | null = null;
    if (r.nextResetTime !== undefined) {
      resetAt = typeof r.nextResetTime === 'number' ? isoOrNull(r.nextResetTime) : null;
      if (resetAt === null) return failed(nowMs, 'bad-body');
    }
    const usedPct = zaiUsedPct(r);
    if (usedPct === undefined) return failed(nowMs, 'bad-body');
    windows.push({ minutes: ZAI_UNIT_MINUTES[unit], label: ZAI_UNIT_LABELS[unit], usedPct, resetsAt: resetAt });
  }
  windows.sort((a, b) => a.minutes - b.minutes);
  return measured(base, windows, nowMs);
}

function zaiUsedPct(r: Record<string, unknown>): number | undefined {
  const usage = r.usage;
  const current = r.currentValue;
  if (typeof usage === 'number' && usage > 0 && typeof current === 'number' && Number.isFinite(current)) {
    return round1((100 * current) / usage);
  }
  if (typeof r.percentage === 'number' && Number.isFinite(r.percentage)) return round1(r.percentage);
  return undefined;
}

/**
 * SPEC §2.10's `claude-oauth` row.
 *
 *  - Known windows only, in the pinned order; `null` windows are skipped (a
 *    plan with no Opus bucket is normal, not an error); unknown keys ignored.
 *  - `label` = the field name; `usedPct` = `utilization` (already percent
 *    0-100); `resetsAt` parsed offset-aware.
 *  - A non-numeric `utilization` fails the whole file closed (`bad-body`);
 *    nothing known at all is `no-quota-fields`.
 */
export function parseClaudeOauthUsage(body: unknown, nowMs: number): QuotaStateFile {
  const base = baseFile(nowMs);
  if (!body || typeof body !== 'object' || Array.isArray(body)) return failed(nowMs, 'bad-body');
  const env = body as Record<string, unknown>;
  const windows: QuotaWindow[] = [];
  for (const [name, minutes] of Object.entries(CLAUDE_WINDOW_MINUTES)) {
    const raw = env[name];
    if (raw === undefined || raw === null) continue;
    if (typeof raw !== 'object' || Array.isArray(raw)) return failed(nowMs, 'bad-body');
    const w = raw as Record<string, unknown>;
    const utilization = w.utilization;
    if (typeof utilization !== 'number' || !Number.isFinite(utilization)) return failed(nowMs, 'bad-body');
    windows.push({ minutes, label: name, usedPct: round1(utilization), resetsAt: isoOrNull(w.resets_at) });
  }
  if (windows.length === 0) return failed(nowMs, 'no-quota-fields');
  return measured(base, windows, nowMs);
}

/**
 * SPEC §2.10's `agy-usage` row, bound verbatim to RP0b §2.3's mapping table.
 *
 *  - `/usage` shares its envelope with `/quota`, `/credits`, `/model`,
 *    `/effort`, `/skills`, so `command.name === 'usage'` is the guard.
 *  - `status: 'SUCCESS'` at exit 0 is NOT success: RP0b T1 shows a PAID agent
 *    turn (path-mangled slash command) looking identical apart from a
 *    non-empty `conversation_id` and `num_turns > 0`. Either ⇒ `bad-body`.
 *  - `remaining_fraction` is REMAINING ⇒ `usedPct = 100 × (1 − f)` (RP0b B3).
 *    Getting this backwards is the worst available bug here.
 *  - TWO groups × TWO buckets = FOUR windows; the group has no field of its
 *    own, so it is folded into `label` as `<group>/<window>`. That label is
 *    vendor text — `weekly` is not a `parseWindowMinutes` token and is never
 *    fed back to it (RP0b B2). The group split (RP0b B1) is resolved by the
 *    optional `pool` selector below; with no `pool`, `headroom` is the
 *    conservative `max()` over all four windows.
 *  - `description` and `response` are client-side human renderings of the
 *    machine fields and are NEVER parsed (RP0b §2.3).
 *  - Empty stdout is `spawn-failed` (the CLI produced no answer, RP0b T4), not
 *    `headroom: 0`.
 *  - Optional `pool` parameter ('gemini' | '3p') filters buckets by their `id`
 *    prefix. `gemini` keeps only `gemini-*` buckets; `3p` keeps only `3p-*`
 *    buckets. Absent keeps all four (today's behavior). If set and no bucket
 *    matches, returns fail-closed with `error: 'no-quota-fields'`.
 */
export function parseAgyUsage(stdout: string, nowMs: number, pool?: 'gemini' | '3p'): QuotaStateFile {
  const base = baseFile(nowMs);
  if (typeof stdout !== 'string' || stdout.trim() === '') return failed(nowMs, 'spawn-failed');
  let parsed: unknown;
  try {
    parsed = JSON.parse(stdout);
  } catch {
    return failed(nowMs, 'bad-body');
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return failed(nowMs, 'bad-body');
  const p = parsed as Record<string, unknown>;
  if (p.status !== 'SUCCESS') return failed(nowMs, 'spawn-failed');
  const command = p.command;
  if (!command || typeof command !== 'object' || Array.isArray(command)) return failed(nowMs, 'bad-body');
  const cmd = command as Record<string, unknown>;
  if (cmd.name !== 'usage') return failed(nowMs, 'bad-body');
  if (typeof p.conversation_id === 'string' && p.conversation_id !== '') return failed(nowMs, 'bad-body');
  if (typeof p.num_turns === 'number' && p.num_turns > 0) return failed(nowMs, 'bad-body');
  const data = cmd.data;
  const groups = data && typeof data === 'object' ? (data as Record<string, unknown>).groups : undefined;
  if (!Array.isArray(groups) || groups.length === 0) return failed(nowMs, 'no-quota-fields');
  const windows: QuotaWindow[] = [];
  for (const group of groups) {
    if (!group || typeof group !== 'object' || Array.isArray(group)) return failed(nowMs, 'bad-body');
    const g = group as Record<string, unknown>;
    const buckets = g.buckets;
    if (!Array.isArray(buckets) || buckets.length === 0) return failed(nowMs, 'no-quota-fields');
    const groupName = typeof g.name === 'string' ? g.name : '';
    for (const bucket of buckets) {
      if (!bucket || typeof bucket !== 'object' || Array.isArray(bucket)) return failed(nowMs, 'bad-body');
      const b = bucket as Record<string, unknown>;
      const w = b.window;
      if (typeof w !== 'string' || !Object.hasOwn(AGY_WINDOW_MINUTES, w)) return failed(nowMs, 'unknown-type');
      const fraction = b.remaining_fraction;
      if (typeof fraction !== 'number' || !Number.isFinite(fraction)) return failed(nowMs, 'bad-body');
      const bucketId = typeof b.id === 'string' ? b.id : '';
      if (pool === 'gemini' && !bucketId.startsWith('gemini-')) continue;
      if (pool === '3p' && !bucketId.startsWith('3p-')) continue;
      // Stamp the pool so a merged worker's one file can carry both pools
      // (agy: gemini + claude/gpt "3p", 2026-10-26). A filtered parse stamps
      // the filter; an unfiltered one derives it from the bucket id and leaves
      // an unrecognized prefix unstamped (= single-pool semantics).
      const windowPool: 'gemini' | '3p' | undefined = pool !== undefined
        ? pool
        : bucketId.startsWith('gemini-') ? 'gemini'
          : bucketId.startsWith('3p-') ? '3p'
            : undefined;
      windows.push({
        minutes: AGY_WINDOW_MINUTES[w],
        label: `${groupName}/${w}`,
        usedPct: round1(100 * (1 - fraction)),
        resetsAt: isoOrNull(b.reset_time),
        ...(windowPool === undefined ? {} : { pool: windowPool }),
      });
    }
  }
  if (windows.length === 0) return failed(nowMs, 'no-quota-fields');
  return measured(base, windows, nowMs);
}

// ── devin usage status line ────────────────────────────────────────────────
// The ONE shape bound here is the real capture in
// `fixtures/devin-usage/recorded-usage.txt` (Devin CLI v3000.11.228,
// 2026-11-15): the status line the CLI renders on session start,
//     `Pro · 91% remaining (resets in 15h 57m)`
// — plan name, U+00B7 separator, percent REMAINING, time until reset. The
// in-session `/usage` breakdown (daily/weekly limits, per-model-effort
// costs) is interactive-only and has no capture, so no grammar for it is
// guessed: extend this parser when a capture exists.

/** One status line. `remaining` is the only observed wording — a `used`
 *  phrasing would invert the number, so it is NOT accepted on a guess. */
const DEVIN_STATUS_RE = /^\s*([^\s·][^·]*?)\s+·\s+(\d+(?:\.\d+)?)%\s+remaining\s+\(resets in ([^)]*)\)\s*$/i;
/** `15h 57m`, `3d 4h`, `45m`, `30s` — unit letters only (the observed form). */
const DEVIN_DURATION_TOKEN_RE = /(\d+)\s*([dhms])(?![a-z])/gi;
const DEVIN_DURATION_FULL_RE = /^\s*(?:\d+\s*[dhms](?![a-z])[\s,]*)+$/i;
const DEVIN_UNIT_MS: Readonly<Record<string, number>> = { d: 86_400_000, h: 3_600_000, m: 60_000, s: 1_000 };

/** CSI / OSC escape sequences — the CLI renders a TUI, and a wrapper that
 *  tees it keeps the colour codes around the plain text. */
const ANSI_RE = /\u001b\[[0-9;?]*[ -/]*[@-~]|\u001b\][^\u0007\u001b]*(?:\u0007|\u001b\\)/g;

function devinDurationMs(text: string): number | null {
  if (!DEVIN_DURATION_FULL_RE.test(text)) return null;
  let total = 0;
  for (const m of text.matchAll(DEVIN_DURATION_TOKEN_RE)) {
    total += Number(m[1]) * DEVIN_UNIT_MS[m[2].toLowerCase()];
  }
  return Number.isFinite(total) ? total : null;
}

/**
 * Parse whatever the configured devin usage command printed.
 *
 *  - Every line matching the status grammar is a window; other lines (the
 *    `model:` / `version:` lines, banners, fixture comments) are ignored.
 *    One window per label — the LAST render of a label wins (the newest).
 *  - `usedPct = 100 − remaining` (the CLI states REMAINING — the agy B3 trap).
 *    A remaining figure above 100 fails the whole file closed (`bad-body`).
 *  - `resetsAt = now + duration`. An unreadable duration keeps the reading
 *    with `resetsAt: null` rather than inventing an expiry.
 *  - `minutes: 0`: the line states when the window resets, never how long it
 *    is (QuotaWindow.minutes). `label` = the plan name, verbatim.
 *  - `scope: 'paid'`: devin's Free-tier models answered while the plan quota
 *    was spent (live probe 2026-11-07, rate-limits-devin.ts
 *    isDevinPaidModelRefusal), so the window meters paid models only.
 *  - Empty stdout is `spawn-failed`; no status line at all is
 *    `no-quota-fields` — never `headroom: 0`.
 */
export function parseDevinUsage(stdout: string, nowMs: number): QuotaStateFile {
  const base = baseFile(nowMs);
  if (typeof stdout !== 'string' || stdout.trim() === '') return failed(nowMs, 'spawn-failed');
  const byLabel = new Map<string, QuotaWindow>();
  for (const rawLine of stdout.replace(ANSI_RE, '').split(/\r\n|\r|\n/)) {
    const m = DEVIN_STATUS_RE.exec(rawLine);
    if (!m) continue;
    const label = m[1].trim();
    const remaining = Number(m[2]);
    if (!Number.isFinite(remaining) || remaining < 0 || remaining > 100) return failed(nowMs, 'bad-body');
    const inMs = devinDurationMs(m[3]);
    byLabel.delete(label); // re-insert so file order follows the newest render
    byLabel.set(label, {
      minutes: 0,
      label,
      usedPct: round1(100 - remaining),
      resetsAt: inMs === null ? null : new Date(nowMs + inMs).toISOString(),
      scope: 'paid',
    });
  }
  if (byLabel.size === 0) return failed(nowMs, 'no-quota-fields');
  return measured(base, [...byLabel.values()], nowMs);
}

// ── injectable effects ─────────────────────────────────────────────────────

export interface QuotaFetchDeps {
  fetchFn?: typeof fetch;
  env?: NodeJS.ProcessEnv;
  readSecretsFn?: () => Promise<Record<string, string>>;
  readFileFn?: (p: string) => Promise<string>;
  spawnFn?: typeof spawn;
  homeDir?: () => string;
  versionFn?: () => Promise<string | undefined>;
  nowFn?: () => number;
}

type FetchOutcome = { ok: true; body: unknown } | { ok: false; error: string };

/**
 * One GET with a 15 s `AbortController` budget. The credential travels in the
 * supplied header and nowhere else — it is never put in the URL, never
 * returned, never stored.
 *
 * A throw (abort OR any transport failure — DNS, TLS, socket) means no
 * response reached us, so it maps to `timeout`: the pinned vocabulary has no
 * separate network token, and both cases produce the same honest outcome for
 * the router (no windows, `headroom: 'unknown'`).
 */
async function fetchJson(url: string, headers: Record<string, string>, deps: QuotaFetchDeps): Promise<FetchOutcome> {
  const doFetch = deps.fetchFn ?? fetch;
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), HTTP_TIMEOUT_MS);
  let res: Response;
  try {
    res = await doFetch(url, { method: 'GET', headers, signal: controller.signal });
  } catch {
    return { ok: false, error: 'timeout' };
  } finally {
    clearTimeout(timer);
  }
  if (!res || typeof res.status !== 'number') return { ok: false, error: 'bad-body' };
  if (res.status < 200 || res.status > 299) return { ok: false, error: `http-${res.status}` };
  let text = '';
  try {
    text = await res.text();
  } catch {
    return { ok: false, error: 'timeout' };
  }
  try {
    return { ok: true, body: JSON.parse(text) };
  } catch {
    return { ok: false, error: 'bad-body' };
  }
}

/** §2.10 precedence: `process.env[<name>]`, then `secrets.env`. A falsy or
 *  absent value at either step is "no credential", never a sent blank header. */
async function resolveCredential(name: string, deps: QuotaFetchDeps): Promise<string> {
  const env = deps.env ?? process.env;
  const fromEnv = env[name];
  if (typeof fromEnv === 'string' && fromEnv !== '') return fromEnv;
  const read = deps.readSecretsFn ?? (() => loadSecrets());
  let secrets: Record<string, string> = {};
  try {
    secrets = (await read()) ?? {};
  } catch {
    secrets = {};
  }
  const fromSecrets = secrets[name];
  return typeof fromSecrets === 'string' ? fromSecrets : '';
}

/** The stored Claude Code sign-in record; only its oauth token is read. */
interface ClaudeCredentialsFile {
  claudeAiOauth?: Record<string, unknown>;
}

/** READ ONLY. The credentials file is never refreshed and never written — the
 *  mtime is untouched by a poll. An empty stored token is "no credential"
 *  (this install's file carries one as of 2026-10-02). */
async function resolveClaudeToken(deps: QuotaFetchDeps): Promise<string> {
  const env = deps.env ?? process.env;
  const fromEnv = env.CLAUDE_CODE_OAUTH_TOKEN;
  if (typeof fromEnv === 'string' && fromEnv !== '') return fromEnv;
  const read = deps.readFileFn ?? ((p: string) => readFile(p, 'utf8'));
  const home = deps.homeDir ?? homedir;
  try {
    const raw = await read(join(home(), '.claude', '.credentials.json'));
    const oauth = (JSON.parse(raw) as ClaudeCredentialsFile | null)?.claudeAiOauth;
    const token = oauth?.accessToken;
    return typeof token === 'string' ? token : '';
  } catch {
    return '';
  }
}

/** `claude-code/<version>` is LOAD-BEARING for this endpoint (research §1.1:
 *  without it the request lands in a persistently-429 bucket), so an
 *  unresolvable version is `no-version` rather than a UA-less request. Cached
 *  per process, per check command — the version cannot change under a run. */
const versionCache = new Map<string, string>();

async function resolveClaudeVersion(checkCommand: string, deps: QuotaFetchDeps): Promise<string | undefined> {
  if (deps.versionFn) return deps.versionFn();
  const cmd = (checkCommand ?? '').trim();
  if (cmd === '') return undefined;
  const cached = versionCache.get(cmd);
  if (cached) return cached;
  const run = await captureSpawn(cmd.split(/\s+/), deps.spawnFn ?? spawn, SPAWN_TIMEOUT_MS);
  if (!run.ok || run.code !== 0) return undefined;
  const match = CLAUDE_VERSION_RE.exec(run.stdout);
  if (!match) return undefined;
  versionCache.set(cmd, match[0]);
  return match[0];
}

type SpawnOutcome = { ok: true; code: number | null; stdout: string } | { ok: false; error: 'timeout' | 'spawn-failed' };

/** One child process, 30 s budget, `windowsHide: true`, no stdin, no shell.
 *  On timeout the child is killed by its OWN CAPTURED PID — never by image
 *  name. No stderr text ever reaches the caller, so a child that echoes the
 *  command line cannot leak the argv into a file or an error string. */
function captureSpawn(argv: string[], spawnFn: typeof spawn, timeoutMs: number): Promise<SpawnOutcome> {
  return new Promise<SpawnOutcome>((resolve) => {
    let child: ChildProcess;
    try {
      child = spawnFn(argv[0], argv.slice(1), {
        windowsHide: true,
        stdio: ['ignore', 'pipe', 'pipe'],
        shell: false,
      });
    } catch {
      resolve({ ok: false, error: 'spawn-failed' });
      return;
    }
    let stdout = '';
    let settled = false;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const finish = (outcome: SpawnOutcome): void => {
      if (settled) return;
      settled = true;
      if (timer) clearTimeout(timer);
      resolve(outcome);
    };
    timer = setTimeout(() => {
      const pid = child.pid;
      if (typeof pid === 'number' && pid > 0) {
        try {
          process.kill(pid, 'SIGKILL');
        } catch {
          // already gone — the timeout verdict stands either way
        }
      }
      finish({ ok: false, error: 'timeout' });
    }, timeoutMs);
    child.stdout?.setEncoding('utf8');
    child.stdout?.on('data', (chunk: string) => {
      stdout += chunk;
    });
    child.stderr?.resume();
    child.on('error', () => finish({ ok: false, error: 'spawn-failed' }));
    child.on('close', (code) => finish({ ok: true, code, stdout }));
  });
}

// ── pollers ────────────────────────────────────────────────────────────────

/**
 * `GET https://api.z.ai/api/monitor/usage/quota/limit`.
 *
 * Header form is the RP0b-probed one: `Authorization: Bearer <key>` (probe row
 * A ≡ D — the bare key is byte-identical; the RFC-shaped form is what survives
 * a tightening) plus `Accept-Language: en-US,en` (cosmetic per probe row E, kept
 * because it pins `msg` to English) and `Accept: application/json`.
 * `/model-usage` and `/tool-usage` are 0-byte dead ends (RP0b §1.1) — there is
 * no second parser for them.
 */
export async function pollZai(worker: string, q: WorkerQuotaConfig, deps: QuotaFetchDeps = {}): Promise<QuotaStateFile> {
  const nowMs = (deps.nowFn ?? Date.now)();
  const envName = typeof q.credential_env === 'string' && q.credential_env !== '' ? q.credential_env : DEFAULT_ZAI_CREDENTIAL_ENV;
  const key = await resolveCredential(envName, deps);
  if (key === '') return failed(nowMs, 'no-credential', worker);
  const res = await fetchJson(
    ZAI_QUOTA_URL,
    { Authorization: `Bearer ${key}`, Accept: 'application/json', 'Accept-Language': 'en-US,en' },
    deps,
  );
  if (!res.ok) return failed(nowMs, res.error, worker);
  return { ...parseZaiQuota(res.body, nowMs), worker };
}

/**
 * `GET https://api.anthropic.com/api/oauth/usage` with the Claude Code UA
 * (`claude-code/<version>`), the `oauth-2025-04-20` beta header and the
 * sign-in token. Token order: `CLAUDE_CODE_OAUTH_TOKEN`, else the credentials
 * file's stored sign-in token (READ only). A 429 is `http-429` and carries no
 * usable `retry-after` (research §1.1) — nothing is parsed from it.
 */
export async function pollClaudeOauth(
  worker: string,
  q: WorkerQuotaConfig,
  checkCommand: string,
  deps: QuotaFetchDeps = {},
): Promise<QuotaStateFile> {
  // `q` is accepted for signature symmetry with the other two pollers and is
  // not read: the claude-oauth source has no per-worker knob of its own (its
  // only knob, `poll_every_minutes`, is consumed by the quota-poll job).
  const nowMs = (deps.nowFn ?? Date.now)();
  const token = await resolveClaudeToken(deps);
  if (token === '') return failed(nowMs, 'no-credential', worker);
  const version = await resolveClaudeVersion(checkCommand, deps);
  if (!version) return failed(nowMs, 'no-version', worker);
  const res = await fetchJson(
    CLAUDE_USAGE_URL,
    {
      Authorization: `Bearer ${token}`,
      'anthropic-beta': 'oauth-2025-04-20',
      'User-Agent': `claude-code/${version}`,
      'Content-Type': 'application/json',
    },
    deps,
  );
  if (!res.ok) return failed(nowMs, res.error, worker);
  return { ...parseClaudeOauthUsage(res.body, nowMs), worker };
}

/**
 * Spawn the configured agy command (default `agy -p /usage --output-format
 * json`, RP0b §2.1) without a shell — which is also what keeps the MSYS path
 * mangling of T1 from ever reaching us: `/usage` arrives intact. `stream-json`
 * is deliberately NOT used (two NDJSON lines where `json` is one object).
 */
export async function pollAgyUsage(worker: string, q: WorkerQuotaConfig, deps: QuotaFetchDeps = {}): Promise<QuotaStateFile> {
  const nowMs = (deps.nowFn ?? Date.now)();
  const configured = Array.isArray(q.command) ? q.command.filter((a): a is string => typeof a === 'string' && a !== '') : [];
  const argv = configured.length > 0 ? configured : [...DEFAULT_AGY_COMMAND];
  const run = await captureSpawn(argv, deps.spawnFn ?? spawn, AGY_USAGE_TIMEOUT_MS);
  if (!run.ok) return failed(nowMs, run.error, worker);
  if (run.code !== 0) return failed(nowMs, 'spawn-failed', worker);
  const pool = q.pool === 'gemini' || q.pool === '3p' ? q.pool : undefined;
  return { ...parseAgyUsage(run.stdout, nowMs, pool), worker };
}

/**
 * Spawn the operator-configured `quota.command` (no shell, 90 s budget — the
 * same budget as the devin model-list probe) and parse the Devin usage status
 * line it prints (`parseDevinUsage`).
 *
 * There is deliberately NO default command. The Devin CLI shows `/usage` and
 * the status line inside an interactive session; no non-interactive form has
 * been verified, and a guessed `devin -p /usage` may be read as a PROMPT — a
 * billed agent turn every poll (the agy RP0b T1 failure class, where a
 * path-mangled slash command ran a paid turn at exit 0). The config parser
 * drops a `devin-usage` block without a command; this guard is the same rule
 * for a caller that bypasses it.
 */
export async function pollDevinUsage(worker: string, q: WorkerQuotaConfig, deps: QuotaFetchDeps = {}): Promise<QuotaStateFile> {
  const nowMs = (deps.nowFn ?? Date.now)();
  const argv = Array.isArray(q.command) ? q.command.filter((a): a is string => typeof a === 'string' && a !== '') : [];
  if (argv.length === 0) return failed(nowMs, 'no-command', worker);
  const run = await captureSpawn(argv, deps.spawnFn ?? spawn, DEVIN_USAGE_TIMEOUT_MS);
  if (!run.ok) return failed(nowMs, run.error, worker);
  if (run.code !== 0) return failed(nowMs, 'spawn-failed', worker);
  return { ...parseDevinUsage(run.stdout, nowMs), worker };
}
