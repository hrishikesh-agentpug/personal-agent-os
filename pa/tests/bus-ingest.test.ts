// P7 (SPEC §5 P7; PLAN §4.7, §10 scenario 6): the cross-machine link — the
// inbound gate, receipts, outbox, outbound send and receiver install. R2: the
// module is reached through an any-typed namespace so the red is a runtime
// failure. Every test isolates PA_HOME to a mkdtemp; ssh is a spy, never real.
import './test-env-guard.js';
import { describe, it, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { mkdir, readdir, readFile, writeFile, stat } from 'fs/promises';
import { existsSync, mkdtempSync, readFileSync, rmSync, statSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import Database from 'better-sqlite3';
import { createTempPaHome, cleanup } from './helpers.js';
import { listBusMessages, markBusRead, ackBusMessage, _resetBusQueueForTest } from '../src/lib/bus-queue.js';
import { isLogOnlyAlertFamily } from '../src/lib/alert-demotion.js';
import { resetTenantRoleCacheForTest } from '../src/lib/voice-inbox-ledger.js';
import { FAKE_SLACK_BOT_SHORT } from './support/fake-secrets.js';

const BODY_MARK = 'ZZ-BODY-MARKER-do-not-leak';
let home: string;

beforeEach(async () => {
  home = await createTempPaHome();
  _resetBusQueueForTest();
  resetTenantRoleCacheForTest();
});
afterEach(async () => {
  _resetBusQueueForTest();
  await cleanup(home);
});

// R2: a non-literal specifier keeps tsc from resolving the (not yet written)
// module, so the red is a runtime failure, never a stub in dist.
const INGEST_SPEC = '../src/lib/bus-ingest.js';
async function ingest(): Promise<any> {
  const mod: any = await import(INGEST_SPEC);
  return mod;
}

const MACHINES = {
  version: 2,
  machines: {
    mac: { profile: 'work', self: true },
    win: { profile: 'personal', route: { host: '100.64.0.9', user: 'example-user', keyPath: '/nonexistent/key', knownHosts: '/nonexistent/kh' } },
  },
};

async function writeMachines(doc: unknown = MACHINES): Promise<void> {
  await mkdir(join(home, 'bus'), { recursive: true });
  await writeFile(join(home, 'bus', 'machines.json'), JSON.stringify(doc), 'utf8');
}

let seq = 0;
function newId(): string {
  seq += 1;
  return `bus-${(0xabc000000000 + seq).toString(16).padStart(12, '0')}`;
}

function wire(over: Record<string, unknown> = {}): Record<string, any> {
  return {
    id: newId(),
    from: 'win/claude@pa-framework#123',
    to: 'mac/claude@pa-framework#456',
    ts: new Date().toISOString(),
    hops: 0,
    reply_to: null,
    body: `hello ${BODY_MARK}`,
    hash: 'x',
    sender_profile: 'personal',
    class: 'coordination',
    kind: 'message',
    ...over,
  };
}

async function drop(env: Record<string, any>, peer = 'win'): Promise<string> {
  const dir = join(home, 'bus', 'spool', peer);
  await mkdir(dir, { recursive: true });
  await writeFile(join(dir, env.id), JSON.stringify(env), 'utf8');
  return env.id;
}

interface Spy {
  ssh: Array<{ argv: string[]; stdin: string }>;
  pages: Array<{ subject: string; body: string; opts: any }>;
  deps: any;
}

function spy(over: { sshFail?: boolean; exists?: (local: string, kind: string) => boolean; nowFn?: () => number } = {}): Spy {
  const s: Spy = { ssh: [], pages: [], deps: {} };
  s.deps = {
    sshRunFn: async (argv: string[], stdin: string) => {
      s.ssh.push({ argv, stdin });
      if (over.sshFail) throw new Error('bus ssh transport: Connection refused');
    },
    notifyFn: async (subject: string, body: string, opts: any) => {
      s.pages.push({ subject, body, opts });
      return { sent: true, suppressed: false };
    },
    addresseeExistsFn: async (local: string, kind: string) => (over.exists ? over.exists(local, kind) : true),
    senderProfileFn: () => 'work',
    ...(over.nowFn ? { nowFn: over.nowFn } : {}),
  };
  return s;
}

const CTX = () => ({ now: Date.now(), everyMs: 30_000 });

async function ledgerLines(): Promise<any[]> {
  try {
    return (await readFile(join(home, 'bus', 'ledger.jsonl'), 'utf8')).split('\n').filter(Boolean).map((l) => JSON.parse(l));
  } catch {
    return [];
  }
}
async function outboxLines(): Promise<any[]> {
  try {
    return (await readFile(join(home, 'bus', 'outbox.jsonl'), 'utf8')).split('\n').filter(Boolean).map((l) => JSON.parse(l));
  } catch {
    return [];
  }
}
async function topLevel(): Promise<string[]> {
  return (await readdir(home)).sort();
}

const REFUSAL_CASES: Array<[string, (e: Record<string, any>) => Record<string, any>, string]> = [
  ['bad-shape', (e) => ({ ...e, kind: 'bogus' }), 'bad-shape'],
  ['bad-origin', (e) => ({ ...e, from: 'other/claude@x#1' }), 'bad-origin'],
  ['profile-mismatch', (e) => ({ ...e, sender_profile: 'work' }), 'profile-mismatch'],
  ['missing-tags', (e) => { const { class: _c, ...r } = e; return r; }, 'missing-tags'],
  ['oversize', (e) => ({ ...e, body: 'x'.repeat(8193) }), 'oversize'],
  ['class-denied', (e) => ({ ...e, class: 'memory' }), 'class-denied'],
  ['unknown-addressee', (e) => ({ ...e, to: 'mac/topic:nope' }), 'unknown-addressee'],
  ['secret-pattern', (e) => ({ ...e, body: `use ${FAKE_SLACK_BOT_SHORT} to post` }), 'secret-pattern'],
];

describe('runBusIngest: the inbound gate', () => {
  for (const [name, mutate, code] of REFUSAL_CASES) {
    it(`refuses ${name}: quarantine, ledger, receipt in the outbox, one page, nothing outside bus/`, async () => {
      const m = await ingest();
      await writeMachines();
      const before = await topLevel();
      const s = spy({ sshFail: true });
      const env = mutate(wire());
      const id = await drop(env);
      await m.runBusIngest(CTX(), s.deps);

      const q = JSON.parse(await readFile(join(home, 'bus', 'quarantine', `${id}.json`), 'utf8'));
      assert.equal(q.code, code);
      assert.equal(q.peer, 'win');
      const led = (await ledgerLines()).filter((l) => l.id === id && l.dir === 'in');
      assert.equal(led.length, 1);
      assert.equal(led[0].state, 'refused');
      assert.equal(led[0].reason, code);
      assert.equal('body' in led[0], false);
      const box = await outboxLines();
      assert.equal(box.length, 1, 'the receipt waits in the outbox (ssh is down)');
      assert.equal(box[0].peer, 'win');
      assert.equal(box[0].receipt.kind, 'receipt');
      assert.equal(box[0].receipt.re, id);
      assert.equal(box[0].receipt.state, 'refused');
      assert.equal(box[0].receipt.reason, code);
      assert.equal(box[0].receipt.from, 'mac/pa:bus');
      assert.equal(box[0].receipt.sender_profile, 'work');
      assert.equal(box[0].attempts, 1);
      assert.equal(s.pages.length, 1);
      assert.equal(s.pages[0].subject, 'A message from the other computer was refused');
      assert.equal(s.pages[0].opts.dedupKey, `bus-refused:win:${code}`);
      assert.equal(s.pages[0].opts.dedupWindowMs, 3_600_000);
      assert.match(s.pages[0].body, /^From: win \(personal\)$/m);
      assert.match(s.pages[0].body, new RegExp(`^Message: ${id}$`, 'm'));
      assert.match(s.pages[0].body, new RegExp(`^Reason: ${code}$`, 'm'));
      assert.equal(existsSync(join(home, 'queues')), false, 'no queue file anywhere');
      const after = await topLevel();
      const extra = after.filter((x) => !before.includes(x));
      assert.deepEqual(extra, [], 'nothing was added to the home outside the existing bus/');
      assert.equal(after.includes('queues'), false);
      assert.equal(existsSync(join(home, 'bus', 'spool', 'win', id)), false, 'the spool file is consumed');
    });
  }

  it('an unparsable spool file is quarantined as bad-shape with a receipt for the file-name id', async () => {
    const m = await ingest();
    await writeMachines();
    const s = spy();
    const id = newId();
    await mkdir(join(home, 'bus', 'spool', 'win'), { recursive: true });
    await writeFile(join(home, 'bus', 'spool', 'win', id), '{not json', 'utf8');
    await m.runBusIngest(CTX(), s.deps);
    const q = JSON.parse(await readFile(join(home, 'bus', 'quarantine', `${id}.json`), 'utf8'));
    assert.equal(q.code, 'bad-shape');
    const sent = s.ssh.map((c) => JSON.parse(c.stdin));
    assert.equal(sent.length, 1);
    assert.equal(sent[0].re, id);
    assert.equal(sent[0].reason, 'bad-shape');
  });

  it('an envelope the fence allows but a queue cannot store (offset ts, blank body) is refused as bad-shape, never left in the spool', async () => {
    const m = await ingest();
    await writeMachines();
    const s = spy({ sshFail: true });
    const a = await drop(wire({ ts: '2026-11-30T08:00:00+00:00' }));
    const b = await drop(wire({ ts: '2026-11-30T08:00:00.123456Z' }));
    const c = await drop(wire({ body: '   ' }));
    await m.runBusIngest(CTX(), s.deps);
    for (const id of [a, b, c]) {
      assert.equal(existsSync(join(home, 'bus', 'spool', 'win', id)), false, `${id} must not stay in the spool`);
      const led = (await ledgerLines()).filter((l) => l.id === id && l.dir === 'in');
      assert.equal(led.length, 1);
      assert.equal(led[0].state, 'refused');
      assert.equal(led[0].reason, 'bad-shape');
    }
    assert.equal((await outboxLines()).filter((e) => e.receipt.state === 'refused').length, 3);
    assert.equal(existsSync(join(home, 'queues')), false);
  });

  it('a spool file over 65536 bytes is quarantined as oversize without being parsed', async () => {
    const m = await ingest();
    await writeMachines();
    const s = spy();
    const id = newId();
    await mkdir(join(home, 'bus', 'spool', 'win'), { recursive: true });
    await writeFile(join(home, 'bus', 'spool', 'win', id), 'x'.repeat(65537), 'utf8');
    await m.runBusIngest(CTX(), s.deps);
    const q = JSON.parse(await readFile(join(home, 'bus', 'quarantine', `${id}.json`), 'utf8'));
    assert.equal(q.code, 'oversize');
    assert.equal(existsSync(join(home, 'queues')), false);
  });

  it('accepts a good envelope: origin, qualified from, hops+1, ledger, accepted receipt', async () => {
    const m = await ingest();
    await writeMachines();
    const s = spy({ sshFail: true });
    const env = wire();
    const id = await drop(env);
    const res = await m.runBusIngest(CTX(), s.deps);
    assert.ok(res.touched >= 1);
    const stored = await listBusMessages('claude@pa-framework#456');
    assert.equal(stored.length, 1);
    const e: any = stored[0];
    assert.equal(e.id, id);
    assert.equal(e.to, 'claude@pa-framework#456');
    assert.equal(e.from, 'win/claude@pa-framework#123');
    assert.equal(e.hops, 1);
    assert.equal(e.body, env.body);
    assert.equal(e.sender_profile, 'personal');
    assert.equal(e.class, 'coordination');
    assert.equal(e.origin.machine, 'win');
    assert.equal(e.origin.profile, 'personal');
    assert.ok(Number.isFinite(Date.parse(e.origin.acceptedAt)));
    assert.equal('kind' in e, false, 'a queue never holds a kind field from a receipt');
    const led = (await ledgerLines()).filter((l) => l.id === id && l.dir === 'in');
    assert.equal(led.length, 1);
    assert.equal(led[0].state, 'accepted');
    assert.equal(led[0].deliveredTo, 'claude@pa-framework#456');
    assert.equal(Object.keys(led[0]).slice(0, 6).join(','), 'ts,id,dir,peer,state,reason');
    const box = await outboxLines();
    assert.equal(box[0].receipt.state, 'accepted');
    assert.equal(box[0].receipt.re, id);
    assert.equal(s.pages.length, 0, 'no page for an accepted message');
  });

  it('the same file again resends a duplicate receipt and queues nothing twice', async () => {
    const m = await ingest();
    await writeMachines();
    const s = spy();
    const env = wire();
    await drop(env);
    await m.runBusIngest(CTX(), s.deps);
    s.ssh.length = 0;
    await drop(env);
    await m.runBusIngest(CTX(), s.deps);
    assert.equal((await listBusMessages('claude@pa-framework#456')).length, 1);
    const sent = s.ssh.map((c) => JSON.parse(c.stdin));
    assert.equal(sent.length, 1);
    assert.equal(sent[0].re, env.id);
    assert.equal(sent[0].reason, 'duplicate');
    assert.equal(sent[0].state, 'accepted');
    assert.equal((await ledgerLines()).filter((l) => l.dir === 'in' && l.state === 'accepted').length, 1);
  });

  it('the 61st envelope in an hour is rate-limited', async () => {
    const m = await ingest();
    await writeMachines();
    const s = spy();
    for (let i = 0; i < 61; i++) await drop(wire({ body: `m${i}`, to: `mac/box${i}@repo#1` }));
    await m.runBusIngest(CTX(), s.deps);
    const led = await ledgerLines();
    assert.equal(led.filter((l) => l.dir === 'in' && l.state === 'accepted').length, 60);
    const refused = led.filter((l) => l.dir === 'in' && l.state === 'refused');
    assert.equal(refused.length, 1);
    assert.equal(refused[0].reason, 'rate-limited');
    assert.equal(s.pages.filter((p) => p.subject === 'A message from the other computer was refused').length, 1);
  });

  it('wave: quarantine writes are capped at 60 per peer per hour; every refusal is still ledgered and answered', async () => {
    const m = await ingest();
    await writeMachines();
    const s = spy({ sshFail: true });
    for (let i = 0; i < 61; i++) await drop(wire({ body: `m${i}`, class: 'memory' }));
    await m.runBusIngest(CTX(), s.deps);
    const refused = (await ledgerLines()).filter((l) => l.dir === 'in' && l.state === 'refused');
    assert.equal(refused.length, 61);
    assert.equal((await outboxLines()).filter((o) => o.receipt.state === 'refused').length, 61);
    const quarantined = (await readdir(join(home, 'bus', 'quarantine'))).filter((f) => f.endsWith('.json'));
    assert.equal(quarantined.length, 60);
    assert.deepEqual(await readdir(join(home, 'bus', 'spool', 'win')), [], 'every refused file is still consumed from the spool');
  });

  it('a mailbox addressee goes through deliverBusMessage fan-out semantics (base queue when no live child)', async () => {
    const m = await ingest();
    await writeMachines();
    const s = spy();
    await drop(wire({ to: 'mac/claude@pa-framework' }));
    await m.runBusIngest(CTX(), s.deps);
    assert.equal((await listBusMessages('claude@pa-framework')).length, 1);
  });

  it('local transport: a spooled local-peer file flows through one pass; dotfile/.tmp strays are ignored, not deleted', async () => {
    const m = await ingest();
    await writeMachines({
      version: 2,
      machines: {
        mac: { profile: 'work', self: true },
        win: { profile: 'personal', transport: 'local', paHome: home },
      },
    });
    const { registerBusAddress } = await import('../src/lib/bus-queue.js');
    await registerBusAddress('claude@pa-framework#456', { capabilities: ['hooks'], pid: process.pid });
    const s = spy();
    delete s.deps.addresseeExistsFn;
    const env = wire();
    const id = await drop(env);
    const dir = join(home, 'bus', 'spool', 'win');
    // What a local-transport writer (and a stray) may leave beside the real file.
    await writeFile(join(dir, `.${id}.tmp`), '{"partial":', 'utf8');
    await writeFile(join(dir, 'bus-zzzzzzzzzzzz'), '{"stray":true}', 'utf8');
    await writeFile(join(dir, 'notes.txt'), 'stray', 'utf8');
    await m.runBusIngest(CTX(), s.deps);
    const stored = (await listBusMessages('claude@pa-framework#456')).filter((e: any) => e.id === id);
    assert.equal(stored.length, 1);
    assert.equal((stored[0] as any).from, 'win/claude@pa-framework#123');
    assert.equal((stored[0] as any).origin.machine, 'win');
    assert.equal(existsSync(join(dir, id)), false, 'the accepted spool file is consumed');
    assert.equal(existsSync(join(dir, `.${id}.tmp`)), true, 'a hidden temp sibling is ignored, never unlinked');
    assert.equal(existsSync(join(dir, 'bus-zzzzzzzzzzzz')), true, 'a non-hex stray is ignored, never unlinked');
    assert.equal(existsSync(join(dir, 'notes.txt')), true, 'a dotfile-ish stray is ignored, never unlinked');
    assert.equal(existsSync(join(home, 'bus', 'quarantine')), false, 'strays are not refusals');
  });

  it('conversation addressee: an operator conversation is accepted, a member one refused as unknown-addressee', async () => {
    const m = await ingest();
    await writeMachines();
    await mkdir(join(home, 'voice-inbox'), { recursive: true });
    const db = new Database(join(home, 'voice-inbox', 'ledger.sqlite'));
    db.exec(`CREATE TABLE tenants (tenant_id TEXT PRIMARY KEY, role TEXT NOT NULL DEFAULT 'operator');
      CREATE TABLE tasks (task_id TEXT PRIMARY KEY, routed_to TEXT, tenant_id TEXT, request_text TEXT, conversation_id TEXT,
        device_os TEXT, device_install TEXT, device_timezone TEXT, device_locale TEXT, steer_mode TEXT);`);
    db.prepare('INSERT INTO tenants VALUES (?, ?)').run('t-op', 'operator');
    db.prepare('INSERT INTO tenants VALUES (?, ?)').run('t-mem', 'member');
    const ins = db.prepare('INSERT INTO tasks (task_id, routed_to, tenant_id, request_text, conversation_id) VALUES (?, ?, ?, ?, ?)');
    ins.run('vi-0123456789ab', 'x', 't-op', 'r', 'vi-0123456789ab');
    ins.run('vi-fedcba987654', 'x', 't-mem', 'r', 'vi-fedcba987654');
    db.close();
    await mkdir(join(home, 'bus'), { recursive: true });
    await writeFile(join(home, 'bus', 'pairs.json'), JSON.stringify({ version: 1, rows: [{ peer: 'win', local: 'vi-0123456789ab', remote: 'claude@pa-framework#123', openedBy: 'bus-000000000001', lastIn: null, recentOut: [], lastActive: new Date().toISOString() }], convs: {}, events: [] }));
    const s = spy();
    // no addresseeExistsFn: the real probe runs
    delete s.deps.addresseeExistsFn;
    const okId = await drop(wire({ to: 'mac/conv:vi-0123456789ab' }));
    const memId = await drop(wire({ to: 'mac/conv:vi-fedcba987654' }));
    await m.runBusIngest(CTX(), s.deps);
    assert.equal((await listBusMessages('conv:vi-0123456789ab')).length, 1);
    assert.equal(existsSync(join(home, 'queues', 'conv+vi-fedcba987654.jsonl')), false);
    const led = await ledgerLines();
    assert.equal(led.find((l) => l.id === okId)?.state, 'accepted');
    const bad = led.find((l) => l.id === memId);
    assert.equal(bad?.state, 'refused');
    assert.equal(bad?.reason, 'unknown-addressee');
  });

  it('a lane addressee exists only when its lane-threads file exists', async () => {
    const m = await ingest();
    await writeMachines();
    await mkdir(join(home, 'voice-inbox', 'lane-threads'), { recursive: true });
    await writeFile(join(home, 'voice-inbox', 'lane-threads', '0_5.json'), '{}', 'utf8');
    const s = spy();
    delete s.deps.addresseeExistsFn;
    await drop(wire({ to: 'mac/lane:0_5' }));
    const badId = await drop(wire({ to: 'mac/lane:0_6' }));
    await m.runBusIngest(CTX(), s.deps);
    assert.equal((await listBusMessages('lane:0_5')).length, 1);
    assert.equal((await ledgerLines()).find((l) => l.id === badId)?.reason, 'unknown-addressee');
  });

  it('a session addressee exists only with a registry row that is alive or cursor-fresh', async () => {
    const m = await ingest();
    await writeMachines();
    const { registerBusAddress, touchBusCursor } = await import('../src/lib/bus-queue.js');
    await registerBusAddress('claude@pa-framework#456', { capabilities: ['hooks'], worker: 'claude', pid: process.pid });
    const s = spy();
    delete s.deps.addresseeExistsFn;
    await drop(wire({ to: 'mac/claude@pa-framework#456' }));
    const ghost = await drop(wire({ to: 'mac/claude@pa-framework#999' }));
    await m.runBusIngest(CTX(), s.deps);
    assert.equal((await listBusMessages('claude@pa-framework#456')).length, 1);
    assert.equal((await ledgerLines()).find((l) => l.id === ghost)?.reason, 'unknown-addressee');
    void touchBusCursor;
  });

  it('a spool file for the self machine, and a machine not in the list, is never read', async () => {
    const m = await ingest();
    await writeMachines();
    const s = spy();
    const a = await drop(wire(), 'mac');
    const b = await drop(wire(), 'ghost');
    await m.runBusIngest(CTX(), s.deps);
    assert.ok(existsSync(join(home, 'bus', 'spool', 'mac', a)));
    assert.ok(existsSync(join(home, 'bus', 'spool', 'ghost', b)));
    assert.equal(existsSync(join(home, 'queues')), false);
  });
});

describe('receipts', () => {
  async function seedOut(id: string, extra: Record<string, unknown> = {}): Promise<void> {
    const { appendLedger } = await import('../src/lib/bus-acks.js');
    await appendLedger({ id, dir: 'out', peer: 'win', state: 'spooled', reason: null, to: 'claude@pa-framework#456', from: 'mac/claude@pa-framework#9', ...extra } as any);
  }
  function receipt(re: string, state: string, over: Record<string, unknown> = {}): Record<string, any> {
    return { kind: 'receipt', id: newId(), re, state, reason: null, reader: null, ts: new Date().toISOString(), from: 'win/pa:bus', sender_profile: 'personal', ...over };
  }

  it('an accepted receipt for an out record updates the ledger and never enters a queue', async () => {
    const m = await ingest();
    await writeMachines();
    const s = spy();
    const re = newId();
    await seedOut(re);
    await drop(receipt(re, 'accepted'));
    await m.runBusIngest(CTX(), s.deps);
    const led = (await ledgerLines()).filter((l) => l.id === re && l.dir === 'out');
    assert.equal(led.at(-1).state, 'accepted');
    assert.equal(existsSync(join(home, 'queues')), false, 'a receipt never enters a queue');
    assert.deepEqual(await readdir(join(home, 'bus', 'spool', 'win')), [], 'the receipt file is consumed');
    assert.equal(existsSync(join(home, 'bus', 'quarantine')), false);
  });

  it('a receipt with an unknown re is dropped', async () => {
    const m = await ingest();
    await writeMachines();
    const s = spy();
    await drop(receipt(newId(), 'accepted'));
    await m.runBusIngest(CTX(), s.deps);
    assert.equal((await ledgerLines()).length, 0);
    assert.deepEqual(await readdir(join(home, 'bus', 'spool', 'win')), []);
    assert.equal(s.pages.length, 0);
  });

  it('a receipt whose from machine or profile does not match the peer is dropped', async () => {
    const m = await ingest();
    await writeMachines();
    const s = spy();
    const re = newId();
    await seedOut(re);
    await drop(receipt(re, 'accepted', { from: 'other/pa:bus' }));
    await drop(receipt(re, 'accepted', { sender_profile: 'work' }));
    await m.runBusIngest(CTX(), s.deps);
    assert.equal((await ledgerLines()).filter((l) => l.state === 'accepted').length, 0);
  });

  it('an expired receipt records expired and sends the xm-expiry notice to the local sender', async () => {
    const m = await ingest();
    await writeMachines();
    const s = spy();
    const re = newId();
    await seedOut(re);
    await drop(receipt(re, 'expired'));
    await m.runBusIngest(CTX(), s.deps);
    assert.equal((await ledgerLines()).filter((l) => l.id === re).at(-1).state, 'expired');
    const notices = await listBusMessages('claude@pa-framework#9');
    assert.equal(notices.length, 1);
    assert.match(String(notices[0].body), /expired unread on win after 24 hours/);
    assert.equal(notices[0].from, 'pa:bus');
  });

  it('a consumed receipt records consumed with the reader', async () => {
    const m = await ingest();
    await writeMachines();
    const s = spy();
    const re = newId();
    await seedOut(re);
    await drop(receipt(re, 'consumed', { reader: 'claude@pa-framework#456' }));
    await m.runBusIngest(CTX(), s.deps);
    const last = (await ledgerLines()).filter((l) => l.id === re).at(-1);
    assert.equal(last.state, 'consumed');
    assert.equal(last.reader, 'claude@pa-framework#456');
  });

  it('processInboundReceipts handles only receipts of one peer and leaves message files', async () => {
    const m = await ingest();
    await writeMachines();
    const re = newId();
    await seedOut(re);
    const rid = await drop(receipt(re, 'accepted'));
    const mid = await drop(wire());
    const n = await m.processInboundReceipts({ peer: 'win', deps: spy().deps });
    assert.equal(n, 1);
    assert.equal(existsSync(join(home, 'bus', 'spool', 'win', rid)), false);
    assert.equal(existsSync(join(home, 'bus', 'spool', 'win', mid)), true);
  });
});

describe('outbox', () => {
  it('a failed send backs off from the env base, doubling, and succeeds later', async () => {
    const m = await ingest();
    await writeMachines();
    process.env.PA_BUS_RECEIPT_BACKOFF_MS = '1000';
    try {
      let t = Date.now();
      const s = spy({ sshFail: true, nowFn: () => t });
      await drop(wire({ class: 'memory' }));
      await m.runBusIngest({ now: t, everyMs: 30_000 }, s.deps);
      let box = await outboxLines();
      assert.equal(box.length, 1);
      assert.equal(box[0].attempts, 1);
      assert.equal(Date.parse(box[0].nextAt), t + 1000);
      // not yet due: no new ssh call
      const calls = s.ssh.length;
      t += 500;
      await m.runBusIngest({ now: t, everyMs: 30_000 }, s.deps);
      assert.equal(s.ssh.length, calls);
      t += 600;
      await m.runBusIngest({ now: t, everyMs: 30_000 }, s.deps);
      box = await outboxLines();
      assert.equal(box[0].attempts, 2);
      assert.equal(Date.parse(box[0].nextAt), t + 2000);
      // link comes back
      s.deps.sshRunFn = async (argv: string[], stdin: string) => { s.ssh.push({ argv, stdin }); };
      t += 2100;
      await m.runBusIngest({ now: t, everyMs: 30_000 }, s.deps);
      assert.deepEqual(await outboxLines(), []);
    } finally {
      delete process.env.PA_BUS_RECEIPT_BACKOFF_MS;
    }
  });

  it('the backoff is capped at 900000 ms', async () => {
    const m = await ingest();
    await writeMachines();
    process.env.PA_BUS_RECEIPT_BACKOFF_MS = '600000';
    try {
      let t = Date.now();
      const s = spy({ sshFail: true, nowFn: () => t });
      await drop(wire({ class: 'memory' }));
      await m.runBusIngest({ now: t, everyMs: 30_000 }, s.deps);
      t += 600_001;
      await m.runBusIngest({ now: t, everyMs: 30_000 }, s.deps);
      const box = await outboxLines();
      assert.equal(box[0].attempts, 2);
      assert.equal(Date.parse(box[0].nextAt), t + 900_000);
    } finally {
      delete process.env.PA_BUS_RECEIPT_BACKOFF_MS;
    }
  });

  it('an entry older than 24 h is dropped and ledgered in failed receipt-expired', async () => {
    const m = await ingest();
    await writeMachines();
    let t = Date.now();
    const s = spy({ sshFail: true, nowFn: () => t });
    const id = await drop(wire({ class: 'memory' }));
    await m.runBusIngest({ now: t, everyMs: 30_000 }, s.deps);
    assert.equal((await outboxLines()).length, 1);
    t += 86_400_000 + 1000;
    await m.runBusIngest({ now: t, everyMs: 30_000 }, s.deps);
    assert.deepEqual(await outboxLines(), []);
    const last = (await ledgerLines()).filter((l) => l.id === id && l.state === 'failed');
    assert.equal(last.length, 1);
    assert.equal(last[0].reason, 'receipt-expired');
  });
});

describe('outbox flush to a local-transport peer (2026-12-07 brief 01)', () => {
  /** The receipt mac's own flush queues for an accepted inbound message. */
  function receiptFor(re: string, over: Record<string, unknown> = {}): Record<string, any> {
    return {
      kind: 'receipt', id: newId(), re, state: 'accepted', reason: null, reader: null,
      ts: new Date().toISOString(), from: 'mac/pa:bus', sender_profile: 'work',
      ...over,
    };
  }

  async function seedOutbox(entry: Record<string, any>): Promise<void> {
    await mkdir(join(home, 'bus'), { recursive: true });
    await writeFile(join(home, 'bus', 'outbox.jsonl'), `${JSON.stringify(entry)}\n`, 'utf8');
  }

  it('a queued receipt for a local peer drops into <peer.paHome>/bus/spool/<self>/ through the tmp rename, drains the outbox, marks health ok, and never calls ssh', async () => {
    const m = await ingest();
    const peerHome = mkdtempSync(join(tmpdir(), 'pa-bus-local-peer-'));
    try {
      await writeMachines({
        version: 2,
        machines: {
          mac: { profile: 'work', self: true },
          win: { profile: 'personal', transport: 'local', paHome: peerHome },
        },
      });
      const re = newId();
      const { appendLedger } = await import('../src/lib/bus-acks.js');
      await appendLedger({ id: re, dir: 'out', peer: 'win', state: 'spooled', reason: null, to: 'claude@x#1', from: 'mac/claude@x#2' } as any);
      const receipt = receiptFor(re);
      await seedOutbox({ peer: 'win', receipt, createdAt: new Date().toISOString(), attempts: 0, nextAt: new Date().toISOString() });

      const s = spy();
      const res = await m.runBusIngest(CTX(), s.deps);

      assert.equal(s.ssh.length, 0, 'a local peer never invokes ssh');
      assert.equal(res.detail.sent, 1);
      assert.deepEqual(await outboxLines(), [], 'the outbox entry drained');
      const dir = join(peerHome, 'bus', 'spool', 'mac');
      assert.deepEqual((await readdir(dir)).sort(), [receipt.id], 'exactly the real receipt file — no tmp sibling left');
      const landed = JSON.parse(await readFile(join(dir, receipt.id), 'utf8'));
      assert.equal(landed.kind, 'receipt');
      assert.equal(landed.re, re);
      assert.equal(landed.state, 'accepted');
      assert.equal(landed.from, 'mac/pa:bus');
      assert.equal(landed.sender_profile, 'work');
      const health: any = await m.readLinkHealth();
      assert.equal(health.win.consecutiveFailures, 0);
      assert.equal(health.win.lastError, null);
      assert.equal(typeof health.win.lastOkAt, 'string');
    } finally {
      rmSync(peerHome, { recursive: true, force: true });
    }
  });

  it('an unwritable peer paHome keeps the entry with backoff and fails link health, like the ssh path', async () => {
    const m = await ingest();
    const aux = mkdtempSync(join(tmpdir(), 'pa-bus-local-bad-'));
    try {
      // A FILE where the peer home would be: no spool can be created under it.
      const fileHome = join(aux, 'not-a-home');
      await writeFile(fileHome, 'x', 'utf8');
      await writeMachines({
        version: 2,
        machines: {
          mac: { profile: 'work', self: true },
          win: { profile: 'personal', transport: 'local', paHome: fileHome },
        },
      });
      const receipt = receiptFor(newId());
      await seedOutbox({ peer: 'win', receipt, createdAt: new Date().toISOString(), attempts: 0, nextAt: new Date().toISOString() });

      const s = spy();
      const t0 = Date.now();
      await m.runBusIngest({ now: t0, everyMs: 30_000 }, s.deps);

      assert.equal(s.ssh.length, 0);
      const box = await outboxLines();
      assert.equal(box.length, 1, 'the entry is kept for the next pass');
      assert.equal(box[0].attempts, 1);
      assert.ok(Date.parse(box[0].nextAt) > t0, 'the entry backs off');
      const health: any = await m.readLinkHealth();
      assert.equal(health.win.consecutiveFailures, 1);
      assert.equal(health.win.lastError, 'transport-failed');
    } finally {
      rmSync(aux, { recursive: true, force: true });
    }
  });

  it('the receiving side: a receipt a local peer wrote into our spool folds into the out ledger and stamps lastReceiptAt', async () => {
    const m = await ingest();
    const peerHome = mkdtempSync(join(tmpdir(), 'pa-bus-local-peer-'));
    try {
      // `win` here is a LOCAL peer (no route): its flush writes into our spool
      // exactly like an ssh peer's receiver would.
      await writeMachines({
        version: 2,
        machines: {
          mac: { profile: 'work', self: true },
          win: { profile: 'personal', transport: 'local', paHome: peerHome },
        },
      });
      const re = newId();
      const { appendLedger } = await import('../src/lib/bus-acks.js');
      await appendLedger({ id: re, dir: 'out', peer: 'win', state: 'spooled', reason: null, to: 'claude@x#1', from: 'mac/claude@x#2' } as any);
      // The receipt names ITS origin machine (win), and win's machine-list
      // profile here — the same claims win's flush writes.
      await drop(receiptFor(re, { from: 'win/pa:bus', sender_profile: 'personal' }));

      const s = spy();
      await m.runBusIngest(CTX(), s.deps);
      assert.equal(s.ssh.length, 0);
      const last = (await ledgerLines()).filter((l) => l.id === re && l.dir === 'out').at(-1);
      assert.equal(last.state, 'accepted', JSON.stringify(await ledgerLines()));
      assert.deepEqual(await readdir(join(home, 'bus', 'spool', 'win')), [], 'the receipt file is consumed');
      const health: any = await m.readLinkHealth();
      assert.equal(typeof health.win.lastReceiptAt, 'string');
    } finally {
      rmSync(peerHome, { recursive: true, force: true });
    }
  });
});

describe('reconcile, limit notices, link health', () => {
  it('a read envelope becomes consumed plus a consumed receipt', async () => {
    const m = await ingest();
    await writeMachines();
    const s = spy();
    const id = await drop(wire());
    await m.runBusIngest(CTX(), s.deps);
    s.ssh.length = 0;
    await markBusRead('claude@pa-framework#456', id, 'claude@pa-framework#456');
    await m.runBusIngest(CTX(), s.deps);
    const last = (await ledgerLines()).filter((l) => l.id === id && l.dir === 'in').at(-1);
    assert.equal(last.state, 'consumed');
    assert.equal(last.reader, 'claude@pa-framework#456');
    const sent = s.ssh.map((c) => JSON.parse(c.stdin));
    assert.equal(sent.length, 1);
    assert.equal(sent[0].state, 'consumed');
    assert.equal(sent[0].reader, 'claude@pa-framework#456');
    // and it is not reported twice
    s.ssh.length = 0;
    await m.runBusIngest(CTX(), s.deps);
    assert.equal(s.ssh.length, 0);
  });

  it('a read by someone else does not count; a conversation envelope counts only for pa:card', async () => {
    const m = await ingest();
    await writeMachines();
    const s = spy();
    const id = await drop(wire());
    await mkdir(join(home, 'bus'), { recursive: true });
    await writeFile(join(home, 'bus', 'pairs.json'), JSON.stringify({ version: 1, rows: [{ peer: 'win', local: 'vi-0123456789ab', remote: 'claude@pa-framework#123', openedBy: 'bus-000000000001', lastIn: null, recentOut: [], lastActive: new Date().toISOString() }], convs: {}, events: [] }));
    const cid = await drop(wire({ to: 'mac/conv:vi-0123456789ab' }));
    await m.runBusIngest(CTX(), s.deps);
    await markBusRead('claude@pa-framework#456', id, 'someone@else#1');
    await markBusRead('conv:vi-0123456789ab', cid, 'pa:card');
    await m.runBusIngest(CTX(), s.deps);
    const led = await ledgerLines();
    assert.equal(led.filter((l) => l.id === id).at(-1).state, 'accepted');
    const c = led.filter((l) => l.id === cid).at(-1);
    assert.equal(c.state, 'consumed');
    assert.equal(c.reader, 'pa:card');
  });

  it('an envelope gone from every queue records consumed with reader unknown', async () => {
    const m = await ingest();
    await writeMachines();
    const s = spy();
    const id = await drop(wire());
    await m.runBusIngest(CTX(), s.deps);
    await ackBusMessage('claude@pa-framework#456', id);
    await m.runBusIngest(CTX(), s.deps);
    const last = (await ledgerLines()).filter((l) => l.id === id && l.dir === 'in').at(-1);
    assert.equal(last.state, 'consumed');
    assert.equal(last.reader, 'unknown');
  });

  it('an expired record is not reconciled to consumed', async () => {
    const m = await ingest();
    await writeMachines();
    const s = spy();
    const id = await drop(wire());
    await m.runBusIngest(CTX(), s.deps);
    const [env] = await listBusMessages('claude@pa-framework#456');
    await ackBusMessage('claude@pa-framework#456', id);
    await m.recordInboundExpired(env);
    await m.runBusIngest(CTX(), s.deps);
    const last = (await ledgerLines()).filter((l) => l.id === id && l.dir === 'in').at(-1);
    assert.equal(last.state, 'expired');
  });

  it('the outbound limit notice reaches the local sender exactly once', async () => {
    const m = await ingest();
    await writeMachines();
    const { appendLedger } = await import('../src/lib/bus-acks.js');
    const id = newId();
    const old = new Date(Date.now() - 20 * 60_000).toISOString();
    await appendLedger({ id, dir: 'out', peer: 'win', state: 'spooled', reason: null, to: 'claude@pa-framework#456', from: 'mac/claude@pa-framework#9', ts: old } as any);
    await appendLedger({ id, dir: 'out', peer: 'win', state: 'accepted', reason: null, to: 'claude@pa-framework#456', from: 'mac/claude@pa-framework#9', ts: old } as any);
    const s = spy();
    await m.runBusIngest(CTX(), s.deps);
    await m.runBusIngest(CTX(), s.deps);
    const notices = await listBusMessages('claude@pa-framework#9');
    assert.equal(notices.length, 1);
    assert.match(String(notices[0].body), /was accepted there but has not been read for 15 minutes/);
    const notified = (await ledgerLines()).filter((l) => l.id === id && l.state === 'notified');
    assert.equal(notified.length, 1);
    assert.equal(notified[0].reason, 'limit', 'ledger out notified limit (SPEC P7 step 3)');
  });

  it('an out spooled record unconfirmed past 30 minutes pages once per pass with the link subject', async () => {
    const m = await ingest();
    await writeMachines();
    const { appendLedger } = await import('../src/lib/bus-acks.js');
    const id = newId();
    const old = new Date(Date.now() - 40 * 60_000).toISOString();
    await appendLedger({ id, dir: 'out', peer: 'win', state: 'spooled', reason: null, to: 'x@y#1', from: 'mac/z@y#2', ts: old } as any);
    const s = spy();
    await m.runBusIngest(CTX(), s.deps);
    const link = s.pages.filter((p) => p.subject === 'Messages to the other computer are not being confirmed');
    assert.equal(link.length, 1);
    assert.equal(link[0].opts.dedupKey, 'bus-link:win');
    assert.equal(link[0].opts.dedupWindowMs, 21_600_000);
    assert.match(link[0].body, /^Computer: win$/m);
    assert.match(link[0].body, /^Unconfirmed: 1 message\(s\) sent since /m);
    assert.match(link[0].body, /^Last error: /m);
  });

  it('link health records the attempt and no body text reaches ledger, outbox, health, quarantine or pages', async () => {
    const m = await ingest();
    await writeMachines();
    const s = spy({ sshFail: true });
    await drop(wire({ class: 'memory' }));
    await drop(wire());
    await m.runBusIngest(CTX(), s.deps);
    const health = await m.readLinkHealth();
    assert.equal((health as any).win.consecutiveFailures >= 1, true);
    assert.equal(typeof (health as any).win.lastAttemptAt, 'string');
    for (const f of ['ledger.jsonl', 'outbox.jsonl', 'link-health.json']) {
      const t = await readFile(join(home, 'bus', f), 'utf8');
      assert.equal(t.includes(BODY_MARK), false, `${f} must not carry a body`);
    }
    for (const q of await readdir(join(home, 'bus', 'quarantine'))) {
      // quarantine is a refusal record kept under bus/ and never shown to a session
      assert.ok(q.endsWith('.json'));
    }
    for (const p of s.pages) assert.equal(`${p.subject}\n${p.body}`.includes(BODY_MARK), false);
    for (const c of s.ssh) assert.equal(c.stdin.includes(BODY_MARK), false, 'a receipt never carries a body');
  });

  it('the P7 page subjects are not log-only demoted', () => {
    assert.equal(isLogOnlyAlertFamily('A message from the other computer was refused'), false);
    assert.equal(isLogOnlyAlertFamily('Messages to the other computer are not being confirmed'), false);
  });
});

describe('sendCrossMachine', () => {
  const input = (over: Record<string, unknown> = {}) => ({ to: 'win/claude@pa-framework#7', from: 'claude@pa-framework#1', body: `hi ${BODY_MARK}`, ...over });

  async function expectFail(over: Record<string, unknown>, code: string, deps?: any): Promise<void> {
    const m = await ingest();
    const s = spy();
    const r = await m.sendCrossMachine(input(over), deps ?? s.deps);
    assert.equal(r.ok, false);
    assert.equal(r.code, code, JSON.stringify(r));
    assert.equal(s.ssh.length, 0, 'no ssh for a pre-check failure');
    assert.equal((await ledgerLines()).length, 0, 'no ledger write for a pre-check failure');
    assert.equal(existsSync(join(home, 'queues')), false);
  }

  it('checks the sender codes in order, with no ledger writes', async () => {
    await writeMachines();
    await expectFail({ to: 'win/' }, 'bad-address');
    await expectFail({ to: 'win/topic:x' }, 'bad-address');
    await expectFail({ to: 'nowhere/claude@pa-framework#7' }, 'unknown-machine');
    await expectFail({ class: 'memory' }, 'class-denied');
    await expectFail({ body: 'x'.repeat(8193) }, 'oversize');
    await expectFail({ body: `use ${FAKE_SLACK_BOT_SHORT} to post` }, 'secret-pattern');
    process.env.PA_WORKER_TENANT_ROLE = 'member';
    try {
      await expectFail({}, 'member-context');
    } finally {
      delete process.env.PA_WORKER_TENANT_ROLE;
    }
    const m = await ingest();
    const s = spy();
    s.deps.senderProfileFn = () => undefined;
    const r = await m.sendCrossMachine(input(), s.deps);
    assert.equal(r.code, 'missing-profile');
  });

  it('no-self and no-route', async () => {
    await writeMachines({ version: 2, machines: { mac: { profile: 'work' }, win: MACHINES.machines.win } });
    await expectFail({}, 'no-self');
    await writeMachines({ version: 2, machines: { mac: { profile: 'work', self: true }, win: { profile: 'personal' } } });
    await expectFail({}, 'no-route');
  });

  it('a transport failure ledgers failed and updates link health', async () => {
    const m = await ingest();
    await writeMachines();
    const s = spy({ sshFail: true });
    const r = await m.sendCrossMachine(input(), s.deps);
    assert.equal(r.code, 'transport-failed');
    const led = await ledgerLines();
    assert.equal(led.length, 1);
    assert.equal(led[0].state, 'failed');
    assert.equal(led[0].reason, 'transport-failed');
    assert.equal(led[0].dir, 'out');
    const h: any = await m.readLinkHealth();
    assert.equal(h.win.consecutiveFailures, 1);
    assert.equal(existsSync(join(home, 'queues')), false);
  });

  it('spools the wire envelope, then returns ok when an accepted receipt arrives', async () => {
    const m = await ingest();
    await writeMachines();
    const s = spy();
    let sleeps = 0;
    s.deps.sleepFn = async () => {
      sleeps++;
      const wireEnv = JSON.parse(s.ssh[0].stdin);
      await drop({ kind: 'receipt', id: newId(), re: wireEnv.id, state: 'accepted', reason: null, reader: null, ts: new Date().toISOString(), from: 'win/pa:bus', sender_profile: 'personal' });
    };
    const r = await m.sendCrossMachine(input({ replyTo: 'bus-111111111111' }), s.deps);
    assert.equal(r.ok, true, JSON.stringify(r));
    assert.equal(r.peer, 'win');
    assert.ok(r.acceptedAt);
    const w = JSON.parse(s.ssh[0].stdin);
    assert.equal(w.from, 'mac/claude@pa-framework#1');
    assert.equal(w.to, 'win/claude@pa-framework#7');
    assert.equal(w.hops, 0);
    assert.equal(w.reply_to, 'bus-111111111111');
    assert.equal(w.sender_profile, 'work');
    assert.equal(w.class, 'coordination');
    assert.equal(w.kind, 'message');
    assert.match(w.hash, /^[0-9a-f]{16}$/);
    assert.equal(s.ssh[0].argv.at(-1), `${w.id} ${Buffer.byteLength(s.ssh[0].stdin, 'utf8')}`);
    assert.equal(sleeps, 1);
    const states = (await ledgerLines()).filter((l) => l.id === w.id).map((l) => l.state);
    assert.deepEqual(states, ['spooled', 'accepted']);
    assert.equal(existsSync(join(home, 'queues')), false, 'the sender never touches a queue');
  });

  it('returns refused with the receipt code', async () => {
    const m = await ingest();
    await writeMachines();
    const s = spy();
    s.deps.sleepFn = async () => {
      const wireEnv = JSON.parse(s.ssh[0].stdin);
      await drop({ kind: 'receipt', id: newId(), re: wireEnv.id, state: 'refused', reason: 'unknown-addressee', reader: null, ts: new Date().toISOString(), from: 'win/pa:bus', sender_profile: 'personal' });
    };
    const r = await m.sendCrossMachine(input(), s.deps);
    assert.equal(r.ok, false);
    assert.equal(r.code, 'refused');
    assert.equal(r.refusal, 'unknown-addressee');
  });

  it('times out at the accept deadline with the pinned detail', async () => {
    const m = await ingest();
    await writeMachines();
    let t = 1_000_000;
    const s = spy({ nowFn: () => t });
    s.deps.sleepFn = async (ms: number) => { t += ms; };
    const r = await m.sendCrossMachine(input(), s.deps);
    assert.equal(r.ok, false);
    assert.equal(r.code, 'accept-timeout');
    assert.match(r.detail, /^spooled on win but not confirmed within 150 s; it may still be accepted — check 'pa bus status bus-[0-9a-f]{12}' before resending$/);
    assert.equal((await ledgerLines()).at(-1).state, 'spooled');
  });

  it('PA_BUS_ACCEPT_WAIT_MS shortens the wait', async () => {
    const m = await ingest();
    await writeMachines();
    process.env.PA_BUS_ACCEPT_WAIT_MS = '4000';
    try {
      let t = 5_000_000;
      const s = spy({ nowFn: () => t });
      let sleeps = 0;
      s.deps.sleepFn = async (ms: number) => { sleeps++; t += ms; };
      const r = await m.sendCrossMachine(input(), s.deps);
      assert.equal(r.code, 'accept-timeout');
      assert.equal(sleeps, 2);
      assert.match(r.detail, /within 4 s/);
    } finally {
      delete process.env.PA_BUS_ACCEPT_WAIT_MS;
    }
  });
});

describe('installBusReceiver', () => {
  function fakeRepo(): string {
    const repo = mkdtempSync(join(tmpdir(), 'pa-recv-repo-'));
    return repo;
  }
  async function seedRepo(repo: string): Promise<void> {
    await mkdir(join(repo, 'pa', 'scripts'), { recursive: true });
    await writeFile(join(repo, 'pa', 'scripts', 'bus-receiver.sh'), '#!/bin/sh\necho receiver\n', 'utf8');
    const tpl = readFileSync(join(__dirname, '..', '..', 'scripts', 'bus-receiver.cmd.template'), 'utf8');
    await writeFile(join(repo, 'pa', 'scripts', 'bus-receiver.cmd.template'), tpl, 'utf8');
  }

  it('the tracked template has the pinned shape', () => {
    const tpl = readFileSync(join(__dirname, '..', '..', 'scripts', 'bus-receiver.cmd.template'), 'utf8').replace(/\r\n/g, '\n');
    assert.equal(
      tpl,
      '@echo off\nrem Generated by "pa bus receiver install" from pa/scripts/bus-receiver.cmd.template. Do not edit.\nset "PATH=@GIT_USR_BIN@;%PATH%"\n"@GIT_USR_BIN@\\sh.exe" "@RECEIVER_SH@" "@SPOOL_DIR@"\n',
    );
  });

  it('on a posix platform copies the receiver 0755 and returns the forced command per peer', async () => {
    const m = await ingest();
    await writeMachines();
    const repo = fakeRepo();
    try {
      await seedRepo(repo);
      const out = await m.installBusReceiver({ repoRoot: repo, platform: 'darwin' });
      assert.equal(out.receiverPath, join(home, 'bus', 'bin', 'bus-receiver.sh'));
      assert.equal(readFileSync(out.receiverPath, 'utf8'), '#!/bin/sh\necho receiver\n');
      // NTFS has no POSIX mode bits; the 0755 copy is only observable off Windows
      if (process.platform !== 'win32') assert.equal(statSync(out.receiverPath).mode & 0o777, 0o755);
      assert.match(out.sha256, /^[0-9a-f]{64}$/);
      assert.deepEqual(out.wrappers, []);
      assert.equal(out.forcedCommands.length, 1);
      assert.equal(out.forcedCommands[0].peer, 'win');
      assert.equal(
        out.forcedCommands[0].command,
        `command="/bin/sh ${out.receiverPath} ${join(home, 'bus', 'spool', 'win')}",no-pty,no-port-forwarding,no-agent-forwarding,no-X11-forwarding,restrict`,
      );
    } finally {
      rmSync(repo, { recursive: true, force: true });
    }
  });

  it('dryRun writes nothing', async () => {
    const m = await ingest();
    await writeMachines();
    const repo = fakeRepo();
    try {
      await seedRepo(repo);
      const out = await m.installBusReceiver({ repoRoot: repo, platform: 'darwin', dryRun: true });
      assert.equal(existsSync(out.receiverPath), false);
      assert.match(out.sha256, /^[0-9a-f]{64}$/);
    } finally {
      rmSync(repo, { recursive: true, force: true });
    }
  });

  it('on win32 writes one CRLF .cmd per non-self peer with the git usr/bin filled in, and refuses without sh.exe', async () => {
    const m = await ingest();
    await writeMachines({ version: 2, machines: { win: { profile: 'personal', self: true }, mac: { profile: 'work', route: { host: 'h', keyPath: '/k' } } } });
    const repo = fakeRepo();
    const usr = mkdtempSync(join(tmpdir(), 'pa-gitusr-'));
    try {
      await seedRepo(repo);
      await assert.rejects(() => m.installBusReceiver({ repoRoot: repo, platform: 'win32', gitUsrBinFn: () => usr }), /sh\.exe/);
      await assert.rejects(() => m.installBusReceiver({ repoRoot: repo, platform: 'win32', gitUsrBinFn: () => undefined }), /git|sh\.exe/);
      await writeFile(join(usr, 'sh.exe'), '', 'utf8');
      const out = await m.installBusReceiver({ repoRoot: repo, platform: 'win32', gitUsrBinFn: () => usr });
      assert.equal(out.wrappers.length, 1);
      assert.equal(out.wrappers[0].peer, 'mac');
      assert.equal(out.wrappers[0].path, join(home, 'bus', 'bin', 'bus-receiver-mac.cmd'));
      const text = await readFile(out.wrappers[0].path, 'utf8');
      assert.equal(text.includes('\r\n'), true);
      assert.equal(text.replace(/\r\n/g, '').includes('\n'), false, 'every line ends CRLF');
      assert.equal(/@(GIT_USR_BIN|RECEIVER_SH|SPOOL_DIR)@/.test(text), false, 'no placeholder left');
      assert.ok(text.includes(`set "PATH=${usr};%PATH%"`));
      assert.ok(text.includes(`"${usr}\\sh.exe"`));
      assert.ok(text.includes(out.receiverPath.replace(/\\/g, '/')));
      assert.ok(text.includes(join(home, 'bus', 'spool', 'mac').replace(/\\/g, '/')));
      assert.equal(out.forcedCommands.length, 1);
      assert.equal(out.forcedCommands[0].peer, 'mac');
      assert.match(out.forcedCommands[0].command, /^command="[^"]*bus-receiver-mac\.cmd",no-pty,no-port-forwarding,no-agent-forwarding,no-X11-forwarding,restrict$/);
    } finally {
      rmSync(repo, { recursive: true, force: true });
      rmSync(usr, { recursive: true, force: true });
    }
  });
});

void stat;
