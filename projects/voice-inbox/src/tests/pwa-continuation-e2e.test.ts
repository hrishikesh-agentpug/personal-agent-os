/**
 * PWA conversation continuation — the END-TO-END witness (WP-3 of
 * 2026-10-05-pwa-continuation-and-batch-semantics-SPEC.md §2.5).
 *
 * ONE realistic E2E over the WHOLE wired path: a real route line ->
 * `enqueueRouteRecord` -> the REAL pa-core decider (`continueLaneConversation`)
 * over the REAL pa-core thread store, the REAL pa-core executor core
 * (`claimThreadStarts` / `takePendingInput` / `fireLaneThread`) and the REAL
 * session-resume module, plus the pwa adapter's own `prepareLaneDispatch`
 * resumed arm. The only stub is the LLM hop itself (`pa.runWithFailover`),
 * and it HOLDS the dispatch — that is what makes this an end-to-end witness
 * of the claimed/running state rather than another adapter-level unit test.
 *
 * The scenario (spec §2.5, verbatim):
 *   leg 1 — a `done` incumbent t-1 on lane `0_5` holds a captured claude
 *     session; two route lines for the same conversation race it (vi-B, vi-C):
 *       A1  no t-2 was ever minted for the follow-up
 *       A2  t-1 was claimed and is RUNNING with `pendingInput` drained
 *       A3  the prepared dispatch options carry `getExtraArgs` ->
 *            ['--resume', <sid>] on the claude hop and NOTHING on an agy hop
 *       A4  the second enqueue APPENDED (never minted), both texts drained
 *            into the ONE resumed turn, and neither the goal nor the first
 *            wake's qId was re-stamped
 *   leg 2 — the backward-compat arm, on a second lane with the same VI_A/VI_B
 *     roles: a follow-up arriving while the previous turn's dispatch is STILL
 *     LIVE spawns t-2 exactly as today.
 *
 * Isolation (nothing touches `~/.pa`): a temp store root, a temp `PA_HOME`
 * (so pa's own logger writes into the temp tree — the decider's spawn reason
 * is read back from there), a temp session home holding a real claude
 * transcript file, and an injected ledger reader. No process is spawned, no
 * service is touched, no live state is written.
 */
import { describe, it, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  enqueueRouteRecord,
  pumpPwaThreads,
  type PwaThreadDeps,
} from '../pwa-thread-adapter.js';
import type { LaneExecutorPa } from '../lane-executor.js';

const store = await import('../../../../pa/dist/src/lib/lane-engine/thread-store.js');
const engine = await import('../../../../pa/dist/src/lib/lane-engine/executor.js');
const pwaLanes = await import('../../../../pa/dist/src/lib/lane-engine/pwa-lanes.js');
const continuation = await import('../../../../pa/dist/src/lib/lane-engine/conversation-continuation.js');
const sessionResume = await import('../../../../pa/dist/src/lib/lane-engine/session-resume.js');
const brain = await import('../../../../pa/dist/src/lib/model-router/brain.js');
const paLog = await import('../../../../pa/dist/src/lib/log.js');

type ThreadRecord = import('../../../../pa/dist/src/lib/lane-engine/thread-store.js').ThreadRecord;

// --- the conversations under test ------------------------------------------------

const vi = (n: number): string => `vi-${String(n).padStart(12, '0')}`;
const VI_A = vi(1); // leg 1's root turn (the seeded incumbent's task)
const VI_B = vi(2); // leg 1's first follow-up (the wake)
const VI_C = vi(3); // leg 1's second follow-up (the append)
const VI_D = vi(4); // leg 2's root turn — the VI_A role, still dispatching
const VI_E = vi(5); // leg 2's follow-up — the VI_B role

/** In the ledger a conversation's id IS its root task id. */
const CONV_1 = VI_A;
const CONV_2 = VI_D;

const KEY = '0_5';
const KEY_HELD = '0_6';

/** The two racing follow-ups; the drained turn is their `\n\n` join. */
const TEXT_B = 'and 44 ABC?';
const TEXT_C = 'and how much is that in INR?';
const DRAINED = `${TEXT_B}\n\n${TEXT_C}`;

const SESSION_1 = 'sess-0000-1111';
const SESSION_2 = 'sess-0000-2222';

let DIR = '';
let SESS_HOME = '';
let PA_HOME_DIR = '';
let PRIOR_PA_HOME: string | undefined;

/** Per-conversation ledger facts. `open` = the non-terminal task ids. */
const LEDGER: Record<string, { conversationId: string; taskIds: string[]; open: Set<string> }> = {
  [CONV_1]: { conversationId: CONV_1, taskIds: [VI_A, VI_B, VI_C], open: new Set() },
  [CONV_2]: { conversationId: CONV_2, taskIds: [VI_D, VI_E], open: new Set() },
};

/** A task was received/routed: non-terminal in the ledger. */
function markOpen(conv: string, ...ids: string[]): void {
  for (const id of ids) LEDGER[conv].open.add(id);
}

const carryFor = (chain: string[]): Record<string, unknown> => ({ v: 1, tier: 'standard', score: 3, chain, hops: [] });

// --- dispatch gates --------------------------------------------------------------

interface Gate { promise: Promise<void>; release: () => void }

const holdGates = new Map<string, Gate>();
/** Hold the worker on `resource` (the dispatch stays live) until released. */
function hold(resource: string): void {
  if (holdGates.has(resource)) return;
  let release!: () => void;
  const promise = new Promise<void>((r) => { release = r; });
  holdGates.set(resource, { promise, release });
}
function releaseGate(resource: string): void {
  holdGates.get(resource)?.release();
}
function releaseAllGates(): void {
  for (const g of holdGates.values()) g.release();
}

interface CapturedDispatch { resource: string; prompt: string; options: Record<string, unknown> }

let dispatches: CapturedDispatch[] = [];

/** The LLM hop: capture exactly what the executor handed over, then hold. */
async function runWithFailover(prompt: string, options: Record<string, unknown>) {
  const resource = String(options.resource ?? '');
  dispatches.push({ resource, prompt, options });
  await holdGates.get(resource)?.promise;
  return {
    worker: 'claude',
    result: { success: true, output: '44 ABC is 17.60 USD', exitCode: 0, sessionId: SESSION_2 } as unknown as Record<string, unknown>,
  };
}

async function waitFor(cond: () => boolean | Promise<boolean>, what: string, timeoutMs = 10_000): Promise<void> {
  const start = Date.now();
  for (;;) {
    if (await cond()) return;
    if (Date.now() - start > timeoutMs) throw new Error(`waitFor timed out after ${timeoutMs}ms waiting for: ${what}`);
    await new Promise((r) => setTimeout(r, 10));
  }
}

/** pa's own app.log inside the temp PA_HOME — the decider's reasons land here. */
function continuationLog(): string {
  const p = join(PA_HOME_DIR, 'app.log.jsonl');
  return existsSync(p) ? readFileSync(p, 'utf8') : '';
}
async function waitForLogFragment(fragment: string, what: string): Promise<void> {
  await waitFor(async () => {
    await paLog.flushLog();
    return continuationLog().includes(fragment);
  }, what);
}

// --- harness ---------------------------------------------------------------------

const workdirOf = (key: string): string => join(DIR, 'pa-home', 'topic-brains', key);

/** A real claude transcript file so `isLaneSessionValid` passes honestly. */
function writeClaudeTranscript(sessionId: string, key: string): void {
  const p = sessionResume.claudeSessionPath(sessionId, workdirOf(key));
  mkdirSync(join(p, '..'), { recursive: true });
  writeFileSync(p, '{}\n', 'utf8');
}

function makeSurface(over: Record<string, unknown> = {}): LaneExecutorPa {
  return {
    runWithFailover: runWithFailover as unknown as LaneExecutorPa['runWithFailover'],
    loadSecrets: async () => ({}),
    listWorkerPids: async () => [],
    parsePaMeta: (output: string) => ({ cleaned: output, meta: null }),
    PA_META_PROTECTED_SKILLS: new Set<string>(),
    validateWatchInput: () => ({ ok: false, error: 'stub' }),
    addWatchJob: async () => ({ ok: false, error: 'stub' }),
    appendKbNote: async () => false,
    readTopicRegistry: () => [],
    extractVoiceInboxTaskIds: () => [] as string[],
    PWA_WORKER_RULES: 'rules',
    parseBrainCarry: brain.parseBrainCarry,
    voiceInboxTaskConversationIds: (ids: string[]) =>
      new Map(ids.map((id) => [id, LEDGER[CONV_1].taskIds.includes(id) ? CONV_1 : CONV_2])),
    // Phase A's dispatch-decision seam: a router bag whose head hop is the
    // session's own CLI, with a foreign CLI behind it as the failover hop.
    loadDispatchConfig: async () => ({}),
    decideLaneDispatch: async () => ({
      decision: 'router',
      bag: { candidateOrder: ['claude', 'agy'], hops: [{ worker: 'claude' }, { worker: 'agy' }] },
      reason: 'e2e',
    }),
    buildHopExtraArgs: () => undefined,
    // The four WP-2 continuation seams: the REAL pa modules.
    captureLaneSession: sessionResume.captureLaneSession,
    isLaneSessionValid: sessionResume.isLaneSessionValid,
    laneResumeArgsFor: sessionResume.resumeArgsForWorker,
    continueLaneConversation: continuation.continueLaneConversation,
    ...over,
  } as unknown as LaneExecutorPa;
}

/** True once the drain is released; false holds the claim (the append window). */
let pumpHeld = false;

interface Harness extends PwaThreadDeps { logs: string[] }

function makeDeps(pa: LaneExecutorPa = makeSurface()): Harness {
  const logs: string[] = [];
  const log = (level: string, msg: string): void => { logs.push(`${level}: ${msg}`); };
  return {
    laneDeps: {
      pa,
      voiceInboxDir: join(DIR, 'voice-inbox'),
      paHomeDir: PA_HOME_DIR,
      repoRoot: DIR,
      logFn: log,
      nowFn: () => Date.parse('2026-10-06T06:30:00.000Z'),
      isActiveFn: () => !pumpHeld,
    },
    store,
    engine,
    pwaLanes,
    log,
    logs,
  } as unknown as Harness;
}

function routeEntry(key: string, taskId: string, text: string, qId: string): Parameters<typeof enqueueRouteRecord>[0] {
  const [chatId, threadId] = key.split('_');
  return {
    q_id: qId,
    ts: '2026-10-06T06:30:00.000Z',
    task_id: taskId,
    chat_id: Number(chatId),
    thread_id: Number(threadId),
    text,
    decision: carryFor(['claude']),
  } as unknown as Parameters<typeof enqueueRouteRecord>[0];
}

/** A `done` incumbent holding a captured claude session (the continuation candidate). */
async function seedDoneIncumbent(key: string, taskId: string, goal: string, lastResult: string): Promise<ThreadRecord> {
  mkdirSync(workdirOf(key), { recursive: true });
  const created = await store.createThread(key, {
    title: pwaLanes.laneTurnTitle(`rq-seed-${taskId.slice(-2)}`),
    goal,
    workdir: workdirOf(key),
    voiceTaskIds: [taskId],
    conversationId: taskId,
    startQueued: true,
    pwa: { qId: `rq-seed-${taskId.slice(-2)}`, queuedTs: '2026-10-06T00:00:00.000Z' },
  });
  assert.ok(created.ok, `seed createThread: ${JSON.stringify(created)}`);
  await store.updateThread(key, 't-1', {
    status: 'done',
    lastResult,
    session: { session_id: SESSION_1, worker: 'claude', started_at: new Date().toISOString() },
    attempts: 2,
  });
  const rec = await store.getThread(key, 't-1');
  assert.ok(rec, 'the seeded incumbent reads back');
  return rec!;
}

describe('pwa continuation E2E (WP-3) — the whole wired path', () => {
  beforeEach(() => {
    DIR = mkdtempSync(join(tmpdir(), 'pwa-cont-e2e-'));
    SESS_HOME = join(DIR, 'sess-home');
    PA_HOME_DIR = join(DIR, 'pa-home');
    for (const d of [SESS_HOME, PA_HOME_DIR, join(DIR, 'voice-inbox')]) mkdirSync(d, { recursive: true });
    // pa's logger (and every paHome()-derived path) lands in the temp tree.
    PRIOR_PA_HOME = process.env.PA_HOME;
    process.env.PA_HOME = PA_HOME_DIR;
    store.configureThreadStore({
      channel: 'pwa',
      rootDir: () => join(DIR, 'lane-threads'),
      maxGoalChars: 1_000_000,
      maxVoiceTaskIds: 200,
      emitTopicEvents: false,
    });
    sessionResume._setSessionHomeDirForTest(SESS_HOME);
    continuation._setLaneLedgerReaderForTest((ids) => {
      const row = Object.values(LEDGER).find((c) => ids.some((id) => c.taskIds.includes(id)));
      if (row === undefined) return undefined;
      return { conversationId: row.conversationId, taskIds: [...row.taskIds], openTaskIds: new Set(row.open) };
    });
    writeClaudeTranscript(SESSION_1, KEY);
    dispatches = [];
    holdGates.clear();
    pumpHeld = false;
    LEDGER[CONV_1].open.clear();
    LEDGER[CONV_2].open.clear();
  });

  afterEach(async () => {
    releaseAllGates();
    await engine._waitForThreadExecutionsForTest();
    await paLog.flushLog();
    continuation._setLaneLedgerReaderForTest(undefined);
    sessionResume._setSessionHomeDirForTest(undefined);
    store._resetThreadStoreConfigForTest();
    store._clearThreadsForTest();
    holdGates.clear();
    if (PRIOR_PA_HOME === undefined) delete process.env.PA_HOME;
    else process.env.PA_HOME = PRIOR_PA_HOME;
    rmSync(DIR, { recursive: true, force: true });
  });

  it('a follow-up resumes the finished turn, a racing follow-up appends, a live dispatch still spawns', async () => {
    const deps = makeDeps();
    await seedDoneIncumbent(KEY, VI_A, 'what is 4 ABC in USD?', '4 ABC is about 1.60 USD');
    // The follow-ups are received/routed — non-terminal in the ledger; the root is not.
    markOpen(CONV_1, VI_B);
    markOpen(CONV_1, VI_C);

    // === the wake =============================================================
    // The drain is held, so the woken record stays `queued` with its input
    // queued — exactly the window spec §2.2's append arm guards.
    pumpHeld = true;
    await enqueueRouteRecord(routeEntry(KEY, VI_B, TEXT_B, 'rq-B'), deps);

    let all = await store.listThreads(KEY);
    assert.equal(all.length, 1, `A1: the wake must not mint a record — got ${JSON.stringify(all.map((r) => r.id))}`);
    assert.deepEqual(all.map((r) => r.id), ['t-1'], 'A1: the conversation keeps exactly its one record');

    const afterWake = (await store.getThread(KEY, 't-1'))!;
    assert.equal(afterWake.status, 'queued', 'the wake parks the record queued');
    assert.deepEqual(afterWake.pendingInput, [TEXT_B], "the follow-up's text is queued as pending input");
    assert.deepEqual(afterWake.voiceTaskIds, [VI_B], 'ids refresh new-first; the terminal root id is dropped');
    assert.equal(afterWake.attempts, 0, 'the attempt ladder resets on a wake');
    assert.ok(afterWake.pwa?.decision, 'the validated carry rides the record');
    assert.equal(afterWake.pwa?.qId, 'rq-B', "the wake stamps the follow-up's q_id");

    // === the racing append ====================================================
    await enqueueRouteRecord(routeEntry(KEY, VI_C, TEXT_C, 'rq-C'), deps);

    all = await store.listThreads(KEY);
    assert.equal(all.length, 1, `A4: the racing follow-up appends, never mints — got ${JSON.stringify(all.map((r) => r.id))}`);
    const appended = all[0];
    assert.deepEqual(appended.pendingInput, [TEXT_B, TEXT_C], 'both texts queued, in arrival order');
    assert.equal(appended.goal, 'what is 4 ABC in USD?', 'the append never re-patches the goal');
    assert.equal(appended.pwa?.qId, 'rq-B', "the append never re-stamps the first wake's q_id");
    assert.equal(appended.voiceTaskIds?.[0], VI_C, 'the appended id is recorded first (WP-1R append-arm recording)');
    assert.ok(appended.voiceTaskIds?.includes(VI_B), 'the still-open prior id is retained after the append');
    assert.ok(deps.logs.some((l) => l.includes('conversation continued into t-1 (append)')), deps.logs.join('\n'));

    // === the ONE resumed turn ================================================
    hold(`pwa-${KEY}-th1`);
    pumpHeld = false;
    await pumpPwaThreads(KEY, deps);
    await waitFor(() => dispatches.length === 1, 'the woken record to reach the worker');

    const claimed = (await store.getThread(KEY, 't-1'))!;
    assert.equal(claimed.status, 'running', 'A2: the woken record was claimed and is running');
    assert.deepEqual(claimed.pendingInput, [], 'A2: the executor drained the queued input');
    assert.ok(engine.isThreadExecutionInFlight(KEY, 't-1'), 'A2: the executor really has this record in flight');

    const d0 = dispatches[0];
    assert.equal(d0.resource, `pwa-${KEY}-th1`, 'the dispatch runs on the woken record resource');
    const getExtraArgs = d0.options.getExtraArgs as (w: { name: string }) => string[] | undefined;
    assert.deepEqual(getExtraArgs({ name: 'claude' }), ['--resume', SESSION_1], 'A3: the claude hop resumes the session');
    assert.deepEqual(getExtraArgs({ name: 'zclaude' }), ['--resume', SESSION_1], 'A3: its resume-compatible sibling too');
    assert.equal(getExtraArgs({ name: 'agy' }), undefined, 'A3: a failed-over foreign CLI gets nothing');
    assert.ok(d0.prompt.includes(`This conversation's CLI sessions, newest first:\n- claude session ${SESSION_1}`), d0.prompt); // follow-ups v2 (D4)
    assert.ok(d0.prompt.includes(`## Your turn\n${DRAINED}`), 'both texts became ONE resumed turn — nothing lost');
    assert.ok(!d0.prompt.includes('what is 4 ABC in USD?'), 'the goal is NOT re-sent — the session carries it');
    assert.ok(!d0.prompt.includes('## Rules'), 'the resumed turn does not include rules');

    releaseGate(`pwa-${KEY}-th1`);
    await engine._waitForThreadExecutionsForTest();
    const settled = (await store.getThread(KEY, 't-1'))!;
    assert.equal(settled.status, 'done');
    assert.equal(settled.session?.session_id, SESSION_2, 'the resumed turn captured the NEW session');
    assert.equal((await store.listThreads(KEY)).length, 1, 'still exactly one record for the whole conversation');

    // === leg 2: the backward-compat arm ======================================
    // Same VI_A/VI_B roles on a second lane: the root turn's dispatch is STILL
    // LIVE when its follow-up's route line is enqueued.
    markOpen(CONV_2, VI_E);
    const live = await store.createThread(KEY_HELD, {
      title: pwaLanes.laneTurnTitle('rq-D'),
      goal: 'what is 1 EUR in INR?',
      workdir: workdirOf(KEY_HELD),
      voiceTaskIds: [VI_D],
      conversationId: CONV_2,
      startQueued: true,
      pwa: { qId: 'rq-D', queuedTs: '2026-10-06T06:00:00.000Z' },
    });
    assert.ok(live.ok, `leg 2 createThread: ${JSON.stringify(live)}`);
    hold(`pwa-${KEY_HELD}-th1`);
    await pumpPwaThreads(KEY_HELD, deps);
    await waitFor(() => dispatches.length === 2, "leg 2's root turn to reach the worker");
    assert.equal((await store.getThread(KEY_HELD, 't-1'))!.status, 'running', "leg 2's root turn is live");
    assert.ok(engine.isThreadExecutionInFlight(KEY_HELD, 't-1'), 'the live dispatch is registered with the executor');

    await enqueueRouteRecord(routeEntry(KEY_HELD, VI_E, 'and 100 EUR?', 'rq-E'), deps);
    await waitForLogFragment('spawning as today:', 'the decider to record its refusal reason');

    const held = await store.listThreads(KEY_HELD);
    const minted = held.find((r) => r.id === 't-2');
    assert.ok(minted, `leg 2: the follow-up must mint t-2 — got ${JSON.stringify(held.map((r) => r.id))}`);
    assert.equal(minted.goal, 'and 100 EUR?', "t-2 carries today's fresh goal (the follow-up text)");
    assert.deepEqual(minted.voiceTaskIds, [VI_E], 't-2 carries only its own task id');
    assert.equal(minted.conversationId, CONV_2, 't-2 joins the same conversation');
    assert.equal(minted.pwa?.qId, 'rq-E', "t-2 carries today's q_id stamp");

    const untouched = (await store.getThread(KEY_HELD, 't-1'))!;
    assert.equal(untouched.status, 'running', 'the live record was not re-parked');
    assert.deepEqual(untouched.pendingInput, [], 'the live record gained no pending input');
    assert.deepEqual(untouched.voiceTaskIds, [VI_D], "the live record's ids were not rewritten");
    assert.ok(
      continuationLog().includes('spawning as today: incumbent-not-done'),
      `expected the incumbent-not-done refusal in the log; got:\n${continuationLog()}`,
    );

    releaseAllGates();
    await engine._waitForThreadExecutionsForTest();
  });
});