/**
 * RS2 (build): Conditional GET E2E tests (C1-C8).
 *
 * Boots the REAL compiled server on a free port with a temp PA_HOME and
 * drives the conditional-GET cases over real HTTP. C1-C7 run against one
 * server (conditional_get defaults to true); C8 boots a second server with
 * `conditional_get: false`. The relay leg (C7) uses an in-test HTTP worker
 * that records POST /resp bodies, driven by executeAndDeliver.
 *
 * Tests touch no live state: temp PA_HOME, free port (never 8787), server
 * killed in finally.
 */

import { describe, it, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { createServer as createNetServer, createServer as createHttpServer } from 'node:http';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { weakEtag } from '../conditional-get.js';

const PKG_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..', '..');
const TOPIC_KEY = '-1001234567890_1040';
const ETAG_RE = /^W\/"[0-9a-f]{32}"$/;

function freePort(): Promise<number> {
  return new Promise((res, rej) => {
    const probe = createNetServer();
    probe.listen(0, '127.0.0.1', () => {
      const addr = probe.address();
      const port = typeof addr === 'object' && addr !== null ? addr.port : 0;
      probe.close(() => res(port));
    });
    probe.on('error', rej);
  });
}

async function waitForHealth(base: string, timeoutMs = 15_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    try {
      const res = await fetch(`${base}/api/v1/health`);
      if (res.status === 200) {
        const body = await res.json() as { ok?: unknown; service?: unknown };
        if (body.ok === true && body.service === 'voice-inbox') return;
      }
    } catch {
      // not listening yet
    }
    await new Promise((r) => setTimeout(r, 250));
  }
  throw new Error('server never became healthy on /api/v1/health');
}

interface ServerHandle {
  base: string;
  token: string;
  auth: Record<string, string>;
  paHome: string;
  stop: () => Promise<void>;
}

async function bootServer(conditionalGet?: boolean): Promise<ServerHandle> {
  const dir = mkdtempSync(join(tmpdir(), 'vi-conditional-get-'));
  const paHome = join(dir, 'pa-home');
  const viDir = join(paHome, 'voice-inbox');
  mkdirSync(viDir, { recursive: true });

  let configYaml = `voice_inbox:\n  inbox_topic: "${TOPIC_KEY}"\n`;
  if (conditionalGet === false) {
    configYaml += '  conditional_get: false\n';
  }
  writeFileSync(join(paHome, 'config.yaml'), configYaml, 'utf8');
  writeFileSync(
    join(paHome, 'telegram-topic-names.json'),
    JSON.stringify({
      '-1001234567890': {
        0: { name: 'General', description: '' },
        1040: { name: 'Inbox', description: '' },
      },
    }),
    'utf8'
  );

  const port = await freePort();
  const serverJs = fileURLToPath(new URL('../server.js', import.meta.url));
  const mintJs = join(PKG_ROOT, 'scripts', 'mint_pairing.mjs');

  const server = spawn(process.execPath, [serverJs], {
    cwd: PKG_ROOT,
    env: {
      ...process.env,
      PA_HOME: paHome,
      VOICE_INBOX_PORT: String(port),
      PA_VOICE_INBOX_ENGINE: '0',
      VOICE_INBOX_JWT_SECRET: 'test-jwt-rs2',
    },
    stdio: ['ignore', 'pipe', 'pipe'],
    windowsHide: true,
  });

  let serverErr = '';
  server.stdout.on('data', () => {}); // discard
  server.stderr.on('data', (c) => { serverErr += c.toString(); });

  const serverExit = new Promise<void>((resolveP) => {
    server.on('exit', () => resolveP());
  });
  let stopped = false;
  const stop = async (): Promise<void> => {
    if (stopped) return;
    stopped = true;
    server.kill();
    await Promise.race([serverExit, new Promise((r) => setTimeout(r, 5_000))]);
  };

  try {
    await waitForHealth(`http://127.0.0.1:${port}`);

    // Mint a pairing code with the real dev script.
    const mintResult = await new Promise<{ code: string }>((resolveP, reject) => {
      const child = spawn(process.execPath, [mintJs, '--user-id', '424242', '--chat-id', TOPIC_KEY.split('_')[0]], {
        cwd: PKG_ROOT,
        env: { ...process.env, PA_HOME: paHome, VOICE_INBOX_JWT_SECRET: 'test-jwt-rs2' },
        stdio: ['ignore', 'pipe', 'pipe'],
        windowsHide: true,
      });
      let stdout = '';
      let stderr = '';
      child.stdout.on('data', (c) => { stdout += c.toString(); });
      child.stderr.on('data', (c) => { stderr += c.toString(); });
      child.on('exit', (code) => {
        if (code !== 0) {
          reject(new Error(`mint_pairing exited ${code}: ${stderr.slice(-300)}`));
        } else {
          const match = /PAIRING CODE: ([A-Z0-9]{8})/.exec(stdout);
          if (!match) reject(new Error(`could not parse code: ${stdout.slice(-200)}`));
          else resolveP({ code: match[1] });
        }
      });
      child.on('error', reject);
    });

    // Exchange the code for a session token.
    const exchangeRes = await fetch(`http://127.0.0.1:${port}/api/v1/pair/exchange`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ code: mintResult.code }),
    });
    if (exchangeRes.status !== 200) {
      throw new Error(`exchange returned ${exchangeRes.status}: ${await exchangeRes.text()}`);
    }
    const exchange = await exchangeRes.json() as { ok?: boolean; session_token?: string; tenant_id?: string };
    if (exchange.ok !== true || !exchange.session_token || exchange.tenant_id !== 't-424242') {
      throw new Error(`unexpected exchange body: ${JSON.stringify(exchange)}`);
    }

    return {
      base: `http://127.0.0.1:${port}`,
      token: exchange.session_token,
      auth: { authorization: `Bearer ${exchange.session_token}` },
      paHome,
      stop,
    };
  } catch (e) {
    await stop();
    rmSync(dir, { recursive: true, force: true });
    throw e;
  }
}

async function createTask(base: string, auth: Record<string, string>, text: string): Promise<string> {
  const res = await fetch(`${base}/api/v1/tasks`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', ...auth },
    body: JSON.stringify({ text }),
  });
  assert.equal(res.status, 200);
  const body = await res.json() as { ok?: boolean; task_id?: string; state?: string };
  assert.equal(body.ok, true);
  assert.equal(body.state, 'received');
  assert.match(body.task_id || '', /^vi-[0-9a-f]{12}$/);
  return body.task_id!;
}

async function getRecent(base: string, auth: Record<string, string>, etag?: string): Promise<Response> {
  const headers: Record<string, string> = { ...auth };
  if (etag) headers['if-none-match'] = etag;
  return fetch(`${base}/api/v1/conversations?view=recent`, { method: 'GET', headers });
}

async function getConversation(
  base: string,
  auth: Record<string, string>,
  id: string,
  etag?: string
): Promise<Response> {
  const headers: Record<string, string> = { ...auth };
  if (etag) headers['if-none-match'] = etag;
  return fetch(`${base}/api/v1/conversations/${id}`, { method: 'GET', headers });
}

// --- C7 test worker: records POST /resp?id= bodies, answers 200 {"ok":true} ---

interface TestWorker {
  url: string;
  receivedBodies: string[];
  close: () => Promise<void>;
}

function startTestWorker(): Promise<TestWorker> {
  return new Promise((resolveP, reject) => {
    const receivedBodies: string[] = [];
    const server = createHttpServer((req, res) => {
      if (req.method === 'POST' && req.url?.startsWith('/resp')) {
        let body = '';
        req.on('data', (chunk) => { body += chunk.toString(); });
        req.on('end', () => {
          receivedBodies.push(body);
          res.writeHead(200, { 'content-type': 'application/json' });
          res.end(JSON.stringify({ ok: true }));
        });
      } else {
        res.writeHead(404);
        res.end();
      }
    });
    server.listen(0, '127.0.0.1', () => {
      const addr = server.address();
      const port = typeof addr === 'object' && addr !== null ? addr.port : 0;
      resolveP({
        url: `http://127.0.0.1:${port}`,
        receivedBodies,
        close: () => new Promise<void>((r) => { receivedBodies.length = 0; server.close(() => r()); }),
      });
    });
    server.on('error', reject);
  });
}

// ============================================================================
// Test cases
// ============================================================================

describe('conditional-get E2E', () => {
  // C1's ETag, shared with the C8 rollback case (spec: C8 re-uses C1's tag).
  let c1TagShared = '';

  describe('C1-C7: conditional_get defaults true', () => {
    let server: ServerHandle;
    let worker: TestWorker;

    // shared state across sequential cases
    let task1Id: string;
    let c1Tag: string;
    let c5OldTag: string;

    before(async () => {
      server = await bootServer();
      worker = await startTestWorker();
    });

    after(async () => {
      await worker.close();
      await server.stop();
    });

    it('C1: two POST /tasks then GET /conversations?view=recent → 200, etag, 2 conversations', async () => {
      task1Id = await createTask(server.base, server.auth, 'RS2 C1 first task');
      await createTask(server.base, server.auth, 'RS2 C1 second task');

      const res = await getRecent(server.base, server.auth);
      assert.equal(res.status, 200);

      const etag = res.headers.get('etag');
      assert.ok(etag !== null, 'etag header present');
      assert.match(etag ?? '', ETAG_RE, 'etag matches weak-etag shape');
      assert.match(weakEtag('x'), ETAG_RE); // sanity: weakEtag imported and callable
      c1Tag = etag!;
      c1TagShared = etag!;

      const body = await res.json() as { ok?: boolean; conversations?: unknown[]; total?: number };
      assert.equal(body.ok, true);
      assert.equal(body.conversations?.length, 2);
      assert.equal(body.total, 2);
      c5OldTag = c1Tag;
    });

    it('C2: same GET with If-None-Match: <etag> → 304, empty body, same etag', async () => {
      const res = await getRecent(server.base, server.auth, c1Tag);
      assert.equal(res.status, 304);
      const text = await res.text();
      assert.equal(text, '');
      const etag = res.headers.get('etag');
      assert.equal(etag, c1Tag, 'etag header unchanged on 304');
    });

    it('C3: If-None-Match with strong form (tag minus W/) → 304', async () => {
      const strong = c1Tag.replace(/^W\//, '');
      const res = await getRecent(server.base, server.auth, strong);
      assert.equal(res.status, 304);
    });

    it('C4: GET /conversations/<task_id> → 200 with etag; repeat conditionally → 304', async () => {
      const res1 = await getConversation(server.base, server.auth, task1Id);
      assert.equal(res1.status, 200);
      const etag = res1.headers.get('etag');
      assert.ok(etag !== null, 'etag header present on conversation detail');
      assert.match(etag ?? '', ETAG_RE);

      const res2 = await getConversation(server.base, server.auth, task1Id, etag!);
      assert.equal(res2.status, 304);
      assert.equal(await res2.text(), '');
      assert.equal(res2.headers.get('etag'), etag);
    });

    it('C5: third POST /task; GET Recent with OLD tag → 200, new etag ≠ old, 3 conversations', async () => {
      await createTask(server.base, server.auth, 'RS2 C5 third task');

      const res = await getRecent(server.base, server.auth, c5OldTag);
      assert.equal(res.status, 200);
      const newTag = res.headers.get('etag');
      assert.match(newTag ?? '', ETAG_RE);
      assert.notEqual(newTag, c5OldTag, 'etag changed after new task');

      const body = await res.json() as { ok?: boolean; conversations?: unknown[]; total?: number };
      assert.equal(body.ok, true);
      assert.equal(body.conversations?.length, 3);
      assert.equal(body.total, 3);
    });

    it('C6: POST /api/v1/tasks carrying If-None-Match → 200 (never 304)', async () => {
      const res = await fetch(`${server.base}/api/v1/tasks`, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          ...server.auth,
          'if-none-match': c1Tag,
        },
        body: JSON.stringify({ text: 'RS2 C6 task with If-None-Match' }),
      });
      assert.equal(res.status, 200);
      assert.equal(res.headers.get('etag'), null, 'POST carries no etag (conditional GET is GET-only)');
      const body = await res.json() as { ok?: boolean; state?: string; task_id?: string };
      assert.equal(body.ok, true);
      assert.equal(body.state, 'received');
      assert.match(body.task_id || '', /^vi-[0-9a-f]{12}$/);
    });

    it('C7: relay leg — executeAndDeliver with/without If-None-Match', async () => {
      // Get a current tag by doing a fresh GET.
      const res = await getRecent(server.base, server.auth);
      assert.equal(res.status, 200);
      const currentTag = res.headers.get('etag');
      assert.match(currentTag ?? '', ETAG_RE);

      // Dynamic import of relay protocol + poller.
      const protocolPath = pathToFileURL(join(PKG_ROOT, 'relay', 'protocol.js')).href;
      const { decodeResponseEnvelope } = await import(protocolPath) as {
        decodeResponseEnvelope: (text: string) => {
          status: number;
          headers: Array<[string, string]>;
          body?: { inline_b64?: string };
        };
      };
      const relayPath = pathToFileURL(join(PKG_ROOT, 'scripts', 'relay_poller.mjs')).href;
      const { executeAndDeliver } = await import(relayPath) as {
        executeAndDeliver: (
          cfg: {
            worker_base_url: string;
            home_base_url: string;
            secret: string;
            request_deadline_ms: number;
            localhost_timeout_ms: number;
          },
          envelope: {
            id: number;
            method: string;
            path: string;
            headers: Array<[string, string]>;
            deadline: number;
            claimed?: boolean;
          }
        ) => Promise<{ status: number; bytes: number; deliverStatus: number }>;
      };

      const cfg = {
        worker_base_url: worker.url,
        home_base_url: server.base,
        secret: 's',
        request_deadline_ms: 5_000,
        localhost_timeout_ms: 5_000,
      };

      // --- Part 1: with if-none-match → 304 ---
      const beforeCount = worker.receivedBodies.length;
      const result1 = await executeAndDeliver(cfg, {
        id: 7,
        method: 'GET',
        path: '/api/v1/conversations?view=recent',
        headers: [
          ['authorization', server.auth.authorization],
          ['if-none-match', currentTag!],
        ],
        deadline: Date.now() + 55_000,
        claimed: true,
      });
      assert.equal(result1.status, 304);
      assert.equal(result1.bytes, 0);
      assert.equal(result1.deliverStatus, 200);

      assert.equal(worker.receivedBodies.length, beforeCount + 1);
      const recorded1 = worker.receivedBodies[worker.receivedBodies.length - 1];
      const decoded1 = decodeResponseEnvelope(recorded1);
      assert.equal(decoded1.status, 304);
      assert.equal('body' in decoded1, false, 'no body key on 304 envelope');
      const etagHeader = decoded1.headers.find(([name]) => name === 'etag');
      assert.ok(etagHeader, 'etag header in response envelope');
      assert.equal(etagHeader![1], currentTag);

      // --- Part 2: without if-none-match → 200, bytes > 0 ---
      const result2 = await executeAndDeliver(cfg, {
        id: 8,
        method: 'GET',
        path: '/api/v1/conversations?view=recent',
        headers: [
          ['authorization', server.auth.authorization],
        ],
        deadline: Date.now() + 55_000,
        claimed: true,
      });
      assert.equal(result2.status, 200);
      assert.ok(result2.bytes > 0);
      assert.equal(result2.deliverStatus, 200);

      assert.equal(worker.receivedBodies.length, beforeCount + 2);
      const recorded2 = worker.receivedBodies[worker.receivedBodies.length - 1];
      const decoded2 = decodeResponseEnvelope(recorded2);
      assert.equal(decoded2.status, 200);
      assert.ok(decoded2.body?.inline_b64, 'envelope carries inline_b64');
      const etagHeader2 = decoded2.headers.find(([name]) => name === 'etag');
      assert.ok(etagHeader2, 'etag header in 200 response envelope');
      assert.match(etagHeader2![1], ETAG_RE);
    });
  });

  describe('C8: rollback with conditional_get: false', () => {
    let server: ServerHandle;

    before(async () => {
      server = await bootServer(false);
    });

    after(async () => {
      await server.stop();
    });

    it('C8: no etag header; If-None-Match → 200 with full body', async () => {
      await createTask(server.base, server.auth, 'RS2 C8 first task');
      await createTask(server.base, server.auth, 'RS2 C8 second task');

      const res1 = await getRecent(server.base, server.auth);
      assert.equal(res1.status, 200);
      assert.equal(res1.headers.get('etag'), null, 'no etag when conditional_get is false');
      const body1Text = await res1.text();

      // Send If-None-Match with C1's tag — should be ignored, get 200 + full body.
      assert.ok(c1TagShared !== '', 'C1 tag captured');
      const res2 = await getRecent(server.base, server.auth, c1TagShared);
      assert.equal(res2.status, 200);
      assert.equal(res2.headers.get('etag'), null);
      const body2Text = await res2.text();
      assert.equal(body2Text, body1Text, 'full body returned, not 304');
    });
  });
});
