/**
 * Relay speed RS3: the PWA's opt-in conditional GETs. The Recent list and the
 * open conversation re-validate their last 200 with `If-None-Match`, so an
 * unchanged 4 s poll downloads an empty 304 instead of the whole body. These
 * tests execute the REAL `api()` and `rememberConditional()` sliced out of
 * `public/app.js` against a fake server that honours ETags exactly as the
 * relay does (weak tag = body hash), plus source pins for the two call sites.
 * The cache contract: at most CONDITIONAL_CACHE_MAX paths, newest 200 per
 * path, a 200 without an ETag forgets the path, and a 304 hands back the same
 * body object the last 200 returned.
 */

import { readFileSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';

const TEST_DIR = dirname(fileURLToPath(import.meta.url)); // dist/tests
const PKG_ROOT = join(TEST_DIR, '..', '..'); // projects/voice-inbox
const SRC = readFileSync(join(PKG_ROOT, 'public', 'app.js'), 'utf8');

/** The client-perf slice: a top-level `function <name>(` (or `async function`). */
function sliceFn(name: string): string {
  const m = new RegExp(`\\n(?:async\\s+)?function ${name}\\(`).exec(SRC);
  assert.ok(m, `${name} not found in public/app.js`);
  const rest = SRC.slice(m.index + 1);
  const end = /\n(?:async\s+)?function \w+\(/.exec(rest.slice(1));
  return rest.slice(0, end ? 1 + end.index : rest.length);
}

/** A top-level single-line `const <name> = ...;` declaration. */
function constSrc(name: string): string {
  const m = new RegExp(`\\n(const ${name} = [^\\n]*;)`).exec(SRC);
  assert.ok(m, `const ${name} not found in public/app.js`);
  return m[1];
}

const AsyncFunction = Object.getPrototypeOf(async function () { /* noop */ }).constructor as FunctionConstructor;

interface FakeResponse {
  ok: boolean;
  status: number;
  headers: { get: (k: string) => string | null };
  json: () => Promise<any>;
}

interface FakeServer {
  state: {
    bodies: Map<string, any>;
    noEtag: Set<string>;
    force304: Set<string>;
    jsonCalls: number;
    calls: { path: string; inm: string | null; init: any }[];
  };
  fetch: (url: string, init: any) => Promise<FakeResponse>;
  tagOf: (body: any) => string;
}

/** A server with the relay's contract: weak tag = first 32 hex of sha256(JSON). */
function fakeServer(): FakeServer {
  const state: FakeServer['state'] = {
    bodies: new Map(), noEtag: new Set(), force304: new Set(), jsonCalls: 0, calls: [],
  };
  const tagOf = (body: any) =>
    'W/"' + createHash('sha256').update(JSON.stringify(body)).digest('hex').slice(0, 32) + '"';
  const fetch = async (url: string, init: any): Promise<FakeResponse> => {
    const path = String(url).replace(/^\/api\/v1/, '');
    const inm = (init && init.headers && init.headers['If-None-Match']) || null;
    state.calls.push({ path, inm, init });
    const body = state.bodies.get(path);
    const tag = body === undefined || state.noEtag.has(path) ? null : tagOf(body);
    if (state.force304.has(path) || (tag && inm === tag)) {
      return {
        ok: false,
        status: 304,
        headers: { get: (k: string) => (k.toLowerCase() === 'etag' ? tag : null) },
        json: async () => { state.jsonCalls++; throw new Error('a 304 has no body'); },
      };
    }
    return {
      ok: true,
      status: 200,
      headers: { get: (k: string) => (k.toLowerCase() === 'etag' ? tag : null) },
      json: async () => { state.jsonCalls++; return body; },
    };
  };
  return { state, fetch, tagOf };
}

interface Harness {
  h: any;
  state: any;
  notices: string[];
  cleared: number[];
}

async function harness(serverFetch: (url: string, init: any) => Promise<FakeResponse>): Promise<Harness> {
  const state: any = { offline: false };
  const notices: string[] = [];
  const cleared: number[] = [];
  const apiErrorSrc = /class ApiError extends Error \{[\s\S]*?\n\}/.exec(SRC)?.[0];
  assert.ok(apiErrorSrc, 'ApiError class not found in app.js');
  const factory = new AsyncFunction(
    'fetch', 'getToken', 'API', 'state', 'clearSession', 'showLogin', 'showNotice', 'clearNotice',
    'describeFetchFailure', 'clientLogFailure', 'perfNoteResponse', 'perfNow', 'perfJson',
    `${constSrc('CONDITIONAL_CACHE_MAX')}\n${constSrc('conditionalCache')}\n${apiErrorSrc}\n` +
    `${sliceFn('api')}\n${sliceFn('rememberConditional')}\n` +
    `return { api, rememberConditional, conditionalCache, ApiError };`,
  );
  const h = await (factory as any)(
    serverFetch, () => 'tok', '/api/v1', state,
    () => {}, () => {}, (m: string) => notices.push(m), () => cleared.push(1),
    () => 'fetch failed', () => {}, () => {}, () => 0, () => {},
  );
  return { h, state, notices, cleared };
}

const LIST = '/conversations?view=recent';

describe('conditional GETs (RS3) — real api() + rememberConditional, fake ETag server', () => {
  it('K1: six list polls, body changes at tick 4 — identity, If-None-Match sequence, two json() reads', async () => {
    const s = fakeServer();
    const { h } = await harness(s.fetch);
    const a = { ok: true, conversations: [{ conversation_id: 'vi-a', n: 1 }] };
    const b = { ok: true, conversations: [{ conversation_id: 'vi-a', n: 2 }] };
    s.state.bodies.set(LIST, a);
    const tagA = s.tagOf(a);
    const tagB = s.tagOf(b);
    const out: any[] = [];
    for (let i = 0; i < 6; i++) {
      if (i === 3) s.state.bodies.set(LIST, b);
      out.push(await h.api(LIST, { conditional: true }));
    }
    assert.ok(out[0] === out[1] && out[1] === out[2], 'ticks 1-3 hand back one object');
    assert.ok(out[3] !== out[2], 'tick 4 fetched a new body');
    assert.ok(out[4] === out[3] && out[5] === out[3], 'ticks 4-6 hand back the same object');
    assert.deepEqual(out.map((o) => o.conversations[0].n), [1, 1, 1, 2, 2, 2]);
    assert.deepEqual(s.state.calls.map((c) => c.inm), [null, tagA, tagA, tagA, tagB, tagB]);
    assert.equal(s.state.jsonCalls, 2, 'one json() read per 200; the four 304s read nothing');
  });

  it('K2: the detail path caches independently of the list path', async () => {
    const s = fakeServer();
    const { h } = await harness(s.fetch);
    const list = { ok: true, conversations: [] };
    const detail = { ok: true, conversation: { conversation_id: 'vi-1', tasks: [] } };
    s.state.bodies.set(LIST, list);
    s.state.bodies.set('/conversations/vi-1', detail);
    const l1 = await h.api(LIST, { conditional: true });
    const d1 = await h.api('/conversations/vi-1', { conditional: true });
    const d2 = await h.api('/conversations/vi-1', { conditional: true });
    const l2 = await h.api(LIST, { conditional: true });
    assert.equal(l1, list);
    assert.equal(d1, detail);
    assert.equal(d2, d1, 'the detail 304 reuses the detail body');
    assert.equal(l2, l1, 'the list 304 reuses the list body');
    assert.deepEqual(s.state.calls.map((c) => c.inm), [
      null, null, s.tagOf(detail), s.tagOf(list),
    ]);
  });

  it('K3: a 200 without an ETag forgets the path — the next call sends no If-None-Match', async () => {
    const s = fakeServer();
    const { h } = await harness(s.fetch);
    const path = '/conversations/vi-2';
    const v1 = { ok: true, conversation: { conversation_id: 'vi-2', v: 1 } };
    const v2 = { ok: true, conversation: { conversation_id: 'vi-2', v: 2 } };
    s.state.bodies.set(path, v1);
    await h.api(path, { conditional: true });
    s.state.bodies.set(path, v2);
    s.state.noEtag.add(path);
    const second = await h.api(path, { conditional: true });
    s.state.noEtag.delete(path);
    const third = await h.api(path, { conditional: true });
    assert.equal(second, v2);
    assert.equal(third, v2);
    assert.equal(s.state.calls[2].inm, null, 'the entry was forgotten');
  });

  it('K4: five distinct paths — the oldest entry is dropped first', async () => {
    const s = fakeServer();
    const { h, h: { conditionalCache } } = await harness(s.fetch);
    const paths = ['/conversations/vi-1', '/conversations/vi-2', '/conversations/vi-3',
      '/conversations/vi-4', '/conversations/vi-5'];
    for (const p of paths) s.state.bodies.set(p, { ok: true, conversation: { conversation_id: p } });
    for (const p of paths) await h.api(p, { conditional: true });
    assert.equal(conditionalCache.size, 4, 'bounded at CONDITIONAL_CACHE_MAX');
    assert.equal(conditionalCache.has(paths[0]), false, 'the oldest path went first');
    await h.api(paths[1], { conditional: true });
    assert.equal(s.state.calls[s.state.calls.length - 1].inm, s.tagOf(s.state.bodies.get(paths[1])),
      'the next-oldest path is still cached');
    await h.api(paths[0], { conditional: true });
    assert.equal(s.state.calls[s.state.calls.length - 1].inm, null, 'the dropped path has nothing to send');
  });

  it('K5: a call without { conditional: true } never sends If-None-Match and never stores', async () => {
    const s = fakeServer();
    const { h, h: { conditionalCache } } = await harness(s.fetch);
    const body = { ok: true, conversations: [] };
    s.state.bodies.set(LIST, body);
    await h.api(LIST);
    assert.equal(conditionalCache.size, 0, 'plain calls store nothing');
    const second = await h.api(LIST, { conditional: true });
    assert.equal(second, body);
    assert.equal(s.state.calls[1].inm, null, 'nothing was cached to re-validate');
    await h.api(LIST, { conditional: true });
    assert.equal(s.state.calls[2].inm, s.tagOf(body), 'the conditional call did store');
  });

  it('K6: a 304 for a path with no cache entry throws ApiError(304)', async () => {
    const s = fakeServer();
    const { h } = await harness(s.fetch);
    s.state.force304.add('/conversations/vi-404');
    let err: any = null;
    try {
      await h.api('/conversations/vi-404', { conditional: true });
    } catch (e) {
      err = e;
    }
    assert.ok(err, 'a 304 with nothing cached must throw');
    assert.ok(err instanceof h.ApiError, `threw ${err && err.constructor && err.constructor.name}`);
    assert.equal(err.status, 304);
    assert.equal(s.state.jsonCalls, 1, 'the 304 body read was attempted and failed');
  });

  it('K7: a 304 clears the offline banner', async () => {
    const s = fakeServer();
    const { h, state, cleared } = await harness(s.fetch);
    const body = { ok: true, conversations: [] };
    s.state.bodies.set(LIST, body);
    await h.api(LIST, { conditional: true });
    state.offline = true;
    const out = await h.api(LIST, { conditional: true });
    assert.equal(out, body);
    assert.equal(state.offline, false);
    assert.equal(cleared.length, 1, 'clearNotice ran exactly once');
  });

  it('K8: the init handed to fetch carries no `conditional` key', async () => {
    const s = fakeServer();
    const { h } = await harness(s.fetch);
    s.state.bodies.set(LIST, { ok: true, conversations: [] });
    await h.api(LIST, { conditional: true });
    const init = s.state.calls[0].init;
    assert.equal('conditional' in init, false);
    assert.equal('uploadFailureNotice' in init, false);
    assert.equal(init.headers['If-None-Match'], undefined, 'a first call re-validates nothing');
  });

  it('K9: wiring pins — both poll paths opt in', () => {
    const list = sliceFn('refreshConversations');
    const detail = sliceFn('refreshConversation');
    assert.ok(list.includes("api('/conversations?view=recent', { conditional: true })"),
      'the Recent list re-validates');
    assert.ok(detail.includes("api('/conversations/' + encodeURIComponent(id), { conditional: true })"),
      'the open conversation re-validates');
  });
});
