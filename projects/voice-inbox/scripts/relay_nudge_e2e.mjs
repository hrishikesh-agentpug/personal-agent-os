#!/usr/bin/env node
/**
 * scripts/relay_nudge_e2e.mjs — can-fail E2E: a nudge through the real relay.
 *
 * SPEC §2 WP-C point 3. Runs at integration (§4 step 4) once the server
 * (WP-A), the worker (WP-C) and the poller nudge loop (WP-D) are live
 * locally; it must exist and be self-contained now.
 *
 * Spawns:
 *   (i) the REAL vi server from dist/ under PA_HOME=<tmp> + an ephemeral port;
 *   (ii) `wrangler dev` (local workerd, no Cloudflare account) via a spawn
 *       helper mirroring scripts/relay_smoke.mjs;
 *   (iii) the REAL scripts/relay_poller.mjs with a temp relay.json
 *       (worker_base_url = the local workerd URL, home_base_url = the temp
 *       server).
 *
 * Then opens a Node global WebSocket to the worker's /api/v1/ws, POSTs a task
 * to the server (bearer session minted with the same JWT codec the server
 * verifies — reuse of ws-endpoint.test.ts's approach via dist/jwt.js), and
 * asserts a {"event":"changed"} frame arrives <= 10 s (the latency budget).
 * Closes the socket, posts a second task, and asserts the poller log shows a
 * publish with clients:0 (no socket leak).
 *
 * Exit 0 prints `WS NUDGE E2E OK`; any miss exits 1 naming the stage.
 * Temp dirs under the repo scratch/ convention; no live-state writes.
 */

import { spawn } from 'node:child_process';
import { createServer } from 'node:net';
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir, homedir } from 'node:os';
import { join, dirname, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import { signJwt } from '../dist/jwt.js';

const __dirname = dirname(fileURLToPath(import.meta.url));
const pkgRoot = join(__dirname, '..');
const repoRoot = join(__dirname, '../../..');
const relayDir = join(pkgRoot, 'relay');
const workerJs = join(relayDir, 'worker.js');

const WRANGLER_VERSION = '4.129.0';
const E2E_SECRET = 'relay-nudge-e2e-secret';
const JWT_SECRET = 'relay-nudge-e2e-jwt-secret';
const PUBLISH_PATH = '/publish';
const WS_PATH = '/api/v1/ws';

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

function freePort() {
  return new Promise((resolve, reject) => {
    const s = createServer();
    s.listen(0, '127.0.0.1', () => {
      const addr = s.address();
      const p = typeof addr === 'object' && addr !== null ? addr.port : 0;
      s.close(() => resolve(p));
    });
    s.on('error', reject);
  });
}

function toPosix(p) {
  return p.split(sep).join('/');
}

function fail(stage, message) {
  console.error(`${stage}: ${message}`);
  process.exitCode = 1;
}

function describe(e) {
  return e && e.message ? e.message : String(e);
}

// Mirrors scripts/relay_smoke.mjs's wrangler dev spawn: strips Cloudflare
// credential vars so the smoke never touches live credentials, runs workerd
// locally with no account.
function spawnWranglerDev(cfgPath, port, cwd) {
  const env = { ...process.env };
  for (const key of ['CLOUDFLARE_API_TOKEN', 'CLOUDFLARE_ACCOUNT_ID', 'CF_API_TOKEN', 'CF_ACCOUNT_ID']) {
    delete env[key];
  }
  env.CI = 'true';
  const command = `npx -y wrangler@${WRANGLER_VERSION} dev --port ${port} --config "${toPosix(cfgPath)}"`;
  return spawn(command, {
    cwd,
    shell: true,
    windowsHide: true,
    stdio: ['ignore', 'pipe', 'pipe'],
    env,
  });
}

// The smoke-only wrangler config: the example plus an absolute main and a
// [vars] block that exists only here (never in wrangler.toml.example).
function buildTempWranglerConfig(exampleText, workerJsPath, secret) {
  const mainAbs = toPosix(workerJsPath);
  if (!exampleText.includes('main = "worker.js"')) {
    throw new Error('buildConfig: wrangler.toml.example has no `main = "worker.js"` line');
  }
  const rewritten = exampleText.replace('main = "worker.js"', `main = "${mainAbs}"`);
  return `${rewritten}
# E2E-only [vars] (temp config, deleted on exit): RELAY_SECRET arm the
# /publish auth check; never appears in wrangler.toml.example or a live config.
[vars]
RELAY_SECRET = "${secret}"
`;
}

async function waitHttp(url, predicate, timeoutMs, label) {
  const deadline = Date.now() + timeoutMs;
  let last;
  while (Date.now() < deadline) {
    try {
      const res = await fetch(url);
      const text = await res.text().catch(() => '');
      if (predicate(res, text)) return;
      last = `${res.status} ${text.slice(0, 120)}`;
    } catch (e) {
      last = describe(e);
    }
    await sleep(250);
  }
  fail(label, `never became healthy within ${timeoutMs / 1000}s (last: ${last})`);
}

async function waitServerOut(proc, needle, timeoutMs, label) {
  const deadline = Date.now() + timeoutMs;
  let out = '';
  return new Promise((resolve, reject) => {
    const timeout = setTimeout(() => reject(new Error(`${label}: server did not log "${needle}" within ${timeoutMs / 1000}s`)), timeoutMs);
    proc.stdout.on('data', (d) => { out += d.toString(); if (out.includes(needle)) { clearTimeout(timeout); resolve(); } });
    proc.stderr.on('data', (d) => { out += d.toString(); if (out.includes(needle)) { clearTimeout(timeout); resolve(); } });
    proc.on('error', (e) => { clearTimeout(timeout); reject(e); });
    proc.on('exit', (code) => { clearTimeout(timeout); reject(new Error(`${label}: server exited with code ${code}`)); });
  });
}

async function main() {
  const stages = [];
  const stage = (name) => { stages.push(name); return name; };
  const tmpRoot = mkdtempSync(join(repoRoot, 'scratch', 'ws-e2e-'));
  const voiceDir = join(tmpRoot, 'voice-inbox');
  mkdirSync(voiceDir, { recursive: true });
  mkdirSync(join(voiceDir, 'logs'), { recursive: true });
  const logPath = join(voiceDir, 'logs', 'relay-poller.log');

  const procs = [];
  const kill = () => {
    for (const p of procs) {
      try { p.kill('SIGINT'); } catch {}
      if (process.platform === 'win32' && p.pid) {
        try { require('node:child_process').execSync(`taskkill /PID ${p.pid} /T /F`, { stdio: 'ignore', windowsHide: true }); } catch {}
      }
    }
  };

  try {
    // --- (i) real vi server from dist/ under PA_HOME=<tmp> + ephemeral port ---
    const sPort = await freePort();
    const wPort = await freePort();
    const serverBase = `http://127.0.0.1:${sPort}`;
    const workerBase = `http://127.0.0.1:${wPort}`;
    const token = signJwt({ iss: 'voice-inbox', sub: 'e2e-user', iat: Math.floor(Date.now() / 1000), exp: Math.floor(Date.now() / 1000) + 3600 }, JWT_SECRET);

    const serverEnv = {
      ...process.env,
      PA_HOME: tmpRoot,
      VOICE_INBOX_PORT: String(sPort),
      VOICE_INBOX_JWT_SECRET: JWT_SECRET,
      VOICE_INBOX_INBOX_TOPIC: '0_0',
    };
    const serverProc = spawn(process.execPath, [join(pkgRoot, 'dist/server.js')], {
      cwd: pkgRoot,
      env: serverEnv,
      stdio: ['ignore', 'pipe', 'pipe'],
      windowsHide: true,
    });
    procs.push(serverProc);
    await waitServerOut(serverProc, 'voice-inbox: listening on', 15000, stage('server-boot'));

    // --- (ii) wrangler dev (local workerd, no account) ---
    const exampleText = readFileSync(join(relayDir, 'wrangler.toml.example'), 'utf8');
    const cfgRoot = mkdtempSync(join(tmpRoot, 'wrangler-'));
    const cfgPath = join(cfgRoot, 'wrangler.toml');
    writeFileSync(cfgPath, buildTempWranglerConfig(exampleText, workerJs, E2E_SECRET), 'utf8');
    const wr = spawnWranglerDev(cfgPath, wPort, relayDir);
    procs.push(wr);
    await waitHttp(`${workerBase}/healthz`, (r) => r.status === 200, 60000, stage('worker-boot'));

    // --- (iii) real relay_poller.mjs with a temp relay.json ---
    const relayConfig = {
      worker_base_url: workerBase,
      home_base_url: serverBase,
      nudge_poll_ms: 3000,
      publish_debounce_ms: 1500,
      poll_wait_ms: 25000,
      request_deadline_ms: 55000,
      localhost_timeout_ms: 50000,
    };
    writeFileSync(join(voiceDir, 'relay.json'), JSON.stringify(relayConfig, null, 2), 'utf8');
    const pollerEnv = { ...process.env, PA_HOME: tmpRoot, VOICE_INBOX_RELAY_SECRET: E2E_SECRET };
    const pollerProc = spawn(process.execPath, [join(pkgRoot, 'scripts/relay_poller.mjs')], {
      cwd: pkgRoot,
      env: pollerEnv,
      stdio: ['ignore', 'pipe', 'pipe'],
      windowsHide: true,
    });
    procs.push(pollerProc);
    await sleep(2000); // let the poller + nudge loop start

    // --- open a Node global WebSocket to the worker's /api/v1/ws ---
    const wsUrl = `${workerBase.replace(/^http/, 'ws')}${WS_PATH}?token=${encodeURIComponent(token)}&shell=vNN`;
    const ws = new globalThis.WebSocket(wsUrl);
    const frames = [];
    ws.onmessage = (msg) => frames.push(String(msg.data));
    const opened = await new Promise((resolve, reject) => {
      ws.onopen = () => resolve(true);
      ws.onerror = (e) => reject(new Error(`ws error: ${describe(e)}`));
      setTimeout(() => reject(new Error('ws open timeout')), 10000);
    });
    if (!opened) fail(stage('ws-open'), 'webSocket did not open');

    // --- POST /api/v1/tasks (bearer JWT) → expect {"event":"changed"} <= 10 s ---
    const postTask = async (text) => {
      const http = await import('node:http');
      return new Promise((resolve, reject) => {
        const req = http.request({
          hostname: '127.0.0.1', port: sPort, path: '/api/v1/tasks', method: 'POST',
          headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
        }, (res) => { let data = ''; res.on('data', (c) => data += c); res.on('end', () => resolve({ status: res.statusCode ?? 0, body: data })); });
        req.on('error', reject);
        req.end(JSON.stringify({ text }));
      });
    };

    const post = await postTask('ws e2e nudge probe');
    if (!(post.status >= 200 && post.status < 300)) {
      fail(stage('post-task'), `POST /api/v1/tasks -> ${post.status} ${post.body}`);
    }
    const deadline = Date.now() + 10000;
    let changed = null;
    while (Date.now() < deadline) {
      if (frames.some((f) => { try { return JSON.parse(f).event === 'changed'; } catch { return false; } })) {
        changed = frames.find((f) => { try { return JSON.parse(f).event === 'changed'; } catch { return false; } });
        break;
      }
      await sleep(50);
    }
    if (!changed) fail(stage('changed-frame'), `no changed frame within 10 s; frames: ${JSON.stringify(frames)}`);

    // --- close the socket, post a second task, assert publish with clients:0 ---
    ws.close();
    await sleep(500);
    const post2 = await postTask('ws e2e no-clients probe');
    if (!(post2.status >= 200 && post2.status < 300)) {
      fail(stage('post-task-2'), `POST /api/v1/tasks (2) -> ${post2.status} ${post2.body}`);
    }
    // Give the poller's nudge loop time to detect the change and publish.
    let publishZero = false;
    const deadline2 = Date.now() + 15000;
    while (Date.now() < deadline2) {
      let log = '';
      try { log = readFileSync(logPath, 'utf8'); } catch { /* not yet */ }
      const line = log.split('\n').filter((l) => l.trim()).reverse().find((l) => {
        try { return JSON.parse(l).event === 'publish' && JSON.parse(l).clients === 0; } catch { return false; }
      });
      if (line) { publishZero = true; break; }
      await sleep(250);
    }
    if (!publishZero) fail(stage('clients-zero'), `poller log shows no publish with clients:0 after socket close`);

    console.log('WS NUDGE E2E OK');
    process.exitCode = 0;
  } catch (e) {
    fail(stage('fatal'), describe(e));
  } finally {
    kill();
    try { rmSync(tmpRoot, { recursive: true, force: true }); } catch {}
  }
}

main().catch((e) => {
  console.error(`WS NUDGE E2E FATAL: ${describe(e)}`);
  process.exitCode = 1;
});
