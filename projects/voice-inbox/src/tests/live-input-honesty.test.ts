/**
 * Live-input honesty + send durability (2026-09-22 WP-4):
 *
 * (a) Every ACCEPTED operator live input writes one `task.progress` event
 *     carrying `{live_input:{type, chars}}` — NEVER content: no typed text,
 *     no URL, no coordinates. The discriminating assertion is negative: the
 *     exact strings the operator sent must appear nowhere in the event row.
 * (b) The pane head says what the pane IS (remote control of the agent's
 *     page), carries a "Message the agent" chat path, and the type field's
 *     placeholder says it types into the page, not to the agent.
 * (c) Send durability is source-pinned: `closeComposer()` runs only AFTER
 *     `await createTask(` succeeds inside openComposer's send path, and the
 *     catch keeps every part (the composer's parts ARE the durability — the
 *     Retry/Discard bar retired with the 2026-10-24 unified composer).
 */

import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createRouter, type ApiRequest, type RouteDeps } from '../routes.js';
import type { VoiceInboxConfig } from '../config.js';
import { createTask, openLedger, upsertTenant, type TaskRow } from '../ledger.js';
import { createSession } from '../identity.js';
import { createScreencastStore, type ScreencastStore } from '../screencast-store.js';
import {
  createScreencastInputStore,
  type ScreencastInputStore,
} from '../screencast-input-store.js';

const TEST_DIR = dirname(fileURLToPath(import.meta.url)); // dist/tests
const PKG_ROOT = join(TEST_DIR, '..', '..'); // projects/voice-inbox

const INGEST_TOKEN = 'screencast-ingest-test-token-9f2b7c';

// --- fixtures (same shape as screencast-input.test.ts) -------------------------

interface Fixture {
  dir: string;
  db: ReturnType<typeof openLedger>;
  config: VoiceInboxConfig;
  frameStore: ScreencastStore;
  inputStore: ScreencastInputStore;
  deps: RouteDeps;
  handle: ReturnType<typeof createRouter>;
  cleanup: () => void;
}

function makeFixture(): Fixture {
  const dir = mkdtempSync(join(tmpdir(), 'voice-inbox-live-input-honesty-'));
  const db = openLedger(join(dir, 'ledger.sqlite'));
  writeFileSync(
    join(dir, 'telegram-topic-names.json'),
    JSON.stringify({ '-1001234567890': { 1040: { name: 'Inbox', description: '' } } }),
    'utf8'
  );
  const config: VoiceInboxConfig = {
    port: 8787,
    inboxTopic: '-1001234567890_1040',
    sessionTtlHours: 168,
    pairingTtlMinutes: 10,
    minAudioBytes: 8192,
    screencastIngestToken: INGEST_TOKEN,
    screencastFrameTtlSeconds: 30,
    screencastMaxFrameBytes: 512 * 1024,
    screencastInputEnabled: true,
    screencastInputMaxQueue: 64,
    screencastInputMaxText: 4096,
    screencastInputMaxUrl: 2048,
    screencastInputRatePerSec: 100, // three sequential POSTs in one test stay under the budget
  };
  const frameStore = createScreencastStore({ ttlMs: 30_000, maxBytes: 512 * 1024 });
  const inputStore = createScreencastInputStore({
    maxQueuePerTask: 64,
    maxTextLen: 4096,
    maxUrlLen: 2048,
    rateLimitPerSec: 100,
  });
  const deps: RouteDeps = {
    db,
    config,
    repoRoot: '/repo',
    pairingCodesPath: join(dir, 'pairing-codes.json'),
    routeQueuePath: join(dir, 'route-queue.jsonl'),
    topicNamesPath: join(dir, 'telegram-topic-names.json'),
    answersDir: join(dir, 'answers'),
    filesDir: join(dir, 'files'),
    pushStorageDir: join(dir, 'push-storage'),
    screencastStore: frameStore,
    screencastInputStore: inputStore,
  };
  const prevPaHome = process.env.PA_HOME;
  process.env.PA_HOME = dir;
  return {
    dir,
    db,
    config,
    frameStore,
    inputStore,
    deps,
    handle: createRouter(deps),
    cleanup: () => {
      inputStore.stop();
      frameStore.stop();
      try {
        db.close();
      } catch {
        /* already closed */
      }
      if (prevPaHome === undefined) {
        delete process.env.PA_HOME;
      } else {
        process.env.PA_HOME = prevPaHome;
      }
      rmSync(dir, { recursive: true, force: true });
    },
  };
}

function seedSession(
  fx: Fixture,
  telegramUserId: number,
  name: string
): { tenantId: string; bearer: string } {
  const tenant = upsertTenant(fx.db, {
    telegramUserId,
    telegramChatId: -1001234567890,
    displayName: name,
  });
  const { token } = createSession(fx.db, tenant.tenant_id, 168);
  return { tenantId: tenant.tenant_id, bearer: `Bearer ${token}` };
}

function makeTask(fx: Fixture, tenantId: string): TaskRow {
  return createTask(fx.db, tenantId, { source: 'text', requestText: 'drive this page' });
}

function makeReq(method: string, path: string, auth?: string, body?: Buffer): ApiRequest {
  const url = new URL(path, 'http://127.0.0.1');
  const headers: Record<string, string | string[] | undefined> = {};
  if (auth) headers['authorization'] = auth;
  if (body !== undefined) headers['content-type'] = 'application/json';
  return {
    method,
    pathname: url.pathname,
    query: url.searchParams,
    headers,
    body: body ?? Buffer.alloc(0),
    remoteAddress: '203.0.113.9',
  };
}

const jsonBody = (value: unknown): Buffer => Buffer.from(JSON.stringify(value), 'utf8');

/** The raw event rows for one task — summary + payload_json verbatim, the
 *  surfaces the never-content rule scans. */
function progressEvents(
  fx: Fixture,
  taskId: string
): Array<{ kind: string; summary: string | null; payload_json: string }> {
  return fx.db
    .prepare(
      `SELECT kind, summary, payload_json FROM events
       WHERE task_id = ? AND kind = 'task.progress' ORDER BY event_id ASC`
    )
    .all(taskId) as Array<{ kind: string; summary: string | null; payload_json: string }>;
}

// --- the work-log echo: {type, chars} and NEVER content -------------------------

describe('live input work-log echo', () => {
  it('each accepted input appends one task.progress with {type, chars} — content never logged', async () => {
    const fx = makeFixture();
    try {
      const { tenantId, bearer } = seedSession(fx, 1001, 'A');
      const task = makeTask(fx, tenantId);
      const post = (cmd: unknown) =>
        fx.handle(
          makeReq('POST', `/api/v1/live/${task.task_id}/input`, bearer, jsonBody(cmd))
        );
      // Distinctive content sentinels: a password-shaped string, a url, and
      // odd coordinates — if ANY leaks into summary/payload_json the row is
      // dishonest.
      assert.equal((await post({ type: 'type', text: 'hunter2 secret' })).status, 200);
      assert.equal((await post({ type: 'navigate', url: 'https://example.co/x' })).status, 200);
      assert.equal((await post({ type: 'tap', x: 753, y: 951 })).status, 200);
      assert.equal((await post({ type: 'key', key: 'Enter' })).status, 200);

      const rows = progressEvents(fx, task.task_id);
      assert.equal(rows.length, 4, 'exactly one task.progress per accepted input');
      assert.deepEqual(
        rows.map((r) => JSON.parse(r.payload_json)),
        [
          { live_input: { type: 'type', chars: 14 } },
          { live_input: { type: 'navigate', chars: 20 } },
          { live_input: { type: 'tap', chars: 0 } },
          { live_input: { type: 'key', chars: 5 } },
        ]
      );
      // The never-content rule, asserted negatively on BOTH stored surfaces.
      for (const r of rows) {
        for (const sentinel of ['hunter2', 'example.co', '753', '951']) {
          assert.equal((r.summary ?? '').includes(sentinel), false, `summary leaked ${sentinel}`);
          assert.equal(r.payload_json.includes(sentinel), false, `payload_json leaked ${sentinel}`);
        }
      }
      // The summary renders as a work line — pin its exact shape too.
      assert.equal(rows[0].summary, 'Operator live input: type (14 chars)');
      assert.equal(rows[2].summary, 'Operator live input: tap (0 chars)');
    } finally {
      fx.cleanup();
    }
  });
});

// --- pane honesty + send durability (source invariants) -------------------------

describe('live-pane honesty (source invariants)', () => {
  it('the pane says it drives the PAGE, offers the chat path, and the type field is not a message box', () => {
    const src = readFileSync(join(PKG_ROOT, 'public', 'live-pane.js'), 'utf8');
    assert.ok(
      src.includes('Remote control — this drives the page, not the agent'),
      'pane head must say what the pane IS'
    );
    assert.ok(
      src.includes('Message the agent'),
      'the chat path (message the agent) must sit next to take-over'
    );
    assert.ok(
      src.includes('Type into the page — not a message to the agent'),
      'the type field placeholder must not read as a message box'
    );
  });

  it('the composer closes only after createTask succeeds — a failed send keeps the draft', () => {
    const src = readFileSync(join(PKG_ROOT, 'public', 'app.js'), 'utf8');
    // Scope to openComposer's OWN body (openTextSheet -> openComposer,
    // 2026-10-24 unified composer): the send path lives in the nested
    // sendComposer — the parts are cleared and the bar closed only after
    // `await createTask(` resolves.
    const fn = /function openComposer[\s\S]*?\n\}/.exec(src)?.[0];
    assert.ok(fn !== undefined, 'openComposer not found in app.js');
    const sendAt = fn.indexOf('await createTask(');
    assert.ok(sendAt !== -1, 'sendComposer must await createTask');
    const closeAt = fn.indexOf('closeComposer();', sendAt);
    assert.ok(closeAt > sendAt, 'closeComposer() must run AFTER await createTask( succeeds');
    // The parts survive a failed send: clearing happens between createTask and
    // the close, never before the await.
    const clearAt = fn.indexOf('composer.items.length = 0;', sendAt);
    assert.ok(clearAt > sendAt && clearAt < closeAt,
      'parts clear only after a successful send — a failure keeps the draft');
  });

  it('a failed send keeps every part in the composer — the bar is the durability', () => {
    const src = readFileSync(join(PKG_ROOT, 'public', 'app.js'), 'utf8');
    // state.failedSend + the Retry/Discard bar retired with the composer:
    // a failed send leaves the bar open with every part (text, takes, files)
    // intact and Send re-enabled — the catch carries the retry affordance now.
    const fn = /function openComposer[\s\S]*?\n\}/.exec(src)?.[0];
    assert.ok(fn !== undefined, 'openComposer not found in app.js');
    const sendAt = fn.indexOf('await createTask(');
    const catchAt = fn.indexOf('} catch (e) {', sendAt);
    assert.ok(catchAt > sendAt, 'the send path must catch a failed createTask');
    const catchBody = fn.slice(catchAt, catchAt + 800);
    assert.match(catchBody, /showNotice\('Could not send: ' \+ e\.message\)/,
      'the catch must surface the failure as a notice');
    assert.match(catchBody, /composerUi\) composerUi\.updateSendState\(\)/,
      'the finally must re-enable Send for the retry');
    assert.doesNotMatch(catchBody, /closeComposer\(\)|composer\.items\.length = 0/,
      'the catch must never close the bar or drop the parts');
  });
});
