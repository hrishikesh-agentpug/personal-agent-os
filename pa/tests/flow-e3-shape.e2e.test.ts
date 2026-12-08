// E3 (build-spec section 6, WP-10): shape checks of publication. Red until WP-13a..WP-17 land.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createWorld, World } from './helpers/flow-world.js';

const T = { timeout: 300_000 };
const MSG = 'Change one file\n\nChanges one file.\n';

async function world(fn: (w: World) => Promise<void>): Promise<void> {
  const w = await createWorld();
  try { await fn(w); } finally { await w.destroy(); }
}

test('stale base refuses', T, () => world(async (w) => {
  w.commit(w.mac, { 'lib/x.txt': 'x\n' }, 'mac change');
  const h = await w.handover(w.mac, w.writeMessage(w.mac, MSG));
  assert.match(h.run.last, /^FLOW HANDOVER OK /, h.run.stdout + h.run.stderr);
  w.outsiderMerge({ 'contrib.txt': 'moved\n' }, 11);
  const before = w.publicTip();
  const r = await w.publish(h.tag, 0);
  assert.equal(w.publicTip(), before, 'merge must not move');
  assert.equal(r.last, `FLOW PUBLISH REFUSED approval=${h.tag} reason=stale-base`);
  assert.equal(r.status, 4);
}));

test('foreign commits refuse', T, () => world(async (w) => {
  w.commit(w.mac, { 'lib/x.txt': 'x\n' }, 'mac change');
  w.backupPush(w.mac);
  w.git(w.win.trunk, ['fetch', '-q', 'private']);
  w.git(w.win.trunk, ['merge', '-q', '--no-edit', 'private/mac']);
  const h = await w.handover(w.win, w.writeMessage(w.win, MSG));
  assert.match(h.run.last, /^FLOW HANDOVER OK /, h.run.stdout + h.run.stderr);
  const r = await w.publish(h.tag, 0);
  assert.equal(r.last, `FLOW PUBLISH REFUSED approval=${h.tag} reason=foreign-commits`);
  assert.equal(w.publicTip(), w.S0, 'merge must not move');
  assert.equal(r.status, 7);
}));

test('verdict for different content refuses', T, () => world(async (w) => {
  w.commit(w.mac, { 'lib/x.txt': 'x\n' }, 'mac change');
  const h = await w.handover(w.mac, w.writeMessage(w.mac, MSG));
  assert.match(h.run.last, /^FLOW HANDOVER OK /, h.run.stdout + h.run.stderr);
  const candidate = w.bare(w.priv, ['rev-parse', `refs/tags/${h.tag}^{commit}`]);
  const msgHash = /^message-sha256: (\S+)$/m.exec(w.tagMessage(w.priv, h.tag) ?? '')?.[1] ?? '0'.repeat(64);
  const otherContent = w.contentId(w.priv, w.S0); // a verdict made on another commit's content
  w.forgeTag(w.verdictRef('windows', h.tag), candidate,
    `pa-flow-verdict v1\nscanner: windows\napproval: ${h.tag}\ncandidate: ${candidate}\ncontent-id: ${otherContent}\n` +
    `message-sha256: ${msgHash}\nlists: tripwires=absent identifiers=absent\n` +
    'tools: ci=0 sep=0 guard=0 strict=CLEAN judged=1/1 engine=zclaude\nresult: CLEAN\nfinished-at: 2026-12-05T12:00:00Z\nlocations: none\n');
  const r = await w.publish(h.tag, 0);
  assert.equal(r.last, `FLOW PUBLISH REFUSED approval=${h.tag} reason=tree-mismatch`);
  assert.equal(w.publicTip(), w.S0, 'merge must not move');
  assert.equal(r.status, 7);
}));

test('malformed approval refuses', T, () => world(async (w) => {
  const c = w.commit(w.mac, { 'lib/x.txt': 'x\n' }, 'mac change');
  w.backupPush(w.mac);
  const tag = 'approval/mac/20261205T120000Z';
  w.forgeTag(tag, c,
    'pa-flow-approval v1\nmachine: mac\nbase-merge: ' + w.S0 + '\ntask: none\nrequested-at: 2026-12-05T12:00:00Z\n' +
    'message-sha256: ' + '0'.repeat(64) + '\n---\nChange one file\n');
  const r = await w.publish(tag, 0);
  assert.equal(r.last, `FLOW PUBLISH REFUSED approval=${tag} reason=bad-approval`);
  assert.equal(w.publicTip(), w.S0, 'merge must not move');
  assert.equal(r.status, 7);
}));
