// E6: the machines exchange their framework changes through the private repo (`pa update --from peers`),
// apart from publication. A trunk that already holds the other machine's commits still publishes, and a
// machine records a publication of commits it already has instead of merging them a second time.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { createWorld, World } from './helpers/flow-world.js';

const T = { timeout: 300_000 };
let w: World;
const s: { a?: string; p?: string } = {};

before(async () => { w = await createWorld(); });
after(async () => { await w.destroy(); });

const sha12 = (x: string): string => x.slice(0, 12);
const line = (dir: string, rel: string, n: number): string => readFileSync(join(dir, rel), 'utf8').split('\n')[n - 1];
const privTip = (branch: string): string => w.bare(w.priv, ['rev-parse', `refs/heads/${branch}`]);

test('each machine gets the other machine\'s commits through the private repo', T, async () => {
  s.a = w.commit(w.mac, { 'lib/sum.mjs': w.withLine(w.mac, 'lib/sum.mjs', 1, "export const tag = 'mac';") }, 'mac change A');
  const b = w.commit(w.win, { 'shared.txt': w.withLine(w.win, 'shared.txt', 3, 'win') }, 'win change B');

  // The Mac goes first: Windows has shared nothing yet, so the Mac only shares A.
  const r1 = await w.pa(w.mac, ['update', '--from', 'peers']);
  assert.ok(r1.lines.includes('UPDATE FROM peers UP-TO-DATE'), r1.stdout + r1.stderr);
  assert.ok(r1.lines.includes(`UPDATE FROM peers SHARED mac tip=${s.a}`), r1.stdout + r1.stderr);
  assert.equal(r1.status, 0, r1.stdout + r1.stderr);
  assert.equal(privTip('mac'), s.a);

  // Windows merges A and shares B together with the merge.
  const r2 = await w.pa(w.win, ['update', '--from', 'peers']);
  assert.ok(r2.lines.some((l) => /^SYNC-IN MERGED [0-9a-f]{12}\.\.[0-9a-f]{12} commits=1$/.test(l)), r2.stdout + r2.stderr);
  assert.ok(r2.lines.includes('UPDATE FROM peers DONE'), r2.stdout + r2.stderr);
  // No exit-code check after a merge: the rebuild and verify-install that follow it judge the stand-in
  // world's install, not the exchange (E1 leaves the same step unchecked).
  const winTip = w.trunkTip(w.win);
  assert.ok(w.isAncestor(join(w.win.trunk, '.git'), s.a, winTip), 'Windows trunk must hold A');
  assert.ok(w.isAncestor(join(w.win.trunk, '.git'), b, winTip), 'Windows trunk must keep B');
  assert.ok(r2.lines.includes(`UPDATE FROM peers SHARED windows tip=${winTip}`), r2.stdout + r2.stderr);
  assert.equal(privTip('windows'), winTip);
  assert.equal(line(w.win.trunk, 'lib/sum.mjs', 1), "export const tag = 'mac';");

  // The Mac picks up B.
  const r3 = await w.pa(w.mac, ['update', '--from', 'peers']);
  assert.ok(r3.lines.includes('UPDATE FROM peers DONE'), r3.stdout + r3.stderr);
  assert.equal(line(w.mac.trunk, 'shared.txt', 3), 'win');
  assert.equal(line(w.mac.trunk, 'lib/sum.mjs', 1), "export const tag = 'mac';");
  assert.equal(w.git(w.mac.trunk, ['rev-parse', 'HEAD^{tree}']), w.git(w.win.trunk, ['rev-parse', 'HEAD^{tree}']), 'both trunks hold the same files');

  // The exchange settles: further rounds on both machines bring in nothing and make no new commit.
  const settled = [w.trunkTip(w.mac), w.trunkTip(w.win)];
  for (let round = 0; round < 2; round++) {
    for (const m of [w.mac, w.win]) {
      const r = await w.pa(m, ['update', '--from', 'peers']);
      assert.ok(r.lines.includes('UPDATE FROM peers UP-TO-DATE'), `round ${round} ${m.name}: ${r.stdout}${r.stderr}`);
      assert.equal(r.status, 0, r.stdout + r.stderr);
    }
  }
  assert.deepEqual([w.trunkTip(w.mac), w.trunkTip(w.win)], settled, 'no empty merge commits pile up');
  const st = JSON.parse(readFileSync(join(w.win.home, 'flow', 'exchange-state.json'), 'utf8'));
  assert.equal(st.ok, true); assert.equal(st.failingSince, null);
});

test('the mac publishes a trunk that already holds windows commits', T, async () => {
  assert.ok(s.a, 'E6.1 must have run');
  // Windows keeps working on the line it changed in B; the Mac does not have this yet.
  w.commit(w.win, { 'shared.txt': w.withLine(w.win, 'shared.txt', 3, 'win-2') }, 'win change C');
  const macTree = w.git(w.mac.trunk, ['rev-parse', 'HEAD^{tree}']);
  const h = await w.handover(w.mac, w.writeMessage(w.mac, 'Mac and Windows changes\n\nSets the sum tag and one shared line.\n'));
  assert.match(h.run.last, /^FLOW HANDOVER OK /, h.run.stdout + h.run.stderr);
  const pub = await w.publish(h.tag, 2);
  assert.match(pub.last, /^FLOW PUBLISH PUBLISHED/, pub.stdout + pub.stderr);
  s.p = w.publicTip();
  assert.equal(w.bare(w.pub, ['rev-parse', `${s.p}^{tree}`]), macTree);
});

test('windows takes the publication without a false conflict', T, async () => {
  assert.ok(s.p, 'E6.2 must have published');
  const r = await w.pa(w.win, ['update', '--from', 'merge']);
  assert.ok(r.lines.some((l) => l.startsWith(`SYNC-IN RECORDED ${sha12(s.p!)}`)), r.stdout + r.stderr);
  // The Mac's own merge commit is not on Windows yet, so the candidate is merged for real (its history, not the
  // rewritten publication), and the publication is then only recorded.
  assert.ok(!r.lines.some((l) => l.includes('CONFLICT') || (l.startsWith('SYNC-IN MERGED') && !l.includes(' candidate-of='))), r.stdout);
  assert.equal(line(w.win.trunk, 'shared.txt', 3), 'win-2');
});

test('a line both machines changed pauses the exchange with a page', T, async () => {
  assert.ok(s.p, 'E6.2 must have published');
  w.commit(w.mac, { 'shared.txt': w.withLine(w.mac, 'shared.txt', 5, 'mac-5') }, 'mac change D');
  const winBefore = w.commit(w.win, { 'shared.txt': w.withLine(w.win, 'shared.txt', 5, 'win-5') }, 'win change E');
  const r1 = await w.pa(w.mac, ['update', '--from', 'peers']);
  assert.ok(r1.lines.some((l) => l.startsWith('UPDATE FROM peers SHARED mac ')), r1.stdout + r1.stderr);
  const r2 = await w.pa(w.win, ['update', '--from', 'peers']);
  assert.ok(r2.lines.includes('UPDATE FROM peers CONFLICT'), r2.stdout + r2.stderr);
  assert.equal(r2.status, 3, r2.stdout + r2.stderr);
  assert.equal(w.trunkTip(w.win), winBefore, 'the Windows trunk must not move');
  assert.equal(line(w.win.trunk, 'shared.txt', 5), 'win-5');
  assert.equal(w.git(w.win.trunk, ['status', '--porcelain']), '', 'the trunk must stay clean');
  const wt = join(w.win.home, 'flow', 'wt');
  const left = existsSync(wt) ? readdirSync(wt).filter((d) => d.startsWith('sync-')) : [];
  assert.deepEqual(left, [], 'no conflict worktree may pile up');
  // Windows still shares its own work, so the Mac can see it.
  assert.ok(r2.lines.includes(`UPDATE FROM peers SHARED windows tip=${winBefore}`), r2.stdout + r2.stderr);
  const pages = w.pages().filter((p) => p.dedupKey === 'flow-exchange-conflict:windows');
  assert.equal(pages.length, 1, JSON.stringify(w.pages()));
  assert.match(pages[0].body, /shared\.txt/);
  assert.match(pages[0].body, /mac/);
  const st = JSON.parse(readFileSync(join(w.win.home, 'flow', 'exchange-state.json'), 'utf8'));
  assert.equal(st.ok, false); assert.equal(st.word, 'CONFLICT'); assert.match(String(st.failingSince), /^\d{4}-/);
});
