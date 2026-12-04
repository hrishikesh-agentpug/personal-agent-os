// Union placement question tests (unified routing brain phase B, WP-B2 — the
// ONE option set over conversations AND areas). The classifier's `ask` seam is
// stubbed: no network, no key, no live state. Case ids are UP1-UP11 (union
// placement); the U1-U21 app-copy pins belong to WP-B19 and are a disjoint set.

import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { classifyNeeds } from '../src/lib/model-router/needs-classifier.js';
import type { PlacementCandidateView, AreaCandidateView, UnionPlacementInput } from '../src/lib/model-router/needs-classifier.js';
import type { TypeSafeRequest, TypeSafeResult, AskOptions, TypeSafeAnswer } from '../src/lib/typesafe-client.js';

// Copied VERBATIM from tests/model-router-classifier.test.ts (SPEC §4.2).
function extAsk(extra: Record<string, { choice: string; probabilities?: Record<string, number>; confidence?: number }>) {
  return (req: TypeSafeRequest, _opts: AskOptions): Promise<TypeSafeResult> => {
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

/** extAsk variant that also captures the request the classifier assembled. */
function captureAsk(extra: Record<string, { choice: string; probabilities?: Record<string, number>; confidence?: number }>) {
  const seen: { request?: TypeSafeRequest } = {};
  const ask = (req: TypeSafeRequest, opts: AskOptions) => {
    seen.request = req;
    return extAsk(extra)(req, opts);
  };
  return { ask, seen };
}

const CONVERSATIONS: PlacementCandidateView[] = [
  { id: 'vi-0123456789ab', goal: 'fix the farm gate', status: 'running', inflight: true },
];
const AREAS = [
  { id: '-1001234567890_5001', name: 'Shopping', description: 'buying things' },
  { id: '-1001234567890_5002', name: 'Farm' },
];

describe('model-router union placement', () => {
  // The R1 request shape, FROZEN from the pre-edit build (run before UP1-UP10
  // were written, so the guard fixture is the real R1 ask and not a recollection).
  // Compared in serialized form on BOTH sides: `not_for: undefined` never
  // survives JSON.stringify, and the wire contract is the JSON.
  const R1_REQUEST_FIXTURE = "{\"state\":{\"text\":\"fix the farm gate\",\"context_digest\":\"\",\"topic_name\":\"Farm\",\"topic_description\":\"the farm\",\"candidates\":[{\"id\":\"vi-0123456789ab\",\"goal\":\"fix the farm gate\",\"status\":\"running\",\"inflight\":true}]},\"questions\":{\"tier\":{\"type\":\"choice\",\"instructions\":\"Classify what this turn needs. quick_lookup = an instant factual lookup or trivial edit; standard = an ordinary single-file edit or question; deep_reasoning = multi-step analysis, design judgment or debugging; rich_toolchain = a long agentic task needing tool execution.\",\"criteria\":{\"quick_lookup\":{\"what\":\"an instant factual lookup or trivial edit answerable from the text alone\",\"not_for\":\"anything needing tool use or multi-step work\",\"examples\":[\"one factual question\",\"a one-word reply\"]},\"standard\":{\"what\":\"an ordinary single-file edit or one-shot question\",\"not_for\":\"multi-step analysis or tool loops; implementation/build/integrate/feature requests (e.g. \\\"build X\\\", \\\"integrate Y\\\", \\\"add Z to...\\\")\",\"examples\":[\"fix a button label\",\"summarize a doc\"]},\"deep_reasoning\":{\"what\":\"multi-step analysis, design judgment, or debugging across files\",\"not_for\":\"single-step lookups or edits\",\"examples\":[\"architecture trade-off\",\"root-cause across modules\",\"build a new UI component\",\"integrate an external API\"]},\"rich_toolchain\":{\"what\":\"a long agentic task needing build/test/terminal loops or many tools\",\"not_for\":\"prose-only answers\",\"examples\":[\"implement+test a feature\",\"run a migration\"]}}},\"score\":{\"type\":\"choice\",\"instructions\":\"How much reasoning effort does this turn need? 1 = trivial, 2 = simple, 3 = ordinary, 4 = hard, 5 = hardest.\",\"criteria\":{\"1\":{\"what\":\"a trivial lookup or one-word reply\",\"not_for\":\"anything needing real work\",\"examples\":[\"what time is it in London\",\"ok\"]},\"2\":{\"what\":\"a simple mechanical change\",\"not_for\":\"analysis or design judgment\",\"examples\":[\"rename this variable\",\"fix the typo\"]},\"3\":{\"what\":\"an ordinary task\",\"not_for\":\"trivial replies or deep multi-file work\",\"examples\":[\"summarize this page\",\"small one-file fix\"]},\"4\":{\"what\":\"hard work that needs care\",\"not_for\":\"simple or mechanical turns\",\"examples\":[\"debug a failing test\",\"refactor a module\"]},\"5\":{\"what\":\"the hardest class of task\",\"not_for\":\"anything bounded or single-step\",\"examples\":[\"design a new subsystem\",\"root-cause a production outage\"]}}},\"placement\":{\"type\":\"choice\",\"instructions\":\"Where should this turn be placed? default is same-place (direct/current) unless the request clearly belongs to another conversation; split only for clearly separable, unrelated parts (2–3 max). direct = answer here without a conversation; current = continue this conversation in place; other = continue a DIFFERENT existing conversation (pick its id in `target`); new = start a new conversation; split2/split3 = split across 2/3 targets (then and only then fill `target`/`target2`/`target3`). Topics are BROAD standing AREAS whose memory compounds (like Compliance or Shopping), not incident threads: when torn between candidates, choose the BROADER area; `new` is only for a genuinely new standing area — incidents, follow-ups and errands fold into an existing area.\",\"criteria\":{\"direct\":{\"what\":\"a one-off question or task that belongs to no ongoing conversation\",\"not_for\":\"continuing or starting tracked conversations\",\"examples\":[\"a quick factual question\",\"a standalone command-like request\"]},\"current\":{\"what\":\"a continuation of the CURRENT conversation\",\"not_for\":\"unrelated new work\",\"examples\":[\"a follow-up to the previous turn\",\"a correction to the running task\"]},\"other\":{\"what\":\"a continuation of a DIFFERENT existing conversation listed in `candidates` — when several fit, choose the BROADEST area\",\"not_for\":\"same-place work or brand-new work\",\"examples\":[\"an update for another listed conversation\"]},\"new\":{\"what\":\"clearly NEW work that fits no listed conversation AND forms a new standing area (an ongoing responsibility), not a one-off\",\"not_for\":\"incidents, follow-ups, errands, or anything matching a listed candidate — those fold into the broadest fitting existing area\",\"examples\":[\"a brand-new ongoing area unlike every candidate\"]},\"split2\":{\"what\":\"the message contains clearly separable, UNRELATED parts for exactly 2 targets\",\"not_for\":\"single-topic messages (precision bias: default same-place)\",\"examples\":[\"two unrelated requests in one message\"]},\"split3\":{\"what\":\"the message contains clearly separable, UNRELATED parts for exactly 3 targets\",\"not_for\":\"single-topic messages (precision bias: default same-place)\",\"examples\":[\"three unrelated requests in one message\"]}}},\"target\":{\"type\":\"choice\",\"instructions\":\"The FIRST target of the placement (candidate id, or \\\"new\\\" when placement is `new`).\",\"criteria\":{\"vi-0123456789ab\":{\"what\":\"the conversation \\\"fix the farm gate\\\" (running, in flight)\",\"examples\":[]},\"new\":{\"what\":\"a brand-new conversation\",\"examples\":[]}}},\"target2\":{\"type\":\"choice\",\"instructions\":\"The SECOND target (only meaningful when splitting; ignored otherwise).\",\"criteria\":{\"vi-0123456789ab\":{\"what\":\"the conversation \\\"fix the farm gate\\\" (running, in flight)\",\"examples\":[]},\"new\":{\"what\":\"a brand-new conversation\",\"examples\":[]}}},\"target3\":{\"type\":\"choice\",\"instructions\":\"The THIRD target (only meaningful for split3; ignored otherwise).\",\"criteria\":{\"vi-0123456789ab\":{\"what\":\"the conversation \\\"fix the farm gate\\\" (running, in flight)\",\"examples\":[]},\"new\":{\"what\":\"a brand-new conversation\",\"examples\":[]}}}}}";

  it('UP11 no union + R1 candidates: the captured request equals the frozen R1 fixture', async () => {
    const { ask, seen } = captureAsk({ placement: { choice: 'other' }, target: { choice: 'vi-0123456789ab' } });
    await classifyNeeds({
      text: 'fix the farm gate',
      contextDigest: '',
      topic: { name: 'Farm', description: 'the farm' },
      caps: { state_max_chars: 4000 },
      candidates: CONVERSATIONS,
      ask,
    });
    assert.ok(seen.request, 'the ask seam was never called');
    assert.deepEqual(JSON.parse(JSON.stringify(seen.request)), JSON.parse(R1_REQUEST_FIXTURE));
  });

  // ---------------------------------------------------------------------
  // UP1-UP10 (written AFTER UP11 was frozen and run pre-edit; their pre-edit
  // record is the tsc error naming `union` / the new exports, never a suite run).
  // ---------------------------------------------------------------------

  type ExtraAnswers = Record<string, { choice: string; probabilities?: Record<string, number>; confidence?: number }>;

  const callUnion = async (opts: {
    union?: UnionPlacementInput;
    answers: ExtraAnswers;
    candidates?: PlacementCandidateView[];
    placement?: { goal_chars?: number; section_chars?: number; area_section_chars?: number };
  }) => {
    const { ask, seen } = captureAsk(opts.answers);
    const out = await classifyNeeds({
      text: 'fix the farm gate',
      contextDigest: '',
      topic: { name: 'Farm', description: 'the farm' },
      caps: { state_max_chars: 4000 },
      ...(opts.union ? { union: opts.union } : {}),
      ...(opts.candidates ? { candidates: opts.candidates } : {}),
      ...(opts.placement ? { placement: opts.placement } : {}),
      ask,
    });
    return { out, seen };
  };

  const stateOf = (seen: { request?: TypeSafeRequest }): Record<string, unknown> =>
    (seen.request?.state ?? {}) as Record<string, unknown>;

  const criteriaKeys = (seen: { request?: TypeSafeRequest }, q: string): string[] =>
    Object.keys((seen.request?.questions?.[q] as { criteria?: Record<string, unknown> } | undefined)?.criteria ?? {});

  it('UP1 union (hasOrigin false): conversations+areas in state, union placement set, no R1 candidates', async () => {
    const { out, seen } = await callUnion({
      union: { conversations: CONVERSATIONS, areas: AREAS, hasOrigin: false },
      answers: { placement: { choice: 'place' }, target: { choice: '-1001234567890_5002' } },
    });
    const state = stateOf(seen);
    assert.ok(Array.isArray(state.conversations), 'state.conversations missing');
    assert.ok(Array.isArray(state.areas), 'state.areas missing');
    assert.equal('candidates' in state, false);
    assert.deepEqual(criteriaKeys(seen, 'placement'), ['join', 'place', 'split2', 'split3', 'new_area']);
    assert.deepEqual(criteriaKeys(seen, 'target'), [
      'vi-0123456789ab',
      '-1001234567890_5001',
      '-1001234567890_5002',
      'new_area',
    ]);
    assert.ok(out);
  });

  it('UP2 union (hasOrigin true): the placement set starts with current', async () => {
    const { seen } = await callUnion({
      union: { conversations: CONVERSATIONS, areas: AREAS, hasOrigin: true },
      answers: { placement: { choice: 'current' } },
    });
    assert.deepEqual(criteriaKeys(seen, 'placement'), ['current', 'join', 'place', 'split2', 'split3', 'new_area']);
  });

  it('UP3 answer join + a conversation id target keeps the answer and its confidence', async () => {
    const { out } = await callUnion({
      union: { conversations: CONVERSATIONS, areas: AREAS, hasOrigin: false },
      answers: {
        placement: { choice: 'join', confidence: 0.93 },
        target: { choice: 'vi-0123456789ab' },
      },
    });
    assert.ok(out);
    assert.deepEqual(out.union, { choice: 'join', targets: ['vi-0123456789ab'], confidence: 0.93 });
  });

  it('UP4 answer place + an area id target keeps the answer', async () => {
    const { out } = await callUnion({
      union: { conversations: CONVERSATIONS, areas: AREAS, hasOrigin: false },
      answers: { placement: { choice: 'place' }, target: { choice: '-1001234567890_5002' } },
    });
    assert.ok(out);
    assert.deepEqual(out.union, { choice: 'place', targets: ['-1001234567890_5002'], confidence: 0.8 });
  });

  it('UP5 answer place + a CONVERSATION id target degrades to current with invalidTarget', async () => {
    const { out } = await callUnion({
      union: { conversations: CONVERSATIONS, areas: AREAS, hasOrigin: false },
      answers: { placement: { choice: 'place' }, target: { choice: 'vi-0123456789ab' } },
    });
    assert.ok(out);
    assert.deepEqual(out.union, { choice: 'current', targets: [], confidence: 0.8, invalidTarget: true });
  });

  it('UP6 an absent placement answer degrades to current with absentChoice and confidence 0', async () => {
    const { out } = await callUnion({
      union: { conversations: CONVERSATIONS, areas: AREAS, hasOrigin: false },
      answers: {},
    });
    assert.ok(out);
    assert.deepEqual(out.union, { choice: 'current', targets: [], confidence: 0, absentChoice: true });
  });

  it('UP7 split2 with a repeated target dedupes it', async () => {
    const { out } = await callUnion({
      union: { conversations: CONVERSATIONS, areas: AREAS, hasOrigin: false },
      answers: {
        placement: { choice: 'split2' },
        target: { choice: '-1001234567890_5001' },
        target2: { choice: '-1001234567890_5001' },
      },
    });
    assert.ok(out);
    assert.deepEqual(out.union, { choice: 'split2', targets: ['-1001234567890_5001'], confidence: 0.8 });
  });

  it('UP8 new_area carries no targets', async () => {
    const { out } = await callUnion({
      union: { conversations: CONVERSATIONS, areas: AREAS, hasOrigin: false },
      answers: { placement: { choice: 'new_area' } },
    });
    assert.ok(out);
    assert.deepEqual(out.union, { choice: 'new_area', targets: [], confidence: 0.8 });
  });

  it('UP9 area_section_chars truncates the area section tail-first and records it', async () => {
    // 60 generated synthetic areas (chat -1001234567890, threads 7000-7059) —
    // the bulk case needs distinct ids; the pinned two live in AREAS above.
    const many: AreaCandidateView[] = Array.from({ length: 60 }, (_, i) => ({
      id: `-1001234567890_${7000 + i}`,
      name: `Area ${7000 + i}`,
      description: 'd'.repeat(100),
    }));
    const { out, seen } = await callUnion({
      union: { conversations: [], areas: many, hasOrigin: false },
      answers: { placement: { choice: 'place' }, target: { choice: many[0].id } },
      placement: { area_section_chars: 1000 },
    });
    const state = stateOf(seen);
    assert.ok(Array.isArray(state.areas));
    const sent = state.areas as Array<{ id: string }>;
    assert.ok(sent.length < 60, `expected a truncated area section, got ${sent.length}`);
    assert.equal(sent[0].id, many[0].id);
    assert.ok(out);
    assert.equal(out.union?.truncated, true);
  });

  it('UP10 union WINS over R1 candidates: no state.candidates and the union placement set', async () => {
    const { seen } = await callUnion({
      union: { conversations: CONVERSATIONS, areas: AREAS, hasOrigin: false },
      candidates: CONVERSATIONS,
      answers: { placement: { choice: 'place' }, target: { choice: '-1001234567890_5002' } },
    });
    const state = stateOf(seen);
    assert.equal('candidates' in state, false);
    assert.deepEqual(criteriaKeys(seen, 'placement'), ['join', 'place', 'split2', 'split3', 'new_area']);
  });
});
