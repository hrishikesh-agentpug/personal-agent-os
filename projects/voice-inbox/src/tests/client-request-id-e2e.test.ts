/**
 * AF-05 (audit-fix wave): the PWA mints ONE client_request_id per send and the
 * automatic status-0 retry carries the same value, so a first response lost
 * after the server committed leaves ONE task, not two. ApiError, createTask
 * and newClientRequestId are sliced out of public/app.js and run verbatim
 * (slice pattern from client-perf.test.ts); CE1 drives the REAL compiled
 * server (harness from create-task-idempotency.test.ts) so the interleaving —
 * real POST committed, response thrown away, retried POST answered with the
 * first task — is exercised end to end. Fixtures use synthetic ids only
 * (chat -1001234567890, task vi-aaaaaaaaaaaa, tenant t-42).
 */

import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { createServer as createNetServer } from 'node:http';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import Database from 'better-sqlite3';
import * as configModule from '../config.js';

const PKG_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..', '..');
const SRC = readFileSync(join(PKG_ROOT, 'public', 'app.js'), 'utf8');
const TOPIC_KEY = '-1001234567890_1040';
const CONFIG_DEFAULTS = (configModule as unknown as Record<string, unknown>)['CONFIG_DEFAULTS'] as {
  minAudioBytes: number;
};
const KEY_PATTERN = /^[A-Za-z0-9-]{16,64}$/;
const AsyncFunction = Object.getPrototypeOf(async function () { /* noop */ }).constructor as FunctionConstructor;

// ---------------------------------------------------------------------------
// Slicing (client-perf.test.ts pattern)
// ---------------------------------------------------------------------------

function sliceFn(name: string): string {
  const m = new RegExp(`\\n(?:async\\s+)?function ${name}\\(`).exec(SRC);
  assert.ok(m, `${name} not found in public/app.js`);
  const rest = SRC.slice(m.index + 1);
  const end = /\n(?:async\s+)?function \w+\(/.exec(rest.slice(1));
  return rest.slice(0, end ? 1 + end.index : rest.length);
}

function apiErrorSource(): string {
  const m = /class ApiError extends Error \{[\s\S]*?\n\}/.exec(SRC);
  assert.ok(m, 'ApiError class not found in app.js');
  return m[0];
}

/** At the base, newClientRequestId does not exist yet — supply a stub so the
 *  factory compiles; after the fix the real function is sliced instead. */
function newClientRequestIdSource(): string {
  if (!/\nfunction newClientRequestId\(/.exec(SRC)) {
    return "function newClientRequestId() { return ''; }\n";
  }
  return sliceFn('newClientRequestId');
}

type SlicedApiErrorCtor = new (status: number, message?: string) => Error & { status: number };

interface CreateHarness {
  createTask: (args: Record<string, unknown>) => Promise<{ ok?: boolean; task_id?: string }>;
  ApiError: SlicedApiErrorCtor;
}

/** Runs the sliced createTask verbatim with injected collaborators; `window`
 *  is exactly what the brief pins ({ innerWidth: 400, crypto }) so surface is
 *  'phone'. `api` is per case — a recording stub, or a real fetcher for CE1. */
async function createTaskHarness(opts: { api: unknown; crypto: unknown }): Promise<CreateHarness> {
  const win = { innerWidth: 400, crypto: opts.crypto };
  const deviceMetaFields = () => ({
    device_os: 'Linux',
    device_install: 'browser',
    device_timezone: 'UTC',
    device_locale: 'en',
  });
  const factory = new AsyncFunction(
    'window', 'FormData', 'deviceMetaFields', 'clientLog', 'SHELL_VERSION', 'setTimeout', 'api',
    `${apiErrorSource()}\n${newClientRequestIdSource()}\n${sliceFn('createTask')}\n` +
      'return { createTask, ApiError };'
  );
  const h = await (factory as (...a: unknown[]) => unknown)(
    win,
    FormData,
    deviceMetaFields,
    () => {},
    'v1',
    (fn: () => void) => { fn(); return 0; },
    opts.api
  );
  return h as CreateHarness;
}

// ---------------------------------------------------------------------------
// Real-server harness (create-task-idempotency.test.ts pattern)
// ---------------------------------------------------------------------------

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
        const body = (await res.json()) as { ok?: unknown; service?: unknown };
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
  auth: Record<string, string>;
  paHome: string;
  stop: () => Promise<void>;
}

async function bootServer(): Promise<ServerHandle> {
  const dir = mkdtempSync(join(tmpdir(), 'vi-crid-e2e-'));
  const paHome = join(dir, 'pa-home');
  const viDir = join(paHome, 'voice-inbox');
  mkdirSync(viDir, { recursive: true });
  writeFileSync(join(paHome, 'config.yaml'), `voice_inbox:\n  inbox_topic: "${TOPIC_KEY}"\n`, 'utf8');
  writeFileSync(
    join(paHome, 'telegram-topic-names.json'),
    JSON.stringify({ '-1001234567890': { 1040: { name: 'Inbox', description: '' } } }),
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
      VOICE_INBOX_JWT_SECRET: 'test-jwt-af05',
    },
    stdio: ['ignore', 'pipe', 'pipe'],
    windowsHide: true,
  });
  server.stdout.on('data', () => {});
  server.stderr.on('data', () => {});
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
    const code = await new Promise<string>((resolveP, reject) => {
      const child = spawn(
        process.execPath,
        [mintJs, '--user-id', '424242', '--chat-id', TOPIC_KEY.split('_')[0]],
        {
          cwd: PKG_ROOT,
          env: { ...process.env, PA_HOME: paHome, VOICE_INBOX_JWT_SECRET: 'test-jwt-af05' },
          stdio: ['ignore', 'pipe', 'pipe'],
          windowsHide: true,
        }
      );
      let stdout = '';
      let stderr = '';
      child.stdout.on('data', (c) => {
        stdout += c.toString();
      });
      child.stderr.on('data', (c) => {
        stderr += c.toString();
      });
      child.on('exit', (codeN) => {
        if (codeN !== 0) reject(new Error(`mint_pairing exited ${codeN}: ${stderr.slice(-300)}`));
        else {
          const match = /PAIRING CODE: ([A-Z0-9]{8})/.exec(stdout);
          if (!match) reject(new Error(`could not parse code: ${stdout.slice(-200)}`));
          else resolveP(match[1]);
        }
      });
      child.on('error', reject);
    });
    const exchangeRes = await fetch(`http://127.0.0.1:${port}/api/v1/pair/exchange`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ code }),
    });
    if (exchangeRes.status !== 200) {
      throw new Error(`exchange returned ${exchangeRes.status}: ${await exchangeRes.text()}`);
    }
    const exchange = (await exchangeRes.json()) as { ok?: boolean; session_token?: string };
    if (exchange.ok !== true || !exchange.session_token) {
      throw new Error(`unexpected exchange body: ${JSON.stringify(exchange)}`);
    }
    return {
      base: `http://127.0.0.1:${port}`,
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

interface LedgerProbe {
  taskCount: number;
  taskIds: string[];
  routeTaskIds: string[];
}

function probeLedger(paHome: string): LedgerProbe {
  const viDir = join(paHome, 'voice-inbox');
  const db = new Database(join(viDir, 'ledger.sqlite'), { readonly: true, fileMustExist: true });
  try {
    const rows = db.prepare('SELECT task_id FROM tasks ORDER BY rowid').all() as Array<{
      task_id: string;
    }>;
    const routeTaskIds: string[] = [];
    for (const f of readdirSync(viDir)) {
      if (f.startsWith('route-queue') && f.endsWith('.jsonl')) {
        const raw = readFileSync(join(viDir, f), 'utf8');
        for (const line of raw.split('\n')) {
          if (line.length === 0) continue;
          const entry = JSON.parse(line) as { task_id?: string };
          if (entry.task_id) routeTaskIds.push(entry.task_id);
        }
      }
    }
    return { taskCount: rows.length, taskIds: rows.map((r) => r.task_id), routeTaskIds };
  } finally {
    db.close();
  }
}

// ---------------------------------------------------------------------------

describe('AF-05 — one client_request_id per send, the retry carries it', () => {
  it('CE1: a lost response after commit leaves one task', async () => {
    const srv = await bootServer();
    try {
      let ApiErrorCtor!: SlicedApiErrorCtor;
      let apiCalls = 0;
      let firstStatus = 0;
      let firstBody: { task_id?: string } = {};
      // The injected api POSTs for real; the FIRST call awaits the real
      // response (the server commits the task) and then reports it lost,
      // exactly like a status-0 network drop after the commit.
      const api = async (
        path: string,
        o: { method?: string; headers?: Record<string, string>; body?: unknown }
      ): Promise<unknown> => {
        apiCalls += 1;
        const res = await fetch(`${srv.base}/api/v1${path}`, {
          method: o.method || 'POST',
          headers: { ...(o.headers || {}), ...srv.auth },
          body: o.body as BodyInit,
        });
        const parsed = (await res.json()) as { task_id?: string };
        if (apiCalls === 1) {
          firstStatus = res.status;
          firstBody = parsed;
          throw new ApiErrorCtor(0, 'response lost');
        }
        return parsed;
      };
      const h = await createTaskHarness({ api, crypto: globalThis.crypto });
      ApiErrorCtor = h.ApiError;

      const blob = new Blob([new Uint8Array(CONFIG_DEFAULTS.minAudioBytes + 16)], { type: 'audio/webm' });
      const result = (await h.createTask({ blob, audioName: 'a.webm' })) as { task_id?: string };

      assert.equal(apiCalls, 2, 'one retry after the lost response');
      assert.equal(firstStatus, 200, 'the first POST committed server-side');
      assert.match(firstBody.task_id || '', /^vi-[0-9a-f]{12}$/);
      assert.equal(
        result.task_id,
        firstBody.task_id,
        'the retry is answered with the task the first POST created'
      );
      const probe = probeLedger(srv.paHome);
      assert.equal(probe.taskCount, 1, 'exactly one task row');
      assert.equal(probe.routeTaskIds.length, 1, 'exactly one route-queue line');
      assert.equal(probe.routeTaskIds[0], firstBody.task_id);
    } finally {
      await srv.stop();
    }
  });

  it('CE2: both attempts of a send carry the same key; two sends differ', async () => {
    let ApiErrorCtor!: SlicedApiErrorCtor;
    let calls = 0;
    const bodies: FormData[] = [];
    const h = await createTaskHarness({
      crypto: globalThis.crypto,
      api: async (_path: string, o: { body: FormData }) => {
        calls += 1;
        bodies.push(o.body);
        if (calls === 1) throw new ApiErrorCtor(0, 'lost');
        return { ok: true, task_id: 'vi-aaaaaaaaaaaa' };
      },
    });
    ApiErrorCtor = h.ApiError;

    const blob = new Blob([new Uint8Array(64)], { type: 'audio/webm' });
    await h.createTask({ blob, audioName: 'a.webm' });
    await h.createTask({ blob, audioName: 'a.webm' });
    assert.equal(calls, 3, 'send one retries once; send two goes first try');

    const k1 = (bodies[0].get('client_request_id') as string | null) || '';
    const k2 = (bodies[1].get('client_request_id') as string | null) || '';
    const k3 = (bodies[2].get('client_request_id') as string | null) || '';
    assert.match(k1, KEY_PATTERN, 'attempt one carries a well-formed key');
    assert.match(k2, KEY_PATTERN, 'the retry carries a well-formed key');
    assert.equal(k2, k1, 'both attempts of ONE send carry the same key');
    assert.match(k3, KEY_PATTERN);
    assert.notEqual(k3, k1, 'a second send mints a different key');
  });

  it('CE3: a typed send carries a key too', async () => {
    let bodyText = '';
    const h = await createTaskHarness({
      crypto: globalThis.crypto,
      api: async (_path: string, o: { body: string }) => {
        bodyText = o.body;
        return { ok: true, task_id: 'vi-aaaaaaaaaaaa' };
      },
    });
    await h.createTask({ text: 'hello' });
    const payload = JSON.parse(bodyText) as Record<string, unknown>;
    const key = (payload['client_request_id'] as string | undefined) || '';
    assert.match(key, KEY_PATTERN, 'the JSON body carries a well-formed key');
  });

  it('CE4: no crypto, no key, the send still goes', async () => {
    let calls = 0;
    const bodies: FormData[] = [];
    const h = await createTaskHarness({
      crypto: undefined,
      api: async (_path: string, o: { body: FormData }) => {
        calls += 1;
        bodies.push(o.body);
        return { ok: true, task_id: 'vi-aaaaaaaaaaaa' };
      },
    });
    const blob = new Blob([new Uint8Array(64)], { type: 'audio/webm' });
    await h.createTask({ blob, audioName: 'a.webm' });
    assert.equal(calls, 1, 'exactly one api call — no retry, no throw');
    assert.equal(bodies[0].get('client_request_id'), null, 'no key is sent when there is no crypto');
  });
});
