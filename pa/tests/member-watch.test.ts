import './test-env-guard.js';

import { describe, it, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync } from 'fs';
import { mkdir, writeFile } from 'fs/promises';
import { join } from 'path';
import { createTempPaHome, cleanup } from './helpers.js';
import { watchCommand } from '../src/commands/watch.js';
import {
  addWatchJob,
  listWatchJobs,
  runWatchTick,
  type WatchInput,
  type WatchNotifyFn,
} from '../src/lib/watch-jobs.js';

// Member capabilities wave (2026-11-30), WP-B. Fixture values are the fixed
// literals from the spec's §4 common fixture block.
const TENANT = 't-1700000000009';
const HER_TASK = 'vi-9a9a9a9a9a9a';
const HER_OTHER_TASK = 'vi-9b9b9b9b9b9b';
const FOREIGN_TASK = 'vi-abababababab';
const REFUSAL = "That isn't available from this account.";

let dir: string;
let space: string;
let memberEnv: Record<string, string>;
let consoleLogOutput: string[];
let consoleErrorOutput: string[];
let originalConsoleLog: typeof console.log;
let originalConsoleError: typeof console.error;

function joinedLog(): string {
  return consoleLogOutput.join('\n');
}

function joinedError(): string {
  return consoleErrorOutput.join('\n');
}

interface NotifyCall {
  subject: string;
  body: string;
  opts?: Record<string, any>;
}

function recordingNotify(): { fn: WatchNotifyFn; calls: NotifyCall[] } {
  const calls: NotifyCall[] = [];
  const fn: WatchNotifyFn = async (subject, body, opts) => {
    calls.push({ subject, body, opts: opts as Record<string, any> | undefined });
    return { sent: true, suppressed: false };
  };
  return { fn, calls };
}

interface QueueCall {
  taskId: string;
  prompt: string;
  triggerSummary?: string;
}

function recordingQueue(): {
  fn: (taskId: string, prompt: string, triggerSummary?: string) => Promise<boolean>;
  calls: QueueCall[];
} {
  const calls: QueueCall[] = [];
  const fn = async (taskId: string, prompt: string, triggerSummary?: string): Promise<boolean> => {
    calls.push({ taskId, prompt, triggerSummary });
    return true;
  };
  return { fn, calls };
}

/**
 * The member routing invariant this suite asserts: a member's terminal watch
 * report NEVER reaches the operator's delivery door, and lands as exactly one
 * system turn in her own conversation. Used by MW3; NC-B1 feeds it the operator
 * call record of MW5 and requires it to throw.
 */
function assertMemberRouted(notifyCalls: NotifyCall[], queueCalls: QueueCall[]): void {
  assert.equal(notifyCalls.length, 0, 'a member report never reaches the operator delivery door');
  assert.equal(queueCalls.length, 1, 'exactly one system turn goes into her conversation');
}

beforeEach(async () => {
  dir = await createTempPaHome();
  space = join(dir, 'spaces', 'members', TENANT);
  await mkdir(space, { recursive: true });
  memberEnv = {
    PA_WORKER_TENANT_ROLE: 'member',
    PA_VOICE_INBOX_TENANT: TENANT,
    PA_VOICE_INBOX_TASK_IDS: `${HER_TASK},${HER_OTHER_TASK}`,
    PA_MEMBER_SPACE_DIR: space,
  };
  consoleLogOutput = [];
  consoleErrorOutput = [];
  originalConsoleLog = console.log;
  originalConsoleError = console.error;
  console.log = (...args: any[]) => {
    consoleLogOutput.push(args.map((a) => (typeof a === 'string' ? a : JSON.stringify(a))).join(' '));
  };
  console.error = (...args: any[]) => {
    consoleErrorOutput.push(args.map((a) => (typeof a === 'string' ? a : JSON.stringify(a))).join(' '));
  };
});

afterEach(async () => {
  console.log = originalConsoleLog;
  console.error = originalConsoleError;
  await cleanup(dir);
});

describe('member-watch (member capabilities wave, 2026-11-30)', () => {
  it('MW1 — a member registers a watch on her own file; it reports into her conversation', async () => {
    const code = await watchCommand(
      ['add', '--desc', 'report ready', '--type', 'file_exists', '--path', join(space, 'report.txt')],
      memberEnv,
    );
    assert.equal(code, 0);
    assert.match(joinedLog(), /reports back into this conversation/);
    assert.doesNotMatch(joinedLog(), /chat/i);

    const all = await listWatchJobs();
    assert.equal(all.length, 1);
    assert.equal(all[0].source.tenantId, TENANT);
    assert.equal(all[0].source.originTaskId, HER_TASK, 'defaults to the first stamped task id');
    assert.equal(all[0].source.chatId, 'member');
    assert.equal(all[0].status, 'active');
  });

  it('MW2 — refusals are the one plain sentence and register nothing', async () => {
    const refusals: Array<[string, Record<string, string>]> = [
      ['a path outside her space', memberEnv],
      ['a path escaping her space', memberEnv],
      ['a foreign origin task', memberEnv],
      ['an explicit operator chat id', memberEnv],
      ['no tenant stamp', { ...memberEnv, PA_VOICE_INBOX_TENANT: '' }],
      ['no task-id stamp', { ...memberEnv, PA_VOICE_INBOX_TASK_IDS: '' }],
      ['a file check with no path', memberEnv],
    ];
    const argSets: string[][] = [
      ['add', '--desc', 'x', '--type', 'file_exists', '--path', join(dir, 'secrets.env')],
      ['add', '--desc', 'x', '--type', 'file_exists', '--path', join(space, '..', 't-other', 'x.txt')],
      ['add', '--desc', 'x', '--type', 'file_exists', '--path', join(space, 'r.txt'), '--origin-task', FOREIGN_TASK],
      ['add', '--desc', 'x', '--type', 'file_exists', '--path', join(space, 'r.txt'), '--chat-id', '5'],
      ['add', '--desc', 'x', '--type', 'file_exists', '--path', join(space, 'r.txt')],
      ['add', '--desc', 'x', '--type', 'file_exists', '--path', join(space, 'r.txt')],
      ['add', '--desc', 'x', '--type', 'file_exists'],
    ];

    for (let i = 0; i < argSets.length; i++) {
      consoleErrorOutput = [];
      const code = await watchCommand(argSets[i], refusals[i][1]);
      assert.equal(code, 2, `case ${i + 1} (${refusals[i][0]}) exits 2`);
      assert.match(joinedError(), new RegExp(REFUSAL.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')), `case ${i + 1} prints the refusal`);
      assert.equal((await listWatchJobs()).length, 0, `case ${i + 1} registers nothing`);
    }

    // A process check needs no path at all.
    consoleErrorOutput = [];
    const ok = await watchCommand(
      ['add', '--desc', 'job done', '--type', 'process_gone', '--pid', '999999'],
      memberEnv,
    );
    assert.equal(ok, 0);
    assert.equal((await listWatchJobs()).length, 1);
  });

  it('MW3 — the met report goes to HER conversation only', async () => {
    const addCode = await watchCommand(
      ['add', '--desc', 'report ready', '--type', 'file_exists', '--path', join(space, 'report.txt')],
      memberEnv,
    );
    assert.equal(addCode, 0);
    await writeFile(join(space, 'report.txt'), 'done', 'utf8');

    const notify = recordingNotify();
    const queue = recordingQueue();
    const result = await runWatchTick({
      now: Date.now() + 120_000,
      notify: notify.fn,
      queueExpiryEscalation: queue.fn,
    });

    assertMemberRouted(notify.calls, queue.calls);
    assert.equal(result.reported, 1);
    const call = queue.calls[0];
    assert.equal(call.taskId, HER_TASK);
    assert.match(call.prompt, /^✅ Your background check finished: /);
    assert.doesNotMatch(call.prompt, /\n/);
    assert.equal(call.triggerSummary, 'report ready');

    const row = (await listWatchJobs())[0];
    assert.equal(row.status, 'reported');

    const eventsDir = join(dir, 'topic-events');
    if (existsSync(eventsDir)) {
      const { readdir } = await import('fs/promises');
      assert.deepEqual(await readdir(eventsDir), [], 'no topic event is written for a member chat id');
    }
  });

  it('MW4 — expiry queues ONE report turn and no second escalation turn', async () => {
    const addCode = await watchCommand(
      [
        'add', '--desc', 'never arrives', '--type', 'file_exists',
        '--path', join(space, 'never.txt'), '--deadline', '1m',
      ],
      memberEnv,
    );
    assert.equal(addCode, 0);

    const notify = recordingNotify();
    const queue = recordingQueue();
    const result = await runWatchTick({
      now: Date.now() + 2 * 60_000,
      notify: notify.fn,
      queueExpiryEscalation: queue.fn,
    });

    assert.equal(notify.calls.length, 0, 'notify never fires for a member watch');
    assert.equal(queue.calls.length, 1, 'one report turn, no second escalation turn');
    assert.match(queue.calls[0].prompt, /^⏰ Your background check ran out of time: /);
    assert.equal(result.expired, 1);
    assert.equal((await listWatchJobs())[0].status, 'expired');
  });

  it('MW5 — an operator watch keeps the operator delivery path unchanged', async () => {
    const reg = await addWatchJob({
      description: 'operator file',
      check: { type: 'file_exists', path: join(dir, 'op.txt') },
      source: { kind: 'cli', chatId: '999', threadId: 0, refId: null },
      originTaskId: FOREIGN_TASK,
    } as WatchInput);
    assert.equal(reg.ok, true);
    await writeFile(join(dir, 'op.txt'), 'x', 'utf8');

    const notify = recordingNotify();
    const queue = recordingQueue();
    await runWatchTick({
      now: Date.now() + 120_000,
      notify: notify.fn,
      queueExpiryEscalation: queue.fn,
    });

    assert.equal(notify.calls.length, 1, 'the operator card is sent');
    assert.equal(notify.calls[0].opts?.originTask, FOREIGN_TASK);
    assert.equal(queue.calls.length, 0, 'no conversation turn is queued for an operator row');
  });

  it('NC-B1 — the routing helper throws on the operator call record', () => {
    // A record shaped exactly like MW5's: one notify card, zero queued turns.
    const operatorRecord = {
      notifyCalls: [{ subject: '✅ Your background check finished', body: 'The file is there.' }],
      queueCalls: [] as QueueCall[],
    };
    assert.throws(() => assertMemberRouted(operatorRecord.notifyCalls, operatorRecord.queueCalls));
  });
});
