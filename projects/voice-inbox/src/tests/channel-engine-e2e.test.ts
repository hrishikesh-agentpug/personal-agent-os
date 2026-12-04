/**
 * Channel-engine END-TO-END suite (channel wave W2 WP-6, gate G6.1 — the
 * plan's W2 gate (c)): the whole pwa-channel chain proven on a hermetic
 * scratch PA_HOME — real python worker scripts, real ledger, real route-queue
 * files, real drain/steer/cancel/lane-store machinery; only the LLM worker
 * itself is faked (a subprocess driver that runs the REAL route_task.py /
 * task_telemetry.py / task_complete.py scripts the injection text names).
 * No Telegram, no TypeSafe, no live config.
 *
 * Arms (the main loop and restart adoption are proven on the unified engine by
 * pwa-unified-engine-e2e U1–U5):
 *   2  channel-off — channels.pwa.enabled:false ⇒ the append demotes into
 *      route-queue.jsonl carrying fallback_from LAST; enabled() === false.
 *   4  rollback — PA_VOICE_INBOX_ENGINE=0 ⇒ enabled() false, kick() a no-op,
 *      the pwa file's census untouched.
 *   5  PA_META boundary (WP-4-verifier COVERAGE GAP) — a `question` action
 *      executes the real task_input.py create subprocess; a `run_skill` on
 *      a protected skill is rejected and never spawned.
 *
 * Hermeticity: process.env.PA_HOME is pinned to the scratch dir for the whole
 * test, so every REAL pa/dist module (drain, ledger readers, config, channels)
 * reads the scratch home. stopWorkerByResource/listWorkerPids are spied (the
 * REAL implementations would read the live worker-pids registry and could
 * kill real processes — the hermeticity boundary); loadSecrets is stubbed to
 * {} so no deployment secret ever enters the test's env.
 */

import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import Database from 'better-sqlite3';
import { spawn as nodeSpawn } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { startChannelEngine, loadEnginePa, type PaSurface } from '../channel-engine.js';
import { runPwaMetaActions, type LaneDispatch, type LaneExecutorDeps } from '../lane-executor.js';
import { appendRouteEntry } from '../bridge-writer.js';
import { openLedger, upsertTenant, createTask, tenantIdForTelegramUser } from '../ledger.js';
import {
  type RouteQueueEntry,
} from '../../../../pa/dist/src/lib/route-queue-drain.js';

// dist/tests/<file>.js → repo root is four segments up (same result under
// src/tests/ for a source-run suite). repoRootFromModule is for FLAT dist
// modules, so this file computes its own anchor.
const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..', '..', '..', '..');
const TENANT_ID = tenantIdForTelegramUser(42);

// ---------------------------------------------------------------------------
// Fixture + env helpers
// ---------------------------------------------------------------------------

interface Fixture {
  dir: string;          // scratch PA_HOME
  viDir: string;        // <dir>/voice-inbox
  tgQueue: string;      // <viDir>/route-queue.jsonl
  pwaQueue: string;     // <viDir>/route-queue-pwa.jsonl
  db: Database.Database;
  cleanup: () => void;
}

function makeFixture(): Fixture {
  const dir = mkdtempSync(join(tmpdir(), 'vi-engine-e2e-'));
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

/** Pin the env this suite needs; every caller restores via the returned fn. */
function pinEnv(dir: string, extra: Record<string, string | undefined> = {}): () => void {
  const names: Record<string, string | undefined> = {
    PA_HOME: dir,
    PA_VOICE_INBOX_ENGINE: undefined,          // present-and-unset = engine may run
    TYPESAFE_API_KEY: undefined,               // never let a deployment key through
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

function writeConfig(fx: Fixture, channelsYaml: string, extraYaml = ''): void {
  // pa's loadConfig hard-requires a `workers:` array — a scratch config
  // without it throws and the engine disables. One inert worker is enough;
  // the fake runTurnFn never consults it.
  writeFileSync(
    join(fx.dir, 'config.yaml'),
    'workers:\n' +
    '  - name: e2e-fake\n    command: node\n    args: []\n    check: "node --version"\n' +
    `voice_inbox:\n  inbox_topic: "0_0"\nchannels:\n${channelsYaml}` +
    // phase-0 fixed mint policy (unified-routing-brain WP-0A): 'fixed' (the
    // default) refuses this suite's real pwa mint (lane 0_5) — opt into
    // 'open' so the mint path itself still runs.
    'topics:\n  mint_policy: open\n' + extraYaml,
    'utf8',
  );
}

const MAIN_CHANNELS =
  '  default_mint_channel: pwa\n' +
  '  telegram:\n    enabled: true\n' +
  '  pwa:\n    enabled: true\n    default_conversation: "0_0"\n';

/** Seed the registry: 0_0 inbox (ops) + filler lanes 0_1..0_4 so the REAL
 *  mint allocates exactly 0_5, + the telegram demotion target for arm 2. */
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

// ---------------------------------------------------------------------------
// The REAL pa surface, hermetically bounded
// ---------------------------------------------------------------------------

interface KillRecord { resource: string; dispatchId?: string }

interface SurfaceHarness {
  pa: PaSurface;
  kills: KillRecord[];
  /** resource → dispatchId the fake worker stamped (the spy's live registry). */
  liveDispatches: Map<string, string>;
  loadPaCalls: number;
}

/** loadEnginePa() resolves the REAL modules — config/channels/drain/ledger/
 *  entries/constants all run production code against PA_HOME (the scratch
 *  env). Only process-boundary seams are faked, and only because the real
 *  ones touch the LIVE system: runWithFailover (unused — runTurnFn wins),
 *  listWorkerPids (would read the live registry), stopWorkerByResource (a
 *  spy that records exact args and answers "killed" only on a matching live
 *  dispatch id — the contract's dispatch-id proof semantics), isProcessAlive /
 *  killProcessTree (tripwires — a real kill must never fire in a test), and
 *  loadSecrets ({} — no deployment secret merges into env). */
async function makeSurface(): Promise<SurfaceHarness> {
  const real = await loadEnginePa();
  const kills: KillRecord[] = [];
  const liveDispatches = new Map<string, string>();
  const h: SurfaceHarness = { pa: real, kills, liveDispatches, loadPaCalls: 0 };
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
      // Emulate the real dispatch-id proof (worker-stop-core.ts): a kill
      // lands only when the expected id names a LIVE dispatch on this
      // resource; absent id or a mismatch kills nothing.
      if (expectedDispatchId === undefined) return 0;
      return h.liveDispatches.get(resource) === expectedDispatchId ? 1 : 0;
    },
    isProcessAlive: () => false,
    killProcessTree: () => {
      throw new Error('killProcessTree must never run in the hermetic suite');
    },
  };
  return h;
}

function engineDeps(fx: Fixture, h: SurfaceHarness, over: Partial<Parameters<typeof startChannelEngine>[0]> = {}) {
  return {
    voiceInboxDirPath: fx.viDir,
    paHomeDir: fx.dir,
    pwaQueuePath: fx.pwaQueue,
    configPath: join(fx.dir, 'config.yaml'),
    sweepMs: 3_600_000,       // kicks drive the drains — the sweep stays inert
    kickMinIntervalMs: 0,
    loadPa: async () => {
      h.loadPaCalls += 1;
      return h.pa;
    },
    logFn: () => {},
    ...over,
  };
}

function jobText(taskId: string): string {
  // Phase E: the inbox entry is a marker the drain's route gate places — it
  // carries no instructions and is never dispatched as a turn.
  return `[Voice inbox task ${taskId}] awaiting placement`;
}

function taskState(fx: Fixture, taskId: string): string {
  const row = fx.db.prepare('SELECT state FROM tasks WHERE task_id = ?').get(taskId) as { state: string } | undefined;
  return row?.state ?? '<absent>';
}

// ---------------------------------------------------------------------------
// Arms 2, 4, 5
// ---------------------------------------------------------------------------

describe('channel engine E2E (W2 WP-6, gate G6.1)', () => {
  // --- Arm 2 — channel-off demotion (spec item 2) ---------------------------
  it('arm 2: channels.pwa.enabled:false ⇒ demoted append carries fallback_from LAST; engine disabled', async () => {
    const fx = makeFixture();
    const restore = pinEnv(fx.dir);
    const h = await makeSurface();
    try {
      writeRegistry(fx);
      writeConfig(
        fx,
        '  telegram:\n    enabled: true\n    default_conversation: "-100111_0"\n' +
        '  pwa:\n    enabled: false\n',
      );
      const engine = await startChannelEngine(engineDeps(fx, h));
      try {
        assert.equal(engine.enabled(), false, 'engine reports disabled with pwa off');
      } finally {
        await engine.stop();
      }

      const t = createTask(fx.db, TENANT_ID, { source: 'text', requestText: 'pwa off' });
      await appendRouteEntry(fx.tgQueue, {
        taskId: t.task_id, tenantId: TENANT_ID, chatId: 0, threadId: 5,
        text: jobText(t.task_id),
      });
      const tg = queueLines(fx.tgQueue);
      assert.equal(tg.length, 1, 'the pwa-targeted append demoted to the telegram file');
      const entry = JSON.parse(tg[0]) as RouteQueueEntry;
      assert.equal(entry.chat_id, -100111);
      assert.equal(entry.thread_id, 0);
      assert.equal(entry.fallback_from, '0_5');
      assert.ok(
        tg[0].trimEnd().endsWith('"fallback_from":"0_5"}'),
        `fallback_from is the LAST serialized key: ${tg[0]}`,
      );
      assert.equal(queueLines(fx.pwaQueue).length, 0, 'nothing lands in the pwa file with pwa off');
      assert.equal(taskState(fx, t.task_id), 'received', 'the task itself was never consumed');
    } finally {
      restore();
      fx.cleanup();
    }
  });

  // --- Arm 4 — rollback (spec item 4) ----------------------------------------
  it('arm 4: PA_VOICE_INBOX_ENGINE=0 ⇒ enabled() false, kick() no-op, pwa file census untouched', async () => {
    const fx = makeFixture();
    const restore = pinEnv(fx.dir, { PA_VOICE_INBOX_ENGINE: '0' });
    const h = await makeSurface();
    try {
      writeConfig(fx, MAIN_CHANNELS);
      const seedLine = JSON.stringify({
        q_id: 'rq-arm4', ts: '2026-09-26T00:00:00Z', task_id: 'vi-00000000cafe',
        tenant_id: TENANT_ID, chat_id: 0, thread_id: 0, text: 'held line', ref_id: 's-aaaaaaaaaaaa',
      });
      writeFileSync(fx.pwaQueue, `${seedLine}\n`, 'utf8');
      const engine = await startChannelEngine(engineDeps(fx, h));
      try {
        assert.equal(engine.enabled(), false, 'the rollback env disables the engine');
        engine.kick();
        await new Promise((r) => setTimeout(r, 300));
        assert.equal(h.loadPaCalls, 0, 'the env gate returned BEFORE any pa resolution');
        assert.deepEqual(queueLines(fx.pwaQueue), [seedLine], 'zero lines consumed, zero appended — the pwa census is untouched');
        assert.equal(existsSync(join(fx.viDir, 'lanes')), false, 'a disabled engine creates nothing');
      } finally {
        await engine.stop();
      }
    } finally {
      restore();
      fx.cleanup();
    }
  });

  // --- Arm 5 — PA_META accept/reject boundary (WP-4-verifier COVERAGE GAP) ---
  it('arm 5: runPwaMetaActions — a question executes the REAL task_input.py; a protected run_skill is rejected, never spawned', async () => {
    const fx = makeFixture();
    const restore = pinEnv(fx.dir);
    const h = await makeSurface();
    try {
      writeRegistry(fx);
      writeConfig(fx, MAIN_CHANNELS);
      // The question needs a 'running' task (task_input.py's sole legal
      // source state); seed received then stamp the state directly — the
      // transition itself is task_input's contract, not this arm's.
      const tq = createTask(fx.db, TENANT_ID, { source: 'text', requestText: 'question target' });
      fx.db.prepare("UPDATE tasks SET state = 'running' WHERE task_id = ?").run(tq.task_id);

      const spawned: string[][] = [];
      const metaPa = {
        runWithFailover: h.pa.runWithFailover,
        loadSecrets: async () => ({}),
        listWorkerPids: async () => [],
        // WP-9b: the reconciler and restart adoption read ONE process snapshot;
        // never the live process table here (a WMI read reshapes the timing).
        getProcessSnapshot: async () => new Map(),
        parsePaMeta: h.pa.parsePaMeta,
        PA_META_PROTECTED_SKILLS: h.pa.PA_META_PROTECTED_SKILLS,
        validateWatchInput: h.pa.validateWatchInput,
        addWatchJob: h.pa.addWatchJob,
        appendKbNote: h.pa.appendKbNote,
        readTopicRegistry: h.pa.readTopicRegistry,
        extractVoiceInboxTaskIds: h.pa.extractVoiceInboxTaskIds,
        PWA_WORKER_RULES: h.pa.PWA_WORKER_RULES,
      };
      const deps: LaneExecutorDeps = {
        pa: metaPa,
        voiceInboxDir: fx.viDir,
        paHomeDir: fx.dir,
        repoRoot: REPO_ROOT,
        // Record every spawn AND delegate to the real spawn — the question's
        // task_input.py must execute; nothing else may be attempted.
        spawnFn: ((cmd: string, args: readonly string[], opts: object) => {
          spawned.push([cmd, ...args.map(String)]);
          return nodeSpawn(cmd, args as string[], opts as never);
        }) as typeof nodeSpawn,
        logFn: () => {},
      };
      const job: LaneDispatch = {
        key: '0_5', th: 9, resource: 'pwa-0_5-th9',
        task_ids: [tq.task_id], text: 'meta turn', q_id: 'rq-meta1',
        started_at: new Date().toISOString(),
      };
      const output =
        'Reply text.\n' +
        '[PA_META]: {"actions":[' +
        '{"type":"question","text":"Which option fits?","options":["A","B"]},' +
        '{"type":"run_skill","skill":"commit"}' +
        ']}';
      const notices = await runPwaMetaActions(job, output, deps, () => {});

      // question → the REAL task_input.py create ran: task awaiting_input +
      // a pending choice request row.
      await waitFor(() => taskState(fx, tq.task_id) === 'awaiting_input', 'question task to reach awaiting_input');
      const reqs = fx.db
        .prepare("SELECT kind, status FROM input_requests WHERE task_id = ?")
        .all(tq.task_id) as Array<{ kind: string; status: string }>;
      assert.deepEqual(reqs, [{ kind: 'choice', status: 'pending' }]);
      // 'commit' is PA_META_PROTECTED_SKILLS — rejected, and the spawn
      // registry proves ONLY the question subprocess was ever attempted.
      assert.ok(
        notices.some((n) => n === "_(action 'run_skill' is not available on this lane)_"),
        `expected the protected-skill rejection notice, got: ${notices.join(' | ')}`,
      );
      assert.equal(spawned.length, 1, 'exactly one subprocess was ever attempted — the question');
      assert.ok(spawned[0].some((a) => a.endsWith('task_input.py')), `the one spawn was task_input.py: ${spawned[0].join(' ')}`);
      assert.ok(!spawned[0].includes('commit'), 'a protected skill name never reached a spawn');
      // Turn-log audit row: the rejection notice lands in the lane's turns.log.
      const turnsLog = join(fx.dir, 'topic-brains', '0_5', 'turns.log');
      assert.ok(existsSync(turnsLog), 'turns.log exists under the lane workdir');
      const logText = readFileSync(turnsLog, 'utf8');
      assert.ok(logText.includes("_(action 'run_skill' is not available on this lane)_"), 'the rejection notice is on the audit record');
    } finally {
      restore();
      fx.cleanup();
    }
  });
});
