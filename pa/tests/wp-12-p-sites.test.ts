/**
 * WP-12 (restructure 5.7 step 3): P-class call sites default to profileRoot().
 * Each site is driven through its real exported seam. Two-root mode
 * (PA_PROFILE_ROOT set) must resolve to P; single mode must resolve to the
 * framework checkout exactly as repoRootFromModule did.
 */
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, writeFileSync, realpathSync, rmSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

// This suite pins the configured offset its clock points were chosen against
// (+05:30): the src reads PA_TZ_OFFSET_MINUTES at call time, so both sides
// must agree. node --test gives each file its own process — nothing to restore.
process.env.PA_TZ_OFFSET_MINUTES = '330';

import { resetRootsCacheForTests, frameworkRoot } from '../src/lib/roots.js';
import { overlayDir, catalogDir } from '../src/lib/integrations/catalog.js';
import { claudeSkillsDir } from '../src/lib/integrations/stubs.js';
import { repoHasBacklogDefault } from '../src/lib/maintenance/jobs/routing-policy-cycle.js';
import { runDailyRecon } from '../src/lib/maintenance/jobs/daily-recon.js';
import { selfImproverRepoRoot } from '../src/self-improver.js';
import { docsLintCommand } from '../src/commands/docs-lint.js';

let base: string;
let P: string;
let F: string;
const KEYS = ['PA_HOME', 'PA_PROFILE_ROOT', 'PA_INTEGRATIONS_OVERLAY_DIR', 'PA_INTEGRATIONS_CATALOG_DIR', 'PA_CLAUDE_SKILLS_DIR'];

async function mode<T>(two: boolean, fn: () => Promise<T>): Promise<T> {
  const saved: Record<string, string | undefined> = {};
  for (const k of KEYS) { saved[k] = process.env[k]; delete process.env[k]; }
  process.env.PA_HOME = join(base, 'home');
  if (two) process.env.PA_PROFILE_ROOT = P;
  resetRootsCacheForTests();
  try { return await fn(); } finally {
    for (const k of KEYS) { if (saved[k] === undefined) delete process.env[k]; else process.env[k] = saved[k]; }
    resetRootsCacheForTests();
  }
}

before(async () => {
  base = realpathSync.native(mkdtempSync(join(tmpdir(), 'wp12-')));
  mkdirSync(join(base, 'home'));
  P = join(base, 'profile');
  mkdirSync(join(P, 'backlog'), { recursive: true });
  assert.equal(spawnSync('git', ['init', '-q'], { cwd: P }).status, 0);
  writeFileSync(join(P, 'pa-profile.json'), JSON.stringify({ kind: 'profile', contract: 1, profile: 'work', backlog_prefix: 'WK' }));
  resetRootsCacheForTests();
  F = await frameworkRoot(__filename);
  assert.notEqual(F, P);
});
after(() => { rmSync(base, { recursive: true, force: true }); });

test('integrations catalog: overlay dir follows P, shipped catalog stays in F', async () => {
  await mode(true, async () => {
    assert.equal(overlayDir(), join(P, 'inventory', 'integrations-private'));
    assert.equal(catalogDir(), join(F, 'pa', 'integrations', 'catalog'));
  });
  await mode(false, async () => {
    assert.equal(overlayDir(), join(F, 'inventory', 'integrations-private'));
    assert.equal(catalogDir(), join(F, 'pa', 'integrations', 'catalog'));
  });
});

test('integrations stubs: project skills dir follows P', async () => {
  await mode(true, async () => assert.equal(claudeSkillsDir(), join(P, '.claude', 'skills')));
  await mode(false, async () => assert.equal(claudeSkillsDir(), join(F, '.claude', 'skills')));
});

test('routing-policy-cycle: backlog probe looks in P', async () => {
  await mode(true, async () => assert.equal(await repoHasBacklogDefault(), true)); // P/backlog exists
  rmSync(join(P, 'backlog'), { recursive: true });
  try {
    await mode(true, async () => assert.equal(await repoHasBacklogDefault(), false));
    // single mode probes F, whose backlog dir is independent of P
    await mode(false, async () => assert.equal(await repoHasBacklogDefault(), (await import('node:fs')).existsSync(join(F, 'backlog'))));
  } finally { mkdirSync(join(P, 'backlog')); }
});

test('daily-recon: default repoRootFn is P; deps.repoRootFn seam still wins', async () => {
  const seen: string[] = [];
  const deps = (extra: object = {}) => ({
    now: Date.UTC(2026, 0, 5, 15, 30), // 21:00 local (+05:30 pinned below)

    readActiveFn: async () => [],
    getActiveLocksFn: async () => [],
    gitRunner: async (cwd: string) => { seen.push(cwd); return { code: 1, stdout: Buffer.alloc(0), stderr: Buffer.from('stop') }; },
    ...extra,
  });
  const run = async (extra?: object): Promise<void> => {
    try { await runDailyRecon(deps(extra) as never); } catch { /* aborts after the first git call by design */ }
  };
  await mode(true, () => run());
  await mode(false, () => run());
  await mode(true, () => run({ repoRootFn: async () => '/seam' }));
  assert.deepEqual(seen, [P, F, '/seam']);
});

test('self-improver: census/systemic repo root is P', async () => {
  await mode(true, async () => assert.equal(await selfImproverRepoRoot(), P));
  await mode(false, async () => assert.equal(await selfImproverRepoRoot(), F));
});

test('docs-lint: module fallback (cwd outside any repo) lints P docs in two-root mode', async () => {
  writeFileSync(join(P, 'CLAUDE.md'), 'x'.repeat(200_000));
  const nogit = join(base, 'nogit');
  mkdirSync(nogit, { recursive: true });
  const cwd = process.cwd();
  const run = async (): Promise<{ code: number; out: string }> => {
    const lines: string[] = [];
    const { log, error } = console;
    console.log = (...a: unknown[]) => { lines.push(a.join(' ')); };
    console.error = (...a: unknown[]) => { lines.push(a.join(' ')); };
    try { return { code: await docsLintCommand([]), out: lines.join('\n') }; } finally { console.log = log; console.error = error; }
  };
  process.chdir(nogit);
  try {
    const two = await mode(true, run);
    assert.equal(two.code, 1);
    assert.match(two.out, /CLAUDE\.md is 200000 chars/);
    const single = await mode(false, run);
    assert.doesNotMatch(single.out, /CLAUDE\.md is 200000 chars/);
  } finally { process.chdir(cwd); }
});
