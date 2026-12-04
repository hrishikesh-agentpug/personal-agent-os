// thread-brain-turns job — the per-thread quiet trigger, DISPATCHING the hidden
// brain turn itself (SPEC plans/2026-11-17-thread-brain-resume-SPEC.md, WP-B).
//
// Every external seam is injected: the file readers (readFileFn/readdirFn),
// the dispatch (dispatchBrainTurnFn — the executor seam; the REAL executor is
// never run here), the per-thread quiet
// window (quietMsFn) and the clock (nowFn). Store files are the REAL fs
// against a temp PA_HOME: the G-CARRIER-DEAD test asserts the pass leaves no
// brain record in any topic-task store file, which is only meaningful against
// the real store paths the old carrier wrote.

import './test-env-guard.js';

import { describe, it, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { mkdir, writeFile, readFile, readdir } from 'fs/promises';
import { join } from 'path';
import { createTempPaHome, cleanup } from './helpers.js';
import * as jobModule from '../src/lib/maintenance/jobs/thread-brain-turns.js';
import {
  runThreadBrainTurns,
  threadBrainTurnsJob,
  EVERY_MS,
  DEFAULT_THREAD_QUIET_MS,
  _resetRetryGuardForTest,
} from '../src/lib/maintenance/jobs/thread-brain-turns.js';
import type { BrainTurnInput, BrainTurnOutcome } from '../src/lib/thread-brain-dispatch.js';
import type { ThreadBrainTurnsDeps } from '../src/lib/maintenance/jobs/thread-brain-turns.js';
import type { MaintenanceJobContext } from '../src/lib/maintenance/types.js';

const { MAX_DISPATCHES_PER_PASS } = jobModule as { MAX_DISPATCHES_PER_PASS?: number };

let dir: string;
const NOW = Date.parse('2026-11-07T12:00:00Z');

/** Stamp first line, then the H1 title — the shape topic_brains.py writes for
 *  a brain opening with an H1 (the parse must search the header, not line 1). */
function stampFirstLine(covers: string, foldedInto?: string): string {
  const folded = foldedInto !== undefined ? ` folded-into=${foldedInto}` : '';
  return `<!-- topic-brain: consolidated=${covers} covers=${covers}${folded} -->\n# Fixture topic\n\nFixture body.\n`;
}

/** A lane-keyed brain: the topic-brains dir IS the full key (`0_<seq>`). */
async function seedLaneBrain(key: string, content: string): Promise<void> {
  const brainDir = join(dir, 'topic-brains', key);
  await mkdir(brainDir, { recursive: true });
  await writeFile(join(brainDir, 'BRAIN.md'), content, 'utf8');
}

/** A lane store file exactly as the vi server's thread store persists it:
 *  one JSON object keyed by record id; each record carries `updatedAt` and a
 *  `status` (done = settled conversation turn). */
async function seedLaneStore(
  key: string,
  records: Array<{ id: string; updatedAt: string; status?: string }>,
): Promise<void> {
  const storeDir = join(dir, 'voice-inbox', 'lane-threads');
  await mkdir(storeDir, { recursive: true });
  const obj: Record<string, unknown> = {};
  for (const r of records) {
    obj[r.id] = {
      id: r.id,
      n: 1,
      title: 'Fixture turn',
      goal: 'x',
      status: r.status ?? 'done',
      createdAt: r.updatedAt,
      updatedAt: r.updatedAt,
      workdir: join(dir, 'topic-brains', key),
      runSeq: 1,
      attempts: 0,
      pendingInput: [],
    };
  }
  await writeFile(join(storeDir, `${key}.json`), JSON.stringify(obj), 'utf8');
}

async function readLaneStoreRaw(key: string): Promise<string | null> {
  try {
    return await readFile(join(dir, 'voice-inbox', 'lane-threads', `${key}.json`), 'utf8');
  } catch {
    return null;
  }
}

interface DispatchCall {
  key: string;
  turnTsMs: number;
  coversMs: number;
}

interface Harness {
  deps: ThreadBrainTurnsDeps;
  calls: DispatchCall[];
}

function outcomeFor(call: DispatchCall, over: Partial<BrainTurnOutcome> = {}): BrainTurnOutcome {
  return { key: call.key, mode: 'fresh', ok: true, coversBeforeMs: call.coversMs, ...over };
}

function makeHarness(
  over: Record<string, unknown> = {},
  dispatchPatch?: Partial<BrainTurnOutcome> | ((call: DispatchCall, n: number) => Partial<BrainTurnOutcome>),
): Harness {
  const calls: DispatchCall[] = [];
  const deps = {
    // Inert since the selector arm retired (2026-11-17); present so a
    // red-first run against the PRE-retirement job never spawns the real
    // python selector — the new job simply never reads this key.
    runSelector: async () => 'not a result line',
    quietMsFn: async () => DEFAULT_THREAD_QUIET_MS,
    nowFn: () => new Date(NOW),
    dispatchBrainTurnFn: async (input: BrainTurnInput) => {
      const call: DispatchCall = { key: input.key, turnTsMs: input.turnTsMs, coversMs: input.coversMs };
      calls.push(call);
      const patch = typeof dispatchPatch === 'function' ? dispatchPatch(call, calls.length) : dispatchPatch;
      return outcomeFor(call, patch ?? {});
    },
    ...over,
  } as unknown as ThreadBrainTurnsDeps;
  return { deps, calls };
}

function makeCtx(): MaintenanceJobContext {
  return { now: NOW, everyMs: EVERY_MS };
}

beforeEach(async () => {
  // The retry-cap guard is module-level (per-process); wipe it so dispatches
  // from one test never leak into another test's call-count assertions.
  _resetRetryGuardForTest();
  dir = await createTempPaHome();
  await mkdir(join(dir, 'topic-brains'), { recursive: true });
  await mkdir(join(dir, 'topic-tasks'), { recursive: true });
});

afterEach(async () => {
  await cleanup(dir);
});

describe('thread-brain-turns job (WP-B retarget 2026-11-17)', () => {
  it('declares itself as a 15-minute unconditional pa-host job with no targets', () => {
    assert.equal(threadBrainTurnsJob.name, 'thread-brain-turns');
    assert.equal(threadBrainTurnsJob.host, 'pa');
    assert.equal(threadBrainTurnsJob.everyMs, 15 * 60_000);
    assert.equal(EVERY_MS, 15 * 60_000);
    assert.equal(threadBrainTurnsJob.runWhen, 'always');
    assert.equal(DEFAULT_THREAD_QUIET_MS, 15 * 60_000);
    assert.equal(threadBrainTurnsJob.destructive, false);
    assert.equal(threadBrainTurnsJob.shedWhenDegraded, true);
    assert.deepEqual(threadBrainTurnsJob.targets, []);
    assert.equal(MAX_DISPATCHES_PER_PASS, 5);
  });

  it('the selector machinery is gone from the job (source pin: the compiled job carries none of the retired tokens)', async () => {
    // Tests execute from dist/tests — read the COMPILED .js (the dist twin of
    // the src module), which constrains comments exactly like the src would.
    const compiled = join(__dirname, '..', 'src', 'lib', 'maintenance', 'jobs', 'thread-brain-turns.js');
    const text = await readFile(compiled, 'utf8');
    for (const token of [
      'appendTask',
      'failTask',
      'listTasks',
      'listRunning',
      'consolidation_turn_select',
      'runSelector',
      'newestPendingPerThread',
      'parseSelectorResult',
      'PENDING_FILE',
      'MAX_ENQUEUES_PER_PASS',
      'lastActivityMs',
      'consideredDirs',
      'BrainTaskInput',
      'BRAIN_TASK_PROMPT',
      'BRAIN_TASK_TITLE',
    ]) {
      assert.ok(!text.includes(token), `the job must not mention the retired token '${token}' anymore`);
    }
  });

  it('funnel skips: no-brain-file / folded-into / covered / lane-turn-in-flight / thread-active — and a quiet lane still dispatches', async () => {
    const QUIET_TURN = '2026-11-07T09:00:00.000Z'; // 3 h old → quiet
    await seedLaneBrain('0_41', stampFirstLine('2026-11-01T00:00:00.000Z')); // stale → dispatches (control)
    await seedLaneStore('0_41', [{ id: 't-1', updatedAt: QUIET_TURN }]);
    await mkdir(join(dir, 'topic-brains', '0_42'), { recursive: true }); // dir, no BRAIN.md
    await seedLaneStore('0_42', [{ id: 't-1', updatedAt: QUIET_TURN }]);
    await seedLaneBrain('0_43', stampFirstLine('2026-11-01T00:00:00.000Z', '0_44')); // folded
    await seedLaneStore('0_43', [{ id: 't-1', updatedAt: QUIET_TURN }]);
    await seedLaneBrain('0_44', stampFirstLine(QUIET_TURN)); // covers == newest turn → covered
    await seedLaneStore('0_44', [{ id: 't-1', updatedAt: QUIET_TURN }]);
    await seedLaneBrain('0_45', stampFirstLine('2026-11-01T00:00:00.000Z')); // stale but a turn is in flight
    await seedLaneStore('0_45', [
      { id: 't-1', updatedAt: '2026-11-07T08:00:00.000Z' },
      { id: 't-2', updatedAt: QUIET_TURN, status: 'running' },
    ]);
    await seedLaneBrain('0_46', stampFirstLine('2026-11-01T00:00:00.000Z')); // stale but active
    await seedLaneStore('0_46', [{ id: 't-1', updatedAt: '2026-11-07T11:55:00.000Z' }]); // 5 min old

    const h = makeHarness();
    const res = await runThreadBrainTurns(makeCtx(), h.deps);

    assert.deepEqual(
      h.calls.map((c) => c.key),
      ['0_41'],
      'exactly the stale, unfolded, quiet, settled lane dispatches',
    );
    const skipped = res.detail?.skippedThreads as Array<{ threadId: string; reason: string }>;
    assert.ok(Array.isArray(skipped), `expected skippedThreads, got ${JSON.stringify(res.detail)}`);
    const byThread = new Map(skipped.map((s) => [s.threadId, s.reason]));
    assert.equal(byThread.get('42'), 'no-brain-file');
    assert.match(String(byThread.get('43')), /^folded-into:/);
    assert.equal(byThread.get('44'), 'covered');
    assert.equal(byThread.get('45'), 'lane-turn-in-flight');
    assert.equal(byThread.get('46'), 'thread-active');
    assert.equal(res.detail?.items, 1);
  });

  it('T9b: a lane whose newest turn is EXACTLY the quiet window old is eligible', async () => {
    await seedLaneBrain('0_9', stampFirstLine('2026-11-01T00:00:00.000Z'));
    await seedLaneStore('0_9', [{ id: 't-1', updatedAt: '2026-11-07T11:45:00.000Z' }]); // exactly 15 min old

    const h = makeHarness();
    const res = await runThreadBrainTurns(makeCtx(), h.deps);

    assert.deepEqual(h.calls.map((c) => c.key), ['0_9'], 'the quiet comparison is >=, not >');
    assert.equal(res.detail?.items, 1);
  });

  it('T9c: a smaller quietMsFn makes the 5-min-old lane eligible again', async () => {
    await seedLaneBrain('0_9', stampFirstLine('2026-11-01T00:00:00.000Z'));
    await seedLaneStore('0_9', [{ id: 't-1', updatedAt: '2026-11-07T11:55:00.000Z' }]); // 5 min old
    const h = makeHarness({ quietMsFn: async () => 60_000 }); // 1 min quiet window

    const res = await runThreadBrainTurns(makeCtx(), h.deps);

    assert.deepEqual(h.calls.map((c) => c.key), ['0_9']);
    assert.equal(res.detail?.items, 1);
  });

  it('T10 (guard A): a brainless lane is skipped as no-brain-file — and the brain read happens BEFORE the lane read', async () => {
    // Loop guard A (2026-11-13): the hidden-turn contract forbids seeding a
    // brain, so a brainless lane would otherwise candidate forever. The brain
    // read ALSO precedes the lane read (WP-A's ordering lesson carried into
    // the funnel): a brainless thread must never even touch its lane file.
    await mkdir(join(dir, 'topic-brains', '0_9'), { recursive: true }); // no BRAIN.md
    const storeDir = join(dir, 'voice-inbox', 'lane-threads');
    await mkdir(storeDir, { recursive: true });
    await writeFile(join(storeDir, '0_9.json'), '{not json', 'utf8'); // corrupt too

    const h = makeHarness();
    const res = await runThreadBrainTurns(makeCtx(), h.deps);

    assert.equal(h.calls.length, 0, 'a brainless lane must never dispatch');
    const skipped = res.detail?.skippedThreads as Array<{ threadId: string; reason: string }>;
    assert.deepEqual(skipped, [{ threadId: '9', reason: 'no-brain-file' }]);
    assert.equal(res.detail?.items, 0);
  });

  it('T6 (production layout): the stamp under the H1 title is read, so a covered lane stays skipped', async () => {
    await seedLaneBrain(
      '0_9',
      `# Claude-support\n<!-- topic-brain: consolidated=2026-11-07T09:00:00.000Z covers=2026-11-07T09:00:00.000Z -->\n\nBody.\n`,
    );
    await seedLaneStore('0_9', [{ id: 't-1', updatedAt: '2026-11-07T09:00:00.000Z' }]);

    const h = makeHarness();
    await runThreadBrainTurns(makeCtx(), h.deps);

    assert.equal(h.calls.length, 0, 'covers is already at the newest turn — nothing to dispatch');
  });

  it('T8: an unparseable stamp reads as stale (the turn re-covers — the safe direction)', async () => {
    await seedLaneBrain('0_9', '# No stamp here\n\nBody.\n');
    await seedLaneStore('0_9', [{ id: 't-1', updatedAt: '2026-11-07T09:00:00.000Z' }]);

    const h = makeHarness();
    const res = await runThreadBrainTurns(makeCtx(), h.deps);

    assert.deepEqual(h.calls.map((c) => c.key), ['0_9']);
    assert.equal(res.detail?.items, 1);
  });

  it('fan-out: at most 5 per pass, oldest covers first, dispatched in parallel', async () => {
    const threads = ['0_40', '0_41', '0_42', '0_43', '0_44', '0_45', '0_46'];
    // covers ascending in reverse key order: 0_46 is the oldest brain.
    for (let i = 0; i < threads.length; i += 1) {
      const covers = new Date(Date.parse('2026-10-01T00:00:00Z') + (threads.length - i) * 3_600_000).toISOString();
      await seedLaneBrain(threads[i], stampFirstLine(covers));
      await seedLaneStore(threads[i], [{ id: 't-1', updatedAt: '2026-11-07T09:00:00.000Z' }]);
    }

    // Parallelism proof: the second dispatch must START before the first one
    // RESOLVES. A sequential loop can only start call 2 after call 1 returned,
    // so this assertion discriminates deterministically (the race timeout is
    // just a hang guard, sized far above scheduling jitter).
    // Interleaving record: 'start:<key>' pushed at fn entry, 'end:<key>' after
    // the await resolves. Parallel fan-out ⇒ all five starts precede the first
    // end; a sequential loop ⇒ start/end strictly alternate.
    const events: string[] = [];
    let finishedCount = 0;
    const calls: DispatchCall[] = [];
    let arrived = 0;
    let release!: () => void;
    const gate = new Promise<void>((r) => {
      release = r;
    });
    const h = makeHarness({
      dispatchBrainTurnFn: async (input: BrainTurnInput) => {
        calls.push({ key: input.key, turnTsMs: input.turnTsMs, coversMs: input.coversMs });
        events.push(`start:${input.key}`);
        arrived += 1;
        if (arrived === 2) release();
        await Promise.race([gate, new Promise((r) => setTimeout(r, 2500))]);
        finishedCount += 1;
        events.push(`end:${input.key}`);
        return { key: input.key, mode: 'fresh' as const, ok: true, coversBeforeMs: input.coversMs };
      },
    });

    const t0 = Date.now();
    const res = await runThreadBrainTurns(makeCtx(), h.deps);
    const elapsed = Date.now() - t0;

    assert.equal(finishedCount, 5, 'the per-pass cap is 5');
    assert.deepEqual(
      calls.map((c) => c.key),
      ['0_46', '0_45', '0_44', '0_43', '0_42'],
      'oldest covers first',
    );
    assert.equal(res.detail?.items, 5);
    // 0_46 is taken first (oldest covers), 0_45 second: the second dispatch
    // must START before the first RESOLVES — impossible in a sequential loop.
    const secondStart = events.indexOf('start:0_45');
    const firstEnd = events.indexOf('end:0_46');
    assert.ok(secondStart !== -1 && firstEnd !== -1, `both events recorded, got ${JSON.stringify(events)}`);
    assert.ok(secondStart < firstEnd, `dispatch 2 started before dispatch 1 resolved — the fan-out is parallel (events: ${JSON.stringify(events)})`);
    assert.ok(elapsed < 8000, `a parallel fan-out finishes near the race window; took ${elapsed}ms (sequential would be ~12.5s)`);
  });

  it('G-LOOP (covers advance): the dispatch advances the stamp → the second pass reports covered and dispatches nothing', async () => {
    await seedLaneBrain('0_9', stampFirstLine('2026-11-01T00:00:00.000Z'));
    await seedLaneStore('0_9', [{ id: 't-1', updatedAt: '2026-11-07T09:00:00.000Z' }]);
    // The fake dispatch plays the REAL executor's downstream effect: the
    // update-brain turn advances the brain's covers= stamp to the turn time.
    const h = makeHarness({}, (call) => {
      const iso = new Date(call.turnTsMs).toISOString();
      // fire-and-forget is fine — the file write completes before the next
      // pass reads it (awaited by the harness below through the outcome).
      void import('fs/promises').then((fs) =>
        fs.writeFile(join(dir, 'topic-brains', '0_9', 'BRAIN.md'), stampFirstLine(iso), 'utf8'),
      );
      return {};
    });

    const r1 = await runThreadBrainTurns(makeCtx(), h.deps);
    assert.equal(h.calls.length, 1, 'pass 1 dispatches the stale lane');
    assert.equal(r1.detail?.items, 1);
    // the fake's write is awaited via a macrotask hop before pass 2
    await new Promise((r) => setTimeout(r, 50));

    const r2 = await runThreadBrainTurns(makeCtx(), h.deps);
    assert.equal(h.calls.length, 1, 'pass 2 must NOT re-dispatch a covered lane');
    const skipped = r2.detail?.skippedThreads as Array<{ threadId: string; reason: string }>;
    assert.deepEqual(skipped, [{ threadId: '9', reason: 'covered' }]);
    assert.equal(r2.detail?.items, 0);
  });

  it('G-LOOP (retry cap): failed dispatches re-candidate twice, then retry-cap; a newer turn resets the cap', async () => {
    await seedLaneBrain('0_9', stampFirstLine('2026-11-01T00:00:00.000Z'));
    await seedLaneStore('0_9', [{ id: 't-1', updatedAt: '2026-11-07T09:00:00.000Z' }]); // 3 h old → quiet
    // A failed brain turn's outcome is invisible to the trigger (the covers
    // stamp never advances) — the cap bounds the re-dispatch bursts.
    const h = makeHarness({}, { mode: 'fresh', ok: false, outputHead: 'worker failed' });
    const ctx = makeCtx();

    const r1 = await runThreadBrainTurns(ctx, h.deps);
    assert.deepEqual(h.calls.map((c) => c.key), ['0_9'], 'run 1 dispatches (attempt 1)');
    assert.equal(r1.detail?.items, 1, 'a dispatched-but-failed turn still counts as dispatched');

    const r2 = await runThreadBrainTurns(ctx, h.deps);
    assert.equal(h.calls.length, 2, 'run 2 re-candidates (attempt 2 — the one legitimate retry)');
    assert.equal(r2.detail?.items, 1);

    const r3 = await runThreadBrainTurns(ctx, h.deps);
    assert.equal(h.calls.length, 2, 'run 3 must not dispatch a third time');
    const skipped3 = r3.detail?.skippedThreads as Array<{ threadId: string; reason: string }>;
    assert.deepEqual(skipped3, [{ threadId: '9', reason: 'retry-cap' }]);
    assert.equal(r3.detail?.items, 0);

    // A genuinely NEWER turn arrives: fresh burst, cap reset.
    await seedLaneStore('0_9', [{ id: 't-1', updatedAt: '2026-11-07T10:30:00.000Z' }]); // still ≥ quiet window old
    const r4 = await runThreadBrainTurns(ctx, h.deps);
    assert.equal(h.calls.length, 3, 'run 4 dispatches — the cap reset with the new turn ts');
    assert.equal(r4.detail?.items, 1);
  });

  it('G-LOOP (retry cap, thrown dispatch): a dispatch that THROWS counts as an attempt too — two throws then retry-cap, and the pass itself survives', async () => {
    await seedLaneBrain('0_9', stampFirstLine('2026-11-01T00:00:00.000Z'));
    await seedLaneStore('0_9', [{ id: 't-1', updatedAt: '2026-11-07T09:00:00.000Z' }]);
    // A dispatch that never resolves into an outcome (the executor's own
    // seams throw — lock fs error, secrets read error) is as invisible to
    // the trigger as a failed turn: the covers stamp never advances. The
    // cap must bound it the same way, or a persistently-throwing dispatch
    // re-candidates every pass forever.
    const h = makeHarness({
      dispatchBrainTurnFn: async () => {
        throw new Error('executor exploded');
      },
    });
    const ctx = makeCtx();

    const r1 = await runThreadBrainTurns(ctx, h.deps);
    assert.equal(r1.detail?.items, 0, 'a thrown dispatch is not a dispatched turn');
    const warnings = r1.detail?.warnings as string[];
    assert.ok(
      Array.isArray(warnings) && warnings.some((w) => /dispatch failed for 0_9/.test(w)),
      `expected a dispatch-failed warning, got ${JSON.stringify(r1.detail)}`,
    );

    await runThreadBrainTurns(ctx, h.deps); // attempt 2 — the one legitimate retry
    const r3 = await runThreadBrainTurns(ctx, h.deps);
    const skipped3 = r3.detail?.skippedThreads as Array<{ threadId: string; reason: string }>;
    assert.deepEqual(
      skipped3,
      [{ threadId: '9', reason: 'retry-cap' }],
      'a thrown attempt counts against the cap — the third pass must not re-dispatch',
    );
    assert.equal(r3.detail?.items, 0);
  });

  it('G-CARRIER-DEAD: a pass leaves no brain record in any topic-task store file', async () => {
    await seedLaneBrain('0_9', stampFirstLine('2026-11-01T00:00:00.000Z'));
    await seedLaneStore('0_9', [{ id: 't-1', updatedAt: '2026-11-07T09:00:00.000Z' }]);
    // NOTE: no store-function injection — any store write this job still does
    // goes through the REAL topic-tasks writers against the temp PA_HOME, so
    // a resurrected carrier cannot hide behind an injected seam.

    const h = makeHarness();
    const res = await runThreadBrainTurns(makeCtx(), h.deps);

    // The carrier assertion FIRST — against the pre-retirement job this is
    // the assert that goes red (the real appendTask default wrote the brain
    // record), which is exactly the spec's G-CARRIER-DEAD red-first proof.
    const tasksDir = join(dir, 'topic-tasks');
    const files = await readdir(tasksDir).catch(() => [] as string[]);
    for (const f of files.filter((f) => f.endsWith('.json') && !f.endsWith('.running.json'))) {
      const raw = await readFile(join(tasksDir, f), 'utf8');
      let parsed: unknown;
      try {
        parsed = JSON.parse(raw);
      } catch {
        continue;
      }
      const arr = Array.isArray(parsed) ? parsed : [parsed];
      assert.ok(
        !arr.some((t) => (t as { kind?: string } | null)?.kind === 'brain'),
        `a brain record appeared in topic-tasks/${f} — the dead topic-task carrier was resurrected`,
      );
    }

    assert.equal(h.calls.length, 1, 'the pass still dispatched the stale lane through the executor seam');
    assert.equal(res.detail?.items, 1);
  });

  it('frozen telegram-keyed dirs are never lane-considered nor dispatched', async () => {
    await seedLaneBrain('0_9', stampFirstLine('2026-11-01T00:00:00.000Z')); // stale + quiet → dispatches
    await seedLaneStore('0_9', [{ id: 't-1', updatedAt: '2026-11-07T09:00:00.000Z' }]);
    // The frozen twin: stale brain, quiet lane record. If the funnel ever
    // considers frozen keys, this fixture turns the suite red.
    await seedLaneBrain('-1000000000000_42', stampFirstLine('2026-11-01T00:00:00.000Z'));
    await seedLaneStore('-1000000000000_42', [{ id: 't-1', updatedAt: '2026-11-07T09:00:00.000Z' }]);

    const h = makeHarness();
    const res = await runThreadBrainTurns(makeCtx(), h.deps);

    assert.deepEqual(h.calls.map((c) => c.key), ['0_9'], 'only the pwa-keyed lane dispatches');
    assert.equal(res.detail?.laneConsidered, 1, 'the frozen dir is not lane-considered');
    assert.equal(res.detail?.items, 1);
  });

  it('L3: a corrupt lane store file is a fail-open skip (warn, no dispatch)', async () => {
    await seedLaneBrain('0_9', stampFirstLine('2026-11-01T00:00:00.000Z'));
    const storeDir = join(dir, 'voice-inbox', 'lane-threads');
    await mkdir(storeDir, { recursive: true });
    await writeFile(join(storeDir, '0_9.json'), '{not json', 'utf8');

    const h = makeHarness();
    const res = await runThreadBrainTurns(makeCtx(), h.deps);

    assert.equal(h.calls.length, 0);
    const warnings = res.detail?.warnings as string[];
    assert.ok(Array.isArray(warnings) && warnings.some((w) => /lane/i.test(w)), `expected a lane warning, got ${JSON.stringify(res.detail)}`);
    const skipped = res.detail?.skippedThreads as Array<{ threadId: string; reason: string }>;
    assert.ok(skipped.some((s) => s.threadId === '9' && /lane/.test(s.reason)));
  });

  it('detail shape: dispatches[] with outcomes, laneConsidered, no considered/skippedLines keys; an already-running outcome counts against the retry cap', async () => {
    await seedLaneBrain('0_9', stampFirstLine('2026-11-01T00:00:00.000Z'));
    await seedLaneStore('0_9', [{ id: 't-1', updatedAt: '2026-11-07T09:00:00.000Z' }]);
    // Another process holds the per-key lock — the executor returns the
    // already-running skip, which must still count as a dispatch attempt.
    const h = makeHarness({}, { mode: 'skipped' as const, ok: false, reason: 'already-running' });
    const ctx = makeCtx();

    const r1 = await runThreadBrainTurns(ctx, h.deps);
    const detail = r1.detail as Record<string, unknown>;
    assert.ok(Array.isArray(detail.dispatches), `expected dispatches[] in detail, got ${JSON.stringify(detail)}`);
    assert.equal((detail.dispatches as unknown[]).length, 1);
    assert.equal((detail.dispatches as Array<{ key: string }>)[0].key, '0_9');
    assert.equal(detail.laneConsidered, 1);
    assert.ok(!('considered' in detail), 'the retired thread-source counter must be gone from the detail');
    assert.ok(!('skippedLines' in detail), 'the retired selector counter must be gone from the detail');
    assert.equal(r1.detail?.items, 0, 'a skipped outcome is not a dispatched turn');

    const r2 = await runThreadBrainTurns(ctx, h.deps);
    assert.equal(h.calls.length, 2, 'run 2 re-candidates (attempt 2)');
    const r3 = await runThreadBrainTurns(ctx, h.deps);
    assert.equal(h.calls.length, 2, 'run 3 hits the retry cap — a skipped outcome counts as an attempt');
    const skipped3 = r3.detail?.skippedThreads as Array<{ threadId: string; reason: string }>;
    assert.deepEqual(skipped3, [{ threadId: '9', reason: 'retry-cap' }]);
  });
});
