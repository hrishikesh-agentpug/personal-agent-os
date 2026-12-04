import './test-env-guard.js';

import { describe, it, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync } from 'fs';
import { mkdir, readFile, writeFile } from 'fs/promises';
import { join } from 'path';
import { createTempPaHome, createTempSecrets, cleanup } from './helpers.js';
import {
  appendDeliveryDlq,
  loadDeliveryDlq,
  writeDeliveryDlq,
  flushDeliveryDlq,
  deliveryDlqPath,
  DELIVERY_DLQ_MAX_AGE_MS,
  DELIVERY_DLQ_QUARANTINE_THRESHOLD,
  type DeliveryDlqEntry,
} from '../src/lib/delivery-dlq.js';
import { resetRedactCache } from '../src/lib/redact.js';

let tempDir: string;

beforeEach(async () => {
  tempDir = await createTempPaHome();
});

afterEach(async () => {
  await cleanup(tempDir);
});

function dlqFile(): string {
  return join(tempDir, 'voice-inbox', 'delivery-dlq.jsonl');
}

function entry(over: Partial<DeliveryDlqEntry> = {}): DeliveryDlqEntry {
  return {
    ts: new Date().toISOString(),
    destination: '0_5',
    subject: 'subject',
    body: 'body',
    ref_id: 's-aaaa1111bbbb',
    reason: 'card-failed',
    ...over,
  };
}

async function readLines(): Promise<string[]> {
  try {
    return (await readFile(dlqFile(), 'utf8')).split('\n').filter((l) => l.trim());
  } catch {
    return [];
  }
}

describe('appendDeliveryDlq + loadDeliveryDlq', () => {
  it('appends a well-formed line under the file lock, minting q_id', async () => {
    await appendDeliveryDlq(entry(), { paHomeDir: tempDir });
    const lines = await readLines();
    assert.equal(lines.length, 1);
    const parsed = JSON.parse(lines[0]);
    assert.match(parsed.q_id, /^d-[0-9a-f]{12}$/);
    assert.equal(parsed.destination, '0_5');
    assert.equal(parsed.reason, 'card-failed');
    const { entries, dropped } = await loadDeliveryDlq({ paHomeDir: tempDir });
    assert.equal(entries.length, 1);
    assert.equal(dropped, 0);
  });

  it('redacts secret-shaped text at write (the persistence seam)', async () => {
    await createTempSecrets(tempDir, 'MY_TOKEN=supersecret-value-12345\n');
    resetRedactCache();
    try {
      await appendDeliveryDlq(
        entry({ body: 'call failed with supersecret-value-12345 inside', subject: 'supersecret-value-12345 headline' }),
        { paHomeDir: tempDir },
      );
      const raw = await readFile(dlqFile(), 'utf8');
      assert.ok(raw.includes('<redacted:'), 'secret value redacted at write');
      assert.ok(!raw.includes('supersecret-value-12345'), 'literal secret never persisted');
    } finally {
      resetRedactCache();
    }
  });

  it('TTL-at-read: non-quarantined entries older than 24h drop', async () => {
    const stale = entry({ ts: new Date(Date.now() - DELIVERY_DLQ_MAX_AGE_MS - 60_000).toISOString() });
    const fresh = entry();
    const quarantinedStale = entry({
      ts: new Date(Date.now() - DELIVERY_DLQ_MAX_AGE_MS * 3).toISOString(),
      quarantined: true, attempts: 9,
    });
    await appendDeliveryDlq(stale, { paHomeDir: tempDir });
    await appendDeliveryDlq(fresh, { paHomeDir: tempDir });
    await appendDeliveryDlq(quarantinedStale, { paHomeDir: tempDir });
    const { entries, dropped } = await loadDeliveryDlq({ paHomeDir: tempDir });
    assert.equal(entries.length, 2);
    assert.equal(dropped, 1);
    assert.ok(entries.some((e) => e.quarantined === true), 'quarantined survives TTL');
  });

  it('corrupt lines drop out of load without throwing', async () => {
    await mkdir(join(tempDir, 'voice-inbox'), { recursive: true });
    await writeFile(
      dlqFile(),
      JSON.stringify(entry()) + '\n{not json\n{"destination":1}\n\n' + JSON.stringify(entry()) + '\n',
      'utf8',
    );
    const { entries, dropped } = await loadDeliveryDlq({ paHomeDir: tempDir });
    assert.equal(entries.length, 2);
    assert.equal(dropped, 2);
  });

  it('missing file loads as empty, never throws', async () => {
    const { entries, dropped } = await loadDeliveryDlq({ paHomeDir: tempDir });
    assert.equal(entries.length, 0);
    assert.equal(dropped, 0);
  });
});

describe('writeDeliveryDlq', () => {
  it('rewrites the file with exactly the given set', async () => {
    await appendDeliveryDlq(entry(), { paHomeDir: tempDir });
    await writeDeliveryDlq([entry({ ref_id: 's-keep00000001' }), entry({ ref_id: 's-keep00000002' })], { paHomeDir: tempDir });
    const { entries } = await loadDeliveryDlq({ paHomeDir: tempDir });
    assert.equal(entries.length, 2);
    assert.deepEqual(entries.map((e) => e.ref_id).sort(), ['s-keep00000001', 's-keep00000002']);
  });

  it('an empty set unlinks the file', async () => {
    await appendDeliveryDlq(entry(), { paHomeDir: tempDir });
    await writeDeliveryDlq([], { paHomeDir: tempDir });
    assert.equal(existsSync(dlqFile()), false);
  });
});

describe('lock serialization', () => {
  it('two concurrent appends both land — file well-formed, nothing lost', async () => {
    await Promise.all([
      appendDeliveryDlq(entry({ ref_id: 's-conc11111111' }), { paHomeDir: tempDir }),
      appendDeliveryDlq(entry({ ref_id: 's-conc22222222' }), { paHomeDir: tempDir }),
      appendDeliveryDlq(entry({ ref_id: 's-conc33333333' }), { paHomeDir: tempDir }),
    ]);
    const lines = await readLines();
    assert.equal(lines.length, 3);
    for (const l of lines) JSON.parse(l); // every line parses
    const { entries } = await loadDeliveryDlq({ paHomeDir: tempDir });
    assert.equal(entries.length, 3);
  });

  it('concurrent appends serialize; a LATER writeDeliveryDlq overwrites by contract', async () => {
    // Lock-serialization guarantee: racing appends both land (order irrelevant).
    await Promise.all([
      appendDeliveryDlq(entry({ ref_id: 's-race11111111' }), { paHomeDir: tempDir }),
      appendDeliveryDlq(entry({ ref_id: 's-race22222222' }), { paHomeDir: tempDir }),
    ]);
    const { entries: afterRace } = await loadDeliveryDlq({ paHomeDir: tempDir });
    const raceRefs = afterRace.map((e) => e.ref_id).sort();
    assert.deepEqual(raceRefs, ['s-race11111111', 's-race22222222'], 'both racing appends land');
    // Honest write-after-append contract: writeDeliveryDlq writes whatever set
    // it is given — it does NOT re-read the file, so a later rewrite REPLACES
    // earlier appends. That is the documented API (flushDeliveryDlq is the
    // merge-under-lock path), not a race to assert against.
    await writeDeliveryDlq([entry({ ref_id: 's-final0000000' })], { paHomeDir: tempDir });
    const { entries: final } = await loadDeliveryDlq({ paHomeDir: tempDir });
    assert.deepEqual(final.map((e) => e.ref_id), ['s-final0000000'], 'a later rewrite wins outright');
  });
});

describe('flushDeliveryDlq — replay', () => {
  it('absent file → zero result, never throws', async () => {
    const r = await flushDeliveryDlq({ paHomeDir: tempDir, deliverFn: async () => { throw new Error('never called'); } });
    assert.deepEqual(r, { delivered: 0, retried: 0, quarantined: 0, dropped: 0, remaining: 0 });
  });

  it('delivered entries are consumed; empty remaining unlinks the file', async () => {
    await appendDeliveryDlq(entry(), { paHomeDir: tempDir });
    const calls: Array<{ destination?: string; skillName?: string }> = [];
    const r = await flushDeliveryDlq({
      paHomeDir: tempDir,
      deliverFn: async (input) => {
        calls.push({ destination: input.destination?.conversation, skillName: input.opts?.skillName });
        return { delivered: true, channel: 'pwa', requestedChannel: 'pwa', reason: 'sent' };
      },
    });
    assert.equal(r.delivered, 1);
    assert.equal(r.remaining, 0);
    assert.equal(existsSync(dlqFile()), false);
    assert.equal(calls[0].destination, '0_5', 'replay rides the stored key verbatim');
  });

  it('replay passes the stored skill through as opts.skillName', async () => {
    await appendDeliveryDlq(entry({ skill: 'reading-list-guide' }), { paHomeDir: tempDir });
    let seen: string | undefined;
    await flushDeliveryDlq({
      paHomeDir: tempDir,
      deliverFn: async (input) => {
        seen = input.opts?.skillName;
        return { delivered: true, channel: 'pwa', requestedChannel: 'pwa', reason: 'sent' };
      },
    });
    assert.equal(seen, 'reading-list-guide');
  });

  it('failed replay retries with attempts+1', async () => {
    await appendDeliveryDlq(entry({ attempts: 1 }), { paHomeDir: tempDir });
    const r = await flushDeliveryDlq({
      paHomeDir: tempDir,
      deliverFn: async () => ({ delivered: false, channel: 'pwa', requestedChannel: 'pwa', reason: 'send-failed' }),
    });
    assert.equal(r.retried, 1);
    assert.equal(r.remaining, 1);
    const { entries } = await loadDeliveryDlq({ paHomeDir: tempDir });
    assert.equal(entries[0].attempts, 2);
    assert.equal(entries[0].quarantined, undefined);
  });

  it('a throwing deliverFn counts as a failed replay (attempts+1), never propagates', async () => {
    await appendDeliveryDlq(entry(), { paHomeDir: tempDir });
    const r = await flushDeliveryDlq({
      paHomeDir: tempDir,
      deliverFn: async () => { throw new Error('demux exploded'); },
    });
    assert.equal(r.retried, 1);
    assert.equal(r.remaining, 1);
  });

  it('attempts reaching 5 quarantines + pages ONCE via notifyFn', async () => {
    await appendDeliveryDlq(entry({ attempts: DELIVERY_DLQ_QUARANTINE_THRESHOLD - 1 }), { paHomeDir: tempDir });
    const pages: Array<{ subject: string; body: string; dedupKey?: string }> = [];
    const r = await flushDeliveryDlq({
      paHomeDir: tempDir,
      deliverFn: async () => ({ delivered: false, channel: 'pwa', requestedChannel: 'pwa', reason: 'send-failed' }),
      notifyFn: async (subject, body, opts) => {
        pages.push({ subject, body, dedupKey: opts?.dedupKey });
        return {};
      },
    });
    assert.equal(r.quarantined, 1);
    assert.equal(pages.length, 1);
    assert.match(pages[0].subject, /quarantined/);
    assert.equal(pages[0].dedupKey, 'pwa-dlq-quarantined');
    const { entries } = await loadDeliveryDlq({ paHomeDir: tempDir });
    assert.equal(entries[0].quarantined, true);
    assert.equal(entries[0].attempts, DELIVERY_DLQ_QUARANTINE_THRESHOLD);
  });

  it('BUGWAVE-RCAFIX B5: the quarantine page is ONE family-keyed summary — no per-entry dedupInstance, refs ride the body', async () => {
    await appendDeliveryDlq(entry({ ref_id: 's-deadbeef0001', attempts: DELIVERY_DLQ_QUARANTINE_THRESHOLD - 1 }), { paHomeDir: tempDir });
    const pages: Array<{ subject: string; body: string; dedupKey?: string; dedupInstance?: string }> = [];
    const r = await flushDeliveryDlq({
      paHomeDir: tempDir,
      deliverFn: async () => ({ delivered: false, channel: 'pwa', requestedChannel: 'pwa', reason: 'send-failed' }),
      notifyFn: async (subject, body, opts) => {
        pages.push({ subject, body, dedupKey: (opts as any)?.dedupKey, dedupInstance: (opts as any)?.dedupInstance });
        return {};
      },
    });
    assert.equal(r.quarantined, 1);
    assert.equal(pages.length, 1);
    assert.equal(pages[0].dedupKey, 'pwa-dlq-quarantined');
    assert.equal(pages[0].dedupInstance, undefined, 'one summary per flush — no per-entry instance scoping left');
    assert.match(pages[0].body, /s-deadbeef0001/, 'the quarantined ref stays visible in the summary body');
  });

  it('BUGWAVE-RCAFIX B5: N quarantines in one flush cost exactly ONE summary page listing the refs', async () => {
    await appendDeliveryDlq(entry({ ref_id: 's-two000000001', attempts: DELIVERY_DLQ_QUARANTINE_THRESHOLD - 1 }), { paHomeDir: tempDir });
    await appendDeliveryDlq(entry({ ref_id: 's-two000000002', attempts: DELIVERY_DLQ_QUARANTINE_THRESHOLD - 1 }), { paHomeDir: tempDir });
    const pages: Array<{ subject: string; body: string }> = [];
    const r = await flushDeliveryDlq({
      paHomeDir: tempDir,
      deliverFn: async () => ({ delivered: false, channel: 'pwa', requestedChannel: 'pwa', reason: 'send-failed' }),
      notifyFn: async (subject, body) => {
        pages.push({ subject, body });
        return {};
      },
    });
    assert.equal(r.quarantined, 2);
    assert.equal(pages.length, 1, 'one summary page per flush cycle, not one per entry');
    assert.match(pages[0].subject, /2 Delivery DLQ entries quarantined/);
    assert.match(pages[0].body, /s-two000000001/);
    assert.match(pages[0].body, /s-two000000002/);
  });

  it('BUGWAVE-RCAFIX B5 can-fail: the quarantine page cannot append to the DLQ it reports on', async () => {
    // The 2026-09-28→30 storm mechanism (RCA §4 layer 2): the page rides the
    // SAME broken send channel; deliverOperatorOutput's default appendDlqFn
    // then lands a FRESH entry for the failed page, which quarantines in turn.
    // The page opts must carry a neutered appendDlqFn (the replay precedent at
    // the deliver() call) — this seam calls whatever it was actually given, so
    // the line-count assertion tells a real append from the neuter.
    await appendDeliveryDlq(entry({ ref_id: 's-amp000000001', attempts: DELIVERY_DLQ_QUARANTINE_THRESHOLD - 1 }), { paHomeDir: tempDir });
    let sawAppendDlqFn = false;
    const r = await flushDeliveryDlq({
      paHomeDir: tempDir,
      deliverFn: async () => ({ delivered: false, channel: 'pwa', requestedChannel: 'pwa', reason: 'send-failed' }),
      notifyFn: async (_subject, _body, opts) => {
        const append = (opts as any)?.delivery?.appendDlqFn;
        sawAppendDlqFn = typeof append === 'function';
        await append?.(entry({ ref_id: 's-injected999' }));
        return {};
      },
    });
    assert.equal(r.quarantined, 1);
    assert.equal(sawAppendDlqFn, true, 'the page opts must carry an appendDlqFn seam (the neuter)');
    const lines = await readLines();
    assert.equal(lines.length, 1, 'a failed page must leave exactly the one quarantined entry — no self-sustaining loop');
    assert.equal(JSON.parse(lines[0]).ref_id, 's-amp000000001', 'the injected page-failure append must be a no-op');
  });

  it('quarantined entries are never retried', async () => {
    await appendDeliveryDlq(entry({ quarantined: true, attempts: 7 }), { paHomeDir: tempDir });
    let deliverCalls = 0;
    const r = await flushDeliveryDlq({
      paHomeDir: tempDir,
      deliverFn: async () => { deliverCalls++; return { delivered: false, channel: 'pwa', requestedChannel: 'pwa', reason: 'send-failed' }; },
    });
    assert.equal(deliverCalls, 0);
    assert.equal(r.remaining, 1);
  });

  it('storm regression (2026-09-28): a failed replay never re-appends a NEW DLQ entry via its own appendDlqFn — the flush loop owns retry/quarantine accounting alone', async () => {
    await appendDeliveryDlq(entry(), { paHomeDir: tempDir });
    let sawAppendDlqFn = false;
    const r = await flushDeliveryDlq({
      paHomeDir: tempDir,
      // Simulates deliverOperatorOutput's OWN internal DLQ append (the
      // pre-fix default) firing on a failed replay — a real, un-neutered
      // appendDlqFn would add a second, brand-new-q_id line to the file on
      // TOP of this loop's own retry bookkeeping, which is exactly the
      // 4-hour, 12k-line storm this regression pins. The fix passes a
      // no-op appendDlqFn into `deliver()`'s opts; this seam calls whatever
      // it was actually given so the assertion below tells the two apart.
      deliverFn: async (input) => {
        sawAppendDlqFn = typeof (input.opts as any)?.appendDlqFn === 'function';
        await (input.opts as any)?.appendDlqFn?.(entry({ ref_id: 's-injected000' }));
        return { delivered: false, channel: 'pwa', requestedChannel: 'pwa', reason: 'send-failed' };
      },
    });
    assert.equal(sawAppendDlqFn, true, 'flushDeliveryDlq must pass an appendDlqFn seam into deliver()');
    assert.equal(r.retried, 1);
    const lines = await readLines();
    assert.equal(lines.length, 1, 'a failed replay must leave exactly the one retried entry — no duplicate line');
    const parsed = JSON.parse(lines[0]);
    assert.notEqual(parsed.ref_id, 's-injected000', 'the simulated internal append must be a no-op');
    assert.equal(parsed.attempts, 1);
  });

  it('corrupt + expired lines drop out of the rewrite', async () => {
    await mkdir(join(tempDir, 'voice-inbox'), { recursive: true });
    const stale = entry({ ts: new Date(Date.now() - DELIVERY_DLQ_MAX_AGE_MS - 1).toISOString() });
    await writeFile(
      dlqFile(),
      '{broken line\n' + JSON.stringify(stale) + '\n' + JSON.stringify(entry()) + '\n',
      'utf8',
    );
    const r = await flushDeliveryDlq({
      paHomeDir: tempDir,
      deliverFn: async () => ({ delivered: true, channel: 'pwa', requestedChannel: 'pwa', reason: 'sent' }),
    });
    assert.equal(r.dropped, 2);
    assert.equal(r.delivered, 1);
    assert.equal(existsSync(dlqFile()), false, 'all consumed+dropped ⇒ file unlinked');
  });

  it('an append mid-replay survives the merge (never clobbered)', async () => {
    await appendDeliveryDlq(entry({ ref_id: 's-old000000000' }), { paHomeDir: tempDir });
    const r = await flushDeliveryDlq({
      paHomeDir: tempDir,
      deliverFn: async () => {
        // A nested delivery failure lands a NEW line while the lock is released.
        await appendDeliveryDlq(entry({ ref_id: 's-midflight0000' }), { paHomeDir: tempDir });
        return { delivered: true, channel: 'pwa', requestedChannel: 'pwa', reason: 'sent' };
      },
    });
    assert.equal(r.delivered, 1);
    const { entries } = await loadDeliveryDlq({ paHomeDir: tempDir });
    assert.equal(entries.length, 1);
    assert.equal(entries[0].ref_id, 's-midflight0000', 'the mid-replay append is kept verbatim');
  });

  it('a concurrent flush pass under contention — entries processed once', async () => {
    await appendDeliveryDlq(entry({ ref_id: 's-a11111111111' }), { paHomeDir: tempDir });
    await appendDeliveryDlq(entry({ ref_id: 's-b22222222222' }), { paHomeDir: tempDir });
    const delivered: string[] = [];
    const mk = () => flushDeliveryDlq({
      paHomeDir: tempDir,
      deliverFn: async (input) => {
        delivered.push(input.opts ? 'x' : 'y');
        return { delivered: true, channel: 'pwa', requestedChannel: 'pwa', reason: 'sent' };
      },
    });
    const [r1, r2] = await Promise.all([mk(), mk()]);
    assert.equal(r1.delivered + r2.delivered, 2, 'each entry replayed exactly once');
    assert.equal(existsSync(dlqFile()), false);
  });
});

describe('deliveryDlqPath', () => {
  it('resolves under ~/.pa/voice-inbox', () => {
    assert.equal(deliveryDlqPath(tempDir), join(tempDir, 'voice-inbox', 'delivery-dlq.jsonl'));
  });
});
