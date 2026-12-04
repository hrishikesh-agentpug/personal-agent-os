import type { RateLimitParseResult } from './rate-limits.js';
import { DEFAULT_COOLDOWN_MINUTES } from './rate-limits.js';
import { formatIST } from './ist.js';
import { computeHeadroom, type QuotaStateFile, type QuotaWindow } from './lib/model-router/quota-headroom.js';

export interface CodexRateLimitTelemetry {
  usedPercent: number;
  windowMinutes: number;
  resetsAt: number; // unix seconds
}

/**
 * Parse a codex stream-json NDJSON buffer and return the LAST `token_count`
 * event's `rate_limits.primary` telemetry (or null if absent / malformed).
 */
export function extractCodexRateLimitTelemetry(streamJsonBuffer: string): CodexRateLimitTelemetry | null {
  if (!streamJsonBuffer) return null;
  const lines = streamJsonBuffer.split('\n');
  let last: CodexRateLimitTelemetry | null = null;
  for (const line of lines) {
    if (!line.trim()) continue;
    try {
      const ev = JSON.parse(line);
      if (ev?.type === 'event_msg'
          && ev?.payload?.type === 'token_count'
          && ev?.payload?.rate_limits?.primary) {
        const p = ev.payload.rate_limits.primary;
        if (typeof p.used_percent === 'number'
            && typeof p.window_minutes === 'number'
            && typeof p.resets_at === 'number') {
          last = {
            usedPercent: p.used_percent,
            windowMinutes: p.window_minutes,
            resetsAt: p.resets_at,
          };
        }
      }
    } catch {
      // malformed line — skip
    }
  }
  return last;
}

/** One window of a codex rate-limit bucket, in the STREAM dialect's own units
 *  (`resetsAt` is unix SECONDS, like `CodexRateLimitTelemetry.resetsAt`). */
export interface CodexRateLimitWindow {
  label: string;
  usedPercent: number;
  windowMinutes: number;
  resetsAt: number;
}

/**
 * Every window in one `token_count` event's `rate_limits` object (refute
 * C2/C8): any key whose value carries numeric `used_percent`, `window_minutes`
 * and `resets_at`. Classify by `window_minutes`, never by slot name — the key
 * is only a label, because codex emits differently-named buckets
 * (`primary`/`secondary` one build, `codex`/`codex_other` another) and a
 * name-keyed classifier silently drops whichever bucket it did not expect.
 *
 * Reads the STREAM snake_case dialect only. The app-server's camelCase
 * (`usedPercent`/`windowDurationMins`/`resetsAt`) is a different payload and is
 * deliberately NOT accepted here — a bucket missing any of the three numbers is
 * skipped, never guessed.
 */
export function codexWindowsFromRateLimits(rateLimits: unknown): CodexRateLimitWindow[] {
  const out: CodexRateLimitWindow[] = [];
  if (!rateLimits || typeof rateLimits !== 'object' || Array.isArray(rateLimits)) return out;
  for (const [label, value] of Object.entries(rateLimits as Record<string, unknown>)) {
    if (!value || typeof value !== 'object' || Array.isArray(value)) continue;
    const bucket = value as Record<string, unknown>;
    const { used_percent: used, window_minutes: minutes, resets_at: resets } = bucket;
    if (typeof used !== 'number' || typeof minutes !== 'number' || typeof resets !== 'number') continue;
    if (!Number.isFinite(used) || !Number.isFinite(minutes) || !Number.isFinite(resets)) continue;
    out.push({ label, usedPercent: used, windowMinutes: minutes, resetsAt: resets });
  }
  return out;
}

/**
 * §2.10 stream row: the codex stream recorder's PT7 file. `source: 'stream'`
 * and `confidence: 'measured'` — the numbers came off the wire in this very
 * dispatch, so they are recorded as measured (NOT rounded to 1 dp like the
 * `estimate` row). Headroom is `computeHeadroom`, so an already-expired window
 * drops out and no windows at all reads `'unknown'` rather than a guess.
 */
export function codexQuotaStateFromWindows(windows: CodexRateLimitWindow[], nowMs: number): QuotaStateFile {
  const mapped: QuotaWindow[] = [];
  for (const w of Array.isArray(windows) ? windows : []) {
    if (!w || typeof w !== 'object') continue;
    if (typeof w.windowMinutes !== 'number' || typeof w.usedPercent !== 'number' || typeof w.resetsAt !== 'number') continue;
    if (!Number.isFinite(w.windowMinutes) || !Number.isFinite(w.usedPercent) || !Number.isFinite(w.resetsAt)) continue;
    mapped.push({
      minutes: w.windowMinutes,
      label: typeof w.label === 'string' && w.label ? w.label : 'codex',
      usedPct: w.usedPercent,
      // Stream `resets_at` is unix seconds; the PT7 schema stores an ISO instant.
      resetsAt: new Date(w.resetsAt * 1000).toISOString(),
    });
  }
  const base: QuotaStateFile = {
    schemaVersion: 1,
    worker: 'codex',
    at: new Date(nowMs).toISOString(),
    source: 'stream',
    windows: mapped,
    headroom: 'unknown',
    confidence: 'measured',
  };
  return { ...base, headroom: computeHeadroom({ ...base, windows: mapped }, nowMs) };
}

/**
 * Rule A1 (2026-10-16, auth auto-bench): auth-refusal evidence — HTTP 401 /
 * Unauthorized / missing-bearer text. TERMINAL (no self-heal on any schedule),
 * so it outranks both telemetry and usage-limit text: a benched account's
 * stale `token_count` telemetry must never reclassify the refusal as quota.
 * Exact-pattern match only, per this family's no-loose-heuristics rule.
 */
export const CODEX_AUTH_BENCH_MINUTES = 360; // mirrors rate-limits-gemini.ts Rule A's auth-error minutes

const CODEX_AUTH_RES: RegExp[] = [
  /\b401\b/,
  /\bunauthorized\b/i,
  /\bmissing bearer\b/i,
  /\bnot logged in\b/i,
  /\bplease (?:log|sign) in\b/i,
];

/**
 * Classify auth-refusal evidence in a codex failure output. Returns null when
 * no auth pattern matches — never guesses out of unrecognized text.
 */
export function classifyCodexAuthError(stdout: string, stderr: string): RateLimitParseResult | null {
  const combined = `${stdout}\n${stderr}`;
  const indices = CODEX_AUTH_RES
    .map((re) => combined.search(re))
    .filter((i) => i >= 0);
  if (indices.length === 0) return null;
  const marker = Math.min(...indices);
  const start = Math.max(0, marker - 40);
  const end = Math.min(combined.length, marker + 200);
  const raw = combined.slice(start, end).replace(/\s+/g, ' ').trim();
  return {
    minutes: CODEX_AUTH_BENCH_MINUTES,
    classification: 'auth-error',
    source: 'codex-stderr',
    resetsAtIST: formatIST(new Date(Date.now() + CODEX_AUTH_BENCH_MINUTES * 60_000)),
    raw,
  };
}

/**
 * Reactive classifier for codex failures. Prefers proactive telemetry
 * (used_percent, resets_at) when present; falls back to stderr text scan.
 */
export function classifyCodexError(stdout: string, stderr: string): RateLimitParseResult | null {
  // Rule A1 first: an auth refusal is terminal and must not be misread as a
  // self-healing quota event off stale telemetry (see classifyCodexAuthError).
  const auth = classifyCodexAuthError(stdout, stderr);
  if (auth) return auth;

  const telemetry = extractCodexRateLimitTelemetry(stdout);
  if (telemetry && telemetry.usedPercent >= 100) {
    const nowMs = Date.now();
    const resetMs = telemetry.resetsAt * 1000;
    const rawMinutes = Math.ceil((resetMs - nowMs) / 60000);
    const minutes = Math.max(1, Math.min(telemetry.windowMinutes, rawMinutes));
    return {
      minutes,
      classification: telemetry.windowMinutes <= 60 ? 'quota-per-minute' : 'quota-daily',
      source: 'codex-telemetry',
      resetsAtIST: formatIST(new Date(resetMs)),
      raw: `used_percent=${telemetry.usedPercent} window=${telemetry.windowMinutes}m`,
    };
  }

  // Text fallback (stdout NDJSON error events are merged into stderr by worker-exec)
  const combined = `${stdout}\n${stderr}`;
  if (/hit your usage limit/i.test(combined)) {
    const m = combined.match(/hit your usage limit/i);
    const idx = m?.index ?? 0;
    const start = Math.max(0, idx - 40);
    const end = Math.min(combined.length, idx + 200);
    const raw = combined.slice(start, end).replace(/\s+/g, ' ').trim();

    // Parse "try again at <Month> <Day>, <Year> <H>:<MM> <AM|PM>" reset time.
    // ChatGPT displays reset times in the viewer's configured timezone.
    const retryMatch = combined.match(
      /try again at (\w+)\s+(\d+)(?:st|nd|rd|th),?\s+(\d{4})\s+(\d+):(\d{2})\s*(AM|PM)/i,
    );
    if (retryMatch) {
      const [, mon, day, year, hStr, minStr, ampm] = retryMatch;
      const monthNames = ['jan','feb','mar','apr','may','jun','jul','aug','sep','oct','nov','dec'];
      const monthIdx = monthNames.indexOf(mon.slice(0, 3).toLowerCase());
      let h = parseInt(hStr, 10);
      const min = parseInt(minStr, 10);
      if (ampm.toLowerCase() === 'pm' && h < 12) h += 12;
      if (ampm.toLowerCase() === 'am' && h === 12) h = 0;

      if (monthIdx >= 0) {
        // ChatGPT renders reset times in the user's system locale timezone.
        // Parsing with new Date(y, m, d, h, min) uses system local time — no hardcoded offset.
        // Cap at 45 days so a wrong clock/locale can't produce an unbounded cooldown.
        const resetDate = new Date(parseInt(year, 10), monthIdx, parseInt(day, 10), h, min, 0);
        const resetUtcMs = resetDate.getTime();
        const rawMinutes = Math.ceil((resetUtcMs - Date.now()) / 60000);
        const minutes = Math.max(1, Math.min(45 * 24 * 60, rawMinutes));
        const resetsAtIST = formatIST(resetDate);
        return {
          minutes,
          classification: 'usage-limit-session',
          source: 'codex-stderr',
          resetsAtIST,
          raw,
        };
      }
    }

    return {
      minutes: DEFAULT_COOLDOWN_MINUTES,
      classification: 'unknown',
      source: 'codex-stderr',
      raw,
    };
  }

  return null;
}
