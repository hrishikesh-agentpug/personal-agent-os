/**
 * WP-A SET completion — observations two-root E2E (real temp home + repos).
 *
 * Proves the awareness reader scope is the repo set: a record stamped with
 * the profile repo's slug passes the default filter in two-root mode (and is
 * hidden under an explicit framework repoRoot — today's single-root seam),
 * and the default identity stamp follows the merged cross-repo path shape
 * (`profile::`-qualified paths stamp P, bare paths stamp F). Single-mode
 * equivalence is owned by the untouched observations*.test.ts suites. The
 * sabotage red run (PA_PROFILE_ROOT := F — R10 overlap, fail-closed) is
 * recorded in the WP-A report.
 */
import { describe, it, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'child_process';
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, rmSync, realpathSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createTempPaHome, cleanup } from './helpers.js';
import {
  appendObservation,
  readObserved,
  readLiveOwners,
  busRepoSlug,
  observationFilePath,
  AWARENESS_WINDOW_MS,
} from '../src/lib/observations.js';
import { frameworkRoot, resetRootsCacheForTests } from '../src/lib/roots.js';

let base: string;
let P: string;
let home: string;
let F: string;
let slugP: string;
let slugF: string;

function git(dir: string, args: string[]): void {
  const r = spawnSync('git', args, { cwd: dir, encoding: 'utf8' });
  assert.equal(r.status, 0, `git ${args.join(' ')} failed: ${r.stderr}`);
}

async function withRootsEnv<T>(vars: Record<string, string | undefined>, fn: () => Promise<T>): Promise<T> {
  const saved: Record<string, string | undefined> = {};
  for (const k of Object.keys(vars)) {
    saved[k] = process.env[k];
    if (vars[k] === undefined) delete process.env[k];
    else process.env[k] = vars[k];
  }
  resetRootsCacheForTests();
  try {
    return await fn();
  } finally {
    for (const k of Object.keys(vars)) {
      if (saved[k] === undefined) delete process.env[k];
      else process.env[k] = saved[k];
    }
    resetRootsCacheForTests();
  }
}

beforeEach(async () => {
  base = realpathSync.native(mkdtempSync(join(tmpdir(), 'pa-obs-2root-')));
  home = await createTempPaHome();
  F = await frameworkRoot(__filename);
  slugF = busRepoSlug(F);
  P = join(base, 'profile');
  mkdirSync(P, { recursive: true });
  git(P, ['init', '-q']);
  writeFileSync(
    join(P, 'pa-profile.json'),
    JSON.stringify({ kind: 'profile', contract: 1, profile: 'personal', backlog_prefix: 'AI' }),
  );
  slugP = busRepoSlug(P);
});

afterEach(async () => {
  await cleanup(home);
  await rmSync(base, { recursive: true, force: true });
});

describe('observations two-root (WP-A SET)', () => {
  it('default reader filter admits a P-stamped record; an explicit repoRoot keeps the single-root filter', async () => {
    await withRootsEnv({ PA_PROFILE_ROOT: P }, async () => {
      await appendObservation('w1', {
        source: 'hook',
        provider: 'claude',
        session: 's1',
        repo: slugP,
        paths: ['notes.md'],
      });
      const all = await readObserved();
      assert.ok(
        all.some((e) => e.path === 'notes.md' && e.owner.session === 's1'),
        `P-stamped record missing from the default read: ${JSON.stringify(all)}`,
      );
      // The legacy explicit-repoRoot opt keeps today's filter semantics.
      const fOnly = await readObserved(undefined, { repoRoot: F });
      assert.ok(!fOnly.some((e) => e.path === 'notes.md'), 'explicit F repoRoot should exclude the P-stamped record');
    });
  });

  it('single mode filters the P-stamped record out (today behavior)', async () => {
    await withRootsEnv({ PA_PROFILE_ROOT: P }, async () => {
      await appendObservation('w1', {
        source: 'hook',
        provider: 'claude',
        session: 's1',
        repo: slugP,
        paths: ['notes.md'],
      });
    });
    await withRootsEnv({ PA_PROFILE_ROOT: undefined }, async () => {
      const all = await readObserved();
      assert.ok(!all.some((e) => e.path === 'notes.md'), 'P-stamped record must stay filtered in single mode');
    });
  });

  it('default stamp: all-qualified paths stamp the profile repo, bare paths stamp the framework repo', async () => {
    await withRootsEnv({ PA_PROFILE_ROOT: P }, async () => {
      await appendObservation('w2', {
        source: 'window',
        provider: 'claude',
        session: 'dispatch:r',
        paths: ['profile::a.md'],
      });
      await appendObservation('w2', {
        source: 'window',
        provider: 'claude',
        session: 'dispatch:r',
        paths: ['b.md'],
      });
      const lines = readFileSync(observationFilePath('w2'), 'utf8')
        .trim()
        .split('\n')
        .map((l) => JSON.parse(l) as { repo?: string });
      assert.equal(lines.length, 2);
      assert.equal(lines[0].repo, slugP, `qualified record should stamp P, got ${lines[0].repo}`);
      assert.equal(lines[1].repo, slugF, `bare record should stamp F, got ${lines[1].repo}`);
    });
  });

  it('readLiveOwners: a live P-stamped record surfaces by default and stays hidden under an explicit F repoRoot', async () => {
    await withRootsEnv({ PA_PROFILE_ROOT: P }, async () => {
      await appendObservation('w3', {
        source: 'hook',
        provider: 'claude',
        session: 's2',
        repo: slugP,
        pid: process.pid,
        paths: ['live.md'],
      });
      const map = await readLiveOwners(['live.md'], AWARENESS_WINDOW_MS);
      assert.ok(
        map.get('live.md')?.some((l) => l.owner.session === 's2'),
        `live P record missing: ${JSON.stringify([...map.entries()])}`,
      );
      const fMap = await readLiveOwners(['live.md'], AWARENESS_WINDOW_MS, { repoRoot: F });
      assert.ok(!fMap.get('live.md')?.length, 'explicit F repoRoot must exclude the P-stamped live record');
    });
  });
});
