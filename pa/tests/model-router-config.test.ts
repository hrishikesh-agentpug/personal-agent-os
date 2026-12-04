// Model-router config-surface tests (2026-09-18, plans/2026-09-18-model-router-SPEC.md WP-A).
// Covers parseModelRouter's WARN-AND-SKIP-per-field semantics: each bad field
// warns and drops THAT field (never the whole block — a present block means the
// router decides). Known-bad probe:
// a tier string outside the four-tier taxonomy must WARN and drop the row,
// never silently normalize it.

import { describe, it, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { parseModelRouter } from '../src/config.js';
import type { ModelRouterConfig } from '../src/types.js';

// Capture console.warn so each test can assert warn COUNT + content.
let warns: string[] = [];
const origWarn = console.warn;

beforeEach(() => {
  warns = [];
  console.warn = (...args: any[]) => { warns.push(args.map(String).join(' ')); };
  process.env.PA_HOME = mkdtempSync(join(tmpdir(), 'model-router-config-'));
});

afterEach(() => {
  console.warn = origWarn;
  try { rmSync(process.env.PA_HOME!, { recursive: true, force: true }); } catch { /* scratch */ }
  delete process.env.PA_HOME;
});

const VALID: any = {
  judge: 'typesafe',
  state_max_chars: 5000,
  context_max_chars: 2500,
  topic_max_chars: 400,
  zai_workers: ['zclaude', 'kgclaude'],
  table: [
    { worker: 'agy', max_tier: 'quick_lookup', max_score: 1 },
    { worker: 'codex', model: 'gpt-5-codex', max_tier: 'rich_toolchain', max_score: 5 },
  ],
  effort_projection: {
    codex: { tunable: 'effort', map: { 1: 'minimal', 5: 'high' } },
    devin: { tunable: 'none' },
  },
  shadow_path: 'custom-shadow.jsonl',
};

describe('parseModelRouter', () => {
  it('valid full block parses with every field intact', () => {
    const cfg = parseModelRouter({ ...VALID }) as ModelRouterConfig;
    assert.ok(cfg);
    assert.equal(cfg.judge, 'typesafe');
    assert.deepEqual(cfg.zai_workers, ['zclaude', 'kgclaude']);
    assert.equal(cfg.table?.length, 2);
    assert.equal(cfg.table?.[1].model, 'gpt-5-codex');
    assert.equal(cfg.shadow_path, 'custom-shadow.jsonl');
    assert.deepEqual(cfg.effort_projection?.codex?.map, { 1: 'minimal', 5: 'high' });
    assert.equal(warns.length, 0);
  });

  it('absent block -> undefined (zero behavior, zero logging)', () => {
    assert.equal(parseModelRouter(undefined), undefined);
    assert.equal(parseModelRouter(null), undefined);
    assert.equal(warns.length, 0);
  });

  it('not-a-mapping drops the WHOLE block with a warn', () => {
    assert.equal(parseModelRouter('nope'), undefined);
    assert.equal(parseModelRouter([1, 2]), undefined);
    assert.equal(warns.length, 2);
    assert.ok(warns[0].includes('model_router'));
  });

  it('an empty block is still returned (presence is the signal)', () => {
    const cfg = parseModelRouter({}) as ModelRouterConfig;
    assert.ok(cfg);
    assert.equal('enabled' in cfg, false);
  });

  it('retired staging keys are ignored without a warn and never parsed', () => {
    const cfg = parseModelRouter({
      enabled: false,
      surfaces: { dispatch: 'shadow' },
      channels: { pwa: 'shadow' },
      deprecate_pins: false,
      autopilot: { enabled: false },
    }) as ModelRouterConfig;
    assert.deepEqual(Object.keys(cfg).sort(), ['context_max_chars', 'ladder', 'state_max_chars', 'topic_max_chars', 'zai_workers']);
    assert.equal(warns.length, 0);
  });

  it('defaults: state 4000 / context 2000 / topic 300 / zai_workers [zclaude]', () => {
    const cfg = parseModelRouter({}) as ModelRouterConfig;
    assert.equal(cfg.state_max_chars, 4000);
    assert.equal(cfg.context_max_chars, 2000);
    assert.equal(cfg.topic_max_chars, 300);
    assert.deepEqual(cfg.zai_workers, ['zclaude']);
  });

  it('invalid judge value warns and drops the field', () => {
    const cfg = parseModelRouter({ judge: 'coin-flip' }) as ModelRouterConfig;
    assert.equal(cfg.judge, undefined);
    assert.equal(warns.length, 1);
  });

  it('each bad cap warns and drops THAT field (others keep values)', () => {
    const cfg = parseModelRouter({
      state_max_chars: -1, context_max_chars: 'big', topic_max_chars: 0,
    }) as ModelRouterConfig;
    assert.equal(cfg.state_max_chars, 4000);
    assert.equal(cfg.context_max_chars, 2000);
    assert.equal(cfg.topic_max_chars, 300);
    assert.equal(warns.length, 3);
  });

  it('zai_workers: non-array drops to default; bad entries dropped per-item', () => {
    const dropped = parseModelRouter({ zai_workers: 7 }) as ModelRouterConfig;
    assert.deepEqual(dropped.zai_workers, ['zclaude']);
    const partial = parseModelRouter({ zai_workers: ['zclaude', '', '  ', 'codex'] }) as ModelRouterConfig;
    assert.deepEqual(partial.zai_workers, ['zclaude', 'codex']);
  });

  it('KNOWN-BAD PROBE: table row with max_tier \'excellent\' WARNS and drops the row', () => {
    const cfg = parseModelRouter({
      table: [
        { worker: 'agy', max_tier: 'quick_lookup', max_score: 1 },
        { worker: 'codex', max_tier: 'excellent', max_score: 5 },
      ],
    }) as ModelRouterConfig;
    assert.equal(cfg.table?.length, 1, 'the bad row must be DROPPED, not normalized');
    assert.equal(cfg.table?.[0].worker, 'agy');
    assert.equal(warns.length, 1);
    assert.ok(warns[0].includes('excellent'));
  });

  it('table rows: empty worker / non-integer or out-of-range max_score / bad model each drop the row', () => {
    const cfg = parseModelRouter({
      table: [
        { worker: '', max_tier: 'standard', max_score: 2 },
        { worker: 'agy', max_tier: 'standard', max_score: 0 },
        { worker: 'agy', max_tier: 'standard', max_score: 6 },
        { worker: 'agy', max_tier: 'standard', max_score: 2.5 },
        { worker: 'agy', max_tier: 'standard', max_score: 3, model: 42 },
        { worker: 'agy', max_tier: 'standard', max_score: 3 },
      ],
    }) as ModelRouterConfig;
    assert.equal(cfg.table?.length, 1);
    assert.equal(cfg.table?.[0].max_score, 3);
    assert.equal(warns.length, 5);
  });

  it('table: not-an-array drops the table, block survives', () => {
    const cfg = parseModelRouter({ table: 'everything' }) as ModelRouterConfig;
    assert.equal(cfg.table, undefined);
    assert.equal(warns.length, 1);
  });

  it('effort_projection: bad tunable / bad map keys / bad map values drop THAT projection entry', () => {
    const cfg = parseModelRouter({
      effort_projection: {
        codex: { tunable: 'effort', map: { 1: 'low', 3: 5 } },
        devin: { tunable: 'none' },
        bogus: { tunable: 'louder' },
        empty: { tunable: 'effort' },
      },
    }) as ModelRouterConfig;
    // 'empty' (tunable: effort, no map) is LEGAL per spec §0.1.5 — map is
    // optional and its absence degrades to the explicit 'nearest' outcome,
    // never a silent downgrade. The bad map PAIR is dropped per-item (the
    // topic_classes idiom) so codex survives with its valid pair — 3 entries
    // survive: codex (partial map), devin, empty.
    assert.equal(Object.keys(cfg.effort_projection ?? {}).length, 3);
    assert.ok(cfg.effort_projection?.devin);
    assert.ok(cfg.effort_projection?.empty);
    assert.equal(cfg.effort_projection?.empty?.map, undefined);
    assert.ok(cfg.effort_projection?.codex);
    assert.deepEqual(cfg.effort_projection?.codex?.map, { 1: 'low' });
    assert.ok(warns.length === 2);
  });

  it('shadow_path: non-empty string required; bad value warns and drops the field', () => {
    const cfg = parseModelRouter({ shadow_path: '' }) as ModelRouterConfig;
    assert.equal(cfg.shadow_path, undefined);
    assert.equal(warns.length, 1);
    const ok = parseModelRouter({ shadow_path: 'x.jsonl' }) as ModelRouterConfig;
    assert.equal(ok.shadow_path, 'x.jsonl');
  });

  it('sticky: absent stays undefined (= ON semantics); booleans parse; non-boolean warns and drops', () => {
    const absent = parseModelRouter({}) as ModelRouterConfig;
    assert.equal(absent.sticky, undefined, 'absent = ON when the block exists (router reads sticky !== false)');
    const off = parseModelRouter({ sticky: false }) as ModelRouterConfig;
    assert.equal(off.sticky, false);
    const on = parseModelRouter({ sticky: true }) as ModelRouterConfig;
    assert.equal(on.sticky, true);
    const bad = parseModelRouter({ sticky: 'yes' }) as ModelRouterConfig;
    assert.equal(bad.sticky, undefined);
    assert.equal(warns.length, 1);
    assert.ok(warns[0].includes('sticky'));
  });

  // Phase-2 fields (2026-09-19 router-as-orchestrator): same warn-and-drop
  // per-field semantics.
  it('availability_ttl_ms: non-negative numbers parse (0 = disabled); negatives/junk warn and drop', () => {
    assert.equal((parseModelRouter({ availability_ttl_ms: 2500 }) as ModelRouterConfig).availability_ttl_ms, 2500);
    assert.equal((parseModelRouter({ availability_ttl_ms: 0 }) as ModelRouterConfig).availability_ttl_ms, 0);
    const bad = parseModelRouter({ availability_ttl_ms: -1 }) as ModelRouterConfig;
    assert.equal(bad.availability_ttl_ms, undefined);
    assert.equal(warns.length, 1);
    const junk = parseModelRouter({ availability_ttl_ms: 'soon' }) as ModelRouterConfig;
    assert.equal(junk.availability_ttl_ms, undefined);
    assert.equal(warns.length, 2);
  });

  it('placement caps: mapping parses; each bad cap warns and drops THAT field; non-mapping drops the block', () => {
    const ok = parseModelRouter({ placement: { candidate_cap: 10, goal_chars: 60, section_chars: 1200 } }) as ModelRouterConfig;
    assert.deepEqual(ok.placement, { candidate_cap: 10, goal_chars: 60, section_chars: 1200 });
    const partial = parseModelRouter({ placement: { candidate_cap: 10, goal_chars: -1, section_chars: 'big' } }) as ModelRouterConfig;
    assert.deepEqual(partial.placement, { candidate_cap: 10 });
    assert.equal(warns.length, 2);
    const dropped = parseModelRouter({ placement: [1, 2] }) as ModelRouterConfig;
    assert.equal(dropped.placement, undefined);
    assert.equal(warns.length, 3);
  });

  it('effort_ratchet: mapping parses; each bad field warns and drops THAT field; non-mapping drops the block', () => {
    const ok = parseModelRouter({ effort_ratchet: { down_after_consecutive_lows: 4 } }) as ModelRouterConfig;
    assert.deepEqual(ok.effort_ratchet, { down_after_consecutive_lows: 4 });
    // out-of-range-but-integer k passes through — the router
    // owns the documented 1..10 clamp.
    const clamped = parseModelRouter({ effort_ratchet: { down_after_consecutive_lows: 99 } }) as ModelRouterConfig;
    assert.deepEqual(clamped.effort_ratchet, { down_after_consecutive_lows: 99 });
    const partial = parseModelRouter({ effort_ratchet: { down_after_consecutive_lows: 'high' } }) as ModelRouterConfig;
    assert.equal(partial.effort_ratchet, undefined, 'the invalid field drops the sub-block like placement');
    assert.equal(warns.length, 1);
    // Non-integer k is a config error — warn + drop (the spec's clamp is an
    // integer domain; 2.9 clamped would check THREE records, 2 truncated
    // checks TWO — integer-only keeps k inside the documented semantics).
    const float = parseModelRouter({ effort_ratchet: { down_after_consecutive_lows: 2.9 } }) as ModelRouterConfig;
    assert.equal(float.effort_ratchet, undefined);
    assert.equal(warns.length, 2);
    const dropped = parseModelRouter({ effort_ratchet: 'off' }) as ModelRouterConfig;
    assert.equal(dropped.effort_ratchet, undefined);
    assert.equal(warns.length, 3);
  });

  it('BC4: confidence_floor keeps 0.8 and drops 0 / 1.5 / junk with the exact §2.1 warn', () => {
    const kept = parseModelRouter({ confidence_floor: 0.8 }) as ModelRouterConfig;
    assert.equal(kept.confidence_floor, 0.8);
    assert.equal(warns.length, 0);
    const edge = parseModelRouter({ confidence_floor: 1 }) as ModelRouterConfig;
    assert.equal(edge.confidence_floor, 1, '(0, 1] — the closed endpoint is legal');
    assert.equal(warns.length, 0);
    const zero = parseModelRouter({ confidence_floor: 0 }) as ModelRouterConfig;
    assert.equal(zero.confidence_floor, undefined);
    const high = parseModelRouter({ confidence_floor: 1.5 }) as ModelRouterConfig;
    assert.equal(high.confidence_floor, undefined);
    const junk = parseModelRouter({ confidence_floor: 'x' }) as ModelRouterConfig;
    assert.equal(junk.confidence_floor, undefined);
    assert.equal(warns.length, 3);
    for (const w of warns) {
      assert.equal(
        w,
        '[config] model_router.confidence_floor must be a number in (0, 1]; dropping the field (default 0.9)',
      );
    }
    const absent = parseModelRouter({}) as ModelRouterConfig;
    assert.equal(absent.confidence_floor, undefined);
  });

  it('BC5: placement.area_section_chars keeps 5000 and drops a non-positive with the exact warn', () => {
    const kept = parseModelRouter({ placement: { area_section_chars: 5000 } }) as ModelRouterConfig;
    assert.deepEqual(kept.placement, { area_section_chars: 5000 });
    assert.equal(warns.length, 0);
    // Alone in the block, a bad cap drops the WHOLE placement sub-block (same
    // idiom as the effort_ratchet case above).
    const dropped = parseModelRouter({ placement: { area_section_chars: -1 } }) as ModelRouterConfig;
    assert.equal(dropped.placement, undefined);
    assert.equal(warns.length, 1);
    assert.equal(
      warns[0],
      '[config] model_router.placement.area_section_chars must be a positive number; dropping the field (default 3000)',
    );
    // With a sibling cap present, ONLY area_section_chars is dropped.
    const partial = parseModelRouter({ placement: { candidate_cap: 10, area_section_chars: -1 } }) as ModelRouterConfig;
    assert.deepEqual(partial.placement, { candidate_cap: 10 });
    assert.equal(warns.length, 2);
    assert.equal(
      warns[1],
      '[config] model_router.placement.area_section_chars must be a positive number; dropping the field (default 3000)',
    );
    // KNOWN-BAD: before this change the placement loop never read
    // area_section_chars, so -1 was silently ignored (no warn, no field).
    const absent = parseModelRouter({ placement: {} }) as ModelRouterConfig;
    assert.equal(absent.placement, undefined);
    assert.equal(warns.length, 2);
  });

  // Unified-routing-brain phase C, K-C1..K-C4 (PHASE-C-SPEC §2.1/§4.1 Edit 2).
  // `ladder.judge_fallback` is rung 2 of the fallback ladder and is ALWAYS
  // configured when the block exists (defaults filled in). A non-mapping warns
  // and keeps the defaults; each bad optional field warns and drops THAT field
  // while the default applies; an `enabled` key is ignored without a warn.
  it('LC1: an absent ladder still yields the judge with the default budget', () => {
    const cfg = parseModelRouter({}) as ModelRouterConfig;
    assert.deepEqual(cfg.ladder, { judge_fallback: { timeout_ms: 90000, max_concurrent: 2 } });
    assert.equal(warns.length, 0);
    const empty = parseModelRouter({ ladder: {} }) as ModelRouterConfig;
    assert.deepEqual(empty.ladder, { judge_fallback: { timeout_ms: 90000, max_concurrent: 2 } });
    assert.equal(warns.length, 0);
  });

  it('LC2: worker, timeout_ms and max_concurrent parse verbatim; a retired enabled key is ignored silently', () => {
    const cfg = parseModelRouter({
      ladder: { judge_fallback: { enabled: false, worker: 'wb', timeout_ms: 30000, max_concurrent: 3 } },
    }) as ModelRouterConfig;
    assert.deepEqual(cfg.ladder, {
      judge_fallback: { worker: 'wb', timeout_ms: 30000, max_concurrent: 3 },
    });
    assert.equal(warns.length, 0);
  });

  it('LC3: each bad judge_fallback field warns with its exact §2.2 text and keeps only that field\'s default', () => {
    // worker: empty (or whitespace-only) -> the field drops, floor pick applies (W4).
    const badWorker = parseModelRouter({
      ladder: { judge_fallback: { worker: '', timeout_ms: 30000 } },
    }) as ModelRouterConfig;
    assert.deepEqual(badWorker.ladder, {
      judge_fallback: { timeout_ms: 30000, max_concurrent: 2 },
    });
    assert.equal('worker' in badWorker.ladder!.judge_fallback!, false, 'the pin drops, not the sub-block');
    assert.equal(warns.length, 1);
    assert.equal(
      warns[0],
      '[config] model_router.ladder.judge_fallback.worker must be a non-empty worker name; dropping the field (default: the cheapest healthy worker)',
    );

    // timeout_ms: below the floor and above the ceiling each drop to 90000 (W5 twice).
    warns = [];
    const lowTimeout = parseModelRouter({
      ladder: { judge_fallback: { timeout_ms: 1000 } },
    }) as ModelRouterConfig;
    const highTimeout = parseModelRouter({
      ladder: { judge_fallback: { timeout_ms: 700000 } },
    }) as ModelRouterConfig;
    assert.equal(lowTimeout.ladder!.judge_fallback!.timeout_ms, 90000);
    assert.equal(highTimeout.ladder!.judge_fallback!.timeout_ms, 90000);
    assert.equal(warns.length, 2);
    for (const w of warns) {
      assert.equal(
        w,
        '[config] model_router.ladder.judge_fallback.timeout_ms must be a number from 5000 to 600000; dropping the field (default 90000)',
      );
    }

    // max_concurrent: 0, 9 and a non-integer all drop to 2 (W6 three times).
    warns = [];
    for (const value of [0, 9, 1.5]) {
      const cfg = parseModelRouter({
        ladder: { judge_fallback: { max_concurrent: value } },
      }) as ModelRouterConfig;
      assert.equal(cfg.ladder!.judge_fallback!.max_concurrent, 2, `max_concurrent ${value} must fall back to 2`);
    }
    assert.equal(warns.length, 3);
    for (const w of warns) {
      assert.equal(
        w,
        '[config] model_router.ladder.judge_fallback.max_concurrent must be an integer from 1 to 8; dropping the field (default 2)',
      );
    }
  });

  it('LC4: a non-mapping ladder warns W1 and a non-mapping judge_fallback warns W2; both keep the default judge', () => {
    const badLadder = parseModelRouter({ ladder: 'x' }) as ModelRouterConfig;
    assert.deepEqual(badLadder.ladder, { judge_fallback: { timeout_ms: 90000, max_concurrent: 2 } });
    assert.equal(warns.length, 1);
    assert.equal(warns[0], '[config] model_router.ladder must be a mapping; dropping it (defaults apply)');

    const badJudge = parseModelRouter({ ladder: { judge_fallback: [] } }) as ModelRouterConfig;
    assert.deepEqual(badJudge.ladder, { judge_fallback: { timeout_ms: 90000, max_concurrent: 2 } });
    assert.equal(warns.length, 2);
    assert.equal(
      warns[1],
      '[config] model_router.ladder.judge_fallback must be a mapping; dropping it (defaults apply)',
    );
  });
});
