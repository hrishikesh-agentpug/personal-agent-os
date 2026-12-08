// `decideSkillDispatch` — the skill run's dispatch decision (unified-routing-brain
// phase A, WP-A7, SPEC §4.8). Unit level: an injected `routeTurnFn` spy and an
// injected `healthFn`, so every row of the SPEC's decision table is exercised
// without an ask and without a health snapshot.
//
// E2E proof that the answer actually reaches the dispatch seam lives in
// skill-dispatch-parity-e2e.test.ts (real `runCommand`, real fake workers);
// skill-worker-pin.test.ts covers the loader half of S21/S22.

import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { decideSkillDispatch, skillRouteKey } from '../src/lib/model-router/skill-dispatch.js';
import {
  resolveSkillClassificationText,
  SKILL_ARGS_MAX_CHARS,
  SKILL_PROCEDURE_MAX_CHARS,
  SKILL_PURPOSE_MAX_CHARS,
} from '../src/lib/model-router/classification-text.js';
import { parseModelRouter } from '../src/config.js';
import { readTurnContext } from '../src/lib/model-router/context-reader.js';
import { routeTurn } from '../src/lib/model-router/router.js';
import type { RouteTurnInput, RouteTurnResult } from '../src/lib/model-router/router.js';
import type { FloorHealth } from '../src/lib/model-router/floor.js';
import type { ModelRouterPolicyRow, WorkerConfig } from '../src/types.js';
import type { TypeSafeRequest, TypeSafeResult } from '../src/lib/typesafe-client.js';

// ---- fixtures -------------------------------------------------------------

const WORKERS: WorkerConfig[] = [
  { name: 'wm', command: 'x', args: [], priority: 1, manual_only: true, rate_limit_patterns: [] } as unknown as WorkerConfig,
  { name: 'wa', command: 'x', args: [], priority: 2, rate_limit_patterns: [] } as unknown as WorkerConfig,
  { name: 'wb', command: 'x', args: [], priority: 3, rate_limit_patterns: [] } as unknown as WorkerConfig,
  { name: 'wc', command: 'x', args: [], priority: 4, rate_limit_patterns: [] } as unknown as WorkerConfig,
];

/** SK5's table: `wm` is manual_only (never a floor pick), `wb` carries a model. */
const TABLE: ModelRouterPolicyRow[] = [
  { worker: 'wm', max_tier: 'quick_lookup', max_score: 2 } as ModelRouterPolicyRow,
  { worker: 'wa', max_tier: 'quick_lookup', max_score: 2 } as ModelRouterPolicyRow,
  { worker: 'wb', model: 'mb', max_tier: 'standard', max_score: 4 } as ModelRouterPolicyRow,
  { worker: 'wc', max_tier: 'rich_toolchain', max_score: 5 } as ModelRouterPolicyRow,
];

function liveBlock(over: Record<string, unknown> = {}): Record<string, unknown> {
  return { table: TABLE, ...over };
}

function healthMap(entries: Record<string, FloorHealth>): ReadonlyMap<string, FloorHealth> {
  return new Map(Object.entries(entries));
}

const CLEAN: FloorHealth = { isCoolingDown: false, consecutiveFailures: 0 };
const COOLING: FloorHealth = { isCoolingDown: true, consecutiveFailures: 0 };
const ONE_FAIL: FloorHealth = { isCoolingDown: false, consecutiveFailures: 1 };

/** A spy that records its input and returns a canned result. */
function spy(result: RouteTurnResult) {
  const seen: RouteTurnInput[] = [];
  const fn = async (input: RouteTurnInput): Promise<RouteTurnResult> => {
    seen.push(input);
    return result;
  };
  return { seen, fn };
}

const ALL_HEALTH: Record<string, FloorHealth> = { wm: CLEAN, wa: CLEAN, wb: CLEAN, wc: CLEAN };

const base = {
  skillName: 's1',
  frontmatter: {},
  body: 'Step 1.\n\nStep 2.',
  healthFn: async () => healthMap(ALL_HEALTH),
};

describe('decideSkillDispatch — decision table (SPEC §4.8)', () => {
  it('U1 row 1: an explicit --worker is an operator command; the brain is never asked', async () => {
    const s = spy({ outcome: 'routed', chain: [{ worker: 'wb' }], reason: 'table-rank' });
    const d = await decideSkillDispatch({
      ...base,
      frontmatter: { worker: 'wa' },
      commandWorker: 'wc',
      config: { workers: WORKERS, model_router: liveBlock() as never },
      routeTurnFn: s.fn as never,
    });
    assert.equal(d.decision, 'command');
    assert.equal(d.preferredWorker, 'wc');
    assert.equal(d.reason, 'cli-worker');
    assert.equal(s.seen.length, 0, 'no ask under a command');
  });

  it('U2 row 2: worker_pin: hard decides outright, no ask (S21)', async () => {
    const s = spy({ outcome: 'routed', chain: [{ worker: 'wb' }], reason: 'table-rank' });
    const d = await decideSkillDispatch({
      ...base,
      frontmatter: { worker: 'wa', worker_pin: 'hard' },
      config: { workers: WORKERS, model_router: liveBlock() as never },
      routeTurnFn: s.fn as never,
    });
    assert.equal(d.decision, 'rule');
    assert.equal(d.preferredWorker, 'wa');
    assert.equal(d.reason, 'hard-pin');
    assert.equal(s.seen.length, 0);
  });

  it('U2b row 2: no_fallback: true with a worker is a derived hard pin', async () => {
    const s = spy({ outcome: 'routed', chain: [{ worker: 'wb' }], reason: 'table-rank' });
    const d = await decideSkillDispatch({
      ...base,
      frontmatter: { worker: 'wa', no_fallback: true },
      config: { workers: WORKERS, model_router: liveBlock() as never },
      routeTurnFn: s.fn as never,
    });
    assert.equal(d.decision, 'rule');
    assert.equal(d.reason, 'hard-pin');
    assert.equal(s.seen.length, 0);
  });

  it('U3 row 3: no model_router block — today\'s path, no ask, with and without a worker', async () => {
    const s = spy({ outcome: 'routed', chain: [{ worker: 'wb' }], reason: 'table-rank' });
    const withWorker = await decideSkillDispatch({
      ...base,
      frontmatter: { worker: 'wa' },
      config: { workers: WORKERS },
      routeTurnFn: s.fn as never,
    });
    assert.equal(withWorker.decision, 'rule');
    assert.equal(withWorker.preferredWorker, 'wa');
    assert.equal(withWorker.reason, 'no-block');

    const bare = await decideSkillDispatch({
      ...base,
      config: { workers: WORKERS },
      routeTurnFn: s.fn as never,
    });
    assert.equal(bare.decision, 'floor');
    assert.equal(bare.preferredWorker, undefined);
    assert.equal(bare.reason, 'no-block');
    assert.equal(s.seen.length, 0);
  });

  it('U4 row 4: a frontmatter worker is only the incumbent hint, and the ask carries the S24 identity', async () => {
    const s = spy({ outcome: 'routed', chain: [{ worker: 'wb' }], reason: 'table-rank' });
    const d = await decideSkillDispatch({
      ...base,
      frontmatter: { worker: 'wa' },
      config: { workers: WORKERS, model_router: liveBlock() as never },
      routeTurnFn: s.fn as never,
    });
    assert.equal(d.reason, 'skills-live');
    assert.deepEqual(d.bag?.candidateOrder, ['wb'], 'the router decides; the frontmatter worker never steers');
    assert.equal(s.seen.length, 1);
    const input = s.seen[0]!;
    assert.equal(input.store, 'skill');
    assert.equal(input.topicKey, 'skill:s1');
    assert.equal(input.conversationKey, 'skill:s1');
    assert.equal(input.threadId, 's1');
    assert.equal(input.textSource, 'turn-text');
    assert.equal(input.pinPresent, false);
    assert.equal(input.baselineWorker, 'wa');
    assert.equal(input.incumbentWorker, 'wa');
    assert.ok(input.text.startsWith('Skill: s1\n'), `got ${JSON.stringify(input.text)}`);
  });

  it('U7 live row: routed under live — the chain (deduped) and hops become the bag', async () => {
    const s = spy({
      outcome: 'routed',
      chain: [{ worker: 'wb' }, { worker: 'wc' }, { worker: 'wb' }],
      hops: [{ worker: 'wb', model: 'mb' }, { worker: 'wc' }],
      chosen: { worker: 'wb', outcome: 'applied' },
      reason: 'table-rank',
    });
    const d = await decideSkillDispatch({
      ...base,
      config: { workers: WORKERS, model_router: liveBlock() as never },
      routeTurnFn: s.fn as never,
    });
    assert.deepEqual(d, {
      decision: 'router',
      bag: { candidateOrder: ['wb', 'wc'], hops: [{ worker: 'wb', model: 'mb' }, { worker: 'wc' }] },
      effortProj: 'applied',
      reason: 'skills-live',
    });
  });

  it('U8 row 9: fail-open under live — the rung-3 floor, ORDER ONLY (hops: [])', async () => {
    const s = spy({ outcome: 'fail-open', reason: 'classify-failed' });
    const d = await decideSkillDispatch({
      ...base,
      healthFn: async () => healthMap({ wm: CLEAN, wa: COOLING, wb: CLEAN, wc: ONE_FAIL }),
      config: { workers: WORKERS, model_router: liveBlock() as never },
      routeTurnFn: s.fn as never,
    });
    assert.equal(d.decision, 'floor');
    assert.deepEqual(d.bag, { candidateOrder: ['wb'], hops: [] });
    assert.equal(d.reason, 'rung3:classify-failed');
  });

  it('U9 row 10: an empty floor falls back to the frontmatter worker, stamped rule', async () => {
    const s = spy({ outcome: 'fail-open', reason: 'classify-failed' });
    const d = await decideSkillDispatch({
      ...base,
      frontmatter: { worker: 'wc' },
      healthFn: async () => healthMap({ wm: CLEAN, wa: COOLING, wb: COOLING, wc: COOLING }),
      config: { workers: WORKERS, model_router: liveBlock() as never },
      routeTurnFn: s.fn as never,
    });
    assert.equal(d.decision, 'rule');
    assert.equal(d.preferredWorker, 'wc');
    assert.equal(d.reason, 'rung3-empty:classify-failed');
  });

  it('U10: a throwing brain never rejects — it falls open to today\'s path', async () => {
    // The S25 reason vocabulary cannot carry the cause, so the catch logs it
    // (log() mirrors warn lines to console.error): a bare "(error)" reason must
    // not be the only trace of an internal failure.
    const lines: string[] = [];
    const origErr = console.error;
    console.error = (m?: unknown) => { lines.push(String(m)); };
    let d;
    try {
      d = await decideSkillDispatch({
        ...base,
        frontmatter: { worker: 'wc' },
        config: { workers: WORKERS, model_router: liveBlock() as never },
        routeTurnFn: (async () => {
          throw new Error('typesafe exploded');
        }) as never,
      });
    } finally {
      console.error = origErr;
    }
    assert.equal(d.decision, 'rule');
    assert.equal(d.preferredWorker, 'wc');
    assert.equal(d.reason, 'error');
    assert.ok(
      lines.some((l) => l.includes('failed open') && l.includes('typesafe exploded')),
      `the swallowed cause must reach the log, saw: ${JSON.stringify(lines)}`,
    );
  });

  it('U10b: an empty floor with no worker stamps floor and names the routeTurn reason', async () => {
    const s = spy({ outcome: 'fail-open', reason: 'classify-failed' });
    const d = await decideSkillDispatch({
      ...base,
      healthFn: async () => healthMap({ wm: CLEAN, wa: COOLING, wb: COOLING, wc: COOLING }),
      config: { workers: WORKERS, model_router: liveBlock() as never },
      routeTurnFn: s.fn as never,
    });
    assert.equal(d.decision, 'floor');
    assert.equal(d.preferredWorker, undefined);
    assert.equal(d.reason, 'rung3-empty:classify-failed');
  });
});

describe('skillRouteKey + resolveSkillClassificationText (S24/S27)', () => {
  it('skillRouteKey is `skill:<name>`', () => {
    assert.equal(skillRouteKey('commit'), 'skill:commit');
  });

  it('U11: the digest joins the labelled lines with \\n and collapses whitespace', () => {
    const t = resolveSkillClassificationText({
      name: 's',
      description: '  Two\n words ',
      body: 'Step 1.\n\n Step 2.',
      runArgs: 'a\nb',
    });
    assert.equal(t.text, 'Skill: s\nPurpose: Two words\nProcedure: Step 1. Step 2.\nRun arguments: a b');
    assert.equal(t.source, 'turn-text');
    assert.deepEqual(t.taskIds, []);
  });

  it('U11b: every cap is exact, and a blank description falls to triggerDescription', () => {
    const long = 'x'.repeat(400);
    const capped = resolveSkillClassificationText({
      name: 's',
      description: 'd'.repeat(SKILL_PURPOSE_MAX_CHARS + 1),
      body: 'b'.repeat(SKILL_PROCEDURE_MAX_CHARS + 1),
      runArgs: 'a'.repeat(SKILL_ARGS_MAX_CHARS + 1),
    });
    assert.ok(capped.text.includes(`Purpose: ${'d'.repeat(SKILL_PURPOSE_MAX_CHARS)}`));
    assert.ok(capped.text.includes(`Procedure: ${'b'.repeat(SKILL_PROCEDURE_MAX_CHARS)}`));
    assert.ok(capped.text.includes(`Run arguments: ${'a'.repeat(SKILL_ARGS_MAX_CHARS)}`));

    const fell = resolveSkillClassificationText({ name: 's', description: '   ', triggerDescription: 'when X', body: long });
    assert.equal(fell.text, `Skill: s\nPurpose: when X\nProcedure: ${'x'.repeat(400)}`);
  });

  it('U11c: a blank purpose or args omits its line entirely', () => {
    const t = resolveSkillClassificationText({ name: 's', description: '  ', body: 'Step 1.' });
    assert.equal(t.text, 'Skill: s\nProcedure: Step 1.');
  });
});

describe("readTurnContext's skill store (step 5b)", () => {
  it('U13: the skill store returns an empty digest and opens NO reader', () => {
    const ctx = readTurnContext(
      'skill',
      'skill:x',
      { context_max_chars: 2000 },
      {
        telegramPath: () => { throw new Error('telegram store must not be touched'); },
        openSqlite: () => { throw new Error('the LEDGER must not be opened from a routing ask'); },
      },
    );
    assert.deepEqual(ctx, { priorTurns: [] });
  });
});

describe('routeTurn honours a caller-supplied incumbent (S28)', () => {
  it('U14: the explicit incumbent replaces the context incumbent and stickiness keeps it only when it fits', async () => {
    const asks: TypeSafeRequest[] = [];
    const ask = (req: TypeSafeRequest): Promise<TypeSafeResult> => {
      asks.push(req);
      const answers: Record<string, unknown> = {};
      for (const [id, q] of Object.entries(req.questions ?? {})) {
        const options = Object.keys((q as { criteria?: Record<string, unknown> }).criteria ?? {});
        if (options.length === 0) continue;
        if (id === 'tier') answers.tier = { type: 'choice', choice: 'standard', probabilities: { standard: 0.9, quick_lookup: 0.05 }, confidence: 0.9 };
        else if (id === 'score') answers.score = { type: 'choice', choice: '3', probabilities: { '3': 0.9 }, confidence: 0.9 };
        else if (id === 'chain') answers.chain = { type: 'choice', choice: 'wb', probabilities: { wb: 0.9, wc: 0.7, wa: 0.05 }, confidence: 0.9 };
        else answers[id] = { type: 'choice', choice: options[0], probabilities: { [options[0]]: 0.5 }, confidence: 0.5 };
      }
      return Promise.resolve({ ok: true, answers, usage: { inputTokens: 1, outputTokens: 1 }, latencyMs: 1, status: 200, retries: 0 } as TypeSafeResult);
    };
    const mr = parseModelRouter(liveBlock())!;
    const common = {
      store: 'skill' as const,
      threadId: 's1',
      conversationKey: 'skill:s1',
      text: 'Skill: s1\nProcedure: do a thing',
      textSource: 'turn-text' as const,
      pinPresent: false,
      baselineWorker: 'wa',
      config: mr,
      workerNames: ['wm', 'wa', 'wb', 'wc'],
      now: new Date(),
      ask,
      availability: async () => true,
      readEffortHistory: () => [],
      nowPeak: () => false,
    };

    // (i) the caller-known incumbent that fits the classified need is kept.
    const kept = await routeTurn({ ...common, topicKey: 'skill:s1', incumbentWorker: 'wc' });
    assert.equal(kept.outcome, 'routed');
    assert.equal(kept.chosen?.worker, 'wc');
    assert.equal(kept.reason, 'sticky-keep');

    // (ii) an incumbent that does NOT fit is broken for a fresh resolve.
    const broken = await routeTurn({ ...common, topicKey: 'skill:s1', incumbentWorker: 'wa' });
    assert.equal(broken.chosen?.worker, 'wb');

    // (iii) with no override the CONTEXT incumbent still works.
    const viaContext = await routeTurn({
      ...common,
      topicKey: 'skill:s1',
      readContext: (() => ({ priorTurns: [], incumbentWorker: 'wc' })) as never,
    });
    assert.equal(viaContext.chosen?.worker, 'wc');
    assert.equal(viaContext.reason, 'sticky-keep');
  });
});

// WP-C2 (availability-unification wave, 2026-11-14): the health producer swap.
// defaultHealth keeps this file's DYNAMIC-import convention, but points at the
// module's availabilityHealthSnapshot instead of the rate-limits compat
// wrapper (which itself delegates — one producer, never two implementations).

// Operator model-select seam (decision A4, 2026-12-07): a skill run spawned
// from a picked conversation must honor the conversation's pick exactly as a
// lane turn does. Red-first bridge: `inputWithPick` casts the seam field in so
// this file COMPILES against a dist that predates the seam — the red proof is
// a failed assertion, never a build failure.

/** Cast bridge — see the block comment above. */
function inputWithPick(input: Record<string, unknown>, pick: unknown): never {
  return { ...input, manualSelect: pick } as never;
}

/** The decision-side carrier read, cast the same way as inputWithPick. */
function carrierOf(d: unknown): unknown {
  return (d as Record<string, unknown>).manualSelect;
}

describe('decideSkillDispatch — operator model-select seam (A4)', () => {
  it('S1: the raw envelope rides the ask; routeTurn applies the pick to the chain', async () => {
    const s = spy({
      outcome: 'routed',
      chain: [{ worker: 'wb' }, { worker: 'wc' }],
      hops: [{ worker: 'wb', model: 'mb' }, { worker: 'wc' }],
      reason: 'table-rank',
    });
    const d = await decideSkillDispatch(
      inputWithPick(
        {
          ...base,
          config: { workers: WORKERS, model_router: liveBlock() as never },
          routeTurnFn: s.fn as never,
        },
        { cli: 'wc' },
      ),
    );
    assert.equal(d.reason, 'skills-live');
    assert.equal(s.seen.length, 1);
    assert.deepEqual(s.seen[0]!.manualSelect, { cli: 'wc' }, 'the RAW envelope rides the ask');
    assert.equal(d.decision, 'router');
  });

  it('S2: a resolvable pick re-orders the ROUTED chain to the pick head and carries the resolved pick', async () => {
    const asks: TypeSafeRequest[] = [];
    const ask = (req: TypeSafeRequest): Promise<TypeSafeResult> => {
      asks.push(req);
      const answers: Record<string, unknown> = {};
      for (const [id, q] of Object.entries(req.questions ?? {})) {
        const options = Object.keys((q as { criteria?: Record<string, unknown> }).criteria ?? {});
        if (options.length === 0) continue;
        if (id === 'tier') answers.tier = { type: 'choice', choice: 'standard', probabilities: { standard: 0.9, quick_lookup: 0.05 }, confidence: 0.9 };
        else if (id === 'score') answers.score = { type: 'choice', choice: '3', probabilities: { '3': 0.9 }, confidence: 0.9 };
        else if (id === 'chain') answers.chain = { type: 'choice', choice: 'wb', probabilities: { wb: 0.9, wc: 0.7, wa: 0.05 }, confidence: 0.9 };
        else answers[id] = { type: 'choice', choice: options[0], probabilities: { [options[0]]: 0.5 }, confidence: 0.5 };
      }
      return Promise.resolve({ ok: true, answers, usage: { inputTokens: 1, outputTokens: 1 }, latencyMs: 1, status: 200, retries: 0 } as TypeSafeResult);
    };
    const mr = parseModelRouter(liveBlock())!;
    const common = {
      skillName: 's-pick',
      frontmatter: {},
      body: 'Step 1.',
      config: { workers: WORKERS, model_router: mr },
      now: new Date(),
      ask,
      availability: async () => true,
    };
    const unpicked = await decideSkillDispatch({
      ...common,
      routeTurnFn: routeTurn as never,
    } as never);
    assert.equal(unpicked.decision, 'router');
    assert.equal(unpicked.bag?.candidateOrder[0], 'wb', 'sanity: the brain heads wb without a pick');
    assert.equal(carrierOf(unpicked), undefined, 'no pick => no carrier key (byte-identical decision)');

    const picked = await decideSkillDispatch(
      inputWithPick({ ...common, routeTurnFn: routeTurn as never }, { cli: 'wc' }),
    );
    assert.equal(picked.decision, 'router');
    assert.equal(picked.reason, 'skills-live');
    assert.equal(picked.bag?.candidateOrder[0], 'wc', 'the pick heads the routed chain');
    assert.deepEqual(
      picked.bag?.candidateOrder.slice(1),
      unpicked.bag?.candidateOrder.filter((w) => w !== 'wc'),
      'the brain order survives behind the pick',
    );
    assert.deepEqual(
      carrierOf(picked),
      { cli: 'wc', modelSource: 'worker-default' },
      'the RESOLVED pick rides the decision (bare pick: default-filled, catalog-less wc)',
    );
  });

  it('S3: the pick re-orders the rung-3 FLOOR bag too, hops stay order-only', async () => {
    const s = spy({ outcome: 'fail-open', reason: 'classify-failed' });
    const common = {
      ...base,
      config: { workers: WORKERS, model_router: liveBlock() as never },
      routeTurnFn: s.fn as never,
    };
    const plain = await decideSkillDispatch({ ...common });
    assert.equal(plain.decision, 'floor');
    assert.deepEqual(plain.bag?.hops, [], 'today: the floor bag is order-only');

    const picked = await decideSkillDispatch(
      inputWithPick({ ...common }, { cli: 'wc' }),
    );
    assert.equal(picked.decision, 'floor');
    assert.equal(picked.reason, 'rung3:classify-failed');
    assert.equal(picked.bag?.candidateOrder[0], 'wc', 'the pick re-orders the floor LAST');
    assert.deepEqual(
      picked.bag?.candidateOrder.slice(1),
      plain.bag?.candidateOrder.filter((w) => w !== 'wc'),
      'the floor order survives behind the pick',
    );
    assert.deepEqual(picked.bag?.hops, [], 'the floor path stays order-only under a pick');
    assert.equal((carrierOf(picked) as { cli?: string }).cli, 'wc', 'the carrier rides the floor-live arm (Ruling 1)');
  });

  it('S4: a NOT-resolvable pick is byte-identical to a no-pick run on both bag paths', async () => {
    const routed = spy({ outcome: 'routed', chain: [{ worker: 'wb' }], hops: [{ worker: 'wb' }], reason: 'table-rank' });
    const commonRouted = {
      ...base,
      config: { workers: WORKERS, model_router: liveBlock() as never },
      routeTurnFn: routed.fn as never,
    };
    const d = await decideSkillDispatch(
      inputWithPick({ ...commonRouted }, { cli: 'nope' }),
    );
    assert.deepEqual(carrierOf(d), undefined, 'unresolvable => no carrier');
    assert.deepEqual(d.bag?.candidateOrder, ['wb']);

    const floor = spy({ outcome: 'fail-open', reason: 'classify-failed' });
    const commonFloor = {
      ...base,
      config: { workers: WORKERS, model_router: liveBlock() as never },
      routeTurnFn: floor.fn as never,
    };
    const plainFloor = await decideSkillDispatch({ ...commonFloor });
    const pickedFloor = await decideSkillDispatch(
      inputWithPick({ ...commonFloor }, { cli: 'nope' }),
    );
    assert.deepEqual(pickedFloor.bag, plainFloor.bag, 'the floor bag is untouched by an unresolvable pick');
    assert.deepEqual(carrierOf(pickedFloor), undefined);
    assert.deepEqual(pickedFloor.decision, plainFloor.decision);
  });

  it('S5: an explicit --worker command outranks the pick; the brain is never asked', async () => {
    const s = spy({ outcome: 'routed', chain: [{ worker: 'wb' }], reason: 'table-rank' });
    const d = await decideSkillDispatch(
      inputWithPick(
        {
          ...base,
          commandWorker: 'wc',
          config: { workers: WORKERS, model_router: liveBlock() as never },
          routeTurnFn: s.fn as never,
        },
        { cli: 'wb' },
      ),
    );
    assert.equal(d.decision, 'command');
    assert.equal(d.preferredWorker, 'wc');
    assert.equal(d.reason, 'cli-worker');
    assert.equal(s.seen.length, 0);
    assert.deepEqual(carrierOf(d), undefined);
  });
});

describe('WP-C2 health producer swap (skill-dispatch)', () => {
  /** Read real SOURCE (not dist) — __dirname is dist/tests; two ups land on pa/. */
  const readSrc = (): string =>
    readFileSync(join(__dirname, '..', '..', 'src', 'lib', 'model-router', 'skill-dispatch.ts'), 'utf8');

  it('C2-S3: defaultHealth dynamically imports availabilityHealthSnapshot from worker-availability, never the compat wrapper', () => {
    const src = readSrc();
    assert.match(
      src,
      /\{ availabilityHealthSnapshot \} = await import\('\.\.\/worker-availability\.js'\)/,
      "the dynamic import names the module (this file's convention is dynamic — kept)",
    );
    assert.doesNotMatch(src, /getWorkerHealthSnapshot/, 'no compat-wrapper reference survives the swap');
  });
});
