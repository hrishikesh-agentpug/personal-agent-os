import './test-env-guard.js';
import { describe, it, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp } from 'fs/promises';
import { existsSync, writeFileSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import { runEndOfDayCommit } from '../src/lib/maintenance/jobs/end-of-day-commit.js';
import type { EndOfDayCommitDeps } from '../src/lib/maintenance/jobs/end-of-day-commit.js';
import type { MaintenanceJobContext } from '../src/lib/maintenance/types.js';
import type { BrainSweepResult } from '../src/lib/brain-sweep.js';
import { rmRetry } from './rm-retry.js';

const CTX: MaintenanceJobContext = { now: 1_000_000_000, everyMs: 86_400_000 };

const SWEEP_RESULT: BrainSweepResult = {
  committed: [{ label: 'unattributed', paths: ['a.ts', 'b.ts'] }],
  deferred: [{ path: 'c.ts', reason: 'recently-edited' }],
  alertSent: false,
  refId: 's-abcdef123456',
};

interface Harness {
  deps: EndOfDayCommitDeps;
  sweepCalls: Array<Record<string, unknown>>;
  notifyCalls: Array<{ subject: string; body: string; opts?: any }>;
  spawnCalls: Array<{ cmd: string; args: string[]; opts: any; unrefCalled: boolean }>;
  lockEvents: string[];
  setConfig: (gitWorkflow: Record<string, unknown> | undefined, rest?: Record<string, unknown>) => void;
  setSweepResult: (r: BrainSweepResult | Error) => void;
  setGuard: (r: { allowed: boolean; reason: string }) => void;
  lockAvailable: (v: boolean) => void;
  repoRoot: string;
}

function makeHarness(): Harness {
  const h: Harness = {
    repoRoot: join(tmpdir(), `pa-eod-${Math.random().toString(36).slice(2)}`),
    sweepCalls: [],
    notifyCalls: [],
    spawnCalls: [],
    lockEvents: [],
    deps: {} as EndOfDayCommitDeps,
    setConfig: () => {},
    setSweepResult: () => {},
    setGuard: () => {},
    lockAvailable: () => {},
  };

  let gitWorkflow: Record<string, unknown> | undefined = { enabled: true, commit: 'end_of_day' };
  let sweepResult: BrainSweepResult | Error = SWEEP_RESULT;
  let guard = { allowed: true, reason: 'opted in' };
  let lockOk = true;

  h.setConfig = (gw, rest) => { gitWorkflow = gw; void rest; };
  h.setSweepResult = (r) => { sweepResult = r; };
  h.setGuard = (g) => { guard = g; };
  h.lockAvailable = (v) => { lockOk = v; };

  h.deps = {
    loadConfigFn: (async () => ({ git_workflow: gitWorkflow })) as never,
    gitRemoteUrlFn: async () => 'https://github.com/someuser/own-pa.git',
    guardFn: async () => guard,
    acquireLockFn: (async (resource: string, agent: string) => {
      h.lockEvents.push(`acquire:${resource}:${agent}:${lockOk}`);
      return lockOk;
    }) as never,
    releaseLockFn: (async (resource: string, agent: string) => {
      h.lockEvents.push(`release:${resource}:${agent}`);
    }) as never,
    sweepFn: (async (deps?: Record<string, unknown>) => {
      h.sweepCalls.push(deps ?? {});
      if (sweepResult instanceof Error) throw sweepResult;
      return sweepResult;
    }) as never,
    notifyFn: (async (subject: string, body: string, opts?: any) => {
      h.notifyCalls.push({ subject, body, opts });
      return { sent: true, suppressed: false };
    }) as never,
    spawnFn: ((cmd: string, args: string[], opts: any) => {
      const entry = { cmd, args, opts, unrefCalled: false };
      h.spawnCalls.push(entry);
      return { unref() { entry.unrefCalled = true; } } as never;
    }) as never,
    repoRootFn: async () => h.repoRoot,
  };

  return h;
}

let tempDir: string;

beforeEach(async () => {
  tempDir = await mkdtemp(join(tmpdir(), 'pa-end-of-day-commit-'));
  process.env.PA_HOME = tempDir;
  process.env.PA_IDLE_GATE = '1';
});

afterEach(async () => {
  await rmRetry(tempDir);
  delete process.env.PA_IDLE_GATE;
});

describe('runEndOfDayCommit skip ladder', () => {
  it("commit manual/off skips with detail.skipped and never takes the lock or sweeps", async () => {
    for (const commit of ['manual', 'off']) {
      const h = makeHarness();
      h.setConfig({ enabled: true, commit });
      const r = await runEndOfDayCommit(CTX, h.deps);
      assert.equal(r.touched, 0);
      assert.equal((r.detail as any).skipped, commit);
      assert.equal(h.lockEvents.length, 0, 'no lock acquisition on a cadence skip');
      assert.equal(h.sweepCalls.length, 0, 'no sweep on a cadence skip');
    }
  });

  it('enabled false skips with the enabled-resolution reason', async () => {
    const h = makeHarness();
    h.setConfig({ enabled: false });
    const r = await runEndOfDayCommit(CTX, h.deps);
    assert.equal(r.touched, 0);
    assert.equal((r.detail as any).skipped, 'disabled');
    assert.match(String((r.detail as any).reason), /enabled: false/);
  });

  it('a config load failure skips config-unreadable', async () => {
    const h = makeHarness();
    h.deps.loadConfigFn = (async () => { throw new Error('yaml broken'); }) as never;
    const r = await runEndOfDayCommit(CTX, h.deps);
    assert.deepEqual(r.detail, { skipped: 'config-unreadable' });
  });

  it('git-guard refusal skips with the guard reason', async () => {
    const h = makeHarness();
    h.setConfig({ enabled: true, commit: 'end_of_day' });
    h.setGuard({ allowed: false, reason: 'not inside a git work tree (x)' });
    const r = await runEndOfDayCommit(CTX, h.deps);
    assert.equal((r.detail as any).skipped, 'git-guard');
    assert.equal((r.detail as any).reason, 'not inside a git work tree (x)');
    assert.equal(h.lockEvents.length, 0);
  });

  it("lock unavailable skips 'lock-held' and never calls runBrainSweep (witness: an unlocked sweep can interleave with a concurrent git-workflow skill)", async () => {
    const h = makeHarness();
    h.lockAvailable(false);
    const r = await runEndOfDayCommit(CTX, h.deps);
    assert.equal(r.touched, 0);
    assert.deepEqual(r.detail, { skipped: 'lock-held' });
    assert.equal(h.sweepCalls.length, 0);
  });
});

describe('runEndOfDayCommit full run', () => {
  it('acquires the lock, calls runBrainSweep with the exact §4.4 dep set, and releases the lock even on a sweep throw', async () => {
    const h = makeHarness();
    const r = await runEndOfDayCommit(CTX, h.deps);
    assert.equal(h.lockEvents.filter((e) => e.startsWith('acquire:')).length, 1);
    assert.equal(h.sweepCalls.length, 1);
    const deps = h.sweepCalls[0];
    assert.equal(deps['skillHeldLock'], true, 'C7: the sweep must not self-defer on its own lock');
    assert.equal(deps['selfSession'], 'end-of-day-commit');
    assert.equal(deps['scope'], 'tracked');
    assert.equal(deps['liveOwnerWindowMs'], 86_400_000);
    assert.equal(deps['unattributedCommitAfter'], 3);
    assert.equal(deps['alert'], false, 'default report quiet ⇒ no alert');
    const msg = (deps['commitMessageFn'] as (a: { istDate: string; label: string }) => string)({ istDate: '2026-09-26', label: 'unattributed' });
    assert.equal(msg, 'chore(auto): end-of-day commit 2026-09-26 — unattributed');
    assert.ok(h.lockEvents.includes('release:skill-exclusive:git-workflow:end-of-day-commit'), 'the lock is released');
    assert.equal(r.touched, 2, 'touched counts the committed paths');
    assert.deepEqual((r.detail as any).committed, SWEEP_RESULT.committed);
    assert.deepEqual((r.detail as any).deferred, SWEEP_RESULT.deferred);
    assert.equal((r.detail as any).refId, 's-abcdef123456');

    // Release even on a sweep throw — and the throw propagates (a git failure pages).
    const h2 = makeHarness();
    h2.setSweepResult(new Error('git failed'));
    await assert.rejects(() => runEndOfDayCommit(CTX, h2.deps), /git failed/);
    assert.ok(
      h2.lockEvents.includes('release:skill-exclusive:git-workflow:end-of-day-commit'),
      'release runs in finally even when the sweep throws',
    );
  });

  it('report summary sends one notify with no thread override and the committed/deferred body; quiet sends nothing', async () => {
    const h = makeHarness();
    h.setConfig({ enabled: true, commit: 'end_of_day', report: 'summary' });
    await runEndOfDayCommit(CTX, h.deps);
    assert.equal(h.notifyCalls.length, 1);
    const call = h.notifyCalls[0];
    assert.equal(call.subject, 'End-of-day commit: 1 group(s), 1 deferred');
    assert.match(call.body, /• unattributed: 2 file\(s\)/);
    assert.match(call.body, /• deferred: c\.ts — recently-edited/);
    assert.match(call.body, /_Ref: s-abcdef123456_/);
    assert.equal(
      call.opts.topic,
      undefined,
      'the retired report_thread override no longer rides the report (2026-11-18 strays)',
    );
    assert.equal(call.opts.severity, 'info');
    assert.equal(call.opts.dedupKey, 'end-of-day-commit-report');
    assert.equal(call.opts.dedupWindowMs, 86_400_000);

    const quiet = makeHarness();
    await runEndOfDayCommit(CTX, quiet.deps);
    assert.equal(quiet.notifyCalls.length, 0, 'default quiet reports nothing');

    const empty = makeHarness();
    empty.setConfig({ enabled: true, commit: 'end_of_day', report: 'full' });
    empty.setSweepResult({ committed: [], deferred: [], alertSent: false, refId: 's-000000000001' });
    await runEndOfDayCommit(CTX, empty.deps);
    assert.equal(empty.notifyCalls.length, 1);
    assert.equal(empty.notifyCalls[0].body, 'Nothing to commit.');
  });

});

describe('runEndOfDayCommit push arm (pushcad 2026-11-18)', () => {
  /** Local YYYY-MM-DD — the same formula the job uses for the already-dispatched
   *  idempotence guard. */
  function todayLocal(): string {
    const d = new Date();
    return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
  }
  /** The pair the degenerate ref map dispatches: framework.release (spec 2.9). */
  function writeState(home: string, state: Record<string, unknown>): void {
    writeFileSync(join(home, 'push-cadence-state.framework.release.json'), JSON.stringify(state), 'utf8');
  }

  it('push disabled (default config, no push key) ⇒ zero spawns and detail.push = { skipped: push-disabled }', async () => {
    const h = makeHarness();
    h.setConfig({ enabled: true, commit: 'end_of_day' });
    const r = await runEndOfDayCommit(CTX, h.deps);
    assert.equal(h.spawnCalls.length, 0, 'a default config never spawns the cadence wrapper');
    assert.deepEqual((r.detail as any).push, { skipped: 'push-disabled' });
    // The commit path is untouched by the folded push detail.
    assert.equal(r.touched, 2);
    assert.deepEqual((r.detail as any).committed, SWEEP_RESULT.committed);
    assert.equal((r.detail as any).refId, 's-abcdef123456');
  });

  it('push: true + fresh state ⇒ exactly one DETACHED spawn of the wrapper (argv, opts, unref, existsSync pin)', async () => {
    const h = makeHarness();
    h.setConfig({ enabled: true, commit: 'end_of_day', push: true });
    const r = await runEndOfDayCommit(CTX, h.deps);
    assert.equal(h.spawnCalls.length, 1);
    const call = h.spawnCalls[0];
    assert.equal(call.cmd, process.execPath, 'the wrapper runs under the same node');
    assert.deepEqual(
      call.args.slice(1),
      ['--flow', 'release', '--repo-root', h.repoRoot],
      'the degenerate framework arm: --flow release, no --repo, always --repo-root (spec 2.9)',
    );
    const script = call.args[0];
    assert.ok(script.endsWith(join('pa', 'scripts', 'push-cadence.mjs')), `wrapper path in argv: ${script}`);
    // The job→wrapper file pairing is pinned, not assumed: the SAME relative path
    // exists in the REAL repo (this harness's repoRootFn points at a temp dir).
    const realRepoRoot = join(__dirname.includes('dist') ? join(__dirname, '..', '..', '..') : join(__dirname, '..', '..'));
    assert.ok(
      existsSync(join(realRepoRoot, 'pa', 'scripts', 'push-cadence.mjs')),
      'the spawned wrapper script exists in the real repo',
    );
    assert.equal(call.opts.detached, true, 'the dispatch is detached');
    assert.equal(call.opts.windowsHide, true);
    assert.equal(call.opts.stdio, 'ignore');
    assert.equal(call.opts.cwd, h.repoRoot);
    assert.equal(call.unrefCalled, true, 'the child is unref’d — the lane never blocks on the push');
    assert.deepEqual((r.detail as any).push, { dispatched: true });
    assert.equal((r.detail as any).refId, 's-abcdef123456', 'existing detail keys are undisturbed');
  });

  it('push: true + lastDispatchDay === today ⇒ skip already-dispatched, zero spawns', async () => {
    const h = makeHarness();
    h.setConfig({ enabled: true, commit: 'end_of_day', push: true });
    writeState(tempDir, { version: 1, lastDispatchDay: todayLocal(), lastDispatchAtMs: Date.now(), inFlight: false });
    const r = await runEndOfDayCommit(CTX, h.deps);
    assert.equal(h.spawnCalls.length, 0);
    assert.deepEqual((r.detail as any).push, { skipped: 'already-dispatched' });
  });

  it('push: true + fresh inFlight ⇒ skip push-still-in-flight, zero spawns', async () => {
    const h = makeHarness();
    h.setConfig({ enabled: true, commit: 'end_of_day', push: true });
    writeState(tempDir, { version: 1, lastDispatchDay: '', lastDispatchAtMs: Date.now(), inFlight: true });
    const r = await runEndOfDayCommit(CTX, h.deps);
    assert.equal(h.spawnCalls.length, 0);
    assert.deepEqual((r.detail as any).push, { skipped: 'push-still-in-flight' });
  });

  it('push: true + STALE inFlight (7h old) ⇒ dispatches anyway (the wrapper owns the accounting)', async () => {
    const h = makeHarness();
    h.setConfig({ enabled: true, commit: 'end_of_day', push: true });
    writeState(tempDir, {
      version: 1,
      lastDispatchDay: '',
      lastDispatchAtMs: Date.now() - 7 * 3_600_000,
      inFlight: true,
    });
    const r = await runEndOfDayCommit(CTX, h.deps);
    assert.equal(h.spawnCalls.length, 1, 'a stale inFlight flag never blocks tonight’s dispatch');
    assert.deepEqual((r.detail as any).push, { dispatched: true });
  });

  it('push: true + commit manual ⇒ sweep skipped AND the arm dispatched (the independence pin)', async () => {
    const h = makeHarness();
    h.setConfig({ enabled: true, commit: 'manual', push: true });
    const r = await runEndOfDayCommit(CTX, h.deps);
    assert.equal(h.lockEvents.length, 0, 'no commit lock on a manual cadence');
    assert.equal(h.sweepCalls.length, 0, 'no sweep on a manual cadence');
    assert.equal((r.detail as any).skipped, 'manual');
    assert.deepEqual((r.detail as any).push, { dispatched: true }, 'the push arm is independent of the commit cadence');
  });

  it('spawn-throw ⇒ ONE push-cadence-dispatch-failed notify and the job does NOT throw', async () => {
    const h = makeHarness();
    h.setConfig({ enabled: true, commit: 'end_of_day', push: true });
    h.deps.spawnFn = (() => { throw new Error('spawn refused'); }) as never;
    const r = await runEndOfDayCommit(CTX, h.deps);
    assert.equal(h.notifyCalls.length, 1);
    assert.equal(h.notifyCalls[0].subject, 'Push cadence dispatch failed');
    assert.equal(h.notifyCalls[0].opts.dedupKey, 'push-cadence-dispatch-failed');
    assert.equal(h.notifyCalls[0].opts.dedupWindowMs, 86_400_000);
    assert.equal(h.notifyCalls[0].opts.severity, 'warn');
    assert.match(String((r.detail as any).dispatchFailed ?? (r.detail as any).push?.dispatchFailed), /spawn refused/);
  });

  it('a corrupt state file fails open: the arm proceeds as if state were default', async () => {
    const h = makeHarness();
    h.setConfig({ enabled: true, commit: 'end_of_day', push: true });
    writeFileSync(join(tempDir, 'push-cadence-state.framework.release.json'), '{not json at all', 'utf8');
    const r = await runEndOfDayCommit(CTX, h.deps);
    assert.equal(h.spawnCalls.length, 1, 'corrupt state = default = dispatch');
    assert.deepEqual((r.detail as any).push, { dispatched: true });
  });
});
