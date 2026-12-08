// The routing-provenance vocabulary in pa core (unified-routing-brain phase A,
// WP-A2, S16). This is the ONE producer of the seven PA_ROUTING_* env keys, so
// its pins live here rather than in the bot: the mapping table is ported from the
// bot's `routing-provenance.test.ts` (its case set, with `ladder` -> `floor`),
// plus the closed-vocabulary list and the `deriveRoutingDecision` truth table.
//
// KNOWN-BAD before this change: `pa/src/lib/routing-provenance.ts` did not
// exist, so the import below fails and every case in this file fails.

import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import {
  ROUTING_DECISION_WORDS,
  ROUTING_MODEL_SOURCE_WORDS,
  ROUTING_OPERATOR_SELECT_WORDS,
  HOP_REASON_WORDS,
  ROUTING_RESUME_WORDS,
  buildRoutingProvenanceEnv,
  createFailoverHopTracker,
  deriveResumeWord,
  deriveRoutingDecision,
  hopReasonFor,
  modelSourceEnv,
  operatorSelectEnv,
} from '../src/lib/routing-provenance.js';
import type { RoutingDecisionWord, RoutingResumeWord, TurnRoutingMeta } from '../src/lib/routing-provenance.js';
import type { ManualSelectResolved } from '../src/lib/model-router/manual-select.js';

// ---------------------------------------------------------------------------

describe('ROUTING_DECISION_WORDS — the closed vocabulary (S16, that exact order)', () => {
  it('is exactly the six pinned words, in the pinned order', () => {
    assert.deepEqual(ROUTING_DECISION_WORDS, ['router', 'rung2', 'floor', 'rule', 'command', 'origin']);
  });

  it('does NOT contain the retired ladder word — it is legacy-read-only, never produced', () => {
    assert.ok(!(ROUTING_DECISION_WORDS as readonly string[]).includes('ladder'));
  });

  it('is the declared type of RoutingDecisionWord (compile-time contract, asserted structurally)', () => {
    // A word outside the list must not be assignable; this pins the union is
    // derived from the array rather than written out twice.
    const typed: RoutingDecisionWord[] = [...ROUTING_DECISION_WORDS];
    assert.equal(typed.length, 6);
  });
});

// ---------------------------------------------------------------------------

describe('buildRoutingProvenanceEnv — mapping table (ported from the bot, ladder -> floor)', () => {
  it('every decision value emits its exact key', () => {
    for (const decision of ['router', 'floor', 'rule', 'command', 'rung2', 'origin'] as const) {
      assert.deepEqual(buildRoutingProvenanceEnv({ decision }), { PA_ROUTING_DECISION: decision });
    }
  });

  it('every placement value emits its exact key', () => {
    for (const placement of ['continued-here', 'diverted', 'new-conversation', 'split'] as const) {
      const env = buildRoutingProvenanceEnv({ decision: 'router', placement });
      assert.equal(env.PA_ROUTING_PLACEMENT, placement);
      assert.equal(Object.keys(env).length, 2);
    }
  });

  it('a target rides only when present — and only an id, never a name', () => {
    assert.equal(buildRoutingProvenanceEnv({ decision: 'floor' }).PA_ROUTING_TARGET, undefined);
    assert.equal(
      buildRoutingProvenanceEnv({ decision: 'floor', target: 'vi-0123456789ab' }).PA_ROUTING_TARGET,
      'vi-0123456789ab',
    );
  });

  it('every effortProj value emits its exact key', () => {
    for (const effortProj of ['applied', 'nearest', 'recategorize'] as const) {
      const env = buildRoutingProvenanceEnv({ decision: 'router', effortProj });
      assert.equal(env.PA_ROUTING_EFFORT_PROJ, effortProj);
      assert.equal(Object.keys(env).length, 2);
    }
  });

  it('every optional-absent case omits its key — minimal meta emits ONLY the decision', () => {
    assert.deepEqual(
      buildRoutingProvenanceEnv({ decision: 'command' }),
      { PA_ROUTING_DECISION: 'command' },
      'no placement/target/steer/steerBy/effortProj keys at all',
    );
  });

  it("steerBy 'router' emits BOTH the paired steer key and PA_ROUTING_STEER_BY", () => {
    assert.deepEqual(
      buildRoutingProvenanceEnv({ decision: 'router', steer: 'wait', steerBy: 'router' }),
      { PA_ROUTING_DECISION: 'router', PA_ROUTING_STEER: 'wait', PA_ROUTING_STEER_BY: 'router' },
    );
    assert.deepEqual(
      buildRoutingProvenanceEnv({ decision: 'router', steer: 'steer', steerBy: 'router' }),
      { PA_ROUTING_DECISION: 'router', PA_ROUTING_STEER: 'steer', PA_ROUTING_STEER_BY: 'router' },
    );
  });

  it("steerBy 'operator' emits PA_ROUTING_STEER_BY=operator with PA_ROUTING_STEER=steer", () => {
    assert.deepEqual(
      buildRoutingProvenanceEnv({ decision: 'floor', steer: 'steer', steerBy: 'operator' }),
      { PA_ROUTING_DECISION: 'floor', PA_ROUTING_STEER: 'steer', PA_ROUTING_STEER_BY: 'operator' },
    );
  });

  it('steerBy ABSENT (steer alone) emits NEITHER steer key (together-or-absent)', () => {
    assert.deepEqual(
      buildRoutingProvenanceEnv({ decision: 'router', steer: 'wait' }),
      { PA_ROUTING_DECISION: 'router' },
      'a steer word without its decider stamps nothing',
    );
  });

  it('steerBy present WITHOUT steer emits NEITHER steer key (together-or-absent)', () => {
    assert.deepEqual(
      buildRoutingProvenanceEnv({ decision: 'router', steerBy: 'operator' }),
      { PA_ROUTING_DECISION: 'router' },
    );
  });

  it('STRUCTURAL no-turn-text guard: no output value ever contains whitespace', () => {
    // Full cross-product of the closed vocabulary — if any producer path ever
    // let a topic name, announce text, or request text ride a field, a value
    // would grow a space. Ids are the only free-form strings and they are
    // single-token vi- ids.
    const decisions = ROUTING_DECISION_WORDS;
    const placements = [undefined, 'continued-here', 'diverted', 'new-conversation', 'split'] as const;
    const targets = [undefined, 'vi-0123456789ab', 'vi-fedcba987654'] as const;
    const steers = [undefined, 'steer', 'wait'] as const;
    const steerBys = [undefined, 'router', 'operator'] as const;
    const effortProjs = [undefined, 'applied', 'nearest', 'recategorize'] as const;
    // WP-J (2026-11-05): the classified need tier is an enum word like the rest.
    const tiers = [undefined, 'quick_lookup', 'standard', 'deep_reasoning', 'rich_toolchain'] as const;
    // Operator model-select (2026-11-13): the serving-hop honor word — closed
    // vocabulary like the rest, so an id or turn text can never ride the key.
    const operatorSelects = [undefined, 'operator', 'overridden'] as const;
    for (const decision of decisions) {
      for (const placement of placements) {
        for (const target of targets) {
          for (const steer of steers) {
            for (const steerBy of steerBys) {
              for (const effortProj of effortProjs) {
                for (const tier of tiers) {
                  for (const operatorSelect of operatorSelects) {
                  const meta: TurnRoutingMeta = {
                    decision,
                    ...(placement ? { placement } : {}),
                    ...(target ? { target } : {}),
                    ...(steer ? { steer } : {}),
                    ...(steerBy ? { steerBy } : {}),
                    ...(effortProj ? { effortProj } : {}),
                    ...(tier ? { tier } : {}),
                    ...(operatorSelect ? { operatorSelect } : {}),
                  };
                  const env = buildRoutingProvenanceEnv(meta);
                  for (const [key, value] of Object.entries(env)) {
                    assert.match(key, /^PA_ROUTING_[A-Z_]+$/, `unexpected key ${key}`);
                    assert.ok(value.length > 0, `empty value for ${key}`);
                    assert.ok(!/\s/.test(value), `${key}=${JSON.stringify(value)} carries whitespace — turn text leak`);
                  }
                  }
                }
              }
            }
          }
        }
      }
    }
  });

  it('PA_ROUTING_FAILOVERS is never produced by the builder (cascade-owned, §1.3)', () => {
    const env = buildRoutingProvenanceEnv({
      decision: 'router', placement: 'diverted', target: 'vi-0123456789ab',
      steer: 'wait', steerBy: 'router', effortProj: 'applied',
    });
    assert.ok(!('PA_ROUTING_FAILOVERS' in env));
    // WP-J: an unclassified meta (no tier) stamps six keys; with a tier it is
    // seven (the T1 case below pins that shape).
    assert.equal('PA_ROUTING_TIER' in env, false);
    assert.equal(Object.keys(env).length, 6, 'the turn-level keys without a tier, never the per-dispatch one');
  });

  it('is PURE — the same meta always yields the same bag, and the input is never mutated', () => {
    const meta: TurnRoutingMeta = { decision: 'rule', steer: 'steer', steerBy: 'operator' };
    const before = JSON.stringify(meta);
    const a = buildRoutingProvenanceEnv(meta);
    const b = buildRoutingProvenanceEnv(meta);
    assert.deepEqual(a, b);
    assert.equal(JSON.stringify(meta), before);
  });

  // Unified-routing-brain phase B (PHASE-B-SPEC §4.1 Edit 3): the brain's
  // placement-confidence LABEL rides the same bag. One closed two-word
  // vocabulary, stamped only when a placement question was actually asked.
  it('P1: confidence stamps PA_ROUTING_CONFIDENCE for every label value', () => {
    for (const confidence of ['high', 'low'] as const) {
      const env = buildRoutingProvenanceEnv({ decision: 'router', confidence });
      assert.equal(env.PA_ROUTING_CONFIDENCE, confidence);
      assert.equal(Object.keys(env).length, 2);
      assert.match(env.PA_ROUTING_CONFIDENCE, /^(high|low)$/, 'closed two-word vocabulary, never turn text');
    }
    // It composes with the other optional keys rather than replacing them.
    const full = buildRoutingProvenanceEnv({
      decision: 'router', placement: 'diverted', target: 'vi-0123456789ab', confidence: 'low',
    });
    assert.deepEqual(full, {
      PA_ROUTING_DECISION: 'router',
      PA_ROUTING_PLACEMENT: 'diverted',
      PA_ROUTING_TARGET: 'vi-0123456789ab',
      PA_ROUTING_CONFIDENCE: 'low',
    });
  });

  it('P2: an absent confidence omits the key entirely (never an empty string)', () => {
    const env = buildRoutingProvenanceEnv({ decision: 'router', placement: 'continued-here' });
    assert.equal('PA_ROUTING_CONFIDENCE' in env, false);
    assert.deepEqual(env, { PA_ROUTING_DECISION: 'router', PA_ROUTING_PLACEMENT: 'continued-here' });
  });

  // WP-J build-tier deferral policy (2026-11-05): the classified need tier
  // rides the same bag so the serving turn's deferral-arming seams
  // (condition_resume.py arm, the lane watch_job validation) can bind the
  // build-tier policy. Same discipline as the confidence label above.
  it('T1: a tier stamps PA_ROUTING_TIER for every closed tier value', () => {
    for (const tier of ['quick_lookup', 'standard', 'deep_reasoning', 'rich_toolchain'] as const) {
      const env = buildRoutingProvenanceEnv({ decision: 'router', tier });
      assert.equal(env.PA_ROUTING_TIER, tier);
      assert.equal(Object.keys(env).length, 2);
      assert.match(env.PA_ROUTING_TIER, /^(quick_lookup|standard|deep_reasoning|rich_toolchain)$/, 'closed tier vocabulary, never turn text');
    }
    // It composes with the other optional keys rather than replacing them.
    const full = buildRoutingProvenanceEnv({
      decision: 'router', tier: 'rich_toolchain', confidence: 'low',
    });
    assert.deepEqual(full, {
      PA_ROUTING_DECISION: 'router',
      PA_ROUTING_TIER: 'rich_toolchain',
      PA_ROUTING_CONFIDENCE: 'low',
    });
  });

  it('T2: an absent tier omits PA_ROUTING_TIER entirely (never an empty string)', () => {
    const env = buildRoutingProvenanceEnv({ decision: 'floor' });
    assert.equal('PA_ROUTING_TIER' in env, false);
    assert.deepEqual(env, { PA_ROUTING_DECISION: 'floor' });
  });
});

// ---------------------------------------------------------------------------

// routing-brain-owns-dispatch WP-C (SPEC §0.5/§0.6, 2026-10-19): the closed
// resume-provenance vocabulary and its PA_ROUTING_RESUME emission. Same
// producer, same discipline as the decision words above.
describe('ROUTING_RESUME_WORDS — the closed resume vocabulary (§0.5, that exact order)', () => {
  it('is exactly the five pinned words, in the pinned order', () => {
    assert.deepEqual(ROUTING_RESUME_WORDS, [
      'router-resume',
      'router-fresh',
      'floor-resume',
      'floor-fresh',
      'premise-failed',
    ]);
  });

  it('is the declared type of RoutingResumeWord (compile-time contract, asserted structurally)', () => {
    const typed: RoutingResumeWord[] = [...ROUTING_RESUME_WORDS];
    assert.equal(typed.length, 5);
  });

  it('every word emits its exact PA_ROUTING_RESUME key (present ⇒ stamped)', () => {
    for (const resume of ROUTING_RESUME_WORDS) {
      const env = buildRoutingProvenanceEnv({ decision: 'router', resume });
      assert.equal(env.PA_ROUTING_RESUME, resume);
      assert.equal(Object.keys(env).length, 2, `resume=${resume} composes with the decision key`);
    }
  });

  it('an absent resume omits the key entirely — never an empty string (absent ⇒ no key)', () => {
    const env = buildRoutingProvenanceEnv({ decision: 'floor', placement: 'continued-here' });
    assert.equal('PA_ROUTING_RESUME' in env, false);
    assert.deepEqual(env, { PA_ROUTING_DECISION: 'floor', PA_ROUTING_PLACEMENT: 'continued-here' });
  });

  it('every resume word is a single token — no turn text can ride the key', () => {
    for (const resume of ROUTING_RESUME_WORDS) {
      assert.ok(!/\s/.test(resume), `${resume} carries whitespace`);
      assert.match(resume, /^[a-z-]+$/, 'enum words only');
    }
  });
});

// ---------------------------------------------------------------------------

describe('deriveResumeWord — the resume provenance truth table (§0.5/§0.6, single owner)', () => {
  const rows: Array<[string, { answer?: 'resume' | 'fresh'; attached: boolean }, RoutingResumeWord]> = [
    ['answer fresh -> router-fresh (regardless of attachment)', { answer: 'fresh', attached: false }, 'router-fresh'],
    ['answer fresh + attached still router-fresh (never upgraded)', { answer: 'fresh', attached: true }, 'router-fresh'],
    ['answer resume + attached -> router-resume', { answer: 'resume', attached: true }, 'router-resume'],
    ['answer resume + !attached -> premise-failed', { answer: 'resume', attached: false }, 'premise-failed'],
    ['no answer + attached -> floor-resume', { answer: undefined, attached: true }, 'floor-resume'],
    ['no answer + !attached -> floor-fresh', { answer: undefined, attached: false }, 'floor-fresh'],
  ];

  for (const [label, facts, expected] of rows) {
    it(label, () => {
      assert.equal(deriveResumeWord(facts), expected);
    });
  }

  it('an absent answer never yields a router-* word (those are brain-only)', () => {
    assert.equal(deriveResumeWord({ attached: true }), 'floor-resume');
    assert.equal(deriveResumeWord({ attached: false }), 'floor-fresh');
  });

  it('an INTENDED continuation whose session did not survive is premise-failed, not floor-fresh', () => {
    // The topic lane knows it was a continuation turn without asking the brain;
    // the card must not claim a deliberate fresh start when the session was gone.
    assert.equal(deriveResumeWord({ attached: false, intended: true }), 'premise-failed');
    assert.equal(deriveResumeWord({ attached: true, intended: true }), 'floor-resume', 'attached still wins: the conversation continued');
    assert.equal(deriveResumeWord({ attached: false, intended: false }), 'floor-fresh', 'a non-continuation turn is the honest fresh default');
    assert.equal(deriveResumeWord({ attached: false, intended: true, answer: 'fresh' }), 'router-fresh', 'a brain answer outranks the local intent');
  });

  it('every returned word is a member of ROUTING_RESUME_WORDS', () => {
    for (const attached of [true, false]) {
      for (const answer of ['fresh', 'resume', undefined] as const) {
        const w = deriveResumeWord({ answer, attached });
        assert.ok(
          (ROUTING_RESUME_WORDS as readonly string[]).includes(w),
          `deriveResumeWord({answer:${answer}, attached:${attached}}) returned ${w}, not in vocabulary`,
        );
      }
    }
  });
});

// ---------------------------------------------------------------------------

describe('deriveRoutingDecision — the truth table (first matching rule wins)', () => {
  const rows: Array<[string, { command: boolean; routed: boolean; applied: boolean; pinned?: boolean }, RoutingDecisionWord]> = [
    ['a command turn outranks everything, even a routed+applied turn', { command: true, routed: true, applied: true, pinned: true }, 'command'],
    ['a command turn with nothing else still derives command', { command: true, routed: false, applied: false }, 'command'],
    ['routed AND applied derives router', { command: false, routed: true, applied: true }, 'router'],
    ['routed but NOT applied (shadow surface) derives floor, never router', { command: false, routed: true, applied: false }, 'floor'],
    ['a pin on a non-routed turn derives rule', { command: false, routed: false, applied: false, pinned: true }, 'rule'],
    ['a pin LOST to a live router (routed+applied) derives router — the brain outranks the pin', { command: false, routed: true, applied: true, pinned: true }, 'router'],
    ['a SURVIVING pin on a routed-but-unapplied turn derives rule: the brain answered, the surface is dark, the pin served', { command: false, routed: true, applied: false, pinned: true }, 'rule'],
    ['nothing at all derives floor', { command: false, routed: false, applied: false }, 'floor'],
    ['pinned: false is exactly the absent case', { command: false, routed: false, applied: false, pinned: false }, 'floor'],
  ];

  for (const [label, facts, expected] of rows) {
    it(label, () => {
      assert.equal(deriveRoutingDecision(facts), expected);
    });
  }

  it('every word it can return is inside ROUTING_DECISION_WORDS (never the retired ladder)', () => {
    for (const [, facts] of rows) {
      assert.ok((ROUTING_DECISION_WORDS as readonly string[]).includes(deriveRoutingDecision(facts)));
    }
  });

  it('the returned word is always a member of the declared union', () => {
    const w: RoutingDecisionWord = deriveRoutingDecision({ command: false, routed: true, applied: true });
    assert.equal(w, 'router');
  });

  // Unified-routing-brain phase C (PHASE-C-SPEC §2.5 / §4.1 Edit 3): the
  // decision word is rung-AWARE. A rung-2 decision that rode a route line would
  // otherwise stamp `router` at the destination, and a rung-3 turn that carried
  // the floor as its chain would too — so the rung travels as a FACT and this
  // ONE function turns it into a word.
  it('DP1: the rung-aware truth table — command outranks all, rung 3 is floor, rung 2 is rung2, absent/1 is router', () => {
    const cases: Array<[{ command: boolean; routed: boolean; applied: boolean; pinned?: boolean; rung?: 1 | 2 | 3 }, RoutingDecisionWord]> = [
      [{ command: true, routed: true, applied: true, rung: 3 }, 'command'],
      [{ command: false, routed: true, applied: true, rung: 3 }, 'floor'],
      [{ command: false, routed: true, applied: true, rung: 2 }, 'rung2'],
      [{ command: false, routed: true, applied: false, rung: 2 }, 'floor'],
      [{ command: false, routed: true, applied: true }, 'router'],
      [{ command: false, routed: true, applied: true, rung: 1 }, 'router'],
      [{ command: false, routed: false, applied: false, pinned: true }, 'rule'],
      [{ command: false, routed: false, applied: false }, 'floor'],
    ];
    for (const [facts, expected] of cases) {
      assert.equal(deriveRoutingDecision(facts), expected, JSON.stringify(facts));
    }
    // KNOWN-BAD: before this change `rung` was not a parameter at all, so rows
    // 2 and 3 both returned 'router' — a rung-3 floor turn and a rung-2 judge
    // turn were indistinguishable from a rung-1 TypeSafe answer.
    assert.notEqual(deriveRoutingDecision({ command: false, routed: true, applied: true, rung: 3 }), 'router');
    assert.notEqual(deriveRoutingDecision({ command: false, routed: true, applied: true, rung: 2 }), 'router');
  });

  it('DP1b: every rung it can return stays inside ROUTING_DECISION_WORDS', () => {
    const facts: Array<{ command: boolean; routed: boolean; applied: boolean; pinned?: boolean; rung?: 1 | 2 | 3 }> = [
      { command: false, routed: true, applied: true, rung: 1 },
      { command: false, routed: true, applied: true, rung: 2 },
      { command: false, routed: true, applied: true, rung: 3 },
    ];
    for (const f of facts) {
      assert.ok((ROUTING_DECISION_WORDS as readonly string[]).includes(deriveRoutingDecision(f)), JSON.stringify(f));
    }
    // rung2 and floor were ALREADY in the closed vocabulary (phase A S16) — this
    // WP makes them reachable, it never widens the vocabulary.
    assert.ok((ROUTING_DECISION_WORDS as readonly string[]).includes('rung2'));
    assert.ok((ROUTING_DECISION_WORDS as readonly string[]).includes('floor'));
  });
});

describe('createFailoverHopTracker + hopReasonFor (2026-10-30)', () => {
  const start = (t: ReturnType<typeof createFailoverHopTracker>, worker: string): void =>
    t.onPhase({ phase: 'starting', worker });

  it('FT1: a fresh tracker produces nothing', () => {
    assert.deepEqual(createFailoverHopTracker().envFor('agy'), {});
  });

  it('FT2: hop 2 carries FAILOVERS=1 and HOP_FROM=<hop 1>', () => {
    const t = createFailoverHopTracker();
    start(t, 'agy');
    start(t, 'zclaude');
    assert.deepEqual(t.envFor('agy'), {});
    assert.deepEqual(t.envFor('zclaude'), { PA_ROUTING_FAILOVERS: '1', PA_ROUTING_HOP_FROM: 'agy' });
  });

  it('FT3: three hops; earlier hops stay frozen', () => {
    const t = createFailoverHopTracker();
    start(t, 'agy');
    start(t, 'zclaude');
    const hop2 = t.envFor('zclaude');
    start(t, 'claude');
    assert.deepEqual(t.envFor('zclaude'), hop2);
    assert.deepEqual(t.envFor('claude'), { PA_ROUTING_FAILOVERS: '2', PA_ROUTING_HOP_FROM: 'zclaude' });
  });

  it('FT4: non-starting phases, a repeat start and an empty name are ignored', () => {
    const t = createFailoverHopTracker();
    t.onPhase({ phase: 'worker-started', worker: 'agy' });
    t.onPhase({ phase: 'starting', worker: '' });
    start(t, 'agy');
    start(t, 'agy');
    start(t, 'zclaude');
    assert.deepEqual(t.envFor('zclaude'), { PA_ROUTING_FAILOVERS: '1', PA_ROUTING_HOP_FROM: 'agy' });
  });

  it('FT5: envFor returns a copy', () => {
    const t = createFailoverHopTracker();
    start(t, 'agy');
    start(t, 'zclaude');
    const a = t.envFor('zclaude');
    a.PA_ROUTING_FAILOVERS = '99';
    assert.equal(t.envFor('zclaude').PA_ROUTING_FAILOVERS, '1');
  });

  it('FT6: key shapes — FAILOVERS is a decimal >= 1, HOP_FROM a worker name', () => {
    const t = createFailoverHopTracker();
    start(t, 'a');
    start(t, 'b');
    start(t, 'c');
    for (const w of ['b', 'c']) {
      const e = t.envFor(w);
      assert.match(e.PA_ROUTING_FAILOVERS, /^[1-9][0-9]*$/);
      assert.match(e.PA_ROUTING_HOP_FROM, /^[A-Za-z0-9._-]+$/);
    }
  });

  it('FT7: a rate-limit switch before the next start yields HOP_REASON=limit', () => {
    const t = createFailoverHopTracker();
    start(t, 'agy');
    t.onWorkerSwitch({ from: 'agy', kind: 'rate-limit', classification: 'quota-daily' });
    start(t, 'zclaude');
    assert.deepEqual(t.envFor('zclaude'), {
      PA_ROUTING_FAILOVERS: '1',
      PA_ROUTING_HOP_FROM: 'agy',
      PA_ROUTING_HOP_REASON: 'limit',
    });
  });

  it('FT8: auth-error -> signin, account-exhausted -> credit, server-overload -> busy, every limit class -> limit', () => {
    const cases: Array<[string, string]> = [
      ['auth-error', 'signin'],
      ['account-exhausted', 'credit'],
      ['server-overload', 'busy'],
      ['quota-daily', 'limit'],
      ['quota-per-minute', 'limit'],
      ['quota-exhausted', 'limit'],
      ['usage-limit-session', 'limit'],
      ['free-tier-exhausted', 'limit'],
    ];
    for (const [classification, word] of cases) {
      assert.equal(hopReasonFor('rate-limit', classification), word, classification);
      const t = createFailoverHopTracker();
      start(t, 'agy');
      t.onWorkerSwitch({ from: 'agy', kind: 'rate-limit', classification });
      start(t, 'zclaude');
      assert.equal(t.envFor('zclaude').PA_ROUTING_HOP_REASON, word, classification);
    }
  });

  it('FT9: failure kind, unknown, a brand-new class and a missing classification all give NO reason', () => {
    const inputs: Array<{ kind: string; classification?: string }> = [
      { kind: 'failure', classification: 'quota-daily' },
      { kind: 'rate-limit', classification: 'unknown' },
      { kind: 'rate-limit', classification: 'brand-new-class' },
      { kind: 'rate-limit' },
      { kind: 'unavailable', classification: 'auth-error' },
      { kind: 'proactive-warning', classification: 'quota-daily' },
    ];
    for (const i of inputs) {
      assert.equal(hopReasonFor(i.kind, i.classification), undefined, JSON.stringify(i));
      const t = createFailoverHopTracker();
      start(t, 'agy');
      t.onWorkerSwitch({ from: 'agy', ...i });
      start(t, 'zclaude');
      assert.ok(!('PA_ROUTING_HOP_REASON' in t.envFor('zclaude')), JSON.stringify(i));
    }
  });

  it('FT10: a switch for a never-started worker attaches nothing to the next hop', () => {
    const t = createFailoverHopTracker();
    start(t, 'agy');
    t.onWorkerSwitch({ from: 'devin', kind: 'rate-limit', classification: 'quota-daily' });
    start(t, 'zclaude');
    assert.ok(!('PA_ROUTING_HOP_REASON' in t.envFor('zclaude')));
  });

  it('FT11: a later plain failure for the same from clears a stale reason', () => {
    const t = createFailoverHopTracker();
    start(t, 'agy');
    t.onWorkerSwitch({ from: 'agy', kind: 'rate-limit', classification: 'quota-daily' });
    t.onWorkerSwitch({ from: 'agy', kind: 'failure' });
    start(t, 'zclaude');
    assert.ok(!('PA_ROUTING_HOP_REASON' in t.envFor('zclaude')));
  });

  it('FT12: the reason vocabulary is the shared literal list (WP-2 pins the same list against python)', () => {
    assert.deepEqual([...HOP_REASON_WORDS], ['limit', 'signin', 'credit', 'busy']);
  });
});

// ---------------------------------------------------------------------------

// Operator model-select wave (2026-11-13, SPEC §1.3): the serving-hop honor
// word for an operator's model pick. Same producer, same discipline as the
// other closed vocabularies above.
describe('ROUTING_OPERATOR_SELECT_WORDS — the closed operator-select vocabulary', () => {
  it('is exactly the three pinned words, in the pinned order (unavailable added 2026-12-06 SPEC §2.5)', () => {
    assert.deepEqual(ROUTING_OPERATOR_SELECT_WORDS, ['operator', 'overridden', 'unavailable']);
  });

  it('every word is a single token — no turn text can ride the key', () => {
    for (const w of ROUTING_OPERATOR_SELECT_WORDS) {
      assert.ok(!/\s/.test(w), `${w} carries whitespace`);
      assert.match(w, /^[a-z]+$/, 'enum words only');
    }
  });

  it('MS1: operatorSelect stamps PA_ROUTING_OPERATOR_SELECT beside the tier key (present ⇒ stamped)', () => {
    for (const operatorSelect of ROUTING_OPERATOR_SELECT_WORDS) {
      const env = buildRoutingProvenanceEnv({ decision: 'router', operatorSelect });
      assert.equal(env.PA_ROUTING_OPERATOR_SELECT, operatorSelect);
      assert.equal(Object.keys(env).length, 2, `operatorSelect=${operatorSelect} composes with the decision key`);
    }
    // It composes with the other optional keys rather than replacing them.
    const full = buildRoutingProvenanceEnv({
      decision: 'router', tier: 'rich_toolchain', operatorSelect: 'overridden',
    });
    assert.deepEqual(full, {
      PA_ROUTING_DECISION: 'router',
      PA_ROUTING_TIER: 'rich_toolchain',
      PA_ROUTING_OPERATOR_SELECT: 'overridden',
    });
  });

  it('MS2: an absent operatorSelect omits the key entirely (never an empty string)', () => {
    const env = buildRoutingProvenanceEnv({ decision: 'floor', tier: 'standard' });
    assert.equal('PA_ROUTING_OPERATOR_SELECT' in env, false);
    assert.deepEqual(env, { PA_ROUTING_DECISION: 'floor', PA_ROUTING_TIER: 'standard' });
  });
});

// ---------------------------------------------------------------------------

describe('operatorSelectEnv — the per-hop serving-hop word (SPEC §1.3, all-or-nothing)', () => {
  it('MS3: an absent pick => {} (no key at all, Auto is silent)', () => {
    assert.deepEqual(operatorSelectEnv(undefined, { worker: 'claude', model: 'claude-opus-4-5', effort: 'high' }), {});
  });

  it('MS4: every constrained level honored stamps operator', () => {
    assert.deepEqual(
      operatorSelectEnv(
        { cli: 'claude', model: 'claude-opus-4-5', effort: 'high' },
        { worker: 'claude', model: 'claude-opus-4-5', effort: 'high' },
      ),
      { PA_ROUTING_OPERATOR_SELECT: 'operator' },
    );
    // A cli-only pick honors on the worker alone.
    assert.deepEqual(
      operatorSelectEnv({ cli: 'codex' }, { worker: 'codex', model: 'gpt-5.1', effort: 'medium' }),
      { PA_ROUTING_OPERATOR_SELECT: 'operator' },
    );
  });

  it('MS5: each SINGLE-level miss => overridden (all-or-nothing, closed vocabulary)', () => {
    const pick = { cli: 'claude', model: 'claude-opus-4-5', effort: 'high' };
    // worker miss (the chain served a different worker — the model/effort by
    // that name elsewhere does not rescue it)
    assert.deepEqual(
      operatorSelectEnv(pick, { worker: 'codex', model: 'claude-opus-4-5', effort: 'high' }),
      { PA_ROUTING_OPERATOR_SELECT: 'overridden' },
    );
    // model miss (cli honored, model drifted — the provenance honesty case)
    assert.deepEqual(
      operatorSelectEnv(pick, { worker: 'claude', model: 'claude-sonnet-4-5', effort: 'high' }),
      { PA_ROUTING_OPERATOR_SELECT: 'overridden' },
    );
    // effort miss (worker + model honored, effort drifted)
    assert.deepEqual(
      operatorSelectEnv(pick, { worker: 'claude', model: 'claude-opus-4-5', effort: 'medium' }),
      { PA_ROUTING_OPERATOR_SELECT: 'overridden' },
    );
    // a constrained level absent from the actual is a miss, never an honor
    assert.deepEqual(
      operatorSelectEnv(pick, { worker: 'claude', model: 'claude-opus-4-5' }),
      { PA_ROUTING_OPERATOR_SELECT: 'overridden' },
    );
  });

  it('MS6: a SUFFIX worker honors effort via splitSuffixEffort(actualModel).effort', () => {
    // agy encodes effort in the model id: the RESOLVED pick carries the
    // SUFFIXED model (Ruling 7 — the honored comparison is against the
    // resolved id). The suffix arm confirms the actual id really encodes the
    // picked effort word.
    assert.deepEqual(
      operatorSelectEnv(
        { cli: 'agy', model: 'gemini-3-pro-high', effort: 'high' },
        { worker: 'agy', model: 'gemini-3-pro-high' },
      ),
      { PA_ROUTING_OPERATOR_SELECT: 'operator' },
    );
    // A different actual id cannot honor — model level misses first.
    assert.deepEqual(
      operatorSelectEnv(
        { cli: 'agy', model: 'gemini-3-pro-max', effort: 'max' },
        { worker: 'agy', model: 'gemini-3-pro-high' },
      ),
      { PA_ROUTING_OPERATOR_SELECT: 'overridden' },
    );
    // A pick whose model never got the suffix (e.g. a hand-built resolved
    // value) cannot honor a suffixed actual — all-or-nothing.
    assert.deepEqual(
      operatorSelectEnv(
        { cli: 'agy', model: 'gemini-3-pro', effort: 'high' },
        { worker: 'agy', model: 'gemini-3-pro-high' },
      ),
      { PA_ROUTING_OPERATOR_SELECT: 'overridden' },
    );
    // A model whose id carries no effort suffix cannot honor an effort pick.
    assert.deepEqual(
      operatorSelectEnv(
        { cli: 'agy', model: 'gemini-3-pro-max', effort: 'max' },
        { worker: 'agy', model: 'gemini-3-flash' },
      ),
      { PA_ROUTING_OPERATOR_SELECT: 'overridden' },
    );
    // An actual model that is undefined cannot honor either.
    assert.deepEqual(
      operatorSelectEnv(
        { cli: 'agy', model: 'gemini-3-pro-max', effort: 'max' },
        { worker: 'agy' },
      ),
      { PA_ROUTING_OPERATOR_SELECT: 'overridden' },
    );
  });

  it('MS7: the key it stamps is the closed-vocabulary word, never free text', () => {
    const word = operatorSelectEnv(
      { cli: 'claude', model: 'claude-opus-4-5', effort: 'high' },
      { worker: 'claude', model: 'claude-opus-4-5', effort: 'high' },
    ).PA_ROUTING_OPERATOR_SELECT;
    assert.ok((ROUTING_OPERATOR_SELECT_WORDS as readonly string[]).includes(word));
    // And a missing actual model with a model pin is overridden, not undefined.
    const miss = operatorSelectEnv(
      { cli: 'claude', model: 'claude-opus-4-5' },
      { worker: 'claude' },
    );
    assert.deepEqual(miss, { PA_ROUTING_OPERATOR_SELECT: 'overridden' });
  });

  it('MS8: a parseable pick that did NOT resolve stamps unavailable (2026-12-06 SPEC §2.5 — the honest why-not)', () => {
    // pick (resolved) undefined + picked (the RAW governing envelope) defined
    // => the pick existed but could not resolve (ban, bench, prefs-disabled,
    // catalog-less model — the qwen4 evidence class).
    assert.deepEqual(
      operatorSelectEnv(
        undefined,
        { worker: 'claude', model: 'claude-opus-4-5', effort: 'high' },
        { cli: 'qwen4', model: 'glm-x' },
      ),
      { PA_ROUTING_OPERATOR_SELECT: 'unavailable' },
    );
    // A bare cli pick that failed resolution stamps too — any parseable
    // envelope counts.
    assert.deepEqual(
      operatorSelectEnv(undefined, { worker: 'devin' }, { cli: 'zclaude' }),
      { PA_ROUTING_OPERATOR_SELECT: 'unavailable' },
    );
  });

  it('MS8b: a DEFAULT-FILLED model is not a pin — the worker pick honors even when the served model differs (§2.6)', () => {
    // The filled default (modelSource set) is provenance, never a constraint:
    // comparing it would stamp `overridden` on a bare worker pick — the
    // incident's stamp lie.
    assert.deepEqual(
      operatorSelectEnv(
        { cli: 'claude', model: 'claude-opus-4-5', modelSource: 'worker-default' },
        { worker: 'claude', model: 'brain-chose-this' },
      ),
      { PA_ROUTING_OPERATOR_SELECT: 'operator' },
    );
    // The SAME pick without the word (a hand-built resolved value that names
    // a model) still pins — all-or-nothing unchanged.
    assert.deepEqual(
      operatorSelectEnv(
        { cli: 'claude', model: 'claude-opus-4-5' },
        { worker: 'claude', model: 'brain-chose-this' },
      ),
      { PA_ROUTING_OPERATOR_SELECT: 'overridden' },
    );
  });

  it('MS9: both absent stays silent; a RESOLVED pick ignores the raw envelope (byte-compatible)', () => {
    // No resolved pick and no raw envelope => today's silence exactly.
    assert.deepEqual(
      operatorSelectEnv(undefined, { worker: 'claude', model: 'm' }, undefined),
      {},
    );
    // And the two-arg call shape is untouched (the WP2 executor may keep
    // passing only two args until it lands the governing envelope).
    assert.deepEqual(
      operatorSelectEnv({ cli: 'codex' }, { worker: 'codex', model: 'gpt-5.1' }),
      { PA_ROUTING_OPERATOR_SELECT: 'operator' },
    );
    // When a pick RESOLVED, the third arg changes nothing — honored is honored.
    assert.deepEqual(
      operatorSelectEnv(
        { cli: 'claude', model: 'claude-opus-4-5' },
        { worker: 'claude', model: 'claude-opus-4-5' },
        { cli: 'claude', model: 'claude-opus-4-5' },
      ),
      { PA_ROUTING_OPERATOR_SELECT: 'operator' },
    );
    // ...and overridden is overridden.
    assert.deepEqual(
      operatorSelectEnv(
        { cli: 'claude', model: 'claude-opus-4-5' },
        { worker: 'devin', model: 'claude-opus-4-5' },
        { cli: 'claude', model: 'claude-opus-4-5' },
      ),
      { PA_ROUTING_OPERATOR_SELECT: 'overridden' },
    );
  });
});

// ---------------------------------------------------------------------------

describe('ROUTING_MODEL_SOURCE_WORDS + modelSourceEnv — the bare-pick provenance word (2026-12-06 §2.6)', () => {
  it('is exactly the two pinned words, in the pinned order', () => {
    assert.deepEqual(ROUTING_MODEL_SOURCE_WORDS, ['prefs-row', 'worker-default']);
    for (const w of ROUTING_MODEL_SOURCE_WORDS) {
      assert.match(w, /^[a-z-]+$/, 'enum words only, single token');
    }
  });

  it('modelSourceEnv: a word stamps PA_ROUTING_MODEL_SOURCE; absent stays silent', () => {
    assert.deepEqual(modelSourceEnv('prefs-row'), { PA_ROUTING_MODEL_SOURCE: 'prefs-row' });
    assert.deepEqual(modelSourceEnv('worker-default'), { PA_ROUTING_MODEL_SOURCE: 'worker-default' });
    assert.deepEqual(modelSourceEnv(undefined), {}, 'a named pick has no model source to stamp');
    assert.deepEqual(modelSourceEnv(), {});
  });

  it('the word round-trips through the vocabulary (never an out-of-vocabulary value)', () => {
    for (const w of ROUTING_MODEL_SOURCE_WORDS) {
      const env = modelSourceEnv(w);
      assert.ok((ROUTING_MODEL_SOURCE_WORDS as readonly string[]).includes(env.PA_ROUTING_MODEL_SOURCE));
      assert.equal(Object.keys(env).length, 1, 'the key rides alone');
    }
  });
});
