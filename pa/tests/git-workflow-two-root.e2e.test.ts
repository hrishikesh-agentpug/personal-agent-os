import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, writeFileSync, realpathSync, rmSync, utimesSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { runEndOfDayCommit } from '../src/lib/maintenance/jobs/end-of-day-commit.js';
import { runPushFlowResume } from '../src/lib/maintenance/jobs/push-flow-resume.js';
import { runClobberSentinel } from '../src/lib/maintenance/jobs/clobber-sentinel.js';
import { checkGitWorkflowAllowed } from '../src/lib/git-guard.js';
import { hasTreeChurnLock, landOrphanGroup, runOrphanEditWatch, ORPHAN_MIN_AGE_MS, type OrphanWatchDeps } from '../src/lib/orphan-watch.js';
import { _setWindowTestDeps, openWindow, closeWindow } from '../src/lib/worker-edit-audit.js';
import type { RepoEntry } from '../src/lib/git-repo-set.js';

let base: string;
let F: string;
let P: string;
const TWO = async (): Promise<RepoEntry[]> => [{ id: 'framework', root: F }, { id: 'profile', root: P }];
const ONE = async (): Promise<RepoEntry[]> => [{ id: 'framework', root: F }];

function sh(dir: string, ...args: string[]): string {
  const r = spawnSync('git', args, { cwd: dir, encoding: 'utf8' });
  assert.equal(r.status, 0, `git ${args.join(' ')} in ${dir}: ${r.stderr}`);
  return r.stdout.trim();
}
function newRepo(name: string): string {
  const d = join(base, name);
  mkdirSync(d, { recursive: true });
  sh(d, 'init', '-q');
  writeFileSync(join(d, 'seed.txt'), 'seed\n');
  sh(d, 'add', '-A');
  sh(d, 'commit', '-q', '-m', 'seed');
  return d;
}
const commitCount = (d: string): number => Number(sh(d, 'rev-list', '--count', 'HEAD'));
const lastFiles = (d: string): string[] => sh(d, 'show', '--name-only', '--format=', 'HEAD').split('\n').filter(Boolean);
function dirty(d: string, file: string, body: string): void { writeFileSync(join(d, file), body); }
function backdate(d: string, file: string, ageMs: number): void {
  const t = new Date(Date.now() - ageMs);
  utimesSync(join(d, file), t, t);
}

before(() => {
  process.env.GIT_AUTHOR_NAME = process.env.GIT_COMMITTER_NAME = 't';
  process.env.GIT_AUTHOR_EMAIL = process.env.GIT_COMMITTER_EMAIL = 't@example.com';
  base = realpathSync.native(mkdtempSync(join(tmpdir(), 'wp13-')));
  process.env.PA_HOME = join(base, 'home');
  mkdirSync(process.env.PA_HOME, { recursive: true });
  F = newRepo('framework');
  P = newRepo('profile');
});
after(() => { rmSync(base, { recursive: true, force: true }); });

// ---- end-of-day-commit ----

function eodDeps(over: Record<string, unknown> = {}) {
  const lockCalls: string[] = [];
  const releaseCalls: string[] = [];
  const sweepRoots: Array<string | undefined> = [];
  const spawns: Array<{ args: string[]; cwd: string }> = [];
  const deps = {
    loadConfigFn: async () => ({ git_workflow: { enabled: true, commit: 'end_of_day', report: 'quiet', push: true } }) as never,
    gitRemoteUrlFn: async () => null,
    guardFn: async () => ({ allowed: true, reason: 'ok' }),
    acquireLockFn: async (key: string) => { lockCalls.push(key); return true; },
    releaseLockFn: async (key: string) => { releaseCalls.push(key); return true; },
    // A real sweep stand-in: commits the tracked-modified files of the repo it is pointed at,
    // by pathspec, exactly as brain-sweep does (its repoRootFn seam picks the repo).
    sweepFn: (async (opts: { repoRootFn?: () => Promise<string> }) => {
      const root = opts.repoRootFn ? await opts.repoRootFn() : F;
      sweepRoots.push(opts.repoRootFn ? root : undefined);
      const paths = sh(root, 'diff', '--name-only').split('\n').filter(Boolean);
      if (paths.length > 0) { sh(root, 'add', '--', ...paths); sh(root, 'commit', '-q', '-m', 'eod', '--', ...paths); }
      return { committed: paths.length ? [{ label: 'g', paths }] : [], deferred: [], refId: 's-x' };
    }) as never,
    notifyFn: (async () => ({ sent: true })) as never,
    spawnFn: ((_cmd: string, args: string[], o: { cwd: string }) => { spawns.push({ args, cwd: o.cwd }); return { unref() {} }; }) as never,
    ...over,
  };
  return { deps: deps as never, lockCalls, releaseCalls, sweepRoots, spawns };
}

test('G13 two-root end-of-day-commit: one commit per repo, none crossing, lock keys F then P, push argv --repo/--flow/--repo-root', async () => {
  sh(F, 'checkout', '-q', '--', '.'); sh(P, 'checkout', '-q', '--', '.');
  dirty(F, 'seed.txt', 'F edit\n');
  dirty(P, 'seed.txt', 'P edit\n');
  const fBefore = commitCount(F), pBefore = commitCount(P);
  const m = eodDeps({ repoSetFn: TWO });
  const res = await runEndOfDayCommit({} as never, m.deps);
  assert.equal(commitCount(F), fBefore + 1);
  assert.equal(commitCount(P), pBefore + 1);
  assert.deepEqual(lastFiles(F), ['seed.txt']);
  assert.deepEqual(lastFiles(P), ['seed.txt']);
  assert.equal(sh(F, 'show', 'HEAD:seed.txt'), 'F edit');
  assert.equal(sh(P, 'show', 'HEAD:seed.txt'), 'P edit');
  assert.deepEqual(m.lockCalls, ['skill-exclusive:git-workflow', 'skill-exclusive:git-workflow@profile']);
  assert.deepEqual(m.releaseCalls, m.lockCalls);
  assert.deepEqual(m.sweepRoots, [F, P]);
  assert.equal(res.touched, 2);
  assert.deepEqual(Object.keys(res.detail!.repos as object), ['framework', 'profile']);
  assert.equal(m.spawns.length, 2);
  // Degenerate ref map (this config has no refs block): framework takes the
  // `--flow release` arm, profile is always `--repo profile --flow backup`; both
  // carry --repo-root (spec 2.9).
  assert.deepEqual(m.spawns.map((s) => s.args.slice(1)), [
    ['--flow', 'release', '--repo-root', F],
    ['--repo', 'profile', '--flow', 'backup', '--repo-root', P],
  ]);
  assert.deepEqual(m.spawns.map((s) => s.cwd), [F, P]);
  assert.ok(m.spawns.every((s) => s.args[0] === join(F, 'pa', 'scripts', 'push-cadence.mjs')), 'runner is the framework asset');
});

test('G13 two-root: a held F lock skips only F; P still commits under its own key', async () => {
  dirty(F, 'seed.txt', 'F again\n');
  dirty(P, 'seed.txt', 'P again\n');
  const fBefore = commitCount(F), pBefore = commitCount(P);
  const m = eodDeps({ repoSetFn: TWO, acquireLockFn: async (k: string) => k.endsWith('@profile') });
  const res = await runEndOfDayCommit({} as never, m.deps);
  assert.equal(commitCount(F), fBefore);
  assert.equal(commitCount(P), pBefore + 1);
  assert.deepEqual((res.detail!.repos as Record<string, unknown>).framework, { skipped: 'lock-held' });
  sh(F, 'checkout', '-q', '--', '.');
});

test('G13 single mode: only the first key, no repoRootFn to the sweep, legacy detail shape, degenerate --flow release argv', async () => {
  dirty(F, 'seed.txt', 'single\n');
  const pBefore = commitCount(P);
  const m = eodDeps({ repoSetFn: ONE });
  const res = await runEndOfDayCommit({} as never, m.deps);
  assert.deepEqual(m.lockCalls, ['skill-exclusive:git-workflow']);
  assert.deepEqual(m.sweepRoots, [undefined]);
  assert.equal(res.detail!.repos, undefined);
  assert.deepEqual(Object.keys(res.detail!).sort(), ['committed', 'deferred', 'push', 'refId']);
  assert.deepEqual(m.spawns[0].args, [join(F, 'pa', 'scripts', 'push-cadence.mjs'), '--flow', 'release', '--repo-root', F]);
  assert.equal(commitCount(P), pBefore, 'the profile repo is never touched in single mode');
});

// ---- git-guard ----

test('G13 git-guard covers every repo: a non-work-tree profile root refuses and names it', async () => {
  const notGit = join(base, 'not-a-repo'); mkdirSync(notGit, { recursive: true });
  const cfg = { loadConfigFn: async () => ({}) as never };
  const ok = await checkGitWorkflowAllowed({ ...cfg, repoSetFn: TWO });
  assert.equal(ok.allowed, true);
  const bad = await checkGitWorkflowAllowed({ ...cfg, repoSetFn: async () => [{ id: 'framework', root: F }, { id: 'profile', root: notGit }] });
  assert.equal(bad.allowed, false);
  assert.match(bad.reason, new RegExp(`not inside a git work tree \\(${notGit.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}\\)`));
  // a framework-only check ignores P, a single-root set is today's behaviour
  const fOnly = await checkGitWorkflowAllowed({ ...cfg, repo: 'framework', repoSetFn: async () => [{ id: 'framework', root: F }, { id: 'profile', root: notGit }] });
  assert.equal(fOnly.allowed, true);
  const legacy = await checkGitWorkflowAllowed({ ...cfg, repoRootFn: async () => F });
  assert.equal(legacy.allowed, true);
});

test('G13 git-guard fails closed when the repo set cannot resolve', async () => {
  const r = await checkGitWorkflowAllowed({ loadConfigFn: async () => ({}) as never, repoSetFn: async () => { throw new Error('PROFILE_ROOT_MISSING: x'); } });
  assert.equal(r.allowed, false);
  assert.equal(r.kind, 'guard-error');
});

// ---- push-flow-resume ----

test('push-flow-resume: the pair dir names --repo/--flow, the script is F-relative, cwd is that pair repo (2.9)', async () => {
  const now = 10_000_000_000;
  const mk = (pair: string) => ({
    // Root listing returns pair dir names; the pair dir's own listing returns journals.
    readdirFn: ((d: string) => (d.endsWith('push-flow-journal') ? [pair] : ['r.json'])) as never,
    readFileFn: (() => JSON.stringify({ runId: 'r1', status: 'running', startedAtMs: now - 3_600_000, heartbeatAtMs: now - 3_000_000 })) as never,
  });
  const calls: Array<{ args: string[]; cwd: string }> = [];
  const spawnFn = ((_c: string, args: string[], o: { cwd: string }) => { calls.push({ args, cwd: o.cwd }); return { unref() {} }; }) as never;
  const base_ = { spawnFn, paHomeFn: () => join(base, 'home'), nowFn: () => now };
  const journal = (pair: string) => join(base, 'home', 'push-flow-journal', pair, 'r.json');

  await runPushFlowResume({ now } as never, { ...base_, ...mk('profile.backup'), repoSetFn: TWO });
  await runPushFlowResume({ now } as never, { ...base_, ...mk('framework.release'), repoSetFn: TWO });
  // A pair whose repo is not in this install's repo set is a skip, never a
  // dispatch of profile work at the framework root.
  const orphan = await runPushFlowResume({ now } as never, { ...base_, ...mk('profile.backup'), repoSetFn: ONE });

  assert.deepEqual(calls.map((c) => c.cwd), [P, F]);
  assert.deepEqual(calls[0]!.args, [
    join(F, 'pa', 'scripts', 'push-cadence.mjs'),
    '--repo', 'profile', '--flow', 'backup', '--resume', journal('profile.backup'), '--repo-root', P,
  ]);
  assert.deepEqual(calls[1]!.args, [
    join(F, 'pa', 'scripts', 'push-cadence.mjs'),
    '--repo', 'framework', '--flow', 'release', '--resume', journal('framework.release'), '--repo-root', F,
  ]);
  assert.equal(orphan.touched, 0);
  assert.equal((orphan.detail as Record<string, unknown>).skipped, 'unknown-repo');
});

// ---- clobber-sentinel ----

test('clobber-sentinel two-root: scans each repo, per-repo watermark, @profile lock stands the job down', async () => {
  const scanned: string[] = [];
  const wm: Array<[string, string | undefined]> = [];
  const finding = (p: string) => ({ path: p, ancestorSha: 'a'.repeat(40), headSha: 'b'.repeat(40) });
  const notes: string[] = [];
  const common = {
    readActiveFn: async () => [],
    getActiveLocksFn: async () => [],
    notifyFn: async (_s: string, _b: string, o?: Record<string, unknown>) => { notes.push(String(o?.dedupKey)); return { sent: true, suppressed: false }; },
    gitRunner: async () => ({ stdout: Buffer.from('c'.repeat(40) + '\n'), stderr: Buffer.alloc(0), code: 0 }),
    loadWatermarkFn: async (repo?: string) => { wm.push(['load', repo]); return null; },
    saveWatermarkFn: async (_sha: string, repo?: string) => { wm.push(['save', repo]); },
    detectDriftFn: async (root: string) => { scanned.push(root); return root === P ? [finding('BACKLOG.md')] : []; },
  };
  const res = await runClobberSentinel({ ...common, repoSetFn: TWO } as never);
  assert.deepEqual(scanned, [F, P]);
  assert.deepEqual(wm, [['load', 'framework'], ['save', 'framework'], ['load', 'profile'], ['save', 'profile']]);
  assert.deepEqual(notes, ['clobber-sentinel:profile::BACKLOG.md']);
  assert.equal(res.touched, 1);
  assert.deepEqual(Object.keys(res.detail!.repos as object), ['framework', 'profile']);

  const held = await runClobberSentinel({ ...common, repoSetFn: TWO, getActiveLocksFn: async () => [{ resource: 'skill-exclusive:git-workflow@profile' }] } as never);
  assert.deepEqual(held.detail, { skipped: 'lock-held' });

  scanned.length = 0; wm.length = 0; notes.length = 0;
  const single = await runClobberSentinel({ ...common, repoSetFn: ONE } as never);
  assert.deepEqual(scanned, [F]);
  assert.deepEqual(wm.map((w) => w[1]), [undefined, undefined], 'single mode passes no repo id to the watermark seams');
  assert.equal(single.detail.repos, undefined);
});

// ---- orphan-watch ----

test('orphan-watch: the @profile git-workflow lock counts as a live churn holder', async () => {
  assert.equal(await hasTreeChurnLock(async () => [{ resource: 'skill-exclusive:git-workflow@profile' }]), true);
  assert.equal(await hasTreeChurnLock(async () => [{ resource: 'skill-exclusive:other' }]), false);
});

test('orphan-watch land two-root: one commit per repo carrying only its own paths', async () => {
  sh(F, 'checkout', '-q', '--', '.'); sh(P, 'checkout', '-q', '--', '.');
  dirty(F, 'orphan-f.txt', 'f\n');
  dirty(P, 'orphan-p.txt', 'p\n');
  dirty(P, 'bystander.txt', 'not in the group\n');
  const fBefore = commitCount(F), pBefore = commitCount(P);
  const row = { paths: ['orphan-f.txt', 'profile::orphan-p.txt'], firstSeenAt: 1, lastAlertedAt: 0, snoozedUntil: 0, landedAt: 0, landedSha: '', alertRef: '', agent: null };
  const store = { version: 2, groups: { g1: row } };
  const deps: OrphanWatchDeps = {
    repoSetFn: TWO,
    readActiveFn: async () => [],
    getActiveLocksFn: async () => [],
    readStoreFn: (async () => store) as never,
    writeStoreFn: (async () => {}) as never,
    notifyFn: async () => ({}),
  };
  const out = await landOrphanGroup('land', 'g1', deps);
  assert.equal(commitCount(F), fBefore + 1);
  assert.equal(commitCount(P), pBefore + 1);
  assert.deepEqual(lastFiles(F), ['orphan-f.txt']);
  assert.deepEqual(lastFiles(P), ['orphan-p.txt']);
  assert.match(out.sha ?? '', /^framework:[0-9a-f]+ profile:[0-9a-f]+$/);
  assert.match(sh(P, 'status', '--porcelain'), /\?\? bystander\.txt/, 'unrelated P file stays uncommitted');
  rmSync(join(P, 'bystander.txt'));
});

test('orphan-watch land: a held @profile lock refuses before any commit', async () => {
  dirty(F, 'orphan-held.txt', 'x\n');
  const fBefore = commitCount(F);
  const store = { version: 2, groups: { g2: { paths: ['orphan-held.txt'], firstSeenAt: 1, lastAlertedAt: 0, snoozedUntil: 0, landedAt: 0, landedSha: '', alertRef: '', agent: null } } };
  await assert.rejects(
    landOrphanGroup('land', 'g2', {
      repoSetFn: TWO, readActiveFn: async () => [], getActiveLocksFn: async () => [{ resource: 'skill-exclusive:git-workflow@profile' }],
      readStoreFn: (async () => store) as never, writeStoreFn: (async () => {}) as never,
    }),
    /lock-held/,
  );
  assert.equal(commitCount(F), fBefore);
  rmSync(join(F, 'orphan-held.txt'));
});

test('orphan-watch pass two-root: stale dirty files in both repos group under qualified paths', async () => {
  dirty(F, 'old-f.txt', 'f\n'); backdate(F, 'old-f.txt', ORPHAN_MIN_AGE_MS + 3_600_000);
  dirty(P, 'old-p.txt', 'p\n'); backdate(P, 'old-p.txt', ORPHAN_MIN_AGE_MS + 3_600_000);
  const store: { version: number; groups: Record<string, { paths: string[] }> } = { version: 2, groups: {} };
  const roots: string[] = [];
  const res = await runOrphanEditWatch({
    repoSetFn: TWO,
    readActiveFn: async () => [],
    getActiveLocksFn: async () => [],
    readStoreFn: (async () => store) as never,
    writeStoreFn: (async () => {}) as never,
    notifyFn: async () => ({}),
    readLiveOwnersFn: (async (paths: string[], _w: number, o: { repoRoot: string }) => { roots.push(o.repoRoot); void paths; return new Map(); }) as never,
    scanTranscriptsFn: (async () => ({ hitsByPath: new Map(), budgetExhausted: false })) as never,
  });
  assert.deepEqual(roots, [F, P]);
  const grouped = Object.values(store.groups).flatMap((g) => g.paths).sort();
  assert.ok(grouped.includes('old-f.txt') && grouped.includes('profile::old-p.txt'), JSON.stringify(grouped));
  assert.equal(res.detail!.groups, 1);
  rmSync(join(F, 'old-f.txt')); rmSync(join(P, 'old-p.txt'));
});

// ---- worker-edit-audit ----

test('worker-edit-audit window audits both repos; P findings carry the profile:: qualifier', async () => {
  // The canonical test preload (test-env-setup.ts) disables the audit suite-wide;
  // these two tests exercise it directly against temp repos, so re-enable here.
  const prevAudit = process.env.PA_WORKER_EDIT_AUDIT;
  process.env.PA_WORKER_EDIT_AUDIT = '1';
  _setWindowTestDeps({ repoSetFn: TWO });
  try {
    const win = await openWindow({ resource: 'wp13-test' });
    assert.ok(win);
    dirty(F, 'audit-f.txt', 'f\n');
    dirty(P, 'audit-p.txt', 'p\n');
    const res = await closeWindow(win, { worker: null, notifyFn: (async () => ({ sent: true })) as never, foldObservations: false });
    const paths = res.findings.map((f) => f.path).sort();
    assert.deepEqual(paths, ['audit-f.txt', 'profile::audit-p.txt']);
  } finally {
    _setWindowTestDeps(null);
    if (prevAudit === undefined) delete process.env.PA_WORKER_EDIT_AUDIT; else process.env.PA_WORKER_EDIT_AUDIT = prevAudit;
    rmSync(join(F, 'audit-f.txt'), { force: true }); rmSync(join(P, 'audit-p.txt'), { force: true });
  }
});

test('worker-edit-audit single mode: only the framework repo is snapshotted', async () => {
  const prevAudit = process.env.PA_WORKER_EDIT_AUDIT;
  process.env.PA_WORKER_EDIT_AUDIT = '1';
  _setWindowTestDeps({ repoSetFn: ONE });
  try {
    const win = await openWindow({ resource: 'wp13-test-single' });
    assert.ok(win);
    dirty(F, 'audit-f2.txt', 'f\n');
    dirty(P, 'audit-p2.txt', 'p\n');
    const res = await closeWindow(win, { worker: null, notifyFn: (async () => ({ sent: true })) as never, foldObservations: false });
    assert.deepEqual(res.findings.map((f) => f.path), ['audit-f2.txt']);
  } finally {
    _setWindowTestDeps(null);
    if (prevAudit === undefined) delete process.env.PA_WORKER_EDIT_AUDIT; else process.env.PA_WORKER_EDIT_AUDIT = prevAudit;
    rmSync(join(F, 'audit-f2.txt'), { force: true }); rmSync(join(P, 'audit-p2.txt'), { force: true });
  }
});
