// Operational switch kept on purpose (operator 2026-12-01): self_improver.systemic.enabled. Only rollout safety switches are retired.
/**
 * Census + systemic-detector integration (the 2026-09-28 systemic-failure spec, §3.2/§3.3,
 * WP-A §5.3). Drives buildAlertCensus over a real temp PA_HOME with real-shaped app.log rows
 * and a real fix-ledger.json, using fake detector factories via `opts.detectors` as the test
 * seam so this suite never depends on WP-B/WP-C's (still-landing) real detector bodies.
 */
import { describe, it, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, writeFile, rm } from 'fs/promises';
import { tmpdir } from 'os';
import { join } from 'path';
import { buildAlertCensus } from '../src/lib/alert-census.js';
import type {
  DetectorContext, DetectorFactory, DetectorId, Finding, MinorSignal,
} from '../src/lib/systemic-types.js';
import { SYSTEMIC_FAMILY, MAJOR_RULE, MINOR_SIGNAL } from '../src/lib/systemic-types.js';

const NOW = new Date('2026-09-28T06:00:00.000Z');

function line(obj: unknown): string {
  return JSON.stringify(obj) + '\n';
}

function iso(msAgo: number): string {
  return new Date(NOW.getTime() - msAgo).toISOString();
}

const H = 3_600_000;

async function tempHome(): Promise<string> {
  return mkdtemp(join(tmpdir(), 'pa-alert-census-systemic-'));
}

async function writeAppLogRows(ph: string, rows: Array<Record<string, unknown>>): Promise<void> {
  await writeFile(join(ph, 'app.log.jsonl'), rows.map(line).join(''), 'utf8');
}

async function writeLedger(ph: string, records: Array<Record<string, unknown>>): Promise<void> {
  await writeFile(join(ph, 'fix-ledger.json'), JSON.stringify(records, null, 2), 'utf8');
}

/** attempting+result notify pair for `dedupKey`/`subject`, both at `atIso`. */
function notifyPair(dedupKey: string, subject: string, atIso: string, sent: boolean, extra: Record<string, unknown> = {}): Array<Record<string, unknown>> {
  return [
    { timestamp: atIso, level: 'info', module: 'notify', message: 'attempting', subject, dedupKey, severity: 'error' },
    { timestamp: atIso, level: 'info', module: 'notify', message: 'result', subject, dedupKey, sent, suppressed: false, ...extra },
  ];
}

function fakeFactory(id: DetectorId, out: { findings?: Finding[]; minor?: MinorSignal[]; partial?: boolean }, capture?: (ctx: DetectorContext) => void): DetectorFactory {
  return (ctx: DetectorContext) => {
    capture?.(ctx);
    return {
      id,
      finish: async () => ({ findings: out.findings ?? [], minor: out.minor ?? [], partial: out.partial }),
    };
  };
}

function finding(overrides: Partial<Finding> & Pick<Finding, 'detector' | 'family' | 'mode' | 'owner' | 'majorRule' | 'count'>): Finding {
  return {
    firstSeen: iso(2 * H),
    lastSeen: iso(H),
    severity: 'error',
    evidence: [],
    ...overrides,
  };
}

describe('alert-census + systemic detectors integration', () => {
  let ph: string;

  beforeEach(async () => {
    ph = await tempHome();
  });

  afterEach(async () => {
    await rm(ph, { recursive: true, force: true });
  });

  it('collapses five per-id reroute-parked keys into one family and a per-id fix record suppresses it', async () => {
    const ids = ['aaaaaaaaaaaa', 'bbbbbbbbbbbb', 'cccccccccccc', 'dddddddddddd', 'eeeeeeeeeeee'];
    const rows = ids.flatMap((id, i) => notifyPair(
      `voice-inbox-reroute-parked:vi-${id}`, 'Voice request parked', iso((5 - i) * H), true, { reason: 'sent' },
    ));
    await writeAppLogRows(ph, rows);
    await writeLedger(ph, [{ family: 'voice-inbox-reroute-parked:vi-aaaaaaaaaaaa', fixedAt: NOW.toISOString(), note: 'fixed', source: 'cli' }]);

    const census = await buildAlertCensus({ days: 7, now: NOW, paHome: ph, systemic: { enabled: false } });
    const family = census.families.find((f) => f.family === 'voice-inbox-reroute-parked');
    assert.ok(family, 'the five per-id keys must collapse into one family');
    assert.equal(family?.sent, 5);
    assert.equal(census.families.filter((f) => f.family.startsWith('voice-inbox-reroute-parked')).length, 1);
    assert.equal(family?.suppressedBy, 'fix-record', 'the per-id fix record must normalize onto the collapsed key');
  });

  it('collapses voice-inbox-redispatch task+dispatch keys into one family', async () => {
    const combos: Array<[string, string]> = [['vi-af72f37d5d96', '5a332f9e3efc'], ['vi-000000000001', '111111111111'], ['vi-000000000002', '222222222222']];
    const rows = combos.flatMap(([task, dispatch], i) => notifyPair(
      `voice-inbox-redispatch:${task}:${dispatch}`, 'Voice request redispatched', iso((3 - i) * H), true, { reason: 'sent' },
    ));
    await writeAppLogRows(ph, rows);

    const census = await buildAlertCensus({ days: 7, now: NOW, paHome: ph, systemic: { enabled: false } });
    const family = census.families.find((f) => f.family === 'voice-inbox-redispatch');
    assert.ok(family);
    assert.equal(family?.sent, 3);
  });

  it('does not collapse content-hash transition keys', async () => {
    const rows = [
      ...notifyPair('worker-edit-audit:583a03fa8c16', 'Worker edit audit', iso(2 * H), true, { reason: 'sent' }),
      ...notifyPair('worker-edit-audit:69f1b02c9a01', 'Worker edit audit', iso(1 * H), true, { reason: 'sent' }),
    ];
    await writeAppLogRows(ph, rows);

    const census = await buildAlertCensus({ days: 7, now: NOW, paHome: ph, systemic: { enabled: false } });
    assert.ok(census.families.find((f) => f.family === 'worker-edit-audit:583a03fa8c16'));
    assert.ok(census.families.find((f) => f.family === 'worker-edit-audit:69f1b02c9a01'));
    assert.equal(census.families.length, 2, 'distinct content-hash keys must never collapse into one family');
  });

  it('a new-mode finding becomes a systemic subsystem family with source detector', async () => {
    const f = finding({
      detector: 'D1', family: SYSTEMIC_FAMILY.routeUnpicked, mode: 'new', owner: 'voice-inbox-fallback',
      majorRule: MAJOR_RULE.rerouteWithoutWorker, count: 4,
      evidence: [{ kind: 'ledger-task', ref: 'vi-000000000d01', at: iso(H), excerpt: '3 reroute(s) in window: no-pickup' }],
    });
    const census = await buildAlertCensus({
      days: 7, now: NOW, paHome: ph, detectors: [fakeFactory('D1', { findings: [f] })],
    });

    const family = census.families.find((x) => x.family === SYSTEMIC_FAMILY.routeUnpicked);
    assert.ok(family);
    assert.equal(family?.source, 'detector');
    assert.equal(family?.ownerKind, 'subsystem');
    assert.equal(family?.owner, 'voice-inbox-fallback');
    assert.equal(family?.count, 4);
    assert.equal(family?.classification, 'systemic');
    assert.equal(family?.majorRule, MAJOR_RULE.rerouteWithoutWorker);
  });

  it('an enrich finding attaches count and evidence to the notify family and merges lastSeen', async () => {
    const notifyAtIso = iso(5 * H);
    await writeAppLogRows(ph, notifyPair('voice-inbox-reroute-parked', 'Voice request parked', notifyAtIso, true, { reason: 'sent' }));
    const fixedAt = iso(3 * H); // between the notify send (5h ago) and the finding's lastSeen (1h ago)
    await writeLedger(ph, [{ family: 'voice-inbox-reroute-parked', fixedAt, note: 'fixed', source: 'cli' }]);

    const findingLastSeen = iso(1 * H);
    const f = finding({
      detector: 'D2', family: 'voice-inbox-reroute-parked', mode: 'enrich', owner: 'voice-inbox-fallback',
      majorRule: MAJOR_RULE.taskParked, count: 2, firstSeen: iso(2 * H), lastSeen: findingLastSeen,
      evidence: [{ kind: 'ledger-task', ref: 'vi-000000000d02', at: findingLastSeen, excerpt: 'parked after 5 laps' }],
    });
    const census = await buildAlertCensus({
      days: 7, now: NOW, paHome: ph, detectors: [fakeFactory('D2', { findings: [f] })],
    });

    const family = census.families.find((x) => x.family === 'voice-inbox-reroute-parked');
    assert.ok(family);
    assert.equal(family?.count, 2);
    assert.deepEqual(family?.evidence, f.evidence);
    assert.equal(family?.lastSeen, findingLastSeen, 'lastSeen must be the max of notify and finding');
    assert.equal(family?.regressedAfterFix, true, 'the finding lastSeen is after the fix ⇒ regressed');
  });

  it('fixCommit overlay carries the fix record commit', async () => {
    const notifyAtIso = iso(5 * H);
    await writeAppLogRows(ph, notifyPair('voice-inbox-reroute-parked', 'Voice request parked', notifyAtIso, true, { reason: 'sent' }));
    // fixedAt AFTER everything (notify send + finding lastSeen) ⇒ rule b (suppressed), not a regression.
    await writeLedger(ph, [{ family: 'voice-inbox-reroute-parked', fixedAt: NOW.toISOString(), note: 'fixed', source: 'cli', commit: 'abc1234def' }]);

    const f = finding({
      detector: 'D2', family: 'voice-inbox-reroute-parked', mode: 'enrich', owner: 'voice-inbox-fallback',
      majorRule: MAJOR_RULE.taskParked, count: 1, firstSeen: iso(4 * H), lastSeen: iso(4 * H),
    });
    const census = await buildAlertCensus({
      days: 7, now: NOW, paHome: ph, detectors: [fakeFactory('D2', { findings: [f] })],
    });

    const family = census.families.find((x) => x.family === 'voice-inbox-reroute-parked');
    assert.equal(family?.suppressedBy, 'fix-record');
    assert.equal(family?.fixCommit, 'abc1234def');
  });

  it('topLine counts notify families only', async () => {
    await writeAppLogRows(ph, notifyPair('maintenance-failed-restore-drill', 'Maintenance job failed: restore-drill', iso(H), true, { reason: 'sent' }));
    const f = finding({
      detector: 'D9', family: SYSTEMIC_FAMILY.spawnAuth, mode: 'new', owner: 'worker-exec',
      majorRule: MAJOR_RULE.spawnAuth, count: 99,
    });
    const census = await buildAlertCensus({
      days: 7, now: NOW, paHome: ph, detectors: [fakeFactory('D9', { findings: [f] })],
    });

    assert.equal(census.families.length, 2);
    assert.match(census.topLine, /1 families in 7d/);
    assert.ok(!census.topLine.includes(SYSTEMIC_FAMILY.spawnAuth), 'the detector family must never appear in topLine');
  });

  it('detector families sort by count', async () => {
    await writeAppLogRows(ph, notifyPair('maintenance-failed-restore-drill', 'Maintenance job failed: restore-drill', iso(H), true, { reason: 'sent' }));
    const bigFinding = finding({ detector: 'D9', family: SYSTEMIC_FAMILY.spawnAuth, mode: 'new', owner: 'worker-exec', majorRule: MAJOR_RULE.spawnAuth, count: 10 });
    const smallFinding = finding({ detector: 'D6', family: SYSTEMIC_FAMILY.receiptClosed, mode: 'new', owner: 'voice-inbox-ledger', majorRule: MAJOR_RULE.receiptSelfClosed, count: 3 });
    // Re-seed app.log so the notify family has sent=1 (from above), sitting between count 10 and count 3.
    const census = await buildAlertCensus({
      days: 7, now: NOW, paHome: ph,
      detectors: [fakeFactory('D9', { findings: [bigFinding] }), fakeFactory('D6', { findings: [smallFinding] })],
    });

    assert.deepEqual(census.families.map((f) => f.family), [SYSTEMIC_FAMILY.spawnAuth, SYSTEMIC_FAMILY.receiptClosed, 'maintenance-failed-restore-drill']);
  });

  it('records otherReasons for unsent attempts', async () => {
    const rows = [
      ...notifyPair('sys-typesafe-retry', 'x', iso(3 * H), false, { reason: 'timeout' }),
      ...notifyPair('sys-typesafe-retry', 'x', iso(2 * H), false, { reason: 'timeout' }),
      ...notifyPair('sys-typesafe-retry', 'x', iso(1 * H), false, { reason: 'disabled' }),
    ];
    await writeAppLogRows(ph, rows);

    const census = await buildAlertCensus({ days: 7, now: NOW, paHome: ph, systemic: { enabled: false } });
    const family = census.families.find((f) => f.family === 'sys-typesafe-retry');
    assert.equal(family?.other, 3);
    assert.deepEqual(family?.otherReasons, { timeout: 2, disabled: 1 });
  });

  it('detector window defaults to 24h and is clamped inside the census window', async () => {
    let capturedDefault: DetectorContext | undefined;
    await buildAlertCensus({
      days: 7, now: NOW, paHome: ph,
      detectors: [fakeFactory('D1', {}, (ctx) => { capturedDefault = ctx; })],
    });
    assert.ok(capturedDefault);
    assert.equal(capturedDefault.untilMs, NOW.getTime());
    assert.equal(capturedDefault.sinceMs, NOW.getTime() - 24 * H);

    // Clamp: a requested detectorWindow wider than the 1-day census window must be
    // clamped to the census's own sinceMs.
    let capturedClamped: DetectorContext | undefined;
    await buildAlertCensus({
      days: 1, now: NOW, paHome: ph,
      detectorWindow: { sinceMs: NOW.getTime() - 48 * H, untilMs: NOW.getTime() },
      detectors: [fakeFactory('D1', {}, (ctx) => { capturedClamped = ctx; })],
    });
    assert.ok(capturedClamped);
    assert.equal(capturedClamped.sinceMs, NOW.getTime() - 24 * H, 'clamped to the 1-day census window, not the wider requested window');
  });

  it('systemic.enabled false skips the detector pass', async () => {
    let called = false;
    const census = await buildAlertCensus({
      days: 7, now: NOW, paHome: ph, systemic: { enabled: false },
      detectors: [fakeFactory('D1', {}, () => { called = true; })],
    });
    assert.equal(called, false, 'a disabled detector pass must never construct any factory');
    assert.equal(census.detectorWindow, undefined);
    assert.equal(census.minorSignals, undefined);
    assert.equal(census.detectorErrors, undefined);
    assert.equal(census.detectorPartial, undefined);
  });

  it('minorSignals and detectorErrors surface on the census', async () => {
    const throwingFactory: DetectorFactory = (_ctx) => ({
      id: 'D4',
      finish: async () => { throw new Error('boom'); },
    });
    const census = await buildAlertCensus({
      days: 7, now: NOW, paHome: ph,
      detectors: [
        fakeFactory('D3', { minor: [{ signal: MINOR_SIGNAL.routerFallbackSpawn, owner: 'model-router', count: 5 }] }),
        throwingFactory,
      ],
    });
    assert.ok(census.minorSignals?.some((m) => m.signal === MINOR_SIGNAL.routerFallbackSpawn && m.count === 5));
    assert.ok(census.detectorErrors?.some((e) => e.detector === 'D4' && e.error.includes('boom')));
  });
});
