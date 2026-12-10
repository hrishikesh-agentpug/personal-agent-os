import './test-env-guard.js';
// P8 (bus-unify SPEC §5 P8): the local half of `pa bus send` and the inbox
// origin label. R1: every case spawns `node pa/dist/bin/pa.js bus …` black-box
// against a mkdtemp PA_HOME (in-process fixtures and the spawned env share it).
import { describe, it, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'child_process';
import { mkdirSync, mkdtempSync, readFileSync, readdirSync, existsSync, rmSync, writeFileSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import { createTempPaHome, cleanup } from './helpers.js';
import {
  appendBusMessage,
  listBusMessages,
  markBusRead,
  registerBusAddress,
  touchBusCursor,
  busQueuePath,
  _resetBusQueueForTest,
} from '../src/lib/bus-queue.js';
import { runBusIngest } from '../src/lib/bus-ingest.js';

const PA_JS = join(__dirname, '..', 'bin', 'pa.js');
const WARNING = (to: string) =>
  `pa bus send: warning: nobody is reading ${to} right now; the message waits there and expires unread after 24 hours.`;

let home: string;
let peerHome: string;
let aux: string;

beforeEach(async () => {
  home = await createTempPaHome();
  peerHome = mkdtempSync(join(tmpdir(), 'pa-send-local-peer-'));
  aux = mkdtempSync(join(tmpdir(), 'pa-send-local-aux-'));
  _resetBusQueueForTest();
});
afterEach(async () => {
  _resetBusQueueForTest();
  rmSync(peerHome, { recursive: true, force: true });
  rmSync(aux, { recursive: true, force: true });
  await cleanup(home);
});

function pa(args: string[], extraEnv: Record<string, string> = {}): { status: number; stdout: string; stderr: string } {
  const env: NodeJS.ProcessEnv = { ...process.env, PA_HOME: home, PA_NOTIFY_DISABLED: '1', ...extraEnv };
  for (const k of ['PA_BUS_ADDRESS', 'PA_BUS_SESSION', 'PA_WORKER', 'PA_WORKER_TENANT_ROLE', 'PA_OPERATOR_USER_ID']) delete env[k];
  const r = spawnSync(process.execPath, [PA_JS, ...args], { env, encoding: 'utf8', timeout: 60_000 });
  return { status: r.status ?? -1, stdout: r.stdout ?? '', stderr: r.stderr ?? '' };
}

/** A profile for this install: config.yaml -> data repo -> pa-profile.json. */
function installProfile(profile: 'work' | 'personal'): void {
  const repo = join(aux, 'data-repo');
  mkdirSync(repo, { recursive: true });
  writeFileSync(join(repo, 'pa-profile.json'), JSON.stringify({ profile }), 'utf8');
  writeFileSync(join(home, 'config.yaml'), `profile:\n  name: test\n  data_repo: ${repo}\n`, 'utf8');
}

/** THIS install's machine list (version 2). */
function writeMachines(machines: Record<string, unknown>): void {
  mkdirSync(join(home, 'bus'), { recursive: true });
  writeFileSync(join(home, 'bus', 'machines.json'), JSON.stringify({ version: 2, machines }), 'utf8');
}

function queued(address: string): any[] {
  const p = busQueuePath(address);
  if (!existsSync(p)) return [];
  return readFileSync(p, 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l));
}

function deadPid(): number {
  const r = spawnSync(process.execPath, ['-e', '0']);
  assert.ok(typeof r.pid === 'number');
  return r.pid as number;
}

describe('pa bus send (local half, P8)', () => {
  it('stamps sender_profile and class (default coordination, --class overrides)', () => {
    installProfile('work');
    const a = pa(['bus', 'send', 'claude@r#1', '--from', 'me@r#2', '--body', 'first']);
    assert.equal(a.status, 0, a.stderr);
    const b = pa(['bus', 'send', 'claude@r#1', '--from', 'me@r#2', '--body', 'second', '--class', 'memory']);
    assert.equal(b.status, 0, b.stderr);
    const q = queued('claude@r#1');
    assert.equal(q.length, 2);
    assert.equal(q[0].sender_profile, 'work');
    assert.equal(q[0].class, 'coordination');
    assert.equal(q[1].sender_profile, 'work');
    assert.equal(q[1].class, 'memory');
  });

  it('an unknown --class is refused with exit 1 and nothing is queued', () => {
    installProfile('work');
    const r = pa(['bus', 'send', 'claude@r#1', '--from', 'me@r#2', '--body', 'x', '--class', 'gossip']);
    assert.equal(r.status, 1);
    assert.match(r.stderr, /--class/);
    assert.equal(queued('claude@r#1').length, 0);
  });

  it('warns for a session with no registry row, and still exits 0 with the message queued', () => {
    const r = pa(['bus', 'send', 'claude@r#9', '--from', 'me@r#2', '--body', 'anyone?']);
    assert.equal(r.status, 0, r.stderr);
    assert.ok(r.stderr.split('\n').includes(WARNING('claude@r#9')), r.stderr);
    assert.equal(queued('claude@r#9').length, 1);
  });

  it('warns for a session row whose pid is dead and whose cursor is stale; stays quiet for a live pid', async () => {
    await registerBusAddress('claude@r#5', { capabilities: ['hooks'], pid: deadPid() });
    const dead = pa(['bus', 'send', 'claude@r#5', '--from', 'me@r#2', '--body', 'hello']);
    assert.equal(dead.status, 0, dead.stderr);
    assert.ok(dead.stderr.split('\n').includes(WARNING('claude@r#5')), dead.stderr);

    await registerBusAddress('claude@r#6', { capabilities: ['hooks'], pid: process.pid });
    const live = pa(['bus', 'send', 'claude@r#6', '--from', 'me@r#2', '--body', 'hello']);
    assert.equal(live.status, 0, live.stderr);
    assert.equal(live.stderr.includes('nobody is reading'), false, live.stderr);

    // dead pid but a fresh cursor still counts as read-by-someone
    await registerBusAddress('claude@r#7', { capabilities: ['hooks'], pid: deadPid() });
    await touchBusCursor('claude@r#7', 'hook', deadPid());
    const fresh = pa(['bus', 'send', 'claude@r#7', '--from', 'me@r#2', '--body', 'hello']);
    assert.equal(fresh.stderr.includes('nobody is reading'), false, fresh.stderr);
  });

  it('never warns for a conversation, a lane or pa:bus', () => {
    for (const to of ['conv:vi-0123456789ab', 'lane:0_5', 'pa:bus']) {
      const r = pa(['bus', 'send', to, '--from', 'me@r#2', '--body', 'x']);
      assert.equal(r.status, 0, `${to}: ${r.stderr}`);
      assert.equal(r.stderr.includes('nobody is reading'), false, `${to}: ${r.stderr}`);
    }
  });

  it('mailbox: warns with no live child and no spawn row, not with a spawn row', async () => {
    const quiet0 = pa(['bus', 'send', 'claude@box', '--from', 'me@r#2', '--body', 'x']);
    assert.ok(quiet0.stderr.split('\n').includes(WARNING('claude@box')), quiet0.stderr);
    await registerBusAddress('claude@spawnbox', { capabilities: ['spawn'] });
    const spawnRow = pa(['bus', 'send', 'claude@spawnbox', '--from', 'me@r#2', '--body', 'x']);
    assert.equal(spawnRow.stderr.includes('nobody is reading'), false, spawnRow.stderr);
  });

  it('other kinds warn only when there is no registry row', async () => {
    const none = pa(['bus', 'send', 'zclaude:task-1', '--from', 'me@r#2', '--body', 'x']);
    assert.ok(none.stderr.split('\n').includes(WARNING('zclaude:task-1')), none.stderr);
    await registerBusAddress('zclaude:task-2', { capabilities: ['spawn'] });
    const row = pa(['bus', 'send', 'zclaude:task-2', '--from', 'me@r#2', '--body', 'x']);
    assert.equal(row.stderr.includes('nobody is reading'), false, row.stderr);
  });

  it('prints no "(queued for drain" suffix for an offline mailbox', () => {
    const r = pa(['bus', 'send', 'claude@offline', '--from', 'me@r#2', '--body', 'x']);
    assert.equal(r.status, 0, r.stderr);
    assert.match(r.stdout.trim(), /^bus-[0-9a-f]{12}$/);
    assert.equal(r.stdout.includes('queued for drain'), false);
  });

  it('a machine-qualified target naming SELF is delivered locally without the prefix', () => {
    mkdirSync(join(home, 'bus'), { recursive: true });
    writeFileSync(join(home, 'bus', 'machines.json'), JSON.stringify({
      version: 2, machines: { mac: { profile: 'work', self: true }, win: { profile: 'personal' } },
    }), 'utf8');
    const r = pa(['bus', 'send', 'mac/claude@r#4', '--from', 'me@r#2', '--body', 'to myself']);
    assert.equal(r.status, 0, r.stderr);
    assert.equal(queued('claude@r#4').length, 1);
    assert.equal(existsSync(join(home, 'bus', 'ledger.jsonl')), false, 'a local delivery writes no ledger line');
  });

  it('inbox and list show the origin label after from=', async () => {
    const addr = 'claude@r#8';
    const { id } = await appendBusMessage({
      from: 'win/claude@x#1', to: addr, body: 'from afar', sender_profile: 'personal', class: 'coordination',
      origin: { machine: 'win', profile: 'personal', acceptedAt: new Date().toISOString() },
    });
    const inbox = pa(['bus', 'inbox', addr, '--as', addr]);
    assert.equal(inbox.status, 0, inbox.stderr);
    assert.ok(
      inbox.stdout.startsWith(`${id}  from=win/claude@x#1  [from machine win, profile personal]  from afar`),
      inbox.stdout,
    );
    const list = pa(['bus', 'list', addr]);
    assert.ok(list.stdout.includes('from=win/claude@x#1  [from machine win, profile personal]'), list.stdout);

    await appendBusMessage({ from: 'plain@r#1', to: 'claude@r#3', body: 'local one' });
    const plain = pa(['bus', 'list', 'claude@r#3']);
    assert.equal(plain.stdout.includes('[from machine'), false, plain.stdout);
  });
});

describe('MCP bus_send (P8)', () => {
  it('its description names qualified targets, the accept wait and the failure codes; the spawn timeout is 180 s', async () => {
    const { bus_send, bus_inbox, bus_list } = await import('../mcp/tools.js');
    const d = bus_send.description;
    assert.match(d, /<machine>\/</);
    assert.match(d, /150 s/);
    for (const code of ['transport-failed', 'refused', 'accept-timeout', 'unknown-machine']) {
      assert.ok(d.includes(code), `description must name ${code}`);
    }
    assert.ok(bus_send.inputSchema.properties.to.description.includes('<machine>/'));
    assert.ok(bus_inbox.description.includes('conv:') && bus_inbox.description.includes('lane:'));
    assert.ok(bus_list.description.includes('conv:'));
    const src = readFileSync(join(__dirname, '..', '..', 'mcp', 'tools.ts'), 'utf8');
    assert.match(src, /spawnPa\(cliArgs, 180_000\)/, 'bus_send must pass the 180 s timeout');
    assert.match(src, /timeout: timeoutMs/);
  });
});

// Brief 01 (2026-12-07): receipts cross to a local-transport profile peer too.
// The send stays the wave-1 CLI branch; the ingest/flush passes run IN-PROCESS
// with PA_HOME flipped between the two mkdtemp installs (paHome() reads the env
// per call), so the whole loop below is the real code on both sides.
describe('receipts cross to a local-transport profile peer (brief 01)', () => {
  const jsonl = (root: string, name: string): any[] => {
    const p = join(root, 'bus', name);
    if (!existsSync(p)) return [];
    return readFileSync(p, 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l));
  };
  const outboxOf = (root: string): any[] => jsonl(root, 'outbox.jsonl');
  const ledgerOf = (root: string): any[] => jsonl(root, 'ledger.jsonl');
  const ctx = (): { now: number; everyMs: number } => ({ now: Date.now(), everyMs: 30_000 });
  const deps = () => ({
    addresseeExistsFn: async () => true,
    notifyFn: async () => ({ sent: true, suppressed: false }),
  });

  it('send → peer ingest → peer flush drains its outbox into <home>/bus/spool/<peerSelf>/ → home folds accepted, then consumed', async () => {
    installProfile('work');
    // Home install: self `me` (work); peer `friend` (personal, local, at peerHome).
    writeMachines({
      me: { profile: 'work', self: true },
      friend: { profile: 'personal', transport: 'local', paHome: peerHome },
    });
    // Peer install: self `friend`; peer `me` (work, local, back at home).
    mkdirSync(join(peerHome, 'bus'), { recursive: true });
    writeFileSync(join(peerHome, 'bus', 'machines.json'), JSON.stringify({
      version: 2,
      machines: {
        friend: { profile: 'personal', self: true },
        me: { profile: 'work', transport: 'local', paHome: home },
      },
    }), 'utf8');

    // 1. The wave-1 send: the envelope lands in the peer's spool under our name.
    const sent = pa(['bus', 'send', 'friend/claude@r#1', '--from', 'me@r#2', '--body', 'receipts please']);
    assert.equal(sent.status, 0, sent.stderr);
    const id = sent.stdout.trim().split(' ')[0];
    assert.match(id, /^bus-[0-9a-f]{12}$/, sent.stdout);
    assert.ok(existsSync(join(peerHome, 'bus', 'spool', 'me', id)), sent.stdout);
    assert.equal(ledgerOf(home).filter((l) => l.id === id).at(-1).state, 'spooled');

    const realHome = home;
    const m = runBusIngest;
    try {
      // 2. ONE peer ingest pass: the gate accepts the message and queues the
      //    accepted receipt, and the same pass's flush drops that receipt into
      //    THIS install's spool — outbox drained, link health ok for the peer.
      process.env.PA_HOME = peerHome;
      await m(ctx(), deps());
      const peerQueue = await listBusMessages('claude@r#1');
      assert.equal(peerQueue.length, 1);
      assert.equal((peerQueue[0] as any).origin.machine, 'me');
      assert.deepEqual(outboxOf(peerHome), [], 'the accepted receipt flushed in the same pass');
      const health = JSON.parse(readFileSync(join(peerHome, 'bus', 'link-health.json'), 'utf8'));
      assert.equal(health.me.consecutiveFailures, 0);
      assert.equal(health.me.lastError, null);
      assert.equal(typeof health.me.lastOkAt, 'string');
      const backDir = join(home, 'bus', 'spool', 'friend');
      const back = readdirSync(backDir).filter((n) => /^bus-[0-9a-f]{12}$/.test(n));
      assert.equal(back.length, 1, JSON.stringify(readdirSync(backDir)));
      const backReceipt = JSON.parse(readFileSync(join(backDir, back[0]), 'utf8'));
      assert.equal(backReceipt.kind, 'receipt');
      assert.equal(backReceipt.state, 'accepted');
      assert.equal(backReceipt.re, id);
      assert.equal(backReceipt.from, 'friend/pa:bus');
      assert.equal(backReceipt.sender_profile, 'personal');

      // 3. This install's ingest folds the receipt: out spooled → accepted.
      process.env.PA_HOME = realHome;
      await m(ctx(), deps());
      assert.equal(ledgerOf(home).filter((l) => l.id === id && l.dir === 'out').at(-1).state, 'accepted');

      // 4. When the peer's addressee reads the message, the consumed receipt
      //    crosses the same way (queued and flushed in one pass).
      process.env.PA_HOME = peerHome;
      await markBusRead('claude@r#1', id, 'claude@r#1');
      await m(ctx(), deps());
      assert.deepEqual(outboxOf(peerHome), [], 'the consumed receipt flushed too');
      process.env.PA_HOME = realHome;
      await m(ctx(), deps());
      const last = ledgerOf(home).filter((l) => l.id === id && l.dir === 'out').at(-1);
      assert.equal(last.state, 'consumed');
      assert.equal(last.reader, 'claude@r#1');
    } finally {
      process.env.PA_HOME = realHome;
    }
  });
});
