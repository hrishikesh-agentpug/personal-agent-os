/**
 * Conversation briefing tests (AI-conversation-context WP-1, 2026-09-10;
 * rewritten t-3, 2026-09-18 for the lookup-reference format): the §3.2
 * rendered format (head + a single runnable sqlite3 lookup line + foot, no
 * more per-turn dump), the "nothing to say" empty case, the all-or-nothing
 * `maxChars` guard, bracketed-task-id neutralisation on the `conversation_meta`
 * fields, and the two cross-package pins (§3.1's `STEER_MESSAGE_LIMIT`
 * hand-copy of the bot's `STEER_MESSAGE_MAX`, and §3.4's budget arithmetic).
 *
 * Fixture A's expected string is the GOLDEN string
 * `tests/test_worker_scripts.py`'s `GOLDEN_BRIEFING` copies byte-for-byte —
 * the cross-language pin (§7.2 G4). Do not reword it here without moving the
 * python copy in the same change.
 */

// S9 (2026-11-10): HB-V5 drives pa's real drain, whose logger writes under
// PA_HOME; without this pin every run appended steer-deadline lines to the
// operator's live ~/.pa/app.log.jsonl. pa resolves PA_HOME per call, so a pin
// set here (before any test body runs) is what the logger sees. Node's test
// runner gives this file its own process, so the variable cannot leak.
import { mkdtempSync as mkdtempForHome, rmSync as rmForHome } from 'node:fs';
import { tmpdir as tmpdirForHome } from 'node:os';
import { join as joinForHome } from 'node:path';
const briefingHome = mkdtempForHome(joinForHome(tmpdirForHome(), 'voice-inbox-briefing-home-'));
process.env.PA_HOME = briefingHome;

import { after, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { openLedger, setConversationMeta, upsertTenant } from '../ledger.js';
import { buildTargetInjectionText } from '../bridge-writer.js';
import {
  BRIEFING_TRIM_MARKER,
  CONVERSATION_BRIEFING_FIELD_MAX,
  CONVERSATION_BRIEFING_MAX,
  CONVERSATION_BRIEFING_MIN,
  ROUTE_TEXT_MAX,
  STEER_MESSAGE_LIMIT,
  briefingBudget,
  briefingForReleasedSteer,
  buildConversationBriefing,
  buildTargetInjectionTextWithBriefing,
  conversationBriefingFloor,
  ledgerPathOf,
  type ReleasedSteerEntry,
} from '../conversation-briefing.js';

const TEST_DIR = dirname(fileURLToPath(import.meta.url)); // dist/tests
const PKG_ROOT = join(TEST_DIR, '..', '..'); // projects/voice-inbox

const TENANT = 't-42';
const CONVO = 'vi-aaaaaaaaaaaa';
const LEDGER_PATH = 'C:/tmp/pa/voice-inbox/ledger.sqlite';

interface Fixture {
  db: ReturnType<typeof openLedger>;
  dir: string;
  cleanup: () => void;
}

function makeFixture(): Fixture {
  const dir = mkdtempSync(join(tmpdir(), 'voice-inbox-briefing-'));
  const db = openLedger(join(dir, 'ledger.sqlite'));
  upsertTenant(db, { telegramUserId: 42, telegramChatId: -100042 });
  return {
    db,
    dir,
    cleanup: () => {
      try {
        db.close();
      } catch {
        /* already closed */
      }
      rmSync(dir, { recursive: true, force: true });
    },
  };
}

/** Direct row insert — `createTask` mints its own id/timestamps, but these
 * fixtures need explicit `task_id`/`created_at` to pin an exact turn order. */
function seedTask(
  db: Fixture['db'],
  row: {
    taskId: string;
    conversationId: string;
    requestText: string;
    resultSummary: string | null;
    state: string;
    createdAt: string;
  }
): void {
  db.prepare(
    `INSERT INTO tasks
       (task_id, tenant_id, source, transcript, request_text, state, routed_to, routing_reason,
        result_summary, created_at, updated_at, conversation_id, worker_resource, worker_dispatch_id, steer_mode)
     VALUES (?, ?, 'text', NULL, ?, ?, NULL, NULL, ?, ?, ?, ?, NULL, NULL, NULL)`
  ).run(
    row.taskId,
    TENANT,
    row.requestText,
    row.state,
    row.resultSummary,
    row.createdAt,
    row.createdAt,
    row.conversationId
  );
}

/** Fixture A (golden) — §6.1 of the spec. */
function seedFixtureA(db: Fixture['db']): void {
  seedTask(db, {
    taskId: 'vi-aaaaaaaaaaaa',
    conversationId: CONVO,
    requestText: "Write a Strava caption for today's workout",
    resultSummary: 'Here are three caption options for the tempo run.',
    state: 'done',
    createdAt: '2026-09-09T10:00:00.000Z',
  });
  seedTask(db, {
    taskId: 'vi-bbbbbbbbbbbb',
    conversationId: CONVO,
    requestText: 'Make it shorter',
    resultSummary: null,
    state: 'running',
    createdAt: '2026-09-09T11:00:00.000Z',
  });
  seedTask(db, {
    taskId: 'vi-cccccccccccc',
    conversationId: CONVO,
    requestText: 'Not Rava. Strava.',
    resultSummary: null,
    state: 'routed',
    createdAt: '2026-09-10T09:00:00.000Z',
  });
  setConversationMeta(
    db,
    TENANT,
    CONVO,
    {
      title: "Strava caption for today's workout",
      recap: 'Three caption drafts are on the table; the operator wants a shorter one.',
      next_action: 'Pick one of the three captions.',
    },
    new Date().toISOString()
  );
}

/** Fixture C/D — eight prior turns, one hour apart, no conversation_meta,
 * plus the excluded current task. */
function seedFixtureC(db: Fixture['db']): void {
  const turnIds = [
    'vi-aaaaaaaaaaaa',
    'vi-d00000000002',
    'vi-d00000000003',
    'vi-d00000000004',
    'vi-d00000000005',
    'vi-d00000000006',
    'vi-d00000000007',
    'vi-d00000000008',
  ];
  turnIds.forEach((taskId, i) => {
    seedTask(db, {
      taskId,
      conversationId: CONVO,
      requestText: `turn ${i + 1}`,
      resultSummary: null,
      state: 'done',
      createdAt: `2026-09-01T${String(i).padStart(2, '0')}:00:00.000Z`,
    });
  });
  seedTask(db, {
    taskId: 'vi-cccccccccccc',
    conversationId: CONVO,
    requestText: 'the current follow-up',
    resultSummary: null,
    state: 'routed',
    createdAt: '2026-09-01T08:00:00.000Z',
  });
}

const GOLDEN_A =
  'Conversation so far (vi-aaaaaaaaaaaa): 2 earlier turn(s), oldest first.\n' +
  "Title: Strava caption for today's workout\n" +
  'Where it stands: Three caption drafts are on the table; the operator wants a shorter one.\n' +
  'Next: Pick one of the three captions.\n' +
  'Full turn-by-turn record: sqlite3 "C:/tmp/pa/voice-inbox/ledger.sqlite" "SELECT created_at, ' +
  "request_text, result_summary FROM tasks WHERE conversation_id = 'vi-aaaaaaaaaaaa' ORDER BY " +
  'created_at ASC".\n' +
  'End of the conversation record. Do not restate what is already recorded above — state only what is new or changed.\n';

// Remove the pinned temp PA_HOME. pa's log.ts requires draining queued appends
// before the directory goes (entries are pinned to the PA_HOME at enqueue).
after(async () => {
  try {
    const { flushLog } = await import('../../../../pa/dist/src/lib/log.js');
    await flushLog();
  } catch { /* pa dist unavailable: nothing queued from this file */ }
  try { rmForHome(briefingHome, { recursive: true, force: true }); } catch { /* best effort */ }
});

describe('conversation briefing — format, budget and cross-package limits', () => {
  it('S9: the suite runs under a temporary PA_HOME, never the live one', () => {
    const home = process.env.PA_HOME ?? '';
    assert.ok(home !== '' && join(home).startsWith(join(tmpdir())), `PA_HOME must be a temp dir, got "${home}"`);
  });

  it('fixture A (golden): renders the exact §3.2 format for two prior turns plus meta', () => {
    const fx = makeFixture();
    try {
      seedFixtureA(fx.db);
      const result = buildConversationBriefing(fx.db, TENANT, {
        conversationId: CONVO,
        excludeTaskId: 'vi-cccccccccccc',
        ledgerPath: LEDGER_PATH,
        maxChars: 1200,
      });
      assert.equal(result, GOLDEN_A);
    } finally {
      fx.cleanup();
    }
  });

  it('fixture B (lookup line shape): the lookup line names the ledger path and conversation id exactly', () => {
    const fx = makeFixture();
    try {
      seedFixtureC(fx.db);
      const result = buildConversationBriefing(fx.db, TENANT, {
        conversationId: CONVO,
        excludeTaskId: 'vi-cccccccccccc',
        ledgerPath: LEDGER_PATH,
        maxChars: 1200,
      });
      assert.ok(
        result.includes(
          'Full turn-by-turn record: sqlite3 "C:/tmp/pa/voice-inbox/ledger.sqlite" "SELECT ' +
            "created_at, request_text, result_summary FROM tasks WHERE conversation_id = " +
            "'vi-aaaaaaaaaaaa' ORDER BY created_at ASC\".\n"
        ),
        result
      );
      // No per-turn content and no drop-count line survive from the old format.
      assert.equal(result.includes('You asked:'), false, result);
      assert.equal(result.includes('older turn(s)'), false, result);
    } finally {
      fx.cleanup();
    }
  });

  it('fixture C (terminating guard): maxChars too small to fit minimal floor returns \'\', one char more fits', () => {
    const fx = makeFixture();
    try {
      seedFixtureC(fx.db);
      const full = buildConversationBriefing(fx.db, TENANT, {
        conversationId: CONVO,
        excludeTaskId: 'vi-cccccccccccc',
        ledgerPath: LEDGER_PATH,
        maxChars: 1200,
      });
      // At full length, renders full briefing with full foot
      const atFull = buildConversationBriefing(fx.db, TENANT, {
        conversationId: CONVO,
        excludeTaskId: 'vi-cccccccccccc',
        ledgerPath: LEDGER_PATH,
        maxChars: full.length,
      });
      assert.equal(atFull, full);

      // Minimal floor threshold (with short foot)
      const floor = buildConversationBriefing(fx.db, TENANT, {
        conversationId: CONVO,
        excludeTaskId: 'vi-cccccccccccc',
        ledgerPath: LEDGER_PATH,
        maxChars: 350,
      });
      const threshold = floor.length;
      const atThreshold = buildConversationBriefing(fx.db, TENANT, {
        conversationId: CONVO,
        excludeTaskId: 'vi-cccccccccccc',
        ledgerPath: LEDGER_PATH,
        maxChars: threshold,
      });
      assert.equal(atThreshold, floor);
      const belowThreshold = buildConversationBriefing(fx.db, TENANT, {
        conversationId: CONVO,
        excludeTaskId: 'vi-cccccccccccc',
        ledgerPath: LEDGER_PATH,
        maxChars: threshold - 1,
      });
      assert.equal(belowThreshold, '');
    } finally {
      fx.cleanup();
    }
  });

  it('fixture D (never overflows, well under a large cap): the result never exceeds maxChars, and stays well under a generous cap', () => {
    const fx = makeFixture();
    try {
      seedFixtureC(fx.db);
      for (const maxChars of [0, 50, 100, 199, 200, 320, 600, 1200]) {
        const result = buildConversationBriefing(fx.db, TENANT, {
          conversationId: CONVO,
          excludeTaskId: 'vi-cccccccccccc',
          ledgerPath: LEDGER_PATH,
          maxChars,
        });
        assert.ok(
          result.length <= maxChars,
          `maxChars=${maxChars} produced length ${result.length}: ${result}`
        );
      }
      const generous = buildConversationBriefing(fx.db, TENANT, {
        conversationId: CONVO,
        excludeTaskId: 'vi-cccccccccccc',
        ledgerPath: LEDGER_PATH,
        maxChars: CONVERSATION_BRIEFING_MAX,
      });
      // The lookup-line format is roughly constant size regardless of how many
      // prior turns exist (8 here) — well under the hard cap, unlike the old
      // turn-dump format which grew with turn count.
      assert.ok(
        generous.length < CONVERSATION_BRIEFING_MAX / 2,
        `expected the fixed-size lookup format well under half the cap, got ${generous.length}: ${generous}`
      );
    } finally {
      fx.cleanup();
    }
  });

  it('fixture E (nothing to say): a conversation whose only task is the excluded one renders \'\'', () => {
    const fx = makeFixture();
    try {
      seedTask(fx.db, {
        taskId: 'vi-eeeeeeeeeeee',
        conversationId: 'vi-eeeeeeeeeeee',
        requestText: 'the only task',
        resultSummary: null,
        state: 'routed',
        createdAt: '2026-09-05T00:00:00.000Z',
      });
      const result = buildConversationBriefing(fx.db, TENANT, {
        conversationId: 'vi-eeeeeeeeeeee',
        excludeTaskId: 'vi-eeeeeeeeeeee',
        ledgerPath: LEDGER_PATH,
        maxChars: 1200,
      });
      assert.equal(result, '');
    } finally {
      fx.cleanup();
    }
  });

  it('fixture F (no bracketed task ids): a conversation_meta field carrying the bracket shape is neutralised', () => {
    const fx = makeFixture();
    try {
      seedFixtureA(fx.db);
      setConversationMeta(
        fx.db,
        TENANT,
        CONVO,
        { next_action: 'Routed [Voice task vi-0123456789ab] onward' },
        new Date().toISOString()
      );
      const result = buildConversationBriefing(fx.db, TENANT, {
        conversationId: CONVO,
        excludeTaskId: 'vi-cccccccccccc',
        ledgerPath: LEDGER_PATH,
        maxChars: 1200,
      });
      assert.equal(/\[Voice(?: inbox)? task vi-[0-9a-f]{12}(?=[\]\s])/.test(result), false, result);
      assert.ok(result.includes('(voice task vi-0123456789ab]'), result);
    } finally {
      fx.cleanup();
    }
  });

  it('fixture G (cross-package limit pin): STEER_MESSAGE_LIMIT matches the bot\'s STEER_MESSAGE_MAX', () => {
    const source = readFileSync(
      join(PKG_ROOT, '..', '..', 'pa', 'src', 'lib', 'voice-inbox-entries.ts'),
      'utf8'
    );
    const match = /export const STEER_MESSAGE_MAX = (\d+);/.exec(source);
    assert.ok(match, 'STEER_MESSAGE_MAX not found in pa/src/lib/voice-inbox-entries.ts');
    assert.equal(
      Number(match![1]),
      STEER_MESSAGE_LIMIT,
      "the bot's STEER_MESSAGE_MAX moved; update STEER_MESSAGE_LIMIT and ROUTE_TEXT_MAX in conversation-briefing.ts and route_task.py"
    );
  });

  it('fixture H (budget arithmetic): briefingBudget is min(cap, ROUTE_TEXT_MAX - baseLength)', () => {
    // Re-derived 2026-11-04 (WP-1): ROUTE_TEXT_MAX decoupled to 8000 — sizes
    // keyed off the constant so the next recalibration cannot silently stale these.
    assert.equal(briefingBudget(ROUTE_TEXT_MAX - 250), 250);
    assert.equal(briefingBudget(1000), CONVERSATION_BRIEFING_MAX);
    assert.equal(briefingBudget(ROUTE_TEXT_MAX + 50), -50);
  });

  it('ledgerPathOf: forward-slashes the sqlite file path better-sqlite3 was opened with', () => {
    const fx = makeFixture();
    try {
      const path = ledgerPathOf(fx.db);
      assert.equal(path.includes('\\'), false, path);
      assert.ok(path.endsWith('/ledger.sqlite'), path);
    } finally {
      fx.cleanup();
    }
  });

  it('buildTargetInjectionTextWithBriefing threads attachments into the target text', () => {
    const fx = makeFixture();
    try {
      seedFixtureA(fx.db);
      const base = {
        taskId: 'vi-cccccccccccc',
        requestText: 'Not Rava. Strava.',
        reason: 'operator reroute',
        repoRoot: '<repo>',
        conversationId: CONVO,
      };
      const without = buildTargetInjectionTextWithBriefing(fx.db, TENANT, base);
      const withSegment = buildTargetInjectionTextWithBriefing(fx.db, TENANT, {
        ...base,
        attachments: ['D:/x/a.png', 'D:/x/b.mp4'],
      });
      assert.ok(withSegment.includes('Attachments (2): D:/x/a.png; D:/x/b.mp4.'), withSegment);
      assert.equal(without.includes('Attachments ('), false, without);
      // The request leads; the segment sits between the briefing's foot and
      // the surface sentence (dispatch primacy reorder, 2026-10-19).
      assert.ok(
        withSegment.includes('Not Rava. Strava.. Conversation so far'),
        withSegment
      );
      assert.ok(
        withSegment.includes(
          'state only what is new or changed.\nAttachments (2): D:/x/a.png; D:/x/b.mp4. Open them from disk'
        ),
        withSegment
      );
    } finally {
      fx.cleanup();
    }
  });

  it('buildTargetInjectionTextWithBriefing threads device metadata into the target text (schema v19, 2026-09-30)', () => {
    const fx = makeFixture();
    try {
      seedFixtureA(fx.db);
      const base = {
        taskId: 'vi-cccccccccccc',
        requestText: 'Not Rava. Strava.',
        reason: 'operator reroute',
        repoRoot: '<repo>',
        conversationId: CONVO,
      };
      const SEGMENT =
        "Asked from the operator's device: iOS, the browser (not an installed app), timezone Europe/Paris, locale fr-FR. ";
      const withDevice = buildTargetInjectionTextWithBriefing(fx.db, TENANT, {
        ...base,
        device: {
          device_os: 'iOS',
          device_install: 'browser',
          device_timezone: 'Europe/Paris',
          device_locale: 'fr-FR',
        },
      });
      // Threading proof: the segment rides baseInput → finalInput exactly once.
      assert.equal(withDevice.split(SEGMENT).length - 1, 1, withDevice);
      // And sits before the pinned surface sentence.
      const surfaceLine =
        "This task arrives from the voice-inbox app — our own PWA (long-press menus, custom sheets, inline widgets); design UI answers for that surface, not Telegram's Bot-API constraints.";
      assert.ok(withDevice.indexOf(SEGMENT) < withDevice.indexOf(surfaceLine), withDevice);
      // Absent device keeps the text free of the segment (superset invariant).
      const without = buildTargetInjectionTextWithBriefing(fx.db, TENANT, base);
      assert.equal(without.includes('Asked from the operator'), false, without);
    } finally {
      fx.cleanup();
    }
  });

  it('progressive degradation: drops lowest-survival-priority fields first when budget is tight', () => {
    const fx = makeFixture();
    try {
      seedFixtureA(fx.db);
      // Fixture A has (survival priority): Title 0, Next 1, Where it stands(recap) 2.
      const full = buildConversationBriefing(fx.db, TENANT, {
        conversationId: CONVO,
        excludeTaskId: 'vi-cccccccccccc',
        ledgerPath: LEDGER_PATH,
        maxChars: 1200,
      });

      // Drop Title (priority 0) first — budget just 1 char below full forces
      // the lowest-priority field to fall, regardless of its line length.
      const budgetDropTitle = full.length - 1;
      const degraded1 = buildConversationBriefing(fx.db, TENANT, {
        conversationId: CONVO,
        excludeTaskId: 'vi-cccccccccccc',
        ledgerPath: LEDGER_PATH,
        maxChars: budgetDropTitle,
      });
      assert.ok(degraded1.length <= budgetDropTitle, degraded1);
      assert.ok(!degraded1.includes('Title:'), degraded1);
      assert.ok(degraded1.includes('Where it stands:'), degraded1);
      assert.ok(degraded1.includes('Next:'), degraded1);
      assert.ok(degraded1.includes('Conversation so far'), degraded1);

      // Drop Next (priority 1) next — budget 1 below degraded1 still can't fit
      // Title, so the next-lowest-priority field (Next) falls.
      const budgetDropNext = degraded1.length - 1;
      const degraded2 = buildConversationBriefing(fx.db, TENANT, {
        conversationId: CONVO,
        excludeTaskId: 'vi-cccccccccccc',
        ledgerPath: LEDGER_PATH,
        maxChars: budgetDropNext,
      });
      assert.ok(degraded2.length <= budgetDropNext, degraded2);
      assert.ok(!degraded2.includes('Title:'), degraded2);
      assert.ok(!degraded2.includes('Next:'), degraded2);
      assert.ok(degraded2.includes('Where it stands:'), degraded2);
      assert.ok(degraded2.includes('Conversation so far'), degraded2);

      // Drop Where it stands (priority 2) — floor only.
      const budgetFloor = degraded2.length - 1;
      const degradedFloor = buildConversationBriefing(fx.db, TENANT, {
        conversationId: CONVO,
        excludeTaskId: 'vi-cccccccccccc',
        ledgerPath: LEDGER_PATH,
        maxChars: budgetFloor,
      });
      assert.ok(degradedFloor.length <= budgetFloor, degradedFloor);
      assert.ok(!degradedFloor.includes('Title:'), degradedFloor);
      assert.ok(!degradedFloor.includes('Next:'), degradedFloor);
      assert.ok(!degradedFloor.includes('Where it stands:'), degradedFloor);
      assert.ok(degradedFloor.includes('Conversation so far'), degradedFloor);
      assert.ok(degradedFloor.includes('Full turn-by-turn record'), degradedFloor);

      // Budget below the minimal floor (head + lookup + short foot) returns ''.
      const belowFloor = buildConversationBriefing(fx.db, TENANT, {
        conversationId: CONVO,
        excludeTaskId: 'vi-cccccccccccc',
        ledgerPath: LEDGER_PATH,
        maxChars: conversationBriefingFloor(CONVO, LEDGER_PATH) - 1,
      });
      assert.equal(belowFloor, '');
    } finally {
      fx.cleanup();
    }
  });

  it('fixture I (cancelled predecessor): renders the cancelled-turn line after optional fields and before the lookup line', () => {
    const fx = makeFixture();
    try {
      seedTask(fx.db, {
        taskId: 'vi-aaaaaaaaaaaa',
        conversationId: 'vi-cancelled-test',
        requestText: "Write a Strava caption for today's workout",
        resultSummary: null,
        state: 'done',
        createdAt: '2026-09-09T10:00:00.000Z',
      });
      seedTask(fx.db, {
        taskId: 'vi-bbbbbbbbbbbb',
        conversationId: 'vi-cancelled-test',
        requestText: 'Make it shorter',
        resultSummary: null,
        state: 'cancelled',
        createdAt: '2026-09-09T11:00:00.000Z',
      });
      seedTask(fx.db, {
        taskId: 'vi-cccccccccccc',
        conversationId: 'vi-cancelled-test',
        requestText: 'Not Rava. Strava.',
        resultSummary: null,
        state: 'routed',
        createdAt: '2026-09-10T09:00:00.000Z',
      });
      const result = buildConversationBriefing(fx.db, TENANT, {
        conversationId: 'vi-cancelled-test',
        excludeTaskId: 'vi-cccccccccccc',
        ledgerPath: LEDGER_PATH,
        maxChars: 1200,
      });
      assert.ok(
        result.includes('Last turn (cancelled before it ran): Make it shorter\n'),
        result
      );
      // The cancelled line sits after the optional fields and before the lookup line.
      const cancelledIdx = result.indexOf('Last turn (cancelled before it ran):');
      const lookupIdx = result.indexOf('Full turn-by-turn record:');
      assert.ok(cancelledIdx > 0 && lookupIdx > 0, result);
      assert.ok(cancelledIdx < lookupIdx, 'cancelled line must precede the lookup line');
    } finally {
      fx.cleanup();
    }
  });

  it('fixture J (done predecessor): renders NO cancelled-turn line', () => {
    const fx = makeFixture();
    try {
      seedTask(fx.db, {
        taskId: 'vi-aaaaaaaaaaaa',
        conversationId: 'vi-done-test',
        requestText: 'Write a Strava caption',
        resultSummary: null,
        state: 'done',
        createdAt: '2026-09-09T10:00:00.000Z',
      });
      seedTask(fx.db, {
        taskId: 'vi-bbbbbbbbbbbb',
        conversationId: 'vi-done-test',
        requestText: 'Make it shorter',
        resultSummary: null,
        state: 'done',
        createdAt: '2026-09-09T11:00:00.000Z',
      });
      seedTask(fx.db, {
        taskId: 'vi-cccccccccccc',
        conversationId: 'vi-done-test',
        requestText: 'Not Rava. Strava.',
        resultSummary: null,
        state: 'routed',
        createdAt: '2026-09-10T09:00:00.000Z',
      });
      const result = buildConversationBriefing(fx.db, TENANT, {
        conversationId: 'vi-done-test',
        excludeTaskId: 'vi-cccccccccccc',
        ledgerPath: LEDGER_PATH,
        maxChars: 1200,
      });
      assert.equal(result.includes('Last turn (cancelled before it ran):'), false, result);
    } finally {
      fx.cleanup();
    }
  });

  it('fixture K (cancelled predecessor, long request clamped): the cancelled request text is clamped at CONVERSATION_BRIEFING_FIELD_MAX with the trim marker', () => {
    const fx = makeFixture();
    try {
      seedTask(fx.db, {
        taskId: 'vi-aaaaaaaaaaaa',
        conversationId: 'vi-clamp-test',
        requestText: 'Write a Strava caption',
        resultSummary: null,
        state: 'done',
        createdAt: '2026-09-09T10:00:00.000Z',
      });
      seedTask(fx.db, {
        taskId: 'vi-bbbbbbbbbbbb',
        conversationId: 'vi-clamp-test',
        requestText: 'B'.repeat(500),
        resultSummary: null,
        state: 'cancelled',
        createdAt: '2026-09-09T11:00:00.000Z',
      });
      seedTask(fx.db, {
        taskId: 'vi-cccccccccccc',
        conversationId: 'vi-clamp-test',
        requestText: 'Not Rava. Strava.',
        resultSummary: null,
        state: 'routed',
        createdAt: '2026-09-10T09:00:00.000Z',
      });
      const result = buildConversationBriefing(fx.db, TENANT, {
        conversationId: 'vi-clamp-test',
        excludeTaskId: 'vi-cccccccccccc',
        ledgerPath: LEDGER_PATH,
        maxChars: 1200,
      });
      assert.ok(result.includes('Last turn (cancelled before it ran):'), result);
      assert.ok(result.includes(BRIEFING_TRIM_MARKER), result);
      const fieldText = result
        .split('Last turn (cancelled before it ran):')[1]
        .split('\n')[0]
        .slice(1); // strip leading space after colon
      assert.equal(
        fieldText.length,
        CONVERSATION_BRIEFING_FIELD_MAX + BRIEFING_TRIM_MARKER.length,
        `expected clamped field of ${CONVERSATION_BRIEFING_FIELD_MAX} + trim marker, got ${fieldText.length}: ${fieldText.slice(0, 20)}...`
      );
    } finally {
      fx.cleanup();
    }
  });

  it('fixture L (cancelled line is the last survivor under progressive degradation)', () => {
    const fx = makeFixture();
    try {
      seedTask(fx.db, {
        taskId: 'vi-aaaaaaaaaaaa',
        conversationId: 'vi-last-survivor',
        requestText: 'Write a caption',
        resultSummary: null,
        state: 'done',
        createdAt: '2026-09-09T10:00:00.000Z',
      });
      seedTask(fx.db, {
        taskId: 'vi-bbbbbbbbbbbb',
        conversationId: 'vi-last-survivor',
        requestText: 'Make it shorter',
        resultSummary: null,
        state: 'cancelled',
        createdAt: '2026-09-09T11:00:00.000Z',
      });
      setConversationMeta(
        fx.db,
        TENANT,
        'vi-last-survivor',
        { next_action: 'Pick one' },
        new Date().toISOString()
      );
      seedTask(fx.db, {
        taskId: 'vi-cccccccccccc',
        conversationId: 'vi-last-survivor',
        requestText: 'follow-up',
        resultSummary: null,
        state: 'routed',
        createdAt: '2026-09-10T09:00:00.000Z',
      });
      // Full briefing has title(none), recap(none), next(37), cancelled(~54), head, lookup, foot.
      const full = buildConversationBriefing(fx.db, TENANT, {
        conversationId: 'vi-last-survivor',
        excludeTaskId: 'vi-cccccccccccc',
        ledgerPath: LEDGER_PATH,
        maxChars: 1200,
      });
      // Drop Next (priority 1) first, then the cancelled line (priority 3) survives alone.
      const budgetNoNext = full.length - 1;
      const degraded1 = buildConversationBriefing(fx.db, TENANT, {
        conversationId: 'vi-last-survivor',
        excludeTaskId: 'vi-cccccccccccc',
        ledgerPath: LEDGER_PATH,
        maxChars: budgetNoNext,
      });
      assert.ok(!degraded1.includes('Next:'), degraded1);
      assert.ok(degraded1.includes('Last turn (cancelled before it ran):'), degraded1);
    } finally {
      fx.cleanup();
    }
  });

  it('gate test: typed-feedback budget squeeze does not drop briefing to empty (known-bad vi-e532f7e05c7b)', () => {
    const fx = makeFixture();
    try {
      seedTask(fx.db, {
        taskId: 'vi-91566a2946cf',
        conversationId: 'vi-91566a2946cf',
        requestText: 'Prior message in thread',
        resultSummary: null,
        state: 'done',
        createdAt: '2026-09-25T10:00:00.000Z',
      });
      setConversationMeta(
        fx.db,
        TENANT,
        'vi-91566a2946cf',
        {
          title: 'Cross-channel mirroring: confirmed not built yet',
          recap: 'Confirmed: cross-channel mirroring into voice-inbox conversations is still an unbuilt, open backlog item — the bug-fix task does not appear here.',
        },
        new Date().toISOString()
      );
      // Real budget from vi-e532f7e05c7b (391 chars)
      const result = buildConversationBriefing(fx.db, TENANT, {
        conversationId: 'vi-91566a2946cf',
        excludeTaskId: 'vi-e532f7e05c7b',
        ledgerPath: 'C:/Users/user/.pa/voice-inbox/ledger.sqlite',
        maxChars: 391,
      });
      assert.notEqual(result, '', 'briefing was silently dropped under tight budget');
      assert.ok(result.includes('Conversation so far (vi-91566a2946cf)'), result);
      assert.ok(result.includes('Full turn-by-turn record:'), result);
      assert.ok(result.length <= 391, `length ${result.length} > 391`);
    } finally {
      fx.cleanup();
    }
  });

  it('conversationBriefingFloor (WP-2 delta-2): the builder honours a budget at the floor and nothing below it', () => {
    const fx = makeFixture();
    try {
      seedFixtureA(fx.db);
      const floor = conversationBriefingFloor(CONVO, LEDGER_PATH);
      // The gap this delta closes: the floor sits ABOVE CONVERSATION_BRIEFING_MIN,
      // so the old `>= MIN` gate had a blind spot where the builder returned ''.
      assert.ok(floor > CONVERSATION_BRIEFING_MIN, `floor ${floor} vs MIN ${CONVERSATION_BRIEFING_MIN}`);
      const atFloor = buildConversationBriefing(fx.db, TENANT, {
        conversationId: CONVO,
        excludeTaskId: 'vi-cccccccccccc',
        ledgerPath: LEDGER_PATH,
        maxChars: floor,
      });
      assert.ok(atFloor.length > 0 && atFloor.length <= floor, `floor budget ${floor} rendered ${atFloor.length}`);
      const below = buildConversationBriefing(fx.db, TENANT, {
        conversationId: CONVO,
        excludeTaskId: 'vi-cccccccccccc',
        ledgerPath: LEDGER_PATH,
        maxChars: floor - 1,
      });
      assert.equal(below, '');
    } finally {
      fx.cleanup();
    }
  });

  it('WP-2 delta-2: an over-floor request is clamped so the briefing survives (unclamped budget between MIN and the floor previously dropped it)', () => {
    const fx = makeFixture();
    try {
      seedFixtureA(fx.db);
      const ledgerPath = ledgerPathOf(fx.db);
      const floor = conversationBriefingFloor(CONVO, ledgerPath);
      assert.ok(floor > CONVERSATION_BRIEFING_MIN, `floor ${floor} vs MIN ${CONVERSATION_BRIEFING_MIN}`);

      // Size the request so the UNCLAMPED budget lands strictly between
      // CONVERSATION_BRIEFING_MIN and the floor — the old gate's blind spot
      // (gate passed, builder returned '', briefing silently dropped).
      const probeBase = {
        taskId: 'vi-cccccccccccc',
        requestText: 'z'.repeat(100),
        reason: 'operator reroute',
        repoRoot: '<repo>',
        conversationBriefing: '',
      };
      const overhead = buildTargetInjectionText(probeBase).length - 100;
      const targetBudget = CONVERSATION_BRIEFING_MIN + 50;
      assert.ok(targetBudget < floor, `target budget ${targetBudget} must sit below the floor ${floor}`);
      const requestText = 'y'.repeat(ROUTE_TEXT_MAX - targetBudget - overhead);

      const base = {
        taskId: 'vi-cccccccccccc',
        requestText,
        reason: 'operator reroute',
        repoRoot: '<repo>',
        conversationId: CONVO,
      };
      const result = buildTargetInjectionTextWithBriefing(fx.db, TENANT, base);

      // The clamp restored the budget to at or above the floor, so the
      // briefing rides (before this fix the entry carried neither).
      assert.ok(result.includes('Conversation so far ('), result.slice(0, 400));
      assert.ok(result.includes('Full turn-by-turn record'), result.slice(0, 400));
      assert.ok(result.includes('End of the conversation record.'), result.slice(0, 400));
      // The over-floor request is pointed at, never silently truncated.
      assert.equal(result.includes(requestText), false, 'the full over-floor request still rides');
      assert.ok(result.includes('read it in full with'), result.slice(0, 400));
      assert.ok(result.includes('show --task vi-cccccccccccc'), result.slice(0, 400));
      // The clamped render never overflows the route ceiling.
      assert.ok(result.length <= ROUTE_TEXT_MAX, `length ${result.length} > ROUTE_TEXT_MAX`);

      // Control: a request whose briefing already fits is never truncated —
      // this is the arm that fails if the clamp ever over-triggers.
      const short = buildTargetInjectionTextWithBriefing(fx.db, TENANT, {
        ...base,
        requestText: 'a short follow-up',
      });
      assert.ok(short.includes('a short follow-up'), short.slice(0, 400));
      assert.equal(short.includes('read it in full with'), false, 'the clamp over-triggered on a fitting request');
    } finally {
      fx.cleanup();
    }
  });
});

describe('2026-11-04 route clamp incident — can-fail regression', () => {
  it('route clamp incident 2026-11-04: a 604-char voice ask rides into the injection text in full', async () => {
    const fx = makeFixture();
    try {
      // Seed a prior turn so there's a briefing floor
      seedTask(fx.db, {
        taskId: 'vi-aaaaaaaaaaaa',
        conversationId: CONVO,
        requestText: 'Prior message in thread',
        resultSummary: null,
        state: 'done',
        createdAt: '2026-09-25T10:00:00.000Z',
      });
      // Load the incident fixture
      const fixturePath = join(PKG_ROOT, 'tests', 'fixtures', 'route-clamp-incident-2026-11-04.json');
      const fixture = JSON.parse(readFileSync(fixturePath, 'utf8'));
      const text = fixture['vi-7a1b2c3d4e5f'];
      const base = {
        taskId: 'vi-7a1b2c3d4e5f',
        requestText: text,
        reason: 'continues the conversation it came from',
        repoRoot: '<repo>',
        conversationId: CONVO,
      };
      const result = buildTargetInjectionTextWithBriefing(fx.db, TENANT, base);
      // The full fixture text must appear verbatim in the result
      assert.ok(result.includes(text), `full 604-char fixture missing from result; got ${result.slice(0, 200)}...`);
      // Result length must be <= ROUTE_TEXT_MAX
      assert.ok(result.length <= ROUTE_TEXT_MAX, `length ${result.length} > ROUTE_TEXT_MAX ${ROUTE_TEXT_MAX}`);
    } finally {
      fx.cleanup();
    }
  });
});

/**
 * Hold-release briefing (AI-459 follow-up, 2026-10-17): a queued steer's text
 * is built with briefing="" (route_task.py's queued-steer composition) on the
 * premise "a steer lands in a worker that already holds the conversation".
 * When route-queue-drain.ts's deadline-release arm injects that text as a
 * FRESH turn instead, `briefingForReleasedSteer` supplies the same briefing
 * the route-built entries carry. HB-V* unit-drives the helper over the real
 * builder and a real temp ledger; the final case drives the REAL pa drain
 * hold → release over the real queue file and ledger — the exact consumer
 * seam, not a hand-built fixture.
 */
describe('briefingForReleasedSteer — the released-steer briefing producer', () => {
  const steerEntry = (over: Partial<ReleasedSteerEntry> = {}): ReleasedSteerEntry => ({
    task_id: 'vi-cccccccccccc',
    tenant_id: TENANT,
    text: 'Is this moving along?',
    steer_conversation: CONVO,
    ...over,
  });

  it('HB-V1: renders the real briefing for a conversation with prior turns, sized to leave the steer under STEER_MESSAGE_LIMIT', () => {
    const fx = makeFixture();
    try {
      seedFixtureA(fx.db);
      const entry = steerEntry();
      const result = briefingForReleasedSteer(fx.db, entry);
      assert.ok(result.includes(`Conversation so far (${CONVO})`), result);
      assert.ok(result.includes('Title: Strava caption'), result);
      assert.ok(result.includes('Full turn-by-turn record'), result);
      // The steer text (≤ STEER_ROUTE_TEXT_MAX = LIMIT - 200) + the longest
      // steer prefix (177) + this briefing stays under the steer limit.
      assert.ok(
        entry.text.length + result.length <= STEER_MESSAGE_LIMIT - 200,
        `text ${entry.text.length} + briefing ${result.length} overflows the steer budget`
      );
    } finally {
      fx.cleanup();
    }
  });

  it('HB-V2: no steer_conversation (or a blank one) renders \'\' — fail-open, never a wrong-conversation briefing', () => {
    const fx = makeFixture();
    try {
      seedFixtureA(fx.db);
      assert.equal(briefingForReleasedSteer(fx.db, steerEntry({ steer_conversation: undefined })), '');
      assert.equal(briefingForReleasedSteer(fx.db, steerEntry({ steer_conversation: '  ' })), '');
    } finally {
      fx.cleanup();
    }
  });

  it('HB-V3: a steer text at STEER_ROUTE_TEXT_MAX leaves no budget — \'\' (the ceiling holds)', () => {
    const fx = makeFixture();
    try {
      seedFixtureA(fx.db);
      const result = briefingForReleasedSteer(fx.db, steerEntry({ text: 'x'.repeat(3800) }));
      assert.equal(result, '');
    } finally {
      fx.cleanup();
    }
  });

  it('HB-V4: a conversation with no prior turns renders \'\' — nothing to brief', () => {
    const fx = makeFixture();
    try {
      seedTask(fx.db, {
        taskId: 'vi-cccccccccccc',
        conversationId: CONVO,
        requestText: 'the only task, and it is the steer itself',
        resultSummary: null,
        state: 'routed',
        createdAt: '2026-09-10T09:00:00.000Z',
      });
      assert.equal(briefingForReleasedSteer(fx.db, steerEntry()), '');
    } finally {
      fx.cleanup();
    }
  });

  it('HB-V5 (real consumer over real producer): the pa drain holds a past-deadline steer on a busy tick and releases it WITH the real briefing on the settled tick', async () => {
    const fx = makeFixture();
    try {
      seedFixtureA(fx.db);
      const { drainRouteQueue: drain } = await import('../../../../pa/dist/src/lib/route-queue-drain.js');
      const { steerPrefixFor } = await import('../../../../pa/dist/src/lib/voice-inbox-entries.js');
      const queuePath = join(fx.dir, 'route-queue-pwa.jsonl');
      const steerLine = JSON.stringify({
        q_id: 'rq-hbv5',
        ts: new Date(Date.now() - 11 * 60 * 1000).toISOString(),
        task_id: 'vi-cccccccccccc',
        tenant_id: TENANT,
        chat_id: 0,
        thread_id: 0,
        text: 'Is this moving along?',
        ref_id: 's-hbv500000000',
        kind: 'steer',
        steer_mode: 'interrupt',
        steer_conversation: CONVO,
      });
      writeFileSync(queuePath, steerLine + '\n', 'utf8');

      const injected: Array<{ text: string }> = [];
      // The engine's wiring shape: open the ledger per release, close in finally.
      const releasedSteerBriefingFn = (entry: ReleasedSteerEntry): string => {
        const db = openLedger(join(fx.dir, 'ledger.sqlite'));
        try {
          return briefingForReleasedSteer(db, entry);
        } finally {
          try { db.close(); } catch { /* already closed */ }
        }
      };
      const admissionFor = (busy: boolean) => (taskIds: string[]) =>
        new Map(taskIds.map((id) => [id, { conversationId: CONVO, busy }]));
      const opts = {
        queuePath,
        injectFn: (e: { text: string }) => { injected.push(e); },
        channelPolicy: { own: 'pwa' as const, resolve: () => 'pwa' as const },
        steerFn: async () => ({ settled: false }),
        isPastDeadline: () => true,
        lateSteerPrefixFor: (mode: string | undefined) => steerPrefixFor(mode === 'interrupt' ? 'interrupt' : 'queue'),
        admissionFn: admissionFor(true),
        releasedSteerBriefingFn,
        recordFn: () => {},
      };

      // Tick 1: the conversation's earlier work is running → held.
      assert.equal(await drain(opts), 0, 'tick 1: held while the conversation is busy');
      assert.equal(readFileSync(queuePath, 'utf8'), steerLine + '\n', 'tick 1: the line survives for the release tick');

      // Tick 2: the earlier work settled → released as a fresh turn WITH context.
      const opts2 = { ...opts, admissionFn: admissionFor(false) };
      assert.equal(await drain(opts2), 1, 'tick 2: released once the work settles');
      const text = injected[0].text;
      assert.ok(text.startsWith(`Conversation so far (${CONVO})`), text.slice(0, 200));
      assert.ok(text.includes('Title: Strava caption'), text.slice(0, 200));
      assert.ok(text.includes('Full turn-by-turn record'), text.slice(0, 200));
      assert.ok(text.endsWith('Is this moving along?'), text.slice(-200));
      assert.ok(text.length <= STEER_MESSAGE_LIMIT, `length ${text.length} over the steer limit`);
    } finally {
      fx.cleanup();
    }
  });
});
