import './test-env-guard.js';
import { describe, it, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { createTempPaHome, cleanup } from './helpers.js';
import { flushLog } from '../src/lib/log.js';
import { voiceInboxLedgerPath } from '../src/lib/voice-inbox-ledger.js';
import { acquireTranscribeClaim } from '../src/lib/voice-inbox-transcribe.js';
import {
  CLAIM_BUSY_RETRY_MS,
  createVoiceInboxTranscribeDrain,
  DICTATION_CLAIM_KEY_PREFIX,
  type VoiceInboxTranscribeDrainOptions,
} from '../src/lib/voice-inbox-transcribe-drain.js';
import {
  DICTATION_RECORD_KEYS,
  dictationAudioPath,
  dictationRecordPath,
  dictationRoot,
  readDictationRecord,
  type DictationRecord,
  type DictationState,
} from '../src/lib/dictation-records.js';
import {
  cleanupDictationText,
  type DictationCleanupOutcome,
} from '../src/lib/dictation-cleanup.js';

// dictation-bubble WP-2 (2026-11-02) — the pa half of SPEC §2 D6: the REAL
// drain (createVoiceInboxTranscribeDrain#kick) over a temp PA_HOME dictation
// state dir. The fixture helper writes the D1 shape itself and asserts the
// pinned key ORDER byte-for-byte, so the fixture IS the server's writer shape
// (never a hand-rolled divergent one). transcribeFn is stubbed — these suites
// never touch the network. The task arm is exercised through the REAL drain
// too: the shared-slot case proves both candidate kinds draw one budget.

let tempDir: string;
let root: string;

beforeEach(async () => {
  tempDir = await createTempPaHome();
  root = dictationRoot();
  mkdirSync(root, { recursive: true });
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
    attemptDeadlineMs: 5_000,
    setTimeoutFn: (fn: () => void, ms: number) => {
      timers.push({ fn, ms });
      return timers.length;
    },
    clearTimeoutFn: () => {},
    // No task candidates by default: the dictation arm is what is under test.
    selectCandidatesFn: () => [],
    readMarkersFn: () => ({ count: 0, newestMs: undefined }),
    ...overrides,
  };
  return { opts, clockRef, timers };
}

async function flush(): Promise<void> {
  await new Promise((resolve) => setImmediate(resolve));
}

async function waitFor(cond: () => boolean, timeoutMs = 15_000): Promise<void> {
  const start = Date.now();
  while (!cond()) {
    if (Date.now() - start > timeoutMs) throw new Error('waitFor: condition never held');
    await new Promise((r) => setImmediate(r));
  }
}

/** The fixture writer. It serializes in the pinned D1 order BY CONSTRUCTION
 *  and then asserts the order it actually wrote, key-for-key — the same shape
 *  projects/voice-inbox's src/dictation-store.ts writes. */
function writeFixture(id: string, state: DictationState, overrides: Partial<DictationRecord> = {}): DictationRecord {
  const base = Date.now() - 60_000;
  const rec: DictationRecord = {
    v: 1,
    id,
    tenant_id: 'tenant-1',
    state,
    created_at: new Date(base).toISOString(),
    updated_at: new Date(base).toISOString(),
    audio_ext: '.m4a',
    duration_ms: null,
    target_app: null,
    text: null,
    error: null,
    ...overrides,
  };
  mkdirSync(join(root, id), { recursive: true });
  const body = JSON.stringify({
    v: rec.v,
    id: rec.id,
    tenant_id: rec.tenant_id,
    state: rec.state,
    created_at: rec.created_at,
    updated_at: rec.updated_at,
    audio_ext: rec.audio_ext,
    duration_ms: rec.duration_ms,
    target_app: rec.target_app,
    text: rec.text,
    error: rec.error,
  });
  writeFileSync(dictationRecordPath(root, id), `${body}\n`);
  const parsed = JSON.parse(readFileSync(dictationRecordPath(root, id), 'utf8')) as Record<string, unknown>;
  assert.equal(
    Object.keys(parsed).join(','),
    [...DICTATION_RECORD_KEYS].join(','),
    'the fixture must be byte-identical in KEY ORDER to the pinned D1 contract'
  );
  writeFileSync(dictationAudioPath(root, id, rec.audio_ext), Buffer.alloc(64, 3));
  return rec;
}

describe('voice-inbox-transcribe-drain: dictation arm (WP-2)', () => {
  it('pending -> transcribing -> done, in the REAL record file, through the injected transcribeFn', async () => {
    const id = 'dic-aaaaaaaaaaaa';
    writeFixture(id, 'pending');
    let calls = 0;
    let stateAtCall: string | undefined;
    let pathAtCall: string | undefined;
    const { opts } = baseOpts({
      transcribeFn: async (audioPath) => {
        calls += 1;
        pathAtCall = audioPath;
        // Read the REAL record while the attempt is in flight: the claim flip
        // must already be on disk (the record is never transcribed from
        // `pending`).
        stateAtCall = readDictationRecord(root, id)?.state;
        return { ok: true, text: '  hello dictation  ', engine: 'groq' };
      },
    });
    const drain = createVoiceInboxTranscribeDrain(opts);

    assert.equal(drain.kick(), 1);
    assert.equal(drain.inFlightCount(), 1);
    await waitFor(() => drain.inFlightCount() === 0);

    assert.equal(calls, 1);
    assert.equal(stateAtCall, 'transcribing');
    assert.equal(pathAtCall, dictationAudioPath(root, id, '.m4a'));
    const rec = readDictationRecord(root, id);
    assert.equal(rec?.state, 'done');
    assert.equal(rec?.text, 'hello dictation', 'the transcript is trimmed and lands in the RECORD');
    assert.equal(rec?.error, null);
    assert.ok(existsSync(join(root, id, 'audio.m4a')), 'the clip survives for the terminal record (prune owns it)');

    // The shared claim family `voice-inbox-transcribe:dictation:<id>` is
    // released when the attempt settles — acquiring it now must succeed.
    const claim = await acquireTranscribeClaim(`${DICTATION_CLAIM_KEY_PREFIX}${id}`);
    assert.ok(claim, 'the dictation claim was released');
    await claim.release();
  });

  it('a failure envelope lands failed + error, and never writes a ledger row or a queue entry', async () => {
    const id = 'dic-bbbbbbbbbbbb';
    writeFixture(id, 'pending');
    const { opts } = baseOpts({
      transcribeFn: async () => ({ ok: false, error_code: 'cloud-auth', error: 'groq said 401' }),
    });
    const drain = createVoiceInboxTranscribeDrain(opts);

    assert.equal(drain.kick(), 1);
    await waitFor(() => drain.inFlightCount() === 0);

    const rec = readDictationRecord(root, id);
    assert.equal(rec?.state, 'failed');
    assert.equal(rec?.error, 'groq said 401');
    assert.equal(rec?.text, null);
    assert.equal(existsSync(voiceInboxLedgerPath()), false, 'the dictation arm never writes the ledger');
    assert.equal(existsSync(join(tempDir, 'voice-inbox', 'route-queue.jsonl')), false, 'never a queue entry');
    assert.equal(drain.kick(), 0, 'a terminal record is never offered again');
  });

  it('claim-busy defers: a held dictation claim leaves the record pending, retried after the deferral window', async () => {
    const id = 'dic-cccccccccccc';
    writeFixture(id, 'pending');
    // Holding THIS resource name is also the proof that the drain claims the
    // documented family rather than an invented one.
    const held = await acquireTranscribeClaim(`${DICTATION_CLAIM_KEY_PREFIX}${id}`);
    assert.ok(held, 'the test holds voice-inbox-transcribe:dictation:<id>');
    let calls = 0;
    const { opts, clockRef } = baseOpts({
      transcribeFn: async () => {
        calls += 1;
        return { ok: true, text: 'late but right' };
      },
    });
    const drain = createVoiceInboxTranscribeDrain(opts);

    assert.equal(drain.kick(), 1, 'the candidate is offered');
    await waitFor(() => drain.inFlightCount() === 0);
    assert.equal(calls, 0, 'nothing is transcribed while another holder owns the claim');
    assert.equal(readDictationRecord(root, id)?.state, 'pending', 'the claim IS the flip — no flip happened');
    assert.equal(drain.kick(), 0, 'the deferral gate holds the record back');

    await held.release();
    clockRef.clock += CLAIM_BUSY_RETRY_MS;
    assert.equal(drain.kick(), 1);
    await waitFor(() => drain.inFlightCount() === 0);
    assert.equal(calls, 1);
    assert.equal(readDictationRecord(root, id)?.state, 'done');
  });

  it('a corrupt record is skipped with a warn and never crashes the tick', async () => {
    const good = 'dic-dddddddddddd';
    const bad = 'dic-eeeeeeeeeeee';
    writeFixture(good, 'pending');
    mkdirSync(join(root, bad), { recursive: true });
    writeFileSync(join(root, bad, 'record.json'), '{ not json');
    const { opts } = baseOpts({ transcribeFn: async () => ({ ok: true, text: 'fine' }) });
    const drain = createVoiceInboxTranscribeDrain(opts);

    assert.equal(drain.kick(), 1, 'only the healthy record is started');
    await waitFor(() => drain.inFlightCount() === 0);
    assert.equal(readDictationRecord(root, good)?.state, 'done');
    assert.equal(
      readFileSync(join(root, bad, 'record.json'), 'utf8'),
      '{ not json',
      'the corrupt file is never rewritten by the drain'
    );

    await flushLog();
    const logPath = join(tempDir, 'app.log.jsonl');
    const body = existsSync(logPath) ? readFileSync(logPath, 'utf8') : '';
    assert.ok(body.includes('dictation-record-corrupt; skipped'), 'the skip is recorded as a warn log line');
  });

  it('can-fail: a record missing `v` is never claimed, never transcribed and never rewritten', async () => {
    const id = 'dic-ffffffffffff';
    mkdirSync(join(root, id), { recursive: true });
    const body = JSON.stringify({
      id,
      tenant_id: 'tenant-1',
      state: 'pending',
      created_at: new Date(Date.now() - 60_000).toISOString(),
      updated_at: new Date(Date.now() - 60_000).toISOString(),
      audio_ext: '.m4a',
      duration_ms: null,
      text: null,
      error: null,
    });
    writeFileSync(join(root, id, 'record.json'), body);
    writeFileSync(dictationAudioPath(root, id, '.m4a'), Buffer.alloc(64, 3));
    let calls = 0;
    const { opts } = baseOpts({
      transcribeFn: async () => {
        calls += 1;
        return { ok: true, text: 'must never happen' };
      },
    });
    const drain = createVoiceInboxTranscribeDrain(opts);

    assert.equal(drain.kick(), 0, 'a wrong-shape record is not a candidate');
    await flush();
    assert.equal(calls, 0);
    assert.equal(readFileSync(join(root, id, 'record.json'), 'utf8'), body, 'the wrong-shape file is untouched');
  });

  it('both arms share ONE slot budget: a dictation waits while a task attempt holds the last slot', async () => {
    const id = 'dic-aaaaaaaaaaaa';
    writeFixture(id, 'pending');
    let dictationCalls = 0;
    let taskCandidates = [
      { task_id: 'vi-aaaaaaaaaaaa', tenant_id: 'tenant-1', created_at: new Date(Date.now() - 60_000).toISOString() },
    ];
    const { opts, timers } = baseOpts({
      maxConcurrent: 1,
      selectCandidatesFn: () => taskCandidates,
      transcribeTaskFn: async () => new Promise(() => {}), // never settles: holds its slot to the deadline
      transcribeFn: async () => {
        dictationCalls += 1;
        return { ok: true, text: 'after the slot frees' };
      },
    });
    const drain = createVoiceInboxTranscribeDrain(opts);

    assert.equal(drain.kick(), 1, 'the task arm takes the only slot first');
    assert.equal(dictationCalls, 0, 'the dictation arm never preempts a task attempt');
    assert.equal(readDictationRecord(root, id)?.state, 'pending');

    timers[0].fn(); // the attempt deadline frees the task slot
    taskCandidates = [];
    assert.equal(drain.kick(), 1);
    await waitFor(() => drain.inFlightCount() === 0);
    assert.equal(dictationCalls, 1);
    assert.equal(readDictationRecord(root, id)?.state, 'done');
  });

  it('oldest pending dictation is served first', async () => {
    const now = Date.now();
    writeFixture('dic-111111111111', 'pending', { created_at: new Date(now - 10_000).toISOString() });
    writeFixture('dic-222222222222', 'pending', { created_at: new Date(now - 90_000).toISOString() });
    const order: string[] = [];
    const { opts } = baseOpts({
      maxConcurrent: 1,
      transcribeFn: async (audioPath) => {
        order.push(audioPath.includes('dic-222222222222') ? 'dic-222222222222' : 'dic-111111111111');
        return { ok: true, text: 'x' };
      },
    });
    const drain = createVoiceInboxTranscribeDrain(opts);

    assert.equal(drain.kick(), 1);
    await waitFor(() => drain.inFlightCount() === 0);
    assert.deepEqual(order, ['dic-222222222222'], 'the older record wins the single slot');

    assert.equal(drain.kick(), 1);
    await waitFor(() => drain.inFlightCount() === 0);
    assert.deepEqual(order, ['dic-222222222222', 'dic-111111111111']);
  });

  it('drain writes record.text with the message prefix stripped (2026-11-04)', async () => {
    const id = 'dic-aaaaaaaaaaaa';
    writeFixture(id, 'pending');
    const { opts } = baseOpts({
      transcribeFn: async () => ({ ok: true, text: 'messageTesting the strip', engine: 'test' }),
    });
    const drain = createVoiceInboxTranscribeDrain(opts);

    assert.equal(drain.kick(), 1);
    assert.equal(drain.inFlightCount(), 1);
    await waitFor(() => drain.inFlightCount() === 0);

    const rec = readDictationRecord(root, id);
    assert.equal(rec?.state, 'done');
    assert.equal(rec?.text, 'Testing the strip');
  });

  it('drain delivers cleaned text and writes the cleanup sidecar (2026-11-05)', async () => {
    const id = 'dic-aaaaaaaaaaaa';
    writeFixture(id, 'pending');
    const cleanupOutcome: DictationCleanupOutcome = {
      deliveredText: 'We tested the bubble today.',
      note: { v: 1, decided_by: 'always', raw_chars: 35, chars_out: 25, threshold: 0.6 },
    };
    let cleanupCalls = 0;
    const { opts } = baseOpts({
      transcribeFn: async () => ({ ok: true, text: 'so um today we um tested the bubble', engine: 'test' }),
      cleanupFn: async () => {
        cleanupCalls += 1;
        return cleanupOutcome;
      },
    });
    const drain = createVoiceInboxTranscribeDrain(opts);

    assert.equal(drain.kick(), 1);
    assert.equal(drain.inFlightCount(), 1);
    await waitFor(() => drain.inFlightCount() === 0);

    assert.equal(cleanupCalls, 1);
    const rec = readDictationRecord(root, id);
    assert.equal(rec?.state, 'done');
    assert.equal(rec?.text, 'We tested the bubble today.');
    const sidecar = JSON.parse(readFileSync(join(root, id, 'cleanup.json'), 'utf8'));
    assert.equal(sidecar.raw_text, 'so um today we um tested the bubble');
    assert.equal(sidecar.decided_by, 'always');
  });

  it('drain survives a throwing cleanup and delivers raw (2026-11-05)', async () => {
    const id = 'dic-bbbbbbbbbbbb';
    writeFixture(id, 'pending');
    let cleanupCalls = 0;
    const { opts } = baseOpts({
      transcribeFn: async () => ({ ok: true, text: 'so um today we um tested the bubble', engine: 'test' }),
      cleanupFn: async () => {
        cleanupCalls += 1;
        throw new Error('cleanup failed');
      },
    });
    const drain = createVoiceInboxTranscribeDrain(opts);

    assert.equal(drain.kick(), 1);
    assert.equal(drain.inFlightCount(), 1);
    await waitFor(() => drain.inFlightCount() === 0);

    assert.equal(cleanupCalls, 1);
    const rec = readDictationRecord(root, id);
    assert.equal(rec?.state, 'done');
    assert.equal(rec?.text, 'so um today we um tested the bubble');
  });

  it('targetApp reaches the cleanup opts (2026-11-06)', async () => {
    const id = 'dic-aaaaaaaaaaaa';
    writeFixture(id, 'pending', { target_app: 'com.whatsapp' });
    let seenTargetApp: string | undefined | null = 'unset';
    const { opts } = baseOpts({
      transcribeFn: async () => ({ ok: true, text: 'so um today we um tested the bubble', engine: 'test' }),
      cleanupFn: async (_text, cleanupOpts) => {
        seenTargetApp = cleanupOpts?.targetApp;
        return { deliveredText: 'We tested the bubble today.', note: { v: 1, decided_by: 'always', raw_chars: 35, chars_out: 25, threshold: 0.6 } };
      },
    });
    const drain = createVoiceInboxTranscribeDrain(opts);
    assert.equal(drain.kick(), 1);
    await waitFor(() => drain.inFlightCount() === 0);
    assert.equal(seenTargetApp, 'com.whatsapp', 'the record target_app is passed to the cleanup pass');

    const id2 = 'dic-bbbbbbbbbbbb';
    writeFixture(id2, 'pending');
    let secondSeen: string | undefined | null = 'unset';
    const secondRun = baseOpts({
      transcribeFn: async () => ({ ok: true, text: 'so um today we um tested the bubble', engine: 'test' }),
      cleanupFn: async (_text, cleanupOpts) => {
        secondSeen = cleanupOpts?.targetApp;
        return { deliveredText: 'We tested the bubble today.', note: { v: 1, decided_by: 'always', raw_chars: 35, chars_out: 25, threshold: 0.6 } };
      },
    });
    const drain2 = createVoiceInboxTranscribeDrain(secondRun.opts);
    assert.equal(drain2.kick(), 1);
    await waitFor(() => drain2.inFlightCount() === 0);
    assert.equal(secondSeen, undefined, 'a record with target_app null passes undefined (default profile)');
  });
});
