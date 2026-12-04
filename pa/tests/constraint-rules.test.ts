// Deterministic worker constraint rules (unified-routing-brain phase A, WP-A1).
//
// These are the pure halves: the config parse matrix (S19's closed reason
// vocabulary), rule RESOLUTION (explicit `cost_tier.rules` vs the preserved
// legacy zai demotion), the UTC window predicate, ban-wins overlap, and the
// stable demote partition. The dispatch-seam behavior that consumes them is
// pinned end-to-end in workers-constraint-rules.test.ts.
//
// KNOWN-BAD (each named in its own case): `parseCostTier` had no `rules` at
// all before this change, so every parse case fails on the pre-change tree.

import { describe, it, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { parseCostTier } from '../src/config.js';
import {
  resolveConstraintRules,
  isRuleActive,
  constraintSetsAt,
  partitionDemoted,
} from '../src/lib/constraint-rules.js';
import type { ConstraintRule } from '../src/types.js';

let warns: string[] = [];
const origWarn = console.warn;

beforeEach(() => {
  warns = [];
  console.warn = (...args: any[]) => { warns.push(args.map(String).join(' ')); };
});

afterEach(() => {
  console.warn = origWarn;
});

/** The always-open window (D14): end_hour is EXCLUSIVE and may be 24, so this
 *  shape is active at every hour of every day — deterministic by construction,
 *  no fixture has to compute "now". */
const ALWAYS: { days: number[]; start_hour: number; end_hour: number } = {
  days: [0, 1, 2, 3, 4, 5, 6], start_hour: 0, end_hour: 24,
};

function rule(over: Partial<ConstraintRule> = {}): ConstraintRule {
  return { workers: ['zclaude'], window: { ...ALWAYS }, action: 'demote', ...over };
}

describe('parseCostTier — rules parse matrix (S19)', () => {
  it('KNOWN-BAD: a valid rules list is kept verbatim (parseCostTier had no rules before)', () => {
    const cfg = parseCostTier({
      rules: [{ workers: ['zclaude', 'codex'], window: ALWAYS, action: 'ban' }],
    });
    assert.deepEqual(cfg?.rules, [
      { workers: ['zclaude', 'codex'], window: ALWAYS, action: 'ban' },
    ]);
    assert.equal(warns.length, 0);
  });

  it('KNOWN-BAD: `rules: []` is KEPT as [] — the operator\'s "every rule off"', () => {
    const cfg = parseCostTier({ rules: [] });
    assert.deepEqual(cfg?.rules, [], 'an empty list must survive as [], not vanish (it replaces the legacy rule)');
    assert.equal(warns.length, 0);
  });

  it('KNOWN-BAD: a non-array rules warns and drops the FIELD; the block survives', () => {
    const cfg = parseCostTier({ rules: 'everything' });
    assert.equal(cfg?.rules, undefined);
    assert.deepEqual(warns, ['[config] cost_tier.rules must be an array; dropping it']);
  });

  it('KNOWN-BAD: every S19 rule-level reason is emitted with its index and the rule is dropped', () => {
    const cases: Array<[unknown, string]> = [
      [{ window: ALWAYS, action: 'ban' }, "workers must be a non-empty array of worker names"],
      [{ workers: [], window: ALWAYS, action: 'ban' }, "workers must be a non-empty array of worker names"],
      [{ workers: ['a', 3], window: ALWAYS, action: 'ban' }, "workers must be a non-empty array of worker names"],
      [{ workers: ['a'], window: { start_hour: 0, end_hour: 24 }, action: 'ban' }, "window.days must be a non-empty array of integers 0-6"],
      [{ workers: ['a'], window: { days: [], start_hour: 0, end_hour: 24 }, action: 'ban' }, "window.days must be a non-empty array of integers 0-6"],
      [{ workers: ['a'], window: { days: [7], start_hour: 0, end_hour: 24 }, action: 'ban' }, "window.days must be a non-empty array of integers 0-6"],
      [{ workers: ['a'], window: { days: [1.5], start_hour: 0, end_hour: 24 }, action: 'ban' }, "window.days must be a non-empty array of integers 0-6"],
      // A missing/non-mapping window fails its FIRST field check: the reason
      // vocabulary is closed (S19) and inventing a seventh message would
      // break the pinned strings.
      [{ workers: ['a'], action: 'ban' }, "window.days must be a non-empty array of integers 0-6"],
      [{ workers: ['a'], window: [0, 24], action: 'ban' }, "window.days must be a non-empty array of integers 0-6"],
      [{ workers: ['a'], window: { days: [1], start_hour: 24, end_hour: 24 }, action: 'ban' }, "window.start_hour must be an integer 0-23"],
      [{ workers: ['a'], window: { days: [1], start_hour: -1, end_hour: 24 }, action: 'ban' }, "window.start_hour must be an integer 0-23"],
      [{ workers: ['a'], window: { days: [1], start_hour: 'x', end_hour: 24 }, action: 'ban' }, "window.start_hour must be an integer 0-23"],
      // end_hour is 1..24 EXCLUSIVE — 0 is refused, 24 is the always-open bound.
      [{ workers: ['a'], window: { days: [1], start_hour: 6, end_hour: 0 }, action: 'ban' }, "window.end_hour must be an integer 1-24"],
      [{ workers: ['a'], window: { days: [1], start_hour: 6, end_hour: 25 }, action: 'ban' }, "window.end_hour must be an integer 1-24"],
      [{ workers: ['a'], window: { days: [1], start_hour: 6, end_hour: 6.5 }, action: 'ban' }, "window.end_hour must be an integer 1-24"],
      [{ workers: ['a'], window: { days: [1], start_hour: 10, end_hour: 10 }, action: 'ban' }, "window requires start_hour < end_hour"],
      [{ workers: ['a'], window: { days: [1], start_hour: 12, end_hour: 10 }, action: 'ban' }, "window requires start_hour < end_hour"],
      [{ workers: ['a'], window: ALWAYS }, "action must be 'demote' or 'ban'"],
      [{ workers: ['a'], window: ALWAYS, action: 'promote' }, "action must be 'demote' or 'ban'"],
    ];
    for (const [raw, reason] of cases) {
      warns = [];
      const cfg = parseCostTier({ rules: [raw] });
      // A `rules:` KEY that is present stays present: dropping every bad entry
      // leaves `[]` (="off"), never `undefined` — otherwise a typo'd rule would
      // silently hand control back to the legacy demotion it was meant to
      // replace. The warn is the operator's only signal.
      assert.deepEqual(cfg?.rules, [], `expected the rule dropped for ${JSON.stringify(raw)}`);
      assert.deepEqual(warns, [`[config] cost_tier.rules[0] ${reason}; dropping the rule`]);
    }
  });

  it('KNOWN-BAD: a bad rule drops only ITSELF — siblings and peak_window_utc survive', () => {
    const cfg = parseCostTier({
      peak_window_utc: { days: [1, 2], start_hour: 6, end_hour: 10 },
      rules: [
        { workers: ['good-1'], window: ALWAYS, action: 'demote' },
        { workers: [], window: ALWAYS, action: 'demote' },
        { workers: ['good-2'], window: ALWAYS, action: 'ban' },
      ],
    });
    assert.equal(cfg?.rules?.length, 2);
    assert.deepEqual(cfg?.rules?.map((r) => r.workers), [['good-1'], ['good-2']]);
    assert.equal(warns.length, 1);
    assert.ok(warns[0].includes('rules[1]'));
  });

  it('KNOWN-BAD: an invalid peak_window_utc drops ONLY that field and rules still parse', () => {
    const cfg = parseCostTier({
      peak_window_utc: { start_hour: 12, end_hour: 10 },
      rules: [{ workers: ['a'], window: ALWAYS, action: 'ban' }],
    });
    assert.equal(cfg?.peak_window_utc, undefined, 'the bad window drops only itself');
    assert.equal(cfg?.rules?.length, 1, 'a bad window must not take valid rules down with it');
    assert.equal(warns.length, 1);
    assert.ok(warns[0].includes('peak_window_utc requires start_hour < end_hour'), 'existing warn text is unchanged');
  });

  it('the non-mapping cost_tier warn is the mapping-only text', () => {
    assert.equal(parseCostTier('nope'), undefined);
    assert.equal(parseCostTier([1, 2]), undefined);
    assert.deepEqual(warns, [
      "[config] ~/.pa/config.yaml: 'cost_tier' must be a mapping; ignoring",
      "[config] ~/.pa/config.yaml: 'cost_tier' must be a mapping; ignoring",
    ]);
  });

  it('an empty block stays undefined; an absent block is silent', () => {
    assert.equal(parseCostTier(undefined), undefined);
    assert.equal(parseCostTier(null), undefined);
    assert.equal(parseCostTier({}), undefined);
    assert.equal(warns.length, 0);
  });
});

describe('resolveConstraintRules', () => {
  it('explicit rules win even when EMPTY — they replace the legacy rule', () => {
    const rules = resolveConstraintRules({
      cost_tier: { rules: [] },
      model_router: { zai_workers: ['zclaude'] },
    });
    assert.deepEqual(rules, [], 'rules: [] is "off", not "fall back to legacy"');
  });

  it('explicit rules are returned with source \'config\'', () => {
    const rules = resolveConstraintRules({
      cost_tier: { rules: [{ workers: ['codex'], window: ALWAYS, action: 'ban' }] },
      model_router: {},
    });
    assert.equal(rules.length, 1);
    assert.equal(rules[0].source, 'config');
    assert.deepEqual(rules[0].workers, ['codex']);
  });

  it('the legacy rule applies whenever a model_router block exists, and defaults to [zclaude]', () => {
    const legacy = resolveConstraintRules({ model_router: {} });
    assert.equal(legacy.length, 1);
    assert.equal(legacy[0].source, 'legacy-zai');
    assert.equal(legacy[0].action, 'demote');
    assert.deepEqual(legacy[0].workers, ['zclaude']);
    // Mon-Fri 06:00-10:00 UTC — resolvePeakWindowUtc's default, i.e. today's
    // peak behavior preserved byte-for-byte.
    assert.deepEqual(legacy[0].window, { days: [1, 2, 3, 4, 5], start_hour: 6, end_hour: 10 });
  });

  it('the legacy rule carries zai_workers and an overridden peak_window_utc', () => {
    const legacy = resolveConstraintRules({
      cost_tier: { peak_window_utc: { days: [2, 4], start_hour: 7, end_hour: 9 } },
      model_router: { zai_workers: ['zclaude', 'kgclaude'] },
    });
    assert.deepEqual(legacy[0].workers, ['zclaude', 'kgclaude']);
    assert.deepEqual(legacy[0].window, { days: [2, 4], start_hour: 7, end_hour: 9 });
  });

  it('an absent model_router block yields NO legacy rule', () => {
    assert.deepEqual(resolveConstraintRules({}), []);
    assert.deepEqual(resolveConstraintRules({ cost_tier: { peak_window_utc: { start_hour: 6, end_hour: 10 } } }), []);
  });
});

describe('isRuleActive — UTC window boundaries', () => {
  // 2026-08-19 is a Wednesday (UTC day 3).
  const WED = (h: number, min = 0) => new Date(Date.UTC(2026, 7, 19, h, min));

  it('start_hour is inclusive, end_hour is exclusive', () => {
    const r = rule({ window: { days: [3], start_hour: 6, end_hour: 10 } });
    assert.equal(isRuleActive(r, WED(5, 59)), false, 'before start');
    assert.equal(isRuleActive(r, WED(6, 0)), true, 'at start');
    assert.equal(isRuleActive(r, WED(9, 59)), true, 'end_hour - 1');
    assert.equal(isRuleActive(r, WED(10, 0)), false, 'at end');
  });

  it('the day filter is applied before the hours', () => {
    const r = rule({ window: { days: [1, 2, 3, 4, 5], start_hour: 6, end_hour: 10 } });
    assert.equal(isRuleActive(r, WED(7)), true);
    // Saturday 2026-08-22, same hour.
    assert.equal(isRuleActive(r, new Date(Date.UTC(2026, 7, 22, 7))), false);
  });

  it('end_hour: 24 is the always-open bound (D14) — active at 23:59', () => {
    assert.equal(isRuleActive(rule(), WED(23, 59)), true);
    assert.equal(isRuleActive(rule(), new Date(Date.UTC(2026, 7, 22, 0, 0))), true, 'and on every other day');
  });
});

describe('constraintSetsAt', () => {
  const NOW = new Date(Date.UTC(2026, 7, 19, 12));

  it('a ban wins over a demote for the same worker, in EITHER rule order', () => {
    const banFirst = constraintSetsAt(
      [rule({ workers: ['a'], action: 'ban' }), rule({ workers: ['a'], action: 'demote' })], NOW);
    assert.deepEqual([...banFirst.banned], ['a']);
    assert.deepEqual([...banFirst.demoted], [], 'a demote must not resurrect a banned worker');

    const demoteFirst = constraintSetsAt(
      [rule({ workers: ['a'], action: 'demote' }), rule({ workers: ['a'], action: 'ban' })], NOW);
    assert.deepEqual([...demoteFirst.banned], ['a']);
    assert.deepEqual([...demoteFirst.demoted], []);
  });

  it('an INACTIVE rule contributes nothing', () => {
    const sets = constraintSetsAt(
      [rule({ workers: ['a'], action: 'ban', window: { days: [0], start_hour: 0, end_hour: 24 } })], NOW);
    assert.equal(sets.banned.size, 0);
    assert.equal(sets.demoted.size, 0);
  });

  it('no rules yields two empty sets (not undefined)', () => {
    const sets = constraintSetsAt([], NOW);
    assert.equal(sets.banned.size, 0);
    assert.equal(sets.demoted.size, 0);
  });
});

describe('partitionDemoted', () => {
  const w = (name: string) => ({ name });

  it('is STABLE: demoted keep relative order and move to the tail', () => {
    const out = partitionDemoted([w('a'), w('b'), w('c'), w('d'), w('e')], new Set(['a', 'c', 'e']));
    assert.deepEqual(out.map((x) => x.name), ['b', 'd', 'a', 'c', 'e']);
  });

  it('an empty demote set is a pure copy — byte-identical order', () => {
    const input = [w('a'), w('b')];
    assert.deepEqual(partitionDemoted(input, new Set()).map((x) => x.name), ['a', 'b']);
  });

  it('an empty worker list yields an empty list', () => {
    assert.deepEqual(partitionDemoted([], new Set(['a'])), []);
  });
});
