/**
 * WP-B18 steer API (phase-B spec 4.18, cases SA1-SA8): the pwa steer target,
 * the pending steer outcome, the serial-aware create, and
 * POST /tasks/:id/redirect ("Start now instead").
 *
 * Router fixture and request helpers copied from thread-endpoints.test.ts
 * (makeFixture, req, queueLines); the SA4/SA7 fixture sets inboxTopic to a
 * `0_*` lane key and adds a `pwaLines` reader, because appendRouteEntry
 * DEMUXES a chat-0 conversation into the sibling route-queue-pwa.jsonl and the
 * telegram file is never created (spec 4.18 SA4/SA7 fixture note).
 *
 * Every case drives the router over HTTP and asserts on the ledger, so the
 * whole suite compiles against the PRE-EDIT build - each pre-edit record is a
 * real runtime failure rather than a tsc error.
 *
 * Hermeticity: PA_HOME is pinned to the fixture dir for every test, so
 * appendRouteEntry's registry/config reads (resolveQueueTarget) resolve
 * against scratch state and can never demote on the live config.
 *
 * Markers are inserted with raw SQL (the B14 precedent): appendEvent mints its
 * own ref_id/ts, and the events row REQUIRES ref_id (no default). This only
 * ever runs against a fixture's own temp ledger.
 */

import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import {
  createTask,
  getTask,
  listEvents,
  mintConversationShare,
  openLedger,
  transitionTask,
  upsertTenant,
} from '../ledger.js';
import { createRouter, type ApiRequest, type ApiResponse, type RouteDeps } from '../routes.js';
import type { VoiceInboxConfig } from '../config.js';
import { createSession } from '../identity.js';
import { STARTED_INSTEAD_CANCEL_SUMMARY } from '../contracts.js';

// Session tokens are JWTs - pin the signing secret (no PA_HOME set here).
process.env.VOICE_INBOX_JWT_SECRET = 'vi-test-jwt-secret-steer-api';

const TENANT = 't-424242';
const TOPIC = '-1001234567890_2002';
const LANE = '0_5';

type Row = Record<string, unknown>;

interface Fixture {
  dir: string;
  db: ReturnType<typeof openLedger>;
  deps: RouteDeps;
  handle: ReturnType<typeof createRouter>;
  auth: string;
  cleanup: () => void;
}

function makeFixture(opts: { inboxTopic?: string } = {}): Fixture {
  const dir = mkdtempSync(join(tmpdir(), 'voice-inbox-steer-api-'));
  // PA_HOME pinned BEFORE anything reads the registry (appendRouteEntry ->
  // resolveQueueTarget), so no live config or registry is ever consulted.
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
    inboxTopic: opts.inboxTopic ?? '-1001234567890_1040',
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
  const { token } = createSession(db, tenant.tenant_id, 168);
  return {
    dir,
    db,
    deps,
    handle: createRouter(deps),
    auth: `Bearer ${token}`,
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

function req(fx: Fixture, method: string, path: string, body?: unknown, auth: string | null = fx.auth): ApiRequest {
  const url = new URL(path, 'http://127.0.0.1');
  const headers: Record<string, string | string[] | undefined> = {};
  if (auth !== null) headers['authorization'] = auth;
  let buf = Buffer.alloc(0);
  if (body !== undefined) {
    headers['content-type'] = 'application/json';
    buf = Buffer.from(JSON.stringify(body), 'utf8');
  }
  return { method, pathname: url.pathname, query: url.searchParams, headers, body: buf };
}

function readLines(path: string): Row[] {
  if (!existsSync(path)) return [];
  return readFileSync(path, 'utf8')
    .split('\n')
    .filter((l) => l.length > 0)
    .map((l) => JSON.parse(l) as Row);
}

/** The telegram queue file - deps.routeQueuePath. */
function queueLines(fx: Fixture): Row[] {
  return readLines(fx.deps.routeQueuePath);
}

/** The pwa queue file: what pa's pwaQueuePathFor resolves (dirname + the fixed
 *  filename, NOT a basename swap). Deliberately re-derived here rather than
 *  imported from pa/dist, per the spec's fixture note. */
function pwaLines(fx: Fixture): Row[] {
  return readLines(join(dirname(fx.deps.routeQueuePath), 'route-queue-pwa.jsonl'));
}

/** A newest steer marker on a WAITING task, inserted raw (B14 precedent). */
function insertMarker(fx: Fixture, taskId: string, steerOutcome: string): void {
  fx.db
    .prepare(
      `INSERT INTO events (tenant_id, task_id, ref_id, kind, summary, payload_json, ts)
       VALUES (?, ?, ?, 'task.progress', ?, ?, ?)`
    )
    .run(
      TENANT,
      taskId,
      's-0000000000b1',
      'Waiting for the current task',
      JSON.stringify({ steer_outcome: steerOutcome }),
      new Date().toISOString()
    );
}

/** A WAITING task on the pwa lane: `routed`, routed_to `0_5`, newest marker
 *  says queued. Mirrors the SA4/SA5/SA6 fixture. */
function waitingLaneTask(fx: Fixture, conversationId?: string, source: 'text' | 'voice' = 'text'): string {
  const task = createTask(fx.db, TENANT, {
    source,
    requestText: 'a queued follow-up',
    ...(source === 'voice' ? { transcript: 'a queued follow-up' } : {}),
    ...(conversationId !== undefined ? { conversationId } : {}),
  });
  transitionTask(fx.db, TENANT, task.task_id, 'routed', { eventKind: 'task.routed', routedTo: LANE });
  insertMarker(fx, task.task_id, 'queued');
  return task.task_id;
}

/** A conversation whose running task holds a pwa lane dispatch resource. */
function pwaRunningConversation(fx: Fixture): string {
  const root = createTask(fx.db, TENANT, { source: 'text', requestText: 'the running work' });
  transitionTask(fx.db, TENANT, root.task_id, 'routed', { eventKind: 'task.routed', routedTo: LANE });
  transitionTask(fx.db, TENANT, root.task_id, 'running', { eventKind: 'task.progress' });
  fx.db
    .prepare('UPDATE tasks SET worker_resource = ?, worker_dispatch_id = ? WHERE task_id = ?')
    .run('pwa-0_5-th3', 'a1b2c3d4e5f6', root.task_id);
  return root.task_id;
}

/** A conversation with one live asking sibling at `awaiting_input`. */
function conversationWithAskingSibling(fx: Fixture): string {
  const root = createTask(fx.db, TENANT, { source: 'text', requestText: 'the running work' });
  transitionTask(fx.db, TENANT, root.task_id, 'routed', { eventKind: 'task.routed', routedTo: TOPIC });
  transitionTask(fx.db, TENANT, root.task_id, 'running', { eventKind: 'task.progress' });
  const asker = createTask(fx.db, TENANT, { source: 'text', requestText: 'a parked question', conversationId: root.task_id });
  fx.db
    .prepare("UPDATE tasks SET state = 'awaiting_input' WHERE task_id = ?")
    .run(asker.task_id);
  return asker.task_id;
}

const body = (res: ApiResponse): Row => res.body as Row;

describe('SA1/SA2 - the create response steer fields (phase B, spec 4.18)', () => {
  it('SA1: a pwa lane dispatch reads as steer_target "thread", not "none"', async () => {
    const fx = makeFixture();
    try {
      const conv = pwaRunningConversation(fx);
      const res = await fx.handle(
        req(fx, 'POST', '/api/v1/tasks', { text: 'redirect this now', continues: conv, steer: 'interrupt' })
      );
      assert.equal(res.status, 200);
      assert.equal(body(res).steer_target, 'thread');
    } finally {
      fx.cleanup();
    }
  });

  it('SA2: a steer create carries steer_outcome "pending"; a plain create carries no such key', async () => {
    const fx = makeFixture();
    try {
      const conv = pwaRunningConversation(fx);
      const steered = await fx.handle(
        req(fx, 'POST', '/api/v1/tasks', { text: 'redirect this now', continues: conv, steer: 'interrupt' })
      );
      assert.equal(steered.status, 200);
      assert.equal(body(steered).steer_outcome, 'pending');

      const plain = await fx.handle(req(fx, 'POST', '/api/v1/tasks', { text: 'a brand new request' }));
      assert.equal(plain.status, 200);
      assert.equal('steer_outcome' in body(plain), false, 'absent when steer was not supplied');
      assert.equal('steer_mode' in body(plain), false);
    } finally {
      fx.cleanup();
    }
  });
});

describe('SA9 - the steer + shell version gate (routing-brain-owns-dispatch §0.4, 2026-10-19)', () => {
  /** A `continues` create with a steer word and an optional shell version.
   *  The brain is NEVER consulted server-side at create — this gate only
   *  decides what lands in tasks.steer_mode (the drain asks later). */
  async function steeredCreate(fx: Fixture, steer: string, shell?: string): Promise<ApiResponse> {
    return fx.handle(
      req(fx, 'POST', '/api/v1/tasks', {
        text: 'a follow-up', continues: pwaRunningConversation(fx), steer,
        ...(shell !== undefined ? { shell } : {}),
      })
    );
  }

  it('queue + a valid shell field is an OPERATOR pick: steer_mode queue is stored verbatim', async () => {
    const fx = makeFixture();
    try {
      const res = await steeredCreate(fx, 'queue', 'v152');
      assert.equal(res.status, 200);
      assert.equal(body(res).steer_mode, 'queue');
    } finally {
      fx.cleanup();
    }
  });

  it('interrupt + shell pins interrupt (the explicit-redirect channel survives)', async () => {
    const fx = makeFixture();
    try {
      const res = await steeredCreate(fx, 'interrupt', 'v152');
      assert.equal(res.status, 200);
      assert.equal(body(res).steer_mode, 'interrupt');
    } finally {
      fx.cleanup();
    }
  });

  it('queue WITHOUT a shell field (an old shell) reads auto — those devices never pin', async () => {
    const fx = makeFixture();
    try {
      const res = await steeredCreate(fx, 'queue');
      assert.equal(res.status, 200);
      assert.equal(body(res).steer_mode, 'auto', 'the safe direction: the brain decides');
    } finally {
      fx.cleanup();
    }
  });

  it('an INVALID shell value is ignored (degrade, never a 400): queue reads auto', async () => {
    const fx = makeFixture();
    try {
      const res = await steeredCreate(fx, 'queue', 'not-a-version');
      assert.equal(res.status, 200, 'a malformed shell never rejects the send');
      assert.equal(body(res).steer_mode, 'auto');
    } finally {
      fx.cleanup();
    }
  });

  it('steer auto + continues is valid and stores auto (the brain settles later)', async () => {
    const fx = makeFixture();
    try {
      const res = await steeredCreate(fx, 'auto', 'v152');
      assert.equal(res.status, 200);
      assert.equal(body(res).steer_mode, 'auto');
      assert.equal(body(res).steer_outcome, 'pending', 'the snapshot fields ride auto verbatim');
    } finally {
      fx.cleanup();
    }
  });

  it('steer auto without continues still answers "steer requires continues"', async () => {
    const fx = makeFixture();
    try {
      const res = await fx.handle(req(fx, 'POST', '/api/v1/tasks', { text: 'new work', steer: 'auto' }));
      assert.equal(res.status, 400);
      assert.deepEqual(body(res), { ok: false, error: 'steer requires continues' });
    } finally {
      fx.cleanup();
    }
  });

  it('an unknown steer word 400s with the grown error text', async () => {
    const fx = makeFixture();
    try {
      const conv = pwaRunningConversation(fx);
      const res = await fx.handle(req(fx, 'POST', '/api/v1/tasks', { text: 'x', continues: conv, steer: 'later' }));
      assert.equal(res.status, 400);
      assert.deepEqual(body(res), { ok: false, error: 'steer must be "auto", "queue" or "interrupt"' });
    } finally {
      fx.cleanup();
    }
  });
});

describe('SA3 - a conversation is one line of work: a join never supersedes (K5)', () => {
  it('SA3: a follow-up leaves the awaiting_input sibling alone', async () => {
    const serial = makeFixture();
    try {
      const asker = conversationWithAskingSibling(serial);
      const conv = getTask(serial.db, TENANT, asker)?.conversation_id as string;
      const res = await serial.handle(
        req(serial, 'POST', '/api/v1/tasks', { text: 'a serial follow-up', continues: conv, steer: 'queue' })
      );
      assert.equal(res.status, 200);
      assert.equal(getTask(serial.db, TENANT, asker)?.state, 'awaiting_input', 'serial: the live ask survives the join');
    } finally {
      serial.cleanup();
    }
  });
});

describe('SA4/SA5/SA6 - POST /tasks/:id/redirect ("Start now instead")', () => {
  it('SA4: a WAITING message starts now as an interrupt steer and the old card ends cancelled', async () => {
    const fx = makeFixture({ inboxTopic: LANE });
    try {
      const waiting = waitingLaneTask(fx);
      const res = await fx.handle(req(fx, 'POST', `/api/v1/tasks/${waiting}/redirect`));
      assert.equal(res.status, 200);
      const b = body(res);
      assert.equal(b.steer_mode, 'interrupt');
      assert.equal(b.steer_outcome, 'pending');
      assert.equal(b.replaces, waiting);
      const newId = b.task_id as string;
      assert.notEqual(newId, waiting);
      assert.equal(b.state, 'received');

      const created = getTask(fx.db, TENANT, newId);
      assert.equal(created?.conversation_id, waiting, 'the new task joins the waiting task conversation');
      assert.equal(created?.steer_mode, 'interrupt');
      assert.equal(created?.request_text, 'a queued follow-up', "the waiting task's words ride along");

      const cancelled = listEvents(fx.db, TENANT, waiting).filter((e) => e.kind === 'task.cancelled');
      assert.equal(cancelled.length, 1);
      assert.deepEqual(JSON.parse(cancelled[0].payload_json), { by: 'operator', started_instead_as: newId });
      assert.equal(cancelled[0].summary, STARTED_INSTEAD_CANCEL_SUMMARY);
      assert.equal(getTask(fx.db, TENANT, waiting)?.state, 'cancelled');

      // The demux: both lines land in the pwa file, telegram file never created.
      const pwa = pwaLines(fx);
      const cancels = pwa.filter((l) => l.kind === 'cancel');
      assert.equal(cancels.length, 1, 'one purge verb for the old card');
      assert.equal(cancels[0].task_id, waiting);
      assert.equal('worker_resource' in cancels[0], false, 'a purge carries no worker identity - it never kills');
      const inboxLines = pwa.filter((l) => l.kind === undefined);
      assert.equal(inboxLines.length, 1, 'and one inbox line for the new task');
      assert.equal(inboxLines[0].task_id, newId);
      assert.equal(existsSync(fx.deps.routeQueuePath), false, 'the telegram queue file is never created');
    } finally {
      fx.cleanup();
    }
  });

  it('SA5: a running task and a routed task with no marker both refuse with 409', async () => {
    const fx = makeFixture({ inboxTopic: LANE });
    try {
      const running = createTask(fx.db, TENANT, { source: 'text', requestText: 'live work' });
      transitionTask(fx.db, TENANT, running.task_id, 'routed', { eventKind: 'task.routed', routedTo: LANE });
      transitionTask(fx.db, TENANT, running.task_id, 'running', { eventKind: 'task.progress' });
      const onRunning = await fx.handle(req(fx, 'POST', `/api/v1/tasks/${running.task_id}/redirect`));
      assert.equal(onRunning.status, 409);
      assert.deepEqual(onRunning.body, { ok: false, error: 'only a waiting message can start now instead' });

      const unmarked = createTask(fx.db, TENANT, { source: 'text', requestText: 'routed but no marker' });
      transitionTask(fx.db, TENANT, unmarked.task_id, 'routed', { eventKind: 'task.routed', routedTo: LANE });
      const onUnmarked = await fx.handle(req(fx, 'POST', `/api/v1/tasks/${unmarked.task_id}/redirect`));
      assert.equal(onUnmarked.status, 409);
      assert.deepEqual(onUnmarked.body, { ok: false, error: 'only a waiting message can start now instead' });
      assert.equal(getTask(fx.db, TENANT, unmarked.task_id)?.state, 'routed', 'a refusal changes nothing');
    } finally {
      fx.cleanup();
    }
  });

  it('SA6: the recording and the attachment ride along to the new task', async () => {
    const fx = makeFixture({ inboxTopic: LANE });
    try {
      const waiting = waitingLaneTask(fx, undefined, 'voice');
      mkdirSync(join(fx.deps.filesDir, waiting), { recursive: true });
      writeFileSync(join(fx.deps.filesDir, waiting, 'notes.txt'), 'the attachment words');
      writeFileSync(join(fx.deps.filesDir, waiting, 'audio.webm'), 'the recording bytes');
      const res = await fx.handle(req(fx, 'POST', `/api/v1/tasks/${waiting}/redirect`));
      assert.equal(res.status, 200);
      const newId = body(res).task_id as string;
      assert.deepEqual(readdirSync(join(fx.deps.filesDir, newId)).sort(), ['audio.webm', 'notes.txt']);
      assert.equal(
        readFileSync(join(fx.deps.filesDir, newId, 'notes.txt'), 'utf8'),
        'the attachment words'
      );
      // The recording rides for playback only - the transcript is the request.
      assert.equal(readFileSync(join(fx.deps.filesDir, newId, 'audio.webm'), 'utf8'), 'the recording bytes');
      assert.equal(getTask(fx.db, TENANT, newId)?.request_text, 'a queued follow-up');
    } finally {
      fx.cleanup();
    }
  });
});

describe('SA7 - POST /tasks/:id/cancel purges a WAITING task\'s queued lane row', () => {
  it('SA7: a waiting pwa task with no worker gets a purge verb and stop_requested:false', async () => {
    const fx = makeFixture({ inboxTopic: LANE });
    try {
      const waiting = waitingLaneTask(fx);
      const res = await fx.handle(req(fx, 'POST', `/api/v1/tasks/${waiting}/cancel`));
      assert.equal(res.status, 200);
      assert.equal(body(res).stop_requested, false, 'there is no worker to stop');
      const cancels = pwaLines(fx).filter((l) => l.kind === 'cancel');
      assert.equal(cancels.length, 1);
      assert.equal(cancels[0].task_id, waiting);
      assert.equal('worker_resource' in cancels[0], false);
      assert.equal('worker_dispatch_id' in cancels[0], false);
      assert.equal(existsSync(fx.deps.routeQueuePath), false);
    } finally {
      fx.cleanup();
    }
  });
});

describe('SA8 - the share view never leaks the queued count', () => {
  it('SA8: a shared conversation with a waiting task drops queued_count from its summary', async () => {
    const fx = makeFixture({ inboxTopic: LANE });
    try {
      const conv = pwaRunningConversation(fx);
      waitingLaneTask(fx, conv);
      const detail = await fx.handle(req(fx, 'GET', `/api/v1/conversations/${conv}`));
      assert.equal(detail.status, 200);
      assert.equal(
        (body(detail).conversation as Row).queued_count,
        1,
        'the fixture really has one waiting member'
      );
      const share = mintConversationShare(fx.db, TENANT, conv);
      const res = await fx.handle(req(fx, 'GET', `/api/v1/share/${share.token}`, undefined, null));
      assert.equal(res.status, 200);
      const summary = (body(res).conversation as { summary: Row }).summary;
      assert.equal('queued_count' in summary, false, 'queued_count leaks into the public share view');
    } finally {
      fx.cleanup();
    }
  });

  it('SA8b: the share view drops router_resume alongside the other router_* internals (schema v22)', async () => {
    const fx = makeFixture({ inboxTopic: LANE });
    try {
      const conv = pwaRunningConversation(fx);
      const task = createTask(fx.db, TENANT, {
        source: 'text', requestText: 'a resumed follow-up', conversationId: conv,
      });
      // Raw SQL fixture seeding (the B14 precedent): the router_* columns are
      // worker-side writes, so the API has no setter for them.
      fx.db
        .prepare(
          "UPDATE tasks SET router_resume = 'router-resume', router_confidence = 'low', router_decline = 'timeout' WHERE task_id = ?"
        )
        .run(task.task_id);
      const share = mintConversationShare(fx.db, TENANT, conv);
      const res = await fx.handle(req(fx, 'GET', `/api/v1/share/${share.token}`, undefined, null));
      assert.equal(res.status, 200);
      const turns = (body(res).conversation as { turns: Row[] }).turns;
      const row = turns.find((t) => t.task_id === task.task_id) as Row | undefined;
      assert.ok(row, 'the seeded task rides the share turns');
      for (const key of ['router_resume', 'router_confidence', 'router_decline']) {
        assert.equal(key in row, false, `${key} leaks into the public share view`);
      }
    } finally {
      fx.cleanup();
    }
  });
});
