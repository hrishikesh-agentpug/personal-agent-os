import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, writeFileSync } from 'fs';
import { mkdtemp } from 'fs/promises';
import { tmpdir } from 'os';
import { join } from 'path';
import {
  runPushFlowResume,
  type PushFlowResumeDeps,
} from '../src/lib/maintenance/jobs/push-flow-resume.js';

// --- pdur wave WP-C (2026-11-23) -------------------------------------------
// The resume job scans <PA_HOME>/push-flow-journal/*.json for a stale-heartbeat
// run and respawns the wrapper's --resume mode DETACHED (spec §4.7). All time
// is FIXED (one epoch constant) — absolute-timestamp fixtures are time bombs,
// so every startedAtMs/heartbeatAtMs is seeded relative to NOW, never Date.now().

const NOW = 1_742_700_000_000;
const SHA_A = 'a'.repeat(40);

interface SpawnCall {
  file: string;
  args: string[];
  opts: Record<string, unknown> | undefined;
 _unrefCalled: boolean;
}

interface SpawnFake {
  calls: SpawnCall[];
  fn: NonNullable<PushFlowResumeDeps['spawnFn']>;
}

function makeSpawnFake(failMode?: 'throw'): SpawnFake {
  const calls: SpawnCall[] = [];
  const fn = ((file: unknown, args: unknown, opts: unknown) => {
    if (failMode === 'throw') throw new Error('spawn EACCES');
    const call: SpawnCall = {
      file: String(file),
      args: (Array.isArray(args) ? args : []).map(String),
      opts: opts as Record<string, unknown> | undefined,
      _unrefCalled: false,
    };
    calls.push(call);
    return {
      unref() {
        call._unrefCalled = true;
      },
      on() {
        /* listener-only; nothing to record in the fake */
      },
    };
  }) as unknown as SpawnFake['fn'];
  return { calls, fn };
}

/** One journal document in the §4.1 schema shape, seeded relative to NOW. */
function journalDoc(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    schemaVersion: 1,
    runId: 'pf-20261123-223001-a1b2',
    status: 'running',
    pid: 12345,
    startedAtMs: NOW - 30 * 60_000,
    heartbeatAtMs: NOW - 11 * 60_000,
    pinned: { targetSha: SHA_A, originTipAtStart: 'b'.repeat(40) },
    rerunUsed: false,
    attempts: {},
    steps: {},
    ask: null,
    artifacts: { gateLog: null, judgeLog: null },
    lastError: null,
    ...overrides,
  };
}

interface Harness {
  home: string;
  repoRoot: string;
  journalDir: string;
  pairDir: string;
  fake: SpawnFake;
  run(overrides?: Partial<PushFlowResumeDeps>): Promise<Record<string, unknown>>;
}

async function makeHarness(
  journals: Record<string, Record<string, unknown> | string>,
  fakeOpts?: { failMode?: 'throw' },
): Promise<Harness> {
  const home = await mkdtemp(join(tmpdir(), 'pf-resume-'));
  const repoRoot = join(home, 'repo');
  const journalDir = join(home, 'push-flow-journal');
  // The pair dir decides the --repo/--flow of the resume (spec 2.9).
  const pairDir = join(journalDir, 'framework.release');
  mkdirSync(pairDir, { recursive: true });
  mkdirSync(repoRoot, { recursive: true });
  for (const [name, doc] of Object.entries(journals)) {
    writeFileSync(join(pairDir, name), typeof doc === 'string' ? doc : JSON.stringify(doc), 'utf8');
  }
  const fake = makeSpawnFake(fakeOpts?.failMode);
  const deps: PushFlowResumeDeps = {
    spawnFn: fake.fn,
    paHomeFn: () => home,
    repoRootFn: async () => repoRoot,
    nowFn: () => NOW,
  };
  return {
    home,
    repoRoot,
    journalDir,
    pairDir,
    fake,
    run(overrides: Partial<PushFlowResumeDeps> = {}) {
      return runPushFlowResume(
        { now: NOW, everyMs: 900_000 },
        { ...deps, ...overrides } as PushFlowResumeDeps,
      ) as unknown as Promise<Record<string, unknown>>;
    },
  };
}

describe('push-flow-resume job (pdur WP-C, spec §4.7)', () => {
  it('R1: a stale-heartbeat running journal respawns the wrapper DETACHED with the exact argv + explicit env', async () => {
    const h = await makeHarness({
      'pf-20261123-223001-a1b2.json': journalDoc(),
    });
    const r = await h.run();
    assert.equal(h.fake.calls.length, 1, 'exactly one spawn');
    const c = h.fake.calls[0];
    assert.equal(c.file, process.execPath, 'spawns node itself');
    assert.deepEqual(c.args, [
      join(h.repoRoot, 'pa', 'scripts', 'push-cadence.mjs'),
      '--repo',
      'framework',
      '--flow',
      'release',
      '--resume',
      join(h.pairDir, 'pf-20261123-223001-a1b2.json'),
      '--repo-root',
      h.repoRoot,
    ], 'spec 2.9: the pair names the repo/flow, --repo-root the work tree');
    const opts = (c.opts ?? {}) as Record<string, unknown>;
    assert.equal(opts.detached, true, 'detached');
    assert.equal(opts.windowsHide, true, 'windowsHide');
    assert.deepEqual(opts.stdio, 'ignore', 'stdio ignore');
    const env = (opts.env ?? {}) as Record<string, string | undefined>;
    // The wrapper derives the PAIR state/log names from --repo/--flow; pinning
    // the old flat names through these env seams would read the pre-2.8 files.
    assert.equal(env.PA_PUSH_CADENCE_STATE, undefined, 'the pair state path is derived, never pinned flat');
    assert.equal(env.PA_PUSH_CADENCE_LOG, undefined, 'the pair log path is derived, never pinned flat');
    // Verifier pass 1: `env` replaces the child's environment — the loop's own
    // env (PA_HOME of a non-default install, tool PATH) must be inherited.
    assert.equal(env.PATH ?? env.Path, process.env.PATH ?? process.env.Path,
      'the loop env is inherited, not replaced by the two explicit keys');
    assert.equal(c._unrefCalled, true, 'the child is unref()d');
    assert.equal(r.touched, 1);
    assert.equal((r.detail as Record<string, unknown>).resumed, 'pf-20261123-223001-a1b2');
  });

  it('R2: a fresh heartbeat is skipped, never double-spawned', async () => {
    const h = await makeHarness({
      'pf-20261123-223001-a1b2.json': journalDoc({ heartbeatAtMs: NOW - 5 * 60_000 }),
    });
    const r = await h.run();
    assert.equal(h.fake.calls.length, 0, 'a live run is never double-spawned');
    assert.equal(r.touched, 0);
    // Under the spec §4.7 candidate formula (stale-heartbeat is part of the
    // filter), a lone fresh-heartbeat journal yields the empty-candidate skip.
    assert.equal((r.detail as Record<string, unknown>).skipped, 'no-candidate');
  });

  it('R3: a terminal-status journal is never resumed', async () => {
    for (const status of ['succeeded', 'failed', 'crashed', 'nothing-to-push']) {
      const h = await makeHarness({
        'pf-20261123-223001-a1b2.json': journalDoc({ status }),
      });
      const r = await h.run();
      assert.equal(h.fake.calls.length, 0, `${status} spawns nothing`);
      assert.equal(r.touched, 0);
      assert.equal((r.detail as Record<string, unknown>).skipped, 'no-candidate');
    }
  });

  it('R4: a newer journal in the dir supersedes the stale candidate (fresh run is its own recovery)', async () => {
    const h = await makeHarness({
      // stale candidate: older
      'pf-20261123-220001-aaaa.json': journalDoc({
        runId: 'pf-20261123-220001-aaaa',
        startedAtMs: NOW - 60 * 60_000,
        heartbeatAtMs: NOW - 20 * 60_000,
      }),
      // newer journal that is NOT a candidate (fresh heartbeat) — tonight's run
      'pf-20261123-230002-bbbb.json': journalDoc({
        runId: 'pf-20261123-230002-bbbb',
        startedAtMs: NOW - 2 * 60_000,
        heartbeatAtMs: NOW - 1 * 60_000,
      }),
    });
    const r = await h.run();
    assert.equal(h.fake.calls.length, 0, 'never spawns behind a newer journal');
    assert.equal(r.touched, 0);
    assert.equal((r.detail as Record<string, unknown>).skipped, 'superseded');
  });

  it('R5: a run started more than 24 h ago is out of the window', async () => {
    const h = await makeHarness({
      'pf-20261122-220001-cccc.json': journalDoc({
        runId: 'pf-20261122-220001-cccc',
        startedAtMs: NOW - 25 * 60 * 60_000,
      }),
    });
    const r = await h.run();
    assert.equal(h.fake.calls.length, 0);
    assert.equal(r.touched, 0);
    assert.equal((r.detail as Record<string, unknown>).skipped, 'no-candidate');
  });

  it('R6: a corrupt journal file is a tolerated skip — it never throws and never poisons the scan', async () => {
    // (a) only corrupt content ⇒ quiet no-candidate skip
    const hA = await makeHarness({ 'pf-broken.json': '{ not json at all' });
    const rA = await hA.run();
    assert.equal(hA.fake.calls.length, 0);
    assert.equal(rA.touched, 0);
    assert.equal((rA.detail as Record<string, unknown>).skipped, 'no-candidate');

    // (b) corrupt sibling + a valid stale candidate ⇒ the candidate still resumes
    const hB = await makeHarness({
      'pf-broken.json': '{ broken',
      'pf-20261123-223001-a1b2.json': journalDoc(),
    });
    const rB = await hB.run();
    assert.equal(hB.fake.calls.length, 1, 'the valid candidate is resumed past the corrupt sibling');
    assert.equal(rB.touched, 1);
  });

  it('R7: a spawn failure is recorded in detail and never throws', async () => {
    const h = await makeHarness(
      { 'pf-20261123-223001-a1b2.json': journalDoc() },
      { failMode: 'throw' },
    );
    const r = await h.run(); // must not reject
    assert.equal(r.touched, 0);
    const detail = r.detail as Record<string, unknown>;
    assert.ok(typeof detail.dispatchFailed === 'string' && detail.dispatchFailed.includes('EACCES'),
      'the failure message is recorded, not thrown');
  });

  it('non-.json siblings (the runner logs) and a missing journal dir are quiet skips', async () => {
    const h = await makeHarness({});
    // the runner tees gate/judge logs INTO the journal dir (spec §4.4) — a .log
    // sibling must never be parsed as a journal
    writeFileSync(join(h.pairDir, 'pf-20261123-223001-a1b2-gate.log'), 'GATE_EXIT=0\n', 'utf8');
    writeFileSync(join(h.pairDir, 'pf-20261123-223001-a1b2.json.tmp'), 'partial', 'utf8');
    const r = await h.run();
    assert.equal(h.fake.calls.length, 0);
    assert.equal(r.touched, 0);
    assert.equal((r.detail as Record<string, unknown>).skipped, 'no-candidate');

    // a missing journal dir (no run ever started on this install) — no throw
    const empty = await mkdtemp(join(tmpdir(), 'pf-resume-'));
    try {
      const r2 = await runPushFlowResume({ now: NOW, everyMs: 900_000 }, {
        spawnFn: makeSpawnFake().fn,
        paHomeFn: () => empty,
        repoRootFn: async () => empty,
        nowFn: () => NOW,
      } as PushFlowResumeDeps);
      assert.equal(r2.touched, 0);
      assert.equal((r2.detail as Record<string, unknown>).skipped, 'no-journal');
    } finally {
      // leave the temp dir for the OS; nothing was written into it
    }
  });
});
