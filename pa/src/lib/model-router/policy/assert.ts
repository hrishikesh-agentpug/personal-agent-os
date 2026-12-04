// WP-RP10 — assertions: the §2.5 schema, the per-decision evaluator and the
// built-in A0b check (plans/2026-09-30-routing-policy-as-prose-SPEC.md §2.5, §4.13).
//
// An assertion is the compiled, machine-checkable form of one sentence of the
// operator's policy ("never use X when Y", "prefer Y for quick asks"). It is
// evaluated against ONE decision view — a `RouteTurnResult` plus its shadow
// record (the grid) or a shadow line (the audit) — and answers a single question:
// did this decision break a rule the operator wrote?
//
// Three properties are load-bearing and all of them are fail-closed:
//
//   - COUNTED, NOT EVALUATED. A decision whose reason is `rung2:*`, a floor
//     pick or any fail-open reason was not a decision the table made, so it can
//     never be a violation. It is counted per class, and an assertion that is
//     out of scope is reported `evaluated: false`, never `violated: true`.
//   - SOFT ON FRESH RESOLVES ONLY. A `prefer` assertion describes a fresh
//     resolve; a sticky keep is the operator's own prior decision, so it is not
//     evidence against the table's order (RP-C13).
//   - A MALFORMED WINDOW NEVER VIOLATES. `inWindow` returns false for a window
//     it cannot read, and the schema rejects it upstream.

import type { CapabilityTier, PaConfig } from '../../../types.js';
import { resolvePeakWindowUtc } from '../../peak-window.js';
import { TIER_ORDER } from '../policy-table.js';

export type AssertionKind = 'never-dispatch' | 'try-last' | 'serve-with' | 'effort-cap' | 'min-headroom' | 'prefer';

export const ASSERTION_KINDS: readonly AssertionKind[] = [
  'never-dispatch',
  'try-last',
  'serve-with',
  'effort-cap',
  'min-headroom',
  'prefer',
];

/** §2.5's effort ladder: `minimal < low < medium < high < xhigh < max`. */
export const EFFORT_RANK: Record<string, number> = {
  minimal: 1,
  low: 2,
  medium: 3,
  high: 4,
  xhigh: 5,
  max: 6,
};

/** A UTC rule window, or the literal `'always'`. `end_hour` is EXCLUSIVE and may
 *  be 24, so `{ days: [0..6], start_hour: 0, end_hour: 24 }` is always open. */
export type AssertionWindow = 'always' | { days: number[]; start_hour: number; end_hour: number };

export interface Assertion {
  id: string;
  kind: AssertionKind;
  params: Record<string, unknown>;
  /** 1-200 chars — the card rendering of the rule (never shown to a worker). */
  text: string;
  strength: 'hard' | 'soft';
}

/** One routing decision, reduced to what an assertion can judge. Built by the
 *  grid from a `RouteTurnResult` + the sink record and by the audit from a
 *  shadow line; `demoted` is the active constraint demotes at `at` UNIONED with
 *  the record's `headroomDemoted`. */
export interface DecisionView {
  at: Date;
  tier: CapabilityTier;
  score: number;
  chain: string[];
  chosen?: { worker: string; effort?: string };
  reason: string;
  sticky: boolean;
  demoted: Set<string>;
  headroom: Record<string, number | 'unknown'>;
}

export interface Evaluation {
  violated: boolean;
  /** false = out of scope, a soft assertion off a fresh resolve, or a counted
   *  fail-open reason. Such a decision is never evidence of a violation. */
  evaluated: boolean;
}

const NOT_EVALUATED: Evaluation = { violated: false, evaluated: false };

/** Reasons the router itself reports when it could not decide (F1): a missing
 *  table, a failed classify, nothing available, or an error. */
const FAIL_OPEN_REASONS = new Set(['no-table', 'classify-failed', 'nothing-available', 'error']);
const FLOOR_PREFIX = 'fallback-spawn:';

/** True for a decision that was COUNTED rather than judged: `rung2:*`, the rung-3
 *  floor (`floor`, `fallback-empty`, `fallback-spawn:<cause>`) and every
 *  fail-open reason. A `+degrade` suffix (`table-rank+invalid-target`) never
 *  changes the class. */
export function isCountedReason(reason: string): boolean {
  if (reason.startsWith('rung2:')) return true;
  const base = reason.split('+')[0];
  if (base === 'floor' || base === 'fallback-empty') return true;
  if (base.startsWith(FLOOR_PREFIX)) return true;
  return FAIL_OPEN_REASONS.has(base);
}

/** True while `at` falls inside the window (UTC, rule-window semantics: day
 *  membership, `h >= start_hour`, `h < end_hour`). An absent window means
 *  always; a window this function cannot read is false, so it never violates. */
export function inWindow(when: AssertionWindow | undefined, at: Date): boolean {
  if (when === undefined || when === 'always') return true;
  if (typeof when !== 'object' || !Array.isArray(when.days)) return false;
  const start = when.start_hour;
  const end = when.end_hour;
  if (!Number.isInteger(start) || start < 0 || start > 23) return false;
  if (!Number.isInteger(end) || end < 1 || end > 24) return false;
  return when.days.includes(at.getUTCDay()) && at.getUTCHours() >= start && at.getUTCHours() < end;
}

function isPlainObject(v: unknown): v is Record<string, unknown> {
  return typeof v === 'object' && v !== null && !Array.isArray(v);
}

function isTier(v: unknown): v is CapabilityTier {
  return typeof v === 'string' && Object.prototype.hasOwnProperty.call(TIER_ORDER, v);
}

function isScore(v: unknown): boolean {
  return typeof v === 'number' && Number.isInteger(v) && v >= 1 && v <= 5;
}

function isWorkerName(v: unknown): v is string {
  return typeof v === 'string' && v.trim().length > 0;
}

/** Shape check for a `when` — NOT a time check: `inWindow` answers the time. */
function windowOk(v: unknown): boolean {
  if (v === undefined || v === 'always') return true;
  if (typeof v !== 'object' || v === null || Array.isArray(v)) return false;
  const w = v as { days?: unknown; start_hour?: unknown; end_hour?: unknown };
  if (!Array.isArray(w.days) || w.days.length === 0) return false;
  if (!w.days.every((d) => Number.isInteger(d) && Number(d) >= 0 && Number(d) <= 6)) return false;
  if (!Number.isInteger(w.start_hour) || Number(w.start_hour) < 0 || Number(w.start_hour) > 23) return false;
  if (!Number.isInteger(w.end_hour) || Number(w.end_hour) < 1 || Number(w.end_hour) > 24) return false;
  return true;
}

function bad(detail: string): { ok: false; detail: string } {
  return { ok: false, detail };
}

/** §2.5's schema: an unknown kind, a bad param, a malformed id — every one is a
 *  reject. `A0` and duplicate ids are the CALLER's checks (they are properties of
 *  a compile output, not of one assertion) and live in `validateCompileOutput`. */
export function validateAssertion(
  raw: unknown,
): { ok: true; assertion: Assertion } | { ok: false; detail: string } {
  if (!isPlainObject(raw)) return bad('an assertion must be an object');
  const id = raw.id;
  if (typeof id !== 'string' || !/^[a-z0-9-]{1,40}$/.test(id)) {
    return bad("assertion id must match /^[a-z0-9-]{1,40}$/");
  }
  const kind = raw.kind;
  if (typeof kind !== 'string' || !ASSERTION_KINDS.includes(kind as AssertionKind)) {
    return bad(`unknown assertion kind '${String(kind)}'`);
  }
  const text = raw.text;
  if (typeof text !== 'string' || text.length < 1 || text.length > 200) {
    return bad('assertion text must be a string of 1-200 characters');
  }
  const strength = raw.strength;
  if (strength !== 'hard' && strength !== 'soft') return bad("assertion strength must be 'hard' or 'soft'");
  if (strength !== expectedStrength(kind as AssertionKind)) {
    return bad(`a ${kind} assertion is ${expectedStrength(kind as AssertionKind)}`);
  }
  const params = raw.params;
  if (!isPlainObject(params)) return bad('assertion params must be an object');

  if (kind === 'serve-with') {
    if (!isTier(params.tier)) return bad('serve-with needs a tier of quick_lookup, standard, deep_reasoning, rich_toolchain');
    if (!isScore(params.score_min) || !isScore(params.score_max)) return bad('serve-with needs score_min and score_max integers 1-5');
    if (Number(params.score_min) > Number(params.score_max)) return bad('serve-with score_min must not exceed score_max');
    if (!Array.isArray(params.workers) || params.workers.length === 0 || !params.workers.every(isWorkerName)) {
      return bad('serve-with needs a non-empty workers array of worker names');
    }
  } else if (kind === 'prefer') {
    if (!isWorkerName(params.worker) || !isWorkerName(params.over)) return bad('prefer needs a worker and an over worker');
    if (params.tiers !== undefined && (!Array.isArray(params.tiers) || !params.tiers.every(isTier))) {
      return bad('prefer tiers must be capability tiers when present');
    }
    if (params.score_min !== undefined && !isScore(params.score_min)) return bad('prefer score_min must be an integer 1-5');
    if (params.score_max !== undefined && !isScore(params.score_max)) return bad('prefer score_max must be an integer 1-5');
    if (!windowOk(params.when)) return bad('prefer when must be "always" or a rule window');
  } else {
    if (!isWorkerName(params.worker)) return bad(`${kind} needs a worker name`);
    if (!windowOk(params.when)) return bad(`${kind} when must be "always" or a rule window`);
    if (kind === 'effort-cap' && (typeof params.max_effort !== 'string' || EFFORT_RANK[params.max_effort] === undefined)) {
      return bad('effort-cap needs a max_effort on the minimal<low<medium<high<xhigh<max ladder');
    }
    if (kind === 'min-headroom') {
      const floor = params.floor;
      if (typeof floor !== 'number' || !Number.isFinite(floor) || floor < 0 || floor > 1) {
        return bad('min-headroom needs a floor between 0 and 1');
      }
    }
  }

  return {
    ok: true,
    assertion: { id, kind: kind as AssertionKind, params, text, strength },
  };
}

/** §2.5 pins the strength per kind; `prefer` is the only soft assertion. */
export function expectedStrength(kind: AssertionKind): 'hard' | 'soft' {
  return kind === 'prefer' ? 'soft' : 'hard';
}

function aboveCap(effort: string | undefined, cap: unknown): boolean {
  if (effort === undefined) return false;
  const got = EFFORT_RANK[effort];
  const max = typeof cap === 'string' ? EFFORT_RANK[cap] : undefined;
  if (got === undefined || max === undefined) return false;
  return got > max;
}

/** Judge one decision against one assertion. `evaluated: false` covers exactly
 *  three cases — a counted fail-open/floor/rung2 reason, a soft assertion off a
 *  fresh resolve, and a decision outside the assertion's scope. */
export function evaluateAssertion(a: Assertion, d: DecisionView): Evaluation {
  if (isCountedReason(d.reason)) return NOT_EVALUATED;
  const fresh = d.reason.startsWith('table-rank');
  if (a.strength === 'soft' && !fresh) return NOT_EVALUATED;

  const p = a.params as Record<string, unknown>;
  switch (a.kind) {
    case 'never-dispatch': {
      const worker = String(p.worker);
      if (!inWindow(p.when as AssertionWindow | undefined, d.at)) return NOT_EVALUATED;
      return { evaluated: true, violated: d.chosen?.worker === worker || d.chain.includes(worker) };
    }
    case 'try-last': {
      const worker = String(p.worker);
      if (!inWindow(p.when as AssertionWindow | undefined, d.at)) return NOT_EVALUATED;
      const at = d.chain.indexOf(worker);
      if (at < 0) return NOT_EVALUATED;
      const healthyLater = d.chain.some((w, j) => j > at && !d.demoted.has(w));
      return { evaluated: true, violated: healthyLater };
    }
    case 'serve-with': {
      if (d.tier !== p.tier) return NOT_EVALUATED;
      if (d.score < Number(p.score_min) || d.score > Number(p.score_max)) return NOT_EVALUATED;
      const allowed = (p.workers as string[]) ?? [];
      return { evaluated: true, violated: d.chosen !== undefined && !allowed.includes(d.chosen.worker) };
    }
    case 'effort-cap': {
      return {
        evaluated: true,
        violated: d.chosen?.worker === String(p.worker) && aboveCap(d.chosen?.effort, p.max_effort),
      };
    }
    case 'min-headroom': {
      const worker = String(p.worker);
      const headroom = d.headroom[worker];
      const healthyAlternative = d.chain.some((w) => !d.demoted.has(w));
      const violated =
        d.chosen?.worker === worker && typeof headroom === 'number' && headroom < Number(p.floor) && healthyAlternative;
      return { evaluated: true, violated };
    }
    case 'prefer': {
      if (p.tiers !== undefined && !(p.tiers as string[]).includes(d.tier)) return NOT_EVALUATED;
      if (p.score_min !== undefined && d.score < Number(p.score_min)) return NOT_EVALUATED;
      if (p.score_max !== undefined && d.score > Number(p.score_max)) return NOT_EVALUATED;
      if (!inWindow(p.when as AssertionWindow | undefined, d.at)) return NOT_EVALUATED;
      const worker = String(p.worker);
      const over = String(p.over);
      const i = d.chain.indexOf(worker);
      const j = d.chain.indexOf(over);
      if (i < 0 || j < 0) return NOT_EVALUATED;
      if (d.demoted.has(worker) || d.demoted.has(over)) return NOT_EVALUATED;
      return { evaluated: true, violated: i > j };
    }
    default:
      return NOT_EVALUATED;
  }
}

function sameDays(a: number[] | undefined, b: number[]): boolean {
  if (!Array.isArray(a) || a.length !== b.length) return false;
  const sortedA = [...a].sort((x, y) => x - y);
  const sortedB = [...b].sort((x, y) => x - y);
  return sortedA.every((d, i) => d === sortedB[i]);
}

/**
 * A0b — the legacy z.ai peak demote may not be dropped silently. When the CURRENT
 * config carries no `cost_tier.rules` the legacy rule (a model_router
 * block demoting `zai_workers` inside the peak window) is still in force; a
 * proposed `rules` array replaces it. Unless the policy text says so verbatim
 * (`dropsLegacyPeak.quote`, RP-C16), the proposed rules must keep that demote:
 * a `demote` rule whose `workers` cover `zai_workers` and whose window matches the
 * resolved peak window. Day order is compared as a set — `[5,4,3,2,1]` is the same
 * week as `[1,2,3,4,5]`, and a false 'dropped' verdict would block a good apply.
 *
 * The values are read from the PROPOSED config: after the apply that is the
 * effective config, so it is the post-change behaviour that must stay continuous.
 */
export function checkLegacyPeak(
  current: PaConfig,
  proposed: PaConfig,
  policyText: string,
  dropsLegacyPeak: { quote: string } | null,
): 'ok' | 'legacy-peak-dropped' {
  if (current.cost_tier?.rules !== undefined) return 'ok';
  const next = proposed.cost_tier?.rules;
  if (next === undefined || next.length === 0) return 'ok';
  if (dropsLegacyPeak && typeof dropsLegacyPeak.quote === 'string' && policyText.includes(dropsLegacyPeak.quote)) {
    return 'ok';
  }
  const zai = proposed.model_router?.zai_workers ?? ['zclaude'];
  const window = resolvePeakWindowUtc(proposed.cost_tier?.peak_window_utc);
  const carried = next.some(
    (rule) =>
      rule?.action === 'demote' &&
      Array.isArray(rule.workers) &&
      zai.every((w) => rule.workers.includes(w)) &&
      rule.window?.start_hour === window.start_hour &&
      rule.window?.end_hour === window.end_hour &&
      sameDays(rule.window?.days, window.days),
  );
  return carried ? 'ok' : 'legacy-peak-dropped';
}
