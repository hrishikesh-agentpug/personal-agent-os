/**
 * Glance pre-check unit tests (brief 01-glance-core, 2026-10-31; brief 04-glance-v2).
 * SAFE VERSION:
 * These tests run against a throwaway PA_HOME so no production data is touched,
 * and use an in-process mock HTTP server for the TypeSafe seam (TYPESAFE_BASE_URL)
 * to test confidence floors, verdict mapping, writer fallbacks, and transcript tail.
 * NOTE: the statements below MUST stay above the glance import — tsc's CJS
 * emit keeps require() calls in source order (same pattern as test-env-guard).
 */

import { tmpdir } from 'node:os';
import { join, dirname } from 'node:path';
process.env.PA_HOME = join(tmpdir(), `glance-test-${process.pid}-${Date.now()}`);
delete process.env.GROQ_API_KEY;

import { describe, it, before, after } from 'node:test';
import assert from 'node:assert/strict';
import Database from 'better-sqlite3';
import { rm, writeFile, readFile } from 'fs/promises';
import { existsSync, readFileSync } from 'fs';
import { mkdirSync } from 'fs';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { paHome } from '../src/paths.js';
import { flushLog } from '../src/lib/log.js';
import { routeVoiceInboxTaskTyped, type TypedRouteDeps, type TypedRouteTaskRow, type TypedRouteContext } from '../src/lib/voice-inbox-typed-route-action.js';
import type { RunScriptFn } from '../src/lib/voice-inbox-transcribe.js';
import type { PaConfig } from '../src/types.js';
import {
  runGlancePreCheck,
  isStatusChaseText,
  readWorkerTranscriptTail,
  buildWriterPrompt,
  toPlainGlanceText,
  truncateWords,
  asksNewQuestion,
  shapeGlanceAnswer,
  GLANCE_MAX_LINES,
  GLANCE_MAX_WORDS,
} from '../src/lib/model-router/glance.js';
import * as glanceModule from '../src/lib/model-router/glance.js';

const CONV = 'vi-glancetestconv01';
const TENANT = 't-glancetest';

let mockServer: Server;
let mockPort = 0;
let mockJudgeResponse: { choice: string; confidence: number } | null = null;
// The answer the mock Groq writer returns. Tests that need a specific
// readable answer (a status question, a multi-paragraph shape) set this;
// it resets to a neutral sentence so no test depends on a neighbour.
let mockWriterResponse = 'the answer exists';
// Raw body of the last non-writer request (the TypeSafe judge call).
let lastJudgeRaw = '';

function ledgerPath(): string {
  return join(paHome(), 'voice-inbox', 'ledger.sqlite');
}

function setupLedger(tasks: Array<{
  id: string;
  state: string;
  request?: string;
  summary?: string;
  short?: string;
  routed_to?: string;
  worker_cli?: string;
  worker_resource?: string;
  conv?: string;
  steer_mode?: string;
  retried_by?: string;
  created_at?: string;
}>): void {
  mkdirSync(dirname(ledgerPath()), { recursive: true });
  const db = new Database(ledgerPath());
  db.exec(`
    CREATE TABLE IF NOT EXISTS tenants (
      tenant_id TEXT PRIMARY KEY,
      telegram_user_id INTEGER NOT NULL UNIQUE,
      telegram_chat_id INTEGER NOT NULL,
      display_name TEXT,
      created_at TEXT NOT NULL
    );
    CREATE TABLE IF NOT EXISTS tasks (
      task_id TEXT PRIMARY KEY,
      tenant_id TEXT NOT NULL,
      source TEXT NOT NULL,
      transcript TEXT,
      request_text TEXT NOT NULL,
      state TEXT NOT NULL,
      routed_to TEXT,
      routing_reason TEXT,
      result_summary TEXT,
      result_short TEXT,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL,
      conversation_id TEXT NOT NULL DEFAULT '',
      worker_cli TEXT,
      worker_resource TEXT,
      steer_mode TEXT,
      retried_by TEXT
    );
    CREATE TABLE IF NOT EXISTS events (
      event_id INTEGER PRIMARY KEY AUTOINCREMENT,
      task_id TEXT NOT NULL,
      tenant_id TEXT NOT NULL,
      kind TEXT NOT NULL,
      summary TEXT,
      payload_json TEXT,
      ts TEXT NOT NULL
    );
    CREATE TABLE IF NOT EXISTS input_requests (
      request_id INTEGER PRIMARY KEY AUTOINCREMENT,
      task_id TEXT NOT NULL,
      tenant_id TEXT NOT NULL,
      prompt TEXT NOT NULL,
      status TEXT NOT NULL,
      created_at TEXT NOT NULL
    );
  `);
  db.prepare(
    `INSERT OR IGNORE INTO tenants (tenant_id, telegram_user_id, telegram_chat_id, display_name, created_at)
     VALUES (?, 999999, -100999, 'glance-test', '2026-10-31T12:00:00Z')`
  ).run(TENANT);
  for (const t of tasks) {
    db.prepare(
      `INSERT OR REPLACE INTO tasks (task_id, tenant_id, source, request_text, state, result_summary, result_short, created_at, updated_at, conversation_id, routed_to, worker_cli, worker_resource, steer_mode, retried_by)
       VALUES (?, ?, 'text', ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
    ).run(
      t.id,
      TENANT,
      t.request ?? 'test request',
      t.state,
      t.summary ?? null,
      t.short ?? null,
      t.created_at ?? '2026-10-31T12:00:00Z',
      t.created_at ?? '2026-10-31T12:00:00Z',
      t.conv ?? CONV,
      t.routed_to ?? null,
      t.worker_cli ?? null,
      t.worker_resource ?? null,
      t.steer_mode ?? null,
      t.retried_by ?? null
    );
  }
  db.close();
}

function addEvent(taskId: string, kind: string, summary: string | null, payloadJson: string | null, ts: string): void {
  const db = new Database(ledgerPath());
  db.prepare(
    `INSERT INTO events (task_id, tenant_id, kind, summary, payload_json, ts) VALUES (?, ?, ?, ?, ?, ?)`
  ).run(taskId, TENANT, kind, summary, payloadJson, ts);
  db.close();
}

/** Make the mock Groq writer reachable: the key lives in the central secrets
 *  store (the drain process's real shape, so the store fallback is exercised
 *  too) and the base URL points at the local mock. Returns a restore fn. */
async function useMockWriter(answer: string): Promise<() => Promise<void>> {
  mockWriterResponse = answer;
  const prevBase = process.env.GROQ_BASE_URL;
  const prevKey = process.env.GROQ_API_KEY;
  await writeFile(join(paHome(), 'secrets.env'), 'GROQ_API_KEY=test-key\n', 'utf8');
  delete process.env.GROQ_API_KEY;
  process.env.GROQ_BASE_URL = `http://127.0.0.1:${mockPort}`;
  return async () => {
    if (prevKey === undefined) delete process.env.GROQ_API_KEY; else process.env.GROQ_API_KEY = prevKey;
    if (prevBase === undefined) delete process.env.GROQ_BASE_URL; else process.env.GROQ_BASE_URL = prevBase;
    await rm(join(paHome(), 'secrets.env'), { force: true });
    mockWriterResponse = 'the answer exists';
  };
}

before(async () => {
  mockServer = createServer((req, res) => {
    let body = '';
    req.on('data', (chunk) => { body += chunk; });
    req.on('end', () => {
      // Groq's OpenAI-compatible writer endpoint (reachable only when a
      // GROQ_API_KEY is configured — see the secrets-fallback test).
      if (req.url && req.url.includes('/chat/completions')) {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({
          choices: [{ message: { role: 'assistant', content: mockWriterResponse } }],
        }));
        return;
      }
      lastJudgeRaw = body;
      if (mockJudgeResponse) {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({
          model: 'jev-latest',
          answers: {
            gate: {
              type: 'choice',
              choice: mockJudgeResponse.choice,
              probabilities: {
                interrupt: mockJudgeResponse.choice === 'interrupt' ? 0.9 : 0.05,
                'side-answer': mockJudgeResponse.choice === 'side-answer' ? 0.9 : 0.05,
                ack: mockJudgeResponse.choice === 'ack' ? 0.9 : 0.05,
              },
              confidence: mockJudgeResponse.confidence,
            },
          },
        }));
      } else {
        res.writeHead(500, { 'Content-Type': 'text/plain' });
        res.end('mock server: no response configured');
      }
    });
  });

  await new Promise<void>((resolve) => {
    mockServer.listen(0, '127.0.0.1', () => {
      const port = (mockServer.address() as AddressInfo).port;
      mockPort = port;
      process.env.TYPESAFE_BASE_URL = `http://127.0.0.1:${port}`;
      process.env.TYPESAFE_API_KEY = 'mock-typesafe-test-key';
      resolve();
    });
  });
});

after(async () => {
  try {
    await rm(dirname(ledgerPath()), { recursive: true, force: true });
  } catch { /* ignore EBUSY on windows */ }
  await new Promise<void>((resolve) => {
    mockServer?.close(() => resolve());
  });
});

describe('isStatusChaseText', () => {
  it('matches exact chase phrases, case/punctuation-insensitive', () => {
    assert.equal(isStatusChaseText("What's happening?"), true);
    assert.equal(isStatusChaseText('WHERE ARE WE'), true);
  });

  it('rejects non-chase text', () => {
    assert.equal(isStatusChaseText('fix the bug in routing'), false);
    assert.equal(isStatusChaseText(''), false);
  });
});

describe('toPlainGlanceText', () => {
  it('strips markdown headings', () => {
    assert.equal(toPlainGlanceText('### Heading\nContent'), 'Heading\nContent');
  });

  it('strips bold/italic/backtick markers', () => {
    assert.equal(toPlainGlanceText('**bold** _italic_ `code`'), 'bold italic code');
  });

  it('strips an orphan (unclosed) bold marker — a stored answer truncated mid-marker (wave recheck F3)', () => {
    // The pair regex \*\*([^*]+)\*\* cannot match an unclosed pair; the
    // leftover ** must still be stripped, not rendered literally.
    assert.equal(toPlainGlanceText('Progress good — **see the summary'), 'Progress good — see the summary');
    assert.equal(toPlainGlanceText('**bold** and **orphan'), 'bold and orphan');
  });

  it('strips bullet markers', () => {
    assert.equal(toPlainGlanceText('- item 1\n- item 2'), 'item 1\nitem 2');
  });

  it('converts links to link text', () => {
    assert.equal(toPlainGlanceText('[link](http://example.com)'), 'link');
  });

  it('masks internal ids (vi-, tt-, cr-)', () => {
    assert.equal(toPlainGlanceText('Task vi-abc123def456 done'), 'Task done');
    assert.equal(toPlainGlanceText('Task tt-abc123def456 done'), 'Task done');
    assert.equal(toPlainGlanceText('Task cr-abc123def456 done'), 'Task done');
  });

  it('masks t- and AI- ids', () => {
    assert.equal(toPlainGlanceText('t-123 done'), 'done');
    assert.equal(toPlainGlanceText('AI-456 done'), 'done');
  });

  it('masks basis tokens with ids', () => {
    assert.equal(toPlainGlanceText('task.progress vi-abc123def456'), '');
    assert.equal(toPlainGlanceText('input_request vi-abc123def456'), '');
    assert.equal(toPlainGlanceText('async-work vi-abc123def456'), '');
  });

  it('drops the whole "Based on:" footer (basis is machine furniture)', () => {
    assert.equal(
      toPlainGlanceText('Still running.\nAs of 09:58 UTC. Based on: task.completed vi-abc123def456, task vi-abc123def457 state=running.\nReply "check" to run this for real.'),
      'Still running.');
  });

  it('strips heading markers embedded mid-line after punctuation (real stored shape "— ### Heading")', () => {
    assert.equal(toPlainGlanceText('completed — ### Why It Happened\n\nDetails'), 'completed — Why It Happened\n\nDetails');
  });

  it('cleans composed stored shape: mid-line "###" after period + "•:" residue (vi-b9a9b049fc11 third answer)', () => {
    const composed = 'Your request "Where are we now on this, by the way?" — done. •: completed — ### Why Multiple Model Transitions Occurred\n\nYou observed two independent layers of transitions happening concurrently…';
    const clean = toPlainGlanceText(composed);
    assert.ok(!clean.includes('###'), 'mid-line heading marker must be stripped');
    assert.ok(!clean.includes('•'), 'bullet furniture residue must be dropped');
    assert.ok(clean.includes('done. completed — Why Multiple Model Transitions Occurred'), 'composed shape cleaned correctly');
  });

  it('leaves snake_case identifiers intact (underscore emphasis needs word boundaries)', () => {
    assert.equal(toPlainGlanceText('fixed in task_complete.py today'), 'fixed in task_complete.py today');
  });

  it('drops "As of HH:MM UTC" clauses', () => {
    assert.equal(toPlainGlanceText('Done. As of 12:34 UTC.'), 'Done.');
    assert.equal(toPlainGlanceText('Done. As of 12:34 UTC'), 'Done.');
    assert.equal(toPlainGlanceText('Done (as of 12:34 UTC)'), 'Done');
  });

  it('drops "Reply check" line', () => {
    assert.equal(toPlainGlanceText('Done. Reply "check" to run this for real.'), 'Done.');
  });

  it('collapses whitespace and blank lines', () => {
    assert.equal(toPlainGlanceText('A\n\n\nB   C'), 'A\n\nB C');
  });

  it('can-fail proof: the REAL stored leaky answer (vi-b9a9b049fc11) becomes clean', () => {
    const leaky = '• vi-b9a9b049fc11: completed — ### Why Multiple Model Transitions Occurred\n\nYou observed two independent layers of transitions happening concurrently w\n• vi-6664c1cb070a: completed — I traced every event of the build night from the records, and your reading is correct on the key point: the watchdog and\n• vi-c944b4f1ce14: running (no recent progress)\n\nAs of 09:58 UTC. Based on: task.completed vi-b9a9b049fc11, task.completed vi-6664c1cb070a, task vi-c944b4f1ce14 state=running.\nReply "check" to run this for real.';
    const clean = toPlainGlanceText(leaky);
    assert.ok(!clean.includes('vi-'), 'vi- id must be masked');
    assert.ok(!clean.includes('###'), 'markdown heading must be stripped');
    assert.ok(!clean.includes('As of'), 'UTC clause must be dropped');
    assert.ok(!clean.includes('Based on'), 'basis footer must be dropped');
    assert.ok(!clean.includes('state=running'), 'basis state tokens must be dropped');
    assert.ok(!clean.includes('Reply'), 'reply-check must be dropped');
    assert.ok(!clean.includes('•'), 'bullet furniture must be dropped');
    // Stored prose is kept verbatim — the transform never re-truncates (brief Part B.1).
    assert.ok(clean.includes('You observed two independent layers'), 'stored prose must survive');
  });

  it('can-fail proof: truncation never cuts mid-word (real stored cut "concurrently w")', () => {
    const text = 'You observed two independent layers of transitions happening concurrently while the watchdog ran.';
    const result = truncateWords(text, 75);
    assert.ok(result.endsWith('…'), 'cut text carries the ellipsis');
    assert.ok(!result.endsWith('w…'), 'must not cut mid-word');
    assert.ok(result.includes('concurrently'), 'cut lands after the whole word');
  });
});

describe('truncateWords', () => {
  it('returns original when under limit', () => {
    assert.equal(truncateWords('Hello world', 20), 'Hello world');
  });

  it('cuts at word boundary and appends ellipsis', () => {
    assert.equal(truncateWords('Hello world this is a test', 15), 'Hello world…');
    assert.equal(truncateWords('Hello world', 8), 'Hello…');
  });

  it('handles exact fit', () => {
    assert.equal(truncateWords('Hello world', 11), 'Hello world');
  });

  it('handles single word longer than max', () => {
    assert.equal(truncateWords('Supercalifragilisticexpialidocious', 10), 'Supercalif…');
  });

  it('can-fail proof: old mid-word slice would have cut "concurrently w"', () => {
    const text = 'concurrently working on multiple things';
    const result = truncateWords(text, 15);
    assert.ok(!result.endsWith('w…'), 'must not cut mid-word');
    assert.ok(result.endsWith('…'), 'must have ellipsis when cut');
  });
});

describe('runGlancePreCheck', () => {
  it('steps aside (null) when the conversation has no live work — engagement gate', async () => {
    setupLedger([
      { id: 'vi-ping000000003', state: 'received', request: 'status' },
      { id: 'vi-done000000001', state: 'done', request: 'old work', summary: 'finished' },
    ]);
    const out = await runGlancePreCheck({ taskId: 'vi-ping000000003', conversationId: CONV, requestText: 'status' });
    assert.equal(out, null);
  });

  it('returns null when the incoming task does not exist (fail-open)', async () => {
    setupLedger([{ id: 'vi-other000000001', state: 'running' }]);
    const out = await runGlancePreCheck({ taskId: 'vi-missing0000001', conversationId: CONV, requestText: 'status' });
    assert.equal(out, null);
  });

  it('returns null when the ledger is missing (NEVER throws — fail open to placement)', async () => {
    try {
      await rm(dirname(ledgerPath()), { recursive: true, force: true });
    } catch { /* already gone */ }
    const out = await runGlancePreCheck({ taskId: 'vi-any0000000001', conversationId: CONV, requestText: 'status' });
    assert.equal(out, null);
  });

  it('answers an exact chase from the template without any model call, with basis (no ids, no clock, no reply-check)', async () => {
    setupLedger([
      { id: 'vi-ping000000001', state: 'received', request: 'status' },
      { id: 'vi-run0000000001', state: 'running', request: 'build the thing' },
    ]);
    const db = new Database(ledgerPath());
    db.prepare(
      `INSERT INTO events (task_id, tenant_id, kind, summary, ts) VALUES (?, ?, 'task.progress', ?, ?)`
    ).run('vi-run0000000001', TENANT, 'Installing dependencies', '2026-10-31T12:05:00Z');
    db.close();

    const out = await runGlancePreCheck({ taskId: 'vi-ping000000001', conversationId: CONV, requestText: "what's happening" });
    assert.ok(out, 'expected an outcome');
    assert.equal(out!.verdict, 'answer');
    assert.ok(out!.answerSummary!.includes('Installing dependencies'), 'progress step missing from template answer');
    assert.ok(!out!.answerSummary!.includes('check'), 'reply-check tail must not be present');
    assert.ok(!out!.answerSummary!.includes('As of'), 'UTC clock must not be present');
    assert.ok(!out!.answerSummary!.includes('vi-'), 'internal ids must not leak');
    assert.ok(out!.basis.length > 0, 'basis lines missing');
  });

  it('surfaces a pending question waiting on the operator', async () => {
    setupLedger([
      { id: 'vi-ping000000002', state: 'received', request: 'status' },
      { id: 'vi-wait000000001', state: 'awaiting_input', request: 'do work' },
    ]);
    const db = new Database(ledgerPath());
    db.prepare(
      `INSERT INTO input_requests (task_id, tenant_id, prompt, status, created_at) VALUES (?, ?, 'Which option?', 'pending', '2026-10-31T12:04:00Z')`
    ).run('vi-wait000000001', TENANT);
    db.close();

    const out = await runGlancePreCheck({ taskId: 'vi-ping000000002', conversationId: CONV, requestText: 'status' });
    assert.ok(out, 'expected an outcome');
    assert.equal(out!.verdict, 'answer');
    assert.ok(out!.answerSummary!.includes('Which option?'), 'pending input missing from answer');
  });

  it('dispatches when the judge is unreachable and the text is not an exact chase (fail-open)', async () => {
    // 2026-11-16 interrogative guard: a bare "?" with no status vocabulary
    // dispatches before the judge, so this fail-open probe carries a status
    // word ("still") to keep the judge path it exists to exercise.
    setupLedger([
      { id: 'vi-judge00000001', state: 'received', request: 'is the bank payment still processing?' },
      { id: 'vi-run0000000002', state: 'running', request: 'background work' },
    ]);
    const prevUrl = process.env.TYPESAFE_BASE_URL;
    process.env.TYPESAFE_BASE_URL = 'http://127.0.0.1:9';
    try {
      const out = await runGlancePreCheck({ taskId: 'vi-judge00000001', conversationId: CONV, requestText: 'is the bank payment still processing?' });
      assert.ok(out, 'expected an outcome');
      assert.equal(out!.verdict, 'dispatch');
    } finally {
      process.env.TYPESAFE_BASE_URL = prevUrl;
    }
  });

  it('race part 1: the ping already answered by someone else falls through to dispatch', async () => {
    setupLedger([
      { id: 'vi-race000000001', state: 'received', request: 'status' },
      { id: 'vi-target00000001', state: 'running', request: 'the real work' },
    ]);
    const db = new Database(ledgerPath());
    db.prepare(`UPDATE tasks SET state = 'done', result_summary = 'the real answer' WHERE task_id = 'vi-race000000001'`).run();
    db.close();
    const out = await runGlancePreCheck({ taskId: 'vi-race000000001', conversationId: CONV, requestText: 'status' });
    assert.ok(out, 'expected an outcome');
    assert.equal(out!.verdict, 'dispatch');
  });

  // wp4 (Gap 6): Mocked-judge unit tests pinning verdict mapping & 0.75 confidence floor

  it('confidence floor engages for ack — low confidence dispatches, high confidence acks', async () => {
    setupLedger([
      { id: 'vi-conf00000001', state: 'received', request: 'ok thanks' },
      { id: 'vi-run0000000001', state: 'running', request: 'work item' },
    ]);
    // Below 0.75 floor (0.60): must dispatch (safe direction)
    mockJudgeResponse = { choice: 'ack', confidence: 0.60 };
    const outLow = await runGlancePreCheck({ taskId: 'vi-conf00000001', conversationId: CONV, requestText: 'ok thanks' });
    assert.ok(outLow, 'expected an outcome');
    assert.equal(outLow!.verdict, 'dispatch', 'low-confidence ack must dispatch');

    // At or above 0.75 floor (0.85): returns ack
    mockJudgeResponse = { choice: 'ack', confidence: 0.85 };
    const outHigh = await runGlancePreCheck({ taskId: 'vi-conf00000001', conversationId: CONV, requestText: 'ok thanks' });
    assert.ok(outHigh, 'expected an outcome');
    assert.equal(outHigh!.verdict, 'ack', 'high-confidence ack must return ack');
    assert.equal(outHigh!.answerSummary, 'Acknowledged.');
  });

  it('confidence floor engages for answer — low confidence dispatches, high confidence answers', async () => {
    // 2026-11-16 interrogative guard: the probe carries a status word ("still")
    // so the judged side-answer path this test exercises is reached at all.
    setupLedger([
      { id: 'vi-conf00000002', state: 'received', request: 'is the bank payment still processing?' },
      { id: 'vi-run0000000002', state: 'running', request: 'background work' },
    ]);
    // Both arms run with a WORKING writer (2026-11-08): since the template
    // floor is gone, a missing writer would make the high arm dispatch for the
    // wrong reason. With the writer reachable, only the confidence floor can
    // downgrade the low arm.
    const restoreWriter = await useMockWriter('The bank payment went through this morning.');
    try {
      // Below 0.75 floor (0.65): must dispatch
      mockJudgeResponse = { choice: 'side-answer', confidence: 0.65 };
      const outLow = await runGlancePreCheck({ taskId: 'vi-conf00000002', conversationId: CONV, requestText: 'is the bank payment still processing?' });
      assert.ok(outLow, 'expected an outcome');
      assert.equal(outLow!.verdict, 'dispatch', 'low-confidence side-answer must dispatch');

      // At or above 0.75 floor (0.80): returns the writer's answer
      mockJudgeResponse = { choice: 'side-answer', confidence: 0.80 };
      const outHigh = await runGlancePreCheck({ taskId: 'vi-conf00000002', conversationId: CONV, requestText: 'is the bank payment still processing?' });
      assert.ok(outHigh, 'expected an outcome');
      assert.equal(outHigh!.verdict, 'answer', 'high-confidence side-answer must return answer');
      assert.equal(outHigh!.answerSummary, 'The bank payment went through this morning.', 'the writer composes the answer');
    } finally {
      await restoreWriter();
    }
  });

  it('verdict mapping: interrupt always dispatches', async () => {
    setupLedger([
      { id: 'vi-interrupt00000001', state: 'received', request: 'fix the bug in routing' },
      { id: 'vi-run0000000003', state: 'running', request: 'routing work' },
    ]);
    mockJudgeResponse = { choice: 'interrupt', confidence: 0.95 };
    const out = await runGlancePreCheck({ taskId: 'vi-interrupt00000001', conversationId: CONV, requestText: 'fix the bug in routing' });
    assert.ok(out, 'expected an outcome');
    assert.equal(out!.verdict, 'dispatch', 'interrupt must always dispatch');
  });

  it('verdict mapping: a judged side-answer with NO writer available dispatches instead of a status template', async () => {
    // 2026-11-08 (vi-5569e5b8222c): a judged side-answer that cannot be
    // composed must fall through to real routing — the old template floor
    // answered it with a per-task status dump that did not answer the
    // question. This fixture has no worker_cli and no GROQ_API_KEY.
    await rm(join(paHome(), 'secrets.env'), { force: true });
    setupLedger([
      { id: 'vi-sideans00000001', state: 'received', request: 'how is the build going?' },
      { id: 'vi-run0000000004', state: 'running', request: 'compile typescript' },
    ]);
    const db = new Database(ledgerPath());
    db.prepare(
      `INSERT INTO events (task_id, tenant_id, kind, summary, ts) VALUES (?, ?, 'task.progress', ?, ?)`
    ).run('vi-run0000000004', TENANT, 'Compiled 42 modules', '2026-10-31T12:05:00Z');
    db.close();

    mockJudgeResponse = { choice: 'side-answer', confidence: 0.88 };
    const out = await runGlancePreCheck({ taskId: 'vi-sideans00000001', conversationId: CONV, requestText: 'how is the build going?' });
    assert.ok(out, 'expected an outcome');
    assert.equal(out!.verdict, 'dispatch', 'no writer -> honest degrade to real routing');
    assert.equal(out!.answerSummary, undefined, 'never a template status dump');
  });

  // --- 2026-11-08 writer-availability fixes (vi-5569e5b8222c) -------------

  it('Groq writer falls back to the central secrets store for its key', async () => {
    // The drain process does not carry GROQ_API_KEY in its environment; the
    // key lives in ~/.pa/secrets.env. Without this fallback the Groq writer
    // was structurally dead and the template floor answered in its place.
    const conv = 'vi-glancegroqconv';
    setupLedger([
      { id: 'vi-groqask000001', state: 'received', request: 'is the build still healthy?', conv },
      { id: 'vi-groqrun00001', state: 'running', request: 'background work', conv },
    ]);
    await writeFile(join(paHome(), 'secrets.env'), 'GROQ_API_KEY=test-key\n', 'utf8');

    const prevKey = process.env.GROQ_API_KEY;
    const prevBase = process.env.GROQ_BASE_URL;
    delete process.env.GROQ_API_KEY;
    process.env.GROQ_BASE_URL = `http://127.0.0.1:${mockPort}`;
    try {
      mockJudgeResponse = { choice: 'side-answer', confidence: 0.9 };
      // 2026-11-13 (audit G-4): a status-SHAPE probe ("what is the status of the
      // build?") is now template-answered — this test needs a judged side-answer
      // probe, which must miss the status shape to reach the writer at all.
      // 2026-11-16: the probe also carries the status word "still" so the new
      // interrogative guard does not dispatch it before the judge.
      const out = await runGlancePreCheck({ taskId: 'vi-groqask000001', conversationId: conv, requestText: 'is the build still healthy?' });
      assert.ok(out, 'expected an outcome');
      assert.equal(out!.verdict, 'answer');
      assert.equal(out!.answerSummary, 'the answer exists', 'the writer answer, not the template floor');
    } finally {
      if (prevKey === undefined) delete process.env.GROQ_API_KEY; else process.env.GROQ_API_KEY = prevKey;
      if (prevBase === undefined) delete process.env.GROQ_BASE_URL; else process.env.GROQ_BASE_URL = prevBase;
      await rm(join(paHome(), 'secrets.env'), { force: true });
    }
  });

  it('worker-transcript tail (wp2): extracts newest assistant lines and includes in prompt', async () => {
    const topicKey = 'test-topic-wp2';
    const topicDir = join(paHome(), 'topic-brains', topicKey);
    mkdirSync(topicDir, { recursive: true });

    const { cwdToClaudeProjectDir } = await import('../src/lib/session-discovery.js');
    const fakeHome = join(paHome(), 'fake-user-home');
    const projectDir = join(fakeHome, '.claude', 'projects', cwdToClaudeProjectDir(topicDir));
    mkdirSync(projectDir, { recursive: true });

    const sessionFile = join(projectDir, 'session-wp2.jsonl');
    const lines = [
      JSON.stringify({ type: 'user', message: { content: 'start work' } }),
      JSON.stringify({ type: 'assistant', message: { content: 'Line 1: Planning architecture' } }),
      JSON.stringify({ type: 'user', message: { content: 'continue' } }),
      JSON.stringify({ type: 'assistant', message: { content: 'Line 2: Building components' } }),
      JSON.stringify({ type: 'assistant', message: { content: 'Line 3: Running test suites' } }),
      JSON.stringify({ type: 'assistant', message: { content: 'Line 4: All gates passed' } }),
    ];
    await writeFile(sessionFile, lines.join('\n') + '\n', 'utf8');

    setupLedger([
      {
        id: 'vi-tail-task-01',
        state: 'running',
        request: 'build feature',
        routed_to: topicKey,
        worker_cli: 'claude',
        worker_resource: `topic-${topicKey}-th1`,
      },
    ]);

    const prevSessionHome = process.env.TEST_SESSION_HOME;
    process.env.TEST_SESSION_HOME = fakeHome;
    try {
      const tail = await readWorkerTranscriptTail(ledgerPath(), CONV, TENANT, ['vi-tail-task-01']);
      assert.ok(tail, 'expected transcript tail');
      assert.equal(tail!.length, 3);
      assert.equal(tail![0], 'Line 2: Building components');
      assert.equal(tail![1], 'Line 3: Running test suites');
      assert.equal(tail![2], 'Line 4: All gates passed');

      const prompt = buildWriterPrompt({
        tasks: [],
        asyncWork: [],
        liveTaskIds: ['vi-tail-task-01'],
        asOf: new Date().toISOString(),
        transcriptTail: tail,
        recentFinished: [],
      }, 'what is the status?', null);
      assert.ok(prompt.includes('Worker transcript tail (newest assistant messages):'));
      assert.ok(prompt.includes('Line 4: All gates passed'));
    } finally {
      if (prevSessionHome === undefined) delete process.env.TEST_SESSION_HOME;
      else process.env.TEST_SESSION_HOME = prevSessionHome;
    }
  });

  it('side-session accumulate across two pings and obeys 50-pair cap (wp3)', async () => {
    const convWp3 = 'vi-glance-wp3-conv';
    setupLedger([
      { id: 'vi-ping100000001', state: 'received', request: 'status', conv: convWp3 },
      { id: 'vi-run1000000001', state: 'running', request: 'work item', conv: convWp3 },
    ]);

    const out1 = await runGlancePreCheck({ taskId: 'vi-ping100000001', conversationId: convWp3, requestText: 'status' });
    assert.ok(out1, 'expected an outcome');
    assert.equal(out1!.verdict, 'answer');
    await (glanceModule as Record<string, any>).recordGlanceAnswer({ conversationId: convWp3, tenantId: TENANT, question: 'status', answer: out1!.answerSummary });

    const sessionPath = join(paHome(), 'glance-sessions', `${convWp3}.json`);
    const sessionData1 = JSON.parse(await readFile(sessionPath, 'utf8'));
    assert.equal(sessionData1.qa.length, 1);
    assert.equal(sessionData1.qa[0].q, 'status');

    setupLedger([
      { id: 'vi-ping100000002', state: 'received', request: 'where are we', conv: convWp3 },
      { id: 'vi-run1000000001', state: 'running', request: 'work item', conv: convWp3 },
    ]);
    const out2 = await runGlancePreCheck({ taskId: 'vi-ping100000002', conversationId: convWp3, requestText: 'where are we' });
    assert.ok(out2, 'expected an outcome');
    assert.equal(out2!.verdict, 'answer');
    await (glanceModule as Record<string, any>).recordGlanceAnswer({ conversationId: convWp3, tenantId: TENANT, question: 'where are we', answer: out2!.answerSummary });

    const sessionData2 = JSON.parse(await readFile(sessionPath, 'utf8'));
    assert.equal(sessionData2.qa.length, 2);
    assert.equal(sessionData2.qa[1].q, 'where are we');

    sessionData2.qa = Array.from({ length: 55 }, (_, i) => ({
      q: `Q${i}`, a: `A${i}`, at: new Date().toISOString(),
    }));
    await writeFile(sessionPath, JSON.stringify(sessionData2), 'utf8');

    setupLedger([
      { id: 'vi-ping100000003', state: 'received', request: 'status', conv: convWp3 },
      { id: 'vi-run1000000001', state: 'running', request: 'work item', conv: convWp3 },
    ]);
    const out3 = await runGlancePreCheck({ taskId: 'vi-ping100000003', conversationId: convWp3, requestText: 'status' });
    await (glanceModule as Record<string, any>).recordGlanceAnswer({ conversationId: convWp3, tenantId: TENANT, question: 'status', answer: out3!.answerSummary });

    const sessionData3 = JSON.parse(await readFile(sessionPath, 'utf8'));
    assert.equal(sessionData3.qa.length, 50, 'must not exceed 50 pairs');
    assert.equal(sessionData3.qa[49].q, 'status');
  });
});


// ---------------------------------------------------------------------------
// 2026-11-08 glance fix (operator report, task vi-5569e5b8222c): misfire on a
// new question, run-on template output, glance-first placement.
// ---------------------------------------------------------------------------

/** The REAL stored shape of the incident conversation: three finished turns
 *  whose summaries open with a markdown heading, one still-running turn. */
const INCIDENT_DONE = [
  { id: 'vi-inc000000001', state: 'done', request: 'you have access to the Mac in my network, right? So what I want you to do is I want to be able to connect to it from here',
    summary: '### Connect to your Mac - all three paths ready\n\nThe Mac is on the same local network as your Windows machine right now, and I checked each route end to end.',
    short: 'Your Mac is reachable right now through RustDesk, VNC on the local network, or Chrome Remote Desktop.' },
  { id: 'vi-inc000000002', state: 'done', request: 'What is the VNC password?',
    summary: '### VNC password\n\n**example-vnc-pass**\n\nUse it with your VNC client on Windows.',
    short: 'The VNC password is set and works with your Windows VNC client on port 5900.' },
  { id: 'vi-inc000000003', state: 'done', request: 'What VNC applications do I have currently?',
    summary: '### VNC apps already installed\n\nYou have two VNC viewers ready to use.',
    short: 'You already have two VNC viewers on your Windows machine, plus RustDesk and Chrome Remote Desktop.' },
];

describe('glance misfire guard (2026-11-08)', () => {
  it('asksNewQuestion: credentials / how-to / fresh-fact questions are NOT glance material', () => {
    assert.equal(asksNewQuestion('Also, what username and password to give for VNC?'), true);
    assert.equal(asksNewQuestion('how do I connect to the Mac'), true);
    assert.equal(asksNewQuestion('What is the capital of France?'), true);
    assert.equal(asksNewQuestion('x'.repeat(300)), true);
  });
  it('asksNewQuestion: status questions stay glance-eligible', () => {
    for (const q of ['how is the build going?', 'is it still running?', 'what are you doing right now', 'how long is it taking?', 'is it stuck', 'what is the status']) {
      assert.equal(asksNewQuestion(q), false, q);
    }
  });

  it('E2E (vi-5569e5b8222c shape): a new credential question is NOT answered by glance even when the judge says side-answer', async () => {
    setupLedger([
      ...INCIDENT_DONE,
      { id: 'vi-inc000000004', state: 'running', request: 'Rust desk signature mismatch error' },
      { id: 'vi-inc000000005', state: 'received', request: 'Also, what username and password to give for VNC?' },
    ].map(t => ({ ...t, conv: 'vi-incidentconv01' })));
    mockJudgeResponse = { choice: 'side-answer', confidence: 0.95 };
    const out = await runGlancePreCheck({ taskId: 'vi-inc000000005', conversationId: 'vi-incidentconv01', requestText: 'Also, what username and password to give for VNC?' });
    assert.ok(out, 'expected an outcome');
    assert.equal(out!.verdict, 'dispatch', 'a new question must go to a real helper');
    assert.equal(out!.answerSummary, undefined);
  });

  it('E2E: a status question on the same conversation IS answered, as a short multi-paragraph readable answer', async () => {
    setupLedger([
      ...INCIDENT_DONE,
      { id: 'vi-inc000000004', state: 'running', request: 'Rust desk signature mismatch error' },
      { id: 'vi-inc000000006', state: 'received', request: 'what error is it stuck on?' },
    ].map(t => ({ ...t, conv: 'vi-incidentconv02' })));
    const db = new Database(ledgerPath());
    db.prepare(`INSERT INTO events (task_id, tenant_id, kind, summary, ts) VALUES (?, ?, 'task.progress', ?, ?)`)
      .run('vi-inc000000004', TENANT, 'Checking the old server address in the settings.', '2026-11-08T10:05:00Z');
    db.close();
    // The template floor is gone (2026-11-08): the answer now comes from a
    // writer, so this E2E is writer-backed. The two template-specific
    // assertions that used to live here (a "still running" first paragraph and
    // an IN SHORT sentence from a done turn) only restated the old template;
    // what matters is that the answer is the judged-side-answer path's shaped
    // output, not a per-task status dump.
    const restoreWriter = await useMockWriter(
      'The Rust desk signature mismatch is still running.\n\nIt is checking the old server address in the settings now.\n\nNothing is waiting on you.'
    );
    try {
      mockJudgeResponse = { choice: 'side-answer', confidence: 0.9 };
      // 2026-11-13 (audit G-4): 'how is it going with the error?' now matches the
      // status shape and is template-answered — this test proves the writer path,
      // so it needs a judged side-answer probe instead.
      const out = await runGlancePreCheck({ taskId: 'vi-inc000000006', conversationId: 'vi-incidentconv02', requestText: 'what error is it stuck on?' });
      assert.ok(out && out.verdict === 'answer');
      const text = out!.answerSummary!;
      const paras = text.split('\n\n');
      assert.equal(paras.length, 3, 'one short paragraph per sentence, not a stitched run: ' + JSON.stringify(text));
      assert.ok(text.split(/\s+/).length <= GLANCE_MAX_WORDS, 'word bound');
      for (const p of paras) {
        assert.match(p, /[.!?]$/, 'every paragraph ends on a whole sentence, never mid-word: ' + p);
        assert.ok(!p.includes('…'), 'no ellipsis cut: ' + p);
        assert.ok(!p.includes('###') && !p.includes('**'), 'no markdown');
      }
      assert.ok(!/vi-[0-9a-f]{6,}/.test(text) && !/UTC/.test(text), 'no ids / UTC');
    } finally {
      await restoreWriter();
    }
  });
});

// ---------------------------------------------------------------------------
// 2026-11-17 supersession (operator feedback, vi-f22b39ce3cf1): Jev (the
// glance judge) now receives the conversation's recent finished turns as
// context and DECIDES ITSELF whether a confirmation/tag question is a new
// question or is about the running work — the 2026-11-16 interrogative
// preempt (vi-582f267d6d37) is removed.
// ---------------------------------------------------------------------------
describe('glance misfire guard (2026-11-16)', () => {
  const INCIDENT_ASK = 'By the way, there is only one stage now for this OQA assessment, right?';
  const INCIDENT_ASK_2 = "No, mine was not a NAS question, was not a glance. I wanted to ask this OQ assessment is only one stage, right? Whereas a document you referred to was saying stage two. That's what I wanted to ask.";
  /** Substring-test the harness's recorded judge request (lastJudgeRaw). */
  const lastJudgeRawIncludes = (needle: string): boolean => lastJudgeRaw.includes(needle);
  it('asksNewQuestion: confirmation/tag questions now REACH the judge (2026-11-17, vi-f22b39ce3cf1)', () => {
    assert.equal(asksNewQuestion(INCIDENT_ASK), false, 'incident turn 1');
    assert.equal(asksNewQuestion(INCIDENT_ASK_2), false, 'incident turn 2');
    assert.equal(asksNewQuestion('So the deadline moved to Friday, right?'), false);
    assert.equal(asksNewQuestion('That upload worked, correct?'), false);
  });
  it('asksNewQuestion: 2026-11-08 deterministic guards stay intact', () => {
    assert.equal(asksNewQuestion('How do I reset the API key?'), true);
    assert.equal(asksNewQuestion('explain how the fee was computed for stage two'), true);
    assert.equal(asksNewQuestion('what documents does the assessment need for stage two eligibility'), true);
    for (const q of ['what error is it stuck on?', 'how long is it taking?', 'is it done?', 'what is it waiting for?', 'how is the build going?']) {
      assert.equal(asksNewQuestion(q), false, q);
    }
  });
  it('E2E (judge-first): a confirmation question on the running topic goes to the JUDGE with conversation context, and the judge decides', async () => {
    // Harness shape from the 2026-11-08 E2E + SD5: two finished turns (context),
    // one RUNNING turn, one received turn carrying the incident question.
    setupLedger([
      { id: 'vi-jca000000001', state: 'done', request: 'highlight the executive role part of the guide', summary: '### Executive role\n\nDone.', short: 'Highlighted the executive role part of the onboarding guide.' },
      { id: 'vi-jca000000002', state: 'done', request: 'list the OQA documents required', summary: '### Documents\n\nListed.', short: 'Listed the OQA required documents.' },
      { id: 'vi-jca000000003', state: 'running', request: 'Send a message to her as well.' },
      { id: 'vi-jca000000004', state: 'received', request: INCIDENT_ASK },
    ].map(t => ({ ...t, conv: 'vi-jcaconv0001' })));
    mockJudgeResponse = { choice: 'interrupt', confidence: 0.9 };
    lastJudgeRaw = '';
    try {
      const out = await runGlancePreCheck({ taskId: 'vi-jca000000004', conversationId: 'vi-jcaconv0001', requestText: INCIDENT_ASK });
      assert.ok(out, 'expected an outcome');
      // The judge was CONSULTED for the confirmation question (no preempt)...
      assert.ok(lastJudgeRawIncludes(INCIDENT_ASK), 'the incident question must reach the judge');
      // ...and its evidence carries the conversation's recent answers (the information the operator demanded)
      assert.ok(lastJudgeRawIncludes('Highlighted the executive role part of the onboarding guide.'), 'judge prompt must include recent finished answers');
      assert.ok(lastJudgeRawIncludes('Listed the OQA required documents.'), 'judge prompt must include recent finished answers (turn 2)');
      // The judge's interrupt at >=0.75 dispatches to a real helper.
      assert.equal(out!.verdict, 'dispatch', 'judge interrupt must dispatch');
    } finally {
      mockJudgeResponse = null;
    }
  });
});

describe('shapeGlanceAnswer (2026-11-08 working-section shape)', () => {
  it('keeps whole sentences only, at most 3 lines / 60 words, blank line between', () => {
    const long = 'It is half done. ' + 'Another thing is happening in the background right now and it will take a while to finish. '.repeat(6);
    const out = shapeGlanceAnswer(long);
    const paras = out.split('\n\n');
    assert.ok(paras.length <= 3);
    assert.ok(out.split(/\s+/).length <= 60);
    for (const p of paras) assert.match(p, /[.!?]$/);
    assert.equal(shapeGlanceAnswer(out), out, 'idempotent');
  });
  it('can-fail: sentences that arrive stitched on one line come out as separate paragraphs', () => {
    const out = shapeGlanceAnswer('The build is running. It is compiling the last modules. Nothing waits on you. A fourth sentence is dropped.');
    assert.equal(out, 'The build is running.\n\nIt is compiling the last modules.\n\nNothing waits on you.');
  });
  it('a single over-long sentence is clipped on a word boundary', () => {
    const out = shapeGlanceAnswer(Array.from({ length: 90 }, (_, i) => 'word' + i).join(' ') + '.');
    assert.ok(out.split(/\s+/).length <= GLANCE_MAX_WORDS);
    assert.match(out, /word\d+…$/);
  });
});

describe('glance-first placement (2026-11-08, operator update #2)', () => {
  const GCTX: TypedRouteContext = {
    caller: 'test',
    repoRoot: 'R',
    ledgerPath: '',
    fileConfig: { keywordTopics: {}, inboxTopic: '-100123_900', pwaBrain: 'live' } as TypedRouteContext['fileConfig'],
  };
  const REGISTRY = [
    { chatId: '-100123', threadId: 900, key: '-100123_900', name: 'voice-inbox', legacyString: false },
    { chatId: '-100123', threadId: 5, key: '-100123_5', name: 'health', legacyString: false },
  ];

  function mkDeps(row: TypedRouteTaskRow) {
    const scripts: string[][] = [];
    let brainAsks = 0;
    const run: RunScriptFn = async (_s, args) => { scripts.push(args); return { stdout: '', stderr: '', code: 0 }; };
    const d: TypedRouteDeps = {
      claimFn: async () => ({ release: async () => {} }),
      readTaskFn: () => row,
      readRegistryFn: () => REGISTRY as never,
      conversationTopicFn: () => '-100123_5',
      loadPaConfigFn: async () => ({ workers: [{ name: 'wa' }], model_router: { table: [{ worker: 'wa', max_tier: 'rich_toolchain', max_score: 5 }] } } as unknown as PaConfig),
      placementCandidatesFn: () => [],
      routeWorkItemDetailedFn: (async () => { brainAsks += 1; return undefined; }) as unknown as TypedRouteDeps['routeWorkItemDetailedFn'],
      routeWorkItemFn: (async () => { brainAsks += 1; return undefined; }) as unknown as TypedRouteDeps['routeWorkItemFn'],
      runScript: run,
    };
    return { d, scripts, brainAsks: () => brainAsks };
  }

  it('E2E: a running slow turn + a status question -> answered at once via the glance edge; no route_task (no steer/fold/queue), no brain ask, running turn untouched', async () => {
    setupLedger([
      { id: 'vi-slow00000001', state: 'running', request: 'migrate the whole ledger', conv: 'vi-slowconv0001' },
      { id: 'vi-ping00000002', state: 'received', request: 'how is it going?', conv: 'vi-slowconv0001' },
    ]);
    mockJudgeResponse = { choice: 'side-answer', confidence: 0.9 };
    const row: TypedRouteTaskRow = { task_id: 'vi-ping00000002', tenant_id: TENANT, state: 'received', source: 'text', request_text: 'how is it going?', transcript: null, conversation_id: 'vi-slowconv0001', feedback_about: null };
    const { d, scripts, brainAsks } = mkDeps(row);
    const t0 = Date.now();
    const outcome = await routeVoiceInboxTaskTyped('vi-ping00000002', { ...GCTX, ledgerPath: ledgerPath() }, d);
    assert.ok(Date.now() - t0 < 5000, 'answered within seconds');
    assert.equal(outcome.kind, 'placed');
    assert.equal((outcome as { noRoute?: { reason: string } }).noRoute?.reason, 'glance-answer');
    assert.equal(scripts.length, 1, 'exactly one script ran');
    assert.ok(scripts[0].includes('--glance') && scripts[0].includes('--task'), 'the glance completion, not a route');
    assert.ok(!scripts[0].includes('--continues'), 'route_task (which queues/steers/folds) never ran');
    assert.equal(brainAsks(), 0, 'glance is decided BEFORE the routing brain is asked');
    const db = new Database(ledgerPath(), { readonly: true });
    const slow = db.prepare('SELECT state FROM tasks WHERE task_id = ?').get('vi-slow00000001') as { state: string };
    db.close();
    assert.equal(slow.state, 'running', 'the running turn is untouched');
  });

  it('a NOT-glance-eligible turn keeps the normal placement: the credential question is routed (route_task runs), not glance-answered', async () => {
    setupLedger([
      { id: 'vi-slow00000011', state: 'running', request: 'migrate the whole ledger', conv: 'vi-slowconv0002' },
      { id: 'vi-ping00000012', state: 'received', request: 'what username and password to give for VNC?', conv: 'vi-slowconv0002' },
    ]);
    mockJudgeResponse = { choice: 'side-answer', confidence: 0.95 };
    const row: TypedRouteTaskRow = { task_id: 'vi-ping00000012', tenant_id: TENANT, state: 'received', source: 'text', request_text: 'what username and password to give for VNC?', transcript: null, conversation_id: 'vi-slowconv0002', feedback_about: null };
    const { d, scripts } = mkDeps(row);
    const outcome = await routeVoiceInboxTaskTyped('vi-ping00000012', { ...GCTX, ledgerPath: ledgerPath() }, d);
    assert.equal(outcome.kind, 'placed');
    assert.equal((outcome as { noRoute?: unknown }).noRoute, undefined);
    assert.ok(scripts.some(a => a.includes('--continues')), 'route_task ran with the continuation');
    assert.ok(!scripts.some(a => a.includes('--glance')));
  });
});

// ---------------------------------------------------------------------------
// 2026-11-10 WP-G1: answer content, eligibility, target, guard-safe shape.
// New exports are read through the module namespace so this file compiles
// against the unmodified source (red-first).
// ---------------------------------------------------------------------------

const GM = glanceModule as Record<string, any>;

function repoRootWith(marker: string): string {
  let dir = __dirname;
  for (let i = 0; i < 10; i++) {
    if (existsSync(join(dir, marker))) return dir;
    const up = dirname(dir);
    if (up === dir) break;
    dir = up;
  }
  throw new Error(`repo root with ${marker} not found`);
}

describe('glance content and eligibility (2026-11-10)', () => {
  it('N1 queued only: names the waiting turn and targets it', async () => {
    const conv = 'vi-g1conva00001';
    setupLedger([
      { id: 'vi-g1a000000001', state: 'routed', request: 'Book the flight to Pune for Friday.', conv, created_at: '2026-11-10T12:01:00Z' },
      { id: 'vi-g1pinga00001', state: 'received', request: 'status', conv, created_at: '2026-11-10T12:02:00Z' },
    ]);
    const out = await runGlancePreCheck({ taskId: 'vi-g1pinga00001', conversationId: conv, requestText: 'status' });
    assert.ok(out);
    assert.equal(out!.verdict, 'answer');
    assert.equal(out!.answerSummary, '"Book the flight to Pune for Friday." is waiting to start.');
    assert.equal((out as any).glanceFor, 'vi-g1a000000001');
  });

  it('N2 running plus two queued: progress from payload step, marker rows ignored', async () => {
    const conv = 'vi-g1convb00001';
    setupLedger([
      { id: 'vi-g1r00000001b', state: 'running', request: 'Audit the backups.', conv, created_at: '2026-11-10T12:00:00Z' },
      { id: 'vi-g1q10000001b', state: 'routed', request: 'Also check the NAS.', conv, created_at: '2026-11-10T12:01:00Z' },
      { id: 'vi-g1q20000001b', state: 'routed', request: 'And email me the result.', conv, created_at: '2026-11-10T12:02:00Z' },
      { id: 'vi-g1pingb00001', state: 'received', request: 'status', conv, created_at: '2026-11-10T12:03:00Z' },
    ]);
    addEvent('vi-g1r00000001b', 'task.progress', null, '{"step": "Checked 3 of 9 backup sets."}', '2026-11-10T12:00:30Z');
    addEvent('vi-g1r00000001b', 'task.progress', 'Picked up together with your other messages', '{"landed": true}', '2026-11-10T12:00:40Z');
    const out = await runGlancePreCheck({ taskId: 'vi-g1pingb00001', conversationId: conv, requestText: 'status' });
    assert.ok(out);
    assert.equal(out!.answerSummary, '"Audit the backups." is still running. Checked 3 of 9 backup sets.\n\n"Also check the NAS." and 1 more message are queued behind the running work.');
    assert.equal((out as any).glanceFor, 'vi-g1r00000001b');
  });

  it('N3 replaced turns left out, newest finished kept', async () => {
    const conv = 'vi-g1convc00001';
    setupLedger([
      { id: 'vi-g1c000000001', state: 'done', request: 'Find my passport scan.', short: 'The passport scan is in Drive.', conv, created_at: '2026-11-10T12:00:00Z' },
      { id: 'vi-g1c000000002', state: 'cancelled', request: 'Automatic follow-up [cr-1b4b8fcb]: passwords page verify.', conv, created_at: '2026-11-10T12:01:00Z' },
      { id: 'vi-g1c000000003', state: 'cancelled', request: 'Check the spare folder draft.', conv, created_at: '2026-11-10T12:02:00Z' },
      { id: 'vi-g1c000000004', state: 'running', request: 'So keep the key in the personal GitHub repo.', conv, created_at: '2026-11-10T12:03:00Z' },
      { id: 'vi-g1pingc00001', state: 'received', request: 'Where are we on this?', conv, created_at: '2026-11-10T12:04:00Z' },
    ]);
    addEvent('vi-g1c000000004', 'task.progress', null, '{"step": "Reading the vault key design."}', '2026-11-10T12:03:30Z');
    const out = await runGlancePreCheck({ taskId: 'vi-g1pingc00001', conversationId: conv, requestText: 'Where are we on this?' });
    assert.ok(out);
    assert.equal(out!.answerSummary, '"So keep the key in the personal GitHub repo." is still running. Reading the vault key design.\n\n"Find my passport scan." is done. The passport scan is in Drive.');
  });

  it('N4 prior Glance answers are not finished turns', async () => {
    const conv = 'vi-g1convd00001';
    setupLedger([
      { id: 'vi-g1d000000001', state: 'running', request: 'Migrate the store.', conv, created_at: '2026-11-10T12:00:00Z' },
      { id: 'vi-g1d000000002', state: 'done', request: 'status', summary: 'Old answer.', conv, created_at: '2026-11-10T12:01:00Z' },
      { id: 'vi-g1pingd00001', state: 'received', request: 'status', conv, created_at: '2026-11-10T12:02:00Z' },
    ]);
    addEvent('vi-g1d000000002', 'task.completed', null, '{"result_chars": 11, "glance": true}', '2026-11-10T12:01:30Z');
    const out = await runGlancePreCheck({ taskId: 'vi-g1pingd00001', conversationId: conv, requestText: 'status' });
    assert.ok(out);
    assert.ok(!out!.answerSummary!.includes('Old answer'));
    assert.ok(!out!.answerSummary!.includes('"status" is done'));
  });

  it('N5 ids stripped whole', () => {
    assert.equal(toPlainGlanceText('Automatic follow-up [cr-1b4b8fcb]: verify.'), 'Automatic follow-up: verify.');
    assert.equal(toPlainGlanceText('Task (vi-abc123def456) done'), 'Task done');
  });

  it('N6 natural chases', () => {
    assert.equal(isStatusChaseText('Where are we on this now?'), true);
    assert.equal(isStatusChaseText('Where are we now on this, by the way?'), true);
    assert.equal(isStatusChaseText('Where are we on this?'), true);
    assert.equal(isStatusChaseText('ok'), false);
  });

  it('N7 status shapes pass the wh-guard', () => {
    assert.equal(asksNewQuestion('Where are things with the export?'), false);
    assert.equal(asksNewQuestion('Where is the VNC password?'), true);
    assert.equal(asksNewQuestion('What is the capital of France?'), true);
  });

  it('N8 machine-written turn skipped', async () => {
    const conv = 'vi-g1conve00001';
    setupLedger([
      { id: 'vi-g1e000000001', state: 'running', request: 'Work.', conv, created_at: '2026-11-10T12:00:00Z' },
      { id: 'vi-g1pinge00001', state: 'received', request: 'status', conv, created_at: '2026-11-10T12:01:00Z' },
    ]);
    addEvent('vi-g1pinge00001', 'task.received', null, '{"source":"text","origin":"system"}', '2026-11-10T12:01:00Z');
    const out = await runGlancePreCheck({ taskId: 'vi-g1pinge00001', conversationId: conv, requestText: 'status' });
    assert.equal(out, null);
  });

  it('N9a G13 rule, both variants (pure)', () => {
    const f = GM.glanceSkipsForSteerPick;
    assert.equal(typeof f, 'function');
    assert.equal(f('chase-still-answered', true), false);
    assert.equal(f('chase-still-answered', false), true);
    assert.equal(f('pick-always-skips', true), true);
    assert.equal(f('pick-always-skips', false), true);
  });

  it('N9b G13 rule as shipped (integration)', async () => {
    const chaseAnswered = GM.GLANCE_STEER_PICK_RULE === 'chase-still-answered';
    assert.ok(GM.GLANCE_STEER_PICK_RULE, 'rule constant exported');
    setupLedger([
      { id: 'vi-g1f000000001', state: 'running', request: 'Work.', conv: 'vi-g1convf00001', created_at: '2026-11-10T12:00:00Z' },
      { id: 'vi-g1pingf00001', state: 'received', request: 'status', conv: 'vi-g1convf00001', created_at: '2026-11-10T12:01:00Z', steer_mode: 'interrupt' },
      { id: 'vi-g1f000000002', state: 'running', request: 'Work.', conv: 'vi-g1convf00002', created_at: '2026-11-10T12:00:00Z' },
      { id: 'vi-g1pingf00002', state: 'received', request: 'is the deploy healthy?', conv: 'vi-g1convf00002', created_at: '2026-11-10T12:01:00Z', steer_mode: 'interrupt' },
      { id: 'vi-g1f000000003', state: 'running', request: 'Work.', conv: 'vi-g1convf00003', created_at: '2026-11-10T12:00:00Z' },
      { id: 'vi-g1pingf00003', state: 'received', request: 'status', conv: 'vi-g1convf00003', created_at: '2026-11-10T12:01:00Z', steer_mode: 'auto' },
    ]);
    mockJudgeResponse = { choice: 'side-answer', confidence: 0.95 };
    const o1 = await runGlancePreCheck({ taskId: 'vi-g1pingf00001', conversationId: 'vi-g1convf00001', requestText: 'status' });
    if (chaseAnswered) assert.equal(o1?.verdict, 'answer'); else assert.equal(o1, null);
    const o2 = await runGlancePreCheck({ taskId: 'vi-g1pingf00002', conversationId: 'vi-g1convf00002', requestText: 'is the deploy healthy?' });
    assert.equal(o2, null);
    const o3 = await runGlancePreCheck({ taskId: 'vi-g1pingf00003', conversationId: 'vi-g1convf00003', requestText: 'status' });
    assert.equal(o3?.verdict, 'answer');
    mockJudgeResponse = null;
  });

  it('N10 judge request is minimal and redacted', async () => {
    const conv = 'vi-g1convg00001';
    const tok = 'ghp_' + 'A'.repeat(36);
    setupLedger([
      { id: 'vi-g1g000000001', state: 'running', request: 'Deploy with token ' + tok, conv, created_at: '2026-11-10T12:00:00Z' },
      { id: 'vi-g1pingg00001', state: 'received', request: 'is the deploy still healthy?', conv, created_at: '2026-11-10T12:01:00Z' },
    ]);
    mockJudgeResponse = { choice: 'interrupt', confidence: 0.9 };
    lastJudgeRaw = '';
    await runGlancePreCheck({ taskId: 'vi-g1pingg00001', conversationId: conv, requestText: 'is the deploy still healthy?' });
    mockJudgeResponse = null;
    assert.ok(lastJudgeRaw.length > 0, 'the judge was called');
    assert.ok(!lastJudgeRaw.includes(tok), 'token not sent');
    assert.ok(!lastJudgeRaw.includes('"bundle"'), 'bundle not sent as state');
    assert.ok(lastJudgeRaw.includes('<redacted'), 'redaction marker present');
  });

  it('N11 pre-check does not write the side session; recordGlanceAnswer does', async () => {
    const conv = 'vi-g1convh00001';
    setupLedger([
      { id: 'vi-g1h000000001', state: 'running', request: 'Work.', conv, created_at: '2026-11-10T12:00:00Z' },
      { id: 'vi-g1pingh00001', state: 'received', request: 'status', conv, created_at: '2026-11-10T12:01:00Z' },
    ]);
    const out = await runGlancePreCheck({ taskId: 'vi-g1pingh00001', conversationId: conv, requestText: 'status' });
    assert.equal(out?.verdict, 'answer');
    const sessionPath = join(paHome(), 'glance-sessions', `${conv}.json`);
    assert.equal(existsSync(sessionPath), false, 'not written by the pre-check');
    assert.equal(typeof GM.recordGlanceAnswer, 'function');
    await GM.recordGlanceAnswer({ conversationId: conv, tenantId: TENANT, question: 'status', answer: 'x.' });
    assert.equal(existsSync(sessionPath), true);
    const data = JSON.parse(await readFile(sessionPath, 'utf8'));
    const last = data.qa[data.qa.length - 1];
    assert.deepEqual({ q: last.q, a: last.a }, { q: 'status', a: 'x.' });
    assert.equal(typeof last.at, 'string');
  });

  it('N12 the ST-6 line is present', () => {
    const root = repoRootWith('pa/src/lib/model-router/glance.ts');
    const src = readFileSync(join(root, 'pa/src/lib/model-router/glance.ts'), 'utf8');
    const want = ".replace(/\\s*[\\[(]\\s*(?:vi-|tt-|cr-)[0-9a-f]{6,}\\s*[\\])]/g, '')";
    assert.ok(src.split(/\r?\n/).some((l) => l.trim() === want), 'ST-6 line present');
  });

  it('N13 guard-safe single paragraph', () => {
    const s = 'Abcdefgh ' + 'abcdefgh '.repeat(56) + 'abcdefgh.';
    const shaped = shapeGlanceAnswer(s);
    assert.ok(shaped.length <= 300, `len ${shaped.length}`);
    assert.ok(shaped.endsWith('…'));
    const root = repoRootWith('projects/voice-inbox');
    const py = readFileSync(join(root, 'projects/voice-inbox/scripts/task_complete.py'), 'utf8');
    const m = /^FLAT_PROSE_MAX_CHARS = (\d+)$/m.exec(py);
    assert.ok(m, 'FLAT_PROSE_MAX_CHARS found');
    assert.equal(GM.GLANCE_FLAT_PROSE_MAX, Number(m![1]));
  });
});

// ---------------------------------------------------------------------------
// 2026-11-10 WP-G1 verifier fixes (MAJOR-1, MINOR-1..5) + previously untested paths.
// ---------------------------------------------------------------------------

describe('glance verifier fixes (2026-11-10)', () => {
  it('MAJOR-1 machine-written turns with NO origin stamp are skipped before any judge call', async () => {
    const texts = [
      'Automatic follow-up [cr-1b4b8fcb]: passwords page verify.',
      'Condition-gated resume [cr-abc12345]: check the soak.',
      'The background work you started has finished. Summarise it for the operator.',
      'Your earlier reply on this task was a holding note. Continue the work.',
    ];
    mockJudgeResponse = { choice: 'side-answer', confidence: 0.95 };
    try {
      for (let i = 0; i < texts.length; i++) {
        const conv = `vi-g1convm0000${i}`;
        setupLedger([
          { id: `vi-g1m00000000${i}`, state: 'running', request: 'Work.', conv, created_at: '2026-11-10T12:00:00Z' },
          { id: `vi-g1pingm0000${i}`, state: 'received', request: texts[i], conv, created_at: '2026-11-10T12:01:00Z' },
        ]);
        lastJudgeRaw = '';
        const out = await runGlancePreCheck({ taskId: `vi-g1pingm0000${i}`, conversationId: conv, requestText: texts[i] });
        assert.equal(out, null, `shape ${i} skipped`);
        assert.equal(lastJudgeRaw, '', `shape ${i}: the judge was never called`);
      }
    } finally {
      mockJudgeResponse = null;
    }
  });

  it('MINOR-1 whole-utterance status shape: new "where is it ..." questions go to a helper without a judge call', async () => {
    mockJudgeResponse = { choice: 'side-answer', confidence: 0.95 };
    try {
      const texts = ['Where is it cheapest to buy a ticket?', 'Where is that file saved?'];
      for (let i = 0; i < texts.length; i++) {
        const conv = `vi-g1convn0000${i}`;
        setupLedger([
          { id: `vi-g1n00000000${i}`, state: 'running', request: 'Work.', conv, created_at: '2026-11-10T12:00:00Z' },
          { id: `vi-g1pingn0000${i}`, state: 'received', request: texts[i], conv, created_at: '2026-11-10T12:01:00Z' },
        ]);
        lastJudgeRaw = '';
        const out = await runGlancePreCheck({ taskId: `vi-g1pingn0000${i}`, conversationId: conv, requestText: texts[i] });
        assert.equal(out?.verdict, 'dispatch', texts[i]);
        assert.equal(lastJudgeRaw, '', `${texts[i]}: no judge call`);
      }
    } finally {
      mockJudgeResponse = null;
    }
    assert.equal(asksNewQuestion('Where are we on this now?'), false);
    assert.equal(asksNewQuestion('How far along is it?'), false);
    assert.equal(asksNewQuestion('Is it done?'), false);
    assert.equal(asksNewQuestion('Where are things with the export?'), false);
  });

  it('MINOR-2 bare "update" matches only exactly; filler never turns an instruction into a chase', () => {
    assert.equal(isStatusChaseText('Please update'), false);
    assert.equal(isStatusChaseText('update again'), false);
    assert.equal(isStatusChaseText('update now'), false);
    assert.equal(isStatusChaseText('Update'), true);
    assert.equal(isStatusChaseText('Updates?'), true);
    assert.equal(isStatusChaseText('any update'), true);
    assert.equal(isStatusChaseText('any updates'), true);
    assert.equal(isStatusChaseText('status update'), true);
    assert.deepEqual([...(GM.CHASE_EXACT_ONLY as ReadonlySet<string>)].sort(), ['update', 'updates']);
    assert.equal((GM.CHASE_FILLER_RE as RegExp).source.includes('by the way'), true);
  });

  it('MINOR-3 a live machine-written turn is listed as "An automatic follow-up", never by its prompt', async () => {
    const convA = 'vi-g1convo00001';
    setupLedger([
      { id: 'vi-g1o000000001', state: 'running', request: 'Condition-gated resume: run python build.py', conv: convA, created_at: '2026-11-10T12:00:00Z' },
      { id: 'vi-g1pingo00001', state: 'received', request: 'status', conv: convA, created_at: '2026-11-10T12:01:00Z' },
    ]);
    addEvent('vi-g1o000000001', 'task.received', null, '{"source":"text","origin":"system"}', '2026-11-10T12:00:00Z');
    const a = await runGlancePreCheck({ taskId: 'vi-g1pingo00001', conversationId: convA, requestText: 'status' });
    assert.equal(a?.answerSummary, 'An automatic follow-up is still running.');

    const convB = 'vi-g1convo00002';
    setupLedger([
      { id: 'vi-g1o000000002', state: 'running', request: 'Real work.', conv: convB, created_at: '2026-11-10T12:00:00Z' },
      { id: 'vi-g1o000000003', state: 'routed', request: 'Automatic follow-up [cr-1b4b8fcb]: verify the page.', conv: convB, created_at: '2026-11-10T12:01:00Z' },
      { id: 'vi-g1pingo00002', state: 'received', request: 'status', conv: convB, created_at: '2026-11-10T12:02:00Z' },
    ]);
    const b = await runGlancePreCheck({ taskId: 'vi-g1pingo00002', conversationId: convB, requestText: 'status' });
    assert.equal(b?.answerSummary, '"Real work." is still running.\n\nAn automatic follow-up is queued behind the running work.');
  });

  it('MINOR-4 earlier chase pings (received or already sent to a helper) are not listed as work', async () => {
    const conv = 'vi-g1convp00001';
    setupLedger([
      { id: 'vi-g1p000000001', state: 'running', request: 'Audit the backups.', conv, created_at: '2026-11-10T12:00:00Z' },
      { id: 'vi-g1p000000002', state: 'received', request: 'status', conv, created_at: '2026-11-10T12:01:00Z' },
      { id: 'vi-g1p000000003', state: 'running', request: 'what is happening', conv, created_at: '2026-11-10T12:02:00Z' },
      { id: 'vi-g1pingp00001', state: 'received', request: 'Where are we on this?', conv, created_at: '2026-11-10T12:03:00Z' },
    ]);
    const out = await runGlancePreCheck({ taskId: 'vi-g1pingp00001', conversationId: conv, requestText: 'Where are we on this?' });
    assert.equal(out?.answerSummary, '"Audit the backups." is still running.');
    assert.equal(out?.glanceFor, 'vi-g1p000000001');
  });

  it('MINOR-5 an unknown ledger state reads as in progress, never "did not finish"', async () => {
    const conv = 'vi-g1convq00001';
    setupLedger([
      { id: 'vi-g1q000000001', state: 'frobnicating', request: 'Index the photos.', conv, created_at: '2026-11-10T12:00:00Z' },
      { id: 'vi-g1pingq00001', state: 'received', request: 'status', conv, created_at: '2026-11-10T12:01:00Z' },
    ]);
    const out = await runGlancePreCheck({ taskId: 'vi-g1pingq00001', conversationId: conv, requestText: 'status' });
    assert.equal(out?.answerSummary, '"Index the photos." is in progress.');
    assert.equal(out?.glanceFor, 'vi-g1q000000001');
  });

  it('glanceFor priority: newest running, else asking, else queued', async () => {
    const convA = 'vi-g1convr00001';
    setupLedger([
      { id: 'vi-g1r000000001', state: 'running', request: 'Old run.', conv: convA, created_at: '2026-11-10T12:00:00Z' },
      { id: 'vi-g1r000000002', state: 'running', request: 'New run.', conv: convA, created_at: '2026-11-10T12:01:00Z' },
      { id: 'vi-g1r000000003', state: 'awaiting_input', request: 'Asker.', conv: convA, created_at: '2026-11-10T12:02:00Z' },
      { id: 'vi-g1r000000004', state: 'routed', request: 'Waiter.', conv: convA, created_at: '2026-11-10T12:03:00Z' },
      { id: 'vi-g1pingr00001', state: 'received', request: 'status', conv: convA, created_at: '2026-11-10T12:04:00Z' },
    ]);
    const a = await runGlancePreCheck({ taskId: 'vi-g1pingr00001', conversationId: convA, requestText: 'status' });
    assert.equal(a?.glanceFor, 'vi-g1r000000002');

    const convB = 'vi-g1convr00002';
    setupLedger([
      { id: 'vi-g1r000000011', state: 'awaiting_input', request: 'Asker.', conv: convB, created_at: '2026-11-10T12:02:00Z' },
      { id: 'vi-g1r000000012', state: 'routed', request: 'Waiter.', conv: convB, created_at: '2026-11-10T12:03:00Z' },
      { id: 'vi-g1pingr00002', state: 'received', request: 'status', conv: convB, created_at: '2026-11-10T12:04:00Z' },
    ]);
    const b = await runGlancePreCheck({ taskId: 'vi-g1pingr00002', conversationId: convB, requestText: 'status' });
    assert.equal(b?.glanceFor, 'vi-g1r000000011');
  });

  it('glanceFor rides the ack outcome too', async () => {
    const conv = 'vi-g1convs00001';
    setupLedger([
      { id: 'vi-g1s000000001', state: 'running', request: 'Work.', conv, created_at: '2026-11-10T12:00:00Z' },
      { id: 'vi-g1pings00001', state: 'received', request: 'ok thanks', conv, created_at: '2026-11-10T12:01:00Z' },
    ]);
    mockJudgeResponse = { choice: 'ack', confidence: 0.9 };
    try {
      const out = await runGlancePreCheck({ taskId: 'vi-g1pings00001', conversationId: conv, requestText: 'ok thanks' });
      assert.equal(out?.verdict, 'ack');
      assert.equal(out?.glanceFor, 'vi-g1s000000001');
    } finally {
      mockJudgeResponse = null;
    }
  });

  it('glanceFor falls back to the live background run\'s turn (async-work branch)', async () => {
    const conv = 'vi-g1convt00001';
    setupLedger([
      { id: 'vi-91a000000001', state: 'done', request: 'Plan the trip.', short: 'The trip is planned.', conv, created_at: '2026-11-10T12:00:00Z' },
      { id: 'vi-g1pingt00001', state: 'received', request: 'status', conv, created_at: '2026-11-10T12:01:00Z' },
    ]);
    const { busRepoSlug, observationFilePath, writerForDispatch } = await import('../src/lib/observations.js');
    const { repoRootFromModule } = await import('../src/lib/git-root.js');
    const slug = busRepoSlug(await repoRootFromModule(__filename));
    const laneId = 'g1-lane-glancefor';
    const ts = new Date(Date.now() - 60_000).toISOString();
    const file = observationFilePath(writerForDispatch(`lane-${laneId}`));
    mkdirSync(dirname(file), { recursive: true });
    await writeFile(file,
      `{"ts":"${ts}","kind":"observed","source":"window","provider":"lane","session":"lane:${laneId}",` +
      `"repo":"${slug}","pid":${process.pid},"dispatchId":"lane-${laneId}","note":"running:vi-91a000000001:brief-one",` +
      `"paths":["@dispatch:lane-${laneId}"]}\n`, 'utf8');
    try {
      const out = await runGlancePreCheck({ taskId: 'vi-g1pingt00001', conversationId: conv, requestText: 'status' });
      assert.equal(out?.verdict, 'answer');
      assert.equal(out?.glanceFor, 'vi-91a000000001');
    } finally {
      await rm(file, { force: true });
    }
  });

  it('a failed turn that was retried is not listed; the newest unretried failure is', async () => {
    const conv = 'vi-g1convu00001';
    setupLedger([
      { id: 'vi-g1u000000001', state: 'running', request: 'Work item.', conv, created_at: '2026-11-10T11:00:00Z' },
      { id: 'vi-g1u000000002', state: 'failed', request: 'Failed job.', conv, created_at: '2026-11-10T12:00:00Z' },
      { id: 'vi-g1u000000003', state: 'failed', request: 'Retried job.', conv, created_at: '2026-11-10T12:01:00Z', retried_by: 'vi-g1u000000009' },
      { id: 'vi-g1pingu00001', state: 'received', request: 'status', conv, created_at: '2026-11-10T12:02:00Z' },
    ]);
    const out = await runGlancePreCheck({ taskId: 'vi-g1pingu00001', conversationId: conv, requestText: 'status' });
    assert.ok(out);
    assert.ok(out!.answerSummary!.includes('"Failed job." did not finish.'));
    assert.ok(!out!.answerSummary!.includes('Retried job'));
  });

  it('transcribing wording: one and many', async () => {
    const convA = 'vi-g1convv00001';
    setupLedger([
      { id: 'vi-g1v000000001', state: 'running', request: 'Work item.', conv: convA, created_at: '2026-11-10T12:00:00Z' },
      { id: 'vi-g1v000000002', state: 'transcribing', request: 'x', conv: convA, created_at: '2026-11-10T12:01:00Z' },
      { id: 'vi-g1pingv00001', state: 'received', request: 'status', conv: convA, created_at: '2026-11-10T12:02:00Z' },
    ]);
    const a = await runGlancePreCheck({ taskId: 'vi-g1pingv00001', conversationId: convA, requestText: 'status' });
    assert.equal(a?.answerSummary, '"Work item." is still running.\n\nA voice message is still being transcribed.');

    const convB = 'vi-g1convv00002';
    setupLedger([
      { id: 'vi-g1v000000011', state: 'running', request: 'Work item.', conv: convB, created_at: '2026-11-10T12:00:00Z' },
      { id: 'vi-g1v000000012', state: 'transcribing', request: 'x', conv: convB, created_at: '2026-11-10T12:01:00Z' },
      { id: 'vi-g1v000000013', state: 'transcribing', request: 'y', conv: convB, created_at: '2026-11-10T12:02:00Z' },
      { id: 'vi-g1pingv00002', state: 'received', request: 'status', conv: convB, created_at: '2026-11-10T12:03:00Z' },
    ]);
    const b = await runGlancePreCheck({ taskId: 'vi-g1pingv00002', conversationId: convB, requestText: 'status' });
    assert.equal(b?.answerSummary, '"Work item." is still running.\n\n2 voice messages are still being transcribed.');
  });

  it('progress rows that are markers or bare "started" never become the progress sentence', async () => {
    const conv = 'vi-g1convw00001';
    setupLedger([
      { id: 'vi-g1w000000001', state: 'running', request: 'Work item.', conv, created_at: '2026-11-10T12:00:00Z' },
      { id: 'vi-g1pingw00001', state: 'received', request: 'status', conv, created_at: '2026-11-10T12:05:00Z' },
    ]);
    const id = 'vi-g1w000000001';
    addEvent(id, 'task.progress', null, '{"step": "Real step one."}', '2026-11-10T12:01:00Z');
    addEvent(id, 'task.progress', null, '{"step": "started"}', '2026-11-10T12:02:00Z');
    addEvent(id, 'task.progress', 'Steer landed', '{"step": "Landed step.", "steer_outcome": "queued"}', '2026-11-10T12:02:10Z');
    addEvent(id, 'task.progress', 'Group note', '{"step": "Group step.", "turn_group": "g1"}', '2026-11-10T12:02:20Z');
    addEvent(id, 'task.progress', 'Callback', '{"step": "Sched one.", "scheduled_callback": true}', '2026-11-10T12:02:30Z');
    addEvent(id, 'task.progress', 'Resolved', '{"step": "Sched two.", "scheduled_resolved": true}', '2026-11-10T12:02:40Z');
    addEvent(id, 'task.progress', 'Live input row', '{"live_input": true}', '2026-11-10T12:02:50Z');
    const out = await runGlancePreCheck({ taskId: 'vi-g1pingw00001', conversationId: conv, requestText: 'status' });
    assert.equal(out?.answerSummary, '"Work item." is still running. Real step one.');
  });
});

// ---------------------------------------------------------------------------
// 2026-11-10 WP-G1h: tool-less writer chain + hook target + delivered-only record.
// ---------------------------------------------------------------------------
describe('glance wiring (2026-11-10, WP-G1h)', () => {
  const HCTX: TypedRouteContext = {
    caller: 'test',
    repoRoot: 'R',
    ledgerPath: '',
    fileConfig: { keywordTopics: {}, inboxTopic: '-100123_900', pwaBrain: 'live' } as TypedRouteContext['fileConfig'],
  };
  const HREGISTRY = [
    { chatId: '-100123', threadId: 900, key: '-100123_900', name: 'voice-inbox', legacyString: false },
    { chatId: '-100123', threadId: 5, key: '-100123_5', name: 'health', legacyString: false },
  ];

  function hookDeps(row: TypedRouteTaskRow, glanceCode: number) {
    const scripts: string[][] = [];
    const run: RunScriptFn = async (_s, args) => {
      scripts.push(args);
      return args.includes('--glance')
        ? { stdout: '', stderr: glanceCode === 0 ? '' : 'refused', code: glanceCode }
        : { stdout: '', stderr: '', code: 0 };
    };
    const d: TypedRouteDeps = {
      claimFn: async () => ({ release: async () => {} }),
      readTaskFn: () => row,
      readRegistryFn: () => HREGISTRY as never,
      conversationTopicFn: () => '-100123_5',
      loadPaConfigFn: async () => ({ workers: [{ name: 'wa' }], model_router: { table: [{ worker: 'wa', max_tier: 'rich_toolchain', max_score: 5 }] } } as unknown as PaConfig),
      placementCandidatesFn: () => [],
      routeWorkItemDetailedFn: (async () => undefined) as unknown as TypedRouteDeps['routeWorkItemDetailedFn'],
      routeWorkItemFn: (async () => undefined) as unknown as TypedRouteDeps['routeWorkItemFn'],
      runScript: run,
    };
    return { d, scripts };
  }

  function pingRow(id: string, conv: string, text: string): TypedRouteTaskRow {
    return { task_id: id, tenant_id: TENANT, state: 'received', source: 'text', request_text: text, transcript: null, conversation_id: conv, feedback_about: null };
  }

  it('H1 delivered answers only: a refused completion records nothing; a delivered one records the pair (G10)', async () => {
    const convA = 'vi-g1hconva0001';
    setupLedger([
      { id: 'vi-g1hrun00001a', state: 'running', request: 'Work item.', conv: convA, created_at: '2026-11-10T12:00:00Z' },
      { id: 'vi-g1hping0001a', state: 'received', request: 'status', conv: convA, created_at: '2026-11-10T12:01:00Z' },
    ]);
    const a = hookDeps(pingRow('vi-g1hping0001a', convA, 'status'), 2);
    await routeVoiceInboxTaskTyped('vi-g1hping0001a', { ...HCTX, ledgerPath: ledgerPath() }, a.d);
    assert.ok(a.scripts.some((x) => x.includes('--glance')), 'the glance completion was attempted');
    assert.ok(!existsSync(join(paHome(), 'glance-sessions', `${convA}.json`)), 'refused completion: nothing remembered');

    const convB = 'vi-g1hconvb0001';
    setupLedger([
      { id: 'vi-g1hrun00001b', state: 'running', request: 'Work item.', conv: convB, created_at: '2026-11-10T12:00:00Z' },
      { id: 'vi-g1hping0001b', state: 'received', request: 'status', conv: convB, created_at: '2026-11-10T12:01:00Z' },
    ]);
    const b = hookDeps(pingRow('vi-g1hping0001b', convB, 'status'), 0);
    await routeVoiceInboxTaskTyped('vi-g1hping0001b', { ...HCTX, ledgerPath: ledgerPath() }, b.d);
    const file = join(paHome(), 'glance-sessions', `${convB}.json`);
    assert.ok(existsSync(file), 'delivered completion: the pair is remembered');
    const rec = JSON.parse(readFileSync(file, 'utf8')) as { qa: Array<{ q: string }> };
    const pairs = rec.qa;
    assert.equal(pairs[pairs.length - 1]?.q, 'status');
  });

  it('H2 the target turn rides the completion argv (ST-3)', async () => {
    const conv = 'vi-g1hconvc0001';
    setupLedger([
      { id: 'vi-g1hrun00001c', state: 'running', request: 'Work item.', conv, created_at: '2026-11-10T12:00:00Z' },
      { id: 'vi-g1hrouted001c', state: 'routed', request: 'Later.', conv, created_at: '2026-11-10T12:01:00Z' },
      { id: 'vi-g1hping0001c', state: 'received', request: 'status', conv, created_at: '2026-11-10T12:02:00Z' },
    ]);
    const h = hookDeps(pingRow('vi-g1hping0001c', conv, 'status'), 0);
    await routeVoiceInboxTaskTyped('vi-g1hping0001c', { ...HCTX, ledgerPath: ledgerPath() }, h.d);
    const argv = h.scripts.find((x) => x.includes('--glance'));
    assert.ok(argv, 'glance completion ran');
    const i = argv!.indexOf('--glance-for');
    assert.ok(i >= 0, '--glance-for present');
    assert.equal(argv![i + 1], 'vi-g1hrun00001c');
  });

  it('H3 Glance answers through the tool-less writer chain', async () => {
    const conv = 'vi-g1hconvd0001';
    setupLedger([
      { id: 'vi-g1hdone0001d', state: 'done', request: 'Earlier.', conv, worker_cli: 'claude', created_at: '2026-11-10T11:00:00Z' },
      { id: 'vi-g1hrun00001d', state: 'running', request: 'Export the data.', conv, created_at: '2026-11-10T12:00:00Z' },
      { id: 'vi-g1hping0001d', state: 'received', request: 'is the export finished?', conv, created_at: '2026-11-10T12:01:00Z' },
    ]);
    const calls: Array<Record<string, any>> = [];
    const writer = {
      loadConfigFn: async () => ({ workers: [{ name: 'claude', command: 'C:/fake/claude.exe' }] }) as unknown as PaConfig,
      prefs: { cli: {}, model: {} },
      resolutionDeps: {
        catalog: { version: 1, generatedAt: '2026-11-10T00:00:00Z', workers: { claude: { live: ['opus', 'haiku'], source: 'test', probed: false, default: 'opus' } }, deprecated: {} },
        prefs: { cli: {}, model: {} },
        runtime: { version: 1, models: {
          haiku: { aliases: [], strengths: { speed: 0.9 }, latency: 'fast', quotaBurn: 'light', cost: 'flat', asOf: '2026-11-10' },
          opus: { aliases: [], strengths: { reasoning: 0.9 }, latency: 'slow', quotaBurn: 'heavy', cost: 'flat', asOf: '2026-11-10' },
        } },
      },
      familyRunnerFn: async (call: Record<string, any>) => {
        calls.push(call);
        return { ok: true as const, stdout: JSON.stringify({ is_error: false, result: 'The export is still running.' }) };
      },
    };
    mockJudgeResponse = { choice: 'side-answer', confidence: 0.9 };
    try {
      const out = await (runGlancePreCheck as (i: unknown, d?: unknown) => Promise<any>)(
        { taskId: 'vi-g1hping0001d', conversationId: conv, requestText: 'is the export finished?' },
        { writer }
      );
      assert.equal(out?.verdict, 'answer');
      assert.equal(out?.answerSummary, 'The export is still running.');
      assert.equal(calls.length, 1);
      const args: string[] = calls[0].args;
      const t = args.indexOf('--tools');
      assert.ok(t >= 0 && args[t + 1] === '', 'tools disabled');
      assert.ok(args.includes('--safe-mode'));
    } finally {
      mockJudgeResponse = null;
    }
  });

  it('H4 a writer answer carrying a token is redacted before delivery AND before the side-session record (m3)', async () => {
    const token = 'ghp_' + 'A1b2C3d4E5f6G7h8I9j0K1l2M3n4O5p6Q7r8';
    assert.equal(token.length, 40);
    const conv = 'vi-g1hconve0001';
    setupLedger([
      { id: 'vi-g1hrun00001e', state: 'running', request: 'Export the data.', conv, created_at: '2026-11-10T12:00:00Z' },
      { id: 'vi-g1hping0001e', state: 'received', request: 'is the export finished?', conv, created_at: '2026-11-10T12:01:00Z' },
    ]);
    const restore = await useMockWriter(`The export is running. Token ${token} was seen.`);
    mockJudgeResponse = { choice: 'side-answer', confidence: 0.9 };
    try {
      const h = hookDeps(pingRow('vi-g1hping0001e', conv, 'is the export finished?'), 0);
      await routeVoiceInboxTaskTyped('vi-g1hping0001e', { ...HCTX, ledgerPath: ledgerPath() }, h.d);
      const argv = h.scripts.find((x) => x.includes('--glance'));
      assert.ok(argv, 'glance completion ran');
      assert.ok(!argv!.some((x) => x.includes(token)), 'no token in --summary/--short');
      const file = join(paHome(), 'glance-sessions', `${conv}.json`);
      assert.ok(existsSync(file), 'pair recorded');
      assert.ok(!readFileSync(file, 'utf8').includes(token), 'no token in the recorded pair');
    } finally {
      mockJudgeResponse = null;
      await restore();
    }
  });

  it('H5 a finished status-check ping that a helper answered is never the "newest finished" line', async () => {
    const conv = 'vi-g1hconvf0001';
    setupLedger([
      { id: 'vi-g1hdone0001f', state: 'done', request: 'Earlier job.', summary: 'Finished the earlier job.', conv, created_at: '2026-11-10T11:00:00Z' },
      { id: 'vi-g1hpdone001f', state: 'done', request: 'Where are we on this?', summary: 'Still going.', conv, created_at: '2026-11-10T11:30:00Z' },
      { id: 'vi-g1hrun00001f', state: 'running', request: 'Work item.', conv, created_at: '2026-11-10T12:00:00Z' },
      { id: 'vi-g1hping0001f', state: 'received', request: 'status', conv, created_at: '2026-11-10T12:01:00Z' },
    ]);
    const out = await runGlancePreCheck({ taskId: 'vi-g1hping0001f', conversationId: conv, requestText: 'status' });
    assert.ok(out?.answerSummary, 'answered');
    assert.ok(!out!.answerSummary!.includes('Where are we'), out!.answerSummary);
    assert.ok(out!.answerSummary!.includes('Earlier job'), out!.answerSummary);
  });

  it('H6 a stale failed machine turn is skipped for newest-finished; a LIVE machine turn still lists', async () => {
    const conv = 'vi-g1hconvg0001';
    setupLedger([
      { id: 'vi-g1hdone0001g', state: 'done', request: 'Real job.', summary: 'Finished the real job.', conv, created_at: '2026-11-10T11:00:00Z' },
      { id: 'vi-g1hmfail001g', state: 'failed', request: 'Automatic follow-up [cr-1b4b8fcb]: check the export.', conv, created_at: '2026-11-10T11:30:00Z' },
      { id: 'vi-g1hrun00001g', state: 'running', request: 'Work item.', conv, created_at: '2026-11-10T12:00:00Z' },
      { id: 'vi-g1hping0001g', state: 'received', request: 'status', conv, created_at: '2026-11-10T12:01:00Z' },
    ]);
    const out = await runGlancePreCheck({ taskId: 'vi-g1hping0001g', conversationId: conv, requestText: 'status' });
    assert.ok(out?.answerSummary, 'answered');
    assert.ok(!out!.answerSummary!.includes('did not finish'), out!.answerSummary);
    assert.ok(out!.answerSummary!.includes('Real job'), out!.answerSummary);

    const convB = 'vi-g1hconvh0001';
    setupLedger([
      { id: 'vi-g1hmrun0001h', state: 'running', request: 'Condition-gated resume [cr-abc12345]: check the soak.', conv: convB, created_at: '2026-11-10T12:00:00Z' },
      { id: 'vi-g1hping0001h', state: 'received', request: 'status', conv: convB, created_at: '2026-11-10T12:01:00Z' },
    ]);
    const outB = await runGlancePreCheck({ taskId: 'vi-g1hping0001h', conversationId: convB, requestText: 'status' });
    assert.ok(outB?.answerSummary?.includes('An automatic follow-up is still running.'), outB?.answerSummary);
  });

  it('H7 a failing record write after a delivered completion changes nothing: still placed, no second completion, one warn', async () => {
    const conv = 'vi-g1hconvi0001';
    setupLedger([
      { id: 'vi-g1hrun00001i', state: 'running', request: 'Work item.', conv, created_at: '2026-11-10T12:00:00Z' },
      { id: 'vi-g1hping0001i', state: 'received', request: 'status', conv, created_at: '2026-11-10T12:01:00Z' },
    ]);
    const h = hookDeps(pingRow('vi-g1hping0001i', conv, 'status'), 0);
    const d = { ...h.d, recordGlanceAnswerFn: async () => { throw new Error('disk full'); } } as TypedRouteDeps;
    const outcome = await routeVoiceInboxTaskTyped('vi-g1hping0001i', { ...HCTX, ledgerPath: ledgerPath() }, d);
    assert.equal(outcome.kind, 'placed');
    assert.equal((outcome as { noRoute?: { reason: string } }).noRoute?.reason, 'glance-answer');
    assert.equal(h.scripts.filter((x) => x.includes('--glance')).length, 1, 'no second completion');
    await flushLog();
    const logPath = join(paHome(), 'app.log.jsonl');
    const rows = existsSync(logPath)
      ? readFileSync(logPath, 'utf8').split(/\r?\n/).filter(Boolean).map((l) => JSON.parse(l) as Record<string, any>)
      : [];
    const warns = rows.filter((r) => r.action === 'glance-record-failed' && r.taskId === 'vi-g1hping0001i');
    assert.equal(warns.length, 1);
    assert.equal(warns[0].level, 'warn');
  });
});

// ---------------------------------------------------------------------------
// 2026-11-13 audit G-4 (§4b-7, incident E8 vi-f6e4e5e82889): a status-SHAPE
// question that misses isStatusChaseText takes the same deterministic chase
// path (template answer, steer-pick exemption, never the judge).
// ---------------------------------------------------------------------------

describe('glance status-shape fallback (audit G-4, 2026-11-13)', () => {
  it('SD1 isStatusShapeQuestion is exported; short status shapes match, new questions and long text do not', () => {
    const f = GM.isStatusShapeQuestion;
    assert.equal(typeof f, 'function');
    assert.equal(f('where are things with the export?'), true);
    assert.equal(f('is it done?'), true);
    assert.equal(f('how far along is it'), true);
    assert.equal(f('what time is the flight'), false);
    assert.equal(f('how far along exactly is the whole deploy right now?'), false, '>8 words');
  });

  it('SD2 an interrupt steer pick no longer skips a status-shape question — template answer, judge never called (the E8 kill)', async () => {
    const conv = 'vi-sdconva000001';
    setupLedger([
      { id: 'vi-sda00000001', state: 'running', request: 'Export the data.', conv, created_at: '2026-11-13T12:00:00Z' },
      { id: 'vi-sdping00001', state: 'received', request: 'Where are things with the export?', conv, created_at: '2026-11-13T12:01:00Z', steer_mode: 'interrupt' },
    ]);
    mockJudgeResponse = null;
    lastJudgeRaw = '';
    const out = await runGlancePreCheck({ taskId: 'vi-sdping00001', conversationId: conv, requestText: 'Where are things with the export?' });
    assert.ok(out, 'E8: an interrupt pick must NOT drop the status question');
    assert.equal(out!.verdict, 'answer');
    assert.ok(out!.answerSummary!.includes('Export the data.'), 'the deterministic template answer');
    assert.equal(lastJudgeRaw, '', 'the status-shape path never calls the judge');
  });

  it('SD3 a queue steer pick is answered the same way', async () => {
    const conv = 'vi-sdconvb000001';
    setupLedger([
      { id: 'vi-sdb00000001', state: 'running', request: 'Export the data.', conv, created_at: '2026-11-13T12:00:00Z' },
      { id: 'vi-sdping00002', state: 'received', request: 'Is it done?', conv, created_at: '2026-11-13T12:01:00Z', steer_mode: 'queue' },
    ]);
    mockJudgeResponse = null;
    lastJudgeRaw = '';
    const out = await runGlancePreCheck({ taskId: 'vi-sdping00002', conversationId: conv, requestText: 'Is it done?' });
    assert.ok(out);
    assert.equal(out!.verdict, 'answer');
    assert.ok(out!.answerSummary!.includes('Export the data.'));
    assert.equal(lastJudgeRaw, '');
  });

  it('SD4 a new question under an interrupt pick still skips glance entirely', async () => {
    const conv = 'vi-sdconvc000001';
    setupLedger([
      { id: 'vi-sdc00000001', state: 'running', request: 'Export the data.', conv, created_at: '2026-11-13T12:00:00Z' },
      { id: 'vi-sdping00003', state: 'received', request: 'What time is the flight?', conv, created_at: '2026-11-13T12:01:00Z', steer_mode: 'interrupt' },
    ]);
    const out = await runGlancePreCheck({ taskId: 'vi-sdping00003', conversationId: conv, requestText: 'What time is the flight?' });
    assert.equal(out, null, 'a non-chase, non-status-shape question still honors the steer pick');
  });

  it('SD5 re-anchor (vi-f22b39ce3cf1): a >8-word status-adjacent question reaches the JUDGE (2026-11-17 supersession of the interrogative preempt)', async () => {
    // 2026-11-13 (audit G-4) sent long status-adjacent text to the judge.
    // 2026-11-16 (vi-582f267d6d37) intercepted this class deterministically
    // before the judge. 2026-11-17 supersedes that: the judge is consulted
    // WITH the conversation's recent turns and decides itself; the dispatch
    // here comes from the mocked interrupt pick, not a preempt.
    const conv = 'vi-sdconvd000001';
    setupLedger([
      { id: 'vi-sdd00000001', state: 'running', request: 'Deploy the site.', conv, created_at: '2026-11-13T12:00:00Z' },
      { id: 'vi-sdping00004', state: 'received', request: 'How far along exactly is the whole deploy right now?', conv, created_at: '2026-11-13T12:01:00Z' },
    ]);
    mockJudgeResponse = { choice: 'interrupt', confidence: 0.9 };
    lastJudgeRaw = '';
    try {
      const out = await runGlancePreCheck({ taskId: 'vi-sdping00004', conversationId: conv, requestText: 'How far along exactly is the whole deploy right now?' });
      assert.ok(out);
      assert.equal(out!.verdict, 'dispatch', 'the judge\'s interrupt dispatches');
      assert.ok(lastJudgeRaw.includes('How far along exactly is the whole deploy right now?'), 'the judge is consulted — no preempt decides before it');
    } finally {
      mockJudgeResponse = null;
    }
  });

  it('SD6 a status-shape question with no steer pick answers via the template — no writer, no judge', async () => {
    const conv = 'vi-sdconve000001';
    await rm(join(paHome(), 'secrets.env'), { force: true }); // no Groq key: a writer call would fail the run
    setupLedger([
      { id: 'vi-sde00000001', state: 'running', request: 'Export the data.', conv, created_at: '2026-11-13T12:00:00Z' },
      { id: 'vi-sdping00005', state: 'received', request: 'Where are things with the export?', conv, created_at: '2026-11-13T12:01:00Z' },
    ]);
    mockJudgeResponse = null;
    lastJudgeRaw = '';
    const out = await runGlancePreCheck({ taskId: 'vi-sdping00005', conversationId: conv, requestText: 'Where are things with the export?' });
    assert.ok(out);
    assert.equal(out!.verdict, 'answer');
    assert.ok(out!.answerSummary!.includes('Export the data.'));
    assert.equal(lastJudgeRaw, '', 'template path — no model call anywhere');
  });
});
