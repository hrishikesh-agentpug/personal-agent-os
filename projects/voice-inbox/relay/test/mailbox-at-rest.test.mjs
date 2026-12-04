// AI-609: the real Mailbox class must never write request or response
// content to ctx.storage, and must drop unclaimed requests after a restart.
// The fake state below is shared across "restarts" through one Map.

import { describe, test } from 'node:test';
import assert from 'node:assert/strict';

import { Mailbox } from '../worker.js';

const AUTH = 'AUTHMARKat';
const QUERY = 'QUERYMARKat';
const BODY_B64 = 'Qk9EWU5FRURMRWF0'; // base64 needle for the request body
const RESP_HDR = 'RESPHDRMARKat';
const RESP_B64 = 'UkVTUE5FRURMRWF0'; // base64 needle for the response body
const MARKERS = [AUTH, QUERY, BODY_B64, RESP_HDR, RESP_B64];

function makeState(store = new Map()) {
  const puts = [];
  const deletes = [];
  const r2Deleted = [];
  const waits = [];
  let alarm = null;
  let ready = null;
  const ctx = {
    getWebSockets: () => [],
    acceptWebSocket() {},
    setWebSocketAutoResponse() {},
    blockConcurrencyWhile: (fn) => (ready = fn()),
    waitUntil: (p) => waits.push(p),
    storage: {
      get: async (k) => (store.has(k) ? structuredClone(store.get(k)) : undefined),
      put: async (k, v) => {
        puts.push({ key: k, value: structuredClone(v) });
        store.set(k, structuredClone(v));
      },
      delete: async (k) => {
        deletes.push(k);
        return store.delete(k);
      },
      list: async ({ prefix }) =>
        new Map([...store].filter(([k]) => k.startsWith(prefix)).map(([k, v]) => [k, structuredClone(v)])),
      getAlarm: async () => alarm,
      setAlarm: async (t) => {
        alarm = t;
      },
    },
  };
  const env = { RELAY_BUCKET: { delete: async (k) => { r2Deleted.push(k); } } };
  return { ctx, env, store, puts, deletes, r2Deleted, waits, ready: () => ready };
}

async function start(store) {
  const s = makeState(store);
  const mailbox = new Mailbox(s.ctx, s.env);
  await s.ready();
  await Promise.allSettled(s.waits);
  return { s, mailbox };
}

const req = (msg) => ({ headers: { get: () => null }, json: async () => msg });
const call = async (mailbox, msg) => (await mailbox.fetch(req(msg))).json();
const tick = () => new Promise((r) => setTimeout(r, 10));
const partial = () => ({
  method: 'POST',
  path: `/mark?q=${QUERY}`,
  headers: [['authorization', `Bearer ${AUTH}`]],
  deadline: Date.now() + 30000,
  body: { inline_b64: BODY_B64 },
});
const leaks = (value) => MARKERS.filter((m) => JSON.stringify(value).includes(m));

describe('mailbox storage at rest (AI-609)', () => {
  test('L1: a full park, claim and deliver cycle stores bookkeeping only', async () => {
    const { s, mailbox } = await start();
    const parked = mailbox.fetch(req({ op: 'park', partial: partial() }));
    await tick();
    const claim = await call(mailbox, { op: 'claim', wait: 0 });
    assert.equal(claim.type, 'envelope');
    assert.equal(JSON.stringify(Object.keys(claim.envelope)), '["id","method","path","headers","deadline","claimed","body"]');
    for (const m of [AUTH, QUERY, BODY_B64]) assert.ok(JSON.stringify(claim.envelope).includes(m), `claim keeps ${m}`);
    const id = claim.envelope.id;
    assert.deepEqual(s.store.get(`item:${id}`), { id, deadline: claim.envelope.deadline, claimed: true });
    const respEnv = { status: 200, headers: [['x-mark', RESP_HDR]], body: { inline_b64: RESP_B64 } };
    const delivered = await call(mailbox, { op: 'deliver', id, envelope: respEnv });
    assert.deepEqual(delivered, { ok: true, unknownId: false });
    const answer = await (await parked).json();
    assert.deepEqual(answer.envelope, respEnv);
    assert.deepEqual(leaks(s.puts), []);
    assert.deepEqual(leaks([...s.store]), []);
    assert.deepEqual(s.store.get(`resp:${id}`), { id, deadline: claim.envelope.deadline });
  });

  test('L2: an unclaimed parked request is dropped on restart', async () => {
    const a = await start();
    void a.mailbox.fetch(req({ op: 'park', partial: partial() }));
    await tick();
    const b = await start(a.s.store);
    assert.deepEqual(await call(b.mailbox, { op: 'claim', wait: 0 }), { type: 'timeout' });
    assert.equal(b.s.store.has('item:1'), false);
    assert.ok(b.s.deletes.includes('item:1'));
    assert.ok(b.s.r2Deleted.includes('req/1.bin'));
  });

  test('L3: a claimed request still accepts its response after restart', async () => {
    const a = await start();
    void a.mailbox.fetch(req({ op: 'park', partial: partial() }));
    await tick();
    const claim = await call(a.mailbox, { op: 'claim', wait: 0 });
    const id = claim.envelope.id;
    const b = await start(a.s.store);
    const respEnv = { status: 200, headers: [['x-mark', RESP_HDR]], body: { inline_b64: RESP_B64 } };
    assert.deepEqual(await call(b.mailbox, { op: 'deliver', id, envelope: respEnv }), { ok: true, unknownId: false });
    assert.deepEqual(b.s.store.get(`resp:${id}`), { id, deadline: claim.envelope.deadline });
    assert.equal(b.s.store.has(`item:${id}`), false);
    assert.deepEqual(leaks([...b.s.store]), []);
  });

  test('L4: BASE-shape records are scrubbed on the first start', async () => {
    const future = Date.now() + 60000;
    const full = (id, claimed) => ({
      id, method: 'POST', path: `/m?q=${QUERY}`, headers: [['authorization', `Bearer ${AUTH}`]],
      deadline: future, claimed, body: { inline_b64: BODY_B64 },
    });
    const store = new Map([
      ['seq', 3],
      ['item:1', full(1, false)],
      ['item:2', full(2, true)],
      ['resp:3', { id: 3, deadline: future, envelope: { status: 200, headers: [['x-mark', RESP_HDR]], body: { r2_key: 'resp/3.bin' } } }],
    ]);
    const { s, mailbox } = await start(store);
    assert.equal(s.store.has('item:1'), false);
    assert.ok(s.r2Deleted.includes('req/1.bin'));
    assert.deepEqual(s.store.get('item:2'), { id: 2, deadline: future, claimed: true });
    assert.deepEqual(s.store.get('resp:3'), { id: 3, deadline: future, r2_key: 'resp/3.bin' });
    assert.deepEqual(leaks([...s.store]), []);
    assert.deepEqual(await call(mailbox, { op: 'claim', wait: 0 }), { type: 'timeout' });
  });

  test('L5a: an expired new-shape response record is swept with its R2 object', async () => {
    const store = new Map([['resp:4', { id: 4, deadline: Date.now() - 120000, r2_key: 'resp/4.bin' }]]);
    const { s } = await start(store);
    assert.equal(s.store.has('resp:4'), false);
    assert.ok(s.r2Deleted.includes('resp/4.bin'));
  });

  test('L5b: an expired BASE-shape response record is swept with its R2 object', async () => {
    const store = new Map([
      ['resp:5', { id: 5, deadline: Date.now() - 120000, envelope: { status: 200, headers: [], body: { r2_key: 'resp/5.bin' } } }],
    ]);
    const { s } = await start(store);
    assert.equal(s.store.has('resp:5'), false);
    assert.ok(s.r2Deleted.includes('resp/5.bin'));
  });

  test('L6: records already in the bookkeeping shape cause no writes', async () => {
    const future = Date.now() + 60000;
    const store = new Map([
      ['seq', 7],
      ['item:6', { id: 6, deadline: future, claimed: true }],
      ['resp:7', { id: 7, deadline: future, r2_key: 'resp/7.bin' }],
    ]);
    const before = structuredClone([...store]);
    const { s } = await start(store);
    assert.equal(s.puts.length, 0);
    assert.deepEqual([...s.store], before);
  });
});
