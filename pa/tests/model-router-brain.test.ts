// Unified routing brain (phase B, WP-B3) — `brain.ts` + the router
// pass-through. Case ids BR1..BR10, byte-for-byte from PHASE-B SPEC §4.4.
//
// Seams only: the `ask` stub is the classifier test's `extAsk` pattern (it
// answers arbitrary extra questions), `availability` is a constant-true stub,
// `readContext` returns undefined (a voice-inbox store has no archive turn) and
// `readEffortHistory` returns []. No network, no key, no live state: the shadow
// file lives in a per-test temp dir, so BR7 never reads the operator's
// `~/.pa/model-router-shadow.jsonl`.

import { describe, it, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, readFileSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  BRAIN_CARRY_MAX_CHARS,
  DEFAULT_CONFIDENCE_FLOOR,
  carryFromRouteTurnResult,
  confidenceLabel,
  parseBrainCarry,
  routeTurnResultFromCarry,
  routeWorkItem,
  serializeBrainCarry,
} from '../src/lib/model-router/brain.js';
import type { BrainCarry, BrainConfig, WorkItem } from '../src/lib/model-router/brain.js';
import type { LadderDeps } from '../src/lib/model-router/ladder.js';
import type { RouteTurnResult } from '../src/lib/model-router/router.js';
import type { ModelRouterConfig, ModelRouterPolicyRow } from '../src/types.js';
import type { AskOptions, TypeSafeAnswer, TypeSafeRequest, TypeSafeResult } from '../src/lib/typesafe-client.js';

let home = '';
beforeEach(() => {
  home = mkdtempSync(join(tmpdir(), 'mr-brain-'));
  process.env.PA_HOME = home;
});
afterEach(() => {
  try { rmSync(home, { recursive: true, force: true }); } catch { /* scratch */ }
  delete process.env.PA_HOME;
});

const shadowPath = (): string => join(home, 'shadow.jsonl');

function shadowLines(): any[] {
  const p = shadowPath();
  if (!existsSync(p)) return [];
  return readFileSync(p, 'utf8')
    .split('\n')
    .filter((l) => l.trim().length > 0)
    .map((l) => JSON.parse(l));
}

// The spec §4.4 fixture: three table rows so `wa` (quick_lookup/2) cannot
// serve the `standard`/3 need and `wb`'s row model `mb` is a real value the
// hop must carry.
const TABLE: ModelRouterPolicyRow[] = [
  { worker: 'wa', max_tier: 'quick_lookup', max_score: 2 },
  { worker: 'wb', model: 'mb', max_tier: 'standard', max_score: 3 },
  { worker: 'wc', max_tier: 'rich_toolchain', max_score: 5 },
];

/** The classifier test's `extAsk`: tier + score plus arbitrary extra answers,
 *  bypassing the client's strict all-questions validation the way a real model
 *  that answers only some questions would. */
function brainAsk(
  extra: Record<string, { choice: string; probabilities?: Record<string, number>; confidence?: number }>,
  capture?: { req?: TypeSafeRequest },
) {
  return (req: TypeSafeRequest, _opts: AskOptions): Promise<TypeSafeResult> => {
    if (capture) capture.req = req;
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
    return Promise.resolve({
      ok: true,
      answers,
      usage: { inputTokens: 10, outputTokens: 5 },
      latencyMs: 1,
      status: 200,
      retries: 0,
    });
  };
}

// The union answer BR1 drives: `place` into the ONE offered area, at 0.95,
// plus the spec's chain answer (probabilities are the chain payload).
const PLACE_ASK = {
  placement: { choice: 'place', confidence: 0.95 },
  target: { choice: '-1001234567890_5001', confidence: 0.95 },
  chain: { choice: 'wb', probabilities: { wb: 0.7, wc: 0.2, wa: 0.1 }, confidence: 0.8 },
};

function brainConfig(over: Partial<ModelRouterConfig> = {}): BrainConfig {
  return {
    model_router: {
      table: TABLE,
      shadow_path: shadowPath(),
      ...over,
    } as ModelRouterConfig,
    workers: [{ name: 'wa' }, { name: 'wb' }, { name: 'wc' }],
  };
}

function item(over: Partial<WorkItem> = {}): WorkItem {
  return {
    id: 'vi-0123456789ab',
    kind: 'operator-turn',
    origin: { channel: 'pwa' },
    text: 'buy a new kettle',
    textSource: 'ledger-request',
    askPlacement: true,
    hasOrigin: false,
    candidates: {
      conversations: [],
      areas: [{ id: '-1001234567890_5001', name: 'Shopping' }],
    },
    store: 'voice-inbox',
    topicKey: '0_0',
    threadId: '0',
    conversationKey: 'vi-0123456789ab',
    baselineWorker: 'wa',
    now: new Date(),
    ...over,
  };
}

/** The four seams every case shares. */
const deps = {
  availability: async () => true,
  readContext: () => undefined,
  readEffortHistory: () => [],
};

// ---------------------------------------------------------------------------

describe('BR1/BR2 — the brain asks the union question and produces the carry', () => {
  it('BR1: place into the offered area at 0.95 -> the placement, the carry and a HIGH confidence', async () => {
    const got = await routeWorkItem(item(), brainConfig(), { ...deps, ask: brainAsk(PLACE_ASK) });
    assert.ok(got, 'a routed decision is always produced');
    assert.deepEqual(got.placement, { kind: 'place', areaKey: '-1001234567890_5001' });
    assert.equal(got.rung, 1);
    assert.deepEqual(got.needs, { tier: 'standard', score: 3 });
    assert.equal(got.confidence, 0.95);
    assert.equal(got.confidenceLabel, 'high', '0.95 is at or above the default 0.9 floor');
    assert.equal(got.chosen.worker, 'wb');
    assert.deepEqual(got.carry.v, 1);
    assert.equal(got.carry.tier, 'standard');
    assert.equal(got.carry.score, 3);
    assert.deepEqual(got.carry.chain, ['wb', 'wc'], 'the satisfying workers in probability order (wa cannot serve)');
    assert.deepEqual(
      got.carry.hops,
      [
        { worker: 'wb', model: 'mb' },
        { worker: 'wc' },
      ],
      'hop[0] is the choice with its row model; no effort key without a projection',
    );
    assert.equal(got.carry.confidence, 'high');
  });

  it('BR2: the same answer at 0.5 is LOW confidence, and the placement does not change', async () => {
    const got = await routeWorkItem(item(), brainConfig(), {
      ...deps,
      ask: brainAsk({
        ...PLACE_ASK,
        placement: { choice: 'place', confidence: 0.5 },
        target: { choice: '-1001234567890_5001', confidence: 0.5 },
      }),
    });
    assert.ok(got);
    assert.equal(got.confidence, 0.5);
    assert.equal(got.confidenceLabel, 'low');
    assert.equal(got.carry.confidence, 'low');
    assert.deepEqual(got.placement, { kind: 'place', areaKey: '-1001234567890_5001' });
    // K3: the label only ever reads the floor; the absent floor is 0.9 (N5).
    assert.equal(DEFAULT_CONFIDENCE_FLOOR, 0.9);
    assert.equal(confidenceLabel(0.5, undefined), 'low');
    assert.equal(confidenceLabel(undefined, undefined), undefined, 'nothing asked -> no label');
  });
});

// ---------------------------------------------------------------------------

describe('BR3 — askPlacement:false is not asked at all (B-D5)', () => {
  it('no placement question, no conversations/areas state, no placement, and the carry is still produced', async () => {
    const capture: { req?: TypeSafeRequest } = {};
    const got = await routeWorkItem(item({ askPlacement: false }), brainConfig(), {
      ...deps,
      ask: brainAsk({ chain: PLACE_ASK.chain }, capture),
    });
    assert.ok(got);
    const req = capture.req!;
    assert.ok(req);
    assert.equal(req.questions.placement, undefined, 'the union question is not asked');
    const state = req.state as Record<string, unknown>;
    assert.equal(state.conversations, undefined);
    assert.equal(state.areas, undefined);
    assert.deepEqual(got.placement, { kind: 'none' });
    assert.ok(got.carry, 'a carry is still produced — the need was classified');
    assert.equal(got.carry.confidence, undefined, 'no question was asked -> no label');
    assert.equal(got.union, undefined);
  });
});

// ---------------------------------------------------------------------------

describe('BR4 — a failed ask is fail-open (undefined), not a guessed decision', () => {
  it('ok:false -> the brain resolves undefined so the caller keeps today\'s path', async () => {
    // The classifier test's own failure literal (model-router-classifier.test.ts:110).
    const ask = (): Promise<TypeSafeResult> => Promise.resolve({ ok: false, error: 'timeout', latencyMs: 1, retries: 0 });
    const got = await routeWorkItem(item(), brainConfig(), { ...deps, ask });
    assert.equal(got, undefined);
  });
});

// ---------------------------------------------------------------------------

describe('BR5/BR6 — the carry round-trips through serialize/parse and is strictly validated', () => {
  const base: BrainCarry = {
    v: 1,
    tier: 'standard',
    score: 3,
    chain: ['wb', 'wc'],
    hops: [{ worker: 'wb', model: 'mb' }, { worker: 'wc' }],
    confidence: 'high',
  };

  it('BR5: serialize -> parse -> the identical carry, in the canonical key order', () => {
    assert.deepEqual(parseBrainCarry(JSON.parse(serializeBrainCarry(base))), base);
    assert.deepEqual(
      Object.keys(JSON.parse(serializeBrainCarry(base))),
      ['v', 'tier', 'score', 'chain', 'hops', 'confidence'],
      'an absent optional key is OMITTED, never serialized as undefined',
    );
    assert.deepEqual(
      Object.keys(JSON.parse(serializeBrainCarry({ ...base, effort_proj: 'nearest' }))),
      ['v', 'tier', 'score', 'chain', 'hops', 'confidence', 'effort_proj'],
      'effort_proj rides LAST when present',
    );
  });

  it('BR6: every violation is refused -> undefined', () => {
    assert.equal(parseBrainCarry({ ...base, x: 1 }), undefined, 'an unknown key');
    assert.equal(parseBrainCarry({ ...base, v: 2 }), undefined, 'a wrong version');
    assert.equal(parseBrainCarry({ ...base, score: 6 }), undefined, 'a score above 5');
    assert.equal(parseBrainCarry({ ...base, score: 3.5 }), undefined, 'a non-integer score');
    assert.equal(parseBrainCarry({ ...base, chain: [] }), undefined, 'an empty chain');
    assert.equal(parseBrainCarry({ ...base, chain: ['wb', 'wb'] }), undefined, 'a duplicate chain worker');
    assert.equal(parseBrainCarry({ ...base, hops: [{ worker: 'wb', x: 1 }] }), undefined, 'an unknown hop key');
    assert.equal(parseBrainCarry({ ...base, confidence: 'medium' }), undefined, 'a confidence outside the vocabulary');
    // An object whose serialized JSON exceeds the cap. The can-fail proof: the
    // shrunk twin is accepted, so the refusal above is the CAP and nothing else.
    const big = {
      ...base,
      hops: Array.from({ length: 16 }, (_, i) => ({
        worker: `${'w'.repeat(63)}${i}`,
        model: 'm'.repeat(128),
        effort: 'e'.repeat(128),
      })),
    };
    assert.ok(JSON.stringify(big).length > BRAIN_CARRY_MAX_CHARS, 'the fixture really is over the cap');
    assert.equal(parseBrainCarry(big), undefined, 'over 2000 serialized characters');
    assert.deepEqual(
      parseBrainCarry({ ...base, hops: [big.hops[0]] }),
      { ...base, hops: [big.hops[0]] },
      'one hop of the same shape IS accepted — the refusal is the length, not the shape',
    );
  });
});

// ---------------------------------------------------------------------------

describe('BR7 — the union answer is recorded on the router shadow line', () => {
  it('the shadow line\'s placement is the union answer, with conversations + areas as the candidate count', async () => {
    const got = await routeWorkItem(item(), brainConfig(), { ...deps, ask: brainAsk(PLACE_ASK) });
    assert.ok(got);
    const lines = shadowLines();
    assert.equal(lines.length, 1, 'exactly one line for one routed turn');
    assert.deepEqual(
      lines[0].placement,
      { choice: 'place', targets: ['-1001234567890_5001'], candidates: 1 },
      '0 conversations + 1 area = 1; the union answer rides the SAME placement field',
    );
  });
});

// ---------------------------------------------------------------------------

describe('BR8/BR9 — a carry read back as a routed result (the KNOWN LOSS is pinned)', () => {
  it('BR8: tier, score, chain and hops survive the round trip', async () => {
    const c: BrainCarry = {
      v: 1,
      tier: 'rich_toolchain',
      score: 5,
      chain: ['wc', 'wb'],
      hops: [{ worker: 'wc' }, { worker: 'wb', model: 'mb', effort: 'high' }],
      effort_proj: 'applied',
    };
    const back = carryFromRouteTurnResult(routeTurnResultFromCarry(c), undefined);
    assert.ok(back);
    assert.equal(back.tier, c.tier);
    assert.equal(back.score, c.score);
    assert.deepEqual(back.chain, c.chain);
    assert.deepEqual(back.hops, c.hops);
    assert.equal(back.effort_proj, 'applied', 'effort_proj DOES survive — it rides chosen.outcome');
  });

  it('BR9: the confidence LABEL does NOT survive, by design — pinned so it cannot drift silently', async () => {
    const c: BrainCarry = {
      v: 1,
      tier: 'standard',
      score: 3,
      chain: ['wb', 'wc'],
      hops: [{ worker: 'wb', model: 'mb' }, { worker: 'wc' }],
      confidence: 'high',
    };
    const back = carryFromRouteTurnResult(routeTurnResultFromCarry(c), undefined);
    assert.ok(back);
    assert.ok(!('confidence' in back), 'the LABEL is lost; consumers read it off the parsed carry instead');
  });
});

// ---------------------------------------------------------------------------

describe('BR10 — the PRODUCER refuses an over-cap carry (fail-open at the source)', () => {
  const overCap: RouteTurnResult = {
    outcome: 'routed',
    tier: 'rich_toolchain',
    score: 5,
    chosen: { worker: `${'w'.repeat(63)}0` },
    chain: Array.from({ length: 16 }, (_, i) => ({ worker: `${'w'.repeat(63)}${i}` })),
    hops: Array.from({ length: 16 }, (_, i) => ({
      worker: `${'w'.repeat(63)}${i}`,
      model: 'm'.repeat(128),
      effort: 'e'.repeat(128),
    })),
    reason: 'table-rank',
  };

  it('carryFromRouteTurnResult returns undefined rather than building a carry the reader must drop', () => {
    assert.equal(carryFromRouteTurnResult(overCap, undefined), undefined);
    // The can-fail proof: the same shape UNDER the cap is accepted, so the
    // refusal above is the 2000-character bound and nothing else.
    const underCap: RouteTurnResult = { ...overCap, hops: overCap.hops!.slice(0, 1) };
    assert.ok(carryFromRouteTurnResult(underCap, undefined), 'the same shape under the cap is carried');
  });

  it('routeWorkItem resolves undefined (the caller keeps today\'s path) instead of shipping a doomed carry', async () => {
    const got = await routeWorkItem(item(), brainConfig(), {
      ...deps,
      ask: brainAsk(PLACE_ASK),
      routeTurnFn: async () => overCap,
    });
    assert.equal(got, undefined);
  });
});

// ---------------------------------------------------------------------------
// Phase C (WP-C4): the brain climbs the ladder (rung 1 -> rung 2) and the carry
// carries the rung. Case ids BR9..BR14, byte-for-byte from PHASE-C SPEC §4.6.
//
// NOTE on ids: phase B already spent BR1..BR10 in this file (its BR9 pins the
// lost confidence LABEL and its BR10 pins the over-cap refusal). The phase-C
// table re-uses the numbers BR9/BR10 for DIFFERENT cases. No phase-B id is
// renamed here - the two phase-C rows keep their SPEC ids and are marked
// "(phase C)" so the duplicate label is unambiguous in the TAP output.

describe('BR9/BR10 (phase C) — the carry key set carries the rung, and only the rung', () => {
  const withRung: BrainCarry = {
    v: 1,
    tier: 'standard',
    score: 3,
    chain: ['wb'],
    hops: [],
    rung: 2,
  };

  it('BR9: serialize -> keys in canonical order with rung LAST, and parse round-trips it', () => {
    const json = serializeBrainCarry(withRung);
    assert.deepEqual(
      Object.keys(JSON.parse(json)),
      ['v', 'tier', 'score', 'chain', 'hops', 'rung'],
      'rung serializes LAST, after the absent effort_proj',
    );
    assert.deepEqual(parseBrainCarry(JSON.parse(json)), withRung, 'the parsed carry IS the input');
  });

  it('BR10: every rung value outside {2} refuses the WHOLE carry', () => {
    const base = { v: 1, tier: 'standard', score: 3, chain: ['wb'], hops: [] };
    // The control: absent = rung 1, accepted, and no `rung` key comes back.
    assert.deepEqual(parseBrainCarry({ ...base }), { ...base }, 'an absent rung is rung 1');
    assert.equal(parseBrainCarry({ ...base, rung: 1 }), undefined, 'rung 1 rides no key — spelling it is invalid');
    assert.equal(parseBrainCarry({ ...base, rung: 3 }), undefined, 'rung 3 writes NO carry');
    assert.equal(parseBrainCarry({ ...base, rung: '2' }), undefined, 'the string "2"');
    assert.equal(parseBrainCarry({ ...base, rung: true }), undefined, 'a boolean');
  });
});

describe('BR11/BR12/BR13 (phase C) — routeWorkItem climbs to rung 2, and only when it should', () => {
  /** Rung 1 answers nothing: the classifier's own failure literal (BR4). */
  const noRung1 = (): Promise<TypeSafeResult> => Promise.resolve({ ok: false, error: 'timeout', latencyMs: 1, retries: 0 });

  const allHealthy: LadderDeps['healthFn'] = async (names) =>
    new Map(names.map((n) => [n, { isCoolingDown: false, consecutiveFailures: 0 }]));

  const slot = async () => ({ index: 1, release: async () => {} });

  function ladderConfig(): BrainConfig {
    return brainConfig({
      ladder: { judge_fallback: { timeout_ms: 90000, max_concurrent: 2 } },
    });
  }

  it('BR11: rung 1 fails -> the backup judge decides -> rung 2, and the carry says so', async () => {
    const got = await routeWorkItem(item(), ladderConfig(), {
      ...deps,
      ask: noRung1,
      ladder: {
        healthFn: allHealthy,
        acquireJudgeSlotFn: slot,
        judgeAskFactory: () => brainAsk(PLACE_ASK),
      },
    });
    assert.ok(got, 'the judge answered, so the brain resolves');
    assert.equal(got.rung, 2);
    assert.equal(got.carry.rung, 2, 'the rung travels on the carry so the destination never re-asks');
    assert.deepEqual(got.placement, { kind: 'place', areaKey: '-1001234567890_5001' });
    assert.equal(got.carry.tier, 'standard');
    assert.equal(got.carry.score, 3);
  });

  it('BR12: backup judge with no free slot -> BR4\'s fail-open is unchanged (no judge, no carry)', async () => {
    // A block without a `ladder` key still configures the backup judge with
    // its defaults, so the no-judge path is exercised through a busy slot.
    let asked = 0;
    const got = await routeWorkItem(item(), brainConfig(), {
      ...deps,
      ask: noRung1,
      ladder: {
        healthFn: allHealthy,
        acquireJudgeSlotFn: async () => null,
        judgeAskFactory: () => {
          asked += 1;
          return brainAsk(PLACE_ASK);
        },
      },
    });
    assert.equal(got, undefined, 'phase B\'s BR4 contract: a failed ask is undefined, not a guessed decision');
    assert.equal(asked, 0, 'the judge ask factory was never called');
  });

  it('BR13: ladderMode no-judge -> the judge is NEVER asked, whatever the config says', async () => {
    let asked = 0;
    const got = await routeWorkItem(item({ ladderMode: 'no-judge' }), ladderConfig(), {
      ...deps,
      ask: noRung1,
      ladder: {
        healthFn: allHealthy,
        acquireJudgeSlotFn: slot,
        judgeAskFactory: () => {
          asked += 1;
          return brainAsk(PLACE_ASK);
        },
      },
    });
    assert.equal(got, undefined, 'a destination never spawns a judge (C-D8)');
    assert.equal(asked, 0, 'the judge ask factory was never called');
  });
});

describe('BR14 (phase C) — carryFromRouteTurnResult writes rung 2 only when asked', () => {
  const routed: RouteTurnResult = {
    outcome: 'routed',
    tier: 'standard',
    score: 3,
    chosen: { worker: 'wb', model: 'mb' },
    chain: [{ worker: 'wb' }, { worker: 'wc' }],
    hops: [{ worker: 'wb', model: 'mb' }, { worker: 'wc' }],
    reason: 'table-rank',
  };

  it('the third argument rides the carry; omitting it keeps the key absent', () => {
    const two = carryFromRouteTurnResult(routed, undefined, 2);
    assert.ok(two);
    assert.equal(two.rung, 2);
    const one = carryFromRouteTurnResult(routed, undefined);
    assert.ok(one);
    assert.ok(!('rung' in one), 'rung 1 writes NO rung key — absent is the encoding');
  });
});

// ---------------------------------------------------------------------------
// routing-brain-owns-dispatch WP-A (SPEC 2026-10-19 §0.1/§1): the WorkItem
// carries resumeAsk + resumeBaseline and BrainDecision carries `resume?`.
// The threading into RouteTurnInput is inert until router.ts (WP-E) adds the
// fields — the ask semantics are pinned at the classifier level
// (model-router-classifier.test.ts); this block pins the brain-level shape.
// ---------------------------------------------------------------------------

describe('WP-A — resumeAsk/resumeBaseline ride the WorkItem without changing today\'s decision', () => {
  it('the fields are accepted and the decision shape is unchanged (resume undefined when unasked)', async () => {
    const withFields = await routeWorkItem(
      item({
        resumeAsk: {
          facts: {
            capture_exists: true,
            session_worker: 'wb',
            cli_compatible: true,
            in_flight: false,
            completion_mismatch: false,
            retry_count: 0,
          },
        },
        resumeBaseline: 'resume',
      }),
      brainConfig(),
      { ...deps, ask: brainAsk(PLACE_ASK) },
    );
    const without = await routeWorkItem(item(), brainConfig(), { ...deps, ask: brainAsk(PLACE_ASK) });
    assert.ok(withFields);
    assert.ok(without);
    assert.deepEqual(
      { ...withFields, needs: withFields.needs },
      { ...without, needs: without.needs },
      'today\'s decision (rung/placement/carry/confidence) is byte-identical with the fields set',
    );
    assert.equal(withFields.resume, undefined, 'no resume answer reached the brain -> decision.resume stays absent');
  });

  it('WP-A integration fix: a routed.resume flows through routeWorkItem into decision.resume (end to end)', async () => {
    const capture: { req?: TypeSafeRequest } = {};
    const FACTS = {
      capture_exists: true,
      session_worker: 'wb',
      cli_compatible: true,
      in_flight: false,
      completion_mismatch: false,
      retry_count: 0,
    };
    const got = await routeWorkItem(
      item({ resumeAsk: { facts: FACTS }, resumeBaseline: 'resume' }),
      brainConfig(),
      {
        ...deps,
        ask: brainAsk(
          {
            chain: { choice: 'wb', probabilities: { wb: 0.7, wc: 0.2, wa: 0.1 } },
            resume_mode: { choice: 'fresh' },
            resume_health: { choice: '2' },
          },
          capture,
        ),
      },
    );
    assert.ok(got, 'the brain resolves a routed decision');
    const req = capture.req!;
    assert.ok(req.questions.resume_mode, 'the resume questions reach the ask THROUGH the brain (router threading live)');
    assert.deepEqual((req.state as any).session_facts, FACTS, 'the facts block rides the ask state');
    assert.deepEqual(
      got.resume,
      { choice: 'fresh', health: 2 },
      'the router\'s resume answer is COPIED onto BrainDecision.resume (the missing line)',
    );
  });
});
