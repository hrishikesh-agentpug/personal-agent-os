/**
 * WP-S1p (2026-11-10, glance-steer-fixes wave): the drain's carrier self-heal
 * appends a rescue carrier only when nothing already delivers the task and the
 * carrier carries its own conversation head. Real drain, real ledger reader.
 * NOTE: the PA_HOME statements MUST stay above the pa imports (tsc CJS emit
 * keeps require() calls in source order).
 */
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { mkdtempSync } from 'node:fs';
const HOME = mkdtempSync(join(tmpdir(), 'selfheal-f1-'));
process.env.PA_HOME = HOME;

import { describe, it, after } from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, readFileSync, writeFileSync, existsSync, rmSync } from 'node:fs';
import Database from 'better-sqlite3';
import { flushLog } from '../src/lib/log.js';
import {
  createRouteQueueDrain,
  ROUTE_QUEUE_FILENAME,
  VOICE_INBOX_ENTRY_PREFIX,
  _resetHeldLogForTest,
  type DrainRouteQueueOpts,
  type RouteQueueEntry,
} from '../src/lib/route-queue-drain.js';
import * as ledger from '../src/lib/voice-inbox-ledger.js';

async function logRows(): Promise<Record<string, unknown>[]> {
  await flushLog();
  const p = join(HOME, 'app.log.jsonl');
  if (!existsSync(p)) return [];
  return readFileSync(p, 'utf8')
    .split('\n')
    .filter(Boolean)
    .map((l) => JSON.parse(l) as Record<string, unknown>);
}

after(async () => {
  await flushLog();
  rmSync(HOME, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
});

function markerEntry(taskId: string, qId: string): RouteQueueEntry {
  return {
    q_id: qId,
    ts: new Date().toISOString(),
    task_id: taskId,
    tenant_id: 't',
    chat_id: -100123,
    thread_id: 5,
    text: `${VOICE_INBOX_ENTRY_PREFIX}${taskId}] awaiting placement`,
    ref_id: 's-eeeeeeeeeeee',
  };
}

const BRIEFED =
  'do the thing. Conversation so far (vi-c0c0c0c0c001): 2 earlier turn(s), oldest first.\nFull turn-by-turn record: x\nEnd of the conversation record.\n[Voice task vi-c0c0c0c0c002 routed from inbox]';
const HEADLESS = 'do the thing. [Voice task vi-c0c0c0c0c002 routed from inbox]';

interface Arrange {
  taskId: string;
  qId: string;
  conversationId: string;
  extra: Record<string, unknown>;
  carrier: string;
  extraDestLines?: string[];
}

async function run(a: Arrange): Promise<{ dest: string; seeded: string; queueLeft: string }> {
  const vdir = join(HOME, 'voice-inbox');
  mkdirSync(vdir, { recursive: true });
  const destPath = join(vdir, ROUTE_QUEUE_FILENAME);
  const seeded = 'SEED LINE\n' + (a.extraDestLines ?? []).map((l) => l + '\n').join('');
  writeFileSync(destPath, seeded, 'utf8');
  const qPath = join(HOME, `q-${a.qId}.jsonl`);
  writeFileSync(qPath, JSON.stringify(markerEntry(a.taskId, a.qId)) + '\n', 'utf8');
  _resetHeldLogForTest();
  const drain = createRouteQueueDrain({
    injectFn: () => {},
    channelPolicy: { own: 'telegram' },
    taskStatesFn: (ids: string[]) => new Map(ids.map((id) => [id, { state: 'routed' }])),
    typedRouteFn: () => 'hold',
    routedMarkerHoldMaxMs: 0,
    readTaskRowFn: async () => ({
      routed_to: '-100123_5',
      tenant_id: 't',
      request_text: 'do the thing',
      conversation_id: a.conversationId,
      device_os: null,
      device_install: null,
      device_timezone: null,
      device_locale: null,
      steer_mode: null,
      ...a.extra,
    }),
    composeCarrierEntryFn: () => a.carrier,
    destinationThreadProbeFn: async () => false,
  } as DrainRouteQueueOpts);
  await drain(qPath);
  return { dest: readFileSync(destPath, 'utf8'), seeded, queueLeft: readFileSync(qPath, 'utf8') };
}

const M_APPENDED = 'carrier self-heal: appended missing carrier entry to destination queue';
const M_REFUSED = 'carrier self-heal refused a contextless continuation; the stale-routed replay re-delivers it with its briefing';
const M_SKIPPED = 'carrier self-heal skipped: the task is already delivered';
const gaveUp = (r: Record<string, unknown>) => String(r.message).startsWith('typed-route-gave-up');

describe('carrier self-heal: refuse / skip arms (WP-S1p)', () => {
  it('SF1: a contextless continuation is refused, the marker consumed, one refusal warn + one gave-up warn', async () => {
    const T = 'vi-c0c0c0c0c002';
    const out = await run({
      taskId: T,
      qId: 'rq-sf1sf1sf1sf1',
      conversationId: 'vi-c0c0c0c0c001',
      extra: { continuation_has_history: true, steer_mode: 'interrupt' },
      carrier: HEADLESS,
    });
    assert.equal(out.dest, out.seeded, 'a contextless carrier was appended');
    assert.equal(out.queueLeft.trim(), '', 'the marker was not consumed');
    const rows = (await logRows()).filter((r) => r.task_id === T);
    const refused = rows.filter((r) => r.message === M_REFUSED);
    assert.equal(refused.length, 1);
    assert.equal(refused[0].conversation_id, 'vi-c0c0c0c0c001');
    assert.equal(refused[0].steerMode, 'interrupt');
    const gu = rows.filter(gaveUp);
    assert.equal(gu.length, 1);
    assert.equal(gu[0].selfHealed, false);
    assert.equal(rows.filter((r) => r.message === M_APPENDED).length, 0);
  });

  it('SF2: a briefed continuation is appended (control)', async () => {
    const T = 'vi-c0c0c0c0c002';
    const out = await run({
      taskId: T,
      qId: 'rq-sf2sf2sf2sf2',
      conversationId: 'vi-c0c0c0c0c001',
      extra: { continuation_has_history: true },
      carrier: BRIEFED,
    });
    assert.match(out.dest, /Conversation so far/);
    const rows = (await logRows()).filter((r) => r.task_id === T && r.q_id === 'rq-sf2sf2sf2sf2');
    assert.equal(rows.filter((r) => r.message === M_APPENDED).length, 1);
  });

  it('SF3: a pending destination line means delivered — no append, skip row, no gave-up', async () => {
    const T = 'vi-c0c0c0c0c003';
    const pending = JSON.stringify({
      q_id: 'rq-pend00000001',
      ts: new Date().toISOString(),
      task_id: T,
      tenant_id: 't',
      chat_id: -100123,
      thread_id: 5,
      text: 'pending',
      ref_id: 's-pend00000001',
      kind: 'steer',
    });
    const out = await run({
      taskId: T,
      qId: 'rq-sf3sf3sf3sf3',
      conversationId: T,
      extra: { continuation_has_history: false },
      carrier: HEADLESS,
      extraDestLines: [pending],
    });
    assert.equal(out.dest, out.seeded);
    assert.equal(out.queueLeft.trim(), '');
    const rows = (await logRows()).filter((r) => r.task_id === T && r.q_id === 'rq-sf3sf3sf3sf3');
    const skip = rows.filter((r) => r.message === M_SKIPPED);
    assert.equal(skip.length, 1);
    assert.equal(skip[0].reason, 'dest-line-pending');
    assert.equal(skip[0].destHadTaskLine, true);
    assert.deepEqual(skip[0].destTaskLineKinds, ['steer']);
    assert.equal(rows.filter(gaveUp).length, 0);
  });

  it('SF4: a ledger re-delivery means delivered — no append, skip row, no gave-up', async () => {
    const T = 'vi-c0c0c0c0c004';
    const out = await run({
      taskId: T,
      qId: 'rq-sf4sf4sf4sf4',
      conversationId: T,
      extra: { continuation_has_history: false, redelivered_since_routed: true },
      carrier: HEADLESS,
    });
    assert.equal(out.dest, out.seeded);
    const rows = (await logRows()).filter((r) => r.task_id === T && r.q_id === 'rq-sf4sf4sf4sf4');
    const skip = rows.filter((r) => r.message === M_SKIPPED);
    assert.equal(skip.length, 1);
    assert.equal(skip[0].reason, 'redelivered-since-routed');
    assert.equal(rows.filter(gaveUp).length, 0);
  });
});

describe('ledger reader: continuation_has_history + redelivered_since_routed (WP-S1p)', () => {
  const lp = () => join(HOME, 'voice-inbox', 'ledger.sqlite');
  const T1 = 'vi-d0d0d0d0d001';
  const T2 = 'vi-d0d0d0d0d002';
  const ROUTED = '2026-11-10T07:39:09.658Z';

  function build(events: Array<[string, string, string]>, opts: { withSecond?: boolean; withEvents?: boolean } = {}): void {
    mkdirSync(join(HOME, 'voice-inbox'), { recursive: true });
    rmSync(lp(), { force: true });
    const db = new Database(lp());
    db.exec(
      'CREATE TABLE tasks(task_id TEXT PRIMARY KEY, tenant_id TEXT, routed_to TEXT, request_text TEXT, conversation_id TEXT, device_os TEXT, device_install TEXT, device_timezone TEXT, device_locale TEXT, steer_mode TEXT)'
    );
    const ins = db.prepare('INSERT INTO tasks (task_id, tenant_id, routed_to, request_text, conversation_id) VALUES (?,?,?,?,?)');
    ins.run(T1, 't', '-100123_5', 'x', T1);
    if (opts.withSecond !== false) ins.run(T2, 't', '-100123_5', 'y', T1);
    if (opts.withEvents !== false) {
      db.exec(
        'CREATE TABLE events(event_id INTEGER PRIMARY KEY, task_id TEXT, tenant_id TEXT, kind TEXT, ts TEXT, payload_json TEXT)'
      );
      const ev = db.prepare('INSERT INTO events (task_id, tenant_id, kind, ts, payload_json) VALUES (?,?,?,?,?)');
      ev.run(T2, 't', 'task.routed', ROUTED, '{}');
      for (const [k, ts, p] of events) ev.run(T2, 't', k, ts, p);
    }
    db.close();
  }
  const f = (id: string) => ledger.voiceInboxTaskRow(id) as unknown as Record<string, unknown> | null;

  it('SF5: the real reader computes both fields across (a)-(f)', () => {
    build([['task.progress', '2026-11-10T07:46:23.794Z', '{"landed": true}']]);
    let r = f(T2);
    assert.ok(r);
    assert.equal(r!.redelivered_since_routed, true, '(a) landed');
    assert.equal(r!.continuation_has_history, true, '(a) history');
    build([['task.rerouted', '2026-11-10T07:46:14.000Z', '{"from":"x","to":"x"}']]);
    assert.equal(f(T2)!.redelivered_since_routed, true, '(b) rerouted');
    build([['task.progress', '2026-11-10T07:30:00.000Z', '{"turn_group":"rq:rq-1"}']]);
    assert.equal(f(T2)!.redelivered_since_routed, false, '(c) before routed');
    build([['task.progress', '2026-11-10T07:50:00.000Z', 'not json']]);
    r = f(T2);
    assert.ok(r, '(d) row still returned');
    assert.equal(r!.redelivered_since_routed, false, '(d) bad json');
    build([], { withSecond: false });
    assert.equal(f(T1)!.continuation_has_history, false, '(e) no other turns');
    build([], { withEvents: false });
    r = f(T2);
    assert.ok(r, '(f) row still returned');
    assert.equal(r!.redelivered_since_routed, false, '(f) no events table');
  });
});
