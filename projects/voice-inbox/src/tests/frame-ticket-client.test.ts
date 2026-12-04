/**
 * Raw-html frame ticket wave (2026-11-23), WP-C: the client ticket cache.
 *
 * Slices the `// >>> frame-tickets` ... `// <<< frame-tickets` block out of
 * public/app.js and evaluates it against a recording `api` stub and a fake
 * `Date`. FTC1-FTC7 drive the real block; FTC8 pins the source (no session
 * token in the block or the renderer, the single `src` write, the batch cap
 * twin of src/frame-ticket-route.ts).
 */

import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const PKG_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..', '..');
const APP_SRC = readFileSync(join(PKG_ROOT, 'public', 'app.js'), 'utf8');
const OPEN = '// >>> frame-tickets';
const CLOSE = '// <<< frame-tickets';

function sliceBlock(): string {
  const s = APP_SRC.indexOf(OPEN);
  const e = APP_SRC.indexOf(CLOSE);
  assert.ok(s !== -1 && e > s, 'frame-tickets marker block not found in public/app.js');
  return APP_SRC.slice(s, e + CLOSE.length);
}

interface Harness {
  requestFrameTicket: (d: string) => Promise<string | null>;
  frameTicketCache: Map<string, { ticket: string; reuseUntilMs: number }>;
  FRAME_TICKETS_MAX_BATCH: number;
  calls: Array<{ path: string; opts: any }>;
  setClock: (ms: number) => void;
}

function load(respond: (frames: string[], call: number) => any): Harness {
  const calls: Array<{ path: string; opts: any }> = [];
  let clock = 1_000_000;
  const api = async (path: string, opts: any) => {
    calls.push({ path, opts });
    return respond(JSON.parse(opts.body).frames, calls.length);
  };
  const fn = new Function('api', 'Date',
    sliceBlock() + '\n; return { requestFrameTicket, flushFrameTickets, frameTicketCache, FRAME_TICKETS_MAX_BATCH };');
  const out = fn(api, { now: () => clock });
  return { ...out, calls, setClock: (ms: number) => { clock = ms; } };
}

const okBody = (frames: string[]) => ({ ok: true, ttl_s: 120, tickets: frames.map((d) => 'ft1~' + d) });

describe('frame ticket client cache (public/app.js frame-tickets block)', () => {
  it('FTC1: three calls in one tick make ONE aligned POST', async () => {
    const t = load((frames) => okBody(frames));
    const r = await Promise.all([t.requestFrameTicket('d1'), t.requestFrameTicket('d2'), t.requestFrameTicket('d3')]);
    assert.equal(t.calls.length, 1);
    assert.deepEqual(t.calls[0], {
      path: '/frames/tickets',
      opts: { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{"frames":["d1","d2","d3"]}' },
    });
    assert.deepEqual(r, ['ft1~d1', 'ft1~d2', 'ft1~d3']);
  });

  it('FTC2: an empty slot resolves null, the others resolve', async () => {
    const t = load(() => ({ ok: true, ttl_s: 120, tickets: ['ft1~a', '', 'ft1~c'] }));
    const r = await Promise.all([t.requestFrameTicket('a'), t.requestFrameTicket('b'), t.requestFrameTicket('c')]);
    assert.deepEqual(r, ['ft1~a', null, 'ft1~c']);
    assert.equal(t.frameTicketCache.has('b'), false, 'an empty slot is never cached');
  });

  it('FTC3: api throwing resolves every call null and caches nothing', async () => {
    const t = load(() => { throw new Error('api 404'); });
    const r = await Promise.all([t.requestFrameTicket('a'), t.requestFrameTicket('b')]);
    assert.deepEqual(r, [null, null]);
    assert.equal(t.frameTicketCache.size, 0);
  });

  it('FTC4: reuse only in the first half of the server-stated lifetime', async () => {
    const t = load((frames) => okBody(frames));
    t.setClock(1_000_000);
    assert.equal(await t.requestFrameTicket('d1'), 'ft1~d1');
    assert.equal(t.calls.length, 1);
    t.setClock(1_000_000 + 59_000);
    assert.equal(await t.requestFrameTicket('d1'), 'ft1~d1');
    assert.equal(t.calls.length, 1, 'inside the half-life: no new call');
    t.setClock(1_000_000 + 61_000);
    assert.equal(await t.requestFrameTicket('d1'), 'ft1~d1');
    assert.equal(t.calls.length, 2, 'past the half-life: posts again');
  });

  it('FTC5: 17 calls post 16 then 1, order kept', async () => {
    const t = load((frames) => okBody(frames));
    const ds = Array.from({ length: 17 }, (_, i) => 'd' + i);
    const r = await Promise.all(ds.map((d) => t.requestFrameTicket(d)));
    assert.equal(t.calls.length, 2);
    assert.deepEqual(JSON.parse(t.calls[0].opts.body).frames, ds.slice(0, 16));
    assert.deepEqual(JSON.parse(t.calls[1].opts.body).frames, ds.slice(16));
    assert.deepEqual(r, ds.map((d) => 'ft1~' + d));
  });

  it('FTC6: a body without tickets resolves null; without ttl_s resolves but is not cached', async () => {
    const noTickets = load(() => ({ ok: true, ttl_s: 120 }));
    assert.equal(await noTickets.requestFrameTicket('a'), null);
    assert.equal(noTickets.frameTicketCache.size, 0);
    const noTtl = load((frames) => ({ ok: true, tickets: frames.map((d) => 'ft1~' + d) }));
    assert.equal(await noTtl.requestFrameTicket('a'), 'ft1~a');
    assert.equal(noTtl.frameTicketCache.size, 0, 'no ttl_s: never cached');
  });

  it('FTC7: a flush prunes expired entries', async () => {
    const t = load((frames) => okBody(frames));
    t.setClock(1_000_000);
    await t.requestFrameTicket('old');
    assert.equal(t.frameTicketCache.has('old'), true);
    t.setClock(1_000_000 + 61_000);
    await t.requestFrameTicket('other');
    assert.equal(t.frameTicketCache.has('old'), false, 'stale entry pruned at the flush');
    assert.equal(t.frameTicketCache.has('other'), true);
  });

  it('FTC8: source pins — no session token, one src write, batch cap twin', async () => {
    const block = sliceBlock();
    const start = APP_SRC.indexOf('function renderRawHtmlBlock');
    assert.ok(start !== -1, 'renderRawHtmlBlock not found');
    const end = APP_SRC.indexOf('\n}', start);
    const render = APP_SRC.slice(start, end + 2);
    for (const [name, text] of [['block', block], ['renderer', render]] as const) {
      assert.ok(!text.includes('getToken'), name + ' must not reach getToken');
      assert.ok(!text.includes('token='), name + ' must not put token= on an address');
    }
    assert.ok(/setAttribute\('src', src \+ '&ft=' \+ encodeURIComponent\(ticket\)\)/.test(render),
      'the renderer\'s only src write is the ticket fill');
    assert.equal((render.match(/setAttribute\('src'/g) || []).length, 1, 'exactly one src write');
    const m = /const FRAME_TICKETS_MAX_BATCH = (\d+);/.exec(block);
    assert.ok(m, 'FRAME_TICKETS_MAX_BATCH declared in the block');
    assert.equal(Number(m![1]), 16);
    const MOD: string = '../frame-ticket-route.js';
    const route = await import(MOD) as Record<string, any>;
    assert.equal(route.FRAME_TICKETS_MAX_BATCH, Number(m![1]), 'client twin equals the server export');
  });
});
