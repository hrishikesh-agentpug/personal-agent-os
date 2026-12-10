import type { RateLimitParseResult } from './rate-limits.js';
import { DEFAULT_COOLDOWN_MINUTES } from './rate-limits.js';
import { modelTag } from './lib/model-concurrency.js';
import { readModelCatalogFile, type ModelCatalogFile } from './lib/model-catalog.js';

function sliceSnippet(text: string, idx: number, len = 200): string {
  const start = Math.max(0, idx - 40);
  const end = Math.min(text.length, idx + len);
  return text.slice(start, end).replace(/\s+/g, ' ').trim();
}

// Free-lane doctrine (model-verdicts.sh, operator 2026-11-11): an exhausted
// quota text with no provider-stated reset benches 4 h — deliberately above
// the 7200 s advertised-reset cap. The previous 6 h guess predated that
// doctrine; retired by the devin quota hotfix (operator-directed 2026-11-12).
const DEVIN_EXHAUSTED_BENCH_MINUTES = 4 * 60;

/**
 * Classify Devin CLI / Codeium cloud rate-limit and quota errors from plain
 * stderr/stdout text. Devin does not emit a structured error channel, so this
 * parser looks for exact phrases the CLI prints when the cloud quota is hit.
 */
export function classifyDevinError(stderr: string): RateLimitParseResult | null {
  if (!stderr) return null;

  // Terminal billing/quota fault: the account is out of credits, balance, or
  // its quota window. Long cooldown plus operator alert (handled by caller).
  // "quota has been exhausted" / "quota exhausted" joined 2026-09-21: devin's
  // real weekly-quota text is "Your weekly usage quota has been exhausted.
  // Visit https://app.devin.ai/settings/…" — config.yaml's rate_limit_patterns
  // matched it since 2026-09-19 but this classifier had no marker for it, so
  // every dispatch recorded 'no-session-evidence' and NO cooldown was ever
  // written (the fleet kept hammering the dead worker; see
  // ~/.pa/rate-limit-unparseable.jsonl). These stay ABOVE the retry-hint
  // branch: a stated long window is what the burst path must not override.
  const accountExhaustedPattern =
    /(?:out of credits|insufficient balance|quota[_\s](?:has been\s+|is\s+)?exhausted)/i;
  if (accountExhaustedPattern.test(stderr)) {
    const markerIdx = stderr.search(accountExhaustedPattern);
    return {
      minutes: DEVIN_EXHAUSTED_BENCH_MINUTES,
      classification: 'account-exhausted',
      source: 'devin-text',
      raw: sliceSnippet(stderr, markerIdx),
    };
  }

  // Explicit "retry after N minutes/seconds" hint. Classify as quota-per-minute;
  // the caller's burst logic may shorten the effective cooldown when no end time is
  // stated, but a stated duration is recorded verbatim.
  const retryPattern = /(?:retry|try)\s+(?:after\s+|in\s+)?(\d+)\s*(?:min(?:ute)?s?|sec(?:ond)?s?|s)\b/i;
  const rateLimitRetryPattern = /rate limit(?:ed)?[,\s]+(?:retry|try)\s+(?:after\s+|in\s+)?(\d+)\s*(?:min(?:ute)?s?|sec(?:ond)?s?|s)\b/i;
  const retryMatch = stderr.match(retryPattern) ?? stderr.match(rateLimitRetryPattern);
  if (retryMatch) {
    const value = parseInt(retryMatch[1], 10);
    const unit = retryMatch[0].toLowerCase();
    const minutes = unit.includes('min') ? value : Math.max(1, Math.ceil(value / 60));
    const markerIdx = retryMatch.index ?? 0;
    return {
      minutes,
      classification: 'quota-per-minute',
      source: 'devin-text',
      raw: sliceSnippet(stderr, markerIdx),
    };
  }

  // gRPC RESOURCE_EXHAUSTED status enum, surfaced verbatim or snake_cased by
  // the CLI. AMBIGUOUS: it covers both terminal account-quota exhaustion and
  // self-healing per-minute quota hits, so it sits BELOW the retry-hint
  // branch — an explicit provider retry window wins over the bare enum
  // ("RESOURCE_EXHAUSTED: retry after 5 minutes" → the stated 5 min, never a
  // 6 h bench + false account-exhausted page). With no hint it means the
  // terminal class (same 2026-09-21 outage root as above).
  const resourceExhaustedPattern = /resource[_\s]exhausted/i;
  if (resourceExhaustedPattern.test(stderr)) {
    const markerIdx = stderr.search(resourceExhaustedPattern);
    return {
      minutes: DEVIN_EXHAUSTED_BENCH_MINUTES,
      classification: 'account-exhausted',
      source: 'devin-text',
      raw: sliceSnippet(stderr, markerIdx),
    };
  }

  // Generic rate-limit / quota phrasing with no parseable duration.
  const genericPattern = /(?:rate limit|quota exceeded|429|usage limit)/i;
  if (genericPattern.test(stderr)) {
    const markerIdx = stderr.search(genericPattern);
    return {
      minutes: DEFAULT_COOLDOWN_MINUTES,
      classification: 'unknown',
      source: 'devin-text',
      raw: sliceSnippet(stderr, markerIdx),
    };
  }

  return null;
}

/**
 * True when a devin 'account-exhausted' refusal came from a model the catalog
 * positively marks PAID (details.free === false, or an alias whose every
 * target is paid). Devin's "weekly usage quota has been exhausted" is the
 * credit pool paid models draw from: Free models kept answering while it was
 * spent (live probe, 2026-11-07, swe-2-high -> OK). Benching the whole worker
 * for 4 h on a paid-model refusal therefore also locked out the free models.
 * The caller records the shared paid-model pool cooldown instead — never the
 * retired no-bench exemption — so paid rows leave the router pool while Free
 * rows stay dispatchable. Unknown model / no catalog / `default` tag => false,
 * i.e. the bench-the-worker behaviour (no positive evidence).
 *
 * `capTag` is the dispatch's `CommandResult.modelCapTag` (`modelTag(cli, model)`).
 */
export function isDevinPaidModelRefusal(
  capTag: string | undefined,
  catalog: ModelCatalogFile | null = readModelCatalogFile(),
  cli = 'devin',
): boolean {
  if (!capTag) return false;
  const entry = catalog?.workers?.[cli];
  if (!entry) return false;
  const model = (entry.live ?? []).find((id) => modelTag(cli, id) === capTag);
  if (model === undefined) return false;
  const paid = (id: string): boolean => entry.details?.[id]?.free === false;
  const targets = entry.aliasTargets?.[model];
  if (targets !== undefined && targets.length > 0) return targets.every(paid);
  return paid(model);
}
