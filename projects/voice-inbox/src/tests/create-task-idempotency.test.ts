/**
 * AF-04 (audit-fix wave): POST /tasks answers a repeated client_request_id
 * with the FIRST task it created — one row, no second audio write, no second
 * route entry; the repeat names the task's CURRENT state and writes nothing.
 * Boots the REAL compiled server on a free port with a temp PA_HOME (harness
 * copied from conditional-get-e2e.test.ts); every case gets a fresh server so
 * "exactly one row / one route line" is scoped to that boot. Fixtures use
 * synthetic ids only (chat -1001234567890, keys ik1/ik2/ik3-<16 hex chars>).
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
const TOPIC_KEY = '-1001234567890_1040';
const CONFIG_DEFAULTS = (configModule as unknown as Record<string, unknown>)['CONFIG_DEFAULTS'] as {
  minAudioBytes: number;
};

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
  const dir = mkdtempSync(join(tmpdir(), 'vi-create-idem-'));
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
      VOICE_INBOX_JWT_SECRET: 'test-jwt-af04',
    },
    stdio: ['ignore', 'pipe', 'pipe'],
    windowsHide: true,
  });
  let serverErr = '';
  server.stdout.on('data', () => {});
  server.stderr.on('data', (c) => {
    serverErr += c.toString();
  });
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
    const mintResult = await new Promise<{ code: string }>((resolveP, reject) => {
      const child = spawn(
        process.execPath,
        [mintJs, '--user-id', '424242', '--chat-id', TOPIC_KEY.split('_')[0]],
        {
          cwd: PKG_ROOT,
          env: { ...process.env, PA_HOME: paHome, VOICE_INBOX_JWT_SECRET: 'test-jwt-af04' },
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
      child.on('exit', (code) => {
        if (code !== 0) reject(new Error(`mint_pairing exited ${code}: ${stderr.slice(-300)}`));
        else {
          const match = /PAIRING CODE: ([A-Z0-9]{8})/.exec(stdout);
          if (!match) reject(new Error(`could not parse code: ${stdout.slice(-200)}`));
          else resolveP({ code: match[1] });
        }
      });
      child.on('error', reject);
    });
    const exchangeRes = await fetch(`http://127.0.0.1:${port}/api/v1/pair/exchange`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ code: mintResult.code }),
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

interface CreateResponse {
  ok?: boolean;
  task_id?: string;
  state?: string;
  conversation_id?: string;
}

async function postMultipart(
  h: ServerHandle,
  form: FormData
): Promise<{ status: number; body: CreateResponse }> {
  const res = await fetch(`${h.base}/api/v1/tasks`, { method: 'POST', headers: h.auth, body: form });
  return { status: res.status, body: (await res.json()) as CreateResponse };
}

async function postJson(
  h: ServerHandle,
  payload: Record<string, unknown>
): Promise<{ status: number; body: CreateResponse }> {
  const res = await fetch(`${h.base}/api/v1/tasks`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', ...h.auth },
    body: JSON.stringify(payload),
  });
  return { status: res.status, body: (await res.json()) as CreateResponse };
}

interface LedgerProbe {
  taskCount: number;
  taskIds: string[];
  requestTexts: string[];
  fileDirs: string[];
  routeTaskIds: string[];
}

function probeLedger(paHome: string): LedgerProbe {
  const viDir = join(paHome, 'voice-inbox');
  const db = new Database(join(viDir, 'ledger.sqlite'), { readonly: true, fileMustExist: true });
  try {
    const rows = db.prepare('SELECT task_id, request_text FROM tasks ORDER BY rowid').all() as Array<{
      task_id: string;
      request_text: string | null;
    }>;
    let fileDirs: string[] = [];
    try {
      fileDirs = readdirSync(join(viDir, 'files'));
    } catch {
      fileDirs = [];
    }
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
    return {
      taskCount: rows.length,
      taskIds: rows.map((r) => r.task_id),
      requestTexts: rows.map((r) => r.request_text ?? ''),
      fileDirs,
      routeTaskIds,
    };
  } finally {
    db.close();
  }
}

function voiceForm(key: string): FormData {
  const audio = new Uint8Array(CONFIG_DEFAULTS.minAudioBytes + 16);
  const form = new FormData();
  form.append('audio', new Blob([audio], { type: 'audio/webm' }), 'clip.webm');
  form.append('client_request_id', key);
  return form;
}

describe('POST /tasks — repeated client_request_id returns the first task (AF-04)', () => {
  it('IK1: a repeated voice send creates one task', async () => {
    const h = await bootServer();
    try {
      const form = voiceForm('ik1-0123456789abcdef');
      const first = await postMultipart(h, form);
      assert.equal(first.status, 200);
      assert.equal(first.body.ok, true);
      assert.match(first.body.task_id || '', /^vi-[0-9a-f]{12}$/);
      const second = await postMultipart(h, form);
      assert.equal(second.status, 200);
      assert.equal(second.body.ok, true);
      assert.equal(second.body.task_id, first.body.task_id, 'the repeat names the first task');
      const probe = probeLedger(h.paHome);
      assert.equal(probe.taskCount, 1, 'exactly one task row');
      const taskDirs = probe.fileDirs.filter((d) => d.startsWith('vi-'));
      assert.equal(taskDirs.length, 1, 'exactly one files/<task_id> directory');
      assert.deepEqual(
        probe.routeTaskIds.filter((id) => id === first.body.task_id).length,
        1,
        'exactly one route-queue line naming the task'
      );
    } finally {
      await h.stop();
    }
  });

  it('IK2: a repeated typed send creates one task', async () => {
    const h = await bootServer();
    try {
      const payload = { text: 'ik2 hello', client_request_id: 'ik2-0123456789abcdef' };
      const first = await postJson(h, payload);
      assert.equal(first.status, 200);
      assert.equal(first.body.ok, true);
      const second = await postJson(h, payload);
      assert.equal(second.status, 200);
      assert.equal(second.body.task_id, first.body.task_id, 'the repeat names the first task');
      const probe = probeLedger(h.paHome);
      assert.equal(probe.taskCount, 1, 'exactly one task row');
      assert.equal(probe.routeTaskIds.length, 1, 'exactly one route line');
    } finally {
      await h.stop();
    }
  });

  it('IK3: the key wins over a changed body', async () => {
    const h = await bootServer();
    try {
      const first = await postJson(h, { text: 'first', client_request_id: 'ik3-0123456789abcdef' });
      assert.equal(first.status, 200);
      const second = await postJson(h, { text: 'second', client_request_id: 'ik3-0123456789abcdef' });
      assert.equal(second.status, 200);
      assert.equal(second.body.task_id, first.body.task_id, 'the changed body does not win');
      const probe = probeLedger(h.paHome);
      assert.equal(probe.taskCount, 1, 'exactly one task row');
      assert.equal(probe.requestTexts[0], 'first', 'the stored text is the FIRST body');
    } finally {
      await h.stop();
    }
  });

  it('IK4: no key, two tasks (unchanged)', async () => {
    const h = await bootServer();
    try {
      const first = await postJson(h, { text: 'no key one' });
      const second = await postJson(h, { text: 'no key one' });
      assert.equal(first.status, 200);
      assert.equal(second.status, 200);
      assert.notEqual(second.body.task_id, first.body.task_id, 'without a key both posts create tasks');
      const probe = probeLedger(h.paHome);
      assert.equal(probe.taskCount, 2);
    } finally {
      await h.stop();
    }
  });

  it('IK5: a malformed key is ignored', async () => {
    const h = await bootServer();
    try {
      const first = await postJson(h, { text: 'bad key send', client_request_id: 'bad key' });
      const second = await postJson(h, { text: 'bad key send', client_request_id: 'bad key' });
      assert.equal(first.status, 200);
      assert.equal(second.status, 200);
      assert.notEqual(second.body.task_id, first.body.task_id, 'an invalid key dedups nothing');
      const probe = probeLedger(h.paHome);
      assert.equal(probe.taskCount, 2);
    } finally {
      await h.stop();
    }
  });
});
