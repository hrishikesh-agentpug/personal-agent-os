import './test-env-guard.js';
import { describe, it, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { mkdir, writeFile, utimes, readFile } from 'fs/promises';
import { existsSync } from 'fs';
import { dirname, join } from 'path';
import { createTempPaHome, cleanup } from './helpers.js';
import {
  sendBusMessage,
  listBusMessages,
  busQueuePath,
  busCursorPath,
  touchBusCursor,
  registerBusAddress,
  readBusRegistry,
  pruneBusCursors,
  addressFromCursorFilename,
  _resetBusQueueForTest,
} from '../src/lib/bus-queue.js';
import { writeJsonAtomic } from '../src/lib/atomic-write.js';
import { busPruneJob } from '../src/lib/maintenance/jobs/bus-prune.js';
import { busDir } from '../src/lib/bus-queue.js';
import type { MaintenanceJobContext } from '../src/lib/maintenance/types.js';

let dir: string;

function ctx(now = Date.now()): MaintenanceJobContext {
  return { now, everyMs: 86_400_000 };
}

/** Append a raw envelope with a chosen ts directly to a queue file. */
async function seedEnvelope(address: string, tsIso: string, id = 'bus-old01') {
  const env = { id, from: 'cli@x', to: address, ts: tsIso, hops: 0, body: 'aged mail', hash: 'h' + id };
  await mkdir(dirname(busQueuePath(address)), { recursive: true });
  await writeFile(busQueuePath(address), JSON.stringify(env) + '\n', 'utf8');
  return env;
}

/** Write a cursor file for an address with a chosen last_event_at, then set
 *  the file's mtime to `mtimeMs` so the age-based prune condition is testable
 *  independently of the cursor's own last_event_at field. */
async function seedCursor(address: string, lastEventAtIso: string, mtimeMs: number) {
  await mkdir(dirname(busCursorPath(address)), { recursive: true });
  await writeJsonAtomic(busCursorPath(address), {
    last_event: 'ev-seed',
    last_event_at: lastEventAtIso,
    pid: process.pid,
  });
  const d = new Date(mtimeMs);
  await utimes(busCursorPath(address), d, d);
}

beforeEach(async () => {
  dir = await createTempPaHome();
  _resetBusQueueForTest();
});

afterEach(async () => {
  _resetBusQueueForTest();
  await cleanup(dir);
});

describe('bus-prune', () => {
  it('expires envelopes older than 24h and keeps fresh ones — per-envelope, file survives', async () => {
    // Old envelope seeded first — seedEnvelope writes the file, so a
    // sendBusMessage append must come after or it is overwritten.
    await seedEnvelope('devin:fresh', new Date(Date.now() - 26 * 60 * 60_000).toISOString());
    await sendBusMessage({ from: 'cli@x', to: 'devin:fresh', body: 'new mail' });

    const res = await busPruneJob.run(ctx());
    assert.equal(res.touched, 1, 'one expired envelope removed');
    const remaining = await listBusMessages('devin:fresh');
    assert.equal(remaining.length, 1);
    assert.equal(remaining[0].body, 'new mail', 'the fresh envelope survives in place');
  });

  it('prunes phantom/unregistered queues nobody reads — the soft-read bound', async () => {
    // No registration, no cursor, nobody will ever read this — the whole
    // point of the job existing.
    await seedEnvelope('claude@repo#1462237725', new Date(Date.now() - 30 * 60 * 60_000).toISOString());

    const res = await busPruneJob.run(ctx());
    assert.equal(res.touched, 1);
    assert.deepEqual(await listBusMessages('claude@repo#1462237725'), []);
  });

  it('a corrupt queue file is skipped, not fatal', async () => {
    const p = busQueuePath('devin:corrupt');
    await mkdir(dirname(p), { recursive: true });
    await writeFile(p, '{not json\n', 'utf8');
    await seedEnvelope('devin:ok', new Date(Date.now() - 25 * 60 * 60_000).toISOString());

    const res = await busPruneJob.run(ctx());
    assert.equal(res.touched, 1, 'the valid queue still pruned');
    const { readFile } = await import('fs/promises');
    assert.equal(await readFile(p, 'utf8'), '{not json\n', 'the corrupt file was left byte-identical — skipped, not clobbered');
  });

  it('returns 0 when the queues dir is absent', async () => {
    const res = await busPruneJob.run(ctx());
    assert.equal(res.touched, 0);
  });

  it('reaps a registry row whose host pid is dead — the queue file survives untouched', async () => {
    // 2026-09-17: registry rows are TTL-free — a dead session's address
    // lingered forever and provider@repo sends kept fanning out to it.
    const { spawnSync } = await import('child_process');
    const { registerBusAddress, readBusRegistry } = await import('../src/lib/bus-queue.js');
    const { existsSync } = await import('fs');
    const deadPid = spawnSync(process.execPath, ['-e', 'process.exit(0)']).pid!;
    const addr = 'opencode@repo#111111';
    await registerBusAddress(addr, { capabilities: ['hooks'], worker: 'opencode', pid: deadPid });
    await sendBusMessage({ from: 'cli@x', to: addr, body: 'mail for the dead' });

    const res = await busPruneJob.run(ctx());
    assert.equal(res.touched, 1, 'one dead registry row reaped (fresh envelope untouched)');
    const reg = await readBusRegistry();
    assert.equal(reg[addr], undefined, 'dead-pid row removed from registry.json');
    assert.ok(existsSync(busQueuePath(addr)), 'reaping the row does NOT drop the queue — envelopes still expire on the 24h bound');
  });

  it('keeps live rows: fresh cursor, pid-less, and silent-host entries all survive', async () => {
    const { spawn } = await import('child_process');
    const { registerBusAddress, touchBusCursor, readBusRegistry } = await import('../src/lib/bus-queue.js');
    const silent = spawn(process.execPath, ['-e', 'setTimeout(() => {}, 30000)'], { stdio: 'ignore' });
    try {
      // Fresh cursor on its own address — the live session.
      await registerBusAddress('claude@repo#222222', { capabilities: ['hooks'], worker: 'claude', pid: process.pid });
      await touchBusCursor('claude@repo#222222', 'ev-live');
      // Pid-less row — agy-class / no host resolution: unprovable, kept.
      await registerBusAddress('agy@repo#333333', { capabilities: ['hooks'], worker: 'agy' });
      // Live pid, silent cursor, no OTHER live identity on that pid —
      // ambiguous (wedged or hookless session), kept.
      await registerBusAddress('devin@repo#444444', { capabilities: ['hooks'], worker: 'devin', pid: silent.pid });

      const res = await busPruneJob.run(ctx());
      assert.equal(res.touched, 0, 'no queue envelopes, no reapable rows');
      const reg = await readBusRegistry();
      for (const addr of ['claude@repo#222222', 'agy@repo#333333', 'devin@repo#444444']) {
        assert.ok(reg[addr], `${addr} kept`);
      }
    } finally {
      silent.kill();
    }
  });

  it('reaps a superseded row — live pid hosting a DIFFERENT live identity', async () => {
    // Same spawned-context rule as sweepDeadOwners: the pid outlives the
    // session generation that registered under it; the pid's CURRENT live
    // address proves the old row's generation is gone.
    const { spawnSync } = await import('child_process');
    const { registerBusAddress, touchBusCursor, readBusRegistry, busCursorPath } = await import('../src/lib/bus-queue.js');
    const { writeJsonAtomic } = await import('../src/lib/atomic-write.js');
    const livePid = process.pid;
    const oldGen = 'devin@repo#555555';
    const newGen = 'devin@repo#666666';
    await registerBusAddress(oldGen, { capabilities: ['hooks'], worker: 'devin', pid: livePid });
    await registerBusAddress(newGen, { capabilities: ['hooks'], worker: 'devin', pid: livePid });
    // oldGen's cursor is stale; newGen's is fresh — same pid, superseded.
    await writeJsonAtomic(busCursorPath(oldGen),
      { last_event: 'ev-old', last_event_at: new Date(Date.now() - 60 * 60_000).toISOString(), pid: livePid });
    await touchBusCursor(newGen, 'ev-new');

    const res = await busPruneJob.run(ctx());
    assert.equal(res.touched, 2, 'one dead registry row reaped + one orphaned cursor pruned');
    const reg = await readBusRegistry();
    assert.equal(reg[oldGen], undefined, 'superseded row reaped');
    assert.ok(reg[newGen], 'the live generation on the same pid is kept');
    assert.equal(existsSync(busCursorPath(oldGen)), false, 'oldGen cursor pruned as registry-absent');
    assert.ok(existsSync(busCursorPath(newGen)), 'live cursor kept');

    // Control: a superseded-posture row on a DEAD pid with NO live successor
    // still reaps via the dead-pid arm (belt and suspenders — no false keep).
    const deadPid = spawnSync(process.execPath, ['-e', 'process.exit(0)']).pid!;
    await registerBusAddress('devin@repo#777777', { capabilities: ['hooks'], worker: 'devin', pid: deadPid });
    const res2 = await busPruneJob.run(ctx());
    assert.equal(res2.touched, 1);
    assert.equal((await readBusRegistry())['devin@repo#777777'], undefined);
  });

  describe('cursor pruning', () => {
    it('addressFromCursorFilename decodes sanitized addresses', () => {
      assert.equal(addressFromCursorFilename('claude@repo#1.cursor.json'), 'claude@repo#1');
      assert.equal(addressFromCursorFilename('devin+fresh.cursor.json'), 'devin:fresh');
      assert.equal(addressFromCursorFilename('topic+13052.cursor.json'), 'topic:13052');
      assert.equal(addressFromCursorFilename('registry.json'), null);
      assert.equal(addressFromCursorFilename('user1@example.com'), null);
      assert.equal(addressFromCursorFilename('..cursor.json'), null, 'undecodable debris');
      assert.equal(addressFromCursorFilename('undefined.cursor.json'), null, 'no @ or : separator');
      assert.equal(addressFromCursorFilename('registry.cursor.json'), null);
    });

    it('prunes cursor files whose address is absent from the registry', async () => {
      // Cursor for an address nobody registered — orphaned debris.
      await touchBusCursor('opencode@repo#999999', 'ev-orphan');
      assert.ok(existsSync(busCursorPath('opencode@repo#999999')));

      const res = await busPruneJob.run(ctx());
      assert.equal(res.touched, 1, 'one orphaned cursor pruned');
      assert.equal(existsSync(busCursorPath('opencode@repo#999999')), false, 'orphan cursor file gone');
    });

    it('keeps cursor files whose address is registered and fresh', async () => {
      await registerBusAddress('opencode@repo#888888', { capabilities: ['hooks'], worker: 'opencode', pid: process.pid });
      await touchBusCursor('opencode@repo#888888', 'ev-live');
      assert.ok(existsSync(busCursorPath('opencode@repo#888888')));

      const res = await busPruneJob.run(ctx());
      assert.equal(res.touched, 0, 'no envelopes, no reapable rows, no stale cursors');
      assert.ok(existsSync(busCursorPath('opencode@repo#888888')), 'fresh registered cursor kept');
    });

    it('prunes stale cursor files whose address IS registered but mtime > 24h', async () => {
      await registerBusAddress('opencode@repo#777777', { capabilities: ['hooks'], worker: 'opencode', pid: process.pid });
      // Write a cursor file with a 48h-old mtime (but the address IS registered).
      await seedCursor('opencode@repo#777777', new Date(Date.now() - 48 * 60 * 60_000).toISOString(), Date.now() - 48 * 60 * 60_1000);
      assert.ok(existsSync(busCursorPath('opencode@repo#777777')));

      const res = await busPruneJob.run(ctx());
      assert.equal(res.touched, 1, 'one stale cursor pruned (mtime > 24h)');
      assert.equal(existsSync(busCursorPath('opencode@repo#777777')), false, 'stale registered cursor pruned');
    });

    it('prunes undecodable cursor filenames (legacy debris)', async () => {
      const dir = busDir();
      await mkdir(dir, { recursive: true });
      await writeFile(join(dir, '..cursor.json'), '{"last_event":"inbox","last_event_at":"2026-09-01T00:00:00.000Z"}', 'utf8');
      await writeFile(join(dir, 'undefined.cursor.json'), '{"last_event":"inbox"}', 'utf8');
      assert.ok(existsSync(join(dir, '..cursor.json')));
      assert.ok(existsSync(join(dir, 'undefined.cursor.json')));

      const res = await busPruneJob.run(ctx());
      assert.ok(res.touched >= 2, 'both undecodable cursor files pruned');
      assert.equal(existsSync(join(dir, '..cursor.json')), false);
      assert.equal(existsSync(join(dir, 'undefined.cursor.json')), false);
    });

    it('pruneBusCursors is independently callable', async () => {
      await touchBusCursor('devin@repo#555555', 'ev-test');
      assert.ok(existsSync(busCursorPath('devin@repo#555555')));

      const res = await pruneBusCursors();
      assert.equal(res.pruned, 1, 'orphaned cursor pruned by direct call');
      assert.equal(existsSync(busCursorPath('devin@repo#555555')), false);
    });

    it('returns 0 cursors pruned when no cursor files exist', async () => {
      const res = await pruneBusCursors();
      assert.equal(res.pruned, 0);
    });
  });

  it('job declaration: pa host, daily, destructive with queues + cursor + quarantine targets, sheddable', () => {
    assert.equal(busPruneJob.name, 'bus-prune');
    assert.equal(busPruneJob.host, 'pa');
    assert.equal(busPruneJob.everyMs, 86_400_000);
    assert.equal(busPruneJob.destructive, true);
    assert.equal(busPruneJob.shedWhenDegraded, true);
    assert.equal(busPruneJob.targets.length, 3, 'a destructive job must declare a RetentionTarget per file class');
    assert.ok(busPruneJob.targets[0].match.test('claude@repo#1.jsonl'));
    assert.equal(busPruneJob.targets[0].match.test('registry.json'), false);
    assert.equal(busPruneJob.targets[0].match.test('claude@repo#1.cursor.json'), false);
    assert.ok(busPruneJob.targets[0].note, 'per-envelope selection must be declared in the note');
    assert.ok(busPruneJob.targets[1].match.test('claude@repo#1.cursor.json'));
    assert.equal(busPruneJob.targets[1].match.test('claude@repo#1.jsonl'), false);
    assert.equal(busPruneJob.targets[1].match.test('registry.json'), false);
    assert.ok(busPruneJob.targets[1].note, 'cursor selection criteria must be declared in the note');
  });

  it('P7: declares the quarantine retention target (7 days, pa-owned, delete)', () => {
    const t = busPruneJob.targets[2];
    assert.ok(t, 'third target');
    assert.equal(t.resolve(), join(process.env.PA_HOME as string, 'bus', 'quarantine'));
    assert.equal(t.maxAgeMs, 604_800_000);
    assert.equal(t.action, 'delete');
    assert.equal(t.ownership, 'pa-owned');
    assert.ok(t.match.test('bus-0123456789ab.json'));
    assert.equal(t.match.test('notes.txt'), false);
  });

  describe('P7 expiry notices', () => {
    async function seedFull(address: string, over: Record<string, unknown>) {
      const env = {
        id: 'bus-0123456789ab', from: 'claude@x#1', to: address,
        ts: new Date(Date.now() - 26 * 60 * 60_000).toISOString(),
        hops: 0, body: 'aged mail', hash: 'hfull', sender_profile: 'work', class: 'coordination', ...over,
      };
      await mkdir(dirname(busQueuePath(address)), { recursive: true });
      await writeFile(busQueuePath(address), JSON.stringify(env) + '\n', 'utf8');
      return env;
    }

    it('tells a local sender when an unread envelope expires', async () => {
      await seedFull('devin:gone', {});
      await busPruneJob.run(ctx());
      const notes = await listBusMessages('claude@x#1');
      assert.equal(notes.length, 1);
      assert.equal(notes[0].from, 'pa:bus');
      assert.match(String(notes[0].body), /^\[pa bus\] Your message bus-0123456789ab to devin:gone expired unread after 24 hours and was removed\.$/);
    });

    it('sends no notice when the owner had read it, when untagged, or when the sender is remote', async () => {
      await seedFull('devin:read', { readBy: ['devin:read'] });
      await busPruneJob.run(ctx());
      assert.deepEqual(await listBusMessages('claude@x#1'), []);
      await seedFull('devin:untagged', { sender_profile: undefined });
      await busPruneJob.run(ctx());
      assert.deepEqual(await listBusMessages('claude@x#1'), []);
      await seedFull('devin:remote', { from: 'win/claude@x#1' });
      await busPruneJob.run(ctx());
      assert.deepEqual(await listBusMessages('claude@x#1'), []);
    });

    it('an unread envelope with origin records expired and queues an expired receipt (recordInboundExpired)', async () => {
      await mkdir(join(dir, 'bus'), { recursive: true });
      await writeFile(join(dir, 'bus', 'machines.json'), JSON.stringify({
        version: 2,
        machines: { mac: { profile: 'work', self: true }, win: { profile: 'personal', route: { host: 'h', keyPath: '/k' } } },
      }), 'utf8');
      const { appendLedger } = await import('../src/lib/bus-acks.js');
      await appendLedger({ id: 'bus-0123456789ab', dir: 'in', peer: 'win', state: 'accepted', reason: null, to: 'devin:gone' });
      await seedFull('devin:gone', {
        from: 'win/claude@x#1', sender_profile: 'personal',
        origin: { machine: 'win', profile: 'personal', acceptedAt: new Date(Date.now() - 25 * 3600_000).toISOString() },
      });
      await busPruneJob.run(ctx());
      assert.deepEqual(await listBusMessages('claude@x#1'), [], 'a remote sender is never noticed locally');
      const ledger = (await readFile(join(dir, 'bus', 'ledger.jsonl'), 'utf8')).split('\n').filter(Boolean).map((l) => JSON.parse(l));
      assert.equal(ledger.at(-1).state, 'expired');
      assert.equal(ledger.at(-1).dir, 'in');
      const box = (await readFile(join(dir, 'bus', 'outbox.jsonl'), 'utf8')).split('\n').filter(Boolean).map((l) => JSON.parse(l));
      assert.equal(box.length, 1);
      assert.equal(box[0].peer, 'win');
      assert.equal(box[0].receipt.state, 'expired');
      assert.equal(box[0].receipt.re, 'bus-0123456789ab');
      assert.equal(box[0].receipt.from, 'mac/pa:bus');
    });

    it('prunes terminal ledger records older than 7 days', async () => {
      const { appendLedger } = await import('../src/lib/bus-acks.js');
      const old = new Date(Date.now() - 8 * 86_400_000).toISOString();
      await appendLedger({ id: 'bus-aaaaaaaaaaaa', dir: 'in', peer: 'win', state: 'refused', reason: 'oversize', ts: old });
      await appendLedger({ id: 'bus-bbbbbbbbbbbb', dir: 'in', peer: 'win', state: 'accepted', reason: null, ts: old });
      await busPruneJob.run(ctx());
      const ledger = (await readFile(join(dir, 'bus', 'ledger.jsonl'), 'utf8')).split('\n').filter(Boolean).map((l) => JSON.parse(l));
      assert.deepEqual(ledger.map((l) => l.id), ['bus-bbbbbbbbbbbb']);
    });
  });
});
