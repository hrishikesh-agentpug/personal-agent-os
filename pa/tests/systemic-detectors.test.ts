/**
 * Detector runner unit tests (the 2026-09-28 systemic-failure spec, §3.4, WP-A §5.3).
 * Drives `startDetectorRun` directly with fake factories — never the real ledger/log
 * detectors (WP-B/WP-C own those).
 */
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { startDetectorRun, scrubExcerpt } from '../src/lib/systemic-detectors.js';
import { SYSTEMIC_FAMILY, MAJOR_RULE } from '../src/lib/systemic-types.js';
import type { DetectorContext, DetectorFactory, Finding, LineWhere, LogRow, SystemicConfig } from '../src/lib/systemic-types.js';
import { DEFAULT_SYSTEMIC_CONFIG } from '../src/lib/systemic-types.js';

const NOW = Date.parse('2026-09-28T06:00:00.000Z');
const H = 3_600_000;

function baseCtx(overrides: Partial<Omit<DetectorContext, 'overBudget' | 'config'>> & { config?: Partial<SystemicConfig> } = {}): Omit<DetectorContext, 'overBudget'> {
  return {
    paHome: '/tmp/fake-pa-home',
    sinceMs: NOW - 24 * H,
    untilMs: NOW,
    shadowPath: '/tmp/fake-pa-home/model-router-shadow.jsonl',
    ...overrides,
    config: { ...DEFAULT_SYSTEMIC_CONFIG, ...(overrides.config ?? {}) },
  };
}

function validFinding(overrides: Partial<Finding> = {}): Finding {
  return {
    detector: 'D1',
    family: SYSTEMIC_FAMILY.routeUnpicked,
    mode: 'new',
    owner: 'voice-inbox-fallback',
    majorRule: MAJOR_RULE.rerouteWithoutWorker,
    count: 1,
    firstSeen: new Date(NOW - 2 * H).toISOString(),
    lastSeen: new Date(NOW - H).toISOString(),
    severity: 'error',
    evidence: [],
    ...overrides,
  };
}

describe('startDetectorRun', () => {
  it('onLine receives only rows inside the detector window', () => {
    const seen: Array<{ tsMs: number; where: LineWhere }> = [];
    const factory: DetectorFactory = () => ({
      id: 'D3',
      onLine: (_row: LogRow, tsMs: number, where: LineWhere) => { seen.push({ tsMs, where }); },
      finish: async () => ({ findings: [], minor: [] }),
    });
    const run = startDetectorRun(baseCtx(), [factory]);

    // Caller contract: alert-census.ts only calls onLine for rows already known to be
    // inside [run.sinceMs, run.untilMs] — verify the run exposes that window faithfully.
    assert.equal(run.sinceMs, NOW - 24 * H);
    assert.equal(run.untilMs, NOW);

    run.onLine({ a: 1 }, NOW - 2 * H, { shard: 'app.log.jsonl', line: 1 });
    run.onLine({ a: 2 }, NOW - 30 * H, { shard: 'app.log.jsonl', line: 2 }); // caller would never pass this, but the runner must not filter twice
    assert.equal(seen.length, 2);
    assert.equal(seen[0].where.line, 1);
  });

  it('a throwing detector is isolated and recorded', async () => {
    const goodFactory: DetectorFactory = () => ({ id: 'D1', finish: async () => ({ findings: [validFinding()], minor: [] }) });
    const throwingFactory: DetectorFactory = () => ({ id: 'D4', finish: async () => { throw new Error('boom'); } });

    const run = startDetectorRun(baseCtx(), [goodFactory, throwingFactory]);
    const result = await run.finish();

    assert.equal(result.errors.length, 1);
    assert.equal(result.errors[0].detector, 'D4');
    assert.match(result.errors[0].error, /boom/);
    assert.equal(result.findings.length, 1, 'the good detector must still contribute its finding');
  });

  it('overBudget turns true after the budget and the detector is listed partial', async () => {
    const factory: DetectorFactory = (ctx: DetectorContext) => ({
      id: 'D5',
      finish: async () => {
        // Busy-wait past the (tiny, injected) budget so ctx.overBudget() flips true.
        const start = Date.now();
        while (Date.now() - start < 5) { /* spin */ }
        return { findings: [], minor: [], partial: ctx.overBudget() };
      },
    });
    const run = startDetectorRun(baseCtx({ config: { detectorBudgetMs: 1 } }), [factory]);
    const result = await run.finish();
    assert.deepEqual(result.partial, ['D5']);
  });

  it('invalid and duplicate findings are dropped with an error', async () => {
    const invalid = validFinding({ family: 'not-a-real-family' as any });
    const dup1 = validFinding({ detector: 'D1' });
    const dup2 = validFinding({ detector: 'D2', family: dup1.family });
    const factory1: DetectorFactory = () => ({ id: 'D1', finish: async () => ({ findings: [invalid, dup1], minor: [] }) });
    const factory2: DetectorFactory = () => ({ id: 'D2', finish: async () => ({ findings: [dup2], minor: [] }) });

    const run = startDetectorRun(baseCtx(), [factory1, factory2]);
    const result = await run.finish();

    assert.equal(result.findings.length, 1);
    assert.equal(result.findings[0].detector, 'D1');
    assert.ok(result.errors.some((e) => e.error.includes('invalid finding: not-a-real-family')));
    assert.ok(result.errors.some((e) => e.error.includes(`duplicate family: ${dup1.family}`) && e.detector === 'D2'));
  });

  it('evidence is capped at 10 and excerpts are redacted and chat-id scrubbed', async () => {
    const evidence = Array.from({ length: 15 }, (_, i) => ({
      kind: 'ledger-task' as const, ref: `t${i}`, at: new Date(NOW).toISOString(),
      excerpt: `saw chat -1001234567890 in topic -1001234567890_7822 (${i})`,
    }));
    const factory: DetectorFactory = () => ({ id: 'D1', finish: async () => ({ findings: [validFinding({ evidence })], minor: [] }) });
    const run = startDetectorRun(baseCtx(), [factory]);
    const result = await run.finish();

    assert.equal(result.findings[0].evidence.length, 10);
    for (const e of result.findings[0].evidence) {
      assert.ok(!e.excerpt?.includes('-1001234567890'), 'chat id must be scrubbed');
    }
  });

  it('minor signals merge by name', async () => {
    const factory1: DetectorFactory = () => ({ id: 'D3', finish: async () => ({ findings: [], minor: [{ signal: 'reroute-other', owner: 'voice-inbox-fallback', count: 2 }] }) });
    const factory2: DetectorFactory = () => ({ id: 'D9', finish: async () => ({ findings: [], minor: [{ signal: 'reroute-other', owner: 'voice-inbox-fallback', count: 3 }] }) });
    const run = startDetectorRun(baseCtx(), [factory1, factory2]);
    const result = await run.finish();

    assert.equal(result.minor.length, 1);
    assert.equal(result.minor[0].count, 5);
  });
});

describe('scrubExcerpt', () => {
  it('redacts chat ids and topic ids and caps at 200 chars', () => {
    const s = scrubExcerpt(`hit -1001234567890 and topic -1001234567890_7822  with   extra   spaces` + 'x'.repeat(250));
    assert.ok(!s.includes('-1001234567890'));
    assert.ok(s.length <= 200);
  });
});
