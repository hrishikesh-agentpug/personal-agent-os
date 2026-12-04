// Rung-3 fail-open worker picker tests (unified-routing-brain phase 0,
// WP-0C, §3.3). Pure function — no externals to stub.

import './test-env-guard.js';
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { floorChain, pickFloorWorker } from '../src/lib/model-router/floor.js';
import type { FloorHealth, FloorInput } from '../src/lib/model-router/floor.js';
import type { ModelRouterPolicyRow, WorkerConfig } from '../src/types.js';
import type { ModelCatalogFile } from '../src/lib/model-catalog.js';
import type { ModelPrefs } from '../src/model-prefs.js';
import type { ModelResolutionDeps } from '../src/lib/model-router/model-resolution.js';
import { loadModelResolutionDeps } from '../src/lib/model-router/model-resolution.js';
import { resolveFloorChain } from '../src/lib/model-router/ladder.js';
import { pickJudgeWorker } from '../src/lib/model-router/judge-run.js';
import { decideSkillDispatch } from '../src/lib/model-router/skill-dispatch.js';
import { resetRedactCache } from '../src/lib/redact.js';
import { flushLog } from '../src/lib/log.js';
import type { TypeSafeRequest, TypeSafeResult } from '../src/lib/typesafe-client.js';

function row(worker: string, model?: string): ModelRouterPolicyRow {
  return { worker, ...(model ? { model } : {}), max_tier: 'quick_lookup', max_score: 3 };
}

function healthy(): FloorHealth {
  return { isCoolingDown: false, consecutiveFailures: 0 };
}

function healthOf(entries: Record<string, FloorHealth>): Map<string, FloorHealth> {
  return new Map(Object.entries(entries));
}

describe('model-router floor (rung-3 picker)', () => {
  it('known-bad: manual_only row is skipped (today\'s pickFallbackWorker would pick it)', () => {
    const table = [row('agy'), row('devin'), row('zclaude')];
    const workers = [
      { name: 'agy', manual_only: true },
      { name: 'devin' },
      { name: 'zclaude' },
    ];
    const health = healthOf({ agy: healthy(), devin: healthy(), zclaude: healthy() });
    const pick = pickFloorWorker({ table, workers, health });
    assert.deepEqual(pick, { worker: 'devin' });
  });

  it('cooling workers are skipped', () => {
    const table = [row('agy'), row('zclaude')];
    const workers = [{ name: 'agy' }, { name: 'zclaude' }];
    const health = healthOf({ agy: { isCoolingDown: true, consecutiveFailures: 0 }, zclaude: healthy() });
    assert.deepEqual(pickFloorWorker({ table, workers, health }), { worker: 'zclaude' });
  });

  it('streak>0 workers are skipped', () => {
    const table = [row('agy'), row('zclaude')];
    const workers = [{ name: 'agy' }, { name: 'zclaude' }];
    const health = healthOf({ agy: { isCoolingDown: false, consecutiveFailures: 2 }, zclaude: healthy() });
    assert.deepEqual(pickFloorWorker({ table, workers, health }), { worker: 'zclaude' });
  });

  it('missing health entry (unknown) is skipped', () => {
    const table = [row('agy'), row('zclaude')];
    const workers = [{ name: 'agy' }, { name: 'zclaude' }];
    const health = healthOf({ zclaude: healthy() });
    assert.deepEqual(pickFloorWorker({ table, workers, health }), { worker: 'zclaude' });
  });

  it('a table row whose worker is not a config member is skipped', () => {
    const table = [row('unlisted'), row('zclaude')];
    const workers = [{ name: 'zclaude' }];
    const health = healthOf({ unlisted: healthy(), zclaude: healthy() });
    assert.deepEqual(pickFloorWorker({ table, workers, health }), { worker: 'zclaude' });
  });

  it('dedupe keeps the first surviving row\'s model', () => {
    const table = [row('agy', 'agy-model-1'), row('agy', 'agy-model-2')];
    const workers = [{ name: 'agy' }];
    const health = healthOf({ agy: healthy() });
    assert.deepEqual(floorChain({ table, workers, health }), [{ worker: 'agy', model: 'agy-model-1' }]);
  });

  it('demote partition is stable: demoted workers move to the tail, kept order otherwise', () => {
    const table = [row('zclaude'), row('agy'), row('codex')];
    const workers = [{ name: 'zclaude' }, { name: 'agy' }, { name: 'codex' }];
    const health = healthOf({ zclaude: healthy(), agy: healthy(), codex: healthy() });
    const chain = floorChain({ table, workers, health, demoted: new Set(['zclaude']) });
    assert.deepEqual(chain, [{ worker: 'agy' }, { worker: 'codex' }, { worker: 'zclaude' }]);
  });

  it('a banned worker is removed outright, never merely demoted', () => {
    const table = [row('agy'), row('zclaude')];
    const workers = [{ name: 'agy' }, { name: 'zclaude' }];
    const health = healthOf({ agy: healthy(), zclaude: healthy() });
    const chain = floorChain({ table, workers, health, banned: new Set(['agy']) });
    assert.deepEqual(chain, [{ worker: 'zclaude' }]);
  });

  it('empty table is the empty chain / undefined pick', () => {
    assert.deepEqual(floorChain({ table: [], workers: [], health: new Map() }), []);
    assert.equal(pickFloorWorker({ table: [], workers: [], health: new Map() }), undefined);
  });

  it('all-ineligible table is the empty chain / undefined pick', () => {
    const table = [row('agy', 'x')];
    const workers = [{ name: 'agy', manual_only: true }];
    const health = healthOf({ agy: healthy() });
    assert.deepEqual(floorChain({ table, workers, health }), []);
    assert.equal(pickFloorWorker({ table, workers, health }), undefined);
  });
});

// ---------------------------------------------------------------------------

describe('model-router floor — the resolution seam (SPEC 2026-10-29 WP1)', () => {
  // zclaude: live lineup with an aliased context-window variant + a fast
  // variant; default is the deep-reasoning model (glm-5.3).
  const catalog: ModelCatalogFile = {
    version: 1,
    generatedAt: '2026-10-29T00:00:00Z',
    workers: {
      zclaude: {
        live: ['glm-5.3', 'glm-5.3[1m]', 'glm-5.3-flash'],
        source: 'test',
        probed: true,
        default: 'glm-5.3',
        aliases: ['glm-5.3[1m]'],
      },
    },
    deprecated: {},
  };
  function seamDeps(prefs: ModelPrefs): ModelResolutionDeps {
    return { catalog, prefs, runtime: null };
  }
  const baseInput = (): FloorInput => ({
    table: [row('zclaude', 'row-model')],
    workers: [{ name: 'zclaude' }],
    health: healthOf({ zclaude: healthy() }),
  });

  it('with a catalog+prefs, the catalog default beats the table row model', () => {
    assert.deepEqual(
      floorChain(baseInput(), seamDeps({ cli: {}, model: {} })),
      [{ worker: 'zclaude', model: 'glm-5.3' }],
      'catalog default wins over the inert row column',
    );
  });

  it('a prefs-disabled default falls to the next candidate (score 3 arm)', () => {
    assert.deepEqual(
      floorChain(baseInput(), seamDeps({ cli: {}, model: { 'zclaude/glm-5.3': false } })),
      [{ worker: 'zclaude', model: 'glm-5.3-flash' }],
      'disabled default excluded; candidates[0] wins',
    );
  });

  it('no deps => the table row model is kept (R0 compat pin, byte-identical)', () => {
    assert.deepEqual(
      floorChain(baseInput()),
      [{ worker: 'zclaude', model: 'row-model' }],
      'deps absent => R0 => row.model',
    );
  });
});

// ---------------------------------------------------------------------------

/**
 * WP1.5 wiring tests: the PRODUCTION entry points (ladder's resolveFloorChain,
 * judge-run's pickJudgeWorker, skill-dispatch's decideSkillDispatch with the
 * REAL routeTurn) must consult the seam themselves — each builds
 * loadModelResolutionDeps() from PA_HOME once per dispatch. The fixture is a
 * temp PA_HOME with the zclaude catalog ON DISK (the real producer shape);
 * NO real spawns: health and availability are stubbed, the ask is canned, and
 * decideSkillDispatch only DECIDES (runWithFailover is never reached).
 */
describe('model-router floor — production wiring (SPEC 2026-10-29 WP1.5)', () => {
  const CATALOG: ModelCatalogFile = {
    version: 1,
    generatedAt: '2026-10-29T00:00:00Z',
    workers: {
      zclaude: {
        live: ['glm-5.3', 'glm-5.3[1m]', 'glm-5.3-flash'],
        source: 'test',
        probed: true,
        default: 'glm-5.3',
        aliases: ['glm-5.3[1m]'],
      },
    },
    deprecated: {},
  };

  let savedHome: string | undefined;

  /** Redirect PA_HOME at a fresh temp dir; withCatalog writes the producer fixture. */
  function tempHome(withCatalog: boolean): string {
    savedHome = process.env.PA_HOME;
    const home = mkdtempSync(join(tmpdir(), 'pa-floor-wiring-'));
    writeFileSync(join(home, 'secrets.env'), '', 'utf8');
    if (withCatalog) writeFileSync(join(home, 'model-catalog.json'), JSON.stringify(CATALOG), 'utf8');
    process.env.PA_HOME = home;
    resetRedactCache();
    return home;
  }

  function restoreHome(home: string): void {
    if (savedHome === undefined) delete process.env.PA_HOME;
    else process.env.PA_HOME = savedHome;
    rmSync(home, { recursive: true, force: true });
    resetRedactCache();
  }

  const healthyOf = (): Map<string, FloorHealth> => healthOf({ zclaude: healthy() });
  /** Only `name` matters for these seams; decideSkillDispatch's config type
   *  carries the full WorkerConfig shape, hence the narrowing cast. */
  const workers = [{ name: 'zclaude' }] as unknown as WorkerConfig[];
  /** A row the standard/score-3 classification can actually pick (fits tier+score). */
  const routableRow = (): ModelRouterPolicyRow => ({
    worker: 'zclaude',
    model: 'row-model',
    max_tier: 'rich_toolchain',
    max_score: 5,
  });

  it('resolveFloorChain (ladder entry) with a catalog fixture picks the seam model', async () => {
    const home = tempHome(true);
    try {
      const chain = await resolveFloorChain(
        { model_router: { table: [routableRow()] }, workers },
        new Date(),
        { healthFn: async () => healthyOf() },
      );
      assert.deepEqual(
        chain,
        [{ worker: 'zclaude', model: 'glm-5.3' }],
        'needs undefined => R3 default arm => enabled catalog default, not the row column',
      );
    } finally {
      restoreHome(home);
    }
  });

  it('resolveFloorChain with NO catalog file falls back to the row model (R0 compat pin)', async () => {
    const home = tempHome(false);
    try {
      const chain = await resolveFloorChain(
        { model_router: { table: [routableRow()] }, workers },
        new Date(),
        { healthFn: async () => healthyOf() },
      );
      assert.deepEqual(
        chain,
        [{ worker: 'zclaude', model: 'row-model' }],
        'deps default => R0 => row.model (byte-identical floor)',
      );
    } finally {
      restoreHome(home);
    }
  });

  it('pickJudgeWorker (judge-run entry) with a catalog fixture picks the seam model', () => {
    const home = tempHome(true);
    try {
      const pick = pickJudgeWorker({
        judge: { timeout_ms: 1000, max_concurrent: 1 },
        table: [routableRow()],
        workers,
        health: healthyOf(),
      });
      assert.deepEqual(
        pick,
        { worker: 'zclaude', model: 'glm-5.3' },
        'the judge dispatch is real work: its floor-pick model rides the seam',
      );
    } finally {
      restoreHome(home);
    }
  });

  it('pickJudgeWorker with NO catalog file falls back to the row model (R0 compat pin)', () => {
    const home = tempHome(false);
    try {
      const pick = pickJudgeWorker({
        judge: { timeout_ms: 1000, max_concurrent: 1 },
        table: [routableRow()],
        workers,
        health: healthyOf(),
      });
      assert.deepEqual(pick, { worker: 'zclaude', model: 'row-model' }, 'R0 => row.model');
    } finally {
      restoreHome(home);
    }
  });

  /** Canned ask: tier standard / score 3 / chain zclaude, built FROM the request
   *  so the mock cannot drift from the ask shape (parity-e2e precedent). */
  async function wiringAsk(req: TypeSafeRequest): Promise<TypeSafeResult> {
    const answers: Record<string, unknown> = {};
    for (const [id, q] of Object.entries(req.questions ?? {})) {
      if (q?.type !== 'choice') {
        answers[id] = { noul: 0.5 };
        continue;
      }
      const options = Object.keys((q as { criteria?: Record<string, unknown> }).criteria ?? {});
      if (options.length === 0) continue;
      if (id === 'tier') {
        const choice = options.includes('standard') ? 'standard' : options[0];
        answers.tier = { type: 'choice', choice, probabilities: { [choice]: 0.9 }, confidence: 0.9 };
        continue;
      }
      if (id === 'score') {
        const choice = options.includes('3') ? '3' : options[0];
        answers.score = { type: 'choice', choice, probabilities: { [choice]: 0.9 }, confidence: 0.9 };
        continue;
      }
      if (id === 'chain') {
        const choice = options.includes('zclaude') ? 'zclaude' : options[0];
        answers.chain = { type: 'choice', choice, probabilities: { [choice]: 0.9 }, confidence: 0.9 };
        continue;
      }
      answers[id] = { type: 'choice', choice: options[0], probabilities: { [options[0]]: 0.5 }, confidence: 0.5 };
    }
    return {
      ok: true,
      answers,
      usage: { inputTokens: 1, outputTokens: 1 },
      latencyMs: 1,
      status: 200,
      retries: 0,
    } as TypeSafeResult;
  }

  it('decideSkillDispatch (skill entry, REAL routeTurn) with a catalog fixture routes the seam model', async () => {
    const home = tempHome(true);
    try {
      const decision = await decideSkillDispatch({
        skillName: 'wp15-wiring',
        frontmatter: {},
        body: 'wiring probe for the floor seam',
        config: {
          workers,
          model_router: {
            shadow_path: join(home, 'shadow.jsonl'),
            table: [routableRow()],
          },
        },
        now: new Date(),
        ask: wiringAsk,
        availability: async () => true,
        healthFn: async () => healthyOf(),
      });
      assert.equal(decision.decision, 'router', `expected a routed decision, got: ${decision.reason}`);
      // Per-hop projected effort rides the hop row since the failover-attribution wave.
      assert.deepEqual(
        decision.bag?.hops,
        [{ worker: 'zclaude', model: 'glm-5.3', effort: 'medium' }],
        'the routed hop model comes from the seam (catalog default), not the table column',
      );
    } finally {
      await flushLog();
      restoreHome(home);
    }
  });

  it('decideSkillDispatch with NO catalog file keeps the table row model (R0 compat pin)', async () => {
    const home = tempHome(false);
    try {
      const decision = await decideSkillDispatch({
        skillName: 'wp15-wiring-nc',
        frontmatter: {},
        body: 'wiring probe for the floor seam (no catalog)',
        config: {
          workers,
          model_router: {
            shadow_path: join(home, 'shadow.jsonl'),
            table: [routableRow()],
          },
        },
        now: new Date(),
        ask: wiringAsk,
        availability: async () => true,
        healthFn: async () => healthyOf(),
      });
      assert.equal(decision.decision, 'router', `expected a routed decision, got: ${decision.reason}`);
      // Per-hop projected effort rides the hop row since the failover-attribution wave.
      assert.deepEqual(
        decision.bag?.hops,
        [{ worker: 'zclaude', model: 'row-model', effort: 'medium' }],
        'deps default => R0 => the table row model rides',
      );
    } finally {
      await flushLog();
      restoreHome(home);
    }
  });
});

// ---------------------------------------------------------------------------

// WP-B (2026-11-04 incident): the rung-3 floor must not fall back onto a
// worker whose CLI the operator switched OFF in Model Settings
// (`model-prefs.json` `cli.<name>: false`). The floor's own order and
// fail-open determinism stay untouched — this is one more eligibility
// filter, checked only when deps carries prefs (every production entry
// point passes loadModelResolutionDeps()).
describe('model-router floor — the CLI toggle (WP-B, 2026-11-04 incident)', () => {
  let savedHome: string | undefined;

  function tempHome(withPrefs: boolean): string {
    savedHome = process.env.PA_HOME;
    const home = mkdtempSync(join(tmpdir(), 'pa-floor-clitoggle-'));
    if (withPrefs) {
      writeFileSync(join(home, 'model-prefs.json'), JSON.stringify({ cli: { claude: false }, model: {} }), 'utf8');
    }
    process.env.PA_HOME = home;
    resetRedactCache();
    return home;
  }

  function restoreHome(home: string): void {
    if (savedHome === undefined) delete process.env.PA_HOME;
    else process.env.PA_HOME = savedHome;
    rmSync(home, { recursive: true, force: true });
    resetRedactCache();
  }

  const table = [row('claude'), row('codex')];
  const workers = [{ name: 'claude' }, { name: 'codex' }];
  const health = healthOf({ claude: healthy(), codex: healthy() });

  it('floorChain skips a cli-disabled worker; pickFloorWorker returns the next enabled worker', () => {
    const home = tempHome(true);
    try {
      const deps = loadModelResolutionDeps();
      assert.deepEqual(
        floorChain({ table, workers, health }, deps),
        [{ worker: 'codex' }],
        'claude is cli-disabled; the floor keeps its own order minus the disabled worker',
      );
      assert.deepEqual(pickFloorWorker({ table, workers, health }, deps), { worker: 'codex' });
    } finally {
      restoreHome(home);
    }
  });

  it('every floor worker cli-disabled => empty chain / undefined pick', () => {
    const home = tempHome(true);
    try {
      const deps = loadModelResolutionDeps();
      const claudeOnly = [row('claude')];
      const claudeWorkers = [{ name: 'claude' }];
      assert.deepEqual(floorChain({ table: claudeOnly, workers: claudeWorkers, health: healthOf({ claude: healthy() }) }, deps), []);
      assert.equal(pickFloorWorker({ table: claudeOnly, workers: claudeWorkers, health: healthOf({ claude: healthy() }) }, deps), undefined);
    } finally {
      restoreHome(home);
    }
  });

  it('no cli:false entries — byte-identical: claude first, full chain kept', () => {
    const home = tempHome(false);
    try {
      const deps = loadModelResolutionDeps();
      assert.deepEqual(
        floorChain({ table, workers, health }, deps),
        [{ worker: 'claude' }, { worker: 'codex' }],
        'no toggle => both rows survive in config order',
      );
      assert.deepEqual(pickFloorWorker({ table, workers, health }, deps), { worker: 'claude' });
    } finally {
      restoreHome(home);
    }
  });

  it('deps ABSENT — the R0 compat pin: prefs are unread, behavior byte-identical', () => {
    const home = tempHome(true);
    try {
      assert.deepEqual(
        floorChain({ table, workers, health }),
        [{ worker: 'claude' }, { worker: 'codex' }],
        'pure-function callers without deps predate prefs; every production entry point passes deps',
      );
    } finally {
      restoreHome(home);
    }
  });
});
