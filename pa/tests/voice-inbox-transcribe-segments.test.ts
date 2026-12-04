import './test-env-guard.js';
import { describe, it, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import Database from 'better-sqlite3';
import { createTempPaHome, cleanup } from './helpers.js';
import { voiceInboxLedgerPath } from '../src/lib/voice-inbox-ledger.js';
import {
  transcribeVoiceInboxTask,
  type ExecResult,
  type TranscribeEnvelope,
  type TranscribeTaskContext,
  type TranscribeTaskDeps,
  type VoiceInboxModules,
} from '../src/lib/voice-inbox-transcribe.js';
import { splitWavCueSegments, type WavSegmentSplit } from '../src/lib/voice-inbox-wav-segments.js';

let tempDir: string;

beforeEach(async () => {
  tempDir = await createTempPaHome();
});

afterEach(async () => {
  await cleanup(tempDir);
});

const SAMPLE_RATE = 16000;

function buildCueWav(sampleCount: number, cues: number[]): Buffer {
  const dataBytes = sampleCount * 2;
  const cueBytes = cues.length > 0 ? 12 + 24 * cues.length : 0;
  const fileSize = 44 + dataBytes + cueBytes;
  const buf = Buffer.alloc(fileSize);

  buf.write('RIFF', 0, 'ascii');
  buf.writeUInt32LE(fileSize - 8, 4);
  buf.write('WAVE', 8, 'ascii');
  buf.write('fmt ', 12, 'ascii');
  buf.writeUInt32LE(16, 16);
  buf.writeUInt16LE(1, 20);
  buf.writeUInt16LE(1, 22);
  buf.writeUInt32LE(SAMPLE_RATE, 24);
  buf.writeUInt32LE(SAMPLE_RATE * 2, 28);
  buf.writeUInt16LE(2, 32);
  buf.writeUInt16LE(16, 34);
  buf.write('data', 36, 'ascii');
  buf.writeUInt32LE(dataBytes, 40);

  for (let i = 0; i < sampleCount; i++) buf.writeInt16LE(0, 44 + i * 2);

  if (cues.length > 0) {
    const cueStart = 44 + dataBytes;
    buf.write('cue ', cueStart, 'ascii');
    buf.writeUInt32LE(4 + 24 * cues.length, cueStart + 4);
    buf.writeUInt32LE(cues.length, cueStart + 8);
    for (let i = 0; i < cues.length; i++) {
      const p = cueStart + 12 + i * 24;
      buf.writeUInt32LE(i + 1, p);
      buf.writeUInt32LE(cues[i], p + 4);
      buf.write('data', p + 8, 'ascii');
      buf.writeUInt32LE(0, p + 12);
      buf.writeUInt32LE(0, p + 16);
      buf.writeUInt32LE(cues[i], p + 20);
    }
  }

  return buf;
}

function makeLedger(taskId: string, tenantId: string, state = 'transcribing'): void {
  mkdirSync(join(tempDir, 'voice-inbox'), { recursive: true });
  const db = new Database(voiceInboxLedgerPath());
  try {
    db.exec(
      'CREATE TABLE IF NOT EXISTS tasks (task_id TEXT PRIMARY KEY, tenant_id TEXT NOT NULL, state TEXT NOT NULL, created_at TEXT NOT NULL)'
    );
    db.exec(
      `CREATE TABLE IF NOT EXISTS events (
        event_id INTEGER PRIMARY KEY AUTOINCREMENT,
        tenant_id TEXT NOT NULL, task_id TEXT NOT NULL, ref_id TEXT NOT NULL,
        kind TEXT NOT NULL, summary TEXT, payload_json TEXT NOT NULL DEFAULT '{}', ts TEXT NOT NULL
      )`
    );
    db.prepare('INSERT INTO tasks (task_id, tenant_id, state, created_at) VALUES (?, ?, ?, ?)').run(
      taskId,
      tenantId,
      state,
      new Date().toISOString()
    );
  } finally {
    db.close();
  }
}

type AppendedEvent = { taskId: string; kind: string; payload?: Record<string, unknown> };

function fakeModules(appended: AppendedEvent[]): VoiceInboxModules {
  return {
    ledger: {
      transitionTask: () => {
        throw new Error('must not be called: the infra marker is a non-transitional append');
      },
      appendEvent: (_db: unknown, _tenantId: string, taskId: string, kind: string, input: { payload?: Record<string, unknown> }) => {
        appended.push({ taskId, kind, payload: input.payload });
        return {};
      },
    },
    bridgeWriter: {} as never,
    briefing: {} as never,
  } as VoiceInboxModules;
}

function baseCtx(now: number): TranscribeTaskContext {
  return {
    caller: 'voice-inbox-transcribe-drain',
    now,
    repoRoot: process.cwd(),
    ledgerPath: voiceInboxLedgerPath(),
    infraMaxAttempts: 4,
    infraWindowMs: 45 * 60_000,
  };
}

function baseDeps(overrides: Partial<TranscribeTaskDeps>): TranscribeTaskDeps {
  return {
    runScript: async () => ({ stdout: '', stderr: '', code: 0 }),
    transcribeFn: async () => ({ ok: true, text: '', engine: 'groq' }),
    loadSecretsFn: async () => ({}),
    findAudioFileFn: () => join(tempDir, 'audio.wav'),
    fileSizeFn: () => 999_999,
    loadVoiceInboxModules: async () => {
      throw new Error('must not be called on this branch');
    },
    notifyFn: async () => ({ sent: true, suppressed: false }),
    claimFn: async () => ({ release: async () => {} }),
    probeInterpreterFn: async () => ({ ok: true as const }),
    ...overrides,
  };
}

describe('voice-inbox-transcribe-segments: TS1 three cue points', () => {
  it('transcribes each slice separately and passes segments.json to task_transcribe.py', async () => {
    const now = Date.now();
    const taskId = 'vi-seg000000001';
    const tenantId = 't-seg-0001';
    makeLedger(taskId, tenantId);

    const audioPath = join(tempDir, 'audio.wav');
    writeFileSync(audioPath, buildCueWav(15000, [0, 5000, 10000]));

    const transcribeCalls: string[] = [];
    const texts = ['first text', 'second text', 'third text'];
    let segmentJson: unknown;
    let transcriptArg: string | undefined;
    let argList: string[] = [];

    const outcome = await transcribeVoiceInboxTask({ task_id: taskId, tenant_id: tenantId, created_at: new Date(now).toISOString() }, baseCtx(now), baseDeps({
      findAudioFileFn: () => audioPath,
      transcribeFn: async (path: string, order: string): Promise<TranscribeEnvelope> => {
        assert.equal(order, 'groq,openai,deepgram');
        transcribeCalls.push(path);
        return { ok: true, text: texts[transcribeCalls.length - 1], engine: 'groq' };
      },
      runScript: async (_script: string, args: string[]): Promise<ExecResult> => {
        argList = args;
        assert.ok(
          args.includes('--segments-file'),
          `expected a split call after ${transcribeCalls.length} transcription(s); argv was: ${args.join(' ')}`
        );
        transcriptArg = args[args.indexOf('--transcript') + 1];
        const segmentsFile = args[args.indexOf('--segments-file') + 1];
        segmentJson = JSON.parse(readFileSync(segmentsFile, 'utf8'));
        return { stdout: '', stderr: '', code: 0 };
      },
    }));

    assert.equal(outcome.kind, 'transcribed');
    assert.equal(transcribeCalls.length, 3, 'one transcription call per slot');
    assert.equal(new Set(transcribeCalls).size, 3, 'each call gets a distinct slice path');
    assert.ok(!transcribeCalls.includes(audioPath), 'the whole stitched file is not sent');
    assert.deepEqual(segmentJson, texts);
    assert.equal(transcriptArg, texts.join('\n\n'));
    assert.ok(argList.includes('--segments-file'));
  });
});

describe('voice-inbox-transcribe-segments: TS2 a failing slot', () => {
  it('routes the first failed slot through the infra marker branch and never writes a transcript', async () => {
    const now = Date.now();
    const taskId = 'vi-seg000000002';
    const tenantId = 't-seg-0002';
    makeLedger(taskId, tenantId);

    const audioPath = join(tempDir, 'audio.wav');
    writeFileSync(audioPath, buildCueWav(15000, [0, 5000, 10000]));

    const appended: AppendedEvent[] = [];
    const transcribeCalls: string[] = [];
    const runScriptCalls: string[][] = [];

    const outcome = await transcribeVoiceInboxTask({ task_id: taskId, tenant_id: tenantId, created_at: new Date(now).toISOString() }, baseCtx(now), baseDeps({
      findAudioFileFn: () => audioPath,
      transcribeFn: async (path: string): Promise<TranscribeEnvelope> => {
        transcribeCalls.push(path);
        if (transcribeCalls.length === 2) return { ok: false, error_code: 'other', error: 'provider exploded' };
        return { ok: true, text: 'something audible', engine: 'groq' };
      },
      runScript: async (_script: string, args: string[]): Promise<ExecResult> => {
        runScriptCalls.push(args);
        return { stdout: '', stderr: '', code: 0 };
      },
      loadVoiceInboxModules: async () => fakeModules(appended),
    }));

    assert.equal(outcome.kind, 'infra-marked');
    assert.equal(outcome.acted, true);
    assert.equal(transcribeCalls.length, 2, 'the scan stops at the first failed slot');
    assert.equal(runScriptCalls.length, 0, 'no --transcript write-back on a failed slot');
    assert.equal(appended.length, 1);
    assert.equal(appended[0].kind, 'task.failed');
    assert.equal(appended[0].payload?.['code'], 'infra');
    assert.match(String(appended[0].payload?.['reason']), /provider exploded/);
  });
});

describe('voice-inbox-transcribe-segments: TS3 no cue chunk', () => {
  it('keeps exactly today\'s single call and argv (no --segments-file)', async () => {
    const now = Date.now();
    const taskId = 'vi-seg000000003';
    const tenantId = 't-seg-0003';
    makeLedger(taskId, tenantId);

    const audioPath = join(tempDir, 'audio.wav');
    writeFileSync(audioPath, buildCueWav(15000, []));

    const transcribeCalls: string[] = [];
    const runScriptCalls: Array<{ script: string; args: string[] }> = [];

    const outcome = await transcribeVoiceInboxTask({ task_id: taskId, tenant_id: tenantId, created_at: new Date(now).toISOString() }, baseCtx(now), baseDeps({
      findAudioFileFn: () => audioPath,
      transcribeFn: async (path: string): Promise<TranscribeEnvelope> => {
        transcribeCalls.push(path);
        return { ok: true, text: 'whole file text', engine: 'groq' };
      },
      runScript: async (script: string, args: string[]): Promise<ExecResult> => {
        runScriptCalls.push({ script, args });
        return { stdout: '', stderr: '', code: 0 };
      },
    }));

    assert.equal(outcome.kind, 'transcribed');
    assert.deepEqual(transcribeCalls, [audioPath], 'the whole file is the one and only call');
    assert.equal(runScriptCalls.length, 1);
    assert.deepEqual(runScriptCalls[0].args, ['--task', taskId, '--transcript', 'whole file text', '--engine', 'groq']);
    assert.ok(!runScriptCalls[0].args.includes('--segments-file'));
    assert.ok(runScriptCalls[0].script.endsWith(join('projects', 'voice-inbox', 'scripts', 'task_transcribe.py')));
  });
});

describe('voice-inbox-transcribe-segments: TS4 temp dir cleanup', () => {
  function captureSplit(): { fn: (audioPath: string) => WavSegmentSplit | undefined; dir: () => string | undefined } {
    let dir: string | undefined;
    return {
      fn: (audioPath: string) => {
        const split = splitWavCueSegments(audioPath);
        dir = split?.dir;
        return split;
      },
      dir: () => dir,
    };
  }

  it('removes the slice directory after a successful run', async () => {
    const now = Date.now();
    const taskId = 'vi-seg000000004';
    const tenantId = 't-seg-0004';
    makeLedger(taskId, tenantId);

    const audioPath = join(tempDir, 'audio.wav');
    writeFileSync(audioPath, buildCueWav(15000, [0, 5000, 10000]));

    const captured = captureSplit();
    const outcome = await transcribeVoiceInboxTask({ task_id: taskId, tenant_id: tenantId, created_at: new Date(now).toISOString() }, baseCtx(now), baseDeps({
      findAudioFileFn: () => audioPath,
      splitSegmentsFn: captured.fn,
      transcribeFn: async () => ({ ok: true, text: 'a slot', engine: 'groq' }),
    }));

    assert.equal(outcome.kind, 'transcribed');
    assert.ok(captured.dir(), 'the split ran');
    assert.equal(existsSync(captured.dir()!), false, 'the temp slice dir is removed after success');
  });

  it('removes the slice directory after a failed slot', async () => {
    const now = Date.now();
    const taskId = 'vi-seg000000005';
    const tenantId = 't-seg-0005';
    makeLedger(taskId, tenantId);

    const audioPath = join(tempDir, 'audio.wav');
    writeFileSync(audioPath, buildCueWav(15000, [0, 5000, 10000]));

    const appended: AppendedEvent[] = [];
    const captured = captureSplit();
    const outcome = await transcribeVoiceInboxTask({ task_id: taskId, tenant_id: tenantId, created_at: new Date(now).toISOString() }, baseCtx(now), baseDeps({
      findAudioFileFn: () => audioPath,
      splitSegmentsFn: captured.fn,
      transcribeFn: async () => ({ ok: false, error_code: 'other', error: 'provider exploded' }),
      loadVoiceInboxModules: async () => fakeModules(appended),
    }));

    assert.equal(outcome.kind, 'infra-marked');
    assert.ok(captured.dir(), 'the split ran');
    assert.equal(existsSync(captured.dir()!), false, 'the temp slice dir is removed after failure');
  });
});
