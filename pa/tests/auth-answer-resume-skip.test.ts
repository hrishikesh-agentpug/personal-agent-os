/**
 * AF-07 (audit-fix wave, race 11) — `pa auth answer` logs an answer whose
 * resume was not queued.
 *
 * `deliverAnswer` records the answer in the ledger even when the steer append
 * fails — and when it does, nothing resumes the waiting worker until the
 * fallback replays the task. The fix: ONE warn line on
 * `steer_skipped_reason: 'append-failed'`, and NO line for a queued resume
 * (`steer_queued: true`) or for a standing auth task with no worker to resume
 * (`'no-routed-to'` — `pa auth wait` is its consumer).
 *
 * deliverAnswer is called in-process with injected deps (D10 convention: no
 * pa test touches the real projects/voice-inbox/dist); the log is asserted on
 * through the real log module, drained with flushLog before reading.
 */

import './test-env-guard.js';
import { describe, it, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { createTempPaHome, cleanup } from './helpers.js';
import { writeRow, type AuthRequestRow } from '../src/lib/auth/store.js';
import { deliverAnswer, type BrokerDeps } from '../src/lib/auth/broker-api.js';
import { flushLog } from '../src/lib/log.js';

const TASK_ID = 'vi-aaaaaaaaaaaa';
const TENANT = 't-42';
const REQUEST_ID = 'ir-aaaaaaaaaaaa';

const WARN_MESSAGE = 'answer recorded but the waiting task was not resumed';

function makeRow(): AuthRequestRow {
  // Row shape copied from pa/tests/auth-cmd.test.ts (store round-trip contract).
  return {
    request_id: REQUEST_ID,
    task_id: TASK_ID,
    tenant_id: TENANT,
    shape: 'S4',
    provider: 'some-api',
    kind: 'secret',
    status: 'pending',
    created_at: new Date().toISOString(),
    expires_at: new Date(Date.now() + 3600_000).toISOString(),
    state: null,
    code_verifier: null,
    redirect_uri: null,
    auth_id: null,
    answer_pointer: null,
    delivered_at: null,
  };
}

function depsWithOutcome(outcome: unknown): BrokerDeps {
  return {
    repoRootFn: async () => process.env.PA_HOME as string,
    loadVoiceInboxModules: (async () =>
      ({
        ledger: { openLedger: (_path: string) => ({ close() {} }) },
        config: {
          ledgerPath: () => join(process.env.PA_HOME as string, 'ledger.sqlite'),
          routeQueuePath: () => join(process.env.PA_HOME as string, 'route-queue.jsonl'),
          answersDir: () => join(process.env.PA_HOME as string, 'answers'),
        },
        answerResume: { answerAndResume: async () => outcome },
      }) as any) as BrokerDeps['loadVoiceInboxModules'],
  };
}

function appLogLines(): any[] {
  const file = join(process.env.PA_HOME as string, 'app.log.jsonl');
  if (!existsSync(file)) return [];
  return readFileSync(file, 'utf8')
    .split('\n')
    .filter((l) => l.trim() !== '')
    .map((l) => JSON.parse(l) as any);
}

function resumeSkipWarnLines(lines: any[]): any[] {
  return lines.filter(
    (e) =>
      e.level === 'warn' &&
      e.module === 'auth-broker' &&
      e.message === WARN_MESSAGE
  );
}

let dir: string;

beforeEach(async () => {
  dir = await createTempPaHome();
  writeRow(makeRow());
});

afterEach(async () => {
  await flushLog();
  await cleanup(dir);
});

describe('deliverAnswer — answer recorded but resume not queued (AF-07)', () => {
  it('AS1: an append-failed outcome is logged once', async () => {
    await deliverAnswer(
      REQUEST_ID,
      'v',
      undefined,
      depsWithOutcome({ steer_queued: false, steer_skipped_reason: 'append-failed' })
    );
    await flushLog();
    const lines = resumeSkipWarnLines(appLogLines());
    assert.equal(lines.length, 1);
    assert.equal(lines[0].requestId, REQUEST_ID);
    assert.equal(lines[0].taskId, TASK_ID);
    assert.equal(lines[0].reason, 'append-failed');
  });

  it('AS2: a queued resume is not logged', async () => {
    await deliverAnswer(REQUEST_ID, 'v', undefined, depsWithOutcome({ steer_queued: true }));
    await flushLog();
    assert.equal(resumeSkipWarnLines(appLogLines()).length, 0);
  });

  it('AS3: a standing auth task (no worker) is not logged', async () => {
    await deliverAnswer(
      REQUEST_ID,
      'v',
      undefined,
      depsWithOutcome({ steer_queued: false, steer_skipped_reason: 'no-routed-to' })
    );
    await flushLog();
    assert.equal(resumeSkipWarnLines(appLogLines()).length, 0);
  });
});
