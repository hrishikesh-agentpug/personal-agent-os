/**
 * The async-work turn visibility tests — REPURPOSED 2026-10-28.
 *
 * The dedicated ORCHESTRATION turn (async-work-visibility SPEC 2026-10-28
 * §2.2–§2.4) retired within hours of shipping: the operator's model is that a
 * detached free stack waterfall run is an INTERNAL construct of the operator
 * turn it serves — the user sees ONE turn, and the run's progress posts into
 * that turn's task id (LANE_TASK_ID). There is no third kind of turn.
 *
 * What this suite now pins, in the basename the wave's gate already names:
 *   - the origin vocabulary is `system` ONLY (MACHINE_TURN_ORIGINS); the
 *     creator refuses the retired `orchestration` origin, and the retired
 *     `--summary`/`--queue` flags are gone (§2.3 in reverse);
 *   - the briefing and the `latest_request_text` pick treat a HISTORIC
 *     orchestration-stamped row as an ordinary turn (no origin filter left —
 *     can-fail proof 2's successor);
 *   - `orchestration_active` is computed at the SERVER layer from the
 *     async-work registry (a live run naming one of the conversation's turns
 *     via LANE_TASK_ID), never from a turn origin — the ledger-level summary
 *     always says false (§4.2 reattached);
 *   - the render affordances are the LISTING chip only; the per-turn class,
 *     its chip and the never-fold rule are gone (§4.3 in reverse);
 *   - the creator (python, run for real here) inserts operator/system turns
 *     `received` and never mints a running row (§2.3 in reverse).
 *
 * Hermetic: a real ledger in a temp dir under a scratch PA_HOME; nothing here
 * reads or writes the live ledger. The app.js/styles.css/sw.js pins read a
 * COPY when ORCH_TEST_APP_JS / ORCH_TEST_STYLES_CSS / ORCH_TEST_SW_JS point at
 * one (the can-fail proof idiom, same as system-turn.test.ts), so a mutation
 * proof never edits the served assets.
 */

import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  createTask,
  conversationsContainingTaskIds,
  listEvents,
  MACHINE_TURN_ORIGINS,
  openLedger,
  summarizeConversationById,
  transitionTask,
  upsertTenant,
} from '../ledger.js';
import { buildConversationBriefing, CONVERSATION_BRIEFING_MAX, ledgerPathOf } from '../conversation-briefing.js';
import { createRouter, type ApiRequest, type RouteDeps } from '../routes.js';
import type { VoiceInboxConfig } from '../config.js';
import { createSession } from '../identity.js';

// Session tokens are JWTs - pin the signing secret (no PA_HOME set at import).
process.env.VOICE_INBOX_JWT_SECRET = 'vi-test-jwt-secret-orchestration-turn';

const TEST_DIR = dirname(fileURLToPath(import.meta.url)); // dist/tests
const PKG_ROOT = join(TEST_DIR, '..', '..'); // projects/voice-inbox

const TENANT = 't-424242';
const NOW = new Date('2026-10-28T12:00:00.000Z');

type Row = Record<string, unknown>;

/** Synchronous delay: back-to-back writes must not land on the same ms. */
function sleepMs(ms: number): void {
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
}

function readAsset(envVar: string, rel: string): string {
  const override = process.env[envVar];
  return readFileSync(override !== undefined && override !== '' ? override : join(PKG_ROOT, rel), 'utf8');
}

// --- router fixture (system-turn.test.ts's shape) ---------------------------------

interface Fixture {
  dir: string;
  db: ReturnType<typeof openLedger>;
  handle: ReturnType<typeof createRouter>;
  auth: string;
  cleanup: () => void;
}

function makeFixture(): Fixture {
  const dir = mkdtempSync(join(tmpdir(), 'voice-inbox-orchestration-'));
  const prevHome = process.env.PA_HOME;
  process.env.PA_HOME = dir;
  mkdirSync(join(dir, 'voice-inbox'), { recursive: true });
  const db = openLedger(join(dir, 'voice-inbox', 'ledger.sqlite'));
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
    telegramUserId: 424242,
    telegramChatId: -1001234567890,
    displayName: 'Op',
  });
  const { token } = createSession(db, tenant.tenant_id, 168);
  return {
    dir,
    db,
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
    ...(conversationId ? { conversationId: conversationId } : {}),
  });
  return task.task_id;
}

/** Stamp an origin on a task's task.received payload, the way the python
 *  writers leave it (there is no TS create path for a machine origin).
 *  `'orchestration'` seeds a HISTORIC row only — the origin retired
 *  2026-10-28 and no writer mints it anymore; these fixtures stand in for
 *  the rows already in the live ledger. */
function stampOrigin(fx: Fixture, taskId: string, origin: 'system' | 'orchestration'): void {
  const received = listEvents(fx.db, TENANT, taskId).find((e) => e.kind === 'task.received');
  assert.ok(received, 'task.received event missing on a freshly created task');
  const payload = JSON.parse(received.payload_json) as Record<string, unknown>;
  payload['origin'] = origin;
  fx.db
    .prepare('UPDATE events SET payload_json = ? WHERE event_id = ?')
    .run(JSON.stringify(payload), received.event_id);
}

/** The async-work registry fixture, shared by the §4.2 chip tests and the
 *  2026-10-29 stop-control tests. */
const LANE_ID = 'orchtest1';
const laneFile = (dir: string): string => join(dir, 'observations', `dispatch-lane-${LANE_ID}.jsonl`);

/** Seed ONE live lane observation naming `taskId` (LANE_TASK_ID). The pid
 *  is this test process — alive by construction, so ownerIsLive Rule 1
 *  reads live:true (the dispatch file is fresh and its pid exists). */
function seedLiveLane(dir: string, taskId: string): void {
  mkdirSync(join(dir, 'observations'), { recursive: true });
  const rec = {
    ts: new Date().toISOString(),
    kind: 'observed',
    source: 'window',
    provider: 'lane',
    session: 'orch-turn-test',
    pid: process.pid,
    dispatchId: `lane-${LANE_ID}`,
    note: `running:${taskId}`,
    paths: [`@dispatch:lane-${LANE_ID}`],
  };
  writeFileSync(laneFile(dir), `${JSON.stringify(rec)}\n`, 'utf8');
}

// --- the vocabulary (§2.2 after the retirement) ------------------------------------

describe('the machine-origin vocabulary after the retirement', () => {
  it('MACHINE_TURN_ORIGINS carries system ONLY — no orchestration origin exists', () => {
    assert.deepEqual([...MACHINE_TURN_ORIGINS], ['system']);
  });
});

// --- latest_request_text + the briefing on a HISTORIC row (§2.2's remains) ---------

describe('historic orchestration-stamped rows are ordinary turns (§2.2 remains)', () => {
  it('latest_request_text skips a system handoff but surfaces a historic lane row', async () => {
    const fx = makeFixture();
    try {
      const root = operatorTask(fx, 'the operator asked this');
      sleepMs(5);
      const historic = operatorTask(fx, 'Working in the background on lane filelock.', root);
      stampOrigin(fx, historic, 'orchestration');
      const conv = await detail(fx, root);
      assert.equal(
        conv['latest_request_text'],
        'Working in the background on lane filelock.',
        'the historic row is eligible — no origin filter remains on the pick'
      );

      // Can-fail discrimination: the system handoff is still skipped — the
      // pick is a real filter, not an inert pass-through.
      const fx2 = makeFixture();
      try {
        const root2 = operatorTask(fx2, 'the operator asked this');
        sleepMs(5);
        const handoff = operatorTask(fx2, 'MACHINE REMINDER PROMPT', root2);
        stampOrigin(fx2, handoff, 'system');
        const conv2 = await detail(fx2, root2);
        assert.equal(conv2['latest_request_text'], 'the operator asked this', 'the system handoff stays skipped');
      } finally {
        fx2.cleanup();
      }
    } finally {
      fx.cleanup();
    }
  });

  it('a system turn does not surface as latest_request_text even while running', () => {
    const fx = makeFixture();
    try {
      const root = operatorTask(fx, 'fix the flaky things');
      sleepMs(5);
      const handoff = operatorTask(fx, 'MACHINE SUMMARY PROMPT', root);
      stampOrigin(fx, handoff, 'system');
      const live = summarizeConversationById(fx.db, TENANT, root, NOW);
      assert.ok(live, 'conversation summary missing');
      assert.equal(live.latest_request_text, 'fix the flaky things');
    } finally {
      fx.cleanup();
    }
  });
});

// --- orchestration_active reattached (§4.2): the server layer + the registry -------

describe('orchestration_active - reattached to the served operator turn (§4.2)', () => {
  it('the ledger-level summary ALWAYS says false — the flag is the server layer\'s', () => {
    const fx = makeFixture();
    try {
      const root = operatorTask(fx, 'fix the flaky things');
      seedLiveLane(fx.dir, root);
      const summary = summarizeConversationById(fx.db, TENANT, root, NOW);
      assert.ok(summary, 'conversation summary missing');
      assert.equal(
        summary.orchestration_active,
        false,
        'a sync ledger reader cannot see the file registry — it never claims liveness'
      );
    } finally {
      fx.cleanup();
    }
  });

  it('a live run naming the conversation\'s turn sets the flag on the detail payload; gone with the file', async () => {
    const fx = makeFixture();
    try {
      const root = operatorTask(fx, 'fix the flaky things');
      seedLiveLane(fx.dir, root);
      const conv = await detail(fx, root);
      assert.equal(
        conv['orchestration_active'],
        true,
        'the live registry row names this conversation\'s turn via LANE_TASK_ID'
      );

      // Can-fail discrimination: no observation file -> no chip. The pick is
      // the registry, not a constant true.
      const fx2 = makeFixture();
      try {
        const root2 = operatorTask(fx2, 'fix the flaky things');
        const conv2 = await detail(fx2, root2);
        assert.equal(conv2['orchestration_active'], false, 'no live run, no flag');
      } finally {
        fx2.cleanup();
      }
    } finally {
      fx.cleanup();
    }
  });

  it('the list payload carries the same server-derived flag', async () => {
    const fx = makeFixture();
    try {
      const root = operatorTask(fx, 'fix the flaky things');
      seedLiveLane(fx.dir, root);
      const res = await fx.handle(req(fx, 'GET', '/api/v1/conversations'));
      assert.equal(res.status, 200);
      const conversations = (res.body as { conversations: Row[] }).conversations;
      const row = conversations.find((c) => c['conversation_id'] === root);
      assert.ok(row, 'the conversation is listed');
      assert.equal(row!['orchestration_active'], true, 'the listing chip rides the same computation');
    } finally {
      fx.cleanup();
    }
  });

  it('conversationsContainingTaskIds maps live task ids to their conversation (the join)', () => {
    const fx = makeFixture();
    try {
      const root = operatorTask(fx, 'fix the flaky things');
      sleepMs(5);
      const member = operatorTask(fx, 'a later turn', root);
      const set = conversationsContainingTaskIds(fx.db, TENANT, [root, member, 'vi-000000000000']);
      // The set carries CONVERSATION ids — the root task id IS the
      // conversation id, so both members collapse into it.
      assert.ok(set.has(root), 'both members map to the one conversation');
      assert.ok(!set.has(member), 'member task ids are inputs, never outputs');
      assert.equal(set.size, 1, 'both members collapse to one conversation');
      assert.equal(conversationsContainingTaskIds(fx.db, TENANT, []).size, 0, 'empty input, no query');
    } finally {
      fx.cleanup();
    }
  });
});

// --- the briefing on a historic row (can-fail proof 2's successor) ------------------

describe('the briefing counts a historic orchestration-stamped prior (can-fail proof 2 successor)', () => {
  const DISTINCTIVE = 'Working in the background on alpha beta and gamma.';

  interface BriefFixture {
    fx: Fixture;
    root: string;
    current: string;
  }

  /** One conversation: an answered operator root, an optional cancelled
   *  HISTORIC lane row (newest prior, DISTINCTIVE text), and the current
   *  running operator turn (excluded as the briefing's own task). */
  function seed(withHistoric: boolean): BriefFixture {
    const fx = makeFixture();
    const root = operatorTask(fx, 'Write the summary doc');
    sleepMs(5);
    if (withHistoric) {
      const task = createTask(fx.db, TENANT, {
        source: 'text',
        requestText: DISTINCTIVE,
        conversationId: root,
      });
      stampOrigin(fx, task.task_id, 'orchestration');
      fx.db
        .prepare("UPDATE tasks SET state = 'cancelled', updated_at = ? WHERE task_id = ?")
        .run(NOW.toISOString(), task.task_id);
      sleepMs(5);
    }
    const current = operatorTask(fx, 'and then extend the doc', root);
    return { fx, root, current };
  }

  it('counting is load-bearing: with the historic row the head says 2 and its text renders', () => {
    const withTurn = seed(true);
    const withoutTurn = seed(false);
    try {
      const a = buildConversationBriefing(withTurn.fx.db, TENANT, {
        conversationId: withTurn.root,
        excludeTaskId: withTurn.current,
        ledgerPath: ledgerPathOf(withTurn.fx.db),
        maxChars: CONVERSATION_BRIEFING_MAX,
      });
      const b = buildConversationBriefing(withoutTurn.fx.db, TENANT, {
        conversationId: withoutTurn.root,
        excludeTaskId: withoutTurn.current,
        ledgerPath: ledgerPathOf(withoutTurn.fx.db),
        maxChars: CONVERSATION_BRIEFING_MAX,
      });
      assert.ok(a.length > 0, 'the briefing must be non-empty');
      assert.ok(b.length > 0, 'the fallback briefing must be non-empty');
      // With the historic row: counted (n=2, not 1) and, as the newest
      // CANCELLED prior, its prompt rides the cancelled-predecessor line.
      assert.ok(a.includes('2 earlier turn'), `the row must be counted (n=2, got: ${a.split('\n')[0]!})`);
      assert.ok(a.includes(DISTINCTIVE), 'the historic row\'s text renders in the briefing');
      // Without it: falls back to the operator turn alone — the pick
      // discriminates, it is not inert.
      assert.ok(b.includes('1 earlier turn'), `the count falls back to n=1 (got: ${b.split('\n')[0]!})`);
      assert.ok(!b.includes(DISTINCTIVE), 'no lane text without the historic row');
    } finally {
      withTurn.fx.cleanup();
      withoutTurn.fx.cleanup();
    }
  });

  it('no origin filter remains in EITHER twin (the filter and its python helper)', () => {
    const ts = readFileSync(join(PKG_ROOT, 'src', 'conversation-briefing.ts'), 'utf8');
    assert.ok(
      !ts.includes('ORCHESTRATION_ORIGIN'),
      'the TS briefing must not reference the retired origin'
    );
    const py = readFileSync(join(PKG_ROOT, 'scripts', 'route_task.py'), 'utf8');
    assert.ok(
      !py.includes('orchestration_task_ids'),
      'the python briefing twin must not carry the removed filter helper'
    );
  });
});

// --- the creator, for real (§2.3 in reverse) ----------------------------------------

const CREATOR = join(PKG_ROOT, 'scripts', 'create_conversation_task.py');

const paRequire = createRequire(import.meta.url);

function pythonCommand(): string {
  const resolverPath = join(PKG_ROOT, '..', '..', 'pa', 'dist', 'src', 'lib', 'python.js');
  if (existsSync(resolverPath)) {
    const mod = paRequire(resolverPath) as { resolvePythonCommand?: (env: NodeJS.ProcessEnv) => string };
    if (typeof mod.resolvePythonCommand === 'function') return mod.resolvePythonCommand(process.env);
  }
  if (process.env.PYTHON && process.env.PYTHON.trim() !== '') return process.env.PYTHON.trim();
  for (const cmd of ['python3', 'python']) {
    if (spawnSync(cmd, ['--version'], { stdio: 'ignore', timeout: 15_000 }).status === 0) return cmd;
  }
  return 'python';
}

describe('the creator after the retirement (§2.3 in reverse, real python run)', () => {
  interface CreatorFixture {
    dir: string;
    db: ReturnType<typeof openLedger>;
    root: string;
    sibling: string;
    cleanup: () => void;
  }

  function seedCreatorFixture(): CreatorFixture {
    const dir = mkdtempSync(join(tmpdir(), 'voice-inbox-orch-creator-'));
    const prevHome = process.env.PA_HOME;
    process.env.PA_HOME = dir;
    mkdirSync(join(dir, 'voice-inbox'), { recursive: true });
    const db = openLedger(join(dir, 'voice-inbox', 'ledger.sqlite'));
    upsertTenant(db, { telegramUserId: 424242, telegramChatId: -1001234567890, displayName: 'Op' });
    const root = createTask(db, TENANT, { source: 'text', requestText: 'do the wave' }).task_id;
    // A parked sibling ask no joined turn may supersede here (§2.3's old
    // orchestration skip is gone; the ordinary supersede block is untouched).
    const sibling = createTask(db, TENANT, {
      source: 'text',
      requestText: 'a parked question',
      conversationId: root,
    }).task_id;
    db.prepare("UPDATE tasks SET state = 'awaiting_input' WHERE task_id = ?").run(sibling);
    return {
      dir,
      db,
      root,
      sibling,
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

  function runCreator(dir: string, args: string[]): { json: Row | null; raw: string; failed: boolean } {
    let raw = '';
    let failed = false;
    try {
      raw = execFileSync(pythonCommand(), [CREATOR, ...args], {
        env: { ...process.env, PA_HOME: dir },
        encoding: 'utf8',
        timeout: 60_000,
      });
    } catch (err) {
      // A refusal exits non-zero: the creator's own refusal still prints the
      // JSON on stdout; an argparse exit prints usage on STDERR only.
      failed = true;
      const e = err as { stdout?: string; stderr?: string };
      raw = String(e.stdout ?? '') + String(e.stderr ?? '');
    }
    const trimmed = raw.trim();
    return { json: trimmed.startsWith('{') ? (JSON.parse(trimmed) as Row) : null, raw, failed };
  }

  function readTaskRow(db: CreatorFixture['db'], taskId: string): Row {
    return db.prepare('SELECT * FROM tasks WHERE task_id = ?').get(taskId) as Row;
  }

  function countConversationRows(db: CreatorFixture['db'], conversationId: string): number {
    return (db.prepare('SELECT COUNT(*) AS n FROM tasks WHERE conversation_id = ?').get(conversationId) as Row)['n'] as number;
  }

  it('refuses the retired --origin orchestration: no second row is minted, ever', () => {
    const fx = seedCreatorFixture();
    try {
      const before = countConversationRows(fx.db, fx.root);
      const bad = runCreator(fx.dir, [
        '--conversation-id', fx.root,
        '--origin', 'orchestration',
        '--text', 'Working in the background on something.',
      ]);
      assert.equal(bad.failed, true, 'the retired origin must refuse (non-zero exit)');
      // The origin is no longer an argparse choice, so the CLI refusal is the
      // argparse exit (usage on stderr, no JSON on stdout).
      assert.equal(bad.json, null, 'the invalid choice is refused before any row exists');
      assert.match(bad.raw, /invalid choice: 'orchestration'/);
      assert.equal(countConversationRows(fx.db, fx.root), before, 'NO second row was minted');
    } finally {
      fx.cleanup();
    }
  });

  it('the retired --summary/--queue flags are gone (argparse refuses)', () => {
    const fx = seedCreatorFixture();
    try {
      const bad = runCreator(fx.dir, [
        '--conversation-id', fx.root,
        '--origin', 'orchestration',
        '--summary', 'Rebuilding the parsers.',
      ]);
      assert.equal(bad.failed, true, 'an unknown flag is an argparse exit');
      assert.equal(bad.json, null, 'argparse prints no JSON');
      const before = countConversationRows(fx.db, fx.root);
      const bad2 = runCreator(fx.dir, ['--conversation-id', fx.root, '--summary', 'x']);
      assert.equal(bad2.failed, true, '--summary without the retired origin refuses too');
      assert.equal(countConversationRows(fx.db, fx.root), before, 'nothing was minted');
    } finally {
      fx.cleanup();
    }
  });

  it('a system mint still works: inserted received, routed to the last-known topic', () => {
    const fx = seedCreatorFixture();
    try {
      const { json } = runCreator(fx.dir, [
        '--conversation-id', fx.root,
        '--text', 'Resumed by a reminder into this conversation.',
      ]);
      assert.equal(json!['ok'], true, `creator failed: ${JSON.stringify(json)}`);
      const taskId = String(json!['task_id']);
      const row = readTaskRow(fx.db, taskId);
      assert.equal(row['state'], 'received', 'ordinary turns insert received — only the retired origin inserted running');
      const events = listEvents(fx.db, TENANT, taskId);
      const received = events.find((e) => e.kind === 'task.received');
      const payload = JSON.parse((received!.payload_json)) as Row;
      assert.equal(payload['origin'], 'system', 'the system stamp survives');
    } finally {
      fx.cleanup();
    }
  });
});

// --- source pins (the surfaces the render and the vocabulary live on) ---------------

describe('orchestration turn - source pins after the retirement', () => {
  it('app.js SHELL_VERSION and sw.js SHELL_CACHE move together (§4.3 shell bump)', () => {
    const app = readAsset('ORCH_TEST_APP_JS', join('public', 'app.js'));
    const sw = readAsset('ORCH_TEST_SW_JS', join('public', 'sw.js'));
    const appV = /const SHELL_VERSION = '(v\d+)'/.exec(app);
    const swV = /const SHELL_CACHE = 'voice-inbox-shell-(v\d+)'/.exec(sw);
    assert.ok(appV && swV, 'both version constants found');
    assert.equal(appV![1], swV![1], `shell versions must match (app ${appV![1]} vs sw ${swV![1]})`);
  });

  it('styles.css keeps the listing chip and drops the per-turn rule, before .chip-flash (theme-icons T4c)', () => {
    const css = readAsset('ORCH_TEST_STYLES_CSS', join('public', 'styles.css'));
    const orchRule = css.indexOf('.turn-orchestration {');
    const chipRule = css.indexOf('.orchestration-chip {');
    const lastRule = css.indexOf('.chip-flash {');
    assert.equal(orchRule, -1, '.turn-orchestration rule retired');
    assert.ok(chipRule !== -1, '.orchestration-chip rule present');
    assert.ok(chipRule < lastRule, 'the chip rule precedes .chip-flash (the file\'s last rule)');
  });

  it('app.js renders the listing chip only — no per-turn class, chip or never-fold rule', () => {
    const app = readAsset('ORCH_TEST_APP_JS', join('public', 'app.js'));
    assert.ok(app.includes("class: 'orchestration-chip'"), 'the listing chip stays');
    assert.ok(!app.includes('turn-orchestration'), 'the per-turn class is gone');
    assert.ok(!app.includes('orchestration_turn'), 'no per-turn marker field is read');
  });

  it('routes.ts: the per-turn flag is gone; the share drop-list keeps the conversation flag', () => {
    const src = readFileSync(join(PKG_ROOT, 'src', 'routes.ts'), 'utf8');
    assert.ok(!src.includes('orchestration_turn:'), 'detail no longer emits a per-turn flag');
    assert.ok(src.includes('orchestration_active: _dropOrchestrationActive'), 'share drop-list entry');
    assert.ok(src.includes('liveBackgroundTaskIds'), 'the server-layer registry read is present');
  });

  it('the archive migration still skips BOTH machine origins (historic rows)', () => {
    const src = readFileSync(join(PKG_ROOT, 'scripts', 'migrate_inbox_turns_to_archive.py'), 'utf8');
    assert.match(
      src,
      /json_extract\(e\.payload_json, '\$\.origin'\) IN \('system', 'orchestration'\)/,
      'SELECT_SYSTEM_TASK_IDS still carries both — the retired one guards historic rows'
    );
  });
});

// --- the stop control on a done turn (2026-10-29 conditional allowance) -------------
//
// The cancel binding: a `done` turn whose detached background run is still
// live may be cancelled — that flip IS the stop request, and pa's
// orchestration-turn-close kills the run's pid on its next pass (≤5 min,
// gated on the registry's own live flag). A `done` turn with NO live run
// stays refused: a settled answer is history. Both directions are proven
// against the REAL registry parser (pa/dist readLiveAsyncWork over a seeded
// dispatch-lane file), the same harness the §4.2 tests above use.

describe('the stop control on a done turn (2026-10-29 conditional allowance)', () => {
  /** Drive one task to `done` the ordinary way (received → running → done). */
  function driveToDone(fx: Fixture, taskId: string): void {
    transitionTask(fx.db, TENANT, taskId, 'running', { eventKind: 'task.progress' });
    transitionTask(fx.db, TENANT, taskId, 'done', { eventKind: 'task.completed' });
  }

  const taskState = (fx: Fixture, taskId: string): string =>
    (fx.db.prepare('SELECT state FROM tasks WHERE task_id = ?').get(taskId) as { state: string }).state;
  const cancelPayload = (fx: Fixture, taskId: string): Record<string, unknown> => {
    const evt = fx.db
      .prepare("SELECT payload_json FROM events WHERE task_id = ? AND kind = 'task.cancelled'")
      .get(taskId) as { payload_json: string };
    return JSON.parse(evt.payload_json) as Record<string, unknown>;
  };

  it('a done turn WITH a live registry row cancels — the flip IS the stop request', async () => {
    const fx = makeFixture();
    try {
      const root = operatorTask(fx, 'summarize the long report');
      driveToDone(fx, root);
      seedLiveLane(fx.dir, root);
      const res = await fx.handle(req(fx, 'POST', `/api/v1/tasks/${root}/cancel`));
      assert.equal(res.status, 200, JSON.stringify(res.body));
      const body = res.body as { ok: boolean; state: string; stop_requested: boolean };
      assert.equal(body.state, 'cancelled');
      assert.equal(body.stop_requested, true, 'the close job (≤5 min, live-gated) kills the run pid');
      assert.equal(taskState(fx, root), 'cancelled', 'the ledger flip landed');
      assert.equal(cancelPayload(fx, root)['stop_background_run'], true, 'the allowance is visible in history');
    } finally {
      fx.cleanup();
    }
  });

  it('a done turn with NO live run stays refused — a settled answer is history', async () => {
    const fx = makeFixture();
    try {
      const root = operatorTask(fx, 'summarize the long report');
      driveToDone(fx, root);
      const res = await fx.handle(req(fx, 'POST', `/api/v1/tasks/${root}/cancel`));
      assert.equal(res.status, 409, JSON.stringify(res.body));
      assert.equal(taskState(fx, root), 'done', 'untouched — nothing written');
    } finally {
      fx.cleanup();
    }
  });

  it('failed → cancelled still works unchanged at the endpoint (no live row needed)', async () => {
    const fx = makeFixture();
    try {
      const root = operatorTask(fx, 'do the thing');
      transitionTask(fx.db, TENANT, root, 'failed', { eventKind: 'task.failed' });
      const res = await fx.handle(req(fx, 'POST', `/api/v1/tasks/${root}/cancel`));
      assert.equal(res.status, 200, JSON.stringify(res.body));
      assert.equal(taskState(fx, root), 'cancelled');
    } finally {
      fx.cleanup();
    }
  });
});
