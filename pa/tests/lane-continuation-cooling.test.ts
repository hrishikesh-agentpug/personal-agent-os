// WP2c (operator-observed 2026-12-07) — the decide-time continuation table
// must consult the captured session's worker AVAILABILITY before waking a
// record. A benched worker's session was woken unconditionally (the resume
// re-drove a quota-dead CLI); the wake now declines with 'worker-cooling' and
// the caller spawns — the fresh-dispatch routing that honors benches.
//
//   WC1  the pure table: sessionWorkerCooling:true on a would-be wake spawns
//        'worker-cooling'; the fact is a GUARD (a live fence still wins) and
//        sits BEFORE the brain's resume answer (a 'fresh' answer and a bench
//        both decline — the bench's reason is the honest one)
//   WC2  byte-identity: the fact absent or false wakes exactly as before
//   WC3  the caller: a REAL active claude bench (real recordRateLimit producer
//        in a temp PA_HOME, read by the REAL isWorkerCoolingDown) declines the
//        wake and leaves the incumbent untouched; with no bench the same
//        fixture wakes byte-identically
//
// Harness idioms are lane-continuation.test.ts's (temp PA_HOME + store dir +
// session home, injected ledger reader, the real session file on disk).
import './test-env-guard.js';
import { describe, it, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  decideLaneContinuation,
  continueLaneConversation,
  _setLaneLedgerReaderForTest,
  type LaneContinuationFacts,
  type LaneConversationFacts,
} from '../src/lib/lane-engine/conversation-continuation.js';

import {
  configureThreadStore,
  createThread,
  getThread,
  listThreads,
  updateThread,
  _clearThreadsForTest,
  _resetThreadStoreConfigForTest,
  _setStoreDirForTest,
  type ThreadRecord,
} from '../src/lib/lane-engine/thread-store.js';
import { cwdToClaudeProjectDir, _setSessionHomeDirForTest } from '../src/lib/lane-engine/session-resume.js';
import { recordRateLimit, isWorkerCoolingDown, clearRateLimitCache } from '../src/rate-limits.js';
import { flushLog } from '../src/lib/log.js';

const vi = (i: number): string => `vi-${String(i).padStart(12, '0')}`;
const VI_A = vi(1);
const VI_B = vi(2);
const KEY = '0_5';
const WORKDIR = join(tmpdir(), 'lane-cont-cool-wd');
const SESSION_OK: ThreadRecord['session'] = {
  session_id: 'sess-cool-1',
  worker: 'claude',
  started_at: new Date().toISOString(),
};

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

// WC1/WC2 (the pure-table pins for the new fact + reason word) are appended
// WITH the fix — a typed fact cannot compile against the pre-fix table, so the
// red-first proof below is the caller level (WC3), which drives the REAL
// continuation consult end to end.
describe('lane continuation consults worker availability (WP2c, pure table)', () => {
  it('WC1: an actively cooling session worker on a would-be wake spawns worker-cooling', () => {
    assert.deepEqual(
      decideLaneContinuation(facts({ sessionWorkerCooling: true })),
      { kind: 'spawn', reason: 'worker-cooling' },
    );
  });

  it('WC1 (guards first): a live fence still wins over the bench', () => {
    assert.deepEqual(
      decideLaneContinuation(facts({ sessionWorkerCooling: true, inFlight: true })),
      { kind: 'spawn', reason: 'incumbent-in-flight' },
    );
  });

  it('WC1 (guards first): the bench outranks a brain-fresh answer — the bench is the honest reason', () => {
    assert.deepEqual(
      decideLaneContinuation(facts({ sessionWorkerCooling: true, brainResume: 'fresh' })),
      { kind: 'spawn', reason: 'worker-cooling' },
    );
  });

  it('WC1 (guards first): a CLI change still spawns cli-changed even with the bench', () => {
    assert.deepEqual(
      decideLaneContinuation(facts({ sessionWorkerCooling: true, chainHead: 'agy' })),
      { kind: 'spawn', reason: 'cli-changed' },
    );
  });

  it('WC2 (byte-identity): the fact absent or false wakes exactly as before', () => {
    const base = facts();
    assert.equal(decideLaneContinuation(base).kind, 'wake');
    assert.deepEqual(decideLaneContinuation({ ...base, sessionWorkerCooling: false }), decideLaneContinuation(base));
    assert.deepEqual(
      decideLaneContinuation({ ...base, sessionWorkerCooling: undefined }),
      decideLaneContinuation({ ...base, sessionWorkerCooling: false }),
    );
  });
});

describe('lane continuation orchestration reads the live bench (WP2c, continueLaneConversation)', () => {
  let home: string;
  let storeDir: string;
  let sessionHome: string;

  const readerFacts = (openPriors: readonly string[] = [VI_A]): LaneConversationFacts => ({
    conversationId: VI_A,
    taskIds: [VI_A, VI_B],
    openTaskIds: new Set(openPriors),
  });

  async function seedIncumbent(): Promise<ThreadRecord> {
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
      lastResult: 'the turn-1 answer',
    } as Partial<ThreadRecord>);
    const got = await getThread(KEY, created.thread.id);
    assert.ok(got, 'the seeded record must read back');
    return got;
  }

  beforeEach(() => {
    home = mkdtempSync(join(tmpdir(), 'lane-cont-cool-home-'));
    storeDir = mkdtempSync(join(tmpdir(), 'lane-cont-cool-store-'));
    sessionHome = mkdtempSync(join(tmpdir(), 'lane-cont-cool-sess-'));
    process.env.PA_HOME = home;
    clearRateLimitCache();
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
    await flushLog();
    clearRateLimitCache();
    _setLaneLedgerReaderForTest(undefined);
    _setSessionHomeDirForTest(undefined);
    _setStoreDirForTest(undefined);
    _resetThreadStoreConfigForTest();
    _clearThreadsForTest();
    delete process.env.PA_HOME;
    for (const dir of [home, storeDir, sessionHome]) rmSync(dir, { recursive: true, force: true });
  });

  it('WC3: an active claude bench declines the wake — spawn, incumbent untouched', async () => {
    const incumbent = await seedIncumbent();
    _setLaneLedgerReaderForTest(() => readerFacts());
    await recordRateLimit('claude', 60, '[usage-limit] test fixture — active bench', 'usage-limit-session');
    assert.equal(await isWorkerCoolingDown('claude'), true, 'fixture sanity: the bench is active');

    const got = await continueLaneConversation({
      key: KEY,
      taskIds: [VI_B],
      text: 'Also what is 44 ABC?',
      chainHead: 'claude',
      workdir: WORKDIR,
    });
    assert.equal(got, undefined, 'the wake is declined — the caller spawns (fresh-dispatch routing honors benches)');
    const after = await getThread(KEY, incumbent.id);
    assert.ok(after);
    assert.equal(after.status, 'done', 'the incumbent record is not parked or woken');
    assert.deepEqual(after.pendingInput, [], 'no input is queued on the declined record');
    assert.equal((await listThreads(KEY)).length, 1, 'the caller owns the spawn — this module never mints');
  });

  it('WC3 (byte-identity guard): with no bench the same fixture wakes', async () => {
    const incumbent = await seedIncumbent();
    _setLaneLedgerReaderForTest(() => readerFacts());
    assert.equal(await isWorkerCoolingDown('claude'), false, 'fixture sanity: no bench');

    const got = await continueLaneConversation({
      key: KEY,
      taskIds: [VI_B],
      text: 'Also what is 44 ABC?',
      chainHead: 'claude',
      workdir: WORKDIR,
    });
    assert.deepEqual(got, { ok: true, threadId: incumbent.id, mode: 'wake', threadN: incumbent.n });
    const after = await getThread(KEY, incumbent.id);
    assert.equal(after?.status, 'queued', 'the wake parks the record queued');
    assert.deepEqual(after?.pendingInput, ['Also what is 44 ABC?']);
  });
});
