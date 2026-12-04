// WP-B7 — the PWA intake adapter: the brain arm in the typed-route action.
// Case ids BI1–BI9 (+ BI6b/BI6c), byte-for-byte from PHASE-B SPEC §4.7.
//
// Seams only: no real ledger, no network, no key, no live state. The brain is
// the REAL `routeWorkItem` (so the carry, the placement resolution and the
// shadow line are all genuinely exercised) driven by the classifier test's
// `extAsk`-style stub; `availability` is constant-true, `readContext` returns
// undefined (a voice-inbox store has no archive turn) and `readEffortHistory`
// returns []. The shadow file lives in a per-test temp dir, so the shadow-arm
// cases never read the operator's `~/.pa/model-router-shadow.jsonl`.

import './test-env-guard.js';
import { describe, it, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { parseTopicRegistryJson } from '../src/lib/topic-registry.js';
import type { TopicRegistryEntry } from '../src/lib/topic-registry.js';
import { routeWorkItem, routeWorkItemDetailed } from '../src/lib/model-router/brain.js';
import type { BrainConfig, BrainDecision, WorkItem } from '../src/lib/model-router/brain.js';
import type { LadderDeps, LadderMode } from '../src/lib/model-router/ladder.js';
import type { FloorHealth } from '../src/lib/model-router/floor.js';
import type { JudgeAskFn } from '../src/lib/model-router/judge-ask.js';
import type { TopicEventKind } from '../src/lib/topic-events.js';
import { createVoiceInboxTypedRouteDrain } from '../src/lib/voice-inbox-typed-route-drain.js';
import {
  recordAreaProposal,
  routeVoiceInboxTaskTyped,
  type TypedRouteContext,
  type TypedRouteDeps,
  type TypedRouteTaskRow,
} from '../src/lib/voice-inbox-typed-route-action.js';
import type { AskOptions, TypeSafeAnswer, TypeSafeRequest, TypeSafeResult } from '../src/lib/typesafe-client.js';
import type { ModelRouterPolicyRow, PaConfig } from '../src/types.js';

let home = '';
beforeEach(() => {
  home = mkdtempSync(join(tmpdir(), 'urb-b7-'));
});
afterEach(() => {
  try {
    rmSync(home, { recursive: true, force: true });
  } catch {
    /* scratch */
  }
});

const shadowPath = (): string => join(home, 'shadow.jsonl');

// The spec fixture: chat -1001234567890 holds 5001 (Shopping, standing) and
// 5002 (Farm); chat 0 holds the reserved PWA lane 0_0 ("Inbox").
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

function ctx(fileConfig: Partial<TypedRouteContext['fileConfig']> = {}): TypedRouteContext {
  return {
    caller: 'test',
    repoRoot: '/repo',
    ledgerPath: '/x',
    fileConfig: { inboxTopic: '0_0', keywordTopics: {}, pwaBrain: 'live', ...fileConfig },
  };
}

// The B3 table: `wa` (quick_lookup/2) cannot serve the standard/3 need, `wb`'s
// row model is a real hop value.
const TABLE: ModelRouterPolicyRow[] = [
  { worker: 'wa', max_tier: 'quick_lookup', max_score: 2 },
  { worker: 'wb', model: 'mb', max_tier: 'standard', max_score: 3 },
  { worker: 'wc', max_tier: 'rich_toolchain', max_score: 5 },
];

function paConfig(): PaConfig {
  return {
    workers: [{ name: 'wa' }, { name: 'wb' }, { name: 'wc' }],
    model_router: { table: TABLE, shadow_path: shadowPath(), confidence_floor: 0.9 },
    channels: { telegram: { default_conversation: '-1001234567890_0' } },
  } as unknown as PaConfig;
}

const CONVERSATION_CANDIDATE = {
  conversationId: 'vi-00000000000a',
  goal: 'the farm gate',
  status: 'running',
  inflight: true,
  routedTo: '-1001234567890_5002',
  updatedAt: '2026-09-28T00:00:00.000Z',
};

/** The B3 `extAsk` shape: tier + score, then arbitrary extra answers. */
function makeBrainAsk(
  extra: Record<string, { choice: string; probabilities?: Record<string, number>; confidence?: number }>,
  capture: AskCapture = { calls: 0 }
) {
  return (req: TypeSafeRequest, _opts: AskOptions): Promise<TypeSafeResult> => {
    capture.calls += 1;
    capture.req = req;
    const answers: Record<string, TypeSafeAnswer> = {
      tier: { type: 'choice', choice: 'standard', probabilities: {}, confidence: 0.9 },
      score: { type: 'choice', choice: '3', probabilities: {}, confidence: 0.9 },
      ...Object.fromEntries(
        Object.entries(extra).map(([id, a]) => [
          id,
          { type: 'choice', choice: a.choice, probabilities: a.probabilities ?? {}, confidence: a.confidence ?? 0.8 },
        ])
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

const CHAIN_ASK = { choice: 'wb', probabilities: { wb: 0.7, wc: 0.2, wa: 0.1 }, confidence: 0.8 };

function placeAsk(confidence = 0.95) {
  return {
    placement: { choice: 'place', confidence },
    target: { choice: '-1001234567890_5001', confidence },
    chain: CHAIN_ASK,
  };
}

/** The four brain seams the adapter passes through: real engine, stub ask —
 *  the decline-aware variant (router-decline logging, 2026-10-16), assigned to
 *  `routeWorkItemDetailedFn` in baseDeps; `routeWorkItemWithPlain` keeps the
 *  old seam for the carry-only path (brainCarryWithoutPlacement), which never
 *  observes a decline. */
function routeWorkItemWith(ask: (req: TypeSafeRequest, opts: AskOptions) => Promise<TypeSafeResult>) {
  return (item: WorkItem, config: BrainConfig) =>
    routeWorkItemDetailed(item, config, {
      ask,
      availability: async () => true,
      readContext: () => undefined,
      readEffortHistory: () => [],
    });
}

function routeWorkItemWithPlain(ask: (req: TypeSafeRequest, opts: AskOptions) => Promise<TypeSafeResult>) {
  return async (item: WorkItem, config: BrainConfig): Promise<BrainDecision | undefined> =>
    (await routeWorkItemWith(ask)(item, config)).decision;
}

function baseDeps(
  ask: (req: TypeSafeRequest, opts: AskOptions) => Promise<TypeSafeResult>,
  over: TypedRouteDeps = {}
): TypedRouteDeps {
  return {
    claimFn: async () => ({ release: async () => {} }),
    readTaskFn: () => row(),
    readRegistryFn: () => REGISTRY,
    // The fixture ledger '/x' is absent: the real role read fails CLOSED to
    // member, so these operator placements name their role explicitly.
    tenantRoleFn: () => 'operator',
    conversationTopicFn: () => '-1001234567890_5002',
    placementCandidatesFn: () => [CONVERSATION_CANDIDATE],
    loadPaConfigFn: async () => paConfig(),
    routeWorkItemFn: routeWorkItemWithPlain(ask),
    routeWorkItemDetailedFn: routeWorkItemWith(ask),
    ...over,
  };
}

function runScriptSpy() {
  const calls: Array<{ script: string; args: string[] }> = [];
  const fn = async (script: string, args: string[]): Promise<{ stdout: string; stderr: string; code: number }> => {
    calls.push({ script, args });
    return { stdout: '', stderr: '', code: 0 };
  };
  return { calls, fn };
}

function topicEventSpy() {
  const calls: Array<{ chatId: number; threadId: number; ev: { kind: TopicEventKind; ref?: string | null; detail?: string } }> =
    [];
  const fn = async (
    chatId: number,
    threadId: number,
    ev: { kind: TopicEventKind; ref?: string | null; detail?: string }
  ): Promise<void> => {
    calls.push({ chatId, threadId, ev });
  };
  return { calls, fn };
}

/** The shadow-arm capture: how many asks, and the LAST request (so a case can
 *  assert the union question was never asked). */
interface AskCapture {
  calls: number;
  req?: TypeSafeRequest;
}

async function waitFor(pred: () => boolean, ms = 2000): Promise<boolean> {
  const deadline = Date.now() + ms;
  while (Date.now() < deadline) {
    if (pred()) return true;
    await new Promise((r) => setTimeout(r, 10));
  }
  return pred();
}

function argAfter(args: string[], flag: string): string | undefined {
  const i = args.indexOf(flag);
  return i < 0 ? undefined : args[i + 1];
}

// ---------------------------------------------------------------------------

describe('placement candidates are the routing task\'s own tenant (leak-fence code recheck, 2026-11-23)', () => {
  it('BI-T1: the conversation candidates are read for the task\'s tenant only', async () => {
    // Unscoped, a member task's routing ask carried the operator's
    // conversations (their request texts) and could JOIN one — which
    // route_task.py refuses ("belongs to another tenant"), failing the route.
    const seen: unknown[][] = [];
    const script = runScriptSpy();
    await routeVoiceInboxTaskTyped(
      TASK_ID,
      ctx(),
      baseDeps(makeBrainAsk(placeAsk(0.95)), {
        runScript: script.fn,
        placementCandidatesFn: ((...args: unknown[]) => {
          seen.push(args);
          return [CONVERSATION_CANDIDATE];
        }) as unknown as TypedRouteDeps['placementCandidatesFn'],
      })
    );
    assert.equal(seen.length, 1, 'the live placement ask read candidates once');
    assert.equal(seen[0][2], row().tenant_id, 'candidates are scoped to the routing task\'s tenant');
  });
});

describe('WP-B7 live mode — the brain places a root PWA task (BI1, BI2, BI3, BI4, BI7, BI9)', () => {
  it('BI1: place into the chosen area runs route_task with --decision-json', async () => {
    const script = runScriptSpy();
    const outcome = await routeVoiceInboxTaskTyped(
      TASK_ID,
      ctx(),
      baseDeps(makeBrainAsk(placeAsk(0.95)), { runScript: script.fn })
    );
    assert.equal(outcome.kind, 'placed');
    const args = script.calls[0].args;
    const decisionJson = argAfter(args, '--decision-json');
    assert.deepEqual(
      args.slice(0, args.length - 1),
      [
        '--task',
        TASK_ID,
        '--topic',
        '-1001234567890_5001',
        '--reason',
        'Sent to Shopping automatically — it belongs to that area.',
        '--decision-json',
      ],
      'exactly these argv entries, in this order, then the carry JSON last'
    );
    assert.ok(decisionJson);
    assert.equal(JSON.parse(decisionJson).chain[0], 'wb');
    assert.equal(args.includes('--continues'), false);
    assert.equal(args.includes('--create-topic'), false);
    assert.equal(outcome.kind === 'placed' && outcome.action.basis, 'brain-place');
  });

  it('BI2: join into an open conversation routes there with --continues', async () => {
    const script = runScriptSpy();
    const ask = makeBrainAsk({
      placement: { choice: 'join', confidence: 0.95 },
      target: { choice: 'vi-00000000000a', confidence: 0.95 },
      chain: CHAIN_ASK,
    });
    const outcome = await routeVoiceInboxTaskTyped(TASK_ID, ctx(), baseDeps(ask, { runScript: script.fn }));
    assert.equal(outcome.kind, 'placed');
    const args = script.calls[0].args;
    assert.equal(argAfter(args, '--topic'), '-1001234567890_5002');
    assert.equal(argAfter(args, '--continues'), 'vi-00000000000a');
    assert.equal(argAfter(args, '--reason'), 'Sent to Farm automatically — it continues an earlier conversation there.');
    assert.equal(args.includes('--decision-json'), true);
    assert.equal(outcome.kind === 'placed' && outcome.action.basis, 'brain-join');
  });

  it('D3.2 (Abby close-call join): a low-confidence join omits --continues, passes --close-call, routes to the join topic', async () => {
    const script = runScriptSpy();
    const ask = makeBrainAsk({
      placement: { choice: 'join', confidence: 0.5 },
      target: { choice: 'vi-00000000000a', confidence: 0.5 },
      chain: CHAIN_ASK,
    });
    const outcome = await routeVoiceInboxTaskTyped(TASK_ID, ctx(), baseDeps(ask, { runScript: script.fn }));
    assert.equal(outcome.kind, 'placed');
    const args = script.calls[0].args;
    assert.equal(argAfter(args, '--topic'), '-1001234567890_5002');
    assert.equal(args.includes('--continues'), false, 'close-call join must NOT rebind the conversation');
    assert.equal(args.includes('--close-call'), true, 'the close-call flag is passed to route_task.py');
    assert.equal(args.includes('--decision-json'), true);
    assert.equal(outcome.kind === 'placed' && outcome.action.basis, 'brain-join');
  });

  it('BI3: new_area buckets to the default topic and records an area proposal on the telegram bucket', async () => {
    const script = runScriptSpy();
    const events = topicEventSpy();
    const ask = makeBrainAsk({ placement: { choice: 'new_area', confidence: 0.95 }, chain: CHAIN_ASK });
    const outcome = await routeVoiceInboxTaskTyped(
      TASK_ID,
      ctx(),
      baseDeps(ask, { runScript: script.fn, appendTopicEventFn: events.fn })
    );
    assert.equal(outcome.kind, 'placed');
    const args = script.calls[0].args;
    assert.equal(argAfter(args, '--topic'), '0_0');
    assert.equal(argAfter(args, '--reason'), 'Sent to Inbox automatically — no existing area fits yet, so it went to the default place.');
    assert.equal(await waitFor(() => events.calls.length > 0), true, 'the area proposal is written');
    assert.deepEqual(events.calls, [
      {
        chatId: -1001234567890,
        threadId: 0,
        ev: { kind: 'area_proposed', ref: TASK_ID, detail: 'buy a new kettle | brain new_area' },
      },
    ]);
    assert.equal(outcome.kind === 'placed' && outcome.action.basis, 'brain-bucket');
  });

  it('BI4 (phase C, C-D5): no judgment at all — the floor places the root in the default place, carrying nothing', async () => {
    const script = runScriptSpy();
    const askTimeout = async () => ({ ok: false, error: 'timeout', latencyMs: 1, retries: 0 } as TypeSafeResult);
    // The backup judge is always configured; a busy slot (no real worker
    // spawned) keeps rung 1's timeout as the recorded cause.
    const outcome = await routeVoiceInboxTaskTyped(
      TASK_ID,
      ctx(),
      baseDeps(askTimeout, {
        runScript: script.fn,
        routeWorkItemDetailedFn: routeWorkItemWithLadder(askTimeout, { acquireJudgeSlotFn: async () => null }),
      })
    );
    assert.equal(outcome.kind, 'placed');
    assert.deepEqual(script.calls[0].args, [
      '--task',
      TASK_ID,
      '--topic',
      '0_0',
      '--reason',
      'Sent to Inbox automatically — no routing judgment was available, so it went to the default place.',
      // Router-decline logging (2026-10-16): the forced ask timeout is the
      // recorded cause — the row now says WHY the judgment was missing.
      '--router-decline',
      'timeout',
    ]);
    assert.equal(outcome.kind === 'placed' && outcome.action.basis, 'brain-floor');
  });

  it('BI7: a close call (0.5) keeps the placement, says so in the reason and labels the carry low', async () => {
    const script = runScriptSpy();
    await routeVoiceInboxTaskTyped(TASK_ID, ctx(), baseDeps(makeBrainAsk(placeAsk(0.5)), { runScript: script.fn }));
    const args = script.calls[0].args;
    assert.equal(argAfter(args, '--reason'), 'Sent to Shopping automatically — it belongs to that area. It was a close call.');
    const decisionJson = argAfter(args, '--decision-json');
    assert.ok(decisionJson);
    assert.equal(JSON.parse(decisionJson).confidence, 'low');
  });

  it('BI9: a split realizes its FIRST part only (B-D9)', async () => {
    const script = runScriptSpy();
    const ask = makeBrainAsk({
      placement: { choice: 'split2', confidence: 0.95 },
      target: { choice: '-1001234567890_5001', confidence: 0.95 },
      target2: { choice: 'vi-00000000000a', confidence: 0.95 },
      chain: CHAIN_ASK,
    });
    const outcome = await routeVoiceInboxTaskTyped(TASK_ID, ctx(), baseDeps(ask, { runScript: script.fn }));
    assert.equal(outcome.kind, 'placed');
    const args = script.calls[0].args;
    assert.equal(argAfter(args, '--topic'), '-1001234567890_5001');
    assert.equal(args.includes('--continues'), false);
  });
});

// ---------------------------------------------------------------------------

describe('WP-B7 pre-ask-placed items — the carry alone, no union question (BI5)', () => {
  it('BI5: a live continuation gains the carry and is never asked the placement question', async () => {
    const script = runScriptSpy();
    const capture: AskCapture = { calls: 0 };
    const ask = makeBrainAsk({ chain: CHAIN_ASK }, capture);
    const outcome = await routeVoiceInboxTaskTyped(
      TASK_ID,
      ctx(),
      baseDeps(ask, {
        readTaskFn: () => row({ conversation_id: 'vi-00000000000a' }),
        runScript: script.fn,
      })
    );
    assert.equal(outcome.kind, 'placed');
    assert.equal(outcome.kind === 'placed' && outcome.action.basis, 'brain-continuation');
    const args = script.calls[0].args;
    assert.equal(argAfter(args, '--continues'), 'vi-00000000000a');
    assert.equal(args.includes('--decision-json'), true);
    assert.equal(capture.req!.questions.placement, undefined, 'a pre-ask-placed item is NOT offered the union question');
  });
});

// ---------------------------------------------------------------------------

// ---------------------------------------------------------------------------

interface TimerHandle {
  cleared: boolean;
  fire(): void;
}

/** Copied from voice-inbox-typed-route-drain.test.ts (module-local there and
 *  deliberately not exported). Without these two deps the case leaves a live
 *  TYPED_ROUTE_ATTEMPT_DEADLINE_MS timer and an unsettled promise behind. */
function makeTimerRecorder() {
  const timers: TimerHandle[] = [];
  const setTimeoutFn = (fn: () => void, _ms: number): unknown => {
    const handle: TimerHandle = {
      cleared: false,
      fire() {
        if (!this.cleared) fn();
      },
    };
    timers.push(handle);
    return handle;
  };
  const clearTimeoutFn = (handle: unknown): void => {
    (handle as TimerHandle).cleared = true;
  };
  return { timers, setTimeoutFn, clearTimeoutFn };
}

// ---------------------------------------------------------------------------
// WP-C5 — the intake adapter climbs the ladder (PHASE-C SPEC §4.7). Legacy
// (pwaBrain absent / shadow) stays byte-identical: only the live arm moves.
// ---------------------------------------------------------------------------

/** The classifier's down-stub: no key / timeout / HTTP error -> classify-failed. */
const askDown = async (): Promise<TypeSafeResult> => ({ ok: false, error: 'timeout', latencyMs: 1, retries: 0 });

type AskFn = (req: TypeSafeRequest, opts: AskOptions) => Promise<TypeSafeResult>;

const FLOOR_REASON =
  'Sent to Inbox automatically — no routing judgment was available, so it went to the default place.';

/** `paConfig()` plus a live `ladder.judge_fallback` block (K-C1). */
function paConfigWithJudge(): PaConfig {
  const base = paConfig();
  return {
    ...base,
    model_router: {
      ...base.model_router!,
      ladder: { judge_fallback: { timeout_ms: 90_000, max_concurrent: 2 } },
    },
  } as unknown as PaConfig;
}

const healthy = async (names: string[]): Promise<ReadonlyMap<string, FloorHealth>> =>
  new Map(names.map((n) => [n, { isCoolingDown: false, consecutiveFailures: 0 }]));

/** The judge's ask factory as a spy. NEVER the real one — it would spawn a
 *  fleet worker and take a blackboard judge slot. */
function judgeFactorySpy(judgeAsk: JudgeAskFn): {
  fn: NonNullable<LadderDeps['judgeAskFactory']>;
  calls: () => number;
} {
  let calls = 0;
  return {
    fn: () => {
      calls += 1;
      return judgeAsk;
    },
    calls: () => calls,
  };
}

/** `routeWorkItemFn` carrying the ladder seams. The adapter forwards only
 *  `ask` to `routeWorkItem`, so this wrapper is the ONLY way a case can reach
 *  rung 2 — and, for BI14, the only way to observe `item.ladderMode`. */
function routeWorkItemWithLadder(
  ask: AskFn,
  ladder: LadderDeps,
  seen?: Array<LadderMode | undefined>
): NonNullable<TypedRouteDeps['routeWorkItemDetailedFn']> {
  return (item, config) => {
    seen?.push(item.ladderMode);
    return routeWorkItemDetailed(item, config, {
      ask,
      availability: async () => true,
      readContext: () => undefined,
      readEffortHistory: () => [],
      ladder,
    });
  };
}

describe('WP-C5 — under the live brain intake a TypeSafe outage is the ladder’s job (BI4, BI10, BI11)', () => {
  it('BI10: rung 1 down, judge enabled — rung 2 places the root and the carry records the rung', async () => {
    const script = runScriptSpy();
    const judge = judgeFactorySpy(makeBrainAsk(placeAsk(0.95)));
    const outcome = await routeVoiceInboxTaskTyped(
      TASK_ID,
      ctx(),
      baseDeps(askDown, {
        runScript: script.fn,
        loadPaConfigFn: async () => paConfigWithJudge(),
        routeWorkItemDetailedFn: routeWorkItemWithLadder(askDown, {
          healthFn: healthy,
          acquireJudgeSlotFn: async () => ({ index: 1, release: async () => {} }),
          judgeAskFactory: judge.fn,
        }),
      })
    );
    assert.equal(outcome.kind, 'placed');
    assert.equal(judge.calls(), 1, 'exactly one judge dispatch — a judge costs a worker run');
    const args = script.calls[0].args;
    assert.equal(argAfter(args, '--topic'), '-1001234567890_5001');
    const carry = argAfter(args, '--decision-json');
    assert.ok(carry, 'the judge’s decision rides the line');
    assert.equal(JSON.parse(carry).rung, 2);
    assert.equal(outcome.kind === 'placed' && outcome.action.basis, 'brain-place');
  });

});

describe('WP-C5 — rung 3’s placement half at intake (BI12, BI13)', () => {
  it('BI12: a live continuation whose conversation never routed goes to the default place', async () => {
    const script = runScriptSpy();
    const outcome = await routeVoiceInboxTaskTyped(
      TASK_ID,
      ctx(),
      baseDeps(makeBrainAsk({ chain: CHAIN_ASK }), {
        readTaskFn: () => row({ conversation_id: 'vi-00000000000a' }),
        conversationTopicFn: () => null,
        runScript: script.fn,
      })
    );
    assert.equal(outcome.kind, 'placed');
    const args = script.calls[0].args;
    assert.equal(argAfter(args, '--topic'), '0_0');
    assert.equal(argAfter(args, '--continues'), 'vi-00000000000a');
  });

  it('BI13: the brain answered but placed the task nowhere — the default place, carrying the decision', async () => {
    const script = runScriptSpy();
    // hasOrigin is false for a PWA root, so `current` is not even offered: the
    // answer degrades and the placement resolves to `none`.
    const ask = makeBrainAsk({ placement: { choice: 'current', confidence: 0.9 }, chain: CHAIN_ASK });
    const outcome = await routeVoiceInboxTaskTyped(TASK_ID, ctx(), baseDeps(ask, { runScript: script.fn }));
    assert.equal(outcome.kind, 'placed');
    const args = script.calls[0].args;
    assert.equal(argAfter(args, '--topic'), '0_0');
    assert.equal(
      argAfter(args, '--reason'),
      'Sent to Inbox automatically — it was not clear where it belongs, so it went to the default place.'
    );
    // Router-decline logging (2026-10-16): a judgment that placed nowhere is
    // the below-confidence decline.
    assert.equal(argAfter(args, '--router-decline'), 'below-confidence');
    assert.ok(argAfter(args, '--decision-json'), 'the brain did answer, so its decision rides the line');
    assert.equal(outcome.kind === 'placed' && outcome.action.basis, 'brain-floor');
  });
});

describe('WP-C5 — recordAreaProposal is awaitable so a short-lived caller can wait for it (BI15)', () => {
  it('BI15: the returned promise settles only when the write does; with no bucket it resolves at once', async () => {
    let resolveWrite: (() => void) | undefined;
    const written: Array<{ chatId: number; threadId: number }> = [];
    const deps: TypedRouteDeps = {
      appendTopicEventFn: async (chatId: number, threadId: number): Promise<void> => {
        written.push({ chatId, threadId });
        await new Promise<void>((r) => {
          resolveWrite = r;
        });
      },
    };
    let settled = false;
    const pending = recordAreaProposal(TASK_ID, 'buy a new kettle', REGISTRY, paConfig(), deps).then(() => {
      settled = true;
    });
    await waitFor(() => written.length > 0);
    await new Promise((r) => setTimeout(r, 20));
    assert.equal(settled, false, 'the promise rides the write — it is not fire-and-forget any more');
    resolveWrite?.();
    await pending;
    assert.equal(settled, true);
    assert.deepEqual(written, [{ chatId: -1001234567890, threadId: 0 }]);

    // No chat holds a bucket at all: resolves immediately, nothing written.
    // (WP-D20 BI15 collateral, PHASE-D SPEC §4.24: an EMPTY registry — the
    // clause's meaning is "resolves no bucket", and since D-D12 a non-empty
    // registry can legitimately resolve the proposal-bucket key.)
    let bucketCalls = 0;
    const noBucket = { ...paConfig(), channels: undefined } as unknown as PaConfig;
    await recordAreaProposal(TASK_ID, 'x', [], noBucket, {
      appendTopicEventFn: async (): Promise<void> => {
        bucketCalls += 1;
      },
    });
    assert.equal(bucketCalls, 0);
  });
});