// E2 (build-spec section 6; operator decision 2026-12-10): the ONE privacy read. Publication into the merge branch
// needs no verdict; the publisher's read before merge moves to main (`pa flow privacy-check`) judges the tree
// and every public commit message, and no other machine starts a read.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createWorld, World, PRIVATE_TOKEN } from './helpers/flow-world.js';

const T = { timeout: 300_000 };
const MSG = 'Add a helper file\n\nAdds one new helper file.\n';

async function world(fn: (w: World) => Promise<void>): Promise<void> {
  const w = await createWorld();
  try { await fn(w); } finally { await w.destroy(); }
}

/** mac commit + handover + publication (no read before merge); returns the approval tag. */
async function published(w: World, files: Record<string, string>, message = MSG): Promise<string> {
  w.commit(w.mac, files, 'mac change');
  const h = await w.handover(w.mac, w.writeMessage(w.mac, message));
  assert.match(h.run.last, /^FLOW HANDOVER OK /, h.run.stdout + h.run.stderr);
  const pub = await w.publish(h.tag, 0);
  assert.match(pub.last, /^FLOW PUBLISH PUBLISHED /, pub.stdout + pub.stderr);
  assert.equal(pub.status, 0);
  return h.tag;
}

/** The nightly read over S0..merge on the publisher. */
async function nightlyRead(w: World): Promise<{ last: string; status: number }> {
  const r = await w.pa(w.mac, ['flow', 'privacy-check', '--commit', w.publicTip(), '--since', w.S0]);
  return { last: r.last, status: r.status };
}

// `messageCarriesToken`: the private string sits in the public message itself, and the approval tag holds that
// message verbatim by contract (2.2), so the tag scan skips approval tags there; every record the flow itself
// writes, every output and every ledger line is still scanned.
function assertNoLeak(w: World, messageCarriesToken = false): void {
  assert.ok(w.transcript.length > 0, 'no process output was captured');
  const everything = [...w.transcript, w.allPrivateTagMessages({ skipApprovals: messageCarriesToken }), w.ledgerText()].join('\n');
  assert.ok(!everything.includes(PRIVATE_TOKEN), 'the private token leaked into an output, tag message or ledger line');
}

test('a clean publication passes the nightly read without any earlier read', T, () => world(async (w) => {
  const tag = await published(w, { 'lib/x.txt': 'clean file\n' });
  assert.equal(w.tagNames(w.priv, 'verdict/').length, 0, 'publication must not wait for or record a verdict');
  const r = await nightlyRead(w);
  assert.equal(r.last, 'FLOW PRIVACY CLEAN commits=1');
  assert.equal(r.status, 0);
  assert.ok(tag);
}));

test('a private string in the tree stops the nightly read (can-fail pair of the clean case)', T, () => world(async (w) => {
  await published(w, { 'lib/x.txt': `value ${PRIVATE_TOKEN}\n` });
  const r = await nightlyRead(w);
  assert.match(r.last, /^FLOW PRIVACY HIT locations=\d+$/);
  assert.equal(r.status, 6);
  assertNoLeak(w);
}));

test('a private string in a publication message stops the nightly read', T, () => world(async (w) => {
  await published(w, { 'lib/x.txt': 'clean file\n' }, `Mention ${PRIVATE_TOKEN}\n\nBody.\n`);
  const r = await nightlyRead(w);
  assert.match(r.last, /^FLOW PRIVACY HIT locations=\d+$/);
  assert.equal(r.status, 6);
  assertNoLeak(w, true);
}));

test('the Windows peer starts no privacy read', T, () => world(async (w) => {
  w.commit(w.mac, { 'lib/x.txt': 'clean file\n' }, 'mac change');
  const h = await w.handover(w.mac, w.writeMessage(w.mac, MSG));
  assert.match(h.run.last, /^FLOW HANDOVER OK /, h.run.stdout + h.run.stderr);
  const v = w.verdictRef('windows', h.tag);
  assert.equal(await w.peerUntil(() => w.hasTag(v), 15_000), false, 'the peer must not record a verdict');
  assert.equal(w.tagNames(w.priv, 'verdict/').length, 0);
}));

test('publisher hook refuses a push without a ledger intent', T, () => world(async (w) => {
  const pc = `${w.mac.home}/flow/publisher.git`;
  const tip = w.bare(pc, ['rev-parse', 'refs/heads/merge']);
  const raw = w.bare(pc, ['commit-tree', `${tip}^{tree}`, '-p', tip, '-m', 'raw push']);
  const r = await w.spawnProc('git', ['--git-dir', pc, 'push', 'public', `${raw}:refs/heads/merge`],
    { cwd: w.mac.trunk, env: w.env(w.mac) }).done;
  assert.ok(!r.timedOut, 'the raw push hung');
  assert.notEqual(r.status, 0, 'the raw push must be refused');
  assert.ok(r.stderr.includes('PUBLISHER HOOK REFUSED refs/heads/merge'), r.stderr);
  assert.equal(w.publicTip(), w.S0);
}));
