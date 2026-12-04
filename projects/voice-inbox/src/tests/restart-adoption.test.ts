import { describe, it, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import {
  scanRunningPwaThreads,
  composeResumeGoal,
  resetRestartAdoptionWatcherForTests,
  watchedCountForTests,
  stripTitlePrefixes,
  stripRestartHead,
  redispatchLaneRecord,
  isAdoptionWatched,
  rebootNote,
  REBOOT_DONE_MARKER,
  ONE_SHOT_GUARD,
  type RestartAdoptionDeps,
  type LiveDispatchReader,
  dropRunningPwaThreads,
  RESTART_DROP_REASON,
} from '../restart-adoption.js';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { laneResource } from '../channel-engine-lanes.js';

type ThreadRecord = import('../../../../pa/dist/src/lib/lane-engine/thread-store.js').ThreadRecord;

const DEAD_PID = 4_000_000; // far above any real pid; default probe answers false

function makeRec(n: number, overrides: Partial<ThreadRecord> = {}): ThreadRecord {
  return {
    id: `t-${n}`,
    n,
    title: 'work the thing',
    goal: 'do the original task thoroughly',
    status: 'running',
    createdAt: '2026-10-18T10:00:00Z',
    updatedAt: '2026-10-18T10:00:00Z',
    workdir: 'D:/work',
    runSeq: 1,
    attempts: 0,
    pendingInput: [],
    ...overrides,
  } as unknown as ThreadRecord;
}

/** Minimal in-memory ThreadStoreModule surface (only what the module uses). */
function fakeStore(records: ThreadRecord[]) {
  const map = new Map(records.map((r) => [`${r.id}`, r]));
  let nextN = records.length;
  const created: Array<Record<string, unknown>> = [];
  return {
    map,
    created,
    async listStoreKeys(): Promise<string[]> {
      return records.length > 0 ? ['0_0'] : [];
    },
    async listThreads(_key: string): Promise<ThreadRecord[]> {
      return [...map.values()];
    },
    async getThread(_key: string, id: string): Promise<ThreadRecord | undefined> {
      return map.get(id);
    },
    async updateThread(_key: string, id: string, patch: Partial<ThreadRecord>): Promise<void> {
      const rec = map.get(id);
      if (rec) Object.assign(rec, patch);
    },
    async cancelOneThread(_key: string, id: string): Promise<boolean> {
      const rec = map.get(id);
      if (!rec || (rec.status !== 'running' && rec.status !== 'queued')) return false;
      rec.status = 'cancelled';
      return true;
    },
    async createThread(_key: string, init: Record<string, unknown>): Promise<{ ok: true; thread: ThreadRecord }> {
      nextN += 1;
      const rec = makeRec(nextN, { ...(init as Partial<ThreadRecord>), status: init.startQueued === true ? 'queued' : 'running' });
      map.set(rec.id, rec);
      created.push(init);
      return { ok: true, thread: rec };
    },
    async settleOrphanedThread(_key: string, id: string, expectedRunSeq: number, patch: Partial<ThreadRecord>): Promise<boolean> {
      const rec = map.get(id);
      if (!rec || rec.status !== 'running' || rec.runSeq !== expectedRunSeq) return false;
      Object.assign(rec, patch);
      return true;
    },
  } as unknown as typeof import('../../../../pa/dist/src/lib/lane-engine/thread-store.js');
}

function depsWith(store: unknown, live: LiveDispatchReader, extra: Partial<RestartAdoptionDeps> = {}): RestartAdoptionDeps {
  return {
    store: store as RestartAdoptionDeps['store'],
    log: (() => {}) as RestartAdoptionDeps['log'],
    readLive: live,
    ...extra,
  };
}

const aliveSelf = (): LiveDispatchReader => async () => [{ resource: laneResource('0_0', 1), pid: process.pid }];
const deadDispatch = (): LiveDispatchReader => async () => [{ resource: laneResource('0_0', 1), pid: DEAD_PID }];
const nothingLive = (): LiveDispatchReader => async () => [];

beforeEach(() => {
  resetRestartAdoptionWatcherForTests();
});

describe('restart adoption scan', () => {
  it('A1 arm (a): a dispatch the OS proves alive is LEFT RUNNING and watched', async () => {
    const store = fakeStore([makeRec(1, { session: { session_id: 's1', worker: 'claude', started_at: '2026-10-18T10:00:00Z' } })]);
    const outcome = await scanRunningPwaThreads(depsWith(store, aliveSelf()));
    assert.deepEqual({ scanned: outcome.scanned, watched: outcome.watched, resumed: outcome.resumed, dropped: outcome.dropped }, { scanned: 1, watched: 1, resumed: 0, dropped: 0 });
    assert.equal((store as any).map.get('t-1').status, 'running');
    assert.equal(watchedCountForTests(), 1);
  });

  it('A2 arm (b): dead dispatch WITH a captured session cancels and enqueues ONE resume record carrying the pointer', async () => {
    const store = fakeStore([
      makeRec(1, {
        session: { session_id: 'sess-abc', worker: 'claude', started_at: '2026-10-18T10:00:00Z' },
        voiceTaskIds: ['vi-aaaaaaaaaaaa'],
        conversationId: 'vi-aaaaaaaaaaaa',
      }),
    ]);
    const outcome = await scanRunningPwaThreads(depsWith(store, deadDispatch()));
    assert.equal(outcome.resumed, 1);
    assert.equal(outcome.dropped, 0);
    assert.equal((store as any).map.get('t-1').status, 'cancelled');
    const created = (store as any).created;
    assert.equal(created.length, 1);
    assert.equal(created[0].startQueued, true);
    assert.deepEqual(created[0].voiceTaskIds, ['vi-aaaaaaaaaaaa']);
    assert.equal(created[0].conversationId, 'vi-aaaaaaaaaaaa');
    const goal = String(created[0].goal);
    assert.ok(goal.includes('server restarted'), 'the goal names the restart');
    assert.ok(goal.includes('sess-abc'), 'the goal carries the session id');
    assert.ok(goal.includes('--resume'), 'the goal carries the resume command shape');
    assert.ok(goal.includes('do the original task thoroughly'), 'the original goal survives');
  });

  it('A3 arm (c): dead dispatch with NO session takes today\u2019s drop — cancelled, nothing enqueued', async () => {
    const store = fakeStore([makeRec(1)]);
    const outcome = await scanRunningPwaThreads(depsWith(store, deadDispatch()));
    assert.deepEqual({ resumed: outcome.resumed, dropped: outcome.dropped }, { resumed: 0, dropped: 1 });
    assert.equal((store as any).map.get('t-1').status, 'cancelled');
    assert.equal((store as any).created.length, 0);
  });

  it('A4 fail-open: a broken liveness registry REJECTS so the caller takes the blanket drop', async () => {
    const store = fakeStore([makeRec(1)]);
    await assert.rejects(
      scanRunningPwaThreads(depsWith(store, async () => { throw new Error('registry exploded'); })),
      /registry exploded/
    );
    assert.equal((store as any).map.get('t-1').status, 'running', 'the scan never mutated the store before failing');
  });

  it('A5 a registry entry with a DEAD pid reads as dead even though the dispatch is registered', async () => {
    const store = fakeStore([makeRec(1, { session: { session_id: 's', worker: 'claude', started_at: 'x' } })]);
    const outcome = await scanRunningPwaThreads(depsWith(store, deadDispatch(), { pidAlive: (pid) => pid !== DEAD_PID }));
    assert.equal(outcome.resumed, 1);
  });

  it('A6 a THROWING pid probe fails open to the dead arms (never stalls the record, never throws)', async () => {
    const store = fakeStore([makeRec(1, { session: { session_id: 's', worker: 'claude', started_at: 'x' } })]);
    const outcome = await scanRunningPwaThreads(
      depsWith(store, aliveSelf(), { pidAlive: () => { throw new Error('probe exploded'); } })
    );
    assert.equal(outcome.resumed, 1, 'a broken probe reads as dead: the resume arm costs duplicate work at worst, a stall never');
  });

  it('A7 chat-lane records are skipped entirely', async () => {
    const store = fakeStore([makeRec(1, { lane: 'chat' })]);
    const outcome = await scanRunningPwaThreads(depsWith(store, nothingLive()));
    assert.equal(outcome.scanned, 0);
    assert.equal((store as any).map.get('t-1').status, 'running');
  });

  it('A8 non-running records are never touched', async () => {
    const store = fakeStore([makeRec(1, { status: 'queued' }), makeRec(2, { status: 'done' })]);
    const outcome = await scanRunningPwaThreads(depsWith(store, nothingLive()));
    assert.equal(outcome.scanned, 0);
    assert.equal((store as any).created.length, 0);
  });
});

describe('restart adoption watcher (arm a -> b/c re-decision)', () => {
  it('A9 a watched dispatch that exits is re-decided: session-bearing records resume', async () => {
    const session = { session_id: 'sess-live', worker: 'claude', started_at: 'x' };
    const store = fakeStore([makeRec(1, { session })]);
    let alive = true;
    const deps = depsWith(store, aliveSelf(), { pollIntervalMs: 10, pidAlive: () => alive });
    await scanRunningPwaThreads(deps);
    assert.equal(watchedCountForTests(), 1);
    alive = false;
    await new Promise((r) => setTimeout(r, 80));
    assert.equal((store as any).map.get('t-1').status, 'cancelled', 'the exited record was cancelled');
    assert.equal((store as any).created.length, 1, 'the resume record was enqueued');
    assert.equal(watchedCountForTests(), 0, 'the watch drained');
  });

  it('A10 a watched record that settles elsewhere is left alone (no double adoption)', async () => {
    const store = fakeStore([makeRec(1, { session: { session_id: 's', worker: 'claude', started_at: 'x' } })]);
    let alive = true;
    const deps = depsWith(store, aliveSelf(), { pollIntervalMs: 10, pidAlive: () => alive });
    await scanRunningPwaThreads(deps);
    (store as any).map.get('t-1').status = 'done'; // the worker self-closed while being watched
    alive = false;
    await new Promise((r) => setTimeout(r, 80));
    assert.equal((store as any).map.get('t-1').status, 'done', 'a settled record is never re-decided');
    assert.equal((store as any).created.length, 0);
  });
});

describe('composeResumeGoal', () => {
  it('A11 names the restart, carries the session pointer, and keeps the original goal', () => {
    const goal = composeResumeGoal(makeRec(1, { session: { session_id: 'ss', worker: 'zclaude', started_at: 'x' } }));
    assert.ok(goal.includes('server restarted'));
    assert.ok(goal.includes('ss'));
    assert.ok(goal.includes('zclaude --resume ss'));
    assert.ok(goal.endsWith('do the original task thoroughly'));
  });

  it('A12 a goal over budget truncates the TAIL, never the pointer', () => {
    const goal = composeResumeGoal(makeRec(1, { session: { session_id: 'ss', worker: 'claude', started_at: 'x' }, goal: 'x'.repeat(5000) }));
    assert.ok(goal.length <= 4000);
    assert.ok(goal.includes('--resume ss'));
  });

  it('F1 step 3: a maximal continuation goal keeps BOTH the briefing block and the task_complete --summary contract after tail truncation', () => {
    // The maximal goal shape, modeled on the REAL route-text layout: briefing
    // head + lookup line up front; the long surface boilerplate with the
    // task_complete.py --summary contract EARLY in the boilerplate (the live
    // template puts it ~1700 chars from the text's end) and trailing
    // structured/suggest guidance after it. The tail truncation's worst-case
    // cut (~280 chars) can only eat trailing boilerplate — never the front
    // briefing, never the summary contract.
    const BRIEFING = 'Conversation so far (vi-b1b1d8c2e51c): 3 earlier turn(s), oldest first.\n'
      + 'Full turn-by-turn record: sqlite3 "ledger.sqlite" "SELECT ...".\n'
      + 'End of the conversation record.\n';
    const SUMMARY_CONTRACT = 'finish with python "task_complete.py" --task vi-x --summary "<the complete answer>".';
    const TAIL_BOILERPLATE = 'x'.repeat(1650) + ' structured/suggest/format guidance tail.';
    const pre = `[Voice task vi-f297dc3cd5f6 routed from inbox — reason: follow-up] ${BRIEFING}`;
    const post = ` ${SUMMARY_CONTRACT}${TAIL_BOILERPLATE}`;
    const goalText = pre + 'y'.repeat(Math.max(0, 3950 - pre.length - post.length)) + post;
    assert.ok(goalText.length <= 3950, 'fixture models a maximal route text');
    const contractFromEnd = goalText.length - goalText.indexOf(SUMMARY_CONTRACT);
    assert.ok(contractFromEnd > 1000, `fixture models the real layout (contract ${contractFromEnd} from end)`);
    const resumed = composeResumeGoal(makeRec(1, {
      session: { session_id: 's'.repeat(40), worker: 'zclaude', started_at: 'x' },
      goal: goalText,
    }));
    assert.ok(resumed.length <= 4000);
    assert.ok(resumed.includes('Conversation so far (vi-b1b1d8c2e51c)'), 'the briefing block survives truncation');
    assert.ok(resumed.includes('--summary "<the complete answer>"'), 'the summary contract survives truncation');
  });
});

describe('stripTitlePrefixes / stripRestartHead (nesting fixes)', () => {
  it('RA-n1: title with multiple restart resume prefixes strips to single', () => {
    const title = 'restart resume: restart resume: X';
    assert.equal(stripTitlePrefixes(title), 'X');
  });

  it('RA-n1: title with multiple re-dispatch prefixes strips to single', () => {
    const title = 're-dispatch: re-dispatch: Y';
    assert.equal(stripTitlePrefixes(title), 'Y');
  });

  it('RA-n1: title with mixed prefixes strips all', () => {
    const title = 'restart resume: re-dispatch: restart resume: Z';
    assert.equal(stripTitlePrefixes(title), 'Z');
  });

  it('RA-n2: goal with multiple restart head lines strips all heads, keeps original', () => {
    const goal = 'The app server restarted while this run was in flight and its worker process is gone.\n'
      + 'The app server restarted while this run was in flight again.\n'
      + 'original request content here';
    const stripped = stripRestartHead(goal);
    assert.ok(!stripped.includes('The app server restarted'), 'all head lines removed');
    assert.ok(stripped.includes('original request content here'), 'original content intact');
  });

  it('RA-n2: goal with no restart head is unchanged', () => {
    const goal = 'plain goal with no head';
    assert.equal(stripRestartHead(goal), goal);
  });
});

describe('reboot note — restart once, never twice (2026-11-29 incident)', () => {
  const RUN_CREATED_AT = '2026-11-29T03:30:00Z';
  const BOOT_MS = Date.parse('2026-11-29T03:43:00Z'); // the Mac rebooted mid-run
  const session = { session_id: 'sess-rb', worker: 'claude', started_at: RUN_CREATED_AT };

  it('RB1: boot after run start — the resume head states the machine already rebooted', () => {
    const goal = composeResumeGoal(makeRec(1, { createdAt: RUN_CREATED_AT, session }), { bootTimeMs: BOOT_MS });
    const note = rebootNote(BOOT_MS);
    assert.ok(goal.includes(note), 'the exact reboot note is in the goal');
    assert.ok(goal.includes(ONE_SHOT_GUARD), 'the one-shot guard is in the goal');
    assert.ok(goal.includes('--resume'), 'the resume pointer survives');
    const firstLine = goal.slice(0, goal.indexOf('\n'));
    assert.ok(firstLine.includes(note), 'the note rides the ONE head line');
    assert.ok(firstLine.includes(ONE_SHOT_GUARD), 'the guard rides the ONE head line');
    assert.ok(firstLine.includes('--resume'), 'the pointer rides the ONE head line');
  });

  it('RB2: boot before run start — no reboot note, but the one-shot guard still rides every resume head', () => {
    const goal = composeResumeGoal(makeRec(1, { createdAt: RUN_CREATED_AT, session }), {
      bootTimeMs: Date.parse('2026-11-29T03:00:00Z'),
    });
    assert.equal(goal.includes(REBOOT_DONE_MARKER), false, 'no ALREADY HAPPENED when the boot predates the run');
    assert.ok(goal.includes(ONE_SHOT_GUARD), 'the guard is on EVERY resume head, reboot or not');
  });

  it('RB3 carry-forward: a second server restart WITHOUT a reboot keeps the earlier note verbatim', () => {
    const first = composeResumeGoal(makeRec(1, { createdAt: RUN_CREATED_AT, session }), { bootTimeMs: BOOT_MS });
    // Second server restart (machine NOT rebooted again): the second record's
    // createdAt is after the boot, so the time rule alone would drop the note —
    // the note must carry forward from the first goal's head, verbatim.
    const second = composeResumeGoal(
      makeRec(2, { createdAt: '2026-11-29T03:44:00Z', goal: first, session }),
      { bootTimeMs: BOOT_MS }
    );
    const note = rebootNote(BOOT_MS);
    assert.equal(second.split(note).length - 1, 1, 'the SAME earlier note appears exactly once');
    assert.equal(
      second.split('The app server restarted while this run was in flight').length - 1,
      1,
      'exactly ONE restart head — no nesting'
    );
    assert.ok(second.includes(ONE_SHOT_GUARD), 'the guard rides the carried head too');
    assert.ok(second.includes('do the original task thoroughly'), 'the original goal survives under the head');
  });
});

describe('redispatchLaneRecord helper', () => {
  function makeStore(records: ThreadRecord[]) {
    const map = new Map(records.map((r) => [`${r.id}`, r]));
    let nextN = records.length;
    const created: Array<Record<string, unknown>> = [];
    return {
      map,
      created,
      async listStoreKeys(): Promise<string[]> { return ['0_0']; },
      async listThreads(_key: string): Promise<ThreadRecord[]> { return [...map.values()]; },
      async getThread(_key: string, id: string): Promise<ThreadRecord | undefined> { return map.get(id); },
      async updateThread(_key: string, id: string, patch: Partial<ThreadRecord>): Promise<void> {
        const rec = map.get(id);
        if (rec) Object.assign(rec, patch);
      },
      async cancelOneThread(_key: string, id: string): Promise<boolean> {
        const rec = map.get(id);
        if (!rec || (rec.status !== 'running' && rec.status !== 'queued')) return false;
        rec.status = 'cancelled';
        return true;
      },
      async createThread(_key: string, init: Record<string, unknown>): Promise<{ ok: true; thread: ThreadRecord }> {
        nextN += 1;
        const rec = makeRec(nextN, { ...(init as Partial<ThreadRecord>), status: init.startQueued === true ? 'queued' : 'running' });
        map.set(rec.id, rec);
        created.push(init);
        return { ok: true, thread: rec };
      },
      async settleOrphanedThread(_key: string, id: string, expectedRunSeq: number, patch: Partial<ThreadRecord>): Promise<boolean> {
        const rec = map.get(id);
        if (!rec || rec.status !== 'running' || rec.runSeq !== expectedRunSeq) return false;
        Object.assign(rec, patch);
        return true;
      },
    } as unknown as typeof import('../../../../pa/dist/src/lib/lane-engine/thread-store.js');
  }

  it('RA-h1: no-session record creates new queued record with redispatchOf and superseded lastError', async () => {
    const store = makeStore([makeRec(1, { goal: 'original goal', title: 'original title' })]);
    const log = (() => {}) as any;
    const result = await redispatchLaneRecord(store, log, '0_0', (store as any).map.get('t-1')!, {
      cause: 'no worker process and no executor',
      titlePrefix: 're-dispatch: ',
    });
    assert.equal(result.ok, true);
    assert.ok(result.newId.startsWith('t-'));
    const oldRec = (store as any).map.get('t-1');
    assert.equal(oldRec.status, 'cancelled');
    assert.ok(oldRec.lastError?.includes('superseded: no worker process and no executor — re-dispatched as '));
    const created = (store as any).created;
    assert.equal(created.length, 1);
    assert.equal(created[0].redispatchOf, 't-1');
    assert.equal(created[0].startQueued, true);
    assert.ok(String(created[0].goal).includes('original goal'));
  });

  it('RA-h1: second call on same record returns raced', async () => {
    const store = makeStore([makeRec(1, { goal: 'original goal', title: 'original title' })]);
    const log = (() => {}) as any;
    await redispatchLaneRecord(store, log, '0_0', (store as any).map.get('t-1')!, {
      cause: 'cause',
      titlePrefix: 're-dispatch: ',
    });
    const result2 = await redispatchLaneRecord(store, log, '0_0', (store as any).map.get('t-1')!, {
      cause: 'cause',
      titlePrefix: 're-dispatch: ',
    });
    assert.equal(result2.ok, false);
    assert.equal(result2.reason, 'raced');
  });

  it('RB4 no-session re-dispatch: boot after run start prefixes ONE reboot head line; boot before leaves the goal plain', async () => {
    const log = (() => {}) as any;
    const opts = (bootTimeMs: number) => ({
      cause: 'no worker process and no executor',
      titlePrefix: 're-dispatch: ' as const,
      bootTimeMs,
    });

    // Boot AFTER the run started: the head line leads, the note + guard ride it.
    const storeAfter = makeStore([makeRec(1, { goal: 'restart the machine now', createdAt: '2026-11-29T03:30:00Z' })]);
    const resAfter = await redispatchLaneRecord(storeAfter, log, '0_0', (storeAfter as any).map.get('t-1')!, opts(Date.parse('2026-11-29T03:43:00Z')));
    assert.equal(resAfter.ok, true);
    const goalAfter = String((storeAfter as any).created[0].goal);
    assert.ok(goalAfter.startsWith('The app server restarted while this run was in flight'), 'the head line leads the goal');
    assert.ok(goalAfter.includes('ALREADY HAPPENED'), 'the reboot note is on the no-session path too');
    assert.ok(goalAfter.includes('restart the machine now'), 'the original goal survives');
    const headAfter = goalAfter.slice(0, goalAfter.indexOf('\n'));
    assert.ok(headAfter.includes('ALREADY HAPPENED'), 'the note rides the ONE head line');
    assert.ok(headAfter.includes(ONE_SHOT_GUARD), 'the guard rides the ONE head line');

    // Boot BEFORE the run started: goal is exactly today's plain form.
    const storeBefore = makeStore([makeRec(1, { goal: 'restart the machine now', createdAt: '2026-11-29T03:30:00Z' })]);
    const resBefore = await redispatchLaneRecord(storeBefore, log, '0_0', (storeBefore as any).map.get('t-1')!, opts(Date.parse('2026-11-29T03:00:00Z')));
    assert.equal(resBefore.ok, true);
    const goalBefore = String((storeBefore as any).created[0].goal);
    assert.equal(goalBefore, 'restart the machine now', 'no head, no note when the boot predates the run');
  });
});

describe('isAdoptionWatched', () => {
  it('RA-w1: watched record returns true, unknown returns false', async () => {
    const store = fakeStore([makeRec(1, { session: { session_id: 's', worker: 'claude', started_at: 'x' } })]);
    let alive = true;
    const deps = depsWith(store, aliveSelf(), { pollIntervalMs: 10, pidAlive: () => alive });
    await scanRunningPwaThreads(deps);
    assert.equal(isAdoptionWatched('0_0', 't-1'), true);
    assert.equal(isAdoptionWatched('0_0', 't-999'), false);
  });
});

describe('restart adoption scan — arm (d) all-terminal close', () => {
  it('RA-d1: all-terminal running record + taskStates → cancelled with exact restart-closed lastError, closed === 1, no queued record', async () => {
    const store = fakeStore([
      makeRec(1, {
        session: { session_id: 'sess-abc', worker: 'claude', started_at: '2026-10-18T10:00:00Z' },
        voiceTaskIds: ['vi-aaaaaaaaaaaa', 'vi-bbbbbbbbbbbb'],
        conversationId: 'vi-aaaaaaaaaaaa',
        runState: { runSeq: 1, phase: 'worker-started', since: '2026-10-18T10:00:00Z', dispatchId: 'dispatch-123' },
      }),
    ]);
    const taskStates = async (ids: readonly string[]) => {
      const m = new Map<string, { state: string }>();
      for (const id of ids) m.set(id, { state: 'done' });
      return m;
    };
    const liveWorkerPid = async (_r: string, _d: string | undefined) => 17552;
    const stopWorker = async (_r: string, _d: string | undefined) => 17552;
    const outcome = await scanRunningPwaThreads(depsWith(store, deadDispatch(), { taskStates, liveWorkerPid, stopWorker }));
    assert.deepEqual(
      { scanned: outcome.scanned, closed: outcome.closed, resumed: outcome.resumed, dropped: outcome.dropped },
      { scanned: 1, closed: 1, resumed: 0, dropped: 0 }
    );
    const rec = (store as any).map.get('t-1');
    assert.equal(rec.status, 'cancelled');
    assert.equal(rec.lastError, 'restart-closed: every task in this record had already finished');
    assert.equal((store as any).created.length, 0);
  });

  it('RA-d2: one id terminal, one routed → arm (b)/(c) as today (resume if session)', async () => {
    const store = fakeStore([
      makeRec(1, {
        session: { session_id: 'sess-abc', worker: 'claude', started_at: '2026-10-18T10:00:00Z' },
        voiceTaskIds: ['vi-aaaaaaaaaaaa', 'vi-bbbbbbbbbbbb'],
        conversationId: 'vi-aaaaaaaaaaaa',
      }),
    ]);
    const taskStates = async (ids: readonly string[]) => {
      const m = new Map<string, { state: string }>();
      m.set('vi-aaaaaaaaaaaa', { state: 'done' });
      m.set('vi-bbbbbbbbbbbb', { state: 'routed' }); // not terminal
      return m;
    };
    const outcome = await scanRunningPwaThreads(depsWith(store, deadDispatch(), { taskStates }));
    // Should fall through to arm (b) since not all terminal
    assert.equal(outcome.resumed, 1);
    assert.equal(outcome.closed, 0);
  });

  it('RA-d3: taskStates absent → today behavior (pin)', async () => {
    const store = fakeStore([
      makeRec(1, {
        session: { session_id: 'sess-abc', worker: 'claude', started_at: '2026-10-18T10:00:00Z' },
        voiceTaskIds: ['vi-aaaaaaaaaaaa'],
        conversationId: 'vi-aaaaaaaaaaaa',
      }),
    ]);
    const outcome = await scanRunningPwaThreads(depsWith(store, deadDispatch()));
    assert.equal(outcome.resumed, 1);
    assert.equal(outcome.closed, 0);
  });
});

describe('restart adoption scan — arm (a) with liveWorkerPid evidence', () => {
  it('RA-e1: dead observation + liveWorkerPid returns number → watched (arm a), not resumed', async () => {
    const store = fakeStore([
      makeRec(1, {
        session: { session_id: 'sess-abc', worker: 'claude', started_at: '2026-10-18T10:00:00Z' },
        voiceTaskIds: ['vi-aaaaaaaaaaaa'],
        conversationId: 'vi-aaaaaaaaaaaa',
        runState: { runSeq: 1, phase: 'worker-started', since: '2026-10-18T10:00:00Z', dispatchId: 'dispatch-123' },
      }),
    ]);
    const liveWorkerPid = async (_r: string, _d: string | undefined) => 4242;
    const outcome = await scanRunningPwaThreads(depsWith(store, nothingLive(), { liveWorkerPid }));
    assert.deepEqual(
      { scanned: outcome.scanned, watched: outcome.watched, resumed: outcome.resumed, dropped: outcome.dropped },
      { scanned: 1, watched: 1, resumed: 0, dropped: 0 }
    );
    const rec = (store as any).map.get('t-1');
    assert.equal(rec.status, 'running');
  });

  it('RA-e2: a run kept alive by WORKER evidence stays watched while that worker lives, and is re-decided only after it exits', async () => {
    // The observation pid is the supervising server's (dead after a restart),
    // so the watcher must poll the worker pid the evidence found. Polling the
    // observation pid re-decided the live run on the first tick and enqueued
    // a resume record beside the still-running worker.
    resetRestartAdoptionWatcherForTests();
    const store = fakeStore([
      makeRec(1, {
        session: { session_id: 'sess-abc', worker: 'claude', started_at: '2026-10-18T10:00:00Z' },
        voiceTaskIds: ['vi-aaaaaaaaaaaa'],
        conversationId: 'vi-aaaaaaaaaaaa',
        runState: { runSeq: 1, phase: 'worker-started', since: '2026-10-18T10:00:00Z', dispatchId: 'dispatch-123' },
      }),
    ]);
    let workerAlive = true;
    const liveWorkerPid = async (_r: string, _d: string | undefined) => 4242;
    const deps = depsWith(store, nothingLive(), {
      liveWorkerPid,
      pollIntervalMs: 10,
      pidAlive: (p) => p === 4242 && workerAlive,
    });
    const outcome = await scanRunningPwaThreads(deps);
    assert.equal(outcome.watched, 1);
    await new Promise((r) => setTimeout(r, 80));
    assert.equal((store as any).map.get('t-1').status, 'running', 'the live worker keeps its record');
    assert.equal((store as any).created.length, 0, 'no resume record beside a live worker');
    assert.equal(isAdoptionWatched('0_0', 't-1'), true, 'still watched');
    workerAlive = false;
    await new Promise((r) => setTimeout(r, 80));
    assert.equal((store as any).map.get('t-1').status, 'cancelled', 'the exited run is re-decided');
    assert.equal((store as any).created.length, 1, 'one resume record after the worker exited');
    resetRestartAdoptionWatcherForTests();
  });
});

describe('dropRunningPwaThreads (the blanket drop restart adoption falls back to)', () => {
  it('MG6: every running record is cancelled and the warn line names its pwa resource', async () => {
    const realStore = await import('../../../../pa/dist/src/lib/lane-engine/thread-store.js');
    const dir = mkdtempSync(join(tmpdir(), 'voice-inbox-drop-'));
    const lines: string[] = [];
    realStore.configureThreadStore({
      channel: 'pwa',
      rootDir: () => join(dir, 'lane-threads'),
      maxGoalChars: 1_000_000,
      maxVoiceTaskIds: 200,
      emitTopicEvents: false,
    });
    try {
      const created = await realStore.createThread('0_5', { title: 'Lane turn rq-run', goal: 'run', workdir: join(dir, 'topic-brains', '0_5') });
      assert.ok(created.ok);
      const total = await dropRunningPwaThreads({ store: realStore, log: (level, msg) => { lines.push(`${level}:${msg}`); } });
      assert.equal(total, 1);
      const rec = await realStore.getThread('0_5', created.ok ? created.thread.id : 't-1');
      assert.equal(rec?.status, 'cancelled');
      assert.equal(rec?.lastError, `restart-dropped: ${RESTART_DROP_REASON}`);
      assert.ok(lines.some((l) => l.startsWith('warn:') && l.includes('pwa-0_5-th1')), `expected a warn naming pwa-0_5-th1, got ${lines.join(' | ')}`);
    } finally {
      realStore._resetThreadStoreConfigForTest();
      realStore._clearThreadsForTest();
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
