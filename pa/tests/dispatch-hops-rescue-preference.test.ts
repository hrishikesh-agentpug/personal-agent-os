import './test-env-guard.js';
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { applyHopExclusions, type DispatchBag } from '../src/lib/model-router/dispatch-hops.js';
import type { ModelResolutionDeps } from '../src/lib/model-router/model-resolution.js';

// Auto-rescue wave WP-B (2026-11-13): on the RETRY path only, the surviving
// (non-excluded) hops stable-sort so BUDGET-class models come last — a rescue
// dispatch must not land on the weakest tier when a stronger one is available
// (incident 2026-11-13: the retry stepped DOWN to flash and stalled again).
// Fail-open: absent opts ⇒ byte-identical to today's order.

const DEPS: ModelResolutionDeps = {
  catalog: {
    version: 1,
    generatedAt: '2026-11-14T00:00:00Z',
    workers: {},
    deprecated: {},
  },
  prefs: { model: {} } as ModelResolutionDeps['prefs'],
  runtime: null,
};

/** `excluded` names a worker that is NOT in the bag, so nothing is dropped —
 *  the exclusion rebuild path runs (the only path the prefer sort lives on)
 *  while the membership stays fixed. */
const NO_MATCH_EXCLUDED = [{ worker: 'absent-worker', model: 'x' }];

const MIXED_BAG: DispatchBag = {
  candidateOrder: ['flashy', 'strongone', 'knobless', 'miniway', 'zeta'],
  hops: [
    { worker: 'flashy', model: 'flash-lite' },
    { worker: 'strongone', model: 'glm-5.3' },
    { worker: 'knobless' },
    { worker: 'miniway', model: 'gpt-5-mini' },
    { worker: 'zeta', model: 'opus-9' },
  ],
};

describe('applyHopExclusions prefer=strong (WP-B rescue preference)', () => {
  it('budget models move AFTER non-budget, relative order preserved within each group', () => {
    const r = applyHopExclusions(MIXED_BAG, NO_MATCH_EXCLUDED, DEPS, undefined, { prefer: 'strong' });
    assert.equal(r.changed, false);
    assert.equal(r.exhaustedAll, false);
    // strong: glm-5.3, knobless (no model = no budget evidence), opus-9 — in
    // their original relative order; budget: flash-lite, gpt-5-mini likewise.
    assert.deepEqual(r.bag.candidateOrder, ['strongone', 'knobless', 'zeta', 'flashy', 'miniway']);
    assert.deepEqual(r.bag.hops, [
      { worker: 'strongone', model: 'glm-5.3' },
      { worker: 'knobless' },
      { worker: 'zeta', model: 'opus-9' },
      { worker: 'flashy', model: 'flash-lite' },
      { worker: 'miniway', model: 'gpt-5-mini' },
    ]);
    assert.deepEqual(r.head, { worker: 'strongone', model: 'glm-5.3' }, 'the rescue heads on the strongest hop');
  });

  it('combines with a REAL exclusion: dropped budget worker, survivors still re-sorted strong-first', () => {
    const bag: DispatchBag = {
      candidateOrder: ['flashy', 'strongone', 'zeta'],
      hops: [
        { worker: 'flashy', model: 'flash-lite' },
        { worker: 'strongone', model: 'glm-5.3' },
        { worker: 'zeta', model: 'opus-9' },
      ],
    };
    const r = applyHopExclusions(bag, [{ worker: 'zeta' }], DEPS, undefined, { prefer: 'strong' });
    assert.equal(r.changed, true);
    assert.equal(r.exhaustedAll, false);
    assert.deepEqual(r.bag.candidateOrder, ['strongone', 'flashy']);
    assert.deepEqual(r.head, { worker: 'strongone', model: 'glm-5.3' });
  });

  it('every candidate budget ⇒ order unchanged', () => {
    const bag: DispatchBag = {
      candidateOrder: ['flashy', 'haikuy', 'miniway'],
      hops: [
        { worker: 'flashy', model: 'flash-lite' },
        { worker: 'haikuy', model: 'haiku-4.5' },
        { worker: 'miniway', model: 'o4-mini' },
      ],
    };
    const r = applyHopExclusions(bag, NO_MATCH_EXCLUDED, DEPS, undefined, { prefer: 'strong' });
    assert.deepEqual(r.bag.candidateOrder, ['flashy', 'haikuy', 'miniway']);
    assert.equal(r.changed, false);
  });

  it('every candidate excluded ⇒ exhaustedAll exactly as today (original bag kept), prefer notwithstanding', () => {
    const r = applyHopExclusions(
      MIXED_BAG,
      MIXED_BAG.candidateOrder.map((w) => ({ worker: w })),
      DEPS,
      undefined,
      { prefer: 'strong' },
    );
    assert.equal(r.exhaustedAll, true);
    assert.equal(r.changed, false);
    assert.equal(r.bag, MIXED_BAG);
    assert.deepEqual(r.head, { worker: 'flashy', model: 'flash-lite' });
  });

  it('absent opts ⇒ byte-identical to today: the bag order is untouched', () => {
    const noOpts = applyHopExclusions(MIXED_BAG, NO_MATCH_EXCLUDED, DEPS, undefined);
    assert.deepEqual(noOpts.bag.candidateOrder, ['flashy', 'strongone', 'knobless', 'miniway', 'zeta']);
    // byte-identical = same structure; the rebuild path returns a fresh bag
    // object at HEAD too, so deep equality (not reference) is the contract.
    assert.deepEqual(noOpts.bag, MIXED_BAG);
    const optsWithoutPrefer = applyHopExclusions(MIXED_BAG, NO_MATCH_EXCLUDED, DEPS, undefined, {});
    assert.deepEqual(optsWithoutPrefer.bag.candidateOrder, ['flashy', 'strongone', 'knobless', 'miniway', 'zeta']);
    assert.deepEqual(optsWithoutPrefer.bag, MIXED_BAG);
  });
});

describe('BUDGET_MODEL_RE (WP-B)', () => {
  it('is exported and matches budget-class model ids case-blind, rejects stronger ones', async () => {
    const { BUDGET_MODEL_RE } = await import('../src/lib/model-router/dispatch-hops.js');
    assert.ok(BUDGET_MODEL_RE instanceof RegExp);
    for (const id of ['gemini-2.5-flash', 'Flash-Lite', 'haiku-4.5', 'o4-mini', 'nano-banana-pro', 'glm-4.5-fast']) {
      assert.match(id, BUDGET_MODEL_RE, `${id} is budget-class`);
    }
    for (const id of ['glm-5.3', 'claude-opus-4', 'deepseek-r1']) {
      assert.doesNotMatch(id, BUDGET_MODEL_RE, `${id} is not budget-class`);
    }
  });
});
