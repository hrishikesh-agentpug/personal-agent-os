/**
 * Retired-switches E2E (retire-switches wave, PK-C): the follow-up engine, the
 * unified lane engine, serial conversations, the reader and thread notes are
 * unconditional. No env var and no `voice_inbox` / `bot` key selects an old
 * path, and a retired key left in a user's config.yaml is ignored silently.
 *
 *   RV1  channels.pwa.enabled + inbox_topic only: the follow-up engine runs,
 *        a routed entry lands on the thread store, no legacy lane file;
 *   RV2  the same with every retired env var and YAML key set to its old
 *        "off" value: identical result, no warn line naming a retired switch;
 *   RV3  the follow-up engine throwing at construction: the engine keeps
 *        serving, one `error` log, one `followups-start-failed` infra alert;
 *   RV4  loadConfig drops every retired field;
 *   RV5  conversation notes are always on: no `thread_notes` key (or a leftover
 *        `thread_notes: off`) still builds the notes engine, logs "conversation
 *        notes on", warns nothing, and loadConfig returns no `threadNotes`.
 *
 * Harness copied from pwa-unified-engine-e2e.test.ts (makeFixture, pinEnv,
 * writeConfig, makeSurface, engineDeps, records, routeIntoLane). Only the LLM
 * worker is faked (a runTurnFn that returns at once).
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
import { loadConfig } from '../config.js';
import { openLedger, upsertTenant, createTask, tenantIdForTelegramUser } from '../ledger.js';
import {
  drainRouteQueue,
  type RouteQueueEntry,
} from '../../../../pa/dist/src/lib/route-queue-drain.js';
import * as infraAlertsMod from '../../../../pa/dist/src/lib/maintenance/jobs/async-escalation-router.js';

const threadStore = await import('../../../../pa/dist/src/lib/lane-engine/thread-store.js');
const laneExecutor = await import('../../../../pa/dist/src/lib/lane-engine/executor.js');

const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..', '..', '..', '..');
const SCRIPTS_DIR = join(REPO_ROOT, 'projects', 'voice-inbox', 'scripts');
const TENANT_ID = tenantIdForTelegramUser(42);
const LANE = '0_5';

interface Fixture {
  dir: string;
  viDir: string;
  tgQueue: string;
  pwaQueue: string;
  db: Database.Database;
  cleanup: () => void;
}

function makeFixture(): Fixture {
  const dir = mkdtempSync(join(tmpdir(), 'vi-unified-e2e-'));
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

function pinEnv(dir: string, extra: Record<string, string | undefined> = {}): () => void {
  const names: Record<string, string | undefined> = {
    PA_HOME: dir,
    PA_VOICE_INBOX_ENGINE: undefined,
    TYPESAFE_API_KEY: undefined,
    PA_NOTIFY_DISABLED: '1',
    PA_VOICE_INBOX_PWA_LANE_MAX_RUNNING: undefined,
    PA_MAX_RUNNING_THREADS_PER_TOPIC: undefined,
    ...extra,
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

function writeConfig(fx: Fixture, viExtraYaml = '', topExtraYaml = ''): void {
  writeFileSync(
    join(fx.dir, 'config.yaml'),
    'workers:\n' +
    '  - name: e2e-fake\n    command: node\n    args: []\n    check: "node --version"\n' +
    `voice_inbox:\n  inbox_topic: "0_0"\n${viExtraYaml}channels:\n${MAIN_CHANNELS}` +
    'topics:\n  mint_policy: open\n' + topExtraYaml,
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

async function waitFor(cond: () => boolean | Promise<boolean>, what: string, timeoutMs = 45_000): Promise<void> {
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

interface SurfaceHarness { pa: PaSurface }

async function makeSurface(): Promise<SurfaceHarness> {
  const real = await loadEnginePa();
  return {
    pa: {
      ...real,
      loadSecrets: async () => ({}),
      runWithFailover: async () => {
        throw new Error('runWithFailover must never run in the hermetic suite — runTurnFn owns dispatch');
      },
      listWorkerPids: async () => [],
      getProcessSnapshot: async () => new Map(),
      stopWorkerByResource: async () => 0,
      isProcessAlive: () => false,
      killProcessTree: () => {
        throw new Error('killProcessTree must never run in the hermetic suite');
      },
      infraAlerts: infraAlertsMod,
    },
  };
}

interface LogLine { level: 'info' | 'warn' | 'error'; msg: string }

function engineDeps(fx: Fixture, h: SurfaceHarness, logs: LogLine[], over: Record<string, unknown> = {}): any {
  return {
    voiceInboxDirPath: fx.viDir,
    paHomeDir: fx.dir,
    pwaQueuePath: fx.pwaQueue,
    configPath: join(fx.dir, 'config.yaml'),
    sweepMs: 3_600_000,
    kickMinIntervalMs: 0,
    loadPa: async () => h.pa,
    runTurnFn: async () => ({ output: 'turn done', worker: 'e2e-fake' }),
    logFn: (level: LogLine['level'], msg: string) => { logs.push({ level, msg }); },
    ...over,
  };
}

/** The unified thread store file for one lane: an object keyed by record id. */
function records(fx: Fixture, key: string): Record<string, Record<string, unknown>> {
  return JSON.parse(readFileSync(join(fx.viDir, 'lane-threads', `${key}.json`), 'utf8')) as Record<string, Record<string, unknown>>;
}

/** Route a task into lane 0_5 with the REAL route_task.py, then kick the
 *  engine once its cross-process queue line has landed. */
async function routeIntoLane(
  fx: Fixture,
  engine: { kick: () => void },
  taskId: string,
  opts: { continues?: string } = {},
): Promise<void> {
  await expectPyOk(
    'route_task.py',
    ['--task', taskId, '--topic', LANE, '--reason', 'unified e2e',
      ...(opts.continues !== undefined ? ['--continues', opts.continues] : [])],
    fx.dir,
  );
  await waitFor(
    () => queueLines(fx.pwaQueue).some((l) => (JSON.parse(l) as RouteQueueEntry).task_id === taskId),
    `route_task.py line for ${taskId} to land in the pwa file`,
  );
  engine.kick();
}

/** Boot: registry + config, mint lane 0_5 for real, pre-drain its line. */
async function boot(fx: Fixture, viExtraYaml = '', topExtraYaml = ''): Promise<void> {
  writeRegistry(fx);
  writeConfig(fx, viExtraYaml, topExtraYaml);
  const mintTask = createTask(fx.db, TENANT_ID, { source: 'text', requestText: 'seed lane' });
  await expectPyOk(
    'route_task.py',
    ['--task', mintTask.task_id, '--topic', '0_0', '--reason', 'seed lane',
      '--create-topic', '--topic-name', 'Retired Switches Lane', '--channel', 'pwa'],
    fx.dir,
  );
  await drainRouteQueue({ queuePath: fx.pwaQueue, injectFn: () => {}, channelPolicy: { own: 'pwa' } });
  assert.equal(queueLines(fx.pwaQueue).length, 0, 'pre-drain consumed the mint entry');
}

async function teardown(engine: { stop: () => Promise<void> }, restore: () => void, fx: Fixture): Promise<void> {
  await engine.stop();
  await laneExecutor._waitForThreadExecutionsForTest();
  threadStore._resetThreadStoreConfigForTest();
  threadStore._clearThreadsForTest();
  restore();
  fx.cleanup();
}

/** Every retired key, at its old "off" value (RV2, RV4). */
const RETIRED_VI_YAML =
  '  followups: legacy\n  conversation_mode: parallel\n  ask_reader: off\n  turn_parts: false\n  thread_notes_auto: false\n';
const RETIRED_TOP_YAML = 'bot:\n  engine:\n    pwa: lanes\n';

/** Route one task into 0_5 and prove the unified thread store carries it. */
async function proveUnifiedRouting(fx: Fixture, engine: { kick: () => void }): Promise<void> {
  const task = createTask(fx.db, TENANT_ID, { source: 'text', requestText: 'retired switches probe' });
  await routeIntoLane(fx, engine, task.task_id);
  await waitFor(
    () => existsSync(join(fx.viDir, 'lane-threads', `${LANE}.json`)) && Object.keys(records(fx, LANE)).length > 0,
    `the thread store to hold a record on ${LANE}`,
  );
  assert.ok(Object.keys(records(fx, LANE)).length > 0, 'a record on 0_5 in the thread store');
  assert.equal(existsSync(join(fx.viDir, 'lanes', `${LANE}.json`)), false, 'no legacy lane file for 0_5');
}

describe('retired switches: the engine has one path (PK-C)', () => {
  it('RV1: channels.pwa.enabled + inbox_topic only — follow-ups run, routing rides the thread store', async () => {
    const fx = makeFixture();
    const restore = pinEnv(fx.dir);
    const h = await makeSurface();
    const logs: LogLine[] = [];
    await boot(fx);
    const engine = await startChannelEngine(engineDeps(fx, h, logs));
    try {
      assert.ok(engine.followups !== undefined, 'follow-up engine runs with no followups key');
      assert.ok(logs.some((l) => l.msg === 'follow-ups v2 on (undo window 10 s)'), 'the follow-ups-on log line');
      await proveUnifiedRouting(fx, engine);
    } finally {
      await teardown(engine, restore, fx);
    }
  });

  it('RV2: every retired env var and YAML key at its old off value changes nothing and warns nothing', async () => {
    const fx = makeFixture();
    const restore = pinEnv(fx.dir, {
      PA_VOICE_INBOX_LANE_ENGINE: 'lanes',
      PA_FOLLOWUPS_V2: '0',
      PA_ASK_READER: '0',
      PA_THREAD_NOTES: '0',
    });
    const h = await makeSurface();
    const logs: LogLine[] = [];
    await boot(fx, RETIRED_VI_YAML, RETIRED_TOP_YAML);
    const engine = await startChannelEngine(engineDeps(fx, h, logs));
    try {
      assert.ok(engine.followups !== undefined, 'follow-up engine runs with no followups key');
      assert.ok(logs.some((l) => l.msg === 'follow-ups v2 on (undo window 10 s)'), 'the follow-ups-on log line');
      await proveUnifiedRouting(fx, engine);
      const offending = logs.filter((l) => l.level === 'warn' && /lane engine|followups|PA_/.test(l.msg));
      assert.deepEqual(offending, [], 'no warn line names a retired switch');
    } finally {
      await teardown(engine, restore, fx);
    }
  });

  it('RV3: a follow-up engine that throws at construction fails loud and the engine keeps serving', async () => {
    const fx = makeFixture();
    const restore = pinEnv(fx.dir);
    const h = await makeSurface();
    const logs: LogLine[] = [];
    await boot(fx);
    const engine = await startChannelEngine(engineDeps(fx, h, logs, {
      createFollowupEngineFn: () => { throw new Error('boom'); },
    }));
    try {
      assert.equal(engine.enabled(), true);
      assert.equal(engine.followups, undefined);
      const errors = logs.filter((l) => l.level === 'error');
      assert.deepEqual(errors.map((l) => l.msg), ['follow-ups could not start: boom']);
      const alerts = JSON.parse(readFileSync(join(fx.dir, 'infra-alerts.json'), 'utf8')) as Record<string, { subject: string; body: string }>;
      assert.equal(alerts['followups-start-failed']?.subject, 'Follow-ups could not start');
      assert.equal(
        alerts['followups-start-failed']?.body,
        'The app server started without the follow-up engine: boom. Messages sent into a busy conversation queue as plain turns until the server restarts cleanly.',
      );
    } finally {
      await teardown(engine, restore, fx);
    }
  });

  it('RV4: loadConfig drops every retired field', () => {
    const fx = makeFixture();
    try {
      writeConfig(fx, RETIRED_VI_YAML, RETIRED_TOP_YAML);
      const cfg = loadConfig(join(fx.dir, 'config.yaml')) as unknown as Record<string, unknown>;
      const keys = Object.keys(cfg);
      for (const gone of ['followups', 'conversationMode', 'askReader', 'turnParts', 'threadNotesAuto']) {
        assert.equal(keys.includes(gone), false, `loadConfig no longer returns ${gone}`);
      }
      assert.ok(keys.includes('followupsUndoSeconds'), 'the tuning knobs stay');
    } finally {
      fx.cleanup();
    }
  });

  for (const [label, viYaml] of [['no thread_notes key', ''], ['a leftover thread_notes: off', '  thread_notes: off\n']] as const) {
    it(`RV5: conversation notes are always on with ${label}`, async () => {
      const fx = makeFixture();
      const restore = pinEnv(fx.dir, { PA_THREAD_NOTES: '0' });
      const h = await makeSurface();
      const logs: LogLine[] = [];
      await boot(fx, viYaml);
      const engine = await startChannelEngine(engineDeps(fx, h, logs));
      try {
        assert.ok((engine as unknown as { notesEngine?: unknown }).notesEngine !== undefined, 'the notes engine is built');
        assert.ok(logs.some((l) => l.msg === 'conversation notes on'), 'the notes-on log line');
        const offending = logs.filter((l) => l.level === 'warn' && /thread_notes|conversation notes|\[config\]/.test(l.msg));
        assert.deepEqual(offending, [], 'no warn line names the notes switch');
        const cfg = loadConfig(join(fx.dir, 'config.yaml')) as unknown as Record<string, unknown>;
        assert.equal(Object.keys(cfg).includes('threadNotes'), false, 'loadConfig returns no threadNotes');
      } finally {
        await teardown(engine, restore, fx);
      }
    });
  }
});
