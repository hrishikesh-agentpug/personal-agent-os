import './test-env-guard.js';
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { chmodSync, copyFileSync, mkdtempSync, mkdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import {
  RecordError, createTag, parseApproval, parseApprovalName, parseOutcome, parseStatus, parseVerdict, readTagBody, sha256Hex, stampOf,
  writeApproval, writeOutcome, writeStatus, writeVerdict, type Approval, type Outcome, type StatusRecord, type Verdict,
} from '../src/lib/flow/records.js';
import { appendLedger, openIntents, readLedger, writeIntent, closeIntent } from '../src/lib/flow/ledger.js';
import { acquireLock, LOCK_STALE_MS, lockPath, lockStatus, releaseLock } from '../src/lib/flow/lock.js';
import { isProtectedPath, testWeakening } from '../src/lib/flow/protected-paths.js';
import { evaluateVerdicts, settleFailedPush } from '../src/lib/flow/publish.js';
import { privacyCheck } from '../src/lib/flow/privacy.js';
import { contentId } from '../src/lib/flow/content-id.js';
import { scriptsDir, type FlowContext } from '../src/lib/flow/run-git.js';

const SHA_A = 'a'.repeat(40);
const SHA_B = 'b'.repeat(40);
const HEX = 'c'.repeat(64);

function tmp(): string {
  return realpathSync(mkdtempSync(join(tmpdir(), 'flow-records-')));
}

const approval: Approval = {
  machine: 'mac', candidate: SHA_A, baseMerge: SHA_B, task: 'vi-test', requestedAt: '2026-12-05T10:00:00Z',
  messageSha256: sha256Hex(Buffer.from('Subject line\n\nBody.\n')), message: 'Subject line\n\nBody.\n',
};
const verdict: Verdict = {
  scanner: 'windows', approval: 'approval/mac/20261205T100000Z', candidate: SHA_A, contentId: HEX, messageSha256: HEX,
  lists: { tripwires: HEX, identifiers: 'absent' },
  tools: { ci: 0, sep: 1, guard: 0, strict: 'VIOLATIONS', judged: '3/4', engine: 'zclaude' },
  result: 'DIRTY', finishedAt: '2026-12-05T10:05:00Z', locations: ['lib/x.txt:3-3', 'a/b.ts:10-12'],
};
const outcome: Outcome = {
  approval: 'approval/mac/20261205T100000Z', result: 'published', published: SHA_B, mergeBefore: SHA_A, mergeAfter: SHA_B, reason: 'none', at: '2026-12-05T10:06:00Z',
};
const status: StatusRecord = { v: 1, machine: 'mac', at: '2026-12-05T10:00:00Z', phase: 'release-running:gate', run: 'r1', heartbeatAt: '2026-12-05T10:01:00Z', night: '2026-12-05', result: null };

/** Every single-line removal of a header line (lines 1..n of `text`, not the first line) must be rejected. */
function assertEachMissingLineRejected(text: string, parse: (t: string) => unknown, headerLines: number): void {
  const lines = text.split('\n');
  for (let i = 0; i < headerLines; i++) {
    const cut = [...lines.slice(0, i), ...lines.slice(i + 1)].join('\n');
    assert.throws(() => parse(cut), RecordError, `removing line ${i} (${lines[i]}) must be rejected`);
  }
}

describe('flow records (2.2)', () => {
  it('approval: round trip, and every missing header line is rejected', () => {
    const text = writeApproval(approval);
    assert.deepEqual(parseApproval(text), approval);
    assertEachMissingLineRejected(text, parseApproval, 8); // header, six fields, ---
    assert.throws(() => parseApproval(text.replace(`candidate: ${SHA_A}`, 'candidate: nothex')), RecordError);
    assert.throws(() => parseApproval(text.replace('machine: mac\ncandidate', 'candidate')), RecordError);
  });

  it('approval: the message after --- is kept byte for byte, including a later --- line', () => {
    const msg = 'Subject\n\n---\nnot a header\n';
    const a = { ...approval, message: msg, messageSha256: sha256Hex(Buffer.from(msg)) };
    assert.equal(parseApproval(writeApproval(a)).message, msg);
  });

  it('verdict: round trip (with and without locations) and every missing line is rejected', () => {
    const text = writeVerdict(verdict);
    assert.deepEqual(parseVerdict(text), verdict);
    const clean = { ...verdict, result: 'CLEAN' as const, locations: [] as string[] };
    assert.deepEqual(parseVerdict(writeVerdict(clean)), clean);
    assertEachMissingLineRejected(text, parseVerdict, 11);
    assert.throws(() => parseVerdict(text.replace('result: DIRTY', 'result: MAYBE')), RecordError);
  });

  it('verdict: parses the exact text scan_verdict.py records', () => {
    // Lines as built by record_tag() in pa/scripts/scan_verdict.py.
    const py = [
      'pa-flow-verdict v1', 'scanner: mac', 'approval: approval/mac/20261205T100000Z', `candidate: ${SHA_A}`, `content-id: ${HEX}`,
      `message-sha256: ${HEX}`, `lists: tripwires=${HEX} identifiers=absent`, 'tools: ci=0 sep=0 guard=0 strict=SKIPPED judged=0/0 engine=none',
      'result: CLEAN', 'finished-at: 2026-12-05T10:00:00Z', 'locations: none', '',
    ].join('\n');
    assert.equal(parseVerdict(py).result, 'CLEAN');
  });

  it('outcome: round trip and every missing line is rejected', () => {
    const text = writeOutcome(outcome);
    assert.deepEqual(parseOutcome(text), outcome);
    const refused = { ...outcome, result: 'refused' as const, published: 'none', reason: 'privacy' };
    assert.deepEqual(parseOutcome(writeOutcome(refused)), refused);
    assertEachMissingLineRejected(text, parseOutcome, 8);
  });

  it('status: round trip and a missing key is rejected', () => {
    assert.deepEqual(parseStatus(writeStatus(status)), status);
    const o = JSON.parse(writeStatus(status)) as Record<string, unknown>;
    for (const k of Object.keys(o)) {
      const c = { ...o }; delete c[k];
      assert.throws(() => parseStatus(JSON.stringify(c)), RecordError, `missing ${k}`);
    }
    assert.throws(() => parseStatus(writeStatus({ ...status, phase: 'bogus' })), RecordError);
  });

  it('names: stamps and approval names', () => {
    assert.equal(stampOf(new Date('2026-12-05T10:00:00.000Z')), '20261205T100000Z');
    assert.deepEqual(parseApprovalName('approval/fix/20261205T100000Z'), { machine: 'fix', stamp: '20261205T100000Z' });
    assert.throws(() => parseApprovalName('approval/mac/2026'), RecordError);
  });

  it('a record written through a real annotated tag comes back verbatim', () => {
    const dir = tmp();
    try {
      const r = (args: string[]): string => {
        const o = spawnSync('git', args, { cwd: dir, encoding: 'utf8', env: { ...process.env, GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_NOSYSTEM: '1', GIT_AUTHOR_NAME: 't', GIT_AUTHOR_EMAIL: 't@x.invalid', GIT_COMMITTER_NAME: 't', GIT_COMMITTER_EMAIL: 't@x.invalid' } });
        assert.equal(o.status, 0, o.stderr);
        return o.stdout.trim();
      };
      r(['init', '-q']);
      writeFileSync(join(dir, 'f'), 'x');
      r(['add', 'f']);
      r(['commit', '-q', '-m', 'c']);
      const head = r(['rev-parse', 'HEAD']);
      const body = writeApproval({ ...approval, candidate: head, message: 'Subject\n\nBody with trailing blank lines\n\n' });
      createTag({ cwd: dir }, 'approval/mac/20261205T100000Z', head, body, join(dir, '.git', 'tmp'));
      assert.equal(readTagBody({ cwd: dir }, 'approval/mac/20261205T100000Z'), body);
      assert.equal(readTagBody({ cwd: dir }, 'approval/mac/20990101T000000Z'), null);
    } finally { rmSync(dir, { recursive: true, force: true }); }
  });
});

describe('flow ledger and lock (2.3)', () => {
  it('ledger: an intent stays open until a done or void row with its id', () => {
    const home = tmp();
    try {
      const now = new Date('2026-12-05T10:00:00Z');
      const a = writeIntent(home, now, { kind: 'publish', ref: 'refs/heads/merge', old: SHA_A, new: SHA_B, approval: 'approval/mac/20261205T100000Z', verdicts: [] });
      const b = writeIntent(home, now, { kind: 'promote', ref: 'refs/heads/main', old: SHA_A, new: SHA_B, approval: 'none', verdicts: [] });
      assert.deepEqual(openIntents(readLedger(home)).map((r) => r.id).sort(), [a.id, b.id].sort());
      closeIntent(home, now, a, 'done');
      assert.deepEqual(openIntents(readLedger(home)).map((r) => r.id), [b.id]);
      closeIntent(home, now, b, 'void');
      assert.equal(openIntents(readLedger(home)).length, 0);
      appendLedger(home, { ...a, id: 'x' }); // append-only: earlier rows stay
      assert.equal(readLedger(home).length, 5);
    } finally { rmSync(home, { recursive: true, force: true }); }
  });

  it('lock: exclusive, re-entrant for one holder, released only by its holder', async () => {
    const home = tmp();
    try {
      const first = await acquireLock(home, 'h1', process.pid, 0);
      assert.deepEqual(first, { ok: true, reentrant: false });
      assert.deepEqual(await acquireLock(home, 'h1', process.pid, 0), { ok: true, reentrant: true });
      const busy = await acquireLock(home, 'h2', process.pid, 0);
      assert.deepEqual(busy, { ok: false, holder: 'h1', pid: process.pid });
      assert.equal(releaseLock(home, 'h2'), 'not-held');
      assert.equal(lockStatus(home).held, true);
      assert.equal(releaseLock(home, 'h1'), 'released');
      assert.equal(lockStatus(home).held, false);
    } finally { rmSync(home, { recursive: true, force: true }); }
  });

  it('lock: stale when the pid is dead or the lock is over 8 hours old', async () => {
    const home = tmp();
    try {
      const dead = spawnSync(process.execPath, ['-e', 'process.stdout.write(String(process.pid))'], { encoding: 'utf8' });
      const deadPid = Number(dead.stdout);
      mkdirSync(join(home, 'flow'), { recursive: true });
      writeFileSync(lockPath(home), JSON.stringify({ holder: 'old', pid: deadPid, host: '', atMs: Date.now() }));
      assert.equal(lockStatus(home).held, false, 'dead pid reads as not held');
      assert.deepEqual(await acquireLock(home, 'new', process.pid, 0), { ok: true, reentrant: false });
      releaseLock(home, 'new');
      // a live pid but older than 8 h
      const longAgo = Date.now() - LOCK_STALE_MS - 60_000;
      writeFileSync(lockPath(home), JSON.stringify({ holder: 'old', pid: process.pid, host: '', atMs: longAgo }));
      assert.deepEqual(await acquireLock(home, 'new2', process.pid, 0), { ok: true, reentrant: false });
      releaseLock(home, 'new2');
      // a live pid, fresh: busy
      writeFileSync(lockPath(home), JSON.stringify({ holder: 'live', pid: process.pid, host: '', atMs: Date.now() }));
      assert.equal((await acquireLock(home, 'other', process.pid, 0)).ok, false);
    } finally { rmSync(home, { recursive: true, force: true }); }
  });
});

describe('flow protected paths (2.14)', () => {
  it('protects the listed globs and nothing else', () => {
    for (const p of [
      'pa/src/lib/auth/token.ts', 'pa/src/commands/auth.ts', 'projects/voice-inbox/src/auth-session.ts', 'x/y/credential_vault.py',
      'pa/scripts/hooks/tenant-read-guard.py', 'a/b/bus-fence.ts', 'a/tenant_notes.md', 'projects/voice-inbox/src/ledger.ts', 'a/migrations/001.sql',
      'a/db_schema.ts', 'pa/scripts/git-hooks/publisher-pre-push', 'pa/scripts/scan_verdict.py', 'pa/src/lib/flow/publish.ts', 'pa/src/commands/flow.ts',
      'pa/src/lib/maintenance/jobs/flow-watch.ts', '.github/workflows/ci.yml', 'projects/voice-inbox/package.json', 'pa/requirements-dev.txt',
    ]) assert.ok(isProtectedPath(p), p);
    for (const p of ['lib/sum.mjs', 'pa/src/lib/maintenance/jobs/other-job.ts', 'docs/readme.md', 'pa/src/commands/status.ts']) assert.ok(!isProtectedPath(p), p);
  });

  it('flags test weakening: delete, rename, fewer declarations, added skip, fewer assertions', () => {
    const base = "test('a', () => { assert.equal(1, 1); });\ntest('b', () => { assert.equal(2, 2); });\n";
    const why = (c: Parameters<typeof testWeakening>[0]): string[] => testWeakening(c).map((x) => x.why);
    assert.deepEqual(why([{ path: 'pa/tests/a.test.ts', status: 'D' }]), ['deleted-test']);
    assert.deepEqual(why([{ path: 'pa/tests/a.test.ts', status: 'R' }]), ['renamed-test']);
    assert.ok(why([{ path: 'pa/tests/a.test.ts', status: 'M', before: base, after: "test('a', () => { assert.equal(1, 1); });\n" }]).includes('declarations-down'));
    assert.ok(why([{ path: 'pa/tests/a.test.ts', status: 'M', before: base, after: `${base}test.skip('c', () => {});\n` }]).includes('skip-added'));
    assert.ok(why([{ path: 'pa/tests/a.test.ts', status: 'M', before: base, after: "test('a', () => {});\ntest('b', () => {});\n" }]).includes('assertions-down'));
    assert.deepEqual(why([{ path: 'pa/tests/a.test.ts', status: 'M', before: base, after: `${base}test('c', () => { assert.ok(true); });\n` }]), []);
    assert.deepEqual(why([{ path: 'lib/sum.mjs', status: 'D' }]), []);
  });
});

// ------------------------------------------------------------------------------------------------
// Verifier additions (WP-13a verify): the verdict requirement, the publisher hook, lock re-entrance,
// the ledger after a push that reported failure. Real git repos, no network.
const GENV: NodeJS.ProcessEnv = {
  ...process.env, GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_NOSYSTEM: '1',
  GIT_AUTHOR_NAME: 't', GIT_AUTHOR_EMAIL: 't@x.invalid', GIT_COMMITTER_NAME: 't', GIT_COMMITTER_EMAIL: 't@x.invalid',
};
function g(cwd: string, args: string[], input?: string, env: NodeJS.ProcessEnv = {}): string {
  const o = spawnSync('git', args, { cwd, encoding: 'utf8', input, env: { ...GENV, ...env } });
  assert.equal(o.status, 0, `git ${args.join(' ')}: ${o.stderr}`);
  return o.stdout.trim();
}
/** A commit in bare repo `gd` holding `files`, with `parent` when given. */
function commitIn(gd: string, files: Record<string, string>, parent?: string): string {
  const rows = Object.entries(files).map(([p, c]) => `100644 blob ${g(gd, ['hash-object', '-w', '--stdin'], c)}\t${p}`).join('\n');
  const tree = g(gd, ['mktree'], `${rows}\n`);
  return g(gd, ['commit-tree', tree, ...(parent ? ['-p', parent] : []), '-m', 'c']);
}
const STAMP = '20261205T100000Z';
const APPROVAL = `approval/mac/${STAMP}`;
const MSG_HASH = 'd'.repeat(64);
function verdictTag(gd: string, scanner: string, o: { candidate: string; cid: string; result?: 'CLEAN' | 'DIRTY'; msg?: string; at?: string; name?: string }): void {
  const body = writeVerdict({
    scanner, approval: APPROVAL, candidate: o.candidate, contentId: o.cid, messageSha256: o.msg ?? MSG_HASH,
    lists: { tripwires: 'absent', identifiers: 'absent' }, tools: { ci: 0, sep: 0, guard: 0, strict: 'CLEAN', judged: '1/1', engine: 'zclaude' },
    result: o.result ?? 'CLEAN', finishedAt: o.at ?? '2026-12-05T10:05:00Z', locations: [],
  });
  createTag({ gitDir: gd }, o.name ?? `verdict/${scanner}/mac/${STAMP}`, o.candidate, body, join(gd, 'tmp-tags'));
}
const ctxOf = (paHome: string, machines: string[] | undefined): FlowContext => ({
  trunk: paHome, paHome, degenerate: false,
  refs: { machine: 'mac', private_remote: 'private', machine_branch: 'mac', public_remote: 'public', merge_branch: 'merge', release_branch: 'main' },
  flow: { machines, scan: { engine: 'zclaude', jobs: 1 }, disk_floor_gb: 8, gh_bin: 'gh', python_bin: 'python3' },
} as FlowContext);

describe('flow verdict requirement (2.5.1 step 3)', () => {
  it('every machine CLEAN for the candidate content and the approval message; anything else does not publish', () => {
    const root = tmp();
    try {
      const gd = join(root, 'p.git');
      g(root, ['init', '-q', '--bare', gd]);
      const s0 = commitIn(gd, { 'a.txt': 'a\n' });
      const cand = commitIn(gd, { 'a.txt': 'b\n' }, s0);
      const cid = contentId({ gitDir: gd }, cand);
      const other = contentId({ gitDir: gd }, s0);
      const a = { name: APPROVAL, machine: 'mac', stamp: STAMP, candidate: cand, messageSha256: MSG_HASH };
      const ev = (machines: string[] | undefined) => evaluateVerdicts(ctxOf(root, machines), gd, a, cid).state;
      assert.equal(ev(['mac', 'windows']), 'missing');
      verdictTag(gd, 'mac', { candidate: cand, cid });
      assert.deepEqual(evaluateVerdicts(ctxOf(root, ['mac', 'windows']), gd, a, cid), { state: 'missing', missing: ['windows'], tags: [`verdict/mac/mac/${STAMP}`] });
      assert.equal(ev(['mac']), 'ok');
      assert.notEqual(ev([]), 'ok', 'an empty machine list must never publish');
      assert.notEqual(ev(undefined), 'ok', 'an absent machine list must never publish');
      // message hash differs from the approval's
      verdictTag(gd, 'windows', { candidate: cand, cid, msg: 'e'.repeat(64) });
      assert.equal(ev(['mac', 'windows']), 'tree-mismatch');
      g(gd, ['tag', '-d', `verdict/windows/mac/${STAMP}`]);
      // content id differs from the candidate's
      verdictTag(gd, 'windows', { candidate: cand, cid: other });
      assert.equal(ev(['mac', 'windows']), 'tree-mismatch');
      g(gd, ['tag', '-d', `verdict/windows/mac/${STAMP}`]);
      verdictTag(gd, 'windows', { candidate: cand, cid, result: 'DIRTY' });
      assert.equal(ev(['mac', 'windows']), 'privacy');
      g(gd, ['tag', '-d', `verdict/windows/mac/${STAMP}`]);
      verdictTag(gd, 'windows', { candidate: cand, cid });
      assert.equal(ev(['mac', 'windows']), 'ok');
    } finally { rmSync(root, { recursive: true, force: true }); }
  });
});

const HOOK_CFG = 'git_workflow:\n  refs:\n    merge_branch: merge\n    release_branch: main\n  flow:\n    machines: [mac, windows]\n';
function hookWorld(cfg = HOOK_CFG): { root: string; home: string; pub: string; pc: string; s0: string; push: (sha: string, ref: string) => { status: number | null; stderr: string }; tip: (ref: string) => string } {
  const root = tmp();
  const home = join(root, 'home');
  const pub = join(root, 'public.git');
  const pc = join(home, 'flow', 'publisher.git');
  mkdirSync(dirname(pc), { recursive: true });
  g(root, ['init', '-q', '--bare', pub]);
  g(root, ['init', '-q', '--bare', pc]);
  g(pc, ['remote', 'add', 'public', pub]);
  const s0 = commitIn(pc, { 'a.txt': 'a\n' });
  g(pc, ['push', '-q', 'public', `${s0}:refs/heads/merge`, `${s0}:refs/heads/main`]); // before the hook exists
  mkdirSync(join(pc, 'hooks'), { recursive: true });
  copyFileSync(join(scriptsDir(), 'git-hooks', 'publisher-pre-push'), join(pc, 'hooks', 'pre-push'));
  chmodSync(join(pc, 'hooks', 'pre-push'), 0o755);
  writeFileSync(join(home, 'config.yaml'), cfg);
  const push = (sha: string, ref: string) => {
    const o = spawnSync('git', ['--git-dir', pc, 'push', '-q', 'public', `${sha}:${ref}`], { cwd: root, encoding: 'utf8', env: { ...GENV, PA_HOME: home } });
    return { status: o.status, stderr: o.stderr };
  };
  const tip = (ref: string) => g(pub, ['rev-parse', ref]);
  return { root, home, pub, pc, s0, push, tip };
}
const intentFor = (home: string, ref: string, old: string, sha: string) =>
  writeIntent(home, new Date('2026-12-05T10:00:00Z'), { kind: ref.endsWith('/main') ? 'promote' : 'publish', ref, old, new: sha, approval: APPROVAL, verdicts: [] });

describe('publisher pre-push hook (WP-13a)', () => {
  it('merge: refuses without an open intent even with CLEAN verdicts, and for an intent on another sha', () => {
    const w = hookWorld();
    try {
      const p1 = commitIn(w.pc, { 'a.txt': 'b\n' }, w.s0);
      const cid = contentId({ gitDir: w.pc }, p1);
      verdictTag(w.pc, 'mac', { candidate: p1, cid });
      verdictTag(w.pc, 'windows', { candidate: p1, cid });
      let r = w.push(p1, 'refs/heads/merge');
      assert.notEqual(r.status, 0);
      assert.match(r.stderr, new RegExp(`PUBLISHER HOOK REFUSED refs/heads/merge ${p1.slice(0, 12)} no-open-ledger-intent`));
      const other = commitIn(w.pc, { 'a.txt': 'c\n' }, w.s0);
      intentFor(w.home, 'refs/heads/merge', w.s0, other);
      r = w.push(p1, 'refs/heads/merge');
      assert.match(r.stderr, /no-open-ledger-intent/);
      const closed = intentFor(w.home, 'refs/heads/merge', w.s0, p1);
      closeIntent(w.home, new Date(), closed, 'void');
      r = w.push(p1, 'refs/heads/merge');
      assert.match(r.stderr, /no-open-ledger-intent/, 'a voided intent is not open');
      assert.equal(w.tip('refs/heads/merge'), w.s0);
      intentFor(w.home, 'refs/heads/merge', w.s0, p1);
      r = w.push(p1, 'refs/heads/merge');
      assert.equal(r.status, 0, r.stderr);
      assert.equal(w.tip('refs/heads/merge'), p1);
    } finally { rmSync(w.root, { recursive: true, force: true }); }
  });

  it('merge: a stale DIRTY plus a newer CLEAN for different content refuses; a DIRTY tied with a CLEAN refuses', () => {
    const w = hookWorld();
    try {
      const p1 = commitIn(w.pc, { 'a.txt': 'b\n' }, w.s0);
      const p2 = commitIn(w.pc, { 'a.txt': 'z\n' }, w.s0);
      const cid = contentId({ gitDir: w.pc }, p1);
      intentFor(w.home, 'refs/heads/merge', w.s0, p1);
      verdictTag(w.pc, 'mac', { candidate: p1, cid });
      verdictTag(w.pc, 'windows', { candidate: p1, cid, result: 'DIRTY', at: '2026-12-05T10:05:00Z', name: 'verdict/windows/mac/20261205T100001Z' });
      verdictTag(w.pc, 'windows', { candidate: p2, cid: contentId({ gitDir: w.pc }, p2), at: '2026-12-05T11:00:00Z', name: 'verdict/windows/mac/20261205T100002Z' });
      let r = w.push(p1, 'refs/heads/merge');
      assert.match(r.stderr, new RegExp(`PUBLISHER HOOK REFUSED refs/heads/merge ${p1.slice(0, 12)} no-clean-verdict-from-windows`));
      // a CLEAN for the same content at the same finished-at as the DIRTY: doubt refuses (the CLEAN sorts first)
      verdictTag(w.pc, 'windows', { candidate: p1, cid, at: '2026-12-05T10:05:00Z', name: 'verdict/windows/mac/20261205T100000Z' });
      r = w.push(p1, 'refs/heads/merge');
      assert.match(r.stderr, /no-clean-verdict-from-windows/);
      assert.equal(w.tip('refs/heads/merge'), w.s0);
      // a newer CLEAN for this content decides
      verdictTag(w.pc, 'windows', { candidate: p1, cid, at: '2026-12-05T12:00:00Z', name: 'verdict/windows/mac/20261205T100003Z' });
      r = w.push(p1, 'refs/heads/merge');
      assert.equal(r.status, 0, r.stderr);
    } finally { rmSync(w.root, { recursive: true, force: true }); }
  });

  it('release: needs an open intent and no verdict', () => {
    const w = hookWorld();
    try {
      const p1 = commitIn(w.pc, { 'a.txt': 'b\n' }, w.s0);
      let r = w.push(p1, 'refs/heads/main');
      assert.match(r.stderr, new RegExp(`PUBLISHER HOOK REFUSED refs/heads/main ${p1.slice(0, 12)} no-open-ledger-intent`));
      intentFor(w.home, 'refs/heads/main', w.s0, p1);
      r = w.push(p1, 'refs/heads/main');
      assert.equal(r.status, 0, r.stderr);
      assert.equal(w.tip('refs/heads/main'), p1);
    } finally { rmSync(w.root, { recursive: true, force: true }); }
  });

  it('a config value with a trailing comment, or a second machines key, never unprotects a branch', () => {
    const w = hookWorld('git_workflow:\n  refs:\n    merge_branch: merge   # integration\n    release_branch: "main" # release\n  flow:\n    machines: [mac, windows] # both\nother:\n  machines: [mac]\n');
    try {
      const p1 = commitIn(w.pc, { 'a.txt': 'b\n' }, w.s0);
      const cid = contentId({ gitDir: w.pc }, p1);
      let r = w.push(p1, 'refs/heads/merge');
      assert.match(r.stderr, /PUBLISHER HOOK REFUSED refs\/heads\/merge \S+ no-open-ledger-intent/);
      r = w.push(p1, 'refs/heads/main');
      assert.match(r.stderr, /PUBLISHER HOOK REFUSED refs\/heads\/main \S+ no-open-ledger-intent/);
      intentFor(w.home, 'refs/heads/merge', w.s0, p1);
      verdictTag(w.pc, 'mac', { candidate: p1, cid });
      r = w.push(p1, 'refs/heads/merge');
      assert.match(r.stderr, /no-clean-verdict-from-windows/, 'the windows verdict is still required');
      assert.equal(w.tip('refs/heads/merge'), w.s0);
    } finally { rmSync(w.root, { recursive: true, force: true }); }
  });
});

describe('flow lock and ledger edge cases (verifier)', () => {
  it('lock: re-entry by another process keeps the outer holder pid, so the lock does not go stale when it exits', async () => {
    const home = tmp();
    try {
      const dead = Number(spawnSync(process.execPath, ['-e', 'process.stdout.write(String(process.pid))'], { encoding: 'utf8' }).stdout);
      assert.deepEqual(await acquireLock(home, 'release:r1', process.pid, 0), { ok: true, reentrant: false });
      assert.deepEqual(await acquireLock(home, 'release:r1', dead, 0), { ok: true, reentrant: true });
      assert.equal(JSON.parse(readFileSync(lockPath(home), 'utf8')).pid, process.pid);
      assert.equal(lockStatus(home).held, true);
      assert.equal((await acquireLock(home, 'other', process.pid, 0)).ok, false);
    } finally { rmSync(home, { recursive: true, force: true }); }
  });

  it('ledger: a push that reported failure is settled from the server tip (landed = done, else void)', () => {
    const root = tmp();
    try {
      const home = join(root, 'home');
      const pub = join(root, 'public.git');
      const pc = join(root, 'pc.git');
      g(root, ['init', '-q', '--bare', pub]);
      g(root, ['init', '-q', '--bare', pc]);
      g(pc, ['remote', 'add', 'public', pub]);
      const s0 = commitIn(pc, { 'a.txt': 'a\n' });
      const p1 = commitIn(pc, { 'a.txt': 'b\n' }, s0);
      g(pc, ['push', '-q', 'public', `${p1}:refs/heads/merge`]);
      const ctx = ctxOf(home, ['mac']);
      const landed = writeIntent(home, new Date(), { kind: 'publish', ref: 'refs/heads/merge', old: s0, new: p1, approval: APPROVAL, verdicts: [] });
      assert.equal(settleFailedPush(ctx, pc, landed).state, 'done');
      const p2 = commitIn(pc, { 'a.txt': 'c\n' }, p1);
      const lost = writeIntent(home, new Date(), { kind: 'publish', ref: 'refs/heads/merge', old: p1, new: p2, approval: APPROVAL, verdicts: [] });
      assert.equal(settleFailedPush(ctx, pc, lost).state, 'void');
      assert.equal(openIntents(readLedger(home)).length, 0);
      const rows = readLedger(home);
      assert.deepEqual(rows.filter((r) => r.status !== 'intent').map((r) => [r.id, r.status]), [[landed.id, 'done'], [lost.id, 'void']]);
    } finally { rmSync(root, { recursive: true, force: true }); }
  });
});

describe('flow test weakening, added lines (2.14)', () => {
  it('an added skip line is flagged in an added test file and in a non-test file', () => {
    const why = (c: Parameters<typeof testWeakening>[0]): string[] => testWeakening(c).map((x) => x.why);
    assert.ok(why([{ path: 'pa/tests/new.test.ts', status: 'A', after: "test.skip('x', () => {});\n" }]).includes('skip-added'));
    assert.ok(why([{ path: 'pa/scripts/run-tests.mjs', status: 'M', before: 'a\n', after: 'a\nconst o = { skip: true };\n' }]).includes('skip-added'));
    assert.deepEqual(why([{ path: 'lib/sum.mjs', status: 'M', before: 'a\n', after: 'a\nb\n' }]), []);
  });
});

describe('flow privacy-check walk (2.5.2)', () => {
  it('a lineage that cannot be walked fails; it never reads as zero commits', () => {
    const root = tmp();
    try {
      const gd = join(root, 'p.git');
      g(root, ['init', '-q', '--bare', gd]);
      const s0 = commitIn(gd, { 'a.txt': 'a\n' });
      const x = commitIn(gd, { 'a.txt': 'x\n' }, s0);
      const m = commitIn(gd, { 'a.txt': 'm\n' }, x);
      rmSync(join(gd, 'objects', x.slice(0, 2), x.slice(2))); // x is gone: R..M cannot be walked
      const ctx = ctxOf(root, ['mac']);
      const c = { ...ctx, flow: { ...ctx.flow, publisher_clone: gd, python_bin: join(root, 'no-python') } } as FlowContext;
      assert.deepEqual(privacyCheck(c, { commit: m, since: s0 }), { line: 'FLOW PRIVACY FAILED reason=cannot-walk', code: 1 });
    } finally { rmSync(root, { recursive: true, force: true }); }
  });
});
