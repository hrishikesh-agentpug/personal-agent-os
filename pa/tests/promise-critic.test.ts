// Promise-critic unit tests (moved from the bot's rules-critic.ts into pa,
// 2026-10-16 — ONE phrase list + ONE critic for the bot human lane and the
// voice-inbox PWA lane). Behavior is UNCHANGED from the bot-lane original: a
// promise-shaped worker reply whose turn dispatched an async job but armed no
// follow-up mechanism records one violation row in rules-violations.jsonl;
// every other combination records nothing.
import { rmSync, writeFileSync, existsSync, readFileSync, mkdirSync } from 'fs';
import { join } from 'path';
import { tmpdir } from 'os';
import { describe, it, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { runPromiseCritic, PROMISE_PHRASES } from '../src/lib/promise-critic.js';
import { resetRedactCache } from '../src/lib/redact.js';

const TEST_HOME = join(tmpdir(), `pa-test-promise-critic-${process.pid}`);

function readViolations(): Array<Record<string, unknown>> {
  const p = join(TEST_HOME, 'rules-violations.jsonl');
  if (!existsSync(p)) return [];
  return readFileSync(p, 'utf8')
    .split('\n')
    .filter((l) => l.trim())
    .map((l) => JSON.parse(l));
}

describe('promise-critic', () => {
  beforeEach(() => {
    if (existsSync(TEST_HOME)) rmSync(TEST_HOME, { recursive: true, force: true });
    mkdirSync(TEST_HOME, { recursive: true });
    process.env.PA_HOME = TEST_HOME;
    resetRedactCache();
  });

  afterEach(() => {
    resetRedactCache();
    if (existsSync(TEST_HOME)) rmSync(TEST_HOME, { recursive: true, force: true });
    delete process.env.PA_HOME;
  });

  it('promise phrase + async job + no follow-up records exactly one unarmed_promise row', () => {
    runPromiseCritic({
      text: "Sure — I'll check them the next time you message.",
      chatId: -1001234567890,
      threadId: 5001,
      refId: 's-test0001',
      asyncJobDispatched: true,
      followUpArmed: false,
    });

    const rows = readViolations();
    assert.equal(rows.length, 1);
    assert.equal(rows[0].check_kind, 'unarmed_promise');
    assert.equal(rows[0].reply_ref_id, 's-test0001');
    assert.equal(rows[0].chat_id, -1001234567890);
    assert.equal(rows[0].thread_id, 5001);
    assert.equal(rows[0].rule_id, 'promise-detector');
    assert.ok(typeof rows[0].matched_phrase === 'string' && rows[0].matched_phrase.length > 0, 'matched phrase recorded');
    assert.ok(String(rows[0].excerpt).includes("I'll check"), 'excerpt keeps the promise context');
  });

  it('a null refId (the vi lane has none) records a null reply_ref_id', () => {
    runPromiseCritic({
      text: "I'll check them the next time you message.",
      chatId: 0,
      threadId: 5,
      refId: null,
      asyncJobDispatched: true,
      followUpArmed: false,
    });
    const rows = readViolations();
    assert.equal(rows.length, 1);
    assert.equal(rows[0].reply_ref_id, null);
  });

  it('promise phrase with NO async job dispatched records nothing', () => {
    runPromiseCritic({
      text: "I'll check them the next time you message.",
      chatId: -1001234567890,
      threadId: 5001,
      refId: 's-test0002',
      asyncJobDispatched: false,
      followUpArmed: false,
    });
    assert.equal(readViolations().length, 0, 'no async job → no violation');
  });

  it('promise phrase + async job + armed follow-up records nothing', () => {
    runPromiseCritic({
      text: "I'll report back once it's done.",
      chatId: -1001234567890,
      threadId: 5001,
      refId: 's-test0003',
      asyncJobDispatched: true,
      followUpArmed: true,
    });
    assert.equal(readViolations().length, 0, 'armed follow-up → no violation');
  });

  it('no promise phrase + async job + no follow-up records nothing', () => {
    runPromiseCritic({
      text: 'The calendar shows three workouts this week, all synced.',
      chatId: -1001234567890,
      threadId: 5001,
      refId: 's-test0004',
      asyncJobDispatched: true,
      followUpArmed: false,
    });
    assert.equal(readViolations().length, 0, 'no promise shape → no violation');
  });

  it('matching is case-insensitive on every pinned phrase', () => {
    for (const phrase of PROMISE_PHRASES) {
      runPromiseCritic({
        text: `Noted. ${phrase.toUpperCase()} shortly.`,
        chatId: -1001234567890,
        threadId: 5001,
        refId: 's-test0005',
        asyncJobDispatched: true,
        followUpArmed: false,
      });
    }
    const rows = readViolations();
    assert.equal(rows.length, PROMISE_PHRASES.length, 'every pinned phrase matches (uppercased input)');
    const matched = new Set(rows.map((r) => r.matched_phrase));
    assert.equal(matched.size, PROMISE_PHRASES.length, 'each row names its own phrase');
  });

  it('never throws on garbage inputs', () => {
    assert.doesNotThrow(() =>
      runPromiseCritic({ text: '', chatId: 0, threadId: 0, refId: '', asyncJobDispatched: false, followUpArmed: false })
    );
    assert.doesNotThrow(() =>
      runPromiseCritic({ text: "i'll check", chatId: -1, threadId: -1, refId: 'x', asyncJobDispatched: true, followUpArmed: false })
    );
  });

  it('logged excerpt keeps the scrub: secrets.env literal is redacted in the violations row', () => {
    const OPERATOR_NAME = 'OperatorNameFixture';
    writeFileSync(join(TEST_HOME, 'secrets.env'), `PA_USER_NAME=${OPERATOR_NAME}\n`, 'utf8');
    resetRedactCache();
    try {
      runPromiseCritic({
        text: `will report after ${OPERATOR_NAME} signs the draft`,
        chatId: -1001234567890,
        threadId: 5001,
        refId: 's-test0006',
        asyncJobDispatched: true,
        followUpArmed: false,
      });
      const rows = readViolations();
      assert.equal(rows.length, 1);
      const excerpt = String(rows[0].excerpt);
      assert.ok(!excerpt.includes(OPERATOR_NAME), 'logged copy must NOT keep the name');
      assert.ok(excerpt.includes('<redacted:PA_USER_NAME>'), 'placeholder recorded instead');
    } finally {
      resetRedactCache();
    }
  });
});
