import './test-env-guard.js';
import { describe, it, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, writeFileSync } from 'node:fs';
import { join, dirname, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import Database from 'better-sqlite3';
import { createTempPaHome, cleanup } from './helpers.js';
import { voiceInboxLedgerPath } from '../src/lib/voice-inbox-ledger.js';
import type { notifyUser } from '../src/lib/notify.js';
import {
  createVoiceInboxTranscribeDrain,
  fireAndForgetNotify,
  mintTranscribeSuccessorTask,
  voiceInboxRouteHoldStates,
  drainAttemptDeadlineMs,
  DRAIN_SCAN_MIN_INTERVAL_MS,
  DRAIN_MAX_CONCURRENT,
  DEFAULT_DRAIN_TRANSCRIBE_TIMEOUT_MS,
  type VoiceInboxTranscribeDrainOptions,
  type MintTranscribeSuccessorResult,
} from '../src/lib/voice-inbox-transcribe-drain.js';
import { defaultRunScript, DEFAULT_TRANSCRIBE_INFRA_MAX_ATTEMPTS, WORKER_SCRIPT_TIMEOUT_MS, _setDefaultProbeForTest } from '../src/lib/voice-inbox-transcribe.js';

// The interpreter preflight is covered by voice-inbox-transcribe-preflight.test.ts; these suites must not
// spawn a real python per attempt (nor fail when none is installed).
_setDefaultProbeForTest(async () => ({ ok: true }));
import type { TranscribeOutcome, InfraMarkers } from '../src/lib/voice-inbox-transcribe.js';

let tempDir: string;

beforeEach(async () => {
  tempDir = await createTempPaHome();
});

afterEach(async () => {
  await cleanup(tempDir);
});

interface TimerEntry {
  fn: () => void;
  ms: number;
}

function baseOpts(overrides: Partial<VoiceInboxTranscribeDrainOptions> = {}): {
  opts: VoiceInboxTranscribeDrainOptions;
  clockRef: { clock: number };
  timers: TimerEntry[];
} {
  const clockRef = { clock: Date.now() };
  const timers: TimerEntry[] = [];
  const opts: VoiceInboxTranscribeDrainOptions = {
    nowFn: () => clockRef.clock,
    scanMinIntervalMs: 0,
    attemptDeadlineMs: 1_000,
    setTimeoutFn: (fn: () => void, ms: number) => {
      timers.push({ fn, ms });
      return timers.length;
    },
    clearTimeoutFn: () => {},
    readMarkersFn: () => ({ count: 0, newestMs: undefined }),
    ...overrides,
  };
  return { opts, clockRef, timers };
}

async function flush(): Promise<void> {
  await new Promise((resolve) => setImmediate(resolve));
}

describe('voice-inbox-transcribe-drain: kick scheduling', () => {
  it('kick is synchronous and returns before the attempt settles', () => {
    const { opts } = baseOpts();
    let settled = false;
    let resolveFn: (o: TranscribeOutcome) => void = () => {};
    const pending = new Promise<TranscribeOutcome>((resolve) => {
      resolveFn = resolve;
    });
    const drain = createVoiceInboxTranscribeDrain({
      ...opts,
      selectCandidatesFn: () => [{ task_id: 'A', tenant_id: 't', created_at: new Date().toISOString() }],
      transcribeTaskFn: async () => {
        return pending.then((o) => {
          settled = true;
          return o;
        });
      },
    });
    const r = drain.kick();
    assert.equal(typeof r, 'number');
    assert.equal(r, 1);
    assert.equal(settled, false);
    assert.equal(drain.inFlightCount(), 1);
    resolveFn({ acted: true, kind: 'transcribed', markerCount: 0 });
  });

  it('a never-settling attempt frees its slot at the attempt deadline and the next kick starts the next task', async () => {
    const { opts, timers } = baseOpts({ maxConcurrent: 1 } as VoiceInboxTranscribeDrainOptions);
    const started: string[] = [];
    let candidates = [
      { task_id: 'A', tenant_id: 't', created_at: new Date().toISOString() },
      { task_id: 'B', tenant_id: 't', created_at: new Date().toISOString() },
    ];
    const drain = createVoiceInboxTranscribeDrain({
      ...opts,
      maxConcurrent: 1,
      selectCandidatesFn: () => candidates,
      transcribeTaskFn: async (c) => {
        started.push(c.task_id);
        return new Promise(() => {});
      },
    });

    assert.equal(drain.kick(), 1);
    assert.equal(drain.kick(), 0);
    assert.equal(timers.length, 1);
    timers[0].fn();
    candidates = [candidates[1]];
    assert.equal(drain.kick(), 1);
    assert.deepEqual(started, ['A', 'B']);
  });

  it('one slow task never starves the others', async () => {
    const { opts } = baseOpts({ maxConcurrent: 2 } as VoiceInboxTranscribeDrainOptions);
    const started: string[] = [];
    let candidates = [
      { task_id: 'A', tenant_id: 't', created_at: new Date().toISOString() },
      { task_id: 'B', tenant_id: 't', created_at: new Date().toISOString() },
      { task_id: 'C', tenant_id: 't', created_at: new Date().toISOString() },
    ];
    const drain = createVoiceInboxTranscribeDrain({
      ...opts,
      maxConcurrent: 2,
      selectCandidatesFn: () => candidates,
      transcribeTaskFn: async (c) => {
        started.push(c.task_id);
        if (c.task_id === 'B') {
          candidates = candidates.filter((x) => x.task_id !== 'B');
          return { acted: true, kind: 'transcribed', markerCount: 0 };
        }
        return new Promise(() => {});
      },
    });

    assert.equal(drain.kick(), 2);
    await flush();
    assert.equal(drain.kick(), 1);
    assert.deepEqual(started, ['A', 'B', 'C']);
  });

  it('a throwing attempt frees its slot and the task waits out its retry backoff', async () => {
    const { opts, clockRef } = baseOpts();
    let callCount = 0;
    const drain = createVoiceInboxTranscribeDrain({
      ...opts,
      selectCandidatesFn: () => [{ task_id: 'A', tenant_id: 't', created_at: new Date().toISOString() }],
      transcribeTaskFn: () => {
        callCount += 1;
        if (callCount === 1) {
          throw new Error('boom');
        }
        return new Promise(() => {});
      },
    });

    assert.equal(drain.kick(), 1);
    await flush();
    assert.equal(drain.inFlightCount(), 0);
    assert.equal(drain.kick(), 0);
    clockRef.clock += 120_000;
    assert.equal(drain.kick(), 1);
    assert.equal(callCount, 2);
  });

  it('a throwing candidate selector never throws out of kick and the next scan runs', () => {
    const { opts } = baseOpts();
    let selectorCalls = 0;
    const drain = createVoiceInboxTranscribeDrain({
      ...opts,
      selectCandidatesFn: () => {
        selectorCalls += 1;
        if (selectorCalls === 1) throw new Error('selector boom');
        return [{ task_id: 'A', tenant_id: 't', created_at: new Date().toISOString() }];
      },
      transcribeTaskFn: async () => new Promise(() => {}),
    });

    assert.doesNotThrow(() => {
      assert.equal(drain.kick(), 0);
    });
    assert.equal(drain.kick(), 1);
    assert.equal(selectorCalls, 2);
  });

  it('scans the ledger at most once per scan interval', () => {
    const { opts, clockRef } = baseOpts({ scanMinIntervalMs: 5_000 } as VoiceInboxTranscribeDrainOptions);
    let selectorCalls = 0;
    const drain = createVoiceInboxTranscribeDrain({
      ...opts,
      scanMinIntervalMs: 5_000,
      selectCandidatesFn: () => {
        selectorCalls += 1;
        return [];
      },
    });

    drain.kick();
    assert.equal(selectorCalls, 1);
    clockRef.clock += 4_999;
    drain.kick();
    assert.equal(selectorCalls, 1);
    clockRef.clock += 1;
    drain.kick();
    assert.equal(selectorCalls, 2);
  });

  it('a task with a fresh infra marker is not started until its retry backoff elapses', () => {
    const { opts, clockRef } = baseOpts();
    const markerMs = clockRef.clock;
    const drain = createVoiceInboxTranscribeDrain({
      ...opts,
      selectCandidatesFn: () => [{ task_id: 'A', tenant_id: 't', created_at: new Date(clockRef.clock).toISOString() }],
      readMarkersFn: (): InfraMarkers => ({ count: 1, newestMs: markerMs }),
      transcribeTaskFn: async () => new Promise(() => {}),
    });

    assert.equal(drain.kick(), 0);
    clockRef.clock += 119_999;
    assert.equal(drain.kick(), 0);
    clockRef.clock += 1;
    assert.equal(drain.kick(), 1);
  });

  it('a task at its infra bound is started at once so the give-up is never delayed', () => {
    const { opts, clockRef } = baseOpts();
    const drain = createVoiceInboxTranscribeDrain({
      ...opts,
      selectCandidatesFn: () => [{ task_id: 'A', tenant_id: 't', created_at: new Date(clockRef.clock).toISOString() }],
      readMarkersFn: (): InfraMarkers => ({ count: DEFAULT_TRANSCRIBE_INFRA_MAX_ATTEMPTS, newestMs: clockRef.clock }),
      transcribeTaskFn: async () => new Promise(() => {}),
    });

    assert.equal(drain.kick(), 1);
  });

  it('a task already in flight is never started twice', () => {
    const { opts } = baseOpts();
    let callCount = 0;
    const drain = createVoiceInboxTranscribeDrain({
      ...opts,
      selectCandidatesFn: () => [{ task_id: 'A', tenant_id: 't', created_at: new Date().toISOString() }],
      transcribeTaskFn: async () => {
        callCount += 1;
        return new Promise(() => {});
      },
    });

    assert.equal(drain.kick(), 1);
    assert.equal(drain.kick(), 0);
    assert.equal(callCount, 1);
  });
});

describe('voice-inbox-transcribe-drain: notify and hold-state helpers', () => {
  it('fireAndForgetNotify resolves at once even when the inner notify never settles', async () => {
    const inner = (() => new Promise(() => {})) as unknown as typeof notifyUser;
    const r = await fireAndForgetNotify(inner)('s', 'b', {});
    assert.equal(r.sent, false);
  });

  it('voiceInboxRouteHoldStates reads states only while the ledger exists', () => {
    assert.equal(voiceInboxRouteHoldStates(['vi-aaaaaaaaaaaa']).size, 0);

    const dbPath = voiceInboxLedgerPath();
    mkdirSync(dirname(dbPath), { recursive: true });
    const db = new Database(dbPath);
    // Schema must match the REAL voice-inbox ledger (v4): voiceInboxTaskStates
    // SELECTs worker_dispatch_id, and a fixture table without it makes the
    // query throw (missing column) -> the fail-open catch swallows the read
    // and the hold map comes back empty (push-gate fix 2026-10-31).
    db.exec(
      'CREATE TABLE tasks (task_id TEXT PRIMARY KEY, state TEXT NOT NULL, routed_to TEXT, worker_dispatch_id TEXT)'
    );
    db.prepare(
      "INSERT INTO tasks (task_id, state, routed_to, worker_dispatch_id) VALUES ('vi-aaaaaaaaaaaa', 'transcribing', NULL, NULL)"
    ).run();
    db.close();

    assert.equal(voiceInboxRouteHoldStates(['vi-aaaaaaaaaaaa']).get('vi-aaaaaaaaaaaa')?.state, 'transcribing');

    // A retired env value changes nothing: the hold state is still read.
    const prev = process.env.PA_VOICE_INBOX_TRANSCRIBE_DRAIN;
    process.env.PA_VOICE_INBOX_TRANSCRIBE_DRAIN = '0';
    try {
      assert.equal(voiceInboxRouteHoldStates(['vi-aaaaaaaaaaaa']).get('vi-aaaaaaaaaaaa')?.state, 'transcribing');
    } finally {
      if (prev === undefined) delete process.env.PA_VOICE_INBOX_TRANSCRIBE_DRAIN;
      else process.env.PA_VOICE_INBOX_TRANSCRIBE_DRAIN = prev;
    }
  });
});

// A4 (2026-09-16, WP-1 follow-up): every test above injects its own overrides
// for scanMinIntervalMs/maxConcurrent/transcribeTimeoutMs/attemptDeadlineMs,
// so a silent edit to a DEFAULT ships unseen. Pin the defaults directly.
describe('voice-inbox-transcribe-drain: default constants', () => {
  it('pins the drain default constants', () => {
    assert.equal(DRAIN_SCAN_MIN_INTERVAL_MS, 5_000);
    assert.equal(DRAIN_MAX_CONCURRENT, 3);
    assert.equal(DEFAULT_DRAIN_TRANSCRIBE_TIMEOUT_MS, 600_000);
    assert.equal(drainAttemptDeadlineMs(DEFAULT_DRAIN_TRANSCRIBE_TIMEOUT_MS), 900_000);
    // 2026-11-25 load incident: the write-back leg was killed at 30 s after a
    // successful cloud transcription; 120 s keeps the save alive through a
    // slow python start on a starved machine.
    assert.equal(WORKER_SCRIPT_TIMEOUT_MS, 120_000);
  });
});

// --- WP-6 v2 (2026-10-15): the refused-write-back successor mint --------------
// The vi-76436af05686 class: the attempt starts on a `transcribing` row, a
// concurrent writer moves the row to `transcribe_failed` mid-attempt, the
// transcription itself SUCCEEDS, and task_transcribe.py's transcribing-only
// UPDATE predicate refuses the write-back (exit 1). These tests drive the REAL
// attempt path (transcribeVoiceInboxTask via the drain's default
// transcribeTaskFn, with only the script runner injected) over a REAL ledger
// built by voice-inbox's own openLedger — the real python gate runs and must
// refuse. The failed row stays terminal; the fix mints the v14 doctrine's OWN
// recovery shape: a NEW task via createTask retryOf.

type ViLedgerModule = {
  openLedger(dbPath: string): Database.Database;
  createTask(
    db: Database.Database,
    tenantId: string,
    input: Record<string, unknown>
  ): { task_id: string; conversation_id: string };
  transitionTask(
    db: Database.Database,
    tenantId: string,
    taskId: string,
    toState: string,
    input: { eventKind: string }
  ): unknown;
  upsertTenant(
    db: Database.Database,
    input: { telegramUserId: number; telegramChatId: number }
  ): { tenant_id: string };
};

// pa/dist is CommonJS (no import.meta): __dirname = pa/dist/tests → three ups
// to the repo root, where projects/voice-inbox/dist lives.
const REPO_ROOT = resolve(__dirname, '..', '..', '..');

async function loadViLedger(): Promise<ViLedgerModule> {
  // Computed specifier — the self-improver E2E precedent (voice-inbox ships
  // no .d.ts; a literal static import would fail pa's compile).
  const href = pathToFileURL(join(REPO_ROOT, 'projects', 'voice-inbox', 'dist', 'ledger.js')).href;
  return (await import(href)) as ViLedgerModule;
}

const WP6_TRANSCRIPT = 'summarize my standup notes';

async function seedVoiceTask(state: 'transcribing' | 'transcribe_failed'): Promise<{
  dbPath: string;
  tenantId: string;
  predId: string;
  conversationId: string;
}> {
  const vi = await loadViLedger();
  const dbPath = voiceInboxLedgerPath();
  mkdirSync(dirname(dbPath), { recursive: true });
  const db = vi.openLedger(dbPath);
  try {
    const tenant = vi.upsertTenant(db, { telegramUserId: 4242, telegramChatId: -100999 });
    const task = vi.createTask(db, tenant.tenant_id, {
      source: 'voice',
      requestText: '(recording — awaiting transcription)',
      initialState: 'transcribing',
    });
    if (state === 'transcribe_failed') {
      vi.transitionTask(db, tenant.tenant_id, task.task_id, 'transcribe_failed', { eventKind: 'task.failed' });
    }
    // Audio above the 8 KB floor so the attempt reaches the transcription call.
    const filesDir = join(tempDir, 'voice-inbox', 'files', task.task_id);
    mkdirSync(filesDir, { recursive: true });
    writeFileSync(join(filesDir, 'audio.webm'), Buffer.alloc(10 * 1024, 7));
    return { dbPath, tenantId: tenant.tenant_id, predId: task.task_id, conversationId: task.conversation_id };
  } finally {
    db.close();
  }
}

/** The concurrent writer that beats the attempt: the row leaves `transcribing`
 *  through the REAL transitionTask gate (the transcribing→transcribe_failed
 *  edge with its paired task.failed event). */
async function markFailed(dbPath: string, tenantId: string, taskId: string): Promise<void> {
  const vi = await loadViLedger();
  const db = vi.openLedger(dbPath);
  try {
    vi.transitionTask(db, tenantId, taskId, 'transcribe_failed', { eventKind: 'task.failed' });
  } finally {
    db.close();
  }
}

async function waitFor(cond: () => boolean, timeoutMs = 15_000): Promise<void> {
  const start = Date.now();
  while (!cond()) {
    if (Date.now() - start > timeoutMs) throw new Error('waitFor: condition never held');
    await new Promise((r) => setImmediate(r));
  }
}

function wp6DrainOpts(
  fx: { dbPath: string; tenantId: string; predId: string },
  runScriptFn: NonNullable<VoiceInboxTranscribeDrainOptions['runScriptFn']>,
  overrides: Partial<VoiceInboxTranscribeDrainOptions> = {}
): VoiceInboxTranscribeDrainOptions {
  return {
    ...baseOpts().opts,
    selectCandidatesFn: () => [
      { task_id: fx.predId, tenant_id: fx.tenantId, created_at: new Date().toISOString() },
    ],
    runScriptFn,
    ...overrides,
  };
}

function countRows(dbPath: string): { total: number; successors: Record<string, unknown>[]; pred: Record<string, unknown> | undefined } {
  const db = new Database(dbPath, { readonly: true });
  try {
    const rows = db.prepare('SELECT * FROM tasks').all() as Record<string, unknown>[];
    return {
      total: rows.length,
      successors: rows.filter((r) => r['state'] === 'received'),
      pred: rows.find((r) => r['state'] === 'transcribe_failed'),
    };
  } finally {
    db.close();
  }
}

/** The REAL mint function over temp io: voice-inbox's real ledger module does
 *  the createTask work; only the bridge-writer append is faked (the real
 *  appendRouteEntry's channel demux reads the operator's live config — the
 *  demux itself is bridge-writer's own suite's business). */
async function realMintWithFakeBridge(fx: {
  dbPath: string;
  tenantId: string;
  predId: string;
}) {
  const vi = await loadViLedger();
  const appends: Array<Record<string, unknown>> = [];
  const mint = (transcript: string): Promise<MintTranscribeSuccessorResult> =>
    mintTranscribeSuccessorTask(
      { task_id: fx.predId, tenant_id: fx.tenantId },
      transcript,
      {
        ledgerPath: fx.dbPath,
        queuePath: join(tempDir, 'voice-inbox', 'route-queue.jsonl'),
        inboxTopic: '123_45',
        loadModulesFn: async () => ({
          ledger: vi,
          bridgeWriter: {
            appendRouteEntry: async (_queuePath: string, input: Record<string, unknown>) => {
              appends.push({ ...input });
              return {};
            },
            buildInboxRouteMarkerText: (taskId: string) => `[Voice inbox task ${taskId}] awaiting placement`,
          },
        }),
      },
      REPO_ROOT
    );
  return { mint, appends };
}

describe('voice-inbox-transcribe-drain: refused-write-back successor mint (WP-6 v2)', () => {
  it('a successful transcription refused by a transcribe_failed row mints exactly one successor carrying the transcript', async () => {
    const fx = await seedVoiceTask('transcribing');
    const { mint, appends } = await realMintWithFakeBridge(fx);
    let transcribeCalls = 0;
    const drain = createVoiceInboxTranscribeDrain(
      wp6DrainOpts(fx, async (script, args, env, timeoutMs) => {
        if (/transcribe_voice\.py$/.test(script)) {
          transcribeCalls += 1;
          // The watchdog beats the attempt: the row leaves transcribing BEFORE
          // the transcript write-back runs.
          await markFailed(fx.dbPath, fx.tenantId, fx.predId);
          return {
            stdout: `${JSON.stringify({ ok: true, text: WP6_TRANSCRIPT, engine: 'groq' })}\n`,
            stderr: '',
            code: 0,
          };
        }
        // task_transcribe.py: the REAL gate. The row is now transcribe_failed;
        // its transcribing-only UPDATE predicate must refuse (exit 1).
        return defaultRunScript(script, args, env, timeoutMs);
      },
      { mintSuccessorFn: async (_c, transcript) => mint(transcript) }
    )
  );
    assert.equal(drain.kick(), 1);
    await waitFor(() => drain.inFlightCount() === 0);
    await flush();
    await flush();
    assert.equal(transcribeCalls, 1);

    const { total, successors, pred } = countRows(fx.dbPath);
    assert.equal(total, 2, 'exactly one successor row was minted');
    assert.ok(pred, 'the failed row stays terminal');
    assert.equal(successors.length, 1);
    const succ = successors[0];
    assert.equal(succ['state'], 'received');
    assert.equal(succ['source'], 'voice');
    assert.equal(succ['transcript'], WP6_TRANSCRIPT, 'the successor carries the refused transcript');
    assert.equal(succ['request_text'], WP6_TRANSCRIPT);
    assert.equal(succ['conversation_id'], fx.conversationId, 'the successor joins the failed conversation');
    assert.equal(pred!['retried_by'], succ['task_id'], 'the failed row points at its retry');

    const vi = await loadViLedger();
    const db = vi.openLedger(fx.dbPath);
    try {
      const received = db
        .prepare("SELECT payload_json FROM events WHERE task_id = ? AND kind = 'task.received'")
        .get(succ['task_id']) as { payload_json: string } | undefined;
      assert.ok(received, 'the successor carries a task.received event');
      assert.equal(JSON.parse(received.payload_json)['retry_of'], fx.predId);
    } finally {
      db.close();
    }

    // The predecessor's audio rides along so playback stays honest.
    assert.ok(
      existsSync(join(tempDir, 'voice-inbox', 'files', String(succ['task_id']), 'audio.webm')),
      'the audio was copied into the successor files dir'
    );

    // The inbox placement marker was queued at the configured inbox topic, so
    // the normal route pipeline places and dispatches the successor.
    assert.equal(appends.length, 1, 'exactly one route-queue append');
    assert.equal(appends[0]['taskId'], succ['task_id']);
    assert.equal(appends[0]['tenantId'], fx.tenantId);
    assert.equal(appends[0]['chatId'], 123);
    assert.equal(appends[0]['threadId'], 45);
    assert.ok(String(appends[0]['text']).startsWith(`[Voice inbox task ${String(succ['task_id'])}]`));
  });

  it('a repeated drain pass over the same failed predecessor never mints twice', async () => {
    const fx = await seedVoiceTask('transcribing');
    const { clockRef } = baseOpts();
    let mints = 0;
    const drain = createVoiceInboxTranscribeDrain({
      ...wp6DrainOpts(fx, async (script, args, env, timeoutMs) => {
        if (/transcribe_voice\.py$/.test(script)) {
          await markFailed(fx.dbPath, fx.tenantId, fx.predId);
          return {
            stdout: `${JSON.stringify({ ok: true, text: WP6_TRANSCRIPT, engine: 'groq' })}\n`,
            stderr: '',
            code: 0,
          };
        }
        return defaultRunScript(script, args, env, timeoutMs);
      }),
      mintSuccessorFn: async () => {
        mints += 1;
        return { minted: true, taskId: 'vi-bbbbbbbbbbbb' };
      },
      nowFn: () => clockRef.clock,
    });

    assert.equal(drain.kick(), 1);
    await waitFor(() => drain.inFlightCount() === 0);
    await flush();
    assert.equal(mints, 1, 'the first pass mints');

    // The second pass: today's script-failed backoff has elapsed; the stale
    // scan offers the row again — the entry check races it out (the row is
    // transcribe_failed) and nothing re-mints.
    clockRef.clock += 180_000;
    assert.equal(drain.kick(), 1);
    await waitFor(() => drain.inFlightCount() === 0);
    await flush();
    assert.equal(mints, 1, 'the repeated pass never re-mints');
    assert.equal(countRows(fx.dbPath).successors.length, 0, 'the spy mint wrote nothing real');
  });

  it('the mint itself is idempotent: a second mint for the same predecessor refuses on the retried_by stamp', async () => {
    const fx = await seedVoiceTask('transcribe_failed');
    const { mint, appends } = await realMintWithFakeBridge(fx);
    const first = await mint(WP6_TRANSCRIPT);
    assert.ok(first.minted, 'the first mint succeeds');
    const second = await mint(WP6_TRANSCRIPT);
    assert.deepEqual(second, { minted: false, reason: 'already-retried' });
    assert.equal(appends.length, 1, 'the second mint appended nothing');
    const { total, successors, pred } = countRows(fx.dbPath);
    assert.equal(total, 2);
    assert.equal(successors.length, 1);
    assert.equal(pred!['retried_by'], successors[0]['task_id']);
  });

  it('fail-then-fail: a refused --fail classification on a transcribe_failed row mints nothing', async () => {
    const fx = await seedVoiceTask('transcribing');
    const mints: string[] = [];
    const drain = createVoiceInboxTranscribeDrain({
      ...wp6DrainOpts(fx, async (script, args, env, timeoutMs) => {
        if (/transcribe_voice\.py$/.test(script)) {
          await markFailed(fx.dbPath, fx.tenantId, fx.predId);
          // Empty transcript → the attempt classifies too_short and calls
          // --fail — which the real gate refuses (exit 1). No transcript ever
          // existed, so nothing may be minted.
          return {
            stdout: `${JSON.stringify({ ok: true, text: '   ', engine: 'groq' })}\n`,
            stderr: '',
            code: 0,
          };
        }
        return defaultRunScript(script, args, env, timeoutMs);
      }),
      mintSuccessorFn: async (_c, transcript) => {
        mints.push(transcript);
        return { minted: true, taskId: 'vi-cccccccccccc' };
      },
    });

    assert.equal(drain.kick(), 1);
    await waitFor(() => drain.inFlightCount() === 0);
    await flush();
    await flush();
    assert.deepEqual(mints, [], 'no successor is minted without a transcript');
    const { total, successors } = countRows(fx.dbPath);
    assert.equal(successors.length, 0);
    assert.equal(total, 1, 'only the failed row exists');
  });

  it('the mint refuses a row that is not transcribe_failed (the busy-refusal race)', async () => {
    const fx = await seedVoiceTask('transcribing');
    const result = await mintTranscribeSuccessorTask(
      { task_id: fx.predId, tenant_id: fx.tenantId },
      WP6_TRANSCRIPT,
      {
        ledgerPath: fx.dbPath,
        queuePath: join(tempDir, 'voice-inbox', 'route-queue.jsonl'),
        inboxTopic: '123_45',
        loadModulesFn: async () => {
          throw new Error('must not be reached before the state guard');
        },
      },
      REPO_ROOT
    );
    assert.deepEqual(result, { minted: false, reason: 'state-transcribing' });
    assert.equal(countRows(fx.dbPath).total, 1);
  });
});
