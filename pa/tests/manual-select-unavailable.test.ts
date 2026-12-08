// "Picked, unavailable" provenance (2026-12-07 item 1): an operator pick that
// RESOLVES but whose worker the cascade/router cannot serve right now must
// stamp `unavailable`, never the lying `overridden` — the brain made no
// choice; the worker was simply not servable.
//
//   DD-U1  dispatch decision (live row): resolved pick + cooling worker =>
//          `manualSelectUnavailable` rides, and the BAG is byte-identical
//          (behavior unchanged — only the provenance word is corrected).
//   DD-U2  the same dispatch with a servable pick carries NO marker.
//   DD-U3  byte-identity: a no-pick decision is exactly today's shape (no
//          marker, no pick carrier, same bag).
//   DD-U4  a constraint-rule BAN on the picked worker marks unavailable too.
//   SD-U1  the skill path (item 1c): same marker off the cascade health
//          snapshot the rung-3 floor already consults.
//   SD-U2  byte-identity: a no-pick skill decision carries no marker and no
//          carrier (the resolver's fail-open silence stays load-bearing).
//
// Drives the REAL decideLaneDispatch / decideSkillDispatch with injected
// seams (the dispatch-decision test file's pattern). No live ledger, no
// config read — depsFn/healthFn/routeTurnFn are all seams, and PA_HOME is a
// temp dir so the production availability reads see nothing.

import { describe, it, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { createTempPaHome, cleanup } from './helpers.js';
import { decideLaneDispatch } from '../src/lib/model-router/dispatch-decision.js';
import { decideSkillDispatch } from '../src/lib/model-router/skill-dispatch.js';
import type { LaneDispatchDecision, LaneDispatchInput } from '../src/lib/model-router/dispatch-decision.js';
import type { SkillDispatchDecision } from '../src/lib/model-router/skill-dispatch.js';
import type { RouteTurnInput, RouteTurnResult } from '../src/lib/model-router/router.js';
import type { ModelResolutionDeps } from '../src/lib/model-router/model-resolution.js';
import type { PaConfig } from '../src/types.js';
import type { ModelPrefs } from '../src/model-prefs.js';

let tempDir = '';

beforeEach(async () => {
  tempDir = await createTempPaHome();
});

afterEach(async () => {
  await cleanup(tempDir);
  tempDir = '';
});

// Catalog-less deps: a BARE pick ({cli} only) resolves via the §2.6
// fill-when-missing arm with modelSource 'worker-default' — resolvable with
// no catalog, no prefs rows, no benches (the temp PA_HOME has no state).
const bareDeps = (): ModelResolutionDeps => ({
  catalog: null,
  prefs: { cli: {}, model: {} } as ModelPrefs,
  runtime: null,
  benches: { cli: new Set<string>(), models: new Set<string>() },
});

const ROUTED_OTHER: RouteTurnResult = {
  tier: 'quick_lookup',
  score: 2,
  chosen: { worker: 'other', outcome: 'applied' },
  chain: [{ worker: 'other' }],
  hops: [{ worker: 'other' }],
  outcome: 'routed',
  reason: 'table-rank',
};

function laneInput(
  // Deliberately NOT Partial<LaneDispatchInput>: the pickAvailabilityFn seam
  // must also COMPILE against the pre-fix dist (the red-first proof runs this
  // file before the seam exists), so the overrides stay untyped here.
  over: Record<string, unknown>,
  routeTurnFn: (input: RouteTurnInput) => Promise<RouteTurnResult>,
): LaneDispatchInput {
  return {
    laneKey: '0_5001',
    taskIds: ['vi-0123456789ab'],
    laneText: 'lane fallback text',
    config: {
      workers: [{ name: 'pickw' }, { name: 'other' }] as PaConfig['workers'],
      model_router: {} as PaConfig['model_router'],
    },
    routeTurnFn,
    readRequests: () => new Map(),
    now: new Date('2026-12-07T00:00:00Z'),
    manualSelects: { 'vi-0123456789ab': '{"cli":"pickw"}' },
    depsFn: bareDeps,
    ...over,
  } as LaneDispatchInput;
}

describe('manual-select unavailable: the lane dispatch decision (item 1a)', () => {
  it('DD-U1: a resolved pick whose worker is cooling marks manualSelectUnavailable; the bag is unchanged', async () => {
    let consulted: string | undefined;
    const decision = await decideLaneDispatch(laneInput({
      pickAvailabilityFn: async (w: string) => {
        consulted = w;
        return false; // cooling — the cascade's skip verdict
      },
    }, async () => ROUTED_OTHER));
    assert.equal(consulted, 'pickw', 'the consult names exactly the picked worker');
    assert.equal((decision as unknown as Record<string, unknown>).manualSelectUnavailable, true,
      'a resolved-but-unservable pick stamps the unavailable marker');
    assert.equal(decision.decision, 'router', 'the row word is unchanged');
    assert.ok(decision.manualSelect, 'the resolved carrier still rides (behavior unchanged)');
    assert.equal(decision.manualSelect?.cli, 'pickw');
    assert.deepEqual(
      decision.bag?.candidateOrder,
      ['pickw', 'other'],
      'the pick still heads the bag — dispatch behavior byte-identical',
    );
  });

  it('DD-U2: a servable pick carries NO marker', async () => {
    const decision = await decideLaneDispatch(laneInput({
      pickAvailabilityFn: async () => true,
    }, async () => ROUTED_OTHER));
    assert.equal('manualSelectUnavailable' in decision, false, 'no marker on a servable pick');
    assert.ok(decision.manualSelect);
    assert.deepEqual(decision.bag?.candidateOrder, ['pickw', 'other']);
  });

  it('DD-U3: byte-identity — a no-pick decision is exactly today\'s shape', async () => {
    const noPick = await decideLaneDispatch(laneInput({
      manualSelects: undefined,
      pickAvailabilityFn: async () => {
        throw new Error('the consult must never run without a resolved pick');
      },
    }, async () => ROUTED_OTHER));
    assert.equal('manualSelectUnavailable' in noPick, false, 'no marker without a pick');
    assert.equal('manualSelect' in noPick, false, 'no carrier without a pick');
    assert.deepEqual(noPick.bag?.candidateOrder, ['other'], 'the brain\'s own order stands');
    assert.equal(noPick.decision, 'router');
  });

  it('DD-U4: a constraint-rule BAN on the picked worker marks unavailable too', async () => {
    const decision = await decideLaneDispatch(laneInput({
      pickAvailabilityFn: async () => true, // cooling says fine; the ban decides
      config: {
        workers: [{ name: 'pickw' }, { name: 'other' }] as PaConfig['workers'],
        model_router: {} as PaConfig['model_router'],
        cost_tier: {
          rules: [{ workers: ['pickw'], window: { days: [0, 1, 2, 3, 4, 5, 6], start_hour: 0, end_hour: 24 }, action: 'ban' }],
        },
      },
    }, async () => ROUTED_OTHER));
    assert.equal((decision as unknown as Record<string, unknown>).manualSelectUnavailable, true,
      'a banned pick worker is unavailable, not overridden');
  });

  it('DD-U5: a faulting consult fail-opens to today\'s behavior (no marker)', async () => {
    const decision = await decideLaneDispatch(laneInput({
      pickAvailabilityFn: async () => {
        throw new Error('availability store exploded');
      },
    }, async () => ROUTED_OTHER));
    assert.equal('manualSelectUnavailable' in decision, false, 'fault => available (byte-identical)');
    assert.ok(decision.manualSelect);
  });
});

describe('manual-select unavailable: the skill dispatch decision (item 1c)', () => {
  function skillInput(over: Record<string, unknown>): Record<string, unknown> {
    return {
      skillName: 'unav',
      frontmatter: {} as never,
      body: 'body',
      config: {
        workers: [{ name: 'pickw' }, { name: 'other' }] as PaConfig['workers'],
        model_router: {} as PaConfig['model_router'],
      },
      routeTurnFn: async () => ROUTED_OTHER,
      now: new Date('2026-12-07T00:00:00Z'),
      manualSelect: { cli: 'pickw' },
      healthFn: async () => new Map(),
      ...over,
    };
  }

  it('SD-U1: a resolved pick whose worker is cooling (health snapshot) marks manualSelectUnavailable', async () => {
    const decision = (await decideSkillDispatch(skillInput({
      healthFn: async () => new Map([['pickw', { isCoolingDown: true, consecutiveFailures: 0 }]]),
    }) as never)) as SkillDispatchDecision;
    assert.equal((decision as unknown as Record<string, unknown>).manualSelectUnavailable, true,
      'a cooling picked worker stamps the unavailable marker on the skill path');
    assert.equal(decision.decision, 'router');
    assert.ok(decision.manualSelect, 'the carrier still rides');
    assert.deepEqual(decision.bag?.candidateOrder, ['other'], 'the stubbed ask\'s chain stands (application is routeTurn\'s job)');
  });

  it('SD-U2: byte-identity — no pick ⇒ no marker, no carrier, healthy pick ⇒ no marker', async () => {
    const noPick = (await decideSkillDispatch(skillInput({
      manualSelect: undefined,
      healthFn: async () => {
        throw new Error('the health consult must never run without a resolved pick');
      },
    }) as never)) as SkillDispatchDecision;
    assert.equal('manualSelectUnavailable' in noPick, false);
    assert.equal('manualSelect' in noPick, false);

    const healthy = (await decideSkillDispatch(skillInput({
      healthFn: async () => new Map([['pickw', { isCoolingDown: false, consecutiveFailures: 0 }]]),
    }) as never)) as SkillDispatchDecision;
    assert.equal('manualSelectUnavailable' in healthy, false, 'a servable pick carries no marker');
    assert.ok(healthy.manualSelect);
  });
});
