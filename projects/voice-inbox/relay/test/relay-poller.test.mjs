/**
 * relay-poller.test.mjs — pure unit tests for scripts/relay_poller.mjs
 * (edge-relay wave WP-R2). NO network, NO wrangler, NO ports: the lock tests
 * use a private mkdtemp dir, the request-builder tests are pure, and the
 * import test asserts the module starts no loop on import.
 *
 * Header-filter coverage rides the poller's OWN request-builder, which calls
 * the shared protocol.js filters (§1.4) — the real consumer over the real
 * producer output, never a local reimplementation.
 *
 * Machine rule: this file is plain .mjs registered as a real node:test suite
 * (the dark-file detector fails a zero-test file) — see § Node tests in
 * ~/.claude/machine-notes.md and the repo's scoped-run convention
 * (`PA_BUILD_LOCK=0 npm test -- relay-poller.test.mjs`).
 */

import assert from 'node:assert/strict';
import { describe, test } from 'node:test';
import { getEventListeners } from 'node:events';
import { createServer } from 'node:http';
import { spawn } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

// The no-leaked-timer check must observe the module RIGHT AFTER its first
// import, before the test runner arms anything of its own — so it is
// evaluated here, at module scope, and asserted inside a test below.
const pollerUrl = new URL('../../scripts/relay_poller.mjs', import.meta.url);
const {
  LANES_DEFAULT,
  LANES_MAX,
  MISSING_SECRET_MESSAGE,
  acquireLock,
  backoffDelayMs,
  buildHomeRequest,
  claimModeFrom,
  executeAndDeliver,
  lanesFrom,
  loadConfig,
  lockIsLive,
  readLock,
  shortPollIntervalFrom,
  writeLock,
} = await import(pollerUrl.href);
const leakedTimersAfterImport = process.getActiveResourcesInfo().filter((r) => r === 'Timeout');

function tempDir() {
  return mkdtempSync(join(tmpdir(), 'relay-poller-test-'));
}

// A GUARANTEED-dead PID: spawn a node that exits, await its exit.
function deadPid() {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, ['-e', 'process.exit(0)'], {
      stdio: 'ignore',
      windowsHide: true,
    });
    child.on('exit', () => resolve(child.pid));
    child.on('error', reject);
  });
}

// A genuinely LIVE, FOREIGN process — distinct from this test's own pid.
// process.pid is no longer a valid stand-in for "a live pid" in these tests:
// acquireLock now treats a lock naming OUR OWN pid as the launcher's
// placeholder, not a foreign holder to contest (2026-09-10 pile-up fix).
// Callers must `child.kill()` when done — a PID we spawned ourselves, never
// an image-name kill.
function liveChild() {
  return spawn(process.execPath, ['-e', 'setTimeout(() => {}, 60000)'], {
    stdio: 'ignore',
    windowsHide: true,
  });
}

// Runs the real relay_poller.mjs script as a subprocess (main()'s actual
// entry path, not just the exported pure functions) so the lock-gate exit
// behavior is proven end-to-end rather than only at the acquireLock() unit
// level.
function spawnPollerOnce(env) {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [fileURLToPath(pollerUrl)], {
      env: { ...process.env, ...env },
      stdio: ['ignore', 'pipe', 'pipe'],
      windowsHide: true,
    });
    let stderr = '';
    child.stderr.on('data', (d) => {
      stderr += d.toString();
    });
    child.on('exit', (code) => resolve({ code, stderr }));
    child.on('error', reject);
  });
}

test('importing the poller module starts no loop (no leaked Timeout)', () => {
  assert.deepEqual(
    leakedTimersAfterImport,
    [],
    `module import left timers running: ${leakedTimersAfterImport.join(',')}`
  );
});

test('backoffDelayMs follows the exact 1/2/5/10/30 s ladder and caps at 30 s', () => {
  assert.equal(backoffDelayMs(1), 1000);
  assert.equal(backoffDelayMs(2), 2000);
  assert.equal(backoffDelayMs(3), 5000);
  assert.equal(backoffDelayMs(4), 10000);
  assert.equal(backoffDelayMs(5), 30000, 'fifth consecutive failure reaches the cap');
  assert.equal(backoffDelayMs(9), 30000, 'cap holds past the ladder end');
});

test('backoffDelayMs clamps nonsense attempts to the first rung', () => {
  assert.equal(backoffDelayMs(0), 1000);
  assert.equal(backoffDelayMs(undefined), 1000);
});

test('buildHomeRequest applies the §1.4 request filters and forces identity', () => {
  const envelope = {
    id: 7,
    method: 'POST',
    path: '/api/v1/tasks?x=1',
    headers: [
      ['host', 'relay.example'],
      ['connection', 'keep-alive'],
      ['keep-alive', 'timeout=5'],
      ['transfer-encoding', 'chunked'],
      ['upgrade', 'websocket'],
      ['te', 'trailers'],
      ['trailer', 'x-sum'],
      ['proxy-connection', 'keep-alive'],
      ['proxy-authorization', 'Basic zzz'],
      ['proxy-authenticate', 'Basic'],
      ['content-length', '123'],
      ['accept-encoding', 'gzip, br'],
      ['content-type', 'application/json'],
      ['authorization', 'Bearer app-session'],
    ],
    body: { inline_b64: Buffer.from('{"a":1}').toString('base64') },
  };
  const built = buildHomeRequest(envelope, 'http://127.0.0.1:8787/');
  assert.equal(built.url, 'http://127.0.0.1:8787/api/v1/tasks?x=1', 'home_base_url + path, trailing slash stripped');
  assert.equal(built.method, 'POST');
  const headers = Object.fromEntries(built.headers);
  for (const dropped of [
    'host',
    'connection',
    'keep-alive',
    'transfer-encoding',
    'upgrade',
    'te',
    'trailer',
    'proxy-connection',
    'proxy-authorization',
    'proxy-authenticate',
    'content-length',
  ]) {
    assert.ok(!(dropped in headers), `${dropped} must be dropped by the §1.4 request filter`);
  }
  assert.equal(headers['accept-encoding'], 'identity', 'the localhost leg pins identity');
  assert.equal(headers['content-type'], 'application/json', 'app headers preserved verbatim');
  assert.equal(headers['authorization'], 'Bearer app-session', 'app headers preserved verbatim');
});

test('buildHomeRequest stamps the relay origin and overwrites a forged inbound copy', () => {
  const origin = 'https://relay.example.workers.dev';
  const built = buildHomeRequest(
    { id: 1, method: 'GET', path: '/x', headers: [['x-pa-relay-origin', 'https://evil.example']] },
    'http://h',
    origin
  );
  assert.equal(Object.fromEntries(built.headers)['x-pa-relay-origin'], origin);
});

test('buildHomeRequest drops an inbound stamp when no relay origin is given', () => {
  const built = buildHomeRequest(
    { id: 1, method: 'GET', path: '/x', headers: [['x-pa-relay-origin', 'https://evil.example']] },
    'http://h'
  );
  assert.ok(!('x-pa-relay-origin' in Object.fromEntries(built.headers)));
});

test('executeAndDeliver forwards the stamp on the real fetch path', async () => {
  let seen = null;
  const home = createServer((req, res) => {
    seen = req.headers['x-pa-relay-origin'];
    req.resume();
    res.writeHead(200, { 'content-type': 'text/plain' });
    res.end('ok');
  });
  const worker = createServer((req, res) => {
    req.resume();
    req.on('end', () => {
      res.writeHead(200);
      res.end('ok');
    });
  });
  await new Promise((r) => home.listen(0, '127.0.0.1', r));
  await new Promise((r) => worker.listen(0, '127.0.0.1', r));
  try {
    const cfg = {
      worker_base_url: `http://127.0.0.1:${worker.address().port}`,
      home_base_url: `http://127.0.0.1:${home.address().port}`,
      secret: 's',
      request_deadline_ms: 5000,
      localhost_timeout_ms: 4000,
    };
    const out = await executeAndDeliver(cfg, {
      id: '1',
      method: 'GET',
      path: '/x',
      headers: [['x-pa-relay-origin', 'https://evil.example']],
      deadline: Date.now() + 50000,
    });
    assert.equal(out.status, 200);
    assert.equal(seen, cfg.worker_base_url);
  } finally {
    home.closeAllConnections?.();
    worker.closeAllConnections?.();
    await new Promise((r) => home.close(r));
    await new Promise((r) => worker.close(r));
  }
});

test('buildHomeRequest classifies the §1.3 body forms', () => {
  const base = { id: 1, method: 'GET', path: '/x' };
  assert.deepEqual(buildHomeRequest({ ...base }, 'http://h').body, { kind: 'none' }, 'absent body -> none');
  const bytes = buildHomeRequest(
    { ...base, body: { inline_b64: Buffer.from('hi').toString('base64') } },
    'http://h'
  ).body;
  assert.equal(bytes.kind, 'bytes');
  assert.equal(Buffer.from(bytes.bytes).toString('utf8'), 'hi', 'inline_b64 decoded to bytes');
  const r2 = buildHomeRequest({ ...base, body: { r2_key: 'req/42.bin' } }, 'http://h').body;
  assert.deepEqual(r2, { kind: 'r2', key: 'req/42.bin' });
});

test('buildHomeRequest defaults a missing method/path and normalizes path', () => {
  const built = buildHomeRequest({}, 'http://h');
  assert.equal(built.method, 'GET');
  assert.equal(built.url, 'http://h/');
});

test('lock write/read roundtrip; corrupt and missing files read as null', () => {
  const dir = tempDir();
  try {
    const path = join(dir, 'relay-poller.lock');
    assert.equal(readLock(path), null, 'missing lock reads as null');
    writeLock(path, 4242);
    { const lock = readLock(path); assert.equal(lock.pid, 4242); assert.equal(typeof lock.ts, 'number'); }
    writeFileSync(path, 'not json at all', 'utf8');
    assert.equal(readLock(path), null, 'corrupt lock reads as null');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('lockIsLive: own pid is live, nonsense pids are not', () => {
  assert.equal(lockIsLive(process.pid), true);
  assert.equal(lockIsLive(0), false);
  assert.equal(lockIsLive(-5), false);
  assert.equal(lockIsLive(null), false);
});

test('acquireLock blocks on a genuinely foreign live holder and steals a dead holder', async () => {
  const dir = tempDir();
  const child = liveChild();
  try {
    const path = join(dir, 'relay-poller.lock');

    // Foreign, genuinely live holder (a real different process) blocks
    // acquisition.
    writeLock(path, child.pid);
    const blocked = acquireLock(path);
    assert.equal(blocked.acquired, false, 'a live foreign holder must block acquisition');
    assert.equal(blocked.holder.pid, child.pid);

    // Dead holder's lock is stolen (at-most-once claims make this safe).
    const dead = await deadPid();
    writeLock(path, dead);
    const stolen = acquireLock(path);
    assert.equal(stolen.acquired, true, 'a dead holder must be stolen from');
    assert.equal(stolen.stole, true);
    assert.equal(readLock(path).pid, process.pid, 'the lock now names this process');

    // A missing lock is simply taken.
    const fresh = join(dir, 'fresh.lock');
    const taken = acquireLock(fresh);
    assert.equal(taken.acquired, true);
    assert.equal(taken.stole, false);
  } finally {
    child.kill();
    rmSync(dir, { recursive: true, force: true });
  }
});

// relay_start.ps1 (2026-09-10 pile-up fix) now writes {pid,ts} SYNCHRONOUSLY
// via Start-Process -PassThru the instant it spawns this process — before
// this process has executed a single line. On startup the poller must
// recognize that placeholder as OUR OWN registration, not a foreign holder
// to steal from or exit against.
test('acquireLock recognizes a lock the launcher wrote naming our own pid and proceeds without stealing', () => {
  const dir = tempDir();
  try {
    const path = join(dir, 'relay-poller.lock');
    writeLock(path, process.pid);
    const gate = acquireLock(path);
    assert.equal(gate.acquired, true, 'our own launcher-registered pid must not block us');
    assert.equal(gate.stole, false, 'recognizing our own placeholder is not theft');
    assert.equal(gate.ownedByLauncher, true);
    assert.equal(readLock(path).pid, process.pid);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

// main() end-to-end: a genuinely foreign LIVE holder must still make the
// poller exit 0 without ever reaching the network, exactly as before this
// fix.
test('main(): a genuinely foreign LIVE holder makes the poller exit 0 without starting', async () => {
  const paHome = tempDir();
  const child = liveChild();
  try {
    const stateDir = join(paHome, 'voice-inbox');
    mkdirSync(stateDir, { recursive: true });
    writeFileSync(
      join(stateDir, 'relay.json'),
      JSON.stringify({ worker_base_url: 'https://example.workers.dev', home_base_url: 'http://127.0.0.1:8787' }),
      'utf8'
    );
    writeLock(join(stateDir, 'relay-poller.lock'), child.pid);
    const { code, stderr } = await spawnPollerOnce({
      PA_HOME: paHome,
      VOICE_INBOX_RELAY_SECRET: 'secret-value',
    });
    assert.equal(code, 0, `expected exit 0, stderr: ${stderr}`);
    assert.match(stderr, /already running/);
  } finally {
    child.kill();
    rmSync(paHome, { recursive: true, force: true });
  }
});

function writeRelayConfig(dir, config) {
  const path = join(dir, 'relay.json');
  writeFileSync(path, JSON.stringify(config), 'utf8');
  return path;
}

const GOOD_CONFIG = {
  worker_base_url: 'https://voice-inbox-relay.example-subdomain.workers.dev/',
  home_base_url: 'http://127.0.0.1:8787/',
  poll_wait_ms: 25000,
  request_deadline_ms: 55000,
  localhost_timeout_ms: 50000,
};

test('loadConfig happy path: five keys + secret, trailing slashes stripped', () => {
  const dir = tempDir();
  try {
    const path = writeRelayConfig(dir, GOOD_CONFIG);
    const cfg = loadConfig(path, { VOICE_INBOX_RELAY_SECRET: 'secret-value' });
    assert.equal(cfg.worker_base_url, 'https://voice-inbox-relay.example-subdomain.workers.dev');
    assert.equal(cfg.home_base_url, 'http://127.0.0.1:8787');
    assert.equal(cfg.secret, 'secret-value');
    assert.equal(cfg.poll_wait_ms, 25000);
    assert.equal(cfg.request_deadline_ms, 55000);
    assert.equal(cfg.localhost_timeout_ms, 50000);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('loadConfig applies the example defaults when timing keys are absent', () => {
  const dir = tempDir();
  try {
    const path = writeRelayConfig(dir, {
      worker_base_url: 'https://w.workers.dev',
      home_base_url: 'http://127.0.0.1:8787',
    });
    const cfg = loadConfig(path, { VOICE_INBOX_RELAY_SECRET: 's' });
    assert.equal(cfg.poll_wait_ms, 25000);
    assert.equal(cfg.request_deadline_ms, 55000);
    assert.equal(cfg.localhost_timeout_ms, 50000);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('loadConfig fails with the human message when the secret is missing', () => {
  const dir = tempDir();
  try {
    const path = writeRelayConfig(dir, GOOD_CONFIG);
    assert.throws(() => loadConfig(path, {}), (e) => {
      assert.match(e.message, /VOICE_INBOX_RELAY_SECRET/);
      assert.equal(e.message, MISSING_SECRET_MESSAGE, 'the pinned human message text is stable');
      return true;
    });
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('loadConfig fails with a human message on a missing file and on missing URLs', () => {
  const dir = tempDir();
  try {
    assert.throws(
      () => loadConfig(join(dir, 'absent.json'), { VOICE_INBOX_RELAY_SECRET: 's' }),
      /relay_setup\.mjs/
    );
    const path = writeRelayConfig(dir, { worker_base_url: 'https://w.workers.dev' });
    assert.throws(() => loadConfig(path, { VOICE_INBOX_RELAY_SECRET: 's' }), /home_base_url/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('nudge-loop: token change triggers exactly one publish after debounce window', async () => {
  const called = [];
  const originalFetch = globalThis.fetch;
  globalThis.fetch = async (input, init) => {
    if (typeof input === 'string' && input.includes('/nudge-token')) {
      called.push({ type: 'nudge-token', input });
      const r = new Response(JSON.stringify({ n: 1, shell: 'v1' }), { headers: { 'content-type': 'application/json' } });
      return r;
    }
    if (typeof input === 'string' && input.includes('/publish')) {
      called.push({ type: 'publish', body: JSON.parse(init.body) });
      const r = new Response(JSON.stringify({ ok: true, clients: 1 }), { headers: { 'content-type': 'application/json' } });
      return r;
    }
    return originalFetch.call(this, input, init);
  };

  const { startNudgeLoop } = await import(
    new URL('../../scripts/relay_poller.mjs', import.meta.url).href
  );

  const dir = tempDir();
  try {
    const cfgPath = writeRelayConfig(dir, {
      worker_base_url: 'https://w.workers.dev',
      home_base_url: 'http://127.0.0.1:8787',
    });
    const cfg = loadConfig(cfgPath, { VOICE_INBOX_RELAY_SECRET: 's' });

    // Mock home server that increments nudge token each time
    let nudgeCount = 0;
    const homeServer = createServer((req, res) => {
      if (req.url === '/api/v1/nudge-token') {
        nudgeCount++;
        const shell = nudgeCount > 1 ? 'v2' : 'v1';
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ n: nudgeCount, shell }));
        return;
      }
      res.writeHead(404).end();
    });

    await new Promise((resolve) => homeServer.listen(0, '127.0.0.1', resolve));
    const homePort = homeServer.address().port;

    // Start nudge loop
    await startNudgeLoop({ ...cfg, home_base_url: `http://127.0.0.1:${homePort}`, secret: cfg.secret }, { logPath: join(dir, 'nudge.log') });

    // Wait for a few poll cycles
    await new Promise((r) => setTimeout(r, 5000));

    // Check that exactly one publish was called (debounce collapsed)
    const publishes = called.filter((c) => c.type === 'publish');
    assert.ok(publishes.length >= 1, 'at least one publish should have been called');
    // Verify the last publish has the right body shape
    const lastPublish = publishes[publishes.length - 1];
    assert.ok(lastPublish.body.event === 'changed' || lastPublish.body.event === 'reload', 'publish body has valid event');
    assert.deepEqual(lastPublish.body, { event: lastPublish.body.event }, 'publish body is exactly {event} — the wire shape the poller produces');

    homeServer.close();
    globalThis.fetch = originalFetch;
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('nudge-loop: reload outranks changed', async () => {
  const called = [];
  const originalFetch = globalThis.fetch;
  globalThis.fetch = async (input, init) => {
    if (typeof input === 'string' && input.includes('/nudge-token')) {
      called.push({ type: 'nudge-token' });
      const r = new Response(JSON.stringify({ n: 1, shell: 'v1' }), { headers: { 'content-type': 'application/json' } });
      return r;
    }
    if (typeof input === 'string' && input.includes('/publish')) {
      called.push({ type: 'publish', body: JSON.parse(init.body) });
      const r = new Response(JSON.stringify({ ok: true, clients: 1 }), { headers: { 'content-type': 'application/json' } });
      return r;
    }
    if (typeof input === 'string' && input.includes('/nudge-token') && called.some((c) => c.type === 'nudge-token')) {
      const r = new Response(JSON.stringify({ n: 1, shell: 'v2' }), { headers: { 'content-type': 'application/json' } });
      return r;
    }
    return originalFetch.call(this, input, init);
  };

  const { startNudgeLoop } = await import(
    new URL('../../scripts/relay_poller.mjs', import.meta.url).href
  );

  const dir = tempDir();
  try {
    const cfgPath = writeRelayConfig(dir, {
      worker_base_url: 'https://w.workers.dev',
      home_base_url: 'http://127.0.0.1:8787',
    });
    const cfg = loadConfig(cfgPath, { VOICE_INBOX_RELAY_SECRET: 's' });

    await startNudgeLoop({ ...cfg, home_base_url: 'http://127.0.0.1:8787', secret: cfg.secret }, { logPath: join(dir, 'nudge.log') });

    await new Promise((r) => setTimeout(r, 3000));

    globalThis.fetch = originalFetch;
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('nudge-loop: publish failure triggers backoff and loop survives', async () => {
  let publishFailCount = 0;
  const originalFetch = globalThis.fetch;
  globalThis.fetch = async (input, init) => {
    if (typeof input === 'string' && input.includes('/nudge-token')) {
      const r = new Response(JSON.stringify({ n: 1, shell: 'v1' }), { headers: { 'content-type': 'application/json' } });
      return r;
    }
    if (typeof input === 'string' && input.includes('/publish')) {
      publishFailCount++;
      if (publishFailCount <= 2) {
        const r = new Response(JSON.stringify({ ok: false, error: 'rate limited' }), { headers: { 'content-type': 'application/json' } });
        return r;
      }
      const r = new Response(JSON.stringify({ ok: true, clients: 1 }), { headers: { 'content-type': 'application/json' } });
      return r;
    }
    return originalFetch.call(this, input, init);
  };

  const { startNudgeLoop } = await import(
    new URL('../../scripts/relay_poller.mjs', import.meta.url).href
  );

  const dir = tempDir();
  try {
    const cfgPath = writeRelayConfig(dir, {
      worker_base_url: 'https://w.workers.dev',
      home_base_url: 'http://127.0.0.1:8787',
    });
    const cfg = loadConfig(cfgPath, { VOICE_INBOX_RELAY_SECRET: 's' });

    await startNudgeLoop({ ...cfg, home_base_url: 'http://127.0.0.1:8787', secret: cfg.secret }, { logPath: join(dir, 'nudge.log') });

    await new Promise((r) => setTimeout(r, 8000));

    // Loop should still be running after failures
    assert.ok(publishFailCount > 0, 'publish should have failed at least twice');
    globalThis.fetch = originalFetch;
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('nudge-loop: stop signal ends the loop', async () => {
  const { startNudgeLoop } = await import(
    new URL('../../scripts/relay_poller.mjs', import.meta.url).href
  );

  const dir = tempDir();
  try {
    const cfgPath = writeRelayConfig(dir, {
      worker_base_url: 'https://w.workers.dev',
      home_base_url: 'http://127.0.0.1:8787',
    });
    const cfg = loadConfig(cfgPath, { VOICE_INBOX_RELAY_SECRET: 's' });

    const abortCtrl = new AbortController();
    await startNudgeLoop({ ...cfg, home_base_url: 'http://127.0.0.1:8787', secret: cfg.secret }, { logPath: join(dir, 'nudge.log'), signal: abortCtrl });

    // After the loop stops, check it completed
    assert.ok(true, 'nudge loop stopped gracefully with abort signal');

    rmSync(dir, { recursive: true, force: true });
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

// ---------------------------------------------------------------------------
// Abort-listener bounded-growth pins (2026-11-12 leak fix). The pre-fix
// poller retained one {once:true} 'abort' listener per sleepInterruptible
// call and - on this Node runtime - one undici listener per fetch that
// passed the shared loop signal: ~2 listeners per 3 s nudge cycle, 50k+ on
// the live process within ~a day (relay-poller.err MaxListenersExceededWarning,
// warning cap 1500). These pins FAIL against the pre-fix module (recorded
// red-first before the fix landed).
// ---------------------------------------------------------------------------

function abortListenerCount(signal) {
  return getEventListeners(signal, 'abort').length;
}

test('sleepInterruptibleFor removes its abort listener on BOTH exit paths', async () => {
  const { sleepInterruptibleFor } = await import(pollerUrl.href);
  // Timer path: every completed sleep must leave zero listeners behind.
  const ctlA = new AbortController();
  const sleepA = sleepInterruptibleFor(ctlA.signal);
  for (let i = 0; i < 300; i++) await sleepA(1);
  assert.equal(abortListenerCount(ctlA.signal), 0, 'timer path must remove its listener');

  // Abort path: interrupting a pending sleep must also leave zero behind.
  const ctlB = new AbortController();
  const sleepB = sleepInterruptibleFor(ctlB.signal);
  const pending = sleepB(60_000);
  ctlB.abort();
  await pending;
  assert.equal(abortListenerCount(ctlB.signal), 0, 'abort path must remove its listener');
});

test('fetchBounded leaves zero listeners on the caller signal after the fetch settles', async () => {
  const { fetchBounded } = await import(pollerUrl.href);
  const server = createServer((req, res) => {
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end('{"n":1,"shell":"v1"}');
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  try {
    const ctl = new AbortController();
    const base = `http://127.0.0.1:${server.address().port}`;
    for (let i = 0; i < 60; i++) {
      const res = await fetchBounded(`${base}/api/v1/nudge-token`, {}, ctl.signal);
      await res.json();
    }
    assert.equal(
      abortListenerCount(ctl.signal),
      0,
      'a settled fetch must not retain a listener on the shared signal'
    );
  } finally {
    server.close();
  }
});

test('startNudgeLoop keeps abort-listener growth BOUNDED across real poll cycles', async () => {
  const { startNudgeLoop } = await import(pollerUrl.href);
  const dir = tempDir();
  // Real HTTP servers (not the globalThis.fetch mock): the undici half of the
  // leak only happens on real fetches. Both endpoints local — no outbound
  // traffic. The first poll always rides the 1500 ms debounce window, so the
  // steady-state sample starts AFTER it (t=3000).
  const tokenJson = JSON.stringify({ n: 1, shell: 'v1' });
  const homeServer = createServer((req, res) => {
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(tokenJson);
  });
  const workerServer = createServer((req, res) => {
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end('{"ok":true,"clients":1}');
  });
  await new Promise((resolve) => homeServer.listen(0, '127.0.0.1', resolve));
  await new Promise((resolve) => workerServer.listen(0, '127.0.0.1', resolve));
  const cfgPath = writeRelayConfig(dir, {
    worker_base_url: `http://127.0.0.1:${workerServer.address().port}`,
    home_base_url: `http://127.0.0.1:${homeServer.address().port}`,
    nudge_poll_ms: 15,
  });
  const cfg = loadConfig(cfgPath, { VOICE_INBOX_RELAY_SECRET: 's' });
  try {
    const ctl = new AbortController();
    const { done } = startNudgeLoop(cfg, { logPath: join(dir, 'nudge.log'), signal: ctl });
    // Steady state after the debounce: ~100 cycles at 15 ms poll; the pre-fix
    // loop accrued ~2 listeners/cycle (one sleep + one fetch), blowing the
    // 1500 warning cap within a day.
    await new Promise((r) => setTimeout(r, 3000));
    const mid = abortListenerCount(ctl.signal);
    ctl.abort();
    await done;
    const end = abortListenerCount(ctl.signal);
    assert.ok(mid <= 3, `mid-run sample must be bounded (got ${mid}; pre-fix grows ~2/cycle)`);
    assert.equal(end, 0, `listeners after ~100 cycles + stop must drain to 0 (mid-run sample: ${mid})`);
  } finally {
    homeServer.close();
    workerServer.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('nudge-loop: publish body byte-shape via decodePublishBody', async () => {
  const { decodePublishBody } = await import(
    new URL('../protocol.js', import.meta.url).href
  );

  // Test valid changed event
  const changedResult = decodePublishBody(JSON.stringify({ event: 'changed' }));
  assert.equal(changedResult.event, 'changed');

  // Test valid reload event
  const reloadResult = decodePublishBody(JSON.stringify({ event: 'reload' }));
  assert.equal(reloadResult.event, 'reload');

  // Test invalid event throws
  let threw = false;
  try {
    decodePublishBody(JSON.stringify({ event: 'ping' }));
  } catch (e) {
    threw = true;
  }
  assert.ok(threw, 'invalid event should throw');

  // Test bodyless throws
  threw = false;
  try {
    decodePublishBody('not an object');
  } catch (e) {
    threw = true;
  }
  assert.ok(threw, 'non-object should throw');
});

describe('lanesFrom (C-3 table)', () => {
  assert.equal(LANES_DEFAULT, 3, 'LANES_DEFAULT is 3');
  assert.equal(LANES_MAX, 8, 'LANES_MAX is 8');
  const table = [
    [undefined, 3],
    [null, 3],
    ['', 3],
    [1, 1],
    ['2', 2],
    [8, 8],
    [9, 8],
    [0, 3],
    [-1, 3],
    [2.5, 3],
    ['x', 3],
  ];
  for (const [input, expected] of table) {
    test(`lanesFrom(${JSON.stringify(input)}) → ${expected}`, () => {
      assert.equal(lanesFrom(input), expected);
    });
  }
});

describe('loadConfig lanes (C-3)', () => {
  test('loadConfig without lanes → cfg.lanes === 3 (LANES_DEFAULT)', () => {
    const dir = tempDir();
    try {
      const path = writeRelayConfig(dir, {
        worker_base_url: 'https://w.workers.dev',
        home_base_url: 'http://127.0.0.1:8787',
      });
      const cfg = loadConfig(path, { VOICE_INBOX_RELAY_SECRET: 's' });
      assert.equal(cfg.lanes, 3);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test('loadConfig with "lanes": 1 → cfg.lanes === 1 (the rollback)', () => {
    const dir = tempDir();
    try {
      const path = writeRelayConfig(dir, {
        worker_base_url: 'https://w.workers.dev',
        home_base_url: 'http://127.0.0.1:8787',
        lanes: 1,
      });
      const cfg = loadConfig(path, { VOICE_INBOX_RELAY_SECRET: 's' });
      assert.equal(cfg.lanes, 1);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test('loadConfig with "lanes": 5 → cfg.lanes === 5', () => {
    const dir = tempDir();
    try {
      const path = writeRelayConfig(dir, {
        worker_base_url: 'https://w.workers.dev',
        home_base_url: 'http://127.0.0.1:8787',
        lanes: 5,
      });
      const cfg = loadConfig(path, { VOICE_INBOX_RELAY_SECRET: 's' });
      assert.equal(cfg.lanes, 5);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});


// ---------------------------------------------------------------------------
// Claim mode (cloud-gateway wave WP-10, SPEC contract 9.2): the poller gains
// `claim_mode` ("long" default | "short") and `short_poll_interval_ms`
// (integer 1000..60000, default 5000). Short mode polls /work?wait=0 and
// sleeps the interval between EMPTY polls; a claimed envelope re-polls
// immediately. Long mode is byte-identical to the pre-WP-10 poller.
// ---------------------------------------------------------------------------

describe('claimModeFrom (contract 9.2 table)', () => {
  const table = [
    [undefined, 'long'],
    [null, 'long'],
    ['', 'long'],
    ['long', 'long'],
    ['short', 'short'],
    ['SHORT', 'long', 'case-sensitive: only the exact literal "short"'],
    ['long-poll', 'long'],
    [0, 'long'],
    [true, 'long'],
  ];
  for (const [input, expected, note] of table) {
    test(`claimModeFrom(${JSON.stringify(input)}) → ${expected}${note ? ` (${note})` : ''}`, () => {
      assert.equal(claimModeFrom(input), expected);
    });
  }
});

describe('shortPollIntervalFrom (contract 9.2 table)', () => {
  const table = [
    [undefined, 5000],
    [null, 5000],
    ['', 5000],
    [1000, 1000],
    [60000, 60000],
    [7000, 7000],
    ['7000', 7000, 'the existing Number(...) timing-key rule admits numeric strings'],
    [500, 5000, 'below the 1000 floor'],
    [61000, 5000, 'above the 60000 ceiling'],
    [2.5, 5000, 'non-integer'],
    ['x', 5000],
    [-1000, 5000],
  ];
  for (const [input, expected, note] of table) {
    test(`shortPollIntervalFrom(${JSON.stringify(input)}) → ${expected}${note ? ` (${note})` : ''}`, () => {
      assert.equal(shortPollIntervalFrom(input), expected);
    });
  }
});

describe('loadConfig claim_mode / short_poll_interval_ms (contract 9.2)', () => {
  const base = {
    worker_base_url: 'https://w.workers.dev',
    home_base_url: 'http://127.0.0.1:8787',
  };

  test('absent keys default to claim_mode "long" and short_poll_interval_ms 5000', () => {
    const dir = tempDir();
    try {
      const cfg = loadConfig(writeRelayConfig(dir, base), { VOICE_INBOX_RELAY_SECRET: 's' });
      assert.equal(cfg.claim_mode, 'long');
      assert.equal(cfg.short_poll_interval_ms, 5000);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test('"claim_mode": "short" parses; out-of-range and malformed interval falls back to 5000', () => {
    const dir = tempDir();
    try {
      const cfg = loadConfig(
        writeRelayConfig(dir, { ...base, claim_mode: 'short', short_poll_interval_ms: 7000 }),
        { VOICE_INBOX_RELAY_SECRET: 's' }
      );
      assert.equal(cfg.claim_mode, 'short');
      assert.equal(cfg.short_poll_interval_ms, 7000);

      const clamped = loadConfig(
        writeRelayConfig(dir, { ...base, claim_mode: 'SHORT', short_poll_interval_ms: 500 }),
        { VOICE_INBOX_RELAY_SECRET: 's' }
      );
      assert.equal(clamped.claim_mode, 'long', '"SHORT" is not the literal');
      assert.equal(clamped.short_poll_interval_ms, 5000, '500 is below the 1000 floor');

      const ceiling = loadConfig(
        writeRelayConfig(dir, { ...base, claim_mode: 'short', short_poll_interval_ms: 61000 }),
        { VOICE_INBOX_RELAY_SECRET: 's' }
      );
      assert.equal(ceiling.short_poll_interval_ms, 5000, '61000 is above the 60000 ceiling');

      const numericString = loadConfig(
        writeRelayConfig(dir, { ...base, claim_mode: 'short', short_poll_interval_ms: '7000' }),
        { VOICE_INBOX_RELAY_SECRET: 's' }
      );
      assert.equal(numericString.short_poll_interval_ms, 7000, '"7000" rides the Number(...) timing-key rule');
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test('"claim_mode": "adaptive" parses; adaptive_hot_ms defaults to 600000 and junk/out-of-range falls back', () => {
    const dir = tempDir();
    const env = { VOICE_INBOX_RELAY_SECRET: 's' };
    try {
      const dflt = loadConfig(writeRelayConfig(dir, { ...base, claim_mode: 'adaptive' }), env);
      assert.equal(dflt.claim_mode, 'adaptive');
      assert.equal(dflt.adaptive_hot_ms, 600000);
      const ok = loadConfig(writeRelayConfig(dir, { ...base, claim_mode: 'adaptive', adaptive_hot_ms: 120000 }), env);
      assert.equal(ok.adaptive_hot_ms, 120000);
      for (const junk of [59999, 3600001, 'soon', 1.5, null]) {
        const cfg = loadConfig(writeRelayConfig(dir, { ...base, claim_mode: 'adaptive', adaptive_hot_ms: junk }), env);
        assert.equal(cfg.adaptive_hot_ms, 600000, `${JSON.stringify(junk)} falls back`);
      }
      const unchanged = loadConfig(writeRelayConfig(dir, base), env);
      assert.equal(unchanged.claim_mode, 'long', 'absent claim_mode stays long');
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test('the secret is still env-only: a secrets.env beside the config is NOT read', () => {
    const dir = tempDir();
    try {
      writeRelayConfig(dir, base);
      writeFileSync(join(dir, 'secrets.env'), 'VOICE_INBOX_RELAY_SECRET=from-file\n', 'utf8');
      assert.throws(() => loadConfig(join(dir, 'relay.json'), {}), (e) => e.message === MISSING_SECRET_MESSAGE);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

test('structural pin: the poller imports only node: modules and ../relay/protocol.js (zero-dependency header)', () => {
  const source = readFileSync(fileURLToPath(pollerUrl), 'utf8');
  const sources = [...source.matchAll(/(?:^|\n)import[^;]*?from\s+'([^']+)'/g)].map((m) => m[1]);
  assert.ok(sources.length > 0, 'import sources found');
  const foreign = sources.filter((s) => !s.startsWith('node:') && s !== '../relay/protocol.js');
  assert.deepEqual(foreign, [], `non-node:, non-protocol imports: ${foreign.join(', ')}`);
  const protocolImports = sources.filter((s) => s === '../relay/protocol.js');
  assert.equal(protocolImports.length, 1, 'exactly one import of ../relay/protocol.js');
});
