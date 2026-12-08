// WP-15 (build-spec 2.7): pa/scripts/switchover.mjs, driven as a process against throwaway repos.
// World: public root R (one commit, tree T), a trunk whose history differs but whose anchor commit A has
// the same tree T, and real commits after A. Index and working files must survive every verb.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, writeFileSync, readFileSync, existsSync, mkdirSync, rmSync, readdirSync, statSync, chmodSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const SCRIPT = join(__dirname, '..', '..', 'scripts', 'switchover.mjs');
const ZERO = '0'.repeat(40);

interface Run { status: number; stdout: string; stderr: string; last: string }
interface World {
  root: string; trunk: string; R: string; A: string; tip: string; tipTree: string;
  git(args: string[], cwd?: string): string;
  gitRaw(args: string[], cwd?: string): { status: number; stdout: string; stderr: string };
  run(verb: string, args: string[], env?: NodeJS.ProcessEnv): Run;
  swapArgs(extra?: string[]): string[];
  rollbackArgs(extra?: string[]): string[];
  cleanup(): void;
}

function mkWorld(): World {
  const root = mkdtempSync(join(tmpdir(), 'switchover-'));
  const trunk = join(root, 'trunk');
  mkdirSync(trunk);
  const baseEnv = { ...process.env, GIT_CONFIG_GLOBAL: join(root, 'gitconfig'), GIT_CONFIG_SYSTEM: join(root, 'gitconfig'), GIT_TERMINAL_PROMPT: '0' };
  writeFileSync(join(root, 'gitconfig'), '[user]\n\tname = Tester\n\temail = tester@example.invalid\n[init]\n\tdefaultBranch = main\n');
  const gitRaw = (args: string[], cwd = trunk) => {
    const r = spawnSync('git', args, { cwd, env: baseEnv, encoding: 'utf8' });
    return { status: r.status ?? -1, stdout: r.stdout ?? '', stderr: r.stderr ?? '' };
  };
  const git = (args: string[], cwd = trunk): string => {
    const r = gitRaw(args, cwd);
    if (r.status !== 0) throw new Error(`git ${args.join(' ')} failed: ${r.stderr}`);
    return r.stdout.trim();
  };
  git(['init', '-q', '-b', 'main', trunk], root);
  const put = (p: string, s: string) => writeFileSync(join(trunk, p), s);
  const commit = (m: string) => { git(['add', '-A']); git(['commit', '-q', '-m', m]); return git(['rev-parse', 'HEAD']); };
  // Old private history: unrelated to the public root.
  put('a.txt', 'old a\n'); put('b.txt', 'old b\n'); commit('old 1');
  put('c.txt', 'old c\n'); commit('old 2');
  // Anchor A: same tree as the public root.
  put('a.txt', 'public a\n'); put('b.txt', 'public b\n'); put('c.txt', 'public c\n');
  const A = commit('anchor');
  const T = git(['rev-parse', `${A}^{tree}`]);
  const R = git(['commit-tree', T, '-m', 'public root']);
  // Real work after the anchor.
  put('a.txt', 'public a\nlater a\n'); commit('after 1');
  put('d.txt', 'later d\n'); commit('after 2');
  const tip = git(['rev-parse', 'HEAD']);
  const tipTree = git(['rev-parse', `${tip}^{tree}`]);
  const run = (verb: string, args: string[], env: NodeJS.ProcessEnv = {}): Run => {
    const r = spawnSync(process.execPath, [SCRIPT, verb, ...args], {
      cwd: root, env: { ...baseEnv, PA_GIT_WORKFLOW_LOCK_HELD: '1', ...env }, encoding: 'utf8',
    });
    const lines = (r.stdout ?? '').split('\n').filter((l) => l.length > 0);
    return { status: r.status ?? -1, stdout: r.stdout ?? '', stderr: r.stderr ?? '', last: lines[lines.length - 1] ?? '' };
  };
  const archive = 'refs/archive/trunk-mac-test';
  return {
    root, trunk, R, A, tip, tipTree, git, gitRaw, run,
    swapArgs: (extra = []) => ['--trunk', trunk, '--anchor', A, '--public-root', R, '--from-branch', 'main', '--to-branch', 'mac',
      '--archive-ref', archive, '--bundle', join(root, 'out', 'trunk.bundle'), ...extra],
    rollbackArgs: (extra = []) => ['--trunk', trunk, '--branch', 'mac', '--to-branch', 'main', '--archive-ref', archive, ...extra],
    cleanup: () => { try { rmSync(root, { recursive: true, force: true }); } catch { /* best effort */ } },
  };
}

/** One staged, one unstaged and one untracked change (the live trunk always carries such files). */
function makeDirty(w: World): void {
  writeFileSync(join(w.trunk, 'b.txt'), 'staged b\n');
  w.git(['add', 'b.txt']);
  writeFileSync(join(w.trunk, 'c.txt'), 'unstaged c\n');
  writeFileSync(join(w.trunk, 'untracked.txt'), 'untracked\n');
}
const status = (w: World): string => w.git(['status', '--porcelain=v1', '--untracked-files=all']);
const planArgs = (w: World, out: string): string[] => ['--trunk', w.trunk, '--anchor', w.A, '--public-root', w.R, '--out', out];

function withWorld(fn: (w: World) => void): void {
  const w = mkWorld();
  try { fn(w); } finally { w.cleanup(); }
}

/** A racer command: lands one tree-neutral commit on `main` per call, until `limit` calls were made. */
function racerCmd(w: World, limit: number): string {
  const racer = join(w.root, 'racer.mjs');
  const counter = join(w.root, 'racer.count');
  writeFileSync(racer, [
    "import { spawnSync } from 'node:child_process'; import { readFileSync, writeFileSync, existsSync } from 'node:fs';",
    'const [trunk, counter, limit] = process.argv.slice(2);',
    "const n = existsSync(counter) ? Number(readFileSync(counter, 'utf8')) : 0;",
    'if (n >= Number(limit)) process.exit(0);',
    'writeFileSync(counter, String(n + 1));',
    "const g = (a) => { const r = spawnSync('git', ['-C', trunk, ...a], { encoding: 'utf8' }); if (r.status !== 0) { console.error(r.stderr); process.exit(1); } return r.stdout.trim(); };",
    "const branch = process.env.RACE_BRANCH || 'main';",
    "const tip = g(['rev-parse', 'refs/heads/' + branch]);",
    "const c = g(['commit-tree', tip + '^{tree}', '-p', tip, '-m', 'race ' + n]);",
    "g(['update-ref', 'refs/heads/' + branch, c, tip]);",
    '',
  ].join('\n'));
  const q = (s: string): string => JSON.stringify(s);
  return `${q(process.execPath)} ${q(racer)} ${q(w.trunk)} ${q(counter)} ${limit}`;
}

const VERBS: Array<[string, (w: World) => string[]]> = [
  ['plan', (w) => planArgs(w, join(w.root, 'plan'))],
  ['swap', (w) => w.swapArgs()],
  ['rollback', (w) => w.rollbackArgs()],
  ['finalize', (w) => ['--trunk', w.trunk, '--machine', 'mac', '--private-url', join(w.root, 'x.git'), '--public-url', join(w.root, 'y.git'),
    '--identity-name', 'N', '--identity-email', 'n@example.invalid']],
];

test('every verb refuses without PA_GIT_WORKFLOW_LOCK_HELD=1', () => {
  withWorld((w) => {
    const before = w.git(['for-each-ref']);
    for (const [verb, args] of VERBS) {
      for (const lockValue of [undefined, '0', '']) {
        // An explicit undefined overrides the default '1' and node drops it from the child env: variable unset.
        const r = w.run(verb, args(w), { PA_GIT_WORKFLOW_LOCK_HELD: lockValue });
        assert.equal(r.status, 2, `${verb} lock=${String(lockValue)}: ${r.stdout}${r.stderr}`);
        assert.equal(r.last, 'SWITCHOVER REFUSED lock-not-held');
      }
    }
    assert.equal(w.git(['for-each-ref']), before, 'a refused verb must not touch refs');
    assert.ok(!existsSync(join(w.root, 'plan')), 'a refused plan must not write');
  });
});

test('plan OK reports tip, tree, counts and the dirty hash, and writes plan.json', () => {
  withWorld((w) => {
    makeDirty(w);
    const out = join(w.root, 'plan');
    const r = w.run('plan', planArgs(w, out));
    assert.equal(r.status, 0, r.stdout + r.stderr);
    assert.equal(r.last.replace(/dirty=[0-9a-f]{12}$/, 'dirty=H'),
      `SWITCHOVER PLAN OK tip=${w.tip} tree=${w.tipTree} after-anchor=2 worktrees=1 dirty=H`);
    const plan = JSON.parse(readFileSync(join(out, 'plan.json'), 'utf8'));
    assert.equal(plan.tip, w.tip);
    assert.equal(plan.tipTree, w.tipTree);
    assert.equal(plan.branch, 'main');
    assert.match(plan.dirty, /^[0-9a-f]{64}$/);
    assert.ok(r.last.endsWith(`dirty=${plan.dirty.slice(0, 12)}`));
    assert.equal(plan.worktrees.length, 1);
    assert.equal(plan.worktrees[0].branch, 'main');
    assert.equal(plan.worktrees[0].dirty, 3);
  });
});

test('plan BLOCKED when a merge commit sits after the anchor', () => {
  withWorld((w) => {
    const side = w.git(['commit-tree', `${w.A}^{tree}`, '-p', w.A, '-m', 'side']);
    const merge = w.git(['commit-tree', `${w.tip}^{tree}`, '-p', w.tip, '-p', side, '-m', 'merge']);
    w.git(['update-ref', 'refs/heads/main', merge, w.tip]);
    const r = w.run('plan', planArgs(w, join(w.root, 'plan')));
    assert.equal(r.status, 4, r.stdout + r.stderr);
    assert.match(r.last, /^SWITCHOVER PLAN BLOCKED merges-after-anchor/);
  });
});

test('plan BLOCKED when the anchor content differs from the public root, or is not an ancestor', () => {
  withWorld((w) => {
    const other = w.git(['commit-tree', w.tipTree, '-m', 'other root']);
    let r = w.run('plan', ['--trunk', w.trunk, '--anchor', w.A, '--public-root', other, '--out', join(w.root, 'p1')]);
    assert.equal(r.status, 4);
    assert.match(r.last, /^SWITCHOVER PLAN BLOCKED content-id-mismatch/);
    const sibling = w.git(['commit-tree', `${w.A}^{tree}`, '-m', 'not an ancestor']);
    r = w.run('plan', ['--trunk', w.trunk, '--anchor', sibling, '--public-root', w.R, '--out', join(w.root, 'p2')]);
    assert.equal(r.status, 4);
    assert.match(r.last, /^SWITCHOVER PLAN BLOCKED anchor-not-ancestor/);
  });
});

test('swap with staged, unstaged and untracked files keeps the fingerprint, the tree and the files', () => {
  withWorld((w) => {
    makeDirty(w);
    const statusBefore = status(w);
    const diffBefore = w.git(['diff', '--binary', 'HEAD']);
    const plan = w.run('plan', planArgs(w, join(w.root, 'plan')));
    const planHash = /dirty=([0-9a-f]{12})$/.exec(plan.last)?.[1];
    assert.ok(planHash, plan.stdout);
    const r = w.run('swap', w.swapArgs());
    assert.equal(r.status, 0, r.stdout + r.stderr);
    const m = /^SWITCHOVER SWAP OK branch=mac old=([0-9a-f]{40}) new=([0-9a-f]{40}) tree=([0-9a-f]{40}) dirty=([0-9a-f]{12}) archive=refs\/archive\/trunk-mac-test$/.exec(r.last);
    assert.ok(m, r.last);
    assert.equal(m[1], w.tip);
    assert.equal(m[3], w.tipTree);
    assert.equal(m[4], planHash, 'swap dirty hash equals plan dirty hash');
    assert.equal(w.git(['rev-parse', 'mac']), m[2]);
    assert.equal(w.git(['rev-parse', 'mac^{tree}']), w.tipTree);
    assert.equal(w.gitRaw(['rev-parse', '--verify', '-q', 'refs/heads/main']).status, 1, 'old branch name is gone');
    assert.equal(w.git(['symbolic-ref', 'HEAD']), 'refs/heads/mac');
    // carry commit C has the public root as parent; N = C (no --record-public).
    assert.equal(w.git(['rev-parse', 'mac^']), w.R);
    // archive ref and bundle
    assert.equal(w.git(['rev-parse', 'refs/archive/trunk-mac-test']), w.tip);
    assert.equal(w.gitRaw(['bundle', 'verify', join(w.root, 'out', 'trunk.bundle')]).status, 0);
    // working state untouched
    assert.equal(status(w), statusBefore);
    assert.equal(w.git(['diff', '--binary', 'HEAD']), diffBefore);
    assert.equal(readFileSync(join(w.trunk, 'untracked.txt'), 'utf8'), 'untracked\n');
    assert.equal(w.git(['show', ':b.txt']), 'staged b');
    // no old history in the new lineage
    assert.equal(w.git(['rev-list', 'mac']).split('\n').includes(w.A), false);
  });
});

test('swap refuses to reuse an existing archive ref and changes nothing', () => {
  withWorld((w) => {
    w.git(['update-ref', 'refs/archive/trunk-mac-test', w.A]);
    const r = w.run('swap', w.swapArgs());
    assert.equal(r.status, 5, r.stdout + r.stderr);
    assert.match(r.last, /^SWITCHOVER SWAP FAILED archive-ref-exists/);
    assert.equal(w.git(['rev-parse', 'main']), w.tip);
    assert.equal(w.git(['rev-parse', 'refs/archive/trunk-mac-test']), w.A);
  });
});

test('one racing commit is absorbed: SWAP OK after a retry on the new tip', () => {
  withWorld((w) => {
    makeDirty(w);
    const r = w.run('swap', w.swapArgs(), { PA_SWITCHOVER_BEFORE_CAS: racerCmd(w, 1) });
    assert.equal(r.status, 0, r.stdout + r.stderr);
    const m = /^SWITCHOVER SWAP OK branch=mac old=([0-9a-f]{40}) new=([0-9a-f]{40}) tree=([0-9a-f]{40}) dirty=/.exec(r.last);
    assert.ok(m, r.last);
    assert.notEqual(m[1], w.tip, 'the retry swapped the racing tip');
    assert.equal(w.git(['rev-parse', `${m[1]}^`]), w.tip);
    assert.equal(w.git(['rev-parse', 'refs/archive/trunk-mac-test']), m[1], 'archive holds the tip that was swapped');
    assert.equal(w.git(['rev-parse', 'mac^{tree}']), w.tipTree);
    assert.equal(w.git(['rev-parse', 'mac^']), w.R);
  });
});

test('four racing commits exhaust the retries: SWAP MOVED, exit 7, nothing swapped, repeatable', () => {
  withWorld((w) => {
    const r = w.run('swap', w.swapArgs(), { PA_SWITCHOVER_BEFORE_CAS: racerCmd(w, 4) });
    assert.equal(r.status, 7, r.stdout + r.stderr);
    assert.equal(r.last, 'SWITCHOVER SWAP MOVED');
    assert.equal(w.gitRaw(['rev-parse', '--verify', '-q', 'refs/heads/mac']).status, 1);
    assert.equal(w.git(['rev-list', '--count', `${w.tip}..main`]), '4');
    assert.equal(w.gitRaw(['rev-parse', '--verify', '-q', 'refs/archive/trunk-mac-test']).status, 1, 'archive ref freed so the swap can be repeated');
    // the live runbook repeats once after a wait: with no more racing it succeeds
    const again = w.run('swap', w.swapArgs());
    assert.equal(again.status, 0, again.stdout + again.stderr);
  });
});

test('--record-public requires the explained file to end with exactly PUBLIC-ONLY LINES UNEXPLAINED 0', () => {
  withWorld((w) => {
    const P = w.git(['commit-tree', `${w.R}^{tree}`, '-p', w.R, '-m', 'public later']);
    const bad: Array<[string, string]> = [
      ['missing', ''],
      ['wrong-count', 'x\nPUBLIC-ONLY LINES UNEXPLAINED 3\n'],
      ['not-last', 'PUBLIC-ONLY LINES UNEXPLAINED 0\ntrailing text\n'],
      ['prefix-only', 'PUBLIC-ONLY LINES UNEXPLAINED 0 maybe\n'],
    ];
    for (const [name, body] of bad) {
      const f = join(w.root, `explained-${name}.md`);
      if (name !== 'missing') writeFileSync(f, body);
      const r = w.run('swap', w.swapArgs(['--record-public', P, '--explained', f]));
      assert.equal(r.status, 5, `${name}: ${r.stdout}${r.stderr}`);
      assert.match(r.last, /^SWITCHOVER SWAP FAILED explained-file-line/, name);
      assert.equal(w.git(['rev-parse', 'main']), w.tip, `${name}: branch untouched`);
      assert.equal(w.gitRaw(['rev-parse', '--verify', '-q', 'refs/archive/trunk-mac-test']).status, 1, `${name}: no archive`);
    }
    const noFlag = w.run('swap', w.swapArgs(['--record-public', P]));
    assert.equal(noFlag.status, 5);
    assert.match(noFlag.last, /^SWITCHOVER SWAP FAILED explained-file-line/);
    // the good file: N has parents C and the recorded public commit
    const good = join(w.root, 'explained-good.md');
    writeFileSync(good, 'line one\nPUBLIC-ONLY LINES UNEXPLAINED 0\n');
    const r = w.run('swap', w.swapArgs(['--record-public', P, '--explained', good]));
    assert.equal(r.status, 0, r.stdout + r.stderr);
    const parents = w.git(['rev-list', '--parents', '-n', '1', 'mac']).split(' ');
    assert.equal(parents.length, 3);
    assert.equal(parents[2], P);
    assert.equal(w.git(['rev-parse', `${parents[1]}^`]), w.R, 'C sits on the public root');
    assert.equal(w.git(['rev-parse', 'mac^{tree}']), w.tipTree);
    assert.match(w.git(['log', '-1', '--format=%s', 'mac']), /^sync-in: record public [0-9a-f]{12} as merged$/);
    assert.match(w.git(['log', '-1', '--format=%s', parents[1]]), /^carry: trunk at [0-9a-f]{12} onto public root$/);
  });
});

test('a failed fingerprint self-rolls back: exit 5, branch name and tip restored, files kept', () => {
  withWorld((w) => {
    makeDirty(w);
    // The seam rewrites an unstaged file between step 1 and step 7, so F1 differs from F0.
    const touch = join(w.root, 'touch.mjs');
    writeFileSync(touch, `import { writeFileSync } from 'node:fs'; writeFileSync(${JSON.stringify(join(w.trunk, 'c.txt'))}, 'changed during swap\\n');\n`);
    const r = w.run('swap', w.swapArgs(), { PA_SWITCHOVER_BEFORE_CAS: `${JSON.stringify(process.execPath)} ${JSON.stringify(touch)}` });
    assert.equal(r.status, 5, r.stdout + r.stderr);
    assert.match(r.last, /^SWITCHOVER SWAP FAILED fingerprint-mismatch/);
    assert.match(r.stdout, /SWITCHOVER ROLLBACK OK branch=main tip=[0-9a-f]{40}/);
    assert.equal(w.git(['symbolic-ref', 'HEAD']), 'refs/heads/main');
    assert.equal(w.git(['rev-parse', 'main']), w.tip);
    assert.equal(w.gitRaw(['rev-parse', '--verify', '-q', 'refs/heads/mac']).status, 1);
    assert.equal(readFileSync(join(w.trunk, 'c.txt'), 'utf8'), 'changed during swap\n');
    assert.equal(w.git(['show', ':b.txt']), 'staged b');
  });
});

test('rollback restores the archive tip, the old branch name and the fingerprint', () => {
  withWorld((w) => {
    makeDirty(w);
    const plan = w.run('plan', planArgs(w, join(w.root, 'plan')));
    const planHash = /dirty=([0-9a-f]{12})$/.exec(plan.last)?.[1];
    const statusBefore = status(w);
    assert.equal(w.run('swap', w.swapArgs()).status, 0);
    const r = w.run('rollback', w.rollbackArgs());
    assert.equal(r.status, 0, r.stdout + r.stderr);
    assert.equal(r.last, `SWITCHOVER ROLLBACK OK branch=main tip=${w.tip}`);
    assert.equal(w.git(['rev-parse', 'main']), w.tip);
    assert.equal(w.git(['symbolic-ref', 'HEAD']), 'refs/heads/main');
    assert.equal(w.gitRaw(['rev-parse', '--verify', '-q', 'refs/heads/mac']).status, 1);
    assert.equal(status(w), statusBefore);
    const again = w.run('plan', planArgs(w, join(w.root, 'plan2')));
    assert.ok(again.last.endsWith(`dirty=${planHash}`), 'dirty hash equal again after rollback');
    assert.equal(w.git(['rev-parse', 'refs/archive/trunk-mac-test']), w.tip, 'archive ref stays');
  });
});

test('rollback after new work on the machine branch adds a carry-back commit on the archive tip', () => {
  withWorld((w) => {
    assert.equal(w.run('swap', w.swapArgs()).status, 0);
    writeFileSync(join(w.trunk, 'e.txt'), 'new work\n');
    w.git(['add', 'e.txt']); w.git(['commit', '-q', '-m', 'work on mac']);
    const cur = w.git(['rev-parse', 'mac']);
    const curTree = w.git(['rev-parse', 'mac^{tree}']);
    const r = w.run('rollback', w.rollbackArgs());
    assert.equal(r.status, 0, r.stdout + r.stderr);
    const m = /^SWITCHOVER ROLLBACK OK branch=main tip=([0-9a-f]{40})$/.exec(r.last);
    assert.ok(m, r.last);
    assert.equal(w.git(['rev-parse', 'main']), m[1]);
    assert.equal(w.git(['rev-parse', `${m[1]}^`]), w.tip);
    assert.equal(w.git(['rev-parse', `${m[1]}^{tree}`]), curTree);
    assert.equal(w.git(['log', '-1', '--format=%s', m[1]]), `carry back: ${cur.slice(0, 12)}`);
  });
});

function pushOutcome(w: World, remote: string, machine: string, stamp: string, result: string): void {
  const msg = `pa-flow-outcome v1\napproval: approval/${machine}/${stamp}\nresult: ${result}\npublished: ${w.tip}\nmerge-before: ${w.R}\nmerge-after: ${w.R}\nreason: none\nat: 2026-12-05T00:00:00Z\n`;
  w.git(['tag', '-a', '--cleanup=verbatim', '-m', msg, `outcome/${machine}/${stamp}`, w.tip]);
  w.git(['push', '-q', remote, `refs/tags/outcome/${machine}/${stamp}:refs/tags/outcome/${machine}/${stamp}`]);
}

test('rollback refuses after a published outcome tag of this machine, allows other machines and unpublished results', () => {
  withWorld((w) => {
    const priv = join(w.root, 'private.git');
    w.git(['init', '-q', '--bare', priv], w.root);
    w.git(['remote', 'add', 'private', priv]);
    assert.equal(w.run('swap', w.swapArgs()).status, 0);
    // other machine's published tag and this machine's refused tag do not block
    pushOutcome(w, 'private', 'windows', '20261205T010000Z', 'published');
    pushOutcome(w, 'private', 'mac', '20261205T020000Z', 'refused');
    // unreachable remote: cannot check, refuses
    const bad = w.run('rollback', w.rollbackArgs(['--private-remote', 'nosuchremote']));
    assert.equal(bad.status, 4, bad.stdout + bad.stderr);
    assert.match(bad.last, /^SWITCHOVER ROLLBACK REFUSED cannot-check/);
    assert.equal(w.git(['rev-parse', 'mac^{tree}']), w.tipTree, 'refusal changed nothing');
    pushOutcome(w, 'private', 'mac', '20261205T030000Z', 'published');
    const r = w.run('rollback', w.rollbackArgs(['--private-remote', 'private']));
    assert.equal(r.status, 4, r.stdout + r.stderr);
    assert.equal(r.last, 'SWITCHOVER ROLLBACK REFUSED published');
    assert.equal(w.gitRaw(['rev-parse', '--verify', '-q', 'refs/heads/mac']).status, 0, 'branch still mac');
    assert.equal(w.gitRaw(['rev-parse', '--verify', '-q', 'refs/heads/main']).status, 1);
    assert.equal(w.gitRaw(['for-each-ref', 'refs/switchover-tmp']).stdout, '', 'no temp refs left behind');
  });
});

test('rollback with a private remote that holds no published tag of this machine proceeds', () => {
  withWorld((w) => {
    const priv = join(w.root, 'private.git');
    w.git(['init', '-q', '--bare', priv], w.root);
    w.git(['remote', 'add', 'private', priv]);
    assert.equal(w.run('swap', w.swapArgs()).status, 0);
    pushOutcome(w, 'private', 'mac', '20261205T020000Z', 'superseded');
    const r = w.run('rollback', w.rollbackArgs(['--private-remote', 'private']));
    assert.equal(r.status, 0, r.stdout + r.stderr);
    assert.equal(r.last, `SWITCHOVER ROLLBACK OK branch=main tip=${w.tip}`);
  });
});

test('finalize wires the remotes, disables public push, sets config and pushes the machine branch', () => {
  withWorld((w) => {
    const priv = join(w.root, 'private.git');
    const pub = join(w.root, 'public.git');
    w.git(['init', '-q', '--bare', priv], w.root);
    w.git(['init', '-q', '--bare', pub], w.root);
    w.git(['remote', 'add', 'origin', join(w.root, 'origin.git')]);
    assert.equal(w.run('swap', w.swapArgs()).status, 0);
    const N = w.git(['rev-parse', 'mac']);
    const args = ['--trunk', w.trunk, '--machine', 'mac', '--private-url', priv, '--public-url', pub,
      '--identity-name', 'example-owner', '--identity-email', '100000000+example-owner@users.noreply.github.com'];
    const r = w.run('finalize', [...args, '--remove-remote', 'origin']);
    assert.equal(r.status, 0, r.stdout + r.stderr);
    assert.equal(r.last, `SWITCHOVER FINALIZE OK machine=mac private=${N} public-push=disabled`);
    assert.equal(w.git(['remote']).split('\n').sort().join(','), 'private,public');
    assert.equal(w.git(['config', '--get', 'pa.privateRemotes']), 'private');
    assert.equal(w.git(['config', '--local', '--get', 'user.name']), 'example-owner');
    assert.equal(w.git(['config', '--local', '--get', 'user.email']), '100000000+example-owner@users.noreply.github.com');
    assert.equal(w.git(['rev-parse', 'refs/heads/mac'], priv), N, 'machine branch pushed and readable on the private remote');
    assert.equal(w.git(['remote', 'get-url', 'public']), pub);
    const push = w.gitRaw(['push', 'public', 'HEAD:refs/heads/x']);
    assert.notEqual(push.status, 0);
    assert.ok(push.stderr.includes("'DISABLED-use-pa-flow-publish' does not appear to be a git repository"), push.stderr);
    assert.equal(w.gitRaw(['rev-parse', '--verify', '-q', 'refs/heads/x'], pub).status, 1);
    // idempotent re-run (remotes exist, origin already gone)
    const again = w.run('finalize', [...args, '--remove-remote', 'origin']);
    assert.equal(again.status, 0, again.stdout + again.stderr);
    assert.equal(again.last, r.last);
  });
});

test('finalize fails when the machine branch does not exist', () => {
  withWorld((w) => {
    const priv = join(w.root, 'private.git');
    w.git(['init', '-q', '--bare', priv], w.root);
    const r = w.run('finalize', ['--trunk', w.trunk, '--machine', 'mac', '--private-url', priv, '--public-url', join(w.root, 'p.git'),
      '--identity-name', 'N', '--identity-email', 'n@example.invalid']);
    assert.notEqual(r.status, 0);
    assert.match(r.last, /^SWITCHOVER FINALIZE FAILED /);
    assert.equal(w.gitRaw(['remote']).stdout.trim(), '', 'nothing was configured');
  });
});

test('full run on a dirty copy: plan, swap, finalize, rollback leave one dirty hash throughout', () => {
  withWorld((w) => {
    makeDirty(w);
    const hash = (s: string): string => /dirty=([0-9a-f]{12})/.exec(s)?.[1] ?? 'none';
    const h0 = hash(w.run('plan', planArgs(w, join(w.root, 'plan'))).last);
    const swap = w.run('swap', w.swapArgs());
    assert.equal(hash(swap.last), h0);
    const priv = join(w.root, 'private.git');
    w.git(['init', '-q', '--bare', priv], w.root);
    const fin = w.run('finalize', ['--trunk', w.trunk, '--machine', 'mac', '--private-url', priv, '--public-url', join(w.root, 'pub.git'),
      '--identity-name', 'N', '--identity-email', 'n@example.invalid']);
    assert.equal(fin.status, 0, fin.stdout + fin.stderr);
    const rb = w.run('rollback', w.rollbackArgs(['--private-remote', 'private']));
    assert.equal(rb.last, `SWITCHOVER ROLLBACK OK branch=main tip=${w.tip}`);
    assert.equal(hash(w.run('plan', planArgs(w, join(w.root, 'plan3'))).last), h0);
    void ZERO;
  });
});

// ---- verifier additions (WP-15 verify, 2026-12-05) -------------------------------------------------------------

const sha = (b: Buffer | string): string => createHash('sha256').update(b).digest('hex');

/** Every file under `dir` except .git, as "path sha mtime" lines (content and mtime must both survive). */
function fileSnapshot(dir: string): string {
  const out: string[] = [];
  const walk = (d: string, rel: string): void => {
    for (const e of readdirSync(d, { withFileTypes: true }).sort((x, y) => (x.name < y.name ? -1 : 1))) {
      if (rel === '' && e.name === '.git') continue;
      const p = join(d, e.name);
      const r = rel ? `${rel}/${e.name}` : e.name;
      if (e.isDirectory()) walk(p, r);
      else out.push(`${r} ${sha(readFileSync(p))} ${statSync(p).mtimeMs}`);
    }
  };
  walk(dir, '');
  return out.join('\n');
}

/** Index bytes + index mtime + working files + NUL status of one worktree. */
function treeState(w: World, wt: string, indexFile: string): string {
  return [sha(readFileSync(indexFile)), String(statSync(indexFile).mtimeMs), fileSnapshot(wt),
    w.gitRaw(['--no-optional-locks', 'status', '--porcelain=v1', '-z', '--untracked-files=all'], wt).stdout].join('\n--\n');
}

test('index and working files stay byte-identical through plan, swap, finalize and rollback (staged rename, intent-to-add, CRLF, nested untracked dir, linked worktree)', () => {
  withWorld((w) => {
    w.git(['config', 'core.autocrlf', 'false']);
    // linked worktree (path with a space) on another branch, carrying its own dirty file
    const side = join(w.root, 'wt side');
    w.git(['worktree', 'add', '-q', '-b', 'side', side, w.A]);
    writeFileSync(join(side, 'side-dirty.txt'), 'side\n');
    const sideIndex = w.git(['rev-parse', '--path-format=absolute', '--git-path', 'index'], side);
    // main worktree: staged rename, staged CRLF file, intent-to-add, unstaged edit, CRLF unstaged edit, nested untracked
    w.git(['mv', 'b.txt', 'b2.txt']);
    writeFileSync(join(w.trunk, 'crlf.txt'), 'x\r\ny\r\n'); w.git(['add', 'crlf.txt']);
    writeFileSync(join(w.trunk, 'crlf.txt'), 'x\r\ny\r\nz\r\n');
    writeFileSync(join(w.trunk, 'ita.txt'), 'intent\n'); w.git(['add', '-N', 'ita.txt']);
    writeFileSync(join(w.trunk, 'a.txt'), 'unstaged a\n');
    mkdirSync(join(w.trunk, 'deep', 'er'), { recursive: true });
    writeFileSync(join(w.trunk, 'deep', 'er', 'u.txt'), 'nested untracked\n');
    const mainIndex = join(w.trunk, '.git', 'index');
    const s0 = treeState(w, w.trunk, mainIndex);
    const side0 = treeState(w, side, sideIndex);
    const sideHead = w.git(['symbolic-ref', 'HEAD'], side);
    const check = (when: string): void => {
      assert.equal(treeState(w, w.trunk, mainIndex), s0, `${when}: main index/files/status unchanged`);
      assert.equal(treeState(w, side, sideIndex), side0, `${when}: linked worktree unchanged`);
      assert.equal(w.git(['symbolic-ref', 'HEAD'], side), sideHead, `${when}: linked worktree HEAD unchanged`);
    };
    const hash = (s: string): string => /dirty=([0-9a-f]{12})/.exec(s)?.[1] ?? 'none';
    const p1 = w.run('plan', planArgs(w, join(w.root, 'plan a')));
    const p2 = w.run('plan', planArgs(w, join(w.root, 'plan b')));
    assert.equal(p1.status, 0, p1.stdout + p1.stderr);
    assert.equal(hash(p1.last), hash(p2.last), 'F0 stable across runs');
    assert.equal(readFileSync(join(w.root, 'plan a', 'plan.json'), 'utf8'), readFileSync(join(w.root, 'plan b', 'plan.json'), 'utf8'));
    const plan = JSON.parse(readFileSync(join(w.root, 'plan a', 'plan.json'), 'utf8'));
    assert.deepEqual(plan.worktrees.map((t: { branch: string; dirty: number }) => [t.branch, t.dirty]), [['main', 5], ['side', 1]]);
    check('plan');
    const swap = w.run('swap', [...w.swapArgs().slice(0, -2), '--bundle', join(w.root, 'bundle dir', 'trunk mac.bundle')]);
    assert.equal(swap.status, 0, swap.stdout + swap.stderr);
    assert.equal(hash(swap.last), hash(p1.last));
    check('swap');
    const priv = join(w.root, 'private repo.git');
    w.git(['init', '-q', '--bare', priv], w.root);
    const fin = w.run('finalize', ['--trunk', w.trunk, '--machine', 'mac', '--private-url', priv, '--public-url', join(w.root, 'pub.git'),
      '--identity-name', 'N', '--identity-email', 'n@example.invalid']);
    assert.equal(fin.status, 0, fin.stdout + fin.stderr);
    check('finalize');
    const rb = w.run('rollback', w.rollbackArgs());
    assert.equal(rb.last, `SWITCHOVER ROLLBACK OK branch=main tip=${w.tip}`, rb.stdout + rb.stderr);
    check('rollback');
    assert.equal(hash(w.run('plan', planArgs(w, join(w.root, 'plan c'))).last), hash(p1.last));
  });
});

test('rollback reading outcome tags never runs auto gc in the trunk (packs and a prunable worktree admin dir stay)', () => {
  withWorld((w) => {
    const priv = join(w.root, 'private.git');
    w.git(['init', '-q', '--bare', priv], w.root);
    w.git(['remote', 'add', 'private', priv]);
    assert.equal(w.run('swap', w.swapArgs()).status, 0);
    w.git(['worktree', 'add', '-q', '-b', 'gone', join(w.root, 'gone'), w.A]);
    rmSync(join(w.root, 'gone'), { recursive: true, force: true }); // prunable admin dir
    w.git(['repack', '-q']);
    writeFileSync(join(w.root, 'blob'), 'loose\n');
    w.git(['tag', 'gc-extra', w.git(['hash-object', '-w', join(w.root, 'blob')])]); // reachable, so repack packs it
    w.git(['repack', '-q']);
    // configured so that any `gc --auto` would run at once, repack and prune the stale worktree
    w.git(['config', 'gc.autoPackLimit', '1']); w.git(['config', 'gc.autoDetach', 'false']); w.git(['config', 'gc.worktreePruneExpire', 'now']);
    const packs = (): string => readdirSync(join(w.trunk, '.git', 'objects', 'pack')).sort().join(',');
    const before = packs();
    assert.ok(before.split(',').filter((f) => f.endsWith('.pack')).length >= 2, before);
    pushOutcome(w, 'private', 'mac', '20261205T020000Z', 'refused');
    const r = w.run('rollback', w.rollbackArgs(['--private-remote', 'private']));
    assert.equal(r.status, 0, r.stdout + r.stderr);
    assert.ok(existsSync(join(w.trunk, '.git', 'worktrees', 'gone')), 'worktree admin dir not pruned');
    assert.equal(packs(), before, 'no repack');
  });
});

test('rollback without --private-remote checks the configured private remote', () => {
  withWorld((w) => {
    const priv = join(w.root, 'private.git');
    w.git(['init', '-q', '--bare', priv], w.root);
    w.git(['remote', 'add', 'private', join(w.root, 'missing.git')]);
    assert.equal(w.run('swap', w.swapArgs()).status, 0);
    const bad = w.run('rollback', w.rollbackArgs());
    assert.equal(bad.status, 4, bad.stdout + bad.stderr);
    assert.equal(bad.last, 'SWITCHOVER ROLLBACK REFUSED cannot-check-private-remote');
    w.git(['remote', 'set-url', 'private', priv]);
    pushOutcome(w, 'private', 'mac', '20261205T030000Z', 'published');
    const r = w.run('rollback', w.rollbackArgs());
    assert.equal(r.status, 4, r.stdout + r.stderr);
    assert.equal(r.last, 'SWITCHOVER ROLLBACK REFUSED published');
    assert.equal(w.git(['symbolic-ref', 'HEAD']), 'refs/heads/mac', 'nothing moved');
  });
});

test('the explained file: trailing space, an extra blank last line or no line refuse; CRLF endings and no final newline pass', () => {
  withWorld((w) => {
    const P = w.git(['commit-tree', `${w.R}^{tree}`, '-p', w.R, '-m', 'public later']);
    const cases: Array<[string, string, boolean]> = [
      ['trailing-space', 'x\nPUBLIC-ONLY LINES UNEXPLAINED 0 \n', false],
      ['trailing-tab', 'x\nPUBLIC-ONLY LINES UNEXPLAINED 0\t\n', false],
      ['extra-blank-line', 'x\nPUBLIC-ONLY LINES UNEXPLAINED 0\n\n', false],
      ['leading-space', 'x\n PUBLIC-ONLY LINES UNEXPLAINED 0\n', false],
      ['lower-case', 'x\npublic-only lines unexplained 0\n', false],
      ['empty', '', false],
      ['crlf', 'x\r\nPUBLIC-ONLY LINES UNEXPLAINED 0\r\n', true],
      ['no-final-newline', 'x\nPUBLIC-ONLY LINES UNEXPLAINED 0', true],
    ];
    for (const [name, body, ok] of cases) {
      const f = join(w.root, `explained-${name}.md`);
      writeFileSync(f, body);
      const r = w.run('swap', w.swapArgs(['--record-public', P, '--explained', f]));
      if (!ok) {
        assert.equal(r.status, 5, `${name}: ${r.stdout}${r.stderr}`);
        assert.match(r.last, /^SWITCHOVER SWAP FAILED explained-file-line/, name);
        assert.equal(w.git(['rev-parse', 'main']), w.tip, `${name}: branch untouched`);
        assert.equal(w.gitRaw(['rev-parse', '--verify', '-q', 'refs/archive/trunk-mac-test']).status, 1, `${name}: no archive`);
        continue;
      }
      assert.equal(r.status, 0, `${name}: ${r.stdout}${r.stderr}`);
      assert.equal(w.git(['rev-parse', 'mac^2']), P, name);
      assert.equal(w.git(['rev-parse', 'mac^1^1']), w.R, name);
      const rb = w.run('rollback', w.rollbackArgs());
      assert.equal(rb.last, `SWITCHOVER ROLLBACK OK branch=main tip=${w.tip}`, name);
      w.git(['update-ref', '-d', 'refs/archive/trunk-mac-test']);
    }
  });
});

/** A racer that lands one TREE-CHANGING commit (adds race-<n>.txt) on main per call, without touching the index. */
function treeRacerCmd(w: World, limit: number): string {
  const racer = join(w.root, 'tree-racer.mjs');
  const counter = join(w.root, 'tree-racer.count');
  writeFileSync(racer, [
    "import { spawnSync } from 'node:child_process'; import { readFileSync, writeFileSync, existsSync } from 'node:fs';",
    'const [trunk, counter, limit] = process.argv.slice(2);',
    "const n = existsSync(counter) ? Number(readFileSync(counter, 'utf8')) : 0;",
    'if (n >= Number(limit)) process.exit(0);',
    'writeFileSync(counter, String(n + 1));',
    "const g = (a, input) => { const r = spawnSync('git', ['-C', trunk, ...a], { encoding: 'utf8', input }); if (r.status !== 0) { console.error(r.stderr); process.exit(1); } return r.stdout; };",
    "const tip = g(['rev-parse', 'refs/heads/main']).trim();",
    "const blob = g(['hash-object', '-w', '--stdin'], 'race ' + n + '\\n').trim();",
    "const tree = g(['mktree'], g(['ls-tree', tip]) + '100644 blob ' + blob + '\\trace-' + n + '.txt\\n').trim();",
    "const c = g(['commit-tree', tree, '-p', tip, '-m', 'race ' + n]).trim();",
    "g(['update-ref', 'refs/heads/main', c, tip]);",
    '',
  ].join('\n'));
  const q = (s: string): string => JSON.stringify(s);
  return `${q(process.execPath)} ${q(racer)} ${q(w.trunk)} ${q(counter)} ${limit}`;
}

test('three tree-changing racing commits are absorbed on the last allowed restart; their trees end in N', () => {
  withWorld((w) => {
    makeDirty(w);
    const r = w.run('swap', w.swapArgs(), { PA_SWITCHOVER_BEFORE_CAS: treeRacerCmd(w, 3) });
    assert.equal(r.status, 0, r.stdout + r.stderr);
    const m = /^SWITCHOVER SWAP OK branch=mac old=([0-9a-f]{40}) new=([0-9a-f]{40}) tree=([0-9a-f]{40}) dirty=/.exec(r.last);
    assert.ok(m, r.last);
    assert.equal(w.git(['rev-list', '--count', `${w.tip}..${m[1]}`]), '3', 'old= is the third racing commit');
    assert.equal(w.git(['rev-parse', 'mac^{tree}']), w.git(['rev-parse', `${m[1]}^{tree}`]));
    assert.notEqual(m[3], w.tipTree);
    for (const n of [0, 1, 2]) assert.equal(w.git(['show', `mac:race-${n}.txt`]), `race ${n}`);
    assert.equal(w.git(['rev-parse', 'refs/archive/trunk-mac-test']), m[1]);
    assert.equal(w.git(['rev-parse', 'mac^']), w.R);
    assert.equal(w.gitRaw(['bundle', 'list-heads', join(w.root, 'out', 'trunk.bundle')]).stdout.split(' ')[0], m[1], 'bundle holds the swapped tip');
  });
});

/** A reference-transaction hook that lands one commit on top of main right after the swap's compare-and-swap. */
function postCasHook(w: World, changeTree: boolean): void {
  const hook = join(w.trunk, '.git', 'hooks', 'reference-transaction');
  const makeTree = changeTree
    ? 'b=$(echo racer | git hash-object -w --stdin); t=$( (git ls-tree "$cur"; printf \'100644 blob %s\\trace.txt\\n\' "$b") | git mktree)'
    : 't=$(git rev-parse "$cur^{tree}")';
  writeFileSync(hook, [
    '#!/bin/sh',
    '[ "$1" = committed ] || exit 0',
    'in=$(cat)',
    'case "$in" in *" refs/heads/main"*) ;; *) exit 0 ;; esac',
    'm="$(git rev-parse --git-dir)/race.done"',
    '[ -e "$m" ] && exit 0',
    ': > "$m"',
    'cur=$(git rev-parse refs/heads/main)',
    makeTree,
    'x=$(git commit-tree "$t" -p "$cur" -m postcas)',
    'git update-ref refs/heads/main "$x" "$cur"',
    '',
  ].join('\n'));
  chmodSync(hook, 0o755);
}

test('a commit landing right after the compare-and-swap triggers the post-check self-rollback; its content survives', () => {
  withWorld((w) => {
    postCasHook(w, false); // tree-neutral: fingerprint equal, the branch tip is not N -> tree-mismatch
    const r = w.run('swap', w.swapArgs());
    assert.equal(r.status, 5, r.stdout + r.stderr);
    assert.equal(r.last, 'SWITCHOVER SWAP FAILED tree-mismatch');
    assert.match(r.stdout, new RegExp(`SWITCHOVER ROLLBACK OK branch=main tip=${w.tip}`));
    assert.equal(w.git(['symbolic-ref', 'HEAD']), 'refs/heads/main');
    assert.equal(w.gitRaw(['rev-parse', '--verify', '-q', 'refs/heads/mac']).status, 1);
  });
  withWorld((w) => {
    postCasHook(w, true); // tree-changing: fingerprint differs; rollback carries the new tree back onto the old tip
    const r = w.run('swap', w.swapArgs());
    assert.equal(r.status, 5, r.stdout + r.stderr);
    assert.equal(r.last, 'SWITCHOVER SWAP FAILED fingerprint-mismatch');
    assert.equal(w.git(['symbolic-ref', 'HEAD']), 'refs/heads/main');
    assert.equal(w.git(['rev-parse', 'main^']), w.tip);
    assert.equal(w.git(['show', 'main:race.txt']), 'racer');
  });
});

test('swap renames a from-branch checked out in a linked worktree (its HEAD follows, its files and index stay)', () => {
  withWorld((w) => {
    w.git(['switch', '-q', '-c', 'other']);
    const wt = join(w.root, 'wt main');
    w.git(['worktree', 'add', '-q', wt, 'main']);
    writeFileSync(join(wt, 'b.txt'), 'linked dirty\n');
    const idx = w.git(['rev-parse', '--path-format=absolute', '--git-path', 'index'], wt);
    const s0 = treeState(w, wt, idx);
    const r = w.run('swap', w.swapArgs());
    assert.equal(r.status, 0, r.stdout + r.stderr);
    assert.equal(w.git(['symbolic-ref', 'HEAD'], wt), 'refs/heads/mac');
    assert.equal(w.git(['symbolic-ref', 'HEAD']), 'refs/heads/other', 'main worktree stays on its branch');
    assert.equal(treeState(w, wt, idx), s0);
  });
});

test('a failed swap never deletes a file it did not write at the bundle path; an error before the CAS frees the archive', () => {
  withWorld((w) => {
    const bundle = join(w.root, 'out', 'trunk.bundle');
    mkdirSync(join(w.root, 'out'), { recursive: true });
    writeFileSync(bundle, 'operator file\n');
    const sibling = w.git(['commit-tree', `${w.A}^{tree}`, '-m', 'not an ancestor']);
    const r = w.run('swap', ['--trunk', w.trunk, '--anchor', sibling, '--public-root', w.R, '--from-branch', 'main', '--to-branch', 'mac',
      '--archive-ref', 'refs/archive/trunk-mac-test', '--bundle', bundle]);
    assert.equal(r.status, 5, r.stdout + r.stderr);
    assert.match(r.last, /^SWITCHOVER SWAP FAILED anchor-not-ancestor/);
    assert.equal(readFileSync(bundle, 'utf8'), 'operator file\n');
    rmSync(bundle);
    if (process.platform === 'win32') return; // read-only directory modes are POSIX-only
    // commit-tree fails (object store read-only): nothing moved, archive ref and bundle freed, a repeat works
    const objects = join(w.trunk, '.git', 'objects');
    const dirs = [objects, ...readdirSync(objects).map((d) => join(objects, d)).filter((d) => statSync(d).isDirectory())];
    for (const d of dirs) chmodSync(d, 0o555);
    let f: Run;
    try { f = w.run('swap', w.swapArgs()); } finally { for (const d of dirs) chmodSync(d, 0o755); }
    assert.equal(f.status, 5, f.stdout + f.stderr);
    assert.match(f.last, /^SWITCHOVER SWAP FAILED git commit-tree/);
    assert.equal(w.git(['rev-parse', 'main']), w.tip);
    assert.equal(w.gitRaw(['rev-parse', '--verify', '-q', 'refs/archive/trunk-mac-test']).status, 1, 'archive freed');
    assert.equal(existsSync(bundle), false, 'own bundle freed');
    assert.equal(w.run('swap', w.swapArgs()).status, 0);
  });
});

test('a failed rename self-rolls back the from-branch, never a to-branch that appeared meanwhile', () => {
  withWorld((w) => {
    // the seam creates refs/heads/mac just before the compare-and-swap, so the rename that follows fails
    const r = w.run('swap', w.swapArgs(), {
      PA_SWITCHOVER_BEFORE_CAS: `git -C ${JSON.stringify(w.trunk)} update-ref refs/heads/mac ${w.A}`,
    });
    assert.equal(r.status, 5, r.stdout + r.stderr);
    assert.equal(r.last, 'SWITCHOVER SWAP FAILED rename');
    assert.match(r.stdout, new RegExp(`SWITCHOVER ROLLBACK OK branch=main tip=${w.tip}`));
    assert.equal(w.git(['rev-parse', 'main']), w.tip, 'from-branch back on the archive tip');
    assert.equal(w.git(['rev-parse', 'mac']), w.A, 'the foreign branch is untouched');
    assert.equal(w.git(['symbolic-ref', 'HEAD']), 'refs/heads/main');
  });
});
