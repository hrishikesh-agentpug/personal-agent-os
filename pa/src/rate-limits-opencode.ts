import type { RateLimitParseResult } from './rate-limits.js';
import { DEFAULT_COOLDOWN_MINUTES } from './rate-limits.js';

function sliceSnippet(text: string, idx: number, len = 200): string {
  const start = Math.max(0, idx - 40);
  const end = Math.min(text.length, idx + len);
  return text.slice(start, end).replace(/\s+/g, ' ').trim();
}

/**
 * Free-tier exhaustion cooldown. OpenCode's Console (Zen) enforces the free
 * allowance PER ACCOUNT / WORKSPACE / NETWORK — every `-free` model shares it,
 * so switching models cannot bypass it (verified 2026-10-24: beam-free,
 * deepseek-v4.1-flash-free and nemotron-3.5-lightning-free all returned the
 * same `FreeUsageLimitError` within minutes). The reset window is not exposed
 * by the CLI or API, so this is a bounded re-probe cadence rather than a
 * claimed reset: long enough to stop hammering, short enough that the worker
 * comes back on its own when the allowance returns.
 */
const FREE_TIER_COOLDOWN_MINUTES = 2 * 60;

/**
 * Bench window for an opencode provider auth / billing / permission refusal
 * (typed `provider.auth`, e.g. Google 403 BILLING_DISABLED, 2026-12-08). It
 * benches only the refused MODEL (`modelOnly`), never the helper.
 */
export const OPENCODE_PROVIDER_AUTH_BENCH_MINUTES = 24 * 60;

/**
 * Classify opencode's free-tier / rate-limit errors. opencode 2 emits a typed
 * `provider.free-limit` event on STDOUT (with `retryAfterMs`) and exits; worker
 * exec surfaces that message into the result's error text, which is what this
 * parser sees. Older builds logged to their own file with no stderr output, so
 * the phrase-only fallback still applies.
 */
export function classifyOpencodeError(stderr: string): RateLimitParseResult | null {
  if (!stderr) return null;

  // Provider auth / billing refusal: terminal for that model, says nothing about
  // the other models behind the same helper.
  const authIdxs = [
    stderr.indexOf('"type":"provider.auth"'),
    stderr.indexOf('BILLING_DISABLED'),
    stderr.includes('PERMISSION_DENIED') && stderr.includes('403') ? stderr.indexOf('PERMISSION_DENIED') : -1,
  ].filter((i) => i >= 0);
  if (authIdxs.length > 0) {
    return {
      minutes: OPENCODE_PROVIDER_AUTH_BENCH_MINUTES,
      classification: 'auth-error',
      source: 'opencode-text',
      raw: sliceSnippet(stderr, Math.min(...authIdxs)),
      modelOnly: true,
    };
  }

  // opencode 2's typed provider error carries the exact reset window
  // (`retryAfterMs`). When present it is authoritative — no estimate needed.
  const retryMsMatch = /retryAfterMs=(\d+)/i.exec(stderr);
  if (retryMsMatch) {
    const minutes = Math.max(1, Math.ceil(parseInt(retryMsMatch[1], 10) / 60_000));
    return {
      minutes,
      classification: 'free-tier-exhausted',
      source: 'opencode-text',
      raw: sliceSnippet(stderr, retryMsMatch.index),
    };
  }

  // Terminal free-allowance fault: the shared account/workspace/network cap.
  // "Free usage limit reached. Subscribe to OpenCode Go..." / the typed
  // `FreeUsageLimitError` marker.
  const freePattern = /free\s*usage\s*limit|freeusagelimiterror/i;
  if (freePattern.test(stderr)) {
    const markerIdx = stderr.search(freePattern);
    return {
      minutes: FREE_TIER_COOLDOWN_MINUTES,
      classification: 'free-tier-exhausted',
      source: 'opencode-text',
      raw: sliceSnippet(stderr, markerIdx),
    };
  }

  // A stated retry window wins over any generic classification.
  const retryPattern = /(?:retry|try)\s+(?:after\s+|in\s+)?(\d+)\s*(min(?:ute)?s?|sec(?:ond)?s?|s)\b/i;
  const retryMatch = stderr.match(retryPattern);
  if (retryMatch) {
    const value = parseInt(retryMatch[1], 10);
    const unit = retryMatch[0].toLowerCase();
    const minutes = unit.includes('min') ? value : Math.max(1, Math.ceil(value / 60));
    return {
      minutes,
      classification: 'quota-per-minute',
      source: 'opencode-text',
      raw: sliceSnippet(stderr, retryMatch.index ?? 0),
    };
  }

  // Generic rate-limit phrasing with no parseable window: the short rest the
  // unknown-worker path used to give this worker.
  const genericPattern = /(?:rate limit|quota|429|usage limit)/i;
  if (genericPattern.test(stderr)) {
    return {
      minutes: DEFAULT_COOLDOWN_MINUTES,
      classification: 'unknown',
      source: 'opencode-text',
      raw: sliceSnippet(stderr, stderr.search(genericPattern)),
    };
  }

  return null;
}
