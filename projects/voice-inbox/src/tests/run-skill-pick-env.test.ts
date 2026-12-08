// Operator decision A4 (2026-12-07) — the vi spawn side: a run_skill action
// fires `pa run <skill>` as a CONVERSATION DELIVERABLE, so the governing
// operator pick rides PA_MANUAL_SELECT into the child env (run.ts parses it
// with THE one parser and forwards it into decideSkillDispatch), and with NO
// pick the key is DELETED from the child env — a stale outer pick (this
// process's own env) must never leak into a run it does not govern
// (child-spawn env rule, 2026-11-01).
//
//   RSE-1  a pick on the served tasks ⇒ the child env carries exactly the
//          governing envelope JSON (the fold's newest, pa's firstManualSelect
//          rule) — a stale value preset in the server env is REPLACED.
//   RSE-2  all-NULL picks ⇒ the key is deleted from the child env even when
//          the server env carried a stale one.
//   RSE-3  absent read seam (a pa-free surface) ⇒ same deletion — fail-open
//          to no-pick, never to a stale leak.
//   RSE-4  the spawn shape is otherwise byte-identical (pa / ['run', skill] /
//          detached / stdio ignore / the repo cwd).
//
// Harness idioms are promise-critic-lane.test.ts's (the fake spawn child with
// chained `.on` + `unref`; no live system touched).

import { describe, it, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { runPwaMetaActions, type LaneDispatch, type LaneExecutorDeps } from '../lane-executor.js';
import { parsePaMeta, PA_META_PROTECTED_SKILLS } from '../../../../pa/dist/src/lib/pa-meta.js';
import { firstManualSelect } from '../../../../pa/dist/src/lib/model-router/dispatch-decision.js';

const PICK_RAW = '{"cli":"pickw","model":"pickm","effort":"high"}';
const STALE_RAW = '{"cli":"stalew"}';

let home = '';
let prevPick: string | undefined;

interface SpawnCall { cmd: string; args: string[]; opts: Record<string, unknown> }

function fakeSpawnCapture(calls: SpawnCall[]): LaneExecutorDeps['spawnFn'] {
  const fn = ((cmd: string, args: string[], opts: Record<string, unknown>) => {
    calls.push({ cmd, args, opts });
    const child = {
      stderr: { on: () => {} },
      on: (_ev: string, _cb: (arg?: unknown) => void) => child,
      unref: () => {},
    };
    return child;
  }) as unknown as LaneExecutorDeps['spawnFn'];
  return fn;
}

function makeJob(taskIds?: string[]): LaneDispatch {
  return {
    key: '0_7',
    th: 3,
    resource: 'pwa-0_7-th3',
    task_ids: taskIds ?? ['vi-abc123def456'],
    text: 'run the thing',
    q_id: 'q1',
    started_at: new Date().toISOString(),
  };
}

function makeDeps(
  spawnFn: LaneExecutorDeps['spawnFn'],
  over: Partial<Pick<LaneExecutorDeps, 'readManualSelects' | 'readTaskCreatedAt'>> = {},
): LaneExecutorDeps {
  return {
    pa: {
      parsePaMeta,
      PA_META_PROTECTED_SKILLS,
      firstManualSelect,
    },
    paHomeDir: home,
    repoRoot: home,
    spawnFn,
    logFn: () => {},
    ...over,
  } as unknown as LaneExecutorDeps;
}

const OUTPUT = 'Answer delivered.\n[PA_META]: {"actions":[{"type":"run_skill","skill":"reminders"}]}';

beforeEach(() => {
  home = mkdtemp();
  prevPick = process.env.PA_MANUAL_SELECT;
  process.env.PA_MANUAL_SELECT = STALE_RAW; // the stale-outer-pick scenario
});

function mkdtemp(): string {
  const dir = join(tmpdir(), `vi-run-skill-pick-${Date.now()}-${Math.floor(Math.random() * 1e6)}`);
  mkdirSync(dir, { recursive: true });
  return dir;
}

afterEach(() => {
  if (prevPick === undefined) delete process.env.PA_MANUAL_SELECT;
  else process.env.PA_MANUAL_SELECT = prevPick;
  prevPick = undefined;
  try { rmSync(home, { recursive: true, force: true }); } catch { /* temp */ }
  home = '';
});

describe('run_skill spawn carries the governing pick (decision A4)', () => {
  it('RSE-1: the child env carries the governing envelope, replacing any stale value', async () => {
    const calls: SpawnCall[] = [];
    const deps = makeDeps(fakeSpawnCapture(calls), {
      readManualSelects: async () => ({ 'vi-abc123def456': PICK_RAW }),
      readTaskCreatedAt: async () => ({ 'vi-abc123def456': '2026-12-07T10:00:00.000Z' }),
    });
    await runPwaMetaActions(makeJob(), OUTPUT, deps, () => {});
    assert.equal(calls.length, 1, 'one fire-and-forget spawn');
    const env = calls[0].opts.env as Record<string, string | undefined>;
    assert.ok(env, 'the child env must be explicit, never inherited wholesale');
    assert.equal(
      env.PA_MANUAL_SELECT,
      PICK_RAW,
      'the governing pick — parsed and re-serialized from the ledger snapshot — rides the child env',
    );
  });

  it('RSE-2: all-NULL picks delete the key — the stale outer pick never leaks', async () => {
    const calls: SpawnCall[] = [];
    const deps = makeDeps(fakeSpawnCapture(calls), {
      readManualSelects: async () => ({ 'vi-abc123def456': null }),
    });
    await runPwaMetaActions(makeJob(), OUTPUT, deps, () => {});
    const env = calls[0].opts.env as Record<string, string | undefined>;
    assert.equal('PA_MANUAL_SELECT' in env, false,
      'no pick applies ⇒ the key is deleted, the stale server-env value gone');
  });

  it('RSE-3: absent read seam deletes the key too (fail-open to no-pick)', async () => {
    const calls: SpawnCall[] = [];
    const deps = makeDeps(fakeSpawnCapture(calls));
    await runPwaMetaActions(makeJob(), OUTPUT, deps, () => {});
    const env = calls[0].opts.env as Record<string, string | undefined>;
    assert.equal('PA_MANUAL_SELECT' in env, false, 'no seam ⇒ no pick ⇒ no key');
  });

  it('RSE-4: the spawn shape is otherwise byte-identical', async () => {
    const calls: SpawnCall[] = [];
    const deps = makeDeps(fakeSpawnCapture(calls), {
      readManualSelects: async () => ({ 'vi-abc123def456': PICK_RAW }),
    });
    await runPwaMetaActions(makeJob(), OUTPUT, deps, () => {});
    assert.deepEqual(calls[0].args, ['run', 'reminders']);
    assert.equal(calls[0].cmd, 'pa');
    assert.equal(calls[0].opts.cwd, home, 'the repo cwd stands');
    assert.equal(calls[0].opts.detached, true);
    assert.equal(calls[0].opts.stdio, 'ignore');
    assert.equal(calls[0].opts.windowsHide, true);
  });

  it('RSE-5 (follow-up pin): two picks + the ledger clock — the NEWEST task\'s envelope rides the spawn', async () => {
    const calls: SpawnCall[] = [];
    // List order and clock DISAGREE on purpose: the task list is newest-FIRST
    // (the steer-join shape), so the no-clock position fallback would land on
    // aaa (oldw). The clock makes bbb strictly newer, so newest-task-wins (pa's
    // firstManualSelect rule) must hand the spawn bbb's envelope — removing the
    // clock wiring turns this red.
    const deps = makeDeps(fakeSpawnCapture(calls), {
      readManualSelects: async () => ({
        'vi-aaa111111111': '{"cli":"oldw"}',
        'vi-bbb222222222': '{"cli":"neww","model":"nm"}',
      }),
      readTaskCreatedAt: async () => ({
        'vi-aaa111111111': '2026-12-07T10:00:00.000Z',
        'vi-bbb222222222': '2026-12-07T11:00:00.000Z',
      }),
    });
    await runPwaMetaActions(makeJob(['vi-bbb222222222', 'vi-aaa111111111']), OUTPUT, deps, () => {});
    assert.equal(calls.length, 1);
    const env = calls[0].opts.env as Record<string, string | undefined>;
    assert.equal(
      env.PA_MANUAL_SELECT,
      '{"cli":"neww","model":"nm"}',
      'the governing pick is the NEWEST task\'s envelope (the clock decides, not list position)',
    );
  });
});
