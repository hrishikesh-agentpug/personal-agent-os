// WP-1 (PWA continuation + batch semantics spec §2.3) — unit tests for the
// pa-core conversation continuation decider (port of the Telegram bot's
// conversation-continuation.ts; TWIN-GONE since AI-425, 2026-10-10 — the
// bot's adapter consumes this module through pa/dist, so these pins govern
// BOTH channels same-build).
// The pure table is PAUSEd one case per arm; the ledger fixture is a temp
// PA_HOME sqlite; the store and session home are temp dirs. Synthetic ids
// only; no live ledger, store or CLI session is touched.
import './test-env-guard.js';
import { describe, it, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { sqliteExec, sqliteRun } from '../src/lib/db.js';
import {
  decideLaneContinuation,
  pickLaneIncumbent,
  nextVoiceTaskIds,
  readLaneConversation,
  continueLaneConversation,
  laneIncumbentSessionPath,
  _setLaneLedgerReaderForTest,
  _setLaneUpdateThreadForTest,
  type LaneContinuationFacts,
  type LaneConversationFacts,
} from '../src/lib/lane-engine/conversation-continuation.js';
import {
  configureThreadStore,
  createThread,
  getThread,
  listThreads,
  updateThread,
  takePendingInput,
  queueThreadInput,
  threadStoreConfig,
  _clearThreadsForTest,
  _resetThreadStoreConfigForTest,
  _setStoreDirForTest,
  type ThreadRecord,
} from '../src/lib/lane-engine/thread-store.js';
import { cwdToClaudeProjectDir, resumeArgsForWorker, _setSessionHomeDirForTest } from '../src/lib/lane-engine/session-resume.js';
import { inFlightThreadExecutions } from '../src/lib/lane-engine/executor.js';
import { flushLog } from '../src/lib/log.js';

const vi = (i: number): string => `vi-${String(i).padStart(12, '0')}`;
const VI_A = vi(1); // the conversation's first task (also its conversation id, like the bot fixture)
const VI_B = vi(2); // the follow-up
const KEY = '0_5';
const WORKDIR = join(tmpdir(), 'lane-cont-wd');
const SESSION_OK: ThreadRecord['session'] = {
  session_id: 'sess-cont-1',
  worker: 'claude',
  started_at: new Date().toISOString(),
};

/** A complete ThreadRecord fixture with minimal overrides. */
function rec(n: number, over: Partial<ThreadRecord> = {}): ThreadRecord {
  return {
    id: `t-${n}`,
    n,
    title: 'turn',
    goal: 'the original ask',
    status: 'done',
    createdAt: new Date().toISOString(),
    updatedAt: new Date().toISOString(),
    workdir: WORKDIR,
    runSeq: 1,
    attempts: 0,
    pendingInput: [],
    voiceTaskIds: [VI_A],
    session: { ...SESSION_OK! },
    ...over,
  };
}

function facts(over: Partial<LaneContinuationFacts> = {}): LaneContinuationFacts {
  return {
    threads: [rec(2)],
    voiceTaskIds: [VI_B],
    chainHead: 'claude',
    workdir: WORKDIR,
    conversationId: VI_A,
    siblingTaskIds: [VI_A],
    openTaskIds: new Set([VI_A]),
    sessionUsable: true,
    inFlight: false,
    pendingInputCap: 5,
    ...over,
  };
}

describe('lane continuation pure table (WP-1)', () => {
  beforeEach(() => {
    mkdirSync(WORKDIR, { recursive: true });
  });

  it('wake happy path: done incumbent, valid claude session, chainHead claude -> wake with new-first ids', () => {
    const d = decideLaneContinuation(facts());
    assert.equal(d.kind, 'wake');
    if (d.kind !== 'wake') return;
    assert.equal(d.thread.id, 't-2');
    assert.deepEqual(d.nextVoiceTaskIds, [VI_B, VI_A]);
  });

  it('wake ids: terminal priors are dropped, only still-open priors ride along', () => {
    const done = vi(9);
    const open2 = vi(8);
    const d = decideLaneContinuation(facts({
      threads: [rec(2, { voiceTaskIds: [done, open2] })],
      siblingTaskIds: [done, open2],
      openTaskIds: new Set([open2]),
    }));
    assert.equal(d.kind, 'wake');
    if (d.kind !== 'wake') return;
    assert.deepEqual(d.nextVoiceTaskIds, [VI_B, open2]);
  });

  it('the id cap keeps the HEAD and truncates an OLD id (5 priors + 1 new under cap 5)', () => {
    assert.equal(threadStoreConfig().maxVoiceTaskIds, 5, 'the fixture needs the cap default of 5 to be real');
    const priors = [vi(11), vi(12), vi(13), vi(14), vi(15)];
    const d = decideLaneContinuation(facts({
      threads: [rec(2, { voiceTaskIds: [...priors] })],
      siblingTaskIds: [...priors],
      openTaskIds: new Set(priors),
    }));
    assert.equal(d.kind, 'wake');
    if (d.kind !== 'wake') return;
    assert.equal(d.nextVoiceTaskIds.length, 5);
    assert.equal(d.nextVoiceTaskIds[0], VI_B, 'the new id survives the cap');
    assert.equal(d.nextVoiceTaskIds.includes(vi(15)), false, 'an OLD id is truncated, not the new one');
  });

  it('nextVoiceTaskIds: new first, open priors after, de-duplicated, head-capped', () => {
    const out = nextVoiceTaskIds([VI_B, VI_B], [vi(3), vi(4), vi(5)], new Set([vi(3), vi(5)]), 4);
    assert.deepEqual(out, [VI_B, vi(3), vi(5)]);
    assert.deepEqual(nextVoiceTaskIds([vi(1)], [vi(2), vi(3), vi(4), vi(5)], new Set([vi(2), vi(3), vi(4), vi(5)]), 3), [
      vi(1), vi(2), vi(3),
    ]);
  });

  it('cli-changed: a known head on a foreign CLI spawns (sibling still resumes)', () => {
    assert.equal(decideLaneContinuation(facts({ chainHead: 'agy' })).kind, 'spawn');
    assert.deepEqual(decideLaneContinuation(facts({ chainHead: 'agy' })), { kind: 'spawn', reason: 'cli-changed' });
    // the zclaude sibling of a claude session RESUMES
    assert.equal(decideLaneContinuation(facts({ chainHead: 'zclaude' })).kind, 'wake');
  });

  it('chainHead UNKNOWN (no carry) defers to the dispatch-time gate and wakes', () => {
    assert.equal(decideLaneContinuation(facts({ chainHead: undefined })).kind, 'wake');
  });

  // Capture-at-spawn (operator directive 2026-10-17, extended 2026-10-24):
  // the incumbent-not-done arm SPLITS on the CAPTURED SESSION, not the status.
  // A not-done incumbent carrying a captured CLI session is RESUMABLE — the
  // run was killed mid-work (linger-kill, idle-kill, crash, CANCEL) and the
  // resuming worker continues the half-done state; cancel withdraws that turn,
  // not the conversation (operator directive 2026-10-24). Only a not-done
  // incumbent WITHOUT a captured session keeps today's fresh spawn.

  it('a not-done incumbent WITHOUT a captured session still spawns as incumbent-not-done', () => {
    for (const status of ['running', 'failed', 'queued'] as const) {
      assert.deepEqual(
        decideLaneContinuation(facts({ threads: [rec(2, { status, session: undefined })] })),
        { kind: 'spawn', reason: 'incumbent-not-done' },
        status,
      );
    }
  });

  it('RSK-c (pin c): a CANCELLED incumbent WITH a captured session WAKES the same record — cancel withdraws the turn, not the conversation (operator directive 2026-10-24)', () => {
    const d = decideLaneContinuation(facts({ threads: [rec(2, { status: 'cancelled' })] }));
    assert.equal(d.kind, 'wake');
    if (d.kind !== 'wake') return;
    assert.equal(d.thread.id, 't-2');
    assert.deepEqual(d.nextVoiceTaskIds, [VI_B, VI_A]);
    // Companion: a cancelled incumbent WITHOUT a captured session still spawns.
    assert.deepEqual(
      decideLaneContinuation(facts({ threads: [rec(2, { status: 'cancelled', session: undefined })] })),
      { kind: 'spawn', reason: 'incumbent-not-done' },
    );
  });

  it('RSK (pin b, decision half): a KILLED incumbent (running/failed/queued-empty) with a captured session RESUMES, not fresh', () => {
    for (const status of ['running', 'failed', 'queued'] as const) {
      const d = decideLaneContinuation(facts({ threads: [rec(2, { status, pendingInput: [] })] }));
      assert.equal(d.kind, 'wake', status);
      if (d.kind !== 'wake') return;
      assert.equal(d.thread.id, 't-2', status);
      assert.deepEqual(d.nextVoiceTaskIds, [VI_B, VI_A], status);
    }
  });

  it('RSK-args (pin b, args half): the resumed session hands its --resume args — they carry the killed run\'s session id', () => {
    const d = decideLaneContinuation(facts({ threads: [rec(2, { status: 'failed' })] }));
    assert.equal(d.kind, 'wake');
    if (d.kind !== 'wake') return;
    assert.deepEqual(resumeArgsForWorker(d.thread.session!, 'claude'), ['--resume', SESSION_OK!.session_id]);
    assert.deepEqual(resumeArgsForWorker(d.thread.session!, 'zclaude'), ['--resume', SESSION_OK!.session_id], 'the RESUME_COMPATIBLE sibling resumes the same id');
  });

  it('RSK-cli: a known foreign-CLI head on a killed incumbent still spawns (cli-changed outranks the resume arm)', () => {
    assert.deepEqual(
      decideLaneContinuation(facts({ threads: [rec(2, { status: 'failed' })], chainHead: 'agy' })),
      { kind: 'spawn', reason: 'cli-changed' },
    );
  });

  it('RSK-unusable: a killed incumbent whose session is expired/gone spawns (session-unusable)', () => {
    assert.deepEqual(
      decideLaneContinuation(facts({ threads: [rec(2, { status: 'failed' })], sessionUsable: false })),
      { kind: 'spawn', reason: 'session-unusable' },
    );
  });

  it('a queued incumbent already holding pendingInput appends (the serial-fold text-loss guard)', () => {
    const d = decideLaneContinuation(facts({ threads: [rec(2, { status: 'queued', pendingInput: ['earlier text'] })] }));
    assert.equal(d.kind, 'append');
    if (d.kind !== 'append') return;
    assert.equal(d.thread.id, 't-2');
  });

  it('append wins over the in-flight fence (appending only queues input, it never re-fires the executor)', () => {
    const d = decideLaneContinuation(facts({
      threads: [rec(2, { status: 'queued', pendingInput: ['earlier text'] })],
      inFlight: true,
    }));
    assert.equal(d.kind, 'append');
  });

  it('pendingInput at cap spawns as pending-input-full (the documented bounded residual)', () => {
    const full = ['a', 'b', 'c', 'd', 'e'];
    assert.deepEqual(
      decideLaneContinuation(facts({ threads: [rec(2, { status: 'queued', pendingInput: full })] })),
      { kind: 'spawn', reason: 'pending-input-full' },
    );
  });

  it('inFlight: true spawns as incumbent-in-flight (the executor fence, not an age gate)', () => {
    assert.deepEqual(decideLaneContinuation(facts({ inFlight: true })), { kind: 'spawn', reason: 'incumbent-in-flight' });
  });

  it('a worker- or model-pinned incumbent spawns as incumbent-pinned (defensive; pwa records never pin today)', () => {
    assert.deepEqual(decideLaneContinuation(facts({ threads: [rec(2, { worker: 'claude' })] })), { kind: 'spawn', reason: 'incumbent-pinned' });
    assert.deepEqual(decideLaneContinuation(facts({ threads: [rec(2, { model: 'm-x' })] })), { kind: 'spawn', reason: 'incumbent-pinned' });
  });

  it('a dependent incumbent spawns as incumbent-dependent (the cascadeUnsatisfiable wake-cancel guard)', () => {
    assert.deepEqual(decideLaneContinuation(facts({ threads: [rec(2, { dependsOn: ['t-1'] })] })), { kind: 'spawn', reason: 'incumbent-dependent' });
  });

  it('a redelivery (the incumbent already carries one of the new ids) WAKES once the incumbent is the current-id carrier (WP2 2026-11-24: viaCurrentId bypasses the redelivery arm — a fallback pick exists only when no record carries a current id, so the old spawn pin described the pre-carry flag design)', () => {
    const d = decideLaneContinuation(facts({ threads: [rec(2, { voiceTaskIds: [VI_A, VI_B] })] }));
    assert.equal(d.kind, 'wake');
    if (d.kind !== 'wake') return;
    assert.equal(d.thread.id, 't-2');
    assert.deepEqual(d.nextVoiceTaskIds, [VI_B, VI_A]);
  });

  it('a workdir mismatch spawns (Claude transcripts are cwd-keyed)', () => {
    assert.deepEqual(
      decideLaneContinuation(facts({ threads: [rec(2, { workdir: join(WORKDIR, 'other') })] })),
      { kind: 'spawn', reason: 'workdir-mismatch' },
    );
  });

  it('an absent or unusable session spawns as session-unusable', () => {
    assert.deepEqual(
      decideLaneContinuation(facts({ threads: [rec(2, { session: undefined })] })),
      { kind: 'spawn', reason: 'session-unusable' },
    );
    assert.deepEqual(decideLaneContinuation(facts({ sessionUsable: false })), { kind: 'spawn', reason: 'session-unusable' });
  });

  it('no voice ids -> no-voice-ids; no conversation -> ledger-unreadable; no sibling record -> no-incumbent-in-lane', () => {
    assert.deepEqual(decideLaneContinuation(facts({ voiceTaskIds: undefined })), { kind: 'spawn', reason: 'no-voice-ids' });
    assert.deepEqual(decideLaneContinuation(facts({ voiceTaskIds: [] })), { kind: 'spawn', reason: 'no-voice-ids' });
    assert.deepEqual(decideLaneContinuation(facts({ conversationId: undefined })), { kind: 'spawn', reason: 'ledger-unreadable' });
    assert.deepEqual(decideLaneContinuation(facts({ threads: [] })), { kind: 'spawn', reason: 'no-incumbent-in-lane' });
  });

  it('pickLaneIncumbent finds the NEWEST record carrying a sibling id, running ones included', () => {
    const t2 = rec(2, { voiceTaskIds: [VI_A] });
    const t5 = rec(5, { voiceTaskIds: [VI_A], status: 'running' });
    assert.equal(pickLaneIncumbent([t2, t5], [VI_A])?.n, 5);
    assert.equal(pickLaneIncumbent([t2], []), undefined);
    assert.equal(pickLaneIncumbent([rec(3, { voiceTaskIds: [vi(99)] })], [VI_A]), undefined);
  });

  // --- WP-C (routing-brain-owns-dispatch §0.5, 2026-10-19): the brain's ---
  // --- resume answer, applied AT the wake return only.                 ---

  it('BF1: a brain-fresh answer on a would-be wake spawns brain-fresh', () => {
    assert.deepEqual(decideLaneContinuation(facts({ brainResume: 'fresh' })), { kind: 'spawn', reason: 'brain-fresh' });
  });

  it('BF2 (guards first): a CANCELLED incumbent with a captured session would wake, but a fresh answer stops it — spawns brain-fresh', () => {
    assert.deepEqual(
      decideLaneContinuation(facts({ threads: [rec(2, { status: 'cancelled' })], brainResume: 'fresh' })),
      { kind: 'spawn', reason: 'brain-fresh' },
      'the brain answer is applied last and redirects the would-be wake',
    );
  });

  it('BF3 (guards first): a live fence still spawns incumbent-in-flight even with a fresh answer', () => {
    assert.deepEqual(
      decideLaneContinuation(facts({ inFlight: true, brainResume: 'fresh' })),
      { kind: 'spawn', reason: 'incumbent-in-flight' },
    );
  });

  it('BF4 (guards first): a workdir mismatch still spawns workdir-mismatch even with a fresh answer', () => {
    assert.deepEqual(
      decideLaneContinuation(facts({ threads: [rec(2, { workdir: join(WORKDIR, 'other') })], brainResume: 'fresh' })),
      { kind: 'spawn', reason: 'workdir-mismatch' },
    );
  });

  it('BF5: a resume answer wakes byte-identically to no answer (the choice only labels, never changes the wake)', () => {
    // ONE fixture shared by both calls: two separate facts() invocations
    // stamp createdAt/updatedAt independently, and a millisecond tick
    // boundary between them fails the byte-identity assert (CI ubuntu
    // 2026-11-01: '...578Z' !== '...579Z'). Byte-identity must compare the
    // SAME record with only the brain answer differing.
    const base = facts();
    const withResume = decideLaneContinuation({ ...base, brainResume: 'resume' });
    const without = decideLaneContinuation(base);
    assert.deepEqual(withResume, without);
    assert.equal(withResume.kind, 'wake');
  });

  it('BF6: an ABSENT answer is byte-identical to the pre-WP-C table (no behavior change when resume is absent)', () => {
    const d = facts();
    assert.deepEqual(decideLaneContinuation(d), decideLaneContinuation({ ...d, brainResume: undefined } as LaneContinuationFacts));
    assert.equal(decideLaneContinuation(d).kind, 'wake');
  });
});

describe('lane continuation ledger read (WP-1)', () => {
  let home: string;

  function writeLedger(tasks: { task_id: string; conversation_id: string; state: string }[]): void {
    const dir = join(home, 'voice-inbox');
    mkdirSync(dir, { recursive: true });
    const p = join(dir, 'ledger.sqlite');
    sqliteExec(p, "CREATE TABLE IF NOT EXISTS tasks (task_id TEXT PRIMARY KEY, conversation_id TEXT NOT NULL DEFAULT '', state TEXT NOT NULL DEFAULT 'routed')");
    for (const t of tasks) {
      sqliteRun(p, 'INSERT OR REPLACE INTO tasks (task_id, conversation_id, state) VALUES (?, ?, ?)', [t.task_id, t.conversation_id, t.state]);
    }
  }

  beforeEach(() => {
    home = mkdtempSync(join(tmpdir(), 'lane-cont-ledger-'));
    process.env.PA_HOME = home;
  });

  afterEach(() => {
    _setLaneLedgerReaderForTest(undefined);
    delete process.env.PA_HOME;
    rmSync(home, { recursive: true, force: true });
  });

  it('reads one conversation: its task ids and the non-terminal set', () => {
    writeLedger([
      { task_id: VI_A, conversation_id: VI_A, state: 'done' },
      { task_id: VI_B, conversation_id: VI_A, state: 'routed' },
    ]);
    assert.deepEqual(readLaneConversation([VI_B]), {
      conversationId: VI_A,
      taskIds: [VI_A, VI_B],
      openTaskIds: new Set([VI_B]),
    } satisfies LaneConversationFacts);
  });

  it('two different conversations across the turn\'s ids -> undefined (P1-3)', () => {
    const viC = vi(3);
    const viD = vi(4);
    writeLedger([
      { task_id: VI_B, conversation_id: VI_A, state: 'routed' },
      { task_id: viD, conversation_id: viC, state: 'routed' },
    ]);
    assert.equal(readLaneConversation([VI_B, viD]), undefined);
  });

  it('an unknown id -> undefined', () => {
    writeLedger([{ task_id: VI_A, conversation_id: VI_A, state: 'done' }]);
    assert.equal(readLaneConversation([vi(77)]), undefined);
  });

  it('one known id plus one UNKNOWN id -> undefined (the ledger cannot vouch for the whole turn)', () => {
    writeLedger([{ task_id: VI_B, conversation_id: VI_A, state: 'routed' }]);
    assert.equal(readLaneConversation([VI_B, vi(77)]), undefined);
  });

  it('a malformed id (not vi-<12 hex>) -> undefined before any query', () => {
    writeLedger([{ task_id: VI_B, conversation_id: VI_A, state: 'routed' }]);
    assert.equal(readLaneConversation([VI_B, "vi-0'; DROP TABLE tasks;--"]), undefined);
    assert.equal(readLaneConversation([]), undefined);
  });

  it('a ledger error (missing file) -> undefined, fail-open to spawn', () => {
    assert.equal(readLaneConversation([VI_B]), undefined);
  });

  it('the test seam replaces the reader, and `undefined` restores the real one', () => {
    let calls = 0;
    _setLaneLedgerReaderForTest((ids) => {
      calls += 1;
      return { conversationId: VI_A, taskIds: [...ids], openTaskIds: new Set(ids) };
    });
    const got = readLaneConversation([VI_B]);
    assert.equal(calls, 1, 'the injected reader is consulted');
    assert.deepEqual(got, { conversationId: VI_A, taskIds: [VI_B], openTaskIds: new Set([VI_B]) });
    _setLaneLedgerReaderForTest(undefined);
    assert.equal(readLaneConversation([VI_B]), undefined, 'the real reader is back (no ledger here -> undefined)');
  });
});

describe('lane continuation orchestration (WP-1, continueLaneConversation)', () => {
  let home: string;
  let storeDir: string;
  let sessionHome: string;

  const readerFacts = (openPriors: readonly string[] = [VI_A]): LaneConversationFacts => ({
    conversationId: VI_A,
    taskIds: [VI_A, VI_B],
    openTaskIds: new Set(openPriors),
  });

  /** Seed a `done` incumbent t-1 carrying VI_A with a valid claude session. */
  async function seedIncumbent(over: Partial<ThreadRecord> = {}): Promise<ThreadRecord> {
    const created = await createThread(KEY, {
      title: 'first turn',
      goal: 'the original ask',
      workdir: WORKDIR,
      voiceTaskIds: [VI_A],
      conversationId: VI_A,
    });
    if (!created.ok) throw new Error(`seed createThread failed: ${created.reason}`);
    await updateThread(KEY, created.thread.id, {
      status: 'done',
      attempts: 3,
      session: { ...SESSION_OK! },
      lastResult: 'the August invoice was missed because...',
      ...over,
    } as Partial<ThreadRecord>);
    const got = await getThread(KEY, created.thread.id);
    assert.ok(got, 'the seeded record must read back');
    return got;
  }

  beforeEach(() => {
    home = mkdtempSync(join(tmpdir(), 'lane-cont-orch-home-'));
    storeDir = mkdtempSync(join(tmpdir(), 'lane-cont-orch-store-'));
    sessionHome = mkdtempSync(join(tmpdir(), 'lane-cont-orch-sess-'));
    process.env.PA_HOME = home;
    _setStoreDirForTest(storeDir);
    _clearThreadsForTest();
    configureThreadStore({
      channel: 'pwa',
      rootDir: () => storeDir,
      maxGoalChars: 1_000_000,
      maxVoiceTaskIds: 5,
      emitTopicEvents: false,
    });
    _setSessionHomeDirForTest(sessionHome);
    const projDir = join(sessionHome, '.claude', 'projects', cwdToClaudeProjectDir(WORKDIR));
    mkdirSync(projDir, { recursive: true });
    writeFileSync(join(projDir, `${SESSION_OK!.session_id}.jsonl`), '{}\n', 'utf8');
  });

  afterEach(async () => {
    // The continuation's info/warn lines are written to <PA_HOME>/app.log.jsonl
    // asynchronously; flush them before the home goes (an unflushed write
    // recreated the file mid-rm: ENOTEMPTY, a parallel-load flake).
    await flushLog();
    _setLaneLedgerReaderForTest(undefined);
    _setLaneUpdateThreadForTest(undefined);
    _setSessionHomeDirForTest(undefined);
    _setStoreDirForTest(undefined);
    _resetThreadStoreConfigForTest();
    _clearThreadsForTest();
    delete process.env.PA_HOME;
    for (const dir of [home, storeDir, sessionHome]) rmSync(dir, { recursive: true, force: true });
  });

  it('wake: patches first (attempts reset, new-first ids, carry), then queues input, then parks queued', async () => {
    const incumbent = await seedIncumbent();
    _setLaneLedgerReaderForTest(() => readerFacts());
    const got = await continueLaneConversation({
      key: KEY,
      taskIds: [VI_B],
      text: 'Also what is 44 ABC?',
      chainHead: 'claude',
      workdir: WORKDIR,
      qId: 'q-1',
      queuedTs: 'ts-1',
      carry: { v: 1, tier: 'standard', score: 3, chain: ['claude'], hops: [] },
    });
    assert.deepEqual(got, { ok: true, threadId: incumbent.id, mode: 'wake', threadN: incumbent.n });
    const after = await getThread(KEY, incumbent.id);
    assert.ok(after);
    assert.equal(after.status, 'queued', 'the wake parks the record queued');
    assert.deepEqual(after.pendingInput, ['Also what is 44 ABC?']);
    assert.equal(after.attempts, 0, 'the wake resets the attempt ladder');
    assert.deepEqual(after.voiceTaskIds, [VI_B, VI_A]);
    assert.equal(after.pwa?.qId, 'q-1');
    assert.equal(after.pwa?.queuedTs, 'ts-1');
    assert.ok(after.pwa?.decision, 'the carry rides the pwa patch');
    assert.equal((await listThreads(KEY)).length, 1, 'no second record was minted');
  });

  it('wake: a FAILED incumbent with a spent park counter wakes to a FRESH availability episode (2026-11-29 park-reset: unavailableParks resets with attempts, or the first miss gives up instantly)', async () => {
    // The executor's give-up arm (executor.ts) deliberately KEEPS unavailableParks
    // on a resourceUnavailable failure — a record that exhausted the wall-park
    // valve carries e.g. 6 (>= THREAD_PARK_VALVE). The operator's new turn must
    // start a fresh availability episode: both ladders at 0.
    const incumbent = await seedIncumbent({ status: 'failed', lastError: 'unavailable — parked 6 times', attempts: 2, unavailableParks: 6, parkKind: 'cap' });
    _setLaneLedgerReaderForTest(() => readerFacts());
    const got = await continueLaneConversation({
      key: KEY, taskIds: [VI_B], text: 'did it finish?', chainHead: 'claude', workdir: WORKDIR,
    });
    assert.deepEqual(got, { ok: true, threadId: incumbent.id, mode: 'wake', threadN: incumbent.n });
    const after = await getThread(KEY, incumbent.id);
    assert.ok(after);
    assert.equal(after.status, 'queued', 'the wake parks the failed record queued for the executor');
    assert.equal(after.attempts, 0, 'the wake resets the attempt ladder');
    assert.equal(after.unavailableParks, 0, 'the wake resets the park counter — the new turn starts a fresh availability episode');
    assert.equal(after.parkKind, undefined, 'the wake clears the park label with the park counter (a stale label would mislabel a later park)');
    assert.equal((await listThreads(KEY)).length, 1, 'no second record was minted');
  });

  it('append: a queued incumbent holding pendingInput gets the text queued, and only the ids patched', async () => {
    const incumbent = await seedIncumbent({ status: 'queued', pendingInput: ['earlier text'] });
    _setLaneLedgerReaderForTest(() => readerFacts([VI_A, VI_B]));
    const got = await continueLaneConversation({
      key: KEY, taskIds: [VI_B], text: 'second follow-up', chainHead: 'claude', workdir: WORKDIR,
    });
    assert.deepEqual(got, { ok: true, threadId: incumbent.id, mode: 'append', threadN: incumbent.n });
    const after = await getThread(KEY, incumbent.id);
    assert.ok(after);
    assert.deepEqual(after.pendingInput, ['earlier text', 'second follow-up']);
    assert.equal(after.attempts, 3, 'the append arm does not touch the patch fields');
    assert.deepEqual(after.voiceTaskIds, [VI_B, VI_A], 'the appended id is RECORDED (PWC-WP1R defect A)');
    assert.equal(after.pwa?.decision, undefined);
  });

  it('append refused by the store (over-long text) fails open to today\'s spawn - never reports a continuation that queued nothing', async () => {
    const incumbent = await seedIncumbent({ status: 'queued', pendingInput: ['earlier text'] });
    _setLaneLedgerReaderForTest(() => readerFacts());
    assert.equal(
      await continueLaneConversation({ key: KEY, taskIds: [VI_B], text: 'x'.repeat(4001), chainHead: 'claude', workdir: WORKDIR }),
      undefined,
    );
    assert.deepEqual((await getThread(KEY, incumbent.id))?.pendingInput, ['earlier text']);
  });

  it('a record carrying only this turn\'s id IS the incumbent (WP2 2026-11-24: the current-id carrier wins — the pre-WP2 invisibility was the answer-resume defect; the queued holder takes the redelivered line as pending input)', async () => {
    const own = await createThread(KEY, { title: 'own', goal: 'g', workdir: WORKDIR, voiceTaskIds: [VI_B], conversationId: VI_A });
    if (!own.ok) throw new Error('seed failed');
    await updateThread(KEY, own.thread.id, { status: 'queued', pendingInput: ['x'], session: { ...SESSION_OK! } } as Partial<ThreadRecord>);
    _setLaneLedgerReaderForTest(() => readerFacts());
    const got = await continueLaneConversation({ key: KEY, taskIds: [VI_B], text: 'redelivered', chainHead: 'claude', workdir: WORKDIR });
    assert.deepEqual(got, { ok: true, threadId: own.thread.id, mode: 'append', threadN: own.thread.n });
    assert.deepEqual((await getThread(KEY, own.thread.id))?.pendingInput, ['x', 'redelivered'], 'the redelivered line queues on the record that already carries the turn');
  });

  it('wake with an over-long text: the input is refused, the patch is REVERTED, and the caller spawns today', async () => {
    const incumbent = await seedIncumbent({ unavailableParks: 6, parkKind: 'cap' });
    _setLaneLedgerReaderForTest(() => readerFacts());
    const got = await continueLaneConversation({
      key: KEY, taskIds: [VI_B], text: 'x'.repeat(4001), chainHead: 'claude', workdir: WORKDIR,
      carry: { v: 1, tier: 'standard', score: 3, chain: ['claude'], hops: [] },
    });
    assert.equal(got, undefined, 'a refused input fails open to today\'s spawn');
    const after = await getThread(KEY, incumbent.id);
    assert.ok(after);
    assert.equal(after.status, 'done', 'the park never happened');
    assert.deepEqual(after.pendingInput, []);
    assert.equal(after.attempts, 3, 'the attempts reset was rolled back');
    assert.equal(after.unavailableParks, 6, 'the park counter was rolled back verbatim');
    assert.equal(after.parkKind, 'cap', 'the park label was rolled back with the park counter');
    assert.deepEqual(after.voiceTaskIds, [VI_A], 'the id patch was rolled back');
    assert.equal(after.pwa?.decision, undefined, 'the carry patch was rolled back');
  });

  it('V8 (engine half): a second follow-up racing a wake APPENDS - one record, both texts, the first turn\'s carry and ids untouched', async () => {
    const VI_C = vi(3);
    const incumbent = await seedIncumbent();
    // First enqueue: the conversation (A, B) wakes the done incumbent.
    _setLaneLedgerReaderForTest(() => readerFacts());
    const first = await continueLaneConversation({
      key: KEY, taskIds: [VI_B], text: 'first follow-up', chainHead: 'claude', workdir: WORKDIR,
      carry: { v: 1, tier: 'standard', score: 3, chain: ['claude'], hops: [] },
    });
    assert.deepEqual(first, { ok: true, threadId: incumbent.id, mode: 'wake', threadN: incumbent.n });
    // Second enqueue arrives mid-wake (record is queued + holds pendingInput): VI_B is now a sibling.
    _setLaneLedgerReaderForTest(() => ({ conversationId: VI_A, taskIds: [VI_A, VI_B, VI_C], openTaskIds: new Set([VI_B, VI_C]) }));
    const second = await continueLaneConversation({
      key: KEY, taskIds: [VI_C], text: 'second follow-up', chainHead: 'zclaude', workdir: WORKDIR,
      carry: { v: 1, tier: 'deep_reasoning', score: 5, chain: ['zclaude'], hops: [] },
    });
    assert.deepEqual(second, { ok: true, threadId: incumbent.id, mode: 'append', threadN: incumbent.n });
    const after = await getThread(KEY, incumbent.id);
    assert.ok(after);
    assert.equal(after.status, 'queued');
    assert.deepEqual(after.pendingInput, ['first follow-up', 'second follow-up'], 'no lost text, arrival order');
    assert.deepEqual(after.voiceTaskIds, [VI_C, VI_B], 'the append records its own id and keeps the open prior; VI_A is terminal to the reader');
    assert.equal((after.pwa?.decision as { tier?: string } | undefined)?.tier, 'standard', 'the append never overwrites the first turn\'s carry');
    assert.equal((await listThreads(KEY)).length, 1, 'still exactly one record');
    assert.deepEqual(await takePendingInput(KEY, incumbent.id), ['first follow-up', 'second follow-up'], 'the executor drains both into one resumed turn');
  });

  it('the in-flight FENCE is wired into the orchestration: a live executor on the incumbent spawns today and leaves the store untouched', async () => {
    const incumbent = await seedIncumbent();
    _setLaneLedgerReaderForTest(() => readerFacts());
    inFlightThreadExecutions.set(`${KEY}/${incumbent.id}`, 1);
    try {
      assert.equal(
        await continueLaneConversation({ key: KEY, taskIds: [VI_B], text: 'hi', chainHead: 'claude', workdir: WORKDIR }),
        undefined,
      );
    } finally {
      inFlightThreadExecutions.delete(`${KEY}/${incumbent.id}`);
    }
    const after = await getThread(KEY, incumbent.id);
    assert.equal(after?.status, 'done');
    assert.deepEqual(after?.pendingInput, []);
    // The same call with the fence clear wakes (the fence, not something else, was the reason).
    const woke = await continueLaneConversation({ key: KEY, taskIds: [VI_B], text: 'hi', chainHead: 'claude', workdir: WORKDIR });
    assert.equal(woke?.mode, 'wake');
  });

  it('the chain head is read from the carry when the caller passes no chainHead: a foreign-CLI carry spawns, an invalid carry defers and wakes', async () => {
    const incumbent = await seedIncumbent();
    _setLaneLedgerReaderForTest(() => readerFacts());
    assert.equal(
      await continueLaneConversation({
        key: KEY, taskIds: [VI_B], text: 'hi', workdir: WORKDIR,
        carry: { v: 1, tier: 'standard', score: 3, chain: ['agy'], hops: [] },
      }),
      undefined,
      'carry chain[0]=agy vs a claude session -> cli-changed',
    );
    assert.equal((await getThread(KEY, incumbent.id))?.status, 'done');
    // An invalid carry (unknown key) is not a validated chain: the head is UNKNOWN, the decision defers to dispatch time.
    const woke = await continueLaneConversation({
      key: KEY, taskIds: [VI_B], text: 'hi', workdir: WORKDIR,
      carry: { v: 1, bogus: true } as Record<string, unknown>,
    });
    assert.equal(woke?.mode, 'wake');
  });

  it('every failure of the continuation itself fails open to today\'s spawn', async () => {
    const incumbent = await seedIncumbent();
    _setLaneLedgerReaderForTest(() => {
      throw new Error('ledger exploded');
    });
    assert.equal(
      await continueLaneConversation({ key: KEY, taskIds: [VI_B], text: 'hi', chainHead: 'claude', workdir: WORKDIR }),
      undefined,
    );
    const after = await getThread(KEY, incumbent.id);
    assert.equal(after?.status, 'done');
    assert.deepEqual(after?.pendingInput, []);
  });

  it('a spawn-reason arm returns undefined and leaves the store untouched', async () => {
    const incumbent = await seedIncumbent();
    _setLaneLedgerReaderForTest(() => ({ ...readerFacts(), openTaskIds: new Set() }));
    // An expired session makes the decider say session-unusable -> spawn.
    await updateThread(KEY, incumbent.id, { session: { ...SESSION_OK!, started_at: new Date(Date.now() - 25 * 60 * 60 * 1000).toISOString() } });
    assert.equal(
      await continueLaneConversation({ key: KEY, taskIds: [VI_B], text: 'hi', chainHead: 'claude', workdir: WORKDIR }),
      undefined,
    );
    const after = await getThread(KEY, incumbent.id);
    assert.equal(after?.status, 'done');
    assert.deepEqual(after?.pendingInput, []);
  });

  it('RSK-e2e (pin b, live half): a follow-up to a KILLED (failed) incumbent wakes the SAME record with its captured session — never a second record', async () => {
    const incumbent = await seedIncumbent({ status: 'failed', lastError: 'killed mid-work', attempts: 2 });
    _setLaneLedgerReaderForTest(() => readerFacts());
    const got = await continueLaneConversation({
      key: KEY, taskIds: [VI_B], text: 'did it finish?', chainHead: 'claude', workdir: WORKDIR,
    });
    assert.deepEqual(got, { ok: true, threadId: incumbent.id, mode: 'wake', threadN: incumbent.n });
    const after = await getThread(KEY, incumbent.id);
    assert.ok(after);
    assert.equal(after.status, 'queued', 'the wake parks the killed record queued for the executor');
    assert.deepEqual(after.pendingInput, ['did it finish?']);
    assert.equal(after.session?.session_id, SESSION_OK!.session_id, 'the killed run\'s captured session survives the wake');
    assert.equal(after.attempts, 0, 'the wake resets the attempt ladder');
    assert.equal((await listThreads(KEY)).length, 1, 'no second record was minted');
  });

  it('RSK-e2e-cancel (pin c, live half): a follow-up to a CANCELLED incumbent WAKES the SAME record with its captured session — never a second record', async () => {
    const incumbent = await seedIncumbent({ status: 'cancelled' });
    _setLaneLedgerReaderForTest(() => readerFacts());
    const got = await continueLaneConversation({
      key: KEY, taskIds: [VI_B], text: 'did it finish?', chainHead: 'claude', workdir: WORKDIR,
    });
    assert.deepEqual(got, { ok: true, threadId: incumbent.id, mode: 'wake', threadN: incumbent.n });
    const after = await getThread(KEY, incumbent.id);
    assert.ok(after);
    assert.equal(after.status, 'queued', 'the wake parks the cancelled record queued for the executor');
    assert.deepEqual(after.pendingInput, ['did it finish?']);
    assert.equal(after.session?.session_id, SESSION_OK!.session_id, 'the cancelled run\'s captured session survives the wake');
    assert.equal(after.attempts, 0, 'the wake resets the attempt ladder');
    assert.equal((await listThreads(KEY)).length, 1, 'no second record was minted');
  });

  // --- PWC-WP1R residuals: the append arm's id record, and the park failure
  // after the input is queued. ---

  /** Substitute the record-write so the given 1-based call indexes throw and
   *  every other call goes to the real store. Records the calls it saw, in
   *  `continueLaneConversation`'s own order (append arm: the id patch; wake arm:
   *  the patch, the park, then any retry). */
  function failWrites(failing: readonly number[]): { calls: number[] } {
    const calls: number[] = [];
    let n = 0;
    _setLaneUpdateThreadForTest(async (key, id, patch) => {
      n += 1;
      calls.push(n);
      if (failing.includes(n)) throw new Error(`injected record-write failure #${n}`);
      await updateThread(key, id, patch);
    });
    return { calls };
  }

  it('R-A: the append arm RECORDS the appended task id (liveThreadCoversTask reads voiceTaskIds, so an unrecorded id replays)', async () => {
    const incumbent = await seedIncumbent({ status: 'queued', pendingInput: ['earlier text'] });
    _setLaneLedgerReaderForTest(() => readerFacts([VI_A, VI_B]));
    const got = await continueLaneConversation({
      key: KEY, taskIds: [VI_B], text: 'second follow-up', chainHead: 'claude', workdir: WORKDIR,
    });
    assert.deepEqual(got, { ok: true, threadId: incumbent.id, mode: 'append', threadN: incumbent.n });
    const after = await getThread(KEY, incumbent.id);
    assert.ok(after);
    assert.deepEqual(after.voiceTaskIds, [VI_B, VI_A], 'nextVoiceTaskIds order: the new id first, the still-open prior behind it');
    assert.equal(after.voiceTaskIds.includes(VI_B), true, 'the appended task is covered, so the fallback sweep will not replay it');
    assert.equal(after.attempts, 3, 'the append arm still touches no other patch field');
  });

  it('R-A2: an append arm whose id patch throws still reports the continuation — the input is already queued, so no fall-through', async () => {
    const incumbent = await seedIncumbent({ status: 'queued', pendingInput: ['earlier text'] });
    _setLaneLedgerReaderForTest(() => readerFacts([VI_A, VI_B]));
    const { calls } = failWrites([1]);
    const got = await continueLaneConversation({
      key: KEY, taskIds: [VI_B], text: 'second follow-up', chainHead: 'claude', workdir: WORKDIR,
    });
    assert.deepEqual(calls, [1], 'the append arm did attempt the id patch');
    assert.deepEqual(got, { ok: true, threadId: incumbent.id, mode: 'append', threadN: incumbent.n }, 'spawning now would duplicate the queued turn');
    const after = await getThread(KEY, incumbent.id);
    assert.deepEqual(after?.pendingInput, ['earlier text', 'second follow-up'], 'the real store holds the appended text');
    assert.deepEqual(after?.voiceTaskIds, [VI_A], 'the failed patch left the ids untouched');
    assert.equal((await listThreads(KEY)).length, 1, 'no second record was minted');
  });

  it('R-B: a park that fails TWICE after the input is queued keeps the record — no revert, no fall-through', async () => {
    const incumbent = await seedIncumbent();
    _setLaneLedgerReaderForTest(() => readerFacts());
    const { calls } = failWrites([2, 3]);
    const got = await continueLaneConversation({
      key: KEY, taskIds: [VI_B], text: 'follow-up', chainHead: 'claude', workdir: WORKDIR,
    });
    assert.deepEqual(got, { ok: true, threadId: incumbent.id, mode: 'wake', threadN: incumbent.n }, 'the input is on the record; a new record would answer it twice');
    assert.deepEqual(calls, [1, 2, 3], 'the park ran, then retried exactly once');
    const after = await getThread(KEY, incumbent.id);
    assert.deepEqual(after?.voiceTaskIds, [VI_B, VI_A], 'the id patch is NOT reverted');
    assert.equal(after?.attempts, 0);
    assert.deepEqual(after?.pendingInput, ['follow-up'], 'the queued input stays queued for the fallback / next append to drain');
    assert.equal((await listThreads(KEY)).length, 1, 'the caller minted nothing');
  });

  it('R-B2: a park that fails ONCE is retried and lands — the record ends queued', async () => {
    const incumbent = await seedIncumbent();
    _setLaneLedgerReaderForTest(() => readerFacts());
    const { calls } = failWrites([2]);
    const got = await continueLaneConversation({
      key: KEY, taskIds: [VI_B], text: 'follow-up', chainHead: 'claude', workdir: WORKDIR,
    });
    assert.deepEqual(got, { ok: true, threadId: incumbent.id, mode: 'wake', threadN: incumbent.n });
    assert.deepEqual(calls, [1, 2, 3], 'the park was retried once');
    const after = await getThread(KEY, incumbent.id);
    assert.equal(after?.status, 'queued');
    assert.deepEqual(after?.pendingInput, ['follow-up']);
    assert.deepEqual(after?.voiceTaskIds, [VI_B, VI_A]);
  });

  it('R-B3 (guard): a patch that fails BEFORE the input is queued keeps today\'s revert and undefined', async () => {
    const incumbent = await seedIncumbent();
    _setLaneLedgerReaderForTest(() => readerFacts());
    const { calls } = failWrites([1]);
    const got = await continueLaneConversation({
      key: KEY, taskIds: [VI_B], text: 'follow-up', chainHead: 'claude', workdir: WORKDIR,
    });
    assert.equal(got, undefined, 'nothing was queued, so the caller spawns today');
    assert.deepEqual(calls, [1, 2], 'the failed patch, then the revert');
    const after = await getThread(KEY, incumbent.id);
    assert.equal(after?.status, 'done', 'the park never happened');
    assert.deepEqual(after?.pendingInput, [], 'no input was queued');
    assert.equal(after?.attempts, 3, 'the attempts reset was rolled back');
    assert.deepEqual(after?.voiceTaskIds, [VI_A], 'the id patch was rolled back');
    assert.equal((await listThreads(KEY)).length, 1);
  });

  // --- WP-C (§0.5): the resume answer rides the wake patch and redirects ---
  // --- a would-be wake to a brain-fresh spawn.                          ---

  it('WP-C R1: a resume answer wakes AND stamps pwa.resume on the woken record (alongside the carry patch)', async () => {
    const incumbent = await seedIncumbent();
    _setLaneLedgerReaderForTest(() => readerFacts());
    const got = await continueLaneConversation({
      key: KEY, taskIds: [VI_B], text: 'follow-up', chainHead: 'claude', workdir: WORKDIR,
      resumeAnswer: 'resume',
    });
    assert.deepEqual(got, { ok: true, threadId: incumbent.id, mode: 'wake', threadN: incumbent.n }, "a 'resume' answer is today's wake");
    const after = await getThread(KEY, incumbent.id);
    assert.equal(after?.pwa?.resume, 'resume', 'the wake arm patches pwa.resume');
    assert.equal(after?.status, 'queued');
  });

  it('WP-C R2: no resume answer leaves pwa.resume ABSENT (byte-identical pre-wave wake)', async () => {
    const incumbent = await seedIncumbent();
    _setLaneLedgerReaderForTest(() => readerFacts());
    const got = await continueLaneConversation({
      key: KEY, taskIds: [VI_B], text: 'follow-up', chainHead: 'claude', workdir: WORKDIR,
    });
    assert.deepEqual(got, { ok: true, threadId: incumbent.id, mode: 'wake', threadN: incumbent.n });
    const after = await getThread(KEY, incumbent.id);
    assert.equal(after?.pwa?.resume, undefined, 'absent stamps nothing');
  });

  it('WP-C R3: a fresh answer on a perfectly wakeable incumbent SPAWNS — undefined return, store untouched', async () => {
    const incumbent = await seedIncumbent();
    _setLaneLedgerReaderForTest(() => readerFacts());
    const got = await continueLaneConversation({
      key: KEY, taskIds: [VI_B], text: 'follow-up', chainHead: 'claude', workdir: WORKDIR,
      resumeAnswer: 'fresh',
    });
    assert.equal(got, undefined, 'the caller mints its fresh record exactly as today');
    const after = await getThread(KEY, incumbent.id);
    assert.equal(after?.status, 'done', 'the incumbent was never woken');
    assert.deepEqual(after?.pendingInput, [], 'no input landed on it');
    assert.equal(after?.pwa?.resume, undefined, 'and no resume stamp either');
    assert.equal((await listThreads(KEY)).length, 1, 'this function mints nothing — the caller creates');
  });
});

describe('lane incumbent session path (steer-resume WP-A, laneIncumbentSessionPath)', () => {
  let home: string;
  let storeDir: string;
  let sessionHome: string;

  const readerFacts = (taskIds: readonly string[] = [VI_A, VI_B]): LaneConversationFacts => ({
    conversationId: VI_A,
    taskIds: [...taskIds],
    openTaskIds: new Set(taskIds),
  });

  /** Seed a `done` incumbent t-1 carrying VI_A, optionally with the claude session. */
  async function seedIncumbent(withSession: boolean): Promise<ThreadRecord> {
    const created = await createThread(KEY, {
      title: 'first turn',
      goal: 'the original ask',
      workdir: WORKDIR,
      voiceTaskIds: [VI_A],
      conversationId: VI_A,
    });
    if (!created.ok) throw new Error(`seed createThread failed: ${created.reason}`);
    await updateThread(KEY, created.thread.id, {
      status: 'done',
      ...(withSession ? { session: { ...SESSION_OK! } } : {}),
    } as Partial<ThreadRecord>);
    const got = await getThread(KEY, created.thread.id);
    assert.ok(got, 'the seeded record must read back');
    return got;
  }

  beforeEach(() => {
    home = mkdtempSync(join(tmpdir(), 'lane-incumbent-home-'));
    storeDir = mkdtempSync(join(tmpdir(), 'lane-incumbent-store-'));
    sessionHome = mkdtempSync(join(tmpdir(), 'lane-incumbent-sess-'));
    process.env.PA_HOME = home;
    _setStoreDirForTest(storeDir);
    _clearThreadsForTest();
    configureThreadStore({
      channel: 'pwa',
      rootDir: () => storeDir,
      maxGoalChars: 1_000_000,
      maxVoiceTaskIds: 5,
      emitTopicEvents: false,
    });
    _setSessionHomeDirForTest(sessionHome);
  });

  afterEach(async () => {
    // The continuation's info/warn lines are written to <PA_HOME>/app.log.jsonl
    // asynchronously; flush them before the home goes (an unflushed write
    // recreated the file mid-rm: ENOTEMPTY, a parallel-load flake).
    await flushLog();
    _setLaneLedgerReaderForTest(undefined);
    _setSessionHomeDirForTest(undefined);
    _setStoreDirForTest(undefined);
    _resetThreadStoreConfigForTest();
    _clearThreadsForTest();
    delete process.env.PA_HOME;
    for (const dir of [home, storeDir, sessionHome]) rmSync(dir, { recursive: true, force: true });
  });

  it('a session-carrying incumbent yields its transcript path (advisory pointer; existence unchecked)', async () => {
    const incumbent = await seedIncumbent(true);
    _setLaneLedgerReaderForTest(() => readerFacts());
    const got = await laneIncumbentSessionPath(KEY, [VI_B]);
    assert.equal(
      got,
      join(sessionHome, '.claude', 'projects', cwdToClaudeProjectDir(WORKDIR), `${SESSION_OK!.session_id}.jsonl`),
      'the incumbent\'s own session/workdir resolve the pointer',
    );
    assert.equal(incumbent.session?.session_id, SESSION_OK!.session_id);
  });

  it('no sibling task ids -> no incumbent -> undefined', async () => {
    await seedIncumbent(true);
    // The turn's own ids are the ONLY ids the ledger knows — siblings empty.
    _setLaneLedgerReaderForTest(() => readerFacts([VI_B]));
    assert.equal(await laneIncumbentSessionPath(KEY, [VI_B]), undefined);
  });

  it('a sessionless incumbent -> undefined', async () => {
    await seedIncumbent(false);
    _setLaneLedgerReaderForTest(() => readerFacts());
    assert.equal(await laneIncumbentSessionPath(KEY, [VI_B]), undefined);
  });

  it('a ledger that cannot vouch for the turn (reader undefined) -> undefined, and the store is never opened for a spawn', async () => {
    await seedIncumbent(true);
    _setLaneLedgerReaderForTest(() => undefined);
    assert.equal(await laneIncumbentSessionPath(KEY, [VI_B]), undefined);
  });
});

// --- WP2 (2026-11-24 incident): an answered ask resumes the thread that ASKED it ---
// `answerResume` is cast in so the file compiles against the pre-fix facts type too
// (the pre-fix run must FAIL on behaviour, not on a type error).
describe('WP2: answer-resume prefers the record carrying the CURRENT turn id', () => {
  const S = vi(40); // yesterday's terminal sibling
  const C = vi(41); // the current turn: the asking thread's own id, re-entering with the answer
  const withAnswer = (over: Partial<LaneContinuationFacts> = {}): LaneContinuationFacts =>
    facts({ ...over, ...({ answerResume: true } as unknown as Partial<LaneContinuationFacts>) });
  const oldSession = (): ThreadRecord['session'] => ({
    ...SESSION_OK!,
    session_id: 'sess-old',
    started_at: new Date(Date.now() - 48 * 3600 * 1000).toISOString(),
  });

  beforeEach(() => {
    mkdirSync(WORKDIR, { recursive: true });
  });

  it('a: [t-20 carrying sibling S, t-24 carrying current C] + answerResume -> wakes t-24, never t-20', () => {
    const t20 = rec(20, { voiceTaskIds: [S] });
    const t24 = rec(24, { voiceTaskIds: [C], session: { ...SESSION_OK!, session_id: 'sess-asker' } });
    const d = decideLaneContinuation(withAnswer({
      threads: [t20, t24],
      voiceTaskIds: [C],
      siblingTaskIds: [S],
      openTaskIds: new Set([C]),
    }));
    assert.equal(d.kind, 'wake');
    if (d.kind !== 'wake') return;
    assert.equal(d.thread.id, 't-24');
    assert.equal(d.thread.session?.session_id, 'sess-asker');
    assert.deepEqual(d.nextVoiceTaskIds, [C]);
    // order of the list must not matter
    const d2 = decideLaneContinuation(withAnswer({ threads: [t24, t20], voiceTaskIds: [C], siblingTaskIds: [S], openTaskIds: new Set([C]) }));
    assert.equal(d2.kind === 'wake' ? d2.thread.id : d2.kind, 't-24');
  });

  it('a2: the same two records WITHOUT any flag: the current-id record is still picked and WOKEN (WP2 2026-11-24 carried design: the carrier wins outright — there is no answerResume fact; the stale sibling t-20 is untouched)', () => {
    const d = decideLaneContinuation(facts({
      threads: [rec(20, { voiceTaskIds: [S] }), rec(24, { voiceTaskIds: [C] })],
      voiceTaskIds: [C],
      siblingTaskIds: [S],
      openTaskIds: new Set([C]),
    }));
    assert.equal(d.kind, 'wake');
    if (d.kind !== 'wake') return;
    assert.equal(d.thread.id, 't-24');
    assert.deepEqual(d.nextVoiceTaskIds, [C]);
  });

  it('b: only t-20 (sibling S, session past the 24 h TTL) -> spawn session-unusable, never a wake', () => {
    const d = decideLaneContinuation(withAnswer({
      threads: [rec(20, { voiceTaskIds: [S], session: oldSession() })],
      voiceTaskIds: [C],
      siblingTaskIds: [S],
      openTaskIds: new Set([C]),
      sessionUsable: true, // the pure table must reject on the TTL by itself
    }));
    assert.deepEqual(d, { kind: 'spawn', reason: 'session-unusable' });
  });

  it('b2: a fresh sibling-only record still wakes (the TTL guard only rejects STALE fallbacks)', () => {
    const d = decideLaneContinuation(withAnswer({
      threads: [rec(20, { voiceTaskIds: [S] })],
      voiceTaskIds: [C],
      siblingTaskIds: [S],
    }));
    assert.equal(d.kind, 'wake');
  });

  it('c: single-record conversation is unchanged (sibling-carrying record wakes with new-first ids)', () => {
    const d = decideLaneContinuation(facts());
    assert.equal(d.kind, 'wake');
    if (d.kind !== 'wake') return;
    assert.equal(d.thread.id, 't-2');
    assert.deepEqual(d.nextVoiceTaskIds, [VI_B, VI_A]);
  });

  it('d: the L251 redelivery fixture wakes in BOTH shapes (WP2 2026-11-24 carried design: the redelivery arm is unreachable behind a current-id pick; no answerResume fact exists)', () => {
    const threads = [rec(2, { voiceTaskIds: [VI_A, VI_B] })];
    assert.equal(decideLaneContinuation(facts({ threads })).kind, 'wake');
    assert.equal(decideLaneContinuation(withAnswer({ threads })).kind, 'wake');
  });

  it('h: a NON-answer redelivery onto a QUEUED current-id record holding pendingInput APPENDS (WP2 2026-11-24 carried design: the serial-fold append arm outranks the redelivery arm — the line joins the record\u2019s pending turn; the redelivery arm is unreachable behind a current-id pick)', () => {
    const base = {
      voiceTaskIds: [C],
      siblingTaskIds: [S],
      openTaskIds: new Set([C]),
    };
    // asker-only shape: t-24 carries just the current id
    const askerOnly = decideLaneContinuation(facts({
      ...base,
      threads: [rec(20, { voiceTaskIds: [S] }), rec(24, { voiceTaskIds: [C], status: 'queued', pendingInput: ['first delivery'] })],
    }));
    assert.equal(askerOnly.kind, 'append');
    if (askerOnly.kind === 'append') assert.equal(askerOnly.thread.id, 't-24');
    // woken-record shape: t-24 carries [current, sibling] (nextVoiceTaskIds puts new ids first)
    const woken = decideLaneContinuation(facts({
      ...base,
      threads: [rec(24, { voiceTaskIds: [C, S], status: 'queued', pendingInput: ['first delivery'] })],
    }));
    assert.equal(woken.kind, 'append');
    if (woken.kind === 'append') assert.equal(woken.thread.id, 't-24');
  });

  it('h2: a record carrying NO current id keeps the append arm (Telegram/bot shape unchanged)', () => {
    const d = decideLaneContinuation(facts({
      threads: [rec(24, { voiceTaskIds: [S], status: 'queued', pendingInput: ['earlier text'] })],
      voiceTaskIds: [C],
      siblingTaskIds: [S],
    }));
    assert.equal(d.kind, 'append');
  });

  it('pickLaneIncumbent: current-id record outranks a NEWER sibling record; no current ids = today\'s newest-sibling rule', () => {
    const asker = rec(3, { voiceTaskIds: [C] });
    const newerSibling = rec(9, { voiceTaskIds: [S] });
    assert.equal(pickLaneIncumbent([asker, newerSibling], [S], [C])?.id, 't-3');
    assert.equal(pickLaneIncumbent([asker, newerSibling], [S])?.id, 't-9');
    assert.equal(pickLaneIncumbent([asker], [], [C])?.id, 't-3', 'WP2 2026-11-24: a current-id carrier is picked even with NO siblings (the incident shape — the asking record carried only its own id)');
  });
});

describe('WP2 E2E: continueLaneConversation over the REAL thread store (the incident shape)', () => {
  const S = vi(40);
  const C = vi(41);
  let home: string;
  let storeDir: string;
  let sessionHome: string;

  beforeEach(() => {
    home = mkdtempSync(join(tmpdir(), 'wp2-home-'));
    storeDir = mkdtempSync(join(tmpdir(), 'wp2-store-'));
    sessionHome = mkdtempSync(join(tmpdir(), 'wp2-sess-'));
    process.env.PA_HOME = home;
    _setStoreDirForTest(storeDir);
    _clearThreadsForTest();
    configureThreadStore({ channel: 'pwa', rootDir: () => storeDir, maxGoalChars: 1_000_000, maxVoiceTaskIds: 5, emitTopicEvents: false });
    _setSessionHomeDirForTest(sessionHome);
    mkdirSync(WORKDIR, { recursive: true });
    const projDir = join(sessionHome, '.claude', 'projects', cwdToClaudeProjectDir(WORKDIR));
    mkdirSync(projDir, { recursive: true });
    for (const sid of ['sess-yesterday', 'sess-asker']) writeFileSync(join(projDir, `${sid}.jsonl`), '{}', 'utf8');
  });

  afterEach(async () => {
    await flushLog();
    _setLaneLedgerReaderForTest(undefined);
    _setSessionHomeDirForTest(undefined);
    _setStoreDirForTest(undefined);
    _resetThreadStoreConfigForTest();
    _clearThreadsForTest();
    delete process.env.PA_HOME;
    for (const dir of [home, storeDir, sessionHome]) rmSync(dir, { recursive: true, force: true });
  });

  async function seed(ids: string[], sessionId: string, patch: Partial<ThreadRecord> = {}): Promise<ThreadRecord> {
    const created = await createThread(KEY, { title: 't', goal: 'ask', workdir: WORKDIR, voiceTaskIds: ids, conversationId: S });
    if (!created.ok) throw new Error(created.reason);
    await updateThread(KEY, created.thread.id, {
      status: 'done',
      session: { session_id: sessionId, worker: 'claude', started_at: new Date().toISOString() },
      ...patch,
    } as Partial<ThreadRecord>);
    return (await getThread(KEY, created.thread.id))!;
  }

  it('the answer (answerResume) wakes the ASKING record and queues the answer on it; the older sibling record is untouched', async () => {
    const yesterday = await seed([S], 'sess-yesterday');
    const asker = await seed([C], 'sess-asker');
    _setLaneLedgerReaderForTest(() => ({ conversationId: S, taskIds: [S, C], openTaskIds: new Set([C]) }));
    const got = await continueLaneConversation({
      key: KEY, taskIds: [C], text: 'option B', workdir: WORKDIR,
      ...({ answerResume: true } as object),
    });
    assert.deepEqual(got, { ok: true, threadId: asker.id, mode: 'wake', threadN: asker.n });
    const a = await getThread(KEY, asker.id);
    assert.equal(a?.status, 'queued');
    assert.deepEqual(a?.pendingInput, ['option B']);
    assert.equal(a?.session?.session_id, 'sess-asker');
    const y = await getThread(KEY, yesterday.id);
    assert.equal(y?.status, 'done', 'the stale sibling is never woken');
    assert.deepEqual(y?.pendingInput, []);
  });

  it('a redelivery onto a queued current-id record with pendingInput APPENDS to that record (WP2 2026-11-24: the carrier wins and the serial-fold append arm queues the line — the stale sibling is untouched)', async () => {
    const yesterday = await seed([S], 'sess-yesterday');
    const asker = await seed([C], 'sess-asker', { status: 'queued' });
    const q = await queueThreadInput(KEY, asker.id, 'first delivery');
    assert.equal(q.ok, true);
    _setLaneLedgerReaderForTest(() => ({ conversationId: S, taskIds: [S, C], openTaskIds: new Set([C]) }));
    const got = await continueLaneConversation({ key: KEY, taskIds: [C], text: 'first delivery', workdir: WORKDIR });
    assert.deepEqual(got, { ok: true, threadId: asker.id, mode: 'append', threadN: asker.n });
    assert.deepEqual((await getThread(KEY, asker.id))?.pendingInput, ['first delivery', 'first delivery'], 'the redelivered line is the duplicate queued on the carrier');
    assert.deepEqual((await getThread(KEY, yesterday.id))?.pendingInput, []);
  });

  it('without any flag the carrier is still woken (WP2 2026-11-24 carried design: no answerResume fact exists) and the stale sibling stays done', async () => {
    const yesterday = await seed([S], 'sess-yesterday');
    const asker = await seed([C], 'sess-asker');
    _setLaneLedgerReaderForTest(() => ({ conversationId: S, taskIds: [S, C], openTaskIds: new Set([C]) }));
    const got = await continueLaneConversation({ key: KEY, taskIds: [C], text: 'option B', workdir: WORKDIR });
    assert.deepEqual(got, { ok: true, threadId: asker.id, mode: 'wake', threadN: asker.n });
    const y = await getThread(KEY, yesterday.id);
    assert.equal(y?.status, 'done');
    assert.deepEqual(y?.pendingInput, []);
  });
});
