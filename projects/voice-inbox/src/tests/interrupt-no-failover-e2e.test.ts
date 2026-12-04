/**
 * WP1 (2026-11-24 mac-handoff fixes) — a run killed by a steer-interrupt or a
 * cancel must never fail over to the next worker.
 *
 * Incident: a PWA steer-interrupt killed the running claude (exit 143) and
 * refired the redirect on the SAME record and the SAME resource. The refired
 * executor's start dropped the dying run's interrupt signal (one slot per
 * resource), so the dying run's cascade read "not cancelled" after claude's
 * exit and walked on to codex / devin / opencode with the dead prompt, while
 * the redirect waited ~4 minutes on the resource lock behind it. A cancelled
 * task was likewise dispatched as a failover hop 90 s after its cancel.
 *
 * Everything real except the CLIs: the REAL pa runWithFailover cascade and
 * stopWorkerByResource over node-script workers `claude` + `codex`, the REAL
 * thread store + executor + pwa adapter, the REAL steerIntoPwaThreads /
 * handlePwaThreadCancel, and the REAL ledger. The kill is made to LAND LATE
 * (the incident ordering): the steer's stop is acknowledged, the redirect's
 * executor starts, and only then does the old claude die.
 *
 *   I1  steer-interrupt: the killed claude dies after the redirect started ->
 *       codex is NEVER invoked, the redirect's claude runs the composed goal
 *   I2  a task row already `cancelled` at dispatch -> no worker spawns at all
 *   I3  a task cancelled in the ledger mid-run -> the running claude is not
 *       followed by a codex hop
 *   I4  cancel verb with a dispatch id, no redirect -> no codex hop
 *
 * INT-3 port note (orchestrator I1 ruling): the trunk's interrupt seam is the
 * per-dispatch token (`signalThreadInterrupt`/`isDispatchInterrupted`), and on
 * the trunk the token itself stops the old run (the cascade's stop-race
 * watcher kills the registered tree as soon as the flag is visible) — I1's
 * arrangement asserts the seam directly instead of pinning Windows' committed
 * executor kill-ownership timing; the intent asserted is unchanged.
 */
import { describe, it, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type Database from 'better-sqlite3';
import type { PwaRouteEntry } from '../pwa-thread-steer.js';
import type { PwaThreadDeps } from '../pwa-thread-adapter.js';
import type { LaneExecutorPa } from '../lane-executor.js';
import type { PwaThreadSteerPa } from '../pwa-thread-steer.js';

// Isolation (voice-inbox has no test preload): a failing cascade pages and
// writes forensic rows, so pin PA_HOME + the notify kill-switch BEFORE any pa
// module loads (mirrors pa/tests/test-env-guard.ts).
const SUITE_HOME = mkdtempSync(join(tmpdir(), 'vi-int-suite-'));
process.env.PA_HOME = SUITE_HOME;
process.env.PA_TEST_LOG_HOME = SUITE_HOME;
process.env.PA_NOTIFY_DISABLED = '1';
process.env.PA_WORKER_EDIT_AUDIT = '0';
process.env.PA_IDLE_GATE = '0';
process.env.PA_MAX_CONCURRENT_WORKERS = '64';
process.env.PA_ADMIT_COMMIT_FLOOR_OPERATOR_MB = '0';
process.env.PA_ADMIT_COMMIT_FLOOR_BACKGROUND_MB = '0';
process.env.PA_CODEX_SESSIONS_DIR = join(SUITE_HOME, 'codex-sessions-absent');

const { openLedger, createTask, transitionTask, upsertTenant } = await import('../ledger.js');
const { steerIntoPwaThreads, handlePwaThreadCancel } = await import('../pwa-thread-steer.js');
const { pumpPwaThreads, _waitForPwaFiresForTest } = await import('../pwa-thread-adapter.js');
const store = await import('../../../../pa/dist/src/lib/lane-engine/thread-store.js');
const engine = await import('../../../../pa/dist/src/lib/lane-engine/executor.js');
const pwaLanes = await import('../../../../pa/dist/src/lib/lane-engine/pwa-lanes.js');
const entries = await import('../../../../pa/dist/src/lib/voice-inbox-entries.js');
const steerCompose = await import('../../../../pa/dist/src/lib/steer-compose.js');
const workers = await import('../../../../pa/dist/src/workers.js');
const stopCore = await import('../../../../pa/dist/src/lib/worker-stop-core.js');
const stopPids = await import('../../../../pa/dist/src/worker-pids.js');
const closeResume = await import('../../../../pa/dist/src/lib/lane-engine/close-resume.js');
const paLog = await import('../../../../pa/dist/src/lib/log.js');

const KEY = '0_5';
const RESOURCE = 'pwa-0_5-th1';
const CONV = 'vi-0000000000c1';

let DIR = '';
let PA_HOME_DIR = '';
let FAKE = '';
let db: Database.Database;
let tenantId = '';
let stopAcks: Array<{ resource: string; dispatchId: string | undefined; real: boolean }> = [];
let fakeStop = true;

function writeWorkers(): void {
  // claude: the FIRST invocation holds until a `claude-die` file appears, then
  // exits 1 (a killed/crashed run); every later invocation answers at once.
  // INT-3 (I1 trunk-seam port): the prompt reaches the worker through the
  // trunk's arg-mode `{prompt_file}` placeholder (worker-exec writes the
  // dispatch prompt to a temp file and substitutes `@<file>`); the Windows
  // committed worker-exec this suite was written against delivered the prompt
  // as the last argv word, which the trunk's worker-exec never does — so the
  // fixture now reads the prompt file the trunk actually hands over.
  const claude = `
const fs = require('fs');
const log = ${JSON.stringify(join(FAKE, 'claude.log'))};
const argFile = process.argv.find((a) => a.startsWith('@'));
const prompt = argFile ? fs.readFileSync(argFile.slice(1), 'utf8') : (process.argv[process.argv.length - 1] || '');
fs.appendFileSync(log, 'start\\n');
const n = fs.readFileSync(log, 'utf8').trim().split('\\n').length;
fs.writeFileSync(${JSON.stringify(join(FAKE, 'claude-'))} + n + '.prompt', prompt);
if (n === 1) {
  const t = setInterval(() => {
    if (fs.existsSync(${JSON.stringify(join(FAKE, 'claude-die'))})) { clearInterval(t); process.exit(1); }
  }, 30);
} else {
  process.stdout.write('redirect answer');
}
`;
  const codex = `
require('fs').appendFileSync(${JSON.stringify(join(FAKE, 'codex.log'))}, 'start\\n');
process.stdout.write('codex answer');
`;
  writeFileSync(join(FAKE, 'claude.js'), claude);
  writeFileSync(join(FAKE, 'codex.js'), codex);
  const mk = (name: string, script: string, priority: number, extraArgs: string[] = []) => ({
    name,
    command: 'node',
    args: [script, ...extraArgs],
    check: 'echo ok',
    priority,
    rate_limit_patterns: [],
    input_mode: 'arg',
    check_timeout: 5,
    state_dir: join(FAKE, `${name}-sessions`),
  });
  // JSON is valid YAML.
  writeFileSync(
    join(PA_HOME_DIR, 'config.yaml'),
    JSON.stringify({
      workers: [
        mk('claude', join(FAKE, 'claude.js'), 1, ['{prompt}']),
        mk('codex', join(FAKE, 'codex.js'), 2),
      ],
    }),
  );
  writeFileSync(join(PA_HOME_DIR, 'secrets.env'), '');
}

function makeSurface(): LaneExecutorPa {
  return {
    runWithFailover: workers.runWithFailover as unknown as LaneExecutorPa['runWithFailover'],
    loadSecrets: async () => ({}),
    listWorkerPids: async () => [],
    parsePaMeta: (output: string) => ({ cleaned: output, meta: null }),
    PA_META_PROTECTED_SKILLS: new Set<string>(),
    validateWatchInput: () => ({ ok: false, error: 'stub' }),
    addWatchJob: async () => ({ ok: false, error: 'stub' }),
    appendKbNote: async () => false,
    readTopicRegistry: () => [],
    extractVoiceInboxTaskIds: entries.extractVoiceInboxTaskIds,
    PWA_WORKER_RULES: 'rules',
  } as unknown as LaneExecutorPa;
}

function makeThreadDeps(): PwaThreadDeps {
  return {
    laneDeps: {
      pa: makeSurface(),
      voiceInboxDir: join(PA_HOME_DIR, 'voice-inbox'),
      paHomeDir: PA_HOME_DIR,
      repoRoot: DIR,
      logFn: () => {},
      isActiveFn: () => true,
    },
    store,
    engine,
    pwaLanes,
    log: () => {},
  } as unknown as PwaThreadDeps;
}

function makeSteerPa(dispatchId: string): PwaThreadSteerPa {
  return {
    voiceInboxConversationState: () => ({ workerResource: RESOURCE, workerDispatchId: dispatchId, taskIds: [] }),
    voiceInboxTaskStates: () => new Map(),
    // The kill LANDS LATE: while `fakeStop` the stop is acknowledged without
    // killing anything; the test kills for real once the redirect started.
    stopWorkerByResource: async (resource: string, _d?: undefined, expectedDispatchId?: string) => {
      if (fakeStop) {
        stopAcks.push({ resource, dispatchId: expectedDispatchId, real: false });
        return 1;
      }
      stopAcks.push({ resource, dispatchId: expectedDispatchId, real: true });
      return stopCore.stopWorkerByResource(resource, undefined, expectedDispatchId);
    },
    extractVoiceInboxTaskIds: entries.extractVoiceInboxTaskIds,
    PWA_LANE_RESOURCE_RE: entries.PWA_LANE_RESOURCE_RE,
    STEER_PREFIX_INTERRUPT: entries.STEER_PREFIX_INTERRUPT,
    STEER_PREFIX_QUEUE: entries.STEER_PREFIX_QUEUE,
    STEER_MESSAGE_MAX: entries.STEER_MESSAGE_MAX,
    steerPrefixFor: entries.steerPrefixFor,
    composeInterruptPrompt: steerCompose.composeInterruptPrompt,
  } as unknown as PwaThreadSteerPa;
}

async function waitFor(cond: () => boolean | Promise<boolean>, what: string, timeoutMs = 30_000): Promise<void> {
  const start = Date.now();
  for (;;) {
    if (await cond()) return;
    if (Date.now() - start > timeoutMs) throw new Error(`timed out waiting for: ${what}`);
    await new Promise((r) => setTimeout(r, 25));
  }
}
const sleep = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms));
const lines = (f: string): number => (existsSync(join(FAKE, f)) ? readFileSync(join(FAKE, f), 'utf8').trim().split('\n').length : 0);

function newTask(text: string): string {
  const t = createTask(db, tenantId, { source: 'text', requestText: text });
  transitionTask(db, tenantId, t.task_id, 'routed', { eventKind: 'task.routed', routedTo: KEY });
  return t.task_id;
}

async function startRecord(taskId: string, goal: string): Promise<void> {
  const workdir = join(PA_HOME_DIR, 'topic-brains', KEY);
  mkdirSync(workdir, { recursive: true });
  const created = await store.createThread(KEY, {
    title: pwaLanes.laneTurnTitle('rq-1'),
    goal,
    workdir,
    voiceTaskIds: [taskId],
    conversationId: CONV,
    startQueued: true,
  });
  assert.ok(created.ok, 'record created');
  await pumpPwaThreads(KEY, makeThreadDeps());
}

async function settleAll(): Promise<void> {
  await _waitForPwaFiresForTest();
  await engine._waitForThreadExecutionsForTest();
}

describe('interrupt / cancel never fail over (WP1, 2026-11-24)', () => {
  beforeEach(() => {
    DIR = mkdtempSync(join(tmpdir(), 'vi-int-'));
    PA_HOME_DIR = join(DIR, 'pa-home');
    FAKE = join(DIR, 'fake');
    for (const d of [PA_HOME_DIR, join(PA_HOME_DIR, 'voice-inbox'), FAKE]) mkdirSync(d, { recursive: true });
    process.env.PA_HOME = PA_HOME_DIR;
    process.env.PA_TEST_LOG_HOME = PA_HOME_DIR;
    writeWorkers();
    db = openLedger(join(PA_HOME_DIR, 'voice-inbox', 'ledger.sqlite'));
    tenantId = upsertTenant(db, { telegramUserId: 1, telegramChatId: 0 }).tenant_id;
    stopAcks = [];
    fakeStop = true;
    store.configureThreadStore({
      channel: 'pwa',
      rootDir: () => join(DIR, 'lane-threads'),
      maxGoalChars: 1_000_000,
      maxVoiceTaskIds: 200,
      emitTopicEvents: false,
    });
  });

  afterEach(async () => {
    writeFileSync(join(FAKE, 'claude-die'), 'x'); // never leave a holder running
    await settleAll().catch(() => {});
    engine._resetThreadInterruptsForTest();
    await paLog.flushLog();
    store._resetThreadStoreConfigForTest();
    store._clearThreadsForTest();
    try { db.close(); } catch { /* closed */ }
    process.env.PA_HOME = SUITE_HOME;
    process.env.PA_TEST_LOG_HOME = SUITE_HOME;
    rmSync(DIR, { recursive: true, force: true });
  });

  it('I1: a steer-interrupted run whose kill lands after the redirect started never fails over to codex', async () => {
    const taskId = newTask('original request');
    await startRecord(taskId, 'original goal');
    await waitFor(() => lines('claude.log') === 1, 'the first claude run to start');
    const started = await waitFor(async () => (await store.getThread(KEY, 't-1'))?.runState?.dispatchId !== undefined, 'the dispatch id');
    void started;
    const before = (await store.getThread(KEY, 't-1'))!;
    const dispatchId = before.runState!.dispatchId!;
    const oldRunSeq = before.runSeq;

    const steer: PwaRouteEntry = {
      q_id: 'rq-9',
      ts: new Date().toISOString(),
      task_id: 'vi-000000000009',
      chat_id: 0,
      thread_id: 5,
      text: 'turn left instead',
      kind: 'steer',
      steer_mode: 'interrupt',
      steer_conversation: CONV,
      ref_id: 's-test0000000',
    };
    const result = await steerIntoPwaThreads(steer, { pa: makeSteerPa(dispatchId), thread: makeThreadDeps() });
    assert.equal(result.outcome, 'interrupted-dispatch', JSON.stringify(result));

    // I1 on the trunk seam (INT-3 orchestrator ruling: the trunk's
    // per-dispatch interrupt seam — signalThreadInterrupt/isDispatchInterrupted
    // keyed `<resource>#<runSeq>` — is THE mechanism): the interrupt FLAG
    // itself stops the old run. The dying cascade's stop-race watcher
    // (workers.ts) kills the registered tree as soon as the flag is visible,
    // so the Windows arrangement — an explicit LATE dispatchId-filtered kill
    // that still FINDS the live process in the worker-pids registry — can
    // never apply here: by the time a late kill would land, the seam has
    // already stopped the old run and deregistered it. The same intent (old
    // run stopped, no failover, flag cleared) is asserted strictly on the
    // seam instead. First: the steer set the OLD dispatch's token.
    assert.equal(engine.isDispatchInterrupted(RESOURCE, oldRunSeq), true, 'the trunk seam set the interrupt token for the OLD dispatch');

    // The redirect's executor has started (its own runSeq bump landed) while
    // the old claude's dispatch still holds the resource lock — the incident
    // ordering.
    await waitFor(async () => (await store.getThread(KEY, 't-1'))?.runState?.runSeq === oldRunSeq + 2, 'the redirect executor to start');
    await sleep(300);
    assert.equal(lines('claude.log'), 1, 'the redirect is blocked behind the old run until it dies');

    // The old run IS stopped by the seam — no explicit kill needed: the
    // redirect's claude can only start once the old tree died and the dying
    // dispatch released the one-per-resource lock, and the worker-pids
    // registry no longer holds the old dispatch (the kill's durable effect —
    // a stronger, seam-native replacement for the Windows `killed > 0` pin).
    await waitFor(() => lines('claude.log') === 2, 'the redirect claude to start (the old run was stopped)', 20_000);
    const registry = await stopPids.listWorkerPids();
    assert.equal(registry.some((e: { dispatchId?: string }) => e.dispatchId === dispatchId), false, 'the old dispatch is deregistered — the seam stopped it, nothing was left to a stranger');

    await settleAll();

    // A token must never outlive its run: the dying cascade released it.
    assert.equal(engine.isDispatchInterrupted(RESOURCE, oldRunSeq), false, 'the interrupt token is cleared after the old run closed');

    // No failover anywhere — including past the trunk's answer-completeness
    // wave below.
    assert.equal(existsSync(join(FAKE, 'codex.log')), false, 'codex must NEVER be invoked for the killed run');
    const prompt2 = readFileSync(join(FAKE, 'claude-2.prompt'), 'utf8');
    assert.ok(prompt2.includes('turn left instead'), 'the redirect runs the composed goal');

    // The only dispatches after the redirect are the trunk's BOUNDED rescue
    // wave for the still-open voice task (1 close-resume nudge turn +
    // AUTO_RESCUE_MAX auto-rescues — the fake answer never completes the
    // task, so the answer-completeness doctrine legitimately re-dispatches
    // the SAME worker on the record's CURRENT goal). Every one of them must
    // carry the operator's course correction — the dead, un-corrected prompt
    // never walks again — and the count is bounded (the incident this suite
    // guards: the dying run's cascade walked the ladder to
    // codex/devin/opencode with the dead prompt).
    const rescueRuns = 1 + closeResume.AUTO_RESCUE_MAX;
    await waitFor(() => lines('claude.log') === 2 + rescueRuns, 'the bounded rescue wave to drain', 30_000);
    assert.equal(lines('claude.log'), 2 + rescueRuns, 'exactly the original + the redirect + the bounded rescue wave');
    assert.ok(!readFileSync(join(FAKE, 'claude-1.prompt'), 'utf8').includes('turn left instead'), 'the ORIGINAL run predates the steer (the dead prompt)');
    for (let n = 2; n <= 2 + rescueRuns; n++) {
      const promptN = readFileSync(join(FAKE, `claude-${n}.prompt`), 'utf8');
      assert.ok(promptN.includes('turn left instead'), `run ${n} rides the course-corrected goal — never a failover hop of the dead prompt`);
    }
  });

  it('I2: a task row already cancelled when its dispatch is about to spawn spawns nothing', async () => {
    const taskId = newTask('doomed request');
    transitionTask(db, tenantId, taskId, 'cancelled', { eventKind: 'task.cancelled' });
    await startRecord(taskId, 'doomed goal');
    await settleAll();
    assert.equal(existsSync(join(FAKE, 'claude.log')), false, 'no claude spawn for a cancelled task');
    assert.equal(existsSync(join(FAKE, 'codex.log')), false, 'no codex hop for a cancelled task');
  });

  it('I3: a task cancelled in the ledger mid-run is never followed by a failover hop', async () => {
    const taskId = newTask('cancel me');
    await startRecord(taskId, 'goal to cancel');
    await waitFor(() => lines('claude.log') === 1, 'claude to start');
    transitionTask(db, tenantId, taskId, 'cancelled', { eventKind: 'task.cancelled' });
    await sleep(600); // outlast the ledger probe's cache window
    writeFileSync(join(FAKE, 'claude-die'), 'x'); // claude exits non-zero (killed / crashed)
    await settleAll();
    assert.equal(existsSync(join(FAKE, 'codex.log')), false, 'no codex hop after the task was cancelled');
    assert.equal(lines('claude.log'), 1, 'no second claude run either');
  });

  it('I4: a cancel verb with a dispatch id (no redirect) kills claude and never hops to codex', async () => {
    const taskId = newTask('cancel by verb');
    await startRecord(taskId, 'goal to cancel by verb');
    await waitFor(() => lines('claude.log') === 1, 'claude to start');
    await waitFor(async () => (await store.getThread(KEY, 't-1'))?.runState?.dispatchId !== undefined, 'the dispatch id');
    const dispatchId = (await store.getThread(KEY, 't-1'))!.runState!.dispatchId!;
    fakeStop = false;
    await handlePwaThreadCancel(
      { q_id: 'rq-c', task_id: taskId, chat_id: 0, thread_id: 5, kind: 'cancel', worker_resource: RESOURCE, worker_dispatch_id: dispatchId, ref_id: 's-cancel00000' } as unknown as PwaRouteEntry,
      { pa: makeSteerPa(dispatchId), thread: makeThreadDeps() },
    );
    await settleAll();
    assert.equal(existsSync(join(FAKE, 'codex.log')), false, 'no codex hop after a cancel kill');
    assert.equal(lines('claude.log'), 1);
  });
});
