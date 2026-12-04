import './test-env-guard.js';

import { describe, it, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { readFile, writeFile } from 'fs/promises';
import { join } from 'path';
import { createTempPaHome, cleanup } from './helpers.js';
import { flushLog } from '../src/lib/log.js';
import {
  addWatchJob,
  listWatchJobs,
  runWatchTick,
  watchJobsPath,
  EXPIRY_ESCALATION_PROMPT,
  type WatchInput,
  type WatchNotifyFn,
} from '../src/lib/watch-jobs.js';

const ORIGIN = 'vi-0123456789ab';
const T0 = Date.parse('2026-10-29T00:00:00.000Z');

function recordingNotify(): { fn: WatchNotifyFn; calls: Array<{ subject: string; body: string; opts?: Record<string, any> }> } {
  const calls: Array<{ subject: string; body: string; opts?: Record<string, any> }> = [];
  const fn: WatchNotifyFn = async (subject, body, opts) => {
    calls.push({ subject, body, opts: opts as Record<string, any> | undefined });
    return { sent: true, suppressed: false };
  };
  return { fn, calls };
}

function escalationRecorder(): {
  fn: (taskId: string, prompt: string) => Promise<boolean>;
  calls: Array<{ taskId: string; prompt: string }>;
} {
  const calls: Array<{ taskId: string; prompt: string }> = [];
  const fn = async (taskId: string, prompt: string): Promise<boolean> => {
    calls.push({ taskId, prompt });
    return true;
  };
  return { fn, calls };
}

function baseSource(chatId = '999', threadId = 0) {
  return { kind: 'cli' as const, chatId, threadId, refId: null as string | null };
}

async function resetWatchToActive(id: string, keepEscalated = false): Promise<void> {
  const raw = await readFile(watchJobsPath(), 'utf8');
  const store = JSON.parse(raw) as { watches: any[] };
  const row = store.watches.find((w) => w.id === id);
  if (row) {
    row.status = 'active';
    row.lastCheckedAt = null;
    row.outcome = undefined;
    if (!keepEscalated) delete row.escalatedAt;
  }
  await writeFile(watchJobsPath(), JSON.stringify(store, null, 2), 'utf8');
}

describe('watch-expiry-escalate (WP-02, 2026-10-29)', () => {
  let dir: string;

  beforeEach(async () => {
    dir = await createTempPaHome();
  });

  afterEach(async () => {
    flushLog();
    await cleanup(dir);
  });

  it('expired + origin-task → conversation turn queued', async () => {
    const reg = await addWatchJob(
      {
        description: 'never finishes',
        check: { type: 'file_exists', path: join(dir, 'neverexists.txt') },
        deadlineMinutes: 1,
        source: baseSource(),
        originTaskId: ORIGIN,
      } as WatchInput,
      T0,
    );
    const id = (reg as any).watch.id;

    const notify = recordingNotify();
    const esc = escalationRecorder();
    const result = await runWatchTick({ now: T0 + 2 * 60_000, notify: notify.fn, queueExpiryEscalation: esc.fn });

    assert.equal(result.expired, 1, 'watch must expire');
    assert.equal(esc.calls.length, 1, 'escalation must fire exactly once');
    assert.equal(esc.calls[0].taskId, ORIGIN, 'escalation targets the origin task');
    assert.equal(esc.calls[0].prompt, EXPIRY_ESCALATION_PROMPT, 'escalation uses the frozen prompt');

    const row = (await listWatchJobs()).find((w) => w.id === id)!;
    assert.equal(row.status, 'expired');
    assert.ok(row.escalatedAt, 'escalatedAt must be stamped on the row');
  });

  it('expired without origin-task binding → no escalation turn', async () => {
    const reg = await addWatchJob(
      {
        description: 'no origin',
        check: { type: 'file_exists', path: join(dir, 'noorigin.txt') },
        deadlineMinutes: 1,
        source: baseSource(),
      } as WatchInput,
      T0,
    );
    const id = (reg as any).watch.id;

    const notify = recordingNotify();
    const esc = escalationRecorder();
    const result = await runWatchTick({ now: T0 + 2 * 60_000, notify: notify.fn, queueExpiryEscalation: esc.fn });

    assert.equal(result.expired, 1, 'watch still expires');
    assert.equal(esc.calls.length, 0, 'no origin task → no escalation');

    const row = (await listWatchJobs()).find((w) => w.id === id)!;
    assert.equal(row.status, 'expired');
    assert.equal(row.escalatedAt, undefined, 'no origin task → no stamp');
  });

  it('fired (condition met before deadline) → no escalation turn', async () => {
    const target = join(dir, 'done.txt');
    await writeFile(target, 'ok', 'utf8');
    const reg = await addWatchJob(
      {
        description: 'finishes on time',
        check: { type: 'file_exists', path: target },
        deadlineMinutes: 1,
        source: baseSource(),
        originTaskId: ORIGIN,
      } as WatchInput,
      T0,
    );
    const id = (reg as any).watch.id;

    const notify = recordingNotify();
    const esc = escalationRecorder();
    const result = await runWatchTick({ now: T0 + 2 * 60_000, notify: notify.fn, queueExpiryEscalation: esc.fn });

    assert.equal(result.reported, 1, 'condition met → reported, not expired');
    assert.equal(result.expired, 0);
    assert.equal(esc.calls.length, 0, 'fired watches do not escalate');

    const row = (await listWatchJobs()).find((w) => w.id === id)!;
    assert.equal(row.status, 'reported');
    assert.equal(row.escalatedAt, undefined);
  });

  it('cancelled → no escalation turn (status filter excludes it)', async () => {
    const reg = await addWatchJob(
      {
        description: 'to be cancelled',
        check: { type: 'file_exists', path: join(dir, 'cancel.txt') },
        deadlineMinutes: 1,
        source: baseSource(),
        originTaskId: ORIGIN,
      } as WatchInput,
      T0,
    );
    const id = (reg as any).watch.id;

    const { cancelWatchJob } = await import('../src/lib/watch-jobs.js');
    await cancelWatchJob(id, T0);

    const notify = recordingNotify();
    const esc = escalationRecorder();
    const result = await runWatchTick({ now: T0 + 2 * 60_000, notify: notify.fn, queueExpiryEscalation: esc.fn });

    assert.equal(result.checked, 0, 'cancelled watch is not due — not picked up at all');
    assert.equal(esc.calls.length, 0, 'cancelled watches stay silent');

    const row = (await listWatchJobs()).find((w) => w.id === id)!;
    assert.equal(row.status, 'cancelled');
  });

  it('double-expiry → escalation fires once (escalatedAt dedup)', async () => {
    const reg = await addWatchJob(
      {
        description: 're-expire test',
        check: { type: 'file_exists', path: join(dir, 'reexpire.txt') },
        deadlineMinutes: 1,
        source: baseSource(),
        originTaskId: ORIGIN,
      } as WatchInput,
      T0,
    );
    const id = (reg as any).watch.id;

    const notify = recordingNotify();
    const esc = escalationRecorder();

    // First expiry: escalation fires, escalatedAt stamped.
    await runWatchTick({ now: T0 + 2 * 60_000, notify: notify.fn, queueExpiryEscalation: esc.fn });
    assert.equal(esc.calls.length, 1, 'first expiry escalates');

    // Reset the row to active but KEEP escalatedAt — simulating a re-activation
    // (e.g. re-register re-arms the spec but this stamp survives) so the second
    // expiry must skip the escalation via the stamp.
    await resetWatchToActive(id, /* keepEscalated */ true);

    // Second expiry: deadline long past, condition still false.
    await runWatchTick({ now: T0 + 3 * 60_000, notify: notify.fn, queueExpiryEscalation: esc.fn });

    assert.equal(esc.calls.length, 1, 'dedup stamp prevents a second escalation');

    const row = (await listWatchJobs()).find((w) => w.id === id)!;
    assert.equal(row.status, 'expired');
    assert.ok(row.escalatedAt, 'escalatedAt retained across re-activation');
  });
});
