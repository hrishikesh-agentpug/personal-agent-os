/**
 * Follow-ups v2 — the scenario harness (docs/followups-v2-design.md §12).
 *
 * Everything real except the CLIs and the routing brain:
 *   - the REAL ledger (schema v26) in a temp PA_HOME, the REAL follow-up
 *     engine, the REAL pa thread store / lane executor / session-resume /
 *     session-history modules, the REAL pwa adapter + prepareLaneDispatch,
 *     and the REAL task_complete.py --glance for Ask completions;
 *   - FAKE CLIs (`World.runWithFailover`): claude / codex / agy hops that
 *     write real-format history (claude JSONL, codex rollout JSONL, agy
 *     plain-text output log), report session + dispatch ids, honour stop and
 *     resume-by-session-id, and close the tasks named in their prompt the way
 *     a worker does;
 *   - a FAKE brain (`brainSays`) and a fake clock offset (undo windows).
 *
 * Each scenario is a timeline: start work, send follow-ups, tick the engine,
 * finish/stop runs, restart the engine — then assert follow-up states, lane
 * records, and exactly what each fake CLI was handed (prompt + argv).
 */
import { describe, it, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync, appendFileSync, utimesSync } from 'node:fs';
import { rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, dirname } from 'node:path';
import { randomUUID } from 'node:crypto';
import { spawnSync } from 'node:child_process';
import { resolvePythonCommand } from '../python-command.js';
import { fileURLToPath } from 'node:url';
import Database from 'better-sqlite3';
import {
  answerInputRequest,
  createInputRequest,
  createTask,
  getTask,
  listConversationTasks,
  listInputRequests,
  openLedger,
  transitionTask,
  upsertTenant,
  type TaskRow,
} from '../ledger.js';
import {
  composeFollowupItems,
  conversationIsBusy,
  createFollowupEngine,
  type FollowupAnswer,
  type FollowupAnswerEvidence,
  type FollowupDecision,
  type FollowupEngine,
  type FollowupEngineDeps,
  type FollowupEvidence,
} from '../followup-engine.js';
import { followupEngineDeps, followupStoreHooks, releaseUndecidedFollowups, runLedgerScript } from '../followup-wiring.js';
import { _setPwaThreadAdapterLiveTrackedForTest, firePwaRecords, pumpPwaThreads, type PwaThreadDeps } from '../pwa-thread-adapter.js';
import { getFollowup, listConversationFollowups, type FollowupRequested } from '../followups.js';
import type { LaneExecutorPa } from '../lane-executor.js';

const store = await import('../../../../pa/dist/src/lib/lane-engine/thread-store.js');
const engine = await import('../../../../pa/dist/src/lib/lane-engine/executor.js');
const pwaLanes = await import('../../../../pa/dist/src/lib/lane-engine/pwa-lanes.js');
const sessionResume = await import('../../../../pa/dist/src/lib/lane-engine/session-resume.js');
const sessionHistory = await import('../../../../pa/dist/src/lib/session-history.js');
const sessionCopies = await import('../../../../pa/dist/src/lib/session-copies.js');
const brain = await import('../../../../pa/dist/src/lib/model-router/brain.js');
const paLog = await import('../../../../pa/dist/src/lib/log.js');
const conversationEvents = await import('../../../../pa/dist/src/lib/conversation-events.js');
const steerCompose = await import('../../../../pa/dist/src/lib/steer-compose.js');

type ThreadRecord = import('../../../../pa/dist/src/lib/lane-engine/thread-store.js').ThreadRecord;

const REPO_ROOT = join(dirname(fileURLToPath(import.meta.url)), '..', '..', '..', '..');
const KEY = '0_5';
const VOICE_RE = /\[Voice task (vi-[0-9a-f]{12})/g;

let DIR = '';
let PA_HOME_DIR = '';
let SESS_HOME = '';
let CODEX_SESSIONS = '';
let PRIOR_PA_HOME: string | undefined;
let db: Database.Database;
let tenantId = '';
let clockOffsetMs = 0;
const now = (): number => Date.now() + clockOffsetMs;

// --- the fake routing brain --------------------------------------------------------

/** message substring → decision; unmatched = the brain is down (fallback). */
let brainRules: Array<{ match: string; kind: FollowupDecision['kind'] }> = [];
let brainCalls: FollowupEvidence[] = [];
let brainBudgets: number[] = [];
/** message substring → how long the brain takes on it (real ms). */
let brainDelays: Array<{ match: string; ms: number }> = [];
function brainSays(match: string, kind: FollowupDecision['kind']): void {
  brainRules.push({ match, kind });
}
async function fakeClassify(ev: FollowupEvidence, budgetMs: number): Promise<FollowupDecision> {
  brainCalls.push(ev);
  brainBudgets.push(budgetMs);
  const slow = brainDelays.find((d) => ev.message.includes(d.match));
  if (slow !== undefined) await new Promise((r) => setTimeout(r, slow.ms));
  const hit = brainRules.find((r) => ev.message.includes(r.match));
  if (hit === undefined) return { kind: 'queue', by: 'fallback', reason: 'assistant unavailable' };
  const reasons = { queue: 'sounds like new work', redirect: 'sounds like a change', ask: 'sounds like a question', answer: 'answers its question' };
  return { kind: hit.kind, by: 'brain', rung: 'typesafe', confidence: 0.9, reason: reasons[hit.kind] };
}

let answerCalls: FollowupAnswerEvidence[] = [];
let answerBudgets: number[] = [];
let answerDelayMs = 0;
let deepAnswerThrows = false;
let deepReadThrows = false;
const NOT_FOUND = "I can't find that in this conversation.";
async function fakeAnswer(ev: FollowupAnswerEvidence, budgetMs: number): Promise<FollowupAnswer> {
  answerCalls.push(ev);
  answerBudgets.push(budgetMs);
  if (answerDelayMs > 0) await new Promise((r) => setTimeout(r, answerDelayMs));
  if (ev.question.includes('[parts]')) {
    const text = ev.question.includes('how far') ? 'It is copying rows.' : 'It touches invoices and payments.';
    return { ack: false, summary: text, short: text, by: 'model', source: 'From the progress log' };
  }
  if (ev.question.includes('[deep]')) {
    if (ev.conversation?.history.includes('vi-assets-7')) {
      return { ack: false, summary: 'The staging bucket is vi-assets-7.', short: 'The staging bucket is vi-assets-7.', by: 'model', source: 'From this conversation', notFound: false };
    }
    if (ev.deep === undefined) return { ack: false, summary: NOT_FOUND, short: NOT_FOUND, by: 'model', source: 'From the progress log', notFound: true };
    if (deepAnswerThrows) throw new Error('deep pass boom');
    const m = /pytest -k run\d+/.exec(ev.deep.text);
    if (m) return { ack: false, summary: `It ran ${m[0]}.`, short: `It ran ${m[0]}.`, by: 'model', source: 'From the progress log', notFound: false };
    return { ack: false, summary: NOT_FOUND, short: NOT_FOUND, by: 'model', source: 'From the progress log', notFound: true };
  }
  if (/^(thanks|ok)\b/i.test(ev.question.trim())) return { ack: true, summary: 'Acknowledged.', short: 'Acknowledged.', by: 'model', source: 'From the progress log' };
  const last = ev.history?.split('\n').pop() ?? ev.running?.steps.slice(-1)[0] ?? 'nothing yet';
  const text = `It is still working. Latest: ${last.replace(/^- /, '')}.`;
  return { ack: false, summary: text, short: text, by: 'model', source: ev.historySource ? `From the live ${ev.historySource}` : 'From the progress log' };
}

// --- the fake CLIs -------------------------------------------------------------------

interface Deferred<T> { promise: Promise<T>; resolve: (v: T) => void }
function deferred<T>(): Deferred<T> {
  let resolve!: (v: T) => void;
  const promise = new Promise<T>((r) => { resolve = r; });
  return { promise, resolve };
}

interface Hop { worker: string; args: string[]; failed: boolean }

interface FakeRun {
  n: number;
  resource: string;
  worker: string;
  sessionId: string;
  resumedFrom?: string;
  dispatchId: string;
  prompt: string;
  hops: Hop[];
  voiceTaskIds: string[];
  outcome: Deferred<'ok' | 'killed'>;
  settled: boolean;
  killed: boolean;
}

class World {
  runs: FakeRun[] = [];
  failWorkers = new Set<string>();
  chain: string[] = ['claude'];
  stops: Array<{ resource: string; dispatchId: string; killed: number }> = [];
  seq = 0;

  live(): FakeRun[] {
    return this.runs.filter((r) => !r.settled);
  }

  async runWithFailover(prompt: string, options: Record<string, unknown>): Promise<{ worker: string; result: Record<string, unknown> }> {
    const order = (options.candidateOrder as string[] | undefined) ?? [String(options.preferredWorker ?? 'claude')];
    const getExtraArgs = options.getExtraArgs as ((w: { name: string }) => string[] | undefined) | undefined;
    const hops: Hop[] = [];
    let last = order[0];
    for (const worker of order) {
      last = worker;
      const args = getExtraArgs?.({ name: worker }) ?? [];
      if (this.failWorkers.has(worker)) {
        hops.push({ worker, args, failed: true });
        continue;
      }
      hops.push({ worker, args, failed: false });
      const flagAt = args.findIndex((a) => a === '--resume' || a === 'resume' || a === '--conversation' || a === '-r' || a === '-s');
      const resumedFrom = flagAt >= 0 ? args[flagAt + 1] : undefined;
      const sessionId = resumedFrom ?? randomUUID();
      const n = ++this.seq;
      const run: FakeRun = {
        n,
        resource: String(options.resource ?? ''),
        worker,
        sessionId,
        ...(resumedFrom !== undefined ? { resumedFrom } : {}),
        dispatchId: `dsp-${n}`,
        prompt,
        hops,
        voiceTaskIds: [...((options.voiceTaskIds as string[] | undefined) ?? [])],
        outcome: deferred(),
        settled: false,
        killed: false,
      };
      this.runs.push(run);
      const onPhase = options.onDispatchPhase as ((ev: Record<string, unknown>) => void) | undefined;
      onPhase?.({ phase: 'worker-started', worker, dispatchId: run.dispatchId, at: Date.now(), pid: 40_000 + n });
      if (!this.suppressSessionIds) (options.onSessionId as ((id: string, w: string) => void) | undefined)?.(sessionId, worker);
      this.writeHistory(run, String(options.cwd ?? ''), typeof options.contextId === 'string' ? options.contextId : undefined);
      if (!this.skipStamp) this.stampRunning(run);
      const isCancelled = options.isCancelled as (() => boolean) | undefined;
      const poll = setInterval(() => {
        if (isCancelled?.() === true && !run.settled) run.outcome.resolve('killed');
      }, 10);
      const outcome = await run.outcome.promise;
      clearInterval(poll);
      run.settled = true;
      if (outcome === 'killed') {
        run.killed = true;
        return { worker, result: { success: false, output: '', error: 'stopped', exitCode: null } };
      }
      if (!this.skipClose) this.closeTasks(run);
      return { worker, result: { success: true, output: `answer from ${worker}`, exitCode: 0, ...(this.suppressSessionIds ? {} : { sessionId }) } };
    }
    return { worker: last, result: { success: false, output: '', error: 'every worker failed', exitCode: 1 } };
  }

  /** Real-format history for the hop's CLI + the run-output log (tee). */
  writeHistory(run: FakeRun, cwd: string, contextId: string | undefined): void {
    const said = `Working on it (${run.worker} run ${run.n}).`;
    if (run.worker === 'claude' || run.worker === 'zclaude') {
      const p = sessionResume.claudeSessionPath(run.sessionId, cwd);
      mkdirSync(dirname(p), { recursive: true });
      appendFileSync(p, [
        JSON.stringify({ type: 'user', message: { content: run.prompt.slice(0, 200) } }),
        JSON.stringify({ type: 'assistant', timestamp: new Date().toISOString(), message: { content: [{ type: 'text', text: said }, { type: 'tool_use', name: 'Bash', input: { command: `npm test -- run${run.n}` } }] } }),
        JSON.stringify({ type: 'user', message: { content: [{ type: 'tool_result', content: `3 of 41 failing (run ${run.n})` }] } }),
      ].join('\n') + '\n');
    } else if (run.worker === 'codex') {
      const dir = join(CODEX_SESSIONS, '2026', '11', '15');
      mkdirSync(dir, { recursive: true });
      appendFileSync(join(dir, `rollout-2026-11-15T00-00-00-${run.sessionId}.jsonl`), [
        JSON.stringify({ timestamp: new Date().toISOString(), type: 'session_meta', payload: { id: run.sessionId, cwd } }),
        JSON.stringify({ timestamp: new Date().toISOString(), type: 'response_item', payload: { type: 'message', role: 'assistant', content: [{ type: 'output_text', text: said }] } }),
        JSON.stringify({ timestamp: new Date().toISOString(), type: 'response_item', payload: { type: 'function_call', name: 'shell', arguments: JSON.stringify({ command: ['pytest', `-k`, `run${run.n}`] }) } }),
      ].join('\n') + '\n');
      const state = new Database(join(SESS_HOME, '.codex', 'state_5.sqlite'));
      state.exec('CREATE TABLE IF NOT EXISTS threads (id TEXT PRIMARY KEY, archived INTEGER NOT NULL DEFAULT 0)');
      state.prepare('INSERT OR IGNORE INTO threads (id, archived) VALUES (?, 0)').run(run.sessionId);
      state.close();
    } else if (run.worker === 'agy') {
      // agy's native store is binary; only its plain-text output log is readable.
      const dir = join(SESS_HOME, '.gemini', 'antigravity-cli', 'conversations');
      mkdirSync(dir, { recursive: true });
      writeFileSync(join(dir, `${run.sessionId}.pb`), Buffer.from([0, 1, 2, 3]));
    }
    if (contextId !== undefined) {
      const tee = join(PA_HOME_DIR, 'logs', 'worker-tee', `${contextId}.out`);
      mkdirSync(dirname(tee), { recursive: true });
      appendFileSync(tee, run.worker === 'agy'
        ? `Reading the billing schema.\nRunning the migration dry-run for run ${run.n}.\n`
        : `${JSON.stringify({ type: 'assistant', message: { content: [{ type: 'text', text: said }] } })}\n`);
    }
  }

  /** The running-stamp hook's effect: the dispatch's tasks flip running with its identity. */
  stampRunning(run: FakeRun): void {
    for (const id of run.voiceTaskIds) {
      const t = getTask(db, tenantId, id);
      if (t === undefined) continue;
      if (['received', 'routed', 'awaiting_input'].includes(t.state)) {
        try {
          transitionTask(db, tenantId, id, 'running', { eventKind: 'task.progress', eventPayload: { step: 'started' } });
        } catch { /* not our business here */ }
      }
      db.prepare('UPDATE tasks SET worker_cli = ?, worker_dispatch_id = ?, worker_resource = ? WHERE task_id = ?')
        .run(run.worker, run.dispatchId, run.resource, id);
    }
  }

  /** A worker answering: every live task named in its prompt (or carried) closes once. */
  closeTasks(run: FakeRun): void {
    const ids = new Set([...run.voiceTaskIds, ...[...run.prompt.matchAll(VOICE_RE)].map((m) => m[1])]);
    for (const id of ids) {
      const t = getTask(db, tenantId, id);
      if (t === undefined || ['done', 'failed', 'cancelled', 'transcribe_failed'].includes(t.state)) continue;
      try {
        if (t.state !== 'running') transitionTask(db, tenantId, id, 'running', { eventKind: 'task.progress', eventPayload: { step: 'started' } });
        transitionTask(db, tenantId, id, 'done', { eventKind: 'task.completed', resultSummary: `Done by ${run.worker} run ${run.n}.` });
      } catch { /* a double close is refused — exactly-once by construction */ }
    }
  }

  finish(run: FakeRun): void {
    run.outcome.resolve('ok');
  }

  /** How long a killed fake CLI takes to exit (widens the stop→exit window). */
  stopDelayMs = 0;
  /** A CLI that has not revealed its session id yet (early in a run). */
  suppressSessionIds = false;
  /** The running stamp never lands / the worker never closes its tasks. */
  skipStamp = false;
  skipClose = false;

  stop(resource: string, dispatchId: string): number {
    const run = this.live().find((r) => r.resource === resource && r.dispatchId === dispatchId && !r.killed);
    const killed = run === undefined ? 0 : 1;
    this.stops.push({ resource, dispatchId, killed });
    if (run !== undefined) {
      run.killed = true;
      if (this.stopDelayMs > 0) setTimeout(() => run.outcome.resolve('killed'), this.stopDelayMs);
      else run.outcome.resolve('killed');
    }
    return killed;
  }
}

let world: World;

// --- harness --------------------------------------------------------------------------------

const workdirOf = (key: string): string => join(PA_HOME_DIR, 'topic-brains', key);

function decideChain(): Record<string, unknown> {
  return {
    decision: 'router',
    bag: { candidateOrder: [...world.chain], hops: world.chain.map((w) => ({ worker: w })) },
    reason: 'scenario',
  };
}

function makeSurface(): LaneExecutorPa {
  return {
    runWithFailover: ((p: string, o: Record<string, unknown>) => world.runWithFailover(p, o)) as unknown as LaneExecutorPa['runWithFailover'],
    loadSecrets: async () => ({}),
    listWorkerPids: async () => [],
    parsePaMeta: (output: string) => ({ cleaned: output, meta: null }),
    PA_META_PROTECTED_SKILLS: new Set<string>(),
    validateWatchInput: () => ({ ok: false, error: 'stub' }),
    addWatchJob: async () => ({ ok: false, error: 'stub' }),
    appendKbNote: async () => false,
    readTopicRegistry: () => [],
    extractVoiceInboxTaskIds: (text: string) => [...new Set([...text.matchAll(VOICE_RE)].map((m) => m[1]))],
    PWA_WORKER_RULES: 'rules',
    parseBrainCarry: brain.parseBrainCarry,
    voiceInboxTaskConversationIds: (ids: string[]) =>
      new Map(ids.map((id) => [id, getTask(db, tenantId, id)?.conversation_id ?? id])),
    loadDispatchConfig: async () => ({}),
    decideLaneDispatch: async () => decideChain(),
    buildHopExtraArgs: () => undefined,
    captureLaneSession: sessionResume.captureLaneSession,
    isLaneSessionValid: sessionResume.isLaneSessionValid,
    laneResumeArgsFor: sessionResume.resumeArgsForWorker,
    laneSessionTranscriptPath: sessionResume.laneSessionTranscriptPath,
    historyPathHint: (s: { worker: string; session_id?: string; cwd?: string; outputLog?: string }) =>
      sessionHistory.historyPathHint(s, { homeDir: SESS_HOME, codexSessionsDir: CODEX_SESSIONS }),
    findSessionReferences: sessionHistory.findSessionReferences,
    paCopyPath: (sess: { worker: string; session_id?: string; outputLog?: string }) =>
      sessionHistory.paCopyPath(sess, { copiesDir: join(PA_HOME_DIR, 'session-copies') }),
    readReferencedSession: (ref: { id: string; worker?: string }, o: { maxChars?: number } = {}) =>
      sessionHistory.readReferencedSession(ref, { ...o, homeDir: SESS_HOME, codexSessionsDir: CODEX_SESSIONS, teeDir: join(PA_HOME_DIR, 'logs', 'worker-tee'), tracesPath: join(PA_HOME_DIR, 'turn-traces.jsonl') }),
    sessionDigest: (s: { worker: string; session_id?: string; cwd?: string; outputLog?: string; started_at?: string }, since: string | undefined, o: { maxChars?: number } = {}) =>
      sessionHistory.digestSessionSince(s, since, { ...o, homeDir: SESS_HOME, codexSessionsDir: CODEX_SESSIONS }),
  } as unknown as LaneExecutorPa;
}

let threadDeps: PwaThreadDeps;
let glanceCalls: Array<{ taskId: string; summary: string; glanceFor?: string }> = [];
let answerInputCalls: Array<{ taskId: string; requestId: string; text: string }> = [];
let releaseCalls: string[] = [];
let fireBlocked = false;
/** Records restart adoption is watching (`key/id`), and whether the engine
 *  owns orphans (false = the lane reconciler's A3 does). */
let watchedRecs = new Set<string>();
let engineOwnsOrphans = true;
/** The Ask completion script refuses (a broken ledger write). */
let glanceFails = false;
let placeDelayMs = 0;
let placingStarted = false;
let askThreadOverride: FollowupEngineDeps['askThread'] | undefined;

function makeFollowupDeps(): FollowupEngineDeps {
  return {
    db,
    // The engine's store, with an optional delay on placing an item (widens
    // the window an operator tap can land in — S48).
    store: {
      ...store,
      addPendingItem: async (...a: Parameters<typeof store.addPendingItem>) => {
        placingStarted = true;
        if (placeDelayMs > 0) await new Promise((r) => setTimeout(r, placeDelayMs));
        return store.addPendingItem(...a);
      },
    },
    signalInterrupt: (resource, runSeq) => engine.signalThreadInterrupt(resource, runSeq),
    clearInterrupt: (resource, runSeq) => engine.clearThreadInterrupt(resource, runSeq),
    isInFlight: (key, id) => engine.isThreadExecutionInFlight(key, id),
    isWatched: (key, id) => watchedRecs.has(`${key}/${id}`),
    ownsOrphans: () => engineOwnsOrphans,
    stopWorker: async (resource, dispatchId) => world.stop(resource, dispatchId),
    pump: (key) => pumpPwaThreads(key, threadDeps),
    fire: async (key, recs) => { if (!fireBlocked) await firePwaRecords(key, recs, threadDeps); },
    classify: fakeClassify,
    answer: fakeAnswer,
    readNamedSessions: (text: string) => {
      const refs = sessionHistory.findSessionReferences(text);
      if (refs.length === 0) return undefined;
      return refs.map((ref) => {
        const r = sessionHistory.readReferencedSession(ref, { homeDir: SESS_HOME, codexSessionsDir: CODEX_SESSIONS, teeDir: join(PA_HOME_DIR, 'logs', 'worker-tee'), tracesPath: join(PA_HOME_DIR, 'turn-traces.jsonl') });
        return `${r.worker ?? 'a CLI'} session ${r.id} (${r.source}):\n${r.text}`;
      }).join('\n');
    },
    ...(askThreadOverride !== undefined ? { askThread: askThreadOverride } : {}),
    readSessionFull: (s) => {
      if (deepReadThrows) throw new Error('session read boom');
      const read = sessionHistory.readSessionHistory(s, { homeDir: SESS_HOME, codexSessionsDir: CODEX_SESSIONS, maxEvents: 4000, maxBytes: 2 * 1024 * 1024 });
      if (read === undefined) return undefined;
      const digest = sessionHistory.digestHistory(read.events, Number.MAX_SAFE_INTEGER);
      return { lines: digest === '' ? [] : digest.split('\n'), label: `${s.worker} session` };
    },
    readHistory: (s) => {
      const read = sessionHistory.readSessionHistory(s, { homeDir: SESS_HOME, codexSessionsDir: CODEX_SESSIONS });
      if (read === undefined) return undefined;
      return { digest: sessionHistory.digestHistory(read.events), source: `${s.worker} session` };
    },
    completeGlance: async ({ taskId, summary, short, glanceFor }) => {
      glanceCalls.push({ taskId, summary, ...(glanceFor ? { glanceFor } : {}) });
      if (glanceFails) return false;
      const code = await runLedgerScript(REPO_ROOT, 'task_complete.py', [
        '--task', taskId, '--glance', '--summary', summary, '--short', short,
        ...(glanceFor ? ['--glance-for', glanceFor] : []),
      ]);
      return code === 0;
    },
    answerInput: async (tid, taskId, requestId, text) => {
      answerInputCalls.push({ taskId, requestId, text });
      answerInputRequest(db, tid, taskId, requestId, { answerPointer: join(DIR, 'answer.txt') });
      return true;
    },
    releaseToPlacement: async (_t, taskId) => { releaseCalls.push(taskId); return true; },
    repoRoot: REPO_ROOT,
    workdirFor: workdirOf,
    undoMs: 10_000,
    stopSettleMs: 3_000,
    correctionsPath: join(DIR, 'corrections.jsonl'),
    now,
    log: () => {},
  };
}

let fu: FollowupEngine;

// 30 s: a settled run's onDone spawns real ledger scripts (python) before the
// drain starts the next turn — seconds each when the whole suite runs at once.
async function waitFor(cond: () => boolean | Promise<boolean>, what: string, timeoutMs = 30_000): Promise<void> {
  const start = Date.now();
  for (;;) {
    if (await cond()) return;
    if (Date.now() - start > timeoutMs) throw new Error(`timed out waiting for: ${what}`);
    await new Promise((r) => setTimeout(r, 10));
  }
}

/** A conversation with work RUNNING on lane KEY: the root task, its lane
 *  record, and the fake CLI holding the run. */
async function startWork(text: string): Promise<{ conv: string; run: FakeRun }> {
  const root = createTask(db, tenantId, { source: 'text', requestText: text });
  transitionTask(db, tenantId, root.task_id, 'routed', { eventKind: 'task.routed', routedTo: KEY });
  mkdirSync(workdirOf(KEY), { recursive: true });
  const created = await store.createThread(KEY, {
    title: pwaLanes.laneTurnTitle('rq-root'),
    goal: `[Voice task ${root.task_id}] ${text}`,
    workdir: workdirOf(KEY),
    voiceTaskIds: [root.task_id],
    conversationId: root.task_id,
    startQueued: true,
  });
  assert.ok(created.ok);
  const before = world.runs.length;
  await pumpPwaThreads(KEY, threadDeps);
  await waitFor(() => world.runs.length === before + 1, 'the root run to start');
  await waitFor(async () => (await store.getThread(KEY, 't-1'))?.runState?.dispatchId !== undefined, 'the run to report its dispatch id');
  const started = world.runs[world.runs.length - 1];
  // The session id lands on the record through the executor's async write
  // chain; under load it can trail the dispatch id (an Ask read before it
  // would fall back to pa's copy — correct, but not what these scenarios pin).
  await waitFor(async () => (await store.getThread(KEY, 't-1'))?.session?.session_id === started.sessionId, 'the run to report its session id');
  return { conv: root.task_id, run: started };
}

/** POST /tasks into a busy conversation, as the route does it. */
function send(conv: string, text: string, requested: FollowupRequested = 'auto', source: 'text' | 'voice' = 'text'): TaskRow {
  assert.ok(conversationIsBusy(db, tenantId, conv), 'the conversation is busy at send');
  const task = createTask(db, tenantId, {
    source,
    requestText: text,
    conversationId: conv,
    supersedeAtJoin: false,
    ...(source === 'voice' ? { initialState: 'transcribing' as const } : {}),
  });
  fu.register({ tenantId, taskId: task.task_id, conversationId: conv, requested });
  return task;
}

const state = (taskId: string): string | undefined => getFollowup(db, tenantId, taskId)?.state;
const rec = async (id = 't-1'): Promise<ThreadRecord> => (await store.getThread(KEY, id))!;
const taskState = (id: string): string | undefined => getTask(db, tenantId, id)?.state;

async function settle(): Promise<void> {
  // Two ticks: decide, then act (a decided row acts on the next pass too).
  await fu.tick();
  await fu.tick();
}

describe('follow-ups v2 — scenarios (fake CLIs + fake brain, everything else real)', () => {
  beforeEach(() => {
    DIR = mkdtempSync(join(tmpdir(), 'fu-v2-'));
    PA_HOME_DIR = join(DIR, 'pa-home');
    SESS_HOME = join(DIR, 'sess-home');
    CODEX_SESSIONS = join(SESS_HOME, '.codex', 'sessions');
    for (const d of [PA_HOME_DIR, join(PA_HOME_DIR, 'voice-inbox'), SESS_HOME, join(SESS_HOME, '.codex')]) mkdirSync(d, { recursive: true });
    PRIOR_PA_HOME = process.env.PA_HOME;
    process.env.PA_HOME = PA_HOME_DIR;
    db = openLedger(join(PA_HOME_DIR, 'voice-inbox', 'ledger.sqlite'));
    tenantId = upsertTenant(db, { telegramUserId: 1, telegramChatId: 0 }).tenant_id;
    world = new World();
    clockOffsetMs = 0;
    brainRules = [];
    brainCalls = [];
    brainBudgets = [];
    brainDelays = [];
    answerCalls = [];
    answerBudgets = [];
    answerDelayMs = 0;
    deepAnswerThrows = false;
    deepReadThrows = false;
    askThreadOverride = undefined;
    glanceCalls = [];
    answerInputCalls = [];
    releaseCalls = [];
    fireBlocked = false;
    watchedRecs = new Set();
    engineOwnsOrphans = true;
    glanceFails = false;
    placeDelayMs = 0;
    placingStarted = false;
    const hooks = followupStoreHooks({
      voiceInboxTaskStates: (ids) => new Map(ids.map((id) => [id, { state: getTask(db, tenantId, id)?.state ?? 'unknown', routedTo: null }])),
    });
    store.configureThreadStore({
      channel: 'pwa',
      rootDir: () => join(DIR, 'lane-threads'),
      maxGoalChars: 1_000_000,
      maxVoiceTaskIds: 200,
      emitTopicEvents: false,
      ...hooks,
    });
    sessionResume._setSessionHomeDirForTest(SESS_HOME);
    threadDeps = {
      laneDeps: {
        pa: makeSurface(),
        voiceInboxDir: join(PA_HOME_DIR, 'voice-inbox'),
        paHomeDir: PA_HOME_DIR,
        repoRoot: REPO_ROOT,
        logFn: () => {},
        isActiveFn: () => true,
      },
      store,
      engine,
      pwaLanes,
      log: () => {},
      // Follow-ups v2, answered-while-parked: the harness wires the settle hook
      // exactly as channel-engine does (`fu` is created below; read later).
      settleFollowups: ({ key, rec }: { key: string; rec: ThreadRecord }) => fu.settleRecord(key, rec),
    } as unknown as PwaThreadDeps;
    fu = createFollowupEngine(makeFollowupDeps());
  });

  afterEach(async () => {
    // Finish every live run — including turns the drain starts meanwhile —
    // until no execution is in flight.
    const finisher = setInterval(() => { for (const r of world.runs) r.outcome.resolve('ok'); }, 5);
    await engine._waitForThreadExecutionsForTest();
    clearInterval(finisher);
    engine._resetThreadInterruptsForTest();
    await paLog.flushLog();
    sessionResume._setSessionHomeDirForTest(undefined);
    store._resetThreadStoreConfigForTest();
    store._clearThreadsForTest();
    sessionHistory._resetSessionHistoryCacheForTest();
    try { db.close(); } catch { /* closed */ }
    if (PRIOR_PA_HOME === undefined) delete process.env.PA_HOME;
    else process.env.PA_HOME = PRIOR_PA_HOME;
    // Windows keeps ledger.sqlite locked for a moment after the last handle closes;
    // only the async rm retries EBUSY (rmSync throws at once), so await it.
    await rm(DIR, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
  });

  it('S1 After this: queued on the running record, the run is untouched, delivered to the SAME session at the turn boundary', async () => {
    const { conv, run } = await startWork('Migrate the billing tables to the new schema');
    brainSays('README', 'queue');
    const f = send(conv, "also update the README when you're done");
    await settle();
    assert.equal(state(f.task_id), 'queued');
    const r1 = await rec();
    assert.equal(r1.status, 'running');
    assert.deepEqual((r1.pendingItems ?? []).map((i) => [i.id, i.kind, i.takenRunSeq]), [[f.task_id, 'queue', undefined]]);
    assert.ok(!(r1.voiceTaskIds ?? []).includes(f.task_id), 'a waiting follow-up never joins the running record (D1)');
    assert.equal(world.stops.length, 0, 'After this never stops the run');
    assert.equal(brainCalls[0].running?.request, 'Migrate the billing tables to the new schema', 'the brain sees the running work');

    world.finish(run);
    await waitFor(() => world.runs.length === 2, 'the queued turn to reach the worker');
    const run2 = world.runs[1];
    assert.equal(run2.resumedFrom, run.sessionId, 'the same CLI session continues');
    assert.match(run2.prompt, /\[Sent by the operator while you were working/);
    assert.ok(run2.prompt.includes(`[Voice task ${f.task_id}]`), 'the item carries its task marker + protocol');
    assert.ok(run2.prompt.includes('task_complete.py'), 'the worker is told how to close it');
    await fu.tick();
    assert.equal(state(f.task_id), 'picked_up');
    world.finish(run2);
    await waitFor(() => taskState(f.task_id) === 'done', 'the follow-up to be answered');
    await waitFor(async () => ((await rec()).pendingItems?.length ?? 0) === 0, 'a settled run drops what it delivered');
    assert.equal((await rec()).status, 'done');
  });

  it('S2 three queued messages go out as ONE turn, in send order', async () => {
    const { conv, run } = await startWork('Write the quarterly report');
    brainSays('one', 'queue');
    brainSays('two', 'queue');
    brainSays('three', 'queue');
    const a = send(conv, 'step one please');
    const b = send(conv, 'then step two');
    const c = send(conv, 'finally step three');
    await settle();
    assert.deepEqual([a, b, c].map((t) => state(t.task_id)), ['queued', 'queued', 'queued']);
    world.finish(run);
    await waitFor(() => world.runs.length === 2, 'the batched turn');
    const p = world.runs[1].prompt;
    const ia = p.indexOf(a.task_id);
    const ib = p.indexOf(b.task_id);
    const ic = p.indexOf(c.task_id);
    assert.ok(ia > 0 && ia < ib && ib < ic, 'send order is kept');
    assert.match(p, /1\. \[Voice task/);
    assert.equal(world.runs.length, 2, 'one turn, not three');
  });

  it('S3 automatic Redirect: 10 s undo, then a dispatch-id-proven stop and the SAME session continues with the correction first', async () => {
    const { conv, run } = await startWork('Migrate the billing tables to MySQL');
    brainSays('Postgres', 'redirect');
    const f = send(conv, 'actually use Postgres, not MySQL');
    await settle();
    const row = getFollowup(db, tenantId, f.task_id)!;
    assert.equal(row.state, 'redirect_waiting');
    assert.equal(row.decided_by, 'brain');
    assert.ok(row.undo_until !== null && Date.parse(row.undo_until) > now());
    await fu.tick();
    assert.equal(world.stops.length, 0, 'nothing stops inside the undo window');
    clockOffsetMs += 11_000;
    await fu.tick();
    await waitFor(() => world.runs.length === 2, 'the continued run');
    assert.deepEqual(world.stops, [{ resource: `pwa-${KEY}-th1`, dispatchId: run.dispatchId, killed: 1 }], 'one stop, by the run\'s own dispatch id');
    const run2 = world.runs[1];
    assert.equal(run2.resumedFrom, run.sessionId, 'the stopped session is resumed, not restarted');
    assert.ok(run2.prompt.includes('[From the operator, about the work in progress — apply it now.'), 'the neutral frame');
    assert.ok(run2.prompt.indexOf('[From the operator, about the work in progress') < run2.prompt.indexOf(f.task_id));
    assert.equal(state(f.task_id), 'redirected');
    // The interrupted run wrote nothing and never retried: exactly two runs.
    await new Promise((r) => setTimeout(r, 100));
    assert.equal(world.runs.length, 2, 'the stopped run never retried its old turn');
    await fu.tick();
    assert.equal(state(f.task_id), 'picked_up');
    const marks = listConversationFollowups(db, tenantId, conv);
    assert.equal(marks[0].target_dispatch, run.dispatchId);
  });

  it('S4 Redirect with two queued messages: ONE combined turn — the correction, then the queued list in order', async () => {
    const { conv } = await startWork('Draft the launch email');
    brainSays('FAQ', 'queue');
    brainSays('pricing', 'queue');
    const q1 = send(conv, 'add an FAQ section after');
    const q2 = send(conv, 'and a pricing table');
    await settle();
    const r = send(conv, 'make it formal, not casual', 'redirect');
    await settle();
    await waitFor(() => world.runs.length === 2, 'the correction turn');
    const p = world.runs[1].prompt;
    const iCorr = p.indexOf(r.task_id);
    const iQ1 = p.indexOf(q1.task_id);
    const iQ2 = p.indexOf(q2.task_id);
    assert.ok(p.includes('Change or addition:') && p.includes('[Also queued for after this work') && p.indexOf('Change or addition:') < iCorr && iCorr < p.indexOf('[Also queued for after this work') && iQ1 < iQ2 && iCorr < iQ1);
    assert.equal(getFollowup(db, tenantId, r.task_id)!.decided_by, 'operator', 'an explicit pick acts at once (no undo window)');
  });

  it('S5/S6 cross-CLI: Codex continues from Claude\'s thread (told which session, where its history is); back on Claude it resumes its OWN thread', async () => {
    const { conv, run } = await startWork('Refactor the auth module');
    world.chain = ['codex'];
    const r1 = send(conv, 'use JWT instead of sessions', 'redirect');
    await settle();
    await waitFor(() => world.runs.length === 2, 'codex to take over');
    const codexRun = world.runs[1];
    assert.equal(codexRun.worker, 'codex');
    assert.equal(codexRun.resumedFrom, undefined, 'codex has no thread of its own here: a new session');
    assert.ok(codexRun.prompt.includes(`claude session ${run.sessionId}`), 'the prompt names the claude session');
    assert.ok(codexRun.prompt.includes(sessionResume.claudeSessionPath(run.sessionId, workdirOf(KEY))), 'and where its history is');
    assert.match(codexRun.prompt, /Find and read their history before you continue/);
    // The fork carries what claude actually did, read from claude's own history.
    assert.match(codexRun.prompt, /## What happened in those sessions\n/);
    assert.ok(codexRun.prompt.includes(`### claude session ${run.sessionId} — its latest activity`), codexRun.prompt);
    assert.match(codexRun.prompt, /- ran: npm test -- run1/);
    await waitFor(async () => ((await rec()).lineage ?? []).length === 2, 'both CLIs in the lineage');
    assert.deepEqual((await rec()).lineage!.map((e) => e.worker), ['codex', 'claude'], 'newest first');

    world.chain = ['claude'];
    await waitFor(async () => (await rec()).runState?.dispatchId === codexRun.dispatchId, 'codex run identity');
    const r2 = send(conv, 'and keep the refresh tokens short-lived', 'redirect');
    await settle();
    await waitFor(() => world.runs.length === 3, 'claude to resume');
    const claudeAgain = world.runs[2];
    assert.equal(claudeAgain.worker, 'claude');
    assert.equal(claudeAgain.resumedFrom, run.sessionId, 'claude resumes ITS OWN earlier thread, not a fresh one');
    const lines = claudeAgain.prompt.split('\n').filter((l) => l.startsWith('- '));
    assert.ok(lines[0].startsWith(`- codex session ${codexRun.sessionId}`), 'the newer codex session is listed first');
    assert.match(claudeAgain.prompt, /read only what the others did since/);
    // ...and is handed what codex did since claude's own last turn, from
    // codex's rollout — plus pa's own copy of codex's output, by path.
    assert.match(claudeAgain.prompt, /## What the other sessions did since your last turn\n/);
    assert.ok(claudeAgain.prompt.includes(`### codex session ${codexRun.sessionId} — since your last turn`), claudeAgain.prompt);
    assert.match(claudeAgain.prompt, /- ran: pytest -k run2/);
    assert.doesNotMatch(claudeAgain.prompt.split('## What the other sessions did')[1] ?? '', /### claude session/, 'never its own session');
    assert.match(lines[0], /pa's copy: .*worker-tee/);
    assert.ok([r1, r2].every((t) => ['redirected', 'picked_up'].includes(state(t.task_id) ?? '')));
  });

  it('S7 failover mid-resume: a resumed claude hop fails over to codex, which gets the SAME session-list prompt (D4) and no foreign resume args', async () => {
    const { conv, run } = await startWork('Fix the flaky test');
    world.chain = ['claude', 'codex'];
    world.failWorkers.add('claude');
    const f = send(conv, 'skip the network tests', 'redirect');
    await settle();
    await waitFor(() => world.runs.length === 2, 'the failover hop');
    const r2 = world.runs[1];
    assert.equal(r2.worker, 'codex');
    assert.deepEqual(r2.hops.map((h) => [h.worker, h.args, h.failed]), [
      ['claude', ['--resume', run.sessionId], true],
      ['codex', [], false],
    ]);
    assert.match(r2.prompt, new RegExp(`claude session ${run.sessionId}`));
    assert.match(r2.prompt, /otherwise find and read their history before you continue/);
    assert.ok(r2.prompt.includes(f.task_id));
  });

  it('S8 Ask: answered from the running CLI\'s own history, completed as a Glance, the run untouched', async () => {
    const { conv, run } = await startWork('Migrate the billing tables');
    brainSays('how far', 'ask');
    const f = send(conv, 'how far along is it?');
    await settle();
    await waitFor(() => state(f.task_id) === 'answered', 'the quick answer');
    assert.equal(taskState(f.task_id), 'done', 'the real task_complete.py --glance closed it');
    assert.equal(glanceCalls[0].glanceFor, conv, 'the answer describes the running turn');
    assert.match(answerCalls[0].history ?? '', /ran: npm test -- run1/, 'the evidence is the session history (tool calls included)');
    assert.equal(answerCalls[0].historySource, 'claude session');
    assert.equal(world.stops.length, 0);
    assert.equal((await rec()).pendingItems?.length ?? 0, 0, 'nothing queued');
    assert.equal(run.settled, false, 'the run keeps going');
    const answer = JSON.parse(getFollowup(db, tenantId, f.task_id)!.answer_json!) as { ack: boolean };
    assert.equal(answer.ack, false);
  });

  it('S9 Ask on an agy run: answered from the run-output log (its native store is binary)', async () => {
    world.chain = ['agy'];
    const { conv } = await startWork('Summarise the contracts');
    brainSays('status', 'ask');
    const f = send(conv, 'status?');
    await settle();
    await waitFor(() => state(f.task_id) === 'answered', 'the quick answer');
    assert.match(answerCalls[0].history ?? '', /Running the migration dry-run for run 1/);
  });

  it('S11 every model down: After this within the budget, marked fallback; never re-decided later', async () => {
    const { conv } = await startWork('Plan the offsite');
    const f = send(conv, 'and book the venue');
    await settle();
    const row = getFollowup(db, tenantId, f.task_id)!;
    assert.equal(row.state, 'queued');
    assert.equal(row.decided_by, 'fallback');
    assert.equal(row.reason, 'assistant unavailable');
    brainSays('venue', 'redirect');
    await settle();
    assert.equal(state(f.task_id), 'queued', 'the brain coming back never re-decides a message');
  });

  it('S10 every model down, then the operator taps Ask: answered from the history, the queued item is withdrawn', async () => {
    const { conv, run } = await startWork('Migrate the billing tables');
    const f = send(conv, 'how far along is it?');
    await settle();
    assert.equal(state(f.task_id), 'queued');
    assert.equal(getFollowup(db, tenantId, f.task_id)!.decided_by, 'fallback');
    const out = await fu.act(tenantId, f.task_id, { actionId: 'act-ask-1', action: 'make', to: 'ask' });
    assert.equal(out.ok, true);
    await waitFor(() => state(f.task_id) === 'answered', 'the quick answer');
    assert.equal((await rec()).pendingItems?.length ?? 0, 0, 'the queued item is gone');
    assert.equal(run.settled, false, 'the run keeps going');
    assert.equal(getFollowup(db, tenantId, f.task_id)!.decided_by, 'operator');
  });

  it('S25 an unrelated new request while busy: After this (serial), never a second parallel run', async () => {
    const { conv, run } = await startWork('Refactor the auth module');
    brainSays('dentist', 'queue');
    const f = send(conv, 'remind me to call the dentist tomorrow');
    await settle();
    assert.equal(state(f.task_id), 'queued');
    assert.equal(world.runs.length, 1, 'no parallel run');
    world.finish(run);
    await waitFor(() => world.runs.length === 2, 'the next turn');
    assert.ok(world.runs[1].prompt.includes(f.task_id));
  });

  it('S12 Remove a queued message (D1): only its item goes — the run it waits behind completes normally', async () => {
    const { conv, run } = await startWork('Migrate the billing tables');
    brainSays('README', 'queue');
    const f = send(conv, 'also update the README');
    await settle();
    const out = await fu.act(tenantId, f.task_id, { actionId: 'act-remove-1', action: 'remove' });
    assert.equal(out.ok, true);
    assert.equal(state(f.task_id), 'removed');
    assert.equal(taskState(f.task_id), 'cancelled');
    const r = await rec();
    assert.equal(r.status, 'running', 'the running record is untouched');
    assert.equal(r.pendingItems?.length ?? 0, 0);
    world.finish(run);
    await waitFor(() => taskState(conv) === 'done', 'the original request is answered');
    await new Promise((res) => setTimeout(res, 100));
    assert.equal(world.runs.length, 1, 'nothing else runs');
  });

  it('S13 Undo inside the window: back to After this, no stop ever sent, corrections logged', async () => {
    const { conv, run } = await startWork('Write the blog post');
    brainSays('shorter', 'redirect');
    const f = send(conv, 'make it shorter');
    await settle();
    const out = await fu.act(tenantId, f.task_id, { actionId: 'act-undo-1', action: 'undo' });
    assert.equal(out.ok, true);
    assert.equal(state(f.task_id), 'queued');
    assert.equal((await rec()).pendingItems![0].kind, 'queue');
    clockOffsetMs += 20_000;
    await settle();
    assert.equal(world.stops.length, 0);
    world.finish(run);
    await waitFor(() => world.runs.length === 2, 'delivered after the work');
    assert.match(world.runs[1].prompt, /\[Sent by the operator while you were working/);
    assert.ok(existsSync(join(DIR, 'corrections.jsonl')), 'an operator correction of an automatic decision is logged for the eval set');
  });

  it('S14 Undo racing the timer: exactly one outcome', async () => {
    const { conv } = await startWork('Translate the docs');
    brainSays('Spanish', 'redirect');
    const f = send(conv, 'translate to Spanish instead');
    await settle();
    clockOffsetMs += 10_500;
    const [undo] = await Promise.all([
      fu.act(tenantId, f.task_id, { actionId: 'act-race-1', action: 'undo' }),
      fu.tick(),
    ]);
    await fu.tick();
    const st = state(f.task_id);
    if (undo.ok) {
      assert.equal(st, 'queued');
      assert.equal(world.stops.length, 0, 'an undo that won means no stop');
    } else {
      assert.ok(['redirected', 'picked_up', 'redirecting'].includes(st ?? ''), `the timer won: ${st}`);
      assert.equal(world.stops.length, 1);
    }
  });

  it('S15/S16 repeated taps: the same action id twice, and two phones at once — one stop, one continued run', async () => {
    const { conv } = await startWork('Clean the dataset');
    brainSays('nulls', 'queue');
    const f = send(conv, 'drop rows with nulls instead');
    await settle();
    const tap1 = fu.act(tenantId, f.task_id, { actionId: 'act-phone-a', action: 'redirect_now' });
    const tap2 = fu.act(tenantId, f.task_id, { actionId: 'act-phone-b', action: 'redirect_now' });
    const [a, b] = await Promise.all([tap1, tap2]);
    const again = await fu.act(tenantId, f.task_id, { actionId: 'act-phone-a', action: 'redirect_now' });
    assert.deepEqual(again, a, 'a retried tap returns the stored result and does nothing');
    assert.ok(a.ok || b.ok, 'one tap wins');
    await waitFor(() => world.runs.length === 2, 'the continued run');
    await new Promise((r) => setTimeout(r, 100));
    assert.equal(world.stops.filter((s) => s.killed === 1).length, 1, 'exactly one stop');
    assert.equal(world.runs.length, 2, 'exactly one continued run');
  });

  it('S17 Redirect as the run finishes: nothing to stop — the correction is simply the next turn', async () => {
    const { conv, run } = await startWork('Rename the variables');
    world.finish(run);
    await waitFor(async () => (await rec()).status === 'done', 'the run to finish');
    // The conversation is still busy only if something is live — make it so with a queued message.
    brainSays('tests', 'queue');
    const q = createTask(db, tenantId, { source: 'text', requestText: 'placeholder', conversationId: conv, supersedeAtJoin: false });
    transitionTask(db, tenantId, q.task_id, 'routed', { eventKind: 'task.routed', routedTo: KEY });
    const f = send(conv, 'use camelCase', 'redirect');
    await settle();
    await waitFor(() => world.runs.length === 2, 'the correction as the next turn');
    assert.equal(world.stops.length, 0, 'no stop: nothing was running');
    assert.equal(world.runs[1].resumedFrom, run.sessionId);
    assert.ok(['redirected', 'picked_up'].includes(state(f.task_id) ?? ''));
  });

  it('S18 two automatic redirects 3 s apart: ONE stop, one turn carrying both corrections in order', async () => {
    const { conv } = await startWork('Build the landing page');
    brainSays('blue', 'redirect');
    brainSays('serif', 'redirect');
    const a = send(conv, 'make the header blue');
    await settle();
    clockOffsetMs += 3_000;
    const b = send(conv, 'and use a serif font');
    await settle();
    clockOffsetMs += 8_000; // a's window is over, b's is not
    await fu.tick();
    await waitFor(() => world.runs.length === 2, 'the continued run');
    clockOffsetMs += 5_000; // b's window is over too
    await settle();
    await new Promise((r) => setTimeout(r, 100));
    assert.equal(world.stops.filter((s) => s.killed === 1).length, 1, 'one stop');
    const p = world.runs[1].prompt;
    assert.ok(p.indexOf(a.task_id) > 0 && p.indexOf(a.task_id) < p.indexOf(b.task_id), 'both corrections, in send order');
    assert.equal(world.runs.length, 2);
    assert.equal(state(b.task_id), 'picked_up', 'the second one rode the same turn');
  });

  it('S19 restart during the undo window: the redirect happens once, after the restart', async () => {
    const { conv } = await startWork('Tune the model');
    brainSays('learning rate', 'redirect');
    const f = send(conv, 'lower the learning rate');
    await settle();
    fu = createFollowupEngine(makeFollowupDeps()); // the server restarted
    clockOffsetMs += 11_000;
    await settle();
    await waitFor(() => world.runs.length === 2, 'the continued run');
    await settle();
    assert.equal(world.stops.filter((s) => s.killed === 1).length, 1);
    assert.ok(['redirected', 'picked_up'].includes(state(f.task_id) ?? ''));
  });

  it('S20 crash between the stop and the refire: the orphaned record is continued once', async () => {
    const { conv } = await startWork('Index the archive');
    fireBlocked = true; // the refire never happens (the server died)
    const f = send(conv, 'skip PDFs', 'redirect');
    await settle();
    assert.equal(state(f.task_id), 'redirected');
    await waitFor(() => !engine.isThreadExecutionInFlight(KEY, 't-1'), 'the stopped executor to exit');
    fireBlocked = false;
    fu = createFollowupEngine(makeFollowupDeps()); // restart
    // Age the record past the orphan threshold.
    await store.updateThread(KEY, 't-1', {});
    clockOffsetMs += 40_000; // past the 30 s orphan threshold
    await settle();
    await waitFor(() => world.runs.length === 2, 'the orphan to be continued');
    assert.ok(world.runs[1].prompt.includes(f.task_id));
    await settle();
    await new Promise((r) => setTimeout(r, 100));
    assert.equal(world.runs.length, 2, 'continued exactly once');
  });

  it('S21 the run that took queued items dies mid-turn (D10): they are re-delivered, and each is answered once', async () => {
    const { conv, run } = await startWork('Process the invoices');
    brainSays('March', 'queue');
    brainSays('April', 'queue');
    const a = send(conv, 'then do March');
    const b = send(conv, 'then do April');
    await settle();
    world.finish(run);
    await waitFor(() => world.runs.length === 2, 'the queued turn');
    const run2 = world.runs[1];
    assert.ok((await rec()).pendingItems!.every((i) => i.takenRunSeq !== undefined), 'taken, not deleted');
    // The server dies under run2: its executor is gone, the record is requeued by restart.
    engine.signalThreadInterrupt(`pwa-${KEY}-th1`, (await rec()).runSeq);
    run2.outcome.resolve('killed');
    await waitFor(() => !engine.isThreadExecutionInFlight(KEY, 't-1'), 'the executor to be gone');
    await store.updateThread(KEY, 't-1', { status: 'queued' });
    await pumpPwaThreads(KEY, threadDeps);
    await waitFor(() => world.runs.length === 3, 'the re-delivery');
    const p3 = world.runs[2].prompt;
    assert.ok(p3.includes(a.task_id) && p3.includes(b.task_id), 'both taken items re-delivered');
    world.finish(world.runs[2]);
    await waitFor(() => taskState(a.task_id) === 'done' && taskState(b.task_id) === 'done', 'both answered');
    const completions = (id: string) => (db.prepare("SELECT COUNT(*) AS n FROM events WHERE task_id = ? AND kind = 'task.completed'").get(id) as { n: number }).n;
    assert.equal(completions(a.task_id), 1);
    assert.equal(completions(b.task_id), 1);
  });

  it('S22 worker waiting on the operator + "btw how long will it take?" (D2): an Ask — the question stays open', async () => {
    const { conv } = await startWork('Set up the deploy');
    const ask = createInputRequest(db, tenantId, conv, { kind: 'text', prompt: 'Which AWS account?', params: {} });
    assert.equal(taskState(conv), 'awaiting_input');
    brainSays('how long', 'ask');
    const f = send(conv, 'btw how long will it take?');
    assert.equal(taskState(conv), 'awaiting_input', 'nothing was superseded at send');
    await settle();
    await waitFor(() => state(f.task_id) === 'answered', 'the quick answer');
    assert.equal(taskState(conv), 'awaiting_input');
    assert.equal(listInputRequests(db, tenantId, conv).find((r) => r.request_id === ask.request.request_id)!.status, 'pending');
  });

  it('S23 worker waiting + "use the staging account": an Answer — the pending question is answered', async () => {
    const { conv } = await startWork('Set up the deploy');
    const ask = createInputRequest(db, tenantId, conv, { kind: 'text', prompt: 'Which AWS account?', params: {} });
    brainSays('staging', 'answer');
    const f = send(conv, 'use the staging account');
    await settle();
    assert.equal(state(f.task_id), 'answered_input');
    assert.deepEqual(answerInputCalls, [{ taskId: conv, requestId: ask.request.request_id, text: 'use the staging account' }]);
    assert.equal(taskState(f.task_id), 'cancelled', 'the message was used as the answer');
    assert.equal(brainCalls[0].waitingQuestion?.answerable, true);
  });

  it('S24 eight queued messages (D9): no extra record — 5 in the next turn, 3 in the one after, in order', async () => {
    const { conv, run } = await startWork('Write the chapters');
    const ids: string[] = [];
    for (let i = 1; i <= 8; i++) {
      brainSays(`chapter ${i} `, 'queue');
      ids.push(send(conv, `chapter ${i} please`).task_id);
    }
    await settle();
    assert.ok(ids.every((id) => state(id) === 'queued'));
    world.finish(run);
    await waitFor(() => world.runs.length === 2, 'the first batch');
    assert.deepEqual(ids.map((id) => world.runs[1].prompt.includes(id)), [true, true, true, true, true, false, false, false]);
    world.finish(world.runs[1]);
    await waitFor(() => world.runs.length === 3, 'the second batch');
    assert.deepEqual(ids.map((id) => world.runs[2].prompt.includes(id)), [false, false, false, false, false, true, true, true]);
    assert.equal((await store.listThreads(KEY)).length, 1, 'never a second record');
  });

  it('S29 the thread expired before the redirect: a NEW session with the goal, the prior result and the session list', async () => {
    const { conv, run } = await startWork('Refactor the auth module');
    await waitFor(async () => (await rec()).session?.session_id === run.sessionId, 'the session on the record');
    rmSync(sessionResume.claudeSessionPath(run.sessionId, workdirOf(KEY)), { force: true });
    const f = send(conv, 'use JWT instead', 'redirect');
    await settle();
    await waitFor(() => world.runs.length === 2, 'the continued turn');
    const run2 = world.runs[1];
    assert.equal(run2.resumedFrom, undefined, 'nothing to resume: a new session');
    assert.match(run2.prompt, /## Goal\n\[Voice task vi-[0-9a-f]{12}\] Refactor the auth module/);
    assert.match(run2.prompt, /## Prior result/);
    assert.ok(run2.prompt.includes(`claude session ${run.sessionId}`), 'the old session is still named');
    assert.match(run2.prompt, /worker-tee[\\/].*\.out\)/, 'its transcript is gone, so the hint points at the run-output log');
    assert.ok(run2.prompt.includes(f.task_id));
  });

  it('S32 a message names a codex session from the operator\'s own terminal: pa reads ITS rollout and hands the worker a digest', async () => {
    const foreign = '0199aaaa-bbbb-cccc-dddd-eeeeffff0001';
    const day = join(CODEX_SESSIONS, '2026', '11', '14');
    mkdirSync(day, { recursive: true });
    writeFileSync(join(day, `rollout-2026-11-14T09-00-00-${foreign}.jsonl`), [
      JSON.stringify({ timestamp: '2026-11-14T09:00:01Z', type: 'session_meta', payload: { id: foreign, cwd: '/home/user/other-repo' } }),
      JSON.stringify({ timestamp: '2026-11-14T09:01:00Z', type: 'response_item', payload: { type: 'function_call', name: 'shell', arguments: JSON.stringify({ command: ['alembic', 'upgrade', 'head'] }) } }),
      JSON.stringify({ timestamp: '2026-11-14T09:02:00Z', type: 'response_item', payload: { type: 'message', role: 'assistant', content: [{ type: 'output_text', text: 'Half the tables are migrated; invoices remain.' }] } }),
    ].join('\n') + '\n');
    const { run } = await startWork(`continue the migration from codex session ${foreign}`);
    assert.match(run.prompt, /## Sessions named in the message\n/);
    assert.ok(run.prompt.includes(`### codex session ${foreign} — from its own history (`), run.prompt);
    assert.match(run.prompt, /- ran: alembic upgrade head/);
    assert.match(run.prompt, /- said: Half the tables are migrated; invoices remain\./);
    assert.ok(run.prompt.indexOf('## Sessions named in the message') < run.prompt.indexOf('## Your turn'));
  });

  it('S33 a redirect names a session only pa\'s copy still holds: the resumed turn gets it from pa\'s copy, and says the CLI\'s own file was not found', async () => {
    const { conv } = await startWork('Tidy the deploy scripts');
    const lost = 'eeeeeeee-1111-2222-3333-444444444444';
    const tee = join(PA_HOME_DIR, 'logs', 'worker-tee');
    mkdirSync(tee, { recursive: true });
    writeFileSync(join(tee, 'pwa-lane-older.out'), [
      JSON.stringify({ type: 'system', subtype: 'init', session_id: lost }),
      JSON.stringify({ type: 'assistant', message: { content: [{ type: 'tool_use', name: 'Edit', input: { file_path: 'deploy/prod.sh' } }] } }),
    ].join('\n') + '\n');
    send(conv, `use what claude did in session ${lost} instead`, 'redirect');
    await settle();
    await waitFor(() => world.runs.length === 2, 'the continued turn');
    const p = world.runs[1].prompt;
    assert.ok(p.includes(`### claude session ${lost} — from pa's copy of its output (`), p);
    assert.match(p, /its own history file was not found/);
    assert.match(p, /- edited: deploy\/prod\.sh/);
  });

  it('S34 an Ask that names a session is answered with that session read in', async () => {
    const { conv } = await startWork('Plan the release');
    const other = 'ffffffff-1111-2222-3333-444444444444';
    writeFileSync(join(PA_HOME_DIR, 'turn-traces.jsonl'), JSON.stringify({ v: 1, session_id: other, worker: 'agy', ts_end: new Date().toISOString(), duration_ms: 30000, outcome: 'ok', commands: ['npm run build'], files: [], errors: [] }) + '\n');
    brainSays('what did', 'ask');
    const f = send(conv, `what did agy session ${other} get done?`);
    await settle();
    await waitFor(() => state(f.task_id) === 'answered', 'the quick answer');
    assert.match(answerCalls[0].history ?? '', /Sessions the question names:/);
    assert.match(answerCalls[0].history ?? '', /\(trace\):\n.*ran: npm run build/s);
  });

  it('S35 an agy session whose 24 h run log is gone: pa\'s own session copy stands in — named in the list and digested for the next CLI', async () => {
    world.chain = ['agy'];
    const { conv, run } = await startWork('Summarise the contracts');
    // A day later: the run log was deleted; pa's session copy (written by
    // worker-exec at the end of each run) is what remains.
    const tee = join(PA_HOME_DIR, 'logs', 'worker-tee');
    for (const f of readdirSync(tee)) rmSync(join(tee, f));
    const oldRun = join(DIR, 'agy-run.out');
    writeFileSync(oldRun, [
      JSON.stringify({ event: 'step_update', step_update: { step_type: 'tool', state: 'DONE', tool_name: 'view_file', tool_info: { parameters: { AbsolutePath: '/contracts/msa.pdf' } } } }),
      JSON.stringify({ event: 'result', result: { status: 'SUCCESS', response: 'Read the MSA; the renewal clause is 12 months.' } }),
    ].join('\n') + '\n');
    const copy = await sessionCopies.appendSessionCopy({
      worker: 'agy', sessionId: run.sessionId, runId: 'r-old', prompt: '## Your turn\nSummarise the contracts', teePath: oldRun,
      startedAt: new Date(Date.now() - 60_000).toISOString(), endedAt: new Date().toISOString(), outcome: 'ok',
    });
    assert.ok(copy !== undefined && copy.includes('session-copies'));
    world.chain = ['claude'];
    send(conv, 'actually only the renewal terms', 'redirect');
    await settle();
    await waitFor(() => world.runs.length === 2, 'claude to take over');
    const p = world.runs[1].prompt;
    assert.ok(p.includes(`- agy session ${run.sessionId} (history probably at ${copy})`), p);
    assert.ok(p.includes(`### agy session ${run.sessionId} — its latest activity, from pa's copy of its output`), p);
    assert.match(p, /- said: Read the MSA; the renewal clause is 12 months\./);
    assert.match(p, /- looked at: view_file \/contracts\/msa\.pdf/);
  });

  it('S36 a "Redirect now" tap while the engine ticks: one stop, one continued run — the stopped run never retries its old turn', async () => {
    const { conv } = await startWork('Rebuild the search index');
    world.stopDelayMs = 60; // the killed CLI takes a moment to exit
    brainSays('only', 'queue');
    const f = send(conv, 'only the product pages');
    await settle();
    assert.equal(state(f.task_id), 'queued');
    const tap = await fu.act(tenantId, f.task_id, { actionId: 'act-now-36', action: 'redirect_now' });
    assert.equal(tap.ok, true);
    assert.equal(tap.followup?.state, 'redirecting', 'the tap returns at once; the engine finishes the stop');
    // The engine ticks while that stop is still settling.
    await Promise.all([fu.tick(), fu.tick(), fu.tick()]);
    await waitFor(() => world.runs.length === 2, 'the continued run');
    await new Promise((r) => setTimeout(r, 300));
    await fu.tick();
    assert.equal(world.stops.filter((x) => x.killed === 1).length, 1, 'one stop');
    assert.equal(world.runs.length, 2, 'the stopped run never re-dispatched its old turn beside the correction');
    assert.ok(world.runs[1].prompt.indexOf('[From the operator, about the work in progress') >= 0);
  });

  it('S37 a redirect whose conversation has no live record: the correction becomes the new record itself — nothing is stopped', async () => {
    const { conv, run } = await startWork('Draft the newsletter');
    await store.cancelOneThread(KEY, 't-1'); // the lane record is gone; the ledger task still runs
    world.stop(run.resource, run.dispatchId);
    await waitFor(() => run.settled, 'the cancelled run to end');
    await waitFor(() => !engine.isThreadExecutionInFlight(KEY, 't-1'), 'its executor to exit');
    const stopsBefore = world.stops.length;
    const f = send(conv, 'use the spring theme', 'redirect');
    await settle();
    await waitFor(() => world.runs.length === 2, 'the minted record to run');
    assert.equal(world.stops.length, stopsBefore, 'nothing was stopped');
    assert.ok(world.runs[1].prompt.includes(f.task_id));
    assert.ok(['redirected', 'picked_up'].includes(state(f.task_id) ?? ''));
  });

  it('S38 a run that outlived a server restart (no executor here; restart adoption watches it): the redirect stops it once and leaves the continuation to the watcher', async () => {
    // A record left running by the previous server process: no executor in
    // this process, its worker still alive (a fake run not driven by the
    // executor), restart adoption watching it.
    const root = createTask(db, tenantId, { source: 'text', requestText: 'Crawl the partner sites' });
    transitionTask(db, tenantId, root.task_id, 'routed', { eventKind: 'task.routed', routedTo: KEY });
    transitionTask(db, tenantId, root.task_id, 'running', { eventKind: 'task.progress', eventPayload: { step: 'started' } });
    const created = await store.createThread(KEY, {
      title: 'crawl', goal: `[Voice task ${root.task_id}] Crawl the partner sites`, workdir: workdirOf(KEY),
      voiceTaskIds: [root.task_id], conversationId: root.task_id,
    });
    assert.ok(created.ok && created.thread.status === 'running');
    const runSeq = await store.bumpRunSeq(KEY, created.thread.id);
    await store.updateThread(KEY, created.thread.id, { runState: { runSeq: runSeq!, phase: 'worker-started', since: new Date().toISOString(), dispatchId: 'dsp-detached' } });
    const detached: FakeRun = {
      n: 99, resource: `pwa-${KEY}-th${created.thread.n}`, worker: 'claude', sessionId: randomUUID(), dispatchId: 'dsp-detached',
      prompt: '', hops: [], voiceTaskIds: [root.task_id], outcome: deferred(), settled: false, killed: false,
    };
    world.runs.push(detached);
    watchedRecs.add(`${KEY}/${created.thread.id}`);
    assert.equal(engine.isThreadExecutionInFlight(KEY, created.thread.id), false);

    const f = send(root.task_id, 'skip the staging partners', 'redirect');
    await settle();
    await new Promise((r) => setTimeout(r, 150));
    await fu.tick();
    assert.deepEqual(world.stops.map((x) => [x.dispatchId, x.killed]), [['dsp-detached', 1]]);
    assert.equal(state(f.task_id), 'redirected');
    assert.equal(world.runs.length, 1, 'no refire beside the watcher');
    const item = (await store.getThread(KEY, created.thread.id))?.pendingItems?.find((i) => i.id === f.task_id);
    assert.equal(item?.kind, 'redirect', 'the correction waits on the record for the watcher\'s re-dispatch');
  });

  it('S39 orphaned records belong to the lane reconciler when it runs: the engine does not refire them', async () => {
    const { conv } = await startWork('Sync the calendars');
    fireBlocked = true;
    const f = send(conv, 'only work calendars', 'redirect');
    await settle();
    await waitFor(() => !engine.isThreadExecutionInFlight(KEY, 't-1'), 'the stopped executor to exit');
    fireBlocked = false;
    engineOwnsOrphans = false;
    fu = createFollowupEngine(makeFollowupDeps());
    clockOffsetMs += 40_000; // past the 30 s orphan threshold — only ownership stops it
    await settle();
    await new Promise((r) => setTimeout(r, 100));
    assert.equal(world.runs.length, 1, 'left to the reconciler (lane-reconcile A3 re-dispatches it with its items)');
    assert.equal(state(f.task_id), 'redirected');
  });

  it('S40 a bare id that is no session (an order number) is not reported as one', async () => {
    const { run } = await startWork('refund order 3fa85f64-5717-4562-b3fc-2c963f66afa6 please');
    assert.doesNotMatch(run.prompt, /## Sessions named in the message/, 'an order number is not a session');
  });

  it('S40b an id the operator calls a CLI session is reported even when it is found nowhere', async () => {
    const { run } = await startWork('continue from codex session 3fa85f64-5717-4562-b3fc-2c963f66afa7');
    assert.match(run.prompt, /### codex session 3fa85f64-5717-4562-b3fc-2c963f66afa7 — not found/);
  });

  it('S41 v2 switched off with follow-ups still undecided: each is released to ordinary placement once; ones on a record are left to it', async () => {
    const { conv } = await startWork('Prepare the board deck');
    brainSays('appendix', 'queue');
    const queued = send(conv, 'add an appendix');
    await settle();
    assert.equal(state(queued.task_id), 'queued');
    const undecided = send(conv, 'and a cover page'); // never decided: the engine is "off" from here
    const voiceUndecided = send(conv, '(voice)', 'auto', 'voice');
    const viDir = join(PA_HOME_DIR, 'voice-inbox');
    const n = await releaseUndecidedFollowups(db, { voiceInboxDir: viDir, inboxTopic: '0_1', log: () => {} });
    assert.equal(n, 2);
    assert.equal(state(undecided.task_id), 'released');
    assert.equal(state(voiceUndecided.task_id), 'released', 'a voice one still transcribing gets its entry, as an ordinary voice message does');
    assert.equal(state(queued.task_id), 'queued', 'its item on the record is delivered by the record');
    const lines = readdirSync(viDir).filter((f) => f.startsWith('route-queue'))
      .flatMap((f) => readFileSync(join(viDir, f), 'utf8').trim().split('\n')).filter((l) => l !== '');
    assert.deepEqual(lines.map((l) => (JSON.parse(l) as { task_id: string }).task_id).sort(), [undecided.task_id, voiceUndecided.task_id].sort());
    assert.equal(await releaseUndecidedFollowups(db, { voiceInboxDir: viDir, inboxTopic: '0_1', log: () => {} }), 0, 'exactly once');
  });

  it('S42 an Ask right after a switch to another CLI describes the run going on NOW, not the previous CLI\'s older session', async () => {
    world.chain = ['codex'];
    const { conv } = await startWork('Audit the payment flows');
    world.chain = ['claude'];
    world.suppressSessionIds = true; // claude has not reported its session yet
    send(conv, 'only the refunds path', 'redirect');
    await settle();
    await waitFor(() => world.runs.length === 2 && world.runs[1].worker === 'claude', 'claude to take over');
    brainSays('status', 'ask');
    const f = send(conv, 'status?');
    await settle();
    await waitFor(() => state(f.task_id) === 'answered', 'the quick answer');
    assert.match(answerCalls[0].history ?? '', /claude run 2/, 'the evidence is the run going on now');
    assert.doesNotMatch(answerCalls[0].history ?? '', /codex run 1|pytest -k run1/, 'never the previous CLI\'s session');
  });

  it('S43 an Ask the brain decided whose answer cannot be delivered gets three tries, then says so', async () => {
    const { conv } = await startWork('Reconcile the invoices');
    brainSays('how far', 'ask');
    glanceFails = true;
    const f = send(conv, 'how far along?');
    await settle();
    assert.equal(state(f.task_id), 'answering');
    for (let i = 0; i < 3; i++) {
      clockOffsetMs += 160_000; // the answer lease (60 s budget + 90 s) expires
      await fu.tick();
    }
    assert.equal(answerCalls.length, 3, 'three tries — the deciding step does not use one up');
    assert.equal(state(f.task_id), 'failed');
    assert.equal(getFollowup(db, tenantId, f.task_id)!.last_error, 'the answer could not be delivered');
  });

  it('S44 a CLI that never reports a session: the queued message still reaches the next turn, beside the goal and its answer', async () => {
    world.suppressSessionIds = true;
    const root = createTask(db, tenantId, { source: 'text', requestText: 'List the open invoices' });
    transitionTask(db, tenantId, root.task_id, 'routed', { eventKind: 'task.routed', routedTo: KEY });
    mkdirSync(workdirOf(KEY), { recursive: true });
    const created = await store.createThread(KEY, {
      title: 'invoices', goal: `[Voice task ${root.task_id}] List the open invoices`, workdir: workdirOf(KEY),
      voiceTaskIds: [root.task_id], conversationId: root.task_id, startQueued: true,
    });
    assert.ok(created.ok);
    await pumpPwaThreads(KEY, threadDeps);
    await waitFor(() => world.runs.length === 1, 'the first run');
    await waitFor(async () => (await rec())?.runState?.dispatchId !== undefined, 'its dispatch id');
    brainSays('overdue', 'queue');
    const f = send(root.task_id, 'and flag the overdue ones');
    await settle();
    assert.equal(state(f.task_id), 'queued');
    world.finish(world.runs[0]);
    await waitFor(() => world.runs.length === 2, 'the next turn');
    const p = world.runs[1].prompt;
    assert.equal(world.runs[1].resumedFrom, undefined, 'nothing to resume');
    assert.match(p, /## Goal\n\[Voice task vi-[0-9a-f]{12}\] List the open invoices/);
    assert.match(p, /## Prior result\nanswer from claude/, 'what the record already answered');
    assert.ok(p.includes(`[Voice task ${f.task_id}] and flag the overdue ones`), 'the message is delivered, not lost');
  });

  it('S45 a message into a conversation whose record is still waiting to start: its first turn carries both the goal and the message', async () => {
    const root = createTask(db, tenantId, { source: 'text', requestText: 'Book the venue' });
    transitionTask(db, tenantId, root.task_id, 'routed', { eventKind: 'task.routed', routedTo: KEY });
    mkdirSync(workdirOf(KEY), { recursive: true });
    const created = await store.createThread(KEY, {
      title: 'venue', goal: `[Voice task ${root.task_id}] Book the venue`, workdir: workdirOf(KEY),
      voiceTaskIds: [root.task_id], conversationId: root.task_id, startQueued: true,
    });
    assert.ok(created.ok);
    // Not pumped yet (the lane is at capacity): the conversation is busy.
    brainSays('garden', 'queue');
    const f = send(root.task_id, 'prefer one with a garden');
    fireBlocked = true; // keep the record from starting inside settle()
    await settle();
    assert.equal(state(f.task_id), 'queued');
    assert.equal(world.runs.length, 0);
    fireBlocked = false;
    await pumpPwaThreads(KEY, threadDeps);
    await waitFor(() => world.runs.length === 1, 'the first run');
    const p = world.runs[0].prompt;
    assert.match(p, /## Goal\n\[Voice task vi-[0-9a-f]{12}\] Book the venue/);
    assert.match(p, /the goal has not been answered: do it first, then the new message/);
    assert.ok(p.includes(`[Voice task ${f.task_id}] prefer one with a garden`));
  });

  it('S46 a delivered message whose task never showed as started is picked up, never delivered twice', async () => {
    const { conv, run } = await startWork('Clean the mailing list');
    brainSays('bounced', 'queue');
    const f = send(conv, 'and drop the bounced addresses');
    await settle();
    world.skipStamp = true;
    world.skipClose = true;
    // The turns here deliberately never close their tasks. The settle hook's
    // close-resume (a separate, correct mechanism) would answer that with its
    // own nudge and auto-rescue turns, which are not deliveries of the message
    // — and whether they land inside the closing wait is only a matter of
    // speed. A tracked run owning the tasks keeps that hook out of this
    // delivery-only scenario.
    _setPwaThreadAdapterLiveTrackedForTest(async () => new Set<string>([conv, f.task_id]));
    try {
      world.finish(run);
      await waitFor(() => world.runs.length === 2, 'the next turn');
      world.finish(world.runs[1]);
      await waitFor(async () => (await rec()).status === 'done', 'the turn to settle');
      await settle();
      assert.equal(taskState(f.task_id), 'received', 'the stamp never landed');
      assert.equal(state(f.task_id), 'picked_up');
      await settle();
      await new Promise((r) => setTimeout(r, 100));
      assert.equal(world.runs.length, 2, 'delivered once');
    } finally {
      _setPwaThreadAdapterLiveTrackedForTest(undefined);
    }
  });

  it('S47 a conversation placed on another channel\'s lane after the message was sent: released to ordinary placement, never stuck', async () => {
    const root = createTask(db, tenantId, { source: 'text', requestText: 'Check the shipment' });
    transitionTask(db, tenantId, root.task_id, 'routed', { eventKind: 'task.routed', routedTo: '-1001234567890_77' });
    const f = send(root.task_id, 'and the customs form');
    await settle();
    assert.equal(state(f.task_id), 'released');
    assert.deepEqual(releaseCalls, [f.task_id]);
  });

  it('S48 "Ask instead" tapped while the engine is placing the message as After this: one outcome, never both an answer and a delivery', async () => {
    const { conv, run } = await startWork('Audit the vendor contracts');
    brainSays('renew', 'queue');
    const f = send(conv, 'which ones renew this month?');
    placeDelayMs = 300; // the engine is slow to place it
    const ticking = fu.tick();
    // Tap while the engine is placing it as After this.
    await waitFor(() => placingStarted, 'the engine to start placing it', 5_000);
    assert.equal(state(f.task_id), 'decided');
    const tap = await fu.act(tenantId, f.task_id, { actionId: 'act-ask-48', action: 'make', to: 'ask' });
    await ticking;
    await settle();
    await waitFor(() => ['answered', 'queued'].includes(state(f.task_id) ?? ''), 'one outcome');
    const items = ((await rec()).pendingItems ?? []).filter((i) => i.id === f.task_id);
    if (state(f.task_id) === 'answered') {
      assert.equal(tap.ok, true);
      assert.equal(items.length, 0, 'answered as an Ask — never also queued for the worker');
    } else {
      assert.equal(tap.ok, false, 'the tap lost the race and says so');
      assert.equal(items.length, 1);
    }
    world.finish(run);
    await new Promise((r) => setTimeout(r, 200));
    const deliveries = world.runs.filter((r) => r.prompt.includes(f.task_id)).length;
    assert.equal(deliveries, state(f.task_id) === 'answered' ? 0 : 1);
  });

  it('S49 "Redirect now" tapped while the engine is placing the message as After this: it goes in as the correction, framed as one', async () => {
    const { conv } = await startWork('Migrate the search cluster');
    brainSays('rollback', 'queue');
    const f = send(conv, 'add a rollback plan first');
    placeDelayMs = 300;
    const ticking = fu.tick();
    await waitFor(() => placingStarted, 'the engine to start placing it', 5_000);
    const tap = await fu.act(tenantId, f.task_id, { actionId: 'act-now-49', action: 'redirect_now' });
    assert.equal(tap.ok, true);
    await ticking;
    placeDelayMs = 0;
    await settle();
    await waitFor(() => world.runs.length === 2, 'the continued run');
    assert.ok(world.runs[1].prompt.indexOf('[From the operator, about the work in progress') >= 0, 'delivered as the correction, not as an after-this message');
    assert.ok(world.runs[1].prompt.includes(f.task_id));
    assert.equal(world.stops.filter((x) => x.killed === 1).length, 1);
  });

  it('S50 a slow brain (0.8 s on the first message): it reads "deciding" meanwhile, holds a 30 s budget with a lease beyond it, and a later, quickly-decided message never overtakes it', async () => {
    const { conv, run } = await startWork('Prepare the quarterly numbers');
    brainDelays.push({ match: 'margins', ms: 800 });
    brainSays('margins', 'queue');
    brainSays('chart', 'queue');
    const slow = send(conv, 'include the margins');
    const fast = send(conv, 'and a chart');
    const ticking = fu.tick();
    await waitFor(() => state(slow.task_id) === 'deciding', 'the slow decision in progress', 2_000);
    const row = getFollowup(db, tenantId, slow.task_id)!;
    assert.ok(Date.parse(row.lease_until!) - now() >= 60_000 - 1_000, 'the lease outlives the 30 s budget (+30 s)');
    await ticking;
    await settle();
    assert.deepEqual(brainBudgets, [30_000, 30_000], 'each decision gets the full default budget');
    assert.deepEqual([state(slow.task_id), state(fast.task_id)], ['queued', 'queued']);
    world.finish(run);
    await waitFor(() => world.runs.length === 2, 'the next turn');
    const p = world.runs[1].prompt;
    assert.ok(p.indexOf(slow.task_id) < p.indexOf(fast.task_id), 'send order kept, whatever the decision time');
  });

  it('S51 a slow answer writer (1 s): the Ask reads "answering" with a 60 s budget and a lease beyond it; the run is never touched', async () => {
    const { conv, run } = await startWork('Load the new price list');
    answerDelayMs = 1_000;
    brainSays('loaded', 'ask');
    const f = send(conv, 'how many rows loaded so far?');
    const ticking = settle();
    await waitFor(() => state(f.task_id) === 'answering', 'the answer being written', 2_000);
    const row = getFollowup(db, tenantId, f.task_id)!;
    assert.ok(Date.parse(row.lease_until!) - now() >= 150_000 - 1_000, 'the lease outlives the 60 s budget and the completion script');
    await ticking;
    await waitFor(() => state(f.task_id) === 'answered', 'the answer');
    assert.deepEqual(answerBudgets, [30_000]);
    assert.equal(run.settled, false);
    assert.equal(world.stops.length, 0);
  });

  /** Codex does the first turn; claude takes over on a redirect — two CLI sessions in one conversation. */
  async function twoSessionConversation(): Promise<string> {
    world.chain = ['codex'];
    const { conv } = await startWork('Audit the payment flows');
    world.chain = ['claude'];
    send(conv, 'only the refunds path', 'redirect');
    await settle();
    await waitFor(() => world.runs.length === 2 && world.runs[1].worker === 'claude', 'claude to take over');
    await waitFor(async () => ((await rec()).lineage ?? []).length >= 2, 'both sessions in the lineage');
    return conv;
  }

  it('S52 tier 1 answers from an earlier turn of the conversation record: no deep search', async () => {
    askThreadOverride = {
      context: () => ({ history: '### Turn 1 · 2026-11-30T08:00:00Z\nRequest: where do assets go?\nAnswer:\nThe staging bucket is vi-assets-7.', prior: [] }),
      record: () => {},
    };
    fu = createFollowupEngine(makeFollowupDeps());
    const { conv } = await startWork('Load the new price list');
    brainSays('bucket', 'ask');
    const f = send(conv, '[deep] which bucket did we pick?');
    await settle();
    await waitFor(() => state(f.task_id) === 'answered', 'the quick answer');
    assert.equal(answerCalls.length, 1);
    assert.equal(answerCalls[0].deep, undefined);
    assert.match(glanceCalls[0].summary, /vi-assets-7/);
  });

  it('S53 the answer lives only in an earlier CLI session: tier 3 finds it, answers from it, names the source', async () => {
    const conv = await twoSessionConversation();
    brainSays('pytest', 'ask');
    const stopsBefore = world.stops.length;
    const f = send(conv, '[deep] which pytest filter did the earlier run use?');
    await settle();
    await waitFor(() => state(f.task_id) === 'answered', 'the deep answer');
    assert.equal(answerCalls.length, 2);
    assert.equal(answerCalls[0].deep, undefined);
    assert.match(answerCalls[1].deep!.text, /pytest -k run1/);
    assert.match(answerCalls[1].deep!.text, /codex session/);
    assert.equal(answerBudgets[0], 30_000);
    // SPEC deviation: §3.2/§4 give the second pass `budget - elapsed` (<= 60 s); §5's `<= 30_000` contradicts them.
    assert.ok(answerBudgets[1] <= 60_000 && answerBudgets[1] >= 10_000);
    assert.equal(glanceCalls[0].summary, 'It ran pytest -k run1.');
    const stored = JSON.parse(getFollowup(db, tenantId, f.task_id)!.answer_json!) as { source: string };
    assert.equal(stored.source, 'From the earlier sessions of this conversation');
    assert.equal(world.stops.length, stopsBefore, 'the Ask never touches the run');
  });

  it('S54 a failing deep pass falls back to the first answer and its source line', async () => {
    const conv = await twoSessionConversation();
    deepAnswerThrows = true;
    brainSays('pytest', 'ask');
    const f = send(conv, '[deep] which pytest filter did the earlier run use?');
    await settle();
    await waitFor(() => state(f.task_id) === 'answered', 'the fallback answer');
    assert.equal(answerCalls.length, 2);
    assert.equal(glanceCalls[0].summary, NOT_FOUND);
    const stored = JSON.parse(getFollowup(db, tenantId, f.task_id)!.answer_json!) as { source: string };
    assert.equal(stored.source, 'From the progress log');
  });

  it('S55 deepSearch collects every record and worker, and never rejects', async () => {
    const conv = await twoSessionConversation();
    const res = await fu.deepSearch(tenantId, conv, 'pytest npm test');
    assert.ok(res !== undefined);
    assert.match(res.text, /pytest -k run1/);
    assert.match(res.text, /npm test -- run2/);
    deepReadThrows = true;
    const res2 = await fu.deepSearch(tenantId, conv, 'pytest npm test');
    assert.ok(res2 === undefined || !/pytest -k run1/.test(res2.text));
  });

  it('S56 deepSearch leaves the asking task out by its id, even when the question text differs from the stored words', async () => {
    const conv = await twoSessionConversation();
    const f = send(conv, 'zzqmark which pytest filter', 'ask'); // not yet answered, so still a visible turn
    const withText = await fu.deepSearch(tenantId, conv, 'zzqmark pytest filter please');
    const withId = await fu.deepSearch(tenantId, conv, 'zzqmark pytest filter please', f.task_id);
    assert.ok(withId !== undefined);
    assert.ok(!/zzqmark/.test(withId.text), 'the asking message is not searched');
    assert.ok(withText !== undefined && /zzqmark/.test(withText.text), 'without the id the message matches its own words');
  });

  it('S26 voice follow-up: decided only once the transcript exists', async () => {
    const { conv } = await startWork('Sort the photos');
    brainSays('by date', 'queue');
    const f = send(conv, '(voice recording)', 'auto', 'voice');
    await settle();
    assert.equal(state(f.task_id), 'new', 'no words yet — nothing decided');
    db.prepare("UPDATE tasks SET request_text = ?, transcript = ? WHERE task_id = ?").run('sort them by date', 'sort them by date', f.task_id);
    transitionTask(db, tenantId, f.task_id, 'received', { eventKind: 'task.transcribed' });
    await settle();
    assert.equal(state(f.task_id), 'queued');
  });

  it('S27 a duplicate register (client retry) is one follow-up', async () => {
    const { conv } = await startWork('Sort the photos');
    const f = send(conv, 'and tag faces');
    const again = fu.register({ tenantId, taskId: f.task_id, conversationId: conv, requested: 'auto' });
    assert.equal(again.seq, getFollowup(db, tenantId, f.task_id)!.seq);
    assert.equal(listConversationFollowups(db, tenantId, conv).length, 1);
  });

  it('S30 "thanks": an acknowledgement — ✓, nothing else happens', async () => {
    const { conv } = await startWork('Sort the photos');
    brainSays('thanks', 'ask');
    const f = send(conv, 'thanks!');
    await settle();
    await waitFor(() => state(f.task_id) === 'answered', 'the ack');
    assert.equal((JSON.parse(getFollowup(db, tenantId, f.task_id)!.answer_json!) as { ack: boolean }).ack, true);
    assert.equal(world.stops.length, 0);
  });

  it('S60 turn parts: a brain-routed status check is a line, an operator-picked Ask a part, thanks an ack (answer_json.channel)', async () => {
    const { conv } = await startWork('Migrate the billing tables');
    brainSays('how far', 'ask');
    brainSays('thanks', 'ask');
    const line = send(conv, '[parts] how far along is it?');
    const part = send(conv, '[parts] which tables does the migration touch?', 'ask');
    const ack = send(conv, 'thanks!');
    await settle();
    await waitFor(() => [line, part, ack].every((f) => state(f.task_id) === 'answered'), 'all three answers');
    const channel = (f: TaskRow) => (JSON.parse(getFollowup(db, tenantId, f.task_id)!.answer_json!) as { channel: string }).channel;
    assert.deepEqual([channel(line), channel(part), channel(ack)], ['line', 'part', 'ack']);
    assert.equal(world.stops.length, 0);
  });

  it('S61 a redirect is ONE turn with the work it changes: the item task is stamped running, one turn marker joins both, one close covers the message', async () => {
    const ops: Array<{ op: string; taskIds?: string[] }> = [];
    const paSurface = threadDeps.laneDeps.pa as unknown as Record<string, unknown>;
    paSurface.recordConversationOps = (o: Array<{ op: string; taskIds?: string[] }>) => {
      ops.push(...o);
      return (conversationEvents as unknown as { recordConversationOps: (x: unknown, d: unknown) => unknown }).recordConversationOps(o, { repoRoot: REPO_ROOT });
    };
    paSurface.oneTurnContract = steerCompose.oneTurnContract;
    const { conv } = await startWork('Draft the launch email');
    world.skipClose = true;
    const f = send(conv, 'also add a pricing table', 'redirect');
    await settle();
    await waitFor(() => world.runs.length === 2, 'the continued run');
    assert.deepEqual(ops.filter((o) => o.op === 'turn').map((o) => o.taskIds), [[conv, f.task_id]]);
    assert.ok(world.runs[1].prompt.includes(steerCompose.oneTurnContract([conv, f.task_id])));
    const marked = (id: string): boolean => {
      const rows = db.prepare("SELECT payload_json FROM events WHERE task_id = ? AND kind = 'task.progress'").all(id) as Array<{ payload_json: string | null }>;
      return rows.some((r) => {
        try {
          const p = JSON.parse(r.payload_json ?? '{}') as { turn_group?: unknown; turn_tasks?: unknown };
          return typeof p.turn_group === 'string' && JSON.stringify(p.turn_tasks) === JSON.stringify([conv, f.task_id]);
        } catch { return false; }
      });
    };
    await waitFor(() => marked(conv) && marked(f.task_id), 'the turn marker on both tasks');
    // The dispatch itself stamped the item task running (the lane stamp carries
    // worker_resource); the fake worker's own "started" telemetry must not be
    // what made the marker possible, since a real worker starts much later.
    const fProgress = db.prepare("SELECT payload_json FROM events WHERE task_id = ? AND kind = 'task.progress' ORDER BY event_id").all(f.task_id) as Array<{ payload_json: string | null }>;
    assert.ok(fProgress.some((r) => (JSON.parse(r.payload_json ?? '{}') as { worker_resource?: unknown }).worker_resource === 'pwa-0_5-th1'), 'the dispatch stamped the item task running');
    const env: Record<string, string> = {};
    for (const [k, v] of Object.entries(process.env)) if (v !== undefined && !k.startsWith('PA_WORKER_') && !k.startsWith('PA_ROUTING_')) env[k] = v;
    const res = spawnSync(resolvePythonCommand(), [
      join(REPO_ROOT, 'projects/voice-inbox/scripts/task_complete.py'),
      '--task', conv, '--summary', 'Drafted the launch email with a pricing table.', '--short', 'Drafted, with pricing.', '--covers', f.task_id,
    ], {
      env: { ...env, PA_HOME: PA_HOME_DIR, PA_WORKER_DISPATCH_ID: world.runs[1].dispatchId, PA_NOTIFY_DISABLED: '1', PA_ATTENTION_LOG: join(DIR, 'attention.jsonl') },
      encoding: 'utf8',
    });
    assert.equal(res.status, 0, `${res.stdout}${res.stderr}`);
    assert.equal(taskState(conv), 'done');
    assert.equal(taskState(f.task_id), 'done');
    world.finish(world.runs[1]);
  });

  it('S62 a widened Ask whose reader fell back to the legacy answerer and cannot answer re-queues as After this (needs work)', async () => {
    const { conv } = await startWork('Draft the launch email');
    // Evidence materialization fails (rootDir sits under a plain file), so the reader falls back to the legacy answerer.
    writeFileSync(join(DIR, 'plainfile'), 'x');
    const reader = { answer: async () => { throw new Error('unused'); }, evidence: { rootDir: join(DIR, 'plainfile', 'ae'), filesDir: join(DIR, 'files'), repoRoot: REPO_ROOT, paHomeDir: PA_HOME_DIR, redact: (s: string) => s, denyGlobs: [] as string[] }, budgetMs: 60_000 };
    fu = createFollowupEngine({ ...makeFollowupDeps(), reader } as unknown as FollowupEngineDeps);
    brainSays('[deep] what is the staging bucket', 'ask');
    const f = send(conv, '[deep] what is the staging bucket for the new report?');
    await settle();
    await fu.idle();
    await settle();
    const row = getFollowup(db, tenantId, f.task_id)!;
    assert.equal(row.kind, 'queue');
    assert.equal(row.reason, 'needs work');
    assert.equal(row.decided_by, 'brain');
    assert.notEqual(row.state, 'answered');
    assert.equal(glanceCalls.length, 0, 'no not-found line was posted as the answer');
  });

  it('S63 the routing brain gets widened criteria only with the reading agent', async () => {
    const { conv } = await startWork('Draft the launch email');
    const reader = { answer: async () => { throw new Error('unused'); }, evidence: { rootDir: join(DIR, 'ae'), filesDir: join(DIR, 'files'), repoRoot: REPO_ROOT, paHomeDir: PA_HOME_DIR, redact: (s: string) => s, denyGlobs: [] as string[] }, budgetMs: 60_000 };
    const cases: Array<[Record<string, unknown>, boolean]> = [[{ reader }, true], [{}, false]];
    for (const [i, [deps, expected]] of cases.entries()) {
      fu = createFollowupEngine({ ...makeFollowupDeps(), ...deps } as unknown as FollowupEngineDeps);
      brainSays('note-' + i, 'queue');
      send(conv, 'note-' + i + ' for later');
      await settle();
      const last = brainCalls[brainCalls.length - 1];
      assert.equal(last.widened, expected ? true : undefined);
      if (!expected) assert.ok(!('widened' in last));
    }
  });

  it('S31 the conversation stopped being busy before the message was looked at: released to ordinary placement', async () => {
    const { conv, run } = await startWork('Sort the photos');
    const f = send(conv, 'and make an album');
    world.finish(run);
    await waitFor(() => taskState(conv) === 'done', 'the work to finish');
    await settle();
    assert.equal(state(f.task_id), 'released');
    assert.deepEqual(releaseCalls, [f.task_id]);
  });

  it('a queued message keeps the conversation busy: a later message lines up behind it, never overtakes it', async () => {
    const { conv, run } = await startWork('Draft the plan');
    brainSays('budget', 'queue');
    const a = send(conv, 'add a budget');
    await settle();
    // The work finishes but the queued message has not been picked up yet.
    world.finish(run);
    await waitFor(() => world.runs.length === 2, 'the queued turn');
    brainSays('timeline', 'queue');
    const b = send(conv, 'and a timeline');
    await settle();
    assert.equal(state(b.task_id), 'queued', 'still a follow-up, not released');
    assert.ok(state(a.task_id) === 'picked_up');
  });

  // --- answered while parked (S64–S69, 2026-12-01) -----------------------------------------
  // The running reply closed a waiting message through the REAL
  // `task_complete.py --covers` (brief 01): the message must leave the queue,
  // never start a turn of its own, and read as answered by that reply.

  /** Close `conv` through the REAL completion script the way a worker does
   *  (the S61 spawnSync env block), optionally covering a waiting message. */
  function closeThroughScript(conv: string, opts: { covers?: string; summary: string; short: string; next: string; dispatchId: string }): number | null {
    const env: Record<string, string> = {};
    for (const [k, v] of Object.entries(process.env)) if (v !== undefined && !k.startsWith('PA_WORKER_') && !k.startsWith('PA_ROUTING_')) env[k] = v;
    const res = spawnSync(resolvePythonCommand(), [
      join(REPO_ROOT, 'projects/voice-inbox/scripts/task_complete.py'),
      '--task', conv,
      ...(opts.covers !== undefined ? ['--covers', opts.covers] : []),
      '--summary', opts.summary,
      '--short', opts.short,
      '--next', opts.next,
    ], {
      env: { ...env, PA_HOME: PA_HOME_DIR, PA_WORKER_DISPATCH_ID: opts.dispatchId, PA_NOTIFY_DISABLED: '1', PA_ATTENTION_LOG: join(DIR, 'attention.jsonl') },
      encoding: 'utf8',
    });
    return res.status;
  }

  /** The newest `task.completed` payload of one task. */
  function newestCompletedPayload(taskId: string): Record<string, unknown> {
    const row = db.prepare("SELECT payload_json FROM events WHERE task_id = ? AND kind = 'task.completed' ORDER BY event_id DESC LIMIT 1").get(taskId) as { payload_json: string | null };
    return JSON.parse(row.payload_json ?? '{}') as Record<string, unknown>;
  }

  it('S64 answered while parked (the tick path): the reply that was running closes the waiting message', async () => {
    const { conv, run } = await startWork('Explain the older copy of the app');
    brainSays('uninstalled', 'queue');
    const f = send(conv, 'I uninstalled the old app');
    await settle();
    assert.equal(state(f.task_id), 'queued');
    assert.deepEqual((await rec()).pendingItems!.map((i) => [i.id, i.takenRunSeq]), [[f.task_id, undefined]], 'the item waits, untaken');
    world.skipClose = true;
    const status = closeThroughScript(conv, {
      covers: f.task_id,
      summary: 'Both are answered: the older copy was the first install; uninstalling it was right.',
      short: 'Answered together.',
      next: 'Open any app with a text box.',
      dispatchId: run.dispatchId,
    });
    assert.equal(status, 0, 'the real completion script closed the conversation');
    assert.equal(taskState(conv), 'done');
    assert.equal(taskState(f.task_id), 'done', 'the covered message is done alongside the reply');
    const payload = newestCompletedPayload(f.task_id) as { answered_in?: unknown; covered_while_parked?: unknown };
    assert.equal(payload.answered_in, conv);
    assert.equal(payload.covered_while_parked, true);
    assert.equal((db.prepare('SELECT next_action FROM conversation_meta WHERE conversation_id = ?').get(conv) as { next_action: string }).next_action, 'Open any app with a text box.');
    await fu.tick();
    assert.equal(state(f.task_id), 'covered', 'the engine retired the row');
    assert.equal(getFollowup(db, tenantId, f.task_id)!.target_task, conv);
    assert.deepEqual((await rec()).pendingItems ?? [], [], 'the item left the record');
    world.finish(run);
    await waitFor(async () => (await rec()).status === 'done', 'the record to settle');
    await new Promise((r) => setTimeout(r, 1500));
    assert.equal(world.runs.length, 1, 'the waiting message NEVER became a turn');
    assert.equal(world.stops.length, 0);
  });

  it('S65 the race: the run ends before any tick, the settle hook retires the message', async () => {
    const { conv, run } = await startWork('Explain the older copy of the app');
    brainSays('uninstalled', 'queue');
    const f = send(conv, 'I uninstalled the old app');
    await settle();
    assert.equal(state(f.task_id), 'queued');
    world.skipClose = true;
    const status = closeThroughScript(conv, {
      covers: f.task_id,
      summary: 'Both are answered: the older copy was the first install; uninstalling it was right.',
      short: 'Answered together.',
      next: 'Open any app with a text box.',
      dispatchId: run.dispatchId,
    });
    assert.equal(status, 0, `${status}`);
    world.finish(run);
    await waitFor(async () => (await rec()).status === 'done', 'the record to settle');
    await new Promise((r) => setTimeout(r, 1500));
    assert.equal(world.runs.length, 1, 'the waiting message never became a turn');
    assert.equal(state(f.task_id), 'covered', 'the settle hook retired it');
    assert.equal(getFollowup(db, tenantId, f.task_id)!.target_task, conv);
    assert.deepEqual((await rec()).pendingItems ?? [], [], 'no waiting item is left');
  });

  it('S66 control: a close WITHOUT --covers still delivers the waiting message as its own turn', async () => {
    const { conv, run } = await startWork('Explain the older copy of the app');
    brainSays('uninstalled', 'queue');
    const f = send(conv, 'I uninstalled the old app');
    await settle();
    assert.equal(state(f.task_id), 'queued');
    world.skipClose = true;
    const status = closeThroughScript(conv, {
      summary: 'The older copy was the first install.',
      short: 'Explained.',
      next: 'Open any app with a text box.',
      dispatchId: run.dispatchId,
    });
    assert.equal(status, 0, `${status}`);
    world.finish(run);
    await waitFor(() => world.runs.length === 2, 'the waiting message as its own turn');
    const run2 = world.runs[1];
    assert.match(run2.prompt, /\[Sent by the operator while you were working/);
    assert.ok(run2.prompt.includes(`[Voice task ${f.task_id}]`));
    await fu.tick();
    assert.equal(state(f.task_id), 'picked_up', 'only an answered-while-parked task is taken off the record');
  });

  it('S67 a covered message has no actions: every tap answers 409 already answered with the reply above', async () => {
    const { conv, run } = await startWork('Explain the older copy of the app');
    brainSays('uninstalled', 'queue');
    const f = send(conv, 'I uninstalled the old app');
    await settle();
    world.skipClose = true;
    assert.equal(closeThroughScript(conv, {
      covers: f.task_id,
      summary: 'Both are answered.',
      short: 'Answered together.',
      next: 'Open any app with a text box.',
      dispatchId: run.dispatchId,
    }), 0);
    await fu.tick();
    assert.equal(state(f.task_id), 'covered');
    for (const req of [
      { actionId: randomUUID(), action: 'redirect_now' as const },
      { actionId: randomUUID(), action: 'remove' as const },
      { actionId: randomUUID(), action: 'make' as const, to: 'ask' as const },
    ]) {
      const out = await fu.act(tenantId, f.task_id, req);
      assert.equal(out.ok, false, `${req.action} must refuse`);
      assert.equal(out.status, 409, `${req.action} must refuse`);
      assert.equal(out.error, 'already answered with the reply above');
    }
    world.finish(run);
  });

  it('S68 a failed run also settles it: the waiting covered message never becomes a turn', async () => {
    const { conv, run } = await startWork('Explain the older copy of the app');
    brainSays('uninstalled', 'queue');
    const f = send(conv, 'I uninstalled the old app');
    await settle();
    assert.equal(state(f.task_id), 'queued');
    world.skipClose = true;
    assert.equal(closeThroughScript(conv, {
      covers: f.task_id,
      summary: 'Both are answered.',
      short: 'Answered together.',
      next: 'Open any app with a text box.',
      dispatchId: run.dispatchId,
    }), 0);
    // Reach the FAILED settle on the first failure: the record's attempt budget
    // is spent (TOPIC_THREAD_MAX_ATTEMPTS = 2), so a dead run goes to onFailed,
    // not to the rebuilt-prompt retry that would spawn a second run.
    await store.updateThread(KEY, 't-1', { attempts: 1 });
    run.outcome.resolve('killed');
    await waitFor(async () => (await rec()).status === 'failed', 'the record to settle failed');
    await new Promise((r) => setTimeout(r, 1500));
    assert.equal(world.runs.length, 1, 'no second turn');
    assert.equal(state(f.task_id), 'covered');
    assert.equal(getFollowup(db, tenantId, f.task_id)!.target_task, conv);
    assert.deepEqual((await rec()).pendingItems ?? [], [], 'no waiting item is left');
  });

  it('S69 self-heal (the mixed-version window): an old engine left the row picked_up with the item still waiting', async () => {
    const { conv, run } = await startWork('Explain the older copy of the app');
    brainSays('uninstalled', 'queue');
    const f = send(conv, 'I uninstalled the old app');
    await settle();
    assert.equal(state(f.task_id), 'queued');
    world.skipClose = true;
    assert.equal(closeThroughScript(conv, {
      covers: f.task_id,
      summary: 'Both are answered.',
      short: 'Answered together.',
      next: 'Open any app with a text box.',
      dispatchId: run.dispatchId,
    }), 0);
    // Simulate the OLD engine's mixed-version outcome: the row went terminal
    // picked_up and the item was left on the record, untaken.
    db.prepare('UPDATE followups SET state = ?, version = version + 1 WHERE tenant_id = ? AND task_id = ?').run('picked_up', tenantId, f.task_id);
    world.finish(run);
    await waitFor(async () => (await rec()).status === 'done', 'the record to settle');
    await new Promise((r) => setTimeout(r, 1500));
    assert.equal(world.runs.length, 1, 'the waiting message never became a turn');
    assert.deepEqual((await rec()).pendingItems ?? [], [], 'the self-heal removed the item');
    assert.equal(state(f.task_id), 'covered', 'the self-heal moved the row to covered');
    assert.equal(getFollowup(db, tenantId, f.task_id)!.target_task, conv);
  });

  it('S69 control: settleRecord leaves a delivered-normally picked_up row and its taken item alone', async () => {
    const { conv, run } = await startWork('Sort the archive');
    brainSays('label', 'queue');
    const f = send(conv, 'label the photos');
    await settle();
    world.finish(run);
    await waitFor(() => world.runs.length === 2, 'the queued turn');
    await fu.tick();
    assert.equal(state(f.task_id), 'picked_up');
    // The record is RUNNING here: the item is taken (delivered into run 2) and
    // the row is terminal picked_up — exactly the state a self-heal must leave
    // alone. (After run 2 settles, settleTakenItems drops the delivered item
    // from the record, so the assert must happen before that, not after.)
    await fu.settleRecord(KEY, await rec());
    assert.equal(state(f.task_id), 'picked_up', 'a delivered row is untouched by the self-heal');
    const item = (await rec()).pendingItems?.find((i) => i.id === f.task_id);
    assert.ok(item !== undefined && item.takenRunSeq !== undefined, 'a taken item stays on the record');
    world.finish(world.runs[1]);
  });

  it('S70 a server restart (a recreated engine) retires the covered row on its first tick', async () => {
    const { conv, run } = await startWork('Explain the older copy of the app');
    brainSays('uninstalled', 'queue');
    const f = send(conv, 'I uninstalled the old app');
    await settle();
    world.skipClose = true;
    assert.equal(closeThroughScript(conv, {
      covers: f.task_id,
      summary: 'Both are answered.',
      short: 'Answered together.',
      next: 'Open any app with a text box.',
      dispatchId: run.dispatchId,
    }), 0);
    // The process died and came back: a NEW engine instance over the same
    // ledger must retire the row on its FIRST tick — the close and the tick
    // never meet inside one engine lifetime.
    const fu2 = createFollowupEngine(makeFollowupDeps());
    await fu2.tick();
    assert.equal(state(f.task_id), 'covered', 'the recreated engine retired the row');
    assert.equal(getFollowup(db, tenantId, f.task_id)!.target_task, conv);
    assert.deepEqual((await rec()).pendingItems ?? [], [], 'the item left the record');
    world.finish(run);
    await new Promise((r) => setTimeout(r, 1500));
    assert.equal(world.runs.length, 1, 'the waiting message never became a turn');
  });

  it('S71 a settle of ANY record on the lane retires the row (a follow-up-alone record)', async () => {
    const { conv, run } = await startWork('Explain the older copy of the app');
    brainSays('uninstalled', 'queue');
    const f = send(conv, 'I uninstalled the old app');
    await settle();
    world.skipClose = true;
    assert.equal(closeThroughScript(conv, {
      covers: f.task_id,
      summary: 'Both are answered.',
      short: 'Answered together.',
      next: 'Open any app with a text box.',
      dispatchId: run.dispatchId,
    }), 0);
    // A record minted for the follow-up alone (or any other record on this
    // lane) settles while the answer's own record still runs: the settle
    // filter is lane-wide (`target_key === key`), so the row is retired even
    // though THAT record is not the one holding the item.
    await fu.settleRecord(KEY, { id: 't-other', conversationId: undefined, pendingItems: [] });
    assert.equal(state(f.task_id), 'covered', 'the lane-wide settle filter retired it');
    assert.equal(getFollowup(db, tenantId, f.task_id)!.target_task, conv);
    assert.deepEqual((await rec()).pendingItems ?? [], [], 'the item left the real record');
    world.finish(run);
    await new Promise((r) => setTimeout(r, 1500));
    assert.equal(world.runs.length, 1, 'the waiting message never became a turn');
  });
});

describe('follow-ups v2 — units', () => {
  it('production wiring: an Ask\'s source line says where the history really came from', () => {
    const mk = (source: 'native' | 'output-log' | 'trace') => followupEngineDeps({
      pa: {
        threadStore: {} as never,
        laneEngine: { signalThreadInterrupt: () => {}, isThreadExecutionInFlight: () => false },
        stopWorkerByResource: async () => 0,
        voiceInboxTaskStates: () => new Map(),
        sessionHistory: {
          ...sessionHistory,
          readSessionHistory: () => ({ source, path: '/x', events: [{ kind: 'ran' as const, text: 'npm test' }] }),
        },
      },
      db: undefined as never, voiceInboxDir: '/vi', paHomeDir: '/pa', repoRoot: '/r', inboxTopic: '0_1', undoMs: 10_000,
      pump: async () => {}, fire: async () => {}, log: () => {},
    })!;
    const read = (source: 'native' | 'output-log' | 'trace') => mk(source).readHistory!({ worker: 'codex', session_id: 's', cwd: '/w' })!.source;
    assert.equal(read('native'), 'Codex session');
    assert.equal(read('output-log'), 'the copy pa keeps of the Codex session');
    assert.equal(read('trace'), 'the run summaries pa keeps');
  });

  it('composeFollowupItems: the correction first, framed; queued ones numbered after', () => {
    const text = composeFollowupItems([
      { kind: 'queue', text: 'Q1' },
      { kind: 'redirect', text: 'R1' },
      { kind: 'queue', text: 'Q2' },
    ]);
    assert.ok(text.startsWith('[From the operator, about the work in progress'));
    assert.equal(composeFollowupItems([{ kind: 'redirect', text: 'R1' }]), '[From the operator, about the work in progress — apply it now. It may change the work, add to it, or both: where it conflicts with the earlier instruction it wins, and what it adds belongs in this same turn and its one answer. Keep finished work that still applies. If you were stopped mid-step, pick up from where the work actually is. When an added item is finished before the rest of the work, share it as a part of this turn (task_complete.py --part, as the rules describe) and keep going.]\nChange or addition:\nR1');
    assert.ok(text.indexOf('R1') < text.indexOf('[Also queued') && text.indexOf('1. Q1') < text.indexOf('2. Q2'));
    assert.match(composeFollowupItems([{ kind: 'queue', text: 'Q' }]), /^\[Sent by the operator while you were working/);
  });

  it('session history: reads THE session by id, never the newest file in the folder (D7)', () => {
    const home = mkdtempSync(join(tmpdir(), 'fu-hist-'));
    try {
      const cwd = '/work/topic-brains/0_5';
      const mine = sessionHistory.claudeHistoryPath('sess-mine', cwd, home);
      const other = sessionHistory.claudeHistoryPath('sess-other', cwd, home);
      mkdirSync(dirname(mine), { recursive: true });
      writeFileSync(mine, JSON.stringify({ type: 'assistant', message: { content: [{ type: 'text', text: 'mine: migrating tables' }] } }) + '\n');
      writeFileSync(other, JSON.stringify({ type: 'assistant', message: { content: [{ type: 'text', text: 'other conversation' }] } }) + '\n');
      const later = new Date(Date.now() + 60_000);
      utimesSync(other, later, later); // the OTHER file is newer
      const read = sessionHistory.readSessionHistory({ worker: 'claude', session_id: 'sess-mine', cwd }, { homeDir: home });
      assert.ok(read);
      assert.equal(read!.source, 'native');
      assert.deepEqual(read!.events.map((e) => e.text), ['mine: migrating tables']);
    } finally {
      rmSync(home, { recursive: true, force: true });
    }
  });

  it('session history: a live file\'s partial last line and a mid-file tail start are tolerated', () => {
    const dir = mkdtempSync(join(tmpdir(), 'fu-tail-'));
    try {
      const p = join(dir, 'out.jsonl');
      const line = JSON.stringify({ type: 'assistant', message: { content: [{ type: 'text', text: 'x'.repeat(50) }] } });
      writeFileSync(p, `${line}\n`.repeat(200) + '{"type":"assistant","mess');
      const read = sessionHistory.readSessionHistory({ worker: 'devin', outputLog: p }, { maxBytes: 4096 });
      assert.ok(read && read.events.length > 0 && read.source === 'output-log');
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

// The listed helper is used by S21's completion count; keep an explicit reference
// so an unused-import lint never strips the ledger import surface.
void listConversationTasks;
void readdirSync;
