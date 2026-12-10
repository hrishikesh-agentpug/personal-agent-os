import './test-env-guard.js';
// P8 (bus-unify SPEC §5 P8, §7 scenarios 5, 7, 8, 9): the cross-machine link
// end to end. Two complete installs (A = "mac", work; B = "win", personal),
// each its own mkdtemp PA_HOME, talk through ONE private loopback sshd running
// as the current user on 127.0.0.1:<free port> with its own host key and
// authorized_keys (no byte of ~/.ssh is read or written by the harness). Every
// forced command is the one `pa bus receiver install` prints. R1: everything
// runs as `node pa/dist/bin/pa.js …` black-box; nothing is injected.
import { describe, it as nodeIt, before, after, type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { spawn, spawnSync, type ChildProcess } from 'child_process';
import { createServer, connect } from 'net';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync, chmodSync, statSync } from 'fs';
import { tmpdir, userInfo } from 'os';
import { join } from 'path';
import Database from 'better-sqlite3';
import { foldLedger, type BusLedgerLine } from '../src/lib/bus-acks.js';
import { registerBusAddress, _resetBusQueueForTest } from '../src/lib/bus-queue.js';

const PA_JS = join(__dirname, '..', 'bin', 'pa.js');
const HOOK_LAUNCHER = join(__dirname, '..', '..', 'scripts', 'hooks', 'pa-hook.sh');
const HOOKS_DIR = join(__dirname, '..', '..', 'scripts', 'hooks');
const SSHD = '/usr/sbin/sshd';
const SKIP: string | false =
  process.platform === 'win32' ? 'the loopback sshd harness is POSIX only'
    : !existsSync(SSHD) ? `${SSHD} is absent: the cross-machine E2E needs a private sshd`
      : (['ssh', 'ssh-keygen'] as const).some((bin) => spawnSync(bin, ['-V'], { stdio: 'ignore' }).error)
        ? 'ssh or ssh-keygen is not on PATH: the cross-machine E2E needs both'
        : false;

const CONV = 'conv:vi-0123456789ab';
const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));

interface Run { status: number; stdout: string; stderr: string }
interface Install { name: string; profile: 'work' | 'personal'; home: string; dataRepo: string }

let root = '';
let A: Install;
let B: Install;
let port = 0;
let sshd: ChildProcess | undefined;
/** Set when the private sshd cannot start here (no privsep dir, no bind...): the cases skip, never fail. */
let sshdUnavailable = '';
const killSshd = () => { if (sshd && sshd.exitCode === null && sshd.signalCode === null) sshd.kill('SIGKILL'); };
process.on('exit', killSshd); // a killed or crashed run never leaves the sshd behind
for (const sig of ['SIGINT', 'SIGTERM'] as const) process.once(sig, () => { killSshd(); process.exit(1); });
const it = (name: string, fn: (t: TestContext) => Promise<void>) =>
  nodeIt(name, async (t) => {
    if (sshdUnavailable) { t.skip(sshdUnavailable); return; }
    await fn(t);
  });
let fakeBin = '';
let fakePython = '';
let pythonArgvFile = '';
let claudeMarker = '';
let keyAB = '';
let keyBA = '';
let knownHosts = '';
const sshUser = userInfo().username;

function freePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const s = createServer();
    s.once('error', reject);
    s.listen(0, '127.0.0.1', () => {
      const p = (s.address() as { port: number }).port;
      s.close(() => resolve(p));
    });
  });
}

function waitForPort(p: number, ms: number): Promise<void> {
  const deadline = Date.now() + ms;
  return new Promise((resolve, reject) => {
    const attempt = () => {
      const c = connect({ host: '127.0.0.1', port: p });
      c.once('connect', () => { c.destroy(); resolve(); });
      c.once('error', () => {
        c.destroy();
        if (Date.now() > deadline) reject(new Error(`sshd did not open port ${p}`));
        else setTimeout(attempt, 100);
      });
    };
    attempt();
  });
}

function cleanEnv(over: Record<string, string>): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = { ...process.env };
  for (const k of [
    'PA_BUS_ADDRESS', 'PA_BUS_SESSION', 'PA_WORKER', 'PA_WORKER_DISPATCH_ID', 'PA_WORKER_RESOURCE',
    'PA_WORKER_TENANT_ROLE', 'PA_OPERATOR_USER_ID', 'NODE_TEST_CONTEXT', 'NODE_OPTIONS',
    'PA_BUS_LIMIT_MS', 'PA_BUS_RECEIPT_BACKOFF_MS', 'PA_BUS_ACCEPT_WAIT_MS', 'PA_PYTHON',
  ]) delete env[k];
  return {
    ...env,
    PA_NOTIFY_DISABLED: '1',
    PA_WORKER_EDIT_AUDIT: '0',
    PA_IDLE_GATE: '0',
    PATH: `${fakeBin}:${process.env.PATH ?? ''}`,
    ...over,
  };
}

function pa(inst: Install, args: string[], extra: Record<string, string> = {}): Promise<Run> {
  return new Promise((resolve) => {
    const child = spawn(process.execPath, [PA_JS, ...args], {
      env: cleanEnv({ PA_HOME: inst.home, ...extra }),
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    let stdout = '';
    let stderr = '';
    child.stdout.on('data', (d: Buffer) => { stdout += d.toString(); });
    child.stderr.on('data', (d: Buffer) => { stderr += d.toString(); });
    const timer = setTimeout(() => child.kill('SIGKILL'), 240_000);
    child.on('close', (code) => { clearTimeout(timer); resolve({ status: code ?? -1, stdout, stderr }); });
  });
}

const ingestEnv = (extra: Record<string, string>) => extra;
async function ingest(inst: Install, extra: Record<string, string> = {}): Promise<Run> {
  const r = await pa(inst, ['maintenance', 'run', 'bus-ingest'], ingestEnv(extra));
  assert.equal(r.status, 0, `bus-ingest on ${inst.name} failed:\n${r.stdout}\n${r.stderr}`);
  return r;
}

/** Run B's ingest in a loop until `done` settles (the sender blocks on B's receipts). */
async function ingestWhile<T>(inst: Install, work: Promise<T>, extra: Record<string, string> = {}): Promise<T> {
  let finished = false;
  const guard = work.finally(() => { finished = true; });
  while (!finished) {
    await ingest(inst, extra);
    if (!finished) await sleep(300);
  }
  return guard;
}

function ledgerLines(inst: Install): BusLedgerLine[] {
  const p = join(inst.home, 'bus', 'ledger.jsonl');
  if (!existsSync(p)) return [];
  return readFileSync(p, 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l) as BusLedgerLine);
}
const rec = (inst: Install, dir: 'in' | 'out', id: string) => foldLedger(ledgerLines(inst)).get(`${dir}:${id}`);

function filesUnder(dir: string): string[] {
  if (!existsSync(dir)) return [];
  const out: string[] = [];
  for (const e of readdirSync(dir)) {
    const p = join(dir, e);
    if (statSync(p).isDirectory()) out.push(...filesUnder(p));
    else out.push(p);
  }
  return out.sort();
}
const queueFiles = (inst: Install) => filesUnder(join(inst.home, 'queues'));

function queueLines(inst: Install, file: string): any[] {
  const p = join(inst.home, 'queues', file);
  if (!existsSync(p)) return [];
  return readFileSync(p, 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l));
}

async function withHome<T>(inst: Install, fn: () => Promise<T>): Promise<T> {
  const saved = process.env.PA_HOME;
  process.env.PA_HOME = inst.home;
  _resetBusQueueForTest();
  try {
    return await fn();
  } finally {
    if (saved === undefined) delete process.env.PA_HOME; else process.env.PA_HOME = saved;
    _resetBusQueueForTest();
  }
}

const registerSession = (inst: Install, addr: string) =>
  withHome(inst, () => registerBusAddress(addr, { capabilities: ['hooks'], pid: process.pid }));

/** The machine list of `inst`, with its route to the peer on `routePort`. */
function writeMachines(inst: Install, peer: Install, routePort: number, key: string): void {
  mkdirSync(join(inst.home, 'bus'), { recursive: true });
  writeFileSync(join(inst.home, 'bus', 'machines.json'), JSON.stringify({
    version: 2,
    machines: {
      [inst.name]: { profile: inst.profile, self: true },
      [peer.name]: { profile: peer.profile, route: { host: '127.0.0.1', user: sshUser, port: routePort, keyPath: key, knownHosts } },
    },
  }), 'utf8');
}

function makeInstall(name: string, profile: 'work' | 'personal'): Install {
  const home = join(root, `home-${name}`);
  const dataRepo = join(root, `data-${name}`);
  mkdirSync(home, { recursive: true });
  mkdirSync(dataRepo, { recursive: true });
  writeFileSync(join(dataRepo, 'pa-profile.json'), JSON.stringify({ profile }), 'utf8');
  writeFileSync(join(home, 'config.yaml'), `profile:\n  name: ${name}\n  data_repo: ${dataRepo}\nworkers: []\nchannels:\n  pwa:\n    default_conversation: "0_1"\n`, 'utf8');
  return { name, profile, home, dataRepo };
}

function keygen(path: string): string {
  const r = spawnSync('ssh-keygen', ['-q', '-t', 'ed25519', '-N', '', '-f', path, '-C', 'pa-bus-e2e'], { encoding: 'utf8' });
  assert.equal(r.status, 0, r.stderr);
  chmodSync(path, 0o600);
  return readFileSync(`${path}.pub`, 'utf8').trim();
}

/** `pa bus receiver install` on `inst`; returns the forced-command line for `peer`. */
async function installReceiver(inst: Install, peer: string): Promise<string> {
  const r = await pa(inst, ['bus', 'receiver', 'install']);
  assert.equal(r.status, 0, `receiver install on ${inst.name}:\n${r.stdout}\n${r.stderr}`);
  const line = r.stdout.split('\n').find((l) => l.startsWith(`forced-command ${peer} `));
  assert.ok(line, `no forced-command line for ${peer} in:\n${r.stdout}`);
  return line.slice(`forced-command ${peer} `.length);
}

before(async () => {
  if (SKIP) return;
  root = mkdtempSync(join(tmpdir(), 'pa-xm-e2e-'));
  fakeBin = join(root, 'fakebin');
  mkdirSync(fakeBin, { recursive: true });
  claudeMarker = join(root, 'claude-was-started');
  writeFileSync(join(fakeBin, 'claude'), `#!/bin/sh\necho started > "${claudeMarker}"\nexit 0\n`, { mode: 0o755 });
  pythonArgvFile = join(root, 'python-argv.txt');
  fakePython = join(root, 'fake-python.sh');
  writeFileSync(
    fakePython,
    `#!/bin/sh\nprintf '%s\\n' "$@" >> "${pythonArgvFile}"\nprintf '{"ok":true,"task_id":"vi-aaaaaaaaaaaa","ref_id":"s-aaaaaaaaaaaa"}\\n'\nexit 0\n`,
    { mode: 0o755 },
  );

  A = makeInstall('mac', 'work');
  B = makeInstall('win', 'personal');

  // Keys: one per direction. Host key + sshd config.
  const sshDir = join(root, 'ssh');
  mkdirSync(sshDir, { recursive: true });
  keyAB = join(sshDir, 'key-a-to-b');
  keyBA = join(sshDir, 'key-b-to-a');
  const pubAB = keygen(keyAB);
  const pubBA = keygen(keyBA);
  const hostKey = join(sshDir, 'host-key');
  const hostPub = keygen(hostKey);
  port = await freePort();
  knownHosts = join(sshDir, 'known_hosts');
  writeFileSync(knownHosts, `[127.0.0.1]:${port} ${hostPub.split(' ').slice(0, 2).join(' ')}\n`, 'utf8');

  // Machine lists first: the installer derives each forced command from them.
  writeMachines(A, B, port, keyAB);
  writeMachines(B, A, port, keyBA);
  const forcedOnB = await installReceiver(B, 'mac'); // B's receiver spools mail from mac
  const forcedOnA = await installReceiver(A, 'win'); // A's receiver spools mail from win
  writeFileSync(join(sshDir, 'authorized_keys'), `${forcedOnB} ${pubAB}\n${forcedOnA} ${pubBA}\n`, { mode: 0o600 });

  writeFileSync(join(sshDir, 'sshd_config'), [
    'ListenAddress 127.0.0.1',
    `Port ${port}`,
    `HostKey ${hostKey}`,
    `AuthorizedKeysFile ${join(sshDir, 'authorized_keys')}`,
    `PidFile ${join(sshDir, 'sshd.pid')}`,
    'UsePAM no',
    'StrictModes no',
    'PasswordAuthentication no',
    'KbdInteractiveAuthentication no',
    'PubkeyAuthentication yes',
    'LogLevel ERROR',
    '',
  ].join('\n'), 'utf8');
  sshd = spawn(SSHD, ['-D', '-e', '-f', join(sshDir, 'sshd_config')], { stdio: 'ignore' });
  const died = new Promise<never>((_, reject) => {
    sshd!.once('exit', (code, sig) => reject(new Error(`the private sshd exited at startup (code ${code}, signal ${sig})`)));
    sshd!.once('error', reject);
  });
  died.catch(() => undefined);
  try {
    await Promise.race([waitForPort(port, 15_000), died]);
  } catch (e) {
    sshdUnavailable = `the private loopback sshd could not start here: ${(e as Error).message}`;
    killSshd();
  }

  // B's voice-inbox ledger fixture: an operator conversation and a member one.
  mkdirSync(join(B.home, 'voice-inbox'), { recursive: true });
  const db = new Database(join(B.home, 'voice-inbox', 'ledger.sqlite'));
  db.exec(`CREATE TABLE tenants (tenant_id TEXT PRIMARY KEY, role TEXT NOT NULL DEFAULT 'operator');
    CREATE TABLE tasks (task_id TEXT PRIMARY KEY, routed_to TEXT, tenant_id TEXT, request_text TEXT, conversation_id TEXT,
      device_os TEXT, device_install TEXT, device_timezone TEXT, device_locale TEXT, steer_mode TEXT);`);
  db.prepare('INSERT INTO tenants VALUES (?, ?)').run('t-op', 'operator');
  db.prepare('INSERT INTO tenants VALUES (?, ?)').run('t-mem', 'member');
  const ins = db.prepare('INSERT INTO tasks (task_id, routed_to, tenant_id, request_text, conversation_id) VALUES (?, ?, ?, ?, ?)');
  ins.run('vi-0123456789ab', 'x', 't-op', 'r', 'vi-0123456789ab');
  ins.run('vi-fedcba987654', 'x', 't-mem', 'r', 'vi-fedcba987654');
  db.close();
});

after(() => {
  killSshd();
  if (root) rmSync(root, { recursive: true, force: true });
});

const SENT_RE = /^(bus-[0-9a-f]{12}) → (\S+) accepted at (\S+)$/;

describe('cross-machine link, two installs over a loopback sshd (P8)', { skip: SKIP }, () => {
  it('scenario 5, A to B: the sender blocks until B accepts, nothing lands under A queues, the read comes back as consumed', async () => {
    await registerSession(B, 'claude@x#1');
    const queuesBefore = queueFiles(A);
    const send = pa(A, ['bus', 'send', 'win/claude@x#1', '--from', 'me@r#1', '--body', 'hello from mac']);
    const r = await ingestWhile(B, send);
    assert.equal(r.status, 0, `${r.stdout}\n${r.stderr}`);
    const m = SENT_RE.exec(r.stdout.trim());
    assert.ok(m, `stdout was: ${r.stdout}`);
    const id = m![1];
    assert.equal(m![2], 'win/claude@x#1');

    // It came after B's accept: B holds the envelope and an `in accepted` line.
    const inRec = rec(B, 'in', id);
    assert.equal(inRec?.state, 'accepted');
    const q = queueLines(B, 'claude@x#1.jsonl');
    assert.equal(q.length, 1);
    assert.equal(q[0].id, id);
    assert.equal(q[0].from, 'mac/me@r#1');
    assert.equal(q[0].origin.machine, 'mac');
    assert.equal(q[0].origin.profile, 'work');
    assert.equal(q[0].sender_profile, 'work');
    assert.equal(q[0].class, 'coordination');
    assert.equal(rec(A, 'out', id)?.state, 'accepted');
    assert.deepEqual(queueFiles(A), queuesBefore, 'a cross-machine send never creates a file under the sender queues/');

    // B reads it; B's ingest reports consumed; A's ingest records it.
    const inbox = await pa(B, ['bus', 'inbox', 'claude@x#1', '--as', 'claude@x#1']);
    assert.equal(inbox.status, 0, inbox.stderr);
    assert.ok(inbox.stdout.includes('hello from mac'), inbox.stdout);
    assert.ok(inbox.stdout.includes('[from machine mac, profile work]'), inbox.stdout);
    await ingest(B);
    await ingest(A);
    assert.equal(rec(A, 'out', id)?.state, 'consumed');
    assert.equal(rec(A, 'out', id)?.reader, 'claude@x#1');
    assert.deepEqual(queueFiles(A), queuesBefore, 'receipts never enter a queue');

    const st = await pa(A, ['bus', 'status']);
    assert.ok(st.stdout.includes(`${id}  out  win  consumed`), st.stdout);
  });

  it('scenario 5, B to A: the same exchange in the other direction', async () => {
    await registerSession(A, 'claude@y#1');
    const queuesBefore = queueFiles(B);
    const send = pa(B, ['bus', 'send', 'mac/claude@y#1', '--from', 'you@r#2', '--body', 'hello from win']);
    const r = await ingestWhile(A, send);
    assert.equal(r.status, 0, `${r.stdout}\n${r.stderr}`);
    const m = SENT_RE.exec(r.stdout.trim());
    assert.ok(m, r.stdout);
    const id = m![1];
    const q = queueLines(A, 'claude@y#1.jsonl');
    assert.equal(q.length, 1);
    assert.equal(q[0].origin.machine, 'win');
    assert.equal(q[0].origin.profile, 'personal');
    assert.deepEqual(queueFiles(B), queuesBefore, 'B queues untouched by its own cross-machine send');
    const inbox = await pa(A, ['bus', 'inbox', 'claude@y#1', '--as', 'claude@y#1']);
    assert.ok(inbox.stdout.includes('hello from win'), inbox.stdout);
    await ingest(A);
    await ingest(B);
    assert.equal(rec(B, 'out', id)?.state, 'consumed');
  });

  it('B refuses at the fence: the sender gets refused with the code and nothing is written on A or B queues', async () => {
    const aQueues = queueFiles(A);
    const bQueues = queueFiles(B);
    for (const [to, code] of [
      ['win/claude@nobody#9', 'unknown-addressee'],
      ['win/conv:vi-fedcba987654', 'unknown-addressee'], // a member conversation reads as unknown
    ] as const) {
      const send = pa(A, ['bus', 'send', to, '--from', 'me@r#1', '--body', `to ${to}`]);
      const r = await ingestWhile(B, send);
      assert.equal(r.status, 1, `${to}: ${r.stdout}`);
      assert.ok(r.stderr.split('\n')[0].startsWith(`pa bus send: refused (${code}):`), r.stderr);
      assert.deepEqual(queueFiles(A), aQueues, 'no file under A queues for a refusal');
    }
    assert.deepEqual(queueFiles(B), bQueues, 'a refused message is never queued on B');
    const quarantined = existsSync(join(B.home, 'bus', 'quarantine')) ? readdirSync(join(B.home, 'bus', 'quarantine')) : [];
    assert.ok(quarantined.length >= 2, 'B quarantines what it refuses');
    // A sender-side class refusal never reaches the wire at all.
    const denied = await pa(A, ['bus', 'send', 'win/claude@x#1', '--from', 'me@r#1', '--body', 'x', '--class', 'memory']);
    assert.equal(denied.status, 1);
    assert.ok(denied.stderr.split('\n')[0].startsWith('pa bus send: class-denied:'), denied.stderr);
    assert.deepEqual(queueFiles(A), aQueues);
  });

  it('scenario 7: a closed port fails loudly with transport-failed and nothing lands under A queues/', async () => {
    const closed = await freePort();
    writeMachines(A, B, closed, keyAB);
    try {
      const aQueues = queueFiles(A);
      const r = await pa(A, ['bus', 'send', 'win/claude@x#1', '--from', 'me@r#1', '--body', 'into the void']);
      assert.equal(r.status, 1, `${r.stdout}\n${r.stderr}`);
      assert.ok(r.stderr.split('\n')[0].startsWith('pa bus send: transport-failed:'), r.stderr);
      assert.deepEqual(queueFiles(A), aQueues, 'queues/ gained no file');
      const failed = ledgerLines(A).filter((l) => l.state === 'failed' && l.reason === 'transport-failed');
      assert.ok(failed.length >= 1, 'A ledger records the failure');
      assert.equal(r.stdout.trim(), '', 'no success line on stdout');
    } finally {
      writeMachines(A, B, port, keyAB);
    }
  });

  it('scenario 8: a broken return route parks the consumed receipt, A sends the xm-limit notice, restoring the route heals it', async () => {
    const tight = { PA_BUS_LIMIT_MS: '1000', PA_BUS_RECEIPT_BACKOFF_MS: '500' };
    await registerSession(B, 'claude@z#1');
    const send = pa(A, ['bus', 'send', 'win/claude@z#1', '--from', 'me@r#8', '--body', 'will be read late'], tight);
    const r = await ingestWhile(B, send, tight);
    assert.equal(r.status, 0, `${r.stdout}\n${r.stderr}`);
    const id = SENT_RE.exec(r.stdout.trim())![1];

    // Break B -> A, then B reads and ingests: the consumed receipt cannot be delivered.
    writeMachines(B, A, await freePort(), keyBA);
    const inbox = await pa(B, ['bus', 'inbox', 'claude@z#1', '--as', 'claude@z#1']);
    assert.ok(inbox.stdout.includes('will be read late'), inbox.stdout);
    await ingest(B, tight);
    const outbox = readFileSync(join(B.home, 'bus', 'outbox.jsonl'), 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l));
    const parked = outbox.find((e) => e.receipt?.re === id && e.receipt?.state === 'consumed');
    assert.ok(parked, `B outbox holds the consumed receipt: ${JSON.stringify(outbox)}`);
    assert.ok(parked.attempts >= 1, 'a failed flush counts an attempt');

    // A has seen no consumption and the limit is 1 s: its next ingest notifies the sender.
    await sleep(1500);
    await ingest(A, tight);
    assert.notEqual(rec(A, 'out', id)?.state, 'consumed');
    const notices = queueLines(A, 'me@r#8.jsonl');
    assert.equal(notices.length, 1, JSON.stringify(notices));
    assert.equal(notices[0].from, 'pa:bus');
    assert.equal(notices[0].class, 'coordination');
    assert.equal(notices[0].body, `[pa bus] Your message ${id} to win/claude@z#1 was accepted there but has not been read for 1 minutes.`);
    await ingest(A, tight);
    assert.equal(queueLines(A, 'me@r#8.jsonl').length, 1, 'the limit notice goes out exactly once');

    // Restore the route: the outbox flushes and A's ledger shows consumed.
    writeMachines(B, A, port, keyBA);
    const deadline = Date.now() + 60_000;
    while (rec(A, 'out', id)?.state !== 'consumed' && Date.now() < deadline) {
      await sleep(700);
      await ingest(B, tight);
      await ingest(A, tight);
    }
    assert.equal(rec(A, 'out', id)?.state, 'consumed');
    const after = readFileSync(join(B.home, 'bus', 'outbox.jsonl'), 'utf8').split('\n').filter(Boolean);
    assert.equal(after.length, 0, 'the outbox is drained');
  });

  it('scenario 9: a conversation addressee becomes a card in the conversation, no worker starts, the pending count reaches the next turn', async () => {
    // B's launcher record, so the real hook launcher finds the checked-out scripts.
    mkdirSync(join(B.home, 'bus'), { recursive: true });
    writeFileSync(join(B.home, 'bus', 'hooks-dir'), `${HOOKS_DIR}\n`, 'utf8');
    writeFileSync(join(B.home, 'bus', 'pairs.json'), JSON.stringify({ version: 1, rows: [{ peer: 'mac', local: 'vi-0123456789ab', remote: 'me@r#1', openedBy: 'bus-000000000001', lastIn: null, recentOut: [], lastActive: new Date().toISOString() }], convs: {}, events: [] }), 'utf8');
    const send = pa(A, ['bus', 'send', `win/${CONV}`, '--from', 'me@r#1', '--body', 'please look at this card']);
    const r = await ingestWhile(B, send);
    assert.equal(r.status, 0, `${r.stdout}\n${r.stderr}`);
    const id = SENT_RE.exec(r.stdout.trim())![1];
    assert.equal(queueLines(B, 'conv+vi-0123456789ab.jsonl').length, 1);

    // The next turn is told: a worker hook pinned to the conversation prints the count.
    const hook = spawnSync('sh', [HOOK_LAUNCHER, 'bus-inject-claude.py', 'PostToolUse'], {
      input: JSON.stringify({ hook_event_name: 'PostToolUse', session_id: 's', cwd: root }),
      encoding: 'utf8',
      env: cleanEnv({
        PA_HOME: B.home,
        PYTHON: process.env.PA_TEST_PYTHON ?? '/usr/bin/python3',
        PA_WORKER_DISPATCH_ID: 'd-1',
        PA_BUS_ADDRESS: CONV,
        PA_HOOK_EVENT: 'PostToolUse',
      }),
    });
    assert.equal(hook.status, 0, hook.stderr);
    const ctx = JSON.parse(hook.stdout).hookSpecificOutput.additionalContext as string;
    assert.ok(ctx.startsWith(`[pa bus] 1 pending message(s) for ${CONV}.`), ctx);
    assert.equal(hook.stdout.includes('please look at this card'), false, 'the count never carries the body');

    // B's delivery daemon cards it through the (fake) card transport.
    const deliver = await pa(B, ['maintenance', 'run', 'bus-deliver'], { PA_PYTHON: fakePython, PA_NOTIFY_DISABLED: '0' });
    assert.equal(deliver.status, 0, `${deliver.stdout}\n${deliver.stderr}`);
    assert.ok(existsSync(pythonArgvFile), `the card transport was never invoked:\n${deliver.stdout}\n${deliver.stderr}`);
    const argv = readFileSync(pythonArgvFile, 'utf8').split('\n');
    const at = argv.indexOf('--origin-task');
    assert.ok(at >= 0 && argv[at + 1] === 'vi-0123456789ab', `argv was: ${argv.join(' | ')}`);
    assert.equal(existsSync(claudeMarker), false, 'no worker was started');

    await ingest(B);
    await ingest(A);
    const out = rec(A, 'out', id);
    assert.equal(out?.state, 'consumed');
    assert.equal(out?.reader, 'pa:card');
  });

  it('bus-link-live-check.mjs sees one accept and six refusals through the same link', async () => {
    await registerSession(B, 'claude@live#1');
    const script = join(__dirname, '..', '..', 'scripts', 'bus-link-live-check.mjs');
    const run = new Promise<Run>((resolve) => {
      const child = spawn(process.execPath, [script, 'win', 'claude@live#1'], {
        env: cleanEnv({ PA_HOME: A.home }),
        stdio: ['ignore', 'pipe', 'pipe'],
      });
      let stdout = '';
      let stderr = '';
      child.stdout.on('data', (d: Buffer) => { stdout += d.toString(); });
      child.stderr.on('data', (d: Buffer) => { stderr += d.toString(); });
      child.on('close', (code) => resolve({ status: code ?? -1, stdout, stderr }));
    });
    const r = await ingestWhile(B, run);
    assert.equal(r.status, 0, `${r.stdout}\n${r.stderr}`);
    assert.ok(r.stdout.trim().endsWith('PASS'), r.stdout);
    for (const code of ['class-denied', 'missing-tags', 'profile-mismatch', 'unknown-addressee', 'oversize', 'secret-pattern']) {
      assert.ok(r.stdout.includes(`refused ${code}`), `${code} missing:\n${r.stdout}`);
    }
  });

  it('accept-timeout: with B silent the sender fails after the wait, says so, and still writes nothing to queues/', async () => {
    const aQueues = queueFiles(A);
    const r = await pa(A, ['bus', 'send', 'win/claude@x#1', '--from', 'me@r#1', '--body', 'nobody ingests'], { PA_BUS_ACCEPT_WAIT_MS: '3000' });
    assert.equal(r.status, 1, `${r.stdout}\n${r.stderr}`);
    const first = r.stderr.split('\n')[0];
    assert.ok(first.startsWith('pa bus send: accept-timeout: spooled on win but not confirmed within 3 s;'), first);
    assert.match(first, /check 'pa bus status bus-[0-9a-f]{12}' before resending$/);
    assert.deepEqual(queueFiles(A), aQueues);
    const spooled = filesUnder(join(B.home, 'bus', 'spool', 'mac'));
    assert.ok(spooled.length >= 1, 'the message did reach B spool');
  });
});
