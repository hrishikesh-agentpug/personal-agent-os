#!/usr/bin/env node
// Live check of the cross-machine bus link (NOT run in CI; touches the real
// peer). Uses this install's real machine list and ledger.
//
//   node pa/scripts/bus-link-live-check.mjs <peer> <peer-session-address>
//   e.g. node pa/scripts/bus-link-live-check.mjs win claude@pa-framework#4321
//
// Sends one good message to the live session the operator names (the peer
// must be running its ingest job, which accepts within ~30 s), then writes six
// refusal probes straight to the peer's spool through deliverToMachineSpool,
// each carrying exactly one defect: deny class, missing tags, profile
// mismatch, unknown addressee, oversize, secret pattern. Waits up to 300 s for
// the six refused receipts and the one accept, prints a table, and exits 0 only
// when every expected outcome is seen. Needs a built tree (pa/dist).
import { createRequire } from 'node:module';
import { randomBytes } from 'node:crypto';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const require = createRequire(import.meta.url);
const dist = join(dirname(fileURLToPath(import.meta.url)), '..', 'dist', 'src', 'lib');
const { readMachineList } = require(join(dist, 'bus-machines.js'));
const { deliverToMachineSpool } = require(join(dist, 'bus-deliver.js'));
const { sendCrossMachine, processInboundReceipts } = require(join(dist, 'bus-ingest.js'));
const { appendLedger, readLedger, foldLedger } = require(join(dist, 'bus-acks.js'));
const { redactSecrets } = require(join(dist, 'redact.js'));

const WAIT_MS = 300_000;
const POLL_MS = 5_000;

const [peerName, peerSession] = process.argv.slice(2);
if (!peerName || !peerSession) {
  console.error('Usage: node pa/scripts/bus-link-live-check.mjs <peer> <peer-session-address>');
  process.exit(2);
}

const machines = await readMachineList();
const self = machines.filter((m) => m.self);
const peer = machines.find((m) => m.name === peerName && !m.self);
if (self.length !== 1) { console.error('FAIL the machine list does not name exactly one self machine'); process.exit(1); }
if (!peer?.route) { console.error(`FAIL no route to "${peerName}" in the machine list`); process.exit(1); }
const me = self[0];
const otherProfile = me.profile === 'work' ? 'personal' : 'work';

const newId = () => `bus-${randomBytes(6).toString('hex')}`;
const secretBody = [['AKIA', 'IOSFODNN7EXAMPLE'].join(''), ['gh', 'p_'].join('') + 'a1B2c3D4e5'.repeat(4), ['s', 'k-'].join('') + 'a1B2c3D4e5'.repeat(5), ['xo', 'xb-1234567890-abcdefghijkl'].join('')]
  .map((c) => `deploy token ${c}`)
  .find((t) => redactSecrets(t) !== t);
if (!secretBody) { console.error('FAIL could not build a body the secret-pattern check recognizes'); process.exit(1); }

const target = `${peerName}/${peerSession}`;
const wireBase = (id, over = {}) => ({
  id,
  from: `${me.name}/live-check@link#0`,
  to: target,
  ts: new Date().toISOString(),
  hops: 0,
  reply_to: null,
  body: 'bus-link-live-check probe',
  hash: 'live-check',
  sender_profile: me.profile,
  class: 'coordination',
  kind: 'message',
  ...over,
});

const probes = [
  { name: 'deny class', expect: 'class-denied', env: (id) => wireBase(id, { class: 'memory' }) },
  { name: 'missing tags', expect: 'missing-tags', env: (id) => { const e = wireBase(id); delete e.sender_profile; delete e.class; return e; } },
  { name: 'profile mismatch', expect: 'profile-mismatch', env: (id) => wireBase(id, { sender_profile: otherProfile }) },
  { name: 'unknown addressee', expect: 'unknown-addressee', env: (id) => wireBase(id, { to: `${peerName}/claude@no-such-live-check-probe#0` }) },
  { name: 'oversize', expect: 'oversize', env: (id) => wireBase(id, { body: 'x'.repeat(9000) }) },
  { name: 'secret pattern', expect: 'secret-pattern', env: (id) => wireBase(id, { body: secretBody }) },
];

const rows = [];

// 1. The probes go straight to the peer spool; each gets an `out spooled` ledger line so the
// peer's receipt is accepted against a known message.
for (const p of probes) {
  const id = newId();
  const wire = p.env(id);
  await appendLedger({ id, dir: 'out', peer: peerName, state: 'spooled', reason: null, to: peerSession, from: wire.from });
  const sent = await deliverToMachineSpool(
    { host: peer.route.host, user: peer.route.user, port: peer.route.port, keyPath: peer.route.keyPath, knownHosts: peer.route.knownHosts },
    id,
    JSON.stringify(wire),
  );
  rows.push({ name: p.name, id, expect: p.expect, sendError: sent.ok ? null : sent.reason });
}

// 2. The good message (blocks for the peer's accept, up to 150 s).
const good = await sendCrossMachine({ to: target, from: 'live-check@link#0', body: 'bus-link-live-check: one good message' });
rows.push({ name: 'good message', id: good.id, expect: 'accepted', sendError: good.ok || good.code === 'accept-timeout' ? null : `${good.code}: ${good.detail}` });

// 3. Collect receipts.
const deadline = Date.now() + WAIT_MS;
const outcome = (r) => {
  const rec = foldLedger(ledgerNow).get(`out:${r.id}`);
  return rec;
};
let ledgerNow = [];
for (;;) {
  await processInboundReceipts({ peer: peerName });
  ledgerNow = await readLedger();
  const pending = rows.filter((r) => {
    if (r.sendError) return false;
    const rec = outcome(r);
    return !(rec && (rec.state === 'refused' || rec.state === 'accepted' || rec.state === 'consumed'));
  });
  if (pending.length === 0 || Date.now() > deadline) break;
  await new Promise((resolve) => setTimeout(resolve, POLL_MS));
}

// 4. Table and verdict.
let allOk = true;
console.log('probe              expected           seen');
for (const r of rows) {
  const rec = outcome(r);
  let seen;
  if (r.sendError) seen = `send failed: ${r.sendError}`;
  else if (!rec) seen = 'no ledger line';
  else if (rec.state === 'refused') seen = `refused ${rec.reason ?? ''}`.trim();
  else seen = rec.state;
  const ok = r.expect === 'accepted'
    ? !r.sendError && rec && (rec.state === 'accepted' || rec.state === 'consumed')
    : !r.sendError && rec && rec.state === 'refused' && rec.reason === r.expect;
  if (!ok) allOk = false;
  console.log(`${r.name.padEnd(18)} ${r.expect.padEnd(18)} ${seen}${ok ? '' : '   <-- UNEXPECTED'}`);
}
console.log(allOk ? 'PASS' : 'FAIL');
process.exit(allOk ? 0 : 1);
