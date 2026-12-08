// E2 (build-spec section 6, WP-10): the privacy judge. Red until WP-13a..WP-17 land.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createWorld, World, requestedAt, PRIVATE_TOKEN } from './helpers/flow-world.js';

const T = { timeout: 300_000 };
const MSG = 'Add a helper file\n\nAdds one new helper file.\n';

async function world(fn: (w: World) => Promise<void>): Promise<void> {
  const w = await createWorld();
  try { await fn(w); } finally { await w.destroy(); }
}

/** mac commit + handover + Windows verdict; returns the approval tag. */
async function approved(w: World, files: Record<string, string>, message = MSG, peer = true): Promise<string> {
  w.commit(w.mac, files, 'mac change');
  const h = await w.handover(w.mac, w.writeMessage(w.mac, message));
  assert.match(h.run.last, /^FLOW HANDOVER OK /, h.run.stdout + h.run.stderr);
  if (peer) {
    const v = w.verdictRef('windows', h.tag);
    assert.ok(await w.peerUntil(() => w.hasTag(v), 60_000), `Windows verdict tag ${v} did not appear within 60 s`);
  }
  return h.tag;
}

// `messageCarriesToken`: E2.2 puts the private string in the public message itself, and the approval tag
// holds that message verbatim by contract (2.2), so the tag scan skips approval tags there; every record the
// flow itself writes (verdicts, outcome) and every output and ledger line is still scanned.
function assertRefused(w: World, r: { status: number; last: string }, tag: string, before: string, messageCarriesToken = false): void {
  assert.equal(r.last, `FLOW PUBLISH REFUSED approval=${tag} reason=privacy`);
  assert.equal(r.status, 6);
  assert.equal(w.publicTip(), before, 'merge must not move');
  const outcomes = w.tagNames(w.priv, 'outcome/mac/'); // full names: outcome/mac/<stamp>
  assert.equal(outcomes.length, 1, `outcome tags: ${outcomes.join(',')}`);
  assert.match(w.tagMessage(w.priv, outcomes[0]) ?? '', /^result: refused$/m);
  assert.ok(w.transcript.length > 0, 'no process output was captured');
  const everything = [...w.transcript, w.allPrivateTagMessages({ skipApprovals: messageCarriesToken }), w.ledgerText()].join('\n');
  assert.ok(!everything.includes(PRIVATE_TOKEN), 'the private token leaked into an output, tag message or ledger line');
}

test('private string in the tree refuses', T, () => world(async (w) => {
  const tag = await approved(w, { 'lib/x.txt': `value ${PRIVATE_TOKEN}\n` });
  const before = w.publicTip();
  assertRefused(w, await w.publish(tag, 2), tag, before);
}));

test('private string in the message refuses', T, () => world(async (w) => {
  const tag = await approved(w, { 'lib/x.txt': 'clean file\n' }, `Mention ${PRIVATE_TOKEN}\n\nBody.\n`);
  const before = w.publicTip();
  assertRefused(w, await w.publish(tag, 2), tag, before, true);
}));

test('string only on the Windows list refuses', T, () => world(async (w) => {
  const tag = await approved(w, { 'lib/x.txt': 'value ZZWINONLYZZ\n' });
  const before = w.publicTip();
  const r = await w.publish(tag, 2);
  assert.equal(r.last, `FLOW PUBLISH REFUSED approval=${tag} reason=privacy`);
  assert.equal(r.status, 6);
  assert.equal(w.publicTip(), before);
  assert.match(w.tagMessage(w.priv, w.verdictRef('mac', tag)) ?? '', /^result: CLEAN$/m);
  assert.match(w.tagMessage(w.priv, w.verdictRef('windows', tag)) ?? '', /^result: DIRTY$/m);
}));

test('missing Windows verdict queues, then pages after 24 hours', T, () => world(async (w) => {
  const tag = await approved(w, { 'lib/x.txt': 'clean file\n' }, MSG, false);
  const before = w.publicTip();
  const r = await w.publish(tag, 0);
  assert.equal(r.last, `FLOW PUBLISH QUEUED approval=${tag} missing=windows`);
  assert.equal(r.status, 10);
  assert.equal(w.publicTip(), before);
  const at = requestedAt(w, tag);
  assert.ok(at, 'approval tag has no requested-at line');
  const asOf = new Date(new Date(at).getTime() + 25 * 3_600_000).toISOString();
  const d = await w.pa(w.mac, ['flow', 'detect', 'queue', '--as-of', asOf]);
  assert.equal(d.last, `FLOW DETECT queue ALARM approval=${tag} ageH=25`);
  assert.equal(d.status, 8);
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
