/**
 * WP-A5 (annotation-comments SPEC §5 "WP-A5 — E2E: a comments reply joins the
 * running thread") — a comments reply must JOIN the running conversation's
 * lane record, never mint a sibling turn.
 *
 *   J1  the reply is created the way WP-A1's fixed client POSTs it — a task
 *       with `steerMode: 'auto'` — and routed with `--continues <root>`: the
 *       drain settles 'auto' → 'queue' (the routing-brain's steer ask), the
 *       steer arm APPENDS the reply's text to the RUNNING record's
 *       pendingInput and unites the voice task ids. ONE record for the
 *       conversation, the reply rides the running turn, and after that turn
 *       settles the drained input runs as the SAME record's next turn (the
 *       same resource) — still no second record.
 *
 * The reply text is the REAL composed text: `buildAnnotationReplyText` from
 * `public/annotate-core.js`, loaded whole in a `new Function` sandbox (the
 * annotate-core.test.ts idiom) — no hand-written stand-in.
 *
 * OBSERVED (not a spec assertion, recorded because it is the live shape): in
 * the SERIAL configuration the unsteered reply never reaches the store while
 * the turn runs — the drain's serial admission holds it ("holding a
 * follow-up until the conversation's running work finishes"). The reply still
 * misses the running turn; there it misses it as a HOLD, not as a sibling
 * record. The steer is what makes it JOIN.
 *
 * Harness: copied whole from `pwa-unified-engine-e2e.test.ts` (the real pa-core
 * thread store, the real pwa adapter + steer arms, the real python
 * route_task.py / task_telemetry.py / task_complete.py on a hermetic scratch
 * PA_HOME). Only the LLM worker is faked (a subprocess driver that holds every
 * job until the test releases it) and the routing-brain's steer ask is stubbed
 * (`resolveSteerAuto` → 'queue', no network — the production default for an
 * additive reply).
 *
 * Hermeticity: `process.env.PA_HOME` is pinned to a temp dir, so the real
 * pa/dist modules read the scratch ledger. The live ledger, the live server
 * and the live topic registry are never touched.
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
import type { LaneDispatch } from '../lane-executor.js';
import { openLedger, upsertTenant, createTask, tenantIdForTelegramUser } from '../ledger.js';
import {
  drainRouteQueue,
  type RouteQueueEntry,
} from '../../../../pa/dist/src/lib/route-queue-drain.js';

const threadStore = await import('../../../../pa/dist/src/lib/lane-engine/thread-store.js');
const laneExecutor = await import('../../../../pa/dist/src/lib/lane-engine/executor.js');

// dist/tests/<file>.js → repo root is four segments up (same result under
// src/tests/ for a source-run suite).
const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..', '..', '..', '..');
const PKG_ROOT = join(REPO_ROOT, 'projects', 'voice-inbox');
const SCRIPTS_DIR = join(REPO_ROOT, 'projects', 'voice-inbox', 'scripts');
const TENANT_ID = tenantIdForTelegramUser(42);
const LANE = '0_5';

// ---------------------------------------------------------------------------
// Fixture + env helpers (copied from pwa-unified-engine-e2e.test.ts; pinEnv
// gains the unified engine env)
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
  const dir = mkdtempSync(join(tmpdir(), 'vi-ann-reply-e2e-'));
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

/** Same config writer as pwa-unified-engine-e2e.test.ts. */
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

// ---------------------------------------------------------------------------
// The REAL pa surface, hermetically bounded (copied from pwa-unified-engine-e2e)
// ---------------------------------------------------------------------------

interface KillRecord { resource: string; dispatchId?: string }

interface SurfaceHarness {
  pa: PaSurface;
  kills: KillRecord[];
  liveDispatches: Map<string, string>;
  /** Resources a proven kill took down — a killed worker never completes. */
  killed: Set<string>;
  /** Wired by the driver: a proven kill terminates THAT dispatch (the tree is
   *  gone immediately). */
  onKilled?: (resource: string) => void;
  loadPaCalls: number;
}

async function makeSurface(): Promise<SurfaceHarness> {
  const real = await loadEnginePa();
  const kills: KillRecord[] = [];
  const liveDispatches = new Map<string, string>();
  const killed = new Set<string>();
  const h: SurfaceHarness = { pa: real, kills, liveDispatches, killed, loadPaCalls: 0 };
  h.pa = {
    ...real,
    loadSecrets: async () => ({}),
    runWithFailover: async () => {
      throw new Error('runWithFailover must never run in the hermetic suite — runTurnFn owns dispatch');
    },
    listWorkerPids: async () => [],
    // WP-9b: the reconciler and restart adoption read ONE process snapshot;
    // never the live process table here (a WMI read reshapes the timing).
    getProcessSnapshot: async () => new Map(),
    stopWorkerByResource: async (resource: string, _deps?: unknown, expectedDispatchId?: string) => {
      kills.push({ resource, dispatchId: expectedDispatchId });
      if (expectedDispatchId === undefined) return 0;
      if (h.liveDispatches.get(resource) !== expectedDispatchId) return 0;
      killed.add(resource);
      h.onKilled?.(resource);
      return 1;
    },
    isProcessAlive: () => false,
    killProcessTree: () => {
      throw new Error('killProcessTree must never run in the hermetic suite');
    },
    // WP-A5: the routing-brain's steer ask is stubbed — 'queue' is the
    // production default for an ADDITIVE reply (the comments turn), and the
    // ask must never reach the network from a hermetic suite.
    resolveSteerAuto: async () => 'queue',
  };
  return h;
}

function engineDeps(fx: Fixture, h: SurfaceHarness, over: Partial<Parameters<typeof startChannelEngine>[0]> = {}) {
  return {
    voiceInboxDirPath: fx.viDir,
    paHomeDir: fx.dir,
    pwaQueuePath: fx.pwaQueue,
    configPath: join(fx.dir, 'config.yaml'),
    sweepMs: 3_600_000,
    kickMinIntervalMs: 0,
    loadPa: async () => {
      h.loadPaCalls += 1;
      return h.pa;
    },
    logFn: () => {},
    ...over,
  };
}

// ---------------------------------------------------------------------------
// The fake worker (copied from pwa-unified-engine-e2e.test.ts): records every
// job, holds it until the test releases it.
// ---------------------------------------------------------------------------

interface DriverHarness {
  jobs: LaneDispatch[];
  /** Resource → held-until-released gate. Every job waits on its own gate. */
  holds: Map<string, { promise: Promise<void>; release: () => void }>;
  liveDispatches: Map<string, string>;
  /** Resources whose dispatch is currently inside runTurnFn. */
  live: Set<string>;
  /** Conversation id → dispatches currently live for it. */
  liveConversations: Map<string, number>;
  hold: (resource: string) => void;
  release: (resource: string) => void;
  /** The kill seam: terminate the dispatch currently holding `resource`. */
  onKilled: (resource: string) => void;
  runTurnFn: (job: LaneDispatch) => Promise<{ output: string; worker: string }>;
}

function makeDriver(fx: Fixture, liveDispatches: Map<string, string>, _killed: Set<string>): DriverHarness {
  const jobs: LaneDispatch[] = [];
  const holds = new Map<string, { promise: Promise<void>; release: () => void }>();
  const live = new Set<string>();
  const liveConversations = new Map<string, number>();
  /** resource → the dispatch currently holding it (per-dispatch kill target). */
  const holderOf = new Map<string, { conv: string | undefined; token: object; counted: boolean }>();
  const terminated = new Set<object>();
  const countLive = (conv: string | undefined, delta: 1 | -1): void => {
    if (conv === undefined) return;
    const n = (liveConversations.get(conv) ?? 0) + delta;
    if (n <= 0) liveConversations.delete(conv);
    else liveConversations.set(conv, n);
  };
  const hold = (resource: string): void => {
    if (holds.has(resource)) return;
    let release!: () => void;
    const promise = new Promise<void>((r) => { release = r; });
    holds.set(resource, { promise, release });
  };
  const release = (resource: string): void => { holds.get(resource)?.release(); };
  /** The killed run's staleness probe: the record's runSeq (best-effort — an
   *  unreadable store yields undefined, which differs from any entry value). */
  const runSeqOf = (job: LaneDispatch): unknown => {
    try {
      return records(fx, job.key)?.[`t-${job.th}`]?.runSeq;
    } catch {
      return undefined;
    }
  };
  const onKilled = (resource: string): void => {
    const holder = holderOf.get(resource);
    if (holder !== undefined) {
      terminated.add(holder.token);
      if (holder.counted) countLive(holder.conv, -1);
      holder.counted = false;
    }
    holds.get(resource)?.release();
  };
  const runTurnFn = async (job: LaneDispatch): Promise<{ output: string; worker: string }> => {
    const token: object = {};
    jobs.push(job);
    live.add(job.resource);
    if (job.conversation_id !== undefined) countLive(job.conversation_id, 1);
    holderOf.set(job.resource, { conv: job.conversation_id, token, counted: true });
    const dispatchId = `disp-${job.resource}`;
    liveDispatches.set(job.resource, dispatchId);
    try {
      const taskId = job.task_ids[0];
      // A routed work turn's playbook leads with `[Voice task <id>`; a batched
      // release leads with the batch header, and a redirect resume leads with
      // its origin turn's text. Only the plain work turn owns its task's
      // telemetry/completion lifecycle in this harness; an inbox turn runs the
      // REAL route_task.py the injection text names.
      const isWorkPlaybook = job.text.startsWith('[Voice task ') || job.text.includes('task_telemetry.py');
      const isInboxPlaybook = job.text.startsWith('[Voice inbox task ');
      if (isWorkPlaybook && !isInboxPlaybook) {
        await expectPyOk('task_telemetry.py', ['start', '--task', taskId], fx.dir, {
          PA_WORKER_RESOURCE: job.resource,
          PA_WORKER_DISPATCH_ID: dispatchId,
        });
      }
      await holds.get(job.resource)?.promise;
      if (terminated.has(token)) {
        const runSeqAtEntry = runSeqOf(job);
        await waitFor(
          () => runSeqOf(job) !== runSeqAtEntry,
          'the steer bump to stale the killed run',
          5_000,
        );
        throw new Error('dispatch killed (worker tree gone)');
      }
      if (isWorkPlaybook && !isInboxPlaybook) {
        await expectPyOk('task_complete.py', ['--task', taskId, '--summary', 'done'], fx.dir);
      }
      if (isInboxPlaybook) {
        const m = /--task (\S+) --topic <chatId>_<threadId>/.exec(job.text);
        assert.ok(m !== null, `inbox playbook carried no route_task.py template: ${job.text.slice(0, 200)}`);
        await expectPyOk(
          'route_task.py',
          ['--task', m[1], '--topic', LANE, '--reason', 'e2e', '--title', 'e2e'],
          fx.dir,
        );
      }
      return { output: 'turn done', worker: 'e2e-fake' };
    } finally {
      live.delete(job.resource);
      liveDispatches.delete(job.resource);
      const holder = holderOf.get(job.resource);
      if (holder?.token === token) {
        if (holder.counted) countLive(holder.conv, -1);
        holderOf.delete(job.resource);
      }
    }
  };
  return { jobs, holds, liveDispatches, live, liveConversations, hold, release, onKilled, runTurnFn };
}

/** The unified thread store file for one lane: an object keyed by record id. */
function records(fx: Fixture, key: string): Record<string, Record<string, unknown>> {
  return JSON.parse(readFileSync(join(fx.viDir, 'lane-threads', `${key}.json`), 'utf8')) as Record<string, Record<string, unknown>>;
}

/** The lane store's records, tolerating a lane that has no file yet. */
function laneRecords(fx: Fixture, key: string): Record<string, Record<string, unknown>> {
  try {
    return records(fx, key);
  } catch {
    return {};
  }
}

function taskState(fx: Fixture, taskId: string): string {
  const row = fx.db.prepare('SELECT state FROM tasks WHERE task_id = ?').get(taskId) as { state: string } | undefined;
  return row?.state ?? '<absent>';
}

/** Fire-and-forget task_steer.py spawns (landings, outcomes) need a beat
 *  inside the fixture's lifetime — else teardown deletes the ledger under
 *  them and the suite prints a spurious nonzero exit. */
async function settleFireAndForgetRecords(): Promise<void> {
  await new Promise((r) => setTimeout(r, 1_500));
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

/** Boot: registry + config, mint lane 0_5 for real, pre-drain its
 *  line. Call BEFORE startChannelEngine. */
async function bootWithLane(fx: Fixture, extraYaml = ''): Promise<void> {
  writeRegistry(fx);
  writeConfig(fx, MAIN_CHANNELS, extraYaml);
  const mintTask = createTask(fx.db, TENANT_ID, { source: 'text', requestText: 'seed lane' });
  await expectPyOk(
    'route_task.py',
    ['--task', mintTask.task_id, '--topic', '0_0', '--reason', 'seed unified lane',
      '--create-topic', '--topic-name', 'Unified Lane', '--channel', 'pwa'],
    fx.dir,
  );
  assert.ok(queueLines(fx.pwaQueue).length >= 1, 'the mint entry landed in the pwa file');
  await drainRouteQueue({ queuePath: fx.pwaQueue, injectFn: () => {}, channelPolicy: { own: 'pwa' } });
  assert.equal(queueLines(fx.pwaQueue).length, 0, 'pre-drain consumed the mint entry');
}

/** Dispatch the conversation root into lane 0_5 and hold it running. */
async function dispatchRootAndHold(
  fx: Fixture,
  engine: { kick: () => void },
  driver: DriverHarness,
): Promise<string> {
  const root = createTask(fx.db, TENANT_ID, { source: 'text', requestText: 'the unified root' });
  driver.hold(`pwa-${LANE}-th1`);
  await routeIntoLane(fx, engine, root.task_id);
  await waitFor(
    () => driver.jobs.some((j) => j.resource === `pwa-${LANE}-th1`),
    'the root dispatch on pwa-0_5-th1',
  );
  await waitFor(
    () => taskState(fx, root.task_id) === 'running',
    'the root task to reach running (telemetry stamped inside the held turn)',
  );
  return root.task_id;
}

/** Every engine-owned teardown step, in the harness's order. */
async function teardown(
  engine: { stop: () => Promise<void> },
  driver: DriverHarness,
  restore: () => void,
  fx: Fixture,
  settled = false,
): Promise<void> {
  if (settled) await settleFireAndForgetRecords();
  for (const hnd of driver.holds.values()) hnd.release();
  await engine.stop();
  // A released held turn keeps its executor running past stop(); let it
  // settle BEFORE the store is reset, or its next loop iteration reads the
  // NEXT case's store (same lane key, same record ids) under full-suite load.
  await laneExecutor._waitForThreadExecutionsForTest();
  threadStore._resetThreadStoreConfigForTest();
  threadStore._clearThreadsForTest();
  restore();
  fx.cleanup();
}

// ---------------------------------------------------------------------------
// The composed comments reply (the REAL producer: public/annotate-core.js)
// ---------------------------------------------------------------------------

const CORE_EXPORTS = ['normalizeAnnText', 'clampAnnQuote', 'annOrdinalWord', 'buildAnnotationReplyText'];

/** `public/annotate-core.js` is a DOM-free classic script — evaluated whole
 *  with the DOM globals shadowed to undefined (annotate-core.test.ts idiom). */
function loadCore(): Record<string, any> {
  const src = readFileSync(join(PKG_ROOT, 'public', 'annotate-core.js'), 'utf8');
  const factory = new Function(
    'document', 'window', 'localStorage',
    src + '\n; return { ' + CORE_EXPORTS.join(', ') + ' };',
  );
  return factory(undefined, undefined, undefined);
}

/** The operator's comments reply: one typed comment under one quoted passage
 *  of the answer (the shape WP-A1's fixed client composes and POSTs). */
function composeCommentsReply(rootTaskId: string): string {
  const core = loadCore();
  const reply = core.buildAnnotationReplyText([
    {
      id: 'ann-1',
      taskId: rootTaskId,
      quote: 'the CTC figure is wrong',
      before: '',
      after: '',
      comment: 'use API versioning instead',
      createdAt: 1,
    },
  ], '');
  assert.notEqual(reply, '', 'the composed comments reply is non-empty');
  assert.ok(reply.includes('On "'), `the composed reply names its quote: ${reply}`);
  assert.ok(!reply.includes('\r'), 'the composed reply carries LF only');
  return reply;
}

/** The records of one lane that serve the given conversation. */
function conversationRecords(fx: Fixture, conversationId: string): Array<[string, Record<string, unknown>]> {
  return Object.entries(laneRecords(fx, LANE)).filter(([, rec]) => rec.conversationId === conversationId);
}

// ===========================================================================

/**
 * ONE case: the comments reply, created either with `steerMode: 'auto'` (the
 * shape WP-A1's fixed client POSTs) or WITHOUT it (today's client), routed
 * into the running conversation's lane.
 *
 * `steerMode: 'auto'` ⇒ the reply JOINS the running record (J1).
 */
async function runJoinCase(opts: { steerMode: 'auto' }): Promise<void> {
  const fx = makeFixture();
  const restore = pinEnv(fx.dir);
  const h = await makeSurface();
  const driver = makeDriver(fx, h.liveDispatches, h.killed);
  h.onKilled = driver.onKilled;
  await bootWithLane(fx);
  const engine = await startChannelEngine(engineDeps(fx, h, { runTurnFn: driver.runTurnFn, maxConcurrentPerLane: 1 }));
  try {
    const rootId = await dispatchRootAndHold(fx, engine, driver);
    const replyText = composeCommentsReply(rootId);

    // The comments task, created exactly as WP-A1's fixed client POSTs it: the
    // reply text, the continuing conversation, and `steerMode: 'auto'` (the
    // client did not pick a mode — the routing brain settles it).
    const comments = createTask(fx.db, TENANT_ID, {
      source: 'text',
      requestText: replyText,
      conversationId: rootId,
      supersedeAtJoin: false,
      steerMode: opts.steerMode,
    });
    await routeIntoLane(fx, engine, comments.task_id, { continues: rootId });

    // --- J1: the reply joined the running record --------------------------
    // The wait covers BOTH shapes on purpose: the join (one record carrying
    // the queued reply) OR a sibling record. The assertion below is the
    // discriminator — a sibling makes the count 2 and it goes red here.
    await waitFor(
      () => {
        const recs = conversationRecords(fx, rootId);
        if (recs.length !== 1) return recs.length >= 2;
        const p = recs[0][1].pendingInput;
        // The steer arm writes the queued text and the united voiceTaskIds
        // as two store writes; wait for BOTH, or a loaded run reads the
        // record between them (2026-10-23 full-suite flake).
        const ids = recs[0][1].voiceTaskIds;
        return Array.isArray(p) && p.length > 0 && Array.isArray(ids) && (ids as string[]).includes(comments.task_id);
      },
      'the comments reply to reach the lane store (queued on the running record, or a sibling record)',
      10_000,
    );

    const convRecs = conversationRecords(fx, rootId);
    assert.equal(convRecs.length, 1, 'exactly ONE record serves the conversation');
    const rec = convRecs[0][1];
    assert.deepEqual(
      Object.keys(laneRecords(fx, LANE)),
      [convRecs[0][0]],
      'the lane store holds only that record — no sibling turn was minted',
    );
    assert.ok(
      (rec.voiceTaskIds as string[]).includes(comments.task_id),
      `the record's voiceTaskIds carry the comments task: ${JSON.stringify(rec.voiceTaskIds)}`,
    );
    assert.ok(
      (rec.voiceTaskIds as string[]).includes(rootId),
      `the record's voiceTaskIds still carry the root task: ${JSON.stringify(rec.voiceTaskIds)}`,
    );

    const pending = rec.pendingInput as string[];
    const queued = pending[pending.length - 1];
    const replyHeader = replyText.split('\n')[0];
    assert.ok(queued.includes(replyText), 'the queued text carries the composed comments reply verbatim');
    assert.ok(queued.includes(replyHeader), `the queued text carries the comments header: ${replyHeader}`);
    assert.ok(queued.includes('On "'), 'the queued text carries the quote head of the comment');

    // --- nothing ran beside the running turn ------------------------------
    assert.deepEqual(
      driver.jobs.map((j) => j.resource),
      [`pwa-${LANE}-th1`],
      'the only dispatch so far is the running turn on pwa-0_5-th1',
    );

    // --- the drained reply runs as the SAME record's next turn -------------
    driver.release(`pwa-${LANE}-th1`);
    await waitFor(
      () => driver.jobs.length >= 2,
      'the drained reply to dispatch as the next turn',
      15_000,
    );
    assert.equal(
      driver.jobs[1].resource,
      `pwa-${LANE}-th1`,
      'the next turn rides the SAME resource — the record never restarted on a new th',
    );
    assert.equal(
      driver.jobs[1].text,
      driver.jobs[0].text,
      'the next turn carries the SAME goal — the queue arm queues the reply, it never rewrites the goal',
    );
    assert.ok(
      driver.jobs.every((j) => j.resource === `pwa-${LANE}-th1`),
      `no dispatch ever left pwa-0_5-th1: ${JSON.stringify(driver.jobs.map((j) => j.resource))}`,
    );
    await waitFor(
      () => (laneRecords(fx, LANE)[convRecs[0][0]].pendingInput as string[]).length === 0,
      'the record to drain its pending input',
      15_000,
    );
    assert.deepEqual(
      Object.keys(laneRecords(fx, LANE)),
      [convRecs[0][0]],
      'still ONE record — the reply never minted a sibling turn (no t-2)',
    );
    // Let the resumed turn settle before teardown deletes the scratch dir.
    await waitFor(
      () => ['done', 'failed', 'cancelled'].includes(String(laneRecords(fx, LANE)[convRecs[0][0]].status)),
      'the resumed turn to settle',
      20_000,
    );
  } finally {
    await teardown(engine, driver, restore, fx, true);
  }
}

describe('WP-A5: a comments reply joins the running thread (annotation-comments SPEC §5)', () => {
  it('J1: a comments reply created with steerMode "auto" rides the RUNNING record — one record, the text queued on it, the next turn on the same resource', async () => {
    await runJoinCase({ steerMode: 'auto' });
  });
});
