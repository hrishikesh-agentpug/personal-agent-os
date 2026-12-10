// The lane dispatch decision table (unified-routing-brain phase A, WP-A2,
// SPEC §4.3). One case per table row, plus the ledger classification-text
// resolution the lane ask is built on.
//
// Every case names the row it discriminates, and every case drives the REAL
// `decideLaneDispatch` — the router ask itself is injected, so the test asserts
// the DECISION logic (which row fired, which word, which bag) without a model
// call or a live ledger. Row 1 is the known-bad case: the module did not exist,
// so it fails to resolve at all on the pre-change tree.

import { describe, it, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { decideLaneDispatch, firstManualSelect } from '../src/lib/model-router/dispatch-decision.js';
import type { LaneDispatchDecision, LaneDispatchInput } from '../src/lib/model-router/dispatch-decision.js';
import type { ManualSelectEnvelope } from '../src/lib/model-router/manual-select.js';
import { appendObservation } from '../src/lib/observations.js';
import { resolveLedgerClassificationText } from '../src/lib/model-router/classification-text.js';
import type { BrainCarry } from '../src/lib/model-router/brain.js';
import type { FloorPick } from '../src/lib/model-router/floor.js';
import { ROUTING_DECISION_WORDS } from '../src/lib/routing-provenance.js';
import type { RouteTurnInput, RouteTurnResult } from '../src/lib/model-router/router.js';
import type { TypeSafeRequest, TypeSafeResult } from '../src/lib/typesafe-client.js';
import type { VoiceInboxTaskRequest } from '../src/lib/voice-inbox-ledger.js';
import type { ModelRouterConfig, PaConfig } from '../src/types.js';
import type { ModelResolutionDeps } from '../src/lib/model-router/model-resolution.js';
import { createTempPaHome, cleanup } from './helpers.js';

// Synthetic ids only (SPEC §1): a vi-<12 hex> row id, a 0_<seq> PWA lane key.
const TASK = 'vi-0123456789ab';
const LANE = '0_5001';

const HOP_AGY = { worker: 'agy', model: 'm-agy' };
const HOP_CODEX = { worker: 'codex', model: 'gpt-fast', effort: 'low' };

/** What the injected router ask saw — the assertions about the ASK belong to
 *  the caller's side, so the seam records its input instead of guessing. */
let seen: RouteTurnInput | undefined;

async function run(
  over: Partial<LaneDispatchInput>,
  result: RouteTurnResult,
  mr?: ModelRouterConfig | undefined,
  configExtra: Partial<Pick<PaConfig, 'workers' | 'cost_tier'>> = {},
): Promise<{ decision: Awaited<ReturnType<typeof decideLaneDispatch>>; asked: number }> {
  seen = undefined;
  let asked = 0;
  const routeTurnFn = async (input: RouteTurnInput): Promise<RouteTurnResult> => {
    asked++;
    seen = input;
    return result;
  };
  const decision = await decideLaneDispatch({
    laneKey: LANE,
    taskIds: [TASK],
    laneText: 'lane fallback text',
    config: {
      workers: [{ name: 'agy', manual_only: true }, { name: 'codex' }] as PaConfig['workers'],
      bg_tasks: {} as PaConfig['bg_tasks'],
      ...(mr === undefined ? {} : { model_router: mr }),
      ...configExtra,
    },
    routeTurnFn,
    // Never touch the live ledger: the lane's own text stands in for it.
    readRequests: () => new Map(),
    now: new Date('2026-09-29T00:00:00Z'),
    ...over,
  } as LaneDispatchInput);
  return { decision, asked };
}

const ROUTED: RouteTurnResult = {
  tier: 'quick_lookup',
  score: 2,
  chosen: { worker: 'codex', model: 'gpt-fast', effort: 'low', outcome: 'applied' },
  chain: [{ worker: 'codex', p: 0.9 }, { worker: 'agy', p: 0.3 }],
  hops: [HOP_CODEX, HOP_AGY],
  outcome: 'routed',
  reason: 'table-rank',
};

const LIVE: ModelRouterConfig = {
  table: [{ worker: 'codex', model: 'gpt-fast', max_tier: 'quick_lookup', max_score: 5 }],
} as ModelRouterConfig;

// ---------------------------------------------------------------------------
// Phase C (WP-C7, SPEC §4.9) — rung 3 takes a fail-open DESTINATION
// ---------------------------------------------------------------------------

/** Three auto workers (none manual_only) — the floor's whole candidate set. */
const FLOOR_WORKERS = [{ name: 'wa' }, { name: 'wb' }, { name: 'wc' }] as PaConfig['workers'];

/** DD-R5a's block: a three-row table — pins never steer a router-decided
 *  turn, so a lane pin is present and invisible. */
const FLOOR_MR = {
  table: [
    { worker: 'wa', max_tier: 'quick_lookup', max_score: 2 },
    { worker: 'wb', max_tier: 'standard', max_score: 3 },
    { worker: 'wc', max_tier: 'rich_toolchain', max_score: 5 },
  ],
} as ModelRouterConfig;

/** What rung 3 sees in every row-3 case: `wa` (the pin) is NOT in the floor, a
 *  model rides the tail hop, so `hops` is pinned as well as `candidateOrder`. */
const FLOOR_PICKS: FloorPick[] = [{ worker: 'wb' }, { worker: 'wc', model: 'mc' }];

/** Classifier asks that actually ran, so "the floor replaced a REAL failure"
 *  is a number and not an assumption. */
let askCalls = 0;

/** The ask a rung-3 turn sees in production: TypeSafe unconfigured, so the
 *  classifier fails open (SPEC §1 test env scrubs the key). */
const failingAsk: RouteTurnInput['ask'] = async () => {
  askCalls++;
  return { ok: false, error: 'network', latencyMs: 0, retries: 0 } as TypeSafeResult;
};

/** A classifier ask that answers every question, built FROM the request so the
 *  mock cannot drift from the ask shape. Only the `nothing-available` row needs
 *  one — every other fail-open reason is reached without a valid answer. */
function answeringAsk(req: TypeSafeRequest): Promise<TypeSafeResult> {
  askCalls++;
  const answers: Record<string, unknown> = {};
  for (const [id, q] of Object.entries(req.questions ?? {})) {
    if (q?.type !== 'choice') {
      answers[id] = { noul: 0.5 };
      continue;
    }
    const options = Object.keys((q as { criteria?: Record<string, unknown> }).criteria ?? {});
    if (options.length === 0) continue;
    const choice =
      id === 'tier' ? (options.includes('standard') ? 'standard' : options[0])
      : id === 'score' ? (options.includes('3') ? '3' : options[0])
      : options[0];
    answers[id] = {
      type: 'choice',
      choice,
      probabilities: Object.fromEntries(options.map((o) => [o, o === choice ? 0.9 : 0.05])),
      confidence: 0.9,
    };
  }
  return Promise.resolve({
    ok: true,
    answers,
    usage: { inputTokens: 1, outputTokens: 1 },
    latencyMs: 1,
    status: 200,
    retries: 0,
  } as TypeSafeResult);
}

/** The shadow file's parsed lines (rung 1's own, then rung 3's). */
function shadowLines(path: string): Array<Record<string, unknown>> {
  if (!existsSync(path)) return [];
  return readFileSync(path, 'utf8')
    .split('\n')
    .filter((l) => l.trim() !== '')
    .map((l) => JSON.parse(l) as Record<string, unknown>);
}

let tempHome: string | undefined;

beforeEach(async () => {
  tempHome = await createTempPaHome();
});

afterEach(async () => {
  const dir = tempHome;
  tempHome = undefined;
  if (dir !== undefined) await cleanup(dir);
});

/**
 * The row-3 sibling of `run()` (SPEC §4.9). It deliberately does NOT inject
 * `routeTurnFn`: the REAL `routeTurn` runs, so the fail-open reason under test
 * is the one the ladder actually produced — `run()`'s seam fabricates the very
 * result the row claims to prove. Three pins keep that real run hermetic: the
 * block's `shadow_path` is a file inside a temp PA_HOME, the classifier ask
 * fails (that IS the production shape of a rung-3 turn), and `floor` is the
 * rung-3 seam, so the floor never comes out of the machine's live worker health.
 * `over` is spread last, which is how a variant supplies its own ask,
 * availability or (for the two seam-only shapes) its own result.
 *
 * `asks` counts the calls that reached the CANNED ask, so a caller that passes
 * its own `ask` counts them there instead.
 */
async function runFloor(
  over: Partial<LaneDispatchInput>,
  mr: ModelRouterConfig,
  floor: FloorPick[],
): Promise<{ decision: LaneDispatchDecision; asks: number; shadow: Array<Record<string, unknown>> }> {
  assert.ok(tempHome !== undefined, 'runFloor needs the temp PA_HOME its beforeEach created');
  const shadowPath = join(tempHome, 'shadow.jsonl');
  askCalls = 0;
  const decision = await decideLaneDispatch({
    laneKey: LANE,
    taskIds: [TASK],
    laneText: 'lane fallback text',
    config: {
      workers: FLOOR_WORKERS,
      bg_tasks: {} as PaConfig['bg_tasks'],
      model_router: { ...mr, shadow_path: shadowPath } as ModelRouterConfig,
    },
    // SPEC §4.9 Edit 2's seam. `as LaneDispatchInput` is what lets this row
    // COMPILE before the field exists (SPEC §1 fail-first: a behavioural
    // proof, not a tsc error).
    floorChainFn: async () => floor,
    ask: failingAsk,
    // Never touch the live ledger: the lane's own text stands in for it.
    readRequests: () => new Map(),
    now: new Date('2026-09-29T00:00:00Z'),
    ...over,
  } as LaneDispatchInput);
  return { decision, asks: askCalls, shadow: shadowLines(shadowPath) };
}

// ---------------------------------------------------------------------------

describe('row 1 — no model_router block: the pre-A lane behavior, no ask at all', () => {
  // KNOWN-BAD before this change: `decideLaneDispatch` did not exist.
  it('no pin -> floor, reason no-block, and the brain is never asked', async () => {
    const { decision, asked } = await run({}, ROUTED, undefined);
    assert.equal(asked, 0, 'an absent block cannot be asked');
    assert.equal(decision.decision, 'floor');
    assert.equal(decision.reason, 'no-block');
    assert.equal(decision.preferredWorker, undefined);
    assert.equal(decision.bag, undefined);
  });

  it('a lane pin still serves — a pin is a pin without a brain', async () => {
    const { decision, asked } = await run({ lanePin: 'codex' }, ROUTED, undefined);
    assert.equal(asked, 0);
    assert.equal(decision.decision, 'rule');
    assert.equal(decision.preferredWorker, 'codex');
    assert.equal(decision.reason, 'no-block');
  });
});

describe('row 2 — the block exists: exactly one ask, with the lane own facts', () => {
  it('asks routeTurn once, on the voice-inbox store, keyed to the lane', async () => {
    const { asked } = await run({}, ROUTED, { table: [] } as ModelRouterConfig);
    assert.equal(asked, 1);
    assert.equal(seen!.topicKey, LANE, 'the lane key IS the shadow topicKey and the ratchet key');
    assert.equal(seen!.store, 'voice-inbox');
    assert.equal(seen!.threadId, '5001', 'the thread segment of <chatId>_<threadId>');
    assert.equal(seen!.pinPresent, false);
    assert.deepEqual(seen!.workerNames, ['agy', 'codex']);
    assert.equal(seen!.candidates, undefined, 'a lane has no placement candidates');
    assert.equal(seen!.currentInflight, undefined, 'and no in-flight thread to steer');
  });

  it('baselineWorker is the first NON-manual_only worker, or the literal none when every worker is manual_only', async () => {
    await run({}, ROUTED, {} as ModelRouterConfig);
    assert.equal(seen!.baselineWorker, 'codex', 'agy is manual_only in the fixture');
    await run(
      {},
      ROUTED,
      {} as ModelRouterConfig,
      { workers: [{ name: 'agy', manual_only: true }] as PaConfig['workers'] },
    );
    assert.equal(seen!.baselineWorker, 'none', 'never a worker the fleet cannot auto-dispatch');
  });

  it('a lane pin is not presented to the ask at all', async () => {
    // Pins never steer a router-decided turn; the pin is invisible.
    await run({ lanePin: 'codex' }, ROUTED, {} as ModelRouterConfig);
    assert.equal(seen!.pinPresent, false);
    assert.equal(seen!.baselineWorker, 'codex', '...but it is still the honest baseline worker');
  });
});

// PHASE C (WP-C7) REPLACES this block whole. Two changes, both deliberate:
//   * every case injects the rung-3 seam (`floorChainFn`), because the floor now
//     comes from the LIVE worker-health snapshot and `bag === undefined` would
//     be a machine-dependent assertion (cool laptop passes, hot laptop fails);
//   * the deprecated-pin case is DELETED, not rewritten — phase C's rung 3
//     deliberately reverses it (a deprecated pin no longer steers the fail-open
//     floor; DD-R5a below is its successor). Every other row of the table is
//     untouched by this package.
describe('row 3 — fail-open: rung 3 takes the floor (phase C, SPEC §4.9 Edit 3)', () => {
  it('DD-R5a: a fail-open destination takes the floor chain, and a DEPRECATED pin no longer steers it', async () => {
    const { decision, asks } = await runFloor({ lanePin: 'wa' }, FLOOR_MR, FLOOR_PICKS);
    assert.equal(asks, 1, 'rung 1 really ran and really failed — the floor replaced a real result, not a fabricated one');
    assert.deepEqual(decision, {
      decision: 'floor',
      bag: { candidateOrder: ['wb', 'wc'], hops: [{ worker: 'wb' }, { worker: 'wc', model: 'mc' }] },
      reason: 'classify-failed',
    });
    assert.equal(
      decision.preferredWorker,
      undefined,
      'phase C reverses phase A: the fail-open floor is a DETERMINISTIC chain, never a deprecated pin',
    );
  });

  it('DD-R5c: an EMPTY floor hands over no bag either, and meters the empty word (SPEC §2.4 T3)', async () => {
    const { decision, shadow } = await runFloor({ lanePin: 'wa' }, FLOOR_MR, []);
    assert.deepEqual(decision, { decision: 'floor', reason: 'classify-failed' });
    assert.equal(shadow[shadow.length - 1]?.reason, 'fallback-empty', 'nothing eligible is recorded, never invented');
  });

  it('DD-R5d: the floor decision writes ONE shadow line after the router own, keeping the D3 detector words (SPEC §2.4 T2)', async () => {
    const { shadow } = await runFloor({ lanePin: 'wa' }, FLOOR_MR, FLOOR_PICKS);
    assert.equal(shadow.length, 2, "rung 1's own line, then rung 3's — the floor ADDS a record, it never edits one");
    assert.equal(shadow[0].reason, 'classify-failed', "rung 1's fail-open line is untouched");
    const last = shadow[1];
    assert.equal(last.reason, 'fallback-spawn:classify-failed');
    assert.deepEqual(last.chosen, { worker: 'wb' }, 'the pick is recorded, and it is the floor head, not the pin');

    // The two fields the record only shows on a LANE-BACKED turn. Every row above
    // classifies the lane's own text, so there both values are the default and an
    // assertion could not fail (mutation-proven: deleting the textSource hoist
    // left this file 38/38 green, and `now: new Date()` in place of the hoisted
    // clock would have passed too). A usable ledger row is what makes them real.
    const ledgerBacked = await runFloor(
      {
        lanePin: 'wa',
        readRequests: (): Map<string, VoiceInboxTaskRequest> =>
          new Map([[TASK, { source: 'text', requestText: 'renew the passport', transcript: null }]]),
      },
      FLOOR_MR,
      FLOOR_PICKS,
    );
    const floorLine = ledgerBacked.shadow[ledgerBacked.shadow.length - 1];
    assert.equal(
      floorLine?.textSource,
      'ledger-request',
      'rung 3 records WHERE the classified text came from, never a hardcoded default',
    );
    assert.equal(
      floorLine?.at,
      '2026-09-29T00:00:00.000Z',
      "the line carries the lane's own clock, so a replayed decision is timestamped once",
    );
  });

  it('DD-R5e: every fail-open reason reaches rung 3 the same way, with the reason carried verbatim', async () => {
    // The three fail-open reasons come from the REAL routeTurn (the reason under
    // test must be the ladder's own); the two `routed`-with-no-chain shapes are
    // seam-only — the real router returns `nothing-available` rather than a
    // routed turn with an empty chain — so they keep `run()`'s result seam.
    const variants: Array<[string, ModelRouterConfig, Partial<LaneDispatchInput>]> = [
      ['no-table', { ...FLOOR_MR, table: [] } as ModelRouterConfig, {}],
      ['classify-failed', FLOOR_MR, {}],
      ['nothing-available', FLOOR_MR, { ask: answeringAsk, availability: async () => false }],
      [
        'a routed turn with an EMPTY chain',
        FLOOR_MR,
        { routeTurnFn: async () => ({ outcome: 'routed', reason: 'table-rank', chain: [] }) },
      ],
      [
        'a routed turn with no chain key at all',
        FLOOR_MR,
        { routeTurnFn: async () => ({ outcome: 'routed', reason: 'table-rank' }) },
      ],
    ];
    for (const [label, mr, over] of variants) {
      const { decision } = await runFloor(over, mr, FLOOR_PICKS);
      const reason = label.startsWith('a routed') ? 'table-rank' : label;
      assert.deepEqual(
        decision,
        {
          decision: 'floor',
          bag: { candidateOrder: ['wb', 'wc'], hops: [{ worker: 'wb' }, { worker: 'wc', model: 'mc' }] },
          reason,
        },
        `${label}: rung 3 hands over the floor chain`,
      );
      assert.equal(decision.preferredWorker, undefined, `${label}: no pin rides a floor decision`);
    }
  });
});

describe('row 4 — the bag is the decision', () => {
  it('router + candidateOrder of DISTINCT chain workers + the router hops', async () => {
    const { decision } = await run({}, ROUTED, LIVE);
    assert.equal(decision.decision, 'router');
    assert.equal(decision.reason, 'dispatch-live');
    assert.deepEqual(decision.bag, {
      candidateOrder: ['codex', 'agy'],
      hops: [HOP_CODEX, HOP_AGY],
    });
    assert.equal(decision.preferredWorker, undefined, 'a routed lane has no pin');
    assert.equal(decision.effortProj, 'applied', 'from chosen.outcome');
  });

  it('a repeated chain worker collapses to ONE candidateOrder entry', async () => {
    const { decision } = await run(
      {},
      {
        outcome: 'routed',
        reason: 'table-rank',
        chain: [{ worker: 'codex', p: 0.9 }, { worker: 'codex', p: 0.8 }, { worker: 'agy', p: 0.1 }],
        hops: [HOP_CODEX, HOP_AGY],
        chosen: { worker: 'codex', outcome: 'recategorize' },
      },
      LIVE,
    );
    assert.deepEqual(decision.bag!.candidateOrder, ['codex', 'agy']);
    assert.equal(decision.bag!.hops.length, 2);
    assert.equal(decision.effortProj, 'recategorize');
  });

  it('every effortProj value is carried through, and a chosen with no outcome omits the key', async () => {
    for (const outcome of ['applied', 'nearest', 'recategorize'] as const) {
      const { decision } = await run(
        {},
        { ...ROUTED, chosen: { worker: 'codex', outcome } },
        LIVE,
      );
      assert.equal(decision.effortProj, outcome);
    }
    const { decision } = await run({}, { ...ROUTED, chosen: { worker: 'codex' } }, LIVE);
    assert.ok(!('effortProj' in decision), 'an absent outcome is an absent key, not a guess');
  });

  it('a seam result with no hops still yields a well-formed bag (one entry per candidate)', async () => {
    const { decision } = await run(
      {},
      { outcome: 'routed', reason: 'table-rank', chain: [{ worker: 'codex' }, { worker: 'agy' }] },
      LIVE,
    );
    assert.deepEqual(decision.bag, {
      candidateOrder: ['codex', 'agy'],
      hops: [{ worker: 'codex' }, { worker: 'agy' }],
    });
  });
});

describe('the function never throws', () => {
  it('a throwing router seam degrades to the floor, never to a dead lane', async () => {
    // The reason vocabulary cannot carry the cause, so the catch logs it
    // (log() mirrors warn lines to console.error).
    const lines: string[] = [];
    const origErr = console.error;
    console.error = (m?: unknown) => { lines.push(String(m)); };
    let decision;
    try {
      decision = await decideLaneDispatch({
        laneKey: LANE,
        taskIds: [TASK],
        laneText: 'x',
        config: {
          workers: [{ name: 'codex' }] as PaConfig['workers'],
          bg_tasks: {} as PaConfig['bg_tasks'],
          model_router: LIVE,
        },
        routeTurnFn: async () => {
          throw new Error('router exploded');
        },
        readRequests: () => new Map(),
      } as LaneDispatchInput);
    } finally {
      console.error = origErr;
    }
    assert.equal(decision.decision, 'floor');
    assert.equal(decision.reason, 'error');
    assert.equal(decision.bag, undefined);
    assert.ok(
      lines.some((l) => l.includes('failed open') && l.includes('router exploded')),
      `the swallowed cause must reach the log, saw: ${JSON.stringify(lines)}`,
    );
  });

  it('a throwing ledger read degrades to the lane text, and the decision still resolves', async () => {
    const { decision, asked } = await run(
      {
        readRequests: () => {
          throw new Error('ledger down');
        },
      },
      ROUTED,
      LIVE,
    );
    assert.equal(asked, 1);
    assert.equal(seen!.textSource, 'turn-text');
    assert.equal(decision.decision, 'router', 'the ask still answered; the text was just the fallback');
  });

  it('every decision value it can emit is in the closed vocabulary', async () => {
    const words = new Set<string>(ROUTING_DECISION_WORDS);
    const emitted = new Set<string>();
    for (const [mr, over, result] of [
      [undefined, {}, ROUTED],
      // a pin without a block is a pin ('rule'); with a block it is invisible.
      [undefined, { lanePin: 'codex' }, ROUTED],
      [LIVE, {}, { outcome: 'fail-open', reason: 'no-table' }],
      [{ table: [] } as ModelRouterConfig, {}, ROUTED],
      [LIVE, {}, ROUTED],
    ] as Array<[ModelRouterConfig | undefined, Partial<LaneDispatchInput>, RouteTurnResult]>) {
      const { decision } = await run(over, result, mr);
      emitted.add(decision.decision);
    }
    for (const w of emitted) assert.ok(words.has(w), `${w} is outside ROUTING_DECISION_WORDS`);
    assert.deepEqual([...emitted].sort(), ['floor', 'router', 'rule'], 'phase A emits only these three');
  });

  it('a lane pin is invisible to a lane the router decides', async () => {
    const decided = await run({ lanePin: 'codex' }, ROUTED, LIVE);
    assert.equal(decided.decision.decision, 'router');
    assert.equal(decided.decision.preferredWorker, undefined);
    assert.equal(seen!.pinPresent, false);
  });
});

// ---------------------------------------------------------------------------

describe('resolveLedgerClassificationText (the lane ask text)', () => {
  const row = (over: Partial<VoiceInboxTaskRequest> = {}): VoiceInboxTaskRequest => ({
    source: 'text',
    requestText: 'do the thing',
    transcript: null,
    ...over,
  });

  it('no ids -> the lane text, turn-text source, no fallback reason', () => {
    const t = resolveLedgerClassificationText('lane text', [], () => new Map());
    assert.deepEqual(t, { text: 'lane text', source: 'turn-text', taskIds: [] });
  });

  it('the ledger request WINS over the lane text, joined in first-seen order', () => {
    const t = resolveLedgerClassificationText('lane text', ['vi-0123456789ab', 'vi-fedcba987654'], (ids) => {
      const m = new Map<string, VoiceInboxTaskRequest>();
      m.set('vi-0123456789ab', row({ requestText: 'first' }));
      m.set('vi-fedcba987654', row({ requestText: 'second' }));
      assert.deepEqual(ids, ['vi-0123456789ab', 'vi-fedcba987654'], 'the caller order is preserved');
      return m;
    });
    assert.deepEqual(t, {
      text: 'first\n\nsecond',
      source: 'ledger-request',
      taskIds: ['vi-0123456789ab', 'vi-fedcba987654'],
    });
  });

  it('an unknown id -> lane text + the fallback reason naming the id', () => {
    const t = resolveLedgerClassificationText('lane text', ['vi-0123456789ab'], () => new Map());
    assert.equal(t.source, 'turn-text');
    assert.equal(t.text, 'lane text');
    assert.equal(t.fallbackReason, 'no ledger row for vi-0123456789ab');
  });

  it('a not-yet-transcribed voice row -> lane text + the usable-request reason', () => {
    const t = resolveLedgerClassificationText('lane text', ['vi-0123456789ab'], () => {
      const m = new Map<string, VoiceInboxTaskRequest>();
      // source voice, empty transcript: classifiableRequestText returns undefined.
      m.set('vi-0123456789ab', { source: 'voice', requestText: 'placeholder', transcript: null });
      return m;
    });
    assert.equal(t.source, 'turn-text');
    assert.equal(t.fallbackReason, 'no usable request yet for vi-0123456789ab');
  });

  it('a voice row WITH a transcript classifies its words', () => {
    const t = resolveLedgerClassificationText('lane text', ['vi-0123456789ab'], () => {
      const m = new Map<string, VoiceInboxTaskRequest>();
      m.set('vi-0123456789ab', { source: 'voice', requestText: '', transcript: 'spoken words' });
      return m;
    });
    assert.equal(t.text, 'spoken words');
    assert.equal(t.source, 'ledger-request');
  });

  it('a throwing ledger read -> lane text, and the REASON never carries request text', () => {
    const t = resolveLedgerClassificationText('lane text', ['vi-0123456789ab'], () => {
      throw new Error('sqlite exploded');
    });
    assert.equal(t.text, 'lane text');
    assert.equal(t.fallbackReason, 'ledger read threw: sqlite exploded');
  });

  it('the ids are copied, so a caller mutating its array cannot rewrite a returned result', () => {
    const ids = ['vi-0123456789ab'];
    const t = resolveLedgerClassificationText('x', ids, () => new Map());
    ids.push('vi-fedcba987654');
    assert.equal(t.taskIds.length, 1);
  });
});

// ---------------------------------------------------------------------------
// Phase B (WP-B9, SPEC §4.9 edit 1) — the carry REPLACES the ask, nothing else
// ---------------------------------------------------------------------------

describe('phase B — a carry replaces the ask at the seam', () => {
  /** A carry the way `route_task.py` writes it (SPEC §2.2 serial key order).
   *  `agy` leads the chain although LIVE's table names only `codex`, and the
   *  hop list is SHORTER than the chain — a carry is applied as written, never
   *  filtered against the table and never repaired. */
  const CARRY: BrainCarry = {
    v: 1,
    tier: 'rich_toolchain',
    score: 5,
    chain: ['agy', 'codex'],
    hops: [{ worker: 'agy', model: 'm-agy' }],
    confidence: 'low',
  };

  /** The same carry with no placement question asked upstream, so the optional
   *  label is ABSENT rather than guessed. */
  const UNLABELLED: BrainCarry = {
    v: 1,
    tier: 'standard',
    score: 3,
    chain: ['codex'],
    hops: [{ worker: 'codex', model: 'gpt-fast', effort: 'low' }],
  };

  /* Pre-edit compile shims (SPEC §1 fail-first). `carry` and `confidence` do
   * not exist on the pre-change types, and a suite that cannot COMPILE cannot
   * demonstrate that it discriminates — the build is noEmitOnError, so the
   * whole file would never run. These two casts are the only concession, and
   * they are load-bearing: with them this block RUNS against a pre-edit build
   * and fails on the assertions below (ask ran, chain came from the ask), which
   * is the proof; without them it would only ever be a tsc error line.
   * `laneText` is seeded because `Partial<LaneDispatchInput>` is a weak type:
   * an object sharing NO property with it is rejected outright (TS2559), and
   * its value is the fixture's own, so the object handed to the seam is the
   * same one the phase-A cases build. */
  const withCarry = (carry: BrainCarry): Partial<LaneDispatchInput> =>
    Object.assign({ laneText: 'lane fallback text' }, { carry });
  /** The optional label as an unknown, for the same reason. */
  const confOf = (decision: unknown): unknown => (decision as Record<string, unknown>)['confidence'];

  it('DD1: carry + dispatch live -> router, candidateOrder IS the carry chain, and the ask NEVER runs', async () => {
    const { decision, asked } = await run(withCarry(CARRY), ROUTED, LIVE);
    assert.equal(asked, 0, 'one work item is classified once, at intake');
    assert.equal(seen, undefined, 'the router seam is not reached at all — nothing was re-classified');
    assert.equal(decision.decision, 'router');
    assert.equal(decision.reason, 'dispatch-live', "row 4's reason is unchanged: no 'brain-carry' word forks the vocabulary");
    assert.deepEqual(decision.bag!.candidateOrder, ['agy', 'codex'], "the carry's chain, in the carry's order");
    assert.deepEqual(decision.bag!.hops, [{ worker: 'agy', model: 'm-agy' }], 'hops ride as written — a short hop list is never padded to the chain');
    assert.equal(confOf(decision), 'low', "the carry's placement-confidence label");
  });

  it('DD1b: effort_proj rides the bag, and a carry with no label omits the key entirely', async () => {
    const { decision } = await run(
      withCarry({ ...UNLABELLED, confidence: 'high', effort_proj: 'recategorize' }),
      ROUTED,
      LIVE,
    );
    assert.equal(decision.effortProj, 'recategorize', "the carry's effort projection, through the row-4 bag");
    assert.equal(confOf(decision), 'high');
    const bare = await run(withCarry(UNLABELLED), ROUTED, LIVE);
    assert.ok(!('confidence' in bare.decision), 'an unasked placement is an absent key, never a guess');
  });

  it('P2: a carry ignores leadText and progressLog', async () => {
    const plain = await run(withCarry(CARRY), ROUTED, LIVE);
    const extra = await run(
      Object.assign(withCarry(CARRY), { leadText: 'x', progressLog: ['y'] }),
      ROUTED,
      LIVE,
    );
    assert.equal(extra.asked, 0, 'the routeTurn seam is never called on a carry');
    assert.deepEqual(extra.decision, plain.decision);
  });

  it('DD4: an uncarried turn still asks exactly once and carries no label', async () => {
    const plain = await run({}, ROUTED, LIVE);
    assert.equal(plain.asked, 1, 'no carry -> the ask runs exactly as it did in phase A');
    assert.equal(plain.decision.decision, 'router');
    assert.equal(confOf(plain.decision), undefined, 'only a carry can put a label on a decision');
  });
});

// ---------------------------------------------------------------------------
// Phase C (WP-C7, SPEC §4.9 Edit 4) — the carry's rung stamps
// ---------------------------------------------------------------------------

describe('phase C — the carry rung reaches the stamp (SPEC §2.5, C-D7)', () => {
  /** A carry the backup JUDGE decided (SPEC §2.6: `rung` is present only for
   *  rung 2, serialized last). The chain leads with `wb` while the table's rank
   *  order would lead with `wa`, so the row also proves the carried chain — not
   *  the floor — is what the bag is built from. */
  const RUNG2_CARRY: BrainCarry = {
    v: 1,
    tier: 'standard',
    score: 3,
    chain: ['wb'],
    hops: [{ worker: 'wb' }],
    rung: 2,
  };

  // `laneText` is seeded because `Partial<LaneDispatchInput>` is a weak type: an
  // object sharing NO property with it is rejected outright (TS2559). The carry
  // and the ask spy ride in through `Object.assign` so this row also COMPILES
  // before `rung` is honoured — the proof is behavioural, not a tsc error.
  const withRung2 = (ask: RouteTurnInput['ask']): Partial<LaneDispatchInput> =>
    Object.assign({ laneText: 'lane fallback text' }, { carry: RUNG2_CARRY, ask });

  it("DD3-C7: a rung-2 carry stamps 'rung2' — the backup judge decided, so the word says so", async () => {
    // NOTE: the spec's row id for this is 'DD3', which is already B9's 'a
    // surviving pin still outranks the carry' case in the block above. Written
    // as DD3-C7 so the two never collide in a report; nothing else differs.
    let askSpies = 0;
    const askSpy: RouteTurnInput['ask'] = async () => {
      askSpies++;
      return { ok: false, error: 'network', latencyMs: 0, retries: 0 } as TypeSafeResult;
    };
    const { decision, asked } = await run(withRung2(askSpy), ROUTED, LIVE);
    assert.equal(asked, 0, 'one work item is classified once, at intake');
    assert.equal(askSpies, 0, 'and the destination asks nothing — a judge is an INTAKE rung (C-D8)');
    assert.equal(decision.decision, 'rung2', 'the carry carries WHICH rung decided; the stamp must not claim the classifier');
    assert.equal(decision.reason, 'dispatch-live', "row 4's reason is unchanged");
    assert.deepEqual(decision.bag!.candidateOrder, ['wb'], "the carried chain, in the carry's order");
  });

  it("DD3-C7b: a carry with NO rung key stays 'router' — rung 1 is the absence of the field, never a guess", async () => {
    const { decision } = await run(
      Object.assign({ laneText: 'lane fallback text' }, { carry: { ...RUNG2_CARRY, rung: undefined } }),
      ROUTED,
      LIVE,
    );
    assert.equal(decision.decision, 'router');
  });
});

// ---------------------------------------------------------------------------
// Operator model select (2026-11-13 wave, SPEC §1.9) — the lane seam
// ---------------------------------------------------------------------------

// Raw JSON-TEXT exactly as tasks.manual_select stores it (WP-D writes it;
// WP-F supplies the map). NULL = Auto.
const PICK_CODEX = JSON.stringify({ cli: 'codex' });
const PICK_AGY = JSON.stringify({ cli: 'agy' });
const PICK_WC_MODEL = JSON.stringify({ cli: 'wc', model: 'mx' });

/** A floor with THREE picks so the launcher pin and the operator pick have a
 *  third slot to fight over (the pick-vs-pin ordering case needs it). */
const FLOOR_PICKS_3: FloorPick[] = [{ worker: 'wa' }, { worker: 'wb' }, { worker: 'wc', model: 'mc' }];

describe('operator model select — firstManualSelect (the carrier rule, SPEC §1.5; newest-task-wins amended 2026-12-06 §3.1 edit 2)', () => {
  it('MS-FS1: in a MIXED fold the NEWEST task pick governs — the scan runs in reverse taskIds order', () => {
    // ANOMALY A REPRO (suspect i): a folded group whose sibling tasks carry
    // DIFFERENT picks used to let the OLDEST pick govern the whole fold's
    // stamp — a row whose own pick differed read `overridden` on an
    // identically served turn. The newest ledger task's pick is the operator's
    // latest word; it wins.
    const pick = firstManualSelect(
      { 'vi-000000000001': PICK_CODEX, 'vi-000000000002': null, 'vi-000000000003': PICK_AGY },
      ['vi-000000000001', 'vi-000000000002', 'vi-000000000003'],
    );
    assert.deepEqual(pick, { cli: 'agy' }, 'newest-task-wins: the last parseable envelope governs a mixed fold');
  });

  it('MS-FS1b: the newest pick wins wherever it sits, including the first slot when it is alone at the tail', () => {
    assert.deepEqual(
      firstManualSelect(
        { 'vi-000000000001': PICK_AGY, 'vi-000000000002': PICK_CODEX },
        ['vi-000000000001', 'vi-000000000002'],
      ),
      { cli: 'codex' },
    );
    assert.deepEqual(
      firstManualSelect(
        { 'vi-000000000001': PICK_AGY, 'vi-000000000002': null },
        ['vi-000000000001', 'vi-000000000002'],
      ),
      { cli: 'agy' },
      'a NULL tail does not erase the only pick — single-pick folds are unchanged',
    );
  });

  it('MS-FS2: the folded-group case — the SECOND task carries the pick and it governs (single-pick fold unchanged)', () => {
    const pick = firstManualSelect(
      { 'vi-000000000001': null, 'vi-000000000002': PICK_AGY },
      ['vi-000000000001', 'vi-000000000002'],
    );
    assert.deepEqual(pick, { cli: 'agy' });
  });

  it('MS-FS3: an unparseable envelope is skipped like an absence, never thrown', () => {
    const pick = firstManualSelect(
      { 'vi-000000000001': '{"bogus":1}', 'vi-000000000002': PICK_CODEX },
      ['vi-000000000001', 'vi-000000000002'],
    );
    assert.deepEqual(pick, { cli: 'codex' }, 'the carrier rule needs a PARSEABLE envelope');
    assert.equal(firstManualSelect({ 'vi-000000000001': 'not json' }, ['vi-000000000001']), undefined);
  });

  // VERIFIER F1 RED PROOF (2026-12-06): the steer-join path files task ids
  // NEWEST-FIRST (pwa-thread-steer.ts appendVoiceTaskIds newFirst:true;
  // thread-store.ts newFirst prepends), while conversation joins file
  // oldest-first — list order is provably NON-CANONICAL across producers.
  // The newest task is derived from the LEDGER created_at clock, never from
  // position. These tests hand the clock; against an implementation that
  // derives newest from list position they run RED (the [new, old] order
  // feeds the OLD pick and the assertion fails).
  describe('firstManualSelect — ledger-clock governance (verifier F1: list order is not canonical)', () => {
    /** Pre-edit compile shim: the third argument does not exist on the
     *  pre-fix signature — cast so the proof is BEHAVIORAL (a red run), not
     *  a tsc error. */
    const withClock = firstManualSelect as unknown as (
      m: Readonly<Record<string, string | null>> | undefined,
      t: readonly string[],
      c: Readonly<Record<string, string | number>> | undefined,
    ) => ManualSelectEnvelope | undefined;

    const NEW_ID = 'vi-00000000000a';
    const OLD_ID = 'vi-00000000000b';
    /** A steer fold: the LIST carries the newest task FIRST. */
    const STEER_ORDER = [NEW_ID, OLD_ID];

    it('MS-FS5: a steer fold ([newest, oldest] list) governs by created_at — the NEWEST pick wins', () => {
      const pick = withClock(
        { [NEW_ID]: PICK_CODEX, [OLD_ID]: PICK_AGY },
        STEER_ORDER,
        { [NEW_ID]: '2026-12-06T17:00:00.000Z', [OLD_ID]: '2026-12-06T16:00:00.000Z' },
      );
      assert.deepEqual(pick, { cli: 'codex' },
        'list position says OLD first-wins; the ledger clock says NEW — the clock is the truth');
    });

    it('MS-FS6: the SAME fold reversed ([oldest, newest]) picks the SAME task — order-independence', () => {
      const pick = withClock(
        { [NEW_ID]: PICK_CODEX, [OLD_ID]: PICK_AGY },
        [OLD_ID, NEW_ID],
        { [NEW_ID]: '2026-12-06T17:00:00.000Z', [OLD_ID]: '2026-12-06T16:00:00.000Z' },
      );
      assert.deepEqual(pick, { cli: 'codex' },
        'the governing pick must not depend on the producer list order at all');
    });

    it('MS-FS7: epoch-ms numbers and ISO strings both work as the clock', () => {
      assert.deepEqual(
        withClock({ [NEW_ID]: PICK_CODEX, [OLD_ID]: PICK_AGY }, STEER_ORDER, {
          [NEW_ID]: 1796576400000, [OLD_ID]: 1796572800000,
        }),
        { cli: 'codex' },
      );
    });

    it('MS-FS8: a fold with NO clock entries keeps the landed reverse position heuristic (fail-open, documented)', () => {
      // Without the clock there is no ledger-time signal; the position
      // heuristic stays exactly what landed in this wave (reverse scan —
      // correct for conversation joins, which file oldest-first). A steer
      // fold without a clock is the WP2 wiring gap, not a pa-side guess.
      assert.deepEqual(
        withClock({ [NEW_ID]: PICK_CODEX, [OLD_ID]: PICK_AGY }, STEER_ORDER, {}),
        { cli: 'agy' },
        'no timestamps anywhere: reverse position scan (landed WP1 behavior) is the fail-open floor',
      );
      // The clock-supplied shape is decisive even when ONLY the newest task
      // carries one: a timestamp on ONE picked task beats every unclocked one.
      assert.deepEqual(
        withClock({ [NEW_ID]: PICK_CODEX, [OLD_ID]: PICK_AGY }, STEER_ORDER, { [NEW_ID]: '2026-12-06T09:00:00.000Z' }),
        { cli: 'codex' },
        'any real timestamp outranks an unclocked task — partial clocks still decide',
      );
    });

    it('MS-FS9: a clock on a NULL-pick task is ignored — only PICKED tasks compete', () => {
      assert.deepEqual(
        withClock(
          { [NEW_ID]: null, [OLD_ID]: PICK_AGY, 'vi-00000000000c': PICK_CODEX },
          [NEW_ID, OLD_ID, 'vi-00000000000c'],
          { [NEW_ID]: '2026-12-07T00:00:00.000Z', [OLD_ID]: '2026-12-06T16:00:00.000Z', 'vi-00000000000c': '2026-12-06T17:00:00.000Z' },
        ),
        { cli: 'codex' },
        'Auto (NULL) never governs regardless of its clock; newest PICKED task wins',
      );
    });
  });

  it('MS-FS10: decideLaneDispatch governs a steer fold by the taskCreatedAt input — the decision rides the clock, never position', async () => {
    const newId = 'vi-00000000000a';
    const oldId = 'vi-00000000000b';
    const { decision } = await run(
      {
        taskIds: [newId, oldId],
        manualSelects: { [newId]: PICK_CODEX, [oldId]: PICK_AGY },
        taskCreatedAt: { [newId]: '2026-12-06T17:00:00.000Z', [oldId]: '2026-12-06T16:00:00.000Z' },
      },
      ROUTED,
      undefined,
    );
    assert.equal(
      decision.preferredWorker,
      'codex',
      'the reverse position heuristic would answer agy on a [newest, oldest] list — the ledger clock answers codex',
    );
  });

  it('MS-FS4: no map, empty map, all-NULL fold, or ids absent from the map => undefined', () => {
    assert.equal(firstManualSelect(undefined, ['vi-000000000001']), undefined);
    assert.equal(firstManualSelect({}, ['vi-000000000001']), undefined);
    assert.equal(firstManualSelect({ 'vi-000000000002': PICK_CODEX }, ['vi-000000000001']), undefined);
    assert.equal(
      firstManualSelect(
        { 'vi-000000000001': null, 'vi-000000000002': null },
        ['vi-000000000001', 'vi-000000000002'],
      ),
      undefined,
      'an all-NULL fold is Auto, exactly as before',
    );
  });
});

describe('operator model select — pin rows and the operator override (SPEC §1.9)', () => {
  it('MS-R1: a pick on the no-block row rides preferredWorker + manualSelect at the word rule', async () => {
    const { decision, asked } = await run(
      { manualSelects: { [TASK]: PICK_CODEX } },
      ROUTED,
      undefined,
    );
    assert.equal(asked, 0, 'no block, no ask — unchanged');
    assert.equal(decision.decision, 'rule', 'a pick is a pin: pinned => rule');
    assert.equal(decision.reason, 'no-block');
    assert.equal(decision.preferredWorker, 'codex');
    assert.deepEqual(
      decision.manualSelect,
      { cli: 'codex', modelSource: 'worker-default' },
      'a bare pick fills nothing on a catalog-less home but stamps the source word (§2.6)',
    );
  });

  it('MS-R1b: manual_only workers ARE reachable through an explicit pick (Ruling 6)', async () => {
    const { decision } = await run({ manualSelects: { [TASK]: PICK_AGY } }, ROUTED, undefined);
    assert.equal(decision.preferredWorker, 'agy', 'agy is manual_only in the fixture — the pick releases it');
    assert.deepEqual(decision.manualSelect, { cli: 'agy', modelSource: 'worker-default' });
  });

  it('MS-R1c: no pick on row 1 stays byte-identical — no preferredWorker, no manualSelect key', async () => {
    const { decision } = await run({ manualSelects: { [TASK]: null } }, ROUTED, undefined);
    assert.equal(decision.decision, 'floor');
    assert.equal(decision.preferredWorker, undefined);
    assert.ok(!('manualSelect' in decision), 'a NULL pick is Auto: the key is absent, never null');
  });
});

/** One lane-shaped registry row, exactly the way launcher-pin's suite seeds
 *  it (provider 'lane', a `started:<taskId>` note, the live pid). Module scope
 *  so BOTH the row-3 floor block and the 2026-12-06 G1 block seed the same
 *  shape. */
async function seedLauncherRow(taskId: string, launchedBy: string): Promise<void> {
  const dispatchId = `lane-ms-${taskId}`;
  const record: Record<string, unknown> = {
    source: 'window',
    provider: 'lane',
    session: `lane:${dispatchId}`,
    dispatchId,
    pid: process.pid,
    note: `started:${taskId}`,
    paths: [`@dispatch:${dispatchId}`],
    launchedBy,
  };
  await appendObservation(`dispatch-${dispatchId}`, record as Parameters<typeof appendObservation>[1]);
}

describe('operator model select — row 3 fail-open floor (SPEC §1.9, Ruling 8)', () => {
  /** A catalog fixture so a MODEL pick resolves: wc's live pool is {mx} —
   *  deliberately different from the floor hop's own model (mc), so the
   *  assertion can tell an override from a passthrough. */
  async function seedWcCatalog(): Promise<void> {
    assert.ok(tempHome !== undefined);
    writeFileSync(
      join(tempHome, 'model-catalog.json'),
      JSON.stringify({ version: 1, generatedAt: '2026-11-13T00:00:00.000Z', workers: { wc: { live: ['mx'], default: 'mx' } } }),
      'utf8',
    );
  }

  it('MS-R5a: the floor-live arm applies the pick AFTER the launcher pin — head + hop override', async () => {
    await seedWcCatalog();
    await seedLauncherRow(TASK, 'wb');
    const { decision } = await runFloor(
      { manualSelects: { [TASK]: JSON.stringify({ cli: 'wc', model: 'mx' }) } },
      FLOOR_MR,
      FLOOR_PICKS_3,
    );
    assert.equal(decision.decision, 'floor', 'the word is unchanged on the floor-live arm');
    assert.equal(decision.reason, 'classify-failed');
    assert.deepEqual(
      decision.bag!.candidateOrder,
      ['wc', 'wb', 'wa'],
      'launcher pin moved wb to head FIRST, then the pick re-ordered wc LAST-to-head — pick after pin',
    );
    assert.deepEqual(
      decision.bag!.hops,
      [{ worker: 'wc', model: 'mx' }, { worker: 'wb' }, { worker: 'wa' }],
      'the pick hop OVERRIDES the floor hop model (mc -> mx) and the untouched workers keep their hops',
    );
    assert.ok(!('preferredWorker' in decision), 'a floor bag carries no preferredWorker');
    assert.deepEqual(
      decision.manualSelect,
      { cli: 'wc', model: 'mx' },
      'Ruling 1: the floor-live arm CARRIES the resolved pick — an honored pick must stamp its word (WP-F reads this carrier)',
    );
  });

  it('MS-R5b: a cli-only pick reorders the floor head and preserves the existing hop verbatim', async () => {
    const { decision } = await runFloor(
      { manualSelects: { [TASK]: JSON.stringify({ cli: 'wc' }) } },
      FLOOR_MR,
      FLOOR_PICKS,
    );
    assert.equal(decision.decision, 'floor');
    assert.deepEqual(decision.bag, {
      candidateOrder: ['wc', 'wb'],
      hops: [{ worker: 'wc', model: 'mc' }, { worker: 'wb' }],
      }, 'no pinned tunables => the floor hop rides through untouched');
    assert.deepEqual(
      decision.manualSelect,
      { cli: 'wc', modelSource: 'worker-default' },
      'Ruling 1: carried on the cli-only floor-live pick too (catalog-less home: no fill, word only)',
    );
  });

  it("MS-R5c: the not-floorLive arm stamps preferredWorker + manualSelect and the word becomes 'rule' (Ruling 8)", async () => {
    const { decision } = await runFloor(
      { manualSelects: { [TASK]: JSON.stringify({ cli: 'wb' }) } },
      FLOOR_MR,
      [],
    );
    assert.equal(decision.decision, 'rule', 'a resolvable pick on an empty floor is a pin decided');
    assert.equal(decision.reason, 'classify-failed');
    assert.equal(decision.preferredWorker, 'wb');
    assert.deepEqual(decision.manualSelect, { cli: 'wb', modelSource: 'worker-default' });
    assert.equal(decision.bag, undefined, 'an empty floor still hands over no bag');
  });

  it('MS-R5d: no pick on row 3 stays byte-identical to rung 3 (floor word, no pick keys)', async () => {
    const { decision } = await runFloor(
      { manualSelects: { [TASK]: null } },
      FLOOR_MR,
      FLOOR_PICKS,
    );
    assert.deepEqual(decision, {
      decision: 'floor',
      bag: { candidateOrder: ['wb', 'wc'], hops: [{ worker: 'wb' }, { worker: 'wc', model: 'mc' }] },
      reason: 'classify-failed',
    });
    assert.ok(!('manualSelect' in decision));
  });
});

describe('operator model select — live chain path (SPEC §1.9; G1 re-apply amended 2026-12-06 §3.1 edit 1)', () => {
  it('MS-R7: the routeTurn input carries the pick envelope and the decision carries the resolved pick', async () => {
    const { decision } = await run({ manualSelects: { [TASK]: PICK_AGY } }, ROUTED, LIVE);
    assert.equal(decision.decision, 'router', 'the word is unchanged on the chain path');
    assert.equal(decision.reason, 'dispatch-live');
    assert.deepEqual(
      (seen as { manualSelect?: ManualSelectEnvelope }).manualSelect,
      { cli: 'agy' },
      'routeTurn receives the ENVELOPE — the router (WP-B) applies it to its chain',
    );
    assert.deepEqual(
      decision.manualSelect,
      { cli: 'agy', modelSource: 'worker-default' },
      'the decision carries the RESOLVED pick for the executor stamp',
    );
    assert.deepEqual(
      decision.bag!.candidateOrder,
      ['agy', 'codex'],
      'the G1 re-apply re-orders the pick LAST-to-head after the launcher pin — on the ask path this is a no-op reorder of what routeTurn already applied',
    );
    assert.equal(decision.effortProj, 'applied', 'effortProj/confidence/tier unchanged');
  });

  it('MS-R7b: no pick on row 4 stays byte-identical — no key on the decision, none on the ask', async () => {
    const { decision } = await run({ manualSelects: { [TASK]: null } }, ROUTED, LIVE);
    assert.equal(decision.decision, 'router');
    assert.ok(!('manualSelect' in decision));
    assert.ok(!('manualSelect' in (seen as object)), 'the routeTurn input is byte-identical without a pick');
  });
});

// ---------------------------------------------------------------------------
// Operator model select — G1: the carried row-4 re-apply (2026-12-06
// prompt-model-steering SPEC §3.1 edit 1, Amendment A3: NO staging gate —
// the re-apply lands live and the flip gates nothing).
// ---------------------------------------------------------------------------

/** Hand-built resolution deps (the manual-select suite's fixture pattern) so
 *  the wc model pick resolves without touching the temp PA_HOME catalog. */
const G1_DEPS = {
  catalog: {
    version: 1,
    generatedAt: '2026-12-06T00:00:00.000Z',
    workers: {
      wc: { live: ['mx'], source: 'test fixture', probed: false },
      codex: { live: ['gpt-fast'], source: 'test fixture', probed: false },
    },
    deprecated: {},
  },
  prefs: { cli: {}, model: {} },
  runtime: null,
} as import('../src/lib/model-router/model-resolution.js').ModelResolutionDeps;

/** The G1 fixture workers: wc joins the roster so its pick resolves via
 *  G1_DEPS; agy stays manual_only (the Ruling-6 release case). */
const G1_WORKERS = [
  { name: 'agy', manual_only: true },
  { name: 'codex' },
  { name: 'wc' },
] as PaConfig['workers'];

describe('operator model select — G1: the carried row-4 turn re-applies the pick (2026-12-06 SPEC §3.1 edit 1)', () => {
  /** A rung-2 carry shaped like the live 16:07 evidence: the chain the backup
   *  judge answered, NEVER re-asked at dispatch (routeTurn does not run). */
  const G1_CARRY: BrainCarry = {
    v: 1,
    tier: 'standard',
    score: 3,
    chain: ['agy', 'codex'],
    hops: [{ worker: 'agy', model: 'm-agy' }],
    rung: 2,
  };

  const withG1 = (over: Partial<LaneDispatchInput>): Partial<LaneDispatchInput> =>
    Object.assign(
      { laneText: 'lane fallback text', carry: G1_CARRY, depsFn: () => G1_DEPS },
      over,
    );

  it('MS-G1a: a carry + resolvable pick -> the bag heads the pick with its model on the hop; the pick is applied at DISPATCH, never by routeTurn', async () => {
    const { decision, asked } = await run(
      withG1({
        config: {
          workers: G1_WORKERS,
          model_router: LIVE,
        },
        manualSelects: { [TASK]: JSON.stringify({ cli: 'wc', model: 'mx' }) },
      }),
      ROUTED,
    );
    assert.equal(asked, 0, 'a carry never re-asks');
    assert.equal(seen, undefined, 'routeTurn NEVER runs on the carry path — the apply below is dispatch-time');
    assert.equal(decision.decision, 'rung2', 'the word is unchanged');
    assert.equal(decision.reason, 'dispatch-live');
    assert.deepEqual(
      decision.bag!.candidateOrder,
      ['wc', 'agy', 'codex'],
      'the pick re-orders LAST-to-head — the old carry bag (agy, codex) is the structural hole this fixes',
    );
    assert.deepEqual(
      decision.bag!.hops,
      [{ worker: 'wc', model: 'mx' }, { worker: 'agy', model: 'm-agy' }, { worker: 'codex' }],
      'the picked hop carries the pick model; the carried hop rides along; the added worker gets a bare hop',
    );
    assert.deepEqual(
      decision.manualSelect,
      { cli: 'wc', model: 'mx' },
      'manualSelect is STILL carried — the executor stamp reads this carrier',
    );
    assert.ok(!('confidence' in decision), 'the fixture carry carries no label, so none is stamped');
  });

  it('MS-G1b: the re-apply runs AFTER the launcher pin — a pinned head cannot survive an explicit pick', async () => {
    await seedLauncherRow(TASK, 'codex');
    const { decision } = await run(
      withG1({
        config: {
          workers: G1_WORKERS,
          model_router: LIVE,
        },
        manualSelects: { [TASK]: JSON.stringify({ cli: 'wc', model: 'mx' }) },
      }),
      ROUTED,
    );
    assert.deepEqual(
      decision.bag!.candidateOrder,
      ['wc', 'codex', 'agy'],
      'the launcher pin moved codex to head FIRST, then the pick re-ordered wc — pick after pin, the floor-arm pattern verbatim',
    );
  });

  it('MS-G1c: an UNRESOLVABLE pick leaves the carry bag byte-identical — no re-apply, no stamp carrier', async () => {
    const { decision } = await run(
      withG1({
        config: {
          workers: G1_WORKERS,
          model_router: LIVE,
        },
        manualSelects: { [TASK]: JSON.stringify({ cli: 'wc', model: 'retired-model' }) },
      }),
      ROUTED,
    );
    assert.deepEqual(
      decision.bag!.candidateOrder,
      ['agy', 'codex'],
      'a pick that resolves to nothing is a no-pick turn at the bag',
    );
    assert.ok(!('manualSelect' in decision), 'no resolved carrier when nothing resolved');
  });

  it('MS-G1d: the re-apply is UNCONDITIONAL — no steering config gates it (Amendment A3)', async () => {
    // The spec §2.1 shadow gate is retired for this fix: whatever the
    // model_router block carries (here a bare table, no steering key — the
    // key does not even exist in pa config parsing), the carried pick applies.
    const { decision } = await run(
      withG1({
        config: {
          workers: G1_WORKERS,
          model_router: { table: [] } as unknown as ModelRouterConfig,
        },
        manualSelects: { [TASK]: JSON.stringify({ cli: 'wc', model: 'mx' }) },
      }),
      ROUTED,
      { table: [] } as unknown as ModelRouterConfig,
      { workers: G1_WORKERS },
    );
    assert.deepEqual(
      decision.bag!.candidateOrder,
      ['wc', 'agy', 'codex'],
      'the pick applies with no prompt_steering key present — the fix is live by default',
    );
  });
});

describe('operator model select — never throws on a faulting deps read', () => {
  it('MS-NT: a throwing deps load degrades to the plain floor row; nothing escapes decideLaneDispatch', async () => {
    const { decision } = await runFloor(
      {
        manualSelects: { [TASK]: PICK_WC_MODEL },
        depsFn: () => {
          throw new Error('deps exploded');
        },
      },
      FLOOR_MR,
      FLOOR_PICKS,
    );
    assert.deepEqual(
      decision,
      {
        decision: 'floor',
        bag: { candidateOrder: ['wb', 'wc'], hops: [{ worker: 'wb' }, { worker: 'wc', model: 'mc' }] },
        reason: 'classify-failed',
      },
      'a faulting deps read is a NO-PICK turn: byte-identical rung-3 floor',
    );
    assert.ok(!('manualSelect' in decision));
  });

  it('MS-ERR: the routeTurn-throw error arm stamps a RESOLVED pick (deep-recheck fix 2) — and no pick stays byte-identical', async () => {
    // The throwing-seam case reuses the never-throws block's harness shape:
    // routeTurn explodes, the lane must still serve, and a resolvable pick
    // must not go silent on the arm that answers.
    const throwingFn = async () => {
      throw new Error('router exploded');
    };
    const withPick = await decideLaneDispatch({
      laneKey: LANE,
      taskIds: [TASK],
      laneText: 'x',
      config: {
        workers: [{ name: 'codex' }] as PaConfig['workers'],
        bg_tasks: {} as PaConfig['bg_tasks'],
        model_router: LIVE,
      },
      routeTurnFn: throwingFn,
      manualSelects: { [TASK]: PICK_CODEX },
      readRequests: () => new Map(),
    } as LaneDispatchInput);
    assert.equal(withPick.decision, 'rule', 'a resolved pick is a pin even on the error arm');
    assert.equal(withPick.reason, 'error');
    assert.equal(withPick.preferredWorker, 'codex');
    assert.deepEqual(withPick.manualSelect, { cli: 'codex', modelSource: 'worker-default' });

    const noPick = await decideLaneDispatch({
      laneKey: LANE,
      taskIds: [TASK],
      laneText: 'x',
      config: {
        workers: [{ name: 'codex' }] as PaConfig['workers'],
        bg_tasks: {} as PaConfig['bg_tasks'],
        model_router: LIVE,
      },
      routeTurnFn: throwingFn,
      readRequests: () => new Map(),
    } as LaneDispatchInput);
    assert.equal(noPick.decision, 'floor', 'no pick: the error arm is byte-identical to today');
    assert.ok(!('manualSelect' in noPick));
    assert.equal(noPick.preferredWorker, undefined);
  });
});
