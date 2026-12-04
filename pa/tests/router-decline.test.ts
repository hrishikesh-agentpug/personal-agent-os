// Router decline-cause logging (backlog P3, 2026-10-16) — WHY the routing
// brain produced no judgment and the deterministic floor placed the item.
// The cause vocabulary is closed (timeout / schema-reject / below-confidence /
// unavailable); it is produced in needs-classifier (from the ask's error kind
// and the tier/score gate), carried on RouteTurnResult through the ladder and
// routeWorkItemDetailed, and recorded on the ledger row via route_task.py
// --router-decline at the placement site (typed-route-action).
//
// Seams only: no network, no key, no live state — the shadow file lives in a
// per-test temp dir; the judge ask factory is a stub (never a real worker).

import './test-env-guard.js';
import { describe, it, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { parseTopicRegistryJson } from '../src/lib/topic-registry.js';
import type { TopicRegistryEntry } from '../src/lib/topic-registry.js';
import { ROUTING_DECLINE_CAUSES } from '../src/lib/routing-provenance.js';
import { classifyNeedsDetailed } from '../src/lib/model-router/needs-classifier.js';
import { routeTurn } from '../src/lib/model-router/router.js';
import type { RouteTurnInput, RouteTurnResult } from '../src/lib/model-router/router.js';
import { routeTurnWithJudge } from '../src/lib/model-router/ladder.js';
import type { LadderDeps } from '../src/lib/model-router/ladder.js';
import { routeWorkItemDetailed } from '../src/lib/model-router/brain.js';
import type { BrainConfig, WorkItem } from '../src/lib/model-router/brain.js';
import { routeVoiceInboxTaskTyped } from '../src/lib/voice-inbox-typed-route-action.js';
import type { TypedRouteContext, TypedRouteDeps, TypedRouteTaskRow } from '../src/lib/voice-inbox-typed-route-action.js';
import type { AskOptions, TypeSafeAnswer, TypeSafeRequest, TypeSafeResult } from '../src/lib/typesafe-client.js';
import type { ModelRouterConfig, ModelRouterPolicyRow, PaConfig } from '../src/types.js';

let home = '';
beforeEach(() => {
  home = mkdtempSync(join(tmpdir(), 'router-decline-'));
});
afterEach(() => {
  try {
    rmSync(home, { recursive: true, force: true });
  } catch {
    /* scratch */
  }
});

// ---------------------------------------------------------------------------

describe('RD-V — the closed decline vocabulary', () => {
  it('exactly the four causes, in that order', () => {
    assert.deepEqual([...ROUTING_DECLINE_CAUSES], ['timeout', 'schema-reject', 'below-confidence', 'unavailable']);
  });
});

// ---------------------------------------------------------------------------

const CLASSIFY_BASE = {
  text: 'buy a new kettle',
  contextDigest: '',
  topic: {},
  caps: { state_max_chars: 4000 },
};

describe('RD-C — classifyNeedsDetailed derives the decline from the ask', () => {
  it('RD-C1: ask timeout -> decline timeout', async () => {
    const got = await classifyNeedsDetailed({
      ...CLASSIFY_BASE,
      ask: async () => ({ ok: false, error: 'timeout', latencyMs: 1, retries: 0 }),
    });
    assert.equal(got.needs, undefined);
    assert.equal(got.decline, 'timeout');
  });

  it('RD-C2: invalid-response -> schema-reject', async () => {
    const got = await classifyNeedsDetailed({
      ...CLASSIFY_BASE,
      ask: async () => ({ ok: false, error: 'invalid-response', latencyMs: 1, retries: 0 }),
    });
    assert.equal(got.needs, undefined);
    assert.equal(got.decline, 'schema-reject');
  });

  it('RD-C3: no-key / http / network / circuit-open -> unavailable', async () => {
    for (const error of ['no-key', 'http', 'network', 'circuit-open'] as const) {
      const got = await classifyNeedsDetailed({
        ...CLASSIFY_BASE,
        ask: async () => ({ ok: false, error, latencyMs: 1, retries: 0 }),
      });
      assert.equal(got.needs, undefined, error);
      assert.equal(got.decline, 'unavailable', error);
    }
  });

  it('RD-C4: a 200 whose tier answer is out of options -> schema-reject', async () => {
    const got = await classifyNeedsDetailed({
      ...CLASSIFY_BASE,
      ask: async () =>
        ({
          ok: true,
          answers: {
            tier: { type: 'choice', choice: 'mega_tier', probabilities: {}, confidence: 0.9 },
            score: { type: 'choice', choice: '3', probabilities: {}, confidence: 0.9 },
          },
          usage: { inputTokens: 1, outputTokens: 1 },
          latencyMs: 1,
          status: 200,
          retries: 0,
        }) as TypeSafeResult,
    });
    assert.equal(got.needs, undefined);
    assert.equal(got.decline, 'schema-reject');
  });

  it('RD-C5: a classified answer carries no decline', async () => {
    const got = await classifyNeedsDetailed({
      ...CLASSIFY_BASE,
      ask: async () =>
        ({
          ok: true,
          answers: {
            tier: { type: 'choice', choice: 'standard', probabilities: {}, confidence: 0.9 },
            score: { type: 'choice', choice: '3', probabilities: {}, confidence: 0.9 },
          },
          usage: { inputTokens: 1, outputTokens: 1 },
          latencyMs: 1,
          status: 200,
          retries: 0,
        }) as TypeSafeResult,
    });
    assert.ok(got.needs);
    assert.equal(got.decline, undefined);
  });
});

// ---------------------------------------------------------------------------

const TABLE: ModelRouterPolicyRow[] = [
  { worker: 'wa', max_tier: 'quick_lookup', max_score: 2 },
  { worker: 'wc', max_tier: 'rich_toolchain', max_score: 5 },
];

function turnInput(over: Partial<RouteTurnInput> = {}): RouteTurnInput {
  const config: ModelRouterConfig = {
    table: TABLE,
    shadow_path: join(home, 'shadow.jsonl'),
  } as unknown as ModelRouterConfig;
  return {
    topicKey: '0_0',
    store: 'voice-inbox',
    threadId: '0',
    conversationKey: 'vi-0123456789ab',
    text: 'buy a new kettle',
    textSource: 'ledger-request',
    pinPresent: false,
    baselineWorker: 'wa',
    config,
    workerNames: ['wa', 'wc'],
    now: new Date(),
    ask: async () => ({ ok: false, error: 'timeout', latencyMs: 1, retries: 0 }),
    ...over,
  };
}

describe('RD-R — routeTurn carries the decline on its fail-open result', () => {
  it('RD-R1: classify-failed via ask timeout -> decline timeout', async () => {
    const got = await routeTurn(turnInput());
    assert.equal(got.outcome, 'fail-open');
    assert.equal(got.reason, 'classify-failed');
    assert.equal(got.decline, 'timeout');
  });

  it('RD-R2: no table -> decline unavailable', async () => {
    const input = turnInput();
    input.config.table = [];
    const got = await routeTurn(input);
    assert.equal(got.reason, 'no-table');
    assert.equal(got.decline, 'unavailable');
  });

  it('RD-R3: nothing-available -> decline unavailable', async () => {
    const input = turnInput({
      ask: async () =>
        ({
          ok: true,
          answers: {
            tier: { type: 'choice', choice: 'rich_toolchain', probabilities: {}, confidence: 0.9 },
            score: { type: 'choice', choice: '5', probabilities: {}, confidence: 0.9 },
          },
          usage: { inputTokens: 1, outputTokens: 1 },
          latencyMs: 1,
          status: 200,
          retries: 0,
        }) as TypeSafeResult,
      availability: async () => false,
    });
    const got = await routeTurn(input);
    assert.equal(got.reason, 'nothing-available');
    assert.equal(got.decline, 'unavailable');
  });
});

// ---------------------------------------------------------------------------

describe('RD-L — the ladder carries the decline through rung 2', () => {
  it('RD-L1: a judge that overruns its race budget -> decline timeout', async () => {
    const cfg = {
      model_router: {
        table: TABLE,
        shadow_path: join(home, 'shadow.jsonl'),
        ladder: { judge_fallback: { timeout_ms: 90_000, max_concurrent: 2 } },
      } as unknown as ModelRouterConfig,
      workers: [{ name: 'wa' }, { name: 'wc' }],
    };
    const deps: LadderDeps = {
      // Rung 1 fails classify immediately; the JUDGE ask (rung 2) never
      // settles — that is the hang the race budget must cut.
      routeTurnFn: async (i) =>
        i.reasonPrefix === 'rung2:'
          ? (new Promise<RouteTurnResult>(() => {}))
          : { outcome: 'fail-open', reason: 'classify-failed' },
      healthFn: async (names) => new Map(names.map((n) => [n, { isCoolingDown: false, consecutiveFailures: 0 }])),
      acquireJudgeSlotFn: async () => ({ index: 1, release: async () => {} }),
      judgeAskFactory: () => async () => new Promise<TypeSafeResult>(() => {}), // never settles
      raceTimeoutMs: 20,
    };
    const got = await routeTurnWithJudge(turnInput({ reasonPrefix: undefined }), cfg, 'full', deps);
    assert.equal(got.rung, 2);
    assert.equal(got.result.reason, 'rung2:timeout');
    assert.equal(got.result.decline, 'timeout');
  });

  it('RD-L2: rung 1 fails open with a known cause -> the result keeps it', async () => {
    const cfg = { model_router: { table: TABLE } as unknown as ModelRouterConfig, workers: [{ name: 'wa' }] };
    const got = await routeTurnWithJudge(
      turnInput(),
      cfg,
      'no-judge',
      { routeTurnFn: async (i) => routeTurn(i) },
    );
    assert.equal(got.rung, 1);
    assert.equal(got.result.reason, 'classify-failed');
    assert.equal(got.result.decline, 'timeout');
  });
});

// ---------------------------------------------------------------------------

function brainAsk(
  extra: Record<string, { choice: string; probabilities?: Record<string, number>; confidence?: number }>,
): (req: TypeSafeRequest, _opts: AskOptions) => Promise<TypeSafeResult> {
  return (req) => {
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

function brainConfig(): BrainConfig {
  return {
    model_router: {
      table: [
        { worker: 'wa', max_tier: 'quick_lookup', max_score: 2 },
        { worker: 'wb', model: 'mb', max_tier: 'standard', max_score: 3 },
        { worker: 'wc', max_tier: 'rich_toolchain', max_score: 5 },
      ],
      shadow_path: join(home, 'shadow.jsonl'),
    } as unknown as ModelRouterConfig,
    workers: [{ name: 'wa' }, { name: 'wb' }, { name: 'wc' }],
  };
}

function workItem(over: Partial<WorkItem> = {}): WorkItem {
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

/** Ladder seam: the backup judge finds no free slot, so rung 1's decline stands
 *  and no real fleet worker is spawned. */
const NO_JUDGE_SLOT: LadderDeps = { acquireJudgeSlotFn: async () => null };

const BRAIN_DEPS = {
  availability: async () => true,
  readContext: () => undefined,
  readEffortHistory: () => [],
};

describe('RD-B — routeWorkItemDetailed exposes the decline', () => {
  it('RD-B1: ask timeout, no judge slot free -> no decision, decline timeout', async () => {
    // The backup judge is always configured; a busy slot keeps rung 1's cause.
    const got = await routeWorkItemDetailed(workItem(), brainConfig(), {
      ...BRAIN_DEPS,
      ladder: NO_JUDGE_SLOT,
      ask: async () => ({ ok: false, error: 'timeout', latencyMs: 1, retries: 0 }),
    });
    assert.equal(got.decision, undefined);
    assert.equal(got.decline, 'timeout');
  });

  it('RD-B2: the brain answered but placed nowhere -> a decision, no decline (the caller maps below-confidence)', async () => {
    // `current` is not offered to a PWA root (hasOrigin false), so the placement
    // resolves to none — the "unclear" arm.
    const got = await routeWorkItemDetailed(workItem(), brainConfig(), {
      ...BRAIN_DEPS,
      ask: brainAsk({ placement: { choice: 'current', confidence: 0.9 } }),
    });
    assert.ok(got.decision);
    assert.equal(got.decision!.placement.kind, 'none');
    assert.equal(got.decline, undefined);
  });
});

// ---------------------------------------------------------------------------
// The placement site: route_task.py's argv carries --router-decline.
// ---------------------------------------------------------------------------

const REGISTRY: TopicRegistryEntry[] = parseTopicRegistryJson({
  '-1001234567890': {
    '5001': { name: 'Shopping', kind: 'standing' },
    '5002': { name: 'Farm' },
  },
  '0': { '0': { name: 'Inbox', channel: 'pwa' } },
});

const TASK_ID = 'vi-0123456789ab';

function row(over: Partial<TypedRouteTaskRow> = {}): TypedRouteTaskRow {
  return {
    task_id: TASK_ID,
    tenant_id: 't-1',
    state: 'received',
    source: 'text',
    request_text: 'buy a new kettle',
    transcript: null,
    conversation_id: TASK_ID,
    feedback_about: null,
    ...over,
  };
}

function ctx(): TypedRouteContext {
  return {
    caller: 'test',
    repoRoot: '/repo',
    ledgerPath: '/x',
    fileConfig: { inboxTopic: '0_0', keywordTopics: {}, pwaBrain: 'live' },
  };
}

function livePaConfig(): PaConfig {
  return {
    workers: [{ name: 'wa' }, { name: 'wb' }, { name: 'wc' }],
    model_router: {
      table: [
        { worker: 'wa', max_tier: 'quick_lookup', max_score: 2 },
        { worker: 'wb', model: 'mb', max_tier: 'standard', max_score: 3 },
        { worker: 'wc', max_tier: 'rich_toolchain', max_score: 5 },
      ],
      shadow_path: join(home, 'shadow.jsonl'),
      confidence_floor: 0.9,
    },
    channels: { telegram: { default_conversation: '-1001234567890_0' } },
  } as unknown as PaConfig;
}

function argAfter(args: string[], flag: string): string | undefined {
  const at = args.indexOf(flag);
  return at >= 0 ? args[at + 1] : undefined;
}

/** The new decline-aware seam with the brain's I/O seams stubbed (the
 *  availability cache would otherwise consult real rate-limit state and
 *  decline every worker, exactly as the brain-intake tests' routeWorkItemWith
 *  wrapper does for the old seam). */
function detailedWithSeams(ladder?: LadderDeps): NonNullable<TypedRouteDeps['routeWorkItemDetailedFn']> {
  return (item, config, d) =>
    routeWorkItemDetailed(item, config, {
      ...d,
      ...(ladder ? { ladder } : {}),
      availability: async () => true,
      readContext: () => undefined,
      readEffortHistory: () => [],
    });
}

function runSpy() {
  const calls: string[][] = [];
  return {
    fn: async (_script: string, args: string[]) => {
      calls.push(args);
      return { stdout: '', stderr: '', code: 0 };
    },
    calls,
  };
}

describe('RD-T — the placement site records the decline on the row', () => {
  it('RD-T1: a forced router timeout, no judge slot free, places by the floor with --router-decline timeout (the gate)', async () => {
    const script = runSpy();
    const outcome = await routeVoiceInboxTaskTyped(TASK_ID, ctx(), {
      claimFn: async () => ({ release: async () => {} }),
      readTaskFn: () => row(),
      tenantRoleFn: () => 'operator', // fixture ledger '/x' is absent: the real read fails closed to member
      readRegistryFn: () => REGISTRY,
      conversationTopicFn: () => null,
      loadPaConfigFn: async () => livePaConfig(),
      placementCandidatesFn: () => [],
      routeWorkItemDetailedFn: detailedWithSeams(NO_JUDGE_SLOT),
      askFn: async () => ({ ok: false, error: 'timeout', latencyMs: 1, retries: 0 }),
      runScript: script.fn,
    });
    assert.equal(outcome.kind, 'placed');
    const args = script.calls[0];
    assert.equal(argAfter(args, '--topic'), '0_0');
    assert.equal(argAfter(args, '--router-decline'), 'timeout');
    // The plain-language reason text is unchanged — the column is the record.
    assert.equal(
      argAfter(args, '--reason'),
      'Sent to Inbox automatically — no routing judgment was available, so it went to the default place.',
    );
    // Nothing rode the decision line: there is no judgment to carry.
    assert.equal(argAfter(args, '--decision-json'), undefined);
  });

  it('RD-T2: the brain answered but placed nowhere -> --router-decline below-confidence', async () => {
    const script = runSpy();
    const outcome = await routeVoiceInboxTaskTyped(TASK_ID, ctx(), {
      claimFn: async () => ({ release: async () => {} }),
      readTaskFn: () => row(),
      tenantRoleFn: () => 'operator', // fixture ledger '/x' is absent: the real read fails closed to member
      readRegistryFn: () => REGISTRY,
      conversationTopicFn: () => null,
      loadPaConfigFn: async () => livePaConfig(),
      placementCandidatesFn: () => [],
      routeWorkItemDetailedFn: detailedWithSeams(),
      askFn: brainAsk({ placement: { choice: 'current', confidence: 0.9 } }),
      runScript: script.fn,
    });
    assert.equal(outcome.kind, 'placed');
    assert.equal(argAfter(script.calls[0], '--router-decline'), 'below-confidence');
    assert.equal(
      argAfter(script.calls[0], '--reason'),
      'Sent to Inbox automatically — it was not clear where it belongs, so it went to the default place.',
    );
  });

  it('RD-T3: the brain is not configured -> --router-decline unavailable', async () => {
    const script = runSpy();
    const outcome = await routeVoiceInboxTaskTyped(TASK_ID, ctx(), {
      claimFn: async () => ({ release: async () => {} }),
      readTaskFn: () => row(),
      tenantRoleFn: () => 'operator', // fixture ledger '/x' is absent: the real read fails closed to member
      readRegistryFn: () => REGISTRY,
      conversationTopicFn: () => null,
      loadPaConfigFn: async () => ({ workers: [{ name: 'wa' }] }) as unknown as PaConfig,
      placementCandidatesFn: () => [],
      runScript: script.fn,
    });
    assert.equal(outcome.kind, 'placed');
    assert.equal(argAfter(script.calls[0], '--router-decline'), 'unavailable');
  });

  it('RD-T4: nothing to judge (empty text, live brain) -> --router-decline unavailable', async () => {
    const script = runSpy();
    const outcome = await routeVoiceInboxTaskTyped(TASK_ID, ctx(), {
      claimFn: async () => ({ release: async () => {} }),
      readTaskFn: () => row({ request_text: '   ' }),
      tenantRoleFn: () => 'operator', // fixture ledger '/x' is absent: the real read fails closed to member
      readRegistryFn: () => REGISTRY,
      conversationTopicFn: () => null,
      loadPaConfigFn: async () => livePaConfig(),
      placementCandidatesFn: () => [],
      runScript: script.fn,
    });
    assert.equal(outcome.kind, 'placed');
    assert.equal(argAfter(script.calls[0], '--router-decline'), 'unavailable');
  });

  it('RD-T5: a real judgment places with NO decline flag (the happy path stays byte-identical)', async () => {
    const script = runSpy();
    const outcome = await routeVoiceInboxTaskTyped(TASK_ID, ctx(), {
      claimFn: async () => ({ release: async () => {} }),
      readTaskFn: () => row(),
      tenantRoleFn: () => 'operator', // fixture ledger '/x' is absent: the real read fails closed to member
      readRegistryFn: () => REGISTRY,
      conversationTopicFn: () => null,
      loadPaConfigFn: async () => livePaConfig(),
      placementCandidatesFn: () => [],
      routeWorkItemDetailedFn: detailedWithSeams(),
      askFn: brainAsk({
        placement: { choice: 'place', confidence: 0.95 },
        target: { choice: '-1001234567890_5001', confidence: 0.95 },
        chain: { choice: 'wb', probabilities: { wb: 0.7, wc: 0.2, wa: 0.1 }, confidence: 0.8 },
      }),
      runScript: script.fn,
    });
    assert.equal(outcome.kind, 'placed');
    assert.equal(argAfter(script.calls[0], '--topic'), '-1001234567890_5001');
    assert.equal(argAfter(script.calls[0], '--router-decline'), undefined);
  });
});
