import './test-env-guard.js';

import { describe, it, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { readFile, writeFile } from 'fs/promises';
import { join } from 'path';
import { createTempPaHome, cleanup } from './helpers.js';
import { addWatchJob, listWatchJobs, runWatchTick, watchJobsPath } from '../src/lib/watch-jobs.js';
import { watchCommand } from '../src/commands/watch.js';
import type { WatchInput, WatchNotifyFn } from '../src/lib/watch-jobs.js';

/**
 * WP-01 (delivery-placement, 2026-10-27): a watch completion must land in the
 * conversation that REGISTERED the watch, not in a freshly minted card in the
 * channel inbox.
 *
 * The pin is two-sided on purpose: an origin-carrying watch must deliver
 * `originTask` all the way to the notify seam (which the demux turns into
 * `--origin-task`), and an origin-less watch must deliver NO such key — the
 * byte-identical behaviour every pre-2026-10-27 row on disk still needs.
 */

const ORIGIN = 'vi-0123456789ab';
const T0 = Date.parse('2026-10-27T00:00:00.000Z');

function recordingNotify(): {
  fn: WatchNotifyFn;
  calls: Array<{ subject: string; body: string; opts?: Record<string, any> }>;
} {
  const calls: Array<{ subject: string; body: string; opts?: Record<string, any> }> = [];
  const fn: WatchNotifyFn = async (subject, body, opts) => {
    calls.push({ subject, body, opts: opts as Record<string, any> | undefined });
    return { sent: true, suppressed: false };
  };
  return { fn, calls };
}

function baseInput(dir: string, extra?: Partial<WatchInput>): WatchInput {
  return {
    description: 'the build finished',
    check: { type: 'file_exists', path: join(dir, 'done.txt') },
    source: { kind: 'cli', chatId: '999', threadId: 7, refId: null },
    ...extra,
  } as WatchInput;
}

describe('watch origin task (WP-01)', () => {
  let dir: string;

  beforeEach(async () => {
    dir = await createTempPaHome();
  });

  afterEach(async () => {
    await cleanup(dir);
  });

  it('registers onto source.originTaskId and delivers originTask to the notify seam', async () => {
    await writeFile(join(dir, 'done.txt'), 'ok', 'utf8');
    const reg = await addWatchJob(baseInput(dir, { originTaskId: ORIGIN }));
    assert.equal(reg.ok, true);

    const stored = (await listWatchJobs())[0];
    assert.equal(stored.source.originTaskId, ORIGIN, 'the origin link persists on the source');

    const notify = recordingNotify();
    await runWatchTick({ now: Date.now(), notify: notify.fn });

    assert.equal(notify.calls.length, 1);
    assert.match(notify.calls[0].subject, /Your background check finished/);
    assert.equal(notify.calls[0].opts?.originTask, ORIGIN);
  });

  it('an origin-less watch delivers NO originTask key at all', async () => {
    await writeFile(join(dir, 'done.txt'), 'ok', 'utf8');
    const reg = await addWatchJob(baseInput(dir));
    assert.equal(reg.ok, true);

    const notify = recordingNotify();
    await runWatchTick({ now: Date.now(), notify: notify.fn });

    assert.equal(notify.calls.length, 1);
    assert.equal(
      Object.prototype.hasOwnProperty.call(notify.calls[0].opts, 'originTask'),
      false,
      'absent origin must not even carry the key (never `undefined`)',
    );
  });

  it('an origin-less watch writes a store row with no originTaskId field', async () => {
    await addWatchJob(baseInput(dir));
    const raw = await readFile(watchJobsPath(), 'utf8');
    assert.equal(raw.includes('originTaskId'), false, 'no key, no undefined value, in the store');
  });

  it('the expiry report carries the origin too (the check-failed/expiry ladder)', async () => {
    const reg = await addWatchJob(baseInput(dir, { originTaskId: ORIGIN, deadlineMinutes: 1 }), T0);
    assert.equal(reg.ok, true);

    const notify = recordingNotify();
    const r = await runWatchTick({ now: T0 + 2 * 60_000, notify: notify.fn });

    assert.equal(r.expired, 1);
    assert.match(notify.calls[0].subject, /Your background check ran out of time/);
    assert.equal(notify.calls[0].opts?.originTask, ORIGIN);
  });
});

describe('pa watch add --origin-task (WP-01 CLI)', () => {
  let dir: string;
  let errors: string[];
  let originalConsoleError: typeof console.error;
  let originalConsoleLog: typeof console.log;
  let savedTaskId: string | undefined;

  beforeEach(async () => {
    dir = await createTempPaHome();
    errors = [];
    originalConsoleError = console.error;
    originalConsoleLog = console.log;
    console.error = (...args: any[]) => { errors.push(args.join(' ')); };
    console.log = () => {};
    savedTaskId = process.env.PA_TASK_ID;
    delete process.env.PA_TASK_ID;
  });

  afterEach(async () => {
    console.error = originalConsoleError;
    console.log = originalConsoleLog;
    if (savedTaskId === undefined) delete process.env.PA_TASK_ID;
    else process.env.PA_TASK_ID = savedTaskId;
    await cleanup(dir);
  });

  it('stores an explicit --origin-task', async () => {
    const code = await watchCommand([
      'add', '--desc', 'x', '--type', 'file_exists', '--path', join(dir, 'x.txt'),
      '--chat-id', '1', '--origin-task', ORIGIN,
    ]);
    assert.equal(code, 0);
    assert.equal((await listWatchJobs())[0].source.originTaskId, ORIGIN);
  });

  it('rejects a malformed --origin-task as a usage error (exit 2, never a silent drop)', async () => {
    const code = await watchCommand([
      'add', '--desc', 'x', '--type', 'file_exists', '--path', join(dir, 'x.txt'),
      '--chat-id', '1', '--origin-task', 't-42',
    ]);
    assert.equal(code, 2);
    assert.match(errors.join('\n'), /--origin-task must be a voice-inbox task id/);
    assert.equal((await listWatchJobs()).length, 0);
  });

  it('defaults from PA_TASK_ID when it is a vi- id', async () => {
    process.env.PA_TASK_ID = ORIGIN;
    const code = await watchCommand([
      'add', '--desc', 'y', '--type', 'file_exists', '--path', join(dir, 'y.txt'), '--chat-id', '1',
    ]);
    assert.equal(code, 0);
    assert.equal((await listWatchJobs())[0].source.originTaskId, ORIGIN);
  });

  it('ignores a non-vi PA_TASK_ID (Telegram workers carry t- ids) but says so', async () => {
    process.env.PA_TASK_ID = 't-42';
    const code = await watchCommand([
      'add', '--desc', 'z', '--type', 'file_exists', '--path', join(dir, 'z.txt'), '--chat-id', '1',
    ]);
    assert.equal(code, 0, 'registration still succeeds — the env default is a convenience, not a gate');
    assert.match(errors.join('\n'), /ignoring PA_TASK_ID=t-42/);
    assert.equal((await listWatchJobs())[0].source.originTaskId, undefined);
  });

  it('re-register re-arms the origin link', async () => {
    const reg = await addWatchJob(
      baseInput(dir, { originTaskId: ORIGIN, deadlineMinutes: 1 }),
      T0,
    );
    assert.equal(reg.ok, true);
    await runWatchTick({ now: T0 + 2 * 60_000, notify: recordingNotify().fn }); // expire it

    const expired = (await listWatchJobs())[0];
    assert.equal(expired.status, 'expired');

    const code = await watchCommand(['re-register', expired.id]);
    assert.equal(code, 0);
    const rows = await listWatchJobs();
    const fresh = rows.find((w) => w.id !== expired.id)!;
    assert.equal(fresh.source.originTaskId, ORIGIN);
  });
});
