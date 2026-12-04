import { describe, it, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'child_process';
import { readFile } from 'fs/promises';
import { readFileSync, existsSync } from 'fs';
import { join, normalize } from 'path';
import { parse as parseYaml } from 'yaml';
import { createTempPaHome, createTempConfig, cleanup } from './helpers.js';
import { initCommand } from '../src/commands/init.js';
import { configPath } from '../src/paths.js';
import { parseGitWorkflow } from '../src/config.js';
import { checkGitWorkflowAllowed } from '../src/lib/git-guard.js';
import { resolveRepoRoot, repoRootFromModule } from '../src/lib/git-root.js';
import type { PaConfig } from '../src/types.js';

let tempDir: string;

beforeEach(async () => {
  tempDir = await createTempPaHome();
});

afterEach(async () => {
  await cleanup(tempDir);
});

// Resolves correctly whether running compiled in pa/dist/tests or source in pa/tests.
const repoRoot = join(__dirname.includes('dist') ? join(__dirname, '..', '..', '..') : join(__dirname, '..', '..'));

describe('parseGitWorkflow', () => {
  it('undefined → undefined', () => {
    assert.strictEqual(parseGitWorkflow(undefined), undefined);
  });

  it('null → undefined', () => {
    assert.strictEqual(parseGitWorkflow(null), undefined);
  });

  it('{enabled:false} → {enabled:false}', () => {
    assert.deepEqual(parseGitWorkflow({ enabled: false }), { enabled: false });
  });

  it('{enabled:true} → {enabled:true}', () => {
    assert.deepEqual(parseGitWorkflow({ enabled: true }), { enabled: true });
  });

  it('{enabled:"yes"} → undefined (warn-and-skip)', () => {
    assert.strictEqual(parseGitWorkflow({ enabled: 'yes' }), undefined);
  });

  it('[] → undefined (array is not a mapping)', () => {
    assert.strictEqual(parseGitWorkflow([]), undefined);
  });

  it('{} → undefined (no enabled field)', () => {
    assert.strictEqual(parseGitWorkflow({}), undefined);
  });

  it('{enabled:true, commit:"bogus"} → {enabled:true} (invalid commit dropped with a warn)', () => {
    assert.deepEqual(parseGitWorkflow({ enabled: true, commit: 'bogus' }), { enabled: true });
  });

  it('{enabled:false, push:true} → {enabled:false, push:true} (boolean push passes through, pushcad 2026-11-18)', () => {
    assert.deepEqual(parseGitWorkflow({ enabled: false, push: true }), { enabled: false, push: true });
  });

  it('{enabled:true, push:"yes"} → {enabled:true} (non-boolean push warns and is dropped)', () => {
    assert.deepEqual(parseGitWorkflow({ enabled: true, push: 'yes' }), { enabled: true });
    assert.deepEqual(parseGitWorkflow({ enabled: true, push: 'bogus' }), { enabled: true });
    assert.deepEqual(parseGitWorkflow({ enabled: true, push: 1 }), { enabled: true });
  });

  it('{enabled:true, report:"bogus"} → {enabled:true} (invalid report dropped with a warn)', () => {
    assert.deepEqual(parseGitWorkflow({ enabled: true, report: 'bogus' }), { enabled: true });
  });

  it('{enabled:true, report_thread:4084} → {enabled:true} (the retired report_thread key is ignored outright)', () => {
    // RETIRED 2026-11-18 (strays wave): the summary/full report thread id was a
    // telegram-era routing artifact — the report posts to the resolved alerts
    // surface with no thread override. Any legacy `report_thread:` row is
    // neither validated nor carried through.
    assert.deepEqual(parseGitWorkflow({ enabled: true, report_thread: 4084 }), { enabled: true });
    assert.deepEqual(parseGitWorkflow({ enabled: true, report_thread: 4084.5 }), { enabled: true });
    assert.deepEqual(parseGitWorkflow({ enabled: true, report_thread: 'abc' }), { enabled: true });
    assert.deepEqual(parseGitWorkflow({ enabled: true, report_thread: -1 }), { enabled: true });
  });

  it('all-valid round-trip: every live key parses (no undefined keys attached)', () => {
    // `push` is a live boolean knob again (pushcad 2026-11-18, default false);
    // `report_thread` (retired 2026-11-18, strays wave) is neither validated nor
    // carried through — a legacy row for it drops without surfacing.
    assert.deepEqual(
      parseGitWorkflow({ enabled: true, commit: 'end_of_day', report: 'summary' }),
      { enabled: true, commit: 'end_of_day', report: 'summary' },
    );
    assert.deepEqual(
      parseGitWorkflow({ enabled: false, commit: 'manual', report: 'full' }),
      { enabled: false, commit: 'manual', report: 'full' },
    );
    assert.deepEqual(
      parseGitWorkflow({ enabled: true, commit: 'end_of_day', push: 'end_of_day', report: 'quiet' }),
      { enabled: true, commit: 'end_of_day', report: 'quiet' },
      'a legacy non-boolean `push: end_of_day` must not resurface',
    );
  });

  it('cadence keys parse per-field without enabled (absent enabled = auto)', () => {
    assert.deepEqual(parseGitWorkflow({ commit: 'manual' }), { commit: 'manual' });
    assert.equal(
      parseGitWorkflow({ report_thread: 4084 }),
      undefined,
      'the retired report_thread key alone parses to nothing',
    );
  });
});

describe('checkGitWorkflowAllowed — config half', () => {
  it('git_workflow.enabled:false → allowed:false, reason mentions git_workflow', async () => {
    await createTempConfig(tempDir, [], { git_workflow: { enabled: false } });
    const result = await checkGitWorkflowAllowed({
      isInsideWorkTreeFn: async () => true,
    });
    assert.strictEqual(result.allowed, false);
    assert.ok(result.reason.match(/git_workflow/), `reason should mention git_workflow: ${result.reason}`);
  });

  it('config WITHOUT git_workflow block → allowed:true (legacy)', async () => {
    await createTempConfig(tempDir, []);
    const result = await checkGitWorkflowAllowed({
      isInsideWorkTreeFn: async () => true,
    });
    assert.strictEqual(result.allowed, true);
    assert.ok(result.reason.match(/legacy config|opted in/), `reason should mention legacy: ${result.reason}`);
  });

  it('loadConfigFn that throws → allowed:false, reason mentions config', async () => {
    const result = await checkGitWorkflowAllowed({
      loadConfigFn: async () => { throw new Error('simulated config error'); },
      isInsideWorkTreeFn: async () => true,
    });
    assert.strictEqual(result.allowed, false);
    assert.ok(result.reason.match(/config.yaml unreadable/), `reason should mention config: ${result.reason}`);
  });
});

describe('checkGitWorkflowAllowed — work-tree half', () => {
  it('isInsideWorkTreeFn returns false → allowed:false, reason mentions work tree', async () => {
    await createTempConfig(tempDir, []);
    const result = await checkGitWorkflowAllowed({
      isInsideWorkTreeFn: async () => false,
    });
    assert.strictEqual(result.allowed, false);
    assert.ok(result.reason.match(/work tree/i), `reason should mention work tree: ${result.reason}`);
  });

  it('isInsideWorkTreeFn that throws → allowed:false (catch path)', async () => {
    await createTempConfig(tempDir, []);
    const result = await checkGitWorkflowAllowed({
      isInsideWorkTreeFn: async () => { throw new Error('git command failed'); },
    });
    assert.strictEqual(result.allowed, false);
    assert.ok(result.reason.match(/work tree/i), `reason should mention work tree: ${result.reason}`);
  });
});

describe('checkGitWorkflowAllowed — allowed path', () => {
  it('config without block + inside work tree → allowed:true', async () => {
    await createTempConfig(tempDir, []);
    const result = await checkGitWorkflowAllowed({
      isInsideWorkTreeFn: async () => true,
    });
    assert.strictEqual(result.allowed, true);
    assert.ok(result.reason.match(/opted in.*work tree/i), `reason should mention both conditions: ${result.reason}`);
  });
});

describe('checkGitWorkflowAllowed — repo-root resolution (AI-399)', () => {
  it('no opts.cwd: the work-tree probe runs against the module-resolved pa repo root, never bare process.cwd()', async () => {
    await createTempConfig(tempDir, []);
    const probed: string[] = [];
    const result = await checkGitWorkflowAllowed({
      isInsideWorkTreeFn: async (cwd) => { probed.push(cwd); return true; },
    });
    assert.strictEqual(result.allowed, true);
    // Resolves correctly whether running compiled in pa/dist/tests or source in pa/tests.
    const expectedRoot = await repoRootFromModule(join(__dirname, '..', 'src', 'lib', 'git-guard.ts'));
    // the root resolver hands out the platform spelling (git prints forward slashes on Windows)
    assert.deepEqual(probed, [normalize(expectedRoot)],
      `the default cwd must be the pa repo root, not process.cwd() (${process.cwd()})`);
  });

  it('repo-root resolution failure → DISTINCT guard-error class, allowed:false, probe never runs', async () => {
    await createTempConfig(tempDir, []);
    let probed = 0;
    const result = await checkGitWorkflowAllowed({
      repoRootFn: async () => { throw new Error('simulated resolution failure'); },
      isInsideWorkTreeFn: async () => { probed++; return true; },
    });
    assert.strictEqual(result.allowed, false);
    assert.strictEqual(result.kind, 'guard-error', `expected the distinct class, got: ${result.reason}`);
    assert.ok(result.reason.includes('guard-error'), result.reason);
    assert.strictEqual(probed, 0, 'a resolution failure must short-circuit before the work-tree probe');
  });

  it('explicit opts.cwd still overrides the module-resolved root (repoRootFn untouched)', async () => {
    await createTempConfig(tempDir, []);
    const probed: string[] = [];
    await checkGitWorkflowAllowed({
      cwd: 'D:/some/explicit/path',
      isInsideWorkTreeFn: async (cwd) => { probed.push(cwd); return true; },
      repoRootFn: async () => { throw new Error('must not be called when opts.cwd is set'); },
    });
    assert.deepEqual(probed, ['D:/some/explicit/path']);
  });
});

describe('checkGitWorkflowAllowed — real git integration', () => {
  it('actual repo checkout + legacy config → allowed:true', async (t) => {
    let repoRootPath: string;
    try {
      repoRootPath = await resolveRepoRoot(join(__dirname, '..'));
    } catch (err: any) {
      t.skip('no git checkout: ' + err.message);
      return;
    }

    await createTempConfig(tempDir, []);
    const loadConfigFn = async (): Promise<PaConfig> => {
      const configContent = await readFile(configPath(), 'utf8');
      return parseYaml(configContent);
    };

    const result = await checkGitWorkflowAllowed({
      cwd: repoRootPath,
      loadConfigFn,
      isInsideWorkTreeFn: async () => true,
    });
    assert.strictEqual(result.allowed, true);
  });
});

describe('checkGitWorkflowAllowed — AI-243 claims gate', () => {
  const future = new Date(Date.now() + 30 * 60 * 1000).toISOString();
  const past = new Date(Date.now() - 60 * 1000).toISOString();
  const mkRes = (over: Partial<import('../src/lib/reservations.js').Reservation>) => ({
    id: 'r-test0001',
    paths: ['docs/claimed.md'],
    session: 'other-session',
    note: 'foreign work in progress',
    claimedAt: past,
    expiresAt: future,
    ...over,
  });
  const baseOpts = {
    isInsideWorkTreeFn: async () => true,
    stagedPathsFn: async () => ['docs/claimed.md', 'pa/src/x.ts'] as string[] | null,
  };

  it('staged path under a FOREIGN ACTIVE reservation → allowed:false, holder named', async () => {
    await createTempConfig(tempDir, []);
    const result = await checkGitWorkflowAllowed({
      ...baseOpts,
      claimsCheck: { session: 'my-session' },
      readActiveFn: async () => [mkRes({})],
    });
    assert.strictEqual(result.allowed, false);
    assert.ok(result.reason.includes('other-session'), `reason should name the holder: ${result.reason}`);
    assert.ok(result.reason.includes('docs/claimed.md'), `reason should name the path: ${result.reason}`);
    assert.strictEqual(result.claimBlocks?.length, 1);
    assert.strictEqual(result.claimBlocks?.[0].path, 'docs/claimed.md');
  });

  it('directory reservation covers a staged path beneath it', async () => {
    await createTempConfig(tempDir, []);
    const result = await checkGitWorkflowAllowed({
      ...baseOpts,
      stagedPathsFn: async () => ['docs/claimed.md'],
      claimsCheck: { session: 'my-session' },
      readActiveFn: async () => [mkRes({ paths: ['docs'] })],
    });
    assert.strictEqual(result.allowed, false);
  });

  it('EXPIRED reservation → allowed:true', async () => {
    await createTempConfig(tempDir, []);
    const result = await checkGitWorkflowAllowed({
      ...baseOpts,
      claimsCheck: {},
      readActiveFn: async () => [mkRes({ expiresAt: past })],
    });
    assert.strictEqual(result.allowed, true);
  });

  it('OWN-session reservation → allowed:true (wave exception)', async () => {
    await createTempConfig(tempDir, []);
    const result = await checkGitWorkflowAllowed({
      ...baseOpts,
      claimsCheck: { session: 'ai243-commit-gate' },
      readActiveFn: async () => [mkRes({ session: 'ai243-commit-gate' })],
    });
    assert.strictEqual(result.allowed, true);
  });

  it('--path mode checks named paths, not the index (wave pathspec commit)', async () => {
    await createTempConfig(tempDir, []);
    // Foreign claim covers the staged 'docs/claimed.md', but the caller's
    // pathspec commit targets only its own file — index contents are ignored.
    const result = await checkGitWorkflowAllowed({
      ...baseOpts,
      claimsCheck: { paths: ['pa/src/x.ts'], session: 'my-session' },
      readActiveFn: async () => [mkRes({})],
    });
    assert.strictEqual(result.allowed, true);
  });

  it('--path mode blocks a named path under a foreign claim', async () => {
    await createTempConfig(tempDir, []);
    const result = await checkGitWorkflowAllowed({
      ...baseOpts,
      claimsCheck: { paths: ['docs/claimed.md'], session: 'my-session' },
      readActiveFn: async () => [mkRes({})],
    });
    assert.strictEqual(result.allowed, false);
    assert.ok(result.reason.includes('other-session'));
  });

  it('@-prefixed logical reservations never match file paths', async () => {
    await createTempConfig(tempDir, []);
    const result = await checkGitWorkflowAllowed({
      ...baseOpts,
      stagedPathsFn: async () => ['build/output.js'],
      claimsCheck: {},
      readActiveFn: async () => [mkRes({ paths: ['@build'] })],
    });
    assert.strictEqual(result.allowed, true);
  });

  it('no reservations file → allowed:true (real readActive, empty store)', async () => {
    await createTempConfig(tempDir, []);
    // No reservations.json written into tempDir — readActive treats the
    // missing store as "no reservations".
    const result = await checkGitWorkflowAllowed({
      ...baseOpts,
      claimsCheck: {},
    });
    assert.strictEqual(result.allowed, true);
  });

  it('unenumerable index (git failure) → allowed:false (fail closed)', async () => {
    await createTempConfig(tempDir, []);
    const result = await checkGitWorkflowAllowed({
      ...baseOpts,
      stagedPathsFn: async () => null,
      claimsCheck: {},
      readActiveFn: async () => [],
    });
    assert.strictEqual(result.allowed, false);
    assert.ok(result.reason.match(/staged index/i), `reason should mention the index: ${result.reason}`);
  });

  it('paths: [] (explicit empty) falls back to the staged index — never a vacuous pass', async () => {
    await createTempConfig(tempDir, []);
    // The documented contract is "omitted/empty → the whole staged index".
    // An explicit empty list must NOT check nothing: the staged 'docs/claimed.md'
    // under a foreign active reservation still refuses.
    const result = await checkGitWorkflowAllowed({
      ...baseOpts,
      claimsCheck: { paths: [], session: 'my-session' },
      readActiveFn: async () => [mkRes({})],
    });
    assert.strictEqual(result.allowed, false);
    assert.ok(result.reason.includes('other-session'), `reason should name the holder: ${result.reason}`);
  });

  it('claims gate not requested → legacy verdict unchanged (staged claims ignored)', async () => {
    await createTempConfig(tempDir, []);
    const result = await checkGitWorkflowAllowed({
      ...baseOpts,
      readActiveFn: async () => [mkRes({})],
    });
    assert.strictEqual(result.allowed, true);
  });
});

describe('checkGitWorkflowAllowed — dead-holder claims sweep (2026-10-29 incident)', () => {
  // The incident: a FINISHED session's reservation (recorded pid dead) sat out
  // its 45-minute TTL and the commit gate deferred a legitimate commit with no
  // way to clear it. The gate must run the canonical dead-holder sweep before
  // reading the blocking set — and these three are the can-fail pair plus the
  // scope guard: dead holder passes, live holder blocks, pid-less row keeps
  // today's fail-closed behaviour.
  const gateFor = (session: string) => ({
    isInsideWorkTreeFn: async () => true,
    stagedPathsFn: async () => ['docs/claimed.md', 'pa/src/x.ts'] as string[] | null,
    claimsCheck: { paths: ['docs/claimed.md'], session },
  });
  const deadPid = (): number => {
    const child = spawnSync(process.execPath, ['-e', 'process.exit(0)']);
    return child.pid!;
  };

  it('a DEAD holder does not block — the gate proceeds AND the stale row is released (ledger reason dead-owner)', async () => {
    await createTempConfig(tempDir, []);
    const { claim, readActive, readReleasedSince } = await import('../src/lib/reservations.js');
    await claim({
      paths: ['docs/claimed.md'],
      session: 'claude@demo-repo#3280880516',
      note: 'session finished, row left behind',
      pid: deadPid(),
    });
    assert.equal((await readActive()).length, 1, 'fixture: the row is active before the gate runs');

    const result = await checkGitWorkflowAllowed(gateFor('my-session'));
    assert.strictEqual(result.allowed, true, `a dead holder must not block the commit gate: ${result.reason}`);
    assert.equal((await readActive()).length, 0, 'the stale row must be RELEASED, not merely ignored here');
    const ledger = await readReleasedSince(Date.now() - 60_000);
    assert.equal(ledger.length, 1, 'the release lands in the ledger');
    assert.equal(ledger[0].reason, 'dead-owner', 'with the dead-owner audit reason');
  });

  it('a LIVE holder still blocks — the gate refuses and names the holder', async () => {
    await createTempConfig(tempDir, []);
    const { claim } = await import('../src/lib/reservations.js');
    await claim({
      paths: ['docs/claimed.md'],
      session: 'claude@demo-repo#live-holder',
      note: 'genuinely working',
      pid: process.pid,
    });
    const result = await checkGitWorkflowAllowed(gateFor('my-session'));
    assert.strictEqual(result.allowed, false, 'a live holder is the whole point — it must keep blocking');
    assert.ok(result.reason.includes('claude@demo-repo#live-holder'), result.reason);
    assert.strictEqual(result.claimBlocks?.length, 1);
  });

  it('a MISSING pid keeps today\'s fail-closed behaviour — the row blocks and is NOT swept', async () => {
    await createTempConfig(tempDir, []);
    const { claim, readActive } = await import('../src/lib/reservations.js');
    await claim({
      paths: ['docs/claimed.md'],
      session: 'old-style-manual-claim',
      note: 'pre-AI-255 row, no owner pid',
    });
    const result = await checkGitWorkflowAllowed(gateFor('my-session'));
    assert.strictEqual(result.allowed, false, 'a pid-less row must keep blocking until TTL (fail closed)');
    assert.equal((await readActive()).length, 1, 'the pid-less row must not be swept');
  });
});

describe('checkGitWorkflowAllowed — AI-330 secondary does not block (can-fail red→green)', () => {
  const future = new Date(Date.now() + 30 * 60_1000).toISOString();
  const past = new Date(Date.now() - 60 * 1000).toISOString();
  const mkSecondary = (over: Partial<import('../src/lib/reservations.js').Reservation>) => ({
    id: 'r-sec0001',
    paths: ['docs/claimed.md'],
    session: 'secondary-session',
    note: 'coexisting intent',
    claimedAt: past,
    expiresAt: future,
    secondaryOf: 'r-pri0001',
    ...over,
  });
  const baseOpts = {
    isInsideWorkTreeFn: async () => true,
    stagedPathsFn: async () => ['docs/claimed.md', 'pa/src/x.ts'] as string[] | null,
  };

   it('a secondary reservation from another session does NOT block the primary owner\'s commit', async () => {
    await createTempConfig(tempDir, []);
    // Without the git-guard fix, `foreign` includes secondary claims and the
    // commit is refused (red). With the fix, secondary claims are filtered out
    // of `foreign` and the commit passes (green) — as long as the primary
    // owner isn't blocked by a *primary* reservation.
    const result = await checkGitWorkflowAllowed({
      ...baseOpts,
      claimsCheck: { paths: ['docs/claimed.md'], session: 'my-session' },
      readActiveFn: async () => [mkSecondary({})],
    });
    assert.strictEqual(result.allowed, true,
      `a secondary claim must NOT block: ${result.reason}`);
    assert.deepEqual(result.claimBlocks, undefined, 'no claim blocks should be populated for a secondary');
  });

  it('a secondary reservation coexisting with a PRIMARY still lets the primary owner commit (full can-fail)', async () => {
    await createTempConfig(tempDir, []);
    const mkPrimary = (over: Partial<import('../src/lib/reservations.js').Reservation>) => ({
      id: 'r-pri0001',
      paths: ['docs/claimed.md'],
      session: 'primary-session',
      note: 'primary work',
      claimedAt: past,
      expiresAt: future,
      ...over,
    });
    // Primary blocks foreign sessions but NOT its own owner.
    const asForeigner = await checkGitWorkflowAllowed({
      ...baseOpts,
      claimsCheck: { paths: ['docs/claimed.md'], session: 'invader' },
      readActiveFn: async () => [mkPrimary({}), mkSecondary({})],
    });
    assert.strictEqual(asForeigner.allowed, false, 'a primary reservation still blocks a foreign session');

    // Primary owner commits on its own path — secondary present but ignored.
    const asOwner = await checkGitWorkflowAllowed({
      ...baseOpts,
      claimsCheck: { paths: ['docs/claimed.md'], session: 'primary-session' },
      readActiveFn: async () => [mkPrimary({}), mkSecondary({})],
    });
    assert.strictEqual(asOwner.allowed, true,
      `the primary owner must commit freely even with a secondary coexisting: ${asOwner.reason}`);
  });
});

describe('Scaffold drift — init and config files', () => {
  it('initCommand scaffolds git_workflow.enabled:false', async () => {
    await initCommand();
    const configContent = await readFile(configPath(), 'utf8');
    const config = parseYaml(configContent);
    assert.deepEqual(config.git_workflow, { enabled: false }, 'init should scaffold git_workflow with enabled:false');
  });

  it('config.example.yaml contains git_workflow with enabled:false', () => {
    const configExamplePath = join(repoRoot, 'config.example.yaml');
    if (!existsSync(configExamplePath)) {
      return; // Skip if file doesn't exist (may not exist in all environments)
    }
    const content = readFileSync(configExamplePath, 'utf8').replace(/\r\n/g, '\n');
    assert.ok(content.includes('git_workflow:'), 'config.example.yaml should mention git_workflow');
    assert.ok(content.includes('enabled: false'), 'config.example.yaml should have enabled: false');
    const config = parseYaml(content);
    assert.strictEqual(config.git_workflow?.enabled, false, 'config.example.yaml git_workflow.enabled should be false');
  });

  it('examples/config.yaml.example contains git_workflow with enabled:false', () => {
    const exampleConfigPath = join(repoRoot, 'examples', 'config.yaml.example');
    if (!existsSync(exampleConfigPath)) {
      return; // Skip if file doesn't exist (may not exist in all environments)
    }
    // Normalize CRLF: on Windows checkouts the file carries \r line endings and a
    // raw slice parses `enabled: false\r` as the STRING 'false\r' (PR #33 CI, 2026-08-31).
    const content = readFileSync(exampleConfigPath, 'utf8').replace(/\r\n/g, '\n');
    assert.ok(content.includes('git_workflow:'), 'examples/config.yaml.example should mention git_workflow');
    assert.ok(content.includes('enabled: false'), 'examples/config.yaml.example should have enabled: false');
    // Parse only from git_workflow: through next blank line (to handle commented demo blocks)
    const lines = content.split('\n');
    const gitWorkflowLineIndex = lines.findIndex((l) => l.trim().startsWith('git_workflow:'));
    assert.ok(gitWorkflowLineIndex >= 0, 'should find git_workflow: line');
    // Find the next blank line (empty line) after git_workflow:
    let blankLineIndex = gitWorkflowLineIndex + 1;
    while (blankLineIndex < lines.length && lines[blankLineIndex].trim() !== '') {
      blankLineIndex++;
    }
    const slice = lines.slice(gitWorkflowLineIndex, blankLineIndex).join('\n');
    const sliceConfig = parseYaml(slice);
    assert.strictEqual(sliceConfig.git_workflow?.enabled, false, 'examples/config.yaml.example git_workflow.enabled should be false');
  });
});

describe('Skill-text presence', () => {
  it('update-brain/skill.md contains pa git-guard and file-only', async () => {
    const skillPath = join(repoRoot, 'examples', 'skills', 'update-brain', 'skill.md');
    const content = await readFile(skillPath, 'utf8');
    assert.ok(content.includes('node "$root/pa/dist/bin/pa.js" git-guard'), 'update-brain should invoke pa git-guard');
    assert.ok(content.includes('file-only'), 'update-brain should mention file-only mode');
  });

  it('self-improver/skill.md contains pa git-guard', async () => {
    const skillPath = join(repoRoot, 'examples', 'skills', 'self-improver', 'skill.md');
    const content = await readFile(skillPath, 'utf8');
    assert.ok(content.includes('pa git-guard'), 'self-improver should mention pa git-guard');
  });
});
