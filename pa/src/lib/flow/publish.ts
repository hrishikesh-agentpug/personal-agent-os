/** `pa flow publish`, `publish --pending` and `recover` (build-spec 2.3, 2.5.1): one approval becomes one
 *  public commit on the merge branch, pushed from the publisher clone. Every refusal is a reason key; no
 *  private string, matched text or git stderr is ever printed, written to a tag or put in the ledger. */
import { spawn } from 'child_process';
import { existsSync, mkdirSync, rmSync, writeFileSync } from 'fs';
import { join } from 'path';
import { contentId } from './content-id.js';
import { acquireLock, releaseLock } from './lock.js';
import { closeIntent, openIntents, readLedger, writeIntent, type LedgerRow } from './ledger.js';
import { page } from './page.js';
import {
  approvalName, createTag, isoOf, outcomeName, parseApproval, parseApprovalName, parseOutcome, parseVerdict, readTagBody, sha256Hex,
  tagCommit, verdictName, writeOutcome, type Approval, type OutcomeResult,
} from './records.js';
import { flowNow, gitOut, isSha40, lsRemoteTip, runGit, scriptsDir, sha12, sleepMs, type FlowContext } from './run-git.js';

export interface PublishResult { line: string; code: number; kind: 'published' | 'queued' | 'refused' | 'failed' | 'superseded' }

export const LOCK_WAIT_SEC = 20 * 60;

export function publisherGitDir(ctx: FlowContext): string | null {
  const p = ctx.flow.publisher_clone;
  return p && existsSync(p) ? p : null;
}

/** Bring the private repo's branches and tags into the publisher clone. */
export function fetchPrivate(ctx: FlowContext, gd: string): boolean {
  const r = runGit(['fetch', '--quiet', '--no-tags', ctx.refs.private_remote, `+refs/heads/*:refs/remotes/${ctx.refs.private_remote}/*`, '+refs/tags/*:refs/tags/*'], { gitDir: gd });
  return r.code === 0;
}
/** Bring the public merge and release branches into the publisher clone. */
export function fetchPublic(ctx: FlowContext, gd: string): boolean {
  const { public_remote: pr, merge_branch: mb, release_branch: rb } = ctx.refs;
  const specs = [`+refs/heads/${mb}:refs/remotes/${pr}/${mb}`];
  if (rb !== mb) specs.push(`+refs/heads/${rb}:refs/remotes/${pr}/${rb}`);
  return runGit(['fetch', '--quiet', '--no-tags', pr, ...specs], { gitDir: gd }).code === 0;
}

const isAncestor = (gd: string, a: string, b: string): boolean => runGit(['merge-base', '--is-ancestor', a, b], { gitDir: gd }).code === 0;
const revList = (gd: string, args: string[]): string[] => runGit(['rev-list', ...args], { gitDir: gd }).stdout.split('\n').filter(Boolean);

// ------------------------------------------------------------------------------ outcomes ----
function outcomeExists(gd: string, name: string): boolean {
  return runGit(['rev-parse', '-q', '--verify', `refs/tags/${name}`], { gitDir: gd }).code === 0;
}

/** Create and push `outcome/<machine>/<stamp>` on `target`. False when it already exists or cannot be pushed. */
function writeOutcomeTag(ctx: FlowContext, gd: string, approval: string, target: string, o: { result: OutcomeResult; published: string; before: string; after: string; reason: string; now: Date }): boolean {
  let p;
  try { p = parseApprovalName(approval); } catch { return false; }
  const name = outcomeName(p.machine, p.stamp);
  if (outcomeExists(gd, name)) return false;
  try {
    createTag({ gitDir: gd }, name, target, writeOutcome({ approval, result: o.result, published: o.published, mergeBefore: o.before, mergeAfter: o.after, reason: o.reason, at: isoOf(o.now) }), join(ctx.paHome, 'flow', 'tmp'));
  } catch { return false; }
  const push = runGit(['push', '--quiet', ctx.refs.private_remote, `refs/tags/${name}:refs/tags/${name}`], { gitDir: gd });
  if (push.code !== 0) return false;
  return true;
}

// ------------------------------------------------------------------------------- recover ----
export interface RecoverResult { done: number; void: number; unexplained: number; unreachable: number; busy?: { holder: string; pid: number } }

/** 2.3 recovery. Runs under the public-write lock (holder `holder`): an open intent whose server tip is
 *  `new` becomes done, `old` becomes void, any other tip is unexplained (paged). */
export async function recoverLedger(ctx: FlowContext, holder: string = `recover:${process.pid}`): Promise<RecoverResult> {
  const out: RecoverResult = { done: 0, void: 0, unexplained: 0, unreachable: 0 };
  const rows = readLedger(ctx.paHome);
  const open = openIntents(rows);
  if (open.length === 0) return out;
  const gd = publisherGitDir(ctx);
  if (!gd) { out.unreachable = open.length; return out; }
  const lock = await acquireLock(ctx.paHome, holder, process.pid, 0);
  if (!lock.ok) { out.busy = { holder: lock.holder, pid: lock.pid }; return out; }
  try {
    const now = flowNow();
    // Re-read under the lock: another process may have closed an intent meanwhile.
    for (const row of openIntents(readLedger(ctx.paHome))) {
      let tip: string | null;
      try { tip = lsRemoteTip({ gitDir: gd }, ctx.refs.public_remote, row.ref); } catch { out.unreachable++; continue; }
      if (tip === row.new) {
        closeIntent(ctx.paHome, now, row, 'done');
        out.done++;
        if (row.kind !== 'promote') ensurePublishedOutcome(ctx, gd, row, now);
      } else if (tip === row.old) {
        closeIntent(ctx.paHome, now, row, 'void');
        out.void++;
      } else {
        out.unexplained++;
        page({
          subject: `Public branch moved outside the flow: ${row.ref}`,
          dedupKey: `flow:unexplained:${sha12(tip ?? row.new)}`,
          body: `check: recover\nnight: ${isoOf(now).slice(0, 10)}\nreason: unexplained-intent\nref: ${row.ref}\nledger id: ${row.id}\nlog: ${join(ctx.paHome, 'flow', 'ledger.jsonl')}\n`,
        });
      }
    }
  } finally {
    if (!lock.reentrant) releaseLock(ctx.paHome, holder);
  }
  return out;
}

/** After a recovered `done`, the outcome tag the crashed publish never wrote (best effort). */
function ensurePublishedOutcome(ctx: FlowContext, gd: string, row: LedgerRow, now: Date): void {
  try {
    fetchPrivate(ctx, gd);
    writeOutcomeTag(ctx, gd, row.approval, row.new, { result: 'published', published: row.new, before: row.old, after: row.new, reason: 'none', now });
  } catch { /* the next recover or a manual outcome covers it */ }
}

/** After a push that reported failure, the server tip settles the intent (the push may have landed although
 *  git reported an error): tip == new, or new an ancestor of the tip, is `done`; any other readable tip is
 *  `void`; an unreadable tip leaves the intent open for `recover`. */
export function settleFailedPush(ctx: FlowContext, gd: string, intent: LedgerRow): { state: 'done' | 'void' | 'open'; tip: string | null } {
  let tip: string | null;
  try { tip = lsRemoteTip({ gitDir: gd }, ctx.refs.public_remote, intent.ref); } catch { return { state: 'open', tip: null }; }
  let landed = tip === intent.new;
  if (!landed && tip !== null && tip !== intent.old) {
    const f = runGit(['fetch', '--quiet', '--no-tags', ctx.refs.public_remote, intent.ref], { gitDir: gd });
    if (f.code !== 0) return { state: 'open', tip };
    landed = isAncestor(gd, intent.new, tip);
  }
  closeIntent(ctx.paHome, flowNow(), intent, landed ? 'done' : 'void');
  return { state: landed ? 'done' : 'void', tip };
}

// -------------------------------------------------------------------------------- verdicts ----
type VerdictEval = { state: 'ok'; tags: string[] } | { state: 'privacy' } | { state: 'tree-mismatch' } | { state: 'missing'; missing: string[]; tags: string[] } | { state: 'no-machines' };

export function evaluateVerdicts(ctx: FlowContext, gd: string, a: { name: string; machine: string; stamp: string; candidate: string; messageSha256: string }, cid: string): VerdictEval {
  let dirty = false; let mismatch = false;
  const missing: string[] = [];
  const tags: string[] = [];
  const machines = ctx.flow.machines ?? [];
  if (machines.length === 0) return { state: 'no-machines' }; // no required verdict set: never publish
  for (const m of machines) {
    const tag = verdictName(m, a.machine, a.stamp);
    const body = readTagBody({ gitDir: gd }, tag);
    if (body === null) { missing.push(m); continue; }
    tags.push(tag);
    let v;
    try { v = parseVerdict(body); } catch { mismatch = true; continue; }
    if (v.scanner !== m || v.approval !== a.name || v.candidate !== a.candidate || v.contentId !== cid || v.messageSha256 !== a.messageSha256) { mismatch = true; continue; }
    if (v.result === 'DIRTY') dirty = true;
    else if (v.result !== 'CLEAN') mismatch = true;
  }
  if (dirty) return { state: 'privacy' };
  if (mismatch) return { state: 'tree-mismatch' };
  if (missing.length > 0) return { state: 'missing', missing, tags };
  return { state: 'ok', tags };
}

/** Run scan_verdict.py for the local machine on the publisher clone, recording the tag in the private repo.
 *  Output is discarded (it holds locations only, but the flow prints none). Resolves with the exit code. */
function runOwnScan(ctx: FlowContext, gd: string, approval: string): Promise<number> {
  const script = join(scriptsDir(), 'scan_verdict.py');
  const args = [script, '--repo', gd, '--approval', approval, '--scanner', ctx.refs.machine, '--record-tag', ctx.refs.private_remote,
    '--engine', ctx.flow.scan.engine, '--jobs', String(ctx.flow.scan.jobs)];
  if (ctx.flow.scan.engine_cmd) args.push('--engine-cmd', ctx.flow.scan.engine_cmd);
  return new Promise((resolve) => {
    const c = spawn(ctx.flow.python_bin, args, { stdio: 'ignore', windowsHide: true, env: { ...process.env, PA_HOME: ctx.paHome } });
    c.on('error', () => resolve(3));
    c.on('close', (code) => resolve(code ?? 137));
  });
}

// ---------------------------------------------------------------------------------- publish ----
export interface PublishOpts { waitMin?: number; lockHolder?: string }

interface Parsed { name: string; machine: string; stamp: string; a: Approval; target: string }

function refuse(ctx: FlowContext, gd: string | null, approval: string, reason: string, o: { target?: string | null; tip?: string; now: Date; result?: OutcomeResult }): PublishResult {
  const code = reason === 'privacy' ? 6 : reason === 'stale-base' ? 4 : 7;
  if (gd && o.target) {
    const tip = o.tip ?? o.target;
    try { writeOutcomeTag(ctx, gd, approval, o.target, { result: o.result ?? 'refused', published: 'none', before: tip, after: tip, reason, now: o.now }); } catch { /* the refusal stands without it */ }
  }
  return { line: `FLOW PUBLISH REFUSED approval=${approval} reason=${reason}`, code, kind: 'refused' };
}

/** Shape checks of 2.5.1 step 2. Returns a reason key, or null when the shape is fine. */
function shapeCheck(ctx: FlowContext, gd: string, p: Parsed, tip: string): string | null {
  const { refs } = ctx;
  const cand = p.a.candidate;
  if (!isAncestor(gd, tip, cand)) return 'stale-base';
  const isFix = p.machine === 'fix';
  const branchRefs = isFix
    ? runGit(['for-each-ref', '--format=%(refname)', `refs/remotes/${refs.private_remote}/fix/`], { gitDir: gd }).stdout.split('\n').filter(Boolean)
    : [`refs/remotes/${refs.private_remote}/${p.machine}`];
  if (!branchRefs.some((r) => runGit(['rev-parse', '-q', '--verify', r], { gitDir: gd }).code === 0 && isAncestor(gd, cand, r))) return 'not-on-branch';
  if (isFix) {
    const parents = gitOut(['rev-list', '--parents', '-n', '1', cand], { gitDir: gd }).split(' ').slice(1);
    if (parents.length !== 1 || parents[0] !== tip) return 'foreign-commits';
  }
  const mine = new Set(revList(gd, [cand, '--not', tip]));
  for (const m of ctx.flow.machines ?? []) {
    if (m === p.machine) continue;
    const ref = `refs/remotes/${refs.private_remote}/${m}`;
    if (runGit(['rev-parse', '-q', '--verify', ref], { gitDir: gd }).code !== 0) continue;
    for (const c of revList(gd, [ref, '--not', tip])) if (mine.has(c)) return 'foreign-commits';
  }
  return null;
}

function parseApprovalTag(gd: string, name: string): Parsed | null {
  let n;
  try { n = parseApprovalName(name); } catch { return null; }
  const body = readTagBody({ gitDir: gd }, name);
  if (body === null) return null;
  let a: Approval;
  try { a = parseApproval(body); } catch { return null; }
  if (a.machine !== n.machine) return null;
  if (sha256Hex(Buffer.from(a.message, 'utf8')) !== a.messageSha256) return null;
  const target = tagCommit({ gitDir: gd }, name);
  if (target === null || target !== a.candidate) return null;
  return { name, machine: n.machine, stamp: n.stamp, a, target };
}

function crashAfter(point: 'push' | 'ledger'): void {
  if (process.env.PA_FLOW_CRASH_AFTER === point) process.exit(137);
}

export async function publishOne(ctx: FlowContext, approval: string, o: PublishOpts = {}): Promise<PublishResult> {
  const { refs, flow } = ctx;
  const gd = publisherGitDir(ctx);
  const fail = (why: string): PublishResult => ({ line: `FLOW PUBLISH FAILED approval=${approval} reason=${why}`, code: 1, kind: 'failed' });
  if (!gd) return fail('no-publisher-clone');
  const holder = o.lockHolder ?? `publish:${approval}`;
  const startMs = Date.now();
  const deadline = startMs + Math.max(0, o.waitMin ?? 0) * 60_000;
  const now = flowNow();

  // 1. recover first, then fetch
  await recoverLedger(ctx, holder);
  if (!fetchPrivate(ctx, gd)) return fail('cannot-fetch-private');
  const p = parseApprovalTag(gd, approval);
  if (!p) {
    const tc = (() => { try { parseApprovalName(approval); return tagCommit({ gitDir: gd }, approval); } catch { return null; } })();
    let tip: string | undefined;
    try { tip = lsRemoteTip({ gitDir: gd }, refs.public_remote, `refs/heads/${refs.merge_branch}`) ?? undefined; } catch { tip = undefined; }
    return refuse(ctx, gd, approval, 'bad-approval', { target: tc && tip ? tc : null, tip, now });
  }

  const cid = contentId({ gitDir: gd }, p.a.candidate);
  let tip = '';
  for (;;) {
    // 2. shape check against the current public tip
    if (!fetchPublic(ctx, gd)) return fail('cannot-fetch-public');
    tip = gitOut(['rev-parse', `refs/remotes/${refs.public_remote}/${refs.merge_branch}`], { gitDir: gd });
    const bad = shapeCheck(ctx, gd, p, tip);
    if (bad) return refuse(ctx, gd, approval, bad, { target: p.target, tip, now });
    // 3. verdicts (the local machine's own is produced when absent)
    const local = refs.machine;
    if ((flow.machines ?? []).includes(local) && readTagBody({ gitDir: gd }, verdictName(local, p.machine, p.stamp)) === null) {
      await runOwnScan(ctx, gd, approval);
      fetchPrivate(ctx, gd);
    }
    const ev = evaluateVerdicts(ctx, gd, { name: approval, machine: p.machine, stamp: p.stamp, candidate: p.a.candidate, messageSha256: p.a.messageSha256 }, cid);
    if (ev.state === 'privacy') return refuse(ctx, gd, approval, 'privacy', { target: p.target, tip, now });
    if (ev.state === 'tree-mismatch') return refuse(ctx, gd, approval, 'tree-mismatch', { target: p.target, tip, now });
    if (ev.state === 'no-machines') return fail('machines-unknown');
    if (ev.state === 'ok') break;
    if (Date.now() >= deadline) return { line: `FLOW PUBLISH QUEUED approval=${approval} missing=${ev.missing.join(',')}`, code: 10, kind: 'queued' };
    await sleepMs(Math.min(60_000, Math.max(100, deadline - Date.now())));
    fetchPrivate(ctx, gd);
  }

  // 4. lock
  const lock = await acquireLock(ctx.paHome, holder, process.pid, LOCK_WAIT_SEC);
  if (!lock.ok) return { line: `FLOW PUBLISH QUEUED approval=${approval} missing=lock`, code: 10, kind: 'queued' };
  try {
    // The tip may have moved while waiting: check the shape again under the lock.
    if (!fetchPublic(ctx, gd)) return fail('cannot-fetch-public');
    tip = gitOut(['rev-parse', `refs/remotes/${refs.public_remote}/${refs.merge_branch}`], { gitDir: gd });
    const bad = shapeCheck(ctx, gd, p, tip);
    if (bad) return refuse(ctx, gd, approval, bad, { target: p.target, tip, now });
    const ev = evaluateVerdicts(ctx, gd, { name: approval, machine: p.machine, stamp: p.stamp, candidate: p.a.candidate, messageSha256: p.a.messageSha256 }, cid);
    if (ev.state !== 'ok') return fail('verdicts-changed');

    // 5. ledger intent, then one commit, then one plain push
    const ident = flow.public_identity;
    let sha = p.a.candidate;
    const isFix = p.machine === 'fix';
    if (!isFix) {
      if (!ident) return fail('no-public-identity');
      const dir = join(ctx.paHome, 'flow', 'tmp');
      mkdirSync(dir, { recursive: true });
      const mf = join(dir, `msg-${process.pid}-${Date.now()}.txt`);
      writeFileSync(mf, p.a.message);
      try {
        const when = isoOf(flowNow());
        sha = gitOut(['commit-tree', `${p.a.candidate}^{tree}`, '-p', tip, '-F', mf], {
          gitDir: gd,
          env: { GIT_AUTHOR_NAME: ident.name, GIT_AUTHOR_EMAIL: ident.email, GIT_COMMITTER_NAME: ident.name, GIT_COMMITTER_EMAIL: ident.email, GIT_AUTHOR_DATE: when, GIT_COMMITTER_DATE: when },
        });
      } finally { try { rmSync(mf, { force: true }); } catch { /* gone */ } }
    }
    if (!isSha40(sha)) return fail('commit-failed');
    const ref = `refs/heads/${refs.merge_branch}`;
    const intent = writeIntent(ctx.paHome, flowNow(), { kind: isFix ? 'fix' : 'publish', ref, old: tip, new: sha, approval, verdicts: ev.tags });
    crashAfter('ledger');
    const push = runGit(['push', '--quiet', refs.public_remote, `${sha}:${ref}`], { gitDir: gd, env: { PA_HOME: ctx.paHome } });
    if (push.code !== 0) {
      // The server tip settles the intent: a push can land although git reports a failure.
      const s = settleFailedPush(ctx, gd, intent);
      if (s.state === 'open') return fail('push-failed'); // the intent stays open for recover
      if (s.state === 'void') {
        if (s.tip !== null && s.tip !== tip) return refuse(ctx, gd, approval, 'stale-base', { target: p.target, tip: s.tip, now });
        return fail('push-failed');
      }
      // done: the commit is on the public branch; fall through to the outcome
    } else {
      crashAfter('push');
      // 6. read back, ledger done, outcome tag
      let back: string | null = null;
      try { back = lsRemoteTip({ gitDir: gd }, refs.public_remote, ref); } catch { back = null; }
      if (back !== sha) return fail('read-back-mismatch'); // the intent stays open for recover
      closeIntent(ctx.paHome, flowNow(), intent, 'done');
    }
    const wrote = writeOutcomeTag(ctx, gd, approval, sha, { result: 'published', published: sha, before: tip, after: sha, reason: 'none', now: flowNow() });
    if (!wrote) process.stderr.write('publish: outcome tag not written; run `pa flow recover`\n');
    return { line: `FLOW PUBLISH PUBLISHED approval=${approval} merge=${sha12(tip)}..${sha12(sha)} commit=${sha}`, code: 0, kind: 'published' };
  } finally {
    if (!lock.reentrant) releaseLock(ctx.paHome, holder);
  }
}

// ---------------------------------------------------------------------------------- pending ----
export async function publishPending(ctx: FlowContext, o: { waitMin?: number } = {}): Promise<{ lines: string[]; code: number }> {
  const gd = publisherGitDir(ctx);
  if (!gd) return { lines: ['FLOW PUBLISH FAILED approval=none reason=no-publisher-clone'], code: 1 };
  if (!fetchPrivate(ctx, gd)) return { lines: ['FLOW PUBLISH FAILED approval=none reason=cannot-fetch-private'], code: 1 };
  const names = (prefix: string): string[] => runGit(['for-each-ref', '--format=%(refname:strip=2)', `refs/tags/${prefix}`], { gitDir: gd }).stdout.split('\n').filter(Boolean);
  const outcomes = new Set(names('outcome/'));
  const published = new Set<string>();
  for (const n of outcomes) {
    const b = readTagBody({ gitDir: gd }, n);
    try { if (b && parseOutcome(b).result === 'published') published.add(parseOutcome(b).approval); } catch { /* ignore */ }
  }
  const stampOfName = (n: string): string => n.split('/')[2] ?? '';
  const all = names('approval/').sort((a, b) => (stampOfName(a) + a).localeCompare(stampOfName(b) + b));
  const hasOutcome = (n: string): boolean => { try { const q = parseApprovalName(n); return outcomes.has(outcomeName(q.machine, q.stamp)); } catch { return false; } };
  const pending = all.filter((n) => !hasOutcome(n));
  const lines: string[] = [];
  let done = 0; let queued = 0; let refused = 0;
  const superseded = new Set<string>();
  let tip = '';
  try { tip = lsRemoteTip({ gitDir: gd }, ctx.refs.public_remote, `refs/heads/${ctx.refs.merge_branch}`) ?? ''; } catch { tip = ''; }
  for (const older of pending) {
    const po = parseApprovalTag(gd, older);
    if (!po) continue;
    for (const newer of all) {
      if (newer === older || stampOfName(newer) <= stampOfName(older)) continue;
      const pn = parseApprovalTag(gd, newer);
      if (!pn || pn.machine !== po.machine) continue;
      if (hasOutcome(newer) && !published.has(newer)) continue;
      if (pn.a.candidate !== po.a.candidate && isAncestor(gd, po.a.candidate, pn.a.candidate)) {
        if (isSha40(tip) && writeOutcomeTag(ctx, gd, older, po.target, { result: 'superseded', published: 'none', before: tip, after: tip, reason: 'none', now: flowNow() })) {
          superseded.add(older);
          lines.push(`FLOW PUBLISH SUPERSEDED approval=${older} by=${newer}`);
        }
        break;
      }
    }
  }
  for (const n of pending) {
    if (superseded.has(n)) continue;
    const r = await publishOne(ctx, n, { waitMin: o.waitMin });
    lines.push(r.line);
    if (r.kind === 'published') done++; else if (r.kind === 'queued') queued++; else refused++;
  }
  lines.push(`FLOW PUBLISH PENDING done=${done} queued=${queued} refused=${refused}`);
  return { lines, code: 0 };
}

export { approvalName };
