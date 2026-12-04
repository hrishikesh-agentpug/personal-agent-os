// Routing-policy-as-prose WP-RP1 config-surface tests (2026-09-30,
// plans/2026-09-30-routing-policy-as-prose-SPEC.md §2.1 + §4.4). Covers the
// four new parsers (policy / scoring / profiles / worker quota) driven through
// the REAL `parseConfigText` entry point over real YAML text — never a
// hand-built object — plus the `parseConfigTextCapturingWarnings` collector
// seam that later WPs (compile/decide) assert against. PC1-PC5 are the spec's
// named cases; each W1-W11 warn is asserted BYTE-EXACT.

import { describe, it, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { loadConfig, parseConfigText, parseConfigTextCapturingWarnings } from '../src/config.js';
import type { PaConfig } from '../src/types.js';

// Fixture times are not used here (pure parsing); fixture ids follow §1:
// worker names wa/wb/wc, model ids ma/mb/mc are NOT needed by these cases.
const POLICY_YAML = `model_router:
  policy:
    enabled: true
    path: D:/tmp/routing-policy.md
    auto_apply: false
    tap_required: [ban, manual_only, priority]
    undo_retention_days: 7
    compile_worker: wc
    compile_timeout_minutes: 30
  scoring:
    weights: { fit: 0.25, p: 0.35, headroom: 0.15, rank: 0.25 }
    min_headroom: 0.1
    unknown_headroom: 0.5
    prefer:
      - { worker: wa, tiers: [standard], bias: 0.15 }
  profiles:
    research_weekday: 0
    max_age_days: 45
    min_samples: 20
    window_days: 14
workers:
  - name: wa
    command: echo
    args: []
    check: "true"
    rate_limit_patterns: []
    priority: 1
    quota:
      enabled: true
      source: zai
      poll_every_minutes: 15
      credential_env: ZHIPU_API_KEY
  - name: wb
    command: echo
    args: []
    check: "true"
    rate_limit_patterns: []
    priority: 2
    quota:
      source: estimate
      plan:
        - { window: 7d, limit: 1200, unit: wall_minutes, reset: rolling }
`;

const PLAIN_YAML = `model_router:
  table: []
workers:
  - name: wa
    command: echo
    args: []
    check: "true"
    rate_limit_patterns: []
    priority: 1
`;

let tempHome = '';

beforeEach(() => {
  tempHome = mkdtempSync(join(tmpdir(), 'model-router-policy-config-'));
  process.env.PA_HOME = tempHome;
});

afterEach(() => {
  try { rmSync(tempHome, { recursive: true, force: true }); } catch { /* scratch */ }
  delete process.env.PA_HOME;
});

/** A minimal-but-valid config wrapping the given model_router YAML text. */
function withWorkers(mr: string): string {
  return `${mr}\nworkers:\n  - name: wa\n    command: echo\n    args: []\n    check: "true"\n    rate_limit_patterns: []\n    priority: 1\n`;
}

describe('PC1: the full §2.1 example parses every field', () => {
  it('policy / scoring / profiles / worker quota all land with the stated types', () => {
    const cfg = parseConfigText(POLICY_YAML, 'X:/p.yaml');
    const mr = cfg.model_router!;
    assert.deepEqual(mr.policy, {
      enabled: true,
      path: 'D:/tmp/routing-policy.md',
      auto_apply: false,
      tap_required: ['ban', 'manual_only', 'priority'],
      undo_retention_days: 7,
      compile_worker: 'wc',
      compile_timeout_minutes: 30,
    });
    assert.deepEqual(mr.scoring!.weights, { fit: 0.25, p: 0.35, headroom: 0.15, rank: 0.25 });
    assert.equal(mr.scoring!.unknown_headroom, 0.5);
    assert.deepEqual(mr.scoring!.prefer, [{ worker: 'wa', tiers: ['standard'], bias: 0.15 }]);
    // min_headroom is stored NORMALIZED: a bare number n parses to { default: n }.
    assert.deepEqual(mr.scoring!.min_headroom, { default: 0.1 });
    assert.deepEqual(mr.profiles, {
      research_weekday: 0,
      max_age_days: 45,
      min_samples: 20,
      window_days: 14,
    });
    const wa = cfg.workers.find(w => w.name === 'wa')!;
    assert.deepEqual(wa.quota, {
      enabled: true,
      source: 'zai',
      poll_every_minutes: 15,
      credential_env: 'ZHIPU_API_KEY',
    });
    const wb = cfg.workers.find(w => w.name === 'wb')!;
    assert.deepEqual(wb.quota, {
      source: 'estimate',
      plan: [{ window: '7d', limit: 1200, unit: 'wall_minutes', reset: 'rolling' }],
    });
  });
});

describe('PC2: each W1-W11 condition warns byte-exact and drops the field', () => {
  function warnsFor(yaml: string): { config: PaConfig; warnings: string[] } {
    return parseConfigTextCapturingWarnings(withWorkers(yaml), 'X:/p.yaml');
  }

  it('W1: policy not a mapping', () => {
    const { config, warnings } = warnsFor(`model_router:\n  policy: 42\n`);
    assert.equal('policy' in (config.model_router ?? {}), false);
    assert.deepEqual(warnings, [
      '[config] model_router.policy must be a mapping; dropping it (routing policy off)',
    ]);
  });

  it('W2: policy.enabled / policy.auto_apply not boolean', () => {
    const { config, warnings } = warnsFor(
      `model_router:\n  policy:\n    enabled: true\n    auto_apply: 'yes'\n`,
    );
    assert.deepEqual(config.model_router?.policy, { enabled: true });
    assert.deepEqual(warnings, [
      '[config] model_router.policy.auto_apply must be a boolean; dropping the field',
    ]);
    const badEnabled = warnsFor(`model_router:\n  policy:\n    enabled: 'yes'\n`);
    assert.equal('policy' in (badEnabled.config.model_router ?? {}), false);
    assert.deepEqual(badEnabled.warnings, [
      '[config] model_router.policy.enabled must be a boolean; dropping the field',
    ]);
  });

  it('W3: policy.path not a non-empty string', () => {
    const { config, warnings } = warnsFor(
      `model_router:\n  policy:\n    enabled: true\n    path: 42\n`,
    );
    assert.deepEqual(config.model_router?.policy, { enabled: true });
    assert.deepEqual(warnings, [
      '[config] model_router.policy.path must be a non-empty string; dropping the field (default <PA_HOME>/routing-policy.md)',
    ]);
    const empty = warnsFor(`model_router:\n  policy:\n    path: ''\n`);
    assert.equal('policy' in (empty.config.model_router ?? {}), false);
    assert.deepEqual(empty.warnings, [
      '[config] model_router.policy.path must be a non-empty string; dropping the field (default <PA_HOME>/routing-policy.md)',
    ]);
  });

  it('W4: tap_required with an unknown class drops the bad entries, keeps the good', () => {
    const { config, warnings } = warnsFor(
      `model_router:\n  policy:\n    tap_required: [ban, bogus, priority]\n`,
    );
    assert.deepEqual(config.model_router?.policy, { tap_required: ['ban', 'priority'] });
    assert.deepEqual(warnings, [
      '[config] model_router.policy.tap_required entries must be one of ban, manual_only, priority, demote, table, scoring, effort, zai_workers, peak_window; dropping the bad entries',
    ]);
    // An explicitly EMPTY array is valid and must SURVIVE: absent vs empty
    // differ (absent re-applies the ban/manual_only/priority default at use
    // time), so `tap_required: []` + auto_apply means "nothing ever waits".
    const empty = warnsFor(`model_router:\n  policy:\n    enabled: true\n    tap_required: []\n`);
    assert.deepEqual(empty.config.model_router?.policy, { enabled: true, tap_required: [] });
    assert.deepEqual(empty.warnings, []);
  });

  it('W5: each integer knob out of range warns with its own lo-hi', () => {
    const { config, warnings } = warnsFor(
      `model_router:\n  policy:\n    undo_retention_days: 0\n    compile_timeout_minutes: 4\n  profiles:\n    research_weekday: 7\n    max_age_days: 0\n    min_samples: 0\n    window_days: 0\n`,
    );
    assert.equal('policy' in (config.model_router ?? {}), false);
    assert.equal('profiles' in (config.model_router ?? {}), false);
    assert.deepEqual(warnings, [
      '[config] model_router.policy.undo_retention_days must be an integer 1-90; dropping the field',
      '[config] model_router.policy.compile_timeout_minutes must be an integer 5-180; dropping the field',
      '[config] model_router.profiles.research_weekday must be an integer 0-6; dropping the field',
      '[config] model_router.profiles.max_age_days must be an integer 1-365; dropping the field',
      '[config] model_router.profiles.min_samples must be an integer 1-10000; dropping the field',
      '[config] model_router.profiles.window_days must be an integer 1-90; dropping the field',
    ]);
    // A boolean is present-but-wrong-typed: Number(true) would coerce to 1 and
    // silently land inside most ranges — it warns and drops instead.
    const bool = warnsFor(`model_router:\n  policy:\n    undo_retention_days: true\n`);
    assert.equal('policy' in (bool.config.model_router ?? {}), false);
    assert.deepEqual(bool.warnings, [
      '[config] model_router.policy.undo_retention_days must be an integer 1-90; dropping the field',
    ]);
  });

  it('W7: a weight / headroom number outside 0-1', () => {
    const { config, warnings } = warnsFor(
      `model_router:\n  scoring:\n    weights: { fit: 1.5, p: 0.35 }\n    unknown_headroom: -0.1\n    min_headroom:\n      default: 2\n`,
    );
    assert.deepEqual(config.model_router?.scoring, {
      weights: { p: 0.35 },
    });
    assert.equal('min_headroom' in (config.model_router?.scoring ?? {}), false,
      'an all-invalid min_headroom mapping drops the whole sub-object');
    assert.deepEqual(warnings, [
      '[config] model_router.scoring.weights.fit must be a number 0-1; dropping it',
      '[config] model_router.scoring.min_headroom.default must be a number 0-1; dropping it',
      '[config] model_router.scoring.unknown_headroom must be a number 0-1; dropping it',
    ]);
    // A bare min_headroom number out of range warns on the bare field path.
    const bare = warnsFor(`model_router:\n  scoring:\n    min_headroom: 2\n`);
    assert.deepEqual(bare.warnings, [
      '[config] model_router.scoring.min_headroom must be a number 0-1; dropping it',
    ]);
    // A boolean must never coerce (true → 1 would silently set a 100%
    // headroom floor): wrong-typed, warned, dropped.
    const bool = warnsFor(`model_router:\n  scoring:\n    min_headroom: true\n`);
    assert.equal('scoring' in (bool.config.model_router ?? {}), false);
    assert.deepEqual(bool.warnings, [
      '[config] model_router.scoring.min_headroom must be a number 0-1; dropping it',
    ]);
  });

  it('W8: a prefer entry without a worker name is malformed', () => {
    const { config, warnings } = warnsFor(
      `model_router:\n  scoring:\n    prefer:\n      - { tiers: [standard] }\n      - 'nope'\n`,
    );
    assert.equal('scoring' in (config.model_router ?? {}), false);
    assert.deepEqual(warnings, [
      '[config] model_router.scoring.prefer entries need a worker name (tiers and bias optional); dropping the bad entries',
    ]);
  });

  it('W9: quota not a mapping, or a bad source — both drop the quota', () => {
    const noMap = parseConfigTextCapturingWarnings(
      `workers:\n  - name: wa\n    command: echo\n    args: []\n    check: "true"\n    rate_limit_patterns: []\n    quota: 42\n`,
      'X:/p.yaml',
    );
    const wa = noMap.config.workers.find(w => w.name === 'wa')!;
    assert.equal('quota' in wa, false);
    assert.deepEqual(noMap.warnings, [
      "[config] worker 'wa': quota must be a mapping with source zai, claude-oauth, agy-usage, devin-usage, codex-stream, codex-app-server, estimate or none; dropping it",
    ]);
    const badSource = parseConfigTextCapturingWarnings(
      `workers:\n  - name: wb\n    command: echo\n    args: []\n    check: "true"\n    rate_limit_patterns: []\n    quota:\n      source: crystal-ball\n`,
      'X:/p.yaml',
    );
    const wb = badSource.config.workers.find(w => w.name === 'wb')!;
    assert.equal('quota' in wb, false);
    assert.deepEqual(badSource.warnings, [
      "[config] worker 'wb': quota must be a mapping with source zai, claude-oauth, agy-usage, devin-usage, codex-stream, codex-app-server, estimate or none; dropping it",
    ]);
  });

  it('W10: a malformed plan entry drops the bad entries, keeps the good', () => {
    const { config, warnings } = parseConfigTextCapturingWarnings(
      `workers:\n  - name: wb\n    command: echo\n    args: []\n    check: "true"\n    rate_limit_patterns: []\n    quota:\n      source: estimate\n      plan:\n        - { window: 7x, limit: 1200, unit: wall_minutes, reset: rolling }\n        - { window: 1d, limit: -1, unit: wall_minutes, reset: rolling }\n        - { window: 1d, limit: 5, unit: bogus, reset: rolling }\n        - { window: 1d, limit: 5, unit: tokens, reset: whenever }\n        - { window: 1d, limit: 5, unit: tokens, reset: rolling }\n`,
      'X:/p.yaml',
    );
    const wb = config.workers.find(w => w.name === 'wb')!;
    assert.deepEqual(wb.quota, {
      source: 'estimate',
      plan: [{ window: '1d', limit: 5, unit: 'tokens', reset: 'rolling' }],
    });
    assert.deepEqual(warnings, [
      "[config] worker 'wb': quota.plan entries need window (<n>m|<n>h|<n>d), a positive limit, unit dispatches|wall_minutes|tokens and reset rolling|weekly:<0-6>@<HH>|monthly:<1-28>@<HH>; dropping the bad entries",
    ]);
  });

  it('W12: quota.pool valid values survive, invalid warns and drops', () => {
    const validGemini = parseConfigTextCapturingWarnings(
      `workers:\n  - name: wa\n    command: echo\n    args: []\n    check: "true"\n    rate_limit_patterns: []\n    quota:\n      source: agy-usage\n      pool: gemini\n`,
      'X:/p.yaml',
    );
    const wa = validGemini.config.workers.find(w => w.name === 'wa')!;
    assert.equal(wa.quota?.pool, 'gemini');
    assert.deepEqual(validGemini.warnings, []);

    const valid3p = parseConfigTextCapturingWarnings(
      `workers:\n  - name: wb\n    command: echo\n    args: []\n    check: "true"\n    rate_limit_patterns: []\n    quota:\n      source: agy-usage\n      pool: 3p\n`,
      'X:/p.yaml',
    );
    const wb = valid3p.config.workers.find(w => w.name === 'wb')!;
    assert.equal(wb.quota?.pool, '3p');
    assert.deepEqual(valid3p.warnings, []);

    const invalid = parseConfigTextCapturingWarnings(
      `workers:\n  - name: wc\n    command: echo\n    args: []\n    check: "true"\n    rate_limit_patterns: []\n    quota:\n      source: agy-usage\n      pool: banana\n`,
      'X:/p.yaml',
    );
    const wc = invalid.config.workers.find(w => w.name === 'wc')!;
    assert.equal('pool' in (wc.quota ?? {}), false);
    assert.deepEqual(invalid.warnings, [
      "[config] worker 'wc': quota.pool must be 'gemini' or '3p'; dropping the field",
    ]);
  });

  // Devin usage (2026-11-15): the source has NO default command (the CLI's
  // `/usage` is interactive-only; a guessed `-p` form may run a billed turn),
  // so a block without one drops whole, with a warn — never a silent no-op poll.
  it('W13: devin-usage keeps an explicit command; without one the whole quota drops', () => {
    const withCmd = parseConfigTextCapturingWarnings(
      `workers:\n  - name: devin\n    command: devin\n    args: []\n    check: "true"\n    rate_limit_patterns: []\n    quota:\n      source: devin-usage\n      command: [sh, /opt/devin-usage.sh]\n      poll_every_minutes: 30\n`,
      'X:/p.yaml',
    );
    const dv = withCmd.config.workers.find(w => w.name === 'devin')!;
    assert.deepEqual(dv.quota, { source: 'devin-usage', command: ['sh', '/opt/devin-usage.sh'], poll_every_minutes: 30 });
    assert.deepEqual(withCmd.warnings, []);

    const noCmd = parseConfigTextCapturingWarnings(
      `workers:\n  - name: devin\n    command: devin\n    args: []\n    check: "true"\n    rate_limit_patterns: []\n    quota:\n      source: devin-usage\n`,
      'X:/p.yaml',
    );
    const dn = noCmd.config.workers.find(w => w.name === 'devin')!;
    assert.equal('quota' in dn, false);
    assert.deepEqual(noCmd.warnings, [
      "[config] worker 'devin': quota source devin-usage needs a command (argv list that prints the Devin usage status line); dropping it",
    ]);
  });
});

describe('PC3: parseConfigText throws with the given sourcePath', () => {
  it("Invalid config: 'workers' must be an array in X:/p.yaml", () => {
    assert.throws(
      () => parseConfigText('model_router:\n  table: []\n', 'X:/p.yaml'),
      (err: Error) =>
        err.message === `Invalid config: 'workers' must be an array in X:/p.yaml`,
    );
  });
});

describe('PC4: loadConfig under a temp PA_HOME equals parseConfigText', () => {
  it('the real reader and the pure parser agree byte-for-byte', async () => {
    writeFileSync(join(tempHome, 'config.yaml'), POLICY_YAML, 'utf8');
    const loaded = await loadConfig();
    const parsed = parseConfigText(POLICY_YAML, join(tempHome, 'config.yaml'));
    assert.deepEqual(loaded, parsed);
  });
});

describe('PC5: a config with none of the new keys has none of the new fields', () => {
  it('model_router carries no policy/scoring/profiles; workers carry no quota', () => {
    const cfg = parseConfigText(PLAIN_YAML, 'X:/p.yaml');
    const mr = cfg.model_router!;
    assert.equal('policy' in mr, false);
    assert.equal('scoring' in mr, false);
    assert.equal('profiles' in mr, false);
    for (const w of cfg.workers) {
      assert.equal('quota' in w, false, `worker ${w.name} must have no quota key`);
    }
  });
});

describe('parseConfigTextCapturingWarnings harness semantics', () => {
  it('collects [config] lines and restores console.warn even when the parse throws', () => {
    const origWarn = console.warn;
    let thrown = false;
    try {
      const result = parseConfigTextCapturingWarnings(
        withWorkers(`model_router:\n  policy: 42\n`),
        'X:/p.yaml',
      );
      assert.equal(result.warnings.length, 1);
      assert.ok(result.warnings[0].startsWith('[config] '));
      // A clean parse collects nothing.
      const clean = parseConfigTextCapturingWarnings(PLAIN_YAML, 'X:/p.yaml');
      assert.deepEqual(clean.warnings, []);
      assert.throws(() => parseConfigTextCapturingWarnings('no workers here', 'X:/p.yaml'));
    } catch (err) {
      thrown = true;
      throw err;
    } finally {
      assert.equal(console.warn, origWarn, 'console.warn must be restored in finally');
      assert.equal(thrown, false);
    }
  });
});
