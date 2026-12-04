// Skill-run dispatch decision (unified-routing-brain phase A, WP-A7, SPEC §4.8).
//
// ONE answer to "which worker runs this skill?" for every LLM-worker `pa run`
// and every catchup-scheduled run, taken from the SAME brain (`routeTurn`) the
// Telegram and PWA realizers ask, so a skill cannot keep a private ladder.
// The frontmatter `worker:` is an INCUMBENT HINT: routeTurn keeps it only while
// it fits the classified need, is available and is not demoted. It decides
// outright only as a hard pin, under an explicit `pa run --worker`, or while
// the router cannot decide (no block).
//
// Load-bearing rules:
//   * EVERY decision word comes from deriveRoutingDecision — no word literal.
//   * NEVER THROWS. A brain that cannot answer must still leave the skill
//     running: fail-open -> rung 3 (floorChain, table rank) -> the frontmatter
//     worker (today's path) as the last resort.
//   * NO constraint-rule logic here: runWithFailover partitions demotes AFTER
//     candidateOrder and skips bans per attempt, and routeTurn filters its
//     chain, so an order built without the rule sets runs the same attempts.
//   * No cache: one ask per LLM-worker skill dispatch (SPEC §4.8 decision 5).

import type { ModelRouterConfig, PaConfig, SkillFrontmatter } from '../../types.js';
import { logger } from '../log.js';
import { redactSecrets } from '../redact.js';
import { deriveRoutingDecision } from '../routing-provenance.js';
import type { RoutingDecisionWord } from '../routing-provenance.js';
import { resolveSkillClassificationText } from './classification-text.js';
import type { DispatchBag } from './dispatch-hops.js';
import { floorChain } from './floor.js';
import type { FloorHealth } from './floor.js';
import { loadModelResolutionDeps } from './model-resolution.js';
import { routeTurn } from './router.js';
import type { RouteTurnInput, RouteTurnResult } from './router.js';

/** S24: a skill run's router identity (shadow topicKey and ratchet key). */
export function skillRouteKey(skillName: string): string {
  return `skill:${skillName}`;
}

export interface SkillDispatchInput {
  skillName: string;
  frontmatter: Pick<SkillFrontmatter, 'worker' | 'worker_pin' | 'no_fallback' | 'description' | 'trigger_description'>;
  /** skill.prompt — the body BEFORE pa's runtime blocks are appended. */
  body: string;
  /** --prompt-args and the bridged `--` args, '\n'-joined; absent when none. */
  runArgs?: string;
  /** `pa run --worker <name>` — an explicit operator command. */
  commandWorker?: string;
  config: Pick<PaConfig, 'workers' | 'model_router' | 'cost_tier'>;
  now?: Date;
  routeTurnFn?: typeof routeTurn;
  ask?: RouteTurnInput['ask'];
  availability?: RouteTurnInput['availability'];
  healthFn?: (workerNames: string[]) => Promise<ReadonlyMap<string, FloorHealth>>;
}

export interface SkillDispatchDecision {
  /** Phase A emits 'command' | 'rule' | 'floor' | 'router'. */
  decision: RoutingDecisionWord;
  /** Set iff decision is 'command' or 'rule': run.ts's preferred-worker arm runs it first. */
  preferredWorker?: string;
  /** Set iff decision is 'router' (chain + hops) or a rung-3 'floor' (hops: []). */
  bag?: DispatchBag;
  effortProj?: 'applied' | 'nearest' | 'recategorize';
  /** S25 vocabulary. */
  reason: string;
}

/** E2E seam (run.ts's `__runDeliveryTestOpts` pattern): a test driving the REAL
 *  runCommand cannot reach this function's arguments. Input fields win. */
export const __skillDispatchTestSeams: {
  ask?: RouteTurnInput['ask'];
  healthFn?: SkillDispatchInput['healthFn'];
} = {};

/** Today's path: `rule` + the frontmatter worker when there is one, else `floor`. */
function todayPath(worker: string | undefined, reason: string): SkillDispatchDecision {
  return {
    decision: deriveRoutingDecision({ command: false, routed: false, applied: false, pinned: worker !== undefined }),
    ...(worker !== undefined ? { preferredWorker: worker } : {}),
    reason,
  };
}

async function defaultHealth(workerNames: string[]): Promise<ReadonlyMap<string, FloorHealth>> {
  const { availabilityHealthSnapshot } = await import('../worker-availability.js');
  return availabilityHealthSnapshot(workerNames);
}

export async function decideSkillDispatch(input: SkillDispatchInput): Promise<SkillDispatchDecision> {
  const worker =
    typeof input.frontmatter.worker === 'string' && input.frontmatter.worker.trim() !== ''
      ? input.frontmatter.worker.trim()
      : undefined;
  try {
    // 1. An explicit operator command decides; no ask.
    if (input.commandWorker) {
      return {
        decision: deriveRoutingDecision({ command: true, routed: false, applied: false }),
        preferredWorker: input.commandWorker,
        reason: 'cli-worker',
      };
    }
    // 2. A hard pin decides; no ask (S21).
    if (worker !== undefined && (input.frontmatter.worker_pin === 'hard' || input.frontmatter.no_fallback === true)) {
      return todayPath(worker, 'hard-pin');
    }
    // 2b. A manual_only worker named by the skill decides outright; no ask.
    //     The router's chain can never carry a manual_only worker (automatic
    //     traffic — runWithFailover's eligibility gate), so "deprecating" this
    //     pin cannot demote the pick to a better-ranked alternative: the only
    //     thing it can do is make the one worker that may legally run this
    //     skill unreachable (the 2026-11-29 skillpin defect: update-brain ran
    //     claude→devin→opencode→kilo and then skipped zclaude as "manual_only
    //     (not explicitly selected)"). An explicit frontmatter name IS the
    //     selection the manual_only contract requires (workers.ts
    //     autoDispatchEligibility). Auto-pickable workers keep the incumbent-
    //     hint semantics below — the router still overrides those.
    if (
      worker !== undefined &&
      (input.config.workers ?? []).find((w) => w.name === worker)?.manual_only === true
    ) {
      return todayPath(worker, 'manual-only-pin');
    }
    // 3. No brain configured: today's path, no ask.
    const mr: ModelRouterConfig | undefined = input.config.model_router;
    if (!mr) return todayPath(worker, 'no-block');

    // 4. The block exists: ASK. The router decides; a frontmatter pin never
    //    steers a router-decided run (the worker rides as the incumbent hint).
    const workers = input.config.workers ?? [];
    const workerNames = workers.map((w) => w.name);
    const key = skillRouteKey(input.skillName);
    const classified = resolveSkillClassificationText({
      name: input.skillName,
      ...(input.frontmatter.description ? { description: input.frontmatter.description } : {}),
      ...(input.frontmatter.trigger_description ? { triggerDescription: input.frontmatter.trigger_description } : {}),
      body: input.body,
      ...(input.runArgs ? { runArgs: input.runArgs } : {}),
    });
    const ask = input.ask ?? __skillDispatchTestSeams.ask;
    const result: RouteTurnResult = await (input.routeTurnFn ?? routeTurn)({
      topicKey: key,
      store: 'skill',
      threadId: input.skillName,
      conversationKey: key,
      // The ask is an egress path: the skill body and its arguments leave the
      // machine, so they are secret-redacted first (root rule).
      text: redactSecrets(classified.text) as string,
      textSource: classified.source,
      topic: { name: input.skillName },
      pinPresent: false,
      baselineWorker: worker ?? workers.find((w) => !w.manual_only)?.name ?? 'none',
      ...(worker !== undefined ? { incumbentWorker: worker } : {}),
      config: mr,
      ...(input.config.cost_tier ? { costTier: input.config.cost_tier } : {}),
      workerNames,
      now: input.now ?? new Date(),
      ...(ask ? { ask } : {}),
      ...(input.availability ? { availability: input.availability } : {}),
    });

    // 5. Routed: the router's chain + per-hop tunables.
    const chainWorkers = Array.from(new Set((result.chain ?? []).map((c) => c.worker).filter((w) => w.length > 0)));
    if (result.outcome === 'routed' && chainWorkers.length > 0) {
      const proj = result.chosen?.outcome;
      return {
        decision: deriveRoutingDecision({ command: false, routed: true, applied: true }),
        bag: { candidateOrder: chainWorkers, hops: result.hops ?? chainWorkers.map((w) => ({ worker: w })) },
        ...(proj === 'applied' || proj === 'nearest' || proj === 'recategorize' ? { effortProj: proj } : {}),
        reason: 'skills-live',
      };
    }

    // 6. Fail-open: rung 3 — the table-rank floor, order only.
    //    The seam deps ride the floorChain call (SPEC 2026-10-29 WP1.5); the
    //    pick's model is not consumed here (hops stay []), so this wiring is
    //    inert until the model rides — the call site is seam-aware either way.
    let floorWorkers: string[] = [];
    try {
      const health = await (input.healthFn ?? __skillDispatchTestSeams.healthFn ?? defaultHealth)(workerNames);
      floorWorkers = floorChain({ table: mr.table ?? [], workers, health }, loadModelResolutionDeps()).map((p) => p.worker);
    } catch {
      floorWorkers = [];
    }
    if (floorWorkers.length > 0) {
      return {
        decision: deriveRoutingDecision({ command: false, routed: false, applied: false }),
        bag: { candidateOrder: floorWorkers, hops: [] },
        reason: `rung3:${result.reason}`,
      };
    }
    // 7. Empty floor: the frontmatter worker, today's path, is the last resort.
    return todayPath(worker, `rung3-empty:${result.reason}`);
  } catch (err) {
    // Fail-open stays the answer, but the S25 reason vocabulary has no room for
    // the cause: without this line an internal bug reads as a bare "(error)" in
    // the S26 decision log and every skill quietly runs the frontmatter path.
    try {
      logger.warn('skill-dispatch', `decision for ${input.skillName} failed open: ${err instanceof Error ? err.message : String(err)}`, { skill: input.skillName });
    } catch {
      // a logging fault must never undo the fail-open
    }
    return todayPath(worker, 'error');
  }
}
