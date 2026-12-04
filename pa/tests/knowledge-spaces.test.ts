// WP-2 (account-isolation W1): contract tests for the knowledge-spaces
// resolver (SPEC §3.1). This module is the ONE owner of the spaces layout —
// every other TS part must ask it — so these tests pin both the path math and
// the fail-closed tenant-id gate, plus the twin-regex invariant against
// topic_brains.py's _OPERATOR_BRAIN_KEY_RE that WP-3's guard relies on.
// Fictional tenant ids only (SPEC §14 placement rule).
//
// Red-first (SPEC S1): the module under test is reached through a COMPUTED
// dynamic import of its compiled dist path — tsc does not resolve computed
// specifiers at compile time, so on the pre-edit tree the build still succeeds
// and the red is an ASSERTION (missing exports), not a build break. Same
// pattern as ai221-convergence.test.ts's tryLoadAnswerAndResume.

import './test-env-guard.js';
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { pathToFileURL } from 'node:url';

// dist/tests -> worktree root (tests run against dist; __dirname is dist/tests).
const REPO = join(__dirname, '..', '..', '..');
const TOPIC_BRAINS_PY = join(REPO, 'pa', 'scripts', 'topic_brains.py');
const DIST_MODULE = join(REPO, 'pa', 'dist', 'src', 'lib', 'knowledge-spaces.js');

/** Load the compiled module. Computed specifier — tsc does not resolve this at
 *  compile time. A missing dist (pre-edit tree) yields an empty record so the
 *  export assertions below go red as assertions, never as import crashes. */
async function loadModule(): Promise<Record<string, unknown>> {
  if (!existsSync(DIST_MODULE)) return {};
  const href = pathToFileURL(DIST_MODULE).href;
  const mod = (await import(href)) as Record<string, unknown>;
  return mod;
}

/** Throwaway PA_HOME for the default-arg contract (pure path math — nothing
 *  under it is ever created by the resolver). Restores the previous value. */
function withPaHome<T>(home: string, fn: () => T): T {
  const prev = process.env.PA_HOME;
  process.env.PA_HOME = home;
  try {
    return fn();
  } finally {
    if (prev === undefined) delete process.env.PA_HOME;
    else process.env.PA_HOME = prev;
  }
}

function tempDir(label: string): string {
  return mkdtempSync(join(tmpdir(), `wp2-${label}-`));
}

function cleanup(dir: string): void {
  rmSync(dir, { recursive: true, force: true });
}

describe('knowledge-spaces resolver (SPEC §3.1)', () => {
  it('exports the contract surface (S1 red-first probe)', async () => {
    const m = await loadModule();
    for (const fn of [
      'spacesRoot',
      'commonSpaceDir',
      'memberSpaceDir',
      'approvalsStorePath',
      'approvalAsksPath',
      'proposalsDir',
      'memberReachEnv',
    ]) {
      assert.equal(typeof m[fn], 'function', `export ${fn} must be a function`);
    }
    assert.equal(m.SPACES_DIR, 'spaces');
    assert.equal(m.COMMON_DIR, 'common');
    assert.equal(m.MEMBERS_DIR, 'members');
    assert.equal(m.MEMBER_SPACE_ENV, 'PA_MEMBER_SPACE_DIR');
    assert.equal(m.COMMON_SPACE_ENV, 'PA_COMMON_SPACE_DIR');
    assert.ok(m.MEMBER_SPACE_TENANT_RE instanceof RegExp, 'MEMBER_SPACE_TENANT_RE must be a RegExp');
    assert.ok(m.OPERATOR_BRAIN_DIR_RE instanceof RegExp, 'OPERATOR_BRAIN_DIR_RE must be a RegExp');
  });

  it('path functions resolve the layout from the PA_HOME default arg AND an explicit root (pure — create nothing)', async () => {
    const m = await loadModule();
    const spacesRoot = m.spacesRoot as (home?: string) => string;
    const commonSpaceDir = m.commonSpaceDir as (root?: string) => string;
    const memberSpaceDir = m.memberSpaceDir as (tenantId: string, root?: string) => string | null;
    const approvalsStorePath = m.approvalsStorePath as (root?: string) => string;
    const approvalAsksPath = m.approvalAsksPath as (root?: string) => string;
    const proposalsDir = m.proposalsDir as (root?: string) => string;

    const home = tempDir('home');
    try {
      withPaHome(home, () => {
        // Default args resolve off PA_HOME.
        assert.equal(spacesRoot(), join(home, 'spaces'));
        assert.equal(commonSpaceDir(), join(home, 'spaces', 'common'));
        assert.equal(memberSpaceDir('t-12'), join(home, 'spaces', 'members', 't-12'));
        assert.equal(approvalsStorePath(), join(home, 'spaces', 'approvals.json'));
        assert.equal(approvalAsksPath(), join(home, 'spaces', 'approval-asks.json'));
        assert.equal(proposalsDir(), join(home, 'spaces', 'proposals'));
        // Path math is pure: the resolver never creates the layout implicitly.
        assert.equal(existsSync(join(home, 'spaces')), false, 'spacesRoot() must not mkdir');
      });

      // Explicit root: every path fn's `root` parameter IS the spaces root
      // (default arg spacesRoot()), so composes one level below it.
      const root = spacesRoot(join(home, 'explicit-root'));
      assert.equal(root, join(home, 'explicit-root', 'spaces'));
      assert.equal(commonSpaceDir(root), join(root, 'common'));
      assert.equal(memberSpaceDir('t-100', root), join(root, 'members', 't-100'));
      assert.equal(approvalsStorePath(root), join(root, 'approvals.json'));
      assert.equal(approvalAsksPath(root), join(root, 'approval-asks.json'));
      assert.equal(proposalsDir(root), join(root, 'proposals'));
    } finally {
      cleanup(home);
    }
  });

  it('memberSpaceDir fails closed: malformed tenant ids return null', async () => {
    const m = await loadModule();
    const memberSpaceDir = m.memberSpaceDir as (tenantId: string, root?: string) => string | null;
    const root = tempDir('badids');
    try {
      for (const bad of ['t-', 't-1a', '../x', '']) {
        assert.equal(
          memberSpaceDir(bad, root),
          null,
          `memberSpaceDir(${JSON.stringify(bad)}) must be null`
        );
      }
      // Malformed ids never touch the filesystem.
      assert.equal(existsSync(join(root, 'members')), false);
    } finally {
      cleanup(root);
    }
  });

  it('memberReachEnv returns the env pair and creates ONLY the member dir (never common)', async () => {
    const m = await loadModule();
    const memberReachEnv = m.memberReachEnv as (
      tenantId: string,
      root?: string
    ) => { PA_MEMBER_SPACE_DIR: string; PA_COMMON_SPACE_DIR: string } | null;
    const MEMBER_SPACE_ENV = m.MEMBER_SPACE_ENV as string;
    const COMMON_SPACE_ENV = m.COMMON_SPACE_ENV as string;

    const home = tempDir('reach');
    const root = join(home, 'sr');
    try {
      const res = memberReachEnv('t-200', root);
      const memberDir = join(root, 'members', 't-200');
      const commonDir = join(root, 'common');
      assert.deepEqual(res, { PA_MEMBER_SPACE_DIR: memberDir, PA_COMMON_SPACE_DIR: commonDir });
      assert.deepEqual(Object.keys(res ?? {}), [MEMBER_SPACE_ENV, COMMON_SPACE_ENV]);
      assert.equal(existsSync(memberDir), true, 'member dir must be created');
      assert.equal(existsSync(commonDir), false, 'common dir is publisher-owned — never created here');
    } finally {
      cleanup(home);
    }
  });

  it('memberReachEnv returns null for a malformed id and creates nothing', async () => {
    const m = await loadModule();
    const memberReachEnv = m.memberReachEnv as (
      tenantId: string,
      root?: string
    ) => { PA_MEMBER_SPACE_DIR: string; PA_COMMON_SPACE_DIR: string } | null;
    const root = tempDir('reach-bad');
    try {
      assert.equal(memberReachEnv('../x', root), null);
      assert.equal(memberReachEnv('t-1a', root), null);
      assert.equal(existsSync(join(root, 'members')), false);
    } finally {
      cleanup(root);
    }
  });

  it('memberReachEnv returns null when mkdir throws (root points at a FILE)', async () => {
    const m = await loadModule();
    const memberReachEnv = m.memberReachEnv as (
      tenantId: string,
      root?: string
    ) => { PA_MEMBER_SPACE_DIR: string; PA_COMMON_SPACE_DIR: string } | null;
    const home = tempDir('reach-throw');
    const fileRoot = join(home, 'root-is-a-file');
    try {
      writeFileSync(fileRoot, 'not a directory');
      // mkdirSync under a file path throws ENOTDIR — must surface as null,
      // never as a throw ("no function throws", SPEC §3.1).
      assert.equal(memberReachEnv('t-300', fileRoot), null);
    } finally {
      cleanup(home);
    }
  });

  it('OPERATOR_BRAIN_DIR_RE accepts only the bare operator brain grammar', async () => {
    const m = await loadModule();
    const re = m.OPERATOR_BRAIN_DIR_RE as RegExp;
    for (const ok of ['0_5', '-100_7']) {
      assert.equal(re.test(ok), true, `must accept ${JSON.stringify(ok)}`);
    }
    for (const bad of ['0_5.t-123', '-100_7.t-9', '0_5.t-', '0_5.bak', 'x_5']) {
      assert.equal(re.test(bad), false, `must reject ${JSON.stringify(bad)}`);
    }
  });

  it('source pin: OPERATOR_BRAIN_DIR_RE equals topic_brains.py _OPERATOR_BRAIN_KEY_RE', async () => {
    const m = await loadModule();
    const re = m.OPERATOR_BRAIN_DIR_RE as RegExp;
    const py = readFileSync(TOPIC_BRAINS_PY, 'utf8');
    const match = py.match(/_OPERATOR_BRAIN_KEY_RE\s*=\s*re\.compile\(r'([^']*)'\)/);
    assert.ok(match, '_OPERATOR_BRAIN_KEY_RE definition not found in topic_brains.py');
    assert.equal(
      match[1],
      re.source,
      'topic_brains.py _OPERATOR_BRAIN_KEY_RE and knowledge-spaces OPERATOR_BRAIN_DIR_RE must be the same pattern'
    );
  });
});
