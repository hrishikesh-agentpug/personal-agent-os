// WP-14 (build-spec 2.6): sync-in.mjs end to end against real git repos (bare public and private
// remotes, one trunk). Covers what E1 does not: dirty-tree survival, overlap refusal, conflict
// continue/abort, missing records, a commit landing between walk and apply, own-commit rule.
import './test-env-guard.js';
import { describe, it, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, mkdirSync, rmSync, writeFileSync, readFileSync, existsSync, chmodSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

// Compiled tests run from pa/dist/tests; the script is a source file at pa/scripts.
const SCRIPT = join(__dirname, '..', '..', 'scripts', 'sync-in.mjs');

const GENV: NodeJS.ProcessEnv = {
  PATH: process.env.PATH, HOME: tmpdir(), LANG: 'en_US.UTF-8',
  GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_NOSYSTEM: '1', GIT_TERMINAL_PROMPT: '0',
  GIT_AUTHOR_NAME: 'Dev', GIT_AUTHOR_EMAIL: 'dev@example.invalid',
  GIT_COMMITTER_NAME: 'Dev', GIT_COMMITTER_EMAIL: 'dev@example.invalid',
};

function git(cwd: string, args: string[], input?: string): string {
  const r = spawnSync('git', args, { cwd, env: GENV, encoding: 'utf8', input });
  if (r.status !== 0) throw new Error(`git ${args.join(' ')} failed in ${cwd}: ${r.stderr}`);
  return r.stdout.trim();
}

interface World { root: string; pub: string; priv: string; trunk: string; wtRoot: string; s0: string; }

function makeWorld(): World {
  const root = mkdtempSync(join(tmpdir(), 'sync-in-e2e-'));
  const pub = join(root, 'public.git'); const priv = join(root, 'private.git');
  const seed = join(root, 'seed'); const trunk = join(root, 'trunk'); const wtRoot = join(root, 'wt');
  git(root, ['init', '-q', '--bare', pub]); git(root, ['init', '-q', '--bare', priv]);
  git(root, ['init', '-q', '-b', 'merge', seed]);
  writeFileSync(join(seed, 'shared.txt'), 'line 1\nline 2\nline 3\nline 4\nline 5\n');
  for (const f of ['contrib.txt', 'a.txt', 'b.txt', 'keep.txt']) writeFileSync(join(seed, f), `${f} base\n`);
  git(seed, ['add', '-A']); git(seed, ['commit', '-q', '-m', 'seed']);
  const s0 = git(seed, ['rev-parse', 'HEAD']);
  git(seed, ['push', '-q', pub, 'merge:merge']);
  git(root, ['clone', '-q', '-o', 'public', '-b', 'merge', pub, trunk]);
  git(trunk, ['checkout', '-q', '-b', 'mac']);
  git(trunk, ['remote', 'add', 'private', priv]);
  git(trunk, ['config', 'user.name', 'Dev']); git(trunk, ['config', 'user.email', 'dev@example.invalid']);
  mkdirSync(wtRoot, { recursive: true });
  return { root, pub, priv, trunk, wtRoot, s0 };
}

/** A commit made straight on the public merge branch (an outsider change). */
function outsider(w: World, files: Record<string, string>, msg: string): string {
  const c = join(w.root, `out-${Math.random().toString(36).slice(2)}`);
  git(w.root, ['clone', '-q', '-b', 'merge', w.pub, c]);
  for (const [f, t] of Object.entries(files)) writeFileSync(join(c, f), t);
  git(c, ['add', '-A']); git(c, ['commit', '-q', '-m', msg]);
  git(c, ['push', '-q', 'origin', 'merge:merge']);
  const sha = git(c, ['rev-parse', 'HEAD']);
  rmSync(c, { recursive: true, force: true });
  return sha;
}

function run(w: World, extra: string[] = [], env: NodeJS.ProcessEnv = {}): { code: number; lines: string[]; stdout: string; stderr: string } {
  const args = [SCRIPT, '--trunk', w.trunk, '--branch', 'mac', '--public-remote', 'public', '--public-branch', 'merge',
    '--private-remote', 'private', '--machine', 'mac', '--scratch', w.wtRoot, ...extra];
  const r = spawnSync(process.execPath, args, { cwd: w.trunk, env: { ...GENV, ...env }, encoding: 'utf8', timeout: 60_000 });
  return { code: r.status ?? -1, lines: r.stdout.split('\n').filter(Boolean), stdout: r.stdout, stderr: r.stderr };
}
const last = (r: { lines: string[] }): string => r.lines[r.lines.length - 1] ?? '';
const tip = (w: World): string => git(w.trunk, ['rev-parse', 'refs/heads/mac']);
const isAnc = (w: World, a: string, b: string): boolean =>
  spawnSync('git', ['merge-base', '--is-ancestor', a, b], { cwd: w.trunk, env: GENV }).status === 0;
const wtCount = (w: World): number => git(w.trunk, ['worktree', 'list', '--porcelain']).split('\n').filter((l) => l.startsWith('worktree ')).length;

describe('sync-in e2e', () => {
  const worlds: World[] = [];
  const mk = (): World => { const w = makeWorld(); worlds.push(w); return w; };
  after(() => { for (const w of worlds) rmSync(w.root, { recursive: true, force: true }); });

  it('a staged and an unstaged unrelated file survive a merge stretch byte for byte', () => {
    const w = mk();
    outsider(w, { 'contrib.txt': 'contrib changed\n' }, 'outsider 1');
    outsider(w, { 'keep.txt': 'keep changed\n' }, 'outsider 2');
    writeFileSync(join(w.trunk, 'a.txt'), 'a staged edit\n'); git(w.trunk, ['add', 'a.txt']);
    writeFileSync(join(w.trunk, 'b.txt'), 'b unstaged edit\n');
    writeFileSync(join(w.trunk, 'untracked.bin'), Buffer.from([0, 1, 2, 255]));
    const before = git(w.trunk, ['status', '--porcelain=v1', '--untracked-files=all']);
    const r = run(w);
    assert.equal(r.code, 0, r.stdout + r.stderr);
    assert.match(r.lines.find((l) => l.startsWith('SYNC-IN MERGED')) ?? '', /^SYNC-IN MERGED [0-9a-f]{12}\.\.[0-9a-f]{12} commits=2$/);
    assert.equal(last(r), `SYNC-IN DONE tip=${tip(w)} recorded=0 merged=1`);
    assert.equal(readFileSync(join(w.trunk, 'a.txt'), 'utf8'), 'a staged edit\n');
    assert.equal(readFileSync(join(w.trunk, 'b.txt'), 'utf8'), 'b unstaged edit\n');
    assert.deepEqual([...readFileSync(join(w.trunk, 'untracked.bin'))], [0, 1, 2, 255]);
    assert.equal(git(w.trunk, ['diff', '--cached', '--name-only']), 'a.txt');
    assert.equal(git(w.trunk, ['diff', '--name-only']), 'b.txt');
    assert.equal(git(w.trunk, ['status', '--porcelain=v1', '--untracked-files=all']), before);
    assert.equal(readFileSync(join(w.trunk, 'contrib.txt'), 'utf8'), 'contrib changed\n');
    assert.equal(readFileSync(join(w.trunk, 'keep.txt'), 'utf8'), 'keep changed\n');
    assert.equal(wtCount(w), 1, 'scratch worktree must be removed');
  });

  it('an overlapping dirty file gives REFUSED-OVERLAP and leaves the trunk tip unchanged', () => {
    const w = mk();
    outsider(w, { 'contrib.txt': 'contrib changed\n' }, 'outsider');
    writeFileSync(join(w.trunk, 'contrib.txt'), 'my local edit\n');
    const t0 = tip(w);
    const r = run(w);
    assert.equal(r.code, 5, r.stdout + r.stderr);
    assert.equal(last(r), 'SYNC-IN REFUSED-OVERLAP files=1');
    assert.equal(tip(w), t0);
    assert.equal(readFileSync(join(w.trunk, 'contrib.txt'), 'utf8'), 'my local edit\n');
    assert.equal(wtCount(w), 1, 'scratch worktree must be removed after a refusal');
  });

  it('a conflict gives CONFLICT, a leftover marker refuses --continue, a resolution lands', () => {
    const w = mk();
    outsider(w, { 'shared.txt': 'line 1\nline 2\npublic\nline 4\nline 5\n' }, 'outsider edits line 3');
    writeFileSync(join(w.trunk, 'shared.txt'), 'line 1\nline 2\nmine\nline 4\nline 5\n');
    git(w.trunk, ['commit', '-q', '-am', 'mine line 3']);
    const t0 = tip(w);
    const r = run(w);
    assert.equal(r.code, 3, r.stdout + r.stderr);
    const m = /^SYNC-IN CONFLICT worktree=(.+) files=1$/.exec(last(r));
    assert.ok(m, last(r));
    const wt = m![1];
    assert.equal(tip(w), t0, 'live trunk untouched by a conflict');
    const rec = JSON.parse(readFileSync(join(wt, '.sync-in-conflict.json'), 'utf8'));
    assert.deepEqual(Object.keys(rec).sort(), ['files', 'stretch', 'tip', 'v']);
    assert.equal(rec.v, 1); assert.deepEqual(rec.files, ['shared.txt']); assert.equal(rec.tip, t0);
    assert.match(rec.stretch.first, /^[0-9a-f]{40}$/); assert.match(rec.stretch.last, /^[0-9a-f]{40}$/);
    const cont = ['--continue', wt];
    const bad = run(w, cont);
    assert.equal(bad.code, 3, bad.stdout + bad.stderr);
    assert.equal(last(bad), `SYNC-IN CONFLICT worktree=${wt} files=1`);
    assert.equal(tip(w), t0);
    assert.ok(existsSync(wt), 'worktree stays after a refused continue');
    writeFileSync(join(wt, 'shared.txt'), 'line 1\nline 2\nmine+public\nline 4\nline 5\n');
    // --dry-run never rides along with --continue: a dry run that applied would move the trunk unseen.
    const dry = run(w, [...cont, '--dry-run']);
    assert.equal(dry.code, 2, dry.stdout + dry.stderr);
    assert.equal(dry.stdout, '');
    assert.equal(tip(w), t0);
    assert.ok(existsSync(wt), 'worktree stays after a refused dry-run continue');
    const ok = run(w, cont);
    assert.equal(ok.code, 0, ok.stdout + ok.stderr);
    assert.match(last(ok), /^SYNC-IN DONE tip=[0-9a-f]{40} recorded=0 merged=1$/);
    assert.equal(readFileSync(join(w.trunk, 'shared.txt'), 'utf8'), 'line 1\nline 2\nmine+public\nline 4\nline 5\n');
    assert.equal(git(w.trunk, ['rev-list', '--parents', '-n', '1', tip(w)]).split(' ').length, 3, 'a merge commit');
    assert.ok(!existsSync(wt));
    assert.equal(wtCount(w), 1);
  });

  it('--abort removes the worktree and leaves the tip alone', () => {
    const w = mk();
    outsider(w, { 'shared.txt': 'line 1\nline 2\npublic\nline 4\nline 5\n' }, 'outsider');
    writeFileSync(join(w.trunk, 'shared.txt'), 'line 1\nline 2\nmine\nline 4\nline 5\n');
    git(w.trunk, ['commit', '-q', '-am', 'mine']);
    const t0 = tip(w);
    const wt = /worktree=(.+) files/.exec(last(run(w)))![1];
    assert.ok(existsSync(wt));
    const a = spawnSync(process.execPath, [SCRIPT, '--abort', wt, '--trunk', w.trunk], { cwd: w.trunk, env: GENV, encoding: 'utf8' });
    assert.equal(a.status, 0, a.stdout + a.stderr);
    assert.ok(!existsSync(wt));
    assert.equal(wtCount(w), 1);
    assert.equal(tip(w), t0);
  });

  it('an unreachable private remote gives NO-RECORDS and changes nothing', () => {
    const w = mk();
    outsider(w, { 'contrib.txt': 'x\n' }, 'outsider');
    git(w.trunk, ['remote', 'set-url', 'private', join(w.root, 'does-not-exist.git')]);
    const t0 = tip(w);
    const refsBefore = git(w.trunk, ['for-each-ref', '--format=%(refname) %(objectname)']);
    const r = run(w);
    assert.equal(r.code, 6, r.stdout + r.stderr);
    assert.match(last(r), /^SYNC-IN NO-RECORDS \S/);
    assert.equal(tip(w), t0);
    assert.equal(git(w.trunk, ['for-each-ref', '--format=%(refname) %(objectname)']), refsBefore, 'no ref moves, not even the public tracking ref');
    assert.equal(wtCount(w), 1);
  });

  it('a commit landing between walk and apply gives MOVED and the new tip survives', () => {
    const w = mk();
    outsider(w, { 'contrib.txt': 'x\n' }, 'outsider');
    // post-merge fires inside the scratch worktree merge, i.e. after the walk and before apply.
    const mark = join(w.root, 'hook-fired');
    const hook = join(w.trunk, '.git', 'hooks', 'post-merge');
    writeFileSync(hook, `#!/bin/sh
[ -e '${mark}' ] && exit 0
: > '${mark}'
unset GIT_DIR GIT_WORK_TREE GIT_INDEX_FILE
T=$(git -C '${w.trunk}' rev-parse refs/heads/mac)
TREE=$(git -C '${w.trunk}' rev-parse "$T^{tree}")
N=$(git -C '${w.trunk}' commit-tree "$TREE" -p "$T" -m landed-meanwhile)
git -C '${w.trunk}' update-ref refs/heads/mac "$N" "$T"
`);
    chmodSync(hook, 0o755);
    const r = run(w);
    assert.ok(existsSync(mark), 'hook must have fired');
    assert.equal(r.code, 7, r.stdout + r.stderr);
    assert.equal(last(r), 'SYNC-IN MOVED');
    assert.equal(git(w.trunk, ['log', '-1', '--format=%s', 'refs/heads/mac']), 'landed-meanwhile');
    assert.equal(wtCount(w), 1);
  });

  it('own commit rule: recorded only when outcome, approval and tree all agree; --dry-run plans without moving', () => {
    const w = mk();
    // Own publication: mac candidate K, public commit P with the same tree.
    writeFileSync(join(w.trunk, 'contrib.txt'), 'mac change\n');
    git(w.trunk, ['commit', '-q', '-am', 'mac change']);
    const k = tip(w);
    const ktree = git(w.trunk, ['rev-parse', `${k}^{tree}`]);
    const pub = git(w.trunk, ['commit-tree', ktree, '-p', w.s0, '-m', 'publication']);
    git(w.trunk, ['push', '-q', 'public', `${pub}:refs/heads/merge`]);
    const tagIt = (name: string, body: string, target: string): void => {
      git(w.trunk, ['tag', '-a', '--cleanup=verbatim', '-F', '-', name, target], body);
      git(w.trunk, ['push', '-q', 'private', `refs/tags/${name}`]);
    };
    tagIt('approval/mac/20261205T100000Z', `pa-flow-approval v1\nmachine: mac\ncandidate: ${k}\nbase-merge: ${w.s0}\ntask: none\nrequested-at: 2026-12-05T10:00:00Z\nmessage-sha256: 00\n---\npublication\n`, k);
    tagIt('outcome/mac/20261205T100000Z', `pa-flow-outcome v1\napproval: approval/mac/20261205T100000Z\nresult: published\npublished: ${pub}\nmerge-before: ${w.s0}\nmerge-after: ${pub}\nreason: none\nat: 2026-12-05T10:05:00Z\n`, pub);
    // Outsider commit on top, plus a forged outcome naming it with a different tree.
    const q = outsider(w, { 'keep.txt': 'outsider keep\n' }, 'outsider');
    git(w.trunk, ['fetch', '-q', 'public', 'merge']);
    tagIt('outcome/mac/20261205T235959Z', `pa-flow-outcome v1\napproval: approval/mac/20261205T100000Z\nresult: published\npublished: ${q}\nmerge-before: ${pub}\nmerge-after: ${q}\nreason: none\nat: 2026-12-05T23:59:59Z\n`, q);
    const t0 = tip(w);
    const d = run(w, ['--dry-run']);
    assert.equal(d.code, 0, d.stdout + d.stderr);
    assert.deepEqual(d.lines, [`SYNC-IN PLAN ${pub.slice(0, 12)} own`, `SYNC-IN PLAN ${q.slice(0, 12)} stretch`, `SYNC-IN DRY tip=${t0}`]);
    assert.equal(tip(w), t0);
    const r = run(w);
    assert.equal(r.code, 0, r.stdout + r.stderr);
    assert.equal(r.lines[0], `SYNC-IN RECORDED ${pub.slice(0, 12)} approval=approval/mac/20261205T100000Z`);
    assert.equal(r.lines[1], `SYNC-IN MERGED ${q.slice(0, 12)}..${q.slice(0, 12)} commits=1`);
    assert.equal(last(r), `SYNC-IN DONE tip=${tip(w)} recorded=1 merged=1`);
    assert.equal(readFileSync(join(w.trunk, 'contrib.txt'), 'utf8'), 'mac change\n');
    assert.equal(readFileSync(join(w.trunk, 'keep.txt'), 'utf8'), 'outsider keep\n');
    const again = run(w);
    assert.equal(again.code, 0);
    assert.equal(last(again), `SYNC-IN UP-TO-DATE tip=${tip(w)}`);
  });

  // WP-14 verify additions (2026-12-05): the own rule needs ALL three tests; each one alone must not record.
  /** mac commits K (contrib.txt) and a public commit P with K's tree lands on merge (parent S0). */
  function macCandidateAndPublication(w: World): { k: string; p: string } {
    writeFileSync(join(w.trunk, 'contrib.txt'), 'mac change\n');
    git(w.trunk, ['commit', '-q', '-am', 'mac change']);
    const k = tip(w);
    const p = git(w.trunk, ['commit-tree', `${k}^{tree}`, '-p', w.s0, '-m', 'publication']);
    git(w.trunk, ['push', '-q', 'public', `${p}:refs/heads/merge`]);
    return { k, p };
  }
  function tagPrivate(w: World, name: string, target: string, body: string): void {
    git(w.trunk, ['tag', '-a', '--cleanup=verbatim', '-F', '-', name, target], body);
    git(w.trunk, ['push', '-q', 'private', `refs/tags/${name}`]);
  }
  const approvalBody = (m: string, k: string, base: string): string =>
    `pa-flow-approval v1\nmachine: ${m}\ncandidate: ${k}\nbase-merge: ${base}\ntask: none\nrequested-at: 2026-12-05T10:00:00Z\nmessage-sha256: 00\n---\npublication\n`;
  const outcomeBody = (approval: string, p: string, before: string): string =>
    `pa-flow-outcome v1\napproval: ${approval}\nresult: published\npublished: ${p}\nmerge-before: ${before}\nmerge-after: ${p}\nreason: none\nat: 2026-12-05T10:05:00Z\n`;

  it('a tree-equal outsider commit with no outcome record is merged, not recorded (E1.6)', () => {
    const w = mk();
    writeFileSync(join(w.trunk, 'contrib.txt'), 'mac change\n');
    git(w.trunk, ['commit', '-q', '-am', 'mac change']);
    const q = outsider(w, { 'contrib.txt': 'mac change\n' }, 'outsider copies the mac tree');
    assert.equal(git(w.trunk, ['rev-parse', 'HEAD^{tree}']), git(w.pub, ['rev-parse', `${q}^{tree}`]), 'fixture: trees equal');
    const r = run(w);
    assert.equal(r.code, 0, r.stdout + r.stderr);
    assert.deepEqual(r.lines, [`SYNC-IN MERGED ${q.slice(0, 12)}..${q.slice(0, 12)} commits=1`, `SYNC-IN DONE tip=${tip(w)} recorded=0 merged=1`]);
  });

  it('an outcome under another machine prefix is recorded when its candidate is in the trunk', () => {
    // The machines exchange their commits through the private repo, so another machine's publication can hold
    // exactly the commits this trunk already has: it is recorded, never merged a second time.
    const w = mk();
    const { k, p } = macCandidateAndPublication(w);
    tagPrivate(w, 'approval/windows/20261205T100000Z', k, approvalBody('windows', k, w.s0));
    tagPrivate(w, 'outcome/windows/20261205T100000Z', p, outcomeBody('approval/windows/20261205T100000Z', p, w.s0));
    const r = run(w);
    assert.equal(r.code, 0, r.stdout + r.stderr);
    assert.deepEqual(r.lines, [`SYNC-IN RECORDED ${p.slice(0, 12)} approval=approval/windows/20261205T100000Z`, `SYNC-IN DONE tip=${tip(w)} recorded=1 merged=0`]);
  });

  it('an outcome whose candidate is not in the trunk merges the candidate, then records the publication', () => {
    const w = mk();
    const { k, p } = macCandidateAndPublication(w);
    // Same tree as K, but a different commit the trunk never had.
    const k2 = git(w.trunk, ['commit-tree', `${k}^{tree}`, '-p', w.s0, '-m', 'candidate from elsewhere']);
    git(w.trunk, ['push', '-q', 'private', `${k2}:refs/heads/elsewhere`]);
    tagPrivate(w, 'approval/mac/20261205T100000Z', k2, approvalBody('mac', k2, w.s0));
    tagPrivate(w, 'outcome/mac/20261205T100000Z', p, outcomeBody('approval/mac/20261205T100000Z', p, w.s0));
    const r = run(w);
    assert.equal(r.code, 0, r.stdout + r.stderr);
    assert.deepEqual(r.lines, [
      `SYNC-IN MERGED ${k2.slice(0, 12)}..${k2.slice(0, 12)} commits=1 candidate-of=${p.slice(0, 12)}`,
      `SYNC-IN RECORDED ${p.slice(0, 12)} approval=approval/mac/20261205T100000Z`,
      `SYNC-IN DONE tip=${tip(w)} recorded=1 merged=1`,
    ]);
    assert.ok(isAnc(w, k2, tip(w)), 'the candidate itself is now in the trunk');
  });

  it('--abort refuses a worktree that is not a sync-in conflict worktree, and the trunk itself', () => {
    const w = mk();
    const other = join(w.root, 'other');
    git(w.trunk, ['worktree', 'add', '-q', '--detach', other]);
    writeFileSync(join(other, 'a.txt'), 'precious\n');
    const a = spawnSync(process.execPath, [SCRIPT, '--abort', other, '--trunk', w.trunk], { cwd: w.trunk, env: GENV, encoding: 'utf8' });
    assert.equal(a.status, 2, a.stdout + a.stderr);
    assert.equal(a.stdout, '');
    assert.equal(readFileSync(join(other, 'a.txt'), 'utf8'), 'precious\n');
    assert.equal(wtCount(w), 2);
    // A manual merge in progress in the trunk survives an --abort aimed at the trunk.
    outsider(w, { 'shared.txt': 'line 1\nline 2\npublic\nline 4\nline 5\n' }, 'outsider');
    writeFileSync(join(w.trunk, 'shared.txt'), 'line 1\nline 2\nmine\nline 4\nline 5\n');
    git(w.trunk, ['commit', '-q', '-am', 'mine']);
    git(w.trunk, ['fetch', '-q', 'public', 'merge']);
    spawnSync('git', ['merge', '-q', 'FETCH_HEAD'], { cwd: w.trunk, env: GENV });
    assert.ok(existsSync(join(w.trunk, '.git', 'MERGE_HEAD')), 'fixture: manual merge in progress');
    const t = spawnSync(process.execPath, [SCRIPT, '--abort', w.trunk, '--trunk', w.trunk], { cwd: w.trunk, env: GENV, encoding: 'utf8' });
    assert.equal(t.status, 2, t.stdout + t.stderr);
    assert.ok(existsSync(join(w.trunk, '.git', 'MERGE_HEAD')), 'the manual merge must not be aborted');
  });

  it('an ignored local file at a path the merge adds gives REFUSED-OVERLAP and survives', () => {
    const w = mk();
    git(w.trunk, ['config', 'core.excludesFile', '/dev/null']);
    writeFileSync(join(w.trunk, '.git', 'info', 'exclude'), 'local.env\n');
    writeFileSync(join(w.trunk, 'local.env'), 'my local secret\n');
    assert.equal(git(w.trunk, ['status', '--porcelain=v1', '--untracked-files=all']), '', 'fixture: ignored file is invisible to status');
    outsider(w, { 'local.env': 'upstream\n' }, 'outsider adds local.env');
    const t0 = tip(w);
    const r = run(w);
    assert.equal(r.code, 5, r.stdout + r.stderr);
    assert.equal(last(r), 'SYNC-IN REFUSED-OVERLAP files=1');
    assert.equal(tip(w), t0);
    assert.equal(readFileSync(join(w.trunk, 'local.env'), 'utf8'), 'my local secret\n');
    assert.equal(wtCount(w), 1);
  });

  it('a tip that moves after a record and before the next stretch gives MOVED', () => {
    const w = mk();
    const { k, p } = macCandidateAndPublication(w);
    tagPrivate(w, 'approval/mac/20261205T100000Z', k, approvalBody('mac', k, w.s0));
    tagPrivate(w, 'outcome/mac/20261205T100000Z', p, outcomeBody('approval/mac/20261205T100000Z', p, w.s0));
    outsider(w, { 'keep.txt': 'outsider keep\n' }, 'outsider');
    // reference-transaction fires when the record moves refs/heads/mac; the hook then lands one more commit.
    const mark = join(w.root, 'hook-fired');
    const hook = join(w.trunk, '.git', 'hooks', 'reference-transaction');
    writeFileSync(hook, `#!/bin/sh
[ "$1" = committed ] || exit 0
grep -q ' refs/heads/mac$' || exit 0
[ -e '${mark}' ] && exit 0
: > '${mark}'
unset GIT_DIR GIT_WORK_TREE GIT_INDEX_FILE
T=$(git -C '${w.trunk}' rev-parse refs/heads/mac)
N=$(git -C '${w.trunk}' commit-tree "$T^{tree}" -p "$T" -m landed-meanwhile)
git -C '${w.trunk}' update-ref refs/heads/mac "$N" "$T"
`);
    chmodSync(hook, 0o755);
    const r = run(w);
    assert.ok(existsSync(mark), 'hook must have fired');
    assert.equal(r.code, 7, r.stdout + r.stderr);
    assert.deepEqual(r.lines, [`SYNC-IN RECORDED ${p.slice(0, 12)} approval=approval/mac/20261205T100000Z`, 'SYNC-IN MOVED']);
    assert.equal(git(w.trunk, ['log', '-1', '--format=%s', 'refs/heads/mac']), 'landed-meanwhile');
    assert.equal(wtCount(w), 1);
  });

  // O24 (orchestrator ruling 2026-12-05): hooks run on both merge paths; a refusal keeps the scratch worktree;
  // after --continue, MOVED and REFUSED-OVERLAP keep the worktree and its conflict file so --continue can be re-run.
  /** A conflicting stretch on shared.txt line 3; returns the scratch worktree with the conflict resolved. */
  function resolvedConflict(w: World): { wt: string; t0: string } {
    outsider(w, { 'shared.txt': 'line 1\nline 2\npublic\nline 4\nline 5\n' }, 'outsider edits line 3');
    writeFileSync(join(w.trunk, 'shared.txt'), 'line 1\nline 2\nmine\nline 4\nline 5\n');
    git(w.trunk, ['commit', '-q', '-am', 'mine line 3']);
    const t0 = tip(w);
    const r = run(w);
    assert.equal(r.code, 3, r.stdout + r.stderr);
    const wt = /^SYNC-IN CONFLICT worktree=(.+) files=1$/.exec(last(r))![1];
    writeFileSync(join(wt, 'shared.txt'), 'line 1\nline 2\nmine+public\nline 4\nline 5\n');
    return { wt, t0 };
  }
  function refusingCommitMsgHook(w: World): string {
    const hook = join(w.trunk, '.git', 'hooks', 'commit-msg');
    writeFileSync(hook, '#!/bin/sh\necho "commit gate: refused" >&2\nexit 1\n');
    chmodSync(hook, 0o755);
    return hook;
  }

  it('the --continue commit runs the trunk hooks; a refusal is exit 1 on stderr and keeps the worktree', () => {
    const w = mk();
    const { wt, t0 } = resolvedConflict(w);
    const hook = refusingCommitMsgHook(w);
    const r = run(w, ['--continue', wt]);
    assert.equal(r.code, 1, r.stdout + r.stderr);
    assert.equal(r.stdout, '');
    assert.match(r.stderr, /commit gate: refused/);
    assert.equal(tip(w), t0);
    assert.ok(existsSync(join(wt, '.sync-in-conflict.json')), 'worktree and conflict file kept');
    rmSync(hook);
    const ok = run(w, ['--continue', wt]);
    assert.equal(ok.code, 0, ok.stdout + ok.stderr);
    assert.match(last(ok), /^SYNC-IN DONE tip=[0-9a-f]{40} recorded=0 merged=1$/);
    assert.ok(!existsSync(wt));
  });

  it('a hook refusing the fresh stretch merge is exit 1 on stderr, keeps the worktree, and --abort clears it', () => {
    const w = mk();
    outsider(w, { 'contrib.txt': 'x\n' }, 'outsider');
    const t0 = tip(w);
    refusingCommitMsgHook(w);
    const r = run(w);
    assert.equal(r.code, 1, r.stdout + r.stderr);
    assert.equal(r.stdout, '');
    assert.match(r.stderr, /commit gate: refused/);
    assert.equal(tip(w), t0);
    assert.equal(wtCount(w), 2, 'scratch worktree kept');
    const wt = git(w.trunk, ['worktree', 'list', '--porcelain']).split('\n').filter((l) => l.startsWith('worktree ')).map((l) => l.slice(9))[1]!;
    const a = spawnSync(process.execPath, [SCRIPT, '--abort', wt, '--trunk', w.trunk], { cwd: w.trunk, env: GENV, encoding: 'utf8' });
    assert.equal(a.status, 0, a.stdout + a.stderr);
    assert.equal(wtCount(w), 1);
    assert.equal(tip(w), t0);
  });

  it('REFUSED-OVERLAP after --continue keeps the worktree; --continue re-runs once the trunk is clean', () => {
    const w = mk();
    const { wt, t0 } = resolvedConflict(w);
    writeFileSync(join(w.trunk, 'shared.txt'), 'a local edit\n');
    const r = run(w, ['--continue', wt]);
    assert.equal(r.code, 5, r.stdout + r.stderr);
    assert.equal(last(r), 'SYNC-IN REFUSED-OVERLAP files=1');
    assert.equal(tip(w), t0);
    assert.ok(existsSync(join(wt, '.sync-in-conflict.json')), 'worktree and conflict file kept');
    assert.equal(readFileSync(join(wt, 'shared.txt'), 'utf8'), 'line 1\nline 2\nmine+public\nline 4\nline 5\n');
    git(w.trunk, ['checkout', '--', 'shared.txt']);
    const ok = run(w, ['--continue', wt]);
    assert.equal(ok.code, 0, ok.stdout + ok.stderr);
    assert.equal(ok.lines.length, 2, ok.stdout);
    assert.match(ok.lines[0]!, /^SYNC-IN MERGED [0-9a-f]{12}\.\.[0-9a-f]{12} commits=1$/);
    assert.match(last(ok), /^SYNC-IN DONE tip=[0-9a-f]{40} recorded=0 merged=1$/);
    assert.equal(readFileSync(join(w.trunk, 'shared.txt'), 'utf8'), 'line 1\nline 2\nmine+public\nline 4\nline 5\n');
    assert.equal(git(w.trunk, ['rev-parse', `${tip(w)}^1`]), t0, 'one merge commit on the old tip');
    assert.ok(!existsSync(wt));
    assert.equal(wtCount(w), 1);
  });

  it('MOVED after --continue keeps the worktree and its conflict file', () => {
    const w = mk();
    const { wt, t0 } = resolvedConflict(w);
    const n = git(w.trunk, ['commit-tree', `${t0}^{tree}`, '-p', t0, '-m', 'landed-meanwhile']);
    git(w.trunk, ['update-ref', 'refs/heads/mac', n, t0]);
    const r = run(w, ['--continue', wt]);
    assert.equal(r.code, 7, r.stdout + r.stderr);
    assert.equal(last(r), 'SYNC-IN MOVED');
    assert.equal(tip(w), n);
    assert.ok(existsSync(join(wt, '.sync-in-conflict.json')), 'worktree and conflict file kept');
    assert.equal(readFileSync(join(wt, 'shared.txt'), 'utf8'), 'line 1\nline 2\nmine+public\nline 4\nline 5\n');
    assert.equal(wtCount(w), 2);
  });

  it('sync-in commits carry the repo-local identity even when the environment names another', () => {
    const w = mk();
    git(w.trunk, ['config', 'user.name', 'Trunk Local']); git(w.trunk, ['config', 'user.email', 'local@example.invalid']);
    outsider(w, { 'contrib.txt': 'x\n' }, 'outsider');
    const r = run(w, [], { GIT_AUTHOR_NAME: 'Env Person', GIT_AUTHOR_EMAIL: 'env@example.invalid', GIT_COMMITTER_NAME: 'Env Person', GIT_COMMITTER_EMAIL: 'env@example.invalid' });
    assert.equal(r.code, 0, r.stdout + r.stderr);
    assert.equal(git(w.trunk, ['log', '-1', '--format=%an <%ae>|%cn <%ce>', 'refs/heads/mac']), 'Trunk Local <local@example.invalid>|Trunk Local <local@example.invalid>');
  });
});
