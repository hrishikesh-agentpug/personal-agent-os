// E1 (build-spec section 6, WP-10): publication, outsider merges and sync-in, in one stand-in world.
// Red until WP-13a..WP-17 land. Drives processes only (see helpers/flow-world.ts).
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, writeFileSync, existsSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import { join } from 'node:path';
import { createWorld, World, PUBLIC_NAME, PUBLIC_EMAIL, FLOW_PY } from './helpers/flow-world.js';

const T = { timeout: 300_000 };
let w: World;
// Shared state of the sequence (each later scenario needs the earlier ones).
const s: { a?: string; msg1?: string; tag1?: string; p1?: string; c1?: string; q?: string; p2?: string; conflictWt?: string; bTip?: string; tips: string[]; aTree?: string } = { tips: [] };

before(async () => { w = await createWorld(); s.tips.push(w.S0); });
after(async () => { await w.destroy(); });

test('world helper is runner-portable', () => {
  // Source guard for the three constructs that made CI red on runners without
  // this Mac's private layout or a POSIX shell: a hardcoded runtime path, a
  // hardcoded POSIX PATH, and /bin/echo as the power command.
  const src = readFileSync(join(__dirname, 'helpers', 'flow-world.js'), 'utf8');
  for (const banned of ['.local/pa-runtime', '/usr/bin:/bin', '/bin/echo']) {
    assert.ok(!src.includes(banned), `flow-world.js still hardcodes ${banned}`);
  }
  const r = spawnSync(FLOW_PY, ['-c', 'import sys; print(sys.version_info[0])'], { encoding: 'utf8' });
  assert.equal(r.status, 0, `FLOW_PY is not runnable: ${r.stderr}`);
  assert.equal((r.stdout ?? '').trim(), '3');
});

const sha12 = (x: string): string => x.slice(0, 12);

test('mac publication is one commit', T, async () => {
  assert.ok(existsSync(FLOW_PY), `flow Python missing: ${FLOW_PY}`);
  const a = w.commit(w.mac, {
    'lib/sum.mjs': w.withLine(w.mac, 'lib/sum.mjs', 1, "export const tag = 'mac';"),
    'shared.txt': w.withLine(w.mac, 'shared.txt', 3, 'mac'),
  }, 'mac change A');
  s.a = a;
  s.aTree = w.git(w.mac.trunk, ['rev-parse', `${a}^{tree}`]);
  s.msg1 = 'Mac change to the sum tag\n\nSets the tag constant and one shared line.\n';
  const msgFile = w.writeMessage(w.mac, s.msg1);
  const h = await w.handover(w.mac, msgFile);
  assert.match(h.run.last, /^FLOW HANDOVER OK approval=approval\/mac\/\S+ candidate=[0-9a-f]{40} base=[0-9a-f]{40} uncommitted=\d+$/, h.run.stdout + h.run.stderr);
  s.tag1 = h.tag;
  // No privacy read before merge (operator decision 2026-12-10): the publication needs no verdict.
  const pub = await w.publish(h.tag, 2);
  assert.match(pub.last, /^FLOW PUBLISH PUBLISHED/, pub.stdout + pub.stderr);
  const p1 = w.publicTip();
  assert.equal(pub.last, `FLOW PUBLISH PUBLISHED approval=${h.tag} merge=${sha12(w.S0)}..${sha12(p1)} commit=${p1}`);
  assert.equal(pub.status, 0);
  s.p1 = p1; s.tips.push(p1);
  assert.equal(w.bare(w.pub, ['rev-list', '--parents', '-n', '1', p1]), `${p1} ${w.S0}`);
  assert.equal(w.bare(w.pub, ['rev-parse', `${p1}^{tree}`]), s.aTree);
  assert.equal(w.bare(w.pub, ['log', '-1', '--format=%an|%ae|%cn|%ce', p1]), `${PUBLIC_NAME}|${PUBLIC_EMAIL}|${PUBLIC_NAME}|${PUBLIC_EMAIL}`);
  assert.equal(w.bare(w.pub, ['log', '-1', '--format=%B', p1]).trimEnd(), s.msg1.trimEnd());
  const outcomes = w.tagNames(w.priv, 'outcome/mac/'); // full names: outcome/mac/<stamp>
  assert.equal(outcomes.length, 1, `outcome tags: ${outcomes.join(',')}`);
  assert.match(w.tagMessage(w.priv, outcomes[0]) ?? '', /^result: published$/m);
});

test('outsider pull request merged', T, async () => {
  assert.ok(s.p1, 'E1.1 must have published P1');
  const { c, q } = w.outsiderMerge({ 'contrib.txt': 'contrib from the outsider\n' }, 7);
  s.q = q; s.c1 = c; s.tips.push(q);
  assert.equal(w.publicTip(), q);
  assert.equal(w.bare(w.pub, ['rev-list', '--parents', '-n', '1', q]), `${q} ${s.p1} ${c}`);
});

test('windows sync-in conflicts only on the line both edited', T, async () => {
  assert.ok(s.q, 'E1.2 must have merged Q');
  s.bTip = w.commit(w.win, { 'shared.txt': w.withLine(w.win, 'shared.txt', 3, 'win') }, 'win change B');
  const r = await w.pa(w.win, ['update', '--from', 'merge']);
  const line = r.lines.find((l) => l.startsWith('SYNC-IN CONFLICT'));
  assert.ok(line, r.stdout + r.stderr);
  const m = /^SYNC-IN CONFLICT worktree=(.+) files=1$/.exec(line!);
  assert.ok(m, line);
  s.conflictWt = m![1];
  const rec = JSON.parse(readFileSync(join(s.conflictWt, '.sync-in-conflict.json'), 'utf8'));
  // O13: {"v":1,"files":[<repo-relative paths, sorted>],"stretch":{"first":<sha40>,"last":<sha40>},"tip":<sha40>}
  // P1 is the Mac's publication of A, which Windows does not hold yet: sync-in merges A itself (the real
  // history, not the rewritten publication), so the conflict sits in that merge; tip is the walk's start (B).
  assert.deepEqual(rec, { v: 1, files: ['shared.txt'], stretch: { first: s.a, last: s.a }, tip: s.bTip }, JSON.stringify(rec));
});

test('continue after resolution, windows publishes', T, async () => {
  assert.ok(s.conflictWt, 'E1.3 must have left a conflict worktree');
  writeFileSync(join(s.conflictWt, 'shared.txt'), 'line 1\nline 2\nmac+win\nline 4\nline 5\n');
  const c = await w.pa(w.win, ['update', '--from', 'merge', '--continue', s.conflictWt]);
  assert.ok(c.lines.some((l) => /^SYNC-IN DONE .* merged=1$/.test(l)), c.stdout + c.stderr);
  assert.ok(!c.lines.some((l) => l.includes('CONFLICT')), c.stdout);
  // The next sync-in records P1 (its candidate A is now in the trunk) and merges the outsider's Q.
  const again = await w.pa(w.win, ['update', '--from', 'merge']);
  assert.ok(again.lines.some((l) => l.startsWith(`SYNC-IN RECORDED ${sha12(s.p1!)}`)), again.stdout + again.stderr);
  assert.ok(again.lines.includes(`SYNC-IN MERGED ${sha12(s.q!)}..${sha12(s.q!)} commits=1`), again.stdout + again.stderr);
  const msg = 'Windows change merged with the mac change\n\nCombines both edits of the shared line.\n';
  const h = await w.handover(w.win, w.writeMessage(w.win, msg));
  assert.match(h.run.last, /^FLOW HANDOVER OK /, h.run.stdout + h.run.stderr);
  const pub = await w.publish(h.tag, 2);
  assert.match(pub.last, /^FLOW PUBLISH PUBLISHED/, pub.stdout + pub.stderr);
  s.p2 = w.publicTip(); s.tips.push(s.p2);
  assert.equal(w.bare(w.pub, ['rev-list', '--parents', '-n', '1', s.p2]), `${s.p2} ${s.q}`);
});

test('mac records its own publication and merges the rest', T, async () => {
  assert.ok(s.p2 && s.p1 && s.q, 'E1.1 to E1.4 must have run');
  const a2 = w.commit(w.mac, { 'lib/sum.mjs': w.withLine(w.mac, 'lib/sum.mjs', 1, "export const tag = 'mac-b';") }, 'mac change A2');
  const r = await w.pa(w.mac, ['update', '--from', 'merge']);
  const recorded = r.lines.findIndex((l) => l.startsWith(`SYNC-IN RECORDED ${sha12(s.p1!)}`));
  // Q is the outsider's commit; P2 is Windows' publication, whose candidate the Mac lacks, so the candidate is
  // merged for real and P2 is then recorded.
  const merged = r.lines.findIndex((l) => l === `SYNC-IN MERGED ${sha12(s.q!)}..${sha12(s.q!)} commits=1`);
  assert.ok(r.lines.some((l) => / candidate-of=/.test(l) && l.endsWith(`candidate-of=${sha12(s.p2!)}`)), r.stdout + r.stderr);
  assert.ok(r.lines.some((l) => l.startsWith(`SYNC-IN RECORDED ${sha12(s.p2!)}`)), r.stdout + r.stderr);
  assert.ok(recorded >= 0, r.stdout + r.stderr);
  assert.ok(merged >= 0, r.stdout + r.stderr);
  assert.ok(recorded < merged, `RECORDED must come before MERGED: ${r.stdout}`);
  assert.ok(!r.lines.some((l) => l.includes('CONFLICT')), r.stdout);
  assert.equal(readFileSync(join(w.mac.trunk, 'shared.txt'), 'utf8').split('\n')[2], 'mac+win');
  assert.equal(readFileSync(join(w.mac.trunk, 'lib/sum.mjs'), 'utf8').split('\n')[0], "export const tag = 'mac-b';");
  assert.match(a2, /^[0-9a-f]{40}$/);
});

test('tree-equal outsider commit is merged, not recorded', T, async () => {
  assert.ok(s.p2, 'E1.4 must have run');
  const { q } = w.outsiderMergeWithTree(w.mac.trunk, 'refs/heads/mac', 8);
  s.tips.push(q);
  const r = await w.pa(w.mac, ['update', '--from', 'merge']);
  assert.ok(r.lines.some((l) => l.startsWith(`SYNC-IN MERGED ${sha12(q)}`)), r.stdout + r.stderr);
  assert.ok(!r.lines.some((l) => l.startsWith(`SYNC-IN RECORDED ${sha12(q)}`)), r.stdout);
});

test('forged outcome with a different tree is merged, not recorded', T, async () => {
  assert.ok(s.tag1, 'E1.1 must have produced an approval');
  const prior = w.publicTip();
  const { q } = w.outsiderMerge({ 'contrib2.txt': 'second outsider file\n' }, 9);
  s.tips.push(q);
  w.copyPublicCommitToPrivate(q);
  w.forgeTag('outcome/mac/20261205T235959Z', q,
    `pa-flow-outcome v1\napproval: ${s.tag1}\nresult: published\npublished: ${q}\nmerge-before: ${prior}\nmerge-after: ${q}\nreason: none\nat: 2026-12-05T23:59:59Z\n`);
  const r = await w.pa(w.mac, ['update', '--from', 'merge']);
  assert.ok(r.lines.some((l) => l.startsWith(`SYNC-IN MERGED ${sha12(q)}`)), r.stdout + r.stderr);
  assert.ok(!r.lines.some((l) => l.startsWith(`SYNC-IN RECORDED ${sha12(q)}`)), r.stdout);
});

test('public branches only move forward and every commit is explained', T, async () => {
  assert.ok(s.tips.length >= 5, `recorded tips: ${s.tips.length}`);
  for (let i = 1; i < s.tips.length; i++) {
    assert.ok(w.isAncestor(w.pub, s.tips[i - 1], s.tips[i]), `tip ${i - 1} is not an ancestor of tip ${i}`);
  }
  const r = await w.pa(w.mac, ['flow', 'privacy-check', '--commit', w.publicTip(), '--since', w.S0]);
  assert.match(r.last, /^FLOW PRIVACY CLEAN commits=\d+$/, r.stdout + r.stderr);
});
