/**
 * WP-J: build-tier turns may not defer on a pure timer (operator policy,
 * 2026-11-05 — plans/2026-11-05-uniform-lane-lines-briefs/WP-J-build-tier-deferral-policy.md).
 *
 * On a build-tier serving turn (router tier ∈ {rich_toolchain, deep_reasoning}),
 * the "check in an hour" style deferral must be COMPLETELY AVOIDED unless there
 * is actual business logic behind the delay:
 *   ALLOWED — external callbacks (claim-based waits, credential waits, waiting
 *   on an observable external state) and business-time schedules (an absolute
 *   instant, a named schedule such as a nightly deadline or a provider's stated
 *   reset time).
 *   REFUSED — pure relative-timer deferrals ("check in ~1 hour", "I'll look
 *   again later"): estimates are not a reason; the work must stream via the
 *   bound lane instead.
 *
 * Enforcement SEAMS (the deferral-arming sites a WORKER turn can reach):
 *   - `projects/reminders/condition_resume.py arm` (python twin of the three
 *     pattern lists below — the twin pin lives in
 *     projects/reminders/tests/test_condition_resume.py; edit BOTH together).
 *   - the lane `watch_job` PA_META validation, inside `validateWatchInput`
 *     (lib/watch-jobs.ts) via the optional `servingTier` input — never a forked
 *     second validator.
 *
 * Classification is DETERMINISTIC REGEX-SHAPE, never an LLM. An ambiguous
 * shape FAILS OPEN (allowed) but is reported by the validator (the
 * `ambiguousDeferral` flag on the ok branch) so the arming call site can log
 * ONE row to rules-violations.jsonl (critic pattern — abuse review without
 * blocking legit work). Interactive/orchestrator arms carry no serving tier
 * and are untouched, as are every non-build tier.
 */

import { appendFileSync } from 'fs';
import { violationsFilePath } from './feedback-rules.js';
import { redactSecrets } from './redact.js';
import { logger } from './log.js';

/** The closed build-tier vocabulary — the only tiers the deferral policy binds. */
export const BUILD_TIER_TIERS = ['rich_toolchain', 'deep_reasoning'] as const;

export type BuildTier = (typeof BUILD_TIER_TIERS)[number];

export function isBuildTier(tier: string | null | undefined): boolean {
  return typeof tier === 'string' && (BUILD_TIER_TIERS as readonly string[]).includes(tier);
}

/**
 * The refusal guidance (WP-J contract §4 — exact text). Returned as the
 * validator error / printed by the python arm's refusal, always with the
 * lane-binding alternative named.
 */
export const BUILD_TIER_DEFERRAL_REFUSAL =
  'pure-timer deferral refused on a build-tier turn. Build work must stream in its turn — ' +
  'bind the lane instead of deferring on a timer. Use a claim-based or business-time condition ' +
  'if one truly exists.';

// ---------------------------------------------------------------------------
// The three twin pattern lists (python twin: projects/reminders/
// condition_resume.py — pattern strings must stay list-equal; the pin test
// json-parses the extracted TS array and compares).
// Keep every item a plain double-quoted JSON-compatible string and keep
// comments OUTSIDE the arrays, so the extraction stays a clean JSON parse.
// ---------------------------------------------------------------------------

/** Evidence of an observable NON-SELF state: a claim/reservation id, a holder
 *  session, a credential/file another process writes, a provider endpoint/job. */
export const EXTERNAL_SIGNAL_RES: readonly string[] = [
  "\\b(?:claims?|reservations?|holders?|locks?|leases?)\\b",
  "\\b(?:pid|session|processes?|worker|lane|dispatch)\\b",
  "\\b(?:credentials?|login|sign-?in|signin|tokens?|oauth|auth|passwords?|passcodes?|otp)\\b",
  "\\b(?:providers?|endpoints?|apis?|urls?|jobs?|services?|servers?|remote|deploys?|pipeline|workflow|github|quota|rate-?limits?|reset|release|build|download|upload)\\b",
  "\\b(?:watchdog|daemons?|cron|scheduler|background (?:job|task|run)|another (?:process|session|agent))\\b",
  "\\b(?:cr|w|vi|tt|s|tk)-[0-9a-f]{4,}\\b",
  "\\bpr\\s?#?\\d+\\b",
  "\\b(?:issue|bug)\\s?#?\\d+\\b",
  "[A-Za-z]:[\\\\/]",
  "(?:^|[\\s'\"`(])/[\\w.@~+-]+(?:/[\\w.@~+-]+)+",
  "\\b[\\w./\\\\-]+\\.(?:log|json|jsonl|md|ts|js|mjs|py|txt|sqlite|yaml|yml|csv|lock)\\b",
];

/** An absolute instant or a named schedule: an ISO datetime, a clock time, a
 *  nightly/daily deadline — proper business time, not an estimate. */
export const BUSINESS_TIME_RES: readonly string[] = [
  "\\d{4}-\\d{2}-\\d{2}",
  "\\b\\d{1,2}:\\d{2}\\b",
  "\\b\\d{1,2}\\s*(?:am|pm)\\b",
  "\\b(?:nightly|daily|weekly|tonight|deadlines?|cron|schedule[ds]?|end of day|eod)\\b",
  "\\b(?:monday|tuesday|wednesday|thursday|friday|saturday|sunday)\\b",
];

/** The refused class: a bare relative delay with no external reference. */
export const PURE_TIMER_RES: readonly string[] = [
  "\\bin\\s+(?:about\\s+|around\\s+|roughly\\s+|~)?\\d+\\s*(?:to\\s+\\d+\\s*)?(?:minutes?|mins?|hours?|hrs?)\\b",
  "\\bin\\s+(?:an\\s+hour|half\\s+an\\s+hour|a\\s+couple\\s+of\\s+hours)\\b",
  "\\bin\\s+a\\s+(?:bit|while|moment|few\\s+minutes|few\\s+hours|little\\s+while)\\b",
  "\\bcheck\\s+(?:back|again|in)\\b",
  "\\b(?:look|check|come|get|reach|follow\\s+up)\\s+(?:back\\s+|again\\s+)?later\\b",
  "\\bagain\\s+later\\b",
  "\\btry\\s+again\\b",
  "\\b(?:re-?check|re-?visit|re-?try)\\s+(?:it\\s+|this\\s+)?later\\b",
  "\\bafter\\s+a\\s+while\\b",
  "\\ba\\s+bit\\s+later\\b",
  "\\bshortly\\b",
];

export type DeferralShape = 'external' | 'business-time' | 'pure-timer' | 'ambiguous';

function anyMatch(patterns: readonly string[], text: string): boolean {
  for (const src of patterns) {
    try {
      if (new RegExp(src, 'i').test(text)) return true;
    } catch {
      // a corrupt pattern must never throw out of a validator — skip it
    }
  }
  return false;
}

/**
 * Deterministic shape classification (WP-J contract §3). External evidence
 * wins first, then a business-time schedule, then a pure-timer phrase;
 * anything else is ambiguous (fail-open + one violations row).
 */
export function classifyDeferralShape(text: string): DeferralShape {
  const t = String(text ?? '');
  if (anyMatch(EXTERNAL_SIGNAL_RES, t)) return 'external';
  if (anyMatch(BUSINESS_TIME_RES, t)) return 'business-time';
  if (anyMatch(PURE_TIMER_RES, t)) return 'pure-timer';
  return 'ambiguous';
}

/**
 * ONE rules-violations.jsonl row for an ambiguous deferral shape (critic
 * pattern, AI-165 record shape family). Log-only: never throws, never blocks
 * or mutates the arm.
 */
export function logAmbiguousDeferral(args: {
  seam: string;
  tier: string;
  text: string;
  chatId?: string | number | null;
  threadId?: number | null;
}): void {
  try {
    const record = {
      ts: new Date().toISOString(),
      rule_id: 'build-tier-deferral',
      rule_key: 'ambiguous-condition-shape',
      check_kind: 'ambiguous_deferral',
      seam: args.seam,
      tier: args.tier,
      chat_id: args.chatId ?? null,
      thread_id: args.threadId ?? null,
      excerpt: redactSecrets(String(args.text ?? '').slice(0, 200)) as string,
    };
    appendFileSync(violationsFilePath(), JSON.stringify(record) + '\n', 'utf8');
    logger.warn('build-tier-deferral', 'ambiguous deferral shape allowed (fail-open)', {
      seam: args.seam,
      tier: args.tier,
    });
  } catch {
    /* the critic must never break an arm */
  }
}
