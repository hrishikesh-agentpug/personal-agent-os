import './test-env-guard.js';
import { describe, it, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { createTempPaHome, cleanup } from './helpers.js';
import {
  runRemindersLiveness,
  remindersLivenessJob,
  HEARTBEAT_STALE_MS,
  DUE_GRACE_MS,
  type RemindersLivenessDeps,
} from '../src/lib/maintenance/jobs/reminders-liveness.js';
import type { MaintenanceJobContext, MaintenanceJobResult } from '../src/lib/maintenance/types.js';

let dir: string;

function ctx(now = Date.now()): MaintenanceJobContext {
  return { now, everyMs: 60_000 };
}

type JobDetail = MaintenanceJobResult['detail'] & {
  failures?: string[];
  ok?: boolean;
  detail?: string[];
};

function getFailures(detail: JobDetail | undefined): string[] {
  return (detail?.failures as string[]) ?? [];
}

function getOk(detail: JobDetail | undefined): boolean {
  return detail?.ok === true;
}

function depsWith(
  notifySpy: { calls: Array<{ subject: string; body: string; opts?: any }> },
  readFileFn: (path: string) => Promise<string> = async () => { throw new Error('ENOENT'); },
  nowFn: () => Date = () => new Date()
): RemindersLivenessDeps {
  return {
    readFileFn,
    notify: async (subject: string, body: string, opts?: any) => {
      notifySpy.calls.push({ subject, body, opts });
      return { sent: true };
    },
    nowFn,
  };
}

async function writeFileAtPath(path: string, data: string): Promise<void> {
  const { writeFile, mkdir } = await import('fs/promises');
  const { dirname } = await import('path');
  await mkdir(dirname(path), { recursive: true });
  await writeFile(path, data, 'utf8');
}

function heartbeatPath(): string {
  const { join } = require('path');
  return join(dir, 'reminders-liveness.json');
}

function storePath(): string {
  const { join } = require('path');
  return join(dir, 'reminders.json');
}

function dlqPath(): string {
  const { join } = require('path');
  return join(dir, 'reminders-dlq.json');
}

beforeEach(async () => {
  dir = await createTempPaHome();
});

afterEach(async () => {
  await cleanup(dir);
});

describe('reminders-liveness job metadata', () => {
  it('is a pa-host delivery-class job: never shed, runs when not idle, one-minute cadence', () => {
    assert.equal(remindersLivenessJob.host, 'pa');
    assert.equal(remindersLivenessJob.destructive, false);
    assert.equal(remindersLivenessJob.shedWhenDegraded, false);
    assert.equal(remindersLivenessJob.runWhen, 'always');
    assert.equal(remindersLivenessJob.everyMs, 60_000);
    assert.match(remindersLivenessJob.name, /^[a-z0-9][a-z0-9-]*$/);
  });
});

describe('reminders-liveness thresholds', () => {
  it('exports HEARTBEAT_STALE_MS = 5 minutes', () => {
    assert.equal(HEARTBEAT_STALE_MS, 5 * 60_000);
  });

  it('exports DUE_GRACE_MS = 10 minutes', () => {
    assert.equal(DUE_GRACE_MS, 10 * 60_000);
  });
});

describe('runRemindersLiveness — heartbeat checks', () => {
  it('T1: absent heartbeat file → failure reason lane-heartbeat-stale, notify called once with severity error', async () => {
    const notifySpy = { calls: [] as Array<{ subject: string; body: string; opts?: any }> };
    const result = await runRemindersLiveness(ctx(), depsWith(notifySpy));

    assert.equal(result.touched, 0);
    assert.ok(getFailures(result.detail).includes('lane-heartbeat-stale'));
    assert.equal(notifySpy.calls.length, 1);
    assert.ok(notifySpy.calls[0].subject.includes('reminders-liveness'));
    assert.equal(notifySpy.calls[0].opts?.severity, 'error');
  });

  it('T2: heartbeat last_tick_at 6 min old → failure; 4 min old → healthy', async () => {
    const notifySpy = { calls: [] as Array<{ subject: string; body: string; opts?: any }> };
    const now = Date.now();
    const sixMinAgo = new Date(now - 6 * 60_000).toISOString();
    const fourMinAgo = new Date(now - 4 * 60_000).toISOString();

    // 6 min old → failure
    let readFileFn = async (path: string) => {
      if (path === heartbeatPath()) return JSON.stringify({ last_tick_at: sixMinAgo, tz_offset_env: 330 });
      if (path === storePath()) return '[]';
      if (path === dlqPath()) return '[]';
      throw new Error('ENOENT');
    };
    let result = await runRemindersLiveness(ctx(now), depsWith(notifySpy, readFileFn));
    assert.ok(getFailures(result.detail).includes('lane-heartbeat-stale'));
    assert.equal(notifySpy.calls.length, 1);

    // Reset spy
    notifySpy.calls = [];

    // 4 min old → healthy
    readFileFn = async (path: string) => {
      if (path === heartbeatPath()) return JSON.stringify({ last_tick_at: fourMinAgo, tz_offset_env: 330 });
      if (path === storePath()) return '[]';
      if (path === dlqPath()) return '[]';
      throw new Error('ENOENT');
    };
    result = await runRemindersLiveness(ctx(now), depsWith(notifySpy, readFileFn));
    assert.ok(getOk(result.detail));
    assert.equal(notifySpy.calls.length, 0);
  });

  it('T3: heartbeat with tz_offset_env === null → not a failure, adds tz-unset to detail', async () => {
    const notifySpy = { calls: [] as Array<{ subject: string; body: string; opts?: any }> };
    const now = Date.now();
    const recentTick = new Date(now - 2 * 60_000).toISOString();

    const readFileFn = async (path: string) => {
      if (path === heartbeatPath()) return JSON.stringify({ last_tick_at: recentTick, tz_offset_env: null });
      if (path === storePath()) return '[]';
      if (path === dlqPath()) return '[]';
      throw new Error('ENOENT');
    };
    const result = await runRemindersLiveness(ctx(now), depsWith(notifySpy, readFileFn));

    assert.ok(getOk(result.detail));
    assert.ok(result.detail?.tzUnset === true);
    assert.equal(notifySpy.calls.length, 0);
  });
});

describe('runRemindersLiveness — store (reminders.json) checks', () => {
  it('T4: store absent → healthy; store with only future due_at → healthy', async () => {
    const notifySpy = { calls: [] as Array<{ subject: string; body: string; opts?: any }> };
    const now = Date.now();
    const futureDue = new Date(now + 5 * 60_000).toISOString();

    // Absent store
    let readFileFn = async (path: string) => {
      if (path === heartbeatPath()) return JSON.stringify({ last_tick_at: new Date(now - 1 * 60_000).toISOString(), tz_offset_env: 330 });
      if (path === storePath()) throw new Error('ENOENT');
      if (path === dlqPath()) return '[]';
      throw new Error('ENOENT');
    };
    let result = await runRemindersLiveness(ctx(now), depsWith(notifySpy, readFileFn));
    assert.ok(getOk(result.detail));
    assert.equal(notifySpy.calls.length, 0);

    // Store with only future due_at
    notifySpy.calls = [];
    readFileFn = async (path: string) => {
      if (path === heartbeatPath()) return JSON.stringify({ last_tick_at: new Date(now - 1 * 60_000).toISOString(), tz_offset_env: 330 });
      if (path === storePath()) return JSON.stringify([{ due_at: futureDue, message: 'future reminder', id: 'r1' }]);
      if (path === dlqPath()) return '[]';
      throw new Error('ENOENT');
    };
    result = await runRemindersLiveness(ctx(now), depsWith(notifySpy, readFileFn));
    assert.ok(getOk(result.detail));
    assert.equal(notifySpy.calls.length, 0);
  });

  it('T5: entry due 11 min ago → failure reason skipped-due-reminder with message preview; 9 min ago → healthy', async () => {
    const notifySpy = { calls: [] as Array<{ subject: string; body: string; opts?: any }> };
    const now = Date.now();
    const elevenMinAgo = new Date(now - 11 * 60_000).toISOString();
    const nineMinAgo = new Date(now - 9 * 60_000).toISOString();

    // 11 min ago → failure
    let readFileFn = async (path: string) => {
      if (path === heartbeatPath()) return JSON.stringify({ last_tick_at: new Date(now - 1 * 60_000).toISOString(), tz_offset_env: 330 });
      if (path === storePath()) return JSON.stringify([{ due_at: elevenMinAgo, message: 'This is a very long reminder message that should be truncated to around 80 chars in the notification body', id: 'r1' }]);
      if (path === dlqPath()) return '[]';
      throw new Error('ENOENT');
    };
    let result = await runRemindersLiveness(ctx(now), depsWith(notifySpy, readFileFn));
    assert.ok(getFailures(result.detail).includes('skipped-due-reminder'));
    assert.equal(notifySpy.calls.length, 1);
    assert.ok(notifySpy.calls[0].body.includes('This is a very long reminder message'));

    // Reset spy
    notifySpy.calls = [];

    // 9 min ago → healthy (grace boundary)
    readFileFn = async (path: string) => {
      if (path === heartbeatPath()) return JSON.stringify({ last_tick_at: new Date(now - 1 * 60_000).toISOString(), tz_offset_env: 330 });
      if (path === storePath()) return JSON.stringify([{ due_at: nineMinAgo, message: 'recent reminder', id: 'r2' }]);
      if (path === dlqPath()) return '[]';
      throw new Error('ENOENT');
    };
    result = await runRemindersLiveness(ctx(now), depsWith(notifySpy, readFileFn));
    assert.ok(getOk(result.detail));
    assert.equal(notifySpy.calls.length, 0);
  });

  it('T6: unparseable due_at → failure reason unparseable-due-at, not a crash', async () => {
    const notifySpy = { calls: [] as Array<{ subject: string; body: string; opts?: any }> };
    const now = Date.now();

    const readFileFn = async (path: string) => {
      if (path === heartbeatPath()) return JSON.stringify({ last_tick_at: new Date(now - 1 * 60_000).toISOString(), tz_offset_env: 330 });
      if (path === storePath()) return JSON.stringify([{ due_at: 'not-a-date', message: 'bad reminder', id: 'r1' }]);
      if (path === dlqPath()) return '[]';
      throw new Error('ENOENT');
    };
    const result = await runRemindersLiveness(ctx(now), depsWith(notifySpy, readFileFn));

    assert.ok(getFailures(result.detail).includes('unparseable-due-at'));
    assert.equal(notifySpy.calls.length, 1);
    assert.equal(notifySpy.calls[0].opts?.severity, 'error');
  });
});

describe('runRemindersLiveness — DLQ checks', () => {
  it('T7: DLQ non-empty → failure reason dlq-nonempty with count; empty/absent → healthy', async () => {
    const notifySpy = { calls: [] as Array<{ subject: string; body: string; opts?: any }> };
    const now = Date.now();

    // Non-empty DLQ
    let readFileFn = async (path: string) => {
      if (path === heartbeatPath()) return JSON.stringify({ last_tick_at: new Date(now - 1 * 60_000).toISOString(), tz_offset_env: 330 });
      if (path === storePath()) return '[]';
      if (path === dlqPath()) return JSON.stringify([{ id: 'd1' }, { id: 'd2' }, { id: 'd3' }]);
      throw new Error('ENOENT');
    };
    let result = await runRemindersLiveness(ctx(now), depsWith(notifySpy, readFileFn));
    assert.ok(getFailures(result.detail).includes('dlq-nonempty'));
    assert.equal(notifySpy.calls.length, 1);
    assert.ok(notifySpy.calls[0].body.includes('3'));

    // Reset spy
    notifySpy.calls = [];

    // Empty DLQ
    readFileFn = async (path: string) => {
      if (path === heartbeatPath()) return JSON.stringify({ last_tick_at: new Date(now - 1 * 60_000).toISOString(), tz_offset_env: 330 });
      if (path === storePath()) return '[]';
      if (path === dlqPath()) return '[]';
      throw new Error('ENOENT');
    };
    result = await runRemindersLiveness(ctx(now), depsWith(notifySpy, readFileFn));
    assert.ok(getOk(result.detail));
    assert.equal(notifySpy.calls.length, 0);

    // Reset spy
    notifySpy.calls = [];

    // Absent DLQ
    readFileFn = async (path: string) => {
      if (path === heartbeatPath()) return JSON.stringify({ last_tick_at: new Date(now - 1 * 60_000).toISOString(), tz_offset_env: 330 });
      if (path === storePath()) return '[]';
      if (path === dlqPath()) throw new Error('ENOENT');
      throw new Error('ENOENT');
    };
    result = await runRemindersLiveness(ctx(now), depsWith(notifySpy, readFileFn));
    assert.ok(getOk(result.detail));
    assert.equal(notifySpy.calls.length, 0);
  });
});

describe('runRemindersLiveness — multiple simultaneous failures', () => {
  it('T8: multiple failures → ONE notify call, subject lists all reasons', async () => {
    const notifySpy = { calls: [] as Array<{ subject: string; body: string; opts?: any }> };
    const now = Date.now();
    const elevenMinAgo = new Date(now - 11 * 60_000).toISOString();
    const sixMinAgo = new Date(now - 6 * 60_000).toISOString();

    const readFileFn = async (path: string) => {
      if (path === heartbeatPath()) return JSON.stringify({ last_tick_at: sixMinAgo, tz_offset_env: 330 });
      if (path === storePath()) return JSON.stringify([{ due_at: elevenMinAgo, message: 'overdue reminder', id: 'r1' }]);
      if (path === dlqPath()) return JSON.stringify([{ id: 'd1' }]);
      throw new Error('ENOENT');
    };
    const result = await runRemindersLiveness(ctx(now), depsWith(notifySpy, readFileFn));

    assert.ok(getFailures(result.detail).includes('lane-heartbeat-stale'));
    assert.ok(getFailures(result.detail).includes('skipped-due-reminder'));
    assert.ok(getFailures(result.detail).includes('dlq-nonempty'));
    assert.equal(notifySpy.calls.length, 1);
    assert.ok(notifySpy.calls[0].subject.includes('lane-heartbeat-stale'));
    assert.ok(notifySpy.calls[0].subject.includes('skipped-due-reminder'));
    assert.ok(notifySpy.calls[0].subject.includes('dlq-nonempty'));
    assert.equal(notifySpy.calls[0].opts?.severity, 'error');
  });
});

describe('runRemindersLiveness — notify throw must not crash the pass', () => {
  it('T9: notify throws → caught, logged warn, failure result still returned', async () => {
    const notifySpy = { calls: [] as Array<{ subject: string; body: string; opts?: any }> };
    const now = Date.now();
    const sixMinAgo = new Date(now - 6 * 60_000).toISOString();

    const readFileFn = async (path: string) => {
      if (path === heartbeatPath()) return JSON.stringify({ last_tick_at: sixMinAgo, tz_offset_env: 330 });
      if (path === storePath()) return '[]';
      if (path === dlqPath()) return '[]';
      throw new Error('ENOENT');
    };
    const deps = depsWith(notifySpy, readFileFn);
    deps.notify = async () => { throw new Error('network down'); };

    const result = await runRemindersLiveness(ctx(now), deps);

    assert.ok(getFailures(result.detail).includes('lane-heartbeat-stale'));
    // notifySpy not called because we replaced deps.notify with a throwing fn
    assert.equal(notifySpy.calls.length, 0);
  });
});

describe('runRemindersLiveness — cap reported overdue reminders at 5', () => {
  it('T10: more than 5 overdue → report first 5 + total count', async () => {
    const notifySpy = { calls: [] as Array<{ subject: string; body: string; opts?: any }> };
    const now = Date.now();
    const elevenMinAgo = new Date(now - 11 * 60_000).toISOString();

    const reminders = Array.from({ length: 7 }, (_, i) => ({
      due_at: elevenMinAgo,
      message: `reminder ${i + 1}`,
      id: `r${i + 1}`,
    }));

    const readFileFn = async (path: string) => {
      if (path === heartbeatPath()) return JSON.stringify({ last_tick_at: new Date(now - 1 * 60_000).toISOString(), tz_offset_env: 330 });
      if (path === storePath()) return JSON.stringify(reminders);
      if (path === dlqPath()) return '[]';
      throw new Error('ENOENT');
    };
    const result = await runRemindersLiveness(ctx(now), depsWith(notifySpy, readFileFn));

    assert.ok(getFailures(result.detail).includes('skipped-due-reminder'));
    assert.equal(notifySpy.calls.length, 1);
    assert.ok(notifySpy.calls[0].body.includes('7 total'));
    // Only first 5 should be in the body detail
    const bodyLines = notifySpy.calls[0].body.split('\n');
    const overdueLines = bodyLines.filter(l => l.includes('reminder '));
    assert.equal(overdueLines.length, 5);
  });
});