import './test-env-guard.js';
import { describe, it, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  cancelOneThread,
  cancelQueuedRecords,
  claimThreadStarts,
  configureThreadStore,
  appendVoiceTaskIds,
  createThread,
  dropRunningThreads,
  getThread,
  selectThreadClaims,
  updateThread,
  _clearThreadsForTest,
  _resetThreadStoreConfigForTest,
  _setStoreDirForTest,
  threadStoreConfig,
} from '../src/lib/lane-engine/thread-store.js';
import type { ThreadRecord } from '../src/lib/lane-engine/thread-store.js';

// Unified routing brain phase D, WP-D2a (spec §4.2). Fixtures per §1: synthetic
// chat `-1001234567890`, thread `5001`, pwa key `0_5`, task ids `vi-<12hex>`.

const TG_KEY = '-1001234567890_5001';
const PWA_KEY = '0_5';

function pwaConfig(dir: string): void {
  configureThreadStore({
    channel: 'pwa',
    rootDir: () => dir,
    maxGoalChars: 1_000_000,
    maxVoiceTaskIds: 200,
    emitTopicEvents: false,
  });
}

describe('lane thread store (phase D)', () => {
  let home: string;

  beforeEach(() => {
    home = mkdtempSync(join(tmpdir(), 'lane-thread-store-'));
    process.env.PA_HOME = join(home, 'pa-home');
    mkdirSync(join(home, 'pa-home'), { recursive: true });
    _resetThreadStoreConfigForTest();
    _setStoreDirForTest(join(home, 'tg'));
    _clearThreadsForTest();
  });

  afterEach(() => {
    _setStoreDirForTest(undefined);
    _resetThreadStoreConfigForTest();
    _clearThreadsForTest();
    delete process.env.PA_HOME;
    rmSync(home, { recursive: true, force: true });
  });

  it('S1: telegram defaults — config values, file under the store dir, no channel stamp', async () => {
    const cfg = threadStoreConfig();
    assert.equal(cfg.channel, 'telegram');
    assert.equal(cfg.maxGoalChars, 4000);
    assert.equal(cfg.maxVoiceTaskIds, 5);
    const res = await createThread(TG_KEY, { title: 't', goal: 'g', workdir: home });
    assert.ok(res.ok, `createThread failed: ${res.ok ? '' : res.reason}`);
    if (!res.ok) return;
    assert.equal(existsSync(join(home, 'tg', `${TG_KEY}.json`)), true);
    assert.equal('channel' in res.thread, false);
  });

  it('S2: pwa channel — big goal, 7 voice task ids kept, own root dir', async () => {
    pwaConfig(join(home, 'pwa'));
    const seven = [
      'vi-000000000001', 'vi-000000000002', 'vi-000000000003', 'vi-000000000004',
      'vi-000000000005', 'vi-000000000006', 'vi-000000000007',
    ];
    assert.equal(seven.length, 7);
    const res = await createThread(PWA_KEY, {
      title: 't', goal: 'x'.repeat(5000), workdir: home, voiceTaskIds: seven,
    });
    assert.ok(res.ok, `createThread failed: ${res.ok ? '' : res.reason}`);
    if (!res.ok) return;
    assert.equal(res.thread.channel, 'pwa');
    assert.equal(res.thread.voiceTaskIds?.length, 7);
    assert.equal(existsSync(join(home, 'pwa', `${PWA_KEY}.json`)), true);
  });

  it('S3: telegram default rejects a 5000-char goal with the pinned reason', async () => {
    const res = await createThread(TG_KEY, { title: 't', goal: 'x'.repeat(5000), workdir: home });
    assert.deepEqual(res, { ok: false, reason: 'goal must be 1..4000 chars' });
  });

  it('S4: startQueued parks the record on an empty store', async () => {
    const res = await createThread(TG_KEY, { title: 't', goal: 'g', workdir: home, startQueued: true });
    assert.ok(res.ok, `createThread failed: ${res.ok ? '' : res.reason}`);
    if (!res.ok) return;
    assert.equal(res.thread.status, 'queued');
  });

  it('S5: conversationId shape-checked; pwa fields stored as an equal but distinct object', async () => {
    const pwaFields = { qId: 'rq-1', steer: 'deadline' as const };
    const kept = await createThread(TG_KEY, {
      title: 't1', goal: 'g1', workdir: home,
      conversationId: 'vi-0123456789ab', pwa: pwaFields,
    });
    assert.ok(kept.ok);
    if (!kept.ok) return;
    assert.equal(kept.thread.conversationId, 'vi-0123456789ab');
    assert.deepEqual(kept.thread.pwa, pwaFields);
    assert.notEqual(kept.thread.pwa, pwaFields);
    const dropped = await createThread(TG_KEY, {
      title: 't2', goal: 'g2', workdir: home, conversationId: 'bogus',
    });
    assert.ok(dropped.ok);
    if (!dropped.ok) return;
    assert.equal('conversationId' in dropped.thread, false);
  });

  it('S6: chat records are cap-exempt; work records still queue behind a full store', async () => {
    const now = new Date().toISOString();
    const seeded: Record<string, unknown> = {};
    for (let i = 1; i <= 10; i++) {
      seeded[`t-${i}`] = {
        id: `t-${i}`, n: i, title: `seed ${i}`, goal: `goal ${i}`, status: 'running',
        createdAt: now, updatedAt: now, workdir: home, runSeq: 0, attempts: 0,
        pendingInput: [],
      };
    }
    mkdirSync(join(home, 'tg'), { recursive: true });
    writeFileSync(join(home, 'tg', `${TG_KEY}.json`), JSON.stringify(seeded), 'utf8');
    const chat = await createThread(TG_KEY, { title: 'chat', goal: 'c', workdir: home, lane: 'chat' });
    assert.ok(chat.ok, `chat create failed: ${chat.ok ? '' : chat.reason}`);
    if (!chat.ok) return;
    assert.equal(chat.thread.status, 'running');
    assert.equal(chat.thread.lane, 'chat');
    const work = await createThread(TG_KEY, { title: 'work', goal: 'w', workdir: home });
    assert.ok(work.ok, `work create failed: ${work.ok ? '' : work.reason}`);
    if (!work.ok) return;
    assert.equal(work.thread.status, 'queued');
  });

  it('S7: pwa cancel writes no topic events', async () => {
    pwaConfig(join(home, 'pwa'));
    const res = await createThread(PWA_KEY, { title: 't', goal: 'g', workdir: home });
    assert.ok(res.ok, `createThread failed: ${res.ok ? '' : res.reason}`);
    if (!res.ok) return;
    assert.equal(res.thread.status, 'running');
    const cancelled = await cancelOneThread(PWA_KEY, res.thread.id);
    assert.equal(cancelled, true);
    assert.equal(existsSync(join(home, 'pa-home', 'topic-events')), false);
  });

  // ---- WP-D2b (spec §4.3): the pure claim selection and the migration ops ----

  const C1 = 'vi-0000000000c1';
  const C2 = 'vi-0000000000c2';
  /** S11's fold composition (AI-480 batch-recovery format): header, one task
   *  block per queued turn (no sessions on these fixtures — no resume
   *  pointers), then the per-task recovery contract. */
  const BATCHED_2 =
    '[Batched: 2 messages, in the order they were sent]\n\n' +
    '[Queued task 1 — vi-000000000001]\nb\n\n' +
    '[Queued task 2 — vi-000000000002]\ne\n\n' +
    'Run independent tasks as parallel subagents; run tasks that share state in order.\n\n' +
    'These 2 messages are ONE turn: your answer must address EVERY one of them, in the order they were sent. ' +
    'Post progress against each task id as you work. ' +
    'When the answer is final, close the turn ONCE with ' +
    '`task_complete.py --task vi-000000000001 --summary <the one answer> --short <its verdict> --covers vi-000000000002` — ' +
    'pass --covers for every message your answer addresses (or --covers-all), and --uncovered <id> for any it does not address, which then stays open for its own answer; ' +
    'the close is refused, with nothing written, while a message is neither. ' +
    'That single call also closes vi-000000000002; ' +
    'do not run task_complete.py for them separately.';

  function rec(n: number, status: ThreadRecord['status'], extra: Partial<ThreadRecord> = {}): ThreadRecord {
    const now = new Date().toISOString();
    return {
      id: `t-${n}`,
      n,
      title: 't',
      goal: `g${n}`,
      status,
      createdAt: now,
      updatedAt: now,
      workdir: home,
      runSeq: 0,
      attempts: 0,
      pendingInput: [],
      ...extra,
    };
  }

  function asMap(recs: ThreadRecord[]): Map<string, ThreadRecord> {
    return new Map(recs.map((r) => [r.id, r]));
  }

  function seedStore(dir: string, key: string, recs: ThreadRecord[]): void {
    mkdirSync(dir, { recursive: true });
    const obj: Record<string, ThreadRecord> = {};
    for (const r of recs) obj[r.id] = r;
    writeFileSync(join(dir, `${key}.json`), JSON.stringify(obj, null, 2), 'utf8');
  }

  /** Ten seeded running work records — the cap-exemption fixture (S9). */
  function tenRunning(): ThreadRecord[] {
    return Array.from({ length: 10 }, (_, i) => rec(i + 1, 'running'));
  }

  /** S11's map, rebuilt fresh per case (selectThreadClaims mutates it). */
  function s11Map(): Map<string, ThreadRecord> {
    return asMap([
      rec(2, 'queued', { conversationId: C1, goal: 'b', voiceTaskIds: ['vi-000000000001'], pwa: { decision: { a: 1 } } }),
      rec(3, 'queued', { goal: 'd' }),
      rec(4, 'queued', { conversationId: C1, goal: 'e', voiceTaskIds: ['vi-000000000002'] }),
    ]);
  }

  it('S8: the work-record cap admits exactly one more startable record', () => {
    const map = asMap([rec(1, 'running'), rec(2, 'queued'), rec(3, 'queued'), rec(4, 'queued')]);
    const sel = selectThreadClaims(map, { maxRunning: 2, serial: false, nowMs: Date.now() });
    assert.deepEqual(sel.claimed.map((r) => r.id), ['t-2']);
    assert.equal(map.get('t-3')?.status, 'queued');
    assert.equal(map.get('t-4')?.status, 'queued');
    assert.deepEqual(sel.folded, []);
  });

  it('S9: a chat record is cap-exempt but only with pending input; work records wait at the cap', () => {
    const withInput = asMap([...tenRunning(), rec(11, 'queued'), rec(12, 'queued', { lane: 'chat', pendingInput: ['hi'] })]);
    const sel = selectThreadClaims(withInput, { maxRunning: 10, serial: false, nowMs: Date.now() });
    assert.deepEqual(sel.claimed.map((r) => r.id), ['t-12']);
    const idle = asMap([...tenRunning(), rec(11, 'queued'), rec(12, 'queued', { lane: 'chat', pendingInput: [] })]);
    const sel2 = selectThreadClaims(idle, { maxRunning: 10, serial: false, nowMs: Date.now() });
    assert.deepEqual(sel2.claimed.map((r) => r.id), []);
  });

  it('S10: a conversation with a running record blocks its queued rows; a free one claims', () => {
    const map = asMap([
      rec(1, 'running', { conversationId: C1 }),
      rec(2, 'queued', { conversationId: C1 }),
      rec(3, 'queued', { conversationId: C2 }),
      rec(4, 'queued', { conversationId: C1 }),
    ]);
    const sel = selectThreadClaims(map, { maxRunning: 10, serial: true, nowMs: Date.now() });
    assert.deepEqual(sel.claimed.map((r) => r.id), ['t-3']);
    assert.deepEqual(sel.folded, []);
  });

  it('S11: a serial claim folds its conversation siblings and drops the per-row brain carry', () => {
    const map = s11Map();
    const sel = selectThreadClaims(map, { maxRunning: 10, serial: true, nowMs: Date.now() });
    assert.deepEqual(sel.claimed.map((r) => r.id), ['t-2', 't-3']);
    assert.equal(map.get('t-2')?.goal, BATCHED_2);
    assert.deepEqual(map.get('t-2')?.voiceTaskIds, ['vi-000000000001', 'vi-000000000002']);
    assert.equal('decision' in (map.get('t-2')?.pwa ?? {}), false);
    assert.equal(map.get('t-4')?.status, 'cancelled');
    assert.equal(map.get('t-4')?.lastError, 'folded into t-2');
    assert.deepEqual(sel.folded, [{ id: 't-4', into: 't-2' }]);
  });

  it('S12: without serial the same records claim one by one and keep their own goals', () => {
    const map = s11Map();
    const sel = selectThreadClaims(map, { maxRunning: 10, serial: false, nowMs: Date.now() });
    assert.deepEqual(sel.claimed.map((r) => r.id), ['t-2', 't-3', 't-4']);
    assert.equal(map.get('t-2')?.goal, 'b');
    assert.deepEqual(sel.folded, []);
  });

  it('S13: the locked serial claim persists both the fold and the claim', async () => {
    pwaConfig(join(home, 'pwa'));
    seedStore(join(home, 'pwa'), PWA_KEY, [...s11Map().values()]);
    const claimed = await claimThreadStarts(PWA_KEY, { serial: true });
    assert.deepEqual(claimed.map((r) => r.id), ['t-2', 't-3']);
    const foldedRow = await getThread(PWA_KEY, 't-4');
    assert.equal(foldedRow?.status, 'cancelled');
    assert.equal(foldedRow?.lastError, 'folded into t-2');
    assert.equal((await getThread(PWA_KEY, 't-2'))?.status, 'running');
  });

  // ---- Wake-arm batch recovery (operator design ruling 2026-10-17, AI-480) ----

  it('S17: a same-conversation batch with no stored conversationId folds into ONE claimed turn (not two lane threads)', () => {
    // The AI-480 incident shape: inbox-lane records store no conversationId
    // (the continuation-only exclusion), so the stored-id fold never fired and
    // two queued turns of ONE conversation claimed as parallel lane threads.
    const map = asMap([
      rec(2, 'queued', { goal: 'resume from where you stopped', voiceTaskIds: ['vi-0000000000a1'] }),
      rec(3, 'queued', { goal: 'resume from where you stopped too', voiceTaskIds: ['vi-0000000000a2'] }),
      rec(4, 'queued', { goal: 'unrelated conversation', voiceTaskIds: ['vi-0000000000a3'] }),
    ]);
    const sel = selectThreadClaims(map, {
      maxRunning: 10,
      serial: true,
      nowMs: Date.now(),
      conversationKeyFor: (r) => (r.voiceTaskIds?.[0] === 'vi-0000000000a3' ? C2 : C1),
    });
    // ONE claimed record covering BOTH task ids; the sibling folded into it.
    assert.deepEqual(sel.claimed.map((r) => r.id), ['t-2', 't-4']);
    assert.deepEqual(sel.folded, [{ id: 't-3', into: 't-2' }]);
    assert.equal(map.get('t-2')?.status, 'running');
    assert.deepEqual(map.get('t-2')?.voiceTaskIds, ['vi-0000000000a1', 'vi-0000000000a2']);
    assert.equal(map.get('t-3')?.status, 'cancelled');
    assert.equal(map.get('t-3')?.lastError, 'folded into t-2');
  });

  it('S18: the persisted resolver fold covers both task ids through the locked claim', async () => {
    pwaConfig(join(home, 'pwa'));
    seedStore(join(home, 'pwa'), PWA_KEY, [
      rec(2, 'queued', { goal: 'g2', voiceTaskIds: ['vi-0000000000b1'] }),
      rec(3, 'queued', { goal: 'g3', voiceTaskIds: ['vi-0000000000b2'] }),
    ]);
    const claimed = await claimThreadStarts(PWA_KEY, {
      serial: true,
      conversationKeyFor: (r) => (r.voiceTaskIds?.[0] === 'vi-0000000000b1' ? C1 : C1),
    });
    assert.deepEqual(claimed.map((r) => r.id), ['t-2']);
    const head = await getThread(PWA_KEY, 't-2');
    assert.equal(head?.status, 'running');
    assert.deepEqual(head?.voiceTaskIds, ['vi-0000000000b1', 'vi-0000000000b2']);
    assert.equal((await getThread(PWA_KEY, 't-3'))?.status, 'cancelled');
  });

  it('S19: a session-bearing folded task carries its resume pointer; a sessionless one does not', () => {
    const map = asMap([
      rec(2, 'queued', { goal: 'first', voiceTaskIds: ['vi-0000000000c1'], session: { session_id: 'sess-1234', worker: 'claude', started_at: new Date().toISOString() } }),
      rec(3, 'queued', { goal: 'second', voiceTaskIds: ['vi-0000000000c2'] }),
    ]);
    const sel = selectThreadClaims(map, {
      maxRunning: 10,
      serial: true,
      nowMs: Date.now(),
      conversationKeyFor: () => C1,
    });
    assert.deepEqual(sel.claimed.map((r) => r.id), ['t-2']);
    const goal = map.get('t-2')?.goal ?? '';
    assert.match(goal, /^\[Batched: 2 messages, in the order they were sent\]\n\n/);
    assert.match(goal, /\[Queued task 1 — vi-0000000000c1\]\nfirst\n\(Recovery: this task's earlier run was captured mid-work as CLI session sess-1234 \(claude\) — if its work was already underway, resume that run as a child session \(claude --resume sess-1234 "..."\) instead of starting over\.\)/);
    assert.match(goal, /\[Queued task 2 — vi-0000000000c2\]\nsecond\n/);
    // ONE-turn contract (ruling items 2-3): ONE answer for the whole batch,
    // closed by ONE task_complete call.
    assert.match(goal, /your answer must address EVERY one of them/);
    assert.match(goal, /task_complete\.py --task vi-0000000000c1 --summary <the one answer>/);
    // The worker decides parallel vs sequential by reading the tasks (ruling item 1).
    assert.match(goal, /Run independent tasks as parallel subagents; run tasks that share state in order\./);
  });

  it('S20: cross-conversation batches keep the per-conversation fan-out; a resolver throw never folds', () => {
    // Two conversations on one lane: each queued turn still claims as its own
    // turn (the ruling keeps today's behavior for cross-conversation batches).
    const map = asMap([
      rec(2, 'queued', { goal: 'g2', voiceTaskIds: ['vi-0000000000d1'] }),
      rec(3, 'queued', { goal: 'g3', voiceTaskIds: ['vi-0000000000d2'] }),
    ]);
    const sel = selectThreadClaims(map, {
      maxRunning: 10,
      serial: true,
      nowMs: Date.now(),
      conversationKeyFor: (r) => (r.voiceTaskIds?.[0] === 'vi-0000000000d1' ? C1 : C2),
    });
    assert.deepEqual(sel.claimed.map((r) => r.id), ['t-2', 't-3']);
    assert.equal(map.get('t-2')?.goal, 'g2');
    assert.equal(map.get('t-3')?.goal, 'g3');
    assert.deepEqual(sel.folded, []);
    // A throwing resolver is fail-open: no fold, both claim, byte-identical.
    const throwing = selectThreadClaims(asMap([
      rec(2, 'queued', { goal: 'g2', voiceTaskIds: ['vi-0000000000d1'] }),
      rec(3, 'queued', { goal: 'g3', voiceTaskIds: ['vi-0000000000d2'] }),
    ]), {
      maxRunning: 10,
      serial: true,
      nowMs: Date.now(),
      conversationKeyFor: () => {
        throw new Error('ledger hiccup');
      },
    });
    assert.deepEqual(throwing.claimed.map((r) => r.id), ['t-2', 't-3']);
    assert.deepEqual(throwing.folded, []);
  });

  it('S21: the resolver is consulted only for records without a stored id; same-conversation records unify; running rows hold their siblings', () => {
    // The resolver NEVER sees a record that carries its own stored
    // conversationId (a stored id always wins), and a stored id + a resolved
    // id of the SAME conversation fold into ONE turn — one conversation, one
    // live turn, however each record's conversation was derived.
    const asked: string[] = [];
    const map = asMap([
      rec(2, 'queued', { goal: 'g2', conversationId: C1, voiceTaskIds: ['vi-0000000000e1'] }),
      rec(3, 'queued', { goal: 'g3', voiceTaskIds: ['vi-0000000000e2'] }),
    ]);
    const sel = selectThreadClaims(map, {
      maxRunning: 10,
      serial: true,
      nowMs: Date.now(),
      conversationKeyFor: (r) => {
        asked.push(r.id);
        return C1;
      },
    });
    assert.deepEqual(asked, ['t-3']);
    assert.deepEqual(sel.claimed.map((r) => r.id), ['t-2']);
    assert.deepEqual(sel.folded, [{ id: 't-3', into: 't-2' }]);
    // A RUNNING record resolved into the same conversation holds its queued
    // sibling (one live task per conversation, the ruling's premise).
    const busyMap = asMap([
      rec(1, 'running', { voiceTaskIds: ['vi-0000000000e9'] }),
      rec(2, 'queued', { goal: 'g2', voiceTaskIds: ['vi-0000000000e1'] }),
    ]);
    const held = selectThreadClaims(busyMap, {
      maxRunning: 10,
      serial: true,
      nowMs: Date.now(),
      conversationKeyFor: () => C1,
    });
    assert.deepEqual(held.claimed.map((r) => r.id), []);
    assert.equal(busyMap.get('t-2')?.status, 'queued');
  });

  it('S14: dropRunningThreads flips running rows only, with the restart-dropped reason', async () => {
    pwaConfig(join(home, 'pwa'));
    seedStore(join(home, 'pwa'), PWA_KEY, [rec(1, 'running'), rec(2, 'queued')]);
    const dropped = await dropRunningThreads(PWA_KEY, 'r');
    assert.deepEqual(dropped.map((r) => r.id), ['t-1']);
    const droppedRow = await getThread(PWA_KEY, 't-1');
    assert.equal(droppedRow?.status, 'cancelled');
    assert.equal(droppedRow?.lastError, 'restart-dropped: r');
    assert.equal((await getThread(PWA_KEY, 't-2'))?.status, 'queued');
  });

  it('S16: cancelQueuedRecords flips queued rows only', async () => {
    pwaConfig(join(home, 'pwa'));
    seedStore(join(home, 'pwa'), PWA_KEY, [
      rec(3, 'queued'),
      rec(2, 'queued'),
      rec(4, 'running'),
      rec(5, 'queued', { lane: 'chat' }),
    ]);
    const flipped = await cancelQueuedRecords(PWA_KEY, ['t-2', 't-4'], 'x');
    assert.equal(flipped, 1);
    const flippedRow = await getThread(PWA_KEY, 't-2');
    assert.equal(flippedRow?.status, 'cancelled');
    assert.equal(flippedRow?.lastError, 'x');
    assert.equal((await getThread(PWA_KEY, 't-4'))?.status, 'running');
  });

  it('appendVoiceTaskIds unions onto the CURRENT record: a concurrent id survives, order kept, dupes/invalid skipped', async () => {
    const A = 'vi-aaaaaaaaaaaa', B = 'vi-bbbbbbbbbbbb', C = 'vi-cccccccccccc';
    const created = await createThread(TG_KEY, { title: 't', goal: 'g', workdir: 'C:/w', voiceTaskIds: [A] });
    assert.equal(created.ok, true);
    if (!created.ok) return;
    // Stale copy read BEFORE a concurrent writer lands B.
    const stale = await getThread(TG_KEY, created.thread.id);
    await updateThread(TG_KEY, created.thread.id, { voiceTaskIds: [A, B] });
    const out = await appendVoiceTaskIds(TG_KEY, created.thread.id, [C, A, 'not-an-id']);
    assert.deepEqual(out, [A, B, C]);
    assert.deepEqual((await getThread(TG_KEY, created.thread.id))?.voiceTaskIds, [A, B, C]);
    assert.deepEqual(stale?.voiceTaskIds, [A], 'the stale copy is what a read-modify-write would have used');
    // Nothing new: no rewrite, same list back.
    assert.deepEqual(await appendVoiceTaskIds(TG_KEY, created.thread.id, [B]), [A, B, C]);
    // newFirst puts new ids at the head.
    assert.deepEqual(await appendVoiceTaskIds(TG_KEY, created.thread.id, ['vi-eeeeeeeeeeee'], { newFirst: true }), ['vi-eeeeeeeeeeee', A, B, C]);
    // Unknown record.
    assert.equal(await appendVoiceTaskIds(TG_KEY, 't-999', [A]), undefined);
  });

  it('appendVoiceTaskIds cap never drops the NEW id: tail-append evicts the oldest head id, newFirst evicts the tail', async () => {
    const A = 'vi-aaaaaaaaaaaa', B = 'vi-bbbbbbbbbbbb', C = 'vi-cccccccccccc', D = 'vi-dddddddddddd', E = 'vi-eeeeeeeeeeee';
    const created = await createThread(TG_KEY, { title: 't', goal: 'g', workdir: 'C:/w', voiceTaskIds: [A, B, C] });
    if (!created.ok) throw new Error('create failed');
    assert.deepEqual(await appendVoiceTaskIds(TG_KEY, created.thread.id, [D], { cap: 3 }), [B, C, D]);
    assert.deepEqual((await getThread(TG_KEY, created.thread.id))?.voiceTaskIds, [B, C, D]);
    assert.deepEqual(await appendVoiceTaskIds(TG_KEY, created.thread.id, [E], { cap: 3, newFirst: true }), [E, B, C]);
    assert.deepEqual((await getThread(TG_KEY, created.thread.id))?.voiceTaskIds, [E, B, C]);
  });

  it('appendVoiceTaskIds: two parallel appends both land (serialized under the key lock)', async () => {
    const A = 'vi-aaaaaaaaaaaa', B = 'vi-bbbbbbbbbbbb', C = 'vi-cccccccccccc';
    const created = await createThread(TG_KEY, { title: 't', goal: 'g', workdir: 'C:/w', voiceTaskIds: [A] });
    if (!created.ok) throw new Error('create failed');
    await Promise.all([
      appendVoiceTaskIds(TG_KEY, created.thread.id, [B]),
      appendVoiceTaskIds(TG_KEY, created.thread.id, [C]),
    ]);
    const ids = (await getThread(TG_KEY, created.thread.id))?.voiceTaskIds ?? [];
    assert.deepEqual([...ids].sort(), [A, B, C]);
  });
});
