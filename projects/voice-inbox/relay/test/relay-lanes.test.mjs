/**
 * relay-lanes.test.mjs — E2E for the concurrent relay lanes (relay speed RS4).
 *
 * Drives the REAL `startLanes` from scripts/relay_poller.mjs against two fake
 * servers: a relay worker and a fake home app. The worker is NOT a
 * reimplementation — it runs the real `createMailboxModel()` from
 * ../protocol.js, so park/claim/respond are the production state machine.
 *
 * Nothing here touches the network, the live poller or a fixed port: both
 * servers listen on 127.0.0.1 with port 0 and are closed when the run ends.
 * The only shared clock is the test machine's, so `queued_ms` (C-4) is
 * measured without Cloudflare<->PC skew.
 *
 * Machine rule: plain .mjs registered as a real node:test suite (the dark-file
 * detector fails a zero-test file) — see § Node tests in
 * ~/.claude/machine-notes.md and the repo's scoped-run convention
 * (`PA_BUILD_LOCK=0 npm test -- relay-lanes.test.mjs`).
 */

import assert from 'node:assert/strict';
import { after, before, test } from 'node:test';
import { createServer } from 'node:http';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import {
  POLL_WAIT_MAX_MS,
  REQUEST_DEADLINE_MS,
  base64ToBytes,
  bytesToBase64,
  createMailboxModel,
  decodeResponseEnvelope,
  decodeResponseMeta,
} from '../protocol.js';

const { startLanes } = await import(
  new URL('../../scripts/relay_poller.mjs', import.meta.url).href
);

const SECRET = 'test-secret';
const WORK_DELAY_MS = 40;
const RESP_DELAY_MS = 60;
const LIST_DELAY_MS = 250;
const BIG_DELAY_MS = 300;
const POST_DELAY_MS = 150;
const LIVE_DELAY_MS = 20;
const SLOW_DELAY_MS = 500;
const LIST_BODY_BYTES = 70000;
const BIG_BODY_BYTES = 900000;
const LIST_PATH = '/api/v1/conversations?view=recent';
const BIG_PATH = '/api/v1/conversations/vi-big';
const TASK_PATH = '/api/v1/tasks';

// The burst: 3 list requests (one of them conditional), 1 big detail, 2 POSTs
// with inline bodies, 2 live reads.
const BURST_ITEMS = [
  { method: 'GET', path: LIST_PATH, headers: [['accept', 'application/json']] },
  {
    method: 'GET',
    path: LIST_PATH,
    headers: [['accept', 'application/json'], ['if-none-match', 'W/"list1"']],
  },
  { method: 'GET', path: LIST_PATH, headers: [['accept', 'application/json']] },
  { method: 'GET', path: BIG_PATH, headers: [['accept', 'application/json']] },
  {
    method: 'POST',
    path: TASK_PATH,
    headers: [['content-type', 'application/json']],
    body: { inline_b64: bytesToBase64(new TextEncoder().encode('{"text":"hello"}')) },
  },
  {
    method: 'POST',
    path: TASK_PATH,
    headers: [['content-type', 'application/json']],
    body: { inline_b64: bytesToBase64(new TextEncoder().encode('{"text":"world!!"}')) },
  },
  { method: 'GET', path: '/api/v1/live/a', headers: [] },
  { method: 'GET', path: '/api/v1/live/b', headers: [] },
];

const delay = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

async function listen(server) {
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  return `http://127.0.0.1:${server.address().port}`;
}

async function closeServer(server) {
  if (typeof server.closeAllConnections === 'function') server.closeAllConnections();
  await new Promise((resolve) => server.close(() => resolve()));
}

// The fake home app: fixed per-path delays so the burst cost is the sum of
// the home delays (1,390 ms) — the number L1 pins.
function createHomeServer() {
  return createServer((req, res) => {
    const url = new URL(req.url, 'http://127.0.0.1');
    const path = url.pathname;

    if (req.method === 'GET' && path === '/api/v1/conversations') {
      const inm = req.headers['if-none-match'];
      setTimeout(() => {
        if (typeof inm === 'string' && inm.includes('W/"list1"')) {
          res.writeHead(304, { etag: 'W/"list1"' });
          res.end();
          return;
        }
        const body = Buffer.from(
          JSON.stringify({ conversations: [], filler: 'x'.repeat(LIST_BODY_BYTES) }),
          'utf8'
        );
        res.writeHead(200, {
          'content-type': 'application/json; charset=utf-8',
          etag: 'W/"list1"',
          'content-length': String(body.length),
        });
        res.end(body);
      }, LIST_DELAY_MS);
      return;
    }

    if (req.method === 'GET' && path === BIG_PATH) {
      setTimeout(() => {
        const body = Buffer.alloc(BIG_BODY_BYTES, 0x61);
        res.writeHead(200, {
          'content-type': 'application/octet-stream',
          'content-length': String(body.length),
        });
        res.end(body);
      }, BIG_DELAY_MS);
      return;
    }

    if (req.method === 'POST' && path === TASK_PATH) {
      const chunks = [];
      req.on('data', (chunk) => chunks.push(chunk));
      req.on('end', () => {
        const received = Buffer.concat(chunks).length;
        setTimeout(() => {
          const body = Buffer.from(String(received), 'utf8');
          res.writeHead(200, {
            'content-type': 'application/json; charset=utf-8',
            'content-length': String(body.length),
          });
          res.end(body);
        }, POST_DELAY_MS);
      });
      return;
    }

    if (req.method === 'GET' && path.startsWith('/api/v1/live/')) {
      setTimeout(() => {
        res.writeHead(200, { 'content-type': 'application/json; charset=utf-8' });
        res.end('{"ok":true}');
      }, LIVE_DELAY_MS);
      return;
    }

    if (req.method === 'GET' && path === '/api/v1/slow') {
      setTimeout(() => {
        res.writeHead(200, { 'content-type': 'application/json; charset=utf-8' });
        res.end('{"ok":true}');
      }, SLOW_DELAY_MS);
      return;
    }

    res.writeHead(404, { 'content-type': 'application/json' });
    res.end('{"ok":false}');
  });
}

// The fake relay worker: the real mailbox model behind the real wire shapes.
function createWorkerServer() {
  const model = createMailboxModel();
  const waiters = [];
  const deliveries = [];
  const claimEvents = [];
  const itemMeta = new Map();
  const parked = new Map();
  let nextId = 1;

  const removeWaiter = (waiter) => {
    const index = waiters.indexOf(waiter);
    if (index >= 0) waiters.splice(index, 1);
    clearTimeout(waiter.timer);
  };

  const claimOne = () => {
    const actions = model.claim(Date.now());
    if (actions.resolve.length === 0) return null;
    const snapshot = actions.resolve[0].statusOrEnvelope;
    claimEvents.push({ id: snapshot.id, at: Date.now() });
    return snapshot;
  };

  const answerEnvelope = (res, envelope) => {
    setTimeout(() => {
      if (res.writableEnded || res.destroyed) return;
      res.writeHead(200, { 'content-type': 'application/json; charset=utf-8' });
      res.end(JSON.stringify(envelope));
    }, WORK_DELAY_MS);
  };

  // Hand the oldest live waiter the oldest unclaimed item. A waiter whose
  // client already disconnected is dropped, never given an item.
  const handOff = () => {
    while (waiters.length > 0) {
      const waiter = waiters.shift();
      clearTimeout(waiter.timer);
      if (waiter.res.writableEnded || waiter.res.destroyed) continue;
      const snapshot = claimOne();
      if (!snapshot) return false;
      answerEnvelope(waiter.res, snapshot);
      return true;
    }
    return false;
  };

  const server = createServer((req, res) => {
    const url = new URL(req.url, 'http://127.0.0.1');
    if (req.headers['x-relay-secret'] !== SECRET) {
      res.writeHead(401, { 'content-type': 'application/json' });
      res.end('{"ok":false,"error":"unauthorized"}');
      return;
    }

    if (req.method === 'POST' && url.pathname === '/work') {
      const snapshot = claimOne();
      if (snapshot) {
        answerEnvelope(res, snapshot);
        return;
      }
      const waitMs = Math.min(Number(url.searchParams.get('wait')) || 0, POLL_WAIT_MAX_MS);
      const waiter = { res, timer: null };
      waiters.push(waiter);
      waiter.timer = setTimeout(() => {
        removeWaiter(waiter);
        if (res.writableEnded || res.destroyed) return;
        res.writeHead(204);
        res.end();
      }, waitMs);
      res.on('close', () => removeWaiter(waiter));
      return;
    }

    if (req.method === 'POST' && url.pathname === '/resp') {
      const id = Number(url.searchParams.get('id'));
      const metaHeader = req.headers['x-relay-meta'];
      const chunks = [];
      req.on('data', (chunk) => chunks.push(chunk));
      req.on('end', () => {
        const raw = Buffer.concat(chunks);
        let wire;
        let extra;
        if (metaHeader) {
          const meta = decodeResponseMeta(metaHeader);
          wire = { status: meta.status, headers: meta.headers };
          extra = { form: 'raw', toR2: meta.to_r2, rawBytes: raw.length };
        } else {
          const decoded = decodeResponseEnvelope(raw.toString('utf8'));
          wire = { status: decoded.status, headers: decoded.headers };
          if (decoded.body !== undefined) wire.body = decoded.body;
          extra = { form: 'json' };
          if (decoded.body !== undefined) extra.body = decoded.body;
        }
        const actions = model.respond(id, wire, Date.now());
        const unknown = actions.unknownId === true;
        const entry = parked.get(id);
        if (!unknown && entry) entry.resolve(wire);
        const meta = itemMeta.get(id);
        deliveries.push({
          id,
          at: Date.now(),
          status: wire.status,
          headers: wire.headers,
          wire,
          path: meta ? meta.path : null,
          sentBytes: meta && meta.body ? base64ToBytes(meta.body.inline_b64).length : null,
          ...extra,
        });
        setTimeout(() => {
          if (res.writableEnded || res.destroyed) return;
          if (unknown) {
            res.writeHead(410, { 'content-type': 'application/json' });
            res.end('{"ok":false,"error":"relay expired"}');
            return;
          }
          res.writeHead(200);
          res.end();
        }, RESP_DELAY_MS);
      });
      return;
    }

    res.writeHead(404, { 'content-type': 'application/json' });
    res.end('{"ok":false}');
  });

  // Test-side park: the deadline is parkTime + REQUEST_DEADLINE_MS (the wire
  // contract), so the poller's `queued_ms` (claim time - park time) is exact.
  const park = (partial) => {
    const id = nextId++;
    const parkTime = Date.now();
    itemMeta.set(id, partial);
    const promise = new Promise((resolve) => {
      parked.set(id, {
        count: 0,
        resolve: (envelope) => {
          parked.get(id).count += 1;
          resolve(envelope);
        },
      });
    });
    model.park(Date.now(), { ...partial, id, deadline: parkTime + REQUEST_DEADLINE_MS });
    handOff();
    return promise;
  };

  return {
    server,
    park,
    deliveries,
    claimEvents,
    resolveCounts: () => [...parked.values()].map((entry) => entry.count),
  };
}

function readLogLines(logPath) {
  return readFileSync(logPath, 'utf8')
    .split('\n')
    .filter((line) => line.trim().length > 0)
    .map((line) => JSON.parse(line));
}

const requestLines = (run) => run.logLines.filter((line) => typeof line.id === 'number');

const median = (values) => {
  const sorted = [...values].sort((a, b) => a - b);
  return sorted[Math.floor(sorted.length / 2)];
};

const tmpDir = mkdtempSync(join(tmpdir(), 'relay-lanes-'));

function testConfig(workerBase, homeBase) {
  return {
    worker_base_url: workerBase,
    home_base_url: homeBase,
    secret: SECRET,
    poll_wait_ms: 2000,
    request_deadline_ms: 5000,
    localhost_timeout_ms: 4000,
  };
}

async function runBurst(lanes, logName) {
  const home = createHomeServer();
  const worker = createWorkerServer();
  const homeBase = await listen(home);
  const workerBase = await listen(worker.server);
  const logPath = join(tmpDir, logName);
  try {
    const parked = BURST_ITEMS.map((item) => worker.park(item));
    const started = Date.now();
    const { done, stop } = startLanes(testConfig(workerBase, homeBase), { logPath, lanes });
    await Promise.all(parked);
    const burstMs = Date.now() - started;
    stop();
    await done;
    return {
      lanes,
      burstMs,
      deliveries: worker.deliveries.slice(),
      resolveCounts: worker.resolveCounts(),
      logLines: readLogLines(logPath),
    };
  } finally {
    await closeServer(worker.server);
    await closeServer(home);
  }
}

let run1 = null;
let run3 = null;

before(async () => {
  run1 = await runBurst(1, 'lanes-1.log');
  run3 = await runBurst(3, 'lanes-3.log');
});

after(() => {
  rmSync(tmpDir, { recursive: true, force: true });
});

test('L1: three lanes clear the 8-request burst at least 1.67x faster than one lane', () => {
  assert.ok(run1.burstMs >= 1390, `lanes=1 burst took ${run1.burstMs} ms (expected >= 1390 ms)`);
  assert.ok(
    run3.burstMs <= 0.6 * run1.burstMs,
    `lanes=3 burst took ${run3.burstMs} ms vs lanes=1 ${run1.burstMs} ms (expected <= ${0.6 * run1.burstMs} ms)`
  );
});

test('L2: every parked request is delivered exactly once — 8 distinct ids, no 410', () => {
  for (const run of [run1, run3]) {
    assert.equal(run.deliveries.length, 8, `lanes=${run.lanes} delivered ${run.deliveries.length}`);
    assert.equal(new Set(run.deliveries.map((d) => d.id)).size, 8, 'the 8 ids are distinct');
    assert.ok(
      run.deliveries.every((d) => d.status !== 410),
      'no delivery reported the 410 unknown-id path'
    );
    assert.ok(
      run.resolveCounts.length === 8 && run.resolveCounts.every((count) => count === 1),
      `each parked promise resolved exactly once: ${run.resolveCounts.join(',')}`
    );
  }
});

test('L3: the conditional list is a bodyless 304, the big detail rides x-relay-meta, POSTs echo their bytes', () => {
  for (const run of [run1, run3]) {
    const conditional = run.deliveries.find((d) => d.path === LIST_PATH && d.status === 304);
    assert.ok(conditional, `lanes=${run.lanes} delivered the conditional list as 304`);
    assert.ok(
      !('body' in conditional.wire),
      'the 304 envelope carries no body key'
    );
    assert.ok(
      conditional.headers.some(([name, value]) => name === 'etag' && value === 'W/"list1"'),
      'the 304 envelope carries the etag header'
    );

    const big = run.deliveries.find((d) => d.path === BIG_PATH);
    assert.ok(big, `lanes=${run.lanes} delivered the big detail`);
    assert.equal(big.form, 'raw', 'the big detail took the raw /resp path');
    assert.equal(big.toR2, true, 'the raw path is marked to_r2');
    assert.equal(big.rawBytes, BIG_BODY_BYTES, 'the raw body is exactly 900,000 bytes');

    const posts = run.deliveries.filter((d) => d.path === TASK_PATH);
    assert.equal(posts.length, 2);
    for (const post of posts) {
      const echoed = Buffer.from(post.body.inline_b64, 'base64').toString('utf8');
      assert.equal(echoed, String(post.sentBytes), 'the POST echo equals the sent byte count');
    }
  }
});

test('L4: the log carries lane and queued_ms, and three lanes spread the burst while queueing less', () => {
  const lines1 = requestLines(run1);
  const lines3 = requestLines(run3);
  assert.equal(lines1.length, 8);
  assert.equal(lines3.length, 8);
  for (const line of [...lines1, ...lines3]) {
    assert.equal(typeof line.lane, 'number', 'lane is numeric');
    assert.equal(typeof line.queued_ms, 'number', 'queued_ms is numeric');
  }
  assert.ok(lines1.every((line) => line.lane === 0), 'one lane uses lane 0 only');
  assert.ok(
    new Set(lines3.map((line) => line.lane)).size >= 2,
    `three lanes spread the burst over ${new Set(lines3.map((l) => l.lane)).size} lanes`
  );
  const max1 = Math.max(...lines1.map((line) => line.queued_ms));
  const max3 = Math.max(...lines3.map((line) => line.queued_ms));
  assert.ok(max3 <= 0.6 * max1, `lanes=3 max queued_ms ${max3} vs lanes=1 ${max1}`);
});

test('L5: ms measures execution, not lanes — the median list ms barely moves', () => {
  const listMs = (run) =>
    requestLines(run)
      .filter((line) => line.path === LIST_PATH)
      .map((line) => line.ms);
  assert.equal(listMs(run1).length, 3);
  assert.equal(listMs(run3).length, 3);
  const median1 = median(listMs(run1));
  const median3 = median(listMs(run3));
  assert.ok(
    median3 <= 1.5 * median1 + 50,
    `median list ms: lanes=3 ${median3} vs lanes=1 ${median1}`
  );
});

test('L6: stop() drops unclaimed polls fast and never drops an in-flight execution', async () => {
  // (a) nothing parked: stop() aborts the idle /work polls, done resolves fast.
  const homeA = createHomeServer();
  const workerA = createWorkerServer();
  const homeBaseA = await listen(homeA);
  const workerBaseA = await listen(workerA.server);
  try {
    const { done, stop } = startLanes(testConfig(workerBaseA, homeBaseA), {
      logPath: join(tmpDir, 'shutdown-idle.log'),
      lanes: 3,
    });
    await delay(150);
    const stoppedAt = Date.now();
    stop();
    await done;
    const elapsed = Date.now() - stoppedAt;
    assert.ok(elapsed < 1000, `done resolved ${elapsed} ms after stop() (expected < 1000 ms)`);
  } finally {
    await closeServer(workerA.server);
    await closeServer(homeA);
  }

  // (b) one slow request in flight: stop() 100 ms after the claim must NOT
  // drop the execution — done resolves only after the /resp lands.
  const homeB = createHomeServer();
  const workerB = createWorkerServer();
  const homeBaseB = await listen(homeB);
  const workerBaseB = await listen(workerB.server);
  try {
    const { done, stop } = startLanes(testConfig(workerBaseB, homeBaseB), {
      logPath: join(tmpDir, 'shutdown-inflight.log'),
      lanes: 1,
    });
    workerB.park({ method: 'GET', path: '/api/v1/slow', headers: [] });
    const deadline = Date.now() + 5000;
    while (workerB.claimEvents.length === 0 && Date.now() < deadline) await delay(5);
    assert.ok(workerB.claimEvents.length > 0, 'the slow request was claimed');
    const claimAt = workerB.claimEvents[0].at;
    const stopTimer = setTimeout(() => stop(), Math.max(0, claimAt + 100 - Date.now()));
    const doneAt = await done.then(() => Date.now());
    clearTimeout(stopTimer);
    const delivery = workerB.deliveries.find((d) => d.path === '/api/v1/slow');
    assert.ok(delivery, 'the in-flight execution was delivered');
    assert.ok(
      doneAt >= delivery.at,
      `done resolved at ${doneAt}, the /resp landed at ${delivery.at}`
    );
  } finally {
    await closeServer(workerB.server);
    await closeServer(homeB);
  }
});

// ---------------------------------------------------------------------------
// Short-poll claim mode (cloud-gateway wave WP-10, SPEC contract 9.2). A stub
// Worker (node:http) counts /work calls and records the `wait` query. Long
// mode: wait=<poll_wait_ms> polls back to back. Short mode: wait=0 and the
// lane sleeps short_poll_interval_ms between EMPTY polls, but re-polls
// immediately after a claimed envelope.
// ---------------------------------------------------------------------------

const sleepMs = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

// The stub worker: records every /work call, answers 204 immediately for the
// empty-queue cases, and hands out queued envelopes (minimal ones: the poller
// executes them against fakeHome and posts the response to /resp).
function createStubWorker() {
  const polls = [];
  const queue = [];
  const server = createServer((req, res) => {
    const url = new URL(req.url, 'http://127.0.0.1');
    if (req.headers['x-relay-secret'] !== SECRET) {
      res.writeHead(401, { 'content-type': 'application/json' });
      res.end('{"ok":false}');
      return;
    }
    if (req.method === 'POST' && url.pathname === '/work') {
      polls.push({ at: Date.now(), wait: url.searchParams.get('wait') });
      const envelope = queue.shift();
      if (envelope) {
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify(envelope));
        return;
      }
      res.writeHead(204);
      res.end();
      return;
    }
    if (req.method === 'POST' && url.pathname === '/resp') {
      req.resume();
      res.writeHead(200);
      res.end();
      return;
    }
    res.writeHead(404);
    res.end();
  });
  return { server, polls, queue };
}

function createFastHome() {
  return createServer((req, res) => {
    req.resume();
    res.writeHead(200, { 'content-type': 'text/plain' });
    res.end('ok');
  });
}

function shortTestConfig(workerBase, homeBase, extra = {}) {
  return {
    worker_base_url: workerBase,
    home_base_url: homeBase,
    secret: SECRET,
    poll_wait_ms: 2000,
    request_deadline_ms: 5000,
    localhost_timeout_ms: 4000,
    ...extra,
  };
}

test('S-long: long mode issues wait=<poll_wait_ms> polls back to back (no interval sleep)', async () => {
  const home = createFastHome();
  const stub = createStubWorker();
  const homeBase = await listen(home);
  const workerBase = await listen(stub.server);
  const logPath = join(tmpDir, 'short-long.log');
  try {
    const { done, stop } = startLanes(
      shortTestConfig(workerBase, homeBase, { claim_mode: 'long', short_poll_interval_ms: 1000 }),
      { logPath, lanes: 1 }
    );
    await sleepMs(1200);
    stop();
    await done;
    assert.ok(stub.polls.length >= 5, `long mode polled ${stub.polls.length}x in 1.2 s (back-to-back, expected >= 5)`);
    assert.ok(
      stub.polls.every((p) => p.wait === '2000'),
      `every long-mode poll waits poll_wait_ms: got waits ${[...new Set(stub.polls.map((p) => p.wait))].join(',')}`
    );
  } finally {
    await closeServer(stub.server);
    await closeServer(home);
  }
});

test('S-short: short mode issues wait=0 and sleeps the interval between empty polls (<= 3 polls in 2.5 s)', async () => {
  const home = createFastHome();
  const stub = createStubWorker();
  const homeBase = await listen(home);
  const workerBase = await listen(stub.server);
  const logPath = join(tmpDir, 'short-idle.log');
  try {
    const { done, stop } = startLanes(
      shortTestConfig(workerBase, homeBase, { claim_mode: 'short', short_poll_interval_ms: 1000 }),
      { logPath, lanes: 1 }
    );
    await sleepMs(2500);
    stop();
    await done;
    assert.ok(stub.polls.length >= 2, `short mode polled ${stub.polls.length}x in 2.5 s (expected >= 2)`);
    assert.ok(
      stub.polls.length <= 3,
      `short mode must sleep the interval between empty polls: polled ${stub.polls.length}x in 2.5 s (expected <= 3)`
    );
    assert.ok(
      stub.polls.every((p) => p.wait === '0'),
      `every short-mode poll sends wait=0: got waits ${[...new Set(stub.polls.map((p) => p.wait))].join(',')}`
    );
  } finally {
    await closeServer(stub.server);
    await closeServer(home);
  }
});

test('S-short-claim: short mode re-polls immediately after a claimed envelope (no interval sleep)', async () => {
  const home = createFastHome();
  const stub = createStubWorker();
  const homeBase = await listen(home);
  const workerBase = await listen(stub.server);
  const logPath = join(tmpDir, 'short-claim.log');
  try {
    stub.queue.push({
      id: 'env-1',
      method: 'GET',
      path: '/x',
      headers: [],
      deadline: Date.now() + 50_000,
    });
    const { done, stop } = startLanes(
      shortTestConfig(workerBase, homeBase, { claim_mode: 'short', short_poll_interval_ms: 1000 }),
      { logPath, lanes: 1 }
    );
    const deadline = Date.now() + 3000;
    while (stub.polls.length < 2 && Date.now() < deadline) await sleepMs(5);
    stop();
    await done;
    assert.ok(stub.polls.length >= 2, `expected the immediate re-poll (got ${stub.polls.length} polls)`);
    const gap = stub.polls[1].at - stub.polls[0].at;
    assert.ok(
      gap < 700,
      `the re-poll after a claim must be immediate: gap ${gap} ms (the 1000 ms interval sleep would exceed 700)`
    );
  } finally {
    await closeServer(stub.server);
    await closeServer(home);
  }
});

// ---------------------------------------------------------------------------
// Adaptive claim mode: short until a poll CLAIMS an envelope, then long for
// adaptive_hot_ms, then short again. startLanes trusts a hand-built cfg, so a
// tiny adaptive_hot_ms drives the expiry without a clock seam.
// ---------------------------------------------------------------------------

const adaptiveEnvelope = (id) => ({
  id,
  method: 'GET',
  path: '/x',
  headers: [],
  deadline: Date.now() + 50_000,
});

async function runAdaptive(extra, drive) {
  const home = createFastHome();
  const stub = createStubWorker();
  const homeBase = await listen(home);
  const workerBase = await listen(stub.server);
  const logPath = join(tmpDir, `adaptive-${Math.random().toString(36).slice(2)}.log`);
  try {
    const { done, stop } = startLanes(
      shortTestConfig(workerBase, homeBase, { claim_mode: 'adaptive', short_poll_interval_ms: 1000, ...extra }),
      { logPath, lanes: 1 }
    );
    await drive(stub);
    stop();
    await done;
    return stub.polls;
  } finally {
    await closeServer(stub.server);
    await closeServer(home);
  }
}

test('A-idle: adaptive starts short (wait=0, sleeps the interval) and an empty/idle relay never heats', async () => {
  const polls = await runAdaptive({}, () => sleepMs(2500));
  assert.ok(polls.length >= 2 && polls.length <= 3, `polled ${polls.length}x in 2.5 s (expected 2-3)`);
  assert.ok(polls.every((p) => p.wait === '0'), `waits: ${polls.map((p) => p.wait).join(',')}`);
});

test('A-claim: a claimed envelope makes the very next poll a long poll, then polls back to back', async () => {
  const polls = await runAdaptive({ adaptive_hot_ms: 600000 }, async (stub) => {
    await sleepMs(300); // first poll (wait=0) is empty
    stub.queue.push(adaptiveEnvelope('a-1'));
    // the empty first poll sleeps 1000 ms, so the claim lands on poll 2
    const end = Date.now() + 4000;
    while (stub.polls.length < 6 && Date.now() < end) await sleepMs(10);
  });
  assert.equal(polls[0].wait, '0', 'starts short');
  const claimIdx = polls.findIndex((p, i) => i > 0 && polls[i + 1] && polls[i + 1].wait !== '0');
  assert.ok(claimIdx >= 1, `a long poll follows the claim: waits ${polls.map((p) => p.wait).join(',')}`);
  const after = polls.slice(claimIdx + 1);
  assert.ok(after.length >= 3, `hot polls re-poll immediately (${after.length} after the claim)`);
  assert.ok(after.every((p) => p.wait === '2000'), `hot polls wait poll_wait_ms: ${after.map((p) => p.wait).join(',')}`);
});

test('A-expire: hotness lapses after adaptive_hot_ms and the poller returns to wait=0 + interval sleep', async () => {
  const polls = await runAdaptive({ adaptive_hot_ms: 700 }, async (stub) => {
    stub.queue.push(adaptiveEnvelope('e-1')); // claimed by the very first poll
    await sleepMs(3500);
  });
  assert.equal(polls[0].wait, '0', 'first poll is short');
  assert.equal(polls[1].wait, '2000', 'the poll right after the claim is long');
  const last = polls[polls.length - 1];
  assert.equal(last.wait, '0', `after expiry polls are short again: ${polls.map((p) => p.wait).join(',')}`);
  const tail = polls.filter((p) => p.at > polls[0].at + 1500);
  assert.ok(tail.length <= 3, `short again means interval sleeps: ${tail.length} polls in the last 2 s`);
});

test('A-no-heat-on-error: failing polls (500) never heat adaptive mode', async () => {
  const waits = [];
  const server = createServer((req, res) => {
    const url = new URL(req.url, 'http://127.0.0.1');
    waits.push(url.searchParams.get('wait'));
    req.resume();
    res.writeHead(500);
    res.end();
  });
  const home = createFastHome();
  const homeBase = await listen(home);
  const workerBase = await listen(server);
  try {
    const { done, stop } = startLanes(
      shortTestConfig(workerBase, homeBase, { claim_mode: 'adaptive', short_poll_interval_ms: 1000 }),
      { logPath: join(tmpDir, 'adaptive-500.log'), lanes: 1 }
    );
    await sleepMs(2800);
    stop();
    await done;
    assert.ok(waits.length >= 2, `retried after the error backoff (${waits.length} polls)`);
    assert.ok(waits.every((w) => w === '0'), `errors never heat: ${waits.join(',')}`);
  } finally {
    await closeServer(server);
    await closeServer(home);
  }
});
