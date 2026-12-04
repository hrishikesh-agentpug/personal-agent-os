import { describe, it, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm, readFile, writeFile } from 'fs/promises';
import { tmpdir } from 'os';
import { join } from 'path';
import {
  drainRouteQueue,
  ROUTE_QUEUE_FILENAME,
  _resetHeldLogForTest,
  type RouteQueueEntry,
} from '../src/lib/route-queue-drain.js';

/**
 * WP-01 (stopped-lane dead-air wave, 2026-11-12): the drain's two new
 * behaviors on the steer pass.
 *
 * D1 mechanism — `release?: boolean` on DrainSteerResult: a realizer that
 * PROVED the steer can never land (the root cause: a cancelled thread lane
 * can never become steerable, yet the drain held the entry as if transient
 * for the whole 10-min deadline) releases the entry through the EXISTING
 * deadline arm immediately. Release bypasses busyHold (the ledger-busy
 * verdict is hollow for an entry whose target cannot exist); a deadline
 * release still respects busyHold (regression pin REL3).
 *
 * D2 mechanism — the FIRST generic hold of a steer stamps the honest
 * waiting marker `queued` (once per q_id, `wait:` dedup), so the operator
 * never reads a hollow bare-`routed` row while the steer waits.
 *
 * Follows the route-queue-drain-serial.test.ts harness shape: temp queue
 * file, fake seams, recordFn capture. Tests run against dist — the red-first
 * evidence was produced by rebuilding the PRE-FIX source into dist, never a
 * src-less mutant.
 */

const CONV = 'vi-000000000001';
const F1 = 'vi-000000000002';
const STEER = 'vi-000000000004';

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
    text: `[Voice task ${F1} routed from inbox — reason: x] more`,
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
  dir = await mkdtemp(join(tmpdir(), 'pa-route-queue-release-'));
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

interface SteerRes {
  settled: boolean;
  outcome?: string;
  redirected?: string[];
  release?: boolean;
}

/** The busy fixture — that is the admission verdict the release must bypass. */
const busyConv: AdmissionTable = (ids) =>
  new Map(ids.map((id) => [id, { conversationId: CONV, busy: true }]));
const idleConv: AdmissionTable = (ids) =>
  new Map(ids.map((id) => [id, { conversationId: CONV, busy: false }]));

interface HarnessOver {
  admission?: AdmissionTable;
  steer?: (entry: RouteQueueEntry) => Promise<SteerRes>;
  isPastDeadline?: (ts: string | undefined) => boolean;
  lateSteerPrefix?: string;
  foldPrefix?: string;
  conversationTaskIds?: (conversationId: string) => string[];
}

/** Default harness for the release/bypass semantics of the serial pass. */
function harness(over: HarnessOver = {}) {
  const injected: RouteQueueEntry[] = [];
  const records: RecordOp[][] = [];
  const opts = (queuePath: string) => ({
    queuePath,
    injectFn: (e: RouteQueueEntry) => { injected.push(e); },
    channelPolicy: { own: 'telegram' as const, resolve: () => 'telegram' as const },
    admissionFn: over.admission ?? busyConv,
    ...(over.steer ? { steerFn: over.steer } : {}),
    ...(over.isPastDeadline ? { isPastDeadline: over.isPastDeadline } : {}),
    ...(over.lateSteerPrefix ? { lateSteerPrefixFor: () => over.lateSteerPrefix as string } : {}),
    ...(over.foldPrefix ? { foldPrefix: over.foldPrefix } : {}),
    ...(over.conversationTaskIds ? { conversationTaskIdsFn: over.conversationTaskIds } : {}),
    recordFn: (ops: RecordOp[]) => { records.push(ops); },
  });
  return { injected, records, opts, allOps: () => records.flat() };
}

/** A `queue`-mode steer of the conversation, fresh ts (the deadline seam is
 *  injected per case, never read off the clock). */
const steerLine = (over: Partial<RouteQueueEntry> = {}) =>
  line({
    q_id: 'q-steer',
    task_id: STEER,
    kind: 'steer',
    steer_mode: 'queue',
    steer_conversation: CONV,
    text: 'and while you are there, also check the price',
    ...over,
  });

describe('WP-01 D1: the realizer release signal', () => {
  it('REL1 (red-first): release:true injects the steer as a framed turn in the SAME tick with no deadline', async () => {
    const l = steerLine();
    const p = await queuePath(ROUTE_QUEUE_FILENAME, [l]);
    const h = harness({
      // no admission: the release must not depend on the serial admission machinery
      steer: async () => ({ settled: false, release: true }),
      isPastDeadline: () => false,
      lateSteerPrefix: '[late-steer] ',
    });
    const opts = { ...h.opts(p), admissionFn: undefined };

    assert.equal(await drainRouteQueue(opts), 1, 'consumed in this very tick');
    assert.deepEqual(h.injected.map((e) => e.task_id), [STEER], 'injected, not held');
    assert.ok(
      h.injected[0].text.startsWith('[late-steer] '),
      `the release arm ran (steer framing present): ${JSON.stringify(h.injected[0].text)}`,
    );
    assert.equal(await queueText(p), '', 'the released line is consumed from the file');
  });

  it('REL2 (red-first): release bypasses busyHold — injected past a busy ledger with a land op', async () => {
    const l = steerLine();
    const p = await queuePath(ROUTE_QUEUE_FILENAME, [l]);
    const h = harness({
      admission: busyConv,
      steer: async () => ({ settled: false, release: true }),
      isPastDeadline: () => false,
      lateSteerPrefix: '[late-steer] ',
    });

    assert.equal(await drainRouteQueue(h.opts(p)), 1, 'injected despite the busy conversation');
    assert.deepEqual(h.injected.map((e) => e.task_id), [STEER]);
    assert.ok(
      h.injected[0].text.startsWith('[late-steer] '),
      'released through the deadline arm, framed as a steer',
    );
    const landOps = h.allOps().filter((o) => o.op === 'land');
    assert.equal(landOps.length, 1, 'the release records its landing');
    assert.deepEqual(landOps[0].taskIds, [STEER]);
    assert.equal(await queueText(p), '');
  });

  it('REL3 (regression pin): a DEADLINE release still respects busyHold — held, queued-instead, no injection', async () => {
    const l = steerLine({ steer_mode: 'interrupt' });
    const p = await queuePath(ROUTE_QUEUE_FILENAME, [l]);
    const h = harness({
      admission: busyConv,
      steer: async () => ({ settled: false }),
      isPastDeadline: () => true,
      lateSteerPrefix: '[late-steer] ',
    });

    assert.equal(await drainRouteQueue(h.opts(p)), 0);
    assert.deepEqual(h.injected.map((e) => e.task_id), [], 'never injected beside busy work');
    assert.equal(await queueText(p), l + '\n', 'held, not consumed');
    // Exactly the busyHold degrade marker — the wait: marker of the generic
    // hold must NOT leak into this arm.
    assert.deepEqual(h.allOps(), [
      { op: 'outcome', taskId: STEER, outcome: 'queued-instead' },
    ]);
  });

  it('REL6 (pin): a SETTLED realizer is consumed as settled even when it also says release — no turn, no framing', async () => {
    const l = steerLine({ steer_mode: 'interrupt' });
    const p = await queuePath(ROUTE_QUEUE_FILENAME, [l]);
    const h = harness({
      steer: async () => ({ settled: true, release: true, outcome: 'queued-into-thread' }),
      isPastDeadline: () => false,
      lateSteerPrefix: '[late-steer] ',
    });

    assert.equal(await drainRouteQueue(h.opts(p)), 0, 'settled: consumed, nothing injected');
    assert.deepEqual(h.injected, [], 'never released as a turn');
    assert.equal(await queueText(p), '');
    // The recorded word is the MAPPED outcome (steerOutcomeFor: telegram
    // interrupt `queued-into-thread` → `queued-instead`) — the raw realizer
    // word is never recorded verbatim (SR7 precedent).
    assert.deepEqual(h.allOps(), [
      { op: 'outcome', taskId: STEER, outcome: 'queued-instead' },
    ]);
  });

  it('REL7 (pin): a foldable sibling wins over release — the fold branch precedes the hold/release decision', async () => {
    const siblingText = `[Voice task ${F1} routed from inbox — reason: x] more`;
    const steerText = 'and while you are there, also check the price';
    const p = await queuePath(ROUTE_QUEUE_FILENAME, [
      line({ q_id: 'q-sib', task_id: F1, text: siblingText }),
      steerLine(),
    ]);
    const h = harness({
      admission: idleConv,
      steer: async () => ({ settled: false, release: true }),
      isPastDeadline: () => false,
      lateSteerPrefix: '[late-steer] ',
      foldPrefix: '[fold] ',
      conversationTaskIds: () => [F1],
    });

    assert.equal(await drainRouteQueue(h.opts(p)), 1, 'the sibling carries both texts as one turn');
    assert.deepEqual(h.injected.map((e) => e.task_id), [F1]);
    assert.equal(h.injected[0].text, `${siblingText}\n\n[fold] ${steerText}`);
    assert.ok(
      !h.injected[0].text.includes('[late-steer] '),
      'the release arm must NOT have run — fold precedence',
    );
    const ops = h.allOps();
    assert.ok(ops.some((o) => o.op === 'outcome' && o.taskId === STEER && o.outcome === 'queued'),
      `fold records its queued outcome: ${JSON.stringify(ops)}`);
    assert.ok(ops.some((o) => o.op === 'fold-note' && o.taskId === STEER), 'the fold note rides');
    assert.equal(await queueText(p), '');
  });
});

describe('WP-01 D2: the first generic hold stamps the waiting marker', () => {
  it('REL4 (red-first): a held steer records outcome `queued` EXACTLY ONCE across ticks (wait: dedup)', async () => {
    const l = steerLine();
    const p = await queuePath(ROUTE_QUEUE_FILENAME, [l]);
    const h = harness({
      // no admission: the marker is unconditional
      steer: async () => ({ settled: false }),
      isPastDeadline: () => false,
    });
    const opts = { ...h.opts(p), admissionFn: undefined };

    assert.equal(await drainRouteQueue(opts), 0);
    assert.equal(await queueText(p), l + '\n', 'held for the next tick');
    const afterTick1 = h.allOps().filter((o) => o.op === 'outcome' && o.outcome === 'queued');
    assert.deepEqual(afterTick1, [{ op: 'outcome', taskId: STEER, outcome: 'queued' }],
      'the first hold stamps the waiting marker once');

    assert.equal(await drainRouteQueue(opts), 0);
    assert.equal(await queueText(p), l + '\n', 'still held');
    const all = h.allOps().filter((o) => o.op === 'outcome' && o.outcome === 'queued');
    assert.deepEqual(all, [{ op: 'outcome', taskId: STEER, outcome: 'queued' }],
      'the wait: dedup means tick 2 writes NO second marker');
  });

  it('REL5 (pin): an answer-mode steer held writes NO outcome op at all', async () => {
    const l = steerLine({ q_id: 'q-answer', steer_mode: 'answer', steer_conversation: undefined });
    const p = await queuePath(ROUTE_QUEUE_FILENAME, [l]);
    const h = harness({
      steer: async () => ({ settled: false }),
      isPastDeadline: () => false,
    });
    const opts = { ...h.opts(p), admissionFn: undefined };

    assert.equal(await drainRouteQueue(opts), 0);
    assert.equal(await queueText(p), l + '\n', 'held like any unsettled steer');
    assert.deepEqual(h.allOps(), [], 'answers keep their own marker contract — no op pushed');
  });
});
