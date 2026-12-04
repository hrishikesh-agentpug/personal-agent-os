/**
 * BUGWAVE-CONTINUATION (2026-10-11, incident vi-bd75c5fa1afa) — the inbox-lane
 * replay. With `inbox_topic: "0_0"` (this deployment), `enqueueRouteRecord`
 * skipped ledger conversation resolution for `key === inboxTopic`, so a
 * route-delivered follow-up NEVER reached `continueLaneConversation` and every
 * follow-up minted a fresh, contextless record (t-78/t-82). The fix consults
 * the decider with a CONTINUATION-ONLY conversation id while the record's
 * stored conversationId keeps today's inbox-lane exclusion.
 *
 *   IR1  incident replay: t-77 done (claude session d921efe5…) + a follow-up
 *        route turn on the inbox lane -> WAKE, no new record, the follow-up
 *        text queued on t-77, the captured session intact
 *   IR2  the inbox-lane exclusion itself is preserved: on the spawn path the
 *        minted record carries NO conversationId (serial-landing semantics
 *        unchanged — a18e6cc)
 *
 * Harness idioms are `pwa-continuation.test.ts`'s (temp PA_HOME + store dir +
 * session home, injected ledger reader, real pa-core modules from pa/dist).
 */
import { describe, it, before, after, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { enqueueRouteRecord, type PwaThreadDeps } from '../pwa-thread-adapter.js';
import type { LaneExecutorDeps, LaneExecutorPa } from '../lane-executor.js';

const store = await import('../../../../pa/dist/src/lib/lane-engine/thread-store.js');
const engine = await import('../../../../pa/dist/src/lib/lane-engine/executor.js');
const pwaLanes = await import('../../../../pa/dist/src/lib/lane-engine/pwa-lanes.js');
const continuation = await import('../../../../pa/dist/src/lib/lane-engine/conversation-continuation.js');
const sessionResume = await import('../../../../pa/dist/src/lib/lane-engine/session-resume.js');
const brain = await import('../../../../pa/dist/src/lib/model-router/brain.js');

type ThreadRecord = import('../../../../pa/dist/src/lib/lane-engine/thread-store.js').ThreadRecord;

const vi = (i: number): string => `vi-${String(i).padStart(12, '0')}`;
const VI_ROOT = 'vi-bd75c5fa1afa'; // the incident conversation's root / conversation id
const VI_FOLLOW = vi(2); // the follow-up ask (t-78's vi-408eb7569395 stand-in)
const INCIDENT_SESSION = 'd921efe5-929e-4b4f-bd79-fa3e77a22720'; // t-77's captured claude session
const KEY = '0_0'; // the RESERVED pwa inbox lane — this deployment's inbox_topic
const NOW = Date.parse('2026-10-11T11:55:00.000Z'); // 11:55Z, the incident window

let DIR = '';

let PA_HOME_DIR = '';
let PRIOR_PA_HOME: string | undefined;

function carryFor(chain: string[]): Record<string, unknown> {
  return { v: 1, tier: 'standard', score: 3, chain, hops: [] };
}

function makeSurface(over: Record<string, unknown> = {}): LaneExecutorPa {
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
    voiceInboxTaskConversationIds: (ids: string[]) => new Map(ids.map((id) => [id, VI_ROOT])),
    // The REAL pa-core continuation machinery — the point of the replay.
    captureLaneSession: sessionResume.captureLaneSession,
    isLaneSessionValid: sessionResume.isLaneSessionValid,
    laneResumeArgsFor: sessionResume.resumeArgsForWorker,
    continueLaneConversation: continuation.continueLaneConversation,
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
    inboxTopic: KEY, // the incident condition: this lane IS the inbox topic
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

// Relative to the real clock: the 24 h session TTL reads Date.now().
const SESSION = { session_id: INCIDENT_SESSION, worker: 'claude', started_at: new Date().toISOString() };

/** A done turn-1 record (t-77): NO conversationId — the real record's shape. */
async function seedIncumbent(): Promise<ThreadRecord> {
  mkdirSync(WORKDIR(), { recursive: true });
  const created = await store.createThread(KEY, {
    title: pwaLanes.laneTurnTitle('rq-t77'),
    goal: '[Voice task vi-bd75c5fa1afa routed from inbox] What platforms can I trade the 44 ABC on?',
    workdir: WORKDIR(),
    voiceTaskIds: [VI_ROOT],
    startQueued: true,
    pwa: { qId: 'rq-t77', queuedTs: '2026-10-11T11:24:00.000Z' },
  });
  assert.ok(created.ok, `seed createThread: ${JSON.stringify(created)}`);
  await store.updateThread(KEY, 't-1', {
    status: 'done',
    lastResult: 'You can trade them on ...',
    session: { ...SESSION },
  });
  const rec = await store.getThread(KEY, 't-1');
  assert.ok(rec, 'incumbent reads back');
  return rec!;
}

function ledger(): void {
  continuation._setLaneLedgerReaderForTest(() => ({
    conversationId: VI_ROOT,
    taskIds: [VI_ROOT, VI_FOLLOW],
    openTaskIds: new Set<string>(),
  }));
}

function entry(taskId: string, text: string, decision?: unknown): Parameters<typeof enqueueRouteRecord>[0] {
  return {
    q_id: `rq-${taskId.slice(-2)}`,
    ts: '2026-10-11T11:25:00.000Z',
    task_id: taskId,
    chat_id: 0,
    thread_id: 0,
    text,
    ...(decision !== undefined ? { decision } : {}),
  } as unknown as Parameters<typeof enqueueRouteRecord>[0];
}

describe('pwa continuation on the inbox lane (BUGWAVE-CONTINUATION replay)', () => {
  before(() => {
    // pa's logger (and every paHome()-derived path) lands in the temp tree
    // (AI-423, same idiom as pwa-continuation.test.ts).
    PA_HOME_DIR = mkdtempSync(join(tmpdir(), 'pwa-continuation-resume-home-'));
    PRIOR_PA_HOME = process.env.PA_HOME;
    process.env.PA_HOME = PA_HOME_DIR;
  });

  after(() => {
    if (PRIOR_PA_HOME === undefined) delete process.env.PA_HOME;
    else process.env.PA_HOME = PRIOR_PA_HOME;
    rmSync(PA_HOME_DIR, { recursive: true, force: true });
  });

  beforeEach(() => {
    DIR = mkdtempSync(join(tmpdir(), 'pwa-continuation-resume-'));
    store.configureThreadStore({
      channel: 'pwa',
      rootDir: () => join(DIR, 'lane-threads'),
      maxGoalChars: 1_000_000,
      maxVoiceTaskIds: 200,
      emitTopicEvents: false,
    });
    sessionResume._setSessionHomeDirForTest(join(DIR, 'sess-home'));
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

  it('IR1: a route-delivered follow-up on the inbox lane WAKES t-77 — no fresh record, session kept', async () => {
    const inc = await seedIncumbent();
    ledger();
    const deps = makeDeps({ isActiveFn: () => false }); // hold the claim so the woken state is observable
    await enqueueRouteRecord(entry(VI_FOLLOW, 'Do it on my behalf.', carryFor(['claude'])), deps);

    const all = await store.listThreads(KEY);
    assert.equal(all.length, 1, `no second record minted: ${JSON.stringify(all.map((r) => r.id))}`);
    const after = (await store.getThread(KEY, inc.id))!;
    assert.equal(after.status, 'queued', 'the wake parks t-77 queued');
    assert.deepEqual(after.pendingInput, ['Do it on my behalf.']);
    assert.equal(after.session?.session_id, INCIDENT_SESSION, 'the captured claude session survives the wake — the resumed dispatch resumes it');
    assert.deepEqual(after.voiceTaskIds, [VI_FOLLOW], 'new id carried; the terminal prior id is dropped on purpose (never lands on a finished ask)');
    assert.equal(after.conversationId, undefined, 'the wake never stamps a conversationId the inbox exclusion kept off the record');
    assert.ok(deps.logs.some((l) => l.includes('conversation continued into t-1 (wake)')), deps.logs.join('\n'));
  });

  it('IR2: on the spawn path the minted inbox-lane record still carries NO conversationId (a18e6cc preserved)', async () => {
    // No incumbent in the store -> the decider declines (no-incumbent-in-lane)
    // even though the ledger vouches for the conversation.
    ledger();
    const deps = makeDeps({ isActiveFn: () => false });
    await enqueueRouteRecord(entry(VI_FOLLOW, 'Do it on my behalf.', carryFor(['claude'])), deps);

    const all = await store.listThreads(KEY);
    assert.equal(all.length, 1, 'exactly the fresh record');
    assert.equal(all[0]?.conversationId, undefined, 'the record field keeps the inbox-lane exclusion');
    assert.deepEqual(all[0]?.voiceTaskIds, [VI_FOLLOW]);
  });
});
