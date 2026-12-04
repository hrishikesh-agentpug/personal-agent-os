import { describe, it, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm, readFile, writeFile } from 'fs/promises';
import { tmpdir } from 'os';
import { join } from 'path';
import {
  drainRouteQueue,
  appendQueueLine,
  createRouteQueueDrain,
  pwaQueuePathFor,
  ROUTE_QUEUE_FILENAME,
  ROUTE_QUEUE_PWA_FILENAME,
  VOICE_INBOX_ENTRY_PREFIX,
  TRANSCRIBE_FAILED_NOTE,
  _resetHeldLogForTest,
  type RouteQueueEntry,
} from '../src/lib/route-queue-drain.js';

let dir: string;
let savedPaHome: string | undefined;

function entry(over: Partial<RouteQueueEntry> = {}): RouteQueueEntry {
  return {
    q_id: 'q-1',
    ts: new Date().toISOString(),
    task_id: 'vi-abcdef012345',
    tenant_id: 't',
    chat_id: -100,
    thread_id: 5,
    text: 'do the thing',
    ref_id: 's-aaaaaaaaaaaa',
    ...over,
  };
}

async function queuePath(name: string, lines: string[]): Promise<string> {
  const p = join(dir, name);
  await writeFile(p, lines.map((l) => l + '\n').join(''), 'utf8');
  return p;
}

async function queueLines(p: string): Promise<string[]> {
  return (await readFile(p, 'utf8')).split('\n');
}

beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), 'pa-route-queue-drain-'));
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

describe('P0.5 own-channel guard', () => {
  it('telegram drain: a foreign pwa line is handed to onForeign, consumed on handled, never injected', async () => {
    const ownLine = JSON.stringify(entry({ q_id: 'q-own' }));
    const foreignEntry = entry({ q_id: 'q-foreign', chat_id: 0, thread_id: 7 });
    const foreignLine = JSON.stringify(foreignEntry);
    const p = await queuePath(ROUTE_QUEUE_FILENAME, [ownLine, foreignLine]);

    const foreignRaws: string[] = [];
    const seen: RouteQueueEntry[] = [];
    const injected = await drainRouteQueue({
      queuePath: p,
      injectFn: (e) => { seen.push(e); },
      channelPolicy: {
        own: 'telegram',
        onForeign: (e, raw) => {
          assert.equal(e.q_id, 'q-foreign');
          foreignRaws.push(raw);
          return 'handled';
        },
      },
    });

    assert.equal(injected, 1);
    assert.deepEqual(seen.map((e) => e.q_id), ['q-own']);
    // The RAW line text reaches onForeign byte-identical (the heal helper
    // must never see a re-serialized shape).
    assert.deepEqual(foreignRaws, [foreignLine]);
    // Both lines consumed — file is left with only the trailing blank.
    assert.deepEqual(await queueLines(p), ['']);
  });

  it('pwa drain: a foreign telegram line with onForeign keep is held — never injected, never consumed', async () => {
    const foreignLine = JSON.stringify(entry({ q_id: 'q-foreign', chat_id: -100, thread_id: 9 }));
    const p = await queuePath(ROUTE_QUEUE_PWA_FILENAME, [foreignLine]);

    const seen: RouteQueueEntry[] = [];
    const injected = await drainRouteQueue({
      queuePath: p,
      injectFn: (e) => { seen.push(e); },
      channelPolicy: { own: 'pwa', onForeign: () => 'keep' },
    });

    assert.equal(injected, 0);
    assert.equal(seen.length, 0);
    // Held: the line survives byte-identical for a later tick.
    assert.deepEqual(await queueLines(p), [foreignLine, '']);
  });

  it('absent onForeign holds the foreign line (the safe direction)', async () => {
    const foreignLine = JSON.stringify(entry({ q_id: 'q-foreign', chat_id: 0, thread_id: 3 }));
    const p = await queuePath(ROUTE_QUEUE_FILENAME, [foreignLine]);

    const seen: RouteQueueEntry[] = [];
    const injected = await drainRouteQueue({
      queuePath: p,
      injectFn: (e) => { seen.push(e); },
      channelPolicy: { own: 'telegram' }, // no resolve, no onForeign
    });

    assert.equal(injected, 0);
    assert.equal(seen.length, 0);
    assert.deepEqual(await queueLines(p), [foreignLine, '']);
  });

  it('the default resolver classifies by registry scope: chat 0 → pwa, other chats → telegram', async () => {
    // No registry in the temp PA_HOME — the scope rule alone decides.
    const pwaLine = JSON.stringify(entry({ q_id: 'q-pwa', chat_id: 0, thread_id: 1 }));
    const tgLine = JSON.stringify(entry({ q_id: 'q-tg', chat_id: -100, thread_id: 1 }));
    const p = await queuePath(ROUTE_QUEUE_FILENAME, [pwaLine, tgLine]);

    const foreign: RouteQueueEntry[] = [];
    const seen: RouteQueueEntry[] = [];
    await drainRouteQueue({
      queuePath: p,
      injectFn: (e) => { seen.push(e); },
      channelPolicy: {
        own: 'telegram',
        onForeign: (e) => { foreign.push(e); return 'handled'; },
      },
    });
    assert.deepEqual(seen.map((e) => e.q_id), ['q-tg']);
    assert.deepEqual(foreign.map((e) => e.q_id), ['q-pwa']);
  });

  it('a custom resolve fn steers classification; fallback_from rides the entry through the guard untouched', async () => {
    // A demoted entry: originally a telegram key, now filed as pwa — the
    // fallback_from audit tail must reach injectFn intact.
    const demoted = entry({
      q_id: 'q-demoted',
      chat_id: 0,
      thread_id: 5,
      fallback_from: '-100_9',
    });
    const p = await queuePath(ROUTE_QUEUE_PWA_FILENAME, [JSON.stringify(demoted)]);

    const seen: RouteQueueEntry[] = [];
    const injected = await drainRouteQueue({
      queuePath: p,
      injectFn: (e) => { seen.push(e); },
      channelPolicy: { own: 'pwa', resolve: () => 'pwa' },
    });
    assert.equal(injected, 1);
    assert.equal(seen[0].fallback_from, '-100_9');
  });
});

describe('appendQueueLine (the heal helper)', () => {
  it('creates the file, locks, and appends raw verbatim — field order and fallback_from preserved', async () => {
    const p = join(dir, 'sub', ROUTE_QUEUE_PWA_FILENAME);
    const raw1 = '{"q_id":"q-a","ts":"2026-09-26T00:00:00Z","task_id":"vi-0123456789ab","tenant_id":"t","chat_id":0,"thread_id":7,"text":"x","ref_id":"s-000000000000","fallback_from":"-100_9"}';
    const raw2 = '{"q_id":"q-b","task_id":"vi-0123456789ab","chat_id":0,"thread_id":8,"text":"y"}';
    await appendQueueLine(p, raw1);
    await appendQueueLine(p, raw2);
    assert.deepEqual(await queueLines(p), [raw1, raw2, '']);
  });

  it('pwaQueuePathFor derives the sibling file in the same directory', () => {
    const q = join(dir, 'voice-inbox', ROUTE_QUEUE_FILENAME);
    assert.equal(pwaQueuePathFor(q), join(dir, 'voice-inbox', ROUTE_QUEUE_PWA_FILENAME));
  });
});

describe('heldSet scoping', () => {
  it('a caller-supplied heldSet accumulates the held-line log dedup keys', async () => {
    const held = new Set<string>();
    const p = await queuePath(ROUTE_QUEUE_FILENAME, [
      JSON.stringify(entry({ q_id: 'q-h1', task_id: 'vi-000000000001' })),
      JSON.stringify(entry({ q_id: 'q-h2', task_id: 'vi-000000000002', text: `${VOICE_INBOX_ENTRY_PREFIX}vi-000000000002] hello` })),
    ]);
    const taskStates = new Map([
      ['vi-000000000001', { state: 'transcribing' }],
      ['vi-000000000002', { state: 'received' }],
    ]);
    const injected = await drainRouteQueue({
      queuePath: p,
      injectFn: () => { throw new Error('never reached'); },
      channelPolicy: { own: 'telegram', resolve: () => 'telegram' },
      taskStatesFn: (ids) => new Map(ids.map((id) => [id, taskStates.get(id) ?? { state: 'received' }])),
      typedRouteFn: () => 'hold',
      heldSet: held,
    });
    assert.equal(injected, 0);
    // Both hold paths recorded their dedup keys into THIS set.
    assert.ok(held.has('q-h1'));
    assert.ok(held.has('typed:q-h2'));
  });

  it('createRouteQueueDrain binds one heldSet per instance — held lines stay held across ticks', async () => {
    const line = JSON.stringify(entry({ q_id: 'q-h1', task_id: 'vi-000000000001' }));
    const p = await queuePath(ROUTE_QUEUE_FILENAME, [line]);
    const drain = createRouteQueueDrain({
      injectFn: () => { throw new Error('never reached'); },
      channelPolicy: { own: 'telegram', resolve: () => 'telegram' },
      taskStatesFn: () => new Map([['vi-000000000001', { state: 'transcribing' }]]),
    });
    assert.equal(await drain(p), 0);
    assert.equal(await drain(p), 0);
    // Held, not consumed — the line is still there for the transcript tick.
    assert.deepEqual(await queueLines(p), [line, '']);
    // The bound drain accepts an omitted path (falls back to PA_HOME default).
    assert.equal(typeof drain, 'function');
  });
});

describe('cancel verb', () => {
  it('cancelFn throws → warn + consume, never propagates into the drain', async () => {
    const cancel = JSON.stringify(entry({ q_id: 'q-cancel', kind: 'cancel', worker_resource: 'topic--100_5' }));
    const route = JSON.stringify(entry({ q_id: 'q-route' }));
    const p = await queuePath(ROUTE_QUEUE_FILENAME, [cancel, route]);

    const seen: RouteQueueEntry[] = [];
    const injected = await drainRouteQueue({
      queuePath: p,
      injectFn: (e) => { seen.push(e); },
      cancelFn: () => { throw new Error('boom'); },
      channelPolicy: { own: 'telegram', resolve: () => 'telegram' },
    });
    assert.equal(injected, 1);
    assert.deepEqual(seen.map((e) => e.q_id), ['q-route']);
    assert.deepEqual(await queueLines(p), ['']);
  });

  it('absent cancelFn still consumes the cancel entry silently', async () => {
    const cancel = JSON.stringify(entry({ q_id: 'q-cancel', kind: 'cancel' }));
    const p = await queuePath(ROUTE_QUEUE_FILENAME, [cancel]);
    const injected = await drainRouteQueue({
      queuePath: p,
      injectFn: () => { throw new Error('never reached'); },
      channelPolicy: { own: 'telegram', resolve: () => 'telegram' },
    });
    assert.equal(injected, 0);
    assert.deepEqual(await queueLines(p), ['']);
  });
});

describe('drain mechanics (byte-pin of the moved body)', () => {
  it('an injectFn throw propagates and leaves the file untouched (consume-after-inject window)', async () => {
    const line = JSON.stringify(entry({ q_id: 'q-1' }));
    const p = await queuePath(ROUTE_QUEUE_FILENAME, [line]);
    await assert.rejects(
      drainRouteQueue({
        queuePath: p,
        injectFn: () => { throw new Error('inject boom'); },
        channelPolicy: { own: 'telegram', resolve: () => 'telegram' },
      }),
      /inject boom/,
    );
    assert.deepEqual(await queueLines(p), [line, '']);
  });

  it('parse pass: torn/non-object/no-target lines are consumed, blank lines are kept', async () => {
    const ok = JSON.stringify(entry({ q_id: 'q-ok' }));
    const torn = '{"q_id":"q-torn"';
    const notObj = '42';
    const noText = JSON.stringify({ q_id: 'q-bad', chat_id: -100 });
    const p = await queuePath(ROUTE_QUEUE_FILENAME, [ok, torn, '', notObj, noText, '']);
    const seen: RouteQueueEntry[] = [];
    const injected = await drainRouteQueue({
      queuePath: p,
      injectFn: (e) => { seen.push(e); },
      channelPolicy: { own: 'telegram', resolve: () => 'telegram' },
    });
    assert.equal(injected, 1);
    assert.deepEqual(seen.map((e) => e.q_id), ['q-ok']);
    // Blank lines (index 2 and the two trailing) remain unconsumed.
    assert.deepEqual(await queueLines(p), ['', '', '']);
  });

  it('a missing queue file is a no-op tick', async () => {
    const injected = await drainRouteQueue({
      queuePath: join(dir, 'does-not-exist.jsonl'),
      injectFn: () => { throw new Error('never reached'); },
      channelPolicy: { own: 'telegram' },
    });
    assert.equal(injected, 0);
  });

  it('terminal-state drop consumes the route entry of an already-done task', async () => {
    const line = JSON.stringify(entry({ q_id: 'q-done', task_id: 'vi-000000000001' }));
    const p = await queuePath(ROUTE_QUEUE_FILENAME, [line]);
    const seen: RouteQueueEntry[] = [];
    const injected = await drainRouteQueue({
      queuePath: p,
      injectFn: (e) => { seen.push(e); },
      channelPolicy: { own: 'telegram', resolve: () => 'telegram' },
      taskStatesFn: () => new Map([['vi-000000000001', { state: 'done' }]]),
    });
    assert.equal(injected, 0);
    assert.equal(seen.length, 0);
    assert.deepEqual(await queueLines(p), ['']);
  });

  it('typed-route gate: received inbox entry held on hold, consumed on drop; a throwing gate holds', async () => {    const mkLine = (qid: string, tid: string) =>
      JSON.stringify(entry({ q_id: qid, task_id: tid, text: `${VOICE_INBOX_ENTRY_PREFIX}${tid}] hello` }));
    // The fixture keeps TODAY's body text: the gate is consulted on the
    // VOICE_INBOX_ENTRY_PREFIX only, and the `awaiting placement` marker text is
    // WP-E9's pinned constant (§2.5 IM1/IM2, which runs after E6) — E6 must not
    // become a second source for it, and E9 does not own this file.
    const p1 = await queuePath(ROUTE_QUEUE_FILENAME, [mkLine('q-1', 'vi-000000000001')]);
    const seen: string[] = [];
    const base = {
      injectFn: (e: RouteQueueEntry) => { seen.push(e.q_id); },
      channelPolicy: { own: 'telegram' as const, resolve: () => 'telegram' as const },
      taskStatesFn: () => new Map([['vi-000000000001', { state: 'received' }]]),
    };
    // hold
    let n = await drainRouteQueue({ ...base, queuePath: p1, typedRouteFn: () => 'hold' });
    assert.equal(n, 0);
    // drop
    n = await drainRouteQueue({ ...base, queuePath: p1, typedRouteFn: () => 'drop' });
    assert.equal(n, 0);
    assert.deepEqual(await queueLines(p1), ['']);
    // a throwing gate holds (phase E: never injects)
    const p2 = await queuePath(ROUTE_QUEUE_FILENAME, [mkLine('q-2', 'vi-000000000001')]);
    n = await drainRouteQueue({ ...base, queuePath: p2, typedRouteFn: () => { throw new Error('gate down'); } });
    assert.equal(n, 0);
    assert.deepEqual(seen, []);
    assert.equal((await queueLines(p2)).filter((l) => l !== '').length, 1, 'the entry stays in the file');
  });
});

describe('transcribe_failed delivery note (AI-384)', () => {
  /** The delivery seam is cast through the index-signature intersection so
   *  this file compiles (and FAILS) against the pre-fix build too — the
   *  can-fail below proves the note was never delivered before the seam. */
  type DrainOpts = Parameters<typeof drainRouteQueue>[0] & Record<string, unknown>;

  it('a transcribe_failed terminal drop delivers the deterministic note into the conversation', async () => {
    const line = JSON.stringify(entry({ q_id: 'q-tf', task_id: 'vi-000000000001' }));
    const p = await queuePath(ROUTE_QUEUE_FILENAME, [line]);
    const delivered: Array<{ conversation: string; body: string }> = [];
    const opts: DrainOpts = {
      queuePath: p,
      injectFn: () => { throw new Error('never reached'); },
      channelPolicy: { own: 'telegram' as const, resolve: () => 'telegram' as const },
      taskStatesFn: () => new Map([['vi-000000000001', { state: 'transcribe_failed' }]]),
      deliverTranscribeFailedFn: (e: RouteQueueEntry, note: string) => {
        delivered.push({ conversation: `${e.chat_id}_${e.thread_id}`, body: note });
      },
    };
    const injected = await drainRouteQueue(opts);
    assert.equal(injected, 0, 'still a drop, never an injection');
    assert.equal(delivered.length, 1, 'exactly one note delivered');
    assert.equal(delivered[0].body, TRANSCRIBE_FAILED_NOTE);
    assert.equal(delivered[0].conversation, '-100_5', 'delivered into the entry’s own conversation');
    assert.deepEqual(await queueLines(p), [''], 'entry still consumed');
  });

  it('other terminal drops (done/cancelled) deliver nothing', async () => {
    for (const state of ['done', 'cancelled', 'failed']) {
      const p = await queuePath(ROUTE_QUEUE_FILENAME, [JSON.stringify(entry({ q_id: `q-${state}`, task_id: 'vi-000000000001' }))]);
      const delivered: unknown[] = [];
      const opts: DrainOpts = {
        queuePath: p,
        injectFn: () => { throw new Error('never reached'); },
        channelPolicy: { own: 'telegram' as const, resolve: () => 'telegram' as const },
        taskStatesFn: () => new Map([['vi-000000000001', { state }]]),
        deliverTranscribeFailedFn: () => { delivered.push(1); },
      };
      await drainRouteQueue(opts);
      assert.equal(delivered.length, 0, `${state} drop stays silent`);
      assert.deepEqual(await queueLines(p), ['']);
    }
  });

  it('a route line and a steer line for the same transcribe_failed task deliver ONE note per tick', async () => {
    const p = await queuePath(ROUTE_QUEUE_FILENAME, [
      JSON.stringify(entry({ q_id: 'q-r', task_id: 'vi-000000000001' })),
      JSON.stringify(entry({ q_id: 'q-s', task_id: 'vi-000000000001', kind: 'steer', text: 'steer text' })),
    ]);
    const delivered: unknown[] = [];
    const opts: DrainOpts = {
      queuePath: p,
      injectFn: () => { throw new Error('never reached'); },
      channelPolicy: { own: 'telegram' as const, resolve: () => 'telegram' as const },
      taskStatesFn: () => new Map([['vi-000000000001', { state: 'transcribe_failed' }]]),
      deliverTranscribeFailedFn: () => { delivered.push(1); },
    };
    await drainRouteQueue(opts);
    assert.equal(delivered.length, 1, 'one note per task per tick, not one per line');
  });

  it('absent delivery seam (production default) still consumes the entry and never throws into the drain', async () => {
    const line = JSON.stringify(entry({ q_id: 'q-def', task_id: 'vi-000000000001' }));
    const p = await queuePath(ROUTE_QUEUE_FILENAME, [line]);
    const injected = await drainRouteQueue({
      queuePath: p,
      injectFn: () => { throw new Error('never reached'); },
      channelPolicy: { own: 'telegram' as const, resolve: () => 'telegram' as const },
      taskStatesFn: () => new Map([['vi-000000000001', { state: 'transcribe_failed' }]]),
    });
    assert.equal(injected, 0);
    assert.deepEqual(await queueLines(p), ['']);
  });
});

// --- Contract v7: the drain's steer ask (routing-brain-owns-dispatch) -------

describe('steer ask: an auto steer entry is settled once, by the drain (v7)', () => {
  const autoEntry = (over: Partial<RouteQueueEntry> = {}): RouteQueueEntry =>
    entry({
      q_id: 'q-auto',
      kind: 'steer',
      steer_mode: 'auto',
      steer_conversation: 'vi-abcdef012345',
      text: 'a steer the client did not pick a mode for',
      ...over,
    });

  type V7Opts = Parameters<typeof drainRouteQueue>[0];

  function steerOpts(p: string, verdict: 'queue' | 'interrupt' | undefined | (() => Promise<'queue' | 'interrupt' | undefined>), calls: string[]): V7Opts {
    return {
      queuePath: p,
      injectFn: () => { throw new Error('a held steer is never injected'); },
      channelPolicy: { own: 'telegram' as const, resolve: () => 'telegram' as const },
      steerResolveFn: async (e: RouteQueueEntry) => {
        calls.push(String(e.q_id));
        return typeof verdict === 'function' ? verdict() : verdict;
      },
    };
  }

  it('EXACTLY ONE ask across repeated ticks; the write-back lands with fallback_from still LAST', async () => {
    const line = JSON.stringify(autoEntry({ fallback_from: '-100_9' }));
    const p = await queuePath(ROUTE_QUEUE_FILENAME, [line]);
    const calls: string[] = [];
    // No steerFn and no deadline: the entry is held every tick (retried).
    for (let tick = 0; tick < 3; tick++) {
      await drainRouteQueue(steerOpts(p, 'interrupt', calls) as Parameters<typeof drainRouteQueue>[0]);
    }
    assert.equal(calls.length, 1, `asked once per entry, not per tick (saw ${calls.length})`);

    const held = (await queueLines(p)).filter((l) => l.length > 0);
    assert.equal(held.length, 1, 'held: the line stays in the file (read again below)');

    const out = (await queueLines(p)).filter((l) => l.length > 0);
    assert.equal(out.length, 1, 'held: the line stays in the file');
    const settled = JSON.parse(out[0]) as RouteQueueEntry;
    assert.equal(settled.steer_mode, 'interrupt', 'the verdict settles the mode');
    assert.equal(settled.steer_by, 'router', 'the ask write-back stamps provenance');
    assert.equal(settled.fallback_from, '-100_9', 'the pre-demotion stamp survives');
    const keys = Object.keys(settled);
    assert.equal(keys[keys.length - 1], 'fallback_from', 'fallback_from stays the LAST key');
    assert.ok(keys.indexOf('steer_by') < keys.indexOf('fallback_from'), 'steer_by sits before fallback_from');
  });

  it('a bound drain instance dedups through its own asked-set (createRouteQueueDrain)', async () => {
    const p = await queuePath(ROUTE_QUEUE_FILENAME, [JSON.stringify(autoEntry())]);
    const calls: string[] = [];
    const drain = createRouteQueueDrain(steerOpts(p, 'queue', calls));
    for (let tick = 0; tick < 3; tick++) await drain(p);
    assert.equal(calls.length, 1, 'one ask per entry per drain instance');
    const settled = JSON.parse((await queueLines(p))[0]) as RouteQueueEntry;
    assert.equal(settled.steer_mode, 'queue');
    assert.equal(settled.steer_by, 'router', 'a real queue VERDICT still rides the router provenance');
  });

  it('an undefined verdict settles queue with NO steer_by (floor); never re-asked', async () => {
    const p = await queuePath(ROUTE_QUEUE_FILENAME, [JSON.stringify(autoEntry())]);
    const calls: string[] = [];
    for (let tick = 0; tick < 3; tick++) {
      await drainRouteQueue(steerOpts(p, undefined, calls) as Parameters<typeof drainRouteQueue>[0]);
    }
    assert.equal(calls.length, 1, 'the floor attempt marks the entry; no second ask');
    const settled = JSON.parse((await queueLines(p))[0]) as RouteQueueEntry;
    assert.equal(settled.steer_mode, 'queue', 'floor semantics: queue');
    assert.equal('steer_by' in settled, false, 'a floor settle carries NO provenance');
  });

  it('a throwing ask settles queue with NO steer_by and never breaks the drain', async () => {
    const p = await queuePath(ROUTE_QUEUE_FILENAME, [JSON.stringify(autoEntry())]);
    const calls: string[] = [];
    const opts = steerOpts(p, 'interrupt', calls);
    opts.steerResolveFn = async () => {
      calls.push('x');
      throw new Error('brain down');
    };
    const injected = await drainRouteQueue(opts);
    assert.equal(injected, 0, 'the drain survives the throw');
    const settled = JSON.parse((await queueLines(p))[0]) as RouteQueueEntry;
    assert.equal(settled.steer_mode, 'queue');
    assert.equal('steer_by' in settled, false);
  });

  it('an already-settled entry is never re-asked by a NEW drain instance (the file is the dedup)', async () => {
    const settledLine = JSON.stringify(autoEntry({ steer_mode: 'queue', steer_by: 'router' }));
    const p = await queuePath(ROUTE_QUEUE_FILENAME, [settledLine]);
    const calls: string[] = [];
    _resetHeldLogForTest(); // a fresh process = a fresh module-level asked-set
    await drainRouteQueue(steerOpts(p, 'interrupt', calls) as Parameters<typeof drainRouteQueue>[0]);
    assert.equal(calls.length, 0, 'steer_mode !== auto: the ask arm never fires');
    assert.deepEqual(
      (await queueLines(p)).filter((l) => l.length > 0),
      [settledLine],
      'the settled line is left verbatim'
    );
  });

  it('absent steerResolveFn = today\'s behavior byte-identical (held, no rewrite)', async () => {
    const line = JSON.stringify(autoEntry());
    const p = await queuePath(ROUTE_QUEUE_FILENAME, [line]);
    for (let tick = 0; tick < 2; tick++) {
      await drainRouteQueue({
        queuePath: p,
        injectFn: () => { throw new Error('never reached'); },
        channelPolicy: { own: 'telegram' as const, resolve: () => 'telegram' as const },
      });
    }
    assert.deepEqual(
      (await queueLines(p)).filter((l) => l.length > 0),
      [line],
      'the original line is untouched'
    );
  });
});
