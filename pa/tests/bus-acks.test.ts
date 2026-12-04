// P6 (SPEC §3.5, §5 P6): the ONE ack ledger, <PA_HOME>/bus/ledger.jsonl.
// Append-only JSON lines in a fixed key order, never a body; the latest
// record per `dir:id` is chosen by precedence then time. R2: the new exports
// are reached through an any-typed namespace.
import './test-env-guard.js';
import { describe, it, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, writeFileSync, mkdirSync, appendFileSync } from 'node:fs';
import { join } from 'path';
import { createTempPaHome, cleanup } from './helpers.js';
import { paHome } from '../src/paths.js';

let tempDir: string;
beforeEach(async () => {
  tempDir = await createTempPaHome();
});
afterEach(async () => {
  await cleanup(tempDir);
});

async function acks(): Promise<any> {
  return await import('../src/lib/bus-acks.js');
}
async function machines(): Promise<any> {
  return await import('../src/lib/bus-machines.js');
}

const ID = 'bus-abcdef123456';
const T0 = '2026-11-30T10:00:00.000Z';
const T1 = '2026-11-30T10:05:00.000Z';
const T2 = '2026-11-30T10:30:00.000Z';

function rawLines(): string[] {
  return readFileSync(join(paHome(), 'bus', 'ledger.jsonl'), 'utf8').split('\n').filter(Boolean);
}

describe('P6 ledger: line format', () => {
  it('keys are exactly ts,id,dir,peer,state,reason in that order, optional keys after', async () => {
    const m = await acks();
    const line = m.busLedgerLine({
      deliveredTo: 'conv:vi-0123456789ab', reader: 'pa:card', from: 'win/x@y#1', to: 'mac/conv:vi-0123456789ab',
      reason: null, state: 'consumed', peer: 'win', dir: 'out', id: ID, ts: T0,
    });
    assert.deepEqual(Object.keys(JSON.parse(line)), ['ts', 'id', 'dir', 'peer', 'state', 'reason', 'to', 'from', 'reader', 'deliveredTo']);
    assert.ok(!line.includes('\n'));
  });

  it('omits absent optional keys and never emits unknown keys such as a body', async () => {
    const m = await acks();
    const line = m.busLedgerLine({ ts: T0, id: ID, dir: 'in', peer: 'win', state: 'accepted', reason: null, body: 'SECRET TEXT' });
    assert.equal(line, JSON.stringify({ ts: T0, id: ID, dir: 'in', peer: 'win', state: 'accepted', reason: null }));
    assert.ok(!line.includes('SECRET'));
  });
});

describe('P6 ledger: append and read', () => {
  it('appendLedger writes under <PA_HOME>/bus/ledger.jsonl, one line each, in order', async () => {
    const m = await acks();
    await m.appendLedger({ ts: T0, id: ID, dir: 'out', peer: 'win', state: 'spooled', reason: null, to: 'win/conv:vi-0123456789ab' });
    await m.appendLedger({ ts: T1, id: ID, dir: 'out', peer: 'win', state: 'accepted', reason: null });
    const lines = rawLines();
    assert.equal(lines.length, 2);
    assert.equal(JSON.parse(lines[0]).state, 'spooled');
    assert.equal(JSON.parse(lines[1]).state, 'accepted');
    const read = await m.readLedger();
    assert.deepEqual(read.map((l: any) => l.state), ['spooled', 'accepted']);
  });

  it('fills ts when absent and defaults reason to null', async () => {
    const m = await acks();
    await m.appendLedger({ id: ID, dir: 'in', peer: 'win', state: 'accepted' });
    const [l] = await m.readLedger();
    assert.match(l.ts, /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/);
    assert.equal(l.reason, null);
  });

  it('refuses a bad id, dir, or state', async () => {
    const m = await acks();
    await assert.rejects(m.appendLedger({ id: 'nope', dir: 'in', peer: 'win', state: 'accepted' }));
    await assert.rejects(m.appendLedger({ id: ID, dir: 'sideways', peer: 'win', state: 'accepted' }));
    await assert.rejects(m.appendLedger({ id: ID, dir: 'in', peer: 'win', state: 'delivered' }));
  });

  it('concurrent appends all land as whole lines', async () => {
    const m = await acks();
    const ids = Array.from({ length: 12 }, (_, i) => `bus-${String(i).padStart(12, '0')}`);
    await Promise.all(ids.map((id) => m.appendLedger({ ts: T0, id, dir: 'in', peer: 'win', state: 'accepted' })));
    assert.equal(rawLines().length, 12);
    assert.equal((await m.readLedger()).length, 12);
  });

  it('absent ledger reads as []; a corrupt line warns and is skipped, the rest survives', async () => {
    const m = await acks();
    assert.deepEqual(await m.readLedger(), []);
    mkdirSync(join(paHome(), 'bus'), { recursive: true });
    writeFileSync(
      join(paHome(), 'bus', 'ledger.jsonl'),
      `${JSON.stringify({ ts: T0, id: ID, dir: 'in', peer: 'win', state: 'accepted', reason: null })}\n{not json\n[1,2]\n${JSON.stringify({ ts: T1, id: ID, dir: 'in', peer: 'win', state: 'bogus', reason: null })}\n`,
      'utf8',
    );
    const warns: string[] = [];
    const orig = console.warn;
    console.warn = (...a: unknown[]) => { warns.push(a.map(String).join(' ')); };
    try {
      const read = await m.readLedger();
      assert.equal(read.length, 1);
    } finally {
      console.warn = orig;
    }
    assert.equal(warns.length, 3, warns.join('\n'));
    assert.ok(warns.every((w) => w.includes('[bus-acks] corrupt ledger line skipped')));
  });
});

describe('P6 ledger: fold and precedence', () => {
  const L = (state: string, ts: string, extra?: Record<string, unknown>, dir = 'out') =>
    ({ ts, id: ID, dir, peer: 'win', state, reason: null, ...extra });

  it('terminal beats accepted beats spooled beats failed, regardless of file order', async () => {
    const m = await acks();
    const order = (states: string[]) => {
      const key = `out:${ID}`;
      return m.foldLedger(states.map((s, i) => L(s, `2026-11-30T10:0${i}:00.000Z`))).get(key).state;
    };
    assert.equal(order(['failed', 'spooled']), 'spooled');
    assert.equal(order(['spooled', 'failed']), 'spooled');
    assert.equal(order(['accepted', 'spooled']), 'accepted');
    assert.equal(order(['consumed', 'accepted']), 'consumed');
    assert.equal(order(['accepted', 'consumed', 'spooled']), 'consumed');
    assert.equal(order(['refused', 'accepted']), 'refused');
    assert.equal(order(['expired', 'accepted']), 'expired');
  });

  it('within one rank the later time wins', async () => {
    const m = await acks();
    const f = m.foldLedger([L('failed', T1, { reason: 'later' }), L('failed', T0, { reason: 'earlier' })]);
    assert.equal(f.get(`out:${ID}`).reason, 'later');
  });

  it('dir keeps out and in separate: key is dir:id', async () => {
    const m = await acks();
    const f = m.foldLedger([L('spooled', T0, {}, 'out'), L('accepted', T0, {}, 'in')]);
    assert.deepEqual([...f.keys()].sort(), [`in:${ID}`, `out:${ID}`]);
  });

  it('carries optional fields and the accept time; notified is a flag, not a state', async () => {
    const m = await acks();
    const f = m.foldLedger([
      L('spooled', T0, { to: 'win/conv:vi-0123456789ab' }),
      L('accepted', T1),
      L('notified', T2),
    ]);
    const r = f.get(`out:${ID}`);
    assert.equal(r.state, 'accepted');
    assert.equal(r.acceptedAt, T1);
    assert.equal(r.notified, true);
    assert.equal(r.to, 'win/conv:vi-0123456789ab');
  });

  it('a consumed record keeps reader and deliveredTo', async () => {
    const m = await acks();
    const f = m.foldLedger([L('accepted', T0), L('consumed', T1, { reader: 'pa:card', deliveredTo: 'conv:vi-0123456789ab' })]);
    const r = f.get(`out:${ID}`);
    assert.equal(r.state, 'consumed');
    assert.equal(r.reader, 'pa:card');
    assert.equal(r.deliveredTo, 'conv:vi-0123456789ab');
  });
});

describe('P6 ledger: limit selection', () => {
  const rec = (id: string, state: string, ts: string, extra?: Record<string, unknown>, dir = 'out') =>
    ({ ts, id, dir, peer: 'win', state, reason: null, ...extra });

  it('outboundNeedingLimitNotice picks outbound accepted, unread past the limit, not yet notified', async () => {
    const m = await acks();
    const now = Date.parse(T2);
    const limit = 15 * 60_000;
    const lines = [
      rec('bus-000000000001', 'accepted', T0),                                   // 30 min old: yes
      rec('bus-000000000002', 'accepted', T1, undefined),                         // 25 min old: yes
      rec('bus-000000000003', 'accepted', '2026-11-30T10:20:00.000Z'),            // 10 min: no
      rec('bus-000000000004', 'accepted', T0), rec('bus-000000000004', 'consumed', T1), // consumed: no
      rec('bus-000000000005', 'accepted', T0), rec('bus-000000000005', 'notified', T1), // already notified: no
      rec('bus-000000000006', 'spooled', T0),                                     // not accepted: no
      rec('bus-000000000007', 'accepted', T0, undefined, 'in'),                   // inbound: no
    ];
    const picked = m.outboundNeedingLimitNotice(m.foldLedger(lines).values(), now, limit).map((r: any) => r.id).sort();
    assert.deepEqual(picked, ['bus-000000000001', 'bus-000000000002']);
  });
});

describe('P6 ledger: prune', () => {
  it('drops every line of terminal records older than maxAgeMs; keeps young terminals, non-terminals, and others', async () => {
    const m = await acks();
    const day = 86_400_000;
    const now = Date.parse('2026-12-10T00:00:00.000Z');
    const old = '2026-11-30T00:00:00.000Z';
    const fresh = '2026-12-09T00:00:00.000Z';
    const w = (id: string, state: string, ts: string, dir = 'in') => m.appendLedger({ ts, id, dir, peer: 'win', state, reason: null });
    await w('bus-000000000001', 'accepted', old); await w('bus-000000000001', 'consumed', old); // old terminal: gone
    await w('bus-000000000002', 'accepted', old); await w('bus-000000000002', 'expired', fresh); // young terminal: kept
    await w('bus-000000000003', 'accepted', old);                                               // old non-terminal: kept
    await w('bus-000000000004', 'failed', old, 'out');                                          // failed is not terminal: kept
    await w('bus-000000000005', 'accepted', old); await w('bus-000000000005', 'refused', old);  // old terminal: gone
    const r = await m.pruneLedger({ maxAgeMs: 7 * day, now });
    assert.equal(r.pruned, 4);
    const left = (await m.readLedger()).map((l: any) => `${l.id.slice(-1)}:${l.state}`);
    assert.deepEqual(left, ['2:accepted', '2:expired', '3:accepted', '4:failed']);
  });

  it('wave: a line that does not parse survives a prune rewrite', async () => {
    const m = await acks();
    const now = Date.parse('2026-12-10T00:00:00.000Z');
    await m.appendLedger({ ts: '2026-11-30T00:00:00.000Z', id: 'bus-000000000009', dir: 'in', peer: 'win', state: 'consumed', reason: null });
    appendFileSync(join(paHome(), 'bus', 'ledger.jsonl'), 'bus-legacy0000001 2026-11-29T00:00:00Z -\n', 'utf8');
    const r = await m.pruneLedger({ maxAgeMs: 86_400_000, now });
    assert.equal(r.pruned, 1);
    assert.deepEqual(rawLines(), ['bus-legacy0000001 2026-11-29T00:00:00Z -']);
  });

  it('TTL constants are 7 days', async () => {
    const m = await acks();
    assert.equal(m.BUS_QUARANTINE_TTL_MS, 604_800_000);
    assert.equal(m.BUS_LEDGER_TTL_MS, 604_800_000);
  });

  it('prune on an absent ledger is a no-op', async () => {
    const m = await acks();
    assert.equal((await m.pruneLedger({ maxAgeMs: 1 })).pruned, 0);
  });
});

describe('P6 compatibility exports (bus-drain / commands/bus.ts keep compiling)', () => {
  it('BUS_ACK_REALERT_TTL_MS is 900000 and busLedgerPath points at bus/ledger.jsonl', async () => {
    const m = await acks();
    const mm = await machines();
    assert.equal(m.BUS_ACK_REALERT_TTL_MS, 900_000);
    assert.equal(mm.busLedgerPath(), join(paHome(), 'bus', 'ledger.jsonl'));
  });

  it('unackedPastTtl lists accepted-never-consumed records past the TTL in the old entry shape', async () => {
    const m = await acks();
    const now = Date.parse(T2);
    await m.appendLedger({ ts: T0, id: 'bus-000000000001', dir: 'in', peer: 'win', state: 'accepted', reason: null });   // 30 min: yes
    await m.appendLedger({ ts: '2026-11-30T10:29:00.000Z', id: 'bus-000000000002', dir: 'in', peer: 'win', state: 'accepted', reason: null }); // fresh
    await m.appendLedger({ ts: T0, id: 'bus-000000000003', dir: 'in', peer: 'win', state: 'accepted', reason: null });
    await m.appendLedger({ ts: T1, id: 'bus-000000000003', dir: 'in', peer: 'win', state: 'consumed', reason: null });     // consumed
    const out = await m.unackedPastTtl({ now });
    assert.deepEqual(out, [{ msgId: 'bus-000000000001', acceptTs: T0, consumedTs: null }]);
    assert.deepEqual(await m.unackedPastTtl({ now, ttlMs: 60_000 }), [
      { msgId: 'bus-000000000001', acceptTs: T0, consumedTs: null },
      { msgId: 'bus-000000000002', acceptTs: '2026-11-30T10:29:00.000Z', consumedTs: null },
    ]);
  });
});
