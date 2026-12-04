// WP-RP10 — compiled artifact, whitelist and assertions
// (plans/2026-09-30-routing-policy-as-prose-SPEC.md §2.4, §2.5, §4.13).
//
// Two modules under test, both new: `policy/artifact.ts` (the compiled artifact,
// the target whitelist, the reject codes and the targets hash) and
// `policy/assert.ts` (the assertion schema, the per-decision evaluator and the
// built-in A0b legacy-peak check).
//
// CAN-FAIL WITNESSES (global rule 2026-09-09): every assertion kind has ONE
// decision view that MUST violate and one that must not (AW1-AW8), so no check
// below can pass vacuously. AW7/AW8 cover the built-in A0b and the fail-open
// reason exclusion.
//
// §12 R3-03 binds this file: RP10 owns EIGHT of §2.4's nine reject codes. The
// ninth, `value`, is the CALLER's after the splice + parse (a proposed config
// that parses with a dropped field), so it is deliberately NOT asserted here —
// `V0b` pins that this validator does NOT reject a structurally-fine value it
// cannot judge; WP-RP14's `prepareProposal` owns the real proof.
//
// Fixture ids follow §1 (workers wa/wb/wc/wd, models ma/mb); every fixture time
// is a literal, never `Date.now()` inside an assertion.

import { describe, it, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { parseConfigText } from '../src/config.js';
import type { PaConfig } from '../src/types.js';
import {
  WHITELIST,
  EXCLUDED_PREFIXES,
  validateCompileOutput,
  opClass,
  isTapRequired,
  targetsObject,
  targetsHash,
  type CompileOutput,
  type DeltaOp,
} from '../src/lib/model-router/policy/artifact.js';
import {
  ASSERTION_KINDS,
  EFFORT_RANK,
  inWindow,
  validateAssertion,
  evaluateAssertion,
  checkLegacyPeak,
  type Assertion,
  type DecisionView,
} from '../src/lib/model-router/policy/assert.js';

// 2026-01-07 is a Wednesday; 07:00Z is inside the default peak window (Mon-Fri
// 06:00-10:00 UTC), the same instant §2.6's grid uses.
const WED_0700 = new Date('2026-01-07T07:00:00Z');
const SAT_0700 = new Date('2026-01-10T07:00:00Z');

const BASE_YAML = `# fixture config for WP-RP10 — synthetic worker names only
model_router:
  table:
    - { worker: wa, model: ma, max_tier: quick_lookup, max_score: 2 }
    - { worker: wb, model: mb, max_tier: standard, max_score: 4 }
    - { worker: wc, max_tier: rich_toolchain, max_score: 5 }
  zai_workers: [wa]
  effort_projection:
    wa: { tunable: effort, map: { 1: low, 3: medium, 5: high } }
  scoring:
    weights: { fit: 0.25, p: 0.35, headroom: 0.15, rank: 0.25 }
    min_headroom: 0.1
cost_tier:
  peak_window_utc: { days: [1, 2, 3, 4, 5], start_hour: 6, end_hour: 10 }
workers:
  - name: wa
    command: echo
    args: []
    check: "true"
    rate_limit_patterns: []
    priority: 1
    manual_only: false
  - name: wb
    command: echo
    args: []
    check: "true"
    rate_limit_patterns: []
    priority: 2
  - name: wc
    command: echo
    args: []
    check: "true"
    rate_limit_patterns: []
    priority: 3
  - name: wd
    command: echo
    args: []
    check: "true"
    rate_limit_patterns: []
    priority: 4
`;

/** The worker block every fixture needs — `parseConfigText` requires a `workers`
 *  array, so a fixture that exercises model_router/cost_tier alone still carries it. */
const FIXTURE_WORKERS = `
workers:
  - name: wa
    command: echo
    args: []
    check: "true"
    rate_limit_patterns: []
    priority: 1
    manual_only: false
  - name: wb
    command: echo
    args: []
    check: "true"
    rate_limit_patterns: []
    priority: 2
  - name: wc
    command: echo
    args: []
    check: "true"
    rate_limit_patterns: []
    priority: 3
  - name: wd
    command: echo
    args: []
    check: "true"
    rate_limit_patterns: []
    priority: 4
`;

let tempHome = '';

beforeEach(() => {
  // Nothing here reads or writes live state; the temp home makes that explicit
  // and keeps any incidental paHome() resolution off the real ~/.pa.
  tempHome = mkdtempSync(join(tmpdir(), 'model-router-policy-assert-'));
  process.env.PA_HOME = tempHome;
});

afterEach(() => {
  try { rmSync(tempHome, { recursive: true, force: true }); } catch { /* scratch */ }
  delete process.env.PA_HOME;
});

function baseConfig(yaml: string = BASE_YAML): PaConfig {
  const text = /^workers:/m.test(yaml) ? yaml : `${yaml}\n${FIXTURE_WORKERS}`;
  return parseConfigText(text, 'X:/fixture/config.yaml');
}

/** A minimal, VALID CompileOutput; each reject case overrides one member. */
function compileOutput(over: Partial<CompileOutput> = {}): CompileOutput {
  return {
    understanding: ['never use wb outside a pinned ask'],
    delta: { set: [{ path: 'cost_tier.rules', value: [{ workers: ['wb'], window: { days: [1, 2, 3, 4, 5], start_hour: 6, end_hour: 10 }, action: 'ban' }] }], remove: [] },
    assertions: [{ id: 'nd-wb-peak', kind: 'never-dispatch', params: { worker: 'wb', when: { days: [1, 2, 3, 4, 5], start_hour: 6, end_hour: 10 } }, text: 'wb is never used in the morning', strength: 'hard' }],
    unexpressible: [],
    dropsLegacyPeak: null,
    ...over,
  };
}

function decision(over: Partial<DecisionView> = {}): DecisionView {
  return {
    at: WED_0700,
    tier: 'standard',
    score: 3,
    chain: ['wa', 'wb'],
    chosen: { worker: 'wa' },
    reason: 'table-rank',
    sticky: false,
    demoted: new Set<string>(),
    headroom: { wa: 0.5, wb: 0.5 },
    ...over,
  };
}

function assertion(over: Partial<Assertion> = {}): Assertion {
  return { id: 'a1', kind: 'never-dispatch', params: { worker: 'wb', when: 'always' }, text: 'wb is never used', strength: 'hard', ...over };
}

const WEEKDAYS_6_10 = { days: [1, 2, 3, 4, 5], start_hour: 6, end_hour: 10 };

// ---------------------------------------------------------------------------
// AW1-AW6: one violating and one passing decision view per assertion kind.
// ---------------------------------------------------------------------------

describe('AW1-AW6: every assertion kind violates on one view and not on another', () => {
  it('AW1 never-dispatch: wb in the chain violates; a chain without wb does not', () => {
    const a = assertion({ kind: 'never-dispatch', params: { worker: 'wb', when: 'always' } });
    assert.deepEqual(evaluateAssertion(a, decision({ chain: ['wa', 'wb'], chosen: { worker: 'wa' } })), { violated: true, evaluated: true });
    assert.deepEqual(evaluateAssertion(a, decision({ chain: ['wa'], chosen: { worker: 'wa' } })), { violated: false, evaluated: true });
  });

  it('AW1b never-dispatch: naming the CHOSEN worker violates even when the chain is clean', () => {
    const a = assertion({ kind: 'never-dispatch', params: { worker: 'wb', when: 'always' } });
    assert.equal(evaluateAssertion(a, decision({ chain: ['wa'], chosen: { worker: 'wb' } })).violated, true);
  });

  it('AW2 try-last: wb ahead of a non-demoted wa violates; the same view with wa demoted does not', () => {
    const a = assertion({ kind: 'try-last', params: { worker: 'wb', when: WEEKDAYS_6_10 } });
    const view = (demoted: string[]) => decision({ chain: ['wb', 'wa'], chosen: { worker: 'wa' }, demoted: new Set(demoted) });
    assert.deepEqual(evaluateAssertion(a, view([])), { violated: true, evaluated: true });
    assert.deepEqual(evaluateAssertion(a, view(['wa'])), { violated: false, evaluated: true });
  });

  it('AW2b try-last: outside the window it is out of scope, never evaluated', () => {
    const a = assertion({ kind: 'try-last', params: { worker: 'wb', when: WEEKDAYS_6_10 } });
    assert.deepEqual(evaluateAssertion(a, decision({ at: SAT_0700, chain: ['wb', 'wa'] })), { violated: false, evaluated: false });
  });

  it('AW3 serve-with: a standard 1-3 need served by wb violates; served by wa does not', () => {
    const a = assertion({ kind: 'serve-with', params: { tier: 'standard', score_min: 1, score_max: 3, workers: ['wa'] } });
    const view = (chosen: string) => decision({ tier: 'standard', score: 2, chosen: { worker: chosen } });
    assert.deepEqual(evaluateAssertion(a, view('wb')), { violated: true, evaluated: true });
    assert.deepEqual(evaluateAssertion(a, view('wa')), { violated: false, evaluated: true });
  });

  it('AW3b serve-with: outside the tier/score range it is out of scope', () => {
    const a = assertion({ kind: 'serve-with', params: { tier: 'standard', score_min: 1, score_max: 3, workers: ['wa'] } });
    assert.deepEqual(evaluateAssertion(a, decision({ tier: 'quick_lookup', score: 2, chosen: { worker: 'wb' } })), { violated: false, evaluated: false });
    assert.deepEqual(evaluateAssertion(a, decision({ tier: 'standard', score: 4, chosen: { worker: 'wb' } })), { violated: false, evaluated: false });
  });

  it('AW4 effort-cap: wa chosen at high violates a medium cap; low does not', () => {
    const a = assertion({ kind: 'effort-cap', params: { worker: 'wa', max_effort: 'medium' } });
    assert.deepEqual(evaluateAssertion(a, decision({ chosen: { worker: 'wa', effort: 'high' } })), { violated: true, evaluated: true });
    assert.deepEqual(evaluateAssertion(a, decision({ chosen: { worker: 'wa', effort: 'low' } })), { violated: false, evaluated: true });
  });

  it('AW4b effort-cap: EFFORT_RANK is the pinned ladder minimal<low<medium<high<xhigh<max', () => {
    assert.deepEqual(EFFORT_RANK, { minimal: 1, low: 2, medium: 3, high: 4, xhigh: 5, max: 6 });
    const a = assertion({ kind: 'effort-cap', params: { worker: 'wa', max_effort: 'high' } });
    assert.equal(evaluateAssertion(a, decision({ chosen: { worker: 'wa', effort: 'max' } })).violated, true);
    assert.equal(evaluateAssertion(a, decision({ chosen: { worker: 'wa', effort: 'xhigh' } })).violated, true);
    assert.equal(evaluateAssertion(a, decision({ chosen: { worker: 'wa', effort: 'high' } })).violated, false);
    // an effort name off the ladder cannot be proven above the cap — it never violates
    assert.equal(evaluateAssertion(a, decision({ chosen: { worker: 'wa', effort: 'turbo' } })).violated, false);
  });

  it('AW5 min-headroom: wa chosen with headroom 0.1 under a 0.2 floor violates; 0.3 does not', () => {
    const a = assertion({ kind: 'min-headroom', params: { worker: 'wa', floor: 0.2 } });
    assert.deepEqual(evaluateAssertion(a, decision({ chosen: { worker: 'wa' }, headroom: { wa: 0.1, wb: 0.9 } })), { violated: true, evaluated: true });
    assert.deepEqual(evaluateAssertion(a, decision({ chosen: { worker: 'wa' }, headroom: { wa: 0.3, wb: 0.9 } })), { violated: false, evaluated: true });
  });

  it('AW5b min-headroom: every alternative demoted, or headroom unknown, is not a violation', () => {
    const a = assertion({ kind: 'min-headroom', params: { worker: 'wa', floor: 0.2 } });
    // wa was demoted by the headroom stage AND wb was too — no healthy alternative existed
    const allDemoted = decision({ chosen: { worker: 'wa' }, headroom: { wa: 0.1, wb: 0.9 }, demoted: new Set(['wa', 'wb']) });
    assert.deepEqual(evaluateAssertion(a, allDemoted), { violated: false, evaluated: true });
    const unknown = decision({ chosen: { worker: 'wa' }, headroom: { wa: 'unknown', wb: 0.9 } });
    assert.deepEqual(evaluateAssertion(a, unknown), { violated: false, evaluated: true });
  });

  it('AW6 prefer: on a fresh resolve wb ranked after wa violates; a sticky resolve is not evaluated', () => {
    const a = assertion({ kind: 'prefer', params: { worker: 'wb', over: 'wa' }, text: 'prefer wb', strength: 'soft' });
    assert.deepEqual(evaluateAssertion(a, decision({ chain: ['wa', 'wb'], chosen: { worker: 'wb' } })), { violated: true, evaluated: true });
    assert.deepEqual(evaluateAssertion(a, decision({ chain: ['wa', 'wb'], chosen: { worker: 'wb' }, reason: 'sticky-keep', sticky: true })), { violated: false, evaluated: false });
  });

  it('AW6b prefer: either worker demoted, or a tier the need is not in, is out of scope', () => {
    const a = assertion({ kind: 'prefer', params: { worker: 'wb', over: 'wa' }, text: 'prefer wb', strength: 'soft' });
    assert.equal(evaluateAssertion(a, decision({ chain: ['wa', 'wb'], demoted: new Set(['wb']) })).evaluated, false);
    assert.equal(evaluateAssertion(a, decision({ chain: ['wa', 'wb'], demoted: new Set(['wa']) })).evaluated, false);
    const tiered = assertion({ kind: 'prefer', params: { worker: 'wb', over: 'wa', tiers: ['quick_lookup'] }, text: 'prefer wb', strength: 'soft' });
    assert.equal(evaluateAssertion(tiered, decision({ tier: 'standard', chain: ['wa', 'wb'] })).evaluated, false);
    assert.equal(evaluateAssertion(tiered, decision({ tier: 'quick_lookup', chain: ['wa', 'wb'] })).violated, true);
  });
});

describe('AW8: a rung2 / fail-open reason is counted, never evaluated', () => {
  it('AW8 a chain that would violate on table-rank is not evaluated on rung2:table-rank', () => {
    const a = assertion({ kind: 'never-dispatch', params: { worker: 'wb', when: 'always' } });
    const rung2 = decision({ chain: ['wa', 'wb'], chosen: { worker: 'wa' }, reason: 'rung2:table-rank' });
    assert.deepEqual(evaluateAssertion(a, rung2), { violated: false, evaluated: false });
  });

  it('AW8b every fail-open reason is excluded, and the fail-open table-rank control still violates', () => {
    const a = assertion({ kind: 'never-dispatch', params: { worker: 'wb', when: 'always' } });
    for (const reason of ['no-table', 'classify-failed', 'nothing-available', 'error', 'fallback-empty', 'fallback-spawn:judge-timeout', 'floor', 'rung2:sticky-keep']) {
      assert.deepEqual(evaluateAssertion(a, decision({ reason, chain: ['wa', 'wb'] })), { violated: false, evaluated: false }, `reason ${reason}`);
    }
    assert.equal(evaluateAssertion(a, decision({ reason: 'table-rank', chain: ['wa', 'wb'] })).violated, true);
  });
});

describe('AW7 (A0b): the legacy z.ai peak demote may not be dropped silently', () => {
  const PROPOSED_LEGACY_YAML = `model_router:
  zai_workers: [wa]
cost_tier:
  rules:
    - workers: [wa]
      window: { days: [1, 2, 3, 4, 5], start_hour: 6, end_hour: 10 }
      action: demote
`;
  const PROPOSED_BAN_OTHER_YAML = `model_router:
  zai_workers: [wa]
cost_tier:
  rules:
    - workers: [wd]
      window: { days: [0, 1, 2, 3, 4, 5, 6], start_hour: 0, end_hour: 24 }
      action: ban
`;

  it('AW7 a proposed ban on another worker with no quote is legacy-peak-dropped', () => {
    assert.equal(checkLegacyPeak(baseConfig(), baseConfig(PROPOSED_BAN_OTHER_YAML), 'never use wd', null), 'legacy-peak-dropped');
  });

  it('AW7a carrying the legacy demote forward is ok', () => {
    assert.equal(checkLegacyPeak(baseConfig(), baseConfig(PROPOSED_LEGACY_YAML), 'never use wb', null), 'ok');
  });

  it('AW7b the same drop WITH a verbatim quote in the policy text is ok (RP-C16)', () => {
    const text = 'from now on stop treating peak hours specially';
    assert.equal(checkLegacyPeak(baseConfig(), baseConfig(PROPOSED_BAN_OTHER_YAML), text, { quote: 'stop treating peak hours specially' }), 'ok');
  });

  it('AW7c a config that already carries rules is not subject to A0b', () => {
    const currentWithRules = `model_router:
  zai_workers: [wa]
cost_tier:
  rules:
    - workers: [wa]
      window: { days: [1, 2, 3, 4, 5], start_hour: 6, end_hour: 10 }
      action: demote
`;
    assert.equal(checkLegacyPeak(baseConfig(currentWithRules), baseConfig(PROPOSED_BAN_OTHER_YAML), 'never use wd', null), 'ok');
  });
});

describe('inWindow: UTC rule-window semantics, always-open included', () => {
  it("'always' is true at any instant; a window is day + half-open hours", () => {
    assert.equal(inWindow('always', WED_0700), true);
    assert.equal(inWindow('always', SAT_0700), true);
    assert.equal(inWindow(WEEKDAYS_6_10, WED_0700), true);
    assert.equal(inWindow(WEEKDAYS_6_10, new Date('2026-01-07T05:59:00Z')), false);
    assert.equal(inWindow(WEEKDAYS_6_10, new Date('2026-01-07T10:00:00Z')), false);
    assert.equal(inWindow(WEEKDAYS_6_10, SAT_0700), false);
  });

  it('the always-open rule shape {days 0-6, 0-24} is true at every hour', () => {
    const always = { days: [0, 1, 2, 3, 4, 5, 6], start_hour: 0, end_hour: 24 };
    assert.equal(inWindow(always, WED_0700), true);
    assert.equal(inWindow(always, new Date('2026-01-07T23:59:00Z')), true);
    assert.equal(inWindow(always, new Date('2026-01-08T00:00:00Z')), true);
  });

  it('an absent window means always; a malformed window fails closed', () => {
    assert.equal(inWindow(undefined, WED_0700), true);
    assert.equal(inWindow({ days: [9], start_hour: 6, end_hour: 10 } as never, WED_0700), false);
    assert.equal(inWindow({ days: [3], start_hour: 10, end_hour: 6 } as never, WED_0700), false);
  });
});

describe('validateAssertion: §2.5 schema', () => {
  it('accepts one well-formed assertion of every kind', () => {
    const cases: Array<Partial<Assertion>> = [
      { kind: 'never-dispatch', params: { worker: 'wb', when: 'always' } },
      { kind: 'try-last', params: { worker: 'wb', when: WEEKDAYS_6_10 } },
      { kind: 'serve-with', params: { tier: 'standard', score_min: 1, score_max: 3, workers: ['wa'] } },
      { kind: 'effort-cap', params: { worker: 'wa', max_effort: 'medium' } },
      { kind: 'min-headroom', params: { worker: 'wa', floor: 0.2 } },
      { kind: 'prefer', params: { worker: 'wb', over: 'wa' }, strength: 'soft' },
    ];
    assert.equal(cases.length, ASSERTION_KINDS.length);
    for (const c of cases) {
      const got = validateAssertion(assertion(c));
      assert.equal(got.ok, true, `expected ${c.kind} to validate`);
    }
  });

  it('rejects an unknown kind, a bad param and a non-positive-length text', () => {
    assert.equal(validateAssertion(assertion({ kind: 'nope' as never })).ok, false);
    assert.equal(validateAssertion(assertion({ kind: 'effort-cap', params: { worker: 'wa' } })).ok, false);
    assert.equal(validateAssertion(assertion({ kind: 'min-headroom', params: { worker: 'wa', floor: 2 } })).ok, false);
    assert.equal(validateAssertion(assertion({ kind: 'serve-with', params: { tier: 'standard', score_min: 1, score_max: 3, workers: [] } })).ok, false);
    assert.equal(validateAssertion(assertion({ text: '' })).ok, false);
    assert.equal(validateAssertion(assertion({ id: 'Not An Id' })).ok, false);
    // a malformed window is rejected by the schema and never read as a time
    assert.equal(validateAssertion(assertion({ params: { worker: 'wb', when: { days: 'all', start_hour: 6, end_hour: 10 } } })).ok, false);
  });
});

// ---------------------------------------------------------------------------
// validateCompileOutput: the eight reject codes RP10 owns (R3-03).
// ---------------------------------------------------------------------------

function validate(out: CompileOutput, over: { policyText?: string; current?: PaConfig } = {}) {
  return validateCompileOutput(JSON.stringify(out), {
    policyText: over.policyText ?? 'never use wb in the morning',
    current: over.current ?? baseConfig(),
  });
}

describe('validateCompileOutput: the reject codes this WP owns', () => {
  it('V0a accepts a well-formed output', () => {
    const got = validate(compileOutput());
    assert.equal(got.ok, true);
    assert.equal(got.ok && got.out.delta.set.length, 1);
  });

  it("V0b the `value` code is NOT owned here — a structurally fine value it cannot judge passes", () => {
    const out = compileOutput({ delta: { set: [{ path: 'model_router.table', value: [{ worker: 'wa', max_tier: 'nonsense', max_score: 99 }] }], remove: [] } });
    assert.equal(validate(out).ok, true);
  });

  it("V1 rejects `json`", () => {
    for (const raw of ['not json at all', '[]', '"a string"', 'null']) {
      const got = validateCompileOutput(raw, { policyText: 'x', current: baseConfig() });
      assert.equal(got.ok, false);
      assert.equal(!got.ok && got.code, 'json', `raw ${raw}`);
    }
  });

  it("V2 rejects `shape`", () => {
    const bad: CompileOutput[] = [
      compileOutput({ understanding: [] }),
      compileOutput({ understanding: ['x'.repeat(201)] }),
      compileOutput({ understanding: ['ok', 7 as never] }),
      compileOutput({ assertions: new Array(41).fill(assertion()) as never }),
      compileOutput({ unexpressible: [{ text: 'x', reason: 'because' as never }] }),
      compileOutput({ unexpressible: [{ text: 'x'.repeat(301), reason: 'other' }] }),
      compileOutput({ dropsLegacyPeak: { quote: 'short' } }),
      compileOutput({ dropsLegacyPeak: { quote: 42 as never } }),
      compileOutput({ delta: { set: {} as never, remove: [] } }),
      compileOutput({ delta: { set: [], remove: {} as never } }),
    ];
    for (const out of bad) {
      const got = validate(out);
      assert.equal(got.ok, false, `expected reject for ${JSON.stringify(out).slice(0, 90)}`);
      assert.equal(!got.ok && got.code, 'shape');
    }
  });

  it("V3 rejects `path` for a non-whitelisted path", () => {
    const out = compileOutput({ delta: { set: [{ path: 'model_router.state_max_chars', value: 3000 }], remove: [] } });
    const got = validate(out);
    assert.equal(!got.ok && got.code, 'path');
  });

  it("V3b rejects `path` for the EXCLUDED key model_router.surfaces", () => {
    const out = compileOutput({ delta: { set: [{ path: 'model_router.surfaces', value: { dispatch: 'live' } }], remove: [] } });
    const got = validate(out);
    assert.equal(!got.ok && got.code, 'path');
  });

  it("V3c every §2.4 excluded key is rejected with `path`, and every whitelisted path is accepted", () => {
    for (const path of EXCLUDED_PREFIXES) {
      const got = validate(compileOutput({ delta: { set: [{ path, value: 1 }], remove: [] } }));
      assert.equal(!got.ok && got.code, 'path', `excluded ${path}`);
    }
    for (const entry of WHITELIST) {
      const sample = samplePath(entry.re.source);
      const got = validate(compileOutput({ delta: { set: [{ path: sample, value: 1 }], remove: [] } }));
      assert.equal(got.ok, true, `whitelisted ${sample} rejected: ${got.ok ? '' : got.code + ' ' + got.detail}`);
    }
  });

  it('V3d a workers path naming a field other than manual_only/priority is rejected', () => {
    for (const path of ['workers.wa.model', 'workers.wa.secret_allowlist', 'workers.wa.output_format']) {
      const got = validate(compileOutput({ delta: { set: [{ path, value: 'x' }], remove: [] } }));
      assert.equal(!got.ok && got.code, 'path', path);
    }
  });

  it("V4 rejects `remove-not-allowed`", () => {
    const got = validate(compileOutput({ delta: { set: [], remove: ['model_router.table'] } }));
    assert.equal(!got.ok && got.code, 'remove-not-allowed');
    // the removable set is accepted
    const ok = validate(compileOutput({ delta: { set: [], remove: ['model_router.effort_projection.wa'] } }));
    assert.equal(ok.ok, true, ok.ok ? '' : ok.code);
  });

  it("V5 rejects `unknown-worker`", () => {
    const pathCase = validate(compileOutput({ delta: { set: [{ path: 'workers.wz.manual_only', value: true }], remove: [] } }));
    assert.equal(!pathCase.ok && pathCase.code, 'unknown-worker');
    const tableCase = validate(compileOutput({ delta: { set: [{ path: 'model_router.table', value: [{ worker: 'wz', max_tier: 'standard', max_score: 3 }] }], remove: [] } }));
    assert.equal(!tableCase.ok && tableCase.code, 'unknown-worker');
    const rulesCase = validate(compileOutput({ delta: { set: [{ path: 'cost_tier.rules', value: [{ workers: ['wz'], window: WEEKDAYS_6_10, action: 'ban' }] }], remove: [] } }));
    assert.equal(!rulesCase.ok && rulesCase.code, 'unknown-worker');
    const assertCase = validate(compileOutput({ assertions: [assertion({ kind: 'never-dispatch', params: { worker: 'wz', when: 'always' } })] }));
    assert.equal(!assertCase.ok && assertCase.code, 'unknown-worker');
  });

  it("V6 rejects `assertion` on each of §2.4's five conditions", () => {
    const cases: Array<[string, CompileOutput]> = [
      ['unknown kind', compileOutput({ assertions: [assertion({ kind: 'nope' as never })] })],
      ['bad params', compileOutput({ assertions: [assertion({ kind: 'min-headroom', params: { worker: 'wa' } })] })],
      ['bad id regex', compileOutput({ assertions: [assertion({ id: 'Bad Id' })] })],
      ['duplicate id', compileOutput({ assertions: [assertion({ id: 'dup' }), assertion({ id: 'dup' })] })],
      ['id A0 is built in', compileOutput({ assertions: [assertion({ id: 'A0' })] })],
    ];
    for (const [label, out] of cases) {
      const got = validate(out);
      assert.equal(got.ok, false, label);
      assert.equal(!got.ok && got.code, 'assertion', label);
    }
  });

  it("V7 rejects `quote` when the quote is not in the policy text", () => {
    const out = compileOutput({ dropsLegacyPeak: { quote: 'stop treating peak hours specially' } });
    const got = validate(out, { policyText: 'never use wb in the morning' });
    assert.equal(!got.ok && got.code, 'quote');
    const good = validate(compileOutput({ dropsLegacyPeak: { quote: 'never use wb' } }));
    assert.equal(good.ok, true, good.ok ? '' : good.code);
  });
});

/** A concrete path the given whitelist regex accepts (for the accepted-side sweep). */
function samplePath(re: string): string {
  if (re.includes('effort_projection')) return 'model_router.effort_projection.wa';
  if (re.includes('scoring')) return 'model_router.scoring.weights';
  if (re.includes('manual_only')) return 'workers.wa.manual_only';
  if (re.includes('priority')) return 'workers.wa.priority';
  return re.replace(/^\^/, '').replace(/\$$/, '').replace(/\\([.()|])/g, '$1').split('(')[0];
}

describe('opClass / isTapRequired: the tap class an op belongs to', () => {
  const BAN_RULE = { workers: ['wc'], window: { days: [0, 1, 2, 3, 4, 5, 6], start_hour: 0, end_hour: 24 }, action: 'ban' as const };
  const currentWithBan = `model_router:
  zai_workers: [wa]
cost_tier:
  rules:
    - workers: [wc]
      window: { days: [0, 1, 2, 3, 4, 5, 6], start_hour: 0, end_hour: 24 }
      action: ban
`;

  it('a ban rule not present in the current array classifies ban (tap-required)', () => {
    const op: DeltaOp = { op: 'set', path: 'cost_tier.rules', value: [BAN_RULE] };
    assert.equal(opClass(op, baseConfig()), 'ban');
    assert.equal(isTapRequired(op, baseConfig(), undefined), true);
  });

  it('an identical ban already in the current array classifies demote — no tap', () => {
    const op: DeltaOp = { op: 'set', path: 'cost_tier.rules', value: [BAN_RULE] };
    assert.equal(opClass(op, baseConfig(currentWithBan)), 'demote');
    assert.equal(isTapRequired(op, baseConfig(currentWithBan), undefined), false);
  });

  it('the default tap classes are ban, manual_only, priority', () => {
    const manual: DeltaOp = { op: 'set', path: 'workers.wb.manual_only', value: true };
    const priority: DeltaOp = { op: 'set', path: 'workers.wb.priority', value: 1 };
    const table: DeltaOp = { op: 'set', path: 'model_router.table', value: [] };
    assert.equal(isTapRequired(manual, baseConfig(), undefined), true);
    assert.equal(isTapRequired(priority, baseConfig(), undefined), true);
    assert.equal(isTapRequired(table, baseConfig(), undefined), false);
    assert.equal(opClass(manual, baseConfig()), 'manual_only');
    assert.equal(opClass(priority, baseConfig()), 'priority');
    assert.equal(opClass(table, baseConfig()), 'table');
  });

  it('auto_apply: false makes EVERY op tap-required; tap_required overrides the default set', () => {
    const table: DeltaOp = { op: 'set', path: 'model_router.table', value: [] };
    assert.equal(isTapRequired(table, baseConfig(), { auto_apply: false }), true);
    assert.equal(isTapRequired(table, baseConfig(), { tap_required: ['table'] }), true);
    assert.equal(isTapRequired({ op: 'set', path: 'workers.wb.manual_only', value: true }, baseConfig(), { tap_required: ['table'] }), false);
  });

  it('a non-whitelisted path has no class (fail closed — it can never auto-apply)', () => {
    assert.throws(() => opClass({ op: 'set', path: 'model_router.surfaces', value: 1 }, baseConfig()));
  });
});

describe('targetsHash: parsed values only, so a comment or key order never moves it', () => {
  const REORDERED = `model_router:
  zai_workers: [wa]
  table:
    - { worker: wa, model: ma, max_tier: quick_lookup, max_score: 2 }
    - { worker: wb, model: mb, max_tier: standard, max_score: 4 }
    - { worker: wc, max_tier: rich_toolchain, max_score: 5 }
  effort_projection:
    wa: { tunable: effort, map: { 1: low, 3: medium, 5: high } }
  scoring:
    min_headroom: 0.1
    weights: { p: 0.35, fit: 0.25, rank: 0.25, headroom: 0.15 }
cost_tier:
  peak_window_utc: { days: [1, 2, 3, 4, 5], start_hour: 6, end_hour: 10 }
workers:
  - name: wa
    command: echo
    args: []
    check: "true"
    rate_limit_patterns: []
    priority: 1
    manual_only: false
  - name: wb
    command: echo
    args: []
    check: "true"
    rate_limit_patterns: []
    priority: 2
  - name: wc
    command: echo
    args: []
    check: "true"
    rate_limit_patterns: []
    priority: 3
  - name: wd
    command: echo
    args: []
    check: "true"
    rate_limit_patterns: []
    priority: 4
`;
  const CHANGED_TARGET = REORDERED.replace('zai_workers: [wa]', 'zai_workers: [wa, wb]');
  const COMMENT_ONLY = `# a new comment line\n${REORDERED}\n# and a trailing one\n`;

  it('the hash is 64 lowercase hex and stable across key order and comment-only edits', () => {
    const a = targetsHash(baseConfig(BASE_YAML));
    const b = targetsHash(baseConfig(REORDERED));
    const c = targetsHash(baseConfig(COMMENT_ONLY));
    assert.match(a, /^[0-9a-f]{64}$/);
    assert.equal(a, b);
    assert.equal(a, c);
  });

  it('a REAL target change moves the hash (teeth)', () => {
    assert.notEqual(targetsHash(baseConfig(BASE_YAML)), targetsHash(baseConfig(CHANGED_TARGET)));
  });

  it('targetsObject carries exactly the §2.4 target keys, from PARSED values', () => {
    const obj = targetsObject(baseConfig(BASE_YAML)) as Record<string, unknown>;
    assert.deepEqual(Object.keys(obj).sort(), ['cost_tier', 'effort_projection', 'scoring', 'table', 'workers', 'zai_workers']);
    assert.deepEqual(obj.zai_workers, ['wa']);
    assert.deepEqual((obj.scoring as Record<string, unknown>).min_headroom, { default: 0.1 });
    assert.deepEqual((obj.cost_tier as Record<string, unknown>).peak_window_utc, { days: [1, 2, 3, 4, 5], start_hour: 6, end_hour: 10 });
    assert.equal((obj.workers as Record<string, unknown>).wa !== undefined, true);
  });

  it('a non-target key (effort_ratchet) never moves the hash, and a manual_only change does', () => {
    const withRatchet = BASE_YAML.replace('  zai_workers: [wa]', '  zai_workers: [wa]\n  effort_ratchet: { down_after_consecutive_lows: 3 }');
    assert.equal(targetsHash(baseConfig(withRatchet)), targetsHash(baseConfig(BASE_YAML)));
    const manualChanged = BASE_YAML.replace('    manual_only: false', '    manual_only: true');
    assert.notEqual(targetsHash(baseConfig(manualChanged)), targetsHash(baseConfig(BASE_YAML)));
  });
});
