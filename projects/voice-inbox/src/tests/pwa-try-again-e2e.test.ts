/**
 * Try-again wave (2026-11-08) — the exhausted ask's "Try again" re-dispatches on
 * a DIFFERENT model, on the PWA channel. The whole wired pwa chain on the
 * unified lane engine (real thread store, ledger, python worker scripts,
 * answerAndResume, route-queue drain), dispatched through the REAL
 * prepareLaneDispatch — only the LLM worker is faked, via a recording
 * `runWithFailover` that reads the hop the REAL dispatch handed it
 * (`candidateOrder` + `getEnv(...).PA_WORKER_MODEL`, the same env the worker CLI
 * would see) and only the router decision is stubbed (a fixed bag).
 *
 *   T1: hold, hold -> exhausted ask -> operator answers "Try again" through
 *       answerAndResume -> dispatch #3 runs a DIFFERENT model than #1/#2, with
 *       a progress line naming it;
 *   T2: that run also stops -> a new ask -> "Try again" -> dispatch #4 steps to
 *       the NEXT helper in the chain (the first worker has no model left), the
 *       progress line names its model, and a worker that tries to close with the
 *       choice label ("answer 'Try again'") is refused by task_complete.py and
 *       then closes with a real answer (junk-echo guard over real producer
 *       output);
 *   T3: "Answer with what you have" does NOT move to another model (same hop).
 */

import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import Database from 'better-sqlite3';
import { execFile } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { startChannelEngine, loadEnginePa, type PaSurface } from '../channel-engine.js';
import { appendRouteEntry } from '../bridge-writer.js';
import { answerAndResume } from '../answer-resume.js';
import { openLedger, upsertTenant, createTask, tenantIdForTelegramUser } from '../ledger.js';
import {
  drainRouteQueue,
  type RouteQueueEntry,
} from '../../../../pa/dist/src/lib/route-queue-drain.js';

const threadStore = await import('../../../../pa/dist/src/lib/lane-engine/thread-store.js');
const laneExecutor = await import('../../../../pa/dist/src/lib/lane-engine/executor.js');
const closeResume = await import('../../../../pa/dist/src/lib/lane-engine/close-resume.js');

// dist/tests/<file>.js → repo root is four segments up (same result under
// src/tests/ for a source-run suite).
const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..', '..', '..', '..');
const SCRIPTS_DIR = join(REPO_ROOT, 'projects', 'voice-inbox', 'scripts');
const TENANT_ID = tenantIdForTelegramUser(42);
const LANE = '0_5';

const SESSION = 'sess-close-resume-e2e';
const NONCE = 'ZEBRA-42';
const HOLD_TEXT = 'Waiting on the background checks now; I will continue as soon as they report back.';

// ---------------------------------------------------------------------------
// Fixture + env helpers (copied from pwa-unified-engine-e2e.test.ts)
// ---------------------------------------------------------------------------

interface Fixture {
  dir: string;
  viDir: string;
  tgQueue: string;
  pwaQueue: string;
  db: Database.Database;
  cleanup: () => void;
}

function makeFixture(): Fixture {
  const dir = mkdtempSync(join(tmpdir(), 'vi-close-resume-e2e-'));
  const viDir = join(dir, 'voice-inbox');
  mkdirSync(viDir, { recursive: true });
  const db = openLedger(join(viDir, 'ledger.sqlite'));
  upsertTenant(db, { telegramUserId: 42, telegramChatId: 0, displayName: 'Operator' });
  return {
    dir,
    viDir,
    tgQueue: join(viDir, 'route-queue.jsonl'),
    pwaQueue: join(viDir, 'route-queue-pwa.jsonl'),
    db,
    cleanup: () => {
      try { db.close(); } catch { /* already closed */ }
      rmSync(dir, { recursive: true, force: true });
    },
  };
}

function pinEnv(dir: string): () => void {
  const names: Record<string, string | undefined> = {
    PA_HOME: dir,
    PA_VOICE_INBOX_ENGINE: undefined,
    TYPESAFE_API_KEY: undefined,
    PA_NOTIFY_DISABLED: '1',
    PA_VOICE_INBOX_PWA_LANE_MAX_RUNNING: undefined,
    PA_MAX_RUNNING_THREADS_PER_TOPIC: undefined,
  };
  const prev = new Map<string, string | undefined>();
  for (const [k, v] of Object.entries(names)) {
    prev.set(k, process.env[k]);
    if (v === undefined) delete process.env[k];
    else process.env[k] = v;
  }
  return () => {
    for (const [k, v] of prev) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
  };
}

function writeConfig(fx: Fixture, channelsYaml: string, extraYaml = ''): void {
  writeFileSync(
    join(fx.dir, 'config.yaml'),
    'workers:\n' +
    '  - name: e2e-fake\n    command: node\n    args: []\n    check: "node --version"\n' +
    `voice_inbox:\n  inbox_topic: "0_0"\nchannels:\n${channelsYaml}` +
    'topics:\n  mint_policy: open\n' + extraYaml,
    'utf8',
  );
}

const MAIN_CHANNELS =
  '  default_mint_channel: pwa\n' +
  '  telegram:\n    enabled: true\n' +
  '  pwa:\n    enabled: true\n    default_conversation: "0_0"\n';

/** 0_0 inbox (ops) + filler 0_1..0_4 so the REAL mint allocates exactly 0_5. */
function writeRegistry(fx: Fixture): void {
  const chat0: Record<string, unknown> = {
    '0': { name: 'Inbox', channel: 'pwa', kind: 'ops', description: 'PWA inbox lane' },
    '1': { name: 'Home Ops', channel: 'pwa', description: 'filler lane' },
    '2': { name: 'Money Desk', channel: 'pwa', description: 'filler lane' },
    '3': { name: 'Reading Shelf', channel: 'pwa', description: 'filler lane' },
    '4': { name: 'Travel Desk', channel: 'pwa', description: 'filler lane' },
  };
  writeFileSync(
    join(fx.dir, 'telegram-topic-names.json'),
    JSON.stringify({ '0': chat0, '-100111': { '0': 'Telegram Default' } }),
    'utf8',
  );
}

function queueLines(path: string): string[] {
  if (!existsSync(path)) return [];
  return readFileSync(path, 'utf8').split('\n').filter((l) => l.trim() !== '');
}

async function waitFor(cond: () => boolean | Promise<boolean>, what: string, timeoutMs = 60_000): Promise<void> {
  const start = Date.now();
  for (;;) {
    if (await cond()) return;
    if (Date.now() - start > timeoutMs) throw new Error(`waitFor timed out after ${timeoutMs}ms waiting for: ${what}`);
    await new Promise((r) => setTimeout(r, 25));
  }
}

interface PyResult { code: number; stdout: string; stderr: string }

function runPy(script: string, args: string[], paHomeDir: string, extraEnv: Record<string, string> = {}): Promise<PyResult> {
  return new Promise((resolvePromise) => {
    execFile(
      'python',
      [join(SCRIPTS_DIR, script), ...args],
      { env: { ...process.env, PA_HOME: paHomeDir, PA_NOTIFY_DISABLED: '1', ...extraEnv }, timeout: 60_000 },
      (err, stdout, stderr) => {
        const code = err === null ? 0 : typeof (err as { code?: unknown }).code === 'number' ? (err as { code: number }).code : 1;
        resolvePromise({ code, stdout: String(stdout), stderr: String(stderr) });
      },
    );
  });
}

async function expectPyOk(script: string, args: string[], paHomeDir: string, extraEnv?: Record<string, string>): Promise<string> {
  const r = await runPy(script, args, paHomeDir, extraEnv);
  assert.equal(r.code, 0, `${script} ${args.join(' ')} exited ${r.code}: stderr=${r.stderr} stdout=${r.stdout}`);
  return r.stdout;
}

// ---------------------------------------------------------------------------
// The pa surface: real loadEnginePa, hermetically bounded, with the fake
// LLM worker on the runWithFailover seam and the session seams stubbed to a
// valid claude session (the real isLaneSessionValid checks the session file
// on disk, which a hermetic fixture never has).
// ---------------------------------------------------------------------------

interface FakeCall {
  prompt: string;
  worker: string;
  model: string | undefined;
  candidateOrder: string[];
}

type Behavior = 'hold' | 'answer' | 'echo-then-answer';

interface FakeHarness {
  calls: FakeCall[];
  /** Behavior per dispatch number (1-based); beyond the list the LAST entry repeats. */
  script: Behavior[];
  setTaskId: (id: string) => void;
  /** Output of every task_complete.py the fake attempted (the refusal text rides here). */
  closeAttempts: Array<{ short: string; code: number; stderr: string }>;
  runWithFailover: PaSurface['runWithFailover'];
}

function makeFake(fx: Fixture, script: Behavior[]): FakeHarness {
  const calls: FakeCall[] = [];
  const closeAttempts: Array<{ short: string; code: number; stderr: string }> = [];
  let taskId = '';
  const runWithFailover = (async (prompt: string, opts: Record<string, unknown>) => {
    const idx = calls.length + 1;
    const order = (opts.candidateOrder as string[] | undefined) ?? ['claude'];
    const worker = order[0]!;
    const env = typeof opts.getEnv === 'function'
      ? (opts.getEnv as (w: { name: string }) => Record<string, string>)({ name: worker })
      : {};
    calls.push({ prompt, worker, model: env.PA_WORKER_MODEL, candidateOrder: [...order] });
    const behavior = script[Math.min(idx, script.length) - 1]!;
    if (behavior === 'hold') {
      // the work playbook's identity stamp (the task must sit `running` for the
      // exhausted ask to be legal), then a holding text and nothing else.
      await expectPyOk('task_telemetry.py', ['start', '--task', taskId], fx.dir, {
        PA_WORKER_RESOURCE: 'pwa-0_5-th1',
        PA_WORKER_DISPATCH_ID: 'disp-pwa-0_5-th1',
      });
      return { worker, result: { success: true, output: HOLD_TEXT, exitCode: 0, sessionId: SESSION } };
    }
    if (behavior === 'echo-then-answer') {
      const junk = "Task completed successfully with answer 'Try again'";
      const r = await runPy('task_complete.py', ['--task', taskId, '--summary', 'Processed the continuation as requested.', '--short', junk], fx.dir);
      closeAttempts.push({ short: junk, code: r.code, stderr: r.stderr + r.stdout });
    }
    await expectPyOk('task_complete.py', [
      '--task', taskId,
      '--summary', `The code word is ${NONCE}.`,
      '--short', NONCE,
    ], fx.dir);
    return { worker, result: { success: true, output: `The code word is ${NONCE}.`, exitCode: 0, sessionId: SESSION } };
  }) as PaSurface['runWithFailover'];
  return { calls, script, setTaskId: (id) => { taskId = id; }, closeAttempts, runWithFailover };
}

/** The router decision for every dispatch: claude (m-a first) then zclaude. */
const BAG = {
  candidateOrder: ['claude', 'zclaude'],
  hops: [{ worker: 'claude', model: 'm-a' }, { worker: 'zclaude', model: 'z-a' }],
};

function writeCatalog(fx: Fixture, claudeLive: string[]): void {
  writeFileSync(
    join(fx.dir, 'model-catalog.json'),
    JSON.stringify({
      version: 1,
      generatedAt: new Date().toISOString(),
      workers: {
        claude: { live: claudeLive, source: 'test', probed: true, default: claudeLive[0] },
        zclaude: { live: ['z-a'], source: 'test', probed: true, default: 'z-a' },
      },
      deprecated: {},
    }),
    'utf8',
  );
}

interface SurfaceHarness {
  pa: PaSurface;
}

async function makeSurface(fx: Fixture, fake: FakeHarness): Promise<SurfaceHarness> {
  const real = await loadEnginePa();
  const pa: PaSurface = {
    ...real,
    loadSecrets: async () => ({}),
    runWithFailover: fake.runWithFailover,
    listWorkerPids: async () => [],
    getProcessSnapshot: async () => new Map(),
    stopWorkerByResource: async () => 0,
    isProcessAlive: () => false,
    killProcessTree: () => {
      throw new Error('killProcessTree must never run in the hermetic suite');
    },
    isLaneSessionValid: (async () => true) as PaSurface['isLaneSessionValid'],
    laneResumeArgsFor: ((session: { session_id: string }, workerName: string) =>
      workerName === 'claude' ? ['--resume', session.session_id] : undefined) as PaSurface['laneResumeArgsFor'],
    // The router decision, stubbed to a fixed bag (the brain's TypeSafe ask is
    // not under test); everything downstream of the bag is the real code.
    loadDispatchConfig: (async () => ({ workers: [] })) as unknown as PaSurface['loadDispatchConfig'],
    decideLaneDispatch: (async () => ({
      decision: 'router',
      preferredWorker: undefined,
      bag: { candidateOrder: [...BAG.candidateOrder], hops: BAG.hops.map((x) => ({ ...x })) },
    })) as unknown as PaSurface['decideLaneDispatch'],
  };
  return { pa };
}

function engineDeps(fx: Fixture, h: SurfaceHarness, over: Partial<Parameters<typeof startChannelEngine>[0]> = {}) {
  return {
    voiceInboxDirPath: fx.viDir,
    paHomeDir: fx.dir,
    pwaQueuePath: fx.pwaQueue,
    configPath: join(fx.dir, 'config.yaml'),
    sweepMs: 3_600_000,
    kickMinIntervalMs: 0,
    loadPa: async () => h.pa,
    logFn: () => {},
    ...over,
  };
}

// ---------------------------------------------------------------------------
// Shared boot/teardown (copied from pwa-unified-engine-e2e.test.ts)
// ---------------------------------------------------------------------------

function records(fx: Fixture, key: string): Record<string, Record<string, unknown>> {
  return JSON.parse(readFileSync(join(fx.viDir, 'lane-threads', `${key}.json`), 'utf8')) as Record<string, Record<string, unknown>>;
}

function taskState(fx: Fixture, taskId: string): string {
  const row = fx.db.prepare('SELECT state FROM tasks WHERE task_id = ?').get(taskId) as { state: string } | undefined;
  return row?.state ?? '<absent>';
}

async function bootWithLane(fx: Fixture): Promise<void> {
  writeRegistry(fx);
  // The keyword rule e2e → 0_5 (U1's placement floor rung) aims the task at
  // the test lane; without it the brain-floor places it on the inbox lane.
  writeConfig(fx, MAIN_CHANNELS, 'voice_inbox_fallback:\n  keyword_topics:\n    e2e: "0_5"\n');
  const mintTask = createTask(fx.db, TENANT_ID, { source: 'text', requestText: 'seed lane' });
  await expectPyOk(
    'route_task.py',
    ['--task', mintTask.task_id, '--topic', '0_0', '--reason', 'seed unified lane',
      '--create-topic', '--topic-name', 'Close Resume Lane', '--channel', 'pwa'],
    fx.dir,
  );
  assert.ok(queueLines(fx.pwaQueue).length >= 1, 'the mint entry landed in the pwa file');
  await drainRouteQueue({ queuePath: fx.pwaQueue, injectFn: () => {}, channelPolicy: { own: 'pwa' } });
  assert.equal(queueLines(fx.pwaQueue).length, 0, 'pre-drain consumed the mint entry');
}

async function routeIntoLane(
  fx: Fixture,
  engine: { kick: () => void },
  taskId: string,
): Promise<void> {
  await expectPyOk(
    'route_task.py',
    ['--task', taskId, '--topic', LANE, '--reason', 'close-resume e2e'],
    fx.dir,
  );
  await waitFor(
    () => queueLines(fx.pwaQueue).some((l) => (JSON.parse(l) as RouteQueueEntry).task_id === taskId),
    `route_task.py line for ${taskId} to land in the pwa file`,
  );
  engine.kick();
}

async function teardown(
  engine: { stop: () => Promise<void> },
  fake: FakeHarness,
  restore: () => void,
  fx: Fixture,
): Promise<void> {
  void fake;
  await engine.stop();
  await laneExecutor._waitForThreadExecutionsForTest();
  threadStore._resetThreadStoreConfigForTest();
  threadStore._clearThreadsForTest();
  restore();
  fx.cleanup();
}

// ===========================================================================

function pendingAskId(fx: Fixture, taskId: string): string | undefined {
  const row = fx.db.prepare(
    "SELECT request_id FROM input_requests WHERE task_id = ? AND status = 'pending' ORDER BY created_at DESC LIMIT 1",
  ).get(taskId) as { request_id: string } | undefined;
  return row?.request_id;
}

async function answerAsk(fx: Fixture, taskId: string, label: string): Promise<void> {
  const requestId = pendingAskId(fx, taskId);
  assert.ok(requestId, 'a pending ask exists to answer');
  await answerAndResume(fx.db, TENANT_ID, taskId, requestId, { kind: 'value', value: label }, {
    routeQueuePath: fx.tgQueue,
    answersDir: join(fx.viDir, 'answers'),
  });
}

function progressSteps(fx: Fixture, taskId: string): string[] {
  const rows = fx.db.prepare(
    "SELECT payload_json FROM events WHERE task_id = ? AND kind = 'task.progress' ORDER BY event_id",
  ).all(taskId) as Array<{ payload_json: string }>;
  return rows.flatMap((r) => {
    try {
      const step = (JSON.parse(r.payload_json) as { step?: unknown }).step;
      return typeof step === 'string' ? [step] : [];
    } catch { return []; }
  });
}

async function bootAndSubmit(fx: Fixture, fake: FakeHarness, h: SurfaceHarness) {
  await bootWithLane(fx);
  const engine = await startChannelEngine(engineDeps(fx, h));
  const t1 = createTask(fx.db, TENANT_ID, { source: 'text', requestText: 'e2e: find the code word' });
  fake.setTaskId(t1.task_id);
  await appendRouteEntry(fx.tgQueue, {
    taskId: t1.task_id, tenantId: TENANT_ID, chatId: 0, threadId: 5,
    text: `[Voice inbox task ${t1.task_id}] awaiting placement`,
  });
  return { engine, taskId: t1.task_id };
}

describe('Try-again wave: the exhausted ask re-dispatches on a different model (PWA, unified engine)', () => {
  it('T1/T2: Try again steps model, then helper; the progress lines name them; a choice-echo close is refused', async () => {
    const fx = makeFixture();
    const restore = pinEnv(fx.dir);
    const fake = makeFake(fx, ['hold', 'hold', 'hold', 'hold', 'echo-then-answer']);
    const h = await makeSurface(fx, fake);
    writeCatalog(fx, ['m-a', 'm-b']);
    const { engine, taskId } = await bootAndSubmit(fx, fake, h);
    try {
      // Two holds spend the close-resume bound -> the exhausted ask.
      await waitFor(() => { engine.kick(); return pendingAskId(fx, taskId) !== undefined; }, 'the first exhausted ask');
      assert.equal(fake.calls.length, 2);
      assert.deepEqual(fake.calls.map((c) => c.model), ['m-a', 'm-a'], 'both runs used the router model');
      const rec1 = records(fx, LANE)['t-1'] as { excludedHops?: unknown };
      assert.deepEqual(rec1.excludedHops, [{ worker: 'claude', model: 'm-a' }], 'the model that stopped is recorded');

      // Operator presses Try again -> dispatch #3 runs a different model.
      await answerAsk(fx, taskId, 'Try again');
      await waitFor(() => { engine.kick(); return fake.calls.length >= 3; }, 'dispatch #3 after Try again');
      assert.equal(fake.calls[2]!.worker, 'claude');
      assert.equal(fake.calls[2]!.model, 'm-b', 'Try again moved to the next catalog model of the same CLI');
      assert.ok(fake.calls[2]!.prompt.includes('Try again'), 'the worker is told what the answer means');
      assert.ok(fake.calls[2]!.prompt.includes('not the answer to the task'), 'the choice label is framed as an instruction');
      await waitFor(() => progressSteps(fx, taskId).some((s) => s.includes('m-b')), 'a progress line naming m-b');

      // The answer steer spawned a FRESH record (an answered task is a
      // redelivery for the continuation decider); its nudge turn must stay on
      // the model the retry moved to, and its stop records m-b for the next round.
      await waitFor(() => { engine.kick(); return fake.calls.length >= 4; }, 'the nudge turn of the retry record');
      assert.equal(fake.calls[3]!.model, 'm-b', 'the nudge turn of the retry record does not slide back to m-a');

      // The new model stops too -> a new ask; a further Try again keeps stepping
      // (claude has no model left -> the next helper in the chain).
      await waitFor(() => { engine.kick(); return pendingAskId(fx, taskId) !== undefined; }, 'the second exhausted ask');
      const all = Object.values(records(fx, LANE)) as Array<{ excludedHops?: unknown }>;
      assert.deepEqual(
        all.flatMap((r) => (r.excludedHops as unknown[] | undefined) ?? []),
        [{ worker: 'claude', model: 'm-a' }, { worker: 'claude', model: 'm-b' }],
        'each stopped model is recorded once, on the record whose run stopped',
      );
      await answerAsk(fx, taskId, 'Try again');
      await waitFor(() => { engine.kick(); return taskState(fx, taskId) === 'done'; }, 'the task to finish on the next helper');
      assert.equal(fake.calls.length, 5);
      assert.deepEqual(fake.calls[4]!.candidateOrder, ['zclaude'], 'claude left the order; the next helper heads it');
      assert.equal(fake.calls[4]!.model, 'z-a');
      assert.ok(progressSteps(fx, taskId).some((s) => s.includes('z-a')), 'a progress line names the helper model z-a');

      // Junk echo: the worker's first close attempt (the choice label as the
      // answer) was REFUSED by the real task_complete.py; the real answer landed.
      assert.equal(fake.closeAttempts.length, 1);
      assert.notEqual(fake.closeAttempts[0]!.code, 0, 'the echo close exits non-zero');
      assert.ok(fake.closeAttempts[0]!.stderr.includes('choice-echo guard'), `refusal text: ${fake.closeAttempts[0]!.stderr}`);
      const row = fx.db.prepare('SELECT state, result_short, result_summary FROM tasks WHERE task_id = ?').get(taskId) as {
        state: string; result_short: string; result_summary: string;
      };
      assert.equal(row.result_short, NONCE, 'the task closed with the real answer, never the choice label');
    } finally {
      await teardown(engine, fake, restore, fx);
    }
  });

  it('T3: "Answer with what you have" stays on the same model (no exclusion applied)', async () => {
    const fx = makeFixture();
    const restore = pinEnv(fx.dir);
    const fake = makeFake(fx, ['hold', 'hold', 'answer']);
    const h = await makeSurface(fx, fake);
    writeCatalog(fx, ['m-a', 'm-b']);
    const { engine, taskId } = await bootAndSubmit(fx, fake, h);
    try {
      await waitFor(() => { engine.kick(); return pendingAskId(fx, taskId) !== undefined; }, 'the exhausted ask');
      await answerAsk(fx, taskId, 'Answer with what you have');
      await waitFor(() => { engine.kick(); return taskState(fx, taskId) === 'done'; }, 'the task to finish');
      assert.equal(fake.calls.length, 3);
      assert.equal(fake.calls[2]!.model, 'm-a', 'the answer-now choice keeps the hop that holds the context');
      assert.ok(fake.calls[2]!.prompt.includes('Answer with what you have'));
    } finally {
      await teardown(engine, fake, restore, fx);
    }
  });
});
