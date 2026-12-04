import { describe, it, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm, writeFile, readFile } from 'fs/promises';
import { tmpdir } from 'os';
import { join } from 'path';
import {
  drainRouteQueue,
  ROUTE_QUEUE_FILENAME,
  _resetHeldLogForTest,
  type RouteQueueEntry,
} from '../src/lib/route-queue-drain.js';

/**
 * Contract v8 (unified-lean-resumes deep-recheck, 2026-10-21): `lean_text` is
 * the writer's resumed-turn payload for the entry AS WRITTEN. Three drain arms
 * compose a new `text` (pre-start fold, deadline release, serial batch); after
 * any of them the writer's lean_text no longer describes the turn, and both
 * consumers (`__leanText` on the bot's resume arm, `entry.lean_text ?? text` on
 * the PWA continuation) would deliver the stale lean payload — dropping the
 * folded steer, the steer framing, or every batched follow-up but the first.
 * Each arm must therefore drop lean_text so the consumers fall back to text.
 */

const CONV = 'vi-000000000001';
const F1 = 'vi-000000000002';
const F2 = 'vi-000000000003';
const STEER = 'vi-000000000004';
const OLD_TS = new Date(Date.now() - 6 * 60 * 60 * 1000).toISOString();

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
    text: `[Voice task ${F1} routed from inbox — reason: x] FULL ${F1}`,
    ref_id: 's-000000000001',
    lean_text: `[Voice task ${F1}] LEAN ${F1}.`,
    ...over,
  });
}

async function queuePath(lines: string[]): Promise<string> {
  const p = join(dir, ROUTE_QUEUE_FILENAME);
  await writeFile(p, lines.map((l) => l + '\n').join(''), 'utf8');
  return p;
}

beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), 'pa-route-queue-lean-'));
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
  isPastDeadline?: (ts: string | undefined) => boolean;
  lateSteerPrefix?: string;
} = {}) {
  const injected: RouteQueueEntry[] = [];
  const opts = (queuePath: string) => ({
    queuePath,
    injectFn: (e: RouteQueueEntry) => { injected.push(e); },
    channelPolicy: { own: 'telegram' as const, resolve: () => 'telegram' as const },
    admissionFn: idleConv,
    taskStatesFn: (ids: string[]) => new Map(ids.map((id) => [id, { state: 'routed' }])),
    ...(over.steer ? { steerFn: over.steer } : {}),
    ...(over.conversationTaskIds ? { conversationTaskIdsFn: over.conversationTaskIds } : {}),
    ...(over.isPastDeadline ? { isPastDeadline: over.isPastDeadline } : {}),
    ...(over.lateSteerPrefix ? { lateSteerPrefixFor: () => over.lateSteerPrefix as string } : {}),
    recordFn: () => {},
  });
  return { injected, opts };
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
    lean_text: `LEAN steer ${STEER}`,
    ...over,
  });

describe('contract v8: a drain-composed entry never carries a stale lean_text', () => {
  it('LN0 (control): an entry the drain does not compose keeps its lean_text verbatim', async () => {
    const p = await queuePath([line()]);
    const h = harness();
    assert.equal(await drainRouteQueue(h.opts(p)), 1);
    assert.equal(h.injected.length, 1);
    assert.equal(h.injected[0].lean_text, `[Voice task ${F1}] LEAN ${F1}.`);
  });

  it('LN1: a steer folded into a not-yet-started sibling drops the sibling lean_text (else the fold is lost on resume)', async () => {
    const p = await queuePath([line({ q_id: 'q-sib' }), steerLine()]);
    const h = harness({ steer: async () => ({ settled: false }), conversationTaskIds: () => [F1] });
    assert.equal(await drainRouteQueue(h.opts(p)), 1);
    assert.equal(h.injected.length, 1);
    assert.equal(h.injected[0].task_id, F1);
    assert.ok(h.injected[0].text.includes(`FULL steer ${STEER}`), 'the fold rides text');
    assert.equal(h.injected[0].lean_text, undefined, 'a stale lean_text would resume without the folded steer');
  });

  it('LN2: a past-deadline steer released as a turn drops its lean_text (else the steer framing is lost on resume)', async () => {
    const p = await queuePath([steerLine()]);
    const h = harness({ steer: async () => ({ settled: false }), isPastDeadline: () => true, lateSteerPrefix: '[steer] ' });
    assert.equal(await drainRouteQueue(h.opts(p)), 1);
    assert.equal(h.injected[0].text, `[steer] FULL steer ${STEER}`);
    assert.equal(h.injected[0].lean_text, undefined, 'a stale lean_text would resume the steer unframed');
  });

  it('LN1b: a steer folded into a sibling that the serial pass then HOLDS survives in the file (pre-existing silent loss)', async () => {
    const p = await queuePath([line({ q_id: 'q-sib' }), steerLine()]);
    const h = harness({ steer: async () => ({ settled: false }), conversationTaskIds: () => [F1] });
    const busy = { ...h.opts(p), admissionFn: (ids: string[]) => new Map(ids.map((id) => [id, { conversationId: CONV, busy: true }])) };
    assert.equal(await drainRouteQueue(busy), 0, 'busy conversation: the sibling is held');
    const after = await readFile(p, 'utf8');
    assert.ok(after.includes(`FULL steer ${STEER}`), `the folded steer must stay durable on the held sibling; file:\n${after}`);
    assert.ok(!after.includes('"q_id":"q-steer"'), 'the steer line itself is consumed (folded, not duplicated)');
    const kept = JSON.parse(after.trim()) as RouteQueueEntry;
    assert.equal(kept.lean_text, undefined, 'the held, folded sibling carries no stale lean_text either');
    // Next tick, idle: the sibling injects WITH the fold.
    assert.equal(await drainRouteQueue(h.opts(p)), 1);
    assert.ok(h.injected[0].text.includes(`FULL steer ${STEER}`));
  });

  it('LN3: a serial batch release drops the head lean_text (else every follow-up but the first is lost on resume)', async () => {
    const p = await queuePath([
      line({ q_id: 'q-f1', task_id: F1 }),
      line({ q_id: 'q-f2', task_id: F2, text: `[Voice task ${F2} routed from inbox — reason: x] FULL ${F2}`, lean_text: `[Voice task ${F2}] LEAN ${F2}.` }),
    ]);
    const h = harness();
    assert.equal(await drainRouteQueue(h.opts(p)), 1);
    assert.equal(h.injected.length, 1);
    assert.ok(h.injected[0].text.startsWith('[Batched: 2 messages'), 'batched head');
    assert.ok(h.injected[0].text.includes(`FULL ${F2}`), 'the second follow-up rides text');
    assert.equal(h.injected[0].lean_text, undefined, 'a stale head lean_text would resume only the first follow-up');
  });

  it('LN4: a steer is NOT folded into a sibling inbox-marker line (G5)', async () => {
    // An inbox marker line for the same conversation — never injected once its
    // task is routed, so a steer folded into it is lost with the marker.
    const markerText = `[Voice inbox task ${F1} routed — reason: x] FULL ${F1}`;
    const p = await queuePath([
      line({ q_id: 'q-marker', text: markerText }),
      steerLine(),
    ]);
    const h = harness({ steer: async () => ({ settled: false }), conversationTaskIds: () => [F1] });
    assert.equal(await drainRouteQueue(h.opts(p)), 1, 'the marker injects as an ordinary route line');
    assert.equal(h.injected.length, 1, 'one injection (the marker)');
    assert.equal(h.injected[0].text, markerText, 'the marker text is unchanged — no steer folded in');
    // The steer line survived in the file — it was never consumed into the marker.
    const after = await readFile(p, 'utf8');
    assert.ok(after.includes('"q_id":"q-steer"'), 'the steer line is still in the file');
    assert.ok(after.includes('FULL steer'), 'the steer text survived in the file');
  });
});
