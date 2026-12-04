/**
 * answer-completeness WP-D (2026-10-30, SPEC §4 WP-D) — resume-on-close on
 * the PWA channel, the twin of the bot's close-resume-e2e. The WHOLE wired
 * pwa chain on the unified lane engine (the pwa-unified-engine-e2e.test.ts
 * harness: real pa-core thread store, real ledger, real python worker
 * scripts, hermetic scratch PA_HOME), dispatched through the REAL
 * prepareLaneDispatch — only the LLM worker is faked, via a recording
 * `runWithFailover` on the pa surface (the runTurnFn seam cannot carry the
 * resumed prompt or the resume options, and both are under test here).
 *
 *   E1-PWA (hold, then answer): exactly 2 dispatches; prompt #2 carries
 *        pa-core's buildCloseResumeNudge verbatim and the resumed-session
 *        line; the resume args (`--resume` + the captured session id) ride
 *        the dispatch options;
 *   E2-PWA: the ledger task ends done with result_short = the nonce and ZERO
 *        task.completed events carrying salvage_close — the record never
 *        closed the task with the hold text;
 *   E3-PWA: exactly one task.progress event whose payload step is pa-core's
 *        CLOSE_RESUME_PROGRESS_NOTE, ordered before the task.completed;
 *   E4-PWA (hold, hold): exactly 4 dispatches — the two holds plus the two
 *        bounded auto-rescues (close-resume 2026-11-13: AUTO_RESCUE_MAX fires
 *        between the nudge spending and the operator ask); then the task
 *        sits awaiting_input with ONE pending choice ask whose prompt is
 *        CLOSE_RESUME_EXHAUSTED_PROMPT and whose options are
 *        ["Try again","Answer with what you have"]; ZERO task.completed;
 *   E7-PWA: the hold text never equals result_summary or result_short.
 *
 * The fake worker reads a mode file per invocation (`hold` | `answer`).
 * `hold` stamps the task running (real task_telemetry.py start, the work
 * playbook's identity stamp) and returns the hold text with a captured
 * claude session id; `answer` runs real task_complete.py with the nonce and
 * returns the answer text. Invocation 2 is HELD on a gate so the test can
 * flip the mode file between the turns (the resume starts within
 * milliseconds of turn 1's settle).
 *
 * Hermeticity: identical to the unified-engine harness (temp PA_HOME pinned,
 * loadSecrets stubbed, process probes off, store/lock chains reset per test).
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
  resumeArgs: string[] | undefined;
}

interface FakeHarness {
  calls: FakeCall[];
  /** Hold invocation n until released (invocation numbering from 1). */
  holdInvocation: (n: number) => void;
  releaseInvocation: (n: number) => void;
  setMode: (mode: 'hold' | 'answer') => void;
  setTaskId: (id: string) => void;
  runWithFailover: PaSurface['runWithFailover'];
}

function makeFake(fx: Fixture): FakeHarness {
  const calls: FakeCall[] = [];
  const gates = new Map<number, { promise: Promise<void>; release: () => void }>();
  let mode = 'hold';
  let taskId = '';
  const holdInvocation = (n: number): void => {
    if (gates.has(n)) return;
    let release!: () => void;
    const promise = new Promise<void>((r) => { release = r; });
    gates.set(n, { promise, release });
  };
  const releaseInvocation = (n: number): void => {
    gates.get(n)?.release();
  };
  const runWithFailover = (async (prompt: string, opts: Record<string, unknown>) => {
    const idx = calls.length + 1;
    const resumeArgs = typeof opts.getExtraArgs === 'function'
      ? (opts.getExtraArgs as (w: { name: string }) => string[] | undefined)({ name: 'claude' })
      : undefined;
    calls.push({ prompt, resumeArgs });
    const gate = gates.get(idx);
    if (gate !== undefined) await gate.promise;
    if (mode === 'answer') {
      await expectPyOk('task_complete.py', [
        '--task', taskId,
        '--summary', `The code word is ${NONCE}.`,
        '--short', NONCE,
      ], fx.dir);
      return {
        worker: 'claude',
        result: { success: true, output: `The code word is ${NONCE}.`, exitCode: 0 },
      };
    }
    // hold: the work playbook's identity stamp (the task must sit `running`
    // for the exhausted ask to be legal), then the holding text with a
    // captured claude session — and nothing else.
    await expectPyOk('task_telemetry.py', ['start', '--task', taskId], fx.dir, {
      PA_WORKER_RESOURCE: 'pwa-0_5-th1',
      PA_WORKER_DISPATCH_ID: 'disp-pwa-0_5-th1',
    });
    return {
      worker: 'claude',
      result: { success: true, output: HOLD_TEXT, exitCode: 0, sessionId: SESSION },
    };
  }) as PaSurface['runWithFailover'];
  return {
    calls,
    holdInvocation,
    releaseInvocation,
    setMode: (m) => { mode = m; },
    setTaskId: (id) => { taskId = id; },
    runWithFailover,
  };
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
    // The resume gate: hermetic stubs standing in for the on-disk session
    // checks (the resume arm's prompt/args fork is under test, not the file
    // probe — pinned separately by pa's session-resume tests).
    isLaneSessionValid: (async () => true) as PaSurface['isLaneSessionValid'],
    laneResumeArgsFor: ((session: { session_id: string }, workerName: string) =>
      workerName === 'claude' ? ['--resume', session.session_id] : undefined) as PaSurface['laneResumeArgsFor'],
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
  for (let n = 1; n <= fake.calls.length + 1; n++) fake.releaseInvocation(n);
  await engine.stop();
  await laneExecutor._waitForThreadExecutionsForTest();
  threadStore._resetThreadStoreConfigForTest();
  threadStore._clearThreadsForTest();
  restore();
  fx.cleanup();
}

// ===========================================================================

describe('WP-D PWA resume-on-close E2E (unified lane engine)', () => {
  it('E1/E2/E3/E7-PWA: hold, then answer — the nudge is drained as turn 2 with the session, and the answer closes', async () => {
    const fx = makeFixture();
    const restore = pinEnv(fx.dir);
    const fake = makeFake(fx);
    const h = await makeSurface(fx, fake);
    fake.holdInvocation(2); // turn 2 waits until the test flips the mode file
    fake.setMode('hold');
    await bootWithLane(fx);
    const engine = await startChannelEngine(engineDeps(fx, h));
    try {
      const t1 = createTask(fx.db, TENANT_ID, { source: 'text', requestText: 'e2e: find the code word' });
      fake.setTaskId(t1.task_id);
      await appendRouteEntry(fx.tgQueue, {
        taskId: t1.task_id, tenantId: TENANT_ID, chatId: 0, threadId: 5,
        text: `[Voice inbox task ${t1.task_id}] awaiting placement`,
      });
      await waitFor(
        () => {
          engine.kick();
          return fake.calls.length === 2;
        },
        'the resumed second dispatch to enter the fake',
      );

      // E1-PWA: prompt #2 carries pa-core's nudge verbatim and the resumed
      // session; the resume args ride the dispatch options.
      const nudge = closeResume.buildCloseResumeNudge([t1.task_id]);
      assert.equal(fake.calls[0]!.prompt.includes(nudge), false, 'turn 1 never carries the nudge');
      assert.ok(fake.calls[1]!.prompt.includes(nudge), 'turn 2 carries the nudge verbatim');
      assert.ok(
        fake.calls[1]!.prompt.includes(`- claude session ${SESSION}`), // follow-ups v2 (D4): the session list
        'turn 2 names the captured session',
      );
      assert.deepEqual(
        fake.calls[1]!.resumeArgs,
        ['--resume', SESSION],
        'the resume args ride the dispatch options for the session\'s own CLI',
      );
      const rec = records(fx, LANE)['t-1'] as { session?: { session_id?: string }; closeResumes?: number };
      assert.equal(rec.session?.session_id, SESSION, 'the captured session sits on the record');
      assert.equal(rec.closeResumes, 1, 'the bound counter is stamped once');

      // Flip to answer and let turn 2 finish.
      fake.setMode('answer');
      fake.releaseInvocation(2);
      await waitFor(() => taskState(fx, t1.task_id) === 'done', 'the task to end done via the resumed turn');
      await waitFor(() => (records(fx, LANE)['t-1'] as { status?: string } | undefined)?.status === 'done', 'the record to settle done');

      // E2-PWA: done with the nonce short; never a salvage close.
      const row = fx.db.prepare('SELECT state, result_short, result_summary FROM tasks WHERE task_id = ?').get(t1.task_id) as {
        state: string; result_short: string; result_summary: string;
      };
      assert.equal(row.state, 'done');
      assert.equal(row.result_short, NONCE, 'the IN SHORT line is the nonce');
      const salvage = fx.db.prepare(
        "SELECT COUNT(*) AS n FROM events WHERE task_id = ? AND kind = 'task.completed' AND payload_json LIKE '%salvage_close%'",
      ).get(t1.task_id) as { n: number };
      assert.equal(salvage.n, 0, 'no task.completed event carries salvage_close');

      // E3-PWA: exactly one progress event with the resume note, before the close.
      const progressEvents = fx.db.prepare(
        "SELECT event_id, payload_json FROM events WHERE task_id = ? AND kind = 'task.progress' ORDER BY event_id",
      ).all(t1.task_id) as Array<{ event_id: number; payload_json: string }>;
      const notes = progressEvents.filter((e) => {
        try { return (JSON.parse(e.payload_json) as { step?: string }).step === closeResume.CLOSE_RESUME_PROGRESS_NOTE; }
        catch { return false; }
      });
      assert.equal(notes.length, 1, `exactly one CLOSE_RESUME_PROGRESS_NOTE event, got ${JSON.stringify(progressEvents.map((e) => e.payload_json))}`);
      const completed = fx.db.prepare(
        "SELECT event_id FROM events WHERE task_id = ? AND kind = 'task.completed' ORDER BY event_id",
      ).all(t1.task_id) as Array<{ event_id: number }>;
      assert.equal(completed.length, 1, 'exactly one task.completed event');
      assert.ok(notes[0]!.event_id < completed[0]!.event_id, 'the progress note is ordered before the close');

      // E7-PWA: the hold text is never the answer.
      assert.notEqual(row.result_summary, HOLD_TEXT, 'the hold text never becomes the summary');
      assert.notEqual(row.result_short, HOLD_TEXT, 'the hold text never becomes the short');
    } finally {
      await teardown(engine, fake, restore, fx);
    }
  });

  it('E4-PWA: hold, hold — the bound spends and the exhausted ask parks the task awaiting_input', async () => {
    const fx = makeFixture();
    const restore = pinEnv(fx.dir);
    const fake = makeFake(fx);
    const h = await makeSurface(fx, fake);
    fake.setMode('hold');
    await bootWithLane(fx);
    const engine = await startChannelEngine(engineDeps(fx, h));
    try {
      const t1 = createTask(fx.db, TENANT_ID, { source: 'text', requestText: 'e2e: find the code word' });
      fake.setTaskId(t1.task_id);
      await appendRouteEntry(fx.tgQueue, {
        taskId: t1.task_id, tenantId: TENANT_ID, chatId: 0, threadId: 5,
        text: `[Voice inbox task ${t1.task_id}] awaiting placement`,
      });
      // Both invocations answer hold — the second settle exhausts the bound
      // and asks.
      await waitFor(
        () => {
          engine.kick();
          return taskState(fx, t1.task_id) === 'awaiting_input';
        },
        'the task to reach awaiting_input via the exhausted ask',
      );

      // Auto-rescue (close-resume 2026-11-13): the nudge is spent after the
      // second hold, so TWO bounded rescues re-dispatch (dispatches 3-4,
      // each carrying AUTO_RESCUE_NOTE) before the cap parks the task on
      // the operator ask.
      assert.equal(fake.calls.length, 4, `exactly 4 dispatches (2 holds + ${closeResume.AUTO_RESCUE_MAX} auto-rescues), got ${fake.calls.length}`);
      assert.ok(
        fake.calls[2]!.prompt.includes(closeResume.AUTO_RESCUE_NOTE),
        'dispatch 3 carries the auto-rescue note',
      );
      assert.ok(
        fake.calls[3]!.prompt.includes(closeResume.AUTO_RESCUE_NOTE),
        'dispatch 4 carries the auto-rescue note',
      );
      const rec = records(fx, LANE)['t-1'] as { closeResumes?: number; autoRescues?: number };
      assert.equal(rec.closeResumes, 1, 'the bound counter stays at MAX');
      assert.equal(rec.autoRescues, closeResume.AUTO_RESCUE_MAX, 'both auto-rescues are stamped on the record');

      const asks = fx.db.prepare(
        "SELECT prompt, params_json, status FROM input_requests WHERE task_id = ? AND status = 'pending'",
      ).all(t1.task_id) as Array<{ prompt: string; params_json: string; status: string }>;
      assert.equal(asks.length, 1, `one pending ask, got ${JSON.stringify(asks)}`);
      assert.equal(asks[0]!.prompt, closeResume.CLOSE_RESUME_EXHAUSTED_PROMPT, 'the ask prompt is pa-core\'s exhausted prompt');
      assert.deepEqual(
        (JSON.parse(asks[0]!.params_json) as { options?: string[] }).options,
        ['Try again', 'Answer with what you have'],
        'the ask options are the exhausted choice pair',
      );

      const closes = fx.db.prepare(
        "SELECT COUNT(*) AS n FROM events WHERE task_id = ? AND kind = 'task.completed'",
      ).get(t1.task_id) as { n: number };
      assert.equal(closes.n, 0, 'the task is never closed with the hold text');

      // E7-PWA: no result row carries the hold text.
      const row = fx.db.prepare('SELECT result_summary, result_short FROM tasks WHERE task_id = ?').get(t1.task_id) as {
        result_summary: string | null; result_short: string | null;
      };
      assert.notEqual(row.result_summary, HOLD_TEXT);
      assert.notEqual(row.result_short, HOLD_TEXT);
    } finally {
      await teardown(engine, fake, restore, fx);
    }
  });
});
