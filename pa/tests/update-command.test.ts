import './test-env-guard.js';
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import type { ChildProcess } from 'child_process';
import { join } from 'path';
import { mkdtempSync, readFileSync, rmSync } from 'fs';
import { tmpdir } from 'os';
import { exclusiveLockKey } from '../src/commands/run.js';
import { updateCommand, type GitCallResult, type UpdateDeps } from '../src/commands/update.js';

// ---- fake git: canned results keyed by `args.join(' ')`, every call logged ----

type GitTable = Record<string, GitCallResult | (() => GitCallResult)>;

const ok = (stdout = ''): GitCallResult => ({ code: 0, stdout, stderr: '' });
const fail = (stderr = ''): GitCallResult => ({ code: 1, stdout: '', stderr });

function fakeGit(log: string[][], table: GitTable): NonNullable<UpdateDeps['gitFn']> {
  return async (args: string[]) => {
    log.push([...args]);
    const entry = table[args.join(' ')];
    if (!entry) return fail(`fakeGit: unexpected call: ${args.join(' ')}`);
    return typeof entry === 'function' ? entry() : { ...entry };
  };
}

function capture(): {
  out: string[];
  err: string[];
  restore: () => void;
} {
  const out: string[] = [];
  const err: string[] = [];
  const origLog = console.log;
  const origErr = console.error;
  console.log = (...a: unknown[]) => { out.push(a.map(String).join(' ')); };
  console.error = (...a: unknown[]) => { err.push(a.map(String).join(' ')); };
  return { out, err, restore: () => { console.log = origLog; console.error = origErr; } };
}

function ran(log: string[][], verb: string): boolean {
  return log.some((args) => args[0] === verb);
}

// ---- shared fixture: clean tree, two incoming files on origin/main ----

const HEAD_A = 'aaaa1111aaaa';
const HEAD_B = 'bbbb2222bbbb';
const INCOMING = 'pa/src/a.ts\ndocs/b.md\n';

function baseTable(head: { value: string }): GitTable {
  return {
    'rev-parse --is-inside-work-tree': ok('true\n'),
    'remote get-url upstream': fail(''),
    'remote get-url origin': ok('https://github.com/user/repo.git\n'),
    'fetch origin --prune': ok(''),
    'rev-parse HEAD': () => ok(`${head.value}\n`),
    'rev-list --count HEAD..origin/main': ok('2\n'),
    'diff --name-only HEAD...origin/main': ok(INCOMING),
    'status --porcelain': ok(''),
    'merge --no-edit origin/main': () => { head.value = HEAD_B; return ok('Merge made by the fake.\n'); },
    'diff --name-only --diff-filter=U': ok(''),
    [`rev-list --count ${HEAD_A}..${HEAD_B}`]: ok('2\n'),
  };
}

function baseDeps(table: GitTable, log: string[][], over: UpdateDeps = {}): UpdateDeps {
  return { gitFn: fakeGit(log, table), ...over };
}

async function runUpdate(deps: UpdateDeps, args: string[] = []): Promise<{ code: number; out: string[]; err: string[] }> {
  const c = capture();
  try {
    const code = await updateCommand(args, deps);
    return { code, out: c.out, err: c.err };
  } finally {
    c.restore();
  }
}

describe('pa update', () => {
  it('already up to date prints and exits 0 without merging (witness: a merge attempted on an up-to-date tree)', async () => {
    const log: string[][] = [];
    const head = { value: HEAD_A };
    const table = baseTable(head);
    table['rev-list --count HEAD..origin/main'] = ok('0\n');
    const r = await runUpdate(baseDeps(table, log));
    assert.strictEqual(r.code, 0);
    assert.ok(r.out.join('\n').includes('pa update: already up to date (origin/main)'), `stdout: ${r.out.join('\n')}`);
    assert.ok(!ran(log, 'merge'), 'no merge may be attempted on an up-to-date tree');
    assert.ok(ran(log, 'fetch'), 'fetch still runs on an up-to-date tree');
  });

  it('a behind remote (0 incoming commits, non-empty two-dot diff) reports already up to date (witness: the two-dot diff counted this checkout\'s own unpushed work as incoming — 2026-09-26 live: 0 ahead / 111 behind printed "would merge 296 file(s)")', async () => {
    const log: string[][] = [];
    const head = { value: HEAD_A };
    const table = baseTable(head);
    // The three-dot diff stays non-empty (this checkout has its own work) but
    // NOTHING is incoming — the up-to-date gate must be the commit count.
    table['rev-list --count HEAD..origin/main'] = ok('0\n');
    const r = await runUpdate(baseDeps(table, log));
    assert.strictEqual(r.code, 0);
    assert.ok(r.out.join('\n').includes('pa update: already up to date (origin/main)'), `stdout: ${r.out.join('\n')}`);
    assert.ok(!ran(log, 'merge'), 'no merge when nothing is incoming');
    assert.ok(!ran(log, 'status'), 'the dirty-overlap check is never reached');
  });

  it('dirty overlap with incoming paths aborts before merge with the path list; dirty paths NOT overlapping proceed', async () => {
    // Half A: an incoming path is locally modified — refuse BEFORE the merge.
    {
      const log: string[][] = [];
      const head = { value: HEAD_A };
      const table = baseTable(head);
      table['status --porcelain'] = ok(' M pa/src/a.ts\n?? notes.txt\n');
      const r = await runUpdate(baseDeps(table, log));
      assert.strictEqual(r.code, 1);
      const e = r.err.join('\n');
      assert.ok(e.includes('pa/src/a.ts'), `stderr must list the overlapped path: ${e}`);
      assert.ok(e.includes('commit or stash them first (the end-of-day commit can do this)'), `stderr: ${e}`);
      assert.ok(!ran(log, 'merge'), 'the merge must not start when a dirty path overlaps');
      assert.ok(!e.includes('notes.txt'), 'untracked paths never count as overlap');
    }
    // Half B: locally-dirty paths that do NOT overlap proceed to a full update.
    {
      const log: string[][] = [];
      const head = { value: HEAD_A };
      const table = baseTable(head);
      table['status --porcelain'] = ok(' M other/x.ts\n?? notes.txt\n');
      const r = await runUpdate(baseDeps(table, log, {
        buildFn: async () => 0,
        verifyFn: async () => ({ verdict: 'PASS' as const }),
        syncFn: async () => 0,
      }));
      assert.strictEqual(r.code, 0, `non-overlapping dirt must proceed: ${r.err.join('\n')}`);
      assert.ok(ran(log, 'merge'), 'witness: a blanket dirty refusal makes pa update unusable');
      assert.ok(r.out.join('\n').includes(`pa update: done — HEAD is now ${HEAD_B} (2 commits pulled)`), `stdout: ${r.out.join('\n')}`);
    }
  });

  it('a merge conflict aborts, reports the conflicting paths, and the tree is back on the pre-merge HEAD (witness: an un-aborted conflict leaves MERGING state)', async () => {
    const log: string[][] = [];
    const head = { value: HEAD_A };
    const table = baseTable(head);
    // The merge fails mid-conflict; `merge --abort` itself is allowed to fail
    // (its failure is ignored per spec) and HEAD stays at the pre-merge sha.
    table['merge --no-edit origin/main'] = fail('Auto-merging pa/src/a.ts\nCONFLICT (content): Merge conflict in pa/src/a.ts\n');
    table['diff --name-only --diff-filter=U'] = ok('pa/src/a.ts\ndocs/b.md\n');
    table['merge --abort'] = fail('not possible');
    const build = { called: 0 };
    const r = await runUpdate(baseDeps(table, log, { buildFn: async () => { build.called += 1; return 0; } }));
    assert.strictEqual(r.code, 1);
    const e = r.err.join('\n');
    assert.ok(e.includes('pa update: merge conflict — aborted, tree unchanged'), `stderr: ${e}`);
    assert.ok(e.includes('pa/src/a.ts') && e.includes('docs/b.md'), `stderr must report the conflicting paths: ${e}`);
    assert.ok(ran(log, 'merge') && log.some((a) => a.join(' ') === 'merge --abort'), 'merge --abort must run (its failure ignored)');
    assert.strictEqual(head.value, HEAD_A, 'the tree is back on the pre-merge HEAD (nothing advanced it)');
    assert.strictEqual(build.called, 0, 'never rebuilds after an aborted merge');
  });

  it('build failure after a landed merge exits 1 with the landed-merge message; verify failure exits 1; sync failure warns and still exits 0', async () => {
    // A: build fails AFTER the merge landed.
    {
      const log: string[][] = [];
      const verify = { called: 0 };
      const sync = { called: 0 };
      const r = await runUpdate(baseDeps(baseTable({ value: HEAD_A }), log, {
        buildFn: async () => 1,
        verifyFn: async () => { verify.called += 1; return { verdict: 'PASS' as const }; },
        syncFn: async () => { sync.called += 1; return 0; },
      }));
      assert.strictEqual(r.code, 1);
      assert.ok(r.err.join('\n').includes('the merge landed but the build failed — fix or revert'), `stderr: ${r.err.join('\n')}`);
      assert.ok(ran(log, 'merge'), 'the merge landed before the build ran');
      assert.strictEqual(verify.called, 0, 'never verifies past a failed build');
      assert.strictEqual(sync.called, 0, 'never syncs past a failed build');
    }
    // B: verify DEGRADED and FAIL both stop with exit 1.
    for (const verdict of ['DEGRADED', 'FAIL'] as const) {
      const log: string[][] = [];
      const sync = { called: 0 };
      const r = await runUpdate(baseDeps(baseTable({ value: HEAD_A }), log, {
        buildFn: async () => 0,
        verifyFn: async () => ({ verdict }),
        syncFn: async () => { sync.called += 1; return 0; },
      }));
      assert.strictEqual(r.code, 1, `verdict ${verdict} must exit 1`);
      assert.ok(r.err.join('\n').includes('pa update: verify-install reported problems above'), `stderr: ${r.err.join('\n')}`);
      assert.strictEqual(sync.called, 0, 'never syncs past a failed verify');
    }
    // C: sync failure is a WARNING — the update still succeeds.
    {
      const log: string[][] = [];
      const r = await runUpdate(baseDeps(baseTable({ value: HEAD_A }), log, {
        buildFn: async () => 0,
        verifyFn: async () => ({ verdict: 'PASS' as const }),
        syncFn: async () => 1,
      }));
      assert.strictEqual(r.code, 0, 'a sync failure never aborts');
      assert.ok(r.err.join('\n').includes('pa update: integration sync failed — run it manually'), `stderr: ${r.err.join('\n')}`);
      assert.ok(r.out.join('\n').includes(`pa update: done — HEAD is now ${HEAD_B} (2 commits pulled)`), `stdout: ${r.out.join('\n')}`);
    }
    // C2: a syncFn THROW is the same warning, never an abort.
    {
      const log: string[][] = [];
      const r = await runUpdate(baseDeps(baseTable({ value: HEAD_A }), log, {
        buildFn: async () => 0,
        verifyFn: async () => ({ verdict: 'PASS' as const }),
        syncFn: async () => { throw new Error('spawn failed'); },
      }));
      assert.strictEqual(r.code, 0);
      assert.ok(r.err.join('\n').includes('integration sync failed'), `stderr: ${r.err.join('\n')}`);
    }
  });

  it('--dry-run never merges, never builds, prints the incoming path list (and exits 0 on already-up-to-date)', async () => {
    // A: non-empty incoming diff — report only.
    {
      const log: string[][] = [];
      const build = { called: 0 };
      const r = await runUpdate(baseDeps(baseTable({ value: HEAD_A }), log, {
        buildFn: async () => { build.called += 1; return 0; },
      }), ['--dry-run']);
      assert.strictEqual(r.code, 0);
      const o = r.out.join('\n');
      assert.ok(o.includes('pa update: would merge origin/main — 2 file(s):'), `stdout: ${o}`);
      assert.ok(o.includes('pa/src/a.ts') && o.includes('docs/b.md'), `stdout must list incoming paths: ${o}`);
      assert.ok(!ran(log, 'merge'), 'dry-run never merges');
      assert.ok(!ran(log, 'status'), 'dry-run never reaches the dirty-overlap check');
      assert.strictEqual(build.called, 0, 'dry-run never builds');
    }
    // B: already up to date — same exit 0 report under --dry-run.
    {
      const log: string[][] = [];
      const table = baseTable({ value: HEAD_A });
      table['rev-list --count HEAD..origin/main'] = ok('0\n');
      const r = await runUpdate(baseDeps(table, log), ['--dry-run']);
      assert.strictEqual(r.code, 0);
      assert.ok(r.out.join('\n').includes('already up to date (origin/main)'), `stdout: ${r.out.join('\n')}`);
    }
  });

  it('remote resolution: upstream preferred over origin; neither aborts', async () => {
    // A: an existing upstream remote wins over origin.
    {
      const log: string[][] = [];
      const table = baseTable({ value: HEAD_A });
      table['remote get-url upstream'] = ok('https://github.com/upstream/pa-framework.git\n');
      table['fetch upstream --prune'] = ok('');
      table['rev-list --count HEAD..upstream/main'] = ok('0\n');
      const r = await runUpdate(baseDeps(table, log));
      assert.strictEqual(r.code, 0);
      assert.ok(log.some((a) => a.join(' ') === 'fetch upstream --prune'), 'fetches upstream when it exists');
      assert.ok(r.out.join('\n').includes('already up to date (upstream/main)'), `stdout: ${r.out.join('\n')}`);
    }
    // B: neither remote exists — abort.
    {
      const log: string[][] = [];
      const table = baseTable({ value: HEAD_A });
      table['remote get-url origin'] = fail('');
      const r = await runUpdate(baseDeps(table, log));
      assert.strictEqual(r.code, 1);
      assert.ok(r.err.join('\n').includes('pa update: no upstream or origin remote'), `stderr: ${r.err.join('\n')}`);
      assert.ok(!ran(log, 'fetch'), 'never fetches without a resolved remote');
    }
  });

  it('the default build/sync spawns route through spawnFn with windowsHide and a resolving shell (witness: bare npm.cmd hits spawn EINVAL on Node >= 20.12)', async () => {
    const { EventEmitter } = await import('node:events');
    const spawns: Array<{ file: string; args: string[]; opts: Record<string, unknown> }> = [];
    const fakeChild = (): ChildProcess => {
      const e = new EventEmitter() as unknown as ChildProcess;
      queueMicrotask(() => e.emit('close', 0));
      return e;
    };
    const log: string[][] = [];
    const r = await runUpdate(baseDeps(baseTable({ value: HEAD_A }), log, {
      buildFn: undefined,
      verifyFn: async () => ({ verdict: 'PASS' as const }),
      syncFn: undefined,
      spawnFn: (file, args, opts) => {
        spawns.push({ file, args, opts: opts as Record<string, unknown> });
        return fakeChild();
      },
    }));
    assert.strictEqual(r.code, 0, `stderr: ${r.err.join('\n')}`);
    assert.strictEqual(spawns.length, 2, 'default build + default sync both spawn');
    const build = spawns[0];
    const sync = spawns[1];
    assert.ok(build.opts.windowsHide === true, 'build spawn must carry windowsHide (console-flash rule)');
    assert.ok(sync.opts.windowsHide === true, 'sync spawn must carry windowsHide');
    assert.ok(build.opts.stdio === 'inherit', 'build stdio is inherited');
    assert.ok(build.opts.shell === true, 'witness: npm.cmd without shell:true throws spawn EINVAL');
    assert.ok(build.file.includes('npm'), `build spawns npm: ${build.file}`);
    assert.ok(build.args.join(' ').includes('run build'), `build args: ${build.args.join(' ')}`);
    assert.ok(sync.args.length >= 3 && sync.args[0]!.endsWith(join('bin', 'pa.js')), `sync spawns the built CLI: ${sync.args.join(' ')}`);
    assert.ok(sync.args[1] === 'integration' && sync.args[2] === 'sync', `sync args: ${sync.args.join(' ')}`);
    const optsAny = sync.opts as Record<string, unknown>;
    assert.ok(optsAny.detached === undefined, 'sync is NOT detached (fast, local, awaited)');
  });

  it('refuses outside a git work tree (exit 1) and rejects usage errors with exit 2', async () => {
    // Step 0: not a work tree — refuse before anything runs.
    {
      const log: string[][] = [];
      const table = baseTable({ value: HEAD_A });
      table['rev-parse --is-inside-work-tree'] = fail('fatal: not a git repository');
      const r = await runUpdate(baseDeps(table, log));
      assert.strictEqual(r.code, 1);
      assert.ok(!ran(log, 'fetch'), 'never fetches outside a work tree');
    }
    // Usage: unknown flag and stray positional are exit 2, no git runs.
    {
      const r = await runUpdate({}, ['--bogus']);
      assert.strictEqual(r.code, 2);
    }
    {
      const r = await runUpdate({}, ['extra-positional']);
      assert.strictEqual(r.code, 2);
    }
  });

  describe('--from (build-spec 2.6.1)', () => {
    const REFS = { machine: 'mac', private_remote: 'private', machine_branch: 'mac', public_remote: 'public', merge_branch: 'merge', release_branch: 'main' };
    const LOCK_KEY = exclusiveLockKey('git-workflow');

    function fromDeps(res: { code: number; lines: string[] }, over: UpdateDeps = {}, calls: { sync: string[][]; build: number; verify: number; acquire: string[]; release: string[] } = { sync: [], build: 0, verify: 0, acquire: [], release: [] }) {
      const deps: UpdateDeps = {
        gitWorkflowFn: async () => ({ enabled: true, refs: REFS }),
        trunkFn: async () => '/trunk',
        syncInFn: async (args) => { calls.sync.push(args); for (const l of res.lines) console.log(l); return res; },
        buildFn: async () => { calls.build++; return 0; },
        verifyFn: async () => { calls.verify++; return { verdict: 'PASS' as const }; },
        syncFn: async () => 0,
        acquireLockFn: async (key) => { calls.acquire.push(key); return true; },
        releaseLockFn: async (key) => { calls.release.push(key); return true; },
        ...over,
      };
      return { deps, calls };
    }
    const tip = 'a'.repeat(40);
    const MACHINE_ARGS = ['--trunk', '/trunk', '--branch', 'mac', '--public-remote', 'public', '--public-branch', 'merge', '--private-remote', 'private', '--machine', 'mac'];

    it('DONE with merged>0 passes the ref map to sync-in, rebuilds, verifies and prints the UPDATE FROM line', async () => {
      const { deps, calls } = fromDeps({ code: 0, lines: ['SYNC-IN MERGED aaaaaaaaaaaa..bbbbbbbbbbbb commits=2', `SYNC-IN DONE tip=${tip} recorded=0 merged=1`] });
      const r = await runUpdate(deps, ['--from', 'merge']);
      assert.strictEqual(r.code, 0, r.err.join('\n'));
      assert.deepStrictEqual(calls.sync, [MACHINE_ARGS]);
      assert.strictEqual(calls.build, 1);
      assert.strictEqual(calls.verify, 1);
      assert.deepStrictEqual(r.out.slice(-1), ['UPDATE FROM merge DONE']);
      assert.ok(r.out[0]!.startsWith('SYNC-IN MERGED'), 'sync-in lines come first, unchanged');
      assert.deepStrictEqual(calls.acquire, [LOCK_KEY]);
      assert.deepStrictEqual(calls.release, [LOCK_KEY]);
    });

    it('--from release takes the release branch', async () => {
      const { deps, calls } = fromDeps({ code: 0, lines: [`SYNC-IN UP-TO-DATE tip=${tip}`] });
      const r = await runUpdate(deps, ['--from', 'release']);
      assert.strictEqual(r.code, 0);
      assert.strictEqual(calls.sync[0]![calls.sync[0]!.indexOf('--public-branch') + 1], 'main');
      assert.deepStrictEqual(r.out.slice(-1), ['UPDATE FROM release UP-TO-DATE']);
    });

    it('UP-TO-DATE and DONE merged=0 skip the rebuild (witness: a rebuild on a record-only sync)', async () => {
      for (const line of [`SYNC-IN UP-TO-DATE tip=${tip}`, `SYNC-IN DONE tip=${tip} recorded=2 merged=0`]) {
        const { deps, calls } = fromDeps({ code: 0, lines: [line] });
        const r = await runUpdate(deps, ['--from', 'merge']);
        assert.strictEqual(r.code, 0);
        assert.strictEqual(calls.build, 0, line);
        assert.strictEqual(calls.verify, 0, line);
      }
    });

    it('sync-in exit codes map to their UPDATE FROM word and are returned unchanged, with no rebuild', async () => {
      const table: Array<[number, string, string]> = [
        [3, 'SYNC-IN CONFLICT worktree=/w files=1', 'CONFLICT'],
        [5, 'SYNC-IN REFUSED-OVERLAP files=2', 'REFUSED-OVERLAP'],
        [6, 'SYNC-IN NO-RECORDS private fetch failed: x', 'NO-RECORDS'],
        [7, 'SYNC-IN MOVED', 'MOVED'],
      ];
      for (const [code, line, word] of table) {
        const { deps, calls } = fromDeps({ code, lines: [line] });
        const r = await runUpdate(deps, ['--from', 'merge']);
        assert.strictEqual(r.code, code);
        assert.deepStrictEqual(r.out, [line, `UPDATE FROM merge ${word}`]);
        assert.strictEqual(calls.build, 0);
      }
    });

    it('a build failure after a merge exits 1; a failing verify exits 1', async () => {
      const ok = { code: 0, lines: [`SYNC-IN DONE tip=${tip} recorded=0 merged=1`] };
      const b = fromDeps(ok, { buildFn: async () => 1 });
      assert.strictEqual((await runUpdate(b.deps, ['--from', 'merge'])).code, 1);
      const v = fromDeps(ok, { verifyFn: async () => ({ verdict: 'FAIL' as const }) });
      assert.strictEqual((await runUpdate(v.deps, ['--from', 'merge'])).code, 1);
    });

    it('a busy git-workflow lock prints LOCK-BUSY, exits 9 and never runs sync-in', async () => {
      const { deps, calls } = fromDeps({ code: 0, lines: [] }, { acquireLockFn: async () => false });
      const r = await runUpdate(deps, ['--from', 'merge']);
      assert.strictEqual(r.code, 9);
      assert.deepStrictEqual(r.out, ['UPDATE FROM merge LOCK-BUSY']);
      assert.strictEqual(calls.sync.length, 0);
      assert.strictEqual(calls.release.length, 0, 'a lock never taken is never released');
    });

    it('--from peers records a busy lock and a failed rebuild in the exchange state, and pages the rebuild', async () => {
      const prevHome = process.env.PA_HOME;
      const home = mkdtempSync(join(tmpdir(), 'update-peers-'));
      process.env.PA_HOME = home;
      try {
        const gw = async () => ({ enabled: true, refs: REFS, flow: { machines: ['mac', 'windows'] } });
        const statePath = join(home, 'flow', 'exchange-state.json');
        const busy = fromDeps({ code: 0, lines: [] }, { gitWorkflowFn: gw, acquireLockFn: async () => false });
        const r1 = await runUpdate(busy.deps, ['--from', 'peers']);
        assert.strictEqual(r1.code, 9);
        const st1 = JSON.parse(readFileSync(statePath, 'utf8'));
        assert.strictEqual(st1.ok, false); assert.strictEqual(st1.word, 'LOCK-BUSY'); assert.match(String(st1.failingSince), /^\d{4}-/);
        const pages: string[] = [];
        const broken = fromDeps({ code: 0, lines: [`SYNC-IN DONE tip=${tip} recorded=0 merged=1`] }, {
          gitWorkflowFn: gw, buildFn: async () => 1, pageFn: (p) => { pages.push(p.dedupKey); return true; },
          shareFn: () => ({ ok: true, tip, err: '' }),
        });
        const r2 = await runUpdate(broken.deps, ['--from', 'peers']);
        assert.strictEqual(r2.code, 1);
        assert.ok(broken.calls.sync[0]!.includes('--peer'), 'the peer walk is flagged for sync-in');
        assert.deepStrictEqual(pages, ['flow-exchange-build:mac']);
        const st2 = JSON.parse(readFileSync(statePath, 'utf8'));
        assert.strictEqual(st2.word, 'BUILD-FAILED'); assert.strictEqual(st2.failingSince, st1.failingSince, 'the failing stretch keeps its start');
        const good = fromDeps({ code: 0, lines: [`SYNC-IN DONE tip=${tip} recorded=0 merged=1`] }, { gitWorkflowFn: gw, shareFn: () => ({ ok: true, tip, err: '' }) });
        assert.strictEqual((await runUpdate(good.deps, ['--from', 'peers'])).code, 0);
        const st3 = JSON.parse(readFileSync(statePath, 'utf8'));
        assert.strictEqual(st3.ok, true); assert.strictEqual(st3.failingSince, null);
      } finally {
        if (prevHome === undefined) delete process.env.PA_HOME; else process.env.PA_HOME = prevHome;
        rmSync(home, { recursive: true, force: true });
      }
    });

    it('PA_GIT_WORKFLOW_LOCK_HELD=1 bypasses the lock (the lock holder is the caller)', async () => {
      const prev = process.env.PA_GIT_WORKFLOW_LOCK_HELD;
      process.env.PA_GIT_WORKFLOW_LOCK_HELD = '1';
      try {
        const { deps, calls } = fromDeps({ code: 0, lines: [`SYNC-IN UP-TO-DATE tip=${tip}`] });
        const r = await runUpdate(deps, ['--from', 'merge']);
        assert.strictEqual(r.code, 0);
        assert.strictEqual(calls.acquire.length, 0);
        assert.strictEqual(calls.release.length, 0);
        assert.strictEqual(calls.sync.length, 1);
      } finally {
        if (prev === undefined) delete process.env.PA_GIT_WORKFLOW_LOCK_HELD; else process.env.PA_GIT_WORKFLOW_LOCK_HELD = prev;
      }
    });

    it('--continue and --abort pass through to the sync-in verbs of the same name', async () => {
      const c = fromDeps({ code: 0, lines: [`SYNC-IN DONE tip=${tip} recorded=0 merged=1`] });
      assert.strictEqual((await runUpdate(c.deps, ['--from', 'merge', '--continue', '/w/sync-1'])).code, 0);
      assert.deepStrictEqual(c.calls.sync, [['--continue', '/w/sync-1', ...MACHINE_ARGS]]);
      assert.strictEqual(c.calls.build, 1);
      const a = fromDeps({ code: 0, lines: [] });
      const r = await runUpdate(a.deps, ['--from', 'merge', '--abort', '/w/sync-1']);
      assert.strictEqual(r.code, 0);
      assert.deepStrictEqual(a.calls.sync, [['--abort', '/w/sync-1', '--trunk', '/trunk']]);
      assert.strictEqual(a.calls.build, 0);
    });

    it('--dry-run passes through and never rebuilds', async () => {
      const { deps, calls } = fromDeps({ code: 0, lines: [`SYNC-IN DRY tip=${tip}`] });
      const r = await runUpdate(deps, ['--from', 'merge', '--dry-run']);
      assert.strictEqual(r.code, 0);
      assert.deepStrictEqual(calls.sync, [[...MACHINE_ARGS, '--dry-run']]);
      assert.strictEqual(calls.build, 0);
    });

    it('a degenerate map keeps today\'s engine: --from merge and --from release both merge origin/main, sync-in never runs', async () => {
      for (const which of ['merge', 'release']) {
        const log: string[][] = [];
        const head = { value: HEAD_A };
        const calls = { sync: [] as string[][], build: 0 };
        const deps = baseDeps(baseTable(head), log, {
          gitWorkflowFn: async () => undefined,
          syncInFn: async (a) => { calls.sync.push(a); return { code: 0, lines: [] }; },
          buildFn: async () => { calls.build++; return 0; },
          verifyFn: async () => ({ verdict: 'PASS' as const }),
          syncFn: async () => 0,
        });
        const r = await runUpdate(deps, ['--from', which]);
        assert.strictEqual(r.code, 0, r.err.join('\n'));
        assert.ok(log.some((a) => a.join(' ') === 'merge --no-edit origin/main'), 'plain merge of origin/main');
        assert.strictEqual(calls.sync.length, 0);
        assert.strictEqual(calls.build, 1);
      }
    });

    it('usage: bad --from value, missing value, --continue without --from, --continue with --abort are exit 2', async () => {
      for (const a of [['--from', 'bogus'], ['--from'], ['--continue', '/w'], ['--abort', '/w'], ['--from', 'merge', '--continue', '/w', '--abort', '/w'],
        ['--from', 'merge', '--continue', '/w', '--dry-run'], ['--dry-run', '--from', 'merge', '--abort', '/w']]) {
        assert.strictEqual((await runUpdate({}, a)).code, 2, a.join(' '));
      }
    });
  });
});
