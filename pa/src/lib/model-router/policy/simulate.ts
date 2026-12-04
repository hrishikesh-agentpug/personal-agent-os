// WP-RP11 — the static grid (SPEC §2.6, §4.14).
//
// ONE question, asked before a policy change is applied: if the operator's
// compiled policy were in force right now, would ANY cell of the routing table
// break one of the rules they wrote? The grid answers it by driving the REAL
// `routeTurn` — never `resolveFromTable`, never `tier-eval.ts` — over the whole
// cross product of the need axis, the time axis, the mask axis, the chainP axis
// and the incumbent axis, with EVERY effect injected: the ask returns a fixed
// answer, availability is the mask, the fleet is a stub, and the shadow record
// goes to a collector (no file IO — F3, RP-C14). A grid that read the table
// itself would drift from the router the moment the router changed; a grid that
// asked a model would be non-reproducible.
//
// Four properties are load-bearing and all of them fail CLOSED:
//
//   - A0a, ALWAYS-RESOLVABLE. Under mask M0 (everything available, headroom
//     unknown) every (need, time) cell with no incumbent must return
//     `outcome: 'routed'`. A cell that cannot is `unresolvable`, never a pass.
//   - A0b, LEGACY PEAK CARRIED FORWARD. Config-level, once per run (RP10's
//     `checkLegacyPeak`): a proposed `cost_tier.rules` array replaces the
//     legacy z.ai peak demote, so it must keep carrying it.
//   - SOFT ON FRESH RESOLVES ONLY (RP-C13). A `prefer` assertion describes the
//     TABLE's order, so it is judged only on neutral, no-incumbent cells of
//     M0/M1 — never on a favour pass, whose chain order is the ask's.
//   - MH masks are unconditional: scoring always runs, so every
//     `min-headroom` assertion is exercised cell by cell.
//
// Cells run SEQUENTIALLY — the router's own caches are module-level, and a
// concurrent grid would interleave them. The caps (`GRID_MAX_CELLS`,
// `GRID_MAX_MS`) are checked between cells and block apply when tripped.

import type { CapabilityTier, EffortScore, ModelRouterConfig, ModelRouterPolicyRow, PaConfig } from '../../../types.js';
import type { AskOptions, TypeSafeAnswer, TypeSafeRequest, TypeSafeResult } from '../../typesafe-client.js';
import { constraintSetsAt, resolveConstraintRules } from '../../constraint-rules.js';
import { routeTurn } from '../router.js';
import type { RouteTurnResult } from '../router.js';
import type { MergedProfiles } from '../profiles.js';
import { resolveScoring } from '../scoring.js';
import type { ShadowRecord } from '../shadow.js';
import { checkLegacyPeak, evaluateAssertion } from './assert.js';
import type { Assertion, DecisionView } from './assert.js';

/** §2.18: the two caps. Over either one the report carries `aborted` and the
 *  run cannot pass — a truncated grid is not a green grid. */
export const GRID_MAX_CELLS = 50_000;
export const GRID_MAX_MS = 60_000;

/** §2.6: `failed` and `unresolvable` are each capped at 50 entries. A truncated
 *  list still fails the run, so the cap cannot turn a failure into a pass. */
const FAILED_MAX = 50;
const UNRESOLVABLE_MAX = 50;
/** §2.6: the time axis is capped at 12 points. */
const TIME_POINTS_MAX = 12;

/** The need axis: 4 tiers x scores 1-5 = 20. */
const TIERS: readonly CapabilityTier[] = ['quick_lookup', 'standard', 'deep_reasoning', 'rich_toolchain'];
const SCORES: readonly EffortScore[] = [1, 2, 3, 4, 5];

/** The three pinned default time points (§2.6): Wed inside the default peak,
 *  Wed off-peak, Sat. An EXPLICIT `peak_window_utc` adds its own point; the
 *  DEFAULT one does not, because point 1 is already inside it. */
const WEEK_START_UTC = Date.UTC(2026, 0, 4); // Sunday 2026-01-04
const BASE_TIME_POINTS_MS: readonly number[] = [
  Date.UTC(2026, 0, 7, 7), // Wed, inside the default Mon-Fri 06:00-10:00 UTC peak
  Date.UTC(2026, 0, 7, 12), // Wed, off-peak
  Date.UTC(2026, 0, 10, 7), // Sat
];

// ─── Types ───────────────────────────────────────────────────────────────────

/** One point of the mask axis: which workers are available, and what headroom
 *  the fleet reports for each. The headroom map is also the DecisionView's
 *  `headroom`, so a `min-headroom` assertion reads the mask's numbers. */
export interface GridMask {
  name: string;
  availability: Record<string, boolean>;
  headroom: Record<string, number | 'unknown'>;
}

export interface GridInput {
  proposed: PaConfig;
  current: PaConfig;
  assertions: Assertion[];
  policyText: string;
  dropsLegacyPeak: { quote: string } | null;
  /** Optional live maps → the ML mask. Absent = no live cell. */
  liveAvailability?: Map<string, boolean>;
  liveHeadroom?: Map<string, number | 'unknown'>;
  profiles: MergedProfiles;
  /** The cap clock only. Every timestamp the grid reasons about comes from the
   *  time axis, never from this. */
  nowMs: () => number;
  /** Test seam for §2.18's two caps; absent = the pinned values. */
  caps?: { maxCells?: number; maxMs?: number };
}

export interface GridReport {
  cells: number;
  passed: boolean;
  aborted?: 'cells' | 'time';
  failed: Array<{ assertionId: string; cellKey: string; chosen?: string; chain: string[] }>;
  unresolvable: string[];
  a0b?: 'legacy-peak-dropped';
  counts: { routed: number; failOpen: number; rung2: number };
}

/** One planned cell. `chainPName`/`incumbent` are the axis labels the cellKey
 *  renders; `key` is the §2.6 cellKey itself. */
interface GridCell {
  at: Date;
  tier: CapabilityTier;
  score: EffortScore;
  mask: GridMask;
  chainP: Record<string, number>;
  chainPName: string;
  incumbent?: string;
  key: string;
}

// ─── Helpers ─────────────────────────────────────────────────────────────────

function distinctTableWorkers(table: readonly ModelRouterPolicyRow[] | undefined): string[] {
  const out: string[] = [];
  for (const row of table ?? []) {
    if (row && typeof row.worker === 'string' && !out.includes(row.worker)) out.push(row.worker);
  }
  return out;
}

/** The first (chronologically) matching day of the week starting Sunday
 *  2026-01-04, at `startHour`. A window the parser could not read is skipped by
 *  the caller; an unreadable day list never invents a point. */
function firstMatchingDayMs(days: readonly number[], startHour: number | undefined): number | undefined {
  const usable = [...days]
    .filter((d) => Number.isInteger(d) && d >= 0 && d <= 6)
    .sort((a, b) => a - b);
  const day = usable[0];
  if (day === undefined || !Number.isInteger(startHour)) return undefined;
  return WEEK_START_UTC + day * 86_400_000 + (startHour as number) * 3_600_000;
}

/**
 * §2.6's time axis: the three pinned points, plus for every proposed
 * `cost_tier.rules` rule and for an explicitly proposed `peak_window_utc`, the
 * first matching day of the week starting `2026-01-04T00:00Z` at the window's
 * `start_hour`. Deduped, sorted, capped at 12.
 */
export function gridTimePoints(cfg: PaConfig): Date[] {
  const stamps = new Set<number>(BASE_TIME_POINTS_MS);
  for (const rule of cfg.cost_tier?.rules ?? []) {
    const window = rule?.window;
    if (!window || !Array.isArray(window.days) || window.days.length === 0) continue;
    const at = firstMatchingDayMs(window.days, window.start_hour);
    if (at !== undefined) stamps.add(at);
  }
  const peak = cfg.cost_tier?.peak_window_utc;
  if (peak && Array.isArray(peak.days) && peak.days.length > 0) {
    const at = firstMatchingDayMs(peak.days, peak.start_hour);
    if (at !== undefined) stamps.add(at);
  }
  return [...stamps]
    .sort((a, b) => a - b)
    .slice(0, TIME_POINTS_MAX)
    .map((ms) => new Date(ms));
}

/** §2.6's chainP axis: neutral (`1/k` each) or favour(w) (w `0.9`, the rest
 *  `0.1/(k−1)`). With no table worker there is no chain to be confident about. */
export function gridChainProbabilities(workers: readonly string[], favour?: string): Record<string, number> {
  const k = workers.length;
  if (k === 0) return {};
  if (favour === undefined) {
    const share = 1 / k;
    return Object.fromEntries(workers.map((w) => [w, share]));
  }
  const rest = k - 1;
  const share = rest > 0 ? 0.1 / rest : 0;
  return Object.fromEntries(workers.map((w) => [w, w === favour ? 0.9 : share]));
}

/**
 * §2.6's `ask` seam: a fixed answer in the `extAsk` shape of
 * `model-router-classifier.test.ts` — the need answers carry the cell's own
 * tier/score, and the chain answer's choice is the argmax of the cell's chainP
 * with those probabilities attached. Every answer is stamped `type: 'choice'`
 * because that is the classifier's parser gate for the chain probabilities.
 */
export function gridAsk(
  tier: CapabilityTier,
  score: number,
  chainP: Record<string, number>,
): (req: TypeSafeRequest, opts: AskOptions) => Promise<TypeSafeResult> {
  let argmax: string | undefined;
  let best = Number.NEGATIVE_INFINITY;
  for (const [worker, p] of Object.entries(chainP)) {
    if (typeof p === 'number' && p > best) {
      best = p;
      argmax = worker;
    }
  }
  const answers: Record<string, TypeSafeAnswer> = {
    tier: { type: 'choice', choice: tier, probabilities: {}, confidence: 0.9 },
    score: { type: 'choice', choice: String(score), probabilities: {}, confidence: 0.9 },
    chain: { type: 'choice', choice: argmax ?? '', probabilities: chainP, confidence: 0.9 },
  };
  return async (): Promise<TypeSafeResult> => ({
    ok: true,
    answers,
    usage: { inputTokens: 0, outputTokens: 0 },
    latencyMs: 0,
    status: 200,
    retries: 0,
  });
}

function headroomMap(workers: readonly string[], value: number | 'unknown'): Record<string, number | 'unknown'> {
  return Object.fromEntries(workers.map((w) => [w, value]));
}

function availabilityMap(workers: readonly string[], value: boolean | ((w: string) => boolean)): Record<string, boolean> {
  const fn = typeof value === 'boolean' ? () => value : value;
  return Object.fromEntries(workers.map((w) => [w, fn(w)]));
}

/** §2.6's mask axis. MH(w) always exists: scoring always runs, so a mask can
 *  exercise every `min-headroom` assertion. */
export function gridMasks(input: GridInput, workers: readonly string[]): GridMask[] {
  const masks: GridMask[] = [
    { name: 'M0', availability: availabilityMap(workers, true), headroom: headroomMap(workers, 'unknown') },
    { name: 'M1', availability: availabilityMap(workers, true), headroom: headroomMap(workers, 1) },
  ];
  for (const w of workers) {
    masks.push({
      name: `MU(${w})`,
      availability: availabilityMap(workers, (x) => x !== w),
      headroom: headroomMap(workers, 'unknown'),
    });
  }
  const scoring = resolveScoring(input.proposed.model_router?.scoring);
  for (const w of workers) {
    masks.push({
      name: `MH(${w})`,
      availability: availabilityMap(workers, true),
      headroom: Object.fromEntries(
        workers.map((x) => [x, x === w ? scoring.minHeadroom(w) - 0.01 : 1] as const),
      ),
    });
  }
  if (input.liveAvailability || input.liveHeadroom) {
    const liveAv = input.liveAvailability ?? new Map<string, boolean>();
    const liveHead = input.liveHeadroom ?? new Map<string, number | 'unknown'>();
    masks.push({
      name: 'ML',
      availability: Object.fromEntries(workers.map((w) => [w, liveAv.get(w) !== false])),
      headroom: Object.fromEntries(workers.map((w) => [w, liveHead.get(w) ?? 'unknown'] as const)),
    });
  }
  return masks;
}

// ─── The decision view (§2.5) ────────────────────────────────────────────────

/**
 * Build the §2.5 `DecisionView` for one grid cell: the router's result plus the
 * shadow record it emitted, reduced to what an assertion can judge.
 *
 * `demoted` is the active constraint demotes at `at`
 * (`constraintSetsAt(resolveConstraintRules(cfg), at).demoted`) UNIONED with the
 * record's `headroomDemoted` — the two halves are the router's own, so the view
 * can never disagree with the decision it describes. `headroom` is the mask's
 * map, which is what the fleet reported for this cell.
 *
 * The fifth parameter is the cell context (its time and its need). It cannot be
 * derived from the result: `RouteTurnResult.tier`/`score` are optional, and the
 * time is not on the result at all.
 */
export function decisionViewFrom(
  result: RouteTurnResult,
  record: ShadowRecord | undefined,
  mask: GridMask,
  cfg: PaConfig,
  cell: { at: Date; tier: CapabilityTier; score: EffortScore },
): DecisionView {
  const demoted = new Set<string>(constraintSetsAt(resolveConstraintRules(cfg), cell.at).demoted);
  for (const worker of record?.headroomDemoted ?? []) demoted.add(worker);
  const chosen = result.chosen;
  return {
    at: cell.at,
    tier: cell.tier,
    score: cell.score,
    chain: (result.chain ?? []).map((entry) => entry.worker),
    ...(chosen ? { chosen: { worker: chosen.worker, effort: chosen.effort } } : {}),
    reason: result.reason,
    sticky: record?.sticky === true,
    demoted,
    headroom: { ...mask.headroom },
  };
}

// ─── Cell planning ───────────────────────────────────────────────────────────

/** A0a runs on M0 / neutral / no-incumbent cells only. */
function isA0aCell(cell: GridCell): boolean {
  return cell.mask.name === 'M0' && cell.chainPName === 'neutral' && cell.incumbent === undefined;
}

/** RP-C13: a soft assertion is judged only on a fresh resolve of the TABLE's
 *  own order — neutral, no incumbent, and one of the two all-available masks. */
function isSoftCell(cell: GridCell): boolean {
  return cell.chainPName === 'neutral' && cell.incumbent === undefined && (cell.mask.name === 'M0' || cell.mask.name === 'M1');
}

/** §2.6's cellKey: `<tier>/<score>/<timeISO>/<mask>/<chainP>/<incumbent|->`. */
function cellKey(cell: { tier: string; score: number; at: Date; mask: GridMask; chainPName: string; incumbent?: string }): string {
  return `${cell.tier}/${cell.score}/${cell.at.toISOString()}/${cell.mask.name}/${cell.chainPName}/${cell.incumbent ?? '-'}`;
}

/**
 * The whole grid, lazily, in a fixed order: variant (mask, then chainP, then
 * incumbent) outside, need inside. Lazy so the caps can stop the plan without
 * materialising tens of thousands of cells.
 */
function* planCells(
  masks: readonly GridMask[],
  workers: readonly string[],
  times: readonly Date[],
): Generator<GridCell> {
  for (const mask of masks) {
    const chains: Array<{ name: string; probabilities: Record<string, number> }> = [
      { name: 'neutral', probabilities: gridChainProbabilities(workers) },
      ...workers.map((w) => ({ name: `favour(${w})`, probabilities: gridChainProbabilities(workers, w) })),
    ];
    for (const chain of chains) {
      // Incumbents exist only on the neutral pass of the two all-available
      // masks (§2.6): a sticky keep off a partial mask would be measuring the
      // mask, not the policy.
      const incumbents: Array<string | undefined> =
        chain.name === 'neutral' && (mask.name === 'M0' || mask.name === 'M1')
          ? [undefined, ...workers]
          : [undefined];
      for (const incumbent of incumbents) {
        for (const tier of TIERS) {
          for (const score of SCORES) {
            for (const at of times) {
              const partial = { tier, score, at, mask, chainPName: chain.name, incumbent };
              yield { ...partial, chainP: chain.probabilities, key: cellKey(partial) };
            }
          }
        }
      }
    }
  }
}

// ─── The grid ────────────────────────────────────────────────────────────────

function pushFailed(report: GridReport, entry: GridReport['failed'][number]): void {
  if (report.failed.length < FAILED_MAX) report.failed.push(entry);
}

function pushUnresolvable(report: GridReport, cellKeyValue: string): void {
  if (report.unresolvable.length < UNRESOLVABLE_MAX) report.unresolvable.push(cellKeyValue);
}

/**
 * §2.6's `runPolicyGrid`. Resolves a `GridReport`; it never throws on a policy
 * problem — every problem is a verdict in the report, and `passed` is the only
 * thing a caller needs to gate an apply on.
 */
export async function runPolicyGrid(input: GridInput): Promise<GridReport> {
  const report: GridReport = {
    cells: 0,
    passed: false,
    failed: [],
    unresolvable: [],
    counts: { routed: 0, failOpen: 0, rung2: 0 },
  };
  const maxCells = input.caps?.maxCells ?? GRID_MAX_CELLS;
  const maxMs = input.caps?.maxMs ?? GRID_MAX_MS;
  const startedAt = input.nowMs();

  // A0b — config-level, once per run. RP10's `checkLegacyPeak` owns the rule;
  // this only surfaces its verdict.
  if (checkLegacyPeak(input.current, input.proposed, input.policyText, input.dropsLegacyPeak) === 'legacy-peak-dropped') {
    report.a0b = 'legacy-peak-dropped';
  }

  // A proposed config with no `model_router` block has no table: fail CLOSED
  // through the router's own `no-table` fail-open, which A0a reports as
  // unresolvable rather than inventing a verdict of its own.
  const routerConfig: ModelRouterConfig = input.proposed.model_router ?? { table: [] };
  const table = routerConfig.table ?? [];
  const workers = distinctTableWorkers(table);
  const masks = gridMasks(input, workers);
  const times = gridTimePoints(input.proposed);
  const workerNames = (input.proposed.workers ?? []).map((w) => w.name).filter((n): n is string => typeof n === 'string');
  const baselineWorker = table[0]?.worker ?? workers[0] ?? '';

  for (const cell of planCells(masks, workers, times)) {
    // Caps are checked BETWEEN cells: a cell that already ran is counted, and
    // the run stops before doing work it cannot afford to check.
    if (report.cells >= maxCells) {
      report.aborted = 'cells';
      break;
    }
    if (input.nowMs() - startedAt > maxMs) {
      report.aborted = 'time';
      break;
    }

    const sink: ShadowRecord[] = [];
    const result = await routeTurn({
      topicKey: `grid:${cell.key}`,
      store: 'skill',
      threadId: 'grid',
      conversationKey: 'grid',
      text: 'routing policy grid cell',
      textSource: 'turn-text',
      pinPresent: false,
      baselineWorker,
      config: routerConfig,
      costTier: input.proposed.cost_tier,
      workerNames,
      now: cell.at,
      readContext: () => undefined,
      readEffortHistory: () => [],
      ask: gridAsk(cell.tier, cell.score, cell.chainP),
      availability: async (worker: string) => cell.mask.availability[worker] !== false,
      fleet: async () => ({
        atMs: cell.at.getTime(),
        headroom: new Map(Object.entries(cell.mask.headroom)),
        profiles: input.profiles,
      }),
      incumbentWorker: cell.incumbent,
      shadowSink: (record: ShadowRecord) => {
        sink.push(record);
      },
    });
    report.cells += 1;

    if (result.reason.startsWith('rung2:')) report.counts.rung2 += 1;
    else if (result.outcome === 'routed') report.counts.routed += 1;
    else report.counts.failOpen += 1;

    // A0a — every M0/neutral/no-incumbent cell must have resolved.
    if (isA0aCell(cell) && result.outcome !== 'routed') pushUnresolvable(report, cell.key);

    if (input.assertions.length === 0) continue;
    const view = decisionViewFrom(result, sink[sink.length - 1], cell.mask, input.proposed, cell);
    for (const assertion of input.assertions) {
      if (assertion.strength === 'soft' && !isSoftCell(cell)) continue;
      const evaluation = evaluateAssertion(assertion, view);
      if (!evaluation.evaluated || !evaluation.violated) continue;
      pushFailed(report, {
        assertionId: assertion.id,
        cellKey: cell.key,
        ...(result.chosen ? { chosen: result.chosen.worker } : {}),
        chain: view.chain,
      });
    }
  }

  report.passed =
    report.failed.length === 0 && report.unresolvable.length === 0 && !report.a0b && !report.aborted;
  return report;
}