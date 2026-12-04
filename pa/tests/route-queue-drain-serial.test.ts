import { describe, it, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm, readFile, writeFile } from 'fs/promises';
import { existsSync, mkdirSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import lockfile from 'proper-lockfile';
import Database from 'better-sqlite3';
import {
  drainRouteQueue,
  ROUTE_QUEUE_FILENAME,
  _resetHeldLogForTest,
  type RouteQueueEntry,
} from '../src/lib/route-queue-drain.js';
import { voiceInboxConversationAdmission } from '../src/lib/voice-inbox-ledger.js';
import { oneTurnContract, composeVoiceBatch } from '../src/lib/steer-compose.js';

/**
 * WP-B15 (phase-B spec §4.15): the serial-mode hunks of the route-queue
 * drain — one running dispatch per conversation (K5 serial conversation
 * admission), a NO-TIMER hold on a busy conversation, a batch release of an
 * idle conversation's queued follow-ups, a busy steer that never ages out,
 * and the outcome/landing records handed off after the lock is released.
 *
 * No clock seam: operator decision Q4 removed the hold cap, so nothing in
 * the drain reads an entry's age. `ts` is written six hours old only to
 * prove the age is irrelevant.
 */

const CONV = 'vi-000000000001';
const ROOT = 'vi-000000000001';
const F1 = 'vi-000000000002';
const F2 = 'vi-000000000003';
const STEER = 'vi-000000000004';
const REDIRECTED = 'vi-00000000000a';
const OLD_TS = new Date(Date.now() - 6 * 60 * 60 * 1000).toISOString();

/** A plain follow-up (NOT an inbox entry): the serial pass only batches
 *  these — the routing turns keep today's per-entry injection. */
function followUpText(taskId: string): string {
  return `[Voice task ${taskId} routed from inbox — reason: x] more`;
}

let dir: string;
let savedPaHome: string | undefined;

function line(over: Partial<RouteQueueEntry> = {}): string {
  return JSON.stringify({
    q_id: 'q-1',
    ts: new Date().toISOString(),
    task_id: F1,
    tenant_id: 't',
    chat_id: -1001234567890,
    thread_id: 5001,
    text: followUpText(F1),
    ref_id: 's-000000000001',
    ...over,
  });
}

async function queuePath(name: string, lines: string[]): Promise<string> {
  const p = join(dir, name);
  await writeFile(p, lines.map((l) => l + '\n').join(''), 'utf8');
  return p;
}

function queueText(p: string): Promise<string> {
  return readFile(p, 'utf8');
}

beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), 'pa-route-queue-serial-'));
  savedPaHome = process.env.PA_HOME;
  process.env.PA_HOME = dir;
  _resetHeldLogForTest();
});

afterEach(async () => {
  if (savedPaHome === undefined) delete process.env.PA_HOME;
  else process.env.PA_HOME = savedPaHome;
  await rm(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
});

type AdmissionTable = (taskIds: string[]) => Map<string, { conversationId: string; busy: boolean }>;
type RecordOp = Record<string, unknown>;

/** The default fixture is a BUSY conversation — that is the hold path. */
const busyConv: AdmissionTable = (ids) => new Map(ids.map((id) => [id, { conversationId: CONV, busy: true }]));
const idleConv: AdmissionTable = (ids) => new Map(ids.map((id) => [id, { conversationId: CONV, busy: false }]));

interface HarnessOver {
  own?: 'telegram' | 'pwa';
  admission?: AdmissionTable;
  states?: Map<string, { state: string }>;
  inject?: (entry: RouteQueueEntry) => void | Promise<void>;
  steer?: (entry: RouteQueueEntry) => Promise<{ settled: boolean; outcome?: string; redirected?: string[] }>;
  conversationTaskIds?: (conversationId: string) => string[];
  isPastDeadline?: (ts: string | undefined) => boolean;
  lateSteerPrefix?: string;
  /** Hold-release briefing (AI-459 follow-up, 2026-10-17): the seam the drain
   *  consults when a held steer is RELEASED as a fresh turn. Declared via an
   *  index-signature-free optional here — the file compiles (and the briefing
   *  cases FAIL) against the pre-fix build too, the AI-384 can-fail shape. */
  releasedBriefing?: (entry: RouteQueueEntry) => string;
}

/** Own-channel policy, a `routed` state row for every id, and the phase-B
 *  seams as spies. `injected` and `records` are what the cases assert on. */
function harness(over: HarnessOver = {}) {
  const injected: RouteQueueEntry[] = [];
  const records: RecordOp[][] = [];
  const own = over.own ?? 'telegram';
  const opts = (queuePath: string) => ({
    queuePath,
    injectFn: (e: RouteQueueEntry) => {
      injected.push(e);
      return over.inject?.(e);
    },
    channelPolicy: { own, resolve: () => own },
    admissionFn: over.admission ?? busyConv,
    taskStatesFn: (ids: string[]) =>
      new Map(ids.map((id) => [id, over.states?.get(id) ?? { state: 'routed' }])),
    ...(over.steer ? { steerFn: over.steer } : {}),
    ...(over.conversationTaskIds ? { conversationTaskIdsFn: over.conversationTaskIds } : {}),
    ...(over.isPastDeadline ? { isPastDeadline: over.isPastDeadline } : {}),
    ...(over.lateSteerPrefix ? { lateSteerPrefixFor: () => over.lateSteerPrefix as string } : {}),
    ...(over.releasedBriefing ? { releasedSteerBriefingFn: over.releasedBriefing } : {}),
    recordFn: (ops: RecordOp[]) => { records.push(ops); },
  });
  return { injected, records, opts, allOps: () => records.flat() };
}

/** Capture what the drain logs at warn level for the duration of a tick. */
async function withCapturedWarns<T>(fn: () => Promise<T>): Promise<{ result: T; warns: string[] }> {
  const warns: string[] = [];
  const origError = console.error;
  console.error = (...a: unknown[]) => { warns.push(a.map(String).join(' ')); };
  try {
    const result = await fn();
    return { result, warns };
  } finally {
    console.error = origError;
  }
}

describe('WP-B15 serial mode: the admission hold has no timer', () => {
  it('SR1: a follow-up of a busy conversation is held across ticks, never injected, and records `queued` exactly once', async () => {
    const l = line({ q_id: 'q-f1', task_id: F1 });
    const p = await queuePath(ROUTE_QUEUE_FILENAME, [l]);
    const h = harness();

    assert.equal(await drainRouteQueue(h.opts(p)), 0);
    assert.equal(await drainRouteQueue(h.opts(p)), 0);

    assert.deepEqual(h.injected.map((e) => e.task_id), []);
    // Still in the file byte-identical — a hold, not a consume.
    assert.equal(await queueText(p), l + '\n');
    // Exactly one `queued` outcome over the two ticks (the held-set dedup).
    assert.deepEqual(h.allOps(), [{ op: 'outcome', taskId: F1, outcome: 'queued' }]);
  });

  it('SR5: a six-hour-old follow-up of a busy conversation is STILL held after three ticks, with no land op and no expiry warn', async () => {
    const l = line({ q_id: 'q-old', task_id: F1, ts: OLD_TS });
    const p = await queuePath(ROUTE_QUEUE_FILENAME, [l]);
    const h = harness();

    const { warns } = await withCapturedWarns(async () => {
      for (let i = 0; i < 3; i++) assert.equal(await drainRouteQueue(h.opts(p)), 0);
    });

    assert.deepEqual(h.injected.map((e) => e.task_id), []);
    assert.equal(await queueText(p), l + '\n');
    const ops = h.allOps();
    assert.deepEqual(ops.filter((o) => o.outcome === 'queued'), [{ op: 'outcome', taskId: F1, outcome: 'queued' }]);
    assert.deepEqual(ops.filter((o) => o.op === 'land'), []);
    // T17 is retired by operator decision Q4 — the drain must never write it.
    assert.equal(warns.filter((w) => w.includes('serial hold expired')).length, 0);
  });

  it('SR5b: once the earlier dispatch settles the held follow-up is released and records a landing', async () => {
    const l = line({ q_id: 'q-settle', task_id: F1 });
    const p = await queuePath(ROUTE_QUEUE_FILENAME, [l]);
    let busy = true;
    const h = harness({
      admission: (ids) => new Map(ids.map((id) => [id, { conversationId: CONV, busy }])),
    });

    assert.equal(await drainRouteQueue(h.opts(p)), 0);
    busy = false;
    assert.equal(await drainRouteQueue(h.opts(p)), 1);

    assert.deepEqual(h.injected.map((e) => e.task_id), [F1]);
    assert.equal(await queueText(p), '');
    assert.ok(h.allOps().some((o) => o.op === 'land' && (o.taskIds as string[]).includes(F1)));
  });

  it('SR5c: the operator-cancelled follow-up is consumed by the terminal drop, never injected, and records no landing', async () => {
    const l = line({ q_id: 'q-cancel', task_id: F1 });
    const p = await queuePath(ROUTE_QUEUE_FILENAME, [l]);
    const states = new Map<string, { state: string }>();
    const h = harness({ states });

    assert.equal(await drainRouteQueue(h.opts(p)), 0);
    // "Start now instead" cancelled the waiting task, so its line is terminal.
    states.set(F1, { state: 'cancelled' });
    assert.equal(await drainRouteQueue(h.opts(p)), 0);

    assert.deepEqual(h.injected.map((e) => e.task_id), []);
    assert.equal(await queueText(p), '');
    assert.deepEqual(h.allOps().filter((o) => o.op === 'land'), []);
  });
});

describe('WP-B15 serial mode: batch release of an idle conversation', () => {
  it('SR2: two idle follow-ups inject as ONE batched dispatch with the T1 header, and record one landing for both', async () => {
    const t1 = followUpText(F1);
    const t2 = followUpText(F2);
    const l1 = line({ q_id: 'q-f1', task_id: F1, text: t1 });
    const l2 = line({ q_id: 'q-f2', task_id: F2, text: t2 });
    const p = await queuePath(ROUTE_QUEUE_FILENAME, [l1, l2]);
    const h = harness({ admission: idleConv });

    assert.equal(await drainRouteQueue(h.opts(p)), 1);

    assert.equal(h.injected.length, 1);
    assert.equal(
      h.injected[0].text,
      `[Batched: 2 messages, in the order they were sent]\n\n${t1}\n\n${t2}\n\n${oneTurnContract([F1, F2])}`,
    );
    assert.equal(await queueText(p), '');
    // AI-475: the landing carries this pass's claim stamp — minted in-process,
    // so the op fields are pinned exactly and the stamp by ISO shape.
    const ops = h.allOps();
    // WP-B6: the batched release also records the turn marker (head q_id).
    assert.equal(ops.length, 2, `land + turn, got ${JSON.stringify(ops)}`);
    assert.deepEqual(ops.map((o) => o.op), ['land', 'turn']);
    assert.deepEqual(ops[1], { op: 'turn', taskIds: [F1, F2], turnId: 'rq:q-f1' });
    assert.ok(h.injected[0].text.endsWith(oneTurnContract([F1, F2])));
    assert.equal(ops[0].op, 'land');
    assert.deepEqual(ops[0].taskIds, [F1, F2]);
    assert.equal(typeof (ops[0] as { claimedAt?: unknown }).claimedAt, 'string',
      `claimedAt missing: ${JSON.stringify(ops)}`);
    assert.match((ops[0] as { claimedAt: string }).claimedAt, /^\d{4}-\d{2}-\d{2}T[\d:.]+Z$/);
  });

  it('SR4: an INBOX entry of a busy conversation is injected, never held — inbox entries are the routing turns', async () => {
    const l = line({
      q_id: 'q-inbox',
      task_id: F1,
      text: `[Voice inbox task ${F1}] go look this up`,
    });
    const p = await queuePath(ROUTE_QUEUE_FILENAME, [l]);
    const h = harness();

    assert.equal(await drainRouteQueue(h.opts(p)), 1);
    assert.deepEqual(h.injected.map((e) => e.q_id), ['q-inbox']);
    assert.equal(await queueText(p), '');
  });

  it('SR11: a lone ROOT entry (task id = conversation id) injects and records nothing', async () => {
    const l = line({ q_id: 'q-root', task_id: ROOT });
    const p = await queuePath(ROUTE_QUEUE_FILENAME, [l]);
    const h = harness({ admission: idleConv });

    assert.equal(await drainRouteQueue(h.opts(p)), 1);
    assert.deepEqual(h.injected.map((e) => e.task_id), [ROOT]);
    assert.deepEqual(h.records, []);
  });
});

describe('WP-B15 serial mode: the busy steer hold', () => {
  const steerLine = (over: Partial<RouteQueueEntry> = {}) =>
    line({
      q_id: 'q-steer',
      task_id: STEER,
      kind: 'steer',
      steer_mode: 'interrupt',
      steer_conversation: CONV,
      ts: OLD_TS,
      text: 'no, do it the other way',
      ...over,
    });

  const unmetSteer = { steer: async () => ({ settled: false }), isPastDeadline: () => true, lateSteerPrefix: '[steer] ' };

  it('SR6: a past-deadline steer of a busy conversation is held, records `queued-instead`, and never injects', async () => {
    const l = steerLine();
    const p = await queuePath(ROUTE_QUEUE_FILENAME, [l]);
    const h = harness(unmetSteer);

    assert.equal(await drainRouteQueue(h.opts(p)), 0);
    assert.deepEqual(h.injected.map((e) => e.task_id), []);
    assert.equal(await queueText(p), l + '\n');
    const ops = h.allOps();
    assert.deepEqual(ops.filter((o) => o.outcome === 'queued-instead'), [
      { op: 'outcome', taskId: STEER, outcome: 'queued-instead' },
    ]);
    assert.deepEqual(ops.filter((o) => o.op === 'land'), []);
  });

  it('SR7: a settled interrupt records the mapped outcome plus its redirected ids; pwa `queued-into-topic` maps to `started`', async () => {
    const l1 = steerLine({ q_id: 'q-s1' });
    const p1 = await queuePath(ROUTE_QUEUE_FILENAME, [l1]);
    const h1 = harness({
      steer: async () => ({ settled: true, outcome: 'interrupted-thread', redirected: [REDIRECTED] }),
    });
    await drainRouteQueue(h1.opts(p1));
    assert.deepEqual(h1.allOps(), [
      { op: 'outcome', taskId: STEER, outcome: 'redirected', redirected: [REDIRECTED] },
    ]);

    const l2 = steerLine({ q_id: 'q-s2', chat_id: 0 });
    const p2 = await queuePath(ROUTE_QUEUE_FILENAME, [l2]);
    const h2 = harness({
      own: 'pwa',
      steer: async () => ({ settled: true, outcome: 'queued-into-topic' }),
    });
    await drainRouteQueue(h2.opts(p2));
    assert.deepEqual(h2.allOps(), [{ op: 'outcome', taskId: STEER, outcome: 'started' }]);
  });

  it("SR8: a settled `answer` steer records nothing — an answer is not an outcome", async () => {
    const l = steerLine({ q_id: 'q-answer', steer_mode: 'answer', steer_conversation: undefined });
    const p = await queuePath(ROUTE_QUEUE_FILENAME, [l]);
    const h = harness({ steer: async () => ({ settled: true, outcome: 'woke-terminal-thread' }) });

    assert.equal(await drainRouteQueue(h.opts(p)), 0);
    assert.equal(await queueText(p), '');
    assert.deepEqual(h.records, []);
  });

  it("SR12: a steer folded into a not-yet-started sibling records `queued` for the steer's task", async () => {
    const sibling = line({ q_id: 'q-sib', task_id: F1 });
    const steer = steerLine({ q_id: 'q-steer' });
    const p = await queuePath(ROUTE_QUEUE_FILENAME, [sibling, steer]);
    const h = harness({
      steer: async () => ({ settled: false }),
      conversationTaskIds: () => [F1],
      admission: idleConv,
    });

    await drainRouteQueue(h.opts(p));
    assert.ok(
      h.allOps().some((o) => o.op === 'outcome' && o.taskId === STEER && o.outcome === 'queued'),
      `expected a queued outcome for the steer, got ${JSON.stringify(h.allOps())}`,
    );
  });
});

describe('WP-B15 record hand-off', () => {
  it('SR9: recordFn runs AFTER the queue lock is released', async () => {
    const l = line({ q_id: 'q-lock', task_id: F1 });
    const p = await queuePath(ROUTE_QUEUE_FILENAME, [l]);
    const h = harness({ admission: idleConv });
    let lockSeen: Promise<boolean> | null = null;
    // proper-lockfile's lock directory for `queuePath` is `${queuePath}.lock`.
    // The SYNCHRONOUS read is the load-bearing assertion: `lockfile.check` is
    // awaited after the tick returns, by which time the lock is gone under
    // EITHER ordering, so it cannot tell "released first" from "released last"
    // (verifier proof: moving the hand-off above `release()` keeps a
    // check()-only SR9 green).
    let lockDirSeen: boolean | null = null;
    const opts = {
      ...h.opts(p),
      recordFn: (ops: RecordOp[]) => {
        h.records.push(ops);
        lockDirSeen = existsSync(`${p}.lock`);
        lockSeen = lockfile.check(p);
      },
    };

    await drainRouteQueue(opts);
    assert.ok(h.allOps().some((o) => o.op === 'land'), 'the tick must record its landing');
    assert.ok(lockDirSeen !== null, 'recordFn must have been called');
    assert.equal(lockDirSeen, false, 'recordFn must run with the queue lock already released');
    assert.equal(await lockSeen, false, 'proper-lockfile.check must also report the lock gone');
  });

  it('SR10: an injectFn throw rejects the tick, leaves every line, and records NOTHING', async () => {
    const l1 = line({ q_id: 'q-f1', task_id: F1 });
    const l2 = line({ q_id: 'q-f2', task_id: F2 });
    const p = await queuePath(ROUTE_QUEUE_FILENAME, [l1, l2]);
    const h = harness({
      admission: idleConv,
      inject: () => { throw new Error('inject boom'); },
    });

    await assert.rejects(drainRouteQueue(h.opts(p)), /inject boom/);
    // BOTH lines survive — including the batch head that never injected.
    assert.equal(await queueText(p), l1 + '\n' + l2 + '\n');
    assert.deepEqual(h.records, [], 'no landing may be recorded for a dispatch that never started');
  });

  it("SR13: an admissionFn throw degrades to today's parallel path — injected, warned, and NO hold recorded", async () => {
    const l = line({ q_id: 'q-failopen', task_id: F1 });
    const p = await queuePath(ROUTE_QUEUE_FILENAME, [l]);
    const h = harness({
      admission: () => { throw new Error('ledger unavailable'); },
    });

    const { result, warns } = await withCapturedWarns(() => drainRouteQueue(h.opts(p)));

    assert.equal(result, 1);
    assert.equal(await queueText(p), '');
    assert.ok(
      warns.some((w) => w.includes('conversation admission lookup failed')),
      `expected the R9 fail-open warn, got ${JSON.stringify(warns)}`,
    );
    assert.deepEqual(h.records, [], 'a degraded tick must claim no hold and no landing');
  });
});

/**
 * AI-466 (2026-10-16): the hold's busy check vs the REAL admission producer.
 * These drive `drainRouteQueue` wired to the real `voiceInboxConversationAdmission`
 * over a real sqlite ledger under this test's PA_HOME — never a hand-built
 * admission table — because the defect lived exactly in that seam: the drain's
 * hold logic trusted a busy verdict that counted a 15-day-dead routed row.
 */
describe('AI-466 hold staleness: real drain over the real admission read', () => {
  const BLOCKER = 'vi-0000000000b1';
  const CONV_ID = 'vi-0000000000c1';
  const daysAgoIso = (n: number): string => new Date(Date.now() - n * 24 * 60 * 60 * 1000).toISOString();

  /** Minimal real ledger under PA_HOME: ONLY the columns the admission reader
   *  SELECTs, per the admission fixture's precedent. updated_at defaults to
   *  NOW — tests name an age only when the age is the case. */
  async function buildLedger(rows: Array<{ task_id: string; conversation_id: string; state: string; updated_at?: string }>): Promise<void> {
    mkdirSync(join(dir, 'voice-inbox'), { recursive: true });
    const db = new Database(join(dir, 'voice-inbox', 'ledger.sqlite'));
    try {
      db.exec(`CREATE TABLE tasks (
        task_id TEXT PRIMARY KEY,
        tenant_id TEXT NOT NULL,
        conversation_id TEXT NOT NULL DEFAULT '',
        state TEXT NOT NULL,
        request_text TEXT NOT NULL,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
      )`);
      const ins = db.prepare(
        `INSERT INTO tasks (task_id, tenant_id, conversation_id, state, request_text, created_at, updated_at)
         VALUES (?, 't', ?, ?, ?, ?, ?)`
      );
      const now = new Date().toISOString();
      for (const r of rows) ins.run(r.task_id, r.conversation_id, r.state, `do ${r.task_id}`, now, r.updated_at ?? now);
    } finally {
      db.close();
    }
  }

  /** Transition the blocker the way the real cancel path leaves the row:
   *  state flips terminal AND updated_at stamps the transition. */
  async function cancelTask(taskId: string): Promise<void> {
    const db = new Database(join(dir, 'voice-inbox', 'ledger.sqlite'));
    try {
      db.prepare(`UPDATE tasks SET state = 'cancelled', updated_at = ? WHERE task_id = ?`)
        .run(new Date().toISOString(), taskId);
    } finally {
      db.close();
    }
  }

  /** Real admission wiring: the drain options, minus the fake admissionFn.
   *  The cancelFn stands in for the real adapter's FULL cancel act — kill the
   *  worker AND leave the ledger row terminal (the PWA API cancel path does
   *  exactly that transition; the live AI-466 rows ended `cancelled`) — so the
   *  drain's re-read after the verb sees the settled conversation. */
  function realHarness(queueP: string) {
    const injected: RouteQueueEntry[] = [];
    const cancels: string[] = [];
    const opts = {
      queuePath: queueP,
      injectFn: (e: RouteQueueEntry) => { injected.push(e); },
      channelPolicy: { own: 'telegram' as const, resolve: () => 'telegram' as const },
      admissionFn: (taskIds: string[]) => voiceInboxConversationAdmission(taskIds),
      cancelFn: (e: RouteQueueEntry) => {
        cancels.push(String(e.task_id));
        return cancelTask(String(e.task_id));
      },
      recordFn: () => {},
    };
    return { injected, cancels, opts };
  }

  it('HS1: a fresh follow-up behind a 15-day-dead routed row is RELEASED, never held', async () => {
    await buildLedger([
      { task_id: BLOCKER, conversation_id: CONV_ID, state: 'routed', updated_at: daysAgoIso(15) },
      { task_id: F1, conversation_id: CONV_ID, state: 'received' },
    ]);
    const p = await queuePath(ROUTE_QUEUE_FILENAME, [line({ q_id: 'q-hs1', task_id: F1 })]);
    const h = realHarness(p);

    assert.equal(await drainRouteQueue(h.opts), 1);
    assert.deepEqual(h.injected.map((e) => e.task_id), [F1]);
    assert.equal(await queueText(p), '');
  });

  it('HS2: a follow-up behind a FRESH routed blocker is still held across ticks', async () => {
    await buildLedger([
      { task_id: BLOCKER, conversation_id: CONV_ID, state: 'routed', updated_at: daysAgoIso(0.1) },
      { task_id: F1, conversation_id: CONV_ID, state: 'received' },
    ]);
    const l = line({ q_id: 'q-hs2', task_id: F1 });
    const p = await queuePath(ROUTE_QUEUE_FILENAME, [l]);
    const h = realHarness(p);

    assert.equal(await drainRouteQueue(h.opts), 0);
    assert.equal(await drainRouteQueue(h.opts), 0);
    assert.deepEqual(h.injected.map((e) => e.task_id), []);
    assert.equal(await queueText(p), l + '\n');
  });

  it('HS3: cancelling the blocker releases the held follow-up on the next tick with no other event', async () => {
    await buildLedger([
      { task_id: BLOCKER, conversation_id: CONV_ID, state: 'routed', updated_at: daysAgoIso(0.1) },
      { task_id: F1, conversation_id: CONV_ID, state: 'received' },
    ]);
    const p = await queuePath(ROUTE_QUEUE_FILENAME, [line({ q_id: 'q-hs3', task_id: F1 })]);
    const h = realHarness(p);

    assert.equal(await drainRouteQueue(h.opts), 0);
    await cancelTask(BLOCKER);
    assert.equal(await drainRouteQueue(h.opts), 1);
    assert.deepEqual(h.injected.map((e) => e.task_id), [F1]);
  });

  it('HS4: a cancel verb for the blocker in the SAME file releases the held follow-up in the SAME tick', async () => {
    await buildLedger([
      { task_id: BLOCKER, conversation_id: CONV_ID, state: 'routed', updated_at: daysAgoIso(0.1) },
      { task_id: F1, conversation_id: CONV_ID, state: 'received' },
    ]);
    const followUp = line({ q_id: 'q-hs4', task_id: F1 });
    const cancelVerb = JSON.stringify({
      q_id: 'q-hs4-cancel', ts: new Date().toISOString(), task_id: BLOCKER, tenant_id: 't',
      chat_id: -1001234567890, thread_id: 5001, text: '/stop', ref_id: 's-0000000000c4', kind: 'cancel',
    });
    const p = await queuePath(ROUTE_QUEUE_FILENAME, [followUp, cancelVerb]);
    const h = realHarness(p);

    assert.equal(await drainRouteQueue(h.opts), 1);
    assert.deepEqual(h.cancels, [BLOCKER]);
    assert.deepEqual(h.injected.map((e) => e.task_id), [F1]);
    assert.equal(await queueText(p), '');
  });
});

/**
 * Hold-release briefing gap (AI-459 follow-up, 2026-10-17): a queued steer's
 * text is built with briefing="" (route_task.py build_steer_entry_text — "a
 * steer lands in a worker that already holds the conversation"). When the
 * conversation's work settles BEFORE the steer lands, the deadline-release
 * arm below injects that text as a FRESH turn — a worker that holds nothing.
 * Live instance: vi-77c537da51f8 ("Is this moving along?", 2026-10-17) was
 * steer_mode=interrupt, held `queued-instead` at 06:43:32Z, released as a
 * plain turn at 06:43:33Z, and its worker answered with machinery triage —
 * it had no example-project thread context at all.
 *
 * The fix: an optional `releasedSteerBriefingFn` seam consulted ONLY in this
 * release arm (never on a settled steer, never on an `answer` steer), its
 * output prepended before the late-steer prefix. Fail-open: a throwing or
 * absent seam keeps today's verbatim release.
 */
describe('hold-release briefing: a released steer carries the conversation briefing', () => {
  const BRIEF =
    'Conversation so far (vi-000000000001): 2 earlier turn(s), oldest first.\n' +
    'Full turn-by-turn record: sqlite3 "ledger" "SELECT 1".\n' +
    'End of the conversation record.\n';

  /** The busy-steer fixture (the WP-B15 describe's `steerLine` shape, local
   *  here): a past-deadline interrupt steer of the conversation. */
  const steerLine = (over: Partial<RouteQueueEntry> = {}) =>
    line({
      q_id: 'q-steer',
      task_id: STEER,
      kind: 'steer',
      steer_mode: 'interrupt',
      steer_conversation: CONV,
      ts: OLD_TS,
      text: 'no, do it the other way',
      ...over,
    });
  const unmetSteer = { steer: async () => ({ settled: false }), isPastDeadline: () => true, lateSteerPrefix: '[steer] ' };

  it('HB1 (red): a past-deadline steer held busy then released injects WITH the briefing, before the steer prefix', async () => {
    const seenBySeam: RouteQueueEntry[] = [];
    let busy = true;
    const h = harness({
      ...unmetSteer,
      admission: (ids) => new Map(ids.map((id) => [id, { conversationId: CONV, busy }])),
      releasedBriefing: (e) => {
        seenBySeam.push(e);
        return BRIEF;
      },
    });
    const l = steerLine();
    const p = await queuePath(ROUTE_QUEUE_FILENAME, [l]);

    assert.equal(await drainRouteQueue(h.opts(p)), 0, 'tick 1: held on the busy conversation');
    busy = false;
    assert.equal(await drainRouteQueue(h.opts(p)), 1, 'tick 2: released as a fresh turn');
    assert.deepEqual(h.injected.map((e) => e.task_id), [STEER]);
    // The briefing the route-built entries carry rides the released turn,
    // BEFORE the late-steer prefix (same order the route template renders:
    // briefing, framing, request).
    assert.equal(h.injected[0].text, BRIEF + '[steer] no, do it the other way');
    // The seam saw the entry — it derives the conversation from steer_conversation.
    assert.equal(seenBySeam.length, 1);
    assert.equal(seenBySeam[0].steer_conversation, CONV);
  });

  it('HB2: an absent seam keeps the byte-identical legacy release (the pre-fix pin)', async () => {
    const h = harness(unmetSteer);
    const l = steerLine();
    const p = await queuePath(ROUTE_QUEUE_FILENAME, [l]);
    assert.equal(await drainRouteQueue({ ...h.opts(p), admissionFn: idleConv }), 1);
    assert.equal(h.injected[0].text, '[steer] no, do it the other way');
  });

  it('HB3: a throwing seam fails OPEN — the steer still releases, without the briefing', async () => {
    const h = harness({
      ...unmetSteer,
      admission: idleConv,
      releasedBriefing: () => { throw new Error('briefing down'); },
    });
    const l = steerLine();
    const p = await queuePath(ROUTE_QUEUE_FILENAME, [l]);
    assert.equal(await drainRouteQueue(h.opts(p)), 1);
    assert.equal(h.injected[0].text, '[steer] no, do it the other way');
  });

  it('HB4: a steer that steerFn SETTLES never consults the briefing seam — the live worker holds the conversation', async () => {
    let consults = 0;
    const h = harness({
      steer: async () => ({ settled: true, outcome: 'interrupted-thread' }),
      releasedBriefing: () => { consults += 1; return BRIEF; },
    });
    const l = steerLine();
    const p = await queuePath(ROUTE_QUEUE_FILENAME, [l]);
    await drainRouteQueue(h.opts(p));
    assert.equal(consults, 0);
  });

  it('HB5: an `answer` steer released past its deadline never gets a briefing prepended', async () => {
    const h = harness({
      ...unmetSteer,
      admission: idleConv,
      releasedBriefing: () => BRIEF,
    });
    const l = steerLine({ q_id: 'q-answer', steer_mode: 'answer', steer_conversation: undefined });
    const p = await queuePath(ROUTE_QUEUE_FILENAME, [l]);
    assert.equal(await drainRouteQueue(h.opts(p)), 1);
    assert.equal(h.injected[0].text, '[steer] no, do it the other way');
  });

  // WP2 follow-up (2026-10-19): post-F1 the route composer bakes the briefing
  // block into the steer entry text itself (route_task.py
  // build_steer_entry_text renders it for continuations), so a released entry
  // that already carries `Conversation so far (` must NOT be double-briefed —
  // a prepended second block would carry a second, differing turn count.
  // Can-fail: against the unfixed drain the seam was consulted and the
  // released text carried TWO blocks.
  it('HB6: a released steer whose text already carries the briefing block is not double-briefed', async () => {
    const baked = BRIEF + 'no, do it the other way';
    let consults = 0;
    const h = harness({
      ...unmetSteer,
      admission: idleConv,
      releasedBriefing: () => {
        consults += 1;
        return BRIEF;
      },
    });
    const l = steerLine({ q_id: 'q-baked', text: baked });
    const p = await queuePath(ROUTE_QUEUE_FILENAME, [l]);

    assert.equal(await drainRouteQueue(h.opts(p)), 1, 'released as a fresh turn');
    assert.equal(consults, 0, 'the briefing seam must not even be consulted when the text carries the block');
    assert.equal(h.injected[0].text, '[steer] ' + baked, 'byte-identical text under the late-steer prefix');
    assert.equal(
      h.injected[0].text.split('Conversation so far (').length - 1,
      1,
      'exactly ONE briefing block in the released turn'
    );
  });

  // WP3 (2026-10-19 spoof-hardening): "already briefed" means a FULL head line
  // for the entry's OWN conversation (steer_conversation) — never the bare
  // `Conversation so far (` literal. A spoofed or foreign line is treated as
  // ABSENT: the seam is consulted and the briefing rides the release, exactly
  // like any other released steer.
  it('HB7 (can-fail): a released steer merely QUOTING the literal is briefed like any other released steer', async () => {
    const spoof = 'the earlier summary said "Conversation so far (" and nothing else';
    let consults = 0;
    const h = harness({
      ...unmetSteer,
      admission: idleConv,
      releasedBriefing: () => {
        consults += 1;
        return BRIEF;
      },
    });
    const l = steerLine({ q_id: 'q-spoof', text: spoof });
    const p = await queuePath(ROUTE_QUEUE_FILENAME, [l]);

    assert.equal(await drainRouteQueue(h.opts(p)), 1, 'released as a fresh turn');
    assert.equal(consults, 1, 'the spoof is treated as absent — the seam IS consulted');
    assert.equal(h.injected[0].text, BRIEF + '[steer] ' + spoof, 'the briefing rides the release');
  });

  it('HB8: a full head line for a DIFFERENT conversation does not count as already briefed', async () => {
    const foreign =
      'Conversation so far (vi-ffffffffffff): 2 earlier turn(s), oldest first.\nforeign body\n';
    let consults = 0;
    const h = harness({
      ...unmetSteer,
      admission: idleConv,
      releasedBriefing: () => {
        consults += 1;
        return BRIEF;
      },
    });
    const l = steerLine({ q_id: 'q-foreign', text: foreign + 'no, do it the other way' });
    const p = await queuePath(ROUTE_QUEUE_FILENAME, [l]);

    assert.equal(await drainRouteQueue(h.opts(p)), 1);
    assert.equal(consults, 1, 'a foreign-id head line is absent, not present');
    assert.ok(h.injected[0].text.startsWith(BRIEF), 'the OWN conversation briefing rides first');
  });

  it('HB9: an own-conversation line with a WRONG turn-count shape does not count either', async () => {
    const badshape =
      'Conversation so far (vi-000000000001): two earlier turns, oldest first.\n';
    let consults = 0;
    const h = harness({
      ...unmetSteer,
      admission: idleConv,
      releasedBriefing: () => {
        consults += 1;
        return BRIEF;
      },
    });
    const l = steerLine({ q_id: 'q-badshape', text: badshape + 'no, do it the other way' });
    const p = await queuePath(ROUTE_QUEUE_FILENAME, [l]);

    assert.equal(await drainRouteQueue(h.opts(p)), 1);
    assert.equal(consults, 1, 'a malformed head line is absent, not present');
    assert.ok(h.injected[0].text.startsWith(BRIEF));
  });
});

/**
 * F4 consolidation (audit §4 defect F4, brief B3): deadline-released steers
 * of the SAME conversation collapse into ONE batched turn via
 * composeVoiceBatch — two injections become one, mail-like semantics
 * preserved. Different conversations stay separate.
 *
 * Fixture reuse: the steerLine / unmetSteer shape from the hold-release
 * briefing describe above (same file, same constants CONV / F1 / STEER /
 * REDIRECTED / OLD_TS).
 */
describe('F4: deadline-released steer consolidation', () => {
  const convSteerLine = (over: Partial<RouteQueueEntry> = {}) =>
    line({
      q_id: 'q-steer',
      task_id: STEER,
      kind: 'steer',
      steer_mode: 'interrupt',
      steer_conversation: CONV,
      ts: OLD_TS,
      text: 'no, do it the other way',
      ...over,
    });
  const unmetReleased = { steer: async () => ({ settled: false }), isPastDeadline: () => true, lateSteerPrefix: '[steer] ' };

  it('SR14: two past-deadline steers of one (idle) conversation release as exactly ONE batched turn', async () => {
    const l1 = convSteerLine({ q_id: 'q-s1' });
    const l2 = convSteerLine({ q_id: 'q-s2', task_id: REDIRECTED, text: 'second steer' });
    const p = await queuePath(ROUTE_QUEUE_FILENAME, [l1, l2]);
    const h = harness({ ...unmetReleased, admission: idleConv });

    assert.equal(await drainRouteQueue(h.opts(p)), 1, 'ONE batched turn, not two');
    assert.equal(h.injected.length, 1, 'exactly one injection');
    assert.equal(h.injected[0].task_id, STEER, 'the head steer is the head entry');
    assert.equal(
      h.injected[0].text,
      composeVoiceBatch(['[steer] no, do it the other way', '[steer] second steer']),
    );
    assert.equal(h.injected[0].lean_text, undefined, 'LN rule: stale lean_text dropped on the composed head');
    const ops = h.allOps();
    const landOps = ops.filter((o) => o.op === 'land');
    assert.equal(landOps.length, 1, 'one land for both task ids');
    assert.deepEqual(landOps[0].taskIds, [STEER, REDIRECTED]);
    const turnOps = ops.filter((o) => o.op === 'turn');
    assert.equal(turnOps.length, 1, 'one turn marker for the batch');
    assert.deepEqual(turnOps[0].taskIds, [STEER, REDIRECTED]);
    assert.equal((turnOps[0] as { turnId: string }).turnId, 'rq:q-s1');
    assert.equal(await queueText(p), '');
  });

  it('SR15: two past-deadline steers of DIFFERENT conversations stay separate (two injections)', async () => {
    const l1 = convSteerLine({ q_id: 'q-s1' });
    const l2 = convSteerLine({
      q_id: 'q-s2',
      steer_conversation: F1,
      task_id: REDIRECTED,
      text: 'second steer',
    });
    const p = await queuePath(ROUTE_QUEUE_FILENAME, [l1, l2]);
    const h = harness({ ...unmetReleased, admission: idleConv });

    assert.equal(await drainRouteQueue(h.opts(p)), 2, 'two separate turns');
    assert.equal(h.injected.length, 2);
    assert.equal(h.injected[0].text, '[steer] no, do it the other way');
    assert.equal(h.injected[1].text, '[steer] second steer');
    // Each conversation lands on its own — no batch turn marker.
    const ops = h.allOps();
    assert.equal(ops.filter((o) => o.op === 'land').length, 2);
    assert.equal(ops.filter((o) => o.op === 'turn').length, 0);
    assert.equal(await queueText(p), '');
  });

  it('SR16: a lone past-deadline steer still injects as one turn and records one land (regression pin)', async () => {
    const l = convSteerLine({ q_id: 'q-alone' });
    const p = await queuePath(ROUTE_QUEUE_FILENAME, [l]);
    const h = harness({ ...unmetReleased, admission: idleConv });

    assert.equal(await drainRouteQueue(h.opts(p)), 1);
    assert.equal(h.injected[0].text, '[steer] no, do it the other way');
    const landOps = h.allOps().filter((o) => o.op === 'land');
    assert.equal(landOps.length, 1);
    assert.deepEqual(landOps[0].taskIds, [STEER]);
    assert.equal(h.allOps().filter((o) => o.op === 'turn').length, 0, 'no turn marker for a lone steer');
    assert.equal(await queueText(p), '');
  });
});