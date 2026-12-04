/**
 * System (machine-written) handoff turns (2026-09-28) — the read side of the
 * reminder-resume writer's `origin:"system"` stamp:
 *
 *   - the conversation-detail task entry gains `system_turn` (routes.ts), and
 *     the PWA hides the request bubble through it while keeping the answer;
 *   - `latest_request_text` never carries the machine prompt (D4) — it falls
 *     back past a RUN of system turns, not just the head;
 *   - the derived thread status is unchanged by the marker (D3): a system turn
 *     still shows the thread as working;
 *   - a thread Retry of a system turn propagates the marker (D1), else the
 *     retry would show the machine prompt as the operator's own words;
 *   - two source pins: every `renderTurnContent(` call site that passes a task
 *     forwards `hideQuestion`, and every `turnText` sink shows the shared
 *     SYSTEM_TURN_LABEL instead of the prompt (D6).
 *
 * Hermetic: a real ledger in a temp dir under a scratch PA_HOME; nothing here
 * reads or writes the live ledger. The app.js/sw.js pins read a COPY when
 * SYSTEM_TURN_APP_JS / SYSTEM_TURN_SW_JS point at one (the can-fail proof
 * idiom, same as inline-links.test.ts), so a mutation proof never edits the
 * served assets.
 */

import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  createTask,
  getTask,
  listEvents,
  openLedger,
  transitionTask,
  upsertTenant,
} from '../ledger.js';
import { createRouter, type ApiRequest, type ApiResponse, type RouteDeps } from '../routes.js';
import type { VoiceInboxConfig } from '../config.js';
import { createSession } from '../identity.js';

// Session tokens are JWTs - pin the signing secret (no PA_HOME set at import).
process.env.VOICE_INBOX_JWT_SECRET = 'vi-test-jwt-secret-system-turn';

const TENANT = 't-515151';
const TOPIC = '-1001234567890_2002';
/** Pinned clock: the status tokens are time-derived, so the two T3 seeds must
 *  be read through the same `now`. */
const NOW = new Date('2026-09-28T12:00:00.000Z');

type Row = Record<string, unknown>;

/** Synchronous delay: Windows' Date resolution can land back-to-back writes on
 *  the same millisecond, and reading order is created_at then random task_id. */
function sleepMs(ms: number): void {
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
}

interface Fixture {
  dir: string;
  db: ReturnType<typeof openLedger>;
  deps: RouteDeps;
  handle: ReturnType<typeof createRouter>;
  auth: string;
  cleanup: () => void;
}

function makeFixture(): Fixture {
  const dir = mkdtempSync(join(tmpdir(), 'voice-inbox-system-turn-'));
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
    inboxTopic: '-1001234567890_1040',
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
    now: () => NOW,
  };
  const tenant = upsertTenant(db, {
    telegramUserId: 515151,
    telegramChatId: -1001234567890,
    displayName: 'Op',
  });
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

function req(
  fx: Fixture,
  method: string,
  path: string,
  body?: unknown,
  auth: string | null = fx.auth
): ApiRequest {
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

async function detail(fx: Fixture, conversationId: string): Promise<Row> {
  const res = await fx.handle(req(fx, 'GET', `/api/v1/conversations/${conversationId}`));
  assert.equal(res.status, 200);
  return (res.body as { conversation: Row }).conversation;
}

const taskEntries = (conv: Row): Row[] => conv['tasks'] as Row[];

/** The operator's own turn. */
function operatorTask(fx: Fixture, text: string, conversationId?: string): string {
  const task = createTask(fx.db, TENANT, {
    source: 'text',
    requestText: text,
    ...(conversationId ? { conversationId } : {}),
  });
  return task.task_id;
}

/**
 * A handoff turn, as the reminder-resume writer leaves it: a `text` task in an
 * EXISTING conversation whose task.received payload carries origin:"system".
 * The stamp is applied the way the backfill applies it (the writer is python,
 * so there is no TS create path for it) - the row and every other field are
 * untouched, only that event's payload_json gains the key.
 */
function systemTask(fx: Fixture, conversationId: string, text: string): string {
  const task = createTask(fx.db, TENANT, { source: 'text', requestText: text, conversationId });
  const received = listEvents(fx.db, TENANT, task.task_id).find((e) => e.kind === 'task.received');
  assert.ok(received, 'task.received event missing on a freshly created task');
  const payload = JSON.parse(received.payload_json) as Record<string, unknown>;
  payload['origin'] = 'system';
  fx.db
    .prepare('UPDATE events SET payload_json = ? WHERE event_id = ?')
    .run(JSON.stringify(payload), received.event_id);
  return task.task_id;
}

function complete(fx: Fixture, taskId: string, summary: string): void {
  transitionTask(fx.db, TENANT, taskId, 'routed', {
    eventKind: 'task.routed',
    routedTo: TOPIC,
  });
  transitionTask(fx.db, TENANT, taskId, 'running', { eventKind: 'task.progress' });
  transitionTask(fx.db, TENANT, taskId, 'done', {
    eventKind: 'task.completed',
    resultSummary: summary,
  });
}

describe('system handoff turns - conversation detail (2026-09-28)', () => {
  it('T1: system_turn marks only the machine-written turn', async () => {
    const fx = makeFixture();
    try {
      const root = operatorTask(fx, 'pay my e-exampleterm8 PT bill');
      sleepMs(5);
      const handoff = systemTask(fx, root, 'Check the reminder resume and report back');
      sleepMs(5);
      complete(fx, handoff, 'PT payment: paid successfully');

      const conv = await detail(fx, root);
      const byId = new Map(taskEntries(conv).map((t) => [t['task_id'] as string, t]));
      assert.equal(byId.get(root)?.['system_turn'], false, 'the operator root is not a system turn');
      assert.equal(byId.get(handoff)?.['system_turn'], true, 'the handoff turn is a system turn');
      // D2: only the question bubble is hidden - the answer still rides the
      // same task entry, and the turn keeps its events.
      assert.equal(byId.get(handoff)?.['result_summary'], 'PT payment: paid successfully');
      assert.ok(((byId.get(handoff)?.['events'] as Row[]) ?? []).length > 0);
    } finally {
      fx.cleanup();
    }
  });

  it('T1b: every task entry carries the flag - the share handler does not', async () => {
    const fx = makeFixture();
    try {
      const root = operatorTask(fx, 'first ask');
      sleepMs(5);
      const handoff = systemTask(fx, root, 'machine prompt');
      const conv = await detail(fx, root);
      for (const task of taskEntries(conv)) {
        assert.equal(typeof task['system_turn'], 'boolean', `no system_turn on ${task['task_id']}`);
      }
      assert.equal(taskEntries(conv).length, 2);
      assert.ok(handoff);
    } finally {
      fx.cleanup();
    }
  });
});

describe('system handoff turns - latest_request_text never carries the prompt (D4)', () => {
  it('T2a: a system newest turn falls back to the root text', async () => {
    const fx = makeFixture();
    try {
      const root = operatorTask(fx, 'the operator asked this');
      sleepMs(5);
      systemTask(fx, root, 'MACHINE PROMPT A');
      const conv = await detail(fx, root);
      assert.equal(conv['latest_request_text'], 'the operator asked this');
    } finally {
      fx.cleanup();
    }
  });

  it('T2b: an operator follow-up then a system turn shows the follow-up', async () => {
    const fx = makeFixture();
    try {
      const root = operatorTask(fx, 'root ask');
      sleepMs(5);
      complete(fx, root, 'done');
      sleepMs(5);
      const follow = operatorTask(fx, 'operator follow-up', root);
      sleepMs(5);
      systemTask(fx, root, 'MACHINE PROMPT B');
      const conv = await detail(fx, root);
      assert.equal(conv['latest_request_text'], 'operator follow-up');
      assert.ok(follow);
    } finally {
      fx.cleanup();
    }
  });

  it('T2c: TWO consecutive system turns still resolve to the operator text', async () => {
    const fx = makeFixture();
    try {
      const root = operatorTask(fx, 'root ask');
      sleepMs(5);
      complete(fx, root, 'done');
      sleepMs(5);
      systemTask(fx, root, 'MACHINE PROMPT C1');
      sleepMs(5);
      systemTask(fx, root, 'MACHINE PROMPT C2');
      const conv = await detail(fx, root);
      assert.equal(taskEntries(conv).length, 3);
      assert.equal(
        conv['latest_request_text'],
        'root ask',
        'the pick skipped a RUN of system turns, not just the head'
      );
    } finally {
      fx.cleanup();
    }
  });
});

describe('system handoff turns - thread status is unaffected (D3)', () => {
  it('T3: the same thread reads identically with and without origin on the running task', async () => {
    const withFlag = makeFixture();
    const withoutFlag = makeFixture();
    try {
      // An ANSWERED root, so the running turn is the only live member: a leak
      // of the flag into the derivation (dropping the system turn) would then
      // read as an answered thread instead of a working one - the exact
      // difference this compares for.
      const rootA = operatorTask(withFlag, 'what is the bill status');
      sleepMs(5);
      complete(withFlag, rootA, 'the bill is paid');
      sleepMs(5);
      const runA = systemTask(withFlag, rootA, 'MACHINE PROMPT D');
      transitionTask(withFlag.db, TENANT, runA, 'routed', {
        eventKind: 'task.routed',
        routedTo: TOPIC,
      });
      transitionTask(withFlag.db, TENANT, runA, 'running', { eventKind: 'task.progress' });

      const rootB = operatorTask(withoutFlag, 'what is the bill status');
      sleepMs(5);
      complete(withoutFlag, rootB, 'the bill is paid');
      sleepMs(5);
      const runB = operatorTask(withoutFlag, 'plain running follow-up', rootB);
      transitionTask(withoutFlag.db, TENANT, runB, 'routed', {
        eventKind: 'task.routed',
        routedTo: TOPIC,
      });
      transitionTask(withoutFlag.db, TENANT, runB, 'running', { eventKind: 'task.progress' });

      const convA = await detail(withFlag, rootA);
      const convB = await detail(withoutFlag, rootB);
      assert.equal(taskEntries(convA).find((t) => t['task_id'] === runA)?.['system_turn'], true);
      assert.equal(taskEntries(convB).find((t) => t['task_id'] === runB)?.['system_turn'], false);
      for (const field of ['status', 'status_rank', 'band', 'state']) {
        assert.equal(convA[field], convB[field], `${field} changed when origin was stamped`);
      }
      assert.equal(convA['status'], 'running', 'a running system turn keeps the thread visibly working');
    } finally {
      withFlag.cleanup();
      withoutFlag.cleanup();
    }
  });
});

describe('system handoff turns - a Retry stays a system turn (D1)', () => {
  it('T6: the retry payload carries retry_of AND origin, and reads as system_turn', async () => {
    const fx = makeFixture();
    try {
      // A real conversation: an operator root and a handoff turn that failed.
      const root = operatorTask(fx, 'root ask');
      const target = systemTask(fx, root, 'MACHINE PROMPT F');
      transitionTask(fx.db, TENANT, target, 'failed', {
        eventKind: 'task.failed',
        eventPayload: { reason: 'worker crashed' },
      });
      sleepMs(5);

      const retry = createTask(fx.db, TENANT, {
        source: 'text',
        requestText: 'MACHINE PROMPT F',
        conversationId: root,
        retryOf: target,
      });
      const payload = JSON.parse(
        listEvents(fx.db, TENANT, retry.task_id).find((e) => e.kind === 'task.received')?.payload_json ??
          '{}'
      ) as Record<string, unknown>;
      assert.equal(payload['retry_of'], target);
      assert.equal(payload['origin'], 'system', 'a Retry of a system turn must stay a system turn');
      assert.equal(
        payload['occurrence_key'],
        undefined,
        'occurrence_key is a --create-only dedup token and is never propagated'
      );

      const conv = await detail(fx, root);
      const byId = new Map(taskEntries(conv).map((t) => [t['task_id'] as string, t]));
      assert.equal(byId.get(retry.task_id)?.['system_turn'], true);
      assert.equal(getTask(fx.db, TENANT, target)?.retried_by, retry.task_id);
    } finally {
      fx.cleanup();
    }
  });

  it('T6b: a Retry of an OPERATOR task gains no origin key', async () => {
    const fx = makeFixture();
    try {
      const root = operatorTask(fx, 'root ask');
      const mine = operatorTask(fx, 'operator turn that failed', root);
      transitionTask(fx.db, TENANT, mine, 'failed', {
        eventKind: 'task.failed',
        eventPayload: { reason: 'worker crashed' },
      });
      sleepMs(5);
      const retry = createTask(fx.db, TENANT, {
        source: 'text',
        requestText: 'operator turn that failed',
        conversationId: root,
        retryOf: mine,
      });
      const payload = JSON.parse(
        listEvents(fx.db, TENANT, retry.task_id).find((e) => e.kind === 'task.received')?.payload_json ??
          '{}'
      ) as Record<string, unknown>;
      assert.equal(payload['retry_of'], mine);
      assert.equal(payload['origin'], undefined, 'an operator turn is not a system turn');
      const conv = await detail(fx, root);
      const byId = new Map(taskEntries(conv).map((t) => [t['task_id'] as string, t]));
      assert.equal(byId.get(retry.task_id)?.['system_turn'], false);
    } finally {
      fx.cleanup();
    }
  });
});

const TEST_DIR = dirname(fileURLToPath(import.meta.url)); // dist/tests
const PKG_ROOT = join(TEST_DIR, '..', '..'); // projects/voice-inbox

/** Read a shell asset, or a COPY of one when the override points at one. */
function readAsset(envOverride: string, relative: string): string {
  const override = process.env[envOverride];
  return readFileSync(override !== undefined && override !== '' ? override : join(PKG_ROOT, relative), 'utf8');
}

describe('system handoff turns - PWA source pins', () => {
  it('T4: every renderTurnContent call site passes hideQuestion, and no turnText sink shows a system prompt', () => {
    const src = readAsset('SYSTEM_TURN_APP_JS', join('public', 'app.js'));

    // WP-B19 (7c02176) added the fourth call site (the trailing-WAITING tail
    // loop) and it forwards the flag like the rest — counts moved 3 -> 4.
    // Phone-fix wave (2026-10-18) added the fifth (the seen-aware fold's
    // expanded-unseen loop) — counts moved 4 -> 5; it forwards the flag too.
    assert.equal(
      (src.match(/hideQuestion: !!/g) ?? []).length,
      5,
      'every renderTurnContent( call site that passes a task must forward hideQuestion'
    );
    // The definition's own signature is not a call site (the regex match starts at
    // `renderTurnContent`, so it does not carry the `function ` keyword).
    const callSites = (src.match(/renderTurnContent\([^)]*\)/g) ?? []).filter(
      (call) => !/newestAnswered, opts\)$/.test(call)
    );
    assert.equal(callSites.length, 5, `expected exactly 5 renderTurnContent( call sites, saw ${callSites.length}`);
    for (const call of callSites) {
      assert.match(
        call,
        /hideQuestion: !!/,
        `a renderTurnContent( call site does not forward hideQuestion: ${call}`
      );
    }

    assert.equal(
      (src.match(/task\.system_turn \? SYSTEM_TURN_LABEL/g) ?? []).length,
      0,
      'every sink routes through the turnRequestLabel helper (WP-L 2026-11-06); no sink may re-derive the ternary'
    );
    assert.match(src, /const SYSTEM_TURN_LABEL = 'Automatic follow-up';/);
    assert.match(src, /function turnRequestLabel\(task\)/, 'the WP-L trigger-or-fallback helper must exist');
    assert.match(src, /turnRequestLabel\(task\);/, 'the recap header prompt routes through the helper');

    // Edit 3c: the render signature must fingerprint the flag, or a backfill
    // landing between polls would not re-render the hidden bubble.
    const sig = src.match(/function conversationSignature\([^)]*\) \{[\s\S]*?\n\}/)?.[0];
    assert.ok(sig, 'conversationSignature not found in public/app.js');
    assert.match(sig, /t\.request_text \|\| ''[\s\S]*?!!?t\.system_turn/, 'the per-task tuple must carry system_turn');
  });

  it('T5: the shell version is greater than HEAD\'s', (t) => {
    const current = /const SHELL_CACHE = 'voice-inbox-shell-(v\d+)'/.exec(
      readAsset('SYSTEM_TURN_SW_JS', join('public', 'sw.js'))
    )?.[1];
    assert.ok(current, "SHELL_CACHE literal 'voice-inbox-shell-v<N>' not found in public/sw.js");
    const appVersion = /const SHELL_VERSION = '(v\d+)'/.exec(
      readAsset('SYSTEM_TURN_APP_JS', join('public', 'app.js'))
    )?.[1];
    assert.equal(appVersion, current, 'SHELL_VERSION and SHELL_CACHE must move together (the shell pair)');

    const repoRoot = join(PKG_ROOT, '..', '..');
    let head: string | undefined;
    try {
      head = execFileSync('git', ['-C', repoRoot, 'show', 'HEAD:projects/voice-inbox/public/sw.js'], {
        encoding: 'utf8',
        stdio: ['ignore', 'pipe', 'ignore'],
        windowsHide: true,
      });
    } catch {
      t.skip(`git unavailable or HEAD has no public/sw.js (${repoRoot}) - shell-bump check skipped`);
      return;
    }
    const headVersion = /const SHELL_CACHE = 'voice-inbox-shell-(v\d+)'/.exec(head)?.[1];
    assert.ok(headVersion, "HEAD's public/sw.js has no SHELL_CACHE literal - cannot compare");
    // The greater-than pin can only hold while the bump is UNCOMMITTED: once
    // the wave lands, working-tree vN == HEAD's vN forever after. When the
    // working sw.js is byte-identical to HEAD's there is no uncommitted
    // public/* change to police — skip instead of failing post-commit. An
    // env override (mutation-style proof) still runs the comparison, so the
    // check keeps its ability to fail.
    if (
      process.env.SYSTEM_TURN_SW_JS === undefined || process.env.SYSTEM_TURN_SW_JS === ''
    ) {
      const working = readAsset('SYSTEM_TURN_SW_JS', join('public', 'sw.js'));
      if (working === head) {
        t.skip('shell bump already committed - working sw.js is byte-identical to HEAD');
        return;
      }
    }
    assert.ok(
      Number(current.slice(1)) > Number(headVersion.slice(1)),
      `shell version v${current.slice(1)} must be greater than HEAD's v${headVersion.slice(1)} - any public/* change bumps it`
    );
  });
});