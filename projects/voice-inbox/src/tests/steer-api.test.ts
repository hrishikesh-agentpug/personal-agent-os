/**
 * BULK REDIRECT CONTRACT (operator rulings 2026-12-07) — moved here from projects/voice-inbox/CLAUDE.md to stay inside its size budget.
 * **Bulk redirect (operator rulings 2026-12-07)**: "Answer together now" on a WAITING message (POST /tasks/:id/redirect; renamed from "Redirect now" by the wording pass — the COMPOSER split-button "Redirect now" is a DIFFERENT, unchanged mechanism; the button label is COUNT-AWARE: N≥1 above → "Answer together now" + the count-naming confirm, N=0 → the original "Redirect now" verb and notice) folds the WHOLE pending queue above it — every unresolved same-conversation prompt created before the clicked one ends cancelled with the SAME `started_instead_as` evidence (SA10, steer-api.test.ts), so the PWA fold (`foldStartedInstead`) covers them; the response carries `folded:[ids]` (conditional presence).
 * * **Carry-the-text ruling (same day)**: the carrier's `request_text` ABSORBS the folded prompts' words — oldest first, then the clicked one's, blank-line joined under `redirectBatchHeader` (`[Batched: <n> messages, in the order they were sent]`, byte twin of pa steer-compose `batchHeader`, contracts.ts) — so the new turn answers them all together (SA11); voice rows contribute their TRANSCRIPT, a still-transcribing row contributes nothing (placeholder is not words), and the folded rows keep their own request_text as the record.
 * * **A folded sibling's attachments ride too** (round-2 A): copied into the carrier's files dir with the same idiom; a name collision keeps BOTH, the sibling copy prefixed `<task-id>-<name>` (SA13a/b) — best-effort per file.
 * * The fold NEVER touches: RUNNING/TRANSCRIBING siblings; siblings whose run is PHYSICALLY live (the async-work registry names the task — verify F5; liveness is re-checked PER SIBLING right before its cancel, and a registry FAULT folds nothing above, failing toward not cancelling — round-2 B, SA13c); UNDECIDED follow-up drafts (followup row `new`/`deciding` — the operator never sent them; verify F2, read through the TABLE not the engine wiring); an `awaiting_input` sibling when the redirect is chase-shaped (WP-3 twin `isStatusChaseText` — a chase absorbs nothing it did not fold, SA11c).
 * * In the UI the prompts still waiting above the newest replacement carrier render BELOW it (foldStartedInstead's shift), and the confirm sheet's running-turn sentence appears only when a running turn is on screen (round-2 D).
 * * The above-scan runs BEFORE the carrier is created — a created_at tie between the new task and the clicked prompt must never classify the carrier as above itself (SA10d pins it with a future-dated clicked prompt).
 * * The waiting SWEEP shares this handler (one implementation): its candidates are 24 h-windowed, so an OLDER waiter above CAN fold through a sweep auto-start — with absorption, so its words ride the carrier (SA11d); it is never a cancel-and-drop.
 * * The followups-engine `redirect_now` (pwa-lane correction, `performRedirect`) is a DIFFERENT mechanism and did not change.
 */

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

/** Send-order clock for the bulk-redirect fixtures (created_at has ms
 *  resolution — same-ms rows tie and the random-id tie-break flakes). */
const at = (minute: number): string => `2026-12-07T00:${String(minute).padStart(2, '0')}:00.000Z`;

function setCreated(fx: Fixture, taskId: string, iso: string): void {
  fx.db.prepare('UPDATE tasks SET created_at = ? WHERE task_id = ?').run(iso, taskId);
}

/** A routed+queued WAITING member of the given conversation. Seeded with
 *  supersedeAtJoin: false (the routes.test.ts precedent) so ONLY the
 *  redirect handler's own fold is exercised, never the join supersede. */
function queuedTask(fx: Fixture, conversationId: string, text: string): string {
  const task = createTask(fx.db, TENANT, {
    source: 'text', requestText: text, conversationId, supersedeAtJoin: false,
  });
  transitionTask(fx.db, TENANT, task.task_id, 'routed', { eventKind: 'task.routed', routedTo: LANE });
  insertMarker(fx, task.task_id, 'queued');
  return task.task_id;
}

function cancelEvents(fx: Fixture, taskId: string) {
  return listEvents(fx.db, TENANT, taskId).filter((e) => e.kind === 'task.cancelled');
}

/** A conversation member parked at awaiting_input through the LEGAL
 *  received→running→awaiting_input path (verify F3: the raw
 *  received→awaiting_input UPDATE skipped the transition gate and every
 *  ask-flip the cancel path runs), carrying one pending input_request. */
function parkAskingSibling(fx: Fixture, conversationId: string, createdAt?: string): string {
  const asker = createTask(fx.db, TENANT, {
    source: 'text', requestText: 'a parked question', conversationId, supersedeAtJoin: false,
  });
  transitionTask(fx.db, TENANT, asker.task_id, 'running', { eventKind: 'task.progress' });
  transitionTask(fx.db, TENANT, asker.task_id, 'awaiting_input', {
    eventKind: 'task.input_needed',
    eventPayload: { prompt: 'Proceed?' },
  });
  fx.db
    .prepare(
      "INSERT INTO input_requests (request_id, task_id, tenant_id, kind, prompt, params_json, status, created_at)"
      + " VALUES (?, ?, ?, 'text', 'Proceed?', '{}', 'pending', ?)"
    )
    .run(`ir-${asker.task_id.slice(3)}`, asker.task_id, TENANT, new Date().toISOString());
  if (createdAt !== undefined) setCreated(fx, asker.task_id, createdAt);
  return asker.task_id;
}

function askStatus(fx: Fixture, taskId: string): string | undefined {
  return (
    fx.db.prepare('SELECT status FROM input_requests WHERE task_id = ?').get(taskId) as
      { status: string } | undefined
  )?.status;
}

describe('SA10 - bulk redirect folds the pending queue ABOVE the clicked prompt (operator ruling 2026-12-07)', () => {
  it('SA10a: redirect-now folds every unresolved prompt ABOVE the clicked one with started_instead_as and leaves live work and below-prompts in place', async () => {
    const fx = makeFixture({ inboxTopic: LANE });
    try {
      // The conversation's live work (created first — ABOVE the clicked one,
      // and the case the ruling pins: running work is never killed).
      const runningId = pwaRunningConversation(fx);
      setCreated(fx, runningId, at(0));
      const conv = runningId;
      // The pending queue above the clicked prompt: one queued follow-up and
      // one not-yet-routed message.
      const aboveQueued = queuedTask(fx, conv, 'queued above');
      setCreated(fx, aboveQueued, at(1));
      const aboveReceived = createTask(fx.db, TENANT, {
        source: 'text', requestText: 'received above', conversationId: conv,
      });
      setCreated(fx, aboveReceived.task_id, at(2));
      // The clicked prompt.
      const clicked = queuedTask(fx, conv, 'the clicked prompt');
      setCreated(fx, clicked, at(3));
      // A prompt sent after the clicked one — it waits BELOW the new turn.
      const belowQueued = queuedTask(fx, conv, 'queued below');
      setCreated(fx, belowQueued, at(4));

      const res = await fx.handle(req(fx, 'POST', `/api/v1/tasks/${clicked}/redirect`));
      assert.equal(res.status, 200);
      const b = body(res);
      const newId = b.task_id as string;
      assert.notEqual(newId, clicked);
      assert.deepEqual(b.folded, [aboveQueued, aboveReceived.task_id], 'the above queue rides the response');

      // Each folded prompt ends cancelled with the fold evidence — the SAME
      // started_instead_as idiom as the clicked one, so the PWA fold covers it.
      for (const id of [aboveQueued, aboveReceived.task_id]) {
        assert.equal(getTask(fx.db, TENANT, id)?.state, 'cancelled', id);
        const ev = cancelEvents(fx, id);
        assert.equal(ev.length, 1, id);
        assert.equal(ev[0].summary, STARTED_INSTEAD_CANCEL_SUMMARY);
        assert.deepEqual(JSON.parse(ev[0].payload_json), { by: 'operator', started_instead_as: newId });
      }
      // Live work keeps today's behavior (never silently killed)...
      assert.equal(getTask(fx.db, TENANT, runningId)?.state, 'running');
      assert.equal(cancelEvents(fx, runningId).length, 0);
      // ...and the below-prompt waits below the turn, untouched.
      assert.equal(getTask(fx.db, TENANT, belowQueued)?.state, 'routed');
      assert.equal(cancelEvents(fx, belowQueued).length, 0);
      // The clicked prompt still folds exactly as SA4 pinned it.
      assert.deepEqual(JSON.parse(cancelEvents(fx, clicked)[0].payload_json), {
        by: 'operator', started_instead_as: newId,
      });
      // A purge verb rides for every folded queued row (incl. the clicked one).
      const cancels = pwaLines(fx).filter((l) => l.kind === 'cancel');
      assert.deepEqual(
        cancels.map((l) => l.task_id).sort(),
        [aboveQueued, clicked].sort()
      );
    } finally {
      fx.cleanup();
    }
  });

  it('SA10b: a chase-shaped redirect never folds a parked awaiting_input sibling (WP-3)', async () => {
    const fx = makeFixture({ inboxTopic: LANE });
    try {
      const conv = pwaRunningConversation(fx);
      const asker = parkAskingSibling(fx, conv, at(1));
      const clicked = queuedTask(fx, conv, 'any update?');
      setCreated(fx, clicked, at(2));

      const res = await fx.handle(req(fx, 'POST', `/api/v1/tasks/${clicked}/redirect`));
      assert.equal(res.status, 200);
      assert.equal(getTask(fx.db, TENANT, asker)?.state, 'awaiting_input', 'the live ask survives a chase');
      assert.equal(askStatus(fx, asker), 'pending', 'a chase touches no ask');
      assert.equal('folded' in body(res), false, 'nothing folded');
    } finally {
      fx.cleanup();
    }
  });

  it('SA10c: a non-chase redirect folds the awaiting_input sibling above — fold evidence, cancelled ask, question carried', async () => {
    const fx = makeFixture({ inboxTopic: LANE });
    try {
      const conv = pwaRunningConversation(fx);
      const asker = parkAskingSibling(fx, conv, at(1));
      const clicked = queuedTask(fx, conv, 'do this instead now');
      setCreated(fx, clicked, at(2));

      const res = await fx.handle(req(fx, 'POST', `/api/v1/tasks/${clicked}/redirect`));
      assert.equal(res.status, 200);
      const newId = body(res).task_id as string;
      assert.deepEqual(body(res).folded, [asker]);
      assert.equal(getTask(fx.db, TENANT, asker)?.state, 'cancelled');
      const ev = cancelEvents(fx, asker);
      assert.equal(ev.length, 1);
      assert.equal(ev[0].summary, STARTED_INSTEAD_CANCEL_SUMMARY);
      assert.deepEqual(JSON.parse(ev[0].payload_json), { by: 'operator', started_instead_as: newId });
      // The legal cancel path flips the pending ask (never an orphan ask on a
      // folded row).
      assert.equal(askStatus(fx, asker), 'cancelled');
      // The question is part of what the carrier carries (F3).
      assert.equal(
        getTask(fx.db, TENANT, newId)?.request_text,
        '[Batched: 2 messages, in the order they were sent]\n\na parked question\n\ndo this instead now'
      );
    } finally {
      fx.cleanup();
    }
  });

  it('SA10d: the carrier never folds itself — a future-dated clicked prompt cannot classify the new task as above it', async () => {
    const fx = makeFixture({ inboxTopic: LANE });
    try {
      const conv = pwaRunningConversation(fx);
      const sibling = queuedTask(fx, conv, 'queued above');
      setCreated(fx, sibling, at(1));
      const clicked = queuedTask(fx, conv, 'the clicked prompt');
      // Future-dating the clicked prompt makes every later row — the carrier
      // the handler creates next, on the real clock — sort strictly BEFORE it:
      // the exact tie shape that once let a post-create scan fold the carrier
      // into itself. The scan runs before the carrier exists, so the fold is
      // exactly the sibling and the carrier stays received.
      setCreated(fx, clicked, '2027-01-01T00:00:00.000Z');

      const res = await fx.handle(req(fx, 'POST', `/api/v1/tasks/${clicked}/redirect`));
      assert.equal(res.status, 200);
      const newId = body(res).task_id as string;
      assert.deepEqual(body(res).folded, [sibling]);
      assert.equal(getTask(fx.db, TENANT, newId)?.state, 'received', 'the carrier never folds itself');
    } finally {
      fx.cleanup();
    }
  });
});

describe('SA11 - the redirect carrier ABSORBS the folded prompts (operator ruling 2026-12-07: "carry the text")', () => {
  it('SA11a: the carrier request text carries every folded prompt oldest-first, then the clicked one, under the ONE batch header', async () => {
    const fx = makeFixture({ inboxTopic: LANE });
    try {
      const conv = pwaRunningConversation(fx);
      // A voice prompt above: its TRANSCRIPT is its words.
      const aboveVoice = createTask(fx.db, TENANT, {
        source: 'voice', requestText: 'voice caption text', transcript: 'voice above words',
        conversationId: conv, supersedeAtJoin: false,
      });
      transitionTask(fx.db, TENANT, aboveVoice.task_id, 'routed', { eventKind: 'task.routed', routedTo: LANE });
      insertMarker(fx, aboveVoice.task_id, 'queued');
      setCreated(fx, aboveVoice.task_id, at(1));
      const aboveQueued = queuedTask(fx, conv, 'typed above words');
      setCreated(fx, aboveQueued, at(2));
      const clicked = queuedTask(fx, conv, 'the clicked prompt');
      setCreated(fx, clicked, at(3));

      const res = await fx.handle(req(fx, 'POST', `/api/v1/tasks/${clicked}/redirect`));
      assert.equal(res.status, 200);
      const newId = body(res).task_id as string;
      assert.deepEqual(
        getTask(fx.db, TENANT, newId)?.request_text,
        '[Batched: 3 messages, in the order they were sent]\n\nvoice above words\n\ntyped above words\n\nthe clicked prompt'
      );
      // The folded rows keep their own words as the record (cancel evidence
      // unchanged — started_instead_as, not a text rewrite).
      assert.equal(getTask(fx.db, TENANT, aboveQueued)?.request_text, 'typed above words');
      assert.equal(getTask(fx.db, TENANT, aboveQueued)?.state, 'cancelled');
    } finally {
      fx.cleanup();
    }
  });

  it('SA11b: a redirect with nothing above keeps the clicked text verbatim — no batch header', async () => {
    const fx = makeFixture({ inboxTopic: LANE });
    try {
      const conv = pwaRunningConversation(fx);
      const clicked = queuedTask(fx, conv, 'only this prompt');
      setCreated(fx, clicked, at(3));
      const res = await fx.handle(req(fx, 'POST', `/api/v1/tasks/${clicked}/redirect`));
      assert.equal(res.status, 200);
      assert.equal(getTask(fx.db, TENANT, body(res).task_id as string)?.request_text, 'only this prompt');
    } finally {
      fx.cleanup();
    }
  });

  it('SA11c: a chase redirect absorbs nothing it did not fold — the parked ask stays out of the carrier text', async () => {
    const fx = makeFixture({ inboxTopic: LANE });
    try {
      const conv = pwaRunningConversation(fx);
      const asker = parkAskingSibling(fx, conv, at(1));
      const clicked = queuedTask(fx, conv, 'any update?');
      setCreated(fx, clicked, at(2));

      const res = await fx.handle(req(fx, 'POST', `/api/v1/tasks/${clicked}/redirect`));
      assert.equal(res.status, 200);
      const carrierText = getTask(fx.db, TENANT, body(res).task_id as string)?.request_text as string;
      assert.equal(carrierText, 'any update?', 'nothing folded, nothing absorbed');
      assert.equal(carrierText.includes('a parked question'), false);
      assert.equal(getTask(fx.db, TENANT, asker)?.state, 'awaiting_input');
    } finally {
      fx.cleanup();
    }
  });

  it('SA11d: a waiter older than the sweep window folds WITH absorption — its words ride the carrier (F4)', async () => {
    const fx = makeFixture({ inboxTopic: LANE });
    try {
      const conv = pwaRunningConversation(fx);
      // The waiting sweep candidates are windowed to 24 h, so this prompt is
      // invisible to the sweep itself — yet a redirect of a newer waiter must
      // still fold it and CARRY its words (never cancel-and-drop).
      const oldWaiter = queuedTask(fx, conv, 'three days ago words');
      setCreated(fx, oldWaiter, '2026-12-04T00:00:00.000Z');
      const clicked = queuedTask(fx, conv, 'the clicked prompt');
      setCreated(fx, clicked, at(3));

      const res = await fx.handle(req(fx, 'POST', `/api/v1/tasks/${clicked}/redirect`));
      assert.equal(res.status, 200);
      assert.deepEqual(body(res).folded, [oldWaiter]);
      assert.equal(
        getTask(fx.db, TENANT, body(res).task_id as string)?.request_text,
        '[Batched: 2 messages, in the order they were sent]\n\nthree days ago words\n\nthe clicked prompt'
      );
    } finally {
      fx.cleanup();
    }
  });
});

describe('SA12 - the fold never touches undecided drafts or physically live work (verify F2/F5, 2026-12-07)', () => {
  /** One live lane observation naming `taskId` (the orchestration-turn seed
   *  idiom): this process's pid, so ownerIsLive Rule 1 reads live. */
  function seedLiveRun(fx: Fixture, taskId: string): void {
    mkdirSync(join(fx.dir, 'observations'), { recursive: true });
    const rec = {
      ts: new Date().toISOString(),
      kind: 'observed',
      source: 'window',
      provider: 'lane',
      session: 'steer-api-test',
      pid: process.pid,
      dispatchId: `lane-${taskId.slice(3)}`,
      note: `running:${taskId}`,
      paths: [`@dispatch:lane-${taskId.slice(3)}`],
    };
    writeFileSync(join(fx.dir, 'observations', `dispatch-lane-${taskId.slice(3)}.jsonl`), `${JSON.stringify(rec)}\n`, 'utf8');
  }

  function cancelVerbs(fx: Fixture): Row[] {
    return pwaLines(fx).filter((l) => l.kind === 'cancel');
  }

  for (const draftState of ['new', 'deciding'] as const) {
    it(`SA12a: an UNDECIDED follow-up draft (${draftState}) above is never folded — the operator never decided on it`, async () => {
      const fx = makeFixture({ inboxTopic: LANE });
      try {
        const conv = pwaRunningConversation(fx);
        const draft = createTask(fx.db, TENANT, {
          source: 'text', requestText: 'a draft nobody sent', conversationId: conv, supersedeAtJoin: false,
        });
        setCreated(fx, draft.task_id, at(1));
        const atIso = new Date().toISOString();
        fx.db
          .prepare(
            'INSERT INTO followups (task_id, tenant_id, conversation_id, seq, requested, state, version, attempts, created_at, updated_at)'
            + " VALUES (?, ?, ?, 1, 'auto', ?, 1, 0, ?, ?)"
          )
          .run(draft.task_id, TENANT, conv, draftState, atIso, atIso);
        const clicked = queuedTask(fx, conv, 'the clicked prompt');
        setCreated(fx, clicked, at(2));

        const res = await fx.handle(req(fx, 'POST', `/api/v1/tasks/${clicked}/redirect`));
        assert.equal(res.status, 200);
        assert.equal(getTask(fx.db, TENANT, draft.task_id)?.state, 'received', 'the undecided draft survives the fold');
        assert.equal('folded' in body(res), false, 'nothing above was folded');
        assert.equal(
          getTask(fx.db, TENANT, body(res).task_id as string)?.request_text,
          'the clicked prompt',
          'the draft words are never absorbed'
        );
        assert.equal(cancelVerbs(fx).some((l) => l.task_id === draft.task_id), false, 'no purge for the draft');
      } finally {
        fx.cleanup();
      }
    });
  }

  it('SA12b: a routed sibling whose run is PHYSICALLY live is never folded and never purged (F5)', async () => {
    const fx = makeFixture({ inboxTopic: LANE });
    try {
      const conv = pwaRunningConversation(fx);
      const liveSibling = createTask(fx.db, TENANT, {
        source: 'text', requestText: 'live sibling words', conversationId: conv, supersedeAtJoin: false,
      });
      transitionTask(fx.db, TENANT, liveSibling.task_id, 'routed', { eventKind: 'task.routed', routedTo: LANE });
      setCreated(fx, liveSibling.task_id, at(1));
      seedLiveRun(fx, liveSibling.task_id);
      const clicked = queuedTask(fx, conv, 'the clicked prompt');
      setCreated(fx, clicked, at(2));

      const res = await fx.handle(req(fx, 'POST', `/api/v1/tasks/${clicked}/redirect`));
      assert.equal(res.status, 200);
      assert.equal(getTask(fx.db, TENANT, liveSibling.task_id)?.state, 'routed', 'the live sibling keeps producing');
      assert.equal(cancelEvents(fx, liveSibling.task_id).length, 0);
      assert.equal('folded' in body(res), false);
      assert.equal(cancelVerbs(fx).some((l) => l.task_id === liveSibling.task_id), false, 'no purge verb for a live sibling');
      assert.equal(
        getTask(fx.db, TENANT, body(res).task_id as string)?.request_text,
        'the clicked prompt',
        'the live sibling words are not absorbed'
      );
    } finally {
      fx.cleanup();
    }
  });

  it('SA13a: a folded sibling\'s attachment rides to the carrier (round-2 A, red-first)', async () => {
    const fx = makeFixture({ inboxTopic: LANE });
    try {
      const conv = pwaRunningConversation(fx);
      const sibling = queuedTask(fx, conv, 'queued above with a file');
      setCreated(fx, sibling, at(1));
      mkdirSync(join(fx.deps.filesDir, sibling), { recursive: true });
      writeFileSync(join(fx.deps.filesDir, sibling, 'notes.txt'), 'the sibling attachment words');
      const clicked = queuedTask(fx, conv, 'the clicked prompt');
      setCreated(fx, clicked, at(2));

      const res = await fx.handle(req(fx, 'POST', `/api/v1/tasks/${clicked}/redirect`));
      assert.equal(res.status, 200);
      const newId = body(res).task_id as string;
      assert.deepEqual(readdirSync(join(fx.deps.filesDir, newId)).sort(), ['notes.txt']);
      assert.equal(
        readFileSync(join(fx.deps.filesDir, newId, 'notes.txt'), 'utf8'),
        'the sibling attachment words'
      );
    } finally {
      fx.cleanup();
    }
  });

  it('SA13b: a name collision keeps BOTH files, the sibling copy prefixed with its task id', async () => {
    const fx = makeFixture({ inboxTopic: LANE });
    try {
      const conv = pwaRunningConversation(fx);
      const sibling = queuedTask(fx, conv, 'queued above with the same name');
      setCreated(fx, sibling, at(1));
      mkdirSync(join(fx.deps.filesDir, sibling), { recursive: true });
      writeFileSync(join(fx.deps.filesDir, sibling, 'notes.txt'), 'sibling bytes');
      const clicked = queuedTask(fx, conv, 'the clicked prompt');
      setCreated(fx, clicked, at(2));
      mkdirSync(join(fx.deps.filesDir, clicked), { recursive: true });
      writeFileSync(join(fx.deps.filesDir, clicked, 'notes.txt'), 'clicked bytes');

      const res = await fx.handle(req(fx, 'POST', `/api/v1/tasks/${clicked}/redirect`));
      assert.equal(res.status, 200);
      const newId = body(res).task_id as string;
      const names = readdirSync(join(fx.deps.filesDir, newId)).sort();
      assert.equal(names.length, 2, 'both files survive');
      assert.equal(names.includes('notes.txt'), true, "the clicked prompt keeps its name");
      assert.equal(names.includes(`${sibling}-notes.txt`), true, 'the sibling copy is prefixed with its task id');
      assert.equal(readFileSync(join(fx.deps.filesDir, newId, 'notes.txt'), 'utf8'), 'clicked bytes');
      assert.equal(readFileSync(join(fx.deps.filesDir, newId, `${sibling}-notes.txt`), 'utf8'), 'sibling bytes');
    } finally {
      fx.cleanup();
    }
  });

  it('SA13c: a live-run registry FAULT folds nothing above — fail toward not cancelling (round-2 B)', async () => {
    const fx = makeFixture({ inboxTopic: LANE });
    try {
      const conv = pwaRunningConversation(fx);
      const sibling = queuedTask(fx, conv, 'queued above');
      setCreated(fx, sibling, at(1));
      const clicked = queuedTask(fx, conv, 'the clicked prompt');
      setCreated(fx, clicked, at(2));
      // The natural fault: the observations path exists but is not a
      // directory — readdir throws ENOTDIR straight through readObserved.
      writeFileSync(join(fx.dir, 'observations'), 'not a directory');

      const res = await fx.handle(req(fx, 'POST', `/api/v1/tasks/${clicked}/redirect`));
      assert.equal(res.status, 200, 'the fault never fails the redirect itself');
      assert.equal(getTask(fx.db, TENANT, sibling)?.state, 'routed', 'the above sibling is left untouched');
      assert.equal(cancelEvents(fx, sibling).length, 0);
      assert.equal('folded' in body(res), false, 'nothing folded');
      assert.equal(
        getTask(fx.db, TENANT, body(res).task_id as string)?.request_text,
        'the clicked prompt',
        'nothing absorbed off an unreadable registry'
      );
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
