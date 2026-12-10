#!/usr/bin/env node
// sync-in: bring new commits of a public branch into a trunk (build-spec 2.6).
// Standalone: Node built-ins and the `git` binary only, so a copy can run on a machine
// before the flow code reaches it. The only in-framework caller is `pa update --from`.
//
//   node sync-in.mjs --trunk <dir> --branch <machine branch> --public-remote <name> --public-branch <name>
//     --private-remote <name> --machine <name> [--scratch <dir>] [--dry-run] [--peer]
//   --peer: the branch is another machine's (pa update --from peers); a trunk it contains fast-forwards.
//   node sync-in.mjs --continue <scratch worktree> --trunk <dir> ...same flags
//   node sync-in.mjs --abort <scratch worktree> --trunk <dir>
//
// Terminal lines / exit codes: DONE 0, UP-TO-DATE 0, DRY 0, CONFLICT 3, REFUSED-OVERLAP 5,
// NO-RECORDS 6, MOVED 7. Usage error 2; any other git failure 1 (message on stderr).
import { spawnSync } from 'node:child_process';
import { existsSync, lstatSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join, resolve } from 'node:path';

const CONFLICT_FILE = '.sync-in-conflict.json';
const USAGE = 'Usage: sync-in.mjs --trunk <dir> --branch <b> --public-remote <r> --public-branch <b> --private-remote <r> --machine <m> [--scratch <dir>] [--dry-run]\n' +
  '       sync-in.mjs --continue <worktree> --trunk <dir> ...same flags\n' +
  '       sync-in.mjs --abort <worktree> --trunk <dir>';

class Exit extends Error {
  constructor(code, line, err) { super(line ?? err ?? ''); this.code = code; this.line = line; this.err = err; }
}
const say = (l) => process.stdout.write(`${l}\n`);
const sha12 = (x) => x.slice(0, 12);

// Step 7: commits use the repo's own identity, so identity overrides in the caller's environment are
// dropped; GIT_DIR and friends are dropped so `cwd` alone names the repository (e.g. when run from a hook).
const GIT_ENV = { ...process.env };
for (const k of ['GIT_AUTHOR_NAME', 'GIT_AUTHOR_EMAIL', 'GIT_COMMITTER_NAME', 'GIT_COMMITTER_EMAIL',
  'GIT_DIR', 'GIT_WORK_TREE', 'GIT_INDEX_FILE']) delete GIT_ENV[k];

function runGit(cwd, args, opts = {}) {
  const r = spawnSync('git', args, { cwd, env: GIT_ENV, encoding: 'utf8', maxBuffer: 1 << 28, stdio: ['ignore', 'pipe', 'pipe'], ...opts });
  return { code: r.status ?? -1, stdout: r.stdout ?? '', stderr: r.stderr ?? '', error: r.error };
}
function gitOk(cwd, args, what) {
  const r = runGit(cwd, args);
  if (r.code !== 0) throw new Exit(1, null, `sync-in: git ${what ?? args.join(' ')} failed: ${(r.stderr || r.error?.message || '').trim()}`);
  return r.stdout.trim();
}

/** Like gitOk but returns stdout untrimmed (for -z output). */
function gitOkRaw(cwd, args, what) {
  const r = runGit(cwd, args);
  if (r.code !== 0) throw new Exit(1, null, `sync-in: git ${what ?? args.join(' ')} failed: ${(r.stderr || r.error?.message || '').trim()}`);
  return r.stdout;
}

function parseArgs(argv) {
  const o = { dryRun: false };
  const need = (i) => { if (i + 1 >= argv.length) throw new Exit(2, null, `${USAGE}\nMissing value for ${argv[i]}`); return argv[i + 1]; };
  const map = { '--trunk': 'trunk', '--branch': 'branch', '--public-remote': 'publicRemote', '--public-branch': 'publicBranch',
    '--private-remote': 'privateRemote', '--machine': 'machine', '--scratch': 'scratch', '--continue': 'continueWt', '--abort': 'abortWt' };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--dry-run') { o.dryRun = true; continue; }
    if (a === '--peer') { o.peer = true; continue; }
    if (map[a]) { o[map[a]] = need(i); i++; continue; }
    throw new Exit(2, null, `${USAGE}\nUnrecognized argument: ${a}`);
  }
  if (!o.trunk) throw new Exit(2, null, `${USAGE}\nMissing --trunk`);
  // --dry-run belongs to the walk only; --continue and --abort always change the trunk or the scratch worktree.
  if (o.dryRun && (o.continueWt || o.abortWt)) throw new Exit(2, null, `${USAGE}\n--dry-run cannot be combined with --continue or --abort`);
  if (o.continueWt && o.abortWt) throw new Exit(2, null, `${USAGE}\n--continue and --abort cannot be combined`);
  o.trunk = resolve(o.trunk);
  if (o.abortWt) return o;
  for (const k of ['branch', 'publicRemote', 'publicBranch', 'privateRemote', 'machine']) {
    if (!o[k]) throw new Exit(2, null, `${USAGE}\nMissing --${k.replace(/[A-Z]/g, (c) => `-${c.toLowerCase()}`)}`);
  }
  return o;
}

function defaultScratch() {
  return join(process.env.PA_HOME || join(homedir(), '.pa'), 'flow', 'wt');
}

/** Parse the message body of an annotated tag object into {key: value} (header lines only, up to `---`). */
function tagFields(trunk, ref) {
  if (runGit(trunk, ['cat-file', '-t', ref]).stdout.trim() !== 'tag') return null;
  const raw = gitOk(trunk, ['cat-file', 'tag', ref]);
  const body = raw.slice(raw.indexOf('\n\n') + 2);
  const f = {};
  for (const line of body.split('\n')) {
    if (line === '---') break;
    const m = /^([a-z0-9-]+): ?(.*)$/.exec(line);
    if (m && !(m[1] in f)) f[m[1]] = m[2];
  }
  return f;
}

/** published sha -> approval tag name, for outcome tags that pass the own-commit rule's first two tests. Every
 *  machine's outcomes count, not only this machine's: the machines exchange their commits through the private
 *  repo (`pa update --from peers`), so a publication by another machine can hold commits this trunk already has.
 *  The own-commit rule's last two tests (candidate in this trunk, same tree) keep that safe. */
function ownIndex(trunk) {
  const idx = new Map(); // X -> {approval, k}
  const refs = gitOk(trunk, ['for-each-ref', '--format=%(refname)', 'refs/tags/outcome/']).split('\n').filter(Boolean);
  for (const ref of refs) {
    const f = tagFields(trunk, ref);
    if (!f || f.result !== 'published' || !/^[0-9a-f]{40}$/.test(f.published ?? '') || !f.approval) continue;
    const af = tagFields(trunk, `refs/tags/${f.approval}`);
    if (!af || !/^[0-9a-f]{40}$/.test(af.candidate ?? '')) continue;
    if (!idx.has(f.published)) idx.set(f.published, { approval: f.approval, k: af.candidate });
  }
  return idx;
}

function isAncestor(trunk, a, b) {
  return runGit(trunk, ['merge-base', '--is-ancestor', a, b]).code === 0;
}
function treeOf(trunk, c) {
  const r = runGit(trunk, ['rev-parse', '--verify', '-q', `${c}^{tree}`]);
  return r.code === 0 ? r.stdout.trim() : null;
}

/** The own-commit rule: the publication `x` has an outcome record whose candidate holds exactly the same tree.
 *  Returns {approval, k} or null. Whether the candidate is already in the trunk is the caller's question: when it
 *  is, the publication is only recorded; when it is not (another machine published commits this trunk has not
 *  received yet), the candidate itself is merged first, so the three-way merge sees the real history instead of
 *  a rewritten copy of it, and the publication is recorded after. */
function ownRecord(trunk, idx, x) {
  const rec = idx.get(x);
  if (!rec) return null;
  const tx = treeOf(trunk, x); const tk = treeOf(trunk, rec.k);
  if (!tx || !tk || tx !== tk) return null;
  return rec;
}

function nul(s) { return s.split('\0').filter((x) => x.length > 0); }

/** Paths in the trunk's status (staged, unstaged, untracked), -z parsed; a rename or copy lists both paths. */
function dirtyPaths(trunk) {
  // Raw stdout: gitOk would trim the leading space of an unstaged " M path" entry.
  const st = runGit(trunk, ['status', '--porcelain=v1', '-z', '--untracked-files=all']);
  if (st.code !== 0) throw new Exit(1, null, `sync-in: git status failed: ${st.stderr.trim()}`);
  const parts = nul(st.stdout);
  const out = new Set();
  for (let i = 0; i < parts.length; i++) {
    const e = parts[i];
    out.add(e.slice(3));
    if (e[0] === 'R' || e[0] === 'C' || e[1] === 'R' || e[1] === 'C') { i++; if (parts[i]) out.add(parts[i]); }
  }
  return out;
}

function removeWorktree(trunk, wt) {
  runGit(trunk, ['worktree', 'remove', '--force', wt]);
  runGit(trunk, ['worktree', 'prune']);
}

function currentTip(trunk, branch) {
  return gitOk(trunk, ['rev-parse', '--verify', `refs/heads/${branch}`], `rev-parse ${branch}`);
}

/** True when `rel` exists in the trunk's working tree (a dangling symlink counts). */
function onDisk(trunk, rel) {
  try { lstatSync(join(trunk, rel)); return true; } catch { return false; }
}

/** Step 5. Trunk tip must still be `expectTip` (else MOVED) and the changed paths must not meet the dirty paths (else overlap).
 *  A changed path that is not tracked at the tip but exists on disk (an ignored file, which status does not list)
 *  also counts as overlap: the fast-forward would overwrite it without a word.
 *  `keepWt` (the --continue path, O24): a refusal keeps the scratch worktree and its conflict file, so the resolver's
 *  work survives and --continue can be re-run. */
function apply(o, wt, expectTip, y, keepWt = false) {
  const drop = () => { if (!keepWt && wt) removeWorktree(o.trunk, wt); };
  if (currentTip(o.trunk, o.branch) !== expectTip) { drop(); throw new Exit(7, 'SYNC-IN MOVED'); }
  const changed = nul(gitOkRaw(o.trunk, ['diff', '--name-only', '-z', expectTip, y], 'diff --name-only'));
  const dirty = dirtyPaths(o.trunk);
  // Lower-cased so a case-only rename on a case-insensitive disk (macOS, Windows) is not mistaken for an ignored file.
  const tracked = new Set(nul(gitOkRaw(o.trunk, ['ls-tree', '-r', '--name-only', '-z', expectTip], 'ls-tree')).map((p) => p.toLowerCase()));
  const overlap = changed.filter((p) => dirty.has(p) || (!tracked.has(p.toLowerCase()) && onDisk(o.trunk, p)));
  if (overlap.length > 0) { drop(); throw new Exit(5, `SYNC-IN REFUSED-OVERLAP files=${overlap.length}`); }
  const ff = runGit(o.trunk, ['merge', '--ff-only', y]);
  if (ff.code !== 0) {
    drop();
    // The tip moved or the tree changed under us between the checks and the merge.
    if (currentTip(o.trunk, o.branch) !== expectTip) throw new Exit(7, 'SYNC-IN MOVED');
    throw new Exit(1, null, `sync-in: ff-only merge failed: ${ff.stderr.trim()}`);
  }
  if (wt) removeWorktree(o.trunk, wt);
}

function requireBranchCheckedOut(o) {
  const head = runGit(o.trunk, ['symbolic-ref', '-q', 'HEAD']).stdout.trim();
  if (head !== `refs/heads/${o.branch}`) {
    throw new Exit(2, null, `sync-in: trunk HEAD is ${head || 'detached'}, expected refs/heads/${o.branch}`);
  }
}

function writeConflict(wt, files, first, last, tip) {
  writeFileSync(join(wt, CONFLICT_FILE), `${JSON.stringify({ v: 1, files, stretch: { first, last }, tip })}\n`);
}

/** Step 4: merge `last` into the trunk tip `tip` in a scratch worktree, then fast-forward the trunk (apply).
 *  Returns the new tip. A conflict leaves the worktree and its conflict file (exit 3) for --continue / --abort. */
function mergeStretch(o, scratchRoot, tip, first, last, msg) {
  mkdirSync(scratchRoot, { recursive: true });
  const stamp = `${new Date().toISOString().replace(/[-:.]/g, '').slice(0, 15)}-${process.pid}-${first.slice(0, 7)}`;
  const wt = join(scratchRoot, `sync-${stamp}`);
  gitOk(o.trunk, ['worktree', 'add', '--detach', '--quiet', wt, tip], 'worktree add');
  const m = runGit(wt, ['merge', '--no-ff', '--no-edit', '-m', msg, last]);
  if (m.code !== 0) {
    const files = nul(runGit(wt, ['diff', '--name-only', '-z', '--diff-filter=U']).stdout).sort();
    if (files.length === 0) {
      if (runGit(wt, ['rev-parse', '-q', '--verify', 'MERGE_HEAD']).code === 0) {
        // A clean merge whose commit a trunk hook refused (O24): keep the worktree with an empty conflict file,
        // so --continue (after the cause is fixed) or --abort can finish it.
        writeConflict(wt, [], first, last, tip);
        throw new Exit(1, null, `sync-in: the merge commit was refused in ${wt} (--continue or --abort it): ${(m.stderr || m.stdout).trim()}`);
      }
      removeWorktree(o.trunk, wt);
      throw new Exit(1, null, `sync-in: merge failed without conflicts: ${(m.stderr || m.stdout).trim()}`);
    }
    writeConflict(wt, files, first, last, tip);
    throw new Exit(3, `SYNC-IN CONFLICT worktree=${wt} files=${files.length}`);
  }
  const y = gitOk(wt, ['rev-parse', 'HEAD']);
  apply(o, wt, tip, y);
  return y;
}

function main(o) {
  if (o.abortWt) return doAbort(o);
  requireBranchCheckedOut(o);
  if (o.continueWt) return doContinue(o);
  const scratchRoot = resolve(o.scratch ?? defaultScratch());

  // Step 1 fetch. The records come first, so a failed private fetch leaves every ref as it was.
  const rf = runGit(o.trunk, ['fetch', '--quiet', o.privateRemote, 'refs/tags/outcome/*:refs/tags/outcome/*', 'refs/tags/approval/*:refs/tags/approval/*']);
  if (rf.code !== 0) {
    const why = (rf.stderr.trim().split('\n')[0] || 'private fetch failed').replace(/\s+/g, ' ');
    throw new Exit(6, `SYNC-IN NO-RECORDS private fetch failed: ${why}`);
  }
  const pf = runGit(o.trunk, ['fetch', '--quiet', o.publicRemote, `refs/heads/${o.publicBranch}:refs/remotes/${o.publicRemote}/${o.publicBranch}`]);
  if (pf.code !== 0) throw new Exit(1, null, `sync-in: public fetch failed: ${pf.stderr.trim()}`);
  const publicTip = gitOk(o.trunk, ['rev-parse', '--verify', `refs/remotes/${o.publicRemote}/${o.publicBranch}`], 'rev-parse public tip');
  const startTip = currentTip(o.trunk, o.branch);

  // Step 2 walk.
  const walk = gitOk(o.trunk, ['rev-list', '--first-parent', '--reverse', publicTip, '--not', startTip], 'rev-list').split('\n').filter(Boolean);
  if (walk.length === 0) {
    say(o.dryRun ? `SYNC-IN DRY tip=${startTip}` : `SYNC-IN UP-TO-DATE tip=${startTip}`);
    return 0;
  }
  const idx = ownIndex(o.trunk);
  const segs = [];
  for (const x of walk) {
    const rec = ownRecord(o.trunk, idx, x);
    if (rec) segs.push({ own: true, x, approval: rec.approval, k: rec.k });
    else if (segs.length > 0 && !segs[segs.length - 1].own) segs[segs.length - 1].commits.push(x);
    else segs.push({ own: false, commits: [x] });
  }
  if (o.dryRun) {
    for (const s of segs) {
      if (s.own) say(`SYNC-IN PLAN ${sha12(s.x)} own${isAncestor(o.trunk, s.k, startTip) ? '' : ` candidate=${sha12(s.k)}`}`);
      else for (const c of s.commits) say(`SYNC-IN PLAN ${sha12(c)} stretch`);
    }
    say(`SYNC-IN DRY tip=${startTip}`);
    return 0;
  }

  let recorded = 0; let merged = 0;
  let expected = startTip; // the walk's start, advanced only by this run's own record and merge steps
  for (const s of segs) {
    let tip = currentTip(o.trunk, o.branch);
    if (tip !== expected) throw new Exit(7, 'SYNC-IN MOVED');
    if (s.own) {
      if (!isAncestor(o.trunk, s.k, tip)) {
        // The candidate is not in this trunk yet: merge it for real before recording its publication.
        const y = mergeStretch(o, scratchRoot, tip, s.k, s.k, `sync-in: merge candidate ${sha12(s.k)} of publication ${sha12(s.x)}`);
        expected = y; tip = y;
        say(`SYNC-IN MERGED ${sha12(s.k)}..${sha12(s.k)} commits=1 candidate-of=${sha12(s.x)}`);
        merged++;
      }
      // Step 3: record without touching files.
      const tree = gitOk(o.trunk, ['rev-parse', `${tip}^{tree}`]);
      const n = gitOk(o.trunk, ['commit-tree', tree, '-p', tip, '-p', s.x, '-m', `sync-in: record publication ${sha12(s.x)} as merged`], 'commit-tree');
      const u = runGit(o.trunk, ['update-ref', `refs/heads/${o.branch}`, n, tip]);
      if (u.code !== 0) throw new Exit(7, 'SYNC-IN MOVED');
      expected = n;
      say(`SYNC-IN RECORDED ${sha12(s.x)} approval=${s.approval}`);
      recorded++;
      continue;
    }
    // Step 4: stretch in a scratch worktree.
    const first = s.commits[0]; const last = s.commits[s.commits.length - 1];
    // Between machines (--peer: the branch is another machine's, from the private repo), a trunk the other branch already contains
    // fast-forwards: a --no-ff merge there would add an empty merge commit that the other machine then merges
    // back, and the two would never settle. Public branches keep their merge commit (build-spec 2.6).
    const peer = o.peer === true;
    let y;
    if (peer && isAncestor(o.trunk, tip, last)) { apply(o, null, tip, last); y = last; }
    else y = mergeStretch(o, scratchRoot, tip, first, last, `sync-in: merge ${o.publicRemote}/${o.publicBranch} ${sha12(first)}..${sha12(last)}`);
    expected = y;
    say(`SYNC-IN MERGED ${sha12(first)}..${sha12(last)} commits=${s.commits.length}`);
    merged++;
  }
  say(`SYNC-IN DONE tip=${currentTip(o.trunk, o.branch)} recorded=${recorded} merged=${merged}`);
  return 0;
}

function readConflict(wt) {
  const p = join(wt, CONFLICT_FILE);
  if (!existsSync(p)) throw new Exit(2, null, `sync-in: ${p} not found (not a sync-in conflict worktree)`);
  const rec = JSON.parse(readFileSync(p, 'utf8'));
  if (rec?.v !== 1 || !Array.isArray(rec.files) || !rec.stretch || !rec.tip) throw new Exit(2, null, `sync-in: malformed ${p}`);
  return rec;
}

const MARKER = /^(<<<<<<< |=======$|>>>>>>> )/m;

function doContinue(o) {
  const wt = resolve(o.continueWt);
  const rec = readConflict(wt);
  const bad = rec.files.filter((f) => !existsSync(join(wt, f)) ? false : MARKER.test(readFileSync(join(wt, f), 'utf8')));
  if (bad.length > 0) throw new Exit(3, `SYNC-IN CONFLICT worktree=${wt} files=${bad.length}`);
  if (runGit(wt, ['rev-parse', '-q', '--verify', 'MERGE_HEAD']).code === 0) {
    if (rec.files.length > 0) gitOk(wt, ['add', '--', ...rec.files], 'add');
    const left = nul(runGit(wt, ['diff', '--name-only', '-z', '--diff-filter=U']).stdout);
    if (left.length > 0) throw new Exit(3, `SYNC-IN CONFLICT worktree=${wt} files=${left.length}`);
    const msg = `sync-in: merge public ${sha12(rec.stretch.first)}..${sha12(rec.stretch.last)}`;
    // The trunk's hooks run (O24); a refusal is a git failure (exit 1) and the worktree stays.
    gitOk(wt, ['commit', '-q', '-m', msg], 'commit');
  } else {
    // An earlier --continue already made the merge commit and was refused at apply (MOVED or overlap):
    // re-use that commit, but only when it is exactly the stretch merge on the recorded tip.
    const p1 = runGit(wt, ['rev-parse', '-q', '--verify', 'HEAD^1']).stdout.trim();
    const p2 = runGit(wt, ['rev-parse', '-q', '--verify', 'HEAD^2']).stdout.trim();
    if (p1 !== rec.tip || p2 !== rec.stretch.last) {
      throw new Exit(1, null, `sync-in: ${wt} has no merge in progress and HEAD is not the stretch merge on ${rec.tip}`);
    }
  }
  const y = gitOk(wt, ['rev-parse', 'HEAD']);
  const count = gitOk(wt, ['rev-list', '--first-parent', '--count', `${rec.stretch.last}`, '--not', rec.tip], 'rev-list').trim();
  apply(o, wt, rec.tip, y, true);
  say(`SYNC-IN MERGED ${sha12(rec.stretch.first)}..${sha12(rec.stretch.last)} commits=${count}`);
  say(`SYNC-IN DONE tip=${currentTip(o.trunk, o.branch)} recorded=0 merged=1`);
  return 0;
}

function doAbort(o) {
  const wt = resolve(o.abortWt);
  // Only a sync-in conflict worktree may be aborted: never the trunk, never another worktree.
  if (wt === o.trunk || resolve(gitOk(o.trunk, ['rev-parse', '--show-toplevel'])) === wt) {
    throw new Exit(2, null, `sync-in: ${wt} is the trunk, not a sync-in conflict worktree`);
  }
  readConflict(wt);
  runGit(wt, ['merge', '--abort']);
  removeWorktree(o.trunk, wt);
  if (existsSync(wt)) throw new Exit(1, null, `sync-in: could not remove ${wt}`);
  return 0;
}

try {
  process.exitCode = main(parseArgs(process.argv.slice(2)));
} catch (e) {
  if (e instanceof Exit) {
    if (e.line) say(e.line);
    if (e.err) process.stderr.write(`${e.err}\n`);
    process.exitCode = e.code;
  } else {
    process.stderr.write(`sync-in: ${e?.stack ?? e}\n`);
    process.exitCode = 1;
  }
}
