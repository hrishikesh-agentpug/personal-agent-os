import './test-env-guard.js';
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, readFileSync } from 'fs';
import { homedir } from 'os';
import { join } from 'path';
import { brainSweepCommand } from '../src/commands/brain-sweep.js';
import type { runBrainSweep } from '../src/lib/brain-sweep.js';

// The 2026-10-16 sweep-pathspec wave: the update-brain nightly sweep swept
// other sessions' staged work three times (0186dd5, 0002ddc, the staged
// pa/CLAUDE.md race) because (a) its Step 0 sweep never armed the live-owner
// gate the end-of-day-commit job arms, and (b) its Step 3 commit was a BARE
// `git commit` in the skill prose, which lands the whole staged index. These
// pins hold both halves of the new contract.

// dist/tests/x.test.js → repo root (docs-crossref's shape; repoRootFromModule
// is async and only needed for git-rooted IO).
const REPO_ROOT = join(__dirname, '..', '..', '..');

type SweepOpts = Parameters<typeof runBrainSweep>[0];

function fakeSweep(captured: SweepOpts[]): typeof runBrainSweep {
  return (async (opts) => {
    captured.push(opts);
    return { committed: [], deferred: [], alertSent: false, refId: 's-fake000000' };
  }) as typeof runBrainSweep;
}

describe('brain-sweep CLI (update-brain wiring)', () => {
  it('arms the same 24 h live-owner window the end-of-day-commit job arms', async () => {
    const captured: SweepOpts[] = [];
    await brainSweepCommand(['--skill-held-lock'], {
      loadSecretsFn: async () => ({}),
      runSweepFn: fakeSweep(captured),
    });
    assert.equal(captured.length, 1);
    const opts = captured[0] ?? {};
    assert.equal(opts.liveOwnerWindowMs, 86_400_000);
    assert.equal(opts.skillHeldLock, true);
  });

  it('passes --skill-held-lock through as false when absent (standalone self-refuse)', async () => {
    const captured: SweepOpts[] = [];
    await brainSweepCommand([], {
      loadSecretsFn: async () => ({}),
      runSweepFn: fakeSweep(captured),
    });
    assert.equal(captured.length, 1);
    const opts = captured[0] ?? {};
    assert.equal(opts.skillHeldLock, false);
    assert.equal(opts.liveOwnerWindowMs, 86_400_000);
  });
});

describe('update-brain skill prose pins (the sweep commit contract)', () => {
  const examplePath = join(REPO_ROOT, 'examples', 'skills', 'update-brain', 'skill.md');

  it('the example mirror commits with an explicit pathspec, never a bare commit', (t) => {
    if (!existsSync(examplePath)) return t.skip('examples/ not present in this checkout');
    const body = readFileSync(examplePath, 'utf8');
    // The pathspec form is present and names the SAME list git add was given.
    assert.ok(
      body.includes('git commit -m "update-brain: auto-refresh" -- <the same explicit path list'),
      'the post-update commit must carry the git-add pathspec',
    );
    // The bare form (which landed the whole staged index) is gone.
    assert.ok(
      !body.includes('`git commit -m "update-brain: auto-refresh"` if'),
      'the bare auto-refresh commit must not come back',
    );
    // Step 1 documents the live-owner deferral the CLI now arms.
    assert.ok(body.includes('live-owner'), 'the deferral-reason list must include live-owner');
  });

  it('the LIVE skill (this deployment) commits with an explicit pathspec, never a bare commit', (t) => {
    const livePath = join(homedir(), '.pa', 'skills', 'update-brain', 'skill.md');
    if (!existsSync(livePath)) {
      return t.skip('no live update-brain skill in this environment (fresh install/CI)');
    }
    const body = readFileSync(livePath, 'utf8');
    assert.ok(
      body.includes('auto-refresh" -- <the SAME explicit path list'),
      'the live Step 3 commit must carry the git-add pathspec',
    );
    assert.ok(
      !body.includes('$(date +%Y-%m-%d) auto-refresh"`'),
      'the live bare auto-refresh commit must not come back',
    );
    assert.ok(body.includes('live-owner'), 'the live Step 0 deferral list must include live-owner');
  });
});
