import './test-env-guard.js';
import { describe, it, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { writeFileSync, appendFileSync, readFileSync, mkdirSync } from 'node:fs';
import { join } from 'node:path';
import Database from 'better-sqlite3';
import { createTempPaHome, cleanup } from './helpers.js';
import { voiceInboxLedgerPath } from '../src/lib/voice-inbox-ledger.js';
import {
  retryBackoffMs,
  transcribeAttemptDue,
  infraBoundReached,
  defaultRunScript,
  defaultTranscribe,
  resolveVoiceInboxLanguage,
  acquireTranscribeClaim,
  transcribeVoiceInboxTask,
  TIMED_OUT_EXIT_CODE,
  type InfraMarkers,
  type TranscribeTaskContext,
} from '../src/lib/voice-inbox-transcribe.js';

let tempDir: string;

beforeEach(async () => {
  tempDir = await createTempPaHome();
});

afterEach(async () => {
  await cleanup(tempDir);
});

function isAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (err: any) {
    if (err && err.code === 'EPERM') return true;
    return false;
  }
}

describe('voice-inbox-transcribe: pacing helpers', () => {
  it('retryBackoffMs paces 0, 2, 5, 10, 15 and 20 minutes by marker count, then holds at 20', () => {
    assert.equal(retryBackoffMs(0), 0);
    assert.equal(retryBackoffMs(1), 120_000);
    assert.equal(retryBackoffMs(2), 300_000);
    assert.equal(retryBackoffMs(3), 600_000);
    assert.equal(retryBackoffMs(4), 900_000);
    assert.equal(retryBackoffMs(5), 1_200_000);
    assert.equal(retryBackoffMs(7), 1_200_000);
  });

  it('transcribeAttemptDue is due with no markers, not due inside the backoff, due after it', () => {
    const now = Date.now();
    assert.equal(transcribeAttemptDue({ count: 0, newestMs: undefined }, now), true);
    assert.equal(transcribeAttemptDue({ count: 1, newestMs: now - 119_999 }, now), false);
    assert.equal(transcribeAttemptDue({ count: 1, newestMs: now - 120_000 }, now), true);
    assert.equal(transcribeAttemptDue({ count: 2, newestMs: now - 299_999 }, now), false);
  });

  it('infraBoundReached engages at the attempt cap and past the window only with a recorded marker', () => {
    const now = Date.now();
    const markers4: InfraMarkers = { count: 4, newestMs: now };
    assert.equal(infraBoundReached(markers4, new Date(now).toISOString(), now, 4, 45 * 60_000), true);

    const markers3: InfraMarkers = { count: 3, newestMs: now };
    assert.equal(infraBoundReached(markers3, new Date(now).toISOString(), now, 4, 45 * 60_000), false);

    const markers1Old: InfraMarkers = { count: 1, newestMs: now };
    const created46MinAgo = new Date(now - 46 * 60_000).toISOString();
    assert.equal(infraBoundReached(markers1Old, created46MinAgo, now, 4, 45 * 60_000), true);

    const markers0Old: InfraMarkers = { count: 0, newestMs: undefined };
    assert.equal(infraBoundReached(markers0Old, created46MinAgo, now, 4, 45 * 60_000), false);
  });
});

describe('voice-inbox-transcribe: defaultRunScript', () => {
  it('defaultRunScript returns stdout and the exit code of a normal script', async () => {
    const script = join(tempDir, 'ok.py');
    writeFileSync(script, "import sys\nprint('{\"ok\": true}')\nsys.exit(3)\n", 'utf8');
    const result = await defaultRunScript(script, [], process.env, 30_000);
    assert.equal(result.code, 3);
    assert.match(result.stdout, /\{"ok": true\}/);
    assert.notEqual(result.timedOut, true);
  });

  it('defaultRunScript resolves at its timeout and kills the whole process tree by captured PID', { timeout: 90_000 }, async () => {
    const script = join(tempDir, 'tree.py');
    writeFileSync(
      script,
      'import subprocess, sys, time\n' +
        'child = subprocess.Popen([sys.executable, "-c", "import time; time.sleep(120)"])\n' +
        'print(f"child {child.pid}", flush=True)\n' +
        'time.sleep(120)\n',
      'utf8'
    );
    const t0 = Date.now();
    const r = await defaultRunScript(script, [], process.env, 15_000);
    assert.equal(r.timedOut, true);
    assert.equal(r.code, TIMED_OUT_EXIT_CODE);
    assert.ok(Date.now() - t0 < 45_000);
    assert.equal(typeof r.pid, 'number');
    const match = /child (\d+)/.exec(r.stdout);
    assert.ok(match, `expected the script's stdout to report the child pid; got: ${r.stdout}`);
    const childPid = Number(match![1]);

    const deadline = Date.now() + 20_000;
    let parentDead = !isAlive(r.pid!);
    let childDead = !isAlive(childPid);
    while ((!parentDead || !childDead) && Date.now() < deadline) {
      await new Promise((resolve) => setTimeout(resolve, 250));
      parentDead = !isAlive(r.pid!);
      childDead = !isAlive(childPid);
    }
    assert.ok(parentDead, 'the timed-out parent process must be dead');
    assert.ok(childDead, 'the parent\'s child must be dead too (whole tree killed)');
  });
});

describe('voice-inbox-transcribe: acquireTranscribeClaim', () => {
  it('acquireTranscribeClaim is exclusive per task until released', async () => {
    const c1 = await acquireTranscribeClaim('vi-aaaaaaaaaaaa');
    assert.notEqual(c1, null);
    const c2 = await acquireTranscribeClaim('vi-aaaaaaaaaaaa');
    assert.equal(c2, null);
    const o = await acquireTranscribeClaim('vi-bbbbbbbbbbbb');
    assert.notEqual(o, null);
    await c1!.release();
    const c3 = await acquireTranscribeClaim('vi-aaaaaaaaaaaa');
    assert.notEqual(c3, null);
    await o!.release();
    await c3!.release();
  });
});

// A4 (2026-09-16, WP-1 follow-up): the fallback's own "releases the
// transcription claim after the attempt" test only ever exercises the
// SUCCESS outcome. transcribeVoiceInboxTask's claim release lives in a
// `finally` around the whole attempt, so it must also release on a terminal
// FAILURE outcome and when the attempt THROWS — read back from the real
// blackboard.json, same as the success-path test.
describe('voice-inbox-transcribe: claim release on non-success paths', () => {
  function makeMinimalLedger(taskId: string, tenantId: string, createdAtIso: string): void {
    mkdirSync(join(tempDir, 'voice-inbox'), { recursive: true });
    const db = new Database(voiceInboxLedgerPath());
    try {
      db.exec(
        'CREATE TABLE tasks (task_id TEXT PRIMARY KEY, tenant_id TEXT NOT NULL, state TEXT NOT NULL, created_at TEXT NOT NULL)'
      );
      db.prepare('INSERT INTO tasks (task_id, tenant_id, state, created_at) VALUES (?, ?, ?, ?)').run(
        taskId,
        tenantId,
        'transcribing',
        createdAtIso
      );
    } finally {
      db.close();
    }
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

  function noLockRemains(): boolean {
    const blackboardData = JSON.parse(readFileSync(join(tempDir, 'blackboard.json'), 'utf8'));
    return !blackboardData.active_locks.some((l: any) => String(l.resource ?? '').startsWith('voice-inbox-transcribe:'));
  }

  it('releases the transcription claim on the FAILURE path (a terminal task_transcribe.py --fail)', async () => {
    const now = Date.now();
    const taskId = 'vi-cccccccccc01';
    const createdAt = new Date(now).toISOString();
    makeMinimalLedger(taskId, 't-claim-fail', createdAt);

    const outcome = await transcribeVoiceInboxTask(
      { task_id: taskId, tenant_id: 't-claim-fail', created_at: createdAt },
      baseCtx(now),
      {
        runScript: async () => ({ stdout: '', stderr: '', code: 0 }),
        transcribeFn: async () => {
          throw new Error('must not be called: audio file is missing, a terminal fail happens first');
        },
        loadSecretsFn: async () => ({}),
        findAudioFileFn: () => undefined, // no audio file -> the terminal audio-missing fail branch
        fileSizeFn: () => undefined,
        loadVoiceInboxModules: async () => {
          throw new Error('must not be called on this branch');
        },
        notifyFn: async () => ({ sent: true, suppressed: false }),
        claimFn: acquireTranscribeClaim,
        probeInterpreterFn: async () => ({ ok: true as const }),
      }
    );

    assert.equal(outcome.kind, 'failed-terminal');
    assert.equal(outcome.acted, true);
    assert.ok(noLockRemains(), 'the transcription claim must be released after a FAILURE outcome');
  });

  it('releases the transcription claim on the THROW path (the attempt throws)', async () => {
    const now = Date.now();
    const taskId = 'vi-cccccccccc02';
    const createdAt = new Date(now).toISOString();
    makeMinimalLedger(taskId, 't-claim-throw', createdAt);

    await assert.rejects(
      transcribeVoiceInboxTask(
        { task_id: taskId, tenant_id: 't-claim-throw', created_at: createdAt },
        baseCtx(now),
        {
          runScript: async () => ({ stdout: '', stderr: '', code: 0 }),
          transcribeFn: async () => {
            throw new Error('boom');
          },
          loadSecretsFn: async () => ({}),
          findAudioFileFn: () => join(tempDir, 'audio.wav'),
          fileSizeFn: () => 999_999,
          loadVoiceInboxModules: async () => {
            throw new Error('must not be called on this branch');
          },
          notifyFn: async () => ({ sent: true, suppressed: false }),
          claimFn: acquireTranscribeClaim,
        probeInterpreterFn: async () => ({ ok: true as const }),
        }
      ),
      /boom/
    );

    assert.ok(noLockRemains(), 'the transcription claim must be released after a THROWN error');
  });
});

// OD-1 (2026-09-28 systemic-failure spec §5.9): the infra give-up page must
// carry dedupInstance: task.task_id so a second, DIFFERENT task's page is
// never suppressed by the first task's dedup window under the id-free family
// key 'voice-inbox-transcribe-failed'.
describe('voice-inbox-transcribe: infra give-up notify (OD-1, 2026-09-28)', () => {
  function makeInfraLedger(taskId: string, tenantId: string, createdAtIso: string, infraFailures: number): void {
    mkdirSync(join(tempDir, 'voice-inbox'), { recursive: true });
    const db = new Database(voiceInboxLedgerPath());
    try {
      db.exec(
        'CREATE TABLE IF NOT EXISTS tasks (task_id TEXT PRIMARY KEY, tenant_id TEXT NOT NULL, state TEXT NOT NULL, created_at TEXT NOT NULL)'
      );
      db.prepare('INSERT INTO tasks (task_id, tenant_id, state, created_at) VALUES (?, ?, ?, ?)').run(
        taskId, tenantId, 'transcribing', createdAtIso
      );
      db.exec(
        `CREATE TABLE IF NOT EXISTS events (
          event_id INTEGER PRIMARY KEY AUTOINCREMENT,
          tenant_id TEXT NOT NULL, task_id TEXT NOT NULL, ref_id TEXT NOT NULL,
          kind TEXT NOT NULL, summary TEXT, payload_json TEXT NOT NULL DEFAULT '{}', ts TEXT NOT NULL
        )`
      );
      const insertEvent = db.prepare(
        'INSERT INTO events (tenant_id, task_id, ref_id, kind, payload_json, ts) VALUES (?, ?, ?, ?, ?, ?)'
      );
      for (let i = 0; i < infraFailures; i++) {
        insertEvent.run(tenantId, taskId, `s-infra${i}`, 'task.failed', JSON.stringify({ code: 'infra' }), createdAtIso);
      }
    } finally {
      db.close();
    }
  }

  it('two distinct tasks past the infra bound BOTH page, each with its own dedupInstance', async () => {
    const now = Date.now();
    const createdAt = new Date(now).toISOString();
    const ctx: TranscribeTaskContext = {
      caller: 'voice-inbox-transcribe-drain',
      now,
      repoRoot: process.cwd(),
      ledgerPath: voiceInboxLedgerPath(),
      infraMaxAttempts: 4,
      infraWindowMs: 45 * 60_000,
    };
    const notifyCalls: Array<{ subject: string; dedupKey?: string; dedupInstance?: string }> = [];
    const deps = {
      runScript: async () => ({ stdout: '', stderr: '', code: 0 }),
      transcribeFn: async () => { throw new Error('must not be called: infra bound already reached'); },
      loadSecretsFn: async () => ({}),
      findAudioFileFn: () => join(tempDir, 'audio.wav'),
      fileSizeFn: () => 999_999,
      loadVoiceInboxModules: async () => { throw new Error('must not be called on this branch'); },
      notifyFn: async (subject: string, _body: string, opts?: { dedupKey?: string; dedupInstance?: string }) => {
        notifyCalls.push({ subject, dedupKey: opts?.dedupKey, dedupInstance: opts?.dedupInstance });
        return { sent: true, suppressed: false };
      },
      claimFn: acquireTranscribeClaim,
        probeInterpreterFn: async () => ({ ok: true as const }),
    };

    const taskA = 'vi-eeeeeeeeee01';
    makeInfraLedger(taskA, 't-infra-a', createdAt, 4);
    const outcomeA = await transcribeVoiceInboxTask({ task_id: taskA, tenant_id: 't-infra-a', created_at: createdAt }, ctx, deps);
    assert.equal(outcomeA.kind, 'failed-terminal');

    const taskB = 'vi-eeeeeeeeee02';
    makeInfraLedger(taskB, 't-infra-b', createdAt, 4);
    const outcomeB = await transcribeVoiceInboxTask({ task_id: taskB, tenant_id: 't-infra-b', created_at: createdAt }, ctx, deps);
    assert.equal(outcomeB.kind, 'failed-terminal');

    assert.equal(notifyCalls.length, 2, 'both distinct tasks page — neither notify call is skipped');
    assert.equal(notifyCalls[0].dedupKey, 'voice-inbox-transcribe-failed');
    assert.equal(notifyCalls[1].dedupKey, 'voice-inbox-transcribe-failed');
    assert.equal(notifyCalls[0].dedupInstance, taskA);
    assert.equal(notifyCalls[1].dedupInstance, taskB);
    assert.notEqual(notifyCalls[0].dedupInstance, notifyCalls[1].dedupInstance, 'each task pages under its own instance key');
  });
});

// 2026-10-13 (vi-904ed3116703 "Sì, proprio adesso.", vi-a49aef2bccfd "C'est l'heure."):
// Whisper auto-detect mislabels 1-2 s English clips, so every voice-inbox
// transcription passes an explicit --language — config transcription.language
// when set, else 'en'.
describe('voice-inbox-transcribe: transcription language', () => {
  function capturingRun(captured: string[][]) {
    return async (_script: string, args: string[]) => {
      captured.push(args);
      return { stdout: JSON.stringify({ ok: true, text: 'See, Dovena.', engine: 'groq' }), stderr: '', code: 0 };
    };
  }

  it('defaultTranscribe passes --language en when no language is configured', async () => {
    const captured: string[][] = [];
    const envelope = await defaultTranscribe(
      join(tempDir, 'audio.webm'), 'groq,openai,deepgram', process.env, process.cwd(), capturingRun(captured)
    );
    assert.equal(envelope.ok, true);
    const args = captured[0];
    assert.equal(args[args.indexOf('--language') + 1], 'en');
  });

  it('an explicit language argument is passed through unchanged', async () => {
    const captured: string[][] = [];
    await defaultTranscribe(
      join(tempDir, 'audio.webm'), 'groq', process.env, process.cwd(), capturingRun(captured), 600_000, 'kn-IN'
    );
    assert.deepEqual(captured[0].slice(-2), ['--language', 'kn-IN']);
  });

  it('resolveVoiceInboxLanguage: config language wins; blank, null, missing or unreadable config fall back to en', async () => {
    assert.equal(await resolveVoiceInboxLanguage(async () => ({ transcription: { language: 'hi' } })), 'hi');
    assert.equal(await resolveVoiceInboxLanguage(async () => ({ transcription: { language: null } })), 'en');
    assert.equal(await resolveVoiceInboxLanguage(async () => ({ transcription: { language: '  ' } })), 'en');
    assert.equal(await resolveVoiceInboxLanguage(async () => ({})), 'en');
    assert.equal(
      await resolveVoiceInboxLanguage(async () => {
        throw new Error('Config not found');
      }),
      'en'
    );
  });
});

// Sidecar tail (2026-09-24): defaultTranscribe appends a best-effort
// "; last: ..." tail from <audio_dir>/transcribe-attempts.jsonl to the
// timeout and unparseable error strings. The tail scans backwards for the
// last parseable object line (a torn tail falls back to the earlier line),
// skips skipped_no_key/ok lines (never cloud evidence), reads only the last
// ~4KB, and leaves the text byte-identical when no usable line remains.
describe('voice-inbox-transcribe: defaultTranscribe sidecar tail', () => {
  // Compiled to pa/dist/tests — __dirname is that file's dir; 2 levels up
  // (dist/tests -> dist -> pa) reaches pa/scripts (same convention as
  // voice-env-var-coverage.test.ts, one level fewer).
  const PA_SCRIPTS_DIR = join(__dirname, '..', '..', 'scripts');
  const TIMEOUT_BASE = 'transcription timed out after 600 s; its process tree was killed';

  function audioPath(): string {
    return join(tempDir, 'audio.ogg');
  }

  function sidecarPath(): string {
    return join(tempDir, 'transcribe-attempts.jsonl');
  }

  async function timedOutRun() {
    return { stdout: '', stderr: '', code: TIMED_OUT_EXIT_CODE, timedOut: true };
  }

  // Writes sidecar lines through the REAL transcribe_voice.py
  // append_sidecar_line (no live network — pure file appends), so every
  // tail test below crosses the producer → consumer seam instead of
  // asserting on a hand-built fixture.
  async function writeRecords(audio: string, records: unknown[]): Promise<void> {
    const writer = join(tempDir, 'write_sidecar.py');
    writeFileSync(
      writer,
      'import sys, json\n' +
        'sys.path.insert(0, sys.argv[1])\n' +
        'import transcribe_voice as tv\n' +
        'for raw in sys.argv[3:]:\n' +
        '    tv.append_sidecar_line(sys.argv[2], json.loads(raw))\n',
      'utf8'
    );
    const wrote = await defaultRunScript(
      writer,
      [PA_SCRIPTS_DIR, audio, ...records.map((r) => JSON.stringify(r))],
      process.env,
      30_000
    );
    assert.equal(wrote.code, 0, `sidecar writer failed: ${wrote.stderr}`);
  }

  it('timeout error carries the sidecar tail over REAL producer output', async () => {
    const audio = audioPath();
    await writeRecords(audio, [
      {
        ts: '2026-09-24T00:00:00Z',
        provider: 'groq',
        attempt_n: 3,
        outcome: 'http_error',
        status: 500,
        latency_ms: 12400,
        note: 'HTTP 500',
      },
    ]);

    const envelope = await defaultTranscribe(audio, 'groq,openai,deepgram', process.env, process.cwd(), timedOutRun, 600_000);
    assert.equal(envelope.ok, false);
    assert.equal(envelope.error, `${TIMEOUT_BASE}; last: groq http 500 12.4s x3 HTTP 500`);
  });

  it('timeout error is unchanged when the sidecar file is absent', async () => {
    const envelope = await defaultTranscribe(audioPath(), 'groq,openai,deepgram', process.env, process.cwd(), timedOutRun, 600_000);
    assert.equal(envelope.ok, false);
    assert.equal(envelope.error, TIMEOUT_BASE);
  });

  it('timeout error is unchanged when the sidecar file is empty', async () => {
    const audio = audioPath();
    writeFileSync(sidecarPath(), '', 'utf8');
    const empty = await defaultTranscribe(audio, 'groq,openai,deepgram', process.env, process.cwd(), timedOutRun, 600_000);
    assert.equal(empty.error, TIMEOUT_BASE);
  });

  it('a torn last line falls back to the earlier valid line', async () => {
    // A SIGKILL mid-append leaves a corrupt tail while earlier valid lines
    // exist; the scan walks back to the last parseable object. The valid
    // line is REAL producer output, the torn fragment stands in for the
    // killed write.
    const audio = audioPath();
    await writeRecords(audio, [
      {
        ts: '2026-09-24T00:00:00Z',
        provider: 'groq',
        attempt_n: 3,
        outcome: 'http_error',
        status: 500,
        latency_ms: 12400,
        note: 'HTTP 500',
      },
    ]);
    appendFileSync(sidecarPath(), '{"provider": "groq", "atte', 'utf8');
    const envelope = await defaultTranscribe(audio, 'groq,openai,deepgram', process.env, process.cwd(), timedOutRun, 600_000);
    assert.equal(envelope.ok, false);
    assert.equal(envelope.error, `${TIMEOUT_BASE}; last: groq http 500 12.4s x3 HTTP 500`);
  });

  it('skipped_no_key trailing lines are skipped in favour of the earlier attempt', async () => {
    // The valid attempt line is REAL producer output; the trailing
    // bookkeeping line must not masquerade as the stalled provider.
    const audio = audioPath();
    await writeRecords(audio, [
      { ts: 't', provider: 'groq', attempt_n: 2, outcome: 'http_error', status: 500, latency_ms: 8200, note: 'HTTP 500' },
      { ts: 't', provider: 'openai', attempt_n: 0, outcome: 'skipped_no_key', status: null, latency_ms: 0, note: 'no key, skipped' },
    ]);
    const envelope = await defaultTranscribe(audio, 'groq,openai,deepgram', process.env, process.cwd(), timedOutRun, 600_000);
    assert.equal(envelope.ok, false);
    assert.equal(envelope.error, `${TIMEOUT_BASE}; last: groq http 500 8.2s x2 HTTP 500`);
  });

  it('an ok line on an error path is stale evidence and is skipped', async () => {
    const audio = audioPath();
    await writeRecords(audio, [
      { ts: 't', provider: 'openai', attempt_n: 1, outcome: 'timeout', status: null, latency_ms: 300100, note: 'timeout' },
      { ts: 't', provider: 'groq', attempt_n: 1, outcome: 'ok', status: null, latency_ms: 3100, note: 'ok' },
    ]);
    const envelope = await defaultTranscribe(audio, 'groq,openai,deepgram', process.env, process.cwd(), timedOutRun, 600_000);
    assert.equal(envelope.ok, false);
    assert.equal(envelope.error, `${TIMEOUT_BASE}; last: openai 300.1s x1 timeout`);
  });

  it('a sidecar of only skipped_no_key lines leaves the timeout text unchanged', async () => {
    // The false-cloud-evidence shape: a local-Whisper stall killed at
    // timeout must not report "last: groq ..." when nothing cloud ever ran.
    const audio = audioPath();
    await writeRecords(audio, [
      { ts: 't', provider: 'groq', attempt_n: 0, outcome: 'skipped_no_key', status: null, latency_ms: 0, note: 'no key, skipped' },
      { ts: 't', provider: 'openai', attempt_n: 0, outcome: 'skipped_no_key', status: null, latency_ms: 0, note: 'no key, skipped' },
    ]);
    const envelope = await defaultTranscribe(audio, 'groq,openai,deepgram', process.env, process.cwd(), timedOutRun, 600_000);
    assert.equal(envelope.ok, false);
    assert.equal(envelope.error, TIMEOUT_BASE);
  });

  it('only the last ~4KB of the sidecar is read', async () => {
    const audio = audioPath();
    await writeRecords(audio, [
      { ts: 't', provider: 'groq', attempt_n: 1, outcome: 'http_error', status: 500, latency_ms: 1000, note: 'HTTP 500' },
    ]);
    // >4KB of corrupt fill after the valid line: the bounded read never
    // reaches back to it, so the text stays byte-identical.
    appendFileSync(sidecarPath(), 'NOT JSON{{{\n'.repeat(400), 'utf8');
    const capped = await defaultTranscribe(audio, 'groq,openai,deepgram', process.env, process.cwd(), timedOutRun, 600_000);
    assert.equal(capped.error, TIMEOUT_BASE);

    // ...while a valid line inside the window is still found.
    await writeRecords(audio, [
      { ts: 't', provider: 'deepgram', attempt_n: 1, outcome: 'timeout', status: null, latency_ms: 59000, note: 'timeout' },
    ]);
    const tailed = await defaultTranscribe(audio, 'groq,openai,deepgram', process.env, process.cwd(), timedOutRun, 600_000);
    assert.equal(tailed.error, `${TIMEOUT_BASE}; last: deepgram 59.0s x1 timeout`);
  });

  it('unparseable output carries the tail when the sidecar exists, else stays unchanged', async () => {
    const audio = audioPath();
    async function unparseableRun() {
      return { stdout: 'garbage', stderr: 'boom-stderr', code: 1 };
    }
    const bare = await defaultTranscribe(audio, 'groq,openai,deepgram', process.env, process.cwd(), unparseableRun);
    assert.equal(bare.error, 'unparseable transcribe_voice.py output: boom-stderr');

    writeFileSync(
      sidecarPath(),
      JSON.stringify({ ts: 't', provider: 'openai', attempt_n: 1, outcome: 'timeout', status: null, latency_ms: 300100, note: 'timeout' }) + '\n',
      'utf8'
    );
    const tailed = await defaultTranscribe(audio, 'groq,openai,deepgram', process.env, process.cwd(), unparseableRun);
    assert.equal(tailed.error, 'unparseable transcribe_voice.py output: boom-stderr; last: openai 300.1s x1 timeout');
  });

  it('a non-English retry line (outcome ok) is never reported as the stalled provider', async () => {
    const audio = audioPath();
    await writeRecords(audio, [
      { ts: 't', provider: 'deepgram', attempt_n: 1, outcome: 'timeout', status: null, latency_ms: 59000, note: 'timeout' },
      {
        ts: 't', provider: 'groq', attempt_n: 1, outcome: 'ok', status: null, latency_ms: 900,
        note: 'non-english retry (whisper-large-v3): accepted', retry: 'non_english', model: 'whisper-large-v3',
      },
    ]);
    const tailed = await defaultTranscribe(audio, 'groq,openai,deepgram', process.env, process.cwd(), timedOutRun, 600_000);
    assert.equal(tailed.error, `${TIMEOUT_BASE}; last: deepgram 59.0s x1 timeout`);
  });

  it('the appended tail never exceeds ~120 chars', async () => {
    const audio = audioPath();
    writeFileSync(
      sidecarPath(),
      JSON.stringify({ provider: 'deepgram', status: 503, latency_ms: 59999, attempt_n: 12, note: 'x'.repeat(200) }) + '\n',
      'utf8'
    );
    const envelope = await defaultTranscribe(audio, 'groq,openai,deepgram', process.env, process.cwd(), timedOutRun, 600_000);
    const err = envelope.error ?? '';
    assert.ok(err.startsWith(TIMEOUT_BASE));
    assert.ok(err.length - TIMEOUT_BASE.length <= 120, `tail too long: ${err}`);
    assert.match(err, /deepgram http 503/);
  });
});
