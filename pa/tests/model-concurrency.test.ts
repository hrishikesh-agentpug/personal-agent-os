// Operational switch kept on purpose (operator 2026-12-01): PA_MODEL_CONCURRENCY. Only rollout safety switches are retired.
import './test-env-guard.js';

import { describe, it, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  modelTag,
  readModelConcurrency,
  effectiveCap,
  noteModelRateLimit,
  noteModelRunSuccess,
  claimModelSlot,
  releaseModelSlot,
  setOperatorCap,
  modelFromArgs,
  type ModelConcurrencyState,
  type ModelCapRow,
  type ModelSlotClaim,
  _setDepsForTest,
  _resetForTest,
} from '../src/lib/model-concurrency.js';

const ORIGINAL_ENV = { ...process.env };

function cleanEnv(): void {
  for (const k of [
    'PA_MODEL_CONCURRENCY',
    'PA_MODEL_CAP_DEFAULT',
    'PA_MODEL_CAP_MAX',
    'PA_MODEL_CAP_WAIT_MS',
    'PA_MODEL_CAP_RAISE_QUIET_MS',
    'PA_MODEL_CAP_RAISE_MIN_RUNS',
    'PA_MODEL_CAP_LEARN_TTL_MS',
    'PA_MODEL_CAP_STALE_SLOT_MS',
    'PA_HOME',
  ]) delete process.env[k];
}

function makeTempHome(): string {
  return mkdtempSync(join(tmpdir(), 'pa-model-cap-'));
}

beforeEach(() => {
  cleanEnv();
  _resetForTest();
});

afterEach(() => {
  cleanEnv();
  _resetForTest();
  for (const k of Object.keys(process.env)) {
    if (!ORIGINAL_ENV.hasOwnProperty(k)) delete process.env[k];
  }
  for (const [k, v] of Object.entries(ORIGINAL_ENV)) process.env[k] = v;
});

describe('modelTag (S1 contract)', () => {
  it('kilo + nemotron free -> kilo-kilo_nvidia_nemotron-3-ultra-550b-a55b_free', () => {
    assert.equal(
      modelTag('kilo', 'kilo/nvidia/nemotron-3-ultra-550b-a55b:free'),
      'kilo-kilo_nvidia_nemotron-3-ultra-550b-a55b_free'
    );
  });

  it('zclaude + glm-5.3[1m] -> zclaude-glm-5.3[1m] (brackets survive)', () => {
    assert.equal(modelTag('zclaude', 'glm-5.3[1m]'), 'zclaude-glm-5.3[1m]');
  });

  it('dclaude + null -> dclaude-default', () => {
    assert.equal(modelTag('dclaude', null), 'dclaude-default');
  });

  it('unknown cli + undefined -> unknown-default', () => {
    assert.equal(modelTag('unknown', undefined), 'unknown-default');
  });
});

describe('state machine defaults', () => {
  it('unseen tag returns DEFAULT_CAP (3)', async () => {
    const home = makeTempHome();
    try {
      const state = await readModelConcurrency(home);
      assert.equal(effectiveCap(state, 'new-tag'), 3);
    } finally {
      rmSync(home, { recursive: true, force: true });
    }
  });

  it('operator row returns cap verbatim, never ages', async () => {
    const home = makeTempHome();
    try {
      await setOperatorCap('op-tag', 5, home);
      const state = await readModelConcurrency(home);
      assert.equal(state.groups['op-tag'].source, 'operator');
      assert.equal(state.groups['op-tag'].cap, 5);
      assert.equal(effectiveCap(state, 'op-tag'), 5);
    } finally {
      rmSync(home, { recursive: true, force: true });
    }
  });
});

describe('drop on rate-limit event', () => {
  it('cap drops 4->2->1 floor 1 on consecutive rate-limit events', async () => {
    const home = makeTempHome();
    try {
      // A LEARNED row (default 4): operator rows never learn (spec S4).
      process.env.PA_MODEL_CAP_DEFAULT = '4';
      let state = await readModelConcurrency(home);
      assert.equal(effectiveCap(state, 'drop-test'), 4);

      await noteModelRateLimit('drop-test', 120, home);
      state = await readModelConcurrency(home);
      assert.equal(effectiveCap(state, 'drop-test'), 2);

      await noteModelRateLimit('drop-test', 120, home);
      state = await readModelConcurrency(home);
      assert.equal(effectiveCap(state, 'drop-test'), 1);

      await noteModelRateLimit('drop-test', 120, home);
      state = await readModelConcurrency(home);
      assert.equal(effectiveCap(state, 'drop-test'), 1);
    } finally {
      rmSync(home, { recursive: true, force: true });
    }
  });

  it('learned row starts at DEFAULT_CAP and drops from there', async () => {
    const home = makeTempHome();
    try {
      await noteModelRateLimit('learned-drop', 120, home);
      const state = await readModelConcurrency(home);
      assert.equal(state.groups['learned-drop'].source, 'learned');
      assert.equal(effectiveCap(state, 'learned-drop'), 1); // 3 -> floor(3/2) = 1
    } finally {
      rmSync(home, { recursive: true, force: true });
    }
  });
});

describe('re-raise after quiet + min runs', () => {
  it('re-raises +1 only after quiet >= 1800s AND >= 2 successes (injected clock)', async () => {
    const home = makeTempHome();
    let now = 1_000_000_000_000;
    const clock = () => now;
    _setDepsForTest({ clock });

    try {
      // Seed a LEARNED row at cap 2 fresh off a rate-limit event (operator
      // rows never learn, so the re-raise machine can only start here).
      const seed: ModelConcurrencyState = {
        version: 1,
        savedAtMs: now,
        groups: {
          'raise-test': {
            cap: 2, source: 'learned',
            lastRateLimitedAtMs: now, lastRaiseAtMs: null,
            successSinceDrop: 0, events: 1,
          },
        },
      };
      writeFileSync(join(home, 'model-concurrency.json'), JSON.stringify(seed));
      let state = await readModelConcurrency(home);
      assert.equal(effectiveCap(state, 'raise-test'), 2);

      // First success - not enough runs yet
      now += 100_000;
      await noteModelRunSuccess('raise-test', home);
      state = await readModelConcurrency(home);
      assert.equal(effectiveCap(state, 'raise-test'), 2);

      // Second success but not enough quiet time
      now += 100_000;
      await noteModelRunSuccess('raise-test', home);
      state = await readModelConcurrency(home);
      assert.equal(effectiveCap(state, 'raise-test'), 2);

      // Advance clock past RAISE_QUIET_MS (1800s = 1,800,000 ms)
      now += 1_900_000;
      await noteModelRunSuccess('raise-test', home);
      state = await readModelConcurrency(home);
      assert.equal(effectiveCap(state, 'raise-test'), 3);

      // Another quiet period + 2 successes -> 4
      now += 1_900_000;
      await noteModelRunSuccess('raise-test', home);
      state = await readModelConcurrency(home);
      assert.equal(effectiveCap(state, 'raise-test'), 3);

      now += 100_000;
      await noteModelRunSuccess('raise-test', home);
      state = await readModelConcurrency(home);
      assert.equal(effectiveCap(state, 'raise-test'), 4);

      // Capped at MAX_CAP (6)
      for (let i = 0; i < 10; i++) {
        now += 1_900_000;
        await noteModelRunSuccess('raise-test', home);
        state = await readModelConcurrency(home);
      }
      assert.equal(effectiveCap(state, 'raise-test'), 6);
    } finally {
      rmSync(home, { recursive: true, force: true });
      _resetForTest();
    }
  });

  it('operator row never drops and never re-raises (spec S4: operator rows never learn)', async () => {
    const home = makeTempHome();
    let now = 1_000_000_000_000;
    const clock = () => now;
    _setDepsForTest({ clock });

    try {
      await setOperatorCap('op-raise', 3, home);
      // Deep-recheck 2026-10-30: a drop on an operator row was a ONE-WAY
      // ratchet (successes never re-raise an operator row, it never ages), so
      // the first penalize halved an operator pin forever. Spec S4 + the
      // governor doc: an operator row returns its cap verbatim, never learns.
      await noteModelRateLimit('op-raise', 120, home);
      let state = await readModelConcurrency(home);
      assert.equal(state.groups['op-raise'].source, 'operator');
      assert.equal(effectiveCap(state, 'op-raise'), 3, 'a rate limit never moves an operator pin');
      assert.equal(state.groups['op-raise'].events, 0);
      now += 1_900_000;
      await noteModelRunSuccess('op-raise', home);
      now += 1_900_000;
      await noteModelRunSuccess('op-raise', home);
      state = await readModelConcurrency(home);
      // verbatim cap, never re-raised by successes
      assert.equal(effectiveCap(state, 'op-raise'), 3);
    } finally {
      rmSync(home, { recursive: true, force: true });
      _resetForTest();
    }
  });
});

describe('aging > 7d re-derives default', () => {
  it('learned row older than LEARN_TTL_MS returns DEFAULT_CAP', async () => {
    const home = makeTempHome();
    let now = 1_000_000_000_000;
    const clock = () => now;
    _setDepsForTest({ clock });

    try {
      // Seed a LEARNED row at cap 4 with a recent rate-limit event (operator
      // rows never age, so this test must start from a learned row).
      const seed: ModelConcurrencyState = {
        version: 1,
        savedAtMs: now,
        groups: {
          'aging-test': {
            cap: 4, source: 'learned',
            lastRateLimitedAtMs: now, lastRaiseAtMs: null,
            successSinceDrop: 0, events: 1,
          },
        },
      };
      writeFileSync(join(home, 'model-concurrency.json'), JSON.stringify(seed));
      let state = await readModelConcurrency(home);
      assert.equal(effectiveCap(state, 'aging-test'), 4);

      // Advance past LEARN_TTL_MS (7 days = 604,800,000 ms)
      now += 604_800_001;
      state = await readModelConcurrency(home);
      assert.equal(effectiveCap(state, 'aging-test'), 3); // DEFAULT_CAP
    } finally {
      rmSync(home, { recursive: true, force: true });
      _resetForTest();
    }
  });

  it('operator row never ages', async () => {
    const home = makeTempHome();
    let now = 1_000_000_000_000;
    const clock = () => now;
    _setDepsForTest({ clock });

    try {
      await setOperatorCap('op-aging', 5, home);
      now += 604_800_001;
      const state = await readModelConcurrency(home);
      assert.equal(effectiveCap(state, 'op-aging'), 5);
    } finally {
      rmSync(home, { recursive: true, force: true });
      _resetForTest();
    }
  });
});

describe('claim/release round-trip', () => {
  it('claims a slot and releases it', async () => {
    const home = makeTempHome();
    try {
      await setOperatorCap('claim-test', 1, home);
      const claim = await claimModelSlot('claim-test', { writer: 'test', waitMs: 1000, home });
      assert.ok(claim !== null);
      assert.ok(claim!.dir.length > 0);
      assert.equal(claim!.tag, 'claim-test');

      releaseModelSlot(claim!);
      // cap=1: the second claim can only succeed by waiting out the release
      // and re-acquiring the SAME freed dir (release is fire-and-forget, so
      // asserting a different dir was both wrong and racy).
      const claim2 = await claimModelSlot('claim-test', { writer: 'test2', waitMs: 1000, home });
      assert.ok(claim2 !== null);
      assert.equal(claim2!.dir, claim!.dir);
    } finally {
      rmSync(home, { recursive: true, force: true });
    }
  });

  it('exhausts cap and returns null after bounded wait', async () => {
    const home = makeTempHome();
    try {
      await setOperatorCap('exhaust-test', 1, home);
      const c1 = await claimModelSlot('exhaust-test', { writer: 'w1', waitMs: 100, home });
      assert.ok(c1 !== null);

      const c2 = await claimModelSlot('exhaust-test', { writer: 'w2', waitMs: 100, home });
      assert.equal(c2, null);
    } finally {
      rmSync(home, { recursive: true, force: true });
    }
  });
});

describe('stale slot reclaim', () => {
  it('slot dir with ts older than STALE_SLOT_MS is reclaimed', async () => {
    const home = makeTempHome();
    let now = 1_000_000_000_000;
    const clock = () => now;
    _setDepsForTest({ clock });

    try {
      await setOperatorCap('stale-test', 2, home);
      const c1 = await claimModelSlot('stale-test', { writer: 'w1', waitMs: 1000, home });
      assert.ok(c1 !== null);

      // Advance time past STALE_SLOT_MS (600s = 600,000 ms)
      now += 700_000;

      // Next claim should reclaim the stale slot and succeed
      const c2 = await claimModelSlot('stale-test', { writer: 'w2', waitMs: 1000, home });
      assert.ok(c2 !== null);
    } finally {
      rmSync(home, { recursive: true, force: true });
      _resetForTest();
    }
  });
});

describe('kill switch PA_MODEL_CONCURRENCY=0', () => {
  it('touches nothing: readState returns empty, claim returns empty claim, note* are no-ops', async () => {
    process.env.PA_MODEL_CONCURRENCY = '0';
    const home = makeTempHome();
    try {
      const state = await readModelConcurrency(home);
      assert.deepEqual(state.groups, {});

      const claim = await claimModelSlot('kill-test', { writer: 'test', waitMs: 100, home });
      assert.deepEqual(claim, { tag: 'kill-test', dir: '' });

      await noteModelRateLimit('kill-test', 120, home);
      await noteModelRunSuccess('kill-test', home);
      const state2 = await readModelConcurrency(home);
      assert.deepEqual(state2.groups, {});
    } finally {
      rmSync(home, { recursive: true, force: true });
    }
  });
});

describe('modelFromArgs', () => {
  it('last-wins: returns the token after the LAST occurrence of the flag', () => {
    const args = ['--model', 'first', '--model', 'second', '--other', 'third'];
    assert.equal(modelFromArgs(['--model', '{value}'], args), 'second');
  });

  it('returns undefined when tunable is not provided', () => {
    const args = ['--model', 'first', '--model', 'second'];
    assert.equal(modelFromArgs(undefined, args), undefined);
  });

  it('returns undefined when flag not present in args', () => {
    const args = ['--other', 'value'];
    assert.equal(modelFromArgs(['--model', '{value}'], args), undefined);
  });

  it('returns undefined when flag is last arg (no value after)', () => {
    const args = ['--model'];
    assert.equal(modelFromArgs(['--model', '{value}'], args), undefined);
  });
});

// 2026-12-05 cap-raise-rule wave (plans/2026-12-05-autonomous-cap-raise-rule.md):
// the raise precondition `lastRateLimitedAtMs !== null` froze never-penalized
// tags at the default cap forever (incident: 107 consecutive successes, cap 3,
// null penalty). The fix measures the quiet window from the last penalty OR the
// last raise (a never-penalized/never-raised tag is eligible immediately).
describe('raise eligibility without a prior penalty (2026-12-05 rule)', () => {
  function seedRow(home: string, tag: string, row: ModelCapRow): void {
    const state: ModelConcurrencyState = {
      version: 1,
      savedAtMs: 1_000_000_000_000,
      groups: { [tag]: row },
    };
    writeFileSync(join(home, 'model-concurrency.json'), JSON.stringify(state));
  }

  // Test A (RED before the fix): a learned row with BOTH timestamps null is
  // raise-eligible — +1 cap after getRaiseMinRuns successes.
  it('A) never-penalized learned row gains +1 cap after min-run successes', async () => {
    const home = makeTempHome();
    let now = 1_000_000_000_000;
    _setDepsForTest({ clock: () => now });
    try {
      seedRow(home, 'never-penalized', {
        cap: 3, source: 'learned',
        lastRateLimitedAtMs: null, lastRaiseAtMs: null,
        successSinceDrop: 0, events: 0,
      });
      await noteModelRunSuccess('never-penalized', home); // 1 run < min 2
      let state = await readModelConcurrency(home);
      assert.equal(effectiveCap(state, 'never-penalized'), 3, 'one success below min runs must not raise');
      await noteModelRunSuccess('never-penalized', home); // 2 runs = min
      state = await readModelConcurrency(home);
      assert.equal(effectiveCap(state, 'never-penalized'), 4, 'min-run successes must raise a never-penalized tag');
    } finally {
      rmSync(home, { recursive: true, force: true });
      _resetForTest();
    }
  });

  // Test B: after the first raise, the next raise waits for the quiet window
  // (measured from lastRaiseAtMs), then fires.
  it('B) second raise waits for the quiet window after the first raise', async () => {
    const home = makeTempHome();
    let now = 1_000_000_000_000;
    _setDepsForTest({ clock: () => now });
    try {
      seedRow(home, 'second-raise', {
        cap: 3, source: 'learned',
        lastRateLimitedAtMs: null, lastRaiseAtMs: null,
        successSinceDrop: 0, events: 0,
      });
      await noteModelRunSuccess('second-raise', home);
      await noteModelRunSuccess('second-raise', home);
      let state = await readModelConcurrency(home);
      assert.equal(effectiveCap(state, 'second-raise'), 4);

      // Well under RAISE_QUIET_MS (1.8M ms) since the raise: min runs met, no raise.
      now += 500_000;
      await noteModelRunSuccess('second-raise', home);
      await noteModelRunSuccess('second-raise', home);
      state = await readModelConcurrency(home);
      assert.equal(effectiveCap(state, 'second-raise'), 4, 'raise must stay damped inside the quiet window');

      // Past the quiet window from lastRaiseAtMs: raises again.
      now += 1_400_000;
      await noteModelRunSuccess('second-raise', home);
      state = await readModelConcurrency(home);
      assert.equal(effectiveCap(state, 'second-raise'), 5, 'second raise fires once quiet elapses');
    } finally {
      rmSync(home, { recursive: true, force: true });
      _resetForTest();
    }
  });

  // Test C: a rate-limited row keeps the existing behavior — no raise inside
  // the quiet window measured from lastRateLimitedAtMs; penalize halves.
  it('C) rate-limited row: no raise inside quiet window; penalize halves', async () => {
    const home = makeTempHome();
    let now = 1_000_000_000_000;
    _setDepsForTest({ clock: () => now });
    try {
      seedRow(home, 'penalized', {
        cap: 2, source: 'learned',
        lastRateLimitedAtMs: now, lastRaiseAtMs: null,
        successSinceDrop: 0, events: 1,
      });
      now += 100_000;
      await noteModelRunSuccess('penalized', home);
      await noteModelRunSuccess('penalized', home);
      let state = await readModelConcurrency(home);
      assert.equal(effectiveCap(state, 'penalized'), 2, 'no raise inside the quiet window');

      await noteModelRateLimit('penalized', 120, home);
      state = await readModelConcurrency(home);
      assert.equal(effectiveCap(state, 'penalized'), 1, 'penalize halves (floor 1)');

      // Quiet window restarts from the NEW penalty: min runs met but no raise yet.
      now += 100_000;
      await noteModelRunSuccess('penalized', home);
      await noteModelRunSuccess('penalized', home);
      state = await readModelConcurrency(home);
      assert.equal(effectiveCap(state, 'penalized'), 1, 'quiet window restarts on a new penalty');

      now += 1_900_000;
      await noteModelRunSuccess('penalized', home);
      state = await readModelConcurrency(home);
      assert.equal(effectiveCap(state, 'penalized'), 2, 'raise fires after quiet from the penalty');
    } finally {
      rmSync(home, { recursive: true, force: true });
      _resetForTest();
    }
  });

  // Test D: an operator row (both timestamps null) never raises on successes.
  it('D) operator row never raises even with no prior penalty', async () => {
    const home = makeTempHome();
    let now = 1_000_000_000_000;
    _setDepsForTest({ clock: () => now });
    try {
      await setOperatorCap('op-never-raise', 3, home);
      for (let i = 0; i < 10; i++) {
        now += 1_900_000;
        await noteModelRunSuccess('op-never-raise', home);
      }
      const state = await readModelConcurrency(home);
      assert.equal(state.groups['op-never-raise'].source, 'operator');
      assert.equal(effectiveCap(state, 'op-never-raise'), 3, 'operator rows never learn');
    } finally {
      rmSync(home, { recursive: true, force: true });
      _resetForTest();
    }
  });
});

describe('new model-id tags inherit the CLI operator row', () => {
  // Seeds the state file directly: setOperatorCap clamps to PA_MODEL_CAP_MAX
  // (default 6), and the operator pin under test here is 10.
  function seedGroups(home: string, groups: Record<string, ModelCapRow>): void {
    const state: ModelConcurrencyState = {
      version: 1,
      savedAtMs: 1_000_000_000_000,
      groups,
    };
    writeFileSync(join(home, 'model-concurrency.json'), JSON.stringify(state));
  }

  function operatorRow(cap: number): ModelCapRow {
    return {
      cap, source: 'operator',
      lastRateLimitedAtMs: null, lastRaiseAtMs: null,
      successSinceDrop: 0, events: 0,
    };
  }

  function learnedRow(cap: number): ModelCapRow {
    return {
      cap, source: 'learned',
      lastRateLimitedAtMs: null, lastRaiseAtMs: null,
      successSinceDrop: 0, events: 0,
    };
  }

  it('a) effectiveCap inherits the CLI operator cap for a new resolved model-id tag', async () => {
    const home = makeTempHome();
    try {
      seedGroups(home, { 'claude-default': operatorRow(10) });
      const state = await readModelConcurrency(home);
      assert.equal(state.groups['claude-default'].cap, 10);
      assert.equal(effectiveCap(state, 'claude-claude-opus-5-5'), 10);
    } finally {
      rmSync(home, { recursive: true, force: true });
    }
  });

  it('b) claimModelSlot honours the inherited cap: 5 concurrent claims under operator cap 10', async () => {
    const home = makeTempHome();
    const claims: ModelSlotClaim[] = [];
    try {
      seedGroups(home, { 'claude-default': operatorRow(10) });
      for (let i = 0; i < 5; i++) {
        const claim = await claimModelSlot('claude-claude-opus-5-5', {
          writer: `w${i}`, waitMs: 200, home,
        });
        assert.ok(claim !== null, `claim ${i + 1} of 5 must succeed under the inherited cap 10`);
        claims.push(claim);
      }
    } finally {
      for (const c of claims) releaseModelSlot(c);
      rmSync(home, { recursive: true, force: true });
    }
  });

  it('c) noteModelRunSuccess keeps the inherited operator cap (never a learned default row)', async () => {
    const home = makeTempHome();
    try {
      seedGroups(home, { 'claude-default': operatorRow(10) });
      await noteModelRunSuccess('claude-claude-opus-5-5', home);
      const state = await readModelConcurrency(home);
      assert.equal(effectiveCap(state, 'claude-claude-opus-5-5'), 10);
      const row = state.groups['claude-claude-opus-5-5'];
      if (row) {
        assert.equal(row.source, 'operator');
        assert.equal(row.cap, 10);
      }
    } finally {
      rmSync(home, { recursive: true, force: true });
    }
  });

  it('d) noteModelRateLimit on a new tag never halves the inherited operator cap', async () => {
    const home = makeTempHome();
    try {
      seedGroups(home, { 'claude-default': operatorRow(10) });
      await noteModelRateLimit('claude-claude-opus-5-5', null, home);
      const state = await readModelConcurrency(home);
      assert.equal(effectiveCap(state, 'claude-claude-opus-5-5'), 10);
    } finally {
      rmSync(home, { recursive: true, force: true });
    }
  });

  it('e) inheritance respects the cli boundary and operator-only sources', async () => {
    const home = makeTempHome();
    try {
      seedGroups(home, { 'claude-default': operatorRow(10) });
      let state = await readModelConcurrency(home);
      assert.equal(effectiveCap(state, 'zclaude-glm-9'), 3, 'another cli never inherits the claude- prefix');
      assert.equal(effectiveCap(state, 'claudex-foo'), 3, 'prefix match ends at the dash boundary');
      seedGroups(home, { 'claude-default': learnedRow(10) });
      state = await readModelConcurrency(home);
      assert.equal(effectiveCap(state, 'claude-x'), 3, 'learned rows are never inherited');
    } finally {
      rmSync(home, { recursive: true, force: true });
    }
  });

  it('f) an existing row wins over the inherited operator row', async () => {
    const home = makeTempHome();
    try {
      seedGroups(home, {
        'claude-default': operatorRow(10),
        'claude-claude-sonnet-5-5': learnedRow(2),
      });
      const state = await readModelConcurrency(home);
      assert.equal(effectiveCap(state, 'claude-claude-sonnet-5-5'), 2);
    } finally {
      rmSync(home, { recursive: true, force: true });
    }
  });
});