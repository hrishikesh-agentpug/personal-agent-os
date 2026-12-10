// AI-2 U-B1 (SPEC §11.4 row 1): the machine-name registry, fail-closed, plus
// `pa bus status` rendering the §11.4 ack ledger format
// `<msg-id> <accept-ts> <consumed-ts>` — absent ack file ⇒ renders without
// acks, never crashes. The ack FILE format is frozen in SPEC §11.4; the
// ledger WRITER belongs to U-B3 (bus-acks.ts) and must import the path
// constant from bus-machines.js — this suite reads the file format only.
import './test-env-guard.js';
import { describe, it, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { join } from 'path';
import { mkdir, writeFile } from 'fs/promises';
import { createTempPaHome, cleanup } from './helpers.js';
import {
  readKnownMachines,
  machinesRegistryPath,
  busLedgerPath,
} from '../src/lib/bus-machines.js';
import { homedir } from 'node:os';
import { stringify as yamlStringify } from 'yaml';
import { paHome } from '../src/paths.js';
import { busCommand } from '../src/commands/bus.js';

let tempDir: string;

beforeEach(async () => {
  tempDir = await createTempPaHome();
});

afterEach(async () => {
  await cleanup(tempDir);
});

async function capture<T>(fn: () => Promise<T>): Promise<{ result: T; stdout: string[]; stderr: string[] }> {
  const out: string[] = [];
  const err: string[] = [];
  const origLog = console.log;
  const origErr = console.error;
  console.log = (...a: unknown[]) => { out.push(a.map(String).join(' ')); };
  console.error = (...a: unknown[]) => { err.push(a.map(String).join(' ')); };
  try {
    return { result: await fn(), stdout: out, stderr: err };
  } finally {
    console.log = origLog;
    console.error = origErr;
  }
}

describe('machine registry', () => {
  it('lives at <PA_HOME>/bus/machines.json', () => {
    assert.equal(machinesRegistryPath(), join(paHome(), 'bus', 'machines.json'));
  });

  it('absent file reads as an empty registry (fail-closed)', async () => {
    assert.deepEqual(await readKnownMachines(), []);
  });

  it('reads a JSON array of machine-name strings', async () => {
    await mkdir(join(tempDir, 'bus'), { recursive: true });
    await writeFile(machinesRegistryPath(), JSON.stringify(['win', 'mac-work']), 'utf8');
    assert.deepEqual(await readKnownMachines(), ['win', 'mac-work']);
  });

  it('unparsable file reads as empty (fail-closed), never throws', async () => {
    await mkdir(join(tempDir, 'bus'), { recursive: true });
    await writeFile(machinesRegistryPath(), 'not json {', 'utf8');
    assert.deepEqual(await readKnownMachines(), []);
  });

  it('a non-array JSON document reads as empty (fail-closed)', async () => {
    await mkdir(join(tempDir, 'bus'), { recursive: true });
    await writeFile(machinesRegistryPath(), '{"win": true}', 'utf8');
    assert.deepEqual(await readKnownMachines(), []);
  });

  it('non-string array entries are dropped, strings kept', async () => {
    await mkdir(join(tempDir, 'bus'), { recursive: true });
    await writeFile(machinesRegistryPath(), '["win", 5, null, "mac"]', 'utf8');
    assert.deepEqual(await readKnownMachines(), ['win', 'mac']);
  });
});

describe('pa bus status renders the §11.4 ack format', () => {
  it('absent ack file ⇒ renders without acks, exit 0, never crashes', async () => {
    const { result, stdout } = await capture(() => busCommand(['status']));
    assert.equal(result, 0);
    assert.ok(stdout.length > 0, 'status must render something with no ack file');
    assert.ok(!stdout.join('\n').includes('undefined'), 'render must not leak undefined');
  });

  it('present ack file ⇒ one frozen-format line per ledger line; missing consumed-ts renders as "-"', async () => {
    await mkdir(join(tempDir, 'bus'), { recursive: true });
    await writeFile(
      busLedgerPath(),
      'bus-abc123 2026-11-26T10:00:00.000Z 2026-11-26T10:05:00.000Z\nbus-def456 2026-11-26T11:00:00.000Z\n',
      'utf8'
    );
    const { result, stdout } = await capture(() => busCommand(['status']));
    assert.equal(result, 0);
    assert.ok(stdout.includes('bus-abc123 2026-11-26T10:00:00.000Z 2026-11-26T10:05:00.000Z'), JSON.stringify(stdout));
    assert.ok(stdout.includes('bus-def456 2026-11-26T11:00:00.000Z -'), JSON.stringify(stdout));
  });
});

// ---------------------------------------------------------------------------
// P6: machine list v2 (SPEC §3.4, §5 P6). R2: new exports are reached through
// an any-typed namespace so this file compiles before the code exists.
// ---------------------------------------------------------------------------
async function mods(): Promise<any> {
  return await import('../src/lib/bus-machines.js');
}

async function writeList(doc: unknown): Promise<void> {
  await mkdir(join(tempDir, 'bus'), { recursive: true });
  await writeFile(machinesRegistryPath(), typeof doc === 'string' ? doc : JSON.stringify(doc), 'utf8');
}

const MAC_V2 = {
  version: 2,
  machines: {
    mac: { profile: 'work', self: true },
    win: {
      profile: 'personal',
      route: { host: '192.0.2.10', user: 'winuser', keyPath: '~/.ssh/pa-bus-link-mac', knownHosts: '~/.ssh/pa-bus-link-known-hosts' },
    },
  },
};

describe('P6 machine list v2', () => {
  it('parses the §3.4 Mac file: names, profiles, self flag, route with ~ expanded', async () => {
    const m = await mods();
    await writeList(MAC_V2);
    const list = await m.readMachineList();
    assert.deepEqual(list.map((e: any) => e.name).sort(), ['mac', 'win']);
    const win = list.find((e: any) => e.name === 'win');
    assert.equal(win.profile, 'personal');
    assert.equal(win.self, false);
    assert.equal(win.route.host, '192.0.2.10');
    assert.equal(win.route.user, 'winuser');
    assert.equal(win.route.keyPath, join(homedir(), '.ssh/pa-bus-link-mac'));
    assert.equal(win.route.knownHosts, join(homedir(), '.ssh/pa-bus-link-known-hosts'));
    const self = await m.selfMachine();
    assert.equal(self.name, 'mac');
    assert.equal(self.profile, 'work');
    assert.deepEqual((await m.readKnownMachines()).sort(), ['mac', 'win']);
  });

  it('expandHome expands ~ and ~/x only', async () => {
    const m = await mods();
    assert.equal(m.expandHome('~'), homedir());
    assert.equal(m.expandHome('~/a/b'), join(homedir(), 'a/b'));
    assert.equal(m.expandHome('/abs/~x'), '/abs/~x');
  });

  it('legacy array still reads as names only: no profile, no route, no self', async () => {
    const m = await mods();
    await writeList('["mac","win"]');
    const list = await m.readMachineList();
    assert.deepEqual(list.map((e: any) => e.name), ['mac', 'win']);
    for (const e of list) {
      assert.equal(e.profile, undefined);
      assert.equal(e.route, undefined);
      assert.equal(e.self, false);
    }
    assert.equal(await m.selfMachine(), undefined);
    assert.deepEqual(await m.readKnownMachines(), ['mac', 'win']);
  });

  it('two self entries: no self (fail-closed), entries still listed', async () => {
    const m = await mods();
    await writeList({ version: 2, machines: { mac: { profile: 'work', self: true }, win: { profile: 'personal', self: true } } });
    assert.equal((await m.readMachineList()).length, 2);
    assert.equal(await m.selfMachine(), undefined);
  });

  it('zero self entries: no self', async () => {
    const m = await mods();
    await writeList({ version: 2, machines: { mac: { profile: 'work' } } });
    assert.equal(await m.selfMachine(), undefined);
  });

  const bad: Array<[string, unknown]> = [
    ['a bad host (whitespace)', { profile: 'personal', route: { host: 'a b', keyPath: '/k' } }],
    ['an empty host', { profile: 'personal', route: { host: '', keyPath: '/k' } }],
    ['a host with a control character', { profile: 'personal', route: { host: 'a\u0001b', keyPath: '/k' } }],
    ['a host that looks like an ssh option', { profile: 'personal', route: { host: '-oProxyCommand=x', keyPath: '/k' } }],
    ['port 0', { profile: 'personal', route: { host: 'h', port: 0, keyPath: '/k' } }],
    ['port 65536', { profile: 'personal', route: { host: 'h', port: 65536, keyPath: '/k' } }],
    ['a non-integer port', { profile: 'personal', route: { host: 'h', port: 22.5, keyPath: '/k' } }],
    ['a missing keyPath', { profile: 'personal', route: { host: 'h' } }],
    ['an invalid profile (uppercase)', { profile: 'Family', route: { host: 'h', keyPath: '/k' } }],
    ['a missing profile', { route: { host: 'h', keyPath: '/k' } }],
    ['a non-boolean self', { profile: 'personal', self: 'yes' }],
  ];
  for (const [label, entry] of bad) {
    it(`drops an entry with ${label}; valid siblings survive`, async () => {
      const m = await mods();
      await writeList({ version: 2, machines: { mac: { profile: 'work', self: true }, win: entry } });
      const names = (await m.readMachineList()).map((e: any) => e.name);
      assert.deepEqual(names, ['mac']);
    });
  }

  it('drops an entry whose name fails BUS_MACHINE_RE', async () => {
    const m = await mods();
    await writeList({ version: 2, machines: { mac: { profile: 'work', self: true }, 'Bad Name': { profile: 'personal' } } });
    assert.deepEqual((await m.readMachineList()).map((e: any) => e.name), ['mac']);
  });

  it('absent, unparsable, or wrong-version files read as empty', async () => {
    const m = await mods();
    assert.deepEqual(await m.readMachineList(), []);
    await writeList('not json {');
    assert.deepEqual(await m.readMachineList(), []);
    await writeList({ version: 3, machines: MAC_V2.machines });
    assert.deepEqual(await m.readMachineList(), []);
    await writeList({ version: 2, machines: 'x' });
    assert.deepEqual(await m.readMachineList(), []);
  });

  it('a local-transport entry parses with paHome ~ expanded and no route', async () => {
    const m = await mods();
    await writeList({
      version: 2,
      machines: {
        mac: { profile: 'work', self: true },
        'member2-hp': { profile: 'member2', transport: 'local', paHome: '~/pa-home-member2' },
      },
    });
    const list = await m.readMachineList();
    assert.deepEqual(list.map((e: any) => e.name).sort(), ['mac', 'member2-hp']);
    const peer = list.find((e: any) => e.name === 'member2-hp');
    assert.equal(peer.profile, 'member2');
    assert.equal(peer.transport, 'local');
    assert.equal(peer.paHome, join(homedir(), 'pa-home-member2'));
    assert.equal(peer.route, undefined);
  });

  it('drops route + transport together, a local entry without paHome, and transport "ssh"', async () => {
    const m = await mods();
    const cases: Array<[string, unknown]> = [
      ['route + transport', { profile: 'personal', transport: 'local', paHome: '/p', route: { host: 'h', keyPath: '/k' } }],
      ['local without paHome', { profile: 'personal', transport: 'local' }],
      ['local with a blank paHome', { profile: 'personal', transport: 'local', paHome: '   ' }],
      ['transport ssh', { profile: 'personal', transport: 'ssh', paHome: '/p' }],
    ];
    for (const [label, entry] of cases) {
      await writeList({ version: 2, machines: { mac: { profile: 'work', self: true }, peer: entry } });
      assert.deepEqual((await m.readMachineList()).map((e: any) => e.name), ['mac'], label);
    }
  });

  it('widened vocabulary: accepts "member2"; rejects "Member2", "member2_1" and ""', async () => {
    const m = await mods();
    const cases: Array<[string, boolean]> = [
      ['member2', true],
      ['Member2', false],
      ['member2_1', false],
      ['', false],
    ];
    for (const [profile, kept] of cases) {
      await writeList({ version: 2, machines: { mac: { profile: 'work', self: true }, peer: { profile } } });
      assert.deepEqual(
        (await m.readMachineList()).map((e: any) => e.name),
        kept ? ['mac', 'peer'] : ['mac'],
        `profile ${JSON.stringify(profile)}`,
      );
    }
  });

  it('path helpers sit under <PA_HOME>/bus (§3.5); busSpoolDir refuses a bad peer', async () => {
    const m = await mods();
    const b = join(paHome(), 'bus');
    assert.equal(m.busLedgerPath(), join(b, 'ledger.jsonl'));
    assert.equal(m.busSpoolDir('win'), join(b, 'spool', 'win'));
    assert.equal(m.busQuarantineDir(), join(b, 'quarantine'));
    assert.equal(m.busOutboxPath(), join(b, 'outbox.jsonl'));
    assert.equal(m.busLinkHealthPath(), join(b, 'link-health.json'));
    assert.equal(m.busHooksRecordPath(), join(b, 'hooks-dir'));
    assert.equal(m.busReceiverInstallPath(), join(b, 'bin', 'bus-receiver.sh'));
    assert.throws(() => m.busSpoolDir('../etc'));
  });
});

describe('P6 senderProfile', () => {
  async function setup(configProfile: Record<string, unknown> | null, manifest: unknown | undefined): Promise<void> {
    const repo = join(tempDir, 'data-repo');
    await mkdir(repo, { recursive: true });
    if (manifest !== undefined) await writeFile(join(repo, 'pa-profile.json'), typeof manifest === 'string' ? manifest : JSON.stringify(manifest), 'utf8');
    if (configProfile) {
      await writeFile(join(tempDir, 'config.yaml'), yamlStringify({ profile: { name: 'p', data_repo: repo, ...configProfile } }), 'utf8');
    }
  }

  it('reads work from <data_repo>/pa-profile.json', async () => {
    const m = await mods();
    await setup({}, { profile: 'work' });
    assert.equal(m.senderProfile(), 'work');
  });

  it('reads personal', async () => {
    const m = await mods();
    await setup({}, { profile: 'personal' });
    assert.equal(m.senderProfile(), 'personal');
  });

  it('reads a widened profile name such as member2', async () => {
    const m = await mods();
    await setup({}, { profile: 'member2' });
    assert.equal(m.senderProfile(), 'member2');
  });

  it('undefined when no config profile block, no manifest, an invalid value, or bad json', async () => {
    const m = await mods();
    await setup(null, undefined);
    assert.equal(m.senderProfile(), undefined);
    await setup({}, undefined);
    assert.equal(m.senderProfile(), undefined);
    await setup({}, { profile: 'Family' });
    assert.equal(m.senderProfile(), undefined);
    await setup({}, { profile: 'member2_1' });
    assert.equal(m.senderProfile(), undefined);
    await setup({}, '{nope');
    assert.equal(m.senderProfile(), undefined);
  });
});
