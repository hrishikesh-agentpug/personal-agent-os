/**
 * WP-S0 steer-loss capture (2026-11-10, glance-steer-fixes wave): the
 * route-script failure line carries both output tails, the carrier self-heal
 * logs the stored steer mode + what the destination queue already held, and
 * the ledger readers expose `steer_mode`. On top of the S0 logging, WP-S1p
 * pins the self-heal skip-row contract (C4): a destination queue that already
 * holds a PENDING steer line means the task is delivered — no rescue carrier
 * is appended over it, and the skip log row names the reason
 * (`dest-line-pending`) with the steer mode and the held line kinds.
 * NOTE: the PA_HOME statements MUST stay above the pa imports — tsc's CJS emit
 * keeps require() calls in source order (same pattern as glance-precheck).
 */
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { mkdtempSync } from 'node:fs';
const HOME = mkdtempSync(join(tmpdir(), 'steer-loss-capture-'));
process.env.PA_HOME = HOME;

import { describe, it, after } from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, readFileSync, writeFileSync, existsSync, rmSync } from 'node:fs';
import Database from 'better-sqlite3';
import { flushLog } from '../src/lib/log.js';
import type { RunScriptFn } from '../src/lib/voice-inbox-transcribe.js';
import type { TopicRegistryEntry } from '../src/lib/topic-registry.js';
import * as typedRoute from '../src/lib/voice-inbox-typed-route-action.js';
import {
  routeVoiceInboxTaskTyped,
  type RouteClaim,
  type TypedRouteContext,
  type TypedRouteDeps,
  type TypedRouteTaskRow,
} from '../src/lib/voice-inbox-typed-route-action.js';
import {
  createRouteQueueDrain,
  ROUTE_QUEUE_FILENAME,
  VOICE_INBOX_ENTRY_PREFIX,
  _resetHeldLogForTest,
  type DrainRouteQueueOpts,
  type RouteQueueEntry,
} from '../src/lib/route-queue-drain.js';
import * as ledger from '../src/lib/voice-inbox-ledger.js';

const REGISTRY: TopicRegistryEntry[] = [
  { chatId: '-100123', threadId: 0, key: '-100123_0', name: 'general-knowledge', description: 'Anything that fits nowhere else', legacyString: false },
  { chatId: '-100123', threadId: 5, key: '-100123_5', name: 'health', description: 'Doctor visits and medicines', legacyString: false },
];

const CTX: TypedRouteContext = {
  caller: 'test',
  repoRoot: 'R',
  ledgerPath: 'L',
  fileConfig: { keywordTopics: {}, inboxTopic: '-100123_5' },
};

const ROW: TypedRouteTaskRow = {
  task_id: 'vi-111111111111',
  tenant_id: 't-1',
  state: 'received',
  source: 'text',
  request_text: 'book a doctor visit',
  transcript: null,
  conversation_id: 'vi-111111111111',
  feedback_about: null,
};

function claimRecorder(): () => Promise<RouteClaim | null> {
  return async () => ({ release: async () => {} });
}

function floorDeps(runScript: RunScriptFn): TypedRouteDeps {
  return {
    claimFn: claimRecorder(),
    readTaskFn: () => ROW,
    readRegistryFn: () => REGISTRY,
    conversationTopicFn: () => null,
    askFn: async () => ({ ok: false, error: 'no-key', latencyMs: 0, retries: 0 }),
    routeWorkItemFn: async () => undefined,
    runScript,
  };
}

async function logRows(): Promise<Record<string, unknown>[]> {
  await flushLog();
  const p = join(HOME, 'app.log.jsonl');
  if (!existsSync(p)) return [];
  return readFileSync(p, 'utf8')
    .split('\n')
    .filter(Boolean)
    .map((l) => JSON.parse(l) as Record<string, unknown>);
}

after(async () => {
  await flushLog();
  rmSync(HOME, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
});

describe('steer-loss capture: script failure tails (WP-S0)', () => {
  it('C1: typed-route-script-failed carries stdout + stderr tails, timedOut, scriptExit and durationMs', async () => {
    const run: RunScriptFn = async () => ({
      code: 1,
      stdout: '{"ok": false, "error": "route entry for vi-111111111111 continues a conversation with prior turns but carries no briefing block"}\n',
      stderr: 'Traceback (most recent call last):\n  boom\n',
    });
    const outcome = await routeVoiceInboxTaskTyped('vi-111111111111', CTX, floorDeps(run));
    assert.equal(outcome.kind, 'script-failed');
    const rows = (await logRows()).filter((r) => r.action === 'typed-route-script-failed' && r.taskId === 'vi-111111111111');
    assert.equal(rows.length, 1);
    assert.match(String(rows[0].stdoutTail), /carries no briefing block/);
    assert.match(String(rows[0].stderrTail), /Traceback/);
    assert.equal(rows[0].timedOut, false);
    assert.equal(rows[0].scriptExit, 1);
    assert.equal(typeof rows[0].durationMs, 'number');
  });

  it('C2: the tails are redacted and bounded', async () => {
    const run: RunScriptFn = async () => ({
      code: 1,
      // The token STRADDLES the 600-char boundary: 574 chars + 1 space follow it, so the
      // tail window starts 25 chars before the token's end. Cut-then-redact would keep
      // a bare run of 25 'A' (no 'ghp_' prefix left, so no pattern matches) and leak it.
      stdout: 'x'.repeat(5000) + ' ghp_' + 'A'.repeat(36) + ' ' + 'y'.repeat(574),
      stderr: '',
    });
    const ROW2 = { ...ROW, task_id: 'vi-222222222222', conversation_id: 'vi-222222222222' };
    const deps = { ...floorDeps(run), readTaskFn: () => ROW2 };
    await routeVoiceInboxTaskTyped('vi-222222222222', CTX, deps);
    const rows = (await logRows()).filter((r) => r.action === 'typed-route-script-failed' && r.taskId === 'vi-222222222222');
    assert.equal(rows.length, 1);
    assert.equal(typeof rows[0].stdoutTail, 'string', 'stdoutTail missing');
    const tail = String(rows[0].stdoutTail);
    assert.ok(tail.length > 0 && tail.length <= 600, `tail length ${tail.length}`);
    assert.ok(!tail.includes('ghp_'), 'secret prefix leaked into the tail');
    assert.ok(!/A{5,}/.test(tail), 'a fragment of the secret leaked into the tail (cut before redact)');
  });

  it('C3: scriptFailureTails has the fixed shape', () => {
    const fn = (typedRoute as Record<string, unknown>).scriptFailureTails as
      | ((r: { stdout?: string; stderr?: string; timedOut?: boolean }) => unknown)
      | undefined;
    assert.equal(typeof fn, 'function', 'scriptFailureTails is not exported');
    assert.deepEqual(fn!({ stdout: 'a', stderr: 'b', timedOut: true }), { stdoutTail: 'a', stderrTail: 'b', timedOut: true });
    assert.deepEqual(fn!({}), { stdoutTail: '', stderrTail: '', timedOut: false });
  });
});

describe('steer-loss capture: carrier self-heal logging (WP-S0)', () => {
  const sleepless = <T>(v: T) => v;

  function markerEntry(taskId: string, qId: string): RouteQueueEntry {
    return {
      q_id: qId,
      ts: new Date().toISOString(),
      task_id: taskId,
      tenant_id: 't',
      chat_id: -100123,
      thread_id: 5,
      text: `${VOICE_INBOX_ENTRY_PREFIX}${taskId}] awaiting placement`,
      ref_id: 's-eeeeeeeeeeee',
    };
  }

  async function runSelfHeal(taskId: string, qId: string, steerMode: string | null, destLines: string[]): Promise<string> {
    const vdir = join(HOME, 'voice-inbox');
    mkdirSync(vdir, { recursive: true });
    const destPath = join(vdir, ROUTE_QUEUE_FILENAME);
    const prev = existsSync(destPath) ? readFileSync(destPath, 'utf8') : '';
    writeFileSync(destPath, prev + destLines.map((l) => l + '\n').join(''), 'utf8');
    const qPath = join(HOME, `q-${taskId}.jsonl`);
    writeFileSync(qPath, JSON.stringify(markerEntry(taskId, qId)) + '\n', 'utf8');
    _resetHeldLogForTest();
    const drain = createRouteQueueDrain({
      injectFn: () => {},
      channelPolicy: { own: 'telegram' },
      taskStatesFn: (ids: string[]) => new Map(ids.map((id) => [id, { state: 'routed' }])),
      typedRouteFn: () => 'hold',
      routedMarkerHoldMaxMs: 0,
      readTaskRowFn: async () => ({
        routed_to: '-100123_5',
        tenant_id: 't',
        request_text: 'do the thing',
        conversation_id: 'conv-1',
        continuation_has_history: false,
        device_os: null,
        device_install: null,
        device_timezone: null,
        device_locale: null,
        steer_mode: steerMode,
      }),
      composeCarrierEntryFn: () => 'carrier text',
      destinationThreadProbeFn: async () => false,
    } as DrainRouteQueueOpts);
    await drain(qPath);
    return readFileSync(destPath, 'utf8');
  }

  it('C4: a pending steer line means delivered — no rescue carrier, the skip row names it', async () => {
    const taskId = 'vi-aaaaaaaaaaa1';
    const steerLine = JSON.stringify({ q_id: 'rq-steer00000001', ts: new Date().toISOString(), task_id: taskId, kind: 'steer', text: 'redirect' });
    const dest = await runSelfHeal(taskId, 'rq-aa01aa01aa01', 'interrupt', [steerLine]);
    assert.doesNotMatch(dest, /carrier text/, 'a rescue carrier was appended over a pending steer line');
    const rows = (await logRows()).filter((r) => r.task_id === taskId);
    const skip = rows.filter((r) => r.message === 'carrier self-heal skipped: the task is already delivered');
    assert.equal(skip.length, 1);
    assert.equal(skip[0].reason, 'dest-line-pending');
    assert.equal(skip[0].steerMode, 'interrupt');
    assert.equal(skip[0].destHadTaskLine, true);
    assert.deepEqual(skip[0].destTaskLineKinds, ['steer']);
    assert.equal(rows.filter((r) => r.message === 'carrier self-heal: appended missing carrier entry to destination queue').length, 0);
    assert.equal(rows.filter((r) => r.message === 'carrier self-heal rebuilt a steer task as a plain route entry').length, 0);
  });

  it('C5: no steer mode logs null/false/[] and no warn', async () => {
    const taskId = 'vi-aaaaaaaaaaa2';
    const dest = await runSelfHeal(taskId, 'rq-aa02aa02aa02', null, []);
    assert.match(dest, /carrier text/);
    const rows = (await logRows()).filter((r) => r.task_id === taskId);
    const info = rows.filter((r) => r.message === 'carrier self-heal: appended missing carrier entry to destination queue');
    assert.equal(info.length, 1);
    assert.equal(info[0].steerMode, null);
    assert.equal(info[0].destHadTaskLine, false);
    assert.deepEqual(info[0].destTaskLineKinds, []);
    assert.equal(rows.filter((r) => r.message === 'carrier self-heal rebuilt a steer task as a plain route entry').length, 0);
    void sleepless;
  });
});

describe('steer-loss capture: ledger readers carry the steer mode (WP-S0)', () => {
  function makeLedger(path: string, withSteer: boolean, rows: Array<[string, string | null, string | null]>): void {
    mkdirSync(join(path, '..'), { recursive: true });
    const db = new Database(path);
    db.exec('DROP TABLE IF EXISTS tasks');
    db.exec(
      `CREATE TABLE tasks (task_id TEXT PRIMARY KEY, routed_to TEXT, tenant_id TEXT, request_text TEXT, conversation_id TEXT,
        device_os TEXT, device_install TEXT, device_timezone TEXT, device_locale TEXT${withSteer ? ', steer_mode TEXT' : ''})`
    );
    for (const [id, routedTo, steer] of rows) {
      if (withSteer) {
        db.prepare(`INSERT INTO tasks (task_id, routed_to, tenant_id, request_text, conversation_id, steer_mode) VALUES (?,?,?,?,?,?)`).run(id, routedTo, 't', 'x', 'c', steer);
      } else {
        db.prepare(`INSERT INTO tasks (task_id, routed_to, tenant_id, request_text, conversation_id) VALUES (?,?,?,?,?)`).run(id, routedTo, 't', 'x', 'c');
      }
    }
    db.close();
  }

  it('C7: voiceInboxTaskRow returns steer_mode, and null when the column is absent', () => {
    const lp = join(HOME, 'voice-inbox', 'ledger.sqlite');
    makeLedger(lp, true, [['vi-ccccccccccc1', '-100123_5', 'interrupt']]);
    const row = ledger.voiceInboxTaskRow('vi-ccccccccccc1');
    assert.ok(row);
    assert.equal(row!.routed_to, '-100123_5');
    assert.equal((row as unknown as Record<string, unknown>).steer_mode, 'interrupt');
    makeLedger(lp, false, [['vi-ccccccccccc1', '-100123_5', null]]);
    const row2 = ledger.voiceInboxTaskRow('vi-ccccccccccc1');
    assert.ok(row2);
    assert.equal(row2!.routed_to, '-100123_5');
    assert.equal((row2 as unknown as Record<string, unknown>).steer_mode, null);
  });

  it('C6: voiceInboxTaskSteerMode is read-only and fail-open', () => {
    const fn = (ledger as Record<string, unknown>).voiceInboxTaskSteerMode as
      | ((id: string, path?: string) => string | null)
      | undefined;
    assert.equal(typeof fn, 'function', 'voiceInboxTaskSteerMode is not exported');
    const lp = join(HOME, 'voice-inbox', 'ledger-c6.sqlite');
    makeLedger(lp, true, [['vi-bbbbbbbbbbb1', null, 'queue']]);
    assert.equal(fn!('vi-bbbbbbbbbbb1', lp), 'queue');
    assert.equal(fn!('vi-bbbbbbbbbbb2', lp), null);
    const lp2 = join(HOME, 'voice-inbox', 'ledger-c6-nocol.sqlite');
    makeLedger(lp2, false, [['vi-bbbbbbbbbbb1', null, null]]);
    assert.equal(fn!('vi-bbbbbbbbbbb1', lp2), null);
    assert.equal(fn!('vi-bbbbbbbbbbb1', join(HOME, 'does-not-exist.sqlite')), null);
  });
});
