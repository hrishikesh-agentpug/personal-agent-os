/**
 * Routed-marker drop discriminator (2026-10-20 drain-drop root cause).
 *
 * The transcription-hold pass used to consult the typed-route gate with
 * state 'routed' and DROP the marker on its verdict ("dropped the inbox
 * route entry of a task that is already routed"). But `routed` is also the
 * NORMAL state of a queued task awaiting dispatch: route_task.py commits
 * `routed` inside its transaction and appends the carrier entry only AFTER
 * it (the script's own comment names the strand class; the F1 briefing
 * refusal fails AFTER the commit too). A drop on the bare ledger word
 * therefore destroyed the only remaining queue line of a routed-but-never-
 * dispatched task — four operator messages stranded this way on 2026-10-20.
 *
 * These tests pin the new contract: a routed task's inbox marker is dropped
 * only once a previous tick of the SAME drain instance actually injected
 * the task (its carrier reached the lane — the stale-refire protection the
 * check was originally added for, f5d8e28 + amendment A1, preserved);
 * otherwise it is held, bounded by `routedMarkerHoldMaxMs`, then dropped
 * with a typed-route-gave-up warn so the voice-inbox-fallback stale-routed
 * arm can re-deliver (a forever-held marker would deadlock that arm's
 * queued-record guard).
 */
import { describe, it, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm, readFile, writeFile } from 'fs/promises';
import { tmpdir } from 'os';
import { join } from 'path';
import {
  createRouteQueueDrain,
  VOICE_INBOX_ENTRY_PREFIX,
  _resetHeldLogForTest,
  type RouteQueueEntry,
} from '../src/lib/route-queue-drain.js';

const TASK_ID = 'vi-2a3b4c5d6e7f';
const MARKER_Q_ID = 'rq-a1b2c3d4e5f6';
const CARRIER_Q_ID = 'rq-cc11cc11cc11';
const MARKER_TEXT = `${VOICE_INBOX_ENTRY_PREFIX}${TASK_ID}] awaiting placement`;

function markerEntry(): RouteQueueEntry {
  return {
    q_id: MARKER_Q_ID,
    ts: new Date().toISOString(),
    task_id: TASK_ID,
    tenant_id: 't',
    chat_id: -100,
    thread_id: 5,
    text: MARKER_TEXT,
    ref_id: 's-bbbbbbbbbbbb',
  };
}

/** The real producer's carrier: route_task.py appends it AFTER the routed
 *  commit — same task id, plain text, never the marker prefix. */
function carrierEntry(): RouteQueueEntry {
  return {
    ...markerEntry(),
    q_id: CARRIER_Q_ID,
    ref_id: 's-cccccccccccc',
    text: 'This task arrives from your inbox — do the thing (carrier)',
  };
}

function routedStates(ids: string[]): Map<string, { state: string }> {
  return new Map(ids.map((id) => [id, { state: 'routed' }]));
}

let dir: string;
let savedPaHome: string | undefined;

async function queuePath(name: string, lines: string[]): Promise<string> {
  const p = join(dir, name);
  await writeFile(p, lines.map((l) => l + '\n').join(''), 'utf8');
  return p;
}

beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), 'pa-route-drain-routed-'));
  savedPaHome = process.env.PA_HOME;
  process.env.PA_HOME = dir;
  _resetHeldLogForTest();
});

afterEach(async () => {
  if (savedPaHome === undefined) delete process.env.PA_HOME;
  else process.env.PA_HOME = savedPaHome;
  // maxRetries: Windows occasionally ENOTEMPTYs a recursive rm on fresh files.
  await rm(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
});

describe('routed-marker drop discriminator (2026-10-20)', () => {
  it('RM1 can-fail: a routed task\'s marker with no injected carrier is HELD, never dropped, and the gate is not consulted with routed', async () => {
    const p = await queuePath('q.jsonl', [JSON.stringify(markerEntry())]);
    const gateCalls: Array<[string, string]> = [];
    const seen: RouteQueueEntry[] = [];
    const drain = createRouteQueueDrain({
      injectFn: (e) => { seen.push(e); },
      channelPolicy: { own: 'telegram' },
      taskStatesFn: (ids) => routedStates(ids),
      typedRouteFn: (taskId, state) => { gateCalls.push([taskId, state]); return 'drop'; },
    });
    const n = await drain(p);
    assert.equal(n, 0);
    assert.equal(seen.length, 0);
    // The gate decides `received` entries only — a routed marker is the
    // drain's own discriminator now.
    assert.deepEqual(gateCalls, []);
    // Held: the marker survives for the next tick — it is the only remaining
    // queue line of a task that may never have reached a lane.
    assert.match(await readFile(p, 'utf8'), new RegExp(MARKER_Q_ID));
  });

  it('RM2 stale-refire protection: once this drain injected the task\'s carrier, the routed marker is consumed without injection', async () => {
    const p = await queuePath('q.jsonl', [JSON.stringify(markerEntry()), JSON.stringify(carrierEntry())]);
    const seen: RouteQueueEntry[] = [];
    const drain = createRouteQueueDrain({
      injectFn: (e) => { seen.push(e); },
      channelPolicy: { own: 'telegram' },
      taskStatesFn: (ids) => routedStates(ids),
      typedRouteFn: () => 'hold',
    });
    // Tick 1: the carrier injects; the marker is held (the carrier's
    // injection happens after the hold pass in the same tick).
    const n1 = await drain(p);
    assert.equal(n1, 1);
    assert.deepEqual(seen.map((e) => e.q_id), [CARRIER_Q_ID]);
    assert.match(await readFile(p, 'utf8'), new RegExp(MARKER_Q_ID));
    // Tick 2: the task was injected — the marker drops. It is NEVER
    // injected itself (phase E: an inbox marker is never a turn).
    const n2 = await drain(p);
    assert.equal(n2, 0);
    assert.equal(seen.length, 1);
    assert.doesNotMatch(await readFile(p, 'utf8'), new RegExp(MARKER_Q_ID));
  });

  it('RM3: a never-injected routed marker past routedMarkerHoldMaxMs drops (bounded, so the stale-routed replay can re-deliver)', async () => {
    const p = await queuePath('q.jsonl', [JSON.stringify(markerEntry())]);
    const seen: RouteQueueEntry[] = [];
    const drain = createRouteQueueDrain({
      injectFn: (e) => { seen.push(e); },
      channelPolicy: { own: 'telegram' },
      taskStatesFn: (ids) => routedStates(ids),
      typedRouteFn: () => 'hold',
      routedMarkerHoldMaxMs: 0,
    });
    const n = await drain(p);
    assert.equal(n, 0);
    assert.equal(seen.length, 0);
    assert.doesNotMatch(await readFile(p, 'utf8'), new RegExp(MARKER_Q_ID));
  });

  it('RM6 verifier F1: a held marker whose task moved to running (or awaiting_input) is CONSUMED, never injected — a live worker proves delivery cross-process', async () => {
    for (const state of ['running', 'awaiting_input'] as const) {
      const p = await queuePath(`q-${state}.jsonl`, [JSON.stringify(markerEntry())]);
      const seen: RouteQueueEntry[] = [];
      const gateCalls: Array<[string, string]> = [];
      const drain = createRouteQueueDrain({
        injectFn: (e) => { seen.push(e); },
        channelPolicy: { own: 'telegram' },
        taskStatesFn: (ids) => new Map(ids.map((id) => [id, { state }])),
        typedRouteFn: (taskId, st) => { gateCalls.push([taskId, st]); return 'hold'; },
      });
      const n = await drain(p);
      assert.equal(n, 0, state);
      assert.equal(seen.length, 0, state);
      assert.deepEqual(gateCalls, [], state);
      assert.doesNotMatch(await readFile(p, 'utf8'), new RegExp(MARKER_Q_ID), state);
    }
  });

  it('RM4: two bound drain instances do not share the injected set — the other instance\'s carrier never drops this marker', async () => {
    const carrierPath = await queuePath('carrier.jsonl', [JSON.stringify(carrierEntry())]);
    const markerPath = await queuePath('marker.jsonl', [JSON.stringify(markerEntry())]);
    const seen: RouteQueueEntry[] = [];
    const base = {
      injectFn: (e: RouteQueueEntry) => { seen.push(e); },
      channelPolicy: { own: 'telegram' as const },
      taskStatesFn: (ids: string[]) => routedStates(ids),
      typedRouteFn: () => 'hold' as const,
    };
    const carrierDrain = createRouteQueueDrain(base);
    const markerDrain = createRouteQueueDrain(base);
    assert.equal(await carrierDrain(carrierPath), 1);
    assert.equal(await markerDrain(markerPath), 0);
    assert.match(await readFile(markerPath, 'utf8'), new RegExp(MARKER_Q_ID));
  });

  it('RM5: the received path is unchanged — the gate is consulted and its hold keeps the marker', async () => {
    const p = await queuePath('q.jsonl', [JSON.stringify(markerEntry())]);
    const gateCalls: Array<[string, string]> = [];
    const seen: RouteQueueEntry[] = [];
    const drain = createRouteQueueDrain({
      injectFn: (e) => { seen.push(e); },
      channelPolicy: { own: 'telegram' },
      taskStatesFn: (ids) => new Map(ids.map((id) => [id, { state: 'received' }])),
      typedRouteFn: (taskId, state) => { gateCalls.push([taskId, state]); return 'hold'; },
    });
    const n = await drain(p);
    assert.equal(n, 0);
    assert.equal(seen.length, 0);
    assert.deepEqual(gateCalls, [[TASK_ID, 'received']]);
    assert.match(await readFile(p, 'utf8'), new RegExp(MARKER_Q_ID));
  });
});
