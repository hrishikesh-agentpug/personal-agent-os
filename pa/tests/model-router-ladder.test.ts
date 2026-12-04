// WP-C3a — rungs 1 and 2 of the fallback ladder (unified routing brain, phase C,
// SPEC §4.4). Case ids L1..L9 (+ L6b), taken from the spec's table.
//
// Seams only, no live state: the `ask` stub is the classifier test's `extAsk`
// pattern, `availability` is constant-true, `readContext` returns undefined,
// `readEffortHistory` returns [], and the ladder's three injection points
// (`healthFn`, `acquireJudgeSlotFn`, `judgeAskFactory`) are stubs. The shadow
// file lives in a per-test temp PA_HOME, so no assertion here can read the
// operator's `~/.pa/model-router-shadow.jsonl`, and no judge slot is ever
// taken from the real blackboard.

import { describe, it, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { routeTurn } from '../src/lib/model-router/router.js';
import type { RouteTurnInput, RouteTurnResult } from '../src/lib/model-router/router.js';
import {
  describeServingRung,
  floorHops,
  floorPlacementKey,
  recordFloorMetering,
  resolveFloorChain,
  routeTurnWithJudge,
} from '../src/lib/model-router/ladder.js';
import type { LadderConfig } from '../src/lib/model-router/ladder.js';
import type { FloorHealth, FloorPick } from '../src/lib/model-router/floor.js';
import type { ShadowRecord } from '../src/lib/model-router/shadow.js';
import type { JudgeAskFn } from '../src/lib/model-router/judge-ask.js';
import type { CostTierConfig, ModelRouterConfig } from '../src/types.js';
import type { AskOptions, TypeSafeAnswer, TypeSafeRequest, TypeSafeResult } from '../src/lib/typesafe-client.js';
import { createTempPaHome, cleanup } from './helpers.js';

process.env.PA_NOTIFY_DISABLED = '1';

let home = '';
beforeEach(async () => {
  home = await createTempPaHome();
});
afterEach(async () => {
  if (home) await cleanup(home);
});

const shadowPath = (): string => join(home, 'shadow.jsonl');

/** Every shadow line, oldest first. */
function shadowLines(): ShadowRecord[] {
  const p = shadowPath();
  if (!existsSync(p)) return [];
  return readFileSync(p, 'utf8')
    .split('\n')
    .filter((l) => l.trim().length > 0)
    .map((l) => JSON.parse(l) as ShadowRecord);
}

/** Every shadow line's `reason`, oldest first. */
function shadowReasons(): string[] {
  return shadowLines().map((r) => r.reason);
}

const TABLE: ModelRouterConfig['table'] = [
  { worker: 'wa', max_tier: 'quick_lookup', max_score: 2 },
  { worker: 'wb', model: 'mb', max_tier: 'standard', max_score: 3 },
  { worker: 'wc', max_tier: 'rich_toolchain', max_score: 5 },
];

const WORKERS = [{ name: 'wa' }, { name: 'wb' }, { name: 'wc' }];

function mr(over: Partial<ModelRouterConfig> = {}): ModelRouterConfig {
  return {
    table: TABLE,
    shadow_path: shadowPath(),
    ladder: { judge_fallback: { timeout_ms: 90000, max_concurrent: 2 } },
    ...over,
  } as ModelRouterConfig;
}

function input(over: Partial<RouteTurnInput> = {}): RouteTurnInput {
  return {
    topicKey: '-1001234567890_5001',
    store: 'telegram',
    threadId: '5001',
    conversationKey: '-1001234567890_5001',
    text: 'x',
    textSource: 'turn-text',
    pinPresent: false,
    baselineWorker: 'wa',
    config: mr(),
    workerNames: ['wa', 'wb', 'wc'],
    now: new Date(),
    availability: async () => true,
    readContext: () => undefined,
    readEffortHistory: () => [],
    ...over,
  };
}

/** The ONE `block` every ladder case passes: the same object goes in as BOTH
 *  `input.config` and `LadderConfig.model_router` (spec §4.4 call-contract 3b)
 *  — the judge must be picked from the very block `routeTurn` decides against,
 *  so a second copy is exactly the disagreement 3b rules out. */
function ladderCfg(block: ModelRouterConfig = mr()): LadderConfig {
  return { model_router: block, workers: WORKERS };
}

/** The classifier test's `extAsk`: tier + score plus arbitrary extra answers,
 *  bypassing the client's strict all-questions validation the way a model that
 *  answers only some questions would. */
function extAsk(
  extra: Record<string, { choice: string; probabilities?: Record<string, number>; confidence?: number }>,
  delayMs = 0,
): JudgeAskFn {
  return async (_req: TypeSafeRequest, _opts: AskOptions): Promise<TypeSafeResult> => {
    if (delayMs > 0) await new Promise((r) => setTimeout(r, delayMs));
    const answers: Record<string, TypeSafeAnswer> = {
      tier: { type: 'choice', choice: 'standard', probabilities: {}, confidence: 0.9 },
      score: { type: 'choice', choice: '3', probabilities: {}, confidence: 0.9 },
      ...Object.fromEntries(
        Object.entries(extra).map(([id, a]) => [
          id,
          { type: 'choice', choice: a.choice, probabilities: a.probabilities ?? {}, confidence: a.confidence ?? 0.8 },
        ]),
      ),
    };
    return {
      ok: true,
      answers,
      usage: { inputTokens: 10, outputTokens: 5 },
      latencyMs: 1,
      status: 200,
      retries: 0,
    };
  };
}

const CHAIN = { choice: 'wb', probabilities: { wb: 0.7, wc: 0.2, wa: 0.1 }, confidence: 0.8 };
/** A rung-1 ask that classifies (standard / 3, wb first). */
const ANSWERS: JudgeAskFn = extAsk({ chain: CHAIN });
/** A rung-1 ask that fails open — no key, open breaker, timeout, HTTP error. */
const DOWN: JudgeAskFn = (): Promise<TypeSafeResult> =>
  Promise.resolve({ ok: false, error: 'network', latencyMs: 0, retries: 0 });

const healthy = async (names: string[]): Promise<ReadonlyMap<string, FloorHealth>> =>
  new Map(names.map((n) => [n, { isCoolingDown: false, consecutiveFailures: 0 }]));

function slotSpy(): { slot: () => Promise<{ index: number; release: () => Promise<void> }>; releases: () => number } {
  let released = 0;
  return {
    slot: async () => ({
      index: 1,
      release: async () => {
        released += 1;
      },
    }),
    releases: () => released,
  };
}

function factorySpy(ask: JudgeAskFn) {
  const seen: Array<{ pick: FloorPick; timeoutMs: number; slotIndex: number }> = [];
  const fn = (pick: FloorPick, timeoutMs: number, slotIndex: number): JudgeAskFn => {
    seen.push({ pick, timeoutMs, slotIndex });
    return ask;
  };
  return { fn, seen, calls: () => seen.length };
}

const delay = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms));

describe('L1 - router.ts: the reason prefix rides the return AND the shadow line', () => {
  it('prefixes both; an absent prefix leaves both byte-identical', async () => {
    const prefixed = await routeTurn({ ...input(), ask: DOWN, reasonPrefix: 'rung2:' });
    assert.equal(prefixed.reason, 'rung2:classify-failed');
    assert.equal(shadowReasons()[shadowReasons().length - 1], 'rung2:classify-failed');

    const plain = await routeTurn({ ...input(), ask: DOWN });
    assert.equal(plain.reason, 'classify-failed');
    assert.equal(shadowReasons()[shadowReasons().length - 1], 'classify-failed');
  });
});

describe('L2 - a rung 1 that routed never reaches rung 2', () => {
  it('rung 1, routed, and the judge-ask factory is never called', async () => {
    const block = mr();
    const factory = factorySpy(ANSWERS);
    const out = await routeTurnWithJudge(input({ ask: ANSWERS, config: block }), ladderCfg(block), 'full', {
      healthFn: healthy,
      acquireJudgeSlotFn: async () => ({ index: 1, release: async () => {} }),
      judgeAskFactory: factory.fn,
    });

    assert.equal(out.rung, 1);
    assert.equal(out.result.outcome, 'routed');
    assert.equal(out.rung2Skipped, undefined);
    assert.equal(factory.calls(), 0, 'a judge costs a worker run — it must not be spent on a routed turn');
  });
});

describe('L3 - classify-failed hands the same question set to ONE judge worker', () => {
  it('rung 2 decides, the judge is the first healthy table row, and its slot frees when the dispatch settles', async () => {
    const block = mr();
    const factory = factorySpy(ANSWERS);
    const slot = slotSpy();
    const out = await routeTurnWithJudge(input({ ask: DOWN, config: block }), ladderCfg(block), 'full', {
      healthFn: healthy,
      acquireJudgeSlotFn: slot.slot,
      judgeAskFactory: factory.fn,
    });

    assert.equal(out.rung, 2);
    assert.equal(out.rung1Reason, 'classify-failed');
    assert.equal(out.result.outcome, 'routed');
    assert.equal(out.result.chosen?.worker, 'wb', 'the judge answered through the same validator and resolve');
    assert.deepEqual(factory.seen, [{ pick: { worker: 'wa' }, timeoutMs: 90000, slotIndex: 1 }]);

    await new Promise((r) => setImmediate(r));
    assert.equal(slot.releases(), 1, 'the slot is held until the judge dispatch settles, then released once');

    const reasons = shadowReasons();
    assert.equal(reasons.length, 2, 'rung 1 and rung 2 each meter their own line');
    assert.equal(reasons[0], 'classify-failed');
    assert.ok(reasons[1].startsWith('rung2:'), `rung 2's line is countable apart from a TypeSafe one, got ${reasons[1]}`);
  });
});

describe('L3b - an absent ladder block takes the default judge fallback', () => {
  it('rung 2 still answers, with the default 90000 ms budget', async () => {
    const block = mr();
    delete (block as { ladder?: unknown }).ladder;
    const factory = factorySpy(ANSWERS);
    const out = await routeTurnWithJudge(input({ ask: DOWN, config: block }), ladderCfg(block), 'full', {
      healthFn: healthy,
      acquireJudgeSlotFn: slotSpy().slot,
      judgeAskFactory: factory.fn,
    });
    assert.equal(out.rung, 2);
    assert.equal(out.result.outcome, 'routed');
    assert.deepEqual(factory.seen, [{ pick: { worker: 'wa' }, timeoutMs: 90000, slotIndex: 1 }]);
  });
});

describe('L4 - only classify-failed triggers rung 2 (C-D16)', () => {
  it('a nothing-available fail-open stays on rung 1 and never builds a judge ask', async () => {
    const factory = factorySpy(ANSWERS);
    const block = mr();
    const out = await routeTurnWithJudge(input({ config: block }), ladderCfg(block), 'full', {
      routeTurnFn: async (): Promise<RouteTurnResult> => ({ outcome: 'fail-open', reason: 'nothing-available' }),
      healthFn: healthy,
      acquireJudgeSlotFn: async () => ({ index: 1, release: async () => {} }),
      judgeAskFactory: factory.fn,
    });

    assert.equal(out.rung, 1);
    assert.equal(out.result.reason, 'nothing-available');
    assert.equal(factory.calls(), 0);
  });
});

describe('L5 - a destination never spawns a judge (C-D8)', () => {
  it("mode 'no-judge' skips rung 2 with reason 'destination'", async () => {
    const block = mr();
    const factory = factorySpy(ANSWERS);
    const out = await routeTurnWithJudge(input({ ask: DOWN, config: block }), ladderCfg(block), 'no-judge', {
      healthFn: healthy,
      acquireJudgeSlotFn: async () => ({ index: 1, release: async () => {} }),
      judgeAskFactory: factory.fn,
    });

    assert.equal(out.rung, 1);
    assert.equal(out.rung2Skipped, 'destination');
    assert.equal(factory.calls(), 0);
  });
});

describe('L7 - no eligible judge worker', () => {
  it('every worker cooling down -> no-judge-worker', async () => {
    const block = mr();
    const factory = factorySpy(ANSWERS);
    const out = await routeTurnWithJudge(input({ ask: DOWN, config: block }), ladderCfg(block), 'full', {
      healthFn: async (names: string[]) =>
        new Map(names.map((n) => [n, { isCoolingDown: true, consecutiveFailures: 0 }])),
      acquireJudgeSlotFn: async () => ({ index: 1, release: async () => {} }),
      judgeAskFactory: factory.fn,
    });

    assert.equal(out.rung, 1);
    assert.equal(out.rung2Skipped, 'no-judge-worker');
    assert.equal(factory.calls(), 0);
  });
});

describe('L8 - every judge slot is held', () => {
  it('acquireJudgeSlot returns null -> judge-busy', async () => {
    const block = mr();
    const factory = factorySpy(ANSWERS);
    const out = await routeTurnWithJudge(input({ ask: DOWN, config: block }), ladderCfg(block), 'full', {
      healthFn: healthy,
      acquireJudgeSlotFn: async () => null,
      judgeAskFactory: factory.fn,
    });

    assert.equal(out.rung, 1);
    assert.equal(out.rung2Skipped, 'judge-busy');
    assert.equal(factory.calls(), 0);
  });
});

describe('L9 - a judge that overruns its race budget', () => {
  it("returns 'rung2:timeout' and keeps the slot until the dispatch settles", async () => {
    const block = mr();
    const factory = factorySpy(extAsk({ chain: CHAIN }, 300));
    const slot = slotSpy();
    const started = Date.now();
    const out = await routeTurnWithJudge(input({ ask: DOWN, config: block }), ladderCfg(block), 'full', {
      healthFn: healthy,
      acquireJudgeSlotFn: slot.slot,
      judgeAskFactory: factory.fn,
      raceTimeoutMs: 50,
    });

    assert.equal(out.rung, 2);
    assert.equal(out.result.outcome, 'fail-open');
    assert.equal(out.result.reason, 'rung2:timeout');

    while (Date.now() - started < 100) await delay(5);
    assert.equal(slot.releases(), 0, 'at 100 ms the judge dispatch is still running — the race gave up, the worker did not');

    const deadline = Date.now() + 2000;
    while (slot.releases() === 0 && Date.now() < deadline) await delay(20);
    assert.equal(slot.releases(), 1, 'the slot frees when the judge dispatch settles');
  });
});

// ---------------------------------------------------------------------------
// WP-C3b — rung 3 and its report (SPEC §4.5). Case ids L10..L14.
// ---------------------------------------------------------------------------

/** Four workers, `wa` manual-only, so the floor's three eligibility filters
 *  (manual-only, health, ban/demote) each have something to act on. */
const RUNG_WORKERS = [{ name: 'wa', manual_only: true }, { name: 'wb' }, { name: 'wc' }, { name: 'wd' }];

/** The same four workers with NO manual-only flag — `describeServingRung`'s
 *  cfg, whose `<floor>` must show what a plain install would serve. */
const SERVING_WORKERS = [{ name: 'wa' }, { name: 'wb' }, { name: 'wc' }, { name: 'wd' }];

/** wa, wb (with a model), wc, wd — config order IS rank. */
const RUNG_TABLE: ModelRouterConfig['table'] = [
  { worker: 'wa', max_tier: 'quick_lookup', max_score: 2 },
  { worker: 'wb', model: 'mb', max_tier: 'standard', max_score: 3 },
  { worker: 'wc', max_tier: 'rich_toolchain', max_score: 5 },
  { worker: 'wd', max_tier: 'rich_toolchain', max_score: 5 },
];

/** The always-active constraint-rule window SPEC §1 pins for every fixture. */
const ALWAYS_ON = { days: [0, 1, 2, 3, 4, 5, 6], start_hour: 0, end_hour: 24 };

function rules(action: 'ban' | 'demote', workers: string[]): CostTierConfig {
  return { rules: [{ workers, window: ALWAYS_ON, action }] };
}

/** A health snapshot where exactly `cooling` are cooling down. */
function healthOf(cooling: string[]): (names: string[]) => Promise<ReadonlyMap<string, FloorHealth>> {
  return async (names: string[]) =>
    new Map(names.map((n) => [n, { isCoolingDown: cooling.includes(n), consecutiveFailures: 0 }]));
}

/** `now` for the constraint-rule text: Monday 12:00 UTC, OUTSIDE the legacy
 *  z.ai peak window (Mon-Fri 06:00-10:00 UTC), so a fixture with no
 *  `cost_tier.rules` resolves to no active rule at any clock the suite runs. */
const NO_RULES_NOW = new Date('2026-09-28T12:00:00.000Z');

describe('L10 - resolveFloorChain: the deterministic rung-3 chain', () => {
  it('drops manual-only, cooling and banned rows; a demote only moves its worker to the tail', async () => {
    const block = mr({ table: RUNG_TABLE });
    const now = new Date();

    const banned: LadderConfig = { model_router: block, workers: RUNG_WORKERS, cost_tier: rules('ban', ['wc']) };
    assert.deepEqual(
      await resolveFloorChain(banned, now, { healthFn: healthOf(['wb']) }),
      [{ worker: 'wd' }],
      'wa is manual_only, wb is cooling and wc is banned — only wd survives',
    );

    const demoted: LadderConfig = { model_router: block, workers: RUNG_WORKERS, cost_tier: rules('demote', ['wc']) };
    assert.deepEqual(
      await resolveFloorChain(demoted, now, { healthFn: healthOf([]) }),
      [{ worker: 'wb', model: 'mb' }, { worker: 'wd' }, { worker: 'wc' }],
      'a demote is a reordering, never a removal: wc keeps its place in the chain at the tail',
    );

    assert.deepEqual(
      await resolveFloorChain(banned, now, {
        healthFn: async () => {
          throw new Error('health read failed');
        },
      }),
      [],
      'a faulting health read serves an empty chain — the floor never throws',
    );
  });
});

describe('L11 - recordFloorMetering: ONE shadow line per rung-3 floor decision', () => {
  it("writes 'fallback-spawn:<cause>' with the chosen worker, then 'fallback-empty' when nothing was eligible", () => {
    recordFloorMetering({
      shadowPath: shadowPath(),
      topicKey: '-1001234567890_5001',
      store: 'telegram',
      textSource: 'turn-text',
      baselineWorker: 'wa',
      pick: { worker: 'wb', model: 'mb' },
      cause: 'classify-failed',
      at: '2026-09-28T12:00:00.000Z',
    });
    recordFloorMetering({
      shadowPath: shadowPath(),
      topicKey: '-1001234567890_5002',
      store: 'voice-inbox',
      textSource: 'ledger-request',
      baselineWorker: 'wa',
      pinPresent: true,
      pick: undefined,
      cause: 'nothing-available',
      at: '2026-09-28T12:00:01.000Z',
    });

    const lines = shadowLines();
    assert.equal(lines.length, 2, 'exactly one line per floor decision — the D3 detector reads these unchanged');
    assert.equal(lines[0].reason, 'fallback-spawn:classify-failed');
    assert.deepEqual(lines[0].chosen, { worker: 'wb', model: 'mb' });
    assert.deepEqual(lines[0].baseline, { worker: 'wa' });
    assert.equal(lines[0].disagreement, true, 'the floor served wb where the baseline was wa');
    assert.equal(lines[0].pinPresent, false);
    assert.equal(lines[0].sticky, false);
    assert.equal(lines[1].reason, 'fallback-empty');
    assert.equal(lines[1].chosen, undefined);
    assert.equal(lines[1].disagreement, false, 'nothing eligible cannot disagree with the baseline');
    assert.equal(lines[1].pinPresent, true);
  });

  it('honours an injected writer instead of appending the default one', () => {
    const seen: ShadowRecord[] = [];
    const unused = join(home, 'never-written.jsonl');
    recordFloorMetering({
      shadowPath: unused,
      topicKey: '-1001234567890_5001',
      store: 'telegram',
      textSource: 'turn-text',
      baselineWorker: 'wa',
      pick: { worker: 'wb', model: 'mb' },
      cause: 'classify-failed',
      at: '2026-09-28T12:00:00.000Z',
      writeFn: (_path, rec) => {
        seen.push(rec);
      },
    });

    assert.equal(seen.length, 1);
    assert.equal(seen[0].reason, 'fallback-spawn:classify-failed');
    assert.equal(existsSync(unused), false, 'the seam REPLACES appendShadowRecord, it does not join it');
  });
});

describe('L12 - describeServingRung: the five routing rows SPEC §2.9 pins', () => {
  const HEALTHY = healthOf([]);
  const NOTHING_HEALTHY = healthOf(['wa', 'wb', 'wc', 'wd']);

  it('emits each case`s exact detail string', async () => {
    // 1 - no model_router block.
    assert.deepEqual(
      await describeServingRung({ workers: SERVING_WORKERS }, { typesafeConfiguredFn: () => true, healthFn: HEALTHY, now: NO_RULES_NOW }),
      {
        rung: 3,
        status: 'OK',
        detail:
          'rung 3 — no model_router block: workers run in configured order, skipping manual-only, cooling and banned ones; constraint rules in force: none',
      },
    );

    // 2 - empty table.
    const emptyTable = mr({ table: [] });
    assert.deepEqual(
      await describeServingRung({ model_router: emptyTable, workers: SERVING_WORKERS }, { typesafeConfiguredFn: () => true, healthFn: HEALTHY, now: NO_RULES_NOW }),
      { rung: 3, status: 'OK', detail: 'rung 3 — model_router.table is empty; constraint rules in force: none' },
    );

    // 3 - table, TypeSafe key present — this case carries the ban rule
    //     so the `<rules>` clause (and its effect on `<floor>`) is proven too.
    const live = mr({ table: RUNG_TABLE });
    assert.deepEqual(
      await describeServingRung(
        { model_router: live, cost_tier: rules('ban', ['wc']), workers: SERVING_WORKERS },
        { typesafeConfiguredFn: () => true, healthFn: HEALTHY, now: NO_RULES_NOW },
      ),
      {
        rung: 1,
        status: 'OK',
        detail: 'rung 1 — TypeSafe classifier; floor: wa, wb, wd; constraint rules in force: banned wc',
      },
    );

    // 4 - no key, a judge worker picked (the first healthy row).
    assert.deepEqual(
      await describeServingRung({ model_router: live, workers: SERVING_WORKERS }, { typesafeConfiguredFn: () => false, healthFn: HEALTHY, now: NO_RULES_NOW }),
      {
        rung: 2,
        status: 'OK',
        detail: 'rung 2 — TypeSafe key missing; backup judge wa; floor: wa, wb, wc; constraint rules in force: none',
      },
    );

    // 4b - no ladder block: the default judge fallback still serves rung 2.
    const noLadder = { ...live } as ModelRouterConfig;
    delete (noLadder as { ladder?: unknown }).ladder;
    assert.deepEqual(
      await describeServingRung({ model_router: noLadder, workers: SERVING_WORKERS }, { typesafeConfiguredFn: () => false, healthFn: HEALTHY, now: NO_RULES_NOW }),
      {
        rung: 2,
        status: 'OK',
        detail: 'rung 2 — TypeSafe key missing; backup judge wa; floor: wa, wb, wc; constraint rules in force: none',
      },
    );

    // 5 - no key, nothing healthy to judge or serve.
    assert.deepEqual(
      await describeServingRung({ model_router: live, workers: SERVING_WORKERS }, { typesafeConfiguredFn: () => false, healthFn: NOTHING_HEALTHY, now: NO_RULES_NOW }),
      {
        rung: 3,
        status: 'WARN',
        detail: 'rung 3 — TypeSafe key missing; the backup judge has no healthy worker; floor: none eligible; constraint rules in force: none',
      },
    );

  });
});

describe('L13 - floorPlacementKey: rung 3 placement in ladder order', () => {
  it('prefers an explicit continuation, then a keyword pin, then the origin, then the default', () => {
    assert.deepEqual(
      floorPlacementKey({ continuationTopic: '0_5', keywordPinKey: '0_4', originKey: '0_3', defaultKey: '0_0' }),
      { key: '0_5', basis: 'continuation' },
    );
    assert.deepEqual(floorPlacementKey({ keywordPinKey: '0_4', originKey: '0_3', defaultKey: '0_0' }), { key: '0_4', basis: 'keyword' });
    assert.deepEqual(floorPlacementKey({ originKey: '0_3', defaultKey: '0_0' }), { key: '0_3', basis: 'origin' });
    assert.deepEqual(floorPlacementKey({ defaultKey: '0_0' }), { key: '0_0', basis: 'default' });
    assert.equal(floorPlacementKey({}), undefined, 'nothing to route to is undefined, never an empty key');
  });
});

describe('L14 - floorHops: the floor chain as dispatch hops', () => {
  it('carries the model only where the table row names one', () => {
    assert.deepEqual(floorHops([{ worker: 'wa' }, { worker: 'wb', model: 'mb' }]), [{ worker: 'wa' }, { worker: 'wb', model: 'mb' }]);
  });
});

// ---------------------------------------------------------------------------

// WP-B (2026-11-04 incident): a judge whose CLI the operator switched OFF in
// Model Settings (`model-prefs.json` `cli.<name>: false`) must never be
// picked — neither through the judge `worker:` pin (checked here, after the
// pick in routeTurnWithJudge) nor through the floor arm (checked in
// floor.ts, pinned by model-router-floor).
describe('WP-B - a cli-disabled worker never judges (2026-11-04 incident)', () => {
  it('a judge pinned to a cli-disabled worker -> no-judge-worker; no slot, no ask', async () => {
    writeFileSync(join(home, 'model-prefs.json'), JSON.stringify({ cli: { wb: false }, model: {} }));
    const block = mr({
      ladder: { judge_fallback: { timeout_ms: 90000, max_concurrent: 2, worker: 'wb' } },
    });
    const factory = factorySpy(ANSWERS);
    let acquired = 0;
    const out = await routeTurnWithJudge(input({ ask: DOWN, config: block }), ladderCfg(block), 'full', {
      healthFn: healthy,
      acquireJudgeSlotFn: async () => {
        acquired += 1;
        return { index: 1, release: async () => {} };
      },
      judgeAskFactory: factory.fn,
    });

    assert.equal(out.rung, 1);
    assert.equal(out.rung2Skipped, 'no-judge-worker', 'a cli-disabled judge is no judge worker at all');
    assert.equal(factory.calls(), 0, 'the cli-disabled judge never runs');
    assert.equal(acquired, 0, 'no judge slot is taken for a cli-disabled judge');
  });

  it('the floor-arm judge pick skips a cli-disabled worker and takes the next one', async () => {
    writeFileSync(join(home, 'model-prefs.json'), JSON.stringify({ cli: { wa: false }, model: {} }));
    const block = mr();
    const factory = factorySpy(ANSWERS);
    const out = await routeTurnWithJudge(input({ ask: DOWN, config: block }), ladderCfg(block), 'full', {
      healthFn: healthy,
      acquireJudgeSlotFn: async () => ({ index: 1, release: async () => {} }),
      judgeAskFactory: factory.fn,
    });

    assert.equal(out.rung, 2, 'the ladder still runs rung 2 on an eligible judge');
    assert.equal(factory.seen[0]?.pick.worker, 'wb', 'wa is cli-disabled; the first enabled row judges');
  });

  it('no cli:false entries — byte-identical: the first healthy row still judges', async () => {
    const block = mr();
    const factory = factorySpy(ANSWERS);
    const out = await routeTurnWithJudge(input({ ask: DOWN, config: block }), ladderCfg(block), 'full', {
      healthFn: healthy,
      acquireJudgeSlotFn: async () => ({ index: 1, release: async () => {} }),
      judgeAskFactory: factory.fn,
    });

    assert.equal(out.rung, 2);
    assert.equal(factory.seen[0]?.pick.worker, 'wa', 'the dominant no-toggle case does not shift');
  });
});

// ── WP-C2 doctrine pins (availability-unification wave, 2026-11-14) ─────────
//
// The health producer swap: every production health-map consumer reads the
// module's availabilityHealthSnapshot (worker-availability.js), never the
// rate-limits compat wrapper (which itself delegates to the module — the
// equivalence pin proves one producer). Zero behavior delta: floor.ts stays
// pure over the same map shape. The per-attempt dispatch gate stays UNCACHED
// (PLAN P10): the availability TTL cache feeds ONLY the router resolve path,
// so a retirement landed between two attempts is visible to the second one.

describe('WP-C2 doctrine pins (availability unification)', () => {
  /** Read real SOURCE (not dist) — __dirname is dist/tests; two ups land on pa/. */
  const readSrc = (rel: string): string =>
    readFileSync(join(__dirname, '..', '..', 'src', ...rel.split('/')), 'utf8');

  it('C2-S1: ladder imports availabilityHealthSnapshot from worker-availability, never the compat wrapper', () => {
    const src = readSrc('lib/model-router/ladder.ts');
    assert.match(
      src,
      /import \{ availabilityHealthSnapshot \} from '\.\.\/worker-availability\.js';/,
      'the static health import names the module (acyclic-safe per SPEC §2.7)',
    );
    assert.doesNotMatch(src, /getWorkerHealthSnapshot/, 'no compat-wrapper reference survives the swap');
  });

  it('C2-S2: workers.ts never consults the router availability cache (the gate stays UNCACHED, P10)', () => {
    const src = readSrc('workers.ts');
    assert.doesNotMatch(src, /getCachedAvailability/, 'the availability TTL cache feeds ONLY the router resolve path');
  });

  it('C2-R1: health fold transparency — the module snapshot EXACTLY equals the compat snapshot for the same fixture', async () => {
    const now = Date.now();
    writeFileSync(
      join(home, 'rate-limit-state.json'),
      JSON.stringify({
        wa: { cooldown_until: new Date(now + 3_600_000).toISOString(), last_event: new Date(now - 60_000).toISOString(), reason: '429' },
        wc: { cooldown_until: new Date(now - 1_000).toISOString(), last_event: new Date(now - 120_000).toISOString(), reason: '429' },
      }),
      'utf8',
    );
    writeFileSync(
      join(home, 'worker-fault-streaks.json'),
      JSON.stringify({ wb: { streak: 3, last_event: new Date(now - 30_000).toISOString() } }),
      'utf8',
    );
    const names = ['wa', 'wb', 'wc', 'wd'];
    const { availabilityHealthSnapshot } = await import('../src/lib/worker-availability.js');
    const { getWorkerHealthSnapshot } = await import('../src/rate-limits.js');
    const fromModule = await availabilityHealthSnapshot(names);
    const fromCompat = await getWorkerHealthSnapshot(names);
    assert.deepEqual(fromCompat, fromModule, 'the compat export delegates — one producer, one output');
    assert.equal(fromModule.get('wa')?.isCoolingDown, true, 'live cooldown reads cooling');
    assert.equal(fromModule.get('wb')?.consecutiveFailures, 3, 'streak folds into the same map');
    assert.equal(fromModule.get('wc')?.isCoolingDown, false, 'expired entry reads absent (read-time expiry)');
    assert.deepEqual(fromModule.get('wd'), { isCoolingDown: false, consecutiveFailures: 0 }, 'missing entry = healthy defaults');
  });

  it('C2-R2: per-attempt UNCACHED — eligibility consults fresh state; a retirement between two calls <5s apart is visible to the second', async () => {
    const { autoDispatchEligibility } = await import('../src/rate-limits.js');
    const worker = { name: 'wa' } as import('../src/types.js').WorkerConfig;
    const now = Date.now();
    const statePath = join(home, 'rate-limit-state.json');
    writeFileSync(
      statePath,
      JSON.stringify({ wa: { cooldown_until: new Date(now + 3_600_000).toISOString(), last_event: new Date(now - 60_000).toISOString(), reason: '429' } }),
      'utf8',
    );
    const first = await autoDispatchEligibility(worker);
    assert.deepEqual(first, { eligible: false, reason: 'cooling' }, 'attempt 1: live cooldown gates the worker');
    // Between attempts a retirement lands (success/probe/measured/expiry/operator — the ONE authority).
    writeFileSync(statePath, JSON.stringify({}), 'utf8');
    const second = await autoDispatchEligibility(worker);
    assert.deepEqual(
      second,
      { eligible: true },
      'attempt 2 (<5s later, same dispatch run) sees the fresh state — the gate never consults the 5s TTL cache',
    );
  });
});
