// failover-worker-attribution WP-1 (2026-10-30): the voice-ledger stamp moved
// from the bot's thread-executor into pa core so all three realizers (Telegram
// threads, the human lane, PWA lanes) share ONE implementation. Ported V3 case
// plus the served-model stamp (D12) and its ordering guarantee (VS1).

import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import Database from 'better-sqlite3';
import {
  makeVoiceRunningStampHook,
  markVoiceTasksRunningInLedger,
  markVoiceTasksServedModel,
  voiceInboxWorkerScriptPath,
} from '../src/lib/voice-running-stamp.js';
import { voiceInboxFoldedTaskIds } from '../src/lib/voice-inbox-ledger.js';
import type { StampSpawnFn, VoiceLedgerResult } from '../src/lib/voice-running-stamp.js';

const TOPIC_KEY = '-1001234567890_5303';

function fakeSpawn(calls: Array<{ args: string[]; env?: NodeJS.ProcessEnv }>): StampSpawnFn {
  return ((_cmd: string, args: string[], options: { env?: NodeJS.ProcessEnv }) => {
    calls.push({ args, env: options.env });
    const handlers: Record<string, (...a: unknown[]) => void> = {};
    queueMicrotask(() => {
      handlers.data?.(JSON.stringify({ ok: true }) + String.fromCharCode(10));
      handlers.close?.(0);
    });
    return {
      stdout: { on: (_e: string, l: (...a: unknown[]) => void) => { handlers.data = l; } },
      stderr: { on: () => {} },
      on: (e: string, l: (...a: unknown[]) => void) => { if (e === 'close') handlers.close = l; },
      kill: () => {},
    };
  }) as unknown as StampSpawnFn;
}

const states = () => new Map([
  ['vi-111111111111', { state: 'routed', routedTo: TOPIC_KEY, workerDispatchId: null }],
  ['vi-222222222222', { state: 'running', routedTo: TOPIC_KEY, workerDispatchId: null }],
  ['vi-333333333333', { state: 'received', routedTo: null, workerDispatchId: null }],
  ['vi-444444444444', { state: 'done', routedTo: TOPIC_KEY, workerDispatchId: null }],
  ['vi-555555555555', { state: 'routed', routedTo: '-100999_77', workerDispatchId: null }],
]) as unknown as Map<string, any>;

const ALL = ['vi-111111111111', 'vi-222222222222', 'vi-333333333333', 'vi-444444444444', 'vi-555555555555'];

describe('voice-running-stamp (pa core)', () => {
  it('V3 (ported): the stamp touches routed/running tasks only, via task_telemetry.py start with the PA_WORKER_* identity env', async () => {
    const calls: Array<{ args: string[]; env?: NodeJS.ProcessEnv }> = [];
    const res = await markVoiceTasksRunningInLedger(
      ALL,
      { resource: 'topic-x-th1', dispatchId: 'abc123def456', worker: 'codex', topicKey: TOPIC_KEY, env: { PA_WORKER_MODEL: 'opus-x', PA_ROUTING_DECISION: 'router' } },
      { pythonCmd: 'py', scriptPath: 't.py', spawnFn: fakeSpawn(calls), readVoiceTaskStates: states },
    );
    assert.deepEqual(res.map((r) => r.taskId), ['vi-111111111111', 'vi-222222222222'],
      'received, done and a task routed to ANOTHER topic are never stamped');
    assert.deepEqual(calls.map((c) => c.args), [
      ['t.py', 'start', '--task', 'vi-111111111111'],
      ['t.py', 'start', '--task', 'vi-222222222222'],
    ]);
    assert.equal(calls[0].env?.PA_WORKER_DISPATCH_ID, 'abc123def456');
    assert.equal(calls[0].env?.PA_WORKER_RESOURCE, 'topic-x-th1');
    assert.equal(calls[0].env?.PA_WORKER_CLI, 'codex');
    assert.equal(calls[0].env?.PA_WORKER_MODEL, 'opus-x');
    assert.equal(calls[0].env?.PA_ROUTING_DECISION, 'router');
  });

  it('VS2: markVoiceTasksServedModel touches only owned RUNNING rows with argv served-model --task <id> --model <m>', async () => {
    const calls: Array<{ args: string[]; env?: NodeJS.ProcessEnv }> = [];
    const res = await markVoiceTasksServedModel(
      ALL,
      { resource: 'topic-x-th1', dispatchId: 'abc123def456', worker: 'zclaude', topicKey: TOPIC_KEY, model: 'glm-5.3-flash[1m]' },
      { pythonCmd: 'py', scriptPath: 't.py', spawnFn: fakeSpawn(calls), readVoiceTaskStates: states },
    );
    assert.deepEqual(res.map((r) => r.taskId), ['vi-222222222222'], 'routed rows are not served-stamped; only owned running rows');
    assert.deepEqual(calls.map((c) => c.args), [['t.py', 'served-model', '--task', 'vi-222222222222', '--model', 'glm-5.3-flash[1m]']]);
    assert.equal(calls[0].env?.PA_WORKER_RESOURCE, 'topic-x-th1');
    assert.equal(calls[0].env?.PA_WORKER_DISPATCH_ID, 'abc123def456');
    assert.equal(calls[0].env?.PA_WORKER_CLI, 'zclaude');
  });

  it('VS1: served() queues AFTER the hop-start stamp and BEFORE the next hop start stamp (one chain)', async () => {
    const order: string[] = [];
    const slow = (label: string) => async (): Promise<VoiceLedgerResult[]> => {
      await new Promise((r) => setTimeout(r, label === 'start:d1' ? 30 : 1));
      order.push(label);
      return [];
    };
    const hook = makeVoiceRunningStampHook(
      ['vi-111111111111'], 'res', TOPIC_KEY,
      async (_ids, stamp) => slow(`start:${stamp.dispatchId}`)(),
      async (_ids, stamp) => slow(`served:${stamp.dispatchId}:${stamp.model}`)(),
    );
    hook({ phase: 'starting', at: 1, worker: 'agy', dispatchId: 'd1' });
    hook.served('m-1', { worker: 'agy', dispatchId: 'd1' });
    hook({ phase: 'starting', at: 2, worker: 'zclaude', dispatchId: 'd2' });
    await hook.pending();
    assert.deepEqual(order, ['start:d1', 'served:d1:m-1', 'start:d2']);
  });

  it('VS3: an empty / non-string model, or no task ids, spawns nothing', async () => {
    let served = 0;
    const hook = makeVoiceRunningStampHook(['vi-111111111111'], 'res', TOPIC_KEY, async () => [], async () => { served += 1; return []; });
    hook.served('', { worker: 'agy', dispatchId: 'd1' });
    hook.served(undefined as unknown as string, { worker: 'agy', dispatchId: 'd1' });
    await hook.pending();
    assert.equal(served, 0);
    const none = makeVoiceRunningStampHook([], 'res', TOPIC_KEY, async () => [], async () => { served += 1; return []; });
    none.served('m', { worker: 'agy', dispatchId: 'd1' });
    await none.pending();
    assert.equal(served, 0);
    const calls: Array<{ args: string[] }> = [];
    const res = await markVoiceTasksServedModel(['vi-222222222222'], { resource: 'r', dispatchId: 'd', topicKey: TOPIC_KEY, model: '' }, { scriptPath: 't.py', spawnFn: fakeSpawn(calls as any), readVoiceTaskStates: states });
    assert.deepEqual(res, []);
    assert.equal(calls.length, 0);
  });

  it('V6/V7 regression (2026-11-01): an outer pa-run dispatch env never leaks into the hop stamp — omission NULLs, stamp.env wins (D12)', async () => {
    const savedKeys = ['PA_WORKER_MODEL', 'PA_WORKER_EFFORT', 'PA_ROUTING_DECISION'] as const;
    const saved = savedKeys.map((k) => [k, process.env[k]] as const);
    process.env.PA_WORKER_MODEL = 'outer-leak';
    process.env.PA_WORKER_EFFORT = 'high';
    process.env.PA_ROUTING_DECISION = 'outer-router';
    try {
      // Unpinned hop: stamp.env OMITS the provenance keys — the child env must not
      // inherit them from the outer dispatch; absent == NULL in task_telemetry.py.
      const unpinned: Array<{ args: string[]; env?: NodeJS.ProcessEnv }> = [];
      await markVoiceTasksRunningInLedger(
        ['vi-222222222222'],
        { resource: 'topic-x-th1', dispatchId: 'abc123def456', topicKey: TOPIC_KEY },
        { pythonCmd: 'py', scriptPath: 't.py', spawnFn: fakeSpawn(unpinned), readVoiceTaskStates: states },
      );
      assert.notEqual(unpinned[0].env, undefined, 'the spawn still carries an explicit env');
      assert.equal(unpinned[0].env?.PA_WORKER_MODEL, undefined, 'unpinned hop must not inherit the outer PA_WORKER_MODEL');
      assert.equal(unpinned[0].env?.PA_WORKER_EFFORT, undefined, 'unpinned hop must not inherit the outer PA_WORKER_EFFORT');
      assert.equal(unpinned[0].env?.PA_WORKER_CLI, undefined, 'no worker -> no PA_WORKER_CLI');
      assert.equal(Object.keys(unpinned[0].env ?? {}).some((k) => k.startsWith('PA_ROUTING_')), false,
        'no PA_ROUTING_* key survives the base-env strip');

      // Pinned hop: stamp.env PROVIDES the model — it wins over the outer value
      // (last-writer-wins), and the explicit worker write still applies.
      const pinned: Array<{ args: string[]; env?: NodeJS.ProcessEnv }> = [];
      await markVoiceTasksRunningInLedger(
        ['vi-222222222222'],
        { resource: 'topic-x-th1', dispatchId: 'def456abc123', worker: 'codex', topicKey: TOPIC_KEY, env: { PA_WORKER_MODEL: 'hop-model', PA_WORKER_EFFORT: 'medium' } },
        { pythonCmd: 'py', scriptPath: 't.py', spawnFn: fakeSpawn(pinned), readVoiceTaskStates: states },
      );
      assert.equal(pinned[0].env?.PA_WORKER_MODEL, 'hop-model', 'stamp.env beats the inherited outer value');
      assert.equal(pinned[0].env?.PA_WORKER_EFFORT, 'medium');
      assert.equal(pinned[0].env?.PA_WORKER_CLI, 'codex');
    } finally {
      for (const [k, v] of saved) {
        if (v === undefined) delete process.env[k];
        else process.env[k] = v;
      }
    }
  });

  it('VS4 (WP-FOLD): a fold-consumed task is NEVER stamped running — its work rides the carrier dispatch', async () => {
    const calls: Array<{ args: string[]; env?: NodeJS.ProcessEnv }> = [];
    // The folded steer has no dispatch of its own (vi-f0ed8aa4344c): the
    // carrier's run serves it, so the bot's id sweep must not stamp it.
    const foldedIds = new Set(['vi-111111111111']);
    const res = await markVoiceTasksRunningInLedger(
      ALL,
      { resource: 'topic-x-th1', dispatchId: 'abc123def456', worker: 'codex', topicKey: TOPIC_KEY },
      { pythonCmd: 'py', scriptPath: 't.py', spawnFn: fakeSpawn(calls), readVoiceTaskStates: states, readFoldedTaskIds: () => foldedIds } as never,
    );
    assert.deepEqual(res.map((r) => r.taskId), ['vi-222222222222'],
      'the fold-consumed routed task is skipped; the plain routed task still stamps');
    assert.deepEqual(calls.map((c) => c.args), [['t.py', 'start', '--task', 'vi-222222222222']]);
  });

  it('VS4b (WP-FOLD): the real reader finds the fold-note marker the drain writes (real producer shape)', async () => {
    const savedHome = process.env.PA_HOME;
    const home = mkdtempSync(join(tmpdir(), 'voice-running-stamp-fold-'));
    process.env.PA_HOME = home;
    try {
      mkdirSync(join(home, 'voice-inbox'), { recursive: true });
      const db = new Database(join(home, 'voice-inbox', 'ledger.sqlite'));
      db.exec(`CREATE TABLE events (
        event_id INTEGER PRIMARY KEY AUTOINCREMENT, tenant_id TEXT, task_id TEXT,
        ref_id TEXT, kind TEXT, summary TEXT, payload_json TEXT, ts TEXT)`);
      const insert = db.prepare(
        "INSERT INTO events (tenant_id, task_id, ref_id, kind, summary, payload_json, ts) VALUES (?,?,?,?,?,?,?)");
      // Real producer shapes: fold-note (WP-FOLD) on one task, the queued
      // outcome marker (task_steer.py outcome) on another, a step row on a third.
      insert.run('t', 'vi-111111111111', 's-0000000000aa', 'task.progress', 'Folded into the running work on this thread — its answer arrives with that turn.', JSON.stringify({ step: 'Folded into the running work on this thread — its answer arrives with that turn.', steer_outcome: 'folded-before-start' }), '2026-11-10T12:00:00.000Z');
      insert.run('t', 'vi-222222222222', 's-0000000000bb', 'task.progress', 'Waiting for the current task — next up', JSON.stringify({ steer_outcome: 'queued' }), '2026-11-10T12:00:00.000Z');
      insert.run('t', 'vi-333333333333', 's-0000000000cc', 'task.progress', null, JSON.stringify({ step: 'Working on it.' }), '2026-11-10T12:00:00.000Z');
      db.close();
      const folded = voiceInboxFoldedTaskIds(['vi-111111111111', 'vi-222222222222', 'vi-333333333333', 'vi-444444444444']);
      assert.deepEqual([...folded].sort(), ['vi-111111111111'],
        'only the fold-note marker marks a task fold-consumed; queued/step markers do not');
    } finally {
      if (savedHome === undefined) delete process.env.PA_HOME;
      else process.env.PA_HOME = savedHome;
      rmSync(home, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
    }
  });

  it('voiceInboxWorkerScriptPath finds the real task_telemetry.py in this checkout', () => {
    const p = voiceInboxWorkerScriptPath('task_telemetry.py');
    assert.ok(p && p.endsWith('task_telemetry.py'), String(p));
    assert.equal(voiceInboxWorkerScriptPath('no-such-script.py'), undefined);
  });
});
