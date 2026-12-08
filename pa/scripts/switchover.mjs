#!/usr/bin/env node
// switchover.mjs - rewrites a trunk's branch history onto the public root (build-spec 2.7).
// Standalone: Node built-ins and git only. Every git call is an argument array (no shell quoting), so
// the script behaves the same on macOS and Windows. Verbs: plan, swap, rollback, finalize.
// The index and the working files are never touched (no checkout, no reset): only refs move.
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdirSync, readFileSync, writeFileSync, existsSync, rmSync } from 'node:fs';
import { dirname, resolve } from 'node:path';

const ZERO = '0'.repeat(40);
const UNEXPLAINED_LINE = 'PUBLIC-ONLY LINES UNEXPLAINED 0';
const DISABLED_PUSH = 'DISABLED-use-pa-flow-publish';
const MAX_RESTARTS = 3;

class Stop extends Error {
  constructor(line, code) { super(line); this.line = line; this.code = code; }
}
const stop = (line, code) => { throw new Stop(line, code); };

// ---- git helpers -------------------------------------------------------------------------------

let identityEnv = null;
function gitRun(trunk, args, o = {}) {
  const r = spawnSync('git', ['--no-optional-locks', '-C', trunk, ...args], {
    encoding: o.buffer ? 'buffer' : 'utf8',
    input: o.input,
    env: { ...process.env, ...(o.env || {}) },
    maxBuffer: 1 << 30,
    windowsHide: true,
  });
  if (r.error) return { ok: false, status: -1, out: o.buffer ? Buffer.alloc(0) : '', err: String(r.error.message) };
  return { ok: r.status === 0, status: r.status, out: r.stdout, err: o.buffer ? r.stderr.toString('utf8') : (r.stderr || '') };
}
function git(trunk, args, o = {}) {
  const r = gitRun(trunk, args, o);
  if (!r.ok) throw new Error(`git ${args.join(' ')} failed: ${String(r.err).trim()}`);
  return o.buffer ? r.out : r.out.trim();
}
function gitOk(trunk, args) { return gitRun(trunk, args).ok; }
function revParse(trunk, spec) {
  const r = gitRun(trunk, ['rev-parse', '--verify', '-q', spec]);
  return r.ok ? r.out.trim() : null;
}
function commitEnv(trunk) {
  if (identityEnv) return identityEnv;
  identityEnv = {};
  if (!gitRun(trunk, ['var', 'GIT_COMMITTER_IDENT']).ok || !gitRun(trunk, ['var', 'GIT_AUTHOR_IDENT']).ok) {
    identityEnv = {
      GIT_AUTHOR_NAME: 'switchover', GIT_AUTHOR_EMAIL: 'switchover@localhost',
      GIT_COMMITTER_NAME: 'switchover', GIT_COMMITTER_EMAIL: 'switchover@localhost',
    };
  }
  return identityEnv;
}
function commitTree(trunk, tree, parents, message) {
  const args = ['commit-tree', tree];
  for (const p of parents) args.push('-p', p);
  args.push('-m', message);
  return git(trunk, args, { env: commitEnv(trunk) });
}
const sha12 = (s) => s.slice(0, 12);
const lines = (s) => s.split(/\r?\n/).filter((l) => l.length > 0);

// Dirty fingerprint: sha256 over status (porcelain v1, NUL separated, all untracked files), the
// binary diff against HEAD and the binary staged diff.
function fingerprint(trunk) {
  const h = createHash('sha256');
  h.update(git(trunk, ['status', '--porcelain=v1', '-z', '--untracked-files=all'], { buffer: true }));
  h.update(git(trunk, ['diff', '--binary', 'HEAD'], { buffer: true }));
  h.update(git(trunk, ['diff', '--binary', '--cached'], { buffer: true }));
  return h.digest('hex');
}

// Content id: sha256 of the sorted "path<TAB>blob-id" lines of ls-tree -r, joined by \n with a trailing \n.
function contentId(trunk, commit) {
  const raw = git(trunk, ['ls-tree', '-r', '-z', commit], { buffer: true }).toString('utf8');
  const lines = [];
  for (const rec of raw.split('\0')) {
    if (!rec) continue;
    const tab = rec.indexOf('\t');
    const meta = rec.slice(0, tab).split(' ');
    lines.push(`${rec.slice(tab + 1)}\t${meta[2]}`);
  }
  lines.sort();
  return createHash('sha256').update(lines.join('\n') + '\n').digest('hex');
}

function parseWorktrees(trunk) {
  const raw = git(trunk, ['worktree', 'list', '--porcelain']);
  const list = [];
  let cur = null;
  for (const line of raw.split(/\r?\n/)) {
    if (line.startsWith('worktree ')) { cur = { path: line.slice(9), branch: null, head: null }; list.push(cur); }
    else if (cur && line.startsWith('branch ')) cur.branch = line.slice(7).replace(/^refs\/heads\//, '');
    else if (cur && line.startsWith('HEAD ')) cur.head = line.slice(5);
    else if (cur && line === 'detached') cur.branch = '(detached)';
  }
  for (const wt of list) {
    const r = gitRun(wt.path, ['status', '--porcelain=v1', '--untracked-files=all']);
    wt.dirty = r.ok ? lines(r.out).length : -1;
  }
  return list;
}

// The plan checks (also re-run by swap on every attempt). Returns a blocked reason or null.
function anchorChecks(trunk, anchor, publicRoot, tip) {
  for (const [name, c] of [['anchor', anchor], ['public-root', publicRoot]]) {
    if (!revParse(trunk, `${c}^{commit}`)) return `unknown-commit ${name}`;
  }
  if (contentId(trunk, anchor) !== contentId(trunk, publicRoot)) return 'content-id-mismatch anchor-vs-public-root';
  if (!gitOk(trunk, ['merge-base', '--is-ancestor', anchor, tip])) return 'anchor-not-ancestor-of-tip';
  const merges = git(trunk, ['rev-list', '--merges', `${anchor}..${tip}`]);
  if (merges) return `merges-after-anchor ${lines(merges).length}`;
  return null;
}

// ---- argument handling -------------------------------------------------------------------------

const VERBS = {
  plan: { req: ['trunk', 'anchor', 'public-root', 'out'], opt: [] },
  swap: {
    req: ['trunk', 'anchor', 'public-root', 'from-branch', 'to-branch', 'archive-ref', 'bundle'],
    opt: ['record-public', 'explained'],
  },
  rollback: { req: ['trunk', 'branch', 'to-branch', 'archive-ref'], opt: ['private-remote'] },
  finalize: {
    req: ['trunk', 'machine', 'private-url', 'public-url', 'identity-name', 'identity-email'],
    opt: ['remove-remote'],
  },
};
function parseArgs(verb, argv) {
  const spec = VERBS[verb];
  const out = {};
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (!a.startsWith('--')) stop(`SWITCHOVER USAGE unexpected argument ${a}`, 2);
    const k = a.slice(2);
    if (!spec.req.includes(k) && !spec.opt.includes(k)) stop(`SWITCHOVER USAGE unknown flag ${a}`, 2);
    if (i + 1 >= argv.length) stop(`SWITCHOVER USAGE missing value for ${a}`, 2);
    out[k] = argv[++i];
  }
  for (const k of spec.req) if (out[k] === undefined) stop(`SWITCHOVER USAGE missing --${k}`, 2);
  out.trunk = resolve(out.trunk);
  return out;
}

// ---- seam --------------------------------------------------------------------------------------

function beforeCas(trunk, attempt) {
  const cmd = process.env.PA_SWITCHOVER_BEFORE_CAS;
  if (!cmd) return;
  spawnSync(cmd, { shell: true, cwd: trunk, stdio: 'ignore', env: { ...process.env, PA_SWITCHOVER_ATTEMPT: String(attempt) }, windowsHide: true });
}

// ---- plan --------------------------------------------------------------------------------------

function verbPlan(a) {
  const trunk = a.trunk;
  const tip = revParse(trunk, 'HEAD^{commit}');
  if (!tip) stop('SWITCHOVER PLAN BLOCKED no-head', 4);
  const blocked = anchorChecks(trunk, a.anchor, a['public-root'], tip);
  if (blocked) stop(`SWITCHOVER PLAN BLOCKED ${blocked}`, 4);
  const tree = git(trunk, ['rev-parse', `${tip}^{tree}`]);
  const branchRef = gitRun(trunk, ['symbolic-ref', '-q', 'HEAD']);
  const branch = branchRef.ok ? branchRef.out.trim().replace(/^refs\/heads\//, '') : null;
  const afterAnchor = Number(git(trunk, ['rev-list', '--count', `${a.anchor}..${tip}`]));
  const worktrees = parseWorktrees(trunk);
  const dirty = fingerprint(trunk);
  mkdirSync(a.out, { recursive: true });
  writeFileSync(`${resolve(a.out)}/plan.json`, JSON.stringify({
    v: 1, tip, tipTree: tree, branch, anchor: a.anchor, publicRoot: a['public-root'], afterAnchor, worktrees, dirty,
  }, null, 2) + '\n');
  return `SWITCHOVER PLAN OK tip=${tip} tree=${tree} after-anchor=${afterAnchor} worktrees=${worktrees.length} dirty=${sha12(dirty)}`;
}

// ---- swap --------------------------------------------------------------------------------------

function explainedFileOk(file) {
  if (!file || !existsSync(file)) return false;
  const text = readFileSync(file, 'utf8');
  const body = text.replace(/\r?\n$/, '');
  const last = body.slice(body.lastIndexOf('\n') + 1).replace(/\r$/, '');
  return last === UNEXPLAINED_LINE;
}

function verbSwap(a) {
  const trunk = a.trunk;
  const oldB = a['from-branch'];
  const toB = a['to-branch'];
  const oldRef = `refs/heads/${oldB}`;
  const archive = a['archive-ref'];
  const publicRoot = a['public-root'];
  let record = null;
  if (a['record-public'] !== undefined) {
    if (!explainedFileOk(a.explained)) stop('SWITCHOVER SWAP FAILED explained-file-line: last line must be exactly "' + UNEXPLAINED_LINE + '"', 5);
    record = revParse(trunk, `${a['record-public']}^{commit}`);
    if (!record) stop('SWITCHOVER SWAP FAILED record-public-unknown-commit', 5);
  }
  if (toB !== oldB && revParse(trunk, `refs/heads/${toB}`)) stop(`SWITCHOVER SWAP FAILED to-branch-exists ${toB}`, 5);
  if (!revParse(trunk, oldRef)) stop(`SWITCHOVER SWAP FAILED from-branch-missing ${oldB}`, 5);
  mkdirSync(dirname(resolve(a.bundle)), { recursive: true });

  let archiveTip = null; // what the archive ref currently holds (ours), for compare-and-swap re-points
  let bundleMade = false; // only a bundle this run wrote is ever deleted
  const dropArchive = () => {
    if (archiveTip) gitRun(trunk, ['update-ref', '-d', archive, archiveTip]);
    if (bundleMade) { try { rmSync(resolve(a.bundle), { force: true }); } catch { /* best effort */ } }
  };

  for (let attempt = 0; attempt <= MAX_RESTARTS; attempt++) {
    let tip, tipTree, f0, n;
    try {
      // 1. state: tip, checks, fingerprint F0
      tip = revParse(trunk, oldRef);
      if (!tip) { dropArchive(); stop(`SWITCHOVER SWAP FAILED from-branch-missing ${oldB}`, 5); }
      tipTree = git(trunk, ['rev-parse', `${tip}^{tree}`]);
      const blocked = anchorChecks(trunk, a.anchor, publicRoot, tip);
      if (blocked) { dropArchive(); stop(`SWITCHOVER SWAP FAILED ${blocked}`, 5); }
      f0 = fingerprint(trunk);
      // 2. archive ref (all-zero old value on the first attempt: it must not exist), bundle create + verify
      if (archiveTip === null) {
        if (!gitRun(trunk, ['update-ref', archive, tip, ZERO]).ok) stop(`SWITCHOVER SWAP FAILED archive-ref-exists ${archive}`, 5);
      } else if (!gitRun(trunk, ['update-ref', archive, tip, archiveTip]).ok) {
        stop(`SWITCHOVER SWAP FAILED archive-ref-changed ${archive}`, 5);
      }
      archiveTip = tip;
      try {
        bundleMade = true;
        git(trunk, ['bundle', 'create', resolve(a.bundle), oldRef]);
        git(trunk, ['bundle', 'verify', resolve(a.bundle)]);
      } catch (e) {
        dropArchive();
        stop(`SWITCHOVER SWAP FAILED bundle ${String(e.message).split('\n')[0]}`, 5);
      }
      // 3. carry commit C onto the public root; 4. optional record-public merge
      const c = commitTree(trunk, `${tip}^{tree}`, [publicRoot], `carry: trunk at ${sha12(tip)} onto public root`);
      n = record
        ? commitTree(trunk, `${tip}^{tree}`, [c, record], `sync-in: record public ${sha12(record)} as merged`)
        : c;
    } catch (e) {
      // Nothing moved yet: free the archive ref and bundle of this run so a repeat passes the must-not-exist check.
      if (!(e instanceof Stop)) dropArchive();
      throw e;
    }
    // 5. compare-and-swap
    beforeCas(trunk, attempt);
    if (!gitRun(trunk, ['update-ref', oldRef, n, tip]).ok) continue; // moved: restart at step 1
    // 6. rename, 7. verification (any miss rolls back)
    let renamed = false; // the self-rollback targets whichever name OUR branch holds now, never a foreign toB
    const fail = (why) => {
      const rb = rollbackCore({ trunk, branch: renamed ? toB : oldB, toBranch: oldB, archiveRef: archive });
      console.log(rb.line);
      stop(`SWITCHOVER SWAP FAILED ${why}`, 5);
    };
    if (toB !== oldB) {
      if (!gitRun(trunk, ['branch', '-m', oldB, toB]).ok) fail('rename');
      renamed = true;
    }
    let f1;
    try { f1 = fingerprint(trunk); } catch (e) { fail(`fingerprint-error ${String(e.message).split('\n')[0]}`); }
    if (f1 !== f0) fail('fingerprint-mismatch');
    const nTree = revParse(trunk, `${n}^{tree}`);
    const cur = revParse(trunk, `refs/heads/${toB}`);
    if (nTree !== tipTree || cur !== n) fail('tree-mismatch');
    return `SWITCHOVER SWAP OK branch=${toB} old=${tip} new=${n} tree=${tipTree} dirty=${sha12(f0)} archive=${archive}`;
  }
  dropArchive();
  stop('SWITCHOVER SWAP MOVED', 7);
}

// ---- rollback ----------------------------------------------------------------------------------

// True when the private remote holds an outcome tag of `machine` whose message says `result: published`.
// Returns 'cannot-check' when the remote cannot be read.
function publishedOutcome(trunk, remote, machine) {
  const tmp = 'refs/switchover-tmp/outcome';
  const clean = () => {
    const refs = gitRun(trunk, ['for-each-ref', '--format=%(refname)', 'refs/switchover-tmp/']);
    if (refs.ok) for (const r of lines(refs.out)) gitRun(trunk, ['update-ref', '-d', r]);
  };
  clean();
  try {
    // gc.auto=0 and maintenance.auto=false: a fetch otherwise may run `gc --auto` in the trunk, which repacks
    // and prunes linked-worktree admin dirs (worktrees must never be touched).
    const f = gitRun(trunk, ['-c', 'gc.auto=0', '-c', 'maintenance.auto=false', 'fetch', '--no-tags', '--quiet', remote,
      `+refs/tags/outcome/${machine}/*:${tmp}/${machine}/*`]);
    // A remote with no matching tag makes fetch fail with "couldn't find remote ref"; tell that apart from
    // an unreadable remote by listing it.
    if (!f.ok) {
      const ls = gitRun(trunk, ['ls-remote', remote, `refs/tags/outcome/${machine}/*`]);
      if (!ls.ok) return 'cannot-check';
      if (ls.out.trim() !== '') return 'cannot-check';
      return false;
    }
    const r = gitRun(trunk, ['for-each-ref', '--format=%(contents)%00', `${tmp}/${machine}/`]);
    if (!r.ok) return 'cannot-check';
    return r.out.split('\0').some((msg) => msg.split(/\r?\n/).some((l) => l.trim() === 'result: published'));
  } finally {
    clean();
  }
}

function rollbackCore({ trunk, branch, toBranch, archiveRef }) {
  const branchRef = `refs/heads/${branch}`;
  const archTip = revParse(trunk, `${archiveRef}^{commit}`);
  if (!archTip) return { ok: false, code: 5, line: `SWITCHOVER ROLLBACK FAILED archive-ref-missing ${archiveRef}` };
  if (toBranch !== branch && revParse(trunk, `refs/heads/${toBranch}`)) {
    return { ok: false, code: 5, line: `SWITCHOVER ROLLBACK FAILED to-branch-exists ${toBranch}` };
  }
  for (let attempt = 0; attempt <= MAX_RESTARTS; attempt++) {
    const cur = revParse(trunk, branchRef);
    if (!cur) return { ok: false, code: 5, line: `SWITCHOVER ROLLBACK FAILED branch-missing ${branch}` };
    const curTree = git(trunk, ['rev-parse', `${cur}^{tree}`]);
    const archTree = git(trunk, ['rev-parse', `${archTip}^{tree}`]);
    const f0 = fingerprint(trunk);
    const target = curTree === archTree
      ? archTip
      : commitTree(trunk, curTree, [archTip], `carry back: ${sha12(cur)}`);
    beforeCas(trunk, attempt);
    if (!gitRun(trunk, ['update-ref', branchRef, target, cur]).ok) continue;
    if (toBranch !== branch && !gitRun(trunk, ['branch', '-m', branch, toBranch]).ok) {
      return { ok: false, code: 5, line: 'SWITCHOVER ROLLBACK FAILED rename' };
    }
    const f1 = fingerprint(trunk);
    const now = revParse(trunk, `refs/heads/${toBranch}`);
    if (f1 !== f0) return { ok: false, code: 5, line: 'SWITCHOVER ROLLBACK FAILED fingerprint-mismatch' };
    if (now !== target || revParse(trunk, `${now}^{tree}`) !== curTree) {
      return { ok: false, code: 5, line: 'SWITCHOVER ROLLBACK FAILED tree-mismatch' };
    }
    return { ok: true, code: 0, line: `SWITCHOVER ROLLBACK OK branch=${toBranch} tip=${now}` };
  }
  return { ok: false, code: 7, line: 'SWITCHOVER ROLLBACK MOVED' };
}

function verbRollback(a) {
  // The published check is unconditional: --private-remote names the remote, default `private` (section 1). Only a
  // trunk with no `private` remote configured (finalize never ran, so the machine branch was never pushed) and no
  // --private-remote given skips it.
  const remote = a['private-remote'] ?? (lines(git(a.trunk, ['remote'])).includes('private') ? 'private' : null);
  if (remote !== null) {
    const p = publishedOutcome(a.trunk, remote, a.branch);
    if (p === 'cannot-check') stop('SWITCHOVER ROLLBACK REFUSED cannot-check-private-remote', 4);
    if (p) stop('SWITCHOVER ROLLBACK REFUSED published', 4);
  }
  const r = rollbackCore({ trunk: a.trunk, branch: a.branch, toBranch: a['to-branch'], archiveRef: a['archive-ref'] });
  if (!r.ok) stop(r.line, r.code);
  return r.line;
}

// ---- finalize ----------------------------------------------------------------------------------

function verbFinalize(a) {
  const trunk = a.trunk;
  const m = a.machine;
  const ref = `refs/heads/${m}`;
  if (!revParse(trunk, ref)) stop(`SWITCHOVER FINALIZE FAILED machine-branch-missing ${m}`, 5);
  const remotes = lines(git(trunk, ['remote']));
  const setRemote = (name, url) => {
    if (remotes.includes(name)) git(trunk, ['remote', 'set-url', name, url]);
    else git(trunk, ['remote', 'add', name, url]);
  };
  setRemote('private', a['private-url']);
  setRemote('public', a['public-url']);
  git(trunk, ['remote', 'set-url', '--push', 'public', DISABLED_PUSH]);
  git(trunk, ['config', 'pa.privateRemotes', 'private']);
  git(trunk, ['config', 'user.name', a['identity-name']]);
  git(trunk, ['config', 'user.email', a['identity-email']]);
  if (a['remove-remote'] !== undefined && remotes.includes(a['remove-remote'])) {
    git(trunk, ['remote', 'remove', a['remove-remote']]);
  }
  const local = git(trunk, ['rev-parse', ref]);
  const push = gitRun(trunk, ['push', 'private', `${ref}:${ref}`]);
  if (!push.ok) stop(`SWITCHOVER FINALIZE FAILED push ${String(push.err).trim().split('\n').pop()}`, 5);
  const ls = gitRun(trunk, ['ls-remote', 'private', ref]);
  const hit = ls.ok ? lines(ls.out).map((l) => l.split('\t')).find((f) => f[1] === ref) : undefined;
  const remote = hit ? hit[0].trim() : '';
  if (remote !== local) stop(`SWITCHOVER FINALIZE FAILED read-back private=${remote || 'none'} local=${local}`, 5);
  return `SWITCHOVER FINALIZE OK machine=${m} private=${remote} public-push=disabled`;
}

// ---- main --------------------------------------------------------------------------------------

function main() {
  const [verb, ...rest] = process.argv.slice(2);
  if (process.env.PA_GIT_WORKFLOW_LOCK_HELD !== '1') stop('SWITCHOVER REFUSED lock-not-held', 2);
  if (!verb || !VERBS[verb]) stop('SWITCHOVER USAGE verbs: plan | swap | rollback | finalize', 2);
  const args = parseArgs(verb, rest);
  const run = { plan: verbPlan, swap: verbSwap, rollback: verbRollback, finalize: verbFinalize }[verb];
  try {
    return run(args);
  } catch (e) {
    if (e instanceof Stop) throw e;
    stop(`SWITCHOVER ${verb.toUpperCase()} FAILED ${String(e.message).split('\n')[0]}`, 5);
  }
}

try {
  console.log(main());
  process.exitCode = 0;
} catch (e) {
  if (e instanceof Stop) { console.log(e.line); process.exitCode = e.code; }
  else { console.log(`SWITCHOVER FAILED ${String(e && e.message).split('\n')[0]}`); process.exitCode = 5; }
}
