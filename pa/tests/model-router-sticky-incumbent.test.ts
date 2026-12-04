/**
 * Sticky-incumbent wave (2026-10-26, WP-1): the sticky incumbent is a
 * SERVING stamp — who served the thread's last turn, never who asked or
 * routed it. Three units under test:
 *
 *   R1 — context-reader answer-rows-only filter + `incumbentWorkerAt`
 *        (the R1 case bodies live beside the rewritten fossil pin in
 *        model-router-context.test.ts; this file holds the units that needed
 *        new symbols).
 *   R2 — thread-store picker: `newestServingSession` /
 *        `readTopicServingIncumbent` (highest-n record carrying a captured
 *        `session`; status-independent; sessionless records never served).
 *   R3 — routeTurn TTL (consumer-side, per the spec §1 truth table):
 *        a stamp older than LANE_SESSION_TTL_MS releases the incumbent
 *        (info log, sticky:false, NO stickBreakReason word); fresh, absent
 *        and unparseable stamps keep it.
 *   MS — operator model-select displacement (2026-11-13 wave, WP-B, SPEC
 *        §1.8 + §2 Correction 8): a resolvable pick displaces a live
 *        incumbent AT the stickiness step (sticky:false,
 *        stickBreakReason:'manual-select'), the pick applies to the RESULT
 *        only (shadow stays the brain's counterfactual), and a no-pick /
 *        not-resolvable turn is byte-identical to pre-wave behavior.
 */

import './test-env-guard.js';
import { describe, it, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'path';
import { createTempPaHome, cleanup } from './helpers.js';
import { newestServingSession, readTopicServingIncumbent } from '../src/lib/lane-engine/thread-store.js';
import type { ThreadRecord } from '../src/lib/lane-engine/thread-store.js';
import { isIncumbentFresh } from '../src/lib/model-router/context-reader.js';
import { parseModelRouter } from '../src/config.js';
import { routeTurn } from '../src/lib/model-router/router.js';
import type { RouteTurnInput } from '../src/lib/model-router/router.js';
import type { ShadowRecord } from '../src/lib/model-router/shadow.js';
import type { ModelRouterPolicyRow, EffortScore } from '../src/types.js';
import type { TypeSafeRequest, TypeSafeResult } from '../src/lib/typesafe-client.js';

let tempDir: string;

beforeEach(async () => {
  tempDir = await createTempPaHome();
});

afterEach(async () => {
  await cleanup(tempDir);
});

// --- R2 fixture -------------------------------------------------------------

/** Minimal valid ThreadRecord; only id/n/session matter to the picker. */
function rec(id: string, n: number, session?: { worker: string; started_at: string }): ThreadRecord {
  return {
    id,
    n,
    title: `t ${id}`,
    goal: 'do the thing',
    status: 'done',
    createdAt: '2026-10-26T10:00:00Z',
    updatedAt: '2026-10-26T10:05:00Z',
    workdir: join(tempDir, 'wd'),
    runSeq: 0,
    attempts: 0,
    pendingInput: [],
    ...(session ? { session: { session_id: `s-${id}`, worker: session.worker, started_at: session.started_at } } : {}),
  } as ThreadRecord;
}

// --- R3 fixture (the model-router-skill-dispatch.test.ts:401-417 pattern) ---

const TABLE: ModelRouterPolicyRow[] = [
  { worker: 'zclaude', max_tier: 'standard', max_score: 4 } as ModelRouterPolicyRow,
  { worker: 'codex', max_tier: 'standard', max_score: 4 } as ModelRouterPolicyRow,
];

function liveBlock(): Record<string, unknown> {
  return { table: TABLE };
}

const NOW = new Date('2026-10-26T12:00:00Z');
const ONE_H = 60 * 60 * 1000;

function cannedAsk(): (req: TypeSafeRequest) => Promise<TypeSafeResult> {
  return (req: TypeSafeRequest): Promise<TypeSafeResult> => {
    const answers: Record<string, unknown> = {};
    for (const [id, q] of Object.entries(req.questions ?? {})) {
      const options = Object.keys((q as { criteria?: Record<string, unknown> }).criteria ?? {});
      if (options.length === 0) continue;
      if (id === 'tier') answers.tier = { type: 'choice', choice: 'standard', probabilities: { standard: 0.9, quick_lookup: 0.05 }, confidence: 0.9 };
      else if (id === 'score') answers.score = { type: 'choice', choice: '3', probabilities: { '3': 0.9 }, confidence: 0.9 };
      else if (id === 'chain') answers.chain = { type: 'choice', choice: 'codex', probabilities: { codex: 0.9, zclaude: 0.05 }, confidence: 0.9 };
      else answers[id] = { type: 'choice', choice: options[0], probabilities: { [options[0]]: 0.5 }, confidence: 0.5 };
    }
    return Promise.resolve({ ok: true, answers, usage: { inputTokens: 1, outputTokens: 1 }, latencyMs: 1, status: 200, retries: 0 } as TypeSafeResult);
  };
}

const r3Common = {
  store: 'telegram' as const,
  threadId: '8306',
  conversationKey: 'c1',
  topicKey: '-100_8306',
  text: 'plan the migration carefully',
  textSource: 'turn-text' as const,
  pinPresent: false,
  baselineWorker: 'codex',
  config: parseModelRouter(liveBlock())!,
  workerNames: ['zclaude', 'codex'],
  now: NOW,
  ask: cannedAsk(),
  availability: async () => true,
  readEffortHistory: () => [],
  nowPeak: () => false,
};

// --- R2: the thread-store serving-incumbent picker ---------------------------

describe('newestServingSession — highest-n record carrying a captured session', () => {
  it('highest n with a session wins; a HIGHER sessionless record never wins (it never served)', () => {
    const picked = newestServingSession([
      rec('t-3', 3, { worker: 'zclaude', started_at: '2026-10-26T09:00:00Z' }),
      rec('t-7', 7, { worker: 'agy', started_at: '2026-10-26T09:30:00Z' }),
      rec('t-8', 8), // highest n overall — but sessionless, never served
    ]);
    assert.deepEqual(picked, { worker: 'agy', startedAt: '2026-10-26T09:30:00Z', n: 7 });
  });

  it('status-independent: a cancelled record’s session was a real serve', () => {
    const cancelled = rec('t-9', 9, { worker: 'codex', started_at: '2026-10-26T09:40:00Z' });
    cancelled.status = 'cancelled';
    const picked = newestServingSession([
      rec('t-5', 5, { worker: 'zclaude', started_at: '2026-10-26T09:00:00Z' }),
      cancelled,
    ]);
    assert.ok(picked);
    assert.equal(picked.worker, 'codex');
  });

  it('empty store and sessionless-only store -> undefined', () => {
    assert.equal(newestServingSession([]), undefined);
    assert.equal(newestServingSession([rec('t-1', 1), rec('t-2', 2)]), undefined);
  });
});

describe('readTopicServingIncumbent — real store file', () => {
  it('reads <PA_HOME>/topic-threads/<key>.json and returns the newest serving session', async () => {
    const dir = join(tempDir, 'topic-threads');
    mkdirSync(dir, { recursive: true });
    writeFileSync(
      join(dir, '-1000000000000_8306.json'),
      JSON.stringify({
        't-7': rec('t-7', 7, { worker: 'zclaude', started_at: new Date(NOW.getTime() - 10 * 60 * 1000).toISOString() }),
      }),
    );
    const got = await readTopicServingIncumbent('-1000000000000_8306');
    assert.ok(got);
    assert.equal(got.worker, 'zclaude');
    assert.equal(got.n, 7);
  });

  it('absent store -> undefined (fail-open, never throws)', async () => {
    assert.equal(await readTopicServingIncumbent('-100_404'), undefined);
  });
});

// --- isIncumbentFresh truth table (spec §1) ---------------------------------

describe('isIncumbentFresh — the TTL truth table', () => {
  it('at absent -> true (no TTL; skill hints and the grid axis)', () => {
    assert.equal(isIncumbentFresh(undefined, NOW.getTime()), true);
  });

  it('at unparseable -> true (fail-open: a broken stamp never kills stickiness)', () => {
    assert.equal(isIncumbentFresh('not-a-date', NOW.getTime()), true);
    assert.equal(isIncumbentFresh('', NOW.getTime()), true);
  });

  it('fresh (1h old) -> true; exactly 24h -> true (<=); expired (25h) -> false', () => {
    const ttlMs = 24 * 60 * 60 * 1000;
    assert.equal(isIncumbentFresh(new Date(NOW.getTime() - 1 * ONE_H).toISOString(), NOW.getTime()), true);
    assert.equal(isIncumbentFresh(new Date(NOW.getTime() - ttlMs).toISOString(), NOW.getTime()), true);
    assert.equal(isIncumbentFresh(new Date(NOW.getTime() - ttlMs - ONE_H).toISOString(), NOW.getTime()), false);
  });
});

// --- R3: routeTurn applies the TTL at the consumer ---------------------------

describe('routeTurn TTL on the serving stamp (spec §1 truth table)', () => {
  it('a 25h-old incumbent stamp is dropped: NOT sticky-keep, sticky:false, no stickBreakReason word', async () => {
    const shadow: ShadowRecord[] = [];
    const res = await routeTurn({
      ...r3Common,
      readContext: (() => ({
        priorTurns: [],
        incumbentWorker: 'zclaude',
        incumbentWorkerAt: new Date(NOW.getTime() - 25 * ONE_H).toISOString(),
      })) as never,
      shadowSink: (r: ShadowRecord) => shadow.push(r),
    });
    assert.notEqual(res.reason, 'sticky-keep');
    assert.equal(res.chosen?.worker, 'codex');
    const rec = shadow.find((r) => r.reason === res.reason);
    assert.ok(rec);
    assert.equal(rec.sticky, false);
    assert.equal(rec.stickBreakReason, undefined, 'a TTL drop is an info-only release, never a stickBreakReason word');
  });

  it('a 1h-old incumbent stamp is kept: sticky-keep on zclaude', async () => {
    const res = await routeTurn({
      ...r3Common,
      readContext: (() => ({
        priorTurns: [],
        incumbentWorker: 'zclaude',
        incumbentWorkerAt: new Date(NOW.getTime() - 1 * ONE_H).toISOString(),
      })) as never,
    });
    assert.equal(res.reason, 'sticky-keep');
    assert.equal(res.chosen?.worker, 'zclaude');
  });

  it('an at-less hint (input.incumbentWorker without incumbentWorkerAt) is never TTL’d', async () => {
    const res = await routeTurn({
      ...r3Common,
      incumbentWorker: 'zclaude',
    });
    assert.equal(res.reason, 'sticky-keep');
    assert.equal(res.chosen?.worker, 'zclaude');
  });

  it('an unparseable stamp is kept (fail-open)', async () => {
    const res = await routeTurn({
      ...r3Common,
      readContext: (() => ({
        priorTurns: [],
        incumbentWorker: 'zclaude',
        incumbentWorkerAt: 'not-a-date',
      })) as never,
    });
    assert.equal(res.reason, 'sticky-keep');
    assert.equal(res.chosen?.worker, 'zclaude');
  });
});

// --- MS: operator model-select displacement (WP-B, SPEC §1.8 + Correction 8) --

// A catalog fixture in the temp PA_HOME so model/effort-pinned picks RESOLVE
// (resolveManualSelect checks the pick's model against the live candidate
// pool — with no catalog the pool is empty and every model-pinned pick is
// not-resolvable). The wave seam reads the REAL deps inside routeTurn, so the
// fixture rides PA_HOME, not hand-built deps.
const MS_CATALOG = {
  version: 1,
  generatedAt: '2026-11-13T00:00:00.000Z',
  workers: {
    zclaude: {
      live: ['glm-5.3', 'glm-5.3-flash'],
      source: 'test fixture',
      probed: false,
      default: 'glm-5.3',
    },
    codex: {
      live: ['gpt-5.1', 'gpt-5.1-codex'],
      source: 'test fixture',
      probed: false,
      default: 'gpt-5.1',
    },
  },
  deprecated: {},
};

function msHome(): void {
  writeFileSync(join(tempDir, 'model-catalog.json'), JSON.stringify(MS_CATALOG));
}

/** r3Common + a deterministic no-incumbent context; `over` adds the case's
 *  incumbent hint / pick. */
function msInput(over: Partial<RouteTurnInput> = {}): RouteTurnInput {
  return {
    ...r3Common,
    readContext: (() => ({ priorTurns: [] })) as never,
    ...over,
  };
}

/** The canned chain: codex p0.9 heads, zclaude p0.05 follows. */
const MS_BRAIN_CHAIN = [{ worker: 'codex', p: 0.9 }, { worker: 'zclaude', p: 0.05 }];
const MS_BRAIN_HOPS = [
  { worker: 'codex', model: 'gpt-5.1', effort: 'medium' },
  { worker: 'zclaude', model: 'glm-5.3', effort: 'medium' },
];

describe('MS — operator model-select displacement (SPEC §1.8 + Correction 8)', () => {
  it('MS-1 a resolvable pick DISPLACES a sticky incumbent: sticky:false + break word, shadow stays brain-side, result carries the pick', async () => {
    msHome();
    const shadow: ShadowRecord[] = [];
    const res = await routeTurn({
      ...msInput(),
      incumbentWorker: 'codex', // at-less hint — sticky keeps codex (p0.9 head anyway)
      manualSelect: { cli: 'zclaude', model: 'glm-5.3-flash', effort: 'high' },
      shadowSink: (r: ShadowRecord) => shadow.push(r),
    });
    assert.equal(res.outcome, 'routed');
    // The RESULT carries the pick: chain head = pick (entries keep their p),
    // picked hop carries the resolved model/effort overrides.
    assert.deepEqual(res.chain, [{ worker: 'zclaude', p: 0.05 }, { worker: 'codex', p: 0.9 }]);
    assert.deepEqual(res.hops, [
      { worker: 'zclaude', model: 'glm-5.3-flash', effort: 'high' },
      { worker: 'codex', model: 'gpt-5.1', effort: 'medium' },
    ]);
    // The SHADOW stays the brain's counterfactual: brain chain order/choice,
    // sticky:false with the displacement word.
    const rec = shadow.find((r) => r.reason === res.reason);
    assert.ok(rec);
    assert.equal(rec.sticky, false);
    assert.equal(rec.stickBreakReason, 'manual-select');
    assert.deepEqual(rec.chain, MS_BRAIN_CHAIN);
    assert.deepEqual(rec.chosen, { worker: 'codex', model: 'gpt-5.1', effort: 'medium', outcome: 'applied' });
  });

  it('MS-2 pick cli === incumbent: sticky STAYS true, NO break word, hop tunables still overridden', async () => {
    msHome();
    const shadow: ShadowRecord[] = [];
    const res = await routeTurn({
      ...msInput(),
      incumbentWorker: 'codex',
      manualSelect: { cli: 'codex', model: 'gpt-5.1-codex', effort: 'high' },
      shadowSink: (r: ShadowRecord) => shadow.push(r),
    });
    assert.equal(res.outcome, 'routed');
    assert.equal(res.reason, 'sticky-keep', 'the operator picked the incumbent — the keep stands');
    // Correction 8: sticky true, no stickBreakReason (nothing broke).
    const rec = shadow.find((r) => r.reason === res.reason);
    assert.ok(rec);
    assert.equal(rec.sticky, true);
    assert.equal(rec.stickBreakReason, undefined);
    // The picked hop's model/effort are overridden by the pick.
    assert.deepEqual(res.hops?.[0], { worker: 'codex', model: 'gpt-5.1-codex', effort: 'high' });
    // The brain's chosen/shadow tunables stay (shadow is the counterfactual).
    assert.deepEqual(rec.chosen, { worker: 'codex', model: 'gpt-5.1', effort: 'medium', outcome: 'applied' });
  });

  it('MS-3 a pick with NO incumbent: no break word (nothing broke), chain head = pick, hop overridden', async () => {
    msHome();
    const shadow: ShadowRecord[] = [];
    const res = await routeTurn({
      ...msInput(),
      manualSelect: { cli: 'zclaude', model: 'glm-5.3-flash' },
      shadowSink: (r: ShadowRecord) => shadow.push(r),
    });
    assert.equal(res.outcome, 'routed');
    assert.equal(res.reason, 'table-rank');
    const rec = shadow.find((r) => r.reason === res.reason);
    assert.ok(rec);
    assert.equal(rec.sticky, false);
    assert.equal(rec.stickBreakReason, undefined, 'no incumbent — nothing displaced, no break word');
    assert.equal(res.chain?.[0].worker, 'zclaude');
    // Only the PINNED levels override: the pick names no effort, so the
    // brain's projected effort on that hop stays (applyManualSelect contract).
    assert.deepEqual(res.hops?.[0], { worker: 'zclaude', model: 'glm-5.3-flash', effort: 'medium' });
  });

  it('MS-4 a NOT-resolvable pick (retired model) is byte-identical to the no-pick run — result AND shadow line', async () => {
    msHome();
    const baselineShadow: ShadowRecord[] = [];
    const baseline = await routeTurn({
      ...msInput(),
      incumbentWorker: 'codex',
      shadowSink: (r: ShadowRecord) => baselineShadow.push(r),
    });
    const pickShadow: ShadowRecord[] = [];
    const picked = await routeTurn({
      ...msInput(),
      incumbentWorker: 'codex',
      manualSelect: { cli: 'zclaude', model: 'glm-4-retired' },
      shadowSink: (r: ShadowRecord) => pickShadow.push(r),
    });
    // Byte-identical result and shadow line (key order included — same
    // construction path both runs).
    assert.equal(JSON.stringify(picked), JSON.stringify(baseline));
    assert.equal(JSON.stringify(pickShadow), JSON.stringify(baselineShadow));
    // And the incumbent keep survived: the pick never displaced it.
    const rec = pickShadow.find((r) => r.reason === baseline.reason);
    assert.ok(rec);
    assert.equal(rec.sticky, true);
    assert.equal(rec.stickBreakReason, undefined);
  });

  it('MS-5 NO pick present: the shadow line is the pre-wave shape plus the always-live scoring fields', async () => {
    // NO catalog fixture — the classic r3Common env. Scoring is always live,
    // so the record carries scoring/scores/headroom; the pin is the rest of
    // the record, undefined keys included, plus the scoring fields' shape
    // (their values depend on the fleet snapshot, not on the pick).
    const shadow: ShadowRecord[] = [];
    await routeTurn({
      ...r3Common,
      shadowSink: (r: ShadowRecord) => shadow.push(r),
    });
    assert.equal(shadow.length, 1);
    const { scoring, scores, headroom, ...rest } = shadow[0];
    assert.equal(scoring, 'live');
    assert.deepEqual((scores ?? []).map((e) => e.worker), ['codex', 'zclaude']);
    assert.deepEqual(Object.keys(headroom ?? {}).sort(), ['codex', 'zclaude']);
    assert.deepEqual(rest, {
      at: NOW.toISOString(),
      topicKey: '-100_8306',
      store: 'telegram',
      textSource: 'turn-text',
      tier: 'standard',
      score: 3,
      confidence: 0.9,
      chosen: { worker: 'codex', model: undefined, effort: 'medium', outcome: 'applied' },
      baseline: { worker: 'codex' },
      pinPresent: false,
      disagreement: false,
      sticky: false,
      stickBreakReason: undefined,
      effortScore: 3,
      effortMove: 'fresh',
      chain: [{ worker: 'codex', p: 0.9 }, { worker: 'zclaude', p: 0.05 }],
      reason: 'table-rank',
    } as unknown as ShadowRecord);
  });

  it('MS-6 shadow stays brain-side with a pick applied: brain chain + chosen, effortScore/effortMove untouched by the pick', async () => {
    msHome();
    const shadow: ShadowRecord[] = [];
    await routeTurn({
      ...msInput(),
      incumbentWorker: 'codex',
      manualSelect: { cli: 'zclaude', model: 'glm-5.3-flash', effort: 'high' },
      shadowSink: (r: ShadowRecord) => shadow.push(r),
    });
    const rec = shadow.find((r) => r.stickBreakReason === 'manual-select');
    assert.ok(rec, 'the displacement word is present');
    assert.deepEqual(rec.chain, MS_BRAIN_CHAIN, 'the shadow chain is the BRAIN order, never the pick order');
    assert.deepEqual(rec.chosen, { worker: 'codex', model: 'gpt-5.1', effort: 'medium', outcome: 'applied' },
      'the shadow chosen is the BRAIN choice, never the pick');
    assert.equal(rec.effortScore, 3);
    assert.equal(rec.effortMove, 'fresh');
  });

  it('MS-7 the seam applies the pick: displacement + pick head + hop override (the pick is not a pin)', async () => {
    msHome();
    const shadow: ShadowRecord[] = [];
    const res = await routeTurn({
      ...msInput(),
      incumbentWorker: 'codex',
      manualSelect: { cli: 'zclaude', model: 'glm-5.3-flash', effort: 'high' },
      config: parseModelRouter({ ...liveBlock() })!,
      shadowSink: (r: ShadowRecord) => shadow.push(r),
    });
    const rec = shadow.find((r) => r.reason === res.reason);
    assert.equal(rec?.sticky, false);
    assert.equal(rec?.stickBreakReason, 'manual-select');
    assert.equal(res.chain?.[0].worker, 'zclaude');
    assert.deepEqual(res.hops?.[0], { worker: 'zclaude', model: 'glm-5.3-flash', effort: 'high' });
  });

  it('MS-8 effort ratchet counterfactual intact: a pick pinning effort does not touch the ratchet words', async () => {
    msHome();
    const shadow: ShadowRecord[] = [];
    const res = await routeTurn({
      ...msInput(),
      incumbentWorker: 'codex',
      manualSelect: { cli: 'codex', model: 'gpt-5.1-codex', effort: 'high' },
      readEffortHistory: () => [{ score: 2 as EffortScore }], // held 2, need 3 -> 'up'
      shadowSink: (r: ShadowRecord) => shadow.push(r),
    });
    assert.equal(res.outcome, 'routed');
    assert.equal(res.hops?.[0].effort, 'high', 'the pick pins the hop effort');
    const rec = shadow.find((r) => r.reason === res.reason);
    assert.ok(rec);
    assert.equal(rec.effortScore, 3, 'the ratcheted score is recorded, never the pick');
    assert.equal(rec.effortMove, 'up', 'the ratchet move word is recorded, never suppressed by the pick');
  });
});
