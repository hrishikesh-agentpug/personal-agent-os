// Quota state, headroom and estimator tests (routing-policy-as-prose WP-RP4,
// SPEC §2.10 + §4.7). All arithmetic runs on the fixed fixture clock
// NOW = 2026-01-07T07:00:00Z passed through every seam — never Date.now().
// Store/telemetry IO tests run in a temp PA_HOME; live state is never touched.

import { describe, it, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync, mkdirSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  quotaStateDir,
  readQuotaStates,
  writeQuotaState,
  computeHeadroom,
  parseWindowMinutes,
  planWindowStart,
  planWindowResetsAt,
  estimateQuota,
  readTelemetryLines,
  type QuotaStateFile,
  type QuotaWindow,
} from '../src/lib/model-router/quota-headroom.js';
import type { WorkerTelemetryRecord } from '../src/lib/model-router/telemetry.js';
import type { WorkerQuotaPlanEntry } from '../src/types.js';

const NOW = new Date('2026-01-07T07:00:00Z').getTime();
const MIN_MS = 60_000;
const HOUR_MS = 3_600_000;
const DAY_MS = 86_400_000;

// §1 fixtures: worker names wa/wb only.
function stateFile(overrides: Partial<QuotaStateFile> = {}): QuotaStateFile {
  return {
    schemaVersion: 1,
    worker: 'wa',
    at: new Date(NOW).toISOString(),
    source: 'provider-api',
    windows: [],
    headroom: 'unknown',
    confidence: 'measured',
    ...overrides,
  };
}

let tmpHome = '';

beforeEach(() => {
  tmpHome = mkdtempSync(join(tmpdir(), 'rp4-test-'));
  process.env.PA_HOME = tmpHome;
});

afterEach(() => {
  rmSync(tmpHome, { recursive: true, force: true });
  delete process.env.PA_HOME;
});

describe('parseWindowMinutes', () => {
  it('maps m/h/d to minutes and rejects anything else', () => {
    assert.equal(parseWindowMinutes('30m'), 30);
    assert.equal(parseWindowMinutes('2h'), 120);
    assert.equal(parseWindowMinutes('7d'), 10_080);
    assert.equal(parseWindowMinutes('rolling'), undefined);
    assert.equal(parseWindowMinutes('7x'), undefined);
    assert.equal(parseWindowMinutes('d'), undefined);
    assert.equal(parseWindowMinutes(''), undefined);
  });
});

describe('plan window anchors (UTC)', () => {
  it('weekly:1@06 — NOW Wed 2026-01-07T07:00Z starts Mon 05T06:00Z, resets Mon 12T06:00Z', () => {
    const entry: WorkerQuotaPlanEntry = { window: '7d', limit: 1, unit: 'dispatches', reset: 'weekly:1@06' };
    assert.equal(planWindowStart(entry, NOW), Date.parse('2026-01-05T06:00:00Z'));
    assert.equal(planWindowResetsAt(entry, NOW), Date.parse('2026-01-12T06:00:00Z'));
  });

  it('weekly anchor boundary: exactly ON the anchor, the window starts there', () => {
    const entry: WorkerQuotaPlanEntry = { window: '7d', limit: 1, unit: 'dispatches', reset: 'weekly:1@06' };
    const onAnchor = Date.parse('2026-01-05T06:00:00Z');
    assert.equal(planWindowStart(entry, onAnchor), onAnchor);
    assert.equal(planWindowResetsAt(entry, onAnchor), onAnchor + 7 * DAY_MS);
  });

  it('monthly:28@00 — NOW Wed 2026-01-07T07:00Z starts 2025-12-28T00:00Z, resets 2026-01-28T00:00Z', () => {
    const entry: WorkerQuotaPlanEntry = { window: '30d', limit: 1, unit: 'dispatches', reset: 'monthly:28@00' };
    assert.equal(planWindowStart(entry, NOW), Date.parse('2025-12-28T00:00:00Z'));
    assert.equal(planWindowResetsAt(entry, NOW), Date.parse('2026-01-28T00:00:00Z'));
  });

  it('monthly anchor boundary: exactly ON the anchor, the window starts there', () => {
    const entry: WorkerQuotaPlanEntry = { window: '30d', limit: 1, unit: 'dispatches', reset: 'monthly:28@00' };
    const onAnchor = Date.parse('2026-01-28T00:00:00Z');
    assert.equal(planWindowStart(entry, onAnchor), onAnchor);
    assert.equal(planWindowResetsAt(entry, onAnchor), Date.parse('2026-02-28T00:00:00Z'));
  });

  it('rolling starts at now − minutes and never resets', () => {
    const entry: WorkerQuotaPlanEntry = { window: '2h', limit: 1, unit: 'dispatches', reset: 'rolling' };
    assert.equal(planWindowStart(entry, NOW), NOW - 2 * HOUR_MS);
    assert.equal(planWindowResetsAt(entry, NOW), null);
  });

  it('an unparseable reset yields undefined (fail-closed)', () => {
    const entry: WorkerQuotaPlanEntry = { window: '2h', limit: 1, unit: 'dispatches', reset: 'weekly:9@06' };
    assert.equal(planWindowStart(entry, NOW), undefined);
    assert.equal(planWindowResetsAt(entry, NOW), undefined);
  });
});

describe('computeHeadroom', () => {
  it('1 − max(usedPct)/100 clamped and rounded to 2 decimals', () => {
    const windows: QuotaWindow[] = [
      { minutes: 300, label: 'a', usedPct: 42, resetsAt: null },
      { minutes: 10080, label: 'b', usedPct: 80, resetsAt: null },
    ];
    assert.equal(computeHeadroom(stateFile({ windows }), NOW), 0.2);
  });

  it('clamps at 0 when over 100 % and at 1 when idle', () => {
    const over: QuotaWindow[] = [{ minutes: 300, label: 'a', usedPct: 130, resetsAt: null }];
    const idle: QuotaWindow[] = [{ minutes: 300, label: 'a', usedPct: 0, resetsAt: null }];
    assert.equal(computeHeadroom(stateFile({ windows: over }), NOW), 0);
    assert.equal(computeHeadroom(stateFile({ windows: idle }), NOW), 1);
  });

  it('pooled windows: the BEST pool decides — one dead pool never benches the worker', () => {
    // Live merged-agy shape (2026-10-26): gemini 5h spent, 3p 5h nearly empty.
    const windows: QuotaWindow[] = [
      { minutes: 300, label: 'Gemini Models/5h', usedPct: 100, resetsAt: null, pool: 'gemini' },
      { minutes: 10080, label: 'Gemini Models/weekly', usedPct: 54.5, resetsAt: null, pool: 'gemini' },
      { minutes: 300, label: 'Claude and GPT models/5h', usedPct: 2.3, resetsAt: null, pool: '3p' },
      { minutes: 10080, label: 'Claude and GPT models/weekly', usedPct: 54.4, resetsAt: null, pool: '3p' },
    ];
    // Old max-over-all returned 0 (the spent gemini 5h window won); the worker
    // actually still has the 3p pool's 45.6% (its weekly window is the tighter).
    assert.equal(computeHeadroom(stateFile({ windows }), NOW), 0.46);
  });

  it('pooled windows: both pools spent → 0', () => {
    const windows: QuotaWindow[] = [
      { minutes: 300, label: 'gemini 5h', usedPct: 100, resetsAt: null, pool: 'gemini' },
      { minutes: 300, label: '3p 5h', usedPct: 100, resetsAt: null, pool: '3p' },
    ];
    assert.equal(computeHeadroom(stateFile({ windows }), NOW), 0);
  });

  it('ONE unstamped live window keeps the plain max-over-all rule', () => {
    const windows: QuotaWindow[] = [
      { minutes: 300, label: 'gemini 5h', usedPct: 100, resetsAt: null, pool: 'gemini' },
      { minutes: 300, label: 'legacy 5h', usedPct: 0, resetsAt: null },
    ];
    assert.equal(computeHeadroom(stateFile({ windows }), NOW), 0);
  });

  it('a dropped (reset) window does not weaken the pooled rule', () => {
    const windows: QuotaWindow[] = [
      { minutes: 300, label: 'gemini 5h', usedPct: 100, resetsAt: new Date(NOW - MIN_MS).toISOString(), pool: 'gemini' },
      { minutes: 300, label: '3p 5h', usedPct: 20, resetsAt: null, pool: '3p' },
    ];
    // The expired gemini window is filtered out first; only the 3p pool is live.
    assert.equal(computeHeadroom(stateFile({ windows }), NOW), 0.8);
  });

  it('a window whose resetsAt is non-null and ≤ NOW is dropped', () => {
    const windows: QuotaWindow[] = [
      { minutes: 300, label: 'old', usedPct: 95, resetsAt: new Date(NOW - MIN_MS).toISOString() },
      { minutes: 10080, label: 'live', usedPct: 60, resetsAt: null },
    ];
    assert.equal(computeHeadroom(stateFile({ windows }), NOW), 0.4);
  });

  it('a window resetting exactly AT NOW is dropped (≤ now)', () => {
    const windows: QuotaWindow[] = [
      { minutes: 300, label: 'edge', usedPct: 95, resetsAt: new Date(NOW).toISOString() },
    ];
    assert.equal(computeHeadroom(stateFile({ windows }), NOW), 'unknown');
  });

  it('all windows dropped → unknown', () => {
    const windows: QuotaWindow[] = [
      { minutes: 300, label: 'old', usedPct: 10, resetsAt: new Date(NOW - DAY_MS).toISOString() },
    ];
    assert.equal(computeHeadroom(stateFile({ windows }), NOW), 'unknown');
  });

  it('a provider-api file 61 min old is unknown', () => {
    const windows: QuotaWindow[] = [{ minutes: 300, label: 'a', usedPct: 50, resetsAt: null }];
    const file = stateFile({ windows, at: new Date(NOW - 61 * MIN_MS).toISOString() });
    assert.equal(computeHeadroom(file, NOW), 'unknown');
  });

  it('a provider-api file exactly at the 60 min limit still computes', () => {
    const windows: QuotaWindow[] = [{ minutes: 300, label: 'a', usedPct: 50, resetsAt: null }];
    const file = stateFile({ windows, at: new Date(NOW - 60 * MIN_MS).toISOString() });
    assert.equal(computeHeadroom(file, NOW), 0.5);
  });

  it('a stream file 6 days old still computes (7-day freshness)', () => {
    const windows: QuotaWindow[] = [{ minutes: 10080, label: 'primary', usedPct: 25, resetsAt: null }];
    const file = stateFile({ windows, source: 'stream', at: new Date(NOW - 6 * DAY_MS).toISOString() });
    assert.equal(computeHeadroom(file, NOW), 0.75);
  });

  it('a stream file older than 7 days is unknown; an unparseable at is unknown', () => {
    const windows: QuotaWindow[] = [{ minutes: 10080, label: 'primary', usedPct: 25, resetsAt: null }];
    assert.equal(
      computeHeadroom(stateFile({ windows, source: 'stream', at: new Date(NOW - 8 * DAY_MS).toISOString() }), NOW),
      'unknown',
    );
    assert.equal(computeHeadroom(stateFile({ windows, at: 'not-a-date' }), NOW), 'unknown');
  });

  it('an empty-window or none-source file is unknown', () => {
    assert.equal(computeHeadroom(stateFile({ windows: [] }), NOW), 'unknown');
    assert.equal(computeHeadroom(stateFile({ windows: [], source: 'none' }), NOW), 'unknown');
  });

  it('an unrecognized source is unknown (fail-closed, never freshness-exempt)', () => {
    const windows: QuotaWindow[] = [{ minutes: 300, label: 'a', usedPct: 50, resetsAt: null }];
    assert.equal(computeHeadroom(stateFile({ windows, source: 'bogus' as QuotaStateFile['source'] }), NOW), 'unknown');
  });
});

describe('estimateQuota', () => {
  const lines = (records: Array<Partial<WorkerTelemetryRecord>>): WorkerTelemetryRecord[] =>
    records.map((r) => ({
      at: new Date(NOW - HOUR_MS).toISOString(),
      worker: 'wa',
      durationMs: 60_000,
      ...r,
    })) as WorkerTelemetryRecord[];

  it('no plan → source none', () => {
    const f = estimateQuota('wa', [], [], NOW);
    assert.equal(f.source, 'none');
    assert.equal(f.headroom, 'unknown');
    assert.equal(f.confidence, 'unknown');
    assert.deepEqual(f.windows, []);
    assert.equal(f.worker, 'wa');
    assert.equal(f.schemaVersion, 1);
  });

  it('dispatches: 3 lines in the window, limit 10 → 30 % (usedPct 1 dp, headroom 0.7)', () => {
    const plan: WorkerQuotaPlanEntry[] = [{ window: '1d', limit: 10, unit: 'dispatches', reset: 'rolling' }];
    const tl = lines([{}, { at: new Date(NOW - 2 * HOUR_MS).toISOString() }, { at: new Date(NOW - 3 * HOUR_MS).toISOString() }]);
    // one line far outside the window must not count
    tl.push({ at: new Date(NOW - 3 * DAY_MS).toISOString(), worker: 'wa', durationMs: 1000 });
    const f = estimateQuota('wa', plan, tl, NOW);
    assert.equal(f.source, 'estimate');
    assert.equal(f.confidence, 'estimated');
    assert.deepEqual(f.windows, [{ minutes: 1440, label: '1d', usedPct: 30, resetsAt: null }]);
    assert.equal(f.headroom, 0.7);
    assert.equal(f.note, undefined);
    assert.equal(Date.parse(f.at), NOW);
  });

  it('wall_minutes: durations 30 + 30 min, limit 120 → 50 % with note lower bound', () => {
    const plan: WorkerQuotaPlanEntry[] = [{ window: '1d', limit: 120, unit: 'wall_minutes', reset: 'rolling' }];
    const tl = lines([{ durationMs: 30 * MIN_MS }, { durationMs: 30 * MIN_MS }]);
    const f = estimateQuota('wa', plan, tl, NOW);
    assert.deepEqual(f.windows, [{ minutes: 1440, label: '1d', usedPct: 50, resetsAt: null }]);
    assert.equal(f.headroom, 0.5);
    assert.equal(f.note, 'lower bound');
  });

  it('tokens: sums inputTokens + outputTokens of lines from THIS worker only', () => {
    const plan: WorkerQuotaPlanEntry[] = [{ window: '1d', limit: 1000, unit: 'tokens', reset: 'rolling' }];
    const tl = lines([
      { inputTokens: 100, outputTokens: 50 },
      { inputTokens: 200, outputTokens: 50 },
      { worker: 'wb', inputTokens: 9999, outputTokens: 9999 },
    ]);
    const f = estimateQuota('wa', plan, tl, NOW);
    assert.deepEqual(f.windows, [{ minutes: 1440, label: '1d', usedPct: 40, resetsAt: null }]);
    assert.equal(f.headroom, 0.6);
    assert.equal(f.note, undefined);
  });

  it('a weekly window maps its UTC anchor start and resetsAt', () => {
    const plan: WorkerQuotaPlanEntry[] = [{ window: '7d', limit: 10, unit: 'dispatches', reset: 'weekly:1@06' }];
    const tl = lines([{ at: new Date(Date.parse('2026-01-06T12:00:00Z')).toISOString() }]);
    const f = estimateQuota('wa', plan, tl, NOW);
    assert.deepEqual(f.windows, [
      { minutes: 10_080, label: '7d', usedPct: 10, resetsAt: new Date(Date.parse('2026-01-12T06:00:00Z')).toISOString() },
    ]);
  });

  it('a malformed plan entry (bad window / bad reset) is skipped, not guessed', () => {
    const plan: WorkerQuotaPlanEntry[] = [
      { window: 'wat', limit: 10, unit: 'dispatches', reset: 'rolling' },
      { window: '1d', limit: 10, unit: 'dispatches', reset: 'weekly:9@99' },
    ];
    const f = estimateQuota('wa', plan, lines([{}]), NOW);
    assert.equal(f.source, 'estimate');
    assert.deepEqual(f.windows, []);
    assert.equal(f.headroom, 'unknown');
  });
});

describe('quota-state store IO', () => {
  it('quotaStateDir is PA_HOME/quota-state resolved at run time', () => {
    assert.equal(quotaStateDir(), join(tmpHome, 'quota-state'));
  });

  it('writeQuotaState then readQuotaStates round-trips by worker', async () => {
    const f = stateFile({ worker: 'wa' });
    await writeQuotaState(f);
    assert.ok(existsSync(join(quotaStateDir(), 'wa.json')));
    const all = await readQuotaStates();
    assert.deepEqual(all['wa'], f);
  });

  it('writeQuotaState accepts an explicit dir', async () => {
    const dir = join(tmpHome, 'elsewhere');
    await writeQuotaState(stateFile({ worker: 'wb' }), dir);
    const all = await readQuotaStates(dir);
    assert.equal(all['wb'].worker, 'wb');
  });

  it('readQuotaStates skips a corrupt file and a wrong-schemaVersion file', async () => {
    await writeQuotaState(stateFile({ worker: 'wa' }));
    mkdirSync(quotaStateDir(), { recursive: true });
    writeFileSync(join(quotaStateDir(), 'wb.json'), '{not json', 'utf8');
    writeFileSync(
      join(quotaStateDir(), 'wc.json'),
      JSON.stringify({ schemaVersion: 2, worker: 'wc', at: new Date(NOW).toISOString(), source: 'estimate', windows: [], headroom: 'unknown', confidence: 'unknown' }),
      'utf8',
    );
    const all = await readQuotaStates();
    assert.deepEqual(Object.keys(all).sort(), ['wa']);
  });

  it('readQuotaStates on a missing dir returns {} without throwing', async () => {
    const all = await readQuotaStates(join(tmpHome, 'nope'));
    assert.deepEqual(all, {});
  });

  it('readQuotaStates skips a file whose source is unrecognized (wrong-schema)', async () => {
    await writeQuotaState(stateFile({ worker: 'wa' }));
    mkdirSync(quotaStateDir(), { recursive: true });
    writeFileSync(
      join(quotaStateDir(), 'wd.json'),
      JSON.stringify({ schemaVersion: 1, worker: 'wd', at: new Date(NOW).toISOString(), source: 'bogus', windows: [], headroom: 'unknown', confidence: 'unknown' }),
      'utf8',
    );
    const all = await readQuotaStates();
    assert.deepEqual(Object.keys(all).sort(), ['wa']);
  });
});

describe('readTelemetryLines', () => {
  it('keeps lines with at ≥ sinceMs and skips malformed lines', async () => {
    const keep: WorkerTelemetryRecord = { at: new Date(NOW - HOUR_MS).toISOString(), worker: 'wa', durationMs: 1000 };
    const tooOld: WorkerTelemetryRecord = { at: new Date(NOW - 2 * DAY_MS).toISOString(), worker: 'wa', durationMs: 1000 };
    const path = join(tmpHome, 'telemetry.jsonl');
    writeFileSync(
      path,
      [JSON.stringify(tooOld), 'not json at all', JSON.stringify({ no: 'at field' }), JSON.stringify(keep), ''].join('\n'),
      'utf8',
    );
    const got = await readTelemetryLines(NOW - DAY_MS, path);
    assert.deepEqual(got, [keep]);
  });

  it('a missing telemetry file returns [] without throwing', async () => {
    const got = await readTelemetryLines(0, join(tmpHome, 'absent.jsonl'));
    assert.deepEqual(got, []);
  });
});
