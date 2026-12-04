import './test-env-guard.js';

import { describe, it, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { createTempPaHome, createTempSecrets, cleanup } from './helpers.js';
import { notifyUser } from '../src/lib/notify.js';
import { notifyCommand } from '../src/commands/notify-cmd.js';

let tempDir: string;

beforeEach(async () => {
  tempDir = await createTempPaHome();
});

afterEach(async () => {
  await cleanup(tempDir);
});

describe('notifyCommand — argument parsing', () => {
  // Rather than spawning a subprocess, test the notifyUser function directly
  // (notifyCommand is a thin wrapper). CLI flag parsing is exercised in e2e.

  it('notifyUser returns sent=false without token', async () => {
    const result = await notifyUser('Test Subject', 'Test body', {
      dedupKey: 'test-dedup',
    });
    assert.equal(result.sent, false);
    assert.equal(result.suppressed, false);
  });

  it('notifyUser passes through topic override', async () => {
    const result = await notifyUser('Test', 'body', {
      topic: { chat_id: '-100999', thread_id: 42 },
    });
    // Without token, always sent=false
    assert.equal(result.sent, false);
  });

  it('notifyUser passes through severity', async () => {
    const result = await notifyUser('Test', 'body', {
      severity: 'error',
    });
    assert.equal(result.sent, false);
  });
});

// ---------------------------------------------------------------------------
// `pa notify` route resolution (2026-07-21; realigned 2026-11-23 post-WP-06).
//
// `--topic-thread N` used to pair the requested thread with an ENV-ONLY chat id,
// which is '' on every deployment whose PA_ALERTS_CHAT_ID lives in secrets.env.
// The chat still comes from the same secrets-aware resolver notifyUser uses;
// the flag overrides the THREAD only. Since the telegram-elimination wave
// (WP-06) the ONLY transport is the pwa card door, so the old telegram fetch
// mock is gone: a spied cardFn (the deps.delivery seam notifyCommand carries)
// observes the delivery, and the resolved destination surfaces as the card's
// homeTopic key `<chatId>_<threadId>` (operator-output §1.2's 'topic' arm).
// ---------------------------------------------------------------------------

describe('notifyCommand — route resolution', () => {
  const KEYS = [
    'PA_ALERTS_CHAT_ID',
    'PA_ALERTS_THREAD_ID',
    'PA_ALERTS_CONVERSATION',
    'PA_NOTIFY_DISABLED',
    // notifyUser's send races a hard timeout (sendTimeoutMs). The FIRST
    // delivery in the process pays the demux's cold module imports, which
    // under a loaded machine can exceed the 5 s default and win the race as
    // 'timeout-unknown-outcome' before the spied cardFn is ever reached —
    // a runner-speed flake, not a product defect. The knob exists for
    // exactly this; widen it for the describe and restore via KEYS.
    'PA_NOTIFY_TIMEOUT_MS',
  ];
  let savedEnv: Record<string, string | undefined>;
  let originalLog: typeof console.log;

  beforeEach(() => {
    savedEnv = {};
    for (const key of KEYS) {
      savedEnv[key] = process.env[key];
      delete process.env[key];
    }
    process.env.PA_NOTIFY_TIMEOUT_MS = '30000';
    originalLog = console.log;
    console.log = () => {}; // notifyCommand prints its outcome; keep test output clean
  });

  afterEach(() => {
    // notifyCommand copies secrets.env into process.env — restore every key it
    // could have introduced, not just the ones this test set.
    for (const key of KEYS) {
      if (savedEnv[key] !== undefined) process.env[key] = savedEnv[key];
      else delete process.env[key];
    }
    console.log = originalLog;
  });

  it('pairs --topic-thread with the chat resolved from secrets.env', async () => {
    await createTempSecrets(tempDir, 'PA_ALERTS_CHAT_ID=-100777\nPA_ALERTS_THREAD_ID=42\n');
    const homeTopics: Array<string | undefined> = [];

    await notifyCommand(
      ['--subject', 'S', '--body', 'B', '--topic-thread', '1234'],
      {
        delivery: {
          cardFn: async (card) => {
            homeTopics.push(card.homeTopic);
            return { ok: true, taskId: 'vi-000000000000' };
          },
        },
      },
    );

    assert.equal(homeTopics.length, 1, 'expected exactly one card delivery');
    assert.equal(
      homeTopics[0],
      '-100777_1234',
      'the chat must come from secrets.env, not an env-only getter; --topic-thread overrides the thread',
    );
  });

  it('uses the resolved pa-alerts thread when --topic-thread is omitted', async () => {
    await createTempSecrets(tempDir, 'PA_ALERTS_CHAT_ID=-100777\nPA_ALERTS_THREAD_ID=42\n');
    const homeTopics: Array<string | undefined> = [];

    await notifyCommand(
      ['--subject', 'S', '--body', 'B'],
      {
        delivery: {
          cardFn: async (card) => {
            homeTopics.push(card.homeTopic);
            return { ok: true, taskId: 'vi-000000000000' };
          },
        },
      },
    );

    assert.equal(homeTopics.length, 1);
    assert.equal(homeTopics[0], '-100777_42');
  });
});
