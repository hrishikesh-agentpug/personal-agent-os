import './test-env-guard.js';
// D2/D5 (2026-12-06): a machine-list entry with `transport: "local"` + `paHome`
// is a PROFILE PEER on this machine. `pa bus send <peer>/<addr>` writes the wire
// envelope straight into <peerHome>/bus/spool/<selfName>/ — no ssh, no receipt.
// Black-box: every case spawns `node dist/bin/pa.js bus …` against a sender
// mkdtemp PA_HOME and a separate peer mkdtemp PA_HOME.
import { describe, it, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'child_process';
import { mkdirSync, mkdtempSync, readFileSync, readdirSync, existsSync, rmSync, writeFileSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import { createTempPaHome, cleanup } from './helpers.js';

const PA_JS = join(__dirname, '..', 'bin', 'pa.js');
const BUS_ID_RE = /^bus-[0-9a-f]{12}$/;

let home: string;
let peerHome: string;
let aux: string;
let repo: string;

beforeEach(async () => {
  home = await createTempPaHome();
  peerHome = mkdtempSync(join(tmpdir(), 'pa-peer-home-'));
  aux = mkdtempSync(join(tmpdir(), 'pa-peer-local-aux-'));
  repo = join(aux, 'data-repo');
  mkdirSync(repo, { recursive: true });
});
afterEach(async () => {
  rmSync(peerHome, { recursive: true, force: true });
  rmSync(aux, { recursive: true, force: true });
  await cleanup(home);
});

/** This install's profile: config.yaml -> data repo -> pa-profile.json. */
function installProfile(profile: string): void {
  writeFileSync(join(repo, 'pa-profile.json'), JSON.stringify({ profile }), 'utf8');
  writeFileSync(join(home, 'config.yaml'), `profile:\n  name: test\n  data_repo: ${repo}\n`, 'utf8');
}

function writeMachines(machines: Record<string, unknown>): void {
  mkdirSync(join(home, 'bus'), { recursive: true });
  writeFileSync(join(home, 'bus', 'machines.json'), JSON.stringify({ version: 2, machines }), 'utf8');
}

/** `me` (self) + `friend` (a local-transport profile peer at peerHome). */
function selfAndPeer(selfProfile = 'work'): void {
  writeMachines({
    me: { profile: selfProfile, self: true },
    friend: { profile: 'personal', transport: 'local', paHome: peerHome },
  });
}

function pa(args: string[]): { status: number; stdout: string; stderr: string } {
  const env: NodeJS.ProcessEnv = { ...process.env, PA_HOME: home, PA_NOTIFY_DISABLED: '1' };
  for (const k of ['PA_BUS_ADDRESS', 'PA_BUS_SESSION', 'PA_WORKER', 'PA_WORKER_TENANT_ROLE', 'PA_OPERATOR_USER_ID']) delete env[k];
  const r = spawnSync(process.execPath, [PA_JS, ...args], { env, encoding: 'utf8', timeout: 60_000 });
  return { status: r.status ?? -1, stdout: r.stdout ?? '', stderr: r.stderr ?? '' };
}

const spoolDir = (): string => join(peerHome, 'bus', 'spool', 'me');
function spoolFiles(): string[] {
  if (!existsSync(spoolDir())) return [];
  return readdirSync(spoolDir()).filter((n) => BUS_ID_RE.test(n));
}
function spoolEnvelope(): any {
  const files = spoolFiles();
  assert.equal(files.length, 1, JSON.stringify(existsSync(spoolDir()) ? readdirSync(spoolDir()) : []));
  return JSON.parse(readFileSync(join(spoolDir(), files[0]), 'utf8'));
}
function ledger(): any[] {
  const p = join(home, 'bus', 'ledger.jsonl');
  if (!existsSync(p)) return [];
  return readFileSync(p, 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l));
}

describe('pa bus send to a local-transport profile peer (D2)', () => {
  it('writes one envelope under the peer spool/<self>/, ledgers spooled, prints the spooled line, exits 0', () => {
    installProfile('work');
    selfAndPeer();
    const r = pa(['bus', 'send', 'friend/claude@r#1', '--from', 'me@r#2', '--body', 'hello peer']);
    assert.equal(r.status, 0, r.stderr);

    const files = spoolFiles();
    const env = spoolEnvelope();
    assert.equal(env.id, files[0], 'the envelope id is the file name');
    assert.match(env.id, BUS_ID_RE);
    assert.equal(env.from, 'me/me@r#2', 'from is machine-qualified with the SELF name');
    assert.equal(env.to, 'friend/claude@r#1', 'to is qualified with the PEER name, like the ssh wire');
    assert.equal(env.hops, 0);
    assert.equal(env.reply_to, null);
    assert.equal(env.body, 'hello peer');
    assert.match(env.hash, /^[0-9a-f]{16}$/);
    assert.ok(Number.isFinite(Date.parse(env.ts)));
    assert.equal(env.sender_profile, 'work');
    assert.equal(env.class, 'coordination');
    assert.equal(env.kind, 'message');

    assert.deepEqual(readdirSync(spoolDir()), [files[0]], 'the hidden .tmp sibling was renamed away');

    const rec = ledger().find((l) => l.id === env.id);
    assert.ok(rec, JSON.stringify(ledger()));
    assert.equal(rec.dir, 'out');
    assert.equal(rec.peer, 'friend');
    assert.equal(rec.state, 'spooled');
    assert.equal(rec.reason, null);
    assert.equal(rec.to, 'claude@r#1', 'the ledger to is local, like the ssh path');
    assert.equal(rec.from, 'me/me@r#2');

    assert.equal(existsSync(join(home, 'bus', 'link-health.json')), false, 'no link health for a local peer');
    assert.equal(existsSync(join(home, 'bus', 'outbox.jsonl')), false, 'no outbox for a local peer');

    assert.equal(
      r.stdout.trim(),
      `${env.id} → friend/claude@r#1 spooled for local delivery`,
      r.stdout,
    );
  });

  it('a widened install profile (member2) is stamped on the wire', () => {
    installProfile('member2');
    selfAndPeer('member2');
    const r = pa(['bus', 'send', 'friend/claude@r#1', '--from', 'me@r#2', '--body', 'from member2']);
    assert.equal(r.status, 0, r.stderr);
    assert.equal(spoolEnvelope().sender_profile, 'member2');
  });

  it('an 8193-char body exits 1 with oversize and spools nothing', () => {
    installProfile('work');
    selfAndPeer();
    const r = pa(['bus', 'send', 'friend/claude@r#1', '--from', 'me@r#2', '--body', 'x'.repeat(8193)]);
    assert.equal(r.status, 1);
    assert.ok(r.stderr.split('\n')[0].startsWith('pa bus send: oversize:'), r.stderr);
    assert.equal(spoolFiles().length, 0);
  });

  it('a secret-class send is refused class-denied and spools nothing', () => {
    installProfile('work');
    selfAndPeer();
    const r = pa(['bus', 'send', 'friend/claude@r#1', '--from', 'me@r#2', '--body', 'x', '--class', 'secret']);
    assert.equal(r.status, 1);
    assert.ok(r.stderr.split('\n')[0].startsWith('pa bus send: class-denied:'), r.stderr);
    assert.equal(spoolFiles().length, 0);
  });

  it('with no self machine the send still fails no-self and spools nothing', () => {
    installProfile('work');
    writeMachines({ friend: { profile: 'personal', transport: 'local', paHome: peerHome } });
    const r = pa(['bus', 'send', 'friend/claude@r#1', '--from', 'me@r#2', '--body', 'x']);
    assert.equal(r.status, 1);
    assert.ok(r.stderr.split('\n')[0].startsWith('pa bus send: no-self:'), r.stderr);
    assert.equal(spoolFiles().length, 0);
  });
});
