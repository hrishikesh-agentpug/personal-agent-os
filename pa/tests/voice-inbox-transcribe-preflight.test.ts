import './test-env-guard.js';
import { describe, it, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { spawnSync } from 'node:child_process';
import { resolvePythonCommand } from '../src/lib/python.js';
import Database from 'better-sqlite3';
import { createTempPaHome, cleanup } from './helpers.js';
import { voiceInboxLedgerPath } from '../src/lib/voice-inbox-ledger.js';
import {
  probeInterpreter,
  transcribeVoiceInboxTask,
  acquireTranscribeClaim,
  type TranscribeTaskContext,
} from '../src/lib/voice-inbox-transcribe.js';

let tempDir: string;
beforeEach(async () => {
  tempDir = await createTempPaHome();
});
afterEach(async () => {
  await cleanup(tempDir);
});

class FakeChild extends EventEmitter {
  pid: number | undefined = 4242;
  stderr = Object.assign(new EventEmitter(), { setEncoding: () => undefined });
}

function fakeSpawn(child: FakeChild): any {
  return () => child;
}

describe('probeInterpreter', () => {
  it('a child that never exits resolves hung within the timeout and the tree is killed', async () => {
    // Fails without the feature: probeInterpreter does not exist.
    const killed: number[] = [];
    const t0 = Date.now();
    const result = await probeInterpreter('python', 150, fakeSpawn(new FakeChild()), (pid) => killed.push(pid));
    assert.equal(result.ok, false);
    assert.equal((result as { reason: string }).reason, 'hung');
    assert.ok(Date.now() - t0 < 2000, 'must resolve at the cap, not wait for the child');
    assert.deepEqual(killed, [4242]);
    assert.match((result as { detail: string }).detail, /-c "print\(1\)" produced no exit within 150 ms/);
  });

  it('exit 0 is ok and nothing is killed', async () => {
    const child = new FakeChild();
    const killed: number[] = [];
    const p = probeInterpreter('python', 5000, fakeSpawn(child), (pid) => killed.push(pid));
    child.emit('close', 0);
    assert.deepEqual(await p, { ok: true });
    assert.deepEqual(killed, []);
  });

  it('a nonzero exit reports nonzero with the stderr tail', async () => {
    const child = new FakeChild();
    const p = probeInterpreter('python', 5000, fakeSpawn(child), () => undefined);
    child.stderr.emit('data', 'bad things');
    child.emit('close', 3);
    const r = await p;
    assert.equal(r.ok, false);
    assert.equal((r as { reason: string }).reason, 'nonzero');
    assert.match((r as { detail: string }).detail, /exit 3: bad things/);
  });

  it('an error event reports spawn-failed', async () => {
    const child = new FakeChild();
    const p = probeInterpreter('nope', 5000, fakeSpawn(child), () => undefined);
    child.emit('error', new Error('ENOENT'));
    const r = await p;
    assert.equal(r.ok, false);
    assert.equal((r as { reason: string }).reason, 'spawn-failed');
    assert.match((r as { detail: string }).detail, /ENOENT/);
  });

  it('a synchronous spawn throw is spawn-failed, never a rejection', async () => {
    const r = await probeInterpreter('x', 5000, (() => {
      throw new Error('sync boom');
    }) as any);
    assert.equal(r.ok, false);
    assert.equal((r as { reason: string }).reason, 'spawn-failed');
  });

  it('real interpreter from the resolver is ok (real spawn, no fakes)', async (t) => {
    const python = resolvePythonCommand();
    const present = spawnSync(python, ['--version'], { stdio: 'ignore', timeout: 15_000, windowsHide: true });
    if (present.error || present.status !== 0) {
      t.skip(`no usable interpreter (${python}) on this host`);
      return;
    }
    const r = await probeInterpreter(python, 20_000);
    assert.deepEqual(r, { ok: true });
  });
});

describe('transcribeVoiceInboxTask: interpreter preflight', () => {
  function makeLedger(taskId: string, tenantId: string, createdAtIso: string): void {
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

  it('a hung interpreter skips the real transcribe and records a non-terminal infra attempt', async () => {
    // Fails without the feature: transcribeFn would be called (it throws below).
    const now = Date.now();
    const taskId = 'vi-ffffffffff01';
    const createdAt = new Date(now).toISOString();
    makeLedger(taskId, 't-pre', createdAt);
    const ctx: TranscribeTaskContext = {
      caller: 'voice-inbox-transcribe-drain',
      now,
      repoRoot: process.cwd(),
      ledgerPath: voiceInboxLedgerPath(),
      infraMaxAttempts: 8,
      infraWindowMs: 180 * 60_000,
    };
    const events: Array<{ kind: string; payload: { reason: string; code: string } }> = [];
    const probed: string[] = [];
    const outcome = await transcribeVoiceInboxTask({ task_id: taskId, tenant_id: 't-pre', created_at: createdAt }, ctx, {
      runScript: async () => {
        throw new Error('must not run any script: the infra path writes the marker via the ledger');
      },
      transcribeFn: async () => {
        throw new Error('must not be called: interpreter preflight failed');
      },
      loadSecretsFn: async () => ({}),
      findAudioFileFn: () => join(tempDir, 'audio.wav'),
      fileSizeFn: () => 999_999,
      splitSegmentsFn: () => undefined,
      loadVoiceInboxModules: async () =>
        ({
          ledger: {
            appendEvent: (_db: unknown, _t: string, _id: string, kind: string, opts: { payload: any }) => {
              events.push({ kind, payload: opts.payload });
            },
          },
        }) as any,
      notifyFn: async () => ({ sent: true, suppressed: false }),
      claimFn: acquireTranscribeClaim,
      probeInterpreterFn: async (py) => {
        probed.push(py);
        return { ok: false, reason: 'hung', detail: 'did not exit' };
      },
    });

    assert.equal(outcome.kind, 'infra-marked');
    assert.equal(outcome.acted, true);
    assert.equal(probed.length, 1);
    assert.equal(events.length, 1);
    assert.equal(events[0].kind, 'task.failed');
    assert.equal(events[0].payload.code, 'infra');
    assert.match(events[0].payload.reason, /interpreter-hung: did not exit/);
  });
});
