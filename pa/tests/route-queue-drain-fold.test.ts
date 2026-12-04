/**
 * WP-FOLD honest fold (2026-11-10, glance-steer-fixes wave). A pre-start fold
 * is a batch in place: the carrier's ONE worker run answers both messages.
 * The incident (vi-f0ed8aa4344c, dispatch 77fd07a5485c): the drain folded a
 * re-sent steer into a not-yet-started sibling, recorded steer outcome
 * `queued`, and the folded row's last visible progress line stayed "Waiting
 * for the current task — next up" for ~18 minutes while two rows showed the
 * same dispatch id. The fold must therefore (1) register the turn group — the
 * SAME marker the serial batch writes via task_steer.py `turn` — so the
 * existing task_complete.py close closes the folded member with the carrier's
 * answer, and (2) append an honest fold line AFTER the queued outcome marker
 * so the fold, not "next up", is the last thing the operator reads.
 * Assertions are type-erased on purpose: the recorded op shapes are the
 * contract under test, and the red run must fail on assertions, not compile.
 */
import { describe, it, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm, writeFile } from 'fs/promises';
import { tmpdir } from 'os';
import { join } from 'path';
import {
  drainRouteQueue,
  ROUTE_QUEUE_FILENAME,
  _resetHeldLogForTest,
  type RouteQueueEntry,
} from '../src/lib/route-queue-drain.js';
import { taskSteerArgs } from '../src/lib/conversation-events.js';

const CONV = 'vi-000000000001';
const CARRIER = 'vi-000000000002';
const STEER = 'vi-000000000003';
const OLD_TS = new Date(Date.now() - 6 * 60 * 60 * 1000).toISOString();
/** The exact operator-readable fold line the drain must record (WP-FOLD item 2). */
const FOLD_LINE = 'Folded into the running work on this thread — its answer arrives with that turn.';

type AnyOp = { op: string; [key: string]: unknown };

let dir: string;
let savedPaHome: string | undefined;

function line(over: Partial<RouteQueueEntry> = {}): string {
  return JSON.stringify({
    q_id: 'q-1',
    ts: new Date().toISOString(),
    task_id: CARRIER,
    tenant_id: 't',
    chat_id: -1001234567890,
    thread_id: 5001,
    text: `[Voice task ${CARRIER} routed from inbox — reason: x] FULL ${CARRIER}`,
    ref_id: 's-000000000001',
    ...over,
  });
}

async function queuePath(lines: string[]): Promise<string> {
  const p = join(dir, ROUTE_QUEUE_FILENAME);
  await writeFile(p, lines.map((l) => l + '\n').join(''), 'utf8');
  return p;
}

beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), 'pa-route-queue-fold-'));
  savedPaHome = process.env.PA_HOME;
  process.env.PA_HOME = dir;
  _resetHeldLogForTest();
});

afterEach(async () => {
  if (savedPaHome === undefined) delete process.env.PA_HOME;
  else process.env.PA_HOME = savedPaHome;
  await rm(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
});

type Admission = (ids: string[]) => Map<string, { conversationId: string; busy: boolean }>;
const idleConv: Admission = (ids) => new Map(ids.map((id) => [id, { conversationId: CONV, busy: false }]));

function harness(over: {
  steer?: (e: RouteQueueEntry) => Promise<{ settled: boolean }>;
  conversationTaskIds?: (c: string) => string[];
  steerMode?: string;
} = {}) {
  const injected: RouteQueueEntry[] = [];
  const captured: AnyOp[][] = [];
  const opts = (queuePath: string) => ({
    queuePath,
    injectFn: (e: RouteQueueEntry) => { injected.push(e); },
    channelPolicy: { own: 'telegram' as const, resolve: () => 'telegram' as const },
    admissionFn: idleConv,
    taskStatesFn: (ids: string[]) => new Map(ids.map((id) => [id, { state: 'routed' }])),
    ...(over.steer ? { steerFn: over.steer } : {}),
    ...(over.conversationTaskIds ? { conversationTaskIdsFn: over.conversationTaskIds } : {}),
    recordFn: (ops: readonly AnyOp[]) => { captured.push([...ops]); },
  });
  return { injected, captured, opts };
}

const steerLine = (over: Partial<RouteQueueEntry> = {}) =>
  line({
    q_id: 'q-steer',
    task_id: STEER,
    kind: 'steer',
    steer_mode: 'queue',
    steer_conversation: CONV,
    ts: OLD_TS,
    text: `FULL steer ${STEER}`,
    ...over,
  });

/** The fold-relevant ops, in recorded order (drops unrelated ops). */
function foldOps(captured: AnyOp[][]): AnyOp[] {
  return captured.flat().filter((o) => ['outcome', 'turn', 'fold-note'].includes(o.op));
}

describe('WP-FOLD: a pre-start fold is a batch in place', () => {
  it('FOLD1: the fold registers the turn group for BOTH tasks and appends the honest fold line', async () => {
    const p = await queuePath([line({ q_id: 'q-sib' }), steerLine()]);
    const h = harness({ steer: async () => ({ settled: false }), conversationTaskIds: () => [CARRIER] });
    assert.equal(await drainRouteQueue(h.opts(p)), 1);
    assert.equal(h.injected.length, 1);
    assert.equal(h.injected[0].task_id, CARRIER, 'the carrier injects with the folded text');
    assert.deepEqual(foldOps(h.captured), [
      { op: 'outcome', taskId: STEER, outcome: 'queued' },
      { op: 'turn', taskIds: [CARRIER, STEER], turnId: 'rq:q-sib' },
      { op: 'fold-note', taskId: STEER, summary: FOLD_LINE },
    ], `fold ops must be outcome -> turn group -> honest fold line; got ${JSON.stringify(foldOps(h.captured))}`);
  });

  it('FOLD2: every recorded fold op maps to a task_steer.py argv (the record seam accepts them)', async () => {
    const p = await queuePath([line({ q_id: 'q-sib' }), steerLine()]);
    const h = harness({ steer: async () => ({ settled: false }), conversationTaskIds: () => [CARRIER] });
    assert.equal(await drainRouteQueue(h.opts(p)), 1);
    const ops = foldOps(h.captured);
    assert.ok(ops.some((o) => o.op === 'turn'), 'a turn op was recorded');
    assert.ok(ops.some((o) => o.op === 'fold-note'), 'a fold-note op was recorded');
    for (const op of ops) {
      const argv = taskSteerArgs(op as Parameters<typeof taskSteerArgs>[0]);
      assert.ok(Array.isArray(argv) && argv.length > 0, `op ${JSON.stringify(op)} must map to argv, got ${String(argv)}`);
    }
    const turnOp = ops.find((o) => o.op === 'turn') as AnyOp;
    const turnArgv = taskSteerArgs(turnOp as Parameters<typeof taskSteerArgs>[0]) as string[];
    assert.equal(turnArgv[0], 'turn');
    assert.deepEqual(turnArgv.slice(1), ['--task', CARRIER, '--task', STEER, '--turn-id', 'rq:q-sib']);
  });

  it('FOLD3 (control): a steer that settles into the running work records no fold ops', async () => {
    const p = await queuePath([line({ q_id: 'q-sib' }), steerLine()]);
    const h = harness({ steer: async () => ({ settled: true }), conversationTaskIds: () => [CARRIER] });
    assert.equal(await drainRouteQueue(h.opts(p)), 1);
    const ops = foldOps(h.captured).filter((o) => o.op !== 'outcome');
    assert.deepEqual(ops, [], 'no turn group / fold note when the steer landed, not folded');
  });

  it('FOLD4: an answer-mode fold still registers the turn group + fold line (the answer rides the carrier)', async () => {
    const p = await queuePath([line({ q_id: 'q-sib' }), steerLine({ steer_mode: 'answer' })]);
    const h = harness({ steer: async () => ({ settled: false }), conversationTaskIds: () => [CARRIER] });
    assert.equal(await drainRouteQueue(h.opts(p)), 1);
    const ops = foldOps(h.captured);
    assert.deepEqual(ops.filter((o) => o.op === 'outcome'), [], 'an answer steer never records a steer outcome');
    assert.deepEqual(ops.filter((o) => o.op !== 'outcome'), [
      { op: 'turn', taskIds: [CARRIER, STEER], turnId: 'rq:q-sib' },
      { op: 'fold-note', taskId: STEER, summary: FOLD_LINE },
    ], 'an answer-mode fold still closes through the turn group with the honest fold line');
  });
});
