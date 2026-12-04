// End to end: the real Code.gs in a vm context with in-memory Google fakes,
// posting over real HTTP to the real receiver running as a child process.
import { describe, it, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { spawn, execFileSync } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import vm from 'node:vm';

const RECEIVER = path.join(import.meta.dirname, '..', 'receiver.mjs');
// MAIL_INTAKE_CODE points the suite at another Code.gs (used to prove a test fails on the old forwarder).
const CODE = process.env.MAIL_INTAKE_CODE || path.join(import.meta.dirname, '..', 'apps-script', 'Code.gs');
const POST = path.join(import.meta.dirname, 'post.mjs');
const OPERATOR = 'operator@example.com';
// Code.gs only accepts https; the harness maps this origin to the local receiver.
const ORIGIN = 'https://mail-intake.test';
const MAX_BATCH_BYTES = 19 * 1024 * 1024;
const RECEIVER_LIMIT = 20 * 1024 * 1024;

let idCounter = 0;
const newId = () => `18c${(++idCounter).toString(16).padStart(13, '0')}`;

/** In-memory Google services plus a vm context running Code.gs. */
function makeWorld(transport) {
  const world = {
    threads: [], props: new Map(), triggers: [], logs: [], fetches: [], queries: [],
    attachmentOptions: [], lockHeld: false, locked: false, getMessagesCalls: 0, onGetMessages: null,
  };

  world.addThread = ({ labels = [], inInbox = true } = {}) => {
    const thread = {
      id: newId(), messages: [],
      getId() { return this.id; },
      getMessages() {
        world.getMessagesCalls++;
        if (world.onGetMessages) world.onGetMessages();
        return [...this.messages].sort((a, b) => a.ms - b.ms);
      },
      getLabels: () => labels.map((name) => ({ getName: () => name })),
      isInInbox: () => inInbox,
    };
    world.threads.push(thread);
    return thread;
  };

  world.addMessage = (thread, ms, opts = {}) => {
    const o = {
      from: 'Sender <sender@example.org>', to: OPERATOR, cc: '', replyTo: '', subject: 'hello',
      plain: 'plain body', html: '<p>html body</p>', attachments: [], draft: false, unread: false, ...opts,
    };
    const id = newId();
    const message = {
      id, ms,
      getId: () => id,
      getDate: () => new Date(ms),
      isDraft: () => o.draft,
      isUnread: () => o.unread,
      getFrom: () => o.from,
      getTo: () => o.to,
      getCc: () => o.cc,
      getReplyTo: () => o.replyTo,
      getSubject: () => o.subject,
      getPlainBody: () => o.plain,
      getBody: () => o.html,
      getAttachments: (options) => {
        world.attachmentOptions.push(JSON.stringify(options));
        return o.attachments.map((a) => ({ getName: () => a.name, getContentType: () => a.contentType, getSize: () => a.size }));
      },
      getHeader: (name) => (name === 'Message-ID' ? `<${id}@example.org>` : ''),
    };
    thread.messages.push(message);
    return message;
  };

  const globals = {
    GmailApp: {
      search(query, start, max) {
        world.queries.push({ query, start, max });
        // Assumption: Gmail's after:/before: epoch bounds are exclusive, so a thread matches
        // when any of its messages has after < seconds < before. before: is optional.
        const after_ = Number(/(?:^| )after:(\d+)(?: |$)/.exec(query)[1]);
        const beforeMatch = /(?:^| )before:(\d+)(?: |$)/.exec(query);
        const before_ = beforeMatch ? Number(beforeMatch[1]) : Infinity;
        const newest = (t) => t.messages.reduce((m, x) => Math.max(m, x.ms), 0);
        return world.threads
          .filter((t) => t.messages.some((m) => m.ms / 1000 > after_ && m.ms / 1000 < before_))
          .map((t) => [newest(t), t])
          .sort((a, b) => b[0] - a[0])
          .map((pair) => pair[1])
          .slice(start, start + max);
      },
    },
    PropertiesService: {
      getScriptProperties: () => ({
        getProperty: (name) => (world.props.has(name) ? world.props.get(name) : null),
        setProperty: (name, value) => { world.props.set(name, String(value)); },
        deleteProperty: (name) => { world.props.delete(name); },
        getProperties: () => Object.fromEntries(world.props),
      }),
    },
    UrlFetchApp: {
      fetch(url, options = {}) {
        world.fetches.push({ url, options: JSON.parse(JSON.stringify(options)) });
        const { code, body } = transport(url, options);
        if (code >= 400 && !options.muteHttpExceptions) throw new Error(`Request failed with code ${code}`);
        return { getResponseCode: () => code, getContentText: () => body };
      },
    },
    LockService: {
      getScriptLock: () => ({
        tryLock: () => {
          if (world.lockHeld) return false;
          world.locked = true;
          return true;
        },
        releaseLock: () => { world.locked = false; },
      }),
    },
    ScriptApp: {
      getProjectTriggers: () => [...world.triggers],
      deleteTrigger: (trigger) => { world.triggers.splice(world.triggers.indexOf(trigger), 1); },
      newTrigger: (handler) => ({
        timeBased: () => ({
          everyMinutes: (minutes) => ({
            create: () => {
              const trigger = { minutes, getHandlerFunction: () => handler };
              world.triggers.push(trigger);
              return trigger;
            },
          }),
        }),
      }),
    },
    Session: { getEffectiveUser: () => ({ getEmail: () => 'Operator@Example.com' }) },
    Logger: { log: (text) => { world.logs.push(String(text)); } },
    // Apps Script: newBlob(string).getBytes() is the UTF-8 byte array.
    Utilities: { newBlob: (text) => ({ getBytes: () => Buffer.from(text, 'utf8') }) },
  };

  world.context = vm.createContext(globals);
  vm.runInContext(fs.readFileSync(CODE, 'utf8'), world.context, { filename: 'Code.gs' });
  world.run = (name) => world.context[name]();
  world.cursor = () => Number(world.props.get('CURSOR'));
  world.lastRun = () => JSON.parse(world.props.get('LAST_RUN'));
  return world;
}

describe('forwarder end to end', () => {
  const KEY = crypto.randomBytes(32).toString('hex');
  // Newest message of scenario 1: two hours ago, with a sub-second part.
  const N = Math.floor(Date.now() / 1000) - 7200;
  const at = (secondsFromN) => (N + secondsFromN) * 1000 + 750;
  let home;
  let child;
  let port;
  let world;

  async function startReceiver() {
    const proc = spawn(process.execPath, [RECEIVER], {
      cwd: home,
      env: { ...process.env, PA_HOME: home, HOME: home, USERPROFILE: home, MAIL_INTAKE_PORT: '0' },
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    child = proc;
    proc.done = new Promise((resolve) => proc.on('close', resolve));
    let out = '';
    let err = '';
    proc.stderr.on('data', (d) => { err += d; });
    port = await new Promise((resolve, reject) => {
      const timer = setTimeout(() => { proc.kill(); reject(new Error(`receiver did not start: ${out}${err}`)); }, 5000);
      proc.stdout.on('data', (d) => {
        out += d;
        const m = out.match(/mail-intake listening (\d+)\r?\n/);
        if (m) { clearTimeout(timer); resolve(Number(m[1])); }
      });
      proc.done.then((code) => { clearTimeout(timer); reject(new Error(`receiver exited ${code}: ${err}`)); });
    });
  }

  async function stopReceiver() {
    if (!child) return;
    child.kill();
    await child.done;
    child = null;
  }

  const realTransport = (url, options) => JSON.parse(execFileSync(
    process.execPath,
    [POST, url.replace(ORIGIN, `http://127.0.0.1:${port}`), options.headers['x-mail-intake-key'], options.method || 'get'],
    { input: options.payload || '', encoding: 'utf8', stdio: ['pipe', 'pipe', 'pipe'], timeout: 40000 },
  ));

  function stored() {
    const root = path.join(home, 'mail-intake', 'messages');
    if (!fs.existsSync(root)) return new Map();
    return new Map(fs.readdirSync(root, { recursive: true }).map(String).filter((f) => f.endsWith('.json'))
      .map((f) => [path.basename(f, '.json'), path.join(root, f)]));
  }
  const read = (id) => JSON.parse(fs.readFileSync(stored().get(id), 'utf8'));
  const postsDuring = (fn) => {
    const start = world.fetches.length;
    fn();
    return world.fetches.slice(start);
  };
  const summary = () => {
    const { at: when, ...rest } = world.lastRun();
    assert.ok(Number.isFinite(Date.parse(when)));
    return rest;
  };

  const expected = new Set();
  const dates = [];
  const add = (thread, ms, opts) => {
    const message = world.addMessage(thread, ms, opts);
    expected.add(message.id);
    dates.push(ms);
    return message;
  };
  let withAttachments;
  let bigBody;
  let own;

  before(async () => {
    home = fs.mkdtempSync(path.join(os.tmpdir(), 'mail-intake-e2e-'));
    fs.mkdirSync(path.join(home, 'mail-intake'), { recursive: true });
    fs.writeFileSync(path.join(home, 'mail-intake', 'key'), KEY);
    await startReceiver();
    world = makeWorld(realTransport);
    world.props.set('INTAKE_URL', ORIGIN);
    world.props.set('INTAKE_KEY', KEY);
  });

  after(async () => {
    await stopReceiver();
    if (home) fs.rmSync(home, { recursive: true, force: true });
  });

  it('1. setup then first run stores 29 of 30 messages in 12 threads', () => {
    const threads = Array.from({ length: 12 }, (_, i) => world.addThread({
      labels: i === 0 ? ['Work', 'Clients/Acme'] : [], inInbox: i !== 1,
    }));
    // 26 older messages, 40 minutes apart (about 19 h to 2.7 h ago), then 3 inside the last 600 s.
    for (let i = 0; i < 26; i++) {
      const thread = threads[i % 12];
      const ms = at(-2400 - (25 - i) * 2400);
      if (i === 0) {
        withAttachments = add(thread, ms, {
          unread: true, cc: 'c@example.org', replyTo: 'r@example.org', subject: 'two files',
          attachments: [
            { name: 'a.pdf', contentType: 'application/pdf', size: 1234 },
            { name: 'b.png', contentType: 'image/png', size: 99 },
          ],
        });
      } else if (i === 1) {
        bigBody = add(thread, ms, { plain: 'x'.repeat(300 * 1024) });
      } else {
        add(thread, ms);
      }
    }
    add(threads[2], at(-300));
    add(threads[3], at(-120));
    add(threads[4], at(0));
    own = world.addMessage(threads[5], at(-1800), { from: 'Me Myself <OPERATOR@example.com>' });

    const status = world.run('setup');
    assert.equal(typeof status, 'string');
    assert.equal(world.fetches[0].url, `${ORIGIN}/mail-intake/v1/health`);
    assert.equal(world.fetches[0].options.muteHttpExceptions, true);
    assert.ok(Math.abs(world.cursor() - (Math.floor(Date.now() / 1000) - 86400)) <= 60);
    const since = world.cursor() - 600;

    const posts = postsDuring(() => world.run('forwardNewMail'));
    assert.match(world.queries[0].query, new RegExp(`^after:${since} before:[0-9]+ -in:sent -in:drafts -in:chats$`));
    assert.deepEqual([world.queries[0].start, world.queries[0].max], [0, 100]);
    assert.equal(posts.length, 2);
    assert.deepEqual(posts.map((p) => JSON.parse(p.options.payload).messages.length), [25, 4]);
    for (const p of posts) {
      assert.equal(p.url, `${ORIGIN}/mail-intake/v1/messages`);
      assert.equal(p.options.method, 'post');
      assert.equal(p.options.contentType, 'application/json');
      assert.equal(p.options.muteHttpExceptions, true);
      assert.equal(p.options.headers['x-mail-intake-key'], KEY);
    }
    const sent = posts.flatMap((p) => JSON.parse(p.options.payload).messages.map((m) => Date.parse(m.receivedAt)));
    assert.deepEqual(sent, [...sent].sort((a, b) => a - b), 'ascending by date');

    assert.equal(stored().size, 29);
    assert.deepEqual([...stored().keys()].sort(), [...expected].sort());
    assert.equal(stored().has(own.id), false);
    assert.equal(world.cursor(), N);
    const first = summary();
    assert.deepEqual({ ...first, windowEnd: typeof first.windowEnd }, {
      ok: true, found: 29, stored: 29, duplicate: 0, batches: 2,
      windowEnd: 'number', narrowed: 0, leftOver: false, remembered: 3,
    });
    assert.ok(world.props.get('SENT_IDS_0').includes(','), 'shards were created');
    assert.equal(world.triggers.length, 1);
    assert.equal(world.triggers[0].getHandlerFunction(), 'forwardNewMail');
    assert.equal(world.triggers[0].minutes, 5);
    assert.equal(world.locked, false);

    const full = read(withAttachments.id);
    const { storedAt, ...fields } = full;
    assert.deepEqual(fields, {
      id: withAttachments.id,
      threadId: world.threads[0].id,
      receivedAt: new Date(withAttachments.ms).toISOString(),
      from: 'Sender <sender@example.org>', to: OPERATOR, cc: 'c@example.org', replyTo: 'r@example.org',
      subject: 'two files', labels: ['Work', 'Clients/Acme', 'INBOX', 'UNREAD'],
      plainBody: 'plain body', htmlBody: '<p>html body</p>',
      attachments: [
        { name: 'a.pdf', contentType: 'application/pdf', size: 1234 },
        { name: 'b.png', contentType: 'image/png', size: 99 },
      ],
      rfc822MessageId: `<${withAttachments.id}@example.org>`,
    });
    assert.ok(world.attachmentOptions.every((o) => o === '{"includeInlineImages":false}'));
    assert.deepEqual(read(world.threads[1].getMessages()[0].id).labels, [], 'archived, read, unlabelled');
    assert.equal(read(bigBody.id).plainBody.length, 300 * 1024);
  });

  it('2. a second run with no new mail sends nothing (the sent-id memory skips the overlap)', () => {
    const files = stored().size;
    world.run('forwardNewMail');
    assert.equal(stored().size, files);
    assert.equal(world.cursor(), N);
    const idle = summary();
    assert.deepEqual([idle.ok, idle.found, idle.stored, idle.duplicate, idle.batches, idle.remembered], [true, 0, 0, 0, 0, 3]);
  });

  it('3. three new messages are stored; the overlap is not sent again', () => {
    const thread = world.addThread();
    for (const s of [60, 120, 180]) add(thread, at(s));
    world.run('forwardNewMail');
    assert.equal(stored().size, 32);
    assert.deepEqual([...stored().keys()].sort(), [...expected].sort());
    assert.equal(world.cursor(), N + 180);
    const three = summary();
    assert.deepEqual([three.found, three.stored, three.duplicate, three.batches, three.remembered], [3, 3, 0, 1, 6]);
  });

  it('4. a dead receiver does not advance the cursor; a restart catches up', async () => {
    const oldPort = port;
    await stopReceiver();
    const thread = world.addThread();
    for (const s of [240, 300]) add(thread, at(s));
    world.run('forwardNewMail');
    assert.equal(world.cursor(), N + 180);
    assert.equal(stored().size, 32);
    const failed = summary();
    assert.equal(failed.ok, false);
    assert.equal(failed.stored, 0);
    assert.equal(failed.batches, 0);
    assert.match(failed.error, /connection failed/);
    assert.equal(world.locked, false);

    await startReceiver();
    assert.notEqual(port, oldPort);
    world.run('forwardNewMail');
    assert.equal(stored().size, 34);
    assert.deepEqual([...stored().keys()].sort(), [...expected].sort());
    assert.equal(world.cursor(), N + 300);
    const ok = summary();
    assert.equal(ok.ok, true);
    assert.equal(ok.stored, 2);
    assert.equal('error' in ok, false);
  });

  it('5. a wrong key records http 401 and does not advance', () => {
    // New mail is needed: without it nothing is posted and the key is never tried.
    add(world.addThread(), at(310));
    world.props.set('INTAKE_KEY', '0'.repeat(64));
    world.run('forwardNewMail');
    assert.equal(world.cursor(), N + 300);
    assert.equal(stored().size, 34);
    const failed = summary();
    assert.equal(failed.ok, false);
    assert.equal(failed.error, 'http 401');
    assert.throws(() => world.run('setup'), /401/);
    world.props.set('INTAKE_KEY', KEY);
  });

  it('6. sixty new messages go in three batches', () => {
    const thread = world.addThread();
    for (let i = 1; i <= 60; i++) add(thread, at(300 + i * 30));
    const posts = postsDuring(() => world.run('forwardNewMail'));
    assert.equal(posts.length, 3);
    assert.equal(stored().size, 95);
    assert.deepEqual([...stored().keys()].sort(), [...expected].sort());
    assert.equal(world.cursor(), N + 2100);
    const sixty = summary();
    assert.deepEqual([sixty.found, sixty.stored, sixty.duplicate, sixty.batches], [61, 61, 0, 3]);
  });

  it('7. does nothing while the lock is held', () => {
    add(world.addThread(), at(2200));
    world.lockHeld = true;
    const cursor = world.cursor();
    const lastRun = world.props.get('LAST_RUN');
    const searches = world.queries.length;
    const posts = postsDuring(() => world.run('forwardNewMail'));
    assert.equal(posts.length, 0);
    assert.equal(world.queries.length, searches);
    assert.equal(world.cursor(), cursor);
    assert.equal(world.props.get('LAST_RUN'), lastRun);
    assert.equal(stored().size, 95);
    world.lockHeld = false;
  });

  it('status reports cursor, last run and trigger count; setup keeps one trigger and the cursor', () => {
    const cursor = world.cursor();
    world.run('setup');
    assert.equal(world.triggers.length, 1);
    assert.equal(world.cursor(), cursor);
    const result = JSON.parse(JSON.stringify(world.run('status')));
    const shards = [...world.props.keys()].filter((k) => /^SENT_IDS_[0-9]+$/.test(k)).length;
    assert.ok(shards >= 1);
    assert.deepEqual(result, { cursor, lastRun: world.lastRun(), triggers: 1, shards });
    assert.ok(world.logs.at(-1).includes(String(cursor)));
  });

  it('G2. e2e: one message of 5M + 2M characters of 3-byte text is accepted by the real receiver', () => {
    const heavy = add(world.addThread(), at(2300), { plain: '\u0905'.repeat(2000000), html: '\u0905'.repeat(5000000) });
    const posts = postsDuring(() => world.run('forwardNewMail'));
    const run = summary();
    assert.equal(run.ok, true, JSON.stringify(run));
    assert.ok(posts.length >= 1);
    for (const p of posts) assert.ok(Buffer.byteLength(p.options.payload) <= MAX_BATCH_BYTES);
    assert.equal(world.cursor(), N + 2300);
    const saved = read(heavy.id);
    assert.ok(saved.htmlBody.length > 0 && saved.htmlBody.length < 5000000, 'html shrank');
    assert.equal(saved.plainBody.length, 2000000, 'plain kept');
  });

  it('G1. e2e: several 2-byte and 3-byte heavy messages are split and all accepted', () => {
    const thread = world.addThread();
    const ids = [
      add(thread, at(2400), { plain: '\u00e9'.repeat(2000000), html: '\u00e9'.repeat(5000000) }).id,
      add(thread, at(2410), { plain: '\u0905'.repeat(1000000), html: '\u0905'.repeat(3000000) }).id,
      add(thread, at(2420), { plain: '\u00e9'.repeat(2000000), html: '\u0905'.repeat(2000000) }).id,
    ];
    const posts = postsDuring(() => world.run('forwardNewMail'));
    assert.ok(posts.length >= 2, 'split into several posts');
    for (const p of posts) {
      const size = Buffer.byteLength(p.options.payload);
      assert.ok(size <= MAX_BATCH_BYTES && size < RECEIVER_LIMIT, `post of ${size} bytes`);
    }
    for (const id of ids) assert.ok(stored().has(id), id);
    assert.equal(world.cursor(), N + 2420);
    assert.equal(summary().ok, true);
  });
});

describe('forwarder rules (stub transport)', () => {
  const nowSeconds = () => Math.floor(Date.now() / 1000);
  const accept = (url, options) => {
    const ids = options.payload ? JSON.parse(options.payload).messages.map((m) => m.id) : [];
    return { code: 200, body: JSON.stringify({ ok: true, stored: ids, duplicate: [] }) };
  };
  function ready(transport = accept) {
    const world = makeWorld(transport);
    world.props.set('INTAKE_URL', ORIGIN);
    world.props.set('INTAKE_KEY', 'a'.repeat(64));
    world.props.set('CURSOR', String(nowSeconds() - 86400));
    return world;
  }
  const payloads = (world) => world.fetches.map((f) => JSON.parse(f.options.payload).messages);

  it('setup throws without INTAKE_URL or INTAKE_KEY', () => {
    const world = makeWorld(accept);
    assert.throws(() => world.run('setup'), /INTAKE_URL/);
    world.props.set('INTAKE_URL', ORIGIN);
    assert.throws(() => world.run('setup'), /INTAKE_KEY/);
    assert.equal(world.triggers.length, 0);
    assert.equal(world.fetches.length, 0);
  });

  it('records a missing cursor', () => {
    const world = ready();
    world.props.delete('CURSOR');
    world.run('forwardNewMail');
    assert.equal(world.lastRun().ok, false);
    assert.equal(world.lastRun().error, 'no cursor, run setup');
    assert.equal(world.fetches.length, 0);
    assert.equal(world.locked, false);
  });

  it('skips drafts and messages not newer than cursor minus 600', () => {
    const world = ready();
    const cursor = world.cursor();
    const thread = world.addThread();
    world.addMessage(thread, (cursor - 600) * 1000);
    world.addMessage(thread, (cursor + 10) * 1000, { draft: true });
    world.addMessage(thread, (cursor + 20) * 1000, { from: 'operator@example.com' });
    const kept = world.addMessage(thread, (cursor - 599) * 1000);
    world.run('forwardNewMail');
    assert.deepEqual(payloads(world).flat().map((m) => m.id), [kept.id]);
    assert.equal(world.cursor(), cursor, 'never moves backwards');
  });

  it('pages through threads and caps a run at 200 messages, oldest first', () => {
    const world = ready();
    const start = nowSeconds() - 3000;
    for (let i = 0; i < 230; i++) world.addMessage(world.addThread(), (start + i) * 1000);
    world.run('forwardNewMail');
    assert.deepEqual(world.queries.map((q) => q.start), [0, 100, 200]);
    assert.equal(payloads(world).flat().length, 200);
    assert.equal(world.lastRun().batches, 8);
    assert.equal(world.cursor(), start + 199);
  });

  it('a 1100-thread burst is delivered completely, each message once, over several runs', () => {
    const delivered = [];
    const world = ready((url, options) => {
      delivered.push(...JSON.parse(options.payload).messages.map((m) => m.id));
      return accept(url, options);
    });
    const start = nowSeconds() - 3000;
    for (let i = 0; i < 1100; i++) world.addMessage(world.addThread(), (start + i) * 1000);
    for (let run = 0; run < 25 && delivered.length < 1100; run++) world.run('forwardNewMail');
    assert.equal(delivered.length, 1100);
    assert.equal(new Set(delivered).size, 1100);
    assert.ok(world.cursor() >= start + 1099);
  });

  it('truncates bodies and splits batches by JSON size', () => {
    const world = ready();
    const start = nowSeconds() - 3000;
    const thread = world.addThread();
    for (let i = 0; i < 3; i++) {
      world.addMessage(thread, (start + i) * 1000, { plain: 'p'.repeat(2000500), html: 'h'.repeat(5000500) });
    }
    world.run('forwardNewMail');
    const batches = payloads(world);
    assert.deepEqual(batches.map((b) => b.length), [2, 1]);
    assert.equal(batches[0][0].plainBody.length, 2000000);
    assert.equal(batches[0][0].htmlBody.length, 5000000);
    for (const f of world.fetches) assert.ok(Buffer.byteLength(f.options.payload) <= MAX_BATCH_BYTES);
  });

  it('G2. shrinks a single message that is over the byte limit, html first, and keeps order', () => {
    const world = ready();
    const start = nowSeconds() - 3000;
    const thread = world.addThread();
    world.addMessage(thread, start * 1000);
    // Quotes double in JSON: html is 10,000,000 bytes, plain 12,000,000 bytes (control characters take 6).
    world.addMessage(thread, (start + 1) * 1000, { plain: '\u0001'.repeat(2000000), html: '"'.repeat(5600000) });
    world.addMessage(thread, (start + 2) * 1000);
    world.run('forwardNewMail');
    const sizes = world.fetches.map((f) => Buffer.byteLength(f.options.payload));
    for (const size of sizes) assert.ok(size <= MAX_BATCH_BYTES, `post of ${size} bytes`);
    const all = payloads(world).flat();
    assert.equal(all.length, 3);
    assert.deepEqual(all.map((m) => m.receivedAt), [...all.map((m) => m.receivedAt)].sort());
    const big = all[1];
    assert.equal(big.plainBody.length, 2000000, 'plain is untouched while html can still shrink');
    assert.ok(big.htmlBody.length > 0 && big.htmlBody.length < 5000000);
    assert.equal(world.lastRun().ok, true);
  });

  it('G2. a surrogate pair is never split by clipping or shrinking', () => {
    const world = ready();
    const thread = world.addThread();
    // 'a' + 2,600,000 pairs is 5,200,001 units: the 5,000,000 clip lands inside a pair.
    world.addMessage(thread, (nowSeconds() - 100) * 1000, {
      plain: '\u0001'.repeat(2000000), html: 'a' + '\u{1F600}'.repeat(2600000),
    });
    world.run('forwardNewMail');
    const [m] = payloads(world).flat();
    const lone = /[\ud800-\udbff](?![\udc00-\udfff])|(?<![\ud800-\udbff])[\udc00-\udfff]/;
    assert.equal(lone.test(m.htmlBody), false);
    assert.equal(lone.test(m.plainBody), false);
    assert.ok(Buffer.byteLength(world.fetches[0].options.payload) <= MAX_BATCH_BYTES);
    assert.equal(m.plainBody.length, 2000000);
  });

  it('G1. sizes batches in bytes: 2-byte and 3-byte text splits so no POST exceeds the limit', () => {
    const world = ready();
    const start = nowSeconds() - 3000;
    const thread = world.addThread();
    for (let i = 0; i < 4; i++) {
      world.addMessage(thread, (start + i) * 1000, { plain: '\u00e9'.repeat(1500000), html: '\u0905'.repeat(2000000) });
    }
    world.run('forwardNewMail');
    assert.ok(world.fetches.length >= 2);
    for (const f of world.fetches) {
      assert.ok(Buffer.byteLength(f.options.payload) <= MAX_BATCH_BYTES, 'post over the byte limit');
    }
    assert.equal(payloads(world).flat().length, 4);
    assert.equal(world.lastRun().ok, true);
  });

  it('G3. setup rejects a non-https INTAKE_URL before any fetch', () => {
    for (const url of ['http://127.0.0.1:8790', 'http://mail-intake.test', 'mail-intake.test', 'ftp://mail-intake.test']) {
      const world = ready();
      world.props.set('INTAKE_URL', url);
      assert.throws(() => world.run('setup'), /https/, url);
      assert.equal(world.fetches.length, 0, url);
      assert.equal(world.triggers.length, 0, url);
    }
  });

  it('G3. a trailing slash on INTAKE_URL is stripped for setup and for posts', () => {
    const world = ready();
    world.props.set('INTAKE_URL', `${ORIGIN}//`);
    world.run('setup');
    assert.equal(world.fetches[0].url, `${ORIGIN}/mail-intake/v1/health`);
    world.addMessage(world.addThread(), (nowSeconds() - 100) * 1000);
    world.run('forwardNewMail');
    assert.equal(world.fetches[1].url, `${ORIGIN}/mail-intake/v1/messages`);
  });

  it('G3. forwardNewMail never posts to a non-https INTAKE_URL changed after setup', () => {
    for (const url of ['http://mail-intake.test', 'mail-intake.test', '']) {
      const world = ready();
      world.props.set('INTAKE_URL', url);
      const cursor = world.cursor();
      world.addMessage(world.addThread(), (nowSeconds() - 100) * 1000);
      world.run('forwardNewMail');
      assert.equal(world.fetches.length, 0, url);
      assert.equal(world.lastRun().ok, false, url);
      assert.match(world.lastRun().error, /https/, url);
      assert.equal(world.cursor(), cursor, url);
    }
  });

  it('G2. a heavy body whose pair boundary falls on the shrink cut never leaves half a pair', () => {
    // Every shrink cut length is tried against both parities by varying the html prefix.
    const lone = /[\ud800-\udbff](?![\udc00-\udfff])|(?<![\ud800-\udbff])[\udc00-\udfff]/;
    for (const prefix of ['', 'a']) {
      const world = ready();
      world.addMessage(world.addThread(), (nowSeconds() - 100) * 1000, {
        plain: '\u0001'.repeat(2000000), html: prefix + '\u{1F600}'.repeat(2499999),
      });
      world.run('forwardNewMail');
      const [m] = payloads(world).flat();
      assert.ok(m.htmlBody.length < 4999998, 'shrink happened');
      assert.equal(lone.test(m.htmlBody), false, `prefix ${JSON.stringify(prefix)}`);
    }
  });

  it('clamps header fields to the receiver limits so one message cannot block the queue', () => {
    const world = ready();
    world.addMessage(world.addThread({ labels: Array(60).fill('l'.repeat(300)) }), (nowSeconds() - 100) * 1000, {
      to: 't'.repeat(9000), cc: 'c'.repeat(9000), replyTo: 'r'.repeat(9000), subject: 's'.repeat(9000),
      from: 'f'.repeat(9000),
      attachments: Array(120).fill({ name: 'n'.repeat(900), contentType: 'c'.repeat(900), size: 1 }),
    });
    world.run('forwardNewMail');
    const [m] = payloads(world)[0];
    assert.deepEqual([m.from.length, m.to.length, m.cc.length, m.replyTo.length, m.subject.length], [4000, 4000, 4000, 4000, 2000]);
    assert.equal(m.labels.length, 50);
    assert.equal(m.labels[0].length, 200);
    assert.ok(m.labels.includes('INBOX'));
    assert.equal(m.attachments.length, 100);
    assert.deepEqual([m.attachments[0].name.length, m.attachments[0].contentType.length], [500, 200]);
  });

  it('stops on a failed batch, keeping the progress of earlier batches', () => {
    let calls = 0;
    const world = ready((url, options) => (++calls === 2 ? { code: 200, body: '{"ok":false}' } : accept(url, options)));
    const start = nowSeconds() - 3000;
    const thread = world.addThread();
    for (let i = 0; i < 60; i++) world.addMessage(thread, (start + i) * 1000);
    world.run('forwardNewMail');
    assert.equal(world.fetches.length, 2);
    assert.equal(world.cursor(), start + 24);
    const run = world.lastRun();
    assert.deepEqual([run.ok, run.stored, run.batches, run.error], [false, 25, 1, 'http 200']);
  });

  it('starts no new batch after 270 seconds', () => {
    let world;
    world = ready((url, options) => {
      vm.runInContext('__clock += 280000', world.context);
      return accept(url, options);
    });
    vm.runInContext('var __clock = Date.now(); Date.now = function () { return __clock; };', world.context);
    const start = nowSeconds() - 3000;
    const thread = world.addThread();
    for (let i = 0; i < 60; i++) world.addMessage(thread, (start + i) * 1000);
    world.run('forwardNewMail');
    assert.equal(world.fetches.length, 1);
    assert.equal(world.cursor(), start + 24);
    assert.equal(world.lastRun().batches, 1);
  });

  it('records a Gmail failure and releases the lock', () => {
    const world = ready();
    vm.runInContext("GmailApp.search = function () { throw new Error('Service invoked too many times'); };", world.context);
    const cursor = world.cursor();
    world.run('forwardNewMail');
    assert.equal(world.lastRun().ok, false);
    assert.equal(world.lastRun().error, 'Service invoked too many times');
    assert.equal(world.cursor(), cursor);
    assert.equal(world.locked, false);
  });
});

// ---------------------------------------------------------------------------
// Cursor redesign: bursts, backlogs, late mail, sent-id shards, slow collection.
// ---------------------------------------------------------------------------

/** A receiver that behaves like the real one: stores an id once, then reports duplicate. */
function stubReceiver() {
  const seen = new Set();
  const tally = { stored: 0, duplicate: 0, posts: 0 };
  const transport = (url, options) => {
    if (!options.payload) return { code: 200, body: '{"ok":true}' };
    tally.posts++;
    const stored = [];
    const duplicate = [];
    for (const m of JSON.parse(options.payload).messages) {
      if (seen.has(m.id)) duplicate.push(m.id); else { seen.add(m.id); stored.push(m.id); }
    }
    tally.stored += stored.length;
    tally.duplicate += duplicate.length;
    return { code: 200, body: JSON.stringify({ ok: true, stored, duplicate }) };
  };
  return { seen, tally, transport };
}

describe('forwarder cursor: bursts, backlogs and shards', () => {
  const nowSec = () => Math.floor(Date.now() / 1000);
  const DAY = 86400;
  const shardKeys = (world) => [...world.props.keys()].filter((k) => /^SENT_IDS_[0-9]+$/.test(k));
  function ready(transport, cursor) {
    const world = makeWorld(transport);
    world.props.set('INTAKE_URL', ORIGIN);
    world.props.set('INTAKE_KEY', 'a'.repeat(64));
    world.props.set('CURSOR', String(cursor));
    return world;
  }
  /** Adds one single-message thread per entry of `seconds` (fractional allowed). */
  const addAll = (world, seconds) => seconds.map((sec) => world.addMessage(world.addThread(), Math.floor(sec * 1000)));

  describe('with the real receiver', () => {
    const KEY = crypto.randomBytes(32).toString('hex');
    let home;
    let proc;
    let rport;
    const tally = { stored: 0, duplicate: 0 };
    let world;

    before(async () => {
      home = fs.mkdtempSync(path.join(os.tmpdir(), 'mail-intake-e2e-'));
      fs.mkdirSync(path.join(home, 'mail-intake'), { recursive: true });
      fs.writeFileSync(path.join(home, 'mail-intake', 'key'), KEY);
      proc = spawn(process.execPath, [RECEIVER], {
        cwd: home,
        env: { ...process.env, PA_HOME: home, HOME: home, USERPROFILE: home, MAIL_INTAKE_PORT: '0' },
        stdio: ['ignore', 'pipe', 'pipe'],
      });
      proc.done = new Promise((resolve) => proc.on('close', resolve));
      let out = '';
      proc.stderr.on('data', () => {});
      rport = await new Promise((resolve, reject) => {
        const timer = setTimeout(() => { proc.kill(); reject(new Error('receiver did not start')); }, 5000);
        proc.stdout.on('data', (d) => {
          out += d;
          const m = out.match(/mail-intake listening (\d+)\r?\n/);
          if (m) { clearTimeout(timer); resolve(Number(m[1])); }
        });
      });
    });

    after(async () => {
      if (proc) { proc.kill(); await proc.done; }
      if (home) fs.rmSync(home, { recursive: true, force: true });
    });

    const transport = (url, options) => {
      const result = JSON.parse(execFileSync(
        process.execPath,
        [POST, url.replace(ORIGIN, `http://127.0.0.1:${rport}`), KEY, options.method || 'get'],
        { input: options.payload || '', encoding: 'utf8', stdio: ['pipe', 'pipe', 'pipe'], timeout: 40000 },
      ));
      if (options.payload && result.code === 200) {
        const body = JSON.parse(result.body);
        tally.stored += body.stored.length;
        tally.duplicate += body.duplicate.length;
      }
      return result;
    };
    const files = () => {
      const root = path.join(home, 'mail-intake', 'messages');
      if (!fs.existsSync(root)) return [];
      return fs.readdirSync(root, { recursive: true }).map(String).filter((f) => f.endsWith('.json')).map((f) => path.basename(f, '.json'));
    };
    const reset = (cursor) => {
      fs.rmSync(path.join(home, 'mail-intake', 'messages'), { recursive: true, force: true });
      tally.stored = 0;
      tally.duplicate = 0;
      world = ready(transport, cursor);
    };

    it('T1. a burst of 450 messages in 120 s is stored exactly once within 3 runs', () => {
      const now = nowSec();
      reset(now - 301);
      const messages = addAll(world, Array.from({ length: 450 }, (_, i) => now - 300 + (i * 120) / 450));
      let runs = 0;
      while (runs < 3 && tally.stored < 450) { world.run('forwardNewMail'); runs++; }
      assert.equal(world.lastRun().ok, true);
      assert.equal(tally.stored, 450, `stored after ${runs} runs`);
      assert.equal(tally.duplicate, 0, 'the sent-id memory keeps the overlap from being re-sent');
      assert.deepEqual(files().sort(), messages.map((m) => m.id).sort());
      assert.equal(world.cursor(), Math.floor(messages.at(-1).ms / 1000));
    });

    it('T2. a 2500-message backlog over 10 days is stored exactly once; the cursor never passes an unsent message', () => {
      const now = nowSec();
      reset(now - 11 * DAY);
      const messages = addAll(world, Array.from({ length: 2500 }, (_, i) => now - 10 * DAY + Math.floor((i * 9.9 * DAY) / 2500)));
      const secOf = new Map(messages.map((m) => [m.id, Math.floor(m.ms / 1000)]));
      const delivered = new Set();
      let runs = 0;
      let previous = world.cursor();
      // Windows hold at most 250 threads, so about 14 runs are needed; 20 is the asserted bound.
      while (runs < 20 && delivered.size < 2500) {
        const before = world.fetches.length;
        world.run('forwardNewMail');
        runs++;
        for (const f of world.fetches.slice(before)) for (const m of JSON.parse(f.options.payload).messages) delivered.add(m.id);
        assert.equal(world.lastRun().ok, true);
        assert.ok(world.cursor() >= previous, 'cursor never moves back');
        previous = world.cursor();
        for (const [id, sec] of secOf) if (!delivered.has(id)) assert.ok(sec >= world.cursor(), `run ${runs}: cursor passed unsent ${id}`);
      }
      assert.equal(delivered.size, 2500, `delivered after ${runs} runs`);
      assert.equal(tally.stored, 2500);
      assert.equal(files().length, 2500);
      assert.ok(world.cursor() >= secOf.get(messages.at(-1).id));
    });
  });

  it('T3. a message older than the cursor that appears late is sent by the next run, once', () => {
    const rec = stubReceiver();
    const now = nowSec();
    const world = ready(rec.transport, now - 3000);
    addAll(world, [now - 1000, now - 900, now - 800]);
    world.run('forwardNewMail');
    assert.equal(rec.tally.stored, 3);
    assert.equal(world.cursor(), now - 800);
    const late = world.addMessage(world.addThread(), (now - 1100) * 1000);
    const posts = world.fetches.length;
    world.run('forwardNewMail');
    const sent = world.fetches.slice(posts).flatMap((f) => JSON.parse(f.options.payload).messages.map((m) => m.id));
    assert.deepEqual(sent, [late.id], 'only the late message is posted; the overlap is not re-sent');
    assert.equal(rec.tally.stored, 4);
    assert.equal(rec.tally.duplicate, 0);
    assert.equal(world.cursor(), now - 800, 'the cursor does not move back');
    world.run('forwardNewMail');
    assert.equal(rec.tally.posts, 2);
  });

  it('T4. a 3-day gap between two clusters that exceed MAX_THREADS: never stalls, each message once', () => {
    const rec = stubReceiver();
    const now = nowSec();
    const world = ready(rec.transport, now - 6 * DAY);
    addAll(world, Array.from({ length: 1500 }, (_, i) => now - 5 * DAY + i * 2.4));
    const b = addAll(world, Array.from({ length: 1500 }, (_, i) => now - 1.5 * DAY + i * 2.4));
    const newest = Math.floor(b.at(-1).ms / 1000);
    let runs = 0;
    while (runs < 80 && !(rec.tally.stored === 3000 && world.cursor() >= newest)) {
      const before = world.cursor();
      world.run('forwardNewMail');
      runs++;
      assert.equal(world.lastRun().ok, true);
      assert.ok(world.cursor() > before, `run ${runs}: cursor did not move (${JSON.stringify(world.lastRun())})`);
    }
    assert.equal(rec.tally.stored, 3000, `after ${runs} runs`);
    assert.equal(rec.tally.duplicate, 0);
    assert.ok(world.cursor() >= newest);
  });

  it('T5. migration: a deployment with only a CURSOR property works and creates shards', () => {
    const rec = stubReceiver();
    const now = nowSec();
    const world = ready(rec.transport, now - 1000);
    assert.deepEqual(shardKeys(world), []);
    const [older, fresh1, fresh2] = addAll(world, [now - 1300, now - 600, now - 500]);
    world.run('forwardNewMail');
    assert.equal(world.lastRun().ok, true);
    assert.equal(rec.tally.stored, 3, 'the normal overlap (one message dated before the cursor) is re-sent once');
    assert.ok(rec.seen.has(older.id) && rec.seen.has(fresh1.id) && rec.seen.has(fresh2.id));
    assert.deepEqual(shardKeys(world), ['SENT_IDS_0']);
    for (const id of [fresh1.id, fresh2.id]) assert.ok(world.props.get('SENT_IDS_0').includes(`${id},`));
    world.run('forwardNewMail');
    assert.equal(rec.tally.posts, 1, 'the second run posts nothing');
  });

  it('T6. more ids in the overlap than 40 shards hold: the oldest are dropped, values stay small, the run progresses', () => {
    const rec = stubReceiver();
    const now = nowSec();
    const cursor = now - 100;
    const world = ready(rec.transport, cursor);
    const ids = Array.from({ length: 11685 }, (_, i) => `seed${String(i).padStart(12, '0')}`);
    const entry = (i) => `${ids[i]},${cursor - 598 + Math.floor((i * 598) / ids.length)};`;
    for (let shard = 0; shard < 41; shard++) {
      let value = '';
      for (let i = shard * 285; i < (shard + 1) * 285; i++) value += entry(i);
      world.props.set(`SENT_IDS_${shard}`, value);
    }
    const fresh = world.addMessage(world.addThread(), (cursor + 1) * 1000);
    world.run('forwardNewMail');
    assert.equal(world.lastRun().ok, true, JSON.stringify(world.lastRun()));
    assert.ok(rec.seen.has(fresh.id));
    assert.equal(world.cursor(), cursor + 1);
    assert.equal(shardKeys(world).length, 40);
    assert.equal(world.props.has('SENT_IDS_40'), false, 'the unused shard key is deleted');
    for (const [name, value] of world.props) assert.ok(value.length <= 9000, `${name} is ${value.length} characters`);
    const kept = shardKeys(world).map((k) => world.props.get(k)).join('');
    assert.equal(kept.includes(`${ids[0]},`), false, 'the oldest entry was dropped');
    assert.ok(kept.includes(`${ids.at(-1)},`), 'the newest seeded entry was kept');
    assert.ok(kept.includes(`${fresh.id},`), 'the new message is remembered');
  });

  it('T7. counting a truncated window never calls getMessages(); only the final window is read', () => {
    const rec = stubReceiver();
    const now = nowSec();
    const world = ready(rec.transport, now - 6000);
    addAll(world, Array.from({ length: 1500 }, (_, i) => now - 5400 + i * 2.4));
    world.run('forwardNewMail');
    const run = world.lastRun();
    assert.equal(run.ok, true);
    assert.ok(run.narrowed > 0, 'the 1500-thread window was narrowed');
    const lo = now - 6000 - 600;
    const inFinal = world.threads.filter((t) => t.messages.some((m) => m.ms / 1000 > lo && m.ms / 1000 < run.windowEnd)).length;
    assert.equal(world.getMessagesCalls, inFinal, 'one getMessages() per thread of the final window, none while counting');
    assert.ok(world.queries.length > 10, 'several counting passes happened');
  });

  it('T8. collection that overruns half the run time sends nothing, shrinks WINDOW_SPAN, and loses nothing', () => {
    const rec = stubReceiver();
    const now = nowSec();
    const world = ready(rec.transport, now - 4 * 3600);
    vm.runInContext('var __clock = Date.now(); Date.now = function () { return __clock; };', world.context);
    // 5 s of fake time per getMessages(): more than 27 threads overrun MAX_RUN_MILLIS / 2 (135 s).
    world.onGetMessages = () => vm.runInContext('__clock += 5000', world.context);
    const messages = addAll(world, Array.from({ length: 200 }, (_, i) => now - 3 * 3600 + i * 40));
    const secOf = new Map(messages.map((m) => [m.id, Math.floor(m.ms / 1000)]));
    const newest = Math.max(...secOf.values());
    let runs = 0;
    let timeouts = 0;
    let lastSpan = Infinity;
    while (runs < 150 && !(rec.tally.stored === 200 && world.cursor() >= newest)) {
      const before = { cursor: world.cursor(), posts: world.fetches.length };
      world.run('forwardNewMail');
      runs++;
      assert.equal(world.lastRun().ok, true, JSON.stringify(world.lastRun()));
      if (world.props.has('WINDOW_SPAN')) {
        timeouts++;
        assert.equal(world.cursor(), before.cursor, 'a slow collection leaves the cursor alone');
        assert.equal(world.fetches.length, before.posts, 'a slow collection sends nothing');
        const span = Number(world.props.get('WINDOW_SPAN'));
        assert.ok(span < lastSpan, 'WINDOW_SPAN shrinks while collection stays slow');
        lastSpan = span;
      } else {
        lastSpan = Infinity;
      }
      for (const [id, sec] of secOf) if (!rec.seen.has(id)) assert.ok(sec >= world.cursor(), `run ${runs}: cursor passed uncollected ${id}`);
    }
    assert.ok(timeouts >= 1, 'the slow-collection path ran');
    assert.equal(rec.tally.stored, 200, `after ${runs} runs`);
    assert.equal(rec.tally.duplicate, 0);
    assert.equal(world.props.has('WINDOW_SPAN'), false, 'WINDOW_SPAN is cleared once a window completes');
  });

  it('V1. after a burst that leaves 1000+ threads in the overlap, mail arriving later is still delivered', () => {
    const rec = stubReceiver();
    const now = nowSec();
    const world = ready(rec.transport, now - 4001);
    // 1100 threads in 300 s: once delivered, the 600 s overlap behind the cursor holds them all.
    addAll(world, Array.from({ length: 1100 }, (_, i) => now - 4000 + (i * 300) / 1100));
    let runs = 0;
    while (runs < 30 && rec.tally.stored < 1100) {
      world.run('forwardNewMail');
      runs++;
      for (const t of world.threads) {
        const m = t.messages[0];
        if (!rec.seen.has(m.id)) assert.ok(Math.floor(m.ms / 1000) >= world.cursor(), `run ${runs}: cursor passed unsent ${m.id}`);
      }
    }
    assert.equal(rec.tally.stored, 1100, `burst stored after ${runs} runs`);
    const [later] = addAll(world, [now - 60]);
    for (let i = 0; i < 10 && !rec.seen.has(later.id); i++) world.run('forwardNewMail');
    assert.equal(world.lastRun().ok, true, JSON.stringify(world.lastRun()));
    assert.ok(rec.seen.has(later.id), `mail after the burst was never delivered; cursor stuck at now-${now - world.cursor()} (${JSON.stringify(world.lastRun())})`);
    assert.equal(rec.tally.duplicate, 0);
  });
});
