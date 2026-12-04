import { describe, it, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { access, mkdir, readdir, readFile, writeFile } from 'fs/promises';
import { join } from 'path';
import { createTempPaHome, cleanup } from './helpers.js';
import { paHome } from '../src/paths.js';
import type { GitRunner } from '../src/lib/tree-drift.js';
import type { EditFinding, TreeEntry, TreeSnapshot } from '../src/lib/worker-edit-audit.js';

// __dirname here is pa/dist/tests once compiled — walk back up to the pa/
// package root, same convention as tests/timer-inventory.test.ts.
const PA_ROOT = join(__dirname, '..', '..');

function snap(entries: Record<string, TreeEntry>, headSha = 'sha-1'): TreeSnapshot {
  return { headSha, entries };
}

/** A GitRunner whose `git status --porcelain` output changes on every call —
 *  `statusOutputs[n]` is returned on the (n+1)th `status` invocation (clamped
 *  to the last entry once exhausted). `git rev-parse HEAD` always answers
 *  `headSha`. No real files are touched — paths never need to exist on disk;
 *  a `fs.stat` failure just yields the module's documented {mtimeMs:0,size:-1}
 *  fallback consistently on both sides of a diff. */
function sequencedGitRunner(statusOutputs: string[], headSha = 'deadbeefdead'): GitRunner {
  let call = 0;
  return async (_repoRoot: string, args: string[]) => {
    if (args[0] === 'status') {
      const out = statusOutputs[Math.min(call, statusOutputs.length - 1)];
      call++;
      return { stdout: Buffer.from(out, 'utf8'), stderr: Buffer.alloc(0), code: 0 };
    }
    if (args[0] === 'rev-parse') {
      return { stdout: Buffer.from(`${headSha}\n`, 'utf8'), stderr: Buffer.alloc(0), code: 0 };
    }
    return { stdout: Buffer.alloc(0), stderr: Buffer.alloc(0), code: 0 };
  };
}

const failingGitRunner: GitRunner = async () => ({
  stdout: Buffer.alloc(0),
  stderr: Buffer.from('fatal: not a git repository'),
  code: 128,
});

/** A GitRunner whose `git status` call never resolves — proves the window
 *  lifecycle's git-status timeout (item 1, 2026-09-25 review follow-up)
 *  fails open instead of hanging the dispatch forever. `git rev-parse HEAD`
 *  (never timeout-wrapped) still answers normally so a test can tell a
 *  status-specific timeout apart from a generic failure. */
const hangingStatusGitRunner: GitRunner = async (_repoRoot: string, args: string[]) => {
  if (args[0] === 'status') {
    return new Promise(() => {
      /* never resolves */
    });
  }
  if (args[0] === 'rev-parse') {
    return { stdout: Buffer.from('deadbeefdead\n', 'utf8'), stderr: Buffer.alloc(0), code: 0 };
  }
  return { stdout: Buffer.alloc(0), stderr: Buffer.alloc(0), code: 0 };
};

async function listWindowFiles(windowDir: string): Promise<string[]> {
  try {
    return (await readdir(windowDir)).filter((f) => f.startsWith('w-'));
  } catch {
    return [];
  }
}

describe('worker-edit-audit', () => {
  let dir: string;

  beforeEach(async () => {
    dir = await createTempPaHome();
  });

  beforeEach(async () => {
    delete process.env.PA_WORKER_EDIT_AUDIT;
    const { _setWindowTestDeps } = await import('../src/lib/worker-edit-audit.js');
    _setWindowTestDeps(null);
  });

  afterEach(async () => {
    delete process.env.PA_WORKER_EDIT_AUDIT;
    delete process.env.PA_WORKER_EDIT_AUDIT_IGNORE;
    delete process.env.PA_WORKER_EDIT_AUDIT_MAX_ALERTS_PER_DAY;
    await cleanup(dir);
  });

  describe('diffSnapshots (frozen §3.4)', () => {
    it('reports an appeared entry', async () => {
      const { diffSnapshots } = await import('../src/lib/worker-edit-audit.js');
      const before = snap({});
      const after = snap({ 'a.ts': { xy: '??', mtimeMs: 1, size: 1 } });
      assert.deepEqual(diffSnapshots(before, after), [{ path: 'a.ts', kind: 'appeared' }]);
    });

    it('reports modified via a changed mtimeMs alone (same xy, same size)', async () => {
      const { diffSnapshots } = await import('../src/lib/worker-edit-audit.js');
      const before = snap({ 'a.ts': { xy: ' M', mtimeMs: 1, size: 10 } });
      const after = snap({ 'a.ts': { xy: ' M', mtimeMs: 2, size: 10 } });
      assert.deepEqual(diffSnapshots(before, after), [{ path: 'a.ts', kind: 'modified' }]);
    });

    it('reports modified via a changed size alone (same xy, same mtimeMs)', async () => {
      const { diffSnapshots } = await import('../src/lib/worker-edit-audit.js');
      const before = snap({ 'a.ts': { xy: ' M', mtimeMs: 1, size: 10 } });
      const after = snap({ 'a.ts': { xy: ' M', mtimeMs: 1, size: 20 } });
      assert.deepEqual(diffSnapshots(before, after), [{ path: 'a.ts', kind: 'modified' }]);
    });

    it('reports modified via a changed xy code alone', async () => {
      const { diffSnapshots } = await import('../src/lib/worker-edit-audit.js');
      const before = snap({ 'a.ts': { xy: ' M', mtimeMs: 1, size: 10 } });
      const after = snap({ 'a.ts': { xy: 'MM', mtimeMs: 1, size: 10 } });
      assert.deepEqual(diffSnapshots(before, after), [{ path: 'a.ts', kind: 'modified' }]);
    });

    it('reports a vanished entry when HEAD is unchanged', async () => {
      const { diffSnapshots } = await import('../src/lib/worker-edit-audit.js');
      const before = snap({ 'a.ts': { xy: ' M', mtimeMs: 1, size: 10 } });
      const after = snap({});
      assert.deepEqual(diffSnapshots(before, after), [{ path: 'a.ts', kind: 'vanished' }]);
    });

    it('suppresses vanished findings wholesale when headSha differs (C5 — a commit landed inside the window)', async () => {
      const { diffSnapshots } = await import('../src/lib/worker-edit-audit.js');
      const before = snap({ 'a.ts': { xy: ' M', mtimeMs: 1, size: 10 } }, 'sha-1');
      const after = snap({}, 'sha-2');
      assert.deepEqual(diffSnapshots(before, after), []);
    });

    it('reports a file dirty before and FURTHER modified during the window, even with an identical status code (C3 — the AI-172 specimen)', async () => {
      const { diffSnapshots } = await import('../src/lib/worker-edit-audit.js');
      // A status-code-only comparison would see " M" both before and after and
      // wrongly report nothing here — this is exactly the AI-172 failure mode.
      const before = snap({ 'shared.ts': { xy: ' M', mtimeMs: 1000, size: 500 } });
      const after = snap({ 'shared.ts': { xy: ' M', mtimeMs: 2000, size: 550 } });
      assert.deepEqual(diffSnapshots(before, after), [{ path: 'shared.ts', kind: 'modified' }]);
    });
  });

  describe('filterUnreserved', () => {
    it('drops a path under a directory reservation and respects the pathsOverlap sibling boundary', async () => {
      const { filterUnreserved } = await import('../src/lib/worker-edit-audit.js');
      const findings: EditFinding[] = [
        { path: 'pa/src/sub/child.ts', kind: 'modified' },
        { path: 'pa/src/a.ts', kind: 'modified' },
        { path: 'pa/src/ab.ts', kind: 'modified' },
      ];
      const result = filterUnreserved(findings, ['pa/src/sub', 'pa/src/a.ts']);
      assert.deepEqual(result, [{ path: 'pa/src/ab.ts', kind: 'modified' }]);
    });
  });

  describe('applyIgnoreList', () => {
    it('drops a path under an ignore prefix and respects the directory boundary', async () => {
      const { applyIgnoreList } = await import('../src/lib/worker-edit-audit.js');
      const findings: EditFinding[] = [
        { path: 'notes/x.md', kind: 'modified' },
        { path: 'notesmith/x.md', kind: 'modified' },
      ];
      assert.deepEqual(applyIgnoreList(findings, ['notes']), [{ path: 'notesmith/x.md', kind: 'modified' }]);
    });

    it('returns findings unchanged when the prefix list is empty', async () => {
      const { applyIgnoreList } = await import('../src/lib/worker-edit-audit.js');
      const findings: EditFinding[] = [{ path: 'a.ts', kind: 'modified' }];
      assert.deepEqual(applyIgnoreList(findings, []), findings);
    });
  });

  describe('findingsDedupKey', () => {
    it('is order-independent', async () => {
      const { findingsDedupKey } = await import('../src/lib/worker-edit-audit.js');
      const a: EditFinding[] = [{ path: 'a.ts', kind: 'modified' }, { path: 'b.ts', kind: 'appeared' }];
      const b: EditFinding[] = [{ path: 'b.ts', kind: 'appeared' }, { path: 'a.ts', kind: 'modified' }];
      assert.equal(findingsDedupKey(a), findingsDedupKey(b));
    });

    it('changes when the finding set changes', async () => {
      const { findingsDedupKey } = await import('../src/lib/worker-edit-audit.js');
      const a: EditFinding[] = [{ path: 'a.ts', kind: 'modified' }];
      const b: EditFinding[] = [{ path: 'a.ts', kind: 'appeared' }];
      assert.notEqual(findingsDedupKey(a), findingsDedupKey(b));
    });

    it('is prefixed with the worker-edit-audit: family name (12 hex chars)', async () => {
      const { findingsDedupKey } = await import('../src/lib/worker-edit-audit.js');
      assert.match(findingsDedupKey([{ path: 'a.ts', kind: 'modified' }]), /^worker-edit-audit:[0-9a-f]{12}$/);
    });
  });

  describe('openWindow', () => {
    it('returns null and writes nothing when PA_WORKER_EDIT_AUDIT=0', async () => {
      process.env.PA_WORKER_EDIT_AUDIT = '0';
      const { openWindow, windowDir } = await import('../src/lib/worker-edit-audit.js');
      const win = await openWindow({ resource: 'topic-disabled_1' });
      assert.equal(win, null);
      assert.deepEqual(await listWindowFiles(windowDir()), []);
    });

    it('returns null (does not throw) when the injected gitRunner fails', async () => {
      const { openWindow } = await import('../src/lib/worker-edit-audit.js');
      const win = await openWindow({ resource: 'topic-gitfail_1', gitRunner: failingGitRunner });
      assert.equal(win, null);
    });

    it('a hanging git status never blocks the spawn past the timeout — fails open, resolves within the cap, logs "window snapshot timeout" phase:open', async () => {
      const { openWindow, _setWindowTestDeps } = await import('../src/lib/worker-edit-audit.js');
      const { flushLog } = await import('../src/lib/log.js');
      _setWindowTestDeps({ statusTimeoutMs: 100 });

      const startedAt = Date.now();
      const win = await openWindow({ resource: 'topic-hangopen_1', gitRunner: hangingStatusGitRunner });
      const elapsedMs = Date.now() - startedAt;

      assert.equal(win, null, 'a timed-out open never produces a window — the dispatch proceeds unaudited');
      assert.ok(
        elapsedMs < 5_000,
        `openWindow must never delay the spawn past its (tiny, test-scoped) timeout cap; took ${elapsedMs}ms`,
      );

      await flushLog();
      const logRaw = await readFile(join(paHome(), 'app.log.jsonl'), 'utf8').catch(() => '');
      const timeoutLines = logRaw.split('\n').filter((l) => l.includes('window snapshot timeout'));
      assert.equal(timeoutLines.length, 1, 'a status timeout must log exactly one phase-tagged warning');
      assert.equal(JSON.parse(timeoutLines[0]).phase, 'open');
    });
  });

  describe('closeWindow', () => {
    it('closeWindow(null) returns skipped: "no-window"', async () => {
      const { closeWindow } = await import('../src/lib/worker-edit-audit.js');
      const result = await closeWindow(null, { worker: 'agy' });
      assert.deepEqual(result, { findings: [], notified: false, concurrentWindows: 0, skipped: 'no-window' });
    });

    it('a hanging git status on close never blocks settlement past the timeout — fails open, logs "window snapshot timeout" phase:close', async () => {
      const { openWindow, closeWindow, _setWindowTestDeps } = await import('../src/lib/worker-edit-audit.js');
      const { flushLog } = await import('../src/lib/log.js');

      const win = await openWindow({ resource: 'topic-hangclose_1', gitRunner: sequencedGitRunner(['']) });
      assert.ok(win);

      _setWindowTestDeps({ statusTimeoutMs: 100 });
      const startedAt = Date.now();
      const result = await closeWindow(win, { worker: 'agy', gitRunner: hangingStatusGitRunner });
      const elapsedMs = Date.now() - startedAt;

      assert.equal(result.skipped, 'git-failed');
      assert.ok(
        elapsedMs < 5_000,
        `closeWindow must never delay settlement past its (tiny, test-scoped) timeout cap; took ${elapsedMs}ms`,
      );

      await flushLog();
      const logRaw = await readFile(join(paHome(), 'app.log.jsonl'), 'utf8').catch(() => '');
      const timeoutLines = logRaw.split('\n').filter((l) => l.includes('window snapshot timeout'));
      assert.equal(timeoutLines.length, 1, 'a status timeout must log exactly one phase-tagged warning');
      assert.equal(JSON.parse(timeoutLines[0]).phase, 'close');
    });

    it('deletes the window file on the clean path (findings reported, notify succeeds)', async () => {
      process.env.PA_WORKER_EDIT_AUDIT = 'alert';
      const { openWindow, closeWindow, windowDir } = await import('../src/lib/worker-edit-audit.js');
      const gitRunner = sequencedGitRunner([
        ' M fake/clean-a.ts\n',
        ' M fake/clean-a.ts\nA  fake/clean-b.ts\n',
      ]);

      const win = await openWindow({ resource: 'topic-clean_1', gitRunner });
      assert.ok(win);
      assert.equal((await listWindowFiles(windowDir())).length, 1);

      let notifyCalls = 0;
      const result = await closeWindow(win, {
        worker: 'agy',
        gitRunner,
        notifyFn: async () => { notifyCalls++; return { sent: true }; },
      });

      assert.deepEqual(result.findings, [{ path: 'fake/clean-b.ts', kind: 'appeared' }]);
      assert.equal(result.notified, true);
      assert.equal(notifyCalls, 1);
      assert.deepEqual(await listWindowFiles(windowDir()), []);
    });

    it('deletes the window file on the no-findings path', async () => {
      const { openWindow, closeWindow, windowDir } = await import('../src/lib/worker-edit-audit.js');
      const gitRunner = sequencedGitRunner(['', '']);

      const win = await openWindow({ resource: 'topic-nofind_1', gitRunner });
      assert.ok(win);

      const result = await closeWindow(win, { worker: 'agy', gitRunner });
      assert.deepEqual(result, { findings: [], notified: false, concurrentWindows: 0 });
      assert.deepEqual(await listWindowFiles(windowDir()), []);
    });

    it('deletes the window file on the git-failed path', async () => {
      const { openWindow, closeWindow, windowDir } = await import('../src/lib/worker-edit-audit.js');
      const openRunner = sequencedGitRunner([' M fake/x.ts\n']);

      const win = await openWindow({ resource: 'topic-gitfail2_1', gitRunner: openRunner });
      assert.ok(win);

      const result = await closeWindow(win, { worker: 'agy', gitRunner: failingGitRunner });
      assert.deepEqual(result.findings, []);
      assert.equal(result.skipped, 'git-failed');
      assert.deepEqual(await listWindowFiles(windowDir()), []);
    });

    it('deletes the window file even when the notify double throws', async () => {
      process.env.PA_WORKER_EDIT_AUDIT = 'alert';
      const { openWindow, closeWindow, windowDir } = await import('../src/lib/worker-edit-audit.js');
      const gitRunner = sequencedGitRunner(['', 'A  fake/notify-throws.ts\n']);

      const win = await openWindow({ resource: 'topic-throws_1', gitRunner });
      assert.ok(win);

      const result = await closeWindow(win, {
        worker: 'agy',
        gitRunner,
        notifyFn: async () => { throw new Error('simulated notify failure'); },
      });

      assert.equal(result.findings.length, 1);
      assert.equal(result.notified, false);
      assert.deepEqual(await listWindowFiles(windowDir()), []);
    });

    it('drops a finding whose path was claimed and released inside the window (coverage item 3 / C2)', async () => {
      const { openWindow, closeWindow } = await import('../src/lib/worker-edit-audit.js');
      const { claim, release } = await import('../src/lib/reservations.js');
      const gitRunner = sequencedGitRunner(['', 'A  fake/released.ts\n']);

      const win = await openWindow({ resource: 'topic-released_1', gitRunner });
      assert.ok(win);

      const claimed = await claim({ paths: ['fake/released.ts'], session: 's-well-behaved', note: 'well behaved' });
      assert.equal(claimed.ok, true);
      await release({ id: claimed.reservation!.id });

      const result = await closeWindow(win, { worker: 'agy', gitRunner });
      assert.deepEqual(result.findings, []);
    });

    it('counts a second open window overlapping the span and excludes the window being closed', async () => {
      const { openWindow, closeWindow } = await import('../src/lib/worker-edit-audit.js');
      const gitRunner = sequencedGitRunner([
        ' M fake/concurrent-a.ts\n',
        ' M fake/concurrent-a.ts\n',
        ' M fake/concurrent-a.ts\nA  fake/concurrent-b.ts\n',
      ]);

      const win1 = await openWindow({ resource: 'topic-conc_1', gitRunner });
      const win2 = await openWindow({ resource: 'topic-conc_2', gitRunner });
      assert.ok(win1 && win2);

      const result = await closeWindow(win1, { worker: 'agy', gitRunner });
      assert.equal(result.concurrentWindows, 1);

      await closeWindow(win2, { worker: 'agy', gitRunner }); // drain the remaining window file
    });

    it('renders the bot-restarted fallback when worker is null, and carries a _Ref: s- token', async () => {
      process.env.PA_WORKER_EDIT_AUDIT = 'alert';
      const { openWindow, closeWindow } = await import('../src/lib/worker-edit-audit.js');
      const gitRunner = sequencedGitRunner(['', 'A  fake/body.ts\n']);

      let capturedSubject = '';
      let capturedBody = '';
      const win = await openWindow({ resource: 'topic-null-worker_1', gitRunner });
      const result = await closeWindow(win, {
        worker: null,
        gitRunner,
        notifyFn: async (subject: string, body: string) => {
          capturedSubject = subject;
          capturedBody = body;
          return { sent: true };
        },
      });

      assert.equal(result.findings.length, 1);
      assert.equal(capturedSubject, 'Unreserved worker edits: 1 path(s)');
      assert.match(capturedBody, /worker: `unknown \(bot restarted mid-dispatch\)`/);
      assert.match(capturedBody, /_Ref: s-[0-9a-f]{12}_/);
    });
  });

  describe('day cap (C7)', () => {
    it('skips notifyUser once the day-cap is already exhausted, without incrementing further', async () => {
      process.env.PA_WORKER_EDIT_AUDIT = 'alert';
      const { openWindow, closeWindow, windowDir } = await import('../src/lib/worker-edit-audit.js');
      await mkdir(windowDir(), { recursive: true });
      const todayKey = new Date().toISOString().slice(0, 10);
      await writeFile(join(windowDir(), 'alert-count.json'), JSON.stringify({ day: todayKey, count: 10 }), 'utf8');

      const gitRunner = sequencedGitRunner(['', 'A  fake/cap.ts\n']);
      let notifyCalls = 0;
      const win = await openWindow({ resource: 'topic-cap_1', gitRunner });
      const result = await closeWindow(win, {
        worker: 'agy',
        gitRunner,
        notifyFn: async () => { notifyCalls++; return { sent: true }; },
      });

      assert.equal(result.skipped, 'alert-cap');
      assert.equal(result.notified, false);
      assert.equal(notifyCalls, 0, 'notifyFn must not be called once the day-cap is exhausted');
    });

    it('resets to zero for today when the stored counter is from a stale day', async () => {
      process.env.PA_WORKER_EDIT_AUDIT = 'alert';
      const { openWindow, closeWindow, windowDir } = await import('../src/lib/worker-edit-audit.js');
      await mkdir(windowDir(), { recursive: true });
      await writeFile(join(windowDir(), 'alert-count.json'), JSON.stringify({ day: '2000-01-01', count: 10 }), 'utf8');

      const gitRunner = sequencedGitRunner(['', 'A  fake/reset.ts\n']);
      let notifyCalls = 0;
      const win = await openWindow({ resource: 'topic-reset_1', gitRunner });
      const result = await closeWindow(win, {
        worker: 'agy',
        gitRunner,
        notifyFn: async () => { notifyCalls++; return { sent: true }; },
      });

      assert.equal(result.skipped, undefined);
      assert.equal(notifyCalls, 1);
    });

    it('respects PA_WORKER_EDIT_AUDIT_MAX_ALERTS_PER_DAY when set to a custom value', async () => {
      process.env.PA_WORKER_EDIT_AUDIT = 'alert';
      process.env.PA_WORKER_EDIT_AUDIT_MAX_ALERTS_PER_DAY = '1';
      const { openWindow, closeWindow, windowDir } = await import('../src/lib/worker-edit-audit.js');
      await mkdir(windowDir(), { recursive: true });
      const todayKey = new Date().toISOString().slice(0, 10);
      await writeFile(join(windowDir(), 'alert-count.json'), JSON.stringify({ day: todayKey, count: 1 }), 'utf8');

      const gitRunner = sequencedGitRunner(['', 'A  fake/custom-cap.ts\n']);
      let notifyCalls = 0;
      const win = await openWindow({ resource: 'topic-customcap_1', gitRunner });
      const result = await closeWindow(win, {
        worker: 'agy',
        gitRunner,
        notifyFn: async () => { notifyCalls++; return { sent: true }; },
      });

      assert.equal(result.skipped, 'alert-cap');
      assert.equal(notifyCalls, 0);
    });
  });

  describe('listOpenWindows', () => {
    it('skips an unparseable window file without deleting it', async () => {
      const { listOpenWindows, windowDir } = await import('../src/lib/worker-edit-audit.js');
      await mkdir(windowDir(), { recursive: true });
      await writeFile(join(windowDir(), 'w-deadbeef0000.json'), '{ not valid json', 'utf8');

      const windows = await listOpenWindows();
      assert.deepEqual(windows, []);

      const filesAfter = await readdir(windowDir());
      assert.ok(filesAfter.includes('w-deadbeef0000.json'), 'the unparseable file must not be deleted');
    });
  });

  // ---------------------------------------------------------------------
  // C17 — the topic-7366 live specimen. Real reservation IDs/sessions and
  // (for four of the five) real, currently-held path lists captured via
  // `pa claims` at the start of this wave's execution. r-9839a079
  // (buildhost-voice-echo) had already been released by the time WP-1 was built —
  // its ONE concretely-stated path from the spec's own C20 is used for it
  // (projects/telegram-bot/src/main.ts). Eleven of the thirteen dirty paths
  // below are drawn from those real reservations' real path lists (trimmed
  // to eleven entries to match the spec's exact count); the remaining two —
  // `README.md` (modified) and `docs/DEVELOPMENT.md` (appeared) — are the
  // exact two the spec names as uncovered.
  // ---------------------------------------------------------------------
  describe('topic-7366 fixture (C17)', () => {
    it('yields exactly the two unreserved findings and none of the eleven reserved ones', async () => {
      const { diffSnapshots, filterUnreserved } = await import('../src/lib/worker-edit-audit.js');

      const reservedDirtyPaths = [
        // r-4981572c (buildhost-e2-buildlock)
        'pa/src/lib/build-lock.ts',
        'pa/tests/build-lock.test.ts',
        'docs/multi-session-protocol.md',
        // r-076b1994 (buildhost-e3-postmortem)
        'pa/src/lib/postmortem.ts',
        'pa/src/self-improver.ts',
        'pa/tests/self-improver.test.ts',
        // The postmortem index's real production location (PA_HOME since the
        // 2026-09-04 relocation) — the reservation this fixture reconstructs
        // would cover it today.
        join(paHome(), 'plans', 'INDEX.md'),
        // r-13d3507d (buildhost-e3-postmortem, sibling reservation)
        'pa/tests/postmortem.test.ts',
        // r-da6a3a63 (buildhost-ai171-families12) — trimmed to 3 of its 4 real
        // paths to land the fixture on the spec's exact "eleven" figure.
        'projects/telegram-bot/src/logic.ts',
        'projects/telegram-bot/src/tests/poll-loop.test.ts',
        'projects/telegram-bot/src/tests/poll-loop-maintenance.test.ts',
      ];
      assert.equal(reservedDirtyPaths.length, 11);

      const coveredPaths = [
        ...reservedDirtyPaths,
        // r-9839a079 (buildhost-voice-echo) — reconstructed from C20's one stated
        // fact; not itself dirty in this fixture, which is realistic (a
        // reservation can cover ground the current window never touches).
        'projects/telegram-bot/src/main.ts',
      ];

      const beforeEntries: Record<string, TreeEntry> = {};
      const afterEntries: Record<string, TreeEntry> = {};
      for (const p of reservedDirtyPaths) {
        beforeEntries[p] = { xy: ' M', mtimeMs: 1000, size: 100 };
        afterEntries[p] = { xy: ' M', mtimeMs: 2000, size: 200 }; // actively edited, but reserved
      }
      beforeEntries['README.md'] = { xy: ' M', mtimeMs: 1000, size: 100 };
      afterEntries['README.md'] = { xy: ' M', mtimeMs: 2000, size: 200 };
      // docs/DEVELOPMENT.md exists only in `after` — appeared during the window.
      afterEntries['docs/DEVELOPMENT.md'] = { xy: '??', mtimeMs: 3000, size: 50 };

      const before = snap(beforeEntries);
      const after = snap(afterEntries);

      const rawFindings = diffSnapshots(before, after);
      assert.equal(rawFindings.length, 13, 'thirteen dirty paths total (C17)');

      const findings = filterUnreserved(rawFindings, coveredPaths);
      assert.deepEqual(
        findings.slice().sort((a, b) => a.path.localeCompare(b.path)),
        [
          { path: 'README.md', kind: 'modified' },
          { path: 'docs/DEVELOPMENT.md', kind: 'appeared' },
        ].sort((a, b) => a.path.localeCompare(b.path)),
      );
    });
  });

  describe('module-string discipline (C19)', () => {
    it('every log() call in the module uses module "worker-edit-audit", never "reservations"', async () => {
      const source = await readFile(join(PA_ROOT, 'src', 'lib', 'worker-edit-audit.ts'), 'utf8');
      const moduleNames = [...source.matchAll(/log\(\s*'(?:debug|info|warn|error)'\s*,\s*'([^']+)'/g)].map((m) => m[1]);
      assert.ok(moduleNames.length > 0, 'expected at least one log() call in the module');
      for (const name of moduleNames) {
        assert.equal(name, 'worker-edit-audit', `log() call used module "${name}", expected "worker-edit-audit"`);
      }
    });
  });

  // ---------------------------------------------------------------------
  // Orphan ledger (Wave 2 WP-C, AI-189): every close that leaves still-dirty
  // paths records them durably so the daily-recon sweep can file
  // land-or-discard tasks to the owning topic — including covered-only
  // closes that alert nothing.
  // ---------------------------------------------------------------------
  describe('orphan ledger', () => {
    it('ledger records covered dirty findings with owner session', async () => {
      const { openWindow, closeWindow } = await import('../src/lib/worker-edit-audit.js');
      const { claim } = await import('../src/lib/reservations.js');
      const { readOrphanLedger } = await import('../src/lib/orphan-ledger.js');

      const claimed = await claim({ paths: ['fake/owned.ts'], session: 's-owner', note: 'owned work' });
      assert.equal(claimed.ok, true);

      const gitRunner = sequencedGitRunner(['', ' M fake/owned.ts\n']);
      const win = await openWindow({ resource: 'topic-ledger-owned_1', gitRunner });
      assert.ok(win);
      await closeWindow(win, {
        worker: 'agy',
        gitRunner,
        topic: { chatId: 7366, threadId: 42 },
        notifyFn: async () => ({ sent: true }),
      });

      const records = await readOrphanLedger();
      assert.equal(records.length, 1);
      assert.deepEqual(records[0].paths, ['fake/owned.ts']);
      assert.equal(records[0].owner_session, 's-owner', 'the covering reservation labels the owner');
      assert.equal(records[0].owner_topic, '7366_42', 'the caller-supplied dispatch topic rides the record');
      assert.equal(records[0].source, 'dispatch-close');
      assert.ok(records[0].released_at, 'an active reservation contributes its expiry as released_at');
    });

    it('ledger records unowned findings with null owner', async () => {
      const { openWindow, closeWindow } = await import('../src/lib/worker-edit-audit.js');
      const { readOrphanLedger } = await import('../src/lib/orphan-ledger.js');

      const gitRunner = sequencedGitRunner(['', 'A  fake/wild.ts\n']);
      const win = await openWindow({ resource: 'topic-ledger-wild_1', gitRunner });
      assert.ok(win);
      await closeWindow(win, {
        worker: 'agy',
        gitRunner,
        notifyFn: async () => ({ sent: true }),
      });

      const records = await readOrphanLedger();
      assert.equal(records.length, 1);
      assert.deepEqual(records[0].paths, ['fake/wild.ts']);
      assert.equal(records[0].owner_session, null);
      assert.equal(records[0].owner_topic, null, 'no topic option → null, the unknown lane');
      assert.equal(records[0].released_at, null);
    });

    it('closeWindow writes ledger once per close', async () => {
      const { openWindow, closeWindow } = await import('../src/lib/worker-edit-audit.js');
      const { claim } = await import('../src/lib/reservations.js');
      const { readOrphanLedger } = await import('../src/lib/orphan-ledger.js');

      const claimed = await claim({ paths: ['fake/owned.ts'], session: 's-once', note: 'once' });
      assert.equal(claimed.ok, true);

      const gitRunner = sequencedGitRunner([
        '', // open 1
        ' M fake/owned.ts\nA  fake/wild.ts\n', // close 1 — one covered + one unowned
        '', // open 2
        '', // close 2 — nothing dirty at all
      ]);

      const win1 = await openWindow({ resource: 'topic-ledger-once_1', gitRunner });
      assert.ok(win1);
      await closeWindow(win1, { worker: 'agy', gitRunner, notifyFn: async () => ({ sent: true }) });
      assert.equal(
        (await readOrphanLedger()).length,
        2,
        'one covered lane + one unowned lane — exactly two records, never duplicated by the notify path',
      );

      const win2 = await openWindow({ resource: 'topic-ledger-once_2', gitRunner });
      assert.ok(win2);
      await closeWindow(win2, { worker: 'agy', gitRunner });
      assert.equal(
        (await readOrphanLedger()).length,
        2,
        'a clean close (no findings, no coverage) writes no empty records',
      );
    });

    it('audit disabled writes no ledger', async () => {
      const { openWindow, closeWindow, windowDir } = await import('../src/lib/worker-edit-audit.js');
      const { readOrphanLedger, orphanLedgerPath } = await import('../src/lib/orphan-ledger.js');
      const { access } = await import('fs/promises');

      const gitRunner = sequencedGitRunner(['', ' M fake/x.ts\n']);
      const win = await openWindow({ resource: 'topic-ledger-disabled_1', gitRunner });
      assert.ok(win);
      process.env.PA_WORKER_EDIT_AUDIT = '0';
      const result = await closeWindow(win, { worker: 'agy', gitRunner });
      assert.equal(result.skipped, 'disabled');
      assert.deepEqual(await readOrphanLedger(), []);
      await assert.rejects(access(orphanLedgerPath()), 'no ledger file is created at all');
      assert.deepEqual(await listWindowFiles(windowDir()), []);
    });

    it('vanished findings are never ledgered (the path is already clean)', async () => {
      const { openWindow, closeWindow } = await import('../src/lib/worker-edit-audit.js');
      const { readOrphanLedger } = await import('../src/lib/orphan-ledger.js');

      const gitRunner = sequencedGitRunner([' M fake/gone.ts\n', '']);
      const win = await openWindow({ resource: 'topic-ledger-gone_1', gitRunner });
      assert.ok(win);
      const result = await closeWindow(win, { worker: 'agy', gitRunner, notifyFn: async () => ({ sent: true }) });
      assert.equal(result.findings.length, 1);
      assert.equal(result.findings[0].kind, 'vanished');
      assert.deepEqual(
        await readOrphanLedger(),
        [],
        'a vanished path left the dirty set — the sweep must not file a task for it',
      );
    });
  });

  describe('phase-1 awareness publication (§4.5)', () => {
    it('attribute mode (default) never calls notifyFn and returns notified false with the findings', async () => {
      const { openWindow, closeWindow } = await import('../src/lib/worker-edit-audit.js');
      const gitRunner = sequencedGitRunner(['', 'A  fake/attribute-mode.ts\n']);
      const win = await openWindow({ resource: 'topic-attribute_1', gitRunner });
      assert.ok(win);
      let notifyCalls = 0;
      const result = await closeWindow(win!, {
        worker: 'agy',
        gitRunner,
        notifyFn: async () => { notifyCalls++; return { sent: true }; },
      });
      assert.equal(notifyCalls, 0, 'attribute mode must never notify');
      assert.equal(result.notified, false);
      assert.deepEqual(result.findings, [{ path: 'fake/attribute-mode.ts', kind: 'appeared' }]);
    });

    it('alert mode body carries the published-automatically sentence and never "Claim before editing"', async () => {
      process.env.PA_WORKER_EDIT_AUDIT = 'alert';
      const { openWindow, closeWindow } = await import('../src/lib/worker-edit-audit.js');
      const gitRunner = sequencedGitRunner(['', 'A  fake/alert-text.ts\n']);
      const win = await openWindow({ resource: 'topic-alert-text_1', gitRunner });
      assert.ok(win);
      let capturedBody = '';
      await closeWindow(win!, {
        worker: 'agy',
        gitRunner,
        notifyFn: async (_subject: string, body: string) => { capturedBody = body; return { sent: true }; },
      });
      assert.match(capturedBody, /Worker edits are published automatically as awareness/);
      assert.ok(!/Claim before editing/.test(capturedBody), 'the retired claim-before-editing sentence must never appear');
    });

    it('openWindow with dispatchId writes the identity observation line', async () => {
      const { openWindow, windowIdentityPath } = await import('../src/lib/worker-edit-audit.js');
      const { observationFilePath, writerForDispatch, readObservationFile } = await import('../src/lib/observations.js');
      const win = await openWindow({
        resource: 'topic-identity_1',
        dispatchId: 'identwin001',
        provider: 'agy',
        gitRunner: sequencedGitRunner(['']),
      });
      assert.ok(win);
      const lines = await readObservationFile(observationFilePath(writerForDispatch('identwin001')));
      assert.equal(lines.length, 1);
      assert.deepEqual(lines[0].paths, [windowIdentityPath('topic-identity_1')]);
      assert.equal(lines[0].source, 'window');
      assert.equal(lines[0].provider, 'agy');
      assert.equal(lines[0].session, 'dispatch:topic-identity_1');
      assert.equal(lines[0].dispatchId, 'identwin001');
    });

    it('openWindow without dispatchId writes no observation file', async () => {
      const { openWindow } = await import('../src/lib/worker-edit-audit.js');
      const { observationsDir } = await import('../src/lib/observations.js');
      const win = await openWindow({ resource: 'topic-noident_1', gitRunner: sequencedGitRunner(['']) });
      assert.ok(win);
      let files: string[] = [];
      try { files = await readdir(observationsDir()); } catch { files = []; }
      assert.deepEqual(files, []);
    });

    it('closeWindow keeps an unreadable dispatch file instead of folding it as empty and unlinking it', async () => {
      const { openWindow, closeWindow } = await import('../src/lib/worker-edit-audit.js');
      const { observationFilePath, writerForDispatch } = await import('../src/lib/observations.js');
      const fsp = require('fs/promises') as typeof import('fs/promises');
      const gitRunner = sequencedGitRunner(['', ' M fake/unreadable-close.ts\n']);
      const win = await openWindow({ resource: 'topic-unreadclose_1', dispatchId: 'unreadcls01', provider: 'agy', gitRunner });
      assert.ok(win);
      const dispatchFile = observationFilePath(writerForDispatch('unreadcls01'));
      const realReadFile = fsp.readFile;
      (fsp as any).readFile = async (...args: any[]) => {
        if (typeof args[0] === 'string' && args[0] === dispatchFile) {
          const err = new Error('busy') as NodeJS.ErrnoException;
          err.code = 'EBUSY';
          throw err;
        }
        return (realReadFile as any)(...args);
      };
      try {
        await closeWindow(win!, { worker: 'agy', gitRunner });
      } finally {
        (fsp as any).readFile = realReadFile;
      }
      await access(dispatchFile); // kept for the prune job to fold later
    });

    it('a publishing openWindow whose before-snapshot is slow logs "window snapshot slow" with phase open', async () => {
      const { openWindow, SLOW_SNAPSHOT_WARN_MS } = await import('../src/lib/worker-edit-audit.js');
      const { flushLog } = await import('../src/lib/log.js');
      const slowOpenRunner: GitRunner = async (_repoRoot: string, args: string[]) => {
        if (args[0] === 'status') {
          await new Promise((r) => setTimeout(r, SLOW_SNAPSHOT_WARN_MS + 50));
          return { stdout: Buffer.alloc(0), stderr: Buffer.alloc(0), code: 0 };
        }
        if (args[0] === 'rev-parse') {
          return { stdout: Buffer.from('deadbeefdead\n', 'utf8'), stderr: Buffer.alloc(0), code: 0 };
        }
        return { stdout: Buffer.alloc(0), stderr: Buffer.alloc(0), code: 0 };
      };
      const win = await openWindow({ resource: 'topic-slowopen_1', dispatchId: 'slowopen001', provider: 'agy', gitRunner: slowOpenRunner });
      assert.ok(win);
      await flushLog();
      const logRaw = await readFile(join(paHome(), 'app.log.jsonl'), 'utf8').catch(() => '');
      const slowLines = logRaw.split('\n').filter((l) => l.includes('window snapshot slow'));
      assert.equal(slowLines.length, 1, 'the V3 instrument must see a slow open-phase snapshot');
      assert.equal(JSON.parse(slowLines[0]).phase, 'open');
    });

    it('tickWindow publishes a still-dirty changed path once, again after the refresh interval, and never a vanished path', async () => {
      const { openWindow, tickWindow, _setWindowTestDeps } = await import('../src/lib/worker-edit-audit.js');
      const { observationFilePath, writerForDispatch, readObservationFile, OBSERVATION_REFRESH_MS } =
        await import('../src/lib/observations.js');
      _setWindowTestDeps({ snapshotTtlMs: 0 });

      const gitRunner = sequencedGitRunner([
        '', // open
        ' M fake/tick-a.ts\n', // tick1 — first publish
        ' M fake/tick-a.ts\n', // tick2 — unchanged, inside the refresh interval
        ' M fake/tick-a.ts\n', // tick3 — past the refresh interval, republish
        '', // tick4 — vanished, must never publish
      ]);

      const win = await openWindow({
        resource: 'topic-tick_1',
        dispatchId: 'tickwin0001',
        provider: 'agy',
        gitRunner,
      });
      assert.ok(win);

      const t0 = Date.now();
      await tickWindow(win!, { gitRunner, now: t0 });
      await tickWindow(win!, { gitRunner, now: t0 + 1000 });
      await tickWindow(win!, { gitRunner, now: t0 + OBSERVATION_REFRESH_MS + 1000 });
      await tickWindow(win!, { gitRunner, now: t0 + OBSERVATION_REFRESH_MS + 2000 });

      const lines = await readObservationFile(observationFilePath(writerForDispatch('tickwin0001')));
      const tickACount = lines.filter((l) => l.paths.includes('fake/tick-a.ts')).length;
      assert.equal(tickACount, 2, 'published once, then again after the refresh interval — never in between, never once vanished');
    });

    it('tickWindow shares one git status across calls inside the snapshot TTL', async () => {
      const { openWindow, tickWindow, _setWindowTestDeps } = await import('../src/lib/worker-edit-audit.js');
      _setWindowTestDeps(null);
      let statusCalls = 0;
      const gitRunner: GitRunner = async (_repoRoot: string, args: string[]) => {
        if (args[0] === 'status') {
          statusCalls++;
          return { stdout: Buffer.from(' M fake/shared.ts\n', 'utf8'), stderr: Buffer.alloc(0), code: 0 };
        }
        if (args[0] === 'rev-parse') {
          return { stdout: Buffer.from('deadbeefdead\n', 'utf8'), stderr: Buffer.alloc(0), code: 0 };
        }
        return { stdout: Buffer.alloc(0), stderr: Buffer.alloc(0), code: 0 };
      };
      const win = await openWindow({
        resource: 'topic-tick-shared_1',
        dispatchId: 'sharedtick01',
        provider: 'agy',
        gitRunner: sequencedGitRunner(['']),
      });
      assert.ok(win);

      const now = Date.now();
      await tickWindow(win!, { gitRunner, now });
      await tickWindow(win!, { gitRunner, now: now + 1000 });
      assert.equal(statusCalls, 1, 'two ticks inside the snapshot TTL must share one git status call');
    });

    it('closeWindow folds the dispatch file into exactly one attribution record and deletes it', async () => {
      const { openWindow, tickWindow, closeWindow } = await import('../src/lib/worker-edit-audit.js');
      const { observationFilePath, writerForDispatch } = await import('../src/lib/observations.js');
      const { readOrphanLedger } = await import('../src/lib/orphan-ledger.js');

      const gitRunner = sequencedGitRunner([
        '', // open
        ' M fake/fold-a.ts\n', // tick
        ' M fake/fold-a.ts\nA  fake/fold-b.ts\n', // close
      ]);
      const win = await openWindow({ resource: 'topic-fold_1', dispatchId: 'foldwin0001', provider: 'agy', gitRunner });
      assert.ok(win);
      await tickWindow(win!, { gitRunner, now: Date.now() });

      await closeWindow(win!, { worker: 'agy', gitRunner, notifyFn: async () => ({ sent: true }) });

      const dispatchFile = observationFilePath(writerForDispatch('foldwin0001'));
      await assert.rejects(access(dispatchFile), 'a folded dispatch file must be unlinked');

      const attribs = await readOrphanLedger({ kinds: ['attribution'] });
      assert.equal(attribs.length, 1);
      assert.deepEqual(new Set(attribs[0].paths), new Set(['fake/fold-a.ts', 'fake/fold-b.ts']));
    });

    it('closeWindow with foldObservations false keeps the dispatch file and writes no attribution', async () => {
      const { openWindow, closeWindow } = await import('../src/lib/worker-edit-audit.js');
      const { observationFilePath, writerForDispatch } = await import('../src/lib/observations.js');
      const { readOrphanLedger } = await import('../src/lib/orphan-ledger.js');

      const gitRunner = sequencedGitRunner(['', 'A  fake/nofold.ts\n']);
      const win = await openWindow({ resource: 'topic-nofold_1', dispatchId: 'nofoldwin01', provider: 'agy', gitRunner });
      assert.ok(win);

      await closeWindow(win!, { worker: 'agy', gitRunner, foldObservations: false, notifyFn: async () => ({ sent: true }) });

      const dispatchFile = observationFilePath(writerForDispatch('nofoldwin01'));
      await access(dispatchFile); // must not throw — the file is kept

      const attribs = await readOrphanLedger({ kinds: ['attribution'] });
      assert.equal(attribs.length, 0);
    });

    it('closeWindow writes kind dispatch-close on both lanes', async () => {
      const { openWindow, closeWindow } = await import('../src/lib/worker-edit-audit.js');
      const { claim } = await import('../src/lib/reservations.js');
      const { readOrphanLedger } = await import('../src/lib/orphan-ledger.js');

      const claimed = await claim({ paths: ['fake/kind-owned.ts'], session: 's-kind', note: 'kind test' });
      assert.equal(claimed.ok, true);

      const gitRunner = sequencedGitRunner(['', ' M fake/kind-owned.ts\nA  fake/kind-wild.ts\n']);
      const win = await openWindow({ resource: 'topic-ledger-kind_1', gitRunner });
      assert.ok(win);
      await closeWindow(win!, { worker: 'agy', gitRunner, notifyFn: async () => ({ sent: true }) });

      const records = await readOrphanLedger();
      assert.equal(records.length, 2);
      for (const r of records) assert.equal(r.kind, 'dispatch-close');
    });

    it("closeWindow on git failure still folds a publishing window's observations", async () => {
      const { openWindow, tickWindow, closeWindow } = await import('../src/lib/worker-edit-audit.js');
      const { observationFilePath, writerForDispatch } = await import('../src/lib/observations.js');
      const { readOrphanLedger } = await import('../src/lib/orphan-ledger.js');

      const win = await openWindow({
        resource: 'topic-gitfail-fold_1',
        dispatchId: 'gitfailfold1',
        provider: 'agy',
        gitRunner: sequencedGitRunner(['']),
      });
      assert.ok(win);
      const tickRunner = sequencedGitRunner([' M fake/gitfail-fold.ts\n']);
      await tickWindow(win!, { gitRunner: tickRunner, now: Date.now() });

      const result = await closeWindow(win!, { worker: 'agy', gitRunner: failingGitRunner });
      assert.equal(result.skipped, 'git-failed');

      const dispatchFile = observationFilePath(writerForDispatch('gitfailfold1'));
      await assert.rejects(access(dispatchFile));

      const attribs = await readOrphanLedger({ kinds: ['attribution'] });
      assert.equal(attribs.length, 1);
      assert.deepEqual(attribs[0].paths, ['fake/gitfail-fold.ts']);
    });

    it("a close's publish lines carry win.botPid, not the closing process's pid", async () => {
      const { openWindow, closeWindow } = await import('../src/lib/worker-edit-audit.js');
      const { observationFilePath, writerForDispatch, readObservationFile } = await import('../src/lib/observations.js');
      const { spawn } = await import('child_process');

      const child = spawn(process.execPath, ['-e', 'setTimeout(() => {}, 30000)'], { stdio: 'ignore' });
      try {
        const livePid = child.pid!;
        const gitRunner = sequencedGitRunner(['', 'A  fake/botpid.ts\n']);
        const win = await openWindow({ resource: 'topic-botpid_1', dispatchId: 'botpidwin01', provider: 'agy', gitRunner });
        assert.ok(win);
        win!.botPid = livePid;

        await closeWindow(win!, { worker: null, gitRunner, foldObservations: false });

        const lines = await readObservationFile(observationFilePath(writerForDispatch('botpidwin01')));
        const nonIdentity = lines.filter((l) => !l.paths.every((p) => p.startsWith('@')));
        assert.ok(nonIdentity.length > 0, 'the close must have published a non-identity line');
        for (const l of nonIdentity) {
          assert.equal(l.pid, livePid, "window append records carry win.botPid, never the closing process's pid");
          assert.notEqual(l.pid, process.pid);
        }
      } finally {
        child.kill();
      }
    });

    it('a tick that resolves after close appends nothing and leaves no dispatch file', async () => {
      const { openWindow, tickWindow, closeWindow } = await import('../src/lib/worker-edit-audit.js');
      const { observationFilePath, writerForDispatch } = await import('../src/lib/observations.js');
      const { readOrphanLedger } = await import('../src/lib/orphan-ledger.js');

      const win = await openWindow({
        resource: 'topic-race_1',
        dispatchId: 'racewin0001',
        provider: 'agy',
        gitRunner: sequencedGitRunner(['']),
      });
      assert.ok(win);

      let releaseTick: (() => void) | null = null;
      const gate = new Promise<void>((resolve) => { releaseTick = resolve; });
      const slowGitRunner: GitRunner = async (_repoRoot: string, args: string[]) => {
        if (args[0] === 'status') {
          await gate;
          return { stdout: Buffer.from('A  fake/race.ts\n', 'utf8'), stderr: Buffer.alloc(0), code: 0 };
        }
        if (args[0] === 'rev-parse') {
          return { stdout: Buffer.from('deadbeefdead\n', 'utf8'), stderr: Buffer.alloc(0), code: 0 };
        }
        return { stdout: Buffer.alloc(0), stderr: Buffer.alloc(0), code: 0 };
      };

      const tickPromise = tickWindow(win!, { gitRunner: slowGitRunner, now: Date.now() });
      await new Promise((r) => setImmediate(r));
      const closePromise = closeWindow(win!, { worker: 'agy', gitRunner: sequencedGitRunner(['A  fake/race.ts\n']) });
      await new Promise((r) => setImmediate(r));
      releaseTick!();

      const [, tickResult] = await Promise.all([closePromise, tickPromise]);
      assert.equal(tickResult.skipped, undefined);

      const dispatchFile = observationFilePath(writerForDispatch('racewin0001'));
      await assert.rejects(access(dispatchFile), 'the tick/close race must never leave a re-created dispatch file behind');

      const attribs = await readOrphanLedger({ kinds: ['attribution'] });
      assert.equal(attribs.length, 1);
      assert.deepEqual(attribs[0].paths, ['fake/race.ts'], "the in-flight tick's write must be folded, not lost or orphaned");
    });

    describe('OQ1 window exclusion (a foreign hook observation wins over diff-based attribution)', () => {
      it('excludes a path a foreign hook observed AFTER the window opened, from both publish and fold', async () => {
        const { openWindow, tickWindow, closeWindow } = await import('../src/lib/worker-edit-audit.js');
        const { appendObservation, observationFilePath, writerForDispatch, readObservationFile } =
          await import('../src/lib/observations.js');
        const { readOrphanLedger } = await import('../src/lib/orphan-ledger.js');

        const gitRunner = sequencedGitRunner([
          '', // open
          ' M fake/oq1-a.ts\n', // tick
          ' M fake/oq1-a.ts\n', // close
        ]);
        const win = await openWindow({ resource: 'topic-oq1a_1', dispatchId: 'oq1win0001', provider: 'agy', gitRunner });
        assert.ok(win);

        // Foreign hook observation, timestamped after the window opened.
        await appendObservation('foreign-hook-writer', {
          source: 'hook',
          provider: 'claude',
          session: 'foreign-hook-session',
          paths: ['fake/oq1-a.ts'],
        });

        await tickWindow(win!, { gitRunner, now: Date.now() });
        await closeWindow(win!, { worker: 'agy', gitRunner, notifyFn: async () => ({ sent: true }) });

        const dispatchFile = observationFilePath(writerForDispatch('oq1win0001'));
        const lines = await readObservationFile(dispatchFile);
        assert.ok(
          !lines.some((l) => l.paths.includes('fake/oq1-a.ts')),
          'a foreign-hook-owned path must never be published under the window\'s own dispatch identity',
        );

        const attribs = await readOrphanLedger({ kinds: ['attribution'] });
        const windowFold = attribs.filter((r) => r.owner_dispatch_id === 'oq1win0001');
        for (const r of windowFold) {
          assert.ok(!r.paths.includes('fake/oq1-a.ts'), 'the window fold must not attribute a foreign-owned path');
        }
      });

      it('still attributes a path whose foreign observation predates the window opening', async () => {
        const { openWindow, tickWindow, closeWindow } = await import('../src/lib/worker-edit-audit.js');
        const { appendObservation, observationFilePath, writerForDispatch, readObservationFile } =
          await import('../src/lib/observations.js');

        // Foreign hook observation, timestamped well BEFORE the window opens below.
        await appendObservation('foreign-hook-writer-old', {
          source: 'hook',
          provider: 'claude',
          session: 'foreign-hook-session-old',
          paths: ['fake/oq1-b.ts'],
          ts: new Date(Date.now() - 60_000).toISOString(),
        });

        const gitRunner = sequencedGitRunner([
          '', // open
          ' M fake/oq1-b.ts\n', // tick
        ]);
        const win = await openWindow({ resource: 'topic-oq1b_1', dispatchId: 'oq1win0002', provider: 'agy', gitRunner });
        assert.ok(win);

        await tickWindow(win!, { gitRunner, now: Date.now() });

        const dispatchFile = observationFilePath(writerForDispatch('oq1win0002'));
        const lines = await readObservationFile(dispatchFile);
        assert.ok(
          lines.some((l) => l.paths.includes('fake/oq1-b.ts')),
          'a foreign observation that predates the window opening must not suppress attribution',
        );
      });

      it('still attributes a path observed only by another window (source "window" is never grounds for exclusion)', async () => {
        const { openWindow, tickWindow } = await import('../src/lib/worker-edit-audit.js');
        const { appendObservation, observationFilePath, writerForDispatch, readObservationFile } =
          await import('../src/lib/observations.js');

        const gitRunner = sequencedGitRunner([
          '', // open
          ' M fake/oq1-c.ts\n', // tick
        ]);
        const win = await openWindow({ resource: 'topic-oq1c_1', dispatchId: 'oq1win0003', provider: 'agy', gitRunner });
        assert.ok(win);

        // Another dispatch window's own publish of the same path, after this
        // window opened — source 'window', not 'hook'/'plugin'.
        await appendObservation('dispatch-otherwindow01', {
          source: 'window',
          provider: 'agy',
          session: 'dispatch:topic-oq1c-other_1',
          dispatchId: 'otherwindow01',
          paths: ['fake/oq1-c.ts'],
        });

        await tickWindow(win!, { gitRunner, now: Date.now() });

        const dispatchFile = observationFilePath(writerForDispatch('oq1win0003'));
        const lines = await readObservationFile(dispatchFile);
        assert.ok(
          lines.some((l) => l.paths.includes('fake/oq1-c.ts')),
          'another window\'s own publish is not a foreign hook/plugin observation and must not exclude the path',
        );
      });

      it('fails open (attributes everything) and logs a warning when the observation store read throws', async () => {
        const { openWindow, tickWindow } = await import('../src/lib/worker-edit-audit.js');
        const { observationFilePath, writerForDispatch, readObservationFile } = await import('../src/lib/observations.js');
        const { flushLog } = await import('../src/lib/log.js');

        // A directory in place of a `.jsonl` observation file makes
        // readFile() throw EISDIR (not ENOENT) inside readObserved's reader,
        // simulating a genuine read failure.
        await mkdir(join(paHome(), 'observations', 'evilwriter.jsonl'), { recursive: true });

        const gitRunner = sequencedGitRunner([
          '', // open
          ' M fake/oq1-d.ts\n', // tick
        ]);
        const win = await openWindow({ resource: 'topic-oq1d_1', dispatchId: 'oq1win0004', provider: 'agy', gitRunner });
        assert.ok(win);

        await tickWindow(win!, { gitRunner, now: Date.now() });
        await flushLog();

        const dispatchFile = observationFilePath(writerForDispatch('oq1win0004'));
        const lines = await readObservationFile(dispatchFile);
        assert.ok(
          lines.some((l) => l.paths.includes('fake/oq1-d.ts')),
          'a read failure must fail OPEN — attribute/publish everything, exactly like today',
        );

        const logRaw = await readFile(join(paHome(), 'app.log.jsonl'), 'utf8').catch(() => '');
        assert.ok(
          logRaw.includes('foreign-observation read failed'),
          'a read failure must log a warning',
        );
      });

      it('excludes a path covered by an ACTIVE reservation held by a different owner (item 2, 2026-09-25)', async () => {
        const { openWindow, tickWindow } = await import('../src/lib/worker-edit-audit.js');
        const { observationFilePath, writerForDispatch, readObservationFile } = await import('../src/lib/observations.js');
        const { claim } = await import('../src/lib/reservations.js');

        await claim({ paths: ['fake/reserved-oq2.ts'], session: 'foreign-reservation-session', note: "someone else's work" });

        const gitRunner = sequencedGitRunner([
          '', // open
          ' M fake/reserved-oq2.ts\n', // tick
        ]);
        const win = await openWindow({ resource: 'topic-oq2a_1', dispatchId: 'oq2win0001', provider: 'agy', gitRunner });
        assert.ok(win);

        await tickWindow(win!, { gitRunner, now: Date.now() });

        const dispatchFile = observationFilePath(writerForDispatch('oq2win0001'));
        const lines = await readObservationFile(dispatchFile);
        assert.ok(
          !lines.some((l) => l.paths.includes('fake/reserved-oq2.ts')),
          "a path covered by another session's active reservation must never be published under this window's own identity",
        );
      });

      it('does NOT exclude a path covered by the window\'s OWN reservation (same identity as the claim() comparison)', async () => {
        const { openWindow, tickWindow } = await import('../src/lib/worker-edit-audit.js');
        const { observationFilePath, writerForDispatch, readObservationFile } = await import('../src/lib/observations.js');
        const { claim } = await import('../src/lib/reservations.js');

        // Same identity string the window itself publishes under
        // (`dispatch:<resource>`) — must not be treated as foreign.
        await claim({ paths: ['fake/own-oq2.ts'], session: 'dispatch:topic-oq2b_1', note: 'own claim' });

        const gitRunner = sequencedGitRunner([
          '', // open
          ' M fake/own-oq2.ts\n', // tick
        ]);
        const win = await openWindow({ resource: 'topic-oq2b_1', dispatchId: 'oq2win0002', provider: 'agy', gitRunner });
        assert.ok(win);

        await tickWindow(win!, { gitRunner, now: Date.now() });

        const dispatchFile = observationFilePath(writerForDispatch('oq2win0002'));
        const lines = await readObservationFile(dispatchFile);
        assert.ok(
          lines.some((l) => l.paths.includes('fake/own-oq2.ts')),
          "the window's own reservation (same session identity) must not exclude its own path",
        );
      });

      it('fails open (attributes everything) and logs a warning when the reservation read throws (item 2 fail-open)', async () => {
        const { openWindow, tickWindow, _setWindowTestDeps } = await import('../src/lib/worker-edit-audit.js');
        const { observationFilePath, writerForDispatch, readObservationFile } = await import('../src/lib/observations.js');
        const { flushLog } = await import('../src/lib/log.js');

        _setWindowTestDeps({
          readActiveFn: async () => {
            throw new Error('simulated reservations.json read failure');
          },
        });

        const gitRunner = sequencedGitRunner([
          '', // open
          ' M fake/oq2-fail.ts\n', // tick
        ]);
        const win = await openWindow({ resource: 'topic-oq2fail_1', dispatchId: 'oq2win0003', provider: 'agy', gitRunner });
        assert.ok(win);

        await tickWindow(win!, { gitRunner, now: Date.now() });
        await flushLog();

        const dispatchFile = observationFilePath(writerForDispatch('oq2win0003'));
        const lines = await readObservationFile(dispatchFile);
        assert.ok(
          lines.some((l) => l.paths.includes('fake/oq2-fail.ts')),
          'a reservation read failure must fail OPEN — attribute/publish everything, today\'s behavior',
        );

        const logRaw = await readFile(join(paHome(), 'app.log.jsonl'), 'utf8').catch(() => '');
        assert.ok(
          logRaw.includes('foreign-reservation read failed'),
          'a reservation read failure must log a warning',
        );
      });
    });
  });
});
