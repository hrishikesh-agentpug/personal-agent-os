/**
 * WP-2 self-heal proof-of-delivery dedup + serial-hold pause (2026-11-03
 * seamless-supervision brief; design §1 records the two false positives this
 * fixes — 2026-11-02 15:41 UTC, a healthy carrier whose worker had not
 * STARTED yet, and 16:48 UTC, a follow-up carrier legitimately serial-held
 * ~40 min behind a busy conversation — both times the hold-expiry arm
 * appended a duplicate rescue carrier).
 *
 * Pinned contract:
 *  - SH1 (dedup): marker held past the cap + a destination thread record with
 *    a matching NON-terminal voiceTaskIds entry (the probe resolves true) →
 *    NO rescue carrier, marker consumed, "delivery already proven" info line,
 *    no typed-route-gave-up warn. The destination thread store is proof the
 *    carrier LANDED, independent of worker start.
 *  - SH2 (keep-working): probe false + task row still routed → rescue carrier
 *    appended exactly as today — the genuine-strand rescue (2026-11-03
 *    03:15 UTC) MUST keep working; this arm is its purpose.
 *  - SH3 (fail-open): a throwing probe falls through to today's append.
 *  - SH4 (serial-hold pause): while the destination conversation is
 *    serial-held by this drain's own serial gate (admission busy), the
 *    marker-hold clock PAUSES — expiry must not fire mid-hold; once the gate
 *    frees, the normal hold/expiry path resumes. A serially held carrier is
 *    DELIVERED, not stranded.
 *
 * Can-fail: SH1 and SH4 go red against the pre-WP-2 drain (the carrier is
 * appended / the hold expires mid-hold); SH2 and SH3 pass both before and
 * after (they pin the unchanged paths).
 */
import { describe, it, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'fs/promises';
import { tmpdir } from 'os';
import { join } from 'path';
import {
  createRouteQueueDrain,
  ROUTE_QUEUE_FILENAME,
  VOICE_INBOX_ENTRY_PREFIX,
  _resetHeldLogForTest,
  type DrainRouteQueueOpts,
  type RouteQueueEntry,
} from '../src/lib/route-queue-drain.js';
import { flushLog } from '../src/lib/log.js';

const TASK_ID = 'vi-3c4d5e6f7a8b';
const MARKER_Q_ID = 'rq-dd01dd01dd01';
const MARKER_TEXT = `${VOICE_INBOX_ENTRY_PREFIX}${TASK_ID}] awaiting placement`;
const CARRIER_TEXT = 'CARRIER (self-heal composed text)';

function markerEntry(): RouteQueueEntry {
  return {
    q_id: MARKER_Q_ID,
    ts: new Date().toISOString(),
    task_id: TASK_ID,
    tenant_id: 't',
    chat_id: -100,
    thread_id: 5,
    text: MARKER_TEXT,
    ref_id: 's-eeeeeeeeeeee',
  };
}

function routedStates(ids: string[]): Map<string, { state: string }> {
  return new Map(ids.map((id) => [id, { state: 'routed' }]));
}

function taskRow(): NonNullable<Awaited<ReturnType<NonNullable<DrainRouteQueueOpts['readTaskRowFn']>>>> {
  return {
    routed_to: '-100_5',
    tenant_id: 't',
    request_text: 'do the thing',
    conversation_id: 'conv-1',
    continuation_has_history: false,
    device_os: null,
    device_install: null,
    device_timezone: null,
    device_locale: null,
  };
}

const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));

let dir: string;
let savedPaHome: string | undefined;
let destPath: string;

async function queuePath(name: string, lines: string[]): Promise<string> {
  const p = join(dir, name);
  await writeFile(p, lines.map((l) => l + '\n').join(''), 'utf8');
  return p;
}

/** The destination channel queue the self-heal appends to (chat -100 →
 *  telegram file under PA_HOME/voice-inbox). Seeded so "bytes unchanged" is
 *  observable. */
async function seedDestQueue(): Promise<void> {
  destPath = join(dir, 'voice-inbox', ROUTE_QUEUE_FILENAME);
  await mkdir(join(dir, 'voice-inbox'), { recursive: true });
  await writeFile(destPath, 'SEED LINE\n', 'utf8');
}

async function appLogText(): Promise<string> {
  await flushLog();
  try {
    return await readFile(join(dir, 'app.log.jsonl'), 'utf8');
  } catch {
    return ''; // no log line was ever written
  }
}

beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), 'pa-route-drain-selfheal-'));
  savedPaHome = process.env.PA_HOME;
  process.env.PA_HOME = dir;
  _resetHeldLogForTest();
  await seedDestQueue();
});

afterEach(async () => {
  await flushLog(); // never drain queued appends into a removed PA_HOME
  if (savedPaHome === undefined) delete process.env.PA_HOME;
  else process.env.PA_HOME = savedPaHome;
  // maxRetries: Windows occasionally ENOTEMPTYs a recursive rm on fresh files.
  await rm(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
});

describe('carrier self-heal dedup + serial-hold pause (WP-2, 2026-11-03)', () => {
  it('SH1 can-fail: hold expired + probe TRUE (live non-terminal thread record) → NO rescue carrier, marker consumed, no gave-up warn', async () => {
    const p = await queuePath('q-sh1.jsonl', [JSON.stringify(markerEntry())]);
    const probeCalls: Array<[string, string]> = [];
    const drain = createRouteQueueDrain({
      injectFn: () => {},
      channelPolicy: { own: 'telegram' },
      taskStatesFn: (ids) => routedStates(ids),
      typedRouteFn: () => 'hold',
      routedMarkerHoldMaxMs: 0,
      readTaskRowFn: async () => taskRow(),
      composeCarrierEntryFn: () => CARRIER_TEXT,
      destinationThreadProbeFn: async (destKey: string, taskId: string) => {
        probeCalls.push([destKey, taskId]);
        return true;
      },
    } as DrainRouteQueueOpts);
    const before = await readFile(destPath, 'utf8');
    const n = await drain(p);
    assert.equal(n, 0);
    // The probe was consulted with the TENANT-SUFFIXED store key (member-tenant
    // leak fence WP-3, spec §6 WP-3.1): the task row's tenant 't' resolves
    // fail-closed to member here (no ledger in the test env), so the probe
    // receives '<chat>_<thread>.t' — probing the bare operator key would find
    // nothing of hers and re-fire the duplicate-rescue defect the fence exists
    // to stop.
    assert.deepEqual(probeCalls, [['-100_5.t', TASK_ID]]);
    // Delivery proven: the destination queue file is byte-identical — NO
    // duplicate rescue carrier was appended.
    assert.equal(await readFile(destPath, 'utf8'), before, 'a duplicate rescue carrier was appended to the destination queue');
    // The stale marker is consumed.
    assert.doesNotMatch(await readFile(p, 'utf8'), new RegExp(MARKER_Q_ID));
    // The dedup info line replaces the gave-up warn and no self-heal ran.
    const log = await appLogText();
    assert.match(log, /delivery already proven by a live thread record/);
    assert.doesNotMatch(log, /typed-route-gave-up/);
    assert.doesNotMatch(log, /carrier self-heal: appended missing carrier entry/);
  });

  it('SH2 keep-working: hold expired + probe FALSE + task row still routed → rescue carrier appended exactly as today', async () => {
    const p = await queuePath('q-sh2.jsonl', [JSON.stringify(markerEntry())]);
    const drain = createRouteQueueDrain({
      injectFn: () => {},
      channelPolicy: { own: 'telegram' },
      taskStatesFn: (ids) => routedStates(ids),
      typedRouteFn: () => 'hold',
      routedMarkerHoldMaxMs: 0,
      readTaskRowFn: async () => taskRow(),
      composeCarrierEntryFn: () => CARRIER_TEXT,
      destinationThreadProbeFn: async () => false,
    } as DrainRouteQueueOpts);
    const n = await drain(p);
    assert.equal(n, 0);
    // The genuine-strand rescue path is intact: the carrier landed on the
    // destination queue and the marker is consumed.
    const dest = await readFile(destPath, 'utf8');
    assert.match(dest, new RegExp(TASK_ID));
    assert.match(dest, new RegExp(CARRIER_TEXT.replace(/[()]/g, '\\$&')));
    assert.doesNotMatch(await readFile(p, 'utf8'), new RegExp(MARKER_Q_ID));
    const log = await appLogText();
    assert.match(log, /typed-route-gave-up/);
    assert.match(log, /carrier self-heal: appended missing carrier entry/);
  });

  it('SH3 fail-open: a THROWING probe falls through to today’s rescue append', async () => {
    const p = await queuePath('q-sh3.jsonl', [JSON.stringify(markerEntry())]);
    const drain = createRouteQueueDrain({
      injectFn: () => {},
      channelPolicy: { own: 'telegram' },
      taskStatesFn: (ids) => routedStates(ids),
      typedRouteFn: () => 'hold',
      routedMarkerHoldMaxMs: 0,
      readTaskRowFn: async () => taskRow(),
      composeCarrierEntryFn: () => CARRIER_TEXT,
      destinationThreadProbeFn: async () => {
        throw new Error('probe exploded');
      },
    } as DrainRouteQueueOpts);
    const n = await drain(p);
    assert.equal(n, 0);
    const dest = await readFile(destPath, 'utf8');
    assert.match(dest, new RegExp(TASK_ID));
    assert.match(dest, new RegExp(CARRIER_TEXT.replace(/[()]/g, '\\$&')));
    assert.doesNotMatch(await readFile(p, 'utf8'), new RegExp(MARKER_Q_ID));
    const log = await appLogText();
    assert.match(log, /typed-route-gave-up/);
    assert.match(log, /carrier self-heal: appended missing carrier entry/);
  });

  it('SH4 can-fail: a serial-held destination pauses the hold clock — no expiry mid-hold, the normal path resumes once the gate frees', async () => {
    let busy = true;
    const p = await queuePath('q-sh4.jsonl', [JSON.stringify(markerEntry())]);
    const drain = createRouteQueueDrain({
      injectFn: () => {},
      channelPolicy: { own: 'telegram' },
      taskStatesFn: (ids) => routedStates(ids),
      typedRouteFn: () => 'hold',
      admissionFn: (ids) => new Map(ids.map((id) => [id, { conversationId: 'conv-1', busy }])),
      routedMarkerHoldMaxMs: 100,
      readTaskRowFn: async () => taskRow(),
      composeCarrierEntryFn: () => CARRIER_TEXT,
      destinationThreadProbeFn: async () => false,
    } as DrainRouteQueueOpts);
    const before = await readFile(destPath, 'utf8');
    // Tick 1: marker first seen; its conversation is serial-held (busy).
    await drain(p);
    assert.match(await readFile(p, 'utf8'), new RegExp(MARKER_Q_ID), 'tick 1 must hold the marker');
    // Tick 2 after the cap would have expired (150 ms >= 100 ms): mid-hold the
    // clock is PAUSED — no rescue, no drop.
    await sleep(150);
    await drain(p);
    assert.equal(await readFile(destPath, 'utf8'), before, 'the hold expired mid-serial-hold — the carrier self-heal fired on a serially held (delivered) marker');
    assert.match(await readFile(p, 'utf8'), new RegExp(MARKER_Q_ID), 'the marker was dropped mid-serial-hold');
    // Tick 3: still held.
    await sleep(60);
    await drain(p);
    assert.equal(await readFile(destPath, 'utf8'), before);
    assert.match(await readFile(p, 'utf8'), new RegExp(MARKER_Q_ID));
    // The serial gate frees: the clock resumes — still inside the cap here.
    busy = false;
    await drain(p);
    assert.equal(await readFile(destPath, 'utf8'), before);
    assert.match(await readFile(p, 'utf8'), new RegExp(MARKER_Q_ID));
    // Past the resumed cap: the normal expiry path applies (rescue carrier).
    await sleep(130);
    await drain(p);
    const dest = await readFile(destPath, 'utf8');
    assert.match(dest, new RegExp(TASK_ID));
    assert.match(dest, new RegExp(CARRIER_TEXT.replace(/[()]/g, '\\$&')));
    assert.doesNotMatch(await readFile(p, 'utf8'), new RegExp(MARKER_Q_ID));
  });
});
