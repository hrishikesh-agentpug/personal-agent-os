import './test-env-guard.js';

import { describe, it, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { mkdir, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import Database from 'better-sqlite3';
import { createTempPaHome, cleanup } from './helpers.js';
import { refCommand } from '../src/commands/ref.js';
import { voiceInboxLedgerPath } from '../src/lib/voice-inbox-ledger.js';

let tempDir: string;

beforeEach(async () => {
  tempDir = await createTempPaHome();
});

afterEach(async () => {
  await cleanup(tempDir);
});

const ROOT_TASK = 'vi-100000000001';
const FOLLOWUP_2 = 'vi-100000000002';
const FOLLOWUP_3 = 'vi-100000000003';
const UNRELATED_TASK = 'vi-200000000001';
const CHOICE_REQUEST = 'ir-000000000001';
const SECRET_REQUEST = 'ir-000000000002';
const SECRET_SENTINEL = 'SECRET_SENTINEL_12345';

async function buildFixtureLedger(): Promise<void> {
  await mkdir(join(tempDir, 'voice-inbox'), { recursive: true });
  const db = new Database(voiceInboxLedgerPath());
  try {
    db.exec(`CREATE TABLE tasks (
      task_id TEXT PRIMARY KEY,
      tenant_id TEXT NOT NULL,
      source TEXT NOT NULL,
      transcript TEXT,
      request_text TEXT NOT NULL,
      state TEXT NOT NULL,
      routed_to TEXT,
      routing_reason TEXT,
      result_summary TEXT,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL,
      conversation_id TEXT NOT NULL DEFAULT ''
    )`);

    db.exec(`CREATE TABLE input_requests (
      request_id TEXT PRIMARY KEY,
      task_id TEXT NOT NULL,
      kind TEXT NOT NULL,
      prompt TEXT NOT NULL,
      params_json TEXT NOT NULL DEFAULT '{}',
      status TEXT NOT NULL,
      answer_pointer TEXT,
      created_at TEXT NOT NULL,
      answered_at TEXT
    )`);

    db.exec(`CREATE TABLE conversation_meta (
      conversation_id TEXT PRIMARY KEY,
      tenant_id TEXT NOT NULL,
      title TEXT,
      recap TEXT,
      next_action TEXT,
      updated_at TEXT NOT NULL
    )`);

    const insertTask = db.prepare(
      `INSERT INTO tasks (task_id, tenant_id, source, request_text, state, result_summary, created_at, updated_at, conversation_id)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`
    );

    // Tasks inserted OUT OF created_at order:
    //   INSERT order: 003 (earliest) -> 002 (latest) -> 001 (root, middle)
    //   Expected output order (created_at ASC, task_id ASC): 003, 001, 002

    // Task 3 (followup, earliest created_at) — answered secret request
    insertTask.run(FOLLOWUP_3, 't-1', 'text', 'what are the follow-up items', 'done', 'summary for task 3',
      '2026-01-01T09:59:00.000Z', '2026-01-01T10:00:00.000Z', ROOT_TASK);

    // Task 2 (followup, latest created_at) — answered choice request, empty result_summary
    insertTask.run(FOLLOWUP_2, 't-1', 'text', 'pick the best option', 'done', '',
      '2026-01-01T10:01:00.000Z', '2026-01-01T10:02:00.000Z', ROOT_TASK);

    // Task 1 (root, middle created_at)
    insertTask.run(ROOT_TASK, 't-1', 'text', 'root request text', 'done', 'root summary text',
      '2026-01-01T10:00:00.000Z', '2026-01-01T10:00:30.000Z', ROOT_TASK);

    // Answered choice input_request on task 2 — real answer file with readable text
    const answersDir = join(tempDir, 'voice-inbox', 'answers');
    const choiceAnswerDir = join(answersDir, FOLLOWUP_2);
    await mkdir(choiceAnswerDir, { recursive: true });
    const choiceAnswerPath = join(choiceAnswerDir, CHOICE_REQUEST + '.txt');
    await writeFile(choiceAnswerPath, 'option B', 'utf8');

    db.prepare(
      `INSERT INTO input_requests (request_id, task_id, kind, prompt, params_json, status, answer_pointer, created_at, answered_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`
    ).run(
      CHOICE_REQUEST, FOLLOWUP_2, 'choice', 'which option do you prefer', '{}', 'answered', choiceAnswerPath,
      '2026-01-01T10:00:30.000Z', '2026-01-01T10:00:45.000Z'
    );

    // Answered secret input_request on task 3 — answer file contains sentinel (NEVER read)
    const secretAnswerDir = join(answersDir, FOLLOWUP_3);
    await mkdir(secretAnswerDir, { recursive: true });
    const secretAnswerPath = join(secretAnswerDir, SECRET_REQUEST + '.txt');
    await writeFile(secretAnswerPath, SECRET_SENTINEL, 'utf8');

    db.prepare(
      `INSERT INTO input_requests (request_id, task_id, kind, prompt, params_json, status, answer_pointer, created_at, answered_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`
    ).run(
      SECRET_REQUEST, FOLLOWUP_3, 'secret', 'enter your password', '{}', 'answered', secretAnswerPath,
      '2026-01-01T09:59:15.000Z', '2026-01-01T09:59:30.000Z'
    );

    // Conversation meta for the root — gives it a title
    db.prepare(
      `INSERT INTO conversation_meta (conversation_id, tenant_id, title, updated_at)
       VALUES (?, ?, ?, ?)`
    ).run(ROOT_TASK, 't-1', 'Test Conversation One', '2026-01-01T10:00:00.000Z');

    // Unrelated second conversation
    insertTask.run(UNRELATED_TASK, 't-2', 'text', 'completely unrelated request', 'done', 'unrelated summary',
      '2026-01-01T11:00:00.000Z', '2026-01-01T11:00:30.000Z', UNRELATED_TASK);
  } finally {
    db.close();
  }
}

async function captureRefCommand(refId: string): Promise<{ output: string; error: Error | null }> {
  const originalLog = console.log;
  const originalError = console.error;
  const originalWarn = console.warn;
  let captured = '';
  console.log = (...args: unknown[]) => { captured += args.join(' ') + '\n'; };
  console.error = () => {};
  console.warn = () => {};
  let error: Error | null = null;
  try {
    await refCommand(refId);
  } catch (e) {
    error = e as Error;
  } finally {
    console.log = originalLog;
    console.error = originalError;
    console.warn = originalWarn;
  }
  return { output: captured, error };
}

describe('refCommand — vi- conversation transcript (DD-ref-build)', () => {
  it('prints full conversation for the root task id in created_at order', async () => {
    await buildFixtureLedger();
    const { output, error } = await captureRefCommand(ROOT_TASK);

    // Should not throw for a known vi- id
    assert.equal(error, null, 'refCommand must not throw for a known vi- id');

    // (d) unrelated conversation must not appear
    assert.ok(!output.includes(UNRELATED_TASK), 'unrelated conversation id must not appear in output');
    assert.ok(!output.includes('unrelated'), 'unrelated request text must not appear in output');

    // (c) secret sentinel must NEVER appear — the file is never read for secret kind
    assert.ok(!output.includes(SECRET_SENTINEL), 'secret answer sentinel must never appear in output');

    // (b) choice answer text must be printed
    assert.ok(output.includes('Answer: option B'), 'choice answer text must be printed');

    // (a) all three tasks appear, in created_at ASC order: 003, 001, 002
    const pos3 = output.indexOf(`] ${FOLLOWUP_3} (`);
    const pos1 = output.indexOf(`] ${ROOT_TASK} (`);
    const pos2 = output.indexOf(`] ${FOLLOWUP_2} (`);
    assert.ok(pos3 >= 0, 'followup-3 must appear in output');
    assert.ok(pos1 >= 0, 'root task must appear in output');
    assert.ok(pos2 >= 0, 'followup-2 must appear in output');
    assert.ok(pos3 < pos1, 'task 003 (earliest) must precede root task in output');
    assert.ok(pos1 < pos2, 'root task must precede task 002 (latest) in output');

    // Exact You: lines
    assert.ok(output.includes('You: what are the follow-up items'), 'exact You: text for task 3');
    assert.ok(output.includes('You: root request text'), 'exact You: text for root task');
    assert.ok(output.includes('You: pick the best option'), 'exact You: text for task 2');

    // Exact Assistant: lines (only for tasks with non-empty result_summary)
    assert.ok(output.includes('Assistant: summary for task 3'), 'exact Assistant: text for task 3');
    assert.ok(output.includes('Assistant: root summary text'), 'exact Assistant: text for root task');
    // Task 2 has empty result_summary — must NOT have an Assistant line for it

    // Conversation header
    assert.ok(output.includes(`conversation: ${ROOT_TASK}  (Test Conversation One)`), 'conversation header with id and title');
    assert.ok(output.includes('tasks: 3'), 'header must state task count');
  });

  it('prints full conversation for a follow-up task id (resolves conversation_id)', async () => {
    await buildFixtureLedger();
    const { output, error } = await captureRefCommand(FOLLOWUP_2);

    assert.equal(error, null, 'refCommand must not throw for a known follow-up vi- id');

    // Same three tasks, same order, same conversation id
    assert.ok(output.includes(`conversation: ${ROOT_TASK}  (Test Conversation One)`), 'followup resolves to root conversation');
    assert.ok(output.includes('tasks: 3'), 'header must state task count');
    const pos3 = output.indexOf(`] ${FOLLOWUP_3} (`);
    const pos1 = output.indexOf(`] ${ROOT_TASK} (`);
    const pos2 = output.indexOf(`] ${FOLLOWUP_2} (`);
    assert.ok(pos3 >= 0 && pos1 >= 0 && pos2 >= 0, 'all three tasks must appear');
    assert.ok(pos3 < pos1 && pos1 < pos2, 'tasks must be in created_at ASC order');
    assert.ok(output.includes('Answer: option B'), 'choice answer text must be printed');
    assert.ok(!output.includes(SECRET_SENTINEL), 'secret sentinel must not appear');
    assert.ok(!output.includes(UNRELATED_TASK), 'unrelated conversation must not appear');
  });

  it('rejects an unknown vi- id with the exact ledger-not-found message', async () => {
    await buildFixtureLedger();
    const { error } = await captureRefCommand('vi-000000000000');
    assert.ok(error, 'refCommand must throw for an unknown vi- id');
    assert.equal(error.message, 'Conversation not found in the voice-inbox ledger: vi-000000000000');
  });

  it('non-vi id still produces todays Ref not found error (byte-identical behavior)', async () => {
    await buildFixtureLedger();
    const { error } = await captureRefCommand('s-ZZZZ');
    assert.ok(error, 'refCommand must throw for an unknown ref');
    assert.equal(error.message, 'Ref not found within recent history (scanned last 10k entries of conversation-history.jsonl and app.log.jsonl).');
  });
});
