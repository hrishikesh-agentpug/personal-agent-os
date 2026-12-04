// WP-RP15 — the nightly audit's reduction (plans/2026-09-30-routing-policy-as-prose-SPEC.md
// §2.5, §2.9, §2.11, §4.18 Edit 1, §0.2 RP-C13/RP-C18, §12 R3-06).
//
// ONE question, asked once a night about a day that has already happened: did any
// of yesterday's routing decisions break a rule the operator wrote, did any
// assistant run into a wall the router should have seen coming, and does the
// profile layer now disagree with the choices being made?
//
// PURE — no clock, no IO, no logger. The shadow lines, the cooldown snapshot, PT2
// and the merged profiles are all injected, so the whole reduction is a function
// of its arguments and a test can drive it from a literal `nowMs`. §12 R3-06
// binds the input set: shadow lines, cooldowns and profiles — never the telemetry
// file.
//
// Four properties are load-bearing, and every one of them fails CLOSED — the
// failure mode of a nightly audit is a false accusation, not a missed one:
//
//   - COUNTED, NOT EVALUATED. A `rung2:*`, rung-3 floor or fail-open decision was
//     not the table speaking, so it can never be a violation. `isCountedReason`
//     (RP10's) is the ONE evaluation gate; this module only counts those lines
//     per class for the report.
//   - SOFT ON FRESH RESOLVES ONLY (RP-C13). A `prefer` assertion, and equally a
//     profile contradiction, describes the TABLE's order. A sticky keep is the
//     operator's own prior decision and is never evidence against it.
//   - A MUTE IS AN INSTANT, NOT A FLAG. PT3's `mutes[id]` is an ISO expiry; only
//     `expiry > now` silences an id. An unparseable stamp silences nothing, so a
//     corrupt state file cannot quietly disable the audit.
//   - A LINE THAT CANNOT BE JUDGED IS NOT JUDGED. A record with no readable need
//     yields NO view at all; it is counted as a decision and that is all. No
//     field is invented to fill a gap, and a `prefer` cannot be promoted to a hard
//     rule by a hand-edited PT2 — RP10's `validateAssertion` owns that refusal.

import { constraintSetsAt, resolveConstraintRules } from '../../constraint-rules.js';
import type { CapabilityTier, PaConfig } from '../../../types.js';
import type { MergedProfiles } from '../profiles.js';
import { profileFit, resolveScoring } from '../scoring.js';
import type { ShadowRecord } from '../shadow.js';
import type { CompiledArtifact } from './artifact.js';
import {
  evaluateAssertion,
  expectedStrength,
  isCountedReason,
  validateAssertion,
  type Assertion,
  type AssertionKind,
  type DecisionView,
} from './assert.js';

/** §4.18 clause (2), pinned here: the chosen worker must fit WORSE than this
 *  while another chain member fits BETTER than the constant below. The chosen
 *  side is strict — a fit of exactly 0.5 is the neutral reading, not evidence. */
export const PROFILE_FIT_CHOSEN_MAX = 0.5;
/** §4.18 clause (2): the alternative must reach this fit. Inclusive. */
export const PROFILE_FIT_ALTERNATIVE_MIN = 0.7;
/** RP-C18: a cooldown classification that means the plan ran out, as opposed to
 *  a burst, a server fault or an unclassified event. */
export const QUOTA_WALL_CLASSIFICATION = /^(quota-|usage-limit)/;

/** The rung-3 floor reasons. RP10 owns the EVALUATION gate (`isCountedReason`);
 *  these two prefixes exist only to fill the `floor` report counter, and a test
 *  cell pins every word of them, so a drift is caught rather than inherited. */
const FLOOR_PREFIX = 'fallback-spawn:';
const FLOOR_REASONS: ReadonlySet<string> = new Set(['floor', 'fallback-empty']);

// ─── Inputs ─────────────────────────────────────────────────────────────────

/** One entry of `rate-limit-state.json` (F20) — a per-worker SNAPSHOT, not an
 *  event log, which is why the wall rule reads `last_event` rather than counting
 *  rows. */
export interface AuditCooldown {
  cooldown_until?: string;
  last_event: string;
  reason?: string;
  classification?: string;
}

export type AuditCooldowns = Record<string, AuditCooldown>;

export interface AuditInput {
  /** Every shadow line the job read. The window filter is applied HERE, not by
   *  the reader, so a caller cannot widen the audit by passing a wider slice. */
  shadowLines: readonly ShadowRecord[];
  /** The `getCooldownStatus()` snapshot for the same night. */
  cooldowns: AuditCooldowns;
  /** PT2 — the compiled assertions to judge against. `null` (nothing compiled
   *  yet) is a legitimate input and yields no violations. */
  compiled: CompiledArtifact | null;
  /** The live config: its constraint rules decide `demoted`, its scoring block
   *  decides each worker's headroom floor. */
  cfg: PaConfig;
  /** The merged profiles, for the contradiction reading. */
  profiles: MergedProfiles;
  /** PT3's `mutes` — assertion id → ISO expiry instant. */
  mutes: Readonly<Record<string, string>>;
  nowMs: number;
  windowMs: number;
}

// ─── Outputs ────────────────────────────────────────────────────────────────

/** One rule the night broke, collapsed across every line that broke it. `count`
 *  is how many decisions broke it, `firstAt` the earliest one's own shadow
 *  stamp — the record's own string, so the card quotes the router verbatim. */
export interface AuditViolation {
  assertionId: string;
  text: string;
  count: number;
  firstAt: string;
}

/** One worker/tier pair the router kept choosing over a better-fitting chain
 *  member. Reported in the job detail and in a card body; never a card alone. */
export interface AuditProfileContradiction {
  worker: string;
  tier: CapabilityTier;
  count: number;
}

/** RP-C18: a dispatch chosen with less headroom than the worker's floor, later
 *  followed by that worker actually running out. One per worker per window. */
export interface AuditQuotaWall {
  worker: string;
  at: string;
}

/** What the night looked like, independent of whether anything broke. Every
 *  counter is a real number even on an empty night — a missing field would read
 *  as "not measured". */
export interface AuditCounts {
  /** Shadow lines inside the window — what the audit looked at. */
  decisions: number;
  /** `table-rank` resolves: the table's own fresh choices (soft-assertion scope). */
  freshResolves: number;
  rung2: number;
  failOpen: number;
  floor: number;
  /** Lines with NO `headroom` key — pre-scoring records, whose allowance is
   *  unknowable rather than merely unknown. */
  unknownHeadroom: number;
}

export interface AuditReport {
  violations: AuditViolation[];
  profileContradictions: AuditProfileContradiction[];
  quotaWalls: AuditQuotaWall[];
  counts: AuditCounts;
}

// ─── The decision view (§2.5) ───────────────────────────────────────────────

function isNonEmptyString(v: unknown): v is string {
  return typeof v === 'string' && v.trim() !== '';
}

/**
 * Reduce ONE shadow line to the §2.5 `DecisionView`, or `null` when the line
 * carries no readable need.
 *
 * `demoted` is the active constraint demotes at `at`
 * (`constraintSetsAt(resolveConstraintRules(cfg), at).demoted`) UNIONED with the
 * record's `headroomDemoted` — the same union the grid builds in `simulate.ts`,
 * so the audit can never judge a decision on a different demote set than the one
 * the router applied.
 *
 * `null` is returned for a line whose `at`, `tier` or `score` cannot be read: the
 * router writes tier and score together from the need (and omits both on a
 * fail-open), so this is a pre-scoring record rather than a decision, and no
 * assertion can be honestly judged against it.
 */
export function decisionViewFromShadow(rec: ShadowRecord, cfg: PaConfig): DecisionView | null {
  if (rec === null || typeof rec !== 'object') return null;
  const atMs = Date.parse(typeof rec.at === 'string' ? rec.at : '');
  if (!Number.isFinite(atMs)) return null;
  if (!isNonEmptyString(rec.tier)) return null;
  if (typeof rec.score !== 'number' || !Number.isFinite(rec.score)) return null;
  const at = new Date(atMs);
  const demoted = new Set<string>(constraintSetsAt(resolveConstraintRules(cfg), at).demoted);
  for (const worker of rec.headroomDemoted ?? []) {
    if (isNonEmptyString(worker)) demoted.add(worker);
  }
  const headroom: Record<string, number | 'unknown'> = {};
  for (const [worker, value] of Object.entries(rec.headroom ?? {})) {
    if (!isNonEmptyString(worker)) continue;
    if (typeof value === 'number' && Number.isFinite(value)) headroom[worker] = value;
    else if (value === 'unknown') headroom[worker] = 'unknown';
  }
  const chosen = rec.chosen;
  return {
    at,
    tier: rec.tier,
    score: rec.score,
    chain: (rec.chain ?? []).map((entry) => entry?.worker).filter(isNonEmptyString),
    ...(isNonEmptyString(chosen?.worker)
      ? {
          chosen: {
            worker: chosen.worker,
            ...(isNonEmptyString(chosen.effort) ? { effort: chosen.effort } : {}),
          },
        }
      : {}),
    reason: typeof rec.reason === 'string' ? rec.reason : '',
    sticky: rec.sticky === true,
    demoted,
    headroom,
  };
}

// ─── Reason classes (the report counters) ───────────────────────────────────

type ReasonClass = 'rung2' | 'floor' | 'fail-open' | 'fresh' | 'other';

/**
 * Which report counter a reason belongs to. This is NOT the evaluation gate —
 * `isCountedReason` is, and every consumer of this function calls it separately.
 * The split exists only to fill the `rung2` / `floor` / `failOpen` counters an
 * operator reads on the job detail; the fail-open VOCABULARY stays RP10's.
 */
function reasonClass(reason: string): ReasonClass {
  if (reason.startsWith('rung2:')) return 'rung2';
  const base = reason.split('+')[0];
  if (FLOOR_REASONS.has(base) || base.startsWith(FLOOR_PREFIX)) return 'floor';
  if (isCountedReason(reason)) return 'fail-open';
  if (reason.startsWith('table-rank')) return 'fresh';
  return 'other';
}

// ─── The reduction ──────────────────────────────────────────────────────────

/** One in-window line that carries a readable need. */
interface JudgedLine {
  rec: ShadowRecord;
  view: DecisionView;
  atMs: number;
  /** The record's own stamp, quoted verbatim on the card. */
  at: string;
  /** RP-C20: the chosen row's model id when the record carries one. */
  chosenModel: string | undefined;
}

/**
 * PT2's assertions, narrowed through RP10's own schema validator — the same
 * narrowing the cycle job applied before it stamped PT2, re-applied here so a
 * hand-edited artifact cannot hand an evaluator a shape it does not understand.
 *
 * A `prefer` can never be re-labelled `hard` in a text editor and start firing on
 * sticky keeps, and a hard kind can never be softened into silence — but that is
 * RP10's guarantee, not this line's: `validateAssertion` already refuses any entry
 * whose `strength` disagrees with `expectedStrength(kind)` (assert.ts), and such an
 * entry is dropped below, never evaluated. The `strength` re-derivation here is
 * belt-and-braces on a value that cannot differ.
 */
function compiledAssertions(compiled: CompiledArtifact | null): Assertion[] {
  const raw = compiled?.assertions;
  if (!Array.isArray(raw)) return [];
  const out: Assertion[] = [];
  for (const entry of raw) {
    if (entry === null || typeof entry !== 'object') continue;
    const got = validateAssertion(entry);
    if (!got.ok) continue;
    out.push({ ...got.assertion, strength: expectedStrength(got.assertion.kind as AssertionKind) });
  }
  return out;
}

/**
 * Reduce one night. Never throws: every input defect degrades to "this line was
 * not judged", never to a fabricated violation.
 *
 * The window is `[nowMs - windowMs, nowMs]` with the START edge inclusive (a line
 * exactly `windowMs` old is inside) and any future-dated line outside — a
 * clock-skewed record is not evidence about yesterday.
 */
export function auditDecisions(input: AuditInput): AuditReport {
  const nowMs = input.nowMs;
  const sinceMs = nowMs - input.windowMs;
  const counts: AuditCounts = {
    decisions: 0,
    freshResolves: 0,
    rung2: 0,
    failOpen: 0,
    floor: 0,
    unknownHeadroom: 0,
  };

  const judged: JudgedLine[] = [];
  for (const rec of input.shadowLines ?? []) {
    if (rec === null || typeof rec !== 'object') continue;
    const atMs = Date.parse(typeof rec.at === 'string' ? rec.at : '');
    if (!Number.isFinite(atMs) || atMs < sinceMs || atMs > nowMs) continue;
    counts.decisions += 1;
    if (rec.headroom === undefined || rec.headroom === null) counts.unknownHeadroom += 1;
    switch (reasonClass(typeof rec.reason === 'string' ? rec.reason : '')) {
      case 'rung2':
        counts.rung2 += 1;
        break;
      case 'floor':
        counts.floor += 1;
        break;
      case 'fail-open':
        counts.failOpen += 1;
        break;
      case 'fresh':
        counts.freshResolves += 1;
        break;
      default:
        break;
    }
    const view = decisionViewFromShadow(rec, input.cfg);
    if (view === null) continue;
    judged.push({
      rec,
      view,
      atMs,
      at: typeof rec.at === 'string' ? rec.at : new Date(atMs).toISOString(),
      chosenModel: isNonEmptyString(rec.chosen?.model) ? rec.chosen.model : undefined,
    });
  }

  return {
    violations: findViolations(input, judged),
    profileContradictions: findProfileContradictions(input, judged),
    quotaWalls: findQuotaWalls(input, judged),
    counts,
  };
}

/** PT3's mute map as a predicate. An absent or unparseable stamp is NOT a mute. */
function isMuted(mutes: Readonly<Record<string, string>>, assertionId: string, nowMs: number): boolean {
  const expiry = mutes?.[assertionId];
  if (typeof expiry !== 'string') return false;
  const expiryMs = Date.parse(expiry);
  return Number.isFinite(expiryMs) && expiryMs > nowMs;
}

function findViolations(input: AuditInput, judged: readonly JudgedLine[]): AuditViolation[] {
  const assertions = compiledAssertions(input.compiled);
  if (assertions.length === 0) return [];
  const groups = new Map<string, { violation: AuditViolation; firstAtMs: number }>();
  for (const { view, at, atMs } of judged) {
    for (const a of assertions) {
      if (isMuted(input.mutes, a.id, input.nowMs)) continue;
      let evaluation;
      try {
        evaluation = evaluateAssertion(a, view);
      } catch {
        // An evaluator that throws on one assertion must not take the night with it.
        continue;
      }
      if (!evaluation.violated) continue;
      const existing = groups.get(a.id);
      if (existing === undefined) {
        groups.set(a.id, { violation: { assertionId: a.id, text: a.text, count: 1, firstAt: at }, firstAtMs: atMs });
        continue;
      }
      existing.violation.count += 1;
      if (atMs < existing.firstAtMs) {
        existing.firstAtMs = atMs;
        existing.violation.firstAt = at;
      }
    }
  }
  // Chronological, then by id: the card reads the same way whichever order the
  // assertions happened to be compiled in.
  return [...groups.values()]
    .sort((a, b) =>
      a.firstAtMs === b.firstAtMs
        ? a.violation.assertionId.localeCompare(b.violation.assertionId)
        : a.firstAtMs - b.firstAtMs,
    )
    .map((entry) => entry.violation);
}

/**
 * §4.18 clause (2). A contradiction is the ROUTER having ignored a better fit, so
 * it is read on the same evidence a `prefer` assertion is (RP-C13): a fresh
 * `table-rank` resolve the table itself chose. A sticky keep, a rung2 judge, a
 * rung-3 floor pick and a fail-open are all somebody else's decision.
 *
 * A DEMOTED chain member is never the "another chain member": a constraint moved
 * it aside, so a better fit there says nothing about the scorer.
 */
function findProfileContradictions(
  input: AuditInput,
  judged: readonly JudgedLine[],
): AuditProfileContradiction[] {
  const lookup = input.profiles?.lookup;
  if (typeof lookup !== 'function') return [];
  const fitOf = (worker: string, tier: CapabilityTier, model: string | undefined): number => {
    try {
      return profileFit(tier, lookup.call(input.profiles, worker, model));
    } catch {
      return Number.NaN;
    }
  };
  const groups = new Map<string, AuditProfileContradiction>();
  for (const { view, chosenModel } of judged) {
    const chosen = view.chosen?.worker;
    if (chosen === undefined) continue;
    if (isCountedReason(view.reason) || !view.reason.startsWith('table-rank')) continue;
    const chosenFit = fitOf(chosen, view.tier, chosenModel);
    if (!(chosenFit < PROFILE_FIT_CHOSEN_MAX)) continue;
    const better = view.chain.some(
      (worker) =>
        worker !== chosen && !view.demoted.has(worker) && fitOf(worker, view.tier, undefined) >= PROFILE_FIT_ALTERNATIVE_MIN,
    );
    if (!better) continue;
    const key = `${chosen} ${view.tier}`;
    const existing = groups.get(key);
    if (existing === undefined) groups.set(key, { worker: chosen, tier: view.tier, count: 1 });
    else existing.count += 1;
  }
  return [...groups.values()].sort(
    (a, b) => a.worker.localeCompare(b.worker) || String(a.tier).localeCompare(String(b.tier)),
  );
}

// ─── RP-C18 — the quota wall ────────────────────────────────────────────────

/**
 * A wall is a DISPATCH that had less headroom than its worker's floor and was
 * then followed, inside the window, by that worker actually running out
 * (RP-C18). Three things keep it quiet, each load-bearing:
 *
 *   - the headroom must be a NUMBER below `min_headroom` — `unknown` is not
 *     evidence, exactly as in `min-headroom` (§2.5);
 *   - the cooldown's `classification` must match `^(quota-|usage-limit)` — a
 *     burst, a 500 or a missing classification is somebody else's fault;
 *   - the event must FOLLOW the dispatch and lie inside the window, so last
 *     week's wall is never reported against tonight's turn.
 *
 * One row per worker: the earliest below-floor dispatch, which is the one that
 * ran into the wall.
 */
function findQuotaWalls(input: AuditInput, judged: readonly JudgedLine[]): AuditQuotaWall[] {
  const scoring = resolveScoring(input.cfg?.model_router?.scoring);
  const earliest = new Map<string, { atMs: number; at: string }>();
  for (const { rec, atMs, at } of judged) {
    const headroom = rec.headroom;
    if (headroom === null || typeof headroom !== 'object') continue;
    for (const [worker, value] of Object.entries(headroom)) {
      if (typeof value !== 'number' || !Number.isFinite(value)) continue;
      if (!(value < scoring.minHeadroom(worker))) continue;
      const existing = earliest.get(worker);
      if (existing === undefined || atMs < existing.atMs) earliest.set(worker, { atMs, at });
    }
  }
  const walls: AuditQuotaWall[] = [];
  for (const worker of [...earliest.keys()].sort((a, b) => a.localeCompare(b))) {
    const dispatch = earliest.get(worker);
    if (dispatch === undefined) continue;
    const cooldown = input.cooldowns?.[worker];
    if (cooldown === null || typeof cooldown !== 'object') continue;
    const classification = typeof cooldown.classification === 'string' ? cooldown.classification : '';
    if (!QUOTA_WALL_CLASSIFICATION.test(classification)) continue;
    const eventMs = Date.parse(typeof cooldown.last_event === 'string' ? cooldown.last_event : '');
    if (!Number.isFinite(eventMs)) continue;
    if (eventMs < sinceMsOf(input) || eventMs > input.nowMs) continue;
    if (eventMs < dispatch.atMs) continue;
    walls.push({ worker, at: dispatch.at });
  }
  return walls;
}

function sinceMsOf(input: AuditInput): number {
  return input.nowMs - input.windowMs;
}