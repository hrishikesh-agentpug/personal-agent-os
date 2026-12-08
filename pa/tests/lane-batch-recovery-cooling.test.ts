/**
 * Full WP2c contract (moved here from pa/CLAUDE.md to stay inside its size budget).
 *
 * A captured session whose worker carries an active bench is never resumed. Four gated arms:
 *  1. decide-time wake — `decideLaneContinuation` fact `sessionWorkerCooling` (optional; the caller
 *     `continueLaneConversation` resolves it fail-open via isWorkerCoolingDown) → spawn reason
 *     'worker-cooling', ordered AFTER the cli-changed guard and BEFORE brainResume (a bench is an
 *     availability fact: it outranks the brain's fresh answer and loses to a live fence);
 *  2. vi dispatch-time attach — lane-executor.ts `validSessions` drops a benched session from the
 *     resume-args attach set (the entry stays in the prompt's reading list);
 *  3. restart-adoption composition — `redispatchLaneRecord` consults the same seam and forks a
 *     benched worker's successor to the fresh goal with no worker pin (its successor has no
 *     `session`, so the two gates above never see it);
 *  4. claim-time batch recovery — `composeBatchRecoveryGoal` stays PURE/sync and takes
 *     `coolingSessionWorkers`, resolved by `claimThreadStarts` through a LAZY dynamic import of
 *     rate-limits (thread-store gains no module-cycle edge); a benched record's task block
 *     survives, only its child-resume pointer is withheld.
 * Byte-identical whenever no bench exists (S19's composed-goal pin holds). Residual: these gates
 * stop NEW pointers only — a goal text already composed with a resume pointer replays it.
 * Pins: WC1–WC3 (pa lane-continuation-cooling), RC1–RC3 + RA-C1/C2 (vi), BR-C1–C3 (here).
 */
// WP2c F2 (2026-12-07, verifier pass) — the LAST resume-pointer composition
// site: claim-time batch recovery (AI-480 wake arm). composeBatchRecoveryGoal
// baked the SAME "resume that run as a child session (<worker> --resume <id>
// …)" pointer into the batch goal with no bench consult — a grouped record
// whose captured session's worker is benched re-drove a quota-dead CLI.
//
//   BR-C3 (caller, red-first): claimThreadStarts resolves the bench with the
//        SAME fail-open consult (lazy dynamic import of rate-limits —
//        thread-store.ts gains no module-cycle edge), and a benched session
//        contributes NO resume pointer to the composed batch goal; with no
//        bench the composed goal is byte-identical to today's (S19's pin).
//   BR-C1 (pure composition, added with the fix): the benched record's block
//        loses ONLY its pointer; a healthy sibling's block keeps its own.
//   BR-C2 (byte-identity, added with the fix): absent or empty fact → both
//        pointers, exactly today's shape.
//
// The composition itself stays PURE and sync — the consult is resolved by the
// async caller (claimThreadStarts) and rides ThreadClaimOptions; direct
// callers that pass no fact get today's behavior byte-identically.
// Harness idioms are lane-thread-store.test.ts's (pwaConfig + seedStore).
import './test-env-guard.js';
import { describe, it, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  claimThreadStarts,
  composeBatchRecoveryGoal,
  selectThreadClaims,
  getThread,
  _clearThreadsForTest,
  _resetThreadStoreConfigForTest,
  _setStoreDirForTest,
  configureThreadStore,
  type ThreadRecord,
} from '../src/lib/lane-engine/thread-store.js';
import { recordRateLimit, isWorkerCoolingDown, clearRateLimitCache } from '../src/rate-limits.js';

const PWA_KEY = '0_5';
const C1 = 'conv-batch-cool';
const SESSION_ID = 'sess-batch-cool-1';

function pwaConfig(dir: string): void {
  configureThreadStore({
    channel: 'pwa',
    rootDir: () => dir,
    maxGoalChars: 1_000_000,
    maxVoiceTaskIds: 200,
    emitTopicEvents: false,
  });
}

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
    workdir: '/tmp/nowhere',
    runSeq: 0,
    attempts: 0,
    pendingInput: [],
    ...extra,
  };
}

function seedStore(dir: string, key: string, recs: ThreadRecord[]): void {
  mkdirSync(dir, { recursive: true });
  const obj: Record<string, ThreadRecord> = {};
  for (const r of recs) obj[r.id] = r;
  writeFileSync(join(dir, `${key}.json`), JSON.stringify(obj, null, 2), 'utf8');
}

describe('batch recovery consults worker availability (WP2c F2, caller)', () => {
  let home: string;

  beforeEach(() => {
    home = mkdtempSync(join(tmpdir(), 'lane-batch-cool-'));
    process.env.PA_HOME = join(home, 'pa-home');
    mkdirSync(join(home, 'pa-home'), { recursive: true });
    clearRateLimitCache();
    _resetThreadStoreConfigForTest();
    _setStoreDirForTest(join(home, 'pwa'));
    _clearThreadsForTest();
    pwaConfig(join(home, 'pwa'));
  });

  afterEach(async () => {
    clearRateLimitCache();
    _setStoreDirForTest(undefined);
    _resetThreadStoreConfigForTest();
    _clearThreadsForTest();
    delete process.env.PA_HOME;
    rmSync(home, { recursive: true, force: true });
  });

  it('BR-C3: an actively benched session worker contributes NO resume pointer to the composed batch goal', async () => {
    await recordRateLimit('claude', 60, '[usage-limit-session] BR-C fixture — active bench', 'usage-limit-session');
    assert.equal(await isWorkerCoolingDown('claude'), true, 'fixture sanity: the bench is active');
    seedStore(join(home, 'pwa'), PWA_KEY, [
      rec(2, 'queued', {
        goal: 'first',
        voiceTaskIds: ['vi-0000000000e1'],
        session: { session_id: SESSION_ID, worker: 'claude', started_at: new Date().toISOString() },
      }),
      rec(3, 'queued', { goal: 'second', voiceTaskIds: ['vi-0000000000e2'] }),
    ]);

    const claimed = await claimThreadStarts(PWA_KEY, {
      serial: true,
      conversationKeyFor: () => C1,
    });
    assert.deepEqual(claimed.map((r) => r.id), ['t-2'], 'the batch still folds into ONE claimed turn');
    const goal = (await getThread(PWA_KEY, 't-2'))?.goal ?? '';
    assert.ok(!goal.includes(`--resume ${SESSION_ID}`), `no --resume instruction for the benched worker, got: ${goal.slice(0, 300)}`);
    assert.ok(!goal.includes('resume that run as a child session'), 'no child-session resume pointer at all');
    assert.ok(goal.includes('[Queued task 1 — vi-0000000000e1]'), 'the benched record still contributes its task block');
    assert.ok(goal.includes('first'), 'its goal survives');
    assert.ok(goal.includes('second'), 'the sibling block survives');
  });

  it('BR-C3 (byte-identity guard): with no bench the composed goal keeps today\'s pointer', async () => {
    assert.equal(await isWorkerCoolingDown('claude'), false, 'fixture sanity: no bench');
    const session = { session_id: SESSION_ID, worker: 'claude', started_at: new Date().toISOString() };
    seedStore(join(home, 'pwa'), PWA_KEY, [
      rec(2, 'queued', { goal: 'first', voiceTaskIds: ['vi-0000000000f1'], session }),
      rec(3, 'queued', { goal: 'second', voiceTaskIds: ['vi-0000000000f2'] }),
    ]);

    await claimThreadStarts(PWA_KEY, { serial: true, conversationKeyFor: () => C1 });
    const goal = (await getThread(PWA_KEY, 't-2'))?.goal ?? '';
    assert.match(goal, /\(Recovery: this task's earlier run was captured mid-work as CLI session sess-batch-cool-1 \(claude\) — if its work was already underway, resume that run as a child session \(claude --resume sess-batch-cool-1 "\.\.\."\) instead of starting over\.\)/, 'today\'s pointer is byte-identical');
  });
});

// BR-C1/BR-C2 (added WITH the fix — a typed fact cannot compile against the
// pre-fix composition): the pure-composition pins. The red-first proof for
// the whole fix is BR-C3 above, which drives the REAL locked claim end to end.
describe('batch recovery composition consults the bench (WP2c F2, pure)', () => {
  const session = (worker: string, id: string): ThreadRecord['session'] => ({
    session_id: id,
    worker,
    started_at: new Date().toISOString(),
  });

  function twoRecords(): ThreadRecord[] {
    return [
      rec(2, 'queued', { goal: 'first', voiceTaskIds: ['vi-0000000000g1'], session: session('claude', 'sess-cool-a') }),
      rec(3, 'queued', { goal: 'second', voiceTaskIds: ['vi-0000000000g2'], session: session('zclaude', 'sess-ok-b') }),
    ];
  }

  it('BR-C1: the benched record\'s block loses ONLY its pointer; the healthy sibling keeps its own', () => {
    const goal = composeBatchRecoveryGoal(twoRecords(), { coolingSessionWorkers: new Set(['claude']) });
    assert.ok(!goal.includes('sess-cool-a'), `no pointer for the benched session, got: ${goal}`);
    assert.ok(goal.includes('[Queued task 1 — vi-0000000000g1]\nfirst\n'), 'the benched record still contributes its task block, pointerless');
    assert.match(goal, /\(Recovery: this task's earlier run was captured mid-work as CLI session sess-ok-b \(zclaude\) — if its work was already underway, resume that run as a child session \(zclaude --resume sess-ok-b "\.\.\."\) instead of starting over\.\)/, 'the healthy sibling keeps its pointer');
  });

  it('BR-C2 (byte-identity): absent or empty fact composes exactly today\'s pointers (S19\'s shape)', () => {
    const recs = twoRecords();
    const absent = composeBatchRecoveryGoal(recs);
    const empty = composeBatchRecoveryGoal(recs, { coolingSessionWorkers: new Set() });
    assert.equal(empty, absent, 'an empty set is byte-identical to no fact');
    assert.match(absent, /\(Recovery: this task's earlier run was captured mid-work as CLI session sess-cool-a \(claude\) — if its work was already underway, resume that run as a child session \(claude --resume sess-cool-a "\.\.\."\) instead of starting over\.\)/);
    assert.match(absent, /\(Recovery: this task's earlier run was captured mid-work as CLI session sess-ok-b \(zclaude\)/);
    // The selectThreadClaims path threads the same fact to the same place.
    const map = new Map(recs.map((r) => [r.id, { ...r }]));
    const sel = selectThreadClaims(map, {
      maxRunning: 10,
      serial: true,
      nowMs: Date.now(),
      conversationKeyFor: () => C1,
      coolingSessionWorkers: new Set(['claude']),
    });
    assert.deepEqual(sel.claimed.map((r) => r.id), ['t-2']);
    const goal = map.get('t-2')?.goal ?? '';
    assert.ok(!goal.includes('sess-cool-a'), 'the claim-time composition honors the fact');
    assert.ok(goal.includes('sess-ok-b'), 'the sibling pointer rides the claim');
  });
});
