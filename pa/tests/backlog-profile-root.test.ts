import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, readdirSync, existsSync, realpathSync, rmSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { backlogCommand } from '../src/commands/backlog.js';
import { runBacklogFragmentsDrain } from '../src/lib/maintenance/jobs/backlog-fragments-drain.js';
import { readBacklogPrefix, resolveBacklogContext } from '../src/lib/backlog-layout.js';
import { frameworkRoot, resetRootsCacheForTests } from '../src/lib/roots.js';

// WP-15 E2E: backlog reads/writes go to the profile root P in two-root mode with the
// manifest's id prefix (work = WK); single mode is unchanged (AI, framework root).

let base: string;
let P: string;
const moduleFile = join(__dirname, '..', 'src', 'commands', 'backlog.js');
const SAVED: Record<string, string | undefined> = {};
const ENV_KEYS = ['PA_HOME', 'PA_PROFILE_ROOT', 'GIT_AUTHOR_NAME', 'GIT_AUTHOR_EMAIL', 'GIT_COMMITTER_NAME', 'GIT_COMMITTER_EMAIL'];

function sh(dir: string, ...args: string[]): string {
  const r = spawnSync('git', args, { cwd: dir, encoding: 'utf8' });
  assert.equal(r.status, 0, `git ${args.join(' ')}: ${r.stderr}`);
  return r.stdout;
}

function makeRepo(name: string, manifest: unknown | null): string {
  const d = join(base, name);
  mkdirSync(join(d, 'backlog'), { recursive: true });
  sh(d, 'init', '-q');
  if (manifest !== null) writeFileSync(join(d, 'pa-profile.json'), JSON.stringify(manifest));
  writeFileSync(join(d, '.gitignore'), 'backlog/fragments/\n');
  writeFileSync(join(d, 'backlog', 'open-work.md'), '# Open Items\n\n## work\n\n#### [WK-3] existing item\nBug / P2 / OPEN — seeded\n');
  sh(d, 'add', '-A');
  sh(d, '-c', 'commit.gpgsign=false', 'commit', '-q', '-m', 'seed');
  return d;
}

const ctx = { now: Date.now() + 3_600_000, everyMs: 60_000 };
const drainDeps = {
  acquireLockFn: async () => true,
  releaseLockFn: async () => {},
  notifyFn: (async () => {}) as never,
};

function fragCount(root: string): number {
  const d = join(root, 'backlog', 'fragments');
  return existsSync(d) ? readdirSync(d).filter((n) => n.endsWith('.json')).length : 0;
}

before(() => {
  base = realpathSync.native(mkdtempSync(join(tmpdir(), 'wp15-')));
  for (const k of ENV_KEYS) SAVED[k] = process.env[k];
  process.env.PA_HOME = join(base, 'home');
  mkdirSync(process.env.PA_HOME);
  process.env.GIT_AUTHOR_NAME = process.env.GIT_COMMITTER_NAME = 't';
  process.env.GIT_AUTHOR_EMAIL = process.env.GIT_COMMITTER_EMAIL = 't@example.invalid';
  P = makeRepo('profile', { kind: 'profile', contract: 1, profile: 'work', backlog_prefix: 'WK' });
  resetRootsCacheForTests();
});
after(() => {
  for (const k of ENV_KEYS) { if (SAVED[k] === undefined) delete process.env[k]; else process.env[k] = SAVED[k]; }
  resetRootsCacheForTests();
  rmSync(base, { recursive: true, force: true });
});

test('two-root: pa backlog add writes the fragment into P only; drain mints a WK- id in P', async () => {
  const F = await frameworkRoot(moduleFile);
  const fBefore = fragCount(F);
  process.env.PA_PROFILE_ROOT = P;
  resetRootsCacheForTests();
  try {
    await backlogCommand(['add', '--section', 'work', '--title', 'two-root probe', '--body', 'filed in P', '--session', 'wp15']);
    assert.equal(fragCount(P), 1, 'fragment landed in P');
    assert.equal(fragCount(F), fBefore, 'framework root untouched');

    const res = await runBacklogFragmentsDrain(ctx, drainDeps);
    assert.deepEqual((res.detail as { ids: number[] }).ids, [4], 'max-scan continues the WK sequence');
    const text = readFileSync(join(P, 'backlog', 'open-work.md'), 'utf8');
    assert.match(text, /#### \[WK-4\] two-root probe/);
    assert.doesNotMatch(text, /\[AI-\d+\]/);
    assert.match(sh(P, 'log', '-1', '--format=%s'), /backlog-drain: merge 1 fragment\(s\) .* WK-4/);
    assert.equal(fragCount(P), 0, 'fragment consumed');

    // status verb targets the WK id (1+ digits accepted for non-AI prefixes)
    await backlogCommand(['status', '--target', 'WK-4', '--status-line', 'Bug / P2 / IN PROGRESS — working', '--session', 'wp15']);
    const res2 = await runBacklogFragmentsDrain({ ...ctx, now: ctx.now + 1000 }, drainDeps);
    assert.equal((res2.detail as { merged: number }).merged, 1);
    assert.match(readFileSync(join(P, 'backlog', 'open-work.md'), 'utf8'), /IN PROGRESS — working/);

    // an AI- target is refused at write time in a WK profile and leaves no fragment
    const realExit = process.exit;
    const realErr = console.error;
    console.error = () => {};
    process.exit = ((code?: number) => { throw new Error(`exit ${code}`); }) as never;
    try {
      await assert.rejects(
        backlogCommand(['status', '--target', 'AI-004', '--status-line', 'Bug / P2 / IN PROGRESS — nope', '--session', 'wp15']),
        /exit 1/,
      );
    } finally { process.exit = realExit; console.error = realErr; }
    assert.equal(fragCount(P), 0);
  } finally {
    delete process.env.PA_PROFILE_ROOT;
    resetRootsCacheForTests();
  }
});

test('single mode: framework root, AI prefix, ids minted as AI-nnn', async () => {
  delete process.env.PA_PROFILE_ROOT;
  resetRootsCacheForTests();
  const c = await resolveBacklogContext(moduleFile);
  assert.equal(c.root, await frameworkRoot(moduleFile));
  assert.equal(c.prefix, 'AI');

  // drain through the repoRootFn seam on a manifest-less repo: AI- ids
  const S = join(base, 'single');
  mkdirSync(join(S, 'backlog'), { recursive: true });
  sh(S, 'init', '-q');
  writeFileSync(join(S, '.gitignore'), 'backlog/fragments/\n');
  writeFileSync(join(S, 'backlog', 'open-work.md'), '# Open Items\n\n## work\n\n#### [AI-007] seeded\nBug / P2 / OPEN — x\n');
  sh(S, 'add', '-A');
  sh(S, '-c', 'commit.gpgsign=false', 'commit', '-q', '-m', 'seed');
  const seam = { repoRootFn: async () => S };
  await backlogCommand(['add', '--section', 'work', '--title', 'single probe', '--body', 'b', '--session', 'wp15'], seam);
  assert.equal(fragCount(S), 1);
  const res = await runBacklogFragmentsDrain(ctx, { ...drainDeps, ...seam });
  assert.deepEqual((res.detail as { ids: number[] }).ids, [8]);
  assert.match(readFileSync(join(S, 'backlog', 'open-work.md'), 'utf8'), /#### \[AI-8\] single probe/);
  assert.match(sh(S, 'log', '-1', '--format=%s'), /AI-8/);
});

test('readBacklogPrefix: manifest value honoured, invalid or absent falls back to AI', () => {
  assert.equal(readBacklogPrefix(P), 'WK');
  const bad = makeRepo('badprefix', { kind: 'profile', contract: 1, profile: 'x', backlog_prefix: 'a-b; rm' });
  assert.equal(readBacklogPrefix(bad), 'AI');
  assert.equal(readBacklogPrefix(join(base, 'nonexistent')), 'AI');
});
