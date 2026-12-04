// Hardening before the receiver is public: log noise, log cap, connection cap,
// and the watchdog's liveness check. Everything runs on loopback in temp dirs.
import { describe, it, after } from 'node:test';
import assert from 'node:assert/strict';
import { spawn, execFileSync } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { createReceiver } from '../receiver.mjs';

const VBS = path.join(import.meta.dirname, '..', 'scripts', 'run-receiver-hidden.vbs');
const KEY = crypto.randomBytes(32).toString('hex');
const tempDirs = [];
const servers = [];

const tempDir = () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'mail-intake-hard-'));
  tempDirs.push(dir);
  return dir;
};
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
async function until(check, ms = 8000) {
  const end = Date.now() + ms;
  while (Date.now() < end) {
    if (await check()) return true;
    await sleep(25);
  }
  return false;
}

async function start(options) {
  const home = tempDir();
  const server = createReceiver({ home, key: KEY, ...options });
  servers.push(server);
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const logDir = path.join(home, 'mail-intake', 'logs');
  return { server, port: server.address().port, logDir, log: path.join(logDir, 'receiver.log') };
}

function get(port, urlPath, key) {
  return new Promise((resolve, reject) => {
    const headers = key === undefined ? {} : { 'x-mail-intake-key': key };
    const req = http.request({ host: '127.0.0.1', port, path: urlPath, headers, agent: false, timeout: 8000 }, (res) => {
      res.resume();
      res.on('end', () => resolve(res.statusCode));
    });
    req.on('timeout', () => req.destroy(new Error('timeout')));
    req.on('error', reject);
    req.end();
  });
}

// A request line Node rejects before the handler: answered 400 and closed.
function malformed(port) {
  return new Promise((resolve) => {
    const socket = net.connect(port, '127.0.0.1', () => socket.write('GARBAGE\r\n\r\n'));
    socket.on('error', () => {});
    socket.on('close', resolve);
    socket.resume();
  });
}

async function pool(total, limit, work) {
  let next = 0;
  await Promise.all(Array.from({ length: limit }, async () => {
    while (next < total) await work(next++);
  }));
}

after(async () => {
  for (const server of servers) {
    server.closeAllConnections();
    await new Promise((resolve) => server.close(resolve));
  }
  for (const dir of tempDirs) fs.rmSync(dir, { recursive: true, force: true });
});

describe('hardening', () => {
  it('R1. 500 unauthenticated requests leave no per-request line, only summary lines with the counts', async () => {
    const { port, log } = await start({ noiseFlushMs: 300 });
    const total = 500;
    const expected = { 401: 0, 404: 0, clientError: 0 };
    await pool(total, 16, async (i) => {
      if (i % 3 === 0) {
        expected[401]++;
        assert.equal(await get(port, '/mail-intake/v1/health', 'f'.repeat(64)), 401);
      } else if (i % 3 === 1) {
        expected[404]++;
        assert.equal(await get(port, `/elsewhere/${i}`), 404);
      } else {
        expected.clientError++;
        await malformed(port);
      }
    });
    const summary = /^\d{4}-\d\d-\d\dT[\d:.]+Z unauthenticated 401=(\d+) 404=(\d+) clientError=(\d+)$/;
    const read = () => (fs.existsSync(log) ? fs.readFileSync(log, 'utf8').split('\n').filter(Boolean) : []);
    const sums = () => read().reduce((acc, line) => {
      const m = summary.exec(line);
      return m ? [acc[0] + Number(m[1]), acc[1] + Number(m[2]), acc[2] + Number(m[3])] : acc;
    }, [0, 0, 0]);
    assert.ok(await until(() => sums().reduce((a, b) => a + b, 0) === total), `summed ${sums()}`);
    assert.deepEqual(sums(), [expected[401], expected[404], expected.clientError]);
    const lines = read();
    assert.ok(lines.length >= 1);
    for (const line of lines) assert.match(line, summary, 'only summary lines');
    assert.ok(lines.length < 20, `${lines.length} lines for ${total} requests`);

    // Authenticated requests keep their own line.
    assert.equal(await get(port, '/mail-intake/v1/health', KEY), 200);
    assert.match(read().at(-1), / GET \/mail-intake\/v1\/health 200 stored=0 duplicate=0$/);
  });

  it('R1. the flush timer does not hold the process open and is cleared on close', async () => {
    const home = tempDir();
    const script = `import { createReceiver } from ${JSON.stringify(new URL('../receiver.mjs', import.meta.url).href)};\n`
      + `const s = createReceiver({ home: ${JSON.stringify(home)}, key: 'k'.repeat(64), noiseFlushMs: 50 });\n`
      + 'if (!s.listening) process.stdout.write("done\\n");\n';
    const out = execFileSync(process.execPath, ['--input-type=module', '-e', script], { encoding: 'utf8', timeout: 5000 });
    assert.equal(out.trim(), 'done');
  });

  it('R2. the log is capped and rotated to one receiver.log.1, never a .2', async () => {
    const { port, logDir, log } = await start({ maxLogBytes: 2000 });
    fs.mkdirSync(logDir, { recursive: true });
    fs.writeFileSync(log, `${'x'.repeat(1989)}\n`);
    for (let i = 0; i < 80; i++) {
      assert.equal(await get(port, `/mail-intake/v1/n${String(i).padStart(3, '0')}`, KEY), 404);
      assert.ok(fs.statSync(log).size <= 2000 + 200, 'cap + one line');
    }
    assert.ok(fs.statSync(log).size <= 2000, `log ${fs.statSync(log).size} bytes`);
    assert.ok(fs.existsSync(`${log}.1`));
    assert.ok(fs.statSync(`${log}.1`).size <= 2000);
    assert.equal(fs.existsSync(`${log}.2`), false);
    assert.deepEqual(fs.readdirSync(logDir).sort(), ['receiver.log', 'receiver.log.1']);
    const kept = fs.readFileSync(log, 'utf8') + fs.readFileSync(`${log}.1`, 'utf8');
    assert.ok(kept.includes('/mail-intake/v1/n079'), 'newest lines kept');
    assert.equal(kept.includes('/mail-intake/v1/n000'), false, 'oldest lines rotated away');
    assert.equal(kept.includes('xxxxxxxxxx'), false, 'the pre-existing file was counted and rotated out');
  });

  it('R1. an unauthenticated upload is cut off after the 401 and cannot hold its connection slot', async () => {
    const { port } = await start({});
    const socket = net.connect(port, '127.0.0.1');
    socket.on('error', () => {});
    let answer = '';
    socket.on('data', (d) => { answer += d; });
    const closed = new Promise((resolve) => socket.on('close', () => resolve(true)));
    socket.write('POST /mail-intake/v1/messages HTTP/1.1\r\nHost: x\r\ncontent-type: application/json\r\n'
      + `content-length: 1000000000\r\n\r\n${'x'.repeat(1000)}`);
    const drip = setInterval(() => { if (!socket.destroyed) socket.write('x'.repeat(1000)); }, 100);
    try {
      const result = await Promise.race([closed, sleep(2000).then(() => false)]);
      assert.match(answer, /^HTTP\/1\.1 401 /);
      assert.equal(result, true, 'socket still open 2 s after the 401');
    } finally {
      clearInterval(drip);
      socket.destroy();
    }
  });

  it('R1. the flush timer is cleared on close: counts pending at close are never written', async () => {
    const { server, port, log } = await start({ noiseFlushMs: 100 });
    assert.equal(await get(port, '/elsewhere'), 404);
    server.closeAllConnections();
    await new Promise((resolve) => server.close(resolve));
    await sleep(500);
    assert.equal(fs.existsSync(log), false, 'a summary line was written after close');
  });

  it('R2. a failed rotation truncates instead, so logging never stops', async () => {
    // receiver.log.1 cannot be replaced (here: a directory, like a file held open).
    const a = await start({ maxLogBytes: 2000 });
    fs.mkdirSync(`${a.log}.1`, { recursive: true });
    fs.writeFileSync(a.log, `${'x'.repeat(1989)}\n`);
    for (let i = 0; i < 40; i++) {
      assert.equal(await get(a.port, `/mail-intake/v1/a${String(i).padStart(3, '0')}`, KEY), 404);
      assert.ok(fs.statSync(a.log).size <= 2000 + 200, 'cap + one line');
    }
    assert.ok(fs.readFileSync(a.log, 'utf8').includes('/mail-intake/v1/a039'), 'newest line written');

    // receiver.log deleted under a receiver that counted it near the cap.
    const b = await start({ maxLogBytes: 2000 });
    fs.mkdirSync(b.logDir, { recursive: true });
    fs.writeFileSync(b.log, `${'x'.repeat(1900)}\n`);
    assert.equal(await get(b.port, '/mail-intake/v1/b000', KEY), 404);
    fs.rmSync(b.log);
    for (let i = 1; i < 5; i++) assert.equal(await get(b.port, `/mail-intake/v1/b00${i}`, KEY), 404);
    assert.ok(fs.readFileSync(b.log, 'utf8').includes('/mail-intake/v1/b004'), 'logging resumed');
  });

  it('R3. a stalled-header connection is cut within seconds of headersTimeout, not on the 30 s default sweep', async () => {
    const server = createReceiver({ home: tempDir(), key: KEY });
    servers.push(server);
    server.headersTimeout = 1000;
    server.requestTimeout = 1000;
    await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
    const { port } = server.address();
    const started = Date.now();
    const socket = net.connect(port, '127.0.0.1');
    socket.on('error', () => {});
    socket.resume();
    socket.write('GET /mail-intake/v1/health HTTP/1.1\r\nHost: x\r\n');
    const closed = await Promise.race([new Promise((resolve) => socket.on('close', () => resolve(true))), sleep(9000).then(() => false)]);
    socket.destroy();
    assert.equal(closed, true, `still open after ${Date.now() - started} ms`);
  });

  it('R3. connection and timeout settings', async () => {
    const defaults = await start({});
    assert.equal(defaults.server.maxConnections, 64);
    assert.equal(defaults.server.keepAliveTimeout, 5000);
    assert.equal(defaults.server.requestTimeout, 60000);
    assert.equal(defaults.server.headersTimeout, 20000);

    const { server, port } = await start({ maxConnections: 2 });
    assert.equal(server.maxConnections, 2);
    const open = () => new Promise((resolve) => {
      const socket = net.connect(port, '127.0.0.1', () => resolve(socket));
      socket.on('error', () => {});
    });
    const held = [await open(), await open()];
    const count = () => new Promise((resolve) => server.getConnections((_, n) => resolve(n)));
    assert.ok(await until(async () => (await count()) === 2));
    const extra = net.connect(port, '127.0.0.1');
    extra.on('error', () => {});
    let received = 0;
    extra.on('data', (d) => { received += d.length; });
    const closed = await Promise.race([new Promise((resolve) => extra.on('close', () => resolve(true))), sleep(3000).then(() => false)]);
    assert.equal(closed, true, 'third connection is dropped');
    assert.equal(received, 0);
    held.forEach((socket) => socket.destroy());
    assert.ok(await until(async () => (await count()) === 0));
    assert.equal(await get(port, '/mail-intake/v1/health', KEY), 200);
  });
});

describe('watchdog', { skip: process.platform !== 'win32' }, () => {
  const systemRoot = process.env.SystemRoot || 'C:\\Windows';
  const children = new Set();

  function dummyNode() {
    const child = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1e9)'], { stdio: 'ignore' });
    children.add(child);
    return child;
  }
  const exited = (child) => new Promise((resolve) => ((child.exitCode !== null || child.signalCode !== null) ? resolve() : child.on('exit', resolve)));

  after(async () => {
    for (const child of children) {
      child.kill();
      await exited(child);
    }
  });

  // PATH with a GNU-style find first: Git's usr/bin when present, plus a find.cmd
  // that always fails, which is what a PATH `find` can do to `| find /I node.exe`.
  function runWatchdog(home) {
    const bin = tempDir();
    fs.writeFileSync(path.join(bin, 'find.cmd'), '@echo off\r\nexit /b 1\r\n');
    const gitBins = ['D:\\Program Files\\Git\\usr\\bin', 'C:\\Program Files\\Git\\usr\\bin'].filter((dir) => fs.existsSync(dir));
    const env = {
      ...process.env,
      PATH: [bin, ...gitBins, process.env.PATH].join(';'),
      PA_HOME: home,
      MAIL_INTAKE_PORT: '0',
    };
    execFileSync(path.join(systemRoot, 'System32', 'cscript.exe'), ['//nologo', VBS], { env, timeout: 30000, stdio: 'ignore' });
  }

  function lockWith(pid) {
    const home = tempDir();
    fs.mkdirSync(path.join(home, 'mail-intake'), { recursive: true });
    fs.writeFileSync(path.join(home, 'mail-intake', 'receiver.lock'), JSON.stringify({ pid, ts: Date.now(), port: 1 }));
    return home;
  }
  const watchdogLog = (home) => {
    const file = path.join(home, 'mail-intake', 'logs', 'watchdog.log');
    return fs.existsSync(file) ? fs.readFileSync(file, 'utf8') : '';
  };

  it('W1. a live node.exe pid is seen as live even when a failing find is first on PATH', async () => {
    const live = dummyNode();
    await sleep(500);
    const home = lockWith(live.pid);
    runWatchdog(home);
    assert.equal(watchdogLog(home), '', 'no receiver start for a live pid');
  });

  it('W1. control: a dead pid still starts the receiver', async () => {
    const dead = dummyNode();
    const pid = dead.pid;
    dead.kill();
    await exited(dead);
    await sleep(300);
    const home = lockWith(pid);
    runWatchdog(home);
    assert.match(watchdogLog(home), /receiver not running - started/);
  });
});
