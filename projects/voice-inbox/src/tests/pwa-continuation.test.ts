/**
 * PWA conversation continuation (WP-2 of 2026-10-05-pwa-continuation-and-batch-
 * semantics-SPEC.md §2.4) — the voice-inbox adapter half of the pa-core
 * continuation decider + session resume (WP-1, af471f9):
 *
 *   V1  enqueue with a done incumbent + claude session + carry chain claude
 *       -> NO new record; the incumbent is queued with pendingInput [text] and
 *       voiceTaskIds new-first
 *   V1E multi-turn E2E through the REAL executor core: done incumbent -> follow-up
 *       -> the SAME record resumes (`--resume <sid>` on the session worker only,
 *       resumed prompt, drained text) and captures the new session
 *   V2  captureSession on the pwa adapter delegates to the pa surface
 *   V3  prepareDispatch mode 'resumed' + valid session + head claude -> the pinned
 *       resumed skeleton; getExtraArgs only for the session worker/sibling
 *   V4  head agy vs a claude session -> the fresh-fallback composed prompt, no
 *       `--resume` on ANY hop
 *   V5  resumed with NO pa session fields -> today's fresh build exactly
 *   V6  no incumbent / no history -> today's createThread; the decider is not
 *       even consulted without a conversation id
 *   V6c/V6d (SR-WP-D): on the continuation-declined spawn, the created record
 *       carries pwa.priorSessionPath when the laneIncumbentSessionPath helper
 *       returns a path; absent helper or undefined -> no field
 *   V7  wake arm failure (queueThreadInput refuses) -> createThread today, the
 *       incumbent's record fields reverted; a throwing decider fails open
 *   V8  two enqueues racing one done incumbent -> the second APPENDS, both texts
 *       drain into the one resumed turn
 *   FB  the fresh path is byte-identical (frozen §1.6 skeleton literal)
 *   CR  only a carry parseBrainCarry accepted is ever handed to the decider
 *
 * Harness: the adapter's own seams (a stub pa surface over the REAL pa-core
 * thread store, executor and continuation modules from pa/dist), a temp store
 * dir, a temp PA_HOME, an injected ledger reader and a temp session home. Never
 * touches ~/.pa (AI-423: the decider's refusal reasons are logged through pa's
 * logger, so without a temp PA_HOME a run appended
 * `spawning as today: no-incumbent-in-lane` to the LIVE app.log.jsonl).
 */
import { describe, it, before, after, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  enqueueRouteRecord,
  makePwaThreadAdapter,
  type PwaThreadDeps,
} from '../pwa-thread-adapter.js';
import {
  buildPwaPrompt,
  prepareLaneDispatch,
  type LaneDispatch,
  type LaneExecutorDeps,
  type LaneExecutorPa,
} from '../lane-executor.js';

const store = await import('../../../../pa/dist/src/lib/lane-engine/thread-store.js');
const engine = await import('../../../../pa/dist/src/lib/lane-engine/executor.js');
const pwaLanes = await import('../../../../pa/dist/src/lib/lane-engine/pwa-lanes.js');
const continuation = await import('../../../../pa/dist/src/lib/lane-engine/conversation-continuation.js');
const sessionResume = await import('../../../../pa/dist/src/lib/lane-engine/session-resume.js');
const brain = await import('../../../../pa/dist/src/lib/model-router/brain.js');
const routingProvenance = await import('../../../../pa/dist/src/lib/routing-provenance.js');

type ThreadRecord = import('../../../../pa/dist/src/lib/lane-engine/thread-store.js').ThreadRecord;

const vi = (i: number): string => `vi-${String(i).padStart(12, '0')}`;
const VI_A = vi(1); // the conversation's root (also its conversation id)
const VI_B = vi(2); // the follow-up
const VI_C = vi(3); // a second follow-up
const KEY = '0_5';
const NOW = Date.parse('2026-10-06T06:30:00.000Z'); // 06:30Z

let DIR = '';
let SESS_HOME = '';
/**
 * AI-423: pa's logger — and every other `paHome()`-derived path — resolves
 * `process.env.PA_HOME`, so without a temp one this suite appended the pa-core
 * decider's `spawning as today: …` refusal reasons to the LIVE `~/.pa/app.log.jsonl`.
 *
 * Suite-scoped (`before`/`after`), NOT per-test, on purpose: pa's logger resolves
 * its destination SYNCHRONOUSLY at `log()`-enqueue time (`pa/src/lib/log.ts`
 * `appendLog`), so the redirect must already be in effect for every test body, and
 * a straggler flush from an earlier test still drains into the temp home — which a
 * per-test restore cannot promise. The save/restore idiom is
 * `pwa-continuation-e2e.test.ts`'s, verbatim, so the two suites stay uniform.
 */
let PA_HOME_DIR = '';
let PRIOR_PA_HOME: string | undefined;

/** A carry parseBrainCarry accepts (score 1..5, a chain, no hops). */
function carryFor(chain: string[]): Record<string, unknown> {
  return { v: 1, tier: 'standard', score: 3, chain, hops: [] };
}

interface Spy {
  carryCalls: Array<Record<string, unknown>>;
  decideCalls: number;
}

function makeSurface(over: Record<string, unknown> = {}, spy?: Spy): LaneExecutorPa {
  const base = {
    runWithFailover: async () => ({ result: { output: 'ok' }, worker: 'claude' }),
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
    voiceInboxTaskConversationIds: (ids: string[]) => new Map(ids.map((id) => [id, VI_A])),
    // The four WP-2 fields: the REAL pa modules (the point of the E2E).
    captureLaneSession: sessionResume.captureLaneSession,
    isLaneSessionValid: sessionResume.isLaneSessionValid,
    laneResumeArgsFor: sessionResume.resumeArgsForWorker,
    continueLaneConversation: async (args: Parameters<typeof continuation.continueLaneConversation>[0]) => {
      spy?.carryCalls.push(args as unknown as Record<string, unknown>);
      return continuation.continueLaneConversation(args);
    },
    ...over,
  };
  return base as unknown as LaneExecutorPa;
}

function makeDeps(over: Partial<LaneExecutorDeps> = {}, pa: LaneExecutorPa = makeSurface()): PwaThreadDeps & { logs: string[] } {
  const logs: string[] = [];
  const log = (level: string, msg: string): void => {
    logs.push(`${level}: ${msg}`);
  };
  const laneDeps: LaneExecutorDeps = {
    pa,
    voiceInboxDir: join(DIR, 'voice-inbox'),
    paHomeDir: join(DIR, 'pa-home'),
    repoRoot: DIR,
    logFn: log,
    nowFn: () => NOW,
    ...over,
  };
  return { laneDeps, store, engine, pwaLanes, log, logs };
}

const WORKDIR = (): string => join(DIR, 'pa-home', 'topic-brains', KEY);

/** Claude's own on-disk session file so isLaneSessionValid passes. */
function writeClaudeSessionFile(sessionId: string): void {
  const p = sessionResume.claudeSessionPath(sessionId, WORKDIR());
  mkdirSync(join(p, '..'), { recursive: true });
  writeFileSync(p, '{}\n', 'utf8');
}

// Relative to the real clock: the 24 h session TTL reads Date.now() (no absolute-timestamp time bomb).
const SESSION = { session_id: 'sess-1', worker: 'claude', started_at: new Date().toISOString() };

/** A done turn-1 record holding a claude session (the incumbent). */
async function seedIncumbent(over: Partial<ThreadRecord> = {}): Promise<ThreadRecord> {
  mkdirSync(WORKDIR(), { recursive: true });
  const created = await store.createThread(KEY, {
    title: pwaLanes.laneTurnTitle('rq-0'),
    goal: 'what is 4 ABC in USD?',
    workdir: WORKDIR(),
    voiceTaskIds: [VI_A],
    conversationId: VI_A,
    startQueued: true,
    pwa: { qId: 'rq-0', queuedTs: '2026-10-06T00:00:00.000Z' },
  });
  assert.ok(created.ok, `seed createThread: ${JSON.stringify(created)}`);
  await store.updateThread(KEY, 't-1', {
    status: 'done',
    lastResult: '4 ABC is about 1.6 USD',
    session: { ...SESSION },
    attempts: 2,
    ...over,
  });
  const rec = await store.getThread(KEY, 't-1');
  assert.ok(rec, 'incumbent reads back');
  return rec!;
}

function ledger(openIds: string[] = [VI_A]): void {
  continuation._setLaneLedgerReaderForTest(() => ({
    conversationId: VI_A,
    taskIds: [VI_A, VI_B, VI_C],
    openTaskIds: new Set(openIds),
  }));
}

function entry(taskId: string, text: string, decision?: unknown): Parameters<typeof enqueueRouteRecord>[0] {
  return {
    q_id: `rq-${taskId.slice(-2)}`,
    ts: '2026-10-06T06:30:00.000Z',
    task_id: taskId,
    chat_id: 0,
    thread_id: 5,
    text,
    ...(decision !== undefined ? { decision } : {}),
  } as unknown as Parameters<typeof enqueueRouteRecord>[0];
}

/** A decideLaneDispatch stub: a router decision with a fixed chain. */
function decider(candidateOrder: string[]): Record<string, unknown> {
  return {
    loadDispatchConfig: async () => ({}),
    decideLaneDispatch: async () => ({
      decision: 'router',
      bag: { candidateOrder, hops: candidateOrder.map((worker) => ({ worker })) },
      reason: 'dispatch-live',
    }),
    // A hop-less call is undefined (byte-identical command line) like the real one.
    buildHopExtraArgs: () => undefined,
  };
}

describe('pwa continuation (WP-2) — the adapter resume arm', () => {
  before(() => {
    // pa's logger (and every paHome()-derived path) lands in the temp tree.
    PA_HOME_DIR = mkdtempSync(join(tmpdir(), 'pwa-continuation-home-'));
    PRIOR_PA_HOME = process.env.PA_HOME;
    process.env.PA_HOME = PA_HOME_DIR;
  });

  after(() => {
    if (PRIOR_PA_HOME === undefined) delete process.env.PA_HOME;
    else process.env.PA_HOME = PRIOR_PA_HOME;
    rmSync(PA_HOME_DIR, { recursive: true, force: true }); // best effort: fire-and-forget appends may outlive it
  });

  beforeEach(() => {
    DIR = mkdtempSync(join(tmpdir(), 'pwa-continuation-'));
    SESS_HOME = join(DIR, 'sess-home');
    mkdirSync(SESS_HOME, { recursive: true });
    store.configureThreadStore({
      channel: 'pwa',
      rootDir: () => join(DIR, 'lane-threads'),
      maxGoalChars: 1_000_000,
      maxVoiceTaskIds: 200,
      emitTopicEvents: false,
    });
    sessionResume._setSessionHomeDirForTest(SESS_HOME);
    writeClaudeSessionFile(SESSION.session_id);
  });

  afterEach(async () => {
    await engine._waitForThreadExecutionsForTest();
    continuation._setLaneLedgerReaderForTest(undefined);
    sessionResume._setSessionHomeDirForTest(undefined);
    store._resetThreadStoreConfigForTest();
    store._clearThreadsForTest();
    rmSync(DIR, { recursive: true, force: true });
  });

  it('V1: a follow-up wakes the done incumbent — no new record, input queued, ids new-first', async () => {
    const inc = await seedIncumbent();
    ledger();
    const deps = makeDeps({ isActiveFn: () => false }); // hold the claim so the woken state is observable
    await enqueueRouteRecord(entry(VI_B, 'and 44 ABC?', carryFor(['claude'])), deps);

    const all = await store.listThreads(KEY);
    assert.equal(all.length, 1, `no second record minted: ${JSON.stringify(all.map((r) => r.id))}`);
    const after = (await store.getThread(KEY, inc.id))!;
    assert.equal(after.status, 'queued', 'the wake parks the record queued');
    assert.deepEqual(after.pendingInput, ['and 44 ABC?']);
    assert.deepEqual(after.voiceTaskIds, [VI_B, VI_A], 'new task id first');
    assert.equal(after.attempts, 0, 'the attempt ladder resets on a wake');
    assert.equal(after.pwa?.qId, `rq-${VI_B.slice(-2)}`);
    assert.ok(after.pwa?.decision, 'the validated carry rides the record');
    assert.ok(deps.logs.some((l) => l.includes('conversation continued into t-1 (wake)')), deps.logs.join('\n'));
  });

  it('V1E (E2E): done incumbent -> follow-up resumes the SAME record with history and captures the new session', async () => {
    await seedIncumbent();
    ledger();
    const runs: Array<{ prompt: string; opts: Record<string, unknown> }> = [];
    const pa = makeSurface({
      ...decider(['claude', 'agy']),
      runWithFailover: async (prompt: string, opts: Record<string, unknown>) => {
        runs.push({ prompt, opts });
        return { worker: 'claude', result: { success: true, output: 'It is 17.6 USD', sessionId: 'sess-2' } };
      },
    });
    const deps = makeDeps({}, pa);
    await enqueueRouteRecord(entry(VI_B, 'and 44 ABC?', carryFor(['claude'])), deps);
    await engine._waitForThreadExecutionsForTest();

    assert.equal(runs.length, 1, 'one dispatch for the follow-up');
    const { prompt, opts } = runs[0];
    assert.ok(prompt.includes("This conversation's CLI sessions, newest first:\n- claude session sess-1"), prompt);
    assert.ok(prompt.includes('## Your turn\nand 44 ABC?'), 'the drained text is the turn');
    assert.ok(!prompt.includes('what is 4 ABC in USD?'), 'the goal is NOT re-sent — the session carries it');
    assert.ok(!prompt.includes('## Rules'), 'resumed prompt does not include rules');
    const getExtraArgs = opts.getExtraArgs as (w: { name: string }) => string[] | undefined;
    assert.deepEqual(getExtraArgs({ name: 'claude' }), ['--resume', 'sess-1']);
    assert.deepEqual(getExtraArgs({ name: 'zclaude' }), ['--resume', 'sess-1'], 'the resume-compatible sibling');
    assert.equal(getExtraArgs({ name: 'agy' }), undefined, 'a failed-over foreign CLI starts fresh');

    const all = await store.listThreads(KEY);
    assert.equal(all.length, 1, 'still ONE record');
    assert.equal(all[0].status, 'done');
    assert.equal(all[0].session?.session_id, 'sess-2', 'the new session replaces the old one');
    assert.equal(all[0].lastResult, 'It is 17.6 USD');
  });

  it('V2: the pwa adapter captureSession delegates to the pa surface (no surface = undefined, as today)', async () => {
    const stubSession = { session_id: 'sess-x', worker: 'claude', started_at: 'now' };
    const calls: unknown[][] = [];
    const withCapture = makeDeps({}, makeSurface({
      captureLaneSession: async (...a: unknown[]) => {
        calls.push(a);
        return stubSession;
      },
    }));
    const adapter = makePwaThreadAdapter(KEY, withCapture);
    const result = { success: true, output: 'ok', exitCode: 0 };
    assert.deepEqual(await adapter.captureSession('claude', result as never, 'pwa-0_5-th1'), stubSession);
    assert.deepEqual(calls[0], ['claude', result, 'pwa-0_5-th1']);

    const bare = makeDeps({}, makeSurface({ captureLaneSession: undefined }));
    assert.equal(await makePwaThreadAdapter(KEY, bare).captureSession('claude', result as never, 'r'), undefined);
  });

  it('V3: resumed + valid session + head claude -> the pinned resumed skeleton; resume args only on the session worker', async () => {
    const inc = await seedIncumbent();
    const pa = makeSurface(decider(['claude', 'agy']));
    const deps = makeDeps({}, pa);
    const prepared = await makePwaThreadAdapter(KEY, deps).prepareDispatch({
      rec: inc, mode: 'resumed', drainedText: 'and 44 ABC?', upstream: '', resource: 'pwa-0_5-th1', isCancelled: () => false,
    });
    assert.equal(
      prepared.prompt,
      // Follow-ups v2 (D4, 2026-11-15): ONE prompt for every hop — the
      // session list, and a hop outside those sessions is told to read them
      // (the old line claimed the history was already loaded).
      'You are continuing a conversation lane "0_5" (0_5) on the voice-inbox PWA channel.\n'
      + "This conversation's CLI sessions, newest first:\n"
      + '- claude session sess-1\n'
      + 'If you are running inside one of these sessions, continue from it and read only what the others did since; '
      + 'otherwise find and read their history before you continue.\n'
      + 'Today is 2026-10-06. Current time (IST): 12:00.\n\n'
      + '## Your turn\nand 44 ABC?',
    );
    const o = prepared.options as unknown as Record<string, unknown>;
    const getExtraArgs = o.getExtraArgs as (w: { name: string }) => string[] | undefined;
    assert.deepEqual(getExtraArgs({ name: 'claude' }), ['--resume', 'sess-1']);
    assert.equal(getExtraArgs({ name: 'agy' }), undefined);
    assert.equal(o.resource, 'pwa-0_5-th1');
    assert.deepEqual(o.candidateOrder, ['claude', 'agy']);
    assert.equal(o.ignoreWorkerPin, true);
    assert.match(String(o.contextId), /^pwa-lane-/, 'a fresh context id, never the session id');
  });

  it('V3b: resume args PREPEND the hop args (bot parity) — hop model/effort append last-wins', async () => {
    const inc = await seedIncumbent();
    const pa = makeSurface({
      ...decider(['claude']),
      buildHopExtraArgs: () => ['--model', 'opus', '--effort', 'high'],
    });
    const prepared = await makePwaThreadAdapter(KEY, makeDeps({}, pa)).prepareDispatch({
      rec: inc, mode: 'resumed', drainedText: 'next', upstream: '', resource: 'pwa-0_5-th1', isCancelled: () => false,
    });
    const getExtraArgs = (prepared.options as unknown as { getExtraArgs: (w: { name: string }) => string[] | undefined }).getExtraArgs;
    assert.deepEqual(getExtraArgs({ name: 'claude' }), ['--resume', 'sess-1', '--model', 'opus', '--effort', 'high']);
    assert.deepEqual(getExtraArgs({ name: 'agy' }), ['--model', 'opus', '--effort', 'high'], 'no resume args off the session CLI');
  });

  it('V4: head agy vs a claude session -> the fresh-fallback composed prompt; only claude (and its sibling) resume their OWN thread', async () => {
    const inc = await seedIncumbent();
    const pa = makeSurface(decider(['agy', 'claude']));
    const prepared = await makePwaThreadAdapter(KEY, makeDeps({}, pa)).prepareDispatch({
      rec: inc, mode: 'resumed', drainedText: 'and 44 ABC?', upstream: '', resource: 'pwa-0_5-th1', isCancelled: () => false,
    });
    assert.ok(prepared.prompt.startsWith('You are executing a turn in conversation lane'), 'the frozen fresh skeleton');
    assert.ok(
      prepared.prompt.includes(
        '## Your turn\n## Goal\nwhat is 4 ABC in USD?\n\n## Prior result\n4 ABC is about 1.6 USD\n\n## New message\nand 44 ABC?\n\n## Rules',
      ),
      prepared.prompt,
    );
    assert.ok(!prepared.prompt.includes('resumes CLI session'), 'never the contextless resumed lie');
    assert.ok(prepared.prompt.includes('## Conversation sessions\n'), 'the fork names the sessions to read');
    const getExtraArgs = (prepared.options as unknown as { getExtraArgs: (w: { name: string }) => string[] | undefined }).getExtraArgs;
    for (const w of ['agy', 'codex']) {
      assert.equal(getExtraArgs({ name: w }), undefined, `no resume args on hop ${w}`);
    }
    // Follow-ups v2 (D6): a failover onto claude resumes ITS OWN thread.
    assert.deepEqual(getExtraArgs({ name: 'claude' }), ['--resume', 'sess-1']);
    assert.deepEqual(getExtraArgs({ name: 'zclaude' }), ['--resume', 'sess-1'], 'the resume-compatible sibling');
  });

  it('V4b: an invalid (expired) session also takes the fresh-fallback', async () => {
    const inc = await seedIncumbent({ session: { ...SESSION, started_at: new Date(Date.now() - 48 * 3_600_000).toISOString() } });
    const pa = makeSurface(decider(['claude']));
    const prepared = await makePwaThreadAdapter(KEY, makeDeps({}, pa)).prepareDispatch({
      rec: inc, mode: 'resumed', drainedText: 'next', upstream: '', resource: 'pwa-0_5-th1', isCancelled: () => false,
    });
    assert.ok(prepared.prompt.includes('## New message\nnext'), prepared.prompt);
    assert.ok(!prepared.prompt.includes('resumes CLI session'));
    const ga = (prepared.options as unknown as { getExtraArgs: (w: { name: string }) => string[] | undefined }).getExtraArgs;
    assert.equal(ga({ name: 'claude' }), undefined, 'the bag slot only: no resume args on any hop');
  });

  it('V5: resumed with NO pa session fields -> today\'s fresh build exactly', async () => {
    const inc = await seedIncumbent();
    const noSession = makeSurface({
      captureLaneSession: undefined, isLaneSessionValid: undefined, laneResumeArgsFor: undefined, continueLaneConversation: undefined,
    });
    const deps = makeDeps({}, noSession);
    const resumed = await makePwaThreadAdapter(KEY, deps).prepareDispatch({
      rec: inc, mode: 'resumed', drainedText: 'and 44 ABC?', upstream: '', resource: 'pwa-0_5-th1', isCancelled: () => false,
    });
    const fresh = await makePwaThreadAdapter(KEY, deps).prepareDispatch({
      rec: inc, mode: 'fresh', drainedText: '', upstream: '', resource: 'pwa-0_5-th1', isCancelled: () => false,
    });
    assert.equal(resumed.prompt, fresh.prompt, 'the resumed arm falls through to the fresh build');
    assert.ok(resumed.prompt.includes('## Your turn\nwhat is 4 ABC in USD?\n'));
  });

  it('V6: no conversation id -> today\'s createThread; the decider is never consulted', async () => {
    const spy: Spy = { carryCalls: [], decideCalls: 0 };
    const pa = makeSurface({ voiceInboxTaskConversationIds: undefined }, spy);
    const deps = makeDeps({ isActiveFn: () => false }, pa);
    await enqueueRouteRecord(entry(VI_B, 'hello', carryFor(['claude'])), deps);
    assert.equal(spy.carryCalls.length, 0, 'continueLaneConversation not even called');
    const all = await store.listThreads(KEY);
    assert.equal(all.length, 1);
    assert.equal(all[0].goal, 'hello');
    assert.equal(all[0].status, 'queued');
  });

  it('V6b: a conversation with NO history (decider returns undefined) mints today\'s record', async () => {
    ledger();
    const deps = makeDeps({ isActiveFn: () => false });
    await enqueueRouteRecord(entry(VI_B, 'hello', carryFor(['claude'])), deps);
    const all = await store.listThreads(KEY);
    assert.equal(all.length, 1);
    assert.equal(all[0].goal, 'hello');
    assert.deepEqual(all[0].voiceTaskIds, [VI_B]);
  });

  it('V6c (SR-WP-D): continuation declined + incumbent-path helper returns a path -> the created record carries priorSessionPath', async () => {
    ledger();
    const incumbentCalls: Array<{ key: string; taskIds: readonly string[] }> = [];
    const pa = makeSurface({
      laneIncumbentSessionPath: async (key: string, taskIds: readonly string[]) => {
        incumbentCalls.push({ key, taskIds });
        return 'C:/fake/prior-transcript.jsonl';
      },
    });
    const deps = makeDeps({ isActiveFn: () => false }, pa);
    await enqueueRouteRecord(entry(VI_B, 'hello', carryFor(['claude'])), deps);

    assert.deepEqual(incumbentCalls, [{ key: KEY, taskIds: [VI_B] }], 'the helper got the lane key + deduped task ids');
    const all = await store.listThreads(KEY);
    assert.equal(all.length, 1);
    assert.equal(all[0].pwa?.priorSessionPath, 'C:/fake/prior-transcript.jsonl', 'the pointer rides the record');
    assert.equal(all[0].pwa?.qId, `rq-${VI_B.slice(-2)}`, 'the existing pwa fields are untouched');
    assert.ok(all[0].pwa?.decision, 'the carry still rides the record');
  });

  it('V6d (SR-WP-D): the incumbent-path helper returning undefined -> the created record has no priorSessionPath', async () => {
    ledger();
    const deps = makeDeps({ isActiveFn: () => false }, makeSurface({
      laneIncumbentSessionPath: async () => undefined,
    }));
    await enqueueRouteRecord(entry(VI_B, 'hello', carryFor(['claude'])), deps);
    const all = await store.listThreads(KEY);
    assert.equal(all.length, 1);
    assert.equal(all[0].pwa?.priorSessionPath, undefined, 'an undefined path stamps nothing');
  });

  it('V6e (SR-WP-D): no incumbent-path helper at all -> the created record has no priorSessionPath', async () => {
    ledger();
    const deps = makeDeps({ isActiveFn: () => false }, makeSurface());
    await enqueueRouteRecord(entry(VI_B, 'hello', carryFor(['claude'])), deps);
    const all = await store.listThreads(KEY);
    assert.equal(all.length, 1);
    assert.equal(all[0].pwa?.priorSessionPath, undefined, 'an absent seam stamps nothing');
  });

  it('V7: a refused wake (over-long text) reverts the incumbent and mints today\'s record', async () => {
    const inc = await seedIncumbent();
    ledger();
    const long = 'x'.repeat(4001); // queueThreadInput rejects > 4000
    const deps = makeDeps({ isActiveFn: () => false });
    await enqueueRouteRecord(entry(VI_B, long, carryFor(['claude'])), deps);

    const all = await store.listThreads(KEY);
    assert.equal(all.length, 2, `today's createThread ran: ${JSON.stringify(all.map((r) => r.id))}`);
    const back = (await store.getThread(KEY, inc.id))!;
    assert.deepEqual(back.voiceTaskIds, [VI_A], 'voiceTaskIds reverted');
    assert.equal(back.attempts, 2, 'attempts reverted');
    assert.equal(back.pwa?.qId, 'rq-0', 'pwa patch reverted');
    assert.equal(back.pwa?.decision, undefined, 'the carry did not stick');
    assert.deepEqual(back.pendingInput, []);
    assert.equal(back.status, 'done');
  });

  it('V7b: a throwing decider fails open to today\'s createThread with a warn', async () => {
    const pa = makeSurface({ continueLaneConversation: async () => { throw new Error('boom'); } });
    const deps = makeDeps({ isActiveFn: () => false }, pa);
    await enqueueRouteRecord(entry(VI_B, 'hello', carryFor(['claude'])), deps);
    assert.equal((await store.listThreads(KEY)).length, 1);
    assert.ok(deps.logs.some((l) => l.startsWith('warn: continuation failed, creating as today: boom')), deps.logs.join('\n'));
  });

  it('V8 (E2E): two enqueues racing one done incumbent — the second APPENDS, both texts drain into ONE resumed turn', async () => {
    await seedIncumbent();
    ledger([VI_A, VI_B, VI_C]);
    const runs: Array<{ prompt: string }> = [];
    const pa = makeSurface({
      ...decider(['claude']),
      runWithFailover: async (prompt: string) => {
        runs.push({ prompt });
        return { worker: 'claude', result: { success: true, output: 'both answered', sessionId: 'sess-3' } };
      },
    });
    // Hold the pump between the two enqueues so the second arrives mid-wake.
    let active = false;
    const deps = makeDeps({ isActiveFn: () => active }, pa);
    await enqueueRouteRecord(entry(VI_B, 'first follow-up', carryFor(['claude'])), deps);
    await enqueueRouteRecord(entry(VI_C, 'second follow-up', carryFor(['claude'])), deps);

    const held = await store.listThreads(KEY);
    assert.equal(held.length, 1, 'never a second record');
    assert.deepEqual(held[0].pendingInput, ['first follow-up', 'second follow-up'], 'arrival order');
    // Spec V8's guarantee is 'the append arm never re-patches the goal/decision' — deliberately NOT
    // a voiceTaskIds pin: the pa-core append arm now RECORDS the appended id on purpose
    // (PWC-WP1R, 2026-10-06 — `liveThreadCoversTask` replays an unrecorded id as a double answer),
    // so the id list is pa-core's contract to pin, not this adapter's. A second WAKE instead of an
    // append would re-stamp both the goal and the wake's qId, so these two carry the guarantee.
    assert.equal(held[0].goal, 'what is 4 ABC in USD?', 'the append arm never re-patches the goal');
    assert.equal(held[0].pwa?.qId, `rq-${VI_B.slice(-2)}`, "the append arm never re-stamps the wake's qId");
    assert.ok(deps.logs.some((l) => l.includes('(append)')), deps.logs.join('\n'));

    active = true;
    await (await import('../pwa-thread-adapter.js')).pumpPwaThreads(KEY, deps);
    await engine._waitForThreadExecutionsForTest();
    assert.equal(runs.length, 1, 'ONE resumed turn for both texts');
    assert.ok(runs[0].prompt.includes('## Your turn\nfirst follow-up\n\nsecond follow-up'), runs[0].prompt);
    assert.equal((await store.getThread(KEY, 't-1'))?.status, 'done');
  });

  it('FB: the fresh path is byte-identical — the frozen §1.6 skeleton, no resume arm in play', async () => {
    mkdirSync(WORKDIR(), { recursive: true });
    const job: LaneDispatch = {
      key: KEY, th: 1, resource: 'pwa-0_5-th1', task_ids: [VI_A], text: 'hello', q_id: 'rq-1', started_at: 'x',
    };
    const deps = makeDeps().laneDeps;
    const expected = buildPwaPrompt({ key: KEY, laneName: KEY, text: 'hello', rules: 'rules', now: NOW });
    assert.equal(
      expected,
      'You are executing a turn in conversation lane "0_5" (0_5) on the voice-inbox PWA channel.\n'
      + 'Today is 2026-10-06. Current time (IST): 12:00.\n\n'
      + '## Lane\n\n\n'
      + '## Your turn\nhello\n\n'
      + '## Rules\nrules',
    );
    const withoutResume = await prepareLaneDispatch(job, deps, () => {});
    const withUndefinedResume = await (prepareLaneDispatch as (...a: unknown[]) => ReturnType<typeof prepareLaneDispatch>)(job, deps, () => {}, undefined);
    assert.equal(withoutResume.prompt, expected);
    assert.equal(withUndefinedResume.prompt, expected);
    const keys = (o: Record<string, unknown>) => Object.keys(o).sort();
    assert.deepEqual(keys(withUndefinedResume.options), keys(withoutResume.options));
    assert.equal(withoutResume.options.getExtraArgs, undefined, 'no decision, no resume: no getExtraArgs slot at all');

    // And the adapter's fresh mode is that same build.
    const rec = await seedIncumbent();
    const viaAdapter = await makePwaThreadAdapter(KEY, makeDeps()).prepareDispatch({
      rec, mode: 'fresh', drainedText: '', upstream: '', resource: 'pwa-0_5-th1', isCancelled: () => false,
    });
    assert.ok(viaAdapter.prompt.includes('## Your turn\nwhat is 4 ABC in USD?\n'));
    assert.ok(viaAdapter.prompt.startsWith('You are executing a turn in conversation lane'));
  });

  it('F2: a conversation-bound turn carries the lane-attribution line at the end of ## Lane; an unbound turn stays byte-identical', async () => {
    mkdirSync(WORKDIR(), { recursive: true });
    const base: LaneDispatch = {
      key: KEY, th: 1, resource: 'pwa-0_5-th1', task_ids: [VI_A], text: 'hello', q_id: 'rq-1', started_at: 'x',
    };
    const deps = makeDeps().laneDeps;
    const withConv = await prepareLaneDispatch(
      { ...base, conversation_id: VI_A }, deps, () => {});
    assert.ok(
      withConv.prompt.includes(
        'The entries above are lane-wide recent history and may describe OTHER conversations. '
        + `Your turn below is bound to conversation ${VI_A} — treat only its own record as this task's context.\n\n`
        + '## Your turn\n',
      ),
      withConv.prompt,
    );
    // The line closes the ## Lane section: after any lane body, before ## Your turn.
    const laneStart = withConv.prompt.indexOf('## Lane');
    const lineStart = withConv.prompt.indexOf('The entries above are lane-wide');
    assert.ok(lineStart > laneStart, 'the line sits inside the Lane section');
    assert.ok(lineStart < withConv.prompt.indexOf('## Your turn'), 'the line sits before ## Your turn');

    // Absent conversation id: the legacy §1.6 bytes, exactly (the FB pin's shape).
    const without = await prepareLaneDispatch(base, deps, () => {});
    assert.ok(!without.prompt.includes('lane-wide recent history'), without.prompt);
    assert.equal(
      without.prompt,
      buildPwaPrompt({ key: KEY, laneName: KEY, text: 'hello', rules: 'rules', now: NOW }),
    );
  });

  it('CR: only a carry parseBrainCarry accepted reaches the decider; an invalid carry is never passed', async () => {
    await seedIncumbent();
    ledger();
    const spy: Spy = { carryCalls: [], decideCalls: 0 };
    const deps = makeDeps({ isActiveFn: () => false }, makeSurface({}, spy));

    // Invalid: score 50 (parseBrainCarry wants 1..5) + an unknown key.
    await enqueueRouteRecord(entry(VI_B, 'bad carry', { v: 1, tier: 'standard', score: 50, chain: ['agy'], hops: [], zz: 1 }), deps);
    assert.equal(spy.carryCalls.length, 1);
    assert.equal('carry' in spy.carryCalls[0], false, 'the invalid carry is not passed');
    assert.equal('chainHead' in spy.carryCalls[0], false, 'and neither is a chain head derived from it');
    assert.equal(spy.carryCalls[0].text, 'bad carry');
    assert.equal(spy.carryCalls[0].qId, `rq-${VI_B.slice(-2)}`);
    assert.equal(spy.carryCalls[0].queuedTs, '2026-10-06T06:30:00.000Z');
    const afterBad = (await store.getThread(KEY, 't-1'))!;
    assert.equal(afterBad.pwa?.decision, undefined, 'nothing unvalidated reached the record');

    // Valid: passed, with its chain head.
    store._clearThreadsForTest();
    await seedIncumbent();
    spy.carryCalls.length = 0;
    await enqueueRouteRecord(entry(VI_C, 'good carry', carryFor(['claude'])), deps);
    assert.equal(spy.carryCalls.length, 1);
    assert.equal(spy.carryCalls[0].chainHead, 'claude');
    assert.ok(spy.carryCalls[0].carry, 'a validated carry rides');
  });

  // --- WP-C (routing-brain-owns-dispatch §0.5, 2026-10-19): the route ---
  // --- line's `resume` answer reaches the consult and the record.      ---

  it('V9: entry.resume rides the consult — a fresh answer on a wakeable incumbent SPAWNS and stamps the new record', async () => {
    await seedIncumbent();
    ledger();
    const spy: Spy = { carryCalls: [], decideCalls: 0 };
    const deps = makeDeps({ isActiveFn: () => false }, makeSurface({}, spy));
    const e = { ...entry(VI_B, 'and 44 ABC?', carryFor(['claude'])), resume: 'fresh' } as unknown as Parameters<typeof enqueueRouteRecord>[0];
    await enqueueRouteRecord(e, deps);

    assert.equal(spy.carryCalls.length, 1);
    assert.equal(spy.carryCalls[0].resumeAnswer, 'fresh', "the brain's answer reached the consult");
    const all = await store.listThreads(KEY);
    assert.equal(all.length, 2, 'the brain-fresh spawn minted its own record');
    const fresh = all.find((r) => r.id !== 't-1')!;
    assert.equal(fresh.pwa?.resume, 'fresh', 'the createThread path stamps the answer too');
    assert.equal(fresh.status, 'queued', 'the fresh record is the turn');
    const inc = (await store.getThread(KEY, 't-1'))!;
    assert.equal(inc.status, 'done', 'the incumbent was never woken');
    assert.deepEqual(inc.pendingInput, []);
  });

  it('V9b: entry.resume resume WAKES and the wake arm stamps pwa.resume on the incumbent', async () => {
    const inc = await seedIncumbent();
    ledger();
    const spy: Spy = { carryCalls: [], decideCalls: 0 };
    const deps = makeDeps({ isActiveFn: () => false }, makeSurface({}, spy));
    const e = { ...entry(VI_B, 'and 44 ABC?', carryFor(['claude'])), resume: 'resume' } as unknown as Parameters<typeof enqueueRouteRecord>[0];
    await enqueueRouteRecord(e, deps);

    assert.equal(spy.carryCalls[0].resumeAnswer, 'resume');
    const all = await store.listThreads(KEY);
    assert.equal(all.length, 1, 'no second record');
    const after = (await store.getThread(KEY, inc.id))!;
    assert.equal(after.status, 'queued');
    assert.equal(after.pwa?.resume, 'resume', 'the wake patch carries the answer');
    assert.deepEqual(after.pendingInput, ['and 44 ABC?']);
  });

  it('V9c: entry.resume ABSENT is byte-identical — wake with NO pwa.resume stamp', async () => {
    const inc = await seedIncumbent();
    ledger();
    const spy: Spy = { carryCalls: [], decideCalls: 0 };
    const deps = makeDeps({ isActiveFn: () => false }, makeSurface({}, spy));
    await enqueueRouteRecord(entry(VI_B, 'and 44 ABC?', carryFor(['claude'])), deps);
    assert.equal(spy.carryCalls[0].resumeAnswer, undefined, 'no answer key reached the consult');
    const after = (await store.getThread(KEY, inc.id))!;
    assert.equal(after.status, 'queued');
    assert.equal(after.pwa?.resume, undefined);
  });

  // --- WP-C: the dispatch-time provenance word (§0.5's five words, the ---
  // --- premise gate at prepareLaneDispatch).                           ---

  /** A surface with a REAL provenance builder + a fixed chain, so getEnv
   *  exposes the stamped word. */
  function provenanceSurface(candidateOrder: string[]): LaneExecutorPa {
    return makeSurface({
      ...decider(candidateOrder),
      buildRoutingProvenanceEnv: routingProvenance.buildRoutingProvenanceEnv,
    });
  }

  function resumeWordOf(prepared: { options: unknown }): string | undefined {
    const getEnv = (prepared.options as Record<string, unknown>).getEnv as (w: { name: string }) => Record<string, string>;
    return getEnv({ name: 'claude' }).PA_ROUTING_RESUME;
  }

  const RESUME_ARG = (): { session: typeof SESSION; drainedText: string } => ({ session: { ...SESSION }, drainedText: 'next' });

  it('V10a: answer resume + gate attached -> router-resume', async () => {
    await seedIncumbent();
    const deps = makeDeps({}, provenanceSurface(['claude']));
    const job: LaneDispatch = {
      key: KEY, th: 1, resource: 'pwa-0_5-th1', task_ids: [VI_A], text: 'next', q_id: 'rq-1', started_at: 'x', resume: 'resume',
    };
    const prepared = await prepareLaneDispatch(job, deps.laneDeps, () => {}, RESUME_ARG());
    assert.equal(resumeWordOf(prepared), 'router-resume');
  });

  it('V10b: answer resume + gate REFUSED (foreign head) -> premise-failed', async () => {
    await seedIncumbent();
    const deps = makeDeps({}, provenanceSurface(['agy']));
    const job: LaneDispatch = {
      key: KEY, th: 1, resource: 'pwa-0_5-th1', task_ids: [VI_A], text: 'next', q_id: 'rq-1', started_at: 'x', resume: 'resume',
    };
    const prepared = await prepareLaneDispatch(job, deps.laneDeps, () => {}, RESUME_ARG());
    assert.ok(!prepared.prompt.includes('resumes CLI session'), 'the gate forked to the fresh build');
    assert.equal(resumeWordOf(prepared), 'premise-failed');
  });

  it('V10c: answer fresh -> router-fresh (never upgraded back, even if a session reached the dispatch)', async () => {
    await seedIncumbent();
    const deps = makeDeps({}, provenanceSurface(['claude']));
    const job: LaneDispatch = {
      key: KEY, th: 1, resource: 'pwa-0_5-th1', task_ids: [VI_A], text: 'next', q_id: 'rq-1', started_at: 'x', resume: 'fresh',
    };
    const asSpawn = await prepareLaneDispatch(job, deps.laneDeps, () => {});
    assert.equal(resumeWordOf(asSpawn), 'router-fresh');
    // The staleness rule (PLAN §4): the WORD never upgrades a fresh answer to
    // router-resume, whatever the dispatch is handed. (The enforcement point
    // is upstream — the wake arm spawns brain-fresh, so a fresh-answered
    // record carries no session in practice.)
    const withSession = await prepareLaneDispatch(job, deps.laneDeps, () => {}, RESUME_ARG());
    assert.equal(resumeWordOf(withSession), 'router-fresh');
  });

  it('V10d: NO answer -> floor-resume on a wake, floor-fresh on a spawn', async () => {
    await seedIncumbent();
    const deps = makeDeps({}, provenanceSurface(['claude']));
    const job: LaneDispatch = {
      key: KEY, th: 1, resource: 'pwa-0_5-th1', task_ids: [VI_A], text: 'next', q_id: 'rq-1', started_at: 'x',
    };
    const wake = await prepareLaneDispatch(job, deps.laneDeps, () => {}, RESUME_ARG());
    assert.equal(resumeWordOf(wake), 'floor-resume');
    const spawn = await prepareLaneDispatch(job, deps.laneDeps, () => {});
    assert.equal(resumeWordOf(spawn), 'floor-fresh');
  });

  it('V10e (adapter seam): rec.pwa.resume reaches prepareLaneDispatch as job.resume and stamps the word', async () => {
    const rec = await seedIncumbent({ pwa: { resume: 'fresh' } });
    const deps = makeDeps({}, provenanceSurface(['claude']));
    const viaAdapter = await makePwaThreadAdapter(KEY, deps).prepareDispatch({
      rec, mode: 'fresh', drainedText: '', upstream: '', resource: 'pwa-0_5-th1', isCancelled: () => false,
    });
    assert.equal(resumeWordOf(viaAdapter), 'router-fresh');
  });
});
