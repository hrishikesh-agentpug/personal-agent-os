import { describe, it, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';

const RECEIVER = path.join(import.meta.dirname, '..', 'receiver.mjs');

describe('receiver', () => {
  const KEY = crypto.randomBytes(32).toString('hex');
  const tempDirs = [];
  const children = new Set();
  let home;
  let main;
  let requestsToMain = 0;

  function tempHome(keyText) {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'mail-intake-rx-'));
    tempDirs.push(dir);
    if (keyText !== undefined) {
      fs.mkdirSync(path.join(dir, 'mail-intake'), { recursive: true });
      fs.writeFileSync(path.join(dir, 'mail-intake', 'key'), keyText);
    }
    return dir;
  }

  function spawnReceiver(dir, script = RECEIVER) {
    const child = spawn(process.execPath, [script], {
      cwd: dir,
      env: { ...process.env, PA_HOME: dir, HOME: dir, USERPROFILE: dir, MAIL_INTAKE_PORT: '0' },
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    children.add(child);
    child.out = '';
    child.err = '';
    child.stdout.on('data', (d) => { child.out += d; });
    child.stderr.on('data', (d) => { child.err += d; });
    child.done = new Promise((resolve) => child.on('close', (code) => { children.delete(child); resolve(code); }));
    return child;
  }

  function listening(child) {
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => { child.kill(); reject(new Error(`no listening line: ${child.out}${child.err}`)); }, 5000);
      const check = () => {
        const m = child.out.match(/^mail-intake listening (\d+)\r?\n/);
        if (m) { clearTimeout(timer); resolve(Number(m[1])); }
      };
      child.stdout.on('data', check);
      child.done.then((code) => { clearTimeout(timer); reject(new Error(`exited ${code}: ${child.err}`)); });
      check();
    });
  }

  function request(port, method, urlPath, { key = KEY, body, type = 'application/json' } = {}) {
    return new Promise((resolve, reject) => {
      const headers = { connection: 'close' };
      if (key !== null) headers['x-mail-intake-key'] = key;
      let data;
      if (body !== undefined) {
        data = Buffer.from(typeof body === 'string' ? body : JSON.stringify(body));
        headers['content-type'] = type;
        headers['content-length'] = data.length;
      }
      const req = http.request({ host: '127.0.0.1', port, method, path: urlPath, headers, timeout: 5000 }, (res) => {
        const chunks = [];
        res.on('data', (c) => chunks.push(c));
        res.on('end', () => {
          const text = Buffer.concat(chunks).toString('utf8');
          resolve({ status: res.statusCode, headers: res.headers, json: text ? JSON.parse(text) : null });
        });
      });
      req.on('timeout', () => req.destroy(new Error('request timeout')));
      req.on('error', reject);
      req.end(data);
    });
  }

  // Unauthenticated requests (wrong key, or a path outside /mail-intake/) are counted, not logged.
  const call = (method, urlPath, opts) => {
    if (urlPath.startsWith('/mail-intake/') && (opts?.key === undefined || opts.key === KEY)) requestsToMain++;
    return request(main, method, urlPath, opts);
  };
  const post = (messages, opts) => call('POST', '/mail-intake/v1/messages', { body: { v: 1, messages }, ...opts });

  const msg = (id, extra = {}) => ({
    id, threadId: 'abcdef0123456789', receivedAt: '2026-11-05T10:00:00.000Z', from: 'A <a@example.com>', ...extra,
  });

  function jsonFiles(dir = home) {
    const root = path.join(dir, 'mail-intake', 'messages');
    if (!fs.existsSync(root)) return [];
    return fs.readdirSync(root, { recursive: true }).map((f) => String(f).replaceAll('\\', '/'))
      .filter((f) => f.endsWith('.json')).sort();
  }
  const file = (rel) => path.join(home, 'mail-intake', 'messages', rel);

  const threeIds = ['aaaaaaaa00000001', 'aaaaaaaa00000002', 'aaaaaaaa00000003'];
  const three = () => [
    msg(threeIds[0], {
      evil: 1, to: 'b@example.com', cc: '', replyTo: '', subject: 'SECRET-SUBJECT-MARKER', labels: ['INBOX', 'UNREAD'],
      plainBody: 'SECRET-BODY-MARKER', htmlBody: '<p>x</p>', rfc822MessageId: '<m1@example.com>',
      attachments: [{ name: 'a.pdf', contentType: 'application/pdf', size: 12, evil: 2 }],
    }),
    // 23:30 at -02:00 on 31 Jan is 1 Feb in UTC.
    msg(threeIds[1], { receivedAt: '2026-01-31T23:30:00-02:00' }),
    msg(threeIds[2], { receivedAt: '2025-12-31T23:59:59.000Z' }),
  ];
  const threeFiles = [
    '2025/12/aaaaaaaa00000003.json', '2026/02/aaaaaaaa00000002.json', '2026/11/aaaaaaaa00000001.json',
  ];

  before(async () => {
    home = tempHome(`${KEY}\n`);
    const child = spawnReceiver(home);
    main = await listening(child);
  });

  after(async () => {
    const waiting = [...children].map((c) => { c.kill(); return c.done; });
    await Promise.all(waiting);
    for (const dir of tempDirs) fs.rmSync(dir, { recursive: true, force: true });
  });

  it('prints the actual port and writes the lock file', () => {
    assert.notEqual(main, 0);
    assert.notEqual(main, 8790);
    const lock = JSON.parse(fs.readFileSync(path.join(home, 'mail-intake', 'receiver.lock'), 'utf8'));
    assert.equal(lock.port, main);
    assert.equal(lock.pid, [...children][0].pid);
    assert.ok(Number.isInteger(lock.ts));
  });

  it('1. stores a valid 3-message POST at UTC year/month paths without unknown fields', async () => {
    const res = await post(three());
    assert.equal(res.status, 200);
    assert.deepEqual(res.json, { ok: true, stored: threeIds, duplicate: [] });
    assert.deepEqual(jsonFiles(), threeFiles);
    const text = fs.readFileSync(file(threeFiles[2]), 'utf8');
    const saved = JSON.parse(text);
    assert.ok(text.includes('\n  "id"'), 'pretty-printed');
    assert.equal('evil' in saved, false);
    assert.ok(Number.isFinite(Date.parse(saved.storedAt)));
    const { evil, attachments, ...expected } = three()[0];
    const { storedAt, attachments: savedAttachments, ...actual } = saved;
    assert.deepEqual(actual, expected);
    assert.deepEqual(savedAttachments, [{ name: 'a.pdf', contentType: 'application/pdf', size: 12 }]);
    const leftovers = fs.readdirSync(path.join(home, 'mail-intake', 'messages'), { recursive: true })
      .filter((f) => String(f).includes('.tmp-'));
    assert.deepEqual(leftovers, []);
  });

  it('2. reports duplicates and does not rewrite files', async () => {
    const old = new Date('2020-01-01T00:00:00Z');
    for (const f of threeFiles) fs.utimesSync(file(f), old, old);
    const before_ = threeFiles.map((f) => fs.statSync(file(f)).mtimeMs);
    const res = await post(three());
    assert.equal(res.status, 200);
    assert.deepEqual(res.json, { ok: true, stored: [], duplicate: threeIds });
    assert.deepEqual(threeFiles.map((f) => fs.statSync(file(f)).mtimeMs), before_);
  });

  it('3. rejects a missing or wrong key with 401 and writes nothing', async () => {
    const fresh = [msg('bbbbbbbb00000001')];
    for (const key of [null, '', 'f'.repeat(64), KEY.slice(0, 63)]) {
      const res = await post(fresh, { key });
      assert.equal(res.status, 401, `key ${key === null ? 'absent' : key.length}`);
      assert.deepEqual(res.json, { ok: false });
    }
    // Auth is decided before the content type and the body.
    const typed = await call('POST', '/mail-intake/v1/messages', { key: null, body: 'x', type: 'text/plain' });
    assert.equal(typed.status, 401);
    assert.equal((await call('GET', '/mail-intake/v1/health', { key: null })).status, 401);
    assert.equal((await call('GET', '/mail-intake/anything', { key: 'nope' })).status, 401);
    assert.deepEqual(jsonFiles(), threeFiles);
  });

  it('4. validates every message before writing any', async () => {
    const bad = await post([msg('../../x')]);
    assert.equal(bad.status, 400);
    assert.deepEqual(bad.json, { ok: false, error: 'invalid message', index: 0 });
    const mixed = await post([msg('cccccccc00000001'), msg('cccccccc00000002', { from: 7 })]);
    assert.equal(mixed.status, 400);
    assert.deepEqual(mixed.json, { ok: false, error: 'invalid message', index: 1 });
    assert.deepEqual(jsonFiles(), threeFiles);
    assert.equal(fs.existsSync(path.join(home, 'x.json')), false);
  });

  it('4b. enforces every field rule', async () => {
    const att = { name: 'n', contentType: 't', size: 0 };
    const cases = {
      'id short': { id: 'abc' }, 'id upper': { id: 'ABCDEF0123' }, 'id long': { id: 'a'.repeat(25) },
      'id number': { id: 1234567890 }, 'id array': { id: ['aaaaaaaa'] }, 'threadId': { threadId: 'zz' },
      'threadId missing': { threadId: undefined }, 'receivedAt junk': { receivedAt: 'yesterday-ish' },
      'receivedAt number': { receivedAt: 5 }, 'from missing': { from: undefined }, 'from long': { from: 'a'.repeat(4001) },
      'to number': { to: 0 }, 'to long': { to: 'a'.repeat(4001) }, 'cc null': { cc: null },
      'cc long': { cc: 'a'.repeat(4001) }, 'replyTo long': { replyTo: 'a'.repeat(4001) },
      'subject long': { subject: 'a'.repeat(2001) }, 'subject bool': { subject: false },
      'labels string': { labels: 'INBOX' }, 'labels many': { labels: Array(51).fill('a') },
      'label long': { labels: ['a'.repeat(201)] }, 'label number': { labels: [1] },
      'plainBody long': { plainBody: 'a'.repeat(2000001) }, 'htmlBody long': { htmlBody: 'a'.repeat(5000001) },
      'htmlBody number': { htmlBody: 1 }, 'attachments object': { attachments: {} },
      'attachments many': { attachments: Array(101).fill(att) }, 'attachment null': { attachments: [null] },
      'attachment name': { attachments: [{ ...att, name: 'a'.repeat(501) }] },
      'attachment type': { attachments: [{ ...att, contentType: 'a'.repeat(201) }] },
      'attachment size negative': { attachments: [{ ...att, size: -1 }] },
      'attachment size float': { attachments: [{ ...att, size: 1.5 }] },
      'attachment size string': { attachments: [{ ...att, size: '1' }] },
      'rfc id long': { rfc822MessageId: 'a'.repeat(1001) },
    };
    for (const [name, patch] of Object.entries(cases)) {
      const res = await post([msg('dddddddd00000001', patch)]);
      assert.equal(res.status, 400, name);
      assert.equal(res.json.index, 0, name);
    }
    for (const item of [null, 'x', 5, []]) {
      const res = await post([item]);
      assert.equal(res.status, 400, JSON.stringify(item));
      assert.equal(res.json.index, 0);
    }
    assert.deepEqual(jsonFiles(), threeFiles);
  });

  it('5. rejects 51 messages, an empty list and v:2', async () => {
    const many = Array.from({ length: 51 }, (_, i) => msg(`eeeeeeee${String(i).padStart(8, '0')}`));
    assert.equal((await post(many)).status, 400);
    assert.equal((await post([])).status, 400);
    for (const body of [{ v: 2, messages: [msg('eeeeeeee99999999')] }, { v: 1, messages: 'x' }, 'null', '[]']) {
      assert.equal((await call('POST', '/mail-intake/v1/messages', { body })).status, 400, JSON.stringify(body));
    }
    assert.deepEqual(jsonFiles(), threeFiles);
  });

  it('6. answers 413 past maxBodyBytes (in-process createReceiver)', async () => {
    const importHome = tempHome();
    const inHome = tempHome();
    const saved = { PA_HOME: process.env.PA_HOME };
    process.env.PA_HOME = importHome;
    let createReceiver;
    try {
      ({ createReceiver } = await import('../receiver.mjs'));
    } finally {
      if (saved.PA_HOME === undefined) delete process.env.PA_HOME;
      else process.env.PA_HOME = saved.PA_HOME;
    }
    const server = createReceiver({ home: inHome, key: KEY, maxBodyBytes: 1024 });
    assert.equal(server.listening, false);
    assert.equal(server.requestTimeout, 60000);
    assert.equal(server.headersTimeout, 20000);
    await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
    try {
      const port = server.address().port;
      const big = { v: 1, messages: [msg('ffffffff00000001', { plainBody: 'a'.repeat(4000) })] };
      const res = await request(port, 'POST', '/mail-intake/v1/messages', { body: big });
      assert.equal(res.status, 413);
      assert.deepEqual(res.json, { ok: false, error: 'too large' });
      assert.deepEqual(jsonFiles(inHome), []);
      const ok = await request(port, 'POST', '/mail-intake/v1/messages', { body: { v: 1, messages: [msg('ffffffff00000002')] } });
      assert.equal(ok.status, 200);
      assert.deepEqual(jsonFiles(inHome), ['2026/11/ffffffff00000002.json']);
    } finally {
      server.closeAllConnections();
      await new Promise((resolve) => server.close(resolve));
    }
  });

  it('7. answers 400 for non-JSON and 415 for a wrong content type', async () => {
    const bad = await call('POST', '/mail-intake/v1/messages', { body: '{nope' });
    assert.equal(bad.status, 400);
    assert.deepEqual(bad.json, { ok: false, error: 'bad json' });
    const type = await call('POST', '/mail-intake/v1/messages', { body: { v: 1, messages: three() }, type: 'text/plain' });
    assert.equal(type.status, 415);
    const charset = await post(three(), { type: 'application/json; charset=utf-8' });
    assert.equal(charset.status, 200);
  });

  it('8. routes paths and methods, with JSON and no-store everywhere', async () => {
    const check = (res, status) => {
      assert.equal(res.status, status);
      assert.equal(res.headers['content-type'], 'application/json');
      assert.equal(res.headers['cache-control'], 'no-store');
      assert.equal(Object.keys(res.headers).some((h) => h.startsWith('access-control-')), false);
    };
    check(await call('GET', '/'), 404);
    check(await call('GET', '/', { key: null }), 404);
    check(await call('GET', '/mail-intake', { key: null }), 404);
    check(await call('GET', '/mail-intake/v1/messages'), 405);
    check(await call('POST', '/mail-intake/v1/health', { body: {} }), 405);
    check(await call('OPTIONS', '/mail-intake/v1/messages'), 405);
    check(await call('GET', '/mail-intake/v1/nothing'), 404);
    check(await call('POST', '/mail-intake/v2/messages', { body: {} }), 404);
    check(await call('GET', '/mail-intake/v1/health', { key: null }), 401);
    const health = await call('GET', '/mail-intake/v1/health?probe=QUERY-MARKER');
    check(health, 200);
    assert.deepEqual(health.json, { ok: true, stored: 3 });
  });

  it('9. logs one line per authenticated request, without the key, query or bodies', async () => {
    const log = fs.readFileSync(path.join(home, 'mail-intake', 'logs', 'receiver.log'), 'utf8');
    const lines = log.trimEnd().split('\n');
    assert.equal(lines.length, requestsToMain);
    assert.equal(lines.some((l) => / 401 /.test(l)), false, 'no per-request line for 401');
    const shape = /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{3}Z [A-Z]+ \/\S* \d{3} stored=\d+ duplicate=\d+$/;
    for (const line of lines) assert.match(line, shape);
    assert.match(lines[0], /POST \/mail-intake\/v1\/messages 200 stored=3 duplicate=0$/);
    assert.match(lines[1], /POST \/mail-intake\/v1\/messages 200 stored=0 duplicate=3$/);
    for (const secret of [KEY, 'QUERY-MARKER', 'SECRET-BODY-MARKER', 'SECRET-SUBJECT-MARKER', 'example.com']) {
      assert.equal(log.includes(secret), false, secret === KEY ? 'key in log' : secret);
    }
  });

  it('10. exits 2 when the key file is missing or invalid', async () => {
    for (const keyText of [undefined, 'not-a-key', 'A'.repeat(64)]) {
      const child = spawnReceiver(tempHome(keyText));
      const timer = setTimeout(() => child.kill(), 5000);
      const code = await child.done;
      clearTimeout(timer);
      assert.equal(code, 2, String(keyText));
      assert.equal(child.err.trim(), 'mail-intake: key missing or invalid');
      assert.equal(child.out, '');
    }
  });

  it('runs as main when launched through a linked directory', async () => {
    // A copy, so removing the temp tree can never follow the link into the repo.
    const dir = tempHome(KEY);
    fs.mkdirSync(path.join(dir, 'real'));
    fs.copyFileSync(RECEIVER, path.join(dir, 'real', 'receiver.mjs'));
    fs.symlinkSync(path.join(dir, 'real'), path.join(dir, 'link'), 'junction');
    const child = spawnReceiver(dir, path.join(dir, 'link', 'receiver.mjs'));
    const port = await listening(child);
    assert.equal((await request(port, 'GET', '/mail-intake/v1/health')).status, 200);
    child.kill();
    await child.done;
  });

  it('runs as main when the script path differs in drive-letter case', { skip: process.platform !== 'win32' }, async () => {
    const script = RECEIVER[0].toLowerCase() + RECEIVER.slice(1);
    const child = spawnReceiver(tempHome(KEY), script);
    const port = await listening(child);
    assert.equal((await request(port, 'GET', '/mail-intake/v1/health')).status, 200);
    child.kill();
    await child.done;
  });
});
