/**
 * Step snapshots (WP-5, 2026-09-22): startStepSnapshots watches the ledger on
 * its own readonly connection and persists the live screencast frame at the
 * ask/answer/step boundary — files/<task_id>/snaps/snap-<event_id>.jpg, cap
 * 20/task oldest pruned. The cursor starts at MAX(event_id) so only FUTURE
 * events snapshot; a stale frame (> maxFrameAgeMs) or no frame at all is a
 * soft skip that still advances the cursor (never a retry wedge).
 */

import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, readFileSync, readdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  appendEvent,
  createInputRequest,
  createTask,
  openLedger,
  transitionTask,
  upsertTenant,
  type TaskRow,
} from '../ledger.js';
import { createScreencastStore, type ScreencastStore } from '../screencast-store.js';
import { SNAP_MAX_PER_TASK, startStepSnapshots } from '../step-snapshots.js';

interface Fx {
  dir: string;
  dbPath: string;
  db: ReturnType<typeof openLedger>;
  filesDir: string;
  store: ScreencastStore;
  tenantId: string;
  cleanup: () => void;
}

function makeFx(): Fx {
  const dir = mkdtempSync(join(tmpdir(), 'vi-step-snaps-'));
  const dbPath = join(dir, 'ledger.sqlite');
  const db = openLedger(dbPath);
  const store = createScreencastStore({ ttlMs: 120_000, maxBytes: 5_000_000 });
  const tenant = upsertTenant(db, {
    telegramUserId: 424242,
    telegramChatId: -1001234567890,
    displayName: 'Op',
  });
  return {
    dir,
    dbPath,
    db,
    filesDir: join(dir, 'files'),
    store,
    tenantId: tenant.tenant_id,
    cleanup: () => {
      try {
        store.stop();
      } catch {
        /* already stopped */
      }
      try {
        db.close();
      } catch {
        /* already closed */
      }
      rmSync(dir, { recursive: true, force: true });
    },
  };
}

/** received → routed → running — the legal path createInputRequest requires.
 *  Run BEFORE the watcher starts so the setup events sit behind its cursor. */
function makeRunningTask(fx: Fx): TaskRow {
  const task = createTask(fx.db, fx.tenantId, { source: 'text', requestText: 'do a thing' });
  transitionTask(fx.db, fx.tenantId, task.task_id, 'routed', {
    eventKind: 'task.routed',
    routedTo: '-1001234567890_2002',
    routingReason: 'test',
  });
  transitionTask(fx.db, fx.tenantId, task.task_id, 'running', {
    eventKind: 'task.progress',
    eventPayload: { step: 'starting' },
  });
  return task;
}

/** Synchronous delay — keeps ledger writes on distinct ms and lets a forced
 *  frame age past a small maxFrameAgeMs without racing the watcher tick. */
function sleepMs(ms: number): void {
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
}

async function pollFor(cond: () => boolean, ms = 2500): Promise<boolean> {
  const deadline = Date.now() + ms;
  while (Date.now() < deadline) {
    if (cond()) return true;
    await new Promise((r) => setTimeout(r, 15));
  }
  return cond();
}

function snapPath(fx: Fx, taskId: string, eventId: number): string {
  return join(fx.filesDir, taskId, 'snaps', `snap-${eventId}.jpg`);
}

function snapFiles(fx: Fx, taskId: string): string[] {
  const dir = join(fx.filesDir, taskId, 'snaps');
  try {
    return readdirSync(dir).filter((f) => /^snap-\d+\.jpg$/.test(f)).sort();
  } catch {
    return [];
  }
}

describe('step snapshots (WP-5)', () => {
  it('SS-1: a live frame is persisted at ask creation with the event id in the name', async () => {
    const fx = makeFx();
    const task = makeRunningTask(fx);
    const snaps = startStepSnapshots({
      dbPath: fx.dbPath,
      filesDir: fx.filesDir,
      screencastStore: fx.store,
      intervalMs: 20,
    });
    try {
      fx.store.putFrame(task.task_id, Buffer.from('JPEG-A'));
      const { event } = createInputRequest(fx.db, fx.tenantId, task.task_id, {
        kind: 'confirm',
        prompt: 'Proceed?',
        params: {},
      });
      const ok = await pollFor(() => existsSync(snapPath(fx, task.task_id, event.event_id)));
      assert.equal(ok, true, 'snap file for the input_needed event was not written');
      assert.deepEqual(readFileSync(snapPath(fx, task.task_id, event.event_id)), Buffer.from('JPEG-A'));
    } finally {
      snaps.stop();
      fx.cleanup();
    }
  });

  it('SS-2: a frame older than maxFrameAgeMs is skipped — and the cursor still advances', async () => {
    const fx = makeFx();
    const task = makeRunningTask(fx);
    const snaps = startStepSnapshots({
      dbPath: fx.dbPath,
      filesDir: fx.filesDir,
      screencastStore: fx.store,
      maxFrameAgeMs: 250,
      intervalMs: 20,
    });
    try {
      fx.store.putFrame(task.task_id, Buffer.from('JPEG-STALE'));
      sleepMs(300); // the frame is 300+ ms old at the next tick — past the 250 ms gate
      const first = createInputRequest(fx.db, fx.tenantId, task.task_id, {
        kind: 'confirm',
        prompt: 'First?',
        params: {},
      });
      const skipped = await pollFor(() => existsSync(snapPath(fx, task.task_id, first.event.event_id)), 400);
      assert.equal(skipped, false, 'a stale frame must not be persisted as "the screen at that step"');

      // Not a wedged cursor: a fresh frame at the NEXT snap-worthy event writes fine.
      transitionTask(fx.db, fx.tenantId, task.task_id, 'running', {
        eventKind: 'task.input_received',
        eventPayload: { request_id: first.request.request_id, kind: 'confirm' },
      });
      fx.store.putFrame(task.task_id, Buffer.from('JPEG-FRESH'));
      const second = createInputRequest(fx.db, fx.tenantId, task.task_id, {
        kind: 'confirm',
        prompt: 'Second?',
        params: {},
      });
      const ok = await pollFor(() => existsSync(snapPath(fx, task.task_id, second.event.event_id)));
      assert.equal(ok, true, 'the event after a stale-frame skip must still snapshot');
      assert.deepEqual(readFileSync(snapPath(fx, task.task_id, second.event.event_id)), Buffer.from('JPEG-FRESH'));
    } finally {
      snaps.stop();
      fx.cleanup();
    }
  });

  it('SS-3: task.progress NEVER snapshots (step text, live_input tap, bare) — a later checkpoint still does', async () => {
    const fx = makeFx();
    const task = makeRunningTask(fx);
    const snaps = startStepSnapshots({
      dbPath: fx.dbPath,
      filesDir: fx.filesDir,
      screencastStore: fx.store,
      intervalMs: 20,
    });
    try {
      fx.store.putFrame(task.task_id, Buffer.from('JPEG-P'));
      const stepEv = appendEvent(fx.db, fx.tenantId, task.task_id, 'task.progress', {
        payload: { step: 'building' },
      });
      const bareEv = appendEvent(fx.db, fx.tenantId, task.task_id, 'task.progress', {
        payload: { note: 'x' },
      });
      const liveEv = appendEvent(fx.db, fx.tenantId, task.task_id, 'task.progress', {
        payload: { live_input: { type: 'tap', chars: 0 } },
        summary: 'Operator live input: tap (0 chars)',
      });
      // Checkpoint AFTER the progress events: once its snap exists the watcher
      // has provably processed every earlier row, so the absences below are real.
      const { event: ask } = createInputRequest(fx.db, fx.tenantId, task.task_id, {
        kind: 'confirm',
        prompt: 'Proceed?',
        params: {},
      });
      const ok = await pollFor(() => existsSync(snapPath(fx, task.task_id, ask.event_id)));
      assert.equal(ok, true, 'the input_needed checkpoint must snapshot');
      for (const ev of [stepEv, bareEv, liveEv]) {
        assert.equal(existsSync(snapPath(fx, task.task_id, ev.event_id)), false,
          `task.progress event ${ev.event_id} must not snapshot`);
      }
      assert.deepEqual(snapFiles(fx, task.task_id), [`snap-${ask.event_id}.jpg`]);
    } finally {
      snaps.stop();
      fx.cleanup();
    }
  });

  it('SS-4: the default per-task cap is 6 and prunes oldest first, keeping the newest (digit-boundary straddle)', async () => {
    const fx = makeFx();
    const task = makeRunningTask(fx);
    const snaps = startStepSnapshots({
      dbPath: fx.dbPath,
      filesDir: fx.filesDir,
      screencastStore: fx.store,
      intervalMs: 20,
    });
    try {
      assert.equal(SNAP_MAX_PER_TASK, 6);
      fx.store.putFrame(task.task_id, Buffer.from('JPEG-C'));
      // Pad so the snap-worthy ids straddle the 9→10 boundary: a lexicographic
      // filename sort only mis-prunes when the dir MIXES digit counts
      // ('snap-10' < 'snap-9'). 8 checkpoint events (ask/answer pairs) > cap 6.
      while (appendEvent(fx.db, fx.tenantId, task.task_id, 'task.progress', { payload: { note: 'pad' } }).event_id < 6) { /* fill */ }
      const ids: number[] = [];
      for (let i = 0; i < 4; i++) {
        const { request, event } = createInputRequest(fx.db, fx.tenantId, task.task_id, {
          kind: 'confirm',
          prompt: `Q${i}?`,
          params: {},
        });
        ids.push(event.event_id);
        const rcv = appendEvent(fx.db, fx.tenantId, task.task_id, 'task.input_received', {
          payload: { request_id: request.request_id, kind: 'confirm' },
        });
        ids.push(rcv.event_id);
        transitionTask(fx.db, fx.tenantId, task.task_id, 'running', { eventKind: 'task.progress', eventPayload: { step: 'resume' } });
      }
      assert.ok(ids.length === 8 && ids[0] <= 9 && ids[7] >= 10,
        `cap test must straddle the 9→10 digit boundary; got ${JSON.stringify(ids)}`);
      const last = ids[ids.length - 1];
      const settled = await pollFor(
        () => snapFiles(fx, task.task_id).length === 6 && existsSync(snapPath(fx, task.task_id, last))
      );
      assert.equal(settled, true, `cap did not settle to 6 newest: ${JSON.stringify(snapFiles(fx, task.task_id))}`);
      assert.deepEqual(
        snapFiles(fx, task.task_id).sort(),
        ids.slice(-6).map((id) => `snap-${id}.jpg`).sort(),
        'the surviving snaps must be exactly the last six checkpoint event ids'
      );
    } finally {
      snaps.stop();
      fx.cleanup();
    }
  });

  it('SS-6: input_needed, input_received and task.completed each snapshot with a fresh frame', async () => {
    const fx = makeFx();
    const task = makeRunningTask(fx);
    const snaps = startStepSnapshots({
      dbPath: fx.dbPath,
      filesDir: fx.filesDir,
      screencastStore: fx.store,
      intervalMs: 20,
    });
    try {
      fx.store.putFrame(task.task_id, Buffer.from('JPEG-K'));
      const { request, event: ask } = createInputRequest(fx.db, fx.tenantId, task.task_id, {
        kind: 'confirm',
        prompt: 'Proceed?',
        params: {},
      });
      const rcv = appendEvent(fx.db, fx.tenantId, task.task_id, 'task.input_received', {
        payload: { request_id: request.request_id, kind: 'confirm' },
      });
      transitionTask(fx.db, fx.tenantId, task.task_id, 'running', { eventKind: 'task.progress', eventPayload: { step: 'resume' } });
      const { event: doneEv } = transitionTask(fx.db, fx.tenantId, task.task_id, 'done', { eventKind: 'task.completed' });
      const ok = await pollFor(() => snapFiles(fx, task.task_id).length === 3);
      assert.equal(ok, true, `expected 3 checkpoint snaps, got ${JSON.stringify(snapFiles(fx, task.task_id))}`);
      assert.ok(existsSync(snapPath(fx, task.task_id, ask.event_id)), 'input_needed snap');
      assert.ok(existsSync(snapPath(fx, task.task_id, rcv.event_id)), 'input_received snap');
      assert.ok(existsSync(snapPath(fx, task.task_id, doneEv.event_id)), 'task.completed snap');
    } finally {
      snaps.stop();
      fx.cleanup();
    }
  });

  it('SS-5: an event on a task with no frame writes nothing — no snaps dir at all', async () => {
    const fx = makeFx();
    const task = makeRunningTask(fx);
    const snaps = startStepSnapshots({
      dbPath: fx.dbPath,
      filesDir: fx.filesDir,
      screencastStore: fx.store,
      intervalMs: 20,
    });
    try {
      createInputRequest(fx.db, fx.tenantId, task.task_id, {
        kind: 'confirm',
        prompt: 'Proceed?',
        params: {},
      });
      await pollFor(() => false, 300); // give the watcher several ticks
      assert.equal(
        existsSync(join(fx.filesDir, task.task_id, 'snaps')),
        false,
        'no frame → no snaps directory may be created'
      );
    } finally {
      snaps.stop();
      fx.cleanup();
    }
  });
});
