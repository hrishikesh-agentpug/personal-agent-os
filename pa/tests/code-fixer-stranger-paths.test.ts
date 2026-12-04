// Stranger-paths guard (2026-11-29 incident): another session's builder edited two
// reserved files while a code-fix run's worker was finishing; the post-flight
// `workerPaths` diff counted the stranger's files as the worker's own and hardRevert
// wiped them. These tests pin the post-flight stranger partition against a REAL temp
// git repo (real git checkout/clean semantics, byte-for-byte content assertions):
//   (a) a reservation-covered path is never reverted/staged/committed — only the fix
//       target is reverted, and the run returns code-fix-skipped-concurrent-activity;
//   (b) no reservation → behaviour identical to today (guards against over-blocking);
//   (c) a reservation-read fault fails SAFE — nothing reverted, everything left in
//       place for a human;
//   (d) porcelain granularity — every untracked FILE is its own getWorkingTreePaths
//       entry, never a collapsed directory (a collapsed `plans/` entry would be
//       `git clean -fd`-ed wholesale by the pre-fix code).
// Harness mirrors pa/tests/code-fixer.test.ts (temp PA_HOME, fake lock client,
// withBuildLock/gitGuard/recentActivity/readActive/readLiveOwners seams) but drives
// the REAL exec so git actually mutates the temp repo.
import { describe, it, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { exec as execCb, spawn as spawnChild } from 'child_process';
import { promisify } from 'util';
import { realpathSync } from 'fs';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'fs/promises';
import { join } from 'path';
import { tmpdir } from 'os';
import { createTempPaHome, createTempSkill, cleanup } from './helpers.js';
import { attemptCodeFix, getWorkingTreePaths } from '../src/code-fixer.js';
import type { ExecFn, ExecResult, BlackboardLockClient } from '../src/code-fixer.js';
import { withBuildLock } from '../src/lib/build-lock.js';
import type { DraftProposal } from '../src/types.js';
import type { FailureRecord } from '../src/failure-analyzer.js';
import type { Reservation } from '../src/lib/reservations.js';
import type { LiveOwner } from '../src/lib/observations.js';

let dir: string;

beforeEach(async () => {
  dir = await createTempPaHome();
});

afterEach(async () => {
  await cleanup(dir);
});

// --- fixture constants -----------------------------------------------------------------

const A_PATH = 'app.py'; // the fix target (committed)
const A_COMMITTED = 'print("target v1")\n';
const A_EDITED = 'print("target v1")\nprint("worker fix applied")\n';
const S_PATH = 'stranger.ts'; // the concurrent session's committed file
const S_COMMITTED = '// stranger v1\n';
const S_EDITED = '// stranger v1\n// stranger session concurrent edit\n';
const RUN_PY_PATH = 'projects/demo/run.py'; // second committed target file (case b)
const RUN_PY_COMMITTED = 'print("run v1")\n';
const RUN_PY_EDITED = 'print("run v1")\nprint("worker fix applied")\n';
const BRIEF_PATH = 'plans/other-briefs/brief.md'; // untracked file under a NEW directory
const BRIEF_CONTENT = '# another session brief\n';
const STRANGER_SESSION = 'stickydrop';

// mkdtemp hands back the /var/folders... spelling but git resolves the toplevel through
// realpath (/private/var/folders...) — spell the skill's cwd AND the chdir target in the
// same realpath'd form or projectRelDir comes out as a ../.. skew.
async function createStrangerRepo(): Promise<string> {
  const repo = realpathSync.native(await mkdtemp(join(tmpdir(), 'pa-stranger-paths-')));
  await runGit(repo, ['init', '-q', '-b', 'main']);
  await runGit(repo, ['config', 'core.autocrlf', 'false']); // a Windows default would rewrite reverted files to CRLF
  await runGit(repo, ['config', 'user.email', 'pa-test@example.com']);
  await runGit(repo, ['config', 'user.name', 'pa test']);
  await writeFile(join(repo, A_PATH), A_COMMITTED, 'utf8');
  await writeFile(join(repo, S_PATH), S_COMMITTED, 'utf8');
  await mkdir(join(repo, 'projects', 'demo'), { recursive: true });
  await writeFile(join(repo, RUN_PY_PATH), RUN_PY_COMMITTED, 'utf8');
  await runGit(repo, ['add', A_PATH, S_PATH, RUN_PY_PATH]);
  await runGit(repo, ['commit', '-q', '-m', 'initial']);
  return repo;
}

function runGit(repo: string, args: string[]): Promise<void> {
  return new Promise((resolve, reject) => {
    const child = spawnChild('git', args, { cwd: repo, windowsHide: true, stdio: 'ignore' });
    child.on('close', (code) => (code === 0 ? resolve() : reject(new Error(`git ${args.join(' ')} exited ${code}`))));
    child.on('error', reject);
  });
}

function gitOut(repo: string, args: string[]): Promise<string> {
  return new Promise((resolve, reject) => {
    const child = spawnChild('git', args, { cwd: repo, windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] });
    let out = '';
    child.stdout?.on('data', (d: Buffer) => { out += d.toString('utf8'); });
    child.on('close', (code) => (code === 0 ? resolve(out) : reject(new Error(`git ${args.join(' ')} exited ${code}`))));
    child.on('error', reject);
  });
}

// The REAL exec, exactly like attemptCodeFix's own default — every git command in these
// tests runs against the real temp repo (no fake exec anywhere).
const realExec: ExecFn = promisify(execCb);

/** The concurrent session's active reservation: covers the stranger's tracked file AND
 *  the whole brand-new untracked directory the worker dropped a file into. */
function strangerReservation(): Reservation {
  return {
    id: 'r-stranger-1',
    paths: [S_PATH, 'plans/other-briefs'],
    session: STRANGER_SESSION,
    note: 'other session is mid-build here',
    claimedAt: new Date(Date.now() - 5 * 60_000).toISOString(),
    expiresAt: new Date(Date.now() + 60 * 60_000).toISOString(),
  };
}

async function createDemoSkill(repo: string): Promise<DraftProposal> {
  await createTempSkill(dir, 'demo-app', `---\ncwd: ${JSON.stringify(repo)}\ncmd: "python app.py"\n---\n\nBody.`);
  return {
    name: 'stranger-paths-fix', reason: 'Recurring crash in the demo app runner.',
    source_message_ids: [], frontmatter: {}, prompt: '(unused for code fixes)',
    target_skill: 'demo-app',
    // Target-scoped gate (code_target set): the whole-tree pre-flight gate would otherwise
    // defer on ANY active reservation — the incident's shape is a stranger reservation on
    // paths OUTSIDE the fix target, which only the post-flight partition can see.
    code_target: A_PATH,
  };
}

const evidence: FailureRecord[] = [
  { skillName: 'demo-app', error: 'Missing OUTPUT marker', timestamp: '2026-11-29T05:00:00Z', duration: 5000, worker: 'codex' },
];

// Pass-through stubs, same pattern as code-fixer.test.ts.
const withBuildLockFn: typeof withBuildLock = (_label, fn) => fn();
const gitGuardFn = async () => ({ allowed: true, reason: 'test double' } as const);
const emptyLiveOwnersFn = async (): Promise<Map<string, LiveOwner[]>> => new Map();

function makeLockFake(): BlackboardLockClient {
  return {
    acquireLock: async () => true,
    updateHeartbeat: async () => true,
    releaseLock: async () => {},
  };
}

/** The fake coding worker: applies the edits ON DISK (the concurrent session's edits
 *  ride the same window, exactly like the incident), then reports success. */
function editingRunner(repo: string, edits: () => Promise<void>) {
  return async (): Promise<{ result: { success: boolean; output: string; exitCode: number | null }; worker: string }> => {
    await edits();
    return { result: { success: true, output: 'worker applied its edits', exitCode: 0 }, worker: 'zclaude' };
  };
}

async function editTargetAndStranger(repo: string): Promise<void> {
  await writeFile(join(repo, A_PATH), A_EDITED, 'utf8');
  await writeFile(join(repo, S_PATH), S_EDITED, 'utf8');
  await mkdir(join(repo, 'plans', 'other-briefs'), { recursive: true });
  await writeFile(join(repo, BRIEF_PATH), BRIEF_CONTENT, 'utf8');
}

async function readLastAuditRecord(): Promise<Record<string, any>> {
  const raw = await readFile(join(dir, 'self-improver-audit.jsonl'), 'utf8');
  const lines = raw.trim().split('\n');
  return JSON.parse(lines[lines.length - 1]);
}

// attemptCodeFix resolves the repo root via `git rev-parse --show-toplevel` from
// process.cwd() — chdir into the (realpath'd) temp repo for the duration of the call.
async function withCwd<T>(repo: string, fn: () => Promise<T>): Promise<T> {
  const originalCwd = process.cwd();
  process.chdir(repo);
  try {
    return await fn();
  } finally {
    process.chdir(originalCwd);
  }
}

// ---------------------------------------------------------------------------------------

describe('code-fixer stranger paths (2026-11-29 incident)', () => {
  it('(a) a reservation-covered stranger path is never reverted: S keeps its concurrent edit, the untracked brief survives, only the fix target is reverted', async () => {
    const repo = await createStrangerRepo();
    const proposal = await createDemoSkill(repo);
    const headBefore = (await gitOut(repo, ['rev-parse', 'HEAD'])).trim();
    const bb = makeLockFake();
    const readActiveFn = async (): Promise<Reservation[]> => [strangerReservation()];
    const runner = editingRunner(repo, () => editTargetAndStranger(repo));

    const result = await withCwd(repo, () => attemptCodeFix(proposal, evidence, {
      runner,
      blackboardFn: bb,
      recentActivityFn: async () => [],
      readActiveFn,
      readLiveOwnersFn: emptyLiveOwnersFn,
      withBuildLockFn,
      gitGuardFn,
    }));

    // The run is skipped as concurrent activity — NOT applied, NOT reverted-as-failed.
    assert.equal(result.outcome, 'code-fix-skipped-concurrent-activity');
    assert.match(result.reason, /stranger\.ts/);
    assert.match(result.reason, /plans\/other-briefs/);
    assert.match(result.reason, /left untouched/);

    // The stranger session's finished work survives BYTE-FOR-BYTE — tracked edit...
    assert.equal(await readFile(join(repo, S_PATH), 'utf8'), S_EDITED);
    // ...and the untracked file under the brand-new directory (never `git clean`-ed).
    assert.equal(await readFile(join(repo, BRIEF_PATH), 'utf8'), BRIEF_CONTENT);
    // The worker's own change to the fix target IS reverted to its committed content.
    assert.equal(await readFile(join(repo, A_PATH), 'utf8'), A_COMMITTED);
    // Nothing was committed (verification and commit never ran).
    assert.equal((await gitOut(repo, ['rev-parse', 'HEAD'])).trim(), headBefore);

    const record = await readLastAuditRecord();
    assert.equal(record.action, 'code-fix-skipped-concurrent-activity');
    assert.match(record.reason, /left untouched/);
    assert.deepEqual(record.files_changed, [A_PATH]);
    await rm(repo, { recursive: true, force: true }).catch(() => {});
  });

  it('(b) no reservation on the stranger file → the fix applies exactly as before (guards against over-blocking)', async () => {
    const repo = await createStrangerRepo();
    const proposal = await createDemoSkill(repo);
    const headBefore = (await gitOut(repo, ['rev-parse', 'HEAD'])).trim();
    const bb = makeLockFake();
    const readActiveFn = async (): Promise<Reservation[]> => [];
    const runner = editingRunner(repo, async () => {
      await writeFile(join(repo, RUN_PY_PATH), RUN_PY_EDITED, 'utf8');
    });

    const proposalWithTarget: DraftProposal = { ...proposal, code_target: RUN_PY_PATH };
    const result = await withCwd(repo, () => attemptCodeFix(proposalWithTarget, evidence, {
      runner,
      blackboardFn: bb,
      recentActivityFn: async () => [],
      readActiveFn,
      readLiveOwnersFn: emptyLiveOwnersFn,
      withBuildLockFn,
      gitGuardFn,
    }));

    // Today's success path is unchanged by the stranger partition when nothing is stranger-covered.
    assert.equal(result.outcome, 'applied-code-fix');
    assert.ok(result.commitHash, 'expected a real commit hash');
    assert.deepEqual(result.filesChanged, [RUN_PY_PATH]);
    assert.equal(await readFile(join(repo, RUN_PY_PATH), 'utf8'), RUN_PY_EDITED);
    assert.notEqual((await gitOut(repo, ['rev-parse', 'HEAD'])).trim(), headBefore);

    const record = await readLastAuditRecord();
    assert.equal(record.action, 'applied-code-fix');
    assert.deepEqual(record.files_changed, [RUN_PY_PATH]);
    await rm(repo, { recursive: true, force: true }).catch(() => {});
  });

  it('(c) a reservation read fault fails SAFE: nothing reverted — the fix target, the stranger edit and the brief all keep their edits', async () => {
    const repo = await createStrangerRepo();
    const proposal = await createDemoSkill(repo);
    const headBefore = (await gitOut(repo, ['rev-parse', 'HEAD'])).trim();
    const bb = makeLockFake();
    // Call 1 = the pre-flight gate (must pass so the worker runs); call 2 = the post-flight
    // stranger partition, which faults → fail SAFE (never guess and revert).
    let readCalls = 0;
    const readActiveFn = async (): Promise<Reservation[]> => {
      readCalls++;
      if (readCalls >= 2) throw new Error('reservations store unreadable (test fault)');
      return [];
    };
    const runner = editingRunner(repo, () => editTargetAndStranger(repo));

    const result = await withCwd(repo, () => attemptCodeFix(proposal, evidence, {
      runner,
      blackboardFn: bb,
      recentActivityFn: async () => [],
      readActiveFn,
      readLiveOwnersFn: emptyLiveOwnersFn,
      withBuildLockFn,
      gitGuardFn,
    }));

    assert.equal(readCalls, 2, 'expected the partition to be the second reservation read');
    assert.equal(result.outcome, 'code-fix-skipped-concurrent-activity');
    assert.match(result.reason, /Reservation read failed/);
    assert.match(result.reason, /left in place/);

    // NOTHING was reverted — every edit from both sessions stays on disk.
    assert.equal(await readFile(join(repo, A_PATH), 'utf8'), A_EDITED);
    assert.equal(await readFile(join(repo, S_PATH), 'utf8'), S_EDITED);
    assert.equal(await readFile(join(repo, BRIEF_PATH), 'utf8'), BRIEF_CONTENT);
    assert.equal((await gitOut(repo, ['rev-parse', 'HEAD'])).trim(), headBefore);

    const record = await readLastAuditRecord();
    assert.equal(record.action, 'code-fix-skipped-concurrent-activity');
    assert.match(record.reason, /Reservation read failed/);
    await rm(repo, { recursive: true, force: true }).catch(() => {});
  });

  it('(d) porcelain granularity: getWorkingTreePaths lists every untracked FILE, never a collapsed directory entry', async () => {
    const repo = await createStrangerRepo();
    await mkdir(join(repo, 'plans', 'other-briefs'), { recursive: true });
    await writeFile(join(repo, 'plans', 'other-briefs', 'brief.md'), BRIEF_CONTENT, 'utf8');
    await writeFile(join(repo, 'plans', 'other-briefs', 'notes.md'), '- note\n', 'utf8');
    // A second untracked directory whose name is churn-adjacent: the churn filter must
    // survive the -uall switch (pa/data/profile* is still never "dirty WIP").
    await mkdir(join(repo, 'pa', 'data'), { recursive: true });
    await writeFile(join(repo, 'pa', 'data', 'profile-cache.json'), '{}\n', 'utf8');

    const paths = await getWorkingTreePaths(realExec, repo);
    await rm(repo, { recursive: true, force: true }).catch(() => {});

    // Both FILES individually — never the '?? plans/other-briefs/' directory entry — and
    // the churn-class untracked file still filtered out.
    assert.deepEqual([...paths].sort(), ['plans/other-briefs/brief.md', 'plans/other-briefs/notes.md']);
  });
});
