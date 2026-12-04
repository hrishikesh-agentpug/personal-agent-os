import './test-env-guard.js';
import { describe, it, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, writeFileSync } from 'node:fs';
import { join, dirname } from 'node:path';
import Database from 'better-sqlite3';
import { createTempPaHome, cleanup } from './helpers.js';
import { resetTypeSafeClientState } from '../src/lib/typesafe-client.js';
import { voiceInboxLedgerPath } from '../src/lib/voice-inbox-ledger.js';
import {
  fallbackTypedRouteContext,
  handleReceived,
  readFallbackAppConfig,
  resolveTargetDetailed,
  runVoiceInboxFallback,
  type StuckTaskRow,
} from '../src/lib/maintenance/jobs/voice-inbox-fallback.js';
import type { RunScriptFn } from '../src/lib/voice-inbox-transcribe.js';
import type { TypedRouteOutcome } from '../src/lib/voice-inbox-typed-route-action.js';
import { buildVoiceRouteRetryMessage } from '../src/lib/voice-inbox-route-retry.js';
import { resolveVoiceInboxDefaultTopic } from '../src/lib/voice-inbox-routing-config.js';

// Unified routing brain phase E (spec §2.6): the received arm places ONLY
// through the shared placement action; the keyword-table/--create-topic arm
// is retired.

let tempDir: string;

const CFG = { inboxTopic: '-100123_900', keywordTopics: { invoice: '-100123_5' } };

beforeEach(async () => {
  tempDir = await createTempPaHome();
  delete process.env.PA_VOICE_INBOX_FALLBACK_DEFAULT_TOPIC;
});

afterEach(async () => {
  await cleanup(tempDir);
});

function baseTask(now: number, overrides: Partial<Pick<StuckTaskRow, 'request_text'>> = {}): StuckTaskRow {
  const createdAt = new Date(now - 7 * 60_000).toISOString();
  return {
    task_id: 'vi-0000000000d1',
    tenant_id: 't-1',
    state: 'received',
    request_text: overrides.request_text ?? 'pay the invoice please',
    transcript: null,
    routed_to: null,
    conversation_id: 'vi-0000000000d1',
    created_at: createdAt,
    updated_at: createdAt,
    // v19 device metadata (AI-404) — the arms under test build no injection
    // text, but the row type carries the columns its SELECT reads.
    device_os: null,
    device_install: null,
    device_timezone: null,
    device_locale: null,
  };
}

function makeRunScriptRecorder(code = 0): { fn: RunScriptFn; calls: Array<{ script: string; args: string[] }> } {
  const calls: Array<{ script: string; args: string[] }> = [];
  const fn: RunScriptFn = async (script, args) => {
    calls.push({ script, args });
    return { stdout: '', stderr: '', code };
  };
  return { fn, calls };
}

function buildMinimalLedger(path: string, task: StuckTaskRow): void {
  mkdirSync(dirname(path), { recursive: true });
  const db = new Database(path);
  try {
    db.exec(
      'CREATE TABLE tasks (task_id TEXT PRIMARY KEY, tenant_id TEXT, state TEXT, source TEXT, request_text TEXT, transcript TEXT, routed_to TEXT, conversation_id TEXT, feedback_about TEXT, worker_resource TEXT, created_at TEXT, updated_at TEXT, device_os TEXT, device_install TEXT, device_timezone TEXT, device_locale TEXT)'
    );
    db.prepare(
      `INSERT INTO tasks (task_id, tenant_id, state, source, request_text, transcript, routed_to, conversation_id, feedback_about, worker_resource, created_at, updated_at)
       VALUES (?, ?, ?, 'text', ?, NULL, NULL, ?, NULL, NULL, ?, ?)`
    ).run(task.task_id, task.tenant_id, task.state, task.request_text, task.conversation_id, task.created_at, task.updated_at);
  } finally {
    db.close();
  }
}

describe('voice-inbox-fallback: the received arm (unified routing brain phase E)', () => {
  it('FT1: placed → true, and runScript is never called by the arm itself', async () => {
    const now = Date.now();
    const { fn: runScript, calls } = makeRunScriptRecorder();
    const typedRouteFn = async (): Promise<TypedRouteOutcome> => ({
      kind: 'placed',
      action: { kind: 'route', topicKey: '-100123_5', reason: 'r', basis: 'keyword' },
      scriptExit: 0,
    });
    assert.equal(await handleReceived(baseTask(now), now, 'R', 'L', CFG, { runScript, typedRouteFn }), true);
    assert.equal(calls.length, 0);
  });

  it('FT2: the arm consults the placement action with NO typed-routing block (no keyword-table arm left)', async () => {
    const now = Date.now();
    const { fn: runScript, calls } = makeRunScriptRecorder();
    let typedCalls = 0;
    const typedRouteFn = async (): Promise<TypedRouteOutcome> => {
      typedCalls += 1;
      return { kind: 'escalated', why: 'no-inbox-topic' };
    };
    assert.equal(await handleReceived(baseTask(now), now, 'R', 'L', CFG, { runScript, typedRouteFn }), false);
    assert.equal(typedCalls, 1);
    assert.equal(calls.length, 0, 'no keyword-table route_task.py call');
  });

  it('FT3: claim-busy or raced leaves the task for the next pass', async () => {
    const now = Date.now();
    for (const outcome of [{ kind: 'claim-busy' as const }, { kind: 'raced' as const }]) {
      const { fn: runScript, calls } = makeRunScriptRecorder();
      const acted = await handleReceived(baseTask(now), now, 'R', 'L', CFG, { runScript, typedRouteFn: async () => outcome });
      assert.equal(acted, false);
      assert.equal(calls.length, 0);
    }
  });

  it('FT4: script-failed leaves the task for the next pass — no second placement engine runs', async () => {
    const now = Date.now();
    const { fn: runScript, calls } = makeRunScriptRecorder();
    const typedRouteFn = async (): Promise<TypedRouteOutcome> => ({
      kind: 'script-failed',
      action: { kind: 'route', topicKey: '-100123_5', reason: 'r', basis: 'keyword' },
      scriptExit: 1,
    });
    assert.equal(await handleReceived(baseTask(now), now, 'R', 'L', CFG, { runScript, typedRouteFn }), false);
    assert.equal(calls.length, 0);
  });

  it('FT5: end to end without TYPESAFE_API_KEY — no fetch and NO route_task spawn (WP-12: the default-place spawn arm died with the telegram route arm)', async () => {
    const now = Date.now();
    const task = baseTask(now, { request_text: 'book a doctor visit' });
    const ledgerPath = voiceInboxLedgerPath();
    buildMinimalLedger(ledgerPath, task);
    writeFileSync(
      join(tempDir, 'telegram-topic-names.json'),
      JSON.stringify({ '-100123': { '0': { name: 'general-knowledge' }, '5': { name: 'invoices' }, '900': { name: 'inbox' } } }),
      'utf8'
    );
    const { fn: runScript, calls } = makeRunScriptRecorder();
    delete process.env.TYPESAFE_API_KEY;
    resetTypeSafeClientState();
    const originalFetch = globalThis.fetch;
    let fetchCalls = 0;
    globalThis.fetch = (async () => {
      fetchCalls += 1;
      return new Response('', { status: 500 });
    }) as typeof fetch;
    try {
      await runVoiceInboxFallback(
        { now, everyMs: 300_000 },
        { nowFn: () => now, runScript, readConfigFn: () => CFG, ledgerPathFn: () => ledgerPath, repoRootFn: async () => 'R' }
      );
    } finally {
      globalThis.fetch = originalFetch;
      resetTypeSafeClientState();
    }
    // The telegram-shaped default-place spawn (--task/--topic/--reason/
    // --router-decline) died with the telegram route arm at WP-12: with no
    // brain configured, the fallback enqueues nothing to spawn — placement
    // rides the voice-inbox lane drain's own route queue, never a subprocess.
    assert.equal(fetchCalls, 0);
    assert.deepEqual(calls.map((c) => c.args), []);
  });

  it('FT6: readFallbackAppConfig ignores a voice_inbox_routing block', () => {
    writeFileSync(
      join(tempDir, 'config.yaml'),
      'voice_inbox:\n  inbox_topic: "-100123_900"\n  default_topic: "-100123_5"\nvoice_inbox_routing:\n  enabled: true\n',
      'utf8'
    );
    assert.deepEqual(readFallbackAppConfig(), { keywordTopics: {}, inboxTopic: '-100123_900', defaultTopic: '-100123_5' });
  });

  it('FT7: resolveTargetDetailed treats voice_inbox.default_topic as an override and the env wins over it', () => {
    const cfg = { inboxTopic: '-100123_900', keywordTopics: {}, defaultTopic: '-100123_5' };
    assert.deepEqual(resolveTargetDetailed('x', cfg), { topic: '-100123_5', basis: 'override' });
    process.env.PA_VOICE_INBOX_FALLBACK_DEFAULT_TOPIC = '-100123_7';
    assert.deepEqual(resolveTargetDetailed('x', cfg), { topic: '-100123_7', basis: 'override' });
  });

  // (FT7b/FT7c — the telegram-default rung and the channels passthrough — died with the bot at WP-12)

  it('FT8: buildVoiceRouteRetryMessage names the given default topic', () => {
    const base = { taskId: 'vi-x', topicKey: '-100123_900', requestText: 'x', repoRoot: 'R', topicNamesPath: 'T' };
    assert.ok(buildVoiceRouteRetryMessage({ ...base, defaultTopic: '-100123_5' }).includes('default topic -100123_5'));
    assert.ok(buildVoiceRouteRetryMessage(base).includes('default topic -100123_0'));
  });
});
