/**
 * Waiting sweep (2026-10-13 incident): a WAITING follow-up whose blocking work
 * is already finished in the ledger is started by the server itself.
 *
 * E2E: a real temp ledger, the real createRouter, and runWaitingSweep driven
 * with the router's own startWaitingNow. Timestamps are aged with direct
 * UPDATEs (tasks.updated_at, events.ts), the B14 raw-SQL precedent used by
 * steer-api.test.ts, from which the fixture helpers are copied.
 */

import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { createTask, getTask, listEvents, openLedger, transitionTask, upsertTenant } from '../ledger.js';
import { createRouter, type RouteDeps } from '../routes.js';
import type { VoiceInboxConfig } from '../config.js';
import {
  findStuckWaiting,
  runWaitingSweep,
  WAITING_AUTO_START_GRACE_MS,
  WAITING_RETRY_THROTTLE_MS,
} from '../waiting-sweep.js';

const LANE = '0_5';

type Row = Record<string, unknown>;

interface Fixture {
  dir: string;
  db: ReturnType<typeof openLedger>;
  deps: RouteDeps;
  router: ReturnType<typeof createRouter>;
  tenant: string;
  cleanup: () => void;
}

function makeFixture(): Fixture {
  const dir = mkdtempSync(join(tmpdir(), 'voice-inbox-waiting-sweep-'));
  const prevHome = process.env.PA_HOME;
  process.env.PA_HOME = dir;
  const db = openLedger(join(dir, 'ledger.sqlite'));
  writeFileSync(
    join(dir, 'telegram-topic-names.json'),
    JSON.stringify({ '-1001234567890': { '2002': { name: 'Errands' } } }),
    'utf8'
  );
  const config: VoiceInboxConfig = {
    port: 8787,
    inboxTopic: LANE,
    sessionTtlHours: 168,
    pairingTtlMinutes: 10,
  };
  const deps: RouteDeps = {
    db,
    config,
    repoRoot: '/repo',
    pairingCodesPath: join(dir, 'pairing-codes.json'),
    routeQueuePath: join(dir, 'route-queue.jsonl'),
    topicNamesPath: join(dir, 'telegram-topic-names.json'),
    answersDir: join(dir, 'answers'),
    filesDir: join(dir, 'files'),
  };
  const tenant = upsertTenant(db, { telegramUserId: 424242, telegramChatId: 0, displayName: 'Op' });
  return {
    dir,
    db,
    deps,
    router: createRouter(deps),
    tenant: tenant.tenant_id,
    cleanup: () => {
      try {
        db.close();
      } catch {
        /* already closed */
      }
      if (prevHome === undefined) delete process.env.PA_HOME;
      else process.env.PA_HOME = prevHome;
      rmSync(dir, { recursive: true, force: true });
    },
  };
}

function pwaLines(fx: Fixture): Row[] {
  const path = join(dirname(fx.deps.routeQueuePath), 'route-queue-pwa.jsonl');
  if (!existsSync(path)) return [];
  return readFileSync(path, 'utf8')
    .split('\n')
    .filter((l) => l.length > 0)
    .map((l) => JSON.parse(l) as Row);
}

/** A conversation root that ran to `done`. */
function doneRoot(fx: Fixture): string {
  const root = createTask(fx.db, fx.tenant, { source: 'text', requestText: 'the blocking work' });
  transitionTask(fx.db, fx.tenant, root.task_id, 'routed', { eventKind: 'task.routed', routedTo: LANE });
  transitionTask(fx.db, fx.tenant, root.task_id, 'running', { eventKind: 'task.progress' });
  transitionTask(fx.db, fx.tenant, root.task_id, 'done', { eventKind: 'task.completed' });
  return root.task_id;
}

/** A WAITING task on the pwa lane: routed to `0_5`, newest marker says queued. */
function waiter(fx: Fixture, conversationId: string, text = 'a queued follow-up'): string {
  const task = createTask(fx.db, fx.tenant, { source: 'text', requestText: text, conversationId });
  transitionTask(fx.db, fx.tenant, task.task_id, 'routed', { eventKind: 'task.routed', routedTo: LANE });
  fx.db
    .prepare(
      `INSERT INTO events (tenant_id, task_id, ref_id, kind, summary, payload_json, ts)
       VALUES (?, ?, ?, 'task.progress', ?, ?, ?)`
    )
    .run(
      fx.tenant,
      task.task_id,
      's-0000000000b1',
      'Waiting for the current task',
      JSON.stringify({ steer_outcome: 'queued' }),
      new Date().toISOString()
    );
  return task.task_id;
}

/** Age a task's updated_at and every event ts to `iso`. */
function stamp(fx: Fixture, taskId: string, iso: string): void {
  fx.db.prepare('UPDATE tasks SET updated_at = ? WHERE task_id = ?').run(iso, taskId);
  fx.db.prepare('UPDATE events SET ts = ? WHERE task_id = ?').run(iso, taskId);
}

const ago = (base: Date, seconds: number): string => new Date(base.getTime() - seconds * 1000).toISOString();

describe('waiting sweep - finished blockers start the waiting follow-up', () => {
  it('a) done root + stale WAITING follow-up is found and started as an interrupt', async () => {
    const fx = makeFixture();
    try {
      const now = new Date();
      const root = doneRoot(fx);
      const waiting = waiter(fx, root);
      stamp(fx, root, ago(now, 120));
      stamp(fx, waiting, ago(now, 100));

      const found = findStuckWaiting(fx.db, now);
      assert.deepEqual(found, [{ tenantId: fx.tenant, taskId: waiting, conversationId: root }]);

      const lines: string[] = [];
      const attempts = new Map<string, number>();
      await runWaitingSweep(fx.db, fx.router.startWaitingNow, now, attempts, (l) => lines.push(l));

      assert.equal(getTask(fx.db, fx.tenant, waiting)?.state, 'cancelled');
      const cancelled = listEvents(fx.db, fx.tenant, waiting).filter((e) => e.kind === 'task.cancelled');
      assert.equal(cancelled.length, 1);
      const payload = JSON.parse(cancelled[0].payload_json) as { by: string; started_instead_as: string };
      assert.equal(payload.by, 'operator');
      assert.deepEqual(Object.keys(payload).sort(), ['by', 'started_instead_as']);

      const newId = payload.started_instead_as;
      const created = getTask(fx.db, fx.tenant, newId);
      assert.equal(created?.conversation_id, root);
      assert.equal(created?.steer_mode, 'interrupt');
      assert.equal(created?.request_text, 'a queued follow-up');

      const pwa = pwaLines(fx);
      const purges = pwa.filter((l) => l.kind === 'cancel');
      assert.equal(purges.length, 1);
      assert.equal(purges[0].task_id, waiting);
      const inbox = pwa.filter((l) => l.kind === undefined);
      assert.equal(inbox.length, 1);
      assert.equal(inbox[0].task_id, newId);

      assert.deepEqual(lines, [`voice-inbox: auto-started waiting ${waiting} (blocking work finished) -> 200`]);
      assert.equal(attempts.size, 0, 'a 200 leaves no throttle entry');
    } finally {
      fx.cleanup();
    }
  });

  it('b) NEGATIVE: running / awaiting_input / just-finished blockers start nothing', async () => {
    // running blocker
    const running = makeFixture();
    try {
      const now = new Date();
      const root = createTask(running.db, running.tenant, { source: 'text', requestText: 'live work' });
      transitionTask(running.db, running.tenant, root.task_id, 'routed', { eventKind: 'task.routed', routedTo: LANE });
      transitionTask(running.db, running.tenant, root.task_id, 'running', { eventKind: 'task.progress' });
      const waiting = waiter(running, root.task_id);
      stamp(running, root.task_id, ago(now, 600));
      stamp(running, waiting, ago(now, 600));
      assert.deepEqual(findStuckWaiting(running.db, now), []);
      await runWaitingSweep(running.db, running.router.startWaitingNow, now, new Map(), () => {});
      assert.equal(getTask(running.db, running.tenant, waiting)?.state, 'routed', 'nothing started');
      assert.equal(pwaLines(running).length, 0);
    } finally {
      running.cleanup();
    }

    // awaiting_input blocker — the waiter must join BEFORE the root asks its
    // question: supersede-on-join cancels an awaiting_input sibling at join
    // time (one live question per conversation), so joining afterwards would
    // cancel the root and the sweep would rightly see a terminal blocker.
    // The real path is a running root that goes awaiting_input later.
    const asking = makeFixture();
    try {
      const now = new Date();
      const root = doneRoot(asking);
      const waiting = waiter(asking, root);
      asking.db.prepare("UPDATE tasks SET state = 'awaiting_input' WHERE task_id = ?").run(root);
      stamp(asking, root, ago(now, 600));
      stamp(asking, waiting, ago(now, 600));
      assert.deepEqual(findStuckWaiting(asking.db, now), []);
    } finally {
      asking.cleanup();
    }

    // blocker done only 10 s ago; the same fixture 60 s later is stuck
    const fresh = makeFixture();
    try {
      const now = new Date();
      const root = doneRoot(fresh);
      const waiting = waiter(fresh, root);
      stamp(fresh, root, ago(now, 10));
      stamp(fresh, waiting, ago(now, 200));
      assert.deepEqual(findStuckWaiting(fresh.db, now), []);
      assert.deepEqual(
        findStuckWaiting(fresh.db, new Date(now.getTime() + 60_000)).map((s) => s.taskId),
        [waiting]
      );
      // a smaller grace also finds it at the original clock
      assert.deepEqual(findStuckWaiting(fresh.db, now, 5_000).map((s) => s.taskId), [waiting]);
      assert.equal(WAITING_AUTO_START_GRACE_MS, 45_000);
    } finally {
      fresh.cleanup();
    }
  });

  it('c) two waiters behind one finished blocker: only the oldest starts, the other stays queued', async () => {
    const fx = makeFixture();
    try {
      const now = new Date();
      const root = doneRoot(fx);
      const first = waiter(fx, root, 'first follow-up');
      const second = waiter(fx, root, 'second follow-up');
      stamp(fx, root, ago(now, 300));
      stamp(fx, first, ago(now, 200));
      stamp(fx, second, ago(now, 190));
      // Both waiters can be created in the same millisecond; pin distinct created_at values so
      // "oldest" (ORDER BY created_at) is decided by the fixture, not by a random task id tie-break.
      fx.db.prepare('UPDATE tasks SET created_at = ? WHERE task_id = ?').run(ago(now, 200), first);
      fx.db.prepare('UPDATE tasks SET created_at = ? WHERE task_id = ?').run(ago(now, 190), second);

      assert.deepEqual(findStuckWaiting(fx.db, now).map((s) => s.taskId), [first]);

      await runWaitingSweep(fx.db, fx.router.startWaitingNow, now, new Map(), () => {});
      assert.equal(getTask(fx.db, fx.tenant, first)?.state, 'cancelled');
      assert.equal(getTask(fx.db, fx.tenant, second)?.state, 'routed', 'the later waiter stays queued');

      // The new interrupt task is live, so the remaining waiter is no longer stuck.
      assert.deepEqual(findStuckWaiting(fx.db, now), []);
      assert.deepEqual(findStuckWaiting(fx.db, new Date(now.getTime() + 3_600_000)), []);
    } finally {
      fx.cleanup();
    }
  });

  it('d) a non-200 start is throttled for 5 minutes, then retried', async () => {
    const fx = makeFixture();
    try {
      const t0 = new Date();
      const root = doneRoot(fx);
      const waiting = waiter(fx, root);
      stamp(fx, root, ago(t0, 300));
      stamp(fx, waiting, ago(t0, 300));

      let calls = 0;
      const failing = async (): Promise<{ status: number }> => {
        calls += 1;
        return { status: 500 };
      };
      const attempts = new Map<string, number>();
      const lines: string[] = [];
      await runWaitingSweep(fx.db, failing, t0, attempts, (l) => lines.push(l));
      assert.equal(calls, 1);
      assert.deepEqual(lines, [`voice-inbox: auto-started waiting ${waiting} (blocking work finished) -> 500`]);

      await runWaitingSweep(fx.db, failing, new Date(t0.getTime() + 10_000), attempts, () => {});
      await runWaitingSweep(fx.db, failing, new Date(t0.getTime() + WAITING_RETRY_THROTTLE_MS - 1_000), attempts, () => {});
      assert.equal(calls, 1, 'still throttled inside 5 minutes');

      await runWaitingSweep(fx.db, failing, new Date(t0.getTime() + WAITING_RETRY_THROTTLE_MS + 1_000), attempts, () => {});
      assert.equal(calls, 2, 'retried after 5 minutes');
    } finally {
      fx.cleanup();
    }
  });
});
