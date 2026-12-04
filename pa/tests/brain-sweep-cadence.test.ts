import './test-env-guard.js';
import { describe, it, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'child_process';
import { mkdtemp, rm, writeFile, mkdir, utimes, readFile } from 'fs/promises';
import { tmpdir } from 'os';
import { join } from 'path';
import { createTempPaHome, cleanup } from './helpers.js';
import {
  RECENT_MS,
  runBrainSweep,
  nextSweepDeferrals,
  sweepDeferralsPath,
  type SweepDeferralsStore,
} from '../src/lib/brain-sweep.js';
import { writeJsonAtomic } from '../src/lib/atomic-write.js';
import { toIST } from '../src/ist.js';
import type { LiveOwner } from '../src/lib/observations.js';
import type { TreeSnapshot } from '../src/lib/worker-edit-audit.js';

const HOUR = 60 * 60 * 1000;
// Relative to the real clock (absolute-timestamp fixtures are time bombs):
// the sweep stats REAL files, so everything mtime-relative is built FROM NOW.
const NOW = Date.now();

function istDate(nowMs: number): string {
  const ist = toIST(new Date(nowMs));
  const pad = (n: number): string => String(n).padStart(2, '0');
  return `${ist.getUTCFullYear()}-${pad(ist.getUTCMonth() + 1)}-${pad(ist.getUTCDate())}`;
}

function git(dir: string, args: string[]): string {
  const res = spawnSync('git', args, { cwd: dir, encoding: 'utf8' });
  if (res.status !== 0) throw new Error(`git ${args.join(' ')} failed: ${res.stderr}`);
  return res.stdout;
}

const ledgerRec = (paths: string[], owner_session: string | null) => ({
  ts: new Date(NOW - HOUR).toISOString(),
  paths,
  owner_session,
  owner_topic: null,
  source: 'dispatch-close',
  released_at: null,
});

function liveOwner(session: string, path: string): LiveOwner {
  return {
    path,
    lastTouchMs: NOW - 60 * 1000,
    evidence: 'observed',
    owner: { session, provider: 'claude', source: 'hook' },
  };
}

async function readDeferralsStore(): Promise<SweepDeferralsStore> {
  try {
    return JSON.parse(await readFile(sweepDeferralsPath(), 'utf8')) as SweepDeferralsStore;
  } catch {
    return {};
  }
}

describe('brain-sweep cadence (phase 3)', () => {
  let paDir: string;
  let repo: string;

  beforeEach(async () => {
    paDir = await createTempPaHome();
  });

  afterEach(async () => {
    if (repo) await rm(repo, { recursive: true, force: true });
    repo = '';
    await cleanup(paDir);
  });

  /** Real temp repo with a dirty tracked src/app.ts (plus a SECOND tracked
   *  path src/dead.ts, dirtied only when `alsoDead`); CLAUDE.md is also dirty
   *  (brain-managed — tracked scope must never touch it). All mtimes
   *  back-dated past RECENT_MS. */
  async function dirtyTrackedRepo(alsoDead = false): Promise<string> {
    repo = await mkdtemp(join(tmpdir(), 'brain-sweep-cadence-'));
    git(repo, ['init', '-q', '-b', 'main']);
    git(repo, ['config', 'user.email', 'test@example.com']);
    git(repo, ['config', 'user.name', 'test']);
    await mkdir(join(repo, 'src'), { recursive: true });
    await writeFile(join(repo, 'src', 'app.ts'), 'app\n', 'utf8');
    await writeFile(join(repo, 'src', 'dead.ts'), 'dead\n', 'utf8');
    await writeFile(join(repo, 'CLAUDE.md'), 'brain\n', 'utf8');
    git(repo, ['add', '-A']);
    git(repo, ['commit', '-q', '-m', 'base']);
    await writeFile(join(repo, 'src', 'app.ts'), 'app — changed\n', 'utf8');
    if (alsoDead) await writeFile(join(repo, 'src', 'dead.ts'), 'dead — changed\n', 'utf8');
    await writeFile(join(repo, 'CLAUDE.md'), 'brain — changed\n', 'utf8');
    const old = new Date(NOW - HOUR);
    await utimes(join(repo, 'src', 'app.ts'), old, old);
    await utimes(join(repo, 'src', 'dead.ts'), old, old);
    await utimes(join(repo, 'CLAUDE.md'), old, old);
    return repo;
  }

  it('tracked scope commits a dirty tracked file and never a brain-managed path', async () => {
    const r = await dirtyTrackedRepo();
    const res = await runBrainSweep({
      now: NOW,
      repoRootFn: async () => r,
      readLedgerFn: async () => [ledgerRec(['src/app.ts', 'src/dead.ts', 'CLAUDE.md'], 'alice')],
      notifyFn: async () => ({ sent: true }),
      scope: 'tracked',
    });

    // KNOWN-BAD witness for C6: a scope filter that includes brain paths
    // double-commits.
    assert.equal(res.committed.length, 1);
    assert.deepEqual(res.committed[0], { label: 'alice', paths: ['src/app.ts'] });
    assert.equal(res.deferred.length, 0);
    const status = git(r, ['status', '--porcelain']);
    assert.ok(status.includes('CLAUDE.md'), 'the brain-managed path stays dirty (untouched)');
    assert.ok(!status.includes('src/app.ts'), 'the tracked path was committed');
  });

  it("a live owner inside the 24 h window defers as 'live-owner:<label>'; a dead owner's attribution still commits under the owner label", async () => {
    const r = await dirtyTrackedRepo(true);
    const res = await runBrainSweep({
      now: NOW,
      repoRootFn: async () => r,
      readLedgerFn: async () => [ledgerRec(['src/app.ts', 'src/dead.ts'], 'alice')],
      notifyFn: async () => ({ sent: true }),
      scope: 'tracked',
      liveOwnerWindowMs: 86_400_000,
      readLiveOwnersFn: async () =>
        new Map([['src/app.ts', [liveOwner('bob-session', 'src/app.ts')]]]),
    });

    // KNOWN-BAD witness for the operator's core rule: a sweep without the
    // live-owner check commits the live path.
    assert.deepEqual(res.deferred, [{ path: 'src/app.ts', reason: 'live-owner:bob-session' }]);
    assert.deepEqual(res.committed, [{ label: 'alice', paths: ['src/dead.ts'] }]);
  });

  it('truncates a live-owner label to 60 chars', async () => {
    const r = await dirtyTrackedRepo();
    const longSession = 'x'.repeat(80);
    const res = await runBrainSweep({
      now: NOW,
      repoRootFn: async () => r,
      readLedgerFn: async () => [],
      notifyFn: async () => ({ sent: true }),
      scope: 'tracked',
      liveOwnerWindowMs: 86_400_000,
      readLiveOwnersFn: async () => new Map([['src/app.ts', [liveOwner(longSession, 'src/app.ts')]]]),
    });
    assert.ok(res.deferred.some((d) => d.path === 'src/app.ts' && d.reason === `live-owner:${'x'.repeat(60)}`));
  });

  it("a readLiveOwners throw defers every candidate as 'live-owner:unreadable'", async () => {
    const r = await dirtyTrackedRepo(true);
    const res = await runBrainSweep({
      now: NOW,
      repoRootFn: async () => r,
      readLedgerFn: async () => [ledgerRec(['src/app.ts', 'src/dead.ts'], 'alice')],
      notifyFn: async () => ({ sent: true }),
      scope: 'tracked',
      liveOwnerWindowMs: 86_400_000,
      readLiveOwnersFn: async () => {
        throw new Error('readLiveOwners: observed failed');
      },
    });

    // Fail toward not-committing.
    assert.equal(res.committed.length, 0);
    assert.deepEqual(
      [...res.deferred].sort((a, b) => (a.path < b.path ? -1 : 1)),
      [
        { path: 'src/app.ts', reason: 'live-owner:unreadable' },
        { path: 'src/dead.ts', reason: 'live-owner:unreadable' },
      ],
    );
  });

  it('an unattributed path defers twice then commits on the third consecutive night under label unattributed', async () => {
    const r = await dirtyTrackedRepo();
    // Seed TWO consecutive prior nights via the real writer chain (C4: the
    // seeded rows carry this run's scope, 'tracked').
    let store = nextSweepDeferrals({}, [{ path: 'src/app.ts', reason: 'unattributed' }], NOW - 48 * HOUR, 'tracked');
    store = nextSweepDeferrals(store, [{ path: 'src/app.ts', reason: 'unattributed' }], NOW - 24 * HOUR, 'tracked');
    await writeJsonAtomic(sweepDeferralsPath(), store);
    assert.equal(store['src/app.ts'].count, 2);

    const sweep = (now: number) =>
      runBrainSweep({
        now,
        repoRootFn: async () => r,
        readLedgerFn: async () => [],
        notifyFn: async () => ({ sent: true }),
        scope: 'tracked',
        unattributedCommitAfter: 3,
      });

    // Night 3: run-start count 2 < 3 — defers once more, counter advances to 3.
    const third = await sweep(NOW);
    assert.equal(third.committed.length, 0);
    assert.deepEqual(third.deferred, [{ path: 'src/app.ts', reason: 'unattributed' }]);
    assert.equal((await readDeferralsStore())['src/app.ts'].count, 3);

    // Night 4: run-start count 3 >= 3 — COMMITS under label 'unattributed'.
    const fourth = await sweep(NOW + 24 * HOUR);
    assert.deepEqual(fourth.committed, [{ label: 'unattributed', paths: ['src/app.ts'] }]);
    assert.equal(fourth.deferred.length, 0);
    assert.equal(git(r, ['status', '--porcelain']).includes('src/app.ts'), false);
  });

  it('the 3-night rule is opt-in: omitting unattributedCommitAfter still defers at count 5', async () => {
    const r = await dirtyTrackedRepo();
    const store = nextSweepDeferrals({}, [{ path: 'src/app.ts', reason: 'unattributed' }], NOW - 24 * HOUR, 'tracked');
    await writeJsonAtomic(sweepDeferralsPath(), {
      ...store,
      'src/app.ts': { ...store['src/app.ts'], count: 5 },
    });
    const res = await runBrainSweep({
      now: NOW,
      repoRootFn: async () => r,
      readLedgerFn: async () => [],
      notifyFn: async () => ({ sent: true }),
      scope: 'tracked',
    });
    assert.equal(res.committed.length, 0);
    assert.deepEqual(res.deferred, [{ path: 'src/app.ts', reason: 'unattributed' }]);
  });

  it("an untracked unowned file follows the same 3-night rule with class 'untracked'; an untracked file with a ledger owner commits immediately under that owner", async () => {
    const r = await dirtyTrackedRepo();
    // Two UNTRACKED files (never git-added): one unowned, one ledger-owned.
    await writeFile(join(r, 'notes.txt'), 'stray\n', 'utf8');
    await writeFile(join(r, 'gen.py'), 'generated\n', 'utf8');
    const old = new Date(NOW - HOUR); // past RECENT_MS — not "recently-edited"
    await utimes(join(r, 'notes.txt'), old, old);
    await utimes(join(r, 'gen.py'), old, old);

    // Seed the unowned file at count 3 (two prior untracked nights + advance).
    let store = nextSweepDeferrals({}, [{ path: 'notes.txt', reason: 'untracked' }], NOW - 48 * HOUR, 'tracked');
    store = nextSweepDeferrals(store, [{ path: 'notes.txt', reason: 'untracked' }], NOW - 24 * HOUR, 'tracked');
    store = nextSweepDeferrals(store, [{ path: 'notes.txt', reason: 'untracked' }], NOW - 60 * 1000, 'tracked');
    await writeJsonAtomic(sweepDeferralsPath(), store);

    const res = await runBrainSweep({
      now: NOW,
      repoRootFn: async () => r,
      readLedgerFn: async () => [ledgerRec(['gen.py'], 'carol')],
      notifyFn: async () => ({ sent: true }),
      scope: 'tracked',
      unattributedCommitAfter: 3,
    });

    const genCommit = res.committed.find((g) => g.paths.includes('gen.py'));
    assert.ok(genCommit, 'the owned untracked file commits under its owner label');
    assert.equal(genCommit?.label, 'carol');
    const notesCommit = res.committed.find((g) => g.paths.includes('notes.txt'));
    assert.ok(notesCommit, 'the unowned untracked file commits after 3 nights');
    assert.equal(notesCommit?.label, 'untracked');
  });

  it('a reason-class change resets the count (recently-edited between two unattributed nights postpones the commit)', async () => {
    const r = await dirtyTrackedRepo();
    const store = nextSweepDeferrals({}, [{ path: 'src/app.ts', reason: 'unattributed' }], NOW - 24 * HOUR, 'tracked');
    await writeJsonAtomic(sweepDeferralsPath(), {
      ...store,
      'src/app.ts': { ...store['src/app.ts'], count: 2 },
    });

    // Night A: file touched minutes ago — defers recently-edited (the class
    // check precedes the 3-night rule), resetting the counter.
    const fresh = new Date(NOW - 60 * 1000);
    await utimes(join(r, 'src', 'app.ts'), fresh, fresh);
    assert.ok(NOW - (NOW - 60 * 1000) < RECENT_MS);
    const first = await runBrainSweep({
      now: NOW,
      repoRootFn: async () => r,
      readLedgerFn: async () => [],
      notifyFn: async () => ({ sent: true }),
      scope: 'tracked',
      unattributedCommitAfter: 3,
    });
    assert.deepEqual(first.deferred, [{ path: 'src/app.ts', reason: 'recently-edited' }]);
    let after = await readDeferralsStore();
    assert.equal(after['src/app.ts'].reason, 'recently-edited');
    assert.equal(after['src/app.ts'].count, 1);

    // Night B: old again — class back to unattributed, but the run-start
    // count is the RECENTLY-EDITED 1, not the seeded 2.
    const old = new Date(NOW - HOUR);
    await utimes(join(r, 'src', 'app.ts'), old, old);
    const second = await runBrainSweep({
      now: NOW + 24 * HOUR,
      repoRootFn: async () => r,
      readLedgerFn: async () => [],
      notifyFn: async () => ({ sent: true }),
      scope: 'tracked',
      unattributedCommitAfter: 3,
    });
    assert.equal(second.committed.length, 0, 'the reset count postpones the commit');
    assert.deepEqual(second.deferred, [{ path: 'src/app.ts', reason: 'unattributed' }]);
    after = await readDeferralsStore();
    assert.equal(after['src/app.ts'].count, 1);
  });

  it('commitMessageFn overrides the subject', async () => {
    const r = await dirtyTrackedRepo();
    const res = await runBrainSweep({
      now: NOW,
      repoRootFn: async () => r,
      readLedgerFn: async () => [ledgerRec(['src/app.ts'], 'alice')],
      notifyFn: async () => ({ sent: true }),
      scope: 'tracked',
      commitMessageFn: ({ istDate, label }) => `chore(auto): end-of-day commit ${istDate} — ${label}`,
    });
    assert.equal(res.committed.length, 1);
    const subject = git(r, ['log', '-1', '--format=%s']).trim();
    assert.equal(subject, `chore(auto): end-of-day commit ${istDate(NOW)} — alice`);
  });

  it('a foreign STAGED file never rides a brain-path commit (the 2026-10-16 sweep-pathspec contract)', async () => {
    // The incident shape: another session staged a file and left it; the
    // nightly brain sweep commits one attributed brain path. The commit must
    // land ONLY that path — the foreign staged entry stays staged, uncommitted.
    repo = await mkdtemp(join(tmpdir(), 'brain-sweep-foreign-staged-'));
    git(repo, ['init', '-q', '-b', 'main']);
    git(repo, ['config', 'user.email', 'test@example.com']);
    git(repo, ['config', 'user.name', 'test']);
    await mkdir(join(repo, 'inventory'), { recursive: true });
    await writeFile(join(repo, 'CLAUDE.md'), 'brain\n', 'utf8');
    await writeFile(join(repo, 'inventory', 'x.md'), 'inv\n', 'utf8');
    git(repo, ['add', '-A']);
    git(repo, ['commit', '-q', '-m', 'base']);
    // The brain path goes dirty (attributed, old enough to commit)...
    await writeFile(join(repo, 'CLAUDE.md'), 'brain — changed\n', 'utf8');
    const old = new Date(NOW - HOUR);
    await utimes(join(repo, 'CLAUDE.md'), old, old);
    // ...and a foreign session STAGES its own file, committing nothing.
    await mkdir(join(repo, 'src'), { recursive: true });
    await writeFile(join(repo, 'src', 'foreign.ts'), 'foreign staged work\n', 'utf8');
    git(repo, ['add', 'src/foreign.ts']);

    const res = await runBrainSweep({
      now: NOW,
      repoRootFn: async () => repo,
      readLedgerFn: async () => [ledgerRec(['CLAUDE.md'], 'alice')],
      notifyFn: async () => ({ sent: true }),
    });

    assert.deepEqual(res.committed, [{ label: 'alice', paths: ['CLAUDE.md'] }]);
    // The foreign staged entry was NOT landed: still staged (`A `), absent
    // from the commit, and the working tree still shows it as new.
    assert.match(git(repo, ['status', '--porcelain']), /A  src\/foreign\.ts/);
    const landed = git(repo, ['show', '--name-only', '--format=', 'HEAD']);
    assert.equal(landed.trim(), 'CLAUDE.md');
  });

  it('the default commit subject is byte-identical to today', async () => {
    const r = await dirtyTrackedRepo();
    await runBrainSweep({
      now: NOW,
      repoRootFn: async () => r,
      readLedgerFn: async () => [ledgerRec(['src/app.ts'], 'alice')],
      notifyFn: async () => ({ sent: true }),
      scope: 'tracked',
    });
    const message = git(r, ['log', '-1', '--format=%B']).replace(/\s+$/, '\n');
    assert.equal(message, `update-brain: pre-update snapshot ${istDate(NOW)} — alice\n`);
  });

  describe('nextSweepDeferrals scope semantics (C4)', () => {
    const priorAt = (ms: number): string => new Date(ms).toISOString();
    const prior: SweepDeferralsStore = {
      'src/a.ts': { count: 2, firstAt: priorAt(NOW - 48 * HOUR), lastAt: priorAt(NOW - 24 * HOUR), reason: 'unattributed', scope: 'tracked' },
      'CLAUDE.md': { count: 4, firstAt: priorAt(NOW - 48 * HOUR), lastAt: priorAt(NOW - 24 * HOUR), reason: 'unattributed' },
      'docs/x.md': { count: 3, firstAt: priorAt(NOW - 48 * HOUR), lastAt: priorAt(NOW - 24 * HOUR), reason: 'unattributed', scope: 'brain' },
    };

    it("scope 'tracked' preserves brain-scope entries and resets same-scope non-deferred ones", () => {
      // KNOWN-BAD witness for C4, both directions: a tracked write must not
      // reset a brain counter, and a brain write must not reset a tracked one
      // (update-brain runs 21:30, before the 22:30 job — a drop-all brain
      // sweep would make the 3-night rule never fire).
      const clean = nextSweepDeferrals(prior, [], NOW, 'tracked');
      assert.ok(!('src/a.ts' in clean), 'same-scope (tracked) non-deferred entry drops');
      assert.deepEqual(clean['CLAUDE.md'], prior['CLAUDE.md'], 'legacy unscoped (brain) entry preserved verbatim');
      assert.deepEqual(clean['docs/x.md'], prior['docs/x.md'], 'brain entry preserved verbatim');

      const redeferred = nextSweepDeferrals(prior, [{ path: 'src/a.ts', reason: 'unattributed' }], NOW, 'tracked');
      assert.equal(redeferred['src/a.ts'].count, 3);
      assert.equal(redeferred['src/a.ts'].scope, 'tracked');
      assert.deepEqual(redeferred['docs/x.md'], prior['docs/x.md']);
    });

    it("the default scope keeps today's drop-all for legacy unscoped rows and still preserves tracked rows", () => {
      const clean = nextSweepDeferrals(prior, [], NOW);
      assert.ok(!('CLAUDE.md' in clean), 'legacy unscoped row is same-scope brain — drops (today)');
      assert.ok(!('docs/x.md' in clean), 'explicit brain row is same-scope — drops (today)');
      assert.deepEqual(clean['src/a.ts'], prior['src/a.ts'], 'cross-scope tracked row preserved (the C4 fix)');
    });
  });

  it('a tracked clean night resets tracked counters and preserves brain ones (early-return branch)', async () => {
    const prior: SweepDeferralsStore = {
      'src/a.ts': { count: 2, firstAt: new Date(NOW - 48 * HOUR).toISOString(), lastAt: new Date(NOW - 24 * HOUR).toISOString(), reason: 'unattributed', scope: 'tracked' },
      'CLAUDE.md': { count: 4, firstAt: new Date(NOW - 48 * HOUR).toISOString(), lastAt: new Date(NOW - 24 * HOUR).toISOString(), reason: 'unattributed' },
    };
    await writeJsonAtomic(sweepDeferralsPath(), prior);
    const res = await runBrainSweep({
      now: NOW,
      repoRootFn: async () => 'C:/not-a-repo',
      snapshotFn: async (): Promise<TreeSnapshot> => ({ headSha: 'deadbeef', entries: {} }),
      notifyFn: async () => ({ sent: true }),
      scope: 'tracked',
    });
    assert.equal(res.deferred.length, 0);
    const store = await readDeferralsStore();
    assert.ok(!('src/a.ts' in store), 'the tracked counter resets on a tracked clean night');
    assert.deepEqual(store['CLAUDE.md'], prior['CLAUDE.md'], 'the brain counter survives');
  });

  it('the brain-scope default path is byte-unchanged: same committed/deferred/alert for the phase-2 fixture', async () => {
    // Regression guard — the phase-2 dirtyManagedRepo shape, NO new params.
    repo = await mkdtemp(join(tmpdir(), 'brain-sweep-cadence-def-'));
    git(repo, ['init', '-q', '-b', 'main']);
    git(repo, ['config', 'user.email', 'test@example.com']);
    git(repo, ['config', 'user.name', 'test']);
    await mkdir(join(repo, 'inventory'), { recursive: true });
    await writeFile(join(repo, 'CLAUDE.md'), 'brain\n', 'utf8');
    await writeFile(join(repo, 'inventory', 'x.md'), 'inv\n', 'utf8');
    git(repo, ['add', '-A']);
    git(repo, ['commit', '-q', '-m', 'base']);
    await writeFile(join(repo, 'CLAUDE.md'), 'brain — changed\n', 'utf8');
    await writeFile(join(repo, 'inventory', 'x.md'), 'inv — changed\n', 'utf8');
    const old = new Date(NOW - HOUR);
    await utimes(join(repo, 'CLAUDE.md'), old, old);
    await utimes(join(repo, 'inventory', 'x.md'), old, old);

    const notifyCalls: Array<{ subject: string; opts?: { severity?: string } }> = [];
    const res = await runBrainSweep({
      now: NOW,
      repoRootFn: async () => repo,
      readLedgerFn: async () => [ledgerRec(['CLAUDE.md', 'inventory/x.md'], 'alice')],
      notifyFn: async (subject, _body, opts) => {
        notifyCalls.push({ subject, opts });
        return { sent: true };
      },
    });

    assert.equal(res.committed.length, 1);
    assert.equal(res.committed[0].label, 'alice');
    assert.deepEqual([...res.committed[0].paths].sort(), ['CLAUDE.md', 'inventory/x.md']);
    assert.equal(res.deferred.length, 0);
    assert.equal(res.alertSent, false);
    assert.equal(notifyCalls.length, 0);
    const store = await readDeferralsStore();
    assert.deepEqual(store, {}, 'a clean brain night clears the counter (C15, byte-for-byte)');
  });
});
