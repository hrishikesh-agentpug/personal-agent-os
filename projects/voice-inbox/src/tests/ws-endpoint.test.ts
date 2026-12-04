/**
 * WS endpoint tests (vi-6b1014ea197b; ws-push wave): real server boot on
 * ephemeral port under PA_HOME=<tmp> with a minted JWT session. Cases
 * (a)–(f) per SPEC §2 WP-A point 3 / §0 wire contract.
 *
 * Every case boots a FRESH server (outer beforeEach) — the shell-nudge
 * rate limiter is per-process, so tests that assert reload replay need a
 * clean session map. Case (e) proves the by-design unauthenticated
 * `/api/v1/nudge-token` (no Authorization header) and that `n` moves when
 * the ledger does. Case (f) proves the stale-shell replay: exactly one
 * `reload` for a stale declaration, none for a current one.
 */

import { describe, it, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, rmSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { spawn, type ChildProcess } from 'node:child_process';
import { createServer } from 'node:net';
import { once } from 'node:events';
import WebSocket from 'ws';

import { signJwt } from '../jwt.js';
import { openLedger } from '../ledger.js';
import { upsertTenant } from '../ledger.js';

const JWT_SECRET = 'vi-ws-endpoint-test-secret';
const SHELL_CACHE_PATTERN = /SHELL_CACHE\s*=\s*'voice-inbox-shell-(v\d+)'/;

function mintJwt(sub: string, ttlHours = 168): string {
  const claims = { iss: 'voice-inbox', sub, iat: Math.floor(Date.now() / 1000), exp: Math.floor(Date.now() / 1000) + ttlHours * 3600 };
  return signJwt(claims, JWT_SECRET);
}

function getFreePort(): Promise<number> {
  return new Promise((resolve) => {
    const s = createServer();
    s.listen(0, '127.0.0.1', () => {
      const addr = s.address();
      const p = typeof addr === 'object' && addr !== null ? addr.port : 0;
      s.close(() => resolve(p));
    });
  });
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/** Poll `probe` until it returns truthy or the deadline passes. */
async function waitFor<T>(probe: () => T | undefined | false, timeoutMs: number, stepMs = 25): Promise<T | undefined> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const hit = probe();
    if (hit) return hit;
    await sleep(stepMs);
  }
  return undefined;
}

/** Read the shell version the running server will see (public/sw.js SHELL_CACHE). */
function currentShellFromDisk(): string {
  const swPath = fileURLToPath(new URL('../../public/sw.js', import.meta.url));
  const match = readFileSync(swPath, 'utf8').match(SHELL_CACHE_PATTERN);
  assert.ok(match, 'public/sw.js must carry a parseable SHELL_CACHE for the shell-nudge tests');
  return match[1];
}

function parseFrame(raw: string): { event?: string } {
  try {
    return JSON.parse(raw) as { event?: string };
  } catch {
    return {};
  }
}

describe('WS endpoint (real server)', () => {
  let serverProc: ChildProcess | undefined;
  let port: number;
  let token: string;
  let wsDir: string;

  beforeEach(async () => {
    wsDir = mkdtempSync(join(tmpdir(), 'voice-inbox-ws-endpoint-'));
    const voiceDir = join(wsDir, 'voice-inbox');
    mkdirSync(voiceDir, { recursive: true });
    const db = openLedger(join(voiceDir, 'ledger.sqlite'));
    const tenant = upsertTenant(db, { telegramUserId: 1, telegramChatId: -1001, displayName: 'Test' });
    token = mintJwt(tenant.tenant_id, 168);
    db.close();

    port = await getFreePort();

    const env = {
      ...process.env,
      PA_HOME: wsDir,
      VOICE_INBOX_PORT: String(port),
      VOICE_INBOX_INBOX_TOPIC: '-1001234567890_1',
      VOICE_INBOX_JWT_SECRET: JWT_SECRET,
    };

    serverProc = spawn(process.execPath, ['dist/server.js'], {
      cwd: '.',
      env,
      stdio: ['ignore', 'pipe', 'pipe'],
    });

    // Wait for server to be ready
    await new Promise<void>((resolve, reject) => {
      const timeout = setTimeout(() => reject(new Error('server start timeout')), 10000);
      serverProc!.stdout?.on('data', (data) => {
        if (String(data).includes('voice-inbox: listening on')) {
          clearTimeout(timeout);
          resolve();
        }
      });
      serverProc!.stderr?.on('data', (data) => {
        console.error('SERVER STDERR:', String(data));
      });
      serverProc!.on('error', (err) => {
        clearTimeout(timeout);
        reject(err);
      });
      serverProc!.on('exit', (code) => {
        clearTimeout(timeout);
        if (code !== 0) reject(new Error(`server exited with code ${code}`));
      });
    });
  });

  afterEach(async () => {
    if (serverProc) {
      serverProc.kill('SIGINT');
      await new Promise<void>((resolve) => {
        serverProc!.on('exit', () => resolve());
        setTimeout(() => resolve(), 2000);
      });
      serverProc = undefined;
    }
    if (wsDir) {
      rmSync(wsDir, { recursive: true, force: true });
    }
  });

  /** Open a WS and collect every frame it receives, attached before 'open' resolves. */
  function connectAndCollect(path: string): { ws: WebSocket; frames: string[] } {
    const frames: string[] = [];
    const ws = new WebSocket(`ws://127.0.0.1:${port}${path}`);
    ws.on('message', (m) => frames.push(String(m)));
    return { ws, frames };
  }

  async function postTask(text: string): Promise<{ status: number; body: string }> {
    const http = await import('node:http');
    return new Promise((resolve, reject) => {
      const req = http.request({
        hostname: '127.0.0.1',
        port,
        path: '/api/v1/tasks',
        method: 'POST',
        headers: {
          'authorization': `Bearer ${token}`,
          'content-type': 'application/json',
        },
      }, (res) => {
        let data = '';
        res.on('data', (chunk) => { data += chunk; });
        res.on('end', () => resolve({ status: res.statusCode ?? 0, body: data }));
      });
      req.on('error', reject);
      req.end(JSON.stringify({ text }));
    });
  }

  /** Unauthenticated by design: the loopback nudge-token endpoint answers without Authorization. */
  async function getNudgeToken(withAuth = false): Promise<{ status: number; body: any }> {
    const http = await import('node:http');
    return new Promise((resolve, reject) => {
      const headers: Record<string, string> = {};
      if (withAuth) headers['authorization'] = `Bearer ${token}`;
      const req = http.request({
        hostname: '127.0.0.1',
        port,
        path: '/api/v1/nudge-token',
        method: 'GET',
        headers,
      }, (res) => {
        let data = '';
        res.on('data', (chunk) => { data += chunk; });
        res.on('end', () => {
          let body: any = null;
          try { body = JSON.parse(data); } catch { /* keep null */ }
          resolve({ status: res.statusCode ?? 0, body });
        });
      });
      req.on('error', reject);
      req.end();
    });
  }

  it('case (a): connect ws://…/api/v1/ws?token=<jwt>&shell=vNN → socket opens', async () => {
    const { ws } = connectAndCollect(`/api/v1/ws?token=${token}&shell=vNN`);
    await once(ws, 'open');
    ws.close();
  });

  it('case (b): POST a task → a {"event":"changed"} frame arrives ≤5 s', async () => {
    const { ws, frames } = connectAndCollect(`/api/v1/ws?token=${token}`);
    await once(ws, 'open');
    const post = await postTask('wp-a ws-endpoint probe');
    assert.ok(post.status >= 200 && post.status < 300, `POST /api/v1/tasks must succeed, got ${post.status}: ${post.body}`);
    const changed = await waitFor(
      () => frames.find((f) => parseFrame(f).event === 'changed'),
      5000,
    );
    ws.close();
    assert.ok(changed, `expected a changed frame within 5 s; got frames: ${JSON.stringify(frames)}`);
  });

  it('case (c): bad token → connection fails with 401 semantics (socket closes, no frames)', async () => {
    const { ws, frames } = connectAndCollect('/api/v1/ws?token=badtoken&shell=v1');
    const outcome = await new Promise<string>((resolve) => {
      let settled = false;
      const done = (v: string) => { if (!settled) { settled = true; resolve(v); } };
      ws.on('unexpected-response', (_req, res) => done(`status:${res.statusCode}`));
      ws.on('error', () => done('error'));
      ws.on('close', () => done('close'));
      ws.on('open', () => done('open'));
      setTimeout(() => done('timeout'), 5000);
    });
    await sleep(250); // let any trailing frames land before the assertion
    ws.close();
    assert.deepEqual(frames, [], 'no frames may arrive on a rejected upgrade');
    assert.notEqual(outcome, 'open', 'rejected upgrade must never open');
    assert.notEqual(outcome, 'timeout', 'rejected upgrade must settle promptly');
    if (outcome.startsWith('status:')) {
      assert.equal(outcome, 'status:401', 'bad token must be rejected with 401, not another status');
    }
  });

  it('case (d): non-/api/v1/ws upgrade path → destroyed', async () => {
    const { ws, frames } = connectAndCollect(`/api/v1/not-ws?token=${token}`);
    const outcome = await new Promise<string>((resolve) => {
      let settled = false;
      const done = (v: string) => { if (!settled) { settled = true; resolve(v); } };
      ws.on('unexpected-response', (_req, res) => done(`status:${res.statusCode}`));
      ws.on('error', () => done('error'));
      ws.on('close', () => done('close'));
      ws.on('open', () => done('open'));
      setTimeout(() => done('timeout'), 5000);
    });
    await sleep(250);
    ws.close();
    assert.deepEqual(frames, [], 'no frames may arrive on a destroyed upgrade');
    assert.notEqual(outcome, 'open', 'non-/api/v1/ws upgrade must never open');
    assert.notEqual(outcome, 'timeout', 'destroyed upgrade must settle promptly');
  });

  it('case (e): GET /api/v1/nudge-token returns {ok:true,n,shell}; n increases after a broadcast', async () => {
    const t0 = await getNudgeToken(false); // no Authorization header — unauthenticated by design
    assert.equal(t0.status, 200);
    assert.equal(t0.body?.ok, true);
    assert.equal(typeof t0.body?.n, 'number');
    assert.ok('shell' in (t0.body ?? {}), 'response carries the shell field');

    const post = await postTask('wp-a nudge-token probe');
    assert.ok(post.status >= 200 && post.status < 300, `POST /api/v1/tasks must succeed, got ${post.status}: ${post.body}`);

    // The change watcher polls PRAGMA data_version at 1 s; give it room.
    const deadline = Date.now() + 6000;
    let n1: number | undefined;
    while (Date.now() < deadline) {
      const t = await getNudgeToken(false);
      if (typeof t.body?.n === 'number' && t.body.n > t0.body.n) { n1 = t.body.n; break; }
      await sleep(250);
    }
    assert.ok(n1 !== undefined, `nudgeSeq must increase after a ledger write (was ${t0.body?.n})`);
  });

  it('case (f): stale ?shell= → exactly one reload frame; second connect with current shell → none', async () => {
    const current = currentShellFromDisk();
    assert.notEqual(current, 'v0', 'test assumes the on-disk shell is newer than v0');

    // Stale declaration → exactly one reload frame on connect.
    const stale = connectAndCollect(`/api/v1/ws?token=${token}&shell=v0`);
    await once(stale.ws, 'open');
    await sleep(750);
    stale.ws.close();
    const staleReloads = stale.frames.filter((f) => parseFrame(f).event === 'reload');
    assert.equal(staleReloads.length, 1, `expected exactly one reload frame, got: ${JSON.stringify(stale.frames)}`);

    // Current shell → no reload frame.
    const fresh = connectAndCollect(`/api/v1/ws?token=${token}&shell=${current}`);
    await once(fresh.ws, 'open');
    await sleep(750);
    fresh.ws.close();
    const freshReloads = fresh.frames.filter((f) => parseFrame(f).event === 'reload');
    assert.equal(freshReloads.length, 0, `expected no reload frame for current shell ${current}, got: ${JSON.stringify(fresh.frames)}`);
  });
});
