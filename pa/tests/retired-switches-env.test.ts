import './test-env-guard.js';

import { describe, it, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, dirname } from 'node:path';
import Database from 'better-sqlite3';
import { paHome } from '../src/paths.js';
import { resolveCeiling, _resetForTest as resetSlots } from '../src/lib/dynamic-slots.js';
import { evaluatorTimeoutMultiplier } from '../src/worker-evaluator.js';
import { shouldUseCommitFastPath } from '../src/commands/run.js';
import { runConditionResumeWatch } from '../src/lib/maintenance/jobs/condition-resume-watch.js';
import { createVoiceInboxTranscribeDrain } from '../src/lib/voice-inbox-transcribe-drain.js';
import { runGlancePreCheck } from '../src/lib/model-router/glance.js';

// Retired env kill switches (retire-switches wave, 2026-12-01). Each case sets the
// OLD "off" value of a retired variable and asserts the new unconditional path.
// A retired variable is never read: the old value changes nothing.

const SWITCHES = [
  'PA_DYNAMIC_SLOTS',
  'PA_MAX_CONCURRENT_WORKERS',
  'PA_COMMIT_FASTPATH',
  'CONDITION_RESUME_WATCH',
  'PA_VOICE_INBOX_TRANSCRIBE_DRAIN',
  'PA_GLANCE',
];
const saved: Record<string, string | undefined> = {};
const tempDirs: string[] = [];

function temp(prefix: string): string {
  const d = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(d);
  return d;
}

beforeEach(() => {
  for (const k of SWITCHES) saved[k] = process.env[k];
  resetSlots();
});

afterEach(() => {
  for (const k of SWITCHES) {
    if (saved[k] === undefined) delete process.env[k];
    else process.env[k] = saved[k];
  }
  resetSlots();
  while (tempDirs.length) rmSync(tempDirs.pop()!, { recursive: true, force: true });
});

describe('retired env switches stay inert', () => {
  it('RB1 PA_DYNAMIC_SLOTS=0 still derives the ceiling', () => {
    process.env.PA_DYNAMIC_SLOTS = '0';
    delete process.env.PA_MAX_CONCURRENT_WORKERS;
    assert.equal(resolveCeiling().origin, 'derived');
  });

  it('RB2 PA_DYNAMIC_SLOTS=0 still scales the evaluator timeout under pressure', () => {
    process.env.PA_DYNAMIC_SLOTS = '0';
    assert.ok(
      evaluatorTimeoutMultiplier({ physFreeMb: 1, cpuPct: 99, diskQueue: 0, sampledAtMs: Date.now() }) > 1,
    );
  });

  it('RB3 PA_COMMIT_FASTPATH=0 still takes the commit fast path', () => {
    process.env.PA_COMMIT_FASTPATH = '0';
    assert.equal(shouldUseCommitFastPath('commit', ['a.ts']), true);
  });

  it('RB5 CONDITION_RESUME_WATCH=0 still runs the job', async () => {
    process.env.CONDITION_RESUME_WATCH = '0';
    const dir = temp('rb5-');
    const r = await runConditionResumeWatch(
      { now: Date.parse('2026-10-18T12:00:00Z'), everyMs: 300_000 },
      { conditionResumeDirFn: () => dir, statePathFn: () => join(dir, 'state.json') },
    );
    assert.equal((r.detail as { skipped?: string } | undefined)?.skipped, undefined);
  });

  it('RB8 PA_VOICE_INBOX_TRANSCRIBE_DRAIN=0 still scans its candidate', async () => {
    process.env.PA_VOICE_INBOX_TRANSCRIBE_DRAIN = '0';
    const drain = createVoiceInboxTranscribeDrain({
      nowFn: () => Date.now(),
      scanMinIntervalMs: 0,
      attemptDeadlineMs: 1_000,
      setTimeoutFn: () => 1 as any,
      clearTimeoutFn: () => {},
      readMarkersFn: () => ({ count: 0, newestMs: undefined }),
      selectCandidatesFn: () => [
        { task_id: 'vi-aaaaaaaaaaaa', tenant_id: 't-42', created_at: new Date().toISOString() },
      ],
      transcribeTaskFn: async () => new Promise(() => {}),
    });
    assert.equal(drain.kick(), 1);
    await new Promise((resolve) => setImmediate(resolve));
  });

  it('RB9 PA_GLANCE=0 still answers a status chase', async () => {
    process.env.PA_GLANCE = '0';
    const CONV = 'vi-glancetestconv01';
    const TENANT = 't-rb9';
    const dbPath = join(paHome(), 'voice-inbox', 'ledger.sqlite');
    mkdirSync(dirname(dbPath), { recursive: true });
    const db = new Database(dbPath);
    db.exec(`
      CREATE TABLE IF NOT EXISTS tenants (tenant_id TEXT PRIMARY KEY, telegram_user_id INTEGER NOT NULL UNIQUE, telegram_chat_id INTEGER NOT NULL, display_name TEXT, created_at TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS tasks (task_id TEXT PRIMARY KEY, tenant_id TEXT NOT NULL, source TEXT NOT NULL, transcript TEXT, request_text TEXT NOT NULL, state TEXT NOT NULL, routed_to TEXT, routing_reason TEXT, result_summary TEXT, result_short TEXT, created_at TEXT NOT NULL, updated_at TEXT NOT NULL, conversation_id TEXT NOT NULL DEFAULT '', worker_cli TEXT, worker_resource TEXT, steer_mode TEXT, retried_by TEXT);
      CREATE TABLE IF NOT EXISTS events (event_id INTEGER PRIMARY KEY AUTOINCREMENT, task_id TEXT NOT NULL, tenant_id TEXT NOT NULL, kind TEXT NOT NULL, summary TEXT, payload_json TEXT, ts TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS input_requests (request_id INTEGER PRIMARY KEY AUTOINCREMENT, task_id TEXT NOT NULL, tenant_id TEXT NOT NULL, prompt TEXT NOT NULL, status TEXT NOT NULL, created_at TEXT NOT NULL);
    `);
    db.prepare(
      `INSERT OR IGNORE INTO tenants (tenant_id, telegram_user_id, telegram_chat_id, display_name, created_at) VALUES (?, 999998, -100998, 'rb9', '2026-10-31T12:00:00Z')`,
    ).run(TENANT);
    const ins = db.prepare(
      `INSERT OR REPLACE INTO tasks (task_id, tenant_id, source, request_text, state, created_at, updated_at, conversation_id) VALUES (?, ?, 'text', ?, ?, '2026-10-31T12:00:00Z', '2026-10-31T12:00:00Z', ?)`,
    );
    ins.run('vi-ping0000rb9001', TENANT, 'status', 'received', CONV);
    ins.run('vi-run00000rb9001', TENANT, 'build the thing', 'running', CONV);
    db.prepare(
      `INSERT INTO events (task_id, tenant_id, kind, summary, ts) VALUES (?, ?, 'task.progress', ?, ?)`,
    ).run('vi-run00000rb9001', TENANT, 'Installing dependencies', '2026-10-31T12:05:00Z');
    db.close();
    const out = await runGlancePreCheck({ taskId: 'vi-ping0000rb9001', conversationId: CONV, requestText: "what's happening" });
    assert.notEqual(out, null);
  });
});
